/**
 * LỊCH CA — đọc thân POST/PUT /api/schedule(s), quy NGÀY LỊCH, khuôn trả về. 01/12/2026.
 *
 * Sự cố (soát phần Nhân sự 01/12/2026): trang Lịch ca web và màn Lịch ca Android KHÔNG lưu được ca nào.
 *  - zod CreateScheduleSchema đòi `employeeId`/`shiftType`/`note`, còn route đọc `userId`/`userName`/`shift`/`notes`.
 *    Middleware validate() gán req.body = kết quả zod ⇒ trường route cần bị CẮT SẠCH ⇒ web luôn 400
 *    "Employee, date and shift required"; Android gửi `employeeId: null` (encodeDefaults) ⇒ zod 400 ngay.
 *  - PUT: zod cắt `shift` ⇒ bấm đổi ca báo "Đã cập nhật!" mà CSDL không đổi gì.
 *  - GET trả `userId`/`userName` nhưng web xếp ô theo `employeeId` ⇒ lưới tuần trống trơn.
 *
 * Luật:
 *  - Nhận CẢ hai bộ tên: userId|employeeId, userName|employeeName, shift|shiftType, notes|note.
 *  - Ngày là NGÀY LỊCH VN. Lưu ở 00:00 UTC của chính ngày đó: web (`date.split('T')[0]`) và Android
 *    (`date.take(10)`) đều đọc 10 ký tự đầu của chuỗi ISO. Lưu 00:00 giờ VN thì 10 ký tự đầu là HÔM TRƯỚC.
 *  - Tra một ngày theo khoảng [00:00 VN, 00:00 VN hôm sau) — bắt cả dòng cũ lưu kiểu khác.
 *  - Ghi chú `null` (Android gửi mặc định) = KHÔNG đổi; chuỗi rỗng = xoá ghi chú.
 *  - Ca / ngày gửi mà hỏng ⇒ báo lỗi, không đoán.
 */

export const CA_HOP_LE = ['morning', 'afternoon', 'evening', 'night', 'off', 'full', 'custom'] as const
export const TRANG_THAI_LICH = ['scheduled', 'confirmed', 'absent', 'late'] as const

const VN_MS = 7 * 3600_000
const NGAY_MS = 86400_000

/** 'YYYY-MM-DD' của ngày VN chứa thời điểm t (VN không đổi giờ mùa hè ⇒ lệch cố định +7). */
export function ngayVN(t: Date): string {
    return new Date(t.getTime() + VN_MS).toISOString().slice(0, 10)
}

/** Đọc một ngày lịch: 'YYYY-MM-DD' ⇒ chính ngày đó; chuỗi ISO có giờ ⇒ ngày VN của thời điểm đó. Hỏng ⇒ null. */
export function docNgayLich(v: unknown): string | null {
    if (v instanceof Date) return isNaN(v.getTime()) ? null : ngayVN(v)
    if (typeof v !== 'string') return null
    const s = v.trim()
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        const d = new Date(s + 'T00:00:00Z')
        // '2026-02-30' ⇒ JS tự lăn sang 02/03 — coi là hỏng chứ không lặng lẽ đổi ngày
        return isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : s
    }
    if (!/^\d{4}-\d{2}-\d{2}T/.test(s)) return null
    const d = new Date(s)
    return isNaN(d.getTime()) ? null : ngayVN(d)
}

/** Mốc LƯU của một ngày lịch: 00:00 UTC của ngày đó (10 ký tự đầu ISO = đúng ngày). */
export const mocLuuNgay = (ngay: string): Date => new Date(ngay + 'T00:00:00Z')

/** Khoảng tra MỘT ngày lịch VN: [00:00 VN, 00:00 VN hôm sau). */
export function khoangNgayVN(ngay: string): { gte: Date; lt: Date } {
    const dau = new Date(mocLuuNgay(ngay).getTime() - VN_MS)
    return { gte: dau, lt: new Date(dau.getTime() + NGAY_MS) }
}

/** Khoảng tra từ ngày `tu` tới HẾT ngày `den` (đều là ngày lịch VN). */
export function khoangNhieuNgayVN(tu: string, den: string): { gte: Date; lt: Date } {
    return { gte: khoangNgayVN(tu).gte, lt: khoangNgayVN(den).lt }
}

/** Cộng `n` ngày vào ngày lịch 'YYYY-MM-DD'. */
export function congNgay(ngay: string, n: number): string {
    return new Date(mocLuuNgay(ngay).getTime() + n * NGAY_MS).toISOString().slice(0, 10)
}

export type ThanLichCa = {
    userId?: string
    userName?: string
    ngay?: string
    shift?: string
    notes?: string | null
    status?: string
}

