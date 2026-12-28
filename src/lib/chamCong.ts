/**
 * Giờ VÀO / RA của bản ghi chấm công — thân POST /api/attendance (và giờ ra của PUT /api/attendance/:id). 10/11/2026.
 *
 * Sự cố: route chỉ đọc { userId, userName, role, date, note } rồi đặt checkIn = LÚC GỬI, không có checkOut. Trong khi
 * "Chốt ca" của POS web (features/pos/components/CloseShiftModal.tsx) gửi checkIn = đầu ca, checkOut = lúc chốt — và
 * trang Tài liệu API cũng ghi POST nhận checkin/checkout. Mọi bản ghi ca POS vì thế mang giờ vào = giờ CHỐT ca, không
 * có giờ ra (ca dài 0 phút) — chủ shop xem trang Chấm công thấy nhân viên "vào làm" lúc tan ca.
 *
 * Luật:
 *  - Không gửi giờ ⇒ như cũ: vào = bây giờ, chưa ra (nút "Check-in" của trang Chấm công không đổi hành vi).
 *  - Nhận cả `checkIn`/`checkOut` (POS web) lẫn `checkin`/`checkout` (trang Tài liệu API).
 *  - Có gửi mà không đọc được / ra TRƯỚC vào / ở TƯƠNG LAI (quá 5 phút lệch đồng hồ máy khách) ⇒ báo lỗi (400),
 *    KHÔNG lặng lẽ thay bằng "bây giờ" — đó chính là cách bản ghi sai giờ lọt vào sổ.
 *  - `date` (ngày công) mặc định theo GIỜ VÀO: ca bắt đầu 22:00 hôm trước thì tính cho hôm trước.
 */
import { ngayVN } from './lichCa'

export const LECH_DONG_HO_MS = 5 * 60_000

export type GioCa = { checkIn: Date; checkOut: Date | null; date: Date }
export type LoiGio = { loi: string }

/** Một thời điểm từ thân yêu cầu: không gửi ⇒ null; gửi mà hỏng ⇒ { loi }. */
export function docThoiDiem(v: unknown, ten: string): Date | null | LoiGio {
    if (v === undefined || v === null || v === '') return null
    if (typeof v !== 'string' && typeof v !== 'number') return { loi: `${ten} phải là thời điểm ISO 8601` }
    const d = new Date(v)
    if (isNaN(d.getTime())) return { loi: `${ten} không phải thời điểm hợp lệ: "${String(v).slice(0, 40)}"` }
    return d
}

const laLoi = (x: unknown): x is LoiGio => !!x && typeof x === 'object' && !(x instanceof Date) && 'loi' in (x as object)

/** Giờ vào / ra / ngày công cho bản ghi MỚI (POST). */
export function docGioCa(body: any, now: Date = new Date()): GioCa | LoiGio {
    const b = body && typeof body === 'object' ? body : {}
    const vao = docThoiDiem(b.checkIn ?? b.checkin, 'checkIn')
    if (laLoi(vao)) return vao
    const ra = docThoiDiem(b.checkOut ?? b.checkout, 'checkOut')
    if (laLoi(ra)) return ra
    const ngay = docThoiDiem(b.date, 'date')
    if (laLoi(ngay)) return ngay
    const tran = now.getTime() + LECH_DONG_HO_MS
    if (vao && vao.getTime() > tran) return { loi: 'checkIn ở tương lai — kiểm tra đồng hồ máy gửi' }
    if (ra && ra.getTime() > tran) return { loi: 'checkOut ở tương lai — kiểm tra đồng hồ máy gửi' }
    const gioVao = vao ?? now
    if (ra && ra.getTime() < gioVao.getTime()) return { loi: 'checkOut trước checkIn' }
    return { checkIn: gioVao, checkOut: ra, date: ngay ?? gioVao }
}

