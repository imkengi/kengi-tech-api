import { Router, Response } from 'express'
import { errorDetail } from '../lib/errorResponse'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { requirePermission, coQuyen } from '../middleware/permissionMiddleware'
import { ngayVN, khoangNgayVN, docNgayLich, congNgay } from '../lib/lichCa'

const router = Router()

/* GIÁM SÁT SALES (sửa 01/12/2026 — soát phần Nhân sự)
 *  - QUYỀN: vị trí GPS / lộ trình / thống kê của NGƯỜI KHÁC cần employees_sales.view; check-in, check-out và
 *    xem lịch sử CỦA CHÍNH MÌNH thì ai đăng nhập cũng được. Trước 01/12 mọi route chỉ cần đăng nhập — bất kỳ
 *    thu ngân nào cũng xem được vị trí GPS của cả đội.
 *  - MỘT PHIÊN MỞ MỘT LÚC: check-in khi đang có phiên mở (< 16 giờ) ⇒ 409; check-out khi không có phiên mở
 *    ⇒ 409. Trước đây check-in chồng làm thống kê ngày đếm giờ HAI LẦN (mỗi check-in ghép với cùng một
 *    check-out) còn bảng xếp hạng đếm MỘT lần ⇒ hai màn lệch nhau. Phiên mở quá 16 giờ coi như quên check-out
 *    (bỏ, không ghép) — ghép vào thì cộng cả đêm vào giờ làm.
 *  - Bỏ đệm 300 giây của danh sách (đệm trong bộ nhớ từng bản Cloud Run).
 */
const PHIEN_TOI_DA_MS = 16 * 3600_000

// Helper: safe user select
const userSelect = { id: true, name: true, code: true, avatar: true, role: true }

/** Lượt cuối của một người (mọi ngày) — phiên mở = lượt cuối là check-in chưa quá 16 giờ. */
async function phienMo(prisma: any, userId: string) {
    const cuoi = await prisma.salesCheckin.findFirst({ where: { userId }, orderBy: { createdAt: 'desc' } })
    if (!cuoi || cuoi.type !== 'checkin') return null
    if (Date.now() - new Date(cuoi.createdAt).getTime() >= PHIEN_TOI_DA_MS) return null
    return cuoi
}

// ─── GET /api/sales-tracking — List checkin/checkout records ─────────────────
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!

        const { userId, from, to, type } = req.query
        const chinhMinh = typeof userId === 'string' && !!userId && userId === req.user?.userId
        const xemHet = chinhMinh || await coQuyen(req, 'employees_sales.view')
        /* Không có quyền mà HỎI ĐÍCH DANH người khác ⇒ 403. Không nêu ai ⇒ chỉ trả lượt CỦA MÌNH (không 403):
         * app Android ≤ 1.0.58 gọi danh sách chung không kèm userId — 403 thì nhân viên bán hàng thấy dòng thời
         * gian trống và tưởng mình chưa check-in (01/12/2026). */
        if (!xemHet && userId) {
            return res.status(403).json({ success: false, error: 'Không có quyền xem vị trí của nhân viên khác' })
        }
        const where: any = {}
        if (userId) where.userId = String(userId)
        else if (!xemHet) where.userId = req.user?.userId || '__khong_ai__'
        if (type) where.type = String(type)
        if (from || to) {
            where.createdAt = {}
            if (from) where.createdAt.gte = new Date(String(from) + 'T00:00:00')
            if (to) where.createdAt.lte = new Date(String(to) + 'T23:59:59')
        }

        const records = await prisma.salesCheckin.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            include: {
                user: { select: userSelect },
                customer: { select: { id: true, name: true, code: true, phone: true, address: true } },
            },
        })
        res.json({ success: true, data: records })
    } catch (err: any) {
        console.error('Sales tracking list error:', err)
        res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
    }
})

