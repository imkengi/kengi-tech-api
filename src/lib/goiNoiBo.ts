import crypto from 'crypto'
import type { AuthPayload } from '../middleware/auth'
import { ToolError, type ToolCtx } from './mcpTypes'

/* ═══ GỌI NỘI BỘ — AI bán hàng (MCP /api/mcp/ban-hang) đi qua ĐÚNG các đường web đang chạy (28/12/2026) ═════════════════
 *
 * Xác nhận đơn, huỷ đơn, in phiếu, khiếu nại… đã có sẵn ở routes/onlineOrders.ts với mọi rào chắn học được qua từng sự cố.
 * Viết lại thân các route đó thành tool là có HAI bản, sửa một bản quên bản kia. Nên tool gọi thẳng HTTP tới chính máy chủ
 * này (127.0.0.1), qua đủ authMiddleware → requirePermission → handler → nhật ký hoạt động như trình duyệt gọi.
 *
 * Danh tính đi bằng VÉ trong bộ nhớ, không bằng JWT hay khoá API:
 *   - 32 byte ngẫu nhiên, dùng MỘT lần, sống 30 giây, gắn chặt với đúng phương thức + đúng đường đã xin;
 *   - chỉ nhận từ địa chỉ loopback — request ngoài vào Cloud Run không bao giờ có địa chỉ đó;
 *   - không ghi ra log, không rời tiến trình ⇒ lộ log cũng không có gì để dùng lại;
 *   - chỉ phát cho những đường trong DUOC_GOI ⇒ tool có lỗi ghép mã vào đường cũng không với tới việc khác (đúc khoá API,
 *     duyệt trả hàng cộng kho, gửi tin cho khách…). Thêm tool cần đường mới thì thêm ở đó.
 * Vé mang NGUYÊN người dùng của request MCP gốc (vai trò, chi nhánh): khoá API không được thêm quyền nào qua đường này.
 */

export const TIEU_DE_VE = 'x-kengi-ve-noi-bo'
const HAN_VE_MS = 30_000
const TRAN_VE = 5_000

export interface PhienNoiBo {
    user: AuthPayload
    storePrisma: any
    /** IP thật của người gọi MCP — chuyển tiếp để nhật ký hoạt động không ghi 127.0.0.1 */
    ip?: string | null
}
interface Ve extends PhienNoiBo { method: string; duong: string; het: number }

const kho = new Map<string, Ve>()
/** Request đã đổi vé thành công — vài router gọi authMiddleware hai lần (router.use + từng route), vé thì chỉ dùng được một lần */
const daNhan = new WeakSet<object>()

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

const DUOC_GOI: Record<string, string[]> = {
    GET: [
        '/online-orders', '/online-orders/packing-list', '/online-orders/returns/list', '/online-orders/returns/*/bang-chung',
        '/online-orders/chat/cho-duyet', '/online-orders/chat/(shopee|tiktok)/conversations', '/online-orders/chat/(shopee|tiktok)/messages/*',
        '/flash-sales/(plans|slots|tu-dong)', '/drive-videos/videos', '/thong-tin-san-pham', '/thong-tin-san-pham/*',
    ],
    POST: [
        '/online-orders/shipping-label-batch', '/online-orders/*/handle-cancellation', '/online-orders/channels/*/(sync|sync-fees|sync-returns|push-stock)',
        '/online-orders/returns/*/(bang-chung|anh-khieu-nai|khieu-nai)', '/online-orders/chat/shopee/goi-y', '/online-orders/chat/cho-duyet/*/bo',
        '/flash-sales/(kiem-gia|plans)', '/thong-tin-san-pham/*/dac-diem/ai',
    ],
    PUT: ['/online-orders/*/status', '/thong-tin-san-pham/*/mo-ta', '/thong-tin-san-pham/*/anh/*/dai-dien'],
    DELETE: ['/flash-sales/plans/*'],
}
const MAU_DUOC_GOI = Object.fromEntries(Object.entries(DUOC_GOI).map(([k, v]) => [k, v.map(d => new RegExp(`^/api${d.replace(/\*/g, '[^/]+')}$`))]))

