/* ═══════════════════════════════════════════════════════════════════════════
 *  PHIẾU SỬA THAY PHIẾU GỐC: bảo hành, phiếu trả hàng, đơn giao của phiếu gốc theo sang phiếu mới (02/01/2027)
 *
 *  Trước đây quầy web lưu phiếu xong mới gọi POST /transactions/:id/revise để chuyển, rồi tự tính tiền thu hộ và gửi PUT /shipping/:id. Rớt
 *  mạng, tải lại trang hay sửa tiếp phiếu giữa chừng thì bảo hành nằm lại phiếu đã huỷ, tài xế thu theo số cũ. Nay làm luôn trong lượt ghi
 *  phiếu: phiếu mới đã vào sổ thì mọi thứ đã theo sang.
 * ═══════════════════════════════════════════════════════════════════════════ */

import { GIAO_DANG_MO } from '../routes/shipping'
import { noConLaiCuaPhieu } from './traHangPhieu'

interface TienPhieu { total: number; status?: string | null; amountReceived?: number | null }
interface ThuHo { cod: number; shippingFee: number }

const bang = (a: number, b: number) => Math.abs(a - b) < 1

/** Thu hộ dôi ra bao nhiêu so với số khách còn nợ: 0 = thu đúng số nợ; không quá phí giao = phí ship thu ngoài phiếu; null = không phải hai kiểu đó */
function thuNgoaiNo({ cod, shippingFee }: ThuHo, p: TienPhieu): number | null {
    const doi = cod - noConLaiCuaPhieu(p)
    if (Math.abs(doi) < 1) return 0
    return doi > 0 && doi <= shippingFee + 0.5 ? doi : null
}

/** Phiếu ghi thu đủ mà tài xế đi thu cả phiếu: thu ngân chọn «Tiền mặt» rồi gõ ô COD bằng tổng phiếu */
const thuCaPhieu = ({ cod }: ThuHo, p: TienPhieu) => noConLaiCuaPhieu(p) < 1 && bang(cod, p.total)

/** Số thu hộ không suy ra được từ phiếu, tức là thu ngân ghi tay */
export const laGhiTay = (d: ThuHo, p: TienPhieu): boolean => thuNgoaiNo(d, p) === null && !thuCaPhieu(d, p)

/** Tiền thu hộ theo phiếu mới. null = đang là số ghi tay ⇒ để nguyên. `phiThem` = phí giao TRONG phiếu tăng bao nhiêu. */
export function thuHoMoi(d: ThuHo, goc: TienPhieu, moi: TienPhieu, phiThem: number): number | null {
    const ngoai = thuNgoaiNo(d, goc)
    // Phí ship trước thu ngoài phiếu, nay ghi vào phiếu thì khách nợ luôn phần đó: cộng nữa là tài xế thu phí hai lần
    if (ngoai !== null) return Math.round(noConLaiCuaPhieu(moi) + Math.max(0, ngoai - Math.max(0, phiThem)))
    return thuCaPhieu(d, goc) && noConLaiCuaPhieu(moi) < 1 ? Math.round(moi.total) : null
}

/**
 * Chuyển mọi thứ gắn phiếu gốc sang phiếu mới. `db` = giao dịch đang ghi phiếu mới, hoặc client thường khi nối lại sau (POST /:id/revise).
 *
 * `phiGiao` = phí giao nằm trong phiếu gốc và phiếu mới. Có thì đơn giao còn mở đổi phí, thu hộ theo phiếu mới; quầy web gửi vì màn hình sửa
 * phiếu ở đó không hiện hai số này. App máy tính hiện và tự gửi PUT /shipping/:id ⇒ không gửi trường này, máy chủ không đoán hộ.
 */
export async function chuyenTheoPhieuMoi(
    db: any, goc: TienPhieu & { id: string }, moi: TienPhieu & { id: string; receiptNumber: string }, phiGiao?: { cu: number; moi: number } | null,
): Promise<{ baoHanh: number; phieuTra: number; donGiao: number }> {
    // Hỏi trước vì đụng vào một bảng cửa hàng chưa có là Postgres huỷ luôn cả phiếu bán
    const co = (await db.$queryRawUnsafe(`SELECT to_regclass('"Warranty"') IS NOT NULL AS "baoHanh", to_regclass('"ShippingOrder"') IS NOT NULL AS "donGiao"`))?.[0]
    const cuaGoc = { transactionId: goc.id }, sangMoi = { transactionId: moi.id }
    const kq = {
        baoHanh: co?.baoHanh ? (await db.warranty.updateMany({ where: cuaGoc, data: sangMoi })).count : 0,
        phieuTra: (await db.returnOrder.updateMany({ where: cuaGoc, data: { ...sangMoi, originalInvoice: moi.receiptNumber } })).count,
        donGiao: co?.donGiao ? (await db.shippingOrder.updateMany({ where: cuaGoc, data: sangMoi })).count : 0,
    }
    if (!kq.donGiao || !phiGiao) return kq

    // Lệnh trên giữ khoá các đơn giao này tới hết giao dịch ⇒ không ai sửa xen vào giữa lúc đọc và lúc ghi
    const don = await db.shippingOrder.findFirst({
        where: { ...sangMoi, status: { in: GIAO_DANG_MO } }, orderBy: { createdAt: 'desc' }, select: { id: true, cod: true, shippingFee: true },
    })
    if (!don) return kq
    const cod = thuHoMoi(don, goc, moi, phiGiao.moi - phiGiao.cu)
    const doi = {
        ...(cod === null ? {} : { cod }),
        ...(bang(phiGiao.cu, phiGiao.moi) ? {} : { shippingFee: phiGiao.moi }),   // phí chỉ ghi ở đơn giao, phiếu không có phí ⇒ không đụng
    }
    if (Object.keys(doi).length) await db.shippingOrder.update({ where: { id: don.id }, data: doi })
    return kq
}

/** `conNo` = phiếu mới khách còn nợ: thu hộ là số ghi tay thì quầy nói cả hai số cho thu ngân tự so */
export interface DonGiaoTheo { code: string; cod: number; shippingFee: number; ghiTay: boolean; conNo: number }

/** Đơn giao còn mở mà phiếu này nhận từ phiếu gốc (lập trước phiếu), để quầy nhắn tài xế số thu hộ. null = không có, hoặc không đọc được. */
export async function donGiaoTheoSang(prisma: any, p: TienPhieu & { id: string; createdAt: Date; revisionOfId?: string | null }): Promise<DonGiaoTheo | null> {
    if (!p.revisionOfId) return null
    try {
        const don = await prisma.shippingOrder.findFirst({
            where: { transactionId: p.id, status: { in: GIAO_DANG_MO }, createdAt: { lt: p.createdAt } },
            orderBy: { createdAt: 'desc' }, select: { code: true, cod: true, shippingFee: true },
        })
        return don && { ...don, ghiTay: laGhiTay(don, p), conNo: noConLaiCuaPhieu(p) }
    } catch (e) {
        console.error('[cap-nhat-phieu] không đọc được đơn giao theo sang phiếu mới:', e)
        return null
    }
}