// ─── GET /api/sales-tracking/active — Currently checked-in staff ────────────
router.get('/active', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        /* Không có quyền giám sát ⇒ chỉ thấy CHÍNH MÌNH (đang trong ca hay không) thay vì 403: app Android ≤ 1.0.58
         * dựa vào danh sách này để biết nhân viên đã check-in chưa — 403 thì nút Check-out biến mất (01/12/2026). */
        const xemHet = await coQuyen(req, 'employees_sales.view')

        /* "Đang hoạt động" = đang có PHIÊN MỞ theo đúng luật check-in/check-out ở trên (lượt cuối là check-in chưa quá
         * 16 giờ) — không cắt theo nửa đêm: check-in 22:00 hôm qua mà chưa check-out vẫn là đang trong ca, nếu không
         * app báo "chưa check-in", bấm Check-in lại thì máy chủ trả 409 vì phiên cũ còn mở (01/12/2026). */
        const todayRecords = await prisma.salesCheckin.findMany({
            where: {
                createdAt: { gte: new Date(Date.now() - PHIEN_TOI_DA_MS) },
                ...(xemHet ? {} : { userId: req.user?.userId || '__khong_ai__' }),
            },
            orderBy: { createdAt: 'desc' },
            include: { user: { select: userSelect } },
        })

        // Build active staff: users whose LAST record (trong 16 giờ qua) is a checkin
        const userLastRecord = new Map<string, any>()
        for (const r of todayRecords) {
            if (!userLastRecord.has(r.userId)) {
                userLastRecord.set(r.userId, r)
            }
        }

        const activeStaff: any[] = []
        for (const [, record] of userLastRecord) {
            if (record.type === 'checkin') {
                activeStaff.push({
                    id: record.userId,
                    name: record.user?.name || 'N/A',
                    code: record.user?.code || '',
                    avatar: record.user?.avatar || null,
                    role: record.user?.role || '',
                    lastCheckin: record,
                })
            }
        }

        res.json({ success: true, data: activeStaff })
    } catch (err: any) {
        console.error('Active staff error:', err)
        res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
    }
})

// ─── GET /api/sales-tracking/stats — Daily KPIs ─────────────────────────────
router.get('/stats', authMiddleware, requirePermission('employees_sales.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!

        /* Ngày mặc định = hôm nay theo giờ VN. Trước đây lấy ngày UTC (toISOString) ⇒ 00:00–07:00 sáng thẻ
         * "hôm nay" hiện số của HÔM QUA. */
        const dateStr = req.query.date ? docNgayLich(String(req.query.date)) : ngayVN(new Date())
        if (!dateStr) return res.status(400).json({ success: false, error: 'date phải dạng YYYY-MM-DD' })

        const todayRecords = await prisma.salesCheckin.findMany({
            where: { createdAt: khoangNgayVN(dateStr) },
            orderBy: { createdAt: 'asc' },
        })

        const checkins = todayRecords.filter(r => r.type === 'checkin')
        const checkouts = todayRecords.filter(r => r.type === 'checkout')

        // Total hours
        let totalMinutes = 0
        const userRecords = new Map<string, typeof todayRecords>()
        todayRecords.forEach(r => {
            if (!userRecords.has(r.userId)) userRecords.set(r.userId, [])
            userRecords.get(r.userId)!.push(r)
        })
        for (const [, recs] of userRecords) {
            for (let i = 0; i < recs.length; i++) {
                if (recs[i].type === 'checkin') {
                    const co = recs.find((r, j) => j > i && r.type === 'checkout')
                    if (co) totalMinutes += (co.createdAt.getTime() - recs[i].createdAt.getTime()) / 60000
                }
            }
        }

        // Unique employees who checked in today
        const checkedInUserIds = new Set(checkins.map(r => r.userId))

        /* Nhân viên bán hàng ĐANG LÀM: staff (vai trò bán hàng hiện hành) + cashier + 'sales' (từ cũ app Android).
         * Thiếu 'staff' thì thẻ "Chưa check-in" bỏ sót đúng nhóm đông nhất. */
        const allActiveEmployees = await prisma.user.findMany({
            where: { employeeStatus: 'active', role: { in: ['staff', 'sales', 'cashier'] } },
            select: { id: true, name: true, code: true },
        })
        const uncheckedIn = allActiveEmployees.filter(e => !checkedInUserIds.has(e.id))

        // Currently active (checked in but not out)
        let currentlyActive = 0
        for (const [, recs] of userRecords) {
            const last = recs[recs.length - 1]
            if (last && last.type === 'checkin') currentlyActive++
        }

        // Unique customers visited
        const uniqueCustomers = new Set(checkins.filter(r => r.customerId).map(r => r.customerId)).size

        res.json({
            success: true,
            data: {
                totalCheckins: checkins.length,
                totalCheckouts: checkouts.length,
                currentlyActive,
                totalHours: Math.round(totalMinutes / 60 * 10) / 10,
                totalEmployees: allActiveEmployees.length,
                checkedInCount: checkedInUserIds.size,
                uncheckedIn,
                uniqueCustomers,
            },
        })
    } catch (err: any) {
        console.error('Stats error:', err)
        res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
    }
})

