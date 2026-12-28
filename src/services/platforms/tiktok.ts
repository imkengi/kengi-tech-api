import { PlatformService, PlatformCredentials, PlatformOrder, PlatformOrderItem, PlatformProduct, TokenResponse, DanhMucSan } from './base'
import { congTaiChinhTikTok, laDuongTaiChinhTikTok, laPhanHoiGioiHan, LoiTikTokGioiHan } from '../../lib/congTaiChinhTikTok'

// ═══════════════════════════════════════════════════════════════════════════════
//  TIKTOK SHOP API v202309
//  Docs: https://partner.tiktokshop.com/docv2/page/6507ead7b99d5302be949ba9
// ═══════════════════════════════════════════════════════════════════════════════

const TIKTOK_AUTH = 'https://auth.tiktok-shops.com'
const TIKTOK_API = 'https://open-api.tiktokglobalshop.com'

/** Đơn đã qua khâu ĐVVC lấy hàng — dùng để quyết có được lùi về `rts_time` không */
const DA_QUA_LAY_HANG = new Set(['IN_TRANSIT', 'DELIVERED', 'COMPLETED'])

/* ── Chọn LOẠI quyết định cho vụ trả (11/09/2026) ─────────────────────────────
 * TikTok đòi `decision` khớp đúng loại + trạng thái vụ, sai là 25020004. Bảng dưới
 * lấy NGUYÊN định nghĩa trong tài liệu Approve Return / Reject Return; ngoài các ca
 * đó trả null — không đoán. Đo: vụ 4042242491051640263 = REFUND + đang chờ duyệt;
 * vụ 4042223877292721302 = RETURN_AND_REFUND + BUYER_SHIPPED_ITEM + is_quick_refund. */
export function quyetDinhDuyetTikTok(r: any): { ma: string; nhan: string } | null {
    const loai = String(r?.return_type || ''), tt = String(r?.return_status || '')
    if (loai === 'REFUND') return { ma: 'APPROVE_REFUND', nhan: 'Đồng ý hoàn tiền (khách không trả hàng)' }
    if (loai === 'REPLACEMENT') return { ma: 'APPROVE_REPLACEMENT', nhan: 'Đồng ý đổi hàng' }
    if (loai === 'RETURN_AND_REFUND') {
        if (tt === 'RETURN_OR_REFUND_REQUEST_PENDING') return { ma: 'APPROVE_RETURN', nhan: 'Đồng ý cho khách trả hàng' }
        if (tt === 'BUYER_SHIPPED_ITEM') return { ma: 'APPROVE_RECEIVED_PACKAGE', nhan: 'Chấp nhận bưu kiện trả hàng' }
    }
    return null
}

export function quyetDinhTuChoiTikTok(r: any): { ma: string; nhan: string } | null {
    const loai = String(r?.return_type || ''), tt = String(r?.return_status || '')
    if (loai === 'REFUND') return { ma: 'REJECT_REFUND', nhan: 'Từ chối yêu cầu hoàn tiền (khách không trả hàng)' }
    if (loai === 'REPLACEMENT') return { ma: 'REJECT_REPLACEMENT', nhan: 'Từ chối yêu cầu đổi hàng' }
    if (loai === 'RETURN_AND_REFUND') {
        if (tt === 'RETURN_OR_REFUND_REQUEST_PENDING') return { ma: 'REJECT_RETURN', nhan: 'Từ chối yêu cầu trả hàng hoàn tiền' }
        if (tt === 'BUYER_SHIPPED_ITEM') return { ma: 'REJECT_RECEIVED_PACKAGE', nhan: 'Từ chối kiện hàng khách gửi trả' }
    }
    return null
}

/**
 * Vụ HOÀN TIỀN NHANH (Speedy Refund) đã tới bước kiện hàng: TikTok CẤM người bán từ
 * chối — đo 11/09/2026, gửi REJECT_RECEIVED_PACKAGE bị trả 25011025 "covered by
 * Speedy Refund. Do not retry". Seller Center chỉ cho: Chấp nhận bưu kiện, hoặc KHÁNG
 * NGHỊ (trong 15 ngày) — kháng nghị KHÔNG có trong API (đã soát tài liệu Return/Refund,
 * cả bản 202606). Cờ lấy thẳng từ bản ghi vụ: `is_quick_refund`.
 */
export const TIKTOK_HOAN_NHANH_THONG_BAO =
    'Vụ được TikTok HOÀN TIỀN NHANH — người bán KHÔNG được từ chối kiện hàng. Chỉ còn hai cách: Chấp nhận bưu kiện, hoặc KHÁNG NGHỊ trên Seller Center (trong 15 ngày, kèm video đóng gói / mở hàng).'
export const laHoanNhanhKhongTuChoiDuoc = (r: any) =>
    !!r?.is_quick_refund && quyetDinhTuChoiTikTok(r)?.ma === 'REJECT_RECEIVED_PACKAGE'

/** Mã lỗi TikTok hay gặp khi xử lý vụ trả → lời dễ hiểu; mã lạ giữ nguyên văn sàn. */
const LOI_TIKTOK_VI: Record<number, string> = {
    25011025: TIKTOK_HOAN_NHANH_THONG_BAO + ' Đừng gửi lại.',
    25011010: 'Vụ đã chuyển cho nhân viên TikTok xem xét — người bán không thao tác được nữa, theo dõi trên Seller Center.',
    25020004: 'Loại quyết định không khớp loại vụ.',
    25020010: 'Vụ đã được duyệt, không từ chối được nữa.',
    25020011: 'Kiện hàng trả về đã được xác nhận nhận rồi.',
    25011013: 'Trạng thái vụ chưa cho chấp nhận kiện hàng (khách chưa gửi hàng về?).',
}
export function loiTikTokVi(d: any): string {
    const code = Number(d?.code)
    const vi = LOI_TIKTOK_VI[code]
    return `[${code}] ${vi ? `${vi} (${String(d?.message || '').slice(0, 160)})` : (d?.message || 'lỗi không rõ')}`
}

/** Trường hoa hồng affiliate của một giao dịch trong statement_transactions (finance 202309). Đo statement THẬT 10/11/2026:
 *  trường PHẲNG ngay trên giao dịch (không có fee_tax_breakdown), số là CHUỖI, phí mang dấu ÂM; đơn không qua affiliate vẫn
 *  trả đủ bốn trường = "0" ⇒ phân biệt được "0 thật" với "chưa đọc được". */
const TRUONG_AFF_TIKTOK = ['affiliate_commission_amount', 'affiliate_commission_before_pit', 'affiliate_partner_commission_amount', 'affiliate_ads_commission_amount']

/**
 * Hoa hồng affiliate NGƯỜI BÁN GÁNH cho một đơn TikTok (đồng, > 0 hoặc 0), đã nằm trong `fee_amount` — 10/11/2026, TT-02.
 * Mô hình phí dùng chung (giaShopee.uocLuongPhi) đo phí trên phí − hoa hồng và lấy hoa hồng CAO NHẤT một đơn cho giá sàn —
 * trước đây đơn TikTok để NULL nên đơn qua affiliate bị coi như đơn thường (hoa hồng lẫn vào phí trung bình).
 *  - null = statement không mang trường affiliate nào (KHÁC 0 — đừng coi là đơn thường).
 *  - Cộng CÓ DẤU qua mọi giao dịch của đơn: giao dịch điều chỉnh / hoàn trả lại hoa hồng thì bù trừ, không cộng đôi.
 *  - Nhà sáng tạo: `affiliate_commission_before_pit` (trước thuế TNCN khấu trừ hộ affiliate) khi khác 0, không thì
 *    `affiliate_commission_amount` + `pit_amount` — hai đường cùng ra hoa hồng gộp, KHÔNG cộng cả hai. `pit_amount` chỉ
 *    tính khi có hoa hồng: đơn thường mang pit_amount = 0, thuế khấu trừ của chính người bán nằm ở isr_income_tax_amount.
 *  - Cộng hoa hồng đối tác (affiliate_partner_*) và hoa hồng quảng cáo affiliate (affiliate_ads_*).
 *  - Có trường khác 0 mà tổng không ra số âm (hoa hồng bị hoàn hết / dấu lạ) ⇒ null: không chắc thì không nói 0.
 */
export function hoaHongAffiliateTikTok(txs: any[] | null | undefined): number | null {
    let coTruong = false, khac0 = false, tong = 0
    for (const t of Array.isArray(txs) ? txs : []) {
        if (!t || typeof t !== 'object') continue
        const so = (k: string) => { const v = Number(t[k]); return Number.isFinite(v) ? v : 0 }
        for (const k of TRUONG_AFF_TIKTOK) {
            if (t[k] === undefined || t[k] === null || t[k] === '') continue
            coTruong = true
            if (so(k) !== 0) khac0 = true
        }
        const truocThue = so('affiliate_commission_before_pit'), sauThue = so('affiliate_commission_amount')
        const nhaSangTao = truocThue !== 0 ? truocThue : sauThue !== 0 ? sauThue + so('pit_amount') : 0
        tong += nhaSangTao + so('affiliate_partner_commission_amount') + so('affiliate_ads_commission_amount')
    }
    if (!coTruong) return null
    if (!khac0) return 0
    return tong < 0 ? Math.round(-tong) : null
}

export class TikTokService extends PlatformService {
    get platformName() { return 'tiktok' }

    /* ─── Cổng API tài chính (17/11/2026, lib/congTaiChinhTikTok) ─────────────────
     * TikTok bóp hạn mức CHUNG cả nhóm app cho /finance/* (36009002): 963 lần bị từ chối / 7 ngày khi FeeSync + nút
     * "Lấy phí" bắn song song. Mọi lời gọi /finance/* trong bản máy đi MỘT hàng: mỗi lần một lời gọi, cách nhau
     * ≥ 700 ms; bị từ chối ⇒ đóng 60 s và ném LoiTikTokGioiHan (bên gọi dừng lượt, đếm riêng, KHÔNG coi là "chưa có số").
     * Đường khác (đơn, sản phẩm, chat…) đi thẳng như cũ. */
    protected async httpGet(url: string, headers: Record<string, string> = {}): Promise<any> {
        if (!laDuongTaiChinhTikTok(url)) return super.httpGet(url, headers)
        return congTaiChinhTikTok.qua(() => super.httpGet(url, headers))
    }

    protected async httpPost(url: string, body: any, headers: Record<string, string> = {}): Promise<any> {
        if (!laDuongTaiChinhTikTok(url)) return super.httpPost(url, body, headers)
        return congTaiChinhTikTok.qua(() => super.httpPost(url, body, headers))
    }

    // ─── Auth ────────────────────────────────────────────────────────────────────

    private signRequest(path: string, params: Record<string, string>, body?: string): string {
        // TikTok v202309: exclude `sign` and the access-token params, sort the rest
        // alphabetically, concat as {key}{value}, prepend path, append body (non-GET,
        // non-multipart), then wrap with app_secret on both sides. HMAC-SHA256 hex.
        const sorted = Object.keys(params)
            .filter(k => !['sign', 'access_token', 'x-tts-access-token', 'app_secret'].includes(k))
            .sort()
        const paramString = sorted.map(k => `${k}${params[k]}`).join('')
        const secret = this.credentials.apiSecret
        const signBase = `${secret}${path}${paramString}${body || ''}${secret}`
        const sign = this.hmacSha256(signBase, secret)

        return sign
    }