/** Giờ ra gửi lên khi CẬP NHẬT (PUT): không gửi ⇒ null; hỏng / ở tương lai ⇒ { loi }. */
export function docGioRa(body: any, now: Date = new Date()): Date | null | LoiGio {
    const b = body && typeof body === 'object' ? body : {}
    const ra = docThoiDiem(b.checkOut ?? b.checkout, 'checkOut')
    if (laLoi(ra)) return ra
    if (ra && ra.getTime() > now.getTime() + LECH_DONG_HO_MS) return { loi: 'checkOut ở tương lai — kiểm tra đồng hồ máy gửi' }
    return ra
}

export { laLoi as laLoiGio }

/** Trạng thái hợp lệ — cùng bộ với trang Chấm công web (STATUS_CFG) và Android (AttendanceScreen). */
export const TRANG_THAI_CHAM_CONG = ['present', 'late', 'absent', 'leave'] as const

const GHI_CHU_TOI_DA = 2000
/** Ghi chú mới của dòng gộp; null = giữ nguyên ghi chú đang có. */
function themGhiChu(cu: string | null, moi: string | null | undefined): string | null {
    if (!moi) return null
    if (!cu) return moi
    const gop = `${cu}\n${moi}`
    return cu.includes(moi) || gop.length > GHI_CHU_TOI_DA ? null : gop
}

/**
 * MỘT NGƯỜI MỘT NGÀY MỘT DÒNG (01/12/2026). Đóng gói tự chấm công (routes/packingLogs.ts) đã theo luật này từ
 * 03/09: đơn đầu mở công, đơn sau đẩy giờ ra. Còn POST /api/attendance (nút Check-in web, Chốt ca POS) cứ tạo
 * dòng mới ⇒ cùng ngày có hai dòng — bảng công đếm hai công. Nay POST gặp dòng sẵn có của người đó cùng ngày VN
 * thì GỘP: giờ vào sớm nhất, giờ ra muộn nhất; vai trò chỉ điền chỗ trống. Trả {} = không đổi gì.
 * Ghi chú có sẵn giữ nguyên, ghi chú mới xuống dòng dưới (28/12/2026): "Chốt ca" POS ghi số phiếu, tiền đếm, thiếu / thừa vào
 * đây. Chỉ điền chỗ trống thì người chốt hai ca một ngày, hay vừa đóng gói vừa chốt ca, mất ghi chú của lần sau.
 */
export function gopChamCong(
    cu: { checkIn: Date | null; checkOut: Date | null; note: string | null; role: string | null },
    moi: { checkIn: Date; checkOut: Date | null; note?: string | null; role?: string | null },
): Record<string, Date | string> {
    const data: Record<string, Date | string> = {}
    if (!cu.checkIn || moi.checkIn.getTime() < cu.checkIn.getTime()) data.checkIn = moi.checkIn
    if (moi.checkOut && (!cu.checkOut || moi.checkOut.getTime() > cu.checkOut.getTime())) data.checkOut = moi.checkOut
    const note = themGhiChu(cu.note, moi.note)
    if (note) data.note = note
    if (!cu.role && moi.role) data.role = moi.role
    return data
}

/**
 * Lập dòng công của một người trong một ngày; null = lượt khác vừa lập xong dòng của ngày đó, đọc lại rồi gộp (28/12/2026).
 * Hai lượt tới cùng lúc (trạm gửi bù đúng lúc vừa đóng xong một đơn, một người mở hai trạm) đều chưa thấy dòng nào nên mỗi lượt từng lập một
 * dòng, các lần sau chỉ gộp vào dòng đầu. Mã dòng đặt theo người + ngày: dòng thứ hai vấp khoá chính.
 */
export async function lapDongCong(prisma: any, data: { userId: string; date: Date } & Record<string, unknown>): Promise<any> {
    try {
        return await prisma.attendance.create({ data: { id: `cong-${ngayVN(data.date)}-${data.userId}`, ...data } })
    } catch (e: any) {
        if (e?.code === 'P2002') return null
        throw e
    }
}
