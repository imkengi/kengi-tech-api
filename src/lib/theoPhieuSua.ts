/* ═══════════════════════════════════════════════════════════════════════════
 *  PHIẾU SỬA THAY PHIẾU GỐC: bảo hành, phiếu trả hàng, đơn giao của phiếu gốc theo sang phiếu mới (02/01/2027)
 *
 *  Trước đây quầy web lưu phiếu xong mới gọi POST /transactions/:id/revise để chuyển, rồi tự tính tiền thu hộ và gửi PUT /shipping/:id. Rớt
 *  mạng, tải lại trang hay sửa tiếp phiếu giữa chừng thì bảo hành nằm lại phiếu đã huỷ, tài xế thu theo số cũ. Nay làm luôn trong lượt ghi
 *  phiếu: phiếu mới đã vào sổ thì mọi thứ đã theo sang.
 * ═══════════════════════════════════════════════════════════════════════════ */

import { GIAO_DANG_MO } from '../routes/shipping'
import { noConLaiCuaPhieu } from './traHangPhieu'

interface TienPhieu { total: number; status?: string | null; amountReceived?: number | null; payments?: { type: string; amount: number }[] }
interface ThuHo { cod: number; shippingFee: number }
/** Phí giao nằm TRONG phiếu cũ, phiếu mới */
interface PhiGiao { cu: number; moi: number }

/** Đơn giao còn phải đi: đơn đang mở; không có thì đơn giao hụt («Giao lại» là đi tiếp với số thu hộ đang ghi), trừ khi sau đó đã có đơn giao xong */
async function donConGiao(db: any, dieuKien: object): Promise<(ThuHo & { id: string; code: string }) | null> {
    const ds: (ThuHo & { id: string; code: string; status: string })[] = await db.shippingOrder.findMany({
        where: { ...dieuKien, status: { in: [...GIAO_DANG_MO, 'failed', 'delivered'] } }, orderBy: { createdAt: 'desc' },
        select: { id: true, code: true, cod: true, shippingFee: true, status: true },
    })
    return ds.find(d => GIAO_DANG_MO.includes(d.status)) ?? (ds[0]?.status === 'failed' ? ds[0] : null)
}
const bang = (a: number, b: number) => Math.abs(a - b) < 1
const tienMat = (p: TienPhieu) => Math.round((p.payments ?? []).reduce((s, k) => s + (k.type === 'cash' ? k.amount : 0), 0))

/** Tiền thu hộ theo phiếu mới. null = không suy ra chắc được từ phiếu cũ (thu ngân ghi tay) ⇒ để nguyên, quầy nói ra cho thu ngân tự so. */
export function thuHoMoi(d: ThuHo, goc: TienPhieu, moi: TienPhieu, phi: PhiGiao): number | null {
    const no = noConLaiCuaPhieu(goc), noMoi = noConLaiCuaPhieu(moi), doi = d.cod - no, coNo = no >= 1 || noMoi >= 1
    if (bang(doi, 0)) return noMoi
    if (doi > 0 && doi <= d.shippingFee - phi.cu + 0.5) { // phí ship không ghi vào phiếu, tài xế thu thêm
        if (bang(phi.cu, phi.moi)) return Math.round(noMoi + doi)
        if (coNo) return noMoi // nay phiếu ghi phí rồi thì khách nợ luôn phần đó: cộng nữa là thu phí hai lần
    }
    // Còn lại là phiếu ghi thu đủ mà tài xế vẫn đi thu. Có nợ xen vào thì không biết tài xế thu phần nào
    if (coNo) return null
    if (phi.cu >= 1 && bang(d.cod, phi.cu)) return phi.moi // khách trả tiền hàng trước, tài xế chỉ thu phí ship
    return bang(d.cod, goc.total) && tienMat(goc) >= goc.total - 1 ? Math.min(tienMat(moi), moi.total) : null // thu cả phiếu bằng tiền mặt
}

/** Số dòng đã chuyển. `giuThuHo` = tài xế vẫn thu số cũ vì không suy ra chắc được số mới */
export interface TheoPhieuMoi { baoHanh: number; phieuTra: number; donGiao: number; giuThuHo?: boolean }

