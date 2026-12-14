/* ═══════════════════════════════════════════════════════════════════════════════
 *  TÍNH NĂNG THEO CỬA HÀNG — công tắc bật/tắt từng mục menu cho từng cửa hàng (14/12/2026)
 *
 *  Chủ shop: «update phần admin đi, có thể chỉnh được cửa hàng nào xài tính năng gì».
 *  Trước đó chỉ có gói (retail/wholesale/full — cả 12 cửa hàng đều «full») + tiện ích (Store.addOns),
 *  còn thẻ «Routes» ở kengi.vn/admin lưu bật/tắt vào localStorage của CHÍNH trình duyệt quản trị —
 *  không cửa hàng nào chịu ảnh hưởng.
 *
 *  Ý nghĩa một công tắc (khoá = đường dẫn mục menu web, đã bỏ ?query, vd '/dashboard-quotations'):
 *    - trong `tat` ⇒ ÉP TẮT: web ẩn menu + chặn mở trang; với các tính năng ở CHAN_API, máy chủ trả 403
 *      luôn (chặn cả app Android / máy tính / khoá API — không chỉ che mắt trên web);
 *    - trong `bat` ⇒ ÉP BẬT: web hiện dù gói/tiện ích không có;
 *    - không có ⇒ theo gói + tiện ích như cũ (tính ở FE — lib/stores/moduleStore.ts).
 *
 *  LƯU Ở ĐÂU: bảng registry RIÊNG "public"."StoreTinhNang", tạo LƯỜI ở lần quản trị lưu đầu tiên. Cố ý KHÔNG
 *  thêm cột vào model Store: client Prisma sinh lại lúc build sẽ SELECT cột mới trong MỌI truy vấn Store không
 *  `select` (đăng nhập tra cửa hàng theo mã!) ⇒ từ lúc deploy tới lúc ai đó chạy /admin/migrate là P2022, không
 *  cửa hàng nào đăng nhập được. Bảng riêng đọc bằng SQL thô thì chưa có bảng = chưa ai tắt gì — đúng nghĩa đen.
 *
 *  CHAN_API — chỉ những tính năng có API RIÊNG. Soát 14/12/2026 bằng đồ thị import của FE (lời gọi API ⇒ mọi
 *  trang dùng được nó, kể cả qua hook) + ApiInterfaces.kt của Android: tiền tố nào chỉ phục vụ đúng tính năng
 *  đó mới được chặn. CỐ Ý KHÔNG chặn (dùng chéo — chặn là gãy chỗ khác):
 *    /api/payroll (4 trang: Lương, Lương kế toán, Kế toán lương, Báo cáo thuế), /api/attendance (ca làm việc ở
 *    POS), /api/packing-logs + /api/damaged-warehouse (trạm đóng/nhận hàng hoàn trên Android), /api/meinvoice
 *    (gửi HĐ vào nhóm Zalo), /api/sales-tracking (check-in khách trên Android), /api/mailbox + /api/ebanking
 *    (hộp thư ↔ nhập hàng ↔ ngân hàng), /api/storage, /api/vehicles, /api/warranties (layout dùng).
 *  Thêm tiền tố vào đây thì phải soát lại đúng như vậy — chặn nhầm một API dùng chung là gãy POS của cửa hàng.
 *
 *  ĐỌC HỎNG ⇒ CHO QUA (khác Pilot ở lib/tienIchCuaHang — Pilot tốn tiền/AI nên chặn khi không chắc): công tắc
 *  này canh trang nghiệp vụ hằng ngày, chặn nhầm cả cửa hàng chỉ vì registry chập chờn còn tệ hơn để lọt vài
 *  lượt. Có đệm cũ thì dùng đệm cũ. Bộ kiểm: scripts/check-tinh-nang-cua-hang.ts.
 * ═══════════════════════════════════════════════════════════════════════════════ */
import { registryPrisma } from './prisma'

export const BANG_TINH_NANG = `"public"."StoreTinhNang"`