/** Thân POST (tao = true: bắt buộc người + ngày + ca) hoặc PUT (chỉ những gì gửi lên). */
export function docThanLichCa(body: unknown, tao: boolean): ThanLichCa | { loi: string } {
    const x: any = body && typeof body === 'object' ? body : {}
    const out: ThanLichCa = {}

    const uid = x.userId ?? x.employeeId
    if (typeof uid === 'string' && uid.trim()) out.userId = uid.trim().slice(0, 100)

    const ten = x.userName ?? x.employeeName
    if (typeof ten === 'string' && ten.trim()) out.userName = ten.trim().slice(0, 200)

    if (x.date !== undefined && x.date !== null && x.date !== '') {
        const n = docNgayLich(x.date)
        if (!n) return { loi: `Ngày không hợp lệ: "${String(x.date).slice(0, 30)}" — dùng YYYY-MM-DD` }
        out.ngay = n
    }

    const ca = x.shift ?? x.shiftType
    if (ca !== undefined && ca !== null && ca !== '') {
        const tho = String(ca).trim().toLowerCase()
        // App Android ≤ 1.0.58 gửi «Cả ngày» là 'fullday' — cùng nghĩa 'full' (01/12/2026)
        const c = tho === 'fullday' ? 'full' : tho
        if (!(CA_HOP_LE as readonly string[]).includes(c)) {
            return { loi: `Ca không hợp lệ: "${String(ca).slice(0, 20)}" — dùng một trong: ${CA_HOP_LE.join(', ')}` }
        }
        out.shift = c
    }

    const gc = x.notes !== undefined ? x.notes : x.note
    if (typeof gc === 'string') out.notes = gc.trim() ? gc.trim().slice(0, 500) : null

    if (x.status !== undefined && x.status !== null && x.status !== '') {
        const st = String(x.status).trim().toLowerCase()
        if (!(TRANG_THAI_LICH as readonly string[]).includes(st)) {
            return { loi: `Trạng thái không hợp lệ: "${String(x.status).slice(0, 20)}" — dùng một trong: ${TRANG_THAI_LICH.join(', ')}` }
        }
        out.status = st
    }

    if (tao) {
        if (!out.userId && !out.userName) return { loi: 'Chưa chọn nhân viên' }
        if (!out.ngay) return { loi: 'Thiếu ngày (YYYY-MM-DD)' }
        if (!out.shift) return { loi: 'Thiếu ca làm' }
    }
    return out
}

export const laLoiLichCa = (x: unknown): x is { loi: string } =>
    !!x && typeof x === 'object' && 'loi' in (x as object)

/**
 * Khuôn trả về: thêm employeeId/employeeName (tên web + Android đọc) và đưa `date` về 00:00 UTC của NGÀY LỊCH VN
 * — dòng cũ lưu 00:00 giờ VN (17:00 UTC hôm trước) cũng hiện đúng ô.
 */
export function khuonLichCa<T extends { userId: string | null; userName: string; date: Date | string }>(r: T) {
    const d = r.date instanceof Date ? r.date : new Date(r.date)
    const ngay = isNaN(d.getTime()) ? null : ngayVN(d)
    return {
        ...r,
        date: ngay ? mocLuuNgay(ngay).toISOString() : r.date,
        ngay,
        employeeId: r.userId,
        employeeName: r.userName,
    }
}

/**
 * Chép lịch tuần: mỗi dòng nguồn (ngày trong [tuanNguon, +7)) ⇒ cùng thứ ở tuần đích. Người đã có lịch ngày đó
 * ở tuần đích thì GIỮ NGUYÊN (không đè tay người xếp). Dòng không gắn nhân viên (userId rỗng) bỏ qua — không
 * biết là ai thì không chép được "một người một ngày một dòng".
 */
export function keHoachChepTuan(
    nguon: Array<{ userId: string | null; userName: string; date: Date | string; shift: string; notes: string | null }>,
    daCo: Array<{ userId: string | null; date: Date | string }>,
    tuanNguon: string,
    tuanDich: string,
) {
    const lech = Math.round((mocLuuNgay(tuanDich).getTime() - mocLuuNgay(tuanNguon).getTime()) / NGAY_MS)
    const khoa = (uid: string, ngay: string) => `${uid}|${ngay}`
    const coSan = new Set(
        daCo.filter(r => r.userId).map(r => khoa(String(r.userId), ngayVN(r.date instanceof Date ? r.date : new Date(r.date)))),
    )
    const tao: Array<{ userId: string; userName: string; ngay: string; shift: string; notes: string | null }> = []
    let boQuaDaCo = 0, boQuaKhongNguoi = 0
    for (const r of nguon) {
        if (!r.userId) { boQuaKhongNguoi++; continue }
        const ngayNguon = ngayVN(r.date instanceof Date ? r.date : new Date(r.date))
        const ngayDich = congNgay(ngayNguon, lech)
        const k = khoa(r.userId, ngayDich)
        if (coSan.has(k)) { boQuaDaCo++; continue }
        coSan.add(k)
        tao.push({ userId: r.userId, userName: r.userName, ngay: ngayDich, shift: r.shift, notes: r.notes })
    }
    return { tao, boQuaDaCo, boQuaKhongNguoi }
}
