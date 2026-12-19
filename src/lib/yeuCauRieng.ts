/**
 * VIỆC DÀI CHẠY TRONG MỘT YÊU CẦU RIÊNG (19/12/2026)
 *
 * Cloud Run chỉ cấp CPU khi đang có yêu cầu mở, còn Cloud Scheduler KHÔNG chạy chồng nhịp: việc dài làm ngay trong
 * /api/cron/tick thì mọi bước đứng sau nó phải chờ, nhịp phút sau bị bỏ, và quá 15 phút thì Cloud Run cắt ngang. Nên dịch vụ
 * TỰ GỌI một đường /api/cron/<việc> của chính nó: bên gọi chỉ chờ tới khi thấy đầu đáp rồi đi tiếp; bên nhận giữ yêu cầu mở
 * tới khi xong việc nên có CPU suốt. Cách này đã chạy với tự tua video từ 05/12/2026 (lib/tuCatVideo.kichTuCatVideo); tệp này
 * là bản dùng chung cho tác vụ AI và lượt xả tin Shopee.
 */
import { createHmac, timingSafeEqual } from 'crypto'
import type { Request, Response } from 'express'
import { moTaLoi } from './gomLoi'

/** Khoá nhịp = HMAC của ADMIN_KEY: lộ ra cũng chỉ gọi được nhịp, không vào được route quản trị (xem routes/cronTick.ts). */
export const khoaNhip = (adminKey: string) => createHmac('sha256', adminKey).update('kengi-cron-tick-v1').digest('hex')

export function dungKhoaNhip(gui: unknown): boolean {
    const adminKey = process.env.ADMIN_KEY || ''
    if (!adminKey || typeof gui !== 'string' || !gui) return false
    const a = Buffer.from(gui), b = Buffer.from(khoaNhip(adminKey))
    return a.length === b.length && timingSafeEqual(a, b)
}

/** Chỉ tự gọi khi ĐANG chạy trên Cloud Run: máy lập trình mà tự gọi thì PUBLIC_API_URL mặc định trỏ vào máy chủ thật. */
export const tuGoiDuoc = (): boolean => !!process.env.K_SERVICE && !!process.env.ADMIN_KEY

/** Gốc API công khai — cloudbuild đặt PUBLIC_API_URL KHÔNG có /api; vẫn đỡ kiểu có /api. */
const gocApi = () => (process.env.PUBLIC_API_URL || 'https://api.kengi.vn').replace(/\/+$/, '').replace(/\/api$/, '')

export interface KetQuaKich {
    /** 'nhan' = bên kia đã nhận · 'hong' = chắc chắn chưa nhận · 'chua-ro' = đã gửi nhưng chưa thấy đầu đáp trong hạn chờ */
    trangThai: 'nhan' | 'hong' | 'chua-ro'
    cau: string
}

/**
 * Gọi POST /api/cron/<viec> thành yêu cầu riêng. Chờ đầu đáp tối đa `choMs` rồi về, KHÔNG huỷ yêu cầu đã gửi. Không bao giờ ném.
 * Phải gọi lúc yêu cầu hiện tại CÒN MỞ (trước khi trả lời): trả lời xong là CPU bị cắt, lời gọi có thể không kịp đi.
 */
export async function kichYeuCauRieng(viec: string, o: { choMs?: number; than?: Record<string, unknown> } = {}): Promise<KetQuaKich> {
    const adminKey = process.env.ADMIN_KEY || ''
    if (!adminKey) return { trangThai: 'hong', cau: 'thieu-khoa' }
    let p: Promise<globalThis.Response>
    try {
        p = fetch(`${gocApi()}/api/cron/${viec}`, {
            method: 'POST',
            headers: { 'x-cron-key': khoaNhip(adminKey), 'content-type': 'application/json' },
            body: JSON.stringify(o.than ?? {}),
        })
    } catch (e) {
        return { trangThai: 'hong', cau: `kich-hong ${moTaLoi(e)}`.slice(0, 300) }
    }
    p.then(r => r.text()).catch(() => { /* đọc nốt thân cho kết nối rảnh — bên nhận tự ghi log kết quả */ })
    let hen: NodeJS.Timeout | undefined
    const kq = await Promise.race<KetQuaKich>([
        p.then(
            r => (r.ok ? { trangThai: 'nhan', cau: `kich ${r.status}` } : { trangThai: 'hong', cau: `kich-hong HTTP ${r.status}` }),
            e => ({ trangThai: 'hong', cau: `kich-hong ${moTaLoi(e)}`.slice(0, 300) }),
        ),
        new Promise<KetQuaKich>(xong => { hen = setTimeout(() => xong({ trangThai: 'chua-ro', cau: 'kich (chua thay dau dap)' }), o.choMs ?? 5000) }),
    ])
    if (hen) clearTimeout(hen)
    return kq
}

/**
 * Bên nhận: kiểm khoá, đẩy đầu đáp NGAY (bên gọi chỉ chờ tới đó), chạy `viec` rồi mới đóng yêu cầu. Trả null khi sai khoá.
 * Mỗi 20 giây gửi một khoảng trắng (JSON cho phép ở đầu): fetch của Node tự cắt kết nối khi 300 giây không nhận byte nào, mà
 * bên gọi cắt thì Cloud Run coi yêu cầu đã hết và cắt CPU giữa việc.
 */
export async function phucVuYeuCauRieng(req: Request, res: Response, viec: () => Promise<string>): Promise<{ kq: string; ms: number } | null> {
    if (!dungKhoaNhip(req.headers['x-cron-key'])) {
        res.status(401).json({ success: false, error: 'Sai khoá nhịp' })
        return null
    }
    res.status(200)
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.flushHeaders()
    const batDau = Date.now()
    const giuSong = setInterval(() => { if (!res.writableEnded && !res.destroyed) res.write(' ') }, 20_000)
    let kq: string
    try {
        kq = await viec()
    } catch (e) {
        kq = `loi: ${moTaLoi(e)}`.slice(0, 400)
        console.error(`[Yêu cầu riêng] ${req.path}: ${moTaLoi(e)}`)
    } finally {
        clearInterval(giuSong)
    }
    const ms = Date.now() - batDau
    res.end(JSON.stringify({ success: true, data: { kq, ms } }))
    return { kq, ms }
}
