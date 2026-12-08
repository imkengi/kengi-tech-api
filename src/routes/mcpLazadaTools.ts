// ═══════════════════════════════════════════════════════════════════════════════
//  MCP TOOLS — TRỢ LÝ AI QUẢN GIÁ GIAN LAZADA QUA LAZADA PILOT (08/12/2026)
//
//  Chủ shop: "làm hết đi" (Lazada Pilot chưa đủ tính năng — thiếu tool AI như Shopee). Vòng làm việc của agent:
//    lazada_shop_info → lazada_review_skus → lazada_suggest_price (thử một giá) → lazada_update_price
//  Đơn về, đẩy tồn, phí thật từng đơn đã có đường riêng (autoSync / dayTonLenSan / lib/phiLazada).
//
//  RÀO AN TOÀN (agent chạy khi không ai xem) — nghiệp vụ ở lib/lazadaPilot mục «Trợ lý AI», ở đây chỉ khai tool:
//   - Mọi giá đi qua CỬA Lazada Pilot (doiGiaLazadaQuaPilot): Xem trước / Trung tâm Pilot đang dừng máy ⇒ chỉ lập NHÁP cho chủ shop
//     duyệt; Tự động ⇒ rào như chu kỳ (nháp chờ, người huỷ 14 ngày, giá người sửa tay 7 ngày, nghỉ 24 giờ / SKU) + trần ghi / ngày
//     CHUNG + kế hoạch (giá sống, giá sàn theo lãi riêng, biên độ, khuyến mãi) + sổ ghi người 'ai:<nguồn>'.
//   - Dưới giá sàn (biên tối thiểu sau phí Lazada ĐO từ đơn), thiếu giá vốn, CHƯA BIẾT PHÍ ⇒ không giá nào ghi được. Phí chưa đủ tin
//     ⇒ máy chỉ TĂNG giá, hạ thành nháp chờ người.
//   - SKU đang có giá khuyến mãi Lazada ⇒ không đổi giá gốc (khách trả giá khuyến mãi).
//   - Tool ghi nằm trong TOOL_NHAY_CAM (services/aiAgentRunner) — tác vụ tự động phải khai đích danh.
//   - Cả bộ thuộc tiện ích lazada_pilot (lib/tienIchCuaHang): chưa bật ⇒ chặn TRƯỚC khi chạm dữ liệu, tools/list ẩn.
// ═══════════════════════════════════════════════════════════════════════════════

import { Tool, ToolCtx, ToolError } from '../lib/mcpTypes'
import { lyDoChanPilot, TIEN_ICH_LAZADA_PILOT } from '../lib/tienIchCuaHang'
import {
    khoSqlLazada, thongTinLazadaChoAi, soatSkuLazadaChoAi, tinhGiaSkuLazadaChoAi, doiGiaLazadaQuaPilot, type NgCanhLazada,
} from '../lib/lazadaPilot'

/** Ngữ cảnh Lazada Pilot cho tool: cùng kho kế hoạch / sổ ghi / chính sách / chế độ với trang Lazada Pilot; người = 'ai:<nguồn>' để
 *  sổ và danh sách kế hoạch tách AI khỏi chủ shop. Bộ kiểm truyền ctx.lazadaGia (kho bộ nhớ, Lazada giả, Trung tâm Pilot giả). */
function ngCanhAi(ctx: ToolCtx): NgCanhLazada {
    const gia = ctx.lazadaGia || {}
    return {
        prisma: ctx.prisma,
        kho: gia.kho || khoSqlLazada(ctx.prisma),
        nguoi: `ai:${String(ctx.nguon || ctx.userName || 'không rõ nguồn').slice(0, 120)}`,
        ...(gia.taoLazada ? { taoLazada: gia.taoLazada } : {}),
        ...(gia.doi ? { doi: gia.doi } : {}),
        ...(gia.bayGio ? { bayGio: gia.bayGio } : {}),
    }
}

/** Chỉ SKU: item_id + (sku_id | seller_sku) khi mã nhiều phân loại, hoặc CHỈ seller_sku. */
const CHI_SKU = {
    item_id: { type: 'string', description: 'Mã sản phẩm Lazada (item_id) — từ lazada_review_skus' },
    seller_sku: { type: 'string', description: 'SellerSku của SKU. Mã nhiều phân loại thì BẮT BUỘC (hoặc sku_id). Chỉ có seller_sku thì tìm cả gian.' },
    sku_id: { type: 'string', description: 'SkuId Lazada (thay cho seller_sku)' },
} as const

const CUA_PILOT = 'Đi qua Lazada Pilot: Pilot đang XEM TRƯỚC (hoặc Trung tâm Pilot đang dừng máy) thì chỉ lập NHÁP cho chủ shop duyệt ở ' +
    'Lazada Pilot (chưa ghi gì lên Lazada — đừng báo là đã làm); TỰ ĐỘNG thì ghi thật nhưng tính vào trần thao tác ghi / ngày và được ghi vào ' +
    'Nhật ký Lazada Pilot.'

