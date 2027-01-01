/* NỢ KHÁCH DO KIOTVIET GIỮ (04/12/2026, đợt «Đối tác»).
 *
 * Cửa hàng nối KiotViet: Customer.debt là BẢN SAO số dư bên KiotViet (kiotvietSync.lamTuoiNoKhach sau mỗi
 * chứng từ + cron doiChieuNoKiotViet mỗi đêm ghi lại đúng số KiotViet). Thu nợ ghi ở Kengi cho khách này
 * thì lượt đồng bộ sau ghi đè số dư về số KiotViet — còn phiếu thu Kengi thì vẫn nằm đó, và khi chủ shop
 * ghi lại khoản ấy bên KiotViet, phiếu thu KiotViet về Kengi lần nữa ⇒ tiền vào sổ HAI lần.
 * ⇒ Khách có ánh xạ KiotVietMap(entity 'customer') trong lúc cấu hình KiotViet đang bật: thu nợ bên KiotViet.
 *
 * TẮT KiotViet rồi, số dư do nó đặt lần cuối vẫn nằm lại: phiếu ghi nợ lập ở Kengi lúc còn nối không có trong số dư đó. Hỏi cho một
 * phiếu cụ thể thì đưa giờ lập phiếu (`lapLuc`, lib/noCuaPhieu.ts): tìm xem SAU giờ đó KiotViet còn ghi nợ lần nào không, webhook hoặc một
 * lượt đồng bộ ghi thật. Đừng dựa vào `updatedAt` của cấu hình: lưu lại cấu hình sau khi tắt cũng đổi giờ đó. Không biết lượt ấy có đụng đúng
 * khách này không ⇒ coi như có.
 *
 * Đọc hỏng (bảng chưa có ở schema cũ, mất kết nối…) ⇒ coi như KHÔNG do KiotViet giữ: không chặn oan một
 * cửa hàng không dùng KiotViet chỉ vì đọc cấu hình lỗi. Chỉ đọc cột `enabled`/`syncCustomers` — bảng
 * cấu hình còn giữ khoá bí mật, không bao giờ trả ra ngoài. */

/** Những lượt đồng bộ có ghi lại nợ khách. Dò theo MỘT PHẦN tên: KiotVietSyncLog.entity nối nhiều loại bằng dấu phẩy, và có tên kèm đuôi
 * (phieu-thu.khach, phieu-thu-bu, doi-chieu-no-tay). Thêm đường nào gọi lamTuoiNoKhach / doiChieuNoKhach thì nhật ký của nó phải khớp ở đây. */
const GHI_NO = ['doi-chieu-no', 'phieu-thu', 'customers', 'invoices', 'returns', 'cashflow']

async function kiotVietDangGiuNoKhach(prisma: any, lapLuc?: Date | null): Promise<boolean> {
    const cfg = await prisma.kiotVietConfig
        .findUnique({ where: { id: 'default' }, select: { enabled: true, syncCustomers: true, lastWebhookAt: true } })
        .catch(() => null)
    if (!cfg) return false
    // Cùng điều kiện với cron đối chiếu nợ đêm: có cấu hình và không tắt hẳn
    if (cfg.enabled !== false && cfg.syncCustomers !== false) return true
    if (!lapLuc) return false
    if (cfg.lastWebhookAt && new Date(cfg.lastWebhookAt) >= lapLuc) return true // cổng tắt thì webhook dừng trước chỗ ghi giờ này
    return !!(await prisma.kiotVietSyncLog.findFirst({
        where: { dryRun: false, finishedAt: { gte: lapLuc }, OR: GHI_NO.map(e => ({ entity: { contains: e } })) },
        select: { id: true },
    }).catch(() => null))
}

/** Trong `ids`, những khách nào có nợ do KiotViet giữ. Rỗng nếu cửa hàng không nối KiotViet (hoặc đọc hỏng). */
export async function khachNoTheoKiotViet(prisma: any, ids: string[], lapLuc?: Date | null): Promise<Set<string>> {
    const kq = new Set<string>()
    if (!ids.length || !(await kiotVietDangGiuNoKhach(prisma, lapLuc))) return kq
    for (let i = 0; i < ids.length; i += 1000) {
        const rows: { localId: string }[] = await prisma.kiotVietMap
            .findMany({ where: { entity: 'customer', localId: { in: ids.slice(i, i + 1000) } }, select: { localId: true } })
            .catch(() => [])
        for (const r of rows) kq.add(r.localId)
    }
    return kq
}

export async function noTheoKiotViet(prisma: any, customerId: string, lapLuc?: Date | null): Promise<boolean> {
    return (await khachNoTheoKiotViet(prisma, [customerId], lapLuc)).has(customerId)
}

export const LOI_THU_NO_KIOTVIET =
    'Nợ của khách này lấy từ KiotViet — hãy thu nợ bên KiotViet, lượt đồng bộ sau Kengi tự cập nhật. ' +
    'Thu ở đây sẽ bị KiotViet ghi đè số dư, còn tiền thì dễ bị tính hai lần.'
