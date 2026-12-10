import { Router, Request, Response } from 'express'
import { errorDetail } from '../lib/errorResponse'
import { authMiddleware, getBranchFilter, AuthRequest, getBranchId, canAccessBranch } from '../middleware/auth'
import { requireRole } from '../middleware/roleMiddleware'
import { requirePermission } from '../middleware/permissionMiddleware'
import bcrypt from 'bcryptjs'
import { validate } from '../middleware/validate'
import { CreateEmployeeSchema, UpdateEmployeeSchema } from '../schemas'
import { nextCode } from '../lib/codeGenerator'
import { CHON_NHAN_VIEN_AN_TOAN } from '../lib/nhanVienAnToan'
import { lyDoChanQuanLyTaiKhoan, truongCoMat } from '../lib/phamViKhoaApi'
import { ROLE_PERMISSIONS } from '../lib/rolePermissions'
import { lyDoMatKhauYeu, sinhMatKhauTam } from '../lib/matKhauDangNhap'
import { deleteRefreshTokensForUser } from './auth'

/* Mọi tuyến tạo / khoá / xoá / phân quyền / đặt mật khẩu nhân viên = quản lý tài khoản đăng nhập ⇒ khoá API (kể cả
 * "API Secret" vai trò admin) KHÔNG làm được, chỉ người đăng nhập kengi.vn (02/12/2026, lyDoChanQuanLyTaiKhoan). PUT /:id
 * vẫn cho khoá sửa tên / SĐT / lương / ghi chú / chi nhánh. */
function chanKhoa(req: AuthRequest, res: Response, viec: string): boolean {
    const lyDo = lyDoChanQuanLyTaiKhoan((req as any).viaApiKey, req.user, viec)
    if (!lyDo) return false
    res.status(403).json({ success: false, error: lyDo })
    return true
}

const router = Router()

/* Mọi đường trả nhân viên ra ngoài đều `select: CHON_NHAN_VIEN_AN_TOAN` (danh sách TRẮNG — 09/11/2026).
 * Trước đó các route dưới đây trả nguyên dòng User chỉ bỏ `password` ⇒ lộ twoFactorSecret (hạt TOTP) và
 * trustedDevices (deviceId bỏ qua 2FA) cho ai có quyền employees.view. Lý do đầy đủ: lib/nhanVienAnToan.ts. */

/* Phòng ban ⇒ vai trò. Gồm cả từ CŨ (sales, delivery, warehouse — app Android ≤ 1.0.58 và dữ liệu cũ) để người
 * mang vai trò cũ không "biến mất" khỏi mọi tab phòng ban (01/12/2026). */
const DEPARTMENT_ROLES: Record<string, string[]> = {
    office: ['admin', 'manager', 'accountant'],
    sales: ['staff', 'cashier', 'sales', 'warehouse'],
    delivery: ['driver', 'shipper', 'delivery'],
    warranty: ['warranty', 'repairs'],
}

/** Vai trò toàn quyền — chỉ người toàn quyền mới tạo / sửa / khoá / xoá được người toàn quyền. */
const TOAN_QUYEN = ['admin', 'owner', 'superadmin']
const laToanQuyen = (role: unknown) => TOAN_QUYEN.includes(String(role || '').toLowerCase())

/* ─── TÊN ĐĂNG NHẬP (04/09/2026) ──────────────────────────────────────────────
 * Chủ shop: "thêm nhân viên có tên đăng nhập để họ đăng nhập cho nhanh".
 * Nhân viên gõ "hung" thay vì "nv.001@kengitech.vn" — nhất là trên điện thoại ở
 * trang quay video đóng hàng.
 *
 * Bốn luật, mỗi luật chặn một kiểu hỏng thật:
 *   · CẤM '@' — đường đăng nhập tách email/username bằng dấu này. Username có '@'
 *     là hai người khác nhau cùng đăng nhập được bằng một chuỗi.
 *   · Chỉ chữ thường/số/._- và TỰ hạ chữ thường — điện thoại tự viết hoa chữ đầu,
 *     người ta gõ "Hung" rồi tưởng sai mật khẩu.
 *   · Tối thiểu 3 ký tự — "an", "b" quá dễ đụng nhau và dễ gõ nhầm.
 *   · Bỏ trống ⇒ NULL, KHÔNG phải chuỗi rỗng. Postgres coi nhiều NULL là khác
 *     nhau nhưng nhiều '' là TRÙNG, nên để '' thì người thứ hai không lưu được.
 * ─────────────────────────────────────────────────────────────────────────── */
