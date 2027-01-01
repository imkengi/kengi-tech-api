/* ═══════════════════════════════════════════════════════════════════════════════
 *  TRẢ HÀNG GẮN VỚI PHIẾU BÁN — 02/12/2026
 *
 *  Phiếu bán CHỊU trả bớt hàng: phần tiền hàng trả được TRỪ VÀO NỢ của phiếu (Customer.debt giảm, DebtEntry 'return'),
 *  nhưng Transaction.total / amountReceived không đổi. Mọi nơi tính "phiếu còn nợ" bằng total − amountReceived nên
 *  trước bản này hộp Thu nợ đòi khách trả LẠI đúng phần đã trừ bằng hàng (bán chịu 1tr, trả 600k hàng ⇒ còn nợ 400k
 *  mà Thu nợ ghi thu 1tr).
 *
 *  Phiếu trả lập từ 02/12/2026 (PUT /transactions/:id/return) ghi rõ:
 *    totalRefund  = giá trị hàng trả (gồm phần VAT nếu phiếu gốc có thuế)
 *    refundAmount = tiền THẬT đưa lại khách (tiền mặt / chuyển khoản)
 *    refundMethod = 'debt'       trừ hết vào nợ của phiếu
 *                   'mixed'      trừ nợ + chi phần dư bằng TIỀN MẶT
 *                   'mixed_bank' trừ nợ + chi phần dư bằng CHUYỂN KHOẢN
 *                   'cash' | 'bank_transfer'  chi hết bằng tiền (phiếu không còn nợ)
 *  ⇒ phần trừ nợ = totalRefund − refundAmount khi refundMethod là 'debt'/'mixed'/'mixed_bank'.
 *  Phiếu trả cũ không có các giá trị này ⇒ coi như không trừ nợ (trên các cửa hàng thật chưa có phiếu nào như vậy — đo
 *  prod 02/12/2026: phiếu RT- chỉ có ở cửa hàng demo).
 * ═══════════════════════════════════════════════════════════════════════════════ */

import { maDonTuPhieuTra } from './donHoanTienSan'

export const PHIEU_TRA_KHONG_TINH = ['rejected', 'cancelled']
export const CACH_HOAN_TRU_NO = ['debt', 'mixed', 'mixed_bank']
/** Mọi cách hoàn mà PUT /transactions/:id/return ghi (từ 02/12/2026) — phiếu trả có một trong các giá trị này thì biết chắc trừ nợ bao nhiêu, chi bao nhiêu. */
export const CACH_HOAN_GHI_RO = [...CACH_HOAN_TRU_NO, 'cash', 'bank_transfer']

/** Cách hoàn của phiếu trả theo phần trừ nợ / phần chi tiền (hoanBang = cách chi phần tiền). */
export function cachHoanPhieuTra(truNo: number, tienChi: number, hoanBang: 'cash' | 'bank_transfer'): string {
    if (truNo > 0 && tienChi > 0) return hoanBang === 'bank_transfer' ? 'mixed_bank' : 'mixed'
    if (truNo > 0) return 'debt'
    return hoanBang
}

/** Phần chi tiền của phiếu trả đi tài khoản nào (để ghi RETCHI-): 'mixed_bank' ⇒ chuyển khoản, còn lại tiền mặt. */
export const cachChiTienCuaPhieuTra = (refundMethod: string | null | undefined): 'cash' | 'bank_transfer' =>
    refundMethod === 'mixed_bank' || refundMethod === 'bank_transfer' ? 'bank_transfer' : 'cash'

/** Phiếu trả PHẢI có bút toán (đối chiếu sổ / ghi bù / backfill thuế dùng chung): nhập tay + KiotViet 'refunded', đổi hàng
 *  'exchanged', trả ở quầy 'completed' (transactions /:id/return — trước 03/12/2026 cả ba nơi bỏ sót, nên phiếu trả ở quầy
 *  ghi sổ hỏng thì không nơi nào báo, dù log hứa "vào Đối chiếu sổ sách để ghi bù"). Sàn 'approved' / 'pending' chưa ghi. */
export const TRANG_THAI_TRA_VAO_SO = ['refunded', 'exchanged', 'completed']

/** PHIẾU GIẢM GIÁ HÀNG BÁN (31/12/2026, lib/giamGiaHangBan): bớt tiền sau khi đã bán, hàng khách vẫn giữ. Cũng là một dòng ReturnOrder để tiền, nợ, sổ,
 *  thuế, hoá đơn điều chỉnh đi chung đường với hàng trả; khác ở đầu mã này, mỗi món quantity = 0 và unitPrice = số tiền giảm của cả dòng. */
