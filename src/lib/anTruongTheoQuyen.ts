/**
 * ẨN TRƯỜNG THEO QUYỀN (28/12/2026) — cho các đường đọc phải MỞ với cả người không được xem số nhạy cảm.
 *
 * Quầy cần giá bán trong bảng giá và số tài khoản để hiện QR; kho, bảo hành cần thẻ kho. Khoá cả đường là họ mất việc đang
 * làm, nên thiếu quyền thì BỎ HẲN trường khỏi câu trả lời, vẫn trả đủ dòng. Bỏ chứ không thay bằng 0: «giá vốn 0đ», «số dư
 * 0đ» là số sai. Đọc quyền hỏng ⇒ ẩn (coQuyen trả false).
 */
import type { AuthRequest } from '../middleware/auth'
import { coQuyen } from '../middleware/permissionMiddleware'
import { ROLE_PERMISSIONS, effectivePermissions, permissionSatisfied } from './rolePermissions'

/**
 * GIÁ VỐN THEO QUYỀN (29/12/2026 — chủ shop: «theo phân quyền chứ»): ô «Giá vốn» ở Sản phẩm hoặc ở Giao dịch, ô «Lợi nhuận» ở Giao
 * dịch hoặc ở Báo cáo tổng hợp. Bốn ô đi chung vì có giá bán + lãi là tính ra giá vốn, và các trang báo cáo tính lãi từ giá vốn của
 * GET /products + GET /transactions. Vai trò mặc định: chủ và quản lý có, thu ngân, nhân viên, bảo hành, tài xế không — muốn mở cho
 * ai thì tích ô ở Cài đặt › Phân quyền, không mở ở đây. Hai bản chép của danh sách này: app Android (AuthStore.kt, GIA_VON), giỏ hàng
 * quầy trên web (open-retail: src/features/pos/giaVonGio.ts).
 */
export const QUYEN_GIA_VON = ['products.view_cost', 'transactions.view_cost', 'transactions.view_profit', 'reports.view_profit'] as const
export const xemGiaVon = (req: AuthRequest) => coQuyen(req, ...QUYEN_GIA_VON)

/**
 * Giá vốn trên THẺ KHO và giá nhập từng dòng PHIẾU NHẬP: bốn ô trên, cộng «Nhập hàng › Xem». Người đó đã thấy giá nhập trên từng
 * phiếu nhập (GET /import-receipts), và form trả hàng nhà cung cấp điền sẵn giá nhập gần nhất lấy từ thẻ kho — ẩn đi là phiếu trả
 * lặng lẽ ghi sai giá.
 */
export const xemGiaVonTheKho = (req: AuthRequest) => coQuyen(req, ...QUYEN_GIA_VON, 'import.view')

/** TIỀN VỚI NHÀ CUNG CẤP (tổng phiếu nhập, đã trả, còn nợ): thêm hai ô sinh ra để xem đúng số đó — «Hạn thanh toán NCC», «Xem nợ». */
export const QUYEN_TIEN_NCC = [...QUYEN_GIA_VON, 'import.view', 'payment_due.view', 'suppliers.view_debt'] as const
export const xemTienNcc = (req: AuthRequest) => coQuyen(req, ...QUYEN_TIEN_NCC)

/** Đơn giá trên ĐƠN ĐẶT HÀNG nhà cung cấp: giá nhập thoả thuận — thêm «Nhập hàng › Xem» và mục «Đặt hàng NCC», ô nào cũng được: người
 *  lập, sửa đơn mà không thấy giá đang có thì lưu lại là đơn giá về 0. */
export const xemTienDatHang = (req: AuthRequest) => coQuyen(req, ...QUYEN_GIA_VON, 'import.view', 'purchase_orders')

/** Bản SAO không có các trường kể tên. Không sửa vật gốc: nó có thể còn nằm trong bộ đệm, hoặc sắp gửi webhook đủ trường. */
export function boTruong<T extends object, K extends keyof T>(dong: T, ...truong: K[]): Omit<T, K> {
    const con: any = { ...dong }
    for (const t of truong) delete con[t]
    return con
}

/** Câu báo gộp mã hàng có kèm giá vốn hai mã — giữ câu, che số. */
export const cheSoTien = <T extends string | undefined>(cau: T) => cau?.replace(/\d[\d.]*₫/g, '•••') as T
/** Câu rào giá sàn (giaShopee.chanGiaDuoiSan): giá sàn, giá hoà vốn trừ phí là ra giá vốn. Giá đang bán trong câu vẫn để. */
export const cheGiaSan = (cau: string) => cau.replace(/(GIÁ SÀN|hoà vốn) \d[\d.]*đ/g, '$1 •••')