// ─── GET /api/sales-tracking/leaderboard — Top performers ───────────────────
router.get('/leaderboard', authMiddleware, requirePermission('employees_sales.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!

        /* "7 ngày" = hôm nay + 6 ngày trước (ngày VN). Trước đây lùi đủ 7 ngày rồi mới về 00:00 ⇒ gom 8 ngày. */
        const days = Math.min(366, Math.max(1, Math.trunc(Number(req.query.days) || 7)))
        const startDate = khoangNgayVN(congNgay(ngayVN(new Date()), -(days - 1))).gte

        // Aggregate per-user totals in SQL. Hours are computed via a window
        // function pairing each checkin with the next event for that user;
        // when the next event is a checkout, the elapsed time counts toward
        // hours. This avoids loading every checkin row for the period into
        // memory just to do counts.
        const aggregateRows = await prisma.$queryRawUnsafe<any[]>(
            `WITH ordered AS (
                SELECT
                    "userId",
                    type,
                    "customerId",
                    "createdAt",
                    LEAD(type) OVER (PARTITION BY "userId" ORDER BY "createdAt") AS next_type,
                    LEAD("createdAt") OVER (PARTITION BY "userId" ORDER BY "createdAt") AS next_at
                FROM "SalesCheckin"
                WHERE "createdAt" >= $1
            )
            SELECT
                "userId" AS user_id,
                COUNT(*) FILTER (WHERE type = 'checkin') AS checkins,
                COUNT(DISTINCT "customerId") FILTER (WHERE type = 'checkin' AND "customerId" IS NOT NULL) AS customers,
                COALESCE(
                    SUM(EXTRACT(EPOCH FROM (next_at - "createdAt")) / 60.0)
                        FILTER (WHERE type = 'checkin' AND next_type = 'checkout'),
                    0
                ) AS minutes
            FROM ordered
            GROUP BY "userId"
            ORDER BY checkins DESC
            LIMIT 10`,
            startDate,
        )

        const userIds = aggregateRows.map((r: any) => r.user_id)
        const users = userIds.length
            ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: userSelect })
            : []
        const userById = new Map(users.map((u: any) => [u.id, u]))

        const leaderboard = aggregateRows.map((row: any) => {
            const u: any = userById.get(row.user_id) || {}
            const minutes = Number(row.minutes ?? 0)
            return {
                id: row.user_id,
                name: u.name || 'N/A',
                code: u.code || '',
                avatar: u.avatar || null,
                checkins: Number(row.checkins ?? 0),
                hours: Math.round(minutes / 60 * 10) / 10,
                customers: Number(row.customers ?? 0),
            }
        })

        res.json({ success: true, data: leaderboard })
    } catch (err: any) {
        console.error('Leaderboard error:', err)
        res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
    }
})

