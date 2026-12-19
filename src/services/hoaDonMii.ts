/**
 * XUẤT HOÁ ĐƠN CHO MỘT ĐƠN SHOPEE MII THEO MÃ ĐƠN (18/12/2026) — POST /admin/xuat-hd-mii.
 *
 * Người mua = người mua cuối trên Shopee, đơn giá = cột «Giá bán» của bảng đối soát (luật ở lib/hoaDonMii, đọc ở services/giaKhachMii).
 * Hơn các đường xuất khác ở chỗ: CHẠY THỬ là mặc định — đi hết mọi chốt rồi trả nội dung sẽ gửi, chỉ ghi: true mới xuất — và đối
 * chiếu được số tiền người gọi đưa vào.
 *
 * Cuối tệp: công tắc TỰ XUẤT của đơn MII qua /admin/tu-xuat-mii (19/12/2026) — xem trước, và chỉ bật khi đúng con số chủ shop đã gật.
 */
import type { EInvoiceData } from './einvoice'
import { maPhieuMii } from '../lib/miiShopee'
import { mstHopLe } from '../lib/hoaDonKhach'
import { docHoaDonMii } from './giaKhachMii'
import { congNgayMii, datTuXuatMii, issueInvoiceForTransaction, mocTuNgayVN, tinhTrangTuXuatMii, xemTruocTuXuatMii } from '../routes/einvoice'

type SP = any

export interface NguoiMuaHd {
    buyerName?: string
    buyerTaxCode?: string
    buyerAddress?: string
    buyerEmail?: string
    buyerPhone?: string
    buyerIdNo?: string
}

export interface KetQuaHdMii {
    ok: boolean
    sn: string
    /** Lý do không xuất được (đủ mọi lý do, không chỉ cái đầu). */
    loi: string[]
    daXuat: boolean
    soHoaDon?: string
    /** Đơn này đã có hoá đơn từ trước — không xuất thêm. */
    daCoTruoc?: boolean
    khachTra?: number | null
    /** Số tiền lấy ở đâu: bảng đối soát, hay số người mua trả ghi ở đơn (đơn chưa lên bảng, người gọi đã gật). */
    nguonGia?: 'doi-soat' | 'don' | null
    /** Vướng duy nhất là đơn chưa lên bảng đối soát — gọi lại kèm chapNhanChuaDoiSoat để xuất theo số người mua trả. */
    chuaDoiSoat?: boolean
    tienPhieu?: number
    /** Chạy thử: nội dung sẽ gửi nhà cung cấp. */
    xemThu?: EInvoiceData
    hoaDon?: { id: string; status: string; notes?: string | null }
}

const coGi = (n?: NguoiMuaHd) => !!n && Object.values(n).some(v => String(v ?? '').trim())

