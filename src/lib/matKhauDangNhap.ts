/**
 * MẬT KHẨU + TRẠNG THÁI ĐĂNG NHẬP (10/12/2026, soát vận hành A1).
 *
 * Soát trước khi đưa web vào vận hành thay KiotViet thấy ba lỗ ở tài khoản nhân viên:
 *  1. Tạo nhân viên không nhập mật khẩu ⇒ máy chủ đặt một mật khẩu cố định ai cũng biết ('123456'), email tự sinh theo
 *     mã nhân viên ⇒ đoán được mã là đăng nhập được. Tài khoản tạo theo đường cũ phải được chủ đặt lại mật khẩu.
 *  2. «Cho nghỉ việc» (employeeStatus 'inactive') vẫn đăng nhập được — /login chỉ soát isLocked.
 *  3. /login soát khoá TRƯỚC mật khẩu và báo hai câu khác nhau cho «không có người này» / «sai mật khẩu» ⇒ gõ bừa là
 *     biết tên đăng nhập nào có thật, tài khoản nào đang bị khoá.
 *
 * Một chỗ cho mọi tuyến đặt / kiểm mật khẩu (tạo nhân viên, đặt lại, /auth/register, sửa tài khoản, đăng nhập) để luật
 * không lệch nhau. Luật độ mạnh GIỮ ĐÚNG luật đã có ở đổi / quên mật khẩu (≥ 8 ký tự, có chữ hoa và số) — FE trang Nhân
 * viên phải soát cùng luật.
 */
import crypto from 'crypto'

/** Mật khẩu máy chủ từng tự đặt khi tạo nhân viên không nhập mật khẩu — ai biết hệ thống cũng biết. */
export const MAT_KHAU_MAC_DINH_CU = '123456'

export const LUAT_MAT_KHAU = 'Mật khẩu phải có ít nhất 8 ký tự, bao gồm chữ hoa và số'

/** Câu báo chung cho «không có tài khoản» và «sai mật khẩu» — hai ca phải giống hệt nhau. */
export const LOI_DANG_NHAP_CHUNG = 'Tên đăng nhập/email hoặc mật khẩu không đúng'

export function laMatKhauMacDinhCu(pw: unknown): boolean {
    return typeof pw === 'string' && pw === MAT_KHAU_MAC_DINH_CU
}

/** null = đạt; chuỗi = lý do từ chối (đưa thẳng ra người dùng). */
export function lyDoMatKhauYeu(pw: unknown): string | null {
    if (typeof pw !== 'string' || !pw) return 'Thiếu mật khẩu'
    if (pw.length > 128) return 'Mật khẩu dài quá 128 ký tự'
    if (laMatKhauMacDinhCu(pw)) return 'Không dùng mật khẩu mặc định cũ 123456 — ai biết hệ thống cũng đoán được'
    if (pw.length < 8 || !/[A-Z]/.test(pw) || !/[0-9]/.test(pw)) return LUAT_MAT_KHAU
    return null
}

/* Bảng chữ bỏ ký tự dễ nhầm khi đọc cho nhau / gõ trên điện thoại (0/O, 1/l/I). */
const CHU_THUONG = 'abcdefghijkmnpqrstuvwxyz'
const CHU_HOA = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
const SO = '23456789'

function chon(bang: string): string {
    return bang[crypto.randomInt(bang.length)]
}

/** Mật khẩu tạm 10 ký tự, LUÔN đạt lyDoMatKhauYeu (có chữ hoa + số), sinh bằng crypto (không Math.random). */
export function sinhMatKhauTam(): string {
    const tatCa = CHU_THUONG + CHU_HOA + SO
    const kyTu = [chon(CHU_HOA), chon(SO), chon(CHU_THUONG)]
    while (kyTu.length < 10) kyTu.push(chon(tatCa))
    // Xáo Fisher–Yates để chữ hoa / số không luôn đứng đầu
    for (let i = kyTu.length - 1; i > 0; i--) {
        const j = crypto.randomInt(i + 1)
        const t = kyTu[i]; kyTu[i] = kyTu[j]; kyTu[j] = t
    }
    return kyTu.join('')
}

/**
 * Tài khoản có được đăng nhập / làm mới phiên không. Gọi SAU khi đã xác thực mật khẩu (hoặc Google) — gọi trước là lộ
 * trạng thái tài khoản cho người chưa chứng minh được gì. null = cho qua.
 * Trạng thái nhân viên: chỉ 'active' mới vào — web hiện MỌI giá trị khác là «đã nghỉ», và các tuyến sửa nhân viên thu hồi
 * phiên khi trạng thái rời 'active'; chặn riêng 'inactive' thì giá trị lạ (nhập Excel, gọi API) vừa bị đá ra vừa đăng nhập
 * lại được. Trống / null (tài khoản cũ chưa có cột) = cho qua như trước.
 */
export function lyDoChanDangNhapTrangThai(u: { isLocked?: boolean | null; employeeStatus?: string | null }): string | null {
    if (u.isLocked) return 'Tài khoản đã bị khóa. Liên hệ quản trị viên.'
    if (u.employeeStatus && u.employeeStatus !== 'active') {
        return 'Tài khoản này đã được chuyển sang «Nghỉ việc» nên không đăng nhập được. Nhờ chủ cửa hàng mở lại ở trang Nhân viên nếu còn làm.'
    }
    return null
}

/** Lý do chặn đăng nhập bằng mật khẩu mặc định cũ — người dùng đã gõ đúng 123456 nên nói thẳng. */
export const LOI_MAT_KHAU_MAC_DINH =
    'Tài khoản này còn dùng mật khẩu mặc định cũ 123456 — ai biết tên đăng nhập cũng vào được, nên hệ thống đã chặn. ' +
    'Nhờ chủ cửa hàng đặt mật khẩu mới cho bạn ở trang Nhân viên › Đặt lại mật khẩu.'
