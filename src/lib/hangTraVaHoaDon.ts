/* ═══════════════════════════════════════════════════════════════════════════════
 *  HÀNG KHÁCH TRẢ VÀ HOÁ ĐƠN ĐIỀU CHỈNH — 31/12/2026, cho tờ khai GTGT và bảng kê bán ra
 *
 *  Đơn đã xuất hoá đơn thì doanh thu và thuế chỉ giảm khi có HOÁ ĐƠN ĐIỀU CHỈNH, vào kỳ của chính tờ đó (Thông tư 91/2026 Điều 10), không phải kỳ
 *  khách trả. Đơn chưa xuất hoá đơn được khai theo phiếu bán nên trừ theo phiếu trả, vào kỳ khách trả.
 * ═══════════════════════════════════════════════════════════════════════════════ */
import { hoaDonCanDieuChinh, tachTu } from '../routes/einvoice'
import { PHIEU_CO_DOANH_THU } from './doanhThuThue'
import { hangTraTrongKy, type PhieuHangTra } from './hangTraTrongKy'
import { theoNgayChungTu } from './soHoKinhDoanh'
import { boTraHetKhongPhieu } from './traHangPhieu'
import { ngayVN } from './vnTime'

/** EInvoice.status của tờ còn hiệu lực */
export const HIEU_LUC = ['SIGNED', 'SENT', 'issued']

export interface XepHangTra {
    /** Đơn không có hoá đơn trong máy ⇒ trừ theo phiếu trả */
    khongHoaDon: PhieuHangTra[]
    /** Đơn có hoá đơn, phiếu trả đã có tờ điều chỉnh ⇒ tờ đó đã giảm rồi */
    daDieuChinh: PhieuHangTra[]
    /** Đơn có hoá đơn mà phiếu trả chưa có tờ điều chỉnh ⇒ chưa được giảm */
    choDieuChinh: PhieuHangTra[]
    /** Trong máy không có phiếu bán gốc: không biết đã khai ở đâu ⇒ không tự trừ */
    khongPhieuBan: PhieuHangTra[]
}

/** Bảng hoá đơn điện tử tạo lười: cửa hàng chưa dùng thì chưa có. */
export async function coBangHoaDon(prisma: any): Promise<boolean> {
    const r: any[] = await prisma.$queryRawUnsafe(`SELECT to_regclass('"EInvoice"') IS NOT NULL AS co`)
    return !!r?.[0]?.co
}

const soTran = (so: unknown) => String(so ?? '').trim().replace(/^0+/, '')

/** Trong các phiếu bán này, phiếu nào có hoá đơn bán còn hiệu lực (kèm số hoá đơn, bỏ số 0 đứng đầu). Gọi sau khi biết bảng hoá đơn đã có. */
async function phieuCoHoaDon(prisma: any, ids: Array<string | null>): Promise<Map<string, string>> {
    const can = [...new Set(ids.filter((x): x is string => !!x))]
    const to: any[] = can.length ? await prisma.eInvoice.findMany({
        where: { transactionId: { in: can }, status: { in: HIEU_LUC }, invoiceType: { notIn: ['ADJUSTMENT', 'RETURN'] } }, select: { transactionId: true, invoiceNumber: true },
    }) : []
    return new Map(to.map(h => [h.transactionId, soTran(h.invoiceNumber)]))
}

/** Hoá đơn điều chỉnh, trả lại còn hiệu lực có ngày trong kỳ. Hai bản ghi cùng số của một phiếu bán là MỘT tờ (như LA_BAN_GHI_LAP ở routes/einvoice).
 *  Gọi sau khi biết bảng hoá đơn đã có. */
async function toGiamTrongKy(prisma: any, tuNgay: string, denNgay: string): Promise<any[]> {
    const to: any[] = await prisma.eInvoice.findMany({
        where: { invoiceType: { in: ['ADJUSTMENT', 'RETURN'] }, status: { in: HIEU_LUC }, invoiceDate: { gte: tuNgay, lte: denNgay } },
        select: {
            transactionId: true, invoiceNumber: true, invoiceSymbol: true, invoiceDate: true, invoiceType: true, adjustReturnCode: true, notes: true,
            buyerName: true, buyerTaxCode: true, totalBeforeVat: true, vatAmount: true,
        },
        orderBy: { createdAt: 'asc' },
    })
    const daCo = new Set<string>()
    return to.filter(h => {
        if (!h.transactionId || !h.invoiceNumber) return true
        const khoa = `${h.transactionId}|${h.invoiceNumber}`
        return !daCo.has(khoa) && !!daCo.add(khoa)
    })
}