/** AI bán hàng có được gọi lại đường này không. `..` hay mã hoá lắt léo làm đường đổi sau khi chuẩn hoá ⇒ không. */
export function duocGoiNoiBo(method: string, duong: string): boolean {
    const duongTran = duong.split('?')[0]!
    if (new URL(duong, 'http://x').pathname !== duongTran || /%2f|%5c/i.test(duongTran)) return false
    return (MAU_DUOC_GOI[method.toUpperCase()] || []).some(m => m.test(duongTran))
}

export function phatVe(p: PhienNoiBo, method: string, duong: string, bayGio = Date.now()): string {
    if (!duocGoiNoiBo(method, duong)) {
        console.warn(`[goiNoiBo] từ chối ${method} ${duong.slice(0, 120)}`)
        throw new ToolError('Mã truyền vào không hợp lệ (có ký tự lạ) — kiểm lại mã')
    }
    if (kho.size >= TRAN_VE) for (const [k, v] of kho) if (v.het <= bayGio) kho.delete(k)
    if (kho.size >= TRAN_VE) throw new ToolError('Máy chủ đang xử lý quá nhiều việc cùng lúc — thử lại sau ít phút')
    const ma = crypto.randomBytes(32).toString('hex')
    kho.set(ma, { ...p, method: method.toUpperCase(), duong, het: bayGio + HAN_VE_MS })
    return ma
}

/** Đổi vé lấy phiên. Vé bị xoá NGAY khi được đưa ra, kể cả khi sai đường / quá hạn ⇒ không thử lại được. */
export function nhanVe(ma: unknown, method: string, duong: string, diaChi: string | undefined, bayGio = Date.now()): PhienNoiBo | null {
    if (typeof ma !== 'string') return null
    const v = kho.get(ma)
    if (!v) return null
    kho.delete(ma)
    if (!LOOPBACK.has(String(diaChi || ''))) return null
    if (v.het <= bayGio || v.method !== String(method).toUpperCase() || v.duong !== duong) return null
    return { user: v.user, storePrisma: v.storePrisma, ip: v.ip }
}

export const danhDauDaNhanVe = (req: object) => { daNhan.add(req) }
export const daNhanVe = (req: object) => daNhan.has(req)

/** CHỈ bộ kiểm: đếm vé còn nằm trong bộ nhớ */
export const _soVe = () => kho.size

// ─── Gọi ────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface TuyChonGoi {
    query?: Record<string, string | number | boolean | null | undefined>
    body?: unknown
    /** 'tep' = trả nguyên byte (PDF phiếu giao…); mặc định đọc JSON */
    dang?: 'json' | 'tep'
    hanMs?: number
    /** Tên ghi vào "người làm" của đường đó thay tên mặc định (Pilot tách AI theo tiền tố 'ai:') */
    nguoi?: string
}
/** Trần chờ của MỘT lượt gọi công cụ. Ứng dụng Claude (web, máy tính) tự bỏ lượt gọi sau 240 giây (tài liệu đọc 29/12/2026): để công cụ
 *  trả lời trước mốc đó, AI mới biết "có thể đã làm rồi, đọc lại" thay vì chỉ thấy đứt. */
export const HAN_CONG_CU_MS = 225_000
export interface KetQuaGoi { status: number; ok: boolean; body: any; tep?: Buffer; header: (ten: string) => string | null }

/** Tên người làm ghi vào nhật ký khi AI làm việc: nhìn vào là biết AI làm, không lẫn với chủ khoá */
export const tenAiLam = (ctx: ToolCtx) => `AI bán hàng — ${String(ctx.nguon || 'MCP').slice(0, 80)}`