    /**
     * Build the signed request URL plus the headers TikTok v202309 requires.
     * The access token is passed via the `x-tts-access-token` header (NOT a query
     * param) and is excluded from the signature. Empty params (e.g. an unresolved
     * shop_cipher during testConnection) are omitted so they don't poison the sign.
     */
    private buildUrl(path: string, extraParams: Record<string, string> = {}, body?: string, opts: { noShopCipher?: boolean } = {}): { url: string; headers: Record<string, string> } {
        const timestamp = Math.floor(Date.now() / 1000)
        const rawParams: Record<string, string> = {
            app_key: this.credentials.apiKey,
            timestamp: String(timestamp),
            // The /authorization/202309/shops endpoint is shop-agnostic — it must NOT
            // carry a shop_cipher, otherwise TikTok rejects the request.
            ...(this.credentials.shopId && !opts.noShopCipher ? { shop_cipher: this.credentials.shopId } : {}),
            ...extraParams,
        }
        // Drop any empty-valued params before signing/sending.
        const params: Record<string, string> = {}
        for (const [k, v] of Object.entries(rawParams)) {
            if (v !== undefined && v !== null && v !== '') params[k] = v
        }

        params.sign = this.signRequest(path, params, body)
        const qs = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')

        const headers: Record<string, string> = {}
        if (this.credentials.accessToken) headers['x-tts-access-token'] = this.credentials.accessToken

        return { url: `${TIKTOK_API}${path}?${qs}`, headers }
    }

    generateAuthUrl(redirectUri: string, state: string): string {
        // TikTok must be told where to send the auth code, otherwise it falls back to
        // the static "callback URL" registered in Partner Center and our per-channel
        // /callback endpoint is never hit (so exchangeToken never runs, token never
        // saved). Pass redirect_uri exactly like Shopee/Lazada do.
        // NOTE: this exact URL must be whitelisted under the app's callback URLs in
        // TikTok Shop Partner Center, or TikTok will reject the authorization.
        const params = new URLSearchParams({
            app_key: this.credentials.apiKey,
            state,
            redirect_uri: redirectUri,
        })
        return `${TIKTOK_AUTH}/oauth/authorize?${params}`
    }

    /**
     * TikTok Shop returns `access_token_expire_in` as an ABSOLUTE Unix timestamp
     * (e.g. 1718841600), not a relative TTL. Convert it to seconds-from-now so the
     * caller's `new Date(Date.now() + expiresIn*1000)` produces a correct expiry.
     * Falls back to a 24h TTL if the field is missing or already looks relative.
     */
    private toRelativeExpiry(rawExpire: any): number {
        const now = Math.floor(Date.now() / 1000)
        const raw = Number(rawExpire) || 0
        if (raw > now) return raw - now      // absolute epoch → relative seconds
        if (raw > 0) return raw              // already a relative TTL
        return 86400
    }

    async exchangeToken(code: string, redirectUri: string): Promise<TokenResponse> {
        // TikTok Shop's /api/v2/token/get is a GET with QUERY params (not a POST
        // body). Sending a JSON body makes TikTok reject the request, which is why
        // the token was never obtained/saved after authorization.
        const params = new URLSearchParams({
            app_key: this.credentials.apiKey,
            app_secret: this.credentials.apiSecret,
            auth_code: code,
            grant_type: 'authorized_code',
        })
        const url = `${TIKTOK_AUTH}/api/v2/token/get?${params}`
        const data = await this.httpGet(url)

        if (data.code !== 0) throw new Error(`TikTok auth error: ${data.message || data.code}`)

        const tokenData = data.data || {}
        const accessToken = tokenData.access_token

        // Log full token exchange response for debugging scope issues
        console.log('[TikTok] Token exchange response:', JSON.stringify({
            granted_scopes: tokenData.granted_scopes,
            open_id: tokenData.open_id,
            seller_name: tokenData.seller_name,
            seller_base_region: tokenData.seller_base_region,
            user_type: tokenData.user_type,
            hasAccessToken: !!accessToken,
            hasRefreshToken: !!tokenData.refresh_token,
            access_token_expire_in: tokenData.access_token_expire_in,
        }))

        // Order/product endpoints need the real shop_cipher (NOT open_id or shop_id).
        // Resolve it now via /authorization/202309/shops using the fresh access token,
        // and store it as shopId so buildUrl() can pass it as shop_cipher.
        // Fall back to open_id only if the lookup fails (sync will self-heal later).
        this.credentials.accessToken = accessToken
        let shopCipher: string | undefined
        let numericShopId: string | undefined
        try {
            const shops = await this.getAuthorizedShops()
            shopCipher = shops[0]?.cipher || shops[0]?.shop_cipher || undefined
            // Webhook payloads carry the numeric shop id, NOT the cipher — keep both
            numericShopId = shops[0]?.id ? String(shops[0].id) : undefined
        } catch (err) {
            console.error('[TikTok] Failed to resolve shop_cipher after token exchange:', err)
        }

        return {
            accessToken,
            refreshToken: tokenData.refresh_token,
            expiresIn: this.toRelativeExpiry(tokenData.access_token_expire_in),
            shopId: shopCipher || tokenData.open_id || undefined,
            platformShopId: numericShopId,
        }
    }

    /**
     * Resolve the authorized shop's `shop_cipher` from /authorization/202309/shops.
     * Order/product endpoints require shop_cipher (open_id / shop_id are NOT usable),
     * and this endpoint is itself shop-agnostic (must be called with noShopCipher).
     * Requires an access token to already be set on the credentials. Returns the first
     * shop's cipher, or undefined if no shop is returned.
     */
    async getShopCipher(): Promise<string | undefined> {
        const shops = await this.getAuthorizedShops()
        const shop = shops[0]
        return shop?.cipher || shop?.shop_cipher || undefined
    }

    /**
     * GET /authorization/202309/shops — list the shops the access token is
     * authorized for. Shop-agnostic endpoint (must be called with noShopCipher),
     * requires an access token. Returns the raw shop objects, each carrying the
     * `cipher` (a.k.a. shop_cipher) that order/product endpoints require.
     */
    async getAuthorizedShops(): Promise<any[]> {
        const path = '/authorization/202309/shops'
        console.log(`[TikTok] getAuthorizedShops: appKey=${this.credentials.apiKey}, hasToken=${!!this.credentials.accessToken}, shopId=${this.credentials.shopId || '(none)'}`)
        const { url, headers } = this.buildUrl(path, {}, undefined, { noShopCipher: true })
        console.log(`[TikTok] getAuthorizedShops URL: ${url.replace(/sign=[^&]+/, 'sign=REDACTED')}`)
        const data = await this.httpGet(url, headers)
        if (data.code !== 0) {
            console.error('[TikTok] getAuthorizedShops failed:', JSON.stringify({
                code: data.code,
                message: data.message,
                request_id: data.request_id,
                hasAccessToken: !!this.credentials.accessToken,
                appKey: this.credentials.apiKey,
            }))
            throw new Error(`TikTok getShops: [${data.code}] ${data.message || 'Unknown error'}`)
        }
        console.log(`[TikTok] getAuthorizedShops OK: ${JSON.stringify(data.data?.shops?.map((s: any) => ({ id: s.id, name: s.name, cipher: s.cipher })))}`)
        return data.data?.shops || []
    }

    async refreshAccessToken(): Promise<TokenResponse> {
        const params = new URLSearchParams({
            app_key: this.credentials.apiKey,
            app_secret: this.credentials.apiSecret,
            refresh_token: this.credentials.refreshToken || '',
            grant_type: 'refresh_token',
        })
        const url = `${TIKTOK_AUTH}/api/v2/token/refresh?${params}`
        const data = await this.httpGet(url)

        if (data.code !== 0) throw new Error(`TikTok refresh error: [${data.code}] ${data.message || 'Unknown error'}`)

        const tokenData = data.data || {}
        return {
            accessToken: tokenData.access_token,
            refreshToken: tokenData.refresh_token,
            expiresIn: this.toRelativeExpiry(tokenData.access_token_expire_in),
        }
    }

    // ─── Orders ──────────────────────────────────────────────────────────────────

    async fetchOrders(params: { since?: Date; until?: Date; page?: number; pageSize?: number; status?: string; pageToken?: string }) {
        const path = '/order/202309/orders/search'

        // Order endpoints REQUIRE a real shop_cipher. If we don't have one (cipher
        // resolution failed or this is an old connection that only stored open_id),
        // fail with an actionable message instead of letting TikTok reject the call
        // with an opaque error that gets masked as "Internal server error".
        if (!this.credentials.shopId) {
            throw new Error('TikTok getOrders: thiếu shop_cipher — vui lòng kết nối lại (authorize) TikTok Shop')
        }

        // v202309 orders/search: page_size / sort_field / sort_order / page_token are
        // QUERY params (signed alongside app_key/timestamp/shop_cipher), NOT body.
        // The body carries only the filter object (order_status + time range).
        const query: Record<string, string> = {
            page_size: String(Math.min(params.pageSize || 50, 100)),
            sort_field: 'create_time',
            sort_order: 'DESC',
        }
        if (params.pageToken) query.page_token = params.pageToken

        // TikTok v202309 orders/search filters by a single native order_status
        // (UNPAID, ON_HOLD, AWAITING_SHIPMENT, AWAITING_COLLECTION, IN_TRANSIT,
        // DELIVERED, COMPLETED, CANCELLED). Caller loops per-status for multiple.
        const bodyObj: any = {}
        if (params.status) {
            bodyObj.order_status = params.status
        }
        if (params.since) {
            bodyObj.create_time_ge = Math.floor(params.since.getTime() / 1000)
            bodyObj.create_time_lt = Math.floor((params.until?.getTime() ?? Date.now()) / 1000)
        }

        const bodyStr = JSON.stringify(bodyObj)
        const { url, headers } = this.buildUrl(path, query, bodyStr)
        const data = await this.httpPost(url, bodyObj, headers)

        if (data.code !== 0) {
            console.error('[TikTok] fetchOrders failed:', JSON.stringify({
                code: data.code,
                message: data.message,
                request_id: data.request_id,
                status: params.status,
                hasShopCipher: !!this.credentials.shopId,
            }))
            throw new Error(`TikTok getOrders: [${data.code}] ${data.message || 'Unknown error'}`)
        }

        const orderList = data.data?.orders || []
        const orders: PlatformOrder[] = orderList.map((o: any) => this.mapOrder(o))
        const nextPageToken = data.data?.next_page_token || undefined

        return {
            orders,
            hasMore: !!nextPageToken,
            total: data.data?.total_count || orders.length,
            nextPageToken,
        }
    }

