// ═══════════════════════════════════════════════════════════════════════════════
//  SHOPEE PILOT — API cho giao diện kengi.vn/pilot-shopee/ (31/10/2026; giao diện sang FE 01/11/2026)
//
//  Giao diện Shopee Pilot của chủ shop (route FE src/app/(dashboard)/pilot-shopee, đăng nhập JWT kengi.vn) gọi các
//  đường này. Toàn bộ nghiệp vụ ở lib/shopeePilot.ts; ở đây chỉ xác thực + đổi lỗi thành HTTP.
//
//  Xác thực: authMiddleware (X-API-Key + x-store-code, hoặc JWT đăng nhập). Khoá chỉ-đọc
//  đã bị authMiddleware chặn mọi POST; ở đây chặn thêm theo vai trò cho thao tác ghi.
//  Tiện ích theo cửa hàng (01/11/2026): chỉ cửa hàng được quản trị bật `shopee_pilot` (lib/tienIchCuaHang) mới
//  đọc / ghi được — chưa bật ⇒ 403 { ma: 'chua_bat_tien_ich' }, đọc registry hỏng ⇒ 503 (vẫn chặn, nói thật).
//  Hợp đồng trả về giữ đúng như backend cũ của Pilot: GET /state → object trạng thái,
//  POST /:action → { result } hoặc { error } kèm mã lỗi.
// ═══════════════════════════════════════════════════════════════════════════════

import { Router, Response, NextFunction } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { registryPrisma } from '../lib/prisma'
import { ToolError } from '../lib/mcpTypes'
import { lyDoChanPilot } from '../lib/tienIchCuaHang'
import { chanXemPilot } from '../lib/quyenXemPilot'
import {
    khoSql, xayTrangThai, chayChuKy, thucThi, huyKeHoach, taoKeHoachGia, taoKeHoachDang, taoKeHoachKhuyenMai,
    tuyChonDang, thuocTinhNganh, kiemKetNoi, luuCauHinh, luuHoSo, xoaHoSo, luuLaiRieng, xoaLaiRieng, timNganh, timHangChoHoSo,
    goiYAnhChoSku, HUONG_DAN_PILOT, type NgCanh,
} from '../lib/shopeePilot'
import { xayTrangThaiCombo, lapKeHoachCombo, lapKeHoachSuaCombo } from '../lib/comboPilot'

const router = Router()
const QUAN_LY = ['admin', 'manager', 'owner', 'superadmin']

function ngCanh(req: AuthRequest): NgCanh {
    return { prisma: req.storePrisma as any, kho: khoSql(req.storePrisma as any), nguoi: (req.user as any)?.email || req.user?.userId || null }
}

/** Thao tác ghi (lập kế hoạch, thực thi, chu kỳ, đổi cấu hình): khoá phải có quyền ghi và người phải là quản lý. */
function lyDoKhongGhi(req: AuthRequest): string | null {
    const scopes = (req as any).apiKeyScopes
    if (scopes !== undefined && !/admin|write|\*/i.test(String(scopes))) return 'API key chỉ có quyền đọc — Shopee Pilot cần khoá read,write.'
    if (!QUAN_LY.includes(String(req.user?.role || ''))) return 'Chỉ quản lý / chủ cửa hàng được thao tác Shopee Pilot.'
    return null
}

function traLoi(res: Response, e: any, viec: string) {
    if (e instanceof ToolError) { res.status(400).json({ error: e.message }); return }
    console.error(`[ShopeePilot] ${viec} lỗi:`, e?.message || e)
    res.status(500).json({ error: `Lỗi máy chủ khi ${viec}: ${String(e?.message || e).slice(0, 300)}` })
}

/** Cửa hàng phải được quản trị bật tiện ích Shopee Pilot — chặn cả đọc lẫn ghi. */
async function chanChuaBat(req: AuthRequest, res: Response, next: NextFunction) {
    const lyDo = await lyDoChanPilot(req.user?.storeCode)
    if (!lyDo) { next(); return }
    res.status(lyDo.ma === 'chua_bat_tien_ich' ? 403 : 503).json({ error: lyDo.loi, ma: lyDo.ma })
}

/** TT-15 (10/11/2026): trạng thái / kết quả mang giá vốn, lãi, phí từng mã ⇒ cần quyền xem «SP trên sàn» + «Giá vốn» hoặc
 *  «Lợi nhuận» (lib/quyenXemPilot) — trước đây thu ngân / nhân viên cầm JWT gọi thẳng là đọc được. */
const chanXem = chanXemPilot('Shopee Pilot', true)

