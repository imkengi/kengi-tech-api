import { Router, Response } from 'express'
import { authMiddleware, getBranchId, AuthRequest } from '../middleware/auth'
import { requirePermission, coQuyen } from '../middleware/permissionMiddleware'
import { docGioCa, docGioRa, laLoiGio, gopChamCong, lapDongCong, TRANG_THAI_CHAM_CONG } from '../lib/chamCong'
import { docNgayLich, khoangNgayVN, khoangNhieuNgayVN, ngayVN } from '../lib/lichCa'

const router = Router()

/* CHẤM CÔNG (sửa 01/12/2026 — soát phần Nhân sự)
 *  - QUYỀN. Xem danh sách cần attendance.view; chấm hộ / ghi giờ ra hộ người khác cần attendance.checkin /
 *    attendance.checkout / attendance.edit; đổi trạng thái cần attendance.edit|approve|reject; xoá cần
 *    attendance.edit. TỰ PHỤC VỤ giữ nguyên: ai đăng nhập cũng chấm công, xem công, đóng công đang mở CỦA CHÍNH
 *    MÌNH — "Chốt ca" POS (features/pos/caLamViec.ts) của thu ngân đi đường này mà thu ngân không có quyền
 *    attendance.*. Trước 01/12 cả năm route chỉ cần đăng nhập: thu ngân sửa, xoá được bảng công cả tiệm.
 *  - MỘT NGƯỜI MỘT NGÀY MỘT DÒNG: POST gặp dòng sẵn có cùng ngày VN thì gộp (lib/chamCong.ts gopChamCong).
 *  - BỎ ĐỆM 300 giây: đệm nằm trong bộ nhớ từng bản Cloud Run (prod không có Redis); đóng gói ghi công thẳng
 *    CSDL không xoá đệm ⇒ trang Chấm công trễ tới 5 phút (POS phải chèn tham số `t` để né).
 *  - TÊN HIỆN = tên trong danh sách Nhân viên: đóng gói từng ghi userName = EMAIL (token không mang tên — sửa ở
 *    packingLogs.ts). Dòng cũ thay tên lúc ĐỌC, không ghi đè dữ liệu cũ.
 *  - Ghi chú `null` (Android gửi mặc định khi check-out) = KHÔNG đổi; chuỗi rỗng = xoá ghi chú.
 */

const tenHien = (u: { name?: string | null; username?: string | null; email?: string | null }) =>
    (u.name || '').trim() || (u.username || '').trim() || (u.email || '').trim()

async function bangTen(prisma: any): Promise<Map<string, string>> {
    const ds: Array<{ id: string; name: string | null; username: string | null }> =
        await prisma.user.findMany({ select: { id: true, name: true, username: true } })
    const m = new Map<string, string>()
    for (const u of ds) {
        const t = tenHien(u)
        if (t) m.set(u.id, t)
    }
    return m
}

const docGhiChu = (v: unknown): string | null | undefined =>
    typeof v === 'string' ? (v.trim() ? v.trim().slice(0, 500) : null) : undefined