    /** Lỗi CẤP KẾT NỐI của TikTok: token chết, chữ ký sai, thiếu quyền — hỏi tiếp
     *  các đơn còn lại cũng hỏng y hệt. Ref: 105001/105002 token, 36004003 sign. */
    static isChannelAuthError(code: number): boolean {
        return [105001, 105002, 105004, 36004003, 36004004].includes(Number(code))
    }

    // TRƯỚC ĐÂY: `if (data.code !== 0) return null` — mọi lỗi TikTok biến thành null,
    // mà chỗ gọi lại `if (!detail) continue`. Token chết thì cả 60 đơn bị bỏ qua im
    // lặng và log ra "TikTok status refreshed: 0/60" — nhìn như sàn không có gì mới,
    // trong khi thật ra không hỏi được câu nào. Đó là lý do đơn TikTok cũ nằm mãi.
    async getOrderDetail(externalOrderId: string): Promise<PlatformOrder | null> {
        const path = `/order/202309/orders`
        const { url, headers } = this.buildUrl(path, { ids: externalOrderId })
        const data = await this.httpGet(url, headers)

        if (data.code !== 0) {
            const detail = `[${data.code}] ${data.message || 'không rõ'}`
            if (TikTokService.isChannelAuthError(data.code)) {
                throw new Error(`TikTok từ chối kênh: ${detail}`)
            }
            console.warn(`[TikTok] getOrderDetail ${externalOrderId}: ${detail}`)
            return null
        }
        const order = data.data?.orders?.[0]
        if (!order) console.warn(`[TikTok] getOrderDetail ${externalOrderId}: sàn không trả đơn nào`)
        return order ? this.mapOrder(order) : null
    }

    /**
     * NGÀY KHÁCH NHẬN HÀNG THẬT của đơn TikTok — đọc từ VẬN ĐƠN.
     * GET /fulfillment/202309/orders/{order_id}/tracking — scope seller.logistics.
     *
     * Vì sao cần: trạng thái ĐƠN của TikTok trễ hơn vận đơn. Kiện đã giao xong
     * nhưng order còn nằm ở AWAITING_COLLECTION/IN_TRANSIT — đó là đám đơn cũ
     * đọng lại ở tab "Đã xử lý". Vận đơn mới là nguồn sát thực tế.
     *
     * Trả null khi CHƯA có sự kiện giao thành công — không đoán, vì mốc này dùng
     * để chốt trạng thái đơn.
     */
    async getDeliveredTime(orderId: string, opts: { dumpVocab?: boolean } = {}): Promise<Date | null> {
        const path = `/fulfillment/202309/orders/${encodeURIComponent(orderId)}/tracking`
        const { url, headers } = this.buildUrl(path, {})
        const data = await this.httpGet(url, headers)

        if (data.code !== 0) {
            const detail = `[${data.code}] ${data.message || 'không rõ'}`
            if (TikTokService.isChannelAuthError(data.code)) throw new Error(`TikTok từ chối kênh: ${detail}`)
            throw new Error(`TikTok tracking ${orderId}: ${detail}`)
        }

        // Doc chỉ ghi `data: object` chứ không mô tả sâu → nhận nhiều tên trường.
        const events: any[] = data.data?.tracking || data.data?.tracking_list || data.data?.list || []
        if (events.length === 0) return null

        if (opts.dumpVocab) {
            const vocab = events.map(e => `${e.status ?? '?'}|${String(e.description ?? '').slice(0, 45)}`)
            console.log(`[TikTok trace] ${orderId} từ vựng sự kiện: ${JSON.stringify([...new Set(vocab)])}`)
            // Dump 03/08 cho thấy `status` toàn '?' → tên trường tôi đoán không tồn
            // tại. In tên trường THẬT + một sự kiện mẫu để chốt schema (nhất là
            // trường thời gian — đoán sai là mốc giao bị lọc mất im lặng vì ms=0).
            console.log(`[TikTok trace] ${orderId} khoá sự kiện: ${JSON.stringify(Object.keys(events[0] || {}))}` +
                ` | mẫu: ${JSON.stringify(events[0] || {}).slice(0, 220)}`)
        }

        // BÀI HỌC TỪ LAZADA (01/08/2026): dò theo chuỗi mô tả là bẫy. Chuỗi
        // "CHƯA giao thành công" CHỨA nguyên cụm "giao thành công" nhưng nghĩa
        // ngược hẳn — bên Lazada đã chốt oan 40 đơn vì đúng lỗi này.
        // Nên: ưu tiên mã trạng thái (chính xác), và nếu buộc phải đọc mô tả thì
        // phải LOẠI TRỪ phủ định trước.
        // Đo từ dữ liệu thật 03/08: sự kiện TikTok chỉ có description TIẾNG ANH
        // (trường status không tồn tại), và có chuỗi "Sorry, this package can NO
        // LONGER be delivered" — chứa 'delivered' nhưng nghĩa là HẾT ĐƯỜNG GIAO.
        // Bộ loại trừ cũ chỉ chặn phủ định tiếng Việt + fail/attempt nên lọt.
        // Schema THẬT (đo 04/08/2026): sự kiện chỉ có {action_code, description,
        // update_time_millis} — không có trường status. Mã đã quan sát:
        //   41001 đang đi giao · 31301 tới trung tâm phân loại
        //   40601 giao thất bại · 41801 hết đường giao (trả về người bán)
        // Mã "ĐÃ GIAO" CHƯA gặp trong dữ liệu (chưa đơn nào dump trúng lúc giao
        // xong) nên chưa ghim số được — tạm nhận diện qua description có chặn phủ
        // định, và LOG action_code khi khớp để ghim số ở lần chỉnh sau.
        const NEGATION = /chưa|không|thất bại|fail|unsuccessful|attempt|hoãn|hoàn|out for delivery|đang giao|no longer|cannot|can'?t|unable|undeliver|return/i
        const KNOWN_NOT_DONE = new Set([41001, 31301, 40601, 41801])
        const isDone = (e: any) => {
            const code = Number(e?.action_code ?? 0)
            if (KNOWN_NOT_DONE.has(code)) return false
            const desc = String(e?.description ?? '')
            if (NEGATION.test(desc)) return false
            const done = /\bdelivered\b|giao hàng thành công/i.test(desc)
            if (done) {
                console.log(`[TikTok trace] HỌC MÃ ĐÃ GIAO: action_code=${code} — "${desc.slice(0, 80)}"`)
            }
            return done
        }

        const ms = events
            .filter(isDone)
            .map(e => {
                // Nhận nhiều tên trường thời gian — schema thật đang chờ dump khoá
                // xác nhận; giây (10 chữ số) thì quy về mili giây.
                const raw = Number(e.update_time_millis ?? e.create_time_millis ?? e.event_time
                    ?? e.update_time ?? e.create_time ?? 0)
                return raw > 0 && raw < 1e12 ? raw * 1000 : raw
            })
            .filter(n => n > 0)
        if (ms.length === 0) return null
        // Lần giao thành công ĐẦU TIÊN (mảng có thể xếp mới→cũ)
        return new Date(Math.min(...ms))
    }

    async testConnection(): Promise<{ success: boolean; shopName?: string; error?: string }> {
        const path = '/authorization/202309/shops'
        try {
            if (!this.credentials.accessToken) {
                return { success: false, error: 'Chưa có access token — vui lòng ủy quyền (authorize) TikTok Shop trước' }
            }

            const { url, headers } = this.buildUrl(path, {}, undefined, { noShopCipher: true })
            const data = await this.httpGet(url, headers)

            if (data.code !== 0) {
                // Surface the full TikTok error so the actual code/message is visible
                // (e.g. 105002 invalid access_token, 36004003 invalid signature, ...).
                console.error('[TikTok] testConnection failed:', JSON.stringify({
                    code: data.code,
                    message: data.message,
                    request_id: data.request_id,
                }))
                return { success: false, error: `[${data.code}] ${data.message || 'Unknown error'}` }
            }
            const shop = data.data?.shops?.[0]
            return { success: true, shopName: shop?.name || shop?.shop_name || shop?.id || 'TikTok Shop' }
        } catch (err: any) {
            console.error('[TikTok] testConnection exception:', err)
            return { success: false, error: err?.message || String(err) }
        }
    }

    /**
     * Raw product rows of the shop — POST /product/202309/products/search, every page
     * (page_token cursor, max 100/page, safety cap 50 pages = 5000 products). Each row keeps
     * skus[] (id, seller_sku, price, inventory) + status exactly as TikTok returns them.
     * 09/11/2026: TikTok Pilot đọc GIÁ SỐNG cả lô bằng hàm này (vài lời gọi thay cho từng mã
     * product detail) — fetchProducts dưới đây chỉ là phép chiếu của cùng các dòng này.
     */
    async timSanPhamTho(): Promise<any[]> {
        const rows: any[] = []
        let pageToken: string | undefined
        const bodyObj = {} // no filter → all statuses
        const bodyStr = JSON.stringify(bodyObj)

        for (let page = 0; page < 50; page++) { // Safety: max 5000 products
            const query: Record<string, string> = { page_size: '100' }
            if (pageToken) query.page_token = pageToken
            const { url, headers } = this.buildUrl('/product/202309/products/search', query, bodyStr)
            const data = await this.httpPost(url, bodyObj, headers)
            if (data.code !== 0) throw new Error(`TikTok products/search: [${data.code}] ${data.message || 'Unknown error'}`)

            for (const p of data.data?.products || []) rows.push(p)

            pageToken = data.data?.next_page_token
            if (!pageToken) break
        }
        return rows
    }

    /**
     * Pull the product catalog — POST /product/202309/products/search
     * (page_token cursor, max 100/page). Stock = sum of every SKU's inventory.
     */
    async fetchProducts(): Promise<DanhMucSan> {
        const products: PlatformProduct[] = []

        for (const p of await this.timSanPhamTho()) {
            const skus = p.skus || []
            const firstSku = skus[0]
            const stock = skus.reduce((sum: number, sk: any) =>
                sum + (sk.inventory || []).reduce((a: number, inv: any) => a + (inv.quantity || 0), 0), 0)
            products.push({
                platformProductId: String(p.id),
                name: p.title || 'Unnamed',
                sku: firstSku?.seller_sku || undefined,
                price: Number(firstSku?.price?.tax_exclusive_price || firstSku?.price?.sale_price || 0),
                stock,
                status: p.status || 'ACTIVATE',
                imageUrl: p.main_images?.[0]?.thumb_urls?.[0] || p.main_images?.[0]?.urls?.[0] || undefined,
            })
        }

        console.log(`[TikTok Products] Total: ${products.length} products fetched`)
        return { products, total: products.length }
    }

    /** Product detail (skus with ids) — GET /product/202309/products/{product_id}. */
    async getProductDetail(productId: string): Promise<any> {
        const { url, headers } = this.buildUrl(`/product/202309/products/${productId}`, {})
        const data = await this.httpGet(url, headers)
        if (data.code !== 0) throw new Error(`TikTok getProduct: [${data.code}] ${data.message || 'Unknown error'}`)
        return data.data
    }