// ─── GET /api/sales-tracking/:userId/history — User's history ───────────────
router.get('/:userId/history', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        if (String(req.params.userId) !== req.user?.userId && !(await coQuyen(req, 'employees_sales.view'))) {
            return res.status(403).json({ success: false, error: 'Không có quyền xem lịch sử của nhân viên khác' })
        }

        const records = await prisma.salesCheckin.findMany({
            where: { userId: String(req.params.userId) },
            orderBy: { createdAt: 'desc' },
            take: 50,
            include: {
                customer: { select: { id: true, name: true, code: true } },
            },
        })

        // Today hours (ngày VN)
        const today = khoangNgayVN(ngayVN(new Date())).gte
        const todayRecs = records
            .filter(r => r.createdAt >= today)
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        let todayMinutes = 0
        for (let i = 0; i < todayRecs.length; i++) {
            if (todayRecs[i].type === 'checkin') {
                const co = todayRecs.find((r, j) => j > i && r.type === 'checkout')
                if (co) todayMinutes += (co.createdAt.getTime() - todayRecs[i].createdAt.getTime()) / 60000
            }
        }

        res.json({ success: true, data: records, todayHours: Math.round(todayMinutes / 60 * 10) / 10 })
    } catch (err: any) {
        console.error('User history error:', err)
        res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
    }
})

// ─── POST /api/sales-tracking/checkin — Check in ────────────────────────────
router.post('/checkin', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!

        const currentUser = (req as any).user
        const { latitude, longitude, address, note, customerId, customerName } = req.body

        if (!latitude || !longitude) {
            return res.status(400).json({ success: false, error: 'Cần vị trí GPS' })
        }
        const dangMo = await phienMo(prisma, currentUser.userId)
        if (dangMo) {
            const luc = new Date(dangMo.createdAt).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Ho_Chi_Minh' })
            return res.status(409).json({
                success: false, code: 'DANG_CHECK_IN', data: dangMo,
                error: `Bạn đang check-in từ ${luc}${dangMo.customerName ? ` tại ${dangMo.customerName}` : ''} — check-out trước rồi mới check-in nơi khác`,
            })
        }

        const record = await prisma.salesCheckin.create({
            data: {
                userId: currentUser.userId,
                type: 'checkin',
                latitude: Number(latitude),
                longitude: Number(longitude),
                address: address || null,
                note: note || null,
                customerId: customerId || null,
                customerName: customerName || null,
            },
            include: {
                user: { select: userSelect },
                customer: { select: { id: true, name: true, code: true } },
            },
        })

        res.status(201).json({ success: true, data: record })
    } catch (err: any) {
        console.error('Checkin error:', err)
        res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
    }
})

// ─── POST /api/sales-tracking/checkout — Check out ──────────────────────────
router.post('/checkout', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!

        const currentUser = (req as any).user
        const { latitude, longitude, address, note } = req.body

        if (!latitude || !longitude) {
            return res.status(400).json({ success: false, error: 'Cần vị trí GPS' })
        }

        /* Phiên đang mở (kể cả check-in tối hôm trước — trước đây chỉ tìm check-in "hôm nay" nên phiên qua nửa
         * đêm tính 0 phút). Không có phiên mở ⇒ 409: check-out mồ côi làm lệch giờ làm của cả ngày. */
        const lastCheckin = await phienMo(prisma, currentUser.userId)
        if (!lastCheckin) {
            return res.status(409).json({ success: false, code: 'CHUA_CHECK_IN', error: 'Chưa check-in (hoặc lần check-in đã quá 16 giờ) — không có phiên nào để check-out' })
        }

        const record = await prisma.salesCheckin.create({
            data: {
                userId: currentUser.userId,
                type: 'checkout',
                latitude: Number(latitude),
                longitude: Number(longitude),
                address: address || null,
                note: note || null,
            },
            include: {
                user: { select: userSelect },
            },
        })

        // Số phút của phiên — trong `data` (web + Android đọc ở đó) và giữ bản ngoài cho máy khách cũ
        const sessionDuration = Math.round((record.createdAt.getTime() - new Date(lastCheckin.createdAt).getTime()) / 60000)

        res.status(201).json({ success: true, data: { ...record, sessionDuration }, sessionDuration })
    } catch (err: any) {
        console.error('Checkout error:', err)
        res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
    }
})

export default router