import { Router, Response, NextFunction } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { registryPrisma, getStorePrisma } from '../lib/prisma'
import { decrementSellableStock, adjustSellableStock } from '../lib/warehouseHelper'
import { createJournalEntriesForTransaction } from '../lib/autoJournal'
import { thuNoKhach, loiThuNoChoHttp } from '../lib/thuNoKhach'
import { Tool, ToolCtx, ToolError, NoiDungCoAnh, canhBaoCat } from '../lib/mcpTypes'
import { gonTongAnh } from '../lib/banHangAi'
import { FANPAGE_TOOLS } from './mcpFanpageTools'
import { MKT_TOOLS } from './mcpMktTools'
import { FINANCE_TOOLS } from './mcpFinanceTools'
import { MARKETING_TOOLS } from './mcpMarketingTools'
import { REPORT_TOOLS } from './mcpReportTools'
import { ACCOUNTING_TOOLS } from './mcpAccountingTools'
import { OPS_TOOLS } from './mcpOpsTools'
import { TAX_TOOLS } from './mcpTaxTools'
import { SHOPEE_TOOLS } from './mcpShopeeTools'
import { LAZADA_TOOLS } from './mcpLazadaTools'
import { REPAIR_TOOLS } from './mcpRepairTools'
import { HR_TOOLS } from './mcpHrTools'
import { tienIchCuaHang } from '../lib/tienIchCuaHang'
import { toolAiBiChan } from '../lib/quyenToolAi'

// Re-export để mcpAgent.ts (và code cũ) vẫn `import { ToolError, ToolCtx } from './mcp'`
export { ToolError }
export type { Tool, ToolCtx }

/**
 * MCP SERVER — Model Context Protocol (Streamable HTTP, stateless) cho AI agent.
 *
 * Endpoint: POST https://api.kengi.vn/api/mcp
 * Cho phép AI agent (Claude, Cursor, agent tự viết...) thao tác hệ bán lẻ theo
 * TỪNG STORE: tra hàng, tồn kho, doanh thu, đơn hàng, khách nợ, tạo/sửa hàng hoá.
 *
 * Auth (headers gửi kèm mọi request):
 *   - X-API-Key: <secret>  +  x-store-code: <MÃ STORE>   ← API key tạo ở
 *     Dashboard → Cài đặt → API Keys (authMiddleware sẵn có xử lý).
 *     Scope 'read' chỉ gọi được tool đọc; 'write' mới được tạo/sửa.
 *   - HOẶC x-admin-key + x-store-code (vận hành nội bộ, full quyền).
 *
 * Giao thức: JSON-RPC 2.0 — initialize / notifications/initialized / ping /
 * tools/list / tools/call. Stateless (không session) — hợp lệ theo spec
 * Streamable HTTP; trả application/json, không dùng SSE.
 * Tự triển khai thay vì @modelcontextprotocol/sdk: bundle esbuild CJS
 * (--packages=external) dễ vỡ với dep ESM-only, và server chỉ cần tools.
 */

const router = Router()

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const SERVER_INFO = { name: 'kengi-open-retail', version: '1.0.0' }
const INSTRUCTIONS =
    'MCP của hệ bán lẻ Kengi Open-Retail. Mọi tool chạy trong phạm vi MỘT store (xác định bởi API key). ' +
    'Tiền tệ VND. Dùng get_store_overview để nắm tình hình trước, search_products/search_customers để tra cứu, ' +
    'sales_report/revenue_by_day cho doanh thu, inventory_value cho giá trị tồn kho. ' +
    'LÊN ĐƠN BÁN HÀNG bằng create_sale (tra hàng bằng search_products lấy đúng SKU trước; bán chịu thì tạo/khớp khách bằng create_customer/search_customers). ' +
    'THU NỢ khách bằng record_debt_payment (tra dư nợ bằng search_customers trước). ' +
    'Tool ghi (create_sale, record_debt_payment, create_product, update_product_price, create_customer, update_online_order_status) cần API key scope write. ' +
    'FANPAGE FACEBOOK: nhóm tool fanpage_* vận hành fanpage của store — gọi fanpage_list_pages TRƯỚC để biết page nào đang kết nối và token còn hạn không. ' +
    'Chăm bình luận: fanpage_list_comments (chỉ trả bình luận CHƯA được trả lời) → fanpage_reply_comment / fanpage_hide_comment. ' +
    'Đăng bài: fanpage_create_post (bỏ scheduled_at = đăng ngay; có thì phải cách hiện tại ≥ 10 phút), quản lý bài đã hẹn bằng fanpage_manage_scheduled_post. ' +
    'Trả lời tự động 24/7: fanpage_create_rule rồi fanpage_set_auto_reply để bật. Tool fanpage_* ghi cũng cần scope write. ' +
    'Bài đã đăng: fanpage_post_comments (đọc hết bình luận 1 bài), fanpage_edit_post (sửa chữ), fanpage_delete_post (xoá — phải confirm=true), fanpage_like_comment / fanpage_delete_comment. ' +
    'MESSENGER: fanpage_list_conversations (only_unread=true để tìm khách chờ) → fanpage_read_conversation → fanpage_send_message (ngoài 24h cần tag). ' +
    'QUẢNG CÁO: fanpage_ads_accounts → fanpage_ads_campaigns (hiệu quả 30 ngày) → fanpage_ads_insights; fanpage_boost_post tạo boost ở trạng thái TẠM DỪNG, chỉ tiêu tiền khi gọi fanpage_ads_set_campaign_status ACTIVE theo yêu cầu rõ của chủ shop. ' +
    'LÊN CONTENT: marketing_get_brand + marketing_content_material để lấy chất liệu, marketing_suggest_slots chọn giờ, marketing_save_draft đưa vào hàng đợi duyệt (không đăng thẳng). ' +
    'MARKETING STUDIO (kengi.vn/marketing — đăng Facebook/Instagram/Threads/TikTok/YouTube, tối đa 10 THƯƠNG HIỆU/cửa hàng, tách hẳn nhau): ' +
    'gọi mkt_danh_sach_thuong_hieu trước; cửa hàng có >1 thương hiệu thì MỌI tool mkt_* phải truyền thuongHieu — chủ shop chưa nói thương hiệu nào thì HỎI, đừng tự chọn. ' +
    'TRƯỚC KHI VIẾT bất kỳ bài nào: đọc mkt_ho_so_thuong_hieu. Thông tin (sản phẩm, giá, tính năng…) chỉ lấy đúng từ hồ sơ; ô trống = không biết — KHÔNG bịa sản phẩm, giá, khuyến mãi, địa chỉ, số điện thoại, con số. Trường quyTacViet là QUY TẮC VIẾT của chủ shop (ghi chú cho AI, giọng văn, bài mẫu, CTA, từ cấm) — BẮT BUỘC làm theo từng dòng, kể cả icon/emoji và cách xưng hô. ' +
    'mkt_soan_noi_dung chỉ tạo bài CHỜ DUYỆT (có thể kèm phiên bản riêng từng kênh). Bình thường NGƯỜI duyệt ở kengi.vn/marketing rồi mới mkt_len_lich_dang; RIÊNG thương hiệu có hoSo.aiAutoApprove=true thì được gọi mkt_duyet_noi_dung (duyệt + lên lịch luôn) — công tắc tắt thì để bài chờ người, không tìm đường khác. Giờ không kèm múi giờ = GIỜ VN. ' +
    'KHUNG GIỜ ĐĂNG: truyền khungGio (vd "08:00, 12:00, 20:00") khi mkt_soan_noi_dung — bài nhớ khung đó; khi duyệt / lên lịch BỎ TRỐNG henLuc thì máy chủ tự xếp vào giờ trống gần nhất trong khung (của bài → của thương hiệu hoSo.postSlots), đừng tự dò hàng đợi để tính giờ. Muốn đăng ngay: henLuc="ngay". ' +
    'Threads ≤500 ký tự theo cách Threads đếm (mỗi emoji 3–8 ký tự) — máy chủ TỪ CHỐI LƯU bài vượt và báo số ký tự: viết lại ngắn hơn rồi gọi lại (chưa lưu nên không trùng). Chủ đề Threads đặt ở tuyChon.topicTag, không viết vào nội dung. ' +
    'PHÂN TÍCH TỔNG THỂ / SWOT: gọi swot_data(from,to) — MỘT lần gọi gom đủ doanh thu, biên lãi, đà kỳ, khách quay lại, ghi nợ, hàng sắp hết/đã hết, vốn tồn, hàng chết, cơ cấu thanh toán; nhận định dựa trên số đó. ' +
    'TÀI CHÍNH: profit_report cho câu hỏi lãi/lỗ (doanh thu − giá vốn − chi phí; giá vốn là ƯỚC TÍNH theo giá vốn hiện tại, hãy nói rõ điều đó khi báo cáo), '+
    'expense_report cho chi phí theo nhóm, supplier_debt cho công nợ phải trả nhà cung cấp, list_import_receipts cho lịch sử nhập hàng, '+
    'stock_by_warehouse cho tồn theo từng kho/xe. Ngày truyền dạng 2026-07-01 và được hiểu theo GIỜ VN. ' +
    'VIỆC CẦN XỬ LÝ: hỏi "hôm nay cần làm gì / có gì gấp" thì gọi viec_can_lam TRƯỚC — nó gom sẵn hàng hết, nợ tới hạn, đơn sàn chờ, hoá đơn lỗi, sao kê chưa đối soát. ' +
    'SỔ SÁCH KẾ TOÁN: accounting_income_statement (lãi/lỗ ĐÃ VÀO SỔ — khác profit_report vốn là ước tính), accounting_balance_sheet, accounting_cash_flow, ' +
    'accounting_trial_balance (cân đối phát sinh), accounting_ledger(account) để soi một tài khoản, accounting_journal để tìm bút toán, accounting_cash_book cho sổ quỹ/sổ ngân hàng, ' +
    'accounting_account_balance khi chỉ cần số dư nhanh. Mọi con số kế toán đều đi kèm TK Nợ/Có — nói rõ cặp tài khoản khi báo cáo. ' +
    'NHẬP HÀNG: check_duplicate_invoice TRƯỚC KHI lập phiếu (trùng số hoá đơn = khai trùng thuế GTGT, hệ thống sẽ chặn); create_draft_import_receipt chỉ tạo phiếu NHÁP, ' +
    'người thật phải bấm Hoàn tất trên web mới vào kho. list_payment_due cho hạn trả NCC, list_customer_debts cho khách nợ. ' +
    'Tool ghi an toàn: create_supplier, create_expense (tự ghi bút toán), create_draft_import_receipt. KHÔNG có tool nào tự trả tiền NCC hay tự nhập kho — đó là việc của người. ' +
    'QUẢN GIAN SHOPEE (shopee_*): shopee_shop_info TRƯỚC (phí sàn đo từ đơn đã đối soát, kênh vận chuyển, giới hạn đăng) → shopee_sync_listings (tránh đăng trùng) → shopee_listing_candidates (hàng chưa đăng, còn tồn) → ' +
    'shopee_suggest_price (giá đề xuất / GIÁ SÀN / hoà vốn) → shopee_category_suggest → shopee_category_attributes → shopee_create_listing (chay_thu=true để xem trước). ' +
    'Chăm giá: shopee_review_listings → shopee_update_price / shopee_toggle_listing. Máy chủ TỪ CHỐI mọi giá dưới giá sàn và mọi hàng thiếu giá vốn — đừng tìm đường vòng. ' +
    'QUẢN GIÁ GIAN LAZADA (lazada_*, qua Lazada Pilot): lazada_shop_info TRƯỚC (chế độ Xem trước = chỉ lập nháp, phí Lazada đo từ đơn) → lazada_review_skus (mỗi phân loại một dòng) → ' +
    'lazada_suggest_price với gia_thu (xem có ghi được không) → lazada_update_price. Kết quả có nhap=true là MỚI LẬP NHÁP chờ chủ shop duyệt, chưa đổi gì trên Lazada. ' +
    'Cân nặng, thuộc tính, mô tả phải là thông tin THẬT của sản phẩm (từ kho, mô tả, chỉ thị chủ shop) — không biết thì bỏ qua mặt hàng đó và báo lại, KHÔNG đoán.'

