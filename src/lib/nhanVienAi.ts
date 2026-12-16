/**
 * NHÂN VIÊN AI — ĐỌC SỐ LIỆU CỬA HÀNG QUA BỘ CÔNG CỤ MCP, ĐƯA YÊU CẦU / ĐỀ XUẤT VẬN HÀNH (16/12/2026)
 *
 * Chủ shop: «giờ hãy thêm 1 trang có các nhân viên AI Agent đọc MCP cửa hàng để đưa ra các yêu cầu, đề xuất vận hành».
 *
 * Mỗi nhân viên AI = một vai (kế toán, thủ kho, bán hàng, chăm sóc khách, kiểm soát thuế) + một bộ công cụ MCP CHỈ ĐỌC + một
 * trọng tâm. Giao việc (bấm tay hoặc theo lịch mỗi sáng) ⇒ services/aiAgentRunner.chayAgent (Gemini của cửa hàng, DeepSeek dự
 * phòng — y như trợ lý chat) gọi công cụ đọc số thật rồi trả MỘT khối JSON; ở đây soát từng mục rồi mới ghi:
 *
 *   1. CĂN CỨ: mục nào không dẫn được ít nhất một công cụ ĐÃ GỌI THÀNH CÔNG trong chính lượt đó ⇒ loại (ghi lý do vào lượt).
 *   2. SỐ: số tiền ≥ 1.000 viết trong mục được dò trong dữ liệu công cụ trả về (sai số theo độ chính xác của chữ viết:
 *      «45 triệu» ±0,5 triệu, «1,2 tỷ» ±50 triệu). Không thấy ⇒ KHÔNG xoá mục mà gắn cờ soChuaKhop để trang hiện «chưa
 *      đối chiếu được» — AI hay tự cộng / làm tròn, xoá hết thì mất cả mục đúng.
 *   3. CHỐNG TRÙNG: khoá = nhân viên | chủ đề | đối tượng. Mục đang mở ⇒ cập nhật; chủ shop BỎ QUA ⇒ im 30 ngày trừ khi nặng hơn;
 *      vừa đánh dấu XONG ⇒ im 3 ngày (số liệu chưa kịp phản ánh) trừ khi nặng hơn.
 *
 * AN TOÀN: bộ công cụ dựng RIÊNG (ThamSoChay.tools) chỉ gồm công cụ đọc — loại mọi công cụ `write` và TOOL_NHAY_CAM — nên agent
 * không thể sửa sổ, bán, đăng bài hay nhắn khách dù chỉ thị bị hiểu sai. Người giao việc thiếu quyền xem phần nào
 * (lib/quyenToolAi.toolAiBiChan: thuế, sổ sách, số cả cửa hàng với nhân viên chi nhánh phụ, Lazada Pilot) thì công cụ đó bị
 * loại khỏi lượt; người XEM thiếu quyền thì mục dẫn căn cứ từ công cụ đó bị ẩn (cùng luật với trợ lý chat).
 *
 * Lưu ở ba bảng TẠO LƯỜI trong schema cửa hàng (không qua /admin/migrate): NhanVienAiCaiDat, NhanVienAiLuot, NhanVienAiDeXuat.
 * Logic dựng trên giao diện KhoNhanVienAi — khoSql(prisma) cho thật, khoBoNho() cho bộ kiểm (scripts/check-nhan-vien-ai.ts).
 */
import { randomUUID } from 'crypto'
import { TOOLS } from '../routes/mcp'
import { ToolError, type Tool, type ToolCtx } from './mcpTypes'
import { chayAgent, TOOL_NHAY_CAM, type KetQuaChay, type ThamSoChay } from '../services/aiAgentRunner'
import { layKeyAi } from './keyAi'
import { tienIchCuaHang } from './tienIchCuaHang'
import { moTaLoi } from './gomLoi'

// ─── Kiểu ───────────────────────────────────────────────────────────────────────

export type MaNhanVien = 'ke-toan' | 'thu-kho' | 'ban-hang' | 'cham-soc' | 'thue' | 'sua-chua' | 'nhan-su'
export type Loai = 'yeu_cau' | 'de_xuat'
export type MucDo = 'khan' | 'cao' | 'vua' | 'thap'
export type TrangThai = 'moi' | 'dang_lam' | 'xong' | 'bo_qua'

export type NhanVienAi = {
    ma: MaNhanVien
    ten: string
    vaiTro: string
    moTa: string
    /** Công cụ MCP CHỈ ĐỌC nhân viên này được dùng (bộ kiểm soát: có thật, không ghi, không nhạy cảm, có nhãn). */
    congCu: readonly string[]
    /** Trọng tâm công việc — chèn vào lời nhắc hệ thống. */
    trongTam: string
    /** Trang web được phép dẫn tới (mục menu lib/menuCuaHang.ts phía FE). */
    lienKet: readonly { href: string; nhan: string }[]
}

export type BangChung = { congCu: string; trich: string }

export type DeXuatAi = {
    id: string
    ma: string
    khoa: string
    loai: Loai
    mucDo: MucDo
    chuDe: string
    doiTuong: string
    tieuDe: string
    noiDung: string
    hanhDong: string
    lienKet: string | null
    bangChung: BangChung[]
    /** Công cụ làm căn cứ (đã gọi thành công) — dùng để ẩn mục với người thiếu quyền xem công cụ đó. */
    congCuCanCu: string[]
    /** Số trong mục KHÔNG tìm thấy trong dữ liệu công cụ trả về (cờ, không xoá mục). */
    soChuaKhop: string[]
    trangThai: TrangThai
    ghiChu: string | null
    lyDoMoLai: string | null
    nguoiXuLy: string | null
    xuLyLuc: string | null
    luotDauId: string | null
    luotCuoiId: string | null
    thayLanDau: string
    thayLanCuoi: string
    soLanThay: number
    capNhatLuc: string
}

/** Mục đã soát, chưa ghi. */
export type DeXuatMoi = Pick<DeXuatAi, 'khoa' | 'loai' | 'mucDo' | 'chuDe' | 'doiTuong' | 'tieuDe' | 'noiDung' | 'hanhDong' |
    'lienKet' | 'bangChung' | 'congCuCanCu' | 'soChuaKhop'>

export type CaiDatNhanVien = { ma: string; batLich: boolean; gio: number; phut: number; lanKe: string | null; capNhatLuc: string | null; capNhatBoi: string | null }

export type CongCuDaGoi = { ten: string; ok: boolean; loi?: string; ms: number; thamSo?: string; trich?: string; anDoQuyen?: boolean }

export type TrangThaiLuot = 'dang_chay' | 'xong' | 'loi' | 'sai_dinh_dang'

export type LuotNhanVien = {
    id: string
    ma: string
    kichHoat: 'tay' | 'lich'
    nguoiGiao: string | null
    nguoiGiaoId: string | null
    trangThai: TrangThaiLuot
    batDau: string
    ketThuc: string | null
    soBuoc: number | null
    congCu: CongCuDaGoi[]
    tomTat: string | null
    khongDocDuoc: { congCu: string; lyDo: string }[]
    loi: string | null
    traLoiGoc: string | null
    chayBang: string | null
    soMoi: number
    soCapNhat: number
    soGiuIm: number
    soLoai: number
    loaiBo: { tieuDe: string; lyDo: string }[]
    /** Người xem thiếu quyền một công cụ lượt này đã đọc ⇒ tóm tắt / trả lời gốc / tiêu đề mục loại bị ẩn (anTrichTheoQuyen). */
    anTomTatDoQuyen?: boolean
}

export type KetThucLuot = Partial<Omit<LuotNhanVien, 'id' | 'ma' | 'kichHoat' | 'nguoiGiao' | 'nguoiGiaoId' | 'batDau'>> & { trangThai: TrangThaiLuot }

/** Lỗi có mã HTTP cho route (404 không có nhân viên, 409 đang làm, 503 chưa có key…). */
export class LoiNhanVienAi extends Error {
    constructor(public status: number, message: string) { super(message) }
}

// ─── Bảng hằng ──────────────────────────────────────────────────────────────────

export const HANG_MUC: Readonly<Record<MucDo, number>> = { khan: 3, cao: 2, vua: 1, thap: 0 }
export const TEN_MUC: Readonly<Record<MucDo, string>> = { khan: 'Khẩn', cao: 'Cao', vua: 'Vừa', thap: 'Thấp' }
export const TRAN_BUOC = 10
export const TRAN_DE_XUAT_MOI_LUOT = 10
export const GIU_LUOT_MOI_NHAN_VIEN = 30
/** Lượt «đang chạy» quá lâu = máy chủ chết giữa chừng ⇒ coi là hỏng để giao lại được. */
export const LUOT_TREO_MS = 15 * 60_000
export const IM_SAU_BO_QUA_MS = 30 * 86_400_000
export const IM_SAU_XONG_MS = 3 * 86_400_000

/** Nhãn tiếng Việt cho công cụ — trang hiện «Căn cứ: Khách đang nợ» thay vì tên máy. */
export const NHAN_CONG_CU: Readonly<Record<string, string>> = {
    get_store_overview: 'Tổng quan hôm nay',
    search_products: 'Tra hàng hoá',
    get_product: 'Chi tiết hàng hoá',
    low_stock_products: 'Hàng sắp hết',
    sales_report: 'Báo cáo bán hàng',
    revenue_by_day: 'Doanh thu theo ngày',
    sales_by_salesperson: 'Doanh số theo nhân viên',
    online_orders_by_day: 'Đơn online theo ngày',
    list_online_orders: 'Đơn online gần đây',
    get_online_order: 'Chi tiết đơn sàn',
    list_transactions: 'Danh sách đơn bán',
    get_transaction: 'Chi tiết đơn bán',
    search_customers: 'Tra khách hàng',
    get_customer: 'Chi tiết khách hàng',
    top_customers: 'Khách mua nhiều',
    inventory_value: 'Giá trị tồn kho',
    list_customer_debts: 'Khách đang nợ',
    list_payment_due: 'Phiếu nhập tới hạn trả',
    supplier_debt: 'Công nợ nhà cung cấp',
    list_suppliers: 'Nhà cung cấp',
    cash_forecast: 'Lịch tiền 90 ngày',
    list_bank_transactions: 'Sao kê ngân hàng',
    list_expenses: 'Phiếu chi',
    expense_report: 'Báo cáo chi phí',
    profit_report: 'Lãi lỗ',
    data_health_check: 'Sức khoẻ dữ liệu',
    accounting_cash_book: 'Sổ quỹ / tiền gửi',
    accounting_account_balance: 'Số dư tài khoản',
    einvoice_status: 'Hoá đơn điện tử',
    reorder_plan: 'Điểm đặt hàng',
    stock_health_check: 'Sức khoẻ dữ liệu kho',
    trace_negative_stock: 'Truy nguyên tồn âm',
    stock_by_warehouse: 'Tồn theo kho',
    list_warehouses: 'Danh sách kho',
    list_import_receipts: 'Phiếu nhập hàng',
    list_promotions: 'Khuyến mãi',
    growth_opportunity: 'Cơ hội tăng trưởng',
    shopee_review_listings: 'Soát giá gian Shopee',
    shopee_listing_candidates: 'Hàng chưa đăng Shopee',
    lazada_review_skus: 'Soát giá gian Lazada',
    fanpage_list_pages: 'Fanpage đã nối',
    fanpage_list_comments: 'Bình luận fanpage',
    fanpage_list_conversations: 'Tin nhắn Messenger',
    fanpage_insights: 'Số liệu fanpage',
    fanpage_list_posts: 'Bài đã đăng',
    marketing_post_performance: 'Hiệu quả bài đăng',
    mkt_danh_sach_thuong_hieu: 'Thương hiệu (Marketing Studio)',
    mkt_tinh_trang: 'Tình trạng Marketing Studio',
    mkt_hang_doi_dang: 'Hàng đợi đăng bài',
    marketing_list_drafts: 'Bài nháp chờ duyệt',
    tax_deadlines: 'Lịch nghĩa vụ thuế',
    tax_stock: 'Tồn kho thuế',
    tax_vat_return: 'Tờ khai GTGT',
    tax_audit_check: 'Kiểm tra trước thanh tra',
    tax_reconcile_3way: 'Đối chiếu ba chiều',
    hkd_bo_thue_khoan_2026: 'Bỏ thuế khoán 2026',
    // Sửa chữa & Nhân sự (16/12/2026)
    repair_overview: 'Tổng quan sửa chữa',
    list_repairs: 'Danh sách phiếu sửa',
    list_employees: 'Danh sách nhân viên',
    attendance_summary: 'Chấm công',
    schedule_coverage: 'Lịch ca',
    vehicle_alerts: 'Cảnh báo xe',
    payroll_status: 'Tình trạng kỳ lương',
    sales_checkin_summary: 'Giám sát sales',
}