/** snVao: mã đơn Shopee, có hay không có «MII-» đều được. tongTien: số tiền để đối chiếu — lệch số người mua trả thì không xuất. */
export async function xuatHoaDonMii(
    sp: SP,
    vao: { sn: string; nguoiMua?: NguoiMuaHd; tongTien?: number | null; chapNhanChuaDoiSoat?: boolean },
    opts: { ghi?: boolean; thongBaoLe?: boolean; buoc?: (ten: string) => void; conCan?: () => boolean } = {},
): Promise<KetQuaHdMii> {
    const sn = String(vao.sn || '').trim().toUpperCase().replace(/^(ONLINE-)?MII-/, '')
    const kq: KetQuaHdMii = { ok: false, sn, loi: [], daXuat: false }
    if (!/^[A-Z0-9]{6,40}$/.test(sn)) { kq.loi.push('mã đơn không hợp lệ'); return kq }

    const phieu = await sp.transaction.findUnique({
        where: { receiptNumber: maPhieuMii(sn) },
        select: { id: true, status: true, total: true, vatBuyerInfo: true, items: { select: { id: true, productId: true, quantity: true } } },
    })
    const doc = await docHoaDonMii(sp, sn, phieu, { tongTien: vao.tongTien, chapNhanChuaDoiSoat: vao.chapNhanChuaDoiSoat })
    kq.khachTra = doc.khachTra
    kq.nguonGia = doc.nguonGia
    kq.chuaDoiSoat = doc.chuaDoiSoat
    kq.tienPhieu = phieu ? Number(phieu.total) || 0 : undefined
    kq.loi.push(...doc.loi)

    // Khách tự khai thông tin xuất hoá đơn mà cửa hàng CHƯA DUYỆT ⇒ chờ duyệt, trừ khi người gọi đưa thẳng người mua
    let khai: any = {}
    try { khai = phieu?.vatBuyerInfo ? JSON.parse(phieu.vatBuyerInfo) : {} } catch { kq.loi.push('thông tin người mua trên phiếu không đọc được') }
    if (khai?.choDuyet === true && !coGi(vao.nguoiMua)) kq.loi.push('thông tin người mua khách khai đang chờ cửa hàng duyệt')
    const mst = String(vao.nguoiMua?.buyerTaxCode ?? '').trim()
    if (mst && !mstHopLe(mst)) kq.loi.push('mã số thuế người mua không đúng khuôn')
    const email = String(vao.nguoiMua?.buyerEmail ?? '').trim()
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) kq.loi.push('email người mua không đúng khuôn')
    if (kq.loi.length || !phieu || !doc.gia) return kq

    const r = await issueInvoiceForTransaction(sp, phieu.id, vao.nguoiMua || {}, undefined, {
        mii: doc.gia,
        xemThu: opts.ghi !== true,
        thongBaoLe: opts.thongBaoLe, buoc: opts.buoc, conCan: opts.conCan,
    })
    if (r.skipped) { kq.daCoTruoc = true; kq.soHoaDon = r.invoiceNumber; kq.loi.push(r.error || 'đơn này đã có hoá đơn'); return kq }
    if (!r.success) { kq.loi.push(r.error || 'không xuất được'); if (r.record) kq.hoaDon = { id: r.record.id, status: r.record.status }; return kq }
    kq.ok = true
    if (r.xemThu) { kq.xemThu = r.xemThu; return kq }
    kq.daXuat = true
    kq.soHoaDon = r.invoiceNumber
    if (r.record) {
        // Đọc lại: bước gửi email ghi kết quả vào notes sau khi tạo bản ghi
        const hd = await sp.eInvoice.findUnique({ where: { id: r.record.id }, select: { id: true, status: true, notes: true } }).catch(() => null)
        kq.hoaDon = hd || { id: r.record.id, status: r.record.status }
    }
    return kq
}

const LOI_NGAY = 'cần ngày bắt đầu đã qua, dạng 2026-12-18'

/** Bật tự xuất cho đơn MII giao từ ngày `tu` thì ra bao nhiêu hoá đơn, bao nhiêu tiền, đêm kế tiếp ra được bao nhiêu. Chỉ đọc. */
export async function xemTuXuatMii(sp: SP, tu: string) {
    const moc = mocTuNgayVN(tu)
    if (!moc) return { loi: LOI_NGAY }
    const { ngay, ...tinhTrang } = await tinhTrangTuXuatMii(sp)
    return { ...tinhTrang, neuBat: { tu, ...congNgayMii(ngay, tu), luotKeTiep: await xemTruocTuXuatMii(sp, moc) } }
}

/** BẬT tự xuất cho đơn MII giao từ ngày `tu`. soDon + tongTien = con số chủ shop đã gật: số hiện tại khác đi thì KHÔNG bật, trả số hiện
 *  tại để hỏi lại — hoá đơn đã lên cơ quan thuế không rút lại được. */
export async function batTuXuatMii(sp: SP, o: { tu: string; soDon: number; tongTien: number }) {
    const moc = mocTuNgayVN(o.tu)
    if (!moc) return { ok: false as const, loi: LOI_NGAY }
    const { soDon, tongTien } = congNgayMii((await tinhTrangTuXuatMii(sp)).ngay, o.tu)
    if (soDon !== o.soDon || tongTien !== o.tongTien) {
        return { ok: false as const, lech: { soDon, tongTien }, loi: `số hiện tại là ${soDon} đơn, ${tongTien}đ — khác con số đã gật, chưa bật` }
    }
    const kq = await datTuXuatMii(sp, moc)
    return kq ? { ok: true as const, ...kq, soDon, tongTien } : { ok: false as const, loi: 'cửa hàng chưa cấu hình nhà cung cấp hoá đơn điện tử' }
}
