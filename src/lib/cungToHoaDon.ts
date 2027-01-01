/**
 * CÙNG SỐ HOÁ ĐƠN CÓ PHẢI CÙNG MỘT TỜ KHÔNG? (29/12/2026)
 *
 * Số hoá đơn đếm lại từ 1 mỗi năm (năm nằm trong ký hiệu, xem kyHieuHoaDon), mà nhiều chỗ trong sổ chỉ giữ SỐ. So mỗi số thì sang năm mới
 * tờ 57 của năm nay bị coi là nhập lại tờ 57 năm ngoái: phiếu nhập đúng bị từ chối, trang soát trùng thì bảo huỷ nó.
 *
 * Luật: cả hai bên có ký hiệu thì ký hiệu quyết định. Không thì so ngày: cùng năm là một tờ; khác năm mà cách nhau chưa tới nửa năm (và cùng tiền,
 * khi biết tiền cả hai bên) cũng là một tờ, vì tờ cuối tháng 12 hay được ghi, hoặc ghi lại, vào tháng 1. Số của năm sau thì gần một năm mới gặp lại.
 */
import { namTrongKyHieu, namVN } from './kyHieuHoaDon'

/** Một lần ghi nhận hoá đơn trong sổ. Không biết gì thì để trống. */
export interface LanGhiHoaDon {
    kyHieu?: unknown
    /** Ngày trên hoá đơn; không có thì ngày của phiếu */
    ngay?: Date | string | null
    tien?: number | null
}

const NUA_NAM = 183 * 86_400_000
const tran = (kyHieu: unknown): string => String(kyHieu ?? '').replace(/[^A-Za-z0-9]/g, '').toUpperCase()
/** «1C26TAA» (kèm mẫu số) và «C26TAA» là một ký hiệu. Thiếu một bên ⇒ false. */
export function cungKyHieu(a: unknown, b: unknown): boolean {
    const x = tran(a), y = tran(b)
    return !!x && !!y && (x.endsWith(y) || y.endsWith(x))
}

/** Hai lần ghi nhận ĐÃ cùng bên bán và cùng số có phải một tờ không. Thiếu ngày thì coi là một tờ. */
export function laCungTo(a: LanGhiHoaDon, b: LanGhiHoaDon): boolean {
    if (tran(a.kyHieu) && tran(b.kyHieu)) return cungKyHieu(a.kyHieu, b.kyHieu)
    const ngayA = new Date(a.ngay || NaN), ngayB = new Date(b.ngay || NaN), cach = Math.abs(ngayA.getTime() - ngayB.getTime())
    if (Number.isNaN(cach)) return true
    if ((namTrongKyHieu(a.kyHieu) ?? namVN(ngayA)) === (namTrongKyHieu(b.kyHieu) ?? namVN(ngayB))) return true
    return cach < NUA_NAM && (a.tien == null || b.tien == null || Math.abs(a.tien - b.tien) <= 1)
}

/** Gom các lần ghi nhận là CÙNG MỘT TỜ. `khoa` = bên bán + số (rỗng ⇒ bỏ qua). Chỉ trả nhóm từ hai trở lên, giữ thứ tự của `ds`. */
export function gomCungTo<T>(ds: T[], khoa: (x: T) => string, ghi: (x: T) => LanGhiHoaDon): T[][] {
    const theoKhoa = new Map<string, T[][]>()
    for (const x of ds) {
        const k = khoa(x)
        if (!k) continue
        const cacTo = theoKhoa.get(k) ?? []
        theoKhoa.set(k, cacTo)
        const to = cacTo.find(t => t.some(y => laCungTo(ghi(y), ghi(x))))
        if (to) to.push(x)
        else cacTo.push([x])
    }
    return [...theoKhoa.values()].flat().filter(t => t.length > 1)
}

/** Số hoá đơn gõ tay ở phiếu nhập: bỏ khoảng trắng, không phân biệt hoa thường */
export const chuanSoPhieuNhap = (so: unknown): string => String(so || '').replace(/\s+/g, '').toLowerCase()
export const lanGhiPhieuNhap = (r: any): LanGhiHoaDon => ({ ngay: r.transactionDate || r.createdAt, tien: r.totalCost })

/** Các nhóm phiếu nhập dùng chung một tờ hoá đơn (cùng nhà cung cấp, cùng số). `ds` cần transactionDate, createdAt, totalCost. */
export const gomPhieuNhapTrung = (ds: any[]): any[][] => gomCungTo(ds, r => {
    const so = chuanSoPhieuNhap(r.vatInvoiceNo), ncc = r.supplierId || chuanSoPhieuNhap(r.supplierName)
    return so && ncc ? `${ncc}|${so}` : ''
}, lanGhiPhieuNhap)

/** Đọc «C27MNH 123», «1C26TAA-00000123» hay «123» thành ký hiệu + số (bỏ số 0 đầu). Không đúng khuôn ⇒ null. */
export function tachKyHieuVaSo(x: unknown): { kyHieu: string | null; so: string } | null {
    const m = /^(?:(\d?[CK]\d{2}[A-Z][A-Z0-9]{2})\D*)?0*([1-9]\d{0,7})$/.exec(String(x ?? '').replace(/\s+/g, '').toUpperCase())
    return m ? { kyHieu: m[1] || null, so: m[2]! } : null
}