export const DAU_MA_GIAM_GIA = 'GG-'
export const laPhieuGiamGia = (ma: string | null | undefined): boolean => String(ma || '').startsWith(DAU_MA_GIAM_GIA)
/** Chữ dùng ở sổ, bảng kê, dòng tiền: phiếu này là khách trả hàng hay giảm giá sau bán. */
export const tenPhieuTra = (ma: string | null | undefined): string => laPhieuGiamGia(ma) ? 'Giảm giá hàng bán' : 'Khách trả hàng'
/** Câu chặn huỷ / sửa / chuyển xe một phiếu bán đã có phiếu `ma`; `traHang` = phần nói tiếp khi đó là hàng trả. */
export const cauDaCoPhieuTra = (ma: string | null | undefined, viec: string, traHang: string): string => laPhieuGiamGia(ma)
    ? `đã giảm giá sau bán (${ma}) — không ${viec} được nữa. Lập nhầm thì huỷ phiếu giảm giá ở trang Trả hàng trước.`
    : `đã có trả hàng${ma ? ` (${ma})` : ''} — ${traHang}`

/**
 * Bỏ các phiếu trả ĐƠN SÀN mà phiếu bán của đơn đã huỷ và sổ không còn doanh thu của đơn (27/12/2026): huỷ trước khi lên sổ, hoặc SALE- đã đảo
 * bằng REV-/VOID-. Ghi thêm RET- (Nợ 5212) là trừ doanh thu của một đơn không có doanh thu. Lúc đồng bộ vụ trả, services/returnSync đã theo luật
 * này (chỉ ghi RET- khi không còn đường đảo phiếu bán); đối chiếu sổ, «Ghi bù» và «Đồng bộ bút toán» thì không, nên báo thiếu và ghi oan.
 *
 * Giữ lại: phiếu bán còn hiệu lực (sàn hoàn một phần), phiếu đã huỷ mà SALE- chưa đảo, không tìm thấy phiếu bán, và mọi phiếu trả không phải của
 * đơn sàn. Đọc hỏng ⇒ NÉM LỖI.
 */
export async function boPhieuTraDonSanDaHuy<T extends { code: string; originalInvoice?: string | null }>(prisma: any, phieuTra: T[]): Promise<T[]> {
    const phieuBan = new Map<T, string>()
    for (const r of phieuTra) {
        const maDon = maDonTuPhieuTra(r.code, r.originalInvoice || '')
        if (maDon) phieuBan.set(r, `ONLINE-${maDon}`)
    }
    if (phieuBan.size === 0) return phieuTra
    const daHuy: string[] = (await prisma.transaction.findMany({
        where: { receiptNumber: { in: [...new Set(phieuBan.values())] }, status: { in: ['voided', 'returned'] } },
        select: { receiptNumber: true },
    })).map((t: any) => t.receiptNumber)
    if (daHuy.length === 0) return phieuTra
    const so = new Set((await prisma.journalEntry.findMany({
        where: { reference: { in: daHuy.flatMap(p => ['', 'REV-', 'VOID-'].map(dao => `${dao}SALE-${p}`)) } }, select: { reference: true },
    })).map((b: any) => b.reference))
    const hetDoanhThu = new Set(daHuy.filter(p => !so.has(`SALE-${p}`) || so.has(`REV-SALE-${p}`) || so.has(`VOID-SALE-${p}`)))
    return phieuTra.filter(r => !hetDoanhThu.has(phieuBan.get(r) ?? ''))
}

/** Phiếu trả "vừa trừ nợ vừa chi tiền" ⇒ ngoài RET- (Có 131) còn phải có RETCHI- cho phần tiền chi lại khách
 *  (autoJournalPurchase.postReturnCashOut: Nợ 131 / Có 111|112, số tiền = refundAmount). */
export function canButToanChiTien(r: { refundMethod?: string | null; refundAmount?: number | null }): boolean {
    return (r?.refundMethod === 'mixed' || r?.refundMethod === 'mixed_bank') && Number(r?.refundAmount) > 0
}

export interface TraHangCuaPhieu {
    /** Tổng giá trị hàng đã trả (mọi phiếu trả còn hiệu lực) */
    daTra: number
    /** Phần đã trừ vào nợ của phiếu */
    truNo: number
    soPhieuTra: number
    maPhieuTra: string[]
    /** Tổng tiền các phiếu GIẢM GIÁ còn hiệu lực: không nằm trong daTra / soPhieuTra (không có hàng nào về); phần trừ nợ thì đã nằm trong truNo */
    giamGia: number
    maGiamGia: string[]
}

const rong = (): TraHangCuaPhieu => ({ daTra: 0, truNo: 0, soPhieuTra: 0, maPhieuTra: [], giamGia: 0, maGiamGia: [] })

export function phanTruNoCuaPhieuTra(r: { refundMethod?: string | null; totalRefund?: number | null; refundAmount?: number | null }): number {
    if (!CACH_HOAN_TRU_NO.includes(String(r?.refundMethod || ''))) return 0
    return Math.max(0, Math.round((Number(r.totalRefund) || 0) - (Number(r.refundAmount) || 0)))
}

/**
 * Phiếu bán PHẢI có bút toán doanh thu ở ngày bán (đối chiếu sổ, ghi bù): cả phiếu khách đã trả hết, vì RET- của phiếu trả sẽ trừ lại ở ngày trả.
 * Phiếu 'returned' đời cũ không có phiếu trả nào thì không bút nào trừ lại, ghi SALE- cho nó là thừa doanh thu ⇒ bỏ.
 */
