import { Router, Response, Request } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { cacheGet, cacheSet, cacheDel } from '../lib/cache'
import { registryPrisma, getStorePrisma } from '../lib/prisma'
import { duongPilotCuaTieuDe, NHOM_PILOT } from '../lib/pilotBaoChuShop'
import { coQuyen } from '../middleware/permissionMiddleware'
import { QUYEN_GIA_VON, QUYEN_TIEN_NCC, nguoiCoQuyen } from '../lib/anTruongTheoQuyen'
import { nhomTinCanhKiotViet, QUYEN_XEM_CANH_KV } from '../lib/tinCanhKiotViet'

const router = Router()

/**
 * SSE ĐÃ GỠ (02/09/2026) — xem chú thích ở route GET /stream bên dưới.
 * Mọi thông báo đi bằng hai đường còn lại, cả hai đều BỀN:
 *   - Web: ghi bảng Notification → FE poll GET /notifications mỗi 15 giây.
 *   - App Android: FCM push (sendPushToStore).
 */

// ─── FCM push (đẩy tức thì tới app Android kể cả khi app đóng) ───────────────
// Token truy cập lấy từ metadata server của Cloud Run (service account mặc định,
// scope cloud-platform) — không cần file key. Local dev không có metadata → bỏ qua.
const FCM_PROJECT = process.env.FCM_PROJECT_ID || 'kengi-tech'
let fcmToken: { token: string; exp: number } | null = null

async function getFcmAccessToken(): Promise<string | null> {
    if (fcmToken && Date.now() < fcmToken.exp - 60_000) return fcmToken.token
    try {
        const r = await fetch(
            'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
            { headers: { 'Metadata-Flavor': 'Google' } },
        )
        if (!r.ok) return null
        const d: any = await r.json()
        fcmToken = { token: d.access_token, exp: Date.now() + (d.expires_in || 3600) * 1000 }
        return fcmToken.token
    } catch { return null }
}