    /**
     * Mã ngành hàng của 1 sản phẩm — products/search KHÔNG trả category nên phải
     * đọc từ detail.category_chains. Trả về id ngành LÁ + chuỗi tên đầy đủ
     * ("Đồ dùng nhà bếp > Dao kéo & Bộ đồ ăn > Dao"), null nếu không có.
     */
    async fetchProductCategory(productId: string): Promise<{ categoryId: string; categoryName: string } | null> {
        const detail = await this.getProductDetail(productId)
        const chains: any[] = detail?.category_chains || []
        if (!chains.length) return null
        const leaf = chains.find(c => c.is_leaf) || chains[chains.length - 1]
        return {
            categoryId: String(leaf.id),
            categoryName: chains.map(c => c.local_name).filter(Boolean).join(' > '),
        }
    }

    // ─── Promotions (chỉ ĐỌC — TikTok Pilot né mã đang / sắp khuyến mãi, 10/11/2026, TT-04) ─────────────

    /**
     * One page of the shop's promotion activities — POST /promotion/202309/activities/search
     * (scope seller.promotion.info). `status` takes ONE value (NOT_START | ONGOING | EXPIRED | DEACTIVATED);
     * page_size ≤ 100; page_token "" = first page; next_page_token empty/missing = last page.
     * Rows carry id, title, activity_type, status, begin_time/end_time (SECONDS), product_level — NO products
     * (use getPromotionActivity). Coupons are not returned here (separate Search Coupon API).
     * Error 105005 here = the app lacks the Promotion API package, not a dead token.
     */
    async searchPromotionActivities(status: string, pageToken = ''): Promise<{ activities: any[]; nextPageToken: string; total: number }> {
        const bodyObj = { status, page_size: 100, page_token: pageToken }
        const bodyStr = JSON.stringify(bodyObj)
        const { url, headers } = this.buildUrl('/promotion/202309/activities/search', {}, bodyStr)
        const data = await this.httpPost(url, bodyObj, headers)
        if (data.code !== 0) throw new Error(`TikTok promotion/activities/search: [${data.code}] ${data.message || 'Unknown error'}`)
        return {
            activities: Array.isArray(data.data?.activities) ? data.data.activities : [],
            nextPageToken: String(data.data?.next_page_token || ''),
            total: Number(data.data?.total_count) || 0,
        }
    }

    /**
     * One promotion activity with its products — GET /promotion/202309/activities/{activity_id}.
     * products[]: { id (product id), activity_price{amount,currency}, discount ("10" = 10% off, DIRECT_DISCOUNT +
     * PRODUCT level only), skus[] (VARIATION level only), quantity_limit, ... }; product_level PRODUCT | VARIATION | SHOP.
     */
    async getPromotionActivity(activityId: string): Promise<any> {
        const path = `/promotion/202309/activities/${encodeURIComponent(String(activityId))}`
        const { url, headers } = this.buildUrl(path, {})
        const data = await this.httpGet(url, headers)
        if (data.code !== 0) throw new Error(`TikTok promotion/activities/${activityId}: [${data.code}] ${data.message || 'Unknown error'}`)
        return data.data || {}
    }

    /**
     * Push inventory for one product — POST /product/202309/products/{id}/inventory/update.
     * TikTok needs the sku_id (not seller_sku); when the caller only knows the
     * seller_sku we resolve it via product detail first.
     */
    async updateStock(productId: string, stock: number, skuId?: string, sellerSku?: string): Promise<void> {
        let resolvedSkuId = skuId
        if (!resolvedSkuId) {
            const detail = await this.getProductDetail(productId)
            const skus = detail?.skus || []
            const match = sellerSku ? skus.find((s: any) => s.seller_sku === sellerSku) : (skus.length === 1 ? skus[0] : null)
            resolvedSkuId = match?.id ? String(match.id) : undefined
            if (!resolvedSkuId) {
                throw new Error(`TikTok: không xác định được SKU ${sellerSku ? `"${sellerSku}"` : ''} trong sản phẩm ${productId} (${skus.length} biến thể)`)
            }
        }

        const path = `/product/202309/products/${productId}/inventory/update`
        const bodyObj = { skus: [{ id: String(resolvedSkuId), inventory: [{ quantity: Math.max(0, Math.floor(stock)) }] }] }
        const bodyStr = JSON.stringify(bodyObj)
        const { url, headers } = this.buildUrl(path, {}, bodyStr)
        const data = await this.httpPost(url, bodyObj, headers)
        if (data.code !== 0) throw new Error(`TikTok inventory/update: [${data.code}] ${data.message || 'Unknown error'}`)
    }

    /**
     * Push price for one product — POST /product/202309/products/{id}/prices/update.
     * Same sku_id resolution as updateStock; amount goes as a string per TikTok spec.
     */
    async updatePrice(productId: string, price: number, skuId?: string, sellerSku?: string, currency: string = 'VND'): Promise<void> {
        let resolvedSkuId = skuId
        if (!resolvedSkuId) {
            const detail = await this.getProductDetail(productId)
            const skus = detail?.skus || []
            const match = sellerSku ? skus.find((s: any) => s.seller_sku === sellerSku) : (skus.length === 1 ? skus[0] : null)
            resolvedSkuId = match?.id ? String(match.id) : undefined
            if (!resolvedSkuId) {
                throw new Error(`TikTok: không xác định được SKU ${sellerSku ? `"${sellerSku}"` : ''} trong sản phẩm ${productId} (${skus.length} biến thể)`)
            }
        }

        const path = `/product/202309/products/${productId}/prices/update`
        const bodyObj = {
            skus: [{
                id: String(resolvedSkuId),
                price: { amount: String(Math.max(0, Math.round(price))), currency },
            }],
        }
        const bodyStr = JSON.stringify(bodyObj)
        const { url, headers } = this.buildUrl(path, {}, bodyStr)
        const data = await this.httpPost(url, bodyObj, headers)
        if (data.code !== 0) throw new Error(`TikTok prices/update: [${data.code}] ${data.message || 'Unknown error'}`)
    }

    /**
     * Sửa KÍCH THƯỚC + CÂN NẶNG GÓI HÀNG (08/12/2026) — POST /product/202309/products/{id}/partial_edit
     * (quyền seller.product.write, cùng quyền đẩy giá/tồn). Thân dựng ở lib/kichThuocGoiTikTok.thanPartialEdit.
     * ⛔ CHỈ nhận đúng package_dimensions + package_weight: partial_edit coi skus[] là DANH SÁCH ĐỦ — SKU id vắng mặt
     * bị TikTok XOÁ phân loại, trường con vắng bị ghi rỗng. Khoá lạ ⇒ ném lỗi, không gửi.
     * Sửa xong TikTok duyệt lại sản phẩm (bản cũ vẫn bán trong lúc duyệt; bị từ chối thì giữ bản cũ).
     */
    async suaKichThuocGoi(productId: string, than: { package_dimensions: Record<string, string>; package_weight: Record<string, string> }): Promise<any> {
        const khoa = Object.keys(than || {})
        const la = khoa.filter(k => k !== 'package_dimensions' && k !== 'package_weight')
        if (la.length || !than?.package_dimensions || !than?.package_weight) {
            throw new Error(`Chặn gửi partial_edit: thân chỉ được có package_dimensions + package_weight (có: ${khoa.join(', ') || 'trống'})`)
        }
        const path = `/product/202309/products/${encodeURIComponent(String(productId))}/partial_edit`
        const bodyObj = { package_dimensions: than.package_dimensions, package_weight: than.package_weight }
        const { url, headers } = this.buildUrl(path, {}, JSON.stringify(bodyObj))
        const data = await this.httpPost(url, bodyObj, headers)
        if (data.code !== 0) throw new Error(`TikTok partial_edit: [${data.code}] ${data.message || 'Unknown error'}`)
        return data.data
    }

    // ─── Shipping Documents ────────────────────────────────────────────────────

    /**
     * Download the shipping label (vận đơn) for a TikTok order.
     * Flow: get order detail → extract first package_id → call fulfillment API → download PDF from doc_url.
     * TikTok API: GET /fulfillment/202309/packages/{package_id}/shipping_documents
     */
    async downloadShippingLabel(orderId: string): Promise<{ pdf: Buffer; contentType: string }> {
        // Step 1: Get order detail to find package IDs
        const orderPath = `/order/202309/orders`
        const { url: orderUrl, headers: orderHeaders } = this.buildUrl(orderPath, { ids: orderId })
        const orderData = await this.httpGet(orderUrl, orderHeaders)

        if (orderData.code !== 0) {
            throw new Error(`TikTok getOrder: [${orderData.code}] ${orderData.message || 'Unknown error'}`)
        }

        const order = orderData.data?.orders?.[0]
        if (!order) throw new Error(`Đơn TikTok ${orderId} không tồn tại`)

        // Extract package ids from the order's packages array
        const packages = order.packages || order.package_list || []
        if (packages.length === 0) {
            throw new Error(`Đơn TikTok ${orderId} chưa có kiện hàng (package). Cần ở trạng thái "Chờ gửi hàng" trở lên.`)
        }

        const packageIds = packages.map((p: any) => p.id || p.package_id).filter(Boolean)
        if (packageIds.length === 0) {
            throw new Error(`Đơn TikTok ${orderId} không có package_id. Packages: ${JSON.stringify(packages).substring(0, 200)}`)
        }

        console.log(`[TikTok AWB] Order ${orderId} → ${packageIds.length} package(s): ${packageIds.join(', ')}`)

        // Đơn 1 kiện (đa số): trả thẳng. Nhiều kiện: tải từng kiện rồi merge PDF.
        if (packageIds.length === 1) {
            return this.downloadPackageLabel(String(packageIds[0]))
        }

        const { PDFDocument } = await import('pdf-lib')
        const merged = await PDFDocument.create()
        const errors: string[] = []
        for (const pkgId of packageIds) {
            try {
                const { pdf } = await this.downloadPackageLabel(String(pkgId))
                const src = await PDFDocument.load(pdf, { ignoreEncryption: true })
                const pages = await merged.copyPages(src, src.getPageIndices())
                pages.forEach(p => merged.addPage(p))
            } catch (e: any) {
                errors.push(`Kiện ${pkgId}: ${e.message}`)
            }
        }
        if (merged.getPageCount() === 0) {
            throw new Error(`Không tải được vận đơn kiện nào. ${errors.join('; ')}`)
        }
        if (errors.length > 0) console.warn(`[TikTok AWB] ${orderId}: ${errors.join('; ')}`)
        const out = await merged.save()
        return { pdf: Buffer.from(out), contentType: 'application/pdf' }
    }

