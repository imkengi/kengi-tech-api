import { PlatformService, PlatformCredentials, PlatformOrder, PlatformOrderItem, PlatformProduct, TokenResponse, DanhMucSan } from './base'
import { proxyCircuitOpen, proxyCircuitError, noteProxySuccess, noteProxyFailure, goiQuaProxy, docHetPhanHoi } from '../../lib/proxyBreaker'
import { moTaLoi } from '../../lib/gomLoi'

// ═══════════════════════════════════════════════════════════════════════════════
//  LAZADA OPEN PLATFORM
//  Docs: https://open.lazada.com/apps/doc/api?path=/order/get
// ═══════════════════════════════════════════════════════════════════════════════

const LAZADA_AUTH = 'https://auth.lazada.com'
const LAZADA_API = 'https://api.lazada.vn/rest'  // Vietnam region

export class LazadaService extends PlatformService {
    get platformName() { return 'lazada' }

    // ─── Egress qua proxy Tino (IP tĩnh đã whitelist) ────────────────────────────
    // App Lazada bắt buộc khai IP whitelist (open.lazada.com → App → IP Whitelist);
    // Cloud Run đi ra bằng IP ĐỘNG nên Lazada chặn với "The binding IP whitelist of
    // the app does not contain the source IP of the current request". Dùng chung
    // proxy chuyển tiếp câm với Shopee (IP tĩnh 103.130.216.108 đã khai trong
    // whitelist) — backend VẪN tự ký, proxy chỉ forward URL y nguyên.
    // Chưa cấu hình env → gọi thẳng như cũ (fallback an toàn).
    // Cùng chuyện với Shopee: proxy Tino là hosting dùng chung, không đặt hạn giờ
    // thì request treo tới khi undici bỏ cuộc và ném "fetch failed" trần trụi.
    private static readonly FETCH_TIMEOUT_MS = 30_000
    private static readonly FETCH_RETRIES = 3

