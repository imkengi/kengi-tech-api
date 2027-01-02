/**
 * SỔ KENGI ĐỐI VỚI TỜ BÊN VNPT (02/01/2027).
 *
 * VNPT cấp SỐ trước, xin mã của cơ quan thuế và ký sau. Hỏng ở giữa thì tờ nằm lại bên họ ở «Phát hành lỗi»: có số mà khách không dùng được, phải có
 * người vào cổng VNPT phát hành lại. Sổ ghi tờ như vậy là LỖI nhưng GIỮ SỐ, ở đây gọi là TỜ TREO: lần sau hỏi lại đúng tờ đó chứ không gửi tờ khác.
 * Phát hành lại xong ở cổng thì Kengi tự ghi nhận.
 *
 * Nơi nào đổi trạng thái hoá đơn theo lời VNPT cũng đi qua ghiTheoTo, kẻo mỗi chỗ hiểu một kiểu.
 */
import type { EInvoiceProviderConfig } from './types'
import { VnptProvider, fkeyCuaBanGhi, type ToVnpt } from './vnpt'

export const laVnpt = (nhaCungCap: unknown): boolean => String(nhaCungCap || '').trim().toLowerCase() === 'vnpt'

/** Điều kiện tìm tờ treo. */
export const TO_TREO = { status: 'ERROR', invoiceNumber: { not: null } }

const CON_HIEU_LUC = ['SENT', 'issued']

export interface KetQuaSoat {
    ketQua: 'xong' | 'chua-xong' | 'khong-co' | 'khong-hoi-duoc'
    /** Nói với người dùng. '' khi tờ đã xong. */
    cau: string
    to: ToVnpt
    /** Bản ghi sau khi ghi sổ. */
    banGhi: any
    /** Lần này sổ vừa đổi trạng thái. Không đổi, hoặc người khác đổi trước, thì không có. */
    doi?: 'thanh-xong' | 'thanh-loi'
}

/** Tờ vừa thành tờ thật: phiếu bán mang số của nó, hoá đơn bị thay / bị điều chỉnh trỏ về nó. */
async function noiTo(prisma: any, h: any, so: string, luc: Date): Promise<void> {
    if (h.invoiceType === 'REPLACEMENT') {
        if (h.replacesInvoiceId) await prisma.eInvoice.updateMany({ where: { id: h.replacesInvoiceId, status: { in: [...CON_HIEU_LUC, 'SIGNED'] } }, data: { status: 'REPLACED', replacedByInvoiceId: h.id } })
    } else if (h.invoiceType === 'ADJUSTMENT') {
        if (h.adjustsInvoiceId) await prisma.eInvoice.updateMany({ where: { id: h.adjustsInvoiceId }, data: { adjustedByInvoiceId: h.id } })
    } else if (h.transactionId) {
        await prisma.transaction.updateMany({ where: { id: h.transactionId }, data: { vatStatus: 'issued', vatInvoiceNumber: so, vatIssuedAt: luc } })
    }
}

/** Ngược của noiTo: tờ hoá ra chưa phát hành xong. Hoá đơn bị thay trở lại còn hiệu lực, kẻo phiếu thành chưa có tờ nào rồi bị xuất thêm lần nữa. */
async function goTo(prisma: any, h: any): Promise<void> {
    if (h.invoiceType === 'REPLACEMENT') {
        if (h.replacesInvoiceId) await prisma.eInvoice.updateMany({ where: { id: h.replacesInvoiceId, status: 'REPLACED', replacedByInvoiceId: h.id }, data: { status: 'SENT', replacedByInvoiceId: null } })
    } else if (h.invoiceType === 'ADJUSTMENT') {
        if (!h.adjustsInvoiceId) return
        const truoc = await prisma.eInvoice.findFirst({
            where: { adjustsInvoiceId: h.adjustsInvoiceId, invoiceType: 'ADJUSTMENT', status: { in: CON_HIEU_LUC }, id: { not: h.id } }, orderBy: { createdAt: 'desc' }, select: { id: true },
        })
        await prisma.eInvoice.updateMany({ where: { id: h.adjustsInvoiceId, adjustedByInvoiceId: h.id }, data: { adjustedByInvoiceId: truoc?.id ?? null } })
    } else if (h.transactionId) {
        await prisma.transaction.updateMany({ where: { id: h.transactionId, vatInvoiceNumber: h.invoiceNumber }, data: { vatStatus: 'none', vatInvoiceNumber: null, vatIssuedAt: null } })
    }
}

