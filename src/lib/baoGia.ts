/**
 * BÁO GIÁ — phần tính tiền, hạn báo giá và hình dạng trả về (02/12/2026, routes/quotations.ts).
 *
 * Vì sao có file này: trang Báo giá cũ để TRÌNH DUYỆT tự tính tổng rồi máy chủ tin nguyên số gửi lên, và hai
 * nơi hiểu `discount` khác nhau — web lưu PHẦN TRĂM (tổng = tạm tính × (1 − giảm/100)), app Android lưu
 * SỐ TIỀN (tổng = tạm tính − giảm). Cùng một cột, hai nghĩa. Nay:
 *   - `discount` luôn là TIỀN; `discountPercent` (cột mới) giữ % khi người nhập chọn %.
 *   - Máy chủ tự tính lại mọi con số từ dòng hàng; chỉ báo giá ghi hàng bằng CHỮ TỰ DO (app Android) mới dùng
 *     tạm tính do người nhập.
 *   - Đọc ra: giảm giá = tạm tính + thuế − tổng — đúng cho CẢ bản ghi cũ của web (lưu %) lẫn của app (lưu tiền),
 *     không phải đoán bản ghi nào theo kiểu nào.
 *
 * Hàm ở đây THUẦN (không đụng DB) — bộ kiểm `npm run check:bao-gia` chạy bằng dữ liệu GIẢ (repo BE công khai).
 */
import { ngayVN } from './vnTime'

export const TRANG_THAI_BAO_GIA = ['draft', 'sent', 'viewed', 'accepted', 'rejected', 'expired'] as const
export type TrangThaiBaoGia = typeof TRANG_THAI_BAO_GIA[number]
/** Còn chờ khách trả lời — chỉ những trạng thái này mới tự «hết hạn» khi quá ngày */
export const TRANG_THAI_CHO: readonly string[] = ['draft', 'sent', 'viewed']

export type DongBaoGia = {
    productId: string | null
    sku: string | null
    productName: string
    unit: string | null
    quantity: number
    unitPrice: number
    /** Giảm trên CẢ dòng, bằng tiền */
    discount: number
    lineTotal: number
    note: string | null
}

const so = (v: unknown): number => {
    const n = typeof v === 'number' ? v : Number(v)
    return Number.isFinite(n) ? n : 0
}
const tron = (n: number) => Math.round(n)
const chuOrNull = (v: unknown) => {
    const s = v == null ? '' : String(v).trim()
    return s ? s : null
}

/** Một dòng hàng từ mọi kiểu đã từng lưu: web cũ {productName, quantity, unitPrice, unit, total},
 *  kiểu gọn {name, qty, price}. Dòng không tên lẫn không mã ⇒ bỏ (dòng trống trên form). */
export function chuanHoaDong(x: unknown): DongBaoGia | null {
    if (!x || typeof x !== 'object') return null
    const o = x as Record<string, unknown>
    const productId = chuOrNull(o.productId)
    const sku = chuOrNull(o.sku)
    const ten = chuOrNull(o.productName) ?? chuOrNull(o.name)
    if (!ten && !productId) return null
    const quantity = Math.max(0, so(o.quantity ?? o.qty ?? 1))
    const unitPrice = Math.max(0, so(o.unitPrice ?? o.price ?? 0))
    const goc = quantity * unitPrice
    const discount = Math.min(tron(goc), Math.max(0, tron(so(o.discount))))
    return {
        productId, sku,
        productName: ten ?? sku ?? 'Hàng hoá',
        unit: chuOrNull(o.unit),
        quantity, unitPrice, discount,
        lineTotal: Math.max(0, tron(goc) - discount),
        note: chuOrNull(o.note),
    }
}

/**
 * Đọc cột `items`. Trả `dong` = danh sách dòng đã chuẩn hoá, hoặc `null` khi đó là CHỮ TỰ DO (app Android cho gõ
 * «Mặt hàng (mô tả tự do)») — khi ấy `chu` giữ nguyên văn. Chuỗi rỗng = báo giá chưa có dòng nào (dong = []).
 */
export function docDongHang(raw: unknown): { dong: DongBaoGia[] | null; chu: string | null } {
    if (Array.isArray(raw)) return { dong: raw.map(chuanHoaDong).filter((d): d is DongBaoGia => !!d), chu: null }
    const t = raw == null ? '' : String(raw).trim()
    if (!t) return { dong: [], chu: null }
    if (t.startsWith('[')) {
        try {
            const v = JSON.parse(t)
            if (Array.isArray(v)) return { dong: v.map(chuanHoaDong).filter((d): d is DongBaoGia => !!d), chu: null }
        } catch { /* không phải JSON ⇒ chữ tự do */ }
    }
    return { dong: null, chu: t }
}

