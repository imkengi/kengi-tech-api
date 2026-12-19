/**
 * HỎI KẸP (19/12/2026) — lời gọi CHỈ ĐỌC chờ quá lâu thì gửi thêm MỘT lời gọi y hệt chạy song song; lời nào dùng được về trước thì lấy,
 * lời còn lại bị huỷ.
 *
 * Cổng chuyển tiếp Tino thỉnh thoảng bỏ rơi một kết nối: lời gọi đó treo tới hết hạn, trong khi lời gọi khác mở ngay lúc ấy vẫn có trả
 * lời trong nửa giây. Ngồi chờ hết hạn rồi mới hỏi lại thì cả lô đơn đứng theo.
 *
 * ⛔ Không dùng cho lệnh GHI: hai lời gọi là hai lần ghi.
 */
export interface TuyChonKep<T> {
    /** Trả lời này có dùng được không. Không dùng được mà lời kia còn chạy thì chờ lời kia; không lời nào dùng được thì kết cục y như
     *  lượt đầu ⇒ có kẹp không bao giờ tệ hơn không kẹp. */
    dungDuoc?: (kq: T) => boolean
    /** Báo lại khi ĐÃ phải hỏi thêm: lượt nào cho kết quả (1 = lượt đầu, 2 = lượt hỏi thêm, 0 = không lượt nào), mất bao lâu tất cả. */
    khiKep?: (luot: 0 | 1 | 2, ms: number) => void
}

/**
 * `goi(huy, coCho)`: làm một lời gọi; nghe `huy` để dừng sớm; gọi `coCho()` đúng lúc thật sự bắt đầu gửi — đồng hồ `sauMs` chạy từ
 * đó, còn xếp hàng thì chưa tính (hàng đang đông mà hỏi thêm chỉ làm hàng dài ra).
 */
export function hoiKep<T>(goi: (huy: AbortSignal, coCho: () => void) => Promise<T>, sauMs: number, tc: TuyChonKep<T> = {}): Promise<T> {
    return new Promise<T>((xong, hong) => {
        const huy = [new AbortController(), new AbortController()] as const
        const tu = Date.now()
        let dangCho = 0, daKep = false, ketThuc = false
        let hen: ReturnType<typeof setTimeout> | undefined
        /** Kết cục của lượt đầu khi nó không dùng được (trả lại câu trả lời ấy, hoặc ném lỗi ấy) */
        let cuaLuotDau: () => void = () => undefined

        const ket = (luot: 0 | 1 | 2, lam: () => void) => {
            ketThuc = true
            if (hen) clearTimeout(hen)
            if (luot) huy[luot === 1 ? 1 : 0].abort()   // chỉ huỷ lời KIA: thân của lời thắng có thể chưa đọc
            if (daKep) tc.khiKep?.(luot, Date.now() - tu)
            lam()
        }
        const chay = async (luot: 1 | 2): Promise<void> => {
            dangCho++
            let ketCuc: () => void, dung = false
            try {
                const kq = await goi(huy[luot - 1]!.signal, () => {
                    if (luot === 1 && !ketThuc) hen ??= setTimeout(() => { daKep = true; void chay(2) }, sauMs)
                })
                dung = tc.dungDuoc?.(kq) ?? true
                ketCuc = () => xong(kq)
            } catch (e) { ketCuc = () => hong(e) }
            dangCho--
            if (ketThuc) return
            if (dung) return ket(luot, ketCuc)
            if (luot === 1) cuaLuotDau = ketCuc
            if (dangCho === 0) ket(0, cuaLuotDau)
        }
        void chay(1)
    })
}
