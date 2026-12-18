/**
 * HẠN GIỜ CHO MỘT VIỆC BẤT ĐỒNG BỘ — việc treo không được giữ cả dây chuyền phía sau (18/12/2026).
 *
 * Vì sao không chỉ dùng AbortSignal.timeout: tín hiệu chỉ cắt được thứ biết NGHE nó (fetch). Một promise không bao giờ xong ở
 * chỗ khác (truy vấn CSDL lạc mất phản hồi, thư viện nuốt lỗi) thì tín hiệu không cứu được. `coHan` đua với đồng hồ nên LUÔN
 * trả về, và vẫn đưa tín hiệu cho `chay` để cắt luôn lời gọi đang treo (đừng để nó giữ ổ cắm).
 *
 * ÂN HẠN: Cloud Run cắt CPU giữa các request (cpu-throttling) — ban đêm máy «đóng băng» gần một phút rồi tỉnh chừng một giây.
 * Lúc tỉnh, Node chạy các hẹn giờ ĐÃ QUÁ HẠN trước khi đọc ổ cắm, nên phản hồi nằm sẵn trong ổ cắm vẫn bị kết luận là quá hạn.
 * Vì vậy hết hạn thì chờ thêm một nhịp ngắn — vòng lặp kịp đọc ổ cắm — rồi mới kết luận.
 *
 * GIA HẠN: việc dài mà vẫn đang tiến (đọc hàng nghìn phiếu) gọi `giaHan()` mỗi nhịp ⇒ hạn tính từ lần tiến gần nhất, không phải
 * tổng thời gian. Trả false khi đã quá hạn (việc đang chạy ngầm).
 *
 * Quá hạn KHÔNG có nghĩa là việc chưa xảy ra: việc cũ có thể vẫn chạy ngầm rồi xong. Nơi gọi phải chịu được điều đó.
 */

export const AN_HAN_MS = 10_000

export class LoiQuaHan extends Error {
    constructor(readonly viec: string, readonly giay: number) {
        super(`${viec} quá ${giay} giây không xong`)
        this.name = 'LoiQuaHan'
    }
}

export function laLoiQuaHan(e: unknown): e is LoiQuaHan {
    return e instanceof LoiQuaHan
}

export function coHan<T>(
    viec: string,
    hanMs: number,
    chay: (tinHieu: AbortSignal, giaHan: () => boolean) => Promise<T>,
    o: { anHanMs?: number } = {},
): Promise<T> {
    const cat = new AbortController()
    return new Promise<T>((ok, hong) => {
        const tu = Date.now()
        let xong = false
        let hen: NodeJS.Timeout
        const hetHan = () => {
            xong = true
            const loi = new LoiQuaHan(viec, Math.max(1, Math.round((Date.now() - tu) / 1000)))
            hong(loi)
            cat.abort(loi)
        }
        const dat = () => { hen = setTimeout(() => { hen = setTimeout(hetHan, o.anHanMs ?? AN_HAN_MS) }, hanMs) }
        const giaHan = () => {
            if (xong) return false
            clearTimeout(hen)
            dat()
            return true
        }
        const ket = (f: () => void) => { if (!xong) { xong = true; clearTimeout(hen); f() } }
        dat()
        // Promise.resolve().then(…): `chay` ném ngay (đồng bộ) cũng thành từ chối bình thường. Hỏng SAU khi đã quá hạn vẫn được
        // bắt ở đây nên không thành unhandledRejection.
        Promise.resolve().then(() => chay(cat.signal, giaHan)).then(v => ket(() => ok(v)), e => ket(() => hong(e)))
    })
}
