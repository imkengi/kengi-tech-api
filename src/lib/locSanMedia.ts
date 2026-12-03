/**
 * LỌC DANH SÁCH KHO MEDIA (GET /api/san-media) — hàm thuần, kiểm được không cần CSDL (03/12/2026).
 *
 * - `trangThai` nhận NHIỀU giá trị cách dấu phẩy ("hen_gio,da_len_lich"); giá trị lạ bỏ qua như bản trước.
 * - `sapToi=1` = giờ hẹn từ bây giờ trở đi, xếp giờ hẹn gần nhất trước. Thẻ «Đã lên lịch» trên trang Media bấm vào là lọc
 *   ĐÚNG điều kiện /san-media/thong-ke dùng để đếm lịch sắp tới (hen_gio | da_len_lich, henDangLuc ≥ bây giờ) ⇒ số trên
 *   thẻ bằng số dòng hiện ra, không phải "thẻ ghi 45 mà danh sách ra 120".
 */

/* 'hen_gio' (14/10/2026) = KENGI giữ lịch: máy chủ tự đăng đúng giờ (lib/henGioDangVideo.ts), khác
 * 'da_len_lich' = SÀN đã nhận lịch (Shopee scheduled_post, có mã trên sàn). */
export const TRANG_THAI_MEDIA = ['nhap', 'da_len_lich', 'cho_dang', 'da_dang', 'loi', 'hen_gio'] as const
export const KENH_MEDIA = ['shopee', 'tiktok'] as const

export function locDanhSachMedia(q: Record<string, unknown>, now = Date.now()): { where: any; orderBy: any } {
    const where: any = {}
    const kenh = String(q.kenh ?? '')
    if (kenh && (KENH_MEDIA as readonly string[]).includes(kenh)) where.kenh = kenh
    const trangThai = Array.from(new Set(String(q.trangThai ?? '').split(',').map(s => s.trim())))
        .filter(s => (TRANG_THAI_MEDIA as readonly string[]).includes(s))
    if (trangThai.length === 1) where.trangThai = trangThai[0]
    else if (trangThai.length > 1) where.trangThai = { in: trangThai }
    const sapToi = String(q.sapToi ?? '') === '1'
    if (sapToi) where.henDangLuc = { gte: new Date(now) }
    if (q.q) where.OR = [
        { ten: { contains: String(q.q), mode: 'insensitive' } },
        { caption: { contains: String(q.q), mode: 'insensitive' } },
    ]
    return { where, orderBy: sapToi ? [{ henDangLuc: 'asc' }, { createdAt: 'desc' }] : { createdAt: 'desc' } }
}
