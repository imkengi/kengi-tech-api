/* ═══════════════════════════════════════════════════════════════════════════════
 *  TIỀN ĐÃ TRẢ LẠI KHÁCH KHI NHẬN HÀNG TRẢ — 31/12/2026, cho Dòng Tiền và hai sổ tiền của hộ kinh doanh
 *
 *  Tiền hoàn không nằm ở phiếu chi nào (lib/autoJournalPurchase ghi thẳng vào sổ: RET- / RETCHI-, Có 111 | 112), nên những nơi đếm tiền theo phiếu
 *  bán, phiếu thu, phiếu chi chỉ thấy tiền bán vào mà không thấy tiền hoàn ra. Phần trừ vào nợ của khách thì không phải tiền ra.
 *
 *  Chỉ phiếu trả ở quầy và phiếu nhập tay. Đơn sàn: sàn giữ tiền rồi trừ lúc quyết toán. KiotViet: phiếu chi hoàn tiền về theo sổ quỹ KiotViet.
 *  Phiếu trả đời cũ có kèm phiếu bán ÂM mã RF-: tiền đã nằm ở phiếu đó. Phiếu bán gốc đã huỷ: không nơi nào đếm tiền bán của nó nữa.
 * ═══════════════════════════════════════════════════════════════════════════════ */
import { cachChiTienCuaPhieuTra, CACH_HOAN_TRU_NO, nguonThatCuaCacPhieuTra, TRANG_THAI_TRA_VAO_SO } from './traHangPhieu'

export interface TienHoanKhach {
    id: string
    /** Mã phiếu trả */
    ma: string
    luc: Date
    tien: number
    cach: 'cash' | 'bank_transfer'
    khach: string | null
    khachId: string | null
    soBan: string | null
}

/** Các khoản hoàn tiền trong `khoang`, cũ trước. Đọc hỏng thì NÉM. */
export async function tienHoanKhach(prisma: any, khoang: { gte?: Date; lte?: Date; lt?: Date }, branchId?: string | null): Promise<TienHoanKhach[]> {
    const doc: any[] = await prisma.returnOrder.findMany({
        where: {
            status: { in: TRANG_THAI_TRA_VAO_SO }, OR: [{ refundedAt: khoang }, { refundedAt: null, createdAt: khoang }],
            ...(branchId ? { branchId } : {}),
        },
        select: {
            id: true, code: true, originalInvoice: true, transactionId: true, status: true, reason: true, channelId: true, refundMethod: true,
            totalRefund: true, refundAmount: true, refundedAt: true, createdAt: true, customerName: true,
        },
    })
    if (!doc.length) return []
    const nguon = await nguonThatCuaCacPhieuTra(prisma, doc)
    const ghiChuPhieuAm = (r: any) => `Hoàn tiền phiếu ${r.code}`
    const phieuAm: any[] = await prisma.transaction.findMany({
        where: { receiptNumber: { startsWith: 'RF-' }, status: { not: 'voided' }, notes: { in: doc.map(ghiChuPhieuAm) } }, select: { notes: true },
    })
    const daCoPhieuAm = new Set(phieuAm.map(t => t.notes))
    const ds = doc.flatMap(r => {
        const truNo = CACH_HOAN_TRU_NO.includes(String(r.refundMethod || '')), hoan = Number(r.refundAmount) || 0, tong = Number(r.totalRefund) || 0
        // Phiếu nhập tay cho sửa số hoàn: sổ ghi đúng số đã hoàn (lib/hangTraTrongKy)
        const tien = truNo || (hoan > 0 && hoan < tong) ? hoan : tong
        if (!['quay', 'nhap_tay'].includes(nguon.get(r.id) ?? '') || daCoPhieuAm.has(ghiChuPhieuAm(r)) || !(tien > 0)) return []
        return [{ r, tien }]
    })
    if (!ds.length) return []
    const ban: any[] = await prisma.transaction.findMany({
        where: { OR: [{ id: { in: ds.map(x => x.r.transactionId).filter(Boolean) } }, { receiptNumber: { in: ds.map(x => x.r.originalInvoice).filter(Boolean) } }] },
        select: { id: true, receiptNumber: true, customerId: true, status: true },
    })
    const timBan = new Map<string, any>(ban.flatMap(t => [[t.id, t], [t.receiptNumber, t]] as Array<[string, any]>))
    return ds.flatMap(({ r, tien }) => {
        const t = timBan.get(r.transactionId) ?? timBan.get(r.originalInvoice)
        return t?.status === 'voided' ? [] : [{
            id: r.id, ma: r.code, luc: new Date(r.refundedAt ?? r.createdAt), tien, cach: cachChiTienCuaPhieuTra(r.refundMethod),
            khach: r.customerName || null, khachId: t?.customerId ?? null, soBan: r.originalInvoice || null,
        }]
    }).sort((a, b) => a.luc.getTime() - b.luc.getTime())
}
