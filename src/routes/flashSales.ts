import { Router, Response } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { requirePermission } from '../middleware/permissionMiddleware'
import { errMsg } from '../lib/errorResponse'
import { ShopeeService } from '../services/platforms/shopee'

/**
 * FLASH SALE HÀNG LOẠT (Shopee) — /api/flash-sales
 *
 * Nghiệp vụ then chốt: Shopee GIỮ TỒN campaign ngay khi thêm item → KHÔNG tạo
 * hết flash sale lên Shopee một lượt. Người dùng xếp N kế hoạch (plan) vào HÀNG
 * ĐỢI; cron flashSaleScheduler chỉ đẩy plan kế tiếp lên Shopee SAU KHI plan
 * trước kết thúc ("hết flash sale này mới tới flash sale sau").
 *
 * Bảng FlashSalePlan tạo raw SQL per-store (CREATE IF NOT EXISTS) — tránh vòng
 * migration schema-store (xem memory: db push prod là no-op). Trạng thái plan:
 *   queued → active (đã lên Shopee, đang giữ tồn) → ended
 *          ↘ skipped (lỡ khung giờ) / failed (Shopee từ chối 3 lần) / cancelled
 */

const router = Router()

// Vận hành nội bộ: chấp nhận x-admin-key + x-store-code (giống /api/mcp) để
// debug/hỗ trợ; còn lại đi authMiddleware (JWT dashboard / X-API-Key).
router.use(async (req: AuthRequest, res: Response, next) => {
    const adminKey = req.headers['x-admin-key'] as string
    if (adminKey && process.env.ADMIN_KEY && adminKey === process.env.ADMIN_KEY) {
        const code = String(req.headers['x-store-code'] || '').trim()
        if (code) {
            const { registryPrisma, getStorePrisma } = await import('../lib/prisma')
            const store = await registryPrisma.store.findFirst({ where: { code: { equals: code, mode: 'insensitive' } } })
            if (store) {
                req.storePrisma = getStorePrisma(store.schema)
                ;(req as any).quaKhoaQuanTri = true
                next()
                return
            }
        }
        res.status(400).json({ success: false, error: 'x-admin-key cần kèm x-store-code hợp lệ' })
        return
    }
    authMiddleware(req, res, next)
})

/* QUYỀN (10/12/2026, soát vận hành A1): trước đây chỉ cần đăng nhập ⇒ thu ngân / tài xế cũng lên lịch flash sale (đổi giá
 * THẬT trên Shopee), bật flash sale tự động. Màn hình nằm ở trang Sản phẩm sàn ⇒ xem: online_products.view (hoặc
 * promotions.view); ghi: cùng bộ với đẩy giá lên sàn (POST /online-orders/channels/:id/push-price). POST /kiem-gia chỉ đọc
 * giá + điều kiện từ Shopee ⇒ tính là xem. Lối x-admin-key (vận hành nội bộ) không mang người dùng ⇒ bỏ qua. */
const QUYEN_XEM_FLASH_SALE = requirePermission('online_products.view', 'promotions.view')
const QUYEN_GHI_FLASH_SALE = requirePermission('online_products.edit_price', 'online_orders.manage', 'orders.edit')
router.use((req: AuthRequest, res: Response, next) => {
    if ((req as any).quaKhoaQuanTri) { next(); return }
    const laXem = req.method === 'GET' || (req.method === 'POST' && req.path === '/kiem-gia')
    return (laXem ? QUYEN_XEM_FLASH_SALE : QUYEN_GHI_FLASH_SALE)(req, res, next)
})

