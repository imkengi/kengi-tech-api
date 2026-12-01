import { Router, Response } from 'express'
import { authMiddleware, AuthRequest, getBranchId } from '../middleware/auth'
import { requirePermission, coQuyen } from '../middleware/permissionMiddleware'
import {
    docThanLichCa, laLoiLichCa, docNgayLich, mocLuuNgay, khoangNgayVN, khoangNhieuNgayVN,
    khuonLichCa, keHoachChepTuan, congNgay, ngayVN,
} from '../lib/lichCa'

const router = Router()

/* LỊCH CA (sửa 01/12/2026) — đọc thân + quy ngày ở lib/lichCa.ts (lý do sự cố "web và Android không lưu được
 * ca nào" ghi ở đó).
 * Quyền: xem cần schedule.view — riêng lịch CỦA CHÍNH MÌNH (?userId=<mình>) thì ai đăng nhập cũng xem được;
 * tạo / chép tuần cần schedule.create; sửa schedule.edit; xoá schedule.delete. Trước 01/12 cả năm route chỉ cần
 * đăng nhập — thu ngân sửa, xoá được lịch cả tiệm.
 * Bỏ đệm 300 giây: đệm nằm trong bộ nhớ TỪNG bản Cloud Run (prod không có Redis), xoá đệm chỉ xoá một bản ⇒ bản
 * khác vẫn trả lịch cũ tới 5 phút sau khi đổi ca. Bảng nhỏ, có chỉ mục — đọc thẳng. */

const CHON_NV = { id: true, name: true, username: true, email: true } as const
const tenHien = (u: { name?: string | null; username?: string | null; email?: string | null }) =>
    (u.name || '').trim() || (u.username || '').trim() || (u.email || '').trim()

type TimNv = { id: string; name: string } | { loi: string; ma: number }

/** Nhân viên của một dòng lịch: có id ⇒ đúng người đó; chỉ có tên (app Android cũ gõ tay) ⇒ khớp đúng MỘT người. */
async function timNhanVien(prisma: any, userId?: string, userName?: string): Promise<TimNv> {
    if (userId) {
        const u = await prisma.user.findUnique({ where: { id: userId }, select: CHON_NV })
        if (!u) return { loi: 'Không tìm thấy nhân viên này — tải lại danh sách nhân viên', ma: 404 }
        return { id: u.id, name: tenHien(u) }
    }
    const ds = await prisma.user.findMany({
        where: { name: { equals: String(userName || ''), mode: 'insensitive' } }, select: CHON_NV, take: 2,
    })
    if (ds.length === 1) return { id: ds[0].id, name: tenHien(ds[0]) }
    if (ds.length === 0) return { loi: `Không có nhân viên tên «${userName}» — gõ đúng tên như trong danh sách Nhân viên`, ma: 400 }
    return { loi: `Có nhiều nhân viên cùng tên «${userName}» — xếp lịch trên web để chọn đúng người`, ma: 400 }
}

