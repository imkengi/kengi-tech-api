/**
 * TRẦN THỜI LƯỢNG VIDEO LÊN SÀN — một chỗ cho cả máy chủ (03/12/2026).
 *
 * Shopee Video: `v2.media.init_video_upload` TỪ CHỐI video dài hơn 60 giây —
 * "error_param — Video duration cannot exceed 60 seconds." (đo trên gian thật 03/12/2026; tài liệu Shopee ghi
 * 1–180 giây là SAI). Máy chủ gửi `duration` = số giây Drive đo, làm tròn ⇒ 60,4 giây gửi 60 (qua), 60,6 gửi 61 (bị từ chối).
 * Máy dựng video tự động (bản 11) dựng mọi video ≤ 59,5 giây.
 */
export const GIAY_TOI_DA_SHOPEE = 60

/** Số giây gửi Shopee ở bước init (làm tròn như dangVideoShopee) vượt trần? */
export const quaTranShopee = (giay: number | null | undefined): boolean => Math.round(Number(giay) || 0) > GIAY_TOI_DA_SHOPEE

/**
 * Video Shopee HỎNG vì dài quá trần (trangThai 'loi', thời lượng vượt 60 giây): nội dung chưa từng lên sàn.
 * Chặn trùng nội dung (vân tay) và danh sách "video đã có của mã" BỎ QUA video này — máy dựng dựng lại đúng biến thể đó
 * dưới 60 giây được; không bỏ qua thì nội dung tốt bị khoá vĩnh viễn bởi một video không bao giờ đăng được.
 */
export function laVideoChetViDai(m: { kenh?: string | null; trangThai?: string | null; thoiLuongS?: number | null } | null | undefined): boolean {
    return !!m && m.kenh === 'shopee' && m.trangThai === 'loi' && quaTranShopee(m.thoiLuongS)
}
