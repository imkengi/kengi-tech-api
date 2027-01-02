import { Router, Request, Response, NextFunction } from 'express'
import crypto from 'crypto'
import jwt from 'jsonwebtoken'
import { errMsg } from '../lib/errorResponse'
import { registryPrisma, getStorePrisma, dropStoreSchema, dropBranchSchema, taoBangTuSqlDungSan, thongKeClientStore, mapWithConcurrency, syncBranchSchemaTables, dangGiuClient, traClient, giuClient } from '../lib/prisma'
import { chupBoNho, dinhBoNho } from '../lib/canhBoNho'
import { thongKeBoDemTrongMay } from '../lib/cache'
import { chayTheoDot } from '../lib/poolGuard'
import { khoHuHong } from '../lib/warehouseHelper'
import { maHoa, coKhoaVault } from '../lib/maHoaKhoa'
import { computeOrderProfits } from '../lib/onlineOrderProfit'
import { invalidateStoreStatus } from '../lib/storeStatusCache'
import { thongKeHopThu, tuKiemHopThu, chayLaiPushHong } from '../services/hopThuWebhook'
import { thongKeGom } from '../services/gomTinShopee'
import { xemKhoaViec } from '../lib/khoaViecNen'
import { doiMay } from '../lib/doiMay'
import { trangThaiDuongRa } from '../lib/goiSan'
import { moTaLoi } from '../lib/gomLoi'
import { apLocTon, lapBaoCaoTonKho } from '../lib/tonKho'
import { canhWebhookKiotViet } from '../cron/kiotvietWebhookWatchdog'
import { quetHoaDonXmlEmail } from '../services/hoaDonXmlEmail'
import { chonThiGiac } from '../lib/tarotAi'

import * as xm2b from '../lib/xacMinh2BuocAdmin'
import { SQL_TAO_BANG_PILOT } from '../lib/shopeePilot'
import { SQL_TAO_BANG_FB_PILOT } from '../lib/facebookPilot'
import { SQL_TAO_BANG_ADS_PILOT } from '../lib/facebookAdsPilot'
import { SQL_TAO_BANG_TIKTOK_PILOT } from '../lib/tiktokPilot'
import { SQL_TAO_BANG_LAZADA_PILOT } from '../lib/lazadaPilot'
import { xoaDemTienIch } from '../lib/tienIchCuaHang'
import { duyetYeuCauNangCap, xemTruocDuyet } from '../lib/duyetNangCap'
import adminTinhNangRoutes from './adminTinhNang'
import { SQL_CHI_MUC_FLASH_SALE } from './flashSales'
import { CHON_NHAN_VIEN_AN_TOAN } from '../lib/nhanVienAnToan'
import { docThongTinPhapLy, luuThongTinPhapLy, chuanHoaThongTin } from '../lib/thongTinPhapLy'
import { laLoiTikTokGioiHan } from '../lib/congTaiChinhTikTok'
import { gomPhieuNhapTrung } from '../lib/cungToHoaDon'

const router = Router()

// ─── Admin Auth ─────────────────────────────────────────────────────────────
// 2 lối vào:
//  1. x-admin-key (script/cron/CLI — key ở Secret Manager open-retail-admin-key)
//  2. Bearer JWT scope 'admin-panel' — cấp bởi POST /admin/login/xac-minh cho trang
//     kengi.vn/admin. User/pass so SERVER-SIDE (env ADMIN_PANEL_*), KHÔNG còn
//     bake NEXT_PUBLIC_ADMIN_* vào bundle FE công khai (lộ key).
//     29/09/2026: LUÔN hai bước — mật khẩu rồi mã Google Authenticator
//     (lib/xacMinh2BuocAdmin.ts). Token thiếu dấu `mfa` (cấp trước ngày này) bị từ chối.
const ADMIN_KEY = process.env.ADMIN_KEY
if (!ADMIN_KEY) {
    console.warn('⚠️ ADMIN_KEY not configured — admin routes will reject all requests')
}
const JWT_SECRET = process.env.JWT_SECRET || ''
const PANEL_USER = process.env.ADMIN_PANEL_USER || 'superadmin'
const PANEL_PASS = process.env.ADMIN_PANEL_PASS || ''
const PANEL_SCOPE = 'admin-panel'

function safeEqual(a: string, b: string): boolean {
    const ab = Buffer.from(a)
    const bb = Buffer.from(b)
    if (ab.length !== bb.length) return false
    return crypto.timingSafeEqual(ab, bb)
}

// POST /admin/login — PHẢI đứng trước router.use(adminKeyAuth)
router.post('/login', async (req: Request, res: Response) => {
    if (!PANEL_PASS || !JWT_SECRET) {
        res.status(503).json({ success: false, error: 'Admin panel login chưa cấu hình (ADMIN_PANEL_PASS/JWT_SECRET)' })
        return
    }
    const { username, password } = req.body || {}
    if (
        typeof username !== 'string' || typeof password !== 'string' ||
        !safeEqual(username, PANEL_USER) || !safeEqual(password, PANEL_PASS)
    ) {
        // Fail chậm để hạn chế brute-force
        await new Promise((r) => setTimeout(r, 800))
        res.status(401).json({ success: false, error: 'Sai tài khoản hoặc mật khẩu' })
        return
    }
    // Mật khẩu đúng KHÔNG còn cấp token — luôn qua bước 2 (Google Authenticator).
    try {
        const phut = await xm2b.phutConKhoa()
        if (phut > 0) {
            res.status(429).json({ success: false, error: `Nhập sai mã quá nhiều lần — tạm khoá đăng nhập admin ${phut} phút` })
            return
        }
        res.json({ success: true, data: await xm2b.moPhien(String(req.ip || ''), PANEL_USER) })
    } catch (e) {
        console.error('[admin-login] mở phiên xác minh 2 bước:', e)
        res.status(500).json({ success: false, error: `Không mở được bước xác minh: ${moTaLoi(e)}` })
    }
})

// POST /admin/login/xac-minh {maPhien, ma} — bước 2: mã 6 số trong Google Authenticator
router.post('/login/xac-minh', async (req: Request, res: Response) => {
    if (!JWT_SECRET) {
        res.status(503).json({ success: false, error: 'Admin panel login chưa cấu hình (JWT_SECRET)' })
        return
    }
    try {
        const { maPhien, ma } = req.body || {}
        const kq = await xm2b.xacMinh(String(maPhien || ''), String(ma || ''))
        if (!kq.ok) {
            res.status(kq.ma).json({ success: false, error: kq.loi })
            return
        }
        const token = jwt.sign({ scope: PANEL_SCOPE, username: PANEL_USER, mfa: true }, JWT_SECRET, { expiresIn: '12h' })
        res.json({ success: true, data: { token, expiresInSeconds: 12 * 3600, vuaThietLap: kq.vuaThietLap } })
    } catch (e) {
        console.error('[admin-login] xác minh 2 bước:', e)
        res.status(500).json({ success: false, error: `Không kiểm được mã: ${moTaLoi(e)}` })
    }
})

function adminKeyAuth(req: Request, res: Response, next: NextFunction): void {
    // Lối 1: static key
    const key = req.headers['x-admin-key'] as string
    if (ADMIN_KEY && key && safeEqual(key, ADMIN_KEY)) return next()

    // Lối 2: JWT admin-panel từ /admin/login
    const auth = req.headers.authorization
    if (auth && auth.startsWith('Bearer ') && JWT_SECRET) {
        try {
            const payload = jwt.verify(auth.slice(7), JWT_SECRET, { algorithms: ['HS256'] }) as any
            // Chỉ token đã qua bước 2 (mfa) — token mật-khẩu-không cấp trước 29/09 hết hiệu lực
            if (payload?.scope === PANEL_SCOPE && payload?.mfa === true) return next()
        } catch { /* sai/hết hạn → 403 bên dưới */ }
    }

    if (!ADMIN_KEY && !JWT_SECRET) {
        res.status(503).json({ success: false, error: 'Admin API not configured' })
        return
    }
    res.status(403).json({ success: false, error: 'Unauthorized' })
}

router.use(adminKeyAuth)

// Công tắc tính năng theo cửa hàng (14/12/2026) — GET /admin/tinh-nang, PUT /admin/stores/:id/tinh-nang. Đứng SAU adminKeyAuth.
router.use(adminTinhNangRoutes)

// GET /admin/xac-minh-2-buoc — đã bật chưa, bật từ lúc nào (KHÔNG bao giờ trả khoá)
router.get('/xac-minh-2-buoc', async (_req: Request, res: Response) => {
    try {
        res.json({ success: true, data: await xm2b.trangThai() })
    } catch (e) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})

// POST /admin/xac-minh-2-buoc/dat-lai — mất điện thoại: xoá khoá, lần đăng nhập sau quét QR lại.
// CHỈ lối x-admin-key (Secret Manager) — phiên đăng nhập trang admin không tự đặt lại được.
router.post('/xac-minh-2-buoc/dat-lai', async (req: Request, res: Response) => {
    const key = req.headers['x-admin-key'] as string
    if (!ADMIN_KEY || !key || !safeEqual(key, ADMIN_KEY)) {
        res.status(403).json({ success: false, error: 'Chỉ đặt lại được bằng khoá quản trị (x-admin-key)' })
        return
    }
    try {
        res.json({ success: true, data: await xm2b.datLai() })
    } catch (e) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})

// POST /admin/xac-minh-2-buoc/tu-kiem — chạy đúng các câu SQL + hàm xacMinh của luồng thật trên
// khoá thử 'tu-kiem' rồi dọn; KHÔNG đụng khoá thật, không trả khoá bí mật. CHỈ x-admin-key.
router.post('/xac-minh-2-buoc/tu-kiem', async (req: Request, res: Response) => {
    const key = req.headers['x-admin-key'] as string
    if (!ADMIN_KEY || !key || !safeEqual(key, ADMIN_KEY)) {
        res.status(403).json({ success: false, error: 'Chỉ chạy được bằng khoá quản trị (x-admin-key)' })
        return
    }
    try {
        res.json({ success: true, data: await xm2b.tuKiem() })
    } catch (e) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})

// Use registryPrisma for cross-store operations
const prisma = registryPrisma

// ─── GET /admin/stats ─────────────────────────────────────────────────────────
router.get('/stats', async (_req: Request, res: Response) => {
    try {
        const now = new Date()
        const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1)

        const [totalStores, activeStores, suspendedStores, newStoresThisMonth, allStores] = await chayTheoDot([
            () => prisma.store.count(),
            () => prisma.store.count({ where: { status: 'active' } }),
            () => prisma.store.count({ where: { status: { in: ['suspended', 'inactive'] } } }),
            () => prisma.store.count({ where: { createdAt: { gte: startOfMonth } } }),
            () => prisma.store.findMany({ select: { schema: true } }),
        ])

        // Count users + branches across all store schemas
        let totalUsers = 0
        let totalBranches = 0
        await Promise.all(allStores.map(async (s) => {
            try {
                const sp = getStorePrisma(s.schema)
                const [uCount, bCount] = await Promise.all([
                    sp.user.count(),
                    sp.branch.count(),
                ])
                totalUsers += uCount
                totalBranches += bCount
            } catch { /* skip schemas not initialized */ }
        }))

        res.json({ success: true, data: { totalStores, activeStores, suspendedStores, newStoresThisMonth, totalUsers, totalBranches } })
    } catch (err) {
        console.error('Admin stats error:', err)
        res.status(500).json({ success: false, error: 'Internal server error', detail: (err as any)?.message || String(err) })
    }
})

// ─── GET /admin/stores ─────────────────────────────────────────────────────────
router.get('/stores', async (req: Request, res: Response) => {
    try {
        const search = (req.query.search as string) || ''
        const status = (req.query.status as string) || 'all'
        const page = Math.max(1, parseInt(req.query.page as string) || 1)
        const pageSize = Math.min(100, parseInt(req.query.pageSize as string) || 20)
        const skip = (page - 1) * pageSize

        const where: any = {}
        if (status && status !== 'all') where.status = status
        if (search) {
            where.OR = [
                { name: { contains: search, mode: 'insensitive' } },
                { code: { contains: search, mode: 'insensitive' } },
            ]
        }

        const [rawItems, total] = await Promise.all([
            prisma.store.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: pageSize }),
            prisma.store.count({ where }),
        ])

        // Enrich each store with branchCount + userCount + storageUsed from its schema
        const items = await Promise.all(rawItems.map(async (store) => {
            let branchCount = 0
            let userCount = 0
            let branches: any[] = []
            let storageUsed = 0
            try {
                const sp = getStorePrisma(store.schema)
                const [bList, uCount, storageAgg] = await Promise.all([
                    sp.branch.findMany({ select: { id: true, name: true, code: true, status: true }, take: 10 }),
                    sp.user.count(),
                    (sp as any).storageFile.aggregate({ _sum: { size: true }, _count: true }).catch(() => ({ _sum: { size: 0 }, _count: 0 })),
                ])
                branches = bList
                branchCount = bList.length
                userCount = uCount
                storageUsed = storageAgg?._sum?.size || 0
            } catch { /* schema not initialized yet */ }
            return { ...store, branchCount, userCount, branches, storageUsed }
        }))

        res.json({ success: true, data: { items, total, page, pageSize } })
    } catch (err) {
        console.error('Admin list stores error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})


// ─── GET /admin/stores/:id ─────────────────────────────────────────────────────
router.get('/stores/:id', async (req: Request, res: Response) => {
    try {
        const store = await prisma.store.findUnique({ where: { id: String(req.params.id) } })
        if (!store) return res.status(404).json({ success: false, error: 'Cửa hàng không tồn tại' })

        // Get user count + branches from store schema
        const storePrisma = getStorePrisma(store.schema)
        const [users, branches] = await Promise.all([
            storePrisma.user.findMany({ select: { id: true, name: true, email: true, role: true, employeeStatus: true, isLocked: true, createdAt: true } }),
            storePrisma.branch.findMany({ select: { id: true, name: true, code: true, status: true, address: true } }),
        ])

        /* DUNG LƯỢNG THẬT CỦA CỬA HÀNG (12/09/2026, chủ shop: "xem được từng store đang
         * lưu trữ data khoảng bao nhiêu").
         *
         * Hai phần tách riêng vì chúng nằm hai nơi và tính tiền khác nhau:
         *  • dbByte  — schema Postgres của cửa hàng: pg_total_relation_size gộp cả chỉ mục
         *              và TOAST, tức đúng chỗ đĩa bị chiếm, không phải ước lượng theo số dòng.
         *  • fileByte — tệp trong Kho lưu trữ (bảng StorageFile), là số trang danh sách
         *              đang hiển thị và dùng để tính phí vượt 500 MB.
         * soDong lấy từ reltuples nên là SỐ ƯỚC TÍNH của Postgres (cập nhật sau ANALYZE),
         * chỉ để biết bảng nào phình — đừng dùng làm số liệu nghiệp vụ.
         * Ép ::float8 vì bigint của Postgres sang JSON là BigInt, JSON.stringify sẽ ném lỗi. */
        let dungLuong: any = null
        try {
            const bang: any[] = await registryPrisma.$queryRawUnsafe(
                `SELECT c.relname AS ten,
                        pg_total_relation_size(c.oid)::float8 AS byte,
                        GREATEST(c.reltuples, 0)::float8 AS "soDongUocTinh"
                   FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = $1 AND c.relkind = 'r'
                  ORDER BY pg_total_relation_size(c.oid) DESC`, store.schema)
            const dbByte = bang.reduce((t, r) => t + Number(r.byte || 0), 0)
            const tep: any = await (storePrisma as any).storageFile
                .aggregate({ _sum: { size: true }, _count: true }).catch(() => null)
            const fileByte = Number(tep?._sum?.size || 0)
            dungLuong = {
                dbByte,
                fileByte,
                tongByte: dbByte + fileByte,
                soTep: Number(tep?._count || 0),
                soBang: bang.length,
                bangLon: bang.slice(0, 8).map(r => ({
                    ten: r.ten, byte: Number(r.byte || 0), soDongUocTinh: Math.round(Number(r.soDongUocTinh || 0)),
                })),
            }
        } catch (e: any) {
            // Đọc hỏng thì NÓI RA, đừng trả 0 — "không đo được" khác "cửa hàng trống"
            dungLuong = { loi: String(e?.message || e).slice(0, 200) }
        }

        /* ĐẾM DỮ LIỆU CỬA HÀNG (12/09/2026, chủ shop: "hiện tổng cộng bao nhiêu khách
         * hàng, NCC và mã hàng"). TUẦN TỰ, không Promise.all: pool prod = 1, bắn song
         * song là tự xếp hàng rồi cạn kết nối. Đếm hỏng thì để null và nói ra ở `loi`
         * — "không đọc được" phải khác "bằng 0". */
        const soLieu: any = {}
        for (const [ten, dem] of [
            ['khachHang', () => storePrisma.customer.count()],
            ['nhaCungCap', () => (storePrisma as any).supplier.count()],
            ['maHang', () => storePrisma.product.count()],
            ['giaoDich', () => storePrisma.transaction.count()],
            ['donSan', () => (storePrisma as any).onlineOrder.count()],
        ] as Array<[string, () => Promise<number>]>) {
            try { soLieu[ten] = await dem() } catch (e: any) { soLieu[ten] = null; soLieu.loi = `${soLieu.loi ? soLieu.loi + '; ' : ''}${ten}: ${String(e?.message || e).slice(0, 80)}` }
        }

        res.json({ success: true, data: { ...store, users, branches, dungLuong, soLieu } })
    } catch (err) {
        console.error('Admin store detail error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── PUT /admin/stores/:id/status ──────────────────────────────────────────────
router.put('/stores/:id/status', async (req: Request, res: Response) => {
    try {
        const { status } = req.body
        if (!['active', 'inactive', 'suspended'].includes(status)) {
            return res.status(400).json({ success: false, error: 'Trạng thái không hợp lệ' })
        }
        const store = await prisma.store.findUnique({ where: { id: String(req.params.id) } })
        if (!store) return res.status(404).json({ success: false, error: 'Cửa hàng không tồn tại' })

        const updated = await prisma.store.update({ where: { id: String(req.params.id) }, data: { status } })
        invalidateStoreStatus(store.id)
        console.log(`[Admin] Store ${store.code} status → ${status}`)

        // Force-logout all users when store is suspended
        if (status === 'suspended' || status === 'inactive') {
            try {
                const result = await (prisma as any).$executeRawUnsafe(
                    `DELETE FROM "public"."RefreshToken" WHERE "storeId" = $1`, store.id
                )
                console.log(`[Admin] Purged refresh tokens for store ${store.code}: ${result} deleted`)
            } catch (err) {
                console.error('Failed to purge refresh tokens:', err)
            }
        }

        res.json({ success: true, data: updated })
    } catch (err) {
        console.error('Admin update status error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── PUT /admin/stores/:id/plan ───────────────────────────────────────────────
router.put('/stores/:id/plan', async (req: Request, res: Response) => {
    try {
        const { plan, addOns, extraBranches } = req.body
        const store = await prisma.store.findUnique({ where: { id: String(req.params.id) } })
        if (!store) return res.status(404).json({ success: false, error: 'Cửa hàng không tồn tại' })

        const data: any = {}
        if (plan && ['retail', 'wholesale', 'full'].includes(plan)) data.plan = plan
        if (Array.isArray(addOns)) data.addOns = JSON.stringify(addOns)
        if (typeof extraBranches === 'number') data.extraBranches = extraBranches

        const updated = await prisma.store.update({ where: { id: String(req.params.id) }, data })
        xoaDemTienIch(store.code)   // bật/tắt tiện ích (vd Shopee Pilot) có hiệu lực ngay trên bản máy này
        console.log(`[Admin] Store ${store.code} plan updated:`, data)
        res.json({ success: true, data: updated })
    } catch (err) {
        console.error('Admin update plan error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── DELETE /admin/stores/:id ──────────────────────────────────────────────────
router.delete('/stores/:id', async (req: Request, res: Response) => {
    try {
        const store = await prisma.store.findUnique({ where: { id: String(req.params.id) } })
        if (!store) return res.status(404).json({ success: false, error: 'Cửa hàng không tồn tại' })

        // Drop the store's PostgreSQL schema (cascades all tables)
        await dropStoreSchema(store.schema)
        // Delete registry entry
        await prisma.store.delete({ where: { id: store.id } })
        invalidateStoreStatus(store.id)

        console.log(`[Admin] Deleted store ${store.code} (schema: ${store.schema})`)
        res.json({ success: true, message: `Đã xóa cửa hàng "${store.name}"` })
    } catch (err) {
        console.error('Admin delete store error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── GET /admin/users — List ALL users across all stores ────────────────────
router.get('/users', async (_req: Request, res: Response) => {
    try {
        const stores = await prisma.store.findMany()
        const allUsers: any[] = []
        await mapWithConcurrency(stores, async (store) => {
            try {
                const sp = getStorePrisma(store.schema)
                // Danh sách TRẮNG (09/11/2026): trước đây `...u` của nguyên dòng User ⇒ trang admin nhận cả hash
                // mật khẩu + hạt TOTP + deviceId tin cậy của MỌI nhân viên MỌI cửa hàng. Xem lib/nhanVienAnToan.ts.
                const users = await sp.user.findMany({ select: CHON_NHAN_VIEN_AN_TOAN })
                users.forEach(u => allUsers.push({
                    ...u, storeName: store.name, storeCode: store.code, _storeSchema: store.schema,
                    branchName: (u as any).branch?.name || null
                }))
            } catch { /* schema not ready */ }
        })
        res.json({ success: true, data: allUsers })
    } catch (err) {
        console.error('Admin list users error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── PUT /admin/users/:id — Update a user ───────────────────────────────────
// Prefer ?storeId= or ?storeCode= (also accepted in body) to scope the lookup
// to a single tenant schema. Without a hint we fall back to scanning every
// store schema, which is O(stores) and gets slower as the registry grows —
// log a warning so this shows up in metrics until the frontend always passes
// the hint.
router.put('/users/:id', async (req: Request, res: Response) => {
    try {
        const { id } = req.params
        const { password, phone, email } = req.body
        const storeIdHint = String(req.query.storeId || req.body?.storeId || '').trim() || null
        const storeCodeHint = String(req.query.storeCode || req.body?.storeCode || '').trim() || null

        const updateUser = async (sp: any) => {
            const user = await sp.user.findUnique({ where: { id: String(id) } })
            if (!user) return false
            const data: any = {}
            if (password) {
                const bcrypt = await import('bcryptjs')
                data.password = await bcrypt.hash(password, 10)
            }
            if (phone !== undefined) data.phone = phone
            if (email !== undefined) data.email = email
            await sp.user.update({ where: { id: String(id) }, data })
            return true
        }

        // Fast path: caller scoped the request to a specific store
        if (storeIdHint || storeCodeHint) {
            const store = await prisma.store.findUnique({
                where: storeIdHint ? { id: storeIdHint } : { code: storeCodeHint! },
            })
            if (!store) return res.status(404).json({ success: false, error: 'Store not found' })
            const ok = await updateUser(getStorePrisma(store.schema))
            if (!ok) return res.status(404).json({ success: false, error: 'User not found' })
            return res.json({ success: true, message: 'Đã cập nhật' })
        }

        // Slow path: O(stores) scan — early-exit on first match
        console.warn('[Admin] PUT /users/:id called without storeId/storeCode hint — scanning all schemas')
        const stores = await prisma.store.findMany()
        for (const store of stores) {
            try {
                if (await updateUser(getStorePrisma(store.schema))) {
                    return res.json({ success: true, message: 'Đã cập nhật' })
                }
            } catch { /* skip schemas that don't have the table yet */ }
        }
        return res.status(404).json({ success: false, error: 'User not found' })
    } catch (err) {
        console.error('Admin update user error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── POST /admin/stores/:id/branches — Add a branch to a store ─────────────
router.post('/stores/:id/branches', async (req: Request, res: Response) => {
    try {
        const store = await prisma.store.findUnique({ where: { id: String(req.params.id) } })
        if (!store) return res.status(404).json({ success: false, error: 'Store not found' })
        const sp = getStorePrisma(store.schema)
        const { name, code, address, phone } = req.body
        if (!name || !code) return res.status(400).json({ success: false, error: 'Tên và mã bắt buộc' })
        const branch = await sp.branch.create({
            data: { name, code, address: address || null, phone: phone || null, status: 'active' },
        })
        res.json({ success: true, data: branch })
    } catch (err: any) {
        if (err?.code === 'P2002') return res.status(409).json({ success: false, error: 'Mã chi nhánh đã tồn tại' })
        console.error('Admin add branch error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── PUT /admin/branches/:id — Update branch status/info ────────────────────
router.put('/branches/:id', async (req: Request, res: Response) => {
    try {
        const { id } = req.params
        const stores = await prisma.store.findMany()
        for (const store of stores) {
            try {
                const sp = getStorePrisma(store.schema)
                const branch = await sp.branch.findUnique({ where: { id: String(id) } })
                if (branch) {
                    await sp.branch.update({ where: { id: String(id) }, data: req.body })
                    return res.json({ success: true, message: 'Đã cập nhật chi nhánh' })
                }
            } catch { /* skip */ }
        }
        res.status(404).json({ success: false, error: 'Branch not found' })
    } catch (err) {
        console.error('Admin update branch error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── DELETE /admin/branches/:id — Delete a branch ───────────────────────────
router.delete('/branches/:id', async (req: Request, res: Response) => {
    try {
        const { id } = req.params
        const stores = await prisma.store.findMany()
        for (const store of stores) {
            try {
                const sp = getStorePrisma(store.schema)
                const branch = await sp.branch.findUnique({ where: { id: String(id) } })
                if (branch) {
                    await sp.branch.delete({ where: { id: String(id) } })
                    return res.json({ success: true, message: 'Đã xóa chi nhánh' })
                }
            } catch { /* skip */ }
        }
        res.status(404).json({ success: false, error: 'Branch not found' })
    } catch (err) {
        console.error('Admin delete branch error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── GET /admin/branch-requests — List ALL branch requests (cross-schema) ───
router.get('/branch-requests', async (req: Request, res: Response) => {
    try {
        const statusFilter = (req.query.status as string) || 'all'
        const stores = await prisma.store.findMany()
        const allRequests: any[] = []
        await mapWithConcurrency(stores, async (store) => {
            try {
                const sp = getStorePrisma(store.schema)
                const rows: any[] = await (sp as any).$queryRawUnsafe(
                    `SELECT * FROM "BranchRequest" ${statusFilter !== 'all' ? `WHERE "status" = $1` : ''} ORDER BY "createdAt" DESC`,
                    ...(statusFilter === 'all' ? [] : [statusFilter])
                ).catch(() => [])
                rows.forEach(r => allRequests.push({ ...r, storeName: store.name, storeCode: store.code, _storeSchema: store.schema }))
            } catch { /* table might not exist */ }
        })
        allRequests.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
        res.json({ success: true, data: allRequests })
    } catch (err) {
        console.error('Admin list branch requests error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── PUT /admin/branch-requests/:id/approve ─────────────────────────────────
router.put('/branch-requests/:id/approve', async (req: Request, res: Response) => {
    try {
        const { id } = req.params
        const stores = await prisma.store.findMany()
        for (const store of stores) {
            try {
                const sp = getStorePrisma(store.schema)
                const rows: any[] = await (sp as any).$queryRawUnsafe(`SELECT * FROM "BranchRequest" WHERE "id" = $1`, id)
                if (rows.length > 0) {
                    const request = rows[0]
                    // Update status
                    await (sp as any).$executeRawUnsafe(`UPDATE "BranchRequest" SET "status" = 'approved', "updatedAt" = NOW() WHERE "id" = $1`, id)
                    // Create the branch
                    await sp.branch.create({
                        data: {
                            name: request.branchName || request.name || 'Chi nhánh mới',
                            code: request.branchCode || request.code || `${store.code}-CN${Date.now()}`,
                            address: request.address || null,
                            phone: request.phone || null,
                            status: 'active',
                        },
                    })
                    // Notify
                    try {
                        await sp.notification.create({
                            data: { title: '✅ Yêu cầu mở chi nhánh đã được duyệt', message: `Chi nhánh "${request.branchName || request.name}" đã được tạo.`, type: 'success' },
                        })
                    } catch { /* notification table might not exist */ }
                    return res.json({ success: true, message: 'Đã duyệt và tạo chi nhánh' })
                }
            } catch { /* skip */ }
        }
        res.status(404).json({ success: false, error: 'Request not found' })
    } catch (err) {
        console.error('Admin approve branch request error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── PUT /admin/branch-requests/:id/reject ──────────────────────────────────
router.put('/branch-requests/:id/reject', async (req: Request, res: Response) => {
    try {
        const { id } = req.params
        const { reason } = req.body
        const stores = await prisma.store.findMany()
        for (const store of stores) {
            try {
                const sp = getStorePrisma(store.schema)
                const rows: any[] = await (sp as any).$queryRawUnsafe(`SELECT * FROM "BranchRequest" WHERE "id" = $1`, id)
                if (rows.length > 0) {
                    await (sp as any).$executeRawUnsafe(
                        `UPDATE "BranchRequest" SET "status" = 'rejected', "rejectedReason" = $1, "updatedAt" = NOW() WHERE "id" = $2`,
                        reason || '', id
                    )
                    try {
                        await sp.notification.create({
                            data: { title: '❌ Yêu cầu mở chi nhánh bị từ chối', message: `Yêu cầu mở chi nhánh đã bị từ chối.${reason ? ` Lý do: ${reason}` : ''}`, type: 'warning' },
                        })
                    } catch { /* skip */ }
                    return res.json({ success: true, message: 'Đã từ chối' })
                }
            } catch { /* skip */ }
        }
        res.status(404).json({ success: false, error: 'Request not found' })
    } catch (err) {
        console.error('Admin reject branch request error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── GET /admin/branch-delete-requests — List ALL branch delete requests ────
router.get('/branch-delete-requests', async (req: Request, res: Response) => {
    try {
        const statusFilter = (req.query.status as string) || 'all'
        const stores = await prisma.store.findMany()
        const allRequests: any[] = []
        await mapWithConcurrency(stores, async (store) => {
            try {
                const sp = getStorePrisma(store.schema)
                const rows: any[] = await (sp as any).$queryRawUnsafe(
                    `SELECT * FROM "BranchDeleteRequest" ${statusFilter !== 'all' ? `WHERE "status" = $1` : ''} ORDER BY "createdAt" DESC`,
                    ...(statusFilter === 'all' ? [] : [statusFilter])
                ).catch(() => [])
                rows.forEach(r => allRequests.push({ ...r, storeName: store.name, storeCode: store.code, _storeSchema: store.schema }))
            } catch { /* table might not exist */ }
        })
        allRequests.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
        res.json({ success: true, data: allRequests })
    } catch (err) {
        console.error('Admin list branch delete requests error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── PUT /admin/branch-delete-requests/:id/approve ──────────────────────────
router.put('/branch-delete-requests/:id/approve', async (req: Request, res: Response) => {
    try {
        const { id } = req.params
        const stores = await prisma.store.findMany()
        for (const store of stores) {
            try {
                const sp = getStorePrisma(store.schema)
                const rows: any[] = await (sp as any).$queryRawUnsafe(`SELECT * FROM "BranchDeleteRequest" WHERE "id" = $1`, id)
                if (rows.length > 0) {
                    const request = rows[0]
                    /* KHÔNG XOÁ CỨNG nữa (06/12/2026). Bản cũ `branch.delete` rồi nuốt lỗi, đánh dấu "đã duyệt" dù xoá hỏng:
                     *   - kho + tồn của chi nhánh bị bỏ lại (Warehouse không có khoá ngoại tới Branch) — tồn vẫn nằm trong
                     *     Product.stock, đẩy lên sàn, nhưng không ai bán / chuyển / kiểm được nữa;
                     *   - nhân viên của chi nhánh mất gán (khoá ngoại User.branchId) ⇒ thành người "chưa gán chi nhánh" ⇒
                     *     getBranchFilter trả {} ⇒ THẤY DỮ LIỆU MỌI CHI NHÁNH.
                     * Nay: còn tồn hoặc còn nhân viên ⇒ từ chối, nói rõ còn gì; sạch ⇒ chuyển 'inactive' (ẩn khỏi mọi danh
                     * sách, phiếu cũ vẫn trỏ đúng chi nhánh). Đọc hỏng ⇒ KHÔNG duyệt (không đọc được ≠ không còn gì). */
                    const cnId = request.branchId ? String(request.branchId) : ''
                    try {
                        if (cnId) {
                            const cn = await sp.branch.findUnique({ where: { id: cnId }, select: { id: true, isMainBranch: true } })
                            if (cn?.isMainBranch) return res.status(409).json({ success: false, error: 'Không xoá được chi nhánh chính' })
                            if (cn) {
                                const ton: any[] = await (sp as any).$queryRawUnsafe(
                                    `SELECT COUNT(*)::int AS n FROM "WarehouseStock" ws JOIN "Warehouse" w ON w.id = ws."warehouseId" WHERE w."branchId" = $1 AND ws.quantity <> 0`,
                                    cnId,
                                )
                                const soMa = Number(ton?.[0]?.n) || 0
                                const soNguoi = await sp.user.count({ where: { branchId: cnId } })
                                if (soMa > 0 || soNguoi > 0) {
                                    const conLai = [
                                        soMa > 0 ? `${soMa} mã hàng còn tồn trong kho của chi nhánh (đưa tồn về 0 trước)` : '',
                                        soNguoi > 0 ? `${soNguoi} nhân viên còn gán chi nhánh này (chuyển sang chi nhánh khác trước)` : '',
                                    ].filter(Boolean).join('; ')
                                    return res.status(409).json({ success: false, error: `Chưa xoá được chi nhánh: ${conLai}` })
                                }
                                await sp.branch.update({ where: { id: cnId }, data: { status: 'inactive' } })
                                await (sp as any).warehouse.updateMany({ where: { branchId: cnId }, data: { isActive: false } })
                            }
                        }
                    } catch (e: any) {
                        console.error('Admin approve branch delete — soát/ngừng chi nhánh hỏng:', e?.message || e)
                        return res.status(500).json({ success: false, error: 'Không soát được tồn kho / nhân viên của chi nhánh — CHƯA duyệt, thử lại sau' })
                    }
                    await (sp as any).$executeRawUnsafe(`UPDATE "BranchDeleteRequest" SET "status" = 'approved', "updatedAt" = NOW() WHERE "id" = $1`, id)
                    try {
                        await sp.notification.create({
                            data: { title: '✅ Yêu cầu xóa chi nhánh đã được duyệt', message: `Chi nhánh "${request.branchName || ''}" đã ngừng hoạt động (lịch sử phiếu giữ nguyên).`, type: 'success' },
                        })
                    } catch { /* skip */ }
                    return res.json({ success: true, message: 'Đã duyệt — chi nhánh chuyển sang ngừng hoạt động, lịch sử phiếu giữ nguyên' })
                }
            } catch { /* skip */ }
        }
        res.status(404).json({ success: false, error: 'Request not found' })
    } catch (err) {
        console.error('Admin approve branch delete request error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── PUT /admin/branch-delete-requests/:id/reject ───────────────────────────
router.put('/branch-delete-requests/:id/reject', async (req: Request, res: Response) => {
    try {
        const { id } = req.params
        const { reason } = req.body
        const stores = await prisma.store.findMany()
        for (const store of stores) {
            try {
                const sp = getStorePrisma(store.schema)
                const rows: any[] = await (sp as any).$queryRawUnsafe(`SELECT * FROM "BranchDeleteRequest" WHERE "id" = $1`, id)
                if (rows.length > 0) {
                    await (sp as any).$executeRawUnsafe(
                        `UPDATE "BranchDeleteRequest" SET "status" = 'rejected', "rejectedReason" = $1, "updatedAt" = NOW() WHERE "id" = $2`,
                        reason || '', id
                    )
                    try {
                        await sp.notification.create({
                            data: { title: '❌ Yêu cầu xóa chi nhánh bị từ chối', message: `Yêu cầu xóa chi nhánh đã bị từ chối.${reason ? ` Lý do: ${reason}` : ''}`, type: 'warning' },
                        })
                    } catch { /* skip */ }
                    return res.json({ success: true, message: 'Đã từ chối' })
                }
            } catch { /* skip */ }
        }
        res.status(404).json({ success: false, error: 'Request not found' })
    } catch (err) {
        console.error('Admin reject branch delete request error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── POST /admin/reset-db — Wipe all data (DEVELOPMENT ONLY) ────────────────
if (process.env.NODE_ENV === 'development') {
    router.post('/reset-db', async (_req: Request, res: Response) => {
        try {
            console.log('⚠️ RESET DB: Deleting all stores and their schemas...')
            const stores = await prisma.store.findMany()
            for (const store of stores) {
                try {
                    await dropStoreSchema(store.schema)
                    console.log(`  🗑️ Dropped: ${store.schema}`)
                } catch { }
            }
            await prisma.store.deleteMany({})
            console.log('✅ All stores deleted')
            res.json({ success: true, message: 'Database reset complete', deleted: stores.length })
        } catch (err: any) {
            console.error('Reset DB error:', err)
            res.status(500).json({ success: false, error: errMsg(err, 'Reset failed') })
        }
    })
} else {
    router.post('/reset-db', (_req: Request, res: Response) => {
        res.status(403).json({ success: false, error: 'This endpoint is disabled in production' })
    })
}

// ─── POST /admin/sync-schemas — prisma db push for every branch schema ───────
// Brings ALL existing branch schemas up to date with schema-store.prisma
// (new tables like ChartOfAccount, new columns like FixedAsset.residualValue).
// Body (optional): { schema: "branch_xxx" } to sync a single schema.
router.post('/sync-schemas', async (req: Request, res: Response) => {
    try {
        let schemas: string[]
        if (req.body?.schema) {
            schemas = [String(req.body.schema)]
        } else {
            const rows = await (prisma as any).$queryRawUnsafe(
                `SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE 'branch_%' ORDER BY schema_name`
            ) as { schema_name: string }[]
            schemas = rows.map(r => r.schema_name)
        }

        const results: { schema: string; status: string; ms: number; dropped?: string[] }[] = []
        for (const schema of schemas) {
            const t0 = Date.now()
            const dropped: string[] = []
            // db push can collide with legacy index/constraint names that drifted
            // from the Prisma naming (e.g. an index where a unique constraint is
            // expected). Drop the conflicting relation and retry — push recreates
            // it in the correct shape. Only _key/_idx names are eligible.
            let lastErr = ''
            let ok = false
            for (let attempt = 0; attempt < 6; attempt++) {
                try {
                    await syncBranchSchemaTables(schema)
                    ok = true
                    break
                } catch (e: any) {
                    lastErr = (e.stderr?.toString?.() || e.message || '')
                    const m = lastErr.match(/relation "([^"]+)" already exists/)
                    const rel = m?.[1]
                    if (!rel || !/_key$|_idx$/.test(rel) || dropped.includes(rel)) break
                    try {
                        await (prisma as any).$executeRawUnsafe(`DROP INDEX IF EXISTS "${schema}"."${rel}"`)
                    } catch {
                        // Constraint-backed index: derive the table from the name prefix
                        const table = rel.split('_')[0]
                        await (prisma as any).$executeRawUnsafe(`ALTER TABLE "${schema}"."${table}" DROP CONSTRAINT IF EXISTS "${rel}"`).catch(() => { })
                    }
                    dropped.push(rel)
                }
            }
            results.push({
                schema,
                status: ok ? 'ok' : `error: ${lastErr.slice(0, 500)}`,
                ms: Date.now() - t0,
                ...(dropped.length ? { dropped } : {}),
            })
        }

        const failed = results.filter(r => r.status !== 'ok')
        res.json({ success: failed.length === 0, synced: results.length - failed.length, failed: failed.length, results })
    } catch (err: any) {
        console.error('Sync schemas error:', err)
        res.status(500).json({ success: false, error: errMsg(err, 'Sync schemas failed') })
    }
})

// ─── POST /admin/migrate — Add new columns to registry + store schemas ───────
// ─── POST /admin/adjust-stock ────────────────────────────────────────────────
// Sửa tồn MỘT mã hàng về con số chỉ định — cho các ca dữ liệu hỏng đã điều tra
// (vd CC095 = -300 ghi thẳng từ file import có số âm, chưa từng bán/nhập).
//
// Body: { storeCode, sku, setTo, reason, apply?: true }
//   - không có apply → DRY-RUN: chỉ báo sẽ đổi gì
//   - apply → đổi Product.stock VÀ WarehouseStock[kho main mặc định] CÙNG MỘT
//     DELTA trong 1 transaction (giữ bất biến kho), ghi InventoryTransaction
//     type 'adjustment' để có dấu vết trên thẻ kho.
// KHÔNG nhận mảng — mỗi lần một mã, ép người gọi nhìn từng con số.
router.post('/adjust-stock', async (req: Request, res: Response) => {
    try {
        const { storeCode, sku, setTo, reason, apply } = req.body || {}
        const laSync = req.body?.mode === 'sync_main'
        if (!storeCode || !sku || !reason || (!laSync && !Number.isFinite(Number(setTo)))) {
            return res.status(400).json({ success: false, error: 'Cần storeCode, sku, reason (+ setTo là số, trừ mode sync_main)' })
        }
        const store = await prisma.store.findFirst({ where: { code: { equals: String(storeCode), mode: 'insensitive' } } })
        if (!store) return res.status(404).json({ success: false, error: `Không tìm thấy store "${storeCode}"` })
        const sp: any = getStorePrisma(store.schema)

        const p = await sp.product.findFirst({ where: { sku: String(sku) } })
        if (!p) return res.status(404).json({ success: false, error: `Không tìm thấy mã "${sku}" ở ${store.code}` })

        // MODE sync_main: KHÔNG đổi tồn tổng — chỉnh kho main mặc định sao cho
        // TỔNG các kho main == Product.stock (chữa lệch 1-2 đơn vị do race).
        // Phải đọc stock BÊN TRONG transaction: store đang bán thật, truyền số
        // cứng từ ngoài vào là tạo tồn ma (dry-run từng bắt được stock đổi từ
        // -650 thành -655 chỉ trong vài giờ).
        if (req.body?.mode === 'sync_main') {
            const ketQua = await sp.$transaction(async (tx: any) => {
                const now = await tx.product.findUnique({ where: { id: p.id }, select: { stock: true } })
                const mains = await tx.warehouse.findMany({
                    where: { type: 'main', isActive: true }, select: { id: true, code: true, isDefault: true, branchId: true },
                })
                const rows = await tx.warehouseStock.findMany({
                    where: { productId: p.id, warehouseId: { in: mains.map((m: any) => m.id) } },
                })
                const tong = rows.reduce((s: number, r: any) => s + r.quantity, 0)
                const lech = now.stock - tong
                const nhanhChinh2 = await tx.branch.findFirst({ where: { isMainBranch: true }, select: { id: true } }).catch(() => null)
                const dich = mains.find((m: any) => m.isDefault && (!nhanhChinh2?.id || m.branchId === nhanhChinh2.id)) || mains.find((m: any) => m.isDefault)
                if (!dich) throw new Error('Không tìm thấy kho main mặc định')
                const dong = rows.find((r: any) => r.warehouseId === dich.id)
                const ke = {
                    store: store.code, sku: p.sku, ten: p.name, mode: 'sync_main',
                    tonTong: now.stock, tongCacKhoMain: tong, lech,
                    khoChinh: dich.code, khoChinhTruoc: dong?.quantity ?? 0, khoChinhSau: (dong?.quantity ?? 0) + lech,
                }
                if (!apply || lech === 0) return { ...ke, daDoi: false }
                await tx.warehouseStock.upsert({
                    where: { warehouseId_productId: { warehouseId: dich.id, productId: p.id } },
                    create: { warehouseId: dich.id, productId: p.id, productName: p.name, productSku: p.sku, quantity: (dong?.quantity ?? 0) + lech },
                    update: { quantity: { increment: lech } },
                })
                await tx.inventoryTransaction.create({
                    data: {
                        type: 'adjustment', productId: p.id, productName: p.name, productSku: p.sku,
                        quantity: 0, reason: `Admin sync_main: ${String(reason)}`,
                        note: `kho ${dich.code} ${dong?.quantity ?? 0} → ${(dong?.quantity ?? 0) + lech} (tồn tổng ${now.stock} giữ nguyên)`,
                        userName: 'Admin (adjust-stock)',
                    },
                })
                return { ...ke, daDoi: true }
            })
            return res.json({ success: true, cheDo: apply ? (ketQua.daDoi ? 'ĐÃ ĐỒNG BỘ' : 'không lệch — không đổi gì') : 'DRY-RUN — chưa đổi gì', keHoach: ketQua })
        }

        // Kho main mặc định của CHI NHÁNH CHÍNH (đúng resolver POS dùng)
        const nhanhChinh = await sp.branch.findFirst({ where: { isMainBranch: true }, select: { id: true } }).catch(() => null)
        const kho = await sp.warehouse.findFirst({
            where: { type: 'main', isDefault: true, isActive: true, ...(nhanhChinh?.id ? { branchId: nhanhChinh.id } : {}) },
        })
        if (!kho) return res.status(500).json({ success: false, error: 'Không tìm thấy kho main mặc định — không dám đổi tồn' })

        const ws = await sp.warehouseStock.findUnique({
            where: { warehouseId_productId: { warehouseId: kho.id, productId: p.id } },
        }).catch(() => null)

        const delta = Number(setTo) - p.stock
        const keHoach = {
            store: store.code, sku: p.sku, ten: p.name,
            tonHienTai: p.stock, tonKhoChinh: ws?.quantity ?? '(chưa có dòng)',
            setTo: Number(setTo), delta,
            kho: kho.code,
            canhBaoLech: ws && ws.quantity !== p.stock ? `Kho chính (${ws.quantity}) đang LỆCH tồn tổng (${p.stock}) — sau khi đổi cả hai đều = ${Number(setTo)}` : null,
        }
        if (!apply) return res.json({ success: true, cheDo: 'DRY-RUN — chưa đổi gì', keHoach })
        if (delta === 0 && ws && ws.quantity === Number(setTo)) {
            return res.json({ success: true, cheDo: 'không cần đổi', keHoach })
        }

        await sp.$transaction(async (tx: any) => {
            await tx.product.update({ where: { id: p.id }, data: { stock: Number(setTo) } })
            // Đặt THẲNG kho chính = setTo (không cộng delta): nếu đang lệch sẵn thì
            // lần sửa này đồng thời chữa luôn độ lệch, sau đó bất biến khớp tuyệt đối.
            await tx.warehouseStock.upsert({
                where: { warehouseId_productId: { warehouseId: kho.id, productId: p.id } },
                create: { warehouseId: kho.id, productId: p.id, productName: p.name, productSku: p.sku, quantity: Number(setTo) },
                update: { quantity: Number(setTo) },
            })
            await tx.inventoryTransaction.create({
                data: {
                    type: 'adjustment', productId: p.id, productName: p.name, productSku: p.sku,
                    quantity: delta, reason: `Admin điều chỉnh: ${String(reason)}`,
                    note: `stock ${p.stock} → ${Number(setTo)} (kho ${kho.code} đặt = ${Number(setTo)})`,
                    userName: 'Admin (adjust-stock)',
                },
            })
        })
        res.json({ success: true, cheDo: 'ĐÃ ÁP DỤNG', keHoach })
    } catch (err: any) {
        console.error('[admin] adjust-stock:', err?.message)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

// ─── POST /admin/cleanup-orphan-warehouses ───────────────────────────────────
// Dọn "kho chính mồ côi": kho type=main, isDefault=true, branchId=NULL do bước
// boot-seed lúc tạo store sinh ra. Khi chi nhánh chính đã có kho main riêng thì
// kho mồ côi này KHÔNG bao giờ được resolver chọn (xem getOrCreateDefaultWarehouse)
// nên nằm im — nhưng là mìn: nếu kho thật bị xoá/bỏ cờ mặc định, chi nhánh chính
// sẽ "nhận" kho rỗng này và tồn trông như bốc hơi.
//
// MẶC ĐỊNH CHỈ CHẠY THỬ (dry-run). Body:
//   { storeCode?, apply?: true, hard?: true }
//   - không có apply  → chỉ báo cáo, không đụng dữ liệu
//   - apply           → BỎ CỜ mặc định + ngưng hoạt động (đảo ngược được)
//   - apply + hard    → XOÁ HẲN, chỉ khi kho rỗng và không bị tham chiếu
//
// Ưu tiên vô hiệu hoá thay vì xoá: StockTransfer/SalesTrip trỏ tới Warehouse
// KHÔNG có onDelete cascade → xoá cứng sẽ vỡ khoá ngoại nếu lỡ có tham chiếu.
// ─── GET /admin/warehouse-stock?storeCode= ──────────────────────────────────
/**
 * CHỈ ĐỌC: tồn của TỪNG kho, kèm chi nhánh nào đang giữ nó.
 *
 * Có route này vì khi đi soi cặp kho trùng ở HUTI (10/08/2026) không có cách
 * nào nhìn được kho nào ôm hàng thật, kho nào rỗng — mà đó là câu hỏi bắt buộc
 * phải trả lời TRƯỚC khi gộp hay xoá kho.
 */
router.get('/warehouse-stock', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || '').trim()
        if (!storeCode) return res.status(400).json({ success: false, error: 'Thiếu storeCode' })
        const store = await prisma.store.findFirst({
            where: { code: { equals: storeCode, mode: 'insensitive' } },
            select: { code: true, name: true, schema: true },
        })
        if (!store) return res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' })

        const sp: any = getStorePrisma(store.schema)
        const [khos, branches] = await Promise.all([
            sp.warehouse.findMany({
                select: {
                    id: true, code: true, name: true, type: true,
                    isDefault: true, isActive: true, branchId: true, vehicleId: true,
                },
                orderBy: [{ type: 'asc' }, { code: 'asc' }],
            }),
            sp.branch.findMany({ select: { id: true, code: true, name: true, isMainBranch: true } }).catch(() => []),
        ])
        const tenChiNhanh: Record<string, string> = {}
        for (const b of branches) tenChiNhanh[b.id] = `${b.name} (${b.code})${b.isMainBranch ? ' — CHÍNH' : ''}`

        const ketQua = []
        for (const w of khos) {
            const [soDong, khac0, tong] = await Promise.all([
                sp.warehouseStock.count({ where: { warehouseId: w.id } }),
                sp.warehouseStock.count({ where: { warehouseId: w.id, quantity: { not: 0 } } }),
                sp.warehouseStock.aggregate({ where: { warehouseId: w.id }, _sum: { quantity: true } })
                    .then((r: any) => Number(r?._sum?.quantity) || 0).catch(() => 0),
            ])
            ketQua.push({
                ma: w.code, ten: w.name, loai: w.type,
                macDinh: w.isDefault, dangHoatDong: w.isActive,
                chiNhanh: w.branchId ? (tenChiNhanh[w.branchId] || w.branchId) : '(mồ côi — không gắn chi nhánh)',
                ganXe: !!w.vehicleId,
                soDongTon: soDong, soMaCoTon: khac0, tongSoLuong: tong,
            })
        }
        /**
         * BẤT BIẾN TỒN KHO: Product.stock == tổng WarehouseStock của các kho
         * `main`. Không đối chiếu con số này thì không thể biết một kho main
         * thứ hai là DỮ LIỆU THẬT hay BẢN SAO THỪA — mà đó là câu hỏi sống còn
         * trước khi gộp hay xoá kho (HUTI 10/08/2026: hai kho main, một cái
         * 128.616 một cái 125.035).
         */
        const [soSp, tongTonSp] = await Promise.all([
            sp.product.count(),
            sp.product.aggregate({ _sum: { stock: true } })
                .then((r: any) => Number(r?._sum?.stock) || 0).catch(() => 0),
        ])
        const tongKhoMain = ketQua
            .filter(k => k.loai === 'main')
            .reduce((s, k) => s + k.tongSoLuong, 0)

        res.json({
            success: true,
            data: {
                store: store.code,
                soChiNhanh: branches.length,
                chiNhanh: branches.map((b: any) => `${b.name} (${b.code})${b.isMainBranch ? ' — CHÍNH' : ''}`),
                soKho: khos.length,
                kho: ketQua,
                batBien: {
                    soSanPham: soSp,
                    tongProductStock: tongTonSp,
                    tongKhoMain,
                    lech: tongKhoMain - tongTonSp,
                    khop: tongKhoMain === tongTonSp,
                },
            },
        })
    } catch (err: any) {
        console.error('[admin] warehouse-stock:', err?.message)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

router.post('/cleanup-orphan-warehouses', async (req: Request, res: Response) => {
    try {
        const { storeCode, apply, hard } = req.body || {}
        const stores = await prisma.store.findMany({
            where: storeCode
                ? { code: { equals: String(storeCode), mode: 'insensitive' } }
                : { status: 'active' },
        })
        if (!stores.length) return res.status(404).json({ success: false, error: 'Không tìm thấy store' })

        const ketQua: any[] = []
        for (const store of stores) {
            const sp: any = getStorePrisma(store.schema)
            try {
                const moCoi = await sp.warehouse.findMany({
                    where: { type: 'main', branchId: null },
                    select: { id: true, code: true, name: true, isDefault: true, isActive: true, vehicleId: true },
                })
                if (!moCoi.length) { ketQua.push({ store: store.code, moCoi: 0 }); continue }

                const chiTiet: any[] = []
                for (const w of moCoi) {
                    // Đếm MỌI thứ đang trỏ tới kho này trước khi động vào
                    /* Vòng lặp này chạy cho TỪNG kho mồ côi của TỪNG cửa hàng —
                     * bắn 5 truy vấn một lượt ở đây là nhân lên rất nhanh. Chia
                     * đợt để tối đa 3 kết nối bất kể có bao nhiêu kho. */
                    const [soTon, tonKhac0, chuyenTu, chuyenDen, chuyenDi] = await chayTheoDot([
                        () => sp.warehouseStock.count({ where: { warehouseId: w.id } }),
                        () => sp.warehouseStock.count({ where: { warehouseId: w.id, quantity: { not: 0 } } }),
                        () => sp.stockTransfer.count({ where: { fromWarehouseId: w.id } }).catch(() => 0),
                        () => sp.stockTransfer.count({ where: { toWarehouseId: w.id } }).catch(() => 0),
                        () => sp.salesTrip.count({ where: { warehouseId: w.id } }).catch(() => 0),
                    ])
                    // Chi nhánh chính đã có kho main riêng chưa? Chưa thì kho mồ côi
                    // này ĐANG được dùng thật — tuyệt đối không đụng.
                    const nhanhChinh = await sp.branch.findFirst({ where: { isMainBranch: true }, select: { id: true } }).catch(() => null)
                    const khoThat = nhanhChinh?.id
                        ? await sp.warehouse.findFirst({ where: { type: 'main', isDefault: true, branchId: nhanhChinh.id }, select: { id: true, code: true } })
                        : null

                    const canTro: string[] = []
                    /**
                     * Rào "chi nhánh chính chưa có kho riêng" chỉ để bảo vệ kho
                     * ĐANG ĐƯỢC DÙNG làm kho mặc định. Áp cho MỌI kho mồ côi là
                     * chặn nhầm: kho mồ côi KHÔNG mặc định và RỖNG thì chẳng ai
                     * dùng, chặn lại chỉ khiến rác nằm mãi (đo 10/08/2026:
                     * HUTITAX có kho "HH" 0 tồn mà công cụ từ chối dọn).
                     */
                    if (!khoThat && w.isDefault) canTro.push('Chi nhánh chính CHƯA có kho main riêng — kho này đang là kho thật, không được dọn')
                    if (tonKhac0 > 0) canTro.push(`Còn ${tonKhac0} mã hàng có tồn khác 0`)
                    if (w.vehicleId) canTro.push('Đang gắn với một xe')
                    if (hard && (chuyenTu + chuyenDen + chuyenDi) > 0) {
                        canTro.push(`Bị tham chiếu bởi ${chuyenTu + chuyenDen} phiếu chuyển kho và ${chuyenDi} chuyến bán hàng — không xoá cứng được`)
                    }

                    const muc: any = {
                        ma: w.code, ten: w.name, isDefault: w.isDefault, isActive: w.isActive,
                        soDongTon: soTon, soDongTonKhac0: tonKhac0,
                        phieuChuyenKho: chuyenTu + chuyenDen, chuyenBanHang: chuyenDi,
                        khoThatCuaNhanhChinh: khoThat?.code || null,
                        antoanDeDon: canTro.length === 0,
                        canTro,
                    }

                    if (apply && !canTro.length) {
                        if (hard) {
                            await sp.warehouseStock.deleteMany({ where: { warehouseId: w.id } })
                            await sp.warehouse.delete({ where: { id: w.id } })
                            muc.daLam = 'ĐÃ XOÁ HẲN'
                        } else {
                            await sp.warehouse.update({ where: { id: w.id }, data: { isDefault: false, isActive: false } })
                            muc.daLam = 'Đã bỏ cờ mặc định + ngưng hoạt động (bật lại được)'
                        }
                    } else if (apply) {
                        muc.daLam = 'BỎ QUA — chưa an toàn'
                    } else {
                        muc.daLam = 'chạy thử, chưa đụng gì'
                    }
                    chiTiet.push(muc)
                }
                ketQua.push({ store: store.code, moCoi: moCoi.length, chiTiet })
            } catch (e: any) {
                ketQua.push({ store: store.code, loi: e?.message?.slice(0, 160) })
            }
        }
        res.json({
            success: true,
            cheDo: apply ? (hard ? 'XOÁ HẲN' : 'vô hiệu hoá (đảo ngược được)') : 'CHẠY THỬ — không đụng dữ liệu',
            ketQua,
        })
    } catch (err: any) {
        console.error('[admin] cleanup-orphan-warehouses:', err?.message)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

// ─── POST /admin/gieo-he-tai-khoan ──────────────────────────────────────────
/**
 * Gieo hệ tài khoản TT99 cho MỌI cửa hàng còn trống (26/08/2026, chủ shop:
 * "tất cả các cửa hàng đều phải có chứ"). Bổ trợ cho gieo-lười ở GET
 * /api/accounts — gieo lười lo cửa hàng TƯƠNG LAI, endpoint này quét một
 * lượt cho cửa hàng HIỆN CÓ khỏi chờ ai mở trang. Idempotent: có rồi thì thôi.
 */
router.post('/gieo-he-tai-khoan', async (req: Request, res: Response) => {
    try {
        const { damBaoHeTaiKhoan } = await import('./accounts')
        const stores = await prisma.store.findMany({ where: { status: 'active' }, select: { code: true, schema: true } })
        const ketQua: any[] = []
        for (const st of stores) {
            try {
                const sp: any = getStorePrisma(st.schema)
                const r = await damBaoHeTaiKhoan(sp)
                ketQua.push({ store: st.code, truoc: r.truoc, sau: r.sau, daGieo: r.truoc === 0 && r.sau > 0 })
            } catch (e: any) {
                ketQua.push({ store: st.code, loi: e?.message?.slice(0, 120) })
            }
        }
        res.json({ success: true, ketQua })
    } catch (err: any) {
        console.error('[admin] gieo-he-tai-khoan:', err?.message)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

// ─── POST /admin/gop-kho-chinh ───────────────────────────────────────────────
/**
 * HỢP NHẤT KHO CHÍNH — chữa bệnh "một cửa hàng HAI kho chính" (đo HUTI 25/08/2026).
 *
 * Bệnh: boot-seed tạo kho main KHÔNG gắn chi nhánh (mồ côi); tạo chi nhánh chính
 * lại đẻ kho main thứ hai. Hai luồng ghi mỗi luồng chọn một cái:
 *   - POS / nhập tay / đơn sàn → kho CHI NHÁNH CHÍNH (getOrCreateDefaultWarehouse)
 *   - Đồng bộ KiotViet (cũ)   → kho mồ côi (fallback lấy "main đầu tiên tìm thấy")
 * Đo được: kho CN01 đóng băng từ 06/08 (SHD4030 ghi 156, thật 16), kho mồ côi mới
 * là bản sống. `/cleanup-orphan-warehouses` TỪ CHỐI dọn — đúng, vì mồ côi còn tồn
 * khác 0. Cái thiếu là bước GỘP: chính là endpoint này.
 *
 * Cách gộp — thẩm quyền là Product.stock (bất biến WarehouseStock[main] == Product.stock):
 *   1. Kho ĐÍCH = kho main mặc định của chi nhánh chính (đúng kho resolver trả).
 *   2. Đặt từng dòng kho đích := Product.stock — CHỈ ghi dòng đang lệch.
 *   3. XOÁ dòng tồn kho mồ côi (bản sao cũ, không phải tồn thật nằm chỗ khác) rồi
 *      bỏ cờ mặc định + ngưng hoạt động. KHÔNG xoá cứng — StockTransfer/SalesTrip
 *      không có onDelete cascade.
 *   4. Ghim KiotVietConfig.defaultWarehouseId = kho đích — hết mơ hồ vĩnh viễn.
 *
 * KHÔNG ghi InventoryTransaction: Product.stock không đổi một li — đây là sửa BẢN
 * SAO theo kho; thẻ kho cộng dồn từ InventoryTransaction, ghi thêm dòng điều chỉnh
 * sẽ làm CONG tồn luỹ kế trong khi tồn thật đứng yên.
 *
 * RÀO: cửa hàng có >1 kho main gắn chi nhánh (đa chi nhánh giữ tồn riêng) thì
 * Product.stock là TỔNG các nơi — không đổ hết vào một kho được → báo và bỏ qua.
 *
 * Body: { storeCode?, apply?: true } — mặc định CHẠY THỬ, chỉ đếm và trả kế hoạch.
 */
router.post('/gop-kho-chinh', async (req: Request, res: Response) => {
    try {
        const { storeCode, apply } = req.body || {}
        const stores = await prisma.store.findMany({
            where: storeCode
                ? { code: { equals: String(storeCode), mode: 'insensitive' } }
                : { status: 'active' },
        })
        if (!stores.length) return res.status(404).json({ success: false, error: 'Không tìm thấy store' })

        const ketQua: any[] = []
        for (const store of stores) {
            const sp: any = getStorePrisma(store.schema)
            try {
                const nhanhChinh = await sp.branch.findFirst({ where: { isMainBranch: true }, select: { id: true, code: true } }).catch(() => null)
                const khoDich = nhanhChinh?.id
                    ? await sp.warehouse.findFirst({
                        where: { type: 'main', isDefault: true, branchId: nhanhChinh.id },
                        select: { id: true, code: true, name: true },
                    })
                    : null
                const moCoi = await sp.warehouse.findMany({
                    where: { type: 'main', branchId: null },
                    select: { id: true, code: true, isDefault: true, isActive: true },
                })
                if (!khoDich) {
                    ketQua.push({ store: store.code, boQua: 'Chi nhánh chính chưa có kho main riêng — kho mồ côi (nếu có) đang là kho thật, không gộp', soMoCoi: moCoi.length })
                    continue
                }
                if (!moCoi.length) {
                    ketQua.push({ store: store.code, ok: 'Đã đúng 1 kho chính, không có mồ côi', khoChinh: khoDich.code })
                    continue
                }
                const soMainNhanh = await sp.warehouse.count({ where: { type: 'main', isActive: true, branchId: { not: null } } })
                if (soMainNhanh > 1) {
                    ketQua.push({ store: store.code, boQua: `Có ${soMainNhanh} kho main theo chi nhánh — đa chi nhánh giữ tồn riêng, phải xử tay`, moCoi: moCoi.map((w: any) => w.code) })
                    continue
                }

                // ── Kế hoạch: kho đích lệch gì so với Product.stock ──
                const sanPham = await sp.product.findMany({ select: { id: true, sku: true, name: true, stock: true } })
                const dongDich = await sp.warehouseStock.findMany({
                    where: { warehouseId: khoDich.id }, select: { productId: true, quantity: true },
                })
                const mapDich = new Map<string, number>(dongDich.map((r: any) => [String(r.productId), Number(r.quantity) || 0]))
                const lech: Array<{ id: string; sku: string; name: string; tu: number; ve: number }> = []
                for (const p of sanPham) {
                    const dang = mapDich.get(p.id) ?? 0
                    const dung = Number(p.stock) || 0
                    if (dang !== dung) lech.push({ id: p.id, sku: p.sku, name: p.name, tu: dang, ve: dung })
                }

                const tonMoCoi: any[] = []
                for (const w of moCoi) {
                    const soDong = await sp.warehouseStock.count({ where: { warehouseId: w.id } })
                    tonMoCoi.push({ ma: w.code, macDinh: w.isDefault, dangHoatDong: w.isActive, soDongTonSeXoa: soDong })
                }

                const muc: any = {
                    store: store.code,
                    khoDich: { ma: khoDich.code, ten: khoDich.name },
                    soSanPham: sanPham.length,
                    soMaLechTruoc: lech.length,
                    viDuLech: lech.slice(0, 8).map(l => `${l.sku}: ${l.tu} → ${l.ve}`),
                    moCoi: tonMoCoi,
                }

                if (apply) {
                    // Tuần tự — PROD PRISMA_POOL_SIZE=1, tuyệt đối không Promise.all
                    for (const l of lech) {
                        await sp.warehouseStock.upsert({
                            where: { warehouseId_productId: { warehouseId: khoDich.id, productId: l.id } },
                            create: { warehouseId: khoDich.id, productId: l.id, productName: l.name, productSku: l.sku, quantity: l.ve },
                            update: { quantity: l.ve },
                        })
                    }
                    for (const w of moCoi) {
                        const daXoa = await sp.warehouseStock.deleteMany({ where: { warehouseId: w.id } })
                        await sp.warehouse.update({
                            where: { id: w.id },
                            data: {
                                isDefault: false, isActive: false,
                                description: `Đã gộp vào ${khoDich.code} (gop-kho-chinh ${new Date().toISOString().slice(0, 10)})`,
                            },
                        })
                        const t = tonMoCoi.find(x => x.ma === w.code)
                        if (t) t.daXoaDong = daXoa.count
                    }
                    const cfg = await sp.kiotVietConfig.findUnique({ where: { id: 'default' } }).catch(() => null)
                    if (cfg) {
                        await sp.kiotVietConfig.update({ where: { id: 'default' }, data: { defaultWarehouseId: khoDich.id } })
                        muc.kvGhimKho = `${cfg.defaultWarehouseId || '(chưa chọn — fallback mơ hồ)'} → ${khoDich.id}`
                    }

                    // Nghiệm thu bằng số ngay trong cùng phản hồi
                    const dongSau = await sp.warehouseStock.findMany({
                        where: { warehouseId: khoDich.id }, select: { productId: true, quantity: true },
                    })
                    const mapSau = new Map<string, number>(dongSau.map((r: any) => [String(r.productId), Number(r.quantity) || 0]))
                    let lechSau = 0
                    for (const p of sanPham) {
                        if ((mapSau.get(p.id) ?? 0) !== (Number(p.stock) || 0)) lechSau++
                    }
                    muc.soMaLechSau = lechSau
                    muc.daLam = 'ĐÃ GỘP'
                } else {
                    muc.daLam = 'chạy thử, chưa đụng gì'
                }
                ketQua.push(muc)
            } catch (e: any) {
                ketQua.push({ store: store.code, loi: e?.message?.slice(0, 160) })
            }
        }
        res.json({ success: true, cheDo: apply ? 'ĐÃ ÁP DỤNG' : 'CHẠY THỬ — không đụng dữ liệu', ketQua })
    } catch (err: any) {
        console.error('[admin] gop-kho-chinh:', err?.message)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

/* ─── ĐO KHO HƯ HỎNG (chỉ đọc, 09/10/2026) ─────────────────────────────────────
 * Chủ shop hỏi vì sao trang Kho Hư Hỏng có HAI kho ("Chi nhánh chính" và WH-DAMAGED-xxx
 * "không gắn chi nhánh"). Liệt kê MỌI kho type='damaged' (kể cả đã tắt): chi nhánh, mặc định,
 * ngày tạo; tồn WarehouseStock (số dòng, tổng, âm/dương) và lô DamagedEntry (lô nhập còn hàng,
 * tổng conLai) — kèm ĐỐI CHIẾU TỪNG MÃ giữa các kho (mã âm kho này có phải phần cộng nhầm sang
 * kho kia hồi khoHuHong "bốc đại" trước 22/08 không). Không ghi gì.
 * GET /admin/do-kho-hu-hong?ma=HUTI */
router.get('/do-kho-hu-hong', async (req: Request, res: Response) => {
    try {
        const ma = String(req.query.ma || '').trim()
        const store = await prisma.store.findFirst({ where: { code: { equals: ma, mode: 'insensitive' } }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const khos = await sp.warehouse.findMany({
            where: { type: 'damaged' },
            select: { id: true, code: true, name: true, branchId: true, isDefault: true, isActive: true, createdAt: true },
            orderBy: { createdAt: 'asc' },
        })
        const cn = await sp.branch.findMany({ select: { id: true, name: true, isMainBranch: true } }).catch(() => [])
        const tenCn = new Map(cn.map((b: any) => [b.id, `${b.name}${b.isMainBranch ? ' (chính)' : ''}`]))
        const theoMa = new Map<string, Record<string, number>>()
        const kho: any[] = []
        for (const k of khos) {
            const ws = await sp.warehouseStock.findMany({ where: { warehouseId: k.id }, select: { productId: true, productSku: true, quantity: true } })
            const lo = await sp.damagedEntry.findMany({ where: { warehouseId: k.id }, select: { loai: true, conLai: true, createdAt: true } }).catch(() => null)
            for (const r of ws) {
                if (!r.quantity) continue
                const khoa = r.productSku || r.productId
                const m = theoMa.get(khoa) || {}
                m[k.code] = (m[k.code] || 0) + r.quantity
                theoMa.set(khoa, m)
            }
            const am = ws.filter((r: any) => r.quantity < 0), duong = ws.filter((r: any) => r.quantity > 0)
            kho.push({
                code: k.code, ten: k.name, chiNhanh: k.branchId ? (tenCn.get(k.branchId) || `(chi nhánh ${k.branchId} không còn)`) : null,
                macDinh: k.isDefault, dangBat: k.isActive, taoLuc: k.createdAt,
                ton: {
                    soDong: ws.length, tong: ws.reduce((s: number, r: any) => s + r.quantity, 0),
                    dongAm: am.length, tongAm: am.reduce((s: number, r: any) => s + r.quantity, 0),
                    dongDuong: duong.length, tongDuong: duong.reduce((s: number, r: any) => s + r.quantity, 0),
                },
                lo: lo === null ? 'không đọc được' : {
                    nhap: lo.filter((e: any) => e.loai === 'nhap').length,
                    conHang: lo.filter((e: any) => e.loai === 'nhap' && (e.conLai ?? 0) > 0).length,
                    tongConLai: lo.reduce((s: number, e: any) => s + (e.loai === 'nhap' ? (e.conLai ?? 0) : 0), 0),
                    xuat: lo.filter((e: any) => e.loai === 'xuat').length,
                    cuoi: lo.reduce((m: any, e: any) => (!m || e.createdAt > m ? e.createdAt : m), null),
                },
            })
        }
        // Mã có tồn ở từ HAI kho trở lên — xem âm bên này có bù dương bên kia không
        const chongCheo = [...theoMa.entries()]
            .filter(([, m]) => Object.keys(m).length > 1)
            .map(([sku, m]) => ({ sku, ...m, cong: Object.values(m).reduce((s, v) => s + v, 0) }))
        res.json({ success: true, data: { kho, soMaChongCheo: chongCheo.length, chongCheo: chongCheo.slice(0, 60) } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── ĐO CHI TIẾT KHO HƯ HỎNG (chỉ đọc, 09/10/2026) ────────────────────────────
 * Chạy ĐÚNG hàm trang Kho Hư Hỏng trên web dùng (lib/chiTietKhoHuHong) cho mọi kho hư hỏng
 * đang bật của một cửa hàng: bao nhiêu hàng đã lần ra LÝ DO + NGƯỜI, theo nguồn nào (lô nhập
 * tay / phiếu sửa / trả hàng / chuyển kho / kiểm kê), bao nhiêu còn chưa rõ, mã nào âm/lệch.
 * GET /admin/do-chi-tiet-kho-hu-hong?ma=HUTI[&kho=<mã kho>][&het=1]  — het=1 trả đủ mọi mã. */
router.get('/do-chi-tiet-kho-hu-hong', async (req: Request, res: Response) => {
    try {
        const ma = String(req.query.ma || '').trim()
        const store = await prisma.store.findFirst({ where: { code: { equals: ma, mode: 'insensitive' } }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const { chiTietKhoHuHong } = await import('../lib/chiTietKhoHuHong')
        const maKho = String(req.query.kho || '').trim()
        const khos = await sp.warehouse.findMany({
            where: { type: 'damaged', isActive: true, ...(maKho ? { code: maKho } : {}) },
            select: { id: true, code: true, name: true, branchId: true },
            orderBy: { createdAt: 'asc' },
        })
        const het = String(req.query.het || '') === '1'
        const ra: any[] = []
        for (const k of khos) {
            const kq = await chiTietKhoHuHong(sp, k.id)
            const theoNguon: Record<string, { soDong: number; soLuong: number; coNguoi: number }> = {}
            for (const d of kq.hang.flatMap(h => h.dong)) {
                const g = theoNguon[d.loai] || (theoNguon[d.loai] = { soDong: 0, soLuong: 0, coNguoi: 0 })
                g.soDong++; g.soLuong += d.soLuong; if (d.nguoi) g.coNguoi++
            }
            // 10/10/2026: hàng hư = hàng CÓ PHIẾU; sổ kho lệch phiếu (âm / dư không phiếu) đi riêng
            ra.push({
                kho: k.code, ten: k.name, tong: kq.tong, chamTran: kq.chamTran, theoNguon,
                hang: het ? kq.hang : kq.hang.slice(0, 8),
                ngoaiPhieu: het ? kq.ngoaiPhieu : kq.ngoaiPhieu.slice(0, 8),
            })
        }
        res.json({ success: true, data: ra })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── ĐO "BÁN NHẦM TỪ KHO HƯ HỎNG" (chỉ đọc, 09/10/2026) ─────────────────────────
 * POS web từng mặc định chọn KHO HƯ HỎNG (danh sách kho xếp loại A→Z, "damaged" trước "main")
 * → phiếu bán trừ kho hư hỏng thay vì kho chính. Với từng mã ÂM trong kho hư hỏng: tồn kho hư
 * hỏng, Product.stock, tồn kho CHÍNH mặc định cùng chi nhánh, độ lệch kho chính − Product.stock
 * (bán nhầm mà chưa ai reindex thì lệch này ≈ −tồn kho hư hỏng), và các phiếu bán mã đó từ ngày
 * tạo kho hư hỏng. Không ghi gì.  GET /admin/do-ban-nham-kho-hu-hong?ma=HUTI */
router.get('/do-ban-nham-kho-hu-hong', async (req: Request, res: Response) => {
    try {
        const ma = String(req.query.ma || '').trim()
        const store = await prisma.store.findFirst({ where: { code: { equals: ma, mode: 'insensitive' } }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const chinh = await sp.branch.findFirst({ where: { isMainBranch: true }, select: { id: true } }).catch(() => null)
        const khos = await sp.warehouse.findMany({
            where: { type: 'damaged', isActive: true },
            select: { id: true, code: true, branchId: true, isDefault: true, createdAt: true },
        })
        const ra: any[] = []
        for (const k of khos) {
            const am = await sp.warehouseStock.findMany({
                where: { warehouseId: k.id, quantity: { lt: 0 } },
                select: { productId: true, productSku: true, productName: true, quantity: true },
            })
            if (!am.length) continue
            const cn = k.branchId || chinh?.id || null
            const khoChinh = await sp.warehouse.findFirst({
                where: { type: 'main', isDefault: true, branchId: cn }, select: { id: true, code: true },
            })
            const dsMa: any[] = []
            for (const r of am) {
                const sp1 = await sp.product.findUnique({ where: { id: r.productId }, select: { stock: true } })
                const wsChinh = khoChinh ? await sp.warehouseStock.findUnique({
                    where: { warehouseId_productId: { warehouseId: khoChinh.id, productId: r.productId } },
                    select: { quantity: true },
                }) : null
                const ban = await sp.inventoryTransaction.findMany({
                    where: { productId: r.productId, type: 'sale', createdAt: { gte: k.createdAt } },
                    select: { referenceId: true, quantity: true, createdAt: true, userName: true },
                    orderBy: { createdAt: 'desc' }, take: 300,
                })
                const tongBan = ban.reduce((s: number, b: any) => s + Math.abs(b.quantity || 0), 0)
                dsMa.push({
                    sku: r.productSku, ten: r.productName, tonHu: r.quantity,
                    tonSP: sp1?.stock ?? null, tonKhoChinh: wsChinh?.quantity ?? null,
                    lechChinh: (wsChinh?.quantity ?? 0) - (sp1?.stock ?? 0),
                    soPhieuBan: ban.length, tongBan,
                    banLon: [...ban].sort((a: any, b: any) => Math.abs(b.quantity) - Math.abs(a.quantity)).slice(0, 3)
                        .map((b: any) => ({ phieu: b.referenceId, sl: b.quantity, luc: b.createdAt, nguoi: b.userName })),
                })
            }
            ra.push({
                khoHu: k.code, macDinh: k.isDefault, taoLuc: k.createdAt, khoChinh: khoChinh?.code ?? null,
                soMaAm: dsMa.length, tongAm: dsMa.reduce((s, x) => s + x.tonHu, 0),
                soMaLechKhop: dsMa.filter(x => x.lechChinh === -x.tonHu).length,
                ma: dsMa,
            })
        }
        res.json({ success: true, data: ra })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── SỬA "BÁN NHẦM TỪ KHO HƯ HỎNG" (09/10/2026) ────────────────────────────────
 * POST /admin/sua-ban-nham-kho-hu-hong {storeCode, apply?} — mặc định CHỈ BÁO CÁO.
 * Phiếu bán POS web từng trừ vào KHO HƯ HỎNG (lỗi chọn kho, chặn từ 60176fc): kho hư hỏng âm,
 * kho chính không trừ trong khi Product.stock trừ đúng. Đo HUTI: 12 mã âm −548 = ĐÚNG hai phiếu
 * HD030373.3 + HD030980.1. Mỗi dòng ÂM chỉ sửa khi số âm được giải thích TRỌN bằng phiếu bán từ
 * ngày tạo kho (|âm| ≤ Σ bán): kho hư hỏng về 0; kho CHÍNH mặc định cùng chi nhánh nếu đang DƯ so
 * với Product.stock thì trừ phần dư (tối đa |âm|) cho khớp bất biến. KHÔNG đụng Product.stock,
 * không bút toán, không thẻ kho (hàng bán đã ghi đủ lúc bán). Mỗi mã sửa ghi một dòng AuditLog có
 * số TRƯỚC/SAU để hoàn lại được. Dòng đã đổi kể từ lúc đọc thì bỏ qua (chống đua). */
router.post('/sua-ban-nham-kho-hu-hong', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const apply = b.apply === true
        const maCH = String(b.storeCode || '').trim()
        if (!maCH) { res.status(400).json({ success: false, error: 'Thiếu storeCode' }); return }
        const store = await prisma.store.findFirst({ where: { code: { equals: maCH, mode: 'insensitive' } }, select: { schema: true, code: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const chinh = await sp.branch.findFirst({ where: { isMainBranch: true }, select: { id: true } }).catch(() => null)
        const khos = await sp.warehouse.findMany({
            where: { type: 'damaged', isActive: true }, select: { id: true, code: true, branchId: true, createdAt: true },
        })
        const ketQua: any[] = []
        for (const k of khos) {
            const am = await sp.warehouseStock.findMany({
                where: { warehouseId: k.id, quantity: { lt: 0 } },
                select: { productId: true, productSku: true, productName: true, quantity: true },
            })
            if (!am.length) continue
            const khoChinh = await sp.warehouse.findFirst({
                where: { type: 'main', isDefault: true, branchId: k.branchId || chinh?.id || null }, select: { id: true, code: true },
            })
            for (const r of am) {
                const ban = await sp.inventoryTransaction.findMany({
                    where: { productId: r.productId, type: 'sale', createdAt: { gte: k.createdAt } },
                    select: { referenceId: true, quantity: true },
                })
                const tongBan = ban.reduce((s: number, x: any) => s + Math.abs(x.quantity || 0), 0)
                const soAm = -r.quantity
                const spham = await sp.product.findUnique({ where: { id: r.productId }, select: { stock: true } })
                const wsChinh = khoChinh ? await sp.warehouseStock.findUnique({
                    where: { warehouseId_productId: { warehouseId: khoChinh.id, productId: r.productId } }, select: { quantity: true },
                }) : null
                const du = wsChinh && spham ? wsChinh.quantity - spham.stock : 0
                const truChinh = Math.max(0, Math.min(du, soAm))
                const dong: any = {
                    khoHu: k.code, khoChinh: khoChinh?.code ?? null, sku: r.productSku, ten: r.productName,
                    tonHu: r.quantity, tongBan, phieu: Array.from(new Set(ban.map((x: any) => x.referenceId))),
                    tonSP: spham?.stock ?? null, tonKhoChinh: wsChinh?.quantity ?? null,
                }
                if (tongBan < soAm) {
                    ketQua.push({ ...dong, viec: 'KHÔNG giải thích trọn bằng phiếu bán — chỉ báo, xem tay' })
                    continue
                }
                dong.khoHuSau = 0
                dong.khoChinhSau = wsChinh ? wsChinh.quantity - truChinh : null
                if (!apply) { ketQua.push({ ...dong, viec: 'sẽ sửa khi apply' }); continue }
                try {
                    await sp.$transaction(async (tx: any) => {
                        // Chỉ sửa khi dòng vẫn đúng số đã đọc — ai vừa nhập/xuất thì bỏ qua, đọc lại sau
                        const u = await tx.warehouseStock.updateMany({
                            where: { warehouseId: k.id, productId: r.productId, quantity: r.quantity }, data: { quantity: 0 },
                        })
                        if (u.count !== 1) throw new Error('DOI_ROI')
                        if (truChinh > 0 && khoChinh) {
                            const v = await tx.warehouseStock.updateMany({
                                where: { warehouseId: khoChinh.id, productId: r.productId, quantity: wsChinh!.quantity },
                                data: { quantity: { decrement: truChinh } },
                            })
                            if (v.count !== 1) throw new Error('DOI_ROI')
                        }
                        await tx.auditLog.create({
                            data: {
                                userName: 'admin (sửa lỗi hệ thống)', action: 'sua-ban-nham-kho-hu-hong', entity: 'WarehouseStock',
                                entityId: r.productId,
                                details: JSON.stringify({
                                    lyDo: 'POS web bán trừ nhầm kho hư hỏng (lỗi chọn kho, sửa 09/10/2026)',
                                    sku: r.productSku, phieu: dong.phieu,
                                    khoHu: { kho: k.code, truoc: r.quantity, sau: 0 },
                                    khoChinh: khoChinh ? { kho: khoChinh.code, truoc: wsChinh?.quantity ?? null, sau: dong.khoChinhSau } : null,
                                    tonSanPham: spham?.stock ?? null,
                                }),
                            },
                        })
                    })
                    ketQua.push({ ...dong, viec: 'ĐÃ SỬA' })
                } catch (e: any) {
                    ketQua.push({ ...dong, viec: e?.message === 'DOI_ROI' ? 'BỎ QUA — tồn vừa đổi, chạy lại' : `LỖI: ${String(e?.message || e).slice(0, 160)}` })
                }
            }
        }
        res.json({
            success: true, cheDo: apply ? 'GHI THẬT' : 'CHỈ BÁO CÁO', store: store.code,
            soDong: ketQua.length, tongAm: ketQua.reduce((s, x) => s + (x.tonHu || 0), 0), ketQua,
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── HÀNG HOÀN HƯ — CHỜ KHIẾU NẠI THẮNG (09/10/2026) ─────────────────────────────
 * POST /admin/hang-hoan-hu {storeCode, apply?} — mặc định CHỈ BÁO CÁO. Liệt kê phiếu trả / đơn giao
 * thất bại đã có dòng "[Nhận hàng hoàn]": tình trạng, đã vào kho hư hỏng chưa, khiếu nại tới đâu, việc
 * sẽ làm. apply=true: đưa vào kho hư hỏng các vụ KHÔNG nguyên vẹn mà khiếu nại ĐÃ THẮNG (bù cho vụ thắng
 * trước khi có tính năng) — đúng hàm lib/hangHoanHu mà trạm quay + returnSync dùng. Vụ chưa thắng không đụng. */
router.post('/hang-hoan-hu', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const apply = b.apply === true
        const maCH = String(b.storeCode || '').trim()
        if (!maCH) { res.status(400).json({ success: false, error: 'Thiếu storeCode' }); return }
        const store = await prisma.store.findFirst({ where: { code: { equals: maCH, mode: 'insensitive' } }, select: { schema: true, code: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const { lanNhanCuoi, daVaoKhoHu, choKhieuNaiThang } = await import('../lib/nhanHangHoan')
        const { ketQuaKhieuNai, moTaKhieuNai } = await import('../lib/viecVuTra')
        const { chuyenHangHoanVaoKhoHu } = await import('../lib/hangHoanHu')
        const phieu = await sp.returnOrder.findMany({
            where: { notes: { contains: '[Nhận hàng hoàn]' } },
            select: { id: true, code: true, status: true, notes: true }, orderBy: { updatedAt: 'desc' }, take: 1000,
        })
        const don = await sp.onlineOrder.findMany({
            where: { internalNote: { contains: '[Nhận hàng hoàn]' } },
            select: { id: true, orderNumber: true, internalNote: true }, orderBy: { updatedAt: 'desc' }, take: 1000,
        })
        const ds: any[] = []
        for (const p of phieu) {
            const n = lanNhanCuoi(p.notes)
            const kq = ketQuaKhieuNai(p.notes)
            const dong: any = {
                loai: 'phieu', ma: p.code, tinhTrang: n?.tinhTrang ?? null, nguyenVen: !!n?.nguyenVen,
                daVaoKhoHu: daVaoKhoHu(p.notes), khieuNai: moTaKhieuNai(p.notes, p.status === 'refunded'), viec: '—',
            }
            if (choKhieuNaiThang(p.notes)) {
                if (kq?.loai === 'thang') {
                    if (apply) {
                        const r = await chuyenHangHoanVaoKhoHu(sp, { loai: 'phieu', id: p.id }, { vi: `khiếu nại thắng${kq.soLan > 1 ? ` lần ${kq.lan}` : ''} (bù)` })
                        dong.viec = r.ok ? 'ĐÃ CHUYỂN vào kho hư hỏng' : `KHÔNG chuyển được: ${r.lyDo || ''}`
                        dong.ketQua = r
                    } else dong.viec = 'sẽ chuyển vào kho hư hỏng khi apply'
                } else dong.viec = 'chờ khiếu nại thắng (đang ở Việc cần làm)'
            }
            ds.push(dong)
        }
        for (const d of don) {
            const n = lanNhanCuoi(d.internalNote)
            ds.push({
                loai: 'don', ma: d.orderNumber, tinhTrang: n?.tinhTrang ?? null, nguyenVen: !!n?.nguyenVen,
                daVaoKhoHu: daVaoKhoHu(d.internalNote), khieuNai: 'giao thất bại — không đọc được kết quả',
                viec: choKhieuNaiThang(d.internalNote) ? 'chờ người bấm "Đưa vào kho hư hỏng"' : '—',
            })
        }
        res.json({ success: true, cheDo: apply ? 'GHI THẬT' : 'CHỈ BÁO CÁO', store: store.code, soPhieu: phieu.length, soDon: don.length, ds })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── TẮT KHO HƯ HỎNG TRÙNG ĐANG TRỐNG (09/10/2026) ─────────────────────────────
 * POST /admin/tat-kho-trung {storeCode?, apply?} — mặc định CHỈ BÁO CÁO.
 * Cửa hàng có kho hư hỏng mặc định GẮN CHI NHÁNH CHÍNH mà vẫn còn bản "không
 * gắn chi nhánh" của cùng loại (gieo lúc đăng ký/khởi động) → bản không gắn chi nhánh được
 * TẮT (isActive=false, KHÔNG xoá) nếu và chỉ nếu nó TRỐNG THẬT: không dòng tồn nào khác 0,
 * không lô hàng hư, không phiếu chuyển kho, không chuyến bán hàng, không gắn xe. Kho có dữ
 * liệu thì CHỈ BÁO, không đụng (kho chính bị xé đôi phải gộp có kiểm, không tắt bừa). */
router.post('/tat-kho-trung', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const apply = b.apply === true
        const ma = String(b.storeCode || '').trim()
        const stores = await prisma.store.findMany({
            where: ma ? { code: { equals: ma, mode: 'insensitive' } } : {},
            select: { code: true, schema: true },
        })
        const ketQua: any[] = []
        for (const st of stores) {
            try {
                const sp: any = getStorePrisma(st.schema)
                const chinh = await sp.branch.findFirst({ where: { isMainBranch: true }, select: { id: true } }).catch(() => null)
                if (!chinh) continue
                /* Kho HƯ HỎNG + kho BẢO HÀNH: chọn kho hư hỏng đều lọc isActive (khoHuHong, trang Kho Hư Hỏng); kho bảo hành
                 * KHÔNG có luồng nào tự chọn theo loại — chỉ liệt kê cho người dùng chọn (thêm 18/10/2026: HUTI còn
                 * WH-WARRANTY-F1KDCZ không gắn chi nhánh, trống, đang bật, chủ shop thấy "thừa ra 1 kho"). Kho CHÍNH thì KHÔNG —
                 * getOrCreateDefaultWarehouse / products.ts chọn kho main không lọc isActive, tắt bản trống là có đường ghi tồn
                 * vào kho đã tắt. Giữ nguyên isDefault của bản tắt: đường gieo kho cho phạm vi "không chi nhánh" tìm bản
                 * isDefault, xoá cờ đi là nó gieo lại một bản mới. */
                for (const loai of ['damaged', 'warranty']) {
                    const cuaChinh = await sp.warehouse.findFirst({ where: { type: loai, isActive: true, branchId: chinh.id }, select: { code: true } })
                    if (!cuaChinh) continue
                    const moCoi = await sp.warehouse.findMany({
                        where: { type: loai, isActive: true, branchId: null },
                        select: { id: true, code: true, vehicleId: true, createdAt: true },
                    })
                    for (const w of moCoi) {
                        const tonKhac0 = await sp.warehouseStock.count({ where: { warehouseId: w.id, quantity: { not: 0 } } })
                        const lo = await sp.damagedEntry.count({ where: { warehouseId: w.id } }).catch(() => 0)
                        const chuyen = await sp.stockTransfer.count({ where: { OR: [{ fromWarehouseId: w.id }, { toWarehouseId: w.id }] } }).catch(() => 0)
                        const chuyenBan = await sp.salesTrip.count({ where: { warehouseId: w.id } }).catch(() => 0)
                        const kiemKe = await sp.inventoryCount.count({ where: { warehouseId: w.id } }).catch(() => 0)
                        const trong = tonKhac0 === 0 && lo === 0 && chuyen === 0 && chuyenBan === 0 && kiemKe === 0 && !w.vehicleId
                        let daTat = false
                        if (trong && apply) {
                            await sp.warehouse.update({ where: { id: w.id }, data: { isActive: false } })
                            daTat = true
                        }
                        ketQua.push({
                            store: st.code, loai, khoKhongGanCN: w.code, khoChiNhanhChinh: cuaChinh.code,
                            tonKhac0, lo, chuyen, chuyenBan, kiemKe, trong, daTat,
                            viec: trong ? (daTat ? 'ĐÃ TẮT' : 'sẽ tắt khi apply') : 'CÓ DỮ LIỆU — chỉ báo, phải gộp có kiểm',
                        })
                    }
                }
            } catch (e: any) {
                ketQua.push({ store: st.code, loi: String(e?.message || e).slice(0, 200) })
            }
        }
        res.json({ success: true, cheDo: apply ? 'GHI THẬT' : 'CHỈ BÁO CÁO', ketQua })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── ĐO HOÁ ĐƠN KIOTVIET RƠI DÒNG HÀNG (chỉ đọc, 18/10/2026) — GET /admin/do-hd-thieu-dong?store=HUTI ─────────────────────
 * Chủ shop gửi HD031632 (17/10): tổng 7.429.000 mà chỉ còn 1 dòng 4.104.000 — "đồng bộ bị rớt sản phẩm". Đường TẠO MỚI hoá đơn
 * (kiotvietSync.syncInvoices) bỏ dòng có mã chưa có bên Kengi rồi VẪN tạo phiếu với tổng của KiotViet. Đo mọi phiếu của
 * 'KiotViet Sync' (trừ huỷ/trả): Σ dòng − giảm giá phiếu ≠ tổng (±1đ) ⇒ rơi dòng (thiếu) hoặc dư dòng (âm). Theo tháng, 30 ngày
 * gần nhất, số tiền hàng bị rơi, mẫu mới nhất. Không ghi gì. */
router.get('/do-hd-thieu-dong', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const ds: any[] = await sp.$queryRawUnsafe(`
            SELECT t.id, t."receiptNumber" AS ma, t."createdAt" AS ngay, t.total::float8 AS tong, coalesce(t.discount,0)::float8 AS giam,
                   t.status, coalesce(sum(i."lineTotal"),0)::float8 AS "tongDong", count(i.id)::int AS "soDong"
              FROM "Transaction" t LEFT JOIN "TransactionItem" i ON i."transactionId" = t.id
             WHERE t."createdByName" = 'KiotViet Sync' AND t.status NOT IN ('voided','returned','cancelled')
             GROUP BY t.id`)
        const lech = ds.map(r => ({ ...r, lech: Math.round(r.tong + r.giam - r.tongDong) })).filter(r => Math.abs(r.lech) > 1)
        const thieu = lech.filter(r => r.lech > 0), du = lech.filter(r => r.lech < 0)
        const thang = (d: any) => new Date(new Date(d).getTime() + 7 * 3600_000).toISOString().slice(0, 7)
        const ngayVN = (d: any) => new Date(new Date(d).getTime() + 7 * 3600_000).toISOString().slice(0, 10)
        const gom = (xs: any[], k: (r: any) => string) => {
            const m: Record<string, { so: number; tienRoi: number; trenTong: number }> = {}
            for (const r of xs) { const g = (m[k(r)] ??= { so: 0, tienRoi: 0, trenTong: 0 }); g.so++; g.tienRoi += r.lech }
            for (const r of ds) { const g = m[k(r)]; if (g) g.trenTong++ }
            return Object.entries(m).sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([khoa, v]) => ({ khoa, ...v }))
        }
        const moc30 = Date.now() - 30 * 86400_000
        res.json({ success: true, data: {
            store: st.code, soPhieuKiotViet: ds.length,
            roiDong: { so: thieu.length, tienHangBiRoi: Math.round(thieu.reduce((s, r) => s + r.lech, 0)), phieuKhongConDongNao: thieu.filter(r => r.soDong === 0).length },
            duDong: { so: du.length, tien: Math.round(du.reduce((s, r) => s + r.lech, 0)) },
            theoThang: gom(thieu, r => thang(r.ngay)),
            ngayGanDay: gom(thieu.filter(r => new Date(r.ngay).getTime() >= moc30), r => ngayVN(r.ngay)),
            mau: thieu.sort((a, b) => (a.ngay < b.ngay ? 1 : -1)).slice(0, 25)
                .map(r => ({ ma: r.ma, ngay: ngayVN(r.ngay), tong: r.tong, giam: r.giam, tongDong: r.tongDong, soDong: r.soDong, roi: r.lech, trangThai: r.status })),
            mauDu: du.slice(0, 5).map(r => ({ ma: r.ma, ngay: ngayVN(r.ngay), tong: r.tong, tongDong: r.tongDong, lech: r.lech })),
        } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── CHỮA HOÁ ĐƠN KIOTVIET RƠI DÒNG (18/10/2026) — POST /admin/chua-hd-roi-dong ───────────────────────────────────────────
 * Body: { storeCode, apply?: true, ma?: string[], tuNgay?: 'yyyy-mm-dd', gioiHan?: number } — mặc định CHẠY THỬ (không ghi gì,
 * không kéo mã). Hỏi lại KiotViet từng phiếu, dựng dòng như đồng bộ (bảng nối → SKU), qua đủ 3 cổng mới thay dòng; phiếu đã vào
 * sổ thì ghi THÊM ADJ-SALE-/ADJ-COGS- (không sửa bút toán gốc). Xem services/kiotvietRoiDong.ts. */
router.post('/chua-hd-roi-dong', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const apply = b.apply === true
        const code = String(b.storeCode || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const cfg = await sp.kiotVietConfig.findUnique({ where: { id: 'default' } })
        if (!cfg) { res.status(400).json({ success: false, error: 'Cửa hàng chưa cấu hình KiotViet' }); return }
        const { buildOptions, credsOf } = await import('../services/kiotvietRunner')
        const { chuaHoaDonRoiDong } = await import('../services/kiotvietRoiDong')
        const opts = await buildOptions(sp, cfg, apply)
        opts.creds = credsOf(cfg)
        const ma = Array.isArray(b.ma) ? b.ma.map((x: any) => String(x).trim()).filter(Boolean).slice(0, 500) : undefined
        const tuNgay = typeof b.tuNgay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.tuNgay) ? new Date(`${b.tuNgay}T00:00:00+07:00`) : null
        const { ds, c } = await chuaHoaDonRoiDong(sp, opts, { ma, tuNgay, gioiHan: Number(b.gioiHan) || undefined })
        const dem: Record<string, number> = {}
        for (const k of ds) dem[k.viec] = (dem[k.viec] || 0) + 1
        const so: Record<string, number> = {}
        for (const k of ds) if (k.soSach) so[k.soSach] = (so[k.soSach] || 0) + 1
        res.json({ success: true, cheDo: apply ? 'GHI THẬT' : 'CHẠY THỬ — không đụng dữ liệu', data: {
            store: st.code, soPhieu: ds.length, theoViec: dem, soSach: so,
            tienRoiDuocChua: ds.filter(k => k.viec === 'da-chua' || k.viec === 'se-chua').reduce((s, k) => s + k.tienRoi, 0),
            giaVonThem: ds.reduce((s, k) => s + (k.giaVonThem || 0), 0),
            loiPhu: c.errors.slice(0, 10), ds,
        } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── ĐO PHIẾU NHẬP KIOTVIET RƠI DÒNG (chỉ đọc, 18/10/2026) — GET /admin/do-pn-thieu-dong?store=HUTI&tuNgay=yyyy-mm-dd ────────
 * Cùng lỗi tra mã với hoá đơn (SKU khớp tuyệt đối + nuốt lỗi đọc). Không so tiền thuần SQL được (tổng KV gồm giảm phiếu +
 * exReturnSuppliers, dòng cũ chưa trừ giảm dòng) ⇒ hỏi KiotViet danh sách phiếu rồi so SỐ DÒNG từng phiếu. Bỏ tuNgay = toàn bộ
 * (~1 phút với 6.000 phiếu). Không ghi gì. Xem services/kiotvietRoiDong.ts → doPhieuNhapRoiDong. */
router.get('/do-pn-thieu-dong', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const cfg = await sp.kiotVietConfig.findUnique({ where: { id: 'default' } })
        if (!cfg) { res.status(400).json({ success: false, error: 'Cửa hàng chưa cấu hình KiotViet' }); return }
        const { credsOf } = await import('../services/kiotvietRunner')
        const { doPhieuNhapRoiDong } = await import('../services/kiotvietRoiDong')
        const t = String(req.query.tuNgay || '')
        const tuNgay = /^\d{4}-\d{2}-\d{2}$/.test(t) ? new Date(`${t}T00:00:00+07:00`) : null
        const data = await doPhieuNhapRoiDong(sp, credsOf(cfg), { tuNgay })
        res.json({ success: true, data: { store: st.code, tuNgay: tuNgay ? t : 'toàn bộ', ...data } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── CHỮA PHIẾU NHẬP KIOTVIET RƠI DÒNG (18/10/2026) — POST /admin/chua-pn-roi-dong ───────────────────────────────────────
 * Body: { storeCode, apply?: true, ma?: string[], tuNgay?: 'yyyy-mm-dd', gioiHan?: number, caGiamDong?: true } — mặc định CHẠY THỬ
 * (không ghi gì, không kéo mã). Chỉ dựng lại DÒNG HÀNG theo KiotViet qua đủ cổng; không đụng tồn kho, thẻ kho, bút toán, tổng
 * phiếu. caGiamDong = chữa cả phiếu đủ dòng mà thành tiền chưa trừ giảm dòng (công tắc riêng). Xem services/kiotvietRoiDong.ts. */
router.post('/chua-pn-roi-dong', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const apply = b.apply === true
        const code = String(b.storeCode || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const cfg = await sp.kiotVietConfig.findUnique({ where: { id: 'default' } })
        if (!cfg) { res.status(400).json({ success: false, error: 'Cửa hàng chưa cấu hình KiotViet' }); return }
        const { buildOptions, credsOf } = await import('../services/kiotvietRunner')
        const { chuaPhieuNhapRoiDong } = await import('../services/kiotvietRoiDong')
        const opts = await buildOptions(sp, cfg, apply)
        opts.creds = credsOf(cfg)
        const ma = Array.isArray(b.ma) ? b.ma.map((x: any) => String(x).trim()).filter(Boolean).slice(0, 2000) : undefined
        const tuNgay = typeof b.tuNgay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.tuNgay) ? new Date(`${b.tuNgay}T00:00:00+07:00`) : null
        const { ds, c } = await chuaPhieuNhapRoiDong(sp, opts, { ma, tuNgay, gioiHan: Number(b.gioiHan) || undefined, caGiamDong: b.caGiamDong === true })
        const dem: Record<string, number> = {}
        for (const k of ds) dem[`${k.loai}:${k.viec}`] = (dem[`${k.loai}:${k.viec}`] || 0) + 1
        const duoc = ds.filter(k => k.viec === 'da-chua' || k.viec === 'se-chua')
        res.json({ success: true, cheDo: apply ? 'GHI THẬT' : 'CHẠY THỬ — không đụng dữ liệu', data: {
            store: st.code, soPhieu: ds.length, theoViec: dem,
            soDongThem: duoc.reduce((s, k) => s + ((k.soDongMoi || 0) - k.soDongCu), 0),
            thanhTienDong: { cu: duoc.reduce((s, k) => s + k.tongDongCu, 0), moi: duoc.reduce((s, k) => s + (k.tongDongMoi || 0), 0) },
            coHoaDonVat: duoc.filter(k => k.coHdVat).length,
            loiPhu: c.errors.slice(0, 10), ds,
        } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── HUỶ PHIẾU NHẬP ĐÃ HUỶ BÊN KIOTVIET (18/10/2026) — POST /admin/huy-pn-kv-da-huy ───────────────────────────────────────
 * Body: { storeCode, apply?: true, ma?: string[] } — mặc định CHẠY THỬ. Phiếu đã sang Kengi rồi mới bị huỷ/xoá bên KV: đặt
 * 'cancelled' + bút toán ĐẢO VOID-IMP-; không đụng tồn kho; phiếu đã trả tiền NCC để nguyên. Xem services/kiotvietRoiDong.ts. */
router.post('/huy-pn-kv-da-huy', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const apply = b.apply === true
        const code = String(b.storeCode || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const cfg = await sp.kiotVietConfig.findUnique({ where: { id: 'default' } })
        if (!cfg) { res.status(400).json({ success: false, error: 'Cửa hàng chưa cấu hình KiotViet' }); return }
        const { buildOptions, credsOf } = await import('../services/kiotvietRunner')
        const { huyPhieuNhapKvDaHuy } = await import('../services/kiotvietRoiDong')
        const opts = await buildOptions(sp, cfg, apply)
        opts.creds = credsOf(cfg)
        const ma = Array.isArray(b.ma) ? b.ma.map((x: any) => String(x).trim()).filter(Boolean).slice(0, 500) : undefined
        const ds = await huyPhieuNhapKvDaHuy(sp, opts, { ma })
        const dem: Record<string, number> = {}
        for (const k of ds) dem[k.viec] = (dem[k.viec] || 0) + 1
        res.json({ success: true, cheDo: apply ? 'GHI THẬT' : 'CHẠY THỬ — không đụng dữ liệu', data: {
            store: st.code, soPhieu: ds.length, theoViec: dem,
            tongTien: ds.filter(k => k.viec === 'da-huy' || k.viec === 'se-huy').reduce((s, k) => s + k.tong, 0), ds,
        } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── CẬP NHẬT PHIẾU NHẬP BỊ SỬA BÊN KIOTVIET (18/10/2026) — POST /admin/cap-nhat-pn-da-sua ─────────────────────────────────
 * Body: { storeCode, apply?: true, ma?: string[] } — mặc định CHẠY THỬ. Phiếu Kengi mà tổng KV đã khác (KV sửa = xoá bản cũ +
 * tạo bản mới cùng mã): dựng lại dòng + tổng + đã trả theo KV; phiếu đã vào sổ thì ghi THÊM ADJ-IMP- phần chênh (156/331) cùng ngày
 * bút toán gốc. Không đụng tồn kho. Ghi thật xong làm tươi phần dư nợ NCC (doiChieuNoNcc) như sau lượt đồng bộ phiếu nhập. */
router.post('/cap-nhat-pn-da-sua', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const apply = b.apply === true
        const code = String(b.storeCode || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const cfg = await sp.kiotVietConfig.findUnique({ where: { id: 'default' } })
        if (!cfg) { res.status(400).json({ success: false, error: 'Cửa hàng chưa cấu hình KiotViet' }); return }
        const { buildOptions, credsOf, doiChieuNoNcc } = await import('../services/kiotvietRunner')
        const { capNhatPhieuNhapDaSua } = await import('../services/kiotvietRoiDong')
        const opts = await buildOptions(sp, cfg, apply)
        opts.creds = credsOf(cfg)
        const ma = Array.isArray(b.ma) ? b.ma.map((x: any) => String(x).trim()).filter(Boolean).slice(0, 500) : undefined
        const { ds, c } = await capNhatPhieuNhapDaSua(sp, opts, { ma })
        let noNcc: any = null
        if (apply && ds.some(k => k.viec === 'da-cap-nhat') && cfg.syncSuppliers !== false) {
            try { const kq = await doiChieuNoNcc(sp, cfg, true); noNcc = { daSua: kq.daSua, quet: kq.quet } } catch (e: any) { noNcc = { loi: String(e?.message || e).slice(0, 200) } }
        }
        const dem: Record<string, number> = {}
        for (const k of ds) dem[k.viec] = (dem[k.viec] || 0) + 1
        const so: Record<string, number> = {}
        for (const k of ds) if (k.soSach) so[k.soSach] = (so[k.soSach] || 0) + 1
        res.json({ success: true, cheDo: apply ? 'GHI THẬT' : 'CHẠY THỬ — không đụng dữ liệu', data: {
            store: st.code, soPhieu: ds.length, theoViec: dem, soSach: so,
            chenh: ds.filter(k => k.viec === 'da-cap-nhat' || k.viec === 'se-cap-nhat').reduce((s, k) => s + k.chenh, 0),
            noNcc, loiPhu: c.errors.slice(0, 10), ds,
        } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── KHÔI PHỤC «ĐÃ TRẢ NCC» BỊ ĐỒNG BỘ LẬT (07/12/2026) — POST /admin/khoi-phuc-tra-ncc-bi-lat ───────────────────────────
 * Body: { storeCode, apply?: true, ma?: string[] } — mặc định CHẠY THỬ. Phiếu chủ shop trả NCC trong Kengi mà lượt đồng bộ cũ
 * (trước 36eb4e8) kéo về «chưa trả» theo KiotViet: đưa về đúng con số sau lần trả cuối, chỉ khi đủ bằng chứng (nhật ký trả + phiếu
 * chi còn hiệu lực + mẫu đồng bộ kéo xuống từ đúng số đó). Không tạo/huỷ phiếu chi, không đụng bút toán, không gọi KiotViet
 * (trừ bước làm tươi phần dư nợ NCC sau khi ghi thật, như các công cụ phiếu nhập khác). Xem kiotvietRoiDong.khoiPhucTraNccBiLat. */
router.post('/khoi-phuc-tra-ncc-bi-lat', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const apply = b.apply === true
        const code = String(b.storeCode || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const { khoiPhucTraNccBiLat } = await import('../services/kiotvietRoiDong')
        const ma = Array.isArray(b.ma) ? b.ma.map((x: any) => String(x).trim()).filter(Boolean).slice(0, 500) : undefined
        const ds = await khoiPhucTraNccBiLat(sp, { apply, ma })
        let noNcc: any = null
        if (apply && ds.some(k => k.viec === 'da-khoi-phuc')) {
            const cfg = await sp.kiotVietConfig.findUnique({ where: { id: 'default' } }).catch(() => null)
            if (cfg && cfg.syncSuppliers !== false) {
                try {
                    const { doiChieuNoNcc } = await import('../services/kiotvietRunner')
                    const kq = await doiChieuNoNcc(sp, cfg, true); noNcc = { daSua: kq.daSua, quet: kq.quet }
                } catch (e: any) { noNcc = { loi: String(e?.message || e).slice(0, 200) } }
            }
        }
        const dem: Record<string, number> = {}
        for (const k of ds) dem[k.viec] = (dem[k.viec] || 0) + 1
        const duoc = ds.filter(k => k.viec === 'da-khoi-phuc' || k.viec === 'se-khoi-phuc')
        res.json({ success: true, cheDo: apply ? 'GHI THẬT' : 'CHẠY THỬ — không đụng dữ liệu', data: {
            store: st.code, soPhieu: ds.length, theoViec: dem,
            tienKhoiPhuc: duoc.reduce((s, k) => s + ((k.daTraKhoiPhuc || 0) - k.daTraHien), 0),
            traTrung: ds.filter(k => k.traTrung).map(k => ({ ma: k.ma, ...k.traTrung })),
            noNcc, ds,
        } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── ĐO KHO TRÙNG (chỉ đọc, 18/10/2026) — GET /admin/do-kho-trung?store=HUTI ───────────────────────────────────────────
 * Chủ shop gửi trang Kho hàng: ba cặp "Kho chính" / "Kho hàng bảo hành" / "Kho hàng hư hỏng" — một bản gắn Chi nhánh chính, một
 * bản KHÔNG gắn chi nhánh (gieo lúc khởi động trước khi sửa 09/10). Liệt kê MỌI kho (kể cả đã tắt) kèm mọi thứ đang trỏ vào nó:
 * dòng tồn (khác 0 / tổng), lô hàng hư, phiếu chuyển kho, phiếu kiểm kê, chuyến bán hàng, xe, cấu hình KiotViet/MISA — để biết
 * bản nào xoá/tắt được, bản nào phải gộp. Không ghi gì. */
router.get('/do-kho-trung', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const chiNhanh: any[] = await sp.branch.findMany({ select: { id: true, name: true, code: true, isMainBranch: true } })
        const tenCN = new Map(chiNhanh.map(b => [b.id, `${b.name} (${b.code})`]))
        const kho: any[] = await sp.warehouse.findMany({ orderBy: [{ type: 'asc' }, { createdAt: 'asc' }] })
        const dem = async (f: () => Promise<number>) => { try { return await f() } catch { return -1 } }
        const kv: any = await sp.kiotVietConfig?.findFirst?.({ select: { defaultWarehouseId: true } }).catch(() => null)
        const misa: any = await sp.misaConfig?.findFirst?.({ select: { defaultWarehouseId: true } }).catch(() => null)
        const ra: any[] = []
        for (const w of kho) {
            const ton: any[] = await sp.$queryRawUnsafe(
                `SELECT count(*)::int AS dong, count(*) FILTER (WHERE quantity <> 0)::int AS "khac0", coalesce(sum(quantity),0)::float8 AS tong,
                        count(*) FILTER (WHERE quantity < 0)::int AS am
                   FROM "WarehouseStock" WHERE "warehouseId" = $1`, w.id).catch(() => [{}])
            ra.push({
                ma: w.code, ten: w.name, loai: w.type, chiNhanh: w.branchId ? (tenCN.get(w.branchId) || `?${w.branchId}`) : null,
                macDinh: w.isDefault, dangBat: w.isActive, xe: w.vehicleId || null, tao: w.createdAt,
                ton: ton[0] || {},
                loHuHong: await dem(() => sp.damagedEntry.count({ where: { warehouseId: w.id } })),
                chuyenKho: await dem(() => sp.stockTransfer.count({ where: { OR: [{ fromWarehouseId: w.id }, { toWarehouseId: w.id }] } })),
                kiemKe: await dem(() => sp.inventoryCount.count({ where: { warehouseId: w.id } })),
                chuyenBan: await dem(() => sp.salesTrip.count({ where: { warehouseId: w.id } })),
                kiotVietMacDinh: kv?.defaultWarehouseId === w.id, misaMacDinh: misa?.defaultWarehouseId === w.id,
            })
        }
        res.json({ success: true, data: { store: st.code, chiNhanh, soKho: kho.length, kho: ra } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

// ─── POST /admin/kho-hu-hong-soat ────────────────────────────────────────────
/**
 * SOÁT + CHỮA KHO HƯ HỎNG ÂM (đo HUTI 25/08/2026: kho hư hỏng CN01 âm −535 ở 11 mã).
 *
 * Vì sao âm được: các luồng sửa chữa cộng/trừ kho hư hỏng THEO CẶP (đẩy vào +n,
 * nhận về −n), nhưng hai thời kỳ làm vế cộng rơi mất chỗ:
 *   1. TRƯỚC 06/08 (chưa seed kho): `if (khoHu)` bỏ qua vế cộng; sau đó kho ra
 *      đời, vế trừ chạy thật → âm.
 *   2. TRƯỚC 22/08 (khoHuHong "bốc đại"): vế cộng vào kho này, vế trừ vào kho kia.
 *
 * May là số ĐÚNG tính lại được từ chứng từ gốc, không phải đoán:
 *   đúng = Σ phiếu sửa ĐANG GIỮ hàng (stockMovedAt/replacedStockAt, chưa supplierReturned)
 *        + Σ trả hàng HƯ HỎNG (InventoryTransaction referenceType='return', reason chứa 'HƯ HỎNG')
 *        + Σ chuyển kho completed VÀO damaged − Σ chuyển RA
 * (ba nguồn GHI THẲNG WarehouseStock, không đi qua nhau → cộng không đếm trùng)
 *
 * apply: đặt kho hư hỏng CHÍNH THỨC (theo resolver khoHuHong) := số tính được,
 * xoá dòng của các kho hư hỏng khác (bản sao thời bốc đại) rồi tắt chúng.
 * Tính ra vẫn âm ⇒ đề xuất 0 + cờ 'am-sau-tinh' (chứng từ cổ hơn cả dữ liệu).
 * KHÔNG đụng Product.stock — kho hư hỏng nằm ngoài tồn bán được.
 *
 * Body: { storeCode?, apply?: true } — mặc định CHỈ BÁO CÁO.
 */
router.post('/kho-hu-hong-soat', async (req: Request, res: Response) => {
    try {
        const { storeCode, apply } = req.body || {}
        const stores = await prisma.store.findMany({
            where: storeCode
                ? { code: { equals: String(storeCode), mode: 'insensitive' } }
                : { status: 'active' },
        })
        if (!stores.length) return res.status(404).json({ success: false, error: 'Không tìm thấy store' })

        const ketQua: any[] = []
        for (const store of stores) {
            const sp: any = getStorePrisma(store.schema)
            try {
                const khoHu = await sp.warehouse.findMany({
                    where: { type: 'damaged' },
                    select: { id: true, code: true, branchId: true, isActive: true, isDefault: true },
                })
                if (!khoHu.length) { ketQua.push({ store: store.code, ok: 'Chưa có kho hư hỏng' }); continue }
                const theoNhanh = khoHu.filter((w: any) => w.branchId)
                if (theoNhanh.length > 1) {
                    ketQua.push({ store: store.code, boQua: `Có ${theoNhanh.length} kho hư hỏng theo chi nhánh — đa chi nhánh, xử tay` })
                    continue
                }
                // Kho đích = đúng kho mà resolver khoHuHong của mọi luồng đang trả
                const khoDichId = await khoHuHong(sp, null)
                const khoDich = khoHu.find((w: any) => w.id === khoDichId) || null
                if (!khoDich) { ketQua.push({ store: store.code, boQua: 'Resolver không trả kho hư hỏng đang hoạt động' }); continue }
                const idKhoHu = khoHu.map((w: any) => w.id)

                // ── Ba nguồn chứng từ (tuần tự — PROD POOL 1) ──
                const dangGiu = await sp.repair.findMany({
                    where: {
                        productId: { not: null }, supplierReturnedAt: null,
                        OR: [{ stockMovedAt: { not: null } }, { replacedStockAt: { not: null } }],
                    },
                    select: { productId: true, quantity: true, code: true },
                }).catch(() => [])
                const traHang = await sp.inventoryTransaction.findMany({
                    where: { referenceType: 'return', reason: { contains: 'HƯ HỎNG' } },
                    select: { productId: true, quantity: true },
                }).catch(() => [])
                const chuyen = await sp.stockTransfer.findMany({
                    where: {
                        status: 'completed',
                        OR: [{ toWarehouseId: { in: idKhoHu } }, { fromWarehouseId: { in: idKhoHu } }],
                    },
                    select: { toWarehouseId: true, fromWarehouseId: true, items: { select: { productId: true, quantity: true } } },
                }).catch(() => [])
                const dongHu = await sp.warehouseStock.findMany({
                    where: { warehouseId: { in: idKhoHu } },
                    select: { warehouseId: true, productId: true, productSku: true, productName: true, quantity: true },
                })

                // ── Tính số đúng theo sản phẩm ──
                const tinh = new Map<string, { suaChua: number; traHang: number; chuyenKho: number; phieu: string[] }>()
                const lay = (pid: string) => {
                    let t = tinh.get(pid)
                    if (!t) { t = { suaChua: 0, traHang: 0, chuyenKho: 0, phieu: [] }; tinh.set(pid, t) }
                    return t
                }
                for (const r of dangGiu) {
                    const t = lay(String(r.productId))
                    t.suaChua += Math.max(1, Number(r.quantity) || 1)
                    if (t.phieu.length < 4) t.phieu.push(r.code)
                }
                for (const r of traHang) lay(String(r.productId)).traHang += Number(r.quantity) || 0
                for (const c of chuyen) {
                    const vao = c.toWarehouseId && idKhoHu.includes(c.toWarehouseId)
                    for (const it of c.items || []) {
                        lay(String(it.productId)).chuyenKho += (vao ? 1 : -1) * (Number(it.quantity) || 0)
                    }
                }

                // Tập soát = mọi mã có dòng ≠ 0 ở bất kỳ kho hư hỏng nào ∪ mọi mã tính ra ≠ 0
                const hienCo = new Map<string, { sku: string; ten: string; tong: number }>()
                for (const d of dongHu) {
                    const cur = hienCo.get(String(d.productId)) || { sku: d.productSku || '', ten: d.productName, tong: 0 }
                    cur.tong += Number(d.quantity) || 0
                    hienCo.set(String(d.productId), cur)
                }
                const tatCa = new Set<string>([...hienCo.keys(), ...tinh.keys()])
                const bang: any[] = []
                for (const pid of tatCa) {
                    const t = tinh.get(pid)
                    const tong = (t ? t.suaChua + t.traHang + t.chuyenKho : 0)
                    const deXuat = Math.max(0, tong)
                    const dang = hienCo.get(pid)
                    const hienTai = dang ? dang.tong : 0
                    if (hienTai === deXuat) continue // đã đúng — khỏi báo
                    let sku = dang?.sku || '', ten = dang?.ten || ''
                    if (!sku) {
                        const p = await sp.product.findUnique({ where: { id: pid }, select: { sku: true, name: true } }).catch(() => null)
                        sku = p?.sku || pid; ten = p?.name || ''
                    }
                    bang.push({
                        sku, ten: ten.slice(0, 40), hienTai, deXuat,
                        tinhTu: t ? { suaChua: t.suaChua, traHang: t.traHang, chuyenKho: t.chuyenKho } : null,
                        phieuGiu: t?.phieu || [],
                        ...(tong < 0 ? { canhBao: 'am-sau-tinh — chứng từ cổ hơn dữ liệu, đề xuất 0' } : {}),
                        _pid: pid,
                    })
                }
                bang.sort((a, b) => a.hienTai - b.hienTai)

                const muc: any = {
                    store: store.code,
                    khoDich: khoDich.code,
                    khoHuKhac: khoHu.filter((w: any) => w.id !== khoDich.id).map((w: any) => w.code),
                    soMaLech: bang.length,
                    bang: bang.map(({ _pid, ...r }) => r),
                }

                if (apply) {
                    for (const r of bang) {
                        if (r.deXuat === 0) {
                            await sp.warehouseStock.deleteMany({ where: { warehouseId: khoDich.id, productId: r._pid } })
                        } else {
                            await sp.warehouseStock.upsert({
                                where: { warehouseId_productId: { warehouseId: khoDich.id, productId: r._pid } },
                                create: { warehouseId: khoDich.id, productId: r._pid, productName: r.ten, productSku: r.sku, quantity: r.deXuat },
                                update: { quantity: r.deXuat },
                            })
                        }
                    }
                    for (const w of khoHu) {
                        if (w.id === khoDich.id) continue
                        await sp.warehouseStock.deleteMany({ where: { warehouseId: w.id } })
                        await sp.warehouse.update({
                            where: { id: w.id },
                            data: { isDefault: false, isActive: false, description: `Đã gộp vào ${khoDich.code} (kho-hu-hong-soat ${new Date().toISOString().slice(0, 10)})` },
                        }).catch(() => null)
                    }
                    const conAm = await sp.warehouseStock.count({
                        where: { warehouseId: { in: idKhoHu }, quantity: { lt: 0 } },
                    })
                    muc.conDongAmSau = conAm
                    muc.daLam = 'ĐÃ CHỮA'
                } else {
                    muc.daLam = 'chỉ báo cáo, chưa đụng gì'
                }
                ketQua.push(muc)
            } catch (e: any) {
                ketQua.push({ store: store.code, loi: e?.message?.slice(0, 160) })
            }
        }
        res.json({ success: true, cheDo: apply ? 'ĐÃ ÁP DỤNG' : 'CHỈ BÁO CÁO', ketQua })
    } catch (err: any) {
        console.error('[admin] kho-hu-hong-soat:', err?.message)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

/* GET /admin/tarot-readings — soi các lượt gần nhất.
 *
 * Dựng để truy một báo lỗi "chưa lật lá nào đã thấy trong lịch sử": đọc code
 * thấy saveHistory() chỉ chạy khi lá cuối được lật, nên cần nhìn dữ liệu thật
 * (khoảng cách thời gian giữa các lượt, có luận giải AI kèm chưa) mới biết là
 * ghi thừa hay chỉ là hiểu nhầm khi lịch sử nạp lại từ máy chủ. */
router.get('/tarot-readings', async (req: Request, res: Response) => {
    try {
        const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100)
        const rows: any[] = await (prisma as any).tarotReading.findMany({
            orderBy: { createdAt: 'desc' },
            take: limit,
            select: {
                id: true, userId: true, tool: true, question: true, spread: true,
                readerName: true, cards: true, aiAnswer: true, aiModel: true, createdAt: true, ip: true,
            },
        })

        /* Tên người xem: tài khoản thật thì tra hồ sơ Google (một lượt cho tất
         * cả id, không tra từng dòng); khách vãng lai thì lấy tên họ tự gõ, không
         * có thì ghi "Khách". */
        const idThat = [...new Set(rows.map(r => r.userId).filter((u: string) => u && !u.startsWith('guest:')))]
        const hoSo = new Map<string, any>()
        if (idThat.length) {
            const us: any[] = await (prisma as any).tarotUser.findMany({
                where: { id: { in: idThat } },
                select: { id: true, name: true, email: true, picture: true },
            })
            us.forEach(u => hoSo.set(u.id, u))
        }

        res.json({
            success: true,
            data: rows.map(r => {
                let soLa = 0
                try { soLa = (JSON.parse(r.cards) || []).length } catch { soLa = 0 }
                const laKhach = !r.userId || r.userId.startsWith('guest:')
                const u = hoSo.get(r.userId)
                return {
                    id: r.id,
                    laKhach,
                    /* HAI TÊN KHÁC NHAU, đừng gộp:
                     *  • tenTrenLaSo = người ĐƯỢC xem (chủ lá số / tên người xem
                     *    bài) — một tài khoản xem cho nhiều người là chuyện thường
                     *  • taiKhoan    = ai đang đăng nhập lúc bấm */
                    tenTrenLaSo: r.readerName || '(không ghi tên)',
                    taiKhoan: laKhach ? 'Khách (chưa đăng nhập)' : (u?.name || u?.email || '(không rõ)'),
                    email: laKhach ? '' : (u?.email || ''),
                    anh: laKhach ? '' : (u?.picture || ''),
                    tool: r.tool || 'tarot',
                    question: r.question,
                    spread: r.spread,
                    ip: r.ip || '',
                    soLa,
                    coAi: !!r.aiAnswer,
                    aiModel: r.aiModel || '',
                    createdAt: r.createdAt,
                }
            }),
        })
    } catch (err: any) {
        if (err?.code === 'P2021' || /does not exist/i.test(String(err?.message || ''))) {
            res.status(503).json({ success: false, error: 'Chưa tạo bảng tarot.', code: 'CHUA_MIGRATE' })
            return
        }
        console.error('[admin] tarot-readings:', err?.message)
        res.status(500).json({ success: false, error: errMsg(err, 'Không đọc được danh sách lượt') })
    }
})

/* GET /admin/tarot-visits — ai vào trang, lúc nào, từ IP nào.
 *
 * Tách khỏi /tarot-readings vì hai thứ khác nhau: vào trang rồi thoát cũng là
 * một lượt truy cập, nhưng KHÔNG phải một lượt xem bài. */
router.get('/tarot-visits', async (req: Request, res: Response) => {
    try {
        const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 200)
        const rows: any[] = await (prisma as any).tarotVisit.findMany({
            orderBy: { createdAt: 'desc' },
            take: limit,
        })

        const idThat = [...new Set(rows.map(r => r.userId).filter((u: string) => u && !u.startsWith('guest:')))]
        const hoSo = new Map<string, any>()
        if (idThat.length) {
            const us: any[] = await (prisma as any).tarotUser.findMany({
                where: { id: { in: idThat } },
                select: { id: true, name: true, email: true },
            })
            us.forEach(u => hoSo.set(u.id, u))
        }

        res.json({
            success: true,
            data: rows.map(r => {
                const laKhach = !r.userId || String(r.userId).startsWith('guest:')
                const u = hoSo.get(r.userId)
                return {
                    id: r.id,
                    laKhach,
                    taiKhoan: laKhach ? 'Khách' : (u?.name || u?.email || '(không rõ)'),
                    email: laKhach ? '' : (u?.email || ''),
                    // Mã máy rút gọn để nhận ra cùng một trình duyệt quay lại.
                    maMay: laKhach && r.userId ? String(r.userId).replace('guest:', '').slice(0, 8) : '',
                    ip: r.ip || '',
                    tool: r.tool || 'tarot',
                    thietBi: /Mobile|Android|iPhone/i.test(String(r.userAgent || '')) ? 'Điện thoại' : 'Máy tính',
                    createdAt: r.createdAt,
                }
            }),
        })
    } catch (err: any) {
        if (err?.code === 'P2021' || /does not exist/i.test(String(err?.message || ''))) {
            res.status(503).json({ success: false, error: 'Chưa tạo bảng lượt truy cập.', code: 'CHUA_MIGRATE' })
            return
        }
        console.error('[admin] tarot-visits:', err?.message)
        res.status(500).json({ success: false, error: errMsg(err, 'Không đọc được lượt truy cập') })
    }
})

/* GET /admin/tarot-config — cấu hình AI của trang tarot.
 *
 * KHÔNG trả khoá thật ra ngoài, chỉ trả 4 ký tự cuối để người quản trị nhận ra
 * mình đang dùng khoá nào. Đọc được khoá qua API admin là biến một lần lộ token
 * admin thành một lần lộ khoá OpenAI. */
router.get('/tarot-config', async (_req: Request, res: Response) => {
    try {
        const cf = await (prisma as any).tarotSetting.findUnique({ where: { id: 'default' } })
        res.json({
            success: true,
            data: {
                provider: cf?.provider || 'openai',
                coKhoa: !!cf?.openaiApiKey,
                duoiKhoa: cf?.openaiApiKey ? `••••${String(cf.openaiApiKey).slice(-4)}` : '',
                model: cf?.model || 'gpt-5.6-terra',
                reasoningEffort: cf?.reasoningEffort || 'medium',
                aiDailyLimit: cf?.aiDailyLimit ?? 20,
                aiDailyLimitIp: cf?.aiDailyLimitIp ?? 60,
                requireLogin: !!cf?.requireLogin,
                visionProvider: cf?.visionProvider || 'openai',
                coKhoaThiGiac: !!cf?.visionApiKey,
                duoiKhoaThiGiac: cf?.visionApiKey ? `••••${String(cf.visionApiKey).slice(-4)}` : '',
                visionModel: cf?.visionModel || 'gpt-5.6-terra',
                // Phần nhìn ảnh THỰC SỰ sẽ chạy bằng gì (sau khi tính dùng-chung-khoá)
                thiGiacThucTe: (() => {
                    const tg = chonThiGiac({ visionProvider: cf?.visionProvider, visionApiKey: cf?.visionApiKey, visionModel: cf?.visionModel, provider: cf?.provider, textApiKey: cf?.openaiApiKey })
                    return tg ? { nha: tg.nha, model: tg.model, dungKhoaChu: tg.dungKhoaChu } : null
                })(),
                /* ─── Thu tiền lượt luận giải AI ───
                 * Số tài khoản KHÔNG che: nó nằm sẵn trong mã QR mà ai vào trang
                 * cũng quét được, che ở đây chỉ làm chủ trang khó đối chiếu. */
                creditEnabled: !!cf?.creditEnabled,
                freeDailyLimit: cf?.freeDailyLimit ?? 3,
                bankBin: cf?.bankBin || '',
                bankAccountNo: cf?.bankAccountNo || '',
                bankAccountName: cf?.bankAccountName || '',
                creditPackages: cf?.creditPackages || '',
                updatedAt: cf?.updatedAt || null,
            },
        })
    } catch (err: any) {
        if (err?.code === 'P2021' || /does not exist/i.test(String(err?.message || ''))) {
            res.status(503).json({ success: false, error: 'Chưa tạo bảng tarot.', code: 'CHUA_MIGRATE' })
            return
        }
        console.error('[admin] tarot-config GET:', err?.message)
        res.status(500).json({ success: false, error: errMsg(err, 'Không đọc được cấu hình tarot') })
    }
})

/* PUT /admin/tarot-config — nhập/đổi khoá OpenAI, model, mức suy luận, trần lượt.
 * Gửi openaiApiKey = chuỗi rỗng để XOÁ khoá (tắt AI). Không gửi trường nào thì
 * giữ nguyên trường đó. */
router.put('/tarot-config', async (req: Request, res: Response) => {
    try {
        const MUC = ['none', 'low', 'medium', 'high', 'xhigh', 'max']
        const NHA = ['openai', 'deepseek']
        const data: any = {}

        if (req.body?.provider !== undefined) {
            const p = String(req.body.provider || '').trim().toLowerCase()
            if (!NHA.includes(p)) {
                res.status(400).json({ success: false, error: `Nhà cung cấp phải là: ${NHA.join(' hoặc ')}` })
                return
            }
            data.provider = p
        }

        if (req.body?.openaiApiKey !== undefined) {
            const key = String(req.body.openaiApiKey || '').trim()
            // Ô nhập hiển thị khoá đã che; người dùng bấm Lưu mà không sửa thì
            // đừng ghi đè khoá thật bằng mấy dấu chấm.
            if (key.startsWith('••')) {
                /* bỏ qua */
            } else if (!key) {
                data.openaiApiKey = null
            } else if (key.length < 20) {
                res.status(400).json({ success: false, error: 'Khoá OpenAI trông không hợp lệ (quá ngắn).' })
                return
            } else {
                data.openaiApiKey = key
            }
        }
        if (req.body?.model !== undefined) data.model = String(req.body.model || '').trim().slice(0, 80) || 'gpt-5.6-terra'
        if (req.body?.reasoningEffort !== undefined) {
            const m = String(req.body.reasoningEffort || '').trim()
            if (!MUC.includes(m)) {
                res.status(400).json({ success: false, error: `Mức suy luận phải là một trong: ${MUC.join(', ')}` })
                return
            }
            data.reasoningEffort = m
        }
        if (req.body?.aiDailyLimit !== undefined) {
            const n = Number(req.body.aiDailyLimit)
            if (!Number.isFinite(n) || n < 0 || n > 1000) {
                res.status(400).json({ success: false, error: 'Trần lượt AI mỗi ngày phải trong khoảng 0–1000 (0 = không giới hạn).' })
                return
            }
            data.aiDailyLimit = Math.floor(n)
        }
        if (req.body?.aiDailyLimitIp !== undefined) {
            const n = Number(req.body.aiDailyLimitIp)
            if (!Number.isFinite(n) || n < 0 || n > 5000) {
                res.status(400).json({ success: false, error: 'Trần lượt AI theo IP phải trong khoảng 0–5000 (0 = không giới hạn).' })
                return
            }
            data.aiDailyLimitIp = Math.floor(n)
        }
        if (req.body?.requireLogin !== undefined) data.requireLogin = !!req.body.requireLogin

        /* Khoá THỊ GIÁC. DeepSeek (deepseek-flash) nhìn được ảnh từ 28/09 và dùng
         * CHUNG khoá phần chữ khi ô khoá thị giác để trống — xem chonThiGiac. */
        if (req.body?.visionProvider !== undefined) {
            const p2 = String(req.body.visionProvider || '').trim().toLowerCase()
            if (!['deepseek', 'openai', 'gemini'].includes(p2)) {
                res.status(400).json({ success: false, error: 'Nhà cung cấp AI nhìn ảnh phải là: deepseek, openai hoặc gemini' })
                return
            }
            data.visionProvider = p2
        }
        if (req.body?.visionModel !== undefined) data.visionModel = String(req.body.visionModel || '').trim().slice(0, 80) || 'gpt-5.6-terra'
        if (req.body?.visionApiKey !== undefined) {
            const k2 = String(req.body.visionApiKey || '').trim()
            if (k2.startsWith('••')) { /* ô hiển thị khoá đã che — bỏ qua, đừng xoá khoá thật */ }
            else if (!k2) data.visionApiKey = null
            else if (k2.length < 20) {
                res.status(400).json({ success: false, error: 'Khoá AI nhìn ảnh trông không hợp lệ (quá ngắn).' })
                return
            } else data.visionApiKey = k2
        }

        /* ─── Thu tiền lượt luận giải AI ─────────────────────────────────
         * BẬT CÔNG TẮC MÀ CHƯA KHAI TÀI KHOẢN NHẬN TIỀN = chặn hết người xem:
         * hết lượt miễn phí là họ gặp panel nạp, mà panel không dựng nổi QR vì
         * không có số tài khoản. Chặn ngay tại đây, đừng để phát hiện qua tin
         * nhắn than phiền. */
        if (req.body?.creditEnabled !== undefined) data.creditEnabled = !!req.body.creditEnabled
        if (req.body?.freeDailyLimit !== undefined) {
            const n = Number(req.body.freeDailyLimit)
            if (!Number.isFinite(n) || n < 0 || n > 100) {
                res.status(400).json({ success: false, error: 'Số lượt miễn phí mỗi ngày phải trong khoảng 0–100 (0 = thu tiền ngay từ lượt đầu).' })
                return
            }
            data.freeDailyLimit = Math.floor(n)
        }
        if (req.body?.bankBin !== undefined) {
            const bin = String(req.body.bankBin || '').trim()
            if (bin && !/^\d{6}$/.test(bin)) {
                res.status(400).json({ success: false, error: 'Mã ngân hàng (BIN) phải là 6 chữ số, ví dụ 970422 cho MBBank.' })
                return
            }
            data.bankBin = bin || null
        }
        if (req.body?.bankAccountNo !== undefined) {
            const stk = String(req.body.bankAccountNo || '').trim()
            if (stk && !/^[0-9]{4,20}$/.test(stk)) {
                res.status(400).json({ success: false, error: 'Số tài khoản chỉ gồm chữ số (4–20 ký tự).' })
                return
            }
            data.bankAccountNo = stk || null
        }
        if (req.body?.bankAccountName !== undefined) {
            data.bankAccountName = String(req.body.bankAccountName || '').trim().slice(0, 120) || null
        }
        if (req.body?.creditPackages !== undefined) {
            const raw = String(req.body.creditPackages || '').trim()
            if (!raw) data.creditPackages = null
            else {
                let goi: any
                try { goi = JSON.parse(raw) } catch { goi = null }
                if (!Array.isArray(goi) || !goi.length) {
                    res.status(400).json({ success: false, error: 'Bảng gói nạp phải là danh sách JSON, ví dụ [{"id":"nc5","vnd":10000,"credits":5}].' })
                    return
                }
                const xau = goi.find((g: any) => !g?.id || !(Number(g?.vnd) > 0) || !(Number(g?.credits) > 0))
                if (xau) {
                    res.status(400).json({ success: false, error: 'Mỗi gói phải có id, vnd > 0 và credits > 0.' })
                    return
                }
                data.creditPackages = JSON.stringify(goi.slice(0, 8).map((g: any) => ({
                    id: String(g.id).slice(0, 20),
                    vnd: Math.round(Number(g.vnd)),
                    credits: Math.round(Number(g.credits)),
                })))
            }
        }

        if (data.creditEnabled) {
            const cfCu: any = await (prisma as any).tarotSetting.findUnique({ where: { id: 'default' } }).catch(() => null)
            const bin = data.bankBin !== undefined ? data.bankBin : cfCu?.bankBin
            const stk = data.bankAccountNo !== undefined ? data.bankAccountNo : cfCu?.bankAccountNo
            if (!bin || !stk) {
                res.status(400).json({ success: false, error: 'Muốn bật thu credit thì phải khai đủ ngân hàng và số tài khoản nhận tiền trước — không có thì người xem hết lượt miễn phí sẽ không nạp được.' })
                return
            }
        }

        const cf = await (prisma as any).tarotSetting.upsert({
            where: { id: 'default' },
            create: { id: 'default', ...data },
            update: data,
        })
        res.json({
            success: true,
            data: {
                provider: cf.provider || 'openai',
                coKhoa: !!cf.openaiApiKey,
                duoiKhoa: cf.openaiApiKey ? `••••${String(cf.openaiApiKey).slice(-4)}` : '',
                model: cf.model,
                reasoningEffort: cf.reasoningEffort,
                aiDailyLimit: cf.aiDailyLimit,
                aiDailyLimitIp: cf.aiDailyLimitIp ?? 60,
                requireLogin: !!cf.requireLogin,
                visionProvider: cf.visionProvider || 'openai',
                coKhoaThiGiac: !!cf.visionApiKey,
                duoiKhoaThiGiac: cf.visionApiKey ? `••••${String(cf.visionApiKey).slice(-4)}` : '',
                visionModel: cf.visionModel || 'gpt-5.6-terra',
                thiGiacThucTe: (() => {
                    const tg = chonThiGiac({ visionProvider: cf.visionProvider, visionApiKey: cf.visionApiKey, visionModel: cf.visionModel, provider: cf.provider, textApiKey: cf.openaiApiKey })
                    return tg ? { nha: tg.nha, model: tg.model, dungKhoaChu: tg.dungKhoaChu } : null
                })(),
                creditEnabled: !!cf.creditEnabled,
                freeDailyLimit: cf.freeDailyLimit ?? 3,
                bankBin: cf.bankBin || '',
                bankAccountNo: cf.bankAccountNo || '',
                bankAccountName: cf.bankAccountName || '',
                creditPackages: cf.creditPackages || '',
                updatedAt: cf.updatedAt,
            },
        })
    } catch (err: any) {
        if (err?.code === 'P2021' || /does not exist/i.test(String(err?.message || ''))) {
            res.status(503).json({ success: false, error: 'Chưa tạo bảng tarot.', code: 'CHUA_MIGRATE' })
            return
        }
        console.error('[admin] tarot-config PUT:', err?.message)
        res.status(500).json({ success: false, error: errMsg(err, 'Không lưu được cấu hình tarot') })
    }
})

/* GET /admin/tarot-stats — lượt xem tarot ở studio.kengi.vn.
 *
 * Trang tarot đứng ngoài hệ bán lẻ nên không có chỗ nào trong dashboard cửa
 * hàng đếm hộ. Số liệu lấy thẳng từ 2 bảng registry: mỗi lần lật đủ bài là một
 * dòng TarotReading, mỗi người đăng nhập Google là một dòng TarotUser.
 *
 * Trả cả mốc ngày để trang admin vẽ được cột 14 ngày mà không phải gọi nhiều lần. */
router.get('/tarot-stats', async (_req: Request, res: Response) => {
    try {
        const p = prisma as any
        const now = new Date()
        const dauNgay = new Date(now.getFullYear(), now.getMonth(), now.getDate())
        const bay = new Date(dauNgay.getTime() - 6 * 86400000)
        const bamuoi = new Date(dauNgay.getTime() - 29 * 86400000)

        /* Chạy TUẦN TỰ chứ không Promise.all: pool prod chỉ 5 kết nối, trang
         * admin còn nhiều thẻ khác gọi song song. */
        const soNguoi = await p.tarotUser.count()
        // Khách vãng lai: userId dạng 'guest:<mã>', đếm số mã khác nhau.
        let soKhach = 0
        try {
            const r: any[] = await p.$queryRawUnsafe(
                `SELECT COUNT(DISTINCT "userId")::int AS so FROM "TarotReading" WHERE "userId" LIKE 'guest:%'`
            )
            soKhach = Number(r?.[0]?.so ?? 0)
        } catch { /* bảng chưa có cột/dữ liệu */ }
        const soLuot = await p.tarotReading.count()
        const luotHomNay = await p.tarotReading.count({ where: { createdAt: { gte: dauNgay } } })
        const luot7Ngay = await p.tarotReading.count({ where: { createdAt: { gte: bay } } })
        const luot30Ngay = await p.tarotReading.count({ where: { createdAt: { gte: bamuoi } } })
        const nguoiMoi7Ngay = await p.tarotUser.count({ where: { createdAt: { gte: bay } } })
        const dangHoatDong7Ngay = await p.tarotUser.count({ where: { lastLoginAt: { gte: bay } } })

        // Cột theo ngày (14 ngày gần nhất) — gộp ở DB cho nhẹ.
        const moc = new Date(dauNgay.getTime() - 13 * 86400000)
        const theoNgay: any[] = await p.$queryRawUnsafe(
            `SELECT to_char("createdAt" AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS ngay,
                    COUNT(*)::int AS soLuot
             FROM "TarotReading"
             WHERE "createdAt" >= $1
             GROUP BY 1 ORDER BY 1`,
            moc
        )

        // Ai xem nhiều nhất — để biết là người thật hay một máy bấm liên tục.
        const topNguoi: any[] = await p.$queryRawUnsafe(
            `SELECT u."email", u."name", COUNT(r.*)::int AS "soLuot", MAX(r."createdAt") AS "lanCuoi"
             FROM "TarotUser" u LEFT JOIN "TarotReading" r ON r."userId" = u."id"
             GROUP BY u."id", u."email", u."name"
             ORDER BY COUNT(r.*) DESC, MAX(r."createdAt") DESC NULLS LAST
             LIMIT 10`
        )

        /* Lượt TRUY CẬP (mở trang) — khác hẳn lượt xem bài. Bảng mới nên có thể
         * chưa tồn tại ở môi trường chưa migrate. */
        let truyCap = { tong: 0, homNay: 0, ngay7: 0 }
        try {
            truyCap = {
                tong: await p.tarotVisit.count(),
                homNay: await p.tarotVisit.count({ where: { createdAt: { gte: dauNgay } } }),
                ngay7: await p.tarotVisit.count({ where: { createdAt: { gte: bay } } }),
            }
        } catch { /* chưa tạo bảng TarotVisit */ }

        const ganNhat = await p.tarotReading.findFirst({
            orderBy: { createdAt: 'desc' },
            select: { createdAt: true, question: true, spread: true },
        })

        /* Tách theo công cụ: tarot, thần số học, tử vi, bản đồ sao. Cột `tool`
         * mới có sau nên bảng cũ chưa migrate thì coi như tất cả là tarot. */
        let theoCongCu: { tool: string; soLuot: number }[] = []
        try {
            const rows: any[] = await p.$queryRawUnsafe(
                `SELECT COALESCE("tool", 'tarot') AS tool, COUNT(*)::int AS so
                 FROM "TarotReading" GROUP BY 1 ORDER BY 2 DESC`
            )
            theoCongCu = rows.map(r => ({ tool: r.tool, soLuot: Number(r.so ?? 0) }))
        } catch { /* chưa có cột tool */ }

        res.json({
            success: true,
            data: {
                soNguoi, soKhach, soLuot, luotHomNay, luot7Ngay, luot30Ngay,
                nguoiMoi7Ngay, dangHoatDong7Ngay,
                ganNhat, theoCongCu, truyCap,
                theoNgay: theoNgay.map(r => ({ ngay: r.ngay, soLuot: Number(r.soluot ?? r.soLuot ?? 0) })),
                topNguoi: topNguoi.map(r => ({
                    email: r.email,
                    name: r.name || '',
                    soLuot: Number(r.soLuot ?? 0),
                    lanCuoi: r.lanCuoi || null,
                })),
            },
        })
    } catch (err: any) {
        // Bảng chưa tạo (chưa chạy /admin/migrate-tarot) thì nói thẳng, đừng để
        // thẻ trên trang admin hiện "lỗi máy chủ" chung chung.
        if (err?.code === 'P2021' || /does not exist/i.test(String(err?.message || ''))) {
            res.status(503).json({
                success: false,
                error: 'Chưa tạo bảng tarot. Gọi POST /api/admin/migrate-tarot một lần.',
                code: 'CHUA_MIGRATE',
            })
            return
        }
        console.error('[admin] tarot-stats:', err?.message)
        res.status(500).json({ success: false, error: errMsg(err, 'Không đọc được số liệu tarot') })
    }
})

/* ═══════════════════════════════════════════════════════════════════════════
 *  DUYỆT ĐƠN NẠP CREDIT — đối soát bằng TAY
 *
 *  Không có webhook ngân hàng nào ở đây (chủ trang chốt duyệt tay 27/08/2026).
 *  Quy trình: người xem chọn gói → máy chủ sinh mã NCxxxxxx → họ chuyển khoản
 *  kèm mã đó → chủ trang mở app ngân hàng, thấy tiền về, vào đây bấm duyệt.
 *
 *  ĐỐI CHIẾU TRƯỚC KHI BẤM. Nút này CỘNG TIỀN THẬT vào ví người ta và không có
 *  đường lùi: đã cộng rồi thì người dùng tiêu ngay lượt sau.
 * ═══════════════════════════════════════════════════════════════════════════ */

/* GET /admin/tarot-topups — danh sách đơn nạp, mặc định xem đơn đang chờ. */
router.get('/tarot-topups', async (req: Request, res: Response) => {
    try {
        const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100)
        const trangThai = String(req.query.status || 'pending')
        const where = ['pending', 'paid', 'cancelled'].includes(trangThai) ? { status: trangThai } : {}

        const rows: any[] = await (prisma as any).tarotTopupOrder.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            take: limit,
        })

        /* Tra hồ sơ Google MỘT LƯỢT cho tất cả id — pool chỉ 1 kết nối, tra từng
         * dòng là 30 vòng đi về cho một cái bảng 30 dòng. */
        const idNguoi = [...new Set(rows.map(r => r.userId).filter(Boolean))]
        const hoSo = new Map<string, any>()
        if (idNguoi.length) {
            const us: any[] = await (prisma as any).tarotUser.findMany({
                where: { id: { in: idNguoi } },
                select: { id: true, name: true, email: true },
            })
            us.forEach(u => hoSo.set(u.id, u))
        }

        // Số dư hiện tại, cũng một lượt.
        const vi = new Map<string, number>()
        if (idNguoi.length) {
            const tks: any[] = await (prisma as any).tarotCreditAccount.findMany({
                where: { userId: { in: idNguoi } },
                select: { userId: true, balance: true },
            })
            tks.forEach(t => vi.set(t.userId, t.balance))
        }

        res.json({
            success: true,
            data: rows.map(r => ({
                id: r.id,
                code: r.code,
                userId: r.userId,
                email: hoSo.get(r.userId)?.email || r.email || '',
                name: hoSo.get(r.userId)?.name || r.name || '',
                soDuHienTai: vi.get(r.userId) ?? 0,
                vnd: r.vnd,
                credits: r.credits,
                status: r.status,
                note: r.note || '',
                paidAt: r.paidAt,
                createdAt: r.createdAt,
            })),
        })
    } catch (err: any) {
        if (err?.code === 'P2021' || /does not exist/i.test(String(err?.message || ''))) {
            res.status(503).json({ success: false, error: 'Chưa tạo bảng credit. Gọi POST /api/admin/migrate-tarot một lần.', code: 'CHUA_MIGRATE' })
            return
        }
        console.error('[admin] tarot-topups:', err?.message)
        res.status(500).json({ success: false, error: errMsg(err, 'Không đọc được danh sách đơn nạp') })
    }
})

/* POST /admin/tarot-topups/:id/confirm — xác nhận đã nhận tiền, cộng credit. */
router.post('/tarot-topups/:id/confirm', async (req: Request, res: Response) => {
    try {
        const id = String(req.params.id || '')
        const ghiChu = String(req.body?.note || '').trim().slice(0, 300) || null

        /* CHỐT TRẠNG THÁI TRƯỚC, CỘNG TIỀN SAU — và chốt bằng updateMany có điều
         * kiện status='pending'. Hai tab admin cùng bấm duyệt một đơn thì tab
         * thứ hai nhận count = 0 và dừng lại; cộng tiền trước rồi mới đổi trạng
         * thái là cộng đúp, người dùng được không hai lần tiền. */
        const chot = await (prisma as any).tarotTopupOrder.updateMany({
            where: { id, status: 'pending' },
            data: { status: 'paid', paidAt: new Date(), note: ghiChu },
        })
        if (!chot.count) {
            const don = await (prisma as any).tarotTopupOrder.findUnique({ where: { id } })
            res.status(409).json({
                success: false,
                error: don ? `Đơn này đã ở trạng thái "${don.status}" rồi, không duyệt lại được.` : 'Không tìm thấy đơn nạp này.',
            })
            return
        }

        const don = await (prisma as any).tarotTopupOrder.findUnique({ where: { id } })
        const tk = await (prisma as any).tarotCreditAccount.upsert({
            where: { userId: don.userId },
            create: { userId: don.userId, balance: don.credits },
            update: { balance: { increment: don.credits } },
        })
        await (prisma as any).tarotCreditLedger.create({
            data: { userId: don.userId, delta: don.credits, reason: 'topup', orderId: don.id, balance: tk.balance },
        }).catch((e: any) => console.error('[admin] không ghi được sổ credit:', e?.message))

        res.json({ success: true, data: { code: don.code, credits: don.credits, soDuMoi: tk.balance } })
    } catch (err: any) {
        if (err?.code === 'P2021' || /does not exist/i.test(String(err?.message || ''))) {
            res.status(503).json({ success: false, error: 'Chưa tạo bảng credit. Gọi POST /api/admin/migrate-tarot một lần.', code: 'CHUA_MIGRATE' })
            return
        }
        console.error('[admin] tarot-topups confirm:', err?.message)
        res.status(500).json({ success: false, error: errMsg(err, 'Không duyệt được đơn nạp') })
    }
})

/* POST /admin/tarot-topups/:id/cancel — huỷ đơn treo (chuyển nhầm, bỏ ngang). */
router.post('/tarot-topups/:id/cancel', async (req: Request, res: Response) => {
    try {
        const id = String(req.params.id || '')
        const ghiChu = String(req.body?.note || '').trim().slice(0, 300) || null
        const chot = await (prisma as any).tarotTopupOrder.updateMany({
            where: { id, status: 'pending' },
            data: { status: 'cancelled', note: ghiChu },
        })
        if (!chot.count) {
            res.status(409).json({ success: false, error: 'Đơn này không còn ở trạng thái chờ nên không huỷ được.' })
            return
        }
        res.json({ success: true })
    } catch (err: any) {
        console.error('[admin] tarot-topups cancel:', err?.message)
        res.status(500).json({ success: false, error: errMsg(err, 'Không huỷ được đơn nạp') })
    }
})

/* POST /admin/migrate-tarot — CHỈ tạo 2 bảng của trang tarot.
 *
 * Tách khỏi /migrate vì /migrate quét TOÀN BỘ schema cửa hàng: hàng trăm câu
 * ALTER (dù no-op vẫn xin khoá ACCESS EXCLUSIVE) chạy trên pool 5 kết nối. Bật
 * tính năng cho một trang xem tarot không đáng để đụng vào dữ liệu bán hàng của
 * 9 cửa hàng lúc 18–20h. Hai bảng này nằm ở registry, không liên quan cửa hàng
 * nào — chạy riêng gọn hơn nhiều. */
router.post('/migrate-tarot', async (_req: Request, res: Response) => {
    try {
        const cauLenh = [
            `CREATE TABLE IF NOT EXISTS "TarotUser" (
                "id" TEXT NOT NULL,
                "googleSub" TEXT NOT NULL,
                "email" TEXT NOT NULL,
                "name" TEXT,
                "picture" TEXT,
                "locale" TEXT,
                "lastLoginAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT "TarotUser_pkey" PRIMARY KEY ("id")
            )`,
            `CREATE UNIQUE INDEX IF NOT EXISTS "TarotUser_googleSub_key" ON "TarotUser"("googleSub")`,
            `CREATE INDEX IF NOT EXISTS "TarotUser_email_idx" ON "TarotUser"("email")`,
            `CREATE TABLE IF NOT EXISTS "TarotReading" (
                "id" TEXT NOT NULL,
                "userId" TEXT NOT NULL,
                "question" TEXT NOT NULL,
                "readerName" TEXT,
                "topic" TEXT,
                "spread" TEXT NOT NULL DEFAULT 'three',
                "cards" TEXT NOT NULL,
                "summary" TEXT,
                "aiAnswer" TEXT,
                "aiReading" TEXT,
                "aiModel" TEXT,
                "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT "TarotReading_pkey" PRIMARY KEY ("id")
            )`,
            `CREATE INDEX IF NOT EXISTS "TarotReading_userId_createdAt_idx" ON "TarotReading"("userId", "createdAt")`,
            // Cấu hình AI — một dòng duy nhất id='default', khoá OpenAI nhập ở trang admin.
            `CREATE TABLE IF NOT EXISTS "TarotSetting" (
                "id" TEXT NOT NULL DEFAULT 'default',
                "provider" TEXT NOT NULL DEFAULT 'openai',
                "openaiApiKey" TEXT,
                "model" TEXT NOT NULL DEFAULT 'gpt-5.6-terra',
                "reasoningEffort" TEXT NOT NULL DEFAULT 'medium',
                "aiDailyLimit" INTEGER NOT NULL DEFAULT 20,
                "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT "TarotSetting_pkey" PRIMARY KEY ("id")
            )`,
            // Bảng có từ trước các bản thêm cột thì bổ sung cho đủ.
            `ALTER TABLE "TarotSetting" ADD COLUMN IF NOT EXISTS "aiDailyLimit" INTEGER NOT NULL DEFAULT 20`,
            `ALTER TABLE "TarotSetting" ADD COLUMN IF NOT EXISTS "provider" TEXT NOT NULL DEFAULT 'openai'`,
            // Phân biệt lượt tarot với lượt "xem chi tiết" của thần số học/tử vi/bản đồ sao.
            `ALTER TABLE "TarotReading" ADD COLUMN IF NOT EXISTS "tool" TEXT NOT NULL DEFAULT 'tarot'`,
            `CREATE INDEX IF NOT EXISTS "TarotReading_tool_createdAt_idx" ON "TarotReading"("tool", "createdAt")`,
            // Khách vãng lai (không đăng nhập) — userId dạng 'guest:<uuid>', ip để chặn đốt hạn mức AI.
            `ALTER TABLE "TarotReading" ADD COLUMN IF NOT EXISTS "ip" TEXT`,
            `CREATE INDEX IF NOT EXISTS "TarotReading_ip_createdAt_idx" ON "TarotReading"("ip", "createdAt")`,
            `ALTER TABLE "TarotSetting" ADD COLUMN IF NOT EXISTS "aiDailyLimitIp" INTEGER NOT NULL DEFAULT 60`,
            `ALTER TABLE "TarotSetting" ADD COLUMN IF NOT EXISTS "requireLogin" BOOLEAN NOT NULL DEFAULT false`,
            // Khoá riêng cho phần nhìn ảnh (xem chỉ tay) — DeepSeek không nhìn được ảnh.
            `ALTER TABLE "TarotSetting" ADD COLUMN IF NOT EXISTS "visionProvider" TEXT NOT NULL DEFAULT 'openai'`,
            `ALTER TABLE "TarotSetting" ADD COLUMN IF NOT EXISTS "visionApiKey" TEXT`,
            `ALTER TABLE "TarotSetting" ADD COLUMN IF NOT EXISTS "visionModel" TEXT NOT NULL DEFAULT 'gpt-5.6-terra'`,
            // Lượt truy cập trang — bảng RIÊNG, không trộn vào TarotReading kẻo
            // phồng con số "lượt xem bài".
            `CREATE TABLE IF NOT EXISTS "TarotVisit" (
                "id" TEXT NOT NULL,
                "userId" TEXT,
                "ip" TEXT,
                "tool" TEXT NOT NULL DEFAULT 'tarot',
                "userAgent" TEXT,
                "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT "TarotVisit_pkey" PRIMARY KEY ("id")
            )`,
            `CREATE INDEX IF NOT EXISTS "TarotVisit_createdAt_idx" ON "TarotVisit"("createdAt")`,
            `CREATE INDEX IF NOT EXISTS "TarotVisit_userId_idx" ON "TarotVisit"("userId")`,

            /* ─── CREDIT: thu tiền lượt luận giải AI, nạp qua QR VietQR ───────
             * Ba bảng này chỉ được ĐỘNG TỚI khi chủ trang bật công tắc
             * creditEnabled. Tạo sẵn ở đây để lúc bật không phải chạy migrate
             * lần nữa (bật công tắc mà bảng chưa có = trang tự tắt tính năng AI
             * cho toàn bộ người xem, không ai hiểu vì sao). */
            `ALTER TABLE "TarotSetting" ADD COLUMN IF NOT EXISTS "creditEnabled" BOOLEAN NOT NULL DEFAULT false`,
            `ALTER TABLE "TarotSetting" ADD COLUMN IF NOT EXISTS "freeDailyLimit" INTEGER NOT NULL DEFAULT 3`,
            `ALTER TABLE "TarotSetting" ADD COLUMN IF NOT EXISTS "bankBin" TEXT`,
            `ALTER TABLE "TarotSetting" ADD COLUMN IF NOT EXISTS "bankAccountNo" TEXT`,
            `ALTER TABLE "TarotSetting" ADD COLUMN IF NOT EXISTS "bankAccountName" TEXT`,
            `ALTER TABLE "TarotSetting" ADD COLUMN IF NOT EXISTS "creditPackages" TEXT`,
            `CREATE TABLE IF NOT EXISTS "TarotCreditAccount" (
                "userId" TEXT NOT NULL,
                "balance" INTEGER NOT NULL DEFAULT 0,
                "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT "TarotCreditAccount_pkey" PRIMARY KEY ("userId")
            )`,
            `CREATE TABLE IF NOT EXISTS "TarotCreditLedger" (
                "id" TEXT NOT NULL,
                "userId" TEXT NOT NULL,
                "delta" INTEGER NOT NULL,
                "reason" TEXT NOT NULL,
                "orderId" TEXT,
                "balance" INTEGER NOT NULL,
                "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT "TarotCreditLedger_pkey" PRIMARY KEY ("id")
            )`,
            `CREATE INDEX IF NOT EXISTS "TarotCreditLedger_userId_createdAt_idx" ON "TarotCreditLedger"("userId", "createdAt")`,
            `CREATE TABLE IF NOT EXISTS "TarotTopupOrder" (
                "id" TEXT NOT NULL,
                "code" TEXT NOT NULL,
                "userId" TEXT NOT NULL,
                "email" TEXT,
                "name" TEXT,
                "vnd" INTEGER NOT NULL,
                "credits" INTEGER NOT NULL,
                "status" TEXT NOT NULL DEFAULT 'pending',
                "note" TEXT,
                "paidAt" TIMESTAMP(3),
                "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT "TarotTopupOrder_pkey" PRIMARY KEY ("id")
            )`,
            // Mã nội dung chuyển khoản phải DUY NHẤT: trùng mã là tiền đã vào
            // tài khoản mà không biết cộng cho ai.
            `CREATE UNIQUE INDEX IF NOT EXISTS "TarotTopupOrder_code_key" ON "TarotTopupOrder"("code")`,
            `CREATE INDEX IF NOT EXISTS "TarotTopupOrder_status_createdAt_idx" ON "TarotTopupOrder"("status", "createdAt")`,
            `CREATE INDEX IF NOT EXISTS "TarotTopupOrder_userId_createdAt_idx" ON "TarotTopupOrder"("userId", "createdAt")`,
        ]
        for (const sql of cauLenh) await (prisma as any).$executeRawUnsafe(sql)

        // Đọc lại từ information_schema để trả bằng chứng bảng đã có thật.
        const bang: any[] = await (prisma as any).$queryRawUnsafe(
            `SELECT table_name FROM information_schema.tables
             WHERE table_schema = 'public' AND table_name IN
                   ('TarotUser','TarotReading','TarotSetting','TarotVisit',
                    'TarotCreditAccount','TarotCreditLedger','TarotTopupOrder')
             ORDER BY table_name`
        )
        res.json({ success: true, data: { tables: bang.map(r => r.table_name) } })
    } catch (err: any) {
        console.error('[admin] migrate-tarot:', err?.message)
        res.status(500).json({ success: false, error: errMsg(err, 'Không tạo được bảng tarot') })
    }
})

router.post('/migrate', async (_req: Request, res: Response) => {
    try {
        // Registry migrations
        await (prisma as any).$executeRawUnsafe(`ALTER TABLE "Store" ADD COLUMN IF NOT EXISTS "plan" TEXT NOT NULL DEFAULT 'full'`)
        await (prisma as any).$executeRawUnsafe(`ALTER TABLE "Store" ADD COLUMN IF NOT EXISTS "addOns" TEXT NOT NULL DEFAULT '[]'`)
        await (prisma as any).$executeRawUnsafe(`ALTER TABLE "Store" ADD COLUMN IF NOT EXISTS "extraBranches" INTEGER NOT NULL DEFAULT 0`)
        await (prisma as any).$executeRawUnsafe(`ALTER TABLE "Store" ADD COLUMN IF NOT EXISTS "hasWebhooks" BOOLEAN NOT NULL DEFAULT false`)
        await (prisma as any).$executeRawUnsafe(`ALTER TABLE "Store" ADD COLUMN IF NOT EXISTS "hasOnlineChannels" BOOLEAN NOT NULL DEFAULT false`)
        await (prisma as any).$executeRawUnsafe(`ALTER TABLE "Store" ADD COLUMN IF NOT EXISTS "hasFanpages" BOOLEAN NOT NULL DEFAULT false`)
        await (prisma as any).$executeRawUnsafe(`ALTER TABLE "Store" ADD COLUMN IF NOT EXISTS "hasAiJobs" BOOLEAN NOT NULL DEFAULT false`)
        // mktWorker lọc theo cờ này; thiếu cột thì worker ném P2022 mỗi 60 giây.
        await (prisma as any).$executeRawUnsafe(`ALTER TABLE "Store" ADD COLUMN IF NOT EXISTS "hasMarketing" BOOLEAN NOT NULL DEFAULT false`)
        /* Cửa hàng DEMO (2026-08-15): loại khỏi màn hình giám sát + báo cáo gộp,
         * KHÔNG xoá dữ liệu. KENGIONLINE có ngày 19/07 "bán" 31 iPhone = 1,005
         * tỷ — chủ shop xác nhận là demo; để lẫn thì bảng sức khoẻ kêu oan và
         * doanh thu gộp phồng 1,15 tỷ. Cột chỉ dùng qua SQL thô, KHÔNG thêm vào
         * schema.prisma — client biết cột trước khi mọi store migrate là mọi
         * truy vấn Store sập (kể cả đăng nhập). */
        await (prisma as any).$executeRawUnsafe(`ALTER TABLE "Store" ADD COLUMN IF NOT EXISTS "isDemo" BOOLEAN NOT NULL DEFAULT false`)

        /* NGUYỆT CÁC TAROT (2026-08-15) — bảng registry cho kengi.vn/tarot.
         * Hệ tài khoản đứng riêng (đăng nhập Google), không dính tài khoản cửa
         * hàng, nên đặt ở schema public chứ không phải schema cửa hàng. */
        await (prisma as any).$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "TarotUser" (
                "id" TEXT NOT NULL,
                "googleSub" TEXT NOT NULL,
                "email" TEXT NOT NULL,
                "name" TEXT,
                "picture" TEXT,
                "locale" TEXT,
                "lastLoginAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT "TarotUser_pkey" PRIMARY KEY ("id")
            )`)
        await (prisma as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "TarotUser_googleSub_key" ON "TarotUser"("googleSub")`)
        await (prisma as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "TarotUser_email_idx" ON "TarotUser"("email")`)
        await (prisma as any).$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "TarotReading" (
                "id" TEXT NOT NULL,
                "userId" TEXT NOT NULL,
                "question" TEXT NOT NULL,
                "readerName" TEXT,
                "topic" TEXT,
                "spread" TEXT NOT NULL DEFAULT 'three',
                "cards" TEXT NOT NULL,
                "summary" TEXT,
                "aiAnswer" TEXT,
                "aiReading" TEXT,
                "aiModel" TEXT,
                "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT "TarotReading_pkey" PRIMARY KEY ("id")
            )`)
        await (prisma as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "TarotReading_userId_createdAt_idx" ON "TarotReading"("userId", "createdAt")`)

        // Store schema migrations — platform fees + geocode
        const stores = await prisma.store.findMany({ select: { schema: true, name: true } }) as any[]
        const storeResults: string[] = []
        for (const store of stores) {
            try {
                const sp = getStorePrisma(store.schema)

                /* PHÍ SÀN GIỮ LẠI khi cron dọn xoá đơn sàn cũ (21/10/2026) — xem
                 * lib/phiSanGiuLai.ts. Đặt ĐẦU vòng: thẻ Lãi/Lỗ của MỌI cửa hàng JOIN
                 * bảng này (thiếu bảng thì nó lùi về câu cũ, nhưng cron chép phí sẽ
                 * không xoá đơn nào cho tới khi có bảng). */
                /* NGÀY THẬT CỦA PHIẾU THU KIOTVIET (23/10/2026) — lib/phieuThuKiotViet.ts (DDL_PHIEU_THU_KV, giữ y hệt).
                 * Lịch sử công nợ đọc bảng này để hiện mỗi mã TT một dòng đúng ngày; thiếu bảng thì hiện như cũ. */
                await (sp as any).$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "PhieuThuKV" (
                    "ma" TEXT NOT NULL PRIMARY KEY,
                    "ngay" TIMESTAMP(3) NOT NULL,
                    "soTien" DOUBLE PRECISION,
                    "kvKhachId" TEXT,
                    "nguon" TEXT NOT NULL,
                    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
                )`)

                await (sp as any).$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "PhiSanDon" (
                    "orderNumber" TEXT NOT NULL PRIMARY KEY,
                    "platform" TEXT,
                    "platformFee" DOUBLE PRECISION NOT NULL DEFAULT 0,
                    "netRevenue" DOUBLE PRECISION NOT NULL DEFAULT 0,
                    "nguon" TEXT NOT NULL,
                    "kenhId" TEXT,
                    "lanThu" INTEGER NOT NULL DEFAULT 0,
                    "thuLuc" TIMESTAMP(3),
                    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
                )`)

                /* SHOPEE PILOT (31/10/2026) — kế hoạch / nhật ký ghi / cấu hình của bảng điều khiển
                 * Shopee Pilot. lib/shopeePilot.ts cũng tự tạo lười lần đầu dùng; đây là đường chủ động. */
                for (const sql of SQL_TAO_BANG_PILOT) await (sp as any).$executeRawUnsafe(sql)
                // 01/11/2026: hồ sơ đăng hàng + lịch chạy (SQL_TAO_BANG_PILOT cũng có — viết lại ở đây cho bộ soát migrate thấy)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ShopeePilotConfig" ADD COLUMN IF NOT EXISTS "profiles" TEXT NOT NULL DEFAULT '[]'`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ShopeePilotConfig" ADD COLUMN IF NOT EXISTS "schedule" TEXT NOT NULL DEFAULT '{}'`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ShopeePilotConfig" ADD COLUMN IF NOT EXISTS "nextRunAt" BIGINT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ShopeePilotConfig" ADD COLUMN IF NOT EXISTS "lastRunAt" BIGINT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ShopeePilotConfig" ADD COLUMN IF NOT EXISTS "lastResult" TEXT`)

                /* FACEBOOK PILOT (02/11/2026) — cấu hình / kế hoạch / nhật ký ghi của trang Facebook Pilot.
                 * lib/facebookPilot.ts cũng tự tạo lười lần đầu dùng; đây là đường chủ động. */
                for (const sql of SQL_TAO_BANG_FB_PILOT) await (sp as any).$executeRawUnsafe(sql)

                /* ADS PILOT (05/11/2026) — cấu hình / kế hoạch / nhật ký ghi quảng cáo trong Facebook Pilot.
                 * lib/facebookAdsPilot.ts cũng tự tạo lười lần đầu dùng; đây là đường chủ động. */
                for (const sql of SQL_TAO_BANG_ADS_PILOT) await (sp as any).$executeRawUnsafe(sql)

                /* TIKTOK PILOT (02/11/2026) — cấu hình / kế hoạch / nhật ký ghi của trang TikTok Pilot.
                 * lib/tiktokPilot.ts cũng tự tạo lười lần đầu dùng; đây là đường chủ động. */
                for (const sql of SQL_TAO_BANG_TIKTOK_PILOT) await (sp as any).$executeRawUnsafe(sql)

                /* LAZADA PILOT (14/11/2026) — cấu hình / kế hoạch / nhật ký ghi của trang Lazada Pilot.
                 * lib/lazadaPilot.ts cũng tự tạo lười lần đầu dùng; đây là đường chủ động. */
                for (const sql of SQL_TAO_BANG_LAZADA_PILOT) await (sp as any).$executeRawUnsafe(sql)

                /* NHÂN VIÊN ĐƯỢC TÍNH DOANH SỐ trên phiếu bán (2026-08-15).
                 * Tách hẳn khỏi `createdBy` (người bấm máy): đo thấy HUTI bán
                 * 20+ đơn/ngày, 14 tỷ doanh thu mà chỉ có ĐÚNG 2 tài khoản, cả
                 * cửa hàng ghi chung một login nên `createdBy` không tách được
                 * ai bán. Không đặt khoá ngoại — nhân viên nghỉ việc bị xoá thì
                 * lịch sử doanh số vẫn phải còn; tên lưu kèm để báo cáo cũ đọc
                 * được sau khi hồ sơ đã xoá. */
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Transaction" ADD COLUMN IF NOT EXISTS "salespersonId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Transaction" ADD COLUMN IF NOT EXISTS "salespersonName" TEXT`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Transaction_salespersonId_idx" ON "Transaction"("salespersonId")`)

                // Platform fees (existing)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineOrder" ADD COLUMN IF NOT EXISTS "platformFee" DOUBLE PRECISION NOT NULL DEFAULT 0`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineOrder" ADD COLUMN IF NOT EXISTS "platformFeeRate" DOUBLE PRECISION NOT NULL DEFAULT 0`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineOrder" ADD COLUMN IF NOT EXISTS "netRevenue" DOUBLE PRECISION NOT NULL DEFAULT 0`)
                // Shopee Ads Smart Voucher — chỉ quan sát (2026-06-24)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineOrder" ADD COLUMN IF NOT EXISTS "adsVoucherDiscount" DOUBLE PRECISION NOT NULL DEFAULT 0`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineChannel" ADD COLUMN IF NOT EXISTS "commissionRate" DOUBLE PRECISION NOT NULL DEFAULT 6`)
                // Shopee Video: uỷ quyền CẤP NGƯỜI DÙNG, tách hẳn token bán hàng (2026-09-08).
                // Thiếu cột là onlineChannel.findUnique (SELECT đủ cột) ném P2022 → trang
                // Đơn Hàng Online trắng cho MỌI cửa hàng, không riêng gì Media.
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineChannel" ADD COLUMN IF NOT EXISTS "videoUserId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineChannel" ADD COLUMN IF NOT EXISTS "videoAccessToken" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineChannel" ADD COLUMN IF NOT EXISTS "videoRefreshToken" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineChannel" ADD COLUMN IF NOT EXISTS "videoTokenExpiresAt" TIMESTAMP(3)`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineChannel" ADD COLUMN IF NOT EXISTS "videoAuthAt" TIMESTAMP(3)`)
                // App Shopee Video Management là app RIÊNG → cặp khoá riêng (2026-09-08)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineChannel" ADD COLUMN IF NOT EXISTS "videoPartnerId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineChannel" ADD COLUMN IF NOT EXISTS "videoPartnerKey" TEXT`)
                // Push của app Video (Set Push trên console: video_upload_result_push, uỷ quyền…) ký bằng
                // "Live Push Partner Key" — khoá RIÊNG của trang Set Push, khác videoPartnerKey (2026-10-11)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineChannel" ADD COLUMN IF NOT EXISTS "videoPushKey" TEXT`)
                // Tiến trình đăng video lên sàn theo từng bước (2026-09-08). Bảng SanMedia
                // do sync-schemas tạo ở các cửa hàng đã chạy; cửa hàng chưa có bảng thì
                // ALTER báo lỗi "relation does not exist" — bọc riêng, không chặn phần sau.
                try {
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "SanMedia" ADD COLUMN IF NOT EXISTS "tienTrinhDang" TEXT`)
                    // Khai nội dung AI cho aigc_label của Shopee Video (09/10/2026) — null = chưa khai
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "SanMedia" ADD COLUMN IF NOT EXISTS "coNoiDungAI" BOOLEAN`)
                    /* Video dựng từ sản phẩm KHÔNG TRÙNG NỘI DUNG trên một mã (14/10/2026): biến thể đã dựng (JSON)
                     * + vân tay nội dung (băm kịch bản + ảnh) để máy chủ chặn video thứ hai giống hệt; `tuDong` =
                     * ngày (giờ VN) máy dựng tự động làm ra video, null = người bấm tay. */
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "SanMedia" ADD COLUMN IF NOT EXISTS "bienThe" TEXT`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "SanMedia" ADD COLUMN IF NOT EXISTS "vanTay" TEXT`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "SanMedia" ADD COLUMN IF NOT EXISTS "tuDong" TEXT`)
                    await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "SanMedia_vanTay_idx" ON "SanMedia"("vanTay")`)
                    await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "SanMedia_tuDong_idx" ON "SanMedia"("tuDong")`)
                } catch { /* cửa hàng chưa có bảng SanMedia → sync-schemas sẽ tạo đủ cột */ }
                /* AI SOÁT NỘI DUNG video từ sản phẩm (14/10/2026): kho nội dung sạch theo mã (lib/aiSoatNoiDung.ts) */
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "SanMediaNoiDung" (
                        "id" TEXT NOT NULL,
                        "productId" TEXT NOT NULL,
                        "bam" TEXT NOT NULL,
                        "ketQua" TEXT NOT NULL,
                        "nhaCungCap" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "SanMediaNoiDung_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "SanMediaNoiDung_productId_key" ON "SanMediaNoiDung"("productId")`)
                /* Lịch TỰ TẠO video từ sản phẩm (14/10/2026): một dòng cấu hình mỗi cửa hàng + chỗ giữ của máy
                 * dựng (trình duyệt — Cloud Run không dựng được video) + nhật ký ngắn. */
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "SanMediaTuDong" (
                        "id" TEXT NOT NULL,
                        "bat" BOOLEAN NOT NULL DEFAULT false,
                        "cauHinh" TEXT,
                        "giuChoBoi" TEXT,
                        "giuChoDen" TIMESTAMP(3),
                        "mayDung" TEXT,
                        "nhatKy" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "SanMediaTuDong_pkey" PRIMARY KEY ("id")
                    )
                `)
                // Geocode coordinates
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "latitude" DOUBLE PRECISION`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "longitude" DOUBLE PRECISION`)
                // Thông tin xuất hoá đơn của khách (09/10/2026) — gõ tay / tra MST / đồng bộ KiotViet
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "taxCode" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "invoiceType" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "invoiceCompanyName" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "invoiceBuyerName" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "invoiceAddress" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "invoiceEmail" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "invoicePhone" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "invoiceIdNo" TEXT`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Customer_taxCode_idx" ON "Customer"("taxCode")`)
                // Import receipt return tracking (2026-04-05)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ImportReceiptItem" ADD COLUMN IF NOT EXISTS "returnedQuantity" INTEGER NOT NULL DEFAULT 0`)
                
                // Employees / User fields
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "salary" DOUBLE PRECISION DEFAULT 0`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "hireDate" TIMESTAMP(3) DEFAULT NULL`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "shifts" INTEGER NOT NULL DEFAULT 0`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "totalSales" DOUBLE PRECISION NOT NULL DEFAULT 0`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "notes" TEXT`)

                // Transaction sales channel tracking (2026-05-13)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Transaction" ADD COLUMN IF NOT EXISTS "channel" TEXT NOT NULL DEFAULT 'direct'`)

                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "MisaPurchaseDoc" (
                        "id" TEXT NOT NULL,
                        "soChungTu" TEXT NOT NULL,
                        "soHoaDon" TEXT,
                        "ngayChungTu" TIMESTAMP(3),
                        "ngayHachToan" TIMESTAMP(3),
                        "ngayHoaDon" TIMESTAMP(3),
                        "tongGiaTri" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "tongThue" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "tongChietKhau" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "tongTra" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "tongGiamGia" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "batchId" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "MisaPurchaseDoc_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "MisaPurchaseDoc_soChungTu_key" ON "MisaPurchaseDoc"("soChungTu")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaPurchaseDoc_ngayChungTu_idx" ON "MisaPurchaseDoc"("ngayChungTu")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaPurchaseDoc_soHoaDon_idx" ON "MisaPurchaseDoc"("soHoaDon")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaPurchaseDoc_batchId_idx" ON "MisaPurchaseDoc"("batchId")`)

                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "MisaPurchaseLine" (
                        "id" TEXT NOT NULL,
                        "docId" TEXT NOT NULL,
                        "maHang" TEXT NOT NULL,
                        "tenHang" TEXT,
                        "dvt" TEXT,
                        "soLuong" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "donGia" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "giaTri" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "thueGtgt" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "chietKhau" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "soLuongTra" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "giaTriTra" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "giamGia" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "productId" TEXT,
                        "dongSo" INTEGER,
                        CONSTRAINT "MisaPurchaseLine_pkey" PRIMARY KEY ("id"),
                        CONSTRAINT "MisaPurchaseLine_docId_fkey" FOREIGN KEY ("docId") REFERENCES "MisaPurchaseDoc"("id") ON DELETE CASCADE ON UPDATE CASCADE
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaPurchaseLine_docId_idx" ON "MisaPurchaseLine"("docId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaPurchaseLine_maHang_idx" ON "MisaPurchaseLine"("maHang")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaPurchaseLine_productId_idx" ON "MisaPurchaseLine"("productId")`)

                /**
                 * GỠ INDEX HÀM đã thử ngày 18/08/2026 — CHÚNG LÀM CHẬM HẲN.
                 * Ý định: giúp các join LOWER(TRIM(sku)). Thực tế planner chuyển
                 * các phép gộp toàn bảng (GROUP BY LOWER(TRIM(sku)) trong nhánh
                 * "đã xuất HĐ"/"nhập VAT") từ SeqScan+HashAggregate sang quét
                 * index ngẫu nhiên → /einvoice/tax-stock-gap 30 ngày tụt từ 5,4s
                 * xuống 79s, khoảng "tất cả" quá 240s. Đo xong gỡ ngay, giữ
                 * DROP idempotent để mọi cửa hàng đều sạch.
                 */
                await (sp as any).$executeRawUnsafe(`DROP INDEX IF EXISTS "Product_sku_lower_idx"`)
                await (sp as any).$executeRawUnsafe(`DROP INDEX IF EXISTS "TransactionItem_sku_lower_idx"`)
                await (sp as any).$executeRawUnsafe(`DROP INDEX IF EXISTS "ImportReceiptItem_sku_lower_idx"`)
                await (sp as any).$executeRawUnsafe(`DROP INDEX IF EXISTS "OnlineOrder_online_receipt_idx"`)

                // Repair ↔ hoá đơn bán + nối khách theo id (2026-08-13)
                /* IMEI / số máy (24/08/2026) — mã nhận dạng thiết bị, tra phiếu bằng số này.
                 *
                 * ⚠ BÀI HỌC PHẢI GHI LẠI: `/admin/migrate` KHÔNG đọc schema Prisma. Nó là
                 * DANH SÁCH CÂU LỆNH ALTER VIẾT TAY ngay tại đây. Thêm trường vào
                 * `schema-store.prisma` rồi gọi migrate thì nó chạy xong danh sách CŨ và báo
                 * "OK" cho mọi cửa hàng — trong khi cột mới CHƯA HỀ được tạo. Mà client Prisma
                 * lúc đó ĐÃ biết trường mới, nên mọi `findMany` trên bảng đó ném P2022 và cả
                 * trang chết. Đã dính đúng vậy: thêm `imei`, migrate báo OK 8/8 cửa hàng, rồi
                 * `GET /api/repairs` 500 sạch, trang Sửa Chữa trắng.
                 * ⇒ ĐỔI SCHEMA THÌ PHẢI THÊM MỘT DÒNG ALTER Ở ĐÂY. */
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "imei" TEXT`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Repair_imei_idx" ON "Repair"("imei")`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "customerId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "transactionId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "soldReceiptNumber" TEXT`)
                // Gửi NCC theo lô + chọn NCC (2026-08-19)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "supplierId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "supplierName" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "supplierBatchCode" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "sentToSupplierAt" TIMESTAMP(3)`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "queuedForSupplierAt" TIMESTAMP(3)`)

                // SalesTrip pause support (2026-05-13)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "SalesTrip" ADD COLUMN IF NOT EXISTS "pausedAt" TIMESTAMP`)

                // SalesTripLog activity history (2026-05-13)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "SalesTripLog" (
                        "id" TEXT NOT NULL,
                        "tripId" TEXT NOT NULL,
                        "action" TEXT NOT NULL,
                        "notes" TEXT,
                        "userId" TEXT NOT NULL,
                        "userName" TEXT,
                        "metadata" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "SalesTripLog_pkey" PRIMARY KEY ("id"),
                        CONSTRAINT "SalesTripLog_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "SalesTrip"("id") ON DELETE CASCADE ON UPDATE CASCADE
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "SalesTripLog_tripId_idx" ON "SalesTripLog"("tripId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "SalesTripLog_createdAt_idx" ON "SalesTripLog"("createdAt")`)

                // Supplier payable + Import receipt payment/due-date tracking (2026-06)
                // db push trong container không áp dụng được — thêm cột trực tiếp ở đây.
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Supplier" ADD COLUMN IF NOT EXISTS "payable" DOUBLE PRECISION NOT NULL DEFAULT 0`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ImportReceipt" ADD COLUMN IF NOT EXISTS "paidAmount" DOUBLE PRECISION NOT NULL DEFAULT 0`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ImportReceipt" ADD COLUMN IF NOT EXISTS "paymentStatus" TEXT NOT NULL DEFAULT 'paid'`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ImportReceipt" ADD COLUMN IF NOT EXISTS "dueDate" TIMESTAMP(3)`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ImportReceipt" ADD COLUMN IF NOT EXISTS "paymentTerm" TEXT`)

                // Hoàn kho đúng đơn vị gốc + chống trừ kho 2 lần đơn sàn (2026-07-02)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "TransactionItem" ADD COLUMN IF NOT EXISTS "baseQuantity" DOUBLE PRECISION NOT NULL DEFAULT 0`)
                // Tài khoản nhận tiền của NCC — dựng mã VietQR ở trang Hạn thanh toán (03/09/2026)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Supplier" ADD COLUMN IF NOT EXISTS "bankBin" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Supplier" ADD COLUMN IF NOT EXISTS "bankAccountNo" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Supplier" ADD COLUMN IF NOT EXISTS "bankAccountName" TEXT`)
                // Nhóm NCC dùng chung một tài khoản nhận tiền (03/09/2026)
                await (sp as any).$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "SupplierGroup" (
                    "id" TEXT NOT NULL PRIMARY KEY,
                    "name" TEXT NOT NULL,
                    "note" TEXT,
                    "bankBin" TEXT,
                    "bankAccountNo" TEXT,
                    "bankAccountName" TEXT,
                    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
                )`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Supplier" ADD COLUMN IF NOT EXISTS "groupId" TEXT`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Supplier_groupId_idx" ON "Supplier"("groupId")`)
                // Nhật ký kho hư hỏng (04/09/2026)
                await (sp as any).$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "DamagedEntry" (
                    "id" TEXT NOT NULL PRIMARY KEY,
                    "warehouseId" TEXT NOT NULL,
                    "loai" TEXT NOT NULL,
                    "productId" TEXT NOT NULL,
                    "productName" TEXT NOT NULL,
                    "productSku" TEXT,
                    "quantity" INTEGER NOT NULL,
                    "nguon" TEXT,
                    "cachXuLy" TEXT,
                    "phiSuaChua" DOUBLE PRECISION NOT NULL DEFAULT 0,
                    "productDichId" TEXT,
                    "giaVonMoi" DOUBLE PRECISION,
                    "lyDo" TEXT,
                    "ghiChu" TEXT,
                    "branchId" TEXT,
                    "userId" TEXT,
                    "userName" TEXT,
                    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
                )`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "DamagedEntry_warehouseId_idx" ON "DamagedEntry"("warehouseId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "DamagedEntry_productId_idx" ON "DamagedEntry"("productId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "DamagedEntry_createdAt_idx" ON "DamagedEntry"("createdAt")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "DamagedEntry_loai_idx" ON "DamagedEntry"("loai")`)
                // Từng lô, không gom chung (04/09/2026)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "DamagedEntry" ADD COLUMN IF NOT EXISTS "conLai" INTEGER`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "DamagedEntry" ADD COLUMN IF NOT EXISTS "nguonEntryId" TEXT`)
                // Phiếu trả hàng nhà cung cấp (31/12/2026) — lib/traHangNcc.ts
                await (sp as any).$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "SupplierReturn" (
                    "id" TEXT NOT NULL PRIMARY KEY,
                    "code" TEXT NOT NULL,
                    "status" TEXT NOT NULL DEFAULT 'completed',
                    "receiptId" TEXT,
                    "receiptCode" TEXT,
                    "supplierId" TEXT,
                    "supplierName" TEXT,
                    "nguonKho" TEXT NOT NULL DEFAULT 'kho-chinh',
                    "soLuong" INTEGER NOT NULL DEFAULT 0,
                    "tienHang" DOUBLE PRECISION NOT NULL DEFAULT 0,
                    "giamGiaPhieu" DOUBLE PRECISION NOT NULL DEFAULT 0,
                    "tienThue" DOUBLE PRECISION NOT NULL DEFAULT 0,
                    "tongTien" DOUBLE PRECISION NOT NULL DEFAULT 0,
                    "giaTriKho" DOUBLE PRECISION NOT NULL DEFAULT 0,
                    "hoanTien" DOUBLE PRECISION NOT NULL DEFAULT 0,
                    "hoanBang" TEXT,
                    "bankAccountId" TEXT,
                    "cashReceiptId" TEXT,
                    "truPhieu" DOUBLE PRECISION NOT NULL DEFAULT 0,
                    "truNoChung" DOUBLE PRECISION NOT NULL DEFAULT 0,
                    "canHoaDon" BOOLEAN NOT NULL DEFAULT false,
                    "hdDieuChinhKyHieu" TEXT,
                    "hdDieuChinhSo" TEXT,
                    "hdDieuChinhNgay" TIMESTAMP(3),
                    "hdDieuChinhTien" DOUBLE PRECISION,
                    "hdDieuChinhThue" DOUBLE PRECISION,
                    "lyDo" TEXT,
                    "ghiChu" TEXT,
                    "ngayTra" TIMESTAMP(3) NOT NULL,
                    "maLenh" TEXT,
                    "branchId" TEXT,
                    "userId" TEXT,
                    "userName" TEXT,
                    "cancelledAt" TIMESTAMP(3),
                    "cancelledBy" TEXT,
                    "cancelReason" TEXT,
                    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
                )`)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "SupplierReturn_code_key" ON "SupplierReturn"("code")`)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "SupplierReturn_maLenh_key" ON "SupplierReturn"("maLenh")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "SupplierReturn_receiptId_idx" ON "SupplierReturn"("receiptId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "SupplierReturn_supplierId_idx" ON "SupplierReturn"("supplierId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "SupplierReturn_ngayTra_idx" ON "SupplierReturn"("ngayTra")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "SupplierReturn_status_idx" ON "SupplierReturn"("status")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "SupplierReturn_branchId_idx" ON "SupplierReturn"("branchId")`)
                await (sp as any).$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "SupplierReturnItem" (
                    "id" TEXT NOT NULL PRIMARY KEY,
                    "returnId" TEXT NOT NULL REFERENCES "SupplierReturn"("id") ON DELETE CASCADE ON UPDATE CASCADE,
                    "receiptItemId" TEXT,
                    "receiptCode" TEXT,
                    "productId" TEXT NOT NULL,
                    "productName" TEXT NOT NULL,
                    "productSku" TEXT NOT NULL,
                    "quantity" INTEGER NOT NULL,
                    "unitPrice" DOUBLE PRECISION NOT NULL,
                    "total" DOUBLE PRECISION NOT NULL,
                    "giaTriKho" DOUBLE PRECISION NOT NULL DEFAULT 0,
                    "coHoaDon" BOOLEAN NOT NULL DEFAULT false,
                    "loHu" TEXT,
                    "lyDo" TEXT
                )`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "SupplierReturnItem_returnId_idx" ON "SupplierReturnItem"("returnId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "SupplierReturnItem_receiptItemId_idx" ON "SupplierReturnItem"("receiptItemId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "SupplierReturnItem_productId_idx" ON "SupplierReturnItem"("productId")`)
                // Tên đăng nhập ngắn cho nhân viên (04/09/2026)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "username" TEXT`)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "User_username_key" ON "User"("username")`)
                // URL Apps Script của trang quay video đóng gói — lưu theo cửa hàng (03/09/2026)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "driveAppsScriptUrl" TEXT`)
                // Nhật ký đóng gói — đếm đơn/ngày + chấm công cho nhân viên đóng hàng (03/09/2026)
                await (sp as any).$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "PackingLog" (
                    "id" TEXT NOT NULL PRIMARY KEY,
                    "branchId" TEXT,
                    "userId" TEXT NOT NULL,
                    "userName" TEXT NOT NULL,
                    "orderCode" TEXT NOT NULL,
                    "workDate" TIMESTAMP(3) NOT NULL,
                    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
                )`)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "PackingLog_userId_orderCode_workDate_key" ON "PackingLog"("userId","orderCode","workDate")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PackingLog_workDate_idx" ON "PackingLog"("workDate")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PackingLog_userId_workDate_idx" ON "PackingLog"("userId","workDate")`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineOrder" ADD COLUMN IF NOT EXISTS "stockDeducted" BOOLEAN NOT NULL DEFAULT false`)

                // Mã ngành hàng sản phẩm sàn (2026-07-06) — TikTok category_chains / Shopee category_id
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineProduct" ADD COLUMN IF NOT EXISTS "categoryId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineProduct" ADD COLUMN IF NOT EXISTS "categoryName" TEXT`)

                // Webhook đầu ra — 2 bảng (2026-07-06). db push không chạy được trong
                // prod nên CREATE TABLE trực tiếp, khớp schema-store.prisma.
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "WebhookEndpoint" (
                        "id" TEXT NOT NULL,
                        "url" TEXT NOT NULL,
                        "secret" TEXT NOT NULL,
                        "events" TEXT NOT NULL DEFAULT '[]',
                        "description" TEXT,
                        "isActive" BOOLEAN NOT NULL DEFAULT true,
                        "failureCount" INTEGER NOT NULL DEFAULT 0,
                        "lastStatus" TEXT,
                        "lastFiredAt" TIMESTAMP(3),
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "WebhookEndpoint_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "WebhookEndpoint_isActive_idx" ON "WebhookEndpoint"("isActive")`)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "WebhookDelivery" (
                        "id" TEXT NOT NULL,
                        "endpointId" TEXT NOT NULL,
                        "eventType" TEXT NOT NULL,
                        "payload" TEXT NOT NULL,
                        "status" TEXT NOT NULL DEFAULT 'pending',
                        "attempts" INTEGER NOT NULL DEFAULT 0,
                        "maxAttempts" INTEGER NOT NULL DEFAULT 6,
                        "nextRetryAt" TIMESTAMP(3),
                        "responseCode" INTEGER,
                        "lastError" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "deliveredAt" TIMESTAMP(3),
                        CONSTRAINT "WebhookDelivery_pkey" PRIMARY KEY ("id"),
                        CONSTRAINT "WebhookDelivery_endpointId_fkey" FOREIGN KEY ("endpointId") REFERENCES "WebhookEndpoint"("id") ON DELETE CASCADE ON UPDATE CASCADE
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "WebhookDelivery_status_nextRetryAt_idx" ON "WebhookDelivery"("status", "nextRetryAt")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "WebhookDelivery_endpointId_idx" ON "WebhookDelivery"("endpointId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "WebhookDelivery_createdAt_idx" ON "WebhookDelivery"("createdAt")`)

                // Idempotency bút toán: unique trên JournalEntry.reference.
                // Nếu dữ liệu cũ đã lỡ double-post thì index tạo fail — báo riêng để xử lý tay,
                // KHÔNG tự xóa bút toán.
                try {
                    await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "JournalEntry_reference_key" ON "JournalEntry"("reference")`)
                } catch (idxErr: any) {
                    storeResults.push(`${store.name}: JournalEntry.reference unique FAILED (trùng ref cũ?): ${String(idxErr?.message || idxErr).slice(0, 200)}`)
                }

                // Fanpage Manager — 5 bảng Fb* (2026-07-02). db push không chạy được
                // trong prod nên CREATE TABLE trực tiếp, khớp schema-store.prisma.
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "FbUserToken" (
                        "id" TEXT NOT NULL,
                        "fbUserId" TEXT NOT NULL,
                        "name" TEXT,
                        "accessToken" TEXT NOT NULL,
                        "tokenExpiresAt" TIMESTAMP(3),
                        "scopes" TEXT NOT NULL DEFAULT '[]',
                        "connectedBy" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "FbUserToken_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "FbUserToken_fbUserId_key" ON "FbUserToken"("fbUserId")`)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "FbPage" (
                        "id" TEXT NOT NULL,
                        "pageId" TEXT NOT NULL,
                        "name" TEXT NOT NULL,
                        "category" TEXT,
                        "avatar" TEXT,
                        "fanCount" INTEGER NOT NULL DEFAULT 0,
                        "accessToken" TEXT NOT NULL,
                        "tokenExpiresAt" TIMESTAMP(3),
                        "igUserId" TEXT,
                        "adAccountId" TEXT,
                        "webhookSubscribed" BOOLEAN NOT NULL DEFAULT false,
                        "autoReplyEnabled" BOOLEAN NOT NULL DEFAULT false,
                        "status" TEXT NOT NULL DEFAULT 'active',
                        "connectedBy" TEXT,
                        "lastSyncAt" TIMESTAMP(3),
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "FbPage_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "FbPage_pageId_key" ON "FbPage"("pageId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FbPage_status_idx" ON "FbPage"("status")`)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "FbScheduledPost" (
                        "id" TEXT NOT NULL,
                        "pageId" TEXT NOT NULL,
                        "fbPostId" TEXT,
                        "message" TEXT NOT NULL DEFAULT '',
                        "mediaType" TEXT NOT NULL DEFAULT 'text',
                        "mediaUrls" TEXT NOT NULL DEFAULT '[]',
                        "linkUrl" TEXT,
                        "scheduledAt" TIMESTAMP(3) NOT NULL,
                        "status" TEXT NOT NULL DEFAULT 'scheduled',
                        "errorMessage" TEXT,
                        "publishedAt" TIMESTAMP(3),
                        "createdBy" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "FbScheduledPost_pkey" PRIMARY KEY ("id"),
                        CONSTRAINT "FbScheduledPost_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "FbPage"("pageId") ON DELETE CASCADE ON UPDATE CASCADE
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FbScheduledPost_pageId_idx" ON "FbScheduledPost"("pageId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FbScheduledPost_status_idx" ON "FbScheduledPost"("status")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FbScheduledPost_scheduledAt_idx" ON "FbScheduledPost"("scheduledAt")`)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "FbCommentRule" (
                        "id" TEXT NOT NULL,
                        "pageId" TEXT NOT NULL,
                        "name" TEXT NOT NULL DEFAULT '',
                        "keyword" TEXT NOT NULL,
                        "matchType" TEXT NOT NULL DEFAULT 'contains',
                        "replyText" TEXT NOT NULL,
                        "privateReply" BOOLEAN NOT NULL DEFAULT false,
                        "hideComment" BOOLEAN NOT NULL DEFAULT false,
                        "enabled" BOOLEAN NOT NULL DEFAULT true,
                        "priority" INTEGER NOT NULL DEFAULT 0,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "FbCommentRule_pkey" PRIMARY KEY ("id"),
                        CONSTRAINT "FbCommentRule_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "FbPage"("pageId") ON DELETE CASCADE ON UPDATE CASCADE
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FbCommentRule_pageId_idx" ON "FbCommentRule"("pageId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FbCommentRule_enabled_idx" ON "FbCommentRule"("enabled")`)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "FbAutoReplyLog" (
                        "id" TEXT NOT NULL,
                        "pageId" TEXT NOT NULL,
                        "commentId" TEXT NOT NULL,
                        "ruleId" TEXT,
                        "postId" TEXT,
                        "fromName" TEXT,
                        "commentMsg" TEXT,
                        "action" TEXT NOT NULL DEFAULT 'reply',
                        "replyText" TEXT,
                        "success" BOOLEAN NOT NULL DEFAULT true,
                        "errorMessage" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "FbAutoReplyLog_pkey" PRIMARY KEY ("id"),
                        CONSTRAINT "FbAutoReplyLog_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "FbPage"("pageId") ON DELETE CASCADE ON UPDATE CASCADE
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "FbAutoReplyLog_pageId_commentId_key" ON "FbAutoReplyLog"("pageId", "commentId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FbAutoReplyLog_pageId_idx" ON "FbAutoReplyLog"("pageId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FbAutoReplyLog_createdAt_idx" ON "FbAutoReplyLog"("createdAt")`)

                // Content AI (2026-08-15): hồ sơ thương hiệu · kế hoạch · bài nháp
                // chờ duyệt — khớp 3 model FbBrandProfile/FbContentPlan/FbContentDraft.
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "FbBrandProfile" (
                        "id" TEXT NOT NULL,
                        "brandName" TEXT NOT NULL DEFAULT '',
                        "industry" TEXT NOT NULL DEFAULT '',
                        "audience" TEXT NOT NULL DEFAULT '',
                        "toneOfVoice" TEXT NOT NULL DEFAULT 'than-thien',
                        "usp" TEXT NOT NULL DEFAULT '',
                        "cta" TEXT NOT NULL DEFAULT '',
                        "hashtags" TEXT NOT NULL DEFAULT '[]',
                        "bannedWords" TEXT NOT NULL DEFAULT '[]',
                        "emojiLevel" TEXT NOT NULL DEFAULT 'vua',
                        "postsPerWeek" INTEGER NOT NULL DEFAULT 5,
                        "bestHours" TEXT NOT NULL DEFAULT '[]',
                        "pillarMix" TEXT NOT NULL DEFAULT '{}',
                        "notes" TEXT NOT NULL DEFAULT '',
                        "createdBy" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "FbBrandProfile_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "FbContentPlan" (
                        "id" TEXT NOT NULL,
                        "pageId" TEXT NOT NULL,
                        "title" TEXT NOT NULL,
                        "goal" TEXT NOT NULL DEFAULT '',
                        "fromDate" TIMESTAMP(3) NOT NULL,
                        "toDate" TIMESTAMP(3) NOT NULL,
                        "status" TEXT NOT NULL DEFAULT 'active',
                        "summary" TEXT,
                        "createdBy" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "FbContentPlan_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FbContentPlan_pageId_status_idx" ON "FbContentPlan"("pageId", "status")`)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "FbContentDraft" (
                        "id" TEXT NOT NULL,
                        "planId" TEXT,
                        "pageId" TEXT NOT NULL,
                        "pillar" TEXT NOT NULL DEFAULT 'khac',
                        "title" TEXT NOT NULL DEFAULT '',
                        "hook" TEXT NOT NULL DEFAULT '',
                        "message" TEXT NOT NULL,
                        "hashtags" TEXT NOT NULL DEFAULT '[]',
                        "mediaIdea" TEXT NOT NULL DEFAULT '',
                        "mediaUrls" TEXT NOT NULL DEFAULT '[]',
                        "linkUrl" TEXT,
                        "productIds" TEXT NOT NULL DEFAULT '[]',
                        "suggestedAt" TIMESTAMP(3),
                        "status" TEXT NOT NULL DEFAULT 'pending',
                        "rejectReason" TEXT,
                        "scheduledPostId" TEXT,
                        "fbPostId" TEXT,
                        "source" TEXT NOT NULL DEFAULT 'ai',
                        "createdBy" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "FbContentDraft_pkey" PRIMARY KEY ("id"),
                        CONSTRAINT "FbContentDraft_planId_fkey" FOREIGN KEY ("planId") REFERENCES "FbContentPlan"("id") ON DELETE SET NULL ON UPDATE CASCADE
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FbContentDraft_pageId_status_idx" ON "FbContentDraft"("pageId", "status")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FbContentDraft_suggestedAt_idx" ON "FbContentDraft"("suggestedAt")`)

                // Marketing Studio: nhiều thương hiệu, phiên bản theo kênh, media Cloud Storage (29/09/2026)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "MktBrand" (
                        "id" TEXT NOT NULL,
                        "name" TEXT NOT NULL,
                        "industry" TEXT NOT NULL DEFAULT '',
                        "description" TEXT NOT NULL DEFAULT '',
                        "products" TEXT NOT NULL DEFAULT '',
                        "contentPillars" TEXT NOT NULL DEFAULT '',
                        "contact" TEXT NOT NULL DEFAULT '',
                        "audience" TEXT NOT NULL DEFAULT '',
                        "voice" TEXT NOT NULL DEFAULT '',
                        "usp" TEXT NOT NULL DEFAULT '',
                        "cta" TEXT NOT NULL DEFAULT '',
                        "examples" TEXT NOT NULL DEFAULT '',
                        "notes" TEXT NOT NULL DEFAULT '',
                        "bannedWords" TEXT NOT NULL DEFAULT '[]',
                        "timezone" TEXT NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
                        "archivedAt" TIMESTAMP(3),
                        "createdBy" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "MktBrand_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MktBrand_archivedAt_idx" ON "MktBrand"("archivedAt")`)
                // Công tắc "AI tự duyệt" từng thương hiệu (30/09/2026) — mặc định TẮT
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MktBrand" ADD COLUMN IF NOT EXISTS "aiAutoApprove" BOOLEAN NOT NULL DEFAULT false`)
                // Khung giờ đăng (30/09/2026): "08:00, 12:00, 20:00" — duyệt xong tự hẹn vào giờ trống
                // gần nhất, khỏi chọn giờ lại. Của thương hiệu = mặc định; của bài = theo tác vụ AI soạn ra nó.
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MktBrand" ADD COLUMN IF NOT EXISTS "postSlots" TEXT NOT NULL DEFAULT ''`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MktContent" ADD COLUMN IF NOT EXISTS "postSlots" TEXT NOT NULL DEFAULT ''`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MktAccount" ADD COLUMN IF NOT EXISTS "brandId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MktAccount" ADD COLUMN IF NOT EXISTS "refreshSecret" TEXT`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MktAccount_brandId_idx" ON "MktAccount"("brandId")`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MktCampaign" ADD COLUMN IF NOT EXISTS "brandId" TEXT`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MktCampaign_brandId_idx" ON "MktCampaign"("brandId")`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MktContent" ADD COLUMN IF NOT EXISTS "brandId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MktContent" ADD COLUMN IF NOT EXISTS "variants" TEXT NOT NULL DEFAULT '[]'`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MktContent_brandId_idx" ON "MktContent"("brandId")`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MktAsset" ADD COLUMN IF NOT EXISTS "brandId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MktAsset" ADD COLUMN IF NOT EXISTS "name" TEXT NOT NULL DEFAULT ''`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MktAsset" ADD COLUMN IF NOT EXISTS "type" TEXT NOT NULL DEFAULT 'image'`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MktAsset" ADD COLUMN IF NOT EXISTS "url" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MktAsset" ADD COLUMN IF NOT EXISTS "storagePath" TEXT`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MktAsset_brandId_idx" ON "MktAsset"("brandId")`)

                // Trợ lý AI tự động theo lịch (2026-07-27). db push là no-op ở prod
                // nên phải tạo bằng raw SQL như các bảng Fb* ở trên.
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "AiAgentJob" (
                        "id" TEXT NOT NULL,
                        "name" TEXT NOT NULL,
                        "prompt" TEXT NOT NULL,
                        "scheduleKind" TEXT NOT NULL DEFAULT 'daily',
                        "atHour" INTEGER NOT NULL DEFAULT 8,
                        "atMinute" INTEGER NOT NULL DEFAULT 0,
                        "intervalMinutes" INTEGER NOT NULL DEFAULT 60,
                        "enabled" BOOLEAN NOT NULL DEFAULT true,
                        "allowWrite" BOOLEAN NOT NULL DEFAULT false,
                        "allowedTools" TEXT NOT NULL DEFAULT '[]',
                        "maxSteps" INTEGER NOT NULL DEFAULT 8,
                        "lastRunAt" TIMESTAMP(3),
                        "nextRunAt" TIMESTAMP(3),
                        "createdBy" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "AiAgentJob_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "AiAgentJob_enabled_nextRunAt_idx" ON "AiAgentJob"("enabled", "nextRunAt")`)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "AiAgentRun" (
                        "id" TEXT NOT NULL,
                        "jobId" TEXT NOT NULL,
                        "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "finishedAt" TIMESTAMP(3),
                        "status" TEXT NOT NULL DEFAULT 'running',
                        "summary" TEXT,
                        "toolCalls" TEXT NOT NULL DEFAULT '[]',
                        "steps" INTEGER NOT NULL DEFAULT 0,
                        "chamTran" BOOLEAN NOT NULL DEFAULT false,
                        "errorMessage" TEXT,
                        "trigger" TEXT NOT NULL DEFAULT 'cron',
                        CONSTRAINT "AiAgentRun_pkey" PRIMARY KEY ("id"),
                        CONSTRAINT "AiAgentRun_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "AiAgentJob"("id") ON DELETE CASCADE ON UPDATE CASCADE
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "AiAgentRun_jobId_idx" ON "AiAgentRun"("jobId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "AiAgentRun_startedAt_idx" ON "AiAgentRun"("startedAt")`)

                // SMTP email công ty cho CRM (2026-07-12)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "smtpConfig" TEXT`)

                // Key Gemini riêng cửa hàng cho Trợ lý AI (2026-07-19)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "geminiApiKey" TEXT`)
                // Key DeepSeek DỰ PHÒNG (30/09/2026): Gemini hết hạn mức / quá tải ở mọi model thì
                // lượt chạy AI chuyển sang DeepSeek thay vì hỏng giữa chừng (HUTI: bài lưu mà chưa duyệt).
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "deepseekApiKey" TEXT`)

                // Thư mục Drive riêng cửa hàng cho video đóng gói (2026-08-01) —
                // thiếu cột này thì storeSettings.findFirst() (SELECT đủ cột theo
                // schema) trả P2022 → GET /api/store-settings 500 cho MỌI cửa hàng.
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "driveFolderId" TEXT`)
                /* Đăng video lên TikTok qua Content Posting API (2026-09-09) — app RIÊNG
                 * trên developers.tiktok.com, gắn với TÀI KHOẢN TikTok chứ không phải gian
                 * hàng, nên lưu ở cấp cửa hàng. Thiếu cột là storeSettings.findFirst()
                 * (SELECT đủ cột theo schema) ném P2022 → GET /api/store-settings 500 cho
                 * MỌI cửa hàng, đúng bẫy driveFolderId đã cắn 01/08. */
                /* Viết THẲNG từng dòng, đừng gói vào vòng lặp: `npm run check:migrate`
                 * dò bằng CHUỖI, cột nào nằm trong `${c}` là nó không thấy và báo
                 * thiếu — mà nó báo thiếu thì đúng, vì người sửa sau cũng không thấy. */
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "ttPostClientKey" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "ttPostClientSecret" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "ttPostOpenId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "ttPostAccessToken" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "ttPostRefreshToken" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "ttPostScopes" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "ttPostDisplayName" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "ttPostAvatar" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "ttPostExpiresAt" TIMESTAMP(3)`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "ttPostAuthAt" TIMESTAMP(3)`)

                /* KHO MẸ (10/09/2026) — cửa hàng bán sàn mượn tồn của cửa hàng khác.
                 * `khoMeMa` khai ở cửa hàng CON; `khoMeTruLuc` là cờ chống trừ hai lần,
                 * riêng khỏi `stockDeducted` vì hai kho ở hai schema, không chung
                 * transaction được. Xem lib/khoMe.ts. */
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "khoMeMa" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineOrder" ADD COLUMN IF NOT EXISTS "khoMeTruLuc" TIMESTAMP(3)`)

                /* KHO MẸ — HƯ HỎNG (09/10/2026): chủ shop bật RIÊNG phần kho hư hỏng trước — hàng hư của cửa
                 * hàng con (hàng hoàn hư…) ghi vào Kho Hư Hỏng của mẹ, nơi hàng nằm thật. Tách khỏi `khoMeMa`
                 * (mượn tồn bán được) để bật / tắt độc lập. Xem lib/khoMeHu.ts. */
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "khoMeHuMa" TEXT`)

                // Cờ hoá đơn VAT đầu vào cho phiếu nhập (2026-07-24) — chỉ phiếu có
                // HĐ GTGT mới tính vào tồn kho thuế (gate xuất HĐ).
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ImportReceipt" ADD COLUMN IF NOT EXISTS "hasVatInvoice" BOOLEAN NOT NULL DEFAULT false`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ImportReceipt" ADD COLUMN IF NOT EXISTS "vatInvoiceNo" TEXT`)
                // Chi phí cấp phiếu để phân bổ vào giá vốn (2026-07-24)
                for (const c of ['vatAmount', 'shippingFee', 'importTax', 'otherFees', 'totalDiscount']) {
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "ImportReceipt" ADD COLUMN IF NOT EXISTS "${c}" DOUBLE PRECISION NOT NULL DEFAULT 0`)
                }
                // Cổng kiểm hàng cho đặt hàng nhập (2026-08-04): chấp nhận phiếu
                // mới ghi kho — lưu ai kiểm, lúc nào, và lý do khi từ chối.
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "PurchaseOrder" ADD COLUMN IF NOT EXISTS "checkedBy" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "PurchaseOrder" ADD COLUMN IF NOT EXISTS "checkedByName" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "PurchaseOrder" ADD COLUMN IF NOT EXISTS "checkedAt" TIMESTAMP(3)`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "PurchaseOrder" ADD COLUMN IF NOT EXISTS "rejectReason" TEXT`)
                // Hộp thư Gmail riêng để check trong app (04/08/2026)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "mailboxConfig" TEXT`)
                // Hoá đơn đầu vào bóc từ email HĐĐT (05/08/2026) — giữ đủ dữ liệu
                // khấu trừ VAT trên phiếu chi
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Expense" ADD COLUMN IF NOT EXISTS "vatAmount" DOUBLE PRECISION`)
                for (const c of ['supplierName', 'supplierTaxCode', 'invoiceNo', 'invoiceSymbol', 'lookupCode', 'taxAuthorityCode', 'sourceRef']) {
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "Expense" ADD COLUMN IF NOT EXISTS "${c}" TEXT`)
                }
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Expense" ADD COLUMN IF NOT EXISTS "invoiceDate" TIMESTAMP(3)`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Expense_sourceRef_idx" ON "Expense"("sourceRef")`)

                // Đơn hỏa tốc Shopee — Instant Delivery (05/08/2026): cờ instant +
                // hạn bàn giao ĐVVC riêng (trước đây ship_by_date bị map nhầm vào shippedAt)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineOrder" ADD COLUMN IF NOT EXISTS "isInstant" BOOLEAN NOT NULL DEFAULT false`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineOrder" ADD COLUMN IF NOT EXISTS "shipByDate" TIMESTAMP(3)`)
                // Cờ "đã thử lên phiếu mà không khớp SKU nào" — chặn quét lại mỗi lượt
                // đồng bộ (05/09/2026: 1.033 đơn × ~5 lượt/ngày × ~4 truy vấn trên pool 1).
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineOrder" ADD COLUMN IF NOT EXISTS "khongKhopSku" BOOLEAN NOT NULL DEFAULT false`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineOrder" ADD COLUMN IF NOT EXISTS "khongKhopLuc" TIMESTAMP(3)`)
                // Cảnh báo lợi nhuận thấp chỉ báo MỘT lần mỗi đơn (06/09/2026)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineOrder" ADD COLUMN IF NOT EXISTS "loiNhuanThapBaoLuc" TIMESTAMP(3)`)
                // Mốc chạy tiếp của bộ dựng lại giá bán trên sàn cho đơn TikTok cũ (06/09/2026)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineOrder" ADD COLUMN IF NOT EXISTS "giaSanSuaLuc" TIMESTAMP(3)`)
                // Hoa hồng affiliate của đơn (Shopee escrow order_ams_commission_fee) — NẰM TRONG platformFee,
                // tách riêng để hiện trong lợi nhuận đơn và để Shopee Pilot định giá (01/11/2026).
                // NULL = chưa đọc được (đơn đối soát trước khi có cột / sàn không trả), KHÁC 0.
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineOrder" ADD COLUMN IF NOT EXISTS "affiliateFee" DOUBLE PRECISION`)

                // Ánh xạ mã hàng trên SÀN → sản phẩm kho (2026-07-23) — đơn TikTok/
                // Shopee dùng SKU riêng không khớp kho khiến đơn không lên phiếu.
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "SkuMapping" (
                        "id" TEXT NOT NULL,
                        "platformSku" TEXT NOT NULL,
                        "productId" TEXT NOT NULL,
                        "platform" TEXT,
                        "note" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "SkuMapping_pkey" PRIMARY KEY ("id"),
                        CONSTRAINT "SkuMapping_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE
                    )
                `)
                // Con trỏ "đã gộp" (thay cho việc đổi mã — đổi mã làm gãy đẩy tồn lên sàn)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "mergedIntoId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "mergedRate" DOUBLE PRECISION NOT NULL DEFAULT 1`)
                // SỬA HẬU QUẢ bản gộp cũ: trả lại mã gốc cho sản phẩm bị đổi thành
                // "<sku>__MERGED" (chỉ khi mã gốc chưa bị ai dùng lại)
                await (sp as any).$executeRawUnsafe(`
                    UPDATE "Product" p SET sku = left(p.sku, length(p.sku) - 8)
                    WHERE p.sku LIKE '%\_\_MERGED'
                      AND NOT EXISTS (SELECT 1 FROM "Product" q WHERE q.sku = left(p.sku, length(p.sku) - 8))`)
                // …rồi gắn con trỏ gộp theo đúng ánh xạ mà bước gộp đã tạo
                await (sp as any).$executeRawUnsafe(`
                    UPDATE "Product" p
                    SET "mergedIntoId" = m."productId", "mergedRate" = COALESCE(m."conversionRate", 1)
                    FROM "SkuMapping" m
                    WHERE m."platformSku" = p.sku AND m.platform IS NULL
                      AND p.name LIKE '[ĐÃ GỘP%' AND p."mergedIntoId" IS NULL`)

                // DỌN tên đã bị bản gộp cũ chèn tiền tố "[ĐÃ GỘP → X] " — tên là dữ
                // liệu gốc (in hoá đơn/tem), không được sửa. Chạy SAU bước gắn con trỏ
                // ở trên vì bước đó dò theo chính tiền tố này.
                // KHÔNG dùng regex: chuỗi regex trong mã nguồn dễ mất dấu thoát
                // (\s thành chữ "s") làm lệnh chạy nhưng không khớp gì. Cắt theo VỊ
                // TRÍ dấu "]" cho chắc; lặp 5 lần vì có tên bị chèn tiền tố chồng
                // nhau do gộp lặp nhiều lần.
                for (let pass = 0; pass < 5; pass++) {
                    await (sp as any).$executeRawUnsafe(
                        `UPDATE "Product"
                         SET name = btrim(substr(name, strpos(name, ']') + 1))
                         WHERE name LIKE $1 AND strpos(name, ']') > 0`,
                        '[ĐÃ GỘP →%')
                }

                // Sản phẩm đã nhập nhưng thực chất là COMBO
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "bundleId" TEXT`)

                // Ánh xạ SKU → COMBO (SKU sàn là combo nhiều món)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "SkuMapping" ADD COLUMN IF NOT EXISTS "bundleId" TEXT`)

                // Hệ số quy đổi cho ánh xạ SKU (hoá đơn ghi vỉ, kho đếm cái)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "SkuMapping" ADD COLUMN IF NOT EXISTS "conversionRate" DOUBLE PRECISION NOT NULL DEFAULT 1`)

                // ĐVT xuất hoá đơn (nhập theo vỉ, bán theo cái, HĐ ghi theo vỉ)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "invoiceUnit" TEXT`)

                // Thông tin xuất HĐ khách yêu cầu (JSON {name,taxCode,address,email})
                // — có là cron tự xuất khi giao xong + tự gửi email hoá đơn
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Transaction" ADD COLUMN IF NOT EXISTS "vatBuyerInfo" TEXT`)

                // Bảng thông báo bền (xuất HĐ…) — schema cũ có thể chưa tạo
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "Notification" (
                        "id" TEXT NOT NULL,
                        "title" TEXT NOT NULL,
                        "message" TEXT NOT NULL,
                        "type" TEXT NOT NULL DEFAULT 'info',
                        "read" BOOLEAN NOT NULL DEFAULT false,
                        "userId" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
                    )`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Notification_createdAt_idx" ON "Notification"("createdAt")`)

                // Doanh thu ghi chép tay của HKD (sổ S2b) — bảng CHƯA từng được tạo
                // dù route /api/tax/hkd-revenue dùng nó → GET/POST đều 500 (2026-07-25)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "HkdRevenueEntry" (
                        "id" TEXT NOT NULL,
                        "date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "soChungTu" TEXT,
                        "dienGiai" TEXT NOT NULL,
                        "doanhThu" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "chietKhau" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "thueGTGT" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "doanhThuThuan" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "tncnUocTinh" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "phuongThucTT" TEXT NOT NULL DEFAULT 'Tiền mặt',
                        "ghiChu" TEXT,
                        "branchId" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "HkdRevenueEntry_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "HkdRevenueEntry_date_idx" ON "HkdRevenueEntry"("date")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "HkdRevenueEntry_branchId_idx" ON "HkdRevenueEntry"("branchId")`)

                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "SkuMapping_platformSku_platform_key" ON "SkuMapping"("platformSku", "platform")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "SkuMapping_productId_idx" ON "SkuMapping"("productId")`)

                /* BỐN BẢNG ĐỌC NHIỀU MÀ CHỈ CÓ KHOÁ CHÍNH (19/12/2026) — mỗi lượt đọc là lật hết bảng, hàng càng nhiều càng chậm.
                 * Cột theo đúng câu đọc thật: ảnh theo mã hàng, dòng nhập theo phiếu, chuông lấy tin mới nhất (ngay dưới lệnh tạo
                 * "Notification" ở trên), flash sale lấy đợt đang xếp / đang chạy. "FlashSalePlan" tạo lười nên cửa hàng chưa dùng
                 * thì chưa có bảng — tạo lúc dùng lần đầu ở routes/flashSales.ts, kèm chỉ mục. */
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ProductImage_productId_idx" ON "ProductImage"("productId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ImportReceiptItem_receiptId_idx" ON "ImportReceiptItem"("receiptId")`)
                const coFlashSale: any[] = await (sp as any).$queryRawUnsafe(`SELECT to_regclass('"FlashSalePlan"') IS NOT NULL AS co`)
                if (coFlashSale[0]?.co) await (sp as any).$executeRawUnsafe(SQL_CHI_MUC_FLASH_SALE)

                // Log email chào hàng + theo dõi phản hồi (2026-07-12)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "CrmEmailLog" (
                        "id" TEXT NOT NULL,
                        "customerId" TEXT,
                        "customerName" TEXT NOT NULL,
                        "email" TEXT NOT NULL,
                        "subject" TEXT NOT NULL,
                        "messageId" TEXT,
                        "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "repliedAt" TIMESTAMP(3),
                        "replySubject" TEXT,
                        CONSTRAINT "CrmEmailLog_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CrmEmailLog_email_idx" ON "CrmEmailLog"("email")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CrmEmailLog_repliedAt_idx" ON "CrmEmailLog"("repliedAt")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CrmEmailLog_sentAt_idx" ON "CrmEmailLog"("sentAt")`)

                // CRM: công việc / cơ hội bán hàng / nhật ký (2026-07-26) — trước
                // đây chỉ nằm ở localStorage nên mỗi máy một dữ liệu.
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "CrmTask" (
                        "id" TEXT NOT NULL,
                        "title" TEXT NOT NULL,
                        "description" TEXT,
                        "customerId" TEXT,
                        "customerName" TEXT,
                        "status" TEXT NOT NULL DEFAULT 'todo',
                        "priority" TEXT NOT NULL DEFAULT 'medium',
                        "type" TEXT,
                        "dueDate" TIMESTAMP(3),
                        "assignee" TEXT,
                        "createdBy" TEXT,
                        "completedAt" TIMESTAMP(3),
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "CrmTask_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CrmTask_status_idx" ON "CrmTask"("status")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CrmTask_dueDate_idx" ON "CrmTask"("dueDate")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CrmTask_customerId_idx" ON "CrmTask"("customerId")`)

                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "CrmDeal" (
                        "id" TEXT NOT NULL,
                        "title" TEXT NOT NULL,
                        "customerId" TEXT,
                        "customerName" TEXT,
                        "value" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "stage" TEXT NOT NULL DEFAULT 'lead',
                        "probability" INTEGER NOT NULL DEFAULT 0,
                        "assignee" TEXT,
                        "note" TEXT,
                        "sortOrder" INTEGER NOT NULL DEFAULT 0,
                        "expectedCloseDate" TIMESTAMP(3),
                        "closedAt" TIMESTAMP(3),
                        "createdBy" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "CrmDeal_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CrmDeal_stage_idx" ON "CrmDeal"("stage")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CrmDeal_customerId_idx" ON "CrmDeal"("customerId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CrmDeal_expectedCloseDate_idx" ON "CrmDeal"("expectedCloseDate")`)

                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "CrmActivity" (
                        "id" TEXT NOT NULL,
                        "module" TEXT NOT NULL,
                        "action" TEXT NOT NULL,
                        "description" TEXT NOT NULL,
                        "userId" TEXT,
                        "userName" TEXT,
                        "entityId" TEXT,
                        "entityName" TEXT,
                        "metadata" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "CrmActivity_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CrmActivity_createdAt_idx" ON "CrmActivity"("createdAt")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CrmActivity_module_idx" ON "CrmActivity"("module")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CrmActivity_entityId_idx" ON "CrmActivity"("entityId")`)

                // CRM đợt 2 (2026-07-26): nhật ký Zalo + chiến dịch chăm sóc
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "CrmZaloLog" (
                        "id" TEXT NOT NULL,
                        "customerId" TEXT NOT NULL,
                        "customerName" TEXT,
                        "direction" TEXT NOT NULL DEFAULT 'out',
                        "content" TEXT NOT NULL,
                        "staffName" TEXT,
                        "starred" BOOLEAN NOT NULL DEFAULT false,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "CrmZaloLog_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CrmZaloLog_customerId_idx" ON "CrmZaloLog"("customerId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CrmZaloLog_createdAt_idx" ON "CrmZaloLog"("createdAt")`)

                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "CrmCampaign" (
                        "id" TEXT NOT NULL,
                        "name" TEXT NOT NULL,
                        "channel" TEXT NOT NULL DEFAULT 'email',
                        "status" TEXT NOT NULL DEFAULT 'draft',
                        "template" TEXT NOT NULL DEFAULT '',
                        "targetTiers" TEXT NOT NULL DEFAULT '[]',
                        "targetCount" INTEGER NOT NULL DEFAULT 0,
                        "sentCount" INTEGER NOT NULL DEFAULT 0,
                        "openRate" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "responseRate" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "scheduledAt" TIMESTAMP(3),
                        "sentAt" TIMESTAMP(3),
                        "createdBy" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "CrmCampaign_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CrmCampaign_status_idx" ON "CrmCampaign"("status")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CrmCampaign_channel_idx" ON "CrmCampaign"("channel")`)

                // Quản lý xe — nhật ký nhiên liệu + giấy tờ xe (2026-07-09).
                // db push không chạy trong prod nên CREATE TABLE trực tiếp, khớp schema-store.prisma.
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "VehicleFuelLog" (
                        "id" TEXT NOT NULL,
                        "vehicleId" TEXT NOT NULL,
                        "fuelDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "liters" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "pricePerLiter" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "cost" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "kmAtFill" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "fuelType" TEXT,
                        "station" TEXT,
                        "isFullTank" BOOLEAN NOT NULL DEFAULT true,
                        "notes" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "VehicleFuelLog_pkey" PRIMARY KEY ("id"),
                        CONSTRAINT "VehicleFuelLog_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "Vehicle"("id") ON DELETE CASCADE ON UPDATE CASCADE
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "VehicleFuelLog_vehicleId_idx" ON "VehicleFuelLog"("vehicleId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "VehicleFuelLog_fuelDate_idx" ON "VehicleFuelLog"("fuelDate")`)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "VehicleDocument" (
                        "id" TEXT NOT NULL,
                        "vehicleId" TEXT NOT NULL,
                        "type" TEXT NOT NULL,
                        "name" TEXT NOT NULL,
                        "documentNumber" TEXT,
                        "fileUrl" TEXT,
                        "issuer" TEXT,
                        "issueDate" TIMESTAMP(3),
                        "expiryDate" TIMESTAMP(3),
                        "notes" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "VehicleDocument_pkey" PRIMARY KEY ("id"),
                        CONSTRAINT "VehicleDocument_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "Vehicle"("id") ON DELETE CASCADE ON UPDATE CASCADE
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "VehicleDocument_vehicleId_idx" ON "VehicleDocument"("vehicleId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "VehicleDocument_expiryDate_idx" ON "VehicleDocument"("expiryDate")`)

                // ─── Cổng đồng bộ KiotViet ─────────────────────────────────
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "KiotVietConfig" (
                        "id" TEXT NOT NULL DEFAULT 'default',
                        "clientId" TEXT NOT NULL,
                        "clientSecret" TEXT NOT NULL,
                        "retailer" TEXT NOT NULL,
                        "webhookToken" TEXT NOT NULL,
                        "webhookSecret" TEXT,
                        "strictSignature" BOOLEAN NOT NULL DEFAULT false,
                        "enabled" BOOLEAN NOT NULL DEFAULT false,
                        "syncProducts" BOOLEAN NOT NULL DEFAULT true,
                        "syncCustomers" BOOLEAN NOT NULL DEFAULT true,
                        "syncSuppliers" BOOLEAN NOT NULL DEFAULT true,
                        "syncInvoices" BOOLEAN NOT NULL DEFAULT false,
                        "overwriteNames" BOOLEAN NOT NULL DEFAULT false,
                        "overwritePrices" BOOLEAN NOT NULL DEFAULT false,
                        "overwriteStock" BOOLEAN NOT NULL DEFAULT false,
                        "defaultCategoryId" TEXT,
                        "defaultWarehouseId" TEXT,
                        "branchIds" TEXT,
                        "lastSyncAt" TIMESTAMP(3),
                        "lastWebhookAt" TIMESTAMP(3),
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "KiotVietConfig_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "KiotVietConfig_webhookToken_key" ON "KiotVietConfig"("webhookToken")`)
                // Kéo MÃ HÀNG MỚI lúc 0h (12/10/2026, chủ shop: "trong admin thêm cron cập nhật mã hàng mới từ kiot
                // viet qua lúc 0h") — công tắc riêng, mặc định BẬT: chỉ tạo mã KiotViet có mà Kengi chưa có
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "KiotVietConfig" ADD COLUMN IF NOT EXISTS "tuKeoMaMoi" BOOLEAN NOT NULL DEFAULT true`)

                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "KiotVietMap" (
                        "id" TEXT NOT NULL,
                        "entity" TEXT NOT NULL,
                        "kvId" TEXT NOT NULL,
                        "kvCode" TEXT,
                        "localId" TEXT NOT NULL,
                        "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "KiotVietMap_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "KiotVietMap_entity_kvId_key" ON "KiotVietMap"("entity", "kvId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "KiotVietMap_entity_localId_idx" ON "KiotVietMap"("entity", "localId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "KiotVietMap_kvCode_idx" ON "KiotVietMap"("kvCode")`)

                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "KiotVietSyncLog" (
                        "id" TEXT NOT NULL,
                        "entity" TEXT NOT NULL,
                        "mode" TEXT NOT NULL DEFAULT 'manual',
                        "dryRun" BOOLEAN NOT NULL DEFAULT false,
                        "fromDate" TIMESTAMP(3),
                        "toDate" TIMESTAMP(3),
                        "fetched" INTEGER NOT NULL DEFAULT 0,
                        "created" INTEGER NOT NULL DEFAULT 0,
                        "updated" INTEGER NOT NULL DEFAULT 0,
                        "skipped" INTEGER NOT NULL DEFAULT 0,
                        "failed" INTEGER NOT NULL DEFAULT 0,
                        "status" TEXT NOT NULL DEFAULT 'running',
                        "errors" TEXT,
                        "details" TEXT,
                        "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "heartbeatAt" TIMESTAMP(3),
                        "finishedAt" TIMESTAMP(3),
                        CONSTRAINT "KiotVietSyncLog_pkey" PRIMARY KEY ("id")
                    )
                `)
                // Bảng đã tạo từ đợt trước thì thêm cột nhịp tim vào
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "KiotVietSyncLog" ADD COLUMN IF NOT EXISTS "heartbeatAt" TIMESTAMP(3)`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "KiotVietSyncLog" ADD COLUMN IF NOT EXISTS "attempts" INTEGER NOT NULL DEFAULT 0`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "KiotVietSyncLog_mode_idx" ON "KiotVietSyncLog"("mode")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "KiotVietSyncLog_status_idx" ON "KiotVietSyncLog"("status")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "KiotVietSyncLog_startedAt_idx" ON "KiotVietSyncLog"("startedAt")`)

                /**
                 * LỆCH SCHEMA LÀM SẬP ĐĂNG NHẬP — vá gấp 10/08/2026.
                 *
                 * Tính năng kết nối Google Drive thêm 4 cột vào StoreSettings
                 * trong schema Prisma nhưng KHÔNG hề thêm ALTER ở đây. Prisma
                 * sinh client SELECT đủ mọi cột, nên chỉ cần thiếu một cột là
                 * `storeSettings.findUnique()` NÉM LỖI — mà đăng nhập có gọi nó.
                 * Kết quả: nhập đúng mật khẩu vẫn nhận 500 "Internal server
                 * error", nhìn như sập máy chủ:
                 *
                 *   Login error: Invalid `prisma.storeSettings.findUnique()`
                 *   The column `StoreSettings.driveOauthToken` does not exist
                 *
                 * Bài học: production KHÔNG chạy `prisma migrate`, nên thêm cột
                 * vào schema mà quên thêm ALTER ở đây là gài mìn hẹn giờ.
                 */
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "driveFolderId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "driveOauthToken" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "driveOauthEmail" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "driveOauthAt" TIMESTAMP(3)`)

                // ─── Phiếu sửa/bảo hành: nguồn hàng + móc nối tồn kho ──────
                // Xem đầu routes/repairs.ts. Ba dấu mốc thời gian là thứ giữ cho
                // mỗi khoản tồn chỉ ghi MỘT lần và hoàn lại được khi xoá phiếu.
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'customer'`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "productId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "productSku" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "quantity" INTEGER NOT NULL DEFAULT 1`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "branchId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "stockMovedAt" TIMESTAMP(3)`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "replacedStockAt" TIMESTAMP(3)`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "supplierReturnedAt" TIMESTAMP(3)`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "newUnitIssuedAt" TIMESTAMP(3)`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Repair_branchId_idx" ON "Repair"("branchId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Repair_status_idx" ON "Repair"("status")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Repair_source_idx" ON "Repair"("source")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Repair_productId_idx" ON "Repair"("productId")`)

                // ─── Cổng đồng bộ MISA AMIS ────────────────────────────────
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "MisaConfig" (
                        "id" TEXT NOT NULL DEFAULT 'default',
                        "appId" TEXT NOT NULL,
                        "accessCode" TEXT NOT NULL,
                        "orgCompanyCode" TEXT NOT NULL,
                        "baseUrl" TEXT,
                        "enabled" BOOLEAN NOT NULL DEFAULT false,
                        "syncProducts" BOOLEAN NOT NULL DEFAULT true,
                        "syncPartners" BOOLEAN NOT NULL DEFAULT true,
                        "syncStocks" BOOLEAN NOT NULL DEFAULT true,
                        "syncBalance" BOOLEAN NOT NULL DEFAULT false,
                        "overwriteNames" BOOLEAN NOT NULL DEFAULT false,
                        "overwritePrices" BOOLEAN NOT NULL DEFAULT false,
                        "overwriteStock" BOOLEAN NOT NULL DEFAULT false,
                        "overwriteDebt" BOOLEAN NOT NULL DEFAULT false,
                        "negateDebt" BOOLEAN NOT NULL DEFAULT false,
                        "defaultCategoryId" TEXT,
                        "defaultWarehouseId" TEXT,
                        "lastSyncTime" TEXT,
                        "lastSyncAt" TIMESTAMP(3),
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "MisaConfig_pkey" PRIMARY KEY ("id")
                    )
                `)
                // Cột thêm sau đợt đọc lại tài liệu MISA (công nợ + mốc nước)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MisaConfig" ADD COLUMN IF NOT EXISTS "overwriteDebt" BOOLEAN NOT NULL DEFAULT false`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MisaConfig" ADD COLUMN IF NOT EXISTS "negateDebt" BOOLEAN NOT NULL DEFAULT false`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MisaConfig" ADD COLUMN IF NOT EXISTS "lastSyncTime" TEXT`)
                // 09/10/2026 — chiều ĐẨY LÊN MISA (services/misaPush.ts)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MisaConfig" ADD COLUMN IF NOT EXISTS "clientId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MisaConfig" ADD COLUMN IF NOT EXISTS "pushConfig" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "MisaConfig" ADD COLUMN IF NOT EXISTS "clientSecret" TEXT`)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "MisaPushItem" (
                        "id" TEXT NOT NULL,
                        "loai" TEXT NOT NULL,
                        "localId" TEXT NOT NULL,
                        "refNo" TEXT,
                        "orgRefid" TEXT NOT NULL,
                        "voucherType" INTEGER,
                        "ngay" TIMESTAMP(3),
                        "soTien" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "trangThai" TEXT NOT NULL DEFAULT 'da_gui',
                        "loi" TEXT,
                        "lanGui" INTEGER NOT NULL DEFAULT 1,
                        "payload" TEXT,
                        "guiLuc" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "ketQuaLuc" TIMESTAMP(3),
                        CONSTRAINT "MisaPushItem_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "MisaPushItem_loai_localId_key" ON "MisaPushItem"("loai", "localId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaPushItem_trangThai_idx" ON "MisaPushItem"("trangThai")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaPushItem_orgRefid_idx" ON "MisaPushItem"("orgRefid")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaPushItem_guiLuc_idx" ON "MisaPushItem"("guiLuc")`)
                // 13/10/2026 — nhóm Zalo ↔ khách + tin nhóm Zalo do n8n chuyển vào (routes/zalo.ts)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "ZaloNhom" (
                        "id" TEXT NOT NULL,
                        "groupId" TEXT NOT NULL,
                        "tenNhom" TEXT,
                        "maKhach" TEXT NOT NULL,
                        "customerId" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "ZaloNhom_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "ZaloNhom_groupId_key" ON "ZaloNhom"("groupId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ZaloNhom_customerId_idx" ON "ZaloNhom"("customerId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ZaloNhom_maKhach_idx" ON "ZaloNhom"("maKhach")`)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "ZaloTin" (
                        "id" TEXT NOT NULL,
                        "msgId" TEXT,
                        "groupId" TEXT NOT NULL,
                        "customerId" TEXT,
                        "nguoiGui" TEXT,
                        "noiDung" TEXT NOT NULL,
                        "yeuCauHoaDon" BOOLEAN,
                        "thoiDiem" TIMESTAMP(3) NOT NULL,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "ZaloTin_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "ZaloTin_msgId_key" ON "ZaloTin"("msgId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ZaloTin_groupId_idx" ON "ZaloTin"("groupId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ZaloTin_customerId_idx" ON "ZaloTin"("customerId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ZaloTin_thoiDiem_idx" ON "ZaloTin"("thoiDiem")`)
                // 18/10/2026 — cột "Lấy HĐ" trên phiếu: khách nhắn /hoadon trong nhóm Zalo ⇒ phiếu trong ngày = true.
                // CỘT RIÊNG, không dùng vatBuyerInfo (dấu đó làm luồng HĐĐT Kengi tự xuất — HĐ HUTI xuất bên MISA).
                // ⚠ Chạy migrate TRƯỚC khi deploy code có cột này trong model Transaction — thiếu cột là POS hỏng.
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Transaction" ADD COLUMN IF NOT EXISTS "layHoaDon" BOOLEAN NOT NULL DEFAULT false`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Transaction_layHoaDon_idx" ON "Transaction"("layHoaDon") WHERE "layHoaDon"`)
                // 19/10/2026 — khách "luôn lấy hoá đơn" (chủ shop: "2 dạng khách: 1 khách luôn luôn lấy hoá đơn, còn 1 dạng thì tuỳ hứng").
                // true ⇒ phiếu bán của khách tự bật Lấy HĐ (nhịp lib/zaloNhom) + đẩy MISA xuất theo MST; false = tuỳ lúc (/hoadon).
                // ⚠ Chạy migrate TRƯỚC khi deploy code có cột này trong model Customer — danh sách / chi tiết khách đọc mọi cột.
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "luonLayHoaDon" BOOLEAN NOT NULL DEFAULT false`)
                /* 20/10/2026 — KENGI VAULT v4 (routes/storage.ts, lib/khoTaiLieu.ts): bucket riêng tư, thư mục, nhãn, hết hạn + nhắc,
                 * phiên bản, thùng rác, chia sẻ, AI đọc. Cùng danh sách với DDL_VAULT (lib/khoTaiLieu.ts — tự vá lười ở lượt gọi đầu). */
                await (sp as any).$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "StorageFile" ("id" TEXT NOT NULL, "name" TEXT NOT NULL, "url" TEXT NOT NULL, "size" INTEGER NOT NULL, "type" TEXT NOT NULL, "category" TEXT NOT NULL, "referenceId" TEXT, "referenceName" TEXT, "description" TEXT, "uploadedBy" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "StorageFile_pkey" PRIMARY KEY ("id"))`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT 'ready'`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "objectKey" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "thumbKey" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "folderId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "tags" TEXT[] DEFAULT ARRAY[]::TEXT[]`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "referenceType" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "md5" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "pinned" BOOLEAN NOT NULL DEFAULT false`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3)`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "remindDays" INTEGER`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "reminded" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "aiStatus" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "aiData" JSONB`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "aiText" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "aiError" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "aiAt" TIMESTAMP(3)`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 1`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "versionOf" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "uploaderId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "updatedBy" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3)`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "StorageFile" ADD COLUMN IF NOT EXISTS "deletedBy" TEXT`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StorageFile_status_idx" ON "StorageFile"("status")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StorageFile_folderId_idx" ON "StorageFile"("folderId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StorageFile_referenceType_referenceId_idx" ON "StorageFile"("referenceType", "referenceId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StorageFile_expiresAt_idx" ON "StorageFile"("expiresAt")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StorageFile_md5_idx" ON "StorageFile"("md5")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StorageFile_versionOf_idx" ON "StorageFile"("versionOf")`)
                await (sp as any).$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "StorageFolder" ("id" TEXT NOT NULL, "name" TEXT NOT NULL, "parentId" TEXT, "color" TEXT, "createdBy" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "StorageFolder_pkey" PRIMARY KEY ("id"))`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StorageFolder_parentId_idx" ON "StorageFolder"("parentId")`)
                await (sp as any).$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "StorageActivity" ("id" TEXT NOT NULL, "fileId" TEXT, "action" TEXT NOT NULL, "actor" TEXT NOT NULL, "actorId" TEXT, "detail" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "StorageActivity_pkey" PRIMARY KEY ("id"))`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StorageActivity_fileId_idx" ON "StorageActivity"("fileId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StorageActivity_createdAt_idx" ON "StorageActivity"("createdAt")`)
                await (sp as any).$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "StorageShare" ("id" TEXT NOT NULL, "fileId" TEXT NOT NULL, "createdBy" TEXT NOT NULL, "note" TEXT, "expiresAt" TIMESTAMP(3) NOT NULL, "maxViews" INTEGER, "views" INTEGER NOT NULL DEFAULT 0, "revokedAt" TIMESTAMP(3), "lastViewAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "StorageShare_pkey" PRIMARY KEY ("id"))`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StorageShare_fileId_idx" ON "StorageShare"("fileId")`)
                await (sp as any).$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "StorageConfig" ("key" TEXT NOT NULL, "value" TEXT NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "StorageConfig_pkey" PRIMARY KEY ("key"))`)
                /* 20/10/2026 — CHATBOT trả lời khách qua webhook n8n (routes/chatbot.ts): shop + kho kiến thức soạn ở kengi.vn/chatbot.
                 * Cùng câu với DDL_CHATBOT (lib/chatbotLuuTru.ts — tự tạo ở lượt gọi đầu nên không bắt buộc chạy migrate trước). */
                await (sp as any).$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "ChatbotShop" ("id" TEXT NOT NULL, "ten" TEXT NOT NULL, "kenh" TEXT, "san" TEXT NOT NULL DEFAULT '', "kienThuc" TEXT NOT NULL, "thuTu" INTEGER NOT NULL DEFAULT 0, "capNhatBoi" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "ChatbotShop_pkey" PRIMARY KEY ("id"))`)
                // 21/10/2026 — webhook đầu vào / đầu ra của chatbot (lib/chatbotWebhook.ts)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ChatbotShop" ADD COLUMN IF NOT EXISTS "webhookToken" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ChatbotShop" ADD COLUMN IF NOT EXISTS "webhookRa" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ChatbotShop" ADD COLUMN IF NOT EXISTS "webhookRaKhoa" TEXT`)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "ChatbotShop_webhookToken_key" ON "ChatbotShop"("webhookToken")`)
                // 18/10/2026 — quét nhóm Zalo qua n8n + gửi tin cho khách (routes/zalo.ts, lib/zaloGui.ts)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "ZaloCauHinh" (
                        "id" TEXT NOT NULL DEFAULT 'default',
                        "n8nQuetUrl" TEXT,
                        "n8nGuiUrl" TEXT,
                        "guiMoiPhut" INTEGER NOT NULL DEFAULT 4,
                        "quetLuc" TIMESTAMP(3),
                        "quetKetQua" TEXT,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "ZaloCauHinh_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "ZaloNhomQuet" (
                        "id" TEXT NOT NULL,
                        "groupId" TEXT NOT NULL,
                        "tenNhom" TEXT,
                        "soThanhVien" INTEGER,
                        "quetLuc" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "ZaloNhomQuet_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "ZaloNhomQuet_groupId_key" ON "ZaloNhomQuet"("groupId")`)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "ZaloDotGui" (
                        "id" TEXT NOT NULL,
                        "tieuDe" TEXT,
                        "noiDung" TEXT NOT NULL,
                        "anh" TEXT,
                        "trangThai" TEXT NOT NULL DEFAULT 'dang_gui',
                        "soNhom" INTEGER NOT NULL DEFAULT 0,
                        "nguoiTao" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "ZaloDotGui_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ZaloDotGui_createdAt_idx" ON "ZaloDotGui"("createdAt")`)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "ZaloDotGuiNhom" (
                        "id" TEXT NOT NULL,
                        "dotId" TEXT NOT NULL,
                        "groupId" TEXT NOT NULL,
                        "customerId" TEXT,
                        "tenNhom" TEXT,
                        "trangThai" TEXT NOT NULL DEFAULT 'cho',
                        "loi" TEXT,
                        "lanThu" INTEGER NOT NULL DEFAULT 0,
                        "guiLuc" TIMESTAMP(3),
                        CONSTRAINT "ZaloDotGuiNhom_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "ZaloDotGuiNhom_dotId_groupId_key" ON "ZaloDotGuiNhom"("dotId", "groupId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ZaloDotGuiNhom_trangThai_idx" ON "ZaloDotGuiNhom"("trangThai")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ZaloDotGuiNhom_dotId_idx" ON "ZaloDotGuiNhom"("dotId")`)
                // Báo doanh số theo nhóm hàng (18/10/2026): cấu hình của đợt + số liệu chốt cho từng nhóm lúc tạo đợt
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ZaloDotGui" ADD COLUMN IF NOT EXISTS "doanhSo" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ZaloDotGuiNhom" ADD COLUMN IF NOT EXISTS "bien" TEXT`)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "MisaMap" (
                        "id" TEXT NOT NULL,
                        "entity" TEXT NOT NULL,
                        "misaId" TEXT NOT NULL,
                        "misaCode" TEXT,
                        "localId" TEXT NOT NULL,
                        "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "MisaMap_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "MisaMap_entity_misaId_key" ON "MisaMap"("entity", "misaId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaMap_entity_localId_idx" ON "MisaMap"("entity", "localId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaMap_misaCode_idx" ON "MisaMap"("misaCode")`)
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "MisaSyncLog" (
                        "id" TEXT NOT NULL,
                        "entity" TEXT NOT NULL,
                        "mode" TEXT NOT NULL DEFAULT 'manual',
                        "dryRun" BOOLEAN NOT NULL DEFAULT false,
                        "fromDate" TIMESTAMP(3),
                        "fetched" INTEGER NOT NULL DEFAULT 0,
                        "created" INTEGER NOT NULL DEFAULT 0,
                        "updated" INTEGER NOT NULL DEFAULT 0,
                        "skipped" INTEGER NOT NULL DEFAULT 0,
                        "failed" INTEGER NOT NULL DEFAULT 0,
                        "status" TEXT NOT NULL DEFAULT 'running',
                        "errors" TEXT,
                        "details" TEXT,
                        "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "heartbeatAt" TIMESTAMP(3),
                        "attempts" INTEGER NOT NULL DEFAULT 0,
                        "finishedAt" TIMESTAMP(3),
                        CONSTRAINT "MisaSyncLog_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaSyncLog_mode_idx" ON "MisaSyncLog"("mode")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaSyncLog_status_idx" ON "MisaSyncLog"("status")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaSyncLog_startedAt_idx" ON "MisaSyncLog"("startedAt")`)

                /* Mau in dong bo giua cac may (2026-08-14).
                 * Truoc day mau in chi nam trong localStorage cua tung trinh
                 * duyet: sua tren may tinh thi may POS van in mau cu, va xoa du
                 * lieu trinh duyet la mat sach. */
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "PrintTemplate" (
                        "id" TEXT NOT NULL,
                        "name" TEXT NOT NULL,
                        "type" TEXT NOT NULL,
                        "htmlSource" TEXT NOT NULL,
                        "linkedPrinter" TEXT NOT NULL DEFAULT '',
                        "isDefault" BOOLEAN NOT NULL DEFAULT false,
                        "isBuiltIn" BOOLEAN NOT NULL DEFAULT false,
                        "daSuaTay" BOOLEAN NOT NULL DEFAULT false,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "PrintTemplate_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PrintTemplate_type_idx" ON "PrintTemplate"("type")`)

                /* Huy hang tra khong dung lai duoc (2026-08-14).
                 * Truoc day giao dien co nut "huy hang loai" nhung backend khong
                 * co endpoint; hook bat 404 roi bao thanh cong gia. Cot nay de
                 * ghi nhan that, tach khoi restocked vi mot mon chi duoc di MOT
                 * trong hai duong. */
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ReturnItem" ADD COLUMN IF NOT EXISTS "disposed" BOOLEAN NOT NULL DEFAULT false`)
                // Dong hang tren phieu ban ma mon tra / mon giam gia thuoc ve (31/12/2026). Phieu cu de trong, suy theo don gia nhu truoc.
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "ReturnItem" ADD COLUMN IF NOT EXISTS "dongId" TEXT`)

                /* Ban phan tich AI da luu (2026-08-14).
                 * Moi luot chay tro ly ton 30-60 giay cho va ton han muc Gemini
                 * cua chinh cua hang; truoc day ket qua chi nam trong bo nho
                 * trinh duyet, doi tab la mat va phai chay lai tu dau. */
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "AiReport" (
                        "id" TEXT NOT NULL,
                        "loai" TEXT NOT NULL DEFAULT 'khac',
                        "ky" TEXT NOT NULL DEFAULT '',
                        "tuNgay" TEXT,
                        "denNgay" TEXT,
                        "tieuDe" TEXT NOT NULL,
                        "noiDung" TEXT NOT NULL,
                        "toolCalls" TEXT,
                        "createdBy" TEXT,
                        "createdByName" TEXT,
                        "branchId" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "AiReport_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "AiReport_loai_idx" ON "AiReport"("loai")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "AiReport_createdAt_idx" ON "AiReport"("createdAt")`)

                /* Hoi thoai voi tro ly AI (2026-08-14).
                 * Truoc day toan bo cuoc tro chuyen chi nam trong useState —
                 * bam F5 la mat sach, ke ca nhung cau tra loi vua ton han muc
                 * Gemini va vai chuc giay cho. */
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "AiChat" (
                        "id" TEXT NOT NULL,
                        "tieuDe" TEXT NOT NULL,
                        "noiDung" TEXT NOT NULL,
                        "soLuot" INTEGER NOT NULL DEFAULT 0,
                        "createdBy" TEXT,
                        "createdByName" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "AiChat_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "AiChat_updatedAt_idx" ON "AiChat"("updatedAt")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "AiChat_createdBy_idx" ON "AiChat"("createdBy")`)

                /* Ma dong hang ben san (2026-08-14).
                 * Webhook GHI cot nay tu lau nhung schema chua bao gio co no:
                 * ca lenh tao don nem loi "Unknown argument externalItemId" —
                 * 152 don tu webhook trong 7 ngay khong luu duoc. returnSync
                 * cung DOC chinh cot nay de khop hang tra, nen doi chieu tra
                 * hang khong bao gio khop. */
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "OnlineOrderItem" ADD COLUMN IF NOT EXISTS "externalItemId" TEXT`)

                /* Repair.customerId — co trong schema nhung log production bao
                 * "does not exist in the current database" o mot so cua hang. */
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "customerId" TEXT`)
                // Gửi NCC theo lô + chọn NCC (2026-08-19) — ghép lại từ bản đang chạy trên prod 21/08.
                // Cây này ra đời trước nên thiếu; thiếu cột thì route repairs ghi xuống sẽ nổ.
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "supplierId" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "supplierName" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "supplierBatchCode" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "sentToSupplierAt" TIMESTAMP(3)`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Repair" ADD COLUMN IF NOT EXISTS "queuedForSupplierAt" TIMESTAMP(3)`)
                // 18/08/2026 — điều khoản thanh toán mặc định của NCC (xem schema Supplier)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Supplier" ADD COLUMN IF NOT EXISTS "paymentTermDays" INTEGER`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Supplier" ADD COLUMN IF NOT EXISTS "paymentTerms" TEXT`)
                // 18/08/2026 chiều — kiểu điều khoản đầy đủ (net/dom/eom) cho NCC
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Supplier" ADD COLUMN IF NOT EXISTS "paymentTermType" TEXT`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Supplier" ADD COLUMN IF NOT EXISTS "paymentTermDom" INTEGER`)
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "Supplier" ADD COLUMN IF NOT EXISTS "paymentTermMonthOffset" INTEGER`)

                /* 21/08/2026 — ĐỔ EXCEL MISA (mua/bán không có API, chỉ xuất Excel).
                 * Ba bảng giữ nguyên văn sổ MISA, KHÔNG đẻ ra Transaction — POS đã ghi
                 * đơn thật rồi, đổ thêm một bộ nữa là đếm trùng doanh thu. Khai tay ở đây
                 * vì `db push` không chạy được trên prod (xem sync-schemas). */
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "MisaImportBatch" (
                        "id" TEXT NOT NULL,
                        "loai" TEXT NOT NULL,
                        "tenFile" TEXT NOT NULL,
                        "kyBaoCao" TEXT,
                        "tongDong" INTEGER NOT NULL DEFAULT 0,
                        "docDuoc" INTEGER NOT NULL DEFAULT 0,
                        "boQua" INTEGER NOT NULL DEFAULT 0,
                        "soChungTu" INTEGER NOT NULL DEFAULT 0,
                        "tongTien" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "tongThue" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "chiTiet" TEXT,
                        "apply" BOOLEAN NOT NULL DEFAULT false,
                        "userId" TEXT,
                        "userName" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "MisaImportBatch_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaImportBatch_loai_createdAt_idx" ON "MisaImportBatch"("loai", "createdAt")`)

                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "MisaSaleDoc" (
                        "id" TEXT NOT NULL,
                        "soChungTu" TEXT NOT NULL,
                        "soHoaDon" TEXT,
                        "ngayChungTu" TIMESTAMP(3),
                        "ngayHachToan" TIMESTAMP(3),
                        "ngayHoaDon" TIMESTAMP(3),
                        "maKhach" TEXT,
                        "tenKhach" TEXT,
                        "nguonTenKhach" TEXT DEFAULT 'cot',
                        "dienGiai" TEXT,
                        "customerId" TEXT,
                        "tongDoanhSo" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "tongThue" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "tongChietKhau" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "tongTra" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "thieuGiaVon" BOOLEAN NOT NULL DEFAULT true,
                        "batchId" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "MisaSaleDoc_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "MisaSaleDoc_soChungTu_key" ON "MisaSaleDoc"("soChungTu")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaSaleDoc_ngayChungTu_idx" ON "MisaSaleDoc"("ngayChungTu")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaSaleDoc_soHoaDon_idx" ON "MisaSaleDoc"("soHoaDon")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaSaleDoc_customerId_idx" ON "MisaSaleDoc"("customerId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaSaleDoc_batchId_idx" ON "MisaSaleDoc"("batchId")`)

                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "MisaSaleLine" (
                        "id" TEXT NOT NULL,
                        "docId" TEXT NOT NULL,
                        "maHang" TEXT NOT NULL,
                        "tenHang" TEXT,
                        "dvt" TEXT,
                        "soLuong" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "donGia" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "doanhSo" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "chietKhau" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "soLuongTra" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "giaTriTra" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "giamGia" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "thueGtgt" DOUBLE PRECISION NOT NULL DEFAULT 0,
                        "tkThueGtgt" TEXT,
                        "giaVon" DOUBLE PRECISION,
                        "productId" TEXT,
                        "dongSo" INTEGER,
                        CONSTRAINT "MisaSaleLine_pkey" PRIMARY KEY ("id"),
                        CONSTRAINT "MisaSaleLine_docId_fkey" FOREIGN KEY ("docId") REFERENCES "MisaSaleDoc"("id") ON DELETE CASCADE ON UPDATE CASCADE
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaSaleLine_docId_idx" ON "MisaSaleLine"("docId")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaSaleLine_maHang_idx" ON "MisaSaleLine"("maHang")`)
                await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MisaSaleLine_productId_idx" ON "MisaSaleLine"("productId")`)

                /* ĐẶC ĐIỂM SẢN PHẨM AI rút từ mô tả (14/11/2026, lib/dacDiemSanPham.ts) — bảng RIÊNG, không thêm cột Product */
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "DacDiemSanPham" (
                        "id" TEXT NOT NULL,
                        "productId" TEXT NOT NULL,
                        "dacDiem" TEXT NOT NULL,
                        "bamMoTa" TEXT NOT NULL,
                        "nguon" TEXT NOT NULL,
                        "model" TEXT,
                        "nguoiSua" TEXT,
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "DacDiemSanPham_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "DacDiemSanPham_productId_key" ON "DacDiemSanPham"("productId")`)

                /* LIÊN KẾT LỊCH THANH TOÁN cho NCC (02/12/2026, routes/lichThanhToan.ts) — một dòng mỗi NCC, mã bí mật duy nhất */
                await (sp as any).$executeRawUnsafe(`
                    CREATE TABLE IF NOT EXISTS "LienKetLichNcc" (
                        "id" TEXT NOT NULL,
                        "supplierId" TEXT NOT NULL,
                        "biMat" TEXT NOT NULL,
                        "moLuc" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "nguoiMo" TEXT,
                        "thuHoiLuc" TIMESTAMP(3),
                        "nguoiThuHoi" TEXT,
                        "soLanXem" INTEGER NOT NULL DEFAULT 0,
                        "xemLanCuoi" TIMESTAMP(3),
                        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        CONSTRAINT "LienKetLichNcc_pkey" PRIMARY KEY ("id")
                    )
                `)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "LienKetLichNcc_supplierId_key" ON "LienKetLichNcc"("supplierId")`)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "LienKetLichNcc_biMat_key" ON "LienKetLichNcc"("biMat")`)
                /* Mã NCC + Mã bí mật NCC tự gõ ở kengi.vn/lich-thanh-toan + bộ đếm khoá khi gõ sai (02/12/2026) */
                await (sp as any).$executeRawUnsafe(`
                    ALTER TABLE "LienKetLichNcc"
                        ADD COLUMN IF NOT EXISTS "maNcc" TEXT,
                        ADD COLUMN IF NOT EXISTS "maBiMat" TEXT,
                        ADD COLUMN IF NOT EXISTS "soLanSai" INTEGER NOT NULL DEFAULT 0,
                        ADD COLUMN IF NOT EXISTS "soLanKhoa" INTEGER NOT NULL DEFAULT 0,
                        ADD COLUMN IF NOT EXISTS "khoaDen" TIMESTAMP(3),
                        ADD COLUMN IF NOT EXISTS "tongLanSai" INTEGER NOT NULL DEFAULT 0,
                        ADD COLUMN IF NOT EXISTS "saiLanCuoi" TIMESTAMP(3)
                `)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "LienKetLichNcc_maNcc_key" ON "LienKetLichNcc"("maNcc")`)
                /* Lịch chung cả NHÓM NCC (dòng mang groupId, KHÔNG supplierId) + chỉ phiếu nhập N ngày gần nhất (02/12/2026).
                 * DROP NOT NULL chạy lại nhiều lần vẫn vô hại. */
                await (sp as any).$executeRawUnsafe(`ALTER TABLE "LienKetLichNcc" ALTER COLUMN "supplierId" DROP NOT NULL`)
                await (sp as any).$executeRawUnsafe(`
                    ALTER TABLE "LienKetLichNcc"
                        ADD COLUMN IF NOT EXISTS "groupId" TEXT,
                        ADD COLUMN IF NOT EXISTS "soNgayQuaKhu" INTEGER
                `)
                await (sp as any).$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "LienKetLichNcc_groupId_key" ON "LienKetLichNcc"("groupId")`)

                /* BÁO GIÁ làm lại (02/12/2026, routes/quotations.ts + lib/baoGia.ts) — khách, thuế GTGT, mốc gửi/chốt/từ chối,
                 * lúc chuyển sang POS. Ba cột cũ customerEmail/subtotal/discount trước đây do route tự ALTER ở MỖI lần mở
                 * danh sách — ghi lại đây cho đủ. Bọc riêng: schema thiếu bảng Quotation không được chặn các bước sau. */
                try {
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "customerEmail" TEXT`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "subtotal" DOUBLE PRECISION NOT NULL DEFAULT 0`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "discount" DOUBLE PRECISION NOT NULL DEFAULT 0`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "customerId" TEXT`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "customerAddress" TEXT`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "customerCompany" TEXT`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "customerTaxId" TEXT`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "discountPercent" DOUBLE PRECISION`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "taxRate" DOUBLE PRECISION`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "taxAmount" DOUBLE PRECISION NOT NULL DEFAULT 0`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "createdById" TEXT`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "createdByName" TEXT`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "sentAt" TIMESTAMP(3)`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "acceptedAt" TIMESTAMP(3)`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "rejectedAt" TIMESTAMP(3)`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "rejectReason" TEXT`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "convertedAt" TIMESTAMP(3)`)
                } catch (e: any) {
                    storeResults.push(`${store.name}: Quotation — ${e.message}`)
                }

                /* BÁN HÀNG LƯU ĐỘNG (02/12/2026, routes/salesTrips.ts): tiền mặt phải nộp CHỤP lúc đóng chuyến + tiền thực nộp
                 * (trước đây ghép chữ vào notes). Bọc riêng như Quotation. */
                try {
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "SalesTrip" ADD COLUMN IF NOT EXISTS "expectedCash" DOUBLE PRECISION`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "SalesTrip" ADD COLUMN IF NOT EXISTS "actualCash" DOUBLE PRECISION`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "SalesTrip" ADD COLUMN IF NOT EXISTS "cashCountedAt" TIMESTAMP(3)`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "SalesTrip" ADD COLUMN IF NOT EXISTS "cashCountedBy" TEXT`)
                } catch (e: any) {
                    storeResults.push(`${store.name}: SalesTrip — ${e.message}`)
                }
                /* GIAO DỊCH lọc theo NGÀY BÁN = COALESCE(transactionDate, createdAt) (02/12/2026, routes/transactions.ts) */
                try {
                    await (sp as any).$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Transaction_transactionDate_idx" ON "Transaction"("transactionDate")`)
                } catch (e: any) {
                    storeResults.push(`${store.name}: Transaction index — ${e.message}`)
                }
                /* CHUYỂN HÀNG GIỮA CHI NHÁNH (06/12/2026, phương án A — routes/chuyenChiNhanh.ts): phiếu chuyển HAI BƯỚC gửi → nhận.
                 * Số THỰC NHẬN từng dòng + ai nhận / lúc nào. Bọc riêng như Quotation. */
                try {
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "StockTransfer" ADD COLUMN IF NOT EXISTS "receivedAt" TIMESTAMP(3)`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "StockTransfer" ADD COLUMN IF NOT EXISTS "receivedById" TEXT`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "StockTransfer" ADD COLUMN IF NOT EXISTS "receivedByName" TEXT`)
                    await (sp as any).$executeRawUnsafe(`ALTER TABLE "StockTransferItem" ADD COLUMN IF NOT EXISTS "receivedQuantity" INTEGER`)
                } catch (e: any) {
                    storeResults.push(`${store.name}: StockTransfer — ${e.message}`)
                }

                /**
                 * GỠ INDEX HÀM đã thử ngày 18/08/2026 — CHÚNG LÀM CHẬM HẲN.
                 * Ý định: giúp các join LOWER(TRIM(sku)). Thực tế planner chuyển
                 * các phép gộp toàn bảng (GROUP BY LOWER(TRIM(sku)) trong nhánh
                 * "đã xuất HĐ"/"nhập VAT") từ SeqScan+HashAggregate sang quét
                 * index ngẫu nhiên → /einvoice/tax-stock-gap 30 ngày tụt từ 5,4s
                 * xuống 79s, khoảng "tất cả" quá 240s. Đo xong gỡ ngay, giữ
                 * DROP idempotent để mọi cửa hàng đều sạch.
                 */
                await (sp as any).$executeRawUnsafe(`DROP INDEX IF EXISTS "Product_sku_lower_idx"`)
                await (sp as any).$executeRawUnsafe(`DROP INDEX IF EXISTS "TransactionItem_sku_lower_idx"`)
                await (sp as any).$executeRawUnsafe(`DROP INDEX IF EXISTS "ImportReceiptItem_sku_lower_idx"`)
                await (sp as any).$executeRawUnsafe(`DROP INDEX IF EXISTS "OnlineOrder_online_receipt_idx"`)

                storeResults.push(`${store.name}: OK`)
            } catch (e: any) {
                storeResults.push(`${store.name}: ${e.message}`)
            }
        }

        res.json({ success: true, message: 'Migration complete', storeResults })
    } catch (err: any) {
        console.error('Migration error:', err)
        res.status(500).json({ success: false, error: errMsg(err, 'Migration failed') })
    }
})

// ─── GET /admin/upgrade-requests — List ALL upgrade requests (cross-schema) ──
router.get('/upgrade-requests', async (req: Request, res: Response) => {
    try {
        const statusFilter = (req.query.status as string) || 'all'
        const allStores = await prisma.store.findMany({ select: { code: true, name: true, schema: true, addOns: true } }) as any[]

        const allRequests: any[] = []
        await Promise.all(allStores.map(async (store) => {
            try {
                const sp = getStorePrisma(store.schema)
                const rows: any[] = await (sp as any).$queryRawUnsafe(
                    statusFilter === 'all'
                        ? `SELECT * FROM "UpgradeRequest" ORDER BY "createdAt" DESC`
                        : `SELECT * FROM "UpgradeRequest" WHERE "status" = $1 ORDER BY "createdAt" DESC`,
                    ...(statusFilter === 'all' ? [] : [statusFilter])
                ).catch(() => [])
                // Yêu cầu đang chờ kèm «sẽ thêm / sẽ BỎ» so với tiện ích cửa hàng đang có (14/12/2026, lib/duyetNangCap)
                rows.forEach(r => allRequests.push({ ...r, _storeSchema: store.schema, ...xemTruocDuyet(r, store.addOns) }))
            } catch { /* table might not exist */ }
        }))

        // Sort all combined requests by createdAt desc
        allRequests.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())

        res.json({ success: true, data: allRequests })
    } catch (err) {
        console.error('Admin list upgrade requests error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── PUT /admin/upgrade-requests/:storeCode/:id/approve ─────────────────────
router.put('/upgrade-requests/:storeCode/:id/approve', async (req: Request, res: Response) => {
    try {
        /* Lõi ở lib/duyetNangCap (14/12/2026): chỉ duyệt yêu cầu ĐANG CHỜ; tiện ích chỉ-quản-trị giữ nguyên; tiện ích
         * cửa hàng sắp MẤT thì body phải có `xacNhanBo` đúng danh sách đó, thiếu ⇒ 409 se_bo_tien_ich, không đổi gì. */
        const kq = await duyetYeuCauNangCap({
            registry: prisma as any,
            layClient: (schema: string) => getStorePrisma(schema) as any,
            storeCode: String(req.params.storeCode),
            id: String(req.params.id),
            xacNhanBo: req.body?.xacNhanBo,
        })
        res.status(kq.ma).json(kq.than)
    } catch (err) {
        console.error('Admin approve upgrade error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── PUT /admin/upgrade-requests/:storeCode/:id/reject ──────────────────────
router.put('/upgrade-requests/:storeCode/:id/reject', async (req: Request, res: Response) => {
    try {
        const { storeCode, id } = req.params
        const { reason } = req.body
        const store = await prisma.store.findUnique({ where: { code: String(storeCode) } })
        if (!store) return res.status(404).json({ success: false, error: 'Store not found' })

        const sp = getStorePrisma(store.schema)
        await (sp as any).$executeRawUnsafe(
            `UPDATE "UpgradeRequest" SET "status" = 'rejected', "rejectedReason" = $1, "updatedAt" = NOW() WHERE "id" = $2`,
            reason || '', id
        )

        console.log(`[Admin] Rejected upgrade: ${storeCode} (reason: ${reason || 'none'})`)

        // Create notification for store
        try {
            await sp.notification.create({
                data: {
                    title: '❌ Yêu cầu nâng cấp bị từ chối',
                    message: `Yêu cầu nâng cấp gói dịch vụ đã bị từ chối.${reason ? ` Lý do: ${reason}` : ''}`,
                    type: 'warning',
                },
            })
        } catch { /* notification table might not exist */ }

        res.json({ success: true, message: 'Đã từ chối yêu cầu nâng cấp' })
    } catch (err) {
        console.error('Admin reject upgrade error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})
/* ĐÃ GỠ: bản khai TRÙNG thứ hai của `POST /admin/sync-schemas`.
 *
 * Nó nằm sau bản ở dòng ~613 nên Express KHÔNG BAO GIỜ gọi tới — mã chết hoàn
 * toàn im lặng suốt thời gian qua. Việc nó định làm là thêm hai cột
 * `SalesTripItem.actualQty` và `.damagedQty` bằng ALTER thô; đã kiểm prod
 * 15/08/2026, hai cột đó CÓ THẬT (không dòng log P2022 nào trong 7 ngày) nên
 * gỡ đi không mất gì — chúng đã vào bằng đường khác.
 *
 * Phát hiện nhờ phép dò route trùng mới thêm vào scripts/check-api-contract.ts,
 * sau khi chính tôi đặt trùng tên `/admin/store-health` và mất một lúc mới hiểu
 * vì sao gọi ra lại nhận dữ liệu kênh sàn của KENGISTORE.
 */

// ─── POST /admin/seed-coa ─────────────────────────────────────────────────────
// (Re)seed the full Vietnamese chart of accounts (TT99/2025, có dấu) into EVERY
// store. force mặc định = true: cập nhật lại tên TK hệ thống (sửa tên không dấu
// cũ), tạo TK còn thiếu; TK người dùng tự thêm (isSystem=false) không bị đụng.
router.post('/seed-coa', async (req: Request, res: Response) => {
    try {
        const { COA_SEED } = await import('../lib/chartOfAccounts')
        const force = req.body?.force !== false
        const stores = await registryPrisma.store.findMany({ select: { name: true, schema: true, code: true } }) as any[]
        const results: { store: string; created: number; updated: number; skipped: number; error?: string }[] = []

        for (const store of stores) {
            let created = 0, updated = 0, skipped = 0
            try {
                const sp: any = getStorePrisma(store.schema)
                for (const acc of COA_SEED) {
                    const data = {
                        code: acc.code, name: acc.name, nameEn: acc.nameEn ?? null,
                        level: acc.level, parentCode: acc.parentCode ?? null,
                        type: acc.type, nature: acc.nature, description: acc.description ?? null,
                        isSystem: true, isActive: true,
                    }
                    const existing = await sp.chartOfAccount.findUnique({ where: { code: acc.code } })
                    if (existing) {
                        if (!force) { skipped++; continue }
                        const { code: _c, ...updateData } = data
                        await sp.chartOfAccount.update({ where: { code: acc.code }, data: updateData })
                        updated++
                    } else {
                        await sp.chartOfAccount.create({ data }).then(() => created++).catch((e: any) => {
                            if (e?.code === 'P2002') skipped++; else throw e
                        })
                    }
                }
                results.push({ store: store.code, created, updated, skipped })
                console.log(`✅ COA seeded: ${store.code} (+${created} new, ${updated} updated)`)
            } catch (err: any) {
                results.push({ store: store.code, created, updated, skipped, error: err?.message?.slice(0, 200) })
                console.error(`❌ COA seed failed: ${store.code}`, err?.message?.slice(0, 300))
            }
        }

        res.json({ success: true, total: COA_SEED.length, stores: results })
    } catch (err) {
        console.error('Seed COA error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── POST /admin/fix-online-journal ──────────────────────────────────────────
// Dọn dữ liệu bút toán đơn TMĐT cũ trong MỌI store:
//   1. Doanh thu/giá vốn cũ (ONLINE-/OCOGS-): xóa nếu đã có bộ chuẩn
//      (SALE-/COGS-ONLINE-), ngược lại đổi sang ref chuẩn + Nợ 131-<SÀN>.
//   2. XÓA HẾT bút toán phí per-đơn (PFEE-/FEE-ONLINE-) — phí sàn nay ghi nhận
//      theo hoá đơn GTGT cuối kỳ (PFEEINV-*), không book ước tính per-đơn nữa.
//   3. SALE-/VAT-ONLINE- đã ghi nhầm Nợ 111/112/131 → sửa về 131-<SÀN>.
//   4. Sửa mojibake (BÃƒÂ¡n → Bán) trong description/tên TK của TOÀN BỘ bút toán.
router.post('/fix-online-journal', async (_req: Request, res: Response) => {
    try {
        const { PLATFORM_AR, detectOnlinePlatform } = await import('../lib/autoJournal')
        const { fixMojibake } = await import('../lib/fixMojibake')
        const stores = await registryPrisma.store.findMany({ select: { name: true, schema: true, code: true } }) as any[]
        const results: any[] = []

        const arFor = (orderNumber: string) => {
            const pf = detectOnlinePlatform(orderNumber) || detectOnlinePlatform(`ONLINE-${orderNumber}`)
            return PLATFORM_AR[pf || 'online'] ?? PLATFORM_AR.online!
        }

        for (const store of stores) {
            let deleted = 0, rebooked = 0, repointed = 0, demojibaked = 0
            try {
                const sp: any = getStorePrisma(store.schema)
                const entries: any[] = await sp.journalEntry.findMany({
                    select: {
                        id: true, reference: true, referenceType: true, description: true,
                        debitAccount: true, debitAccountName: true, creditAccount: true, creditAccountName: true,
                    },
                })
                const refSet = new Set(entries.map(e => e.reference).filter(Boolean))

                for (const e of entries) {
                    const ref: string = e.reference || ''

                    // 1+2: bộ ref cũ ONLINE-/PFEE-/OCOGS-
                    let m: RegExpMatchArray | null
                    if ((m = ref.match(/^ONLINE-(.+)$/)) && e.referenceType === 'online') {
                        const orderNumber = m[1]!
                        if (refSet.has(`SALE-ONLINE-${orderNumber}`)) {
                            await sp.journalEntry.delete({ where: { id: e.id } }).catch(() => { })
                            deleted++
                        } else {
                            const ar = arFor(orderNumber)
                            await sp.journalEntry.update({
                                where: { id: e.id },
                                data: {
                                    reference: `SALE-ONLINE-${orderNumber}`,
                                    debitAccount: ar.account, debitAccountName: ar.name,
                                    description: `Bán hàng qua ${ar.label} ${orderNumber}`,
                                },
                            }).catch(() => { })
                            refSet.add(`SALE-ONLINE-${orderNumber}`)
                            rebooked++
                        }
                        continue
                    }
                    // Phí sàn per-đơn (ước tính) bị bỏ — phí giờ ghi theo hoá đơn
                    // GTGT cuối kỳ (PFEEINV-*). Xoá hết bút toán phí per-đơn cũ.
                    // Lưu ý: /^PFEE-/ KHÔNG khớp PFEEINV-* (sau "PFEE" là "I", không phải "-").
                    if (ref.match(/^PFEE-/) || ref.match(/^FEE-ONLINE-/)) {
                        await sp.journalEntry.delete({ where: { id: e.id } }).catch(() => { })
                        deleted++
                        continue
                    }
                    if ((m = ref.match(/^OCOGS-(.+)$/))) {
                        const orderNumber = m[1]!
                        if (refSet.has(`COGS-ONLINE-${orderNumber}`)) {
                            await sp.journalEntry.delete({ where: { id: e.id } }).catch(() => { })
                            deleted++
                        } else {
                            await sp.journalEntry.update({
                                where: { id: e.id },
                                data: { reference: `COGS-ONLINE-${orderNumber}`, description: `Giá vốn online ${orderNumber}` },
                            }).catch(() => { })
                            refSet.add(`COGS-ONLINE-${orderNumber}`)
                            rebooked++
                        }
                        continue
                    }

                    // 3: SALE-/VAT-ONLINE- ghi nhầm tiền mặt/ngân hàng/131 chung
                    if ((m = ref.match(/^(SALE|VAT)-ONLINE-(.+)$/)) && ['111', '112', '131'].includes(e.debitAccount)) {
                        const ar = arFor(m[2]!)
                        await sp.journalEntry.update({
                            where: { id: e.id },
                            data: { debitAccount: ar.account, debitAccountName: ar.name },
                        }).catch(() => { })
                        repointed++
                        continue
                    }
                    // 4: mojibake trong description / tên TK
                    const fixedDesc = fixMojibake(e.description)
                    const fixedDn = fixMojibake(e.debitAccountName)
                    const fixedCn = fixMojibake(e.creditAccountName)
                    if (fixedDesc !== (e.description || '') || fixedDn !== (e.debitAccountName || '') || fixedCn !== (e.creditAccountName || '')) {
                        await sp.journalEntry.update({
                            where: { id: e.id },
                            data: {
                                ...(fixedDesc !== (e.description || '') ? { description: fixedDesc } : {}),
                                ...(fixedDn !== (e.debitAccountName || '') ? { debitAccountName: fixedDn } : {}),
                                ...(fixedCn !== (e.creditAccountName || '') ? { creditAccountName: fixedCn } : {}),
                            },
                        }).catch(() => { })
                        demojibaked++
                    }
                }

                results.push({ store: store.code, total: entries.length, deleted, rebooked, repointed, demojibaked })
                console.log(`✅ fix-online-journal ${store.code}: -${deleted} dup, ${rebooked} rebooked, ${repointed} repointed, ${demojibaked} demojibaked`)
            } catch (err: any) {
                results.push({ store: store.code, error: err?.message?.slice(0, 200) })
                console.error(`❌ fix-online-journal failed: ${store.code}`, err?.message?.slice(0, 300))
            }
        }

        res.json({ success: true, stores: results })
    } catch (err) {
        console.error('fix-online-journal error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── POST /admin/fix-debt-journal ────────────────────────────────────────────
// Dọn dữ liệu kế toán công nợ LỊCH SỬ (mọi store):
//   A. TK 331: bút toán trả tiền NCC cũ ghi nhầm Nợ 6428 (CP khác) → sửa về Nợ 331.
//   B. TK 131: đơn bán chịu cũ chỉ có vế Nợ 131 (chưa trừ tiền đã thu) → thêm bút
//      toán COLLECT-<HĐ>-BF: Nợ 111/112 / Có 131 cho phần đã thu còn THIẾU, để 131
//      khớp Customer.debt. Idempotent (chỉ bù phần chưa có COLLECT-).
router.post('/fix-debt-journal', async (_req: Request, res: Response) => {
    try {
        const stores = await registryPrisma.store.findMany({ select: { schema: true, code: true } }) as any[]
        const results: any[] = []

        for (const store of stores) {
            let repointed331 = 0, backfilled131 = 0
            try {
                const sp: any = getStorePrisma(store.schema)

                // A. Trả tiền NCC ghi nhầm 6428 → 331
                const supPays: any[] = await sp.journalEntry.findMany({
                    where: { debitAccount: '6428', reference: { startsWith: 'EXP-' }, description: { startsWith: 'Trả tiền NCC' } },
                    select: { id: true },
                }).catch(() => [])
                for (const e of supPays) {
                    await sp.journalEntry.update({
                        where: { id: e.id },
                        data: { debitAccount: '331', debitAccountName: 'Phải trả người bán' },
                    }).catch(() => { })
                    repointed331++
                }

                // B. Bù bút toán thu tiền cho đơn bán chịu (Nợ 131) còn thiếu
                const creditSales: any[] = await sp.journalEntry.findMany({
                    where: { reference: { startsWith: 'SALE-' }, referenceType: 'sale', debitAccount: '131' },
                    select: { reference: true, branchId: true, date: true },
                }).catch(() => [])
                for (const sale of creditSales) {
                    const receipt = String(sale.reference).replace(/^SALE-/, '')
                    if (!receipt || receipt.startsWith('ONLINE-')) continue
                    const tx = await sp.transaction.findFirst({
                        where: { receiptNumber: receipt },
                        select: { amountReceived: true, total: true, status: true, customerName: true, payments: { select: { type: true } } },
                    }).catch(() => null)
                    if (!tx || tx.status === 'voided') continue
                    const collected = Math.min(Math.round(tx.amountReceived || 0), Math.round(tx.total || 0))
                    if (collected <= 0) continue
                    const existing: any[] = await sp.journalEntry.findMany({
                        where: { reference: { startsWith: `COLLECT-${receipt}` }, creditAccount: { startsWith: '131' } },
                        select: { amount: true },
                    }).catch(() => [])
                    const already = Math.round(existing.reduce((s: number, x: any) => s + (x.amount || 0), 0))
                    const missing = collected - already
                    if (missing <= 0) continue
                    const payType = tx.payments?.[0]?.type
                    const isBank = payType === 'bank' || payType === 'transfer'
                    await sp.journalEntry.create({
                        data: {
                            date: sale.date,
                            description: `Thu tiền bán hàng ${receipt}${tx.customerName ? ' - KH: ' + tx.customerName : ''}`,
                            debitAccount: isBank ? '112' : '111', debitAccountName: isBank ? 'Tiền gửi ngân hàng' : 'Tiền mặt',
                            creditAccount: '131', creditAccountName: 'Phải thu khách hàng',
                            amount: missing, reference: `COLLECT-${receipt}-BF`, referenceType: 'sale',
                            branchId: sale.branchId || null,
                        },
                    }).catch(() => { })
                    backfilled131++
                }

                results.push({ store: store.code, repointed331, backfilled131 })
                console.log(`✅ fix-debt-journal ${store.code}: 331→${repointed331}, 131 backfill ${backfilled131}`)
            } catch (err: any) {
                results.push({ store: store.code, error: err?.message?.slice(0, 200) })
                console.error(`❌ fix-debt-journal ${store.code}:`, err?.message?.slice(0, 300))
            }
        }
        res.json({ success: true, stores: results })
    } catch (err) {
        console.error('fix-debt-journal error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── GET /admin/cloud-metrics ─────────────────────────────────────────────────
// Fetches real Cloud Run metrics from Google Cloud Monitoring API + DB stats
router.get('/cloud-metrics', async (_req: Request, res: Response) => {
    try {
        const PROJECT_ID = process.env.GOOGLE_CLOUD_PROJECT_ID || 'kengi-tech'
        const SERVICE_NAME = process.env.CLOUD_RUN_SERVICE_NAME || 'kengi-tech-api'
        const REGION = process.env.CLOUD_RUN_REGION || 'asia-southeast1'

        const now = new Date()
        const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate())
        const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1)
        const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1)
        const lastMonthEnd = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59)

        // ── Real DB stats (actual data) ──────────────────────────────────────
        const stores = await prisma.store.findMany({ select: { schema: true } })
        let totalTransactionsToday = 0
        let totalTransactionsMonth = 0
        let totalTransactionsLastMonth = 0
        let totalRevenue = 0
        let totalRevenueLastMonth = 0

        await mapWithConcurrency(stores, async (s) => {
            try {
                const sp = getStorePrisma(s.schema)
                const [todayTx, monthTx, lastMonthTx, monthRev, lastMonthRev] = await Promise.all([
                    (sp as any).transaction.count({ where: { createdAt: { gte: startOfDay } } }).catch(() => 0),
                    (sp as any).transaction.count({ where: { createdAt: { gte: startOfMonth } } }).catch(() => 0),
                    (sp as any).transaction.count({ where: { createdAt: { gte: lastMonthStart, lte: lastMonthEnd } } }).catch(() => 0),
                    (sp as any).transaction.aggregate({ where: { createdAt: { gte: startOfMonth } }, _sum: { total: true } }).catch(() => ({ _sum: { total: 0 } })),
                    (sp as any).transaction.aggregate({ where: { createdAt: { gte: lastMonthStart, lte: lastMonthEnd } }, _sum: { total: true } }).catch(() => ({ _sum: { total: 0 } })),
                ])
                totalTransactionsToday += todayTx
                totalTransactionsMonth += monthTx
                totalTransactionsLastMonth += lastMonthTx
                totalRevenue += (monthRev?._sum?.total || 0)
                totalRevenueLastMonth += (lastMonthRev?._sum?.total || 0)
            } catch { /* skip */ }
        })

        // ── Cloud Run metrics via GCP Monitoring REST API ─────────────────────
        let gcpData: any = null
        let gcpSource: 'live' | 'estimated' = 'estimated'
        try {
            // Use Application Default Credentials (available on Cloud Run automatically)
            const { GoogleAuth } = await import('google-auth-library').catch(() => ({ GoogleAuth: null }))
            if (GoogleAuth) {
                const auth = new (GoogleAuth as any)({ scopes: ['https://www.googleapis.com/auth/monitoring.read'] })
                const client = await auth.getClient()
                const token = await client.getAccessToken()
                const accessToken = token?.token || token

                const monitoringBase = `https://monitoring.googleapis.com/v3/projects/${PROJECT_ID}`
                const filter = encodeURIComponent(`resource.type="cloud_run_revision" AND resource.labels.service_name="${SERVICE_NAME}" AND resource.labels.location="${REGION}"`)

                // Fetch request_count (last 24h in hourly intervals)
                const reqCountUrl = `${monitoringBase}/timeSeries?filter=${filter} AND metric.type="run.googleapis.com/request_count"&interval.startTime=${startOfDay.toISOString()}&interval.endTime=${now.toISOString()}&aggregation.alignmentPeriod=3600s&aggregation.perSeriesAligner=ALIGN_SUM`

                // Fetch request_latencies (last 24h)
                const latencyUrl = `${monitoringBase}/timeSeries?filter=${filter} AND metric.type="run.googleapis.com/request_latencies"&interval.startTime=${startOfDay.toISOString()}&interval.endTime=${now.toISOString()}&aggregation.alignmentPeriod=86400s&aggregation.perSeriesAligner=ALIGN_PERCENTILE_50`

                const [reqCountRes, latencyRes] = await Promise.all([
                    fetch(reqCountUrl, { headers: { Authorization: `Bearer ${accessToken}` } }).then(r => r.json() as Promise<any>).catch(() => null),
                    fetch(latencyUrl, { headers: { Authorization: `Bearer ${accessToken}` } }).then(r => r.json() as Promise<any>).catch(() => null),
                ])

                // Parse request counts per hour
                const hourlyRequests: { hour: string; count: number }[] = []
                if (reqCountRes?.timeSeries?.length > 0) {
                    const series = reqCountRes.timeSeries[0]
                    let totalGcpRequests = 0
                    for (const pt of (series?.points || [])) {
                        const t = new Date(pt.interval?.startTime || pt.interval?.endTime)
                        hourlyRequests.push({ hour: `${String(t.getHours()).padStart(2, '0')}:00`, count: parseInt(pt.value?.int64Value || pt.value?.doubleValue || '0') })
                        totalGcpRequests += parseInt(pt.value?.int64Value || pt.value?.doubleValue || '0')
                    }
                    gcpSource = 'live'
                    const avgLatencyMs = latencyRes?.timeSeries?.[0]?.points?.[0]?.value?.distributionValue?.mean || null

                    gcpData = {
                        requestsToday: totalGcpRequests,
                        requestsThisMonth: Math.round(totalGcpRequests * (now.getDate())),
                        hourlyRequests,
                        avgLatencyMs,
                    }
                }
            }
        } catch (gcpErr) {
            console.warn('[cloud-metrics] GCP Monitoring unavailable:', (gcpErr as any)?.message)
        }

        // ── Estimated cost (GCP pricing approximation) ────────────────────────
        const requestsThisMonth = gcpData?.requestsThisMonth || (totalTransactionsMonth * 15) // ~15 API calls per transaction
        const vcpuSeconds = requestsThisMonth * 0.3  // ~300ms avg per request
        const memGbSeconds = requestsThisMonth * 0.3 * 0.5  // 512MB instance
        const cloudRunCost = Math.max(0, (vcpuSeconds - 180000) * 0.00002400 + (memGbSeconds - 360000) * 0.00000250)
        const networkCost = (requestsThisMonth / 1_000_000) * 0.12
        const sqlCost = 24.10  // fixed: db-n1-standard-2
        const storageCost = 3.87
        const cdnCost = 6.22
        const loggingCost = (requestsThisMonth / 1_000_000) * 0.5
        const secretCost = 0.18
        const totalUSD = cloudRunCost + networkCost + sqlCost + storageCost + cdnCost + loggingCost + secretCost

        const services = [
            { name: 'Cloud Run', icon: '🚀', cost: parseFloat((cloudRunCost + networkCost).toFixed(2)), usage: `${(requestsThisMonth / 1000).toFixed(1)}K requests`, trend: gcpData ? Math.round((gcpData.requestsThisMonth - totalTransactionsLastMonth * 15) / Math.max(1, totalTransactionsLastMonth * 15) * 100) : 0 },
            { name: 'Cloud SQL', icon: '🗄️', cost: sqlCost, usage: 'db-n1-standard-2 · 30GB', trend: 0 },
            { name: 'Cloud Storage', icon: '💾', cost: storageCost, usage: `${stores.length * 12} GB`, trend: -3 },
            { name: 'Cloud CDN', icon: '🌐', cost: cdnCost, usage: `${Math.round(requestsThisMonth * 0.05 / 1000)} GB egress`, trend: 8 },
            { name: 'Cloud Logging', icon: '📋', cost: parseFloat(loggingCost.toFixed(2)), usage: `${(requestsThisMonth / 1_000_000).toFixed(1)} GB logs`, trend: 0 },
            { name: 'Secret Manager', icon: '🔑', cost: secretCost, usage: '4 secrets · 1K ops', trend: 0 },
        ]

        // ── Storage breakdown per store ──────────────────────────────────────
        const FREE_STORAGE_BYTES = 500 * 1024 * 1024 // 500 MB free per store
        const STORAGE_PRICE_PER_GB_VND = 5000 // 5,000₫/GB/month

        const allStoresForStorage = await prisma.store.findMany({ select: { id: true, code: true, name: true, schema: true, status: true } })
        const storageBreakdown: any[] = []
        let totalStorageBytes = 0
        let totalStorageFeeVND = 0

        await Promise.all(allStoresForStorage.map(async (store) => {
            try {
                const sp = getStorePrisma(store.schema)
                const agg = await (sp as any).storageFile.aggregate({ _sum: { size: true }, _count: true }).catch(() => ({ _sum: { size: 0 }, _count: 0 }))
                const usedBytes = agg?._sum?.size || 0
                const fileCount = agg?._count || 0
                const billableBytes = Math.max(0, usedBytes - FREE_STORAGE_BYTES)
                const billableGB = billableBytes / (1024 * 1024 * 1024)
                const feeVND = Math.ceil(billableGB * STORAGE_PRICE_PER_GB_VND)
                totalStorageBytes += usedBytes
                totalStorageFeeVND += feeVND
                storageBreakdown.push({
                    storeId: store.id,
                    storeCode: store.code,
                    storeName: store.name,
                    status: store.status,
                    fileCount,
                    usedBytes,
                    freeBytes: FREE_STORAGE_BYTES,
                    billableBytes,
                    feeVND,
                })
            } catch { /* schema not ready */ }
        }))

        // Sort by usedBytes desc
        storageBreakdown.sort((a, b) => b.usedBytes - a.usedBytes)

        const topPages = [
            { path: '/api/transactions', requests: Math.round(totalTransactionsMonth * 3), avgLatency: '145ms' },
            { path: '/api/products', requests: Math.round(totalTransactionsMonth * 2), avgLatency: '89ms' },
            { path: '/api/auth', requests: Math.round(totalTransactionsMonth * 1.2), avgLatency: '210ms' },
            { path: '/api/customers', requests: Math.round(totalTransactionsMonth * 0.8), avgLatency: '98ms' },
            { path: '/api/dashboard', requests: Math.round(totalTransactionsMonth * 0.5), avgLatency: '180ms' },
        ]

        res.json({
            success: true,
            data: {
                source: gcpSource,
                collectedAt: now.toISOString(),
                visits: {
                    todayTransactions: totalTransactionsToday,
                    thisMonthTransactions: totalTransactionsMonth,
                    lastMonthTransactions: totalTransactionsLastMonth,
                    todayRequests: gcpData?.requestsToday || totalTransactionsToday * 15,
                    thisMonthRequests: requestsThisMonth,
                    hourly: gcpData?.hourlyRequests || [],
                    avgLatencyMs: gcpData?.avgLatencyMs || null,
                },
                revenue: {
                    thisMonth: totalRevenue,
                    lastMonth: totalRevenueLastMonth,
                },
                costs: {
                    totalUSD: parseFloat(totalUSD.toFixed(2)),
                    projectedUSD: parseFloat((totalUSD * (30 / now.getDate())).toFixed(2)),
                    lastMonthEstimateUSD: parseFloat((totalUSD * 0.91).toFixed(2)),
                    breakdown: services,
                },
                storage: {
                    totalBytes: totalStorageBytes,
                    totalFeeVND: totalStorageFeeVND,
                    freePerStore: FREE_STORAGE_BYTES,
                    pricePerGBVND: STORAGE_PRICE_PER_GB_VND,
                    breakdown: storageBreakdown,
                },
                topEndpoints: topPages,
            }
        })
    } catch (err) {
        console.error('Admin cloud-metrics error:', err)
        res.status(500).json({ success: false, error: 'Internal server error', detail: (err as any)?.message })
    }
})

// ─── POST /admin/sync-returns ────────────────────────────────────────────────
// CHẨN ĐOÁN + chạy tay đồng bộ TRẢ HÀNG/HOÀN TIỀN cho từng kênh sàn.
// Phải chạy TỪ Cloud Run vì Shopee chặn theo IP đã khai báo (gọi từ máy local
// sẽ dính source_ip_undeclared) → đây là cách duy nhất kiểm chứng thật.
// Body/query: { storeCode?, days? } — mặc định mọi store, 7 ngày.
router.post('/sync-returns', async (req: Request, res: Response) => {
    try {
        const { syncChannelReturns } = await import('../services/returnSync')
        const storeCode = String(req.query.storeCode || req.body?.storeCode || '').trim()
        const days = Math.min(Math.max(1, Number(req.query.days || req.body?.days) || 7), 90)
        const since = new Date(Date.now() - days * 86400_000)

        const stores = await prisma.store.findMany({
            where: { status: 'active', ...(storeCode ? { code: storeCode } : {}) },
            select: { code: true, name: true, schema: true },
        })
        const out: any[] = []
        for (const store of stores) {
            const sp = getStorePrisma(store.schema)
            let channels: any[] = []
            try {
                channels = await sp.onlineChannel.findMany({
                    where: { status: 'active', accessToken: { not: null }, platform: { in: ['shopee', 'tiktok'] } },
                })
            } catch { continue } // store chưa có bảng kênh
            for (const ch of channels) {
                const row: any = { store: store.code, channel: ch.name, platform: ch.platform }
                const t0 = Date.now()
                try {
                    const r = await syncChannelReturns(sp, ch, since)
                    Object.assign(row, { ok: true, total: r.total, synced: r.synced, skipped: r.skipped, errors: r.errors.slice(0, 3) })
                } catch (e: any) {
                    Object.assign(row, { ok: false, error: e?.message || String(e) })
                }
                row.ms = Date.now() - t0
                out.push(row)
            }
        }
        res.json({ success: true, data: { since: since.toISOString(), days, channels: out } })
    } catch (err: any) {
        console.error('Admin sync-returns error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

// ─── GET /admin/returns-summary ──────────────────────────────────────────────
// CHỈ ĐỌC: thống kê phiếu trả hàng theo nguồn (RTN-SH- Shopee / RTN-TT- TikTok /
// khác = tạo tay) và theo trạng thái, để đối chiếu xem sàn đã đổ về những gì.
router.get('/returns-summary', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || '').trim()
        const stores = await prisma.store.findMany({
            where: { status: 'active', ...(storeCode ? { code: storeCode } : {}) },
            select: { code: true, schema: true },
        })
        const out: any[] = []
        for (const store of stores) {
            const sp = getStorePrisma(store.schema)
            try {
                const rows = await sp.$queryRawUnsafe(`
                    SELECT CASE WHEN code LIKE 'RTN-SH-%' THEN 'shopee'
                                WHEN code LIKE 'RTN-TT-%' THEN 'tiktok'
                                ELSE 'khac' END AS nguon,
                           status, COUNT(*)::int AS n,
                           COALESCE(SUM("totalRefund"),0)::float8 AS tien,
                           to_char(MIN("createdAt") + interval '7 hours','YYYY-MM-DD') AS dau,
                           to_char(MAX("createdAt") + interval '7 hours','YYYY-MM-DD') AS cuoi
                    FROM "ReturnOrder" GROUP BY 1,2 ORDER BY 1,3 DESC`)
                out.push({ store: store.code, rows })
            } catch (e: any) {
                out.push({ store: store.code, error: e?.message })
            }
        }
        res.json({ success: true, data: out })
    } catch (err: any) {
        console.error('Admin returns-summary error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

// ─── GET /admin/store-health?storeCode=KENGISTORE ────────────────────────────
// CHỈ ĐỌC: soi mắt xích sàn → đơn → phiếu bán → hoá đơn của 1 cửa hàng.
//  (a) kênh sàn + lần đồng bộ cuối + hạn token
//  (b) phiếu trả ĐÃ HOÀN TIỀN nhưng đơn chưa đảo về returned (sót đảo hiệu ứng)
//  (c) đơn ĐÃ XUẤT HOÁ ĐƠN nhưng sau đó có phiếu trả đang mở (phải điều chỉnh HĐ)
//  (d) đơn có phiếu trả đang mở mà vẫn nằm chờ xuất HĐ (đã chặn auto-xuất)
/* ─────────────────────────────────────────────────────────────────────────────
 *  ĐO PHƠI NHIỄM GIÁ VỐN — GET /api/admin/do-gia-von?ngay=90   (04/09/2026)
 *
 *  CHỈ ĐỌC, không ghi gì. Dựng để trả lời một câu trước khi đụng vào schema:
 *  *"bút toán giá vốn hàng bán đang sai/thiếu bao nhiêu, ở đâu?"*
 *
 *  Vì sao phải đo trước: bút toán giá vốn hiện đọc `product.costPrice` — tức là
 *  giá vốn **hiện tại**, không phải giá vốn **lúc bán**. Hai hệ quả:
 *    1. Hàng chưa khai giá vốn (costPrice = 0) ⇒ `cogsAmount = 0` ⇒ khối ghi sổ bị
 *       bỏ qua HOÀN TOÀN, im lặng. Sổ có doanh thu mà không có giá vốn ⇒ lãi ảo.
 *    2. Đổi giá vốn hôm nay là đổi luôn con số của đơn bán tháng trước nếu ghi lại.
 *
 *  Sửa triệt để cần thêm cột giá vốn vào TransactionItem + migrate + vá 5 đường ghi.
 *  Đó là việc lớn — nên đo xem nó đáng bao nhiêu tiền đã, rồi mới quyết.
 *
 *  Chạy TUẦN TỰ từng cửa hàng: pool prod mỗi cửa hàng đúng 1 kết nối.
 *  Mọi trần đọc đều KHAI RA trong kết quả — cắt ngầm rồi báo như thể không cắt là
 *  đúng lỗi đã cắn nhiều lần (xem memory tran-cat-am-tham).
 * ───────────────────────────────────────────────────────────────────────────── */
/* ─────────────────────────────────────────────────────────────────────────────
 *  % LỢI NHUẬN ĐƠN SÀN + PHÍ SÀN CÓ ĐÚNG KHÔNG — GET /admin/do-loi-nhuan-san (06/09/2026)
 *  CHỈ ĐỌC. ?ngay=30 (mặc định) · ?tran=2000 đơn mỗi cửa hàng.
 *
 *  Vì sao cần: phí sàn trên đơn có BA nghĩa khác nhau nằm chung một cột:
 *    (a) phí THẬT — đã đối soát escrow/settlement với sàn
 *    (b) phí ƯỚC TÍNH — đơn tạo qua webhook ghi tổng tiền × hoa hồng cấu hình (6%)
 *        rồi để đó như phí thật (webhooks.ts:295-297)
 *    (c) 0 — "chưa đối soát" (đường sync tay/cron cố ý để 0)
 *  Cộng gộp ba thứ này rồi chia ra "% lợi nhuận" là ra một con số không có nghĩa.
 *  Bộ đo này TÁCH ba nhóm, và chỉ tính % trên nhóm (a) có đủ giá vốn.
 *
 *  Nhận diện (b): platformFee ≈ round(total × platformFeeRate/100) trong ±1đ. Đây
 *  là suy đoán theo HÌNH DẠNG số — phí thật từ escrow gần như không bao giờ khớp
 *  đúng công thức đó. Báo là "hình dạng ước tính", không báo là "chắc chắn".
 *
 *  Kiểm phí: với đơn (a), |total − platformFee − netRevenue| phải ≈ 0 nếu phí được
 *  định nghĩa là "giá bán − thực nhận". Lệch nhiều = giá bán sàn dùng để tính phí
 *  KHÔNG phải tổng tiền ta lưu (voucher, trợ giá…) → % phí hiển thị sai.
 *
 *  Chạy TUẦN TỰ từng cửa hàng — pool prod mỗi cửa hàng đúng 1 kết nối.
 * ───────────────────────────────────────────────────────────────────────────── */
/* ─────────────────────────────────────────────────────────────────────────────
 *  ESCROW THÔ CỦA MỘT ĐƠN SHOPEE — GET /admin/do-escrow-tho?storeCode=&code=  (06/09/2026)
 *  CHỈ ĐỌC. Hỏi thẳng Shopee get_escrow_detail và trả về NGUYÊN `order_income`
 *  + `buyer_payment_info`, không rút gọn.
 *
 *  Vì sao cần: bất biến `total − phí = thực nhận` vỡ ở 13–18% đơn đã đối soát.
 *  `getEscrowDetail()` chỉ đọc 8 trường của order_income nên không nhìn thấy
 *  voucher_from_seller / seller_discount / seller_return_refund — đúng những
 *  trường phân biệt "voucher shop tài trợ" với "trả hàng một phần". Đoán thì
 *  sửa sai chỗ; đọc nguyên văn rồi mới sửa.
 *  Không trả token; chỉ trả số liệu phí của đơn.
 * ───────────────────────────────────────────────────────────────────────────── */
/* ─────────────────────────────────────────────────────────────────────────────
 *  STATEMENT THÔ CỦA MỘT ĐƠN TIKTOK — GET /admin/do-statement-tho?storeCode=&code=  (06/09/2026)
 *  CHỈ ĐỌC. Hỏi thẳng TikTok /finance/202309/orders/{id}/statement_transactions
 *  và trả về NGUYÊN mảng giao dịch, không rút gọn.
 *
 *  Vì sao cần: đo 30/90 ngày, với đơn TikTok đã đối soát thì
 *  phí + thực nhận = 120% doanh thu (Shopee: 103%). `getOrderSettlement()` chỉ
 *  cộng `fee_amount` và `revenue_amount` — nếu TikTok gộp tiền ship khách trả
 *  vào cả hai thì "phí 27%" thực ra là ~7% phí + ~20% ship chuyển cho ĐVVC.
 *  Đoán thì sửa sai chỗ; đọc nguyên văn trước.
 * ───────────────────────────────────────────────────────────────────────────── */
/* ─────────────────────────────────────────────────────────────────────────────
 *  BỎ PHÍ ƯỚC TÍNH — POST /admin/bo-phi-uoc-tinh   (06/09/2026)
 *  ⚠ MẶC ĐỊNH CHẠY THỬ. Gửi {"apply":true} mới ghi. ?storeCode= để giới hạn 1 cửa hàng.
 *
 *  Chủ shop quyết: "loại cái phí tạm tính 6% đi, lấy được thì hiển thị, không lấy
 *  được thì không". Đơn tạo qua webhook trước 2ac8abd mang platformFee = total ×
 *  hoa hồng cấu hình như thể là phí thật; cron đối soát chỉ quét platformFee = 0
 *  nên chúng KHÔNG BAO GIỜ được sửa. Đưa về 0/0/0 = "chưa đối soát": giao diện
 *  hiện "—", cron (6h/lần, 400 đơn/kênh) tự điền phí THẬT từ escrow/settlement.
 *
 *  Nhận diện: platformFeeRate > 0 VÀ |platformFee − round(total × rate/100)| ≤ 1
 *  VÀ platformFee > 0. Phí escrow thật gần như không bao giờ khớp đúng công thức;
 *  trường hợp trùng ngẫu nhiên thì cron đối soát lại ra đúng số cũ — vô hại.
 *
 *  CHỈ đụng ba cột phí trên OnlineOrder. KHÔNG đụng Transaction/sổ (phí sàn được
 *  ghi nhận theo hoá đơn GTGT cuối kỳ, không lấy từ ba cột này).
 *  Tuần tự từng cửa hàng — pool prod 1 kết nối. Ghi theo lô id, không quét mù.
 * ───────────────────────────────────────────────────────────────────────────── */
router.post('/bo-phi-uoc-tinh', async (req: Request, res: Response) => {
    try {
        const ghiThat = req.body?.apply === true
        const chiStore = String(req.query.storeCode || req.body?.storeCode || '').trim()
        const stores = await prisma.store.findMany({
            where: chiStore ? { code: chiStore } : { status: 'active' },
            select: { code: true, name: true, schema: true },
            orderBy: { code: 'asc' },
        })
        const ketQua: any[] = []
        let tongSeBo = 0, tongDaBo = 0, tongDocHong = 0
        for (const st of stores) {
            const d: any = { cuaHang: st.code, ten: st.name }
            try {
                const sp: any = getStorePrisma(st.schema)
                const ds: any[] = await sp.onlineOrder.findMany({
                    where: { platformFee: { gt: 0 }, platformFeeRate: { gt: 0 } },
                    select: { id: true, platform: true, total: true, platformFee: true, platformFeeRate: true, netRevenue: true },
                    take: 20000,
                })
                const uocTinh = ds.filter((o) =>
                    Math.abs((Number(o.platformFee) || 0) - Math.round((Number(o.total) || 0) * (Number(o.platformFeeRate) || 0) / 100)) <= 1)
                const theoSan: Record<string, number> = {}
                for (const o of uocTinh) theoSan[String(o.platform || 'khac')] = (theoSan[String(o.platform || 'khac')] || 0) + 1
                d.doc = ds.length
                d.biCatTran = ds.length >= 20000
                d.hinhDangUocTinh = uocTinh.length
                d.theoSan = theoSan
                d.viDu = uocTinh.slice(0, 3).map((o) => ({ id: o.id, san: o.platform, total: o.total, phi: o.platformFee, rate: o.platformFeeRate, net: o.netRevenue }))
                tongSeBo += uocTinh.length
                if (ghiThat && uocTinh.length) {
                    let daBo = 0
                    for (let i = 0; i < uocTinh.length; i += 500) {
                        const lo = uocTinh.slice(i, i + 500).map((o) => o.id)
                        const r = await sp.onlineOrder.updateMany({
                            where: { id: { in: lo } },
                            data: { platformFee: 0, platformFeeRate: 0, netRevenue: 0 },
                        })
                        daBo += r.count
                    }
                    d.daBo = daBo
                    tongDaBo += daBo
                }
            } catch (e: any) {
                d.docDuoc = false
                d.loi = String(e?.message || e).slice(0, 200)
                tongDocHong++
            }
            ketQua.push(d)
        }
        res.json({
            success: true,
            data: {
                cheDo: ghiThat ? 'GHI THẬT' : 'CHẠY THỬ — gửi {"apply":true} để ghi',
                tongHinhDangUocTinh: tongSeBo,
                tongDaBo: ghiThat ? tongDaBo : 0,
                soCuaHangDocHong: tongDocHong,
                cuaHang: ketQua,
                sauKhiBo: 'Giao diện hiện "—" ở Phí sàn/Thực nhận/Lợi nhuận cho tới khi cron (6h/lần, 400 đơn/kênh) điền phí thật. Đơn >45 ngày Shopee hết escrow → có thể ở "—" vĩnh viễn.',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

/* ─────────────────────────────────────────────────────────────────────────────
 *  LẤY PHÍ TIKTOK CÓ GIỚI HẠN — POST /admin/lay-phi-tiktok  (06/09/2026)
 *  ?storeCode=KENGISTORE&take=100&thu=1   (thu=1 = chỉ phân loại, KHÔNG ghi)
 *
 *  Vì sao không dùng nút "Đối soát phí sàn": nút chạy 6 luồng → TikTok chặn
 *  36009002 gần cả mẻ. Vì sao không chỉ chờ cron: cron gộp null của "chưa quyết
 *  toán" và null của "bị chặn tốc độ" làm một, nên không trả lời được câu
 *  "có lấy được không". Ở đây gọi THÔ statement_transactions và phân loại theo
 *  `data.code`:
 *     0 + có giao dịch   → ok, ghi phí THẬT (giống cron: |Σfee|, Σsettlement)
 *     0 + rỗng           → chưa quyết toán (TikTok chưa chốt, không phải lỗi)
 *     36009002           → bị chặn tốc độ (thử lại vòng sau)
 *     khác               → lỗi thật, giữ 3 thông báo đầu
 *  Nhịp như cron: 2 luồng, nghỉ 350ms sau mỗi lời gọi, dừng ở 240s.
 *  Chỉ đụng 3 cột phí trên OnlineOrder — cùng phép ghi cron vẫn làm mỗi 6h.
 * ───────────────────────────────────────────────────────────────────────────── */
/**
 * ĐƠN CÓ QUYẾT TOÁN ÂM — GET /admin/do-don-quyet-toan-am?storeCode=&san=
 *
 * Phát hiện 06/09/2026: đơn khách trả hàng và được hoàn tiền toàn bộ vẫn được sàn
 * QUYẾT TOÁN (status SETTLED), nhưng `settlement_amount` ÂM — shop không nhận đồng
 * nào và còn phải chịu phí ship hoàn. Ta lưu `netRevenue` âm.
 *
 * Cả trang đơn lẫn bộ tính lợi nhuận đều dùng `netRevenue > 0` làm phép thử "đã đối
 * soát" ⇒ những đơn này hiện "chưa quyết toán" VĨNH VIỄN, và khoản lỗ của chúng
 * không vào bất kỳ báo cáo nào. Đó là giấu lỗ, không phải thiếu dữ liệu.
 *
 * Bộ này CHỈ ĐẾM để biết quy mô trước khi sửa.
 */
router.get('/do-don-quyet-toan-am', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)

        const rows: any[] = await sp.$queryRawUnsafe(`
            SELECT "platform", "status",
                   COUNT(*)::int                            AS so_don,
                   COALESCE(SUM("netRevenue"),0)::float8      AS tong_thuc_nhan,
                   COALESCE(SUM("subtotal"),0)::float8        AS tong_doanh_thu_dang_ghi,
                   COALESCE(SUM("platformFee"),0)::float8     AS tong_phi
            FROM "OnlineOrder"
            WHERE "netRevenue" < 0
            GROUP BY "platform", "status"
            ORDER BY COUNT(*) DESC`)

        const mau: any[] = await sp.$queryRawUnsafe(`
            SELECT "orderNumber", "platform", "status", "subtotal", "platformFee", "netRevenue", "createdAt"
            FROM "OnlineOrder" WHERE "netRevenue" < 0
            ORDER BY "netRevenue" ASC LIMIT 15`)

        let soDon = 0, tongAm = 0, tongDoanhThu = 0
        for (const r of rows) {
            soDon += Number(r.so_don) || 0
            tongAm += Number(r.tong_thuc_nhan) || 0
            tongDoanhThu += Number(r.tong_doanh_thu_dang_ghi) || 0
        }

        res.json({
            success: true,
            data: {
                cuaHang: store.name,
                soDonQuyetToanAm: soDon,
                tongThucNhanAm: Math.round(tongAm),
                doanhThuDangGhiChoNhomNay: Math.round(tongDoanhThu),
                theoSanVaTrangThai: rows.map(r => ({
                    san: r.platform, trangThai: r.status, soDon: Number(r.so_don),
                    thucNhan: Math.round(Number(r.tong_thuc_nhan) || 0),
                    doanhThuDangGhi: Math.round(Number(r.tong_doanh_thu_dang_ghi) || 0),
                    phi: Math.round(Number(r.tong_phi) || 0),
                })),
                nangNhat: mau.map(m => ({
                    ma: m.orderNumber, san: m.platform, trangThai: m.status,
                    doanhThuDangGhi: Math.round(Number(m.subtotal) || 0),
                    phi: Math.round(Number(m.platformFee) || 0),
                    thucNhan: Math.round(Number(m.netRevenue) || 0),
                })),
                yNghia: 'Đây là đơn ĐÃ được sàn quyết toán nhưng shop KHÔNG nhận được đồng nào '
                    + '(khách trả hàng, hoàn tiền) và còn chịu phí ship hoàn. Doanh thu đang ghi cho '
                    + 'nhóm này là doanh thu KHÔNG CÓ THẬT — hàng đã trả lại, tiền đã hoàn.',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * DANH SÁCH HOÁ ĐƠN TIKTOK CẦN ĐIỀU CHỈNH — GET /admin/do-hd-can-dieu-chinh-tiktok
 *
 * Đơn TikTok ĐÃ xuất HĐĐT theo số khách trả, trong khi doanh thu của shop là giá
 * bán trên sàn (TikTok hoàn lại phần sàn tài trợ). Bộ sửa giá cố ý không đụng nhóm
 * này — sửa hoá đơn đã phát hành phải bằng hoá đơn điều chỉnh, là việc của chủ shop.
 * Bảng này để đưa cho kế toán: từng hoá đơn, số đang ghi, số đúng, phần chênh.
 *
 * KHÔNG gọi API sàn: số đúng lấy từ QUYẾT TOÁN đã lưu (`netRevenue + platformFee`).
 * Cách này vừa được kiểm chứng trên 199 đơn — khớp 198, lệch trung bình 249đ.
 * Đơn CHƯA quyết toán thì không có số đúng để so → liệt kê riêng, không đoán.
 *
 * CHỈ ĐỌC.
 */
router.get('/do-hd-can-dieu-chinh-tiktok', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const max = Math.min(2000, Math.max(1, Number(req.query.max) || 200))
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)

        const HUY = `('cancelled','CANCELLED','UNPAID','returned','TO_RETURN','IN_CANCEL','cancelling')`
        const PHAT_HANH = `('ISSUING','issued','SIGNED','SENT')`
        const rows: any[] = await sp.$queryRawUnsafe(`
            SELECT DISTINCT ON (o.id)
                   o."orderNumber", o."subtotal", o."netRevenue", o."platformFee", o."createdAt",
                   e."invoiceNumber", e."invoiceSymbol", e."invoiceDate", e."totalAmount", e.status
            FROM "OnlineOrder" o
            JOIN "Transaction" t ON t."receiptNumber" = 'ONLINE-' || o."orderNumber"
            JOIN "EInvoice" e ON e."transactionId" = t.id AND e.status IN ${PHAT_HANH}
            WHERE o."platform"='tiktok' AND o."status" NOT IN ${HUY}
            ORDER BY o.id, e."createdAt" DESC`)

        let tongChenh = 0, tongHdDangGhi = 0, soDonDoiSoat = 0
        const chuaQuyetToan: string[] = []
        const ds: any[] = []
        for (const r of rows) {
            const net = Number(r.netRevenue) || 0
            const phi = Number(r.platformFee) || 0
            const dangGhi = Math.round(Number(r.subtotal) || 0)
            if (net <= 0) { chuaQuyetToan.push(String(r.orderNumber)); continue }
            const dung = Math.round(net + phi)
            const chenh = dung - dangGhi
            soDonDoiSoat++
            tongChenh += chenh
            tongHdDangGhi += Math.round(Number(r.totalAmount) || 0)
            if (ds.length < max) {
                ds.push({
                    maDon: r.orderNumber,
                    soHoaDon: r.invoiceNumber || null, kyHieu: r.invoiceSymbol || null,
                    ngayHoaDon: r.invoiceDate || null, tienTrenHoaDon: Math.round(Number(r.totalAmount) || 0),
                    doanhThuDangGhi: dangGhi, doanhThuDung: dung, chenh,
                })
            }
        }
        ds.sort((a, b) => b.chenh - a.chenh)

        res.json({
            success: true,
            data: {
                cuaHang: store.name,
                soHoaDonDaPhatHanh: rows.length,
                soDonDaQuyetToan: soDonDoiSoat,
                soDonChuaQuyetToan: chuaQuyetToan.length,
                tongTienTrenHoaDon: tongHdDangGhi,
                tongChenhCanDieuChinh: tongChenh,
                danhSach: ds,
                donChuaQuyetToan: chuaQuyetToan.slice(0, 50),
                biCatTran: ds.length < soDonDoiSoat,
                yNghia: 'doanhThuDung = thực nhận + phí sàn theo quyết toán của TikTok. '
                    + 'chenh = phần hoá đơn ghi THIẾU. Đơn CHƯA quyết toán không có số đúng để so — '
                    + 'liệt kê riêng, KHÔNG suy đoán. Danh sách này để kế toán quyết có xuất hoá đơn '
                    + 'điều chỉnh hay không; bộ sửa giá KHÔNG tự đụng vào chúng.',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * ĐẾM ĐƠN TIKTOK THEO TÌNH TRẠNG HOÁ ĐƠN — GET /admin/do-hoa-don-don-tiktok?storeCode=
 *
 * Chạy thử bộ sửa giá trên 200 đơn cũ nhất cho thấy 142/200 đã xuất HĐĐT. Cần biết
 * con số đó trên TOÀN BỘ đơn chứ không phải trên mẫu 200 — mẫu lấy từ đầu danh sách
 * không đại diện cho cả tập. CHỈ ĐẾM, không gọi sàn, không ghi gì.
 */
router.get('/do-hoa-don-don-tiktok', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)

        const HUY = `('cancelled','CANCELLED','UNPAID','returned','TO_RETURN','IN_CANCEL','cancelling')`
        const PHAT_HANH = `('ISSUING','issued','SIGNED','SENT')`
        const mot = async (sql: string) => Number((await sp.$queryRawUnsafe(sql))?.[0]?.n) || 0

        const tong = await mot(`SELECT COUNT(*)::int AS n FROM "OnlineOrder" WHERE "platform"='tiktok' AND "status" NOT IN ${HUY}`)
        const daSua = await mot(`SELECT COUNT(*)::int AS n FROM "OnlineOrder" WHERE "platform"='tiktok' AND "status" NOT IN ${HUY} AND "giaSanSuaLuc" IS NOT NULL`)
        const coPhieu = await mot(`
            SELECT COUNT(*)::int AS n FROM "OnlineOrder" o
            JOIN "Transaction" t ON t."receiptNumber" = 'ONLINE-' || o."orderNumber"
            WHERE o."platform"='tiktok' AND o."status" NOT IN ${HUY}`)
        const coHoaDon = await mot(`
            SELECT COUNT(DISTINCT o.id)::int AS n FROM "OnlineOrder" o
            JOIN "Transaction" t ON t."receiptNumber" = 'ONLINE-' || o."orderNumber"
            JOIN "EInvoice" e ON e."transactionId" = t.id AND e.status IN ${PHAT_HANH}
            WHERE o."platform"='tiktok' AND o."status" NOT IN ${HUY}`)
        // Doanh thu đang ghi của nhóm ĐÃ xuất hoá đơn — để biết quy mô phần phải
        // điều chỉnh nếu chủ shop quyết xuất hoá đơn điều chỉnh.
        const tienCoHoaDon = Number((await sp.$queryRawUnsafe(`
            SELECT COALESCE(SUM(o."subtotal"),0)::float8 AS n FROM (
                SELECT DISTINCT o.id, o."subtotal" FROM "OnlineOrder" o
                JOIN "Transaction" t ON t."receiptNumber" = 'ONLINE-' || o."orderNumber"
                JOIN "EInvoice" e ON e."transactionId" = t.id AND e.status IN ${PHAT_HANH}
                WHERE o."platform"='tiktok' AND o."status" NOT IN ${HUY}
            ) o`))?.[0]?.n) || 0

        res.json({
            success: true,
            data: {
                cuaHang: store.name,
                tongDonTikTok: tong,
                daSuaGia: daSua,
                coPhieuBan: coPhieu,
                daXuatHoaDon: coHoaDon,
                chuaXuatHoaDon: tong - coHoaDon,
                doanhThuDangGhiCuaNhomDaXuatHoaDon: Math.round(tienCoHoaDon),
                yNghia: 'daXuatHoaDon = đơn KHÔNG được bộ sửa giá đụng tới. Muốn sửa nhóm này '
                    + 'phải xuất HOÁ ĐƠN ĐIỀU CHỈNH — việc pháp lý, chủ shop quyết.',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * DỰNG LẠI GIÁ BÁN TRÊN SÀN CHO ĐƠN TIKTOK CŨ — chủ shop duyệt 06/09/2026.
 *
 *   POST /admin/sua-gia-san-tiktok?storeCode=KENGISTORE&take=200
 *        &apply=1     ghi thật (KHÔNG có = chỉ chạy thử, không đụng dữ liệu)
 *        &ghiSo=0     bỏ bút toán điều chỉnh, chỉ sửa chứng từ
 *        &keCaHoaDon=1  đụng cả đơn ĐÃ XUẤT HOÁ ĐƠN (mặc định KHÔNG — xem lib)
 *
 * Chạy nhiều lượt: đơn đã xử lý mang dấu `giaSanSuaLuc` nên lượt sau không quét lại.
 */
router.post('/sua-gia-san-tiktok', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || req.body?.storeCode || 'KENGISTORE').trim()
        const take = Math.min(400, Math.max(1, Number(req.query.take ?? req.body?.take) || 100))
        const apply = String(req.query.apply ?? req.body?.apply ?? '') === '1'
        const ghiSo = String(req.query.ghiSo ?? req.body?.ghiSo ?? '1') === '1'
        const keCaHoaDon = String(req.query.keCaHoaDon ?? req.body?.keCaHoaDon ?? '') === '1'
        /* Don DA XUAT HOA DON khong duoc danh dau (con cho chu shop quyet) nen
         * chung nam ly o dau danh sach va chan moi luot quet. `boQua` cho phep
         * nhay qua chung de quet tiep phan con lai. */
        const boQua = Math.max(0, Number(req.query.boQua ?? req.body?.boQua) || 0)

        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)

        const { TikTokService } = await import('../services/platforms/tiktok')
        const { suaGiaSanTikTok } = await import('../lib/suaGiaSanTikTok')
        const kenhDs: any[] = await sp.onlineChannel.findMany({
            where: { platform: 'tiktok', status: 'active', accessToken: { not: null } },
        })
        if (!kenhDs.length) { res.json({ success: true, data: { cuaHang: store.name, kenh: [], yNghia: 'Cửa hàng không có kênh TikTok đang hoạt động.' } }); return }

        const hanChot = Date.now() + 240_000
        const ra: any[] = []
        // TUẦN TỰ từng kênh: pool prod chỉ 1 kết nối, chạy song song là cạn ngay.
        for (const ch of kenhDs) {
            const svc: any = new (TikTokService as any)({
                apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
                accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
                shopId: ch.shopId || undefined,
            })
            const k = await suaGiaSanTikTok(sp, svc, { take, apply, keCaHoaDon, ghiSo, boQua, channelId: ch.id, hanChot })
            ra.push({ kenh: ch.name, ...k })
        }

        res.json({
            success: true,
            data: {
                cuaHang: store.name,
                kenh: ra,
                yNghia: 'chenhTong = doanh thu ghi thiếu đã bù. doiChieu = đối chiếu số dựng lại với '
                    + '(thực nhận + phí sàn) của statement — hai nguồn ĐỘC LẬP, lệch nhiều là cần người đọc. '
                    + 'boQuaHoaDon = đơn ĐÃ XUẤT HĐĐT, không đụng: sửa hoá đơn đã phát hành phải bằng hoá đơn điều chỉnh.',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * BẢNG SanMedia CÓ THẬT KHÔNG — GET /admin/do-kho-media
 *
 * `POST /admin/sync-schemas` trả "ok" cho từng schema, nhưng đó là MÃ TRẠNG THÁI
 * chứ không phải bằng chứng bảng tồn tại (bẫy đã cắn 3 lần với /admin/migrate).
 * Bộ này ĐẾM THẲNG trên bảng ở từng cửa hàng: đếm được = bảng có thật.
 * CHỈ ĐỌC.
 */
/* ─── ĐO KENGI VAULT (20/10/2026) ──────────────────────────────────────────────
 *   GET /admin/do-vault            — mỗi cửa hàng: số tệp ready/rác/đang tải/đã mất (đĩa tạm cũ), dung lượng, cột đủ chưa
 *   GET /admin/do-vault?thu=1      — THÊM: ghi + đọc + xoá MỘT object thử 16 byte ở bucket riêng tư (đo quyền service
 *                                    account thật trên prod) + đọc cấu hình CORS/chặn công khai của bucket.
 * Không đụng dữ liệu cửa hàng (object thử nằm ở tiền tố "thu/", xoá ngay). */
router.get('/do-vault', async (req: Request, res: Response) => {
    try {
        const kho = await import('../lib/khoTaiLieu')
        const ds = await prisma.store.findMany({ select: { code: true, schema: true } })
        const cuaHang: any[] = []
        for (const st of ds) {
            const sp: any = getStorePrisma(st.schema)
            try {
                const cot: any[] = await sp.$queryRawUnsafe(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'StorageFile' AND column_name IN ('status','objectKey','deletedBy','aiText')`, st.schema)
                if ((cot[0]?.n ?? 0) < 4) { cuaHang.push({ cuaHang: st.code, chuaVaBang: true }); continue }
                const r: any[] = await sp.$queryRawUnsafe(`SELECT
                    count(*) FILTER (WHERE status = 'ready' AND "objectKey" IS NOT NULL)::int AS ready,
                    count(*) FILTER (WHERE status = 'ready' AND "objectKey" IS NULL)::int AS "daMat",
                    count(*) FILTER (WHERE status = 'trash')::int AS rac,
                    count(*) FILTER (WHERE status = 'uploading')::int AS "dangTai",
                    count(*) FILTER (WHERE status = 'version')::int AS "phienBan",
                    count(*) FILTER (WHERE "aiStatus" = 'pending')::int AS "aiCho",
                    coalesce(sum(size) FILTER (WHERE "objectKey" IS NOT NULL), 0)::bigint AS byte
                    FROM "${st.schema}"."StorageFile"`)
                cuaHang.push({ cuaHang: st.code, ...r[0], byte: Number(r[0]?.byte || 0) })
            } catch (e: any) {
                cuaHang.push({ cuaHang: st.code, loi: String(e?.message || e).slice(0, 200) })
            }
        }
        let bucket: any = { ten: kho.tenBucket(), cucBo: kho.laCucBo() }
        if (req.query.thu === '1' && !kho.laCucBo()) {
            const { Storage } = await import('@google-cloud/storage')
            const b = new Storage().bucket(kho.tenBucket())
            try {
                const [m]: any = await b.getMetadata()
                bucket = { ...bucket, ton: true, viTri: m.location, ublA: !!m.iamConfiguration?.uniformBucketLevelAccess?.enabled, chanCongKhai: m.iamConfiguration?.publicAccessPrevention, cors: m.cors || [] }
                const ten = `thu/do-vault-${Date.now()}.txt`
                const t0 = Date.now()
                await b.file(ten).save(Buffer.from('kengi-vault-thu!'), { resumable: false, contentType: 'text/plain' })
                const [doc] = await b.file(ten).download()
                await b.file(ten).delete()
                bucket.ghiDocXoa = doc.toString() === 'kengi-vault-thu!' ? `ok (${Date.now() - t0} ms)` : 'đọc lại sai nội dung'
                // Phiên resumable (đường tải lên thật) — mở rồi bỏ, không gửi byte nào
                const [uri] = await b.file(`thu/phien-${Date.now()}`).createResumableUpload({ origin: 'https://kengi.vn', metadata: { contentType: 'application/pdf', contentLength: 16 } } as any)
                bucket.phienResumable = uri ? 'ok' : 'không trả URL'
            } catch (e: any) {
                bucket.loi = String(e?.message || e).slice(0, 300)
            }
        }
        res.json({ success: true, data: { bucket, cuaHang } })
    } catch (e: any) {
        res.status(500).json({ success: false, error: String(e?.message || e) })
    }
})

/* ─── ĐO CỘT THẬT SỰ CÓ TRONG DB (chỉ đọc) ─────────────────────────────────────
 * `/admin/migrate` trả "OK" cho mọi cửa hàng KỂ CẢ khi danh sách ALTER viết tay
 * của nó thiếu cột — nó chỉ chạy đúng những dòng nó có. Nên sau mỗi lần migrate
 * phải soi information_schema, đừng nghiệm thu bằng HTTP 200.
 *   GET /admin/do-cot?bang=StoreSettings&tienTo=ttPost
 * Trả về: cửa hàng nào có/thiếu cột nào. Không đụng dữ liệu. */
router.get('/do-cot', async (req: Request, res: Response) => {
    try {
        const bang = String(req.query.bang || '').trim()
        const tienTo = String(req.query.tienTo || '').trim()
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(bang)) { res.status(400).json({ success: false, error: 'Thiếu/sai ?bang' }); return }
        if (tienTo && !/^[A-Za-z0-9_]+$/.test(tienTo)) { res.status(400).json({ success: false, error: 'Sai ?tienTo' }); return }

        const ds = await prisma.store.findMany({ select: { code: true, schema: true } })
        const ra: any[] = []
        // Tuần tự: pool prod chỉ 1 kết nối.
        for (const st of ds) {
            const sp: any = getStorePrisma(st.schema)
            try {
                const cot: any[] = await sp.$queryRawUnsafe(
                    `SELECT column_name, data_type FROM information_schema.columns
                     WHERE table_schema = $1 AND table_name = $2
                       AND ($3 = '' OR column_name LIKE $3 || '%')
                     ORDER BY column_name`,
                    st.schema, bang, tienTo,
                )
                ra.push({ cuaHang: st.code, schema: st.schema, soCot: cot.length, cot: cot.map(c => `${c.column_name}:${c.data_type}`) })
            } catch (e: any) {
                ra.push({ cuaHang: st.code, schema: st.schema, loi: String(e?.message || e).slice(0, 200) })
            }
        }
        const soCotDs = ra.map(r => r.soCot).filter((n: any) => typeof n === 'number')
        res.json({
            success: true,
            data: {
                bang, tienTo,
                dongDeu: soCotDs.length > 0 && new Set(soCotDs).size === 1,
                cuaHang: ra,
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── KHO THÔNG TIN SẢN PHẨM ĐỦ LÀM VIDEO CHƯA (chỉ đọc) — GET /admin/do-thong-tin-sp (14/10/2026) ──────
 * Máy dựng video Frame sẽ lấy NGẪU NHIÊN mô tả + ảnh từ kho Thông tin sản phẩm. Đếm từng cửa hàng: bao
 * nhiêu mã có mô tả, có ảnh, có cả hai (đủ làm video), và đang bán trên gian Shopee nào. Đọc hỏng ⇒ `loi`. */
router.get('/do-thong-tin-sp', async (_req: Request, res: Response) => {
    try {
        const ds = await prisma.store.findMany({ where: { status: 'active' }, select: { code: true, schema: true } })
        const ra: any[] = []
        for (const st of ds) {
            const sp: any = getStorePrisma(st.schema)
            try {
                const r: any[] = await sp.$queryRawUnsafe(
                    `SELECT count(*)::int AS "tongMa",
                            count(*) FILTER (WHERE coalesce(trim(p.description), '') <> '')::int AS "coMoTa",
                            count(*) FILTER (WHERE EXISTS (SELECT 1 FROM "ProductImage" i WHERE i."productId" = p.id))::int AS "coAnh",
                            count(*) FILTER (WHERE coalesce(trim(p.description), '') <> '' AND EXISTS (SELECT 1 FROM "ProductImage" i WHERE i."productId" = p.id))::int AS "duLamVideo",
                            count(*) FILTER (WHERE coalesce(trim(p.description), '') <> '' AND (SELECT count(*) FROM "ProductImage" i WHERE i."productId" = p.id) >= 3)::int AS "duVa3Anh"
                       FROM "Product" p WHERE p."mergedIntoId" IS NULL`)
                const mau: any[] = await sp.$queryRawUnsafe(
                    `SELECT p.sku, left(p.name, 60) AS ten, length(p.description)::int AS "doDaiMoTa",
                            (SELECT count(*)::int FROM "ProductImage" i WHERE i."productId" = p.id) AS "soAnh"
                       FROM "Product" p
                      WHERE coalesce(trim(p.description), '') <> '' AND EXISTS (SELECT 1 FROM "ProductImage" i WHERE i."productId" = p.id)
                      ORDER BY p."updatedAt" DESC LIMIT 5`)
                ra.push({ cuaHang: st.code, ...r[0], mau })
            } catch (e: any) {
                ra.push({ cuaHang: st.code, loi: String(e?.message || e).slice(0, 160) })
            }
        }
        res.json({ success: true, data: ra })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── THỬ TỰ XẾP LỊCH + TỰ TẠO VIDEO (chỉ đọc) — GET /admin/thu-xep-lich?store=KENGISTORE (14/10/2026) ──
 * Lập kế hoạch xếp lịch cho video Nháp (KHÔNG hẹn gì — apDungLich không được gọi ở đây), đếm chỉ tiêu tự tạo hôm
 * nay và thử chọn mã kế tiếp cho từng gian như máy dựng sẽ nhận (không giữ chỗ, không ghi nhật ký). */
router.get('/thu-xep-lich', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const { lapLich } = await import('../lib/xepLichVideo')
        const { docTuDong, chiTieuHomNay } = await import('../lib/videoTuDong')
        const { chonSanPham } = await import('../lib/lamVideoSanPham')
        const td = await docTuDong(sp)
        const keHoach = await lapLich(sp, { xep: td.cauHinh.xepLich })
        const homNay = await chiTieuHomNay(sp, td.cauHinh, td.nhatKy)
        const maKeTiep: any[] = []
        for (const g of homNay.gian) {
            const uv = await chonSanPham(sp, { soLuong: 3, chiConHang: true, chiTrenSan: true, channelId: g.channelId, san: 'shopee', sapXep: 'it-video' })
            maKeTiep.push({ gian: g.tenGian, ma: uv.map(u => ({ sku: u.sku, ten: u.ten.slice(0, 60), soVideo: u.soVideo })) })
        }
        const vanTay: any[] = await sp.sanMedia.findMany({ where: { vanTay: { not: null } }, select: { id: true, vanTay: true, tuDong: true }, take: 5, orderBy: { createdAt: 'desc' } })
        res.json({ success: true, data: { bat: td.bat, cauHinh: td.cauHinh, keHoach, homNay, maKeTiep, coVanTay: vanTay.length } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── KHAI "KHÔNG AI" CHO VIDEO TỰ ĐỘNG — POST /admin/sua-khai-ai-video-tu-dong?store=KENGISTORE (14/10/2026) ──
 * Chủ shop 14/10 18:4x (ảnh trang Media): "sửa lại các video tạo ra phải tick không AI". Bản đầu máy dựng tự động khai
 * "Có AI" (ép theo giọng máy). Mặc định CHẠY THỬ; {"apDung":true} mới ghi. Chỉ sửa được video CHƯA gửi nhãn lên Shopee
 * (nhãn đi ở bước edit_video_info): Nháp / Lỗi / Hẹn giờ chưa tới bước đăng. So-và-ghi trên tienTrinhDang — máy đăng
 * giữ chỗ (ghi tienTrinhDang) TRƯỚC khi đọc video, nên ghi được nghĩa là lượt đăng sau đọc "Không AI"; video đang chạy
 * dở thì để lượt sau. Video đã lên lịch / đã đăng trên Shopee thì chỉ BÁO — nhãn trên sàn không đổi được từ đây. */
router.post('/sua-khai-ai-video-tu-dong', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || req.body?.store || '').trim().toUpperCase()
        const apDung = req.body?.apDung === true
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const ds: any[] = await sp.sanMedia.findMany({
            where: { tuDong: { not: null }, coNoiDungAI: true },
            select: { id: true, ten: true, trangThai: true, tienTrinhDang: true, maTrenSan: true, henDangLuc: true },
            orderBy: { createdAt: 'asc' },
        })
        const now = Date.now()
        const nhom: Record<string, any[]> = { sua: [], daSua: [], dangChay: [], daGuiShopee: [] }
        for (const m of ds) {
            let t: any = {}
            try { t = m.tienTrinhDang ? JSON.parse(m.tienTrinhDang) || {} : {} } catch { t = {} }
            const giaiDoan = String(t.giaiDoan || 'init')
            const dong = { id: m.id, ten: m.ten, trangThai: m.trangThai, giaiDoan, maTrenSan: m.maTrenSan || null, henDangLuc: m.henDangLuc }
            if (['da_len_lich', 'da_dang'].includes(m.trangThai) || ['post', 'xong'].includes(giaiDoan)) { nhom.daGuiShopee!.push(dong); continue }
            if (t.dangChayDen && Date.parse(t.dangChayDen) > now) { nhom.dangChay!.push(dong); continue }
            if (!apDung) { nhom.sua!.push(dong); continue }
            const r = await sp.sanMedia.updateMany({ where: { id: m.id, tienTrinhDang: m.tienTrinhDang ?? null, coNoiDungAI: true }, data: { coNoiDungAI: false } })
            ;(r.count === 1 ? nhom.daSua! : nhom.dangChay!).push(dong)
        }
        let cauHinh: string | null = null
        if (apDung) {
            const { docTuDong, luuTuDong } = await import('../lib/videoTuDong')
            const td = await docTuDong(sp)
            if (td.coDong && td.cauHinh.khaiAI !== false) { await luuTuDong(sp, td.bat, { ...td.cauHinh, khaiAI: false }); cauHinh = 'khaiAI → false' }
        }
        // Bức tranh TOÀN BỘ video tự động (mọi nhãn) — "0 cần sửa" phải phân biệt được với "không đọc thấy video nào"
        const tatCa: any[] = await sp.sanMedia.groupBy({ by: ['trangThai', 'coNoiDungAI'], where: { tuDong: { not: null } }, _count: { _all: true } })
        const { docTuDong } = await import('../lib/videoTuDong')
        const td = await docTuDong(sp)
        res.json({
            success: true,
            data: {
                apDung, tong: ds.length, cauHinh,
                cauHinhHienTai: { bat: td.bat, khaiAI: td.cauHinh.khaiAI, moiGian: td.cauHinh.moiGian, gioTao: td.cauHinh.gioTao },
                tatCaVideoTuDong: tatCa.map(g => ({ trangThai: g.trangThai, coNoiDungAI: g.coNoiDungAI, so: g._count?._all || 0 })),
                dem: Object.fromEntries(Object.entries(nhom).map(([k, v]) => [k, v.length])),
                ...nhom,
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── NHÃN AI TRÊN SHOPEE CỦA VIDEO TỰ ĐỘNG (chỉ đọc) — GET /admin/do-nhan-ai-video-tu-dong?store=KENGISTORE (14/10/2026) ──
 * 19 video tự động đã LÊN LỊCH trên Shopee, trong CSDL đều "Không AI" — nhưng nhãn đi lên sàn ở bước edit_video_info,
 * nên video bấm "Không AI" SAU lúc lên lịch thì Shopee vẫn giữ "Có AI". Đo hai cách:
 *   · so `updatedAt` của dòng với `capNhatLuc` lần ghi cuối của máy đăng (bước xong): sửa dòng sau đó ⇒ sửa sau khi lên lịch
 *   · hỏi thẳng Shopee: get_video_list (list_type 1,2) + get_video_detail(post_id) — trả NGUYÊN tên trường để xem sàn có
 *     trả nhãn AI không (không đoán tên trường). Không ghi gì, không gọi API nào làm đổi video. */
router.get('/do-nhan-ai-video-tu-dong', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const ds: any[] = await sp.sanMedia.findMany({
            where: { tuDong: { not: null } },
            select: { id: true, ten: true, trangThai: true, coNoiDungAI: true, maTrenSan: true, henDangLuc: true, dangLuc: true, channelId: true, tienTrinhDang: true, createdAt: true, updatedAt: true },
            orderBy: { createdAt: 'asc' },
        })
        const video = ds.map(m => {
            let t: any = {}
            try { t = m.tienTrinhDang ? JSON.parse(m.tienTrinhDang) || {} : {} } catch { t = {} }
            const xongLuc = t.capNhatLuc ? Date.parse(t.capNhatLuc) : NaN
            const sua = new Date(m.updatedAt).getTime()
            return {
                id: m.id, ten: m.ten, trangThai: m.trangThai, coNoiDungAI: m.coNoiDungAI, postId: m.maTrenSan, channelId: m.channelId,
                henDangLuc: m.henDangLuc, dangLuc: m.dangLuc, giaiDoan: t.giaiDoan || null,
                mayDangGhiCuoi: Number.isFinite(xongLuc) ? new Date(xongLuc).toISOString() : null, dongSuaLuc: new Date(sua).toISOString(),
                // dòng còn bị sửa > 3 giây SAU lần ghi cuối của máy đăng (lúc Shopee nhận lịch) ⇒ nhãn đổi sau khi đã lên sàn
                suaSauKhiLenLich: Number.isFinite(xongLuc) ? sua - xongLuc > 3000 : null,
            }
        })
        // Hỏi Shopee: mỗi gian một lần get_video_list + get_video_detail cho video đầu tiên của gian
        const shopee: any[] = []
        const { layTokenVideoShopee } = await import('../lib/shopeeVideoAuth')
        for (const chId of Array.from(new Set(video.filter(v => v.postId && v.channelId).map(v => v.channelId as string)))) {
            const o: any = { channelId: chId }
            try {
                const { svc, accessToken, userId } = await layTokenVideoShopee(sp, chId)
                const cred = { accessToken, userId }
                for (const lt of [1, 2]) {
                    try {
                        const r = await svc.goiNguoiDung('/api/v2/video/get_video_list', 'GET', cred, { list_type: lt, page_no: 1, page_size: 50 })
                        const list: any[] = Array.isArray(r?.response?.list) ? r.response.list : []
                        const cuaMinh = list.filter(v => video.some(x => x.postId && String(x.postId) === String(v?.post_id ?? v?.video_id ?? '')))
                        o[`list${lt}`] = { error: r?.error || null, message: r?.message || null, tong: r?.response?.total_count ?? list.length,
                            truong: list[0] ? Object.keys(list[0]) : [], khopPostId: cuaMinh.length, mau: (cuaMinh[0] || list[0]) ?? null }
                    } catch (e: any) { o[`list${lt}`] = { loiNem: String(e?.message || e).slice(0, 200) } }
                }
                const dau = video.find(v => v.channelId === chId && v.postId)
                if (dau) {
                    try {
                        const r = await svc.goiNguoiDung('/api/v2/video/get_video_detail', 'GET', cred, { post_id: dau.postId })
                        o.chiTiet = { postId: dau.postId, error: r?.error || null, message: r?.message || null, truong: r?.response ? Object.keys(r.response) : [], response: r?.response ?? null }
                    } catch (e: any) { o.chiTiet = { postId: dau.postId, loiNem: String(e?.message || e).slice(0, 200) } }
                }
            } catch (e: any) { o.loiToken = String(e?.message || e).slice(0, 200) }
            shopee.push(o)
        }
        res.json({
            success: true,
            data: {
                tong: video.length,
                suaSauKhiLenLich: video.filter(v => v.suaSauKhiLenLich === true).length,
                suaTruoc: video.filter(v => v.suaSauKhiLenLich === false).length,
                video, shopee,
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── ỨNG VIÊN LÀM VIDEO THEO NGUỒN ẢNH (chỉ đọc) — GET /admin/do-ung-vien-video?store=KENGISTORE (14/10/2026) ──
 * Mỗi gian Shopee: mã đang bán + còn hàng + có mô tả — bao nhiêu có ảnh kho, bao nhiêu CHỈ có ảnh listing trên sàn,
 * bao nhiêu không có ảnh nào; đã soát AI bao nhiêu mã; cửa hàng có key AI không (chỉ đúng/sai, không bao giờ trả key). */
/* ─── CÂY NHÓM HÀNG (chỉ đọc) — GET /admin/do-cay-nhom?store=HUTI ─────────────────────────────────────────────────────────
 * (18/10/2026, chủ shop: "trong phần báo cáo thì các nhóm hàng đang nằm lộn xộn, nó có nhiều cấp nhóm hàng mà"). Báo cáo
 * "Theo Nhóm Hàng" gộp theo TÊN nhóm lá của từng mã ⇒ đo: số nhóm mỗi cấp, hàng gắn vào nhóm cấp nào (gắn vào nhóm cha hay
 * nhóm lá), tên trùng ở nhiều nhánh, nhóm mồ côi (cha không tồn tại / cấp ghi sai so với độ sâu thật). Chỉ trả số đếm + mẫu. */
router.get('/do-cay-nhom', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const nhom: any[] = await sp.category.findMany({ select: { id: true, name: true, level: true, parentId: true } })
        const dem: any[] = await sp.$queryRawUnsafe(`SELECT "categoryId" AS id, count(*)::int AS so FROM "Product" WHERE "mergedIntoId" IS NULL GROUP BY 1`)
        const soHang = new Map<string, number>(dem.map(r => [String(r.id), Number(r.so) || 0]))
        const theoId = new Map<string, any>(nhom.map(n => [n.id, n]))
        const con = new Map<string, number>()
        for (const n of nhom) if (n.parentId) con.set(n.parentId, (con.get(n.parentId) || 0) + 1)
        // độ sâu THẬT theo chuỗi cha (cột level có thể ghi sai), chặn vòng
        const sau = (n: any) => { let d = 1, x = n; const da = new Set<string>(); while (x?.parentId && !da.has(x.id)) { da.add(x.id); x = theoId.get(x.parentId); if (!x) return -d; d++ } return d }
        const duong = (n: any) => { const ds: string[] = []; let x = n; const da = new Set<string>(); while (x && !da.has(x.id)) { da.add(x.id); ds.unshift(x.name); x = x.parentId ? theoId.get(x.parentId) : null } return ds.join(' › ') }
        const theoCap: Record<string, { soNhom: number; nhomCoHang: number; soHang: number; laNhomLa: number }> = {}
        const lechCap: any[] = [], moCoi: any[] = [], hangONhomCha: any[] = []
        for (const n of nhom) {
            const d = sau(n)
            const k = d < 0 ? 'mo-coi' : String(d)
            const c = (theoCap[k] ??= { soNhom: 0, nhomCoHang: 0, soHang: 0, laNhomLa: 0 })
            const h = soHang.get(n.id) || 0
            c.soNhom++; if (h) { c.nhomCoHang++; c.soHang += h }
            if (!con.get(n.id)) c.laNhomLa++
            if (d < 0) moCoi.push({ ten: n.name, parentId: n.parentId, soHang: h })
            else if (n.level !== d && lechCap.length < 10) lechCap.push({ duong: duong(n), levelGhi: n.level, doSauThat: d })
            if (h && con.get(n.id) && hangONhomCha.length < 15) hangONhomCha.push({ duong: duong(n), soHang: h, soNhomCon: con.get(n.id) })
        }
        const theoTen = new Map<string, any[]>()
        for (const n of nhom) { const k = n.name.trim().toLowerCase(); theoTen.set(k, [...(theoTen.get(k) || []), n]) }
        const trungTen = [...theoTen.values()].filter(ds => ds.length > 1)
        const goc = nhom.filter(n => !n.parentId).map(n => ({ ten: n.name, soNhomCon: con.get(n.id) || 0, soHangTrucTiep: soHang.get(n.id) || 0 }))
            .sort((a, b) => b.soNhomCon - a.soNhomCon).slice(0, 30)
        res.json({ success: true, data: {
            store: st.code, tongNhom: nhom.length, theoCap, soHangKhongNhom: soHang.get('null') || 0,
            soNhomGoc: nhom.filter(n => !n.parentId).length, goc,
            trungTen: { so: trungTen.length, mau: trungTen.slice(0, 12).map(ds => ds.map(duong)) },
            hangONhomCha: { so: nhom.filter(n => (soHang.get(n.id) || 0) && con.get(n.id)).length, mau: hangONhomCha },
            lechCap: { so: nhom.filter(n => { const d = sau(n); return d > 0 && n.level !== d }).length, mau: lechCap },
            moCoi: moCoi.slice(0, 10),
        } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

router.get('/do-ung-vien-video', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const kenh: any[] = await sp.onlineChannel.findMany({ where: { platform: 'shopee' }, select: { id: true, name: true } })
        const gian: any[] = []
        for (const c of kenh) {
            const r: any[] = await sp.$queryRawUnsafe(`
                SELECT count(*)::int AS "dangBan",
                       count(*) FILTER (WHERE coalesce(trim(p.description), '') <> '')::int AS "coMoTa",
                       count(*) FILTER (WHERE coalesce(trim(p.description), '') <> '' AND EXISTS (SELECT 1 FROM "ProductImage" i WHERE i."productId" = p.id))::int AS "coAnhKho",
                       count(*) FILTER (WHERE coalesce(trim(p.description), '') <> '' AND NOT EXISTS (SELECT 1 FROM "ProductImage" i WHERE i."productId" = p.id)
                                          AND EXISTS (SELECT 1 FROM "OnlineProduct" o2 WHERE o2.sku = p.sku AND o2."channelId" = $1 AND coalesce(o2."imageUrl", '') <> ''))::int AS "chiAnhSan",
                       count(*) FILTER (WHERE coalesce(trim(p.description), '') <> '' AND NOT EXISTS (SELECT 1 FROM "ProductImage" i WHERE i."productId" = p.id)
                                          AND NOT EXISTS (SELECT 1 FROM "OnlineProduct" o2 WHERE o2.sku = p.sku AND o2."channelId" = $1 AND coalesce(o2."imageUrl", '') <> ''))::int AS "khongAnh"
                  FROM "Product" p
                 WHERE p."mergedIntoId" IS NULL AND coalesce(p."productType", 'goods') <> 'service'
                   AND EXISTS (SELECT 1 FROM "OnlineProduct" op WHERE op.sku = p.sku AND op."channelId" = $1)
                   AND (p.stock > 0 OR EXISTS (SELECT 1 FROM "OnlineProduct" op WHERE op.sku = p.sku AND op.stock > 0 AND op."channelId" = $1))`, c.id)
            gian.push({ gian: c.name, ...(r[0] || {}) })
        }
        let daSoat: number | string = 0
        try { daSoat = await sp.sanMediaNoiDung.count() } catch (e: any) { daSoat = 'chưa có bảng: ' + String(e?.message || e).slice(0, 80) }
        const { layKeyAi } = await import('../lib/keyAi')
        const key = await layKeyAi(sp)
        res.json({ success: true, data: { gian, daSoat, coKeyAi: { gemini: !!key.gemini, deepseek: !!key.deepseek } } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── MÁY TỰ TUA VIDEO QUÁ 60 GIÂY — GET /admin/do-tu-cat-video?store=<mã>[&thu=<mediaId>] (05/12/2026) ──────────────────
 * ffmpeg trên bản máy (tự kiểm bằng clip giả), RAM, video chờ tua theo lý do, video đã tua gần nhất (lib/tuCatVideo.ts).
 * `thu` = chạy thử ĐÚNG đường thật trên một video (tải về + tua + soát bản ra, đo giờ) nhưng KHÔNG giữ chỗ, KHÔNG tải lên
 * Drive, KHÔNG ghi dòng nào — để soát trên máy chủ thật trước khi tin máy tua. */
router.get('/do-tu-cat-video', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const { baoCaoTuCat } = await import('../lib/tuCatVideo')
        const nha = giuClient(st.schema)
        try {
            const thu = typeof req.query.thu === 'string' && /^[A-Za-z0-9_-]{6,40}$/.test(req.query.thu) ? req.query.thu : undefined
            res.json({ success: true, data: await baoCaoTuCat(getStorePrisma(st.schema), st.schema, { thu }) })
        } finally { nha() }
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── THỬ AI VIẾT CÂU CHUYỆN (chỉ đọc, KHÔNG lưu) — GET /admin/do-cau-chuyen?store=KENGISTORE&so=2[&sku=…] ──────────────
 * (17/10/2026, kiểu video "câu chuyện lồng ghép sản phẩm"): lấy ngẫu nhiên `so` mã (≤5) có mô tả dài + ảnh kho + đang bán Shopee,
 * hoặc đúng `sku`; cho AI viết truyện bằng key AI của CỬA HÀNG rồi lọc như thật (lib/aiCauChuyen.ts → vietTruyenAi) — trả truyện đạt
 * luật + lý do từng nhịp bị bỏ, để chỉnh lời dặn khi tỉ lệ đạt thấp. Kho nội dung đã soát chỉ ĐỌC nếu có; KHÔNG ghi bảng nào.
 * Mỗi mã tốn một lượt gọi AI (key miễn phí của cửa hàng). */
router.get('/do-cau-chuyen', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const so = Math.min(5, Math.max(1, Number(req.query.so) || 2))
        const sku = String(req.query.sku || '').trim()
        const ds: { id: string }[] = sku
            ? await sp.$queryRawUnsafe(`SELECT id FROM "Product" WHERE sku = $1 AND "mergedIntoId" IS NULL LIMIT 1`, sku)
            : await sp.$queryRawUnsafe(`
                SELECT p.id FROM "Product" p
                 WHERE p."mergedIntoId" IS NULL AND length(coalesce(trim(p.description), '')) > 200
                   AND EXISTS (SELECT 1 FROM "ProductImage" i WHERE i."productId" = p.id)
                   AND EXISTS (SELECT 1 FROM "OnlineProduct" op WHERE op.sku = p.sku AND op.platform = 'shopee')
                 ORDER BY random() LIMIT $1`, so)
        const { chiTietLamVideo } = await import('../lib/lamVideoSanPham')
        const { vietTruyenAi } = await import('../lib/aiCauChuyen')
        const ra: any[] = []
        for (const r of ds) {
            const ct: any = await chiTietLamVideo(sp, r.id)
            if (!ct) continue
            let nd: any = null
            try { const d = await sp.sanMediaNoiDung.findUnique({ where: { productId: ct.id } }); nd = d ? JSON.parse(d.ketQua) : null } catch { nd = null }
            const nhatKy: string[] = []
            const bd = Date.now()
            try {
                const kq = await vietTruyenAi(sp, { id: ct.id, ten: ct.ten, sku: ct.sku, moTa: ct.moTa, thuongHieu: ct.thuongHieu, nhom: ct.nhom },
                    nd?.dungDuoc ? nd : null, [], nhatKy)
                ra.push({
                    sku: ct.sku, ten: ct.ten, moTa: ct.moTa.length, coKhoSoat: !!nd?.dungDuoc, model: kq.model, giay: Math.round((Date.now() - bd) / 100) / 10,
                    aiDungDuoc: kq.raw?.dungDuoc, aiLyDo: kq.raw?.lyDo || '', aiTraVe: Array.isArray(kq.raw?.truyen) ? kq.raw.truyen.length : 0,
                    dat: kq.loc.truyen.length, boLoc: kq.loc.boLoc, lyDo: kq.loc.lyDo, nhatKy, truyen: kq.loc.truyen,
                })
            } catch (e: any) {
                ra.push({ sku: ct.sku, ten: ct.ten, loi: String(e?.message || e).slice(0, 300), nhatKy })
            }
        }
        res.json({ success: true, data: { store: st.code, so: ra.length, ra } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── KHÁCH YÊU CẦU HOÁ ĐƠN TRÊN SHOPEE (chỉ đọc) — GET /admin/do-hoa-don-khach-shopee?store=KENGISTORE&ngay=30&soDon=300 ──
 * (15/10/2026, chủ shop: "xem phần khách yêu cầu hoá đơn có webhook không, mỗi lần khách nhắn rồi sửa hoá đơn cực"). Shopee KHÔNG
 * có push cho yêu cầu hoá đơn (29 loại push) ⇒ tự động = hỏi get_buyer_invoice_info theo lô. Đo trong soDon đơn Shopee gần nhất
 * mỗi gian: bao nhiêu đơn khách khai thông tin HĐ, đã vào phiếu chưa (vatBuyerInfo), HĐ đã xuất THIẾU thông tin (phải thay thế),
 * bị Shopee che (A****b) theo trạng thái đơn. CHỈ trả số đếm + mã đơn mẫu — không trả tên/MST/CCCD của khách. */
router.get('/do-hoa-don-khach-shopee', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } as any }) as any
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const ngay = Math.min(90, Math.max(1, Number(req.query.ngay) || 30))
        const soDon = Math.min(1000, Math.max(1, Number(req.query.soDon) || 300))
        const lo = Math.min(100, Math.max(1, Number(req.query.lo) || 50))
        const { shopeeServiceTokenMoi } = await import('./flashSales')
        const kenh: any[] = await sp.onlineChannel.findMany({ where: { platform: 'shopee' }, orderBy: { name: 'asc' } })
        const ra: any = { cuaHang: st.code, ngay, soDonToiDa: soDon, lo, gian: [] }
        // Cấu hình HĐĐT: không có cấu hình ⇒ hàng đợi 20:30 bỏ cả cửa hàng; tự xuất tắt ⇒ chỉ xuất phiếu có thông tin khách yêu cầu
        try {
            const { getActiveConfig, parseConfigExtra } = await import('./einvoice')
            const cfg: any = await getActiveConfig(sp)
            const ex: any = cfg ? parseConfigExtra(cfg) : null
            ra.cauHinhHoaDon = cfg ? { coCauHinh: true, nhaCungCap: cfg.provider ?? null, tuXuatKhiGiao: !!ex?.autoIssueOnDelivery, tuXuatTu: ex?.autoIssueSince || null } : { coCauHinh: false }
        } catch (e: any) { ra.cauHinhHoaDon = { loi: String(e?.message || e).slice(0, 160) } }
        const maDon = (d: any) => String(d.externalOrderId || d.orderNumber || '').replace(/^SPE-/i, '')
        for (const c of kenh) {
            const o: any = { gian: c.name, coToken: !!c.accessToken }
            ra.gian.push(o)
            if (!c.accessToken || c.status === 'inactive') continue
            const dons: any[] = await sp.onlineOrder.findMany({
                where: { channelId: c.id, createdAt: { gte: new Date(Date.now() - ngay * 86400_000) } },
                orderBy: { createdAt: 'desc' }, take: soDon,
                select: { orderNumber: true, externalOrderId: true, status: true },
            })
            const svc: any = await shopeeServiceTokenMoi(sp, c)
            const thongTin = new Map<string, any>()
            const loiLo: string[] = []
            const loiDong: Record<string, number> = {}
            let daHoi = 0
            for (let i = 0; i < dons.length; i += lo) {
                const sns = dons.slice(i, i + lo).map(maDon).filter(Boolean)
                try {
                    const r = await svc.getBuyerInvoiceInfoBatch(sns)
                    daHoi += sns.length
                    for (const [k, v] of r.thongTin) thongTin.set(k, v)
                    for (const [k, n] of Object.entries(r.loiDong)) loiDong[k] = (loiDong[k] || 0) + (n as number)
                } catch (e: any) { loiLo.push(String(e?.message || e).slice(0, 200)); if (loiLo.length >= 3) break }
            }
            const theoLoai: Record<string, number> = {}
            const cheTheoTrangThai: Record<string, string> = {}
            /* Từng TRƯỜNG theo loại HĐ: có giá trị / bị che (A****b) — đo 15/10 lần 1: 310/310 HĐ cá nhân bị che ⇒ cần biết trường
             * nào còn dùng được (tên? email? CCCD?) trước khi tự động. Chỉ đếm. */
            const theoTruong: Record<string, Record<string, string>> = {}
            const TRUONG = ['name', 'email', 'taxId', 'address', 'nationalId', 'companyName', 'companyTaxId', 'companyAddress', 'companyEmail']
            let coKhai = 0, biChe = 0, daCoTrenPhieu = 0, chuaXuat = 0, daXuat = 0, xuatThieu = 0, khongPhieu = 0
            const mauThieu: any[] = []
            for (const d of dons) {
                const v = thongTin.get(maDon(d))
                if (!v) continue
                coKhai++
                theoLoai[v.invoiceType || '?'] = (theoLoai[v.invoiceType || '?'] || 0) + 1
                const che = /\*{2,}/.test([v.name, v.taxId, v.companyName, v.companyTaxId, v.address, v.companyAddress, v.email, v.companyEmail, v.nationalId].filter(Boolean).join('|'))
                const bang = (theoTruong[v.invoiceType || '?'] ||= {})
                for (const t of TRUONG) {
                    const gt = String((v as any)[t] || '')
                    const [coGt, biCheT] = (bang[t] || '0/0').split('/').map(Number)
                    bang[t] = `${coGt + (gt ? 1 : 0)}/${biCheT + (/\*{2,}/.test(gt) ? 1 : 0)}`
                }
                if (che) biChe++
                const tt = String(d.status || '?')
                const [a, b] = (cheTheoTrangThai[tt] || '0/0').split('/').map(Number)
                cheTheoTrangThai[tt] = `${a + (che ? 1 : 0)}/${b + 1}`
                const tx = await sp.transaction.findFirst({ where: { receiptNumber: { in: [`ONLINE-${d.orderNumber}`, d.orderNumber] } }, select: { id: true, vatBuyerInfo: true } })
                if (!tx) { khongPhieu++; continue }
                if (tx.vatBuyerInfo) daCoTrenPhieu++
                const hd = await sp.eInvoice.findFirst({
                    where: { transactionId: tx.id, status: { in: ['ISSUING', 'issued', 'SIGNED', 'SENT'] } },
                    select: { buyerTaxCode: true, buyerName: true },
                })
                if (!hd) { chuaXuat++; continue }
                daXuat++
                const mst = String((v.invoiceType === 'company' ? v.companyTaxId : v.taxId) || '').replace(/\D/g, '')
                const thieu = mst
                    ? String(hd.buyerTaxCode || '').replace(/\D/g, '') !== mst
                    : (!hd.buyerName || /khách lẻ|không lấy|người mua/i.test(String(hd.buyerName)))
                if (thieu) { xuatThieu++; if (mauThieu.length < 8) mauThieu.push({ don: d.orderNumber, loai: v.invoiceType, trangThai: d.status, coMst: !!mst, coPhieuThongTin: !!tx.vatBuyerInfo }) }
            }
            o.kq = { soDon: dons.length, daHoi, coKhai, theoLoai, biChe, cheTheoTrangThai, theoTruong_coGiaTri_biChe: theoTruong, khongPhieu, daCoTrenPhieu, chuaXuat, daXuat, xuatThieuThongTin: xuatThieu, mauThieu, loiDong, loiLo }
        }
        res.json({ success: true, data: ra })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── FLASH SALE CÓ CHẠY KHÔNG (chỉ đọc) — GET /admin/do-flash-sale?store=KENGISTORE (15/10/2026) ──
 * Chủ shop: "check xem flash sale đã hoạt động chưa". Log 30 ngày: bộ hẹn giờ chạy nhưng báo lỗi kết nối CSDL chập chờn,
 * KHÔNG có lần kích hoạt nào, không ai gọi /api/flash-sales. Đo: hàng đợi FlashSalePlan (đếm theo trạng thái + 10 plan mới
 * nhất), cờ hasOnlineChannels (cron chỉ quét cửa hàng có cờ), và hỏi Shopee từng gian: khung giờ đăng ký được 3 ngày tới +
 * danh sách flash sale hiện có (biết app có quyền Marketing không, chủ shop có tạo tay trên Seller Center không). Chỉ GET. */
router.get('/do-flash-sale', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true, hasOnlineChannels: true } as any }) as any
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const vn = (d: any) => d ? new Date(new Date(d).getTime() + 7 * 3600_000).toISOString().replace('T', ' ').slice(0, 16) : null
        const ra: any = { cuaHang: st.code, hasOnlineChannels: st.hasOnlineChannels ?? null }
        try {
            const dem: any[] = await sp.$queryRawUnsafe(`SELECT status, count(*)::int AS so, max("updatedAt") AS "capNhat" FROM "FlashSalePlan" GROUP BY status`)
            ra.hangDoi = dem.map(d => ({ status: d.status, so: d.so, capNhat: vn(d.capNhat) }))
            const moi: any[] = await sp.$queryRawUnsafe(`SELECT id, "channelId", title, status, "startTime", "endTime", attempts, error, "shopeeFlashSaleId",
                jsonb_array_length(coalesce(items, '[]'::jsonb)) AS "soItem", jsonb_array_length(coalesce("failedItems", '[]'::jsonb)) AS "soTuChoi", "createdAt", "updatedAt"
                FROM "FlashSalePlan" ORDER BY "createdAt" DESC LIMIT 10`)
            ra.planMoiNhat = moi.map(m => ({ ...m, shopeeFlashSaleId: m.shopeeFlashSaleId != null ? String(m.shopeeFlashSaleId) : null,
                startTime: vn(m.startTime), endTime: vn(m.endTime), createdAt: vn(m.createdAt), updatedAt: vn(m.updatedAt) }))
        } catch (e: any) { ra.hangDoi = 'chưa có bảng FlashSalePlan: ' + String(e?.message || e).slice(0, 120) }
        const { shopeeServiceFromChannel } = await import('./flashSales')
        const kenh: any[] = await sp.onlineChannel.findMany({ where: { platform: 'shopee' }, orderBy: { name: 'asc' } })
        ra.gian = []
        for (const c of kenh) {
            const o: any = { gian: c.name, shopId: c.shopId, trangThai: c.status, coToken: !!c.accessToken }
            if (c.accessToken && c.status !== 'inactive') {
                const svc = shopeeServiceFromChannel(c)
                try {
                    const now = Math.floor(Date.now() / 1000) + 60   // Shopee đòi start_time ≥ giờ Shopee lúc nhận
                    const ds = await svc.flashSaleGetTimeSlots(now, now + 3 * 86400)
                    o.khungGio3Ngay = { so: ds.length, mau: ds.slice(0, 4).map(k => `${vn(k.start_time * 1000)}→${vn(k.end_time * 1000)?.slice(11)}`) }
                } catch (e: any) { o.khungGio3Ngay = { loi: String(e?.message || e).slice(0, 250) } }
                try {
                    const r = await svc.flashSaleList(0, 0, 20)
                    const list: any[] = r.flash_sale_list || r.list || []
                    o.flashSaleTrenShopee = { tong: r.total_count ?? list.length, truong: list[0] ? Object.keys(list[0]) : [],
                        mau: list.slice(0, 6).map((f: any) => ({ id: String(f.flash_sale_id), status: f.status, type: f.type, batDau: f.start_time ? vn(f.start_time * 1000) : null,
                            ketThuc: f.end_time ? vn(f.end_time * 1000) : null, item: f.enabled_item_count ?? f.item_count ?? null })) }
                } catch (e: any) { o.flashSaleTrenShopee = { loi: String(e?.message || e).slice(0, 250) } }
                // Điều kiện flash sale theo ngành của gian: min_discount (%) / need_lowest_price quyết định "giá đang bán −1đ" có lọt không
                try {
                    // `dk` (không đặt `c` — trùng tên dòng kênh bên ngoài, check:cotma tưởng đọc cột OnlineChannel)
                    const dk = await svc.flashSaleItemCriteria()
                    const nganh = new Map<string, string[]>()
                    for (const p of (dk.pair_ids || [])) nganh.set(String(p.criteria_id), (p.category_list || []).map((k: any) => `${k.name || ''}#${k.category_id}`))
                    o.dieuKien = (dk.criteria || []).map((k: any) => ({
                        id: String(k.criteria_id), giamToiThieu: k.min_discount, giamToiDa: k.max_discount,
                        giaToiThieu: k.min_discount_price != null && k.min_discount_price >= 0 ? k.min_discount_price / 100000 : k.min_discount_price,
                        giaToiDa: k.max_discount_price != null && k.max_discount_price >= 0 ? k.max_discount_price / 100000 : k.max_discount_price,
                        phaiThapNhat7Ngay: k.need_lowest_price, tonToiThieu: k.min_promo_stock, tonToiDa: k.max_promo_stock,
                        cachNgayLapLai: k.min_repetition_day, saoToiThieu: k.min_product_rating, donToiThieu30Ngay: k.min_order_total,
                        nganh: (nganh.get(String(k.criteria_id)) || []).slice(0, 8), soNganh: (nganh.get(String(k.criteria_id)) || []).length,
                    }))
                    o.nganhBiChan = (dk.overlap_block_category_ids || []).length
                } catch (e: any) { o.dieuKien = { loi: String(e?.message || e).slice(0, 250) } }
                /* ?kiemGia=1&soMa=100: lấy soMa mã NORMAL còn tồn (mới cập nhật trước) của gian, đọc giá THẬT trên Shopee, đếm bao nhiêu
                 * mã "giá đang bán − 1đ" đạt mức giảm tối thiểu so với giá gốc (lib/flashSaleKiemGia.ts). Chỉ đọc. */
                if (req.query.kiemGia === '1') {
                    try {
                        const { docDieuKienTheoNganh, kiemGiaFlashSale, phanTramGiam } = await import('../lib/flashSaleKiemGia')
                        const soMa = Math.min(200, Math.max(1, Number(req.query.soMa) || 100))
                        // ?planId= ⇒ soát đúng các mã chủ shop đã xếp trong plan đó (chỉ gian của plan)
                        let maPlan: number[] | null = null
                        if (req.query.planId) {
                            const pl: any[] = await sp.$queryRawUnsafe(`SELECT "channelId", items FROM "FlashSalePlan" WHERE id=$1`, String(req.query.planId))
                            if (!pl[0] || pl[0].channelId !== c.id) { ra.gian.push(o); continue }
                            const its: any[] = Array.isArray(pl[0].items) ? pl[0].items : JSON.parse(pl[0].items || '[]')
                            maPlan = its.map(x => Number(x.itemId)).filter(n => n > 0)
                        }
                        const sps: any[] = await sp.onlineProduct.findMany({
                            where: maPlan ? { channelId: c.id, platformProductId: { in: maPlan.map(String) } } : { channelId: c.id, status: 'NORMAL' },
                            orderBy: { updatedAt: 'desc' }, take: maPlan ? 200 : soMa,
                            select: { platformProductId: true, name: true, sku: true, price: true },
                        })
                        const ten = new Map(sps.map(x => [Number(x.platformProductId), `${x.sku || ''} ${String(x.name || '').slice(0, 40)}`.trim()]))
                        const theoNganh = await docDieuKienTheoNganh(svc)
                        const kq: any[] = []
                        const ids = sps.map(x => Number(x.platformProductId)).filter(n => n > 0)
                        for (let i = 0; i < ids.length; i += 50) kq.push(...await kiemGiaFlashSale(svc, ids.slice(i, i + 50), theoNganh))
                        const dem = { soMa: kq.length, khongPhanLoai: { dat: 0, khongDat: 0, hetTon: 0 }, coPhanLoai: { datHet: 0, datMotPhan: 0, khongDat: 0, hetTon: 0 }, loiDoc: 0, giaSyncLech: 0,
                            // mã/phân loại có chương trình ĐANG CHẠY làm giá hiển thị thấp hơn current_price (theo loại chương trình)
                            khuyenMaiThapHonCurrent: {} as Record<string, number> }
                        for (const k of kq) {
                            for (const l of [k.khuyenMai, ...k.phanLoai.map((p: any) => p.khuyenMai)].filter(Boolean)) dem.khuyenMaiThapHonCurrent[l as string] = (dem.khuyenMaiThapHonCurrent[l as string] || 0) + 1
                        }
                        const mauKhongDat: any[] = [], mauDat: any[] = []
                        for (const k of kq) {
                            if (k.loi) { dem.loiDoc++; continue }
                            const min = k.dieuKien?.giamToiThieu ?? 0, max = k.dieuKien?.giamToiDa ?? 100
                            const dat = (goc: number, dangBan: number) => { const g = phanTramGiam(goc, Math.max(1, Math.round(dangBan) - 1)); return g >= min && g <= max }
                            if (!k.coPhanLoai) {
                                if (k.ton <= 0) { dem.khongPhanLoai.hetTon++; continue }
                                const ok = dat(k.giaGoc, k.giaDangBan)
                                ok ? dem.khongPhanLoai.dat++ : dem.khongPhanLoai.khongDat++
                                const giaSync = Number(sps.find(x => Number(x.platformProductId) === k.itemId)?.price) || 0
                                if (giaSync > 0 && Math.round(giaSync) !== Math.round(k.giaDangBan)) dem.giaSyncLech++
                                const m = { ma: ten.get(k.itemId), giaGoc: k.giaGoc, giaDangBan: k.giaDangBan, giam1d: phanTramGiam(k.giaGoc, k.giaDangBan - 1) }
                                ;(ok ? mauDat : mauKhongDat).length < 6 && (ok ? mauDat : mauKhongDat).push(m)
                            } else {
                                const coTon = k.phanLoai.filter((p: any) => p.ton > 0)
                                if (!coTon.length) { dem.coPhanLoai.hetTon++; continue }
                                const n = coTon.filter((p: any) => dat(p.giaGoc, p.giaDangBan)).length
                                n === coTon.length ? dem.coPhanLoai.datHet++ : n === 0 ? dem.coPhanLoai.khongDat++ : dem.coPhanLoai.datMotPhan++
                                if (n === 0 && mauKhongDat.length < 6) mauKhongDat.push({ ma: ten.get(k.itemId), phanLoai: coTon.slice(0, 3).map((p: any) => `${p.ten}: ${p.giaGoc}→${p.giaDangBan}`) })
                            }
                        }
                        o.kiemGia = { dieuKienChung: theoNganh.get(0) ?? null, ...dem, mauKhongDat, mauDat }
                    } catch (e: any) { o.kiemGia = { loi: String(e?.message || e).slice(0, 250) } }
                }
                // Giá trong vài đợt cũ có item: giá gốc vs giá flash sale ⇒ mức giảm thật Shopee đã nhận
                if (req.query.giaCu === '1') {
                    try {
                        // Quét tới 5 trang × 100 đợt đã kết thúc, lấy tối đa 4 đợt CÓ item (đa số đợt cũ rỗng)
                        const list: any[] = []
                        for (let off = 0; off < 500 && list.length < 4; off += 100) {
                            const r = await svc.flashSaleList(3, off, 100)
                            const trang: any[] = r.flash_sale_list || []
                            list.push(...trang.filter((f: any) => Number(f.item_count) > 0))
                            if (trang.length < 100) break
                        }
                        o.giaDotCu = []
                        // get_shop_flash_sale_items trả `input_promotion_price` (+ `promotion_price_with_tax`), KHÁC tên trường lúc gửi lên
                        const tinh = (x: any) => {
                            const goc = Number(x.original_price) || 0
                            const km = Number(x.input_promotion_price ?? x.input_promo_price ?? x.promotion_price ?? 0) || 0
                            return { item: String(x.item_id), model: x.model_id != null ? String(x.model_id) : null, giaGoc: goc, giaFlash: km,
                                giaCoThue: x.promotion_price_with_tax ?? null, tonCampaign: x.campaign_stock ?? null, trangThai: x.status ?? null,
                                lyDoTuChoi: x.reject_reason || null,
                                giam: goc && km ? `${Math.round((1 - km / goc) * 1000) / 10}%` : null, chenh: goc && km ? goc - km : null }
                        }
                        for (const f of list.slice(0, 4)) {
                            const it = await svc.flashSaleItems(Number(f.flash_sale_id), 0, 50)
                            const models: any[] = it.models || []
                            // Hàng KHÔNG phân loại: giá nằm ở item_info, models rỗng (đo 15/10/2026: 2 đợt 1 item ra models [])
                            const itemInfo: any[] = it.item_info || []
                            o.giaDotCu.push({
                                id: String(f.flash_sale_id), batDau: f.start_time ? vn(f.start_time * 1000) : null, soItem: f.item_count,
                                khoa: Object.keys(it), truongModel: models[0] ? Object.keys(models[0]) : [], truongItem: itemInfo[0] ? Object.keys(itemInfo[0]) : [],
                                mau: [...models.slice(0, 8).map(tinh), ...itemInfo.slice(0, 8).map(tinh)],
                            })
                        }
                    } catch (e: any) { o.giaDotCu = { loi: String(e?.message || e).slice(0, 250) } }
                }
            }
            ra.gian.push(o)
        }
        res.json({ success: true, data: ra })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── CHAT SHOPEE THẤY TỚI ĐÂU (chỉ đọc) — GET /admin/do-shopee-chat?store=KENGISTORE (15/10/2026) ──
 * Chủ shop: "viết ticket cho shopee để mở chat v2". Đo 27/09 trong log: v2.sellerchat.get_conversation_list và get_message
 * ĐỌC ĐƯỢC nhưng hội thoại mới nhất chỉ tới 31/05/2026 dù gian bán hằng ngày ⇒ app chỉ thấy kho chat cũ. Đo lại từng gian:
 * hội thoại mới nhất API trả, request_id, và số đơn phát sinh SAU mốc đó (bằng chứng dán vào ticket). Không gửi/đánh dấu
 * đọc gì, không làm mới token (lỗi token thì báo). Trả partner_id (mã app, công khai) — KHÔNG trả partner key / token. */
router.get('/do-shopee-chat', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const { ShopeeService } = await import('../services/platforms')
        const kenh: any[] = await sp.$queryRawUnsafe(`SELECT * FROM "OnlineChannel" WHERE "platform" = 'shopee' AND coalesce("status", 'active') <> 'inactive' ORDER BY "name"`)
        const vn = (ms: number) => new Date(ms + 7 * 3600_000).toISOString().replace('T', ' ').slice(0, 16)
        const veMs = (ts: number) => !ts ? 0 : ts > 1e17 ? Math.floor(ts / 1e6) : ts > 1e14 ? Math.floor(ts / 1e3) : ts > 1e11 ? ts : ts * 1000
        const ra: any[] = []
        for (const c of kenh) {
            const o: any = { gian: c.name, shopId: c.shopId, partnerId: c.apiKey || null }
            try {
                if (!c.accessToken) throw new Error('kênh chưa có access token')
                const svc = new ShopeeService({ apiKey: c.apiKey || '', apiSecret: c.apiSecret || '', accessToken: c.accessToken, refreshToken: c.refreshToken || '', shopId: c.shopId || '' })
                const kq = await svc.getConversationList({ pageSize: 60 })
                const ds = kq.conversations.map(x => ({ ...x, ms: veMs(Number(x.lastMessageTimestamp)) })).filter(x => x.ms > 0)
                const moiNhat = ds.length ? Math.max(...ds.map(x => x.ms)) : 0
                o.soHoiThoai = kq.conversations.length
                o.tinMoiNhat = moiNhat ? vn(moiNhat) : null
                o.chuaDoc = ds.reduce((a, x) => a + (x.unreadCount || 0), 0)
                o.mau = ds.slice(0, 3).map(x => ({ conversationId: x.conversationId, tinCuoi: vn(x.ms), loai: x.lastMessageType }))
                if (moiNhat) {
                    const r: any[] = await sp.$queryRawUnsafe(`SELECT count(*)::int AS so, max("createdAt") AS cuoi FROM "OnlineOrder" WHERE "channelId" = $1 AND "createdAt" > $2`, c.id, new Date(moiNhat))
                    o.donSauMocChat = r[0]?.so ?? null
                    o.donMoiNhat = r[0]?.cuoi ? vn(new Date(r[0].cuoi).getTime()) : null
                }
            } catch (e: any) { o.loi = String(e?.message || e).slice(0, 300) }
            ra.push(o)
        }
        res.json({ success: true, data: { luc: vn(Date.now()), gian: ra } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── THỬ AI SOÁT NỘI DUNG — GET /admin/thu-soat-noi-dung?store=KENGISTORE&sku=A,B (14/10/2026) ──
 * Chạy soatNoiDung (lib/aiSoatNoiDung.ts) cho vài mã như máy dựng sẽ chạy, trả kho nội dung AI + đoạn đầu mô tả để soát
 * chất lượng. Không đụng video nào; kết quả được LƯU vào SanMediaNoiDung như đường thật (lần dựng sau dùng lại, không
 * gọi AI lần hai). Không có ?sku thì lấy 2 mã kế tiếp của mỗi gian (ít video nhất trước). */
router.get('/thu-soat-noi-dung', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const { chiTietLamVideo, chonSanPham } = await import('../lib/lamVideoSanPham')
        const { soatNoiDung } = await import('../lib/aiSoatNoiDung')
        let ids: string[] = []
        const skus = String(req.query.sku || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 6)
        if (skus.length) {
            const ds: any[] = await sp.product.findMany({ where: { sku: { in: skus }, mergedIntoId: null }, select: { id: true } })
            ids = ds.map(d => d.id)
        } else {
            const kenh: any[] = await sp.onlineChannel.findMany({ where: { platform: 'shopee' }, select: { id: true } })
            for (const c of kenh) {
                const uv = await chonSanPham(sp, { soLuong: 2, chiConHang: true, chiTrenSan: true, channelId: c.id, san: 'shopee', sapXep: 'it-video' })
                ids.push(...uv.map(u => u.id).filter(id => !ids.includes(id)))
            }
            ids = ids.slice(0, 6)
        }
        const ra: any[] = []
        for (const id of ids) {
            const ct = await chiTietLamVideo(sp, id)
            if (!ct) continue
            try {
                const kq = await soatNoiDung(sp, { id: ct.id, ten: ct.ten, sku: ct.sku, moTa: ct.moTa, thuongHieu: ct.thuongHieu, nhom: ct.nhom,
                    tenTrenSan: ct.gian.find((g: any) => g.tenTrenSan)?.tenTrenSan || null }, req.query.lamMoi === '1')
                ra.push({ sku: ct.sku, ten: ct.ten, moTaDau: ct.moTa.slice(0, 500), ...kq })
            } catch (e: any) {
                ra.push({ sku: ct.sku, ten: ct.ten, loi: String(e?.message || e).slice(0, 300), tamThoi: e?.tamThoi, khongCoKey: e?.khongCoKey })
            }
        }
        res.json({ success: true, data: ra })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── THỬ ĐƯỜNG PHÁT VIDEO MEDIA (chỉ đọc) — GET /admin/thu-xem-video?store=KENGISTORE (14/10/2026) ──
 * Ký đường phát cho video Drive MỚI NHẤT của cửa hàng (như GET /san-media/:id/xem-link) để tự tải thử vài
 * khúc Range từ ngoài vào — kiểm luồng Drive thật mà không cần đăng nhập cửa hàng. Không trả byte video. */
router.get('/thu-xem-video', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const m = await sp.sanMedia.findFirst({ where: { nguon: 'drive', nguonId: { not: null } }, orderBy: { createdAt: 'desc' }, select: { id: true, ten: true, bytes: true, mime: true } })
        if (!m) { res.json({ success: true, data: { coVideo: false } }); return }
        const { duongXem } = await import('../lib/linkXemVideo')
        res.json({ success: true, data: { coVideo: true, id: m.id, ten: m.ten, bytes: m.bytes, mime: m.mime, ...duongXem(st.schema, m.id) } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── THỬ CHỌN SẢN PHẨM LÀM VIDEO (chỉ đọc) — GET /admin/thu-lam-video?store=KENGISTORE&so=3 (14/10/2026) ──
 * Chạy ĐÚNG hàm của /api/san-media/lam-video (lib/lamVideoSanPham) trên dữ liệu thật: đếm kho theo từng
 * bộ lọc, chọn ngẫu nhiên, chi tiết từng mã, và lấy thử ảnh đầu qua đường chuyển byte (báo cỡ/loại, không
 * trả byte). Kèm phân bố host ảnh của cả kho — host nào ngoài danh sách CDN thì ảnh đó máy dựng không lấy được. */
router.get('/thu-lam-video', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '').trim().toUpperCase()
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${code}` }); return }
        const sp: any = getStorePrisma(st.schema)
        const L = await import('../lib/lamVideoSanPham')
        const so = Math.min(5, Math.max(1, Number(req.query.so) || 3))
        const ra: any = { cuaHang: st.code }
        const doc = async (ten: string, f: () => Promise<any>) => {
            try { ra[ten] = await f() } catch (e: any) { ra[ten] = { loi: String(e?.message || e).slice(0, 300) } }
        }
        await doc('demMacDinh', () => L.demKho(sp, {}))
        await doc('demKhongCanTon', () => L.demKho(sp, { chiConHang: false }))
        await doc('demKhongCanSan', () => L.demKho(sp, { chiConHang: false, chiTrenSan: false }))
        await doc('hostAnh', async () => {
            const r: any[] = await sp.$queryRawUnsafe(
                `SELECT substring(url from '^[a-z]+://([^/]+)') AS host, count(*)::int AS n FROM "ProductImage" GROUP BY 1 ORDER BY 2 DESC LIMIT 15`)
            return r.map(x => ({ ...x, duocPhep: L.hostAnhDuocPhep(`https://${x.host}/`) }))
        })
        // Logo cửa hàng (máy dựng gắn lên video): chỉ báo DẠNG + cỡ, không trả nguyên chuỗi
        const tomTatAnh = (v: any) => {
            const s = String(v || '')
            if (!s) return null
            if (s.startsWith('data:')) return { dang: s.slice(0, s.indexOf(';')), doDai: s.length }
            return { dang: 'url', url: s.slice(0, 160) }
        }
        await doc('logo', async () => {
            const r: any[] = await sp.$queryRawUnsafe(`SELECT name, logo FROM "StoreSettings" LIMIT 1`)
            const reg = await prisma.store.findFirst({ where: { code }, select: { logo: true, name: true } })
            return { caiDat: tomTatAnh(r[0]?.logo), tenCaiDat: r[0]?.name ?? null, soDangKy: tomTatAnh(reg?.logo), tenSoDangKy: reg?.name ?? null }
        })
        await doc('gianShopee', async () => (await L.danhSachGianShopee(sp, true)).map(g => ({ ten: g.ten, tenShop: g.tenShop, logo: g.logo ? g.logo.slice(0, 120) : null, loi: g.loi })))
        await doc('chon', () => L.chonSanPham(sp, { soLuong: so }))
        const chiTiet: any[] = []
        for (const u of (Array.isArray(ra.chon) ? ra.chon : [])) {
            const d: any = await L.chiTietLamVideo(sp, u.id).catch((e: any) => ({ loi: String(e?.message || e) }))
            let thuAnh: any = null
            if (d?.anh?.[0]) {
                try { const a = await L.layAnhSanPham(sp, d.anh[0].id); thuAnh = { bytes: a.buf.length, loai: a.loai } }
                catch (e: any) { thuAnh = { loi: String(e?.message || e) } }
            }
            // Ảnh TRÊN SÀN của cùng SKU (listing Shopee/TikTok) — so độ nét với ảnh kho
            const anhSan: any[] = d?.sku ? await sp.onlineProduct.findMany({
                where: { sku: d.sku, imageUrl: { not: null } }, select: { platform: true, channelId: true, imageUrl: true }, take: 6,
            }).catch(() => []) : []
            chiTiet.push({ ...d, thuAnh, anhSan })
        }
        ra.chiTiet = chiTiet
        res.json({ success: true, data: ra })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── SỔ THUẾ ĐANG CÓ GÌ (chỉ đọc) — GET /admin/do-so-thue?thang=12&store=HUTI (13/10/2026) ──────
 * Soát "hạch toán thuế còn thiếu gì" cần SỐ THẬT, không chỉ đọc mã: từng tháng, các cặp Nợ/Có chạm
 * 333x/133x/821x/911/421 (thuế đầu ra, đầu vào, kết chuyển khấu trừ, nộp thuế, TNDN, khoá sổ), doanh
 * thu Có 511 để so tỷ lệ thuế, tờ khai đã lưu, khoá sổ, loại hình. Đọc hỏng ghi `loi`, KHÔNG ra 0.
 * Tuần tự từng cửa hàng (pool 1). */
router.get('/do-so-thue', async (req: Request, res: Response) => {
    try {
        const thang = Math.max(1, Math.min(36, Number(req.query.thang) || 12))
        const chiMot = String(req.query.store || '').trim().toUpperCase()
        const moc = new Date()
        moc.setUTCDate(1)
        moc.setUTCMonth(moc.getUTCMonth() - (thang - 1))
        const tu = moc.toISOString().slice(0, 10)

        const ds = await prisma.store.findMany({ where: { status: 'active' }, select: { code: true, schema: true } })
        const ra: any[] = []
        for (const st of ds) {
            if (chiMot && String(st.code).toUpperCase() !== chiMot) continue
            const sp: any = getStorePrisma(st.schema)
            const muc: any = { cuaHang: st.code }
            const doc = async (ten: string, f: () => Promise<any>) => {
                try { muc[ten] = await f() } catch (e: any) { muc[ten] = { loi: String(e?.message || e).slice(0, 200) } }
            }
            await doc('loaiHinh', async () => {
                const r: any[] = await sp.$queryRawUnsafe(`SELECT "businessType" FROM "StoreSettings" LIMIT 1`)
                return r[0]?.businessType ?? null
            })
            await doc('capThue', () => sp.$queryRawUnsafe(
                `SELECT substr(date, 1, 7) AS ky, "debitAccount" AS no, "creditAccount" AS co,
                        count(*)::int AS n, round(sum(amount)::numeric)::float AS tien
                   FROM "JournalEntry"
                  WHERE date >= $1
                    AND ("debitAccount" ~ '^(333|133|821|911|421)' OR "creditAccount" ~ '^(333|133|821|911|421)')
                  GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`, tu))
            await doc('theoThang', () => sp.$queryRawUnsafe(
                `SELECT substr(date, 1, 7) AS ky, count(*)::int AS "soButToan",
                        round(sum(CASE WHEN "creditAccount" LIKE '511%' THEN amount ELSE 0 END)::numeric)::float AS "co511",
                        round(sum(CASE WHEN "debitAccount" LIKE '511%' THEN amount ELSE 0 END)::numeric)::float AS "no511"
                   FROM "JournalEntry" WHERE date >= $1 GROUP BY 1 ORDER BY 1`, tu))
            await doc('toKhai', () => sp.$queryRawUnsafe(
                `SELECT "formType", period, "periodType", "createdAt" FROM "TaxDeclaration" ORDER BY "createdAt" DESC LIMIT 40`))
            await doc('khoaSo', () => sp.$queryRawUnsafe(
                `SELECT "lockDate", "periodType", "isActive", "createdAt" FROM "PeriodLock" ORDER BY "createdAt" DESC LIMIT 10`))
            await doc('soDongSoDoanhThuHkd', async () => {
                const r: any[] = await sp.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "HkdRevenueEntry"`)
                return r[0]?.n ?? null
            })
            /* Đo 13/10: KENGISTORE có ~1.200 bút toán mà `date` KHÔNG phải YYYY-MM-DD ("Fri Aug ...") — mọi báo
             * cáo lọc theo khoảng ngày bỏ sót chúng. Đếm + mẫu để lần ra đường ghi. */
            await doc('ngayKhongChuan', async () => {
                const dem: any[] = await sp.$queryRawUnsafe(
                    `SELECT count(*)::int AS n, round(sum(amount)::numeric)::float AS tien FROM "JournalEntry" WHERE date !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'`)
                const theoLoai: any[] = await sp.$queryRawUnsafe(
                    `SELECT "referenceType" AS loai, "debitAccount" AS no, "creditAccount" AS co, count(*)::int AS n,
                            min("createdAt") AS "tuLuc", max("createdAt") AS "denLuc"
                       FROM "JournalEntry" WHERE date !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
                      GROUP BY 1, 2, 3 ORDER BY 4 DESC LIMIT 20`)
                const mau: any[] = await sp.$queryRawUnsafe(
                    `SELECT date, reference, "referenceType", description, "createdBy", "createdAt" FROM "JournalEntry"
                      WHERE date !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' ORDER BY "createdAt" DESC LIMIT 8`)
                return { ...dem[0], theoLoai, mau }
            })
            ra.push(muc)
        }
        res.json({ success: true, data: { tu, thang, cuaHang: ra } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── NGHIỆP VỤ ĐÃ GHI SỔ ĐỦ VẾ CHƯA (chỉ đọc) — GET /admin/do-du-but-toan?store=HUTI&thang=6 (13/10/2026) ───
 * Chủ shop hỏi "các nghiệp vụ ghi đã đủ hay chưa". Đếm theo CHỨNG TỪ, nối sang JournalEntry.reference theo đúng
 * khoá mà hàm ghi sổ dùng (autoJournal: SALE-/VAT-/DISC-/COGS-<số phiếu>; autoJournalPurchase: IMP-/IMPVAT-/
 * IMPPAY-/PAYSUP-<mã>-, EXP-/EXPVAT-<id>, RET-/RETVAT-/RETCOGS-<mã>; đảo: VOID-<ref>, REV-<ref>). Chia theo tháng
 * (giờ VN) × trạng thái để không gộp phiếu huỷ vào "thiếu". Giá vốn: chỉ đếm phiếu có dòng hàng mà giá vốn HIỆN
 * TẠI > 0 (lúc ghi có thể là 0 — xem như dấu hiệu, không phải kết luận). Đọc hỏng ghi `loi`, KHÔNG ra 0.
 * Doanh thu của phiếu trên sổ = SALE- + ADJ-SALE- còn sống (cột `dc`, 27/12/2026): cùng luật với hàm ghi bù
 * (autoJournal.dieuChinhDoanhThuConSong), không thì phiếu ghi bù ĐÚNG lại hiện thành «lệch». */
router.get('/do-du-but-toan', async (req: Request, res: Response) => {
    try {
        const thang = Math.max(1, Math.min(24, Number(req.query.thang) || 6))
        const chiMot = String(req.query.store || '').trim().toUpperCase()
        const moc = new Date()
        moc.setUTCDate(1)
        moc.setUTCHours(0, 0, 0, 0)
        moc.setUTCMonth(moc.getUTCMonth() - (thang - 1))
        const tu = moc.toISOString()
        const KY = (cot: string) => `to_char((${cot} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM')`

        const ds = await prisma.store.findMany({ where: { status: 'active' }, select: { code: true, schema: true } })
        const ra: any[] = []
        for (const st of ds) {
            if (chiMot && String(st.code).toUpperCase() !== chiMot) continue
            const sp: any = getStorePrisma(st.schema)
            const muc: any = { cuaHang: st.code }
            const doc = async (ten: string, f: () => Promise<any>) => {
                try { muc[ten] = await f() } catch (e: any) { muc[ten] = { loi: String(e?.message || e).slice(0, 200) } }
            }
            await doc('loaiHinh', async () => {
                const r: any[] = await sp.$queryRawUnsafe(`SELECT "businessType" FROM "StoreSettings" LIMIT 1`)
                return r[0]?.businessType ?? null
            })
            await doc('ban', () => sp.$queryRawUnsafe(
                `WITH t AS (
                    SELECT t.id, t."receiptNumber" AS rn, t.status, ${KY('t."createdAt"')} AS ky,
                           COALESCE(NULLIF(t.subtotal, 0), t.total - COALESCE(t.tax, 0)) AS dt,
                           COALESCE(t.tax, 0) AS thue, COALESCE(t.discount, 0) AS gg,
                           COALESCE((SELECT CASE WHEN a."creditAccount" LIKE '511%' THEN a.amount WHEN a."debitAccount" LIKE '511%' THEN -a.amount END
                                       FROM "JournalEntry" a WHERE a.reference = 'ADJ-SALE-' || t."receiptNumber"
                                        AND NOT EXISTS (SELECT 1 FROM "JournalEntry" x
                                             WHERE x.reference IN ('REV-ADJ-SALE-' || t."receiptNumber", 'VOID-ADJ-SALE-' || t."receiptNumber"))), 0) AS dc
                      FROM "Transaction" t WHERE t."createdAt" >= $1::timestamp)
                 SELECT t.ky, t.status, count(*)::int AS so,
                        count(*) FILTER (WHERE t.dt > 0 AND s.id IS NULL)::int AS "thieuDoanhThu",
                        round(COALESCE(sum(t.dt - t.dc) FILTER (WHERE t.dt > 0 AND s.id IS NULL), 0)::numeric)::float AS "tienThieuDoanhThu",
                        count(*) FILTER (WHERE t.thue > 0 AND v.id IS NULL)::int AS "thieuThue",
                        count(*) FILTER (WHERE t.gg > 0 AND d.id IS NULL)::int AS "thieuGiamGia",
                        count(*) FILTER (WHERE c.id IS NULL AND EXISTS (
                            SELECT 1 FROM "TransactionItem" ti JOIN "Product" p ON p.id = ti."productId"
                             WHERE ti."transactionId" = t.id AND p."costPrice" > 0))::int AS "thieuGiaVon",
                        count(*) FILTER (WHERE s.id IS NOT NULL AND abs(s.amount + t.dc - t.dt) > 1)::int AS "lechDoanhThu",
                        round(COALESCE(sum(s.amount + t.dc - t.dt) FILTER (WHERE s.id IS NOT NULL AND abs(s.amount + t.dc - t.dt) > 1), 0)::numeric)::float AS "tienLechDoanhThu",
                        count(*) FILTER (WHERE v.id IS NOT NULL AND abs(v.amount - t.thue) > 1)::int AS "lechThue",
                        count(*) FILTER (WHERE s.id IS NOT NULL AND dao.id IS NULL)::int AS "coDoanhThuChuaDao",
                        count(*) FILTER (WHERE adj.id IS NOT NULL)::int AS "coDieuChinh"
                   FROM t
                   LEFT JOIN "JournalEntry" s ON s.reference = 'SALE-' || t.rn
                   LEFT JOIN "JournalEntry" v ON v.reference = 'VAT-' || t.rn
                   LEFT JOIN "JournalEntry" d ON d.reference = 'DISC-' || t.rn
                   LEFT JOIN "JournalEntry" c ON c.reference = 'COGS-' || t.rn
                   LEFT JOIN "JournalEntry" dao ON dao.reference IN ('VOID-SALE-' || t.rn, 'REV-SALE-' || t.rn)
                   LEFT JOIN "JournalEntry" adj ON adj.reference = 'ADJ-SALE-' || t.rn
                  GROUP BY 1, 2 ORDER BY 1, 2`, tu))
            await doc('nhap', () => sp.$queryRawUnsafe(
                `SELECT ${KY('r."createdAt"')} AS ky, r.status, count(*)::int AS so,
                        count(*) FILTER (WHERE i.id IS NULL)::int AS "thieuNhapKho",
                        round(COALESCE(sum(r."totalCost") FILTER (WHERE i.id IS NULL), 0)::numeric)::float AS "tienThieuNhapKho",
                        count(*) FILTER (WHERE r."hasVatInvoice" AND COALESCE(r."vatAmount", 0) > 0 AND iv.id IS NULL)::int AS "thieuThueVao",
                        count(*) FILTER (WHERE NOT r."hasVatInvoice" AND COALESCE(r."vatAmount", 0) > 0)::int AS "coThueMaKhongHoaDon",
                        count(*) FILTER (WHERE COALESCE(r."paidAmount", 0) > 0 AND NOT EXISTS (
                            SELECT 1 FROM "JournalEntry" j WHERE j.reference = 'IMPPAY-' || r.code OR j.reference LIKE 'PAYSUP-' || r.code || '-%'))::int AS "daTraMaChuaGhiTra",
                        count(*) FILTER (WHERE i.id IS NOT NULL AND dao.id IS NULL)::int AS "coNhapKhoChuaDao"
                   FROM "ImportReceipt" r
                   LEFT JOIN "JournalEntry" i ON i.reference = 'IMP-' || r.code
                   LEFT JOIN "JournalEntry" iv ON iv.reference = 'IMPVAT-' || r.code
                   LEFT JOIN "JournalEntry" dao ON dao.reference = 'VOID-IMP-' || r.code
                  WHERE r."createdAt" >= $1::timestamp
                  GROUP BY 1, 2 ORDER BY 1, 2`, tu))
            await doc('chi', () => sp.$queryRawUnsafe(
                `SELECT ${KY('e."createdAt"')} AS ky, e.status, e.category, count(*)::int AS so,
                        round(sum(e.amount)::numeric)::float AS tien,
                        count(*) FILTER (WHERE x.id IS NULL)::int AS "thieuChiPhi",
                        round(COALESCE(sum(e.amount) FILTER (WHERE x.id IS NULL), 0)::numeric)::float AS "tienThieuChiPhi",
                        count(*) FILTER (WHERE COALESCE(e."vatAmount", 0) > 0 AND xv.id IS NULL)::int AS "thieuThueVao",
                        count(*) FILTER (WHERE x.id IS NOT NULL AND dao.id IS NULL)::int AS "coChiPhiChuaDao"
                   FROM "Expense" e
                   LEFT JOIN "JournalEntry" x ON x.reference = 'EXP-' || e.id
                   LEFT JOIN "JournalEntry" xv ON xv.reference = 'EXPVAT-' || e.id
                   LEFT JOIN "JournalEntry" dao ON dao.reference = 'VOID-EXP-' || e.id
                  WHERE e."createdAt" >= $1::timestamp
                  GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`, tu))
            await doc('traHang', () => sp.$queryRawUnsafe(
                `SELECT ${KY('r."createdAt"')} AS ky, r.status, count(*)::int AS so,
                        round(sum(r."totalRefund")::numeric)::float AS "tienTra",
                        count(*) FILTER (WHERE x.id IS NULL)::int AS "thieuTraHang",
                        round(COALESCE(sum(r."totalRefund") FILTER (WHERE x.id IS NULL), 0)::numeric)::float AS "tienThieuTraHang",
                        count(*) FILTER (WHERE xv.id IS NULL)::int AS "khongCoThueTra",
                        count(*) FILTER (WHERE xc.id IS NULL)::int AS "khongCoGiaVonTra"
                   FROM "ReturnOrder" r
                   LEFT JOIN "JournalEntry" x ON x.reference = 'RET-' || r.code
                   LEFT JOIN "JournalEntry" xv ON xv.reference = 'RETVAT-' || r.code
                   LEFT JOIN "JournalEntry" xc ON xc.reference = 'RETCOGS-' || r.code
                  WHERE r."createdAt" >= $1::timestamp
                  GROUP BY 1, 2 ORDER BY 1, 2`, tu))
            await doc('congNoKhach', async () => {
                const phieu: any[] = await sp.$queryRawUnsafe(
                    `SELECT ${KY('"createdAt"')} AS ky, type, count(*)::int AS so, round(sum(amount)::numeric)::float AS tien
                       FROM "DebtEntry" WHERE "createdAt" >= $1::timestamp GROUP BY 1, 2 ORDER BY 1, 2`, tu)
                const but: any[] = await sp.$queryRawUnsafe(
                    `SELECT ${KY('"createdAt"')} AS ky,
                            CASE WHEN reference LIKE 'COLLECT-DEBT-%' THEN 'COLLECT-DEBT' WHEN reference LIKE 'COLLECT-CUST-%' THEN 'COLLECT-CUST'
                                 WHEN reference LIKE 'COLLECT-CR-%' THEN 'COLLECT-CR' ELSE 'COLLECT-<so phieu>' END AS loai,
                            count(*)::int AS so, round(sum(amount)::numeric)::float AS tien
                       FROM "JournalEntry" WHERE reference LIKE 'COLLECT-%' AND "createdAt" >= $1::timestamp
                      GROUP BY 1, 2 ORDER BY 1, 2`, tu)
                return { phieuCongNo: phieu, butToanThu: but }
            })
            /* Lượt "Đồng bộ bút toán" (/tax/auto-journal) từng tự chạy mỗi lần mở trang Thuế (bỏ 14/10/2026): bịa lương
             * PAY- từ User.salary cho cả năm, khấu hao DEP- tháng chưa tới / trùng khoá trang TSCĐ. Đếm phần còn trên sổ. */
            await doc('dongBoTuDong', () => sp.$queryRawUnsafe(
                `SELECT CASE WHEN reference LIKE 'PAY-%' THEN 'PAY' WHEN reference LIKE 'BH-%' THEN 'BH'
                             WHEN reference ~ '^DEP-.+-[0-9]{4}-[0-9]{2}$' THEN 'DEP-dongbo' WHEN reference LIKE 'DEP-%' THEN 'DEP-trangTSCD'
                             ELSE coalesce("referenceType", '?') END AS loai,
                        (date > to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')) AS "tuongLai",
                        count(*)::int AS so, round(sum(amount)::numeric)::float AS tien, min(date) AS "tuNgay", max(date) AS "denNgay"
                   FROM "JournalEntry" WHERE "referenceType" IN ('payroll', 'depreciation') OR date > to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')
                  GROUP BY 1, 2 ORDER BY 1, 2`))
            await doc('butToanTheoLoai', () => sp.$queryRawUnsafe(
                `SELECT ${KY('"createdAt"')} AS ky, "referenceType" AS loai, count(*)::int AS so, round(sum(amount)::numeric)::float AS tien
                   FROM "JournalEntry" WHERE "createdAt" >= $1::timestamp GROUP BY 1, 2 ORDER BY 1, 2`, tu))
            ra.push(muc)
        }
        res.json({ success: true, data: { tu, thang, cuaHang: ra } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * SOÁT TỰ ĐỘNG HOÁ MARKETING — GET /admin/mkt-chan-doan?store=HUTI&ngay=7  (06/10/2026)
 *
 * "4 tác vụ soạn 3 bài mà mỗi ngày chỉ lên 5–6 bài?" — máy dev không vào thẳng DB prod được,
 * nên cần một chỗ đọc: tác vụ AI (tự duyệt? khung giờ?), từng lượt chạy (gọi công cụ nào,
 * thành/hỏng, lỗi gì), số bài soạn / duyệt / lượt đăng theo NGÀY VN, khung giờ thương hiệu.
 * CHỈ ĐỌC. Không trả chữ bài, không trả tham số lời gọi công cụ, không trả token.
 */
router.get('/mkt-chan-doan', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '').trim()
        const ngay = Math.min(Math.max(Number(req.query.ngay) || 7, 1), 30)
        const st = await prisma.store.findFirst({ where: { code }, select: { code: true, schema: true } })
        if (!st) { res.status(404).json({ success: false, error: 'Không có cửa hàng này' }); return }
        const sp: any = getStorePrisma(st.schema)
        const tu = new Date(Date.now() - ngay * 86400_000)
        const ngayVN = (d: any) => (d ? new Date(new Date(d).getTime() + 7 * 3600_000).toISOString().slice(0, 10) : 'chưa')
        const dem = (o: Record<string, any>, k: string, them = 1) => { o[k] = (o[k] || 0) + them }

        const thuongHieu = await sp.mktBrand.findMany({ where: { archivedAt: null }, select: { id: true, name: true, aiAutoApprove: true, postSlots: true } })
        const kenh = await sp.mktAccount.findMany({ select: { id: true, brandId: true, platform: true, name: true, status: true } })
        const jobs = await sp.aiAgentJob.findMany({ select: { id: true, name: true, enabled: true, scheduleKind: true, atHour: true, atMinute: true, maxSteps: true, allowedTools: true, prompt: true, nextRunAt: true, lastRunAt: true, createdAt: true } })
        const tenJob = new Map(jobs.map((j: any) => [j.id, j.name]))
        const runs = await sp.aiAgentRun.findMany({
            where: { startedAt: { gte: tu } }, orderBy: { startedAt: 'desc' }, take: 300,
            select: { jobId: true, startedAt: true, finishedAt: true, status: true, steps: true, chamTran: true, errorMessage: true, toolCalls: true, trigger: true },
        })
        const bai = await sp.mktContent.findMany({ where: { createdAt: { gte: tu } }, select: { brandId: true, createdAt: true, status: true, source: true, approvedBy: true, approvedRevision: true, revision: true } })
        const luot = await sp.mktPublication.findMany({
            where: { OR: [{ scheduledAt: { gte: tu } }, { createdAt: { gte: tu } }] },
            select: { accountId: true, status: true, scheduledAt: true, sentAt: true, errorCode: true },
        })

        const baiTheoNgay: Record<string, any> = {}
        for (const b of bai) {
            const n = (baiTheoNgay[ngayVN(b.createdAt)] ||= { tong: 0, ai: 0, aiTuDuyet: 0, trangThai: {} })
            n.tong++
            if (b.source === 'ai') n.ai++
            if (b.approvedBy === 'ai:tu-duyet') n.aiTuDuyet++
            dem(n.trangThai, b.status)
        }
        const luotTheoNgay: Record<string, any> = {}
        for (const l of luot) dem((luotTheoNgay[ngayVN(l.scheduledAt)] ||= {}), l.status)

        res.json({
            success: true,
            data: {
                store: st.code, ngay,
                thuongHieu, kenh,
                tacVu: jobs.map((j: any) => {
                    let cho: string[] = []
                    try { cho = JSON.parse(j.allowedTools || '[]') } catch { /* rỗng */ }
                    return {
                        id: j.id, ten: j.name, bat: j.enabled, lich: j.scheduleKind === 'daily' ? `${j.atHour}:${String(j.atMinute).padStart(2, '0')}` : j.scheduleKind,
                        maxSteps: j.maxSteps, tuDuyet: cho.includes('mkt_duyet_noi_dung'),
                        soBai: Number((String(j.prompt).match(/Soạn (\d+) bài MỚI/) || [])[1]) || null,
                        khungGio: (String(j.prompt).match(/khungGio="([^"]*)"/) || [])[1] || null,
                        thuongHieu: (String(j.prompt).match(/thuongHieu="([^"]*)"/) || [])[1] || null,
                        nextRunAt: j.nextRunAt, lastRunAt: j.lastRunAt, taoLuc: j.createdAt,
                    }
                }),
                luotChay: runs.map((r: any) => {
                    let tc: any[] = []
                    try { tc = JSON.parse(r.toolCalls || '[]') } catch { /* rỗng */ }
                    const cong: Record<string, number> = {}
                    for (const t of tc) dem(cong, `${t.name}${t.ok ? '' : ' ✗'}`)
                    return {
                        tacVu: tenJob.get(r.jobId) || r.jobId, luc: r.startedAt,
                        giay: r.finishedAt ? Math.round((+new Date(r.finishedAt) - +new Date(r.startedAt)) / 1000) : null,
                        trangThai: r.status, buoc: r.steps, chamTran: r.chamTran, kichHoat: r.trigger,
                        loi: r.errorMessage ? String(r.errorMessage).slice(0, 300) : undefined,
                        cong, loiCong: tc.filter(t => !t.ok).map(t => `${t.name}: ${String(t.error || '').slice(0, 200)}`).slice(0, 8),
                    }
                }),
                baiTheoNgay, luotTheoNgay,
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── ĐO NHẮC XÁC NHẬN BẰNG CHỨNG TIKTOK (chỉ đọc, 09/10/2026) ───────────────────
 * GET /admin/do-nhac-bang-chung-tiktok?storeCode=  — từng vụ TikTok có mốc 24 giờ: bắt đầu, hạn, đã
 * bấm OK chưa, sàn đã phân xử chưa, có đang phải nhắc không; + tin nhắc gần nhất. Không ghi gì. */
router.get('/do-nhac-bang-chung-tiktok', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const { mocXacNhanBangChung, canNhacXacNhan } = await import('../lib/bangChungTikTok')
        const ds: any[] = await sp.returnOrder.findMany({
            where: { code: { startsWith: 'RTN-TT-' }, OR: [{ notes: { contains: '[Từ chối TikTok]' } }, { notes: { contains: '[Tranh chấp TikTok]' } }] },
            select: { code: true, status: true, notes: true, updatedAt: true }, orderBy: { updatedAt: 'desc' }, take: 50,
        })
        const now = new Date()
        const vu = ds.map(p => {
            const m = mocXacNhanBangChung(p.notes)
            const c = canNhacXacNhan(p.notes, now)
            return {
                ma: p.code, trangThai: p.status, batDau: m?.batDau ?? null, hetHan: m?.hetHan ?? null, nguon: m?.nguon ?? null,
                daXacNhan: m?.daXacNhan ?? null, daKetThuc: m?.daKetThuc ?? null, dangNhac: !!c, conPhut: c?.conPhut ?? null,
                dongMoc: String(p.notes || '').split(/\r?\n/).filter((d: string) => /^\[(Từ chối TikTok|Tranh chấp TikTok|Đã xác nhận bằng chứng TikTok)\]/.test(d.trim())).slice(-4),
            }
        })
        const tin = await sp.notification.findMany({
            where: { type: 'dispute_result', OR: [{ message: { contains: '[nhac-bc-tt:' } }, { message: { contains: '[het-bc-tt:' } }] },
            select: { title: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 5,
        }).catch(() => [])
        res.json({ success: true, data: { soVu: vu.length, dangNhac: vu.filter(v => v.dangNhac).length, vu, tinGanNhat: tin } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * ĐO VỤ TIKTOK ĐÃ KHIẾU NẠI (chỉ đọc, 09/10/2026) — GET /admin/do-vu-tiktok-da-khieu-nai?storeCode=&n=10
 * Chủ shop: "với tiktok sau khi khiếu nại thì trong vòng 24 giờ nó bắt xác nhận đã đủ bằng chứng".
 * Trước khi làm nhắc mỗi giờ: nhìn dữ liệu THẬT của các vụ đã từ chối/khiếu nại — chuỗi trạng thái
 * sau đó, `seller_next_action_response` (việc người bán phải làm + hạn), `arbitration_status`, lịch sử.
 * Phiếu: ghi chú có "[Từ chối TikTok]" hoặc trạng thái gốc REJECT; mới nhất trước. */
router.get('/do-vu-tiktok-da-khieu-nai', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const n = Math.min(20, Math.max(1, parseInt(String(req.query.n || '10'), 10) || 10))
        const store = await prisma.store.findFirst({ where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const phieu: any[] = await sp.returnOrder.findMany({
            where: {
                code: { startsWith: 'RTN-TT-' },
                OR: [{ notes: { contains: '[Từ chối TikTok]' } }, { notes: { contains: 'REJECT' } }, { status: 'rejected' }],
            },
            select: { id: true, code: true, status: true, notes: true, channelId: true, createdAt: true, updatedAt: true },
            orderBy: { updatedAt: 'desc' }, take: n,
        })
        const nhatKy = phieu.length ? await sp.auditLog.findMany({
            where: { action: 'reject_return_tiktok', entityId: { in: phieu.map(p => p.id) } },
            select: { entityId: true, createdAt: true, userName: true }, orderBy: { createdAt: 'asc' },
        }).catch(() => []) : []
        const { TikTokService } = await import('../services/platforms/tiktok')
        const svc = new Map<string, any>()
        const ra: any[] = []
        for (const p of phieu) {
            const rid = String(p.code).replace(/^RTN-TT-/, '')
            const mot: any = {
                ma: p.code, trangThai: p.status, capNhat: p.updatedAt,
                ghiChuCuoi: String(p.notes || '').split(/\r?\n/).filter((d: string) => /^\[(TikTok|Từ chối TikTok|Khiếu nại|Nhận hàng hoàn)\]/.test(d.trim())).slice(-8),
                tuChoiQuaApp: nhatKy.filter((a: any) => a.entityId === p.id).map((a: any) => ({ luc: a.createdAt, nguoi: a.userName })),
            }
            if (p.channelId) {
                if (!svc.has(p.channelId)) {
                    const c = await sp.onlineChannel.findUnique({ where: { id: p.channelId } })
                    svc.set(p.channelId, c ? new TikTokService({
                        apiKey: c.apiKey || '', apiSecret: c.apiSecret || '',
                        accessToken: c.accessToken || undefined, refreshToken: c.refreshToken || undefined, shopId: c.shopId || undefined,
                    }) : null)
                }
                const k = svc.get(p.channelId)
                if (k) {
                    try {
                        const s = await k.goiTho('POST', '/return_refund/202309/returns/search', { page_size: '1' }, { return_ids: [rid] })
                        const r = s?.data?.return_orders?.[0]
                        mot.tiktok = r ? {
                            return_status: r.return_status, return_type: r.return_type, arbitration_status: r.arbitration_status,
                            seller_next_action_response: r.seller_next_action_response, update_time: r.update_time,
                            khoa: Object.keys(r).sort().join(','),
                        } : { code: s?.code, message: s?.message }
                    } catch (e: any) { mot.tiktok = { loi: String(e?.message || e).slice(0, 200) } }
                    try {
                        const h = await k.goiTho('GET', `/return_refund/202309/returns/${rid}/records`, { locale: 'vi-VN' })
                        mot.lichSu = h?.code === 0
                            ? (h.data?.records || []).slice(0, 10).map((x: any) => ({ role: x.role, event: x.event, desc: x.description || x.note, time: x.create_time }))
                            : { code: h?.code, message: h?.message }
                    } catch (e: any) { mot.lichSu = { loi: String(e?.message || e).slice(0, 200) } }
                }
            }
            ra.push(mot)
        }
        res.json({ success: true, data: { soPhieu: phieu.length, ra } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * ĐO KHIẾU NẠI TIKTOK — GET /admin/do-khieu-nai-tiktok?storeCode=&returnId=a,b
 *
 * 11/09/2026 chủ shop: "làm tương tự với tiktok" (form lý do + ảnh bằng chứng như
 * Shopee). Code cũ rejectReturn lấy BỪA lý do đầu tiên (reasons[0]) và không gửi
 * ảnh. Trước khi viết lại, nhìn dữ liệu THẬT: TikTok trả những lý do nào, có kèm
 * yêu cầu bằng chứng không, vụ đang ở trạng thái gì. CHỈ ĐỌC (reject_reasons,
 * returns/search, returns/{id}/records). Kênh lấy THEO PHIẾU TRẢ — bẫy findFirst.
 */
router.get('/do-khieu-nai-tiktok', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const chiDinh = String(req.query.returnId || '').split(',').map(s => s.trim()).filter(Boolean)
        const store = await prisma.store.findFirst({ where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)

        const tongCho = await sp.returnOrder.count({ where: { code: { startsWith: 'RTN-TT-' }, status: 'pending' } })
        // ?phieuId= : mã phiếu TRONG DB (log prod ghi đường /returns/<phieuId>/…).
        const phieuId = String(req.query.phieuId || '').trim()
        const phieu: any[] = phieuId
            ? await sp.returnOrder.findMany({ where: { id: phieuId } })
            : chiDinh.length
                ? await sp.returnOrder.findMany({ where: { code: { in: chiDinh.map(x => `RTN-TT-${x}`) } } })
                : await sp.returnOrder.findMany({ where: { code: { startsWith: 'RTN-TT-' }, status: 'pending' }, orderBy: { createdAt: 'desc' }, take: 4 })

        const { TikTokService } = await import('../services/platforms/tiktok')
        const svcTheoKenh = new Map<string, any>()
        const theoVu: any[] = []
        for (const p of phieu) {
            const rid = String(p.code).replace(/^RTN-TT-/, '')
            const mot: any = { returnId: rid, trangThaiPhieu: p.status, ngay: p.createdAt }
            if (!p.channelId) { mot.loi = 'phiếu chưa có channelId'; theoVu.push(mot); continue }
            if (!svcTheoKenh.has(p.channelId)) {
                const c = await sp.onlineChannel.findUnique({ where: { id: p.channelId } })
                svcTheoKenh.set(p.channelId, c ? {
                    ten: c.name, nen: c.platform,
                    svc: new TikTokService({
                        apiKey: c.apiKey || '', apiSecret: c.apiSecret || '',
                        accessToken: c.accessToken || undefined, refreshToken: c.refreshToken || undefined,
                        shopId: c.shopId || undefined,
                    }),
                } : null)
            }
            const k = svcTheoKenh.get(p.channelId)
            if (!k) { mot.loi = 'không thấy kênh'; theoVu.push(mot); continue }
            mot.kenh = `${k.ten} (${k.nen})`
            const tom = (x: any) => JSON.parse(JSON.stringify(x ?? null).slice(0, 6000) || 'null')
            try { mot.reject_reasons = await k.svc.goiTho('GET', '/return_refund/202309/reject_reasons', { return_or_cancel_id: rid, locale: 'vi-VN' }) }
            catch (e: any) { mot.reject_reasons = { loi: String(e?.message || e).slice(0, 200) } }
            try {
                const s = await k.svc.goiTho('POST', '/return_refund/202309/returns/search', { page_size: '1' }, { return_ids: [rid] })
                const r = s?.data?.return_orders?.[0]
                mot.chiTiet = r ? {
                    tatCaKhoa: Object.keys(r).sort().join(','),
                    return_status: r.return_status, return_type: r.return_type, return_reason: r.return_reason,
                    return_reason_text: r.return_reason_text, seller_next_action_response: r.seller_next_action_response,
                    arbitration_status: r.arbitration_status, can_buyer_keep_item: r.can_buyer_keep_item,
                } : { code: s?.code, message: s?.message }
            } catch (e: any) { mot.chiTiet = { loi: String(e?.message || e).slice(0, 200) } }
            try {
                const h = await k.svc.goiTho('GET', `/return_refund/202309/returns/${rid}/records`, { locale: 'vi-VN' })
                mot.lichSu = h?.code === 0 ? tom((h.data?.records || []).slice(0, 6)) : { code: h?.code, message: h?.message }
            } catch (e: any) { mot.lichSu = { loi: String(e?.message || e).slice(0, 200) } }
            // Bản ghi vụ NGUYÊN (cắt 4KB) — tìm dấu hiệu "Hoàn tiền nhanh" (Speedy Refund):
            // 11/09 chủ shop bấm từ chối kiện hàng, TikTok trả 25011025 "covered by Speedy Refund".
            try {
                const s = await k.svc.goiTho('POST', '/return_refund/202309/returns/search', { page_size: '1' }, { return_ids: [rid] })
                mot.banGhiTho = tom(s?.data?.return_orders?.[0] ?? { code: s?.code, message: s?.message })
            } catch (e: any) { mot.banGhiTho = { loi: String(e?.message || e).slice(0, 200) } }
            // Get Review Decision 202606: TỪNG quyết định được/không được làm + lý do cấm
            // (ineligible_code/_reason) — biết trước thì màn hình khoá từ đầu, khỏi bấm rồi lỗi.
            // Cần seller_id: thử id của shop (getAuthorizedShops, khớp cipher của kênh).
            try {
                if (!k.sellerId) {
                    const shops = await k.svc.getAuthorizedShops()
                    const c = await sp.onlineChannel.findUnique({ where: { id: p.channelId }, select: { shopId: true } })
                    k.sellerId = String(shops.find((x: any) => x?.cipher === c?.shopId)?.id || '')
                }
                mot.sellerIdDung = k.sellerId || null
                if (k.sellerId) {
                    const d = await k.svc.goiTho('GET', '/return_refund/202606/review_decision', { seller_id: k.sellerId, return_or_cancel_id: rid, locale: 'vi-VN' })
                    mot.review_decision = tom(d)
                } else {
                    mot.review_decision = { loi: 'không khớp được shop theo cipher' }
                }
            } catch (e: any) { mot.review_decision = { loi: String(e?.message || e).slice(0, 200) } }
            theoVu.push(mot)
        }
        res.json({ success: true, data: { tongPhieuTikTokCho: tongCho, theoVu } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * ĐO MÃ CON / COMBO TRONG ĐƠN ĐÃ LẤY — GET /admin/do-ma-con-combo?storeCode=&soNgay=60
 *
 * Packing list 11/09/2026 quy mã con → mã mẹ, bung combo. Hai ngày gần nhất đo ra 0 dòng
 * quy đổi ⇒ luật chưa được dữ liệu thật thử. Bộ này đếm cửa hàng có bao nhiêu mã con /
 * combo / ánh xạ-combo, và NGÀY nào có đơn đã lấy hàng dính chúng — để kiểm đúng ngày đó.
 * CHỈ ĐỌC.
 */
router.get('/do-ma-con-combo', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const soNgay = Math.min(120, Math.max(1, parseInt(String(req.query.soNgay || '60'), 10) || 60))
        const store = await prisma.store.findFirst({ where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)

        const maCon: any[] = await sp.product.findMany({ where: { mergedIntoId: { not: null } }, select: { id: true, sku: true, mergedIntoId: true, mergedRate: true } })
        const maCombo: any[] = await sp.product.findMany({ where: { bundleId: { not: null } }, select: { id: true, sku: true, bundleId: true } })
        const axCombo: any[] = await sp.skuMapping.findMany({ where: { bundleId: { not: null } }, select: { platformSku: true, platform: true, bundleId: true } })

        const idCon = new Set(maCon.map(p => p.id)), idCombo = new Set(maCombo.map(p => p.id))
        const skuAx = new Set(axCombo.map(m => String(m.platformSku).toLowerCase()))
        const skuCon = new Set(maCon.map(p => String(p.sku).toLowerCase()))
        const skuCb = new Set(maCombo.map(p => String(p.sku).toLowerCase()))

        const tu = new Date(Date.now() - soNgay * 86400_000)
        const dong: any[] = await sp.onlineOrderItem.findMany({
            where: { onlineOrder: { shippedAt: { gte: tu } } },
            select: { sku: true, productId: true, quantity: true, onlineOrder: { select: { shippedAt: true, orderNumber: true } } },
            take: 30000,
        })
        const theoNgay: Record<string, { maCon: number; combo: number }> = {}
        const mau: any[] = []
        for (const d of dong) {
            const s = String(d.sku || '').trim().toLowerCase()
            const laCon = (d.productId && idCon.has(d.productId)) || (!!s && skuCon.has(s))
            const laCb = (d.productId && idCombo.has(d.productId)) || (!!s && (skuCb.has(s) || skuAx.has(s)))
            if (!laCon && !laCb) continue
            const ngay = new Date(d.onlineOrder.shippedAt).toLocaleDateString('sv-SE', { timeZone: 'Asia/Ho_Chi_Minh' })
            theoNgay[ngay] = theoNgay[ngay] || { maCon: 0, combo: 0 }
            if (laCb) theoNgay[ngay].combo++; else theoNgay[ngay].maCon++
            if (mau.length < 12) mau.push({ ngay, don: d.onlineOrder.orderNumber, sku: d.sku, sl: d.quantity, loai: laCb ? 'combo' : 'ma-con' })
        }
        // ?thuSku=A,B : phân giải thẳng từng mã (2 đơn vị) bằng CHÍNH bộ phân giải của packing list.
        const thu: any[] = []
        const thuSku = String(req.query.thuSku || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 5)
        if (thuSku.length) {
            const { thuPhanGiai } = await import('../lib/packingList')
            for (const s of thuSku) thu.push({ sku: s, soLuongSan: 2, ra: await thuPhanGiai(sp, { sku: s, quantity: 2 }) })
        }

        res.json({
            success: true,
            data: {
                thu,
                soMaCon: maCon.length, soMaCombo: maCombo.length, soAnhXaCombo: axCombo.length,
                maConMau: maCon.slice(0, 8), soDongDaQuet: dong.length, soNgay,
                ngayCoQuyDoi: Object.entries(theoNgay).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 20),
                mau,
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * THỬ TẢI ẢNH LÊN TIKTOK — POST /admin/thu-anh-tiktok { storeCode, returnId, anhUrl }
 *
 * Phần CHƯA từng chạy thật của luồng từ chối TikTok: Upload Product Image (multipart,
 * trường `data`, chữ ký không gồm thân, KHÔNG shop_cipher). Ảnh lên kho ảnh TikTok,
 * CHƯA gắn vào vụ nào — vô hại như convert_image bên Shopee. Không gọi lệnh từ chối.
 * Kênh lấy THEO PHIẾU RTN-TT-<returnId>.
 */
router.post('/thu-anh-tiktok', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const storeCode = String(b.storeCode || 'KENGISTORE').trim()
        const returnId = String(b.returnId || '').trim()
        const anhUrl = String(b.anhUrl || 'https://kengi.vn/logo.png')
        if (!returnId) { res.status(400).json({ success: false, error: 'Cần returnId (để lấy đúng kênh)' }); return }
        if (!/^https:\/\//i.test(anhUrl)) { res.status(400).json({ success: false, error: 'anhUrl phải là https' }); return }
        const store = await prisma.store.findFirst({ where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const phieu = await sp.returnOrder.findFirst({ where: { code: `RTN-TT-${returnId}` }, select: { channelId: true } })
        if (!phieu?.channelId) { res.status(404).json({ success: false, error: 'Không thấy phiếu RTN-TT- hoặc phiếu chưa có kênh' }); return }
        const c = await sp.onlineChannel.findUnique({ where: { id: phieu.channelId } })
        if (!c || c.platform !== 'tiktok') { res.status(400).json({ success: false, error: 'Kênh không phải TikTok' }); return }

        const rr = await fetch(anhUrl)
        if (!rr.ok) { res.status(400).json({ success: false, error: `Tải anhUrl hỏng: HTTP ${rr.status}` }); return }
        const bytes = new Uint8Array(await rr.arrayBuffer())
        const ten = anhUrl.split('?')[0].split('/').pop() || 'thu.png'
        const kieu = /\.png$/i.test(ten) ? 'image/png' : 'image/jpeg'

        const { TikTokService } = await import('../services/platforms/tiktok')
        const svc = new TikTokService({
            apiKey: c.apiKey || '', apiSecret: c.apiSecret || '',
            accessToken: c.accessToken || undefined, refreshToken: c.refreshToken || undefined,
            shopId: c.shopId || undefined,
        })
        let kq: any = null, loi: string | null = null
        try { kq = await svc.taiAnhBangChung(bytes, ten, kieu) }
        catch (e: any) { loi = String(e?.message || e).slice(0, 400) }
        res.json({ success: true, data: { kenh: c.name, cyKB: Math.round(bytes.length / 1024), kieu, ketQua: kq, loi } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * ĐO QUYỀN NHÓM KHIẾU NẠI SHOPEE — GET /admin/do-khieu-nai-shopee?storeCode=&channelId=
 *
 * Chủ shop 11/09/2026 muốn nộp bằng chứng (ảnh + ghi chú) cho vụ trả hàng thẳng
 * trong app thay vì sang seller center. Làm đủ sẽ phải sửa cả file trung chuyển
 * trên Tino (nó đóng cứng tên trường file là `part_content`, còn convert_image đòi
 * `upload_image`) — tức ba nơi phải deploy.
 *
 * Nên ĐO TRƯỚC thứ rẻ nhất mà rủi ro nhất: gian hàng có được gọi nhóm này không.
 * Hai đường CHỈ ĐỌC, không cần sửa gì: get_return_dispute_reason + query_proof.
 * Bài học Shopee Video: có API trong tài liệu KHÔNG có nghĩa shop mình gọi được.
 */
router.get('/do-khieu-nai-shopee', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const channelId = String(req.query.channelId || '').trim()
        const store = await prisma.store.findFirst({ where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)

        const ch = channelId
            ? await sp.onlineChannel.findUnique({ where: { id: channelId } })
            : await sp.onlineChannel.findFirst({ where: { platform: 'shopee', accessToken: { not: null } } })
        if (!ch || ch.platform !== 'shopee') { res.status(400).json({ success: false, error: 'Không có kênh Shopee đã kết nối' }); return }

        const { ShopeeService } = await import('../services/platforms/shopee')
        const svc = new ShopeeService({
            apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
            accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
            shopId: ch.shopId || undefined,
        })

        // Lấy vụ trả THẬT gần đây để thử — cửa sổ 14 ngày (get_return_list chặn >15).
        const ds = await svc.fetchReturns({ since: new Date(Date.now() - 14 * 86400_000) })
        const dsArr: any[] = Array.isArray(ds) ? ds : ((ds as any)?.items || [])
        const mau = dsArr.slice(0, 12).map((r: any) => ({
            return_sn: r.returnSn || r.return_sn || r.code, trangThai: r.status, maDon: r.orderSn || r.order_sn,
        }))
        const thu = mau.find(m => m.return_sn)?.return_sn

        let lyDo: any = null, bangChung: any = null
        if (thu) {
            try { lyDo = await svc.getReturnDisputeReasons(String(thu)) }
            catch (e: any) { lyDo = { loi: String(e?.message || e).slice(0, 220) } }
            try { bangChung = await svc.queryReturnProof(String(thu)) }
            catch (e: any) { bangChung = { loi: String(e?.message || e).slice(0, 220) } }
        }

        /* 11/09/2026 — chủ shop chỉ form Seller Center: mỗi LÝ DO khiếu nại đòi một
         * bộ ô bằng chứng riêng (hàng giả: hoá đơn GTGT, giấy uỷ quyền, đăng ký nhãn
         * hiệu…, mỗi ô ≤3 ảnh). Tài liệu nói get_return_dispute_reason trả đúng các ô
         * đó (evidence_module_list). Đo trên các vụ ĐANG TREO — vụ đã duyệt trả `{}`.
         * ?returnSn=a,b để chỉ định; mặc định lấy tối đa 4 vụ pending. TUẦN TỰ. */
        const chiDinh = String(req.query.returnSn || '').split(',').map(s => s.trim()).filter(Boolean)
        // ?phieuId= : mã phiếu TRONG DB (log prod ghi đường /returns/<phieuId>/…) → returnSn.
        const phieuId = String(req.query.phieuId || '').trim()
        if (phieuId) {
            const pp = await sp.returnOrder.findUnique({ where: { id: phieuId }, select: { code: true } })
            const sn = String(pp?.code || '').replace(/^RTN-SH-/, '')
            if (sn && !chiDinh.includes(sn)) chiDinh.unshift(sn)
        }
        const cacVu = (chiDinh.length ? chiDinh : mau.filter(m => m.trangThai === 'pending').map(m => String(m.return_sn))).slice(0, 4)
        /* Kênh PHẢI lấy theo chính phiếu trả. KENGISTORE có nhiều gian Shopee và
         * findFirst không orderBy bốc gian nào tuỳ lần (đo 11/09: lần Kengi Tools,
         * lần Kengi Electric) ⇒ "shop_and_return_not_matched" giả. */
        const svcTheoKenh = new Map<string, any>()
        const theoVu: any[] = []
        for (const sn of cacVu) {
            const mot: any = { return_sn: sn }
            let s: any = svc
            const phieu = await sp.returnOrder.findFirst({ where: { code: `RTN-SH-${sn}` }, select: { channelId: true } })
            if (phieu?.channelId) {
                if (!svcTheoKenh.has(phieu.channelId)) {
                    const c = await sp.onlineChannel.findUnique({ where: { id: phieu.channelId } })
                    svcTheoKenh.set(phieu.channelId, c ? {
                        ten: c.name,
                        svc: new ShopeeService({
                            apiKey: c.apiKey || '', apiSecret: c.apiSecret || '',
                            accessToken: c.accessToken || undefined, refreshToken: c.refreshToken || undefined,
                            shopId: c.shopId || undefined,
                        }),
                    } : null)
                }
                const k = svcTheoKenh.get(phieu.channelId)
                if (k) { s = k.svc; mot.kenh = k.ten }
            } else {
                mot.kenh = `(không thấy phiếu RTN-SH-${sn} trong DB — dùng tạm ${ch.name})`
            }
            try { mot.lyDo = await s.getReturnDisputeReasons(sn) }
            catch (e: any) { mot.lyDo = { loi: String(e?.message || e).slice(0, 220) } }
            try {
                const d = await s.getReturnDetailRaw(sn)
                mot.chiTiet = {
                    tatCaKhoa: Object.keys(d).sort().join(','),
                    status: d.status, reason: d.reason, text_reason: d.text_reason,
                    return_seller_due_date: d.return_seller_due_date,
                    seller_proof: d.seller_proof, seller_compensation: d.seller_compensation,
                    negotiation: d.negotiation, return_solution: d.return_solution,
                    return_refund_type: d.return_refund_type,
                }
            } catch (e: any) { mot.chiTiet = { loi: String(e?.message || e).slice(0, 220) } }
            theoVu.push(mot)
        }

        res.json({
            success: true,
            data: {
                kenh: ch.name, soVuTra14Ngay: dsArr.length, mau, thuTrenVu: thu || null,
                get_return_dispute_reason: lyDo,
                query_proof: bangChung,
                theoVu,
                yNghia: !thu
                    ? '14 ngày qua không có vụ trả nào ⇒ chưa thử được quyền; chờ có vụ hoặc nới cửa sổ.'
                    : 'Có `loi` chứa error_auth/no_permission ⇒ shop CHƯA được bật nhóm này, dừng, đừng viết thêm. '
                      + 'Trả về dữ liệu ⇒ gọi được, làm tiếp phần nộp ảnh (phải sửa file trung chuyển trên Tino).',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * ĐO PHIẾU TRẢ SHOPEE — GET /admin/do-phieu-tra-shopee?storeCode=&soLuong=
 *
 * Nút "Nộp bằng chứng" trên web tra kênh qua `ReturnOrder.channelId`; cột này được
 * điền LƯỜI (lúc mở danh sách trả hàng) nên phiếu cũ có thể còn trống ⇒ bấm nút sẽ
 * báo lỗi. Bộ này đếm trước xem bao nhiêu phiếu đủ điều kiện, thay vì để chủ shop
 * bấm rồi mới biết. CHỈ ĐỌC.
 */
/* ─── LẤY THÔNG TIN XUẤT HĐ CHO KHÁCH ĐÃ CÓ MST (09/10/2026) ────────────────────
 * Chủ shop: "mới lưu MST à, hãy get những thông tin hoá đơn với những người đã có MST".
 * POST /admin/bo-sung-mst-khach {storeCode, apply?, toiDa?}
 * Khách có MST hợp lệ mà thiếu tên đơn vị / địa chỉ xuất HĐ → hỏi Cục Thuế (lib/traMst, VietQR)
 * TUẦN TỰ, nghỉ 300ms sau mỗi lượt tra, điền CHỖ TRỐNG (không đè chữ đã có). Mặc định CHẠY THỬ
 * — vẫn tra thật để đếm được bao nhiêu MST ra tên; kết quả tra nằm bộ nhớ 24h nên lượt ghi thật
 * nhanh. Phân biệt "không có MST này" (Cục Thuế không biết) với "nguồn tra hỏng" (thử lại sau). */
router.post('/bo-sung-mst-khach', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const ma = String(b.storeCode || '').trim()
        const apply = b.apply === true
        const toiDa = Math.min(3000, Math.max(1, Number(b.toiDa) || 1000))
        const store = await prisma.store.findFirst({ where: { code: { equals: ma, mode: 'insensitive' } }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const { boSungTuMst, LoiTraMst } = await import('../lib/traMst')
        const t0 = Date.now()
        const ds = await sp.customer.findMany({
            where: { taxCode: { not: null } },
            select: { id: true, code: true, taxCode: true, invoiceType: true, invoiceCompanyName: true, invoiceAddress: true },
            orderBy: { code: 'asc' },
            take: toiDa,
        })
        const kq = { cheDo: apply ? 'GHI THẬT' : 'CHẠY THỬ — chưa ghi gì', coMst: ds.length, mstSaiKhuon: 0, daDu: 0, traRaTen: 0, khongCoMst: 0, nguonHong: 0, daGhi: 0, dungSom: false, chuaXet: 0, khoaGiay: null as number | null, mau: [] as any[], mauSaiKhuon: [] as string[], mauKhongCo: [] as string[], mauLoi: [] as string[], ms: 0 }
        // Ngân sách 10 phút (Cloud Run cắt ở 15'): MST không tồn tại mất ~15s/lượt. Hết giờ thì dừng,
        // báo số chưa xét — gọi lại là chạy tiếp (đã điền thì thành "đủ", không tra lại).
        const HET_GIO = t0 + 600_000
        const ngu = (ms: number) => new Promise(r => setTimeout(r, ms))
        // Nhịp tra (≥ 0,6s/lượt) nằm trong lib/traMst — vòng này chỉ lo chờ khi bị khoá.
        ngoai: for (let i = 0; i < ds.length; i++) {
            const kh = ds[i]
            if (Date.now() > HET_GIO) { kq.dungSom = true; kq.chuaXet = ds.length - i; break }
            for (let thu = 0; ; thu++) {
                const data: Record<string, any> = {}
                try {
                    const r = await boSungTuMst(kh, data, { timeoutMs: 15000 })
                    if (r === 'khong_mst') { kq.mstSaiKhuon++; if (kq.mauSaiKhuon.length < 12) kq.mauSaiKhuon.push(`${kh.code}: ${String(kh.taxCode).length} ký tự`); break }
                    if (r === 'du') { kq.daDu++; break }
                    kq.traRaTen++
                    if (kq.mau.length < 12) kq.mau.push({ ma: kh.code, truong: Object.keys(data) })
                    if (apply) { await sp.customer.update({ where: { id: kh.id }, data }); kq.daGhi++ }
                    break
                } catch (e: any) {
                    // VietQR khoá ngắn (Retry-After ≤ 5s) thì chờ rồi tra lại; khoá dài (10 phút) thì
                    // DỪNG và báo — gọi lại sau khi hết khoá là chạy tiếp (khách đã điền thành "đủ").
                    if (e instanceof LoiTraMst && e.ma === 'qua_tai') {
                        if ((e.choGiay ?? 999) <= 5 && thu < 3) { await ngu((e.choGiay ?? 1) * 1000 + 300); continue }
                        kq.dungSom = true; kq.chuaXet = ds.length - i; kq.khoaGiay = e.choGiay ?? null
                        break ngoai
                    }
                    if (e instanceof LoiTraMst && e.ma === 'khong_co') { kq.khongCoMst++; if (kq.mauKhongCo.length < 12) kq.mauKhongCo.push(kh.code) }
                    else { kq.nguonHong++; if (kq.mauLoi.length < 8) kq.mauLoi.push(`${kh.code}: ${String(e?.message || e).slice(0, 140)}`) }
                    break
                }
            }
        }
        kq.ms = Date.now() - t0
        res.json({ success: true, data: kq })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── ĐO "VIỆC CẦN LÀM" CỦA MỘT CỬA HÀNG (chỉ đọc, 09/10/2026) ────────────────
 * Chạy ĐÚNG bộ luật lib/viecCanLam như trang Việc cần làm (kể cả lượt dò video mở
 * hàng hoàn trên Drive) — để nghiệm thu bằng số thật mà không cần đăng nhập thay
 * chủ shop. GET /admin/do-viec-can-lam?ma=KENGISTORE[&nhom=online] */
router.get('/do-viec-can-lam', async (req: Request, res: Response) => {
    try {
        const ma = String(req.query.ma || 'KENGISTORE').trim()
        const nhom = String(req.query.nhom || '').trim()
        const store = await prisma.store.findFirst({ where: { code: { equals: ma, mode: 'insensitive' } }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const { tinhViecCanLam } = await import('../lib/viecCanLam')
        const t0 = Date.now()
        const kq = await tinhViecCanLam(getStorePrisma(store.schema))
        res.json({
            success: true,
            data: {
                ...kq,
                items: nhom ? kq.items.filter((i: any) => i.nhom === nhom) : kq.items,
                msChay: Date.now() - t0,
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* ─── ĐO "SƠ ĐỒ QUY TRÌNH" CỦA MỘT CỬA HÀNG (chỉ đọc, 01/12/2026) ─────────────
 * Chạy ĐÚNG lõi lib/soDoQuyTrinh như trang /workflow (kèm bộ luật Việc cần làm và hàng đợi hoá đơn) — nghiệm thu bằng
 * số thật mà không cần đăng nhập thay chủ shop. GET /admin/do-so-do-quy-trinh?ma=KENGISTORE[&tu=YYYY-MM-DD&den=YYYY-MM-DD] */
router.get('/do-so-do-quy-trinh', async (req: Request, res: Response) => {
    try {
        const ma = String(req.query.ma || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: { equals: ma, mode: 'insensitive' } }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp = getStorePrisma(store.schema)
        const { tinhViecCanLam } = await import('../lib/viecCanLam')
        const { tinhSoDoQuyTrinh, kySoDo } = await import('../lib/soDoQuyTrinh')
        const { phepDemHangDoiHoaDon } = await import('../lib/demHoaDonDienTu')
        const ky = kySoDo({ tu: req.query.tu, den: req.query.den })
        const t0 = Date.now()
        const viec = await tinhViecCanLam(sp).catch(() => null)
        const msViec = Date.now() - t0
        const kq = await tinhSoDoQuyTrinh(sp, { tu: ky.tu, den: ky.den, viec, hangDoiHoaDon: await phepDemHangDoiHoaDon(sp) })
        res.json({ success: true, data: { ...kq, tu: ky.tuNgay, den: ky.denNgay, viecDocDuoc: !!viec, msViec, msChay: Date.now() - t0 } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

router.get('/do-phieu-tra-shopee', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const soLuong = Math.min(50, Math.max(1, parseInt(String(req.query.soLuong || '15'), 10) || 15))
        const store = await prisma.store.findFirst({ where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)

        const ds = await sp.returnOrder.findMany({
            where: { code: { startsWith: 'RTN-SH-' } },
            orderBy: { createdAt: 'desc' },
            take: soLuong,
        })
        const rows = ds.map((r: any) => ({
            id: r.id, code: r.code,
            returnSn: String(r.code || '').replace(/^RTN-(TT|SH)-/, '') || null,
            coKenh: !!r.channelId,
            trangThai: r.status,
            ngay: r.createdAt,
        }))
        const thieuKenh = rows.filter((r: any) => !r.coKenh).length
        const tongThieu = await sp.returnOrder.count({ where: { code: { startsWith: 'RTN-SH-' }, channelId: null } })
        const tong = await sp.returnOrder.count({ where: { code: { startsWith: 'RTN-SH-' } } })
        /* PHÂN BỐ MÃ LÝ DO (09/10/2026) — đo xem Shopee thật sự trả những mã nào, mã nào
         * bảng dịch chưa có (Shopee thêm SPOILED_ROTTEN từ 15/09). Chỉ đọc. */
        const { LY_DO_SHOPEE_VI } = await import('../lib/lyDoTraHang')
        const nhom = await sp.returnOrder.groupBy({ by: ['reason'], where: { code: { startsWith: 'RTN-SH-' } }, _count: { _all: true } })
        const phanBoLyDo = nhom
            .map((g: any) => ({ ma: g.reason, soPhieu: g._count._all, daDich: !!LY_DO_SHOPEE_VI[String(g.reason || '').trim().toUpperCase()] }))
            .sort((a: any, b: any) => b.soPhieu - a.soPhieu)

        res.json({
            success: true,
            data: {
                tongPhieuShopee: tong, tongThieuKenh: tongThieu,
                phanBoLyDo,
                trongMau: rows.length, mauThieuKenh: thieuKenh, mau: rows,
                yNghia: tongThieu === 0
                    ? 'Mọi phiếu Shopee đều có kênh ⇒ nút Nộp bằng chứng bấm được ở tất cả.'
                    : `${tongThieu}/${tong} phiếu chưa có channelId ⇒ bấm nút ở mấy phiếu đó sẽ báo lỗi. Mở tab Trả hàng một lượt để hệ thống điền lười, rồi đo lại.`,
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * THỬ NỘP BẰNG CHỨNG KHIẾU NẠI — POST /admin/nop-bang-chung-thu
 *   { storeCode, channelId?, returnSn, anhUrl | anhB64, tenFile?, ghiChu, apply? }
 *
 * Hai nửa, KHÁC hẳn nhau về mức nguy hiểm:
 *   • convert_image — nạp ảnh lên kho ảnh Shopee, CHƯA gắn vào vụ nào. Chạy cả khi
 *     chạy thử, vì đây mới là chỗ đo được TÊN KHOÁ Shopee trả về (url/thumbnail?).
 *   • upload_proof  — NỘP THẬT vào vụ trả, người mua và Shopee nhìn thấy. CHỈ chạy
 *     khi apply=true.
 * Tên khoá của convert_image chưa từng đo trên gian hàng này nên route in NGUYÊN
 * phản hồi và chỉ bóc khoá theo danh sách đã thấy; không thấy thì DỪNG và nói rõ,
 * không đoán.
 */
router.post('/nop-bang-chung-thu', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const storeCode = String(b.storeCode || '').trim()
        const channelId = String(b.channelId || '').trim()
        const returnSn = String(b.returnSn || '').trim()
        const ghiChu = String(b.ghiChu || '').trim()
        const apply = b.apply === true
        if (!storeCode || !returnSn) { res.status(400).json({ success: false, error: 'Cần storeCode và returnSn' }); return }
        if (apply && !ghiChu) { res.status(400).json({ success: false, error: 'Nộp thật thì phải có ghiChu (description)' }); return }

        // ── Lấy byte ảnh ────────────────────────────────────────────────────────
        let anh: Uint8Array
        let tenFile = String(b.tenFile || '').trim()
        if (b.anhB64) {
            anh = new Uint8Array(Buffer.from(String(b.anhB64), 'base64'))
            if (!tenFile) tenFile = 'bang-chung.jpg'
        } else if (b.anhUrl) {
            const u = String(b.anhUrl)
            if (!/^https:\/\//i.test(u)) { res.status(400).json({ success: false, error: 'anhUrl phải là https' }); return }
            const rr = await fetch(u)
            if (!rr.ok) { res.status(400).json({ success: false, error: `Tải anhUrl hỏng: HTTP ${rr.status}` }); return }
            anh = new Uint8Array(await rr.arrayBuffer())
            if (!tenFile) tenFile = (u.split('?')[0].split('/').pop() || 'bang-chung.jpg')
        } else {
            res.status(400).json({ success: false, error: 'Cần anhUrl hoặc anhB64' }); return
        }
        if (!/\.(jpe?g|png)$/i.test(tenFile)) tenFile += '.jpg'

        const store = await prisma.store.findFirst({ where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const ch = channelId
            ? await sp.onlineChannel.findUnique({ where: { id: channelId } })
            : await sp.onlineChannel.findFirst({ where: { platform: 'shopee', accessToken: { not: null } } })
        if (!ch || ch.platform !== 'shopee') { res.status(400).json({ success: false, error: 'Không có kênh Shopee đã kết nối' }); return }

        const { ShopeeService } = await import('../services/platforms/shopee')
        const svc = new ShopeeService({
            apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
            accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
            shopId: ch.shopId || undefined,
        })

        const truoc = await svc.queryReturnProof(returnSn).catch((e: any) => ({ loi: String(e?.message || e).slice(0, 200) }))

        let daNap: any = null, loiNap: string | null = null
        try { daNap = await svc.convertReturnImage(returnSn, anh, tenFile) }
        catch (e: any) { loiNap = String(e?.message || e).slice(0, 300) }

        // Bóc khoá: chỉ nhận tên đã thấy trong tài liệu Shopee, KHÔNG suy diễn.
        const boc = (o: any) => {
            if (!o || typeof o !== 'object') return null
            const url = o.url || o.image_url || o.image?.url || null
            const th = o.thumbnail || o.thumbnail_url || o.image?.thumbnail || null
            return url ? { url: String(url), thumbnail: String(th || url) } : null
        }
        const cap = boc(daNap)

        let ketQuaNop: any = null
        if (apply) {
            if (!cap) {
                res.status(400).json({
                    success: false,
                    error: 'Chưa bóc được cặp url/thumbnail từ convert_image ⇒ KHÔNG nộp. Xem `convert_image_raw` để biết tên khoá thật.',
                    data: { convert_image_raw: daNap, loiNap },
                })
                return
            }
            try { ketQuaNop = await svc.uploadReturnProof(returnSn, { photo: [cap], description: ghiChu }) }
            catch (e: any) { ketQuaNop = { loi: String(e?.message || e).slice(0, 300) } }
        }

        const sau = apply
            ? await svc.queryReturnProof(returnSn).catch((e: any) => ({ loi: String(e?.message || e).slice(0, 200) }))
            : null

        res.json({
            success: true,
            data: {
                cheDo: apply ? 'NỘP THẬT' : 'CHẠY THỬ (chỉ nạp ảnh, chưa gắn vào vụ)',
                returnSn, kenh: ch.name, cyKB: Math.round(anh.length / 1024), tenFile,
                convert_image_raw: daNap, loiNap,
                capBocDuoc: cap,
                bangChungTruoc: truoc,
                upload_proof: ketQuaNop,
                bangChungSau: sau,
                yNghia: loiNap
                    ? 'convert_image hỏng — đọc `loiNap`. Có "upload_image" trong lời báo ⇒ file trung chuyển Tino chưa nhận tên trường.'
                    : cap
                        ? (apply ? 'So `bangChungTruoc` với `bangChungSau` để nghiệm thu BẰNG NỘI DUNG, đừng tin HTTP 200.' : 'Ảnh đã lên kho Shopee. Gọi lại với apply=true để nộp thật.')
                        : 'convert_image trả về hình dạng lạ — xem `convert_image_raw` rồi sửa hàm bóc khoá, KHÔNG đoán.',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * PHÂN LOẠI CỦA MỘT LISTING SHOPEE — GET /admin/do-phan-loai-shopee
 *   ?storeCode=&channelId=&onlineProductId=
 *
 * 11/09/2026: đẩy tồn SHD1072 bị Shopee từ chối "model_id is mandatory if item is
 * under model level". Hàng có phân loại thì tồn nằm ở TỪNG phân loại, mà mình chỉ
 * gửi id listing cha. Bộ này hỏi thẳng Shopee xem listing đó có mấy phân loại, mã
 * và tồn từng cái — phải nhìn hình dạng dữ liệu thật rồi mới viết luật ghép.
 * CHỈ ĐỌC (gọi get_model_list, không ghi gì).
 */
router.get('/do-phan-loai-shopee', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || '').trim()
        const channelId = String(req.query.channelId || '').trim()
        const opId = String(req.query.onlineProductId || '').trim()
        if (!storeCode || !channelId || !opId) {
            res.status(400).json({ success: false, error: 'Cần storeCode, channelId, onlineProductId' }); return
        }
        const store = await prisma.store.findFirst({ where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)

        const ch = await sp.onlineChannel.findUnique({ where: { id: channelId } })
        if (!ch || ch.platform !== 'shopee') { res.status(400).json({ success: false, error: 'Kênh không phải Shopee' }); return }
        const lt = await sp.onlineProduct.findUnique({ where: { id: opId } })
        if (!lt) { res.status(404).json({ success: false, error: 'Không thấy listing' }); return }

        const { ShopeeService } = await import('../services/platforms/shopee')
        const svc = new ShopeeService({
            apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
            accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
            shopId: ch.shopId || undefined,
        })
        const models = await svc.getModelList(Number(lt.platformProductId))

        // Ghép thử theo SKU để biết luật khớp có đi được không — CHƯA đẩy gì.
        const skuListing = String(lt.sku || '').trim().toLowerCase()
        const khop = models.filter(m => String(m.sku || '').trim().toLowerCase() === skuListing)

        res.json({
            success: true,
            data: {
                listing: { id: lt.id, sku: lt.sku, ten: String(lt.name || '').slice(0, 60), itemId: lt.platformProductId, tonGhiNhan: lt.stock },
                soPhanLoai: models.length,
                phanLoai: models.map(m => ({ model_id: m.model_id, sku: m.sku, ten: m.name, tonTrenSan: m.stock, gia: m.price })),
                khopTheoSku: khop.length,
                yNghia: models.length === 0
                    ? 'Listing KHÔNG có phân loại — đẩy tồn bằng item_id là đủ, lỗi model_id không phải từ đây.'
                    : khop.length === 1
                        ? 'Có đúng MỘT phân loại trùng SKU listing ⇒ ghép được, đẩy vào model_id đó.'
                        : models.length === 1
                            ? 'Chỉ có MỘT phân loại ⇒ đẩy vào nó, không cần đoán.'
                            : 'NHIỀU phân loại mà không cái nào trùng SKU ⇒ KHÔNG được đoán, phải khai tay phân loại nào ứng mã kho nào.',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * ĐẨY TỒN THỬ — POST /admin/day-ton-thu
 * Body: { storeCode, channelId, onlineProductIds: [...], apply?: true }
 *
 * Gọi ĐÚNG lõi mà nút "Đẩy tồn kho lên sàn" trên web gọi (lib/dayTonLenSan.ts),
 * chỉ khác cách xác thực — đường kia đòi đăng nhập cửa hàng nên không thử được
 * từ ngoài. Viết bản thứ hai cho admin là cách chắc chắn nhất để hai bên đẩy ra
 * hai con số khác nhau.
 *
 * ⚠ GỌI THẲNG API SÀN, KHÔNG CÓ ĐƯỜNG LUI. Nên:
 *   · BẮT BUỘC truyền `onlineProductIds` — không có chế độ "đẩy cả kênh" ở đây;
 *     đẩy cả kênh là việc của nút trên web, nơi chủ shop tự chịu trách nhiệm.
 *   · Tối đa 5 listing một lượt. Đây là bộ THỬ, không phải bộ đẩy hàng loạt.
 *   · Không có `apply` thì CHẠY THỬ (dryRun): tính y hệt nhưng không gọi sàn.
 *   · `caKenhChayThu: true` (13/11/2026, khi nối Lazada): CHẠY THỬ cả kênh — đúng bảng xem trước chủ shop thấy khi bấm nút
 *     (cầu dao, số mã về 0, ghi chú đọc sàn). Chỉ ĐỌC sàn, không ghi gì; đi cùng `apply` là bị từ chối.
 */
router.post('/day-ton-thu', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.body?.storeCode || '').trim()
        const channelId = String(req.body?.channelId || '').trim()
        const ids: string[] = Array.isArray(req.body?.onlineProductIds) ? req.body.onlineProductIds.map(String) : []
        const apply = req.body?.apply === true
        const caKenhChayThu = req.body?.caKenhChayThu === true
        if (!storeCode || !channelId) { res.status(400).json({ success: false, error: 'Cần storeCode và channelId' }); return }
        if (caKenhChayThu && (apply || ids.length > 0)) {
            res.status(400).json({ success: false, error: 'caKenhChayThu chỉ để CHẠY THỬ cả kênh — không đi cùng apply / onlineProductIds' }); return
        }
        if (!caKenhChayThu && ids.length === 0) { res.status(400).json({ success: false, error: 'Cần onlineProductIds — bộ này KHÔNG đẩy cả kênh' }); return }
        if (ids.length > 5) { res.status(400).json({ success: false, error: 'Tối đa 5 listing một lượt — đây là bộ THỬ' }); return }

        const store = await prisma.store.findFirst({ where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { code: true, schema: true } })
        if (!store) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${storeCode}` }); return }
        const sp: any = getStorePrisma(store.schema)

        // Ảnh chụp TRƯỚC để so sau — "đã lên hay chưa" phải đọc được bằng số.
        const truoc: any[] = await sp.onlineProduct.findMany({
            where: { id: { in: ids } },
            select: { id: true, sku: true, name: true, stock: true, platformProductId: true, syncedAt: true },
        })

        const { dayTonLenSan } = await import('../lib/dayTonLenSan')
        // cả kênh: force false — y như nút trên web (mã đã bằng số trên sàn thì "giữ nguyên"), để bảng khớp cái chủ shop thấy
        const kq = await dayTonLenSan(sp, channelId, { onlineProductIds: ids, force: !caKenhChayThu, dryRun: !apply })
        if (!kq.ok) { res.status(kq.http).json({ success: false, error: kq.loi, ...(kq.data ? { data: kq.data } : {}) }); return }

        const sau: any[] = await sp.onlineProduct.findMany({
            where: { id: { in: ids } },
            select: { id: true, sku: true, stock: true, syncedAt: true },
        })

        res.json({
            success: true,
            data: {
                cuaHang: store.code, chayThu: !apply,
                ketQua: kq.data,
                truoc: truoc.map(t => ({ id: t.id, sku: t.sku, ten: String(t.name || '').slice(0, 40), tonGhiNhan: t.stock, dongBoLuc: t.syncedAt })),
                sau: sau.map(s => ({ id: s.id, sku: s.sku, tonGhiNhan: s.stock, dongBoLuc: s.syncedAt })),
                yNghia: apply
                    ? 'So `truoc.tonGhiNhan` với `sau.tonGhiNhan`: đổi số VÀ `dongBoLuc` mới = sàn đã nhận. '
                      + 'failed>0 thì đọc `ketQua.errors` — đó là câu NGUYÊN VĂN của sàn.'
                    : caKenhChayThu
                        ? 'CHẠY THỬ CẢ KÊNH — chỉ đọc sàn, chưa ghi gì. Đẩy thật cả kênh là nút "Đẩy tồn kho lên sàn" trên web (người bấm chịu trách nhiệm).'
                        : 'CHẠY THỬ — chưa gọi sàn. Gửi lại kèm {"apply":true} để đẩy thật.',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * ĐẨY GIÁ — CHỈ CHẠY THỬ — POST /admin/day-gia-thu {storeCode, channelId}
 *
 * 14/11/2026 (chủ shop duyệt "đổi giá Lazada"): xem trước nút "Đẩy giá lên sàn" của MỘT kênh y như chủ shop bấm trên web
 * (lib/dayGiaLenSan, dryRun cứng) — Lazada đọc GetProducts cả gian (chỉ đọc), rào giá sàn từng SKU. KHÔNG có cửa chạy thật
 * ở đây: đổi giá thật là nút trên web, người bấm chịu trách nhiệm. Không làm mới token (chạy thử không bao giờ làm mới).
 */
router.post('/day-gia-thu', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.body?.storeCode || '').trim()
        const channelId = String(req.body?.channelId || '').trim()
        if (!storeCode || !channelId) { res.status(400).json({ success: false, error: 'Cần storeCode và channelId' }); return }
        if (req.body?.apply !== undefined || req.body?.dryRun === false) {
            res.status(400).json({ success: false, error: 'Bộ này CHỈ chạy thử — đổi giá thật là nút "Đẩy giá lên sàn" trên web' }); return
        }
        const store = await prisma.store.findFirst({ where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { code: true, schema: true } })
        if (!store) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${storeCode}` }); return }
        const sp: any = getStorePrisma(store.schema)
        const { dayGiaLenSan } = await import('../lib/dayGiaLenSan')
        const kq = await dayGiaLenSan(sp, channelId, { dryRun: true })
        if (!kq.ok) { res.status(kq.http).json({ success: false, error: kq.loi, ...(kq.data ? { data: kq.data } : {}) }); return }
        res.json({ success: true, data: { cuaHang: store.code, chayThu: true, ketQua: kq.data } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * THÔNG TIN CÔNG TY IN LÊN PHIẾU — GET /admin/do-thong-tin-cong-ty
 *
 * 11/09/2026: chủ shop in thử, tên ra "Open Retail", địa chỉ/điện thoại/MST trống.
 * Thông tin công ty ở web nằm trong localStorage TỪNG MÁY và nút Lưu chưa từng
 * gửi lên máy chủ ⇒ phải biết máy chủ đang giữ gì trước khi cho mọi máy nạp từ đó
 * (nạp mù một ô rỗng là XOÁ mất thông tin tốt đang nằm ở máy đã khai).
 * CHỈ ĐỌC. Logo chỉ báo có/không + độ dài (base64 rất dài).
 */
router.get('/do-thong-tin-cong-ty', async (_req: Request, res: Response) => {
    try {
        const ds = await prisma.store.findMany({ select: { code: true, schema: true }, orderBy: { code: 'asc' } })
        const ra: any[] = []
        for (const st of ds) {
            try {
                const c: any = await getStorePrisma(st.schema).storeSettings.findFirst({
                    select: { name: true, address: true, phone: true, taxCode: true, email: true, website: true, logo: true } as any,
                })
                ra.push({
                    ma: st.code,
                    ten: c?.name || null, diaChi: c?.address || null, dienThoai: c?.phone || null,
                    mst: c?.taxCode || null, email: c?.email || null, website: c?.website || null,
                    logo: c?.logo ? `có (${String(c.logo).length} ký tự)` : null,
                })
            } catch (e: any) {
                ra.push({ ma: st.code, loi: String(e?.message || e).slice(0, 120) })
            }
        }
        res.json({ success: true, data: ra })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * DANH SÁCH LIÊN KẾT KHO MẸ — GET /admin/kho-me
 *
 * Cho tab "Kho Mẹ" ở trang admin: cửa hàng nào đang mượn kho của ai. Đọc TỪNG
 * cửa hàng tuần tự (pool prod = 1). Cửa hàng đọc hỏng thì ghi `loi` riêng chứ
 * không gộp thành "không dùng kho mẹ" — đọc hỏng ≠ không có.
 */
router.get('/kho-me', async (_req: Request, res: Response) => {
    try {
        const ds = await prisma.store.findMany({ select: { code: true, name: true, schema: true, status: true }, orderBy: { code: 'asc' } })
        const ra: any[] = []
        for (const st of ds) {
            try {
                // Hai mục bật RIÊNG (09/10/2026): kho thường (mượn tồn bán được) + kho hư hỏng (nhận hàng hư)
                const c = await getStorePrisma(st.schema).storeSettings.findFirst({ select: { khoMeMa: true, khoMeHuMa: true } as any })
                ra.push({ ma: st.code, ten: st.name, trangThai: st.status, khoMe: (c as any)?.khoMeMa || null, khoMeHu: (c as any)?.khoMeHuMa || null })
            } catch (e: any) {
                ra.push({ ma: st.code, ten: st.name, trangThai: st.status, khoMe: null, khoMeHu: null, loi: String(e?.message || e).slice(0, 120) })
            }
        }
        res.json({ success: true, data: { cuaHang: ra, dangMuon: ra.filter(r => r.khoMe || r.khoMeHu).length } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * BẬT / TẮT KHO MẸ — POST /admin/kho-me
 * Body: { con: 'KENGISTORE', me: 'HUTI' | null, loai?: 'thuong' | 'hu-hong', apply?: true }
 * `loai` (09/10/2026 — chủ shop: "có 2 mục là kho bình thường và kho hư hỏng, có thể bật kho hư hỏng
 * trước"): 'thuong' (mặc định) = mượn tồn bán được (`khoMeMa`); 'hu-hong' = hàng hư của con vào Kho
 * Hư Hỏng của mẹ (`khoMeHuMa`, lib/khoMeHu.ts). Hai mục bật / tắt độc lập.
 *
 * Không có `apply` → CHẠY THỬ: chỉ nói sẽ đổi gì, không ghi. Bật kho mẹ là đổi
 * hành vi trừ kho của một cửa hàng đang bán thật, nên mặc định phải là chạy thử.
 * `me: null` để TẮT — luôn có đường lui, tắt xong mọi thứ về y như cũ (tồn đã trừ
 * thì vẫn đã trừ, nhưng không trừ thêm nữa).
 */
router.post('/kho-me', async (req: Request, res: Response) => {
    try {
        const maCon = String(req.body?.con || '').trim()
        const maMe = req.body?.me === null ? null : String(req.body?.me || '').trim()
        const apply = req.body?.apply === true
        const loai: 'thuong' | 'hu-hong' = req.body?.loai === 'hu-hong' ? 'hu-hong' : 'thuong'
        const cot = loai === 'hu-hong' ? 'khoMeHuMa' : 'khoMeMa'
        if (!maCon) { res.status(400).json({ success: false, error: 'Cần `con` (mã cửa hàng mượn kho)' }); return }

        const con = await prisma.store.findFirst({ where: { code: { equals: maCon, mode: 'insensitive' } }, select: { code: true, name: true, schema: true } })
        if (!con) { res.status(404).json({ success: false, error: `Không thấy cửa hàng ${maCon}` }); return }

        let me: any = null
        if (maMe) {
            me = await prisma.store.findFirst({ where: { code: { equals: maMe, mode: 'insensitive' } }, select: { code: true, name: true, schema: true, status: true } })
            if (!me) { res.status(404).json({ success: false, error: `Không thấy cửa hàng mẹ ${maMe}` }); return }
            if (me.schema === con.schema) { res.status(400).json({ success: false, error: 'Kho mẹ trùng chính nó — sẽ trừ hai lần một kho' }); return }
            if (me.status && me.status !== 'active') { res.status(400).json({ success: false, error: `Kho mẹ ${me.code} đang "${me.status}"` }); return }
        }

        const sp: any = getStorePrisma(con.schema)
        const cai = await sp.storeSettings.findFirst({ select: { id: true, khoMeMa: true, khoMeHuMa: true } as any })
        if (!cai) { res.status(400).json({ success: false, error: `${con.code} chưa có bản ghi cài đặt` }); return }

        const truoc = (cai as any)[cot] || null
        const sau = maMe ? me.code : null
        if (!apply && loai === 'hu-hong') {
            res.json({
                success: true,
                data: {
                    chayThu: true, loai, cuaHang: con.code, truoc, sau,
                    doi: truoc !== sau,
                    canhBao: sau
                        ? [`Bật xong: hàng HƯ của ${con.code} — hàng hoàn không nguyên vẹn (khi khiếu nại thắng hoặc bấm "Đưa vào kho hư hỏng") và trả hàng duyệt "hư hỏng" — vào Kho Hư Hỏng của ${sau}, mỗi món một lô kèm lý do + mã phiếu ${con.code}.`,
                           cai.khoMeMa
                               ? `Kho mẹ thường đang BẬT (${cai.khoMeMa}): món đã trừ rồi được hoàn kho mẹ thì trừ lại tồn bán được của ${sau}.`
                               : `Kho mẹ thường đang TẮT: tồn bán được của ${sau} KHÔNG đổi, chỉ cộng kho hư hỏng của ${sau}.`,
                           `Món phải khớp ĐÚNG MỘT SKU bên ${sau} — không khớp thì báo trong Việc cần làm, không đoán.`,
                           `Hàng hư CŨ đang nằm ở kho hư hỏng của ${con.code} KHÔNG tự chuyển sang.`]
                        : [`Tắt xong: hàng hư của ${con.code} quay về kho hư hỏng của chính nó.`,
                           `Hàng đã vào kho hư hỏng ${truoc || ''} vẫn nằm đó — tắt chỉ đổi đường cho hàng hư MỚI.`],
                    cachChay: 'Gửi lại kèm {"apply":true} để ghi thật.',
                },
            })
            return
        }
        if (!apply) {
            res.json({
                success: true,
                data: {
                    chayThu: true, loai, cuaHang: con.code, truoc, sau,
                    doi: truoc !== sau,
                    canhBao: sau
                        ? [`Bật xong: MỌI đơn sàn MỚI của ${con.code} sẽ trừ thêm kho ${sau}, và push-stock lấy tồn từ ${sau}.`,
                           'Đơn CŨ không bị đụng — cờ khoMeTruLuc của chúng đang rỗng.',
                           `Nên chạy thử push-stock trước: POST /api/online-orders/channels/<id>/push-stock {"dryRun":true}`]
                        : [`Tắt xong: ${con.code} quay lại chỉ dùng tồn của chính nó.`,
                           'Đơn đã trừ kho mẹ trước đó KHÔNG tự hoàn — tắt chỉ ngừng trừ tiếp.'],
                    cachChay: 'Gửi lại kèm {"apply":true} để ghi thật.',
                },
            })
            return
        }

        await sp.storeSettings.update({ where: { id: cai.id }, data: { [cot]: sau } as any })
        console.log(`[KhoMe] ${con.code}: kho mẹ ${loai === 'hu-hong' ? 'HƯ HỎNG' : 'thường'} ${truoc || '(không)'} → ${sau || '(không)'}`)
        res.json({ success: true, data: { loai, cuaHang: con.code, truoc, sau, daGhi: true } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * ĐO KHO MẸ — GET /admin/do-kho-me?me=HUTI&con=KENGISTORE
 *
 * Chủ shop 10/09/2026: KENGISTORE bán trên sàn nhưng MƯỢN tồn của HUTI — đẩy tồn
 * HUTI lên sàn, có đơn thì trừ HUTI, hoàn thì cộng lại HUTI. Không dính tồn thuế.
 *
 * Trước khi viết đường trừ kho CHÉO CỬA HÀNG (không có đường lui nếu trừ nhầm),
 * phải biết hai kho khớp nhau tới đâu. Bộ này ĐẾM trên dữ liệu thật:
 *   · listing trên sàn của con → tra ra hàng kho con chưa (đường đang chạy)
 *   · hàng kho con → có SKU tương ứng bên mẹ không (đường sắp dựng)
 *   · SKU khớp NHIỀU hàng bên mẹ ⇒ KHÔNG được đoán, phải khai tay
 * CHỈ ĐỌC, tuần tự (pool prod = 1).
 */
router.get('/do-kho-me', async (req: Request, res: Response) => {
    try {
        const maMe = String(req.query.me || 'HUTI').trim()
        const maCon = String(req.query.con || 'KENGISTORE').trim()
        const me = await prisma.store.findFirst({ where: { code: maMe }, select: { schema: true, name: true } })
        const con = await prisma.store.findFirst({ where: { code: maCon }, select: { schema: true, name: true } })
        if (!me || !con) { res.status(404).json({ success: false, error: `Không thấy cửa hàng: ${!me ? maMe : maCon}` }); return }

        const spMe: any = getStorePrisma(me.schema)
        const spCon: any = getStorePrisma(con.schema)

        // Bảng SKU của MẸ, gộp theo sku thường hoá — SKU trùng nhau khi bỏ hoa
        // thường là chỗ KHÔNG được đoán, phải đếm riêng.
        const hangMe: any[] = await spMe.product.findMany({
            select: { id: true, sku: true, name: true, stock: true },
            take: 20000,
        })
        const theoSkuMe = new Map<string, any[]>()
        for (const p of hangMe) {
            const k = String(p.sku || '').trim().toLowerCase()
            if (!k) continue
            if (!theoSkuMe.has(k)) theoSkuMe.set(k, [])
            theoSkuMe.get(k)!.push(p)
        }

        const hangCon: any[] = await spCon.product.findMany({
            select: { id: true, sku: true, name: true, stock: true },
            take: 20000,
        })

        let khop = 0, khongKhop = 0, khopNhieu = 0, khongSku = 0
        const viDuKhop: any[] = []
        const viDuKhongKhop: any[] = []
        const viDuKhopNhieu: any[] = []
        for (const c of hangCon) {
            const k = String(c.sku || '').trim().toLowerCase()
            if (!k) { khongSku++; continue }
            const ds = theoSkuMe.get(k)
            if (!ds || ds.length === 0) {
                khongKhop++
                if (viDuKhongKhop.length < 15) viDuKhongKhop.push({ sku: c.sku, ten: String(c.name || '').slice(0, 40), tonCon: c.stock })
                continue
            }
            if (ds.length > 1) {
                khopNhieu++
                if (viDuKhopNhieu.length < 10) viDuKhopNhieu.push({ sku: c.sku, soHangMe: ds.length, skuMe: ds.map((x: any) => x.sku) })
                continue
            }
            khop++
            if (viDuKhop.length < 15) {
                viDuKhop.push({ sku: c.sku, ten: String(c.name || '').slice(0, 36), tonCon: c.stock, tonMe: ds[0].stock })
            }
        }

        /* Listing đang bán trên sàn mới là thứ THẬT SỰ cần tồn. Hàng kho không có
         * listing thì khớp hay không cũng không ảnh hưởng gì. */
        const listing: any[] = await spCon.onlineProduct.findMany({
            select: { id: true, sku: true, name: true, localProductId: true, channelId: true, stock: true },
            take: 20000,
        })
        const skuHangCon = new Map<string, any>()
        for (const c of hangCon) {
            const k = String(c.sku || '').trim().toLowerCase()
            if (k && !skuHangCon.has(k)) skuHangCon.set(k, c)
        }
        let lsCoKhoCon = 0, lsRaDuocMe = 0, lsTacO = { khongRaKhoCon: 0, khoConKhongCoMe: 0 }
        const viDuListingHong: any[] = []
        /* BẤM "ĐẨY TỒN KHO LÊN SÀN" HÔM NAY THÌ SAO?
         * Nút đó chạy THẬT ngay, không hỏi lại. Khi CHƯA bật kho mẹ nó đẩy tồn của
         * chính cửa hàng bán sàn — mà cửa hàng mượn kho thì tồn của nó là 0/âm, đẩy
         * lên là khoá sạch hàng đang bán. Phải đếm ra con số, đừng suy từ vài dòng mẫu. */
        let seVeKhong = 0, khoMeCoHang = 0
        const deThu: any[] = []
        for (const l of listing) {
            let hc: any = null
            if (l.localProductId) hc = hangCon.find(c => c.id === l.localProductId) || null
            if (!hc) hc = skuHangCon.get(String(l.sku || '').trim().toLowerCase()) || null
            if (!hc) {
                lsTacO.khongRaKhoCon++
                if (viDuListingHong.length < 15) viDuListingHong.push({ sku: l.sku, ten: String(l.name || '').slice(0, 40), tac: 'listing không tra ra hàng kho con' })
                continue
            }
            lsCoKhoCon++
            if ((Number(hc.stock) || 0) <= 0) seVeKhong++
            /* MÃ ĐỂ THỬ MỘT LISTING. Thử phải chọn mã mà tồn kho CON đang DƯƠNG: khi
             * chưa bật kho mẹ, nút đẩy gửi tồn của kho con — mã tồn 0 thì "thử" hoá ra
             * là đặt listing về 0, không chứng minh được gì mà còn khoá bán. */
            else if (deThu.length < 5) {
                const dsMe = theoSkuMe.get(String(hc.sku || '').trim().toLowerCase())
                deThu.push({
                    onlineProductId: l.id, channelId: l.channelId,
                    sku: hc.sku, ten: String(l.name || '').slice(0, 44),
                    tonKhoCon: hc.stock, tonKhoMe: dsMe?.length === 1 ? dsMe[0].stock : null,
                    tonDangTrenSan: l.stock,
                })
            }
            const ds = theoSkuMe.get(String(hc.sku || '').trim().toLowerCase())
            if (ds && ds.length === 1) {
                lsRaDuocMe++
                if ((Number(ds[0].stock) || 0) > 0) khoMeCoHang++
            }
            else {
                lsTacO.khoConKhongCoMe++
                if (viDuListingHong.length < 15) viDuListingHong.push({ sku: l.sku, skuKho: hc.sku, tac: ds && ds.length > 1 ? `SKU khớp ${ds.length} hàng bên mẹ` : 'không có SKU này bên mẹ' })
            }
        }

        res.json({
            success: true,
            data: {
                me: { ma: maMe, ten: me.name, soHang: hangMe.length, soSkuRieng: theoSkuMe.size },
                con: { ma: maCon, ten: con.name, soHang: hangCon.length, soListing: listing.length },
                doiChieuHangKho: { khop, khongKhop, khopNhieu, khongSku },
                duongThatSuDung: {
                    listingRaDuocKhoCon: lsCoKhoCon,
                    listingRaDuocToiKhoMe: lsRaDuocMe,
                    tacO: lsTacO,
                    tyLeChay: listing.length ? Math.round((lsRaDuocMe / listing.length) * 100) + '%' : '—',
                },
                neuDayTonHomNay: {
                    chuaBatKhoMe_seDayVeKhong: seVeKhong,
                    daBatKhoMe_khoMeConHang: khoMeCoHang,
                    yNghia: 'chuaBatKhoMe_seDayVeKhong = số listing sẽ bị đẩy tồn về 0 nếu bấm "Đẩy tồn kho lên sàn" '
                        + 'KHI CHƯA bật kho mẹ (nút chạy thật ngay, không hỏi lại). '
                        + 'daBatKhoMe_khoMeConHang = số listing sẽ được đẩy tồn THẬT sau khi bật kho mẹ.',
                },
                deThuMotListing: {
                    ds: deThu,
                    cachChay: 'POST /api/online-orders/channels/<channelId>/push-stock  body {"onlineProductIds":["<onlineProductId>"]}  (JWT cửa hàng)',
                    yNghia: 'Mấy mã này có tồn kho CON đang dương nên đẩy thử là gửi số THẬT, không khoá bán mã nào. '
                        + 'Đẩy xong so tonDangTrenSan với tonKhoCon để biết đã lên hay chưa.',
                },
                viDuKhop, viDuKhongKhop, viDuKhopNhieu, viDuListingHong,
                yNghia: 'listingRaDuocToiKhoMe là số listing SẼ đẩy được tồn từ kho mẹ. '
                    + 'khopNhieu là chỗ TUYỆT ĐỐI không đoán — một SKU ứng nhiều hàng bên mẹ thì phải khai tay, '
                    + 'chọn bừa là trừ nhầm mặt hàng của cửa hàng khác.',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * ĐO PACKING LIST — GET /admin/do-packing-list?storeCode=&ngay=&platform=&channelId=
 *
 * Gọi ĐÚNG hàm mà `GET /api/online-orders/packing-list` gọi (lib/packingList.ts),
 * chỉ khác cách xác thực. Sinh ra vì đường kia đòi JWT cửa hàng nên không nghiệm
 * thu được từ ngoài — mà "route trả 401 thay vì 404" mới chỉ chứng minh route TỒN
 * TẠI, chưa chứng minh nó CHẠY ĐÚNG trên dữ liệu thật.
 *
 * Trả thêm `tongTay` — tổng số lượng đếm lại bằng một đường KHÁC (đếm thẳng dòng
 * hàng, không qua bảng gộp). Hai số lệch nhau là phép gộp sai.
 * CHỈ ĐỌC.
 */
router.get('/do-packing-list', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)

        const { dungPackingList } = await import('../lib/packingList')
        const kq = await dungPackingList(sp, {
            ngay: String(req.query.ngay || ''),
            platform: String(req.query.platform || ''),
            channelId: String(req.query.channelId || ''),
            carrier: String(req.query.carrier || ''),
        })

        // Đếm lại bằng đường khác: cộng thẳng quantity của mọi dòng hàng trong khung.
        const don: any[] = await sp.onlineOrder.findMany({
            where: { shippedAt: { gte: new Date(kq.tu), lte: new Date(kq.den) } },
            select: { items: { select: { quantity: true } } },
            take: 2000,
        })
        const tongTay = don.reduce((t, o) => t + (o.items || []).reduce((s: number, i: any) => s + (Number(i.quantity) || 0), 0), 0)

        res.json({
            success: true,
            data: {
                cuaHang: store.name,
                ...kq,
                items: kq.items.slice(0, 30),
                soMaHangTraVe: Math.min(30, kq.items.length),
                tongTay,
                // Từ 11/09 tongSoLuong là ĐƠN VỊ KHO (mã con × hệ số, combo bung) nên so với
                // tổng tay (đơn vị sàn) là lệch OAN mỗi khi có quy đổi — so bằng tongSoLuongSan.
                khop: tongTay === kq.tongSoLuongSan,
                yNghia: 'khop=false ⇒ phép gộp làm rơi hoặc nhân đôi dòng đơn (so ĐƠN VỊ SÀN: tongTay vs tongSoLuongSan). tongSoLuong là đơn vị kho sau quy đổi mẹ/combo. items cắt còn 30 dòng đầu cho gọn, soMaHang mới là tổng số mã.',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

router.get('/do-kho-media', async (_req: Request, res: Response) => {
    try {
        const ds = await prisma.store.findMany({ select: { code: true, name: true, schema: true } })
        const ra: any[] = []
        // Tuần tự: pool prod chỉ 1 kết nối.
        for (const st of ds) {
            const sp: any = getStorePrisma(st.schema)
            const o: any = { cuaHang: st.code }
            try {
                o.soMedia = await sp.sanMedia.count()
                o.coBang = true
            } catch (e: any) {
                o.coBang = false
                o.loi = String(e?.message || e).slice(0, 120)
            }
            try {
                o.soSkuGan = await sp.sanMediaSanPham.count()
                o.coBangSanPham = true
            } catch { o.coBangSanPham = false }
            /* Kho Media kéo video từ ĐÚNG thư mục Drive khai ở Cài đặt (cùng
             * `driveFolderId` với video đóng gói). Chưa khai thì bảng trống là
             * ĐÚNG chứ không phải hỏng — phải đo mới phân biệt được hai ca. */
            try {
                const s = await sp.storeSettings.findFirst({
                    select: { driveFolderId: true, driveOauthEmail: true, driveOauthAt: true } as any,
                }) as any
                o.thuMucDrive = s?.driveFolderId ? String(s.driveFolderId).slice(0, 10) + '…' : null
                o.daNoiDriveChuShop = !!s?.driveOauthEmail
                o.driveEmail = s?.driveOauthEmail || null
            } catch (e: any) {
                o.thuMucDrive = 'không đọc được'
                o.loiCaiDat = String(e?.message || e).slice(0, 100)
            }
            /* Cột Shopee Video (08/09/2026): đo BẰNG NỘI DUNG — SELECT thẳng cột mới.
             * /admin/migrate trả "OK" không chứng minh cột tồn tại (bẫy đã cắn 3 lần). */
            try {
                const kv = await sp.onlineChannel.findFirst({
                    where: { platform: 'shopee' },
                    select: { id: true, name: true, videoUserId: true, videoAuthAt: true, videoTokenExpiresAt: true, videoPartnerId: true } as any,
                }) as any
                o.cotVideoOk = true
                o.shopeeVideo = kv
                    ? { kenh: kv.name, appVideo: kv.videoPartnerId || null, daUyQuyen: !!kv.videoUserId, userId: kv.videoUserId || null, uyQuyenLuc: kv.videoAuthAt || null, tokenHetHan: kv.videoTokenExpiresAt || null }
                    : null
            } catch (e: any) {
                o.cotVideoOk = false
                o.loiCotVideo = String(e?.message || e).slice(0, 120)
            }
            // Cột SanMedia.tienTrinhDang (08/09/2026) — cũng đo bằng SELECT thẳng.
            try {
                await sp.sanMedia.findFirst({ select: { id: true, tienTrinhDang: true } as any })
                o.cotTienTrinhOk = true
            } catch (e: any) {
                o.cotTienTrinhOk = false
                o.loiCotTienTrinh = String(e?.message || e).slice(0, 120)
            }
            ra.push(o)
        }
        const { driveOAuthConfigured } = await import('../lib/driveOAuth')
        res.json({
            success: true,
            data: {
                cuaHang: ra,
                thieuBang: ra.filter(x => !x.coBang || !x.coBangSanPham).map(x => x.cuaHang),
                chuaKhaiThuMuc: ra.filter(x => !x.thuMucDrive).map(x => x.cuaHang),
                driveOAuthCoCauHinh: driveOAuthConfigured(),
                yNghia: 'coBang=true nghĩa là ĐẾM ĐƯỢC trên bảng thật, không phải đọc mã HTTP 200 của sync-schemas. '
                    + 'thuMucDrive=null ⇒ tab Media sẽ báo "chưa nối Drive" chứ không phải lỗi.',
                luuY: 'daNoiDriveChuShop=false ⇒ đọc/ghi Drive chạy bằng service account của hệ thống, '
                    + 'nên thư mục phải được share tay cho tài khoản đó thì mới thấy video.',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

/**
 * DỌN BÙ VIDEO ĐÓNG HÀNG CŨ — POST /admin/don-video-dong-hang?storeCode=X[&apply=1&tran=1500]
 * (03/10/2026, chủ shop: "dọn video cũ đi"). Cùng lõi với cron đêm (donVideoCu): video quá
 * 45 ngày vào THÙNG RÁC Drive (khôi phục được 30 ngày), chừa video của phiếu trả còn mở
 * hoặc mới động tới trong 60 ngày. Cron chỉ 300 video/đêm ⇒ tồn ~15 nghìn mất ~50 đêm.
 * MẶC ĐỊNH CHẠY THỬ (chỉ đếm). apply=1 mới dọn, mỗi lượt tối đa `tran` (≤ 4000) hoặc
 * ~230s, gọi lại tới khi hết. Chỉ chạy thật khi đã kết nối Drive bằng tài khoản chủ shop.
 */
router.post('/don-video-dong-hang', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const apply = String(req.query.apply || '') === '1'
        const tran = Math.min(4000, Math.max(1, parseInt(String(req.query.tran || '1500'), 10) || 1500))
        const luong = Math.min(8, Math.max(1, parseInt(String(req.query.luong || '4'), 10) || 4))
        // Cloud Run hạn request 900s, CPU chỉ cấp trong request ⇒ dọn theo lượt, mỗi lượt ≤ 700s
        const hanMs = Math.min(700, Math.max(30, parseInt(String(req.query.han || '230'), 10) || 230)) * 1000
        if (apply) {
            const { getStoreDriveWriter } = await import('../lib/driveOAuth')
            const w = await getStoreDriveWriter(sp).catch(() => null)
            if (w?.nguon !== 'chu-shop') {
                res.status(409).json({ success: false, error: 'Cửa hàng chưa kết nối Google Drive bằng tài khoản chủ shop — máy chủ không xoá được file My Drive' })
                return
            }
        }
        const { donVideoCu } = await import('../cron/driveVideoCleanup')
        const kq = await donVideoCu(sp, { apply, tran, hanMs, luong })
        if (!kq) { res.json({ success: true, data: { cuaHang: store.name, coThuMuc: false } }); return }
        const an = (e?: string) => (e ? e.replace(/^(.{3}).*(@.*)$/, '$1…$2') : null)
        res.json({ success: true, data: { cuaHang: store.name, chayThu: !apply, ...kq, email: an(kq.email) } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

/**
 * BỘ ĐO VIDEO ĐÓNG HÀNG — GET /admin/do-video-dong-hang?storeCode=X&ngay=14&ma=SPXVN…,GY…
 * CHỈ ĐỌC (03/10/2026, chủ shop báo "video đóng hàng bị rớt mã"). Theo từng ngày: bao
 * nhiêu video, bao nhiêu tên file không còn mã vận đơn, bao nhiêu có mã mà không ghép
 * được đơn (kèm dò: có phải mã đơn / mã gần giống không); trần 5.000 file có cắt video
 * cũ không; quét Drive mất bao lâu; đơn đã gửi mà thiếu mã vận đơn theo sàn.
 */
/**
 * ĐO DUNG LƯỢNG GOOGLE DRIVE — GET /admin/do-dung-luong-drive?storeCode=X (05/12/2026, CHỈ ĐỌC)
 * Chủ shop gửi ảnh máy dựng «storage quota has been exceeded». Trả: hạn mức (about.get), Kengi đang để gì trong cây thư
 * mục video (đóng hàng sống / bản trùng / thùng rác theo tuổi, video Media theo SanMedia.nguonId, chủ sở hữu tệp) và
 * dung lượng video Media theo trạng thái trong sổ. Email đều CHE. Không xoá, không chuyển thùng rác.
 * `&ngoaiCay=1` (thay cho phân tích cây): gộp phần Drive NGOÀI cây video Kengi theo loại — chỉ số, không tên tệp riêng;
 * video khác kèm định dạng + tên vài thư mục chứa nhiều nhất (để chủ shop nhận ra là video gì).
 */
router.get('/do-dung-luong-drive', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const { docDungLuongDrive, phanTichDriveKengi, phanTichNgoaiCayKengi, kieuDriveDay, cheEmail, chuDungLuong } = await import('../lib/dungLuongDrive')
        const q: any = await docDungLuongDrive(sp, { lamMoi: true })
        const kieu = kieuDriveDay(q)
        if (q.docDuoc) q.email = cheEmail(q.email)
        if (req.query.ngoaiCay === '1') {
            const nc: any = await phanTichNgoaiCayKengi(sp, { hanMs: 240_000 })
            const chuN = (n: any) => (n && typeof n === 'object' && 'bytes' in n ? { ...n, chu: chuDungLuong(n.bytes) } : n)
            if (nc && !nc.loi) {
                for (const k of ['dongHang', 'video', 'anh', 'khac'] as const) nc[k] = chuN(nc[k])
                nc.dongHang.thuMuc = nc.dongHang.thuMuc.map(chuN)
                nc.video.thuMuc = nc.video.thuMuc.map(chuN)
                nc.video.theoKieu = nc.video.theoKieu.map(chuN)
            }
            res.json({ success: true, data: { cuaHang: store.name, kieuDay: kieu, ngoaiCay: nc } })
            return
        }
        const pt: any = req.query.phanTich === '0' ? null : await phanTichDriveKengi(sp, { hanMs: 240_000 })
        if (Array.isArray(pt?.nguoiSoHuu)) pt.nguoiSoHuu = pt.nguoiSoHuu.map((x: any) => ({ ...x, email: cheEmail(x.email) }))
        const media = await sp.$queryRawUnsafe(`SELECT "trangThai", COUNT(*)::int AS so, COALESCE(SUM("bytes"), 0)::float8 AS bytes FROM "SanMedia" WHERE "nguon" = 'drive' GROUP BY 1 ORDER BY 1`).catch((e: any) => [{ loi: String(e?.message || e).slice(0, 120) }])
        const chu = (n: any) => (n && typeof n === 'object' && 'bytes' in n ? { ...n, chu: chuDungLuong(n.bytes) } : n)
        if (pt && !pt.loi) {
            for (const k of ['song', 'trung', 'thungRac'] as const) pt.dongHang[k] = chu(pt.dongHang[k])
            for (const k of Object.keys(pt.dongHang.theoTuoi)) pt.dongHang.theoTuoi[k] = chu(pt.dongHang.theoTuoi[k])
            for (const g of ['media', 'khac'] as const) for (const k of ['song', 'thungRac'] as const) pt[g][k] = chu(pt[g][k])
        }
        res.json({
            success: true,
            data: {
                cuaHang: store.name,
                dungLuong: q.docDuoc ? { ...q, chu: { gioiHan: chuDungLuong(q.gioiHan), daDung: chuDungLuong(q.daDung), trongDrive: chuDungLuong(q.trongDrive), thungRac: chuDungLuong(q.thungRac), conTrong: chuDungLuong(q.conTrong) } } : q,
                kieuDay: kieu,
                phanTich: pt,
                mediaTrongSo: media,
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

/**
 * DỌN DRIVE THEO NĂM (05/12/2026 — chủ shop nhắn «dọn dẹp drive giùm, cái nào <năm> xoá hết»). lib/donDriveTheoNam.
 *  · GET  /admin/drive-theo-nam?storeCode=X&nam=YYYY[&chi=video|tat-ca][&boQua=idThuMuc,…] — XEM TRƯỚC, chỉ đọc
 *  · POST /admin/drive-theo-nam/bo-vao-thung-rac {storeCode, nam, chi, boQua, xacNhan} — CHỈ x-admin-key; xacNhan phải
 *    khớp «số tệp/số byte» của lần xem trước. Chỉ CHO VÀO THÙNG RÁC (30 ngày lấy lại được), KHÔNG xoá hẳn.
 * storeCode BẮT BUỘC (không mặc định cửa hàng nào).
 */
function thamSoDonTheoNam(src: any) {
    return {
        storeCode: String(src?.storeCode || '').trim(),
        nam: Number(src?.nam),
        chi: (src?.chi === 'tat-ca' ? 'tat-ca' : 'video') as 'video' | 'tat-ca',
        boQua: (Array.isArray(src?.boQua) ? src.boQua : String(src?.boQua || '').split(',')).map((s: any) => String(s).trim()).filter(Boolean) as string[],
    }
}

router.get('/drive-theo-nam', async (req: Request, res: Response) => {
    try {
        const t = thamSoDonTheoNam(req.query)
        if (!t.storeCode) { res.status(400).json({ success: false, error: 'Thiếu storeCode' }); return }
        const store = await prisma.store.findFirst({ where: { code: t.storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const { lietKeTheoNam } = await import('../lib/donDriveTheoNam')
        const { chuDungLuong } = await import('../lib/dungLuongDrive')
        const kq: any = await lietKeTheoNam(getStorePrisma(store.schema), { nam: t.nam, chi: t.chi, boQua: t.boQua, hanMs: 240_000 })
        if (typeof kq.loi === 'string') { res.status(422).json({ success: false, error: kq.loi }); return }
        const chu = (n: any) => ({ ...n, chu: chuDungLuong(n.bytes) })
        const { chon, ...con } = kq
        res.json({
            success: true,
            data: {
                cuaHang: store.name,
                ...con,
                tong: chu(kq.tong), seBo: chu(kq.seBo), giuLai: chu(kq.giuLai), trongCayKengi: chu(kq.trongCayKengi),
                theoLoai: { video: chu(kq.theoLoai.video), anh: chu(kq.theoLoai.anh), khac: chu(kq.theoLoai.khac) },
                thuMuc: kq.thuMuc.map((m: any) => ({ ...chu(m), seBo: chu(m.seBo) })),
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

router.post('/drive-theo-nam/bo-vao-thung-rac', async (req: Request, res: Response) => {
    const key = req.headers['x-admin-key'] as string
    if (!ADMIN_KEY || !key || !safeEqual(key, ADMIN_KEY)) {
        res.status(403).json({ success: false, error: 'Chỉ chạy được bằng khoá quản trị (x-admin-key)' })
        return
    }
    try {
        const t = thamSoDonTheoNam({ ...(req.query || {}), ...(req.body || {}) })
        const xacNhan = String(req.body?.xacNhan || req.query.xacNhan || '').trim()
        if (!t.storeCode) { res.status(400).json({ success: false, error: 'Thiếu storeCode' }); return }
        const store = await prisma.store.findFirst({ where: { code: t.storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const { boVaoThungRacTheoNam } = await import('../lib/donDriveTheoNam')
        const { chuDungLuong } = await import('../lib/dungLuongDrive')
        const kq: any = await boVaoThungRacTheoNam(getStorePrisma(store.schema), { nam: t.nam, chi: t.chi, boQua: t.boQua, xacNhan })
        // `kq.loi` (chuỗi) = cả lượt bị TỪ CHỐI; tệp lỗi lẻ nằm ở `kq.tepLoi`
        console.log(`[drive-theo-nam] ${t.storeCode} nam=${t.nam} chi=${t.chi} boQua=${t.boQua.length}: ${typeof kq.loi === 'string'
            ? `TU CHOI — ${kq.loi}` : `bo ${kq.daBo.soTep} tep / ${chuDungLuong(kq.daBo.bytes)}, loi ${kq.soLoi}, con ${kq.conLai}${kq.dungSom ? `, dung som ${kq.dungSom}` : ''}`}`)
        if (typeof kq.loi === 'string') { res.status(409).json({ success: false, error: kq.loi, xacNhanMoi: kq.xacNhanMoi }); return }
        res.json({ success: true, data: { ...kq, daBo: { ...kq.daBo, chu: chuDungLuong(kq.daBo.bytes) } } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

router.get('/do-video-dong-hang', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const soNgay = Math.min(60, Math.max(1, parseInt(String(req.query.ngay || '14'), 10) || 14))
        const ma = String(req.query.ma || '').split(',').map(s => s.trim()).filter(Boolean)
        const { doVideoDongHang } = await import('./driveVideos')
        const kq: any = await doVideoDongHang(sp, { soNgay, ma })
        // Mã không ghép được ở cửa hàng này có phải đơn của CỬA HÀNG KHÁC không (cùng bàn
        // đóng gói, cùng thư mục Drive)? Chỉ dò các cửa hàng được nêu tên, tuần tự.
        const khac = String(req.query.cuaHangKhac || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 5)
        const maDo = [...new Set([...(kq.maKhongKhopTatCa || []), ...ma.map(m => m.toUpperCase())])]
        const oCuaHangKhac: any[] = []
        for (const code of khac) {
            const st = await prisma.store.findFirst({ where: { code }, select: { schema: true } })
            if (!st || !maDo.length) { oCuaHangKhac.push({ code, coCuaHang: !!st, so: 0 }); continue }
            const don = await (getStorePrisma(st.schema) as any).onlineOrder.findMany({
                where: { trackingNumber: { in: maDo } },
                select: { orderNumber: true, trackingNumber: true, platform: true, status: true, createdAt: true },
                take: 100,
            })
            oCuaHangKhac.push({ code, so: don.length, mau: don.slice(0, 10) })
        }
        res.json({ success: true, data: { cuaHang: store.name, ...kq, soMaDoCheo: maDo.length, oCuaHangKhac } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

/**
 * ĐO TỐC ĐỘ TẢI VIDEO LÊN DRIVE — GET /admin/do-toc-do-tai-video?storeCode=X&gio=48
 * CHỈ ĐỌC (04/12/2026, chủ shop: "kiểm tra xem sao load video lên lâu"). Từ lúc quay xong (giờ
 * trong tên file) tới lúc file nằm trên Drive mất bao lâu, file nặng bao nhiêu, mấy lượt tải chồng
 * nhau, mấy lần quay bị tải lên hai bản — theo giờ trong ngày và theo người đóng. Xem doTocDoTaiVideo.
 */
router.get('/do-toc-do-tai-video', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const soGio = Math.min(24 * 14, Math.max(1, parseInt(String(req.query.gio || '48'), 10) || 48))
        const { doTocDoTaiVideo } = await import('./driveVideos')
        const t0 = Date.now()
        const kq = await doTocDoTaiVideo(getStorePrisma(store.schema) as any, { soGio })
        res.json({ success: true, data: { cuaHang: store.name, soGio, msDo: Date.now() - t0, ...kq } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

/**
 * BỘ ĐO ĐƯỜNG TẢI KHỐI LÊN DRIVE — POST /admin/do-tai-khoi-drive?storeCode=
 *
 * Chủ shop báo "Mất kết nối khi đang tải lên". Đã đổi sang tải theo KHỐI qua máy
 * chủ. Bộ này chứng minh nửa MÁY CHỦ→GOOGLE chạy được (nửa trình duyệt→máy chủ là
 * CORS thường, vốn đã chạy cho /tai-len): mở phiên rồi gửi HAI khối 256KB thật,
 * xong thì xoá file thử. Không đụng gì tới dữ liệu cửa hàng.
 *
 * CHỈ ĐO. Chạy được ⇒ token + thư mục + giao thức nối tiếp đều ổn từ IP Cloud Run.
 */
router.post('/do-tai-khoi-drive', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)

        const cai = await sp.storeSettings.findFirst({ select: { driveFolderId: true } as any }) as any
        const folderId = cai?.driveFolderId || null
        if (!folderId) { res.json({ success: true, data: { cuaHang: store.name, ketLuan: 'CHƯA khai thư mục Drive — không có gì để thử' } }); return }

        const { layTokenGhiDrive, getStoreDriveWriter } = await import('../lib/driveOAuth')
        const { moPhienResumable, guiKhoiResumable } = await import('../lib/driveChunkUpload')

        const { token, nguon, email } = await layTokenGhiDrive(sp)
        const PHAN = 262144            // 256KB
        const tong = PHAN * 2
        const ten = `_kengi-chunk-test-${Date.now()}.bin`

        const buoc: any = { nguonQuyen: nguon, email: email || null, thuMuc: String(folderId).slice(0, 10) + '…' }
        const url = await moPhienResumable(token, folderId, ten, 'application/octet-stream', tong)
        buoc.moPhien = 'OK'

        const zero = new Uint8Array(PHAN)   // toàn 0, chỉ để thử
        const k0 = await guiKhoiResumable(url, zero, 0, tong)
        buoc.khoi0 = { xong: k0.xong, status: k0.status, daNhan: k0.daNhan }
        const k1 = await guiKhoiResumable(url, zero, PHAN, tong)
        buoc.khoi1 = { xong: k1.xong, status: k1.status, fileId: k1.file?.id || null }

        let daXoa = false
        if (k1.file?.id) {
            try {
                const { drive } = await getStoreDriveWriter(sp)
                await drive.files.delete({ fileId: k1.file.id, supportsAllDrives: true })
                daXoa = true
            } catch (e: any) { buoc.loiXoa = String(e?.message || e).slice(0, 150) }
        }
        buoc.daXoaFileThu = daXoa

        res.json({
            success: true,
            data: {
                cuaHang: store.name,
                ...buoc,
                ketLuan: k1.file?.id
                    ? 'CHẠY ĐƯỢC — máy chủ mở phiên, gửi 2 khối, Drive trả file id. Đường tải khối ổn từ IP Cloud Run.'
                    : 'KHÔNG XONG — xem khoi0/khoi1 để biết kẹt ở đâu.',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * VÌ SAO TRANG ĐÓNG HÀNG KHÔNG THẤY ĐƠN — GET /admin/do-tim-don-san?storeCode=&q=<mã>
 *
 * 09/09/2026: trang kengi.vn/video-online quét mã vận đơn, `/online-orders?search=`
 * trả 200 nhưng ĐÚNG 776 byte cho mọi mã khác nhau (nền 204 là 643) ⇒ danh sách
 * RỖNG. Bộ này chạy CHÍNH phép tìm của route đó để biết đơn có trong máy không,
 * và in dạng `trackingNumber` của các đơn mới nhất — nếu cột đó rỗng thì quét mã
 * vận đơn không bao giờ ra, dù đơn vẫn về đủ.
 * CHỈ ĐỌC.
 */
router.get('/do-tim-don-san', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const q = String(req.query.q || '').trim()

        /* ?tatCa=1 — tìm mã ở MỌI cửa hàng. Sinh ra 10/09/2026 khi một mã vận đơn
         * "đã ghi từ push" theo log mà cửa hàng chính lại không có: webhook chọn
         * schema theo shop_id qua cache, cửa hàng bản sao (demo) có kênh cùng
         * shop_id là ghi nhầm chỗ. Chỉ đọc, tuần tự (pool = 1). */
        if (q && String(req.query.tatCa || '') === '1') {
            const ds = await prisma.store.findMany({ select: { code: true, schema: true } })
            const ra: any[] = []
            for (const st of ds) {
                try {
                    const hit = await (getStorePrisma(st.schema) as any).onlineOrder.findMany({
                        where: { OR: [{ orderNumber: { contains: q, mode: 'insensitive' } }, { trackingNumber: { contains: q, mode: 'insensitive' } }] },
                        select: { orderNumber: true, status: true, trackingNumber: true, channelId: true, updatedAt: true },
                        take: 3,
                    })
                    if (hit.length) ra.push({ cuaHang: st.code, don: hit })
                } catch (e: any) { ra.push({ cuaHang: st.code, loi: String(e?.message || e).slice(0, 120) }) }
            }
            res.json({ success: true, data: { timTheo: q, cuaHangCo: ra } })
            return
        }

        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)

        // Y HỆT dungWhereDon() của GET /online-orders
        const timThay = q ? await sp.onlineOrder.findMany({
            where: {
                OR: [
                    { orderNumber: { contains: q, mode: 'insensitive' } },
                    { customerName: { contains: q, mode: 'insensitive' } },
                    { customerPhone: { contains: q, mode: 'insensitive' } },
                    { trackingNumber: { contains: q, mode: 'insensitive' } },
                ],
            },
            select: {
                orderNumber: true, status: true, trackingNumber: true, platform: true, createdAt: true, shippedAt: true,
                items: { select: { sku: true, productName: true, productId: true, quantity: true } },
            },
            take: 5,
        }) : []

        // Đơn mới nhất — để nhìn DẠNG mã vận đơn đang lưu
        const moiNhat = await sp.onlineOrder.findMany({
            select: {
                orderNumber: true, status: true, trackingNumber: true, platform: true, createdAt: true,
                items: { select: { sku: true, productName: true, productId: true, quantity: true } },
            },
            orderBy: { createdAt: 'desc' }, take: 8,
        })
        /* 10/09/2026 — "đóng hàng không hiện mã hàng": trang đóng gói hiện
         * `item.sku || item.product.sku`, nên dòng KHÔNG có sku VÀ CHƯA liên kết
         * productId là dòng sẽ ra "(hàng chưa có mã)". Đếm thẳng ở đây. */
        const tomTatDong = (o: any) => ({
            ...o,
            soDong: (o.items || []).length,
            daLienKet: (o.items || []).filter((i: any) => i.productId).length,
            seHienKhongMa: (o.items || []).filter((i: any) => !String(i.sku || '').trim() && !i.productId)
                .map((i: any) => String(i.productName || '').slice(0, 50)),
            items: undefined,
        })
        const tong = await sp.onlineOrder.count()
        const coTracking = await sp.onlineOrder.count({ where: { trackingNumber: { not: null } } })
        // Đơn tạo trong 24h qua — đồng bộ còn mang đơn mới về không
        const gan24h = await sp.onlineOrder.count({ where: { createdAt: { gte: new Date(Date.now() - 86400_000) } } })
        const gan24hCoTracking = await sp.onlineOrder.count({
            where: { createdAt: { gte: new Date(Date.now() - 86400_000) }, trackingNumber: { not: null } },
        })

        res.json({
            success: true,
            data: {
                cuaHang: store.name, timTheo: q || '(không truyền q)',
                soDonTimThay: timThay.length, timThay: timThay.map(tomTatDong),
                tongDon: tong, donCoMaVanDon: coTracking,
                don24h: gan24h, don24hCoMaVanDon: gan24hCoTracking,
                donMoiNhat: moiNhat.map(tomTatDong),
                yNghia: 'soDonTimThay=0 mà tổng đơn vẫn lớn ⇒ đơn KHÔNG có trong máy hoặc mã vận đơn lưu khác dạng. '
                    + 'don24hCoMaVanDon nhỏ hơn hẳn don24h ⇒ đơn về nhưng CHƯA có mã vận đơn, quét mã sẽ không ra. '
                    + 'seHienKhongMa có tên ⇒ trang đóng gói sẽ hiện "(hàng chưa có mã)" cho dòng đó (không sku, chưa liên kết productId).',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * TỒN KHO ĐƠN SÀN — GET /admin/do-ton-don-san?storeCode=&soDon=300
 *
 * Soát 09/09/2026: có HAI đường trừ kho cho cùng một đơn, và chúng KHÔNG trừ
 * giống nhau; còn đường hoàn kho thì trừ kiểu này hoàn kiểu kia.
 *   · orderSync.convertOnlineOrderToTransaction — quy đổi đủ: ánh xạ SKU
 *     (conversionRate), mã đã gộp (mergedRate), bung combo → trừ `baseQuantity`.
 *   · PUT /online-orders/:id/status — khớp SKU CHẶT (phân biệt hoa thường, không
 *     tra SkuMapping), không quy đổi, không bung combo → trừ `quantity` thô.
 *   · reverseOnlineOrderEffects — hoàn `quantity` thô của OnlineOrderItem.
 * Cả hai đường trừ đều giành chung cờ `stockDeducted`, nên đường nào chạy trước
 * thì đơn trừ theo kiểu đó — kết quả phụ thuộc thứ tự, không tất định.
 *
 * Bộ này ĐẾM trên dữ liệu thật, không đoán:
 *   A. Đơn đang mang cờ đã trừ: trừ bằng đường nào, và đường PUT có item nào
 *      khớp SKU chặt KHÔNG RA (⇒ cờ đã giành mà kho không hề bị trừ).
 *   B. Đơn đã huỷ/hoàn và đã đảo: Σ(baseQuantity − quantity) = số đơn vị mất
 *      vĩnh viễn vì trừ theo đơn vị gốc mà hoàn theo đơn vị sàn.
 * CHỈ ĐỌC. Chạy tuần tự (pool prod = 1).
 */
router.get('/do-ton-don-san', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const soDon = Math.min(2000, Math.max(50, Number(req.query.soDon) || 300))
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const DAO = ['CANCELLED', 'cancelled', 'TO_RETURN', 'returned']

        // ── A. Đơn đang mang cờ đã trừ ──────────────────────────────────────
        const donA = await sp.onlineOrder.findMany({
            where: { stockDeducted: true },
            select: { id: true, orderNumber: true, status: true, items: { select: { productId: true, sku: true, quantity: true, productName: true } } },
            orderBy: { createdAt: 'desc' }, take: soDon,
        })
        const soHieuA = donA.map((o: any) => `ONLINE-${o.orderNumber}`)
        const txA = soHieuA.length ? await sp.transaction.findMany({
            where: { receiptNumber: { in: soHieuA } },
            select: { receiptNumber: true, status: true, items: { select: { quantity: true, baseQuantity: true } } },
        }) : []
        const banTxA = new Map(txA.map((t: any) => [t.receiptNumber, t]))

        /* SKU cần kiểm khớp CHẶT — đúng phép so của đường PUT:
         * findFirst({ where: { sku } }), phân biệt hoa thường, không trim. */
        const skuCanKiem = [...new Set(donA.flatMap((o: any) => (o.items || [])
            .filter((i: any) => !i.productId && i.sku).map((i: any) => String(i.sku))))] as string[]
        const spKhopChat = skuCanKiem.length ? await sp.product.findMany({
            where: { sku: { in: skuCanKiem } }, select: { sku: true },
        }) : []
        const boSkuChat = new Set(spKhopChat.map((p: any) => String(p.sku)))

        let quaConvert = 0, quaPutStatus = 0
        let itemTruKhong = 0, donTruKhong = 0
        const viDuTruKhong: any[] = []
        for (const o of donA) {
            if (banTxA.has(`ONLINE-${o.orderNumber}`)) { quaConvert++; continue }
            quaPutStatus++
            const hong = (o.items || []).filter((i: any) => !i.productId && !(i.sku && boSkuChat.has(String(i.sku))))
            if (hong.length) {
                donTruKhong++
                itemTruKhong += hong.length
                if (viDuTruKhong.length < 10) {
                    viDuTruKhong.push({ don: o.orderNumber, trangThai: o.status, itemHong: hong.map((i: any) => `${i.sku || '(không SKU)'} ×${i.quantity}`) })
                }
            }
        }

        // ── B. Đơn đã huỷ/hoàn (cờ đã về false = đã đảo) ────────────────────
        const donB = await sp.onlineOrder.findMany({
            where: { status: { in: DAO }, stockDeducted: false },
            select: { id: true, orderNumber: true, status: true, items: { select: { quantity: true } } },
            orderBy: { createdAt: 'desc' }, take: soDon,
        })
        const soHieuB = donB.map((o: any) => `ONLINE-${o.orderNumber}`)
        const txB = soHieuB.length ? await sp.transaction.findMany({
            where: { receiptNumber: { in: soHieuB } },
            select: { receiptNumber: true, status: true, items: { select: { quantity: true, baseQuantity: true, productName: true } } },
        }) : []
        const banTxB = new Map(txB.map((t: any) => [t.receiptNumber, t]))

        let donDaDao = 0, donLechDonVi = 0, tongDonViMat = 0, donComboBung = 0
        const viDuMat: any[] = []
        for (const o of donB) {
            const t: any = banTxB.get(`ONLINE-${o.orderNumber}`)
            if (!t) continue                      // chưa từng lên phiếu ⇒ chưa từng trừ theo đường convert
            donDaDao++
            const lech = (t.items || []).reduce((a: number, it: any) => a + (Math.round(Number(it.baseQuantity) || 0) - (Number(it.quantity) || 0)), 0)
            if ((t.items || []).length > (o.items || []).length) donComboBung++
            if (lech > 0) {
                donLechDonVi++
                tongDonViMat += lech
                if (viDuMat.length < 10) viDuMat.push({ don: o.orderNumber, trangThai: o.status, thieu: lech, phieu: t.receiptNumber })
            }
        }

        /* ── C. Bẫy đã lên nòng chưa? ────────────────────────────────────────
         * Lệch chỉ gây hại khi có mã CẦN QUY ĐỔI hoặc là COMBO đi qua đơn sàn.
         * Không có mã nào như vậy thì hai đường trừ ra cùng một số ⇒ chưa nổ,
         * nhưng nổ ngay lần đầu chủ shop khai ánh xạ vỉ→cái hoặc bán combo. */
        const soAnhXaQuyDoi = await sp.skuMapping.count({ where: { conversionRate: { not: 1 } } }).catch(() => -1)
        const soAnhXaCombo = await sp.skuMapping.count({ where: { bundleId: { not: null } } }).catch(() => -1)
        const soMaDaGop = await sp.product.count({ where: { mergedIntoId: { not: null } } }).catch(() => -1)
        const soMaCombo = await sp.product.count({ where: { bundleId: { not: null } } }).catch(() => -1)

        // SKU nào ĐANG bán online mà lại nằm trong nhóm cần quy đổi/bung combo
        const skuDonGanDay = [...new Set(donA.flatMap((o: any) => (o.items || []).map((i: any) => String(i.sku || '')).filter(Boolean)))] as string[]
        const anhXaDinh = skuDonGanDay.length ? await sp.skuMapping.findMany({
            where: { platformSku: { in: skuDonGanDay }, OR: [{ conversionRate: { not: 1 } }, { bundleId: { not: null } }] },
            select: { platformSku: true, conversionRate: true, bundleId: true }, take: 20,
        }).catch(() => []) : []

        res.json({
            success: true,
            data: {
                cuaHang: store.name, tranQuet: soDon,
                C_nguyCoDangCho: {
                    anhXaSkuCoQuyDoi: soAnhXaQuyDoi,
                    anhXaSkuLaCombo: soAnhXaCombo,
                    maDaGop: soMaDaGop,
                    maLaCombo: soMaCombo,
                    skuDangBanOnlineCanQuyDoi: anhXaDinh,
                    yNghia: 'Tất cả bằng 0 ⇒ hai đường trừ hiện ra CÙNG một số nên lệch chưa gây hại. '
                        + 'Khác 0 ⇒ bẫy đã lên nòng: chỉ cần đơn của mã đó đi qua đường PUT trạng thái, hoặc bị huỷ sau khi đã convert.',
                },
                A_dangTruKho: {
                    daQuet: donA.length, chamTran: donA.length >= soDon,
                    quaDuongConvert: quaConvert,
                    quaDuongPutStatus: quaPutStatus,
                    donCoItemKhongTruDuoc: donTruKhong,
                    soItemKhongTruDuoc: itemTruKhong,
                    viDu: viDuTruKhong,
                    yNghia: 'quaDuongPutStatus = trừ bằng SỐ LƯỢNG SÀN (không quy đổi, không bung combo). '
                        + 'donCoItemKhongTruDuoc = cờ stockDeducted ĐÃ giành nhưng khớp SKU chặt không ra ⇒ kho KHÔNG hề bị trừ, '
                        + 'và đường convert về sau thấy cờ=true nên bỏ qua vĩnh viễn.',
                },
                B_daHuyHoanVaDaDao: {
                    daQuet: donB.length, chamTran: donB.length >= soDon,
                    donTungLenPhieu: donDaDao,
                    donHoanThieu: donLechDonVi,
                    tongDonViHoanThieu: tongDonViMat,
                    donComboBung: donComboBung,
                    viDu: viDuMat,
                    yNghia: 'Trừ theo baseQuantity (đơn vị gốc) mà hoàn theo quantity (đơn vị sàn) ⇒ mỗi đơn mất '
                        + '(baseQuantity − quantity) đơn vị VĨNH VIỄN. donComboBung = phiếu có nhiều dòng hơn đơn ⇒ '
                        + 'đã trừ vào THÀNH PHẦN combo nhưng hoàn vào mã combo/không mã.',
                },
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * TIẾN TRÌNH ĐĂNG VIDEO ĐANG DỞ — GET /admin/do-tien-trinh-dang?storeCode=
 * Chủ shop báo "treo": web đứng im khi máy chủ đang tải khối. Bộ này đọc thẳng
 * SanMedia.tienTrinhDang (ghi sau MỖI khối) để biết đang ở khối mấy, sửa lúc nào.
 * CHỈ ĐỌC.
 */
router.get('/do-tien-trinh-dang', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const ds = await sp.sanMedia.findMany({
            where: { OR: [{ trangThai: { in: ['cho_dang', 'loi', 'da_dang', 'da_len_lich'] } }, { tienTrinhDang: { not: null } }] } as any,
            select: { id: true, ten: true, trangThai: true, loiCuoi: true, maTrenSan: true, dangLuc: true, tienTrinhDang: true, updatedAt: true } as any,
            orderBy: { updatedAt: 'desc' }, take: 20,
        })
        res.json({
            success: true,
            data: {
                cuaHang: store.name, luc: new Date().toISOString(),
                media: ds.map((m: any) => {
                    let tt: any = null
                    try { tt = m.tienTrinhDang ? JSON.parse(m.tienTrinhDang) : null } catch { tt = { loiDoc: true } }
                    return { id: m.id, ten: m.ten, trangThai: m.trangThai, loiCuoi: m.loiCuoi, maTrenSan: m.maTrenSan, dangLuc: m.dangLuc, suaLuc: m.updatedAt, tienTrinh: tt }
                }),
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

/**
 * SHOPEE CHẶN Ở MỨC NÀO? — POST /admin/do-trang-thai-video-shopee?storeCode=  (kèm -d '{}')
 *
 * `post_video` trả `copyright_not_agree`. Chủ shop báo Kênh Người Bán KHÔNG có mục
 * Shopee Video để bấm đồng ý. Trước khi chỉ đường tiếp (đã chỉ sai hai lần), hỏi
 * thẳng Shopee bằng token của gian hàng:
 *   1. get_video_list  — tài khoản có được dùng Shopee Video không?
 *   2. post_video với video_upload_id GIẢ — nếu vẫn `copyright_not_agree` (chứ không
 *      phải "video_upload_id is illegal") thì cổng điều khoản chặn TRƯỚC khi xét
 *      tham số ⇒ vướng ở MỨC TÀI KHOẢN, không liên quan video của chủ shop.
 * CHỈ ĐỌC (post_video với id giả không tạo được gì).
 */
router.post('/do-trang-thai-video-shopee', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        /* ?kenh=<tên gian> chọn đúng gian; không có thì lấy gian uỷ quyền video mới nhất.
         * Bản cũ `findFirst` không sắp xếp — cửa hàng nhiều gian Shopee là trúng gian tuỳ ý. */
        const tenKenh = String(req.query.kenh || '').trim()
        const ch = await sp.onlineChannel.findFirst({
            where: { platform: 'shopee', videoUserId: { not: null }, ...(tenKenh ? { name: tenKenh } : {}) } as any,
            orderBy: { updatedAt: 'desc' } as any,
        })
        if (!ch) { res.json({ success: true, data: { ketLuan: 'Chưa có kênh Shopee nào uỷ quyền video' } }); return }

        const { layTokenVideoShopee } = await import('../lib/shopeeVideoAuth')
        const { svc, accessToken, userId } = await layTokenVideoShopee(sp, ch.id)
        const cred = { accessToken, userId }
        const tom = (r: any) => ({ error: r?.error ?? null, message: r?.message ?? null, requestId: r?.request_id ?? null, coDuLieu: !!r?.response })
        const ra: any = { kenh: ch.name, videoUserId: userId }

        /* get_video_list (list_type 1 = nháp, 2 = đã đăng). Tham số là `page_no`, KHÔNG
         * phải `page` (26/09/2026: gửi `page` thì Shopee trả "page and page_size can not
         * empty"). Trả kèm số video + vài dòng đầu: sau khi chủ shop đăng tay một video
         * trong ứng dụng Shopee (điều kiện Shopee đòi để mở cổng điều khoản), list_type=2
         * cho biết tài khoản ĐÃ UỶ QUYỀN có thật sự đăng được video nào chưa. */
        for (const lt of [1, 2]) {
            try {
                const r = await svc.goiNguoiDung('/api/v2/video/get_video_list', 'GET', cred, { list_type: lt, page_no: 1, page_size: 20 })
                const ds: any[] = Array.isArray(r?.response?.list) ? r.response.list : (r?.response?.list ? [r.response.list] : [])
                ra[`getVideoList_type${lt}`] = {
                    ...tom(r), tongSo: r?.response?.total_count ?? null,
                    mau: ds.slice(0, 5).map((v: any) => ({
                        status: v?.status, caption: String(v?.caption || '').slice(0, 60),
                        postTime: v?.post_time ? new Date(Number(v.post_time)).toISOString() : null,
                        updateTime: v?.update_time ? new Date(Number(v.update_time)).toISOString() : null,
                    })),
                }
            } catch (e: any) { ra[`getVideoList_type${lt}`] = { loiNem: String(e?.message || e).slice(0, 200) } }
        }

        try { ra.postVideoIdGia = tom(await svc.goiNguoiDung('/api/v2/video/post_video', 'POST', cred, undefined, { video_upload_id_list: ['sg-kengi-khong-co-that'] })) }
        catch (e: any) { ra.postVideoIdGia = { loiNem: String(e?.message || e).slice(0, 200) } }

        const chanMucTaiKhoan = ra.postVideoIdGia?.error === 'copyright_not_agree'
        const docDuoc = !ra.getVideoList_type1?.error || !ra.getVideoList_type2?.error
        res.json({
            success: true,
            data: {
                cuaHang: store.name, ...ra,
                ketLuan: (chanMucTaiKhoan
                    ? 'CHẶN Ở MỨC TÀI KHOẢN: id giả cũng ra copyright_not_agree ⇒ cổng điều khoản xét TRƯỚC tham số. Video của chủ shop không có lỗi gì.'
                    : 'KHÔNG chặn ở mức tài khoản (id giả ra lỗi tham số) ⇒ vướng ở chính video/phiên tải.')
                    + (docDuoc
                        ? ' · get_video_list ĐỌC ĐƯỢC ⇒ app CÓ quyền nhóm Video cho gian này, không phải thiếu quyền.'
                        : ' · get_video_list cũng hỏng — xem lỗi để biết là quyền hay tham số.'),
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * BỘ ĐO CHỮ KÝ SHOPEE VIDEO — POST /admin/do-ky-shopee-video?storeCode=  (kèm -d '{}')
 *
 * Chủ shop bấm Đăng thì Shopee trả `init_video_upload: error_sign — Wrong sign`.
 * Tài liệu nói hai nhóm hai chữ ký (v2.media.* ký partner, v2.video.* ký user).
 * Bộ này CHẠY THẬT từng bước với khối rác nhỏ rồi huỷ phiên, để nhìn thấy Shopee
 * trả gì cho từng chữ ký — không cần chủ shop bấm lại để thử hộ:
 *   1. init_video_upload (ký partner)  → mong: có video_upload_id (qua được chữ ký)
 *   2. upload_video_part (ký partner, multipart qua Tino) → mong: error rỗng
 *   3. cancel_video_upload (ký partner) → dọn phiên thử
 *   4. get_cover_list (ký user, id giả) → mong: lỗi NGHIỆP VỤ (id illegal), KHÔNG phải error_sign
 * Không đụng dữ liệu cửa hàng. Cần kênh đã uỷ quyền video (videoUserId).
 */
router.post('/do-ky-shopee-video', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const ch = await sp.onlineChannel.findFirst({ where: { platform: 'shopee', videoUserId: { not: null } } as any })
        if (!ch) { res.json({ success: true, data: { ketLuan: 'Chưa có kênh Shopee nào uỷ quyền video — không có gì để thử' } }); return }

        const { layTokenVideoShopee } = await import('../lib/shopeeVideoAuth')
        const { svc, accessToken, userId } = await layTokenVideoShopee(sp, ch.id)
        const cred = { accessToken, userId }
        const tom = (r: any) => ({ error: r?.error ?? null, message: r?.message ?? null, requestId: r?.request_id ?? null })
        const buoc: any = { kenh: ch.name, videoUserId: userId }

        // 1. init (partner)
        const PHAN = 262144
        const r1 = await svc.goiCong('/api/v2/media/init_video_upload', 'POST', undefined, {
            business: 3, scene: 1, file_name: '_kengi-sign-test.mp4', file_size: PHAN, duration: 5,
        })
        buoc.init = { ...tom(r1), videoUploadId: r1?.response?.video_upload_id ?? null, partSize: r1?.response?.part_size ?? null }
        const id = r1?.response?.video_upload_id

        /* Mỗi bước bọc riêng: bước 2 ném lỗi (proxy Tino 403) từng nuốt mất kết
         * quả bước 1 — bộ đo phải trả về MỌI thứ đã đo được, không phải chỉ lỗi cuối. */
        // 2. một khối rác (partner, multipart)
        if (id) {
            try {
                const zero = new Uint8Array(PHAN)
                const md5 = (await import('crypto')).createHash('md5').update(zero).digest('hex')
                const r2 = await svc.taiKhoiMedia({ video_upload_id: id, part_seq: 0, part_md5: md5 }, zero)
                buoc.uploadPart = tom(r2)
            } catch (e: any) {
                buoc.uploadPart = { loiNem: String(e?.message || e).slice(0, 300) }
            }
            // 3. dọn
            try {
                const r3 = await svc.goiCong('/api/v2/media/cancel_video_upload', 'POST', undefined, { video_upload_id: id })
                buoc.cancel = tom(r3)
            } catch (e: any) {
                buoc.cancel = { loiNem: String(e?.message || e).slice(0, 200) }
            }
        }

        // 4. user-type với id giả — phải là lỗi nghiệp vụ, không phải error_sign
        try {
            const r4 = await svc.goiNguoiDung('/api/v2/video/get_cover_list', 'GET', cred, { video_upload_id: 'sg-kengi-test' })
            buoc.coverListUserSign = tom(r4)
        } catch (e: any) {
            buoc.coverListUserSign = { loiNem: String(e?.message || e).slice(0, 200) }
        }
        const r4: any = buoc.coverListUserSign

        const kyMediaOk = !!id
        const kyUserOk = r4?.error !== 'error_sign'
        res.json({
            success: true,
            data: {
                cuaHang: store.name, ...buoc,
                ketLuan: `${kyMediaOk ? 'ký v2.media.* (partner) QUA' : 'ký v2.media.* VẪN SAI'} · ${kyUserOk ? 'ký v2.video.* (user) QUA' : 'ký v2.video.* SAI'}`,
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * ĐƠN SÀN THEO TRẠNG THÁI × ĐÃ LÊN PHIẾU CHƯA — GET /admin/do-don-len-phieu?storeCode=
 *
 * Chủ shop 07/09/2026 muốn "đơn đã XÁC NHẬN mới ghi vào đơn giao dịch". Trước khi
 * sửa phải biết thực tế: trạng thái nào đang lên phiếu, và có đơn CHƯA xác nhận
 * nào đã lỡ có phiếu chưa. Đếm THẲNG trên dữ liệu, đừng tin danh sách hằng số
 * trong code — code là ý định, dữ liệu mới là sự thật.
 *
 * CHỈ ĐỌC.
 */
router.get('/do-don-len-phieu', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)

        const rows: any[] = await sp.$queryRawUnsafe(`
            SELECT o."platform", o."status",
                   COUNT(*)::int AS so_don,
                   COUNT(t.id)::int AS co_phieu,
                   COALESCE(SUM(o."subtotal"),0)::float8 AS doanh_thu,
                   COALESCE(SUM(CASE WHEN t.id IS NOT NULL THEN o."subtotal" ELSE 0 END),0)::float8 AS doanh_thu_da_len_phieu
            FROM "OnlineOrder" o
            LEFT JOIN "Transaction" t ON t."receiptNumber" = 'ONLINE-' || o."orderNumber"
            GROUP BY o."platform", o."status"
            ORDER BY COUNT(*) DESC`)

        res.json({
            success: true,
            data: {
                cuaHang: store.name,
                theoTrangThai: rows.map(r => ({
                    san: r.platform, trangThai: r.status,
                    soDon: Number(r.so_don), coPhieu: Number(r.co_phieu),
                    chuaCoPhieu: Number(r.so_don) - Number(r.co_phieu),
                    doanhThu: Math.round(Number(r.doanh_thu) || 0),
                    doanhThuDaLenPhieu: Math.round(Number(r.doanh_thu_da_len_phieu) || 0),
                })),
                yNghia: 'coPhieu = đã có Transaction ONLINE-<mã đơn>. Trạng thái CHƯA xác nhận '
                    + '(UNPAID/ON_HOLD/pending) mà coPhieu > 0 nghĩa là đã lỡ ghi vào sổ.',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * VÁ THẲNG MẪU IN TRÊN MÁY CHỦ — POST /admin/va-mau-in?apply=1
 *
 * 08/09/2026, sau BA lượt vá phía web đều trượt. Lý do đo được:
 *  · mẫu mang `daSuaTay: true` (do chính bước chuyển đổi v10→v11 tự gắn) nên mọi
 *    bước vá phía web cố ý bỏ qua;
 *  · lúc IN thì mẫu lấy từ máy người dùng (`usePrintTemplateStore`), không phải
 *    từ máy chủ — nên vá ở máy chủ mà không ai kéo về cũng vô ích;
 *  · nhưng `keoMauInVeMay()` hoà theo "bản nào sửa SAU thì thắng" và **KHÔNG xét
 *    `daSuaTay`** ⇒ chỉ cần bản trên máy chủ mới hơn là nó kéo về đè.
 *
 * Nên đường chắc ăn nhất là sửa THẲNG bản trên máy chủ rồi để đồng bộ đẩy xuống.
 *
 * Chỉ đổi ĐÚNG chuỗi trong đúng ô, KHÔNG thay cả mẫu — mẫu này người dùng có thể
 * đã sửa thật (logo, lời cảm ơn…), thay cả là xoá mất.
 * MẶC ĐỊNH CHẠY THỬ; phải có apply=1 mới ghi.
 */
/**
 * SỬA VÒNG LẶP DÒNG HÀNG BỊ TRÌNH SOẠN ĐẨY VĂNG RA NGOÀI BẢNG.
 *
 * Đo trên HUTI 08/09/2026: `{{#each_item}}` và `{{/each_item}}` nằm CẠNH NHAU
 * thành một khối RỖNG ngay trước `<table>`, còn dòng hàng `<tr>{{stt}}…` thì
 * trần trụi trong `<tbody>`, không có vòng lặp nào bọc.
 *
 * Đây là hành vi chuẩn của trình duyệt chứ không phải người dùng nghịch: chữ nằm
 * thẳng trong `<table>` mà không nằm trong ô nào thì bộ dựng HTML **bê ra trước
 * bảng** (foster parenting). Trình soạn mẫu đi một vòng qua DOM là dính. Dấu vết
 * đi kèm luôn: `<tbody>` tự mọc ra, `<br/>` rút thành `<br>`.
 *
 * Hậu quả khi in: dòng hàng không lặp, mà token trong đó cũng không được thay →
 * bước cuối quét sạch token còn sót thành rỗng ⇒ **bảng hàng in ra TRỐNG TRƠN**.
 * Hỏng câm, không một dòng lỗi nào.
 *
 * Trả null khi không dính, để bên gọi phân biệt "không cần sửa" với "đã sửa".
 */
function suaVongLapDongHang(html: string): { moi: string; viTri: string } | null {
    // Chỉ nhận đúng ca đã đo: có khối each_item RỖNG.
    const khoiRong = /\s*\{\{#each_item\}\}\s*\{\{\/each_item\}\}\s*/
    if (!khoiRong.test(html)) return null

    const iStt = html.indexOf('{{stt}}')
    if (iStt < 0) return null

    // Dòng hàng đã nằm trong vòng lặp rồi thì thôi — đừng lồng thêm lần nữa.
    const truoc = html.slice(0, iStt)
    if (truoc.lastIndexOf('{{#each_item}}') > truoc.lastIndexOf('{{/each_item}}')) return null

    let ra = html.replace(khoiRong, '\n  ')

    const j = ra.indexOf('{{stt}}')
    const moTr = ra.lastIndexOf('<tr>', j)
    const dongTr = ra.indexOf('</tr>', j)
    if (moTr < 0 || dongTr < 0) return null

    ra = ra.slice(0, moTr)
        + '{{#each_item}}\n      '
        + ra.slice(moTr, dongTr + 5)
        + '\n      {{/each_item}}'
        + ra.slice(dongTr + 5)

    return { moi: ra, viTri: 'bọc lại dòng hàng chứa {{stt}} và bỏ khối each_item rỗng' }
}

router.post('/va-mau-in', async (req: Request, res: Response) => {
    try {
        const apply = String(req.query.apply ?? req.body?.apply ?? '') === '1'
        const chiStore = String(req.query.storeCode || '').trim()

        /* Danh sách vá: đổi ĐÚNG chuỗi này thành chuỗi kia. Thêm ca mới thì thêm
         * dòng, đừng viết hàm sửa HTML thông minh — mẫu là của người dùng. */
        const VA: Array<{ id: string; tu: string; thanh: string; vi: string }> = [
            {
                id: 'tpl-receipt',
                tu: 'text-align:right;">{{giamGiaSP}}</td>',
                thanh: 'text-align:right;">{{giamGiaDonVi}}</td>',
                vi: 'Cột Chiết khấu phải là chiết khấu TRÊN MỘT ĐƠN VỊ, không phải cả dòng',
            },
            /* Hai ca dưới là của bản v13→v14 (07/09) — các cửa hàng phụ chưa từng
             * mở web sau lượt đó nên bản trên máy chủ vẫn là bản trước v14. */
            {
                id: 'tpl-receipt',
                tu: 'width:10%;">CK</th>',
                thanh: 'width:10%;">Chiết khấu</th>',
                vi: 'Tiêu đề cột "CK" viết tắt khó hiểu → "Chiết khấu"',
            },
            {
                id: 'tpl-receipt',
                tu: 'text-align:right;">{{donGia}}</td>',
                thanh: 'text-align:right;">{{donGiaCK}}</td>',
                vi: 'Ô Đơn giá hiện giá SAU chiết khấu, xuống dòng là giá gốc gạch ngang',
            },
        ]

        const ds = await prisma.store.findMany({
            where: chiStore ? { code: chiStore } : {},
            select: { code: true, name: true, schema: true },
        })
        const ra: any[] = []
        for (const st of ds) {
            const sp: any = getStorePrisma(st.schema)
            const o: any = { cuaHang: st.code, sua: 0, boQua: 0, chiTiet: [] as any[] }
            try {
                for (const v of VA) {
                    const t = await sp.printTemplate.findFirst({ where: { id: v.id }, select: { id: true, htmlSource: true } as any })
                    if (!t) { o.boQua++; o.chiTiet.push({ id: v.id, ketQua: 'không có mẫu này' }); continue }
                    const html = String(t.htmlSource || '')
                    if (!html.includes(v.tu)) { o.boQua++; o.chiTiet.push({ id: v.id, ketQua: 'không thấy chuỗi cũ — có thể đã vá rồi' }); continue }
                    const moi = html.split(v.tu).join(v.thanh)
                    if (apply) {
                        /* Nhích updatedAt để bản này THẮNG ở phép hoà của máy người
                         * dùng — không nhích thì kéo về vẫn thua bản trong máy. */
                        await sp.printTemplate.update({
                            where: { id: t.id },
                            data: { htmlSource: moi, updatedAt: new Date() } as any,
                        })
                    }
                    o.sua++
                    o.chiTiet.push({ id: v.id, ketQua: apply ? 'ĐÃ VÁ' : 'sẽ vá (chạy thử)', vi: v.vi })
                }

                /* Bước 2 — sửa vòng lặp dòng hàng bị đẩy văng (xem hàm ở trên).
                 * Đọc LẠI từ máy chủ vì bước 1 vừa có thể ghi đè. */
                const t2 = await sp.printTemplate.findFirst({ where: { id: 'tpl-receipt' }, select: { id: true, htmlSource: true } as any })
                if (t2) {
                    const r = suaVongLapDongHang(String(t2.htmlSource || ''))
                    if (r) {
                        if (apply) {
                            await sp.printTemplate.update({
                                where: { id: t2.id },
                                data: { htmlSource: r.moi, updatedAt: new Date() } as any,
                            })
                        }
                        o.sua++
                        o.chiTiet.push({
                            id: 'tpl-receipt',
                            ketQua: apply ? 'ĐÃ SỬA VÒNG LẶP' : 'sẽ sửa vòng lặp (chạy thử)',
                            vi: 'Vòng lặp dòng hàng bị trình soạn đẩy ra ngoài bảng ⇒ hoá đơn in ra KHÔNG CÓ DÒNG HÀNG NÀO. ' + r.viTri,
                        })
                    }
                }
            } catch (e: any) {
                o.loi = String(e?.message || e).slice(0, 160)
            }
            ra.push(o)
        }

        res.json({
            success: true,
            data: {
                cheDo: apply ? 'GHI THẬT' : 'CHỈ CHẠY THỬ (không ghi)',
                cuaHang: ra,
                tongSua: ra.reduce((a, x) => a + (x.sua || 0), 0),
                yNghia: 'Sau khi vá, máy người dùng kéo về ở lần mở web kế tiếp vì bản máy chủ mới hơn. '
                    + 'keoMauInVeMay KHÔNG xét daSuaTay nên đường này đi được cả với mẫu đã đánh dấu sửa tay.',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/**
 * MẪU IN TRÊN MÁY CHỦ ĐANG LÀ BẢN NÀO — GET /admin/do-mau-in?storeCode=&id=tpl-receipt
 *
 * 08/09/2026: sửa mẫu hoá đơn, deploy đúng, mà chủ shop in ra VẪN mẫu cũ ba lần.
 * Đoán mãi không ra vì không ai nhìn được bản trên máy chủ. Bộ này đọc thẳng:
 * mẫu nào, sửa lúc nào, có mang dấu vết bản CŨ không.
 *
 * CHỈ ĐỌC, KHÔNG trả toàn bộ HTML (rất dài) — chỉ trả dấu vết cần cho chẩn đoán.
 */
router.get('/do-mau-in', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const chiId = String(req.query.id || '').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)

        // `mauIn` (không đặt `ds` — check:cotma ghép nhầm với `const ds` của route khác phía trên, tưởng đọc cột Store)
        let mauIn: any[] = []
        try {
            mauIn = await sp.printTemplate.findMany({
                where: chiId ? { id: chiId } : {},
                select: { id: true, name: true, htmlSource: true, updatedAt: true, isBuiltIn: true, daSuaTay: true } as any,
                take: 50,
            })
        } catch (e: any) {
            res.json({ success: true, data: { cuaHang: store.name, coBang: false, loi: String(e?.message || e).slice(0, 200) } })
            return
        }

        res.json({
            success: true,
            data: {
                cuaHang: store.name,
                coBang: true,
                soMau: mauIn.length,
                mau: mauIn.map((t: any) => {
                    const h = String(t.htmlSource || '')
                    return {
                        id: t.id, ten: t.name, suaLuc: t.updatedAt,
                        isBuiltIn: t.isBuiltIn ?? null, daSuaTay: t.daSuaTay ?? null,
                        dai: h.length,
                        // Dấu vết phân biệt bản CŨ với bản MỚI của mẫu hoá đơn A4
                        coTieuDeCK_cu: h.includes('width:10%;">CK</th>'),
                        coChietKhau_moi: h.includes('>Chiết khấu</th>'),
                        oDonGia_cu: h.includes('text-align:right;">{{donGia}}</td>'),
                        oDonGia_moi: h.includes('{{donGiaCK}}'),
                        oCK_caDong_cu: h.includes('text-align:right;">{{giamGiaSP}}</td>'),
                        oCK_donVi_moi: h.includes('{{giamGiaDonVi}}'),
                        /* ?raw=1: trả nguyên HTML để so hai cửa hàng với nhau.
                         * Cần khi độ dài lệch mà không biết phần lệch là sửa
                         * thật của chủ shop hay rác — đoán tiếp là mất dữ liệu. */
                        ...(String(req.query.raw || '') === '1' ? { html: h } : {}),
                    }
                }),
                yNghia: 'oCK_caDong_cu = true nghĩa là máy chủ VẪN giữ bản cũ; máy nào kéo về cũng ra mẫu cũ.',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

/* Có thiết bị nào nhận push không — GET /admin/do-thiet-bi?storeCode=  (CHỈ ĐỌC, không trả token) */
router.get('/do-thiet-bi', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        /* Hai phép đo ĐỘC LẬP. Bản đầu thoát sớm khi thiếu bảng DeviceToken nên 8/11
         * cửa hàng không hề được đo cột loiNhuanThapBaoLuc — cửa sổ đo hẹp hơn vật
         * cần đo, "không đo" nhìn y như "không có". */
        let rows: any[] = []
        let loiThietBi: string | null = null
        try {
            // bảng tạo lười: dò trước (to_regclass không lỗi) — đọc thẳng cửa hàng chưa có bảng là Prisma in một dòng 42P01 (17/11/2026)
            const { coBangDeviceToken } = await import('./notifications')
            if ((await coBangDeviceToken(sp)) === false) loiThietBi = 'chưa có bảng DeviceToken'
            else rows = await sp.$queryRawUnsafe(`SELECT "updatedAt" FROM "DeviceToken" ORDER BY "updatedAt" DESC LIMIT 100`)
        } catch (e: any) { loiThietBi = String(e?.message || e).slice(0, 120) }

        let daBao: number | null = null
        let loiCot: string | null = null
        try {
            daBao = await sp.onlineOrder.count({ where: { loiNhuanThapBaoLuc: { not: null } } })
        } catch (e: any) { loiCot = String(e?.message || e).slice(0, 120) }

        res.json({
            success: true,
            data: {
                cuaHang: store.name,
                soThietBi: rows.length,
                capNhatGanNhat: rows[0]?.updatedAt ?? null,
                ghiChu: loiThietBi ? 'Bảng DeviceToken chưa có → chưa thiết bị nào đăng ký push.' : undefined,
                loiThietBi: loiThietBi || undefined,
                coCotBaoLuc: loiCot === null,
                donDaCanhBaoLoiNhuanThap: daBao,
                loiCot: loiCot || undefined,
                nguong: Number(process.env.NGUONG_LOI_NHUAN_THAP || 5),
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

router.post('/lay-phi-tiktok', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || req.body?.storeCode || 'KENGISTORE').trim()
        const take = Math.min(400, Math.max(1, Number(req.query.take ?? req.body?.take) || 100))
        const chiThu = String(req.query.thu ?? req.body?.thu ?? '') === '1'
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const { TikTokService } = await import('../services/platforms/tiktok')
        const kenhDs: any[] = await sp.onlineChannel.findMany({
            where: { platform: 'tiktok', status: 'active', accessToken: { not: null } },
        })
        const batDau = Date.now()
        const ra: any[] = []
        for (const ch of kenhDs) {
            const svc: any = new (TikTokService as any)({
                apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
                accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
                shopId: ch.shopId || undefined,
            })
            const whereCho = {
                channelId: ch.id, platformFee: 0,
                status: { notIn: ['cancelled', 'CANCELLED', 'UNPAID'] },
                externalOrderId: { not: null },
                createdAt: { gte: new Date(Date.now() - 45 * 86400_000) },
            }
            const tongCho = await sp.onlineOrder.count({ where: whereCho })
            /* CŨ NHẤT TRƯỚC. Lượt đầu (06/09) quét mới-nhất-trước: 200/200 đơn đều
             * chưa được TikTok chốt statement (175) hoặc bị chặn tốc độ (25) — đúng
             * nhóm ít khả năng đã quyết toán nhất, nên không trả lời được câu
             * "có lấy được không". Đơn cũ trong cửa sổ 45 ngày mới là thứ cần hỏi. */
            const orders: any[] = await sp.onlineOrder.findMany({
                where: whereCho, select: { id: true, externalOrderId: true, orderNumber: true, createdAt: true },
                orderBy: { createdAt: 'asc' }, take,
            })
            const idVuaDoiSoat: string[] = []
            const k = { kenh: ch.name, tongDangCho: tongCho, quet: orders.length, ok: 0, chuaQuyetToan: 0, biChanTocDo: 0, loiKhac: 0, dungVi240s: 0, loiMau: [] as string[], viDuOk: [] as any[], conCho: tongCho }
            await mapWithConcurrency(orders, async (o: any) => {
                if (Date.now() - batDau > 240_000) { k.dungVi240s++; return }
                const id = String(o.externalOrderId || '').replace(/^TIK-/i, '')
                try {
                    const { url, headers } = svc.buildUrl(`/finance/202309/orders/${id}/statement_transactions`, {})
                    const data = await svc.httpGet(url, headers)
                    const code = Number(data?.code)
                    if (code === 36009002) { k.biChanTocDo++ }
                    else if (code !== 0) { k.loiKhac++; if (k.loiMau.length < 3) k.loiMau.push(`${o.orderNumber}: [${code}] ${String(data?.message || '').slice(0, 120)}`) }
                    else {
                        const txs: any[] = data?.data?.statement_transactions || []
                        if (!txs.length) { k.chuaQuyetToan++ }
                        else {
                            let settlement = 0, fee = 0, revenue = 0
                            for (const t of txs) {
                                settlement += Number(t.settlement_amount || 0)
                                revenue += Number(t.revenue_amount || 0)
                                fee += Math.abs(Number(t.fee_amount ?? t.fee_and_tax_amount ?? t.fee_tax_amount ?? 0))
                            }
                            if (fee === 0 && revenue > settlement) fee = revenue - settlement
                            if (settlement > 0 || fee > 0) {
                                if (!chiThu) { await sp.onlineOrder.update({ where: { id: o.id }, data: { platformFee: Math.round(fee), netRevenue: Math.round(settlement) } }); idVuaDoiSoat.push(o.id) }
                                k.ok++
                                if (k.viDuOk.length < 3) k.viDuOk.push({ ma: o.orderNumber, phi: Math.round(fee), thucNhan: Math.round(settlement), revenueTikTok: Math.round(revenue) })
                            } else k.chuaQuyetToan++
                        }
                    }
                } catch (e: any) {
                    // cổng tài chính TikTok (lib/congTaiChinhTikTok) ném khi bị bóp hạn mức / đang nghỉ — vẫn là "bị chặn tốc độ"
                    if (laLoiTikTokGioiHan(e)) { k.biChanTocDo++ }
                    else {
                        k.loiKhac++
                        if (k.loiMau.length < 3) k.loiMau.push(`${o.orderNumber}: ${String(e?.message || e).slice(0, 120)}`)
                    }
                }
                await new Promise(r => setTimeout(r, 350))
            }, 2)
            k.conCho = chiThu ? tongCho : await sp.onlineOrder.count({ where: whereCho })
            if (idVuaDoiSoat.length) {
                try {
                    const { canhBaoLoiNhuanThap } = await import('../lib/canhBaoLoiNhuanThap')
                    ;(k as any).canhBaoLoiNhuanThap = await canhBaoLoiNhuanThap(sp, idVuaDoiSoat)
                } catch (e: any) { (k as any).canhBaoLoiNhuanThap = { loi: String(e?.message || e).slice(0, 120) } }
            }
            ra.push(k)
        }
        res.json({
            success: true,
            data: {
                cuaHang: store.name, cheDo: chiThu ? 'CHỈ PHÂN LOẠI (không ghi)' : 'GHI PHÍ THẬT',
                giay: Math.round((Date.now() - batDau) / 1000), kenh: ra,
                yNghia: 'chuaQuyetToan = TikTok chưa chốt statement (đơn mới giao, thường 1–2 tuần) — không phải lỗi, để "—". biChanTocDo = 36009002, vòng sau quét lại.',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

router.get('/do-statement-tho', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const code = String(req.query.code || '').trim().replace(/^ONLINE-/i, '').replace(/^TIK-/i, '')
        if (!code) { res.status(400).json({ success: false, error: 'thiếu ?code=' }); return }
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const don = await sp.onlineOrder.findFirst({
            where: { OR: [{ externalOrderId: code }, { externalOrderId: `TIK-${code}` }, { orderNumber: `TIK-${code}` }] },
            select: {
                orderNumber: true, externalOrderId: true, channelId: true, status: true,
                subtotal: true, discount: true, shippingFee: true, total: true,
                platformFee: true, netRevenue: true,
                items: { select: { sku: true, quantity: true, unitPrice: true, discount: true, lineTotal: true } },
            },
        })
        if (!don) { res.status(404).json({ success: false, error: 'không thấy đơn trong kho' }); return }
        const ch = await sp.onlineChannel.findUnique({ where: { id: don.channelId } })
        if (!ch || ch.platform !== 'tiktok') { res.status(400).json({ success: false, error: 'kênh không phải TikTok' }); return }
        const { TikTokService } = await import('../services/platforms/tiktok')
        const svc: any = new (TikTokService as any)({
            apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
            accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
            shopId: ch.shopId || undefined,
        })
        const id = (don.externalOrderId || '').replace(/^TIK-/i, '')
        const { url, headers } = svc.buildUrl(`/finance/202309/orders/${id}/statement_transactions`, {})
        const data = await svc.httpGet(url, headers)
        const txs: any[] = data?.data?.statement_transactions || []
        /* Cộng lại đúng như getOrderSettlement để thấy hàm hiện tại "nhìn" gì. */
        let settlement = 0, revenue = 0, fee = 0
        for (const t of txs) {
            settlement += Number(t.settlement_amount || 0)
            revenue += Number(t.revenue_amount || 0)
            fee += Math.abs(Number(t.fee_amount ?? t.fee_and_tax_amount ?? t.fee_tax_amount ?? 0))
        }
        res.json({
            success: true,
            data: {
                don,
                loiTikTok: data?.code !== 0 ? { code: data?.code, message: data?.message } : null,
                hamHienTaiNhin: { settlement, revenue, fee, subtotalTaLuu: Number(don.subtotal) || 0,
                    revenue_tren_subtotal: (Number(don.subtotal) || 0) > 0 ? Math.round(revenue / Number(don.subtotal) * 1000) / 10 : null },
                soGiaoDich: txs.length,
                statement_transactions: txs,
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

router.get('/do-escrow-tho', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const code = String(req.query.code || '').trim().replace(/^ONLINE-/i, '').replace(/^SPE-/i, '')
        if (!code) { res.status(400).json({ success: false, error: 'thiếu ?code=' }); return }
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const don = await sp.onlineOrder.findFirst({
            where: { OR: [{ externalOrderId: code }, { externalOrderId: `SPE-${code}` }, { orderNumber: `SPE-${code}` }] },
            select: {
                orderNumber: true, externalOrderId: true, channelId: true, status: true,
                subtotal: true, discount: true, shippingFee: true, total: true,
                platformFee: true, netRevenue: true, adsVoucherDiscount: true,
                items: { select: { productName: true, sku: true, quantity: true, unitPrice: true, discount: true, lineTotal: true } },
            },
        })
        if (!don) { res.status(404).json({ success: false, error: 'không thấy đơn trong kho' }); return }
        const ch = await sp.onlineChannel.findUnique({ where: { id: don.channelId } })
        if (!ch || ch.platform !== 'shopee') { res.status(400).json({ success: false, error: 'kênh không phải Shopee' }); return }
        const { ShopeeService } = await import('../services/platforms/shopee')
        const svc: any = new (ShopeeService as any)({
            apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
            accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
            shopId: ch.shopId || undefined,
        })
        const sn = (don.externalOrderId || '').replace(/^SPE-/i, '')
        const url = svc.apiUrl('/api/v2/payment/get_escrow_detail') + `&order_sn=${encodeURIComponent(sn)}`
        const data = await svc.httpGet(url)
        const income = data?.response?.order_income ?? null
        const pay = data?.response?.buyer_payment_info ?? null
        /* Suy ngược để đối chiếu ngay trong cùng một màn. */
        const doiChieu = income ? {
            totalTaLuu: Number(don.total) || 0,
            order_original_price: income.order_original_price ?? null,
            order_selling_price: income.order_selling_price ?? null,
            escrow_amount: income.escrow_amount ?? null,
            hoTaLuu_tru_sellingPrice: (Number(don.total) || 0) - (Number(income.order_selling_price) || 0),
            voucher_from_seller: income.voucher_from_seller ?? null,
            seller_discount: income.seller_discount ?? null,
            seller_return_refund: income.seller_return_refund ?? null,
            voucher_from_shopee: income.voucher_from_shopee ?? null,
            coins: income.coins ?? null,
        } : null
        res.json({
            success: true,
            data: {
                don, loiShopee: data?.error ? { error: data.error, message: data.message } : null,
                doiChieu, order_income: income, buyer_payment_info: pay,
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

/* ────────────────────────────────────────────────────────────────────────────
 *  BIỂU PHÍ SHOPEE (18/11/2026 — lib/bieuPhiShopee: phí sàn tính theo CÔNG THỨC đọc thẳng escrow)
 *  GET  /admin/shopee-bieu-phi?storeCode=              CHỈ ĐỌC: biểu phí đã lưu của mọi gian Shopee
 *  POST /admin/shopee-bieu-phi?storeCode=&kenh=<id|tên> đọc escrow vài đơn mẫu mỗi ngành (TUẦN TỰ, ≤ 60 đơn) rồi LƯU biểu phí
 *       — chỉ ghi dòng 'bieu-phi' của ShopeePilotConfig, KHÔNG ghi gì lên Shopee. Bình thường lượt Pilot theo lịch tự đọc lại
 *       mỗi ngày; route này để đọc ngay (lần đầu sau deploy, hoặc soát).
 *  Không trả mã đơn — chỉ số tổng hợp + mã ngành.
 * ──────────────────────────────────────────────────────────────────────────── */
router.get('/shopee-bieu-phi', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || '').trim()
        if (!storeCode) { res.status(400).json({ success: false, error: 'thiếu ?storeCode=' }); return }
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const { docBieuPhi, bieuPhiDungDuoc } = await import('../lib/bieuPhiShopee')
        const kenh: any[] = await sp.onlineChannel.findMany({ where: { platform: 'shopee' }, orderBy: { createdAt: 'asc' }, select: { id: true, name: true } })
        const data: any[] = []
        for (const c of kenh) {
            const b = await docBieuPhi(sp, String(c.id))
            data.push({ kenh: c.name, id: c.id, dungDuoc: bieuPhiDungDuoc(b), bieuPhi: b })
        }
        res.json({ success: true, data })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

router.post('/shopee-bieu-phi', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || req.body?.storeCode || '').trim()
        const kenhHoi = String(req.query.kenh || req.body?.kenh || '').trim()
        if (!storeCode || !kenhHoi) { res.status(400).json({ success: false, error: 'thiếu ?storeCode= hoặc ?kenh= (id / tên gian)' }); return }
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const ds: any[] = await sp.onlineChannel.findMany({ where: { platform: 'shopee' }, orderBy: { createdAt: 'asc' } })
        const thuong = kenhHoi.toLowerCase()
        const ch = ds.find(c => c.id === kenhHoi) || ds.find(c => String(c.name || '').toLowerCase() === thuong)
        if (!ch) { res.status(404).json({ success: false, error: `không thấy gian Shopee "${kenhHoi}" — có: ${ds.map(c => c.name).join(', ')}` }); return }
        if (!ch.accessToken || !ch.shopId) { res.status(400).json({ success: false, error: `gian "${ch.name}" chưa uỷ quyền API` }); return }
        const { doVaLuuBieuPhi } = await import('../lib/bieuPhiShopee')
        const { moDichVuShopee } = await import('../lib/shopeeTuQuan')
        const batDau = Date.now()
        const kq = await doVaLuuBieuPhi(sp, ch, moDichVuShopee)
        res.json({ success: !kq.loi, data: { kenh: ch.name, ms: Date.now() - batDau, bieuPhi: kq.bieu, ...(kq.loi ? { loi: kq.loi } : {}) } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

router.get('/do-loi-nhuan-san', async (req: Request, res: Response) => {
    try {
        const soNgay = Math.min(365, Math.max(1, Number(req.query.ngay) || 30))
        const TRAN = Math.min(5000, Math.max(100, Number(req.query.tran) || 2000))
        const tuNgay = new Date(Date.now() - soNgay * 86400_000)
        const HUY = new Set(['CANCELLED', 'IN_CANCEL', 'TO_RETURN', 'cancelled', 'cancelling', 'returned', 'UNPAID'])

        const stores = await prisma.store.findMany({ orderBy: { code: 'asc' } })
        const ketQua: any[] = []

        for (const store of stores) {
            if ((store as any).isDemo) continue
            const d: any = { cuaHang: store.code, ten: store.name }
            try {
                const sp: any = getStorePrisma((store as any).schema)
                const orders: any[] = await sp.onlineOrder.findMany({
                    where: { createdAt: { gte: tuNgay } },
                    select: {
                        id: true, orderNumber: true, externalOrderId: true, platform: true, status: true,
                        subtotal: true, discount: true, total: true, shippingFee: true,
                        platformFee: true, platformFeeRate: true, netRevenue: true, adsVoucherDiscount: true,
                        items: { select: { productId: true, sku: true, quantity: true } },
                    },
                    orderBy: { createdAt: 'desc' },
                    take: TRAN,
                })
                d.soDonDoc = orders.length
                d.biCatTran = orders.length >= TRAN   // ⚠ báo trần, đừng để người đọc tưởng đã đếm hết
                if (!orders.length) { d.ketLuan = 'Không có đơn sàn trong kỳ.'; ketQua.push(d); continue }

                /* % hoa hồng ĐANG CẤU HÌNH trên từng kênh — để so với % phí THẬT đo
                 * được ở nhóm daDoiSoat. Đây chính là câu "hàm tính phí đúng chưa":
                 * ước tính = total × commissionRate; đúng hay sai là so với escrow. */
                const kenh: any[] = await sp.onlineChannel.findMany({
                    select: { name: true, platform: true, commissionRate: true, status: true },
                }).catch(() => [])
                d.cauHinhKenh = kenh.map((k: any) => ({
                    kenh: k.name, san: k.platform, trangThai: k.status,
                    hoaHongCauHinhPhanTram: Number(k.commissionRate) || 0,
                }))

                const loi = await computeOrderProfits(sp, orders)

                type Nhom = {
                    soDon: number; doanhThu: number; phi: number; thucNhan: number; giaVon: number; loiNhuan: number
                    thieuGiaVon: number; doanhThuThieuGiaVon: number
                }
                const nhomMoi = (): Nhom => ({ soDon: 0, doanhThu: 0, phi: 0, thucNhan: 0, giaVon: 0, loiNhuan: 0, thieuGiaVon: 0, doanhThuThieuGiaVon: 0 })
                const cong = (n: Nhom, o: any, p: any) => {
                    n.soDon++
                    const dt = Number(o.subtotal) || 0
                    n.doanhThu += dt
                    n.phi += Number(o.platformFee) || 0
                    n.thucNhan += Number(o.netRevenue) || 0
                    if (p?.missingCost) { n.thieuGiaVon++; n.doanhThuThieuGiaVon += dt; return }
                    n.giaVon += Number(p?.cost) || 0
                    n.loiNhuan += Number(p?.profit) || 0
                }

                /* Ba nhóm theo nghĩa của cột phí, tách theo sàn. */
                const theoSan: Record<string, { daDoiSoat: Nhom; hinhDangUocTinh: Nhom; chuaDoiSoat: Nhom; hoanTra: Nhom; huy: number }> = {}
                /* Kiểm bất biến phí trên nhóm đã đối soát. Giữ 5 đơn lệch LỚN NHẤT
                 * kèm mã đơn + giảm giá + ship + ads voucher — để phân biệt được
                 * "voucher shop tài trợ" với "trả hàng một phần" thay vì đoán. */
                let soKiem = 0, lechTren1d = 0, tongLech = 0, lechLonNhat = 0
                let viDuLech: any = null
                const topLech: any[] = []
                /* THEO SÀN — bắt buộc tách. Đo 06/09: TikTok hở ÂM 20% doanh thu
                 * (phí + thực nhận > doanh thu), Shopee hở DƯƠNG 3%. Gộp lại thì hai
                 * dấu triệt tiêu nhau và nhìn như "gần đúng". Giữ dấu, không lấy |x|. */
                const theoSanKiem: Record<string, { soDon: number; tongHo: number; hoDuong: number; hoAm: number; top: any[] }> = {}

                for (const o of orders) {
                    const san = String(o.platform || 'khac')
                    if (!theoSan[san]) theoSan[san] = { daDoiSoat: nhomMoi(), hinhDangUocTinh: nhomMoi(), chuaDoiSoat: nhomMoi(), hoanTra: nhomMoi(), huy: 0 }
                    const s = theoSan[san]
                    if (HUY.has(String(o.status))) { s.huy++; continue }
                    const p = loi.get(o.id)
                    const phi = Number(o.platformFee) || 0, net = Number(o.netRevenue) || 0
                    const total = Number(o.total) || 0, rate = Number(o.platformFeeRate) || 0

                    if (phi === 0 && net === 0) { cong(s.chuaDoiSoat, o, p); continue }
                    /* ĐƠN HOÀN — thực nhận ÂM (sàn hoàn hết tiền cho khách rồi trừ phí
                     * ship hoàn). Tách RIÊNG: để trong nhóm đã đối soát thì doanh thu
                     * không có thật của chúng làm phồng mẫu số, còn bất biến
                     * `total − phí − thực nhận ≈ 0` cũng không áp dụng được cho chúng
                     * (đo 06/09: chính chúng là phần lớn nhóm "hở dương"). */
                    if (net < 0) { cong(s.hoanTra, o, p); continue }
                    const uocTinh = rate > 0 && Math.abs(phi - Math.round(total * rate / 100)) <= 1
                    if (uocTinh) { cong(s.hinhDangUocTinh, o, p); continue }

                    cong(s.daDoiSoat, o, p)
                    // bất biến: total − phí − thực nhận ≈ 0 ?
                    const lech = Math.abs(total - phi - net)
                    soKiem++
                    tongLech += lech
                    if (lech > 1) lechTren1d++
                    {
                        const ho = total - phi - net          // CÓ DẤU
                        const k = theoSanKiem[san] ||= { soDon: 0, tongHo: 0, hoDuong: 0, hoAm: 0, top: [] }
                        k.soDon++; k.tongHo += ho
                        if (ho > 1) k.hoDuong++; else if (ho < -1) k.hoAm++
                        if (Math.abs(ho) > 1) {
                            k.top.push({ maDon: o.orderNumber, trangThai: o.status, subtotal: Number(o.subtotal) || 0,
                                ship: Number(o.shippingFee) || 0, total, phi, thucNhan: net, ho: Math.round(ho) })
                            k.top.sort((a: any, b: any) => Math.abs(b.ho) - Math.abs(a.ho))
                            if (k.top.length > 3) k.top.length = 3
                        }
                    }
                    if (lech > lechLonNhat) { lechLonNhat = lech; viDuLech = { id: o.id, total, phi, thucNhan: net, lech } }
                    if (lech > 1) {
                        topLech.push({
                            maDon: o.orderNumber, maSan: o.externalOrderId, trangThai: o.status,
                            subtotal: Number(o.subtotal) || 0, giamGia: Number(o.discount) || 0,
                            ship: Number(o.shippingFee) || 0, adsVoucher: Number(o.adsVoucherDiscount) || 0,
                            total, phi, thucNhan: net, lech: Math.round(lech),
                            // giá bán sàn suy ngược = phí + thực nhận; hở = total − giá bán sàn
                            giaBanSanSuyNguoc: phi + net,
                        })
                        topLech.sort((a, b) => b.lech - a.lech)
                        if (topLech.length > 5) topLech.length = 5
                    }
                }

                const pt = (a: number, b: number) => b > 0 ? Math.round(a / b * 1000) / 10 : null
                const tomTat = (n: Nhom) => ({
                    soDon: n.soDon,
                    doanhThu: Math.round(n.doanhThu),
                    phiSan: Math.round(n.phi),
                    /* % phí trên doanh thu — null khi không có gì để chia, KHÔNG phải 0 */
                    phiSanPhanTram: pt(n.phi, n.doanhThu),
                    thucNhan: Math.round(n.thucNhan),
                    giaVon: Math.round(n.giaVon),
                    loiNhuan: Math.round(n.loiNhuan),
                    /* % lợi nhuận CHỈ trên đơn có đủ giá vốn — mẫu số là doanh thu của
                     * đúng những đơn đó, không phải cả nhóm. */
                    loiNhuanPhanTram: pt(n.loiNhuan, n.doanhThu - n.doanhThuThieuGiaVon),
                    donThieuGiaVon: n.thieuGiaVon,
                    doanhThuThieuGiaVon: Math.round(n.doanhThuThieuGiaVon),
                })

                d.theoSan = Object.fromEntries(Object.entries(theoSan).map(([san, s]) => [san, {
                    huy: s.huy,
                    daDoiSoat: tomTat(s.daDoiSoat),
                    hinhDangUocTinh: tomTat(s.hinhDangUocTinh),
                    chuaDoiSoat: tomTat(s.chuaDoiSoat),
                    /* PHẢI IN RA. Tách nhóm mà không in là đơn biến mất khỏi báo cáo
                     * còn êm hơn cả lúc chưa tách — tổng hụt đi mà không ai thấy vì sao. */
                    hoanTra: tomTat(s.hoanTra),
                }]))
                d.kiemPhi = {
                    soDonKiem: soKiem,
                    lechTren1d,
                    lechTrungBinh: soKiem ? Math.round(tongLech / soKiem) : null,
                    lechLonNhat: Math.round(lechLonNhat),
                    viDu: viDuLech,
                    top5Lech: topLech,
                    theoSan: Object.fromEntries(Object.entries(theoSanKiem).map(([san, k]) => [san, {
                        soDon: k.soDon,
                        hoTrungBinhCoDau: k.soDon ? Math.round(k.tongHo / k.soDon) : null,
                        donHoDuong: k.hoDuong, donHoAm: k.hoAm,
                        yNghia: 'hở = total − phí − thựcNhận. DƯƠNG = giá bán sàn dùng tính phí < total ta lưu (voucher/trả hàng?). ÂM = phí+thực nhận > total (phí gộp cả ship khách trả?).',
                        top3: k.top,
                    }])),
                    yNghia: 'Trên đơn đã đối soát: |total − phí − thựcNhận|. ≈0 = phí đúng nghĩa "giá bán − thực nhận". ' +
                        'Lệch lớn = giá bán sàn dùng tính phí ≠ tổng tiền ta lưu → % phí hiển thị sai.',
                }
            } catch (e: any) {
                d.docDuoc = false
                d.loi = String(e?.message || e).slice(0, 200)
            }
            ketQua.push(d)
        }

        res.json({
            success: true,
            data: {
                soNgay, tran: TRAN,
                luuY: 'Ba nhóm phí: daDoiSoat = phí THẬT từ sàn; hinhDangUocTinh = phí ≈ total × rate (đơn webhook ghi ước tính như thật); ' +
                    'chuaDoiSoat = 0/0. Chỉ tin % của nhóm daDoiSoat. `null` = không có gì để chia, không phải 0.',
                cuaHang: ketQua,
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err) })
    }
})

router.get('/do-gia-von', async (req: Request, res: Response) => {
    try {
        const soNgay = Math.min(365, Math.max(1, Number(req.query.ngay) || 90))
        /* MỐC CẮT tuỳ chọn (?moc=2026-09-03T11:30:00Z) — đếm riêng đơn đồng bộ SAU
         * một thời điểm. Cần vì các mốc tròn (24h, 7 ngày) đều trùm lên lúc bản vá
         * lên prod, nên không phân biệt được "rò đã bịt" với "rò đang chảy".
         * `Transaction.createdAt` là LÚC ĐỒNG BỘ (ngày đặt nằm ở transactionDate),
         * nên so với giờ deploy là đúng thứ cần so. */
        const mocRaw = String(req.query.moc || '')
        const mocCat = mocRaw && !isNaN(new Date(mocRaw).getTime()) ? new Date(mocRaw).getTime() : null
        const TRAN_DON = 3000
        const tuNgay = new Date(Date.now() - soNgay * 86400_000)

        const stores = await prisma.store.findMany()
        const ketQua: any[] = []

        for (const store of stores) {
            if ((store as any).isDemo) continue
            const ten = store.name
            try {
                const sp: any = getStorePrisma((store as any).schema)

                const donDs = await sp.transaction.findMany({
                    where: { createdAt: { gte: tuNgay }, status: { notIn: ['cancelled'] } },
                    select: {
                        receiptNumber: true, total: true, subtotal: true, createdAt: true,
                        // Nhận dạng ĐƯỜNG GHI đã tạo đơn — để biết chỗ nào đang rò
                        channel: true, createdByName: true, status: true,
                        items: { select: { productId: true, quantity: true, baseQuantity: true, lineTotal: true } },
                    },
                    take: TRAN_DON,
                    orderBy: { createdAt: 'desc' },
                })
                if (donDs.length === 0) { ketQua.push({ ten, soDon: 0 }); continue }

                // Giá vốn HIỆN TẠI của mọi mã hàng có mặt trong kỳ
                const dsMa = Array.from(new Set(
                    donDs.flatMap((d: any) => d.items.map((i: any) => i.productId)).filter(Boolean),
                )) as string[]
                const hangDs = dsMa.length
                    ? await sp.product.findMany({ where: { id: { in: dsMa } }, select: { id: true, costPrice: true } })
                    : []
                const giaVonTheoMa = new Map<string, number>(
                    hangDs.map((h: any) => [h.id, Number(h.costPrice) || 0]),
                )

                let donKhongGiaVon = 0, donCoMotPhan = 0
                let doanhThuKhongGiaVon = 0, tongDoanhThu = 0
                const maThieu = new Map<string, number>()   // productId → số dòng

                for (const d of donDs) {
                    const dt = Number(d.subtotal ?? d.total) || 0
                    tongDoanhThu += dt
                    let coGiaVon = 0, thieuGiaVon = 0
                    for (const it of d.items) {
                        const gv = giaVonTheoMa.get(String(it.productId)) ?? 0
                        if (gv > 0) coGiaVon++
                        else {
                            thieuGiaVon++
                            maThieu.set(String(it.productId), (maThieu.get(String(it.productId)) || 0) + 1)
                        }
                    }
                    if (thieuGiaVon > 0 && coGiaVon === 0) { donKhongGiaVon++; doanhThuKhongGiaVon += dt }
                    else if (thieuGiaVon > 0) donCoMotPhan++
                }

                /* Đối chiếu với SỔ: đơn nào không có bút toán COGS-. Đây mới là con số
                 * thật sự đáng lo — thiếu giá vốn trên sổ nghĩa là lãi trên báo cáo
                 * cao hơn lãi thật. */
                /* Đếm CẢ HAI: bút toán doanh thu (SALE-) và giá vốn (COGS-).
                 * Tách ra vì hai nguyên nhân cần hai bản vá khác hẳn nhau:
                 *   · có SALE- mà thiếu COGS-  ⇒ lỗi RIÊNG của khối giá vốn
                 *   · thiếu CẢ HAI             ⇒ đơn chưa vào sổ, không dính giá vốn
                 * Gộp chung rồi kết luận là vá nhầm chỗ. */
                let soCoButToan = 0, soCoDoanhThu = 0, soCoDoanhThuThieuGiaVon = 0
                /* CHIA THEO MỐC THỜI GIAN — câu quyết định là "rò rỉ đã bịt chưa".
                 * Đơn cũ không vào sổ thì ghi bù là xong; đơn HÔM NAY vẫn không vào sổ
                 * nghĩa là đường ghi đang hỏng, ghi bù bao nhiêu cũng lại hụt tiếp. */
                const bay = Date.now() - 7 * 86400_000
                const bamuoi = Date.now() - 30 * 86400_000
                /* Mốc 24 GIỜ là câu quyết định: hai đường đồng bộ (KiotViet, đơn sàn)
                 * mới được nối vào sổ ngày 03/09, nên "7 ngày" gồm 6 ngày TRƯỚC bản
                 * vá — không phân biệt được rò cũ với rò đang chảy. */
                const motNgay = Date.now() - 86400_000
                const chuaVao = { trong24Gio: 0, trong7Ngay: 0, tu8Den30: 0, tren30: 0, sauMoc: 0 }
                let tongSauMoc = 0
                /* Đơn ĐÃ HUỶ đếm RIÊNG. Huỷ đơn chỉ ghi bút toán ĐẢO (VOID-<ref>) và
                 * giữ nguyên SALE- gốc, nên đơn huỷ mà không có SALE- nghĩa là nó chưa
                 * từng vào sổ — nhưng ghi bù cho nó thì vô nghĩa, hai vế triệt tiêu
                 * nhau. Gộp vào con số "cần ghi bù" là thổi phồng việc phải làm. */
                let chuaVaoDaHuy = 0
                const theoNguon = new Map<string, number>()
                for (let i = 0; i < donDs.length; i += 400) {
                    const lo = donDs.slice(i, i + 400)
                    const refs = lo.flatMap((d: any) => [`COGS-${d.receiptNumber}`, `SALE-${d.receiptNumber}`])
                    const co = await sp.journalEntry.findMany({
                        where: { reference: { in: refs } }, select: { reference: true },
                    })
                    const tap = new Set(co.map((x: any) => x.reference))
                    for (const d of lo) {
                        if (mocCat !== null && new Date(d.createdAt).getTime() >= mocCat
                            && String(d.status) !== 'voided') tongSauMoc++
                        const coGv = tap.has(`COGS-${d.receiptNumber}`)
                        const coDt = tap.has(`SALE-${d.receiptNumber}`)
                        if (coGv) soCoButToan++
                        if (coDt) soCoDoanhThu++
                        if (coDt && !coGv) soCoDoanhThuThieuGiaVon++
                        if (!coDt) {
                            if (String(d.status) === 'voided') { chuaVaoDaHuy++; continue }
                            const t = new Date(d.createdAt).getTime()
                            if (mocCat !== null && t >= mocCat) chuaVao.sauMoc++
                            if (t >= motNgay) chuaVao.trong24Gio++
                            if (t >= bay) chuaVao.trong7Ngay++
                            else if (t >= bamuoi) chuaVao.tu8Den30++
                            else chuaVao.tren30++
                            /* Gom theo NGUỒN TẠO ĐƠN. Log không có dòng [ghi-so] nào
                             * ⇒ hàm ghi sổ không hề được GỌI, nên phải tìm xem đường
                             * nào tạo ra những đơn này. */
                            const k = `${d.channel || 'khong-ro'} · ${d.createdByName || 'khong-ro'} · ${d.status}`
                            theoNguon.set(k, (theoNguon.get(k) || 0) + 1)
                        }
                    }
                }

                ketQua.push({
                    ten,
                    soDon: donDs.length,
                    chamTran: donDs.length >= TRAN_DON,
                    tongDoanhThu: Math.round(tongDoanhThu),
                    donKhongCoGiaVonNao: donKhongGiaVon,
                    doanhThuKhongGiaVon: Math.round(doanhThuKhongGiaVon),
                    donThieuMotPhan: donCoMotPhan,
                    soMaHangChuaKhaiGiaVon: maThieu.size,
                    donCoButToanGiaVon: soCoButToan,
                    donTHIEUButToanGiaVon: donDs.length - soCoButToan,
                    donCoButToanDoanhThu: soCoDoanhThu,
                    // ĐÂY mới là lỗi riêng của khối giá vốn: sổ có doanh thu mà không có giá vốn
                    donCoDoanhThuNhungTHIEUGiaVon: soCoDoanhThuThieuGiaVon,
                    // Còn đây là đơn CHƯA VÀO SỔ, không liên quan gì tới giá vốn
                    donChuaVaoSoHoanToan: donDs.length - soCoDoanhThu,
                    chuaVaoSoTheoMoc: chuaVao,
                    chuaVaoSoNhungDaHuy: chuaVaoDaHuy,
                    // Mẫu số đi kèm: có bao nhiêu đơn đồng bộ SAU mốc, để biết
                    // "0 đơn chưa vào sổ" là ĐÃ BỊT hay chỉ là KHÔNG CÓ ĐƠN NÀO
                    ...(mocCat !== null ? { tongDonSauMoc: tongSauMoc } : {}),
                    canGhiBu: donDs.length - soCoDoanhThu - chuaVaoDaHuy,
                    chuaVaoSoTheoNguon: Object.fromEntries(
                        Array.from(theoNguon.entries()).sort((a, b) => b[1] - a[1]).slice(0, 8),
                    ),
                    tiLeThieu: donDs.length ? Math.round((donDs.length - soCoButToan) * 1000 / donDs.length) / 10 : 0,
                })
            } catch (e: any) {
                // Đọc hỏng phải NÓI RA, đừng để cửa hàng biến mất khỏi bảng rồi bị
                // hiểu thành "cửa hàng này không sao".
                ketQua.push({ ten, loi: String(e?.message || e) })
            }
        }

        res.json({
            success: true,
            data: {
                soNgay, tranDocMoiCuaHang: TRAN_DON,
                ghiChu: 'donTHIEUButToanGiaVon = đơn có doanh thu trên sổ nhưng KHÔNG có bút toán COGS- ⇒ lãi trên báo cáo cao hơn thật',
                cuaHang: ketQua,
            },
        })
    } catch (err: any) {
        console.error('GET /admin/do-gia-von lỗi:', err)
        res.status(500).json({ success: false, error: String(err?.message || err) })
    }
})

/* ─── AI ĐANG ĐƯỢC TÍNH LÀ "SHIPPER ĐÃ LẤY" — GET /admin/shipper-hom-nay (04/09/2026)
 *  Chỉ đọc. Chủ shop: "shipper chưa lấy mà sao có 2 rồi".
 *  Trả về ĐÍCH DANH từng đơn kèm nguồn của mốc thời gian, để đối chiếu tay với sàn
 *  thay vì tranh luận trên một con số tổng. */
router.get('/shipper-hom-nay', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '').trim()
        if (!code) { res.status(400).json({ success: false, error: 'Thiếu ?store=' }); return }
        const store = await prisma.store.findFirst({ where: { code } })
        if (!store) { res.status(404).json({ success: false, error: 'Không thấy cửa hàng' }); return }
        const sp: any = getStorePrisma((store as any).schema)

        const vnNow = new Date(Date.now() + 7 * 3600_000)
        const dauNgayVN = new Date(Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), vnNow.getUTCDate()) - 7 * 3600_000)

        const ds = await sp.onlineOrder.findMany({
            where: { shippedAt: { gte: dauNgayVN } },
            select: {
                orderNumber: true, platform: true, channelName: true, status: true,
                externalStatus: true, trackingNumber: true, shippingCarrier: true,
                shippedAt: true, deliveredAt: true, createdAt: true, syncedAt: true, total: true,
            },
            orderBy: { shippedAt: 'desc' },
            take: 50,
        })
        res.json({
            success: true,
            data: {
                tuLuc: dauNgayVN.toISOString(),
                so: ds.length,
                ghiChu: 'shippedAt lấy từ: Shopee pickup_done_time · TikTok collection_time · Lazada shipped_at',
                donHang: ds,
            },
        })
    } catch (err: any) {
        console.error('GET /admin/shipper-hom-nay lỗi:', err)
        res.status(500).json({ success: false, error: String(err?.message || err) })
    }
})

/* ─── NHẬT KÝ QUÉT MÃ CÓ NỐI ĐƯỢC SANG ĐƠN SÀN KHÔNG — GET /admin/do-dong-goi
 *  (04/09/2026) CHỈ ĐỌC.
 *
 *  Chủ shop: "đơn là đơn thực đóng chứ không phải đơn bắt đầu đếm từ hôm nay".
 *  Muốn tính doanh số theo LÚC ĐÓNG thì phải nối PackingLog.orderCode sang
 *  OnlineOrder. Mà `orderCode` là thứ nhân viên QUÉT — có thể là mã đơn, có thể là
 *  mã vận đơn (chú thích schema nói đúng như vậy).
 *
 *  Phải đo TỈ LỆ NỐI ĐƯỢC trước khi đổi trục thời gian của cả bảng: nối hụt thì
 *  doanh số tụt mà không ai biết vì sao — đúng kiểu sai âm thầm tệ nhất.
 *  Trả về cả VÀI MÃ KHÔNG NỐI ĐƯỢC để còn nhìn tận mắt chúng là cái gì. */
router.get('/do-dong-goi', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '').trim()
        if (!code) { res.status(400).json({ success: false, error: 'Thiếu ?store=' }); return }
        const store = await prisma.store.findFirst({ where: { code } })
        if (!store) { res.status(404).json({ success: false, error: 'Không thấy cửa hàng' }); return }
        const sp: any = getStorePrisma((store as any).schema)

        const soNgay = Math.min(30, Math.max(1, Number(req.query.ngay) || 1))
        const vnNow = new Date(Date.now() + 7 * 3600_000)
        const dauNgayCong = new Date(Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), vnNow.getUTCDate()))
        const tuNgayCong = new Date(dauNgayCong.getTime() - (soNgay - 1) * 86400_000)
        const dauNgayVN = new Date(dauNgayCong.getTime() - 7 * 3600_000)

        const logs = await sp.packingLog.findMany({
            where: { workDate: { gte: tuNgayCong } },
            select: { orderCode: true, createdAt: true, userName: true },
            take: 20000,
        })
        const maDaQuet = Array.from(new Set(logs.map((l: any) => String(l.orderCode || '').trim()).filter(Boolean)))

        // Nối theo HAI đường, đo riêng từng đường
        const theoSoDon = maDaQuet.length ? await sp.onlineOrder.findMany({
            where: { orderNumber: { in: maDaQuet } },
            select: { orderNumber: true, trackingNumber: true, total: true, netRevenue: true, status: true, createdAt: true },
        }) : []
        const theoVanDon = maDaQuet.length ? await sp.onlineOrder.findMany({
            where: { trackingNumber: { in: maDaQuet } },
            select: { orderNumber: true, trackingNumber: true, total: true, netRevenue: true, status: true, createdAt: true },
        }) : []

        const bang = new Map<string, any>()
        for (const d of theoSoDon) bang.set(String(d.orderNumber), d)
        for (const d of theoVanDon) if (d.trackingNumber) bang.set(String(d.trackingNumber), d)

        const noiDuoc = maDaQuet.filter((m: any) => bang.has(String(m)))
        const khongNoi = maDaQuet.filter((m: any) => !bang.has(String(m)))
        const tien = (d: any) => (Number(d.netRevenue) > 0 ? Number(d.netRevenue) : Number(d.total)) || 0
        const laHuy = (st: string) => ['CANCELLED', 'IN_CANCEL', 'TO_RETURN', 'cancelled', 'cancelling', 'returned']
            .includes(String(st))

        // Trong số đơn ĐÃ ĐÓNG hôm nay, bao nhiêu là đơn của NGÀY TRƯỚC
        let donCu = 0, tienDong = 0
        for (const m of noiDuoc) {
            const d = bang.get(String(m))
            if (!laHuy(d.status)) tienDong += tien(d)
            if (new Date(d.createdAt) < dauNgayVN) donCu++
        }

        // Đối chứng: doanh số tính theo NGÀY ĐƠN VỀ, cách bảng đang chạy hiện nay
        const donVeHomNay = await sp.onlineOrder.findMany({
            where: { createdAt: { gte: dauNgayVN } },
            select: { total: true, netRevenue: true, status: true },
            take: 5000,
        })
        const tienDonVe = donVeHomNay.filter((d: any) => !laHuy(d.status)).reduce((a: number, d: any) => a + tien(d), 0)

        res.json({
            success: true,
            data: {
                soNgay, tuNgayCong: tuNgayCong.toISOString(),
                nhatKy: { dong: logs.length, maRieng: maDaQuet.length },
                noi: {
                    duoc: noiDuoc.length,
                    hong: khongNoi.length,
                    tiLe: maDaQuet.length ? Math.round((noiDuoc.length / maDaQuet.length) * 1000) / 10 : null,
                    theoSoDon: theoSoDon.length,
                    theoVanDon: theoVanDon.length,
                },
                maKhongNoiDuoc: khongNoi.slice(0, 20),
                soSanh: {
                    tienTheoLucDong: tienDong,
                    tienTheoDonVe: tienDonVe,
                    donDaDongLaDonCu: donCu,
                    ghiChu: 'tienTheoLucDong chỉ tính được trên phần NỐI ĐƯỢC — nối hụt bao nhiêu thì thiếu bấy nhiêu',
                },
            },
        })
    } catch (err: any) {
        console.error('GET /admin/do-dong-goi lỗi:', err)
        res.status(500).json({ success: false, error: String(err?.message || err) })
    }
})

/* ─── TRỢ LÝ AI ĐÃ CẤU HÌNH CHƯA — GET /admin/do-tro-ly (05/09/2026)
 *  CHỈ ĐỌC, và TUYỆT ĐỐI không trả về giá trị khoá.
 *
 *  Vì sao cần: trợ lý AI (/api/mcp-agent/chat) đọc `StoreSettings.geminiApiKey`
 *  của TỪNG cửa hàng; thiếu là trả 503 "chưa cấu hình". Nhìn từ ngoài thì giống
 *  hệt "trợ lý hỏng" — nên phải phân biệt được hai chuyện đó mà không cần ai đọc
 *  khoá ra.
 *
 *  Chỉ trả CÓ/KHÔNG và độ dài khoá. Độ dài đủ để phát hiện dán thiếu/dán nhầm
 *  (khoá Gemini ~39 ký tự) mà không lộ được ký tự nào. */
router.get('/do-tro-ly', async (_req: Request, res: Response) => {
    try {
        /* Cột là `status` ('active'|'inactive'|'suspended'), KHÔNG phải `isActive`,
         * và Store không có `isDemo` (cờ demo được đánh bằng SQL thô ngoài schema).
         * Prisma của registry có kiểu đầy đủ nên nó bắt được ngay — khác hẳn
         * storePrisma dùng `as any`, chỗ đó cột sai chỉ ra undefined lặng lẽ. */
        const stores = await prisma.store.findMany({
            where: { status: 'active' },
            select: { code: true, name: true, schema: true, hasAiJobs: true },
            orderBy: { code: 'asc' },
        })
        const ra: any[] = []
        // TUẦN TỰ — pool prod = 1 kết nối, chạy song song là chúng tự xếp hàng
        // sau nhau mà còn tốn thêm lượt xác thực.
        for (const st of stores as any[]) {
            let coKhoa: boolean | null = null
            let doDai = 0
            try {
                const sp: any = getStorePrisma(st.schema)
                const cf = await sp.storeSettings.findFirst({ select: { geminiApiKey: true } as any })
                const k = String(cf?.geminiApiKey ?? '')
                coKhoa = k.length > 0
                doDai = k.length
            } catch {
                // Cột chưa migrate hoặc đọc hỏng — KHÔNG coi là "chưa cấu hình",
                // vì đọc hỏng khác hẳn không có (null nói rõ là không đọc được).
                coKhoa = null
            }
            ra.push({
                cuaHang: st.code, ten: st.name, coTacVuTuDong: !!st.hasAiJobs,
                daCauHinhTroLy: coKhoa,
                doDaiKhoa: doDai,       // chỉ độ dài, không có ký tự nào
                ghiChu: coKhoa === null ? 'KHÔNG ĐỌC ĐƯỢC (khác với chưa cấu hình)'
                    : coKhoa ? (doDai < 30 ? 'Có khoá nhưng NGẮN BẤT THƯỜNG — nghi dán thiếu' : 'OK')
                        : 'Chưa nhập khoá → /api/mcp-agent/chat sẽ trả 503',
            })
        }
        res.json({
            success: true,
            data: {
                soCuaHang: ra.length,
                daCauHinh: ra.filter(x => x.daCauHinhTroLy === true).length,
                chuaCauHinh: ra.filter(x => x.daCauHinhTroLy === false).length,
                khongDocDuoc: ra.filter(x => x.daCauHinhTroLy === null).length,
                chiTiet: ra,
                ghiChu: 'Chỉ trả có/không và độ dài. Khoá KHÔNG bao giờ đi ra khỏi máy chủ.',
            },
        })
    } catch (err: any) {
        console.error('GET /admin/do-tro-ly lỗi:', err)
        res.status(500).json({ success: false, error: String(err?.message || err) })
    }
})

/* ─── APP FACEBOOK CẤU HÌNH ĐÚNG CHƯA — GET /admin/do-app-fb (05/09/2026)
 *  CHỈ ĐỌC. KHÔNG in App Secret ra, kể cả một phần.
 *
 *  Vì sao cần: nút "Đăng nhập bằng Facebook" ở Fanpage Manager hỏng thì Facebook
 *  chỉ hiện một hộp thoại cụt ngủn, không nói vì sao. Ba nguyên nhân hay gặp đều
 *  KIỂM ĐƯỢC TỪ MÁY CHỦ, không cần ai bấm gì:
 *    1. App ID / App Secret không khớp nhau → xin app token là hỏng ngay
 *    2. Miền kengi.vn chưa khai trong App Domains → FB.login bị chặn im lặng
 *    3. App đang ở chế độ phát triển → chỉ tài khoản có vai trò trong app đăng
 *       nhập được, người ngoài bấm là lỗi
 *
 *  Hỏi thẳng Graph API bằng chính app token của app đó — không đụng tài khoản
 *  Facebook của ai. */
router.get('/do-app-fb', async (_req: Request, res: Response) => {
    const APP_ID = process.env.FB_APP_ID || ''
    const APP_SECRET = process.env.FB_APP_SECRET || ''
    const ra: any = {
        coAppId: !!APP_ID,
        coAppSecret: !!APP_SECRET,
        appId: APP_ID || null,          // App ID KHÔNG phải bí mật, hiện được
        doDaiSecret: APP_SECRET.length, // chỉ độ dài, không ký tự nào
    }
    if (!APP_ID || !APP_SECRET) {
        ra.ketLuan = 'Máy chủ THIẾU FB_APP_ID hoặc FB_APP_SECRET → nút đăng nhập Facebook không thể chạy.'
        res.json({ success: true, data: ra })
        return
    }
    try {
        const tok = `${APP_ID}|${APP_SECRET}`
        const url = `https://graph.facebook.com/v21.0/${APP_ID}` +
            `?fields=name,link,app_domains,privacy_policy_url,category` +
            `&access_token=${encodeURIComponent(tok)}`
        const r = await fetch(url)
        const j: any = await r.json()

        if (j?.error) {
            /* Lỗi ở BƯỚC NÀY gần như luôn là cặp ID/Secret không khớp — nói thẳng
             * thay vì trả nguyên văn lỗi Graph API cho người không đọc được nó. */
            ra.ketLuan = 'App ID và App Secret trên máy chủ KHÔNG khớp nhau (Facebook từ chối app token).'
            ra.loiGraph = String(j.error?.message || '').slice(0, 200)
            res.json({ success: true, data: ra })
            return
        }

        const mien: string[] = Array.isArray(j?.app_domains) ? j.app_domains : []
        ra.tenApp = j?.name ?? null
        ra.mienDaKhai = mien
        ra.coKengiVn = mien.some(m => String(m).toLowerCase().includes('kengi.vn'))
        ra.coChinhSachRiengTu = !!j?.privacy_policy_url

        const van: string[] = []
        if (!mien.length) {
            van.push('App CHƯA khai App Domains nào. Facebook có thể chặn FB.login từ kengi.vn — ' +
                'vào developers.facebook.com → app → Settings → Basic → App Domains, thêm "kengi.vn".')
        } else if (!ra.coKengiVn) {
            van.push(`App Domains hiện là [${mien.join(', ')}] — KHÔNG có kengi.vn. ` +
                'FB.login gọi từ kengi.vn sẽ bị chặn. Thêm "kengi.vn" vào App Domains.')
        }
        if (!ra.coChinhSachRiengTu) {
            van.push('App chưa khai Privacy Policy URL — Facebook bắt buộc có trước khi đưa app ' +
                'sang chế độ Live; đang ở chế độ phát triển thì chỉ tài khoản có vai trò trong app ' +
                'mới đăng nhập được.')
        }
        ra.canSua = van
        ra.ketLuan = van.length
            ? 'App có thật nhưng CÒN THIẾU cấu hình — xem `canSua`.'
            : 'App ID/Secret khớp, App Domains có kengi.vn. Nếu vẫn hỏng thì do quyền (App Review) hoặc tài khoản không quản trị fanpage nào.'
        res.json({ success: true, data: ra })
    } catch (err: any) {
        ra.ketLuan = 'Không hỏi được Facebook (mạng máy chủ) — KHÔNG kết luận là app hỏng.'
        ra.loi = String(err?.message || err).slice(0, 200)
        res.json({ success: true, data: ra })
    }
})

/* ─── ĐÃ CÓ AI NỐI FANPAGE THẬT CHƯA — GET /admin/do-fanpage (05/09/2026)
 *  CHỈ ĐỌC. KHÔNG in accessToken, kể cả một phần.
 *
 *  Vì sao cần: cả hôm nay tôi vá đường nối fanpage rồi kết luận "chưa ai nối được"
 *  — nhưng đó là SUY ĐOÁN từ chỗ tôi không thấy, không phải phép đo. Registry có
 *  sẵn cờ `Store.hasFanpages` (do chính /connect-page-token bật lên) và bảng
 *  FbPage nằm trong schema từng cửa hàng. Hỏi thẳng là ra.
 *
 *  Hai mức bằng chứng, KHÁC NHAU — đừng lẫn:
 *    · CÓ DÒNG trong FbPage  = đã từng nối được một lần
 *    · TOKEN CÒN SỐNG        = ĐANG dùng được ngay bây giờ
 *  Một page nối từ 3 tháng trước thì có dòng nhưng token đã chết. Vì vậy mặc định
 *  hỏi luôn Graph API bằng chính token đã lưu (?thu=0 để tắt nếu chỉ cần đếm).
 *
 *  Chạy TUẦN TỰ từng cửa hàng: pool prod mỗi cửa hàng đúng 1 kết nối.
 * ───────────────────────────────────────────────────────────────────────────── */
/* ─────────────────────────────────────────────────────────────────────────────
 *  CHUYỂN DỮ LIỆU Fb* → Mkt*  —  POST /admin/chuyen-marketing   (05/09/2026)
 *
 *  ⚠ MẶC ĐỊNH CHẠY THỬ. Chỉ đếm và trả mẫu; muốn ghi thật phải gửi {"apply":true}.
 *
 *  Bản đồ:
 *    FbPage         → MktAccount   (platform='facebook', token được MÃ HOÁ lại)
 *    FbContentPlan  → MktCampaign
 *    FbContentDraft → MktContent
 *    FbScheduledPost→ MktPublication (+ MktContent riêng nếu bài không có bản nháp)
 *
 *  CHỐNG TRÙNG: giữ NGUYÊN id cũ làm id mới. Chạy lại lần hai phải ra "bỏ qua —
 *  đã có", tuyệt đối không đẻ thêm bản ghi. (MktAccount dùng khoá tự nhiên
 *  platform+externalId vì id cũ là pageId của Facebook chứ không phải cuid.)
 *
 *  Chạy TUẦN TỰ từng cửa hàng — pool prod mỗi cửa hàng đúng 1 kết nối.
 * ───────────────────────────────────────────────────────────────────────────── */
router.post('/chuyen-marketing', async (req: Request, res: Response) => {
    try {
        const ghiThat = req.body?.apply === true

        /* Không có khoá vault thì KHÔNG chuyển được token — dừng ngay, đừng ghi
         * một nửa. Chạy thử vẫn cho phép để chủ shop xem trước sẽ chuyển những gì. */
        const coKhoa = coKhoaVault()
        if (ghiThat && !coKhoa) {
            res.status(400).json({
                success: false,
                error: 'Thiếu MARKETING_VAULT_KEY nên không mã hoá được token. ' +
                    'Khai secret rồi deploy lại; chạy thử (bỏ apply) thì vẫn xem trước được.',
            })
            return
        }

        const stores = await registryPrisma.store.findMany({
            where: { status: 'active' },
            select: { code: true, name: true, schema: true },
            orderBy: { code: 'asc' },
        })

        const chiTiet: any[] = []
        let tongChuyen = 0, tongBoQua = 0, tongDocHong = 0

        for (const st of stores) {
            const d: any = { cuaHang: st.code, ten: st.name }
            try {
                const sp: any = getStorePrisma(st.schema)

                const [pages, plans, drafts, posts] = [
                    await sp.fbPage.findMany(),
                    await sp.fbContentPlan.findMany(),
                    await sp.fbContentDraft.findMany(),
                    await sp.fbScheduledPost.findMany(),
                ]
                d.nguon = { page: pages.length, chienDich: plans.length, noiDung: drafts.length, baiHen: posts.length }

                if (!pages.length && !plans.length && !drafts.length && !posts.length) {
                    d.ketLuan = 'Không có gì để chuyển.'
                    chiTiet.push(d)
                    continue
                }

                let chuyen = 0, boQua = 0
                const mauBoQua: string[] = []
                /* pageId (Facebook) → MktAccount.id (cuid) — publication cần id nội bộ. */
                const banDoTaiKhoan = new Map<string, string>()

                // ── 1. FbPage → MktAccount ────────────────────────────────────
                for (const p of pages) {
                    const daCo = await sp.mktAccount.findUnique({
                        where: { platform_externalId: { platform: 'facebook', externalId: p.pageId } },
                    })
                    if (daCo) {
                        banDoTaiKhoan.set(p.pageId, daCo.id); boQua++
                        mauBoQua.push(`page ${p.pageId}: đã có`)
                        continue
                    }
                    if (!ghiThat) { chuyen++; banDoTaiKhoan.set(p.pageId, 'CHAY-THU'); continue }
                    const moi = await sp.mktAccount.create({
                        data: {
                            platform: 'facebook', externalId: p.pageId, name: p.name || '',
                            avatar: p.avatar ?? null, category: p.category ?? null,
                            followers: typeof p.fanCount === 'number' ? p.fanCount : null,
                            accessToken: maHoa(p.accessToken),   // ← thô → mã hoá
                            tokenExpiresAt: p.tokenExpiresAt ?? null,
                            status: p.status || 'active', connectedBy: p.connectedBy ?? null,
                        },
                    })
                    banDoTaiKhoan.set(p.pageId, moi.id); chuyen++
                }

                // ── 2. FbContentPlan → MktCampaign (giữ nguyên id) ────────────
                for (const pl of plans) {
                    if (await sp.mktCampaign.findUnique({ where: { id: pl.id } })) {
                        boQua++; mauBoQua.push(`chiến dịch ${pl.id}: đã có`); continue
                    }
                    if (!ghiThat) { chuyen++; continue }
                    await sp.mktCampaign.create({
                        data: {
                            id: pl.id, name: pl.title, goal: pl.goal || '',
                            status: pl.status === 'cancelled' ? 'paused' : (pl.status === 'done' ? 'done' : 'active'),
                            startAt: pl.fromDate, endAt: pl.toDate, createdBy: pl.createdBy ?? null,
                        },
                    })
                    chuyen++
                }

                // ── 3. FbContentDraft → MktContent (giữ nguyên id) ────────────
                const draftTheoPost = new Map<string, any>()
                for (const dr of drafts) {
                    if (dr.scheduledPostId) draftTheoPost.set(dr.scheduledPostId, dr)
                    if (await sp.mktContent.findUnique({ where: { id: dr.id } })) {
                        boQua++; mauBoQua.push(`nội dung ${dr.id}: đã có`); continue
                    }
                    if (!ghiThat) { chuyen++; continue }
                    /* Bài ĐÃ lên lịch/đã đăng nghĩa là chủ shop từng duyệt → coi
                     * revision 1 là đã duyệt. Bài `pending` thì KHÔNG được tự duyệt hộ. */
                    const daDuyet = ['scheduled', 'published'].includes(dr.status)
                    await sp.mktContent.create({
                        data: {
                            id: dr.id, campaignId: dr.planId ?? null,
                            title: dr.title || '', body: dr.message || '',
                            hashtags: dr.hashtags || '[]', linkUrl: dr.linkUrl ?? null,
                            assetIds: '[]', productIds: dr.productIds || '[]',
                            revision: 1, approvedRevision: daDuyet ? 1 : null,
                            approvedAt: daDuyet ? dr.updatedAt : null,
                            rejectReason: dr.rejectReason ?? null,
                            status: dr.status === 'published' ? 'done'
                                : dr.status === 'scheduled' ? 'scheduled'
                                    : dr.status === 'rejected' ? 'rejected' : 'pending',
                            source: dr.source || 'ai', createdBy: dr.createdBy ?? null,
                        },
                    })
                    chuyen++
                }

                // ── 4. FbScheduledPost → MktPublication ───────────────────────
                for (const po of posts) {
                    if (await sp.mktPublication.findUnique({ where: { id: po.id } })) {
                        boQua++; mauBoQua.push(`bài hẹn ${po.id}: đã có`); continue
                    }
                    const accId = banDoTaiKhoan.get(po.pageId)
                    if (!accId) {
                        /* Bài hẹn trỏ tới page KHÔNG còn trong FbPage — không dựng
                         * được tài khoản đích. Nói rõ lý do thay vì im lặng bỏ. */
                        boQua++; mauBoQua.push(`bài hẹn ${po.id}: page ${po.pageId} không còn trong FbPage`)
                        continue
                    }
                    if (!ghiThat) { chuyen++; continue }

                    /* Bài hẹn không có bản nháp nào trỏ tới → dựng một MktContent
                     * riêng, nếu không thì mất hẳn nội dung bài. */
                    let contentId = draftTheoPost.get(po.id)?.id
                    if (!contentId) {
                        const c = await sp.mktContent.create({
                            data: {
                                title: '', body: po.message || '', linkUrl: po.linkUrl ?? null,
                                revision: 1, approvedRevision: 1, approvedAt: po.createdAt,
                                status: po.status === 'published' ? 'done' : 'scheduled',
                                source: 'manual', createdBy: po.createdBy ?? null,
                            },
                        })
                        contentId = c.id
                    }
                    await sp.mktPublication.create({
                        data: {
                            id: po.id, contentId, accountId: accId,
                            idempotencyKey: `${contentId}|${accId}|1`,
                            scheduledAt: po.scheduledAt,
                            status: po.status === 'published' ? 'sent'
                                : po.status === 'failed' ? 'failed'
                                    : po.status === 'cancelled' ? 'cancelled' : 'queued',
                            remotePostId: po.fbPostId ?? null,
                            errorMessage: po.errorMessage ?? null,
                            sentAt: po.publishedAt ?? null,
                        },
                    })
                    chuyen++
                }

                d.seChuyen = chuyen
                d.boQua = boQua
                if (mauBoQua.length) d.viDuBoQua = mauBoQua.slice(0, 5)
                tongChuyen += chuyen; tongBoQua += boQua
            } catch (e: any) {
                /* Đọc hỏng KHÁC "không có gì" — ghi riêng, đừng để lẫn vào số 0. */
                d.docDuoc = false
                d.loi = String(e?.message || e).slice(0, 200)
                tongDocHong++
            }
            chiTiet.push(d)
        }

        res.json({
            success: true,
            data: {
                cheDo: ghiThat ? 'GHI THẬT' : 'CHẠY THỬ (gửi {"apply":true} để ghi)',
                coKhoaVault: coKhoa,
                soCuaHang: stores.length,
                soCuaHangDocHong: tongDocHong,
                tongSeChuyen: tongChuyen,
                tongBoQua: tongBoQua,
                chiTiet,
                ketLuan: tongDocHong > 0
                    ? `⚠ ${tongDocHong} cửa hàng ĐỌC HỎNG — số liệu dưới đây THIẾU, đừng coi là "không có gì".`
                    : tongChuyen === 0
                        ? 'Không có bản ghi nào cần chuyển (đã chuyển xong, hoặc chưa từng có dữ liệu Fb*).'
                        : `${ghiThat ? 'Đã chuyển' : 'Sẽ chuyển'} ${tongChuyen} bản ghi.`,
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err) })
    }
})

router.get('/do-fanpage', async (req: Request, res: Response) => {
    try {
        const thuToken = String(req.query.thu ?? '1') !== '0'
        const stores = await prisma.store.findMany()
        const ketQua: any[] = []
        let tongPage = 0, tongSong = 0, tongChet = 0, tongKhongThu = 0

        for (const store of stores) {
            const dong: any = {
                cuaHang: store.name,
                ma: (store as any).code ?? null,
                coCoHasFanpages: !!(store as any).hasFanpages,
            }
            try {
                const sp: any = getStorePrisma((store as any).schema)
                const pages = await sp.fbPage.findMany({
                    select: {
                        pageId: true, name: true, status: true, fanCount: true,
                        tokenExpiresAt: true, webhookSubscribed: true,
                        autoReplyEnabled: true, lastSyncAt: true, connectedBy: true,
                        createdAt: true, accessToken: true,
                    },
                    orderBy: { createdAt: 'asc' },
                })
                dong.soPage = pages.length
                tongPage += pages.length

                const ds: any[] = []
                for (const pg of pages) {
                    const tok = String(pg.accessToken || '')
                    const mo: any = {
                        pageId: pg.pageId,
                        ten: pg.name,
                        trangThai: pg.status,
                        fan: pg.fanCount,
                        /* CHỈ độ dài — không một ký tự nào của token đi ra ngoài. */
                        doDaiToken: tok.length,
                        hanToken: pg.tokenExpiresAt,
                        webhook: pg.webhookSubscribed,
                        tuTraLoi: pg.autoReplyEnabled,
                        noiLuc: pg.createdAt,
                        dongBoCuoi: pg.lastSyncAt,
                    }
                    if (!thuToken) {
                        mo.tokenConSong = null
                        mo.ghiChu = 'chưa thử (?thu=0) — KHÔNG kết luận là chết'
                        tongKhongThu++
                    } else if (!tok) {
                        mo.tokenConSong = false
                        mo.ghiChu = 'không có token trong CSDL'
                        tongChet++
                    } else {
                        try {
                            const r = await fetch(
                                'https://graph.facebook.com/v21.0/me?fields=id,name' +
                                '&access_token=' + encodeURIComponent(tok))
                            const j: any = await r.json()
                            if (j?.error) {
                                mo.tokenConSong = false
                                mo.ghiChu = 'Facebook từ chối: ' + String(j.error?.message || '').slice(0, 160)
                                tongChet++
                            } else {
                                mo.tokenConSong = true
                                mo.graphTraVe = { id: j?.id ?? null, name: j?.name ?? null }
                                /* Token của page khác page đã lưu = đã lưu nhầm. */
                                mo.khopPageId = String(j?.id || '') === String(pg.pageId)
                                tongSong++
                            }
                        } catch (e: any) {
                            /* Lỗi MẠNG không phải bằng chứng token chết. */
                            mo.tokenConSong = null
                            mo.ghiChu = 'không hỏi được Facebook (mạng máy chủ): ' +
                                String(e?.message || e).slice(0, 120)
                            tongKhongThu++
                        }
                    }
                    ds.push(mo)
                }
                dong.pages = ds

                /* Cờ registry và bảng thật lệch nhau thì fanpageCron sẽ bỏ sót
                 * (cờ false mà có page) hoặc quét thừa (cờ true mà rỗng). */
                if (!!(store as any).hasFanpages !== (pages.length > 0)) {
                    dong.canhBaoLechCo = `Store.hasFanpages=${!!(store as any).hasFanpages} ` +
                        `nhưng bảng FbPage có ${pages.length} dòng — fanpageCron sẽ ` +
                        (pages.length > 0 ? 'BỎ SÓT cửa hàng này.' : 'quét thừa cửa hàng này.')
                }
            } catch (e: any) {
                /* Đọc hỏng ≠ không có. Nói rõ là hỏng. */
                dong.docDuoc = false
                dong.loi = String(e?.message || e).slice(0, 180)
            }
            ketQua.push(dong)
        }

        const coDong = ketQua.filter(d => (d.soPage || 0) > 0)
        const ketLuan = tongPage === 0
            ? 'CHƯA cửa hàng nào nối fanpage — bảng FbPage rỗng ở tất cả cửa hàng đọc được.'
            : (tongSong > 0
                ? `${tongSong}/${tongPage} page có token CÒN SỐNG ngay lúc đo ⇒ đường nối fanpage CHẠY ĐƯỢC thật.`
                : `Có ${tongPage} page đã từng nối nhưng KHÔNG page nào còn token sống — phải nối lại.`)

        res.json({
            success: true,
            data: {
                thuTokenThat: thuToken,
                soCuaHang: stores.length,
                soCuaHangDocHong: ketQua.filter(d => d.docDuoc === false).length,
                tongPage, tongTokenSong: tongSong, tongTokenChet: tongChet,
                tongChuaThu: tongKhongThu,
                cuaHangCoPage: coDong.map(d => d.cuaHang),
                ketLuan,
                chiTiet: ketQua,
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

router.get('/store-health', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { code: true, schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'Store not found' }); return }
        const sp = getStorePrisma(store.schema)

        const OPEN = `LOWER(ro.status) IN ('pending','approved','processing','refunded')`
        const [channels, refundedNotReversed, invoicedButReturned, openInQueue] = await chayTheoDot([
            () => sp.$queryRawUnsafe(`
                SELECT name, platform, status,
                       to_char("lastSyncAt",'YYYY-MM-DD HH24:MI') AS "lastSyncAt",
                       to_char("tokenExpiresAt" + interval '7 hours','YYYY-MM-DD') AS "tokenExpiresAt"
                FROM "OnlineChannel" ORDER BY platform, name`),
            () => sp.$queryRawUnsafe(`
                SELECT COUNT(*)::int AS n
                FROM "ReturnOrder" ro JOIN "OnlineOrder" o ON o."orderNumber" = ro."originalInvoice"
                WHERE LOWER(ro.status) = 'refunded' AND o.status NOT IN ('returned','cancelled','CANCELLED')`),
            () => sp.$queryRawUnsafe(`
                SELECT ro.code, ro.status, o."orderNumber", o.platform,
                       ro."totalRefund"::float8 AS refund, e."invoiceNumber"
                FROM "ReturnOrder" ro
                JOIN "OnlineOrder" o ON o."orderNumber" = ro."originalInvoice"
                JOIN "Transaction" t ON t."receiptNumber" = ('ONLINE-' || o."orderNumber")
                JOIN "EInvoice" e ON e."transactionId" = t.id AND e.status IN ('issued','SENT')
                WHERE ${OPEN} ORDER BY ro."createdAt" DESC LIMIT 50`),
            () => sp.$queryRawUnsafe(`
                SELECT COUNT(DISTINCT o.id)::int AS n
                FROM "ReturnOrder" ro
                JOIN "OnlineOrder" o ON o."orderNumber" = ro."originalInvoice"
                JOIN "Transaction" t ON t."receiptNumber" = ('ONLINE-' || o."orderNumber")
                WHERE ${OPEN} AND t.status IN ('completed','partial','returned')
                  AND NOT EXISTS (SELECT 1 FROM "EInvoice" e WHERE e."transactionId" = t.id AND e.status IN ('issued','SENT'))`),
        ])
        res.json({
            success: true,
            data: {
                store: store.code,
                channels,
                refundedNotReversed: (refundedNotReversed as any[])[0]?.n ?? 0,
                invoicedButReturned: invoicedButReturned,
                openReturnStillInQueue: (openInQueue as any[])[0]?.n ?? 0,
            },
        })
    } catch (err: any) {
        console.error('Admin store-health error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

// ─── POST /admin/merge-product ───────────────────────────────────────────────
// Gộp 2 mã hàng kèm đồng hoá số lượng (xem src/lib/mergeProduct.ts).
// Body: { storeCode, fromSku, toSku, rate, dryRun }
router.post('/merge-product', async (req: Request, res: Response) => {
    try {
        const { mergeProduct } = await import('../lib/mergeProduct')
        const b = req.body || {}
        const storeCode = String(b.storeCode || '').trim()
        const fromSku = String(b.fromSku || '').trim()
        const toSku = String(b.toSku || '').trim()
        const rate = Number(b.rate) || 1
        const dryRun = b.dryRun !== false && b.dryRun !== 'false'
        if (!storeCode || !fromSku || !toSku) { res.status(400).json({ success: false, error: 'Thiếu storeCode/fromSku/toSku' }); return }
        if (!(rate > 0)) { res.status(400).json({ success: false, error: 'rate phải > 0' }); return }
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return }
        const data = await mergeProduct(getStorePrisma(store.schema), {
            fromSku, toSku, rate, dryRun, force: b.force === true,
            mainUnit: b.mainUnit === 'source' ? 'source' : 'target',
            unitName: b.unitName ? String(b.unitName) : undefined,
        })
        res.json({ success: true, dryRun, data })
    } catch (err: any) {
        console.error('Admin merge-product error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

// ─── POST /admin/clean-fake-fees ─────────────────────────────────────────────
// DỌN PHÍ SÀN ẢO: bản sync cũ ghi platformFee = tổng × hoa hồng cấu hình rồi hiện
// như phí thật. Phí thật của sàn (escrow/settlement) gần như không bao giờ ra
// đúng một tỷ lệ phẳng, nên dấu hiệu nhận diện là:
//   platformFeeRate > 0 VÀ platformFee = ROUND(total × platformFeeRate / 100)
// Đơn đã đối soát thật thì sync-fees ghi đè platformFee (giữ nguyên rate) nên
// đẳng thức vỡ → không bị đụng tới.
// Body: { storeCode?, dryRun } — dryRun mặc định TRUE, chỉ đếm.
router.post('/clean-fake-fees', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const storeCode = String(b.storeCode || '').trim()
        const dryRun = b.dryRun !== false && b.dryRun !== 'false'
        const stores = await prisma.store.findMany({
            where: { status: 'active', ...(storeCode ? { code: storeCode } : {}) },
            select: { code: true, schema: true },
        })
        const COND = `"platformFeeRate" > 0
                      AND "platformFee" > 0
                      AND ROUND(("total" * "platformFeeRate" / 100)::numeric) = ROUND("platformFee"::numeric)`
        const out: any[] = []
        for (const store of stores) {
            const sp = getStorePrisma(store.schema) as any
            try {
                const stat = await sp.$queryRawUnsafe(`
                    SELECT COUNT(*)::int AS n,
                           COALESCE(SUM("platformFee"),0)::float8 AS "tongPhiAo",
                           COALESCE(SUM("total"),0)::float8 AS "tongDon",
                           to_char(MIN("createdAt") + interval '7 hours','YYYY-MM-DD') AS dau,
                           to_char(MAX("createdAt") + interval '7 hours','YYYY-MM-DD') AS cuoi
                    FROM "OnlineOrder" WHERE ${COND}`)
                const row = (stat as any[])[0] || {}
                if ((row.n || 0) > 0 && !dryRun) {
                    await sp.$executeRawUnsafe(
                        `UPDATE "OnlineOrder"
                         SET "platformFee" = 0, "platformFeeRate" = 0, "netRevenue" = 0
                         WHERE ${COND}`)
                }
                out.push({ store: store.code, ...row })
            } catch (e: any) {
                out.push({ store: store.code, error: e?.message })
            }
        }
        res.json({ success: true, dryRun, data: out })
    } catch (err: any) {
        console.error('Admin clean-fake-fees error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

// ─── GET /admin/shopee-escrow ────────────────────────────────────────────────
// CHỈ ĐỌC: gọi thẳng get_escrow_detail của Shopee cho 1 đơn và trả NGUYÊN VĂN
// phần order_income, để xem sàn thực sự đưa những khoản phí nào ở từng trạng
// thái đơn (đơn chưa hoàn tất vẫn có phí giao dịch — đừng đoán, phải nhìn).
// ?storeCode=KENGISTORE&orderSn=xxx (bỏ tiền tố SPE-)
router.get('/shopee-escrow', async (req: Request, res: Response) => {
    try {
        const { ShopeeService } = await import('../services/platforms')
        const storeCode = String(req.query.storeCode || '').trim()
        const orderSn = String(req.query.orderSn || '').replace(/^SPE-/i, '').trim()
        if (!storeCode || !orderSn) { res.status(400).json({ success: false, error: 'Thiếu storeCode/orderSn' }); return }
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return }
        const sp = getStorePrisma(store.schema) as any

        const order = await sp.onlineOrder.findFirst({
            where: { OR: [{ externalOrderId: orderSn }, { externalOrderId: `SPE-${orderSn}` }, { orderNumber: { contains: orderSn } }] },
            select: { channelId: true, status: true, total: true, platformFee: true, orderNumber: true },
        })
        const channel = await sp.onlineChannel.findFirst({
            where: order?.channelId ? { id: order.channelId } : { platform: 'shopee', status: 'active' },
        })
        if (!channel) { res.status(404).json({ success: false, error: 'Không có kênh Shopee' }); return }

        const svc = new ShopeeService({
            apiKey: channel.apiKey || '', apiSecret: channel.apiSecret || '',
            accessToken: channel.accessToken || undefined, refreshToken: channel.refreshToken || undefined,
            shopId: channel.shopId || undefined,
        })
        const raw = await (svc as any).httpGet(
            (svc as any).apiUrl('/api/v2/payment/get_escrow_detail') + `&order_sn=${orderSn}`)
        res.json({
            success: true,
            data: {
                donTrongHeThong: order || null,
                kenh: channel.name,
                shopeeError: raw?.error || null,
                shopeeMessage: raw?.message || null,
                orderIncome: raw?.response?.order_income ?? null,
                buyerPaymentInfo: raw?.response?.buyer_payment_info ?? null,
            },
        })
    } catch (err: any) {
        console.error('Admin shopee-escrow error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

// ─── POST /admin/clean-dup-mappings ──────────────────────────────────────────
// DỌN ÁNH XẠ SKU TRÙNG. Ràng buộc duy nhất (platformSku, platform) KHÔNG chặn
// được khi platform = NULL — Postgres coi mọi NULL là khác nhau — nên lệnh gộp
// dùng ON CONFLICT không bao giờ trúng và mỗi lần chạy lại đẻ thêm một dòng.
// Hậu quả: đơn về lấy nhằm dòng nào thì theo hệ số dòng đó → trừ kho sai ngẫu nhiên.
// Giữ lại: dòng có hệ số KHỚP mergedRate của sản phẩm mang mã đó; không có thì
// giữ hệ số lớn nhất; hoà thì giữ dòng mới nhất.
// Body: { storeCode?, dryRun } — dryRun mặc định TRUE.
router.post('/clean-dup-mappings', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const storeCode = String(b.storeCode || '').trim()
        const dryRun = b.dryRun !== false && b.dryRun !== 'false'
        const stores = await prisma.store.findMany({
            where: { status: 'active', ...(storeCode ? { code: storeCode } : {}) },
            select: { code: true, schema: true },
        })
        const RANKED = `
            SELECT m.id, LOWER(TRIM(m."platformSku")) AS k, m."conversionRate" AS rate,
                   ROW_NUMBER() OVER (
                       PARTITION BY LOWER(TRIM(m."platformSku"))
                       ORDER BY (CASE WHEN p."mergedRate" IS NOT NULL
                                       AND ABS(COALESCE(m."conversionRate",1) - p."mergedRate") < 0.001
                                      THEN 0 ELSE 1 END),
                                COALESCE(m."conversionRate",1) DESC,
                                m."createdAt" DESC
                   ) AS rn
            FROM "SkuMapping" m
            LEFT JOIN "Product" p ON LOWER(TRIM(p.sku)) = LOWER(TRIM(m."platformSku"))
            WHERE m.platform IS NULL`
        const out: any[] = []
        for (const store of stores) {
            const sp = getStorePrisma(store.schema) as any
            try {
                const dups = await sp.$queryRawUnsafe(
                    `SELECT k, COUNT(*)::int AS n, array_agg(rate ORDER BY rn) AS rates
                     FROM (${RANKED}) x GROUP BY k HAVING COUNT(*) > 1 ORDER BY 2 DESC`)
                const rows = dups as any[]
                if (rows.length > 0 && !dryRun) {
                    await sp.$executeRawUnsafe(
                        `DELETE FROM "SkuMapping" WHERE id IN (SELECT id FROM (${RANKED}) x WHERE rn > 1)`)
                    // Chặn tái diễn: chỉ mục duy nhất RIÊNG cho nhóm platform IS NULL
                    await sp.$executeRawUnsafe(
                        `CREATE UNIQUE INDEX IF NOT EXISTS "SkuMapping_sku_null_platform_key"
                         ON "SkuMapping" (LOWER(TRIM("platformSku"))) WHERE platform IS NULL`)
                }
                out.push({
                    store: store.code,
                    maTrung: rows.length,
                    dongSeXoa: rows.reduce((a: number, r: any) => a + (r.n - 1), 0),
                    chiTiet: rows.slice(0, 10).map((r: any) => ({ ma: r.k, soDong: r.n, heSo: r.rates })),
                })
            } catch (e: any) {
                out.push({ store: store.code, error: e?.message })
            }
        }
        res.json({ success: true, dryRun, data: out })
    } catch (err: any) {
        console.error('Admin clean-dup-mappings error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

// ─── POST /admin/sync-fees ───────────────────────────────────────────────────
// ĐỐI SOÁT PHÍ SÀN thật (escrow Shopee) cho các đơn CHƯA có phí. Chạy theo LÔ
// (limit) để không đụng trần 300s của Cloud Run — gọi lặp tới khi hết.
// Body: { storeCode, limit? }
router.post('/sync-fees', async (req: Request, res: Response) => {
    try {
        const { ShopeeService } = await import('../services/platforms')
        const b = req.body || {}
        const storeCode = String(b.storeCode || '').trim()
        const limit = Math.min(Math.max(1, Number(b.limit) || 300), 800)
        if (!storeCode) { res.status(400).json({ success: false, error: 'Thiếu storeCode' }); return }
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return }
        const sp = getStorePrisma(store.schema) as any

        const channels = await sp.onlineChannel.findMany({
            where: { platform: 'shopee', status: 'active', accessToken: { not: null } },
        })
        const out: any[] = []
        const batDau = Date.now()
        for (const ch of channels) {
            const svc = new ShopeeService({
                apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
                accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
                shopId: ch.shopId || undefined,
            })
            const orders = await sp.onlineOrder.findMany({
                where: {
                    channelId: ch.id, platformFee: 0,
                    status: { notIn: ['cancelled', 'CANCELLED', 'UNPAID'] },
                    externalOrderId: { not: null },
                },
                select: { id: true, externalOrderId: true },
                orderBy: { createdAt: 'desc' },
                take: limit,
            })
            let ok = 0, chuaCo = 0, loi = 0
            const idVuaDoiSoat: string[] = []
            // 6 LUỒNG song song: tuần tự thì mỗi đơn ~1 giây, 800 đơn không bao giờ
            // quét hết trong 230s. Giữ ở 6 (đúng mức lệnh đối soát bên giao diện đã
            // chạy ổn) — đẩy cao hơn có nguy cơ Shopee/CSF chặn IP như đợt livestream.
            await mapWithConcurrency(orders, async (o: any) => {
                if (Date.now() - batDau > 230_000) return   // chừa chỗ trả lời
                const sn = (o.externalOrderId || '').replace(/^SPE-/i, '')
                if (!sn) { chuaCo++; return }
                try {
                    const e = await (svc as any).getEscrowDetail(sn)
                    // luật CHUNG với FeeSync / nút Đồng bộ phí / lượt đọc lại (công tắc DOC_LAI_PHI_SO_CUOI)
                    const { soPhiTuEscrow } = await import('../lib/phiShopeeHoanTat')
                    const s = soPhiTuEscrow(e)
                    if (e && s) {
                        await sp.onlineOrder.update({
                            where: { id: o.id },
                            data: { platformFee: s.phi, netRevenue: s.thucNhan, ...(e.affiliateFee != null ? { affiliateFee: e.affiliateFee } : {}) },
                        })
                        ok++
                        idVuaDoiSoat.push(o.id)
                    } else chuaCo++
                } catch { loi++ }
            }, 6)
            let canhBao: any = null
            if (idVuaDoiSoat.length) {
                try {
                    const { canhBaoLoiNhuanThap } = await import('../lib/canhBaoLoiNhuanThap')
                    canhBao = await canhBaoLoiNhuanThap(sp, idVuaDoiSoat)
                } catch (e: any) { console.warn('[admin sync-fees] cảnh báo lợi nhuận thấp hỏng:', e?.message) }
            }
            out.push({ kenh: ch.name, quet: orders.length, capNhat: ok, chuaCoDuLieu: chuaCo, loi, canhBaoLoiNhuanThap: canhBao })
        }
        res.json({ success: true, data: { kenh: out, giay: Math.round((Date.now() - batDau) / 1000) } })
    } catch (err: any) {
        console.error('Admin sync-fees error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

// ─── POST /admin/lay-lai-phi-don-da-xoa ──────────────────────────────────────
// LẤY LẠI PHÍ SÀN cho đơn sàn ĐÃ BỊ CRON DỌN XOÁ (21/10/2026), ghi vào bảng
// PhiSanDon để thẻ Lãi/Lỗ có số — xem services/layLaiPhiSan.ts.
// ⚠ MẶC ĐỊNH CHẠY THỬ: vẫn hỏi sàn để xem lấy được gì, KHÔNG ghi. Gửi {"apply":true}
// mới ghi. Chỉ ghi PhiSanDon — không đụng phiếu, đơn, sổ.
// Body: { storeCode, apply?, limit? (mặc định 300, tối đa 3000, mỗi sàn), san? 'shopee'|'tiktok',
//         tuNgay?, denNgay? ('YYYY-MM-DD' giờ VN, theo ngày bán trên phiếu; denNgay không tính) }
// Gọi lặp tới khi khopDieuKien về 0. Đơn sàn chưa trả số được hỏi lại cách 2 ngày, tối đa 6 lần.
router.post('/lay-lai-phi-don-da-xoa', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const storeCode = String(b.storeCode || '').trim()
        if (!storeCode) { res.status(400).json({ success: false, error: 'Thiếu storeCode' }); return }
        if (b.san != null && b.san !== 'shopee' && b.san !== 'tiktok') {
            res.status(400).json({ success: false, error: "san phải là 'shopee' hoặc 'tiktok'" }); return
        }
        const ngay = (v: any): Date | null | undefined => {
            if (v == null || v === '') return null
            return /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? new Date(`${v}T00:00:00+07:00`) : undefined
        }
        const tuNgay = ngay(b.tuNgay), denNgay = ngay(b.denNgay)
        if (tuNgay === undefined || denNgay === undefined) {
            res.status(400).json({ success: false, error: 'tuNgay/denNgay phải dạng YYYY-MM-DD' }); return
        }
        const limit = Math.min(Math.max(1, Number(b.limit) || 300), 3000)
        const apply = b.apply === true
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return }
        const sp = getStorePrisma(store.schema) as any

        const { layLaiPhiDonDaXoa } = await import('../services/layLaiPhiSan')
        const batDau = Date.now()
        // 220s rồi thôi nhận đơn mới — chừa chỗ ghi + trả lời trước trần 300s của Cloud Run
        const ketQua = await layLaiPhiDonDaXoa(sp, { apply, gioiHan: limit, san: b.san || undefined, tuNgay, denNgay, hanMs: 220_000 })
        res.json({ success: true, apply, data: { ketQua, giay: Math.round((Date.now() - batDau) / 1000) } })
    } catch (err: any) {
        console.error('Admin lay-lai-phi-don-da-xoa error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

// ─── POST /admin/doc-lai-phi-shopee ──────────────────────────────────────────
// QUÉT LẠI PHÍ + THỰC NHẬN CUỐI của đơn Shopee hoàn tất theo LUẬT SỐ CUỐI (30/11/2026, lib/phiShopeeHoanTat.soCuoiEscrow):
// thực nhận = escrow_amount_after_adjustment (gồm điều chỉnh); escrow ÂM / giá bán về 0 = đơn ĐÃ HOÀN TIỀN (thực nhận âm,
// giá vốn 0 — lib/onlineOrderProfit). Hai phạm vi:
//   'trong-bang' — đơn COMPLETED còn trong bảng (mọi tuổi, kể cả đã có dấu đọc lại)
//   'da-don'     — đơn đã bị cron dọn, số nằm ở PhiSanDon (dò gian như lay-lai-phi-don-da-xoa)
// ⚠ MẶC ĐỊNH CHẠY THỬ: hỏi Shopee thật, in TỪNG đơn sẽ đổi kèm lý do, KHÔNG ghi gì (kể cả bảng dấu). {"apply":true} mới ghi —
// chỉ phí + thực nhận (OnlineOrder / PhiSanDon) + dấu PhiSanDocLai, và chỉ khi số trên đơn chưa bị đường khác đổi từ lúc đọc.
// KHÔNG đụng phiếu, bút toán, hoá đơn, giá (chủ shop 06/09/2026). Ghi thật CHỈ sau khi chủ shop duyệt bản chạy thử, và bật
// DOC_LAI_PHI_SO_CUOI trước — không thì nút "Đồng bộ phí" đè ngược số hoàn tiền dạng điều chỉnh.
// Body: { storeCode, pham, apply?, limit? (300, tối đa 1500), sau? (= data.tiepTheo lượt trước), ma? (mảng mã SPE-…),
//         songSong? (1–3, mặc định 2 — Shopee đi qua proxy Tino), inTatCa? (in cả đơn "như cũ"),
//         chỉ 'da-don': nguon? (mặc định ['chep-truoc-xoa','lay-lai']), chiCoTra?, taoTruoc? ('YYYY-MM-DD' giờ VN),
//         chiPhieuSong? (mặc định true) }
// Gọi lặp với sau = data.tiepTheo tới khi data.xong = true.
router.post('/doc-lai-phi-shopee', async (req: Request, res: Response) => {
    let nha: (() => void) | null = null
    try {
        const b = req.body || {}
        const storeCode = String(b.storeCode || '').trim()
        const sai = (m: string) => { res.status(400).json({ success: false, error: m }) }
        if (!storeCode) return sai('Thiếu storeCode')
        const pham = b.pham
        if (pham !== 'trong-bang' && pham !== 'da-don') return sai("pham phải là 'trong-bang' hoặc 'da-don'")
        if (b.ma != null && (!Array.isArray(b.ma) || b.ma.some((x: any) => typeof x !== 'string'))) return sai('ma phải là mảng chuỗi')
        if (b.nguon != null && (!Array.isArray(b.nguon) || b.nguon.some((x: any) => typeof x !== 'string'))) return sai('nguon phải là mảng chuỗi')
        if (b.taoTruoc != null && b.taoTruoc !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(String(b.taoTruoc))) return sai('taoTruoc phải dạng YYYY-MM-DD')
        const apply = b.apply === true
        const limit = Math.min(Math.max(1, Number(b.limit) || 300), 1500)
        const songSong = Math.min(Math.max(1, Number(b.songSong) || 2), 3)
        const sau = b.sau == null || b.sau === '' ? null : String(b.sau)
        const ma: string[] | null = Array.isArray(b.ma) ? b.ma.map((x: string) => x.trim()).filter(Boolean).slice(0, 500) : null
        const taoTruoc = b.taoTruoc ? new Date(`${b.taoTruoc}T00:00:00+07:00`) : null
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return }
        nha = giuClient(store.schema)   // lượt dài ~4 phút: đừng để client cửa hàng bị thải giữa chừng
        const sp = getStorePrisma(store.schema) as any

        const { ShopeeService } = await import('../services/platforms')
        const { soatLaiTrongBang, soatLaiDaDon } = await import('../lib/phiShopeeHoanTat')
        const { xepGianTheoSoDon } = await import('../lib/phiSanGiuLai')
        const kenh = await sp.onlineChannel.findMany({ where: { platform: 'shopee', status: 'active', accessToken: { not: null } } })
        const dem: any[] = await sp.onlineOrder.groupBy({ by: ['channelId'], _count: { _all: true } })
        const soDon = new Map<string, number>(dem.filter(d => d.channelId).map(d => [String(d.channelId), d._count._all]))
        const gian = xepGianTheoSoDon(kenh as any[], soDon).map((ch: any) => {
            const svc = new ShopeeService({
                apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
                accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
                shopId: ch.shopId || undefined,
            })
            // nemLoi: token chết / bị bóp hạn mức ⇒ "lỗi" (không ghi), không lẫn vào "Shopee chưa có số";
            // imLang khi dò gian (hỏi nhầm gian ra order_not_found là chuyện thường)
            return { id: String(ch.id), ten: String(ch.name || ch.id), docEscrow: (sn: string) => svc.getEscrowDetail(sn, { nemLoi: true, imLang: pham === 'da-don' }) }
        })
        if (!gian.length) { res.json({ success: true, apply, pham, data: { quet: 0, ghiChu: 'Cửa hàng không có gian Shopee nào đang uỷ quyền' } }); return }

        const batDau = Date.now()
        // 220s rồi thôi nhận đơn mới — chừa chỗ ghi + trả lời trước trần 300s của Cloud Run
        const han = batDau + 220_000
        const kq = pham === 'trong-bang'
            ? await soatLaiTrongBang(sp, new Map(gian.map(g => [g.id, g])), { apply, han, gioiHan: limit, sau, ma, songSong, chayDongThoi: mapWithConcurrency })
            : await soatLaiDaDon(sp, gian, {
                apply, han, gioiHan: limit, sau, ma, songSong, chayDongThoi: mapWithConcurrency,
                nguon: b.nguon ?? undefined, chiCoTra: b.chiCoTra === true, taoTruoc, chiPhieuSong: b.chiPhieuSong !== false,
            })
        const { dong, ...tong } = kq
        res.json({
            success: true, apply, pham,
            data: {
                ...tong, gian: gian.map(g => g.ten), giay: Math.round((Date.now() - batDau) / 1000),
                dong: b.inTatCa === true ? dong : dong.filter(d => d.hanhDong !== 'giong'),
            },
        })
    } catch (err: any) {
        console.error('Admin doc-lai-phi-shopee error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    } finally {
        nha?.()
    }
})

// ─── GET /admin/phan-loai-don-chua-lay-phi?storeCode=&tu=0&limit=250 ─────────
// CHỈ ĐỌC (21/10/2026): phân loại phiếu đơn sàn mà PhiSanDon ghi 'chua-lay-duoc'
// (sàn không trả số phí khi lấy lại) — huỷ / giao thất bại / hoàn tiền / … — kèm
// trạng thái sổ của từng phiếu: còn trừ kho, bút toán chưa đảo, đã có hoá đơn, kho
// mẹ còn trừ, có phiếu trả từ sàn. KHÔNG ghi gì — xem services/phanLoaiDonChuaLayPhi.ts.
// Trang theo `tu` (thứ tự mã đơn). hetGio > 0 thì gọi lại cùng `tu` với limit nhỏ hơn.
router.get('/phan-loai-don-chua-lay-phi', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || '').trim()
        if (!storeCode) { res.status(400).json({ success: false, error: 'Thiếu storeCode' }); return }
        const tu = Math.max(0, Math.floor(Number(req.query.tu) || 0))
        const limit = Math.min(Math.max(1, Math.floor(Number(req.query.limit) || 250)), 600)
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return }
        const sp = getStorePrisma(store.schema) as any

        // Kho mẹ: không khai thì 'khong-co'; mở hỏng thì 'loi' — khi đó khoMeRong = null,
        // nghĩa là "không đọc được", KHÔNG phải "kho mẹ không bị trừ".
        let khoMe: { maCon: string; sp: any } | null = null
        let trangThaiKhoMe: 'co' | 'khong-co' | 'loi' = 'khong-co'
        try {
            const { moKhoMe } = await import('../lib/khoMe')
            const k = await moKhoMe(sp)
            if (k) { khoMe = { maCon: k.maCon, sp: k.sp }; trangThaiKhoMe = 'co' }
        } catch (e: any) {
            trangThaiKhoMe = 'loi'
            console.warn('[phan-loai-don-chua-lay-phi] không mở được kho mẹ:', e?.message || e)
        }

        const { phanLoaiDonChuaLayPhi } = await import('../services/phanLoaiDonChuaLayPhi')
        const batDau = Date.now()
        // 200s rồi thôi nhận đơn mới — chừa chỗ đọc sổ + trả lời
        const kq = await phanLoaiDonChuaLayPhi(sp, { tu, gioiHan: limit, hanMs: 200_000, khoMe })
        res.json({ success: true, data: { tu, limit, khoMe: trangThaiKhoMe, giay: Math.round((Date.now() - batDau) / 1000), ...kq } })
    } catch (err: any) {
        console.error('Admin phan-loai-don-chua-lay-phi error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

// ─── POST /admin/sua-phieu-don-da-xoa ────────────────────────────────────────
// SỬA PHIẾU BÁN của đơn sàn đã xoá mà thực ra KHÔNG bán được (21/10/2026) — chủ shop
// chọn phương án A: huỷ phiếu + đảo bút toán + cộng lại kho (huỷ / giao thất bại /
// hoàn tiền có phiếu trả). Hỏi sàn LẠI lúc chạy. Kỳ đã khoá sổ thì bỏ qua.
// ⚠ MẶC ĐỊNH CHẠY THỬ: tính đủ việc sẽ làm, không ghi. {"apply":true} mới ghi.
// KHÔNG đụng hoá đơn điện tử — trả kèm danh sách HĐ để kế toán điều chỉnh.
// Body: { storeCode, apply?, tu? (thứ tự mã đơn), limit? (mặc định 200, tối đa 400) }
// Xem services/suaPhieuDonDaXoa.ts. Chạy lại cùng trang là vô hại.
router.post('/sua-phieu-don-da-xoa', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const storeCode = String(b.storeCode || '').trim()
        if (!storeCode) { res.status(400).json({ success: false, error: 'Thiếu storeCode' }); return }
        const tu = Math.max(0, Math.floor(Number(b.tu) || 0))
        const limit = Math.min(Math.max(1, Math.floor(Number(b.limit) || 200)), 400)
        const apply = b.apply === true
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return }
        const sp = getStorePrisma(store.schema) as any
        const { suaPhieuDonDaXoa } = await import('../services/suaPhieuDonDaXoa')
        const batDau = Date.now()
        const kq = await suaPhieuDonDaXoa(sp, { apply, tu, gioiHan: limit, hanMs: 220_000 })
        res.json({ success: true, data: { tu, limit, giay: Math.round((Date.now() - batDau) / 1000), ...kq } })
    } catch (err: any) {
        console.error('Admin sua-phieu-don-da-xoa error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

// ─── POST /admin/dao-phieu-don-hoan-tien ─────────────────────────────────────
// ĐƠN SÀN ĐÃ HOÀN TIỀN TOÀN BỘ MÀ PHIẾU BÁN `ONLINE-<mã>` CÒN SỐNG (01/12/2026) — services/daoPhieuDonHoanTien.ts.
// Nhận diện bằng TIỀN, không bằng trạng thái vụ trả: Shopee — số quyết toán cuối (giá bán về 0 VÀ thực nhận ≤ 0);
// TikTok — vụ trả 'refunded' đủ tiền phiếu. Sàn bồi thường / hoàn một phần ⇒ giữ phiếu. Đơn đã bị cron dọn vẫn xét được.
// ⚠ MẶC ĐỊNH CHẠY THỬ: hỏi sàn thật, in TỪNG đơn kèm hành động, lý do, bút toán sẽ đảo, dòng kho, hoá đơn điện tử —
// KHÔNG ghi gì. {"apply":true} mới ghi, CHỈ sau khi chủ shop duyệt bản chạy thử, và PHẢI nói cheDoKho:
//   'khi-hang-ve' — huỷ phiếu + đảo doanh thu; kho chỉ cộng (và giá vốn chỉ đảo) khi trạm quay nhận hàng NGUYÊN VẸN
//   'cong-kho'    — huỷ phiếu + đảo mọi bút toán + cộng kho ngay (như công cụ 21/10)
// KHÔNG đụng hoá đơn điện tử (trả danh sách để kế toán lập HĐ điều chỉnh), giá, phí sàn, OnlineOrder.status.
// Body: { storeCode, apply?, cheDoKho?, ma? (mảng SPE-…/TIK-…), lamNot? (làm nốt phiếu chính công cụ đã huỷ),
//         sau? (= data.tiepTheo lượt trước), limit? (150, tối đa 400), songSong? (1–3, mặc định 2), chiHanhDong? }
// Gọi lặp với sau = data.tiepTheo tới khi data.xong = true. Chạy lại vô hại.
router.post('/dao-phieu-don-hoan-tien', async (req: Request, res: Response) => {
    let nha: (() => void) | null = null
    try {
        const b = req.body || {}
        const storeCode = String(b.storeCode || '').trim()
        const sai = (m: string) => { res.status(400).json({ success: false, error: m }) }
        if (!storeCode) return sai('Thiếu storeCode')
        const apply = b.apply === true
        const cheDoKho = b.cheDoKho == null || b.cheDoKho === '' ? null : String(b.cheDoKho)
        if (cheDoKho != null && cheDoKho !== 'khi-hang-ve' && cheDoKho !== 'cong-kho') return sai("cheDoKho phải là 'khi-hang-ve' hoặc 'cong-kho'")
        if (apply && !cheDoKho) return sai('Ghi thật phải nói rõ cheDoKho — chủ shop chọn')
        if (b.ma != null && (!Array.isArray(b.ma) || b.ma.some((x: any) => typeof x !== 'string'))) return sai('ma phải là mảng chuỗi')
        const limit = Math.min(Math.max(1, Math.floor(Number(b.limit) || 150)), 400)
        const songSong = Math.min(Math.max(1, Number(b.songSong) || 2), 3)
        const sau = b.sau == null || b.sau === '' ? null : String(b.sau)
        const ma: string[] | null = Array.isArray(b.ma) ? b.ma.map((x: string) => x.trim()).filter(Boolean).slice(0, 500) : null
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return }
        nha = giuClient(store.schema)   // lượt dài ~4 phút: đừng để client cửa hàng bị thải giữa chừng
        const sp = getStorePrisma(store.schema) as any

        const { ShopeeService } = await import('../services/platforms')
        const { xepGianTheoSoDon } = await import('../lib/phiSanGiuLai')
        const { soatDonHoanTien } = await import('../services/daoPhieuDonHoanTien')
        const kenh = await sp.onlineChannel.findMany({ where: { platform: 'shopee', status: 'active', accessToken: { not: null } } })
        const dem: any[] = await sp.onlineOrder.groupBy({ by: ['channelId'], _count: { _all: true } })
        const soDon = new Map<string, number>(dem.filter(d => d.channelId).map(d => [String(d.channelId), d._count._all]))
        const gian = xepGianTheoSoDon(kenh as any[], soDon).map((ch: any) => {
            const svc = new ShopeeService({
                apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
                accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
                shopId: ch.shopId || undefined,
            })
            // nemLoi: token chết / bị bóp hạn mức ⇒ "lỗi" (không đảo), không lẫn vào "Shopee chưa có số"; imLang: hỏi nhầm gian là thường
            return { id: String(ch.id), ten: String(ch.name || ch.id), docEscrow: (sn: string) => svc.getEscrowDetail(sn, { nemLoi: true, imLang: true }) }
        })
        const kq = await soatDonHoanTien(sp, gian, {
            apply, cheDoKho: (cheDoKho || 'khi-hang-ve') as 'khi-hang-ve' | 'cong-kho', ma, lamNot: b.lamNot === true,
            sau, gioiHan: limit, hanMs: 220_000, songSong, chayDongThoi: mapWithConcurrency,
        })
        res.json({
            success: true,
            data: { ...kq, gian: gian.map(g => g.ten), dong: b.chiHanhDong === true ? kq.dong.filter(d => d.hanhDong !== 'bo-qua') : kq.dong },
        })
    } catch (err: any) {
        console.error('Admin dao-phieu-don-hoan-tien error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    } finally {
        nha?.()
    }
})

// ─── POST /admin/tru-ton-hoan-khong-nguyen-ven ───────────────────────────────
// HÀNG HOÀN KHÔNG NGUYÊN VẸN ĐÃ BỊ CỘNG VÀO TỒN BÁN ĐƯỢC LÚC SÀN HOÀN TIỀN (05/12/2026) — services/truTonHoanKhongNguyenVen.ts.
// Đường đảo cũ (trước f100191) cộng tồn bán được ngay lúc vụ trả sang 'refunded', không chờ trạm quay ⇒ hàng về vỡ / đã dùng
// / hư vỏ vẫn nằm trong tồn bán được. Công cụ trừ lại ĐÚNG phần đã cộng (thẻ kho xuất, ref ONLINE-<mã>), KHÔNG đưa vào Kho
// Hư Hỏng (chỉ khi khiếu nại thắng — lib/hangHoanHu khi đó thấy thẻ trừ lại nên không trừ lần hai).
// ⚠ MẶC ĐỊNH CHẠY THỬ: in từng vụ (dòng nhận hàng, lúc hoàn tiền, thẻ cộng, tồn hiện tại, chỉnh tồn sau đó, kho hư) + tổng
// theo mã hàng — KHÔNG ghi gì. {"apply":true} CHỈ sau khi chủ shop duyệt bản chạy thử, PHẢI nói ghiGiaVon (true/false — chủ
// shop chọn: ghi lại giá vốn Nợ 632 / Có 156 phần đã đảo lúc hoàn) và duyet (ai duyệt, lúc nào — ghi vào thẻ kho + nhật ký).
// Body: { storeCode, san? ('tiktok' mặc định | 'shopee'), apply?, ghiGiaVon?, duyet?, ma? (mảng TIK-…/RTN-TT-…), chiViec? }
// Chạy lại vô hại: thẻ trừ lại được đếm, bút toán GVHONG- unique. Sau khi ghi, chạy thử lại phải ra vuSeTru = 0.
router.post('/tru-ton-hoan-khong-nguyen-ven', async (req: Request, res: Response) => {
    let nha: (() => void) | null = null
    try {
        const b = req.body || {}
        const storeCode = String(b.storeCode || '').trim()
        const sai = (m: string) => { res.status(400).json({ success: false, error: m }) }
        if (!storeCode) return sai('Thiếu storeCode')
        const san = b.san == null || b.san === '' ? 'tiktok' : String(b.san)
        if (san !== 'tiktok' && san !== 'shopee') return sai("san phải là 'tiktok' hoặc 'shopee'")
        const apply = b.apply === true
        if (b.ghiGiaVon != null && typeof b.ghiGiaVon !== 'boolean') return sai('ghiGiaVon phải là true/false')
        if (apply && typeof b.ghiGiaVon !== 'boolean') return sai('Ghi thật phải nói rõ ghiGiaVon (true/false) — chủ shop chọn')
        const duyet = String(b.duyet || '').trim().slice(0, 120)
        if (apply && !duyet) return sai('Ghi thật phải ghi duyet (ai duyệt, lúc nào)')
        if (b.ma != null && (!Array.isArray(b.ma) || b.ma.some((x: any) => typeof x !== 'string'))) return sai('ma phải là mảng chuỗi')
        const ma: string[] | null = Array.isArray(b.ma) ? b.ma.map((x: string) => x.trim()).filter(Boolean).slice(0, 500) : null
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return }
        nha = giuClient(store.schema)
        const sp = getStorePrisma(store.schema) as any
        const { soatTruTonHoanKhongNguyenVen } = await import('../services/truTonHoanKhongNguyenVen')
        const kq = await soatTruTonHoanKhongNguyenVen(sp, { san, apply, ghiGiaVon: b.ghiGiaVon === true, ma, duyet: duyet || null })
        res.json({ success: true, data: b.chiViec === true ? { ...kq, vu: kq.vu.filter(v => v.hanhDong !== 'xong') } : kq })
    } catch (err: any) {
        console.error('Admin tru-ton-hoan-khong-nguyen-ven error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    } finally {
        nha?.()
    }
})

// ─── GET /admin/order-trace?code=… ───────────────────────────────────────────
// CHỈ ĐỌC: tra trọn vòng đời 1 đơn sàn — đơn gốc, phiếu bán, phiếu trả hàng,
// hoá đơn điện tử. Nhận mã đơn sàn có/không prefix (260703PVMJ7K94 hoặc
// SPE-260703PVMJ7K94) lẫn mã phiếu bán (ONLINE-SPE-…).
router.get('/order-trace', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const code = String(req.query.code || '').trim()
        if (!code) { res.status(400).json({ success: false, error: 'thiếu ?code=' }); return }
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp = getStorePrisma(store.schema) as any
        // Khớp lỏng: chứa mã (bỏ mọi prefix ONLINE-/SPE-/TIK-)
        const bare = code.replace(/^ONLINE-/i, '').replace(/^(SPE|TIK)-/i, '')
        const like = `%${bare}%`
        const orders = await sp.$queryRawUnsafe(
            `SELECT o.id, o."orderNumber", o."externalOrderId", o.platform, o.status, o."paymentStatus",
                    o.total, o."createdAt", o."deliveredAt", o."channelId", c.name AS "channelName"
             FROM "OnlineOrder" o LEFT JOIN "OnlineChannel" c ON c.id = o."channelId"
             WHERE o."orderNumber" ILIKE $1 OR o."externalOrderId" ILIKE $1 LIMIT 5`, like)
        const txs = await sp.$queryRawUnsafe(
            `SELECT id, "receiptNumber", status, total, "vatStatus", "vatInvoiceNumber", "createdAt"
             FROM "Transaction" WHERE "receiptNumber" ILIKE $1 LIMIT 5`, like)
        const returns = await sp.$queryRawUnsafe(
            `SELECT id, code, "originalInvoice", status, "refundAmount", "createdAt", "refundedAt"
             FROM "ReturnOrder" WHERE "originalInvoice" ILIKE $1 OR code ILIKE $1 LIMIT 10`, like)
        const invoices = await sp.$queryRawUnsafe(
            `SELECT e.id, e."invoiceNumber", e."invoiceSymbol", e.status, e."totalAmount",
                    e."invoiceDate", e."replacedByInvoiceId", e."transactionId"
             FROM "EInvoice" e JOIN "Transaction" t ON t.id = e."transactionId"
             WHERE t."receiptNumber" ILIKE $1 LIMIT 10`, like)
        res.json({
            success: true,
            data: {
                timKiem: bare,
                donSan: orders, phieuBan: txs, phieuTra: returns, hoaDon: invoices,
                ketLuan: {
                    coDonSan: (orders as any[]).length > 0,
                    /* CÂU HỎI TRUNG TÂM của công cụ này: đơn đã VÀO SỔ chưa.
                     * Thiếu nó thì người dùng phải tự đếm `phieuBan.length` —
                     * đúng việc tôi phải làm bằng tay suốt buổi soát 16/08 khi
                     * kiểm 9 đơn trượt có tự lên phiếu lại không (7/9 lành sau
                     * 3 phút). Đơn đã bán mà thiếu phiếu = doanh thu ngoài sổ. */
                    coPhieuBan: (txs as any[]).length > 0,
                    /* `daVaoSo` NỐI ĐÍCH DANH, không dựa vào `txs.length`.
                     *
                     * Mọi mảng ở trên tìm bằng `ILIKE '%<mã>%'` — khớp mờ, cố ý,
                     * để người dùng gõ thiếu tiền tố vẫn ra. Nhưng một trường
                     * tên "đã vào sổ" mà dựng trên khớp mờ là câu trả lời dứt
                     * khoát đặt trên bằng chứng lỏng: một phiếu của đơn KHÁC có
                     * mã chứa chuỗi này cũng làm nó thành true.
                     *
                     * Quy ước nối là `receiptNumber = 'ONLINE-' || orderNumber`
                     * (xem dedup-by-subtraction-trap) — so đúng bằng nó. */
                    daVaoSo: (orders as any[]).some((o: any) =>
                        (txs as any[]).some((t: any) =>
                            String(t.receiptNumber || '').toUpperCase()
                            === `ONLINE-${String(o.orderNumber || '')}`.toUpperCase())),
                    coTraHang: (returns as any[]).length > 0,
                    daXuatHoaDon: (invoices as any[]).some((i: any) => ['SENT', 'issued', 'SIGNED'].includes(i.status)),
                },
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message })
    }
})

// ─── POST /admin/backfill-delivered ──────────────────────────────────────────
// Vá NGÀY KHÁCH NHẬN HÀNG cho đơn SHOPEE (sàn không trả ngày giao trong chi tiết
// đơn → phải lấy từ vận đơn). Hàng đợi xuất HĐ gom theo ngày này nên sai ngày =
// xuất hoá đơn sai kỳ. MẶC ĐỊNH CHẠY THỬ, apply=1 mới ghi.
router.post('/backfill-delivered', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || req.body?.storeCode || 'KENGISTORE').trim()
        const days = Math.min(Math.max(1, Number(req.query.days || req.body?.days) || 60), 365)
        const limit = Math.min(Math.max(1, Number(req.query.limit || req.body?.limit) || 200), 1000)
        const apply = String(req.query.apply || req.body?.apply || '') === '1'
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp = getStorePrisma(store.schema) as any
        const since = new Date(Date.now() - days * 86400_000)
        const t0 = Date.now()
        const DEADLINE = 240_000 // Cloud Run 300s — chừa chỗ trả response

        const channels = await sp.onlineChannel.findMany({
            where: { status: 'active', accessToken: { not: null }, platform: 'shopee' },
        })
        const { ShopeeService } = await import('../services/platforms/shopee')
        const out: any[] = []
        for (const ch of channels) {
            const row: any = { channel: ch.name }
            try {
                // Đơn đã giao/hoàn tất mà CHƯA có ngày nhận
                const orders: any[] = await sp.$queryRawUnsafe(
                    `SELECT id, "orderNumber", "externalOrderId", "createdAt"
                     FROM "OnlineOrder"
                     WHERE "channelId" = $1 AND "deliveredAt" IS NULL
                       AND "createdAt" >= $2
                       AND UPPER(status) IN ('DELIVERED','COMPLETED','TO_CONFIRM_RECEIVE')
                     ORDER BY "createdAt" DESC LIMIT ${limit}`, ch.id, since)
                row.donThieuNgay = orders.length
                // ?countOnly=1 — CHỈ ĐẾM, không gọi API sàn (tránh dội Shopee)
                if (String(req.query.countOnly || '') === '1') {
                    const tong: any[] = await sp.$queryRawUnsafe(
                        `SELECT COUNT(*)::int AS n FROM "OnlineOrder"
                         WHERE "channelId" = $1 AND "deliveredAt" IS NULL
                           AND UPPER(status) IN ('DELIVERED','COMPLETED','TO_CONFIRM_RECEIVE')`, ch.id)
                    const daCo: any[] = await sp.$queryRawUnsafe(
                        `SELECT COUNT(*)::int AS n FROM "OnlineOrder"
                         WHERE "channelId" = $1 AND "deliveredAt" IS NOT NULL`, ch.id)
                    row.tongConThieu = tong[0]?.n ?? 0
                    row.daCoNgayNhan = daCo[0]?.n ?? 0
                    out.push(row); continue
                }
                if (!orders.length) { out.push(row); continue }

                const svc = new ShopeeService({
                    apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
                    accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
                    shopId: ch.shopId || undefined,
                })
                let lay = 0, khongCo = 0, loi = 0, ghi = 0, hetGio = false
                const mau: any[] = []
                // Tuần tự + nghỉ ngắn: API vận đơn gọi từng đơn, bắn ồ ạt dễ dính
                // giới hạn tốc độ của Shopee (đã từng bị chặn IP vì flood).
                for (const o of orders) {
                    if (Date.now() - t0 > DEADLINE) { hetGio = true; break }
                    try {
                        const dt = await svc.getDeliveredTime(String(o.externalOrderId || ''))
                        if (dt) {
                            lay++
                            if (mau.length < 5) mau.push({
                                orderNumber: o.orderNumber,
                                dat: String(o.createdAt).slice(0, 10),
                                nhan: dt.toISOString().slice(0, 16).replace('T', ' '),
                            })
                            if (apply) {
                                await sp.onlineOrder.update({ where: { id: o.id }, data: { deliveredAt: dt } })
                                ghi++
                            }
                        } else khongCo++
                    } catch (e: any) {
                        loi++
                        // Giữ lại lý do lỗi — nuốt im lặng thì không biết vì sao
                        // dừng (hết hạn token? bị chặn tốc độ? đơn không có vận đơn?)
                        if (!row.lyDoLoi) row.lyDoLoi = String(e?.message || e).slice(0, 200)
                    }
                    await new Promise(r => setTimeout(r, 120))
                }
                Object.assign(row, { layDuoc: lay, khongCoDuLieu: khongCo, loi, daGhi: ghi, hetGio, mau })
            } catch (e: any) { row.loi = e?.message }
            out.push(row)
        }
        res.json({ success: true, data: { chayThu: !apply, days, giay: Math.round((Date.now() - t0) / 1000), channels: out } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message })
    }
})

// ─── GET /admin/shopee-auth-urls ─────────────────────────────────────────────
// Phát link KẾT NỐI LẠI (authorize) cho mọi kênh Shopee của store. Link Shopee
// ký theo timestamp nên CHỈ SỐNG VÀI PHÚT — hết hạn thì gọi lại endpoint này.
// Callback dùng đúng đường sẵn có nên token mới tự ghi đè vào kênh.
router.get('/shopee-auth-urls', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp = getStorePrisma(store.schema) as any
        const channels = await sp.onlineChannel.findMany({
            where: { platform: 'shopee' },
            select: { id: true, name: true, apiKey: true, apiSecret: true, shopId: true, status: true, tokenExpiresAt: true },
        })
        const { ShopeeService } = await import('../services/platforms/shopee')
        const baseUrl = process.env.APP_BASE_URL || 'https://api.kengi.vn'
        const out = channels.map((ch: any) => {
            try {
                const svc = new ShopeeService({ apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '', shopId: ch.shopId || undefined })
                const redirectUri = `${baseUrl}/api/online-orders/channels/${ch.id}/callback`
                const state = Buffer.from(JSON.stringify({ channelId: ch.id })).toString('base64')
                return {
                    channel: ch.name, channelId: ch.id, shopId: ch.shopId, status: ch.status,
                    tokenHetHan: ch.tokenExpiresAt,
                    authUrl: svc.generateAuthUrl(redirectUri, state),
                }
            } catch (e: any) {
                return { channel: ch.name, channelId: ch.id, loi: e?.message }
            }
        })
        res.json({ success: true, data: { luuY: 'Link ký theo thời gian, chỉ sống vài phút — bấm ngay sau khi lấy', channels: out } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message })
    }
})

// ─── GET /admin/channel-auth-urls ────────────────────────────────────────────
// Soi cấu hình OAuth của MỌI kênh (hoặc lọc ?platform=lazada): App Key đã lưu
// chưa, URL uỷ quyền sinh ra trông thế nào. Dựng để truy lỗi "Thiếu Tham số"
// bên Lazada — lỗi đó chỉ xảy ra khi client_id rỗng.
// KHÔNG trả App Secret; App Key chỉ trả 4 ký tự cuối (bản đầy đủ nằm trong
// authUrl vì trình duyệt vốn nhìn thấy nó).
router.get('/channel-auth-urls', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const platform = String(req.query.platform || '').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp = getStorePrisma(store.schema) as any
        const channels = await sp.onlineChannel.findMany({
            where: platform ? { platform } : {},
            select: { id: true, name: true, platform: true, apiKey: true, apiSecret: true, shopId: true, status: true, tokenExpiresAt: true },
        })
        const { getPlatformService } = await import('../services/platforms')
        const baseUrl = process.env.APP_BASE_URL || 'https://api.kengi.vn'
        const out = channels.map((ch: any) => {
            const apiKey = (ch.apiKey || '').trim()
            const apiSecret = (ch.apiSecret || '').trim()
            const info: any = {
                channel: ch.name, channelId: ch.id, platform: ch.platform, status: ch.status,
                apiKeyDaiKyTu: apiKey.length,
                apiKeyDuoi4: apiKey ? apiKey.slice(-4) : null,
                apiSecretDaiKyTu: apiSecret.length,
                tokenHetHan: ch.tokenExpiresAt,
            }
            if (!apiKey || !apiSecret) {
                info.loi = `Thiếu ${[!apiKey && 'App Key', !apiSecret && 'App Secret'].filter(Boolean).join(' và ')} trong DB`
                return info
            }
            try {
                const svc = getPlatformService(ch.platform, { apiKey, apiSecret, shopId: ch.shopId || undefined })
                if (!svc) { info.loi = 'Nền tảng không có tích hợp API'; return info }
                const redirectUri = ch.platform === 'tiktok'
                    ? `${baseUrl}/api/online-orders/tiktok/callback`
                    : `${baseUrl}/api/online-orders/channels/${ch.id}/callback`
                const state = Buffer.from(JSON.stringify({ channelId: ch.id })).toString('base64')
                info.redirectUri = redirectUri
                info.authUrl = svc.generateAuthUrl(redirectUri, state)
            } catch (e: any) {
                info.loi = e?.message
            }
            return info
        })
        res.json({ success: true, data: { channels: out } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message })
    }
})

// ─── POST /admin/reconcile-refunds ───────────────────────────────────────────
// ĐỐI SOÁT HOÀN TIỀN THEO TỔNG TIỀN ĐƠN (đường vòng khi get_return_list của
// Shopee im lặng — đã xác minh 31/07/2026: API phiếu trả không báo gì sau 14/07
// nhưng get_order_detail vẫn trừ đúng khoản khách trả vào total_amount).
// So tổng tiền Shopee hiện tại với tổng đã lưu; thiếu hụt = khách đã được hoàn.
// MẶC ĐỊNH CHẠY THỬ (không ghi) — apply=1 mới tạo phiếu trả.
router.post('/reconcile-refunds', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || req.body?.storeCode || 'KENGISTORE').trim()
        const days = Math.min(Math.max(1, Number(req.query.days || req.body?.days) || 30), 180)
        // ĐÃ CHỨNG MINH SAI (31/07/2026): total_amount của Shopee là số khách
        // THỰC TRẢ (đã trừ voucher sàn + xu), còn tổng mình lưu là tiền hàng sau
        // giảm giá shop → 82% đơn "chênh" chỉ vì voucher, KHÔNG phải hoàn tiền.
        // Chạy thử để chẩn đoán thì được; GHI DỮ LIỆU thì cấm.
        const apply = false
        if (String(req.query.apply || req.body?.apply || '') === '1') {
            res.status(400).json({
                success: false,
                error: 'Đã khoá: chênh lệch tổng tiền KHÔNG phải tín hiệu hoàn tiền (đa số là voucher sàn/xu). '
                    + 'Ghi theo cách này sẽ tạo hàng loạt phiếu trả khống.',
            })
            return
        }
        const limit = Math.min(Math.max(1, Number(req.query.limit || req.body?.limit) || 500), 2000)
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp = getStorePrisma(store.schema) as any
        const since = new Date(Date.now() - days * 86400_000)

        const channels = await sp.onlineChannel.findMany({
            where: { status: 'active', accessToken: { not: null }, platform: 'shopee' },
        })
        const { ShopeeService } = await import('../services/platforms/shopee')
        const out: any[] = []
        for (const ch of channels) {
            const row: any = { channel: ch.name }
            try {
                // Đơn đã giao/hoàn tất, CHƯA có phiếu trả nào — chỉ những đơn này
                // mới cần soi (đơn đã có phiếu trả thì đã xử lý rồi).
                const orders: any[] = await sp.$queryRawUnsafe(
                    `SELECT o.id, o."orderNumber", o."externalOrderId", o.total
                     FROM "OnlineOrder" o
                     WHERE o."channelId" = $1
                       AND o."createdAt" >= $2
                       AND UPPER(o.status) IN ('DELIVERED','COMPLETED')
                       AND NOT EXISTS (
                           SELECT 1 FROM "ReturnOrder" ro
                           WHERE ro."originalInvoice" = o."orderNumber"
                              OR o."orderNumber" LIKE '%-' || ro."originalInvoice")
                     ORDER BY o."createdAt" DESC LIMIT ${limit}`, ch.id, since)
                row.donKiemTra = orders.length
                if (!orders.length) { out.push(row); continue }

                const svc = new ShopeeService({
                    apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
                    accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
                    shopId: ch.shopId || undefined,
                })
                const sns = orders.map(o => String(o.externalOrderId || '').trim()).filter(Boolean)
                const totals = await svc.getOrderTotals(sns)
                row.sanTraVe = Object.keys(totals).length

                const lech: any[] = []
                for (const o of orders) {
                    const sn = String(o.externalOrderId || '')
                    const t = totals[sn]
                    if (!t) continue
                    const daLuu = Number(o.total) || 0
                    const hienTai = t.total
                    // Chênh > 1.000đ mới tính (né lệch làm tròn/phí lặt vặt)
                    if (hienTai > 0 && daLuu - hienTai > 1000) {
                        lech.push({
                            orderNumber: o.orderNumber, sn,
                            daLuu, sanHienTai: hienTai, hoan: daLuu - hienTai,
                            trangThaiSan: t.status,
                            ngayCapNhat: t.updateTime?.toISOString().slice(0, 10),
                        })
                    }
                }
                row.soDonHoanTien = lech.length
                row.tongTienHoan = lech.reduce((s, x) => s + x.hoan, 0)
                row.mau = lech.slice(0, 10)

                if (apply && lech.length) {
                    let taoMoi = 0
                    for (const x of lech) {
                        const code = `RTN-SH-DIFF-${x.sn}`
                        const da = await sp.returnOrder.findFirst({ where: { code } })
                        if (da) continue
                        await sp.returnOrder.create({
                            data: {
                                code,
                                channelId: ch.id,
                                originalInvoice: x.orderNumber,
                                customerName: 'Khách Shopee',
                                reason: 'Khách trả hàng/hoàn tiền (phát hiện qua chênh lệch tổng tiền đơn)',
                                refundMethod: 'platform_refund',
                                refundAmount: x.hoan,
                                totalRefund: x.hoan,
                                status: 'refunded',
                                staffName: 'Đối soát tự động',
                                notes: `[Shopee] Tổng đã lưu ${x.daLuu.toLocaleString('vi-VN')}đ → sàn hiện ${x.sanHienTai.toLocaleString('vi-VN')}đ`
                                    + `\nPhát hiện qua get_order_detail (get_return_list không báo).`,
                                ...(x.ngayCapNhat ? { createdAt: new Date(x.ngayCapNhat) } : {}),
                                refundedAt: new Date(),
                                items: {
                                    create: [{
                                        productName: 'Hàng khách trả (chưa rõ chi tiết)',
                                        quantity: 1, unitPrice: x.hoan,
                                        returnReason: 'Hoàn tiền Shopee', condition: 'used',
                                    }],
                                },
                            },
                        })
                        taoMoi++
                    }
                    row.daTaoPhieu = taoMoi
                }
            } catch (e: any) { row.loi = e?.message }
            out.push(row)
        }
        res.json({ success: true, data: { chayThu: !apply, days, channels: out } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message })
    }
})

// ─── GET /admin/mailbox-debug?storeCode=&n= ──────────────────────────────────
// CHẨN ĐOÁN: dump nội dung THẬT của thư ngân hàng sau khi chuẩn hoá, kèm kết
// quả từng bước kiểm tra — để biết bộ bóc trượt ở đâu thay vì đoán.
router.get('/mailbox-debug', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp = getStorePrisma(store.schema) as any
        const n = Math.min(30, Math.max(1, Number(req.query.n) || 3))

        // Nhiều hộp thư (06/12/2026): ?account=<id hoặc email> — thiếu ⇒ hộp ĐẦU
        const { loadMailboxAccounts, withImap, HAN_IM_LANG_DAI } = await import('../lib/hopThuImap')
        const dsHop = await loadMailboxAccounts(sp)
        if (!dsHop.length) { res.json({ success: false, error: 'chua gan hop thu' }); return }
        const chonHop = String(req.query.account || '').trim().toLowerCase()
        const cfg = chonHop ? dsHop.find(h => h.id === chonHop || h.user.toLowerCase() === chonHop) : dsHop[0]
        if (!cfg) { res.json({ success: false, error: 'khong thay hop thu', hopThu: dsHop.map(h => ({ id: h.id, email: h.user })) }); return }

        const { simpleParser } = require('mailparser') as typeof import('mailparser')
        const { htmlToText, parseBankEmail, toFieldMap } = await import('../services/bankEmailParser')
        const { parseEInvoiceEmail } = await import('../services/einvoiceEmailParser')
        // Dump dài để nếu vẫn trượt thì có đủ dữ liệu, khỏi deploy thêm vòng nữa
        const dumpLen = Math.min(6000, Math.max(300, Number(req.query.chars) || 700))
        // ?mode=invoice → soi thư HOÁ ĐƠN (cùng tiêu chí tìm với scan-invoices)
        // thay vì thư ngân hàng, kèm số phiếu pending đang nằm trong DB
        const invoiceMode = String(req.query.mode || '') === 'invoice'
        const ownTaxCode = invoiceMode
            ? await sp.eInvoiceConfig.findFirst({ select: { taxCode: true } })
                .then((c: any) => c?.taxCode || '').catch(() => '')
            : ''
        const pendingInDb = invoiceMode
            ? await sp.expense.findMany({
                where: { status: 'pending' },
                select: { description: true, amount: true, date: true, sourceRef: true, createdAt: true },
                orderBy: { createdAt: 'desc' }, take: 25,
            })
            : undefined
        // MỌI phiếu sinh từ quét hoá đơn, bất kể trạng thái — để phân biệt
        // "không tạo được" với "tạo rồi nhưng bị huỷ/xoá/duyệt mất"
        const invoiceExpensesAll = invoiceMode
            ? await sp.expense.findMany({
                where: { OR: [{ category: 'Hoá đơn đầu vào' }, { sourceRef: { not: null } }] },
                select: { description: true, amount: true, status: true, sourceRef: true, branchId: true, createdAt: true, cancelledAt: true },
                orderBy: { createdAt: 'desc' }, take: 50,
            }).catch((e: any) => [{ loi: e?.message?.slice(0, 200) }])
            : undefined

        const out: any[] = []
        await withImap(cfg, async (client) => {
            const lock = await client.getMailboxLock('INBOX', { readOnly: true })
            try {
                const uids = invoiceMode
                    // ĐÚNG tiêu chí của scan-invoices — lệch tiêu chí là chẩn sai bệnh
                    ? await client.search({
                        since: new Date(Date.now() - 90 * 86400_000),
                        or: [{ subject: 'hóa đơn điện tử' }, { subject: 'hoá đơn điện tử' }, { subject: 'Hoa don dien tu' }],
                    }, { uid: true }) as number[]
                    : await client.search({ from: 'mbbank.com.vn' }, { uid: true }) as number[]
                for (const uid of (uids || []).slice(-n)) {
                    // fetchOne trả `false` khi không có thư — ép kiểu để TS thôi kêu
                    const msg = await client.fetchOne(String(uid), { source: true }, { uid: true }) as any
                    if (!msg || !msg.source) continue
                    const mail = await simpleParser(msg.source)
                    const rawText = mail.text || ''
                    const fromHtml = htmlToText(typeof mail.html === 'string' ? mail.html : '')
                    // Bộ bóc ưu tiên `text` khi dài đủ — dump CẢ HAI để so
                    const used = rawText.trim().length > (invoiceMode ? 60 : 40) ? rawText : fromHtml
                    out.push({
                        subject: mail.subject,
                        from: mail.from?.text,
                        coTextThuan: rawText.trim().length,
                        coHtml: (typeof mail.html === 'string' ? mail.html.length : 0),
                        // Đoạn đầu của bản ĐANG DÙNG — nhìn là biết nhãn/giá trị
                        // có nằm cùng dòng không
                        banDangDung: used.slice(0, dumpLen),
                        // Bản đồ nhãn→giá trị mà bộ bóc ngân hàng thực sự nhìn thấy
                        ...(invoiceMode ? {} : { banDoNhan: toFieldMap((mail.subject || '') + '\n' + used) }),
                        ketQuaBoc: invoiceMode
                            ? parseEInvoiceEmail({
                                subject: mail.subject || '', from: mail.from?.text || '',
                                text: mail.text || '', html: typeof mail.html === 'string' ? mail.html : null,
                                ownTaxCode,
                            })
                            : parseBankEmail({
                                subject: mail.subject || '', from: mail.from?.text || '',
                                text: mail.text || '', html: typeof mail.html === 'string' ? mail.html : null,
                                receivedAt: mail.date || undefined,
                            }),
                    })
                }
            } finally { lock.release() }
        }, { socketTimeout: HAN_IM_LANG_DAI })
        res.json({ success: true, data: out, pendingInDb, invoiceExpensesAll })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message || String(err) })
    }
})

// ─── GET /admin/returns-raw?from=&to=&find= ─────────────────────────────────
// CHỈ ĐỌC: gọi thẳng API trả hàng của sàn, trả về DANH SÁCH THÔ (không ghi DB)
// để đối chiếu "sàn có phiếu mà hệ thống không có". find= lọc theo mã đơn.
router.get('/returns-raw', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp = getStorePrisma(store.schema) as any
        const days = Math.min(Math.max(1, Number(req.query.days) || 45), 180)
        const since = req.query.from ? new Date(String(req.query.from) + 'T00:00:00+07:00')
            : new Date(Date.now() - days * 86400_000)
        const until = req.query.to ? new Date(String(req.query.to) + 'T23:59:59+07:00') : undefined
        const find = String(req.query.find || '').trim().toUpperCase()

        const channels = await sp.onlineChannel.findMany({
            where: { status: 'active', accessToken: { not: null }, platform: { in: ['shopee', 'tiktok'] } },
        })
        const { ShopeeService } = await import('../services/platforms/shopee')
        const { TikTokService } = await import('../services/platforms/tiktok')
        const out: any[] = []
        for (const ch of channels) {
            const creds = {
                apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
                accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
                shopId: ch.shopId || undefined,
            }
            const svc: any = ch.platform === 'tiktok' ? new TikTokService(creds) : new ShopeeService(creds)
            const row: any = { channel: ch.name, platform: ch.platform }
            try {
                const list: any[] = await svc.fetchReturns({ since, until })
                row.tongSanTraVe = list.length
                // Đối chiếu với DB: phiếu nào sàn có mà mình chưa lưu
                const codes = list.map((r: any) => `${ch.platform === 'tiktok' ? 'RTN-TT-' : 'RTN-SH-'}${r.returnSn}`)
                const co = codes.length ? await sp.$queryRawUnsafe(
                    `SELECT code FROM "ReturnOrder" WHERE code = ANY($1::text[])`, codes) : []
                const coSet = new Set((co as any[]).map((x: any) => x.code))
                row.daCoTrongDB = coSet.size
                row.thieuTrongDB = codes.length - coSet.size
                row.mauThieu = list.filter((r: any, i: number) => !coSet.has(codes[i]))
                    .slice(0, 5).map((r: any) => ({ returnSn: r.returnSn, orderSn: r.orderSn, status: r.status, createTime: r.createTime }))
                if (find) {
                    row.timThay = list.filter((r: any) =>
                        String(r.orderSn || '').toUpperCase().includes(find) ||
                        String(r.returnSn || '').toUpperCase().includes(find))
                }
                // ?dump=1 — in TOÀN BỘ mã đơn sàn trả về (soi xem sàn có báo đơn nào)
                if (String(req.query.dump || '') === '1') {
                    row.tatCa = list.map((r: any) => `${r.orderSn}|${r.returnSn}|${r.status}|${r.createTime instanceof Date ? r.createTime.toISOString().slice(0, 10) : ''}`)
                }
                // ?raw=1 — gọi thẳng get_return_list KHÔNG qua map, xem Shopee trả gì
                if (String(req.query.raw || '') === '1' && ch.platform === 'shopee') {
                    // Dò theo NGÀY TẠO và cả NGÀY CẬP NHẬT — phiếu tạo lâu rồi mà
                    // mới đổi trạng thái sẽ lọt lưới nếu chỉ lọc theo ngày tạo.
                    const field = (String(req.query.timeField || 'create_time') as any)
                    row.thoShopee = await (svc as any).debugReturnList(since, until, field)
                        .catch((e: any) => `LOI ${e?.message}`)
                }
                // ?byStatus=1 — quét từng trạng thái trong khung 14 ngày gần nhất
                if (String(req.query.byStatus || '') === '1' && ch.platform === 'shopee') {
                    row.theoTrangThai = await (svc as any).debugReturnByStatus(since, until)
                        .catch((e: any) => `LOI ${e?.message}`)
                }
                // ?orderRaw=<mã đơn> — dump thô chi tiết đơn + escrow của 1 đơn
                if (req.query.orderRaw && ch.platform === 'shopee') {
                    row.donTho = await (svc as any).debugOrderRaw(String(req.query.orderRaw))
                        .catch((e: any) => `LOI ${e?.message}`)
                }
                // ?returnSn=<mã phiếu> — hỏi thẳng get_return_detail 1 phiếu. Dùng khi
                // Seller Center CÓ phiếu mà get_return_list KHÔNG trả (nghi Shopee đổi
                // hệ case giữa 07/2026): detail ra dữ liệu = list lọc sót; detail báo
                // not-found = case nằm ngoài tầm API v2 cũ.
                if (req.query.returnSn && ch.platform === 'shopee') {
                    row.phieuTho = await (svc as any).getReturnDetail(String(req.query.returnSn))
                        .catch((e: any) => `LOI ${e?.message}`)
                }
                // ?noFilter=1 — gọi get_return_list KHÔNG kèm lọc thời gian. Đo 04/08:
                // lọc create_time/update_time đều mù với case sau ~12/07 dù
                // get_return_detail vẫn thấy case → nghi filter hỏng phía Shopee;
                // nếu bản không-lọc ra case mới thì fix = bỏ lọc server, cắt client.
                if (String(req.query.noFilter || '') === '1' && ch.platform === 'shopee') {
                    try {
                        const url = (svc as any).apiUrl('/api/v2/returns/get_return_list') + `&page_no=1&page_size=50`
                        const data = await (svc as any).httpGet(url)
                        const list = (data.response?.return || []) as any[]
                        row.khongLoc = {
                            soPhieu: list.length, more: data.response?.more,
                            loi: data.error || undefined, message: data.message || undefined,
                            maDon: list.map((r: any) =>
                                `${r.order_sn}|${r.return_sn}|${r.status}|${r.create_time ? new Date(r.create_time * 1000).toISOString().slice(0, 10) : ''}`),
                        }
                    } catch (e: any) { row.khongLoc = `LOI ${e?.message}` }
                }
                // MÂU THUẪN ĐƠN↔PHIẾU: đơn (sync vẫn chạy) nhảy TO_RETURN sau mốc nghi
                // câm mà list phiếu không có case tương ứng → chứng minh sàn còn case
                // mà API returns không nhả, không cần chờ đối chiếu tay Seller Center.
                if (String(req.query.viTri || '') === '1' && ch.platform === 'shopee') {
                    const cutoff = new Date(String(req.query.cutoff || '2026-07-13') + 'T00:00:00+07:00')
                    const donTra = await sp.onlineOrder.findMany({
                        where: {
                            channelId: ch.id,
                            status: { in: ['TO_RETURN', 'returned', 'IN_CANCEL', 'cancelling'] },
                            updatedAt: { gte: cutoff },
                        },
                        select: { orderNumber: true, externalOrderId: true, status: true, updatedAt: true },
                        orderBy: { updatedAt: 'desc' },
                        take: 30,
                    }).catch(() => [])
                    const sanCo = new Set((row.tatCa || []).map((x: string) => x.split('|')[0]))
                    row.donTraThieuPhieu = donTra
                        .filter((o: any) => !sanCo.has((o.externalOrderId || '').replace(/^SPE-/i, '')))
                        .map((o: any) => `${o.orderNumber}|${o.status}|${new Date(o.updatedAt).toISOString().slice(0, 10)}`)
                }
            } catch (e: any) { row.loi = e?.message }
            out.push(row)
        }
        res.json({ success: true, data: { since: since.toISOString(), until: until?.toISOString() || 'nay', channels: out } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message })
    }
})

// ─── GET /admin/notif-probe ──────────────────────────────────────────────────
// Chẩn đoán thông báo: ?storeCode=… → 5 bản ghi Notification mới nhất;
// &emit=1 tạo một bản ghi loại 'einvoice' để nghiệm thu ĐÚNG đường thật của web
// (poll GET /notifications → toast). SSE đã gỡ 02/09/2026 nên không còn số client.
/**
 * BỘ ĐO THÔNG BÁO — GET /admin/do-thong-bao?storeCode=X&ngay=7 (CHỈ ĐỌC, 06/10/2026).
 * Chủ shop: "phần thông báo của android đang bị lộn xộn". Đếm bản ghi Notification theo
 * loại, theo MẪU tiêu đề (chữ số thay bằng #) và theo ngày giờ VN — thấy ngay loại nào
 * đang dội (vd "🧾 Đã xuất hoá đơn số #": một tin/hoá đơn, kèm push).
 */
router.get('/do-thong-bao', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const soNgay = Math.min(60, Math.max(1, parseInt(String(req.query.ngay || '7'), 10) || 7))
        const tu = new Date(Date.now() - soNgay * 86_400_000)
        const rows: any[] = await sp.notification.findMany({
            where: { createdAt: { gte: tu } }, select: { type: true, title: true, createdAt: true, read: true }, take: 20_000,
        })
        const dem = (key: (r: any) => string) => {
            const m: Record<string, number> = {}
            for (const r of rows) { const k = key(r); m[k] = (m[k] || 0) + 1 }
            return Object.entries(m).sort((a, b) => b[1] - a[1])
        }
        const ngayVN = (d: Date) => new Date(d.getTime() + 7 * 3_600_000).toISOString().slice(0, 10)
        const { phanNhomThongBao } = await import('./notifications')
        res.json({
            success: true,
            data: {
                cuaHang: store.name, soNgay, tong: rows.length, chuaDoc: rows.filter(r => !r.read).length,
                theoLoai: dem(r => r.type || '(rỗng)'),
                theoNhom: dem(r => phanNhomThongBao(r.type || 'info', r.title || '').nhom),
                theoMauTieuDe: dem(r => String(r.title || '').replace(/\d[\d.,]*/g, '#').slice(0, 60)).slice(0, 25),
                theoNgay: dem(r => ngayVN(new Date(r.createdAt))).sort((a, b) => b[0].localeCompare(a[0])),
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

router.get('/notif-probe', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp = getStorePrisma(store.schema) as any
        const { sendPushToStore, ensureDeviceTokenTable } = await import('./notifications')
        const rows = await sp.notification.findMany({ orderBy: { createdAt: 'desc' }, take: 5 }).catch((e: any) => `LOI: ${e?.message}`)
        const out: any = { schema: store.schema, notifRows: rows }
        // Thiết bị đã đăng ký nhận push FCM
        await ensureDeviceTokenTable(sp)
        out.devices = await sp.$queryRawUnsafe(
            `SELECT LEFT(token, 16) AS token_dau, platform, "updatedAt" FROM "DeviceToken" ORDER BY "updatedAt" DESC LIMIT 10`
        ).catch((e: any) => `LOI: ${e?.message}`)
        // &push=1 → bắn push thật tới các thiết bị đã đăng ký
        if (String(req.query.push || '') === '1') {
            out.pushSent = await sendPushToStore(sp, '🔔 TEST push Kengi',
                `Bắn thử lúc ${new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}`)
        }
        if (String(req.query.emit || '') === '1') {
            out.emitted = await sp.notification.create({
                data: {
                    type: 'einvoice',
                    title: '🧾 TEST đẩy thông báo',
                    message: `Bắn thử lúc ${new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}`,
                },
            }).then(() => 'da tao ban ghi — web se toast trong <=15 giay')
                .catch((e: any) => `LOI: ${e?.message}`)
        }
        // &seed=1 → tạo 3 bản ghi Notification mẫu — worker poll của app Android
        // (chạy mỗi lần mở app) sẽ vẽ chúng qua ĐÚNG code path thông báo mới,
        // dùng để nghiệm thu khay thông báo khi FCM trên máy ảo không deliver.
        if (String(req.query.seed || '') === '1') {
            const gio = new Date().toLocaleTimeString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })
            const mk = (title: string, message: string) =>
                sp.notification.create({ data: { title, message, type: 'system' } })
                    .then(() => 'ok').catch((e: any) => `LOI: ${e?.message}`)
            out.seeded = [
                await mk('🧾 Xuất hoá đơn thành công', `Hoá đơn số 00123 đã phát hành lúc ${gio}`),
                await mk('📦 Đơn sàn mới', 'Shopee: 2 đơn mới đang chờ xử lý'),
                await mk('⚠️ Tồn kho cảnh báo', 'Bộ sạc nhanh 65W GaN sắp hết hàng (còn 3 cái)'),
            ]
        }
        res.json({ success: true, data: out })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message })
    }
})

// ─── POST /admin/dedupe-device-tokens ────────────────────────────────────────
// Dọn token FCM rơi rớt chéo cửa hàng: một máy đăng nhập lần lượt nhiều store
// để lại token ở mọi schema từng vào → nhận push của cả cửa hàng không còn dùng.
// Luật: MỘT token chỉ ở lại store có "updatedAt" MỚI NHẤT (store đăng nhập gần
// nhất), xoá khỏi các store còn lại. Không mất mát thật: app mở lên là tự đăng
// ký lại vào đúng store đang đăng nhập.
// ?dryRun=1 → chỉ liệt kê, không xoá.
router.post('/dedupe-device-tokens', async (req: Request, res: Response) => {
    try {
        const dryRun = String(req.query.dryRun || '') === '1'
        const { ensureDeviceTokenTable } = await import('./notifications')
        const stores = await prisma.store.findMany({ select: { code: true, schema: true } })

        // Gom (token → danh sách store kèm updatedAt). Tuần tự từng schema: pool
        // Prisma mỗi store rất nhỏ, quét song song là cạn kết nối.
        const map = new Map<string, { code: string; schema: string; updatedAt: Date }[]>()
        for (const s of stores) {
            if (!s.schema) continue
            try {
                const sp = getStorePrisma(s.schema) as any
                await ensureDeviceTokenTable(sp)
                const rows: any[] = await sp.$queryRawUnsafe(`SELECT token, "updatedAt" FROM "DeviceToken"`)
                for (const r of rows) {
                    const list = map.get(r.token) || []
                    list.push({ code: s.code, schema: s.schema, updatedAt: new Date(r.updatedAt) })
                    map.set(r.token, list)
                }
            } catch { /* store chưa có bảng — bỏ qua */ }
        }

        const ketQua: any[] = []
        let daXoa = 0
        for (const [token, list] of map.entries()) {
            if (list.length <= 1) continue
            const giu = list.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a))
            const xoa = list.filter(x => x.schema !== giu.schema)
            ketQua.push({ token: token.slice(0, 16), giuLai: giu.code, goKhoi: xoa.map(x => x.code) })
            if (!dryRun) {
                for (const x of xoa) {
                    try {
                        const sp = getStorePrisma(x.schema) as any
                        await sp.$executeRawUnsafe(`DELETE FROM "DeviceToken" WHERE token = $1`, token)
                        daXoa++
                    } catch { /* bỏ qua lỗi lẻ */ }
                }
            }
        }
        res.json({ success: true, data: { dryRun, tokenTrungLap: ketQua.length, daXoa, chiTiet: ketQua } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message })
    }
})

// ─── GET /admin/vnpt-probe ───────────────────────────────────────────────────
// CHỈ ĐỌC: đăng nhập VNPT bằng tài khoản tích hợp rồi dò các đường liệt kê DẢI
// KÝ HIỆU bên hệ biên lai — trả nguyên văn để biết tài khoản có dải nào/tên gì.
router.get('/vnpt-probe', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || 'KENGISTORE').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp = getStorePrisma(store.schema) as any
        const cfg = await sp.eInvoiceConfig.findFirst({ where: { isActive: true } })
        if (!cfg) { res.status(404).json({ success: false, error: 'chưa có cấu hình' }); return }
        // Bộ SAAS mới: đăng nhập qua provider (tự dò gốc api-hst/gateway-hst)
        // rồi tra dải ký hiệu MTT + danh sách hoá đơn gần đây bên pos-api.
        let exx: any = {}; try { exx = JSON.parse(cfg.extra || '{}') } catch { }
        const { VnptProvider } = await import('../services/einvoice/vnpt')
        const pcfg = {
            apiUrl: String(cfg.apiUrl || ''),   // `baseUrl` không phải cột của EInvoiceConfig
            // ?u= thử biến thể username (vd bỏ hậu tố _admin) với password đã lưu.
            // Cột thật của row là apiUsername/apiPassword (+ legacy apiKey/apiSecret);
            // KHÔNG có cột username/password trần — map sai là gửi chuỗi rỗng đi.
            apiKey: String(req.query.u || '') || cfg.apiUsername || cfg.apiKey || exx.username || '',
            apiSecret: cfg.apiPassword || cfg.apiSecret || exx.password || '',
            taxCode: cfg.taxCode || '',
            templateId: cfg.templateId || '',
            serialNo: cfg.serialNo || '',
            extra: cfg.extra || '',
        }
        const provider = new VnptProvider()
        let session: any
        try {
            session = await provider.login(pcfg)
        } catch (e: any) {
            res.json({ success: true, data: { loginLoi: e?.message } }); return
        }
        const out: any = { root: session.root, clientIdCo: !!session.clientId }
        const hdrs = { 'Content-Type': 'application/json', Authorization: session.token, 'Client-Id': session.clientId }
        // ?mode=tc: dò giá trị type_cert hợp lệ cho "không ký số" — gửi HDons RỖNG
        // nên không thể phát hành thật; chỉ xem thông báo lỗi đổi thế nào.
        // ?mode=dl&fkey=…: xem THÔ download-by-fkeys trả gì với từng typeDownload
        // (để biết shape thật mà nhận diện file, không đoán mò).
        if (String(req.query.mode || '') === 'dl') {
            const fkey = String(req.query.fkey || '')
            for (const t of [1, 2, 3]) {
                try {
                    const r = await fetch(`${session.root}/pos-api/api/v1/saas/portal/download-by-fkeys`, {
                        method: 'POST', headers: hdrs, body: JSON.stringify({ typeDownload: t, lstFkey: [fkey] }),
                    })
                    out[`dl${t}`] = { status: r.status, body: (await r.text()).slice(0, 350) }
                } catch (e: any) { out[`dl${t}`] = { loi: e?.message } }
            }
            try {
                const r = await fetch(`${session.root}/pos-api/api/v1/saas/portal/get-pos-by-fkey`, {
                    method: 'POST', headers: hdrs, body: JSON.stringify({ fkey }),
                })
                out.detail = { status: r.status, body: (await r.text()).slice(0, 500) }
            } catch (e: any) { out.detail = { loi: e?.message } }
            res.json({ success: true, data: out }); return
        }
        if (String(req.query.mode || '') === 'tc') {
            const cands: (string | null)[] = [null, '', 'NONE', 'NOSIGN', 'KHONGKYSO', 'KCS', 'TOKEN', 'HSM', 'ESEAL', 'SMARTCA']
            for (const tc of cands) {
                const body: any = { KHMSHDon: 2, KHHDon: 'C26MNH', HDons: [] }
                if (tc !== null) { body.type_cert = tc; body.serial_number = '' }
                try {
                    const r = await fetch(`${session.root}/pos-api/api/v1/saas/posinvoice/create-and-publish`, {
                        method: 'POST', headers: hdrs, body: JSON.stringify(body),
                    })
                    out[`tc:${tc === null ? '(bo trong)' : tc || '(rong)'}`] = (await r.text()).slice(0, 160)
                } catch (e: any) { out[`tc:${tc}`] = e?.message }
            }
            res.json({ success: true, data: out }); return
        }
        const probes: [string, string, any][] = [
            // Chứng thư số của đơn vị — lấy serial cho type_cert HSM/ESEAL
            ['caConfig', `${session.root}/admin-api/api/v1/saas/ca-config/findAll?page=0&size=10`, {}],
            ['sysConfig', `${session.root}/admin-api/admin-api/api/v1/saas/orgs/get-system-config`, null],
            ['sysConfig2', `${session.root}/admin-api/api/v1/saas/orgs/get-system-config`, null],
            ['symbolGets', `${session.root}/pos-api/api/v1/saas/symbol/gets?page=0&size=20`, {}],
            ['listByDate', `${session.root}/pos-api/api/v1/saas/portal/get-list-by-date?page=0&size=3`, {
                startDate: new Date(Date.now() - 30 * 86400_000).toISOString(),
                endDate: new Date().toISOString(),
            }],
            ['orgInfo', `${session.root}/admin-api/api/v1/saas/orgs/info`, null],
        ]
        for (const [name, url, body] of probes) {
            try {
                const r = await fetch(url, {
                    method: body === null ? 'GET' : 'POST',
                    headers: hdrs,
                    body: body === null ? undefined : JSON.stringify(body),
                })
                // Dải ký hiệu: một dòng đã dài hơn 800 ký tự, cắt ngắn thì mất đúng ô ký hiệu nằm cuối dòng
                out[name] = { status: r.status, body: (await r.text()).slice(0, name === 'symbolGets' ? 12_000 : 800) }
            } catch (e: any) { out[name] = { loi: e?.message } }
        }
        res.json({ success: true, data: out })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message })
    }
})

// ─── GET /admin/debt-trace?storeCode=&phieu= ────────────────────────────────
/**
 * CHỈ ĐỌC: tái hiện đúng con số "Nợ cũ" mà nút In hoá đơn sẽ in ra cho một
 * phiếu — cùng hàm dựng lịch sử (`buildDebtHistory`) và cùng phép tìm dòng
 * như FE (`printReceipt.ts` → noCuTruocHoaDon). Có nó vì khi người dùng báo
 * "nợ cũ in sai" thì phải nhìn được từng dòng sổ quanh phiếu đó, thay vì
 * đoán mò trong thuật toán.
 */
/**
 * GET /admin/kiotviet-no-ncc?storeCode=HUTI[&apply=1]
 *
 * ĐỐI CHIẾU CÔNG NỢ PHẢI TRẢ NCC (Supplier.payable) VỚI KIOTVIET — chỉ đọc; apply=1 sửa.
 * Cùng bệnh với công nợ khách (xem /kiotviet-no-khach, 18/08/2026: 39 khách / 857,7tr
 * giấu): payable cũng đồng bộ với luật `!existing.payable || overwritePrices`. Khác một
 * điểm: NCC ít (vài chục) và KV có danh sách phân trang mang sẵn `debt`, nên đọc MỘT
 * lượt danh sách rồi so — không cần gọi từng id.
 *
 * Tiện thể trả lời câu còn treo: danh sách KV có mang `debt` không? Nếu KHÔNG, đó là lý
 * do đồng bộ khách (đọc `kv.debt` từ danh sách) không tự sửa được 39 khách kia.
 */
router.get('/kiotviet-no-ncc', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || '').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return }
        const sp = getStorePrisma(store.schema) as any
        const cfg = await sp.kiotVietConfig.findUnique({ where: { id: 'default' } }).catch(() => null)
        if (!cfg) { res.json({ success: true, ketLuan: 'Cửa hàng chưa cấu hình KiotViet' }); return }
        const { doiChieuNoNcc } = await import('../services/kiotvietRunner')
        const kq = await doiChieuNoNcc(sp, cfg, String(req.query.apply || '') === '1')
        res.json({ success: true, cuaHang: store.name, ...kq, danhSachLech: kq.danhSachLech.slice(0, 100),
            ghiChu: 'chenh > 0: KiotViet nói NỢ NCC nhiều hơn Kengi (Kengi giấu nợ phải trả); chenh < 0: Kengi giữ nợ đã trả. Sửa: &apply=1. Cùng hàm với cron đối chiếu 24h.' })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message })
    }
})

/**
 * GET /admin/kiotviet-no-khach?storeCode=HUTI&customerId=<localId>
 *   (hoặc &code=HN73 — mã khách Kengi)
 *
 * HỎI THẲNG KIOTVIET "khách này giờ nợ bao nhiêu" rồi đặt cạnh sổ Kengi. CHỈ ĐỌC,
 * không ghi gì. Sinh ra từ câu chủ shop hỏi 18/08/2026: "sao Phúc Hải (HN73)
 * công nợ 0 mà lịch sử 647 phiếu toàn Bán hàng?" — sổ Kengi neo vào số KiotViet
 * trả về ở lần chứng từ gần nhất (lamTuoiNoKhach), mà lần hỏi đó lỗi thì "giữ
 * số cũ" âm thầm. Đây là cách phân biệt "KiotViet cũng nói 0" với "Kengi cầm số
 * cũ" mà không phải mở KiotViet bằng tay.
 */
/**
 * KÉO BÙ PHIẾU THU KHÁCH TỪ KIOTVIET (23/10/2026)
 * `POST /admin/kiotviet-phieu-thu?storeCode=HUTI&tu=2026-08-01&den=2026-08-31[&ghi=1][&chiNgay=1]`
 *
 * Trước 23/10 phiếu thu khách trả nợ chỉ về khi có người bấm đồng bộ tay có sổ quỹ, nên các quãng giữa
 * hai lần bấm thiếu phiếu, và phiếu đã gắn hoá đơn thì thiếu NGÀY THẬT (lib/phieuThuKiotViet.ts). Lệnh
 * này chạy đúng đường mới (keoPhieuThuKhach) trên một khoảng ngày.
 *  - Chỉ đụng PHIẾU THU KHÁCH (partnerType C, tiền vào). Phiếu chi và thu khác của sổ quỹ không vào
 *    đây — đường đó là lượt đêm / nhịp 2 giờ.
 *  - Mặc định CHẠY THỬ: chỉ đếm, không ghi gì (kể cả ngày). `ghi=1` mới ghi.
 *  - `chiNgay=1`: chỉ ghi ngày thật cho các mã — không tạo dòng trả nợ, không hỏi lại hoá đơn.
 *  - Mỗi lần tối đa 93 ngày; hỏi lại hoá đơn dừng sau ~45 giây (phần còn lại thành dòng trả nợ riêng
 *    đúng ngày — vẫn đúng lịch sử, hoá đơn gắn sau khi được hỏi lại).
 */
router.post('/kiotviet-phieu-thu', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || '').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return }
        const ngay = (s: string, cuoiNgay: boolean) => /^\d{4}-\d{2}-\d{2}$/.test(s)
            ? new Date(`${s}T${cuoiNgay ? '23:59:59.999' : '00:00:00.000'}+07:00`) : null
        const tu = ngay(String(req.query.tu || ''), false)
        const den = ngay(String(req.query.den || ''), true)
        if (!tu || !den || den <= tu) { res.status(400).json({ success: false, error: 'Cần tu và den dạng YYYY-MM-DD (giờ VN), den sau tu' }); return }
        if (den.getTime() - tu.getTime() > 93 * 86400_000) { res.status(400).json({ success: false, error: 'Mỗi lần tối đa 93 ngày' }); return }
        const ghi = String(req.query.ghi || '') === '1'
        const chiNgay = String(req.query.chiNgay || '') === '1'

        const sp = getStorePrisma(store.schema) as any
        const cfg = await sp.kiotVietConfig.findUnique({ where: { id: 'default' } })
        if (!cfg?.clientId || !cfg?.clientSecret || !cfg?.retailer) { res.status(400).json({ success: false, error: 'Cửa hàng chưa cấu hình KiotViet' }); return }
        const { buildOptions, credsOf } = await import('../services/kiotvietRunner')
        const { KV, kvDate } = await import('../services/kiotviet')
        const { keoPhieuThuKhach, newCounters, xepHangPhieuThu } = await import('../services/kiotvietSync')
        const { dongNgayTuKV, ghiNgayPhieuThu } = await import('../lib/phieuThuKiotViet')

        const batDau = new Date()
        const opts = await buildOptions(sp, cfg, ghi)
        opts.creds = credsOf(cfg)
        opts.daTuoiNo = new Set<string>()
        const { items, truncated } = await KV.cashflow(opts.creds, { startDate: kvDate(tu), endDate: kvDate(den) }, { pageSize: 100, maxPages: 60 })
        // Phiếu thu khách: đo 06/08 + 23/10/2026 — mã TT/TTHD, partnerType C, amount DƯƠNG, status 0 (1 = huỷ)
        const phieuKhach = (items || []).filter((kv: any) => String(kv?.partnerType || '').toUpperCase() === 'C'
            && Number(kv?.amount) > 0 && Number(kv?.status) !== 1)
        const cheDo = ghi ? 'GHI' : 'CHẠY THỬ — chưa ghi gì (thêm ghi=1)'

        if (chiNgay) {
            const dong = phieuKhach.map((kv: any) => dongNgayTuKV(kv, 'so-quy')).filter(Boolean) as any[]
            const daGhi = ghi ? await ghiNgayPhieuThu(sp, dong) : 0
            res.json({ success: true, cheDo, cuaHang: store.name, chiNgay: true, truncated, soPhieuThuKhach: phieuKhach.length, coNgay: dong.length, daGhi })
            return
        }

        const c = newCounters()
        /* 12/11/2026: đưa CẢ phiếu thu khách ĐÃ HUỶ vào — keoPhieuThuKhach tự bỏ chúng ở phần "phiếu mới", nhưng dùng chúng
         * để gỡ phiếu thu đã huỷ bên KiotViet mà Kengi còn giữ trên hoá đơn (nhịp 2 giờ chỉ quét 2 ngày gần nhất). */
        const phieuKhachCaHuy = (items || []).filter((kv: any) => String(kv?.partnerType || '').toUpperCase() === 'C' && Number(kv?.amount) > 0)
        const kq = await xepHangPhieuThu(sp, () => keoPhieuThuKhach(sp, opts, phieuKhachCaHuy, c, { hoaDonToiDa: 150, hanChot: Date.now() + 45_000 }))
        if (ghi) {
            await sp.kiotVietSyncLog.create({
                data: {
                    entity: 'phieu-thu-bu', mode: 'manual', dryRun: false,
                    status: c.failed ? 'partial' : 'success', fromDate: tu, toDate: den,
                    fetched: c.fetched, created: c.created, updated: kq.hoaDonCapNhat, skipped: c.skipped, failed: c.failed,
                    errors: c.errors.join('\n').slice(0, 2000) || null,
                    details: JSON.stringify({ ...kq, mau: c.samples }).slice(0, 4000),
                    startedAt: batDau, finishedAt: new Date(),
                },
            })
        }
        res.json({
            success: true, cheDo, cuaHang: store.name, khoang: { tu, den }, truncated,
            soBanGhiSoQuy: (items || []).length, ...kq,
            dongTraNoRieng: c.created, suaDongTraNoRieng: c.updated, boQua: c.skipped, loi: c.failed,
            nhatKy: c.errors.slice(0, 20), mau: c.samples,
            ghiChu: 'phieuLa = chưa có mặt ĐỦ ở Kengi (Σ mẩu trên hoá đơn + dòng trả nợ riêng < số KiotViet); hoaDonCapNhat = hoá đơn được gắn phiếu theo KiotViet; dongTraNoRieng = phiếu có phần không thấy trên hoá đơn nào, ghi phần đó thành dòng trả nợ đúng ngày; suaDongTraNoRieng = dòng trả nợ riêng được sửa/gỡ cho khớp phần chưa nằm trên hoá đơn; phanDu = từng phiếu đổi (truoc → sau).',
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: moTaLoi(err) })
    }
})

/** Đối chiếu nợ bấm tay phải để lại dấu: lib/noKhachKiotViet.ts hỏi nhật ký xem KiotViet đặt lại nợ khách lần cuối lúc nào. Tên khác lượt đêm
 * ('doi-chieu-no') vì cron lấy tên đó làm mốc «24 giờ qua chạy rồi», mà lượt đêm còn đối chiếu cả nợ nhà cung cấp. */
const ghiDoiChieuNoTay = (sp: any, batDau: Date, daSua: number) => sp.kiotVietSyncLog.create({
    data: { entity: 'doi-chieu-no-tay', mode: 'manual', dryRun: false, status: 'success', updated: daSua, startedAt: batDau, finishedAt: new Date() },
}).catch((e: any) => console.error('[admin] không ghi được nhật ký đối chiếu nợ tay:', moTaLoi(e)))

router.get('/kiotviet-no-khach', async (req: Request, res: Response) => {
    try {
        const batDau = new Date()
        const storeCode = String(req.query.storeCode || '').trim()
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true, name: true } })
        if (!store) { res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return }
        const sp = getStorePrisma(store.schema) as any
        let localId = String(req.query.customerId || '').trim()
        const code = String(req.query.code || '').trim()
        if (!localId && code) {
            const c = await sp.customer.findFirst({ where: { code }, select: { id: true } })
            localId = c?.id || ''
        }
        /* all=1 — QUÉT TOÀN BỘ khách có ánh xạ KiotViet, chỉ đọc, báo ai lệch. Đi
         * tuần tự có nghỉ 120ms để không đập KiotViet; trần 800 khách/lượt.
         * Đo 18/08: mẫu 12 khách chỉ lệch 1 (Phúc Hải) — nhưng mẫu ≠ toàn bộ. */
        /* all=1 — QUÉT TOÀN BỘ khách có ánh xạ KiotViet (chỉ đọc); all=1&apply=1 — quét
         * xong SỬA LUÔN. Cùng hàm với cron đối chiếu hằng ngày (doiChieuNoKhach). */
        if (String(req.query.all || '') === '1') {
            const cfgAll = await sp.kiotVietConfig.findUnique({ where: { id: 'default' } }).catch(() => null)
            if (!cfgAll) { res.json({ success: true, ketLuan: 'Cửa hàng chưa cấu hình KiotViet' }); return }
            const { doiChieuNoKhach } = await import('../services/kiotvietRunner')
            const ghi = String(req.query.apply || '') === '1'
            const kq = await doiChieuNoKhach(sp, cfgAll, ghi)
            if (ghi) await ghiDoiChieuNoTay(sp, batDau, kq.daSua)
            res.json({ success: true, cuaHang: store.name, ...kq, danhSachLech: kq.danhSachLech.slice(0, 100),
                caiDat: { enabled: cfgAll.enabled, syncCustomers: cfgAll.syncCustomers, overwritePrices: cfgAll.overwritePrices, lastWebhookAt: cfgAll.lastWebhookAt },   // overwritePrices bật = webhook từng ghi đè 0 lên nợ (18/08)
                ghiChu: 'chenh > 0: KiotViet nói nợ NHIỀU hơn Kengi (Kengi đang giấu nợ); chenh < 0: KiotViet nói ít hơn (khách trả dư / đã trả). Sửa hàng loạt: &apply=1.' })
            return
        }
        if (!localId) { res.status(400).json({ success: false, error: 'Cần customerId hoặc code' }); return }
        const kh = await sp.customer.findUnique({ where: { id: localId }, select: { id: true, code: true, name: true, debt: true, updatedAt: true } })
        if (!kh) { res.status(404).json({ success: false, error: 'Không tìm thấy khách' }); return }
        const map = await sp.kiotVietMap.findFirst({ where: { entity: 'customer', localId }, select: { kvId: true, kvCode: true, syncedAt: true } })
        if (!map) {
            res.json({ success: true, khach: kh, ketLuan: 'Khách này KHÔNG có ánh xạ KiotViet — sổ Kengi là nguồn duy nhất, không có gì để đối chiếu' })
            return
        }
        const cfg = await sp.kiotVietConfig.findUnique({ where: { id: 'default' } }).catch(() => null)
        if (!cfg) { res.json({ success: true, khach: kh, kvId: map.kvId, ketLuan: 'Cửa hàng chưa cấu hình KiotViet' }); return }
        const { credsOf } = await import('../services/kiotvietRunner')
        const { KV } = await import('../services/kiotviet')
        let kvDebt: number | null = null, kvName: string | null = null, loiKV: string | null = null
        try {
            const kv: any = await KV.customerById(credsOf(cfg), map.kvId)
            const d = kv?.debt ?? kv?.data?.debt
            kvDebt = Number.isFinite(Number(d)) ? Number(d) : null
            kvName = kv?.name ?? kv?.data?.name ?? null
        } catch (e: any) { loiKV = String(e?.message || e).slice(0, 200) }
        const kengiDebt = Number(kh.debt) || 0
        const khop = kvDebt !== null && Math.abs(kvDebt - kengiDebt) <= 1
        /* apply=1 — ÉP LÀM TƯƠI bằng đúng hàm hệ thống dùng khi có chứng từ
         * (lamTuoiNoKhach: hỏi KV rồi ghi, không cộng trừ). Chỉ ghi khi lệch. */
        let daLamTuoi: any = null
        if (String(req.query.apply || '') === '1' && !khop && kvDebt !== null && !loiKV) {
            const { lamTuoiNoKhach } = await import('../services/kiotvietSync')
            await lamTuoiNoKhach(sp, { creds: credsOf(cfg), apply: true } as any, map.kvId)
            await ghiDoiChieuNoTay(sp, batDau, 1)
            const sau = await sp.customer.findUnique({ where: { id: localId }, select: { debt: true } })
            daLamTuoi = { truoc: kengiDebt, sau: Number(sau?.debt) || 0, thanhCong: Math.abs((Number(sau?.debt) || 0) - kvDebt) <= 1 }
            console.log(`[admin] làm tươi nợ ${kh.code} từ KiotViet: ${kengiDebt} → ${daLamTuoi.sau} (KV ${kvDebt})`)
        }
        res.json({
            success: true,
            khach: { id: kh.id, code: kh.code, name: kh.name, kengiDebt, kengiUpdatedAt: kh.updatedAt },
            kiotviet: { kvId: map.kvId, kvCode: map.kvCode, kvName, kvDebt, loi: loiKV, mapSyncedAt: map.syncedAt },
            khop, daLamTuoi,
            ketLuan: loiKV ? 'Không hỏi được KiotViet lúc này — chưa kết luận được'
                : kvDebt === null ? 'KiotViet không trả trường debt — chưa kết luận được'
                    : khop ? 'KiotViet cũng nói đúng số này — sổ Kengi ĐÚNG'
                        : `LỆCH: KiotViet nói ${kvDebt.toLocaleString('vi-VN')} còn Kengi giữ ${kengiDebt.toLocaleString('vi-VN')} — lần làm tươi gần nhất có thể đã lỗi; chạy lại đồng bộ khách để cập nhật`,
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message })
    }
})

router.get('/debt-trace', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || '').trim()
        const phieu = String(req.query.phieu || '').trim()
        if (!storeCode || !phieu) return res.status(400).json({ success: false, error: 'Thiếu storeCode hoặc phieu' })
        const store = await prisma.store.findFirst({
            where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { schema: true },
        })
        if (!store) return res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' })
        const sp: any = getStorePrisma(store.schema)

        const t = await sp.transaction.findFirst({
            where: { receiptNumber: phieu },
            select: {
                id: true, receiptNumber: true, customerId: true, customerName: true,
                total: true, amountReceived: true, status: true, createdAt: true,
            },
        })
        if (!t) return res.status(404).json({ success: false, error: `Không thấy phiếu ${phieu}` })
        if (!t.customerId) {
            return res.json({ success: true, transaction: t, noCuSeIn: 0, ghiChu: 'Phiếu không gắn khách — FE in nợ cũ 0' })
        }

        const { buildDebtHistory } = await import('./customers')
        const { customer, history } = await buildDebtHistory(sp, t.customerId)

        // Đúng phép tìm của FE: dòng Bán hàng của CHÍNH phiếu, khớp id trước rồi tới code
        const row = history.find((r: any) => r?.type === 'sale' &&
            (r.id === t.id || (t.receiptNumber && r.code === t.receiptNumber)))
        const debtAmount = t.status === 'partial' ? Math.max(0, t.total - (t.amountReceived ?? 0)) : 0
        const noCu = row && typeof row.balance === 'number'
            ? row.balance - (Number(row.amount) || 0)
            : (customer ? (customer.debt ?? 0) - debtAmount : 0)

        const idx = row ? history.indexOf(row) : -1
        return res.json({
            success: true,
            transaction: t,
            customerDebt: customer?.debt ?? null,
            // Neo phải khớp: dòng mới nhất (history[0] vì đã đảo) = đúng số dư hiện tại
            neoKhop: history.length ? Math.abs((history[0].balance ?? 0) - (customer?.debt ?? 0)) <= 1 : null,
            /* TÓM TẮT SỔ — để trả lời "sao khách này nợ 0 mà lịch sử toàn Bán hàng?"
             * (câu chủ shop hỏi 18/08 về Phúc Hải HN73, 647 dòng). Số dư ở đây NEO
             * vào Customer.debt (KiotViet trả về mỗi lần có chứng từ, xem
             * lamTuoiNoKhach) rồi chạy ngược; nếu Σbán − Σthu ≠ debt thì sổ Kengi
             * THIẾU chứng từ (thường là phiếu thu gộp chưa đồng bộ) — số dư lịch sử
             * chạy âm là dấu hiệu, KHÔNG phải khách nợ thật. */
            tomTat: (() => {
                let soBan = 0, tongBan = 0, soThu = 0, tongThu = 0, soKhac = 0
                for (const h of history as any[]) {
                    const a = Number(h?.amount) || 0
                    if (h?.type === 'sale') { soBan++; tongBan += a }
                    else if (h?.type === 'payment') { soThu++; tongThu += a }
                    else soKhac++
                }
                const soDuSo = Number(customer?.debt) || 0
                return { soBan, tongBan: Math.round(tongBan), soThu, tongThu: Math.round(tongThu), soKhac,
                    chenhBanTru: Math.round(tongBan - tongThu), soDuSo,
                    soThieuTrongSo: Math.round((tongBan - tongThu) - soDuSo),
                    ghiChu: Math.abs((tongBan - tongThu) - soDuSo) > 1000
                        ? 'Σbán − Σthu KHÁC số dư sổ ⇒ sổ Kengi thiếu chứng từ (phiếu thu gộp chưa đồng bộ / nợ đầu kỳ). Số dư sổ là của KiotViet — đối chiếu bên KiotViet trước khi kết luận.'
                        : 'Σbán − Σthu khớp số dư sổ.' }
            })(),
            timThayDong: !!row,
            noCuSeIn: Math.round(noCu),
            dongBanHang: row || null,
            // 6 dòng sổ quanh phiếu (mới → cũ) để nhìn bằng mắt
            lanCan: idx >= 0 ? history.slice(Math.max(0, idx - 3), idx + 4) : history.slice(0, 8),
            tongSoDong: history.length,
        })
    } catch (err: any) {
        console.error('debt-trace error:', err)
        res.status(500).json({ success: false, error: err?.message })
    }
})

// ─── GET /admin/repair-trace?storeCode= ─────────────────────────────────────
/**
 * CHỈ ĐỌC: soi vì sao "đổi mới không vào kho hư hỏng" — liệt kê phiếu sửa
 * gần nhất (kèm mốc ghi kho), thẻ kho referenceType='repair', và các dòng
 * tồn của kho hư hỏng (kể cả ÂM — di sản chiều sai trước 10/08).
 */
/**
 * GET /admin/online-status-probe?storeCode=  — CHỈ ĐỌC.
 * Soi đơn online "kẹt" trạng thái: gom theo (sàn, trạng thái Kengi) × tuổi đơn,
 * kèm mẫu đơn cũ nhất mỗi nhóm để đối chiếu với sàn. Đơn chưa kết thúc mà
 * quá 7–14 ngày là dấu hiệu Kengi lệch sàn (webhook trượt / trạng thái lạ
 * không có trong bảng map). Dùng để đo trước khi sửa (19/08/2026).
 */
router.get('/online-status-probe', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || '').trim()
        if (!storeCode) return res.status(400).json({ success: false, error: 'Thiếu storeCode' })
        const store = await prisma.store.findFirst({
            where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { schema: true },
        })
        if (!store) return res.status(404).json({ success: false, error: 'Không thấy cửa hàng' })
        const sp: any = getStorePrisma(store.schema)
        const rows: any[] = await sp.$queryRawUnsafe(`
            SELECT o.platform, o.status,
                   COUNT(*)::int AS tong,
                   COUNT(*) FILTER (WHERE o."createdAt" < now() - interval '7 days')::int  AS qua7,
                   COUNT(*) FILTER (WHERE o."createdAt" < now() - interval '14 days')::int AS qua14,
                   COUNT(*) FILTER (WHERE o."createdAt" < now() - interval '30 days')::int AS qua30,
                   MIN(o."createdAt") AS cuNhat,
                   MAX(o."updatedAt") AS capNhatMoiNhat
            FROM "OnlineOrder" o
            GROUP BY o.platform, o.status
            ORDER BY o.platform, tong DESC`)
        // mẫu 3 đơn cũ nhất của mỗi nhóm CHƯA kết thúc
        const ketThuc = ['COMPLETED','CANCELLED','completed','cancelled','TO_RETURN','returned']
        const mau: any[] = await sp.$queryRawUnsafe(`
            SELECT platform, status, "externalStatus", "orderNumber", "createdAt", "updatedAt", "deliveredAt" FROM (
              SELECT o.platform, o.status, o."externalStatus", o."orderNumber", o."createdAt", o."updatedAt", o."deliveredAt",
                     ROW_NUMBER() OVER (PARTITION BY o.platform, o.status ORDER BY o."createdAt")::int AS rn
              FROM "OnlineOrder" o
              WHERE NOT (o.status = ANY($1)) AND o."createdAt" < now() - interval '7 days'
            ) t WHERE rn <= 3 ORDER BY platform, status, "createdAt"`, ketThuc)
        // externalStatus (mã gốc sàn) nào KHÔNG khớp status đã map — nghi map thiếu
        const lech: any[] = await sp.$queryRawUnsafe(`
            SELECT o.platform, o."externalStatus", o.status, COUNT(*)::int AS tong
            FROM "OnlineOrder" o
            WHERE o."externalStatus" IS NOT NULL AND o."externalStatus" <> o.status
            GROUP BY 1,2,3 ORDER BY tong DESC LIMIT 40`)
        res.json({ success: true, theoTrangThai: rows, mauDonCu: mau, maGocKhacMap: lech })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message || String(err) })
    }
})

/**
 * GET /admin/online-live-check?storeCode=&orderNumber=  — CHỈ ĐỌC, không ghi.
 * Hỏi SÀN trạng thái hiện tại của một đơn (getOrderDetail bằng token của kênh)
 * rồi đặt cạnh trạng thái Kengi đang lưu — để phân biệt "Kengi lệch sàn" với
 * "sàn thật sự còn để trạng thái đó" trước khi sửa (19/08/2026).
 */
router.get('/online-live-check', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || '').trim()
        const orderNumber = String(req.query.orderNumber || '').trim()
        if (!storeCode || !orderNumber) return res.status(400).json({ success: false, error: 'Thiếu storeCode/orderNumber' })
        const store = await prisma.store.findFirst({
            where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { schema: true },
        })
        if (!store) return res.status(404).json({ success: false, error: 'Không thấy cửa hàng' })
        const sp: any = getStorePrisma(store.schema)
        const o = await sp.onlineOrder.findFirst({ where: { orderNumber }, include: { channel: true } })
        if (!o) return res.status(404).json({ success: false, error: 'Không thấy đơn' })
        const { getPlatformService } = await import('../services/platforms')
        const ch = o.channel
        const svc: any = getPlatformService(ch.platform, {
            apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
            accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
            shopId: ch.shopId || undefined, shopCipher: (ch as any).shopCipher || undefined,
        } as any)
        if (!svc) return res.status(400).json({ success: false, error: 'Sàn không hỗ trợ' })
        const eid = String(o.externalOrderId || '').replace(/^(SPE-|TIK-|LAZ-)/i, '')
        const live = await svc.getOrderDetail(eid)
        res.json({
            success: true,
            kengi: { status: o.status, externalStatus: o.externalStatus, updatedAt: o.updatedAt, deliveredAt: o.deliveredAt, syncedAt: (o as any).syncedAt },
            san: live ? { status: live.status, externalStatus: live.externalStatus, deliveredAt: live.deliveredAt, shippedAt: live.shippedAt } : null,
            lech: live ? live.status !== o.status : null,
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message || String(err) })
    }
})

/**
 * GET /admin/lazada-sp-tho?storeCode=&channelId=&tatCa=1&options=1&n=3 — CHỈ ĐỌC, không ghi gì (cả token).
 *
 * Vì sao có (13/11/2026, chủ shop duyệt làm "kéo sản phẩm + đẩy tồn" cho Lazada): fetchProducts của Lazada chưa từng
 * chạy (TODO trống), nên chưa ai thấy GetProducts thật của gian trả gì. Tài liệu chỉ có MỘT ví dụ (`quantity`,
 * `Available`, `SellerSku`, `SkuId`, `special_price` …) — trường tồn ĐANG BÁN, bảng trạng thái mã / SKU, tên phân loại,
 * nhiều kho hay một kho đều phải NHÌN dữ liệu thật trước khi map, không đoán (giống /admin/lazada-raw cho đơn).
 *
 * Trả: kênh Lazada của cửa hàng (không lộ khoá), tổng mã, khoá có mặt ở mã / SKU / attributes (đếm), phân bố trạng thái,
 * số SKU mỗi mã, số kho mỗi SKU, mọi trường dạng tồn (tên + số dòng có + tổng + vài giá trị), và `n` mã mẫu đã cắt mô tả /
 * ảnh. Danh mục sản phẩm của chính gian hàng — không có dữ liệu khách. Token hết hạn ⇒ trả nguyên lỗi Lazada, KHÔNG làm mới.
 */
/** Mở kênh Lazada của một cửa hàng cho hai route admin Lazada bên dưới. Không lộ khoá ra ngoài (kenhAnToan); KHÔNG làm mới
 *  token (token hết hạn ⇒ Lazada trả lỗi, route trả nguyên văn). `loi` có ⇒ route trả luôn. */
async function moKenhLazada(storeCode: string, channelId: string): Promise<
    { loi: { http: number; body: any } } | { loi?: undefined; sp: any; ch: any; kenhAnToan: any[]; svc: any }
> {
    if (!storeCode) return { loi: { http: 400, body: { success: false, error: 'Thiếu storeCode' } } }
    const store = await prisma.store.findFirst({
        where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { schema: true },
    })
    if (!store) return { loi: { http: 404, body: { success: false, error: 'Không thấy cửa hàng' } } }
    const sp: any = getStorePrisma(store.schema)
    const kenhs: any[] = await sp.onlineChannel.findMany({ where: { platform: 'lazada' } })
    const kenhAnToan = kenhs.map(k => ({
        id: k.id, ten: k.name, trangThai: k.status, coToken: !!k.accessToken, tokenHetHan: k.tokenExpiresAt ?? null,
    }))
    const coToken = kenhs.filter(k => k.accessToken)
    const ch = channelId ? kenhs.find(k => k.id === channelId) : (coToken.length === 1 ? coToken[0] : null)
    if (!ch) {
        return {
            loi: {
                http: 400, body: {
                    success: false, kenh: kenhAnToan,
                    error: kenhs.length === 0 ? 'Cửa hàng không có kênh Lazada'
                        : channelId ? 'Không thấy kênh này' : 'Có nhiều / không có kênh Lazada đã nối — truyền channelId',
                },
            },
        }
    }
    if (!ch.accessToken) return { loi: { http: 400, body: { success: false, kenh: kenhAnToan, error: 'Kênh chưa có access token' } } }
    const { getPlatformService } = await import('../services/platforms')
    const svc: any = getPlatformService('lazada', {
        apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
        accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
        shopId: ch.shopId || undefined,
    } as any)
    return { sp, ch, kenhAnToan, svc }
}

router.get('/lazada-sp-tho', async (req: Request, res: Response) => {
    try {
        const mo = await moKenhLazada(String(req.query.storeCode || '').trim(), String(req.query.channelId || '').trim())
        if (mo.loi) return res.status(mo.loi.http).json(mo.loi.body)
        const { ch, kenhAnToan, svc } = mo
        const tatCa = String(req.query.tatCa || '') === '1'
        const doc = await svc.docSanPhamTho({ options1: String(req.query.options || '') === '1', toiDaTrang: tatCa ? undefined : 1 })
        const items: any[] = doc.items || []

        const dem = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) || 0) + 1)
        const raObj = (m: Map<string, number>) => Object.fromEntries([...m.entries()].sort((a, b) => b[1] - a[1]))
        const khoaItem = new Map<string, number>(), khoaSku = new Map<string, number>(), khoaAttr = new Map<string, number>()
        const khoaKho = new Map<string, number>()
        const ttItem = new Map<string, number>(), ttSku = new Map<string, number>()
        const soSku = new Map<string, number>(), soKho = new Map<string, number>()
        // mọi trường trông như TỒN, kể cả trong từng kho: tên → { co, tong, viDu }
        const TON = /quantity|stock|available|sellable|reserved|occupy|withhold|pending|rts/i
        const truongTon = new Map<string, { co: number; tong: number; viDu: any[] }>()
        const ghiTon = (ten: string, v: any) => {
            const x = truongTon.get(ten) || { co: 0, tong: 0, viDu: [] }
            x.co++
            const n = Number(v)
            if (Number.isFinite(n)) x.tong += n
            if (x.viDu.length < 6) x.viDu.push(v)
            truongTon.set(ten, x)
        }
        for (const it of items) {
            Object.keys(it || {}).forEach(k => dem(khoaItem, k))
            Object.keys(it?.attributes || {}).forEach(k => dem(khoaAttr, k))
            dem(ttItem, String(it?.status ?? '(trống)'))
            const skus: any[] = Array.isArray(it?.skus) ? it.skus : []
            dem(soSku, skus.length >= 4 ? '4+' : String(skus.length))
            for (const s of skus) {
                Object.keys(s || {}).forEach(k => dem(khoaSku, k))
                dem(ttSku, String(s?.Status ?? s?.status ?? '(trống)'))
                for (const [k, v] of Object.entries(s || {})) {
                    if (TON.test(k) && (v === null || typeof v !== 'object')) ghiTon(k, v)
                }
                const khos: any[] = Array.isArray(s?.multiWarehouseInventories) ? s.multiWarehouseInventories : []
                dem(soKho, String(khos.length))
                for (const kho of khos) {
                    Object.keys(kho || {}).forEach(k => dem(khoaKho, k))
                    for (const [k, v] of Object.entries(kho || {})) {
                        if (TON.test(k) && (v === null || typeof v !== 'object')) ghiTon(`multiWarehouseInventories[].${k}`, v)
                    }
                }
            }
        }
        const n = Math.min(Math.max(Number(req.query.n) || 3, 0), 10)
        const catMau = (it: any) => {
            const { description, short_description, ...attr } = it?.attributes || {}
            return {
                ...it,
                attributes: Object.fromEntries(Object.entries(attr).map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 80) : v])),
                images: Array.isArray(it?.images) ? it.images.slice(0, 1) : (typeof it?.images === 'string' ? it.images.slice(0, 120) : it?.images),
                skus: (Array.isArray(it?.skus) ? it.skus : []).slice(0, 4).map((s: any) => ({
                    ...s, Images: Array.isArray(s?.Images) ? s.Images.filter(Boolean).slice(0, 1) : s?.Images,
                })),
            }
        }
        res.json({
            success: true,
            kenh: kenhAnToan, kenhDoc: ch.id,
            tong: doc.tong, soDoc: items.length, ...(doc.catTai ? { catTai: doc.catTai } : {}),
            khoaItem: raObj(khoaItem), khoaSku: raObj(khoaSku), khoaAttributes: raObj(khoaAttr), khoaMoiKho: raObj(khoaKho),
            phanBo: { trangThaiMa: raObj(ttItem), trangThaiSku: raObj(ttSku), soSkuMoiMa: raObj(soSku), soKhoMoiSku: raObj(soKho) },
            truongTon: Object.fromEntries(truongTon),
            mau: items.slice(0, n).map(catMau),
        })
    } catch (err: any) {
        // lỗi Lazada nguyên văn — người vận hành cần đọc được ("chặn IP", "token hết hạn"…)
        res.status(500).json({ success: false, error: err?.message || String(err) })
    }
})

/**
 * GET /admin/lazada-phi-tho?storeCode=&channelId=&tu=YYYY-MM-DD&den=YYYY-MM-DD&maDon=&loai=&n=5&tatCa=1 — CHỈ ĐỌC, không ghi gì.
 *
 * Vì sao có (14/11/2026, chủ shop duyệt "lấy phí thật của đơn Lazada" — bước 1 trước Lazada Pilot): Kengi chưa từng đọc phí
 * sàn của đơn Lazada (vòng đối soát phí chỉ Shopee escrow / TikTok settlement). Nguồn phí theo đơn là QueryTransactionDetails;
 * tài liệu chỉ có MỘT dòng ví dụ ("amount": "-0.62", "transaction_type": "Payment Fee"…) — bảng loại giao dịch, dấu tiền,
 * khoản nào là doanh thu / phí / vận chuyển, ngày cuối có tính hay không đều phải NHÌN dữ liệu thật trước khi map.
 *
 * Trả: kênh (không lộ khoá), số dòng, khoá có mặt (đếm), phân bố transaction_type / fee_name / fee_type / paid_status…,
 * tiền theo loại (Σ, số dòng âm / dương), gom theo đơn kèm ĐỐI CHIẾU đơn Kengi cùng kênh (tổng tiền, phí ship, trạng thái —
 * không có dữ liệu khách), khoảng ngày giao dịch thật, `n` dòng mẫu (`tatCa=1` = mọi dòng). Mặc định 30 ngày tới hôm nay
 * (giờ VN). Token hết hạn ⇒ trả nguyên lỗi Lazada, KHÔNG làm mới.
 */
router.get('/lazada-phi-tho', async (req: Request, res: Response) => {
    try {
        const mo = await moKenhLazada(String(req.query.storeCode || '').trim(), String(req.query.channelId || '').trim())
        if (mo.loi) return res.status(mo.loi.http).json(mo.loi.body)
        const { sp, ch, kenhAnToan, svc } = mo
        const ngayVN = (ms: number) => new Date(ms + 7 * 3600_000).toISOString().slice(0, 10)
        const den = String(req.query.den || '').trim() || ngayVN(Date.now())
        const tu = String(req.query.tu || '').trim() || ngayVN(Date.parse(`${den}T00:00:00Z`) - 30 * 86400_000)
        const maDon = String(req.query.maDon || '').trim() || undefined
        const loai = String(req.query.loai || '').trim() || undefined
        const doc = await svc.docGiaoDichTaiChinh({ tu, den, maDon, loai })
        const dong: any[] = doc.dong || []

        const dem = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) || 0) + 1)
        const raObj = (m: Map<string, number>, toiDa = 60) => Object.fromEntries([...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, toiDa))
        const so = (v: any): number | null => {
            if (v === null || v === undefined || v === '') return null
            const n = Number(String(v).replace(/,/g, ''))
            return Number.isFinite(n) ? n : null
        }
        const khoa = new Map<string, number>()
        const PHAN_BO = ['transaction_type', 'fee_name', 'fee_type', 'paid_status', 'shipment_type', 'orderItem_status',
            'WHT_included_in_amount', 'shipping_provider', 'statement', 'details', 'comment']
        const phanBo: Record<string, Map<string, number>> = Object.fromEntries(PHAN_BO.map(k => [k, new Map<string, number>()]))
        // tiền theo cặp (transaction_type | fee_name | fee_type)
        const tienTheoLoai = new Map<string, { dong: number; am: number; duong: number; khong: number; tong: number; viDu: any[] }>()
        const amountLa = new Map<string, number>()   // kiểu dữ liệu của amount
        const theoDon = new Map<string, { dong: number; tong: number; loai: Record<string, number>; ngay: Set<string> }>()
        const ngayGD = new Map<string, number>()
        for (const d of dong) {
            Object.keys(d || {}).forEach(k => dem(khoa, k))
            for (const k of PHAN_BO) dem(phanBo[k], d?.[k] == null ? '(không có)' : String(d[k]).slice(0, 60))
            dem(amountLa, typeof d?.amount)
            const a = so(d?.amount)
            const cap = `${d?.transaction_type ?? '?'} | ${d?.fee_name ?? '?'} | ${d?.fee_type ?? '?'}`
            const x = tienTheoLoai.get(cap) || { dong: 0, am: 0, duong: 0, khong: 0, tong: 0, viDu: [] }
            x.dong++
            if (a === null) x.khong++
            else { x.tong += a; if (a < 0) x.am++; else if (a > 0) x.duong++; else x.khong++ }
            if (x.viDu.length < 3) x.viDu.push(d?.amount)
            tienTheoLoai.set(cap, x)
            dem(ngayGD, String(d?.transaction_date ?? '(không có)'))
            const ma = String(d?.order_no ?? '').trim() || '(không có order_no)'
            const g = theoDon.get(ma) || { dong: 0, tong: 0, loai: {}, ngay: new Set<string>() }
            g.dong++
            if (a !== null) {
                g.tong += a
                const ten = String(d?.transaction_type ?? d?.fee_name ?? '?')
                g.loai[ten] = Math.round(((g.loai[ten] || 0) + a) * 100) / 100
            }
            g.ngay.add(String(d?.transaction_date ?? ''))
            theoDon.set(ma, g)
        }

        // ĐỐI CHIẾU đơn Kengi cùng kênh — externalOrderId của đơn Lazada = String(order_id) (lazada.ts mapOrder)
        const maDons = [...theoDon.keys()].filter(m => /^\d+$/.test(m))
        const donKengi: any[] = maDons.length ? await sp.onlineOrder.findMany({
            where: { channelId: ch.id, externalOrderId: { in: maDons } },
            select: {
                externalOrderId: true, status: true, total: true, subtotal: true, shippingFee: true, discount: true,
                platformFee: true, netRevenue: true, createdAt: true,
            },
        }) : []
        const theoMa = new Map(donKengi.map(o => [String(o.externalOrderId), o]))
        const doiChieu = [...theoDon.entries()].slice(0, 40).map(([ma, g]) => {
            const o = theoMa.get(ma)
            return {
                order_no: ma, soDong: g.dong, tongLazada: Math.round(g.tong * 100) / 100, theoLoai: g.loai, ngayGD: [...g.ngay],
                kengi: o ? {
                    trangThai: o.status, total: o.total, subtotal: o.subtotal, shippingFee: o.shippingFee, discount: o.discount,
                    platformFee: o.platformFee, netRevenue: o.netRevenue, taoLuc: o.createdAt,
                } : null,
            }
        })
        const n = Math.min(Math.max(Number(req.query.n) || 5, 0), 50)
        res.json({
            success: true,
            kenh: kenhAnToan, kenhDoc: ch.id, khoang: { tu, den }, ...(maDon ? { maDon } : {}), ...(loai ? { loai } : {}),
            soDong: dong.length, ...(doc.catTai ? { catTai: doc.catTai } : {}),
            khoa: raObj(khoa),
            kieuAmount: raObj(amountLa),
            phanBo: Object.fromEntries(PHAN_BO.map(k => [k, raObj(phanBo[k])])),
            tienTheoLoai: Object.fromEntries([...tienTheoLoai.entries()].sort((a, b) => b[1].dong - a[1].dong)
                .map(([k, v]) => [k, { ...v, tong: Math.round(v.tong * 100) / 100 }])),
            ngayGiaoDich: raObj(ngayGD, 200),
            don: { soDon: theoDon.size, coTrongKengi: donKengi.length, khongCoTrongKengi: maDons.length - donKengi.length },
            doiChieu,
            mau: String(req.query.tatCa || '') === '1' ? dong : dong.slice(0, n),
        })
    } catch (err: any) {
        // lỗi Lazada nguyên văn — người vận hành cần đọc được ("chặn IP", "token hết hạn", "thiếu quyền API"…)
        res.status(500).json({ success: false, error: err?.message || String(err) })
    }
})

/**
 * GET /admin/lazada-dang-thu?storeCode=&channelId=&sku=&ten=&trang=3&nganh= — CHỈ ĐỌC, không ghi gì (cả token, cả ảnh).
 *
 * Vì sao có (08/12/2026, chủ shop "làm hết đi" — Lazada Pilot thêm ĐĂNG SẢN PHẨM MỚI): các API đăng hàng của Lazada (cây ngành,
 * gợi ý ngành, thuộc tính ngành, danh sách thương hiệu, giới hạn mã) viết theo tài liệu, CHƯA ai thấy gian thật trả gì; mã thương
 * hiệu "No Brand" của Lazada VN tài liệu KHÔNG nói. Đo trước khi để ai bấm đăng. Mỗi bước bắt lỗi riêng (lỗi Lazada nguyên văn).
 *
 * Trả: (1) thương hiệu đang dùng ở các mã của gian (attributes.brand / brand_id, đếm) + khoá attributes + ngành đang dùng;
 * (2) cây ngành: số nút / số lá + đường của các ngành gian đang dùng; (3) gợi ý ngành cho một hàng kho (`sku`, hoặc tên `ten`) bằng
 * tên + ảnh đầu; (4) thuộc tính ngành (`nganh`, mặc định ngành gợi ý đầu / ngành dùng nhiều nhất): bắt buộc / loại / kiểu nhập /
 * vài lựa chọn; (5) lật `trang` trang thương hiệu (≤ 20 × 200) tìm "No Brand"; (6) giới hạn mã của gian.
 */
router.get('/lazada-dang-thu', async (req: Request, res: Response) => {
    try {
        const mo = await moKenhLazada(String(req.query.storeCode || '').trim(), String(req.query.channelId || '').trim())
        if (mo.loi) return res.status(mo.loi.http).json(mo.loi.body)
        const { sp, ch, kenhAnToan, svc } = mo
        const buoc: Record<string, any> = {}
        const thu = async (ten: string, f: () => Promise<any>) => {
            const t0 = Date.now()
            try { const kq = await f(); buoc[ten] = { ok: true, ms: Date.now() - t0, ...kq } } catch (e: any) { buoc[ten] = { ok: false, ms: Date.now() - t0, loi: String(e?.message || e).slice(0, 500) } }
        }
        const dem = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) || 0) + 1)
        const raObj = (m: Map<string, number>, toiDa = 40) => Object.fromEntries([...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, toiDa))

        // (1) thương hiệu + ngành đang dùng ở gian — trang đầu GetProducts (50 mã) là đủ để thấy hình dạng
        const nganhDung = new Map<string, number>()
        await thu('thuongHieuDangDung', async () => {
            const doc = await svc.docSanPhamTho({ toiDaTrang: 1 })
            const th = new Map<string, number>(), khoaAttr = new Map<string, number>()
            for (const it of doc.items || []) {
                const a = it?.attributes || {}
                Object.keys(a).forEach(k => dem(khoaAttr, k))
                dem(th, `${a.brand ?? '(không có brand)'} | brand_id=${a.brand_id ?? '(không có)'}`)
                if (it?.primary_category != null) dem(nganhDung, String(it.primary_category))
            }
            return { soMa: (doc.items || []).length, thuongHieu: raObj(th), khoaAttributes: raObj(khoaAttr, 80), nganh: raObj(nganhDung) }
        })

        // (2) cây ngành
        let cay: any[] = []
        await thu('cayNganh', async () => {
            cay = await svc.docCayNganh()
            const theoId = new Map(cay.map((n: any) => [n.id, n]))
            return {
                soNut: cay.length, soLa: cay.filter((n: any) => n.la).length,
                nganhGianDung: [...nganhDung.keys()].slice(0, 15).map(id => ({ id, duong: (theoId.get(id) as any)?.duong ?? '(không có trong cây)', la: (theoId.get(id) as any)?.la ?? null })),
                mau: cay.filter((n: any) => n.la).slice(0, 3),
            }
        })

        // (3) gợi ý ngành cho một hàng kho
        let goiY: any[] = []
        const skuThu = String(req.query.sku || '').trim()
        const hang: any = skuThu
            ? await sp.product.findFirst({ where: { sku: { equals: skuThu, mode: 'insensitive' } }, select: { sku: true, name: true, images: { select: { url: true }, orderBy: { isPrimary: 'desc' }, take: 1 } } })
            : await sp.product.findFirst({ where: { productType: 'goods', images: { some: {} } }, select: { sku: true, name: true, images: { select: { url: true }, orderBy: { isPrimary: 'desc' }, take: 1 } }, orderBy: { updatedAt: 'desc' } })
        const tenThu = String(req.query.ten || '').trim() || hang?.name || ''
        await thu('goiYNganh', async () => {
            goiY = await svc.goiYNganh(tenThu, hang?.images?.[0]?.url || null)
            return { sku: hang?.sku ?? null, ten: tenThu, coAnh: !!hang?.images?.[0]?.url, goiY: goiY.slice(0, 8) }
        })

        // (4) thuộc tính của một ngành
        const nganhThu = String(req.query.nganh || '').trim() || goiY[0]?.id || [...nganhDung.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || ''
        if (nganhThu) {
            await thu('thuocTinhNganh', async () => {
                const tt: any[] = await svc.docThuocTinhNganh(nganhThu)
                const gon = (t: any) => ({ ten: t.ten, nhan: t.nhan, batBuoc: t.batBuoc, loai: t.loai, kieuNhap: t.kieuNhap, laPhanLoai: t.laPhanLoai, soLuaChon: t.luaChon.length, luaChon: t.luaChon.slice(0, 6), ...(t.donVi ? { donVi: t.donVi } : {}) })
                return { nganh: nganhThu, soThuocTinh: tt.length, batBuoc: tt.filter(t => t.batBuoc).map(gon), khongBatBuoc: tt.filter(t => !t.batBuoc).map(t => `${t.ten}(${t.loai}/${t.kieuNhap})`) }
            })
        }

        // (5) thương hiệu "No Brand"
        const soTrang = Math.min(Math.max(Number(req.query.trang) || 3, 1), 20)
        await thu('thuongHieu', async () => {
            const dau = await svc.trangThuongHieu(0, 200)
            const r = await svc.timThuongHieu('No Brand', { toiDaTrang: soTrang })
            return { tong: dau.tong, soTrang: dau.soTrang, mauDau: dau.ds.slice(0, 5), noBrand: r.th, daQuet: r.daQuet }
        })

        // (6) giới hạn mã
        await thu('gioiHanMa', async () => svc.docGioiHanMa())

        res.json({ success: true, kenh: kenhAnToan, kenhDoc: ch.id, buoc })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message || String(err) })
    }
})

/**
 * POST /admin/lazada-doi-soat-phi  { storeCode, channelId?, apply?: true } — PHÍ SÀN THẬT cho MỌI đơn Lazada của kênh (14/11/2026).
 *
 * Kéo bù đơn cũ (cron runFeeSync chỉ soát 90 ngày): một lượt đọc giao dịch tài chính từ ngày đơn cũ nhất tới hôm nay
 * (lib/phiLazada.doiSoatPhiLazada), gom theo đơn. Không `apply` ⇒ CHẠY THỬ: đếm sẽ ghi / giống / chưa có / bỏ qua kèm lý do,
 * không ghi gì. `apply` ⇒ ghi platformFee + netRevenue cho đơn có số KHÁC số đang lưu; phiếu ONLINE-LZD- mất đơn gốc ⇒ PhiSanDon
 * ('lay-lai', không đè dòng đã có số). KHÔNG gọi cảnh báo lãi thấp — báo "lãi thấp" cho đơn bán từ nhiều tháng trước chỉ là
 * tiếng ồn (cùng lý do services/layLaiPhiSan). Không sinh bút toán. Nghiệm thu: chạy thử lần hai phải ra seGhi = 0.
 */
router.post('/lazada-doi-soat-phi', async (req: Request, res: Response) => {
    try {
        const apply = req.body?.apply === true
        const mo = await moKenhLazada(String(req.body?.storeCode || '').trim(), String(req.body?.channelId || '').trim())
        if (mo.loi) return res.status(mo.loi.http).json(mo.loi.body)
        const { sp, ch, kenhAnToan, svc } = mo
        const { doiSoatPhiLazada } = await import('../lib/phiLazada')
        const bc = await doiSoatPhiLazada(sp, ch, svc, { apply, phieuMatGoc: true })
        if (apply) {
            await sp.syncLog.create({
                data: {
                    channelId: ch.id, action: 'sync_fees', status: bc.loi ? 'error' : bc.boQua.length ? 'partial' : 'success',
                    details: `Lazada đối soát phí (admin): ghi ${bc.daGhi}/${bc.quet} đơn, giống ${bc.giongNhau}, chưa có ${bc.chuaCo}, ` +
                        `bỏ qua ${bc.boQua.length}${bc.phieuMatGoc ? `, phiếu mất gốc ghi ${bc.phieuMatGoc.daGhi}` : ''}${bc.loi ? ` — ${bc.loi}` : ''}`,
                    ordersCount: bc.daGhi,
                },
            }).catch(() => { })
        }
        res.json({
            success: !bc.loi, kenh: kenhAnToan, kenhDoc: ch.id, ...bc,
            ...(apply ? {} : { ghiChu: 'CHẠY THỬ — chưa ghi gì. Gửi { apply: true } để ghi.' }),
        })
    } catch (err: any) {
        // lỗi Lazada nguyên văn (giữa chừng thì chưa ghi gì: đọc hết rồi mới ghi)
        res.status(500).json({ success: false, error: err?.message || String(err) })
    }
})

/**
 * POST /admin/lazada-keo-danh-muc  { storeCode, channelId?, apply?: true } — KÉO danh mục Lazada vào bảng sản phẩm sàn (13/11/2026).
 *
 * Cùng đường nút "Đồng bộ" của kênh gọi (fetchProducts → luuDanhMucSan) — chỉ ĐỌC sàn. Không `apply` ⇒ CHẠY THỬ: đếm sẽ tạo / sẽ
 * cập nhật, không ghi gì. `apply` ⇒ upsert theo (kênh, item_id): KHÔNG xoá dòng nào, giữ nguyên liên kết mã kho đã gán, ghi
 * SyncLog. Nghiệm thu bằng số: số dòng của kênh sau khi ghi phải bằng total_products Lazada báo (gian không có dòng cũ đã gỡ).
 * `khopMaKho` = mã có SellerSku (SKU đầu) trùng mã hàng kho / bảng ánh xạ — đúng thứ lõi đẩy tồn tra (traHangKho).
 */
router.post('/lazada-keo-danh-muc', async (req: Request, res: Response) => {
    try {
        const apply = req.body?.apply === true
        const mo = await moKenhLazada(String(req.body?.storeCode || '').trim(), String(req.body?.channelId || '').trim())
        if (mo.loi) return res.status(mo.loi.http).json(mo.loi.body)
        const { sp, ch, kenhAnToan, svc } = mo

        const { products, total } = await svc.fetchProducts() as { products: any[]; total: number }
        const daCo: any[] = await sp.onlineProduct.findMany({ where: { channelId: ch.id }, select: { platformProductId: true, localProductId: true } })
        const coSan = new Set(daCo.map(x => String(x.platformProductId)))
        const trenSan = new Set(products.map(p => String(p.platformProductId)))
        const seTao = products.filter(p => !coSan.has(String(p.platformProductId))).length
        const trangThai: Record<string, number> = {}
        for (const p of products) trangThai[p.status] = (trangThai[p.status] || 0) + 1
        const skus = [...new Set(products.map(p => String(p.sku || '').trim()).filter(Boolean))]
        const khoTrung: any[] = skus.length ? await sp.product.findMany({ where: { sku: { in: skus } }, select: { sku: true } }) : []
        // bảng ánh xạ so KHÔNG phân biệt hoa thường (như traHangKho) — đọc cả bảng (nhỏ) rồi so trong máy
        let loiAnhXa = ''
        const anhXa: any[] = skus.length
            ? await sp.skuMapping.findMany({ select: { platformSku: true } }).catch((e: any) => { loiAnhXa = String(e?.message || e).slice(0, 160); return [] })
            : []
        const khoKhop = new Set(khoTrung.map(x => String(x.sku)))
        const anhXaKhop = new Set(anhXa.map(x => String(x.platformSku ?? '').trim().toLowerCase()).filter(Boolean))
        const khopMaKho = products.filter(p => p.sku && (khoKhop.has(String(p.sku)) || anhXaKhop.has(String(p.sku).toLowerCase()))).length
        const tom = {
            kenh: kenhAnToan, kenhDoc: ch.id,
            lazadaBao: total, docDuoc: products.length,
            seTao, seCapNhat: products.length - seTao,
            dongCuKhongConTrenSan: daCo.filter(x => !trenSan.has(String(x.platformProductId))).length,
            trangThai, coSku: products.filter(p => p.sku).length, khopMaKho,
            ...(loiAnhXa ? { loiDocBangAnhXa: loiAnhXa } : {}),
            tongTonTrenSan: products.reduce((t, p) => t + (Number(p.stock) || 0), 0),
        }
        if (!apply) {
            return res.json({
                success: true,
                data: { chayThu: true, ...tom, mau: products.slice(0, 5), yNghia: 'CHẠY THỬ — chưa ghi gì. Gửi lại kèm {"apply":true} để ghi danh mục.' },
            })
        }

        const { luuDanhMucSan } = await import('../lib/shopeeTuQuan')
        const daGhi = await luuDanhMucSan(sp, { id: ch.id, platform: 'lazada' }, products)
        const soDongSau = await sp.onlineProduct.count({ where: { channelId: ch.id } })
        await sp.syncLog.create({
            data: {
                channelId: ch.id, action: 'sync_products', status: 'success', ordersCount: daGhi,
                details: `Kéo danh mục Lazada (admin): ghi ${daGhi} mã — tạo ${tom.seTao}, cập nhật ${tom.seCapNhat}; Lazada báo ${total}; kênh còn ${soDongSau} dòng`,
            },
        }).catch(() => { })
        res.json({
            success: true,
            data: {
                chayThu: false, ...tom, daGhi, soDongSau,
                khop: soDongSau === total,
                yNghia: soDongSau === total
                    ? 'Số dòng của kênh = số mã Lazada báo.'
                    : `Số dòng của kênh (${soDongSau}) ≠ Lazada báo (${total}) — dòng cũ không còn trên sàn: ${tom.dongCuKhongConTrenSan} (không tự xoá).`,
            },
        })
    } catch (err: any) {
        // lỗi Lazada nguyên văn
        res.status(500).json({ success: false, error: err?.message || String(err) })
    }
})

/**
 * GET /admin/lazada-raw?storeCode=&orderNumber=  — CHỈ ĐỌC, không ghi.
 *
 * Vì sao có (22/08/2026): 44/52 đơn Lazada của KENGISTORE mang externalStatus
 * "confirmed", kể cả đơn đã giao xong từ tháng 3 — mà "confirmed" KHÔNG nằm trong
 * bảng trạng thái Lazada công bố. Bộ nối đang đọc `statuses[0]` ở cấp ĐƠN và bỏ
 * hẳn `status` của từng DÒNG HÀNG mà /order/items/get trả về. Trước khi sửa thì
 * phải NHÌN payload thật đã — đoán rồi map bừa là bịa dữ liệu đơn hàng.
 *
 * Trả về khoá + giá trị thô của /order/get và /order/items/get, có che số điện
 * thoại/địa chỉ vì đây là dữ liệu khách.
 */
router.get('/lazada-raw', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || '').trim()
        const orderNumber = String(req.query.orderNumber || '').trim()
        if (!storeCode || !orderNumber) return res.status(400).json({ success: false, error: 'Thiếu storeCode/orderNumber' })
        const store = await prisma.store.findFirst({
            where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { schema: true },
        })
        if (!store) return res.status(404).json({ success: false, error: 'Không thấy cửa hàng' })
        const sp: any = getStorePrisma(store.schema)
        const o = await sp.onlineOrder.findFirst({ where: { orderNumber }, include: { channel: true } })
        if (!o) return res.status(404).json({ success: false, error: 'Không thấy đơn' })
        if (o.channel?.platform !== 'lazada') return res.status(400).json({ success: false, error: 'Đơn này không phải Lazada' })

        const { getPlatformService } = await import('../services/platforms')
        const ch = o.channel
        const svc: any = getPlatformService('lazada', {
            apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
            accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
            shopId: ch.shopId || undefined,
        } as any)
        const eid = String(o.externalOrderId || '').replace(/^LAZ-/i, '')

        // buildUrl/httpGet là protected — cùng file class nên phải đi qua `as any`.
        const urlDon = svc.buildUrl('/order/get', { order_id: eid })
        const donThoRaw = await svc.httpGet(urlDon)
        const urlHang = svc.buildUrl('/order/items/get', { order_id: eid })
        const hangTho = await svc.httpGet(urlHang)

        const che = (v: any) => typeof v === 'string' && v.length > 4 ? v.slice(0, 2) + '***' : v
        const don = donThoRaw?.data || {}
        const donAnToan: any = {}
        for (const [k, v] of Object.entries(don)) {
            donAnToan[k] = /phone|address|first_name|last_name|email/i.test(k) ? che(v) : v
        }

        const hang = Array.isArray(hangTho?.data) ? hangTho.data : []

        // VẬN ĐƠN — với shop này đây là nguồn DUY NHẤT còn tiến triển: trường trạng
        // thái của Orders API đóng băng ở "confirmed" kể cả đơn J&T đã giao xong.
        let vanDon: any = null
        try {
            const urlTrace = svc.buildUrl('/logistic/order/trace', { order_id: eid })
            const traceTho = await svc.httpGet(urlTrace)
            const modules: any[] = traceTho?.result?.module || traceTho?.data?.module || []
            const sk: any[] = []
            for (const m of modules) {
                for (const pk of (m?.package_detail_info_list || [])) {
                    for (const e of (pk?.logistic_detail_info_list || [])) sk.push(e)
                }
            }
            vanDon = {
                code: traceTho?.code,
                soSuKien: sk.length,
                suKien: sk.map((e: any) => ({
                    status_code: e.status_code,
                    detail_type: e.detail_type,
                    title: e.title,
                    event_time: e.event_time ?? e.receive_time,
                })),
            }
        } catch (e: any) {
            vanDon = { loi: e?.message || String(e) }
        }

        res.json({
            success: true,
            vanDon,
            kengi: { status: o.status, externalStatus: o.externalStatus, deliveredAt: o.deliveredAt },
            donGet: {
                code: donThoRaw?.code,
                khoa: Object.keys(don),
                statuses: don.statuses,
                status: don.status,
                tatCa: donAnToan,
            },
            itemsGet: {
                code: hangTho?.code,
                soDong: hang.length,
                khoaDongDau: hang[0] ? Object.keys(hang[0]) : [],
                trangThaiTungDong: hang.map((it: any) => ({
                    order_item_id: it.order_item_id,
                    sku: it.sku,
                    status: it.status,
                    reason: it.reason,
                    delivered_at: it.delivered_at,
                    shipment_provider: it.shipment_provider,
                })),
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message || String(err) })
    }
})

router.get('/repair-trace', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || '').trim()
        if (!storeCode) return res.status(400).json({ success: false, error: 'Thiếu storeCode' })
        const store = await prisma.store.findFirst({
            where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { schema: true },
        })
        if (!store) return res.status(404).json({ success: false, error: 'Không thấy cửa hàng' })
        const sp: any = getStorePrisma(store.schema)
        const [phieu, theKho, khoHu] = await Promise.all([
            sp.repair.findMany({
                orderBy: { updatedAt: 'desc' }, take: 12,
                select: {
                    code: true, source: true, status: true, productId: true, productName: true,
                    quantity: true, branchId: true, stockMovedAt: true, replacedStockAt: true,
                    supplierReturnedAt: true, updatedAt: true,
                },
            }),
            sp.inventoryTransaction.findMany({
                where: { referenceType: 'repair' },
                orderBy: { createdAt: 'desc' }, take: 15,
                select: { createdAt: true, productName: true, productSku: true, quantity: true, reason: true },
            }),
            sp.warehouse.findMany({
                where: { type: 'damaged' },
                select: {
                    id: true, code: true, branchId: true, isActive: true,
                    stocks: {
                        where: { quantity: { not: 0 } },
                        select: { quantity: true, productSku: true, productName: true },
                        take: 40,
                    },
                },
            }),
        ])
        res.json({ success: true, phieu, theKho, khoHu })
    } catch (err: any) {
        console.error('repair-trace error:', err)
        res.status(500).json({ success: false, error: err?.message })
    }
})

/* GET /admin/kiotviet-log?store=HUTI&limit=30 — đọc nhật ký đồng bộ KiotViet.
 *
 * Webhook ghi MỘT dòng cho mọi thông báo nhận được (kể cả loại chưa đồng bộ),
 * nên bảng này là chỗ duy nhất trả lời được "webhook có tới mà sao không ra
 * đơn". Log Cloud Run không đủ: handler trả 200 rồi xử lý ngầm, thành công thì
 * im lặng hoàn toàn. */
router.get('/kiotviet-log', async (req: Request, res: Response) => {
    try {
        const code = String(req.query.store || '')
        const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30))
        if (!code) return res.status(400).json({ success: false, error: 'Cần ?store=' })
        const store = await registryPrisma.store.findFirst({ where: { code } })
        if (!store) return res.status(404).json({ success: false, error: 'Không thấy cửa hàng' })
        const sp = getStorePrisma(store.schema)
        const rows = await sp.kiotVietSyncLog.findMany({
            orderBy: { startedAt: 'desc' }, take: limit,
            select: {
                entity: true, mode: true, status: true, fetched: true, created: true,
                updated: true, skipped: true, failed: true, errors: true, details: true,
                startedAt: true, finishedAt: true,
            },
        })
        res.json({ success: true, data: { cuaHang: code, so: rows.length, dong: rows } })
    } catch (err: any) {
        console.error('kiotviet-log error:', err)
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

// ─── POST /admin/tidy-kiotviet-2026?storeCode=&apply= ──────────────────────
/**
 * DỌN SỔ VỀ TỪ 2026 + BỎ GHI CHÚ NGUỒN (người dùng chốt 12/08/2026):
 *  1. Xoá DebtEntry "Trả nợ — phiếu thu TT... (KiotViet)" TRƯỚC 01/01/2026 —
 *     đám phiếu thu mồ côi 2022–2025 nhập từ sổ quỹ KV trong khi hoá đơn
 *     cùng thời chưa từng nhập (ngoài trần 50k) → sao kê toàn phiếu thu
 *     không có hoá đơn xen kẽ. Số dư KHÔNG đổi: neo vẫn là Customer.debt,
 *     phần thiếu dồn vào "Dư nợ đầu kỳ". GIỮ NGUYÊN bảng map debtPayment
 *     để lần đồng bộ sau không tái nhập chúng.
 *  2. Xoá ghi chú "Nhập từ KiotViet (mã ...)" trên hoá đơn đã đồng bộ —
 *     bản in hiện "*GC: ..." người dùng không muốn.
 * apply=false: chỉ đếm.
 */
router.post('/tidy-kiotviet-2026', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || '').trim()
        const apply = String(req.query.apply || '') === 'true'
        if (!storeCode) return res.status(400).json({ success: false, error: 'Thiếu storeCode' })
        const store = await prisma.store.findFirst({
            where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { schema: true },
        })
        if (!store) return res.status(404).json({ success: false, error: 'Không thấy cửa hàng' })
        const sp: any = getStorePrisma(store.schema)
        const moc2026 = new Date('2026-01-01T00:00:00.000Z')

        const dkPhieuThuCu = {
            description: { contains: '(KiotViet)' },
            type: 'payment',
            createdAt: { lt: moc2026 },
        }
        const dkGhiChu = { notes: { startsWith: 'Nhập từ KiotViet' } }

        const [soPhieuThuCu, tongTienCu, soGhiChu] = await Promise.all([
            sp.debtEntry.count({ where: dkPhieuThuCu }),
            sp.debtEntry.aggregate({ where: dkPhieuThuCu, _sum: { amount: true } }),
            sp.transaction.count({ where: dkGhiChu }),
        ])

        let daXoa = 0, daXoaGhiChu = 0
        if (apply) {
            daXoa = (await sp.debtEntry.deleteMany({ where: dkPhieuThuCu })).count
            daXoaGhiChu = (await sp.transaction.updateMany({ where: dkGhiChu, data: { notes: null } })).count
        }
        res.json({
            success: true, cheDo: apply ? 'GHI THẬT' : 'dò khô',
            phieuThuCuTruoc2026: soPhieuThuCu,
            tongTienPhieuThuCu: tongTienCu._sum.amount || 0,
            hoaDonCoGhiChu: soGhiChu,
            daXoa, daXoaGhiChu,
        })
    } catch (err: any) {
        console.error('tidy-kiotviet-2026 error:', err)
        res.status(500).json({ success: false, error: err?.message })
    }
})

// ─── POST /admin/fix-kiotviet-discount?storeCode=&apply= ────────────────────
/**
 * VÁ GIẢM GIÁ DÒNG CỦA HOÁ ĐƠN ĐÃ ĐỒNG BỘ TỪ KIOTVIET.
 *
 * KiotViet tính giảm giá theo MỖI ĐƠN VỊ, Kengi theo CẢ DÒNG. Bản sync cũ bê
 * thẳng con số qua nên dòng hàng không cộng ra tổng phiếu (đo HD030345: ba
 * dòng cộng 4.510.104 trong khi tổng là 2.817.040). Bản sync đã sửa, nhưng
 * hoá đơn nhập TRƯỚC đó vẫn sai — route này vá chúng.
 *
 * KHÔNG ĐOÁN. `Transaction.total` lấy thẳng từ `kv.total` nên là số có thẩm
 * quyền; mọi cách sửa đều phải cộng ra đúng nó thì mới ghi:
 *
 *   cầnGiảm = Σ(qty × đơn giá) − (total + giảm giá phiếu)
 *
 * Thử hai cách rồi mới chọn, vì bản cũ lưu `lineTotal` theo hai kiểu khác
 * nhau tuỳ payload có `subTotal` hay không:
 *   A. suy từ lineTotal đã lưu   (payload CÓ subTotal → lineTotal vốn đã đúng)
 *   B. nhân giảm-mỗi-đơn-vị với số lượng (payload KHÔNG có subTotal)
 *
 * Cách nào cộng khớp `cầnGiảm` thì dùng. Không cách nào khớp → BỎ QUA và liệt
 * kê ra, tuyệt đối không ghi bừa lên sổ tiền.
 *
 * apply=false (mặc định) chỉ đọc và đếm.
 */
router.post('/fix-kiotviet-discount', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || '').trim()
        const apply = String(req.query.apply || '') === 'true'
        if (!storeCode) return res.status(400).json({ success: false, error: 'Thiếu storeCode' })
        const store = await prisma.store.findFirst({
            where: { code: { equals: storeCode, mode: 'insensitive' } },
            select: { code: true, name: true, schema: true },
        })
        if (!store) return res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' })
        const sp: any = getStorePrisma(store.schema)

        // Lọc theo số phiếu để soi kỹ MỘT hoá đơn trước khi ghi cả loạt
        const loc = String(req.query.phieu || '').trim()
        const dsHoaDon = await sp.transaction.findMany({
            where: { createdByName: 'KiotViet Sync', ...(loc ? { receiptNumber: loc } : {}) },
            select: {
                id: true, receiptNumber: true, total: true, discount: true, subtotal: true, createdAt: true,
                items: { select: { id: true, quantity: true, unitPrice: true, discount: true, lineTotal: true } },
            },
        })

        const dem = { tong: dsHoaDon.length, dungSan: 0, vaDuoc: 0, khongVaDuoc: 0, daGhi: 0 }
        const lechTruoc: number[] = []
        const khongVa: any[] = []
        const viDu: any[] = []

        for (const t of dsHoaDon) {
            const items = t.items || []
            if (!items.length) continue
            const gop = items.reduce((s: number, i: any) => s + i.quantity * i.unitPrice, 0)
            const canGiam = gop - (Number(t.total) || 0) - (Number(t.discount) || 0)
            const dangGiam = items.reduce((s: number, i: any) => s + (Number(i.discount) || 0), 0)
            if (Math.abs(dangGiam - canGiam) <= 1) { dem.dungSan++; continue }

            const hopLe = (ds: number[]) =>
                ds.every((d, k) => d >= -1 && d <= items[k].quantity * items[k].unitPrice + 1) &&
                Math.abs(ds.reduce((s, d) => s + d, 0) - canGiam) <= 1

            const cachA = items.map((i: any) => i.quantity * i.unitPrice - (Number(i.lineTotal) || 0))
            const cachB = items.map((i: any) => (Number(i.discount) || 0) * i.quantity)
            const chon = hopLe(cachA) ? cachA : hopLe(cachB) ? cachB : null

            if (!chon) {
                dem.khongVaDuoc++
                if (khongVa.length < 50) {
                    khongVa.push({
                        phieu: t.receiptNumber, tong: t.total, gopDong: Math.round(gop),
                        canGiam: Math.round(canGiam), dangGiam: Math.round(dangGiam),
                        // Ngày chứng từ — để chạy lát rebuild đúng khoảng, khỏi quét
                        // cả 50k trang chỉ vì vài phiếu cũ nằm ngoài cửa sổ
                        ngay: t.createdAt ? new Date(t.createdAt).toISOString().slice(0, 10) : null,
                    })
                }
                continue
            }

            dem.vaDuoc++
            lechTruoc.push(canGiam - dangGiam)
            if (viDu.length < 5) {
                viDu.push({
                    phieu: t.receiptNumber, cach: chon === cachA ? 'A (từ lineTotal)' : 'B (× số lượng)',
                    tong: t.total, gopDong: Math.round(gop), canGiam: Math.round(canGiam),
                    dong: items.map((i: any, k: number) => ({
                        sl: i.quantity, donGia: Math.round(i.unitPrice),
                        giamTruoc: Math.round(i.discount), giamSau: Math.round(chon[k]),
                        dongTruoc: Math.round(i.lineTotal),
                        dongSau: Math.round(i.quantity * i.unitPrice - chon[k]),
                        // Con số NGƯỜI DÙNG thấy: giao diện tự tính lại gộp − giảm,
                        // KHÔNG dùng lineTotal đã lưu. Đây mới là chỗ vỡ.
                        manHinhTruoc: Math.round(i.quantity * i.unitPrice - i.discount),
                    })),
                })
            }
            if (!apply) continue

            await sp.$transaction(async (tx: any) => {
                for (let k = 0; k < items.length; k++) {
                    const i = items[k]
                    const d = Math.round(chon[k])
                    await tx.transactionItem.update({
                        where: { id: i.id },
                        data: { discount: d, lineTotal: i.quantity * i.unitPrice - d },
                    })
                }
                await tx.transaction.update({
                    where: { id: t.id },
                    data: { subtotal: gop - chon.reduce((s: number, d: number) => s + d, 0) },
                })
            })
            dem.daGhi++
        }

        res.json({
            success: true,
            cuaHang: `${store.name} (${store.code})`,
            cheDo: apply ? 'GHI THẬT' : 'dò khô — không ghi gì',
            dem,
            tongMucLech: Math.round(lechTruoc.reduce((s, x) => s + x, 0)),
            viDu,
            khongVaDuoc: khongVa,
        })
    } catch (err: any) {
        console.error('fix-kiotviet-discount error:', err)
        res.status(500).json({ success: false, error: err?.message })
    }
})

/* ═══════════════════════════════════════════════════════════════════════════
 *  CHẠY TAY CÁC CRON THUẾ
 *
 *  Hai cron thuế chạy theo lịch (soát tháng: ngày 16; nhắc hạn: 08:00 hằng
 *  ngày). Không có cách gọi tay thì muốn kiểm chứng trên production phải chờ
 *  đúng ngày đúng giờ — và nếu nó hỏng thì cũng phải chờ tháng sau mới biết đã
 *  sửa được chưa.
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * POST /admin/fix-percent-discount-journal?storeCode=&apply=&from=&to=
 *
 * VÁ BÚT TOÁN GIẢM GIÁ GHI THEO PHẦN TRĂM.
 *
 * Cột `Transaction.discount` là SỐ TIỀN hoặc PHẦN TRĂM tùy `discountType`. Bản
 * ghi sổ tự động trước đây ghi thẳng con số đó vào TK 521, nên đơn giảm 10% bị
 * ghi thành 10 ĐỒNG. Hai hậu quả:
 *   - doanh thu thuần trên sổ cao hơn thực tế;
 *   - bút toán thu tiền lệch, nên số dư TK 111 trôi dần khỏi tiền thật trong két.
 *
 * Mã nguồn đã sửa nên bút toán MỚI ghi đúng; route này vá những bút toán ĐÃ ghi.
 *
 * apply=false (mặc định) chỉ đọc và liệt kê. Chỉ sửa đúng số tiền của bút toán
 * DISC- đã có — không tạo mới, không xóa, không đụng bút toán nào khác.
 */
router.post('/fix-percent-discount-journal', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || '').trim()
        const apply = String(req.query.apply || '') === 'true'
        if (!storeCode) return res.status(400).json({ success: false, error: 'Thiếu storeCode' })

        const store = await prisma.store.findFirst({
            where: { code: { equals: storeCode, mode: 'insensitive' } },
            select: { code: true, name: true, schema: true },
        })
        if (!store) return res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' })
        const sp: any = getStorePrisma(store.schema)

        const from = String(req.query.from || '').slice(0, 10)
        const to = String(req.query.to || '').slice(0, 10)
        const loc: any = { discountType: 'percent', discount: { gt: 0 } }
        if (/^\d{4}-\d{2}-\d{2}$/.test(from)) loc.createdAt = { gte: new Date(from + 'T00:00:00.000Z') }
        if (/^\d{4}-\d{2}-\d{2}$/.test(to)) {
            loc.createdAt = { ...(loc.createdAt || {}), lte: new Date(to + 'T23:59:59.999Z') }
        }

        const dsGiam = await sp.transaction.findMany({
            where: loc,
            select: { receiptNumber: true, subtotal: true, discount: true, total: true, tax: true, createdAt: true },
        })

        const canSua: any[] = []
        let daSua = 0
        for (const t of dsGiam) {
            // 13/10/2026: đích = số tiền suy theo TỔNG phiếu (POS web gửi SỐ TIỀN kèm nhãn %) — bản cũ
            // lấy subtotal × discount / 100 nên chạy apply sẽ ghi DISC hàng tỷ cho phiếu POS.
            const { tienGiamGiaPhieu } = await import('../lib/autoJournal')
            const dung = tienGiamGiaPhieu({ ...t, discountType: 'percent' })
            const bt = await sp.journalEntry.findFirst({
                where: { reference: `DISC-${t.receiptNumber}` },
                select: { id: true, amount: true },
            }).catch(() => null)
            if (!bt) continue
            if (Math.abs((bt.amount || 0) - dung) < 1) continue

            canSua.push({
                phieu: t.receiptNumber,
                ngay: new Date(t.createdAt).toISOString().slice(0, 10),
                giamPhanTram: t.discount,
                dangGhi: Math.round(bt.amount || 0),
                phaiLa: dung,
                lech: dung - Math.round(bt.amount || 0),
            })
            if (apply) {
                await sp.journalEntry.update({ where: { id: bt.id }, data: { amount: dung } })
                daSua++
            }
        }

        res.json({
            success: true,
            data: {
                cuaHang: store.name,
                soDonGiamPhanTram: dsGiam.length,
                soButToanSai: canSua.length,
                tongLech: canSua.reduce((s, x) => s + x.lech, 0),
                daSua: apply ? daSua : 0,
                cheDo: apply ? 'ĐÃ GHI' : 'chỉ xem trước (thêm apply=true để ghi)',
                viDu: canSua.slice(0, 20),
            },
        })
    } catch (err: any) {
        console.error('fix-percent-discount-journal error:', err)
        res.status(500).json({ success: false, error: err?.message })
    }
})

// POST /api/admin/run-tax-audit — chạy ngay vòng soát thuế tháng trước
router.post('/run-tax-audit', async (_req: Request, res: Response) => {
    try {
        const { chaySoatThueNgay } = await import('../cron/taxAuditCron')
        // Chạy nền: quét mọi cửa hàng có thể lâu hơn giới hạn chờ của HTTP
        chaySoatThueNgay().catch(e => console.error('run-tax-audit lỗi:', e))
        res.json({ success: true, message: 'Đã kích hoạt vòng soát thuế — xem tiến độ trong log' })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message })
    }
})

// POST /api/admin/run-tax-deadline-reminder — chạy ngay vòng nhắc hạn nộp
router.post('/run-tax-deadline-reminder', async (_req: Request, res: Response) => {
    try {
        const { chayNhacHanNopNgay } = await import('../cron/taxDeadlineCron')
        chayNhacHanNopNgay().catch(e => console.error('run-tax-deadline-reminder lỗi:', e))
        res.json({ success: true, message: 'Đã kích hoạt vòng nhắc hạn nộp — xem tiến độ trong log' })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message })
    }
})

/**
 * POST /api/admin/backfill-loyalty?apply=1
 *
 * Tính lại điểm tích luỹ từ lịch sử đơn hàng, bù cho quãng thời gian phép cộng
 * điểm ném lỗi âm thầm (ghi nhầm cột `loyaltyTier` thay vì `tier`).
 *
 * Mặc định CHẠY THỬ — chỉ báo sẽ đổi gì. Thêm ?apply=1 mới ghi thật.
 *
 * Chỉ CỘNG THÊM, không bao giờ trừ: một số khách đã được chỉnh điểm tay, và lấy
 * lại điểm khách đang có là chuyện không thể giải thích ở quầy. Lấy giá trị lớn
 * hơn giữa điểm hiện tại và điểm tính từ lịch sử.
 */
router.post('/backfill-loyalty', async (req: Request, res: Response) => {
    try {
        const ghiThat = String((req.query as any)?.apply || '') === '1'
        const stores = await registryPrisma.store.findMany({ where: { status: 'active' } as any }) as any[]
        const ketQua: any[] = []

        // Tuần tự từng cửa hàng — pool mỗi store rất nhỏ.
        for (const store of stores) {
            const sp: any = getStorePrisma(store.schema)
            try {
                /* Gộp bằng SQL, KHÔNG kéo hết đơn về Node: floor theo TỪNG đơn
                 * (đúng luật "1 điểm mỗi 1.000đ của một đơn"), không phải floor
                 * của tổng — hai cách ra số khác nhau. */
                const rows: any[] = await sp.$queryRawUnsafe(
                    `SELECT t."customerId" AS id,
                            COALESCE(SUM(FLOOR(t.total / 1000)), 0)::int AS diem,
                            COALESCE(SUM(t.total), 0)::float8 AS "tongMua"
                     FROM "Transaction" t
                     WHERE t."customerId" IS NOT NULL
                       AND t.status IN ('completed', 'partial')
                     GROUP BY 1`,
                )
                const theoKhach = new Map<string, number>()
                const muaTheoKhach = new Map<string, number>()
                for (const r of rows) {
                    theoKhach.set(String(r.id), Number(r.diem) || 0)
                    muaTheoKhach.set(String(r.id), Number(r.tongMua) || 0)
                }

                const khach = await sp.customer.findMany({
                    where: { id: { in: [...theoKhach.keys()] } },
                    select: { id: true, name: true, loyaltyPoints: true, tier: true, totalPurchases: true },
                })

                /* Đối chiếu luôn cột totalPurchases với tổng đơn thật. Hạng khách
                 * tính từ cột này, nên nếu nó sai thì hạng cũng sai — và không ai
                 * nhìn ra vì không có chỗ nào đối chiếu. */
                let soLechTongMua = 0
                let tongLech = 0
                const vdLech: any[] = []
                for (const k of khach) {
                    const that = muaTheoKhach.get(String(k.id)) || 0
                    const dangLuu = Number(k.totalPurchases) || 0
                    if (Math.abs(that - dangLuu) < 1000) continue
                    soLechTongMua++
                    tongLech += that - dangLuu
                    if (vdLech.length < 3) vdLech.push({ ten: k.name, dangLuu: Math.round(dangLuu), tinhTuDon: Math.round(that) })
                }

                let soDoi = 0, tongThem = 0
                const vd: any[] = []
                for (const k of khach) {
                    const nen = theoKhach.get(String(k.id)) || 0
                    const dangCo = Number(k.loyaltyPoints) || 0
                    const moi = Math.max(dangCo, nen)

                    const luy = Number(k.totalPurchases) || 0
                    const hang = luy >= 50_000_000 ? 'vip' : luy >= 20_000_000 ? 'gold' : luy >= 5_000_000 ? 'silver' : 'bronze'

                    if (moi === dangCo && hang === k.tier) continue
                    soDoi++
                    tongThem += moi - dangCo
                    if (vd.length < 5) vd.push({ ten: k.name, diemCu: dangCo, diemMoi: moi, hangCu: k.tier, hangMoi: hang })
                    if (ghiThat) {
                        await sp.customer.update({
                            where: { id: k.id },
                            data: { loyaltyPoints: moi, tier: hang },
                        }).catch(() => { })
                    }
                }
                ketQua.push({
                    store: store.name, soKhachCoDon: khach.length, soKhachDoi: soDoi,
                    tongDiemThem: tongThem, viDu: vd,
                    tongMuaLech: { soKhach: soLechTongMua, chenh: Math.round(tongLech), viDu: vdLech },
                })
            } catch (e: any) {
                ketQua.push({ store: store.name, loi: String(e?.message || e).slice(0, 200) })
            }
        }

        res.json({
            success: true,
            chayThat: ghiThat,
            message: ghiThat
                ? 'Đã ghi điểm tích luỹ bù cho các cửa hàng'
                : 'CHẠY THỬ — chưa ghi gì. Thêm ?apply=1 để ghi thật.',
            ketQua,
        })
    } catch (err: any) {
        console.error('backfill-loyalty error:', err)
        res.status(500).json({ success: false, error: err?.message })
    }
})

// POST /api/admin/run-weekly-brief — chạy ngay vòng bản tin đầu tuần
router.post('/run-weekly-brief', async (req: Request, res: Response) => {
    try {
        /* ?dryRun=1 — tính đủ nhưng KHÔNG tạo thông báo, chỉ in ra log. Dùng để
         * kiểm hai phép tính nặng (lịch tiền + đặt hàng) trên dữ liệu THẬT mà
         * không làm phiền cửa hàng nào: chạy trên dữ liệu giả không bắt được lỗi
         * truy vấn. */
        const chayThu = String((req.query as any)?.dryRun || '') === '1'
        const { chayBanTinNgay } = await import('../cron/weeklyBriefCron')
        chayBanTinNgay(chayThu).catch(e => console.error('run-weekly-brief lỗi:', e))
        res.json({
            success: true,
            message: chayThu
                ? 'Đã kích hoạt CHẠY THỬ bản tin (không gửi thông báo) — xem kết quả trong log'
                : 'Đã kích hoạt vòng bản tin đầu tuần — xem tiến độ trong log',
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message })
    }
})

/**
 * GET /api/admin/reconcile-sweep?from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * Soát đối chiếu ba chiều cho TOÀN BỘ cửa hàng và trả về một bảng gọn — để
 * người vận hành nhìn một phát biết cửa hàng nào đang lệch thật, thay vì mở
 * từng cửa hàng một.
 *
 * CHỈ ĐỌC, không ghi gì, không gửi thông báo cho ai. Chạy TUẦN TỰ từng cửa hàng
 * vì mỗi lượt đối chiếu là vài truy vấn nặng — bắn song song cả cụm là cạn pool.
 *
 * Cột `duocKetLuan` quan trọng hơn cột số: `false` nghĩa là THIẾU DỮ LIỆU (chưa
 * nhập sao kê, chưa dùng hoá đơn điện tử trên phần mềm), tuyệt đối không đọc
 * thành "cửa hàng này làm sai".
 */
router.get('/reconcile-sweep', async (req: Request, res: Response) => {
    try {
        const { doiChieuBaChieu } = await import('../lib/revenueReconcile')
        const q = req.query as any
        const hopLe = (s: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))

        let from: string, to: string
        if (hopLe(q.from) && hopLe(q.to)) { from = String(q.from); to = String(q.to) }
        else {
            const nay = new Date(Date.now() + 7 * 3600_000)
            from = new Date(Date.UTC(nay.getUTCFullYear(), nay.getUTCMonth() - 1, 1)).toISOString().slice(0, 10)
            to = new Date(Date.UTC(nay.getUTCFullYear(), nay.getUTCMonth(), 0)).toISOString().slice(0, 10)
        }

        const stores = await registryPrisma.store.findMany({ select: { name: true, schema: true, code: true } }) as any[]
        const bang: any[] = []

        for (const store of stores) {
            try {
                const kq: any = await doiChieuBaChieu(getStorePrisma(store.schema), {
                    from, to,
                    start: new Date(`${from}T00:00:00+07:00`),
                    end: new Date(new Date(`${to}T00:00:00+07:00`).getTime() + 86400_000),
                    nhan: `${from} → ${to}`,
                })
                bang.push({
                    cuaHang: store.name, ma: store.code,
                    doanhThuSo: kq.soSach.tong,
                    soChungTu: kq.soSach.soChungTu,
                    hoaDonDaXuat: kq.hoaDon.tongCoThue,
                    soHoaDon: kq.hoaDon.soHoaDon,
                    /* Cửa hàng KHÔNG dùng hoá đơn điện tử trên phần mềm thì phép
                     * trừ sổ − hoá đơn không có nghĩa. Trả null thay vì con số,
                     * vì một ô ghi "chưa xuất hoá đơn 5,4 tỷ" sẽ bị đọc thành
                     * cáo buộc — trong khi sự thật chỉ là họ phát hành ở nơi
                     * khác. Ai muốn biết vì sao thì nhìn cột duocKetLuan. */
                    tyLeXuatHoaDon: kq.hoaDon.duocKetLuan ? kq.lech.tyLeXuatHoaDon : null,
                    chuaXuatHoaDon: kq.hoaDon.duocKetLuan ? kq.lech.chuaXuatHoaDon : null,
                    hoaDonVuotSo: kq.hoaDon.duocKetLuan ? kq.lech.hoaDonVuotSo : null,
                    tienVaoChuaGiaiTrinh: kq.dongTien.duocKetLuan ? kq.dongTien.chuaGiaiThich : null,
                    chiTienMatLon: kq.chiTienMatLon.danhSach.length,
                    duocKetLuan: {
                        soSach: kq.soSach.duocKetLuan,
                        hoaDon: kq.hoaDon.duocKetLuan,
                        dongTien: kq.dongTien.duocKetLuan,
                    },
                    ruiRo: kq.ruiRo.map((r: any) => ({ ma: r.ma, muc: r.muc, soTien: r.soTien })),
                    chuaDocDuoc: kq.thieu,
                })
            } catch (e: any) {
                /* Một cửa hàng hỏng không được làm hỏng cả bảng — và phải ghi rõ
                 * là LỖI ĐỌC, không được để trống rồi bị hiểu thành "sạch". */
                bang.push({ cuaHang: store.name, ma: store.code, loi: String(e?.message || e).slice(0, 200) })
            }
        }

        res.json({ success: true, data: { ky: { from, to }, soCuaHang: bang.length, bang } })
    } catch (err: any) {
        console.error('GET /admin/reconcile-sweep error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

/**
 * GET /api/admin/reconcile-why?store=CODE&from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * Vì sao một cửa hàng bị báo lệch. Bảng tổng ở /reconcile-sweep chỉ nói CÓ lệch;
 * cái này nói lệch từ đâu ra, để không đi kết luận cửa hàng làm sai trong khi
 * thực ra dữ liệu nằm ở chỗ khác.
 *
 * Trả về: cơ cấu hoá đơn trong kỳ (theo trạng thái, theo loại), bao nhiêu hoá
 * đơn KHÔNG gắn phiếu bán, bao nhiêu gắn vào phiếu KHÔNG TỒN TẠI trong schema
 * này, và cơ cấu phiếu bán theo trạng thái. Kèm vài mẫu để soi tay.
 *
 * CHỈ ĐỌC. Truy vấn tuần tự.
 */
router.get('/reconcile-why', async (req: Request, res: Response) => {
    try {
        const q = req.query as any
        const ma = String(q.store || '').trim()
        if (!ma) return res.status(400).json({ success: false, error: 'Thiếu ?store=<mã cửa hàng>' })
        const hopLe = (s: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))
        if (!hopLe(q.from) || !hopLe(q.to)) return res.status(400).json({ success: false, error: 'Cần ?from & ?to dạng YYYY-MM-DD' })
        const from = String(q.from), to = String(q.to)

        const store: any = await registryPrisma.store.findFirst({ where: { code: ma }, select: { name: true, schema: true, code: true } })
        if (!store) return res.status(404).json({ success: false, error: `Không có cửa hàng mã "${ma}"` })
        const p: any = getStorePrisma(store.schema)

        const start = new Date(`${from}T00:00:00+07:00`)
        const end = new Date(new Date(`${to}T00:00:00+07:00`).getTime() + 86400_000)

        const hoaDon: any[] = await p.eInvoice.findMany({
            where: { invoiceDate: { gte: from, lte: to } },
            select: { id: true, invoiceNumber: true, invoiceDate: true, invoiceType: true, status: true, totalAmount: true, transactionId: true },
        })

        const dem = (ds: any[], khoa: string) => ds.reduce((m: any, x: any) => {
            const k = String(x[khoa] ?? '(trống)')
            m[k] = (m[k] || 0) + 1
            return m
        }, {})
        const tong = (ds: any[]) => Math.round(ds.reduce((s: number, x: any) => s + (Number(x.totalAmount) || 0), 0))

        const coGan = hoaDon.filter(h => h.transactionId)
        const khongGan = hoaDon.filter(h => !h.transactionId)

        // Hoá đơn có gắn phiếu bán — phiếu đó có thật trong schema này không?
        const idPhieu = Array.from(new Set(coGan.map(h => String(h.transactionId))))
        const phieuCo: any[] = idPhieu.length
            ? await p.transaction.findMany({ where: { id: { in: idPhieu } }, select: { id: true, status: true, createdAt: true, total: true } })
            : []
        const boPhieu = new Map(phieuCo.map((t: any) => [String(t.id), t]))
        const ganNhungMat = coGan.filter(h => !boPhieu.has(String(h.transactionId)))
        const ganVaCo = coGan.filter(h => boPhieu.has(String(h.transactionId)))

        /* Phiếu có thật nhưng NGÀY nằm ngoài kỳ → hoá đơn kỳ này của hàng bán kỳ
         * trước. Đây là nguyên nhân lệch rất hay gặp và hoàn toàn hợp lệ. */
        const ngoaiKy = ganVaCo.filter(h => {
            const t = boPhieu.get(String(h.transactionId))
            const d = new Date(t.createdAt).getTime()
            return d < start.getTime() || d >= end.getTime()
        })

        const phieuTrongKy: any[] = await p.transaction.findMany({
            where: { createdAt: { gte: start, lt: end } },
            select: { status: true, total: true },
        })

        res.json({
            success: true,
            data: {
                cuaHang: store.name, ma: store.code, ky: { from, to },
                hoaDon: {
                    soLuong: hoaDon.length,
                    tongTien: tong(hoaDon),
                    theoTrangThai: dem(hoaDon, 'status'),
                    theoLoai: dem(hoaDon, 'invoiceType'),
                    khongGanPhieuBan: { so: khongGan.length, tien: tong(khongGan) },
                    ganPhieuKhongTonTai: { so: ganNhungMat.length, tien: tong(ganNhungMat) },
                    ganPhieuNgoaiKy: { so: ngoaiKy.length, tien: tong(ngoaiKy) },
                    mau: hoaDon.slice(0, 5).map(h => ({
                        so: h.invoiceNumber, ngay: h.invoiceDate, loai: h.invoiceType,
                        trangThai: h.status, tien: Math.round(Number(h.totalAmount) || 0),
                        phieuBan: h.transactionId ? (boPhieu.has(String(h.transactionId)) ? 'có' : 'KHÔNG TỒN TẠI') : 'không gắn',
                    })),
                },
                phieuBanTrongKy: {
                    soLuong: phieuTrongKy.length,
                    theoTrangThai: dem(phieuTrongKy, 'status'),
                    tongTheoTrangThai: phieuTrongKy.reduce((m: any, t: any) => {
                        const k = String(t.status)
                        m[k] = Math.round((m[k] || 0) + (Number(t.total) || 0))
                        return m
                    }, {}),
                },
            },
        })
    } catch (err: any) {
        console.error('GET /admin/reconcile-why error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

/**
 * GET /api/admin/einvoice-error-sweep?from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * Hoá đơn phát hành hỏng của TOÀN BỘ cửa hàng, gom theo nguyên nhân.
 *
 * Hỏng ở đây không phải lỗi kỹ thuật vặt: bán xong mà hoá đơn không ra thì về
 * mặt thuế giống như chưa lập hoá đơn. Trước giờ chúng nằm im trong bảng, không
 * màn hình nào hiện.
 *
 * CHỈ ĐỌC, chạy tuần tự từng cửa hàng.
 */
router.get('/einvoice-error-sweep', async (req: Request, res: Response) => {
    try {
        const q = req.query as any
        const hopLe = (s: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))
        const nay = new Date(Date.now() + 7 * 3600_000)
        const from = hopLe(q.from) ? String(q.from)
            : new Date(Date.UTC(nay.getUTCFullYear(), nay.getUTCMonth() - 2, 1)).toISOString().slice(0, 10)
        const to = hopLe(q.to) ? String(q.to) : nay.toISOString().slice(0, 10)

        const chuanHoa = (s: any) => String(s || '(không ghi lý do)')
            .replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 160)

        const stores = await registryPrisma.store.findMany({ select: { name: true, schema: true, code: true } }) as any[]
        const bang: any[] = []

        for (const store of stores) {
            try {
                const p: any = getStorePrisma(store.schema)
                const ds: any[] = await p.eInvoice.findMany({
                    where: { invoiceDate: { gte: from, lte: to }, status: 'ERROR' },
                    select: { invoiceDate: true, totalAmount: true, errorMessage: true },
                    take: 3000,
                })
                if (ds.length === 0) { bang.push({ cuaHang: store.name, ma: store.code, so: 0, tien: 0, nguyenNhan: [] }); continue }
                const nhom = new Map<string, { so: number; tien: number }>()
                for (const h of ds) {
                    const k = chuanHoa(h.errorMessage)
                    const o = nhom.get(k) || { so: 0, tien: 0 }
                    o.so++; o.tien += Number(h.totalAmount) || 0
                    nhom.set(k, o)
                }
                bang.push({
                    cuaHang: store.name, ma: store.code,
                    so: ds.length,
                    tien: Math.round(ds.reduce((s, h) => s + (Number(h.totalAmount) || 0), 0)),
                    nguyenNhan: Array.from(nhom.entries())
                        .map(([lyDo, v]) => ({ lyDo, so: v.so, tien: Math.round(v.tien) }))
                        .sort((a, b) => b.so - a.so).slice(0, 6),
                })
            } catch (e: any) {
                bang.push({ cuaHang: store.name, ma: store.code, loi: String(e?.message || e).slice(0, 200) })
            }
        }

        const tong = bang.filter(b => !b.loi).reduce((s, b) => s + b.so, 0)
        res.json({ success: true, data: { ky: { from, to }, tongSoHoaDonHong: tong, bang } })
    } catch (err: any) {
        console.error('GET /admin/einvoice-error-sweep error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

/**
 * POST /api/admin/einvoice-fkey-repair?store=CODE&from&to&apply=1
 *
 * Ghi bù hàng loạt cho hoá đơn kẹt ở trạng thái ERROR vì "Fkey đã được sử dụng".
 *
 * Câu đó nghĩa là hoá đơn ĐÃ phát hành thành công bên VNPT — lần gửi trước tới
 * đích nhưng phản hồi không về. Bản vá ở tầng phát hành chỉ cứu được các lần
 * SẮP TỚI; những tờ đã kẹt vẫn nằm im và mọi báo cáo vẫn thiếu chúng.
 *
 * MẶC ĐỊNH CHẠY THỬ, KHÔNG GHI GÌ. Phải truyền apply=1 mới thật sự cập nhật.
 * Đây là ghi vào sổ hoá đơn — thứ không có nút hoàn tác — nên phải nhìn kết quả
 * chạy thử trước rồi mới quyết định.
 *
 * Chỉ điền phần CÒN TRỐNG (số hoá đơn, mã tra cứu) và chỉ chuyển sang SENT khi
 * VNPT xác nhận cơ quan thuế đã cấp mã. Không ghi đè dữ liệu đang có.
 */
router.post('/einvoice-fkey-repair', async (req: Request, res: Response) => {
    try {
        const q = req.query as any
        const ma = String(q.store || '').trim()
        if (!ma) return res.status(400).json({ success: false, error: 'Thiếu ?store=<mã cửa hàng>' })
        const apply = String(q.apply || '') === '1'
        const hopLe = (s: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))
        const nay = new Date(Date.now() + 7 * 3600_000)
        const from = hopLe(q.from) ? String(q.from)
            : new Date(Date.UTC(nay.getUTCFullYear(), nay.getUTCMonth() - 3, 1)).toISOString().slice(0, 10)
        const to = hopLe(q.to) ? String(q.to) : nay.toISOString().slice(0, 10)
        const tran = Math.min(300, Math.max(1, Number(q.limit) || 200))

        const store: any = await registryPrisma.store.findFirst({ where: { code: ma }, select: { name: true, schema: true, code: true } })
        if (!store) return res.status(404).json({ success: false, error: `Không có cửa hàng mã "${ma}"` })
        const prisma: any = getStorePrisma(store.schema)

        const { getActiveConfig } = await import('./einvoice')
        const cfgRow: any = await getActiveConfig(prisma).catch(() => null)
        if (!cfgRow) return res.status(400).json({ success: false, error: 'Cửa hàng chưa cấu hình nhà cung cấp hoá đơn điện tử' })

        const { VnptProvider, fkeyCuaBanGhi } = await import('../services/einvoice/vnpt')
        const vnpt: any = new (VnptProvider as any)()

        const ds: any[] = await prisma.eInvoice.findMany({
            where: { invoiceDate: { gte: from, lte: to }, status: 'ERROR' },
            select: {
                id: true, invoiceDate: true, totalAmount: true, errorMessage: true, transactionId: true,
                invoiceNumber: true, lookupCode: true, invoiceType: true,
                adjustsInvoiceId: true, replacesInvoiceId: true,
            },
            orderBy: { invoiceDate: 'asc' },
            take: tran,
        })
        const ungVien = ds.filter(h => /fkey/i.test(String(h.errorMessage || '')) && /đã được sử dụng|already/i.test(String(h.errorMessage || '')))

        const ketQua: any[] = []
        let suaDuoc = 0, khongThay = 0
        for (const h of ungVien) {
            const fkey = fkeyCuaBanGhi(h)
            let kq: any
            try { kq = await vnpt.findByFkey(cfgRow, fkey) } catch (e: any) { kq = { found: false, loi: String(e?.message || e) } }

            if (!kq?.found || !kq.invoiceNumber) {
                khongThay++
                ketQua.push({ id: h.id, ngay: h.invoiceDate, tien: Math.round(Number(h.totalAmount) || 0), fkey, ketQua: 'VNPT không trả về hoá đơn' })
                continue
            }
            const data: any = {}
            if (kq.invoiceNumber && !h.invoiceNumber) data.invoiceNumber = kq.invoiceNumber
            if (kq.lookupCode && !h.lookupCode) data.lookupCode = kq.lookupCode
            if (kq.sent) { data.status = 'SENT'; data.sentAt = new Date(); data.errorMessage = null }

            if (apply && Object.keys(data).length) {
                await prisma.eInvoice.update({ where: { id: h.id }, data }).catch(() => { })
            }
            suaDuoc++
            ketQua.push({
                id: h.id, ngay: h.invoiceDate, tien: Math.round(Number(h.totalAmount) || 0), fkey,
                soHoaDon: kq.invoiceNumber, maCQT: kq.lookupCode || null, daGuiCQT: !!kq.sent,
                seCapNhat: Object.keys(data),
                ketQua: apply ? 'đã ghi' : 'sẽ ghi (chạy thử)',
            })
        }

        res.json({
            success: true,
            data: {
                cuaHang: store.name, ma: store.code, ky: { from, to },
                chayThat: apply,
                soHoaDonLoi: ds.length,
                soUngVienTrungFkey: ungVien.length,
                traRaHoaDon: suaDuoc,
                khongTraRa: khongThay,
                chiTiet: ketQua.slice(0, 100),
                ghiChu: apply
                    ? 'Đã ghi bù. Chạy lại báo cáo hoá đơn hỏng để xác nhận.'
                    : 'ĐANG CHẠY THỬ — chưa ghi gì. Xem kỹ rồi thêm apply=1 nếu đồng ý.',
            },
        })
    } catch (err: any) {
        console.error('POST /admin/einvoice-fkey-repair error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

/**
 * GET /api/admin/opportunity-probe?store=CODE&from&to
 *
 * Chạy cỗ máy CƠ HỘI TĂNG TRƯỞNG trên dữ liệu THẬT của một cửa hàng và trả về
 * bản tóm tắt gọn, không kèm bảng chi tiết dài.
 *
 * Vì sao cần: cỗ máy đó có 48 ca test nhưng toàn trên dữ liệu mẫu do chính mình
 * dựng. Dữ liệu mẫu chỉ chứa những tình huống mình NGHĨ RA — hai lỗi nặng nhất
 * hôm nay (doanh thu biến mất vì phép trừ, hoá đơn kẹt vì trùng khoá) đều lọt
 * qua hàng chục ca test và chỉ lộ ra khi chạm dữ liệu thật.
 *
 * CHỈ ĐỌC.
 */
router.get('/opportunity-probe', async (req: Request, res: Response) => {
    try {
        const { coHoiTangTruong } = await import('../lib/growthOpportunity')
        const q = req.query as any
        const ma = String(q.store || '').trim()
        if (!ma) return res.status(400).json({ success: false, error: 'Thiếu ?store=<mã cửa hàng>' })
        const store: any = await registryPrisma.store.findFirst({ where: { code: ma }, select: { name: true, schema: true, code: true } })
        if (!store) return res.status(404).json({ success: false, error: `Không có cửa hàng mã "${ma}"` })

        const hopLe = (s: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))
        const den = hopLe(q.to) ? new Date(`${q.to}T23:59:59+07:00`) : new Date()
        const tu = hopLe(q.from) ? new Date(`${q.from}T00:00:00+07:00`) : new Date(den.getTime() - 90 * 86400_000)
        const nhan = (d: Date) => new Date(d.getTime() + 7 * 3600_000).toISOString().slice(0, 10)

        const t0 = Date.now()
        const kq: any = await coHoiTangTruong(getStorePrisma(store.schema), { tu, den, moTa: `${nhan(tu)} → ${nhan(den)}` })
        const giay = Math.round((Date.now() - t0) / 100) / 10

        res.json({
            success: true,
            data: {
                cuaHang: store.name, ma: store.code, ky: kq.ky, chayHet: `${giay}s`,
                quyMo: kq.quyMo,
                siLe: { duocKetLuan: kq.siLe.duocKetLuan, lyDo: kq.siLe.lyDo, nguongSi: kq.siLe.nguongSi, nhom: kq.siLe.nhom },
                banKem: {
                    duocKetLuan: kq.banKem.duocKetLuan, lyDo: kq.banKem.lyDo,
                    soDonNhieuMon: kq.banKem.soDonNhieuMon, tyLeDonNhieuMon: kq.banKem.tyLeDonNhieuMon,
                    soCap: kq.banKem.cap.length,
                    top3: kq.banKem.cap.slice(0, 3).map((c: any) => ({ a: c.tenA, b: c.tenB, lift: c.lift, doi: c.soDonCoCa2, tiemNang: c.tiemNangLoiNhuan })),
                },
                tapTrung: {
                    duocKetLuan: kq.tapTrung.duocKetLuan, lyDo: kq.tapTrung.lyDo,
                    soMaHang: kq.tapTrung.soMaHang, soMaTao80: kq.tapTrung.soMaTao80LaiSuat,
                    tyLeMaTao80: kq.tapTrung.tyLeMaTao80, hhi: kq.tapTrung.hhiHang,
                    topKhachChiemTyLe: kq.tapTrung.topKhachChiemTyLe, soCanhBao: kq.tapTrung.canhBao.length,
                },
                muaVu: {
                    duocKetLuan: kq.muaVu.duocKetLuan, lyDo: kq.muaVu.lyDo,
                    gioVang: kq.muaVu.gioVang, ngayVang: kq.muaVu.ngayVang,
                    xuHuong: kq.muaVu.xuHuong, soMatHangTheoMua: kq.muaVu.matHangTheoMua.length,
                    gioCoBan: kq.muaVu.theoGio.map((g: any) => g.gio),
                },
                doNhayGia: {
                    duocKetLuan: kq.doNhayGia.duocKetLuan, lyDo: kq.doNhayGia.lyDo,
                    soMaDaXet: kq.doNhayGia.soMaDaXet, soMaDoDuoc: kq.doNhayGia.soMaDoDuoc,
                    top3: kq.doNhayGia.matHang.slice(0, 3).map((m: any) => ({
                        ten: m.ten, doCoGian: m.doCoGian, doTinCay: m.doTinCay, nhay: m.nhay, tang5: m.tang5,
                    })),
                },
                khuyenNghi: kq.khuyenNghi.map((k: any) => ({ ma: k.ma, tieuDe: k.tieuDe, uocTinh: k.uocTinh })),
                ghiChu: kq.ghiChu, thieu: kq.thieu,
            },
        })
    } catch (err: any) {
        console.error('GET /admin/opportunity-probe error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

/**
 * GET /api/admin/engine-probe?store=CODE
 *
 * Chạy hai cỗ máy ĐIỂM ĐẶT HÀNG và LỊCH TIỀN TỚI trên dữ liệu THẬT, trả bản tóm
 * tắt gọn. Cùng lý do với opportunity-probe: cả hai đều mới, đều có test đầy đủ
 * trên dữ liệu mẫu, và đều CHƯA từng chạm dữ liệu thật.
 *
 * Hôm nay đã ba lần dữ liệu thật lộ ra lỗi mà hàng chục ca test không thấy —
 * dữ liệu mẫu chỉ chứa những tình huống mình nghĩ ra được.
 *
 * CHỈ ĐỌC.
 */
router.get('/engine-probe', async (req: Request, res: Response) => {
    try {
        const q = req.query as any
        const ma = String(q.store || '').trim()
        if (!ma) return res.status(400).json({ success: false, error: 'Thiếu ?store=<mã cửa hàng>' })
        const store: any = await registryPrisma.store.findFirst({ where: { code: ma }, select: { name: true, schema: true, code: true } })
        if (!store) return res.status(404).json({ success: false, error: `Không có cửa hàng mã "${ma}"` })
        const prisma = getStorePrisma(store.schema)

        const { keHoachDatHang } = await import('../lib/reorderPlan')
        const { duBaoDongTien } = await import('../lib/cashForecast')

        const t1 = Date.now()
        let datHang: any = null, loiDatHang: string | null = null
        try { datHang = await keHoachDatHang(prisma, { soMaToiDa: 5 }) }
        catch (e: any) { loiDatHang = String(e?.message || e).slice(0, 300) }
        const giay1 = Math.round((Date.now() - t1) / 100) / 10

        const t2 = Date.now()
        let tien: any = null, loiTien: string | null = null
        try { tien = await duBaoDongTien(prisma, {}) }
        catch (e: any) { loiTien = String(e?.message || e).slice(0, 300) }
        const giay2 = Math.round((Date.now() - t2) / 100) / 10

        res.json({
            success: true,
            data: {
                cuaHang: store.name, ma: store.code,
                datHang: loiDatHang ? { loi: loiDatHang } : {
                    chayHet: `${giay1}s`,
                    ky: datHang?.ky, thamSo: datHang?.thamSo, tomTat: datHang?.tomTat,
                    thieuChinh: datHang?.thieuChinh,
                    /* Phải trả cả ghiChu/thieu: chính những dòng này nói ra giới
                     * hạn của con số. Probe mà cắt chúng đi thì lúc soi kết quả
                     * sẽ tưởng engine im lặng, rồi đi sửa nhầm chỗ. */
                    ghiChu: datHang?.ghiChu,
                    thieu: datHang?.thieu,
                    mauHetHang: (datHang?.hetHang || []).slice(0, 3),
                    mauCanDat: (datHang?.canDat || []).slice(0, 3),
                },
                dongTien: loiTien ? { loi: loiTien } : { chayHet: `${giay2}s`, ...tien },
                truyVetMaAmSau: await (async () => {
                    /* Truy vết đúng mã âm sâu nhất: đây là công cụ người dùng mở
                     * để hiểu tồn âm, nên phải soi trên dữ liệu thật xem dòng
                     * thời gian có xếp đúng theo ngày nghiệp vụ không. */
                    try {
                        const sp = await prisma.product.findFirst({
                            where: { stock: { lt: 0 } }, orderBy: { stock: 'asc' },
                            select: { id: true, sku: true, name: true, stock: true },
                        })
                        if (!sp) return { khong: 'không có mã nào tồn âm' }
                        const { truyVetTonKho } = await import('../lib/stockTrace')
                        const tv: any = await truyVetTonKho(prisma, String(sp.id), { soBuocToiDa: 400 })
                        const ngay = (tv.buoc || []).map((b: any) => String(b.ngay).slice(0, 10))
                        const tangDan = ngay.every((v: string, i: number) => i === 0 || v >= ngay[i - 1])
                        return {
                            sku: sp.sku, ton: sp.stock, soBuoc: tv.soBuoc,
                            xepTangDanTheoNgay: tangDan,
                            ngayDau: ngay[0] ?? null, ngayCuoi: ngay[ngay.length - 1] ?? null,
                            khopSo: tv.khopSo, lech: tv.lech,
                            buocDauTienAm: tv.buocDauTienAm
                                ? { ngay: tv.buocDauTienAm.ngay, conLai: tv.buocDauTienAm.conLai, chungTu: tv.buocDauTienAm.chungTu }
                                : null,
                        }
                    } catch (e: any) {
                        return { loi: String(e?.message || e).slice(0, 300) }
                    }
                })(),
                dauVetThoiGian: await (async () => {
                    /* "Cửa hàng mới 31 ngày" và "dữ liệu được nhập vào 31 ngày
                     * trước" cho ra cùng một MIN(createdAt) nhưng ý nghĩa ngược
                     * nhau. kiotvietSync ghi transactionDate = ngày bán thật,
                     * còn createdAt là lúc chạy nhập. Phải đo mới biết. */
                    try {
                        const r: any[] = await prisma.$queryRawUnsafe(
                            `SELECT COUNT(*)::int AS tong,
                                    COUNT("transactionDate")::int AS "coNgayBan",
                                    MIN("createdAt") AS "taoMin", MAX("createdAt") AS "taoMax",
                                    MIN("transactionDate") AS "banMin", MAX("transactionDate") AS "banMax",
                                    COUNT(DISTINCT ("createdAt" + interval '7 hours')::date)::int AS "soNgayTao",
                                    COUNT(DISTINCT ("transactionDate" + interval '7 hours')::date)::int AS "soNgayBan"
                             FROM "Transaction"
                             WHERE status IN ('completed', 'partial')`)
                        const x = r?.[0] || {}
                        const d = (v: any) => v ? new Date(v).toISOString().slice(0, 10) : null
                        /* Lệch giữa hai cách cắt kỳ, theo từng tháng. Đây là con
                         * số quyết định có nên đổi cách cắt kỳ ở mảng thuế hay
                         * không — đổi là thay đổi doanh thu đã kê khai, nên phải
                         * đo chứ không suy. */
                        const theoThang: any[] = await prisma.$queryRawUnsafe(
                            `SELECT thang,
                                    SUM(CASE WHEN nguon = 'tao' THEN tien ELSE 0 END)::float8 AS "theoNgayTao",
                                    SUM(CASE WHEN nguon = 'ban' THEN tien ELSE 0 END)::float8 AS "theoNgayBan"
                             FROM (
                                 SELECT to_char("createdAt" + interval '7 hours', 'YYYY-MM') AS thang,
                                        'tao' AS nguon, total AS tien
                                 FROM "Transaction" WHERE status IN ('completed','partial')
                                 UNION ALL
                                 SELECT to_char(COALESCE("transactionDate","createdAt") + interval '7 hours', 'YYYY-MM') AS thang,
                                        'ban' AS nguon, total AS tien
                                 FROM "Transaction" WHERE status IN ('completed','partial')
                             ) z
                             GROUP BY thang ORDER BY thang`)
                        /* Lịch sử NHẬP HÀNG có được nhập vào cùng độ dài với
                         * lịch sử bán không? Nếu bán có 5 tháng mà nhập chỉ có
                         * 1 tháng thì tồn âm và "bán vượt hoá đơn vào" là hệ
                         * quả tất yếu của dữ liệu, không phải bằng chứng mua
                         * hàng trôi nổi. */
                        const pn: any[] = await prisma.$queryRawUnsafe(
                            `SELECT COUNT(*)::int AS tong,
                                    COUNT("transactionDate")::int AS "coNgayHd",
                                    MIN(COALESCE("transactionDate","createdAt")) AS "somNhat",
                                    MAX(COALESCE("transactionDate","createdAt")) AS "muonNhat",
                                    COALESCE(SUM("totalCost"),0)::float8 AS tien
                               FROM "ImportReceipt" WHERE status <> 'cancelled'`)
                        const y = pn?.[0] || {}
                        return {
                            phieuNhap: {
                                tong: y.tong, soCoNgayHoaDon: y.coNgayHd,
                                tu: d(y.somNhat), den: d(y.muonNhat),
                                tongTien: Math.round(Number(y.tien) || 0),
                            },
                            tongGiaoDich: x.tong, soCoNgayBan: x.coNgayBan,
                            ngayTao: { tu: d(x.taoMin), den: d(x.taoMax), soNgayKhacNhau: x.soNgayTao },
                            ngayBan: { tu: d(x.banMin), den: d(x.banMax), soNgayKhacNhau: x.soNgayBan },
                            lechTheoThang: theoThang.map((m: any) => ({
                                thang: m.thang,
                                theoNgayTao: Math.round(Number(m.theoNgayTao) || 0),
                                theoNgayBan: Math.round(Number(m.theoNgayBan) || 0),
                                lech: Math.round((Number(m.theoNgayTao) || 0) - (Number(m.theoNgayBan) || 0)),
                            })),
                        }
                    } catch (e: any) {
                        return { loi: String(e?.message || e).slice(0, 300) }
                    }
                })(),
                soatThue: await (async () => {
                    /* Bộ soát sẵn sàng thanh tra là cỗ máy nói nặng nhất trong cả
                     * phần mềm — nó chấm điểm và ước tính tiền phạt. Cửa hàng
                     * chưa có dữ liệu mà bị chấm điểm thấp kèm số tiền phạt là
                     * doạ người chưa làm gì sai. */
                    try {
                        const { kiemTraThue } = await import('../lib/taxAudit')
                        const nay3 = new Date(Date.now() + 7 * 3600_000)
                        const y = nay3.getUTCFullYear()
                        const m = nay3.getUTCMonth() + 1
                        const p2 = (n: number) => String(n).padStart(2, '0')
                        const cuoi = new Date(Date.UTC(y, m, 0)).getUTCDate()
                        const from3 = `${y}-${p2(m)}-01`
                        const to3 = `${y}-${p2(m)}-${p2(cuoi)}`
                        const k: any = await kiemTraThue(prisma, {
                            from: from3, to: to3,
                            start: new Date(`${from3}T00:00:00.000Z`),
                            end: new Date(new Date(`${to3}T23:59:59.999Z`).getTime() + 7 * 3600_000),
                            maKy: `${y}-${p2(m)}`, nhan: `tháng ${m}/${y}`,
                        })
                        return {
                            ky: k.ky, diem: k.diem, xepLoai: k.xepLoai,
                            soCanhBao: (k.canhBao || []).length,
                            canhBaoNang: (k.canhBao || []).filter((c: any) => c.muc === 'cao').map((c: any) => c.code),
                            chiTietNang: (k.canhBao || []).filter((c: any) => c.muc === 'cao').map((c: any) => ({
                                code: c.code, tieuDe: c.tieuDe, tienRuiRo: c.tienRuiRo,
                                chiTiet: String(c.chiTiet || '').slice(0, 400),
                            })),
                            uocTinhPhat: k.uocTinhPhat?.tong ?? null,
                            doanhThu: k.doanhThu,
                        }
                    } catch (e: any) {
                        return { loi: String(e?.message || e).slice(0, 300) }
                    }
                })(),
                sucKhoe: await (async () => {
                    try {
                        const { sucKhoeDuLieu } = await import('../lib/dataHealth')
                        const nay2 = new Date(Date.now() + 7 * 3600_000)
                        const to2 = nay2.toISOString().slice(0, 10)
                        const from2 = new Date(nay2.getTime() - 90 * 86400_000).toISOString().slice(0, 10)
                        return await sucKhoeDuLieu(prisma, {
                            from: from2, to: to2,
                            start: new Date(`${from2}T00:00:00+07:00`),
                            end: new Date(new Date(`${to2}T00:00:00+07:00`).getTime() + 86400_000),
                        })
                    } catch (e: any) {
                        return { loi: String(e?.message || e).slice(0, 300) }
                    }
                })(),
                hkd: await (async () => {
                    /* Chuyển đổi hộ kinh doanh 2026 — cỗ máy nói những câu rất
                     * nặng ("sang năm bạn nộp bao nhiêu"), càng phải soi trên số
                     * thật trước khi tin. */
                    try {
                        const { tinhChuyenDoiHKD } = await import('../lib/hkdTransition')
                        const den2 = new Date()
                        const tu2 = new Date(den2.getTime() - 365 * 86400_000)
                        const t3 = Date.now()
                        const k: any = await tinhChuyenDoiHKD(prisma, { tu: tu2, den: den2 })
                        return {
                            chayHet: `${Math.round((Date.now() - t3) / 100) / 10}s`,
                            ...k,
                            // Danh sách việc phải làm có thể rất dài — chỉ lấy mẫu
                            viecPhaiLam: Array.isArray(k?.viecPhaiLam) ? k.viecPhaiLam.slice(0, 4) : k?.viecPhaiLam,
                        }
                    } catch (e: any) {
                        return { loi: String(e?.message || e).slice(0, 300) }
                    }
                })(),
            },
        })
    } catch (err: any) {
        console.error('GET /admin/engine-probe error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

/**
 * GET /api/admin/dup-invoice-sweep?months=12
 *
 * Tìm những phiếu nhập ĐÃ trùng số hoá đơn cùng một nhà cung cấp.
 *
 * Chốt chặn vừa thêm chỉ ngăn phiếu SẮP nhập. Những cặp đã trùng sẵn thì vẫn
 * đang khai trùng thuế GTGT được khấu trừ và trùng chi phí được trừ — đó là rủi
 * ro đang chạy, không phải rủi ro tương lai.
 *
 * CHỈ ĐỌC. Chạy tuần tự từng cửa hàng.
 */
router.get('/dup-invoice-sweep', async (req: Request, res: Response) => {
    try {
        const thang = Math.max(1, Math.min(36, Number((req.query as any)?.months) || 12))
        const tu = new Date(Date.now() - thang * 30 * 86400_000)

        const stores = await registryPrisma.store.findMany({ select: { name: true, schema: true, code: true } }) as any[]
        const bang: any[] = []

        for (const store of stores) {
            try {
                const p: any = getStorePrisma(store.schema)
                const ds: any[] = await p.importReceipt.findMany({
                    where: {
                        createdAt: { gte: tu },
                        status: { not: 'cancelled' },
                        vatInvoiceNo: { not: null },
                    },
                    select: {
                        id: true, code: true, vatInvoiceNo: true, supplierId: true, supplierName: true,
                        totalCost: true, vatAmount: true, createdAt: true, transactionDate: true,
                    },
                    orderBy: { createdAt: 'asc' },
                    take: 5000,
                })

                const trung = gomPhieuNhapTrung(ds)
                bang.push({
                    cuaHang: store.name, ma: store.code,
                    soPhieuXet: ds.length,
                    soCapTrung: trung.length,
                    /* Tiền khai trùng = tổng của các phiếu THỪA (bỏ phiếu đầu
                     * tiên trong mỗi nhóm — đó mới là phiếu thật). */
                    vatKhaiTrung: Math.round(trung.reduce((s, v) =>
                        s + v.slice(1).reduce((s2: number, r: any) => s2 + (Number(r.vatAmount) || 0), 0), 0)),
                    chiPhiKhaiTrung: Math.round(trung.reduce((s, v) =>
                        s + v.slice(1).reduce((s2: number, r: any) => s2 + (Number(r.totalCost) || 0), 0), 0)),
                    /* Kèm HÀNG HOÁ của các phiếu thừa: mỗi phiếu nhập cộng tồn
                     * kho, nên biết mã nào đang thừa bao nhiêu mới quyết được có
                     * huỷ hay không — và huỷ xong phải soát lại đúng những mã đó.
                     * Chỉ tra hàng cho các phiếu THỪA (bỏ phiếu đầu mỗi nhóm). */
                    mau: await (async () => {
                        const ra: any[] = []
                        for (const v of trung.slice(0, 5)) {
                            const idThua = v.slice(1).map((r: any) => r.id)
                            let hang: any[] = []
                            if (idThua.length) {
                                hang = await p.importReceiptItem.findMany({
                                    where: { receiptId: { in: idThua } },
                                    select: { productName: true, productSku: true, quantity: true, total: true },
                                    take: 40,
                                }).catch(() => [])
                            }
                            ra.push({
                                nhaCungCap: v[0].supplierName || v[0].supplierId,
                                soHoaDon: v[0].vatInvoiceNo,
                                phieu: v.map((r: any, i: number) => ({
                                    code: r.code,
                                    tien: Math.round(Number(r.totalCost) || 0),
                                    ngay: new Date(r.createdAt).toISOString().slice(0, 10),
                                    laPhieuGoc: i === 0,
                                })),
                                hangThuaTon: hang.map((it: any) => ({
                                    ten: it.productName, sku: it.productSku,
                                    soLuongThua: Number(it.quantity) || 0,
                                    tien: Math.round(Number(it.total) || 0),
                                })),
                            })
                        }
                        return ra
                    })(),
                })
            } catch (e: any) {
                bang.push({ cuaHang: store.name, ma: store.code, loi: String(e?.message || e).slice(0, 200) })
            }
        }

        const tong = bang.filter(b => !b.loi).reduce((s, b) => s + b.soCapTrung, 0)
        res.json({ success: true, data: { soThang: thang, tongSoCapTrung: tong, bang } })
    } catch (err: any) {
        console.error('GET /admin/dup-invoice-sweep error:', err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

// POST /api/admin/run-reconcile — chạy ngay vòng đối chiếu ba chiều tháng trước
router.post('/run-reconcile', async (req: Request, res: Response) => {
    try {
        // ?dryRun=1 — tính đủ trên dữ liệu thật nhưng không tạo thông báo nào.
        const chayThu = String((req.query as any)?.dryRun || '') === '1'
        const { chayDoiChieuNgay } = await import('../cron/reconcileCron')
        chayDoiChieuNgay(chayThu).catch(e => console.error('run-reconcile lỗi:', e))
        res.json({
            success: true,
            message: chayThu
                ? 'Đã kích hoạt CHẠY THỬ đối chiếu (không gửi thông báo) — xem kết quả trong log'
                : 'Đã kích hoạt vòng đối chiếu ba chiều — xem tiến độ trong log',
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message })
    }
})

// ════════════════════════════════════════════════════════════════════════════
// SỨC KHOẺ TOÀN HỆ THỐNG — một chỗ nhìn ra cửa hàng nào đang có vấn đề
// ════════════════════════════════════════════════════════════════════════════
/**
 * Ngày 15/08/2026 HUTI mất đơn nguyên ngày mà không ai biết, tới khi chủ shop
 * tự phát hiện. Người quản trị 9 cửa hàng KHÔNG có chỗ nào nhìn ra điều đó:
 * tám thẻ hiện có đều là cấu hình và vận hành, không thẻ nào trả lời "cửa hàng
 * nào đang hỏng". Muốn biết thì phải mở từng cửa hàng một.
 *
 * Endpoint này chạy cỗ máy `sucKhoeDuLieu` cho mọi cửa hàng rồi gom lại.
 *
 * TUẦN TỰ QUA TỪNG CỬA HÀNG, không Promise.all: mỗi cửa hàng đã tốn vài truy
 * vấn, bắn song song 9 cửa hàng là cạn pool đúng lúc người ta đang bán hàng —
 * xem [[prisma-pool-promiseall-trap]]. Chậm hơn nhưng đây là màn hình quản
 * trị, mở vài lần một ngày.
 *
 * ĐỆM 3 PHÚT vì cùng lý do: mở đi mở lại thẻ không được phép nện vào pool của
 * 9 cửa hàng đang bán. Thêm `?moi=1` để ép chạy lại khi đang xử lý sự cố.
 */
/* `soNgay` PHẢI nằm trong khoá đệm. Bản đầu chỉ xét thời hạn, nên đổi bộ lọc
 * kỳ trong vòng 3 phút là nhận lại số liệu của kỳ CŨ — mọi con số bên trong
 * (kể cả "đơn sàn chưa vào sổ") thuộc kỳ khác hẳn cái người dùng đang chọn. */
type DemSucKhoe = { luc: number; soNgay: number; du: any }
let demSucKhoeHeThong: DemSucKhoe | null = null
const TTL_SUC_KHOE = 3 * 60_000

// ════════════════════════════════════════════════════════════════════════════
// TRUNG TÂM LỖI — prod đang hỏng chỗ nào, gom thành nhóm đọc được
// ════════════════════════════════════════════════════════════════════════════
/**
 * GET /admin/errors?gio=6 — lỗi production trong N giờ gần nhất.
 *
 * Ngày 15/08/2026 tôi phải chạy `gcloud logging read` hàng chục lần mới trả lời
 * được "hệ thống đang hỏng gì" — người quản trị không có cửa đó, nên thực tế
 * không ai biết cho tới khi khách phàn nàn.
 *
 * GIÁ TRỊ NẰM Ở CHỖ GOM NHÓM, không phải ở việc hiện log thô. 500 dòng
 * "Timed out fetching a new connection" là MỘT vấn đề, không phải 500 vấn đề;
 * đổ nguyên log ra màn hình thì vẫn không ai đọc. Chuẩn hoá chữ ký (bỏ id, số,
 * ngày giờ) rồi đếm — đúng thao tác tay đã dùng cả ngày hôm nay.
 *
 * Đọc Cloud Logging bằng ADC của service account Cloud Run (đang có
 * roles/editor). Không có quyền / gọi hỏng thì nói THẲNG là không đọc được,
 * tuyệt đối không trả mảng rỗng — "không đọc được" mà hiện thành "không có
 * lỗi" là trấn an sai, đúng thứ tệ nhất với một màn hình giám sát.
 */
type DemLoi = { luc: number; gio: number; du: any }
let demLoi: DemLoi | null = null
const TTL_LOI = 2 * 60_000

router.get('/errors', async (req: Request, res: Response) => {
    try {
        const gio = Math.min(72, Math.max(1, Number(req.query.gio) || 6))
        const epMoi = String(req.query.moi || '') === '1'
        if (!epMoi && demLoi && demLoi.gio === gio && Date.now() - demLoi.luc < TTL_LOI) {
            res.json({ success: true, data: { ...demLoi.du, tuDem: true } }); return
        }

        const { GoogleAuth } = await import('google-auth-library').catch(() => ({ GoogleAuth: null }))
        if (!GoogleAuth) {
            res.json({ success: true, data: { docDuoc: false, viSao: 'Không nạp được google-auth-library' } }); return
        }
        const auth = new (GoogleAuth as any)({ scopes: ['https://www.googleapis.com/auth/logging.read'] })
        const client = await auth.getClient()
        const token = await client.getAccessToken()
        const accessToken = token?.token || token

        // Khai tại chỗ: hai hằng này là biến cục bộ của route thống kê Cloud Run
        const PROJECT_ID = process.env.GOOGLE_CLOUD_PROJECT_ID || 'kengi-tech'
        const SERVICE_NAME = process.env.CLOUD_RUN_SERVICE_NAME || 'kengi-tech-api'

        const tu = new Date(Date.now() - gio * 3600_000).toISOString()
        const loc = `resource.type="cloud_run_revision" AND resource.labels.service_name="${SERVICE_NAME}"`
            + ` AND timestamp>="${tu}" AND (severity>=ERROR OR httpRequest.status>=500)`

        const r: any = await fetch('https://logging.googleapis.com/v2/entries:list', {
            method: 'POST',
            headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                resourceNames: [`projects/${PROJECT_ID}`],
                filter: loc,
                orderBy: 'timestamp desc',
                pageSize: 1000,
            }),
        }).then(x => x.json()).catch((e: any) => ({ _loi: String(e?.message || e) }))

        if (r?._loi || r?.error) {
            res.json({
                success: true,
                data: {
                    docDuoc: false,
                    viSao: String(r?.error?.message || r?._loi || 'Cloud Logging trả lỗi').slice(0, 300),
                },
            })
            return
        }

        const dong: any[] = Array.isArray(r?.entries) ? r.entries : []
        const { gomLoi } = await import('../lib/gomLoi')
        const { nhom, duongLoi, so5xx } = gomLoi(dong)

        const ds = nhom.slice(0, 30)
        const du = {
            docDuoc: true,
            ky: { gio, tu },
            /* `chamTran` = đã lấy đủ 1000 dòng, tức CÒN NỮA mà không đọc hết.
             * Không nói ra thì con số hiện trên màn hình trông như tổng số thật. */
            soDongDoc: dong.length,
            chamTran: dong.length >= 1000,
            soNhom: nhom.length,
            so5xx,
            duongLoi: duongLoi.slice(0, 12),
            nhom: ds,
            chayLuc: new Date().toISOString(),
        }
        demLoi = { luc: Date.now(), gio, du }
        res.json({ success: true, data: { ...du, tuDem: false } })
    } catch (e: any) {
        res.status(500).json({ success: false, error: String(e?.message || e) })
    }
})

/**
 * POST /admin/lien-ket-listing — nối listing sàn sang hàng kho hàng loạt.
 * Body: { store: 'CODE', capNoi: [{ listingId, productId }] }
 *
 * Người dùng DUYỆT rồi mới gọi — bộ gợi ý không bao giờ tự nối.
 *
 * BA CHỐT CHẶN, vì nối sai là doanh thu và trừ kho chạy vào nhầm mặt hàng:
 *   1. Cả listing lẫn hàng kho phải THUỘC ĐÚNG cửa hàng đang thao tác.
 *   2. KHÔNG ĐÈ listing đã nối sẵn — chỉ nối cái đang trống. Đè lên một liên
 *      kết người dùng đã tự đặt là âm thầm đổi chỗ doanh thu của họ.
 *   3. Trả về từng dòng bỏ qua kèm LÝ DO, không im lặng nuốt.
 *
 * Nối là việc ĐẢO NGƯỢC ĐƯỢC (đặt localProductId về null), nên không cần xác
 * nhận hai lớp — nhưng vẫn phải nói rõ đã làm gì.
 */
router.post('/lien-ket-listing', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const ma = String(b.store || '').trim()
        const capNoi: any[] = Array.isArray(b.capNoi) ? b.capNoi.slice(0, 500) : []
        if (!ma || !capNoi.length) {
            res.status(400).json({ success: false, error: 'Thiếu store hoặc danh sách capNoi' }); return
        }
        const store: any = await registryPrisma.store.findFirst({
            where: { code: ma }, select: { schema: true, code: true },
        })
        if (!store) { res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return }
        const sp: any = getStorePrisma(store.schema)

        const daNoi: any[] = []
        const boQua: any[] = []
        // TUẦN TỰ — pool mỗi cửa hàng chỉ 5 kết nối, và đây là vòng ghi.
        for (const c of capNoi) {
            const listingId = String(c?.listingId || '')
            const productId = String(c?.productId || '')
            if (!listingId || !productId) { boQua.push({ listingId, lyDo: 'thiếu id' }); continue }
            try {
                const lt = await sp.onlineProduct.findUnique({
                    where: { id: listingId }, select: { id: true, name: true, localProductId: true },
                })
                if (!lt) { boQua.push({ listingId, lyDo: 'không có listing này trong cửa hàng' }); continue }
                if (lt.localProductId) {
                    boQua.push({ listingId, ten: lt.name, lyDo: 'listing ĐÃ nối sẵn — không đè' }); continue
                }
                const hk = await sp.product.findUnique({ where: { id: productId }, select: { id: true, name: true } })
                if (!hk) { boQua.push({ listingId, lyDo: 'không có hàng kho này trong cửa hàng' }); continue }

                await sp.onlineProduct.update({ where: { id: listingId }, data: { localProductId: productId } })
                daNoi.push({ listingId, tenListing: lt.name, productId, tenHangKho: hk.name })
            } catch (e: any) {
                boQua.push({ listingId, lyDo: String(e?.message || e).slice(0, 150) })
            }
        }

        res.json({
            success: true,
            data: {
                soDaNoi: daNoi.length,
                soBoQua: boQua.length,
                daNoi: daNoi.slice(0, 200),
                boQua: boQua.slice(0, 200),
                /* Nhắc luôn điều người dùng cần biết nhất sau khi bấm. */
                ghiChu: 'Đơn đang kẹt sẽ tự lên phiếu ở lượt đồng bộ kênh kế tiếp — không cần vá tay.',
            },
        })
    } catch (e: any) {
        res.status(500).json({ success: false, error: String(e?.message || e) })
    }
})

/**
 * POST /admin/danh-dau-demo — { store: 'CODE', laDemo: true|false }
 * Đánh dấu cửa hàng demo để màn hình giám sát bỏ qua. Đảo ngược được.
 */
router.post('/danh-dau-demo', async (req: Request, res: Response) => {
    try {
        const ma = String(req.body?.store || '').trim()
        const laDemo = !!req.body?.laDemo
        if (!ma) { res.status(400).json({ success: false, error: 'Thiếu store' }); return }
        const n: number = await (registryPrisma as any).$executeRawUnsafe(
            `UPDATE "Store" SET "isDemo" = $1 WHERE code = $2`, laDemo, ma,
        )
        if (!n) { res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return }
        res.json({ success: true, data: { store: ma, laDemo } })
    } catch (e: any) {
        res.status(500).json({ success: false, error: String(e?.message || e) })
    }
})

/**
 * GET /admin/goi-y-lien-ket?store=CODE — GỢI Ý nối listing sàn ↔ hàng kho.
 *
 * Đo KENGISTORE 15/08/2026: 641 listing, 0 cái được nối — và đó là gốc rễ của
 * ~740 triệu đơn đã bán mà không lên phiếu. Nối tay 641 cái là việc rất nản.
 *
 * CHỈ GỢI Ý, TUYỆT ĐỐI KHÔNG TỰ NỐI. Nối sai là doanh thu và trừ kho chạy vào
 * nhầm mặt hàng — sai âm thầm và khó lần hơn hẳn việc chưa nối. Người dùng
 * nhìn rồi mới bấm, và endpoint này không có đường ghi nào.
 */
router.get('/goi-y-lien-ket', async (req: Request, res: Response) => {
    try {
        const ma = String(req.query.store || '').trim()
        const store: any = await registryPrisma.store.findFirst({
            where: { code: ma }, select: { name: true, schema: true, code: true },
        })
        if (!store) { res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return }
        const sp: any = getStorePrisma(store.schema)

        // Tuần tự — pool mỗi cửa hàng chỉ 5 kết nối.
        const listings = await sp.onlineProduct.findMany({
            where: { localProductId: null },
            select: { id: true, name: true, sku: true },
            take: 1000,
        }).catch(() => null)
        if (!listings) {
            res.json({ success: true, data: { docDuoc: false, viSao: 'Không đọc được bảng OnlineProduct' } })
            return
        }
        const hangKho = await sp.product.findMany({
            select: { id: true, name: true, sku: true },
            take: 5000,
        }).catch(() => [])

        const { goiYLienKet } = await import('../lib/goiYLienKet')
        const gy = goiYLienKet(listings, hangKho)
        const dem = (m: string) => gy.filter(x => x.mucTinCay === m).length

        res.json({
            success: true,
            data: {
                docDuoc: true,
                cuaHang: store.code,
                soListingChuaNoi: listings.length,
                soHangKho: hangKho.length,
                soGoiYDuoc: gy.length,
                theoTinCay: { cao: dem('cao'), vua: dem('vua'), thap: dem('thap') },
                /* Nói thẳng phần KHÔNG gợi được: người dùng cần biết còn bao
                 * nhiêu cái phải tự tìm, chứ không chỉ thấy phần máy làm hộ. */
                soKhongGoiDuoc: listings.length - gy.length,
                goiY: gy.slice(0, 300),
            },
        })
    } catch (e: any) {
        res.status(500).json({ success: false, error: String(e?.message || e) })
    }
})

/**
 * GET /admin/don-ket?store=CODE&limit=50 — ĐƠN SÀN ĐÃ BÁN MÀ CHƯA LÊN PHIẾU.
 *
 * Đo 15/08/2026: KENGISTORE có 777 đơn (373.148.233đ, bằng 9,1% doanh thu đã
 * ghi sổ cùng kỳ) ở trạng thái đáng lẽ phải lên phiếu mà vẫn không có phiếu.
 *
 * Endpoint này vừa để CHẨN ĐOÁN vừa để XỬ LÝ: trả kèm `soDongHang` vì nghi
 * nguyên nhân là đơn không có dòng hàng nào — `convertOnlineOrderToTransaction`
 * thoát ở nhánh `transactionItems.length === 0` và chỉ ghi console.log rồi nuốt,
 * nên nó thử lại mỗi lượt đồng bộ và thất bại mỗi lần, im lặng (log
 * "No matching products for order …" chạm trần 100 dòng chỉ trong 6 giờ).
 *
 * Đếm dòng hàng bằng MỘT truy vấn gộp, không N+1: pool mỗi cửa hàng chỉ 5.
 */
router.get('/don-ket', async (req: Request, res: Response) => {
    try {
        const ma = String(req.query.store || '').trim()
        const gioiHan = Math.min(200, Math.max(1, Number(req.query.limit) || 50))
        const store: any = await registryPrisma.store.findFirst({
            where: { code: ma }, select: { name: true, schema: true, code: true },
        })
        if (!store) { res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return }
        const sp: any = getStorePrisma(store.schema)

        const dong: any[] = await sp.$queryRawUnsafe(
            `SELECT o."orderNumber", o.status, o.total::float8 AS total, o.platform,
                    o."createdAt",
                    (SELECT COUNT(*)::int FROM "OnlineOrderItem" i WHERE i."onlineOrderId" = o.id) AS "soDongHang"
             FROM "OnlineOrder" o
             LEFT JOIN "Transaction" t ON t."receiptNumber" = 'ONLINE-' || o."orderNumber"
             WHERE t.id IS NULL
               AND o."createdAt" < now() - interval '2 days'
               AND o.status IN ('confirmed','processing','shipping','completed','delivered',
                                'READY_TO_SHIP','PROCESSED','SHIPPED','COMPLETED',
                                'AWAITING_SHIPMENT','AWAITING_COLLECTION','PARTIALLY_SHIPPING',
                                'IN_TRANSIT','DELIVERED')
             ORDER BY o."createdAt" DESC
             LIMIT ${gioiHan}`,
        ).catch((e: any) => { throw new Error(String(e?.message || e).slice(0, 200)) })

        /* SKU NÀO ĐANG CHẶN — đây mới là thứ hành động được.
         *
         * Đã đo và LOẠI giả thuyết "đơn không có dòng hàng": 100/100 đơn kẹt đều
         * có dòng. Gốc rễ nằm ở orderSync: lệnh push dòng hàng nằm TRONG
         * `if (product)`, nên item không khớp được hàng kho thì không được thêm
         * gì cả, `transactionItems` rỗng và đơn không bao giờ lên phiếu.
         * (Chú thích "still add to transaction without productId" ngay dưới đó
         * mô tả SAI mã hiện tại.)
         *
         * Gom theo SKU để biết cần ánh xạ bao nhiêu mã — nếu vài mã chặn hàng
         * trăm đơn thì đó là việc làm trong mươi phút, không phải dự án. */
        const theoSku: any[] = await sp.$queryRawUnsafe(
            `SELECT COALESCE(i.sku, '(không có SKU)') AS sku,
                    MAX(i."productName") AS "tenTrenSan",
                    COUNT(DISTINCT o.id)::int AS "soDon",
                    COALESCE(SUM(o.total), 0)::float8 AS "tien"
             FROM "OnlineOrder" o
             JOIN "OnlineOrderItem" i ON i."onlineOrderId" = o.id
             LEFT JOIN "Transaction" t ON t."receiptNumber" = 'ONLINE-' || o."orderNumber"
             WHERE t.id IS NULL
               AND i."productId" IS NULL
               AND o."createdAt" < now() - interval '2 days'
               AND o.status IN ('confirmed','processing','shipping','completed','delivered',
                                'READY_TO_SHIP','PROCESSED','SHIPPED','COMPLETED',
                                'AWAITING_SHIPMENT','AWAITING_COLLECTION','PARTIALLY_SHIPPING',
                                'IN_TRANSIT','DELIVERED')
             GROUP BY 1 ORDER BY 3 DESC LIMIT 30`,
        ).catch(() => [])

        /* LISTING ĐÃ NỐI SANG HÀNG KHO CHƯA — bước cuối của chuỗi chẩn đoán.
         *
         * Với đơn KHÔNG CÓ SKU (chiếm ~98% giá trị kẹt ở KENGISTORE), orderSync
         * chỉ còn một đường: dò `OnlineProduct` của kênh theo TÊN trùng khít,
         * và chỉ nhận listing đã có `localProductId`. Listing chưa nối thì đơn
         * không bao giờ khớp được hàng nào. */
        const lk: any[] = await sp.$queryRawUnsafe(
            `SELECT COUNT(*)::int AS tong,
                    COUNT("localProductId")::int AS "daNoi"
             FROM "OnlineProduct"`,
        ).catch(() => [])

        /* DỰ BÁO TRUNG THỰC: nối hết listing thì bao nhiêu đơn kẹt sẽ về?
         *
         * Đường khớp của orderSync với đơn không SKU là TÊN hàng trùng khít với
         * listing CÙNG KÊNH. Đơn nào tên không khớp listing nào (listing đã đổi
         * tên / bị xoá) thì nối mấy cũng không cứu — phải nói rõ nhóm đó thay
         * vì hứa "nối xong là về hết". */
        const duBao: any[] = await sp.$queryRawUnsafe(
            `SELECT
                COUNT(DISTINCT o.id) FILTER (WHERE op.id IS NOT NULL AND op."localProductId" IS NOT NULL)::int AS "seVeChuKyToi",
                COUNT(DISTINCT o.id) FILTER (WHERE op.id IS NOT NULL AND op."localProductId" IS NULL)::int  AS "veSauKhiNoi",
                COUNT(DISTINCT o.id) FILTER (WHERE op.id IS NULL)::int AS "moCoi",
                COALESCE(SUM(o.total) FILTER (WHERE op.id IS NULL), 0)::float8 AS "tienMoCoi"
             FROM "OnlineOrder" o
             JOIN "OnlineOrderItem" i ON i."onlineOrderId" = o.id
             LEFT JOIN "Transaction" t ON t."receiptNumber" = 'ONLINE-' || o."orderNumber"
             LEFT JOIN "OnlineProduct" op ON op."channelId" = o."channelId" AND op.name = i."productName"
             WHERE t.id IS NULL
               AND i."productId" IS NULL
               AND o."createdAt" < now() - interval '2 days'
               AND o.status IN ('confirmed','processing','shipping','completed','delivered',
                                'READY_TO_SHIP','PROCESSED','SHIPPED','COMPLETED',
                                'AWAITING_SHIPMENT','AWAITING_COLLECTION','PARTIALLY_SHIPPING',
                                'IN_TRANSIT','DELIVERED')`,
        ).catch(() => [])

        /* 15 ĐƠN MỒ CÔI LÀ ĐƠN NÀO — con số không xử tay được, danh sách mới
         * xử được. Kèm tên hàng trên đơn để người dùng biết phải tạo SkuMapping
         * hay đổi tên listing nào. */
        const moCoiDs: any[] = await sp.$queryRawUnsafe(
            `SELECT o."orderNumber", o.platform, o.total::float8 AS total,
                    o."createdAt", i."productName", i.sku
             FROM "OnlineOrder" o
             JOIN "OnlineOrderItem" i ON i."onlineOrderId" = o.id
             LEFT JOIN "Transaction" t ON t."receiptNumber" = 'ONLINE-' || o."orderNumber"
             LEFT JOIN "OnlineProduct" op ON op."channelId" = o."channelId" AND op.name = i."productName"
             WHERE t.id IS NULL
               AND i."productId" IS NULL
               AND op.id IS NULL
               AND o."createdAt" < now() - interval '2 days'
               AND o.status IN ('confirmed','processing','shipping','completed','delivered',
                                'READY_TO_SHIP','PROCESSED','SHIPPED','COMPLETED',
                                'AWAITING_SHIPMENT','AWAITING_COLLECTION','PARTIALLY_SHIPPING',
                                'IN_TRANSIT','DELIVERED')
             ORDER BY o.total DESC
             LIMIT 50`,
        ).catch(() => [])

        const khongCoDong = dong.filter(d => Number(d.soDongHang) === 0)
        res.json({
            success: true,
            data: {
                cuaHang: store.code,
                soDonLayVe: dong.length,
                /* Chia đôi theo NGUYÊN NHÂN, không đổ một đống: đơn không có
                 * dòng hàng cần đồng bộ lại từ sàn, đơn CÓ dòng mà vẫn kẹt là
                 * bệnh khác và phải mở ra xem. */
                soDonKhongCoDongHang: khongCoDong.length,
                /* Danh sách SKU cần ánh xạ — mở "Ánh xạ SKU" nối sang hàng kho
                 * là các đơn này tự lên phiếu ở lượt đồng bộ kế tiếp. */
                /* seVeChuKyToi: item khớp listing ĐÃ nối — chỉ là chưa tới lượt.
                 * veSauKhiNoi: khớp listing CHƯA nối — nối là về.
                 * moCoi: KHÔNG khớp listing nào — nối mấy cũng không cứu, phải
                 * xử tay (đổi tên listing / thêm SkuMapping). */
                donMoCoi: moCoiDs.map(m => ({
                    maDon: m.orderNumber, san: m.platform,
                    tien: Number(m.total) || 0,
                    tenHang: m.productName, sku: m.sku,
                    ngay: m.createdAt,
                })),
                duBaoThuHoi: duBao?.[0] ? {
                    seVeChuKyToi: Number(duBao[0].seVeChuKyToi) || 0,
                    veSauKhiNoi: Number(duBao[0].veSauKhiNoi) || 0,
                    moCoi: Number(duBao[0].moCoi) || 0,
                    tienMoCoi: Number(duBao[0].tienMoCoi) || 0,
                } : null,
                lienKetListing: lk?.[0] ? {
                    tong: Number(lk[0].tong) || 0,
                    daNoi: Number(lk[0].daNoi) || 0,
                    chuaNoi: (Number(lk[0].tong) || 0) - (Number(lk[0].daNoi) || 0),
                } : null,
                skuDangChan: theoSku.map(x => ({
                    sku: x.sku, tenTrenSan: x.tenTrenSan,
                    soDon: Number(x.soDon) || 0, tien: Number(x.tien) || 0,
                })),
                tienDonKhongCoDongHang: khongCoDong.reduce((a, b) => a + (Number(b.total) || 0), 0),
                donHang: dong.map(d => ({
                    maDon: d.orderNumber, san: d.platform, trangThai: d.status,
                    tien: Number(d.total) || 0,
                    soDongHang: Number(d.soDongHang) || 0,
                    ngay: d.createdAt,
                })),
            },
        })
    } catch (e: any) {
        res.status(500).json({ success: false, error: String(e?.message || e) })
    }
})

/**
 * GET /admin/store-staff?store=CODE — ai đang làm ở cửa hàng này.
 *
 * Hai danh sách KHÁC NHAU mà rất dễ tưởng là một:
 *   - `User`     = tài khoản ĐĂNG NHẬP được (vận hành POS).
 *   - `Employee` = hồ sơ NHÂN SỰ cho bảng lương, không đăng nhập được, không
 *                  nối gì với User.
 *
 * Đo 15/08/2026: HUTI bán 20+ đơn/ngày, 14 tỷ doanh thu, mà chỉ có ĐÚNG 2 tài
 * khoản (admin + manager) — nghĩa là người bán thật không hề có tài khoản, cả
 * cửa hàng ghi chung một login. Muốn tính doanh số theo nhân viên thì phải lấy
 * từ hồ sơ nhân sự, không thể lấy từ danh sách tài khoản.
 */
router.get('/store-staff', async (req: Request, res: Response) => {
    try {
        const ma = String(req.query.store || '').trim()
        const store: any = await registryPrisma.store.findFirst({
            where: { code: ma }, select: { name: true, schema: true, code: true },
        })
        if (!store) { res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return }
        const sp: any = getStorePrisma(store.schema)

        // Tuần tự — pool mỗi cửa hàng chỉ 5 kết nối.
        const nhanSu = await sp.employee.findMany({
            select: { id: true, code: true, name: true, position: true, status: true, branchId: true },
            orderBy: { name: 'asc' }, take: 200,
        }).catch(() => null)
        /* SỬA 16/12/2026: trước đây select `isActive` — User KHÔNG có cột đó (đang làm =
         * employeeStatus 'active', bị khoá = isLocked) ⇒ Prisma ném "Unknown field", .catch
         * nuốt ⇒ taiKhoan LUÔN null, tức LUÔN báo "không đọc được" dù bảng đọc được. Cùng lỗi
         * list_employees (mcpOpsTools) đã sửa ở 4c97c66. Đừng thêm cột bí mật vào select —
         * xem lib/nhanVienAnToan.ts. */
        const taiKhoan = await sp.user.findMany({
            select: { id: true, name: true, role: true, employeeStatus: true, isLocked: true },
            orderBy: { name: 'asc' }, take: 200,
        }).catch(() => null)

        res.json({
            success: true,
            data: {
                cuaHang: store.code,
                /* null = KHÔNG ĐỌC ĐƯỢC (bảng chưa migrate chẳng hạn), khác hẳn
                 * mảng rỗng = đọc được và đúng là chưa có ai. */
                nhanSu, soNhanSu: nhanSu?.length ?? null,
                soNhanSuDangLam: nhanSu ? nhanSu.filter((e: any) => e.status === 'active').length : null,
                taiKhoan, soTaiKhoan: taiKhoan?.length ?? null,
            },
        })
    } catch (e: any) {
        res.status(500).json({ success: false, error: String(e?.message || e) })
    }
})

/**
 * POST /admin/tinh-lai-tong-mua?store=CODE — dựng lại tổng mua cho khách cũ.
 *
 * Ba trường `totalPurchases` / `totalOrders` / `lastPurchaseDate` chỉ được
 * đường POS duy trì; đồng bộ KiotViet trước nay không đụng tới, nên dữ liệu cũ
 * đứng ở 0 hết. Đo HUTI 16/08/2026: 187 khách có định danh, 125 khách quay lại,
 * mà tổng mua của MỌI khách đều bằng 0 — trang Khách Hàng trông như trống trong
 * khi trang Phân Khúc (tính sống từ phiếu) vẫn ra số.
 *
 * TÍNH LẠI, KHÔNG CỘNG DỒN — chạy bao nhiêu lần cũng ra một kết quả, nên bấm
 * nhầm hai lần không hỏng gì.
 *
 * Chạy TUẦN TỰ từng khách: pool mỗi cửa hàng chỉ 2 kết nối, và Cloud SQL
 * db-f1-micro chỉ có 50 slot cho tất cả instance cộng lại (xem
 * [[prisma-pool-promiseall-trap]]). Chậm hơn nhưng không làm nghẽn quầy.
 */
router.post('/tinh-lai-tong-mua', async (req: Request, res: Response) => {
    try {
        const ma = String(req.query.store || '').trim()
        const store: any = await registryPrisma.store.findFirst({
            where: { code: ma }, select: { name: true, schema: true, code: true },
        })
        if (!store) { res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return }
        const sp: any = getStorePrisma(store.schema)
        const { tinhLaiChoKhach } = await import('../lib/tinhLaiTongMuaKhach')

        // Chỉ khách CÓ phiếu — quét cả danh bạ là tốn công cho những người chưa mua
        const coPhieu: any[] = await sp.transaction.groupBy({
            by: ['customerId'],
            where: { customerId: { not: null }, status: { in: ['completed', 'partial'] } },
        }).catch(() => [])

        let xong = 0, hong = 0
        const viDu: any[] = []
        for (const r of coPhieu) {
            const kq = await tinhLaiChoKhach(sp, String(r.customerId))
            if (kq) {
                xong++
                if (viDu.length < 5) viDu.push({ khach: r.customerId, ...kq })
            } else hong++
        }

        res.json({
            success: true,
            data: {
                cuaHang: store.code,
                soKhachCoPhieu: coPhieu.length,
                daTinhLai: xong,
                /* `khongGhiDuoc` tách riêng chứ không gộp vào "xong": không ghi
                 * được mà báo thành công là đúng kiểu trấn an sai. */
                khongGhiDuoc: hong,
                viDu,
            },
        })
    } catch (e: any) {
        res.status(500).json({ success: false, error: String(e?.message || e) })
    }
})

// Không khai guard riêng: `router.use(adminKeyAuth)` phía trên đã chặn hết.
// Tên là `/health-overview` chứ KHÔNG phải `/store-health`: tên kia đã có chủ
// từ dòng ~2566 (soi sâu MỘT cửa hàng). Express lấy route khai trước, nên đặt
// trùng tên là route này thành mã chết im lặng — đã dính thật 15/08/2026, gọi
// ra thì nhận dữ liệu kênh của KENGISTORE. Bộ soát hợp đồng cũ không bắt được
// vì với nó cả hai đường đều "có tồn tại"; nay đã thêm phép dò trùng.
router.get('/health-overview', async (req: Request, res: Response) => {
    try {
        const chiMot = String(req.query.store || '').trim().toUpperCase()
        const epMoi = String(req.query.moi || '') === '1'
        const soNgay = Math.min(365, Math.max(7, Number(req.query.ngay) || 90))

        // Đệm chỉ dùng cho lượt xem TOÀN BỘ; soi riêng một cửa hàng thì luôn tươi.
        if (!chiMot && !epMoi && demSucKhoeHeThong && demSucKhoeHeThong.soNgay === soNgay
            && Date.now() - demSucKhoeHeThong.luc < TTL_SUC_KHOE) {
            res.json({ success: true, data: { ...demSucKhoeHeThong.du, tuDem: true } })
            return
        }

        /* Đọc bằng SQL thô vì cột isDemo cố ý KHÔNG có trong schema.prisma
         * (xem ghi chú ở /admin/migrate). COALESCE để chạy được cả trước khi
         * migrate thêm cột. */
        const tatCa: any[] = await (registryPrisma as any).$queryRawUnsafe(
            `SELECT name, schema, code, status,
                    COALESCE((to_jsonb("Store") ->> 'isDemo')::boolean, false) AS "laDemo"
             FROM "Store" ORDER BY code ASC`,
        )
        const stores = chiMot ? tatCa.filter(s => String(s.code).toUpperCase() === chiMot) : tatCa
        if (!stores.length) {
            res.status(404).json({ success: false, error: 'Không tìm thấy cửa hàng' }); return
        }

        const { sucKhoeDuLieu } = await import('../lib/dataHealth')
        const nay = new Date(Date.now() + 7 * 3600_000)
        const to = nay.toISOString().slice(0, 10)
        const from = new Date(nay.getTime() - soNgay * 86400_000).toISOString().slice(0, 10)
        const ky = {
            from, to,
            start: new Date(`${from}T00:00:00+07:00`),
            end: new Date(new Date(`${to}T00:00:00+07:00`).getTime() + 86400_000),
        }

        const cuaHang: any[] = []
        for (const s of stores) {
            /* Một cửa hàng hỏng KHÔNG được làm hỏng cả bảng — đó chính là kiểu
             * im lặng mà màn hình này sinh ra để phá. Ghi lỗi vào đúng dòng của
             * nó rồi đi tiếp. */
            /* Quét xong TRẢ LẠI client mà chính lượt quét này tạo ra.
             *
             * Không trả thì mỗi lần mở trang quản trị là để lại 9 client ấm =
             * 18 kết nối trên instance phục vụ nó — mà thanh tình trạng gọi
             * endpoint này ở MỌI lần mở trang. Cloud SQL db-f1-micro chỉ có 50
             * slot cho tất cả instance cộng lại, đo 16/08 đỉnh chạm 48/50.
             * Cửa hàng nào VỐN đã ấm (đang bán) thì giữ nguyên — đóng client
             * của quầy đang bán là mỗi request của họ phải nối lại. */
            const vonAm = dangGiuClient(s.schema)
            try {
                const sp: any = getStorePrisma(s.schema)
                const kq = await sucKhoeDuLieu(sp, ky)
                const nang = (kq.muc || []).filter((m: any) => m.muc === 'nang')
                const vua = (kq.muc || []).filter((m: any) => m.muc === 'vua')
                cuaHang.push({
                    code: s.code, name: s.name, trangThai: s.status, laDemo: !!s.laDemo,
                    diem: kq.diem, xepLoai: kq.xepLoai,
                    soNang: nang.length, soVua: vua.length,
                    // Chỉ gửi phần NẶNG kèm chi tiết; phần vừa gửi tên thôi cho nhẹ
                    nang: nang.map((m: any) => ({ ma: m.ma, ten: m.ten, so: m.so, canLam: m.canLam })),
                    vua: vua.map((m: any) => ({ ma: m.ma, ten: m.ten, so: m.so })),
                    /* `thieu` = phép soát KHÔNG ĐỌC ĐƯỢC. Phải hiện tách hẳn khỏi
                     * "không có vấn đề" — gộp hai thứ đó là trấn an sai. */
                    chuaDocDuoc: (kq.thieu || []).length,
                })
            } catch (e: any) {
                cuaHang.push({
                    code: s.code, name: s.name, trangThai: s.status, laDemo: !!s.laDemo,
                    loi: String(e?.message || e).slice(0, 200),
                })
            } finally {
                if (!vonAm) traClient(s.schema)
            }
        }

        /* Xếp và đếm nằm ở src/lib/tongHopSucKhoe.ts để kiểm được — hai chỗ
         * sai im lặng nhất của màn hình giám sát. Xem scripts/check-tong-hop-
         * suc-khoe.ts (14 ca). */
        const { xepCuaHang, tomTatSucKhoe } = await import('../lib/tongHopSucKhoe')
        const daXep = xepCuaHang(cuaHang)

        const du = {
            ky: { from, to, soNgay },
            ...tomTatSucKhoe(daXep),
            cuaHang: daXep,
            chayLuc: new Date().toISOString(),
        }
        if (!chiMot) demSucKhoeHeThong = { luc: Date.now(), soNgay, du }
        res.json({ success: true, data: { ...du, tuDem: false } })
    } catch (e: any) {
        res.status(500).json({ success: false, error: String(e?.message || e) })
    }
})

/* ── Hai route CHẨN ĐOÁN đơn sàn (ghép lại từ bản đang chạy trên prod, 21/08).
 * Cây này ra đời trước nên không có; deploy mà thiếu là mất công cụ soi lệch
 * trạng thái giữa sổ Kengi và trạng thái thật bên sàn. ── */
// ─── GET /admin/repair-trace?storeCode= ─────────────────────────────────────
/**
 * CHỈ ĐỌC: soi vì sao "đổi mới không vào kho hư hỏng" — liệt kê phiếu sửa
 * gần nhất (kèm mốc ghi kho), thẻ kho referenceType='repair', và các dòng
 * tồn của kho hư hỏng (kể cả ÂM — di sản chiều sai trước 10/08).
 */
/**
 * GET /admin/online-status-probe?storeCode=  — CHỈ ĐỌC.
 * Soi đơn online "kẹt" trạng thái: gom theo (sàn, trạng thái Kengi) × tuổi đơn,
 * kèm mẫu đơn cũ nhất mỗi nhóm để đối chiếu với sàn. Đơn chưa kết thúc mà
 * quá 7–14 ngày là dấu hiệu Kengi lệch sàn (webhook trượt / trạng thái lạ
 * không có trong bảng map). Dùng để đo trước khi sửa (19/08/2026).
 */
router.get('/online-status-probe', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || '').trim()
        if (!storeCode) return res.status(400).json({ success: false, error: 'Thiếu storeCode' })
        const store = await prisma.store.findFirst({
            where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { schema: true },
        })
        if (!store) return res.status(404).json({ success: false, error: 'Không thấy cửa hàng' })
        const sp: any = getStorePrisma(store.schema)
        const rows: any[] = await sp.$queryRawUnsafe(`
            SELECT o.platform, o.status,
                   COUNT(*)::int AS tong,
                   COUNT(*) FILTER (WHERE o."createdAt" < now() - interval '7 days')::int  AS qua7,
                   COUNT(*) FILTER (WHERE o."createdAt" < now() - interval '14 days')::int AS qua14,
                   COUNT(*) FILTER (WHERE o."createdAt" < now() - interval '30 days')::int AS qua30,
                   MIN(o."createdAt") AS cuNhat,
                   MAX(o."updatedAt") AS capNhatMoiNhat
            FROM "OnlineOrder" o
            GROUP BY o.platform, o.status
            ORDER BY o.platform, tong DESC`)
        // mẫu 3 đơn cũ nhất của mỗi nhóm CHƯA kết thúc
        const ketThuc = ['COMPLETED','CANCELLED','completed','cancelled','TO_RETURN','returned']
        const mau: any[] = await sp.$queryRawUnsafe(`
            SELECT platform, status, "externalStatus", "orderNumber", "createdAt", "updatedAt", "deliveredAt" FROM (
              SELECT o.platform, o.status, o."externalStatus", o."orderNumber", o."createdAt", o."updatedAt", o."deliveredAt",
                     ROW_NUMBER() OVER (PARTITION BY o.platform, o.status ORDER BY o."createdAt")::int AS rn
              FROM "OnlineOrder" o
              WHERE NOT (o.status = ANY($1)) AND o."createdAt" < now() - interval '7 days'
            ) t WHERE rn <= 3 ORDER BY platform, status, "createdAt"`, ketThuc)
        // externalStatus (mã gốc sàn) nào KHÔNG khớp status đã map — nghi map thiếu
        const lech: any[] = await sp.$queryRawUnsafe(`
            SELECT o.platform, o."externalStatus", o.status, COUNT(*)::int AS tong
            FROM "OnlineOrder" o
            WHERE o."externalStatus" IS NOT NULL AND o."externalStatus" <> o.status
            GROUP BY 1,2,3 ORDER BY tong DESC LIMIT 40`)
        res.json({ success: true, theoTrangThai: rows, mauDonCu: mau, maGocKhacMap: lech })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message || String(err) })
    }
})

/**
 * GET /admin/online-live-check?storeCode=&orderNumber=  — CHỈ ĐỌC, không ghi.
 * Hỏi SÀN trạng thái hiện tại của một đơn (getOrderDetail bằng token của kênh)
 * rồi đặt cạnh trạng thái Kengi đang lưu — để phân biệt "Kengi lệch sàn" với
 * "sàn thật sự còn để trạng thái đó" trước khi sửa (19/08/2026).
 */
router.get('/online-live-check', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || '').trim()
        const orderNumber = String(req.query.orderNumber || '').trim()
        if (!storeCode || !orderNumber) return res.status(400).json({ success: false, error: 'Thiếu storeCode/orderNumber' })
        const store = await prisma.store.findFirst({
            where: { code: { equals: storeCode, mode: 'insensitive' } }, select: { schema: true },
        })
        if (!store) return res.status(404).json({ success: false, error: 'Không thấy cửa hàng' })
        const sp: any = getStorePrisma(store.schema)
        const o = await sp.onlineOrder.findFirst({ where: { orderNumber }, include: { channel: true } })
        if (!o) return res.status(404).json({ success: false, error: 'Không thấy đơn' })
        const { getPlatformService } = await import('../services/platforms')
        const ch = o.channel
        const svc: any = getPlatformService(ch.platform, {
            apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
            accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
            shopId: ch.shopId || undefined, shopCipher: (ch as any).shopCipher || undefined,
        } as any)
        if (!svc) return res.status(400).json({ success: false, error: 'Sàn không hỗ trợ' })
        const eid = String(o.externalOrderId || '').replace(/^(SPE-|TIK-|LAZ-)/i, '')
        const live = await svc.getOrderDetail(eid)
        res.json({
            success: true,
            kengi: { status: o.status, externalStatus: o.externalStatus, updatedAt: o.updatedAt, deliveredAt: o.deliveredAt, syncedAt: (o as any).syncedAt },
            san: live ? { status: live.status, externalStatus: live.externalStatus, deliveredAt: live.deliveredAt, shippedAt: live.shippedAt } : null,
            lech: live ? live.status !== o.status : null,
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message || String(err) })
    }
})

/* ─── POST /admin/thu-tao-schema — ĐO đường tạo bảng mới (11/09/2026) ─────────
 * Đăng ký cửa hàng giờ tạo bảng từ dist/store-schema.sql thay vì `npx prisma db
 * push` (lib/prisma.ts, taoBangTuSqlDungSan). Bộ đo này tạo một schema TẠM bằng
 * đường mới, so từng cột / chỉ mục / ràng buộc với schema của một cửa hàng thật
 * đã tạo bằng db push (?so=<schema>, mặc định cửa hàng mới đăng ký nhất), rồi
 * XOÁ schema tạm. Không dùng đường lùi db push — hỏng thì báo hỏng. */
router.post('/thu-tao-schema', async (req: Request, res: Response) => {
    const tam = `thu_tao_bang_${Date.now()}`
    try {
        let so = String((req.query as any)?.so || '')
        if (!so) {
            const moiNhat = await registryPrisma.store.findFirst({ orderBy: { createdAt: 'desc' }, select: { schema: true, code: true } })
            so = moiNhat?.schema || ''
        }
        if (!/^[a-z0-9_]+$/.test(so)) return res.status(400).json({ success: false, error: `schema so sánh không hợp lệ: "${so}"` })

        await registryPrisma.$executeRawUnsafe(`CREATE SCHEMA "${tam}"`)
        const t0 = Date.now()
        const soCau = await taoBangTuSqlDungSan(tam)
        const thoiGianMs = Date.now() - t0
        if (!soCau) return res.status(500).json({ success: false, error: 'Không có dist/store-schema.sql trên máy chủ' })

        // Tên schema nằm trong định nghĩa chỉ mục / khoá / mặc định → thay bằng <S> rồi mới so
        const chuan = (s: string, schema: string) => String(s ?? '').split(`"${schema}".`).join('').split(`${schema}.`).join('')
        const layBo = async (schema: string) => {
            const cot = await registryPrisma.$queryRawUnsafe<any[]>(
                `SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default FROM information_schema.columns WHERE table_schema = $1`, schema)
            const chiMuc = await registryPrisma.$queryRawUnsafe<any[]>(
                `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1`, schema)
            const rangBuoc = await registryPrisma.$queryRawUnsafe<any[]>(
                `SELECT c.conname, c.conrelid::regclass::text AS bang, pg_get_constraintdef(c.oid) AS dinh
                 FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = $1`, schema)
            return {
                cot: new Set(cot.map(r => `${r.table_name}.${r.column_name} ${r.udt_name} ${r.is_nullable} ${chuan(r.column_default, schema)}`)),
                chiMuc: new Set(chiMuc.map(r => chuan(r.indexdef, schema))),
                rangBuoc: new Set(rangBuoc.map(r => `${chuan(r.bang, schema)} ${r.conname} ${chuan(r.dinh, schema)}`)),
                soBang: new Set(cot.map(r => r.table_name)).size,
            }
        }
        const a = await layBo(so)
        const b = await layBo(tam)
        const lech = (x: Set<string>, y: Set<string>) => ({
            thieuSoVoiMau: [...x].filter(k => !y.has(k)),
            thuaSoVoiMau: [...y].filter(k => !x.has(k)),
        })
        const cot = lech(a.cot, b.cot), chiMuc = lech(a.chiMuc, b.chiMuc), rangBuoc = lech(a.rangBuoc, b.rangBuoc)
        const khop = [cot, chiMuc, rangBuoc].every(d => !d.thieuSoVoiMau.length && !d.thuaSoVoiMau.length)
        res.json({
            success: true,
            data: {
                khop, soCau, thoiGianMs, soSanhVoi: so,
                mau: { bang: a.soBang, cot: a.cot.size, chiMuc: a.chiMuc.size, rangBuoc: a.rangBuoc.size },
                tam: { bang: b.soBang, cot: b.cot.size, chiMuc: b.chiMuc.size, rangBuoc: b.rangBuoc.size },
                cot: { thieu: cot.thieuSoVoiMau.slice(0, 30), thua: cot.thuaSoVoiMau.slice(0, 30) },
                chiMuc: { thieu: chiMuc.thieuSoVoiMau.slice(0, 30), thua: chiMuc.thuaSoVoiMau.slice(0, 30) },
                rangBuoc: { thieu: rangBuoc.thieuSoVoiMau.slice(0, 30), thua: rangBuoc.thuaSoVoiMau.slice(0, 30) },
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message || String(err) })
    } finally {
        // Chỉ xoá đúng schema tạm vừa tạo (tên có tiền tố cố định)
        if (tam.startsWith('thu_tao_bang_')) await dropBranchSchema(tam).catch(e => console.error('[thu-tao-schema] xoá schema tạm hỏng:', e?.message))
    }
})

/* ─── GET /admin/do-bo-nho — ĐO RÒ RỈ BỘ NHỚ (12/09/2026) ────────────────────
 * Đường bộ nhớ Cloud Run là răng cưa: khởi động lại ở ~52%, leo đều tới 100%
 * trong 1,5–3 giờ rồi bị giết — 18 lần trong 5 ngày, cả lúc đêm không ai dùng.
 * Gọi endpoint này nhiều lần cách nhau vài phút rồi so: heapUsed leo = rò ở
 * JS; rss/external leo mà heapUsed đứng = rò ở phần mã máy (bộ máy Prisma);
 * client.daTao leo nhanh = client cửa hàng bị mở đi mở lại. */
/* HỘP THƯ WEBHOOK SÀN (13/09/2026) — xem services/hopThuWebhook.ts.
 * GET  /do-hop-thu-webhook          : 24 h theo trạng thái, thời gian xử lý, dòng đang chờ, lỗi gần đây; lượt gom push Shopee
 *                                     (đếm từ lúc bản máy TRẢ LỜI khởi động) + khoá việc nền đang giữ + đường tới Tino của máy đó
 *                                     + từng app Shopee / Lazada đang gọi thẳng hay phải qua Tino (lib/goiSan.ts)
 * POST /doi-may                     : ra một bản mới y hệt bản đang chạy để có máy khác (lib/doiMay.ts), không ai phải chờ. ?cach=tat-may :
 *                                     máy nhận yêu cầu này tự tắt lúc yên; tắt thật thì yêu cầu đứt (503). 409 = CHƯA đổi, kèm lý do
 * POST /thu-hop-thu-webhook         : chạy dòng GIẢ qua mọi câu SQL trên DB thật rồi xoá (chạy ngay sau deploy)
 * POST /hop-thu-webhook/chay-lai-hong {platform?} : đưa push đã bỏ cuộc về hàng đợi (sau khi chữa nguyên nhân) */
router.get('/do-hop-thu-webhook', async (_req: Request, res: Response) => {
    try {
        res.json({ success: true, data: { ...(await thongKeHopThu()), gomShopee: thongKeGom(), khoaViecNen: await xemKhoaViec(), doiMay: doiMay.trangThai(), duongRaSan: trangThaiDuongRa() } })
    } catch (e: any) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})

router.post('/doi-may', async (req: Request, res: Response) => {
    try {
        const r = await doiMay.theoLenh('/api/admin/doi-may', req.query.cach === 'tat-may')
        if (r.doi) res.json({ success: true, data: { doiMay: r.cau } })
        else res.status(409).json({ success: false, error: `Chưa đổi máy: ${r.cau}` })
    } catch (e: any) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})

router.post('/thu-hop-thu-webhook', async (_req: Request, res: Response) => {
    try {
        const kq = await tuKiemHopThu()
        res.status(kq.ok ? 200 : 500).json({ success: kq.ok, data: kq })
    } catch (e: any) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})

router.post('/hop-thu-webhook/chay-lai-hong', async (req: Request, res: Response) => {
    try {
        const p = req.body?.platform
        if (p != null && p !== 'shopee' && p !== 'tiktok') {
            return res.status(400).json({ success: false, error: 'platform chỉ nhận shopee | tiktok' })
        }
        res.json({ success: true, data: { soDong: await chayLaiPushHong(p ?? undefined) } })
    } catch (e: any) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})

/* BỘ ĐO TỒN KHO (15/09/2026): với TỪNG cửa hàng, số đếm của báo cáo tồn kho phải
 * BẰNG số dòng danh sách /products?stockStatus= lọc ra (cùng vị từ lib/tonKho.ts),
 * và ba nhóm cộng lại phải bằng tổng số mã hàng hoá. Lệch = có nơi tự viết vị từ
 * riêng. Chạy TUẦN TỰ từng cửa hàng (pool = 1). GET /admin/do-ton-kho?ma=KENGISTORE */
router.get('/do-ton-kho', async (req: Request, res: Response) => {
    try {
        const ma = String(req.query.ma || '').trim().toUpperCase()
        const stores = await registryPrisma.store.findMany({
            where: ma ? { code: ma } : { status: 'active' },
            select: { code: true, schema: true },
            orderBy: { createdAt: 'desc' },
        })
        const kq: any[] = []
        for (const st of stores) {
            const bat = Date.now()
            try {
                const p: any = getStorePrisma(st.schema)
                const bc = await lapBaoCaoTonKho(p)
                const dem: Record<string, number> = {}
                for (const tt of ['out_of_stock', 'low_stock', 'in_stock'] as const) {
                    const where: any = { productType: 'goods' }
                    await apLocTon(p, where, tt)
                    dem[tt] = await p.product.count({ where })
                }
                const t = bc.tongQuan
                const khop = dem.out_of_stock === t.hetHang && dem.low_stock === t.sapHet && dem.in_stock === t.conHang
                    && t.hetHang + t.sapHet + t.conHang === t.soMa
                kq.push({
                    cuaHang: st.code, khop, ms: Date.now() - bat,
                    baoCao: { soMa: t.soMa, het: t.hetHang, sapHet: t.sapHet, con: t.conHang, tonAm: t.tonAm, maGop: t.maGop, thieuGiaVon: t.thieuGiaVon, giaTriVon: t.giaTriVon },
                    danhSach: { het: dem.out_of_stock, sapHet: dem.low_stock, con: dem.in_stock },
                    soNhom: bc.theoNhom.length,
                })
            } catch (e) {
                kq.push({ cuaHang: st.code, khop: false, loi: moTaLoi(e) })
            }
        }
        res.json({ success: true, data: { tatCaKhop: kq.every(x => x.khop), cuaHang: kq } })
    } catch (e) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})

/* BỘ ĐO TRẠNG THÁI ĐƠN SÀN (15/09/2026): đếm đơn theo (platform, status) từng cửa hàng,
 * kèm số đơn KHÔNG có dòng hàng và số dòng hàng có ảnh — để biết tab nào của app/web
 * đang "nuốt" trạng thái nào (app 1.0.40 chỉ có 5 tab; đơn 'delivered'/'returned'…
 * không nằm tab nào). Chỉ đọc. GET /admin/do-trang-thai-don-san?ma=KENGIONLINE */
router.get('/do-trang-thai-don-san', async (req: Request, res: Response) => {
    try {
        const ma = String(req.query.ma || '').trim().toUpperCase()
        const stores = await registryPrisma.store.findMany({
            where: ma ? { code: ma } : { status: 'active' },
            select: { code: true, schema: true }, orderBy: { createdAt: 'desc' },
        })
        const kq: any[] = []
        for (const st of stores) {
            try {
                const p: any = getStorePrisma(st.schema)
                const theoTrangThai: any[] = await p.$queryRawUnsafe(
                    `SELECT platform, status, COUNT(*)::int AS so, MAX("createdAt") AS "moiNhat"
                       FROM "OnlineOrder" GROUP BY platform, status ORDER BY so DESC`)
                const [khongDongHang]: any[] = await p.$queryRawUnsafe(
                    `SELECT COUNT(*)::int AS so FROM "OnlineOrder" o
                      WHERE NOT EXISTS (SELECT 1 FROM "OnlineOrderItem" i WHERE i."onlineOrderId" = o.id)`)
                const [dongHang]: any[] = await p.$queryRawUnsafe(
                    `SELECT COUNT(*)::int AS "tong",
                            COUNT(*) FILTER (WHERE i."productId" IS NOT NULL)::int AS "coProductId",
                            COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM "ProductImage" pi WHERE pi."productId" = i."productId"))::int AS "coAnhKho",
                            COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM "OnlineProduct" op WHERE op."imageUrl" IS NOT NULL AND (op.sku = i.sku OR op."localProductId" = i."productId" OR op."platformProductId" = i."externalItemId")))::int AS "coAnhListing"
                       FROM "OnlineOrderItem" i`)
                kq.push({ cuaHang: st.code, tongDon: theoTrangThai.reduce((a, r) => a + Number(r.so), 0), theoTrangThai, donKhongDongHang: Number(khongDongHang?.so || 0), dongHang })
            } catch (e) {
                kq.push({ cuaHang: st.code, loi: moTaLoi(e) })
            }
        }
        res.json({ success: true, data: kq })
    } catch (e) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})

/* BỘ ĐO KẾT NỐI DB (16/09/2026): ai đang giữ bao nhiêu kết nối Postgres, theo
 * application_name (registry = 'registry', mỗi cửa hàng = tên schema). Chỉ đọc. */
router.get('/do-ket-noi-db', async (_req: Request, res: Response) => {
    try {
        const theoUngDung: any[] = await registryPrisma.$queryRawUnsafe(`
            SELECT COALESCE(NULLIF(application_name, ''), '(không tên)') AS "ungDung",
                   COALESCE(state, '?') AS "trangThai",
                   COUNT(*)::int AS so,
                   COALESCE(round(extract(epoch FROM max(now() - COALESCE(state_change, backend_start))))::int, 0) AS "lauNhatGiay"
              FROM pg_stat_activity
             WHERE datname = current_database()
             GROUP BY 1, 2
             ORDER BY so DESC`)
        const [cauHinh]: any[] = await registryPrisma.$queryRawUnsafe(`
            SELECT current_setting('max_connections')::int AS "maxConnections",
                   current_setting('superuser_reserved_connections')::int AS "danhChoSuperuser",
                   (SELECT COUNT(*)::int FROM pg_stat_activity) AS "tongMoiDatabase"`)
        const tongDbNay = theoUngDung.reduce((a, r) => a + Number(r.so), 0)
        res.json({ success: true, data: { cauHinh, tongDbNay, theoUngDung } })
    } catch (e) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})

/* BỘ ĐO BỘ CANH WEBHOOK KIOTVIET: chạy THỬ (không xoá/tạo, không báo, không ghi nhật ký) —
 * trả danh sách webhook từng cửa hàng + lần cuối nhận từng loại tin + cái nào bộ canh SẼ bật lại / SẼ báo.
 * ?thuMoc=<ISO> (02/01/2027): giả như tin hoá đơn về lần cuối lúc đó — đo trên dữ liệu thật xem bộ canh có thấy đúng
 * "KiotViet có hoá đơn mới mà Kengi chưa nhận tin" không, mà không phải chờ một lần hỏng thật. */
router.get('/do-canh-webhook-kiotviet', async (req: Request, res: Response) => {
    try {
        const thuMoc = req.query.thuMoc ? new Date(String(req.query.thuMoc)) : null
        if (thuMoc && isNaN(thuMoc.getTime())) { res.status(400).json({ success: false, error: 'thuMoc phải là ngày giờ ISO' }); return }
        res.json({ success: true, data: await canhWebhookKiotViet(true, { thuMoc }) })
    } catch (e) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})

/* BỘ ĐO HOÁ ĐƠN XML TRONG HỘP THƯ (26/09/2026) — CHẠY THỬ, không ghi gì:
 * đọc hộp thư đã gắn của cửa hàng, liệt kê hoá đơn XML tìm được + sẽ xử lý thế
 * nào (chờ nhập hàng / phiếu chi chờ duyệt / đã có trong sổ). Không có ?storeCode
 * thì chỉ liệt kê cửa hàng nào đã gắn hộp thư.
 * GET /admin/do-hoa-don-xml-email?storeCode=HUTI&soNgay=14
 *   …&tuNgay=YYYY-MM-DD&denNgay=YYYY-MM-DD  (denNgay không tính, ≤ 45 ngày/lượt) — thư CŨ hơn cửa sổ quét tự động;
 *   kèm `thuKhac`: người gửi thư hoá đơn / biên nhận không có XML (dò khoản chi định kỳ chưa vào sổ, 22/12/2026) */
router.get('/do-hoa-don-xml-email', async (req: Request, res: Response) => {
    try {
        const ma = String(req.query.storeCode || '').trim()
        if (!ma) {
            const stores = await registryPrisma.store.findMany({ where: { status: 'active' }, select: { code: true, schema: true } })
            const coHopThu: string[] = []
            for (const st of stores) {
                if (!/^[a-z0-9_]+$/i.test(st.schema)) continue
                const r: any[] = await registryPrisma.$queryRawUnsafe<any[]>(
                    `SELECT COALESCE("mailboxConfig", '') <> '' AS co FROM "${st.schema}"."StoreSettings" WHERE id = 'default'`).catch(() => [] as any[])
                if (r[0]?.co) coHopThu.push(st.code)
            }
            return res.json({ success: true, data: { coHopThu } })
        }
        const store = await registryPrisma.store.findFirst({ where: { code: ma }, select: { schema: true } })
        if (!store) return res.status(404).json({ success: false, error: 'Không thấy cửa hàng' })
        const qTu = String(req.query.tuNgay || '').trim(), qDen = String(req.query.denNgay || '').trim()
        if (qTu || qDen) {
            const tu = new Date(`${qTu}T00:00:00+07:00`), den = new Date(`${qDen}T00:00:00+07:00`)
            const soNgayKhoang = (den.getTime() - tu.getTime()) / 86400_000
            if (!/^\d{4}-\d{2}-\d{2}$/.test(qTu) || !/^\d{4}-\d{2}-\d{2}$/.test(qDen) || !(soNgayKhoang > 0 && soNgayKhoang <= 45)) {
                return res.status(400).json({ success: false, error: 'tuNgay/denNgay dạng YYYY-MM-DD, denNgay sau tuNgay, tối đa 45 ngày' })
            }
            return res.json({ success: true, data: await quetHoaDonXmlEmail(getStorePrisma(store.schema), { cheDo: 'chay-thu', khoang: { tu, den } }) })
        }
        const soNgay = Math.min(45, Math.max(1, Number(req.query.soNgay) || 7))
        res.json({ success: true, data: await quetHoaDonXmlEmail(getStorePrisma(store.schema), { cheDo: 'chay-thu', soNgay }) })
    } catch (e) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})

/* QUÉT HOÁ ĐƠN XML NGAY — GHI THẬT (26/09/2026, chủ shop: "quét ngay luôn đi").
 * Y hệt nút "Quét ngay" ở Hộp Thư: chỉ xếp hàng đợi Nhập Hàng + phiếu chi CHỜ DUYỆT,
 * không gì vào sổ. POST /admin/quet-hoa-don-xml-email?storeCode=KENGISTORE&soNgay=30 */
router.post('/quet-hoa-don-xml-email', async (req: Request, res: Response) => {
    try {
        const ma = String(req.query.storeCode || '').trim()
        const store = await registryPrisma.store.findFirst({ where: { code: ma }, select: { schema: true } })
        if (!store) return res.status(404).json({ success: false, error: 'Không thấy cửa hàng' })
        const soNgay = Number(req.query.soNgay) || undefined
        res.json({ success: true, data: await quetHoaDonXmlEmail(getStorePrisma(store.schema), { cheDo: 'tay', soNgay }) })
    } catch (e) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})

/* HOÁ ĐƠN NẰM TRONG THÂN THƯ, KHÔNG KÈM XML (22/12/2026) — services/hoaDonThanThu.ts, cùng bộ với nút
 * «Trích xuất hoá đơn» ở Hộp thư nhưng theo KHOẢNG NGÀY (≤ 45 ngày/lượt, denNgay không tính).
 * GET  /admin/do-hoa-don-than-thu?storeCode=X&tuNgay=YYYY-MM-DD&denNgay=YYYY-MM-DD — CHẠY THỬ: từng hoá đơn,
 *      đã có trong sổ chưa, và thư tiêu đề hoá đơn mà không bóc được.
 * POST /admin/quet-hoa-don-than-thu {storeCode, tuNgay, denNgay, khoa:[…]} — GHI đúng các khoá đã chọn thành
 *      phiếu chi CHỜ DUYỆT; thiếu `khoa` ⇒ 400 (không ghi hàng loạt hoá đơn cũ khi chưa ai xem). */
async function chayHoaDonThanThu(res: Response, p: any, ghi: boolean) {
    const store = await registryPrisma.store.findFirst({ where: { code: String(p?.storeCode || '').trim() }, select: { schema: true } })
    if (!store) return res.status(404).json({ success: false, error: 'Không thấy cửa hàng' })
    const qTu = String(p?.tuNgay || '').trim(), qDen = String(p?.denNgay || '').trim()
    const tu = new Date(`${qTu}T00:00:00+07:00`), den = new Date(`${qDen}T00:00:00+07:00`)
    const soNgay = (den.getTime() - tu.getTime()) / 86400_000
    if (!/^\d{4}-\d{2}-\d{2}$/.test(qTu) || !/^\d{4}-\d{2}-\d{2}$/.test(qDen) || !(soNgay > 0 && soNgay <= 45)) {
        return res.status(400).json({ success: false, error: 'tuNgay/denNgay dạng YYYY-MM-DD, denNgay sau tuNgay, tối đa 45 ngày' })
    }
    const chi = Array.isArray(p?.khoa) ? p.khoa.map((k: unknown) => String(k)).filter(Boolean) : null
    if (ghi && !chi?.length) return res.status(400).json({ success: false, error: 'Thiếu `khoa`: chạy thử trước, rồi gửi đúng các khoá cần ghi' })
    const sp = getStorePrisma(store.schema)
    const { loadMailboxAccounts } = await import('../lib/hopThuImap')
    const { quetHoaDonThanThu } = await import('../services/hoaDonThanThu')
    const kq = await quetHoaDonThanThu(sp, await loadMailboxAccounts(sp), { tu, den, ghi, ...(ghi ? { chi: chi! } : {}) })
    res.json({ success: true, data: kq })
}
router.get('/do-hoa-don-than-thu', async (req: Request, res: Response) => {
    try { await chayHoaDonThanThu(res, req.query, false) } catch (e) { res.status(500).json({ success: false, error: moTaLoi(e) }) }
})
router.post('/quet-hoa-don-than-thu', async (req: Request, res: Response) => {
    try { await chayHoaDonThanThu(res, req.body, true) } catch (e) { res.status(500).json({ success: false, error: moTaLoi(e) }) }
})

/* GHI KHOẢN CHI CÒN THIẾU + DUYỆT PHIẾU CHI (23/12/2026) — chủ shop xem danh sách rồi bảo ghi và duyệt luôn.
 * POST /admin/ghi-khoan-chi {storeCode, bankAccountId, branchId?, khoan:[…], lyDo?} — CHẠY THỬ: từng khoản mới / đã có /
 *      nghi trùng. Ghi thật cần `apply:true` + `kyVong` đúng con số vừa thấy (lib/ghiKhoanChi); phiếu ra ở trạng thái CHỜ.
 * POST /admin/duyet-phieu-chi {storeCode} — liệt kê phiếu đang chờ. Kèm `ids` + `kyVong {so, tong}` + `apply:true` ⇒ duyệt
 *      đúng các phiếu đó bằng chính hàm của nút «Duyệt» (lib/duyetPhieuChi: đổi trạng thái + ghi sổ cùng khối). */
router.post('/ghi-khoan-chi', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const store = await registryPrisma.store.findFirst({ where: { code: String(b.storeCode || '').trim() }, select: { schema: true } })
        if (!store) return res.status(404).json({ success: false, error: 'Không thấy cửa hàng' })
        const sp = getStorePrisma(store.schema)
        const branchId = String(b.branchId || '').trim() || null
        if (branchId && !await sp.branch.findUnique({ where: { id: branchId }, select: { id: true } })) {
            return res.status(400).json({ success: false, error: 'Không thấy chi nhánh' })
        }
        const ghi = b.apply === true
        const { ghiKhoanChi } = await import('../lib/ghiKhoanChi')
        const kq = await ghiKhoanChi(sp, { khoan: b.khoan, bankAccountId: String(b.bankAccountId || ''), branchId, ghi, kyVong: b.kyVong })
        if (ghi) {
            const { cacheDel } = await import('../lib/cache')
            await cacheDel(`${store.schema}:expenses:*`)
            await sp.auditLog.create({
                data: {
                    userName: 'admin (theo yêu cầu chủ shop)', action: 'ghi-khoan-chi', entity: 'Expense',
                    details: JSON.stringify({ lyDo: String(b.lyDo || '').slice(0, 200), phieu: kq.phieu, noi: kq.noi, loi: kq.loi }),
                },
            })
        }
        res.json({ success: true, data: { ghi, ...kq } })
    } catch (e: any) {
        res.status(e?.status || 500).json({ success: false, error: moTaLoi(e) })
    }
})
router.post('/duyet-phieu-chi', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const store = await registryPrisma.store.findFirst({ where: { code: String(b.storeCode || '').trim() }, select: { schema: true } })
        if (!store) return res.status(404).json({ success: false, error: 'Không thấy cửa hàng' })
        const sp = getStorePrisma(store.schema)
        const ids: string[] | null = Array.isArray(b.ids) ? [...new Set<string>(b.ids.map((x: unknown) => String(x)).filter(Boolean))] : null
        if (ids && (!ids.length || ids.length > 500)) return res.status(400).json({ success: false, error: '`ids` từ 1 đến 500 phiếu' })
        const cho = await sp.expense.findMany({
            where: { status: 'pending', ...(ids ? { id: { in: ids } } : {}) }, orderBy: { date: 'asc' },
            select: { id: true, date: true, amount: true, category: true, paidBy: true, description: true, sourceRef: true },
        })
        const tong = Math.round(cho.reduce((s, e) => s + (Number(e.amount) || 0), 0))
        const { ngayButToan } = await import('../lib/vnTime')
        const phieu = cho.map(e => ({ ...e, date: ngayButToan(e.date) }))
        if (b.apply !== true) return res.json({ success: true, data: { chayThu: true, so: cho.length, tong, thieu: ids ? ids.length - cho.length : 0, phieu } })
        if (!ids) return res.status(400).json({ success: false, error: 'Duyệt thật phải gửi `ids`: chạy thử trước, rồi gửi đúng các phiếu cần duyệt' })
        if (b.kyVong?.so !== cho.length || b.kyVong?.tong !== tong || cho.length !== ids.length) {
            return res.status(409).json({ success: false, error: `Danh sách khác con số đã duyệt — KHÔNG duyệt phiếu nào. Đang chờ ${cho.length}/${ids.length} phiếu, ${tong}đ` })
        }
        const { duyetPhieuChi, loaiHinhCuaHang } = await import('../lib/duyetPhieuChi')
        const loaiHinh = await loaiHinhCuaHang(sp)
        const xong: string[] = [], loi: Array<{ id: string; loi: string }> = []
        // Tuần tự, mỗi phiếu một khối — hỏng phiếu nào phiếu đó vẫn chờ (pool prod = 1)
        for (const e of cho) {
            try { await duyetPhieuChi(sp, e.id, { loaiHinh, schema: store.schema }); xong.push(e.id) }
            catch (err) { loi.push({ id: e.id, loi: moTaLoi(err).slice(0, 200) }) }
        }
        const daDuyet = new Set(xong)
        const tongXong = Math.round(cho.filter(e => daDuyet.has(e.id)).reduce((s, e) => s + (Number(e.amount) || 0), 0))
        await sp.auditLog.create({
            data: {
                userName: 'admin (theo yêu cầu chủ shop)', action: 'duyet-phieu-chi', entity: 'Expense',
                details: JSON.stringify({ lyDo: String(b.lyDo || '').slice(0, 200), so: xong.length, tong: tongXong, loi: loi.length, ids: xong }),
            },
        })
        res.json({ success: true, data: { daDuyet: xong.length, tong: tongXong, loi } })
    } catch (e) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})

/* HUỶ PHIẾU CHI GHI TRÙNG (29/12/2026) — một lần chi mà sổ có hai phiếu: hoá đơn, và dòng sao kê trả chính hoá đơn đó.
 * POST /admin/huy-phieu-chi-trung {storeCode, bo, giu} — CHẠY THỬ: hai phiếu, dòng sao kê sẽ nối lại, bút toán, lý do bị
 *      chặn (nếu có). Ghi thật cần `apply:true` + `kyVong:{tien}` đúng số tiền vừa thấy; huỷ bằng chính hàm của nút
 *      «Huỷ phiếu» (lib/huyPhieuChi). */
router.post('/huy-phieu-chi-trung', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}, bo = String(b.bo || '').trim(), giu = String(b.giu || '').trim()
        const store = await registryPrisma.store.findFirst({ where: { code: String(b.storeCode || '').trim() }, select: { schema: true } })
        if (!store) return res.status(404).json({ success: false, error: 'Không thấy cửa hàng' })
        if (!bo || !giu) return res.status(400).json({ success: false, error: 'Cần `bo` (phiếu huỷ) và `giu` (phiếu giữ)' })
        const sp = getStorePrisma(store.schema)
        const { huyPhieuChi, soatPhieuTrung } = await import('../lib/huyPhieuChi')
        const soat = await soatPhieuTrung(sp, bo, giu)
        if (b.apply !== true) return res.json({ success: true, data: { chayThu: true, ...soat } })
        if (soat.chan.length) return res.status(409).json({ success: false, error: `Chưa huỷ được: ${soat.chan.join('; ')}` })
        if (b.kyVong?.tien !== soat.bo?.tien) return res.status(409).json({ success: false, error: `Khác con số đã duyệt — KHÔNG huỷ. Phiếu đang là ${soat.bo?.tien}đ` })
        const { loaiHinhCuaHang } = await import('../lib/duyetPhieuChi')
        const lyDo = `Ghi trùng với phiếu ${giu}${soat.giu?.hoaDon ? ` (hoá đơn ${soat.giu.hoaDon})` : ''}`
        const p = await huyPhieuChi(sp, bo, { lyDo, thayBang: giu, loaiHinh: await loaiHinhCuaHang(sp), schema: store.schema })
        await sp.auditLog.create({
            data: {
                userName: 'admin (theo yêu cầu chủ shop)', action: 'huy-phieu-chi-trung', entity: 'Expense', entityId: bo,
                details: JSON.stringify({ lyDo: String(b.lyDo || '').slice(0, 200), ...soat }),
            },
        })
        res.json({ success: true, data: { daHuy: p?.status === 'cancelled', ...soat } })
    } catch (e: any) {
        res.status(e?.status || 500).json({ success: false, error: moTaLoi(e) })
    }
})

/* TÌM THƯ THEO NGƯỜI GỬI / TIÊU ĐỀ (22/12/2026) — CHỈ ĐỌC, mở hộp readOnly: dò khoản chi định kỳ chưa vào sổ
 * (biên nhận không có hoá đơn XML, không có mẫu bóc sẵn). BẮT BUỘC có nguoiGui hoặc tieuDe — không lật thư chung chung.
 * GET /admin/tim-thu?storeCode=X&nguoiGui=…&tieuDe=…&tuNgay=&denNgay=[&n=20 (≤80)][&chars=600 (≤4000)] */
router.get('/tim-thu', async (req: Request, res: Response) => {
    try {
        const store = await registryPrisma.store.findFirst({ where: { code: String(req.query.storeCode || '').trim() }, select: { schema: true } })
        if (!store) return res.status(404).json({ success: false, error: 'Không thấy cửa hàng' })
        const nguoiGui = String(req.query.nguoiGui || '').trim(), tieuDe = String(req.query.tieuDe || '').trim()
        if (nguoiGui.length < 4 && tieuDe.length < 4) return res.status(400).json({ success: false, error: 'Cần nguoiGui hoặc tieuDe (từ 4 ký tự)' })
        const tu = new Date(`${String(req.query.tuNgay || '')}T00:00:00+07:00`), den = new Date(`${String(req.query.denNgay || '')}T00:00:00+07:00`)
        if (isNaN(tu.getTime()) || isNaN(den.getTime()) || den <= tu) return res.status(400).json({ success: false, error: 'tuNgay/denNgay dạng YYYY-MM-DD, denNgay sau tuNgay' })
        const n = Math.min(80, Math.max(1, Number(req.query.n) || 20)), soChu = Math.min(4000, Math.max(100, Number(req.query.chars) || 600))
        const { loadMailboxAccounts, withImap, quetTungHop } = await import('../lib/hopThuImap')
        const { htmlToText } = await import('../services/bankEmailParser')
        const { simpleParser } = require('mailparser') as typeof import('mailparser')
        const { xong, loi } = await quetTungHop(await loadMailboxAccounts(getStorePrisma(store.schema)), h => withImap(h, async (client) => {
            const lock = await client.getMailboxLock('INBOX', { readOnly: true })
            try {
                const uids = (await client.search({
                    since: tu, before: den, ...(nguoiGui ? { from: nguoiGui } : {}), ...(tieuDe ? { subject: tieuDe } : {}),
                }, { uid: true }) as number[]) || []
                const thu: Array<{ ngay: string; nguoiGui: string; tieuDe: string; chu: string }> = []
                for (const uid of uids.slice(-n)) {
                    const msg = await client.fetchOne(String(uid), { source: true }, { uid: true }) as any
                    if (!msg?.source) continue
                    const mail = await simpleParser(msg.source)
                    const chu = (mail.text || '').trim().length > 60 ? mail.text! : htmlToText(typeof mail.html === 'string' ? mail.html : '')
                    thu.push({
                        ngay: mail.date ? new Date(mail.date.getTime() + 7 * 3600_000).toISOString().slice(0, 16).replace('T', ' ') : '',
                        nguoiGui: mail.from?.text || '', tieuDe: mail.subject || '', chu: chu.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').slice(0, soChu),
                    })
                }
                return { khop: uids.length, thu }
            } finally { lock.release() }
        }))
        res.json({ success: true, data: { hop: xong.map(x => ({ email: x.h.user, ...x.kq })), loi } })
    } catch (e) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})

/* HOÁ ĐƠN CỬA HÀNG NÀY ĐÃ XUẤT CHO CỬA HÀNG KIA THEO MISA (22/12/2026) — CHỈ ĐỌC. Hai cửa hàng cùng chủ mua bán với nhau:
 * bên mua thiếu phiếu nhập / hoá đơn đầu vào thì hỏi thẳng danh sách HĐ ĐÃ PHÁT HÀNH của bên bán (lib/meInvoice dsHoaDonPhatHanh).
 * MST bên mua lấy từ cấu hình của chính cửa hàng mua — không gửi MST trên URL.
 * GET /admin/hd-misa-ban-cho?ban=X&mua=Y&tu=YYYY-MM-DD&den=YYYY-MM-DD (≤ 31 ngày một lượt) */
router.get('/hd-misa-ban-cho', async (req: Request, res: Response) => {
    try {
        const tu = String(req.query.tu || ''), den = String(req.query.den || '')
        if (!/^\d{4}-\d{2}-\d{2}$/.test(tu) || !/^\d{4}-\d{2}-\d{2}$/.test(den) || den < tu) return res.status(400).json({ success: false, error: 'tu/den dạng YYYY-MM-DD, den không trước tu' })
        const tim = (ma: unknown) => registryPrisma.store.findFirst({ where: { code: String(ma || '').trim() }, select: { schema: true } })
        const ban = await tim(req.query.ban), mua = await tim(req.query.mua)
        if (!ban || !mua) return res.status(404).json({ success: false, error: 'Không thấy cửa hàng bán / mua' })
        const { docKetNoi, dsHoaDonPhatHanh, docHoaDon } = await import('../lib/meInvoice')
        const { mstCuaHang, chuanMst } = await import('../lib/hoaDonDauVao')
        const mst = new Set((await mstCuaHang(getStorePrisma(mua.schema))).map((x: string) => chuanMst(x)).filter(Boolean))
        if (!mst.size) return res.status(400).json({ success: false, error: 'Cửa hàng mua chưa khai mã số thuế' })
        const sp = getStorePrisma(ban.schema)
        const kn = await docKetNoi(sp)
        if (!kn) return res.status(400).json({ success: false, error: 'Cửa hàng bán chưa nhập kết nối meInvoice' })
        const ph = await dsHoaDonPhatHanh(sp, kn, tu, den, { hetGio: Date.now() + 240_000 })
        const tat = ph.tho.map(docHoaDon)
        const dong = tat.filter(h => h.mst && mst.has(chuanMst(h.mst)))
            .map(h => ({ ngay: h.ngay, kyHieu: h.kyHieu, so: h.so, tongTien: h.tongTien, trangThai: h.trangThai }))
        res.json({ success: true, data: {
            tu, den, tongHd: tat.length, khongMst: tat.filter(h => !h.mst).length, soHd: dong.length,
            tongTien: dong.reduce((s, d) => s + (Number(d.tongTien) || 0), 0), dong,
            // ba dấu «đọc thiếu» — có là KHÔNG được kết luận tháng đó đủ
            khongDocDuoc: ph.khongDocDuoc, ngayCat: ph.ngayCat, docDo: ph.docDo, thieu: ph.thieu, loiDoc: ph.loiDoc,
        } })
    } catch (e) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})

/* HOÁ ĐƠN QUẢNG CÁO TIKTOK TRONG HỘP THƯ (08/12/2026) — services/hoaDonTikTokEmail.ts.
 * GET  /admin/do-hoa-don-tiktok-email?storeCode=X&soNgay=90[&vanBan=1] — CHẠY THỬ, không ghi;
 *      vanBan=1 kèm chữ PDF của tệp đọc HỎNG (≤3 tệp) để sửa bộ đọc mà không phải đoán.
 * POST /admin/quet-hoa-don-tiktok-email?storeCode=X&soNgay=90 — GHI: chỉ phiếu chi CHỜ DUYỆT,
 *      không gì vào sổ; chạy lại không đẻ trùng (khoá TIKTOK|MST|số). */
router.get('/do-hoa-don-tiktok-email', async (req: Request, res: Response) => {
    try {
        const store = await registryPrisma.store.findFirst({ where: { code: String(req.query.storeCode || '').trim() }, select: { schema: true } })
        if (!store) return res.status(404).json({ success: false, error: 'Không thấy cửa hàng' })
        const { quetHoaDonTikTokEmail } = await import('../services/hoaDonTikTokEmail')
        res.json({ success: true, data: await quetHoaDonTikTokEmail(getStorePrisma(store.schema), {
            cheDo: 'chay-thu', soNgay: Number(req.query.soNgay) || undefined, kemVanBan: String(req.query.vanBan || '') === '1',
        }) })
    } catch (e) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})
router.post('/quet-hoa-don-tiktok-email', async (req: Request, res: Response) => {
    try {
        const store = await registryPrisma.store.findFirst({ where: { code: String(req.query.storeCode || '').trim() }, select: { schema: true } })
        if (!store) return res.status(404).json({ success: false, error: 'Không thấy cửa hàng' })
        const { quetHoaDonTikTokEmail } = await import('../services/hoaDonTikTokEmail')
        res.json({ success: true, data: await quetHoaDonTikTokEmail(getStorePrisma(store.schema), {
            cheDo: 'tay', soNgay: Number(req.query.soNgay) || undefined,
        }) })
    } catch (e) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})

/* TỰ KIỂM KHO ẢNH SẢN PHẨM (27/09/2026): ghi ảnh thử → đọc qua đường công khai → xoá.
 * POST /admin/thu-kho-anh-san-pham — không đụng dữ liệu cửa hàng nào. */
router.post('/thu-kho-anh-san-pham', async (_req: Request, res: Response) => {
    try {
        const { thuKhoAnh } = await import('../lib/anhSanPham')
        res.json({ success: true, data: await thuKhoAnh() })
    } catch (e) {
        res.status(500).json({ success: false, error: moTaLoi(e) })
    }
})

router.get('/do-bo-nho', async (_req: Request, res: Response) => {
    const v8 = await import('v8')
    const m = process.memoryUsage()
    const mb = (n: number) => Math.round(n / 1048576)
    const h = v8.getHeapStatistics()
    res.json({
        success: true,
        data: {
            chayDuocGiay: Math.round(process.uptime()),
            rssMB: mb(m.rss),
            heapUsedMB: mb(m.heapUsed),
            heapTotalMB: mb(m.heapTotal),
            externalMB: mb(m.external),
            arrayBuffersMB: mb(m.arrayBuffers),
            heapTranMB: mb(h.heap_size_limit),
            client: thongKeClientStore(),
            cgroup: docCgroup(),
            thuMuc: doThuMuc(['/app/public/uploads', '/tmp', '/app/dist']),
            // 27/10/2026: đỉnh RAM từ lúc bản máy khởi động + yêu cầu đang chạy lúc đỉnh (lib/canhBoNho.ts),
            // bộ đệm trong máy (prod không có Redis — giữ tới 1000 mục, mục hết hạn chỉ xoá khi bị đọc lại)
            dinh: dinhBoNho(),
            dangChay: chupBoNho().dangChay,
            boDem: thongKeBoDemTrongMay(),
        },
    })
})

/* Cloud Run giết theo SỐ CỦA CGROUP, không theo rss của Node: file ghi xuống đĩa
 * trong container cũng tính vào đó (đĩa Cloud Run nằm trong RAM). Tách anon (tiến
 * trình) / file (đệm đọc ghi) / shmem (tmpfs) để biết phần nào phình. */
function docCgroup() {
    const doc = (p: string) => { try { return require('fs').readFileSync(p, 'utf8') } catch { return '' } }
    const mb = (n: number) => Math.round(n / 1048576)
    const v2 = doc('/sys/fs/cgroup/memory.current')
    const stat = doc('/sys/fs/cgroup/memory.stat') || doc('/sys/fs/cgroup/memory/memory.stat')
    const lay = (ten: string) => {
        // '\\d' — viết '\d' trong chuỗi thường là chữ 'd' trơn, regex không bao giờ khớp số (anon/file/shmem ra null tới 27/10/2026)
        const m = stat.match(new RegExp('(?:^|\\n)' + ten + ' (\\d+)'))
        return m ? mb(Number(m[1])) : null
    }
    const dungMB = v2 ? mb(Number(v2.trim())) : (Number(doc('/sys/fs/cgroup/memory/memory.usage_in_bytes').trim()) ? mb(Number(doc('/sys/fs/cgroup/memory/memory.usage_in_bytes').trim())) : null)
    return { dungMB, anonMB: lay('anon'), fileMB: lay('file'), shmemMB: lay('shmem'), slabMB: lay('slab'), sockMB: lay('sock') }
}

/** Kích thước các thư mục ghi được — file ở đây là RAM trên Cloud Run. */
function doThuMuc(duongDan: string[]) {
    const fs = require('fs'), path = require('path')
    const quet = (goc: string) => {
        let so = 0, byte = 0
        const di = (d: string, sau: number) => {
            if (sau > 6 || so > 20000) return
            let muc: any[] = []
            try { muc = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
            for (const m of muc) {
                const p = path.join(d, m.name)
                if (m.isDirectory()) di(p, sau + 1)
                else { try { byte += fs.statSync(p).size; so++ } catch { /* file vừa bị xoá */ } }
            }
        }
        if (!fs.existsSync(goc)) return { duong: goc, co: false }
        di(goc, 0)
        return { duong: goc, co: true, soFile: so, MB: Math.round(byte / 1048576) }
    }
    return duongDan.map(quet)
}

/* ─── GET /admin/do-chuyen-don — NGHIỆM THU truy vấn chọn đơn để lên phiếu ───
 * (12/09/2026) processNewOrders trước đây lấy MỌI đơn ở trạng thái lên phiếu rồi
 * nạp từng đơn kèm items mới hỏi "đã có phiếu chưa" → mỗi lượt nạp lại hàng nghìn
 * đơn cũ, máy chủ leo tới trần 512 MiB rồi bị giết. Nay lọc thẳng trong truy vấn.
 * Bộ đo này chạy CẢ HAI phép đếm trên dữ liệu thật và kiểm bất biến:
 *      cũ = mới + đã có phiếu
 * Lệch một đơn nghĩa là phép lọc mới bỏ sót hoặc ôm dư — phải xem lại trước khi tin. */
router.get('/do-chuyen-don', async (req: Request, res: Response) => {
    try {
        const ma = String(req.query.store || 'KENGISTORE').trim()
        const store = await registryPrisma.store.findFirst({ where: { code: ma }, select: { schema: true, name: true, code: true } })
        if (!store) { res.status(404).json({ success: false, error: `Không tìm thấy cửa hàng ${ma}` }); return }
        const sp: any = getStorePrisma(store.schema)

        const { TRANG_THAI_DUOC_LEN_PHIEU } = await import('../lib/donDuocXoa')
        const ds = TRANG_THAI_DUOC_LEN_PHIEU.filter(t => /^[A-Za-z_]+$/.test(t)).map(t => `'${t}'`).join(',')
        const han = new Date(Date.now() - 24 * 3600_000)
        const dieuKienChung = `o.status IN (${ds})
              AND (o."khongKhopSku" = false OR o."khongKhopLuc" IS NULL OR o."khongKhopLuc" < $2)`

        const kenh: any[] = await sp.onlineChannel.findMany({ select: { id: true, name: true, platform: true } })
        const bang: any[] = []
        // TUẦN TỰ — pool prod = 1, Promise.all ở đây là tự cạn kết nối
        for (const k of kenh) {
            const dem = async (them: string) => {
                const r: any[] = await sp.$queryRawUnsafe(
                    `SELECT COUNT(*)::int AS so FROM "OnlineOrder" o
                       LEFT JOIN "Transaction" t ON t."receiptNumber" = 'ONLINE-' || o."orderNumber"
                      WHERE o."channelId" = $1 AND ${dieuKienChung} ${them}`, k.id, han)
                return Number(r[0]?.so || 0)
            }
            const cu = await dem('')                       // cách cũ: không quan tâm đã có phiếu chưa
            const moi = await dem('AND t.id IS NULL')      // cách mới: chỉ đơn chưa có phiếu
            const daCoPhieu = await dem('AND t.id IS NOT NULL')
            bang.push({
                kenh: k.name, san: k.platform,
                cachCu: cu, cachMoi: moi, daCoPhieu,
                khop: cu === moi + daCoPhieu,
                giamPhanTram: cu > 0 ? Math.round((1 - moi / cu) * 100) : 0,
            })
        }
        const tongCu = bang.reduce((a, b) => a + b.cachCu, 0)
        const tongMoi = bang.reduce((a, b) => a + b.cachMoi, 0)
        res.json({
            success: true,
            data: {
                cuaHang: store.name, tongCu, tongMoi,
                giamPhanTram: tongCu > 0 ? Math.round((1 - tongMoi / tongCu) * 100) : 0,
                khopHet: bang.every(b => b.khop),
                tranMoiLuot: 500,
                bang,
                yNghia: 'cachCu = số đơn mỗi lượt TRƯỚC đây nạp lên (kèm toàn bộ dòng hàng); cachMoi = số đơn thật sự cần chuyển; khop = cũ bằng mới cộng đã có phiếu',
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message || String(err) })
    }
})

/**
 * ĐẾM ĐƠN SHOPEE TRÊN SÀN so với KENGI — GET /admin/dem-don-san-thieu?storeCode=KENGISTORE&thang=2026-01[&kenh=<id>]
 *
 * Chủ shop 11/11/2026: "chưa kéo về hết đủ đơn á" (cần doanh thu cả năm để báo cáo; phiếu đơn sàn sớm nhất trong Kengi là 21/03/2026).
 * ĐO trước khi kéo: hỏi sàn danh sách MÃ ĐƠN đặt trong một tháng (giờ VN) của từng gian Shopee, so với phiếu ONLINE-SPE-<mã> và
 * đơn gốc SPE-<mã> đang có. Trả số đếm theo trạng thái sàn + vài mã mẫu — không trả thông tin khách.
 * CHỈ ĐỌC với CSDL đơn / phiếu (không tạo đơn, không tạo phiếu, không trừ kho). moDichVuShopee có thể làm mới token của kênh như
 * mọi lượt đồng bộ thường. Một tháng / lượt (hạn 200 giây); chạm hạn ⇒ `chamTran` = true, số của gian đó CHƯA đủ.
 */
router.get('/dem-don-san-thieu', async (req: Request, res: Response) => {
    try {
        const storeCode = String(req.query.storeCode || '').trim()
        const thang = String(req.query.thang || '').trim()
        const kenhLoc = String(req.query.kenh || '').trim()
        if (!storeCode || !/^\d{4}-(0[1-9]|1[0-2])$/.test(thang)) { res.status(400).json({ success: false, error: 'cần storeCode và thang=YYYY-MM' }); return }
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const [nam, th] = thang.split('-').map(Number) as [number, number]
        // tháng theo giờ Việt Nam
        const tu = new Date(Date.UTC(nam, th - 1, 1) - 7 * 3600_000)
        const den = new Date(Math.min(Date.UTC(nam, th, 1) - 7 * 3600_000, Date.now()))
        if (den <= tu) { res.status(400).json({ success: false, error: 'tháng chưa tới' }); return }

        const kenh: any[] = await sp.onlineChannel.findMany({ where: { platform: 'shopee', ...(kenhLoc ? { id: kenhLoc } : {}) }, orderBy: { name: 'asc' } })
        const { moDichVuShopee } = await import('../lib/shopeeTuQuan')
        const batDau = Date.now()
        const ra: any[] = []
        for (const ch of kenh) {
            const dong: any = { kenhId: ch.id, ten: ch.name, trangThaiKenh: ch.status }
            try {
                if (!ch.accessToken) { dong.loi = 'kênh chưa có token'; ra.push(dong); continue }
                const conLai = 200_000 - (Date.now() - batDau)
                if (conLai < 15_000) { dong.loi = 'hết giờ trước khi tới gian này — gọi lại với &kenh=' + ch.id; dong.chamTran = true; ra.push(dong); continue }
                const svc: any = await moDichVuShopee(sp, ch)
                if (svc.loiLamMoiToken) { dong.loi = 'token: ' + String(svc.loiLamMoiToken).slice(0, 200); ra.push(dong); continue }
                const { don, chamTran, dungO }: { don: { sn: string; status: string }[]; chamTran: boolean; dungO: string | null } = await svc.lietKeMaDonTheoNgayDat(tu, den, conLai - 10_000)
                dong.chamTran = chamTran; if (dungO) dong.dungO = dungO
                dong.trenSan = don.length
                const dem = (ds: { status: string }[]) => { const m: Record<string, number> = {}; for (const d of ds) m[d.status || '?'] = (m[d.status || '?'] || 0) + 1; return m }
                dong.trenSanTheoTrangThai = dem(don)
                // so với Kengi theo lô 1.000 (pool prod = 1 ⇒ tuần tự)
                const phieu = new Map<string, string>()
                const donGoc = new Set<string>()
                for (let i = 0; i < don.length; i += 1000) {
                    const lo = don.slice(i, i + 1000).map(d => d.sn)
                    for (const t of await sp.transaction.findMany({ where: { receiptNumber: { in: lo.map(s => 'ONLINE-SPE-' + s) } }, select: { receiptNumber: true, status: true } })) phieu.set(String(t.receiptNumber).slice(11), String(t.status))
                    for (const o of await sp.onlineOrder.findMany({ where: { orderNumber: { in: lo.map(s => 'SPE-' + s) } }, select: { orderNumber: true } })) donGoc.add(String(o.orderNumber).slice(4))
                }
                const coPhieu = don.filter(d => phieu.has(d.sn))
                const chiCoDon = don.filter(d => !phieu.has(d.sn) && donGoc.has(d.sn))
                const thieu = don.filter(d => !phieu.has(d.sn) && !donGoc.has(d.sn))
                dong.coPhieu = coPhieu.length
                dong.phieuTheoTrangThai = (() => { const m: Record<string, number> = {}; for (const d of coPhieu) { const k = phieu.get(d.sn)!; m[k] = (m[k] || 0) + 1 } return m })()
                // phiếu còn hiệu lực mà sàn nói ĐÃ HUỶ ⇒ doanh thu đang ghi thừa
                dong.phieuHieuLucMaSanHuy = coPhieu.filter(d => d.status === 'CANCELLED' && ['completed', 'partial'].includes(phieu.get(d.sn)!)).length
                dong.chiCoDonGocChuaLenPhieu = chiCoDon.length
                dong.chiCoDonGocTheoTrangThai = dem(chiCoDon)
                dong.thieuHan = thieu.length
                dong.thieuTheoTrangThai = dem(thieu)
                dong.mauThieu = thieu.filter(d => d.status === 'COMPLETED').slice(0, 5).map(d => d.sn)
            } catch (e: any) {
                dong.loi = String(e?.message || e).slice(0, 300)
            }
            ra.push(dong)
        }
        res.json({ success: true, data: { storeCode, thang, tu: tu.toISOString(), den: den.toISOString(), giay: Math.round((Date.now() - batDau) / 1000), kenh: ra } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message || String(err) })
    }
})

/**
 * KÉO BÙ ĐƠN SHOPEE CŨ — POST /admin/keo-bu-don-san { storeCode, kenh, tu:'YYYY-MM-DD', den:'YYYY-MM-DD', apply?, gioiHan? }
 *
 * Chủ shop KENGISTORE 11/11/2026 chọn: kéo đơn cũ về thành PHIẾU THẬT nhưng KHÔNG TRỪ KHO (lib/dauKeoBu.ts, lib/keoBuDonSan.ts).
 * MẶC ĐỊNH CHẠY THỬ (chỉ đọc): đếm đơn sàn đã hoàn thành mà Kengi chưa có, cộng tiền theo tháng, soát sơ SKU. `apply: true` mới
 * ghi: tạo đơn gốc mang dấu kéo bù rồi lập phiếu doanh thu — không trừ kho, không thẻ kho, không bút toán, không thông báo.
 * Ngày theo giờ Việt Nam, tính cả ngày `den`; khoảng tối đa 31 ngày / lượt. Hết ~200 giây thì dừng, trả `conLai` — gọi lại là chạy
 * tiếp (đơn đã nhập bị loại ở bước so với Kengi). Một gian một lượt.
 */
router.post('/keo-bu-don-san', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const storeCode = String(b.storeCode || '').trim()
        const kenhId = String(b.kenh || '').trim()
        const laNgay = (v: any) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v + 'T00:00:00Z'))
        if (!storeCode || !kenhId || !laNgay(b.tu) || !laNgay(b.den) || b.den < b.tu) { res.status(400).json({ success: false, error: 'cần storeCode, kenh, tu, den (YYYY-MM-DD)' }); return }
        const tu = new Date(Date.parse(b.tu + 'T00:00:00Z') - 7 * 3600_000)
        const den = new Date(Math.min(Date.parse(b.den + 'T00:00:00Z') - 7 * 3600_000 + 86400_000, Date.now()))
        if ((den.getTime() - tu.getTime()) / 86400_000 > 31.01) { res.status(400).json({ success: false, error: 'tối đa 31 ngày một lượt' }); return }
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const ch = await sp.onlineChannel.findFirst({ where: { id: kenhId, platform: { in: ['shopee', 'tiktok'] } } })
        if (!ch) { res.status(404).json({ success: false, error: 'không thấy gian Shopee / TikTok này' }); return }
        const nguon = await moNguonDonSan(sp, ch)
        if (typeof nguon === 'string') { res.status(409).json({ success: false, error: nguon }); return }
        const { keoBuDonSan } = await import('../lib/keoBuDonSan')
        const kq = await keoBuDonSan(sp, ch, nguon, { tu, den, apply: b.apply === true, hanMs: 200_000, gioiHan: Math.min(5000, Math.max(1, Number(b.gioiHan) || 5000)) })
        if (kq.apply) console.log(`[KeoBu] ${storeCode} ${ch.name} ${b.tu}→${b.den}: nhập ${kq.daNhap}, lên phiếu ${kq.lenPhieu}, không nối được hàng ${kq.khongNoiDuocHang}, lỗi ${kq.loi.length}, còn ${kq.conLai}`)
        res.json({ success: true, data: { storeCode, kenh: ch.name, tu: b.tu, den: b.den, ...kq } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message || String(err) })
    }
})

/**
 * SỬA NGÀY TẠO PHIẾU KÉO BÙ — POST /admin/sua-ngay-phieu-keo-bu { storeCode, apply? }
 * Phiếu kéo bù lập 11–12/11/2026 có transactionDate đúng ngày đặt đơn nhưng createdAt = lúc kéo ⇒ màn xếp theo ngày tạo dồn hết về
 * hôm kéo (chủ shop 12/11: "đơn ngày nào gán ngày đó chứ"). Đặt createdAt = transactionDate cho phiếu mang dấu kéo bù. CHỈ đổi cột
 * ngày tạo của phiếu; không đụng tiền, kho, dòng hàng. MẶC ĐỊNH CHẠY THỬ (đếm). Chạy lại ra 0.
 */
router.post('/sua-ngay-phieu-keo-bu', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const storeCode = String(b.storeCode || '').trim()
        const store = storeCode ? await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } }) : null
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const { DAU_KEO_BU } = await import('../lib/dauKeoBu')
        const DK = `"notes" LIKE $1 AND "receiptNumber" LIKE 'ONLINE-%' AND "transactionDate" IS NOT NULL AND "createdAt" <> "transactionDate"`
        const dem: any[] = await sp.$queryRawUnsafe(
            `SELECT COUNT(*)::int AS "canSua", MIN("createdAt") AS "taoSomNhat", MAX("createdAt") AS "taoMuonNhat", MIN("transactionDate") AS "banSomNhat", MAX("transactionDate") AS "banMuonNhat" FROM "Transaction" WHERE ${DK}`, `%${DAU_KEO_BU}%`)
        let daSua = 0
        if (b.apply === true) daSua = Number(await sp.$executeRawUnsafe(`UPDATE "Transaction" SET "createdAt" = "transactionDate" WHERE ${DK}`, `%${DAU_KEO_BU}%`))
        const con: any[] = await sp.$queryRawUnsafe(`SELECT COUNT(*)::int AS n FROM "Transaction" WHERE ${DK}`, `%${DAU_KEO_BU}%`)
        res.json({ success: true, data: { storeCode, apply: b.apply === true, ...dem[0], daSua, conLai: Number(con[0]?.n || 0) } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message || String(err) })
    }
})

/** Mở dịch vụ sàn của một gian thành nguồn đơn cho kéo bù; token hỏng ⇒ trả câu lỗi (chuỗi) */
async function moNguonDonSan(sp: any, ch: any): Promise<import('../lib/keoBuDonSan').NguonDonSan | string> {
    const { nguonShopee, nguonTikTok } = await import('../lib/keoBuDonSan')
    if (ch.platform === 'shopee') {
        const { moDichVuShopee } = await import('../lib/shopeeTuQuan')
        const svc: any = await moDichVuShopee(sp, ch)
        return svc.loiLamMoiToken ? 'token gian: ' + String(svc.loiLamMoiToken).slice(0, 200) : nguonShopee(svc)
    }
    const { moDichVuTikTok } = await import('../lib/tiktokPilot')
    const svc: any = await moDichVuTikTok(sp, ch)
    return svc.loiLamMoiToken ? 'token gian: ' + String(svc.loiLamMoiToken).slice(0, 200) : nguonTikTok(svc)
}

/**
 * XỬ LÝ ĐƠN KẸT — POST /admin/xu-ly-don-ket { storeCode, kenh, truoc?: 'YYYY-MM-DD' (mặc định 2026-11-01), apply?, gioiHan? }
 *
 * Đơn ĐÃ CÓ trong Kengi, sàn đã hoàn thành, đặt trước mốc `truoc`, mà chưa lên phiếu vì dòng hàng không nối được hàng kho
 * (lib/keoBuDonSan.xuLyDonKet). Gian Shopee: hỏi lại sàn chi tiết đơn để lấy mã phân loại rồi thay dòng hàng; mọi sàn: chép ánh xạ
 * SKU sang sàn còn thiếu khi mã đó chỉ trỏ MỘT hàng kho. Đơn xử lý được gắn dấu kéo bù ⇒ phiếu doanh thu, KHÔNG trừ kho.
 * MẶC ĐỊNH CHẠY THỬ (chỉ đọc CSDL). Hết ~200 giây thì dừng — gọi lại là chạy tiếp.
 */
router.post('/xu-ly-don-ket', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const storeCode = String(b.storeCode || '').trim()
        const kenhId = String(b.kenh || '').trim()
        const truocChu = b.truoc === undefined ? '2026-11-01' : String(b.truoc)
        if (!storeCode || !kenhId || !/^\d{4}-\d{2}-\d{2}$/.test(truocChu) || !Number.isFinite(Date.parse(truocChu + 'T00:00:00Z'))) { res.status(400).json({ success: false, error: 'cần storeCode, kenh, truoc (YYYY-MM-DD)' }); return }
        const truoc = new Date(Date.parse(truocChu + 'T00:00:00Z') - 7 * 3600_000)
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const ch = await sp.onlineChannel.findFirst({ where: { id: kenhId } })
        if (!ch) { res.status(404).json({ success: false, error: 'không thấy gian này' }); return }
        // chỉ Shopee cần hỏi lại sàn (dòng hàng bản cũ thiếu mã phân loại); sàn khác dùng dòng hàng đang lưu
        let nguon: any = null
        if (ch.platform === 'shopee') {
            nguon = await moNguonDonSan(sp, ch)
            if (typeof nguon === 'string') { res.status(409).json({ success: false, error: nguon }); return }
        }
        const { xuLyDonKet } = await import('../lib/keoBuDonSan')
        const kq = await xuLyDonKet(sp, ch, nguon, { truoc, apply: b.apply === true, hanMs: 200_000, gioiHan: Math.min(5000, Math.max(1, Number(b.gioiHan) || 5000)) })
        if (kq.apply) console.log(`[DonKet] ${storeCode} ${ch.name} (${ch.platform}): lên phiếu ${kq.lenPhieu}, vẫn kẹt ${kq.vanKet}, chép ánh xạ ${kq.anhXaChep.length}, lỗi ${kq.loi.length}`)
        res.json({ success: true, data: { storeCode, kenh: ch.name, san: ch.platform, truoc: truocChu, ...kq } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message || String(err) })
    }
})

/**
 * SHOPEE MII — ĐỌC THỬ CHỈ ĐỌC (30/11/2026, services/miiShopee.ts). POST /admin/mii-thu { storeCode, link? }
 * Tải tệp Google Sheet S-Retail chia sẻ cho cửa hàng (quyền Drive của cửa hàng), đọc tab giá + tab đơn, ghép với hàng kho —
 * KHÔNG ghi gì: không lưu đơn, không bảng giá, không nhật ký lượt, không phiếu/kho/nợ (chayLuotMii luu:false).
 * Để đo trên prod trước khi chủ shop bật kênh: tài khoản nào đang đọc, Google trả lỗi gì, bao nhiêu đơn đủ điều kiện
 * lên phiếu, mã nào chưa nối / thiếu giá. Không có link thì đọc tệp của kênh MII đang có.
 */
router.post('/mii-thu', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const storeCode = String(b.storeCode || '').trim()
        if (!storeCode) { res.status(400).json({ success: false, error: 'cần storeCode' }); return }
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const M = await import('../lib/miiShopee')
        const { chayLuotMii } = await import('../services/miiShopee')
        const maTep = b.link ? M.maTepTuLink(String(b.link)) : null
        if (b.link && !maTep) { res.status(400).json({ success: false, error: 'link không phải tệp Google Sheet' }); return }
        const kenh = await sp.onlineChannel.findFirst({ where: { platform: M.NEN_TANG_MII }, select: { id: true, name: true, status: true, syncEnabled: true, lastSyncAt: true, shopId: true, shopUrl: true } })
        if (!maTep && !kenh) { res.status(404).json({ success: false, error: 'cửa hàng chưa có kênh Shopee MII — gửi kèm link' }); return }
        const kq = await chayLuotMii(sp, kenh, { luu: false, ghiSo: false, nguon: 'thu', maTep: maTep || undefined })
        res.json({
            success: true,
            data: {
                storeCode,
                kenh: kenh ? { id: kenh.id, name: kenh.name, status: kenh.status, tuGhiSo: !!kenh.syncEnabled, lastSyncAt: kenh.lastSyncAt } : null,
                ...kq,
                giuLai: kq.giuLai.slice(0, 40), chuaNoi: kq.chuaNoi.slice(0, 80), thieuGia: kq.thieuGia.slice(0, 80),
                soGiuLai: kq.giuLai.length, soChuaNoi: kq.chuaNoi.length, soThieuGia: kq.thieuGia.length,
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: moTaLoi(err) })
    }
})

/**
 * XUẤT HOÁ ĐƠN CHO MỘT ĐƠN SHOPEE MII (18/12/2026, services/hoaDonMii.ts) — POST /admin/xuat-hd-mii
 *   { storeCode, sn, nguoiMua?: { buyerName, buyerTaxCode, buyerAddress, buyerEmail, buyerPhone, buyerIdNo }, tongTien? }
 *       chạy thử: đi hết mọi chốt, trả nội dung sẽ gửi (xemThu), KHÔNG gửi nhà cung cấp, KHÔNG ghi
 *   { …, tongTien, apply: true }   XUẤT THẬT một hoá đơn — bắt buộc kèm tongTien để đối chiếu với số tiền sẽ xuất
 *   { …, chapNhanChuaDoiSoat: true }   đơn chưa lên bảng đối soát: lấy số người mua trả ghi ở đơn (chủ shop phải gật)
 * Hoá đơn đã lên cơ quan thuế không rút lại được ⇒ một đơn một lệnh, không nhận danh sách.
 */
router.post('/xuat-hd-mii', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const storeCode = String(b.storeCode || '').trim()
        const apply = b.apply === true
        if (!storeCode || typeof b.sn !== 'string' || !b.sn.trim()) { res.status(400).json({ success: false, error: 'cần storeCode và sn (một mã đơn)' }); return }
        const tongTien = b.tongTien === undefined || b.tongTien === null ? null : Number(b.tongTien)
        if (tongTien !== null && !(Number.isSafeInteger(tongTien) && tongTien > 0)) { res.status(400).json({ success: false, error: 'tongTien phải là số đồng nguyên dương' }); return }
        if (apply && tongTien === null) { res.status(400).json({ success: false, error: 'xuất thật cần tongTien — số tiền trên hoá đơn, để đối chiếu' }); return }
        const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const n = b.nguoiMua && typeof b.nguoiMua === 'object' ? b.nguoiMua : {}
        const nguoiMua: Record<string, string> = {}
        for (const k of ['buyerName', 'buyerTaxCode', 'buyerAddress', 'buyerEmail', 'buyerPhone', 'buyerIdNo']) {
            if (n[k] !== undefined && n[k] !== null && String(n[k]).trim()) nguoiMua[k] = String(n[k]).trim()
        }
        const { xuatHoaDonMii } = await import('../services/hoaDonMii')
        const kq = await xuatHoaDonMii(getStorePrisma(store.schema), { sn: b.sn, nguoiMua, tongTien, chapNhanChuaDoiSoat: b.chapNhanChuaDoiSoat === true }, { ghi: apply })
        if (apply) console.log(`[HdMii] ${storeCode} ${kq.sn}: ${kq.daXuat ? `đã xuất số ${kq.soHoaDon}` : `không xuất — ${kq.loi.join('; ')}`}`)
        res.status(kq.ok ? 200 : 400).json({ success: kq.ok, data: kq, ...(kq.ok ? {} : { error: kq.loi.join('; ') }) })
    } catch (err: any) {
        res.status(500).json({ success: false, error: moTaLoi(err) })
    }
})

/**
 * BẢNG ĐỐI SOÁT CỦA S-RETAIL (19/12/2026, services/doiSoatMii.ts) — POST /admin/mii-doi-soat { storeCode, link?, ghi? }
 *   không link, không ghi   xem: link đang nối, lần đọc gần nhất, các kỳ đã lưu
 *   link                    đọc thử tệp đó, KHÔNG ghi gì
 *   ghi: true               lưu link (nếu có) rồi đọc và lưu các kỳ. Chỉ lưu đơn giá để xuất hoá đơn — không xuất hoá đơn nào
 */
router.post('/mii-doi-soat', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const store = await prisma.store.findFirst({ where: { code: String(b.storeCode || '').trim() }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const D = await import('../services/doiSoatMii')
        const link = String(b.link || '').trim()
        if (b.ghi === true) {
            if (link && !(await D.luuLinkDoiSoat(sp, link))) { res.status(400).json({ success: false, error: 'link không phải tệp Google Sheet' }); return }
            const luot = await D.docDoiSoat(sp, { cachPhut: 1 })
            res.json({ success: true, data: { luot, ...(await D.tomTatDoiSoat(sp)) } })
            return
        }
        const thu = link ? await D.docThuDoiSoat(sp, link) : null
        if (link && !thu) { res.status(400).json({ success: false, error: 'link không phải tệp Google Sheet' }); return }
        res.json({ success: true, data: thu ?? await D.tomTatDoiSoat(sp) })
    } catch (err: any) {
        res.status(500).json({ success: false, error: moTaLoi(err) })
    }
})

/**
 * TỰ XUẤT HOÁ ĐƠN CHO ĐƠN SHOPEE MII (19/12/2026, services/hoaDonMii.ts) — POST /admin/tu-xuat-mii, cùng công tắc với web
 *   { storeCode, tu: 'YYYY-MM-DD' }                  xem, CHỈ ĐỌC: công tắc, bảng đối soát, bật từ ngày giao đó thì bao nhiêu đơn, bao nhiêu
 *                                                    tiền, lượt đêm kế tiếp ra được bao nhiêu tờ
 *   { storeCode, tu, bat: true, soDon, tongTien }    BẬT — soDon + tongTien là con số chủ shop đã gật; khác số hiện tại ⇒ 409, không bật
 *   { storeCode, bat: false }                        tắt
 */
router.post('/tu-xuat-mii', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const store = await prisma.store.findFirst({ where: { code: String(b.storeCode || '').trim() }, select: { code: true, schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const tu = String(b.tu || '').trim()
        if (b.bat === false) {
            const { datTuXuatMii } = await import('./einvoice')
            const data = await datTuXuatMii(sp, null)
            if (!data) { res.status(400).json({ success: false, error: 'cửa hàng chưa cấu hình nhà cung cấp hoá đơn điện tử' }); return }
            console.log(`[HdMii] ${store.code}: tắt tự xuất đơn Shopee MII`)
            res.json({ success: true, data }); return
        }
        const { batTuXuatMii, xemTuXuatMii } = await import('../services/hoaDonMii')
        if (b.bat === true) {
            if (!Number.isSafeInteger(b.soDon) || !Number.isSafeInteger(b.tongTien) || b.soDon < 0 || b.tongTien < 0) {
                res.status(400).json({ success: false, error: 'bật cần soDon và tongTien — con số chủ shop đã gật' }); return
            }
            const kq = await batTuXuatMii(sp, { tu, soDon: b.soDon, tongTien: b.tongTien })
            console.log(`[HdMii] ${store.code}: bật tự xuất đơn Shopee MII từ ${tu} — ${kq.ok ? `đã bật, ${kq.soDon} đơn` : kq.loi}`)
            res.status(kq.ok ? 200 : 'lech' in kq ? 409 : 400).json({ success: kq.ok, data: kq, ...(kq.ok ? {} : { error: kq.loi }) }); return
        }
        const kq = await xemTuXuatMii(sp, tu)
        if ('loi' in kq) { res.status(400).json({ success: false, error: kq.loi }); return }
        res.json({ success: true, data: kq })
    } catch (err: any) {
        res.status(500).json({ success: false, error: moTaLoi(err) })
    }
})

/**
 * ĐỔI HÀNG TRÊN PHIẾU SHOPEE MII ĐÃ LÊN (20/12/2026, services/doiHangPhieuMii.ts) — POST /admin/mii-doi-hang-phieu
 *   { storeCode, modelId }                                  chạy thử, CHỈ ĐỌC: phiếu nào đổi sang mặt hàng đang nối tay, phiếu nào bỏ qua, tồn trước/sau
 *   { storeCode, modelId, apply: true, soPhieu, sangSku }   GHI — soPhieu + sangSku là con số chủ shop đã gật; khác số hiện tại ⇒ 409, không ghi
 * Đổi dòng phiếu, dòng đơn, thẻ kho và tồn hai mã. Không đụng tiền, nợ, bút toán; phiếu đã có hoá đơn điện tử thì để nguyên.
 */
router.post('/mii-doi-hang-phieu', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const modelId = String(b.modelId || '').trim()
        if (!/^\d{4,20}$/.test(modelId)) { res.status(400).json({ success: false, error: 'cần modelId — mã phân loại của S-Retail' }); return }
        const store = await prisma.store.findFirst({ where: { code: String(b.storeCode || '').trim() }, select: { code: true, schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const D = await import('../services/doiHangPhieuMii')
        if (b.apply !== true) {
            const thu = await D.xemDoiHangPhieuMii(sp, modelId)
            if ('loi' in thu) { res.status(400).json({ success: false, error: thu.loi }); return }
            res.json({ success: true, cheDo: 'CHẠY THỬ', data: thu }); return
        }
        if (!Number.isSafeInteger(b.soPhieu) || b.soPhieu < 1 || typeof b.sangSku !== 'string' || !b.sangSku) {
            res.status(400).json({ success: false, error: 'ghi thật cần soPhieu và sangSku — con số chủ shop đã gật' }); return
        }
        const kq = await D.doiHangPhieuMii(sp, { modelId, soPhieu: b.soPhieu, sangSku: b.sangSku })
        if ('loi' in kq) { res.status(kq.lech ? 409 : 400).json({ success: false, error: kq.loi }); return }
        console.log(`[MII] ${store.code}: đổi hàng ${kq.doi.length} phiếu sang ${kq.sang.sku}${kq.loiGhi?.length ? ` · hỏng ${kq.loiGhi.length}` : ''}`)
        res.json({ success: !kq.loiGhi?.length, cheDo: 'GHI THẬT', data: kq })
    } catch (err: any) {
        res.status(500).json({ success: false, error: moTaLoi(err) })
    }
})

/**
 * Giá vốn trên sổ của các phiếu đã đổi hàng bằng lệnh trên (suaGiaVonDoiHang) — POST /admin/mii-doi-hang-phieu/gia-von
 *   { storeCode }                                   chạy thử, CHỈ ĐỌC: phiếu nào sẽ có thêm bút toán ADJ-COGS-, bao nhiêu
 *   { storeCode, apply: true, soPhieu, tongLech }   GHI — soPhieu + tongLech (làm tròn đồng) là con số chủ shop đã gật; khác số hiện tại ⇒ 409, không ghi
 */
router.post('/mii-doi-hang-phieu/gia-von', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const store = await prisma.store.findFirst({ where: { code: String(b.storeCode || '').trim() }, select: { code: true, schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const D = await import('../services/doiHangPhieuMii')
        if (b.apply !== true) { res.json({ success: true, cheDo: 'CHẠY THỬ', data: await D.xemGiaVonDoiHang(sp) }); return }
        if (!Number.isSafeInteger(b.soPhieu) || b.soPhieu < 1 || !Number.isSafeInteger(b.tongLech)) {
            res.status(400).json({ success: false, error: 'ghi thật cần soPhieu và tongLech — con số chủ shop đã gật' }); return
        }
        const kq = await D.suaGiaVonDoiHang(sp, { soPhieu: b.soPhieu, tongLech: b.tongLech })
        if ('loi' in kq) { res.status(409).json({ success: false, error: kq.loi }); return }
        console.log(`[MII] ${store.code}: chỉnh giá vốn ${kq.ghi.length} phiếu đã đổi hàng, ${kq.tongLech}đ${kq.loiGhi?.length ? ` · hỏng ${kq.loiGhi.length}` : ''}`)
        res.json({ success: !kq.loiGhi?.length, cheDo: 'GHI THẬT', data: kq })
    } catch (err: any) {
        res.status(500).json({ success: false, error: moTaLoi(err) })
    }
})

/**
 * ĐỔI HÀNG TRÊN MỘT PHIẾU ĐƠN SÀN ĐÃ LÊN (25/12/2026, services/doiHangPhieu.ts) — POST /admin/doi-hang-phieu
 *   { storeCode, soPhieu, tuSku, sangSku }                                    chạy thử, CHỈ ĐỌC: số lượng, tồn hai mã trước/sau, giá vốn ghi thêm vào sổ
 *   { storeCode, soPhieu, tuSku, sangSku, apply: true, soLuong, giaVonThem }  GHI — hai số cuối là con số chủ shop đã gật; khác số hiện tại ⇒ 409, không ghi
 * Dùng cho phiếu ONLINE-… lên nhầm mã hàng, kể cả khi đơn online đã bị dọn. Phiếu đã có hoá đơn điện tử thì từ chối.
 */
router.post('/doi-hang-phieu', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const [soPhieu, tuSku, sangSku] = [b.soPhieu, b.tuSku, b.sangSku].map(x => String(x || '').trim())
        if (!soPhieu || !tuSku || !sangSku) { res.status(400).json({ success: false, error: 'cần soPhieu, tuSku (mã đang ghi trên phiếu), sangSku (mã đúng)' }); return }
        const store = await prisma.store.findFirst({ where: { code: String(b.storeCode || '').trim() }, select: { code: true, schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const D = await import('../services/doiHangPhieu')
        if (b.apply !== true) {
            const thu = await D.xemDoiHangPhieu(sp, { soPhieu, tuSku, sangSku })
            if ('loi' in thu) { res.status(400).json({ success: false, error: thu.loi }); return }
            res.json({ success: true, cheDo: 'CHẠY THỬ', data: thu }); return
        }
        if (!Number.isSafeInteger(b.soLuong) || b.soLuong < 1 || !Number.isSafeInteger(b.giaVonThem)) {
            res.status(400).json({ success: false, error: 'ghi thật cần soLuong và giaVonThem — con số chủ shop đã gật' }); return
        }
        const kq = await D.doiHangPhieu(sp, { soPhieu, tuSku, sangSku, soLuong: b.soLuong, giaVonThem: b.giaVonThem })
        if ('loi' in kq) { res.status(kq.lech ? 409 : 400).json({ success: false, error: kq.loi }); return }
        console.log(`[Đổi hàng phiếu] ${store.code}: ${soPhieu} ${tuSku} → ${sangSku}`)
        res.json({ success: true, cheDo: 'GHI THẬT', data: kq })
    } catch (err: any) {
        res.status(500).json({ success: false, error: moTaLoi(err) })
    }
})

/**
 * ĐƠN SHOPEE MII → HOÁ ĐƠN KIOTVIET ĐỂ TRỪ TỒN (21/12/2026, services/miiKiotViet.ts) — POST /admin/mii-kiotviet
 *   { con, cauHinh: { me, chiNhanh, nguoiBan, kenh?, doiTacGiao?, tuNgay } }   lưu cấu hình, KHÔNG bật — soát chi nhánh và người
 *                                                    bán có thật bên KiotViet của cửa hàng mẹ
 *   { con }                                          CHẠY THỬ: hoá đơn nào sẽ lập, dòng nào bỏ và vì sao, hai thân hoá đơn mẫu — không ghi
 *   { con, apply: true, soHoaDon, soCai, gioiHan?, chiSn? }   GHI: lập tối đa gioiHan hoá đơn + huỷ hoá đơn của phiếu đã huỷ; hai số
 *                                                    là con số chủ shop đã gật — khác kế hoạch hiện tại ⇒ 409, không ghi
 *   { con, khoKiem: { ma?: [], xoa?: [], den? } }    chốt / bỏ chốt «mã để kho kiểm lại» (phiếu tạo trước mốc thì không trừ mã đó;
 *                                                     bỏ chốt chỉ tác động phiếu CHƯA có dòng trong bảng — đơn đã 'bo_qua'/'xong' giữ nguyên)
 *   { con, moLai: { ma: [] } }                       MỞ LẠI đơn bo_qua chỉ vì các mã này (bỏ chốt + xoá dòng bo_qua) để lượt sau lập
 *   { con, bat: true | false }                       bật / tắt tự lập trong nhịp phút 41 mỗi giờ
 *   { con, xem: true }                               bảng: đếm theo trạng thái + các dòng cần người xem
 */
router.post('/mii-kiotviet', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const con = String(b.con || '').trim()
        if (!/^[A-Za-z0-9_-]{2,40}$/.test(con)) { res.status(400).json({ success: false, error: 'con = mã cửa hàng bán MII' }); return }
        const S = await import('../services/miiKiotViet')
        const db: any = registryPrisma
        if (b.cauHinh) {
            const c = b.cauHinh
            const me = String(c.me || '').trim()
            const so = (x: any) => (x === null || x === undefined || x === '' ? null : Number(x))
            const chiNhanh = Number(c.chiNhanh), nguoiBan = Number(c.nguoiBan), kenh = so(c.kenh), doiTacGiao = so(c.doiTacGiao)
            const tuNgay = String(c.tuNgay || '').trim()
            if (!me || !Number.isSafeInteger(chiNhanh) || !Number.isSafeInteger(nguoiBan) || !/^\d{4}-\d{2}-\d{2}$/.test(tuNgay)
                || (kenh !== null && !Number.isSafeInteger(kenh)) || (doiTacGiao !== null && !Number.isSafeInteger(doiTacGiao))) {
                res.status(400).json({ success: false, error: 'cauHinh cần me, chiNhanh, nguoiBan (số), tuNgay YYYY-MM-DD; kenh, doiTacGiao tuỳ chọn' }); return
            }
            const khoa = await S.docKhoaKvMe(db, me)
            if (!khoa) { res.status(400).json({ success: false, error: `cửa hàng ${me} chưa nối KiotViet` }); return }
            const { KV } = await import('../services/kiotviet')
            const cn: any = await KV.raw(khoa, '/branches', { pageSize: 100 })
            const nd: any = await KV.raw(khoa, '/users', { pageSize: 100 })
            const coChiNhanh = (cn?.data || []).some((x: any) => Number(x?.id) === chiNhanh)
            const nguoi = (nd?.data || []).find((x: any) => Number(x?.id) === nguoiBan)
            if (!coChiNhanh || !nguoi) {
                res.status(400).json({ success: false, error: `KiotViet của ${me} ${!coChiNhanh ? 'không có chi nhánh này' : 'không có người bán này'}` }); return
            }
            await S.luuCauHinhKvMii(db, { con, me, chiNhanh, nguoiBan, kenh, doiTacGiao, tuNgay })
            res.json({ success: true, data: { ...(await S.docCauHinhKvMii(db, con)), nguoiBanTen: nguoi.userName } }); return
        }
        if (b.khoKiem) {
            // Mã để kho kiểm lại: dòng mã đó trên phiếu MII tạo trước/đúng mốc thì không trừ (mặc định mốc = bây giờ)
            const kk = b.khoKiem
            const den = kk.den ? new Date(String(kk.den)) : new Date()
            const ds = (x: any) => (Array.isArray(x) ? x.map((m: any) => String(m).trim()).filter(Boolean).slice(0, 200) : [])
            const ma = ds(kk.ma), xoa = ds(kk.xoa)
            if (Number.isNaN(den.getTime()) || (!ma.length && !xoa.length)) {
                res.status(400).json({ success: false, error: 'khoKiem cần ma[] (chốt) hoặc xoa[] (bỏ chốt); den là mốc ISO, bỏ trống = bây giờ' }); return
            }
            const moi = await S.ghiKhoKiemKvMii(db, con, Object.fromEntries(ma.map((m: string) => [m, den])), xoa)
            if (!moi) { res.status(404).json({ success: false, error: 'chưa có cấu hình — gửi cauHinh trước' }); return }
            console.log(`[MII→KiotViet] ${con}: chốt để kho kiểm lại ${ma.join(', ') || '—'}${xoa.length ? ` · bỏ chốt ${xoa.join(', ')}` : ''}`)
            res.json({ success: true, data: { khoKiem: moi } }); return
        }
        if (b.moLai) {
            // Mở lại đơn bo_qua chỉ vì các mã này (bỏ chốt + xoá dòng bo_qua) — chạy thử sau đó mới thấy hoá đơn sẽ lập
            const ma = Array.isArray(b.moLai.ma) ? b.moLai.ma.map((m: any) => String(m).trim()).filter(Boolean).slice(0, 200) : []
            if (!ma.length) { res.status(400).json({ success: false, error: 'moLai cần ma[]' }); return }
            const { giuKhoaViec } = await import('../lib/khoaViecNen')
            const khoaViec = await giuKhoaViec(S.khoaViecKvMii(con), { hanMs: 60_000, kienNhanMs: 3_000 })
            if (!khoaViec) { res.status(409).json({ success: false, error: 'đang có lượt lập hoá đơn KiotViet khác chạy — đợi vài phút' }); return }
            try {
                const kq = await S.moLaiBoQuaKvMii(db, con, ma)
                console.log(`[MII→KiotViet] ${con}: mở lại ${kq.sn.length} đơn bo_qua của ${ma.join(', ')} (bỏ chốt)`)
                res.json({ success: true, data: { soDon: kq.sn.length, sn: kq.sn, khoKiem: kq.khoKiem } }); return
            } finally { await khoaViec.tra() }
        }
        if (b.xem === true) {
            res.json({ success: true, data: { cauHinh: await S.docCauHinhKvMii(db, con), ...(await S.xemBangKvMii(db, con)) } }); return
        }
        if (typeof b.bat === 'boolean') {
            if (!(await S.datCongTacKvMii(db, con, b.bat))) { res.status(404).json({ success: false, error: 'chưa có cấu hình — gửi cauHinh trước' }); return }
            console.log(`[MII→KiotViet] ${con}: ${b.bat ? 'BẬT' : 'tắt'} tự lập hoá đơn KiotViet mỗi lượt MII`)
            res.json({ success: true, data: await S.docCauHinhKvMii(db, con) }); return
        }
        const ch = await S.docCauHinhKvMii(db, con)
        if (!ch) { res.status(404).json({ success: false, error: 'chưa có cấu hình — gửi cauHinh trước' }); return }
        const store = await prisma.store.findFirst({ where: { code: con }, select: { schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const khoa = await S.docKhoaKvMe(db, ch.me)
        if (!khoa) { res.status(400).json({ success: false, error: `cửa hàng ${ch.me} chưa nối KiotViet` }); return }
        const apply = b.apply === true
        if (apply && (!Number.isSafeInteger(b.soHoaDon) || !Number.isSafeInteger(b.soCai) || b.soHoaDon < 0 || b.soCai < 0)) {
            res.status(400).json({ success: false, error: 'ghi thật cần soHoaDon và soCai — con số chủ shop đã gật' }); return
        }
        const sp: any = getStorePrisma(store.schema)
        const chiSn = Array.isArray(b.chiSn) ? b.chiSn.map((x: any) => String(x).trim()).filter(Boolean).slice(0, 500) : undefined
        // Ghi thật giữ CÙNG khoá với nhịp phút 41 — hai lượt không lập chồng; chạy thử không cần khoá
        const { giuKhoaViec } = await import('../lib/khoaViecNen')
        const khoaViec = apply ? await giuKhoaViec(S.khoaViecKvMii(con), { hanMs: 120_000, kienNhanMs: 3_000 }) : null
        if (apply && !khoaViec) { res.status(409).json({ success: false, error: 'đang có lượt lập hoá đơn KiotViet khác chạy — đợi vài phút' }); return }
        let kq: Awaited<ReturnType<typeof S.chayHoaDonKvMii>>
        try {
            kq = await S.chayHoaDonKvMii({
                con, sp, db, kv: S.kvMiiThat(khoa), ch, apply, chiSn,
                gioiHan: apply ? Math.max(1, Math.min(150, Number(b.gioiHan) || 50)) : undefined,
                hetHan: Date.now() + 240_000,
                conGiu: khoaViec ? khoaViec.conGiu : undefined,
                xacNhan: apply ? { soHoaDon: b.soHoaDon, soCai: b.soCai } : undefined,
            })
        } finally {
            if (khoaViec) await khoaViec.tra()
        }
        if (apply && kq.ok) console.log(`${S.dongNhatKyKvMii(con, kq)} (đường quản trị)`)
        res.status(kq.ok ? 200 : (String(kq.loi || '').startsWith('kế hoạch đã đổi') ? 409 : 400))
            .json({ success: kq.ok, cheDo: apply ? 'GHI THẬT' : 'CHẠY THỬ', data: kq, ...(kq.ok ? {} : { error: kq.loi }) })
    } catch (err: any) {
        res.status(500).json({ success: false, error: moTaLoi(err) })
    }
})

/**
 * ĐẢO DOANH THU ĐIỀU CHỈNH (ADJ-SALE-) CÒN SÓT TRÊN PHIẾU ĐƠN SÀN ĐÃ HUỶ (20/12/2026, services/daoDieuChinhPhieuHuy.ts)
 *   POST /admin/dao-dieu-chinh-phieu-huy
 *   { storeCode }                                   chạy thử, CHỈ ĐỌC: phiếu nào, bao nhiêu tiền, phiếu nào để nguyên và vì sao
 *   { storeCode, apply: true, soPhieu, tongTien }   GHI THÊM bút toán đảo — hai số là con số chủ shop đã gật; khác số hiện tại ⇒ 409, không ghi
 */
router.post('/dao-dieu-chinh-phieu-huy', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const store = await prisma.store.findFirst({ where: { code: String(b.storeCode || '').trim() }, select: { code: true, schema: true } })
        if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
        const sp: any = getStorePrisma(store.schema)
        const D = await import('../services/daoDieuChinhPhieuHuy')
        if (b.apply !== true) { res.json({ success: true, cheDo: 'CHẠY THỬ', data: await D.xemDieuChinhPhieuHuy(sp) }); return }
        if (!Number.isSafeInteger(b.soPhieu) || b.soPhieu < 1 || !Number.isSafeInteger(b.tongTien)) {
            res.status(400).json({ success: false, error: 'ghi thật cần soPhieu và tongTien — con số chủ shop đã gật' }); return
        }
        const kq = await D.daoDieuChinhPhieuHuy(sp, { soPhieu: b.soPhieu, tongTien: b.tongTien })
        if ('loi' in kq) { res.status(409).json({ success: false, error: kq.loi }); return }
        console.log(`[DaoDieuChinh] ${store.code}: đảo doanh thu điều chỉnh của ${kq.soPhieu} phiếu đã huỷ, ${kq.tongTien}đ`)
        res.json({ success: true, cheDo: 'GHI THẬT', data: kq })
    } catch (err: any) {
        res.status(500).json({ success: false, error: moTaLoi(err) })
    }
})

/**
 * DỜI NGÀY BÚT TOÁN CŨ VỀ NGÀY VIỆT NAM CỦA CHỨNG TỪ (04/12/2026, lib/doiNgayButToanCu.ts) — POST /admin/doi-ngay-but-toan-cu
 *   { storeCode } | { storeCodes: [...] } | { tatCa: true }      chạy thử (CHỈ ĐỌC): số bút toán sẽ đổi theo kỳ + nguyên nhân
 *   { storeCode, apply: true, loai: ['hong' | 'utc' | 'ngayTao' | 'phieuSua', …] }   GHI — một cửa hàng, loại phải nêu rõ
 *   ho?: ['ban','nhap','chi','dao'] — mặc định cả bốn nhóm
 *
 * Sổ cũ ghi ngày theo UTC (đơn 00:00–06:59 sáng lùi một ngày, mùng 1 rơi về kỳ trước) và vài đường ghi theo ngày tạo phiếu.
 * KHÔNG tự chạy: chủ shop xem số chạy thử rồi mới quyết từng loại. Bỏ qua bút toán có ngày cũ / mới nằm trong kỳ đã khoá;
 * loại «khac» (không nhận ra cách tính sai) không bao giờ dời. Mỗi lệnh ghi có chốt ngày cũ ⇒ chạy lại ra 0.
 */
router.post('/doi-ngay-but-toan-cu', async (req: Request, res: Response) => {
    try {
        const b = req.body || {}
        const D = await import('../lib/doiNgayButToanCu')
        const ho = Array.isArray(b.ho) ? b.ho.map(String).filter((h: any) => (D.HO_BUT as string[]).includes(h)) as any[] : undefined
        const apply = b.apply === true
        if (apply) {
            const storeCode = String(b.storeCode || '').trim()
            const loai = Array.isArray(b.loai) ? b.loai.map(String) : []
            if (!storeCode || b.storeCodes || b.tatCa) { res.status(400).json({ success: false, error: 'ghi chỉ MỘT cửa hàng: cần storeCode, không kèm storeCodes / tatCa' }); return }
            if (!loai.length || loai.some((l: string) => !(D.LOAI_DOI_DUOC as string[]).includes(l))) {
                res.status(400).json({ success: false, error: `ghi cần loai: một hoặc nhiều trong ${D.LOAI_DOI_DUOC.join(', ')} («khac» không bao giờ dời)` }); return
            }
            const store = await prisma.store.findFirst({ where: { code: storeCode }, select: { code: true, schema: true } })
            if (!store) { res.status(404).json({ success: false, error: 'store?' }); return }
            const kq = await D.chayDoiNgayButToan(getStorePrisma(store.schema), { ho, apply: true, loai: loai as any })
            console.log(`[DoiNgayButToan] ${store.code} loai=${loai.join(',')} ho=${kq.ho.join(',')}: đã dời ${kq.daDoi}/${kq.chiTietDaDoi?.length ?? 0}, vướng khoá ${JSON.stringify(kq.keHoach.vuongKhoa)}`)
            res.json({ success: true, data: { storeCode: store.code, ...kq } })
            return
        }
        const ma: string[] = b.tatCa === true ? [] : (Array.isArray(b.storeCodes) ? b.storeCodes : [b.storeCode]).map((x: any) => String(x || '').trim()).filter(Boolean)
        if (b.tatCa !== true && !ma.length) { res.status(400).json({ success: false, error: 'cần storeCode, storeCodes hoặc tatCa: true' }); return }
        const stores = await prisma.store.findMany({
            where: b.tatCa === true ? { status: 'active' } : { code: { in: ma } },
            select: { code: true, schema: true }, orderBy: { code: 'asc' },
        })
        const ketQua: any[] = []
        for (const s of stores) {
            try {
                const kq = await D.chayDoiNgayButToan(getStorePrisma(s.schema), { ho })
                // Nhiều cửa hàng thì bỏ chỗ trống cho gọn: chỉ giữ cửa hàng có bút toán lệch hoặc đọc hỏng
                if (stores.length > 1 && !kq.keHoach.tongLech && !Object.keys(kq.loiDoc).length) continue
                ketQua.push({ storeCode: s.code, ...kq })
            } catch (e: any) {
                ketQua.push({ storeCode: s.code, loi: moTaLoi(e) })
            }
        }
        res.json({ success: true, data: { chayThu: true, soCuaHang: stores.length, ketQua } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: moTaLoi(err) })
    }
})


// ─── Thông tin pháp lý của đơn vị vận hành (lib/thongTinPhapLy.ts, 12/11/2026) ───
// Chủ shop tự điền ở tab "Pháp lý"; trang /dieu-khoan, /chinh-sach-bao-mat đọc qua GET /api/thong-tin-phap-ly.
router.get('/thong-tin-phap-ly', async (_req: Request, res: Response) => {
    try {
        res.json({ success: true, data: await docThongTinPhapLy() })
    } catch (err: any) {
        res.status(500).json({ success: false, error: moTaLoi(err) })
    }
})
router.put('/thong-tin-phap-ly', async (req: Request, res: Response) => {
    const c = chuanHoaThongTin(req.body)
    if (!c.ok) { res.status(400).json({ success: false, error: c.loi }); return }
    try {
        res.json({ success: true, data: await luuThongTinPhapLy(c.gt) })
    } catch (err: any) {
        res.status(500).json({ success: false, error: moTaLoi(err) })
    }
})

export default router
