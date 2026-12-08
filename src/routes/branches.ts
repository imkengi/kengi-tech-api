import { Router, Request, Response } from 'express'
import { authMiddleware, AuthRequest, getBranchFilter } from '../middleware/auth'
import { chayTheoDot } from '../lib/poolGuard'
import { requireRole } from '../middleware/roleMiddleware'
import { requirePermission } from '../middleware/permissionMiddleware'
import { errMsg } from '../lib/errorResponse'
import { cacheGet, cacheSet, cacheDel } from '../lib/cache'
import { ensureDefaultWarehouses } from './warehouses'
import { DIEU_KIEN_CHI_PHI_HIEU_LUC } from '../lib/luatThueHKD'

const router = Router()

// GET /api/branches/stats
router.get('/stats', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const all = await prisma.branch.findMany()
        const active = all.filter((b: any) => b.status === 'active').length
        const mainBranch = all.find((b: any) => b.isMainBranch)
        const employeeCounts = await prisma.user.groupBy({ by: ['branchId'], _count: true })
        const perBranch = all.map((b: any) => ({
            id: b.id, name: b.name, code: b.code, isMain: b.isMainBranch,
            employees: employeeCounts.find((e: any) => e.branchId === b.id)?._count || 0
        }))
        res.json({ success: true, data: { total: all.length, active, mainBranch: mainBranch?.name || null, perBranch } })
    } catch (err) { res.status(500).json({ success: false, error: 'Internal server error' }) }
})