// ─── Auth ────────────────────────────────────────────────────────────────────
// Lối 1: x-admin-key (+ x-store-code) — nội bộ. Lối 2: authMiddleware sẵn có
// (X-API-Key + x-store-code, hoặc Bearer JWT đăng nhập).
export async function mcpAuth(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
    const adminKey = req.headers['x-admin-key'] as string
    if (adminKey && process.env.ADMIN_KEY && adminKey === process.env.ADMIN_KEY) {
        const code = String(req.headers['x-store-code'] || '').trim()
        if (!code) {
            res.status(400).json(rpcError(null, -32000, 'Thiếu header x-store-code (mã store cần thao tác)'))
            return
        }
        const store = await registryPrisma.store.findFirst({
            where: { code: { equals: code, mode: 'insensitive' } },
        })
        if (!store) {
            res.status(404).json(rpcError(null, -32000, `Không tìm thấy store "${code}"`))
            return
        }
        req.storePrisma = getStorePrisma(store.schema)
        ;(req as any).apiKeyScopes = 'read,write'
        ;(req as any).mcpStoreCode = store.code
        next()
        return
    }
    authMiddleware(req, res, next)
}

/** Công cụ bị ẩn với người gọi /api/mcp. PHIÊN NGƯỜI DÙNG (JWT đăng nhập dashboard — không phải X-API-Key, JWT đổi từ API key
 *  hay khoá quản trị: ba đường đó đều có apiKeyScopes) theo ĐÚNG luật trợ lý chat (lib/quyenToolAi: thuế / sổ sách / lương
 *  theo quyền; nhân viên chi nhánh phụ không đọc số cả cửa hàng). Trước 06/12/2026 phiên người dùng gọi thẳng được MỌI công
 *  cụ đọc — web không gọi đường này, chỉ người tự soạn yêu cầu mới đi được. API key do chủ cấp giữ như cũ. */
export async function toolBiAnVoiPhien(req: AuthRequest): Promise<Set<string>> {
    if ((req as any).apiKeyScopes !== undefined) return new Set()
    return toolAiBiChan(req)
}

// ─── JSON-RPC helpers ────────────────────────────────────────────────────────
function rpcResult(id: any, result: any) {
    return { jsonrpc: '2.0', id, result }
}
function rpcError(id: any, code: number, message: string) {
    return { jsonrpc: '2.0', id, error: { code, message } }
}
function textContent(data: unknown) {
    if (data instanceof NoiDungCoAnh) {
        return {
            content: [
                { type: 'text', text: typeof data.duLieu === 'string' ? data.duLieu : JSON.stringify(data.duLieu, null, 1) },
                ...data.anh.flatMap(a => [{ type: 'text', text: a.nhan }, { type: 'image', data: a.b64, mimeType: a.mime }]),
            ],
        }
    }
    return { content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 1) }] }
}
function errContent(message: string) {
    return { content: [{ type: 'text', text: message }], isError: true }
}

// ─── Tools ───────────────────────────────────────────────────────────────────
// ToolCtx / Tool / ToolError nằm ở lib/mcpTypes (import ở đầu file) để file tool
// tách riêng dùng chung mà không tạo vòng import.

/** Lấy actor cho tool ghi: ưu tiên ctx.userId; thiếu thì chọn 1 user admin/owner
 * trong store (Transaction.createdBy là FK BẮT BUỘC tới User). */
export async function resolveActor(ctx: ToolCtx): Promise<{ id: string; name: string; branchId: string | null }> {
    if (ctx.userId) return { id: ctx.userId, name: ctx.userName || 'AI Agent', branchId: ctx.branchId ?? null }
    const u = await ctx.prisma.user.findFirst({
        where: { role: { in: ['admin', 'owner', 'superadmin'] } },
        orderBy: { createdAt: 'asc' },
        select: { id: true, name: true, branchId: true },
    }) || await ctx.prisma.user.findFirst({ select: { id: true, name: true, branchId: true } })
    if (!u) throw new ToolError('Store chưa có người dùng nào để ghi nhận người tạo đơn')
    return { id: u.id, name: u.name || 'AI Agent', branchId: (u as any).branchId ?? null }
}
const num = (v: any, d: number) => (Number.isFinite(Number(v)) ? Number(v) : d)

/** Tìm product theo sku (ưu tiên) hoặc id hoặc barcode. */
async function findProduct(prisma: any, skuOrId: string) {
    return prisma.product.findFirst({
        where: { OR: [{ sku: skuOrId }, { id: skuOrId }, { barcode: skuOrId }] },
    })
}

