/**
 * MỐC THỜI GIAN THEO GIỜ VIỆT NAM (UTC+7).
 *
 * `new Date().toISOString()` luôn là giờ UTC — cắt ngày từ đó là cắt lúc 07:00
 * sáng giờ VN. Hậu quả: việc xảy ra lúc 8 giờ tối hôm qua bị tính sang
 * "hôm nay", còn việc lúc 6 giờ sáng nay lại rơi về "hôm qua". Người dùng đối
 * chiếu với sổ sách/biên bản thực tế là lệch ngay.
 *
 * ⚠ Prod chạy GIỜ VN (Dockerfile `ENV TZ=Asia/Ho_Chi_Minh`), không phải UTC: ở đó
 * `new Date(y, m, d)` = 00:00 giờ VN = 17:00Z hôm trước ⇒ `.toISOString().slice(0, 10)`
 * ra HÔM TRƯỚC. Đừng trộn mốc dựng theo múi máy với chuỗi ngày UTC — dùng các hàm
 * dưới đây (hoặc dựng chuỗi 'YYYY-MM-DD' thẳng từ năm/tháng/ngày).
 *
 * VN không có giờ mùa hè nên độ lệch cố định +7, không cần thư viện múi giờ.
 */

const LECH_VN = 7 * 60 * 60_000

/** Đầu và cuối của một ngày (theo giờ VN), trả về mốc UTC để so với DB. */
export function khoangNgayVN(moc: Date = new Date()): { tu: Date; den: Date } {
    const vn = new Date(moc.getTime() + LECH_VN)
    const y = vn.getUTCFullYear(), m = vn.getUTCMonth(), d = vn.getUTCDate()
    return {
        tu: new Date(Date.UTC(y, m, d, 0, 0, 0, 0) - LECH_VN),
        den: new Date(Date.UTC(y, m, d, 23, 59, 59, 999) - LECH_VN),
    }
}

/** Ngày hôm nay theo giờ VN, dạng 'YYYY-MM-DD'. */
export function ngayVN(moc: Date = new Date()): string {
    return new Date(moc.getTime() + LECH_VN).toISOString().slice(0, 10)
}

/* ─── NGÀY BÚT TOÁN & KHOÁ SỔ — MỘT HÀM CHO MỌI NƠI GHI / SO (04/12/2026) ───────────────────────────────────────
 *
 * JournalEntry.date và PeriodLock.lockDate là chuỗi 'YYYY-MM-DD' = NGÀY VIỆT NAM. Trước bản này mỗi nơi tự cắt ngày:
 * autoJournal đã +7 (03/12), còn autoJournalPurchase, onlineOrderReversal, đối chiếu sổ, ghi bù /api/tax/auto-journal,
 * khoá sổ (toDateString, "hôm nay" của khoaSoChan)… vẫn `toISOString().slice(0, 10)` — ngày UTC. Chứng từ lúc
 * 00:00–06:59 sáng giờ VN rơi về hôm trước; mùng 1 rơi sang kỳ trước, kể cả kỳ đã khoá sổ. Hai nơi so khoá ngày
 * với nhau mà mỗi nơi tính một kiểu là bom hẹn giờ ⇒ mọi nơi ghi / so ngày bút toán gọi hai hàm dưới đây. */

const NGAY_THUAN = /^(\d{4})-(\d{2})-(\d{2})$/
const GIO_KHONG_MUI = /^(\d{4}-\d{2}-\d{2})[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/

/**
 * Ngày VN 'YYYY-MM-DD' của một mốc bất kỳ; không đọc được ⇒ null.
 *  - Date / số mili giây / chuỗi ISO CÓ múi giờ ('…Z', '…+07:00') ⇒ cộng 7 giờ rồi lấy ngày.
 *  - Chuỗi 'YYYY-MM-DD' ⇒ giữ nguyên: đó đã là NGÀY LỊCH người dùng chọn, dời đi là sai.
 *  - Chuỗi có giờ mà KHÔNG có múi ('2026-12-01T05:30' của ô datetime-local) ⇒ giờ treo tường VN ⇒ lấy phần ngày.
 *  - Ngày không có thật (2026-02-31) ⇒ null, không lăn sang tháng sau.
 */
export function ngayVNCuaMoc(x: unknown): string | null {
    if (x === null || x === undefined || x === '') return null
    if (typeof x === 'string') {
        const s = x.trim()
        const m = NGAY_THUAN.exec(s)
        if (m) {
            const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
            return new Date(t).toISOString().slice(0, 10) === s ? s : null
        }
        const g = GIO_KHONG_MUI.exec(s)
        if (g) return ngayVNCuaMoc(g[1])
        const t = Date.parse(s)
        return Number.isFinite(t) ? new Date(t + LECH_VN).toISOString().slice(0, 10) : null
    }
    const t = x instanceof Date ? x.getTime() : typeof x === 'number' ? x : NaN
    return Number.isFinite(t) ? new Date(t + LECH_VN).toISOString().slice(0, 10) : null
}

/**
 * NGÀY BÚT TOÁN (giờ VN) của một mốc. Thiếu mốc (null/undefined) ⇒ HÔM NAY theo giờ VN — đúng ý các nơi gọi kiểu
 * `x.date || new Date()`. Mốc có mà không đọc được ⇒ NÉM LỖI: bút toán không được lặng lẽ mang ngày hôm nay thay
 * cho ngày chứng từ (bản cũ `toISOString()` cũng ném RangeError với ngày hỏng — giữ đúng tính chất "hỏng thì nói").
 */
export function ngayButToan(moc?: unknown): string {
    if (moc === null || moc === undefined || moc === '') return ngayVN()
    const d = ngayVNCuaMoc(moc)
    if (!d) throw new Error(`Ngày chứng từ không đọc được: ${String(moc).slice(0, 40)}`)
    return d
}

/**
 * NGÀY CHỨNG TỪ (giờ VN) của phiếu bán / phiếu nhập: ngày bán thật (`transactionDate`) nếu có, không thì lúc tạo phiếu.
 * Cùng luật với kỳ thuế (soHoKinhDoanh.theoNgayChungTu) và với đường đồng bộ đơn sàn (orderSync ghi sổ theo ngày đặt
 * đơn): phiếu kéo bù / nhập lịch sử có `createdAt` = lúc nhập, còn ngày bán nằm ở `transactionDate`.
 */
export function ngayChungTuVN(t: { transactionDate?: unknown; createdAt?: unknown }): string {
    return ngayButToan(t?.transactionDate || t?.createdAt || null)
}

/**
 * Ô lọc ngày của các danh sách (02/12/2026): 'YYYY-MM-DD' là NGÀY VIỆT NAM — `dau` = 00:00, `cuoi` = 23:59:59.999 giờ VN.
 * Bản cũ `new Date('2026-12-01')` = 07:00 sáng VN: lọc tới endDate mất gần trọn ngày cuối, lọc từ startDate mất
 * 7 giờ đầu ngày. Chuỗi dạng khác (ISO đủ giờ) giữ nguyên cách cũ.
 */
export function mocNgayLoc(s: string, phia: 'dau' | 'cuoi'): Date {
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        const t = Date.parse(`${s}T00:00:00+07:00`)
        if (Number.isFinite(t)) return new Date(phia === 'dau' ? t : t + 24 * 60 * 60_000 - 1)
    }
    return new Date(s)
}
