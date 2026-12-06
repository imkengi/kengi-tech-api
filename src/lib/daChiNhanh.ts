/**
 * ĐA CHI NHÁNH — PHƯƠNG ÁN A (chủ shop chốt 06/12/2026: «chọn A, làm luôn đi»)
 *
 *   - Nhập hàng TẬP TRUNG ở chi nhánh chính rồi CHUYỂN sang chi nhánh (lib/chuyenChiNhanh.ts).
 *   - Đơn sàn ĐÓNG ở chi nhánh chính ⇒ tồn đẩy lên sàn = tồn CỦA CHI NHÁNH CHÍNH, không phải Product.stock (tổng mọi chi
 *     nhánh): hàng đã chuyển sang chi nhánh khác không còn đóng đơn sàn được.
 *   - Chi nhánh phụ chỉ bán hàng ĐÃ có ở kho của mình.
 *
 * Cửa hàng MỘT chi nhánh không đổi gì: các hàm ở đây trả "không áp dụng" khi chỉ có một chi nhánh đang hoạt động.
 */

/** Số chi nhánh đang hoạt động. Prisma giả của bộ kiểm không có bảng Branch ⇒ 1 (một chi nhánh, không đổi gì). */
export async function demChiNhanhHoatDong(prisma: any): Promise<number> {
    if (typeof prisma?.branch?.count !== 'function') return 1
    return prisma.branch.count({ where: { status: 'active' } })
}

/**
 * Kho BÁN ĐƯỢC (type 'main') của các chi nhánh KHÔNG phải chi nhánh chính — kể cả chi nhánh đã ngừng (hàng còn nằm đó vẫn
 * không ở chi nhánh chính). Kho không gắn chi nhánh thuộc chi nhánh chính (quy ước cả hệ thống). Không chi nhánh nào mang
 * cờ "chính" ⇒ NÉM: không biết kho nào đóng đơn sàn thì đừng đoán.
 */
async function khoChinhCacChiNhanhPhu(prisma: any): Promise<string[]> {
    const chinh = await prisma.branch.findFirst({ where: { isMainBranch: true }, select: { id: true } })
    if (!chinh?.id) throw new Error('Cửa hàng nhiều chi nhánh nhưng không chi nhánh nào được đánh dấu là chi nhánh chính')
    const kho = await prisma.warehouse.findMany({
        where: { type: 'main', AND: [{ branchId: { not: null } }, { branchId: { not: chinh.id } }] },
        select: { id: true },
    })
    return kho.map((k: any) => String(k.id))
}

/**
 * Hàng đang nằm ở kho các CHI NHÁNH PHỤ theo mã (productId → số lượng, chỉ cộng dòng dương). Trả null khi cửa hàng chỉ có
 * một chi nhánh đang hoạt động ⇒ người gọi giữ Product.stock như cũ. Đọc hỏng ⇒ NÉM (người gọi quyết: đẩy tồn thì dừng).
 *
 * Vì sao TRỪ thay vì đọc thẳng kho chi nhánh chính: theo bất biến kho (Σ kho chính các chi nhánh = Product.stock) hai cách
 * bằng nhau, nhưng dữ liệu cũ có mã CHƯA TỪNG có dòng tồn ở kho chi nhánh chính (Product.stock cập nhật mà dòng kho chưa
 * tạo — "chưa reindex"). Đọc thẳng thì những mã đó lên sàn = 0, khoá hàng đang bán; trừ thì mã chưa từng chuyển đi chi
 * nhánh nào giữ ĐÚNG số đã đẩy bấy lâu. Hàng đang trên đường chuyển đã rời Product.stock lúc gửi ⇒ không cần trừ thêm.
 */
export async function tonOChiNhanhPhu(prisma: any, productIds?: string[]): Promise<Map<string, number> | null> {
    if ((await demChiNhanhHoatDong(prisma)) < 2) return null
    const ids = await khoChinhCacChiNhanhPhu(prisma)
    const m = new Map<string, number>()
    if (!ids.length) return m
    const dong = await prisma.warehouseStock.findMany({
        where: {
            warehouseId: { in: ids },
            quantity: { gt: 0 },
            ...(productIds ? { productId: { in: productIds } } : {}),
        },
        select: { productId: true, quantity: true },
    })
    for (const d of dong) {
        const k = String(d.productId)
        m.set(k, (m.get(k) || 0) + (Number(d.quantity) || 0))
    }
    return m
}

/** Tồn của CHI NHÁNH CHÍNH = Product.stock − hàng đang ở các chi nhánh phụ. Không kẹp: âm thì người gọi tự xử như tồn âm. */
export function tonChiNhanhChinh(stock: number | null | undefined, oChiNhanhPhu: number | null | undefined): number {
    return (Number(stock) || 0) - (Number(oChiNhanhPhu) || 0)
}

/**
 * Lọc thẻ kho (InventoryTransaction) theo MỘT chi nhánh. Chi nhánh CHÍNH gồm cả dòng KHÔNG gắn chi nhánh: đơn sàn,
 * KiotViet và mọi dòng ghi trước 06/12/2026 — quy ước "không gắn chi nhánh = chi nhánh chính" của cả hệ thống.
 */
export function locTheKhoTheoChiNhanh(branchId: string, laChiNhanhChinh: boolean): Record<string, any> {
    return laChiNhanhChinh ? { OR: [{ branchId }, { branchId: null }] } : { branchId }
}

/**
 * Người gọi đang ở CHI NHÁNH PHỤ theo token (có chi nhánh và cờ chi nhánh chính không bật). Người chưa gán chi nhánh
 * (không có branchId) KHÔNG tính là chi nhánh phụ — họ vốn thấy cả cửa hàng. Chỉ là điều kiện CẦN: chỗ chặn nghiệp vụ còn
 * phải xác nhận cửa hàng có từ hai chi nhánh đang hoạt động (demChiNhanhHoatDong) — cửa hàng một chi nhánh mà chi nhánh
 * duy nhất chưa bật cờ "chính" (dữ liệu cũ) không được bị chặn.
 */
export function laNguoiChiNhanhPhu(user: { branchId?: string | null; isMainBranch?: boolean } | null | undefined): boolean {
    return !!user?.branchId && user?.isMainBranch !== true
}