    /** Download the shipping document PDF for ONE package. */
    private async downloadPackageLabel(packageId: string): Promise<{ pdf: Buffer; contentType: string }> {
        // Step 2: Get shipping document URL.
        // Ưu tiên bản GỘP nhãn vận chuyển + phiếu danh sách sản phẩm (pack list) —
        // TikTok in chung 2 thứ trong 1 tài liệu. Region/đơn nào không hỗ trợ bản
        // gộp thì fallback về SHIPPING_LABEL thuần.
        const docPath = `/fulfillment/202309/packages/${packageId}/shipping_documents`
        // Enum hợp lệ (theo lỗi 36009004 của TikTok): SHIPPING_LABEL, PACKING_SLIP,
        // SHIPPING_LABEL_AND_PACKING_SLIP, SHIPPING_LABEL_PICTURE, HAZMAT_LABEL, INVOICE_LABEL
        const candidates: { document_type: string; document_size?: string }[] = [
            { document_type: 'SHIPPING_LABEL_AND_PACKING_SLIP', document_size: 'A6' },
            { document_type: 'SHIPPING_LABEL_AND_PACKING_SLIP' },
            { document_type: 'SHIPPING_LABEL', document_size: 'A6' },
        ]
        let docData: any = null
        for (const params of candidates) {
            const query: Record<string, string> = { document_type: params.document_type }
            if (params.document_size) query.document_size = params.document_size
            const { url: docUrl, headers: docHeaders } = this.buildUrl(docPath, query)
            docHeaders['content-type'] = 'application/json'
            docData = await this.httpGet(docUrl, docHeaders)
            if (docData.code === 0) break
            // 21042102: package already picked up by the carrier — label can no longer be printed
            if (docData.code === 21042102) {
                throw new Error('Đơn đã được đơn vị vận chuyển lấy hàng — TikTok không cho in vận đơn sau khi đã lấy hàng')
            }
            // 21042104: shipping not arranged yet — must RTS before printing
            if (docData.code === 21042104) {
                throw new Error('Đơn chưa sắp xếp giao vận chuyển — bấm "Giao vận chuyển" trước rồi mới in được vận đơn')
            }
            console.warn(`[TikTok AWB] ${params.document_type}${params.document_size ? '/' + params.document_size : ''} failed: [${docData.code}] ${docData.message} — trying next variant`)
        }

        if (!docData || docData.code !== 0) {
            throw new Error(`TikTok shipping document: [${docData?.code}] ${docData?.message || 'Unknown error'}`)
        }

        const pdfUrl = docData.data?.doc_url
        if (!pdfUrl) {
            throw new Error(`TikTok không trả về URL vận đơn cho package ${packageId}`)
        }

        console.log(`[TikTok AWB] doc_url: ${pdfUrl.substring(0, 80)}...`)

        // Step 3: Download the PDF from the URL
        const pdfRes = await fetch(pdfUrl)
        if (!pdfRes.ok) throw new Error(`Lỗi tải vận đơn TikTok: HTTP ${pdfRes.status}`)

        const arrayBuf = await pdfRes.arrayBuffer()
        const contentType = pdfRes.headers.get('content-type') || 'application/pdf'
        console.log(`[TikTok AWB] Downloaded ${arrayBuf.byteLength}b, type=${contentType}`)

        return { pdf: Buffer.from(arrayBuf), contentType }
    }

    // ─── Seller actions (ánh xạ nút bấm → hành động THẬT trên sàn) ──────────────

    /**
     * Arrange shipment (RTS) for a package.
     * POST /fulfillment/202309/packages/{package_id}/ship — body { handover_method }.
     */
    async shipPackage(packageId: string, handoverMethod: 'PICKUP' | 'DROP_OFF' = 'PICKUP'): Promise<void> {
        const path = `/fulfillment/202309/packages/${packageId}/ship`
        const bodyObj = { handover_method: handoverMethod }
        const bodyStr = JSON.stringify(bodyObj)
        const { url, headers } = this.buildUrl(path, {}, bodyStr)
        const data = await this.httpPost(url, bodyObj, headers)
        if (data.code !== 0) {
            throw new Error(`TikTok shipPackage: [${data.code}] ${data.message || 'Unknown error'}`)
        }
    }

    /** CHỈ ĐỌC (28/12/2026): đơn này cho ĐVVC tới lấy / tự mang ra bưu cục hay không, theo kiện đầu tiên.
     *  GET /fulfillment/202309/packages/{id}/handover_time_slots — tài liệu chính thức: can_pickup, can_drop_off, pickup_slots. */
    async layCachGiao(orderId: string): Promise<{ toiLay: boolean | null; guiBuuCuc: boolean | null; khungGio: { id: string; chu: string }[] }> {
        const don = await this.goiTho('GET', '/order/202309/orders', { ids: orderId })
        if (don?.code !== 0) throw new Error(`TikTok getOrder: [${don?.code}] ${don?.message || 'Unknown error'}`)
        const o = don.data?.orders?.[0]
        if (!o) throw new Error(`Đơn TikTok ${orderId} không tồn tại`)
        const kien = (o.packages || o.package_list || []).map((p: any) => p.id || p.package_id).filter(Boolean)[0]
        if (!kien) throw new Error('Đơn chưa có kiện hàng (package) — TikTok chưa sẵn sàng giao vận chuyển')
        const r = await this.goiTho('GET', `/fulfillment/202309/packages/${encodeURIComponent(String(kien))}/handover_time_slots`)
        if (r?.code !== 0) throw new Error(`TikTok handover_time_slots: [${r?.code}] ${r?.message || 'Unknown error'}`)
        const co = (x: unknown) => (typeof x === 'boolean' ? x : null)
        return { toiLay: co(r.data?.can_pickup), guiBuuCuc: co(r.data?.can_drop_off), khungGio: [] }
    }

    /** Resolve ALL of the order's packages and arrange their shipment (RTS). */
    async shipOrder(orderId: string, handoverMethod: 'PICKUP' | 'DROP_OFF' = 'PICKUP'): Promise<void> {
        const { url, headers } = this.buildUrl('/order/202309/orders', { ids: orderId })
        const data = await this.httpGet(url, headers)
        if (data.code !== 0) throw new Error(`TikTok getOrder: [${data.code}] ${data.message || 'Unknown error'}`)
        const order = data.data?.orders?.[0]
        if (!order) throw new Error(`Đơn TikTok ${orderId} không tồn tại`)
        const packages = order.packages || order.package_list || []
        const packageIds = packages.map((p: any) => p.id || p.package_id).filter(Boolean)
        if (packageIds.length === 0) throw new Error('Đơn chưa có kiện hàng (package) — TikTok chưa sẵn sàng giao vận chuyển')

        // Đơn nhiều kiện: RTS từng kiện. Kiện đã RTS trước đó lỗi thì bỏ qua,
        // chỉ throw khi TẤT CẢ các kiện đều thất bại.
        const errors: string[] = []
        for (const pkgId of packageIds) {
            try {
                await this.shipPackage(String(pkgId), handoverMethod)
            } catch (e: any) {
                errors.push(`Kiện ${pkgId}: ${e.message}`)
            }
        }
        if (errors.length === packageIds.length) {
            throw new Error(errors.join('; '))
        }
        if (errors.length > 0) {
            console.warn(`[TikTok RTS] ${orderId}: ${errors.length}/${packageIds.length} kiện lỗi — ${errors.join('; ')}`)
        }
    }

    /**
     * Seller-initiated order cancellation.
     * POST /return_refund/202309/cancellations — body { order_id, cancel_reason }.
     */
    async cancelOrder(orderId: string, cancelReason = 'seller_cancel_reason_out_of_stock'): Promise<void> {
        const path = '/return_refund/202309/cancellations'
        const bodyObj = { order_id: orderId, cancel_reason: cancelReason }
        const bodyStr = JSON.stringify(bodyObj)
        const { url, headers } = this.buildUrl(path, {}, bodyStr)
        const data = await this.httpPost(url, bodyObj, headers)
        if (data.code !== 0) {
            throw new Error(`TikTok cancelOrder: [${data.code}] ${data.message || 'Unknown error'}`)
        }
    }

    /**
     * Gọi THÔ một API TikTok (tự ký) và trả NGUYÊN body — cho bộ đo đọc hình dạng dữ
     * liệu thật trước khi viết code (11/09/2026: đo lý do từ chối + bằng chứng).
     * Không tự xét `code`: bên gọi tự đọc.
     */
    async goiTho(method: 'GET' | 'POST', path: string, query: Record<string, string> = {}, body?: any): Promise<any> {
        if (method === 'GET') {
            const { url, headers } = this.buildUrl(path, query)
            return this.httpGet(url, headers)
        }
        const bodyObj = body ?? {}
        const { url, headers } = this.buildUrl(path, query, JSON.stringify(bodyObj))
        return this.httpPost(url, bodyObj, headers)
    }

    /**
     * DUYỆT vụ trả — POST /return_refund/202309/returns/{return_id}/approve.
     *
     * Bản cũ LUÔN gửi APPROVE_RETURN. Tài liệu Approve Return: vụ chỉ hoàn tiền phải là
     * APPROVE_REFUND, khách đã gửi hàng về là APPROVE_RECEIVED_PACKAGE ("Chấp nhận bưu
     * kiện trả hàng" trên Seller Center) — gửi sai loại là 25020004. Nay đọc vụ THẬT rồi
     * mới chọn loại (quyetDinhDuyetTikTok).
     */
    async approveReturn(returnId: string): Promise<{ ma: string; nhan: string }> {
        const vu = await this.layVuTra(returnId)
        const qd = quyetDinhDuyetTikTok(vu)
        if (!qd) throw new Error(`TikTok không cho duyệt vụ loại ${vu?.return_type || '?'} ở trạng thái ${vu?.return_status || '?'}`)
        const bodyObj = { decision: qd.ma }
        const { url, headers } = this.buildUrl(`/return_refund/202309/returns/${returnId}/approve`, {}, JSON.stringify(bodyObj))
        const data = await this.httpPost(url, bodyObj, headers)
        if (data.code !== 0) throw new Error(`TikTok duyệt: ${loiTikTokVi(data)}`)
        return qd
    }

    /* ── TỪ CHỐI / KHIẾU NẠI VỤ TRẢ (11/09/2026) ────────────────────────────────
     * Bản cũ `rejectReturn` lấy BỪA lý do đầu tiên (reasons[0]) và LUÔN gửi
     * decision REJECT_RETURN. Đo vụ thật 4042242491051640263: return_type = REFUND
     * (chỉ hoàn tiền) ⇒ phải là REJECT_REFUND, gửi REJECT_RETURN là TikTok trả
     * 25020004 "decision not match reverse type". Nay: chủ shop CHỌN lý do, decision
     * suy theo đúng định nghĩa trong tài liệu, kèm ảnh bằng chứng. */

    /** Lý do từ chối hợp lệ cho ĐÚNG vụ này — GET /return_refund/202309/reject_reasons.
     *  Đo 11/09: trả [{name, text}], text đã là tiếng Việt khi locale vi-VN. */
    async layLyDoTuChoi(returnId: string): Promise<{ name: string; text: string }[]> {
        const { url, headers } = this.buildUrl('/return_refund/202309/reject_reasons', { return_or_cancel_id: returnId, locale: 'vi-VN' })
        const d = await this.httpGet(url, headers)
        if (d.code !== 0) throw new Error(`TikTok reject_reasons: [${d.code}] ${d.message || ''}`)
        return (d.data?.reasons || [])
            .map((r: any) => ({ name: String(r.name || ''), text: String(r.text || r.name || '') }))
            .filter((r: { name: string }) => r.name)
    }