// ─── Bảng (lazy, memo theo schema) ───────────────────────────────────────────
/** Lịch chạy mỗi 3 phút chỉ tìm đợt đang xếp / đang chạy — vài dòng giữa hơn nghìn đợt đã xong (19/12/2026). /admin/migrate dùng chung câu này. */
export const SQL_CHI_MUC_FLASH_SALE = `CREATE INDEX IF NOT EXISTS "FlashSalePlan_status_channelId_idx" ON "FlashSalePlan"("status", "channelId")`
const tableReady = new Set<string>()
export async function ensureFlashSaleTable(prisma: any): Promise<void> {
    const schema = (prisma as any).__schema || 'default'
    if (tableReady.has(schema)) return
    await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "FlashSalePlan" (
            id TEXT PRIMARY KEY,
            "channelId" TEXT NOT NULL,
            title TEXT,
            "timeslotId" BIGINT NOT NULL,
            "startTime" TIMESTAMPTZ NOT NULL,
            "endTime" TIMESTAMPTZ NOT NULL,
            items JSONB NOT NULL,
            "discountPercent" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "stockPerItem" INTEGER NOT NULL DEFAULT 0,
            "purchaseLimit" INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'queued',
            position INTEGER NOT NULL DEFAULT 0,
            "shopeeFlashSaleId" BIGINT,
            "failedItems" JSONB,
            error TEXT,
            attempts INTEGER NOT NULL DEFAULT 0,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
        )`)
    /* Cách tính giá (15/10/2026, chủ shop: "flash sale chỉ là lấy giá bán hiện tại −1đ thôi"): 'tru-1d' = giá đang bán của
     * từng phân loại − 1đ; null/'phan-tram' = giảm % từ giá gốc như bản đầu. Bảng tạo thô theo cửa hàng ⇒ thêm cột ở đây. */
    await prisma.$executeRawUnsafe(`ALTER TABLE "FlashSalePlan" ADD COLUMN IF NOT EXISTS "kieuGia" TEXT`)
    /* FLASH SALE TỰ ĐỘNG (15/10/2026, lib/flashSaleTuDong.ts): cấu hình từng gian + cờ trên plan do máy tự xếp. */
    await prisma.$executeRawUnsafe(`ALTER TABLE "FlashSalePlan" ADD COLUMN IF NOT EXISTS "tuDong" BOOLEAN NOT NULL DEFAULT false`)
    await prisma.$executeRawUnsafe(SQL_CHI_MUC_FLASH_SALE)
    await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "FlashSaleTuDong" (
            "channelId" TEXT PRIMARY KEY,
            bat BOOLEAN NOT NULL DEFAULT false,
            "soMa" INTEGER NOT NULL DEFAULT 10,
            "tonMoiMa" INTEGER NOT NULL DEFAULT 1,
            "gioiHanMua" INTEGER NOT NULL DEFAULT 1,
            "kieuGia" TEXT NOT NULL DEFAULT 'tru-1d',
            "phanTram" INTEGER NOT NULL DEFAULT 10,
            "khungDaXet" BIGINT,
            "ketQuaCuoi" TEXT,
            "lucChayCuoi" TIMESTAMPTZ,
            "khongMaLienTiep" INTEGER NOT NULL DEFAULT 0,
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
        )`)
    tableReady.add(schema)
}

export const uid = () => 'fsp_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36)

/** Dựng ShopeeService từ channel — dùng chung cho route + cron. */
export function shopeeServiceFromChannel(channel: any): ShopeeService {
    return new ShopeeService({
        apiKey: channel.apiKey || '',
        apiSecret: channel.apiSecret || '',
        accessToken: channel.accessToken || '',
        refreshToken: channel.refreshToken || '',
        shopId: channel.shopId || '',
    } as any)
}

/* TOKEN CÒN HẠN (15/10/2026). Token Shopee sống 4 giờ; luồng flash sale dùng token đã lưu, không tự làm mới ⇒ 10:35 Kengi
 * Electric "invalid_acceess_token" GIỮA lúc đẩy: đợt đã tạo mà thêm hàng/xoá đều hỏng ⇒ sót một đợt rỗng trên Shopee.
 * Sắp hết hạn (đệm 5 phút) ⇒ làm mới + lưu như autoSync/dayTonLenSan. */
