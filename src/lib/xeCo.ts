/**
 * XE — đọc thân sửa xe, chuẩn trạng thái, đồng bộ số km / hạn giấy tờ chỉ TIẾN. 01/12/2026 (soát phần Nhân sự).
 *
 * Sự cố đã đo:
 *  1. App Android (≤ 1.0.58) sửa xe gửi UpsertVehicleRequest với encodeDefaults ⇒ kèm `lastOilChangeKm: 0`,
 *     `inspectionExpiry: null`, `insuranceExpiry: null`, `notes: null` dù màn sửa KHÔNG có các ô đó ⇒ PUT cũ
 *     (`!== undefined` là ghi) XOÁ SẠCH hạn đăng kiểm, hạn bảo hiểm, km thay dầu, ghi chú mỗi lần bấm Lưu.
 *     Luật: 4 trường đó gửi `null` (hay km thay dầu = 0) = KHÔNG đổi; muốn xoá thì gửi chuỗi rỗng ''.
 *  2. Hai bộ từ trạng thái: web available/in_use/maintenance/broken, Android active/maintenance/inactive.
 *     'active' (Android "Hoạt động") = 'available' (web "Sẵn sàng") ⇒ quy về 'available' cả lúc ghi lẫn lúc đọc;
 *     'inactive' (Android "Tạm dừng") giữ nguyên — web thêm nhãn cho nó. Từ lạ ⇒ báo lỗi, không đoán.
 *  3. Ghi nhật ký bảo dưỡng / giấy tờ kéo LÙI số km và hạn giấy tờ của xe (nhập bù một lần thay dầu cũ ⇒ odo
 *     xe tụt về số cũ; thêm bảo hiểm năm ngoái ⇒ hạn bảo hiểm lùi về năm ngoái, cảnh báo sai). Nay chỉ TIẾN.
 */

export const TRANG_THAI_XE = ['available', 'in_use', 'maintenance', 'broken', 'inactive'] as const

type Loi = { loi: string }
export const laLoiXe = (x: unknown): x is Loi => !!x && typeof x === 'object' && !(x instanceof Date) && 'loi' in (x as object)

/** Trạng thái gửi lên ⇒ từ chuẩn; không gửi ⇒ null; từ lạ ⇒ lỗi. */
export function chuanTrangThaiXe(v: unknown): string | null | Loi {
    if (v === undefined || v === null || v === '') return null
    const s = String(v).trim().toLowerCase()
    if (s === 'active') return 'available'
    if ((TRANG_THAI_XE as readonly string[]).includes(s)) return s
    return { loi: `Trạng thái xe không hợp lệ: "${String(v).slice(0, 20)}" — dùng một trong: ${TRANG_THAI_XE.join(', ')}` }
}

/** Trạng thái để HIỆN: dòng cũ 'active' (app Android tạo) và dòng trống ⇒ 'available'. */
export const trangThaiXeHien = (s: string | null | undefined): string => (!s || s === 'active' ? 'available' : s)

function docSo(v: unknown, ten: string): number | Loi {
    const n = Number(v)
    if (!Number.isFinite(n) || n < 0) return { loi: `${ten} phải là số không âm` }
    return n
}

function docNgay(v: unknown, ten: string): Date | Loi {
    const d = new Date(v as any)
    if (typeof v !== 'string' && typeof v !== 'number') return { loi: `${ten} phải là ngày (YYYY-MM-DD)` }
    if (isNaN(d.getTime())) return { loi: `${ten} không phải ngày hợp lệ: "${String(v).slice(0, 30)}"` }
    return d
}

/** Thân PUT /api/vehicles/:id ⇒ dữ liệu ghi (chỉ những gì THẬT SỰ đổi). */
export function docThanSuaXe(body: unknown): Record<string, unknown> | Loi {
    const b: any = body && typeof body === 'object' ? body : {}
    const d: Record<string, unknown> = {}

    for (const [k, ten] of [['name', 'Tên xe'], ['licensePlate', 'Biển số']] as const) {
        if (b[k] === undefined) continue
        const t = String(b[k] ?? '').trim()
        if (!t) return { loi: `${ten} không được để trống` }
        d[k] = t.slice(0, 200)
    }
    if (b.type !== undefined && b.type !== null && String(b.type).trim()) d.type = String(b.type).trim().slice(0, 50)

    // Ô có trên CẢ form web lẫn Android: null / '' = người dùng xoá trắng ô ⇒ xoá.
    for (const k of ['brand', 'model', 'color', 'assignedDriverId', 'assignedDriverName', 'imageUrl']) {
        if (b[k] === undefined) continue
        const t = b[k] === null ? '' : String(b[k]).trim()
        d[k] = t ? t.slice(0, 500) : null
    }
    if (b.year !== undefined) {
        if (b.year === null || b.year === '') d.year = null
        else {
            const n = docSo(b.year, 'Năm sản xuất')
            if (laLoiXe(n)) return n
            d.year = Math.trunc(n)
        }
    }
    if (b.currentKm !== undefined && b.currentKm !== null && b.currentKm !== '') {
        const n = docSo(b.currentKm, 'Số km hiện tại')
        if (laLoiXe(n)) return n
        d.currentKm = n   // sửa TAY trên form được phép hạ (sửa số gõ nhầm) — khác nhật ký, chỉ tiến
    }

    // Bốn trường Android ≤ 1.0.58 gửi mặc định dù màn sửa không có ô: null / 0 = KHÔNG đổi; '' = xoá.
    if (b.lastOilChangeKm === '') d.lastOilChangeKm = 0
    else if (b.lastOilChangeKm !== undefined && b.lastOilChangeKm !== null && Number(b.lastOilChangeKm) !== 0) {
        const n = docSo(b.lastOilChangeKm, 'Km thay dầu gần nhất')
        if (laLoiXe(n)) return n
        d.lastOilChangeKm = n
    }
    for (const [k, ten] of [['inspectionExpiry', 'Hạn kiểm định'], ['insuranceExpiry', 'Hạn bảo hiểm']] as const) {
        const v = b[k]
        if (v === undefined || v === null) continue
        if (v === '') { d[k] = null; continue }
        const t = docNgay(v, ten)
        if (laLoiXe(t)) return t
        d[k] = t
    }
    if (typeof b.notes === 'string') d.notes = b.notes.trim() ? b.notes.trim().slice(0, 2000) : null

    if (b.status !== undefined) {
        const s = chuanTrangThaiXe(b.status)
        if (laLoiXe(s)) return s
        if (s) d.status = s
    }
    if (typeof b.branchId === 'string') d.branchId = b.branchId.trim() || null
    return d
}

