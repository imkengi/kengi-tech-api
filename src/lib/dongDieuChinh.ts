/**
 * DÒNG CỦA HOÁ ĐƠN ĐIỀU CHỈNH GIẢM LẬP TỪ PHIẾU TRẢ HÀNG — 29/12/2026
 * Chỉ tính toán; nơi đọc dữ liệu là dungDongDieuChinh (routes/einvoice).
 *
 * Hoá đơn điều chỉnh phải chép đúng dòng hàng, đơn vị, đơn giá, thuế suất của hoá đơn gốc. Cùng một món mà ba nơi đếm khác nhau:
 *  - phiếu bán và phiếu trả: theo đơn vị ĐÃ BÁN (1 Thùng);
 *  - kho: theo đơn vị gốc (6 Cái);
 *  - hoá đơn: theo Product.invoiceUnit, không khai thì theo đơn vị gốc (0,6 Vỉ, hoặc 6 Cái).
 * Bản trước lấy dòng ĐẦU TIÊN cùng mã hàng rồi nhân đơn giá trên hoá đơn với số trên phiếu trả. Phiếu 1 Thùng + 2 Cái: trả 1 Cái thì giảm theo giá của dòng Thùng,
 * trả 1 Thùng thì chỉ giảm 1 Cái.
 *
 * Nay: (1) ghép từng dòng bán với dòng hoá đơn; (2) tìm món trả thuộc dòng bán nào (chiaSoDaTra); (3) trả mấy phần của dòng bán thì giảm đúng mấy phần của dòng
 * hoá đơn. Bước nào không chắc thì không chọn hộ: món đó mang `_lyDo`, số ghi ra chỉ là gợi ý, người lập phải tự xem.
 *
 * Giảm giá sau bán (31/12/2026, phiếu GG-): khách giữ nguyên hàng nên tờ điều chỉnh chỉ bớt TIỀN (dongGiamGia). Hàng đã giảm giá mà sau đó khách trả thì tờ của lần trả
 * giảm theo giá ĐÃ bớt (`daGiam`): giảm đủ giá cũ là hai tờ cộng lại quá số tiền trên hoá đơn.
 */
import { chiaSoDaTra, giaTriTraCuaDong, type MonDaTra, type PhieuTinhTra } from './traHangPhieu'

const so = (v: unknown): number => Number(v) || 0
const gan = (a: number, b: number): boolean => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b))
/** Đơn giá trên phiếu trả làm tròn tới đồng ⇒ lệch giá thật không quá 1đ (cùng mức với chiaSoDaTra). */
const SAI_GIA = 1.001
const viet = (n: number): string => n.toLocaleString('vi-VN', { maximumFractionDigits: 4 })

/** Tên hàng để so: bỏ khác biệt hoa thường và khoảng trắng. */
export const tenSoSanh = (s: unknown): string => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim()

const banRa = (d: any): number => so(d.quantity) || 1
const goc = (d: any): number => so(d.baseQuantity) > 0 ? so(d.baseQuantity) : banRa(d)
const cong = <T>(ds: T[], lay: (x: T) => number): number => ds.reduce((s, x) => s + lay(x), 0)
const slHd = (g: any): number => Math.abs(so(g.quantity))
const tienHd = (g: any): number => Math.abs(g.amount != null ? so(g.amount) : so(g.quantity) * so(g.unitPrice))
const ghiDong = (g: any): string => `${viet(slHd(g))} ${g.unitName || 'Cái'} × ${viet(so(g.unitPrice))}đ`
const cungTen = (d: any, g: any): boolean => [d.product?.name, d.productName].some(t => !!t && tenSoSanh(t) === tenSoSanh(g.itemName))
/** Hai dòng hoá đơn cùng hàng, cùng đơn vị, cùng đơn giá, cùng thuế suất: giảm ở dòng nào cũng như nhau. */
const cungLoai = (a: any, b: any): boolean => tenSoSanh(a.itemName) === tenSoSanh(b.itemName) && tenSoSanh(a.unitName) === tenSoSanh(b.unitName)
    && so(a.vatRate) === so(b.vatRate) && Math.abs(so(a.unitPrice) - so(b.unitPrice)) <= 1