async function lamMoiTokenKenh(prisma: any, channel: any, service: any): Promise<boolean> {
    try {
        const tk = await service.refreshAccessToken()
        service.credentials.accessToken = tk.accessToken
        service.credentials.refreshToken = tk.refreshToken
        await prisma.onlineChannel.update({
            where: { id: channel.id },
            data: { accessToken: tk.accessToken, refreshToken: tk.refreshToken, tokenExpiresAt: new Date(Date.now() + tk.expiresIn * 1000) },
        })
        channel.accessToken = tk.accessToken
        channel.refreshToken = tk.refreshToken
        console.log(`[FlashSale] Làm mới token Shopee ${channel.name || channel.id}`)
        return true
    } catch (e: any) {
        console.warn(`[FlashSale] Làm mới token Shopee ${channel.name || channel.id} hỏng:`, e?.message || e)
        return false
    }
}
export async function shopeeServiceTokenMoi(prisma: any, channel: any): Promise<ShopeeService> {
    const service: any = shopeeServiceFromChannel(channel)
    const het = channel?.tokenExpiresAt ? new Date(channel.tokenExpiresAt).getTime() : 0
    if (het && het < Date.now() + 5 * 60_000) await lamMoiTokenKenh(prisma, channel, service)
    return bocTuLamMoi(prisma, channel, service) as ShopeeService
}
/** Lời gọi Shopee nào gặp invalid_access_token ⇒ đọc lại token trong CSDL (autoSync có thể vừa làm mới — token cũ mất hiệu
 *  lực ngay), vẫn cũ thì tự làm mới; rồi thử lại MỘT lần. Shopee viết sai chính tả "acceess" ⇒ bắt cả hai. */
export function bocTuLamMoi(prisma: any, channel: any, service: any): any {
    const TOKEN_HONG = /invalid_ac+e+s+_token/i
    return new Proxy(service, {
        get(dich: any, ten: string | symbol) {
            const v = dich[ten]
            if (typeof v !== 'function' || ten === 'refreshAccessToken' || ten === 'constructor') return v
            return async (...thamSo: any[]) => {
                try { return await v.apply(dich, thamSo) } catch (e: any) {
                    if (!TOKEN_HONG.test(String(e?.message || e))) throw e
                    const moi = await prisma.onlineChannel.findUnique({ where: { id: channel.id } }).catch(() => null)
                    if (moi?.accessToken && moi.accessToken !== dich.credentials?.accessToken) {
                        dich.credentials.accessToken = moi.accessToken
                        dich.credentials.refreshToken = moi.refreshToken
                    } else if (!(await lamMoiTokenKenh(prisma, channel, dich))) throw e
                    return await v.apply(dich, thamSo)
                }
            }
        },
    })
}

async function getShopeeChannel(prisma: any, channelId: string) {
    const channel = await prisma.onlineChannel.findUnique({ where: { id: channelId } })
    if (!channel) throw new Error('Không tìm thấy kênh')
    if (channel.platform !== 'shopee') throw new Error('Flash sale hiện chỉ hỗ trợ kênh Shopee')
    if (!channel.accessToken) throw new Error('Kênh chưa kết nối API (thiếu access token)')

    // TỰ CHỮA cờ registry: cron flashSaleScheduler/autoSync chỉ quét store có
    // hasOnlineChannels=true. Kênh tạo qua đường cũ (trước khi có cột) bị thiếu
    // cờ → plan nằm queued mãi không ai kích hoạt (case KENGISTORE 2026-07-14).
    const schema = (prisma as any).__schema
    if (schema) {
        const { registryPrisma } = await import('../lib/prisma')
        ;(registryPrisma as any).store.updateMany({
            where: { schema, hasOnlineChannels: false } as any,
            data: { hasOnlineChannels: true },
        }).catch(() => { })
    }
    return channel
}