/** Bảng DeviceToken tự vá (per-store schema). */
export async function ensureDeviceTokenTable(prisma: any): Promise<void> {
    await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "DeviceToken" (
            "token" TEXT NOT NULL,
            "platform" TEXT NOT NULL DEFAULT 'android',
            "userId" TEXT,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "DeviceToken_pkey" PRIMARY KEY ("token")
        )`).catch(() => { })
}

/* BẢNG TẠO LƯỜI ⇒ DÒ TRƯỚC KHI CHẠM (17/11/2026). DeviceToken chỉ có ở cửa hàng đã từng đăng ký máy / bắn push — prod 17/11
 * chỉ 3/12 cửa hàng có. Vòng gỡ token ở POST /device-token trước đây chạy DELETE vào MỌI cửa hàng khác rồi nuốt lỗi, nhưng client
 * Prisma (log 'error') tự in "Raw query failed … 42P01 relation "DeviceToken" does not exist" TRƯỚC khi ném: đo log prod đúng 9
 * dòng mỗi lần một máy đăng ký (33 lần / 14 giờ = 297 dòng), kèm dựng client + mở kết nối cho cửa hàng không hề có bảng. */

/** Client cửa hàng này đã có bảng DeviceToken chưa — to_regclass không bao giờ lỗi, phân giải cùng search_path với câu đọc.
 *  `null` = kết quả lạ ⇒ người gọi cứ đọc như cũ (đọc thừa chỉ tốn một dòng log, bỏ nhầm thì mất số đo). */
export async function coBangDeviceToken(prisma: any): Promise<boolean | null> {
    const [r] = await prisma.$queryRawUnsafe(`SELECT to_regclass('"DeviceToken"') IS NOT NULL AS co`)
    return r?.co === true ? true : r?.co === false ? false : null
}

/** Các schema ĐANG CÓ bảng DeviceToken — MỘT câu đọc danh mục hệ thống qua client registry (cùng CSDL với mọi schema cửa hàng),
 *  không bao giờ lỗi vì thiếu bảng. `null` = không biết (câu dò hỏng / dòng lạ). */
export async function schemaCoBangDeviceToken(registry: any): Promise<Set<string> | null> {
    try {
        const rows: any = await registry.$queryRawUnsafe(
            `SELECT n.nspname::text AS "schema" FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relname = 'DeviceToken' AND c.relkind IN ('r', 'p')`)
        if (!Array.isArray(rows) || rows.some((r: any) => typeof r?.schema !== 'string' || !r.schema)) return null
        return new Set(rows.map((r: any) => r.schema as string))
    } catch { return null }
}

/** Gỡ `token` khỏi mọi cửa hàng KHÁC `schemaHienTai` (MỘT token = MỘT cửa hàng). Chỉ chạm cửa hàng ĐANG CÓ bảng DeviceToken —
 *  chưa có bảng thì token không thể nằm ở đó: không dựng client, không câu nào đụng bảng thiếu. Danh mục chỉ được tin khi nó
 *  thấy bảng ở CHÍNH cửa hàng vừa ghi token; dò hỏng / lạ ⇒ quét như cũ (mọi cửa hàng khác, nuốt lỗi) — sót token là máy nhận
 *  push của cửa hàng khác, còn quét thừa chỉ tốn vài dòng log. Tuần tự từng schema (pool nhỏ). Trả các schema đã chạy DELETE. */
export async function goTokenKhoiCuaHangKhac(
    token: string,
    schemaHienTai: string | undefined,
    dep: { registry: any; layClient: (schema: string) => any } = { registry: registryPrisma, layClient: getStorePrisma },
): Promise<string[]> {
    // không rõ cửa hàng hiện tại ⇒ không quét: quét mù là gỡ luôn token VỪA ghi (máy mất push); bỏ quét chỉ để sót token ở cửa
    // hàng cũ — dọn được bằng POST /admin/dedupe-device-tokens
    if (!token || !schemaHienTai) return []
    const stores: { schema: string | null }[] = await dep.registry.store.findMany({ select: { schema: true } })
    const coBang = await schemaCoBangDeviceToken(dep.registry)
    const loc = coBang && coBang.has(schemaHienTai) ? coBang : null
    const daCham: string[] = []
    for (const s of stores) {
        if (!s.schema || s.schema === schemaHienTai) continue
        if (loc && !loc.has(s.schema)) continue
        daCham.push(s.schema)
        try {
            await dep.layClient(s.schema).$executeRawUnsafe(`DELETE FROM "DeviceToken" WHERE token = $1`, token)
        } catch { /* lỗi lẻ một cửa hàng không chặn cửa hàng khác */ }
    }
    return daCham
}

/** Thông tin kèm theo push (06/10/2026) — app Android dùng để:
 *  - `id`: id bản ghi Notification ⇒ worker poll 15' KHÔNG vẽ lại lần hai (trước đây
 *    push không mang id nên mỗi sự kiện hiện HAI lần trên khay);
 *  - `type`: chọn KÊNH thông báo theo nhóm (khiếu nại/đơn mới có chuông, hoá đơn im);
 *  - `route`: bấm vào mở thẳng màn liên quan ('returns', 'online-orders', …).
 *  - `nhom` (10/11/2026, X-06): nhóm/kênh nói THẲNG — tin cùng `type` mà khác nhóm (tin "Pilot cần người" là 'warning' như
 *    tin duyệt chi nhánh) không suy được nhóm từ type. App ≥ 1.0.47 đọc; app cũ bỏ qua, tự suy từ type như trước.
 *  - `web` (X-06): đường trang WEB ('/pilot-shopee'…) cho tin mà app chưa có màn — app ≥ 1.0.47 bấm vào mở trình duyệt
 *    https://kengi.vn<web>. KHÔNG nhét vào `route`: app cũ gặp route lạ thì navigate hỏng, bấm không mở gì.
 *  App cũ chỉ đọc title/message — khoá thêm vô hại. */
/**
 * `chiNguoi` (06/12/2026, phiếu chuyển chi nhánh): CHỈ bắn tới máy của các người dùng này (DeviceToken.userId) — mảng rỗng ⇒
 * không bắn máy nào. Bỏ trống ⇒ mọi máy của cửa hàng như trước. KHÔNG vào phần `data` của tin (duLieuPush chỉ lấy khoá đã khai).
 */
export interface PushExtra { id?: string; type?: string; route?: string; nhom?: string; web?: string; chiNguoi?: string[] }

/** Phần `data` của tin FCM (data-only — xem chú thích trong sendPushToStore). Tách riêng để bộ kiểm soi đủ khoá. */
export function duLieuPush(title: string, body: string, extra: PushExtra = {}): Record<string, string> {
    return {
        title, message: body,
        ...(extra.id ? { id: String(extra.id) } : {}),
        ...(extra.type ? { type: String(extra.type) } : {}),
        ...(extra.route ? { route: String(extra.route) } : {}),
        ...(extra.nhom ? { nhom: String(extra.nhom) } : {}),
        ...(extra.web ? { web: String(extra.web) } : {}),
    }
}

/** Tin mang giá vốn, lãi, tiền nợ nhà cung cấp cần quyền gì mới được thấy (29/12/2026) — chuông (GET /) và push dùng CHUNG bảng này. null = tin
 *  cho mọi người. Tin Pilot kể vốn, lãi từng mã nên theo đúng luật mở trang Pilot (lib/quyenXemPilot); Facebook Pilot không có số đó. */
export function quyenXemTin(type = '', title = ''): readonly string[] | null {
    switch (type) {
        case 'loi_nhuan_thap':                        // lãi từng đơn sàn
        case 'weekly-brief': return QUYEN_GIA_VON     // vốn cần để nhập hàng, vốn nằm chết
        case 'payment_due': return QUYEN_TIEN_NCC
        case 'warning': {
            // 02/01/2027: tin bộ canh webhook KiotViet — chủ shop / quản lý (người sửa được cài đặt), thu ngân khỏi nhận
            if (nhomTinCanhKiotViet(title)) return QUYEN_XEM_CANH_KV
            const web = duongPilotCuaTieuDe(title)
            return web && web !== '/pilot-facebook' ? QUYEN_GIA_VON : null
        }
    }
    return null
}

/** Bắn push FCM tới mọi thiết bị đã đăng ký của store. Token chết (404/400
 * UNREGISTERED) bị xoá luôn. Mọi lỗi nuốt êm — push là phụ, không được làm
 * hỏng luồng chính. */
export async function sendPushToStore(prisma: any, title: string, body: string, extra: PushExtra = {}): Promise<number> {
    try {
        await ensureDeviceTokenTable(prisma)
        const canQuyen = quyenXemTin(extra.type, title)
        const chiNguoi = Array.isArray(extra.chiNguoi) ? [...new Set(extra.chiNguoi.filter(Boolean).map(String))]
            : canQuyen ? await nguoiCoQuyen(prisma, canQuyen) : null
        if (chiNguoi && !chiNguoi.length) return 0
        const rows: any[] = chiNguoi
            ? await prisma.$queryRawUnsafe(
                `SELECT token FROM "DeviceToken" WHERE "userId" = ANY($1::text[]) ORDER BY "updatedAt" DESC LIMIT 100`, chiNguoi)
            : await prisma.$queryRawUnsafe(
                `SELECT token FROM "DeviceToken" ORDER BY "updatedAt" DESC LIMIT 100`)
        if (!rows.length) return 0
        const access = await getFcmAccessToken()
        if (!access) return 0
        let sent = 0
        for (const { token } of rows) {
            try {
                const r = await fetch(`https://fcm.googleapis.com/v1/projects/${FCM_PROJECT}/messages:send`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${access}` },
                    body: JSON.stringify({
                        message: {
                            token,
                            // DATA-ONLY (01/09/2026): notification-payload để HỆ THỐNG vẽ khi
                            // app chạy nền — Android tự gộp cụt lủn, không xoè được nội dung,
                            // "phải vào app mới xem được". Data-only thì onMessageReceived
                            // chạy CẢ KHI NỀN, app tự vẽ từng thông báo + nhóm xoè được.
                            // App cũ vẫn hiện bình thường (đã có fallback đọc data.title/message).
                            data: duLieuPush(title, body, extra),
                            android: { priority: 'HIGH' },
                        },
                    }),
                })
                if (r.ok) sent++
                else {
                    const t = await r.text()
                    if (r.status === 404 || t.includes('UNREGISTERED') || t.includes('INVALID_ARGUMENT')) {
                        await prisma.$executeRawUnsafe(`DELETE FROM "DeviceToken" WHERE token = $1`, token).catch(() => { })
                    }
                }
            } catch { /* từng token lỗi không chặn token khác */ }
        }
        if (sent > 0) console.log(`[FCM] push '${title}' → ${sent} thiết bị`)
        return sent
    } catch { return 0 }
}

