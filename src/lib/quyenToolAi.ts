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
}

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
    return biChan
}