/** Tờ điều chỉnh `h` có lập cho phiếu trả `ma` không (một tờ gộp nhiều phiếu trả thì các mã nằm trong ghi chú). */
const toCuaPhieuTra = (h: any, ma: string) => h.adjustReturnCode ? h.adjustReturnCode === ma : tachTu(h.notes).includes(ma)

/** Xếp phiếu trả theo tình trạng hoá đơn. Luật «đã có tờ điều chỉnh riêng chưa» là của hoaDonCanDieuChinh, để khớp trang Cần điều chỉnh. */
export async function xepTheoHoaDon(prisma: any, phieu: PhieuHangTra[]): Promise<XepHangTra> {
    const kq: XepHangTra = { khongHoaDon: [], daDieuChinh: [], choDieuChinh: [], khongPhieuBan: phieu.filter(p => !p.idBan) }
    const coGoc = phieu.filter(p => p.idBan)
    if (!coGoc.length) return kq
    if (!await coBangHoaDon(prisma)) return { ...kq, khongHoaDon: coGoc }
    const coHoaDon = await phieuCoHoaDon(prisma, coGoc.map(p => p.idBan))
    const canXet = coGoc.filter(p => coHoaDon.has(p.idBan!))
    const cho = new Set<string>(canXet.length ? (await hoaDonCanDieuChinh(prisma, canXet.map(p => p.ma))).items.map((x: any) => x.returnCode) : [])
    for (const p of coGoc) {
        if (!coHoaDon.has(p.idBan!)) kq.khongHoaDon.push(p)
        else (p.khongLapPhieu || cho.has(p.ma) ? kq.choDieuChinh : kq.daDieuChinh).push(p)
    }
    return kq
}

/** Phần chỉ có ở MỘT bên khi so sổ với hoá đơn (hoặc tờ khai) của cùng một kỳ */
export interface LechKyHangTra {
    /** Sổ đã giảm, hoá đơn chưa: trong kỳ không có tờ điều chỉnh của lần trả này, hoặc trong máy không có phiếu bán gốc */
    chuaCoTo: PhieuHangTra[]
    /** Sổ đã giảm, bên hoá đơn không có gì để giảm: đơn bán từ kỳ trước, không có hoá đơn (tờ khai thì đã trừ rồi) */
    banKyTruoc: PhieuHangTra[]
    /** Hoá đơn đã giảm, sổ không giảm ở kỳ này: tờ điều chỉnh của hàng đã trả từ kỳ khác */
    toKyKhac: any[]
    /** Nằm trong chuaCoTo: tới giờ vẫn chưa có tờ điều chỉnh nào */
    choDieuChinh: PhieuHangTra[]
}

/**
 * HÀNG TRẢ VÀ TỜ ĐIỀU CHỈNH KHÔNG CÙNG KỲ. Sổ giảm ở ngày khách trả, hoá đơn giảm ở ngày lập tờ điều chỉnh. Cứ thế mà trừ hai bên cho nhau thì tháng khách
 * trả bị nói là «hoá đơn vượt sổ», tháng lập tờ điều chỉnh bị nói là «còn bán chưa xuất hoá đơn», trong khi cửa hàng làm đúng cả hai việc.
 * `phieu` = hàng trả trong kỳ; `hoaDon` = hoá đơn còn hiệu lực có ngày trong kỳ; `banTrongKy` = phiếu bán này có thuộc kỳ không.
 */
export async function lechKyHangTra(prisma: any, phieu: PhieuHangTra[], hoaDon: any[], banTrongKy: (id: string | null) => boolean): Promise<LechKyHangTra> {
    const laTo = (h: any) => ['ADJUSTMENT', 'RETURN'].includes(String(h.invoiceType || '').toUpperCase())
    const phieuCua = (ds: any[]) => new Set(ds.map(h => h.transactionId).filter(Boolean))
    const to = hoaDon.filter(laTo), coTo = phieuCua(to), coHoaDonBan = phieuCua(hoaDon.filter(h => !laTo(h))), daTra = new Set(phieu.map(p => p.idBan))
    const xep = await xepTheoHoaDon(prisma, phieu)
    return {
        chuaCoTo: [...xep.choDieuChinh, ...xep.daDieuChinh.filter(p => !coTo.has(p.idBan)), ...xep.khongPhieuBan],
        banKyTruoc: xep.khongHoaDon.filter(p => !banTrongKy(p.idBan)),
        // Tờ điều chỉnh vì HUỶ phiếu: hoá đơn bán cùng kỳ thì hai tờ tự trừ nhau, chỉ để riêng khi hoá đơn bán nằm ở kỳ khác
        toKyKhac: to.filter(h => h.transactionId && !daTra.has(h.transactionId) && !coHoaDonBan.has(h.transactionId)),
        choDieuChinh: xep.choDieuChinh,
    }
}

