/**
 * QUYỀN CÔNG CỤ CỦA TRỢ LÝ AI (01/12/2026).
 *
 * Trợ lý AI trong dashboard (POST /api/mcp-agent/chat) gọi THẲNG hàm đọc sổ, không đi qua route ⇒ route /api/tax đã khoá quyền
 * mà AI vẫn đọc hộ được. Trước bản này: thu ngân mở «Trợ Lý AI» (menu không khoá) hỏi "tháng này nộp thuế GTGT bao nhiêu" là
 * AI gọi tax_vat_return trả đủ số; gửi chuDe 'thue' thì được nguyên bộ công cụ thuế + sổ sách + quyết toán TNCN từng nhân viên.
 *
 * Luật: công cụ đọc số THUẾ / SỔ SÁCH / LƯƠNG đòi ĐÚNG quyền của trang web tương ứng (menu layout.tsx + khoá route /api/tax).
 * Thiếu quyền ⇒ công cụ bị loại khỏi bộ của lượt chat: model không thấy, có gọi bừa cũng không chạy (aiAgentRunner chỉ chạy
 * công cụ nằm trong bộ đã lọc). Công cụ không có tên ở đây giữ như cũ.
 *
 * Thêm công cụ thuế / sổ sách / HĐĐT mới ⇒ khai vào đây — scripts/check-quyen-thue.ts (phần D) đỏ nếu một tên tax_*,
 * accounting_*, hkd_*, einvoice_* trong bộ MCP thiếu mục.
 */
import type { AuthRequest } from '../middleware/auth'
import { coQuyen } from '../middleware/permissionMiddleware'
import { biGioiHanChiNhanh } from './phamViBaoCao'
import { lyDoKhongXemPilot } from './quyenXemPilot'

const XEM_THUE = ['tax.view'] as const

export const QUYEN_TOOL_AI: Readonly<Record<string, readonly string[]>> = {
    // Trang Thuế (menu tax.view; route /api/tax khoá XEM_THUE)
    tax_vat_return: XEM_THUE,
    tax_deadlines: XEM_THUE,
    tax_audit_check: XEM_THUE,
    tax_audit_drill: XEM_THUE,
    tax_assessment_risk: XEM_THUE,
    tax_remediation_plan: XEM_THUE,
    tax_trace_document: XEM_THUE,
    tax_cit_settlement: XEM_THUE,
    tax_reconcile_3way: XEM_THUE,
    hkd_bo_thue_khoan_2026: XEM_THUE,
    // Sổ sách kế toán (nhóm menu Kế toán cũng khoá tax.view)
    accounting_trial_balance: XEM_THUE,
    accounting_journal: XEM_THUE,
    accounting_ledger: XEM_THUE,
    accounting_cash_book: XEM_THUE,
    accounting_income_statement: XEM_THUE,
    accounting_balance_sheet: XEM_THUE,
    accounting_cash_flow: XEM_THUE,
    accounting_account_balance: XEM_THUE,
    accounting_chart_of_accounts: XEM_THUE,
    // Trang Hoá đơn ĐT (menu einvoice.view) — tab Tồn kho thuế nằm trong trang này; người có quyền thuế cũng xem được
    einvoice_status: ['einvoice.view', 'tax.view'],
    tax_stock: ['einvoice.view', 'tax.view'],
    // Quyết toán TNCN = thu nhập / thuế của TỪNG nhân viên ⇒ như XEM_LUONG_THUE của route (payroll.view hoặc tax.view)
    tax_pit: ['payroll.view', 'tax.view'],
    // Sửa chữa & Nhân sự (16/12/2026, routes/mcpRepairTools + mcpHrTools) — đúng quyền menu của từng trang
    repair_overview: ['repairs.view'],
    list_repairs: ['repairs.view'],
    attendance_summary: ['attendance.view'],
    schedule_coverage: ['schedule.view'],
    vehicle_alerts: ['vehicles.view'],
    payroll_status: ['payroll.view', 'tax.view'],
    sales_checkin_summary: ['employees_sales.view'],
}