/**
 * Các tờ điều chỉnh lập TRƯỚC đã giảm bao nhiêu ở từng dòng hoá đơn gốc (`daLap` = mọi dòng của các tờ đó). Khách trả lần hai thì chỉ còn giảm được phần chưa giảm.
 * Dòng điều chỉnh không lưu nó thuộc dòng gốc nào ⇒ nhận theo cungLoai. Dòng không khớp (người lập đã sửa tay) thì bỏ qua ở đây, nơi phát hành còn chặn theo tổng tiền.
 */
export function daGiamTruoc(hoaDon: any[], daLap: any[]): Map<any, { sl: number; tien: number; thue: number }> {
    const cho = daLap.map(x => ({ x, sl: slHd(x), tien: tienHd(x), thue: Math.abs(so(x.vatAmount)) }))
    return new Map(hoaDon.map(g => {
        const giam = { sl: 0, tien: 0, thue: 0 }
        for (const c of cho) {
            if (!(c.sl > 0) || !cungLoai(c.x, g)) continue
            const phan = Math.min(1, Math.max(0, slHd(g) - giam.sl) / c.sl)
            for (const k of ['sl', 'tien', 'thue'] as const) { giam[k] += c[k] * phan; c[k] -= c[k] * phan }
        }
        return [g, giam]
    }))
}

/** Hoá đơn gốc có dòng mang đúng tên của dòng bán này không. */
export const coTenTrenHoaDon = (d: any, hoaDon: any[]): boolean => hoaDon.some(g => cungTen(d, g))

/** Số đơn vị GỐC trong 1 `donVi` của sản phẩm (cùng chiều quy đổi với lúc phát hành); null = sản phẩm không khai đơn vị đó. */
function heSoDonVi(sp: any, donVi: unknown): number | null {
    const dv = tenSoSanh(donVi)
    if (dv === tenSoSanh(sp?.baseUnit || 'Cái')) return 1
    const c = (sp?.unitConversions || []).find((x: any) => tenSoSanh(x.toUnit) === dv || tenSoSanh(x.fromUnit) === dv)
    const r = so(c?.conversionRate)
    if (!(r > 0)) return null
    return tenSoSanh(c.toUnit) === dv ? r : 1 / r
}

/**
 * Đơn giá trên phiếu trả gấp `tiSo` lần giá đã bán: có phải đang ghi theo đơn vị KHÁC không? Có, khi nó gần giá của một đơn vị khác của sản phẩm hơn (bán 1 Cái 90.000, trả ghi
 * 1 Đôi 165.000), hoặc lệch từ 3 lần trở lên (sản phẩm không khai đơn vị kia). Lệch ít hơn là chuyện thường: voucher, phí giao hàng.
 */
function khacDonVi(ban: any[], tiSo: number): boolean {
    const lech = Math.abs(Math.log(tiSo)), heSo = cong(ban, goc) / cong(ban, banRa)
    const donVi = [1, ...(ban[0]?.product?.unitConversions || []).map((c: any) => so(c.conversionRate))].filter(k => k > 0)
    return lech >= Math.log(3) || donVi.some(k => Math.abs(Math.log(tiSo * heSo / k)) < lech - 1e-9)
}

export interface Ghep {
    /** Dòng hoá đơn của dòng bán này; null = không chắc là dòng nào. */
    hd: any
    /** 1 đơn vị đã bán = mấy đơn vị ghi trên hoá đơn. */
    tiLe: number
    /** Số lượng hai bên khớp nhau. Không khớp ⇒ phiếu bán hoặc hoá đơn đã đổi sau khi xuất, chỉ tin khi đơn giá trên phiếu trả cũng khớp. */
    khopSl: boolean
    /** Những dòng hoá đơn có thể là nó, để ghi vào lý do. */
    ungVien: any[]
}

/**
 * Ghép từng dòng bán (combo đã bung như lúc xuất hoá đơn) với dòng của hoá đơn gốc. Hoá đơn không lưu mã hàng ⇒ khớp theo tên, rồi thành tiền và số lượng. Dòng khớp
 * cả hai được nhận trước, dòng khớp một trong hai chỉ xét phần còn lại. Hai dòng hoá đơn giống hệt nhau thì mỗi dòng bán nhận một dòng.
 */