// GET /api/notifications/stats
router.get('/stats', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const outOfStock = await prisma.product.count({ where: { stock: 0, productType: { not: 'service' } } })
        const lowStock = await prisma.product.count({ where: { stock: { gt: 0, lte: 5 }, productType: { not: 'service' } } })
        // Phiếu nhập đến hạn/quá hạn thanh toán (còn công nợ, dueDate <= hôm nay+3)
        let dueCount = 0
        try {
            const now = new Date()
            const lead = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 4) // < đầu ngày (hôm nay+4) = hết hôm nay+3
            dueCount = await prisma.importReceipt.count({
                where: {
                    dueDate: { not: null, lt: lead },
                    paymentStatus: { not: 'paid' },
                    status: { notIn: ['cancelled', 'draft', 'returned'] },
                },
            })
        } catch { /* cột chưa migrate ở store cũ — bỏ qua */ }
        res.json({ success: true, data: { total: outOfStock + lowStock + dueCount, critical: outOfStock, warning: lowStock + dueCount } })
    } catch { res.status(500).json({ success: false, error: 'Internal server error' }) }
})

// GET /api/notifications/stream — SSE connection
// GET /notifications/stream — ĐÃ GỠ SSE (02/09/2026)
//
// VÌ SAO: Cloud Run tính tiền theo thời gian request còn mở. Mỗi tab kengi.vn
// đăng nhập giữ một kết nối SSE vĩnh viễn (nối lại mỗi 300 giây), nên chỉ cần
// MỘT tab mở cả ngày là một instance bị tính tiền 24/7. Đo 30 ngày tới
// 02/09/2026: endpoint này + /api/events chiếm 98% số giây tính tiền của service,
// khoảng 2 triệu VND trong hoá đơn 3,1 triệu, trong khi KHÔNG thêm thông tin gì:
// mọi sự kiện đã được ghi vào bảng Notification trước khi đẩy, và hook poll của
// FE đã tự toast thông báo mới (einvoice/system/error).
//
// KHÔNG XOÁ HẲN ROUTE: tab cũ mở nhiều ngày vẫn chạy bundle cũ và còn nối lại
// dài dài. Trả 410 TỨC THÌ, không auth, không chạm DB — mỗi lần nối chỉ tốn vài
// mili giây thay vì giữ máy chủ 300 giây.
router.get('/stream', (_req: Request, res: Response) => {
    res.status(410).json({
        success: false,
        error: 'Kênh SSE đã gỡ. Dùng GET /api/notifications (poll 15 giây) hoặc FCM push.',
    })
})