/**
 * SỐ CẢ CỬA HÀNG (06/12/2026, đa chi nhánh). Trang báo cáo chỉ cho nhân viên CHI NHÁNH PHỤ xem số chi nhánh mình
 * (lib/phamViBaoCao.biGioiHanChiNhanh), nhưng các công cụ dưới đây đọc sổ CẢ cửa hàng, chưa tách chi nhánh ⇒ trợ lý AI là cửa
 * hậu: hỏi "tháng này lãi bao nhiêu" là biết số cả cửa hàng. Người đó bị ẩn các công cụ này; vẫn tra hàng, tra khách, xem
 * một phiếu theo mã, tồn theo kho, khuyến mãi. Chủ / quản lý (VAI_TRO_MOI_CHI_NHANH) và người chi nhánh chính như cũ.
 * Thuế / sổ sách theo hộ kinh doanh nên vẫn theo quyền tax.view ở trên. Thêm công cụ đọc số cả cửa hàng mới ⇒ khai
 * vào đây — scripts/check-pham-vi-bao-cao.ts (phần F) đỏ nếu một tên không còn trong bộ MCP.
 */
export const TOOL_SO_CA_CUA_HANG: readonly string[] = [
    // doanh thu / đơn bán / khách mua nhiều / giá trị tồn (routes/mcp)
    'get_store_overview', 'sales_report', 'revenue_by_day', 'sales_by_salesperson', 'online_orders_by_day',
    'list_recent_orders', 'list_online_orders', 'top_customers', 'inventory_value',
    // phân tích (mcpReportTools)
    'growth_opportunity', 'reorder_plan', 'cash_forecast', 'swot_data',
    // lãi lỗ, chi phí, nợ nhà cung cấp, phiếu nhập (mcpFinanceTools)
    'profit_report', 'expense_report', 'supplier_debt', 'list_import_receipts', 'data_health_check',
    // việc cần làm của chủ, công nợ, danh sách đơn, sao kê, phiếu chi (mcpOpsTools)
    'viec_can_lam', 'list_suppliers', 'list_payment_due', 'list_customer_debts', 'list_transactions',
    'list_bank_transactions', 'list_expenses',
    // kỳ lương cả cửa hàng (mcpHrTools) — trang lương lọc theo chi nhánh (getBranchFilter), công cụ thì chưa
    'payroll_status',
]

/**
 * TRỢ LÝ AI QUẢN GIÁ LAZADA (08/12/2026) = trang Lazada Pilot nói bằng lời: giá vốn, lãi, phí sàn từng SKU. Trang khoá XEM bằng
 * lib/quyenXemPilot («SP trên sàn» + «Giá vốn» hoặc «Lợi nhuận») ⇒ các công cụ này theo ĐÚNG cửa đó — kẻo thu ngân mở «Trợ Lý AI»
 * hỏi là đọc được giá vốn trang web đã giấu. (Ghi giá còn theo vai trò ở /mcp-agent/chat như mọi công cụ ghi.) Thêm công cụ
 * lazada_* mới ⇒ khai vào đây — scripts/check-lazada-pilot.ts (mục 11) đỏ nếu danh sách lệch bộ LAZADA_TOOLS.
 */
export const TOOL_LAZADA_PILOT: readonly string[] = ['lazada_shop_info', 'lazada_review_skus', 'lazada_suggest_price', 'lazada_update_price']

/** Công cụ AI mà người đang hỏi KHÔNG được dùng. Đọc quyền hỏng ⇒ coi như không có (chặn, không lộ). */
export async function toolAiBiChan(req: AuthRequest): Promise<Set<string>> {
    // Mỗi bộ khoá chỉ hỏi CSDL một lần, TUẦN TỰ (pool prod 1 kết nối — đừng Promise.all)
    const theoBo = new Map<string, boolean>()
    const biChan = new Set<string>()
    for (const [ten, khoa] of Object.entries(QUYEN_TOOL_AI)) {
        const k = khoa.join('|')
        if (!theoBo.has(k)) theoBo.set(k, await coQuyen(req, ...khoa))
        if (!theoBo.get(k)) biChan.add(ten)
    }
    // Nhân viên chi nhánh phụ không đọc hộ được số cả cửa hàng (xem TOOL_SO_CA_CUA_HANG)
    if (biGioiHanChiNhanh(req)) for (const ten of TOOL_SO_CA_CUA_HANG) biChan.add(ten)
    // Quản giá Lazada theo đúng cửa XEM của trang Lazada Pilot (xem TOOL_LAZADA_PILOT) — đọc quyền hỏng cũng chặn
    if (await lyDoKhongXemPilot(req, 'Lazada Pilot', true)) for (const ten of TOOL_LAZADA_PILOT) biChan.add(ten)
    return biChan
}
