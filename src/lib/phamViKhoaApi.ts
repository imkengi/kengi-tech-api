import { lyDoChanDangNhapTrangThai } from './matKhauDangNhap'

// Phạm vi của API key theo scope — hàm THUẦN cho middleware/auth.ts, routes/auth.ts, livestream.ts (soát ở scripts/check-chatbot-san-pham.ts + check-pham-vi-khoa.ts + check-doi-email.ts).
// 20/10/2026: scope 'chatbot' = khoá nằm trong n8n của chatbot trả lời KHÁCH ⇒ CHỈ được gọi webhook trả lời + tra sản
// phẩm / kênh. KHÔNG gồm /api/chatbot/shops (kho kiến thức — thứ chatbot nói với khách): lộ khoá cũng không sửa được.
const DUONG_KHOA_CHATBOT = /^\/api\/chatbot\/(webhook|san-pham|kenh)\/?$/
/** 28/12/2026: scope 'ban-hang' = khoá cho AI NGOÀI (Claude, Codex…) bán hàng trên sàn ⇒ CHỈ gọi được cửa MCP bán hàng. Danh sách
 *  công cụ ở đó cố định (routes/mcpBanHang.ts): không sổ sách, lương, thuế, tài khoản, khoá API. Khoá write/admin thì gọi được mọi
 *  đường và còn đúc được khoá khác ⇒ không đưa cho AI ngoài. */
const DUONG_KHOA_BAN_HANG = /^\/api\/mcp\/ban-hang\/?$/
export const laKhoaBanHang = (scopes: unknown) => String(scopes ?? '').trim().toLowerCase() === 'ban-hang'

/** MÃ KẾT NỐI một dòng «<mã cửa hàng>~<khoá>» (29/12/2026): Claude trên web / điện thoại chỉ gửi sẵn được tiêu đề chuẩn (authorization,
 *  x-api-key), x-store-code phải xin duyệt ⇒ gộp mã cửa hàng vào trước khoá. Chỉ cửa MCP bán hàng nhận dạng này (routes/mcpBanHang),
 *  tách xong vẫn đi đúng đường kiểm khoá cũ — không phải một cách đăng nhập mới. */