/**
 * Ghi lời VNPT về MỘT tờ vào sổ.
 *  - Không hỏi được: không đổi gì.
 *  - Đã xong: bản ghi lỗi thành «đã gửi». Bản ghi vốn «đã gửi» thì chỉ điền số, mã còn thiếu.
 *  - Chưa xong: bản ghi lỗi cập nhật câu lỗi và số. Bản ghi đang «đã gửi» chỉ hạ xuống lỗi khi người gọi cho phép (`haXuong`); tờ có người huỷ ở cổng
 *    thì không hạ, huỷ là việc cố ý.
 *  - VNPT không có tờ nào: bản ghi lỗi thôi giữ số, lần bấm sau mới gửi tờ mới. Bản ghi «đã gửi» thì chỉ báo.
 * Bản ghi đã huỷ, đã bị thay thì không đụng tới.
 *
 * Thứ tự ghi: phiếu bán và hoá đơn gốc trước, chính bản ghi sau cùng. Đứt giữa chừng thì bản ghi còn nguyên trạng thái cũ nên lần hỏi sau làm lại đủ.
 */
export async function ghiTheoTo(prisma: any, inv: any, to: ToVnpt, o: { haXuong?: boolean } = {}): Promise<KetQuaSoat> {
    let daGhi = false
    // Chỉ ghi khi bản ghi còn đúng như lúc đọc: có người vừa đổi thì thôi
    const ghi = async (data: any): Promise<any> => {
        const { count } = await prisma.eInvoice.updateMany({ where: { id: inv.id, status: inv.status, invoiceNumber: inv.invoiceNumber ?? null }, data })
        daGhi = count > 0
        return daGhi ? { ...inv, ...data } : (await prisma.eInvoice.findUnique({ where: { id: inv.id } })) ?? inv
    }
    const tra = (ketQua: KetQuaSoat['ketQua'], cau: string, banGhi: any = inv, doi?: KetQuaSoat['doi']): KetQuaSoat => ({ ketQua, cau, to, banGhi, ...(doi && daGhi ? { doi } : {}) })
    const laLoi = inv.status === 'ERROR', dangDung = CON_HIEU_LUC.includes(inv.status)

    if (to.loi) return tra('khong-hoi-duoc', `Chưa hỏi được VNPT nên chưa biết tờ này ra sao, thử lại sau ít phút. ${to.loi}`)
    if (!to.found) {
        if (!laLoi || !inv.invoiceNumber) return tra('khong-co', 'VNPT không có tờ nào của hoá đơn này.')
        const cau = `VNPT không còn tờ số ${inv.invoiceNumber}. ${(inv.invoiceType || 'SALE') === 'SALE' ? 'Bấm «Thử lại» để xuất tờ mới.' : 'Mở hoá đơn gốc để lập lại.'}`
        return tra('khong-co', cau, await ghi({ invoiceNumber: null, lookupCode: null, errorMessage: cau }))
    }
    // VNPT không nói ký hiệu thì giữ cái trong sổ (đã gửi đi lúc phát hành): suy ra từ cấu hình hôm nay thì tờ năm trước mang nhầm năm nay
    const kyHieu = (to.kyHieuSuyRa && inv.invoiceSymbol) || to.invoiceSymbol || inv.invoiceSymbol || null
    const cuaTo = { invoiceNumber: to.invoiceNumber || null, invoiceSymbol: kyHieu, lookupCode: to.lookupCode || null }
    if (to.chuaXong) {
        if (laLoi) return tra('chua-xong', to.chuaXong, await ghi({ ...cuaTo, errorMessage: to.chuaXong }))
        if (!dangDung || !o.haXuong || to.daHuy) return tra('chua-xong', to.chuaXong)
        await goTo(prisma, inv)
        // Giữ ngày phát hành: phát hành lại xong thì tờ trở về đúng kỳ của nó
        return tra('chua-xong', to.chuaXong, await ghi({ ...cuaTo, status: 'ERROR', errorMessage: to.chuaXong, sentAt: null }), 'thanh-loi')
    }

    if (dangDung) {
        const thieu = { ...(inv.invoiceNumber ? {} : { invoiceNumber: cuaTo.invoiceNumber }), ...(inv.lookupCode === cuaTo.lookupCode ? {} : { lookupCode: cuaTo.lookupCode }) }
        return tra('xong', '', Object.keys(thieu).length ? await ghi(thieu) : inv)
    }
    if (inv.status === 'CANCELLED' || inv.status === 'REPLACED') return tra('xong', '')
    // Phiếu hỏng vài lần thì có vài bản ghi lỗi của cùng một tờ. Một tờ chỉ một bản ghi giữ số, kẻo doanh thu đếm hai lần
    const kia = inv.transactionId ? await prisma.eInvoice.findFirst({
        where: { transactionId: inv.transactionId, id: { not: inv.id }, invoiceNumber: cuaTo.invoiceNumber, status: { notIn: ['ERROR', 'DRAFT', 'CANCELLED'] } },
    }) : null
    if (kia) {
        if (laLoi) await ghi({ invoiceNumber: null, lookupCode: null, errorMessage: `Tờ số ${cuaTo.invoiceNumber} đã có bản ghi khác giữ` })
        return tra('xong', '', kia)
    }
    const luc = new Date()
    await noiTo(prisma, inv, cuaTo.invoiceNumber!, luc)
    return tra('xong', '', await ghi({ ...cuaTo, status: 'SENT', issuedAt: inv.issuedAt || luc, sentAt: luc, errorMessage: null }), 'thanh-xong')
}

