// ─────────────────────────────────────────────────────────────────────────────
//  BẢNG KÊ MUA VÀO / BÁN RA đi kèm tờ khai 01/GTGT (20/12/2026)
//
//  Chỉ kê thứ CÓ trên chứng từ. Bản trước nhân thuế suất mặc định 10% lên mọi phiếu nhập: phiếu không có hoá đơn cũng ra tiền thuế đầu
//  vào, cột «Số HĐ» hiện mã phiếu nhập. Kỳ cắt theo ngày bấm máy thay vì ngày chứng từ, và đọc hỏng thì trả bảng rỗng như thể kỳ đó
//  không mua bán gì. Nay tiền thuế là số ghi trên chứng từ (chưa ghi thì null), phiếu chưa có hoá đơn vẫn nằm trong bảng nhưng đếm
//  riêng, kỳ cắt như sổ kế toán, đọc hỏng thì NÉM để route trả 500.
// ─────────────────────────────────────────────────────────────────────────────

import { resolvePeriod } from './toKhaiGtgt'
import { mocNgayLoc } from './vnTime'
import { docTheoLo, theoNgayChungTu } from './soHoKinhDoanh'
import { TRANG_THAI_BAN } from './sucKhoeTaiChinhKhach'
import { docHoaDonTraNcc, docPhieuTraChoHoaDon } from './traHangNcc'
import { boTraHetKhongPhieu, laPhieuGiamGia } from './traHangPhieu'
import { PHIEU_CO_DOANH_THU } from './doanhThuThue'
import { hangTraTrongKy } from './hangTraTrongKy'
import { hoaDonDieuChinhCua, xepTheoHoaDon } from './hangTraVaHoaDon'

const r0 = (v: unknown) => Math.round(Number(v) || 0)
const chu = (v: unknown) => String(v ?? '').trim()

export interface TongBangKe { count: number; goodsValue: number; vatAmount: number }
const tong = (ds: { goodsValue: number; vatAmount: number | null }[]): TongBangKe => ({
    count: ds.length,
    goodsValue: ds.reduce((s, r) => s + r.goodsValue, 0),
    vatAmount: ds.reduce((s, r) => s + (r.vatAmount ?? 0), 0),
})

/** Thuế suất suy ngược từ tiền thuế. Chỉ nhận đúng mức 5 / 8 / 10%; hoá đơn gộp nhiều mức, hoặc chưa ghi tiền thuế, thì null. */
function suyThueSuat(giaTri: number, thue: number | null): number | null {
    if (!thue || !giaTri) return null
    const tyLe = thue / giaTri * 100
    return [5, 8, 10].find(muc => Math.abs(tyLe - muc) < 0.1) ?? null
}

function ky(q: any) {
    const p = resolvePeriod(q)
    return { p, khoang: { gte: mocNgayLoc(p.gte, 'dau'), lte: mocNgayLoc(p.lte, 'cuoi') } }
}
const theoNgay = (a: { date: unknown }, b: { date: unknown }) => new Date(a.date as any).getTime() - new Date(b.date as any).getTime()

// ─── MUA VÀO ─────────────────────────────────────────────────────────────────

export interface DongMuaVao {
    /** import = phiếu nhập · import-return = hoá đơn điều chỉnh giảm của NCC khi trả hàng (ghi âm) · expense = phiếu chi có hoá đơn · platform-fee = hoá đơn phí sàn nhập ở sổ */
    kind: 'import' | 'import-return' | 'expense' | 'platform-fee'
    /** Chứng từ trên Kengi (mã phiếu nhập, nội dung phiếu chi) */
    documentNo: string
    invoiceNo: string | null
    invoiceSymbol: string | null
    date: Date | string
    supplierName: string
    supplierTaxCode: string
    /** Giá trị chưa thuế */
    goodsValue: number
    vatRate: number | null
    /** null = chứng từ chưa ghi tiền thuế */
    vatAmount: number | null
    hasInvoice: boolean
}

