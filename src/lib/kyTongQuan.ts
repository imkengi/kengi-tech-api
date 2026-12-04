/**
 * KỲ XEM CỦA TRANG TỔNG QUAN (04/12/2026) — hàm THUẦN, không chạm CSDL (bộ kiểm scripts/check-cua-so-ky.ts).
 *
 * Hai lỗi của bản cũ (getDashboardStats) mà file này sửa:
 *  1. So kỳ ĐANG CHẠY với kỳ trước ĐỦ: ngày 04/12 «Tháng này» (4 ngày) bị so với CẢ tháng 11 ⇒ tăng trưởng luôn
 *     khoảng −85%, đỏ oan suốt nửa đầu tháng; «Hôm nay» lúc 9 giờ sáng so với CẢ ngày hôm qua cũng vậy.
 *     Nay so với CÙNG KỲ: cùng giờ hôm qua, cùng ngày-giờ tháng trước, cùng ngày-giờ năm trước.
 *  2. Mốc tính theo giờ của TIẾN TRÌNH (Dockerfile đặt TZ Việt Nam, máy dev / bộ kiểm có thể khác) ⇒ nay mọi mốc
 *     tính thẳng theo giờ Việt Nam (UTC+7, không có giờ mùa hè), chạy ở múi giờ nào cũng ra cùng một mốc.
 *
 * Cắt kỳ theo NGÀY CHỨNG TỪ: `COALESCE(transactionDate, createdAt)` — phiếu kéo từ KiotViet có `createdAt` là
 * lúc chạy đồng bộ, ngày bán thật nằm ở `transactionDate` (xem lib/soHoKinhDoanh `theoNgayChungTu`). Trang
 * thuế, Dòng tiền và Sơ đồ quy trình đã cắt theo ngày chứng từ; Tổng Quan phải nói cùng một con số.
 */

export type DashboardPeriod = 'today' | '7days' | 'thisMonth' | 'lastMonth' | 'thisYear'

export const NHAN_KY: Record<DashboardPeriod, string> = {
    today: 'Hôm nay',
    '7days': '7 ngày',
    thisMonth: 'Tháng này',
    lastMonth: 'Tháng trước',
    thisYear: 'Năm nay',
}

export const laKyHopLe = (x: unknown): x is DashboardPeriod => typeof x === 'string' && x in NHAN_KY

export interface CuaSoKy {
    key: DashboardPeriod
    nhan: string
    /** đầu kỳ (00:00 giờ VN) */
    tu: Date
    /** CUỐI kỳ (23:59:59.999 giờ VN của ngày cuối) — chứng từ ghi ngày sau giờ hiện tại vẫn thuộc kỳ */
    den: Date
    /** kỳ so sánh: CÙNG ĐỘ DÀI ĐÃ TRÔI (kỳ đang chạy) hoặc kỳ đủ liền trước (Tháng trước) */
    tuTruoc: Date
    denTruoc: Date
    /** chữ cho web: «so với cùng giờ hôm qua» … */
    nhanSoSanh: string
    /** kỳ chưa hết (Hôm nay / 7 ngày / Tháng này / Năm nay) */
    dangChay: boolean
}

const LECH_VN = 7 * 3600_000
const NGAY = 86_400_000

/** Các phần lịch của một mốc theo giờ VN. */
function phanVN(moc: Date) {
    const v = new Date(moc.getTime() + LECH_VN)
    return {
        y: v.getUTCFullYear(), m: v.getUTCMonth(), d: v.getUTCDate(),
        h: v.getUTCHours(), mi: v.getUTCMinutes(), s: v.getUTCSeconds(), ms: v.getUTCMilliseconds(),
    }
}
/** Mốc UTC của một thời điểm lịch VN (tháng 0..11, tháng/ngày tràn được Date.UTC tự quy đổi). */
const mocVN = (y: number, m: number, d: number, h = 0, mi = 0, s = 0, ms = 0) =>
    new Date(Date.UTC(y, m, d, h, mi, s, ms) - LECH_VN)
const soNgayCuaThang = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate()

/** Cùng ngày-giờ của `n` tháng trước (ngày kẹp vào độ dài tháng đích: 31/03 ⇒ 28 hoặc 29/02). */
function luiThang(moc: Date, n: number): Date {
    const p = phanVN(moc)
    const tong = p.y * 12 + p.m - n
    const y = Math.floor(tong / 12), m = tong - y * 12
    return mocVN(y, m, Math.min(p.d, soNgayCuaThang(y, m)), p.h, p.mi, p.s, p.ms)
}