export function khopDongHoaDon(ban: any[], hoaDon: any[]): Ghep[] {
    const tienBan = (d: any) => Math.round(so(d.lineTotal) > 0 ? so(d.lineTotal) : banRa(d) * so(d.unitPrice))
    const khopTien = (d: any, g: any) => Math.abs(tienBan(d) - tienHd(g)) <= 1
    const dong = hoaDon.filter(g => slHd(g) > 0)
    /* Cả hoá đơn ghi số lượng một kiểu: quy về đơn vị của hoá đơn, hoặc giữ số ĐÃ BÁN (hoá đơn cũ không lưu dòng, dựng lại từ phiếu). Kiểu nào khớp được nhiều dòng hơn thì
     * theo kiểu đó, bằng nhau thì nhận cả hai. Lúc nào cũng nhận cả hai thì Thùng 6 Cái bán bằng tiền 1 Cái sẽ khớp luôn dòng «1 Cái». */
    const quyDoi = (d: any, g: any) => gan(goc(d) / (heSoDonVi(d.product, g.unitName) ?? 1), slHd(g))
    const daBan = (d: any, g: any) => gan(banRa(d), slHd(g))
    const khopDuoc = (khop: (d: any, g: any) => boolean) => dong.filter(g => ban.some(d => cungTen(d, g) && khopTien(d, g) && khop(d, g))).length
    const hon = khopDuoc(quyDoi) - khopDuoc(daBan)
    const khopSl = (d: any, g: any) => (hon >= 0 && quyDoi(d, g)) || (hon <= 0 && daBan(d, g))

    const daNhan = new Set<any>()
    const kq: Array<Ghep | null> = ban.map(() => null)
    const khongRo = (ungVien: any[]): Ghep => ({ hd: null, tiLe: 0, khopSl: false, ungVien })
    const luot = (khop: (d: any, g: any) => boolean) => {
        const con = dong.filter(g => !daNhan.has(g))
        ban.forEach((d, i) => {
            if (kq[i]) return
            const ds = con.filter(g => khop(d, g))
            if (ds.some(g => !cungLoai(g, ds[0]) || !gan(slHd(g), slHd(ds[0])))) { kq[i] = khongRo(ds); return }
            const g = ds.find(x => !daNhan.has(x))
            if (!g) return
            daNhan.add(g)
            kq[i] = { hd: g, tiLe: slHd(g) / banRa(d), khopSl: khopSl(d, g), ungVien: [g] }
        })
    }
    luot((d, g) => cungTen(d, g) && khopTien(d, g) && khopSl(d, g))
    luot((d, g) => cungTen(d, g) && (khopTien(d, g) || khopSl(d, g)))
    // Hàng đổi tên sau khi xuất hoá đơn: dòng hoá đơn mang tên không còn ở dòng bán nào
    luot((d, g) => !ban.some(b => cungTen(b, g)) && khopTien(d, g) && khopSl(d, g))
    const motMot = ban.length === 1 && dong.length === 1
    luot((d, g) => motMot && (khopTien(d, g) || khopSl(d, g)))

    // Còn đúng một dòng cùng tên mà tiền lẫn số lượng đều khác (hoá đơn sửa tay, hoặc gộp nhiều dòng bán làm một) ⇒ quy theo đơn vị ghi ở dòng đó
    const con = dong.filter(g => !daNhan.has(g))
    return kq.map((x, i) => {
        if (x) return x
        const d = ban[i]
        const ds = motMot ? con : con.filter(g => cungTen(d, g))
        const k = ds.length === 1 ? heSoDonVi(d.product, ds[0].unitName) : null
        return k ? { hd: ds[0], tiLe: goc(d) / banRa(d) / k, khopSl: false, ungVien: ds } : khongRo(ds)
    })
}

/** Một món trên phiếu trả, đã tìm ra mặt hàng trên phiếu bán (`productId` null = không tìm ra). */
export interface MonTra extends MonDaTra {
    ten: string
    sku?: string | null
    /** Mặt hàng mới chỉ suy ra (tên gần giống, mã không có trên phiếu bán, phiếu trả chỉ ghi số tiền) ⇒ đơn giá phải khớp mới nhận. */
    canGia?: boolean
    /** Tiền giảm giá sau bán đi theo số hàng trả này (chưa thuế, lib/traHangPhieu.phanGiamKhiTra): đơn giá trên phiếu trả đã bớt nó rồi. */
    daGiam?: number
}

export interface DongDieuChinh {
    itemName: string; unitName: string; quantity: number; unitPrice: number; amount: number; vatRate: number; vatAmount: number
    /** Phần dưới chỉ cho màn xem trước, không gửi nhà cung cấp. `_lyDo` có = chưa chắc dòng này, người lập phải xem lại. */
    _khopHoaDonGoc: boolean; _sku: string | null; _lyDo?: string
}