export async function boTraHetKhongPhieu<T extends { id: string; receiptNumber: string; status: string }>(prisma: any, phieuBan: T[]): Promise<T[]> {
    const traHet = phieuBan.filter(t => t.status === 'returned')
    if (!traHet.length) return phieuBan
    const co = await traHangTheoPhieu(prisma, traHet)
    return phieuBan.filter(t => t.status !== 'returned' || co.has(t.id))
}

/**
 * Trả hàng theo từng phiếu bán (khoá = id phiếu bán). Phiếu trả nối bằng transactionId hoặc originalInvoice = số phiếu.
 * Đọc hỏng ⇒ NÉM LỖI: nơi gọi quyết (danh sách thì bỏ cột, thu nợ thì dừng) — không được lặng lẽ coi như chưa trả.
 */
export async function traHangTheoPhieu(prisma: any, phieu: Array<{ id: string; receiptNumber: string }>): Promise<Map<string, TraHangCuaPhieu>> {
    const kq = new Map<string, TraHangCuaPhieu>()
    if (!phieu?.length) return kq
    const theoSo = new Map(phieu.map(p => [p.receiptNumber, p.id]))
    const ids = new Set(phieu.map(p => p.id))
    const rows: any[] = await prisma.returnOrder.findMany({
        where: {
            OR: [{ transactionId: { in: [...ids] } }, { originalInvoice: { in: [...theoSo.keys()] } }],
            status: { notIn: PHIEU_TRA_KHONG_TINH },
        },
        select: { code: true, transactionId: true, originalInvoice: true, totalRefund: true, refundAmount: true, refundMethod: true },
    })
    for (const r of rows) {
        const id = (r.transactionId && ids.has(r.transactionId)) ? r.transactionId : theoSo.get(r.originalInvoice)
        if (!id) continue
        const x = kq.get(id) || rong()
        const tien = Math.round(Number(r.totalRefund) || 0)
        x.truNo += phanTruNoCuaPhieuTra(r)
        if (laPhieuGiamGia(r.code)) {
            x.giamGia += tien
            x.maGiamGia.push(r.code)
        } else {
            x.daTra += tien
            x.soPhieuTra += 1
            x.maPhieuTra.push(r.code)
        }
        kq.set(id, x)
    }
    return kq
}

/**
 * Đơn vị bán của một dòng phiếu. TransactionItem KHÔNG lưu đơn vị (chỉ quantity theo đơn vị bán + baseQuantity theo
 * đơn vị gốc) ⇒ suy ngược từ hệ số baseQuantity/quantity và bảng quy đổi của sản phẩm — đúng chiều với
 * resolveConversionRate lúc bán (toUnit ⇒ hệ số = conversionRate, fromUnit ⇒ 1/conversionRate).
 * Không khớp quy đổi nào (quy đổi đã sửa sau khi bán) ⇒ donVi null, nơi hiển thị ghi "×heSo".
 */
export function donViCuaDong(
    d: { quantity?: number | null; baseQuantity?: number | null },
    sp: { baseUnit?: string | null; unitConversions?: Array<{ fromUnit: string; toUnit: string; conversionRate: number }> | null } | null | undefined,
): { donVi: string | null; heSo: number } {
    const goc = sp?.baseUnit || null
    const q = Number(d?.quantity) || 0
    const b = Number(d?.baseQuantity) || 0
    if (!(q > 0) || !(b > 0)) return { donVi: goc, heSo: 1 }
    const heSo = b / q
    if (Math.abs(heSo - 1) < 1e-9) return { donVi: goc, heSo: 1 }
    for (const c of sp?.unitConversions || []) {
        const r = Number(c?.conversionRate) || 0
        if (!(r > 0)) continue
        if (Math.abs(r - heSo) <= 1e-6 * Math.max(1, heSo)) return { donVi: c.toUnit, heSo }
        if (Math.abs(1 / r - heSo) <= 1e-6) return { donVi: c.fromUnit, heSo }
    }
    return { donVi: null, heSo }
}

/* ═══════════════════════════════════════════════════════════════════════════════
 *  TRẢ THEO TỪNG DÒNG PHIẾU — 28/12/2026
 *
 *  Một phiếu có thể có nhiều dòng CÙNG MÃ: 1 Thùng + 2 Cái, hoặc cùng đơn vị mà khác giá. Trước đây trả hàng chỉ nhận mã hàng rồi chia lần lượt từ
 *  dòng trên xuống ⇒ khách trả 1 Cái 990.000 mà máy hoàn 1 Thùng 5.400.000 và cộng kho 6. Nay nơi gọi gửi kèm `dongId` (id dòng, có ở lượt xem
 *  trước); chỉ gửi mã hàng thì vẫn chia như cũ (app bản cũ, tích hợp ngoài).
 *
 *  Từ 31/12/2026 ReturnItem lưu luôn id dòng (cột dongId). Phiếu trả lập trước đó chỉ có mã, số lượng theo đơn vị đã bán và đơn giá thực hoàn nên số
 *  đã trả của từng dòng phải suy lại: chiaSoDaTra khớp mã + đơn giá thực hoàn, phần không khớp giá nào mới chia theo thứ tự dòng.
 * ═══════════════════════════════════════════════════════════════════════════════ */