export const TOOLS: Tool[] = [
    {
        name: 'get_store_overview',
        description: 'Tổng quan store hôm nay: doanh thu, số đơn POS, số đơn online chờ xử lý, tổng số hàng hoá, số mặt hàng sắp hết. Gọi đầu tiên để nắm tình hình.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        run: async (_a, { prisma }) => {
            const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0)
            const [tx, productCount, pendingOnline, lowStock] = await Promise.all([
                prisma.transaction.aggregate({
                    // Don GHI NO ('partial') cung la ban that — bo ra la tra lai
                    // chu shop mot con so doanh thu hut ma khong bao loi gi.
                    where: { createdAt: { gte: startOfDay }, status: { in: ['completed', 'partial'] } },
                    _count: true, _sum: { total: true },
                }),
                prisma.product.count(),
                prisma.onlineOrder.count({ where: { status: { in: ['pending', 'confirmed', 'READY_TO_SHIP', 'AWAITING_SHIPMENT'] } } }),
                prisma.$queryRawUnsafe(`SELECT COUNT(*)::int AS n FROM "Product" WHERE stock <= "minStock" AND "productType" = 'goods'`),
            ])
            return {
                homNay: { soDonPOS: tx._count, doanhThu: tx._sum.total || 0 },
                donOnlineChoXuLy: pendingOnline,
                tongSoHangHoa: productCount,
                soMatHangSapHet: (lowStock as any[])[0]?.n ?? 0,
            }
        },
    },
    {
        name: 'search_products',
        description: 'Tìm hàng hoá theo tên / SKU / barcode. Trả về id, sku, tên, giá bán, giá vốn, tồn kho.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Từ khoá (tên, SKU hoặc barcode)' },
                limit: { type: 'number', description: 'Số kết quả tối đa (mặc định 10, tối đa 50)' },
            },
            required: ['query'],
        },
        run: async (a, { prisma }) => {
            const tranKQ = Math.min(num(a.limit, 10), 50)
            const products = await prisma.product.findMany({
                where: {
                    OR: [
                        { name: { contains: String(a.query), mode: 'insensitive' } },
                        { sku: { contains: String(a.query), mode: 'insensitive' } },
                        { barcode: { contains: String(a.query) } },
                    ],
                },
                take: tranKQ,
                orderBy: { updatedAt: 'desc' },
                select: { id: true, sku: true, name: true, sellingPrice: true, costPrice: true, stock: true, baseUnit: true },
            })
            return {
                ...canhBaoCat(products.length, tranKQ, 'mặt hàng'),KetQua: products.length, hangHoa: products }
        },
    },
    {
        name: 'get_product',
        description: 'Chi tiết 1 hàng hoá theo SKU, id hoặc barcode (kèm nhóm hàng, tồn kho từng kho).',
        inputSchema: {
            type: 'object',
            properties: { sku_or_id: { type: 'string', description: 'SKU, id hoặc barcode' } },
            required: ['sku_or_id'],
        },
        run: async (a, { prisma }) => {
            const p = await prisma.product.findFirst({
                where: { OR: [{ sku: String(a.sku_or_id) }, { id: String(a.sku_or_id) }, { barcode: String(a.sku_or_id) }] },
                include: { category: { select: { name: true } }, brand: { select: { name: true } } },
            })
            if (!p) return errContentThrow(`Không tìm thấy hàng hoá "${a.sku_or_id}"`)
            return p
        },
    },
    {
        name: 'create_product',
        description: 'Tạo hàng hoá mới. Không truyền sku → tự sinh mã. Không truyền categoryName → vào nhóm "Chưa phân loại". Tồn kho khởi tạo = 0 (nhập kho bằng phiếu nhập riêng để sổ sách khớp).',
        write: true,
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Tên hàng hoá' },
                sellingPrice: { type: 'number', description: 'Giá bán (VND)' },
                costPrice: { type: 'number', description: 'Giá vốn (VND, tuỳ chọn)' },
                sku: { type: 'string', description: 'Mã hàng (tuỳ chọn — bỏ trống sẽ tự sinh)' },
                barcode: { type: 'string', description: 'Mã vạch (tuỳ chọn)' },
                baseUnit: { type: 'string', description: 'Đơn vị tính, mặc định "cái"' },
                categoryName: { type: 'string', description: 'Tên nhóm hàng — chưa có sẽ tự tạo' },
            },
            required: ['name', 'sellingPrice'],
        },
        run: async (a, { prisma }) => {
            const name = String(a.name || '').trim()
            if (!name) return errContentThrow('Thiếu tên hàng hoá')
            const catName = String(a.categoryName || 'Chưa phân loại').trim()
            let category = await prisma.category.findFirst({ where: { name: { equals: catName, mode: 'insensitive' } } })
            if (!category) category = await prisma.category.create({ data: { name: catName } })

            let sku = String(a.sku || '').trim()
            if (!sku) sku = 'SP' + Date.now().toString(36).toUpperCase()
            const dupe = await prisma.product.findFirst({ where: { sku } })
            if (dupe) return errContentThrow(`SKU "${sku}" đã tồn tại (hàng: ${dupe.name})`)

            const p = await prisma.product.create({
                data: {
                    name,
                    sku,
                    barcode: a.barcode ? String(a.barcode) : null,
                    categoryId: category.id,
                    sellingPrice: num(a.sellingPrice, 0),
                    costPrice: num(a.costPrice, 0),
                    baseUnit: String(a.baseUnit || 'cái'),
                    stock: 0,
                },
            })
            return { daTao: true, id: p.id, sku: p.sku, name: p.name, sellingPrice: p.sellingPrice }
        },
    },
    {
        name: 'update_product_price',
        description: 'Cập nhật giá bán / giá vốn của một hàng hoá.',
        write: true,
        inputSchema: {
            type: 'object',
            properties: {
                sku_or_id: { type: 'string' },
                sellingPrice: { type: 'number', description: 'Giá bán mới (bỏ trống nếu không đổi)' },
                costPrice: { type: 'number', description: 'Giá vốn mới (bỏ trống nếu không đổi)' },
            },
            required: ['sku_or_id'],
        },
        run: async (a, { prisma }) => {
            const p = await findProduct(prisma, String(a.sku_or_id))
            if (!p) return errContentThrow(`Không tìm thấy hàng hoá "${a.sku_or_id}"`)
            const data: any = {}
            if (a.sellingPrice !== undefined) data.sellingPrice = num(a.sellingPrice, p.sellingPrice)
            if (a.costPrice !== undefined) data.costPrice = num(a.costPrice, p.costPrice)
            if (Object.keys(data).length === 0) return errContentThrow('Không có gì để cập nhật (truyền sellingPrice hoặc costPrice)')
            const updated = await prisma.product.update({ where: { id: p.id }, data })
            return { daCapNhat: true, sku: updated.sku, sellingPrice: updated.sellingPrice, costPrice: updated.costPrice }
        },
    },
    {
        name: 'low_stock_products',
        description: 'Danh sách hàng sắp hết (tồn <= tồn tối thiểu), xếp theo tồn tăng dần.',
        inputSchema: {
            type: 'object',
            properties: { limit: { type: 'number', description: 'Mặc định 20, tối đa 100' } },
        },
        run: async (a, { prisma }) => {
            const rows = await prisma.$queryRawUnsafe(
                `SELECT id, sku, name, stock, "minStock", "sellingPrice" FROM "Product"
                 WHERE stock <= "minStock" AND "productType" = 'goods'
                 ORDER BY stock ASC LIMIT ${Math.min(num(a?.limit, 20), 100)}`
            )
            return { soMatHang: (rows as any[]).length, hangSapHet: rows }
        },
    },
    {
        name: 'sales_report',
        description: 'Báo cáo bán hàng theo khoảng ngày (mặc định 7 ngày gần nhất): tổng đơn, doanh thu, giảm giá, top 5 hàng bán chạy.',
        inputSchema: {
            type: 'object',
            properties: {
                from: { type: 'string', description: 'ISO date bắt đầu, vd 2026-07-01' },
                to: { type: 'string', description: 'ISO date kết thúc (mặc định hôm nay)' },
            },
        },
        run: async (a, { prisma }) => {
            /* Mốc theo GIỜ VN, không theo giờ máy.
             * `new Date('2026-03-01T00:00:00')` không có hậu tố múi giờ nên JS
             * hiểu là giờ máy — trên Cloud Run là UTC, tức 07:00 giờ VN. Kỳ bị
             * hụt 7 tiếng đầu ngày và thừa 7 tiếng của ngày kế. */
            const to = a?.to ? new Date(String(a.to) + 'T23:59:59+07:00') : new Date()
            const from = a?.from ? new Date(String(a.from) + 'T00:00:00+07:00') : new Date(to.getTime() - 7 * 86400_000)
            if (isNaN(from.getTime()) || isNaN(to.getTime())) return errContentThrow('Ngày không hợp lệ (dùng YYYY-MM-DD)')
            /* Cắt kỳ theo NGÀY BÁN, không theo ngày ghi dòng.
             *
             * `createdAt` là lúc bản ghi được tạo; với cửa hàng nhập lịch sử từ
             * phần mềm khác thì nó là NGÀY CHẠY NHẬP, còn `transactionDate` mới
             * là ngày bán thật (kiotvietSync và orderSync đều ghi như vậy). Cắt
             * theo createdAt thì hỏi tháng 3 trả 0đ cho tháng có vài trăm triệu,
             * còn hỏi đúng ngày chạy nhập lại gộp cả tỷ vào một ngày — trong khi
             * revenue_by_day, dataHealth và /transactions đều dùng COALESCE nên
             * CÙNG MỘT CÂU HỎI ra hai con số khác hẳn.
             *
             * Prisma không có COALESCE trong where nên diễn đạt bằng OR: ưu tiên
             * transactionDate, dòng nào chưa có thì mới xét createdAt. */
            const whereTx = {
                status: { in: ['completed', 'partial'] },
                OR: [
                    { transactionDate: { gte: from, lte: to } },
                    { transactionDate: null, createdAt: { gte: from, lte: to } },
                ],
            }
            const [agg, top] = await Promise.all([
                prisma.transaction.aggregate({ where: whereTx, _count: true, _sum: { total: true, discount: true } }),
                prisma.transactionItem.groupBy({
                    by: ['productName'],
                    where: { transaction: whereTx },
                    _sum: { quantity: true, lineTotal: true },
                    orderBy: { _sum: { quantity: 'desc' } },
                    take: 5,
                }),
            ])
            return {
                tuNgay: from.toISOString().slice(0, 10),
                denNgay: to.toISOString().slice(0, 10),
                soDon: agg._count,
                doanhThu: agg._sum.total || 0,
                tongGiamGia: agg._sum.discount || 0,
                topBanChay: top.map((t: any) => ({ ten: t.productName, soLuong: t._sum.quantity, tien: t._sum.lineTotal })),
            }
        },
    },
    {
        name: 'revenue_by_day',
        description: 'Doanh thu theo TỪNG NGÀY trong khoảng (đúng logic sổ HKD: ưu tiên transactionDate, thiếu thì createdAt) — kèm số phiếu, tách kênh online/direct. Dùng để soi ngày nào thiếu sổ.',
        inputSchema: {
            type: 'object',
            properties: {
                from: { type: 'string', description: 'YYYY-MM-DD' },
                to: { type: 'string', description: 'YYYY-MM-DD' },
            },
            required: ['from', 'to'],
        },
        run: async (a, { prisma }) => {
            const rows = await prisma.$queryRawUnsafe(
                `SELECT to_char((COALESCE("transactionDate","createdAt") + interval '7 hours')::date,'YYYY-MM-DD') AS ngay,
                        COUNT(*)::int AS "soPhieu",
                        SUM(total)::float8 AS "doanhThu",
                        COUNT(*) FILTER (WHERE channel='online')::int AS "phieuOnline",
                        COUNT(*) FILTER (WHERE channel<>'online')::int AS "phieuTrucTiep"
                 FROM "Transaction"
                 WHERE status IN ('completed','partial')
                   AND (COALESCE("transactionDate","createdAt") + interval '7 hours') >= $1::date
                   AND (COALESCE("transactionDate","createdAt") + interval '7 hours') < ($2::date + interval '1 day')
                 GROUP BY 1 ORDER BY 1`,
                String(a.from), String(a.to)
            )
            return { tuNgay: a.from, denNgay: a.to, soNgayCoDoanhThu: (rows as any[]).length, theoNgay: rows }
        },
    },
    {
        name: 'sales_by_salesperson',
        description: 'Doanh số theo NHÂN VIÊN BÁN HÀNG trong khoảng (gom theo người được ghi công trên phiếu, KHÔNG phải người bấm máy). Trả kèm dòng "chưa ghi tên nhân viên" và tỷ lệ của nó — nếu tỷ lệ đó cao thì bảng xếp hạng chưa đáng tin, phải nói rõ điều đó trước khi nhận xét.',
        inputSchema: {
            type: 'object',
            properties: {
                from: { type: 'string', description: 'YYYY-MM-DD' },
                to: { type: 'string', description: 'YYYY-MM-DD' },
            },
            required: ['from', 'to'],
        },
        run: async (a, { prisma }) => {
            /* Gom theo `salespersonId`, KHÔNG theo `createdBy`: `createdBy` là
             * người bấm máy. Đo 15/08/2026 — HUTI bán 20+ đơn/ngày, 14 tỷ doanh
             * thu mà chỉ có ĐÚNG 2 tài khoản, cả cửa hàng chung một login. */
            const rows: any[] = await prisma.$queryRawUnsafe(
                `SELECT "salespersonId" AS "nhanVienId",
                        MAX("salespersonName") AS "tenNhanVien",
                        COUNT(*)::int AS "soPhieu",
                        SUM(total)::float8 AS "doanhThu",
                        SUM(total - COALESCE(tax,0))::float8 AS "doanhThuTruocThue"
                 FROM "Transaction"
                 WHERE status IN ('completed','partial')
                   AND (COALESCE("transactionDate","createdAt") + interval '7 hours') >= $1::date
                   AND (COALESCE("transactionDate","createdAt") + interval '7 hours') < ($2::date + interval '1 day')
                 GROUP BY 1 ORDER BY 4 DESC NULLS LAST`,
                String(a.from), String(a.to)
            )
            const tong = rows.reduce((s, r) => s + (Number(r.doanhThu) || 0), 0)
            const chua = rows.find(r => !r.nhanVienId)
            return {
                tuNgay: a.from, denNgay: a.to,
                tongDoanhThu: tong,
                soNhanVienCoDoanhSo: rows.filter(r => r.nhanVienId).length,
                /* Phiếu chưa ghi tên phải NÓI RA, không được lặng lẽ bỏ: bỏ đi
                 * thì tổng các dòng không bằng doanh thu thật, người đọc cộng
                 * lại thấy thiếu mà không hiểu vì sao. Toàn bộ phiếu cũ trước
                 * ngày 15/08/2026 đều nằm ở dòng này. */
                chuaGhiTen: chua ? {
                    doanhThu: Number(chua.doanhThu) || 0,
                    soPhieu: Number(chua.soPhieu) || 0,
                    tyLePhanTram: tong > 0 ? Math.round(((Number(chua.doanhThu) || 0) / tong) * 1000) / 10 : 0,
                } : null,
                danhSach: rows.map(r => ({
                    ...r,
                    tenNhanVien: r.tenNhanVien || (r.nhanVienId ? '(nhân viên đã xoá)' : 'Chưa ghi tên nhân viên'),
                })),
            }
        },
    },
    {
        name: 'online_orders_by_day',
        description: 'Đếm đơn ONLINE theo từng ngày (ngày đặt trên sàn): tổng đơn, đơn đã chuyển thành phiếu bán, đơn chưa chuyển. Dùng soi khâu nào thiếu: đơn không nhập về, hay nhập rồi mà chưa chuyển phiếu.',
        inputSchema: {
            type: 'object',
            properties: {
                from: { type: 'string', description: 'YYYY-MM-DD' },
                to: { type: 'string', description: 'YYYY-MM-DD' },
            },
            required: ['from', 'to'],
        },
        run: async (a, { prisma }) => {
            for (const k of ['from', 'to']) {
                const d = new Date(`${a?.[k]}T00:00:00Z`)
                if (isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== a[k]) throw new ToolError(`${k} phải là ngày dạng YYYY-MM-DD, ví dụ 2026-12-01`)
            }
            const rows = await prisma.$queryRawUnsafe(
                `SELECT to_char((o."createdAt" + interval '7 hours')::date,'YYYY-MM-DD') AS ngay,
                        COUNT(*)::int AS "tongDon",
                        COUNT(t.id)::int AS "daChuyenPhieu",
                        (COUNT(*) - COUNT(t.id))::int AS "chuaChuyen",
                        /* TÁCH ĐƠN HUỶ RA KHỎI "CHƯA CHUYỂN".
                         * Bản trước đếm COUNT(*) trừ COUNT(t.id) trên MỌI đơn,
                         * nên đơn huỷ — thứ đương nhiên không lên phiếu — cũng
                         * bị gộp vào. Đo KENGISTORE 30 ngày: 428/3580 (12%)
                         * "chưa chuyển", con số đó không kết luận được gì.
                         * Chỉ đơn ở trạng thái ĐÁNG LẼ PHẢI LÊN PHIẾU (khớp
                         * convertibleStatuses của orderSync.ts) mà thiếu phiếu
                         * mới là khoảng trống doanh thu thật. */
                        COUNT(*) FILTER (
                          WHERE t.id IS NULL
                            AND o.status IN ('confirmed','processing','shipping','completed','delivered',
                                             'READY_TO_SHIP','PROCESSED','SHIPPED','COMPLETED',
                                             'AWAITING_SHIPMENT','AWAITING_COLLECTION','PARTIALLY_SHIPPING',
                                             'IN_TRANSIT','DELIVERED')
                        )::int AS "thieuPhieuThatSu",
                        COALESCE(SUM(o.total) FILTER (
                          WHERE t.id IS NULL
                            AND o.status IN ('confirmed','processing','shipping','completed','delivered',
                                             'READY_TO_SHIP','PROCESSED','SHIPPED','COMPLETED',
                                             'AWAITING_SHIPMENT','AWAITING_COLLECTION','PARTIALLY_SHIPPING',
                                             'IN_TRANSIT','DELIVERED')
                        ), 0)::float8 AS "tienThieuPhieu",
                        SUM(o.total)::float8 AS "tongTien"
                 FROM "OnlineOrder" o
                 LEFT JOIN "Transaction" t ON t."receiptNumber" = 'ONLINE-' || o."orderNumber"
                 WHERE (o."createdAt" + interval '7 hours') >= $1::date
                   AND (o."createdAt" + interval '7 hours') < ($2::date + interval '1 day')
                 GROUP BY 1 ORDER BY 1`,
                String(a.from), String(a.to)
            )
            const r: any[] = rows as any[]
            const tong = (k: string) => r.reduce((x, y) => x + (Number(y[k]) || 0), 0)
            return {
                tuNgay: a.from, denNgay: a.to,
                tongDon: tong('tongDon'),
                /* `chuaChuyen` GỒM CẢ đơn huỷ — đừng dùng con số này để kết
                 * luận mất doanh thu. Dùng `thieuPhieuThatSu`. */
                chuaChuyen: tong('chuaChuyen'),
                thieuPhieuThatSu: tong('thieuPhieuThatSu'),
                tienThieuPhieu: tong('tienThieuPhieu'),
                theoNgay: rows,
            }
        },
    },
    {
        name: 'list_recent_orders',
        description: 'Đơn POS gần nhất (phiếu bán hàng): số phiếu, khách, tổng tiền, trạng thái, kênh.',
        inputSchema: {
            type: 'object',
            properties: {
                limit: { type: 'number', description: 'Mặc định 10, tối đa 50' },
                channel: { type: 'string', description: 'Lọc kênh: direct | van | delivery | online' },
            },
        },
        run: async (a, { prisma }) => {
            const tranKQ = Math.min(num(a?.limit, 10), 50)
            const orders = await prisma.transaction.findMany({
                where: a?.channel ? { channel: String(a.channel) } : undefined,
                orderBy: { createdAt: 'desc' },
                take: tranKQ,
                select: {
                    receiptNumber: true, customerName: true, total: true,
                    status: true, channel: true, createdAt: true,
                },
            })
            return {
                ...canhBaoCat(orders.length, tranKQ, 'đơn'),Don: orders.length, donHang: orders }
        },
    },
    {
        name: 'list_online_orders',
        description: 'Đơn online (Shopee/TikTok/web) gần nhất — mã đơn, sàn, khách, tổng tiền, trạng thái.',
        inputSchema: {
            type: 'object',
            properties: {
                status: { type: 'string', description: 'Lọc trạng thái (vd pending, shipping, completed)' },
                limit: { type: 'number', description: 'Mặc định 10, tối đa 50' },
            },
        },
        run: async (a, { prisma }) => {
            const tranKQ = Math.min(num(a?.limit, 10), 50)
            const orders = await prisma.onlineOrder.findMany({
                where: a?.status ? { status: String(a.status) } : undefined,
                orderBy: { createdAt: 'desc' },
                take: tranKQ,
                select: {
                    orderNumber: true, platform: true, customerName: true,
                    total: true, status: true, createdAt: true,
                },
            })
            return {
                ...canhBaoCat(orders.length, tranKQ, 'đơn sàn'),Don: orders.length, donOnline: orders }
        },
    },
    {
        name: 'search_customers',
        description: 'Tìm khách hàng theo tên / SĐT / mã KH — kèm công nợ hiện tại.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string' },
                limit: { type: 'number', description: 'Mặc định 10, tối đa 50' },
            },
            required: ['query'],
        },
        run: async (a, { prisma }) => {
            const tranKQ = Math.min(num(a.limit, 10), 50)
            const customers = await prisma.customer.findMany({
                where: {
                    OR: [
                        { name: { contains: String(a.query), mode: 'insensitive' } },
                        { phone: { contains: String(a.query) } },
                        { code: { contains: String(a.query), mode: 'insensitive' } },
                    ],
                },
                take: tranKQ,
                select: { code: true, name: true, phone: true, debt: true, totalOrders: true },
            })
            return {
                ...canhBaoCat(customers.length, tranKQ, 'khách'),KetQua: customers.length, khachHang: customers }
        },
    },
    {
        name: 'create_sale',
        description: 'LÊN ĐƠN HÀNG / bán hàng tại quầy — tạo phiếu bán, TRỪ KHO, ghi công nợ + bút toán tự động. items là danh sách {sku_or_id, quantity, unit_price?} (bỏ unit_price sẽ lấy giá bán hiện tại). MẶC ĐỊNH: đơn có KHÁCH (customer_query = SĐT/mã/tên đã có) → GHI NỢ TOÀN BỘ (bán chịu); khách LẺ (bỏ trống customer_query) → coi như thu đủ. Muốn thu tiền ngay thì truyền amount_received. CẦN scope write. Trả về số phiếu + tổng tiền + nợ.',
        write: true,
        inputSchema: {
            type: 'object',
            properties: {
                items: {
                    type: 'array',
                    description: 'Danh sách hàng bán',
                    items: {
                        type: 'object',
                        properties: {
                            sku_or_id: { type: 'string', description: 'SKU / id / barcode hàng hoá' },
                            quantity: { type: 'number', description: 'Số lượng bán' },
                            unit_price: { type: 'number', description: 'Đơn giá (bỏ trống = giá bán hiện tại)' },
                        },
                        required: ['sku_or_id', 'quantity'],
                    },
                },
                customer_query: { type: 'string', description: 'SĐT / mã / tên khách đã có trong hệ thống (tuỳ chọn)' },
                amount_received: { type: 'number', description: 'Số tiền khách trả. BỎ TRỐNG: có khách → 0 (ghi nợ toàn bộ), khách lẻ → thu đủ. Truyền số để ép mức thu.' },
                payment_type: { type: 'string', description: 'cash | card | transfer | ewallet (mặc định cash)' },
                discount: { type: 'number', description: 'Giảm giá tổng đơn (VND, tuỳ chọn)' },
                note: { type: 'string', description: 'Ghi chú đơn (tuỳ chọn)' },
            },
            required: ['items'],
        },
        run: async (a, ctx) => {
            const { prisma } = ctx
            const rawItems = Array.isArray(a.items) ? a.items : []
            if (rawItems.length === 0) return errContentThrow('Đơn phải có ít nhất 1 mặt hàng')

            // Gộp trùng + resolve product
            const lines: any[] = []
            for (const it of rawItems) {
                const qty = Math.floor(num(it.quantity, 0))
                if (qty <= 0) return errContentThrow(`Số lượng không hợp lệ cho "${it.sku_or_id}"`)
                const p = await findProduct(prisma, String(it.sku_or_id))
                if (!p) return errContentThrow(`Không tìm thấy hàng hoá "${it.sku_or_id}"`)
                const unitPrice = it.unit_price !== undefined ? num(it.unit_price, p.sellingPrice) : p.sellingPrice
                lines.push({ product: p, qty, unitPrice, lineTotal: Math.round(unitPrice * qty) })
            }

            const subtotal = lines.reduce((s, l) => s + l.lineTotal, 0)
            const discount = Math.max(0, Math.round(num(a.discount, 0)))
            const total = Math.max(0, subtotal - discount)

            // Khách hàng (tuỳ chọn) — phải resolve TRƯỚC để quyết mặc định thu tiền
            let customer: any = null
            if (a.customer_query) {
                const q = String(a.customer_query)
                customer = await prisma.customer.findFirst({
                    where: { OR: [{ phone: { contains: q, mode: 'insensitive' } }, { code: { equals: q, mode: 'insensitive' } }, { name: { contains: q, mode: 'insensitive' } }] },
                })
                if (!customer) return errContentThrow(`Không tìm thấy khách "${q}" — tạo trước bằng create_customer hoặc bỏ trống để bán khách lẻ`)
            }

            // MẶC ĐỊNH (yêu cầu chủ shop): đơn AI lên có KHÁCH → GHI NỢ TOÀN BỘ
            // (amount_received = 0). Khách LẺ (không có khách) → thu đủ. Vẫn cho ép
            // số tiền thu qua amount_received khi cần.
            const amountReceived = a.amount_received !== undefined
                ? Math.max(0, Math.round(num(a.amount_received, 0)))
                : (customer ? 0 : total)
            const status = amountReceived < total ? 'partial' : 'completed'
            const debtAmount = status === 'partial' ? total - amountReceived : 0

            if (debtAmount > 0 && !customer) return errContentThrow('Bán chịu (thu thiếu) phải có khách hàng — truyền customer_query')

            const actor = await resolveActor(ctx)
            const settings = await prisma.storeSettings
                .findFirst({ select: { allowNegativeStock: true, autoCreateJournalEntries: true } }).catch(() => null)
            const allowNeg = settings?.allowNegativeStock ?? false

            const count = await prisma.transaction.count()
            const receiptNumber = `HD${Date.now()}${String(count + 1).padStart(4, '0')}`

            const result = await prisma.$transaction(async (tx: any) => {
                const created = await tx.transaction.create({
                    data: {
                        receiptNumber,
                        subtotal, discount, discountType: 'fixed', tax: 0, total,
                        amountReceived, change: Math.max(0, amountReceived - total),
                        status, channel: 'direct',
                        createdBy: actor.id, createdByName: actor.name,
                        branchId: actor.branchId,
                        notes: a.note ? String(a.note) : null,
                        customerId: customer?.id, customerName: customer?.name || null, customerPhone: customer?.phone || null,
                        items: {
                            create: lines.map(l => ({
                                productId: l.product.id, productName: l.product.name,
                                sku: l.product.sku || '', quantity: l.qty, unitPrice: l.unitPrice,
                                discount: 0, discountType: 'fixed', lineTotal: l.lineTotal, baseQuantity: l.qty,
                            })),
                        },
                        payments: { create: [{ type: String(a.payment_type || 'cash'), amount: amountReceived, reference: null }] },
                    },
                    include: { items: { include: { product: { select: { costPrice: true } } } } },
                })

                // Trừ kho race-safe qua helper chuẩn (giữ Product.stock ↔ WarehouseStock)
                for (const l of lines) {
                    const ok = await decrementSellableStock(tx, l.product.id, actor.branchId, l.qty, allowNeg)
                    if (!ok) throw new ToolError(`"${l.product.name}" không đủ tồn (còn ${l.product.stock}, cần ${l.qty})`)
                    await tx.inventoryTransaction.create({
                        data: {
                            type: 'sale', productId: l.product.id, productName: l.product.name,
                            productSku: l.product.sku || '', quantity: -l.qty,
                            reason: `Bán hàng - ${receiptNumber}`, note: `Trợ lý AI tạo đơn ${receiptNumber}`,
                            referenceId: receiptNumber, referenceType: 'sale', unitPrice: l.unitPrice,
                            costPriceAfter: l.product.costPrice || 0, userId: actor.id, userName: actor.name,
                            branchId: actor.branchId || null,
                        },
                    })
                }

                // Khách: cộng thống kê + công nợ + DebtEntry
                if (customer) {
                    const upd: any = { totalPurchases: { increment: total }, totalOrders: { increment: 1 }, lastPurchaseDate: new Date() }
                    if (debtAmount > 0) upd.debt = { increment: debtAmount }
                    const uc = await tx.customer.update({ where: { id: customer.id }, data: upd })
                    if (debtAmount > 0) {
                        await tx.debtEntry.create({
                            data: {
                                customerId: customer.id, customerName: uc.name, phone: uc.phone || null,
                                type: 'debt', amount: debtAmount, description: `Nợ từ HĐ ${receiptNumber}`,
                                balance: Math.max(0, uc.debt),
                            },
                        })
                    }
                }

                // Bút toán tự động (nếu store bật)
                if (settings?.autoCreateJournalEntries !== false) {
                    await createJournalEntriesForTransaction(tx, created, { branchId: actor.branchId, userId: actor.id, skipDupCheck: false })
                }
                return created
            }, { timeout: 30000 })

            return {
                daLenDon: true,
                soPhieu: result.receiptNumber,
                soMatHang: lines.length,
                tongTien: total,
                daThu: amountReceived,
                conNo: debtAmount,
                trangThai: status === 'partial' ? 'Bán chịu (còn nợ)' : 'Hoàn tất',
                khach: customer?.name || 'Khách lẻ',
            }
        },
    },
    {
        name: 'create_customer',
        description: 'Tạo khách hàng mới (tên + SĐT bắt buộc). Tự sinh mã KH. Dùng trước khi lên đơn bán chịu cho khách chưa có.',
        write: true,
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Tên khách hàng' },
                phone: { type: 'string', description: 'Số điện thoại' },
                address: { type: 'string', description: 'Địa chỉ (tuỳ chọn)' },
                email: { type: 'string', description: 'Email (tuỳ chọn)' },
            },
            required: ['name', 'phone'],
        },
        run: async (a, { prisma }) => {
            const name = String(a.name || '').trim()
            const phone = String(a.phone || '').trim()
            if (!name || !phone) return errContentThrow('Cần cả tên và số điện thoại')
            const existing = await prisma.customer.findFirst({ where: { phone } })
            if (existing) return errContentThrow(`SĐT ${phone} đã có khách "${existing.name}" (mã ${existing.code})`)
            const code = 'KH' + Date.now().toString(36).toUpperCase()
            const c = await prisma.customer.create({
                data: { code, name, phone, address: a.address ? String(a.address) : null, email: a.email ? String(a.email) : null },
            })
            return { daTao: true, ma: c.code, ten: c.name, sdt: c.phone }
        },
    },
    {
        name: 'record_debt_payment',
        description: 'THU NỢ KHÁCH — lập phiếu thu «Thu nợ» trong Sổ quỹ: giảm dư nợ, ghi sổ công nợ và bút toán Nợ 111/112 / Có 131 (tiền hiện ở Sổ quỹ và Dòng tiền). Khách lấy nợ từ KiotViet thì bị từ chối — thu bên KiotViet. Bỏ trống amount = thu HẾT nợ hiện tại; trả thừa sẽ tự cắt bằng đúng số còn nợ. customer_query phải khớp DUY NHẤT 1 khách (dùng mã KH hoặc SĐT cho chắc — search_customers để tra trước). CẦN scope write.',
        write: true,
        inputSchema: {
            type: 'object',
            properties: {
                customer_query: { type: 'string', description: 'Mã KH / SĐT / tên khách (phải khớp duy nhất 1 khách)' },
                amount: { type: 'number', description: 'Số tiền khách trả (VND). Bỏ trống = trả hết nợ hiện tại.' },
                payment_type: { type: 'string', description: 'cash | transfer | card | ewallet (mặc định cash). transfer/bank → ghi Nợ 112, còn lại Nợ 111.' },
                note: { type: 'string', description: 'Ghi chú (tuỳ chọn) — nối sau "Trả nợ"' },
            },
            required: ['customer_query'],
        },
        run: async (a, ctx) => {
            const { prisma } = ctx
            const q = String(a.customer_query || '').trim()
            if (!q) return errContentThrow('Thiếu customer_query (mã KH / SĐT / tên khách)')

            // Thu tiền là việc động vào SỔ — không đoán khách như create_sale:
            // mơ hồ thì bắt AI chọn lại bằng mã KH thay vì trừ nhầm nợ người khác.
            const matches = await prisma.customer.findMany({
                where: {
                    OR: [
                        { code: { equals: q, mode: 'insensitive' } },
                        { phone: { contains: q, mode: 'insensitive' } },
                        { name: { contains: q, mode: 'insensitive' } },
                    ],
                },
                take: 6,
                select: { id: true, code: true, name: true, phone: true, debt: true },
            })
            if (matches.length === 0) return errContentThrow(`Không tìm thấy khách "${q}"`)
            const exact = matches.filter((c: any) => String(c.code || '').toLowerCase() === q.toLowerCase())
            const customer = exact.length === 1 ? exact[0] : matches.length === 1 ? matches[0] : null
            if (!customer) {
                return errContentThrow(
                    `"${q}" khớp ${matches.length} khách — gọi lại với MÃ KH cụ thể: ` +
                    matches.map((c: any) => `${c.code} (${c.name}${c.phone ? ', ' + c.phone : ''}, nợ ${Math.max(0, c.debt || 0)})`).join('; ')
                )
            }

            const currentBalance = Math.max(0, customer.debt ?? 0)
            if (currentBalance <= 0) return errContentThrow(`Khách ${customer.name} (${customer.code}) không còn công nợ`)

            const asked = a.amount !== undefined ? Math.round(num(a.amount, 0)) : currentBalance
            if (asked <= 0) return errContentThrow('Số tiền trả phải lớn hơn 0')
            // Trả thừa → chỉ thu đúng số còn nợ và BÁO LẠI phần thừa (traThua) để AI nói với người dùng — không tạo dư âm.
            const paid = Math.min(asked, currentBalance)

            const paymentType = String(a.payment_type || 'cash')
            /* THU NỢ = PHIẾU THU «Thu nợ» TRONG SỔ QUỸ (04/12/2026, lib/thuNoKhach) — cùng một hàm với trang Khách hàng, Công Nợ,
             * máy bán hàng và app Android. Bản cũ chỉ trừ nợ + ghi sổ nợ + bút toán COLLECT-DEBT: Sổ quỹ / Dòng tiền không thấy.
             * Trừ nợ có điều kiện trong giao dịch: nhân viên vừa thu ở máy khác thì lệnh này dừng, không trừ hai lần. */
            let kq: Awaited<ReturnType<typeof thuNoKhach>>
            try {
                kq = await thuNoKhach(prisma, {
                    customerId: customer.id,
                    soTien: paid,
                    hinhThuc: paymentType,
                    ghiChu: a.note ? String(a.note) : null,
                    branchId: ctx.branchId ?? null,
                    userId: ctx.userId ?? null,
                })
            } catch (e) {
                const loi = loiThuNoChoHttp(e)
                if (loi) return errContentThrow(loi.error)
                throw e
            }
            const entry = kq.dongSo

            return {
                daThuNo: true,
                khach: `${customer.name} (${customer.code})`,
                daThu: paid,
                traThua: asked > paid ? asked - paid : 0,
                noTruoc: currentBalance,
                noConLai: kq.noConLai,
                hinhThuc: paymentType,
                maButToan: entry.id,
                maPhieuThu: kq.phieuThu.id,
            }
        },
    },
    {
        name: 'update_online_order_status',
        description: 'Cập nhật trạng thái một đơn online NHẬP TAY (website, Facebook, Zalo…) theo mã đơn. Ví dụ: confirmed, processing, shipping, completed, cancelled. Đơn Shopee / TikTok / Lazada không đổi được ở đây.',
        write: true,
        inputSchema: {
            type: 'object',
            properties: {
                order_number: { type: 'string', description: 'Mã đơn online (orderNumber)' },
                status: { type: 'string', description: 'Trạng thái mới' },
            },
            required: ['order_number', 'status'],
        },
        run: async (a, { prisma, userId }) => {
            const order = await prisma.onlineOrder.findFirst({ where: { orderNumber: String(a.order_number) } })
            if (!order) return errContentThrow(`Không tìm thấy đơn online "${a.order_number}"`)
            // Shopee MII: trạng thái đi theo tệp của S-Retail (services/miiShopee.ts) — đổi ở đây là lệch sổ với tệp
            if (String((order as any).platform || '') === 'mii') return errContentThrow('Đơn Shopee MII lấy trạng thái từ tệp của S-Retail — không đổi qua công cụ này')
            /* Đơn kéo từ sàn (29/12/2026): công cụ này chỉ sửa sổ Kengi. "Huỷ" ở đây là đảo doanh thu + trả hàng về kho trong khi trên sàn đơn
             * vẫn sống và vẫn phải giao; "xác nhận" thì sàn không hề biết, để quá hạn giao. Việc thật phải gọi sàn. */
            if (['shopee', 'tiktok', 'lazada'].includes(String((order as any).platform || '').toLowerCase()) && (order as any).externalOrderId) {
                return errContentThrow(`Đơn ${order.orderNumber} là đơn của sàn: trạng thái do sàn quyết, đổi ở đây sàn không biết. `
                    + 'Xác nhận / huỷ trên kengi.vn (Đơn Hàng Online), hoặc dùng cửa MCP bán hàng /api/mcp/ban-hang (confirm_orders, cancel_order).')
            }
            const updated = await prisma.onlineOrder.update({
                where: { id: order.id }, data: { status: String(a.status) },
                include: { items: true, channel: true },
            })

            /* ĐỔI SANG HUỶ/TRẢ THÌ PHẢI ĐẢO HIỆU ỨNG, không chỉ đổi chữ.
             *
             * Bản trước chỉ ghi `status` rồi trả về. Đơn đã được orderSync chuyển
             * thành phiếu bán sẽ hiện "đã huỷ" trên màn hình trong khi doanh thu
             * vẫn nằm trong sổ và báo cáo thuế, hàng vẫn bị trừ kho
             * (`stockDeducted` vẫn true nên lần đảo sau cũng không hoàn), bút
             * toán 511/632 không được đảo. Hai đường ghi trạng thái còn lại —
             * PUT /api/online-orders/:id/status và returnSync — đều đã gọi
             * reverseOnlineOrderEffects; riêng đường MCP bị bỏ sót, nên AI agent
             * có scope write huỷ đơn là để lại doanh thu ma.
             *
             * Đảo là idempotent nên webhook sàn gọi lại sau đó vẫn vô hại. */
            let daDao = false
            const { isReversalStatus, reverseOnlineOrderEffects } = await import('../services/onlineOrderReversal')
            if (isReversalStatus(updated.status)) {
                try {
                    await reverseOnlineOrderEffects(prisma, updated as any, { userId })
                    daDao = true
                } catch (e: any) {
                    /* Đảo hỏng mà vẫn báo thành công là tệ nhất: người dùng tin
                     * đơn đã huỷ sạch trong khi sổ vẫn còn doanh thu. Nói thẳng. */
                    return errContentThrow(
                        `Đã đổi trạng thái "${updated.orderNumber}" sang ${updated.status} NHƯNG KHÔNG đảo được `
                        + `phiếu bán/kho/bút toán: ${String(e?.message || e).slice(0, 200)}. `
                        + 'Doanh thu của đơn này vẫn đang nằm trong sổ — cần xử lý tay.')
                }
            }
            return {
                daCapNhat: true, maDon: updated.orderNumber, trangThaiMoi: updated.status,
                san: updated.platform,
                daDaoHieuUng: daDao,
            }
        },
    },
    {
        name: 'top_customers',
        description: 'Khách hàng mua nhiều nhất (theo tổng tiền tích luỹ) — kèm số đơn và công nợ hiện tại.',
        inputSchema: {
            type: 'object',
            properties: { limit: { type: 'number', description: 'Mặc định 10, tối đa 50' } },
        },
        run: async (a, { prisma }) => {
            /* TÍNH SỐNG từ giao dịch (loại voided/returned) — cùng luật với segments-live, /customers/:id và widget Khách VIP.
             * Trường tổng hợp Customer.totalPurchases do đồng bộ đắp dần, cửa hàng nhập KiotViet có khách 0 dù mua tỷ đồng
             * (18/08/2026) → AI xếp "top" sai. */
            const lim = Math.min(num(a?.limit, 10), 50)
            const gom = await prisma.transaction.groupBy({
                by: ['customerId'],
                where: { customerId: { not: null }, status: { notIn: ['voided', 'returned'] } },
                _sum: { total: true }, _count: { _all: true },
                orderBy: { _sum: { total: 'desc' } },
                take: lim,
            })
            const ids = gom.map((g: any) => g.customerId as string)
            const khs = ids.length ? await prisma.customer.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, name: true, phone: true, debt: true } }) : []
            const theoId = new Map(khs.map((k: any) => [k.id, k]))
            return { khachHang: gom.map((g: any) => { const k: any = theoId.get(g.customerId) || {}; return { code: k.code, name: k.name, phone: k.phone, totalPurchases: Math.round(Number(g._sum?.total) || 0), totalOrders: g._count?._all ?? 0, debt: k.debt ?? 0 } }),
                ghiChu: 'Tổng mua tính sống từ giao dịch (loại đơn huỷ/trả), không phải trường tổng hợp trên hồ sơ khách.' }
        },
    },
    {
        name: 'inventory_value',
        description: 'Tổng giá trị tồn kho toàn store: theo giá vốn (vốn đọng) và theo giá bán (doanh thu tiềm năng), số mặt hàng còn tồn.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        run: async (_a, { prisma }) => {
            const rows = await prisma.$queryRawUnsafe(
                `SELECT COUNT(*) FILTER (WHERE stock > 0)::int AS "soMatHangConTon",
                        COALESCE(SUM(stock * "costPrice"),0)::float8 AS "giaTriTheoVon",
                        COALESCE(SUM(stock * "sellingPrice"),0)::float8 AS "giaTriTheoGiaBan",
                        COALESCE(SUM(stock),0)::float8 AS "tongSoLuongTon"
                 FROM "Product" WHERE "productType" = 'goods'`
            )
            return (rows as any[])[0] || {}
        },
    },
    {
        name: 'list_categories',
        description: 'Danh sách nhóm hàng kèm số lượng mặt hàng mỗi nhóm.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        run: async (_a, { prisma }) => {
            const cats = await prisma.category.findMany({
                select: { name: true, _count: { select: { products: true } } },
                orderBy: { name: 'asc' },
            })
            return { soNhom: cats.length, nhomHang: cats.map((c: any) => ({ ten: c.name, soMatHang: c._count.products })) }
        },
    },
    // Fanpage Manager (Facebook) — cùng dữ liệu với kengi.vn/fanpage-manager.
    // Tách file riêng vì bộ tool này dài và gắn với Graph API, không phải bán lẻ.
    ...FANPAGE_TOOLS,
    ...MKT_TOOLS,
    // Tài chính & mua hàng — lãi lỗ, chi phí, công nợ NCC, nhập hàng, tồn theo kho
    ...FINANCE_TOOLS,
    // AI marketing — lên kế hoạch nội dung, soạn bài vào hàng đợi CHỜ DUYỆT.
    // Không tool nào ở đây đẩy ra ngoài: chủ shop duyệt thì bài mới lên Facebook.
    ...MARKETING_TOOLS,
    // Báo cáo tổng thể — swot_data gom sẵn nguyên liệu phân tích SWOT một lần gọi
    ...REPORT_TOOLS,
    // Sổ sách kế toán (03/09/2026) — agent đọc được sổ cái/cân đối/BCTC
    ...ACCOUNTING_TOOLS,
    // Thuế (22/10/2026) — tờ khai GTGT, lịch nghĩa vụ, HĐĐT bán ra, tồn kho thuế, quyết toán TNCN
    ...TAX_TOOLS,
    // Vận hành: việc cần làm, NCC, hạn trả, công nợ, đơn, sao kê, kho, chi phí
    ...OPS_TOOLS,
    // AI tự quản gian Shopee (31/10/2026) — đăng sản phẩm, tính giá theo phí sàn thật, soát/đổi giá
    ...SHOPEE_TOOLS,
    // Trợ lý AI quản giá gian Lazada qua Lazada Pilot (08/12/2026) — soát / tính / đổi giá từng SKU
    ...LAZADA_TOOLS,
    // Sửa chữa (16/12/2026, CHỈ ĐỌC) — phiếu theo 5 khâu, máy ở NCC, trễ hẹn — cho nhân viên AI «Sửa chữa AI»
    ...REPAIR_TOOLS,
    // Nhân sự (16/12/2026, CHỈ ĐỌC) — chấm công, lịch ca, xe, kỳ lương, giám sát sales — cho «Nhân sự AI»
    ...HR_TOOLS,
]

