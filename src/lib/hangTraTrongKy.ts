/* ═══════════════════════════════════════════════════════════════════════════════
 *  HÀNG KHÁCH TRẢ TRONG KỲ — 29/12/2026, cho Báo Cáo Tài Chính (routes/financialReports); từ 31/12/2026 cả phần thuế (lib/doanhThuThue)
 *
 *  Báo cáo đó cộng mọi PHIẾU BÁN khác 'voided' vào ngày bán, trước nay không trừ hàng khách trả. Nay trừ vào NGÀY TRẢ (chủ shop chọn 29/12/2026,
 *  cùng nếp sổ kế toán): tháng đã bán giữ nguyên số, tháng khách trả mới giảm. Ngày chỉ có hàng trả thì doanh thu âm.
 *    - Tiền hàng trả (gồm VAT) và số lượng: theo ngày của phiếu trả, như bút toán RET-.
 *    - Giá vốn: theo ngày hàng NHẬP LẠI kho, như RETCOGS-. Hàng hỏng, hàng chưa nhập lại thì vốn đã mất ⇒ không trừ.
 *
 *  Phiếu GIẢM GIÁ sau bán (mã GG-, lib/giamGiaHangBan) nằm chung ở đây: có tiền, không có số lượng và giá vốn.
 *  Phiếu trả được tính: TRANG_THAI_TRA_VAO_SO, bỏ phiếu nào có phiếu bán gốc mà báo cáo không cộng (đơn sàn hoàn tiền thường đã đảo phiếu bán thành
 *  'voided'). KHÔNG dùng boPhieuTraDonSanDaHuy (lib/traHangPhieu) cho việc này: hàm đó soi SỔ, giữ phiếu trả khi phiếu bán đã huỷ mà SALE- chưa đảo.
 * ═══════════════════════════════════════════════════════════════════════════════ */
import { tienGiamGiaPhieu } from './autoJournal'
import { maDonTuPhieuTra } from './donHoanTienSan'
import { DA_VAO_KHO_HU, ghiChuLoHu } from './hangHuKhachTra'
import { CA_CUA_HANG, PhamViBaoCao, whereChiNhanh } from './phamViBaoCao'
import { TRANG_THAI_TRA_VAO_SO, laPhieuGiamGia, nguonPhieuTra, nguonThatCuaCacPhieuTra, traHangTheoPhieu } from './traHangPhieu'

/** Chứng từ mà một khoản hàng trả thuộc về */
export interface ChungTuTra {
    /** Mã phiếu trả. Phiếu bán đời cũ trả cả phiếu mà không lập phiếu trả nào: số của chính phiếu bán, `khongLapPhieu` = true. */
    ma: string
    khongLapPhieu?: boolean
    /** Phiếu bán gốc; null = trong máy không có phiếu bán đó */
    idBan: string | null
    soBan: string
    khach: string | null
}
/** Trừ vào doanh thu; `tien` đã gồm phần thuế `vat`. */
export interface PhieuHangTra extends ChungTuTra { luc: Date; tien: number; vat: number }
/** Theo mặt hàng. `tien` cùng thước với thành tiền của dòng bán (chưa VAT, chưa trừ giảm giá cả phiếu); `soLuong` = khách trả, `nhapLai` = đã vào
 *  lại kho bán, cả hai theo đơn vị gốc; `giaVon` là giá vốn của phần nhập lại. */
export interface MonHangTra extends ChungTuTra { luc: Date; productId: string; tien: number; soLuong: number; nhapLai: number; giaVon: number }
export interface HangTraTrongKy { phieu: PhieuHangTra[]; mon: MonHangTra[] }

/** Phiếu trả của đơn online (sàn, web). Phiếu nhập từ tệp Excel cũng mang đầu mã RTN- nhưng không thuộc đơn online nào. */
const cuaDonOnline = (r: any): boolean => nguonPhieuTra(r) === 'san' && !String(r.code).startsWith('RTN-IMP-')