// ─── GET /slots?channelId=&days=7 — khung giờ Shopee còn trống ───────────────
router.get('/slots', async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const channel = await getShopeeChannel(prisma, String(req.query.channelId || ''))
        const service = await shopeeServiceTokenMoi(prisma, channel)
        const now = Math.floor(Date.now() / 1000)
        const days = Math.min(Number(req.query.days) || 7, 7) // Shopee giới hạn ~7 ngày
        /* start_time PHẢI ≥ giờ Shopee lúc nhận (đo 15/10: gọi trễ vài giây là "shop_flash_sale_param_error — start_time
         * should be >= now") ⇒ hỏi từ 1 phút sau; khung sắp bắt đầu vốn đã bị lọc bỏ bên dưới. */
        const slots = await service.flashSaleGetTimeSlots(now + 60, now + days * 86400)
        // Shopee trả cả khung ĐANG chạy / sắp bắt đầu — không còn kịp đăng ký
        // (cron cần đệm ≥2') → lọc bỏ để người dùng không chọn nhầm rồi bị skip.
        const usable = slots.filter(s => Number(s.start_time) > now + 5 * 60)
        res.json({ success: true, data: usable })
    } catch (err: any) {
        // Lỗi của Shopee phải hiện NGUYÊN VĂN (errMsg che thành câu chung chung trên prod)
        res.status(400).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

// ─── POST /kiem-gia {channelId, itemIds[≤50]} — giá thật trên Shopee + điều kiện flash sale (15/10/2026) ─────
// Đo get_item_criteria: mọi ngành đòi giảm ≥ 5% so với GIÁ GỐC ⇒ "giá đang bán − 1đ" chỉ lọt khi mã đang có khuyến mãi của
// shop. Màn hình gọi khi chọn mã để báo TRƯỚC mã nào sẽ bị từ chối — không tự đổi giá (lib/flashSaleKiemGia.ts).
router.post('/kiem-gia', async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const channel = await getShopeeChannel(prisma, String(req.body?.channelId || ''))
        const service = await shopeeServiceTokenMoi(prisma, channel)
        const itemIds: number[] = (Array.isArray(req.body?.itemIds) ? req.body.itemIds : []).map(Number).filter((n: number) => n > 0).slice(0, 50)
        const { docDieuKienTheoNganh, kiemGiaFlashSale } = await import('../lib/flashSaleKiemGia')
        let theoNganh: Map<number, any> | undefined
        let loiDieuKien: string | null = null
        try { theoNganh = await docDieuKienTheoNganh(service) } catch (e: any) { loiDieuKien = String(e?.message || e).slice(0, 200) }
        const items = await kiemGiaFlashSale(service, itemIds, theoNganh)
        res.json({ success: true, data: { items, dieuKienChung: theoNganh?.get(0) ?? null, loiDieuKien } })
    } catch (err: any) {
        res.status(400).json({ success: false, error: String(err?.message || err).slice(0, 400) })
    }
})