export interface DongPhieuTra { id: string; productId: string; quantity: number; lineTotal: number }
/** Phần của phiếu bán cần để tính giá thực trả: `giamGiaPhieu` = tienGiamGiaPhieu(phiếu) (lib/autoJournal). */
export interface PhieuTinhTra { subtotal: number; giamGiaPhieu: number }
export interface MonDaTra { productId?: string | null; quantity?: number | null; unitPrice?: number | null; dongId?: string | null }

/** Tiền thật của cả dòng: thành tiền (đã trừ chiết khấu dòng) bớt phần giảm giá của cả phiếu, chia theo tỷ trọng. */
const tienThucCuaDong = (d: { lineTotal: number }, p: PhieuTinhTra): number =>
    d.lineTotal - (p.subtotal > 0 ? p.giamGiaPhieu * (d.lineTotal / p.subtotal) : 0)

/** Tiền hàng hoàn khi trả `sl` đơn vị của dòng (chưa gồm VAT). */
export function giaTriTraCuaDong(d: { quantity: number; lineTotal: number }, sl: number, p: PhieuTinhTra): number {
    if (!d.quantity || !(sl > 0)) return 0
    return Math.round(tienThucCuaDong(d, p) * sl / d.quantity)
}

/**
 * Chia các món đã trả xuống từng dòng phiếu. `theoDong`: id dòng → số đã trả (theo đơn vị của dòng); `dongCuaMon[k]`: dòng của món thứ k (null =
 * mã không có trên phiếu, hoặc dòng đã hết chỗ); `phanCuaMon[k]`: món thứ k chia vào những dòng nào, mỗi dòng bao nhiêu (món ghi giá gộp thì nhiều dòng).
 *
 * Món có `dongId` thì đúng dòng đó. Món đời cũ là của ĐÚNG MỘT dòng, đơn giá = tiền hoàn / số lượng làm tròn đồng ⇒ lệch giá thực của dòng không quá 1đ. Món khớp giá được
 * xếp trước HẾT, rồi mới tới món không khớp (phiếu trả lập trước 02/12/2026 ghi giá gộp) — xếp lẫn thì món không rõ giá giành mất chỗ của món rõ.
 * Hai dòng cùng mã cùng giá mà khác đơn vị (chỉ gặp ở quà tặng 0đ) thì không phân biệt được ⇒ theo thứ tự dòng.
 */
export function chiaSoDaTra(dong: DongPhieuTra[], daTra: MonDaTra[], p: PhieuTinhTra): {
    theoDong: Map<string, number>; dongCuaMon: Array<string | null>; phanCuaMon: Array<Array<{ id: string; sl: number }>>
} {
    const theoDong = new Map<string, number>(dong.map(d => [d.id, 0]))
    const phanCuaMon: Array<Array<{ id: string; sl: number }>> = daTra.map(() => [])
    const con = daTra.map(m => Math.max(0, Number(m?.quantity) || 0))
    const conCho = (d: DongPhieuTra) => Math.max(0, d.quantity - (theoDong.get(d.id) || 0))
    const xep = (k: number, d: DongPhieuTra) => {
        const n = Math.min(con[k]!, conCho(d))
        if (!(n > 0)) return
        theoDong.set(d.id, (theoDong.get(d.id) || 0) + n)
        con[k] = con[k]! - n
        phanCuaMon[k]!.push({ id: d.id, sl: n })
    }
    const dongGhi = daTra.map(m => dong.find(d => !!m?.dongId && d.id === m.dongId))
    dongGhi.forEach((d, k) => { if (d) xep(k, d) })
    daTra.forEach((m, k) => {
        if (!m?.productId || m.unitPrice == null) return
        const khop = dong.filter(d => d.productId === m.productId && d.quantity > 0
            && Math.abs(tienThucCuaDong(d, p) / d.quantity - Number(m.unitPrice)) <= 1.001)
        const du = khop.find(d => conCho(d) >= con[k]!)
        for (const d of du ? [du] : khop) xep(k, d)
    })
    daTra.forEach((m, k) => {
        if (m?.productId) for (const d of dong) if (d.productId === m.productId) xep(k, d)
    })
    return { theoDong, dongCuaMon: phanCuaMon.map((x, k) => x[0]?.id ?? dongGhi[k]?.id ?? null), phanCuaMon }
}

/**
 * Màn hình đang lập phiếu có phiếu trả / giảm giá nào CHƯA thấy không (`daThay` = các mã thấy lúc xem trước). Mạng chập chờn, máy chủ đã lưu mà người bấm
 * không biết rồi bấm lại ⇒ phiếu thứ hai, hoàn tiền hai lần. Trả câu nói rõ phiếu vừa có để họ xem lại; null = không có gì mới, hoặc nơi gửi bản cũ không khai.
 */
