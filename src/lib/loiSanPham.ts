/* ═══════════════════════════════════════════════════════════════════════════════
 *  LỖI GHI SẢN PHẨM → LỜI NÓI ĐƯỢC VỚI NGƯỜI DÙNG (03/12/2026)
 *
 *  Trước đây POST/PUT/DELETE /products bắt MỌI lỗi thành 500 "Internal server error",
 *  trang chỉ hiện "Lỗi khi tạo / xoá sản phẩm" — người dùng không có cách nào biết:
 *   - mã hàng (SKU) gõ trùng mã đã có (Product.sku @unique ⇒ Prisma P2002);
 *   - xoá một mã ĐÃ có phiếu bán / nhập / kiểm kho / đơn đặt (các bảng đó trỏ tới
 *     Product KHÔNG cascade ⇒ P2003) — đây là chủ ý giữ lịch sử, không phải hỏng;
 *   - danh mục / thương hiệu gửi lên không còn (P2003 lúc tạo / sửa).
 *  Đây là lỗi CÓ CHỦ Ý dành cho người dùng, không lộ chi tiết nội bộ nào.
 *  Lỗi khác vẫn 500 + thông báo chung như cũ.
 * ═══════════════════════════════════════════════════════════════════════════════ */

export type ThaoTacSanPham = 'tao' | 'sua' | 'xoa'

export interface LoiChoNguoiDung { status: number; error: string; code: string }

export function loiGhiSanPham(err: any, thaoTac: ThaoTacSanPham, ctx: { sku?: string | null; ten?: string | null } = {}): LoiChoNguoiDung | null {
    const ma = err?.code
    if (ma === 'P2002') {
        const truong = ([] as string[]).concat(err?.meta?.target ?? []).join(',')
        // sku là cột @unique duy nhất của Product; target lạ thì vẫn nói chung chung, không đoán tên cột
        const sku = ctx.sku ? ` «${ctx.sku}»` : ''
        return {
            status: 409, code: 'SKU_TRUNG',
            error: !truong || truong.includes('sku')
                ? `Mã hàng (SKU)${sku} đã có ở một sản phẩm khác — đổi mã khác hoặc tìm sản phẩm đó để sửa.`
                : 'Thông tin bị trùng với một sản phẩm khác.',
        }
    }
    if (ma === 'P2003') {
        if (thaoTac === 'xoa') {
            const ten = ctx.ten ? `«${ctx.ten}» ` : 'Sản phẩm này '
            return {
                status: 409, code: 'SP_CO_PHIEU',
                error: `${ten}đã có phiếu bán, phiếu nhập hoặc phiếu kho — không xoá được để giữ lịch sử sổ sách. ` +
                    'Nếu là mã trùng, dùng «Gộp vào mã khác…» thay vì xoá.',
            }
        }
        return { status: 400, code: 'THAM_CHIEU_SAI', error: 'Danh mục hoặc thương hiệu đã chọn không còn — chọn lại rồi lưu.' }
    }
    if (ma === 'P2025') return { status: 404, code: 'KHONG_THAY', error: 'Không tìm thấy sản phẩm (có thể vừa bị xoá).' }
    return null
}

/* XOÁ MÃ CÒN HÀNG: WarehouseStock KHÔNG có khoá ngoại tới Product ⇒ xoá được mã thì các dòng tồn của nó ở lại
 * thành hàng «ma» — kho chính lệch Product.stock (bất biến kho), kho hư hỏng / bảo hành mất dấu món đang có phiếu.
 * Chặn từ đầu, nói rõ còn bao nhiêu ở kho nào. */
export function loiXoaMaConTon(ten: string, ton: { kho: string; soLuong: number }[]): LoiChoNguoiDung | null {
    const con = ton.filter(t => t.soLuong !== 0)
    if (!con.length) return null
    const chiTiet = con.slice(0, 4).map(t => `${t.kho}: ${t.soLuong.toLocaleString('vi-VN')}`).join(', ') + (con.length > 4 ? ', …' : '')
    return {
        status: 409, code: 'SP_CON_TON',
        error: `«${ten}» còn hàng trong kho (${chiTiet}) — không xoá được. Kiểm kho về 0, chuyển hàng đi, hoặc dùng «Gộp vào mã khác…».`,
    }
}