/** Phiếu nhập (ImportReceipt) — tiền cả phiếu. Số lượng, hoá đơn, trạng thái trả tiền vẫn còn. */
const TIEN_PHIEU_NHAP = ['totalCost', 'paidAmount', 'vatAmount', 'shippingFee', 'importTax', 'otherFees', 'totalDiscount']
const TIEN_DONG_NHAP = ['costPrice', 'discount', 'total']

/** Bỏ tiền khỏi phiếu nhập theo hai mức: `xemTien` = tổng phiếu (xemTienNcc), `xemGia` = giá nhập từng dòng (xemGiaVonTheKho). */
export function boTienPhieuNhap(phieu: any, { xemTien = false, xemGia = false } = {}): any {
    const con: any = xemTien ? { ...phieu } : boTruong(phieu, ...TIEN_PHIEU_NHAP)
    if (!xemGia && Array.isArray(con.items)) con.items = con.items.map((d: any) => boTruong(d, ...TIEN_DONG_NHAP))
    return con
}

/** Phiếu trả hàng nhập (SupplierReturn) — cùng hai mức với phiếu nhập. Số lượng, trạng thái, số hoá đơn điều chỉnh vẫn còn. */
const TIEN_PHIEU_TRA_NCC = ['tienHang', 'giamGiaPhieu', 'tienThue', 'tongTien', 'giaTriKho', 'hoanTien', 'truPhieu', 'truNoChung', 'hdDieuChinhTien', 'hdDieuChinhThue']
const TIEN_DONG_TRA_NCC = ['unitPrice', 'total', 'giaTriKho']
export function boTienPhieuTraNcc(phieu: any, { xemTien = false, xemGia = false } = {}): any {
    const con: any = xemTien ? { ...phieu } : boTruong(phieu, ...TIEN_PHIEU_TRA_NCC)
    if (!xemGia && Array.isArray(con.items)) con.items = con.items.map((d: any) => boTruong(d, ...TIEN_DONG_TRA_NCC))
    return con
}

/** Đơn đặt hàng nhà cung cấp (PurchaseOrder), kèm số nợ của nhà cung cấp nếu bản ghi mang theo. */
export function boTienDonDat(don: any): any {
    const con: any = boTruong(don, 'totalAmount')
    if (Array.isArray(con.items)) con.items = con.items.map((d: any) => boTruong(d, 'unitPrice'))
    if (con.supplier) con.supplier = boTruong(con.supplier, 'totalValue', 'payable')
    return con
}

/** Kế hoạch đặt hàng (lib/reorderPlan — tab «Đặt hàng» của trang Kho). `xemTien` (xemTienDatHang): tiền cần bỏ ra = số nên đặt × giá vốn;
 *  `xemVon` (xemGiaVon): lãi mất mỗi ngày vì hết hàng, vốn kẹt ở hàng không bán được. Số lượng, sức bán, điểm đặt vẫn còn. */
export function boTienKeHoachDatHang(kq: any, { xemTien = false, xemVon = false } = {}): any {
    const bo = (o: any, tien: string[], von: string[]) => boTruong(o, ...(xemTien ? [] : tien), ...(xemVon ? [] : von))
    const con: any = { ...kq, tomTat: bo(kq.tomTat, ['tienCanBoNgay', 'tienCanBoNgayGiatCuc'], ['matMoiNgayDoHetHang', 'vonKetODongHang']) }
    for (const nhom of ['canDat', 'hetHang', 'tonDong']) con[nhom] = kq[nhom].map((m: any) => bo(m, ['tienCanBo'], ['matMoiNgay', 'vonKet']))
    return con
}

/** Tổng Quan (lib/queries getDashboardStats): lãi gộp của kỳ và của kỳ so sánh, cả thẻ Lãi / Lỗ. Doanh thu, số phiếu, khách nợ vẫn còn. */
export function boLaiTongQuan(s: any): any {
    const period: any = boTruong(s.period, 'profit', 'profitGrowth', 'margin')
    if (period.soSanh) period.soSanh = boTruong(period.soSanh, 'laiGop')
    return { ...boTruong(s, 'laiLo'), period }
}