export const NHAN_VIEN_AI: readonly NhanVienAi[] = [
    {
        ma: 'ke-toan',
        ten: 'Kế toán AI',
        vaiTro: 'Thu chi · công nợ · dòng tiền',
        moTa: 'Soát khách nợ, nợ nhà cung cấp tới hạn, lịch tiền 90 ngày, sao kê chưa đối soát và chi phí bất thường.',
        congCu: ['data_health_check', 'list_customer_debts', 'get_customer', 'list_payment_due', 'supplier_debt', 'list_suppliers',
            'cash_forecast', 'list_bank_transactions', 'list_expenses', 'expense_report', 'profit_report', 'accounting_cash_book',
            'accounting_account_balance', 'einvoice_status'],
        trongTam:
            '• Khách nợ (list_customer_debts): nợ lớn, nợ lâu ⇒ yêu cầu gọi thu — nêu tên khách, số nợ, số điện thoại nếu công cụ có.\n' +
            '• Nợ nhà cung cấp (list_payment_due, supplier_debt): phiếu QUÁ HẠN hoặc tới hạn trong 7 ngày ⇒ yêu cầu trả — nêu NCC, số tiền, hạn.\n' +
            '• Đủ tiền không (cash_forecast): ngày chạm đáy / chạm âm trong 90 ngày ⇒ yêu cầu hoặc đề xuất (đẩy thu nợ, xin giãn hạn NCC).\n' +
            '• Sao kê (list_bank_transactions, chỉ dòng CHƯA đối soát) ⇒ yêu cầu gắn chứng từ — nêu số dòng và tổng tiền nếu công cụ có.\n' +
            '• Chi phí (expense_report, so với kỳ trước cùng độ dài): khoản tăng bất thường ⇒ đề xuất soát lại.\n' +
            '• Lãi lỗ (profit_report): cảnh báo thiếu giá vốn / lệch kỳ ⇒ yêu cầu bổ sung giá vốn. profit_report tính giá vốn hiện tại ⇒ gọi là ước tính.\n' +
            '• Gọi data_health_check MỘT lần trước khi kết luận số theo kỳ; mục mức "nang" phải nói trong tomTat.',
        lienKet: [
            { href: '/dashboard-debt', nhan: 'Công nợ khách' },
            { href: '/dashboard-payment-due', nhan: 'Hạn thanh toán NCC' },
            { href: '/dashboard-suppliers', nhan: 'Nhà cung cấp' },
            { href: '/dashboard-cashflow', nhan: 'Dòng tiền' },
            { href: '/dashboard-expenses', nhan: 'Chi phí' },
            { href: '/dashboard-ebanking', nhan: 'Ngân hàng điện tử' },
            { href: '/dashboard-accounting/reconcile', nhan: 'Đối chiếu sổ sách' },
            { href: '/dashboard-financial-reports', nhan: 'Báo cáo tài chính' },
            { href: '/dashboard-einvoice', nhan: 'Hoá đơn điện tử' },
        ],
    },
    {
        ma: 'thu-kho',
        ten: 'Thủ kho AI',
        vaiTro: 'Tồn kho · nhập hàng',
        moTa: 'Soát hàng tới điểm đặt hàng, hàng sắp hết, tồn âm, hàng đọng vốn và phiếu nhập nháp bỏ dở.',
        congCu: ['reorder_plan', 'low_stock_products', 'stock_health_check', 'trace_negative_stock', 'stock_by_warehouse',
            'list_warehouses', 'inventory_value', 'list_import_receipts', 'list_suppliers', 'search_products', 'get_product'],
        trongTam:
            '• Điểm đặt hàng (reorder_plan): mặt hàng đã tới điểm đặt ⇒ yêu cầu nhập — nêu mã, tồn, bán trung bình/ngày, số nên nhập nếu công cụ có.\n' +
            '• Hàng hết / sắp hết (low_stock_products) mà đang bán chạy ⇒ mức khẩn hoặc cao.\n' +
            '• Sức khoẻ kho (stock_health_check): tồn ÂM, lệch tồn tổng ↔ kho chính ⇒ yêu cầu soát; gọi trace_negative_stock cho 1–3 mã âm nặng nhất để nói rõ là chưa nhập hay bán trước khi nhập.\n' +
            '• Hàng đọng vốn (reorder_plan, inventory_value): tồn nhiều, lâu không bán ⇒ đề xuất xả hàng / làm combo / khuyến mãi — KHÔNG tự đặt giá.\n' +
            '• Phiếu nhập NHÁP để lâu (list_import_receipts) ⇒ yêu cầu hoàn tất hoặc huỷ.',
        lienKet: [
            { href: '/dashboard-inventory', nhan: 'Tồn kho' },
            { href: '/dashboard-warehouses', nhan: 'Kho hàng' },
            { href: '/dashboard-products', nhan: 'Sản phẩm' },
            { href: '/dashboard-import', nhan: 'Nhập hàng' },
            { href: '/dashboard-purchase-orders', nhan: 'Đặt hàng NCC' },
            { href: '/dashboard-suppliers', nhan: 'Nhà cung cấp' },
            { href: '/dashboard-damaged-warehouse', nhan: 'Kho hư hỏng' },
            { href: '/dashboard-chuyen-chi-nhanh', nhan: 'Chuyển chi nhánh' },
            { href: '/dashboard-promotions', nhan: 'Khuyến mãi' },
            { href: '/dashboard-bundles', nhan: 'Combo sản phẩm' },
        ],
    },
    {
        ma: 'ban-hang',
        ten: 'Bán hàng AI',
        vaiTro: 'Doanh thu · đơn quầy & đơn sàn',
        moTa: 'Soát đà doanh thu, đơn online chờ xử lý, khuyến mãi, cơ hội bán kèm và giá trên sàn dưới giá sàn.',
        congCu: ['get_store_overview', 'revenue_by_day', 'sales_report', 'sales_by_salesperson', 'list_transactions', 'get_transaction',
            'list_online_orders', 'online_orders_by_day', 'get_online_order', 'list_promotions', 'growth_opportunity', 'top_customers',
            'shopee_review_listings', 'shopee_listing_candidates', 'lazada_review_skus'],
        trongTam:
            '• Gọi get_store_overview trước. Đà doanh thu: revenue_by_day 14 ngày gần nhất so với 14 ngày trước đó (cắt theo NGÀY BÁN) ⇒ tụt / tăng bất thường.\n' +
            '• Đơn online (list_online_orders, online_orders_by_day): đơn chờ xử lý lâu, đơn chưa chuyển thành phiếu bán ⇒ yêu cầu xử lý — nêu mã đơn, sàn.\n' +
            '• Khuyến mãi (list_promotions): sắp hết hạn / đã hết mà hàng liên quan còn tồn ⇒ đề xuất.\n' +
            '• Cơ hội (growth_opportunity): combo bán kèm, mặt hàng chủ lực ⇒ đề xuất — nêu số liệu công cụ trả (lift, biên…).\n' +
            '• Gian sàn (nếu có shopee_review_listings / lazada_review_skus): sản phẩm DƯỚI GIÁ SÀN / dưới biên ⇒ yêu cầu xem giá ở trang Pilot. ' +
            'TUYỆT ĐỐI không đề xuất hạ giá khi công cụ nói gian CHƯA BIẾT PHÍ sàn, và không mượn phí của gian khác.\n' +
            '• sales_by_salesperson chỉ để thấy khoảng trống / thành tích — KHÔNG phán xét, không quy lỗi nhân viên.',
        lienKet: [
            { href: '/dashboard-transactions', nhan: 'Giao dịch' },
            { href: '/dashboard-online-orders', nhan: 'Đơn hàng online' },
            { href: '/dashboard-online-overview', nhan: 'Tổng quan online' },
            { href: '/dashboard-online-products', nhan: 'Sản phẩm trên sàn' },
            { href: '/dashboard-promotions', nhan: 'Khuyến mãi' },
            { href: '/dashboard-bundles', nhan: 'Combo sản phẩm' },
            { href: '/dashboard-reports', nhan: 'Báo cáo tổng hợp' },
            { href: '/dashboard-strategy', nhan: 'Chiến lược & tư vấn' },
            { href: '/pilot-shopee', nhan: 'Shopee Pilot' },
            { href: '/pilot-lazada', nhan: 'Lazada Pilot' },
            { href: '/dashboard-returns', nhan: 'Trả hàng' },
            { href: '/dashboard-sales-trips', nhan: 'Bán hàng lưu động' },
        ],
    },
    {
        ma: 'cham-soc',
        ten: 'Chăm sóc khách AI',
        vaiTro: 'Khách hàng · fanpage · nội dung',
        moTa: 'Soát bình luận và tin nhắn chưa trả lời, fanpage mất kết nối, bài đăng lỗi và khách quen lâu không quay lại.',
        congCu: ['fanpage_list_pages', 'fanpage_list_comments', 'fanpage_list_conversations', 'fanpage_insights', 'fanpage_list_posts',
            'marketing_post_performance', 'mkt_danh_sach_thuong_hieu', 'mkt_tinh_trang', 'mkt_hang_doi_dang', 'marketing_list_drafts',
            'top_customers', 'search_customers', 'get_customer', 'list_promotions'],
        trongTam:
            '• Fanpage (fanpage_list_pages): token hết hạn / webhook tắt ⇒ yêu cầu kết nối lại.\n' +
            '• Bình luận CHƯA trả lời (fanpage_list_comments) và tin nhắn chưa đọc (fanpage_list_conversations) ⇒ yêu cầu trả lời — nêu số lượng và 1–3 câu khách hỏi tiêu biểu. Bạn KHÔNG trả lời khách.\n' +
            '• Khách quen (top_customers, get_customer): mua nhiều mà lâu không quay lại ⇒ đề xuất chăm sóc (gọi hỏi thăm, ưu đãi riêng).\n' +
            '• Marketing Studio (mkt_*: gọi mkt_danh_sach_thuong_hieu trước): bài chờ duyệt lâu, bài GỬI RỒI MÀ CHƯA RÕ / hỏng trong hàng đợi, kênh sắp hết hạn token ⇒ yêu cầu.\n' +
            '• Hiệu quả nội dung (marketing_post_performance, fanpage_insights): khung giờ / kiểu bài chạy tốt ⇒ đề xuất.\n' +
            '• Cửa hàng không nối fanpage / không dùng Marketing Studio ⇒ ghi «chưa dùng» trong tomTat, không đưa mục về mảng đó.',
        lienKet: [
            { href: '/dashboard-cham-soc-khach', nhan: 'Chăm sóc khách hàng' },
            { href: '/dashboard-customers', nhan: 'Đối tác' },
            { href: '/dashboard-online-chat', nhan: 'Chat khách hàng' },
            { href: '/dashboard-segments', nhan: 'Phân khúc' },
            { href: '/dashboard-loyalty', nhan: 'Tích điểm' },
            { href: '/pilot-facebook', nhan: 'Facebook Pilot' },
            { href: '/dashboard-promotions', nhan: 'Khuyến mãi' },
        ],
    },
    {
        ma: 'thue',
        ten: 'Kiểm soát thuế AI',
        vaiTro: 'Thuế · hoá đơn điện tử',
        moTa: 'Soát hạn nộp thuế, hoá đơn điện tử chờ xuất / lỗi, tồn kho thuế và độ khớp sổ sách – tờ khai – hoá đơn.',
        congCu: ['tax_deadlines', 'einvoice_status', 'tax_stock', 'tax_vat_return', 'tax_audit_check', 'tax_reconcile_3way',
            'data_health_check', 'hkd_bo_thue_khoan_2026'],
        trongTam:
            '• Hạn nộp (tax_deadlines): mốc QUÁ HẠN ⇒ khẩn; tới hạn ≤ 7 ngày ⇒ cao — nêu tờ khai / số còn phải nộp.\n' +
            '• Hoá đơn điện tử (einvoice_status): đơn đã giao chưa xuất HĐĐT, hoá đơn lỗi, hoá đơn phải điều chỉnh vì khách trả hàng ⇒ yêu cầu.\n' +
            '• Tồn kho thuế (tax_stock): mã bán vượt số nhập có hoá đơn đầu vào ⇒ yêu cầu bổ sung hoá đơn đầu vào.\n' +
            '• Đối chiếu (tax_reconcile_3way, tax_audit_check): lệch sổ sách – tờ khai – hoá đơn, rủi ro mức cao ⇒ yêu cầu / đề xuất cách khắc phục ĐÚNG LUẬT.\n' +
            '• Số thuế là phần mềm tự tính: nói rõ "tạm tính", nhắc để kế toán kiểm trước khi nộp. Trường canhBao…, tamTinh phải nói lại; null = CHƯA ĐỌC ĐƯỢC, không phải "không phải nộp".',
        lienKet: [
            { href: '/dashboard-tax', nhan: 'Tổng quan thuế' },
            { href: '/dashboard-tax-audit', nhan: 'Sẵn sàng thanh tra' },
            { href: '/dashboard-einvoice', nhan: 'Hoá đơn điện tử' },
            { href: '/dashboard-tax/vat-return', nhan: 'Tờ khai GTGT' },
            { href: '/dashboard-tax-invoices', nhan: 'Hoá đơn VAT' },
            { href: '/dashboard-compliance', nhan: 'Tuân thủ pháp lý' },
            { href: '/dashboard-accounting/reconcile', nhan: 'Đối chiếu sổ sách' },
            { href: '/dashboard-tax-hkd?tab=s3a', nhan: 'Theo dõi thuế (hộ kinh doanh)' },
        ],
    },
    /* 16/12/2026 — chủ shop: «thêm nhân viên AI cho sửa chữa và nhân sự luôn đi». Công cụ đọc ở routes/mcpRepairTools.ts và
     * routes/mcpHrTools.ts (trước đó MCP không có công cụ đọc hai mảng này). */
    {
        ma: 'sua-chua',
        ten: 'Sửa chữa AI',
        vaiTro: 'Sửa chữa · bảo hành · gửi NCC',
        moTa: 'Soát phiếu nằm lâu ở từng khâu, máy gửi NCC lâu chưa về, phiếu trễ hẹn, máy sửa xong khách chưa lấy và phiếu đã trả chưa gắn hoá đơn.',
        congCu: ['repair_overview', 'list_repairs', 'list_suppliers', 'get_customer', 'search_customers'],
        trongTam:
            '• Gọi repair_overview trước: số phiếu mỗi khâu, nhóm nằm lâu, trễ hẹn, máy ở NCC gom theo NCC.\n' +
            '• Máy ở NCC lâu (guiNcc.theoNcc, quá nguongNgay) ⇒ yêu cầu gọi NCC hỏi — MỘT mục cho MỘT NCC: nêu tên NCC, số máy, máy lâu nhất bao nhiêu ngày, mã lô nếu có.\n' +
            '• Rổ chờ gửi NCC lâu (choGomLoNcc) ⇒ yêu cầu gom lô gửi đi.\n' +
            '• Trễ hẹn (treHen) ⇒ yêu cầu báo khách / đẩy sửa — nêu mã phiếu, khách, trễ mấy ngày. Phiếu KHÔNG có ngày hẹn thì không gọi là trễ.\n' +
            '• Sửa xong mà khách chưa lấy lâu (namLauChoTraKhach) ⇒ yêu cầu gọi khách tới lấy.\n' +
            '• Mới nhận / đang xử lý lâu (namLauMoiNhan, namLauDangXuLy) ⇒ yêu cầu xem lại; số ngày theo "lần cập nhật cuối" là XẤP XỈ — nói rõ.\n' +
            '• Đã trả có phí mà chưa gắn hoá đơn (daTra30Ngay.coPhiChuaGanHoaDon) ⇒ yêu cầu kiểm và gắn hoá đơn — nói "chưa gắn hoá đơn", KHÔNG nói "chưa thu tiền".\n' +
            '• Trạng thái lạ (trangThaiLa) ⇒ yêu cầu chuyển phiếu về đúng khâu.\n' +
            '• list_repairs để lấy đích danh phiếu; get_customer / search_customers / list_suppliers khi cần tên liên hệ. Cửa hàng chưa có phiếu nào ⇒ ghi «chưa dùng Sửa chữa» trong tomTat, không đưa mục.\n' +
            '• doiTuong: PHIEU:<mã phiếu> cho mục về một phiếu, NCC:<tên NCC> cho mục gom theo NCC, CHUNG cho mục gộp nhiều phiếu.',
        lienKet: [
            { href: '/dashboard-repairs', nhan: 'Sửa chữa' },
            { href: '/dashboard-warranty', nhan: 'Bảo hành' },
            { href: '/dashboard-warranty-warehouse', nhan: 'Kho bảo hành' },
            { href: '/dashboard-damaged-warehouse', nhan: 'Kho hư hỏng' },
            { href: '/dashboard-suppliers', nhan: 'Nhà cung cấp' },
            { href: '/dashboard-customers', nhan: 'Đối tác' },
        ],
    },
    {
        ma: 'nhan-su',
        ten: 'Nhân sự AI',
        vaiTro: 'Chấm công · lịch ca · xe · lương',
        moTa: 'Soát quên chấm giờ ra, có lịch mà không chấm công, ngày chưa xếp ca, xe sắp hết hạn đăng kiểm / bảo hiểm hoặc tới kỳ thay dầu, kỳ lương chưa chốt và quên check-out ở giám sát sales.',
        congCu: ['list_employees', 'attendance_summary', 'schedule_coverage', 'vehicle_alerts', 'payroll_status', 'sales_checkin_summary'],
        trongTam:
            '• Chấm công (attendance_summary, 7 ngày): quên chấm giờ ra, có lịch ca mà không chấm công, đi trễ / vắng nhiều ⇒ yêu cầu quản lý xác nhận lại công — nêu tên, số lần, ngày. ' +
            'Chỉ nêu SỰ VIỆC, KHÔNG phán xét hay quy lỗi nhân viên. coDungChamCong = false ⇒ cửa hàng chưa dùng Chấm công, không đưa mục về chấm công.\n' +
            '• Lịch ca (schedule_coverage, 7 ngày tới): ngày chưa xếp ai ⇒ yêu cầu xếp lịch (có thể là ngày cửa hàng nghỉ — nói rõ). coDungLichCa = false ⇒ tối đa MỘT đề xuất bắt đầu dùng Lịch ca.\n' +
            '• Xe (vehicle_alerts): đăng kiểm / bảo hiểm / giấy tờ QUÁ HẠN ⇒ khẩn; còn ≤ 30 ngày ⇒ cao; tới kỳ thay dầu ⇒ vừa; xe chưa ghi hạn đăng kiểm / bảo hiểm ⇒ đề xuất ghi để được nhắc.\n' +
            '• Lương (payroll_status): kỳ tháng trước chưa tạo / chưa xác nhận / chưa ghi chi trả ⇒ yêu cầu; nhân viên đã nghỉ mà còn tính lương ⇒ yêu cầu cập nhật. ' +
            'chuaCoNhanVienTrongBangLuong = true ⇒ chưa dùng phần lương, tối đa MỘT đề xuất. Không nêu lương từng người.\n' +
            '• Giám sát sales (sales_checkin_summary): quên check-out nhiều lần ⇒ đề xuất nhắc. Không nêu vị trí. coDungGiamSat = false ⇒ không đưa mục.\n' +
            '• list_employees để biết ai đang làm, tài khoản nào bị khoá.\n' +
            '• doiTuong: NV:<tên nhân viên> cho mục về một người, XE:<mã xe> cho mục về một xe, CHUNG cho lịch ca / kỳ lương / mục gộp nhiều người.',
        lienKet: [
            { href: '/dashboard-employees', nhan: 'Nhân viên' },
            { href: '/dashboard-attendance', nhan: 'Chấm công' },
            { href: '/dashboard-schedule', nhan: 'Lịch ca' },
            { href: '/dashboard-vehicles', nhan: 'Xe' },
            { href: '/dashboard-payroll', nhan: 'Bảng lương & BHXH' },
            { href: '/dashboard-payroll-acc', nhan: 'Bảng lương kế toán' },
            { href: '/dashboard-employees-sales', nhan: 'Giám sát sales' },
        ],
    },
]