    /** Một vụ trả — POST /return_refund/202309/returns/search theo return_ids. NGUYÊN bản ghi. */
    async layVuTra(returnId: string): Promise<any | null> {
        const bodyObj = { return_ids: [returnId] }
        const { url, headers } = this.buildUrl('/return_refund/202309/returns/search', { page_size: '1' }, JSON.stringify(bodyObj))
        const d = await this.httpPost(url, bodyObj, headers)
        if (d.code !== 0) throw new Error(`TikTok returns/search: [${d.code}] ${d.message || ''}`)
        return d.data?.return_orders?.[0] || null
    }

    /** Lịch sử vụ — GET /return_refund/202309/returns/{id}/records. Đo 11/09: bản ghi
     *  role=BUYER mang `note`, `images[{url,width,height}]`, `videos[{url,cover}]`. */
    async layLichSuVuTra(returnId: string): Promise<any[]> {
        const { url, headers } = this.buildUrl(`/return_refund/202309/returns/${returnId}/records`, { locale: 'vi-VN' })
        const d = await this.httpGet(url, headers)
        if (d.code !== 0) throw new Error(`TikTok returns/records: [${d.code}] ${d.message || ''}`)
        return d.data?.records || []
    }

    /**
     * Tải MỘT ảnh bằng chứng — POST /product/202309/images/upload (multipart, trường
     * `data`). Tài liệu Reject Return: image_id = "Image URI obtained from the Upload
     * Product Image API". Bảng tham số chỉ có app_key/sign/timestamp ⇒ KHÔNG gửi
     * shop_cipher; multipart thì chữ ký không gồm thân. use_case DESCRIPTION_IMAGE vì
     * MAIN/ATTRIBUTE bị TikTok tự cắt về 1:1 khi ngoài 3:4–4:3 — ảnh chụp màn là ảnh ngang.
     */
    async taiAnhBangChung(anh: Uint8Array, tenFile: string, kieu: string): Promise<{ uri: string; url: string; width: number; height: number }> {
        return this.taiAnhLenKho(anh, tenFile, kieu, 'DESCRIPTION_IMAGE')
    }

    /** Ảnh chính của sản phẩm (use_case MAIN_IMAGE: TikTok tự cắt về 1:1 khi ngoài khung 3:4–4:3) — cho đăng bản nháp */
    async taiAnhSanPham(anh: Uint8Array, tenFile: string, kieu: string): Promise<{ uri: string; url: string; width: number; height: number }> {
        return this.taiAnhLenKho(anh, tenFile, kieu, 'MAIN_IMAGE')
    }

    private async taiAnhLenKho(anh: Uint8Array, tenFile: string, kieu: string, dungLam: 'DESCRIPTION_IMAGE' | 'MAIN_IMAGE'): Promise<{ uri: string; url: string; width: number; height: number }> {
        const { url, headers } = this.buildUrl('/product/202309/images/upload', {}, undefined, { noShopCipher: true })
        const form = new FormData()
        form.set('data', new Blob([anh], { type: kieu }), tenFile)
        form.set('use_case', dungLam)
        const r = await fetch(url, { method: 'POST', headers, body: form })
        const text = await r.text()
        let d: any
        try { d = JSON.parse(text) } catch { throw new Error(`TikTok images/upload trả về không phải JSON (HTTP ${r.status}): ${text.slice(0, 200)}`) }
        if (d.code !== 0) throw new Error(`TikTok images/upload: [${d.code}] ${d.message || ''}`)
        const x = d.data || {}
        if (!x.uri) throw new Error(`TikTok images/upload không trả uri: ${JSON.stringify(x).slice(0, 160)}`)
        return { uri: String(x.uri), url: String(x.url || '').trim(), width: Number(x.width) || 0, height: Number(x.height) || 0 }
    }

    // ─── Đăng sản phẩm dạng BẢN NHÁP (29/12/2026 — lib/dangNhapTikTok) ─────────────────────────────
    // Theo tài liệu Partner Center bản 202309 đọc 28/12/2026. VN bắt buộc cây ngành v2.

    /** Ngành TikTok gợi ý theo tên (+ mô tả, ảnh đã tải) — POST categories/recommend. Chỉ trả ngành LÁ dùng được. */
    async goiYNganh(p: { ten: string; moTa?: string; anh?: string[] }): Promise<{ id: string; duong: string; la: boolean; duocPhep: boolean }[]> {
        const d = await this.goiTho('POST', '/product/202309/categories/recommend', {}, {
            category_version: 'v2', locale: 'vi-VN', product_title: p.ten,
            ...(p.moTa ? { description: p.moTa } : {}), ...(p.anh?.length ? { images: p.anh.map(uri => ({ uri })) } : {}),
        })
        if (d.code !== 0) throw new Error(`TikTok gợi ý ngành: ${loiTikTokVi(d)}`)
        // `categories` là MỘT đường từ gốc tới lá (level tăng dần); leaf_category_id là ngành để đăng
        const cay: any[] = [...(d.data?.categories || [])].sort((a, b) => (Number(a.level) || 0) - (Number(b.level) || 0))
        const la = String(d.data?.leaf_category_id || cay.find(c => c.is_leaf)?.id || '')
        if (!la) return []
        const cuoi = cay.find(c => String(c.id) === la)
        const quyen: any[] = Array.isArray(cuoi?.permission_statuses) ? cuoi.permission_statuses : []
        return [{ id: la, duong: cay.map(c => String(c.name || '')).filter(Boolean).join(' > ') || la, la: true, duocPhep: !quyen.length || quyen.some(q => String(q) === 'AVAILABLE') }]
    }

    /** Thuộc tính của một ngành — GET categories/{id}/attributes. NGUYÊN danh sách TikTok trả (is_requried là chính tả của TikTok). */
    async thuocTinhNganhTho(categoryId: string): Promise<any[]> {
        const d = await this.goiTho('GET', `/product/202309/categories/${encodeURIComponent(String(categoryId))}/attributes`, { category_version: 'v2', locale: 'vi-VN' })
        if (d.code !== 0) throw new Error(`TikTok thuộc tính ngành: ${loiTikTokVi(d)}`)
        return d.data?.attributes || []
    }

    /** Luật của ngành (giấy chứng nhận, COD, kích thước gói, bảng cỡ) — GET categories/{id}/rules */
    async luatNganhTho(categoryId: string): Promise<any> {
        const d = await this.goiTho('GET', `/product/202309/categories/${encodeURIComponent(String(categoryId))}/rules`, { category_version: 'v2', locale: 'vi-VN' })
        if (d.code !== 0) throw new Error(`TikTok luật ngành: ${loiTikTokVi(d)}`)
        return d.data || {}
    }

    /** Kho gửi hàng của gian — GET logistics/202309/warehouses */
    async dsKhoGui(): Promise<{ id: string; ten: string; macDinh: boolean; dungDuoc: boolean }[]> {
        const d = await this.goiTho('GET', '/logistics/202309/warehouses')
        if (d.code !== 0) throw new Error(`TikTok danh sách kho: ${loiTikTokVi(d)}`)
        return (d.data?.warehouses || []).map((k: any) => ({
            id: String(k.id), ten: String(k.name || ''), macDinh: k.is_default === true,
            dungDuoc: String(k.effect_status || 'ENABLED') === 'ENABLED' && String(k.type || 'SALES_WAREHOUSE') === 'SALES_WAREHOUSE',
        }))
    }

    /**
     * Tạo sản phẩm dạng BẢN NHÁP — POST /product/202309/products với save_mode AS_DRAFT.
     * ⛔ Bỏ trống save_mode là TikTok hiểu LISTING (lên bán + gửi duyệt ngay) ⇒ hàm này LUÔN tự ghi AS_DRAFT, thân gửi vào có chế độ
     * khác thì từ chối. Người bấm đăng bản nháp trên TikTok Seller Center.
     */
    async taoBanNhap(than: Record<string, any>): Promise<{ productId: string; skus: { id: string; sellerSku: string }[]; canhBao: string[] }> {
        if (than?.save_mode !== undefined && than.save_mode !== 'AS_DRAFT') throw new Error('Kengi chỉ tạo bản nháp trên TikTok — không tự đăng bán (save_mode phải là AS_DRAFT)')
        const d = await this.goiTho('POST', '/product/202309/products', {}, { ...than, save_mode: 'AS_DRAFT' })
        if (d.code !== 0) throw new Error(`TikTok tạo bản nháp: ${loiTikTokVi(d)}`)
        const id = String(d.data?.product_id || '')
        if (!id) throw new Error(`TikTok tạo bản nháp không trả mã sản phẩm: ${JSON.stringify(d.data || {}).slice(0, 160)}`)
        return {
            productId: id, skus: (d.data?.skus || []).map((s: any) => ({ id: String(s.id || ''), sellerSku: String(s.seller_sku || '') })),
            canhBao: (d.data?.warnings || []).map((w: any) => String(w?.message || '')).filter(Boolean),
        }
    }

    /** TỪ CHỐI vụ trả kèm ảnh — POST /return_refund/202309/returns/{id}/reject. */
    async tuChoiVuTra(returnId: string, p: {
        decision: string; rejectReason: string; comment?: string
        images: { image_id: string; mime_type: string; width: number; height: number }[]
    }): Promise<any> {
        const bodyObj: any = { decision: p.decision, reject_reason: p.rejectReason }
        if (p.comment) bodyObj.comment = p.comment
        if (p.images.length) bodyObj.images = p.images
        const { url, headers } = this.buildUrl(`/return_refund/202309/returns/${returnId}/reject`, {}, JSON.stringify(bodyObj))
        const d = await this.httpPost(url, bodyObj, headers)
        if (d.code !== 0) throw new Error(`TikTok từ chối: ${loiTikTokVi(d)}`)
        return d.data ?? {}
    }

    /**
     * Real settlement for an order — GET /finance/202309/orders/{order_id}/statement_transactions.
     * Amounts come back as strings; fee = revenue - settlement when no explicit
     * fee field is present. Returns null when the order isn't settled yet.
     * affiliateFee (10/11/2026, TT-02): hoa hồng affiliate ĐÃ NẰM TRONG feeAmount — xem hoaHongAffiliateTikTok; null = chưa đọc được.
     * NÉM LoiTikTokGioiHan khi TikTok bóp hạn mức (36009002, 17/11/2026) — trước đây trả null như "chưa đối soát" nên lượt
     * bị chặn hiện thành "sàn chưa có số". Cổng tài chính (httpGet ở trên) đã ném sẵn; dòng kiểm dưới cho chắc khi httpGet bị thay.
     */
    async getOrderSettlement(orderId: string): Promise<{ settlementAmount: number; feeAmount: number; revenueAmount: number; affiliateFee: number | null } | null> {
        const path = `/finance/202309/orders/${orderId}/statement_transactions`
        const { url, headers } = this.buildUrl(path, {})
        const data = await this.httpGet(url, headers)
        if (laPhanHoiGioiHan(data)) throw new LoiTikTokGioiHan(Date.now(), false, String(data?.message || '').slice(0, 120))
        if (data.code !== 0) {
            // Đơn chưa được đối soát/quyết toán — không phải lỗi cứng
            console.warn(`[TikTok Settlement] ${orderId}: [${data.code}] ${data.message}`)
            return null
        }

        const txs = data.data?.statement_transactions || []
        if (txs.length === 0) return null

        let settlement = 0, revenue = 0, fee = 0
        for (const t of txs) {
            settlement += Number(t.settlement_amount || 0)
            revenue += Number(t.revenue_amount || 0)
            fee += Math.abs(Number(t.fee_amount ?? t.fee_and_tax_amount ?? t.fee_tax_amount ?? 0))
        }
        if (fee === 0 && revenue > settlement) fee = revenue - settlement
        return { settlementAmount: settlement, feeAmount: fee, revenueAmount: revenue, affiliateFee: hoaHongAffiliateTikTok(txs) }
    }

