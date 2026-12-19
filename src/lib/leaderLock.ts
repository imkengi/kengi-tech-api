/**
 * KHOÁ LÃNH ĐẠO cho cron — chỉ MỘT bản Cloud Run được chạy một lượt cron.
 *
 * Vì sao cần: Cloud Run nhân 2–3 bản lúc đông; mỗi bản đều có bộ hẹn giờ
 * riêng nên cùng một việc (quét đơn sàn, watchdog KiotViet, hàng đợi HĐ…)
 * chạy 2–3 lần song song. Mỗi lượt lại mở client tới ĐỦ 9 cửa hàng, mà pool
 * mỗi cửa hàng chỉ 1 kết nối, DB chỉ có 50 slot → đo 7 ngày (12–18/08/2026):
 * kết nối đỉnh 51/50, nền 2 giờ sáng vẫn 36–41 — toàn là cron, không phải khách.
 *
 * Cách làm: SET key NX PX — nguyên tử trên Redis. Ai giành được thì chạy, kẻ
 * khác bỏ qua lượt này (KHÔNG chờ, KHÔNG xếp hàng). TTL = thời gian tối đa
 * hợp lý của một lượt; lượt xong sớm thì trả khoá ngay (chỉ xoá nếu còn là
 * chủ khoá — so token, tránh xoá nhầm khoá của bản khác).
 *
 * KHÔNG CÓ REDIS / REDIS RỚT → trả true (chạy như cũ). Bỏ cron hàng loạt vì
 * Redis hắt hơi là hỏng nghiệp vụ nặng hơn việc chạy trùng.
 */
import Redis from 'ioredis'
import { nenNghiLichNen } from './trangThaiCsdl'
import { ghiViecNen } from './viecNen'

const REDIS_URL = process.env.REDIS_URL || ''
let khoa: Redis | null = null
let redisHong = false

function client(): Redis | null {
    if (!REDIS_URL || redisHong) return null
    if (khoa) return khoa
    try {
        khoa = new Redis(REDIS_URL, {
            maxRetriesPerRequest: 2,
            lazyConnect: true,
            retryStrategy: (n) => (n > 3 ? null : Math.min(n * 200, 2000)),
        })
        khoa.on('error', () => { /* im — fallback ở dưới */ })
        khoa.connect().catch(() => { redisHong = true })
        return khoa
    } catch {
        redisHong = true
        return null
    }
}

// Mỗi tiến trình một danh tính — để chỉ xoá khoá do chính mình giữ
const TOKEN = `${process.env.K_REVISION || 'local'}:${process.pid}:${Math.random().toString(36).slice(2)}`

/* LỊCH NGẮN NGHỈ KHI VỪA MẤT CSDL (17/11/2026) — lý do + số đo ở lib/trangThaiCsdl.ts.
 * Chỉ các lịch nhịp ≤ 10 phút, bỏ một lượt thì lượt sau làm bù, không mất gì. CỐ Ý KHÔNG gồm:
 *  - auto-sync (30'), email-reply (15'): nhịp dài, bỏ một lượt là chậm hẳn một nhịp;
 *  - auto-cleanup, fee-sync: nhịp hàng giờ;
 *  - hoa-don-xml-email: đặt dấu "đã chạy hôm nay" TRƯỚC khi gọi ⇒ bỏ lượt = mất cả ngày. */
const LICH_NGHI_KHI_MAT_CSDL = new Set([
    'hop-thu-webhook', 'flash-sale', 'kiotviet-watchdog', 'ai-agent', 'nhac-bang-chung-tiktok',
    'han-thanh-toan', 'kiotviet-webhook-canh', 'fanpage-reconcile',
])
let lanBaoNghi = 0
let soLuotNghi = 0

/** Lịch `ten` có bỏ lượt này vì vừa mất CSDL (và đang không có request) không. */
export function boLuotViMatCsdl(ten: string, bayGio = Date.now()): boolean {
    if (!LICH_NGHI_KHI_MAT_CSDL.has(ten) || !nenNghiLichNen(bayGio)) return false
    soLuotNghi++
    if (bayGio - lanBaoNghi > 10 * 60_000) {
        lanBaoNghi = bayGio
        console.warn(`[Lịch nền] bỏ lượt '${ten}' — vừa mất kết nối CSDL và bản này không có request (bị cắt CPU); `
            + `lượt sau tự thử lại (đã bỏ ${soLuotNghi} lượt từ lúc khởi động)`)
    }
    return true
}

/**
 * Chạy `viecGoc` nếu giành được khoá `ten` trong `ttlMs`. Trả về true nếu đã chạy.
 * Redis không dùng được → chạy luôn (an toàn nghiệp vụ hơn là bỏ).
 */
export async function chayNeuLanhDao(ten: string, ttlMs: number, viecGoc: () => Promise<void> | void): Promise<boolean> {
    if (boLuotViMatCsdl(ten)) return false
    const viec = () => ghiViecNen(ten, viecGoc)
    const r = client()
    const key = `cron:leader:${ten}`
    if (!r || r.status !== 'ready') {
        await viec()
        return true
    }
    let duoc = false
    try {
        duoc = (await r.set(key, TOKEN, 'PX', Math.max(1000, ttlMs), 'NX')) === 'OK'
    } catch {
        await viec()          // Redis lỗi giữa chừng → coi như không có Redis
        return true
    }
    if (!duoc) return false
    try {
        await viec()
    } finally {
        // Trả khoá sớm nếu vẫn là của mình (compare-and-delete nguyên tử)
        try {
            await r.eval(
                'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end',
                1, key, TOKEN,
            )
        } catch { /* hết TTL tự rơi */ }
    }
    return true
}

/* ─── KHOÁ GIÀNH CHỖ, KHÔNG KÈM VIỆC (13/09/2026) ────────────────────────────
 * Cho việc chạy NỀN lâu hơn một request — vd lượt quét phiếu trả của hộp thư webhook:
 * mỗi kênh chỉ MỘT lượt. Người gọi tự trả khoá bằng traKhoa() khi xong; chết giữa
 * chừng thì khoá tự rơi sau ttlMs. Không có Redis → khoá trong bộ nhớ tiến trình
 * (vẫn chặn được cặp push trùng tới cùng một bản máy — trường hợp hay gặp nhất). */
const khoaTrongMay = new Map<string, number>()

export async function giuKhoa(ten: string, ttlMs: number): Promise<boolean> {
    const key = `lock:${ten}`
    const r = client()
    if (r && r.status === 'ready') {
        try {
            return (await r.set(key, TOKEN, 'PX', Math.max(1000, ttlMs), 'NX')) === 'OK'
        } catch { /* Redis hắt hơi → rơi xuống khoá trong máy */ }
    }
    const nay = Date.now()
    if ((khoaTrongMay.get(key) || 0) > nay) return false
    khoaTrongMay.set(key, nay + ttlMs)
    return true
}

export async function traKhoa(ten: string): Promise<void> {
    const key = `lock:${ten}`
    khoaTrongMay.delete(key)
    const r = client()
    if (!r || r.status !== 'ready') return
    try {
        await r.eval(
            'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end',
            1, key, TOKEN,
        )
    } catch { /* hết TTL tự rơi */ }
}