export function timNhanVien(ma: string): NhanVienAi | undefined {
    return NHAN_VIEN_AI.find(n => n.ma === ma)
}

// ─── Bộ công cụ chỉ đọc ─────────────────────────────────────────────────────────

/** Công cụ hợp lệ cho nhân viên AI: có thật trong bộ MCP, KHÔNG ghi, KHÔNG nhạy cảm. */
export function laCongCuDoc(t: Tool | undefined): t is Tool {
    return !!t && !t.write && !TOOL_NHAY_CAM.has(t.name)
}

/**
 * Bộ công cụ của một lượt: danh sách của nhân viên ∩ công cụ đọc ∩ người giao có quyền (biChan) ∩ tiện ích cửa hàng đã bật.
 * Trả theo thứ tự danh sách của nhân viên.
 */
export function boCongCuNhanVien(nv: NhanVienAi, o: { biChan?: Set<string>; tienIch?: string[]; tools?: readonly Tool[] } = {}): Tool[] {
    const nguon = o.tools ?? TOOLS
    const ra: Tool[] = []
    for (const ten of nv.congCu) {
        const t = nguon.find(x => x.name === ten)
        if (!laCongCuDoc(t)) continue
        if (o.biChan?.has(ten)) continue
        if (t.tienIch && !(o.tienIch || []).includes(t.tienIch)) continue
        ra.push(t)
    }
    return ra
}

/** Bọc công cụ để giữ lại kết quả (căn cứ + dò số) mà không đổi hành vi với agent. */
export function bocGhiCongCu(ds: Tool[], daGoi: (CongCuDaGoi & { ketQua?: unknown })[]): Tool[] {
    return ds.map(t => ({
        ...t,
        run: async (args: any, ctx: ToolCtx) => {
            const t0 = Date.now()
            const thamSo = catChu(JSON.stringify(args ?? {}), 300)
            try {
                const kq = await t.run(args, ctx)
                daGoi.push({ ten: t.name, ok: true, ms: Date.now() - t0, thamSo, ketQua: kq })
                return kq
            } catch (e: any) {
                daGoi.push({ ten: t.name, ok: false, ms: Date.now() - t0, thamSo, loi: catChu(e instanceof ToolError ? e.message : moTaLoi(e), 400) })
                throw e
            }
        },
    }))
}

// ─── Lời nhắc ───────────────────────────────────────────────────────────────────

const MAU_JSON =
    '{"tomTat":"1–3 câu: tình hình mảng của bạn hôm nay",' +
    '"khongDocDuoc":[{"congCu":"tên công cụ","lyDo":"vì sao không đọc được"}],' +
    '"deXuat":[{"loai":"yeu_cau | de_xuat","mucDo":"khan | cao | vua | thap","chuDe":"chu_de_khong_dau",' +
    '"doiTuong":"SP:<mã hàng> | KH:<mã khách> | NCC:<mã NCC> | DON:<mã đơn> | PHIEU:<mã phiếu> | NV:<tên nhân viên> | XE:<mã xe> | CHUNG",' +
    '"tieuDe":"≤ 100 ký tự","noiDung":"vì sao — kèm con số","hanhDong":"ai làm gì, ở trang nào, khi nào",' +
    '"lienKet":"một đường dẫn trong danh sách TRANG hoặc chuỗi rỗng",' +
    '"bangChung":[{"congCu":"tên công cụ đã gọi","trich":"con số / dòng dữ liệu làm căn cứ"}]}]}'

