/**
 * MISA BÁO KẾT QUẢ VỀ KENGI — PHẦN NHẬN (18/12/2026)
 *
 * `save` của MISA chỉ XẾP HÀNG: trả Success = true rồi mới xử lý. Phiếu được hay hỏng thì MISA gọi ngược về địa chỉ mình khai ở
 * developer.misa.vn › Quản lý ứng dụng › AMIS Kế toán DN › "Cấu hình Webhook". Chưa khai thì phiếu hỏng cũng không ai báo: sổ
 * MisaPushItem đứng mãi ở "đã gửi". Địa chỉ để khai: URL_NHAN_KET_QUA. Khai MỘT địa chỉ cho cả ứng dụng (mọi data_type vào chung).
 *
 * Đặc tả (tài liệu AMIS Kế toán DN, mục Callback):
 *   vào  { success, app_id, error_code, error_message, signature, data_type, org_company_code, data: "<chuỗi JSON>" }
 *        signature = HMAC-SHA256(khoá = ClientID, nội dung = đúng chuỗi `data`), hex chữ thường — thử khớp với ví dụ trong tài liệu
 *   ra   { Success, ErrorCode?, ErrorMessage }
 *
 * Nhận ra cửa hàng bằng KHOÁ ký khớp chữ ký, không tin `app_id` trong thân: ai cũng tự điền app_id rồi tự ký theo nó được.
 * ⛔ Không in `app_id` / `org_company_code` ra log — coi như bí mật.
 * Kết quả đi qua hộp thư (services/hopThuWebhook.ts): ghi xong mới trả lời, xử lý hỏng thì tự làm lại.
 */
import crypto from 'crypto'
import registryPrisma, { getStorePrisma } from './prisma'
import { moTaLoi } from './gomLoi'
import { ghiKetQua, KET_QUA_MISA } from '../services/misaPush'
import { nhanPush, xongPush, boPush, hoanPush, type TinPush, type KetQuaPush } from '../services/hopThuWebhook'

/** Địa chỉ khai ở ô Webhook của MISA — đi THẲNG api.kengi.vn (kengi.vn là máy chủ tĩnh, không nhận POST) */
export const URL_NHAN_KET_QUA = 'https://api.kengi.vn/api/webhooks/misa'

const DA_NHAN = { Success: true, ErrorMessage: '' }
const SAI_CHU_KY = { Success: false, ErrorCode: 'InvalidParam', ErrorMessage: 'Signature invalid' }
const KHONG_PHAI_JSON = { Success: false, ErrorCode: 'InvalidParam', ErrorMessage: 'Body is not valid JSON' }
const CHUA_NHAN_DUOC = { Success: false, ErrorCode: 'Exception', ErrorMessage: 'Kengi is temporarily unavailable, please retry' }

/** Phần client registry dùng ở đây — ca kiểm thay bằng bản giả */
export interface DbUngDung {
    $queryRawUnsafe<T = any>(sql: string, ...values: any[]): Promise<T>
    store: { findMany(a: any): Promise<Array<{ schema: string; code?: string | null }>> }
}
interface UngDung { schema: string; code: string; khoa: string[] }

/** Nội dung được ký. MISA ký chuỗi rỗng khi không có dữ liệu (mã mẫu trong tài liệu) */
const chuoiData = (data: any): string => (data == null ? '' : typeof data === 'string' ? data : JSON.stringify(data))

export function chuKyKhop(data: string, khoa: string, chuKy: string): boolean {
    const mongDoi = crypto.createHmac('sha256', khoa).update(data, 'utf8').digest()
    const nhan = Buffer.from(String(chuKy || '').trim(), 'hex')
    return nhan.length === mongDoi.length && crypto.timingSafeEqual(nhan, mongDoi)
}

// ─── Ứng dụng MISA đang khai ở từng cửa hàng ─────────────────────────────────

const TEN_SCHEMA_HOP_LE = /^[a-z0-9_]+$/i