/** Cộng các số này vào phía SỔ trước khi so với tờ khai (`toKhai`, `thue` = thuế đầu ra) hoặc với hoá đơn (`hoaDon`). Doanh thu chưa thuế. */
export function tienLechKy(l: LechKyHangTra | null): { toKhai: number; hoaDon: number; thue: number } {
    const tong = (ds: PhieuHangTra[], f: (p: PhieuHangTra) => number) => ds.reduce((s, p) => s + f(p), 0)
    // Tờ điều chỉnh lưu số ÂM, tờ trả lại lưu số dương
    const to = (cot: string) => l!.toKyKhac.reduce((s: number, h: any) => s + (String(h.invoiceType).toUpperCase() === 'RETURN' ? -1 : 1) * (Number(h[cot]) || 0), 0)
    if (!l) return { toKhai: 0, hoaDon: 0, thue: 0 }
    const toKhai = tong(l.chuaCoTo, p => p.tien - p.vat) + to('totalBeforeVat')
    return { toKhai, hoaDon: toKhai + tong(l.banKyTruoc, p => p.tien - p.vat), thue: tong(l.chuaCoTo, p => p.vat) + to('vatAmount') }
}

export interface ToDieuChinhTra { so: string | null; kyHieu: string | null; ngay: string }
/** Mã phiếu trả → tờ hoá đơn điều chỉnh đã lập cho nó (một tờ gộp nhiều phiếu trả thì các mã nằm trong ghi chú). */
export async function hoaDonDieuChinhCua(prisma: any, phieu: Array<{ ma: string; idBan: string | null }>): Promise<Map<string, ToDieuChinhTra>> {
    const kq = new Map<string, ToDieuChinhTra>()
    const ids = [...new Set(phieu.map(p => p.idBan).filter((x): x is string => !!x))]
    if (!ids.length || !await coBangHoaDon(prisma)) return kq
    const to: any[] = await prisma.eInvoice.findMany({
        where: { transactionId: { in: ids }, status: { in: HIEU_LUC }, invoiceType: 'ADJUSTMENT' },
        select: { transactionId: true, invoiceNumber: true, invoiceSymbol: true, invoiceDate: true, adjustReturnCode: true, notes: true },
        orderBy: { createdAt: 'asc' },
    })
    for (const p of phieu) {
        const h = to.find(x => x.transactionId === p.idBan && toCuaPhieuTra(x, p.ma))
        if (h) kq.set(p.ma, { so: h.invoiceNumber ?? null, kyHieu: h.invoiceSymbol ?? null, ngay: h.invoiceDate })
    }
    return kq
}

export interface ThueHangTra {
    /** Bút thuế RETVAT- (và bút đảo khi huỷ phiếu trả) của đơn không có hoá đơn trong máy ⇒ tờ khai giảm vào kỳ khách trả, như sổ. `thue` âm = giảm. */
    theoPhieu: Array<{ ma: string; ngay: any; khach: string; thue: number }>
    /** Sổ đã giảm ở kỳ khách trả mà tờ khai chưa được giảm theo ngày đó, vì đơn đã xuất hoá đơn ⇒ cộng lại vào số trên sổ */
    congLai: number
    /** Tờ điều chỉnh, trả lại có ngày trong kỳ, của phiếu bán còn tính doanh thu. `ma` = các phiếu trả nó lập cho (trống = điều chỉnh vì việc khác); tiền âm = giảm. */
    to: Array<{ ma: string[]; laTraLai: boolean; soBan: string; so: string | null; kyHieu: string | null; ngay: string; khach: string; mst: string; tien: number; thue: number }>
}