/** Biểu đồ doanh thu (GET /dashboard/revenue): lãi của từng cột. `?ky=` trả { diem }, `?days=` trả mảng. */
export function boLaiBieuDo(kq: any): any {
    const bo = (diem: any[]) => diem.map(d => boTruong(d, 'profit'))
    return Array.isArray(kq) ? bo(kq) : { ...kq, diem: bo(kq.diem) }
}

/** «Việc cần làm» (lib/viecCanLam): hai việc mang tiền với nhà cung cấp, số tiền nằm cả ở `soTien` lẫn trong câu. Việc, số phiếu, nút bấm vẫn còn. */
const VIEC_TIEN_NCC = ['han-tra-ncc', 'tra-ncc-cho-hoa-don']
export function boTienViecCanLam(kq: any): any {
    const bo = (v: any) => ({
        ...boTruong(v, 'soTien'),
        chiTiet: v.chiTiet.replace(/^Còn nợ [\d.,]+đ\. /, ''),
        ...(v.danhSach ? { danhSach: v.danhSach.map((d: any) => ({ ...d, moTa: d.moTa.replace(/(^| · )[\d.,]+đ$/, '') })) } : {}),
    })
    return { ...kq, items: kq.items.map((v: any) => (VIEC_TIEN_NCC.includes(v.ma) ? bo(v) : v)) }
}

/** Cơ hội tăng trưởng (lib/growthOpportunity). Gọi cỗ máy với `anGiaVon` trước: câu chữ và thứ tự xếp cũng mang lãi. Khi đó các ô dưới đây
 *  là 0 hoặc null, để lại thì thành «lãi 0đ». */
export function boLaiCoHoi(kq: any): any {
    const { siLe, banKem, tapTrung, doNhayGia } = kq
    return {
        ...kq,
        quyMo: boTruong(kq.quyMo, 'loiNhuan'),
        siLe: { ...siLe, nhom: siLe.nhom.map((n: any) => boTruong(n, 'loiNhuan', 'bienLai', 'tyTrongLoiNhuan')) },
        banKem: { ...boTruong(banKem, 'tongTiemNangLoiNhuan'), cap: banKem.cap.map((c: any) => boTruong(c, 'laiTrungBinhB', 'tiemNangLoiNhuan')) },
        tapTrung: { ...tapTrung, maHangDauTau: tapTrung.maHangDauTau.map((m: any) => boTruong(m, 'loiNhuan')) },
        doNhayGia: {
            ...doNhayGia,
            matHang: doNhayGia.matHang.map((m: any) => ({ ...boTruong(m, 'bienLai'), tang5: boTruong(m.tang5, 'loiNhuan'), giam5: boTruong(m.giam5, 'loiNhuan') })),
        },
    }
}

/** Id người trong cửa hàng có một trong các quyền — cho nơi không có request (push). Đọc hỏng thì NÉM: thà không gửi còn hơn gửi cho cả cửa hàng. */
export async function nguoiCoQuyen(prisma: any, quyen: readonly string[]): Promise<string[]> {
    const ds: any[] = await prisma.user.findMany({ select: { id: true, role: true, permissions: true } })
    return ds.filter(u => {
        const vaiTro = String(u.role || '').toLowerCase()
        if (ROLE_PERMISSIONS[vaiTro]?.includes('*')) return true
        let luu: unknown = []
        try { luu = JSON.parse(u.permissions || '[]') } catch { /* chuỗi hỏng ⇒ theo vai trò, như coQuyen */ }
        const co = effectivePermissions(vaiTro, Array.isArray(luu) ? luu : [])
        return quyen.some(q => permissionSatisfied(q, co))
    }).map(u => String(u.id))
}

/** Phiếu bán: giá vốn, lãi ở đầu phiếu và từng dòng. `product` của dòng chỉ giữ khi còn thứ khác ngoài giá vốn. Câu trả lời của lệnh bán,
 *  huỷ, thu nợ, trả hàng, sửa phiếu bỏ với MỌI người: không màn nào đọc, và quầy khỏi chờ thêm một lượt hỏi quyền. */
export function boGiaVonPhieuBan(phieu: any): any {
    const con: any = boTruong(phieu, 'cogs', 'profit', 'thieuGiaVon')
    if (Array.isArray(con.items)) con.items = con.items.map(boGiaVonDongBan)
    return con
}
export function boGiaVonDongBan(dong: any): any {
    const { costPrice: _von, product, ...con } = dong
    const hang = product ? boTruong(product, 'costPrice') : null
    return hang && Object.keys(hang).length ? { ...con, product: hang } : con
}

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
