/**
 * LẦN KHÁCH TRẢ NỢ THEO HOÁ ĐƠN — thanh toán nào trên một hoá đơn là khách trả nợ SAU ngày bán, và trả lúc nào (05/12/2026).
 *
 * `Payment` không có cột ngày. Trước đây Lịch sử công nợ (customers.ts buildDebtHistory — web và hộp «Lịch sử nợ» của app
 * PC) đặt mọi lần trả nợ theo hoá đơn ở NGÀY HOÁ ĐƠN, nên khách trả sau nhiều ngày vẫn hiện như trả lúc mua và dư nợ chạy
 * sai thứ tự. Thu ngân gõ tham chiếu riêng (Payment.reference không còn chữ «Thanh toán nợ») thì lần trả nợ còn bị gộp vào
 * dòng «thu lúc bán».
 *
 * Nguồn ngày: PUT /transactions/:id/pay-debt ghi, trong CÙNG giao dịch CSDL với dòng Payment, bút toán thu nợ khoá
 * `COLLECT-<số HĐ>-<payment.id>` (autoJournal.khoaThuNoHoaDon — có từ 06/07/2026, từ 02/12/2026 ghi cho MỌI lần thu). Giờ
 * tạo bút toán = giờ khách trả. Dòng Tiền (lib/dongTien.ts) đọc đúng nguồn này ⇒ hai màn cùng một ngày.
 *
 * Khoá mang ĐÍCH DANH id thanh toán ⇒ không phải đoán, kể cả khi tham chiếu là chữ gõ tay. CỐ Ý KHÔNG ghép với dòng sổ nợ
 * «Thanh toán nợ HĐ …» theo số tiền / thứ tự: một hoá đơn thu nhiều lần cùng số tiền, có lần đã huỷ (dòng sổ còn, thanh toán
 * mất), có lần nợ khách bị kẹp (dòng sổ nhỏ hơn số thu) thì ghép như thế là đoán — thà để ngày hoá đơn như cũ còn hơn hiện
 * sai ngày. (Đo prod chỉ đọc 05/12/2026: chưa cửa hàng thật nào có dòng sổ «Thanh toán nợ HĐ» — đường ghép đó không có gì
 * để cứu.)
 */
import { khoaThuNoHoaDon } from './autoJournal'
import { MA_PHIEU_THU_KV } from './phieuThuKiotViet'

export interface HoaDonCoThanhToan {
    receiptNumber: string
    payments: { id: string; type?: string | null; amount?: number | null; reference?: string | null }[]
}

/** Dấu chữ của đường pay-debt khi thu ngân KHÔNG gõ tham chiếu riêng (transactions.ts: `Thanh toán nợ <số HĐ>`). */
export const coChuThanhToanNo = (p: { reference?: string | null }): boolean =>
    !!p.reference && String(p.reference).includes('Thanh toán nợ')

/**
 * Map<payment.id, lúc khách trả> cho mọi thanh toán của các hoá đơn đã cho có bút toán `COLLECT-<số HĐ>-<payment.id>`.
 * Bỏ qua dòng 'credit' (phần ghi nợ, không phải tiền), dòng ≤ 0đ và phiếu thu KiotViet (TT… — ngày đọc ở bảng PhieuThuKV).
 *
 * NÉM LỖI khi không đọc được — nơi gọi tự quyết: Lịch sử công nợ lùi về ngày hoá đơn (như cũ); huỷ phiếu thu thì dừng
 * (huỷ một tập thanh toán khác với tập đang hiện trên dòng là sai tiền).
 */
export async function docGioTraNoHoaDon(
    db: { journalEntry: { findMany(a: any): Promise<any[]> } },
    hoaDon: HoaDonCoThanhToan[],
): Promise<Map<string, Date>> {
    const idTheoKhoa = new Map<string, string>()
    for (const t of hoaDon) {
        if (!t?.receiptNumber) continue
        for (const p of t.payments || []) {
            if (p.type === 'credit' || !(Number(p.amount) > 0)) continue
            if (MA_PHIEU_THU_KV.test(String(p.reference || ''))) continue
            idTheoKhoa.set(khoaThuNoHoaDon(t.receiptNumber, p.id), p.id)
        }
    }
    const gio = new Map<string, Date>()
    const khoa = [...idTheoKhoa.keys()]
    // Tuần tự từng mẻ — pool mỗi cửa hàng chỉ 1 kết nối; reference là cột unique nên mỗi mẻ đi chỉ mục
    for (let i = 0; i < khoa.length; i += 500) {
        const rows = await db.journalEntry.findMany({
            where: { reference: { in: khoa.slice(i, i + 500) } },
            select: { reference: true, createdAt: true },
        })
        for (const r of rows || []) {
            const id = idTheoKhoa.get(String(r.reference))
            const luc = new Date(r.createdAt)
            if (id && !isNaN(luc.getTime())) gio.set(id, luc)
        }
    }
    return gio
}
