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
import { giaiConTroGop, LoiQuyDoiMaGop } from './quyDoiMaGop'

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

interface PhieuDeSo {
    total?: number | null
    customerId?: string | null
    items?: { productId?: string | null; quantity?: number | null; unitPrice?: number | null; lineTotal?: number | null }[]
}

/**
 * Phiếu đã nằm trên máy chủ có phải CHÍNH phiếu máy đang gửi lại không: cùng tổng tiền, cùng khách, cùng các dòng hàng (mã hàng, số
 * lượng, đơn giá; thứ tự nào cũng được). Khác ⇒ hai máy trùng số — máy cài bằng cách chép cả ổ đĩa / thư mục Kengi mang cùng ba ký tự
 * máy, bán cùng một giây là ra cùng số. Không được coi là đã ghi, kẻo mất một phiếu mà không ai biết (trước 28/12/2026 chỉ so tổng tiền
 * và SỐ dòng: hai máy cùng bán một món 50.000đ là mất phiếu sau).
 *
 * Nhầm chiều ngược lại còn hại hơn: phiếu GỬI LẠI mà bảo là phiếu khác thì máy lấy số mới ⇒ ghi HAI phiếu. Nên chỉ so thứ đường bán hàng
 * lưu y như máy gửi và về sau không ai sửa. KHÔNG so: giờ bán (máy chủ kéo giờ tương lai về giờ của nó), trạng thái, đã thu, tên khách,
 * ghi chú, số lượng theo đơn vị gốc. `doi` = thứ đã đổi SAU khi ghi, không tính là khác — xem laPhieuDaGhi; `tienDong` = so thêm thành tiền
 * từng dòng (lib/luotBan.ts).
 */
export function cungMotPhieu(daCo: PhieuDeSo, gui: PhieuDeSo, doi: { khachMat?: boolean; gop?: Map<string, string>; tienDong?: boolean } = {}): boolean {
    const gop = doi.gop ?? new Map<string, string>()
    const maDich = new Set(gop.values())
    const cacDong = (p: PhieuDeSo) => (p.items ?? []).map((i) => {
        const ma = gop.get(String(i.productId)) ?? String(i.productId)
        // gộp mã nhân số lượng, chia đơn giá của dòng đã ghi ⇒ mã dính tới gộp thì chỉ so mã
        return maDich.has(ma) ? { ma, sl: 0, gia: 0, tien: 0 } : { ma, sl: Number(i.quantity), gia: Number(i.unitPrice), tien: doi.tienDong ? Number(i.lineTotal) || 0 : 0 }
    }).sort((x, y) => (x.ma === y.ma ? x.sl - y.sl || x.gia - y.gia || x.tien - y.tien : x.ma < y.ma ? -1 : 1))
    const a = cacDong(daCo), b = cacDong(gui)
    return Math.abs((Number(daCo.total) || 0) - (Number(gui.total) || 0)) < 1
        && (!!doi.khachMat || (daCo.customerId || null) === (gui.customerId || null))
        && a.length === b.length
        && a.every((x, i) => x.ma === b[i].ma && x.sl === b[i].sl && Math.abs(x.gia - b[i].gia) < 1 && Math.abs(x.tien - b[i].tien) < 1)
}

/**
 * Như cungMotPhieu, có đọc thêm CSDL: so thẳng mà lệch thì trước khi nói «phiếu khác» phải loại hai thứ đổi SAU khi phiếu đã ghi:
 *   - mặt hàng bị GỘP MÃ: lib/mergeProduct sửa cả dòng phiếu cũ (đổi sang mã đích, nhân số lượng, chia đơn giá);
 *   - khách trên phiếu không còn (xoá, dọn trùng): khoá ngoại SET NULL ⇒ phiếu đã ghi mất khách.
 * Đọc hỏng thì ném — chưa biết thì đừng kết luận, máy gửi lại sau.
 */
export async function laPhieuDaGhi(prisma: any, daCo: PhieuDeSo, gui: PhieuDeSo, tienDong = false): Promise<boolean> {
    if (cungMotPhieu(daCo, gui, { tienDong })) return true
    const khachMat = !!gui.customerId && gui.customerId !== daCo.customerId
        && !(await prisma.customer.findUnique({ where: { id: gui.customerId }, select: { id: true } }))
    const ma = [...(daCo.items ?? []), ...(gui.items ?? [])].map((i) => String(i.productId))
    let gop: Map<string, string>
    try {
        gop = new Map([...await giaiConTroGop(prisma, ma)].map(([id, d]) => [id, d.id]))
    } catch (e) {
        if (!(e instanceof LoiQuyDoiMaGop)) throw e
        // con trỏ gộp vòng tròn / đứt ⇒ không lần ra mã nào thành mã nào: coi mọi mã như nhau, chỉ còn so số dòng
        gop = new Map(ma.map((id) => [id, '']))
    }
    return cungMotPhieu(daCo, gui, { khachMat, gop, tienDong })
}