/** Thuế đầu ra của hàng khách trả trên TỜ KHAI một kỳ, để từ số trên sổ (giảm ngay ngày trả) ra số được khai. Bảng kê bán ra và chỉ tiêu [35] dùng chung. */
export async function thueHangTra(prisma: any, ky: { gte: string; lte: string }): Promise<ThueHangTra> {
    const but: any[] = await prisma.journalEntry.findMany({
        where: { date: { gte: ky.gte, lte: ky.lte }, OR: ['RETVAT-', 'VOID-RETVAT-', 'REV-RETVAT-'].map(d => ({ reference: { startsWith: d } })) },
        select: { date: true, reference: true, debitAccount: true, amount: true },
    })
    const maTra = (ref: string) => ref.replace(/^.*?RETVAT-/, '')
    const phieuTra = new Map<string, any>((but.length ? await prisma.returnOrder.findMany({
        where: { code: { in: [...new Set(but.map(e => maTra(e.reference)))] } }, select: { code: true, customerName: true, transactionId: true },
    }) : []).map((r: any) => [r.code, r]))
    const so = but.map(e => {
        const ma = maTra(e.reference), r = phieuTra.get(ma)
        return { ma, ngay: e.date, khach: r?.customerName || '', idBan: r?.transactionId ?? null, thue: (String(e.debitAccount).startsWith('3331') ? -1 : 1) * (Number(e.amount) || 0) }
    })
    if (!await coBangHoaDon(prisma)) return { theoPhieu: so, congLai: 0, to: [] }
    const to = await toGiamTrongKy(prisma, ky.gte, ky.lte)
    const coHoaDon = await phieuCoHoaDon(prisma, [...so.map(x => x.idBan), ...to.map(h => h.transactionId)])
    const theoHoaDon = (x: { idBan: string | null }) => !!x.idBan && coHoaDon.has(x.idBan)

    // Phiếu bán đã huỷ không nằm trên bảng kê, và sổ có bút đảo riêng lúc huỷ ⇒ tờ điều chỉnh vì huỷ phiếu không trừ thêm lần nữa
    const ids = [...new Set(to.map(h => h.transactionId).filter(id => coHoaDon.has(id)))]
    const ban = new Map((ids.length ? await boTraHetKhongPhieu<any>(prisma, await prisma.transaction.findMany({
        where: { id: { in: ids }, status: { in: PHIEU_CO_DOANH_THU } }, select: { id: true, receiptNumber: true, status: true },
    })) : []).map(t => [t.id, t.receiptNumber]))
    const cua: any[] = ban.size ? await prisma.returnOrder.findMany({ where: { transactionId: { in: [...ban.keys()] } }, select: { code: true, transactionId: true } }) : []
    const cacTo = to.filter(h => ban.has(h.transactionId)).map(h => {
        const dau = h.invoiceType === 'RETURN' ? -1 : 1   // tờ điều chỉnh lưu số ÂM, tờ trả lại lưu số dương
        return {
            ma: cua.filter(r => r.transactionId === h.transactionId && toCuaPhieuTra(h, r.code)).map(r => r.code), laTraLai: dau < 0, soBan: ban.get(h.transactionId)!,
            so: h.invoiceNumber || null, kyHieu: h.invoiceSymbol || null, ngay: h.invoiceDate, khach: h.buyerName || '', mst: h.buyerTaxCode || '',
            tien: dau * (Number(h.totalBeforeVat) || 0), thue: dau * (Number(h.vatAmount) || 0), soGoc: coHoaDon.get(h.transactionId)!,
        }
    })
    // Tờ không vì phiếu trả nào thì sổ chỉ có khi kế toán tự ghi ở Thuế → Hoá đơn điều chỉnh (bút HDDC-): phần đó đã nằm trong số trên sổ, không trừ lần nữa
    const daGhiSo = new Set<string>((cacTo.some(h => !h.ma.length) ? await prisma.adjustmentInvoice.findMany({
        where: { status: 'approved', type: { in: ['increase', 'decrease'] } }, select: { originalInvoiceNumber: true },
    }) : []).map((a: any) => soTran(a.originalInvoiceNumber)))
    return {
        theoPhieu: so.filter(x => !theoHoaDon(x)),
        congLai: so.reduce((s, x) => s - (theoHoaDon(x) ? x.thue : 0), 0),
        to: cacTo.filter(h => h.ma.length || !daGhiSo.has(h.soGoc)).map(({ soGoc, ...h }) => h),
    }
}

export interface KhoanTruKhiKhai {
    /** Mã phiếu trả; tờ điều chỉnh gộp nhiều phiếu trả thì là số hoá đơn */
    ma: string
    ngay: string
    /** Số dương, gồm thuế `vat` */
    tien: number
    vat: number
    idBan: string | null
    soBan: string | null
    khach: string | null
    soHoaDon: string | null
    /** Phiếu bán gốc nằm trong chính kỳ này ⇒ chỉ trừ khi phiếu đó được chọn khai */
    trongKy: boolean
}