// GET /api/attendance/stats — hôm nay (ngày VN)
router.get('/stats', authMiddleware, requirePermission('attendance.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const todayRecords = await prisma.attendance.findMany({ where: { date: khoangNgayVN(ngayVN(new Date())) } })
        const present = todayRecords.filter((r: any) => r.status === 'present').length
        const late = todayRecords.filter((r: any) => r.status === 'late').length
        const absent = todayRecords.filter((r: any) => r.status === 'absent').length
        const leave = todayRecords.filter((r: any) => r.status === 'leave').length
        const checkIns = todayRecords.filter((r: any) => r.checkIn).map((r: any) => new Date(r.checkIn))
        const avgCheckIn = checkIns.length > 0 ? new Date(checkIns.reduce((s: number, d: Date) => s + d.getTime(), 0) / checkIns.length).toISOString() : null
        // Tỉ lệ đi làm tính trên người ĐANG LÀM — trước đây chia cho mọi tài khoản, kể cả người đã nghỉ việc.
        const totalEmployees = await prisma.user.count({ where: { employeeStatus: 'active' } })
        const rate = totalEmployees > 0 ? Math.round(((present + late) / totalEmployees) * 100) : 0
        res.json({ success: true, data: { today: todayRecords.length, present, late, absent, leave, rate, avgCheckIn, totalEmployees } })
    } catch (err) {
        console.error('Attendance stats error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// GET /api/attendance?date=YYYY-MM-DD | ?from=&to= | ?userId=&status=
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { userId, date, status, from, to } = req.query as Record<string, string | undefined>
        const chinhMinh = typeof userId === 'string' && !!userId && userId === req.user?.userId
        if (!chinhMinh && !(await coQuyen(req, 'attendance.view'))) {
            return res.status(403).json({ success: false, error: 'Không có quyền xem bảng chấm công' })
        }
        const where: any = {}
        if (userId) where.userId = String(userId)
        if (status && status !== 'all') where.status = String(status)
        if (date) {
            const n = docNgayLich(String(date))
            if (!n) return res.status(400).json({ success: false, error: 'date phải dạng YYYY-MM-DD' })
            where.date = khoangNgayVN(n)
        }
        /* Khoảng ngày — để vẽ được biểu đồ xu hướng bằng MỘT lượt gọi (trước đây màn hình vẽ xu hướng 7 ngày bằng
         * Math.random() cho những ngày không phải hôm nay). */
        if (from || to) {
            const tu = from ? docNgayLich(String(from)) : null
            const den = to ? docNgayLich(String(to)) : null
            if ((from && !tu) || (to && !den)) return res.status(400).json({ success: false, error: 'from/to phải dạng YYYY-MM-DD' })
            where.date = tu && den ? khoangNhieuNgayVN(tu, den) : tu ? { gte: khoangNgayVN(tu).gte } : { lt: khoangNgayVN(den!).lt }
        }
        const data = await prisma.attendance.findMany({ where, orderBy: { date: 'desc' } })
        const ten = await bangTen(prisma)
        res.json({ success: true, data: data.map((r: any) => ({ ...r, userName: ten.get(r.userId) || r.userName })) })
    } catch (err) {
        console.error('List attendance error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// POST /api/attendance — chấm công. Nhận checkIn/checkOut (Chốt ca POS gửi đầu ca + lúc chốt) — lib/chamCong.ts.
router.post('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const b = req.body || {}
        const userId = typeof b.userId === 'string' ? b.userId.trim() : ''
        if (!userId) return res.status(400).json({ success: false, error: 'Thiếu userId (nhân viên được chấm công)' })
        const chinhMinh = userId === req.user?.userId
        if (!chinhMinh && !(await coQuyen(req, 'attendance.checkin', 'attendance.edit'))) {
            return res.status(403).json({ success: false, error: 'Không có quyền chấm công hộ người khác' })
        }
        const gio = docGioCa(b)
        if (laLoiGio(gio)) return res.status(400).json({ success: false, error: gio.loi })
        let trangThai = 'present'
        if (b.status !== undefined && b.status !== null && b.status !== '') {
            if (!(TRANG_THAI_CHAM_CONG as readonly string[]).includes(String(b.status))) {
                return res.status(400).json({ success: false, error: `Trạng thái không hợp lệ: "${String(b.status).slice(0, 20)}" — dùng ${TRANG_THAI_CHAM_CONG.join(', ')}` })
            }
            trangThai = String(b.status)
        }
        const nv = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true, username: true, email: true, role: true } })
        if (!nv) return res.status(404).json({ success: false, error: 'Không tìm thấy nhân viên này' })
        const ten = tenHien(nv) || String(b.userName || '').trim() || 'Không rõ'
        const note = docGhiChu(b.note) ?? null
        const role = (typeof b.role === 'string' && b.role.trim()) || nv.role || null

        const timDong = () => prisma.attendance.findFirst({
            where: { userId, date: khoangNgayVN(ngayVN(gio.date)) }, orderBy: { createdAt: 'asc' },
        })
        let daCo = await timDong()
        if (!daCo) {
            const data = await lapDongCong(prisma, {
                branchId: getBranchId(req) || null, userId, userName: ten, role,
                date: gio.date, checkIn: gio.checkIn, checkOut: gio.checkOut, status: trangThai, note,
            })
            if (data) return res.status(201).json({ success: true, data })
            daCo = (await timDong())!
        }
        const doi = gopChamCong(daCo, { checkIn: gio.checkIn, checkOut: gio.checkOut, note, role })
        const data = Object.keys(doi).length ? await prisma.attendance.update({ where: { id: daCo.id }, data: doi }) : daCo
        res.json({ success: true, data: { ...data, userName: ten }, gop: true })
    } catch (err) {
        console.error('Create attendance error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// PUT /api/attendance/:id — giờ ra / trạng thái / ghi chú
router.put('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const id = String(req.params.id)
        const cu = await prisma.attendance.findUnique({ where: { id } })
        if (!cu) return res.status(404).json({ success: false, error: 'Không tìm thấy bản ghi chấm công' })
        const b = req.body || {}
        /* Tự phục vụ chỉ để ĐÓNG công đang mở của chính mình (POS gửi giờ ra cho dòng vừa tạo). Sửa dòng đã đóng —
         * kể cả của mình — là sửa bảng công ⇒ cần quyền, kẻo tự kéo dài giờ làm của hôm trước. */
        const tuDong = cu.userId === req.user?.userId && !cu.checkOut
        if (!tuDong && !(await coQuyen(req, 'attendance.checkout', 'attendance.edit'))) {
            return res.status(403).json({ success: false, error: 'Không có quyền sửa bảng chấm công' })
        }
        // giờ ra hỏng ⇒ 400 (trước đây new Date('rác') lọt xuống Prisma ⇒ 500 "Internal server error")
        const ra = docGioRa(b)
        if (laLoiGio(ra)) return res.status(400).json({ success: false, error: ra.loi })
        if (ra && cu.checkIn && ra.getTime() < cu.checkIn.getTime()) {
            return res.status(400).json({ success: false, error: 'Giờ ra trước giờ vào' })
        }
        const data: any = {}
        if (ra) data.checkOut = ra
        if (b.status !== undefined && b.status !== null && b.status !== '' && String(b.status) !== cu.status) {
            if (!(TRANG_THAI_CHAM_CONG as readonly string[]).includes(String(b.status))) {
                return res.status(400).json({ success: false, error: `Trạng thái không hợp lệ: "${String(b.status).slice(0, 20)}" — dùng ${TRANG_THAI_CHAM_CONG.join(', ')}` })
            }
            if (!(await coQuyen(req, 'attendance.edit', 'attendance.approve', 'attendance.reject'))) {
                return res.status(403).json({ success: false, error: 'Không có quyền đổi trạng thái chấm công' })
            }
            data.status = String(b.status)
        }
        const note = docGhiChu(b.note)
        if (note !== undefined) data.note = note
        const ghi = Object.keys(data).length ? await prisma.attendance.update({ where: { id }, data }) : cu
        res.json({ success: true, data: ghi })
    } catch (err) {
        console.error('Update attendance error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// DELETE /api/attendance/:id
router.delete('/:id', authMiddleware, requirePermission('attendance.edit'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const kq = await prisma.attendance.deleteMany({ where: { id: String(req.params.id) } })
        if (!kq.count) return res.status(404).json({ success: false, error: 'Không tìm thấy bản ghi chấm công' })
        res.json({ success: true })
    } catch (err) {
        console.error('Delete attendance error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

export default router