/** Cùng các nguồn đưa thuế đầu vào vào sổ: phiếu nhập, phiếu chi, hoá đơn phí sàn (Nợ 133), hoá đơn điều chỉnh khi trả hàng NCC (Có 133) ⇒ tổng tiền
 *  thuế ở đây khớp chỉ tiêu [25]. */
export async function bangKeMuaVao(prisma: any, q: any) {
    const { p, khoang } = ky(q)

    const nhap = await docTheoLo(prisma.importReceipt, { status: 'completed', AND: [theoNgayChungTu(khoang)] }, {
        code: true, supplierId: true, supplierName: true, totalCost: true, totalDiscount: true, vatAmount: true,
        hasVatInvoice: true, vatInvoiceNo: true, transactionDate: true, createdAt: true,
    })
    const traNcc = await docHoaDonTraNcc(prisma, { start: khoang.gte, end: khoang.lte })
    const maNcc = [...new Set([...nhap, ...traNcc].map(r => r.supplierId).filter(Boolean))]
    const ncc = new Map<string, any>((maNcc.length
        ? await prisma.supplier.findMany({ where: { id: { in: maNcc } }, select: { id: true, name: true, taxCode: true } })
        : []).map((s: any) => [s.id, s]))

    const rows: DongMuaVao[] = nhap.map(r => {
        const giaTri = r0(r.totalCost) - r0(r.totalDiscount), thue = r0(r.vatAmount) > 0 ? r0(r.vatAmount) : null
        const nha = ncc.get(r.supplierId)
        return {
            kind: 'import', documentNo: r.code, invoiceNo: chu(r.vatInvoiceNo) || null, invoiceSymbol: null,
            date: r.transactionDate || r.createdAt,
            supplierName: r.supplierName || nha?.name || '', supplierTaxCode: nha?.taxCode || '',
            goodsValue: giaTri, vatRate: suyThueSuat(giaTri, thue), vatAmount: thue,
            hasInvoice: !!(r.hasVatInvoice || chu(r.vatInvoiceNo)),
        }
    })

    /* Trả hàng NCC: kê ÂM theo tờ hoá đơn điều chỉnh NCC lập khi nhận lại hàng, vào kỳ của CHÍNH tờ đó (Thông tư 91/2026 Điều 10), không phải kỳ
     * trả hàng. Phiếu trả chưa có tờ này thì chưa giảm đồng nào — đếm riêng ở waitingReturnInvoice. */
    for (const t of traNcc) {
        const giaTri = r0(t.hdDieuChinhTien), thue = r0(t.hdDieuChinhThue), nha = ncc.get(t.supplierId)
        rows.push({
            kind: 'import-return', documentNo: t.code, invoiceNo: chu(t.hdDieuChinhSo) || null, invoiceSymbol: chu(t.hdDieuChinhKyHieu) || null,
            date: t.hdDieuChinhNgay, supplierName: t.supplierName || nha?.name || '', supplierTaxCode: nha?.taxCode || '',
            goodsValue: 0 - giaTri, vatRate: suyThueSuat(giaTri, thue), vatAmount: 0 - thue, hasInvoice: true,
        })
    }

    // Trả tiền nhà cung cấp không kê: hoá đơn của khoản đó đã nằm ở phiếu nhập. Expense.amount là số đã chi, GỒM thuế.
    const chi = await docTheoLo(prisma.expense, {
        status: 'active', category: { not: 'supplier_payment' }, date: khoang,
        OR: [{ vatAmount: { gt: 0 } }, { invoiceNo: { not: null } }],
    }, {
        description: true, amount: true, vatAmount: true, invoiceNo: true, invoiceSymbol: true, invoiceDate: true,
        supplierName: true, supplierTaxCode: true, date: true,
    })
    for (const c of chi) {
        const thue = r0(c.vatAmount) > 0 ? r0(c.vatAmount) : null
        if (thue === null && !chu(c.invoiceNo)) continue
        const giaTri = r0(c.amount) - (thue ?? 0)
        rows.push({
            kind: 'expense', documentNo: c.description || 'Phiếu chi', invoiceNo: chu(c.invoiceNo) || null, invoiceSymbol: chu(c.invoiceSymbol) || null,
            date: c.invoiceDate || c.date, supplierName: c.supplierName || '', supplierTaxCode: c.supplierTaxCode || '',
            goodsValue: giaTri, vatRate: suyThueSuat(giaTri, thue), vatAmount: thue, hasInvoice: !!chu(c.invoiceNo),
        })
    }

    // Hoá đơn phí sàn chỉ sống trong sổ: PFEEINV-<sàn>-<kỳ | số HĐ> là tiền phí, PFEEINV-VAT-… là thuế của chính tờ đó.
    const phiSan: any[] = await prisma.journalEntry.findMany({
        where: { referenceType: 'platform-fee-invoice', date: { gte: p.gte, lte: p.lte } },
        select: { date: true, description: true, amount: true, reference: true },
    })
    for (const e of phiSan.filter(x => !String(x.reference).startsWith('PFEEINV-VAT-'))) {
        const thue = r0(phiSan.find(x => x.reference === String(e.reference).replace('PFEEINV-', 'PFEEINV-VAT-'))?.amount) || null
        rows.push({
            kind: 'platform-fee', documentNo: e.description, invoiceNo: / - HĐ (.+)$/.exec(e.description || '')?.[1] ?? null, invoiceSymbol: null,
            date: e.date, supplierName: /^Phí sàn (.+?) kỳ /.exec(e.description || '')?.[1] ?? '', supplierTaxCode: '',
            goodsValue: r0(e.amount), vatRate: suyThueSuat(r0(e.amount), thue), vatAmount: thue, hasInvoice: true,
        })
    }

    rows.sort(theoNgay)
    const duaVaoToKhai = rows.filter(r => r.hasInvoice || r.vatAmount !== null)
    const choHoaDonTra = await docPhieuTraChoHoaDon(prisma, { den: khoang.lte })
    return {
        form: '01-2/GTGT',
        title: 'Bảng kê hóa đơn, chứng từ hàng hóa, dịch vụ mua vào',
        period: p.period,
        rows,
        totals: {
            ...tong(rows),
            /** Phần đưa vào [23], [24]: có hoá đơn, hoặc đã ghi tiền thuế vào sổ */
            invoiced: tong(duaVaoToKhai),
            /** Phiếu chưa gắn hoá đơn đầu vào */
            missingInvoice: tong(rows.filter(r => !r.hasInvoice && r.vatAmount === null)),
            /** Có hoá đơn nhưng chưa ghi tiền thuế */
            missingVat: tong(duaVaoToKhai.filter(r => r.vatAmount === null)),
            /** Phiếu trả hàng NCC tới hết kỳ mà NCC chưa gửi hoá đơn điều chỉnh ⇒ thuế đầu vào chưa giảm phần này */
            waitingReturnInvoice: tong(choHoaDonTra.map(c => ({ goodsValue: r0(c.giaTri), vatAmount: r0(c.thue) }))),
        },
    }
}

