/* ═══════════════════════════════════════════════════════════════════════════════
 *  HÀNG HƯ KHÁCH TRẢ TẠI QUẦY — 31/12/2026
 *
 *  Trước đây mọi món trả ở Giao dịch / POS đều cộng vào tồn bán được, món vỡ cũng vậy: muốn đưa sang kho hư hỏng phải làm thêm một phiếu, quên là bán nhầm.
 *  Nay lúc nhận trả chọn được món nào hư. Hàng hư KHÔNG vào tồn bán được mà thành một LÔ của kho hư hỏng (DamagedEntry, xử lý tiếp ở trang Kho Hư Hỏng),
 *  giá vốn của nó không ghi trả về 156 (vốn đã mất, nguồn 'ngoai' như hàng hư không lấy từ tồn). Phiếu trả không hoá đơn (routes/returns) dùng chung.
 * ═══════════════════════════════════════════════════════════════════════════════ */
import { updateWarehouseStock } from './warehouseHelper'

/** ReturnItem.condition của món đã nằm trong kho hư hỏng — cùng chữ với duyệt trả hàng đơn sàn (routes/onlineOrders). */
export const DA_VAO_KHO_HU = 'hu-hong'

/** Ghi chú của lô — huỷ phiếu trả (lib/huyPhieuTraBan) và đếm hàng trả (lib/hangTraTrongKy) tìm lại lô bằng đúng câu này. */
export const ghiChuLoHu = (maPhieuTra: string, soPhieuBan: string) => `Khách trả — phiếu ${maPhieuTra} (HĐ ${soPhieuBan})`

/** Vào kho hư hỏng thành một lô. Gọi TRONG giao dịch; thẻ kho do nơi gọi ghi. `soLuong` theo đơn vị gốc. */
export async function nhapHangHuKhachTra(tx: any, khoId: string, phieu: { code: string; originalInvoice: string }, m: {
    productId: string; productName: string; sku?: string | null; soLuong: number; lyDo: string
    branchId: string | null; userId: string; userName: string
}): Promise<void> {
    await updateWarehouseStock(tx, khoId, m.productId, m.soLuong)
    await tx.damagedEntry.create({
        data: {
            warehouseId: khoId, loai: 'nhap', nguon: 'ngoai', productId: m.productId, productName: m.productName, productSku: m.sku || null,
            quantity: m.soLuong, conLai: m.soLuong, lyDo: m.lyDo.slice(0, 500), ghiChu: ghiChuLoHu(phieu.code, phieu.originalInvoice),
            branchId: m.branchId, userId: m.userId, userName: m.userName,
        },
    })
}