export function cuaSoKy(period: DashboardPeriod, now: Date = new Date()): CuaSoKy {
    const key: DashboardPeriod = laKyHopLe(period) ? period : 'thisMonth'
    const p = phanVN(now)
    const dauHomNay = mocVN(p.y, p.m, p.d)
    const cuoiHomNay = new Date(dauHomNay.getTime() + NGAY - 1)
    const base = { key, nhan: NHAN_KY[key] }
    switch (key) {
        case 'today':
            return {
                ...base, tu: dauHomNay, den: cuoiHomNay,
                tuTruoc: new Date(dauHomNay.getTime() - NGAY), denTruoc: new Date(now.getTime() - NGAY),
                nhanSoSanh: 'cùng giờ hôm qua', dangChay: true,
            }
        case '7days': {
            const tu = new Date(dauHomNay.getTime() - 6 * NGAY)
            return {
                ...base, tu, den: cuoiHomNay,
                tuTruoc: new Date(tu.getTime() - 7 * NGAY), denTruoc: new Date(now.getTime() - 7 * NGAY),
                nhanSoSanh: '7 ngày trước đó (cùng giờ)', dangChay: true,
            }
        }
        case 'lastMonth': {
            const tu = mocVN(p.y, p.m - 1, 1)
            const den = new Date(mocVN(p.y, p.m, 1).getTime() - 1)
            const tuTruoc = mocVN(p.y, p.m - 2, 1)
            return {
                ...base, tu, den, tuTruoc, denTruoc: new Date(tu.getTime() - 1),
                nhanSoSanh: `tháng ${phanVN(tuTruoc).m + 1}`, dangChay: false,
            }
        }
        case 'thisYear': {
            const tu = mocVN(p.y, 0, 1)
            return {
                ...base, tu, den: new Date(mocVN(p.y + 1, 0, 1).getTime() - 1),
                tuTruoc: mocVN(p.y - 1, 0, 1), denTruoc: luiThang(now, 12),
                nhanSoSanh: `cùng kỳ năm ${p.y - 1}`, dangChay: true,
            }
        }
        case 'thisMonth':
        default: {
            const tu = mocVN(p.y, p.m, 1)
            const tuTruoc = mocVN(p.y, p.m - 1, 1)
            // kẹp trước đầu tháng này: phòng hờ — luiThang đã kẹp ngày vào độ dài tháng trước
            const denTruoc = new Date(Math.min(luiThang(now, 1).getTime(), tu.getTime() - 1))
            return {
                ...base, tu, den: new Date(mocVN(p.y, p.m + 1, 1).getTime() - 1), tuTruoc, denTruoc,
                nhanSoSanh: `cùng kỳ tháng ${phanVN(tuTruoc).m + 1}`, dangChay: true,
            }
        }
    }
}

/** % thay đổi; `null` khi kỳ so sánh bằng 0 hoặc âm — «tăng 100%» từ con số 0 là con số vô nghĩa. */
export function phanTramDoi(hienTai: number, truoc: number): number | null {
    if (!(truoc > 0) || !Number.isFinite(hienTai)) return null
    return Math.round(((hienTai - truoc) / truoc) * 1000) / 10
}

/* ─── Mảnh SQL: ngày chứng từ ─────────────────────────────────────────────── */

/** Biểu thức ngày chứng từ của bảng có bí danh `bi`. */
export const NGAY_CHUNG_TU = (bi = 't') => `COALESCE(${bi}."transactionDate", ${bi}."createdAt")`

/**
 * Điều kiện «ngày chứng từ trong [a, b]» viết kiểu OR để Postgres còn dùng chỉ mục transactionDate / createdAt
 * (bọc COALESCE ở WHERE là quét cả bảng). `a`, `b` là chữ SQL: '$1', 'LEAST($1, $3)'…
 */
export const sqlNgayChungTu = (bi: string, a: string, b: string) =>
    `((${bi}."transactionDate" >= ${a} AND ${bi}."transactionDate" <= ${b}) OR (${bi}."transactionDate" IS NULL AND ${bi}."createdAt" >= ${a} AND ${bi}."createdAt" <= ${b}))`

/* ─── Biểu đồ theo kỳ: chia ô giờ / ngày / tháng ─────────────────────────── */

export type DonViDiem = 'gio' | 'ngay' | 'thang'

export const donViDiemCuaKy = (key: DashboardPeriod): DonViDiem =>
    key === 'today' ? 'gio' : key === 'thisYear' ? 'thang' : 'ngay'

/** Biểu thức SQL ra khoá ô (giờ VN): '07' · '2026-12-04' · '2026-12'. */
export function sqlKhoaDiem(donVi: DonViDiem, bi = 't'): string {
    const vn = `(${NGAY_CHUNG_TU(bi)} + interval '7 hours')`
    return donVi === 'gio' ? `to_char(${vn}, 'HH24')` : donVi === 'thang' ? `to_char(${vn}, 'YYYY-MM')` : `to_char(${vn}, 'YYYY-MM-DD')`
}

/**
 * Đủ các ô của kỳ, kể cả ô không bán được gì (không được bỏ trống). Kỳ đang chạy chỉ tới ô HIỆN TẠI — vẽ trước
 * mấy giờ / ngày chưa tới thành cột 0 là nói dối rằng cửa hàng không bán được gì.
 */
export function cacODiem(ky: CuaSoKy, now: Date = new Date()): { khoa: string; nhan: string }[] {
    const donVi = donViDiemCuaKy(ky.key)
    const p = phanVN(now)
    const ra: { khoa: string; nhan: string }[] = []
    const hai = (n: number) => String(n).padStart(2, '0')
    if (donVi === 'gio') {
        for (let h = 0; h <= p.h; h++) ra.push({ khoa: hai(h), nhan: `${h}h` })
        return ra
    }
    if (donVi === 'thang') {
        const y = phanVN(ky.tu).y
        const toi = ky.dangChay ? p.m : 11
        for (let m = 0; m <= toi; m++) ra.push({ khoa: `${y}-${hai(m + 1)}`, nhan: `T${m + 1}` })
        return ra
    }
    const cuoi = ky.dangChay ? Math.min(ky.den.getTime(), now.getTime()) : ky.den.getTime()
    for (let t = ky.tu.getTime(); t <= cuoi; t += NGAY) {
        const q = phanVN(new Date(t))
        ra.push({ khoa: `${q.y}-${hai(q.m + 1)}-${hai(q.d)}`, nhan: `${hai(q.d)}/${hai(q.m + 1)}` })
    }
    return ra
}