/** Một truy vấn UNION ALL qua client registry (không mở client từng cửa hàng — lib/timKenhWebhook). NÉM khi đọc hỏng. */
async function docUngDung(db: DbUngDung): Promise<UngDung[]> {
    const coBang: Array<{ s: string }> = await db.$queryRawUnsafe(
        `SELECT n.nspname AS s
           FROM pg_catalog.pg_class t
           JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
          WHERE t.relname = 'MisaConfig' AND t.relkind IN ('r', 'p')`)
    const schemas = new Set((coBang || []).map(r => String(r.s)))
    const stores = (await db.store.findMany({ where: { status: 'active' }, select: { code: true, schema: true } }))
        .filter(st => schemas.has(String(st.schema)) && TEN_SCHEMA_HOP_LE.test(String(st.schema)))
    if (!stores.length) return []
    // to_jsonb: cửa hàng chưa có cột clientId thì ra null thay vì làm hỏng cả câu
    const dong: Array<{ thu_tu: number | bigint; appId: string | null; clientId: string | null }> = await db.$queryRawUnsafe(
        stores.map((st, i) =>
            `(SELECT ${i} AS thu_tu, to_jsonb(c)->>'appId' AS "appId", to_jsonb(c)->>'clientId' AS "clientId" FROM "${st.schema}"."MisaConfig" c)`,
        ).join('\nUNION ALL\n'))
    return (dong || []).map(r => {
        const st = stores[Number(r.thu_tu)]
        const khoa = [r.clientId, r.appId].map(k => String(k || '').trim()).filter(Boolean)
        return { schema: st.schema, code: String(st.code || st.schema), khoa }
    }).filter(u => u.khoa.length)
}

const NHO_MS = 5 * 60_000
/** Địa chỉ này ai cũng gọi được ⇒ chữ ký sai không được kéo CSDL ra đọc lại liên tục; vừa đổi Client ID thì chờ tối đa bấy nhiêu */
const DOC_LAI_SAU_MS = 30_000
let nho: { luc: number; ds: UngDung[] } | null = null

/** Các cửa hàng có khoá ứng dụng ký ra đúng chữ ký này; [] = không ai. NÉM khi không đọc được (không đọc được ≠ chữ ký sai). */
export async function timNoiNhan(data: string, chuKy: string, db: DbUngDung = registryPrisma as any, bayGio = Date.now()): Promise<UngDung[]> {
    const loc = (ds: UngDung[]) => ds.filter(u => u.khoa.some(k => chuKyKhop(data, k, chuKy)))
    if (nho && bayGio - nho.luc < NHO_MS) {
        const co = loc(nho.ds)
        if (co.length || bayGio - nho.luc < DOC_LAI_SAU_MS) return co
    }
    nho = { ds: await docUngDung(db), luc: bayGio }
    return loc(nho.ds)
}

/** CHỈ cho ca kiểm */
export const _quenUngDung = () => { nho = null }

// ─── Xử lý một lần báo ───────────────────────────────────────────────────────

export interface PhuThuocCallback { db: DbUngDung; moCuaHang: (schema: string) => any; nhan: typeof nhanPush }
const THAT: PhuThuocCallback = { db: registryPrisma as any, moCuaHang: getStorePrisma as any, nhan: nhanPush }

/** MISA có thể báo về TRƯỚC khi Kengi kịp ghi sổ phiếu vừa gửi ⇒ phiếu lạ thì xem lại trong bấy nhiêu rồi mới kết luận */
const CHO_GHI_SO_MS = 2 * 60_000

const TEN_LOAI: Record<number, string> = { [KET_QUA_MISA.cat]: 'gửi phiếu', [KET_QUA_MISA.xoa]: 'xoá đề nghị', [KET_QUA_MISA.danhMuc]: 'tạo danh mục' }