export function loiNhacHeThong(nv: NhanVienAi, congCuCo: string[]): string {
    const trang = nv.lienKet.map(l => `${l.href} (${l.nhan})`).join('; ')
    return (
        `Bạn là «${nv.ten}» — một NHÂN VIÊN AI của cửa hàng bán lẻ dùng phần mềm Kengi, phụ trách: ${nv.vaiTro}.\n` +
        'Việc của bạn: dùng các công cụ CHỈ ĐỌC để xem số liệu THẬT của cửa hàng, rồi đưa cho chủ cửa hàng tối đa 8 mục:\n' +
        '• "yeu_cau" = việc cần NGƯỜI làm, có đối tượng cụ thể (mã hàng, khách, nhà cung cấp, đơn, phiếu…);\n' +
        '• "de_xuat" = cách làm tốt hơn (cải thiện vận hành, giữ tiền, tăng bán).\n\n' +
        `TRỌNG TÂM CỦA BẠN:\n${nv.trongTam}\n\n` +
        'LUẬT BẮT BUỘC:\n' +
        '1. Chỉ nói số có trong kết quả công cụ — không bịa, không đoán. Trường null hoặc công cụ báo lỗi = CHƯA ĐỌC ĐƯỢC, không phải 0: ghi vào "khongDocDuoc", không kết luận từ đó.\n' +
        '2. Mỗi mục PHẢI có "bangChung": tên công cụ bạn ĐÃ GỌI trong lượt này + trích ngắn con số / dòng dữ liệu làm căn cứ. Mục không có căn cứ sẽ bị loại.\n' +
        '3. Kết quả có canhBaoCat hoặc ghiChuDanhSach (danh sách bị cắt) thì không nói "tất cả / tổng cộng" từ danh sách đó.\n' +
        '4. Bạn KHÔNG có công cụ ghi: không sửa sổ, không bán, không đăng bài, không nhắn khách. "hanhDong" là việc cho người làm — ghi rõ làm gì, ở trang nào.\n' +
        '5. Không suy diễn gian lận / thất thoát của nhân viên, không trách chủ cửa hàng. Không đề xuất trốn thuế, khai sai, lập chứng từ khống.\n' +
        '6. Chỉ đưa mục thuộc TRỌNG TÂM của bạn — việc của mảng khác đã có nhân viên AI khác lo.\n' +
        '7. Mảng cửa hàng không dùng (không có dữ liệu) thì ghi trong "tomTat" là chưa dùng, KHÔNG đưa mục về mảng đó.\n' +
        '8. Không có gì đáng nói thì trả "deXuat": [] — thà im còn hơn báo sai.\n' +
        '9. Danh sách MỤC ĐANG MỞ trong tin giao việc: còn đúng thì DÙNG LẠI đúng "chuDe" + "doiTuong" của mục đó để cập nhật số (đừng tạo mục trùng). Mục chủ cửa hàng đã BỎ QUA thì đừng nêu lại, trừ khi tình hình xấu đi rõ — khi đó nói rõ xấu đi thế nào.\n' +
        '10. Mức độ: khan = mất tiền / mất khách ngay nếu không làm hôm nay; cao = trong tuần; vua = nên làm; thap = khi rảnh.\n' +
        '11. Tiền VND viết dấu chấm ngăn cách (1.234.567đ). Tiếng Việt có dấu, câu ngắn, dễ hiểu với chủ cửa hàng không chuyên.\n' +
        `12. Gọi công cụ tối đa khoảng 6 lượt rồi viết kết quả (trần cứng ${TRAN_BUOC} lượt). Công cụ của lượt này: ${congCuCo.join(', ')}.\n\n` +
        `TRANG được dẫn tới (lienKet): ${trang}.\n\n` +
        `ĐỊNH DẠNG TRẢ LỜI CUỐI CÙNG: CHỈ MỘT khối JSON, không thêm chữ nào khác, đúng mẫu:\n${MAU_JSON}`
    )
}

function gioVN(d: Date): string {
    return d.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', weekday: 'long', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

export function loiGiaoViec(nv: NhanVienAi, o: { bayGio: Date; storeCode: string; dangMo: DeXuatAi[]; boQua: DeXuatAi[] }): string {
    const dong = (d: DeXuatAi) => `- [${d.chuDe} | ${d.doiTuong}] (${TEN_MUC[d.mucDo]}) ${d.tieuDe}`
    const mo = o.dangMo.length ? o.dangMo.map(dong).join('\n') : '(không có)'
    const bq = o.boQua.length
        ? o.boQua.map(d => `${dong(d)}${d.ghiChu ? ` — lý do: ${catChu(d.ghiChu, 160)}` : ''}`).join('\n')
        : '(không có)'
    return (
        `[Thời điểm: ${gioVN(o.bayGio)} (giờ Việt Nam, ISO ${o.bayGio.toISOString()}). Cửa hàng: ${o.storeCode || '—'}.]\n` +
        `Giao việc cho ${nv.ten}: soát mảng ${nv.vaiTro} của cửa hàng hôm nay.\n\n` +
        `MỤC ĐANG MỞ của bạn (dùng lại chuDe + doiTuong nếu còn đúng):\n${mo}\n\n` +
        `MỤC CHỦ CỬA HÀNG ĐÃ BỎ QUA (đừng nêu lại trừ khi xấu đi rõ):\n${bq}\n\n` +
        'Bắt đầu: gọi công cụ đọc số liệu, rồi trả đúng MỘT khối JSON theo mẫu.'
    )
}

// ─── Đọc JSON trả lời ───────────────────────────────────────────────────────────

/** Lấy khối JSON trong câu trả lời: chịu được rào ```json, chữ thừa trước/sau, dấu phẩy thừa. Không đọc được ⇒ null. */
export function docJsonTraLoi(s: string | null | undefined): any | null {
    if (!s) return null
    let t = String(s).trim()
    const rao = t.match(/```(?:json)?\s*([\s\S]*?)```/i)
    if (rao) t = rao[1].trim()
    const dau = t.indexOf('{')
    const cuoi = t.lastIndexOf('}')
    if (dau < 0 || cuoi <= dau) return null
    const khoi = t.slice(dau, cuoi + 1)
    for (const thu of [khoi, khoi.replace(/,\s*([}\]])/g, '$1')]) {
        try {
            const v = JSON.parse(thu)
            if (v && typeof v === 'object' && !Array.isArray(v)) return v
        } catch { /* thử cách kế */ }
    }
    return null
}

// ─── Dò số ──────────────────────────────────────────────────────────────────────

export type SoTrongCau = { chu: string; giaTri: number; saiSo: number }

const DON_VI: readonly [RegExp, number][] = [
    [/^\s?(?:tỷ|tỉ)(?![\p{L}\p{N}])/iu, 1e9],
    [/^\s?(?:triệu|tr)(?![\p{L}\p{N}])/iu, 1e6],
    [/^\s?(?:nghìn|ngàn|k)(?![\p{L}\p{N}])/iu, 1e3],
]
const TIEN_TE = /^\s?(?:đồng|vnđ|vnd|đ)(?![\p{L}\p{N}])/iu

function docPhanSo(tok: string, coDonVi: boolean): { v: number; soLe: number } | null {
    // 1.234.567 hoặc 1.234.567,89 — nghìn bằng dấu chấm (kiểu Việt)
    if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(tok)) {
        const [n, le] = tok.split(',')
        return { v: Number(n.replace(/\./g, '') + (le ? '.' + le : '')), soLe: le ? le.length : 0 }
    }
    // 1,234,567 — nghìn bằng dấu phẩy (kiểu Anh); có đơn vị thì phẩy là thập phân («1,234 tỷ»)
    if (!coDonVi && /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(tok)) {
        const [n, le] = tok.split('.')
        return { v: Number(n.replace(/,/g, '') + (le ? '.' + le : '')), soLe: le ? le.length : 0 }
    }
    if (/^\d+[.,]\d+$/.test(tok)) {
        const t = tok.replace(',', '.')
        return { v: Number(t), soLe: t.split('.')[1].length }
    }
    if (/^\d+$/.test(tok)) return { v: Number(tok), soLe: 0 }
    return null
}

/**
 * Số tiền / số lớn (≥ 1.000) viết trong câu chữ tiếng Việt, kèm sai số cho phép theo độ chính xác người viết.
 * Bỏ qua: phần trăm, ngày (15/12), giờ (08:30), năm (2026), mã có chữ (SP001234), số điện thoại / mã đơn dài.
 */
