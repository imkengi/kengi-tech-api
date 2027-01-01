/* ═══════════════════════════════════════════════════════════════════════════
 *  MÃ LƯỢT BÁN — bấm «Thanh toán» lại mà không ra hai phiếu (01/01/2027)
 *
 *  Quầy web chờ 15 giây rồi bỏ cuộc và báo «đơn CHƯA được lưu». Nhưng mạng đứt ở lượt VỀ thì phiếu đã nằm trong sổ: thu ngân bấm lại là
 *  hai phiếu, trừ kho hai lần, ghi nợ hai lần.
 *
 *  Quầy đặt cho mỗi lần bán một mã, gửi lại bao nhiêu lần vẫn mã đó. Máy chủ lấy mã làm KHOÁ CHÍNH của phiếu: hai lượt gửi chạy cùng lúc thì
 *  Postgres bắt lượt sau đứng đợi lượt trước rồi báo trùng, không cần thêm cột, không cần migrate.
 *
 *  Khuôn mã giống hệt mã phiếu máy chủ vẫn tự đặt (cuid: chữ c + 24 chữ thường hoặc số), vì khoá hoá đơn điện tử bên VNPT lấy từ mã phiếu.
 *
 *  App máy tính không dùng mã này: nó nhận ra phiếu đã gửi bằng SỐ PHIẾU của máy, xem lib/banNgoaiTuyen.ts.
 * ═══════════════════════════════════════════════════════════════════════════ */

import { laPhieuDaGhi } from './banNgoaiTuyen'

export const MA_LUOT_BAN = /^c[a-z0-9]{24}$/

const gan = (a: unknown, b: unknown) => Math.abs((Number(a) || 0) - (Number(b) || 0)) < 1
const cachTra = (ds: any) => (Array.isArray(ds) ? ds : []).map((p: any) => `${p.type}:${Math.round(Number(p.amount) || 0)}:${p.reference || ''}`).sort().join('|')
/** Tiền cửa hàng giữ lại: khách đưa 500.000đ, thối 300.000đ thì là 200.000đ. Bấm lại mà gõ tiền khách đưa khác đi thì vẫn là phiếu đó. */
const thuThat = (p: any) => (Number(p.amountReceived) || 0) - (Number(p.change) || 0)

/** Quầy chọn người bán đã nghỉ hoặc bị khoá thì phiếu đứng tên người bấm máy (routes/transactions.ts): lệch tên mà vẫn là phiếu đó. */
async function cungNguoiBan(prisma: any, daCo: any, gui: any): Promise<boolean> {
    const chon = String(gui.salespersonId || '').trim()
    if (!chon || !daCo.salespersonId || chon === daCo.salespersonId) return true
    return !(await prisma.user.findFirst({ where: { id: chon, employeeStatus: 'active' }, select: { id: true } }))
}

/**
 * Phiếu đã ghi của lượt này có đúng là giỏ hàng vừa gửi lại không. Khác ⇒ thu ngân đã đổi giỏ sau lần bấm hỏng (thêm hàng, đổi cách trả tiền,
 * đổi khách…): trả lời «đã lưu» là thứ vừa đổi mất mà không ai biết.
 *
 * So kỹ hơn laPhieuDaGhi (so cả tiền đã thu, cách trả, thành tiền từng dòng, ghi chú, người bán, phiếu được sửa): app máy tính gửi lại sau
 * nhiều ngày, phiếu có thể đã thu thêm nợ nên không so được; ở đây chỉ cách nhau vài giây, và nói «khác» thì cũng chỉ là bảo thu ngân phiếu
 * trước đã lưu, không lập thêm phiếu nào.
 */
export async function laLuotDaGhi(prisma: any, daCo: any, gui: any): Promise<boolean> {
    return daCo.status === (gui.status || 'completed')
        && gan(daCo.subtotal, gui.subtotal) && gan(daCo.discount, gui.discount) && gan(daCo.tax, gui.tax)
        && gan(thuThat(daCo), thuThat(gui))
        && cachTra(daCo.payments) === cachTra(gui.payments)
        && (daCo.notes || '') === (gui.notes || '')
        && (daCo.revisionOfId || null) === (gui.revisionOfId || null)
        && await laPhieuDaGhi(prisma, daCo, gui, true)
        && await cungNguoiBan(prisma, daCo, gui)
}