/** Ghép phiếu bán với hoá đơn gốc, dùng chung cho hàng trả và giảm giá. */
function ghepPhieu(phieu: PhieuTinhTra, ban: any[], hoaDon: any[]) {
    const ghep = khopDongHoaDon(ban, hoaDon)
    const cacGhep = (d: any) => ban.map((b, i) => ({ b, g: ghep[i]! })).filter(x => x.b.id === d.id)
    /** Trả `sl` đơn vị của dòng bán `d` ⇒ giảm mấy đơn vị ở dòng nào của hoá đơn (combo: nhiều dòng); null = chưa ghép chắc. */
    const giam = (d: any, sl: number): Array<{ hd: any; sl: number }> | null => {
        const ds = cacGhep(d)
        return ds.length && ds.every(x => x.g.hd) ? ds.map(x => ({ hd: x.g.hd, sl: x.g.tiLe * so(x.b.quantity) * sl / so(d.quantity) })) : null
    }
    /** Bớt 1 đồng tiền hàng của dòng bán `d` thì hoá đơn bớt mấy đồng. Hoá đơn ghi đúng thành tiền của phiếu ⇒ 1. Ghi khác (gõ tay, tách thuế khỏi giá) ⇒ theo tỷ lệ,
     *  kèm lý do để người lập xem lại. null = chưa biết là dòng nào. */
    const tyLeTien = (d: any): { k: number; lyDo?: string } | null => {
        const ds = giam(d, so(d.quantity))
        if (!ds) return null
        const trenHd = cong(ds, x => x.sl * so(x.hd.unitPrice)), daBan = giaTriTraCuaDong(d, so(d.quantity), phieu)
        if ([so(d.lineTotal), daBan].some(x => Math.abs(x - trenHd) <= 1 + ds.length) || !(daBan > 0)) return { k: 1 }
        return { k: trenHd / daBan, lyDo: `Hoá đơn gốc ghi ${viet(Math.round(trenHd))}đ cho món này, phiếu bán ${viet(daBan)}đ: số tiền giảm mới tính theo tỷ lệ` }
    }
    return { cacGhep, giam, tyLeTien }
}

/** Món trên phiếu giảm giá sau bán: bớt `tien` (chưa thuế) ở dòng bán `dongId`. */
export interface MonGiam { dongId: string | null; ten: string; sku?: string | null; tien: number }

/**
 * Dòng điều chỉnh của một phiếu GIẢM GIÁ. Tên khác tên hàng một cách cố ý: tồn kho thuế nhận hàng trả theo tên trên tờ điều chỉnh (routes/einvoice.DONG_DIEU_CHINH_SQL),
 * trùng tên là khách chưa trả gì mà tồn thuế cộng thêm 1. Thuế suất theo dòng hoá đơn của món.
 */
