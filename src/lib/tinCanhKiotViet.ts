/**
 * TIN CỦA BỘ CANH WEBHOOK KIOTVIET (02/01/2027) — cron/kiotvietWebhookWatchdog.ts ghi, routes/notifications.ts xếp nhóm + lọc quyền.
 *
 * Tin type 'warning' như tin Pilot / duyệt chi nhánh (chuông web đã vẽ 'warning', app Android khỏi thêm type mới) nên nhóm nhận theo
 * TIÊU ĐỀ. Tin dính HOÁ ĐƠN vào nhóm 'don_hang' (kênh có chuông trên app): hoá đơn ngừng về là mất số bán — 31/12/2026 im 41 giờ mà
 * không ai hay. Tin khác (đã tự bật lại loại không phải hoá đơn, tin đã về lại) vào 'he_thong' (kênh im).
 */

export const TIEU_DE_CANH_KV = {
    /** Hoá đơn có vấn đề: im dù KiotViet có hoá đơn mới, bị tắt, bị xoá, hay bị chuyển sang hệ thống khác */
    hoaDon: 'KiotViet ngừng gửi tin hoá đơn về Kengi',
    /** Đã tự đăng ký lại mà sau một giờ vẫn chưa có tin hoá đơn mới */
    vanIm: 'KiotViet vẫn chưa gửi tin hoá đơn về Kengi',
    /** Loại tin khác hoá đơn bị tắt / bị xoá / bị chuyển đi */
    trucTrac: 'Đường tin KiotViet có trục trặc',
    /** Loại tin từng báo là có vấn đề nay đã về lại */
    veLai: 'Tin KiotViet đã về lại Kengi',
} as const

const CO_CHUONG = new Set<string>([TIEU_DE_CANH_KV.hoaDon, TIEU_DE_CANH_KV.vanIm])
const IM_LANG = new Set<string>([TIEU_DE_CANH_KV.trucTrac, TIEU_DE_CANH_KV.veLai])

/** Nhóm thông báo của tin bộ canh; null = không phải tin bộ canh. */
export function nhomTinCanhKiotViet(title: string): 'don_hang' | 'he_thong' | null {
    const t = String(title || '')
    if (CO_CHUONG.has(t)) return 'don_hang'
    if (IM_LANG.has(t)) return 'he_thong'
    return null
}

/** Ai thấy tin bộ canh (chuông + push): người sửa được cài đặt cửa hàng — chủ shop, quản lý. Thu ngân không cần biết chuyện webhook. */
export const QUYEN_XEM_CANH_KV: readonly string[] = ['settings.edit_store']
