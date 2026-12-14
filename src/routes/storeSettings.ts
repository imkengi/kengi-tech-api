import { Router, Response } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { requireRole } from '../middleware/roleMiddleware'
import { registryPrisma } from '../lib/prisma'
import { cacheGet, cacheSet, cacheDel } from '../lib/cache'
import { docTinhNang, type TinhNang } from '../lib/tinhNangCuaHang'

const router = Router()

const DEFAULT_SHIFT_CONFIG = {
    morning: { start: '08:00', end: '14:00' },
    afternoon: { start: '14:00', end: '20:00' },
    evening: { start: '20:00', end: '23:00' },
}

/**
 * Các trường của StoreSettings ĐƯỢC trả ra trình duyệt — GET và PUT dùng chung một khuôn.
 *
 * Bảng này còn giữ mật khẩu SMTP / hộp thư, khoá Gemini/DeepSeek, refresh token Google Drive, bí mật TikTok, CCCD chủ…
 * Trước 03/12/2026 PUT trả `{ ...updated }` — NGUYÊN hàng — nên ai lưu giờ mở cửa / logo là nhận về toàn bộ bí mật đó
 * trong phản hồi (xem được ở tab Network). Thêm cột bí mật mới vào bảng thì KHÔNG cần sửa gì ở đây: chỉ những trường
 * liệt kê dưới mới ra ngoài.
 */
function phanCongKhai(store: any) {
    let shiftConfig = DEFAULT_SHIFT_CONFIG
    if (store?.shiftConfig) {
        try { shiftConfig = JSON.parse(store.shiftConfig) } catch { /* use default */ }
    }
    return {
        name: store?.name || '',
        address: store?.address || '',
        phone: store?.phone || '',
        logo: store?.logo || '',
        /* Logo đã bị GỠ (cột lưu '') khác với CHƯA TỪNG đặt (null): máy khác cần biết để gỡ logo trên phiếu in của nó,
         * còn chưa từng đặt thì giữ logo máy đó tự có. `logo` ở trên gộp cả hai thành '' nên phải có cờ riêng. */
        logoDaGo: store?.logo === '',
        /* Thông tin công ty IN LÊN PHIẾU. Bảng có cột từ lâu nhưng đường này
         * không trả, và PUT không nhận ⇒ MST/email/website chưa bao giờ đi
         * được giữa các máy: chủ shop báo 11/09/2026 "in thử mà các biến thông
         * tin công ty không nhảy theo". Máy chủ là bản gốc cho mọi máy. */
        taxCode: store?.taxCode || '',
        email: store?.email || '',
        website: store?.website || '',
        costPriceMethod: store?.costPriceMethod || 'fixed',
        trackSerial: store?.trackSerial ?? false,
        trackBatch: store?.trackBatch ?? false,
        allowNegativeStock: store?.allowNegativeStock ?? false,
        /* Trả hàng có cộng lại tồn kho không (routes/returns.ts đọc). Cột có từ lâu, mặc định BẬT, nhưng trước
         * 03/12/2026 không đường nào đọc/ghi được ⇒ Cài đặt › Bán hàng không tắt được. */
        autoRestockOnReturn: store?.autoRestockOnReturn ?? true,
        shiftConfig,
        notifyLowStock: store?.notifyLowStock ?? true,
        notifyNewOrder: store?.notifyNewOrder ?? true,
        notifyDailyReport: store?.notifyDailyReport ?? false,
        notifyWeeklyReport: store?.notifyWeeklyReport ?? true,
        openTime: store?.openTime ?? null,
        closeTime: store?.closeTime ?? null,
        dailyRevenueTarget: store?.dailyRevenueTarget ?? null,
        monthlyRevenueTarget: store?.monthlyRevenueTarget ?? null,
        dailyOrderTarget: store?.dailyOrderTarget ?? null,
        // Trợ lý AI: chỉ báo ĐÃ cấu hình hay chưa (không lộ key)
        geminiConfigured: Boolean(store?.geminiApiKey),
        driveFolderId: store?.driveFolderId || null,
        driveAppsScriptUrl: store?.driveAppsScriptUrl || null,
    }
}

