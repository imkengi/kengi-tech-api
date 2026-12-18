/**
 * XUẤT HOÁ ĐƠN CHO MỘT ĐƠN SHOPEE MII (18/12/2026) — đường DUY NHẤT được mở chốt chặn MII của issueInvoiceForTransaction.
 *
 * Người mua = người mua cuối trên Shopee, số tiền = số họ trả (luật ở lib/hoaDonMii). Mặc định CHẠY THỬ: đi hết mọi chốt (đơn đã
 * giao, không khiếu nại trả hàng, chưa có hoá đơn, đủ tồn kho thuế, MST) rồi trả nội dung sẽ gửi, chưa gửi. Chỉ ghi: true mới xuất.
 */
import type { EInvoiceData } from './einvoice'
import { NEN_TANG_MII, maDonMii, maPhieuMii } from '../lib/miiShopee'
import { soatXuatHoaDonMii } from '../lib/hoaDonMii'
import { mstHopLe } from '../lib/hoaDonKhach'
import { moTaLoi } from '../lib/gomLoi'
import { issueInvoiceForTransaction } from '../routes/einvoice'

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
    tienPhieu?: number
    /** Chạy thử: nội dung sẽ gửi nhà cung cấp. */
    xemThu?: EInvoiceData
    hoaDon?: { id: string; status: string; notes?: string | null }
}

/** Khiếu nại trả hàng còn hiệu lực của đơn (người mua đã huỷ yêu cầu thì không tính). Đọc hỏng ⇒ null, KHÔNG coi là không có. */
async function vuTraConHieuLuc(sp: SP, sn: string): Promise<{ maKhieuNai: string; trangThai: string }[] | null> {
    try {
        const co: any[] = await sp.$queryRawUnsafe(`SELECT to_regclass('"MiiTraHang"') IS NOT NULL AS co`)
        const vu: any[] = co?.[0]?.co
            ? await sp.$queryRawUnsafe(`SELECT "maKhieuNai", "trangThai" FROM "MiiTraHang" WHERE "sn" = $1 AND "trangThai" <> 'DA_HUY'`, sn)
            : []
        const tra: any[] = await sp.returnOrder.findMany({
            where: { originalInvoice: { in: [maDonMii(sn), maPhieuMii(sn), sn] }, status: { notIn: ['rejected', 'cancelled'] } },
            select: { code: true, status: true },
        })
        return [
            ...vu.map(v => ({ maKhieuNai: String(v.maKhieuNai), trangThai: String(v.trangThai) })),
            ...tra.map(t => ({ maKhieuNai: String(t.code), trangThai: String(t.status) })),
        ]
    } catch (e) {
        console.warn(`[HdMii] ${sn}: đọc trả hàng hỏng — ${moTaLoi(e)}`)
        return null
    }
}

const coGi = (n?: NguoiMuaHd) => !!n && Object.values(n).some(v => String(v ?? '').trim())

/** snVao: mã đơn Shopee, có hay không có «MII-» đều được. tongTien: số tiền để đối chiếu — lệch số người mua trả thì không xuất. */
export async function xuatHoaDonMii(
    sp: SP,
    vao: { sn: string; nguoiMua?: NguoiMuaHd; tongTien?: number | null },
    opts: { ghi?: boolean; thongBaoLe?: boolean; buoc?: (ten: string) => void; conCan?: () => boolean } = {},
): Promise<KetQuaHdMii> {
    const sn = String(vao.sn || '').trim().toUpperCase().replace(/^(ONLINE-)?MII-/, '')
    const kq: KetQuaHdMii = { ok: false, sn, loi: [], daXuat: false }
    if (!/^[A-Z0-9]{6,40}$/.test(sn)) { kq.loi.push('mã đơn không hợp lệ'); return kq }

    const don = await sp.onlineOrder.findUnique({
        where: { orderNumber: maDonMii(sn) },
        select: { id: true, platform: true, status: true, note: true },
    })
    const laMii = String(don?.platform ?? '').trim().toLowerCase() === NEN_TANG_MII
    const phieu = await sp.transaction.findUnique({
        where: { receiptNumber: maPhieuMii(sn) },
        select: { id: true, status: true, total: true, vatBuyerInfo: true },
    })
    const soat = soatXuatHoaDonMii({
        don: laMii ? don : null, phieu, vuTra: await vuTraConHieuLuc(sp, sn), tongTien: vao.tongTien,
    })
    kq.khachTra = soat.khachTra
    kq.tienPhieu = phieu ? Number(phieu.total) || 0 : undefined
    kq.loi.push(...soat.loi)

    // Khách tự khai thông tin xuất hoá đơn mà cửa hàng CHƯA DUYỆT ⇒ chờ duyệt, trừ khi người gọi đưa thẳng người mua
    let khai: any = {}
    try { khai = phieu?.vatBuyerInfo ? JSON.parse(phieu.vatBuyerInfo) : {} } catch { kq.loi.push('thông tin người mua trên phiếu không đọc được') }
    if (khai?.choDuyet === true && !coGi(vao.nguoiMua)) kq.loi.push('thông tin người mua khách khai đang chờ cửa hàng duyệt')
    const mst = String(vao.nguoiMua?.buyerTaxCode ?? '').trim()
    if (mst && !mstHopLe(mst)) kq.loi.push('mã số thuế người mua không đúng khuôn')
    const email = String(vao.nguoiMua?.buyerEmail ?? '').trim()
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) kq.loi.push('email người mua không đúng khuôn')
    if (kq.loi.length || !phieu || soat.khachTra === null) return kq

    const r = await issueInvoiceForTransaction(sp, phieu.id, vao.nguoiMua || {}, undefined, {
        mii: { tong: soat.khachTra },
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
