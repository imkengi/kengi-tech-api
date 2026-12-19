/**
 * MÁY NÀY ĐANG BẬN GÌ (19/12/2026) — lib/doiMay.ts hỏi trước khi đổi máy. Gồm mọi thứ mà tắt ngang là dở việc: yêu cầu đang mở, việc nền
 * (cron, lượt xuất hoá đơn đêm…), câu lệnh CSDL đang chạy, lời gọi ra ngoài còn chờ trả lời (vd AI đang soạn tin sau khi đã đáp webhook).
 */
import dc from 'diagnostics_channel'
import { yeuCauDangMo, truyVanDangChay } from './trangThaiCsdl'
import { viecNenDangChay } from './viecNen'
import { soLuotGiuClient } from './prisma'

/* Lời gọi ra ngoài: fetch có sẵn của Node báo từng lời gọi qua kênh chẩn đoán. 'trailers' = đã đọc hết thân, 'error' = hỏng / bị huỷ. */
const dangGoi = new Map<object, { luc: number; duong: string }>()
let goiXongLuc = 0
let tongGoi = 0
/** Thân không ai đọc thì không có tin báo kết thúc: quá chừng này coi như đã xong, đừng để một lời gọi sót chặn mãi. Lời tự gọi
 *  /api/cron/… thì luôn đọc hết thân, và bỏ ngang là bên nhận (có thể ở máy khác) bị cắt CPU giữa việc ⇒ tính tới hết hạn 15 phút. */
const conCho = (g: { luc: number; duong: string }, bayGio: number) => bayGio - g.luc < (g.duong.startsWith('/api/cron/') ? 16 : 3) * 60_000

dc.subscribe('undici:request:create', (m: any) => {
    if (!m?.request) return
    const bayGio = Date.now()
    tongGoi++
    dangGoi.set(m.request, { luc: bayGio, duong: String(m.request.path || '').split('?')[0]! })
    if (dangGoi.size > 300) for (const [r, g] of dangGoi) if (!conCho(g, bayGio)) dangGoi.delete(r)
})
const goiXong = (m: any) => { if (dangGoi.delete(m?.request)) goiXongLuc = Date.now() }
dc.subscribe('undici:request:trailers', goiXong)
dc.subscribe('undici:request:error', goiXong)

/** Đếm từ lúc khởi động — cho trang quản trị thấy kênh chẩn đoán có thật sự báo tin. */
export const soLoiGoiDaThay = () => tongGoi

export interface MayBan {
    /** Những gì đang chạy; [] = rảnh */
    viec: string[]
    /** Riêng việc nền (có sẵn trong `viec`): không gắn với yêu cầu nào đang mở, khách sang máy khác hết là nó đứng giữa chừng */
    viecNen: string[]
    /** Việc nền không được cắt ngang (có sẵn trong `viecNen`) */
    khongCat: string[]
    /** Đã yên được bao lâu, tính từ lúc việc cuối cùng xong */
    yenMs: number
}

/** `duongRieng`: đường của chính yêu cầu đang hỏi (nó còn mở nên không được tính là bận, kể cả lời tự gọi đã mở ra nó). */
export function mayDangBan(duongRieng: string | null = null, bayGio = Date.now()): MayBan {
    const yc = yeuCauDangMo(), tv = truyVanDangChay(), nen = viecNenDangChay(), giu = soLuotGiuClient()
    const soYeuCau = yc.so - (duongRieng ? 1 : 0)
    const goi = [...dangGoi.values()].filter(g => g.duong !== duongRieng && conCho(g, bayGio)).length
    const viecNen = [...nen.ten]
    if (giu) viecNen.push(`${giu} lượt dài đang giữ CSDL`)
    const viec = [...viecNen]
    if (soYeuCau > 0) viec.push(`${soYeuCau} yêu cầu đang mở`)
    if (tv.so) viec.push(`${tv.so} câu lệnh CSDL`)
    if (goi) viec.push(`${goi} lời gọi ra ngoài`)
    return { viec, viecNen, khongCat: nen.khongCat, yenMs: bayGio - Math.max(yc.luc, tv.luc, nen.xongCuoi, goiXongLuc) }
}
