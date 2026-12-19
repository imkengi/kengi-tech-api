/**
 * VIỆC NỀN ĐANG CHẠY TRÊN MÁY NÀY (19/12/2026) — lib/mayDangBan.ts đọc để không tắt máy giữa chừng một việc. Lịch qua lib/leaderLock và
 * lib/lichLuotDem đã tự ghi; lịch nào tự hẹn giờ lấy thì bọc lượt chạy bằng ghiViecNen.
 */
const dang = new Map<string, number>()
/** Việc mà cắt ngang là hỏng thật, không chạy lại cho đúng được: xuất hoá đơn điện tử mà nhà cung cấp đã phát hành, sổ chưa kịp ghi */
const khongCat = new Set<string>()
let xongCuoi = 0

export async function ghiViecNen<T>(ten: string, viec: () => Promise<T> | T, o: { khongCat?: boolean } = {}): Promise<T> {
    dang.set(ten, (dang.get(ten) ?? 0) + 1)
    if (o.khongCat) khongCat.add(ten)
    try {
        return await viec()
    } finally {
        const con = (dang.get(ten) ?? 1) - 1
        if (con > 0) dang.set(ten, con)
        else { dang.delete(ten); khongCat.delete(ten) }
        xongCuoi = Date.now()
    }
}

export const viecNenDangChay = () => ({ ten: [...dang.keys()], khongCat: [...khongCat], xongCuoi })