function chuanTenDangNhap(v: any): { ok: true; giaTri: string | null } | { ok: false; loi: string } {
    if (v === undefined) return { ok: true, giaTri: null }
    const t = String(v ?? '').trim().toLowerCase()
    if (!t) return { ok: true, giaTri: null }
    if (t.includes('@')) return { ok: false, loi: 'Tên đăng nhập không được chứa ký tự @ (đó là dạng email)' }
    if (t.length < 3) return { ok: false, loi: 'Tên đăng nhập phải từ 3 ký tự trở lên' }
    if (t.length > 32) return { ok: false, loi: 'Tên đăng nhập tối đa 32 ký tự' }
    if (!/^[a-z0-9._-]+$/.test(t)) {
        return { ok: false, loi: 'Tên đăng nhập chỉ gồm chữ thường không dấu, số và . _ -' }
    }
    return { ok: true, giaTri: t }
}

// GET /api/employees/stats
router.get('/stats', authMiddleware, requirePermission('employees.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const all = await prisma.user.findMany({ select: { role: true, employeeStatus: true } })
        const byRole: Record<string, number> = {}
        let active = 0, inactive = 0
        for (const u of all) {
            byRole[u.role] = (byRole[u.role] || 0) + 1
            if (u.employeeStatus === 'active') active++; else inactive++
        }
        res.json({ success: true, data: { total: all.length, active, inactive, byRole } })
    } catch { res.status(500).json({ success: false, error: 'Internal server error' }) }
})