/**
 * Chuyển mọi thứ gắn phiếu gốc sang phiếu mới. `db` = giao dịch đang ghi phiếu mới, hoặc client thường khi nối lại sau (POST /:id/revise).
 *
 * `phiGiao` = phí giao nằm trong phiếu gốc và phiếu mới. Có thì đơn giao còn mở đổi phí, thu hộ theo phiếu mới; quầy web gửi vì màn hình sửa
 * phiếu ở đó không hiện hai số này. App máy tính hiện và tự gửi PUT /shipping/:id ⇒ không gửi trường này, máy chủ không đoán hộ.
 */
export async function chuyenTheoPhieuMoi(
    db: any, goc: TienPhieu & { id: string }, moi: TienPhieu & { id: string; receiptNumber: string }, phiGiao?: PhiGiao | null,
): Promise<TheoPhieuMoi> {
    // Hỏi trước vì đụng vào bảng, cột cửa hàng chưa có là Postgres huỷ luôn cả phiếu bán. Bảng bảo hành có trước, cột này thêm sau (05/2026).
    const co: { bang: string }[] = await db.$queryRawUnsafe(`SELECT c.relname::text AS bang FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
        WHERE a.attrelid IN (to_regclass('"Warranty"'), to_regclass('"ShippingOrder"')) AND a.attname = 'transactionId' AND NOT a.attisdropped`)
    const coBang = (ten: string) => co.some(x => x.bang === ten)
    const cuaGoc = { transactionId: goc.id }, sangMoi = { transactionId: moi.id }
    const kq = {
        baoHanh: coBang('Warranty') ? (await db.warranty.updateMany({ where: cuaGoc, data: sangMoi })).count : 0,
        phieuTra: (await db.returnOrder.updateMany({ where: cuaGoc, data: { ...sangMoi, originalInvoice: moi.receiptNumber } })).count,
        donGiao: coBang('ShippingOrder') ? (await db.shippingOrder.updateMany({ where: cuaGoc, data: sangMoi })).count : 0,
    }
    if (!kq.donGiao || !phiGiao) return kq

    // Lệnh trên giữ khoá các đơn giao này tới hết giao dịch ⇒ không ai sửa xen vào giữa lúc đọc và lúc ghi
    const don = await donConGiao(db, sangMoi)
    if (!don) return kq
    const cod = thuHoMoi(don, goc, moi, phiGiao)
    const doi = {
        ...(cod === null ? {} : { cod }),
        ...(bang(phiGiao.cu, phiGiao.moi) ? {} : { shippingFee: phiGiao.moi }),   // phí chỉ ghi ở đơn giao, phiếu không có phí ⇒ không đụng
    }
    if (Object.keys(doi).length) await db.shippingOrder.update({ where: { id: don.id }, data: doi })
    return { ...kq, giuThuHo: cod === null && don.cod >= 1 }
}

/** `conNo` = phiếu mới khách còn nợ. Khác thu hộ thì quầy nói cả hai số cho thu ngân tự so */
export interface DonGiaoTheo { code: string; cod: number; shippingFee: number; conNo: number }

/** Đơn giao còn phải đi mà phiếu này nhận từ phiếu gốc (lập trước phiếu), để quầy nhắn tài xế số thu hộ. null = không có, hoặc không đọc được. */
export async function donGiaoTheoSang(prisma: any, p: TienPhieu & { id: string; createdAt: Date; revisionOfId?: string | null }): Promise<DonGiaoTheo | null> {
    if (!p.revisionOfId) return null
    try {
        const don = await donConGiao(prisma, { transactionId: p.id, createdAt: { lt: p.createdAt } })
        return don && { code: don.code, cod: don.cod, shippingFee: don.shippingFee, conNo: noConLaiCuaPhieu(p) }
    } catch (e) {
        console.error('[cap-nhat-phieu] không đọc được đơn giao theo sang phiếu mới:', e)
        return null
    }
}
