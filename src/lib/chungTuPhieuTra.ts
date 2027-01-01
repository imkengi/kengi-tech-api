/* ═══════════════════════════════════════════════════════════════════════════════
 *  CHỨNG TỪ ĐI KÈM PHIẾU TRẢ — 01/01/2027, CHỈ ĐỌC
 *
 *  Chủ shop: «xem trả hàng, link với hoá đơn rồi các chứng từ đi kèm với các phiếu chưa». Phiếu trả chỉ mang số phiếu bán bằng chữ; hoá đơn điện tử, tờ
 *  điều chỉnh, tiền hoàn, bút toán, thẻ kho, lô hàng hư nằm ở sáu bảng, mỗi bảng nối về phiếu trả một kiểu. Gom lại ở đây cho mọi màn hình dùng chung.
 *
 *  Phần nào đọc hỏng thì phần đó là null và có tên trong `khongDocDuoc`: «không đọc được» không bao giờ được hiện thành «chưa có hoá đơn điều chỉnh».
 *  Phiếu nào còn chờ điều chỉnh là do hoaDonCanDieuChinh trả lời, để không nói khác trang Hoá Đơn Điện Tử › Cần điều chỉnh.
 * ═══════════════════════════════════════════════════════════════════════════════ */
import { hoaDonCanDieuChinh, LE_LAM_TRON, maPhieuTraCua, tachTu } from '../routes/einvoice'
import { refsOfReturn, refsOfSupplierReturn } from './autoJournalPurchase'
import { LY_DO_HOAN_KHO, LY_DO_TRU_LAI_HOAN, TIEN_TO_BUT_TOAN_PHIEU } from './donHoanTienSan'
import { moTaLoi } from './gomLoi'
import { ghiChuLoHu } from './hangHuKhachTra'
import { soPhieuBan } from './hangTraTrongKy'
import { coBangHoaDon, HIEU_LUC } from './hangTraVaHoaDon'
import { tienHoanKhach } from './tienHoanKhach'
import { daHoanChoKhach, PHIEU_TRA_KHONG_TINH, tiktokChuaHoan, type NguonPhieuTra } from './traHangPhieu'

/* ───────────────────────────── 1. HOÁ ĐƠN CỦA PHIẾU BÁN ───────────────────────────── */

export interface ToHoaDon { id: string; so: string | null; kyHieu: string | null; ngay: string | null; tien: number }
/** Tờ điều chỉnh giảm hoặc hoá đơn trả lại; `tien` = số tiền GIẢM, luôn dương. `phieuTra` trống = tờ lập chung, không nêu phiếu trả nào. */
export interface ToDieuChinh extends ToHoaDon { phieuTra: string[]; lapLuc: Date }
/** Phần còn phải lập tờ điều chỉnh. `ma` null = cả hoá đơn, vì phiếu bán đã huỷ. */
export interface ChoDieuChinh { ma: string | null; tien: number; hoaDonId: string; so: string | null; nhan: string }
export interface HoaDonCuaBan { ban: ToHoaDon[]; dieuChinh: ToDieuChinh[]; cho: ChoDieuChinh[] }

const laToGiam = (h: any): boolean => ['ADJUSTMENT', 'RETURN'].includes(h.invoiceType)
const thanhTo = (h: any): ToHoaDon => ({
    id: h.id, so: h.invoiceNumber || null, kyHieu: h.invoiceSymbol || null, ngay: h.invoiceDate || null, tien: Math.abs(Number(h.totalAmount) || 0),
})

/**
 * Hoá đơn điện tử còn hiệu lực của các phiếu bán, theo id phiếu bán. Phiếu bán chưa có tờ nào thì vắng mặt trong kết quả. Đọc hỏng thì NÉM.
 * `canXet` = chỉ hỏi phần chờ điều chỉnh cho các phiếu bán này: phiếu không có trả hàng, không huỷ thì câu hỏi đó thừa.
 */