export function cauPhieuVuaThem(soPhieu: string, truoc: Array<{ code: string; totalRefund?: unknown }>, daThay: unknown, viec: 'trả' | 'giảm'): string | null {
    const moi = Array.isArray(daThay) ? truoc.filter(r => !daThay.includes(r.code)) : []
    if (!moi.length) return null
    const ke = moi.map(r => `${r.code} (${Math.round(Number(r.totalRefund) || 0).toLocaleString('vi-VN')}đ)`).join(', ')
    return `Phiếu ${soPhieu} vừa có thêm ${ke} — xem lại, vẫn muốn ${viec} thêm thì bấm lần nữa.`
}

/** Số hàng của một dòng mà khách CÒN GIỮ, và tiền đã giảm giá sau bán đang nằm trên số hàng đó (chưa gồm VAT). */
export interface DongSauGiam { con: number; giam: number }

/** Khách trả `sl` trong số hàng còn giữ thì bấy nhiêu tiền đã giảm đi theo hàng: hoàn ít đi đúng số này. Trả nhiều lần thì các phần cộng lại đúng bằng số đã giảm. */
export const phanGiamKhiTra = (d: DongSauGiam | undefined, sl: number): number =>
    d && d.giam > 0 && d.con > 0 && sl > 0 ? Math.round(d.giam) - Math.round(d.giam * Math.max(0, d.con - sl) / d.con) : 0

/**
 * Đi qua các phiếu trả và phiếu giảm giá của một phiếu bán theo ĐÚNG THỨ TỰ LẬP (`mon` = mọi món, cũ trước). Tiền giảm chia đều cho số hàng khách đang giữ lúc
 * giảm; sau đó khách trả một phần thì phần giảm của số trả rời đi theo hàng, phần còn lại nằm trên hàng khách giữ.
 */
export function dongSauGiam(dong: DongPhieuTra[], mon: MonDaTra[], p: PhieuTinhTra): Map<string, DongSauGiam> {
    const kq = new Map<string, DongSauGiam>(dong.map(d => [d.id, { con: d.quantity, giam: 0 }]))
    const { phanCuaMon } = chiaSoDaTra(dong, mon, p)
    mon.forEach((m, k) => {
        const g = m?.dongId ? kq.get(m.dongId) : undefined
        if (g && !(Number(m.quantity) > 0)) { if (g.con > 0) g.giam += Math.max(0, Number(m.unitPrice) || 0); return }
        for (const { id, sl } of phanCuaMon[k]!) {
            const d = kq.get(id)!
            d.giam = d.con > 0 ? d.giam * Math.max(0, d.con - sl) / d.con : 0
            d.con = Math.max(0, d.con - sl)
        }
    })
    return kq
}

/** Gắn `donVi` + `heSo` cho từng món của các phiếu trả (ReturnItem không lưu đơn vị) để giao diện ghi được «1 Thùng», «1 Cái». */
export function ganDonViMonTra<T extends { status?: string | null; items?: any[] | null }>(phieuTra: T[], dong: Array<DongPhieuTra & { product?: any }>, p: PhieuTinhTra): T[] {
    const theoMon = new Map<any, { donVi: string | null; heSo: number }>()
    const suy = (mon: any[]) => {
        const { dongCuaMon } = chiaSoDaTra(dong, mon, p)
        mon.forEach((m, k) => {
            const d = dong.find(x => x.id === dongCuaMon[k])
            if (d) theoMon.set(m, donViCuaDong(d, d.product))
        })
    }
    // Phiếu trả bị từ chối / huỷ không chiếm chỗ của phiếu còn hiệu lực ⇒ suy riêng từng phiếu
    const hieuLuc = (r: T) => !PHIEU_TRA_KHONG_TINH.includes(String(r.status))
    suy(phieuTra.filter(hieuLuc).flatMap(r => r.items || []))
    for (const r of phieuTra) if (!hieuLuc(r)) suy(r.items || [])
    return phieuTra.map(r => ({ ...r, items: (r.items || []).map(m => ({ ...m, ...(theoMon.get(m) || { donVi: null, heSo: 1 }) })) }))
}

/**
 * Giá vốn hàng đã nhập lại kho của một phiếu trả, để GHI BÙ bút toán Nợ 156 / Có 632 (Đối chiếu sổ sách, Đồng bộ bút toán).
 * Số lượng lấy ở THẺ KHO — đúng số đã cộng vào tồn, theo đơn vị gốc. ReturnItem.quantity của phiếu trả ở quầy tính theo đơn vị ĐÃ BÁN: trả 1 Thùng
 * 6 cái mà nhân giá vốn 1 cái là ghi thiếu 5 cái. Mã không có dòng thẻ kho nào theo phiếu trả này ⇒ dùng số trên phiếu trả như trước.
 */
