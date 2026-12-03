import { Router, Response } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { requireRole } from '../middleware/roleMiddleware'
import { registryPrisma } from '../lib/prisma'
import { cacheDel } from '../lib/cache'

const router = Router()

/* Gửi / huỷ yêu cầu đổi gói = việc TIỀN của cửa hàng ⇒ chỉ chủ cửa hàng (03/12/2026). Trước đây ai đăng nhập cũng gửi
 * được — kể cả thu ngân — và yêu cầu được duyệt là thay NGUYÊN bộ tiện ích của cửa hàng. Xem (GET) vẫn mở cho mọi người. */
const CHU_CUA_HANG = requireRole('admin', 'owner', 'superadmin')

// ─── POST /api/upgrade-requests — Submit upgrade request ────────────────────
router.post('/', authMiddleware, CHU_CUA_HANG, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { requestedPlan, addOns, extraBranches, monthlyTotal } = req.body ?? {}

        if (!requestedPlan || !['retail', 'wholesale', 'full'].includes(requestedPlan)) {
            return res.status(400).json({ success: false, error: 'Gói không hợp lệ (retail/wholesale/full)' })
        }
        /* Kiểm đầu vào (03/12/2026): trước đây lưu nguyên — addOns là gì cũng được (duyệt là ghi thẳng vào registry),
         * extraBranches âm / 9999 (duyệt là TẠO chừng đó chi nhánh), monthlyTotal chữ ⇒ 500. */
        if (addOns !== undefined && (!Array.isArray(addOns) || addOns.length > 30
            || addOns.some((a: unknown) => typeof a !== 'string' || !/^[a-z0-9_]{1,40}$/.test(a)))) {
            return res.status(400).json({ success: false, error: 'Danh sách tiện ích không hợp lệ' })
        }
        const dsTienIch: string[] = Array.from(new Set((addOns ?? []) as string[]))
        const soChiNhanhThem = extraBranches === undefined || extraBranches === null ? 0 : Number(extraBranches)
        if (!Number.isInteger(soChiNhanhThem) || soChiNhanhThem < 0 || soChiNhanhThem > 50) {
            return res.status(400).json({ success: false, error: 'Số chi nhánh thêm phải là số nguyên từ 0 tới 50' })
        }
        const tongThang = monthlyTotal === undefined || monthlyTotal === null ? 0 : Number(monthlyTotal)
        if (!Number.isFinite(tongThang) || tongThang < 0 || tongThang > 1_000_000_000) {
            return res.status(400).json({ success: false, error: 'Tổng tiền tháng không hợp lệ' })
        }

        // Get current plan from registry
        const storeCode = req.user?.storeCode
        if (!storeCode) return res.status(400).json({ success: false, error: 'Missing store code' })

        const store = await registryPrisma.store.findUnique({ where: { code: storeCode } }) as any
        if (!store) return res.status(404).json({ success: false, error: 'Store not found in registry' })

        // Check if there's already a pending request
        const existingPending = await (prisma as any).$queryRawUnsafe(`
            SELECT id FROM "UpgradeRequest" WHERE status = 'pending' LIMIT 1
        `).catch(() => [])
        if (existingPending?.length > 0) {
            return res.status(409).json({ success: false, error: 'Đã có yêu cầu nâng cấp đang chờ duyệt' })
        }

        // Get requester name
        const user = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { name: true } })

        // Ensure table exists
        await (prisma as any).$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "UpgradeRequest" (
                "id" TEXT NOT NULL DEFAULT gen_random_uuid()::text,
                "storeCode" TEXT NOT NULL,
                "storeName" TEXT NOT NULL DEFAULT '',
                "requestedBy" TEXT NOT NULL DEFAULT '',
                "requestedByName" TEXT NOT NULL DEFAULT '',
                "currentPlan" TEXT NOT NULL DEFAULT 'full',
                "requestedPlan" TEXT NOT NULL,
                "addOns" TEXT NOT NULL DEFAULT '[]',
                "extraBranches" INTEGER NOT NULL DEFAULT 0,
                "monthlyTotal" INTEGER NOT NULL DEFAULT 0,
                "status" TEXT NOT NULL DEFAULT 'pending',
                "rejectedReason" TEXT,
                "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT "UpgradeRequest_pkey" PRIMARY KEY ("id")
            )
        `)

        const id = `upg-${Date.now()}`
        await (prisma as any).$executeRawUnsafe(`
            INSERT INTO "UpgradeRequest" ("id", "storeCode", "storeName", "requestedBy", "requestedByName", "currentPlan", "requestedPlan", "addOns", "extraBranches", "monthlyTotal", "status")
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending')
        `, id, storeCode, store.name || '', req.user!.userId, user?.name || '',
            store.plan || 'full', requestedPlan,
            JSON.stringify(dsTienIch), soChiNhanhThem, Math.round(tongThang)
        )

        cacheDel(`${req.user?.storeSchema || 'default'}:upgradeRequests:*`).catch(() => {})
        res.status(201).json({
            success: true,
            data: { id, status: 'pending' },
            message: 'Yêu cầu nâng cấp đã được gửi, vui lòng chờ superadmin duyệt',
        })
    } catch (err) {
        console.error('Create upgrade request error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── GET /api/upgrade-requests — List my store's upgrade requests ───────────
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        /* KHÔNG đệm (03/12/2026): bản đệm 5 phút không được xoá khi huỷ (DELETE) hay khi quản trị duyệt / từ chối
         * (admin.ts) ⇒ chủ shop thấy yêu cầu vẫn «chờ duyệt» tới 5 phút sau khi đã xong, bấm gửi lại thì bị 409. */
        const prisma = req.storePrisma!

        // Ensure table exists first
        await (prisma as any).$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "UpgradeRequest" (
                "id" TEXT NOT NULL DEFAULT gen_random_uuid()::text,
                "storeCode" TEXT NOT NULL,
                "storeName" TEXT NOT NULL DEFAULT '',
                "requestedBy" TEXT NOT NULL DEFAULT '',
                "requestedByName" TEXT NOT NULL DEFAULT '',
                "currentPlan" TEXT NOT NULL DEFAULT 'full',
                "requestedPlan" TEXT NOT NULL,
                "addOns" TEXT NOT NULL DEFAULT '[]',
                "extraBranches" INTEGER NOT NULL DEFAULT 0,
                "monthlyTotal" INTEGER NOT NULL DEFAULT 0,
                "status" TEXT NOT NULL DEFAULT 'pending',
                "rejectedReason" TEXT,
                "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT "UpgradeRequest_pkey" PRIMARY KEY ("id")
            )
        `).catch(() => { })

        // Đọc lỗi thì báo lỗi — trước đây `.catch(() => [])` ⇒ giao diện nói «chưa có yêu cầu nào» khi thật ra là không đọc được.
        const requests = await (prisma as any).$queryRawUnsafe(`
            SELECT * FROM "UpgradeRequest" ORDER BY "createdAt" DESC
        `)
        res.json({ success: true, data: requests || [] })
    } catch (err) {
        console.error('List upgrade requests error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── DELETE /api/upgrade-requests/:id — Cancel pending request ──────────────
router.delete('/:id', authMiddleware, CHU_CUA_HANG, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const id = req.params.id

        const soXoa = await (prisma as any).$executeRawUnsafe(`
            DELETE FROM "UpgradeRequest" WHERE "id" = $1 AND "status" = 'pending'
        `, id)
        // Trước đây luôn báo «đã huỷ» — kể cả khi yêu cầu vừa được duyệt (không còn 'pending' ⇒ không xoá gì).
        if (!soXoa) {
            return res.status(409).json({ success: false, error: 'Yêu cầu này không còn chờ duyệt (đã được duyệt, từ chối hoặc huỷ trước đó) — tải lại để xem' })
        }

        res.json({ success: true, message: 'Đã hủy yêu cầu nâng cấp' })
    } catch (err) {
        console.error('Cancel upgrade request error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

export default router
