// ─────────────────────────────────────────────────────────────────────────────
//  THUẾ SUẤT TNDN — theo TỪNG CỬA HÀNG, TỪNG NĂM (27/12/2026)
//
//  Điều 10 Luật Thuế TNDN 67/2025/QH15, từ kỳ tính thuế 2025, xét theo tổng doanh thu của NĂM TRƯỚC LIỀN KỀ:
//    không quá 3 tỷ ⇒ 15%  ·  trên 3 tỷ đến 50 tỷ ⇒ 17%  ·  còn lại ⇒ 20%.
//  Công ty con, công ty có quan hệ liên kết mà bên kia không thuộc diện 15% / 17% thì vẫn 20% (Điều 18 khoản 4).
//
//  Máy KHÔNG tự chọn mức: doanh thu để xét là số trên tờ khai quyết toán năm trước, sổ ở đây có thể không có năm đó. Người làm
//  thuế chọn ở trang «Thuế TNDN» (PUT /api/tax/cit-rate); năm nào chưa chọn thì tính 20%.
//
//  Lưu ở bảng TaxConfig, id «TNDN-<năm>», status «tndn». Thuế suất GTGT mang status «active» ⇒ hai thứ không lẫn vào nhau.
// ─────────────────────────────────────────────────────────────────────────────

/** Thuế suất phổ thông — dùng cho năm chưa chọn mức. */
export const THUE_SUAT_TNDN = 0.2

/** Các mức chọn được, tính bằng %. */
export const MUC_TNDN = [15, 17, 20]

/** Kỳ tính thuế đầu tiên có mức 15% và 17%. */
export const NAM_CO_MUC_THAP = 2025

/** `status` của dòng thuế suất TNDN trong TaxConfig. */
export const TRANG_THAI_TNDN = 'tndn'

const maDong = (nam: number) => `TNDN-${nam}`

/** Thuế suất một năm, dạng 0,17. Đọc hỏng thì NÉM: tờ khai ra 20% vì mất kết nối là số sai. Nơi chỉ ước tính thì tự bắt lỗi. */
export async function docThueSuatTndn(prisma: any, nam: number): Promise<number> {
    const dong = await prisma.taxConfig.findUnique({ where: { id: maDong(nam) }, select: { rate: true } })
    return MUC_TNDN.includes(dong?.rate) ? dong.rate / 100 : THUE_SUAT_TNDN
}

/** Chọn mức (15 / 17 / 20) cho một năm. */
export async function luuThueSuatTndn(prisma: any, nam: number, phanTram: number): Promise<void> {
    const noiDung = { name: `Thuế TNDN năm ${nam}`, rate: phanTram, status: TRANG_THAI_TNDN }
    await prisma.taxConfig.upsert({ where: { id: maDong(nam) }, create: { id: maDong(nam), ...noiDung }, update: noiDung })
}