/** Bộ xử lý của hộp thư: ghi kết quả vào sổ MisaPushItem. Chạy lại bao nhiêu lần cũng ra một kết quả. */
export async function xuLyCallbackMisa(tin: TinPush, pt: PhuThuocCallback = THAT): Promise<KetQuaPush> {
    const b = tin.body || {}
    const data = chuoiData(b.data)
    const noiNhan = await timNoiNhan(data, tin.signature, pt.db)
    if (!noiNhan.length) return boPush('chữ ký không khớp ứng dụng MISA nào đang khai trong Kengi')

    const loai = Number(b.data_type)
    const tenLoai = TEN_LOAI[loai]
    if (!tenLoai) return xongPush(`loại kết quả ${b.data_type} — Kengi không dùng`)
    let doc: any
    try { doc = JSON.parse(data || '[]') } catch { return boPush(`data không phải JSON (${data.length} ký tự)`) }
    const dong: any[] = (Array.isArray(doc) ? doc : [doc]).filter(x => x && typeof x === 'object')

    const la = new Set(dong.map((_, i) => i))
    let duoc = 0, laDuoc = 0
    const hong: string[] = []
    for (const u of noiNhan) {
        const kq = await ghiKetQua(pt.moCuaHang(u.schema), dong, loai)
        kq.dong.forEach((d, i) => {
            if (!d.khop) return
            la.delete(i)
            if (d.thanhCong) duoc++
            else hong.push(`${u.code} ${d.khop}: ${d.loi}`)
        })
    }
    for (const i of la) {
        const r = dong[i]
        if (r.success === false) hong.push(`phiếu lạ ${String(r.org_refid || r.org_order_refid || '?').slice(0, 8)}: ${r.error_code || ''} ${r.error_message || ''}`.trim())
        else if (r.success === true) laDuoc++
    }
    // Cả lần gửi hỏng (vd "chưa kết nối dữ liệu kế toán") thì lỗi nằm ở ngoài, không có dòng nào
    if (b.success === false && (b.error_code || b.error_message)) hong.unshift(`cả lần gửi: ${b.error_code || ''} ${b.error_message || ''}`.trim())

    if (la.size && Date.now() - tin.nhanLuc.getTime() < CHO_GHI_SO_MS) {
        return hoanPush(`${la.size}/${dong.length} phiếu chưa thấy trong sổ đã đẩy — xem lại sau`, 30)
    }
    const tomTat = `${tenLoai}: ${dong.length} dòng, ${duoc} được, ${hong.length} lỗi${la.size ? `, ${la.size} không có trong sổ${laDuoc ? ` (${laDuoc} MISA báo được)` : ''}` : ''}`
    console[hong.length ? 'warn' : 'log'](`[MISA báo kết quả] ${tomTat}`)
    for (const h of hong.slice(0, 20)) console.warn(`[MISA báo kết quả]   ${h.slice(0, 400)}`)
    return xongPush([tomTat, ...hong].join(' | ').slice(0, 2000))
}

/** Cửa nhận của POST /api/webhooks/misa — tách khỏi router để ca kiểm gọi thẳng. */
export async function nhanCallbackMisa(
    vao: { body: any; rawBody?: Buffer; kieu?: string },
    traLoi: (ma: number, than: object) => void,
    pt: PhuThuocCallback = THAT,
): Promise<void> {
    let body = vao.body
    if (typeof body === 'string') {
        const dai = body.length
        try { body = JSON.parse(body.trim() || '{}') } catch {
            console.warn(`[MISA báo kết quả] ❌ thân không phải JSON (${vao.kieu || 'không rõ kiểu'}, ${dai} ký tự) — từ chối`)
            traLoi(200, KHONG_PHAI_JSON)
            return
        }
    }
    if (!body || typeof body !== 'object') body = {}
    const chuKy = String(body.signature || '').trim()
    if (!chuKy) {
        // Bấm "Gửi đăng ký" MISA có thể gọi thử với thân trống: trả lời là còn sống, không ghi gì. Tên trường do người gọi đặt ⇒ cắt ngắn, một dòng
        const truong = Object.keys(body).slice(0, 12).join(', ').replace(/\s+/g, ' ').slice(0, 200)
        console.log(`[MISA báo kết quả] gọi không có chữ ký (${vao.kieu || 'không rõ kiểu'}, ${truong ? `có ${truong}` : 'thân trống'}) — chỉ trả lời, không xử lý`)
        traLoi(200, DA_NHAN)
        return
    }
    try {
        if (!(await timNoiNhan(chuoiData(body.data), chuKy, pt.db)).length) {
            console.warn(`[MISA báo kết quả] ❌ chữ ký không khớp ứng dụng nào — từ chối (loại ${String(body.data_type).slice(0, 12)}, data ${chuoiData(body.data).length} ký tự)`)
            traLoi(200, SAI_CHU_KY)
            return
        }
    } catch (e) {
        console.error(`[MISA báo kết quả] không đọc được cấu hình để kiểm chữ ký — trả 503 cho MISA gọi lại: ${moTaLoi(e)}`)
        traLoi(503, CHUA_NHAN_DUOC)
        return
    }
    await pt.nhan(
        { platform: 'misa', body, rawBody: vao.rawBody, signature: chuKy, pushUrl: '' },
        () => traLoi(200, DA_NHAN),
        () => traLoi(503, CHUA_NHAN_DUOC),
    )
}