/**
 * Lập tờ khai từ DANH SÁCH PHIẾU ĐƯỢC CHỌN (hộp lập tờ khai trên web luôn đi đường này): phải trừ thêm những gì, và còn bao nhiêu hàng trả chưa trừ được.
 *  - Hộ kinh doanh: mọi hàng khách trả trong kỳ.
 *  - Công ty: hoá đơn điều chỉnh có ngày trong kỳ, và hàng trả của phiếu trong kỳ mà máy không có hoá đơn. Hàng trả của đơn kỳ trước chưa có hoá đơn
 *    thì để lại ở `chuaTru`: đường chọn phiếu chỉ khai đơn đã xuất hoá đơn, nên đơn đó chưa chắc đã được khai.
 */
export async function hangTraKhiKhai(prisma: any, congTy: boolean, ky: { startDate: Date; endDate: Date; tuNgay: string; denNgay: string }): Promise<{ tru: KhoanTruKhiKhai[]; chuaTru: { so: number; tien: number; vat: number } }> {
    const { phieu } = await hangTraTrongKy(prisma, ky.startDate, ky.endDate)
    const thanhKhoan = (p: PhieuHangTra): KhoanTruKhiKhai => ({
        ma: p.ma, ngay: ngayVN(p.luc), tien: p.tien, vat: p.vat, idBan: p.idBan, soBan: p.soBan, khach: p.khach, soHoaDon: null, trongKy: false,
    })
    const tru: KhoanTruKhiKhai[] = []
    let chuaTru: PhieuHangTra[] = []
    if (congTy) {
        const xep = await xepTheoHoaDon(prisma, phieu)
        for (const h of await coBangHoaDon(prisma) ? await toGiamTrongKy(prisma, ky.tuNgay, ky.denNgay) : []) {
            const dau = h.invoiceType === 'RETURN' ? 1 : -1   // tờ điều chỉnh lưu số ÂM, tờ trả lại lưu số dương
            const vat = dau * (Number(h.vatAmount) || 0)
            tru.push({
                ma: h.adjustReturnCode || h.invoiceNumber || '', ngay: h.invoiceDate, tien: dau * (Number(h.totalBeforeVat) || 0) + vat, vat,
                idBan: h.transactionId ?? null, soBan: null, khach: h.buyerName ?? null, soHoaDon: h.invoiceNumber ?? null, trongKy: false,
            })
        }
        tru.push(...xep.khongHoaDon.map(thanhKhoan))
        chuaTru = [...xep.choDieuChinh, ...xep.khongPhieuBan]
    } else tru.push(...phieu.map(thanhKhoan))

    const ids = [...new Set(tru.map(x => x.idBan).filter((x): x is string => !!x))]
    const banTrongKy = new Map<string, string>((ids.length ? await prisma.transaction.findMany({
        where: { id: { in: ids }, ...theoNgayChungTu({ gte: ky.startDate, lte: ky.endDate }) }, select: { id: true, receiptNumber: true },
    }) : []).map((t: any) => [t.id, t.receiptNumber]))
    for (const x of tru) if (x.idBan && banTrongKy.has(x.idBan)) { x.trongKy = true; x.soBan = banTrongKy.get(x.idBan)! }
    const giu = congTy ? tru.filter(x => x.soHoaDon || x.trongKy) : tru
    const boLai = new Set(tru.filter(x => !giu.includes(x)).map(x => x.ma))
    chuaTru.push(...phieu.filter(p => boLai.has(p.ma)))
    return { tru: giu, chuaTru: { so: chuaTru.length, tien: chuaTru.reduce((s, p) => s + p.tien, 0), vat: chuaTru.reduce((s, p) => s + p.vat, 0) } }
}

/** Câu nói kèm số doanh thu khi còn hàng trả chưa được trừ ('' khi không có). */
export const cauChuaTru = (tienChuaThue: number) => tienChuaThue > 0
    ? `Còn ${Math.round(tienChuaThue).toLocaleString('vi-VN')}đ hàng khách trả, giảm giá sau bán chưa trừ vì chưa có hoá đơn điều chỉnh — lập ở Hoá Đơn Điện Tử → Cần điều chỉnh, tờ điều chỉnh lập ngày nào thì trừ vào kỳ đó`
    : ''