router.get('/state', authMiddleware, chanChuaBat, chanXem, async (req: AuthRequest, res: Response) => {
    if (!req.storePrisma) { res.status(401).json({ error: 'Chưa xác thực cửa hàng' }); return }
    // ?q= (mã / tên / item_id) &offset= &lim= — phân trang + tìm phía máy chủ (SP-07, 09/11/2026); không truyền ⇒ trang đầu như cũ
    const mot = (v: any) => (Array.isArray(v) ? v[0] : v)
    const o = { q: typeof mot(req.query.q) === 'string' ? mot(req.query.q) : undefined, offset: mot(req.query.offset), lim: mot(req.query.lim) }
    try { res.json(await xayTrangThai(ngCanh(req), o)) } catch (e) { traLoi(res, e, 'đọc trạng thái') }
})

/** Tab «Combo & Quà tặng» (05/12/2026, lib/comboPilot): gợi ý từ giỏ hàng 90 ngày, chương trình Pilot đã tạo, kế hoạch. ?channelId=
 *  = gian (mặc định gian đang chọn của Pilot); ?live=1 = đọc thêm chương trình ĐANG có trên Shopee (vài lời gọi API — chỉ khi bấm). */
router.get('/combo-state', authMiddleware, chanChuaBat, chanXem, async (req: AuthRequest, res: Response) => {
    if (!req.storePrisma) { res.status(401).json({ error: 'Chưa xác thực cửa hàng' }); return }
    const mot = (v: any) => (Array.isArray(v) ? v[0] : v)
    const kenhId = typeof mot(req.query.channelId) === 'string' && mot(req.query.channelId) ? String(mot(req.query.channelId)) : null
    try {
        res.json(await xayTrangThaiCombo({ ...ngCanh(req), ...(kenhId ? { kenhId } : {}) }, { live: String(mot(req.query.live) || '') === '1' }))
    } catch (e) { traLoi(res, e, 'đọc combo & quà tặng') }
})

router.get('/guide', authMiddleware, chanChuaBat, (_req: AuthRequest, res: Response) => {
    res.json({ markdown: HUONG_DAN_PILOT })
})