/*
 * TÀI XẾ tự cập nhật xe MÌNH phụ trách (thẻ «Phương tiện phụ trách» màn chính app Android) — 01/12/2026.
 * Khoá vehicles.edit cho PUT (8cc70f8) làm tài xế bấm «Cập nhật» bị 403 — app ≤ 1.0.58 còn "lưu" tại chỗ như thành
 * công. Nay: không có vehicles.edit nhưng là xe của mình ⇒ chỉ ghi km, km thay dầu, hạn đăng kiểm / bảo hiểm, ghi chú
 * và trạng thái Sẵn sàng / Bảo trì / Hỏng; tên, biển số, loại xe, người phụ trách… app gửi kèm thì BỎ QUA.
 */
export const TRUONG_TAI_XE_SUA = ['currentKm', 'lastOilChangeKm', 'inspectionExpiry', 'insuranceExpiry', 'notes', 'status'] as const
/** 'in_use' do chuyến xe đặt, 'inactive' (Tạm dừng) do quản lý đặt — tài xế không tự đặt. */
export const TRANG_THAI_TAI_XE_DAT = ['available', 'maintenance', 'broken'] as const

/** Xe gán cho người này: khớp id người dùng, HOẶC khớp tên (không phân biệt hoa thường) — đúng luật app Android tìm xe. */
export function laXeCuaTaiXe(
    xe: { assignedDriverId?: string | null; assignedDriverName?: string | null },
    nguoi: { id: string; name?: string | null },
): boolean {
    if (xe.assignedDriverId && nguoi.id && xe.assignedDriverId === nguoi.id) return true
    const a = String(xe.assignedDriverName ?? '').trim().toLowerCase()
    return !!a && a === String(nguoi.name ?? '').trim().toLowerCase()
}

/**
 * Dữ liệu sửa (đã qua docThanSuaXe) ⇒ phần tài xế được ghi. Trạng thái GIỮ NGUYÊN (vd xe đang 'in_use' mà tài xế chỉ
 * sửa km — app gửi kèm trạng thái đang có) thì bỏ, không báo lỗi; đổi sang trạng thái ngoài 3 từ ⇒ lỗi.
 */
export function locSuaCuaTaiXe(d: Record<string, unknown>, trangThaiDangCo: string | null | undefined): Record<string, unknown> | Loi {
    const r: Record<string, unknown> = {}
    for (const k of TRUONG_TAI_XE_SUA) if (k in d) r[k] = d[k]
    if (r.status !== undefined) {
        if (r.status === trangThaiXeHien(trangThaiDangCo)) delete r.status
        else if (!(TRANG_THAI_TAI_XE_DAT as readonly string[]).includes(String(r.status)))
            return { loi: 'Tài xế chỉ đặt được trạng thái Sẵn sàng / Bảo trì / Hỏng — trạng thái khác do quản lý đặt' }
    }
    return r
}

/**
 * Cập nhật xe kéo theo một dòng nhật ký (bảo dưỡng / đổ nhiên liệu / giấy tờ) — CHỈ TIẾN:
 *  - km: lấy số lớn hơn số đang có;
 *  - km thay dầu: chỉ khi dòng là thay dầu và lớn hơn số đang có;
 *  - hạn đăng kiểm / bảo hiểm: chỉ khi muộn hơn hạn đang có.
 * Trả {} = không đổi gì.
 */
export function capNhatXeTheoNhatKy(
    xe: { currentKm: number; lastOilChangeKm: number; inspectionExpiry: Date | null; insuranceExpiry: Date | null },
    dong: { loai: string; km?: number | null; hanMoi?: Date | null },
): Record<string, number | Date> {
    const d: Record<string, number | Date> = {}
    const km = Number(dong.km) || 0
    if (km > 0 && km > (Number(xe.currentKm) || 0)) d.currentKm = km
    if (dong.loai === 'oil_change' && km > 0 && km > (Number(xe.lastOilChangeKm) || 0)) d.lastOilChangeKm = km
    const han = dong.hanMoi && !isNaN(dong.hanMoi.getTime()) ? dong.hanMoi : null
    if (han && dong.loai === 'inspection' && (!xe.inspectionExpiry || han.getTime() > xe.inspectionExpiry.getTime())) d.inspectionExpiry = han
    if (han && dong.loai === 'insurance' && (!xe.insuranceExpiry || han.getTime() > xe.insuranceExpiry.getTime())) d.insuranceExpiry = han
    return d
}