export async function giaVonHangTraLai(prisma: any, ret: { code: string; items?: any[] | null }): Promise<number> {
    const soLuong = new Map<string, number>()
    for (const i of ret.items || []) {
        if (i?.productId && i.restocked) soLuong.set(i.productId, (soLuong.get(i.productId) || 0) + (Number(i.quantity) || 0))
    }
    if (!soLuong.size) return 0
    const theKho: any[] = await prisma.inventoryTransaction.findMany({
        where: { type: 'return', referenceId: ret.code, productId: { in: [...soLuong.keys()] } },
        select: { productId: true, quantity: true },
    }) || []
    const daNhap = new Map<string, number>()
    for (const t of theKho) daNhap.set(t.productId, (daNhap.get(t.productId) || 0) + (Number(t.quantity) || 0))
    let giaVon = 0
    for (const [ma, sl] of soLuong) {
        const sp = await prisma.product.findUnique({ where: { id: ma }, select: { costPrice: true } })
        giaVon += (Number(sp?.costPrice) || 0) * (daNhap.get(ma) ?? sl)
    }
    return giaVon
}

/** Nợ còn lại của MỘT phiếu bán: chỉ phiếu 'partial'; trừ phần đã trừ nợ bằng hàng trả. */
export function noConLaiCuaPhieu(t: { status?: string | null; total?: number | null; amountReceived?: number | null }, truNo = 0): number {
    if (t?.status !== 'partial') return 0
    return Math.max(0, Math.round((Number(t.total) || 0) - (Number(t.amountReceived) || 0) - (Number(truNo) || 0)))
}

/* ═══════════════════════════════════════════════════════════════════════════════
 *  NGUỒN CỦA MỘT PHIẾU TRẢ (ReturnOrder) — 02/12/2026
 *
 *  Trang Trả hàng trộn phiếu từ bốn nơi, mỗi nơi một chủ:
 *   - 'quay'     : Trả hàng ở Giao dịch / POS (PUT /transactions/:id/return) — trạng thái 'completed'; tiền hoàn,
 *                  trừ nợ, kho, sổ đã ghi xong lúc trả.
 *   - 'kiotviet' : đồng bộ KiotViet (services/kiotvietSync.ts, lý do 'Nhập từ KiotViet' + KiotVietMap 'return') —
 *                  KiotViet giữ tồn + công nợ; nhập kho ở Kengi là cộng hai lần.
 *   - 'san'      : vụ trả trên sàn (returnSync.ts / nhập tay ở Bán hàng online: channelId, refundMethod
 *                  'platform_refund', mã RTN-…) — trạng thái do sàn quyết, hàng hoàn về xử lý ở Bán hàng online
 *                  (trạm quay, kho hư hỏng, khiếu nại).
 *   - 'nhap_tay' : POST /returns — trả không có hoá đơn Kengi (phiếu giấy, trả nhanh). Chỉ loại này còn bấm
 *                  Duyệt / Hoàn tiền / Nhập kho / Huỷ hàng / Xoá ở trang Trả hàng.
 *  Đo prod 02/12: một cửa hàng có ~290 phiếu KiotViet (mã TH…, CHHDSPE_…, CHHDTTS_…), một cửa hàng ~900 phiếu sàn
 *  RTN-SH-/RTN-TT-, cửa hàng dữ liệu mẫu có RT-/RET-HCM-; chưa cửa hàng nào có phiếu 'completed'.
 * ═══════════════════════════════════════════════════════════════════════════════ */
export type NguonPhieuTra = 'quay' | 'nhap_tay' | 'kiotviet' | 'san'
export const LY_DO_TRA_KIOTVIET = 'Nhập từ KiotViet'
export const MOI_NGUON_TRA: NguonPhieuTra[] = ['quay', 'nhap_tay', 'kiotviet', 'san']
/** Nhóm để LỌC và đếm ở trang Trả hàng: phiếu giảm giá sau bán cũng lập từ Giao dịch (nguồn 'quay') nhưng không phải hàng trả nên đứng riêng. */
export type NhomPhieuTra = NguonPhieuTra | 'giam_gia'
export const MOI_NHOM_TRA: NhomPhieuTra[] = [...MOI_NGUON_TRA, 'giam_gia']
export const nhomPhieuTra = (ma: string | null | undefined, nguon: NguonPhieuTra): NhomPhieuTra => laPhieuGiamGia(ma) ? 'giam_gia' : nguon
export const NHAN_NGUON_TRA: Record<NhomPhieuTra, string> = {
    quay: 'Trả ở Giao dịch',
    nhap_tay: 'Nhập tay',
    kiotviet: 'KiotViet',
    san: 'Sàn TMĐT',
    giam_gia: 'Giảm giá sau bán',
}

export interface PhieuTraDeNhan {
    id?: string
    code?: string | null
    channelId?: string | null
    refundMethod?: string | null
    reason?: string | null
    status?: string | null
    transactionId?: string | null
}

