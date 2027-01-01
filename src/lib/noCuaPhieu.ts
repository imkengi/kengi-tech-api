/* NỢ CỦA MỘT PHIẾU trong số dư nợ của khách.
 *
 * Huỷ phiếu, sửa phiếu, trả hàng, giảm giá sau bán và thu tiền trên chính phiếu đều bớt nợ khách theo phiếu đó, cùng một luật: tiền ai trả ở lại
 * người đó, số dư âm = khách trả trước. Bộ soát: check:cap-nhat-phieu từ mục 9. */

import { noTheoKiotViet } from './noKhachKiotViet'

/**
 * Một phiếu bớt `can` đồng nợ thì gỡ được bao nhiêu khỏi khách đang nợ `no`.
 *
 * Nợ khách nhỏ hơn `can` là khách đã trả bằng «Thu nợ» theo khách, hoặc đang trả trước. Trừ tới 0 rồi thôi thì khoản đó biến mất: tổng nợ khách
 * cao hơn TK 131 đúng bằng nó, huỷ phiếu thu sau đó là khách nợ oan. Nên gỡ đúng số phiếu này đã cộng vào nợ khách theo sổ nợ. Sửa phiếu sang
 * khách khác cũng không tự chuyển tiền đã trả theo.
 * Vẫn chỉ trừ tới 0 khi số dư không chắc còn chứa nợ của phiếu: phiếu không có dòng sổ nợ, hoặc nơi khác đặt lại số dư (`chiToi0`, xem noBiDatLai).
 */
export async function noGoDuoc(tx: any, phieu: { receiptNumber: string; customerId?: string | null }, can: number, no: number, chiToi0: boolean): Promise<number> {
    const toiKhong = Math.min(can, Math.max(0, no))
    if (toiKhong >= can || chiToi0) return toiKhong
    // «Hủy phiếu thu nợ HĐ …» không tính: dòng đó chỉ trả lại phần «Thanh toán nợ HĐ» đã trừ, nợ treo không vượt hai loại dưới đây
    const daCong = await tx.debtEntry.aggregate({
        _sum: { amount: true },
        where: {
            customerId: phieu.customerId, type: 'debt',
            OR: [{ description: `Nợ từ HĐ ${phieu.receiptNumber}` }, { description: `Hủy phiếu thu HĐ ${phieu.receiptNumber} - ghi nợ lại` }],
        },
    })
    return Math.max(toiKhong, Math.min(can, Number(daCong?._sum?.amount) || 0))
}

/**
 * Phiếu còn nợ, mà sau khi lập phiếu có nơi khác đặt lại số dư nợ của khách: KiotViet (cả khi vừa tắt, xem noKhachKiotViet.ts), hoặc MISA bật «Ghi
 * đè công nợ». Số dư mới không tính nợ của phiếu, trừ quá 0 là bịa ra một khoản trả trước.
 *
 * Hỏi NGOÀI giao dịch: cửa hàng thiếu một trong các bảng này thì câu đọc hỏng kéo hỏng cả giao dịch.
 */
export async function noBiDatLai(prisma: any, phieu: { status: string; customerId?: string | null; createdAt?: Date | string | null } | null): Promise<boolean> {
    if (!phieu?.customerId || phieu.status !== 'partial') return false
    const lapLuc = phieu.createdAt ? new Date(phieu.createdAt) : null
    if (await noTheoKiotViet(prisma, phieu.customerId, lapLuc)) return true
    const misa = await prisma.misaConfig.findUnique({ where: { id: 'default' }, select: { overwriteDebt: true } }).catch(() => null)
    if (!misa?.overwriteDebt || !lapLuc) return false
    // Hỏi đúng lượt có kéo công nợ: `lastSyncAt` của cấu hình nhích cả khi chỉ kéo hàng hoá
    return !!(await prisma.misaSyncLog.findFirst({ where: { dryRun: false, entity: { contains: 'debtCustomer' }, finishedAt: { gte: lapLuc } }, select: { id: true } }).catch(() => null))
}