export function duongVoiQuery(duong: string, query?: TuyChonGoi['query']): string {
    const q = new URLSearchParams()
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== '') q.set(k, String(v))
    const s = q.toString()
    return s ? `${duong}?${s}` : duong
}

export async function goiNoiBo(ctx: ToolCtx, method: 'GET' | 'POST' | 'PUT' | 'DELETE', duong: string, o: TuyChonGoi = {}): Promise<KetQuaGoi> {
    const phien = ctx.phien
    if (!phien) throw new ToolError('Công cụ này chỉ chạy qua cửa MCP bán hàng (/api/mcp/ban-hang)')
    if (!duong.startsWith('/api/')) throw new Error('goiNoiBo: đường phải bắt đầu bằng /api/')
    const url = duongVoiQuery(duong, o.query)
    const ve = phatVe({ ...phien, user: { ...phien.user, email: o.nguoi || tenAiLam(ctx) } }, method, url)
    const headers: Record<string, string> = { [TIEU_DE_VE]: ve, 'user-agent': 'Kengi-MCP-ban-hang' }
    if (phien.ip) headers['x-forwarded-for'] = phien.ip
    const coThan = method !== 'GET' && o.body !== undefined
    if (coThan) headers['content-type'] = 'application/json'
    const hanMs = o.hanMs ?? 120_000
    let r: Response
    try {
        r = await fetch(`http://127.0.0.1:${process.env.PORT || 3001}${url}`, {
            method, headers, body: coThan ? JSON.stringify(o.body) : undefined, signal: AbortSignal.timeout(hanMs), redirect: 'manual',
        })
    } catch (e: any) {
        kho.delete(ve)
        // Quá hạn CHƯA CHẮC là chưa làm: route phía kia vẫn có thể chạy nốt ⇒ nói đúng như vậy, đừng để AI gọi lại ngay
        if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
            throw new ToolError(`Máy chủ chưa trả lời sau ${Math.round(hanMs / 1000)} giây${method === 'GET' ? '' : ' — việc CÓ THỂ đã được làm, hãy đọc lại trạng thái trước khi gọi lần nữa'}`)
        }
        throw new ToolError(`Không gọi được máy chủ nội bộ: ${String(e?.cause?.code || e?.message || e).slice(0, 120)}`)
    }
    const header = (ten: string) => r.headers.get(ten)
    const laJson = /json/i.test(header('content-type') || '')
    if (o.dang === 'tep' && r.ok && !laJson) {
        return { status: r.status, ok: true, body: null, tep: Buffer.from(await r.arrayBuffer()), header }
    }
    const chu = await r.text()
    let body: any = null
    try { body = chu ? JSON.parse(chu) : null } catch { body = { error: `Máy chủ trả ${r.status} không đọc được` } }
    // Vài route trả 200 kèm success:false ⇒ vẫn là hỏng
    return { status: r.status, ok: r.ok && body?.success !== false, body, header }
}

/** Câu lỗi của route, gọn cho AI đọc */
export function cauLoi(kq: Pick<KetQuaGoi, 'status' | 'body'>): string {
    const e = kq.body?.error ?? kq.body?.message
    const chu = typeof e === 'string' ? e : e ? JSON.stringify(e) : ''
    if (!chu || /^internal server error$/i.test(chu)) return `Máy chủ báo lỗi ${kq.status} — chưa rõ nguyên nhân, đọc lại trạng thái trước khi thử lần nữa`
    return chu.slice(0, 1500)
}

/** Gọi và lấy phần dữ liệu; hỏng ⇒ ToolError mang nguyên câu của route */
export async function goiLay(ctx: ToolCtx, method: 'GET' | 'POST' | 'PUT' | 'DELETE', duong: string, o: TuyChonGoi = {}): Promise<any> {
    const kq = await goiNoiBo(ctx, method, duong, o)
    if (!kq.ok) throw new ToolError(cauLoi(kq))
    return kq.body && typeof kq.body === 'object' && 'data' in kq.body ? kq.body.data : kq.body
}