/** Hỏi VNPT về tờ của một bản ghi rồi ghi vào sổ. */
export async function hoiLaiTo(prisma: any, config: EInvoiceProviderConfig, inv: any, o: { haXuong?: boolean } = {}): Promise<KetQuaSoat> {
    return ghiTheoTo(prisma, inv, await new VnptProvider().findByFkey(config, fkeyCuaBanGhi(inv)), o)
}

/** Soát nhiều tờ một lượt: hỏi song song, ghi sổ lần lượt. Tờ chưa hỏi tới (`tiep` bảo dừng, VNPT chết giữa chừng) thì không có trong kết quả. */
export async function soatNhieu(prisma: any, config: EInvoiceProviderConfig, ds: any[], o: { haXuong?: boolean; tiep?: () => boolean; nhipTho?: () => void } = {}): Promise<KetQuaSoat[]> {
    const tra = await new VnptProvider().traNhieu(config, [...new Set(ds.map(fkeyCuaBanGhi))], o.tiep)
    const kq: KetQuaSoat[] = []
    for (const h of ds) {
        const to = tra.get(fkeyCuaBanGhi(h))
        if (to) kq.push(await ghiTheoTo(prisma, h, to, o))
        o.nhipTho?.()
    }
    return kq
}

/** Những cột đủ cho soatNhieu. */
export const COT_SOAT = {
    id: true, transactionId: true, provider: true, invoiceType: true, status: true, invoiceNumber: true, invoiceSymbol: true, lookupCode: true,
    issuedAt: true, adjustsInvoiceId: true, replacesInvoiceId: true,
}

/**
 * LƯỢT ĐÊM XEM LẠI: có tờ VNPT trả lời «thành công» rồi mới hỏng ở bước ký, sổ đã ghi «đã gửi» mà khách không dùng được. Hỏi lại mọi tờ ghi «đã gửi» trong
 * hai ngày qua (tờ mới nhất trước), và các tờ treo mà lượt này chưa hỏi tới. Tờ chưa xong thì hạ xuống lỗi.
 */
export async function soatToMoi(prisma: any, config: EInvoiceProviderConfig, batDau: Date, o: { tiep: () => boolean; nhipTho: () => void }): Promise<KetQuaSoat[]> {
    const treo: any[] = await prisma.eInvoice.findMany({ where: { ...TO_TREO, updatedAt: { lt: batDau } }, select: COT_SOAT, orderBy: { createdAt: 'asc' }, take: 200 })
    const moi: any[] = await prisma.eInvoice.findMany({ where: { status: 'SENT', issuedAt: { gte: new Date(batDau.getTime() - 48 * 3600_000) } }, select: COT_SOAT, orderBy: { issuedAt: 'desc' }, take: 400 })
    return soatNhieu(prisma, config, [...treo, ...moi].filter(h => laVnpt(h.provider)), { ...o, haXuong: true })
}