export function soTrongCau(s: string): SoTrongCau[] {
    const ra: SoTrongCau[] = []
    const chuoi = String(s || '')
    const re = /\d[\d.,]*/g
    let m: RegExpExecArray | null
    while ((m = re.exec(chuoi))) {
        let tok = m[0]
        while (/[.,]$/.test(tok)) tok = tok.slice(0, -1)
        const i = m.index
        const truoc = i > 0 ? chuoi[i - 1] : ''
        if (truoc && /[\p{L}\p{N}_#\/:\\@]/u.test(truoc)) continue
        if (truoc === '-' && i > 1 && /[\p{L}\p{N}]/u.test(chuoi[i - 2])) continue
        const sau = chuoi.slice(i + tok.length)
        if (/^\s?[\/:%]/.test(sau)) continue
        let heSo = 1
        let coDonVi = false
        let hauTo = ''
        for (const [re2, hs] of DON_VI) {
            const mm = sau.match(re2)
            if (mm) { heSo = hs; coDonVi = true; hauTo = mm[0]; break }
        }
        if (!coDonVi) hauTo = sau.match(TIEN_TE)?.[0] || ''
        if (!hauTo && /^[\p{L}]/u.test(sau)) continue   // 123abc = mã, không phải số tiền
        const so = docPhanSo(tok, coDonVi)
        if (!so || !Number.isFinite(so.v)) continue
        const coPhanCach = /[.,]/.test(tok)
        if (!coDonVi && !coPhanCach) {
            if (so.v >= 1990 && so.v <= 2100) continue                            // năm
            if (tok.length >= 11 || (tok.length >= 9 && tok.startsWith('0'))) continue   // mã đơn / số điện thoại
        }
        const giaTri = so.v * heSo
        if (giaTri < 1000) continue
        let saiSo: number
        if (coDonVi) saiSo = Math.max((heSo * Math.pow(10, -so.soLe)) / 2, giaTri * 0.02)
        else if (so.soLe > 0) saiSo = Math.max(0.5, giaTri * 0.005)
        else {
            const z = (String(Math.round(so.v)).match(/0+$/)?.[0].length) || 0
            saiSo = Math.max(z >= 3 ? Math.pow(10, z) / 2 : 1, giaTri * 0.005)
        }
        ra.push({ chu: tok + hauTo, giaTri, saiSo })
    }
    return ra
}

/** Mọi con số trong kết quả công cụ (giá trị tuyệt đối, đã sắp) — để dò số viết trong đề xuất. */
export function soTrongDuLieu(ketQua: unknown[]): Float64Array {
    const ra: number[] = []
    const thu = (v: unknown, sau: number) => {
        if (sau > 10 || ra.length > 300_000) return
        if (typeof v === 'number') { if (Number.isFinite(v)) ra.push(Math.abs(v)); return }
        if (typeof v === 'string') {
            if (/^-?\d+(\.\d+)?$/.test(v.trim())) ra.push(Math.abs(Number(v)))
            else if (v.length <= 400) for (const s of soTrongCau(v)) ra.push(Math.abs(s.giaTri))
            return
        }
        if (Array.isArray(v)) { for (const x of v) thu(x, sau + 1); return }
        if (v && typeof v === 'object') for (const x of Object.values(v as Record<string, unknown>)) thu(x, sau + 1)
    }
    for (const k of ketQua) thu(k, 0)
    return Float64Array.from(ra).sort()
}

export function coSoGan(ds: Float64Array, x: number, saiSo: number): boolean {
    const duoi = Math.abs(x) - saiSo
    let lo = 0, hi = ds.length
    while (lo < hi) { const mid = (lo + hi) >> 1; if (ds[mid] < duoi) lo = mid + 1; else hi = mid }
    return lo < ds.length && ds[lo] <= Math.abs(x) + saiSo
}

// ─── Soát mục AI trả ────────────────────────────────────────────────────────────

export function catChu(s: unknown, toiDa: number): string {
    const t = String(s ?? '').replace(/\s+/g, ' ').trim()
    return t.length > toiDa ? t.slice(0, toiDa - 1).trimEnd() + '…' : t
}

function boDau(s: string): string {
    return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D')
}

export function chuanChuDe(s: unknown): string {
    const t = boDau(String(s ?? '')).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40)
    return t || 'chung'
}

export function chuanDoiTuong(s: unknown): string {
    const t = String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
    return t || 'CHUNG'
}

export function khoaDeXuat(ma: string, chuDe: string, doiTuong: string): string {
    return `${ma}|${chuDe}|${boDau(doiTuong).toLowerCase().replace(/\s+/g, ' ')}`
}

function chuanLoai(s: unknown): Loai {
    const t = boDau(String(s ?? '')).toLowerCase()
    return /yeu.?cau|request|viec/.test(t) ? 'yeu_cau' : 'de_xuat'
}

function chuanMucDo(s: unknown): MucDo {
    const t = boDau(String(s ?? '')).toLowerCase()
    if (/khan|urgent|critical/.test(t)) return 'khan'
    if (/cao|high/.test(t)) return 'cao'
    if (/thap|low/.test(t)) return 'thap'
    return 'vua'
}

/** Đường dẫn AI gửi ⇒ đúng một mục trong danh sách TRANG của nhân viên (giữ ?tab= của danh sách), không khớp ⇒ null. */
export function chuanLienKet(s: unknown, nv: NhanVienAi): string | null {
    let t = String(s ?? '').trim()
    if (!t) return null
    t = t.replace(/^https?:\/\/[^/]+/i, '')
    const khoa = (x: string) => x.toLowerCase().replace(/[?#].*$/, '').replace(/\/+$/, '')
    const dung = nv.lienKet.find(l => l.href.toLowerCase() === t.toLowerCase())
        ?? nv.lienKet.find(l => khoa(l.href) === khoa(t))
    return dung ? dung.href : null
}

export type KetQuaSoat = {
    tomTat: string
    khongDocDuoc: { congCu: string; lyDo: string }[]
    hopLe: DeXuatMoi[]
    loaiBo: { tieuDe: string; lyDo: string }[]
}

/**
 * Soát JSON agent trả: chuẩn hoá trường, giữ căn cứ dẫn tới công cụ ĐÃ GỌI THÀNH CÔNG (mục không còn căn cứ ⇒ loại),
 * dò số trong dữ liệu (không khớp ⇒ cờ soChuaKhop), bỏ mục trùng khoá trong cùng lượt, trần 10 mục.
 */
export function soatDeXuat(raw: any, o: { nv: NhanVienAi; congCuOk: Set<string>; so: Float64Array }): KetQuaSoat {
    const tomTat = catChu(raw?.tomTat, 600)
    const khongDocDuoc = (Array.isArray(raw?.khongDocDuoc) ? raw.khongDocDuoc : [])
        .filter((x: any) => x && (x.congCu || x.lyDo))
        .slice(0, 20)
        .map((x: any) => ({ congCu: catChu(x.congCu, 60), lyDo: catChu(x.lyDo, 300) }))
    const hopLe: DeXuatMoi[] = []
    const loaiBo: KetQuaSoat['loaiBo'] = []
    const daCo = new Set<string>()
    const ds: any[] = Array.isArray(raw?.deXuat) ? raw.deXuat : []
    for (const d of ds) {
        const tieuDe = catChu(d?.tieuDe, 140)
        if (!tieuDe) { loaiBo.push({ tieuDe: '(không tiêu đề)', lyDo: 'Thiếu tiêu đề.' }); continue }
        if (hopLe.length >= TRAN_DE_XUAT_MOI_LUOT) { loaiBo.push({ tieuDe, lyDo: `Quá ${TRAN_DE_XUAT_MOI_LUOT} mục một lượt.` }); continue }
        const bangChung: BangChung[] = (Array.isArray(d?.bangChung) ? d.bangChung : [])
            .map((b: any) => ({ congCu: String(b?.congCu ?? '').trim(), trich: catChu(b?.trich, 300) }))
            .filter((b: BangChung) => o.congCuOk.has(b.congCu))
            .slice(0, 4)
        if (!bangChung.length) {
            loaiBo.push({ tieuDe, lyDo: 'Không dẫn được căn cứ từ công cụ đã đọc thành công trong lượt này.' })
            continue
        }
        const chuDe = chuanChuDe(d?.chuDe)
        const doiTuong = chuanDoiTuong(d?.doiTuong)
        const khoa = khoaDeXuat(o.nv.ma, chuDe, doiTuong)
        if (daCo.has(khoa)) { loaiBo.push({ tieuDe, lyDo: 'Trùng chủ đề + đối tượng với mục khác trong cùng lượt.' }); continue }
        daCo.add(khoa)
        const noiDung = catChu(d?.noiDung, 1200)
        const hanhDong = catChu(d?.hanhDong, 400)
        const soChuaKhop: string[] = []
        for (const cau of [tieuDe, noiDung, hanhDong, ...bangChung.map(b => b.trich)]) {
            for (const s of soTrongCau(cau)) {
                if (!coSoGan(o.so, s.giaTri, s.saiSo) && !soChuaKhop.includes(s.chu)) soChuaKhop.push(s.chu)
            }
        }
        hopLe.push({
            khoa,
            loai: chuanLoai(d?.loai),
            mucDo: chuanMucDo(d?.mucDo),
            chuDe,
            doiTuong,
            tieuDe,
            noiDung,
            hanhDong,
            lienKet: chuanLienKet(d?.lienKet, o.nv),
            bangChung,
            congCuCanCu: [...new Set(bangChung.map(b => b.congCu))],
            soChuaKhop: soChuaKhop.slice(0, 8),
        })
    }
    return { tomTat, khongDocDuoc, hopLe, loaiBo }
}

/** Ghi một mục vừa soát vào kho: thêm mới / cập nhật mục đang mở / mở lại mục bỏ qua / giữ im. */
export function quyetDinhGhi(
    cu: Pick<DeXuatAi, 'trangThai' | 'mucDo' | 'xuLyLuc'> | null,
    moi: Pick<DeXuatMoi, 'mucDo'>,
    bayGio: Date,
): { viec: 'them' | 'cap_nhat' | 'mo_lai' | 'giu_im'; lyDo?: string } {
    if (!cu) return { viec: 'them' }
    if (cu.trangThai === 'moi' || cu.trangThai === 'dang_lam') return { viec: 'cap_nhat' }
    const tuLuc = cu.xuLyLuc ? bayGio.getTime() - new Date(cu.xuLyLuc).getTime() : Number.POSITIVE_INFINITY
    const nangHon = HANG_MUC[moi.mucDo] > HANG_MUC[cu.mucDo]
    if (cu.trangThai === 'bo_qua') {
        if (nangHon) return { viec: 'mo_lai', lyDo: `Nặng hơn lúc bỏ qua (${TEN_MUC[cu.mucDo]} → ${TEN_MUC[moi.mucDo]}).` }
        if (tuLuc < IM_SAU_BO_QUA_MS) return { viec: 'giu_im' }
        return { viec: 'mo_lai', lyDo: 'Vẫn còn sau 30 ngày kể từ lúc bỏ qua.' }
    }
    if (!nangHon && tuLuc < IM_SAU_XONG_MS) return { viec: 'giu_im' }
    return { viec: 'them' }
}

/** Mốc chạy kế theo GIỜ VN (UTC+7, không đổi giờ mùa): hôm nay nếu chưa qua, không thì mai. */
export function lanChayKeVN(gio: number, phut: number, bayGio: Date): Date {
    const VN = 7 * 3_600_000
    const vn = new Date(bayGio.getTime() + VN)
    let dich = Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate(), gio, phut) - VN
    if (dich <= bayGio.getTime()) dich += 86_400_000
    return new Date(dich)
}

/** Ẩn mục dẫn căn cứ từ công cụ người xem không được dùng (cùng luật trợ lý chat). */
export function locTheoQuyen<T extends { congCuCanCu: string[] }>(ds: T[], biChan: Set<string>): { thay: T[]; an: number } {
    if (!biChan.size) return { thay: ds, an: 0 }
    const thay = ds.filter(d => !d.congCuCanCu.some(c => biChan.has(c)))
    return { thay, an: ds.length - thay.length }
}

/**
 * Nhật ký lượt cho người xem thiếu quyền một số công cụ: ẩn trích + tham số của các công cụ đó; lượt đã ĐỌC ĐƯỢC công cụ đó thì
 * tóm tắt, trả lời gốc và tiêu đề mục bị loại cũng có thể mang số liệu của nó (AI viết gộp) ⇒ ẩn luôn — thà ẩn còn hơn lộ
 * (vd nhân viên chưa có quyền thuế đọc được «còn phải nộp …» qua tóm tắt của Kiểm soát thuế AI).
 */
export function anTrichTheoQuyen(l: LuotNhanVien, biChan: Set<string>): LuotNhanVien {
    if (!biChan.size) return l
    const daDocCongCuBiChan = l.congCu.some(c => c.ok && biChan.has(c.ten))
    return {
        ...l,
        congCu: l.congCu.map(c => (biChan.has(c.ten) ? { ten: c.ten, ok: c.ok, ms: c.ms, anDoQuyen: true } : c)),
        ...(daDocCongCuBiChan ? {
            tomTat: null,
            traLoiGoc: null,
            loaiBo: l.loaiBo.map(x => ({ tieuDe: '(ẩn do quyền)', lyDo: x.lyDo })),
            anTomTatDoQuyen: true,
        } : {}),
    }
}

// ─── Kho ────────────────────────────────────────────────────────────────────────

export type LocDeXuat = { trangThai?: TrangThai[]; ma?: string; gioiHan?: number }

export interface KhoNhanVienAi {
    docCaiDat(): Promise<CaiDatNhanVien[]>
    luuCaiDat(cd: { ma: string; batLich: boolean; gio: number; phut: number; lanKe: Date | null; capNhatBoi: string | null }): Promise<void>
    /** Chọn MỘT nhân viên có lịch tới hạn và GIÀNH nguyên tử (dời mốc ra 30 phút) — bản máy khác giành trước ⇒ null. */
    gianhLichToiHan(bayGio: Date): Promise<CaiDatNhanVien | null>
    /** Đặt mốc chạy kế (chỉ khi lịch còn bật). */
    datLanKe(ma: string, lanKe: Date): Promise<void>
    /** Mở lượt; nhân viên đang có lượt chạy dở (chưa quá LUOT_TREO_MS) ⇒ false. */
    moLuot(l: { id: string; ma: string; kichHoat: 'tay' | 'lich'; nguoiGiao: string | null; nguoiGiaoId: string | null; batDau: Date }): Promise<boolean>
    dongLuot(id: string, kq: KetThucLuot, luc: Date): Promise<void>
    docLuot(o: { ma?: string; gioiHan?: number }): Promise<LuotNhanVien[]>
    /** Lượt gần nhất của từng nhân viên. */
    luotCuoiMoiNhanVien(): Promise<LuotNhanVien[]>
    donLuotCu(ma: string, giu: number): Promise<void>
    timTheoKhoa(khoa: string): Promise<DeXuatAi | null>
    themDeXuat(d: DeXuatAi): Promise<void>
    suaDeXuat(id: string, thay: Partial<DeXuatAi>): Promise<void>
    docDeXuat(loc: LocDeXuat): Promise<DeXuatAi[]>
    motDeXuat(id: string): Promise<DeXuatAi | null>
}

const DDL_NHAN_VIEN_AI: readonly string[] = [
    `CREATE TABLE IF NOT EXISTS "NhanVienAiCaiDat" (
        "ma" TEXT PRIMARY KEY,
        "batLich" BOOLEAN NOT NULL DEFAULT false,
        "gio" INTEGER NOT NULL DEFAULT 7,
        "phut" INTEGER NOT NULL DEFAULT 0,
        "lanKe" TIMESTAMPTZ,
        "capNhatLuc" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "capNhatBoi" TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS "NhanVienAiLuot" (
        "id" TEXT PRIMARY KEY,
        "ma" TEXT NOT NULL,
        "kichHoat" TEXT NOT NULL,
        "nguoiGiao" TEXT,
        "nguoiGiaoId" TEXT,
        "trangThai" TEXT NOT NULL,
        "batDau" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "ketThuc" TIMESTAMPTZ,
        "soBuoc" INTEGER,
        "congCu" TEXT NOT NULL DEFAULT '[]',
        "tomTat" TEXT,
        "khongDocDuoc" TEXT NOT NULL DEFAULT '[]',
        "loi" TEXT,
        "traLoiGoc" TEXT,
        "chayBang" TEXT,
        "soMoi" INTEGER NOT NULL DEFAULT 0,
        "soCapNhat" INTEGER NOT NULL DEFAULT 0,
        "soGiuIm" INTEGER NOT NULL DEFAULT 0,
        "soLoai" INTEGER NOT NULL DEFAULT 0,
        "loaiBo" TEXT NOT NULL DEFAULT '[]'
    )`,
    `CREATE INDEX IF NOT EXISTS "NhanVienAiLuot_ma_batDau" ON "NhanVienAiLuot" ("ma", "batDau" DESC)`,
    // Mỗi nhân viên chỉ MỘT lượt đang chạy — hai người bấm cùng lúc / lịch trùng lượt tay ⇒ lượt sau 409
    `CREATE UNIQUE INDEX IF NOT EXISTS "NhanVienAiLuot_dangChay" ON "NhanVienAiLuot" ("ma") WHERE "trangThai" = 'dang_chay'`,
    `CREATE TABLE IF NOT EXISTS "NhanVienAiDeXuat" (
        "id" TEXT PRIMARY KEY,
        "ma" TEXT NOT NULL,
        "khoa" TEXT NOT NULL,
        "loai" TEXT NOT NULL,
        "mucDo" TEXT NOT NULL,
        "chuDe" TEXT NOT NULL,
        "doiTuong" TEXT NOT NULL,
        "tieuDe" TEXT NOT NULL,
        "noiDung" TEXT NOT NULL DEFAULT '',
        "hanhDong" TEXT NOT NULL DEFAULT '',
        "lienKet" TEXT,
        "bangChung" TEXT NOT NULL DEFAULT '[]',
        "congCuCanCu" TEXT NOT NULL DEFAULT '[]',
        "soChuaKhop" TEXT NOT NULL DEFAULT '[]',
        "trangThai" TEXT NOT NULL DEFAULT 'moi',
        "ghiChu" TEXT,
        "lyDoMoLai" TEXT,
        "nguoiXuLy" TEXT,
        "xuLyLuc" TIMESTAMPTZ,
        "luotDauId" TEXT,
        "luotCuoiId" TEXT,
        "thayLanDau" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "thayLanCuoi" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "soLanThay" INTEGER NOT NULL DEFAULT 1,
        "capNhatLuc" TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS "NhanVienAiDeXuat_khoa" ON "NhanVienAiDeXuat" ("khoa", "thayLanCuoi" DESC)`,
    `CREATE INDEX IF NOT EXISTS "NhanVienAiDeXuat_trangThai" ON "NhanVienAiDeXuat" ("trangThai", "thayLanCuoi" DESC)`,
]

const bangSan = new Set<string>()
const bangDangTao = new Map<string, Promise<void>>()

/** Tạo ba bảng nếu chưa có — chịu được hai yêu cầu cùng tạo (bỏ qua lỗi «đã có»). */
export async function damBaoBangNhanVienAi(prisma: any): Promise<void> {
    const sc = String(prisma?.__schema || 'mac-dinh')
    if (bangSan.has(sc)) return
    let dang = bangDangTao.get(sc)
    if (!dang) {
        dang = (async () => {
            for (const cau of DDL_NHAN_VIEN_AI) {
                try { await prisma.$executeRawUnsafe(cau) } catch (e: any) {
                    const m = String(e?.message || e)
                    if (!/already exists|pg_type_typname_nsp_index|42P07|23505/.test(m)) throw e
                }
            }
            bangSan.add(sc)
        })().finally(() => bangDangTao.delete(sc))
        bangDangTao.set(sc, dang)
    }
    await dang
}

/** Đường nền (cron): bảng chưa có ⇒ cửa hàng chưa từng mở trang — KHÔNG tạo bảng hộ, không để Prisma in lỗi. */
export async function coBangNhanVienAi(prisma: any): Promise<boolean> {
    const sc = String(prisma?.__schema || 'mac-dinh')
    if (bangSan.has(sc)) return true
    const r: any[] = await prisma.$queryRawUnsafe(
        `SELECT to_regclass('"NhanVienAiCaiDat"') IS NOT NULL AS a, to_regclass('"NhanVienAiLuot"') IS NOT NULL AS b, to_regclass('"NhanVienAiDeXuat"') IS NOT NULL AS c`)
    return !!(r?.[0]?.a && r?.[0]?.b && r?.[0]?.c)
}

function iso(d: any): string | null {
    if (!d) return null
    const t = d instanceof Date ? d : new Date(d)
    return isNaN(t.getTime()) ? null : t.toISOString()
}

function docJson<T>(v: any, macDinh: T): T {
    if (v == null) return macDinh
    if (typeof v !== 'string') return v as T
    try { return JSON.parse(v) as T } catch { return macDinh }
}

function dongDeXuat(r: any): DeXuatAi {
    return {
        id: String(r.id), ma: String(r.ma), khoa: String(r.khoa),
        loai: r.loai === 'yeu_cau' ? 'yeu_cau' : 'de_xuat',
        mucDo: (['khan', 'cao', 'vua', 'thap'].includes(r.mucDo) ? r.mucDo : 'vua') as MucDo,
        chuDe: String(r.chuDe), doiTuong: String(r.doiTuong),
        tieuDe: String(r.tieuDe), noiDung: String(r.noiDung ?? ''), hanhDong: String(r.hanhDong ?? ''),
        lienKet: r.lienKet ?? null,
        bangChung: docJson<BangChung[]>(r.bangChung, []),
        congCuCanCu: docJson<string[]>(r.congCuCanCu, []),
        soChuaKhop: docJson<string[]>(r.soChuaKhop, []),
        trangThai: (['moi', 'dang_lam', 'xong', 'bo_qua'].includes(r.trangThai) ? r.trangThai : 'moi') as TrangThai,
        ghiChu: r.ghiChu ?? null, lyDoMoLai: r.lyDoMoLai ?? null, nguoiXuLy: r.nguoiXuLy ?? null, xuLyLuc: iso(r.xuLyLuc),
        luotDauId: r.luotDauId ?? null, luotCuoiId: r.luotCuoiId ?? null,
        thayLanDau: iso(r.thayLanDau) || '', thayLanCuoi: iso(r.thayLanCuoi) || '',
        soLanThay: Number(r.soLanThay) || 1, capNhatLuc: iso(r.capNhatLuc) || '',
    }
}

function dongLuot(r: any): LuotNhanVien {
    return {
        id: String(r.id), ma: String(r.ma), kichHoat: r.kichHoat === 'lich' ? 'lich' : 'tay',
        nguoiGiao: r.nguoiGiao ?? null, nguoiGiaoId: r.nguoiGiaoId ?? null,
        trangThai: r.trangThai as TrangThaiLuot,
        batDau: iso(r.batDau) || '', ketThuc: iso(r.ketThuc),
        soBuoc: r.soBuoc == null ? null : Number(r.soBuoc),
        congCu: docJson<CongCuDaGoi[]>(r.congCu, []),
        tomTat: r.tomTat ?? null,
        khongDocDuoc: docJson<{ congCu: string; lyDo: string }[]>(r.khongDocDuoc, []),
        loi: r.loi ?? null, traLoiGoc: r.traLoiGoc ?? null, chayBang: r.chayBang ?? null,
        soMoi: Number(r.soMoi) || 0, soCapNhat: Number(r.soCapNhat) || 0, soGiuIm: Number(r.soGiuIm) || 0, soLoai: Number(r.soLoai) || 0,
        loaiBo: docJson<{ tieuDe: string; lyDo: string }[]>(r.loaiBo, []),
    }
}

function dongCaiDat(r: any): CaiDatNhanVien {
    return {
        ma: String(r.ma), batLich: !!r.batLich, gio: Number(r.gio) || 0, phut: Number(r.phut) || 0,
        lanKe: iso(r.lanKe), capNhatLuc: iso(r.capNhatLuc), capNhatBoi: r.capNhatBoi ?? null,
    }
}

const COT_DE_XUAT = ['ma', 'khoa', 'loai', 'mucDo', 'chuDe', 'doiTuong', 'tieuDe', 'noiDung', 'hanhDong', 'lienKet', 'bangChung',
    'congCuCanCu', 'soChuaKhop', 'trangThai', 'ghiChu', 'lyDoMoLai', 'nguoiXuLy', 'xuLyLuc', 'luotDauId', 'luotCuoiId', 'thayLanDau',
    'thayLanCuoi', 'soLanThay', 'capNhatLuc'] as const
const COT_THOI_GIAN = new Set(['xuLyLuc', 'thayLanDau', 'thayLanCuoi', 'capNhatLuc', 'ketThuc'])
const COT_JSON = new Set(['bangChung', 'congCuCanCu', 'soChuaKhop', 'congCu', 'khongDocDuoc', 'loaiBo'])

function giaTriCot(cot: string, v: any): any {
    if (v === undefined) return null
    if (COT_JSON.has(cot)) return JSON.stringify(v ?? [])
    return v
}

const THU_TU_LOC = `CASE "trangThai" WHEN 'moi' THEN 0 WHEN 'dang_lam' THEN 1 ELSE 2 END,
    CASE "mucDo" WHEN 'khan' THEN 0 WHEN 'cao' THEN 1 WHEN 'vua' THEN 2 ELSE 3 END`

/** Kho thật: bảng TẠO LƯỜI trong schema cửa hàng. Truy vấn TUẦN TỰ (pool 1 kết nối). */
export function khoSql(prisma: any): KhoNhanVienAi {
    const q = async (sql: string, ...ts: any[]) => { await damBaoBangNhanVienAi(prisma); return prisma.$queryRawUnsafe(sql, ...ts) as Promise<any[]> }
    const x = async (sql: string, ...ts: any[]) => { await damBaoBangNhanVienAi(prisma); return prisma.$executeRawUnsafe(sql, ...ts) as Promise<number> }
    return {
        async docCaiDat() { return (await q(`SELECT * FROM "NhanVienAiCaiDat"`)).map(dongCaiDat) },
        async luuCaiDat(cd) {
            await x(`INSERT INTO "NhanVienAiCaiDat" ("ma","batLich","gio","phut","lanKe","capNhatLuc","capNhatBoi")
                     VALUES ($1,$2,$3,$4,$5::timestamptz,now(),$6)
                     ON CONFLICT ("ma") DO UPDATE SET "batLich"=EXCLUDED."batLich","gio"=EXCLUDED."gio","phut"=EXCLUDED."phut",
                       "lanKe"=EXCLUDED."lanKe","capNhatLuc"=now(),"capNhatBoi"=EXCLUDED."capNhatBoi"`,
                cd.ma, cd.batLich, cd.gio, cd.phut, cd.lanKe ? cd.lanKe.toISOString() : null, cd.capNhatBoi)
        },
        async gianhLichToiHan(bayGio) {
            const r = await q(`SELECT * FROM "NhanVienAiCaiDat" WHERE "batLich" AND "lanKe" IS NOT NULL AND "lanKe" <= $1::timestamptz
                               ORDER BY "lanKe" LIMIT 1`, bayGio.toISOString())
            if (!r.length) return null
            const cd = dongCaiDat(r[0])
            const n = await x(`UPDATE "NhanVienAiCaiDat" SET "lanKe" = $3::timestamptz WHERE "ma" = $1 AND "lanKe" = $2::timestamptz`,
                cd.ma, cd.lanKe, new Date(bayGio.getTime() + 30 * 60_000).toISOString())
            return n === 1 ? cd : null
        },
        async datLanKe(ma, lanKe) {
            await x(`UPDATE "NhanVienAiCaiDat" SET "lanKe" = $2::timestamptz WHERE "ma" = $1 AND "batLich"`, ma, lanKe.toISOString())
        },
        async moLuot(l) {
            await x(`UPDATE "NhanVienAiLuot" SET "trangThai"='loi', "ketThuc"=now(),
                       "loi"='Mất tín hiệu: lượt chạy quá 15 phút không kết thúc (máy chủ khởi động lại giữa chừng?).'
                     WHERE "ma"=$1 AND "trangThai"='dang_chay' AND "batDau" < $2::timestamptz`,
                l.ma, new Date(l.batDau.getTime() - LUOT_TREO_MS).toISOString())
            try {
                await x(`INSERT INTO "NhanVienAiLuot" ("id","ma","kichHoat","nguoiGiao","nguoiGiaoId","trangThai","batDau")
                         VALUES ($1,$2,$3,$4,$5,'dang_chay',$6::timestamptz)`,
                    l.id, l.ma, l.kichHoat, l.nguoiGiao, l.nguoiGiaoId, l.batDau.toISOString())
                return true
            } catch (e: any) {
                if (/23505|duplicate key|unique constraint/i.test(String(e?.message || e))) return false
                throw e
            }
        },
        async dongLuot(id, kq, luc) {
            await x(`UPDATE "NhanVienAiLuot" SET "trangThai"=$2, "ketThuc"=$3::timestamptz, "soBuoc"=$4, "congCu"=$5, "tomTat"=$6,
                       "khongDocDuoc"=$7, "loi"=$8, "traLoiGoc"=$9, "chayBang"=$10, "soMoi"=$11, "soCapNhat"=$12, "soGiuIm"=$13,
                       "soLoai"=$14, "loaiBo"=$15 WHERE "id"=$1`,
                id, kq.trangThai, luc.toISOString(), kq.soBuoc ?? null, JSON.stringify(kq.congCu ?? []), kq.tomTat ?? null,
                JSON.stringify(kq.khongDocDuoc ?? []), kq.loi ?? null, kq.traLoiGoc ?? null, kq.chayBang ?? null,
                kq.soMoi ?? 0, kq.soCapNhat ?? 0, kq.soGiuIm ?? 0, kq.soLoai ?? 0, JSON.stringify(kq.loaiBo ?? []))
        },
        async docLuot(o) {
            const gh = Math.min(Math.max(Number(o.gioiHan) || 20, 1), 100)
            const r = o.ma
                ? await q(`SELECT * FROM "NhanVienAiLuot" WHERE "ma"=$1 ORDER BY "batDau" DESC LIMIT ${gh}`, o.ma)
                : await q(`SELECT * FROM "NhanVienAiLuot" ORDER BY "batDau" DESC LIMIT ${gh}`)
            return r.map(dongLuot)
        },
        async luotCuoiMoiNhanVien() {
            return (await q(`SELECT DISTINCT ON ("ma") * FROM "NhanVienAiLuot" ORDER BY "ma", "batDau" DESC`)).map(dongLuot)
        },
        async donLuotCu(ma, giu) {
            await x(`DELETE FROM "NhanVienAiLuot" WHERE "ma"=$1 AND "trangThai" <> 'dang_chay' AND "id" NOT IN
                       (SELECT "id" FROM "NhanVienAiLuot" WHERE "ma"=$1 ORDER BY "batDau" DESC LIMIT ${Math.max(1, Math.floor(giu))})`, ma)
        },
        async timTheoKhoa(khoa) {
            const r = await q(`SELECT * FROM "NhanVienAiDeXuat" WHERE "khoa"=$1 ORDER BY "thayLanCuoi" DESC LIMIT 1`, khoa)
            return r[0] ? dongDeXuat(r[0]) : null
        },
        async themDeXuat(d) {
            const cot = ['id', ...COT_DE_XUAT]
            const giaTri = cot.map(c => giaTriCot(c, (d as any)[c]))
            const ph = cot.map((c, i) => `$${i + 1}${COT_THOI_GIAN.has(c) ? '::timestamptz' : ''}`)
            await x(`INSERT INTO "NhanVienAiDeXuat" (${cot.map(c => `"${c}"`).join(',')}) VALUES (${ph.join(',')})`, ...giaTri)
        },
        async suaDeXuat(id, thay) {
            const cot = Object.keys(thay).filter(c => (COT_DE_XUAT as readonly string[]).includes(c))
            if (!cot.length) return
            const set = cot.map((c, i) => `"${c}" = $${i + 2}${COT_THOI_GIAN.has(c) ? '::timestamptz' : ''}`)
            await x(`UPDATE "NhanVienAiDeXuat" SET ${set.join(', ')} WHERE "id" = $1`, id, ...cot.map(c => giaTriCot(c, (thay as any)[c])))
        },
        async docDeXuat(loc) {
            const dk: string[] = []
            const ts: any[] = []
            if (loc.trangThai?.length) { ts.push(loc.trangThai); dk.push(`"trangThai" = ANY($${ts.length}::text[])`) }
            if (loc.ma) { ts.push(loc.ma); dk.push(`"ma" = $${ts.length}`) }
            const gh = Math.min(Math.max(Number(loc.gioiHan) || 200, 1), 500)
            const dong = loc.trangThai?.every(t => t === 'xong' || t === 'bo_qua')
                ? `"xuLyLuc" DESC NULLS LAST, "thayLanCuoi" DESC`
                : `${THU_TU_LOC}, "thayLanCuoi" DESC`
            const r = await q(`SELECT * FROM "NhanVienAiDeXuat" ${dk.length ? 'WHERE ' + dk.join(' AND ') : ''} ORDER BY ${dong} LIMIT ${gh}`, ...ts)
            return r.map(dongDeXuat)
        },
        async motDeXuat(id) {
            const r = await q(`SELECT * FROM "NhanVienAiDeXuat" WHERE "id"=$1`, id)
            return r[0] ? dongDeXuat(r[0]) : null
        },
    }
}

/** Kho bộ nhớ — CHỈ cho bộ kiểm; cùng ngữ nghĩa với khoSql (một lượt chạy / nhân viên, giành lịch nguyên tử). */
export function khoBoNho(): KhoNhanVienAi & { _deXuat: DeXuatAi[]; _luot: LuotNhanVien[]; _caiDat: CaiDatNhanVien[] } {
    const _deXuat: DeXuatAi[] = []
    const _luot: LuotNhanVien[] = []
    const _caiDat: CaiDatNhanVien[] = []
    const hang = (d: DeXuatAi) => (d.trangThai === 'moi' ? 0 : d.trangThai === 'dang_lam' ? 1 : 2) * 10 + (3 - HANG_MUC[d.mucDo])
    return {
        _deXuat, _luot, _caiDat,
        async docCaiDat() { return _caiDat.map(c => ({ ...c })) },
        async luuCaiDat(cd) {
            const moi: CaiDatNhanVien = { ma: cd.ma, batLich: cd.batLich, gio: cd.gio, phut: cd.phut, lanKe: cd.lanKe ? cd.lanKe.toISOString() : null, capNhatLuc: new Date().toISOString(), capNhatBoi: cd.capNhatBoi }
            const i = _caiDat.findIndex(c => c.ma === cd.ma)
            if (i >= 0) _caiDat[i] = moi; else _caiDat.push(moi)
        },
        async gianhLichToiHan(bayGio) {
            const toiHan = _caiDat.filter(c => c.batLich && c.lanKe && new Date(c.lanKe).getTime() <= bayGio.getTime())
                .sort((a, b) => String(a.lanKe).localeCompare(String(b.lanKe)))[0]
            if (!toiHan) return null
            const ban = { ...toiHan }
            toiHan.lanKe = new Date(bayGio.getTime() + 30 * 60_000).toISOString()
            return ban
        },
        async datLanKe(ma, lanKe) { const c = _caiDat.find(x => x.ma === ma && x.batLich); if (c) c.lanKe = lanKe.toISOString() },
        async moLuot(l) {
            for (const r of _luot) {
                if (r.ma === l.ma && r.trangThai === 'dang_chay' && new Date(r.batDau).getTime() < l.batDau.getTime() - LUOT_TREO_MS) {
                    r.trangThai = 'loi'; r.loi = 'Mất tín hiệu'
                }
            }
            if (_luot.some(r => r.ma === l.ma && r.trangThai === 'dang_chay')) return false
            _luot.push({
                id: l.id, ma: l.ma, kichHoat: l.kichHoat, nguoiGiao: l.nguoiGiao, nguoiGiaoId: l.nguoiGiaoId, trangThai: 'dang_chay',
                batDau: l.batDau.toISOString(), ketThuc: null, soBuoc: null, congCu: [], tomTat: null, khongDocDuoc: [], loi: null,
                traLoiGoc: null, chayBang: null, soMoi: 0, soCapNhat: 0, soGiuIm: 0, soLoai: 0, loaiBo: [],
            })
            return true
        },
        async dongLuot(id, kq, luc) {
            const r = _luot.find(x => x.id === id)
            if (r) Object.assign(r, { congCu: [], khongDocDuoc: [], loaiBo: [] }, kq, { ketThuc: luc.toISOString() })
        },
        async docLuot(o) {
            return _luot.filter(r => !o.ma || r.ma === o.ma).sort((a, b) => b.batDau.localeCompare(a.batDau)).slice(0, o.gioiHan || 20)
        },
        async luotCuoiMoiNhanVien() {
            const ra = new Map<string, LuotNhanVien>()
            for (const r of [..._luot].sort((a, b) => b.batDau.localeCompare(a.batDau))) if (!ra.has(r.ma)) ra.set(r.ma, r)
            return [...ra.values()]
        },
        async donLuotCu(ma, giu) {
            const giuLai = new Set(_luot.filter(r => r.ma === ma).sort((a, b) => b.batDau.localeCompare(a.batDau)).slice(0, giu).map(r => r.id))
            for (let i = _luot.length - 1; i >= 0; i--) {
                const r = _luot[i]
                if (r.ma === ma && r.trangThai !== 'dang_chay' && !giuLai.has(r.id)) _luot.splice(i, 1)
            }
        },
        async timTheoKhoa(khoa) {
            const ds = _deXuat.filter(d => d.khoa === khoa).sort((a, b) => b.thayLanCuoi.localeCompare(a.thayLanCuoi))
            return ds[0] ? { ...ds[0] } : null
        },
        async themDeXuat(d) { _deXuat.push({ ...d }) },
        async suaDeXuat(id, thay) { const d = _deXuat.find(x => x.id === id); if (d) Object.assign(d, thay) },
        async docDeXuat(loc) {
            return _deXuat
                .filter(d => (!loc.trangThai?.length || loc.trangThai.includes(d.trangThai)) && (!loc.ma || d.ma === loc.ma))
                .sort((a, b) => hang(a) - hang(b) || b.thayLanCuoi.localeCompare(a.thayLanCuoi))
                .slice(0, loc.gioiHan || 200)
                .map(d => ({ ...d }))
        },
        async motDeXuat(id) { const d = _deXuat.find(x => x.id === id); return d ? { ...d } : null },
    }
}

// ─── Giao việc ──────────────────────────────────────────────────────────────────

export type TuyChonChay = {
    storeCode: string
    kichHoat: 'tay' | 'lich'
    nguoiGiao?: { id?: string; ten?: string; branchId?: string | null }
    /** Công cụ người giao không được dùng (toolAiBiChan). Lượt theo lịch: rỗng (chủ cửa hàng bật lịch). */
    biChan?: Set<string>
    /** Tiện ích cửa hàng đã bật — bỏ trống ⇒ tienIchCuaHang(storeCode). */
    tienIch?: string[]
    kho?: KhoNhanVienAi
    /** Thay vòng agent thật (bộ kiểm). */
    chay?: (p: ThamSoChay) => Promise<KetQuaChay>
    layKey?: (prisma: any) => Promise<{ gemini: string; deepseek: string }>
    /** Bộ công cụ nguồn (bộ kiểm) — bỏ trống ⇒ TOOLS của MCP. */
    tools?: readonly Tool[]
    bayGio?: () => Date
}

const TRAN_JSON_CONG_CU = 60_000

function gonCongCu(daGoi: (CongCuDaGoi & { ketQua?: unknown })[]): CongCuDaGoi[] {
    const ra: CongCuDaGoi[] = []
    let tong = 0
    for (const c of daGoi) {
        const trich = c.ok && tong < TRAN_JSON_CONG_CU ? catTrich(c.ketQua, 2500) : undefined
        const dong: CongCuDaGoi = { ten: c.ten, ok: c.ok, ms: c.ms, ...(c.thamSo ? { thamSo: c.thamSo } : {}), ...(c.loi ? { loi: c.loi } : {}), ...(trich ? { trich } : {}) }
        tong += JSON.stringify(dong).length
        ra.push(dong)
    }
    return ra
}

function catTrich(v: unknown, toiDa: number): string | undefined {
    let s: string
    try { s = JSON.stringify(v) } catch { return undefined }
    if (!s) return undefined
    return s.length > toiDa ? s.slice(0, toiDa) + '…' : s
}

/**
 * Giao việc cho MỘT nhân viên AI và chờ xong (route giao tay giữ request; cron gọi trong nhịp có CPU).
 * Lỗi cấu hình (không có nhân viên / chưa có key / không còn công cụ / đang chạy) ⇒ ném LoiNhanVienAi TRƯỚC khi mở lượt.
 * Lỗi giữa chừng (AI hỏng, hết tiền…) ⇒ KHÔNG ném: lượt ghi trạng thái 'loi' kèm lý do, trả về lượt đó.
 */
export async function chayNhanVienAi(prisma: any, ma: string, o: TuyChonChay): Promise<LuotNhanVien> {
    const nv = timNhanVien(ma)
    if (!nv) throw new LoiNhanVienAi(404, 'Không có nhân viên AI này.')
    const bayGio = o.bayGio ?? (() => new Date())
    const kho = o.kho ?? khoSql(prisma)
    const key = await (o.layKey ?? layKeyAi)(prisma)
    if (!key.gemini && !key.deepseek) {
        throw new LoiNhanVienAi(503, 'Chưa cấu hình key AI — chủ cửa hàng vào Cài đặt › Trợ lý AI nhập key Gemini.')
    }
    const tienIch = o.tienIch ?? await tienIchCuaHang(o.storeCode).catch(() => [] as string[])
    const goc = boCongCuNhanVien(nv, { biChan: o.biChan, tienIch, tools: o.tools })
    if (!goc.length) {
        throw new LoiNhanVienAi(403, `Tài khoản giao việc chưa được cấp quyền xem phần số liệu ${nv.ten} cần đọc — nhờ chủ cửa hàng giao việc, hoặc cấp quyền ở Cài đặt › Nhân viên.`)
    }

    const id = randomUUID()
    const daMo = await kho.moLuot({
        id, ma, kichHoat: o.kichHoat,
        nguoiGiao: o.kichHoat === 'lich' ? 'Lịch tự động' : (o.nguoiGiao?.ten ? catChu(o.nguoiGiao.ten, 80) : null),
        nguoiGiaoId: o.nguoiGiao?.id ?? null,
        batDau: bayGio(),
    })
    if (!daMo) throw new LoiNhanVienAi(409, `${nv.ten} đang làm việc — đợi lượt này xong rồi giao tiếp.`)

    const daGoi: (CongCuDaGoi & { ketQua?: unknown })[] = []
    let ket: KetThucLuot = { trangThai: 'loi', loi: 'Lượt dừng không rõ lý do.' }
    try {
        const dangMo = await kho.docDeXuat({ trangThai: ['moi', 'dang_lam'], ma, gioiHan: 30 })
        const boQua = (await kho.docDeXuat({ trangThai: ['bo_qua'], ma, gioiHan: 15 }))
        const ctx: ToolCtx = {
            prisma,
            scopes: 'read',
            storeCode: o.storeCode,
            userId: o.nguoiGiao?.id,
            userName: nv.ten,
            branchId: o.nguoiGiao?.branchId ?? null,
            nguon: `nhân viên AI «${nv.ten}»${o.kichHoat === 'lich' ? ' (theo lịch)' : ' (giao tay)'}`,
        }
        const kq = await (o.chay ?? chayAgent)({
            apiKey: key.gemini,
            deepseekKey: key.deepseek || undefined,
            systemPrompt: loiNhacHeThong(nv, goc.map(t => t.name)),
            ctx,
            message: loiGiaoViec(nv, { bayGio: bayGio(), storeCode: o.storeCode, dangMo, boQua }),
            maxSteps: TRAN_BUOC,
            tools: bocGhiCongCu(goc, daGoi),
        })
        const chayBang = kq.doiSangDeepSeek ? `DeepSeek dự phòng — ${catChu(kq.doiSangDeepSeek, 160)}` : (key.gemini ? 'Gemini' : 'DeepSeek')
        const loiCongCu = daGoi.filter(c => !c.ok).map(c => ({ congCu: c.ten, lyDo: c.loi || 'lỗi không rõ' }))
        if (kq.chamTran) {
            ket = {
                trangThai: 'loi', soBuoc: kq.steps, chayBang, khongDocDuoc: loiCongCu,
                loi: `Đọc hết ${TRAN_BUOC} lượt công cụ mà chưa kịp viết kết quả — giao việc lại; lặp lại nhiều lần thì báo kỹ thuật.`,
            }
        } else {
            const json = docJsonTraLoi(kq.reply)
            if (!json) {
                ket = {
                    trangThai: 'sai_dinh_dang', soBuoc: kq.steps, chayBang, khongDocDuoc: loiCongCu,
                    traLoiGoc: String(kq.reply || '').slice(0, 8000),
                    loi: 'AI trả lời sai định dạng nên chưa ghi mục nào — giao việc lại.',
                }
            } else {
                const ok = daGoi.filter(c => c.ok)
                const s = soatDeXuat(json, { nv, congCuOk: new Set(ok.map(c => c.ten)), so: soTrongDuLieu(ok.map(c => c.ketQua)) })
                let soMoi = 0, soCapNhat = 0, soGiuIm = 0
                for (const d of s.hopLe) {   // TUẦN TỰ — pool prod 1 kết nối
                    const luc = bayGio()
                    const cu = await kho.timTheoKhoa(d.khoa)
                    const qd = quyetDinhGhi(cu, d, luc)
                    if (qd.viec === 'giu_im') { soGiuIm++; continue }
                    if (qd.viec === 'them' || !cu) {
                        await kho.themDeXuat({
                            id: randomUUID(), ma, ...d, trangThai: 'moi', ghiChu: null, lyDoMoLai: null, nguoiXuLy: null, xuLyLuc: null,
                            luotDauId: id, luotCuoiId: id, thayLanDau: luc.toISOString(), thayLanCuoi: luc.toISOString(), soLanThay: 1,
                            capNhatLuc: luc.toISOString(),
                        })
                        soMoi++
                        continue
                    }
                    const thay: Partial<DeXuatAi> = {
                        loai: d.loai, mucDo: d.mucDo, tieuDe: d.tieuDe, noiDung: d.noiDung, hanhDong: d.hanhDong, lienKet: d.lienKet,
                        bangChung: d.bangChung, congCuCanCu: d.congCuCanCu, soChuaKhop: d.soChuaKhop,
                        luotCuoiId: id, thayLanCuoi: luc.toISOString(), soLanThay: (cu.soLanThay || 1) + 1, capNhatLuc: luc.toISOString(),
                    }
                    if (qd.viec === 'mo_lai') {
                        Object.assign(thay, {
                            trangThai: 'moi', lyDoMoLai: qd.lyDo ?? null, nguoiXuLy: null, xuLyLuc: null,
                            ghiChu: cu.ghiChu ? `Lần trước bỏ qua: ${catChu(cu.ghiChu, 300)}` : 'Lần trước đã bỏ qua.',
                        })
                    }
                    await kho.suaDeXuat(cu.id, thay)
                    soCapNhat++
                }
                const gopKhongDoc = [...s.khongDocDuoc]
                for (const l of loiCongCu) if (!gopKhongDoc.some(k => k.congCu === l.congCu)) gopKhongDoc.push(l)
                ket = {
                    trangThai: 'xong', soBuoc: kq.steps, chayBang, tomTat: s.tomTat || null, khongDocDuoc: gopKhongDoc,
                    soMoi, soCapNhat, soGiuIm, soLoai: s.loaiBo.length, loaiBo: s.loaiBo,
                }
            }
        }
    } catch (e: any) {
        ket = { trangThai: 'loi', loi: `Không chạy được AI: ${catChu(e?.message || moTaLoi(e), 600)}` }
    } finally {
        ket.congCu = gonCongCu(daGoi)
        await kho.dongLuot(id, ket, bayGio()).catch((e: any) => console.error(`[NhanVienAi] đóng lượt ${ma}: ${moTaLoi(e)}`))
        await kho.donLuotCu(ma, GIU_LUOT_MOI_NHAN_VIEN).catch((e: any) => console.error(`[NhanVienAi] dọn lượt cũ ${ma}: ${moTaLoi(e)}`))
    }
    const luot = (await kho.docLuot({ ma, gioiHan: 5 })).find(l => l.id === id)
    return luot ?? {
        id, ma, kichHoat: o.kichHoat, nguoiGiao: null, nguoiGiaoId: null, batDau: bayGio().toISOString(), ketThuc: null,
        soBuoc: null, congCu: ket.congCu ?? [], tomTat: ket.tomTat ?? null, khongDocDuoc: ket.khongDocDuoc ?? [], loi: ket.loi ?? null,
        traLoiGoc: ket.traLoiGoc ?? null, chayBang: ket.chayBang ?? null, soMoi: ket.soMoi ?? 0, soCapNhat: ket.soCapNhat ?? 0,
        soGiuIm: ket.soGiuIm ?? 0, soLoai: ket.soLoai ?? 0, loaiBo: ket.loaiBo ?? [], trangThai: ket.trangThai,
    }
}

// ─── Trạng thái mục / lịch ──────────────────────────────────────────────────────

/** Đổi trạng thái một mục. 'moi' = mở lại. Ghi chú bắt buộc khi BỎ QUA (để AI biết lần sau). */
export async function doiTrangThai(kho: KhoNhanVienAi, id: string, trangThai: TrangThai, o: { ghiChu?: string | null; nguoi?: string | null; bayGio?: Date }): Promise<DeXuatAi> {
    const cu = await kho.motDeXuat(id)
    if (!cu) throw new LoiNhanVienAi(404, 'Không tìm thấy mục này.')
    const luc = (o.bayGio ?? new Date()).toISOString()
    const ghiChu = o.ghiChu == null ? undefined : catChu(o.ghiChu, 500)
    if (trangThai === 'bo_qua' && !ghiChu) throw new LoiNhanVienAi(400, 'Bỏ qua thì ghi một câu lý do — nhân viên AI đọc lý do này để lần sau không nêu lại.')
    const thay: Partial<DeXuatAi> = {
        trangThai,
        capNhatLuc: luc,
        nguoiXuLy: o.nguoi ? catChu(o.nguoi, 80) : null,
        xuLyLuc: trangThai === 'xong' || trangThai === 'bo_qua' ? luc : null,
        ...(ghiChu !== undefined ? { ghiChu } : {}),
    }
    await kho.suaDeXuat(id, thay)
    return { ...cu, ...thay } as DeXuatAi
}

export async function datLich(kho: KhoNhanVienAi, ma: string, o: { batLich: boolean; gio: number; phut: number; nguoi?: string | null; bayGio?: Date }): Promise<CaiDatNhanVien> {
    if (!timNhanVien(ma)) throw new LoiNhanVienAi(404, 'Không có nhân viên AI này.')
    const gio = Math.min(Math.max(Math.floor(Number(o.gio)), 0), 23)
    const phut = Math.min(Math.max(Math.floor(Number(o.phut)), 0), 59)
    if (!Number.isFinite(gio) || !Number.isFinite(phut)) throw new LoiNhanVienAi(400, 'Giờ chạy không hợp lệ.')
    const lanKe = o.batLich ? lanChayKeVN(gio, phut, o.bayGio ?? new Date()) : null
    await kho.luuCaiDat({ ma, batLich: !!o.batLich, gio, phut, lanKe, capNhatBoi: o.nguoi ? catChu(o.nguoi, 80) : null })
    return { ma, batLich: !!o.batLich, gio, phut, lanKe: lanKe ? lanKe.toISOString() : null, capNhatLuc: new Date().toISOString(), capNhatBoi: o.nguoi ?? null }
}

/**
 * Nhịp lịch (cron/aiAgentCron.quet, trong request /api/cron/tick nên có CPU): MỘT nhân viên tới hạn mỗi lượt mỗi cửa hàng —
 * một lượt AI dài 30–120 giây, nhịp 5 phút đủ cho cả năm người trong buổi sáng. Cửa hàng chưa từng mở trang (chưa có bảng)
 * ⇒ không tạo bảng hộ. Lượt hỏng vẫn hẹn sang hôm sau (không bắn lại liên tục tốn quỹ AI).
 */
export async function chayNhanVienAiTheoLich(prisma: any, storeCode: string, o: Partial<TuyChonChay> = {}): Promise<string> {
    if (!o.kho && !await coBangNhanVienAi(prisma)) return 'chua-dung'
    const kho = o.kho ?? khoSql(prisma)
    const bayGio = o.bayGio ?? (() => new Date())
    const cd = await kho.gianhLichToiHan(bayGio())
    if (!cd) return 'chua-toi'
    let ra = `${cd.ma}:`
    try {
        const l = await chayNhanVienAi(prisma, cd.ma, { ...o, storeCode, kichHoat: 'lich', kho, bayGio })
        ra += l.trangThai
    } catch (e: any) {
        ra += e instanceof LoiNhanVienAi ? `bo-qua(${e.status})` : 'loi'
        if (!(e instanceof LoiNhanVienAi)) console.error(`[NhanVienAi] lịch ${storeCode}/${cd.ma}: ${moTaLoi(e)}`)
    } finally {
        await kho.datLanKe(cd.ma, lanChayKeVN(cd.gio, cd.phut, bayGio()))
            .catch((e: any) => console.error(`[NhanVienAi] hẹn lượt kế ${storeCode}/${cd.ma}: ${moTaLoi(e)}`))
    }
    return ra
}