// GET /api/branches
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const schema = req.user?.storeSchema || 'default'
        /* Khoá đệm PHẢI mang phạm vi người gọi (06/12/2026): CN phụ chỉ được thấy chi nhánh của mình (lọc ngay dưới).
         * Khoá cũ không có phạm vi ⇒ ai hỏi trước 300 giây quyết danh sách cho cả cửa hàng: thu ngân CN phụ hỏi trước
         * thì chủ cửa hàng chỉ thấy MỘT chi nhánh; chủ hỏi trước thì CN phụ thấy hết. */
        const phamVi = req.user?.isMainBranch ? 'all' : (req.user?.branchId || 'none')
        const cacheKey = `${schema}:branches:${phamVi}:${JSON.stringify(req.query)}`
        const cached = await cacheGet(cacheKey)
        if (cached) return res.json(cached)
        const prisma = req.storePrisma!
        // Branch model doesn't have branchId — filter by id for sub-branch users
        const branchWhere: any = { status: 'active' }
        if (!req.user?.isMainBranch && req.user?.branchId) {
            branchWhere.id = req.user.branchId // CN phụ chỉ thấy branch của mình
        }
        const data = await prisma.branch.findMany({
            where: branchWhere,
            orderBy: { createdAt: 'asc' },
        })
        const _response = { success: true, data }
        await cacheSet(cacheKey, _response, 300)
        res.json(_response)
    } catch (err) {
        console.error('List branches error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── POST /api/branches/request — Submit branch request for superadmin approval
/* Quyền ghi chi nhánh (03/12/2026): trước đây POST / , POST /request, PUT /:id, DELETE /:id chỉ cần ĐĂNG NHẬP — thu ngân
 * đổi được tên / mã / trạng thái chi nhánh, gửi yêu cầu mở / xoá chi nhánh. Giờ theo quyền branches.* (quản lý có sẵn qua
 * mặc định vai trò 'branches'; chủ cửa hàng qua '*'). */
router.post('/request', authMiddleware, requirePermission('branches.create'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { name, code, address, phone } = req.body

        if (!name?.trim() || !code?.trim()) {
            return res.status(400).json({ success: false, error: 'Tên và mã chi nhánh là bắt buộc' })
        }

        // Check if branch code already exists
        const existingBranch = await prisma.branch.findFirst({
            where: { code: code.trim().toUpperCase() },
        })
        if (existingBranch) {
            return res.status(409).json({ success: false, error: 'Mã chi nhánh đã tồn tại' })
        }

        // Check if there's already a pending request with the same code
        const existingRequest = await (prisma as any).branchRequest.findFirst({
            where: { branchCode: code.trim().toUpperCase(), status: 'pending' },
        })
        if (existingRequest) {
            return res.status(409).json({ success: false, error: 'Đã có yêu cầu mở chi nhánh với mã này đang chờ duyệt' })
        }

        // Get store name
        const store = await (prisma as any).store.findFirst({ select: { name: true } })

        // Get requester name
        const user = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { name: true } })

        const request = await (prisma as any).branchRequest.create({
            data: {
                storeName: store?.name || '',
                branchName: name.trim(),
                branchCode: code.trim().toUpperCase(),
                address: address?.trim() || null,
                phone: phone?.trim() || null,
                requestedBy: req.user!.userId,
                requestedByName: user?.name || '',
            },
        })

        cacheDel(`${req.user?.storeSchema || 'default'}:branches:*`).catch(() => { })
        res.status(201).json({
            success: true,
            data: request,
            message: 'Yêu cầu mở chi nhánh đã được gửi, vui lòng chờ superadmin duyệt',
        })
    } catch (err) {
        console.error('Create branch request error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── GET /api/branches/requests — List my store's branch requests
router.get('/requests', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const requests = await (prisma as any).branchRequest.findMany({
            where: {},
            orderBy: { createdAt: 'desc' },
        })
        res.json({ success: true, data: requests })
    } catch (err) {
        console.error('List branch requests error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── GET /api/branches/limit — Check branch limit for current store
router.get('/limit', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const allBranches = await prisma.branch.findMany({ where: { status: 'active' } })
        const currentCount = allBranches.length

        // Get store from registry to check addOns & extraBranches
        const { registryPrisma } = require('../lib/prisma')
        const store = await registryPrisma.store.findUnique({ where: { id: req.user?.storeId } })
        let storeAddOns: string[] = []
        try { storeAddOns = JSON.parse(store?.addOns || '[]') } catch { storeAddOns = [] }

        const hasExtraBranch = storeAddOns.includes('extra_branch')
        const extraBranches = hasExtraBranch ? (store?.extraBranches || 0) : 0
        const maxBranches = 1 + extraBranches // 1 CN chính miễn phí + extra đã thanh toán

        res.json({
            success: true,
            data: {
                currentCount,
                maxBranches,
                remaining: Math.max(0, maxBranches - currentCount),
                hasExtraBranch,
                extraBranches,
            },
        })
    } catch (err) {
        console.error('Branch limit error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// POST /api/branches — Self-create branch if within paid limit
router.post('/', authMiddleware, requirePermission('branches.create'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { name, code, address, phone } = req.body

        if (!name?.trim() || !code?.trim()) {
            return res.status(400).json({ success: false, error: 'Tên và mã chi nhánh là bắt buộc' })
        }

        // Check duplicate code
        const existingBranch = await prisma.branch.findFirst({ where: { code: code.trim().toUpperCase() } })
        if (existingBranch) {
            return res.status(409).json({ success: false, error: 'Mã chi nhánh đã tồn tại' })
        }

        // Check branch limit from registry
        const { registryPrisma } = require('../lib/prisma')
        const store = await registryPrisma.store.findUnique({ where: { id: req.user?.storeId } })
        let storeAddOns: string[] = []
        try { storeAddOns = JSON.parse(store?.addOns || '[]') } catch { storeAddOns = [] }

        const hasExtraBranch = storeAddOns.includes('extra_branch')
        const extraBranches = hasExtraBranch ? (store?.extraBranches || 0) : 0
        const maxBranches = 1 + extraBranches

        const allBranches = await prisma.branch.findMany({ where: { status: 'active' } })
        if (allBranches.length >= maxBranches) {
            return res.status(403).json({
                success: false,
                error: `Đã đạt giới hạn ${maxBranches} chi nhánh. Vui lòng liên hệ admin để nâng cấp gói thêm chi nhánh.`,
            })
        }

        // Create branch directly
        const branch = await prisma.branch.create({
            data: { name: name.trim(), code: code.trim().toUpperCase(), address: address?.trim() || null, phone: phone?.trim() || null },
        })

        // Seed the 3 default warehouses for the new branch (idempotent, best-effort)
        await ensureDefaultWarehouses(prisma, branch.id).catch((e: any) =>
            console.error('ensureDefaultWarehouses (branch create) error:', e),
        )

        cacheDel(`${req.user?.storeSchema || 'default'}:branches:*`).catch(() => { })
        res.status(201).json({ success: true, data: branch, message: 'Chi nhánh đã được tạo thành công' })
    } catch (err) {
        console.error('Create branch error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// GET /api/branches/:id/detail — Branch detail with aggregated stats
router.get('/:id/detail', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const branchId = req.params.id as string

        const branch = await prisma.branch.findFirst({ where: { id: branchId } })
        if (!branch) return res.status(404).json({ success: false, error: 'Chi nhánh không tồn tại' })

        const thirtyDaysAgo = new Date()
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30)

        /* Phiếu KHÔNG gắn chi nhánh (đơn sàn ONLINE-, hoá đơn KiotViet đồng bộ, chi phí cũ…) thuộc CHI NHÁNH CHÍNH — cùng
         * quy ước getOrCreateDefaultWarehouse(null) ⇒ kho chi nhánh chính. Trước đây chi tiết chi nhánh chính chỉ đếm
         * phiếu gắn đúng id: cửa hàng bán qua KiotViet / sàn thấy vài phiếu thay vì hàng nghìn (đo 06/12/2026). */
        const locCN: any = branch.isMainBranch ? { OR: [{ branchId }, { branchId: null }] } : { branchId }

        // Parallel queries for stats
        const [
            employeeCount,
            transactionStats,
            expenseStats,
            customerCount,
            recentTransactions,
        ] = await chayTheoDot([
            // Employees belonging to this branch
            () => prisma.user.count({ where: { branchId } }).catch(() => 0),
            // Transaction stats (30 days)
            () => prisma.transaction.aggregate({
                where: { ...locCN, createdAt: { gte: thirtyDaysAgo }, status: { not: 'voided' } },
                _count: true,
                _sum: { total: true },
            }).catch(() => ({ _count: 0, _sum: { total: 0 } })),
            /* Chi phí 30 ngày — CHỈ phiếu đã duyệt, bỏ trả nợ NCC (08/12/2026). Bản cũ cộng MỌI trạng thái: phiếu đã huỷ,
             * phiếu CHỜ DUYỆT bóc từ hộp thư (hoá đơn XML, quảng cáo TikTok) và supplier_payment (trả nợ NCC — tiền hàng
             * đã nằm trong giá vốn) ⇒ ô "Chi phí" phình, "Lợi nhuận (30 ngày)" tụt. Cùng điều kiện thẻ Lãi/Lỗ, sổ thuế HKD. */
            () => prisma.expense.aggregate({
                where: { ...locCN, date: { gte: thirtyDaysAgo }, ...DIEU_KIEN_CHI_PHI_HIEU_LUC },
                _count: true,
                _sum: { amount: true },
            }).catch(() => ({ _count: 0, _sum: { amount: 0 } })),
            // Unique customers who bought at this branch — COUNT(DISTINCT) trong SQL: `distinct` của Prisma lọc trùng
            // TRONG BỘ NHỚ, mà chi nhánh chính nay gồm cả đơn sàn/KiotViet (hàng chục nghìn phiếu)
            () => (branch.isMainBranch
                ? prisma.$queryRawUnsafe(`SELECT COUNT(DISTINCT "customerId")::int AS n FROM "Transaction" WHERE "customerId" IS NOT NULL AND ("branchId" = $1 OR "branchId" IS NULL)`, branchId)
                : prisma.$queryRawUnsafe(`SELECT COUNT(DISTINCT "customerId")::int AS n FROM "Transaction" WHERE "customerId" IS NOT NULL AND "branchId" = $1`, branchId)
            ).then((r: any[]) => Number(r?.[0]?.n) || 0).catch((e: any) => { console.error('Branch detail customerCount:', e?.message || e); return 0 }),
            // Recent 10 transactions
            () => prisma.transaction.findMany({
                where: locCN,
                orderBy: { createdAt: 'desc' },
                take: 10,
                select: {
                    id: true, receiptNumber: true, customerName: true, total: true,
                    status: true, createdAt: true, createdByName: true,
                },
            }).catch(() => []),
        ])

        // Get employees list
        const employees = await prisma.user.findMany({
            where: { branchId },
            // Cột trạng thái nhân viên tên là employeeStatus; đọc `status` khiến
            // truy vấn ném P2022 rồi rơi vào .catch(() => []) — danh sách nhân
            // viên của chi nhánh luôn rỗng mà không báo lỗi gì.
            select: { id: true, name: true, email: true, role: true, employeeStatus: true },
            orderBy: { name: 'asc' },
        }).catch(() => [])

        res.json({
            success: true,
            data: {
                branch: {
                    id: branch.id,
                    name: branch.name,
                    code: branch.code,
                    address: branch.address,
                    phone: branch.phone,
                    isMainBranch: branch.isMainBranch || false,
                    status: branch.status,
                    createdAt: branch.createdAt?.toISOString(),
                },
                stats: {
                    employeeCount,
                    transactionCount: transactionStats._count || 0,
                    revenue: transactionStats._sum?.total || 0,
                    expenseCount: expenseStats._count || 0,
                    expenseTotal: expenseStats._sum?.amount || 0,
                    customerCount,
                },
                employees,
                recentTransactions: recentTransactions.map((t: any) => ({
                    ...t,
                    createdAt: t.createdAt?.toISOString(),
                })),
            },
        })
    } catch (err) {
        console.error('Branch detail error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// PUT /api/branches/:id
router.put('/:id', authMiddleware, requirePermission('branches.edit'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const id = req.params.id as string
        const { name, code, address, phone, status } = req.body ?? {}
        const existing = await prisma.branch.findFirst({ where: { id } })
        if (!existing) return res.status(404).json({ success: false, error: 'Không tìm thấy chi nhánh' })

        /* Kiểm đầu vào (03/12/2026): name/code không phải chuỗi ⇒ .trim() ném ⇒ 500; mã trùng chi nhánh khác ⇒ lỗi ràng
         * buộc duy nhất ⇒ 500 «Internal server error» thay vì nói «mã đã có». */
        for (const [k, v] of [['name', name], ['code', code], ['address', address], ['phone', phone]] as const) {
            if (v !== undefined && v !== null && typeof v !== 'string') {
                return res.status(400).json({ success: false, error: `Trường ${k} phải là chữ` })
            }
        }
        if (status !== undefined && status !== 'active' && status !== 'inactive') {
            return res.status(400).json({ success: false, error: 'Trạng thái chỉ nhận active hoặc inactive' })
        }
        // Chi nhánh chính giữ kho chính (tồn = Product.stock) — ngừng nó là gãy bán hàng / nhập kho của cả cửa hàng.
        if (existing.isMainBranch && status === 'inactive') {
            return res.status(400).json({ success: false, error: 'Không ngừng hoạt động được chi nhánh chính' })
        }

        // Cannot change isMainBranch
        const data: any = {}
        if (name !== undefined) {
            data.name = String(name ?? '').trim()
            if (!data.name) return res.status(400).json({ success: false, error: 'Tên chi nhánh không được để trống' })
        }
        if (code !== undefined) {
            data.code = String(code ?? '').trim().toUpperCase()
            if (!data.code) return res.status(400).json({ success: false, error: 'Mã chi nhánh không được để trống' })
            if (data.code !== existing.code) {
                const trung = await prisma.branch.findFirst({ where: { code: data.code, id: { not: id } } })
                if (trung) return res.status(409).json({ success: false, error: `Mã ${data.code} đã thuộc chi nhánh «${trung.name}»` })
            }
        }
        if (address !== undefined) data.address = address === null ? null : String(address).trim() || null
        if (phone !== undefined) data.phone = phone === null ? null : String(phone).trim() || null
        if (status !== undefined) data.status = status

        const updated = await prisma.branch.update({ where: { id }, data })
        cacheDel(`${req.user?.storeSchema || 'default'}:branches:*`).catch(() => { })
        res.json({ success: true, data: updated })
    } catch (err) {
        console.error('Update branch error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// DELETE /api/branches/:id — Main branch: blocked. Sub-branch: needs admin approval
router.delete('/:id', authMiddleware, requirePermission('branches.delete'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const id = req.params.id as string
        const existing = await prisma.branch.findFirst({ where: { id } })
        if (!existing) return res.status(404).json({ success: false, error: 'Not found' })

        // Cannot delete main branch
        if (existing.isMainBranch) {
            return res.status(403).json({
                success: false,
                error: 'Không thể xóa chi nhánh chính. Chi nhánh chính là bắt buộc cho mỗi cửa hàng.',
            })
        }

        // Get store and user info for the request
        const store = await (prisma as any).store.findFirst({ select: { name: true } })
        const user = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { name: true } })

        // Create delete request instead of deleting directly
        const deleteRequest = await (prisma as any).branchDeleteRequest.create({
            data: {
                branchId: id,
                branchName: existing.name,
                branchCode: existing.code,
                storeName: store?.name || '',
                requestedBy: req.user!.userId,
                requestedByName: user?.name || '',
                reason: req.body?.reason || null,
            },
        })

        res.json({
            success: true,
            data: deleteRequest,
            message: 'Yêu cầu xóa chi nhánh đã được gửi, vui lòng chờ admin duyệt.',
        })
    } catch (err) {
        console.error('Delete branch request error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// POST /api/branches/migrate-branch-ids — One-time: assign null branchIds to main branch
// Admin/superadmin only — runs UPDATE across 11 tables, must not be exposed to regular users.
router.post('/migrate-branch-ids', authMiddleware, requireRole('admin', 'superadmin'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const mainBranch = await prisma.branch.findFirst({ where: { isMainBranch: true } })
        if (!mainBranch) return res.status(404).json({ success: false, error: 'No main branch found' })

        const tables = ['Product', 'Customer', 'Transaction', 'ImportReceipt', 'PurchaseOrder', 'Category', 'Brand', 'Expense', 'SalesOrder', 'Supplier', 'ReturnOrder']
        const results: Record<string, string> = {}

        for (const table of tables) {
            try {
                const r = await prisma.$executeRawUnsafe(
                    `UPDATE "${table}" SET "branchId" = $1 WHERE "branchId" IS NULL`,
                    mainBranch.id
                )
                results[table] = `${r} rows updated`
            } catch (e: any) {
                results[table] = `error: ${e.message?.substring(0, 100)}`
            }
        }

        res.json({ success: true, mainBranchId: mainBranch.id, results })
    } catch (err) {
        console.error('Migrate branch IDs error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

/* ═══════════════════════════════════════════════════════════════════════════
 *  NHÂN VIÊN CỦA CHI NHÁNH
 *
 *  Giao diện trang Chi Nhánh đã gọi ba đường này từ lâu nhưng backend chưa bao
 *  giờ có chúng: danh sách nhân viên luôn rỗng, hai nút gán/bỏ gán bấm vào chỉ
 *  hiện lỗi đỏ. Phát hiện bằng scripts/check-api-contract.ts.
 * ═══════════════════════════════════════════════════════════════════════════ */

// GET /api/branches/:id/employees — nhân viên đang thuộc chi nhánh
router.get('/:id/employees', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const branchId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id
        const employees = await prisma.user.findMany({
            where: { branchId },
            select: {
                id: true, name: true, email: true, role: true,
                employeeStatus: true, avatar: true,
            },
            orderBy: { name: 'asc' },
        })
        // Giao diện đọc `status` — ánh xạ ở đây thay vì bắt nó biết tên cột thật
        res.json({
            success: true,
            data: (employees || []).map((e: any) => ({
                id: e.id, name: e.name, email: e.email, role: e.role,
                status: e.employeeStatus, avatar: e.avatar ?? null,
            })),
        })
    } catch (err: any) {
        console.error('GET /branches/:id/employees error:', err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// POST /api/branches/:id/assign — gán nhân viên vào chi nhánh
router.post('/:id/assign', authMiddleware, requireRole('admin', 'manager', 'superadmin'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const branchId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id
        const userId = String(req.body?.userId || '')
        if (!userId) return res.status(400).json({ success: false, error: 'Thiếu userId' })

        const branch = await prisma.branch.findUnique({ where: { id: branchId } })
        if (!branch) return res.status(404).json({ success: false, error: 'Không tìm thấy chi nhánh' })

        const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, branchId: true } })
        if (!user) return res.status(404).json({ success: false, error: 'Không tìm thấy nhân viên' })

        const updated = await prisma.user.update({
            where: { id: userId },
            data: { branchId },
            select: { id: true, name: true, email: true, role: true, employeeStatus: true, branchId: true },
        })
        // Danh sách nhân viên hay được đọc từ cache — không xóa thì trang vẫn hiện số cũ
        await cacheDel('employees').catch(() => { })
        res.json({ success: true, data: { ...updated, status: updated.employeeStatus } })
    } catch (err: any) {
        console.error('POST /branches/:id/assign error:', err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// DELETE /api/branches/:id/assign/:userId — bỏ nhân viên khỏi chi nhánh
router.delete('/:id/assign/:userId', authMiddleware, requireRole('admin', 'manager', 'superadmin'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const branchId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id
        const userId = Array.isArray(req.params.userId) ? req.params.userId[0] : req.params.userId

        const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, branchId: true } })
        if (!user) return res.status(404).json({ success: false, error: 'Không tìm thấy nhân viên' })
        /* Chỉ bỏ gán khi nhân viên đang THUỘC chi nhánh này — nếu không, một lần
         * bấm nhầm ở chi nhánh khác sẽ gỡ nhân viên khỏi nơi họ đang làm. */
        if (user.branchId !== branchId) {
            return res.status(400).json({ success: false, error: 'Nhân viên không thuộc chi nhánh này' })
        }

        const updated = await prisma.user.update({
            where: { id: userId },
            data: { branchId: null },
            select: { id: true, name: true, branchId: true },
        })
        await cacheDel('employees').catch(() => { })
        res.json({ success: true, data: updated })
    } catch (err: any) {
        console.error('DELETE /branches/:id/assign/:userId error:', err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

export default router