    private async lazadaFetch(url: string, method: 'GET' | 'POST', body?: any): Promise<Response> {
        const proxy = process.env.PLATFORM_FORWARD_PROXY || process.env.SHOPEE_FORWARD_PROXY
        const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
        // Dùng CHUNG ngắt mạch với Shopee: cùng một proxy, chết là chết cả hai
        if (proxy && proxyCircuitOpen()) throw proxyCircuitError()

        const attempt = async (): Promise<Response> => {
            if (!proxy) {
                const ac = new AbortController()
                const timer = setTimeout(() => ac.abort(), LazadaService.FETCH_TIMEOUT_MS)
                try {
                    return await fetch(url, {
                        method,
                        headers: { 'Content-Type': 'application/json' },
                        body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
                        signal: ac.signal,
                    })
                } finally {
                    clearTimeout(timer)
                }
            }
            // Qua proxy Tino: CHUNG hàng chờ với Shopee (cùng một hosting, cùng tường lửa) — xem proxyBreaker.
            return goiQuaProxy(async () => {
                const ac = new AbortController()
                const timer = setTimeout(() => ac.abort(), LazadaService.FETCH_TIMEOUT_MS)
                try {
                    const res = await fetch(proxy, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            secret: process.env.PLATFORM_FORWARD_SECRET || process.env.SHOPEE_FORWARD_SECRET || '',
                            url,
                            method,
                            body: method === 'POST' ? (body ?? {}) : undefined,
                        }),
                        signal: ac.signal,
                    })
                    return await docHetPhanHoi(res)
                } finally {
                    clearTimeout(timer)
                }
            })
        }

        let lastErr: any
        for (let i = 0; i < LazadaService.FETCH_RETRIES; i++) {
            try {
                const res = await attempt()
                if (proxy) noteProxySuccess()
                return res
            } catch (e: any) {
                // Ngắt mạch mở trong lúc xếp hàng: lệnh CHƯA gửi — ném nguyên, không thử lại, không đếm thêm.
                if (e?.ngatMachProxy === true) throw e
                lastErr = e
                if (i < LazadaService.FETCH_RETRIES - 1) {
                    console.warn(`[Lazada fetch] lần ${i + 1} lỗi (${moTaLoi(e)}) — thử lại`)
                    await sleep(1000 * 2 ** i)
                }
            }
        }
        if (proxy) noteProxyFailure()
        const where = proxy ? `proxy ${proxy}` : 'Lazada trực tiếp'
        throw new Error(
            `Gọi ${where} thất bại sau ${LazadaService.FETCH_RETRIES} lần` +
            `${lastErr?.name === 'AbortError' ? ` (quá ${LazadaService.FETCH_TIMEOUT_MS / 1000}s)` : ''}: ${lastErr?.message || lastErr}`
        )
    }

    /**
     * BỊ CHẶN THEO TẦN SUẤT — nguyên nhân làm nút Đồng bộ báo lỗi (09/08/2026).
     *
     * Lazada không trả HTTP 429. Nó trả HTTP 200 kèm code lỗi và câu
     * "Api access frequency exceeds the limit. this ban will last N seconds",
     * nên vòng thử lại của `lazadaFetch` — chỉ bắt lỗi MẠNG (exception) — không
     * thấy gì; lỗi nổ ra tận chỗ kiểm `data.code` và giết cả đợt đồng bộ.
     *
     * Nghe đúng lời Lazada: ngủ N giây rồi gọi lại. Sau lần bị chặn đầu tiên thì
     * tự giãn nhịp cho các lời gọi sau — `fetchOrders` hỏi chi tiết TỪNG đơn
     * (50 đơn = 50 lời gọi liên tiếp), đó mới là chỗ đụng trần.
     *
     * URL đã ký sẵn nên gọi lại vẫn dùng timestamp cũ; chờ tối đa 30s nằm gọn
     * trong cửa sổ chấp nhận của Lazada nên không cần ký lại.
     */
    private static readonly RATE_LIMIT_RETRIES = 4
    private static readonly NHIP_TOI_DA_MS = 500
    private nhipChoMs = 0

    private static banBaoNhieuGiay(data: any): number | null {
        const msg = String(data?.message ?? '')
        if (!/frequency exceeds|ApiCallLimit|too many request/i.test(`${msg} ${data?.code ?? ''}`)) return null
        const m = /last\s+(\d+)\s*second/i.exec(msg)
        return Math.min(Math.max(m ? Number(m[1]) : 1, 1), 30)
    }

    private async goiLazada(url: string, method: 'GET' | 'POST', body?: any): Promise<any> {
        const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
        for (let lan = 0; ; lan++) {
            if (this.nhipChoMs) await sleep(this.nhipChoMs)
            const data = await this.parseResponse(await this.lazadaFetch(url, method, body))
            const giay = LazadaService.banBaoNhieuGiay(data)
            if (giay === null) return data
            // Hết lượt thì TRẢ NGUYÊN phản hồi để chỗ gọi ném ra thông báo thật
            // của Lazada, đừng nuốt thành lỗi chung chung
            if (lan >= LazadaService.RATE_LIMIT_RETRIES - 1) return data
            this.nhipChoMs = Math.min(this.nhipChoMs + 100, LazadaService.NHIP_TOI_DA_MS)
            console.warn(`[Lazada] bị chặn tần suất — chờ ${giay}s rồi thử lại (lần ${lan + 1}), giãn nhịp ${this.nhipChoMs}ms`)
            await sleep(giay * 1000 + 250)
        }
    }

    protected async httpGet(url: string): Promise<any> {
        return this.goiLazada(url, 'GET')
    }

    protected async httpPost(url: string, body: any): Promise<any> {
        return this.goiLazada(url, 'POST', body)
    }

    // ─── Auth ────────────────────────────────────────────────────────────────────

    private signRequest(apiPath: string, params: Record<string, string>): string {
        const sorted = Object.keys(params).sort()
        const concat = apiPath + sorted.map(k => `${k}${params[k]}`).join('')
        return this.hmacSha256(concat, this.credentials.apiSecret).toUpperCase()
    }

    private buildUrl(apiPath: string, extraParams: Record<string, string> = {}): string {
        const timestamp = Date.now()
        const params: Record<string, string> = {
            app_key: this.credentials.apiKey,
            timestamp: String(timestamp),
            sign_method: 'sha256',
            access_token: this.credentials.accessToken || '',
            ...extraParams,
        }
        const sign = this.signRequest(apiPath, params)
        params.sign = sign
        const qs = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')
        return `${LAZADA_API}${apiPath}?${qs}`
    }

    generateAuthUrl(redirectUri: string, state: string): string {
        // App Key rỗng vẫn sinh ra URL hợp lệ về mặt cú pháp (client_id=) nhưng Lazada
        // sẽ trả trang lỗi "Thiếu Tham số" — chặn sớm để báo đúng nguyên nhân.
        const appKey = (this.credentials.apiKey || '').trim()
        if (!appKey) {
            throw new Error('Chưa có App Key cho kênh Lazada. Vui lòng nhập App Key / App Secret (lấy trên open.lazada.com) trước khi kết nối.')
        }
        const params = new URLSearchParams({
            response_type: 'code',
            // Lazada yêu cầu force_auth=true trên endpoint authorize, thiếu thì trang
            // uỷ quyền báo "Thiếu Tham số".
            force_auth: 'true',
            redirect_uri: redirectUri,
            client_id: appKey,
            state,
        })
        return `${LAZADA_AUTH}/oauth/authorize?${params}`
    }

    async exchangeToken(code: string, redirectUri: string): Promise<TokenResponse> {
        const apiPath = '/auth/token/create'
        const params: Record<string, string> = {
            app_key: this.credentials.apiKey,
            timestamp: String(Date.now()),
            sign_method: 'sha256',
            code,
        }
        const sign = this.signRequest(apiPath, params)
        params.sign = sign
        const qs = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')
        const url = `${LAZADA_API}${apiPath}?${qs}`

        const data = await this.httpGet(url)
        if (data.code !== '0' && data.code !== 0) throw new Error(`Lazada auth error: ${data.message || data.code}`)

        return {
            accessToken: data.access_token,
            refreshToken: data.refresh_token,
            expiresIn: data.expires_in || 604800,
            shopId: data.country_user_info?.[0]?.seller_id || undefined,
        }
    }

    async refreshAccessToken(): Promise<TokenResponse> {
        const apiPath = '/auth/token/refresh'
        const params: Record<string, string> = {
            app_key: this.credentials.apiKey,
            timestamp: String(Date.now()),
            sign_method: 'sha256',
            refresh_token: this.credentials.refreshToken || '',
        }
        const sign = this.signRequest(apiPath, params)
        params.sign = sign
        const qs = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')
        const url = `${LAZADA_API}${apiPath}?${qs}`

        const data = await this.httpGet(url)
        if (data.code !== '0' && data.code !== 0) throw new Error(`Lazada refresh error: ${data.message}`)

        return {
            accessToken: data.access_token,
            refreshToken: data.refresh_token,
            expiresIn: data.expires_in || 604800,
        }
    }

    // ─── Orders ──────────────────────────────────────────────────────────────────

    async fetchOrders(params: { since?: Date; until?: Date; page?: number; pageSize?: number }) {
        const offset = ((params.page || 1) - 1) * (params.pageSize || 50)
        const extraParams: Record<string, string> = {
            sort_direction: 'DESC',
            sort_by: 'updated_at',
            offset: String(offset),
            limit: String(Math.min(params.pageSize || 50, 100)),
        }
        if (params.since) {
            extraParams.update_after = params.since.toISOString()
        }
        if (params.until) {
            extraParams.update_before = params.until.toISOString()
        }

        const url = this.buildUrl('/orders/get', extraParams)
        const data = await this.httpGet(url)

        if (data.code !== '0' && data.code !== 0) throw new Error(`Lazada getOrders: ${data.message}`)

        const orderList = data.data?.orders || []
        const orders: PlatformOrder[] = []

        for (const o of orderList) {
            // Fetch items for each order
            const itemsUrl = this.buildUrl('/order/items/get', { order_id: String(o.order_id) })
            const itemsData = await this.httpGet(itemsUrl)
            const items = itemsData.data || []

            orders.push(this.mapOrder(o, items))
        }

        return {
            orders,
            hasMore: orderList.length >= (params.pageSize || 50),
            total: data.data?.count || orders.length,
        }
    }

    /** Lỗi thuộc về KÊNH (token/IP whitelist) chứ không phải về một đơn cụ thể. */
    static isChannelAuthError(code: any, msg?: string): boolean {
        const s = `${code ?? ''} ${msg ?? ''}`
        return /IllegalAccessToken|InvalidToken|AccessTokenExpire|IP whitelist|MissingParameter:access_token/i.test(s)
    }

    // TRƯỚC ĐÂY: `if (code !== 0) return null` — nuốt sạch lỗi, chỗ gọi lại bỏ qua
    // im lặng nên hỏng cả kênh vẫn báo "không có gì mới". Cùng kiểu lỗi đã sửa ở
    // Shopee getTrackingNumber và TikTok getOrderDetail.
    async getOrderDetail(externalOrderId: string): Promise<PlatformOrder | null> {
        const url = this.buildUrl('/order/get', { order_id: externalOrderId })
        const data = await this.httpGet(url)

        if (data.code !== '0' && data.code !== 0) {
            const detail = `[${data.code}] ${data.message || data.error_message || 'không rõ'}`
            if (LazadaService.isChannelAuthError(data.code, data.message)) {
                throw new Error(`Lazada từ chối kênh: ${detail}`)
            }
            console.warn(`[Lazada] getOrderDetail ${externalOrderId}: ${detail}`)
            return null
        }

        const itemsUrl = this.buildUrl('/order/items/get', { order_id: externalOrderId })
        const itemsData = await this.httpGet(itemsUrl)

        return this.mapOrder(data.data, itemsData.data || [])
    }

    /**
     * NGÀY KHÁCH NHẬN HÀNG THẬT của đơn Lazada — đọc từ VẬN ĐƠN.
     * GET /logistic/order/trace (GetOrderTrace).
     *
     * Doc ghi rõ: "only available in the state after ready to ship" → đơn chưa
     * đóng gói mà gọi là lỗi, chỗ gọi phải lọc trạng thái trước.
     *
     * Doc KHÔNG liệt kê bảng mã trạng thái (ví dụ duy nhất là status_code 1200 /
     * detail_type "ready_to"). Nên nhận diện phải PHÒNG THỦ và phải LOẠI TRỪ mấy
     * chuỗi dễ nhầm: "out for delivery" (đang đi giao) và "delivery failed" đều
     * chứa chữ deliver — bắt nhầm là chốt "đã giao" cho đơn chưa tới tay khách,
     * kéo theo hàng đợi xuất hoá đơn sai.
     *
     * `dumpVocab` = in ra từ vựng sự kiện thô để đối chiếu với dữ liệu thật rồi
     * siết lại luật, thay vì đoán.
     */
    async getDeliveredTime(orderId: string, opts: { dumpVocab?: boolean } = {}): Promise<Date | null> {
        const url = this.buildUrl('/logistic/order/trace', { order_id: orderId })
        const data = await this.httpGet(url)

        if (data.code !== '0' && data.code !== 0) {
            const detail = `[${data.code}] ${data.message || data.error_message || 'không rõ'}`
            if (LazadaService.isChannelAuthError(data.code, data.message)) {
                throw new Error(`Lazada từ chối kênh: ${detail}`)
            }
            throw new Error(`Lazada trace ${orderId}: ${detail}`)
        }

        const modules: any[] = data.result?.module || data.data?.module || []
        const events: any[] = []
        for (const m of modules) {
            for (const p of (m?.package_detail_info_list || [])) {
                for (const e of (p?.logistic_detail_info_list || [])) events.push(e)
            }
        }
        if (events.length === 0) return null

        if (opts.dumpVocab) {
            const vocab = events.map(e =>
                `${e.status_code ?? '?'}|${e.detail_type ?? '?'}|${String(e.title ?? '').slice(0, 40)}`)
            console.log(`[Lazada trace] ${orderId} từ vựng sự kiện: ${JSON.stringify([...new Set(vocab)])}`)
        }

        // Bảng mã ĐO ĐƯỢC từ dữ liệu thật (01/08/2026, Lazada VN) — tài liệu không có:
        //   1200   ready_to        Hoàn tất đóng gói
        //   1210   shipped         Đã giao cho đơn vị vận chuyển
        //   100013/100100/100102/100103  ship_info   các chặng trung chuyển
        //   100018 ship_info       Đang giao hàng
        //   100019 ship_info       Chưa giao thành công đến ...
        //   100051 deliver_failed  Chưa nhận đơn hàng thành công
        //   1400   delivered       Giao hàng thành công          ← DUY NHẤT nghĩa là đã giao
        //
        // Bản trước dò theo chuỗi mô tả và khớp nhầm "CHƯA giao thành công" — chuỗi
        // đó CHỨA nguyên cụm "giao thành công" nhưng nghĩa ngược hẳn. Đã có đơn bị
        // chốt ĐÃ GIAO oan vì luật đó. Nay so mã chính xác, không đoán chữ nữa.
        const isDelivered = (e: any) =>
            String(e?.status_code ?? '').trim() === '1400' ||
            String(e?.detail_type ?? '').trim().toLowerCase() === 'delivered'

        const ms = events
            .filter(isDelivered)
            .map(e => Number(e.event_time ?? e.receive_time ?? 0))
            .filter(n => n > 0)
            // event_time là mili giây (ví dụ trong doc: 1625987646597)
            .map(n => (n < 1e12 ? n * 1000 : n))

        if (ms.length === 0) return null
        return new Date(Math.min(...ms))   // lần giao thành công đầu tiên
    }

    async testConnection(): Promise<{ success: boolean; shopName?: string; error?: string }> {
        try {
            const url = this.buildUrl('/seller/get')
            const data = await this.httpGet(url)

            if (data.code !== '0' && data.code !== 0) return { success: false, error: data.message || 'Unknown error' }
            return { success: true, shopName: data.data?.name || data.data?.company || 'Lazada Shop' }
        } catch (err: any) {
            return { success: false, error: err.message }
        }
    }

    // ─── Tài chính ───────────────────────────────────────────────────────────────

    /** QueryTransactionDetails: tối đa 500 dòng mỗi lần hỏi; end_time − start_time phải < 180 ngày (lỗi 1000012). Tài liệu đọc 14/11/2026. */
    static readonly GD_MOI_TRANG = 500
    static readonly GD_KHOANG_NGAY_TOI_DA = 179

    /**
     * GIAO DỊCH TÀI CHÍNH THÔ — GET /finance/transaction/details/get (QueryTransactionDetails).
     *
     * Tài liệu (đọc 14/11/2026): `start_time` / `end_time` BẮT BUỘC, dạng YYYY-MM-DD (ví dụ "2021-01-01"), khoảng < 180 ngày;
     * lọc tuỳ chọn `trade_order_id` (mã đơn), `trade_order_line_id` (mã dòng hàng), `trans_type` (mã loại giao dịch);
     * `limit` tối đa 500, lật trang bằng `offset`. Mỗi dòng (theo ví dụ của tài liệu): order_no, orderItem_no, amount (CHUỖI có
     * dấu, ví dụ "-0.62"), transaction_type ("Payment Fee"), fee_name, fee_type ("13"), paid_status ("Not paid"),
     * transaction_date ("17 May 2016"), statement, WHT_amount, VAT_in_amount, transaction_number…
     *
     * Trả NGUYÊN các dòng Lazada đưa — chưa map gì: tên trường, dấu tiền, bảng loại giao dịch đều phải ĐO trên dữ liệu thật
     * trước khi dùng (cổng chỉ đọc /admin/lazada-phi-tho). Hỏng giữa chừng thì NÉM kèm lỗi nguyên văn — không trả nửa
     * danh sách như thể đủ. `catTai` nói rõ khi chưa đọc hết vì giới hạn số trang của lượt đọc.
     */
    async docGiaoDichTaiChinh(o: { tu: string; den: string; maDon?: string; maDong?: string; loai?: string; toiDaTrang?: number }): Promise<{ dong: any[]; catTai?: string }> {
        const ngay = /^\d{4}-\d{2}-\d{2}$/
        if (!ngay.test(o.tu) || !ngay.test(o.den)) throw new Error(`Lazada giao dịch tài chính: ngày phải dạng YYYY-MM-DD (nhận "${o.tu}" → "${o.den}")`)
        const soNgay = Math.round((Date.parse(`${o.den}T00:00:00Z`) - Date.parse(`${o.tu}T00:00:00Z`)) / 86400_000)
        if (!(soNgay >= 0) || soNgay > LazadaService.GD_KHOANG_NGAY_TOI_DA) {
            throw new Error(`Lazada giao dịch tài chính: khoảng ${o.tu} → ${o.den} là ${soNgay} ngày — Lazada chỉ nhận 0…${LazadaService.GD_KHOANG_NGAY_TOI_DA}`)
        }
        const moiTrang = LazadaService.GD_MOI_TRANG
        const toiDaTrang = Math.max(1, o.toiDaTrang ?? 40)
        const dong: any[] = []
        let het = false
        for (let trang = 0; trang < toiDaTrang; trang++) {
            const offset = trang * moiTrang
            const url = this.buildUrl('/finance/transaction/details/get', {
                start_time: o.tu, end_time: o.den, offset: String(offset), limit: String(moiTrang),
                ...(o.maDon ? { trade_order_id: o.maDon } : {}),
                ...(o.maDong ? { trade_order_line_id: o.maDong } : {}),
                ...(o.loai ? { trans_type: o.loai } : {}),
            })
            const data = await this.httpGet(url)
            if (data.code !== '0' && data.code !== 0) {
                const detail = `[${data.code}] ${data.message || data.error_message || 'không rõ'}`
                if (LazadaService.isChannelAuthError(data.code, data.message)) throw new Error(`Lazada từ chối kênh: ${detail}`)
                throw new Error(`Lazada finance/transaction/details/get (${o.tu} → ${o.den}, offset ${offset}): ${detail}`)
            }
            const ds: any[] = Array.isArray(data.data) ? data.data : []
            dong.push(...ds)
            if (ds.length < moiTrang) { het = true; break }
        }
        const catTai = het ? undefined : `mới đọc ${dong.length} dòng (giới hạn ${toiDaTrang} trang của lượt đọc)`
        return { dong, ...(catTai ? { catTai } : {}) }
    }

    // ─── Products ────────────────────────────────────────────────────────────────

    /** GetProducts chỉ cho lật trang bằng offset tới 10.000 (tài liệu /products/get, đọc 13/11/2026). */
    static readonly OFFSET_TOI_DA = 10_000
    static readonly MA_MOI_TRANG = 50

    /**
     * DANH MỤC THÔ của gian — GET /products/get (GetProducts), filter=all, 50 mã/trang, lật bằng offset.
     *
     * Tài liệu (đọc 13/11/2026): `limit` tối đa 50; `offset` ghi "deprecated", tối đa 10.000; `options=1` trả thêm
     * ReservedStock / RtsStock / PendingStock / RealTimeStock / FulfillmentBySellable. Danh mục LUÔN lấy trọn bộ, không lọc
     * ngày (lọc ngày lên danh mục thì mã lâu không sửa sẽ không về). Mỗi dòng giữ NGUYÊN như Lazada trả (item_id,
     * attributes, skus[] …) — mọi phép chiếu (danh mục, tồn từng SKU) đọc từ cùng các dòng này.
     *
     * Hỏng giữa chừng thì NÉM kèm lỗi nguyên văn của Lazada — không trả nửa danh mục như thể đủ. `catTai` nói rõ khi chưa
     * đọc hết (chạm trần offset, hoặc người gọi giới hạn số trang).
     */
    async docSanPhamTho(o: { options1?: boolean; toiDaTrang?: number } = {}): Promise<{ items: any[]; tong: number; catTai?: string }> {
        const moiTrang = LazadaService.MA_MOI_TRANG
        const toiDaTrang = Math.max(1, o.toiDaTrang ?? Math.floor(LazadaService.OFFSET_TOI_DA / moiTrang) + 1)
        const items: any[] = []
        let tong = 0
        let het = false
        for (let trang = 0; trang < toiDaTrang; trang++) {
            const offset = trang * moiTrang
            if (offset > LazadaService.OFFSET_TOI_DA) break
            const url = this.buildUrl('/products/get', {
                filter: 'all', offset: String(offset), limit: String(moiTrang),
                ...(o.options1 ? { options: '1' } : {}),
            })
            const data = await this.httpGet(url)
            if (data.code !== '0' && data.code !== 0) {
                const detail = `[${data.code}] ${data.message || data.error_message || 'không rõ'}`
                if (LazadaService.isChannelAuthError(data.code, data.message)) throw new Error(`Lazada từ chối kênh: ${detail}`)
                throw new Error(`Lazada products/get (offset ${offset}): ${detail}`)
            }
            const ds: any[] = Array.isArray(data.data?.products) ? data.data.products : []
            tong = Number(data.data?.total_products) || tong
            items.push(...ds)
            if (ds.length < moiTrang || (tong > 0 && items.length >= tong)) { het = true; break }
        }
        const catTai = het ? undefined
            : `mới đọc ${items.length}${tong ? `/${tong}` : ''} mã (${items.length >= LazadaService.OFFSET_TOI_DA
                ? `Lazada chỉ cho lật trang tới offset ${LazadaService.OFFSET_TOI_DA}` : 'giới hạn số trang của lượt đọc'})`
        return { items, tong, ...(catTai ? { catTai } : {}) }
    }

    /*
     * ĐO 13/11/2026 trên gian thật (KENGISTORE, GetProducts filter=all, 72 mã / 89 SKU — /admin/lazada-sp-tho):
     *  - Mã: `status` "Active" 71, "Suspended" 1 (mã bị Lazada khoá — kèm subStatus / rejectReason). SKU: `Status` "active" 89.
     *  - Tồn mỗi SKU: quantity = Available = multiWarehouseInventories[].quantity = totalQuantity = sellableQuantity (tổng 4959),
     *    occupyQuantity / withholdQuantity = 0 ở mọi SKU. options=1 thêm `sellableStock` (= các số trên), occupiedStock,
     *    withholdingStock, preorderStock, dropshippingStock, fulfilmentStock (đều 0) — tài liệu ghi ReservedStock / RtsStock … là SAI tên.
     *    Mọi SKU đúng MỘT kho ("dropshipping").
     *  - Giá: `price` + `special_price` (58/89 SKU), KHÔNG có special_from / to_time. Đơn thật SHD8300 bán 935.000 = special_price
     *    (price 1.250.000) ⇒ special_price là giá khách đang trả.
     *  - Phân loại: `saleProp` {color_family: "Pink"} (khoá đó chép thêm ra ngoài SKU: color_family, Variation, "CÔNG SUẤT"…).
     */

    /** Kho của một SKU — mảng rỗng khi Lazada không trả. */
    static khoCuaSku(s: any): any[] {
        return Array.isArray(s?.multiWarehouseInventories) ? s.multiWarehouseInventories.filter(Boolean) : []
    }

    /**
     * Tồn ĐANG BÁN (sellable) của MỘT SKU — đúng con số UpdateSellableQuantity ghi. Thứ tự: `sellableStock` (options=1) →
     * `sellableQuantity` của kho duy nhất → tổng `sellableQuantity` các kho → `Available` → `quantity`. Đo 13/11 các số này bằng
     * nhau; khi có đơn giữ hàng (occupy) thì `quantity` (TỔNG) sẽ lớn hơn — nên nó đứng cuối. Không trường nào ⇒ 0.
     */
    static tonDangBanSku(s: any): number {
        const so = (v: any) => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null)
        const khos = LazadaService.khoCuaSku(s)
        const tuKho = khos.length ? khos.map(k => so(k?.sellableQuantity)) : []
        const ung = [
            so(s?.sellableStock),
            tuKho.length === 1 ? tuKho[0] : null,
            tuKho.length > 1 && tuKho.every(x => x !== null) ? tuKho.reduce((t: number, x) => t + (x as number), 0) : null,
            so(s?.Available),
            so(s?.quantity),
        ]
        const v = ung.find(x => x !== null)
        return Math.max(0, Math.floor(v ?? 0))
    }

    /** Tên phân loại: giá trị `saleProp` ("Pink" / "Pink / 1L"), không có thì SellerSku / SkuId. */
    static tenPhanLoaiSku(s: any): string {
        const sp = s?.saleProp && typeof s.saleProp === 'object' ? Object.values(s.saleProp) : []
        const ten = sp.map(v => String(v ?? '').trim()).filter(Boolean).join(' / ')
        return ten || String(s?.SellerSku ?? s?.SkuId ?? '').trim()
    }

    /** Giá khách đang trả của một SKU: special_price khi ĐANG HIỆU LỰC (kmCuaSku) và thấp hơn price (đo 13/11: đơn thật bán đúng
     *  special_price). Giá khuyến mãi đã hết hạn / chưa tới ngày bắt đầu ⇒ khách trả giá gốc. */
    static giaDangBanSku(s: any, now: number = Date.now()): number {
        const goc = Number(s?.price) || 0
        const km = LazadaService.kmCuaSku(s, now)
        return km.trangThai === 'dang-chay' && (goc <= 0 || km.gia < goc) ? km.gia : goc
    }

    /** Biên an toàn khi coi giá khuyến mãi là ĐÃ HẾT: múi giờ ngày khuyến mãi chỉ SUY RA (giờ địa phương VN) — lệch thì thà coi
     *  còn chạy thêm một giờ (để yên giá gốc) còn hơn đổi giá gốc lúc khách vẫn trả giá khuyến mãi. */
    static readonly KM_HET_BIEN_MS = 3600_000

    /**
     * Ngày "yyyy-MM-dd" / "yyyy-MM-dd HH:mm[:ss]" của Lazada (giờ địa phương VN — SUY RA, tài liệu không nói múi giờ: ví dụ
     * GetProductItem của Indonesia lệch đúng +7 giờ so với updatedTime) ⇒ epoch ms; `cuoiNgay` = ngày trơn tính tới HẾT ngày đó.
     * Chuỗi số ≥ 12 chữ số = epoch ms. Không hiểu ⇒ null.
     */
    static msNgayLazada(v: any, cuoiNgay = false): number | null {
        const t = String(v ?? '').trim()
        if (!t) return null
        if (/^\d{12,}$/.test(t)) return Number(t)
        const m = t.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/)
        if (!m) return null
        const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])]
        const coGio = m[4] !== undefined
        const ms = Date.UTC(y, mo, d, coGio ? Number(m[4]) : 0, coGio ? Number(m[5]) : 0, coGio && m[6] ? Number(m[6]) : 0) - 7 * 3600_000
        if (!Number.isFinite(ms)) return null
        return !coGio && cuoiNgay ? ms + 86400_000 - 1 : ms
    }

    /**
     * Giá khuyến mãi (special_price) của MỘT SKU đọc từ GetProducts, theo NGÀY (08/12/2026 — Lazada Pilot ghi giá khuyến mãi có hạn):
     *  - `special_price` ≤ 0 ⇒ 'khong';
     *  - KHÔNG trường ngày nào ⇒ "Long Time" (vĩnh viễn, ANN 1747 — đo 13/11: 58/89 SKU gian thật đều kiểu này) ⇒ 'dang-chay';
     *  - ngày lấy `special_*_time` ("yyyy-MM-dd HH:mm") trước, không có thì `special_*_date` (ngày trơn: bắt đầu đầu ngày, kết
     *    thúc HẾT ngày); hết hạn = qua giờ kết thúc + KM_HET_BIEN_MS ⇒ 'het-han'; chưa tới giờ bắt đầu ⇒ 'sap-chay';
     *  - ngày không hiểu được ⇒ coi như không có mốc đó (an toàn: còn chạy).
     * `tuNgay` / `denNgay` = ngày VN "yyyy-MM-dd" để GỬI LẠI khi sửa giá (rỗng = Long Time).
     */
    static kmCuaSku(s: any, now: number = Date.now()): { gia: number; trangThai: 'khong' | 'dang-chay' | 'sap-chay' | 'het-han'; tu: number | null; den: number | null; tuNgay: string; denNgay: string; vinhVien: boolean } {
        const gia = Number(s?.special_price)
        const tu = LazadaService.msNgayLazada(s?.special_from_time) ?? LazadaService.msNgayLazada(s?.special_from_date)
        const den = LazadaService.msNgayLazada(s?.special_to_time) ?? LazadaService.msNgayLazada(s?.special_to_date, true)
        const ngay = (ms: number | null) => (ms == null ? '' : new Date(ms + 7 * 3600_000).toISOString().slice(0, 10))
        // Long Time kiểu cũ: ngày kết thúc +100 năm
        const vinhVien = den == null || den - now > 50 * 365 * 86400_000
        const goc = { tu, den, tuNgay: vinhVien ? '' : ngay(tu), denNgay: vinhVien ? '' : ngay(den), vinhVien }
        if (!(Number.isFinite(gia) && gia > 0)) return { gia: 0, trangThai: 'khong', ...goc }
        const trangThai = den != null && now > den + LazadaService.KM_HET_BIEN_MS ? 'het-han' : tu != null && now < tu ? 'sap-chay' : 'dang-chay'
        return { gia, trangThai, ...goc }
    }

    /** Trạng thái mã → bộ chữ chung của bảng sản phẩm sàn (NORMAL / UNLIST / DELETED / BANNED). Giá trị lạ giữ NGUYÊN. */
    static trangThaiMa(st: any): string {
        const goc = String(st ?? '').trim()
        const map: Record<string, string> = { active: 'NORMAL', inactive: 'UNLIST', deleted: 'DELETED', suspended: 'BANNED' }
        return map[goc.toLowerCase()] || goc || 'NORMAL'
    }

    /** Một mã GetProducts → một dòng danh mục (OnlineProduct): mỗi listing một dòng, SKU đại diện = SKU đầu, tồn = Σ mọi SKU. */
    static chuyenSanPham(it: any): PlatformProduct | null {
        const id = String(it?.item_id ?? '').trim()
        if (!id) return null
        const skus: any[] = Array.isArray(it?.skus) ? it.skus.filter(Boolean) : []
        const dau = skus[0]
        const anh = [
            ...(Array.isArray(it?.images) ? it.images : []),
            ...(Array.isArray(dau?.Images) ? dau.Images : []),
        ].find((x: any) => typeof x === 'string' && x.trim())
        const sku = String(dau?.SellerSku ?? '').trim()
        return {
            platformProductId: id,
            name: String(it?.attributes?.name || it?.attributes?.name_en || sku || id).trim(),
            ...(sku ? { sku } : {}),
            price: dau ? LazadaService.giaDangBanSku(dau) : 0,
            stock: skus.reduce((t: number, s: any) => t + LazadaService.tonDangBanSku(s), 0),
            status: LazadaService.trangThaiMa(it?.status),
            ...(anh ? { imageUrl: anh } : {}),
            ...(it?.primary_category != null && String(it.primary_category).trim() ? { categoryId: String(it.primary_category) } : {}),
        }
    }

    // ─── Tồn kho ─────────────────────────────────────────────────────────────────

    /** Thoát ký tự cho nội dung thẻ XML — SellerSku do người bán tự đặt, có thể mang & < > " '. */
    static xmlThoat(s: any): string {
        return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
    }

    /**
     * `payload` XML của UpdateSellableQuantity cho MỘT SKU (tài liệu /product/stock/sellable/update, đọc 13/11/2026: mỗi
     * <Sku> mang ItemId / SkuId / SellerSku + SellableQuantity; tối đa 50 SKU một lần — ở đây cố ý một SKU một lần để lỗi
     * của SKU nào nằm đúng dòng của SKU đó, giống Shopee / TikTok trong lõi đẩy tồn). Số âm / lẻ ⇒ làm tròn xuống, sàn 0.
     */
    static xmlTonMotSku(o: { itemId?: string; skuId?: string; sellerSku?: string; soLuong: number }): string {
        return '<Request><Product><Skus><Sku>'
            + LazadaService.theMaSku(o)
            + `<SellableQuantity>${Math.max(0, Math.floor(Number(o.soLuong) || 0))}</SellableQuantity>`
            + '</Sku></Skus></Product></Request>'
    }

    /** Ba thẻ nhận diện MỘT SKU (ItemId / SkuId / SellerSku) — thẻ rỗng thì bỏ hẳn, không gửi rỗng. */
    private static theMaSku(o: { itemId?: string; skuId?: string; sellerSku?: string }): string {
        const the = (ten: string, v: any) => (v === undefined || v === null || String(v).trim() === ''
            ? '' : `<${ten}>${LazadaService.xmlThoat(String(v).trim())}</${ten}>`)
        return the('ItemId', o.itemId) + the('SkuId', o.skuId) + the('SellerSku', o.sellerSku)
    }

    /**
     * `payload` XML của UpdatePriceQuantity cho MỘT SKU — CHỈ thẻ <Price> (giá gốc). Tài liệu /product/price_quantity/update
     * (đọc 14/11/2026): mỗi <Sku> mang ItemId / SkuId / SellerSku + Price / SalePrice / SaleStartDate / SaleEndDate / Quantity,
     * trường nào không gửi thì không đổi; ≤ 50 SKU một lần. Cố ý KHÔNG gửi:
     *  - Quantity — đổi giá không được đụng tồn (tồn đi đường riêng UpdateSellableQuantity, có cầu dao);
     *  - SalePrice / ngày khuyến mãi — giá khuyến mãi đi đường riêng `updateSalePrice` (Lazada Pilot, kế hoạch người duyệt); lõi
     *    đẩy giá để yên SKU đang có special_price CÒN HIỆU LỰC (kmCuaSku).
     * VND không có phần lẻ ⇒ số nguyên (lỗi 4104 "price precision" của Lazada). Giá ≤ 0 ⇒ ném, không gửi.
     */
    static xmlGiaMotSku(o: { itemId?: string; skuId?: string; sellerSku?: string; gia: number }): string {
        const gia = Math.round(Number(o.gia))
        if (!Number.isFinite(gia) || gia <= 0) throw new Error(`Lazada: giá không hợp lệ (${o.gia}) — KHÔNG gửi`)
        return '<Request><Product><Skus><Sku>' + LazadaService.theMaSku(o) + `<Price>${gia}</Price>` + '</Sku></Skus></Product></Request>'
    }

    /** Tỷ lệ giá khuyến mãi / giá gốc Lazada nhận (lỗi 4119 "Special Price rate … is out of range 0.20 ~ 1.00", bài cộng đồng 465). */
    static readonly KM_TY_LE_TOI_THIEU = 0.2

    /**
     * `payload` JSON của UpdatePriceQuantity cho MỘT SKU — GIÁ KHUYẾN MÃI (08/12/2026, Lazada Pilot «Khuyến mãi»). Theo ví dụ chính
     * thức JSON (tài liệu 120759 §3.1, ANN 1747 cho Long Time): mọi giá trị là CHUỖI; luôn gửi kèm Price hiện tại (tỷ lệ 4119 so với
     * Price); `SaleStartDate` / `SaleEndDate` "yyyy-MM-dd" theo ngày VN, cả hai "" = Long Time (vĩnh viễn). Cố ý KHÔNG gửi Quantity
     * (đổi giá không được đụng tồn). Rào trước khi gửi (sai ⇒ NÉM, không gửi): giá nguyên dương, giá KM < giá gốc (4157), tỷ lệ
     * ≥ 0,20 (4119), ngày đúng dạng hoặc cùng rỗng, bắt đầu ≤ kết thúc (4117). VND không phần lẻ ⇒ số nguyên (4104 / 4121).
     */
    static jsonKmMotSku(o: { itemId?: string; skuId?: string; sellerSku?: string; gia: number; giaKm: number; tuNgay: string; denNgay: string }): string {
        const gia = Math.round(Number(o.gia)), giaKm = Math.round(Number(o.giaKm))
        if (!Number.isFinite(gia) || gia <= 0) throw new Error(`Lazada: giá gốc không hợp lệ (${o.gia}) — KHÔNG gửi`)
        if (!Number.isFinite(giaKm) || giaKm <= 0) throw new Error(`Lazada: giá khuyến mãi không hợp lệ (${o.giaKm}) — KHÔNG gửi`)
        if (giaKm >= gia) throw new Error(`Lazada: giá khuyến mãi ${giaKm} phải thấp hơn giá gốc ${gia} — KHÔNG gửi`)
        if (giaKm / gia < LazadaService.KM_TY_LE_TOI_THIEU - 1e-9) throw new Error(`Lazada: giá khuyến mãi ${giaKm} dưới ${LazadaService.KM_TY_LE_TOI_THIEU * 100}% giá gốc ${gia} (Lazada từ chối 4119) — KHÔNG gửi`)
        const tu = String(o.tuNgay ?? '').trim(), den = String(o.denNgay ?? '').trim()
        const dang = /^\d{4}-\d{2}-\d{2}$/
        if ((tu || den) && !(dang.test(tu) && dang.test(den))) throw new Error(`Lazada: ngày khuyến mãi phải cùng dạng yyyy-MM-dd hoặc cùng rỗng (${tu || '""'} → ${den || '""'}) — KHÔNG gửi`)
        if (tu && tu > den) throw new Error(`Lazada: ngày bắt đầu ${tu} sau ngày kết thúc ${den} (Lazada từ chối 4117) — KHÔNG gửi`)
        const ma: Record<string, string> = {}
        for (const [k, v] of [['ItemId', o.itemId], ['SkuId', o.skuId], ['SellerSku', o.sellerSku]] as const) {
            if (v !== undefined && v !== null && String(v).trim() !== '') ma[k] = String(v).trim()
        }
        if (!ma.SkuId && !ma.SellerSku) throw new Error(`Lazada: mã ${o.itemId || '?'} thiếu cả SkuId lẫn SellerSku — không biết ghi giá khuyến mãi cho SKU nào, KHÔNG gửi`)
        return JSON.stringify({ Request: { Product: { Skus: { Sku: { ...ma, Price: String(gia), SalePrice: String(giaKm), SaleStartDate: tu, SaleEndDate: den } } } } })
    }

    /** Câu lỗi NGUYÊN VĂN của một lời gọi GHI (kèm `detail` từng SKU khi Lazada trả) — lỗi kênh (token) gắn nhãn riêng. */
    private static loiGhi(data: any, api: string): Error {
        const chiTiet = Array.isArray(data?.detail)
            ? data.detail.map((d: any) => [d?.seller_sku || d?.SellerSku, d?.field, d?.message].filter(Boolean).join(' ')).filter(Boolean).join('; ')
            : ''
        const loi = `[${data?.code}] ${data?.message || data?.error_message || 'không rõ'}${chiTiet ? ` — ${chiTiet}` : ''}`
        if (LazadaService.isChannelAuthError(data?.code, data?.message)) return new Error(`Lazada từ chối kênh: ${loi}`)
        return new Error(`Lazada ${api}: ${loi}`)
    }

    /**
     * Đẩy tồn ĐANG BÁN (sellable) của MỘT SKU — UpdateSellableQuantity. Chữ ký giống TikTok (mã sàn, số, sku_id?, seller_sku?)
     * để lõi đẩy tồn (lib/dayTonLenSan.ts) gọi chung một kiểu.
     *
     * ⚠ GHI SÀN THẬT. Chỉ lõi đẩy tồn gọi (nút "Đẩy tồn kho lên sàn" → chạy thử → "Đẩy thật"; /admin/day-ton-thu).
     * Thiếu cả SkuId lẫn SellerSku thì KHÔNG gọi — không biết SKU nào thì không đẩy. Lỗi Lazada (kể cả `detail` từng SKU)
     * ném NGUYÊN VĂN để người bấm đọc được.
     */
    async updateStock(itemId: string, stock: number, skuId?: string, sellerSku?: string): Promise<void> {
        if (!String(skuId ?? '').trim() && !String(sellerSku ?? '').trim()) {
            throw new Error(`Lazada: mã ${itemId} thiếu cả SkuId lẫn SellerSku — không biết đẩy vào SKU nào, KHÔNG đẩy`)
        }
        const payload = LazadaService.xmlTonMotSku({ itemId, skuId, sellerSku, soLuong: stock })
        const data = await this.httpGet(this.buildUrl('/product/stock/sellable/update', { payload }))
        if (data.code !== '0' && data.code !== 0) throw LazadaService.loiGhi(data, 'sellable/update')
    }

    /**
     * Đổi GIÁ GỐC (Price) của MỘT SKU — UpdatePriceQuantity (14/11/2026, chủ shop duyệt "đổi giá Lazada"). Chữ ký giống TikTok
     * (mã sàn, giá, sku_id?, seller_sku?) để lõi đẩy giá (lib/dayGiaLenSan.ts) gọi chung một kiểu.
     *
     * ⚠ GHI SÀN THẬT. Chỉ lõi đẩy giá gọi (nút "Đẩy giá lên sàn" → chạy thử → "Đẩy thật"). Lõi đã soát rào giá sàn và để yên
     * SKU đang có giá khuyến mãi TRƯỚC khi tới đây. Thiếu cả SkuId lẫn SellerSku thì KHÔNG gọi. Tài liệu ghi phương thức POST
     * (UpdateSellableQuantity ở trên đi GET) — tham số đã ký nằm trên URL như mọi lời gọi Lazada khác, thân rỗng. Lỗi Lazada
     * (kể cả `detail` từng SKU) ném NGUYÊN VĂN.
     */
    async updatePrice(itemId: string, price: number, skuId?: string, sellerSku?: string): Promise<void> {
        if (!String(skuId ?? '').trim() && !String(sellerSku ?? '').trim()) {
            throw new Error(`Lazada: mã ${itemId} thiếu cả SkuId lẫn SellerSku — không biết đổi giá SKU nào, KHÔNG gửi`)
        }
        const payload = LazadaService.xmlGiaMotSku({ itemId, skuId, sellerSku, gia: price })
        const data = await this.httpPost(this.buildUrl('/product/price_quantity/update', { payload }), {})
        if (data.code !== '0' && data.code !== 0) throw LazadaService.loiGhi(data, 'price_quantity/update')
    }

    /**
     * Đặt / sửa GIÁ KHUYẾN MÃI (SalePrice + SaleStartDate / SaleEndDate) của MỘT SKU — UpdatePriceQuantity, payload JSON
     * (jsonKmMotSku). 08/12/2026, chủ shop "làm hết đi" (Lazada Pilot thiếu khuyến mãi).
     *
     * ⚠ GHI SÀN THẬT. Chỉ Lazada Pilot gọi, qua kế hoạch NGƯỜI duyệt (lib/lazadaPilot — rào giá sàn, chính sách, đọc lại giá sống
     * ngay trước khi ghi). Lazada KHÔNG có API gỡ giá khuyến mãi: "kết thúc sớm" = ngày kết thúc hôm nay. Lỗi Lazada (kể cả
     * `detail` từng SKU — 4119 tỷ lệ, 4157 KM ≥ giá gốc, 4162 bị chiến dịch khoá) ném NGUYÊN VĂN.
     */
    async updateSalePrice(o: { itemId: string; skuId?: string; sellerSku?: string; gia: number; giaKm: number; tuNgay: string; denNgay: string }): Promise<void> {
        const payload = LazadaService.jsonKmMotSku(o)
        const data = await this.httpPost(this.buildUrl('/product/price_quantity/update', { payload }), {})
        if (data.code !== '0' && data.code !== 0) throw LazadaService.loiGhi(data, 'price_quantity/update (khuyến mãi)')
    }

    /**
     * Danh mục gian (13/11/2026 — trước đây TODO trả rỗng nên nút Đồng bộ chưa từng kéo sản phẩm Lazada). Cả gian, không lọc
     * ngày; lỗi Lazada NÉM nguyên văn (chỗ gọi ghi vào lỗi đồng bộ), không trả nửa danh mục như thể đủ. Chống trùng theo item_id.
     * Chỉ ĐỌC sàn; ghi vào Kengi qua `luuDanhMucSan` (upsert theo kênh + mã, không bao giờ xoá, giữ liên kết mã kho đã gán).
     */
    async fetchProducts(): Promise<DanhMucSan> {
        const { items, tong, catTai } = await this.docSanPhamTho()
        if (catTai) console.warn(`[Lazada] fetchProducts: ${catTai}`)
        const daCo = new Set<string>()
        const products: PlatformProduct[] = []
        for (const it of items) {
            const p = LazadaService.chuyenSanPham(it)
            if (!p || daCo.has(p.platformProductId)) continue
            daCo.add(p.platformProductId)
            products.push(p)
        }
        return { products, total: tong || products.length }
    }

    // ─── Mappers ─────────────────────────────────────────────────────────────────

    private mapOrder(o: any, rawItems: any[]): PlatformOrder {
        const items: PlatformOrderItem[] = rawItems.map((item: any) => ({
            externalItemId: String(item.order_item_id || item.item_id),
            productName: item.name,
            sku: item.sku,
            quantity: 1, // Lazada: each item row = 1 qty
            unitPrice: parseFloat(item.item_price || '0'),
            discount: parseFloat(item.voucher_seller || '0'),
            lineTotal: parseFloat(item.paid_price || item.item_price || '0'),
        }))

        const addr = o.address_shipping || {}

        // `statuses` của Lazada là MẢNG (trạng thái theo từng dòng hàng). Lấy phần
        // tử đầu là võ đoán: đơn nhiều món có thể mỗi món một trạng thái, và [0]
        // không đại diện cho cả đơn. Chưa đổi cách lấy vì chưa biết thực tế có xảy
        // ra không — đo trước đã, thấy mới sửa. Chỉ log khi THẬT SỰ lệch nhau.
        const allStatuses: string[] = Array.isArray(o.statuses) ? o.statuses.filter(Boolean) : []
        if (new Set(allStatuses).size > 1) {
            console.warn(`[Lazada] đơn ${o.order_id} có NHIỀU trạng thái khác nhau: ${JSON.stringify(allStatuses)}` +
                ` — đang lấy "${allStatuses[0]}" làm trạng thái cả đơn`)
        }

        /**
         * ĐO: đơn đã qua khâu ĐVVC lấy hàng mà không có mốc thời gian nào.
         *
         * `shipped_at` không nằm trong tài liệu đơn hàng của Lazada. Nếu nó
         * luôn rỗng thì tab "ĐVVC đã lấy hàng hôm nay" mất trắng sàn Lazada mà
         * chẳng báo lỗi gì. In danh sách khoá THẬT SỰ có trong payload để chọn
         * đúng trường, thay vì đoán rồi ghi nhầm ngày lên biên bản shipper.
         */
        const daGiaoDi = ['shipping', 'delivered', 'completed']
            .includes(this.mapStatus(o.statuses?.[0] || o.status || ''))
        if (daGiaoDi && !o.shipped_at) {
            const khoaThoiGian = Object.keys(o).filter(k => /time|date|_at$/i.test(k))
            console.warn(`[Lazada] đơn ${o.order_id} đã giao đi nhưng KHÔNG có shipped_at` +
                ` — các khoá thời gian có thật: ${JSON.stringify(khoaThoiGian)}`)
        }

        return {
            externalOrderId: String(o.order_id),
            orderNumber: `LZD-${o.order_number || o.order_id}`,
            platform: 'lazada',
            status: this.mapStatus(o.statuses?.[0] || o.status || ''),
            externalStatus: o.statuses?.[0] || o.status || '',
            customerName: `${addr.first_name || ''} ${addr.last_name || ''}`.trim() || o.customer_first_name || 'Khách Lazada',
            customerPhone: addr.phone || o.customer_phone || '',
            shippingAddress: [addr.address1, addr.address2, addr.address3, addr.city, addr.country].filter(Boolean).join(', '),
            subtotal: parseFloat(o.price || '0'),
            discount: 0,
            shippingFee: parseFloat(o.shipping_fee || '0'),
            total: parseFloat(o.price || '0'),
            paymentMethod: o.payment_method || 'Lazada',
            paymentStatus: this.mapPaymentStatus(o.statuses?.[0] || o.status || ''),
            trackingNumber: o.tracking_code || undefined,
            shippingCarrier: o.shipping_provider || undefined,
            items,
            createdAt: o.created_at || new Date().toISOString(),
            paidAt: o.payment_time || undefined,
            /**
             * NGỜ: `shipped_at` KHÔNG có trong tài liệu đơn hàng của Lazada
             * (order chỉ có created_at/updated_at). Nếu đúng vậy thì trường này
             * luôn rỗng và CẢ SÀN LAZADA biến mất khỏi tab "ĐVVC đã lấy hàng
             * hôm nay" — im lặng, không lỗi.
             *
             * Chưa sửa vội vì chưa đo được payload thật. Dòng log dưới để bắt
             * tận tay: đơn đã qua khâu lấy hàng mà không có mốc thời gian nào —
             * gặp trong nhật ký thì lấy danh sách khoá in ra mà chọn trường
             * đúng (cùng lối "học mã" đang dùng cho mã giao hàng TikTok).
             */
            shippedAt: o.shipped_at || undefined,
            deliveredAt: o.delivered_at || undefined,
        }
    }

    protected mapStatus(s: string): string {
        const MAP: Record<string, string> = {
            pending: 'pending', unpaid: 'pending',
            // topack/toship/repacked là trạng thái Lazada THẬT nhưng trước đây thiếu
            // trong bảng → rơi vào nhánh mặc định 'pending' = "Chờ thanh toán".
            topack: 'confirmed', toship: 'confirmed', repacked: 'confirmed',
            packed: 'confirmed', ready_to_ship: 'confirmed', ready_to_ship_pending: 'confirmed',
            // THIẾU 'shipping' là lỗi nặng nhất: đơn ĐANG GIAO bị gắn nhãn "Chờ
            // thanh toán". Lazada dùng cả `shipped` lẫn `shipping`.
            shipped: 'shipping', shipping: 'shipping',
            delivered: 'delivered',
            completed: 'completed',
            // Đo từ log thật 01/08/2026: Lazada VN trả về 'confirmed' và
            // 'shipped_back_success' — cả hai đều KHÔNG có trong tài liệu.
            confirmed: 'confirmed',
            shipped_back: 'returned', shipped_back_success: 'returned',
            returned: 'returned', package_returned: 'returned',
            canceled: 'cancelled', cancelled: 'cancelled', failed: 'cancelled',
        }
        const key = s.toLowerCase().trim()
        const mapped = MAP[key]
        if (mapped) return mapped
        // KHÔNG ép về 'pending' nữa. Trạng thái lạ (lost, damaged_by_3pl, hoặc mã
        // mới Lazada thêm sau này) mà gắn "Chờ thanh toán" là bịa dữ liệu — đơn đã
        // giao xong vẫn nằm ở tab chờ thu tiền. Giữ nguyên mã gốc để nhìn thấy được,
        // giao diện đã có sẵn nhánh hiển thị thô khi không biết nhãn.
        if (key) console.warn(`[Lazada] trạng thái chưa có trong bảng: "${key}" — giữ nguyên mã gốc`)
        return key || 'pending'
    }

    protected mapPaymentStatus(s: string): string {
        if (['unpaid', 'pending'].includes(s.toLowerCase())) return 'unpaid'
        if (['canceled', 'failed', 'returned'].includes(s.toLowerCase())) return 'refunded'
        return 'paid'
    }
}
