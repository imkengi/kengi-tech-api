import type { Request } from 'express'

/* ═══ IP của người gọi — MỘT chỗ lấy cho mọi nơi ghi nhật ký hoặc đặt trần theo IP ═══════════════════════════════════
 *
 * app đặt `trust proxy` 1 (src/index.ts) ⇒ req.ip = địa chỉ Google Front End của Cloud Run nhận kết nối, tức phần tử
 * CUỐI của X-Forwarded-For (GFE nối IP thật vào cuối, không xoá phần người gọi tự gửi). Phần tử ĐẦU của header đó là thứ
 * người gọi điền tuỳ ý ⇒ không dùng để ghi nhật ký, càng không dùng làm khoá đếm trần (đổi header mỗi lượt là vượt trần).
 *
 * Đo prod 05/12/2026:
 *   - gửi X-Forwarded-For giả tới api.kengi.vn: bộ đếm rate-limit (khoá theo req.ip) vẫn trừ chung một bộ với lượt
 *     không gửi header (6/6 lượt) ⇒ req.ip không giả được;
 *   - trang Tarot (studio.kengi.vn) gọi thẳng api.kengi.vn từ trình duyệt — 30 ngày: 408 lượt, 151 IP, toàn trình duyệt,
 *     không qua máy chủ trung gian ⇒ dùng req.ip không gộp nhiều khách vào một IP.
 * Nếu sau này đặt proxy/CDN của mình TRƯỚC Cloud Run thì phải tăng `trust proxy` theo số tầng, đừng quay lại đọc header.
 * Bộ soát: scripts/check-ip-nguoi-goi.ts (cấm đọc header IP tự khai trong src).
 */
export function ipNguoiGoi(req: Pick<Request, 'ip' | 'socket'>, toiDa = 64): string | null {
    const ip = req.ip || req.socket?.remoteAddress || ''
    return ip ? ip.slice(0, toiDa) : null
}
