/**
 * ẨN TRƯỜNG THEO QUYỀN (28/12/2026) — cho các đường đọc phải MỞ với cả người không được xem số nhạy cảm.
 *
 * Quầy cần giá bán trong bảng giá và số tài khoản để hiện QR; kho, bảo hành cần thẻ kho. Khoá cả đường là họ mất việc đang
 * làm, nên thiếu quyền thì BỎ HẲN trường khỏi câu trả lời, vẫn trả đủ dòng. Bỏ chứ không thay bằng 0: «giá vốn 0đ», «số dư
 * 0đ» là số sai. Đọc quyền hỏng ⇒ ẩn (coQuyen trả false).
 */
import type { AuthRequest } from '../middleware/auth'
import { coQuyen } from '../middleware/permissionMiddleware'

/**
 * Bốn ô được xem giá vốn, có một là đủ (29/12/2026 — chủ shop: «theo phân quyền chứ»): «Giá vốn» ở Sản phẩm hoặc Giao dịch, «Lợi
 * nhuận» ở Giao dịch hoặc Báo cáo tổng hợp. Vai trò mặc định: chủ và quản lý có; thu ngân, nhân viên, bảo hành, tài xế không — mở
 * cho ai thì tích ô ở Cài đặt › Phân quyền. Web quầy bán chép danh sách này (open-retail: src/features/pos/giaVonGio.ts).
 */
export const QUYEN_GIA_VON = ['products.view_cost', 'transactions.view_cost', 'transactions.view_profit', 'reports.view_profit'] as const

/** Ô «Giá vốn» hoặc «Lợi nhuận» — đúng cặp sơ đồ mua hàng (routes/customers.ts) và Pilot (lib/quyenXemPilot.ts) đang dùng. */
export const xemGiaVon = (req: AuthRequest) => coQuyen(req, 'products.view_cost', 'transactions.view_profit')

/**
 * Giá vốn trên THẺ KHO: cặp trên, cộng «Nhập hàng › Xem». Người đó đã thấy giá nhập trên từng phiếu nhập (GET /import-receipts),
 * và form trả hàng nhà cung cấp điền sẵn giá nhập gần nhất lấy từ thẻ kho — ẩn đi là phiếu trả lặng lẽ ghi sai giá.
 */
export const xemGiaVonTheKho = (req: AuthRequest) => coQuyen(req, 'products.view_cost', 'transactions.view_profit', 'import.view')

/**
 * Cột `unitPrice` của thẻ kho mang HAI nghĩa: dòng bán / huỷ / sửa phiếu / khách trả ghi GIÁ BÁN; dòng nhập, trả nhà cung
 * cấp, chuyển chi nhánh, đóng chuyến xe ghi GIÁ VỐN. Chỉ kể loại đã đối chiếu nơi ghi — loại khác (thêm sau này, dòng cũ
 * không ghi loại) coi là giá vốn, để loại mới quên khai thì ẩn chứ không lộ.
 */
const DONG_GHI_GIA_BAN = new Set(['sale', 'void', 'revision', 'return', 'return_cancel', 'return_damaged', 'sale_return', 'sale_return_dispose'])
export const dongGhiGiaBan = (referenceType: string | null | undefined) => DONG_GHI_GIA_BAN.has(String(referenceType || ''))

/** Bỏ giá vốn khỏi một dòng thẻ kho. `costPriceAfter` dòng nào cũng là giá vốn, kể cả dòng bán. */
export function boGiaVonDongKho<T extends { referenceType?: string | null }>(dong: T): Partial<T> {
    const { costPriceAfter: _von, unitPrice, ...con } = dong as any
    return dongGhiGiaBan(dong.referenceType) ? { ...con, unitPrice } : con
}

/** Số dư + sao kê ngân hàng: đúng quyền mở trang Ngân Hàng Điện Tử trên web. */
export const QUYEN_NGAN_HANG = 'tax.view'
export const xemSoDuNganHang = (req: AuthRequest) => coQuyen(req, QUYEN_NGAN_HANG)

/** Tài khoản ngân hàng không kèm số dư — đủ để chọn tài khoản nhận tiền, hiện QR, in phiếu. */
export function boSoDu<T extends object>(taiKhoan: T): Omit<T, 'balance'> {
    const { balance: _soDu, ...con } = taiKhoan as any
    return con
}