/** Nguồn của phiếu trả — hàm thuần, chỉ nhìn các trường trên dòng. */
export function nguonPhieuTra(r: PhieuTraDeNhan): NguonPhieuTra {
    const code = String(r?.code || '')
    if (r?.channelId || r?.refundMethod === 'platform_refund' || code.startsWith('RTN-')) return 'san'
    if (r?.reason === LY_DO_TRA_KIOTVIET) return 'kiotviet'
    // Phiếu ở quầy đã huỷ (31/12/2026) không còn 'completed': nhận ra nhờ gắn với phiếu bán, phiếu nhập tay thì không gắn phiếu nào
    if (r?.status === 'completed' || (r?.status === 'cancelled' && r.transactionId)) return 'quay'
    return 'nhap_tay'
}

/** Như nguonPhieuTra cho cả trang + MỘT truy vấn bảng nối KiotViet (phiếu đồng bộ bản cũ mang lý do khác). */
export async function nguonThatCuaCacPhieuTra(prisma: any, ds: Array<PhieuTraDeNhan & { id: string }>): Promise<Map<string, NguonPhieuTra>> {
    const kq = new Map<string, NguonPhieuTra>()
    for (const r of ds) kq.set(r.id, nguonPhieuTra(r))
    const canSoat = ds.filter(r => kq.get(r.id) === 'nhap_tay').map(r => String(r.id))
    if (!canSoat.length) return kq
    try {
        const noi: any[] = await prisma.kiotVietMap.findMany({ where: { entity: 'return', localId: { in: canSoat } }, select: { localId: true } })
        for (const m of noi || []) if (m?.localId) kq.set(String(m.localId), 'kiotviet')
    } catch { /* bảng nối chưa có ở cửa hàng chưa từng nối KiotViet */ }
    return kq
}

/** Điều kiện Prisma lọc phiếu trả theo một / nhiều nhóm ('quay,san'; 'giam_gia' tách khỏi 'quay'). Không nhận ra nhóm nào ⇒ null. */
export function dieuKienNguonTra(chuoi: unknown): any | null {
    const ds = String(chuoi || '').split(',').map(s => s.trim()).filter(Boolean)
        .filter((s): s is NhomPhieuTra => (MOI_NHOM_TRA as string[]).includes(s))
    if (!ds.length) return null
    const laSan = { OR: [{ channelId: { not: null } }, { refundMethod: 'platform_refund' }, { code: { startsWith: 'RTN-' } }] }
    // refundMethod có NULL: `not` của Prisma bỏ luôn dòng NULL ⇒ OR với null
    const khongSan = {
        AND: [
            { channelId: null },
            { OR: [{ refundMethod: null }, { refundMethod: { not: 'platform_refund' } }] },
            { NOT: { code: { startsWith: 'RTN-' } } },
        ],
    }
    const taiQuay = { OR: [{ status: 'completed' }, { status: 'cancelled', transactionId: { not: null } }] }
    const giamGia = { code: { startsWith: DAU_MA_GIAM_GIA } }
    const mot = (n: NhomPhieuTra): any => {
        switch (n) {
            case 'san': return laSan
            case 'kiotviet': return { AND: [khongSan, { reason: LY_DO_TRA_KIOTVIET }] }
            case 'quay': return { AND: [khongSan, { NOT: { reason: LY_DO_TRA_KIOTVIET } }, taiQuay, { NOT: giamGia }] }
            case 'giam_gia': return giamGia
            case 'nhap_tay': return { AND: [khongSan, { NOT: { reason: LY_DO_TRA_KIOTVIET } }, { NOT: taiQuay }] }
        }
    }
    return ds.length === 1 ? mot(ds[0]) : { OR: ds.map(mot) }
}

export type ViecPhieuTra = 'duyet' | 'tu_choi' | 'hoan_tien' | 'nhap_kho' | 'huy_hang' | 'xoa' | 'huy_phieu'
export const TRANG_THAI_CHO_XU_LY = ['pending', 'approved', 'processing']

/* «ĐÃ DUYỆT» CỦA HAI SÀN LÀ HAI CHUYỆN (01/01/2027), services/returnSync lưu chung một chữ 'approved':
 *  - Shopee ACCEPTED: khách đã được hoàn tiền. Vụ dừng ở đó, không có lượt đồng bộ nào đổi tiếp sang 'refunded'.
 *  - TikTok AWAITING_BUYER_SHIP, BUYER_SHIPPED_ITEM: mới nhận yêu cầu, chờ khách gửi hàng về. Khách không gửi thì vụ tự huỷ; hoàn xong mới thành 'refunded'.
 * Trước đó phiếu Shopee đã hoàn vẫn đếm là «chờ xử lý», còn phiếu TikTok chưa hoàn thì bị nhắc lập hoá đơn điều chỉnh. */
const DAU_MA_SHOPEE = 'RTN-SH-'
/** Khách đã nhận lại tiền hoặc đã đổi hàng. */
export const daHoanChoKhach = (r: PhieuTraDeNhan): boolean =>
    TRANG_THAI_TRA_VAO_SO.includes(String(r.status)) || (r.status === 'approved' && String(r.code).startsWith(DAU_MA_SHOPEE))