// ─── BÁN RA ──────────────────────────────────────────────────────────────────

export interface DongBanRa {
    /** sale = phiếu bán · return = khách trả hàng có hoàn thuế (ghi âm, kèm số hoá đơn điều chỉnh nếu đã lập) · adjustment = hoá đơn điều chỉnh đã duyệt */
    kind: 'sale' | 'return' | 'adjustment'
    /** Dòng 'return' này là giảm giá sau bán (phiếu GG-), khách không trả hàng */
    giamGia?: boolean
    documentNo: string
    invoiceNo: string | null
    invoiceSymbol: string | null
    date: Date | string
    customerName: string
    customerTaxCode: string
    goodsValue: number
    vatRate: number | null
    vatAmount: number
}

/** Hoá đơn điện tử còn hiệu lực của từng phiếu bán. Bảng này tạo lười: cửa hàng chưa dùng hoá đơn điện tử thì chưa có bảng. */
async function hoaDonTheoPhieu(prisma: any, ids: string[]): Promise<Map<string, any>> {
    const ra = new Map<string, any>()
    if (!ids.length) return ra
    const [doBang]: any[] = await prisma.$queryRawUnsafe(`SELECT to_regclass('"EInvoice"') IS NOT NULL AS co`)
    if (!doBang?.co) return ra
    for (let i = 0; i < ids.length; i += 1000) {
        const lo: any[] = await prisma.eInvoice.findMany({
            where: { transactionId: { in: ids.slice(i, i + 1000) }, status: { in: ['SENT', 'SIGNED'] }, invoiceType: { in: ['SALE', 'REPLACEMENT'] } },
            select: {
                transactionId: true, invoiceNumber: true, invoiceSymbol: true, buyerName: true, buyerTaxCode: true,
                totalBeforeVat: true, vatAmount: true, totalAmount: true,
            },
            orderBy: { createdAt: 'asc' },
        })
        for (const h of lo) ra.set(h.transactionId, h) // bản lập sau thay bản trước
    }
    return ra
}