export function dongGiamGia(o: { phieu: PhieuTinhTra; dongPhieu: any[]; ban: any[]; hoaDon: any[]; mon: MonGiam[]; thueSuat: number }): DongDieuChinh[] {
    const { cacGhep, giam, tyLeTien } = ghepPhieu(o.phieu, o.ban, o.hoaDon)
    return o.mon.filter(m => m.tien > 0).flatMap(m => {
        const dong = (g: any, tien: number, lyDo?: string): DongDieuChinh => {
            const vatRate = Number(g?.vatRate ?? o.thueSuat)
            return {
                itemName: `Giảm giá hàng bán: ${g?.itemName ?? m.ten}`, unitName: 'Lần', quantity: 1, unitPrice: tien, amount: tien, vatRate, vatAmount: Math.round(tien * vatRate / 100),
                _khopHoaDonGoc: !lyDo, _sku: m.sku || null, ...(lyDo && { _lyDo: lyDo }),
            }
        }
        const d = o.dongPhieu.find(x => x.id === m.dongId)
        if (!d) return [dong(null, m.tien, 'Không tìm thấy món này trên phiếu bán')]
        const ds = giam(d, so(d.quantity))
        if (!ds) {
            // Hoá đơn có vài dòng cùng món, không rõ dòng nào: chỉ bớt tiền nên cùng tên, cùng thuế suất và cộng lại đúng tiền đã bán thì ghi dòng nào cũng vậy
            const coThe = [...new Set(cacGhep(d).flatMap(x => x.g.ungVien))], [dau] = coThe
            const nhuNhau = coThe.length > 0 && coThe.every(g => tenSoSanh(g.itemName) === tenSoSanh(dau.itemName) && so(g.vatRate) === so(dau.vatRate))
            const cungMon = o.dongPhieu.filter(x => x.productId === d.productId)
            const dungTien = Math.abs(cong(coThe, tienHd) - cong(cungMon, x => so(x.lineTotal))) <= 1 + coThe.length
            return [dong(nhuNhau ? dau : null, m.tien, nhuNhau && dungTien ? undefined : coThe.length
                ? `Hoá đơn gốc có ${coThe.length} dòng cùng tên (${coThe.map(ghiDong).join('; ')}), không rõ dòng nào là của món này` : 'Không tìm thấy món này trên hoá đơn gốc')]
        }
        const { k, lyDo } = tyLeTien(d)!
        const tien = Math.round(m.tien * k), tong = cong(ds, x => x.sl * so(x.hd.unitPrice))
        let luyKe = 0, daChia = 0
        return ds.map((x, i) => {   // combo: chia xuống từng thành phần, làm tròn theo số cộng dồn
            luyKe += x.sl * so(x.hd.unitPrice)
            const toi = i === ds.length - 1 || !(tong > 0) ? tien : Math.round(tien * luyKe / tong), phan = toi - daChia
            daChia = toi
            return dong(x.hd, phan, lyDo)
        }).filter(x => x.amount > 0)
    })
}

/**
 * Dòng điều chỉnh giảm của một phiếu trả. `dongPhieu` = dòng nguyên của phiếu bán; `ban` = cũng những dòng đó, combo đã bung đúng như hoá đơn ghi (các thành phần mang
 * chung `id` của dòng combo); `hoaDon` = dòng của hoá đơn gốc; `daLap` = dòng của các tờ điều chỉnh đã lập trước cho hoá đơn đó; `thueSuat` dùng khi không biết là dòng nào.
 */