    // ─── Customer Service Chat (IM) ─────────────────────────────────────────────
    // Docs: /customer_service/202309/* — message content là chuỗi JSON.

    /** Parse TikTok IM message content (JSON string) to display text + image. */
    private parseImContent(type: string, raw: string): { content: string; imageUrl?: string } {
        let parsed: any = {}
        try { parsed = JSON.parse(raw || '{}') } catch { }
        const t = (type || '').toUpperCase()
        if (t === 'TEXT') return { content: parsed.content || '' }
        if (t === 'IMAGE') return { content: '[Hình ảnh]', imageUrl: parsed.url || parsed.image_url || '' }
        if (t === 'ORDER_CARD') return { content: `[Đơn hàng #${parsed.order_id || ''}]` }
        if (t === 'PRODUCT_CARD') return { content: `[Sản phẩm: ${parsed.title || parsed.product_id || ''}]` }
        return { content: parsed.content || `[${type}]` }
    }

    /**
     * List chat conversations — GET /customer_service/202309/conversations.
     * Trả về shape giống ShopeeService.getConversationList để route dùng chung.
     */
    async getConversationList(params: { pageSize?: number; offset?: string } = {}): Promise<{
        conversations: Array<{
            conversationId: string
            toId: number | string
            toName: string
            toAvatar: string
            lastMessage: string
            lastMessageType: string
            lastSenderId: number | string
            unreadCount: number
            pinned: boolean
            lastMessageTimestamp: number
            lastReadMessageId: string
        }>
        hasMore: boolean
        nextOffset: string
    }> {
        /* Mỗi lượt gọi MỘT trang (page_size ≤ 20, tài liệu 30/10/2026). Bản cũ gom tới 10 trang (200 hội thoại) mỗi lần hỏi, mà
         * web hỏi lại 15 giây/lần ⇒ cạn hạn mức 10.000 lượt/ngày của TikTok (lỗi 45101004) chỉ sau vài giờ mở trang. Trang sau
         * lật bằng offset = next_page_token. locale vi-VN: tin hệ thống trả tiếng Việt. */
        const query: Record<string, string> = { page_size: String(Math.min(20, Math.max(1, Number(params.pageSize) || 20))), locale: 'vi-VN' }
        if (params.offset) query.page_token = params.offset
        const { url, headers } = this.buildUrl('/customer_service/202309/conversations', query)
        const data = await this.httpGet(url, headers)
        if (data.code !== 0) throw new Error(`TikTok conversations: [${data.code}] ${data.message || 'Unknown error'}`)
        const all: any[] = data.data?.conversations || []
        const nextOffset = String(data.data?.next_page_token || '')

        const conversations = all.map((c: any) => {
            // Người mua = participant role BUYER; hội thoại có thêm CUSTOMER_SERVICE thì "không phải SHOP" bắt nhầm nhân viên
            const ds: any[] = c.participants || []
            const buyer = ds.find((p: any) => (p.role || '').toUpperCase() === 'BUYER') || ds.find((p: any) => (p.role || '').toUpperCase() !== 'SHOP') || {}
            const latest = c.latest_message || {}
            const { content } = this.parseImContent(latest.type, latest.content)
            // create_time: epoch giây (chuẩn hóa nếu sàn trả ms)
            let ts = Number(latest.create_time || c.create_time || 0)
            if (ts > 1e12) ts = Math.floor(ts / 1000)
            return {
                conversationId: String(c.id || ''),
                toId: buyer.im_user_id || '',
                toName: buyer.nickname || 'Khách TikTok',
                toAvatar: buyer.avatar || '',
                lastMessage: content,
                lastMessageType: (latest.type || 'TEXT').toLowerCase(),
                lastSenderId: latest.sender?.im_user_id || '',
                unreadCount: c.unread_count || 0,
                pinned: false,
                lastMessageTimestamp: ts,
                lastReadMessageId: '',
            }
        })
        conversations.sort((a, b) => (b.lastMessageTimestamp || 0) - (a.lastMessageTimestamp || 0))
        return { conversations, hasMore: !!nextOffset, nextOffset }
    }

    /**
     * Messages of one conversation — GET /customer_service/202309/conversations/{id}/messages.
     */
    async getMessages(conversationId: string, params: { pageSize?: number; offset?: string } = {}): Promise<{
        messages: Array<{
            messageId: string
            messageType: string
            content: string
            imageUrl?: string
            fromId: number | string
            fromName: string
            fromRole: string
            createdTimestamp: number
            sourceContent?: any
            /** bản chữ dễ đọc TikTok trả cho tin không phải chữ (need_plaintext) */
            plaintext?: string
            /** is_visible = false: TikTok bảo không hiện cho nhân viên */
            isVisible: boolean
        }>
        hasMore: boolean
        nextOffset: string
    }> {
        /* TikTok chỉ cho page_size 1..10 (lỗi 36009004 "PageSize is invalid … <= 10" — đo prod 30/10/2026 ngay sau khi được
         * cấp scope chat: danh sách hội thoại về mà khung tin nhắn trống). Muốn 25 tin thì lật trang bằng page_token tới khi
         * đủ hoặc hết; trần 50 tin một lượt (mỗi trang một lượt gọi). */
        // Mặc định 10 tin = MỘT lượt gọi (hạn mức 10.000 lượt/ngày, web hỏi lại đều) — xem thêm bằng offset
        const can = Math.min(50, Math.max(1, Number(params.pageSize) || 10))
        let token = params.offset || ''
        const tho: any[] = []
        let conTrang = true
        while (tho.length < can && conTrang) {
            // need_plaintext: thẻ sản phẩm / đơn / thông báo… trả thêm bản chữ dễ đọc; locale vi-VN: tin hệ thống tiếng Việt
            const query: Record<string, string> = { page_size: String(Math.min(10, can - tho.length)), sort_order: 'DESC', need_plaintext: 'true', locale: 'vi-VN' }
            if (token) query.page_token = token
            const { url, headers } = this.buildUrl(`/customer_service/202309/conversations/${conversationId}/messages`, query)
            const data = await this.httpGet(url, headers)
            if (data.code !== 0) throw new Error(`TikTok messages: [${data.code}] ${data.message || 'Unknown error'}`)
            tho.push(...(data.data?.messages || []))
            token = String(data.data?.next_page_token || '')
            conTrang = !!token
        }

        const messages = tho.map((m: any) => {
            const { content, imageUrl } = this.parseImContent(m.type, m.content)
            let ts = Number(m.create_time || 0)
            if (ts > 1e12) ts = Math.floor(ts / 1000)
            return {
                messageId: String(m.id || ''),
                messageType: (m.type || 'TEXT').toLowerCase(),
                content,
                imageUrl,
                fromId: m.sender?.im_user_id || '',
                fromName: m.sender?.nickname || '',
                // BUYER | SHOP (trả lời tự động / FAQ của gian) | CUSTOMER_SERVICE (nhân viên) | ROBOT (chatbot TikTok) | SYSTEM — tài liệu 30/10/2026
                fromRole: (m.sender?.role || '').toUpperCase(),
                createdTimestamp: ts,
                sourceContent: m.content,
                plaintext: typeof m.plaintext === 'string' && m.plaintext.trim() ? m.plaintext.trim() : undefined,
                isVisible: m.is_visible !== false,
            }
        })
        return { messages, hasMore: !!token, nextOffset: token }
    }

    /**
     * Send a text message — POST /customer_service/202309/conversations/{id}/messages.
     */
    async sendMessage(conversationId: string, content: string): Promise<{ messageId: string; conversationId: string }> {
        const path = `/customer_service/202309/conversations/${conversationId}/messages`
        const bodyObj = { type: 'TEXT', content: JSON.stringify({ content }) }
        const bodyStr = JSON.stringify(bodyObj)
        const { url, headers } = this.buildUrl(path, {}, bodyStr)
        const data = await this.httpPost(url, bodyObj, headers)
        if (data.code !== 0) throw new Error(`TikTok sendMessage: [${data.code}] ${data.message || 'Unknown error'}`)
        return { messageId: String(data.data?.message_id || ''), conversationId }
    }

    /**
     * Mark a conversation as read — POST /customer_service/202309/conversations/{id}/messages/read.
     */
    async readConversation(conversationId: string): Promise<void> {
        const path = `/customer_service/202309/conversations/${conversationId}/messages/read`
        const bodyObj = {}
        const bodyStr = JSON.stringify(bodyObj)
        const { url, headers } = this.buildUrl(path, {}, bodyStr)
        const data = await this.httpPost(url, bodyObj, headers)
        if (data.code !== 0) throw new Error(`TikTok readConversation: [${data.code}] ${data.message || 'Unknown error'}`)
    }

    // ─── Returns / Refunds ──────────────────────────────────────────────────────

    /**
     * Fetch return/refund requests via POST /return_refund/202309/returns/search.
     * Returns the same record shape as ShopeeService.fetchReturns so the
     * /channels/:id/sync-returns route can treat both platforms uniformly.
     */
    async fetchReturns(params: { since?: Date; until?: Date }) {
        if (!this.credentials.shopId) {
            throw new Error('TikTok getReturns: thiếu shop_cipher — vui lòng kết nối lại (authorize) TikTok Shop')
        }
        const path = '/return_refund/202309/returns/search'
        const all: any[] = []
        let pageToken: string | undefined
        // Trần cũ 10 trang (500 phiếu) VỨT LẶNG LẼ phần dư khi còn next_page_token.
        // Nâng 40 trang (2000) + gắn cờ truncated khi vẫn còn — cùng bệnh với Shopee.
        const PAGE_CAP = 40
        for (let i = 0; i < PAGE_CAP; i++) {
            const query: Record<string, string> = { page_size: '50' }
            if (pageToken) query.page_token = pageToken
            const bodyObj: any = {}
            if (params.since) {
                bodyObj.create_time_ge = Math.floor(params.since.getTime() / 1000)
                // Mốc kết thúc chọn được (mặc định = bây giờ)
                bodyObj.create_time_le = Math.min(
                    params.until ? Math.floor(params.until.getTime() / 1000) : Math.floor(Date.now() / 1000),
                    Math.floor(Date.now() / 1000),
                )
            }
            const bodyStr = JSON.stringify(bodyObj)
            const { url, headers } = this.buildUrl(path, query, bodyStr)
            const data = await this.httpPost(url, bodyObj, headers)
            if (data.code !== 0) {
                throw new Error(`TikTok getReturns: [${data.code}] ${data.message || 'Unknown error'}`)
            }
            all.push(...(data.data?.return_orders || []))
            pageToken = data.data?.next_page_token || undefined
            if (!pageToken) break
        }
        const out: any = all.map(r => this.mapReturn(r))
        if (pageToken) {
            out.truncated = true
            console.warn(`[TikTok Returns] CHẠM TRẦN ${PAGE_CAP} trang (${all.length} phiếu) mà sàn vẫn còn — có phiếu bị sót, kéo lại khoảng hẹp hơn`)
        }
        return out
    }