export async function bangKeBanRa(prisma: any, q: any) {
    const { p, khoang } = ky(q)
    const trongKy = { status: { in: [...TRANG_THAI_BAN] }, AND: [theoNgayChungTu(khoang)] }

    // Phiếu khách trả hết ('returned') vẫn kê ở ngày bán, hàng trả là dòng âm ở ngày trả (31/12/2026). Phiếu trả hết đời cũ không có phiếu trả thì sổ
    // không ghi bút giảm nào ⇒ bỏ cả hai vế.
    const phieu = await boTraHetKhongPhieu<any>(prisma, await docTheoLo(prisma.transaction, {
        ...trongKy, status: { in: PHIEU_CO_DOANH_THU }, OR: [{ tax: { gt: 0 } }, { vatStatus: 'issued' }],
    }, {
        receiptNumber: true, status: true, vatInvoiceNumber: true, customerName: true, tax: true, total: true, transactionDate: true, createdAt: true,
    }))
    const hoaDon = await hoaDonTheoPhieu(prisma, phieu.map(t => t.id))
    const rows: DongBanRa[] = phieu.map(t => {
        // Có tờ hoá đơn thì kê đúng số trên tờ đó (đơn MII: giá người mua trả, không phải tiền sàn mua trả cửa hàng).
        const h = hoaDon.get(t.id), theoHoaDon = h && r0(h.totalAmount) !== 0
        const giaTri = theoHoaDon ? r0(h.totalBeforeVat) : r0((t.total || 0) - (t.tax || 0))
        const thue = theoHoaDon ? r0(h.vatAmount) : r0(t.tax)
        return {
            kind: 'sale', documentNo: t.receiptNumber,
            invoiceNo: chu(h?.invoiceNumber) || chu(t.vatInvoiceNumber) || null, invoiceSymbol: chu(h?.invoiceSymbol) || null,
            date: t.transactionDate || t.createdAt,
            customerName: h?.buyerName || t.customerName || 'Khách lẻ', customerTaxCode: h?.buyerTaxCode || '',
            goodsValue: giaTri, vatRate: suyThueSuat(giaTri, thue), vatAmount: thue,
        }
    })

    // Khách trả hàng: lấy từ sổ vì thuế được giảm chỉ ghi ở bút RETVAT- (bút đảo khi huỷ phiếu trả thì cộng lại).
    const traHang: any[] = await prisma.journalEntry.findMany({
        where: { date: { gte: p.gte, lte: p.lte }, OR: ['RETVAT-', 'VOID-RETVAT-', 'REV-RETVAT-'].map(d => ({ reference: { startsWith: d } })) },
        select: { date: true, reference: true, debitAccount: true, amount: true },
    })
    if (traHang.length) {
        const maTra = (ref: string) => ref.replace(/^.*?RETVAT-/, '')
        const tienHang = new Map<string, number>((await prisma.journalEntry.findMany({
            where: { reference: { in: traHang.map(e => `RET-${maTra(e.reference)}`) } }, select: { reference: true, amount: true },
        })).map((e: any) => [e.reference, r0(e.amount)]))
        const phieuTra = new Map<string, any>((await prisma.returnOrder.findMany({
            where: { code: { in: traHang.map(e => maTra(e.reference)) } }, select: { code: true, customerName: true, transactionId: true },
        })).map((r: any) => [r.code, r]))
        const toDieuChinh = await hoaDonDieuChinhCua(prisma, [...phieuTra.values()].map(r => ({ ma: r.code, idBan: r.transactionId })))
        for (const e of traHang) {
            const ma = maTra(e.reference), dau = String(e.debitAccount).startsWith('3331') ? -1 : 1
            const giaTri = dau * (tienHang.get(`RET-${ma}`) ?? 0), thue = dau * r0(e.amount), to = dau < 0 ? toDieuChinh.get(ma) : undefined
            rows.push({
                kind: 'return', ...(laPhieuGiamGia(ma) && { giamGia: true }), documentNo: ma, invoiceNo: chu(to?.so) || null, invoiceSymbol: chu(to?.kyHieu) || null, date: e.date,
                customerName: phieuTra.get(ma)?.customerName || '', customerTaxCode: '',
                goodsValue: giaTri, vatRate: suyThueSuat(giaTri, thue), vatAmount: thue,
            })
        }
    }

    const dieuChinh: any[] = await prisma.adjustmentInvoice.findMany({
        where: { status: 'approved', type: { in: ['increase', 'decrease'] }, adjustmentDate: { gte: p.gte, lte: p.lte } },
        select: { code: true, adjustmentDate: true, buyerName: true, buyerTaxCode: true, subtotal: true, vatAmount: true },
    })
    for (const a of dieuChinh) rows.push({
        kind: 'adjustment', documentNo: a.code, invoiceNo: null, invoiceSymbol: null, date: a.adjustmentDate,
        customerName: a.buyerName || '', customerTaxCode: a.buyerTaxCode || '',
        goodsValue: r0(a.subtotal), vatRate: suyThueSuat(r0(a.subtotal), r0(a.vatAmount)), vatAmount: r0(a.vatAmount),
    })

    // Phiếu bán không có thuế mà cũng chưa xuất hoá đơn: không vào bảng kê, nhưng phải nói ra kẻo [34] bằng 0 trông như không bán gì.
    const dkChua = { ...trongKy, tax: { lte: 0 }, vatStatus: { not: 'issued' }, total: { gt: 0 } }
    const chua = await prisma.transaction.aggregate({ where: dkChua, _sum: { total: true }, _count: { _all: true } })
    const hangTra = await xepTheoHoaDon(prisma, (await hangTraTrongKy(prisma, khoang.gte, khoang.lte)).phieu)
    const idTra = [...new Set(hangTra.khongHoaDon.map(x => x.idBan!))]
    const chuaCoTra = new Set<string>((idTra.length ? await prisma.transaction.findMany({ where: { ...dkChua, id: { in: idTra } }, select: { id: true } }) : []).map((t: any) => t.id))
    const daTraCuaChua = hangTra.khongHoaDon.reduce((s, x) => s + (chuaCoTra.has(x.idBan!) ? x.tien : 0), 0)

    rows.sort(theoNgay)
    return {
        form: '01-1/GTGT',
        title: 'Bảng kê hóa đơn, chứng từ hàng hóa, dịch vụ bán ra',
        period: p.period,
        rows,
        totals: {
            ...tong(rows),
            missingInvoice: { count: chua._count._all, goodsValue: r0((chua._sum.total || 0) - daTraCuaChua) },
            /** Khách trả trong kỳ mà hoá đơn bán chưa được điều chỉnh ⇒ chưa đủ chứng từ để giảm thuế đầu ra phần này */
            waitingReturnInvoice: tong(hangTra.choDieuChinh.map(x => ({ goodsValue: r0(x.tien - x.vat), vatAmount: r0(x.vat) }))),
        },
    }
}