/** Không bao giờ tắt được: trang về khi bị chặn (/dashboard) và nơi cửa hàng tự cấu hình (/dashboard-settings).
 *  Tắt /dashboard thì trang chặn đẩy người dùng về /dashboard rồi lại bị đẩy đi — vòng lặp. */
export const LUON_BAT: readonly string[] = ['/dashboard', '/dashboard-settings']

/** Trần số khoá mỗi danh sách — menu hiện ~95 mục; trần để chặn thân yêu cầu rác, không phải giới hạn nghiệp vụ. */
export const TOI_DA_KHOA = 300

export type ChanApi = { khoa: string; ten: string; tienTo: readonly string[] }

export const CHAN_API: readonly ChanApi[] = [
    { khoa: '/dashboard-quotations', ten: 'Báo giá', tienTo: ['/api/quotations'] },
    { khoa: '/dashboard-loyalty', ten: 'Tích điểm', tienTo: ['/api/loyalty'] },
    { khoa: '/dashboard-purchase-orders', ten: 'Đặt hàng NCC', tienTo: ['/api/purchase-orders'] },
    /* Android gọi /api/schedule (số ít), web gọi /api/schedules — cùng một router */
    { khoa: '/dashboard-schedule', ten: 'Lịch ca', tienTo: ['/api/schedule', '/api/schedules'] },
    { khoa: '/dashboard-fixed-assets', ten: 'Tài sản cố định', tienTo: ['/api/fixed-assets'] },
    { khoa: '/dashboard-ccdc', ten: 'Công cụ dụng cụ', tienTo: ['/api/ccdc'] },
    { khoa: '/p-sign', ten: 'P-Sign · Ký số', tienTo: ['/api/p-sign'] },
    { khoa: '/dashboard-misa', ten: 'Đẩy HĐ sang MISA', tienTo: ['/api/misa-day'] },
    { khoa: '/dashboard-announcements', ten: 'Thông báo nội bộ', tienTo: ['/api/announcements'] },
    { khoa: '/dashboard-product-info', ten: 'Thông tin sản phẩm', tienTo: ['/api/thong-tin-san-pham'] },
]

export type TinhNang = { tat: string[]; bat: string[] }
export type DongTinhNang = TinhNang & { storeId: string; capNhatLuc: Date | null; capNhatBoi: string | null }
export type CheDo = 'tat' | 'bat' | 'mac-dinh'
export type DoiTinhNang = { khoa: string; che: CheDo }

/** Lỗi do LỆNH sai (trả 400, câu hiện thẳng cho quản trị) — khác lỗi đọc/ghi CSDL (500). */
export class LoiCongTac extends Error {}

/** Client đủ dùng cho lib này — registryPrisma thật, hoặc bản giả trong bộ kiểm. */
type Db = {
    $queryRawUnsafe: (sql: string, ...thamSo: any[]) => Promise<any>
    $executeRawUnsafe: (sql: string, ...thamSo: any[]) => Promise<any>
    $transaction: (fn: (tx: any) => Promise<any>) => Promise<any>
}
const dbMacDinh = registryPrisma as unknown as Db

const MAU_KHOA = /^\/[a-z0-9-]+(\/[a-z0-9-]+)*$/

