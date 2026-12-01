import { Router, Response } from 'express'
import { authMiddleware, AuthRequest, getBranchFilter } from '../middleware/auth'
import { cacheGet, cacheSet } from '../lib/cache'
import { getDashboardStats, getRevenueByDays, getTopProducts, getRecentActivity, DashboardPeriod } from '../lib/queries'
import { tinhViecCanLam, type KetQuaViecCanLam } from '../lib/viecCanLam'
import { tinhSoDoQuyTrinh, kySoDo } from '../lib/soDoQuyTrinh'
import { getActiveConfig, parseConfigExtra, invoiceQueueStats } from './einvoice'

const router = Router()

const VALID_PERIODS: DashboardPeriod[] = ['today', '7days', 'thisMonth', 'lastMonth', 'thisYear']

// ─── GET /api/dashboard/viec-can-lam ────────────────────────────────────────
// Bảng "Việc cần xử lý ngay" ở trang Tổng Quan. Luật gom nằm ở lib/viecCanLam
// để tool MCP dùng CHUNG một bộ luật với web.
router.get('/viec-can-lam', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const schema = req.user?.storeSchema || 'unknown'
        const cacheBranch = req.user?.isMainBranch ? 'all' : (req.user?.branchId || 'none')
        const cacheKey = `${schema}:${cacheBranch}:dashboard:viec-can-lam`
        // ?fresh=1 = người dùng bấm Làm mới — bỏ cache đọc nhưng vẫn ghi lại bản mới
        const cached = req.query.fresh === '1' ? null : await cacheGet(cacheKey)
        if (cached) return res.json({ success: true, data: cached, source: 'cache' })

        const data = await tinhViecCanLam(req.storePrisma!, { branchFilter: getBranchFilter(req) })
        await cacheSet(cacheKey, data, 120)
        res.json({ success: true, data, source: 'prisma' })
    } catch (err) {
        console.error('Get viec-can-lam error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

/**
 * Phép đếm «phiếu đã giao chưa có hoá đơn» để bơm vào lib/soDoQuyTrinh — cùng cửa sổ với trang HĐĐT › Hàng đợi
 * (từ mốc bật tự xuất; không có mốc thì 30 ngày gần nhất). Cửa hàng chưa cấu hình nhà cung cấp HĐĐT thì không có hàng đợi
 * ⇒ trả undefined, sơ đồ không vẽ khâu đó. Dùng chung cho route dưới đây và bộ đo /admin/do-so-do-quy-trinh.
 */
export async function phepDemHangDoiHoaDon(prisma: any): Promise<(() => Promise<number>) | undefined> {
    const cauHinh = await getActiveConfig(prisma)
    if (!cauHinh) return undefined
    return async () => {
        const moc = parseConfigExtra(cauHinh).autoIssueSince
        const tu = moc ? new Date(moc) : new Date(Date.now() - 30 * 86400_000)
        const tk: any = await invoiceQueueStats(prisma, tu, new Date())
        const n = Number(tk?.totals?.n)
        if (!Number.isFinite(n)) throw new Error('hàng đợi không trả số')
        return n
    }
}

// ─── GET /api/dashboard/so-do-quy-trinh?tu=YYYY-MM-DD&den=YYYY-MM-DD ─────────
// Sơ đồ quy trình của CẢ cửa hàng (trang /workflow): mỗi quy trình vài khâu, mỗi khâu một con số + một màu.
// Luật ở lib/soDoQuyTrinh. «Việc phải làm» lấy từ CÙNG bộ đệm với /viec-can-lam ở trên — hai trang không thể nói khác nhau.
router.get('/so-do-quy-trinh', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const schema = req.user?.storeSchema || 'unknown'
        const cacheBranch = req.user?.isMainBranch ? 'all' : (req.user?.branchId || 'none')
        const ky = kySoDo({ tu: req.query.tu, den: req.query.den })
        const cacheKey = `${schema}:${cacheBranch}:dashboard:so-do-quy-trinh:${ky.tuNgay}:${ky.denNgay}`
        const lamMoi = req.query.fresh === '1'
        const cached = lamMoi ? null : await cacheGet(cacheKey)
        if (cached) return res.json({ success: true, data: cached, source: 'cache' })

        const prisma = req.storePrisma!
        const branchFilter = getBranchFilter(req)
        const khoaViec = `${schema}:${cacheBranch}:dashboard:viec-can-lam`
        let viec: KetQuaViecCanLam | null = lamMoi ? null : await cacheGet<KetQuaViecCanLam>(khoaViec)
        if (!viec) {
            // hỏng thì sơ đồ vẫn vẽ, các khâu lấy từ «Việc cần làm» hiện "chưa đọc được" — không phải 0
            viec = await tinhViecCanLam(prisma, { branchFilter }).catch(err => { console.error('so-do-quy-trinh: viec-can-lam hỏng:', err); return null })
            if (viec) await cacheSet(khoaViec, viec, 120)
        }
        const hangDoiHoaDon = await phepDemHangDoiHoaDon(prisma)
        const ketQua = await tinhSoDoQuyTrinh(prisma, { tu: ky.tu, den: ky.den, branchFilter, viec, hangDoiHoaDon })
        const data = { ...ketQua, tu: ky.tuNgay, den: ky.denNgay }
        await cacheSet(cacheKey, data, 120)
        res.json({ success: true, data, source: 'prisma' })
    } catch (err) {
        console.error('Get so-do-quy-trinh error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── GET /api/dashboard/stats ───────────────────────────────────────────────
router.get('/stats', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const schema = req.user?.storeSchema || 'unknown'
        const branchFilter = getBranchFilter(req)
        // Cache key derived from JWT, never client headers — prevents cross-branch
        // cache poisoning by clients that spoof x-branch-id.
        const cacheBranch = req.user?.isMainBranch ? 'all' : (req.user?.branchId || 'none')
        const period = (VALID_PERIODS.includes(req.query.period as DashboardPeriod)
            ? req.query.period : 'thisMonth') as DashboardPeriod

        const cacheKey = `${schema}:${cacheBranch}:dashboard:stats:${period}`
        /* ?fresh=1 = người dùng BẤM Làm mới — bỏ qua cache đọc nhưng vẫn ghi lại
         * bản mới cho người sau. Không có đường này thì nút Làm mới chỉ làm mới
         * được phía trình duyệt, còn máy chủ vẫn trả số cũ tới hết TTL. */
        const cached = req.query.fresh === '1' ? null : await cacheGet(cacheKey)
        if (cached) return res.json({ success: true, source: 'cache', data: cached })

        const stats = await getDashboardStats(prisma, branchFilter, period)

        await cacheSet(cacheKey, stats, 300)
        res.json({ success: true, source: 'prisma', data: stats })
    } catch (err) {
        console.error('Get dashboard stats error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── GET /api/dashboard/revenue?days=7 ──────────────────────────────────────
router.get('/revenue', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const schema = req.user?.storeSchema || 'unknown'
        const branchFilter = getBranchFilter(req)
        const cacheBranch = req.user?.isMainBranch ? 'all' : (req.user?.branchId || 'none')
        const days = Math.min(90, Math.max(1, parseInt(req.query.days as string) || 7))

        const cacheKey = `${schema}:${cacheBranch}:dashboard:revenue:${days}`
        /* ?fresh=1 = người dùng BẤM Làm mới — bỏ qua cache đọc nhưng vẫn ghi lại
         * bản mới cho người sau. Không có đường này thì nút Làm mới chỉ làm mới
         * được phía trình duyệt, còn máy chủ vẫn trả số cũ tới hết TTL. */
        const cached = req.query.fresh === '1' ? null : await cacheGet(cacheKey)
        if (cached) return res.json({ success: true, data: cached, source: 'cache' })

        const data = await getRevenueByDays(prisma, days, branchFilter)

        await cacheSet(cacheKey, data, 300)
        res.json({ success: true, data, source: 'prisma' })
    } catch (err) {
        console.error('Get revenue data error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── GET /api/dashboard/top-products ────────────────────────────────────────
router.get('/top-products', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const schema = req.user?.storeSchema || 'unknown'

        const cacheKey = `${schema}:dashboard:top-products`
        /* ?fresh=1 = người dùng BẤM Làm mới — bỏ qua cache đọc nhưng vẫn ghi lại
         * bản mới cho người sau. Không có đường này thì nút Làm mới chỉ làm mới
         * được phía trình duyệt, còn máy chủ vẫn trả số cũ tới hết TTL. */
        const cached = req.query.fresh === '1' ? null : await cacheGet(cacheKey)
        if (cached) return res.json({ success: true, data: cached, source: 'cache' })

        const data = await getTopProducts(prisma)

        await cacheSet(cacheKey, data, 300)
        res.json({ success: true, data })
    } catch (err) {
        console.error('Get top products error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── GET /api/dashboard/recent-activity ─────────────────────────────────────
router.get('/recent-activity', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const schema = req.user?.storeSchema || 'unknown'
        const branchFilter = getBranchFilter(req)
        const cacheBranch = req.user?.isMainBranch ? 'all' : (req.user?.branchId || 'none')
        const cacheKey = `${schema}:${cacheBranch}:dashboard:recent-activity`
        /* ?fresh=1 = người dùng BẤM Làm mới — bỏ qua cache đọc nhưng vẫn ghi lại
         * bản mới cho người sau. Không có đường này thì nút Làm mới chỉ làm mới
         * được phía trình duyệt, còn máy chủ vẫn trả số cũ tới hết TTL. */
        const cached = req.query.fresh === '1' ? null : await cacheGet(cacheKey)
        if (cached) return res.json({ success: true, data: cached, source: 'cache' })

        const data = await getRecentActivity(prisma, 10, branchFilter)
        await cacheSet(cacheKey, data, 300)
        res.json({ success: true, data })
    } catch (err) {
        console.error('Get recent activity error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

export default router