function errContentThrow(message: string): never { throw new ToolError(message) }

// ─── HTTP handlers ───────────────────────────────────────────────────────────
router.get('/', (_req, res) => {
    // Không hỗ trợ SSE stream — stateless JSON là đủ cho tools.
    res.status(405).json(rpcError(null, -32000, 'Method Not Allowed — POST JSON-RPC tới endpoint này'))
})
router.delete('/', (_req, res) => {
    res.status(405).json(rpcError(null, -32000, 'Stateless server — không có session để xoá'))
})

/** Câu mẫu có sẵn (MCP prompts): người dùng chọn một câu, AI làm theo cả quy trình */
export interface LoiMauMcp {
    name: string
    title: string
    description: string
    arguments?: { name: string; description: string; required?: boolean }[]
    noiDung: (a: Record<string, string>) => string
}

/** Một CỬA MCP: danh sách công cụ + lời dặn riêng, chung một bộ xử lý JSON-RPC (28/12/2026 — thêm cửa bán hàng ở routes/mcpBanHang.ts) */
export interface CuaMcp {
    serverInfo: { name: string; version: string }
    instructions: string
    tools: Tool[]
    prompts?: LoiMauMcp[]
    /** Scope hiệu lực TRONG cửa này; mặc định đúng scope của khoá */
    doiScope?: (scopes: string) => string
    /** Phần ngữ cảnh riêng của cửa (danh tính để gọi lại đường web…) */
    ctxThem?: (req: AuthRequest) => Promise<Partial<ToolCtx>>
    /** Trả annotations (readOnlyHint…) để ứng dụng AI biết công cụ nào chỉ đọc */
    chuThich?: boolean
    /** Sửa phần chữ của kết quả trước khi trả (cửa bán hàng: đổi mọi giờ sang giờ VN) */
    doiKetQua?: (kq: unknown) => unknown
    /** Câu báo cho AI khi công cụ hỏng ngoài dự kiến; mặc định kèm nguyên câu lỗi */
    cauLoiHeThong?: (ten: string, e: any) => string
}