/** '/Dashboard-Tax-HKD/?tab=s2a' ⇒ '/dashboard-tax-hkd'. Không ra dạng hợp lệ ⇒ null. */
export function chuanHoaKhoa(khoa: unknown): string | null {
    if (typeof khoa !== 'string') return null
    let k = khoa.trim().toLowerCase()
    const cat = k.search(/[?#]/)
    if (cat >= 0) k = k.slice(0, cat)
    k = k.replace(/\/{2,}/g, '/')
    if (k.length > 1 && k.endsWith('/')) k = k.slice(0, -1)
    return k.length <= 100 && MAU_KHOA.test(k) ? k : null
}

/** Cột TEXT chứa mảng JSON ⇒ mảng khoá đã chuẩn hoá, bỏ trùng. Hỏng ⇒ [] (bảng chỉ lib này ghi). */
export function docDanhSach(v: unknown): string[] {
    let a: unknown = v
    if (typeof a === 'string') {
        try { a = JSON.parse(a || '[]') } catch { return [] }
    }
    if (!Array.isArray(a)) return []
    const ra: string[] = []
    for (const x of a) {
        const k = chuanHoaKhoa(x)
        if (k && !ra.includes(k)) ra.push(k)
    }
    return ra
}

// ─── Bảng ────────────────────────────────────────────────────────────────────

/* Nhớ "đã có bảng" theo từng client (bộ kiểm dùng client giả). KHÔNG nhớ "chưa có": quản trị lưu ở bản máy khác
 * thì bản này phải thấy ngay ở lượt đọc kế. */
const daCoBang = new WeakSet<object>()

/** Dò bằng to_regclass — không bao giờ ném 42P01 (client Prisma in "Raw query failed" kể cả khi mình đã bắt lỗi). */
async function coBang(db: Db): Promise<boolean> {
    if (daCoBang.has(db)) return true
    const r: any[] = await db.$queryRawUnsafe(`SELECT to_regclass('${BANG_TINH_NANG}')::text AS t`)
    const co = Boolean(r?.[0]?.t)
    if (co) daCoBang.add(db)
    return co
}

async function damBaoBang(db: Db): Promise<void> {
    if (daCoBang.has(db)) return
    await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS ${BANG_TINH_NANG} (
        "storeId" TEXT PRIMARY KEY,
        "tat" TEXT NOT NULL DEFAULT '[]',
        "bat" TEXT NOT NULL DEFAULT '[]',
        "capNhatLuc" TIMESTAMP(3) NOT NULL DEFAULT now(),
        "capNhatBoi" TEXT
    )`)
    daCoBang.add(db)
}

function dong(r: any): DongTinhNang {
    return {
        storeId: String(r.storeId),
        tat: docDanhSach(r.tat),
        bat: docDanhSach(r.bat),
        capNhatLuc: r.capNhatLuc instanceof Date ? r.capNhatLuc : (r.capNhatLuc ? new Date(r.capNhatLuc) : null),
        capNhatBoi: r.capNhatBoi == null ? null : String(r.capNhatBoi),
    }
}

// ─── Đệm theo cửa hàng ───────────────────────────────────────────────────────
/* 30 giây như lib/storeStatusCache + lib/tienIchCuaHang. Prod không có Redis ⇒ mỗi bản máy đệm riêng: quản trị
 * tắt thì chậm nhất 30 giây sau mọi bản mới chặn. */
const TTL_MS = 30_000
const TOI_DA_DEM = 5000
const dem = new Map<string, { gt: TinhNang; het: number }>()

/** Ghi đệm. Dùng nội bộ, và cho bộ kiểm nạp sẵn (ttl mặc định: không hết hạn). */
export function datDemTinhNang(storeId: string, gt: TinhNang, ttlMs = Number.POSITIVE_INFINITY): void {
    dem.delete(storeId)
    dem.set(storeId, { gt: { tat: [...gt.tat], bat: [...gt.bat] }, het: Date.now() + ttlMs })
    if (dem.size > TOI_DA_DEM) {
        const dau = dem.keys().next().value
        if (dau !== undefined) dem.delete(dau)
    }
}

/** Bỏ đệm — gọi ngay sau khi quản trị đổi công tắc (chỉ có tác dụng trên bản máy nhận lệnh). */
export function xoaDemTinhNang(storeId?: string): void {
    if (storeId) dem.delete(storeId)
    else dem.clear()
}

/** Công tắc của một cửa hàng. Không đọc được VÀ không có đệm cũ ⇒ NÉM — người gọi tự quyết, đừng coi "không đọc
 *  được" là "không tắt gì". Có đệm cũ (đã hết hạn) thì trả đệm cũ: số đúng 30 giây trước tốt hơn không có số. */
export async function docTinhNang(storeId: string, db: Db = dbMacDinh): Promise<TinhNang> {
    const id = String(storeId || '').trim()
    if (!id) throw new Error('không xác định được cửa hàng')
    const bayGio = Date.now()
    const co = dem.get(id)
    if (co && co.het > bayGio) return co.gt
    try {
        let gt: TinhNang = { tat: [], bat: [] }
        if (await coBang(db)) {
            const r: any[] = await db.$queryRawUnsafe(
                `SELECT "storeId", "tat", "bat", "capNhatLuc", "capNhatBoi" FROM ${BANG_TINH_NANG} WHERE "storeId" = $1`, id)
            if (r?.[0]) { const d = dong(r[0]); gt = { tat: d.tat, bat: d.bat } }
        }
        datDemTinhNang(id, gt, TTL_MS)
        return gt
    } catch (e) {
        if (co) return co.gt
        throw e
    }
}

/** Mọi dòng công tắc (trang quản trị). Chưa có bảng ⇒ Map rỗng. Đọc hỏng ⇒ NÉM. */
export async function docTatCaTinhNang(db: Db = dbMacDinh): Promise<Map<string, DongTinhNang>> {
    const ra = new Map<string, DongTinhNang>()
    if (!(await coBang(db))) return ra
    const r: any[] = await db.$queryRawUnsafe(
        `SELECT "storeId", "tat", "bat", "capNhatLuc", "capNhatBoi" FROM ${BANG_TINH_NANG}`)
    for (const x of r || []) { const d = dong(x); ra.set(d.storeId, d) }
    return ra
}

// ─── Ghi (trang quản trị) ────────────────────────────────────────────────────

/** Soát danh sách thay đổi. Trả câu lỗi (tiếng Việt, hiện thẳng cho quản trị) hoặc null nếu hợp lệ. */
export function kiemTraDoi(doi: unknown): string | null {
    if (!Array.isArray(doi) || doi.length === 0) return 'Thiếu danh sách thay đổi (doi: [{ khoa, che }]).'
    if (doi.length > TOI_DA_KHOA) return `Tối đa ${TOI_DA_KHOA} thay đổi mỗi lần.`
    const daGap = new Set<string>()
    for (const d of doi as any[]) {
        const k = chuanHoaKhoa(d?.khoa)
        if (!k) return `Khoá tính năng không hợp lệ: ${JSON.stringify(d?.khoa ?? null).slice(0, 80)}`
        if (d?.che !== 'tat' && d?.che !== 'bat' && d?.che !== 'mac-dinh') return `«${k}»: che phải là tat | bat | mac-dinh.`
        if (d.che === 'tat' && LUON_BAT.includes(k)) return `«${k}» luôn bật — tắt là cửa hàng không còn trang nào để về.`
        if (daGap.has(k)) return `«${k}» xuất hiện hai lần trong cùng một lệnh.`
        daGap.add(k)
    }
    return null
}

/** Áp thay đổi lên công tắc hiện có (hàm thuần — bộ kiểm gọi thẳng). */
export function apDoi(hienCo: TinhNang, doi: DoiTinhNang[]): TinhNang {
    const tat = new Set(hienCo.tat)
    const bat = new Set(hienCo.bat)
    for (const d of doi) {
        const k = chuanHoaKhoa(d.khoa)
        if (!k) continue
        tat.delete(k); bat.delete(k)
        if (d.che === 'tat') tat.add(k)
        else if (d.che === 'bat') bat.add(k)
    }
    return { tat: [...tat].sort(), bat: [...bat].sort() }
}

/** Đổi công tắc của MỘT cửa hàng — áp TỪNG THAY ĐỔI lên dòng đang có trong cùng một giao dịch (khoá dòng), không
 *  ghi đè cả danh sách: hai tab quản trị bấm hai công tắc khác nhau cùng lúc thì giữ được cả hai. */
export async function doiTinhNang(storeId: string, doi: DoiTinhNang[], boi: string, db: Db = dbMacDinh): Promise<DongTinhNang> {
    const loi = kiemTraDoi(doi)
    if (loi) throw new LoiCongTac(loi)
    await damBaoBang(db)
    const kq = await db.$transaction(async (tx: Db) => {
        await tx.$executeRawUnsafe(
            `INSERT INTO ${BANG_TINH_NANG} ("storeId") VALUES ($1) ON CONFLICT ("storeId") DO NOTHING`, storeId)
        const r: any[] = await tx.$queryRawUnsafe(
            `SELECT "storeId", "tat", "bat", "capNhatLuc", "capNhatBoi" FROM ${BANG_TINH_NANG} WHERE "storeId" = $1 FOR UPDATE`, storeId)
        if (!r?.[0]) throw new Error('không đọc lại được dòng công tắc vừa tạo')
        const cu = dong(r[0])
        const moi = apDoi(cu, doi)
        if (moi.tat.length > TOI_DA_KHOA || moi.bat.length > TOI_DA_KHOA) throw new LoiCongTac(`Tối đa ${TOI_DA_KHOA} công tắc mỗi loại.`)
        const ghi: any[] = await tx.$queryRawUnsafe(
            `UPDATE ${BANG_TINH_NANG} SET "tat" = $2, "bat" = $3, "capNhatLuc" = now(), "capNhatBoi" = $4
             WHERE "storeId" = $1 RETURNING "storeId", "tat", "bat", "capNhatLuc", "capNhatBoi"`,
            storeId, JSON.stringify(moi.tat), JSON.stringify(moi.bat), String(boi || '').slice(0, 120) || null)
        if (!ghi?.[0]) throw new Error('không ghi được công tắc')
        return dong(ghi[0])
    })
    xoaDemTinhNang(storeId)
    return kq
}

// ─── Chặn API ────────────────────────────────────────────────────────────────

/** '/API//Quotations/12?x=1' ⇒ '/api/quotations/12' — Express so đường KHÔNG phân biệt hoa thường, nên bộ chặn
 *  cũng không được phân biệt (gửi '/API/QUOTATIONS' là lách qua). */
export function chuanHoaDuong(url: string): string {
    let p = String(url || '')
    const cat = p.search(/[?#]/)
    if (cat >= 0) p = p.slice(0, cat)
    try { p = decodeURIComponent(p) } catch { /* %-mã hỏng: Express cũng không khớp được route ⇒ so nguyên văn */ }
    return p.toLowerCase().replace(/\/{2,}/g, '/')
}

/** Tính năng (ở CHAN_API) mà đường này thuộc về, hoặc null. */
export function tinhNangCuaDuong(url: string): ChanApi | null {
    const p = chuanHoaDuong(url)
    for (const c of CHAN_API) {
        for (const tt of c.tienTo) {
            if (p === tt || p.startsWith(tt + '/')) return c
        }
    }
    return null
}

export type LyDoChanTinhNang = { khoa: string; ten: string; loi: string }

let lanBaoLoiCuoi = 0

/** Gọi trong authMiddleware SAU khi xác thực xong. Không bao giờ ném. Đường không thuộc CHAN_API ⇒ null NGAY,
 *  không đọc gì (mọi request đều qua đây). Quản trị hệ thống (superadmin) không bị chặn. */
export async function lyDoChanTinhNang(
    storeId: string | null | undefined, role: string | null | undefined, url: string, db: Db = dbMacDinh,
): Promise<LyDoChanTinhNang | null> {
    try {
        const c = tinhNangCuaDuong(url)
        if (!c) return null
        if (!storeId || role === 'superadmin') return null
        const tn = await docTinhNang(storeId, db)
        if (!tn.tat.includes(c.khoa)) return null
        return {
            khoa: c.khoa, ten: c.ten,
            loi: `Tính năng «${c.ten}» đang tắt cho cửa hàng này. Liên hệ Kengi để bật lại.`,
        }
    } catch (e: any) {
        // Đọc hỏng ⇒ CHO QUA (xem đầu tệp). Báo log tối đa mỗi phút một lần — request dồn dập thì khỏi ngập log.
        const bayGio = Date.now()
        if (bayGio - lanBaoLoiCuoi > 60_000) {
            lanBaoLoiCuoi = bayGio
            console.error('[TinhNang] không đọc được công tắc tính năng — cho qua:', e?.message || e)
        }
        return null
    }
}