    private mapReturn(r: any) {
        // TikTok v202309 return_status → internal status (same vocab as ShopeeService.mapReturn)
        const RETURN_STATUS_MAP: Record<string, string> = {
            RETURN_OR_REFUND_REQUEST_PENDING: 'pending',
            AWAITING_BUYER_SHIP: 'approved',
            BUYER_SHIPPED_ITEM: 'approved',
            REJECT_RECEIVE_PACKAGE: 'rejected',
            REFUND_OR_RETURN_REQUEST_REJECT: 'rejected',
            RETURN_OR_REFUND_REQUEST_CANCEL: 'rejected',
            RETURN_OR_REFUND_REQUEST_SUCCESS: 'refunded',
            RETURN_OR_REFUND_REQUEST_COMPLETE: 'refunded',
        }
        const num = (v: any) => { const n = parseFloat(v); return isNaN(n) ? 0 : n }
        return {
            returnSn: String(r.return_id || ''),
            orderSn: String(r.order_id || ''),
            status: RETURN_STATUS_MAP[r.return_status] || 'pending',
            platformStatus: r.return_status || '',
            reason: r.return_reason_text || r.return_reason || '',
            textReason: r.return_reason_text || '',
            refundAmount: num(r.refund_amount?.refund_total),
            currency: r.refund_amount?.currency || 'VND',
            trackingNumber: r.return_tracking_number || '',
            images: [],
            items: (r.return_line_items || []).map((li: any) => ({
                itemId: String(li.order_line_item_id || li.return_line_item_id || ''),
                name: li.product_name || li.sku_name || '',
                modelName: li.sku_name || '',
                amount: 1, // TikTok return_line_items là từng đơn vị sản phẩm
                itemPrice: num(li.refund_amount?.refund_total),
            })),
            createTime: r.create_time ? new Date(r.create_time * 1000) : new Date(),
            updateTime: r.update_time ? new Date(r.update_time * 1000) : new Date(),
            needReturn: r.return_type === 'RETURN_AND_REFUND',
            disputeReason: '',
            /** Tranh chấp sàn (đo 09/10/2026: IN_PROGRESS khi khách đưa vụ lên sàn, rồi SUPPORT_BUYER…) —
             *  returnSync ghi "[Tranh chấp TikTok]" khi đổi để nhắc xác nhận bằng chứng 24 giờ. */
            arbitrationStatus: r.arbitration_status ? String(r.arbitration_status) : null,
        }
    }

    // ─── Mappers ─────────────────────────────────────────────────────────────────

    /**
     * ISO 4217 currencies with NO minor unit (zero decimal places). TikTok Shop
     * returns amounts in the smallest currency unit for currencies that HAVE a
     * minor unit (USD/EUR → cents, divide by 100), but for these currencies the
     * value is already the full amount — dividing would give 1/100th the real value
     * (e.g. a 500,000 VND order showing as 5,000 VND).
     */
    private static readonly ZERO_DECIMAL_CURRENCIES = new Set([
        'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW',
        'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
    ])

    /** Minor-unit divisor for a currency: 1 for zero-decimal (VND, JPY, …), else 100. */
    private minorUnitFactor(currency?: string): number {
        const code = (currency || '').toUpperCase()
        return TikTokService.ZERO_DECIMAL_CURRENCIES.has(code) ? 1 : 100
    }

    /** Parse a TikTok money string into the major currency unit, currency-aware. */
    private toMajor(raw: any, factor: number): number {
        return parseFloat(raw || '0') / factor
    }

    private mapOrder(o: any): PlatformOrder {
        const addr = o.recipient_address || {}
        const payment = o.payment || {}
        // TikTok returns amounts in the smallest unit for minor-unit currencies
        // (USD/EUR cents) but as the full amount for zero-decimal ones (VND, JPY…).
        // Resolve the order currency once and convert all money fields accordingly.
        const currency = payment.currency || o.currency || o.line_items?.[0]?.currency
        const factor = this.minorUnitFactor(currency)

        /* GIÁ BÁN TRÊN SÀN, KHÔNG PHẢI SỐ KHÁCH TRẢ (chủ shop quyết 06/09/2026).
         *
         * `sale_price` TikTok trả về = original − seller_discount − platform_discount,
         * tức là số KHÁCH TRẢ sau cả giảm giá do TIKTOK tài trợ. Nhưng phần TikTok
         * tài trợ thì TikTok hoàn lại cho shop khi quyết toán — doanh thu của shop
         * là giá SAU giảm giá shop, TRƯỚC giảm giá sàn (statement gọi là
         * `net_sales_amount` / `after_seller_discounts_subtotal_amount`).
         *
         * Đo 06/09/2026 trên TIK-585423055781791145: gross 1.856.000 − shop giảm
         * 259.840 = 1.596.160 (giá bán sàn); ta lưu 1.101.350 = 1.596.160 − 494.810
         * (TikTok bù). Tính trên 183 đơn đã đối soát: doanh thu ghi THIẾU ~20%,
         * và "phí 27%" là 22,4% chia cho mẫu số thiếu. Cùng quy ước với Shopee
         * (giá dòng sau giảm giá shop, trước voucher Shopee) và với hoá đơn
         * ("xuất hàng bán, không phải xuất khách trả").
         *
         * `discount` giữ phần GIẢM GIÁ SHOP (giống Shopee: original − discounted);
         * phần sàn bù không phải giảm giá của shop nên không ghi vào đó.
         * Dòng TikTok v202309 là MỖI ĐƠN VỊ một dòng (quantity 1); cộng
         * platform_discount một lần theo dòng để lỡ có quantity > 1 cũng không
         * nhân sai. */
        const items: PlatformOrderItem[] = (o.line_items || o.order_line_list || []).map((item: any) => {
            const qty = item.quantity || 1
            const khachTra = this.toMajor(item.sale_price || item.original_price, factor)
            const sanBu = this.toMajor(item.platform_discount, factor)
            const shopGiam = this.toMajor(item.seller_discount, factor)
            const lineTotal = khachTra * qty + sanBu
            return {
                externalItemId: item.id || item.order_line_id,
                productName: item.product_name || item.sku_name || '',
                sku: item.seller_sku || item.sku_id || '',
                quantity: qty,
                unitPrice: Math.round(lineTotal / qty),
                discount: shopGiam,
                lineTotal,
            }
        })

        // TikTok v202309 returns `status` as a string enum (COMPLETED, IN_TRANSIT,
        // AWAITING_SHIPMENT, etc.). Earlier API versions used numeric codes. Accept
        // both `status` and `order_status` for resilience.
        const rawStatus = (o.status || o.order_status)?.toString() || ''

        return {
            externalOrderId: o.id || o.order_id,
            orderNumber: `TIK-${o.id || o.order_id}`,
            platform: 'tiktok',
            status: this.mapStatus(rawStatus),
            externalStatus: rawStatus,
            customerName: addr.name || addr.full_name || 'Khách TikTok',
            customerPhone: addr.phone_number || addr.phone || '',
            shippingAddress: [addr.address_detail, addr.district, addr.city, addr.region_code].filter(Boolean).join(', '),
            subtotal: items.reduce((s, i) => s + i.lineTotal, 0),
            discount: 0,
            shippingFee: this.toMajor(payment.shipping_fee || o.shipping_fee, factor),
            total: items.reduce((s, i) => s + i.lineTotal, 0),
            paymentMethod: payment.payment_method || 'TikTok',
            paymentStatus: this.mapPaymentStatus(rawStatus),
            trackingNumber: o.tracking_number || undefined,
            shippingCarrier: o.shipping_provider || o.shipping_provider_id || undefined,
            items,
            createdAt: o.create_time ? new Date(o.create_time * 1000).toISOString() : new Date().toISOString(),
            paidAt: o.paid_time ? new Date(o.paid_time * 1000).toISOString() : undefined,
            /**
             * LÚC ĐVVC LẤY HÀNG, KHÔNG PHẢI LÚC NGƯỜI BÁN BẤM SẴN SÀNG.
             *
             * `rts_time` = Ready-To-Ship: người bán vừa xác nhận sẽ giao, đơn
             * mới chuyển sang AWAITING_COLLECTION — hàng còn nằm ở kho mình,
             * có khi cả ngày sau shipper mới qua lấy. Dùng nó cho tab "ĐVVC đã
             * lấy hàng hôm nay" là sai hai chiều: kể thừa đơn mới bấm hôm nay
             * mà chưa ai lấy, và bỏ sót đơn bấm hôm qua nhưng shipper lấy hôm
             * nay. `collection_time` mới là lúc lấy thật (đơn sang IN_TRANSIT).
             *
             * Chỉ lùi về `rts_time` khi đơn ĐÃ qua khâu lấy hàng mà sàn không
             * trả collection_time — để dữ liệu cũ không trắng ngày gửi. Đơn
             * chưa được lấy thì để TRỐNG, đừng đoán.
             */
            shippedAt: o.collection_time
                ? new Date(o.collection_time * 1000).toISOString()
                : (o.rts_time && DA_QUA_LAY_HANG.has(this.mapStatus(rawStatus))
                    ? new Date(o.rts_time * 1000).toISOString()
                    : undefined),
            deliveredAt: o.delivery_time ? new Date(o.delivery_time * 1000).toISOString() : undefined,
        }
    }

    protected mapStatus(s: string): string {
        // Giữ NGUYÊN trạng thái gốc TikTok (UPPERCASE) — frontend tabs/badge và
        // stats backend đều thiết kế theo native status (như Shopee). Quy đổi về
        // lowercase trước đây làm AWAITING_COLLECTION (chờ lấy hàng) rơi nhầm
        // tab "Chờ xử lý" thay vì "Đã xử lý". Chỉ dịch mã số API cũ → enum.
        const NUMERIC: Record<string, string> = {
            '100': 'UNPAID', '105': 'ON_HOLD',
            '111': 'AWAITING_SHIPMENT', '112': 'AWAITING_COLLECTION',
            '114': 'PARTIALLY_SHIPPING', '121': 'IN_TRANSIT',
            '122': 'DELIVERED', '130': 'COMPLETED', '140': 'CANCELLED',
        }
        return NUMERIC[s] || s || 'UNPAID'
    }

    protected mapPaymentStatus(s: string): string {
        if (['100', 'UNPAID'].includes(s)) return 'unpaid'
        if (['140', 'CANCELLED'].includes(s)) return 'refunded'
        return 'paid'
    }
}