export async function hoaDonCuaPhieuBan(prisma: any, idBan: Array<string | null | undefined>, canXet?: string[]): Promise<Map<string, HoaDonCuaBan>> {
    const kq = new Map<string, HoaDonCuaBan>()
    const can = [...new Set(idBan.filter((x): x is string => !!x))]
    if (!can.length || !await coBangHoaDon(prisma)) return kq
    const to: any[] = await prisma.eInvoice.findMany({
        where: { transactionId: { in: can }, status: { in: HIEU_LUC }, replacedByInvoiceId: null },
        select: { id: true, transactionId: true, invoiceType: true, invoiceNumber: true, invoiceSymbol: true, invoiceDate: true, totalAmount: true, adjustReturnCode: true, notes: true, createdAt: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
    if (!to.length) return kq
    // Tờ cũ và tờ gộp nhiều phiếu trả ghi mã trong lời ghi chú, lẫn với chữ thường ⇒ hỏi bảng phiếu trả xem chữ nào là mã thật
    const chu = [...new Set(to.filter(h => laToGiam(h) && !h.adjustReturnCode).flatMap(h => tachTu(h.notes)).filter(c => c.length > 3 && /\d/.test(c)))]
    const maThat = new Set<string>((chu.length ? await prisma.returnOrder.findMany({ where: { code: { in: chu } }, select: { code: true } }) : []).map((r: any) => r.code))
    const daCo = new Set<string>()
    for (const h of to) {
        // Hai bản ghi cùng số của một phiếu bán là MỘT tờ (LA_BAN_GHI_LAP ở routes/einvoice)
        const khoa = `${h.transactionId}|${laToGiam(h)}|${h.invoiceNumber || h.id}`
        if (daCo.has(khoa)) continue
        daCo.add(khoa)
        const cua: HoaDonCuaBan = kq.get(h.transactionId) ?? { ban: [], dieuChinh: [], cho: [] }
        kq.set(h.transactionId, cua)
        if (!laToGiam(h)) cua.ban.push(thanhTo(h))
        else cua.dieuChinh.push({ ...thanhTo(h), lapLuc: h.createdAt, phieuTra: h.adjustReturnCode ? [h.adjustReturnCode] : [...new Set(tachTu(h.notes).filter(c => maThat.has(c)))] })
    }
    const hoi = can.filter(id => kq.get(id)?.ban.length && (!canXet || canXet.includes(id)))
    for (const x of hoi.length ? (await hoaDonCanDieuChinh(prisma, undefined, hoi)).items : []) {
        const cua = kq.get(x.transactionId), ma = x.returnCode ?? null, so = x.invoiceNumber || null
        if (cua && !cua.cho.some(c => c.ma === ma && c.so === so)) cua.cho.push({ ma, tien: x.refundAmount, hoaDonId: x.id, so, nhan: x.suggestionLabel })
    }
    return kq
}

/* ───────────────────────────── 2. TÌNH TRẠNG HOÁ ĐƠN CỦA MỘT PHIẾU TRẢ ───────────────────────────── */

/**
 * khong_phieu_ban — trong máy không có phiếu bán gốc
 * khong_hoa_don   — phiếu bán chưa có hoá đơn điện tử trong máy (cửa hàng xuất hoá đơn ở phần mềm khác cũng rơi vào đây)
 * cho_dieu_chinh  — đang nằm ở trang Cần điều chỉnh
 * da_dieu_chinh   — đã có tờ điều chỉnh cho lần trả này, hoặc các tờ của lần trước đã giảm hết hoá đơn
 * chua_toi_luc    — phiếu trả còn chờ duyệt, hoặc TikTok đã duyệt mà chưa hoàn tiền
 * khong_can       — phiếu trả bị từ chối / đã huỷ, hoá đơn giữ nguyên
 * chua_co_to      — còn lại: có hoá đơn, chưa thấy tờ nào mà trang Cần điều chỉnh cũng không nêu (phiếu đổi hàng)
 */
export type TrangThaiHoaDonTra = 'khong_phieu_ban' | 'khong_hoa_don' | 'cho_dieu_chinh' | 'da_dieu_chinh' | 'chua_toi_luc' | 'khong_can' | 'chua_co_to'

type PhieuXet = { code: string; status: string; createdAt: any }
/** Tờ nêu đúng mã phiếu trả này, hoặc tờ lập chung SAU phiếu trả (cùng luật với CHUA_CO_TO ở routes/einvoice). */
const toCuaPhieu = (p: PhieuXet, hd: HoaDonCuaBan): ToDieuChinh[] =>
    hd.dieuChinh.filter(t => t.phieuTra.length ? t.phieuTra.includes(p.code) : new Date(t.lapLuc) >= new Date(p.createdAt))
const choCuaPhieu = (p: PhieuXet, hd: HoaDonCuaBan): ChoDieuChinh | null => hd.cho.find(c => !c.ma || c.ma === p.code) ?? null
const tongTo = (ds: ToHoaDon[]): number => ds.reduce((s, t) => s + t.tien, 0)
const daGiamHet = (hd: HoaDonCuaBan): boolean => hd.dieuChinh.length > 0 && tongTo(hd.dieuChinh) >= tongTo(hd.ban) - LE_LAM_TRON

export function trangThaiHoaDon(p: PhieuXet, coPhieuBan: boolean, hd: HoaDonCuaBan | undefined): TrangThaiHoaDonTra {
    if (!coPhieuBan) return 'khong_phieu_ban'
    if (!hd) return 'khong_hoa_don'
    if (choCuaPhieu(p, hd)) return 'cho_dieu_chinh'
    if (toCuaPhieu(p, hd).length || daGiamHet(hd)) return 'da_dieu_chinh'
    if (PHIEU_TRA_KHONG_TINH.includes(p.status)) return 'khong_can'
    return p.status === 'pending' || tiktokChuaHoan(p) ? 'chua_toi_luc' : 'chua_co_to'
}

/** Phiếu bán gốc của từng phiếu trả, theo id phiếu trả. Đọc hỏng thì NÉM. */
export async function phieuBanGoc(prisma: any, phieuTra: any[]): Promise<Map<string, any>> {
    const ban: any[] = phieuTra.length ? await prisma.transaction.findMany({
        where: { OR: [{ id: { in: [...new Set(phieuTra.map(r => r.transactionId).filter(Boolean))] } }, { receiptNumber: { in: [...new Set(phieuTra.map(soPhieuBan).filter(Boolean))] } }] },
        select: { id: true, receiptNumber: true, status: true, total: true, transactionDate: true, createdAt: true, vatStatus: true, vatInvoiceNumber: true },
    }) : []
    const tim = new Map<string, any>(ban.flatMap(t => [[t.id, t], [t.receiptNumber, t]] as Array<[string, any]>))
    return new Map(phieuTra.flatMap(r => {
        const t = tim.get(r.transactionId) ?? tim.get(soPhieuBan(r))
        return t ? [[r.id, t] as [string, any]] : []
    }))
}

/** Số hoá đơn gõ tay trên phiếu bán: hoá đơn xuất ngoài Kengi, máy không theo dõi được tờ điều chỉnh của nó. */
export const soGoTay = (t: any): string | null => String(t?.vatInvoiceNumber || '').trim() || null

export interface HoaDonTrenDanhSach { trangThai: TrangThaiHoaDonTra; so: string | null; soDieuChinh: string | null }
/** Cho danh sách phiếu trả: mỗi phiếu một tình trạng và số tờ. Đọc hỏng thì NÉM. */
export async function hoaDonCuaDanhSach(prisma: any, phieuTra: any[]): Promise<Map<string, HoaDonTrenDanhSach>> {
    const ban = await phieuBanGoc(prisma, phieuTra)
    const hoaDon = await hoaDonCuaPhieuBan(prisma, [...ban.values()].map(t => t.id))
    return new Map(phieuTra.map(r => {
        const t = ban.get(r.id), hd = t && hoaDon.get(t.id), trangThai = trangThaiHoaDon(r, !!t, hd)
        const to = hd && trangThai === 'da_dieu_chinh' ? toCuaPhieu(r, hd).at(-1) ?? hd.dieuChinh.at(-1) : null
        return [r.id, { trangThai, so: hd?.ban.at(-1)?.so ?? soGoTay(t), soDieuChinh: to?.so ?? null }]
    }))
}

/* ───────────────────────────── 3. CHỨNG TỪ CỦA MỘT PHIẾU KHÁCH TRẢ ───────────────────────────── */

/** Đọc từng phần: phần hỏng trả null và ghi tên lại, các phần khác vẫn hiện. */
export function docTungPhan(ma: string, noi = 'chung-tu-phieu-tra') {
    const khongDocDuoc: string[] = []
    const doc = async <T>(ten: string, viec: () => Promise<T>): Promise<T | null> => {
        try { return await viec() } catch (e) {
            console.error(`[${noi}] ${ma} — ${ten}:`, moTaLoi(e))
            khongDocDuoc.push(ten)
            return null
        }
    }
    return { doc, khongDocDuoc }
}

export const CHON_BUT_TOAN = { reference: true, date: true, description: true, debitAccount: true, creditAccount: true, amount: true }
export const gonButToan = (e: any) => ({ so: e.reference, ngay: e.date, dienGiai: e.description, no: e.debitAccount, co: e.creditAccount, tien: e.amount, dao: /^(VOID|REV)-/.test(e.reference) })
export const THU_TU_SO = [{ date: 'asc' as const }, { createdAt: 'asc' as const }]

export const CHON_THE = { id: true, type: true, productName: true, productSku: true, quantity: true, reason: true, referenceType: true, transactionDate: true, createdAt: true, userName: true }
/** `vaoTon` false = dòng chỉ để lại dấu (hàng vào kho hư hỏng, hàng huỷ bỏ), tồn bán được không đổi. */
export const gonThe = (t: any) => ({
    id: t.id, luc: t.transactionDate ?? t.createdAt, ten: t.productName, sku: t.productSku, soLuong: t.quantity, lyDo: t.reason, nguoi: t.userName || null,
    vaoTon: t.type !== 'dispose' && t.referenceType !== 'return_damaged' && t.quantity !== 0 && !/HƯ HỎNG/.test(String(t.reason || '')),
})
const CHON_LO = { id: true, productName: true, productSku: true, quantity: true, conLai: true, lyDo: true, createdAt: true }
const gonLo = (l: any) => ({ id: l.id, luc: l.createdAt, ten: l.productName, sku: l.productSku, soLuong: l.quantity, conLai: l.conLai, lyDo: l.lyDo })

/** Mọi chứng từ nối với một phiếu khách trả. `butToan`: người gọi có được xem sổ kế toán không. */
export async function chungTuPhieuTra(prisma: any, r: any, nguon: NguonPhieuTra, quyen: { butToan: boolean }) {
    const { doc, khongDocDuoc } = docTungPhan(r.code)
    const so = soPhieuBan(r), donSan = nguon === 'san' && so.startsWith('ONLINE-') ? so.slice(7) : null

    const ban = await doc('phieuBan', async () => (await phieuBanGoc(prisma, [r])).get(r.id) ?? null)
    const hoaDon = await doc('hoaDon', async () => {
        if (khongDocDuoc.includes('phieuBan')) throw new Error('chưa biết phiếu bán gốc')
        const hd = ban ? (await hoaDonCuaPhieuBan(prisma, [ban.id])).get(ban.id) : undefined
        const trangThai = trangThaiHoaDon(r, !!ban, hd), rieng = hd ? toCuaPhieu(r, hd) : []
        return {
            trangThai, soGoTay: hd ? null : soGoTay(ban), ban: hd?.ban ?? [],
            // Tờ của lần trả khác thì không kể, trừ khi chính chúng đã giảm hết hoá đơn này
            dieuChinh: (rieng.length || trangThai !== 'da_dieu_chinh' ? rieng : hd!.dieuChinh).map(({ lapLuc, ...t }) => t),
            cho: hd ? choCuaPhieu(r, hd) : null,
        }
    })
    const soBan = ban?.receiptNumber ?? so
    const tienHoan = await doc('tienHoan', async () => {
        const luc = new Date(r.refundedAt ?? r.createdAt)
        const x = (await tienHoanKhach(prisma, { gte: luc, lte: luc })).find(k => k.id === r.id)
        return x ? { tien: x.tien, cach: x.cach, luc: x.luc } : null
    })
    const butToan = quyen.butToan ? await doc('butToan', async () => {
        const goc = refsOfReturn(r.code), dau = ['', 'VOID-', 'REV-']
        // Đơn sàn hoàn đủ tiền: sổ không có bút trả hàng mà đảo chính bút toán của phiếu bán
        const daoBan = nguon === 'san' ? TIEN_TO_BUT_TOAN_PHIEU.flatMap(t => ['VOID-', 'REV-'].map(d => `${d}${t}${soBan}`)) : []
        return (await prisma.journalEntry.findMany({
            where: {
                OR: [
                    { reference: { in: [...dau.flatMap(d => goc.map(x => d + x)), ...daoBan] } },
                    { referenceType: { in: ['return', 'void'] }, OR: dau.map(d => ({ reference: { startsWith: `${d}RETCOGS-${r.code}-` } })) },
                ],
            },
            select: CHON_BUT_TOAN, orderBy: THU_TU_SO,
        })).map(gonButToan)
    }) : null
    const theKho = await doc('theKho', async () => (await prisma.inventoryTransaction.findMany({
        where: { OR: [{ referenceId: r.code }, ...(nguon === 'san' ? [{ referenceId: soBan, reason: { in: [LY_DO_HOAN_KHO, LY_DO_TRU_LAI_HOAN] } }] : [])] },
        select: CHON_THE, orderBy: { createdAt: 'asc' },
    })).map(gonThe))
    const khoHu = await doc('khoHu', async () => (await prisma.damagedEntry.findMany({
        where: { loai: 'nhap', OR: [{ ghiChu: ghiChuLoHu(r.code, r.originalInvoice) }, { ghiChu: { startsWith: `Hàng hoàn ${r.code} — ` } }] },
        select: CHON_LO, orderBy: { createdAt: 'asc' },
    })).map(gonLo))

    return {
        phieuBan: ban && { id: ban.id, so: ban.receiptNumber, trangThai: ban.status, tien: ban.total, luc: ban.transactionDate ?? ban.createdAt },
        /** Sàn đã hoàn tiền cho khách chưa; null = phiếu này không phải của sàn */
        sanDaHoan: nguon === 'san' ? daHoanChoKhach(r) : null,
        donSan, hoaDon, tienHoan, butToan, theKho, khoHu, xemButToan: quyen.butToan, khongDocDuoc,
    }
}

/* ───────────────────────────── 4. CHỨNG TỪ CỦA MỘT PHIẾU TRẢ NHÀ CUNG CẤP ───────────────────────────── */

/** `p` = SupplierReturn kèm `items`. Hoá đơn điều chỉnh của NCC nằm ngay trên phiếu nên không đọc lại ở đây. */
export async function chungTuPhieuTraNcc(prisma: any, p: any, quyen: { butToan: boolean }) {
    const { doc, khongDocDuoc } = docTungPhan(p.code)
    const maNhap = [...new Set([p.receiptCode, ...(p.items || []).map((i: any) => i.receiptCode)].filter(Boolean))] as string[]
    const phieuNhap = await doc('phieuNhap', async () => (maNhap.length ? await prisma.importReceipt.findMany({
        where: { code: { in: maNhap } },
        select: { id: true, code: true, status: true, totalCost: true, hasVatInvoice: true, vatInvoiceNo: true, transactionDate: true, createdAt: true }, orderBy: { createdAt: 'asc' },
    }) : []).map((n: any) => ({
        id: n.id, so: n.code, trangThai: n.status, tien: n.totalCost, luc: n.transactionDate ?? n.createdAt, coHoaDon: !!n.hasVatInvoice, soHoaDon: String(n.vatInvoiceNo || '').trim() || null,
    })))
    const phieuThu = await doc('phieuThu', async () => {
        const t = p.cashReceiptId ? await prisma.cashReceipt.findUnique({
            where: { id: p.cashReceiptId }, select: { id: true, amount: true, date: true, receivedVia: true, reference: true, status: true },
        }) : null
        return t && { id: t.id, so: t.reference || p.code, tien: t.amount, luc: t.date, cach: t.receivedVia === 'Chuyển khoản' ? 'bank_transfer' : 'cash', daHuy: t.status === 'cancelled' }
    })
    const butToan = quyen.butToan ? await doc('butToan', async () => {
        const goc = refsOfSupplierReturn(p.code)
        return (await prisma.journalEntry.findMany({
            where: { reference: { in: [...goc, ...goc.map(x => `VOID-${x}`)] } }, select: CHON_BUT_TOAN, orderBy: THU_TU_SO,
        })).map(gonButToan)
    }) : null
    // Thẻ kho của phiếu này: note = mã phiếu trả, còn referenceId là phiếu NHẬP gốc (lib/traHangNcc)
    const theKho = await doc('theKho', async () => (await prisma.inventoryTransaction.findMany({
        where: { referenceType: 'import_return', note: p.code }, select: CHON_THE, orderBy: { createdAt: 'asc' },
    })).map(gonThe))
    const khoHu = await doc('khoHu', async () => (await prisma.damagedEntry.findMany({
        where: { loai: 'xuat', cachXuLy: 'tra-ncc', ghiChu: { endsWith: `phiếu ${p.code}` } }, select: CHON_LO, orderBy: { createdAt: 'asc' },
    })).map(gonLo))
    return { phieuNhap, phieuThu, butToan, theKho, khoHu, xemButToan: quyen.butToan, khongDocDuoc }
}

/* ───────────────────────────── 5. NHÌN TỪ HOÁ ĐƠN VÀ TỪ PHIẾU BÁN ───────────────────────────── */

const CHON_PHIEU_TRA = { id: true, code: true, status: true, totalRefund: true, refundAmount: true, createdAt: true }
const gonPhieuTra = (r: any) => ({ id: r.id, code: r.code, status: r.status, daHoan: daHoanChoKhach(r), tien: Number(r.totalRefund) || Number(r.refundAmount) || 0, luc: r.createdAt })

/** Chứng từ quanh MỘT hoá đơn: phiếu bán, hoá đơn gốc của tờ điều chỉnh, các tờ điều chỉnh, các phiếu trả. Đọc hỏng thì NÉM. */
export async function lienQuanHoaDon(prisma: any, inv: any) {
    const ban = inv.transactionId ? await prisma.transaction.findUnique({ where: { id: inv.transactionId }, select: { id: true, receiptNumber: true, status: true } }) : null
    const goc = inv.adjustsInvoiceId ? await prisma.eInvoice.findUnique({
        where: { id: inv.adjustsInvoiceId }, select: { id: true, invoiceNumber: true, invoiceSymbol: true, invoiceDate: true, totalAmount: true },
    }) : null
    const ma = ban ? await maPhieuTraCua(prisma, ban.id) : []
    const phieuTra: any[] = ma.length ? await prisma.returnOrder.findMany({ where: { code: { in: ma } }, select: CHON_PHIEU_TRA, orderBy: { createdAt: 'asc' } }) : []
    const cua = ban ? (await hoaDonCuaPhieuBan(prisma, [ban.id], !laToGiam(inv) && (ban.status === 'voided' || ma.length) ? undefined : [])).get(ban.id) : undefined
    const toNay = cua?.dieuChinh.find(t => t.id === inv.id)
    return {
        phieuBan: ban && { id: ban.id, so: ban.receiptNumber, trangThai: ban.status },
        goc: goc && thanhTo(goc),
        dieuChinh: laToGiam(inv) ? [] : (cua?.dieuChinh ?? []).map(({ lapLuc, ...t }) => t),
        cho: cua?.cho.filter(c => c.hoaDonId === inv.id) ?? [],
        // Tờ điều chỉnh nêu mã phiếu trả thì chỉ kể đúng các phiếu đó
        phieuTra: phieuTra.filter(r => !toNay?.phieuTra.length || toNay.phieuTra.includes(r.code)).map(gonPhieuTra),
    }
}

/** Cho chi tiết phiếu bán: hoá đơn thật (không đoán theo vatStatus) và phiếu trả của đơn sàn, vốn chỉ mang mã đơn nên câu tìm theo số phiếu không thấy. */
export async function hoaDonVaPhieuTraSan(prisma: any, t: { id: string; receiptNumber: string; status: string }, daBiet: Array<{ code: string }> | null) {
    const { doc, khongDocDuoc } = docTungPhan(t.receiptNumber)
    const phieuTraSan = !t.receiptNumber.startsWith('ONLINE-') ? [] : await doc('phieuTraSan', async () => {
        const ma = (await maPhieuTraCua(prisma, t.id)).filter(m => !daBiet?.some(r => r.code === m))
        return (ma.length ? await prisma.returnOrder.findMany({ where: { code: { in: ma } }, select: CHON_PHIEU_TRA, orderBy: { createdAt: 'asc' } }) : []).map(gonPhieuTra)
    })
    const hoaDonDienTu = await doc('hoaDon', async () => {
        const chuaCoTra = t.status !== 'voided' && daBiet?.length === 0 && phieuTraSan?.length === 0
        const hd = (await hoaDonCuaPhieuBan(prisma, [t.id], chuaCoTra ? [] : undefined)).get(t.id)
        return { ban: hd?.ban ?? [], dieuChinh: (hd?.dieuChinh ?? []).map(({ lapLuc, ...x }) => x), cho: hd?.cho ?? [] }
    })
    return { hoaDonDienTu, phieuTraSan, khongDocDuoc }
}
