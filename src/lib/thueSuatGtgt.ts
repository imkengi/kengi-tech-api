// ═══════════════════════════════════════════════════════════════
//  Mức thuế GTGT phổ thông theo NGÀY BÁN
//
//  8% là mức 10% được giảm 2 điểm (Nghị quyết 204/2025/QH15, Nghị định 174/2025/NĐ-CP), hết hạn 31/12/2026 và không gia hạn
//  (Công văn 21279/BTC-CST ngày 25/12/2026) ⇒ hàng giao từ 01/01/2027 về 10%. Mức 5%, 0%, không chịu thuế không đổi.
//
//  ⛔ Đừng sửa ô «8» đã lưu thành 10: phiếu bán năm 2026 ghi sổ muộn vẫn phải 8%. «8» trong cài đặt nghĩa là «hàng thuế phổ thông»,
//  mức thật lấy theo ngày của từng phiếu.
//  ⛔ Đừng áp vào hoá đơn ĐIỀU CHỈNH cho hàng bán năm 2026: tờ đó giữ 8% của hoá đơn gốc dù lập năm 2027.
// ═══════════════════════════════════════════════════════════════

/** Ngày đầu tiên (giờ VN) mức phổ thông trở lại 10% */
export const NGAY_VE_10 = '2027-01-01'

/** Mức phổ thông (%) của ngày `ngay` ('YYYY-MM-DD', giờ VN) */
export const mucPhoThong = (ngay: string): number => (ngay >= NGAY_VE_10 ? 10 : 8)

/** Mức đã cài (%) → mức áp cho ngày `ngay`: chỉ 8 đi theo ngày, mức khác giữ nguyên */
export const mucTheoNgay = (muc: number, ngay: string): number => (muc === 8 ? mucPhoThong(ngay) : muc)
