import { PlatformService, PlatformCredentials, PlatformOrder, PlatformOrderItem, PlatformProduct, TokenResponse, DanhMucSan } from './base'
import { proxyCircuitOpen, proxyCircuitError, noteProxySuccess, noteProxyFailure, goiQuaProxy, docHetPhanHoi } from '../../lib/proxyBreaker'
import { moTaLoi } from '../../lib/gomLoi'
import { hoiKep } from '../../lib/hoiKep'
import { guiJsonKemBase64, CHO_BASE64 } from '../../lib/khoiVideo'
// flashSaleKiemGia không import gì ⇒ không vòng import
import { tonNguoiBan } from '../../lib/flashSaleKiemGia'

// ═══════════════════════════════════════════════════════════════════════════════
//  SHOPEE OPEN PLATFORM v2.0
//  Docs: https://open.shopee.com/documents/v2/v2.order
// ═══════════════════════════════════════════════════════════════════════════════

const SHOPEE_HOST = 'https://partner.shopeemobile.com'
const SHOPEE_API = `${SHOPEE_HOST}/api/v2`

// Kênh HỎA TỐC (Instant Delivery — giao ≤4h): get_channel_list đánh dấu bằng
// service_type_identifier='instant'. Cache theo shop vì fetchOrders chạy mỗi
// trang mỗi lượt cron mà danh sách kênh gần như không bao giờ đổi; lỗi thì
// cache RỖNG ngắn hạn để không dội API — đơn chỉ tạm thiếu cờ, lượt sau vá.
const INSTANT_CACHE_OK_MS = 6 * 3600 * 1000
const INSTANT_CACHE_ERR_MS = 30 * 60 * 1000
const instantChannelCache = new Map<string, { ids: Set<number>; at: number; ttl: number }>()
/** Lượt đang hỏi get_channel_list của từng shop — đơn dồn về lúc đệm vừa hết hạn thì chờ chung, không mỗi đơn một lời gọi (19/12/2026). */
const instantChannelDangHoi = new Map<string, Promise<Set<number>>>()

/**
 * Tin chat do GIAN gửi (nhân viên, tự động trả lời, voucher/combo Shopee gửi thay gian…) hay do KHÁCH gửi.
 * get_message: `from_id` là mã TÀI KHOẢN người gửi, `from_shop_id` mới là mã GIAN người gửi. Bản cũ so from_id
 * với shopId ⇒ không bao giờ khớp, mọi tin hiện bên khách (24/10/2026). Khách tự có gian riêng thì from_shop_id
 * là gian CỦA HỌ ⇒ vẫn khác gian mình — đúng là tin khách.
 */
export function laTinCuaGian(m: { fromShopId?: number | string | null }, shopId: number | string | null | undefined): boolean {
    const gian = String(shopId ?? '').trim()
    if (!gian || gian === '0') return false
    return String(m.fromShopId ?? '') === gian
}

/** Tin tự động trả lời của gian (status auto_reply / offwork_autoreply) — không phải người gõ. */
export function laTinTuDong(m: { status?: string | null }): boolean {
    return /auto_?reply/i.test(String(m.status || ''))
}

/** Một tin Shopee (đã map ở getMessages) — phần chatbot gợi ý cần */
export interface TinShopeeGoiY {
    messageId: string
    messageType: string
    content: string
    /** mã TÀI KHOẢN người gửi — tin khách thì là người mua (to_id khi gửi trả lời) */
    fromId?: number | string
    fromShopId?: number | string
    status?: string
    source?: string
    itemId?: string
    orderSn?: string
    sourceContent?: any
}
type LuotHoiThoai = { role: 'user' | 'model'; parts: { text: string }[] }

/** Chữ của một tin để AI đọc. Thẻ sản phẩm / tin nhắn từ trang sản phẩm ⇒ kèm TÊN hàng của gian (tenSanPham: itemId → tên) —
 *  công cụ tra sản phẩm tìm theo tên / SKU, không theo mã sản phẩm Shopee. */
export function chuTinShopee(m: TinShopeeGoiY, tenSanPham: Map<string, string>): string {
    const sp = m.itemId ? (tenSanPham.get(m.itemId) || `mã ${m.itemId} trên Shopee`) : ''
    switch (m.messageType) {
        case 'text': return sp ? `${m.content} (nhắn từ trang sản phẩm: ${sp})` : m.content
        case 'item': case 'product': return `[Gửi thẻ sản phẩm: ${sp || 'không rõ'}]`
        case 'item_list': {
            const ten = (Array.isArray(m.sourceContent?.chat_product_infos) ? m.sourceContent.chat_product_infos : [])
                .map((x: any) => String(x?.name || '').trim()).filter(Boolean).slice(0, 5)
            return `[Gửi danh sách sản phẩm${ten.length ? `: ${ten.join('; ')}` : ''}]`
        }
        case 'order': return `[Gửi thẻ đơn hàng${m.orderSn ? ` #${m.orderSn}` : ''}]`
        case 'image': return '[Gửi ảnh]'
        case 'video': return '[Gửi video]'
        case 'sticker': return '[Gửi sticker]'
        default: return String(m.content || '')
    }
}

/**
 * Câu KHÁCH cần trả lời + lịch sử, cho chatbot soạn nháp / tự trả lời (24/10/2026). ds: cũ → mới.
 * Câu hỏi = các tin khách sau lần cuối gian ĐÃ TRẢ LỜI — tin Shopee tự sinh thay gian (source server: lời chào tự động,
 * voucher, combo…) không tính là đã trả lời; tin chatbot của mình gửi (daGui, hoặc auto_reply qua openapi) thì tính.
 * Không có ⇒ null (khách chưa hỏi gì mới). nguoiMuaId = người gửi tin khách cuối (to_id khi trả lời).
 * Lịch sử: ≤ 12 lượt, gộp tin liền nhau cùng bên, lượt đầu là khách (Gemini đòi user / model xen kẽ).
 *
 * daGui = tin chatbot đã gửi; dạng Map thì kèm mã TIN KHÁCH mà nó trả lời (nhật ký). Tin chatbot chỉ trả lời TỚI tin khách
 * đó: khách nhắn thêm lúc máy đang soạn (sau lúc đọc hội thoại, trước lúc gửi) thì câu trả lời đứng SAU tin ấy mà chưa hề
 * đọc nó — đo 27/10/2026: tin như thế bị coi là đã trả lời và bỏ sót. Người của gian trả lời thì tính hết các tin trước.
 */
export function tachCauHoiShopee(ds: TinShopeeGoiY[], shopId: number | string, tenSanPham: Map<string, string>, daGui: Set<string> | Map<string, string | null> = new Set()):
    { cauHoi: string; lichSu: LuotHoiThoai[]; tinCuoiId: string; nguoiMuaId: string } | null {
    const traLoiToi: Map<string, string | null> = daGui instanceof Map ? daGui : new Map([...daGui].map(id => [id, null]))
    const nguoiTraLoi = (m: TinShopeeGoiY) => laTinCuaGian(m, shopId) && (m.source !== 'server' || traLoiToi.has(m.messageId))
    // daTraToi: vị trí tin cuối đã được trả lời (tin khách tới đó coi như xong); i: câu trả lời cuối — lịch sử dừng ở đây
    let daTraToi = -1, i = -1
    ds.forEach((m, viTri) => {
        if (!nguoiTraLoi(m)) return
        i = viTri
        const tinKhach = traLoiToi.get(m.messageId)
        const j = tinKhach ? ds.findIndex(x => x.messageId === tinKhach) : -1
        daTraToi = Math.max(daTraToi, j >= 0 && j < viTri ? j : viTri)
    })
    const hoi = ds.filter((m, viTri) => viTri > daTraToi && !laTinCuaGian(m, shopId))
    const cauHoi = hoi.map(m => chuTinShopee(m, tenSanPham).trim()).filter(Boolean).join('\n').slice(0, 2000)
    if (!cauHoi) return null
    const trongHoi = new Set(hoi)
    const lichSu: LuotHoiThoai[] = []
    for (const m of ds.slice(0, i + 1).filter(x => !trongHoi.has(x))) {
        const text = chuTinShopee(m, tenSanPham).trim().slice(0, 2000)
        if (!text) continue
        const role = laTinCuaGian(m, shopId) ? 'model' : 'user'
        const cuoi = lichSu[lichSu.length - 1]
        if (cuoi && cuoi.role === role) cuoi.parts[0]!.text = `${cuoi.parts[0]!.text}\n${text}`.slice(-2000)
        else lichSu.push({ role, parts: [{ text }] })
    }
    let gon = lichSu.slice(-12)
    while (gon.length && gon[0]!.role !== 'user') gon = gon.slice(1)
    const cuoi = hoi[hoi.length - 1]!
    return { cauHoi, lichSu: gon, tinCuoiId: cuoi.messageId, nguoiMuaId: String(cuoi.fromId ?? '') }
}

export class ShopeeService extends PlatformService {
    get platformName() { return 'shopee' }

    // ─── Auth ────────────────────────────────────────────────────────────────────

    private sign(path: string, timestamp: number): string {
        const { apiKey: partnerId, apiSecret } = this.credentials
        const baseString = `${partnerId}${path}${timestamp}`
        return this.hmacSha256(baseString, apiSecret)
    }

    private signWithToken(path: string, timestamp: number): string {
        const { apiKey: partnerId, apiSecret, accessToken, shopId } = this.credentials
        const baseString = `${partnerId}${path}${timestamp}${accessToken}${shopId}`
        return this.hmacSha256(baseString, apiSecret)
    }

    // ─── Egress qua proxy Tino (IP tĩnh đã whitelist) ─────────────────────────────
    // Cloud Run có IP egress ĐỘNG → Shopee chặn source_ip_undeclared. Nếu có
    // SHOPEE_FORWARD_PROXY thì mọi call Shopee đi qua proxy chuyển tiếp câm trên
    // Tino (backend VẪN tự ký, proxy chỉ forward). Chưa cấu hình → gọi thẳng như
    // cũ (fallback an toàn, không đổi hành vi). Chỉ override cho Shopee, các sàn
    // khác (TikTok/Lazada) dùng httpGet/httpPost gốc ở base.
    // Proxy Tino là hosting dùng chung: request lớn (batch 50 đơn, catalog sản
    // phẩm) hay bị treo tới khi undici bỏ cuộc và ném "fetch failed" trần trụi —
    // route sync bắt được thì đã 500, không bắt thì chạm trần 300s của Cloud Run.
    // Nên phải TỰ đặt hạn giờ + thử lại, và nói rõ đã treo ở đâu.
    private static readonly FETCH_TIMEOUT_MS = 30_000
    private static readonly FETCH_RETRIES = 3

