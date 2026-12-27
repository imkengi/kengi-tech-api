/* ═══════════════════════════════════════════════════════════════════════════
 *  BÁN KHI MẤT MẠNG — phiếu lập trên máy bán hàng, gửi lên sau (27/12/2026)
 *
 *  App máy tính (Kengi PC) đang bán thì rớt mạng: phiếu được ghi vào hàng chờ trên máy, in cho khách, có mạng thì tự
 *  gửi. Gửi lại là chuyện bình thường (lượt trước có thể đã ghi xong mà câu trả lời rớt giữa đường) ⇒ máy chủ phải
 *  nhận ra phiếu đã có, không ghi thêm lần nữa. Khoá nhận ra là SỐ PHIẾU do máy bán đặt: cột receiptNumber đã unique
 *  nên không cần thêm cột, không cần migrate.
 *
 *  Khuôn số: HDM<yymmdd>-<hhmmss>-<3 ký tự của máy>, vd HDM261227-101530-K7Q
 *   - có chữ M sau HD: số KiotViet là HD + toàn chữ số (HD261227 là số có thật) — khoá bút toán `COLLECT-HD261227-` mà
 *     phiếu máy mang số HD261227-101530-… thì huỷ phiếu KiotViet kia sẽ đảo nhầm bút toán của phiếu này;
 *   - ba ký tự của máy bắt đầu bằng CHỮ: `COLLECT-<số>-111` / `-112` là bút toán thu tách theo tài khoản, đuôi toàn số
 *     sẽ đọc thành hai nghĩa;
 *   - không có dấu chấm: `.1`, `.2` là phiếu cập nhật của phiếu gốc.
 *
 *  Vì sao không mở hẳn receiptNumber / transactionDate ở POST /api/transactions: web và app Android không cần, mở ra là
 *  client nào cũng đặt được số và lùi được ngày. Đường này nhận đúng một khuôn số, lùi tối đa BAN_LUI_TOI_DA_NGAY ngày,
 *  không vào kỳ đã khoá sổ.
 * ═══════════════════════════════════════════════════════════════════════════ */

import { gioVN } from './nguonPhieu'

export const SO_PHIEU_MAY = /^HDM\d{6}-\d{6}-[A-Z][0-9A-Z]{2}$/
export const BAN_LUI_TOI_DA_NGAY = 30

const NGAY_MS = 24 * 60 * 60_000

export type GioBan = { ok: true; luc: Date } | { ok: false; loi: string }

/**
 * Giờ bán máy gửi lên. Đồng hồ máy bán chạy nhanh ⇒ giờ bán ở tương lai: lấy giờ máy chủ (phiếu là thật, đừng từ chối vì
 * cái đồng hồ). Quá cũ ⇒ từ chối kèm câu nói được cho người bán.
 */
export function gioBanCuaMay(transactionDate: string, bayGio: Date = new Date()): GioBan {
    const t = Date.parse(transactionDate)
    if (!Number.isFinite(t)) return { ok: false, loi: 'Giờ bán gửi lên không đọc được.' }
    if (bayGio.getTime() - t > BAN_LUI_TOI_DA_NGAY * NGAY_MS) {
        return { ok: false, loi: `Phiếu bán đã quá ${BAN_LUI_TOI_DA_NGAY} ngày — nhập lại bằng tay trên máy bán hàng để ghi vào hôm nay.` }
    }
    return { ok: true, luc: new Date(Math.min(t, bayGio.getTime())) }
}

/**
 * Dòng nhật ký cho chủ shop khi thu ngân bỏ một phiếu bán lúc mất mạng: phiếu đó đã in cho khách, đã thu tiền mà không bao giờ vào sổ,
 * nên đây là dấu vết duy nhất trên máy chủ.
 */
export function chuBoPhieu(b: { receiptNumber: string; luc: string; boLuc: string; tong: number; nguoiBan: string; nguoiBo: string; vaoGio: boolean; hang: { ten: string; soLuong: number }[] }): string {
    const hang = b.hang.slice(0, 20).map((h) => `${h.soLuong} × ${h.ten}`).join('; ') + (b.hang.length > 20 ? `; và ${b.hang.length - 20} dòng nữa` : '')
    return `Bỏ phiếu ${b.receiptNumber} (${Math.round(b.tong).toLocaleString('vi-VN')}₫) bán lúc mất mạng, chưa vào sổ: ${b.nguoiBan} bán lúc ${gioVN(new Date(b.luc))}, `
        + `${b.nguoiBo} bỏ lúc ${gioVN(new Date(b.boLuc))}${b.vaoGio ? ' để sửa rồi thanh toán lại' : ''}. Hàng: ${hang}`
}

/**
 * Phiếu đã nằm trên máy chủ có phải CHÍNH phiếu máy đang gửi lại không: cùng tổng tiền, cùng số dòng hàng. Khác ⇒ hai máy
 * trùng số (hiếm) hoặc máy gửi nhầm — không được coi là đã ghi, kẻo mất một phiếu mà không ai biết.
 * Không so giờ bán: lần đầu máy chủ có thể đã kéo giờ tương lai về giờ của nó.
 */
export function cungMotPhieu(
    daCo: { total?: number | null; _count?: { items?: number }; items?: unknown[] },
    gui: { total?: number | null; items?: unknown[] },
): boolean {
    const soDong = daCo._count?.items ?? daCo.items?.length ?? 0
    return Math.abs((Number(daCo.total) || 0) - (Number(gui.total) || 0)) < 1 && soDong === (gui.items?.length ?? 0)
}