// GET /api/notifications — list recent in-app notifications (static for now)
/** NHÓM + MÀN ĐÍCH của một thông báo (06/10/2026) — app Android lọc theo nhóm, chọn kênh
 *  thông báo, bấm vào mở đúng màn. Trước đây app chỉ biết low_stock/payment_due, mọi loại
 *  khác (hoá đơn, đơn mới…) hiện chung nhãn "HỆ THỐNG". Thêm trường, KHÔNG đổi trường cũ. */
/** Tiêu đề tin "hàng đang tới" của phiếu chuyển chi nhánh (lib/baoChuyenChiNhanh) — bấm mở sẵn lọc phiếu chờ nhận. */
export const DAU_TIN_HANG_DANG_TOI = '📦 Hàng đang tới'

/** Trang web của tin phiếu chuyển chi nhánh theo tiêu đề: hàng đang tới ⇒ lọc phiếu chờ nhận; nhận thiếu / huỷ ⇒ danh sách. */
export function webTinChuyenChiNhanh(title = ''): string {
    return String(title || '').startsWith(DAU_TIN_HANG_DANG_TOI) ? '/dashboard-chuyen-chi-nhanh?cho-nhan=1' : '/dashboard-chuyen-chi-nhanh'
}

export function phanNhomThongBao(type: string, title = ''): { nhom: string; route: string | null; web?: string } {
    switch (type) {
        case 'return_request':
        case 'dispute_result': return { nhom: 'khieu_nai', route: 'returns' }
        case 'new_order':
        case 'loi_nhuan_thap': return { nhom: 'don_hang', route: 'online-orders' }
        // 30/10/2026: AI đã soạn nháp trả lời chat Shopee, chờ người duyệt (routes/chatChoDuyet.ts) — khẩn như đơn mới (hạn 12 giờ)
        case 'chat_cho_duyet': return { nhom: 'don_hang', route: 'chat-duyet' }
        case 'einvoice': return { nhom: 'hoa_don', route: null }
        case 'payment_due': return { nhom: 'cong_no', route: 'payment-due' }
        case 'low_stock': return { nhom: 'kho', route: 'inventory' }
        case 'tax-audit':
        case 'tax-deadline':
        case 'tax-reconcile': return { nhom: 'thue', route: 'tax' }
        // Kengi Vault (20/10/2026): giấy tờ sắp hết hạn — app chưa có màn kho tài liệu ⇒ không route
        case 'tai_lieu_het_han': return { nhom: 'he_thong', route: null }
        // 06/12/2026: phiếu chuyển chi nhánh — hàng đang tới / nhận thiếu / bị huỷ (lib/baoChuyenChiNhanh). App ≥ 1.0.62 có màn
        // chuyen-chi-nhanh; web theo tiêu đề: tin "hàng đang tới" mở sẵn lọc phiếu chờ nhận.
        case 'chuyen_chi_nhanh': return { nhom: 'kho', route: 'chuyen-chi-nhanh', web: webTinChuyenChiNhanh(title) }
    }
    // X-06 (10/11/2026): tin "Pilot cần người" (lib/pilotBaoChuShop) — type 'warning' như tin duyệt chi nhánh nên nhận theo TIÊU ĐỀ
    // (cùng bảng chuông web dùng). Nhóm riêng 'pilot' = kênh có chuông trên app; app chưa có màn Pilot ⇒ `web` = trang Pilot trên
    // kengi.vn (app ≥ 1.0.47 mở trình duyệt). route để null: app cũ gặp route lạ thì bấm không mở gì, null thì còn mở màn Thông báo.
    if (type === 'warning') {
        // 02/01/2027: bộ canh webhook KiotViet (lib/tinCanhKiotViet) — tin hoá đơn ngừng về vào kênh có chuông 'don_hang', tin khác 'he_thong'.
        // App chưa có màn KiotViet ⇒ route null (bấm mở màn Thông báo).
        const kv = nhomTinCanhKiotViet(title)
        if (kv) return { nhom: kv, route: null }
        const web = duongPilotCuaTieuDe(title)
        if (web) return { nhom: NHOM_PILOT, route: null, web }
    }
    if (/hoá đơn XML|hóa đơn XML/i.test(title)) return { nhom: 'hoa_don', route: null }
    return { nhom: 'he_thong', route: null }
}