export function dongDieuChinh(o: { phieu: PhieuTinhTra; dongPhieu: any[]; ban: any[]; hoaDon: any[]; daLap?: any[]; mon: MonTra[]; thueSuat: number }): DongDieuChinh[] {
    const { phieu, dongPhieu, ban, hoaDon, daLap = [], mon, thueSuat } = o
    const { cacGhep, giam, tyLeTien } = ghepPhieu(phieu, ban, hoaDon)
    /** Đơn giá của món TRƯỚC khi giảm giá sau bán: so với giá đã bán, giá trên hoá đơn đều phải dùng số này. */
    const giaGoc = (m: MonTra): number => so(m.unitPrice) + (so(m.quantity) > 0 ? so(m.daGiam) / so(m.quantity) : 0)
    const cungHang = (m: MonTra) => dongPhieu.filter(d => !!m.productId && d.productId === m.productId)
    const { phanCuaMon } = chiaSoDaTra(dongPhieu, mon, phieu)
    const daGiam = new Map<any, number>([...daGiamTruoc(hoaDon, daLap)].map(([g, x]) => [g, x.sl]))
    const conLai = (g: any) => slHd(g) - (daGiam.get(g) || 0)
    /** Mấy dòng hoá đơn giống hệt nhau thì giảm ở dòng nào cũng vậy ⇒ còn bao nhiêu phải tính chung. */
    const conCaLoai = (g: any) => cong(hoaDon.filter(x => cungLoai(x, g)), conLai)

    /** Khách trả ở dòng nào trong số này thì hoá đơn cũng ghi y như nhau. */
    const nhuNhau = (ds: any[]): boolean => {
        const [dau, ...sau] = ds.map(d => giam(d, 1))
        return !!dau && sau.every(x => !!x && x.length === dau.length && x.every((y, i) => cungLoai(y.hd, dau[i]!.hd) && gan(y.sl, dau[i]!.sl)))
    }
    const khopSoLuong = (ds: any[]) => ds.every(d => cacGhep(d).every(x => x.g.khopSl))

    /** Món thứ k giảm ở đâu trên hoá đơn; chuỗi = lý do chưa chắc. */
    const xet = (m: MonTra, k: number): Array<{ hd: any; sl: number }> | string => {
        const cung = cungHang(m)
        if (!cung.length) return 'Không tìm thấy món này trên phiếu bán'
        const sl = so(m.quantity), gia = giaGoc(m)
        const dungGia = cung.filter(d => Math.abs(giaTriTraCuaDong(d, so(d.quantity), phieu) / so(d.quantity) - gia) <= SAI_GIA)
        /* Đơn giá trên phiếu trả bằng đúng đơn giá trên hoá đơn mà khác giá theo đơn vị đã bán ⇒ số lượng cũng đang tính theo đơn vị của hoá đơn: phiếu trả gõ tay, hoặc
         * mã hàng gộp sau khi bán (phiếu bán đã đổi sang đơn vị khác). */
        if (!dungGia.length && cung.every(d => cacGhep(d).length === 1)) {
            const ds = [...new Set(cung.flatMap(d => cacGhep(d)[0]!.g.ungVien))].filter(g => Math.abs(so(g.unitPrice) - gia) <= SAI_GIA)
            const g = ds.every(x => cungLoai(x, ds[0])) ? ds.find(x => conLai(x) >= sl) : null
            if (g) return [{ hd: g, sl }]
        }
        const phan = phanCuaMon[k]!.map(p => ({ d: cung.find(d => d.id === p.id), sl: p.sl }))
        const cungMon = mon.filter(x => x.productId === m.productId)
        const daBan = cong(cung, d => so(d.quantity)), daTra = cong(cungMon, x => so(x.quantity))
        if (daTra > daBan && !gan(cong(phan, p => p.sl), sl)) return `Phiếu trả ghi ${viet(daTra)}, phiếu bán chỉ có ${viet(daBan)}`
        const theoPhan = phan.map(p => giam(p.d, p.sl))
        const tien = cong(phan, p => giaTriTraCuaDong(p.d, p.sl, phieu)), traHet = gan(daTra, daBan)
        // Trả hết thì so tiền của cả mặt hàng: món nào thuộc dòng nào cũng ra từng ấy
        const tiSo = traHet ? cong(cungMon, x => so(x.quantity) * giaGoc(x)) / cong(cung, d => giaTriTraCuaDong(d, so(d.quantity), phieu)) : sl * gia / tien
        const khacXa = tiSo > 0 && Number.isFinite(tiSo) && khacDonVi(cung, tiSo)
        // Tiền của món đúng bằng tiền khách đã trả cho phần được chia (kể cả khi phiếu trả ghi giá gộp nhiều dòng)
        const dungTien = Math.abs(tien - sl * gia) <= SAI_GIA * sl
        // Chắc là dòng nào khi: phiếu trả ghi rõ dòng, trả hết mặt hàng này, hoặc đúng tiền mà không còn dòng nào khác cùng giá, hoặc dòng nào cũng ra một kết quả
        const ghiRoDong = !!m.dongId && phan.length === 1 && phan[0]!.d?.id === m.dongId
        const chac = (dungTien || !(m.canGia || khacXa))
            && (traHet || ghiRoDong || (dungTien && (dungGia.length < 2 || nhuNhau(dungGia))) || (nhuNhau(cung) && khopSoLuong(cung)))
        if (chac && theoPhan.every(x => !!x)) return theoPhan.flatMap(x => x!)

        const chuaGhep = cung.flatMap(cacGhep).find(x => !x.g.hd)?.g.ungVien
        if (chuaGhep) {
            if (!chuaGhep.length) return 'Không tìm thấy món này trên hoá đơn gốc'
            return chuaGhep.length > 1 ? `Hoá đơn gốc có ${chuaGhep.length} dòng cùng tên (${chuaGhep.map(ghiDong).join('; ')}), không rõ dòng nào là của món này`
                : `Hoá đơn gốc ghi ${ghiDong(chuaGhep[0])}, không quy đổi được từ số đã bán`
        }
        if (m.canGia) return `Mã hàng trên phiếu trả không có trên phiếu bán, đơn giá ${viet(gia)}đ cũng không khớp giá đã bán`
        const dong = [...new Set(cung.flatMap(d => cacGhep(d).map(x => x.g.hd)))]
        if (dong.length > 1 && !nhuNhau(cung)) return `Hoá đơn gốc có ${dong.length} dòng của món này (${dong.map(ghiDong).join('; ')}), không rõ khách trả dòng nào`
        return khacXa ? `Đơn giá trên phiếu trả (${viet(gia)}đ) khác xa giá đã bán (${viet(tien / sl)}đ), có thể ghi theo đơn vị khác${tiSo < 1 ? ' hoặc chỉ hoàn một phần' : ''}`
            : `Hoá đơn gốc ghi ${ghiDong(dong[0])}, khác số lượng trên phiếu bán`
    }

    /** Thành tiền = số lượng × đơn giá, thuế = thành tiền × thuế suất: đúng cách màn «Cần điều chỉnh» trên web tính lại lúc gửi. */
    const dong = (g: any, sl: number, sku: string | null | undefined, lyDo?: string, daGiam = 0): DongDieuChinh => {
        const quantity = slHd(g) && gan(sl, slHd(g)) ? slHd(g) : Number(sl.toPrecision(12))
        // Hàng đã giảm giá sau bán: đơn giá là giá còn lại sau khi giảm
        const unitPrice = daGiam > 0 && quantity > 0 ? Number((Math.max(0, quantity * so(g.unitPrice) - daGiam) / quantity).toFixed(4)) : so(g.unitPrice)
        const vatRate = Number(g.vatRate ?? thueSuat), amount = Math.round(quantity * unitPrice)
        return {
            itemName: g.itemName, unitName: g.unitName || 'Cái', quantity, unitPrice, amount, vatRate, vatAmount: Math.round(amount * vatRate / 100),
            _khopHoaDonGoc: !lyDo, _sku: sku || null, ...(lyDo && { _lyDo: lyDo }),
        }
    }

    /** Món chưa chắc: chỗ nào mọi dòng có thể đều ghi giống nhau thì theo hoá đơn, còn lại giữ số trên phiếu trả. Số lượng để nguyên hay quy từ đơn vị đã bán
     *  sang đơn vị của hoá đơn: lấy cách nào ra tiền gần với phiếu trả hơn. */
    const chuaChac = (m: MonTra, lyDo: string): DongDieuChinh => {
        const cung = cungHang(m), sl = so(m.quantity) || 1
        const coThe = [...new Set(cung.flatMap(d => cacGhep(d).flatMap(x => x.g.ungVien)))]
        const ds = coThe.length ? coThe : hoaDon.length === 1 ? hoaDon : hoaDon.filter(g => tenSoSanh(g.itemName) === tenSoSanh(m.ten))
        const chung = (cot: string) => ds.length && ds.every(g => g[cot] === ds[0][cot]) ? ds[0][cot] : undefined
        const unitPrice = chung('unitPrice') ?? giaGoc(m), lechTien = (n: number) => Math.abs(n * so(unitPrice) - sl * giaGoc(m))
        const quyDoi = nhuNhau(cung) && khopSoLuong(cung) ? giam(cung[0], sl)! : []
        return dong({ itemName: chung('itemName') ?? m.ten, unitName: chung('unitName'), unitPrice, vatRate: chung('vatRate') },
            quyDoi.length === 1 && lechTien(quyDoi[0]!.sl) < lechTien(sl) ? quyDoi[0]!.sl : sl, m.sku, lyDo, m.daGiam)
    }

    return mon.flatMap((m, k) => {
        const kq = xet(m, k)
        if (typeof kq === 'string') return [chuaChac(m, kq)]
        const vuot = kq.find(x => {
            const can = cong(kq.filter(y => cungLoai(y.hd, x.hd)), y => y.sl), con = conCaLoai(x.hd)
            return can > con && !gan(can, con)
        })
        if (vuot) return [chuaChac(m, daLap.length ? `Hoá đơn gốc ghi ${ghiDong(vuot.hd)}, sau các lần điều chỉnh trước chỉ còn ${viet(Math.max(0, conCaLoai(vuot.hd)))}`
            : `Hoá đơn gốc chỉ ghi ${ghiDong(vuot.hd)}`)]
        for (const x of kq) daGiam.set(x.hd, (daGiam.get(x.hd) || 0) + x.sl)
        if (!(so(m.daGiam) > 0)) return kq.map(x => dong(x.hd, x.sl, m.sku))
        const d = dongPhieu.find(x => x.id === m.dongId), tyLe = (d && tyLeTien(d)) || { k: 1 }, tong = cong(kq, x => x.sl * so(x.hd.unitPrice))
        return kq.map(x => dong(x.hd, x.sl, m.sku, (tyLe as { lyDo?: string }).lyDo, tong > 0 ? so(m.daGiam) * tyLe.k * x.sl * so(x.hd.unitPrice) / tong : 0))
    })
}