export type TienBaoGia = {
    subtotal: number
    discount: number
    discountPercent: number | null
    taxRate: number | null
    taxAmount: number
    totalAmount: number
}

/**
 * Tính tiền báo giá. Thứ tự: tạm tính (Σ dòng sau giảm dòng) → giảm cả đơn (% thắng tiền) → thuế GTGT tính trên
 * phần SAU giảm → tổng. Giảm bị kẹp trong [0, tạm tính] nên tổng không bao giờ âm (app Android cũ gửi được tổng âm).
 */
export function tinhTienBaoGia(o: {
    /** null = hàng ghi chữ tự do ⇒ dùng `tamTinhNhap` */
    dong: DongBaoGia[] | null
    tamTinhNhap?: unknown
    giam?: unknown
    giamPhanTram?: unknown
    thueSuat?: unknown
}): TienBaoGia {
    const subtotal = o.dong ? o.dong.reduce((s, d) => s + d.lineTotal, 0) : Math.max(0, tron(so(o.tamTinhNhap)))
    const pct = o.giamPhanTram == null || o.giamPhanTram === '' ? null : Math.min(100, Math.max(0, so(o.giamPhanTram)))
    const discount = pct != null ? tron(subtotal * pct / 100) : Math.min(subtotal, Math.max(0, tron(so(o.giam))))
    const rate = o.thueSuat == null || o.thueSuat === '' ? null : Math.min(100, Math.max(0, so(o.thueSuat)))
    const taxAmount = rate ? tron((subtotal - discount) * rate / 100) : 0
    return { subtotal, discount, discountPercent: pct, taxRate: rate ? rate : null, taxAmount, totalAmount: subtotal - discount + taxAmount }
}

/**
 * Hạn báo giá là một NGÀY theo giờ VN. Lưu cố định 12:00 trưa VN (05:00Z) để mọi cách đọc — app Android cắt 10 ký
 * tự đầu chuỗi ISO, trình duyệt ở VN in ngày, máy chủ so ngày VN — đều ra CÙNG một ngày.
 * Trả `undefined` = không gửi (giữ nguyên), `null` = xoá hạn, `'sai'` = chuỗi không phải ngày.
 */
export function hanBaoGia(v: unknown): Date | null | undefined | 'sai' {
    if (v === undefined) return undefined
    if (v === null || (typeof v === 'string' && !v.trim())) return null
    const s = String(v).trim()
    let ngay: string | null = null
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) ngay = s
    else {
        const t = Date.parse(s)
        if (Number.isFinite(t)) ngay = ngayVN(new Date(t))
    }
    if (!ngay) return 'sai'
    const d = new Date(`${ngay}T05:00:00.000Z`)
    // V8 dễ dãi: '2026-02-31' thành 03/03 — đi vòng một lượt để bắt ngày không có thật
    if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== ngay) return 'sai'
    return d
}

/** Trạng thái để HIỂN THỊ: báo giá còn chờ mà quá hạn (theo ngày VN) là «expired» — không ghi lại DB. */
export function trangThaiHienThi(status: unknown, validUntil: unknown, homNay: string = ngayVN()): string {
    const st = String(status || 'draft')
    if (TRANG_THAI_CHO.includes(st) && validUntil) {
        const d = validUntil instanceof Date ? validUntil : new Date(String(validUntil))
        if (Number.isFinite(d.getTime()) && ngayVN(d) < homNay) return 'expired'
    }
    return st
}

/**
 * Hình dạng trả về cho web + app Android:
 *  - `items` là CHUỖI thô — app Android khai `items: String?`; trả mảng (như bản cũ) làm cả danh sách báo giá trên
 *    app KHÔNG giải mã được (màn hình hỏng ngay khi có một báo giá).
 *  - `dongHang` = dòng đã chuẩn hoá (null nếu chữ tự do), `moTaHang` = chữ tự do.
 *  - `total` = totalAmount (app đọc `total`, bản cũ không trả nên app luôn hiện 0).
 *  - `discount` = TIỀN, suy từ tạm tính + thuế − tổng (xem đầu file).
 */
export function hinhBaoGia<T extends Record<string, any>>(q: T, homNay: string = ngayVN()) {
    const { dong, chu } = docDongHang(q.items)
    const subtotal = so(q.subtotal), totalAmount = so(q.totalAmount), taxAmount = so(q.taxAmount)
    return {
        ...q,
        items: q.items == null ? '' : String(q.items),
        dongHang: dong,
        moTaHang: chu,
        subtotal, totalAmount, taxAmount,
        discount: Math.max(0, tron(subtotal + taxAmount - totalAmount)),
        total: totalAmount,
        trangThai: trangThaiHienThi(q.status, q.validUntil, homNay),
    }
}