// GET /api/schedule/stats
router.get('/stats', authMiddleware, requirePermission('schedule.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const all = await prisma.schedule.findMany({ select: { shift: true, status: true, date: true } })
        const byShift: Record<string, number> = {}
        const byStatus: Record<string, number> = {}
        const homNay = ngayVN(new Date())
        let todayCount = 0
        for (const s of all) {
            byShift[s.shift] = (byShift[s.shift] || 0) + 1
            byStatus[s.status || 'scheduled'] = (byStatus[s.status || 'scheduled'] || 0) + 1
            if (ngayVN(s.date) === homNay) todayCount++
        }
        res.json({ success: true, data: { total: all.length, todayCount, byShift, byStatus } })
    } catch (err) {
        console.error('Schedule stats error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// GET /api/schedule?date=YYYY-MM-DD | ?from=YYYY-MM-DD&to=YYYY-MM-DD | ?userId=&shift=
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { userId, date, shift, from, to } = req.query as Record<string, string | undefined>
        const chinhMinh = typeof userId === 'string' && !!userId && userId === req.user?.userId
        if (!chinhMinh && !(await coQuyen(req, 'schedule.view'))) {
            return res.status(403).json({ success: false, error: 'Không có quyền xem lịch ca' })
        }
        const where: any = {}
        if (userId) where.userId = String(userId)
        if (shift && shift !== 'all') {
            // Chip «Cả ngày» của app Android ≤ 1.0.58 lọc 'fullday' — ca đó lưu là 'full'
            const ca = String(shift).trim().toLowerCase()
            where.shift = ca === 'fullday' ? 'full' : ca
        }
        if (date) {
            const n = docNgayLich(String(date))
            if (!n) return res.status(400).json({ success: false, error: 'date phải dạng YYYY-MM-DD' })
            where.date = khoangNgayVN(n)
        } else if (from || to) {
            const tu = from ? docNgayLich(String(from)) : null
            const den = to ? docNgayLich(String(to)) : null
            if ((from && !tu) || (to && !den)) return res.status(400).json({ success: false, error: 'from/to phải dạng YYYY-MM-DD' })
            where.date = tu && den ? khoangNhieuNgayVN(tu, den) : tu ? { gte: khoangNgayVN(tu).gte } : { lt: khoangNgayVN(den!).lt }
        }
        const data = await prisma.schedule.findMany({ where, orderBy: [{ date: 'desc' }, { createdAt: 'asc' }] })
        res.json({ success: true, data: data.map(khuonLichCa) })
    } catch (err) {
        console.error('List schedule error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// POST /api/schedule — xếp ca. Một người một ngày MỘT dòng: người đó đã có lịch ngày ấy ⇒ đổi ca dòng đó (200).
router.post('/', authMiddleware, requirePermission('schedule.create', 'schedule.edit'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const than = docThanLichCa(req.body, true)
        if (laLoiLichCa(than)) return res.status(400).json({ success: false, error: than.loi })
        const nv = await timNhanVien(prisma, than.userId, than.userName)
        if ('loi' in nv) return res.status(nv.ma).json({ success: false, error: nv.loi })
        const ngay = than.ngay!
        const daCo = await prisma.schedule.findFirst({
            where: { userId: nv.id, date: khoangNgayVN(ngay) }, orderBy: { createdAt: 'asc' },
        })
        if (daCo) {
            const data = await prisma.schedule.update({
                where: { id: daCo.id },
                data: {
                    shift: than.shift!, userName: nv.name,
                    ...(than.notes !== undefined && { notes: than.notes }),
                    ...(than.status && { status: than.status }),
                },
            })
            return res.json({ success: true, data: khuonLichCa(data), daCo: true })
        }
        const data = await prisma.schedule.create({
            data: {
                userId: nv.id, userName: nv.name, date: mocLuuNgay(ngay), shift: than.shift!,
                notes: than.notes ?? null, status: than.status || 'scheduled', branchId: getBranchId(req) || null,
            },
        })
        res.status(201).json({ success: true, data: khuonLichCa(data) })
    } catch (err) {
        console.error('Create schedule error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// POST /api/schedule/copy-week { from: 'YYYY-MM-DD', to: 'YYYY-MM-DD' } — ngày ĐẦU tuần nguồn và tuần đích.
// Chép từng dòng sang cùng thứ ở tuần đích; người đã có lịch ngày đó GIỮ NGUYÊN; người đã nghỉ việc bỏ qua.
router.post('/copy-week', authMiddleware, requirePermission('schedule.create', 'schedule.edit'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const tu = docNgayLich(req.body?.from)
        const den = docNgayLich(req.body?.to)
        if (!tu || !den) return res.status(400).json({ success: false, error: 'Cần from và to dạng YYYY-MM-DD (ngày đầu tuần nguồn và tuần đích)' })
        if (tu === den) return res.status(400).json({ success: false, error: 'Tuần nguồn và tuần đích trùng nhau' })
        const nguonTho = await prisma.schedule.findMany({ where: { date: khoangNhieuNgayVN(tu, congNgay(tu, 6)) }, orderBy: { createdAt: 'asc' } })
        if (!nguonTho.length) return res.status(400).json({ success: false, error: 'Tuần nguồn chưa có lịch nào để chép' })
        const conLam = new Set(
            (await prisma.user.findMany({ where: { employeeStatus: 'active' }, select: { id: true } })).map(u => u.id),
        )
        const nguon = nguonTho.filter(r => !r.userId || conLam.has(r.userId))
        const daCo = await prisma.schedule.findMany({
            where: { date: khoangNhieuNgayVN(den, congNgay(den, 6)) }, select: { userId: true, date: true },
        })
        const kh = keHoachChepTuan(nguon, daCo, tu, den)
        const branchId = getBranchId(req) || null
        if (kh.tao.length) {
            await prisma.schedule.createMany({
                data: kh.tao.map(t => ({
                    userId: t.userId, userName: t.userName, date: mocLuuNgay(t.ngay), shift: t.shift,
                    notes: t.notes, status: 'scheduled', branchId,
                })),
            })
        }
        res.json({
            success: true,
            data: {
                copied: kh.tao.length, skippedExisting: kh.boQuaDaCo,
                skippedNoEmployee: kh.boQuaKhongNguoi, skippedInactive: nguonTho.length - nguon.length,
            },
        })
    } catch (err) {
        console.error('Copy schedule week error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// PUT /api/schedule/:id — đổi ca / ngày / ghi chú / trạng thái / người.
router.put('/:id', authMiddleware, requirePermission('schedule.edit'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const than = docThanLichCa(req.body, false)
        if (laLoiLichCa(than)) return res.status(400).json({ success: false, error: than.loi })
        const id = String(req.params.id)
        const cu = await prisma.schedule.findUnique({ where: { id } })
        if (!cu) return res.status(404).json({ success: false, error: 'Không tìm thấy dòng lịch' })

        const data: any = {}
        let nguoi = { id: cu.userId, name: cu.userName }
        /* Đổi người chỉ khi gửi người KHÁC: app Android gửi lại nguyên tên (kể cả dòng cũ gõ tay không khớp ai)
         * mỗi lần sửa ca — tên không đổi thì không tra lại, kẻo dòng cũ không sửa nổi ca. */
        const doiTheoId = !!than.userId && than.userId !== cu.userId
        const doiTheoTen = !than.userId && !!than.userName && than.userName.toLowerCase() !== (cu.userName || '').toLowerCase()
        if (doiTheoId || doiTheoTen) {
            const nv = await timNhanVien(prisma, doiTheoId ? than.userId : undefined, than.userName)
            if ('loi' in nv) return res.status(nv.ma).json({ success: false, error: nv.loi })
            nguoi = nv
            data.userId = nv.id
            data.userName = nv.name
        }
        const ngayMoi = than.ngay || ngayVN(cu.date)
        if (than.ngay) data.date = mocLuuNgay(than.ngay)
        if ((than.ngay || data.userId) && nguoi.id) {
            const trung = await prisma.schedule.findFirst({ where: { userId: nguoi.id, date: khoangNgayVN(ngayMoi), NOT: { id } } })
            if (trung) return res.status(409).json({ success: false, error: `${nguoi.name} đã có lịch ngày ${ngayMoi} — sửa dòng đó thay vì tạo trùng` })
        }
        if (than.shift) data.shift = than.shift
        if (than.status) data.status = than.status
        if (than.notes !== undefined) data.notes = than.notes
        const ghi = Object.keys(data).length ? await prisma.schedule.update({ where: { id }, data }) : cu
        res.json({ success: true, data: khuonLichCa(ghi) })
    } catch (err) {
        console.error('Update schedule error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// DELETE /api/schedule/:id
router.delete('/:id', authMiddleware, requirePermission('schedule.delete'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const kq = await prisma.schedule.deleteMany({ where: { id: String(req.params.id) } })
        if (!kq.count) return res.status(404).json({ success: false, error: 'Không tìm thấy dòng lịch' })
        res.json({ success: true })
    } catch (err) {
        console.error('Delete schedule error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

export default router
