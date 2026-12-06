/**
 * AI ĐƯỢC ĐĂNG NHẬP THẲNG VÀO CHI NHÁNH NÀO (06/12/2026).
 *
 * Trước đây POST /api/auth/login nhận `branchId` từ trang đăng nhập mà KHÔNG kiểm: thu ngân của chi nhánh phụ chọn
 * "chi nhánh chính" trong ô chọn là được token `isMainBranch: true` ⇒ getBranchFilter trả {} ⇒ thấy phiếu, sổ quỹ,
 * chi phí… của MỌI chi nhánh. Cùng việc đó qua POST /api/auth/switch-branch thì bị chặn 403 — hai cửa vào một nhà,
 * một cửa khoá một cửa không.
 *
 * Luật ở đây khớp switch-branch (routes/auth.ts) và canAccessBranch (middleware/auth.ts):
 *   - admin / manager / owner / superadmin: vào được mọi chi nhánh đang hoạt động;
 *   - người ĐÃ gán chi nhánh: CHỈ chi nhánh của mình;
 *   - người CHƯA gán chi nhánh: cho chọn — họ vốn đã thấy mọi chi nhánh (getBranchFilter trả {}), chọn một chi nhánh
 *     chỉ thu hẹp lại, không mở rộng thêm quyền.
 * Chi nhánh gửi lên phải tồn tại và đang 'active' (trang đăng nhập chỉ liệt kê chi nhánh active — gửi chi nhánh khác
 * là gõ tay/đoán id).
 *
 * Không gửi `branchId` (app máy tính, app Android) ⇒ không kiểm gì: đăng nhập vào chi nhánh gốc như cũ.
 */
export const VAI_TRO_MOI_CHI_NHANH = ['admin', 'manager', 'owner', 'superadmin']

export function lyDoChanChiNhanhDangNhap(p: {
    /** vai trò người đăng nhập */
    role: string | null | undefined
    /** User.branchId — chi nhánh gốc; null = chưa gán */
    chiNhanhGoc: string | null | undefined
    /** chi nhánh tra theo `branchId` gửi lên; null = không thấy */
    chiNhanhChon: { id: string; status: string | null | undefined } | null
}): string | null {
    if (!p.chiNhanhChon || p.chiNhanhChon.status !== 'active') {
        return 'Chi nhánh không tồn tại hoặc đã ngừng hoạt động — tải lại trang đăng nhập rồi chọn lại'
    }
    const role = String(p.role || '').toLowerCase()
    if (VAI_TRO_MOI_CHI_NHANH.includes(role)) return null
    if (!p.chiNhanhGoc) return null
    if (p.chiNhanhGoc === p.chiNhanhChon.id) return null
    return 'Tài khoản của bạn thuộc chi nhánh khác — hãy chọn đúng chi nhánh của mình (hoặc nhờ quản lý chuyển chi nhánh cho bạn)'
}

/** `branchId` trong thân yêu cầu đăng nhập: chỉ nhận chuỗi khác rỗng — kiểu khác (số, đối tượng…) coi như không gửi. */
export function docChiNhanhGuiLen(v: unknown): string | null {
    return typeof v === 'string' && v.trim() ? v.trim() : null
}