export const taoXuLyMcp = (cua: CuaMcp) => async (req: AuthRequest, res: Response): Promise<void> => {
    const { tools: TOOLS } = cua
    const prisma = req.storePrisma
    if (!prisma) {
        res.status(401).json(rpcError(null, -32000, 'Chưa xác thực store (X-API-Key + x-store-code)'))
        return
    }
    const scopeKhoa = String((req as any).apiKeyScopes || 'read')
    const scopes = cua.doiScope ? cua.doiScope(scopeKhoa) : scopeKhoa
    const biAn = await toolBiAnVoiPhien(req)
    const storeCode = String((req as any).mcpStoreCode || req.user?.storeCode || '')
    const ctx: ToolCtx = {
        prisma, scopes, storeCode,
        userId: req.user?.userId,
        userName: (req.user as any)?.name,
        branchId: req.user?.branchId ?? null,
        nguon: `MCP${(req.user as any)?.name ? ` (${String((req.user as any).name).slice(0, 60)})` : ''}`,
        ...(cua.ctxThem ? await cua.ctxThem(req) : {}),
    }

    const isBatch = Array.isArray(req.body)
    const messages: any[] = isBatch ? req.body : [req.body]
    const responses: any[] = []

    for (const msg of messages) {
        if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') {
            responses.push(rpcError(msg?.id ?? null, -32600, 'Invalid Request'))
            continue
        }
        const hasId = msg.id !== undefined && msg.id !== null
        // Notification (không id) → không trả response
        if (!hasId) continue

        try {
            switch (msg.method) {
                case 'initialize': {
                    const clientPv = msg.params?.protocolVersion
                    const pv = PROTOCOL_VERSIONS.includes(clientPv) ? clientPv : '2025-03-26'
                    responses.push(rpcResult(msg.id, {
                        protocolVersion: pv,
                        capabilities: { tools: { listChanged: false }, ...(cua.prompts ? { prompts: { listChanged: false } } : {}) },
                        serverInfo: cua.serverInfo,
                        instructions: cua.instructions,
                    }))
                    break
                }
                case 'ping':
                    responses.push(rpcResult(msg.id, {}))
                    break
                case 'tools/list': {
                    /* Tool thuộc tiện ích quản trị bật theo cửa hàng (shopee_* ⇒ shopee_pilot) chỉ hiện khi đã bật —
                     * gọi vẫn bị run chặn; ẩn ở đây để AI khỏi thử. Đọc registry hỏng ⇒ ẩn luôn. */
                    const batTienIch = await tienIchCuaHang(storeCode).catch(() => [] as string[])
                    responses.push(rpcResult(msg.id, {
                        tools: TOOLS.filter(t => (!t.tienIch || batTienIch.includes(t.tienIch)) && !biAn.has(t.name))
                            .map(t => ({
                                name: t.name, description: t.description, inputSchema: t.inputSchema,
                                ...(cua.chuThich ? { annotations: { readOnlyHint: !t.write, destructiveHint: t.nguyHiem === true } } : {}),
                            })),
                    }))
                    break
                }
                case 'prompts/list': {
                    if (!cua.prompts) { responses.push(rpcError(msg.id, -32601, `Method not found: ${msg.method}`)); break }
                    responses.push(rpcResult(msg.id, {
                        prompts: cua.prompts.map(({ noiDung: _bo, ...p }) => p),
                    }))
                    break
                }
                case 'prompts/get': {
                    const p = cua.prompts?.find(x => x.name === msg.params?.name)
                    if (!p) { responses.push(rpcError(msg.id, -32602, `Không có câu mẫu: ${msg.params?.name}`)); break }
                    const ts = (msg.params?.arguments ?? {}) as Record<string, string>
                    const thieu = (p.arguments || []).filter(a => a.required && !String(ts[a.name] ?? '').trim()).map(a => a.name)
                    if (thieu.length) { responses.push(rpcError(msg.id, -32602, `Thiếu tham số: ${thieu.join(', ')}`)); break }
                    responses.push(rpcResult(msg.id, {
                        description: p.description, messages: [{ role: 'user', content: { type: 'text', text: p.noiDung(ts) } }],
                    }))
                    break
                }
                case 'tools/call': {
                    const name = msg.params?.name
                    const tool = TOOLS.find(t => t.name === name)
                    if (!tool) {
                        responses.push(rpcError(msg.id, -32602, `Tool không tồn tại: ${name}`))
                        break
                    }
                    if (biAn.has(name)) {
                        responses.push(rpcResult(msg.id, errContent(
                            `Tài khoản này không được dùng công cụ "${name}" — thiếu quyền xem phần số liệu đó, hoặc là nhân viên chi nhánh phụ (số cả cửa hàng).`)))
                        break
                    }
                    if (tool.write && !/write|admin/.test(scopes)) {
                        responses.push(rpcResult(msg.id, errContent(
                            `Tool "${name}" cần API key scope write — key hiện tại chỉ có "${scopes}".`)))
                        break
                    }
                    try {
                        const doi = cua.doiKetQua ?? (x => x)
                        let out = await tool.run(msg.params?.arguments ?? {}, ctx)
                        if (out instanceof NoiDungCoAnh) out = new NoiDungCoAnh(doi(out.duLieu), await gonTongAnh(out.anh))
                        else out = doi(out)
                        responses.push(rpcResult(msg.id, textContent(out)))
                    } catch (e: any) {
                        if (e instanceof ToolError) {
                            responses.push(rpcResult(msg.id, errContent(e.message)))
                        } else {
                            console.error(`[MCP] tool ${name} lỗi:`, e?.message || e)
                            responses.push(rpcResult(msg.id, errContent(cua.cauLoiHeThong ? cua.cauLoiHeThong(name, e) : `Lỗi hệ thống khi chạy ${name}: ${e?.message || e}`)))
                        }
                    }
                    break
                }
                default:
                    responses.push(rpcError(msg.id, -32601, `Method not found: ${msg.method}`))
            }
        } catch (e: any) {
            responses.push(rpcError(msg.id, -32603, `Internal error: ${e?.message || e}`))
        }
    }

    if (responses.length === 0) {
        res.status(202).end() // toàn notifications
        return
    }
    res.json(isBatch ? responses : responses[0])
}

router.post('/', mcpAuth, taoXuLyMcp({ serverInfo: SERVER_INFO, instructions: INSTRUCTIONS, tools: TOOLS }))

export default router