// GET /api/employees
router.get('/', authMiddleware, requirePermission('employees.view'), async (req: AuthRequest, res: Response) => {
    try {
        /* Bỏ đệm 300 giây (01/12/2026): (1) khoá đệm KHÔNG có chi nhánh ⇒ người chi nhánh A có thể nhận danh sách
         * đệm của chi nhánh B; (2) sửa / khoá / xoá nhân viên không xoá đệm ⇒ danh sách cũ tới 5 phút; (3) đệm trong
         * bộ nhớ từng bản Cloud Run — xoá cũng chỉ xoá một bản. Bảng User nhỏ ⇒ đọc thẳng. */
        const prisma = req.storePrisma!
        const { search, role, status, department } = req.query
        const where: any = { ...getBranchFilter(req as any) }
        const vaiTroPhong = department ? DEPARTMENT_ROLES[String(department)] : undefined
        if (vaiTroPhong && role && role !== 'all') {
            // Chọn cả phòng lẫn vai trò ⇒ GIAO (trước đây vai trò bị bỏ qua khi có phòng)
            where.role = vaiTroPhong.includes(String(role)) ? String(role) : { in: [] }
        } else if (vaiTroPhong) {
            where.role = { in: vaiTroPhong }
        } else if (role && role !== 'all') {
            where.role = String(role)
        }
        if (status && status !== 'all') where.employeeStatus = status
        if (search) {
            const q = String(search)
            where.OR = [
                { name: { contains: q, mode: 'insensitive' } },
                { code: { contains: q, mode: 'insensitive' } },
                { phone: { contains: q, mode: 'insensitive' } },
                { email: { contains: q, mode: 'insensitive' } },
            ]
        }
        const users = await prisma.user.findMany({ where, orderBy: { createdAt: 'desc' }, select: CHON_NHAN_VIEN_AN_TOAN })
        res.json({ success: true, data: users })
    } catch (err) {
        console.error('Get employees error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// GET /api/employees/:id
router.get('/:id', authMiddleware, requirePermission('employees.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const user = await prisma.user.findFirst({ where: { id: String(req.params.id) }, select: CHON_NHAN_VIEN_AN_TOAN })
        if (!user) return res.status(404).json({ success: false, error: 'Not found' })
        if (!canAccessBranch(req, user.branchId)) return res.status(404).json({ success: false, error: 'Not found' })
        res.json({ success: true, data: user })
    } catch (err) {
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// POST /api/employees
router.post('/', authMiddleware, requirePermission('employees.create'), validate(CreateEmployeeSchema), async (req: AuthRequest, res: Response) => {
    try {
        if (chanKhoa(req, res, 'tạo được tài khoản nhân viên')) return
        const prisma = req.storePrisma!
        const { name, phone, email, role, salary, notes, branchId: assignBranchId, password: customPassword, username } = req.body
        if (!name?.trim()) return res.status(400).json({ success: false, error: 'Name required' })
        if (!phone?.trim()) return res.status(400).json({ success: false, error: 'Phone required' })
        /* Quản lý TỰ TẠO được tài khoản admin (01/12/2026 — PUT đã chặn gán admin, POST thì chưa) ⇒ leo quyền. */
        if (laToanQuyen(role) && !laToanQuyen(req.user?.role)) {
            return res.status(403).json({ success: false, error: 'Chỉ admin mới tạo được tài khoản admin' })
        }

        // Use provided branchId or fallback to creator's branch
        const effectiveBranchId = assignBranchId || getBranchId(req)

        const code = await nextCode(prisma, 'employeeCodeSeq', 'NV', 3, '-', 'User', 'code')
        const emailVal = email?.trim() || `${code.toLowerCase().replace('-', '.')}@kengitech.vn`

        const existing = await prisma.user.findFirst({ where: { email: emailVal } })
        if (existing) return res.status(400).json({ success: false, error: 'Email đã tồn tại' })

        const tdn = chuanTenDangNhap(username)
        if (!tdn.ok) return res.status(400).json({ success: false, error: tdn.loi })
        if (tdn.giaTri) {
            const trung = await prisma.user.findFirst({ where: { username: tdn.giaTri } as any })
            if (trung) return res.status(400).json({ success: false, error: `Tên đăng nhập "${tdn.giaTri}" đã có người dùng` })
        }

        /* KHÔNG còn mật khẩu mặc định '123456' (10/12/2026, soát vận hành A1): cùng email tự sinh theo mã nhân viên
         * là ai đoán được mã cũng đăng nhập được; /login nay chặn hẳn 123456. Nhập mật khẩu ⇒ phải đạt luật (≥ 8 ký tự, chữ hoa + số); bỏ trống ⇒ máy chủ sinh mật khẩu
         * tạm ngẫu nhiên và trả về MỘT lần (matKhauTam) để người tạo đưa cho nhân viên. */
        const coNhapMatKhau = typeof customPassword === 'string' && customPassword.length > 0
        if (coNhapMatKhau) {
            const loiMatKhau = lyDoMatKhauYeu(customPassword)
            if (loiMatKhau) return res.status(400).json({ success: false, error: loiMatKhau })
        }
        const matKhau = coNhapMatKhau ? customPassword : sinhMatKhauTam()
        const hashedPassword = await bcrypt.hash(matKhau, 10)

        const user = await prisma.user.create({
            data: {
                name: name.trim(), email: emailVal, password: hashedPassword,
                role: role || 'cashier', phone: phone?.trim(), code,
                ...(tdn.giaTri ? { username: tdn.giaTri } : {}),
                salary: salary ? Number(salary) : null,
                hireDate: new Date(), employeeStatus: 'active',
                notes: notes?.trim() || null, branchId: effectiveBranchId || null,
            },
            select: CHON_NHAN_VIEN_AN_TOAN,
        })
        res.status(201).json({ success: true, data: coNhapMatKhau ? user : { ...user, matKhauTam: matKhau } })
    } catch (err) {
        console.error('Create employee error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// PUT /api/employees/:id
router.put('/:id', authMiddleware, requirePermission('employees.edit'), validate(UpdateEmployeeSchema), async (req: AuthRequest, res: Response) => {
    try {
        // Email / tên đăng nhập = ô đăng nhập; vai trò = quyền; trạng thái nghỉ việc = khoá cửa ⇒ khoá API không đụng được
        const nhay = truongCoMat(req.body, ['email', 'username', 'role', 'employeeStatus'])
        if (nhay.length && chanKhoa(req, res, `đổi được ${nhay.join(', ')} của nhân viên`)) return
        const prisma = req.storePrisma!
        const { name, phone, email, role, salary, notes, employeeStatus, branchId: newBranchId, username } = req.body
        const empId = String(req.params.id)

        const target = await prisma.user.findFirst({ where: { id: empId } })
        if (!target) return res.status(404).json({ success: false, error: 'Not found' })

        const currentUser = (req as any).user
        if (laToanQuyen(target.role) && !laToanQuyen(currentUser.role)) {
            return res.status(403).json({ success: false, error: 'Không thể sửa tài khoản admin' })
        }
        if (laToanQuyen(role) && !laToanQuyen(currentUser.role)) {
            return res.status(403).json({ success: false, error: 'Chỉ admin mới được gán quyền admin' })
        }

        const data: any = {}
        if (typeof name === 'string' && name.trim()) data.name = name.trim()
        if (typeof phone === 'string') data.phone = phone.trim() || null
        /* Email là tên đăng nhập, không xoá trắng được: app Android gửi `email: null` khi ô trống ⇒ trước đây
         * Prisma ném ⇒ 500. null / '' = giữ nguyên. Email đã có người dùng ⇒ 400 (trước đây 500 P2002). */
        if (typeof email === 'string' && email.trim() && email.trim() !== target.email) {
            const emailMoi = email.trim()
            const trungEmail = await prisma.user.findFirst({ where: { email: emailMoi, NOT: { id: empId } }, select: { id: true } })
            if (trungEmail) return res.status(400).json({ success: false, error: `Email "${emailMoi}" đã có người dùng` })
            data.email = emailMoi
        }
        if (username !== undefined) {
            const t = chuanTenDangNhap(username)
            if (!t.ok) return res.status(400).json({ success: false, error: t.loi })
            if (t.giaTri) {
                const trung = await prisma.user.findFirst({
                    where: { username: t.giaTri, NOT: { id: empId } } as any,
                })
                if (trung) return res.status(400).json({ success: false, error: `Tên đăng nhập "${t.giaTri}" đã có người dùng` })
            }
            // Xoá trắng ô ⇒ NULL, để nhân viên khác dùng lại được tên đó
            data.username = t.giaTri
        }
        if (role !== undefined && role !== null) data.role = role
        // Ô lương để trống ⇒ "chưa có lương" (null), không phải 0đ
        if (salary !== undefined) data.salary = salary === null || (salary as any) === '' ? null : Number(salary)
        if (notes !== undefined) data.notes = typeof notes === 'string' && notes.trim() ? notes.trim() : null
        if (employeeStatus !== undefined && employeeStatus !== null) {
            if (empId === currentUser.userId && employeeStatus !== 'active') {
                return res.status(400).json({ success: false, error: 'Không tự cho mình nghỉ việc được' })
            }
            data.employeeStatus = employeeStatus
        }
        /* Chi nhánh: app Android gửi `branchId: null` MẶC ĐỊNH (màn sửa không có ô chi nhánh) ⇒ trước đây mỗi lần
         * lưu nhân viên từ app là gỡ họ khỏi chi nhánh. Chỉ nhận CHUỖI: '' = gỡ, mã = gán; null = giữ nguyên. */
        if (typeof newBranchId === 'string') data.branchId = newBranchId.trim() || null

        const user = await prisma.user.update({ where: { id: empId }, data, select: CHON_NHAN_VIEN_AN_TOAN })
        if (data.employeeStatus !== undefined && data.employeeStatus !== 'active') await deleteRefreshTokensForUser(user.id)
        res.json({ success: true, data: user })
    } catch (err) {
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// PUT /api/employees/:id/reset-password
router.put('/:id/reset-password', authMiddleware, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        // Tuyến này TRẢ mật khẩu mới về cho người gọi ⇒ khoá API gọi được là chiếm thẳng tài khoản (kể cả chính chủ)
        if (chanKhoa(req, res, 'đặt lại được mật khẩu')) return
        const prisma = req.storePrisma!
        const { password } = req.body
        const empId = String(req.params.id)

        const target = await prisma.user.findFirst({ where: { id: empId } })
        if (!target) return res.status(404).json({ success: false, error: 'Not found' })

        /* 10/12/2026 (soát vận hành A1): trước chỉ chặn đúng chuỗi 'admin' (owner/superadmin lọt), và một quản lý đặt lại
         * được mật khẩu của QUẢN LÝ KHÁC — tuyến này trả mật khẩu mới cho người gọi ⇒ quản lý ít quyền chiếm được tài
         * khoản quản lý nhiều quyền hơn. Nay: tài khoản toàn quyền và quản lý chỉ người toàn quyền đặt lại được. */
        const nguoiGoi = (req as any).user
        if (!laToanQuyen(nguoiGoi?.role) && (laToanQuyen(target.role) || target.role === 'manager')) {
            return res.status(403).json({ success: false, error: 'Chỉ chủ cửa hàng (admin) mới đặt lại được mật khẩu của admin / quản lý' })
        }

        const coNhap = typeof password === 'string' && password.length > 0
        if (coNhap) {
            const loiMatKhau = lyDoMatKhauYeu(password)
            if (loiMatKhau) return res.status(400).json({ success: false, error: loiMatKhau })
        }
        const newPassword = coNhap ? password : sinhMatKhauTam()
        const hashed = await bcrypt.hash(newPassword, 10)
        await prisma.user.update({ where: { id: empId }, data: { password: hashed } })
        // Mật khẩu cũ có thể đã lộ (vd. 123456) ⇒ đá mọi phiên đang mở của người đó, đăng nhập lại bằng mật khẩu mới
        await deleteRefreshTokensForUser(empId)

        res.json({ success: true, data: { password: newPassword, message: `Mật khẩu mới: ${newPassword}` } })
    } catch (err) {
        console.error('Reset password error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// PUT /api/employees/:id/toggle-status
router.put('/:id/toggle-status', authMiddleware, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        if (chanKhoa(req, res, 'khoá / mở được tài khoản')) return
        const prisma = req.storePrisma!
        const user = await prisma.user.findFirst({ where: { id: String(req.params.id) } })
        if (!user) return res.status(404).json({ success: false, error: 'Not found' })
        // Quản lý khoá được admin; ai cũng tự khoá được chính mình (rồi văng khỏi hệ thống) — chặn cả hai.
        if (laToanQuyen(user.role) && !laToanQuyen(req.user?.role)) {
            return res.status(403).json({ success: false, error: 'Không thể đổi trạng thái tài khoản admin' })
        }
        if (user.id === req.user?.userId && user.employeeStatus === 'active') {
            return res.status(400).json({ success: false, error: 'Không tự cho mình nghỉ việc được' })
        }
        const updated = await prisma.user.update({
            where: { id: String(req.params.id) },
            data: { employeeStatus: user.employeeStatus === 'active' ? 'inactive' : 'active' },
            select: CHON_NHAN_VIEN_AN_TOAN,
        })
        /* Cho nghỉ việc ⇒ hết phiên ngay (10/12/2026). Trước đây «Nghỉ việc» chỉ đổi cột trạng thái: /login và /refresh
         * không soát cột này nên người đã nghỉ vẫn đăng nhập và làm mới phiên 90 ngày. */
        if (updated.employeeStatus !== 'active') await deleteRefreshTokensForUser(updated.id)
        res.json({ success: true, data: updated })
    } catch (err) {
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// DELETE /api/employees/:id
router.delete('/:id', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
    try {
        if (chanKhoa(req, res, 'xoá được tài khoản')) return
        const prisma = req.storePrisma!
        const target = await prisma.user.findFirst({ where: { id: String(req.params.id) } })
        if (!target) return res.status(404).json({ success: false, error: 'Not found' })
        if (target.id === req.user?.userId) {
            return res.status(400).json({ success: false, error: 'Không tự xoá tài khoản của mình được' })
        }
        if (laToanQuyen(target.role)) {
            const soAdmin = await prisma.user.count({ where: { role: { in: TOAN_QUYEN } } })
            if (soAdmin <= 1) return res.status(400).json({ success: false, error: 'Đây là tài khoản admin cuối cùng — không xoá được' })
        }

        const txCount = await prisma.transaction.count({ where: { createdBy: String(req.params.id) } })
        if (txCount > 0) {
            return res.status(400).json({ success: false, error: `Nhân viên đã lập ${txCount} phiếu — không xoá được. Hãy cho nghỉ việc (khoá) thay vì xoá.` })
        }
        await prisma.user.delete({ where: { id: String(req.params.id) } })
        await deleteRefreshTokensForUser(String(req.params.id))
        res.json({ success: true })
    } catch (err: any) {
        /* Còn dữ liệu khác trỏ tới người này (khoá API, check-in GPS, phiếu nhập, đơn đặt…) ⇒ khoá ngoại chặn (P2003).
         * Trước đây trả 500 trơn — người dùng không biết phải làm gì. */
        if (err?.code === 'P2003') {
            return res.status(400).json({ success: false, error: 'Nhân viên còn dữ liệu liên quan (phiếu nhập, đơn đặt, khoá API, check-in…) — không xoá được. Hãy cho nghỉ việc (khoá) thay vì xoá.' })
        }
        console.error('Delete employee error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

/* Trình sửa quyền (Cài đặt › Phân quyền) — chỉ người TOÀN QUYỀN (admin/owner/superadmin, cùng bộ với '*' trong
 * ROLE_PERMISSIONS). Trước 03/12/2026 chỉ đúng chuỗi 'admin' qua được, chủ cửa hàng mang vai trò 'owner' bị 403. */
const NGUOI_PHAN_QUYEN = requireRole('admin', 'owner', 'superadmin')

/** Đọc cột permissions y như permissionMiddleware: hỏng / không phải mảng ⇒ [] ⇒ máy chủ dùng mặc định vai trò. */
function docQuyen(raw: string | null | undefined): string[] {
    try {
        const p = JSON.parse(raw || '[]')
        return Array.isArray(p) ? p.filter((x: unknown): x is string => typeof x === 'string') : []
    } catch { return [] }
}

// ─── GET /api/employees/:id/permissions ───────────────────────────────────────
router.get('/:id/permissions', authMiddleware, NGUOI_PHAN_QUYEN, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const user = await prisma.user.findFirst({
            where: { id: String(req.params.id) },
            select: { id: true, name: true, role: true, permissions: true },
        })
        if (!user) return res.status(404).json({ success: false, error: 'Nhân viên không tồn tại' })
        /* JSON.parse thẳng từng làm hàng hỏng ra 500 ⇒ không mở được trình sửa để sửa chính hàng đó.
         * macDinhVaiTro: danh sách rỗng NGHĨA LÀ «theo mặc định vai trò» (effectivePermissions) — trình sửa cần đúng bảng
         * máy chủ đang áp, không phải bản chép tay ở trình duyệt (bản chép cũ lệch: tick theo NHÃN vai trò, staff/warranty
         * rơi về «tất cả quyền»). warehouse/accountant không có mặc định ⇒ [] = không quyền gì. */
        res.json({
            success: true,
            data: { ...user, permissions: docQuyen(user.permissions), macDinhVaiTro: ROLE_PERMISSIONS[String(user.role || '').toLowerCase()] ?? [] },
        })
    } catch (err: any) {
        console.error('Get permissions error:', err)
        res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
    }
})

// ─── PUT /api/employees/:id/permissions ───────────────────────────────────────
router.put('/:id/permissions', authMiddleware, NGUOI_PHAN_QUYEN, async (req: AuthRequest, res: Response) => {
    try {
        if (chanKhoa(req, res, 'phân quyền được cho tài khoản')) return
        const prisma = req.storePrisma!
        const raw = req.body?.permissions
        if (!Array.isArray(raw)) {
            return res.status(400).json({ success: false, error: 'permissions phải là một mảng' })
        }
        /* Trước 03/12/2026 lưu NGUYÊN mảng gửi lên (số, đối tượng, chuỗi dài bao nhiêu cũng được). Giờ: chỉ chuỗi dạng khoá
         * quyền (chữ, số, _ . - *), gọt khoảng trắng, bỏ trùng, tối đa 500 khoá × 80 ký tự. [] = về mặc định vai trò. */
        if (raw.length > 500) return res.status(400).json({ success: false, error: 'Tối đa 500 quyền' })
        const permissions: string[] = []
        for (const x of raw) {
            const k = typeof x === 'string' ? x.trim() : ''
            if (!/^[\w.*-]{1,80}$/.test(k)) {
                return res.status(400).json({ success: false, error: `Khoá quyền không hợp lệ: ${String(x).slice(0, 40)}` })
            }
            if (!permissions.includes(k)) permissions.push(k)
        }
        const user = await prisma.user.findFirst({ where: { id: String(req.params.id) } })
        if (!user) return res.status(404).json({ success: false, error: 'Nhân viên không tồn tại' })

        await prisma.user.update({
            where: { id: String(req.params.id) },
            data: { permissions: JSON.stringify(permissions) },
        })
        res.json({ success: true, data: { permissions } })
    } catch (err: any) {
        console.error('Update permissions error:', err)
        res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
    }
})

export default router