const CAC_TOOL: Tool[] = [
    {
        name: 'lazada_shop_info',
        description: 'GỌI ĐẦU TIÊN khi quản giá gian Lazada: gian Lazada Pilot đang quản (uỷ quyền, hạn token), CHẾ ĐỘ (Xem trước = tool ghi chỉ lập nháp / ' +
            'Tự động = ghi thật), chính sách giá chủ shop đặt (lãi mục tiêu, biên tối thiểu = giá sàn, biên độ mỗi lần đổi, trần ghi / ngày, lãi riêng ' +
            'theo nhóm / mã), MÔ HÌNH PHÍ Lazada đo từ đơn (chưa biết phí ⇒ không đổi được giá nào), lịch chạy, số SKU / nháp chờ duyệt, ' +
            'hàng kho còn tồn chưa có trên gian.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        run: async (_a, ctx) => thongTinLazadaChoAi(ngCanhAi(ctx)),
    },
    {
        name: 'lazada_review_skus',
        description: 'SOÁT GIÁ từng SKU (mỗi phân loại một dòng) đang bán trên gian Lazada: giá gốc / giá khuyến mãi / giá khách trả vs giá vốn → lãi ' +
            'và biên mỗi đơn ở giá khách trả, cờ DƯỚI GIÁ SÀN / dưới biên mục tiêu / 14 ngày không bán / khuyến mãi / thiếu giá vốn / chưa nối ' +
            'mã kho / chủ shop vừa sửa tay, giá sàn và giá đề xuất theo chính sách (kể cả lãi riêng). Dùng để quyết tăng / giảm giá.',
        inputSchema: {
            type: 'object',
            properties: {
                chi_van_de: { type: 'boolean', description: 'true = chỉ SKU đang bán có vấn đề hoặc không đổi giá được. Mặc định true.' },
                tu_khoa: { type: 'string', description: 'Lọc theo tên / SellerSku / phân loại / item_id' },
                limit: { type: 'number', description: 'Mặc định 30, tối đa 100' },
            },
        },
        run: async (a, ctx) => soatSkuLazadaChoAi(ngCanhAi(ctx), a),
    },
    {
        name: 'lazada_suggest_price',
        description: 'TÍNH GIÁ một SKU Lazada: giá sàn (biên tối thiểu sau phí Lazada đo từ đơn, đóng gói, quảng cáo, affiliate, thuế khai), giá hoà vốn, ' +
            'giá đề xuất (lãi mục tiêu), lãi ở giá khách đang trả, khoảng biên độ được đổi mỗi lần. Truyền gia_thu để xem lãi ở giá đó và ' +
            'lazada_update_price có ghi được không (lý do từng rào). CHỈ ĐỌC — gọi trước khi đổi giá.',
        inputSchema: {
            type: 'object',
            properties: {
                ...CHI_SKU,
                gia_thu: { type: 'number', description: 'Giá muốn thử (VND) — bỏ trống nếu chỉ cần giá sàn / đề xuất' },
            },
        },
        run: async (a, ctx) => tinhGiaSkuLazadaChoAi(ngCanhAi(ctx), a),
    },
    {
        name: 'lazada_update_price',
        description: 'ĐỔI GIÁ GỐC một SKU đang bán trên gian Lazada. Giá dưới GIÁ SÀN, SKU thiếu giá vốn, gian CHƯA BIẾT PHÍ sàn, SKU đang có giá ' +
            'khuyến mãi Lazada ⇒ TỪ CHỐI. Phí chưa đủ tin thì chỉ TĂNG giá được, HẠ giá thành nháp chờ chủ shop duyệt. Rào của Pilot: mỗi lần đổi ' +
            'tối đa X% so với giá đang bán (vượt ⇒ từ chối kèm khoảng được phép — chia nhiều bước), mỗi SKU đổi tối đa 1 lần / 24 giờ (trừ SKU ' +
            'đang dưới giá sàn được nâng lên), SKU chủ shop vừa sửa tay để yên 7 ngày, SKU chủ shop vừa huỷ kế hoạch để yên 14 ngày, SKU đang có ' +
            `nháp chờ duyệt thì không lập chồng. ${CUA_PILOT}`,
        write: true,
        inputSchema: {
            type: 'object',
            properties: {
                gia_moi: { type: 'number', description: 'Giá gốc mới (VND)' },
                ...CHI_SKU,
                ly_do: { type: 'string', description: 'Lý do đổi giá (ghi vào kế hoạch cho chủ shop đọc)' },
            },
            required: ['gia_moi'],
        },
        run: async (a, ctx) => doiGiaLazadaQuaPilot(ngCanhAi(ctx), a),
    },
]

/** Trợ lý AI quản giá Lazada là phần của Lazada Pilot — tiện ích quản trị bật theo cửa hàng (lib/tienIchCuaHang). Chặn NGAY TRONG
 *  run nên mọi đường gọi đều qua cửa này: /api/mcp, tác vụ AI chạy theo lịch (aiAgentCron), chạy tay ở trang AI. Cờ tienIch để
 *  tools/list ẩn tool khi chưa bật. */
export const LAZADA_TOOLS: Tool[] = CAC_TOOL.map(t => ({
    ...t,
    tienIch: TIEN_ICH_LAZADA_PILOT,
    run: async (args: any, ctx: ToolCtx) => {
        const lyDo = await lyDoChanPilot(ctx.storeCode, TIEN_ICH_LAZADA_PILOT)
        if (lyDo) throw new ToolError(lyDo.loi)
        return t.run(args, ctx)
    },
}))

/** Tool ghi ra Lazada — tác vụ tự động phải khai đích danh (thêm vào TOOL_NHAY_CAM). */
export const LAZADA_TOOL_NHAY_CAM = ['lazada_update_price'] as const