// ─── GET/PUT /tu-dong?channelId= — FLASH SALE TỰ ĐỘNG theo gian (15/10/2026) ───────────────────────────────────────
// Chủ shop: "tự động tới giờ là set 10 mã còn hàng, mỗi mã 1 cái". Bộ hẹn giờ tự xếp đợt cho từng khung (lib/flashSaleTuDong.ts).
const MAC_DINH_TU_DONG = { bat: false, soMa: 10, tonMoiMa: 1, gioiHanMua: 1, kieuGia: 'tru-1d', phanTram: 10 }
router.get('/tu-dong', async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        await ensureFlashSaleTable(prisma)
        const channelId = String(req.query.channelId || '')
        // Không truyền channelId ⇒ mọi gian Shopee + cấu hình tự động (tổng quan / vận hành nội bộ)
        if (!channelId) {
            const kenh: any[] = await prisma.onlineChannel.findMany({ where: { platform: 'shopee' }, select: { id: true, name: true, status: true }, orderBy: { name: 'asc' } })
            const cfgs: any[] = await prisma.$queryRawUnsafe(`SELECT * FROM "FlashSaleTuDong"`)
            res.json({ success: true, data: kenh.map(k => {
                const r = cfgs.find(c => c.channelId === k.id)
                return { ten: k.name, trangThaiKenh: k.status, ...(r ? { ...r, khungDaXet: r.khungDaXet != null ? String(r.khungDaXet) : null } : { channelId: k.id, ...MAC_DINH_TU_DONG }) }
            }) })
            return
        }
        const rows: any[] = await prisma.$queryRawUnsafe(`SELECT * FROM "FlashSaleTuDong" WHERE "channelId"=$1`, channelId)
        const r = rows[0]
        res.json({ success: true, data: r ? { ...r, khungDaXet: r.khungDaXet != null ? String(r.khungDaXet) : null } : { channelId, ...MAC_DINH_TU_DONG } })
    } catch (err: any) {
        res.status(400).json({ success: false, error: errMsg(err) })
    }
})
router.put('/tu-dong', async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        await ensureFlashSaleTable(prisma)
        const b = req.body || {}
        const channel = await getShopeeChannel(prisma, String(b.channelId || ''))
        const so = (v: any, lo: number, hi: number, mac: number) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : mac }
        const cfg = {
            bat: b.bat === true,
            soMa: so(b.soMa, 1, 50, 10),
            tonMoiMa: so(b.tonMoiMa, 1, 1000, 1),
            gioiHanMua: so(b.gioiHanMua, 0, 100, 1),
            kieuGia: b.kieuGia === 'phan-tram' ? 'phan-tram' : 'tru-1d',
            phanTram: so(b.phanTram, 5, 90, 10),
        }
        // Bật lại / đổi cách ⇒ xoá bộ đếm "không có mã" để thử ngay ở khung kế
        const rows: any[] = await prisma.$queryRawUnsafe(
            `INSERT INTO "FlashSaleTuDong" ("channelId", bat, "soMa", "tonMoiMa", "gioiHanMua", "kieuGia", "phanTram", "khongMaLienTiep", "updatedAt")
             VALUES ($1,$2,$3,$4,$5,$6,$7,0,now())
             ON CONFLICT ("channelId") DO UPDATE SET bat=$2, "soMa"=$3, "tonMoiMa"=$4, "gioiHanMua"=$5, "kieuGia"=$6, "phanTram"=$7,
                 "khongMaLienTiep"=0, "updatedAt"=now()
             RETURNING *`,
            channel.id, cfg.bat, cfg.soMa, cfg.tonMoiMa, cfg.gioiHanMua, cfg.kieuGia, cfg.phanTram)
        const r = rows[0]
        res.json({ success: true, data: { ...r, khungDaXet: r?.khungDaXet != null ? String(r.khungDaXet) : null } })
    } catch (err: any) {
        res.status(400).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

// ─── GET /plans?channelId= — hàng đợi + trạng thái ───────────────────────────
router.get('/plans', async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        await ensureFlashSaleTable(prisma)
        const channelId = String(req.query.channelId || '')
        const rows = await prisma.$queryRawUnsafe(
            `SELECT * FROM "FlashSalePlan" ${channelId ? `WHERE "channelId" = $1` : ''}
             ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, position ASC, "startTime" ASC
             LIMIT 100`,
            ...(channelId ? [channelId] : [])
        )
        // timeslotId/shopeeFlashSaleId là BIGINT → pg trả BigInt, JSON.stringify
        // nổ "Do not know how to serialize a BigInt" (chỉ lộ khi bảng CÓ dữ liệu).
        const safe = (rows as any[]).map(r =>
            Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v]))
        )
        res.json({ success: true, data: safe })
    } catch (err: any) {
        res.status(400).json({ success: false, error: errMsg(err) })
    }
})