// GET /api/store-settings
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const schema = req.user?.storeSchema || 'default'
        const cacheKey = `${schema}:storeSettings:${JSON.stringify(req.query)}`
        const cached = await cacheGet(cacheKey)
        if (cached) return res.json(cached)
        const prisma = req.storePrisma!
        const store = await prisma.storeSettings.findFirst() as any
        // Get plan info from registry
        let plan = 'full'
        let addOns: string[] = []
        let extraBranches = 0
        let storeIdRegistry: string | undefined
        try {
            const storeCode = req.user?.storeCode
            if (storeCode) {
                const regStore = await registryPrisma.store.findUnique({ where: { code: storeCode } }) as any
                if (regStore) {
                    storeIdRegistry = regStore.id
                    plan = regStore.plan || 'full'
                    try { addOns = JSON.parse(regStore.addOns || '[]') } catch { addOns = [] }
                    extraBranches = regStore.extraBranches || 0
                }
            }
        } catch { /* ignore */ }

        /* Công tắc tính năng quản trị Kengi đặt riêng cho cửa hàng (14/12/2026 — lib/tinhNangCuaHang): menu web ẩn mục
         * trong `tat`, hiện mục trong `bat`. Đọc hỏng ⇒ tinhNangLoi và KHÔNG gửi danh sách — gửi rỗng tức là "không tắt
         * gì", máy người dùng sẽ mở lại đúng những mục quản trị vừa tắt. */
        let tinhNang: TinhNang | undefined
        let tinhNangLoi = false
        const storeIdTinhNang = req.user?.storeId || storeIdRegistry
        if (storeIdTinhNang) {
            try {
                tinhNang = await docTinhNang(storeIdTinhNang)
            } catch (e: any) {
                tinhNangLoi = true
                console.error('[store-settings] không đọc được công tắc tính năng:', e?.message || e)
            }
        }

        // Count current branches
        let branchCount = 0
        try {
            branchCount = await prisma.branch.count()
        } catch { /* branch table might not exist */ }

        res.json({
            success: true,
            data: {
                ...phanCongKhai(store),
                plan,
                addOns,
                extraBranches,
                branchCount,
                ...(tinhNang ? { tinhNang } : {}),
                ...(tinhNangLoi ? { tinhNangLoi: true } : {}),
            },
        })
    } catch (err) {
        console.error('Get store settings error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// PUT /api/store-settings
router.put('/', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { name, address, phone, logo, taxCode, email, website, costPriceMethod, trackSerial, trackBatch, allowNegativeStock, autoRestockOnReturn, shiftConfig,
            notifyLowStock, notifyNewOrder, notifyDailyReport, notifyWeeklyReport,
            openTime, closeTime, dailyRevenueTarget, monthlyRevenueTarget, dailyOrderTarget,
            driveFolderId, driveAppsScriptUrl } = req.body

        if (costPriceMethod && !['fixed', 'average', 'lastImport'].includes(costPriceMethod)) {
            res.status(400).json({ success: false, error: 'Invalid cost price method' })
            return
        }

        const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/
        for (const [key, val] of [['openTime', openTime], ['closeTime', closeTime]] as const) {
            if (val !== undefined && val !== null && val !== '' && !TIME_RE.test(String(val))) {
                res.status(400).json({ success: false, error: `Invalid ${key} - expected "HH:mm"` })
                return
            }
        }

        const coerceNum = (v: any): number | null => {
            if (v === null || v === '' || v === undefined) return null
            const n = Number(v)
            return Number.isFinite(n) && n >= 0 ? n : (NaN as any)
        }
        const targetFields: Array<[string, any]> = [
            ['dailyRevenueTarget', dailyRevenueTarget],
            ['monthlyRevenueTarget', monthlyRevenueTarget],
            ['dailyOrderTarget', dailyOrderTarget],
        ]
        for (const [key, val] of targetFields) {
            if (val === undefined) continue
            const n = coerceNum(val)
            if (Number.isNaN(n)) {
                res.status(400).json({ success: false, error: `Invalid ${key} - expected non-negative number` })
                return
            }
        }

        const data: any = {}
        if (name !== undefined) data.name = name
        if (address !== undefined) data.address = address
        if (phone !== undefined) data.phone = phone
        if (logo !== undefined) data.logo = logo
        // Thông tin công ty in lên phiếu — xem chú thích ở GET.
        if (taxCode !== undefined) data.taxCode = String(taxCode ?? '').trim() || null
        if (email !== undefined) data.email = String(email ?? '').trim() || null
        if (website !== undefined) data.website = String(website ?? '').trim() || null
        if (costPriceMethod !== undefined) data.costPriceMethod = costPriceMethod
        if (trackSerial !== undefined) data.trackSerial = Boolean(trackSerial)
        if (trackBatch !== undefined) data.trackBatch = Boolean(trackBatch)
        if (allowNegativeStock !== undefined) data.allowNegativeStock = Boolean(allowNegativeStock)
        if (autoRestockOnReturn !== undefined) data.autoRestockOnReturn = Boolean(autoRestockOnReturn)
        if (shiftConfig !== undefined) data.shiftConfig = JSON.stringify(shiftConfig)
        if (notifyLowStock !== undefined) data.notifyLowStock = Boolean(notifyLowStock)
        if (notifyNewOrder !== undefined) data.notifyNewOrder = Boolean(notifyNewOrder)
        if (notifyDailyReport !== undefined) data.notifyDailyReport = Boolean(notifyDailyReport)
        if (notifyWeeklyReport !== undefined) data.notifyWeeklyReport = Boolean(notifyWeeklyReport)
        if (openTime !== undefined) data.openTime = openTime === '' ? null : openTime
        if (closeTime !== undefined) data.closeTime = closeTime === '' ? null : closeTime
        if (dailyRevenueTarget !== undefined) data.dailyRevenueTarget = coerceNum(dailyRevenueTarget)
        if (monthlyRevenueTarget !== undefined) data.monthlyRevenueTarget = coerceNum(monthlyRevenueTarget)
        if (dailyOrderTarget !== undefined) {
            const n = coerceNum(dailyOrderTarget)
            data.dailyOrderTarget = n === null ? null : Math.trunc(n)
        }
        if (driveFolderId !== undefined) data.driveFolderId = driveFolderId || null
        if (driveAppsScriptUrl !== undefined) data.driveAppsScriptUrl = driveAppsScriptUrl || null

        const updated = await prisma.storeSettings.upsert({
            where: { id: 'default' },
            create: { id: 'default', name: name || 'My Store', updatedAt: new Date(), ...data },
            update: data,
        })

        // ⛔ KHÔNG trả `updated` nguyên hàng — xem phanCongKhai.
        res.json({ success: true, data: phanCongKhai(updated) })
    } catch (err) {
        console.error('Update store settings error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── Trợ lý AI: key Gemini riêng cửa hàng (CHỈ ADMIN) ───────────────────────
// GET  /api/store-settings/gemini  → { configured, mask } (không bao giờ trả full key)
// PUT  /api/store-settings/gemini  → { apiKey } lưu key; chuỗi rỗng = xoá key
router.get('/gemini', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const s = await prisma.storeSettings.findFirst({ select: { geminiApiKey: true } as any }) as any
        const key: string = s?.geminiApiKey || ''
        res.json({
            success: true,
            data: {
                configured: Boolean(key),
                // che: chỉ lộ 4 ký tự cuối để admin nhận ra key nào đang dùng
                mask: key ? `••••••••${key.slice(-4)}` : '',
                /* Cửa hàng chưa nhập khoá thì lib/keyAi.ts dùng khoá CHUNG trong biến môi trường ⇒ trợ lý VẪN chạy.
                 * Thẻ cũ ghi «Chưa cấu hình — Trợ lý AI đang tắt» là sai; trả cờ này để giao diện nói đúng. Chỉ báo
                 * có/không, không lộ gì của khoá chung. */
                coKhoaChung: Boolean(process.env.GEMINI_API_KEY || process.env.DEEPSEEK_API_KEY),
            },
        })
    } catch (err) {
        console.error('Get gemini key error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

router.put('/gemini', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const raw = req.body?.apiKey
        if (raw !== undefined && typeof raw !== 'string') {
            res.status(400).json({ success: false, error: 'apiKey phải là chuỗi' })
            return
        }
        const apiKey = (raw ?? '').trim()
        // Key Gemini hợp lệ bắt đầu bằng "AIza"; chấp nhận rỗng để xoá.
        if (apiKey && !/^AIza[\w-]{20,}$/.test(apiKey)) {
            res.status(400).json({ success: false, error: 'Key Gemini không hợp lệ (phải bắt đầu bằng "AIza")' })
            return
        }
        const schema = req.user?.storeSchema || 'default'
        await prisma.storeSettings.upsert({
            where: { id: 'default' },
            create: { id: 'default', name: 'My Store', updatedAt: new Date(), geminiApiKey: apiKey || null } as any,
            update: { geminiApiKey: apiKey || null } as any,
        })
        // dọn cache store-settings để geminiConfigured cập nhật ngay
        try { await cacheDel(`${schema}:storeSettings:*`) } catch { /* ignore */ }
        res.json({ success: true, data: { configured: Boolean(apiKey), mask: apiKey ? `••••••••${apiKey.slice(-4)}` : '' } })
    } catch (err) {
        console.error('Set gemini key error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ─── Key DeepSeek DỰ PHÒNG (CHỈ ADMIN, 30/09/2026) ───────────────────────────
// Gemini hết hạn mức / quá tải ở mọi model thì tác vụ AI, trợ lý chat, trợ lý content chạy
// tiếp bằng DeepSeek (services/aiDeepSeek). Cùng cách che như key Gemini: không bao giờ trả full key.
router.get('/deepseek', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
    try {
        const s = await req.storePrisma!.storeSettings.findFirst({ select: { deepseekApiKey: true } as any }) as any
        const key: string = s?.deepseekApiKey || ''
        res.json({ success: true, data: { configured: Boolean(key), mask: key ? `••••••••${key.slice(-4)}` : '' } })
    } catch (err) {
        console.error('Get deepseek key error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

router.put('/deepseek', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
    try {
        const raw = req.body?.apiKey
        if (raw !== undefined && typeof raw !== 'string') {
            res.status(400).json({ success: false, error: 'apiKey phải là chuỗi' })
            return
        }
        const apiKey = (raw ?? '').trim()
        if (apiKey && !/^sk-[\w-]{16,}$/.test(apiKey)) {
            res.status(400).json({ success: false, error: 'Key DeepSeek không hợp lệ (phải bắt đầu bằng "sk-")' })
            return
        }
        /* Thử key NGAY (GET /models không tốn tiền): key sai mà cứ lưu thì chỉ lộ ra đúng lúc
         * Gemini hết hạn mức — tức là lúc cần dự phòng nhất. Mất mạng thì vẫn lưu. */
        if (apiKey) {
            const r = await fetch('https://api.deepseek.com/models', {
                headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(10_000),
            }).catch(() => null)
            if (r && (r.status === 401 || r.status === 403)) {
                res.status(400).json({ success: false, error: 'DeepSeek từ chối key này (401) — kiểm tra lại key ở platform.deepseek.com' })
                return
            }
        }
        await req.storePrisma!.storeSettings.upsert({
            where: { id: 'default' },
            create: { id: 'default', name: 'My Store', updatedAt: new Date(), deepseekApiKey: apiKey || null } as any,
            update: { deepseekApiKey: apiKey || null } as any,
        })
        res.json({ success: true, data: { configured: Boolean(apiKey), mask: apiKey ? `••••••••${apiKey.slice(-4)}` : '' } })
    } catch (err) {
        console.error('Set deepseek key error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

export default router