/** Mốc thời gian đi kèm khi đổi trạng thái (gửi khách / khách chốt / khách từ chối). Mốc cũ giữ nguyên. */
export function mocTrangThai(cu: { status?: string | null; sentAt?: Date | null; acceptedAt?: Date | null; rejectedAt?: Date | null } | null,
    moi: string, luc: Date = new Date()): Record<string, Date | null> {
    const d: Record<string, Date | null> = {}
    if (cu && cu.status === moi) return d
    if (['sent', 'viewed', 'accepted', 'rejected'].includes(moi) && !cu?.sentAt) d.sentAt = luc
    if (moi === 'accepted') { d.acceptedAt = luc; d.rejectedAt = null }
    if (moi === 'rejected') { d.rejectedAt = luc; d.acceptedAt = null }
    if (moi === 'draft' || moi === 'sent' || moi === 'viewed') { d.acceptedAt = null; d.rejectedAt = null }
    return d
}

export type DongPOS = {
    productId: string
    productName: string
    productSku: string
    quantity: number
    unitPrice: number
    originalPrice: number
    discount: number
    discountType: 'fixed'
    lineTotal: number
    stock: number
}

/**
 * Giỏ POS từ báo giá (nút «Bán ở POS»). POS KHÔNG có thuế (tax luôn 0) và giảm giá cả đơn là TIỀN, nên:
 *  - đơn giá ở POS = đơn giá báo giá × (1 + VAT) — khách trả ĐÚNG tổng đã báo;
 *  - mọi khoản giảm (giảm dòng + giảm cả đơn, đã gồm VAT) gom thành MỘT khoản giảm cả đơn = phần chênh;
 *  - dòng không gắn mã hàng / mã đã xoá ⇒ không đưa sang được, trả về `boQua` để người bán thêm tay. Mỗi dòng đưa
 *    sang phải trả đúng PHẦN của nó trong tổng báo giá = thành tiền dòng (sau giảm dòng) × tổng / tạm tính — giảm
 *    dòng ở lại với chính dòng đó, giảm cả đơn + VAT chia theo tỉ lệ.
 */
export function gioPOSTuBaoGia(o: {
    dong: DongBaoGia[]
    taxRate: number | null
    totalAmount: number
    /** productId còn tồn tại → tên/mã hiện hành */
    sanPham: Map<string, { name: string; sku: string | null }>
}): { dong: DongPOS[]; giam: number; boQua: { productName: string; lyDo: string }[] } {
    const heSo = 1 + (o.taxRate ? o.taxRate / 100 : 0)
    const boQua: { productName: string; lyDo: string }[] = []
    const tamTinh = o.dong.reduce((s, d) => s + d.lineTotal, 0)
    const tiLe = tamTinh > 0 ? Math.max(0, so(o.totalAmount)) / tamTinh : 0
    let tongDua = 0, phaiTra = 0
    const dong: DongPOS[] = []
    for (const d of o.dong) {
        const donGia = tron(d.unitPrice * heSo)
        const thanhTien = tron(d.quantity * donGia)
        if (!d.productId) { boQua.push({ productName: d.productName, lyDo: 'không gắn mã hàng' }); continue }
        const sp = o.sanPham.get(d.productId)
        if (!sp) { boQua.push({ productName: d.productName, lyDo: 'mã hàng đã bị xoá' }); continue }
        if (!(d.quantity > 0)) { boQua.push({ productName: d.productName, lyDo: 'số lượng 0' }); continue }
        tongDua += thanhTien
        phaiTra += d.lineTotal * tiLe
        dong.push({
            productId: d.productId, productName: sp.name || d.productName, productSku: sp.sku || d.sku || '',
            quantity: d.quantity, unitPrice: donGia, originalPrice: donGia,
            discount: 0, discountType: 'fixed', lineTotal: thanhTien, stock: 9999,
        })
    }
    const giam = Math.min(tongDua, Math.max(0, tron(tongDua - phaiTra)))
    return { dong, giam, boQua }
}

/** Phiếu bán mang ghi chú «Theo báo giá QT-0001» — tìm đúng mã, không ăn nhầm QT-00012. */
export function ghiChuCoMa(ghiChu: unknown, ma: string): boolean {
    if (!ma) return false
    const re = new RegExp(`(^|[^0-9A-Za-z])${ma.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![0-9A-Za-z])`)
    return re.test(String(ghiChu ?? ''))
}