/** Số phiếu bán gốc theo chữ trên phiếu trả: phiếu của đơn online chỉ mang mã đơn (có khi thiếu tiền tố sàn). */
export const soPhieuBan = (r: any): string => cuaDonOnline(r) ? `ONLINE-${maDonTuPhieuTra(r.code, r.originalInvoice) ?? r.originalInvoice}` : r.originalInvoice

/**
 * Hàng khách trả từ `tu` tới `den` (gồm cả hai đầu), trong phạm vi chi nhánh `pv`.
 * Đọc hỏng ⇒ NÉM LỖI: nuốt đi thì báo cáo lặng lẽ hiện lại số chưa trừ hàng trả.
 */
export async function hangTraTrongKy(prisma: any, tu: Date, den: Date, pv: PhamViBaoCao = CA_CUA_HANG): Promise<HangTraTrongKy> {
    const trongKy = { gte: tu, lte: den }
    const phieu: HangTraTrongKy['phieu'] = []
    const mon: Array<Omit<MonHangTra, 'giaVon'>> = []
    const ghi = (ct: ChungTuTra, luc: Date, productId: string | null | undefined, so: { tien?: number; soLuong?: number; nhapLai?: number }) => {
        if (productId) mon.push({ ...ct, luc, productId, tien: 0, soLuong: 0, nhapLai: 0, ...so })
    }

    // ── Phiếu trả lập trong kỳ, thêm phiếu lập trước đó mà trong kỳ hàng mới nhập lại kho ──
    const vaoSo = { status: { in: TRANG_THAI_TRA_VAO_SO } }
    const chon = {
        id: true, code: true, originalInvoice: true, transactionId: true, status: true, reason: true, channelId: true, refundMethod: true,
        totalRefund: true, refundAmount: true, createdAt: true, branchId: true, customerName: true,
        items: { select: { productId: true, sku: true, quantity: true, unitPrice: true, restocked: true, condition: true } },
    }
    const lapTrongKy: any[] = await prisma.returnOrder.findMany({ where: { ...vaoSo, createdAt: trongKy }, select: chon })
    const maDaDoc = new Set(lapTrongKy.map(r => r.code))
    /* Thẻ kho mang mã phiếu trả: 'return' = trả ở quầy / nhập kho phiếu nhập tay (số lượng theo đơn vị gốc, đúng số đã cộng vào tồn);
     * 'adjustment' = duyệt trả hàng sàn, cho cả hàng bán tiếp lẫn hàng hư ⇒ chỉ lấy ngày, còn món nào về kho bán thì xem cờ `restocked`. */
    const the: any[] = await prisma.inventoryTransaction.findMany({
        where: {
            type: { in: ['return', 'adjustment'] }, referenceType: { in: ['return', 'sale_return'] },
            OR: [{ createdAt: trongKy }, { referenceId: { in: [...maDaDoc] } }],
        },
        select: { type: true, referenceId: true, productId: true, quantity: true, createdAt: true },
    })
    const theCua = new Map<string, any[]>()
    for (const t of the) if (t.referenceId) theCua.set(t.referenceId, [...(theCua.get(t.referenceId) ?? []), t])
    const maLapTruoc = [...theCua.keys()].filter(m => !maDaDoc.has(m))
    const lapTruoc: any[] = maLapTruoc.length ? await prisma.returnOrder.findMany({ where: { ...vaoSo, code: { in: maLapTruoc } }, select: chon }) : []
    const tatCa = [...lapTrongKy, ...lapTruoc]

    // ── Phiếu bán gốc: báo cáo không cộng nó thì không trừ phiếu trả của nó ──
    const goc: any[] = tatCa.length ? await prisma.transaction.findMany({
        where: { OR: [{ id: { in: tatCa.map(r => r.transactionId).filter(Boolean) } }, { receiptNumber: { in: [...new Set(tatCa.map(soPhieuBan))] } }] },
        select: {
            id: true, receiptNumber: true, status: true, subtotal: true, discount: true, discountType: true, tax: true, total: true, branchId: true,
            items: { select: { productId: true, sku: true } },
        },
    }) : []
    const timGoc = new Map<string, any>(goc.flatMap(t => [[t.id, t], [t.receiptNumber, t]] as Array<[string, any]>))
    const gocCua = (r: any) => timGoc.get(r.transactionId) ?? timGoc.get(soPhieuBan(r))
    const trongPhamVi = (branchId: string | null) => !pv.id || branchId === pv.id || (pv.laChinh && !branchId)
    const duocTinh = tatCa.filter(r => {
        const t = gocCua(r), tt = t?.status
        // Trừ ở chi nhánh đã BÁN: nhân viên chi nhánh phụ nhập tay vụ trả của đơn sàn thì phiếu trả mang chi nhánh người nhập, đơn bán ở chi nhánh chính
        if (!trongPhamVi((t ?? r).branchId)) return false
        // Đơn online: không có phiếu bán trong máy thì chưa từng cộng (cửa hàng dùng KiotViet có phiếu trả riêng của KiotViet);
        // phiếu bán 'returned' thì phiếu trả ở quầy đã trừ cả phiếu
        return cuaDonOnline(r) ? !!tt && tt !== 'voided' && tt !== 'returned' : tt !== 'voided'
    })
    const nguon = await nguonThatCuaCacPhieuTra(prisma, duocTinh)
    // Trước 03/12/2026 nút «Hoàn tiền» lập kèm một phiếu bán ÂM mã RF-: báo cáo đang cộng phiếu đó ⇒ tiền đã trừ sẵn, chỉ còn trừ hàng
    const ghiChuPhieuAm = (r: any) => `Hoàn tiền phiếu ${r.code}`
    const phieuAm: any[] = duocTinh.length ? await prisma.transaction.findMany({
        where: { receiptNumber: { startsWith: 'RF-' }, status: { not: 'voided' }, createdAt: { gte: tu }, notes: { in: duocTinh.map(ghiChuPhieuAm) } },
        select: { notes: true },
    }) : []
    const daTruTien = new Set(phieuAm.map(t => t.notes))
    // Hàng hư trả ở quầy vào thẳng kho hư hỏng, thẻ kho không mang số lượng ⇒ số theo đơn vị gốc lấy ở lô
    const coHu = duocTinh.filter(r => nguon.get(r.id) === 'quay' && r.items.some((i: any) => i.condition === DA_VAO_KHO_HU))
    const loHu: any[] = coHu.length ? await prisma.damagedEntry.findMany({
        where: { loai: 'nhap', ghiChu: { in: coHu.map(r => ghiChuLoHu(r.code, r.originalInvoice)) } }, select: { productId: true, quantity: true, ghiChu: true },
    }) : []

    for (const r of duocTinh) {
        const t = gocCua(r), loai = nguon.get(r.id)
        // Hoàn tiền phiếu nhập tay cho sửa số hoàn (POST /returns/:id/process-refund): RET- ghi đúng số đã hoàn
        const hoanIt = loai === 'nhap_tay' && r.status === 'refunded' && r.refundAmount > 0 && r.refundAmount < r.totalRefund
        const tien = Number(hoanIt ? r.refundAmount : r.totalRefund) || 0
        const vat = t?.total > 0 && t.tax > 0 ? Math.round(tien * (t.tax / t.total)) : 0
        const ct: ChungTuTra = { ma: r.code, idBan: t?.id ?? null, soBan: t?.receiptNumber ?? soPhieuBan(r), khach: r.customerName ?? null }
        if (!daTruTien.has(ghiChuPhieuAm(r))) phieu.push({ ...ct, luc: r.createdAt, tien, vat })

        // Món thiếu mã hàng (phiếu đơn online): tra SKU trên phiếu bán; phiếu bán chỉ có một mã hàng thì là mã đó
        const maTrenPhieu = new Set<string>((t?.items ?? []).map((d: any) => d.productId))
        const cacMon = r.items.map((i: any) => ({
            ...i,
            productId: i.productId || t?.items.find((d: any) => i.sku && d.sku === i.sku)?.productId || (maTrenPhieu.size === 1 ? [...maTrenPhieu][0] : null),
        }))
        // Tiền hoàn đã trừ phần giảm giá cả phiếu, thành tiền dòng bán thì chưa ⇒ quy về cùng thước để trả hết là mặt hàng về đúng 0
        const giam = t ? tienGiamGiaPhieu(t) : 0
        const quyVe = t?.subtotal > giam ? t.subtotal / (t.subtotal - giam) : 1
        // Phiếu giảm giá sau bán không có số lượng: đơn giá là số tiền bớt của cả dòng
        const giaTri = (i: any): number => laPhieuGiamGia(r.code) ? i.unitPrice : i.quantity * i.unitPrice
        const coGia = cacMon.some((i: any) => giaTri(i) > 0)
        const phan = (i: any): number => coGia ? giaTri(i) : i.quantity
        const tongPhan = cacMon.reduce((s: number, i: any) => s + phan(i), 0)
        if (tongPhan > 0) for (const i of cacMon) ghi(ct, r.createdAt, i.productId, { tien: Math.round((tien - vat) * (phan(i) / tongPhan) * quyVe) })

        const theCuaPhieu = theCua.get(r.code) ?? []
        const theNhap = theCuaPhieu.filter(x => x.type === 'return')
        // Phiếu trả ở quầy ghi số theo đơn vị ĐÃ BÁN (1 Thùng = 1) ⇒ số theo đơn vị gốc lấy ở thẻ kho
        const veQuay = loai === 'quay' ? [...theNhap, ...loHu.filter(l => l.ghiChu === ghiChuLoHu(r.code, r.originalInvoice))] : []
        for (const x of veQuay.length ? veQuay : cacMon) ghi(ct, r.createdAt, x.productId, { soLuong: x.quantity })

        for (const x of theNhap) ghi(ct, x.createdAt, x.productId, { nhapLai: x.quantity })
        const daCoThe = new Set(theNhap.map(x => x.productId))
        for (const i of cacMon) {
            // KiotViet: tồn kéo về đã gồm hàng trả dù phiếu không đánh dấu nhập kho
            if (daCoThe.has(i.productId) || !(i.restocked || loai === 'kiotviet')) continue
            ghi(ct, theCuaPhieu.find(x => x.productId === i.productId)?.createdAt ?? r.createdAt, i.productId, { nhapLai: i.quantity })
        }
    }

    // ── Phiếu bán đời cũ: 'returned' mà không có phiếu trả nào ⇒ trả cả phiếu ──
    const traHet: any[] = await prisma.transaction.findMany({
        where: { status: 'returned', AND: [whereChiNhanh(pv), { OR: [{ returnedAt: trongKy }, { returnedAt: null, createdAt: trongKy }] }] },
        select: {
            id: true, receiptNumber: true, total: true, tax: true, returnedAt: true, createdAt: true, customerName: true,
            items: { select: { productId: true, quantity: true, baseQuantity: true, lineTotal: true } },
        },
    })
    const coPhieuTra = await traHangTheoPhieu(prisma, traHet)
    for (const t of traHet) {
        if (coPhieuTra.has(t.id)) continue
        const luc = t.returnedAt ?? t.createdAt
        const ct: ChungTuTra = { ma: t.receiptNumber, khongLapPhieu: true, idBan: t.id, soBan: t.receiptNumber, khach: t.customerName ?? null }
        phieu.push({ ...ct, luc, tien: t.total, vat: t.tax })
        for (const d of t.items) ghi(ct, luc, d.productId, { tien: d.lineTotal, soLuong: d.baseQuantity || d.quantity, nhapLai: d.baseQuantity || d.quantity })
    }

    // ── Giá vốn hiện tại của một đơn vị gốc, y như báo cáo tính cho hàng bán ──
    const nam = (x: { luc: Date }) => x.luc >= tu && x.luc <= den
    const monTrongKy = mon.filter(nam)
    const canGia = [...new Set(monTrongKy.filter(m => m.nhapLai).map(m => m.productId))]
    const hang: any[] = canGia.length ? await prisma.product.findMany({ where: { id: { in: canGia } }, select: { id: true, costPrice: true } }) : []
    const gia = new Map<string, number>(hang.map(p => [p.id, Number(p.costPrice) || 0]))
    return { phieu: phieu.filter(nam), mon: monTrongKy.map(m => ({ ...m, giaVon: m.nhapLai * (gia.get(m.productId) ?? 0) })) }
}