router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const schema = req.user?.storeSchema || 'default'
        const cacheKey = `${schema}:notifications:${JSON.stringify(req.query)}`
        /* Đệm giữ bản ĐỦ của cả cửa hàng, bỏ tin sau khi đọc đệm. Chỉ hỏi quyền khi trong chuông CÓ tin cần quyền, mỗi bộ quyền một lần:
         * web và app hỏi chuông 15 giây một lượt. */
        const traVe = async (kq: any) => {
            const duoc = new Map<readonly string[], boolean>()
            const data: any[] = []
            for (const tin of kq.data) {
                const can = quyenXemTin(tin.type, tin.title)
                if (can && !duoc.has(can)) duoc.set(can, await coQuyen(req, ...can))
                if (!can || duoc.get(can)) data.push(tin)
            }
            res.json({ ...kq, data, count: data.length })
        }
        const cached = await cacheGet(cacheKey)
        if (cached) return await traVe(cached)
        const prisma = req.storePrisma!
        // Low stock products
        const lowStock = await prisma.product.findMany({
            where: { stock: { lte: 5 }, productType: { not: 'service' } },
            select: { id: true, name: true, stock: true, sku: true },
            orderBy: { stock: 'asc' },
            take: 20,
        })

        const lowStockNotifs = lowStock.map((p: any) => ({
            id: `low-${p.id}`,
            type: 'low_stock',
            // ghim = TÌNH TRẠNG tính lại mỗi lần gọi, không phải sự kiện (createdAt = lúc gọi)
            ghim: true, nhom: 'kho', route: 'inventory',
            title: p.stock <= 0 ? 'Hết hàng' : 'Sắp hết hàng',
            message: `${p.name} còn ${p.stock} sản phẩm (SKU: ${p.sku})`,
            productId: p.id,
            severity: p.stock <= 0 ? 'critical' : 'warning',
            createdAt: new Date().toISOString(),
        }))

        // Đến hạn / quá hạn thanh toán NCC: phiếu nhập còn công nợ, dueDate <= hôm nay+3 ngày.
        // Tính trực tiếp ở đây (không cần cron) — admin mở thông báo là thấy.
        let duePaymentNotifs: any[] = []
        try {
            const now = new Date()
            /* ĐẦU NGÀY THEO GIỜ VIỆT NAM, không theo giờ máy chủ.
             * Cloud Run chạy UTC nên `now.getFullYear()` cho mốc 00:00 UTC = 07:00 giờ VN ⇒
             * từ 0h đến 7h sáng, phiếu đến hạn HÔM NAY bị xếp nhầm thành QUÁ HẠN, và cửa sổ
             * 3 ngày lệch theo. Cùng lỗi đã sửa ở thống kê giao dịch (21/08). */
            const VN_MS = 7 * 3600_000
            const vnNow = new Date(now.getTime() + VN_MS)
            const startToday = new Date(Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), vnNow.getUTCDate()) - VN_MS)
            const lead = new Date(startToday.getTime() + 3 * 86400_000 + 86399_999) // hết ngày (hôm nay + 3)
            const duePayments = await prisma.importReceipt.findMany({
                where: {
                    dueDate: { not: null, lte: lead },
                    paymentStatus: { not: 'paid' },
                    status: { notIn: ['cancelled', 'draft', 'returned'] },
                },
                select: { id: true, code: true, supplierName: true, totalCost: true, paidAmount: true, dueDate: true, paymentTerm: true },
                orderBy: { dueDate: 'asc' },
                take: 30,
            })
            duePaymentNotifs = duePayments.map((r: any) => {
                const remaining = Math.max(0, (r.totalCost || 0) - (r.paidAmount || 0))
                const overdue = r.dueDate && new Date(r.dueDate) < startToday
                const dueStr = r.dueDate ? new Date(r.dueDate).toLocaleDateString('vi-VN') : ''
                return {
                    id: `due-${r.id}`,
                    type: 'payment_due',
                    ghim: true, nhom: 'cong_no', route: 'payment-due',
                    title: overdue ? 'Quá hạn thanh toán NCC' : 'Sắp đến hạn thanh toán NCC',
                    message: `Phiếu ${r.code}${r.supplierName ? ' — ' + r.supplierName : ''}: còn nợ ${remaining.toLocaleString('vi-VN')}₫, hạn ${dueStr}${r.paymentTerm ? ' (' + r.paymentTerm + ')' : ''}`,
                    receiptId: r.id,
                    severity: overdue ? 'critical' : 'warning',
                    createdAt: new Date().toISOString(),
                }
            })
        } catch { /* cột dueDate có thể chưa migrate ở store cũ — bỏ qua, không chặn thông báo khác */ }

        // Thông báo BỀN từ bảng Notification (xuất hoá đơn, sự kiện hệ thống…)
        // — web lẫn app Android đọc chung danh sách này.
        let dbNotifs: any[] = []
        try {
            const rows = await (prisma as any).notification.findMany({
                orderBy: { createdAt: 'desc' }, take: 50,
            })
            dbNotifs = rows.map((n: any) => ({
                id: n.id,
                type: n.type || 'info',
                title: n.title,
                message: n.message,
                severity: n.type === 'error' ? 'critical'
                    : (['loi_nhuan_thap', 'return_request'].includes(n.type) ? 'warning' : 'info'),
                read: n.read,
                createdAt: n.createdAt.toISOString(),
                ghim: false,
                ...phanNhomThongBao(n.type || 'info', n.title || ''),
            }))
        } catch { /* bảng chưa có ở schema cũ — bỏ qua */ }

        // Bền (mới nhất) lên trước, rồi đến hạn thanh toán, rồi low-stock
        const notifications = [...dbNotifs, ...duePaymentNotifs, ...lowStockNotifs]

        const _response = { success: true, data: notifications, count: notifications.length }
        // 15s — FE poll 15s, cache dài hơn là toast/chuông trễ oan
        await cacheSet(cacheKey, _response, 15)
        await traVe(_response)
    } catch (err) {
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// Các endpoint app Android đã gọi sẵn (trước đây backend thiếu → 404 câm).
// Chỉ tác động bản ghi bảng Notification; id dạng tính toán (low-*/due-*) thì
// trả ok để client tự xử lý local.
// POST /notifications/device-token — app Android đăng ký token FCM (upsert).
// Gửi {token: ''} kèm oldToken để gỡ khi logout (tuỳ chọn).
//
// MỘT TOKEN = MỘT CỬA HÀNG: cùng một máy đăng nhập lần lượt nhiều store sẽ để
// token rơi rớt ở schema của TẤT CẢ các store từng vào → máy đang ở store B vẫn
// ăn push của store A ("thông báo cửa hàng khác đẩy về"). Mỗi lần đăng ký,
// quét gỡ token này khỏi mọi store khác — app cũ không cần cập nhật, mở app
// lên là tự dọn.
router.post('/device-token', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        await ensureDeviceTokenTable(prisma)
        const token = String(req.body?.token || '').trim()
        const oldToken = String(req.body?.oldToken || '').trim()
        // Logout: chỉ gỡ oldToken khỏi store hiện tại, không đăng ký gì thêm
        if (!token && oldToken) {
            await prisma.$executeRawUnsafe(`DELETE FROM "DeviceToken" WHERE token = $1`, oldToken).catch(() => { })
            res.json({ success: true }); return
        }
        if (!token || token.length < 20) { res.status(400).json({ success: false, error: 'token?' }); return }
        await prisma.$executeRawUnsafe(
            `INSERT INTO "DeviceToken"(token, platform, "userId", "updatedAt")
             VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
             ON CONFLICT (token) DO UPDATE SET "userId" = $3, "updatedAt" = CURRENT_TIMESTAMP`,
            token, String(req.body?.platform || 'android'), req.user?.userId || null)
        if (oldToken && oldToken !== token) {
            await prisma.$executeRawUnsafe(`DELETE FROM "DeviceToken" WHERE token = $1`, oldToken).catch(() => { })
        }

        // Trả response NGAY rồi mới quét các store khác — vòng quét đi qua từng
        // schema, không bắt app chờ (push là phụ, đăng nhập là chính).
        res.json({ success: true })

        // schema của CHÍNH client vừa ghi token (getStorePrisma gắn __schema). Chỉ đọc storeSchema (bí danh cũ) là hụt với JWT
        // chỉ mang branchSchema (vd JWT lúc đăng ký cửa hàng) ⇒ vòng quét gỡ luôn token vừa ghi ở cửa hàng hiện tại.
        const currentSchema = String(prisma.__schema || req.user?.branchSchema || req.user?.storeSchema || '') || undefined
        setImmediate(() => {
            goTokenKhoiCuaHangKhac(token, currentSchema).catch(() => { /* quét dọn là best-effort */ })
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message })
    }
})

router.put('/read-all', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        await prisma.notification.updateMany({ data: { read: true } }).catch(() => { })
        res.json({ success: true })
    } catch { res.status(500).json({ success: false }) }
})

router.put('/:id/toggle-read', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const row = await prisma.notification.findUnique({ where: { id } }).catch(() => null)
        if (row) await prisma.notification.update({ where: { id }, data: { read: !row.read } }).catch(() => { })
        res.json({ success: true })
    } catch { res.status(500).json({ success: false }) }
})

router.delete('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        await prisma.notification.delete({ where: { id: String(req.params.id) } }).catch(() => { })
        res.json({ success: true })
    } catch { res.status(500).json({ success: false }) }
})

export default router