type Viec = (ctx: NgCanh, body: any) => Promise<any>
const VIEC: Record<string, { ghi: boolean; chay: Viec }> = {
    cycle: { ghi: true, chay: ctx => chayChuKy(ctx) },
    execute: { ghi: true, chay: (ctx, b) => thucThi(ctx, String(b?.planId || '')) },
    cancel: { ghi: true, chay: (ctx, b) => huyKeHoach(ctx, String(b?.planId || '')) },
    // itemId (SP-11, 10/11/2026): trang gửi kèm mã sản phẩm Shopee của dòng đang sửa — SKU có thể trùng giữa hai listing
    price: {
        ghi: true,
        chay: (ctx, b) => taoKeHoachGia(ctx, {
            sku: String(b?.sku || ''), itemId: b?.itemId ? String(b.itemId) : undefined, price: Number(b?.price), idempotencyKey: b?.idempotencyKey,
        }),
    },
    listing: {
        ghi: true,
        chay: (ctx, b) => taoKeHoachDang(ctx, {
            sku: String(b?.sku || ''), title: b?.title, description: b?.description,
            categoryId: Number(b?.categoryId), weightGram: Number(b?.weightGram),
            attributes: b?.attributes, brandId: b?.brandId, brandName: b?.brandName, hidden: b?.hidden === true,
            idempotencyKey: b?.idempotencyKey, saveProfile: b?.saveProfile === 'nhom' || b?.saveProfile === 'sku' ? b.saveProfile : null,
            categoryPath: b?.categoryPath,
        }),
    },
    campaign: {
        ghi: true,
        chay: (ctx, b) => taoKeHoachKhuyenMai(ctx, {
            name: b?.name, skus: Array.isArray(b?.skus) ? b.skus : [], itemIds: Array.isArray(b?.itemIds) ? b.itemIds : undefined,
            discountRate: Number(b?.discountRate),
            startTime: Number(b?.startTime), endTime: Number(b?.endTime), purchaseLimit: Number(b?.purchaseLimit), idempotencyKey: b?.idempotencyKey,
        }),
    },
    config: { ghi: true, chay: (ctx, b) => luuCauHinh(ctx, b) },
    connection: { ghi: false, chay: (ctx, b) => kiemKetNoi(ctx, { thuNapAnh: b?.uploadTest === true }) },
    'profile-save': { ghi: true, chay: (ctx, b) => luuHoSo(ctx, b?.profile || b) },
    'profile-delete': { ghi: true, chay: (ctx, b) => xoaHoSo(ctx, String(b?.id || '')) },
    // lãi riêng theo nhóm hàng / mã hàng (12/11/2026) — { rule: { scope, key, targetMarginRate, minMarginRate }, oldScope?, oldKey? }
    'margin-rule-save': { ghi: true, chay: (ctx, b) => luuLaiRieng(ctx, b) },
    'margin-rule-delete': { ghi: true, chay: (ctx, b) => xoaLaiRieng(ctx, { scope: b?.scope, key: b?.key }) },
    'category-search': { ghi: false, chay: (ctx, b) => timNganh(ctx, { keyword: String(b?.keyword || '') }) },
    'product-search': { ghi: false, chay: (ctx, b) => timHangChoHoSo(ctx, { keyword: String(b?.keyword || '') }) },
    'listing-options': { ghi: false, chay: (ctx, b) => tuyChonDang(ctx, { sku: String(b?.sku || ''), tuKhoa: b?.keyword }) },
    'listing-attributes': { ghi: false, chay: (ctx, b) => thuocTinhNganh(ctx, { categoryId: Number(b?.categoryId) }) },
    // ảnh cần chụp cho một mặt hàng kho (12/11/2026) — đọc thuần
    'image-guide': { ghi: false, chay: (ctx, b) => goiYAnhChoSku(ctx, { sku: String(b?.sku || '') }) },
    /* Combo & Quà tặng (05/12/2026, lib/comboPilot) — lập NHÁP; tạo thật trên Shopee đi qua 'execute' như mọi kế hoạch.
     * combo-plan: { channelId?, loai: 'combo'|'mua-kem'|'qua-tang', ten?, batDau?, ketThuc?, quyTac?, mon?, monChinh?, monPhu?,
     *               chiToiThieu?, soQua?, gioiHanMua?, nguon?, lyDo?, goiYId?, idempotencyKey? }
     * combo-fix : { planId, viec: 'go-mon'|'ket-thuc', mon?, lyDo? } — chỉ chương trình DO PILOT TẠO */
    'combo-plan': {
        ghi: true,
        chay: (ctx, b) => lapKeHoachCombo(ctx, {
            channelId: b?.channelId ? String(b.channelId) : null, loai: b?.loai, ten: b?.ten, batDau: Number(b?.batDau) || null, ketThuc: Number(b?.ketThuc) || null,
            quyTac: b?.quyTac, mon: Array.isArray(b?.mon) ? b.mon : undefined, monChinh: Array.isArray(b?.monChinh) ? b.monChinh : undefined,
            monPhu: Array.isArray(b?.monPhu) ? b.monPhu : undefined, chiToiThieu: b?.chiToiThieu ?? null, soQua: b?.soQua ?? null, gioiHanMua: b?.gioiHanMua ?? null,
            nguon: typeof b?.nguon === 'string' ? b.nguon : null, lyDo: typeof b?.lyDo === 'string' ? b.lyDo : null,
            goiYId: typeof b?.goiYId === 'string' ? b.goiYId : null, idempotencyKey: typeof b?.idempotencyKey === 'string' ? b.idempotencyKey : null,
        }),
    },
    'combo-fix': {
        ghi: true,
        chay: (ctx, b) => lapKeHoachSuaCombo(ctx, { planId: String(b?.planId || ''), viec: b?.viec === 'go-mon' ? 'go-mon' : 'ket-thuc', mon: Array.isArray(b?.mon) ? b.mon : undefined, lyDo: b?.lyDo }),
    },
}

router.post('/:action', authMiddleware, chanChuaBat, chanXem, async (req: AuthRequest, res: Response) => {
    if (!req.storePrisma) { res.status(401).json({ error: 'Chưa xác thực cửa hàng' }); return }
    const viec = VIEC[String(req.params.action)]
    if (!viec) { res.status(404).json({ error: `Không có thao tác "${req.params.action}"` }); return }
    if (viec.ghi) {
        const lyDo = lyDoKhongGhi(req)
        if (lyDo) { res.status(403).json({ error: lyDo }); return }
    }
    try {
        const result = await viec.chay(ngCanh(req), req.body || {})
        /* Bật lịch ⇒ bật cờ registry hasAiJobs để cron (aiAgentCron) quét cửa hàng này — cron chỉ chạm store có cờ. */
        if (req.params.action === 'config' && result?.schedule?.enabled) {
            const schema = req.user?.branchSchema || req.user?.storeSchema
            if (schema) await (registryPrisma as any).store.updateMany({ where: { schema }, data: { hasAiJobs: true } }).catch(() => { })
        }
        res.json({ result })
    } catch (e) { traLoi(res, e, String(req.params.action)) }
})

export default router