// ─── POST /plans — xếp N flash sale vào hàng đợi (KHÔNG đẩy Shopee ngay) ─────
// body: { channelId, slots: [{timeslotId,startTime,endTime}], discountPercent,
//         stockPerItem, purchaseLimit, items: [{itemId, name, price}] }
router.post('/plans', async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        await ensureFlashSaleTable(prisma)
        const { channelId, slots, discountPercent, stockPerItem, purchaseLimit, items, title } = req.body || {}
        const kieuGia = req.body?.kieuGia === 'phan-tram' ? 'phan-tram' : 'tru-1d'
        await getShopeeChannel(prisma, String(channelId || '')) // validate kênh

        const slotList: any[] = Array.isArray(slots) ? slots : []
        const itemList: any[] = Array.isArray(items) ? items : []
        if (slotList.length === 0) { res.status(400).json({ success: false, error: 'Chưa chọn khung giờ nào' }); return }
        if (itemList.length === 0) { res.status(400).json({ success: false, error: 'Chưa chọn sản phẩm nào' }); return }
        if (itemList.length > 50) { res.status(400).json({ success: false, error: 'Shopee tối đa 50 sản phẩm/flash sale' }); return }
        const pct = kieuGia === 'phan-tram' ? Number(discountPercent) : 0
        if (kieuGia === 'phan-tram' && (!Number.isFinite(pct) || pct < 5 || pct > 90)) {
            res.status(400).json({ success: false, error: 'Phần trăm giảm phải trong khoảng 5–90%' }); return
        }
        const stock = Math.max(1, Number(stockPerItem) || 1)
        const limit = Math.max(0, Number(purchaseLimit) || 0)

        const maxPos: any[] = await prisma.$queryRawUnsafe(`SELECT COALESCE(MAX(position),0)::int AS p FROM "FlashSalePlan"`)
        let pos = (maxPos[0]?.p ?? 0) + 1
        const created: string[] = []
        for (const s of slotList) {
            const start = new Date(Number(s.startTime) * 1000)
            const end = new Date(Number(s.endTime) * 1000)
            if (isNaN(start.getTime()) || isNaN(end.getTime()) || !s.timeslotId) continue
            const id = uid()
            await prisma.$executeRawUnsafe(
                `INSERT INTO "FlashSalePlan"
                 (id, "channelId", title, "timeslotId", "startTime", "endTime", items,
                  "discountPercent", "stockPerItem", "purchaseLimit", status, position, "kieuGia")
                 VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,'queued',$11,$12)`,
                id, String(channelId), String(title || (kieuGia === 'tru-1d' ? 'Flash sale giá đang bán −1đ' : `Flash sale -${pct}%`)),
                Number(s.timeslotId), start, end, JSON.stringify(itemList),
                pct, stock, limit, pos++, kieuGia
            )
            created.push(id)
        }
        if (created.length === 0) { res.status(400).json({ success: false, error: 'Không có khung giờ hợp lệ' }); return }
        res.json({
            success: true,
            data: { created: created.length },
            message: `Đã xếp ${created.length} flash sale vào hàng đợi — hệ thống sẽ tự đẩy lên Shopee tuần tự (hết sale trước mới tới sale sau).`,
        })
    } catch (err: any) {
        res.status(400).json({ success: false, error: errMsg(err) })
    }
})

// ─── DELETE /plans/:id — huỷ plan ────────────────────────────────────────────
router.delete('/plans/:id', async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        await ensureFlashSaleTable(prisma)
        const rows: any[] = await prisma.$queryRawUnsafe(`SELECT * FROM "FlashSalePlan" WHERE id = $1`, req.params.id)
        const plan = rows[0]
        if (!plan) { res.status(404).json({ success: false, error: 'Không tìm thấy kế hoạch' }); return }

        // Còn đợt trên Shopee (đang chạy, hoặc đợt dở của lượt bị đứt nằm ở plan 'queued'/'failed') → tắt + xoá bên Shopee trước
        if (plan.shopeeFlashSaleId && !['ended', 'cancelled'].includes(plan.status)) {
            const channel = await getShopeeChannel(prisma, plan.channelId)
            const service = await shopeeServiceTokenMoi(prisma, channel)
            try { await service.flashSaleUpdateStatus(Number(plan.shopeeFlashSaleId), 2) } catch { /* đã tắt/đang chạy */ }
            try { await service.flashSaleDelete(Number(plan.shopeeFlashSaleId)) } catch { /* sale đang chạy không xoá được */ }
        }
        await prisma.$executeRawUnsafe(
            `UPDATE "FlashSalePlan" SET status='cancelled', "updatedAt"=now() WHERE id=$1`, req.params.id)
        res.json({ success: true, message: 'Đã huỷ kế hoạch flash sale' })
    } catch (err: any) {
        res.status(400).json({ success: false, error: errMsg(err) })
    }
})

export default router