    /* soLan: số lần thử. Lệnh TẠO (add_item, add_discount) gọi với 1 — đứt mạng sau khi Shopee đã nhận mà
     * thử lại là tạo TRÙNG; bên gọi tự báo "không rõ" để người kiểm trước. hanMs: hạn của MỖI lần thử.
     * kepSauMs (CHỈ lệnh đọc): gửi đi quá chừng này mà chưa có trả lời thì hỏi thêm một lượt y hệt song song — xem lib/hoiKep. */
    private async shopeeFetch(
        url: string, method: 'GET' | 'POST', body?: any, soLan: number = ShopeeService.FETCH_RETRIES, hanMs: number = ShopeeService.FETCH_TIMEOUT_MS,
        kepSauMs = 0,
    ): Promise<Response> {
        const proxy = process.env.SHOPEE_FORWARD_PROXY
        const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
        // Proxy đang chết → hỏng ngay, đừng để mỗi đơn treo 30s (xem proxyBreaker)
        if (proxy && proxyCircuitOpen()) throw proxyCircuitError()

        /** Tín hiệu dừng của một lần gọi: hết hạn, hoặc lượt hỏi song song đã có trả lời trước. */
        const hanGio = (huy?: AbortSignal) => {
            const ac = new AbortController()
            const cat = () => ac.abort()
            const timer = setTimeout(cat, hanMs)
            if (huy?.aborted) cat()
            else huy?.addEventListener('abort', cat, { once: true })
            return { signal: ac.signal, thoi: () => { clearTimeout(timer); huy?.removeEventListener('abort', cat) } }
        }

        const attempt = async (huy?: AbortSignal, coCho?: () => void): Promise<Response> => {
            if (!proxy) {
                const han = hanGio(huy)
                coCho?.()
                try {
                    return await fetch(url, {
                        method,
                        headers: { 'Content-Type': 'application/json' },
                        body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
                        signal: han.signal,
                    })
                } finally {
                    han.thoi()
                }
            }
            /* Qua proxy Tino: XẾP HÀNG — mỗi bản tối đa PROXY_DONG_THOI_TOI_DA lời gọi cùng lúc (16/11/2026
             * ~140 push dồn một lúc làm Tino chặn IP bản chính 6 giờ — xem proxyBreaker). Hẹn giờ tính từ lúc
             * CÓ CHỖ; đọc hết thân trong lúc giữ chỗ (hẹn giờ phủ luôn phần thân). */
            return goiQuaProxy(async () => {
                const han = hanGio(huy)
                coCho?.()
                try {
                    const res = await fetch(proxy, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            secret: process.env.SHOPEE_FORWARD_SECRET || '',
                            url,
                            method,
                            body: method === 'POST' ? (body ?? {}) : undefined,
                        }),
                        signal: han.signal,
                    })
                    return await docHetPhanHoi(res)
                } finally {
                    han.thoi()
                }
            })
        }

        const motLan = () => (kepSauMs > 0 && method === 'GET'
            ? hoiKep(attempt, kepSauMs, {
                dungDuoc: r => r.ok,
                khiKep: (luot, ms) => console.log(`[Shopee fetch] quá ${kepSauMs / 1000}s chưa trả lời, đã hỏi thêm một lượt — ${luot ? `lượt ${luot} về trước` : 'không lượt nào dùng được'}, ${(ms / 1000).toFixed(1)}s`),
            })
            : attempt())

        let lastErr: any
        for (let i = 0; i < soLan; i++) {
            try {
                const res = await motLan()
                if (proxy) noteProxySuccess()
                return res
            } catch (e: any) {
                // Ngắt mạch mở trong lúc xếp hàng: lệnh CHƯA gửi — ném nguyên (giữ chuaGui), không thử lại,
                // không đếm là proxy hỏng thêm lần nữa.
                if (e?.ngatMachProxy === true) throw e
                lastErr = e
                const timedOut = e?.name === 'AbortError'
                // Đợi tăng dần: proxy nghẽn vì bị bắn dồn thì thử lại ngay chỉ làm nghẽn thêm.
                if (i < soLan - 1) {
                    console.warn(`[Shopee fetch] lần ${i + 1} ${timedOut ? 'quá hạn' : 'lỗi'} (${moTaLoi(e)}) — thử lại`)
                    await sleep(1000 * 2 ** i)
                }
            }
        }
        if (proxy) noteProxyFailure()
        const where = proxy ? `proxy ${proxy}` : 'Shopee trực tiếp'
        throw new Error(
            `Gọi ${where} thất bại sau ${soLan} lần` +
            `${lastErr?.name === 'AbortError' ? ` (quá ${hanMs / 1000}s)` : ''}: ${lastErr?.message || lastErr}`
        )
    }

    protected async httpGet(url: string, _headers?: Record<string, string>, hanMs?: number, kepSauMs?: number): Promise<any> {
        return this.parseResponse(await this.shopeeFetch(url, 'GET', undefined, undefined, hanMs, kepSauMs))
    }

    protected async httpPost(url: string, body: any): Promise<any> {
        return this.parseResponse(await this.shopeeFetch(url, 'POST', body))
    }

    generateAuthUrl(redirectUri: string, state: string): string {
        const timestamp = Math.floor(Date.now() / 1000)
        const path = '/api/v2/shop/auth_partner'
        const sign = this.sign(path, timestamp)
        const partnerId = parseInt(this.credentials.apiKey, 10)
        if (isNaN(partnerId) || partnerId <= 0) {
            throw new Error(`Partner ID không hợp lệ: "${this.credentials.apiKey}". Partner ID phải là số nguyên (ví dụ: 2007533). Vui lòng kiểm tra lại trên Shopee Partner Center.`)
        }
        const params = new URLSearchParams({
            partner_id: String(partnerId),
            timestamp: String(timestamp),
            sign,
            redirect: redirectUri,
        })
        return `${SHOPEE_HOST}${path}?${params}`
    }

    async exchangeToken(code: string, redirectUri: string): Promise<TokenResponse> {
        const timestamp = Math.floor(Date.now() / 1000)
        const path = '/api/v2/auth/token/get'
        const sign = this.sign(path, timestamp)

        const partnerId = parseInt(this.credentials.apiKey, 10)
        const url = `${SHOPEE_API}/auth/token/get?partner_id=${partnerId}&timestamp=${timestamp}&sign=${sign}`
        const body = {
            code,
            shop_id: parseInt(this.credentials.shopId || '0'),
            partner_id: parseInt(this.credentials.apiKey),
        }
        const data = await this.httpPost(url, body)

        if (data.error) throw new Error(`Shopee auth error: ${data.error} - ${data.message}`)

        return {
            accessToken: data.access_token,
            refreshToken: data.refresh_token,
            expiresIn: data.expire_in,
            shopId: String(data.shop_id || this.credentials.shopId),
        }
    }

    // ─── SHOPEE VIDEO / LIVESTREAM — uỷ quyền CẤP NGƯỜI DÙNG ───────────────────
    // Đọc tài liệu gốc 08/09/2026 (Livestream API Integration Guide, mục 3, được
    // Shopee Video Guide mục 5 trỏ sang). KHÁC HẲN luồng cấp cửa hàng ở trên:
    //  · link đi qua open.shopee.com/auth, KHÔNG ký, bắt buộc auth_type=seller
    //    thì get_access_token mới trả về CẢ shop_id_list lẫn user_id_list;
    //  · mọi API v2.video.* / v2.livestream.* ký bằng user_id, không phải shop_id;
    //  · token 4 giờ, refresh_token 30 ngày và dùng MỘT lần cho mỗi user_id.
    // Miền của redirect_uri phải trùng miền đã khai khi tạo app.

    generateVideoAuthUrl(redirectUri: string, state: string): string {
        const partnerId = parseInt(this.credentials.apiKey, 10)
        if (isNaN(partnerId) || partnerId <= 0) {
            throw new Error(`Partner ID không hợp lệ: "${this.credentials.apiKey}". Partner ID phải là số nguyên.`)
        }
        const params = new URLSearchParams({
            partner_id: String(partnerId),
            auth_type: 'seller',
            redirect_uri: redirectUri,
            response_type: 'code',
            state,
        })
        return `https://open.shopee.com/auth?${params}`
    }

    /** Đổi mã → token cấp người dùng. Body KHÔNG mang shop_id; Shopee trả hai danh sách song song. */
    async exchangeVideoToken(code: string): Promise<{
        shopIdList: string[]; userIdList: string[]; accessToken: string; refreshToken: string; expiresIn: number
    }> {
        const timestamp = Math.floor(Date.now() / 1000)
        const path = '/api/v2/auth/token/get'
        const sign = this.sign(path, timestamp)
        const partnerId = parseInt(this.credentials.apiKey, 10)
        const url = `${SHOPEE_API}/auth/token/get?partner_id=${partnerId}&timestamp=${timestamp}&sign=${sign}`
        const data = await this.httpPost(url, { code, partner_id: partnerId })
        if (data.error) throw new Error(`Shopee auth error: ${data.error} - ${data.message}`)
        return {
            shopIdList: (data.shop_id_list || []).map(String),
            userIdList: (data.user_id_list || []).map(String),
            accessToken: data.access_token,
            refreshToken: data.refresh_token,
            expiresIn: Number(data.expire_in) || 14400,
        }
    }

    /** Làm mới token cấp người dùng: body mang user_id chứ không phải shop_id. */
    async refreshVideoToken(refreshToken: string, userId: string): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }> {
        const timestamp = Math.floor(Date.now() / 1000)
        const path = '/api/v2/auth/access_token/get'
        const sign = this.sign(path, timestamp)
        const partnerId = parseInt(this.credentials.apiKey, 10)
        const url = `${SHOPEE_API}/auth/access_token/get?partner_id=${partnerId}&timestamp=${timestamp}&sign=${sign}`
        const data = await this.httpPost(url, { refresh_token: refreshToken, partner_id: partnerId, user_id: Number(userId) })
        if (data.error) throw new Error(`Shopee refresh error: ${data.error} - ${data.message}`)
        return { accessToken: data.access_token, refreshToken: data.refresh_token, expiresIn: Number(data.expire_in) || 14400 }
    }

    /** Chữ ký API kiểu USER: partner_id + path + timestamp + access_token + user_id. */
    signUser(path: string, timestamp: number, accessToken: string, userId: string): string {
        const { apiKey: partnerId, apiSecret } = this.credentials
        return this.hmacSha256(`${partnerId}${path}${timestamp}${accessToken}${userId}`, apiSecret)
    }

    /** URL đã ký cho API kiểu USER (query chung + query nghiệp vụ nếu có). */
    urlNguoiDung(path: string, cred: { accessToken: string; userId: string }, query?: Record<string, string | number>): string {
        const timestamp = Math.floor(Date.now() / 1000)
        const partnerId = parseInt(this.credentials.apiKey, 10)
        const p = new URLSearchParams({
            partner_id: String(partnerId),
            timestamp: String(timestamp),
            access_token: cred.accessToken,
            user_id: cred.userId,
            sign: this.signUser(path, timestamp, cred.accessToken, cred.userId),
        })
        for (const [k, v] of Object.entries(query || {})) p.set(k, String(v))
        return `${SHOPEE_HOST}${path}?${p}`
    }

    /**
     * Gọi API kiểu USER (v2.video.*, v2.media.* cho Shopee Video). Đi qua cùng
     * đường shopeeFetch → proxy Tino (IP whitelist). Trả về NGUYÊN body JSON —
     * bên gọi tự xét `error`/`message`, vì Shopee Video có lỗi nghiệp vụ nằm trong
     * `response.failure_list` mà `error` vẫn rỗng.
     */
    async goiNguoiDung(path: string, method: 'GET' | 'POST', cred: { accessToken: string; userId: string }, query?: Record<string, string | number>, body?: any): Promise<any> {
        const url = this.urlNguoiDung(path, cred, method === 'GET' ? query : undefined)
        const r = await this.shopeeFetch(url, method, method === 'POST' ? (body ?? {}) : undefined)
        const text = await r.text()
        try { return JSON.parse(text) }
        catch { throw new Error(`Shopee trả về không phải JSON (HTTP ${r.status}): ${text.slice(0, 200)}`) }
    }

    // ─── NHÓM v2.media.* — "Public Video Upload APIs": ký KIỂU PARTNER, KHÔNG token ──
    // Đo tài liệu 08/09/2026 sau khi Shopee trả `error_sign` cho init_video_upload:
    // ví dụ URL của init_video_upload và get_video_upload_result CHỈ có
    // partner_id, sign, timestamp (+ tham số nghiệp vụ) — không access_token, không
    // user_id. Còn v2.video.* (get_cover_list, edit_video_info, post_video) thì có
    // access_token + user_id. Hai nhóm hai chữ ký; ký nhầm là Wrong sign.
    // Việc gắn video_upload_id vào đúng người dùng xảy ra ở bước v2.video.* sau đó.

    /** URL ký kiểu PARTNER (partner_id + path + timestamp) cho nhóm v2.media.*. */
    urlCong(path: string, query?: Record<string, string | number>): string {
        const timestamp = Math.floor(Date.now() / 1000)
        const partnerId = parseInt(this.credentials.apiKey, 10)
        const p = new URLSearchParams({
            partner_id: String(partnerId),
            timestamp: String(timestamp),
            sign: this.sign(path, timestamp),
        })
        for (const [k, v] of Object.entries(query || {})) p.set(k, String(v))
        return `${SHOPEE_HOST}${path}?${p}`
    }

    /** Gọi API nhóm v2.media.* (ký partner). Trả NGUYÊN body JSON, bên gọi tự xét error. */
    async goiCong(path: string, method: 'GET' | 'POST', query?: Record<string, string | number>, body?: any): Promise<any> {
        const url = this.urlCong(path, method === 'GET' ? query : undefined)
        const r = await this.shopeeFetch(url, method, method === 'POST' ? (body ?? {}) : undefined)
        const text = await r.text()
        try { return JSON.parse(text) }
        catch { throw new Error(`Shopee trả về không phải JSON (HTTP ${r.status}): ${text.slice(0, 200)}`) }
    }

    /**
     * Tải MỘT KHỐI video (v2.media.upload_video_part) — multipart, ký kiểu PARTNER
     * (nhóm v2.media.*, không token). KHÔNG đi được qua shopee-forward.php (JSON);
     * có SHOPEE_FORWARD_PROXY thì đi qua bản anh em shopee-forward-upload.php cùng
     * thư mục, không có (dev) thì gửi thẳng Shopee.
     */
    async taiKhoiMedia(fields: Record<string, string | number>, khoi: Uint8Array): Promise<any> {
        return this.guiFileMultipart(this.urlCong('/api/v2/media/upload_video_part'), fields, khoi, {
            tenTruong: 'part_content',
            tenFile: `part-${fields.part_seq ?? 0}.bin`,
            kieu: 'application/octet-stream',
        })
    }

    /**
     * Gửi MỘT tệp nhị phân theo multipart tới một URL Shopee ĐÃ KÝ SẴN.
     *
     * Tách ra từ taiKhoiMedia ngày 11/09/2026 vì nhóm KHIẾU NẠI
     * (v2.returns.convert_image) cũng cần đúng cơ chế này, chỉ khác TÊN TRƯỜNG
     * ('upload_image' thay vì 'part_content') và KIỂU tệp (ảnh thật, không phải
     * octet-stream — Shopee xét đuôi/kiểu). Bên gọi tự ký URL nên hàm này dùng được
     * cho cả nhóm ký PARTNER (v2.media.*) lẫn nhóm ký có token (v2.returns.*).
     */
    private async guiFileMultipart(
        url: string,
        fields: Record<string, string | number>,
        dulieu: Uint8Array,
        opt: { tenTruong: string; tenFile: string; kieu: string },
    ): Promise<any> {
        const proxy = process.env.SHOPEE_FORWARD_PROXY

        let status: number
        let text: string
        if (proxy) {
            /* Qua Tino thì gửi JSON + base64, KHÔNG multipart. Đo 08/09/2026: tường
             * lửa hosting trả 403 HTML cho mọi yêu cầu có tệp đính kèm hoặc thân
             * nhị phân thô, còn thân JSON lớn thì vào PHP bình thường. PHP giải mã
             * rồi tự dựng multipart sang Shopee.
             * Thân JSON ghi THEO LÁT (27/10/2026): bản cũ dựng chuỗi base64 + chuỗi JSON
             * của cả khối 10MB rồi fetch mã hoá lại ⇒ ~50MB mỗi khối, góp phần làm Cloud
             * Run giết máy chủ vì vượt 512 MiB. Byte gửi đi y hệt — xem lib/khoiVideo.ts. */
            const dich = proxy.replace(/shopee-forward\.php$/, 'shopee-forward-upload.php')
            if (dich === proxy) throw new Error('SHOPEE_FORWARD_PROXY không kết thúc bằng shopee-forward.php — không suy ra được đường tải tệp')
            const r = await guiJsonKemBase64(dich, {
                secret: process.env.SHOPEE_FORWARD_SECRET || '',
                url,
                fields,
                part_b64: CHO_BASE64,
                file_field: opt.tenTruong,
                file_name: opt.tenFile,
                file_mime: opt.kieu,
            }, dulieu, 200_000)
            status = r.status
            text = r.text
        } else {
            // Không proxy (dev / IP đã whitelist): multipart thẳng lên Shopee.
            const ac = new AbortController()
            const timer = setTimeout(() => ac.abort(), 200_000)
            try {
                const form = new FormData()
                for (const [k, v] of Object.entries(fields)) form.set(k, String(v))
                form.set(opt.tenTruong, new Blob([dulieu], { type: opt.kieu }), opt.tenFile)
                const r = await fetch(url, { method: 'POST', body: form, signal: ac.signal })
                status = r.status
                text = await r.text()
            } finally {
                clearTimeout(timer)
            }
        }
        try { return JSON.parse(text) }
        catch { throw new Error(`Đường tải tệp trả về không phải JSON (HTTP ${status}): ${text.slice(0, 200)}`) }
    }

    async refreshAccessToken(): Promise<TokenResponse> {
        const timestamp = Math.floor(Date.now() / 1000)
        const path = '/api/v2/auth/access_token/get'
        const sign = this.sign(path, timestamp)

        const partnerId = parseInt(this.credentials.apiKey, 10)
        const url = `${SHOPEE_API}/auth/access_token/get?partner_id=${partnerId}&timestamp=${timestamp}&sign=${sign}`
        const body = {
            refresh_token: this.credentials.refreshToken,
            shop_id: parseInt(this.credentials.shopId || '0'),
            partner_id: parseInt(this.credentials.apiKey),
        }
        const data = await this.httpPost(url, body)

        if (data.error) throw new Error(`Shopee refresh error: ${data.error} - ${data.message}`)

        return {
            accessToken: data.access_token,
            refreshToken: data.refresh_token,
            expiresIn: data.expire_in,
            shopId: String(data.shop_id),
        }
    }

    // ─── Orders ──────────────────────────────────────────────────────────────────

    private apiUrl(path: string): string {
        const timestamp = Math.floor(Date.now() / 1000)
        const sign = this.signWithToken(path, timestamp)
        const partnerId = parseInt(this.credentials.apiKey, 10) || this.credentials.apiKey
        return `${SHOPEE_HOST}${path}?partner_id=${partnerId}&timestamp=${timestamp}&sign=${sign}&shop_id=${this.credentials.shopId}&access_token=${this.credentials.accessToken}`
    }

    async fetchOrders(params: { since?: Date; until?: Date; page?: number; pageSize?: number; status?: string; pageToken?: string; timeRangeField?: 'update_time' | 'create_time' }) {
        const path = '/api/v2/order/get_order_list'
        const now = Math.floor(Date.now() / 1000)
        const timeFrom = params.since ? Math.floor(params.since.getTime() / 1000) : now - 14 * 86400
        // Shopee rejects windows > 15 days — clamp time_to so a stray wide window degrades instead of erroring
        const timeTo = Math.min(params.until ? Math.floor(params.until.getTime() / 1000) : now, timeFrom + 15 * 86400 - 1)

        // Shopee v2 dùng cursor OPAQUE trả về trong response.next_cursor — phải
        // truyền lại nguyên văn (không tự chế offset số, sẽ sót/trùng đơn).
        const cursor = params.pageToken || ''

        // update_time cho sync gia số; create_time cho kéo lịch sử theo ngày đặt
        const rangeField = params.timeRangeField || 'update_time'

        let url = this.apiUrl(path) +
            `&time_range_field=${rangeField}&time_from=${timeFrom}&time_to=${timeTo}` +
            `&page_size=${params.pageSize || 50}&cursor=${encodeURIComponent(cursor)}&response_optional_fields=order_status`
        if (params.status) url += `&order_status=${encodeURIComponent(params.status)}`

        const data = await this.httpGet(url)

        if (data.error) throw new Error(`Shopee getOrders: ${data.error} - ${data.message}`)

        const orderList = data.response?.order_list || []
        const orders: PlatformOrder[] = []

        // Fetch details for each order in batch
        if (orderList.length > 0) {
            const orderIds = orderList.map((o: any) => o.order_sn).join(',')
            const detailPath = '/api/v2/order/get_order_detail'
            const detailUrl = this.apiUrl(detailPath) +
                `&order_sn_list=${orderIds}` +
                `&response_optional_fields=buyer_user_id,buyer_username,estimated_shipping_fee,recipient_address,actual_shipping_fee,item_list,pay_time,ship_by_date,pickup_done_time,package_list,total_amount,order_chargeable_weight,tracking_no,shipping_carrier`

            const detailData = await this.httpGet(detailUrl)
            const details = detailData.response?.order_list || []

            const instantIds = await this.getInstantChannelIdsSafe()
            for (const d of details) {
                orders.push(this.mapOrder(d, instantIds))
            }
        }

        return {
            orders,
            hasMore: (data.response?.more || false) && !!data.response?.next_cursor,
            total: orders.length,
            nextPageToken: data.response?.next_cursor || undefined,
        }
    }

    /** Chi tiết NHIỀU đơn theo mã (≤ 50 / lượt) — cùng phép ánh xạ với fetchOrders. Dùng cho kéo bù đơn cũ (lib/keoBuDonSan.ts) và lượt
     *  gom push (routes/webhooks.ts). `kepSauMs`: chờ quá chừng này thì hỏi thêm một lượt song song. */
    async layChiTietNhieuDon(orderSns: string[], hanMs?: number, kepSauMs?: number): Promise<PlatformOrder[]> {
        if (!orderSns.length) return []
        if (orderSns.length > 50) throw new Error('layChiTietNhieuDon: tối đa 50 đơn một lượt')
        const url = this.apiUrl('/api/v2/order/get_order_detail') +
            `&order_sn_list=${orderSns.join(',')}` +
            `&response_optional_fields=buyer_user_id,buyer_username,estimated_shipping_fee,recipient_address,actual_shipping_fee,item_list,pay_time,ship_by_date,pickup_done_time,package_list,total_amount,order_chargeable_weight,tracking_no,shipping_carrier`
        const data = await this.httpGet(url, undefined, hanMs, kepSauMs)
        if (data.error) throw Object.assign(new Error(`Shopee get_order_detail: ${data.error} - ${data.message}`), { maLoiShopee: String(data.error) })
        const instantIds = await this.getInstantChannelIdsSafe(hanMs, kepSauMs)
        return (data.response?.order_list || []).map((d: any) => this.mapOrder(d, instantIds))
    }

    /** Shopee ĐÃ trả lời và chê dữ liệu của lượt hỏi (vd một mã đơn lạ) ⇒ chia nhỏ lô hỏi lại thì mới có ích. Hỏng mạng, quá
     *  nhịp, máy Shopee bận, hay hỏng CẢ GIAN (token, chữ ký, khoá app hết hạn: error_partner_key_expired…) thì không. */
    static laLoiCuaDon(e: any): boolean {
        const ma = String(e?.maLoiShopee || '')
        return !!ma && !ShopeeService.isChannelAuthError(ma)
            && !/limit|frequen|too_many|busy|server|internal|system|timeout|inner|network|partner|_key|sign|token|auth|permission|shop|whitelist|_ip\b|banned/i.test(ma)
    }

    async getOrderDetail(externalOrderId: string): Promise<PlatformOrder | null> {
        const path = '/api/v2/order/get_order_detail'
        const url = this.apiUrl(path) +
            `&order_sn_list=${externalOrderId}` +
            `&response_optional_fields=buyer_user_id,buyer_username,estimated_shipping_fee,recipient_address,actual_shipping_fee,item_list,pay_time,ship_by_date,pickup_done_time,package_list,total_amount,tracking_no,shipping_carrier`

        const data = await this.httpGet(url)
        const detail = data.response?.order_list?.[0]
        return detail ? this.mapOrder(detail, await this.getInstantChannelIdsSafe()) : null
    }

    /** Hồ sơ gian (v2.shop.get_profile): ảnh đại diện + tên hiển thị — máy dựng video gắn logo ĐÚNG gian
     *  (một cửa hàng nhiều gian Shopee, mỗi gian một logo). Lỗi của Shopee ném NGUYÊN VĂN. */
    async getShopProfile(): Promise<{ shopLogo: string | null; shopName: string | null }> {
        const data = await this.httpGet(this.apiUrl('/api/v2/shop/get_profile'))
        if (data?.error) throw new Error(`Shopee get_profile: ${data.error}${data.message ? ' — ' + data.message : ''}`)
        return { shopLogo: data?.response?.shop_logo || null, shopName: data?.response?.shop_name || null }
    }

    async testConnection(): Promise<{ success: boolean; shopName?: string; error?: string }> {
        try {
            const path = '/api/v2/shop/get_shop_info'
            const url = this.apiUrl(path)
            const data = await this.httpGet(url)

            if (data.error) return { success: false, error: `${data.error}: ${data.message}` }
            return { success: true, shopName: data.response?.shop_name || data.response?.shop_id }
        } catch (err: any) {
            return { success: false, error: err.message }
        }
    }

    // ── Products ─────────────────────────────────────────────────────────────────

    /** Thời gian tối đa cho phần đọc phân loại của MỘT lượt đồng bộ danh mục (route /sync kéo đơn trước, Cloud Run cắt ở 300s). */
    static readonly HAN_DOC_PHAN_LOAI_MS = 45_000
    /** Số lời gọi get_model_list chạy cùng lúc — đi qua proxy Tino (hosting dùng chung), đừng bắn dồn. */
    static readonly LUONG_DOC_PHAN_LOAI = 3
    /** Trần an toàn số mã đọc mỗi lượt (get_item_list phân trang 50). Chạm trần thì NÓI RA trong canhBao, không cắt ngầm. */
    static readonly TRAN_MA_DANH_MUC = 5000

    /**
     * Danh mục sản phẩm ĐANG BÁN (item_status=NORMAL) của gian — nguồn của OnlineProduct (lib/shopeeTuQuan.luuDanhMucSan).
     *
     * TỒN (14/11/2026, đo 3 gian KENGISTORE — 510 listing):
     *  · Hàng KHÔNG phân loại: tonNguoiBan(base_info) = Σ seller_stock + shopee_stock. Lịch sử: trước 09/11 đọc current_stock /
     *    normal_stock (trường API CŨ, v2 không trả) ⇒ MỌI listing lưu 0; 09/11 chuyển sang tonSanPham (summary trước) — nhưng
     *    trong khung flash sale của shop summary chỉ còn số SUẤT flash sale (xem flashSaleKiemGia.tonNguoiBan).
     *  · Hàng CÓ phân loại (has_model — 198/510, Kengi Electric 89/100): get_item_base_info KHÔNG có khoá stock_info_v2 lẫn
     *    price_info ⇒ trước đây lưu tồn 0 cho cả 198, trong đó 110 listing còn hàng thật (tổng 27.245 cái; Bóng Đèn Led Bulb
     *    6 phân loại sống 1.959). Giờ cộng tồn từng phân loại: get_model_list MỖI listing một lời gọi, chạy song song
     *    LUONG_DOC_PHAN_LOAI, trong hạn hanDocPhanLoaiMs. Đọc hỏng / hết giờ ⇒ stock = null (CHƯA BIẾT): bên ghi giữ số cũ,
     *    KHÔNG ghi 0 — và canhBao nói rõ bao nhiêu mã.
     * GIÁ hàng có phân loại VẪN là 0, CỐ Ý: nhiều nơi đang đọc "giá 0 = có phân loại" (màn Shopee Pilot coPhanLoai, công cụ AI
     * shopee_review_listings bỏ qua, chatbot "tuỳ phân loại" + link, chọn mã đổi giá…). Muốn lưu giá thật phải có cờ phân loại
     * riêng trước, kẻo các nơi đó coi hàng nhiều giá là hàng một giá.
     * LỖI: lời gọi ĐẦU TIÊN hỏng ⇒ ném nguyên văn (đừng trả danh mục rỗng như thể gian trống); hỏng giữa chừng ⇒ giữ phần đã đọc
     * + canhBao (trước: `break` im lặng rồi báo đồng bộ xong).
     */
    async fetchProducts(tuyChon: { hanDocPhanLoaiMs?: number } = {}): Promise<DanhMucSan> {
        const allProducts: PlatformProduct[] = []
        const coPhanLoai: PlatformProduct[] = []
        const canhBao: string[] = []
        let khongPhanLoaiChuaBiet = 0
        let offset = 0
        const pageSize = 50
        let hasMore = true
        let tongShopee: number | null = null

        while (hasMore) {
            if (offset >= ShopeeService.TRAN_MA_DANH_MUC) {
                canhBao.push(`Dừng ở ${offset} mã (trần an toàn mỗi lượt) — Shopee báo ${tongShopee ?? '?'} mã đang bán, phần sau chưa đọc.`)
                break
            }
            let listData: any, detailData: any
            try {
                listData = await this.httpGet(this.apiUrl('/api/v2/product/get_item_list') +
                    `&offset=${offset}&page_size=${pageSize}&item_status=NORMAL`)
                if (listData?.error) throw new Error(`Shopee get_item_list: ${listData.error} - ${listData.message}`)
                if (tongShopee == null && listData.response?.total_count != null) tongShopee = Number(listData.response.total_count)
                const itemIds = (listData.response?.item || []).map((i: any) => i.item_id)
                if (itemIds.length === 0) break
                detailData = await this.httpGet(this.apiUrl('/api/v2/product/get_item_base_info') + `&item_id_list=${itemIds.join(',')}`)
                if (detailData?.error) throw new Error(`Shopee get_item_base_info: ${detailData.error} - ${detailData.message}`)
            } catch (e: any) {
                // chưa đọc được mã nào ⇒ lỗi thật, ném cho bên gọi hiện ra (lỗi token đi đường "uỷ quyền lại" của nó)
                if (!allProducts.length) throw e
                canhBao.push(`Dừng giữa chừng sau ${allProducts.length} mã: ${moTaLoi(e)} — các mã chưa đọc giữ số đã lưu.`)
                console.error(`[Shopee Products] dừng giữa chừng sau ${allProducts.length} mã:`, moTaLoi(e))
                break
            }

            for (const d of detailData.response?.item_list || []) {
                let price = 0
                if (d.price_info) price = d.price_info[0]?.current_price || d.price_info[0]?.original_price || 0
                const sp: PlatformProduct = {
                    platformProductId: String(d.item_id),
                    name: d.item_name || 'Unnamed',
                    sku: d.item_sku || undefined,
                    price,
                    // có phân loại: chưa biết cho tới khi cộng xong từng phân loại (congTonPhanLoai)
                    stock: d.has_model ? null : tonNguoiBan(d),
                    status: d.item_status || 'NORMAL',
                    imageUrl: d.image?.image_url_list?.[0] || '',
                    // get_item_base_info trả sẵn category_id — lưu để map hoa hồng theo ngành
                    categoryId: d.category_id ? String(d.category_id) : undefined,
                }
                allProducts.push(sp)
                if (d.has_model) coPhanLoai.push(sp)
                else if (sp.stock == null) khongPhanLoaiChuaBiet++
            }

            hasMore = listData.response?.has_next_page || false
            offset += pageSize
            console.log(`[Shopee Products] Fetched ${allProducts.length} products (offset=${offset}, hasMore=${hasMore})`)
        }

        if (coPhanLoai.length) {
            const han = Math.max(0, tuyChon.hanDocPhanLoaiMs ?? ShopeeService.HAN_DOC_PHAN_LOAI_MS)
            canhBao.push(...await this.congTonPhanLoai(coPhanLoai, han))
        }
        if (khongPhanLoaiChuaBiet) {
            canhBao.push(`${khongPhanLoaiChuaBiet} mã không phân loại Shopee không trả trường tồn — giữ tồn đã lưu (mã mới: tạm 0).`)
        }

        console.log(`[Shopee Products] Total: ${allProducts.length}/${tongShopee ?? '?'} products, ${coPhanLoai.length} có phân loại`
            + `${canhBao.length ? ` — ${canhBao.join(' | ')}` : ''}`)
        return { products: allProducts, total: tongShopee ?? allProducts.length, ...(canhBao.length ? { canhBao } : {}) }
    }

    /**
     * Hàng CÓ PHÂN LOẠI: stock = Σ tonNguoiBan từng phân loại (get_model_list). Ghi thẳng vào `ds[i].stock`; mã đọc hỏng / chưa
     * tới lượt khi hết hạn giờ thì để null. Trả các câu cảnh báo. Thứ tự đọc XÁO NGẪU NHIÊN: lượt nào hết giờ thì phần chưa đọc
     * là phần ngẫu nhiên — vài lượt là phủ hết; đọc theo thứ tự cố định thì đuôi danh sách không bao giờ tới lượt.
     */
    private async congTonPhanLoai(ds: PlatformProduct[], hanMs: number): Promise<string[]> {
        const batDau = Date.now()
        const hang = [...ds]
        for (let i = hang.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1))
            ;[hang[i], hang[j]] = [hang[j]!, hang[i]!]
        }
        let viTri = 0, daDoc = 0, hong = 0, loiDau = ''
        const tho = async () => {
            while (viTri < hang.length && Date.now() - batDau < hanMs) {
                const sp = hang[viTri++]!
                try {
                    const ms = await this.getModelList(Number(sp.platformProductId))
                    const ton = ms.map(m => m.tonNguoiBan)
                    if (!ms.length) throw new Error('get_model_list trả rỗng cho mã có phân loại')
                    if (ton.some(t => t == null)) throw new Error('phân loại không mang trường tồn')
                    sp.stock = ton.reduce((a: number, b) => a + (b as number), 0)
                    daDoc++
                } catch (e: any) {
                    hong++
                    loiDau ||= moTaLoi(e).slice(0, 160)
                }
            }
        }
        await Promise.all(Array.from({ length: Math.min(ShopeeService.LUONG_DOC_PHAN_LOAI, hang.length) }, tho))

        const ra: string[] = []
        if (hong) ra.push(`Không đọc được phân loại của ${hong}/${hang.length} mã (${loiDau}) — giữ tồn đã lưu.`)
        const chuaToi = hang.length - daDoc - hong
        if (chuaToi > 0) {
            ra.push(`Hết ${Math.round(hanMs / 1000)}s đọc phân loại: ${chuaToi}/${hang.length} mã có phân loại chưa tới lượt — giữ tồn đã lưu, lần đồng bộ sau đọc tiếp.`)
        }
        console.log(`[Shopee Products] phân loại: đọc ${daDoc}/${hang.length} mã trong ${Math.round((Date.now() - batDau) / 1000)}s`
            + `${hong ? `, hỏng ${hong}` : ''}${chuaToi > 0 ? `, chưa tới lượt ${chuaToi}` : ''}`)
        return ra
    }

    // ─── Mappers ─────────────────────────────────────────────────────────────────

    /** Danh sách logistics_channel_id HỎA TỐC của shop (service_type_identifier
     *  ='instant'). Lỗi API → Set rỗng: đơn chỉ thiếu cờ isInstant tạm thời,
     *  KHÔNG được làm gãy cả lượt sync đơn. */
    private async getInstantChannelIdsSafe(hanMs?: number, kepSauMs?: number): Promise<Set<number>> {
        const key = String(this.credentials.shopId || '')
        const hit = instantChannelCache.get(key)
        if (hit && Date.now() - hit.at < hit.ttl) return hit.ids
        const dang = instantChannelDangHoi.get(key)
        if (dang) return dang
        const hua = this.hoiKenhHoaToc(key, hit?.ids, hanMs, kepSauMs).finally(() => { instantChannelDangHoi.delete(key) })
        instantChannelDangHoi.set(key, hua)
        return hua
    }

    /** Hỏi thật + ghi đệm cho getInstantChannelIdsSafe. Không bao giờ ném. */
    private async hoiKenhHoaToc(key: string, idsCu?: Set<number>, hanMs?: number, kepSauMs?: number): Promise<Set<number>> {
        try {
            const data = await this.httpGet(this.apiUrl('/api/v2/logistics/get_channel_list'), undefined, hanMs, kepSauMs)
            if (data.error) throw new Error(`${data.error} - ${data.message}`)
            const ids = new Set<number>()
            for (const c of (data.response?.logistics_channel_list || [])) {
                if (String(c.service_type_identifier || '').toLowerCase() === 'instant') {
                    ids.add(Number(c.logistics_channel_id))
                }
            }
            instantChannelCache.set(key, { ids, at: Date.now(), ttl: INSTANT_CACHE_OK_MS })
            return ids
        } catch (e: any) {
            console.warn(`[Shopee] get_channel_list lỗi (shop ${key}) — tạm bỏ cờ hỏa tốc:`, String(e?.message || e))
            const ids = idsCu || new Set<number>()
            instantChannelCache.set(key, { ids, at: Date.now(), ttl: INSTANT_CACHE_ERR_MS })
            return ids
        }
    }

    /**
     * THÔNG TIN XUẤT HOÁ ĐƠN người mua khai trên Shopee (v2.order.get_buyer_invoice_info,
     * VN/TH/PH). Từ 28/07/2026 Shopee VN trả thêm `national_id` (CCCD) cho hoá đơn
     * cá nhân — cần cho HĐĐT cá nhân theo TT78. Trả null nếu khách không khai.
     * Dữ liệu có thể bị che (A****b) tuỳ trạng thái đơn — giữ nguyên, không tự đoán.
     */
    async getBuyerInvoiceInfo(orderSn: string): Promise<{
        invoiceType: string
        name?: string; email?: string; phone?: string; taxId?: string; address?: string
        nationalId?: string
        companyName?: string; companyTaxId?: string; companyAddress?: string; companyEmail?: string
        raw: any
    } | null> {
        const url = this.apiUrl('/api/v2/order/get_buyer_invoice_info')
        const data = await this.httpPost(url, { queries: [{ order_sn: orderSn }] })
        if (data?.error) throw new Error(`Shopee ${data.error}: ${data.message || ''}`)
        return this.docDongHoaDonKhach(data?.invoice_info_list?.[0])
    }

    /**
     * Như getBuyerInvoiceInfo nhưng hỏi NHIỀU đơn một lượt (queries[]) — Shopee KHÔNG có push cho yêu cầu hoá đơn (đọc 29 loại
     * push 15/10/2026), get_pending_buyer_invoice_order_list chỉ cho PH/BR ⇒ muốn tự động phải hỏi theo lô. `loiDong` đếm lỗi
     * từng dòng (vd đơn khách không khai) để đo, không nuốt.
     */
    async getBuyerInvoiceInfoBatch(orderSns: string[]): Promise<{ thongTin: Map<string, NonNullable<Awaited<ReturnType<ShopeeService['getBuyerInvoiceInfo']>>> | null>; loiDong: Record<string, number> }> {
        const url = this.apiUrl('/api/v2/order/get_buyer_invoice_info')
        const data = await this.httpPost(url, { queries: orderSns.map(sn => ({ order_sn: sn })) })
        if (data?.error) throw new Error(`Shopee ${data.error}: ${data.message || ''}`)
        const thongTin = new Map<string, any>()
        const loiDong: Record<string, number> = {}
        for (const row of (data?.invoice_info_list || [])) {
            if (row?.error) loiDong[String(row.error)] = (loiDong[String(row.error)] || 0) + 1
            thongTin.set(String(row?.order_sn || ''), this.docDongHoaDonKhach(row))
        }
        return { thongTin, loiDong }
    }

    /** Một dòng invoice_info_list → thông tin xuất HĐ (null = khách không khai / Shopee báo lỗi dòng) */
    private docDongHoaDonKhach(row: any): {
        invoiceType: string
        name?: string; email?: string; phone?: string; taxId?: string; address?: string
        nationalId?: string
        companyName?: string; companyTaxId?: string; companyAddress?: string; companyEmail?: string
        raw: any
    } | null {
        if (!row || row.error || !row.invoice_detail) return null
        const d = row.invoice_detail || {}
        const t = String(row.invoice_type || '').toLowerCase()
        // Loại HĐ có thể trả dạng số {1: personal, 2: company, 3: household} hoặc chữ
        const invoiceType = t === '1' ? 'personal' : t === '2' ? 'company' : t === '3' ? 'household' : t
        const s = (v: any) => (v === undefined || v === null) ? undefined : String(v).trim() || undefined
        return {
            invoiceType,
            name: s(d.name), email: s(d.email), phone: s(d.phone_number), taxId: s(d.tax_id),
            address: s(d.address) || s(d.household_address_breakdown?.household_full_address) || s(d.address_breakdown?.full_address),
            nationalId: s(d.national_id),
            companyName: s(d.company_name), companyTaxId: s(d.company_tax_id),
            companyAddress: s(d.company_address) || s(d.company_address_breakdown?.company_full_address),
            companyEmail: s(d.company_email),
            raw: row,
        }
    }

    private mapOrder(d: any, instantIds?: Set<number>): PlatformOrder {
        const addr = d.recipient_address || {}
        const items: PlatformOrderItem[] = (d.item_list || []).map((item: any) => ({
            externalItemId: String(item.item_id),
            // SP có PHÂN LOẠI: item_sku (cấp SP) thường RỖNG — mã thật nằm ở
            // model_sku (cấp phân loại). Kèm model_name vào tên để phiếu đóng gói
            // biết lấy đúng loại (10W vs 20W...), không gộp mù các phân loại.
            productName: item.item_name + (item.model_name ? ` [${item.model_name}]` : ''),
            sku: item.model_sku || item.item_sku,
            quantity: item.model_quantity_purchased || 1,
            unitPrice: item.model_discounted_price || item.model_original_price || 0,
            discount: (item.model_original_price || 0) - (item.model_discounted_price || item.model_original_price || 0),
            lineTotal: (item.model_discounted_price || item.model_original_price || 0) * (item.model_quantity_purchased || 1),
        }))

        return {
            externalOrderId: d.order_sn,
            orderNumber: `SPE-${d.order_sn}`,
            platform: 'shopee',
            status: this.mapStatus(d.order_status),
            externalStatus: d.order_status,
            customerName: addr.name || d.buyer_username || 'Khách Shopee',
            customerPhone: addr.phone || '',
            shippingAddress: [addr.full_address, addr.district, addr.city, addr.state].filter(Boolean).join(', '),
            subtotal: items.reduce((s: number, i: PlatformOrderItem) => s + i.lineTotal, 0),
            discount: 0,
            shippingFee: d.actual_shipping_fee ?? d.estimated_shipping_fee ?? 0,
            total: items.reduce((s: number, i: PlatformOrderItem) => s + i.lineTotal, 0),
            paymentMethod: d.payment_method || 'Shopee',
            paymentStatus: this.mapPaymentStatus(d.order_status),
            trackingNumber: d.tracking_no || undefined,
            shippingCarrier: d.shipping_carrier || undefined,
            items,
            createdAt: new Date((d.create_time || 0) * 1000).toISOString(),
            paidAt: d.pay_time ? new Date(d.pay_time * 1000).toISOString() : undefined,
            // pickup_done_time = ĐVVC đã lấy hàng (ngày gửi thật). ship_by_date là
            // HẠN bàn giao — trước đây bị map nhầm vào shippedAt, giờ đi cột riêng.
            shippedAt: d.pickup_done_time ? new Date(d.pickup_done_time * 1000).toISOString() : undefined,
            shipByDate: d.ship_by_date ? new Date(d.ship_by_date * 1000).toISOString() : undefined,
            isInstant: this.isInstantOrder(d, instantIds),
        }
    }

    /** Đơn hỏa tốc? So logistics_channel_id của đơn (nằm trong package_list, một
     *  số shop trả top-level) với danh sách kênh instant. Không dữ liệu → false. */
    private isInstantOrder(d: any, instantIds?: Set<number>): boolean {
        if (!instantIds || instantIds.size === 0) return false
        const channelIds: number[] = [
            ...((d.package_list || []).map((p: any) => Number(p.logistics_channel_id))),
            Number(d.logistics_channel_id),
        ].filter(n => Number.isFinite(n) && n > 0)
        return channelIds.some(id => instantIds.has(id))
    }

    /** Lỗi thuộc về KÊNH (token/quyền/IP) chứ không phải về một đơn cụ thể —
     *  thử tiếp các đơn còn lại chỉ tổ đốt hạn mức, kết quả vẫn hỏng y hệt. */
    static isChannelAuthError(err: string): boolean {
        return /error_auth|invalid_access_token|access_token|error_permission|source_ip_undeclared/i.test(err)
    }

    // Get tracking number via logistics API.
    // ĐÂY LÀ NGUỒN DUY NHẤT: get_order_detail của Shopee không trả tracking_no
    // (trả shipping_carrier nên nhìn qua tưởng có đủ). Trước đây hàm nuốt sạch lỗi
    // thành null → kênh hỏng token/IP báo "đơn không có mã" cho cả nghìn đơn mà
    // sync vẫn ✅. Giờ: lỗi cấp kênh thì NÉM để người gọi dừng sớm và báo đúng
    // bệnh; lỗi lẻ thì log rồi trả null; null "sạch" = sàn thật sự chưa cấp mã.
    async getTrackingNumber(orderSn: string): Promise<string | null> {
        const url = this.apiUrl('/api/v2/logistics/get_tracking_number') + `&order_sn=${orderSn}`
        let data: any
        try {
            data = await this.httpGet(url)
        } catch (e: any) {
            const msg = String(e?.message || e)
            if (ShopeeService.isChannelAuthError(msg)) throw e
            console.warn(`[Shopee tracking] ${orderSn}: gọi API lỗi — ${msg}`)
            return null
        }
        if (data?.error) {
            /* `maLoi` là MÃ LỖI DẠNG CHUỖI do Shopee trả về, KHÔNG phải đối
             * tượng ngoại lệ — trước đây đặt tên `err` nên vừa gây hiểu nhầm khi
             * đọc, vừa bị `check:logloi` bắt oan (luật đó nhận diện theo tên
             * biến để tha `data.message` của sàn). Đổi tên là đúng bản chất và
             * hết báo oan; đừng bọc `moTaLoi()` quanh nó, hàm đó dành cho lỗi
             * ném ra. */
            const maLoi = String(data.error)
            const detail = data.message ? ` - ${data.message}` : ''
            if (ShopeeService.isChannelAuthError(maLoi)) {
                throw new Error(`Shopee từ chối kênh: ${maLoi}${detail}`)
            }
            // vd. đơn chưa tới bước được cấp mã → không phải lỗi, chỉ là chưa có
            console.warn(`[Shopee tracking] ${orderSn}: ${maLoi}${detail}`)
            return null
        }
        return data.response?.tracking_number || data.response?.first_mile_tracking_number || null
    }

    // Get shipping info (logistics channel + tracking)
    // Lấy mã MỘT lần ở ngoài: trước đây nó nằm trong try nên khi hỏng, nhánh catch
    // gọi lại lần nữa — tốn 2 call cho cùng một đơn.
    async getShippingInfo(orderSn: string): Promise<{ trackingNumber: string | null; carrier: string | null }> {
        const trackingNumber = await this.getTrackingNumber(orderSn)
        try {
            const path = '/api/v2/logistics/get_shipping_parameter'
            const url = this.apiUrl(path) + `&order_sn=${orderSn}`
            const data = await this.httpGet(url)
            const info = data.response?.info_needed || {}
            return {
                trackingNumber,
                carrier: info.pickup?.address_list?.[0]?.logistics_channel_name || null,
            }
        } catch {
            return { trackingNumber, carrier: null }
        }
    }

    /**
     * Arrange shipment (RTS) for a READY_TO_SHIP order.
     * Flow: get_shipping_parameter → build pickup/dropoff body from what Shopee
     * says it needs → POST /api/v2/logistics/ship_order.
     */
    async shipOrder(orderSn: string): Promise<void> {
        const paramUrl = this.apiUrl('/api/v2/logistics/get_shipping_parameter') + `&order_sn=${orderSn}`
        const paramData = await this.httpGet(paramUrl)
        if (paramData.error) throw new Error(`Shopee get_shipping_parameter: ${paramData.error} - ${paramData.message}`)

        const resp = paramData.response || {}
        const infoNeeded = resp.info_needed || {}
        const body: any = { order_sn: orderSn }

        if (Array.isArray(infoNeeded.pickup)) {
            // Seller pickup: Shopee returns the usable warehouse addresses + time slots
            const addresses = resp.pickup?.address_list || []
            const addr = addresses.find((a: any) => (a.address_flag || []).includes('pickup_address')) || addresses[0]
            if (!addr) throw new Error(`Đơn ${orderSn}: Shopee không trả về địa chỉ lấy hàng — kiểm tra địa chỉ kho trên Seller Center`)
            const pickup: any = {}
            if (infoNeeded.pickup.includes('address_id')) pickup.address_id = addr.address_id
            if (infoNeeded.pickup.includes('pickup_time_id')) {
                const slot = (addr.time_slot_list || [])[0]
                if (!slot?.pickup_time_id) throw new Error(`Đơn ${orderSn}: không có khung giờ lấy hàng khả dụng — thử lại sau hoặc RTS trên Seller Center`)
                pickup.pickup_time_id = slot.pickup_time_id
            }
            body.pickup = pickup
        } else if (Array.isArray(infoNeeded.dropoff)) {
            const dropoff: any = {}
            const branch = (resp.dropoff?.branch_list || [])[0]
            if (infoNeeded.dropoff.includes('branch_id')) {
                if (!branch?.branch_id) throw new Error(`Đơn ${orderSn}: Shopee không trả về điểm gửi hàng (branch) — RTS trên Seller Center`)
                dropoff.branch_id = branch.branch_id
            }
            if (infoNeeded.dropoff.includes('sender_real_name')) dropoff.sender_real_name = resp.dropoff?.sender_real_name || ''
            body.dropoff = dropoff
        } else if (Array.isArray(infoNeeded.non_integrated)) {
            // Self-arranged shipping — tracking number is optional at RTS time
            body.non_integrated = {}
        } else {
            // Shopee says nothing is needed — ship with the default (pickup) method
            body.pickup = {}
        }

        console.log(`[Shopee RTS] ship_order ${orderSn}:`, JSON.stringify(body).substring(0, 300))
        const data = await this.httpPost(this.apiUrl('/api/v2/logistics/ship_order'), body)
        if (data.error) throw new Error(`Shopee ship_order: ${data.error} - ${data.message}`)
    }

    /**
     * Seller-initiated cancellation — POST /api/v2/order/cancel_order.
     * Reason OUT_OF_STOCK requires item_list; when not provided we cancel with
     * every item on the order (fetched from order detail).
     */
    async cancelOrder(orderSn: string, reason: string = 'OUT_OF_STOCK'): Promise<void> {
        const body: any = { order_sn: orderSn, cancel_reason: reason }

        if (reason === 'OUT_OF_STOCK') {
            const detailUrl = this.apiUrl('/api/v2/order/get_order_detail') +
                `&order_sn_list=${orderSn}&response_optional_fields=item_list`
            const detailData = await this.httpGet(detailUrl)
            const items = detailData?.response?.order_list?.[0]?.item_list || []
            body.item_list = items.map((i: any) => ({
                item_id: i.item_id,
                ...(i.model_id ? { model_id: i.model_id } : {}),
            }))
        }

        const data = await this.httpPost(this.apiUrl('/api/v2/order/cancel_order'), body)
        if (data.error) throw new Error(`Shopee cancel_order: ${data.error} - ${data.message}`)
    }

    /**
     * Accept or reject a buyer's cancellation request (order in IN_CANCEL).
     * POST /api/v2/order/handle_buyer_cancellation.
     */
    async handleBuyerCancellation(orderSn: string, operation: 'ACCEPT' | 'REJECT'): Promise<void> {
        const body = { order_sn: orderSn, operation }
        const data = await this.httpPost(this.apiUrl('/api/v2/order/handle_buyer_cancellation'), body)
        if (data.error) throw new Error(`Shopee handle_buyer_cancellation: ${data.error} - ${data.message}`)
    }

    /**
     * Accept a return/refund request — POST /api/v2/returns/confirm.
     * Seller agrees to the return; Shopee proceeds with the refund.
     */
    async confirmReturn(returnSn: string): Promise<void> {
        const data = await this.httpPost(this.apiUrl('/api/v2/returns/confirm'), { return_sn: returnSn })
        if (data.error) throw new Error(`Shopee returns/confirm: ${data.error} - ${data.message}`)
    }

    /**
     * Mã lý do khiếu nại HỢP LỆ cho đúng vụ trả này — GET /api/v2/returns/get_return_dispute_reason.
     *
     * Trước 11/09/2026 mã lý do bị GÕ CỨNG (`reason || 2` = OTHER) khi từ chối trả
     * hàng. Sai lý do là yếu thế ngay từ đầu, mà danh sách hợp lệ lại khác nhau tuỳ
     * vụ — phải hỏi Shopee chứ không tự liệt kê.
     */
    async getReturnDisputeReasons(returnSn: string): Promise<any> {
        const url = `${this.apiUrl('/api/v2/returns/get_return_dispute_reason')}&return_sn=${encodeURIComponent(returnSn)}`
        const data = await this.httpGet(url)
        if (data.error) throw new Error(`Shopee get_return_dispute_reason: ${data.error} - ${data.message}`)
        return data.response ?? {}
    }

    /** Bằng chứng ĐÃ nộp cho một vụ trả — GET /api/v2/returns/query_proof. */
    async queryReturnProof(returnSn: string): Promise<any> {
        const url = `${this.apiUrl('/api/v2/returns/query_proof')}&return_sn=${encodeURIComponent(returnSn)}`
        const data = await this.httpGet(url)
        if (data.error) throw new Error(`Shopee query_proof: ${data.error} - ${data.message}`)
        return data.response ?? {}
    }

    /**
     * Đưa MỘT ảnh lên kho ảnh khiếu nại — POST /api/v2/returns/convert_image (multipart).
     *
     * Shopee KHÔNG nhận URL ảnh của mình; phải nạp tệp lên đây để đổi lấy cặp
     * url + thumbnail của Shopee, rồi mới nộp được bằng chứng. Giới hạn Shopee công
     * bố: mỗi lượt MỘT ảnh, ≤10MB, chỉ .jpg/.jpeg/.png.
     *
     * Trả về NGUYÊN `response` — tên khoá (url / image_url / thumbnail…) chưa được đo
     * trên gian hàng thật nên KHÔNG đoán ở đây; bên gọi tự bóc và báo rõ nếu không
     * thấy khoá nào dùng được.
     */
    async convertReturnImage(returnSn: string, anh: Uint8Array, tenFile: string): Promise<any> {
        const duoi = (tenFile.split('.').pop() || '').toLowerCase()
        if (!['jpg', 'jpeg', 'png'].includes(duoi)) {
            throw new Error(`Shopee chỉ nhận .jpg/.jpeg/.png cho ảnh khiếu nại (đang gửi "${tenFile}")`)
        }
        if (anh.length > 10 * 1024 * 1024) {
            throw new Error(`Ảnh ${tenFile} nặng ${(anh.length / 1048576).toFixed(1)}MB — Shopee chặn trên 10MB`)
        }
        const data = await this.guiFileMultipart(
            this.apiUrl('/api/v2/returns/convert_image'),
            { return_sn: returnSn },
            anh,
            { tenTruong: 'upload_image', tenFile, kieu: duoi === 'png' ? 'image/png' : 'image/jpeg' },
        )
        if (data?.error) throw new Error(`Shopee convert_image: ${data.error} - ${data.message}`)
        return data?.response ?? data
    }

    /**
     * Nộp bằng chứng cho một vụ trả — POST /api/v2/returns/upload_proof.
     * `photo` phải là cặp url/thumbnail DO SHOPEE trả về từ convert_image.
     */
    async uploadReturnProof(returnSn: string, params: { photo: { url: string; thumbnail: string }[]; description: string }): Promise<any> {
        if (!params.photo.length) throw new Error('upload_proof: phải có ít nhất 1 ảnh')
        const body = {
            return_sn: returnSn,
            photo: params.photo.map(p => ({ url: p.url, thumbnail: p.thumbnail })),
            description: params.description,
        }
        const data = await this.httpPost(this.apiUrl('/api/v2/returns/upload_proof'), body)
        // Cắt khoảng trắng: tài liệu ví dụ trả `"error": " "` khi thành công.
        const loi = String(data?.error ?? '').trim()
        if (loi) throw new Error(`Shopee upload_proof: ${loi} - ${data.message}`)
        return data.response ?? {}
    }

    /**
     * KHIẾU NẠI vụ trả — POST /api/v2/returns/dispute, LUỒNG MỚI.
     *
     * Bản cũ gửi `dispute_reason` (mã gõ cứng = 2) + `image`: Shopee KHAI TỬ luồng
     * đó từ 07/05/2024 (announcement 883). Luồng mới:
     *   • `dispute_reason_id` — PHẢI lấy từ get_return_dispute_reason của CHÍNH vụ
     *     này. Đo 11/09/2026: cùng một lý do mà mỗi vụ một mã (46–50 ở vụ này,
     *     81–89 ở vụ khác) ⇒ không có bảng mã cố định nào để gõ cứng.
     *   • `image_list[]` — mỗi phần tử là MỘT Ô bằng chứng của lý do đó:
     *     { module_index, requirement (chép NGUYÊN VĂN từ Shopee — lệch là bị trả
     *     "requirement and dispute reason ID does not match"), image_url[] ≤ 3 }.
     * Ô bắt buộc thiếu ảnh ⇒ Shopee trả "mandatory evidence is missing".
     *
     * `error` được so sau khi CẮT KHOẢNG TRẮNG: ví dụ trong tài liệu trả `"error": " "`
     * khi THÀNH CÔNG; `if (data.error)` sẽ báo hỏng một khiếu nại đã gửi được, người
     * dùng bấm lại lần hai.
     */
    async khieuNaiVuTra(returnSn: string, p: {
        email: string
        disputeReasonId: number
        textReason?: string
        imageList: { module_index: number; requirement: string; image_url: string[] }[]
    }): Promise<any> {
        const body: any = { return_sn: returnSn, email: p.email, dispute_reason_id: p.disputeReasonId }
        if (p.imageList.length) body.image_list = p.imageList
        if (p.textReason) body.dispute_text_reason = p.textReason
        const data = await this.httpPost(this.apiUrl('/api/v2/returns/dispute'), body)
        const loi = String(data?.error ?? '').trim()
        if (loi) throw new Error(`Shopee returns/dispute: ${loi} - ${data.message}`)
        return data.response ?? {}
    }

    /**
     * Real fees + actual payout for an order — GET /api/v2/payment/get_escrow_detail.
     * Returns the escrow (money the seller actually receives) and the platform
     * fees Shopee charged, replacing commissionRate-based estimates.
     */
    async getEscrowDetail(orderSn: string, tuyChon: { imLang?: boolean; nemLoi?: boolean } = {}): Promise<{
        escrowAmount: number
        totalFees: number
        commissionFee: number
        serviceFee: number
        transactionFee: number
        buyerTotal: number
        adsVoucherDiscount: number
        /** hoa hồng affiliate (AMS) của đơn — đã nằm trong totalFees. null = Shopee không trả trường này (KHÁC 0) */
        affiliateFee: number | null
        /* ── Số CUỐI sau quyết toán (30/11/2026 — lib/phiShopeeHoanTat.soCuoiEscrow). CÁC TRƯỜNG CŨ Ở TRÊN GIỮ NGUYÊN NGHĨA:
         *  escrowAmount = escrow_amount, KHÔNG gồm điều chỉnh. Đo prod chỉ đọc 30/11 (124 đơn): escrow_amount_after_adjustment có
         *  ở MỌI đơn và luôn = escrow_amount + total_adjustment_amount; hoàn tiền sau đối soát hiện ra HAI kiểu — escrow_amount
         *  −2.700 (chỉ còn phí bảo vệ vận chuyển, order_selling_price 0, seller_return_refund = −giá) hoặc escrow_amount vẫn
         *  DƯƠNG kèm dòng điều chỉnh "Trả hàng/ Hoàn tiền" âm lớn hơn nó (sau điều chỉnh ÂM). */
        /** escrow_amount_after_adjustment — null khi Shopee không trả trường (khi đó KHÔNG tự cộng: soCuoiEscrow lo) */
        escrowSauDieuChinh: number | null
        /** total_adjustment_amount (0 khi không có điều chỉnh) */
        dieuChinh: number
        /** lý do các dòng order_adjustment kèm số tiền — để in khi chạy thử */
        lyDoDieuChinh: string[]
        /** order_selling_price — Shopee đưa về 0 khi đã hoàn tiền toàn bộ */
        giaBan: number
        /** seller_return_refund (≤ 0) — khoản hoàn cho người mua trừ vào shop */
        hoanTien: number
    } | null> {
        const url = this.apiUrl('/api/v2/payment/get_escrow_detail') + `&order_sn=${orderSn}`
        const data = await this.httpGet(url)
        if (data.error) {
            // `nemLoi` (lượt quét lại POST /admin/doc-lai-phi-shopee): chỉ "không thấy đơn / không thuộc gian" mới là null —
            // token chết, bị bóp hạn mức… phải NÉM để báo cáo ghi "lỗi", không lẫn vào "Shopee chưa có số".
            if (tuyChon.nemLoi && !/not.?found|not.?exist|does not belong/i.test(`${data.error} ${data.message || ''}`)) {
                throw new Error(`Shopee ${data.error}: ${String(data.message || '').slice(0, 160)}`)
            }
            // Escrow chưa có (đơn chưa đối soát) — không phải lỗi cứng.
            // `imLang`: đang dò đơn của gian nào (services/layLaiPhiSan.ts) — hỏi nhầm gian ra
            // order_not_found là chuyện thường, ghi log thì mỗi lượt dò đẻ hàng nghìn dòng.
            if (!tuyChon.imLang) console.warn(`[Shopee Escrow] ${orderSn}: ${data.error} - ${data.message}`)
            return null
        }
        const income = data.response?.order_income
        if (!income) return null

        const commissionFee = income.commission_fee || 0
        const serviceFee = income.service_fee || 0
        // Shopee KHÔNG trả `transaction_fee` — trường thật là `seller_transaction_fee`
        // (credit_card_transaction_fee là CÙNG khoản đó, cộng cả hai là đếm 2 lần).
        const transactionFee = income.seller_transaction_fee
            ?? income.credit_card_transaction_fee ?? income.transaction_fee ?? 0
        // Ads Smart Voucher: phần giảm giá do voucher quảng cáo (advertiser tài trợ).
        // Chỉ QUAN SÁT — chưa trừ vào netRevenue cho tới khi xác định seller có gánh hay không.
        const adsVoucherDiscount = data.response?.buyer_payment_info?.ads_voucher_discount || 0
        // PHÍ SÀN = giá bán − thực nhận: gộp trọn mọi khấu trừ (kể cả khoản Shopee
        // không đặt tên riêng), và bảo đảm tổng tiền − phí = thực nhận khớp tuyệt
        // đối. Cộng tay từng khoản có tên thì luôn hụt (case 2026-07: cộng tay ra
        // 239.150 nhưng khấu trừ thật là 255.575).
        const sellingPrice = income.order_selling_price || 0
        const escrowAmount = income.escrow_amount || 0
        const namedFees = commissionFee + serviceFee + transactionFee
        const totalFees = sellingPrice > 0 && escrowAmount > 0
            ? Math.max(0, sellingPrice - escrowAmount)
            : namedFees
        // Hoa hồng affiliate: escrow_amount đã trừ khoản này nên nó nằm trong totalFees. Đơn không qua
        // affiliate Shopee vẫn trả 0 (đo 01/11/2026) — thiếu trường thì để null, không đoán là 0.
        const ams = Number(income.order_ams_commission_fee)
        const affiliateFee = income.order_ams_commission_fee != null && Number.isFinite(ams) && ams >= 0 ? ams : null
        const soHuu = (v: any): number | null => (v == null || v === '' || !Number.isFinite(Number(v))) ? null : Number(v)
        const lyDoDieuChinh = (Array.isArray(income.order_adjustment) ? income.order_adjustment : [])
            .map((a: any) => `${String(a?.adjustment_reason ?? '').trim() || 'điều chỉnh'}: ${soHuu(a?.amount) ?? '?'}`)
        return {
            escrowAmount,
            totalFees,
            commissionFee,
            serviceFee,
            transactionFee,
            buyerTotal: income.buyer_total_amount || 0,
            adsVoucherDiscount,
            affiliateFee,
            escrowSauDieuChinh: soHuu(income.escrow_amount_after_adjustment),
            dieuChinh: soHuu(income.total_adjustment_amount) ?? 0,
            lyDoDieuChinh,
            giaBan: sellingPrice,
            hoanTien: soHuu(income.seller_return_refund) ?? 0,
        }
    }

    /**
     * Push stock for one item — POST /api/v2/product/update_stock.
     * Items WITH variations require model_id; without it Shopee rejects the call,
     * which we surface to the caller per-item.
     */
    async updateStock(itemId: string | number, stock: number, modelId?: string | number): Promise<void> {
        const stockEntry: any = { seller_stock: [{ stock: Math.max(0, Math.floor(stock)) }] }
        if (modelId) stockEntry.model_id = Number(modelId)
        const body = { item_id: Number(itemId), stock_list: [stockEntry] }

        const data = await this.httpPost(this.apiUrl('/api/v2/product/update_stock'), body)
        if (data.error) throw new Error(`Shopee update_stock: ${data.error} - ${data.message}`)
        const fail = data.response?.failure_list?.[0]
        if (fail) throw new Error(`Shopee update_stock item ${itemId}: ${fail.failed_reason || JSON.stringify(fail)}`)
    }

    /**
     * Push price for one item — POST /api/v2/product/update_price.
     * Items WITH variations require model_id (same caveat as updateStock).
     *
     * X-22 (09/11/2026): lỗi KHÔNG RÕ Shopee đã nhận chưa (mạng / quá hạn sau các lần thử / HTTP 5xx / phản hồi không phải JSON /
     * lỗi phía máy chủ Shopee) ⇒ lỗi mang `khongRo: true`. Trước mọi lỗi đều thành "hỏng" ⇒ Pilot ghi 'failed' dù giá có thể đã
     * lên sàn, chu kỳ sau bỏ qua nghỉ 24 giờ. Gửi lại update_price an toàn (đặt giá TUYỆT ĐỐI, không cộng dồn) nên vẫn giữ thử lại.
     * Ngắt mạch proxy chặn trước khi gửi (`chuaGui`) ⇒ ném nguyên: chắc chắn chưa tới Shopee.
     */
    async updatePrice(itemId: string | number, price: number, modelId?: string | number): Promise<void> {
        const priceEntry: any = { original_price: Math.max(0, price) }
        if (modelId) priceEntry.model_id = Number(modelId)
        const body = { item_id: Number(itemId), price_list: [priceEntry] }
        const khongRo = (lyDo: string) => Object.assign(new Error(`KHÔNG RÕ Shopee đã nhận update_price chưa: ${lyDo.slice(0, 300)}`), { khongRo: true })

        let res: Response
        try { res = await this.shopeeFetch(this.apiUrl('/api/v2/product/update_price'), 'POST', body) } catch (e: any) {
            if (e?.chuaGui) throw e
            throw khongRo(String(e?.message || e))
        }
        let data: any
        try { data = await this.parseResponse(res) } catch (e: any) { throw khongRo(String(e?.message || e)) }
        if (res.status >= 500) throw khongRo(`HTTP ${res.status}${data?.error ? ` ${data.error} - ${data.message}` : ''}`)
        if (data.error) {
            // lỗi nội bộ / quá tải phía Shopee không nói được lệnh đã áp hay chưa
            if (/inner|server|system|busy|timeout|time_out/i.test(String(data.error))) throw khongRo(`${data.error} - ${data.message}`)
            throw new Error(`Shopee update_price: ${data.error} - ${data.message}`)
        }
        const fail = data.response?.failure_list?.[0]
        if (fail) throw new Error(`Shopee update_price item ${itemId}: ${fail.failed_reason || JSON.stringify(fail)}`)
    }

    protected mapStatus(s: string): string {
        // Giữ nguyên UPPERCASE Shopee status để đồng nhất với frontend tab filter
        // Full Shopee status flow:
        //   UNPAID → READY_TO_SHIP → PROCESSED → SHIPPED → TO_CONFIRM_RECEIVE → COMPLETED
        //   Side branches: RETRY_SHIP, IN_CANCEL, CANCELLED, TO_RETURN
        const KNOWN: Record<string, string> = {
            UNPAID:             'UNPAID',
            INVOICE_PENDING:    'UNPAID',        // Alias — map vào UNPAID tab
            READY_TO_SHIP:      'READY_TO_SHIP',
            PROCESSED:          'PROCESSED',
            SHIPPED:            'SHIPPED',
            RETRY_SHIP:         'SHIPPED',       // Giao lại → vẫn là SHIPPED tab
            TO_CONFIRM_RECEIVE: 'TO_CONFIRM_RECEIVE',
            COMPLETED:          'COMPLETED',
            IN_CANCEL:          'IN_CANCEL',
            CANCELLED:          'CANCELLED',
            TO_RETURN:          'TO_RETURN',
        }
        return KNOWN[s] || s || 'UNPAID'
    }

    protected mapPaymentStatus(s: string): string {
        if (s === 'UNPAID' || s === 'INVOICE_PENDING') return 'unpaid'
        if (s === 'IN_CANCEL') return 'unpaid'          // Chưa hoàn tiền, đang xét
        if (s === 'CANCELLED' || s === 'TO_RETURN') return 'refunded'
        return 'paid'
    }

    // ─── Shipping Document (AWB) ─────────────────────────────────────────────────

    /**
     * Full flow: get params → get package_number → try each doc type → create → wait → download
     * IMPORTANT: shipping_document_type is a TOP-LEVEL param, NOT inside order_list
     */
    async downloadShippingLabel(orderSn: string): Promise<{ pdf: Buffer; contentType: string }> {
        // Step 1: Get shipping document parameters
        const paramUrl = this.apiUrl('/api/v2/logistics/get_shipping_document_parameter')
        const paramData = await this.httpPost(paramUrl, { order_list: [{ order_sn: orderSn }] })
        console.log(`[Shopee AWB] get_param for ${orderSn}:`, JSON.stringify(paramData).substring(0, 500))
        if (paramData.error) throw new Error(`get_param: ${paramData.error} - ${paramData.message}`)

        const paramResult = paramData.response?.result_list?.[0]
        if (paramResult?.fail_error) {
            throw new Error(`Đơn ${orderSn}: ${paramResult.fail_error} - ${paramResult.fail_message}`)
        }

        // Step 2: Get order detail with package_list to find package_number
        const detailUrl = this.apiUrl('/api/v2/order/get_order_detail') + `&order_sn_list=${orderSn}&response_optional_fields=package_list`
        const detailData = await this.httpGet(detailUrl)
        const orderDetail = detailData?.response?.order_list?.[0]
        const packageList = orderDetail?.package_list || []
        const packageNumber = packageList[0]?.package_number || undefined
        console.log(`[Shopee AWB] package_number for ${orderSn}: ${packageNumber || 'none'}`)

        // Build the order_list item (NO shipping_document_type here!)
        const orderItem: any = { order_sn: orderSn }
        if (packageNumber) orderItem.package_number = packageNumber

        // Get selectable document types
        const selectableTypes: string[] = paramResult?.selectable_shipping_document_type || []
        const suggestedType = paramResult?.suggest_shipping_document_type || 'NORMAL_AIR_WAYBILL'
        const docTypes = [suggestedType, ...selectableTypes.filter((t: string) => t !== suggestedType)]
        console.log(`[Shopee AWB] will try doc types for ${orderSn}:`, docTypes)

        // Try each document type
        for (const docType of docTypes) {
            console.log(`[Shopee AWB] trying ${docType} for ${orderSn}...`)

            // Try CREATE: shipping_document_type is TOP-LEVEL per Shopee docs
            const createUrl = this.apiUrl('/api/v2/logistics/create_shipping_document')
            const createBody = { shipping_document_type: docType, order_list: [{ order_sn: orderSn }] }
            const createData = await this.httpPost(createUrl, createBody)
            console.log(`[Shopee AWB] create ${docType}:`, JSON.stringify(createData).substring(0, 300))

            if (!createData.error) {
                // Poll for ready
                for (let i = 0; i < 15; i++) {
                    await this.sleep(1000)
                    const resultUrl = this.apiUrl('/api/v2/logistics/get_shipping_document_result')
                    const resultBody = { shipping_document_type: docType, order_list: [{ order_sn: orderSn }] }
                    const resultData = await this.httpPost(resultUrl, resultBody)
                    const r = resultData.response?.result_list?.[0]
                    console.log(`[Shopee AWB] poll ${i}: status=${r?.status}`)
                    if (r?.status === 'READY') break
                    if (r?.status === 'FAILED') break
                }
            } else {
                console.log(`[Shopee AWB] create ${docType} failed: ${createData.error}`)
            }

            // Try DOWNLOAD: shipping_document_type is TOP-LEVEL
            const downloadUrl = this.apiUrl('/api/v2/logistics/download_shipping_document')
            const downloadBody = { shipping_document_type: docType, order_list: [orderItem] }
            const res = await fetch(downloadUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(downloadBody),
            })

            const contentType = res.headers.get('content-type') || 'application/pdf'
            if (!contentType.includes('application/json')) {
                // SUCCESS - got PDF binary
                console.log(`[Shopee AWB] SUCCESS with ${docType} for ${orderSn}`)
                const arrayBuf = await res.arrayBuffer()
                return { pdf: Buffer.from(arrayBuf), contentType }
            }

            // JSON = error, log and try next type
            const errData: any = await res.json()
            console.log(`[Shopee AWB] download ${docType} failed:`, JSON.stringify(errData).substring(0, 300))
        }

        // All types failed
        throw new Error(`Đơn ${orderSn}: Không thể tải vận đơn. Đã thử ${docTypes.join(', ')}. Vui lòng in trên Shopee Seller Center.`)
    }

    /**
     * Batch: download từng đơn riêng → pdf-lib merge → 1 PDF
     * Không dùng Shopee batch API (unreliable — trả 1 label khi 1 đơn fail)
     */
    async downloadShippingLabelBatch(orderSnList: string[]): Promise<{ pdf: Buffer; contentType: string; errors: string[] }> {
        const { PDFDocument } = await import('pdf-lib')
        const errors: string[] = []
        const pdfBuffers: Buffer[] = []

        console.log(`[AWB Batch] Downloading ${orderSnList.length} labels individually: ${orderSnList.join(', ')}`)

        for (const sn of orderSnList) {
            try {
                const { pdf } = await this.downloadShippingLabel(sn)
                pdfBuffers.push(pdf)
                console.log(`[AWB Batch] ✅ ${sn}: ${pdf.byteLength}b`)
            } catch (e: any) {
                console.error(`[AWB Batch] ❌ ${sn}:`, e.message)
                errors.push(`${sn}: ${e.message}`)
            }
            // Small delay to avoid Shopee API rate limit
            if (orderSnList.indexOf(sn) < orderSnList.length - 1) await this.sleep(1000)
        }

        if (pdfBuffers.length === 0) throw new Error(`Không tải được vận đơn. ${errors.join('; ')}`)
        if (pdfBuffers.length === 1) return { pdf: pdfBuffers[0], contentType: 'application/pdf', errors }

        // Merge all PDFs into 1 (ignoreEncryption for Shopee protected PDFs)
        console.log(`[AWB Batch] Merging ${pdfBuffers.length} PDFs...`)
        const merged = await PDFDocument.create()
        for (const buf of pdfBuffers) {
            try {
                const src = await PDFDocument.load(buf, { ignoreEncryption: true })
                const pages = await merged.copyPages(src, src.getPageIndices())
                pages.forEach(p => merged.addPage(p))
            } catch (e: any) {
                console.error('[AWB Batch] merge error:', e.message)
                errors.push(`merge: ${e.message}`)
            }
        }
        const out = await merged.save()
        console.log(`[AWB Batch] ✅ Merged: ${out.byteLength}b, ${merged.getPageCount()} pages`)
        return { pdf: Buffer.from(out), contentType: 'application/pdf', errors }
    }



    // ── Returns / Refunds from Shopee ────────────────────────────────────
    async fetchReturns(params: { since?: Date; until?: Date }) {
        const path = '/api/v2/returns/get_return_list'
        // Mốc kết thúc chọn được (mặc định = bây giờ); không cho vượt hiện tại
        const now = Math.min(
            params.until ? Math.floor(params.until.getTime() / 1000) : Math.floor(Date.now() / 1000),
            Math.floor(Date.now() / 1000),
        )
        const timeFrom = params.since ? Math.floor(params.since.getTime() / 1000) : now - 15 * 86400

        // Shopee CHẶN cửa sổ > 15 ngày ("The period between create_time_from and
        // created_time_of must not more than 15 days") → tự chia khung 14 ngày,
        // nếu không mọi lần kéo quá 15 ngày đều ném lỗi và KHÔNG lấy được phiếu nào.
        // ── KHÔNG DÙNG LỌC THỜI GIAN CỦA SHOPEE NỮA ─────────────────────────────
        // Đo trực tiếp 04/08/2026 trên 2 gian thật:
        //   • lọc create_time/update_time: MÙ với mọi case sau ~12/07 (0 phiếu,
        //     không lỗi); gian Kengi Tools mù TOÀN PHẦN (lọc = 0, thực có 44)
        //   • get_return_detail vẫn thấy từng case → dữ liệu còn đó, filter hỏng
        //   • bản KHÔNG lọc: sống, xếp CŨ→MỚI, có cờ `more`
        // → quét không lọc rồi tự cắt theo khoảng ở client. Tốn trang hơn (phải
        // lướt qua case cũ) nhưng ĐỦ; trần 40 trang (2000 case) + cờ truncated.
        const PAGE_CAP = 40
        const all: any[] = []
        let truncated = false
        for (let pageNo = 1; pageNo <= PAGE_CAP; pageNo++) {
            const url = this.apiUrl(path) + `&page_no=${pageNo}&page_size=50`
            const data = await this.httpGet(url)
            if (data.error) throw new Error(`Shopee getReturns: ${data.error} - ${data.message}`)

            const returnList = data.response?.return || []
            all.push(...returnList)
            if (returnList.length < 50 || !data.response?.more) break
            if (pageNo === PAGE_CAP) {
                truncated = true
                console.warn(`[Shopee Returns] CHẠM TRẦN ${PAGE_CAP} trang quét không-lọc (${all.length} case) — gian quá nhiều lịch sử, phần MỚI NHẤT bị thiếu vì sàn xếp cũ→mới`)
            }
        }
        // Cắt theo khoảng Ở CLIENT (điều mà filter của sàn lẽ ra phải làm)
        const inRange = all.filter((r: any) => {
            const t = Number(r.create_time || 0)
            return t >= timeFrom && t <= now
        })
        // Khử trùng theo return_sn (phòng trang lặp khi sàn ghi thêm giữa 2 lượt gọi)
        const seen = new Set<string>()
        const out: any = inRange
            .filter((r: any) => {
                const k = String(r.return_sn || r.returnsn || '')
                if (!k || seen.has(k)) return false
                seen.add(k); return true
            })
            .map((r: any) => this.mapReturn(r))
        // Gắn cờ lên mảng (mảng là object) để returnSync báo lên UI mà không phải
        // đổi chữ ký hàm ở base class
        if (truncated) out.truncated = true
        return out
    }

    /** CHẨN ĐOÁN: gọi get_return_list và trả NGUYÊN response từng khung/trang
     * (không map, không dedupe) — soi xem Shopee thật sự báo gì. */
    async debugReturnList(since: Date, until?: Date, timeField: 'create_time' | 'update_time' = 'create_time') {
        const path = '/api/v2/returns/get_return_list'
        const now = Math.min(
            until ? Math.floor(until.getTime() / 1000) : Math.floor(Date.now() / 1000),
            Math.floor(Date.now() / 1000),
        )
        const timeFrom = Math.floor(since.getTime() / 1000)
        const WINDOW = 14 * 86400
        const out: any[] = []
        for (let winFrom = timeFrom; winFrom < now; winFrom += WINDOW) {
            const winTo = Math.min(winFrom + WINDOW, now)
            for (let pageNo = 1; pageNo <= 3; pageNo++) {
                const url = this.apiUrl(path) +
                    `&${timeField}_from=${winFrom}&${timeField}_to=${winTo}` +
                    `&page_no=${pageNo}&page_size=50`
                const data = await this.httpGet(url)
                const list = data.response?.return || []
                out.push({
                    truong: timeField,
                    khung: `${new Date(winFrom * 1000).toISOString().slice(0, 10)}→${new Date(winTo * 1000).toISOString().slice(0, 10)}`,
                    trang: pageNo,
                    soPhieu: list.length,
                    more: data.response?.more,
                    loi: data.error || undefined,
                    message: data.message || undefined,
                    maDon: list.map((r: any) => r.order_sn),
                })
                if (list.length < 50 || !data.response?.more) break
            }
        }
        return out
    }

    /** Lấy TỔNG TIỀN HIỆN TẠI của nhiều đơn (tối đa 50/lượt) — Shopee trừ thẳng
     * khoản khách trả vào total_amount, nên so với tổng đã lưu là phát hiện được
     * trả hàng/hoàn tiền kể cả khi get_return_list im lặng. */
    /**
     * LIỆT KÊ MÃ ĐƠN theo NGÀY ĐẶT (create_time) — chỉ get_order_list, KHÔNG gọi chi tiết ⇒ rẻ, dùng để ĐẾM đơn trên sàn rồi so
     * với Kengi (admin /dem-don-san-thieu, 11/11/2026). Tự chia khung 14 ngày (sàn chặn > 15), trang 100, cursor nguyên văn.
     * Chạm trần trang / hết giờ ⇒ `chamTran` = true kèm mốc dừng — KHÔNG trả số thiếu như thể đủ.
     */
    async lietKeMaDonTheoNgayDat(since: Date, until: Date, hanMs = 200_000): Promise<{ don: { sn: string; status: string }[]; chamTran: boolean; dungO: string | null }> {
        const path = '/api/v2/order/get_order_list'
        const batDau = Date.now()
        const tu = Math.floor(since.getTime() / 1000), den = Math.floor(until.getTime() / 1000)
        const WINDOW = 14 * 86400
        const don: { sn: string; status: string }[] = []
        const thay = new Set<string>()
        for (let a = tu; a < den; a += WINDOW) {
            const b = Math.min(a + WINDOW, den)
            let cursor = ''
            for (let trang = 1; ; trang++) {
                if (trang > 400 || Date.now() - batDau > hanMs) return { don, chamTran: true, dungO: new Date(a * 1000).toISOString() }
                const url = this.apiUrl(path) +
                    `&time_range_field=create_time&time_from=${a}&time_to=${b - 1}` +
                    `&page_size=100&cursor=${encodeURIComponent(cursor)}&response_optional_fields=order_status`
                const d = await this.httpGet(url)
                if (d.error) throw new Error(`Shopee get_order_list: ${d.error} - ${d.message}`)
                for (const o of (d.response?.order_list || [])) {
                    const sn = String(o.order_sn || '')
                    if (!sn || thay.has(sn)) continue
                    thay.add(sn); don.push({ sn, status: String(o.order_status || '') })
                }
                if (!d.response?.more) break
                cursor = String(d.response?.next_cursor || '')
                if (!cursor) break
            }
        }
        return { don, chamTran: false, dungO: null }
    }

    async getOrderTotals(orderSns: string[]): Promise<Record<string, { total: number; status: string; updateTime?: Date }>> {
        const out: Record<string, { total: number; status: string; updateTime?: Date }> = {}
        for (let i = 0; i < orderSns.length; i += 50) {
            const batch = orderSns.slice(i, i + 50)
            const url = this.apiUrl('/api/v2/order/get_order_detail') +
                `&order_sn_list=${batch.join(',')}` +
                `&response_optional_fields=order_status,total_amount`
            const d = await this.httpGet(url)
            if (d.error) throw new Error(`Shopee getOrderTotals: ${d.error} - ${d.message}`)
            for (const o of (d.response?.order_list || [])) {
                out[String(o.order_sn)] = {
                    total: Number(o.total_amount) || 0,
                    status: String(o.order_status || ''),
                    updateTime: o.update_time ? new Date(o.update_time * 1000) : undefined,
                }
            }
        }
        return out
    }

    /**
     * NGÀY KHÁCH NHẬN HÀNG THẬT của đơn Shopee.
     *
     * Chi tiết đơn của Shopee KHÔNG có trường ngày giao (chỉ có create_time,
     * pickup_done_time, ship_by_date, pay_time, update_time — đã dump kiểm chứng
     * 31/07/2026). Mốc giao thành công nằm trong VẬN ĐƠN: sự kiện có
     * logistics_status kiểu DELIVERED/DELIVERY_DONE.
     *
     * Trả null khi chưa giao xong hoặc sàn không có dữ liệu — KHÔNG đoán bừa,
     * vì hàng đợi xuất hoá đơn gom theo ngày này (yêu cầu cơ quan thuế).
     */
    async getDeliveredTime(orderSn: string): Promise<Date | null> {
        const url = this.apiUrl('/api/v2/logistics/get_tracking_info') + `&order_sn=${orderSn}`
        const d = await this.httpGet(url)
        if (d.error) throw new Error(`Shopee tracking: ${d.error} - ${d.message}`)
        const events: any[] = d.response?.tracking_info || []
        const isDone = (s: any) => /DELIVER(ED|Y_DONE)|DELIVERY_SUCCESS/i.test(String(s || ''))
        // Ưu tiên sự kiện GIAO XONG; mảng của Shopee xếp mới→cũ nên lấy mốc SỚM
        // NHẤT trong nhóm giao xong (lần giao thành công đầu tiên).
        const done = events.filter(e => isDone(e.logistics_status) && e.update_time)
        if (done.length > 0) {
            const t = Math.min(...done.map(e => Number(e.update_time)))
            return new Date(t * 1000)
        }
        // Đơn đã ở trạng thái giao xong nhưng sự kiện không ghi rõ → lấy mốc mới nhất
        if (isDone(d.response?.logistics_status) && events.length > 0) {
            const t = Math.max(...events.map(e => Number(e.update_time) || 0))
            if (t > 0) return new Date(t * 1000)
        }
        return null
    }

    /** CHẨN ĐOÁN 3: dump THÔ chi tiết đơn + escrow của 1 mã đơn — soi xem Shopee
     * báo trả hàng/hoàn tiền ở trường nào khi get_return_list im lặng. */
    async debugOrderRaw(orderSn: string) {
        const out: any = {}
        try {
            const url = this.apiUrl('/api/v2/order/get_order_detail') +
                `&order_sn_list=${orderSn}` +
                `&response_optional_fields=order_status,total_amount,buyer_user_id,item_list,payment_method,` +
                `actual_shipping_fee,goods_to_declare,note,pay_time,dropshipper,credit_card_number,cancel_by,cancel_reason,` +
                `fulfillment_flag,pickup_done_time,package_list,invoice_data,checkout_shipping_carrier,reverse_shipping_fee`
            const d = await this.httpGet(url)
            const o = d.response?.order_list?.[0] || {}
            // Dump MỌI trường có dạng THỜI GIAN + liệt kê tất cả khoá — để biết
            // Shopee thật sự cấp mốc "đã giao/hoàn tất" ở đâu, không đoán.
            const times: Record<string, string> = {}
            for (const [k, v] of Object.entries(o)) {
                if (/time|date/i.test(k) && typeof v === 'number' && v > 1_000_000_000) {
                    times[k] = new Date(v * 1000).toISOString()
                } else if (/time|date/i.test(k) && v) {
                    times[k] = String(v).slice(0, 40)
                }
            }
            out.donHang = {
                order_status: o.order_status, total_amount: o.total_amount,
                cacMocThoiGian: times,
                tatCaKhoa: Object.keys(o).sort().join(','),
                loi: d.error || undefined, message: d.message || undefined,
            }
            // Vận đơn: mốc "đã giao" thật nằm ở đây nếu order detail không có
            try {
                const turl = this.apiUrl('/api/v2/logistics/get_tracking_info') + `&order_sn=${orderSn}`
                const t = await this.httpGet(turl)
                const info = t.response?.tracking_info || []
                out.vanDon = {
                    trangThai: t.response?.logistics_status,
                    soMoc: info.length,
                    mocCuoi: info.slice(-3).map((x: any) => ({
                        thoiGian: x.update_time ? new Date(x.update_time * 1000).toISOString() : null,
                        trangThai: x.logistics_status,
                        moTa: String(x.description || '').slice(0, 60),
                    })),
                    loi: t.error || undefined, message: t.message || undefined,
                }
            } catch (e: any) { out.vanDon = { loi: e?.message } }
        } catch (e: any) { out.donHang = { loi: e?.message } }
        try {
            const url = this.apiUrl('/api/v2/payment/get_escrow_detail') + `&order_sn=${orderSn}`
            const d = await this.httpGet(url)
            const r = d.response || {}
            const inc = r.order_income || {}
            // Dump TẤT CẢ trường khác 0 — để phân biệt GIẢM GIÁ (voucher/discount)
            // với HOÀN TIỀN thật; nhìn nhầm là tạo hàng loạt phiếu trả khống.
            out.escrow = {
                khac0: Object.keys(inc).filter(k => inc[k] !== 0 && inc[k] !== '' && inc[k] != null)
                    .map(k => `${k}=${JSON.stringify(inc[k])}`.slice(0, 90)),
                loi: d.error || undefined, message: d.message || undefined,
            }
            out.itemList = (r.order_income?.items || []).map((i: any) =>
                `${i.item_name?.slice(0, 25)}|sl=${i.quantity_purchased}|giaGoc=${i.original_price}|giaBan=${i.discounted_price}|khuyenMai=${i.seller_discount}`)
        } catch (e: any) { out.escrow = { loi: e?.message } }
        return out
    }

    /** CHẨN ĐOÁN 2: quét TỪNG TRẠNG THÁI trong 1 khung ngày — Shopee có thể ẩn
     * phiếu chưa chốt khi không truyền status. */
    async debugReturnByStatus(since: Date, until?: Date) {
        const path = '/api/v2/returns/get_return_list'
        const to = Math.min(
            until ? Math.floor(until.getTime() / 1000) : Math.floor(Date.now() / 1000),
            Math.floor(Date.now() / 1000),
        )
        const from = Math.max(Math.floor(since.getTime() / 1000), to - 14 * 86400)
        const STATUSES = ['', 'REQUESTED', 'PROCESSING', 'ACCEPTED', 'JUDGING', 'CANCELLED', 'CLOSED', 'SELLER_DISPUTE']
        const out: any[] = []
        for (const st of STATUSES) {
            const url = this.apiUrl(path) +
                `&create_time_from=${from}&create_time_to=${to}&page_no=1&page_size=50` +
                (st ? `&status=${st}` : '')
            try {
                const data = await this.httpGet(url)
                const list = data.response?.return || []
                out.push({
                    status: st || '(khong truyen)',
                    soPhieu: list.length,
                    loi: data.error || undefined,
                    message: data.message ? String(data.message).slice(0, 120) : undefined,
                    maDon: list.slice(0, 8).map((r: any) => r.order_sn),
                })
            } catch (e: any) { out.push({ status: st || '(khong truyen)', loi: e?.message }) }
        }
        return { khung: `${new Date(from * 1000).toISOString().slice(0, 10)}→${new Date(to * 1000).toISOString().slice(0, 10)}`, ketQua: out }
    }

    async getReturnDetail(returnSn: string) {
        const path = '/api/v2/returns/get_return_detail'
        const url = this.apiUrl(path) + `&return_sn=${returnSn}`
        const data = await this.httpGet(url)
        if (data.error) throw new Error(`Shopee getReturnDetail: ${data.error} - ${data.message}`)
        return this.mapReturn(data.response)
    }

    /** get_return_detail NGUYÊN BẢN — mapReturn bỏ mất các trường về bằng chứng
     *  (seller_proof, negotiation, hạn chót…), bộ đo cần nhìn thấy chúng. */
    async getReturnDetailRaw(returnSn: string): Promise<any> {
        const url = this.apiUrl('/api/v2/returns/get_return_detail') + `&return_sn=${encodeURIComponent(returnSn)}`
        const data = await this.httpGet(url)
        if (data.error) throw new Error(`Shopee get_return_detail: ${data.error} - ${data.message}`)
        return data.response ?? {}
    }

    private mapReturn(r: any) {
        const RETURN_STATUS_MAP: Record<string, string> = {
            REQUESTED: 'pending',
            ACCEPTED: 'approved',
            CANCELLED: 'rejected',
            JUDGING: 'pending',
            REFUND_PAID: 'refunded',
            CLOSED: 'rejected',
            PROCESSING: 'pending',
            SELLER_DISPUTE: 'pending',
        }

        return {
            returnSn: String(r.return_sn || r.returnsn || ''),
            orderSn: r.order_sn || '',
            status: RETURN_STATUS_MAP[r.status] || 'pending',
            shopeeStatus: r.status || '',
            reason: r.reason || r.return_reason || '',
            textReason: r.text_reason || '',
            refundAmount: (r.refund_amount || 0),
            currency: r.currency || 'VND',
            trackingNumber: r.tracking_number || '',
            images: r.images || [],
            items: (r.item || []).map((i: any) => ({
                itemId: String(i.item_id || ''),
                name: i.name || '',
                modelName: i.model_name || '',
                amount: i.amount || 0,
                itemPrice: i.item_price || 0,
            })),
            createTime: r.create_time ? new Date(r.create_time * 1000) : new Date(),
            updateTime: r.update_time ? new Date(r.update_time * 1000) : new Date(),
            needReturn: r.need_return ?? false,  // buyer needs to ship back?
            disputeReason: r.seller_dispute_reason || '',
        }
    }

    // ── Seller Chat API ─────────────────────────────────────────────────────
    // Docs: https://open.shopee.com/documents/v2/v2.sellerchat

    /**
     * Get list of conversations from Shopee seller chat
     * Uses GET /api/v2/sellerchat/get_conversation_list
     */
    async getConversationList(params: {
        type?: string        // 'all', 'pinned', 'unread'
        pageSize?: number
        /** Số trang lấy trong một lần gọi (mặc định 1 — mỗi trang một lượt gọi Shopee) */
        soTrang?: number
        /** next_message_time_nano của trang trước — bắt đầu từ đó lùi về cũ hơn */
        cursor?: string
    } = {}): Promise<{
        conversations: Array<{
            conversationId: string
            toId: number
            toName: string
            toAvatar: string
            lastMessage: string
            lastMessageType: string
            lastSenderId: number
            unreadCount: number
            pinned: boolean
            lastMessageTimestamp: number
            lastReadMessageId: string
        }>
        hasMore: boolean
        nextOffset: string
    }> {
        const path = '/api/v2/sellerchat/get_conversation_list'
        // Shopee caps page_size at 60 — anything larger returns param_error
        const pageSize = Math.min(params.pageSize || 60, 60)
        const soTrang = Math.max(1, Math.min(params.soTrang || 1, 5))

        /* direction LUÔN 'older' (24/10/2026). Tài liệu: mốc là next_timestamp_nano — bỏ trống = "vô cực";
         * 'older' trả dữ liệu TRƯỚC mốc, 'latest' trả dữ liệu SAU mốc, cả hai đều xếp mới nhất trước. Bản cũ
         * gọi trang đầu bằng 'latest' không kèm mốc ⇒ Shopee trả hội thoại CŨ NHẤT của gian: đo cùng lúc
         * trên một gian lâu năm, 'latest' ra tin cuối từ 2024 còn 'older' ra tin 8 phút trước. Gian ít hội
         * thoại thì 'latest' vẫn lọt đủ nên lỗi trông như "Shopee chưa mở chat v2" — đã gửi ticket nhầm
         * hướng 15/10. Lấy hết hội thoại = 'older' + mốc vô cực, rồi lùi bằng next_cursor.next_message_time_nano. */
        let allConvs: any[] = []
        let nextOffset: string | undefined = params.cursor || undefined
        let hasMore = false
        let pageCount = 0

        do {
            let url = this.apiUrl(path) +
                `&direction=older` +
                `&type=${params.type || 'all'}` +
                `&page_size=${pageSize}`
            if (nextOffset) url += `&next_timestamp_nano=${encodeURIComponent(nextOffset)}`

            const data = await this.httpGet(url)

            if (data.error && data.error !== '') throw new Error(`Shopee getConversationList: ${data.error} - ${data.message}`)

            const resp = data.response || data
            const convList = resp.conversation_list || resp.conversations || resp.page_result?.conversations ||
                (Array.isArray(resp) ? resp : [])

            if (convList.length > 0) allConvs = allConvs.concat(convList)

            nextOffset = resp.page_result?.next_cursor?.next_message_time_nano
                || resp.page_result?.next_offset
                || resp.next_offset
            hasMore = !!(resp.page_result?.more || resp.more) && !!nextOffset
            pageCount++

            if (!hasMore || pageCount >= soTrang) break
        } while (true)

        console.log(`[Shopee Chat] get_conversation_list: ${allConvs.length} hội thoại / ${pageCount} trang, còn nữa=${hasMore}`)

        // Khử trùng lặp: trang phân trang của Shopee chồng mép (item cuối trang N
        // lặp lại ở trang N+1) → cùng conversation_id xuất hiện 2 lần trên UI.
        const seen = new Set<string>()
        allConvs = allConvs.filter((c: any) => {
            const id = String(c.conversation_id || '')
            if (!id || seen.has(id)) return false
            seen.add(id)
            return true
        })

        // Sort conversations by last message timestamp (descending)
        allConvs.sort((a, b) => (b.last_message_timestamp || 0) - (a.last_message_timestamp || 0))

        return {
            conversations: allConvs.map((c: any) => ({
                conversationId: String(c.conversation_id || ''),
                toId: c.to_id || 0,
                toName: c.to_name || '',
                toAvatar: c.to_avatar || '',
                lastMessage: c.latest_message_content?.text || c.latest_message_content?.url || '',
                lastMessageType: c.latest_message_type || 'text',
                lastSenderId: c.last_message_from_id || 0,
                unreadCount: c.unread_count || 0,
                pinned: c.pinned || false,
                lastMessageTimestamp: c.last_message_timestamp || 0,
                lastReadMessageId: String(c.last_read_message_id || ''),
            })),
            // Còn hội thoại cũ hơn chưa lấy — gọi lại với cursor = nextOffset
            hasMore,
            nextOffset: hasMore ? String(nextOffset) : '',
        }
    }

    /**
     * Get messages for a specific conversation
     * Uses GET /api/v2/sellerchat/get_message
     */
    async getMessages(conversationId: string, params: {
        pageSize?: number
        offset?: string
    } = {}): Promise<{
        messages: Array<{
            messageId: string
            messageType: string
            content: string
            imageUrl?: string
            fromId: number
            fromName: string
            /** Mã GIAN của người gửi — tin của khách thì khác mã gian mình (xem laTinCuaGian) */
            fromShopId: number
            toId: number
            toName: string
            toShopId: number
            /** normal | auto_reply | offwork_autoreply | user_chat | … (tài liệu get_message) */
            status: string
            /** ios | android | mini_webchat | openapi (gửi từ Kengi) | server | … */
            source: string
            /** Sản phẩm của tin: thẻ sản phẩm (content.item_id) hoặc khách nhắn TỪ trang sản phẩm (source_content.item_id) */
            itemId: string
            /** Đơn của tin: thẻ đơn (content.order_sn) hoặc nhắn từ trang đơn (source_content.order_sn) */
            orderSn: string
            createdTimestamp: number
            sourceContent?: any
        }>
        hasMore: boolean
        nextOffset: string
    }> {
        const path = '/api/v2/sellerchat/get_message'
        let url = this.apiUrl(path) +
            `&conversation_id=${conversationId}` +
            `&page_size=${params.pageSize || 25}`
        if (params.offset) url += `&offset=${params.offset}`

        // KHÔNG log thân phản hồi: chứa nguyên nội dung tin nhắn của người mua (cam kết với Shopee không lưu nội dung chat)
        const data = await this.httpGet(url)

        if (data.error && data.error !== '') throw new Error(`Shopee getMessages: ${data.error} - ${data.message}`)

        const resp = data.response || data
        const msgList = resp.message_list || resp.messages || (Array.isArray(resp) ? resp : [])
        return {
            messages: msgList.map((m: any) => {
                let content = ''
                let imageUrl: string | undefined

                if (m.message_type === 'text') {
                    content = m.content?.text || ''
                } else if (m.message_type === 'image') {
                    content = '[Hình ảnh]'
                    imageUrl = m.content?.image_url || m.content?.url || ''
                } else if (m.message_type === 'sticker') {
                    content = '[Sticker]'
                    imageUrl = m.content?.sticker_url || m.content?.url || ''
                } else if (m.message_type === 'order') {
                    content = `[Đơn hàng #${m.content?.order_sn || ''}]`
                } else if (m.message_type === 'item') {
                    content = `[Sản phẩm: ${m.content?.item_name || ''}]`
                } else {
                    content = m.content?.text || m.content?.url || `[${m.message_type}]`
                }

                return {
                    messageId: String(m.message_id || ''),
                    messageType: m.message_type || 'text',
                    content,
                    imageUrl,
                    fromId: m.from_id || 0,
                    fromName: m.from_user_name || '',
                    fromShopId: Number(m.from_shop_id) || 0,
                    toId: m.to_id || 0,
                    toName: m.to_user_name || '',
                    toShopId: Number(m.to_shop_id) || 0,
                    status: String(m.status || ''),
                    source: String(m.source || ''),
                    itemId: String(m.content?.item_id || m.source_content?.item_id || ''),
                    orderSn: String(m.content?.order_sn || m.source_content?.order_sn || ''),
                    createdTimestamp: m.created_timestamp || 0,
                    sourceContent: m.content,
                }
            }),
            hasMore: data.response?.page_result?.has_more || false,
            nextOffset: String(data.response?.page_result?.next_offset || ''),
        }
    }

    /**
     * Send a text message to a buyer
     * Uses POST /api/v2/sellerchat/send_message
     */
    async sendMessage(toId: number, content: string): Promise<{
        messageId: string
        conversationId: string
    }> {
        const path = '/api/v2/sellerchat/send_message'
        const url = this.apiUrl(path)

        const body = {
            to_id: toId,
            message_type: 'text',
            content: { text: content },
        }

        const data = await this.httpPost(url, body)
        // Không log thân phản hồi — có nguyên chữ tin vừa gửi (cam kết không lưu nội dung chat)
        console.log(`[Shopee Chat] send_message: ${data.error ? `lỗi ${data.error}` : `ok ${data.response?.message_id || ''}`}`)

        if (data.error) throw new Error(`Shopee sendMessage: ${data.error} - ${data.message}`)

        return {
            messageId: String(data.response?.message_id || ''),
            conversationId: String(data.response?.conversation_id || ''),
        }
    }

    /**
     * Gửi tin TỰ ĐỘNG (24/10/2026) — POST /api/v2/sellerchat/send_autoreply_message. Shopee đánh dấu là tin tự động
     * (status auto_reply), chỉ nhận chữ, ≤ 600 ký tự, chung hạn mức ngày với send_message. Lỗi ném kèm MÃ Shopee
     * (unexpected_bot_msg, block_by_internal_safety_strategies, reach_5_message_limit…) để bên gọi phân loại.
     */
    async sendAutoReplyMessage(toId: number, text: string): Promise<{ messageId: string }> {
        const url = this.apiUrl('/api/v2/sellerchat/send_autoreply_message')
        const data = await this.httpPost(url, { to_id: toId, content: { text } })
        console.log(`[Shopee Chat] send_autoreply_message: ${data.error ? `lỗi ${data.error}` : `ok ${data.response?.message_id || ''}`}`)
        if (data.error) throw new Error(`Shopee sendAutoReply: ${data.error} - ${data.message}`)
        return { messageId: String(data.response?.message_id || '') }
    }

    /**
     * Read/unread messages (mark as read)
     * Uses POST /api/v2/sellerchat/read_conversation
     */
    async readConversation(conversationId: string, lastReadMessageId: string): Promise<void> {
        const path = '/api/v2/sellerchat/read_conversation'
        const url = this.apiUrl(path)
        const body = {
            conversation_id: conversationId,
            last_read_message_id: lastReadMessageId,
        }
        await this.httpPost(url, body)
    }

    private sleep(ms: number) {
        return new Promise(r => setTimeout(r, ms))
    }

    // ─── Flash Sale (v2.shop_flash_sale) ─────────────────────────────────────────
    // Shop-type API — ký y hệt order (apiUrl). LƯU Ý nghiệp vụ: Shopee GIỮ TỒN
    // campaign ngay khi thêm item vào flash sale → không được tạo trước hàng loạt;
    // cron flashSaleScheduler chỉ đẩy sale kế tiếp lên Shopee sau khi sale trước
    // kết thúc (yêu cầu "hết flash sale này mới tới flash sale sau").

    /** Khung giờ flash sale còn đăng ký được trong [from, to] (unix seconds). */
    async flashSaleGetTimeSlots(fromUnix: number, toUnix: number): Promise<{ timeslot_id: number; start_time: number; end_time: number }[]> {
        const path = '/api/v2/shop_flash_sale/get_time_slot_id'
        const url = `${this.apiUrl(path)}&start_time=${fromUnix}&end_time=${toUnix}`
        const data = await this.httpGet(url)
        if (data.error) throw new Error(`Shopee get_time_slot_id: ${data.error} - ${data.message}`)
        return data.response || []
    }

    /** Danh sách flash sale của gian (15/10/2026 — đo xem flash sale có chạy không). type: 0 tất cả · 1 sắp tới ·
     *  2 đang chạy · 3 đã hết. Trả nguyên response để phép đo đọc đúng tên trường Shopee trả về. */
    async flashSaleList(type: 0 | 1 | 2 | 3 = 0, offset = 0, limit = 20): Promise<any> {
        const url = `${this.apiUrl('/api/v2/shop_flash_sale/get_shop_flash_sale_list')}&type=${type}&offset=${offset}&limit=${limit}`
        const data = await this.httpGet(url)
        if (data.error) throw new Error(`Shopee get_shop_flash_sale_list: ${data.error} - ${data.message}`)
        return data.response || {}
    }

    /** Item + giá từng phân loại của một đợt flash sale (đo giá các đợt cũ). Trả nguyên response. */
    async flashSaleItems(flashSaleId: number, offset = 0, limit = 50): Promise<any> {
        const url = `${this.apiUrl('/api/v2/shop_flash_sale/get_shop_flash_sale_items')}&flash_sale_id=${flashSaleId}&offset=${offset}&limit=${limit}`
        const data = await this.httpGet(url)
        if (data.error) throw new Error(`Shopee get_shop_flash_sale_items: ${data.error} - ${data.message}`)
        return data.response || {}
    }

    /** get_item_base_info theo lô ≤ 50 mã: has_model, price_info (giá gốc/đang bán của hàng không phân loại), stock_info_v2,
     *  category_id. Trả nguyên item_list. */
    async getItemBaseInfo(itemIds: number[]): Promise<any[]> {
        const ids = itemIds.slice(0, 50)
        if (!ids.length) return []
        const data = await this.httpGet(`${this.apiUrl('/api/v2/product/get_item_base_info')}&item_id_list=${ids.join(',')}`)
        if (data.error) throw new Error(`Shopee get_item_base_info: ${data.error} - ${data.message}`)
        return data.response?.item_list || []
    }

    /** get_item_promotion ≤ 50 mã: chương trình đang/sắp chạy trên từng mã/phân loại (promotion_type, promotion_price_info,
     *  promotion_staging ongoing|upcoming, model_id). Trả success_list. */
    async getItemPromotion(itemIds: number[]): Promise<any[]> {
        const ids = itemIds.slice(0, 50)
        if (!ids.length) return []
        const data = await this.httpGet(`${this.apiUrl('/api/v2/product/get_item_promotion')}&item_id_list=${ids.join(',')}`)
        if (data.error) throw new Error(`Shopee get_item_promotion: ${data.error} - ${data.message}`)
        return data.response?.success_list || []
    }

    /** Điều kiện flash sale của gian theo ngành (min_discount %, need_lowest_price, giới hạn tồn…) + ngành áp dụng. Trả nguyên response. */
    async flashSaleItemCriteria(): Promise<any> {
        const data = await this.httpGet(this.apiUrl('/api/v2/shop_flash_sale/get_item_criteria'))
        if (data.error) throw new Error(`Shopee get_item_criteria: ${data.error} - ${data.message}`)
        return data.response || {}
    }

    /** Tạo flash sale rỗng cho 1 khung giờ → flash_sale_id. */
    async flashSaleCreate(timeslotId: number): Promise<number> {
        const data = await this.httpPost(this.apiUrl('/api/v2/shop_flash_sale/create_shop_flash_sale'), {
            timeslot_id: timeslotId,
        })
        if (data.error) throw new Error(`Shopee create_shop_flash_sale: ${data.error} - ${data.message}`)
        return data.response?.flash_sale_id
    }

    /**
     * Thêm items vào flash sale. items theo shape Shopee:
     * [{ item_id, purchase_limit, models: [{ model_id, input_promo_price, stock }] }]
     * Trả về danh sách bị Shopee từ chối (failed_items) để hiển thị lý do.
     */
    async flashSaleAddItems(flashSaleId: number, items: any[]): Promise<{ failedItems: any[] }> {
        const data = await this.httpPost(this.apiUrl('/api/v2/shop_flash_sale/add_shop_flash_sale_items'), {
            flash_sale_id: flashSaleId,
            items,
        })
        if (data.error) throw new Error(`Shopee add_shop_flash_sale_items: ${data.error} - ${data.message}`)
        return { failedItems: data.response?.failed_items || [] }
    }

    /** Bật (1) / tắt (2) flash sale. */
    async flashSaleUpdateStatus(flashSaleId: number, status: 1 | 2): Promise<void> {
        const data = await this.httpPost(this.apiUrl('/api/v2/shop_flash_sale/update_shop_flash_sale'), {
            flash_sale_id: flashSaleId,
            status,
        })
        if (data.error) throw new Error(`Shopee update_shop_flash_sale: ${data.error} - ${data.message}`)
    }

    /** Chi tiết 1 flash sale (status: 1 upcoming, 2 ongoing, 3 rejected, 4 ended...). */
    async flashSaleGet(flashSaleId: number): Promise<any> {
        const url = `${this.apiUrl('/api/v2/shop_flash_sale/get_shop_flash_sale')}&flash_sale_id=${flashSaleId}`
        const data = await this.httpGet(url)
        if (data.error) throw new Error(`Shopee get_shop_flash_sale: ${data.error} - ${data.message}`)
        return data.response
    }

    /** Xoá flash sale (chỉ sale chưa diễn ra). */
    async flashSaleDelete(flashSaleId: number): Promise<void> {
        const data = await this.httpPost(this.apiUrl('/api/v2/shop_flash_sale/delete_shop_flash_sale'), {
            flash_sale_id: flashSaleId,
        })
        if (data.error) throw new Error(`Shopee delete_shop_flash_sale: ${data.error} - ${data.message}`)
    }

    /**
     * Model list của 1 item (để build models[] cho add items — mỗi model cần
     * input_promo_price + stock riêng). Item không phân loại → mảng rỗng.
     */
    async getModelList(itemId: number): Promise<{ model_id: number; price: number; giaHienTai: number; stock: number; tonNguoiBan: number | null; name: string; sku: string }[]> {
        const url = `${this.apiUrl('/api/v2/product/get_model_list')}&item_id=${itemId}`
        const data = await this.httpGet(url)
        if (data.error) throw new Error(`Shopee get_model_list: ${data.error} - ${data.message}`)
        const models = data.response?.model || []
        return models.map((m: any) => ({
            model_id: m.model_id,
            name: m.model_name || '',
            /* SKU CỦA TỪNG PHÂN LOẠI (11/09/2026). Thiếu nó thì không biết phân loại
             * nào ứng với mã hàng nào trong kho — mà đẩy tồn hàng có phân loại BẮT
             * BUỘC phải gửi đúng `model_id`, gửi vào nhầm phân loại là sai tồn của
             * một mặt hàng khác. Shopee có trả `model_sku`, trước chỉ chưa lấy. */
            sku: m.model_sku || '',
            // GIÁ GỐC làm chuẩn tính % giảm flash sale (Shopee validate 5–90% so
            // với original_price; current_price có thể đã dính KM khác → sai chuẩn).
            price: m.price_info?.[0]?.original_price ?? m.price_info?.[0]?.current_price ?? 0,
            // GIÁ ĐANG BÁN (đã gồm khuyến mãi đang chạy) — flash sale kiểu "giá đang bán − 1đ" (chủ shop 15/10/2026)
            giaHienTai: m.price_info?.[0]?.current_price ?? m.price_info?.[0]?.original_price ?? 0,
            stock: m.stock_info_v2?.seller_stock?.[0]?.stock ?? m.stock_info?.[0]?.current_stock ?? 0,
            /* Tồn TRÊN SÀN của phân loại cho đồng bộ danh mục (14/11/2026): Σ kho người bán + kho Shopee, null = phân loại
             * không mang trường tồn nào (đọc hỏng, KHÔNG phải 0). `stock` ở trên giữ nguyên cho flash sale / lõi đẩy tồn. */
            tonNguoiBan: tonNguoiBan(m),
        }))
    }

    // ─── ĐĂNG SẢN PHẨM MỚI (AI tự quản shop — 31/10/2026) ────────────────────────
    // Nhóm v2.product.* ký CÓ TOKEN (apiUrl). Riêng v2.media_space.upload_image là
    // API "public" ký kiểu PARTNER (urlCong) như nhóm v2.media.*.
    // Mọi hàm NÉM lỗi kèm mã + message của Shopee — bên gọi (tool MCP) đưa nguyên
    // văn cho AI đọc, vì lời từ chối của Shopee (thiếu thuộc tính bắt buộc, tên quá
    // ngắn…) là thứ AI cần để tự sửa và gọi lại.

    /** Ngành gợi ý cho một tên sản phẩm — v2.product.category_recommend. */
    async categoryRecommend(itemName: string): Promise<number[]> {
        const url = `${this.apiUrl('/api/v2/product/category_recommend')}&item_name=${encodeURIComponent(itemName.slice(0, 120))}`
        const data = await this.httpGet(url)
        if (data.error) throw new Error(`Shopee category_recommend: ${data.error} - ${data.message}`)
        return (data.response?.category_id || []).map(Number).filter((n: number) => n > 0)
    }

    /** Cây ngành của gian (cache 12 giờ theo shop — cây ngành gần như không đổi, mà mỗi lần ~2.000 dòng). */
    async getCategories(language = 'vi'): Promise<{ id: number; chaId: number; ten: string; coCon: boolean }[]> {
        const khoa = `${this.credentials.shopId}:${language}`
        const hit = categoryCache.get(khoa)
        if (hit && Date.now() - hit.at < CATEGORY_CACHE_MS) return hit.ds
        const data = await this.httpGet(`${this.apiUrl('/api/v2/product/get_category')}&language=${encodeURIComponent(language)}`)
        if (data.error) throw new Error(`Shopee get_category: ${data.error} - ${data.message}`)
        const ds = (data.response?.category_list || []).map((c: any) => ({
            id: Number(c.category_id),
            chaId: Number(c.parent_category_id) || 0,
            ten: String(c.display_category_name || c.original_category_name || ''),
            coCon: !!c.has_children,
        }))
        categoryCache.set(khoa, { ds, at: Date.now() })
        return ds
    }

    /**
     * Thuộc tính của một ngành — v2.product.get_attribute_tree (bản mới), hỏng thì
     * v2.product.get_attributes (bản cũ, Shopee đã báo ngừng). Chuẩn hoá về một dạng
     * để AI đọc: bắt buộc hay không, kiểu nhập, danh sách giá trị có sẵn.
     */
    async getCategoryAttributes(categoryId: number, language = 'vi'): Promise<ThuocTinhNganh[]> {
        const kieuNhap = (n: any): string => ({ 1: 'chon_mot', 2: 'chon_mot_hoac_go', 3: 'go_tu_do', 4: 'chon_nhieu', 5: 'chon_nhieu_hoac_go' } as Record<number, string>)[Number(n)] || String(n ?? '')
        let loiMoi = ''
        try {
            const data = await this.httpGet(`${this.apiUrl('/api/v2/product/get_attribute_tree')}&category_id_list=${categoryId}&language=${encodeURIComponent(language)}`)
            if (data.error) throw new Error(`${data.error} - ${data.message}`)
            const nhom = (data.response?.list || []).find((x: any) => Number(x.category_id) === Number(categoryId)) || data.response?.list?.[0]
            const cay: any[] = nhom?.attribute_tree || []
            const tenDa = (x: any) => String(x?.multi_lang?.find((m: any) => m?.language === language)?.value || x?.name || x?.display_attribute_name || x?.original_attribute_name || '')
            return cay.map((a: any) => ({
                attributeId: Number(a.attribute_id),
                ten: tenDa(a),
                batBuoc: !!(a.mandatory ?? a.is_mandatory),
                kieuNhap: kieuNhap(a.attribute_info?.input_type ?? a.input_type),
                donVi: (a.attribute_info?.attribute_unit_list || a.attribute_unit || []) as string[],
                toiDaGiaTri: Number(a.attribute_info?.max_value_count) || undefined,
                giaTri: (a.attribute_value_list || []).slice(0, 60).map((v: any) => ({
                    valueId: Number(v.value_id),
                    ten: tenDa(v) || String(v.display_value_name || v.original_value_name || ''),
                    donVi: v.value_unit || undefined,
                })),
                soGiaTri: (a.attribute_value_list || []).length,
            }))
        } catch (e: any) {
            loiMoi = String(e?.message || e)
        }
        const data = await this.httpGet(`${this.apiUrl('/api/v2/product/get_attributes')}&category_id=${categoryId}&language=${encodeURIComponent(language)}`)
        if (data.error) throw new Error(`Shopee get_attribute_tree: ${loiMoi} | get_attributes: ${data.error} - ${data.message}`)
        return (data.response?.attribute_list || []).map((a: any) => ({
            attributeId: Number(a.attribute_id),
            ten: String(a.display_attribute_name || a.original_attribute_name || ''),
            batBuoc: !!a.is_mandatory,
            kieuNhap: String(a.input_type || ''),
            donVi: a.attribute_unit ? [].concat(a.attribute_unit) : [],
            giaTri: (a.attribute_value_list || []).slice(0, 60).map((v: any) => ({
                valueId: Number(v.value_id),
                ten: String(v.display_value_name || v.original_value_name || ''),
                donVi: v.value_unit || undefined,
            })),
            soGiaTri: (a.attribute_value_list || []).length,
        }))
    }

    /** Thương hiệu được phép của ngành + ngành có BẮT BUỘC thương hiệu không. Lọc theo tên nếu có. */
    async getBrandList(categoryId: number, timTen?: string): Promise<{ batBuoc: boolean; thuongHieu: { brandId: number; ten: string }[]; conNua: boolean }> {
        const ra: { brandId: number; ten: string }[] = []
        let offset = 0, batBuoc = false, conNua = false
        const can = String(timTen || '').trim().toLowerCase()
        for (let trang = 0; trang < 10; trang++) {
            const url = `${this.apiUrl('/api/v2/product/get_brand_list')}&category_id=${categoryId}&status=1&offset=${offset}&page_size=100&language=vi`
            const data = await this.httpGet(url)
            if (data.error) throw new Error(`Shopee get_brand_list: ${data.error} - ${data.message}`)
            const r = data.response || {}
            batBuoc = !!r.is_mandatory
            for (const b of (r.brand_list || [])) {
                const ten = String(b.display_brand_name || b.original_brand_name || '')
                if (!can || ten.toLowerCase().includes(can)) ra.push({ brandId: Number(b.brand_id), ten })
            }
            conNua = !!r.has_next_page
            if (!conNua || (!can && ra.length >= 100)) break
            offset = Number(r.next_offset) || offset + 100
        }
        return { batBuoc, thuongHieu: ra.slice(0, 100), conNua }
    }

    /** Kênh vận chuyển của gian (nguyên dòng get_channel_list). */
    async getLogisticsChannels(): Promise<any[]> {
        const data = await this.httpGet(this.apiUrl('/api/v2/logistics/get_channel_list'))
        if (data.error) throw new Error(`Shopee get_channel_list: ${data.error} - ${data.message}`)
        return data.response?.logistics_channel_list || []
    }

    /** Giới hạn đăng của gian/ngành (giá min/max, độ dài tên, mô tả, số ảnh…) — nguyên response. */
    async getItemLimit(categoryId?: number): Promise<any> {
        const url = `${this.apiUrl('/api/v2/product/get_item_limit')}${categoryId ? `&category_id=${categoryId}` : ''}`
        const data = await this.httpGet(url)
        if (data.error) throw new Error(`Shopee get_item_limit: ${data.error} - ${data.message}`)
        return data.response || {}
    }

    /**
     * Nạp MỘT ảnh lên kho ảnh Shopee — v2.media_space.upload_image (multipart, trường
     * `image`, ≤10MB, jpg/png). Đi chung guiFileMultipart: qua Tino thì khai
     * file_field='image' (file trung chuyển nhận file_field từ 11/09/2026, mime
     * trong danh sách trắng image/jpeg, image/png). Trả image_id dùng cho add_item.
     */
    async uploadImage(anh: Uint8Array, kieu: 'image/jpeg' | 'image/png'): Promise<{ imageId: string; url?: string }> {
        if (anh.length > 10 * 1024 * 1024) throw new Error(`Ảnh nặng ${(anh.length / 1048576).toFixed(1)}MB — Shopee chặn trên 10MB`)
        const data = await this.guiFileMultipart(
            this.urlCong('/api/v2/media_space/upload_image'),
            {},
            anh,
            { tenTruong: 'image', tenFile: kieu === 'image/png' ? 'anh.png' : 'anh.jpg', kieu },
        )
        if (data?.error) throw new Error(`Shopee upload_image: ${data.error} - ${data.message}`)
        const info = data?.response?.image_info || data?.response?.image_info_list?.[0]?.image_info
        const imageId = info?.image_id
        if (!imageId) throw new Error(`Shopee upload_image trả về không có image_id: ${JSON.stringify(data).slice(0, 300)}`)
        return { imageId: String(imageId), url: info?.image_url_list?.[0]?.image_url }
    }

    /** Tạo sản phẩm — v2.product.add_item. Trả item_id + cảnh báo (nếu Shopee có kèm). */
    async addItem(body: Record<string, any>): Promise<{ itemId: string; canhBao?: string; raw: any }> {
        const data = await this.parseResponse(await this.shopeeFetch(this.apiUrl('/api/v2/product/add_item'), 'POST', body, 1))
        if (data.error) throw new Error(`Shopee add_item: ${data.error} - ${data.message}`)
        const itemId = data.response?.item_id
        if (!itemId) throw new Error(`Shopee add_item không trả item_id: ${JSON.stringify(data).slice(0, 300)}`)
        return { itemId: String(itemId), canhBao: data.warning || data.response?.warning || undefined, raw: data.response }
    }

    /** Ẩn (unlist=true) / hiện lại (false) một sản phẩm — v2.product.unlist_item. */
    async unlistItem(itemId: string | number, unlist: boolean): Promise<void> {
        const data = await this.httpPost(this.apiUrl('/api/v2/product/unlist_item'), {
            item_list: [{ item_id: Number(itemId), unlist }],
        })
        if (data.error) throw new Error(`Shopee unlist_item: ${data.error} - ${data.message}`)
        const fail = data.response?.failure_list?.[0]
        if (fail) throw new Error(`Shopee unlist_item ${itemId}: ${fail.failed_reason || JSON.stringify(fail)}`)
    }

    // ─── Chương trình giảm giá của shop (v2.discount.*) — trang Khuyến mãi của Shopee Pilot ──
    // Viết theo tài liệu Shopee v2, CHƯA đo trên gian thật (31/10/2026).

    /** Tạo chương trình rỗng — MỘT lần gửi (đứt mạng mà thử lại là tạo trùng chương trình). */
    async addDiscount(ten: string, batDau: number, ketThuc: number): Promise<number> {
        const data = await this.parseResponse(await this.shopeeFetch(this.apiUrl('/api/v2/discount/add_discount'), 'POST', {
            discount_name: ten.slice(0, 100), start_time: Math.floor(batDau), end_time: Math.floor(ketThuc),
        }, 1))
        if (data.error) throw new Error(`Shopee add_discount: ${data.error} - ${data.message}`)
        const id = Number(data.response?.discount_id)
        if (!id) throw new Error(`Shopee add_discount không trả discount_id: ${JSON.stringify(data).slice(0, 300)}`)
        return id
    }

    /**
     * Thêm mã vào chương trình. Mã không phân loại: item_promotion_price. Trả danh sách Shopee từ chối.
     * MỘT lần gửi (SP-04, 09/11/2026): trước đây đi httpPost = tự gửi lại tới 3 lần — Shopee đã nhận mà đứt mạng lúc trả về thì lần
     * gửi lại thấy mã "đã có trong chương trình", bị coi là từ chối, rồi Pilot xoá luôn chương trình vừa thêm hàng.
     * Lỗi KHÔNG RÕ Shopee đã nhận chưa (mạng / quá hạn / HTTP 5xx / phản hồi không phải JSON / lỗi phía máy chủ Shopee) ⇒ ném lỗi
     * mang `khongRo: true` — bên gọi đọc lại chương trình (getDiscount) để đối soát. Chỉ lỗi Shopee trả rõ mới ném
     * "Shopee add_discount_item: …" (= bị từ chối, chưa áp gì).
     */
    async addDiscountItems(discountId: number, items: { item_id: number; purchase_limit: number; item_promotion_price?: number; model_list?: { model_id: number; model_promotion_price: number }[] }[]): Promise<{ loi: { itemId: number; lyDo: string }[] }> {
        const khongRo = (lyDo: string) => Object.assign(new Error(`KHÔNG RÕ Shopee đã nhận add_discount_item chưa: ${lyDo.slice(0, 300)}`), { khongRo: true })
        const url = this.apiUrl('/api/v2/discount/add_discount_item')
        let res: Response
        try { res = await this.shopeeFetch(url, 'POST', { discount_id: discountId, item_list: items }, 1) } catch (e: any) { throw khongRo(String(e?.message || e)) }
        let data: any
        try { data = await this.parseResponse(res) } catch (e: any) { throw khongRo(String(e?.message || e)) }
        if (res.status >= 500) throw khongRo(`HTTP ${res.status}${data?.error ? ` ${data.error} - ${data.message}` : ''}`)
        if (data.error) {
            // lỗi nội bộ / quá tải phía Shopee không nói được lệnh đã áp hay chưa
            if (/inner|server|system|busy|timeout|time_out/i.test(String(data.error))) throw khongRo(`${data.error} - ${data.message}`)
            throw new Error(`Shopee add_discount_item: ${data.error} - ${data.message}`)
        }
        const loi = (data.response?.error_list || []).map((x: any) => ({ itemId: Number(x.item_id), lyDo: String(x.fail_message || x.fail_error || 'bị từ chối') }))
        return { loi }
    }

    /**
     * MỘT chương trình + các mã đã có trong đó — v2.discount.get_discount, lật trang tới hết (CHỈ ĐỌC). Đối soát sau lần
     * add_discount_item không rõ kết quả (SP-04, 09/11/2026). Viết theo tài liệu Shopee v2, CHƯA đo trên gian thật.
     */
    async getDiscount(discountId: number): Promise<{ trangThai: string; items: { itemId: number; modelIds: number[] }[] }> {
        const items: { itemId: number; modelIds: number[] }[] = []
        let trangThai = ''
        for (let trang = 1; trang <= 50; trang++) {
            const data = await this.httpGet(`${this.apiUrl('/api/v2/discount/get_discount')}&discount_id=${discountId}&page_no=${trang}&page_size=100`)
            if (data.error) throw new Error(`Shopee get_discount: ${data.error} - ${data.message}`)
            const r = data.response || {}
            if (r.status) trangThai = String(r.status)
            for (const it of r.item_list || []) {
                items.push({ itemId: Number(it.item_id), modelIds: (it.model_list || []).map((m: any) => Number(m.model_id)).filter((n: number) => n > 0) })
            }
            if (!r.more) return { trangThai, items }
        }
        throw new Error('Shopee get_discount: quá 50 trang — chưa đọc hết danh sách mã của chương trình')
    }

    /** Chương trình giảm giá của shop theo trạng thái (upcoming | ongoing | expired | all) — CHỈ ĐỌC, dùng cho nút kiểm tra API. */
    async getDiscountList(trangThai: 'upcoming' | 'ongoing' | 'expired' | 'all' = 'ongoing', soDong = 10): Promise<any[]> {
        const url = `${this.apiUrl('/api/v2/discount/get_discount_list')}&discount_status=${trangThai}&page_no=1&page_size=${soDong}`
        const data = await this.httpGet(url)
        if (data.error) throw new Error(`Shopee get_discount_list: ${data.error} - ${data.message}`)
        return data.response?.discount_list || []
    }

    /** Xoá chương trình CHƯA bắt đầu (dọn chương trình rỗng khi mọi mã đều bị từ chối). */
    async deleteDiscount(discountId: number): Promise<void> {
        const data = await this.httpPost(this.apiUrl('/api/v2/discount/delete_discount'), { discount_id: discountId })
        if (data.error) throw new Error(`Shopee delete_discount: ${data.error} - ${data.message}`)
    }
}

export interface ThuocTinhNganh {
    attributeId: number
    ten: string
    batBuoc: boolean
    kieuNhap: string
    donVi: string[]
    toiDaGiaTri?: number
    giaTri: { valueId: number; ten: string; donVi?: string }[]
    soGiaTri: number
}

const CATEGORY_CACHE_MS = 12 * 3600 * 1000
const categoryCache = new Map<string, { ds: { id: number; chaId: number; ten: string; coCon: boolean }[]; at: number }>()