export const conChoXuLy = (r: PhieuTraDeNhan): boolean => TRANG_THAI_CHO_XU_LY.includes(String(r.status)) && !daHoanChoKhach(r)
/** Nhóm trạng thái ở bộ lọc trang Trả hàng, cùng luật với hai hàm trên. Không nhận ra nhóm ⇒ null. */
export function dieuKienNhomTrangThai(nhom: unknown): any | null {
    const shopeeDaHoan = { status: 'approved', code: { startsWith: DAU_MA_SHOPEE } }
    switch (nhom) {
        case 'cho': return { status: { in: TRANG_THAI_CHO_XU_LY }, NOT: shopeeDaHoan }
        case 'xong': return { OR: [{ status: { in: TRANG_THAI_TRA_VAO_SO } }, shopeeDaHoan] }
        case 'tu_choi': return { status: { in: PHIEU_TRA_KHONG_TINH } }
        default: return null
    }
}
/** TikTok đã duyệt mà chưa hoàn tiền ⇒ chưa tới lúc lập hoá đơn điều chỉnh. Phiếu gõ tay (RTN-TT-M…) không có lượt đồng bộ nào đổi tiếp nên tin trạng thái người nhập chọn. */
export const tiktokChuaHoan = (r: PhieuTraDeNhan): boolean => r.status === 'approved' && /^RTN-TT-\d/.test(String(r.code))
/** Cùng điều kiện, cho câu SQL thuần; `ro` = bí danh của bảng ReturnOrder. */
export const sqlTiktokChuaHoan = (ro: string): string => `(${ro}.status = 'approved' AND ${ro}.code ~ '^RTN-TT-[0-9]')`

/** Việc bấm được trên phiếu trả — để giao diện chỉ hiện nút làm được (máy chủ vẫn chặn lại lần nữa). */
export function viecPhieuTra(
    r: PhieuTraDeNhan & { items?: Array<{ productId?: string | null; restocked?: boolean | null; disposed?: boolean | null }> },
    nguon?: NguonPhieuTra,
): Record<ViecPhieuTra, boolean> {
    const n = nguon ?? nguonPhieuTra(r)
    const st = String(r?.status || '')
    const tay = n === 'nhap_tay'
    const dong = r?.items || []
    const conHang = dong.some(i => !!i?.productId && !i?.restocked && !i?.disposed)
    const chuaDung = dong.every(i => !i?.restocked && !i?.disposed)
    return {
        duyet: tay && st === 'pending',
        // đã nhập kho / huỷ hàng ⇒ hàng đã ở lại cửa hàng, từ chối là kho lệch
        tu_choi: tay && TRANG_THAI_CHO_XU_LY.includes(st) && chuaDung,
        hoan_tien: tay && TRANG_THAI_CHO_XU_LY.includes(st),
        // phiếu từ chối / ĐÃ HUỶ ⇒ không có hàng nào thuộc cửa hàng để nhập / huỷ (03/12/2026: bản trước chỉ loại 'rejected'
        // nên phiếu 'cancelled' vẫn hiện nút, bấm thì máy chủ 400 — routes/returns.ts restock + dispose chặn cả hai)
        nhap_kho: tay && !PHIEU_TRA_KHONG_TINH.includes(st) && conHang,
        huy_hang: tay && !PHIEU_TRA_KHONG_TINH.includes(st) && conHang,
        xoa: tay && (st === 'pending' || st === 'rejected') && chuaDung,
        // tiền, kho, sổ đã ghi xong ⇒ không xoá mà huỷ: đảo lại tất cả, phiếu còn nguyên để tra (lib/huyPhieuTraBan)
        huy_phieu: (n === 'quay' && st === 'completed') || (tay && (st === 'refunded' || st === 'exchanged')),
    }
}

/** Vì sao phiếu trả này KHÔNG sửa được ở trang Trả hàng (null = phiếu nhập tay, sửa được). */
export function lyDoKhoaPhieuTra(n: NguonPhieuTra, code?: string | null): string | null {
    const so = code ? `Phiếu ${code}` : 'Phiếu này'
    switch (n) {
        case 'quay': return laPhieuGiamGia(code)
            ? `${so} là phiếu giảm giá sau bán — tiền hoàn, trừ nợ và sổ đã ghi xong lúc lập nên không sửa từng phần được. Lập nhầm thì bấm «Huỷ phiếu giảm giá» rồi lập lại.`
            : `${so} lập từ Trả hàng ở Giao dịch / POS — tiền hoàn, trừ nợ, kho và sổ đã ghi xong lúc trả nên không sửa từng phần được. Lập nhầm thì bấm «Huỷ phiếu trả» rồi lập lại.`
        case 'kiotviet': return `${so} đồng bộ từ KiotViet — xử lý trên KiotViet, Kengi tự cập nhật theo (KiotViet giữ tồn kho và công nợ).`
        case 'san': return `${so} là vụ trả hàng trên sàn — trạng thái do sàn quyết; hàng hoàn về xử lý ở Bán hàng online › Trả hàng (trạm quay nhận hàng, kho hư hỏng, khiếu nại).`
        default: return null
    }
}