export const gopMaKetNoi = (maCuaHang: string, khoa: string) => `${encodeURIComponent(maCuaHang).replace(/~/g, '%7E')}~${khoa}`
export function tachMaKetNoi(xApiKey: unknown, authorization: unknown): { maCuaHang: string; khoa: string } | null {
    for (const tho of [xApiKey, authorization]) {
        const m = /^(?:Bearer\s+)?([A-Za-z0-9_.!*'()%-]{1,200})~(ak_[A-Za-z0-9]+\.[A-Za-z0-9]+)$/i.exec(String(tho ?? '').trim())
        if (!m) continue
        try { return { maCuaHang: decodeURIComponent(m[1]!), khoa: m[2]! } } catch { return null }
    }
    return null
}

/** 29/12/2026: khoá sống theo NGƯỜI TẠO — tài khoản bị khoá / đã «Nghỉ việc» thì khoá của họ hết dùng, đúng luật đăng nhập. Trước đây
 *  chỉ POST /auth/token soát isLocked; gọi thẳng bằng x-api-key thì khoá của người đã nghỉ vẫn vào được. null = cho qua. */
export function lyDoChanChuKhoa(chu: { isLocked?: boolean | null; employeeStatus?: string | null } | null | undefined): string | null {
    if (chu && !lyDoChanDangNhapTrangThai(chu)) return null
    return 'Khoá API này do một tài khoản đã bị khoá hoặc đã nghỉ việc tạo nên không dùng được nữa. Nhờ chủ cửa hàng tạo khoá mới ở Hệ Thống → Cài Đặt → API & Webhook.'
}

/** Lý do chặn (chuỗi) khi khoá KHÔNG được gọi đường này; null = cho qua (scope khác tự kiểm ghi/đọc ở authMiddleware). */
export function lyDoChanKhoa(scopes: unknown, url: unknown): string | null {
    const scope = String(scopes ?? '').trim().toLowerCase()
    const duong = String(url ?? '').split('?')[0]
    if (scope === 'chatbot' && !DUONG_KHOA_CHATBOT.test(duong)) return 'Khoá API chatbot chỉ dùng được cho /api/chatbot/webhook, /san-pham, /kenh'
    if (laKhoaBanHang(scope) && !DUONG_KHOA_BAN_HANG.test(duong)) return 'Khoá API «AI bán hàng» chỉ dùng được cho /api/mcp/ban-hang'
    return null
}

/**
 * Luật GHI theo scope khoá — MỘT chỗ cho cả nhánh X-API-Key lẫn JWT đổi từ khoá ở /auth/token.
 * Khoá chỉ-đọc (scope không chứa admin / write / *; rỗng = 'read') KHÔNG được POST/PUT/PATCH/DELETE.
 * Trừ /api/mcp: JSON-RPC nên LUÔN POST kể cả khi chỉ đọc; quyền ghi ở đó do chính mcp.ts kiểm theo
 * cờ tool.write + scope — chặn ở đây thì khoá chỉ-đọc không gọi được tool nào (đo thật 15/08).
 * Trừ khoá 'chatbot' POST /api/chatbot/webhook: n8n chuyển tin nhắn khách để kengi.vn soạn câu trả lời — việc CHÍNH của
 * khoá này, mà handler chỉ đọc (agent scopes 'read', 2 công cụ tra cứu). Thiếu lối này thì webhook 403 với chính khoá đó.
 * Trừ POST /api/packing-logs/kiem-goi (01/12/2026): n8n chuyển nguyên tin nhóm Zalo để hỏi mã vận đơn đã gói chưa. Handler
 * CHỈ ĐỌC (check-kiem-goi-van-don soát cả lõi lẫn handler không ghi). Đi POST để chữ của tin không nằm trong URL, vì log
 * Cloud Run ghi cả URL. Có lối này thì khoá chỉ-đọc là đủ cho n8n, không phải đưa khoá admin vào.
 * Trừ POST /api/shopee-mii/dien-ton-kho (16/12/2026): lệnh /tonkho trong nhóm Zalo — n8n điền «NCC đề xuất số lượng» tệp
 * Shopee MII bằng tồn kho. KHÔNG ghi gì vào CSDL Kengi (check-ton-kho-mii soát: prisma giả, ghi là nổ); việc duy nhất là chép
 * số tồn (thứ khoá đọc vốn đọc được) sang tệp của Shopee bằng quyền Drive của cửa hàng. Khoá ghi/admin còn ĐÚC được khoá
 * khác ⇒ không đưa vào n8n. Mọi tuyến /api/shopee-mii khác vẫn chặn khoá chỉ-đọc như cũ.
 * Trừ /api/mcp/ban-hang (28/12/2026): cùng lý do với /api/mcp — JSON-RPC luôn POST, quyền ghi do cửa đó kiểm theo tool.write.
 * Trả lý do chặn hoặc null = cho qua.
 */
export function lyDoChanGhi(scopes: unknown, method: unknown, url: unknown): string | null {
    if (/admin|write|\*/i.test(String(scopes || 'read'))) return null
    if (['GET', 'HEAD', 'OPTIONS'].includes(String(method ?? ''))) return null
    const duong = String(url ?? '').split('?')[0]
    if (/^\/api\/mcp(\/ban-hang)?\/?$/.test(duong)) return null
    if (method === 'POST' && /^\/api\/packing-logs\/kiem-goi\/?$/.test(duong)) return null
    if (method === 'POST' && /^\/api\/shopee-mii\/dien-ton-kho\/?$/.test(duong)) return null
    if (String(scopes ?? '').trim().toLowerCase() === 'chatbot' && method === 'POST' && /^\/api\/chatbot\/webhook\/?$/.test(duong)) return null
    return 'API key chỉ có quyền đọc — không thể ghi/sửa/xóa (scope=read)'
}

/**
 * JWT đổi từ API key ở POST /api/auth/token mang claim `apiKeyScopes` (20/10/2026). Trước đó JWT ấy KHÔNG mang scope
 * ⇒ khoá 'read' chỉ cần đổi token là có JWT toàn quyền người tạo khoá (ghi / sửa / xoá được hết).
 * Có claim ⇒ áp đúng luật của nhánh X-API-Key (phạm vi đường + chặn ghi). Không có claim = JWT đăng nhập thường ⇒ null
 * (phân quyền theo vai trò lo). Có mặt claim là đủ — giá trị rỗng / null vẫn bị coi là 'read', không phải toàn quyền.
 */
export function lyDoChanJwtKhoa(payload: unknown, method: unknown, url: unknown): string | null {
    if (!payload || typeof payload !== 'object' || !('apiKeyScopes' in payload)) return null
    const scopes = (payload as { apiKeyScopes?: unknown }).apiKeyScopes
    return lyDoChanKhoa(scopes, url) ?? lyDoChanGhi(scopes, method, url)
}

/**
 * ĐÚC PHIÊN từ một request đã xác thực — chỉ cho người đăng nhập, KHÔNG cho API key (20/10/2026).
 * POST /auth/switch-branch gọi createTokenPair ⇒ access token + refresh token 90 ngày LƯU CSDL, đổi vòng mãi qua /auth/refresh;
 * GET /livestream/session-token ⇒ studio token 12h (token gốc của khoá chỉ sống 1h). Phiên mới KHÔNG mang scope khoá (bản ghi
 * refresh token không có chỗ chứa claim) và sống tiếp sau khi khoá bị thu hồi / hết hạn ⇒ khoá write/admin lộ ra thì thu hồi
 * khoá vẫn còn phiên. "Đi bằng khoá" = cờ viaApiKey (authMiddleware gắn cho CẢ X-API-Key lẫn JWT đổi từ khoá) HOẶC payload
 * có claim apiKeyScopes (chỗ tự jwt.verify, không qua authMiddleware — livestream). Log 30 ngày (đo 20/10): không tích hợp nào
 * gọi hai đường này bằng khoá — switch-branch 0 lượt, session-token chỉ trình duyệt. Trả lý do chặn hoặc null = cho qua.
 */
export function lyDoChanDucPhien(viaApiKey: unknown, payload: unknown, goiY: string): string | null {
    if (!diBangKhoaApi(viaApiKey, payload)) return null
    return `Khoá API không đúc được phiên đăng nhập mới (phiên ấy không mang phạm vi của khoá và vẫn sống sau khi thu hồi khoá) — ${goiY}`
}

/** Request này đi bằng khoá API? Cờ viaApiKey (authMiddleware gắn cho CẢ X-API-Key lẫn JWT đổi từ khoá) HOẶC payload có claim
 *  apiKeyScopes (chỗ tự jwt.verify, không qua authMiddleware). Một chỗ cho lyDoChanDucPhien + lyDoChanDoiThongTinDangNhap. */
export function diBangKhoaApi(viaApiKey: unknown, payload: unknown): boolean {
    return !!viaApiKey || (!!payload && typeof payload === 'object' && 'apiKeyScopes' in payload)
}

/**
 * ĐỔI THÔNG TIN ĐĂNG NHẬP của tài khoản (email…) — chỉ người đăng nhập, KHÔNG cho API key (09/11/2026, PUT /auth/update-email).
 * Email là chìa khoá khôi phục: "Quên mật khẩu" gửi OTP về email, đăng nhập Google lấy danh tính từ email trong token Google
 * (không so mật khẩu), cổng OTP 2FA ở /login cũng gửi mã về email ⇒ đổi được email chủ tài khoản là chiếm hẳn tài khoản, vượt
 * cả 2FA, và quyền ấy sống tiếp sau khi thu hồi khoá. Đòi mật khẩu ở tuyến chưa đủ: khoá API vốn đi KHÔNG qua 2FA, nên khoá lộ
 * + mật khẩu lộ (dùng lại ở nơi khác) vẫn chiếm được tài khoản qua tuyến đổi email dù đăng nhập thẳng bị 2FA chặn.
 * Log 30 ngày (đo 20/10): 0 lượt tới update-email. Trả lý do chặn hoặc null = cho qua.
 */
export function lyDoChanDoiThongTinDangNhap(viaApiKey: unknown, payload: unknown, goiY: string): string | null {
    if (!diBangKhoaApi(viaApiKey, payload)) return null
    return `Khoá API không đổi được thông tin đăng nhập của tài khoản (đổi email là chiếm được tài khoản qua "Quên mật khẩu" / đăng nhập Google) — ${goiY}`
}

/**
 * QUẢN LÝ TÀI KHOẢN ĐĂNG NHẬP (02/12/2026) — tạo tài khoản; đổi email / mật khẩu / tên đăng nhập / vai trò / quyền /
 * trạng thái; khoá, mở, xoá tài khoản; bật, tắt 2FA: chỉ NGƯỜI đăng nhập kengi.vn, KHÔNG cho khoá API (X-API-Key hay
 * JWT đổi từ khoá). Trước ngày này khoá "API Secret" (vai trò admin) đặt được mật khẩu / email của CHÍNH CHỦ qua
 * PUT /auth/users/:id, PUT /employees/:id/reset-password (trả luôn mật khẩu mới), PUT /employees/:id; tạo được tài khoản
 * admin mới (POST /auth/register, POST /employees); gài hạt TOTP của mình (setup-2fa + confirm-2fa) để khoá chủ ở ngoài;
 * tắt 2FA bằng khoá + mật khẩu lộ. Mọi quyền đó SỐNG TIẾP sau khi thu hồi khoá. Log Cloud Run 30 ngày (đo 02/12/2026):
 * 0 lượt ghi tới các tuyến này, bằng khoá hay bằng tay ⇒ chặn không làm gãy máy nào. `viec` = cụm động từ, vd
 * "tạo được tài khoản đăng nhập". Trả lý do chặn hoặc null = cho qua. Soát ở scripts/check-khoa-quan-ly-tai-khoan.ts.
 */
export function lyDoChanQuanLyTaiKhoan(viaApiKey: unknown, payload: unknown, viec: string): string | null {
    if (!diBangKhoaApi(viaApiKey, payload)) return null
    return `Khoá API không ${viec} — việc này phải đăng nhập kengi.vn bằng tài khoản, để ai cầm được khoá cũng không chiếm được tài khoản`
}

/** Những trường trong `truong` có mặt trong thân request. Chỉ undefined / null mới là "không đụng": chuỗi rỗng VẪN tính, vì
 *  vài tuyến ghi thẳng '' (PUT /auth/users/:id đặt email = '' là khoá chủ khỏi ô đăng nhập). */
export function truongCoMat(than: unknown, truong: readonly string[]): string[] {
    if (!than || typeof than !== 'object') return []
    return truong.filter(k => {
        const v = (than as Record<string, unknown>)[k]
        return v !== undefined && v !== null
    })
}

/**
 * Khoá này có được đổi lấy JWT ở POST /api/auth/token không? Nay JWT ở đó mang scope (apiKeyScopes) nhưng không phải
 * mọi chỗ nhận JWT đều chạy qua authMiddleware (websocket, livestream…) ⇒ khoá chatbot vẫn KHÔNG cho đổi: nó không có
 * lý do gì cần token. 'ban-hang' cũng vậy (28/12/2026): AI ngoài chỉ cần gửi khoá ở tiêu đề. Các scope khác đổi được, quyền ghi
 * bị giới hạn theo lyDoChanJwtKhoa.
 */
export function khoaDoiDuocToken(scopes: unknown): boolean {
    return String(scopes ?? '').trim().toLowerCase() !== 'chatbot' && !laKhoaBanHang(scopes)
}
