/**
 * SHOPEE MII — phần THUẦN (không CSDL, không mạng).
 *
 * Mô hình (chủ shop duyệt 30/11/2026): S-Retail (Shopee tự doanh) MUA hàng của cửa hàng theo GIÁ NHẬP rồi bán lại trên
 * gian của họ. Cửa hàng đóng gói, bàn giao cho ĐVVC. Đơn KHÔNG đi qua API sàn — S-Retail gửi một Google Sheet:
 *   · tab "1. Danh sách sản phẩm": bảng giá nhập theo mã phân loại (model_id) của S-Retail;
 *   · tab "4. Danh sách đơn hàng": đơn 7 ngày gần nhất, mỗi dòng một mặt hàng, cập nhật 2 lần/ngày;
 *   · tab "5. Trả hàng hoàn tiền": vụ trả theo MÃ KHIẾU NẠI (đọc từ 07/12/2026 — mục cuối tệp: docBangTraHang, quyetDinhTraMii).
 * Kengi đọc tệp mỗi giờ (services/miiShopee.ts). Đơn sang «Đang giao» trở đi ⇒ phiếu bán CHỊU cho khách «Shopee (S-Retail)»
 * theo giá nhập + trừ kho; «Chờ giao hàng» chỉ hiện để đóng gói — CÓ mã vận đơn = «Đã gói» (PROCESSED), chưa có = «Chưa gói»
 * (READY_TO_SHIP); «Chờ xác nhận» (UNPAID) là bước trước đó, cũng chưa ghi; huỷ sau khi đã ghi ⇒ huỷ phiếu, trả tồn, xoá nợ.
 * Không phí sàn, không HĐĐT cho người mua lẻ (người mua của mình là S-Retail). Dòng thiếu giá nhập ⇒ GIỮ, không đoán giá.
 *
 * Tên trường đọc đúng như tệp ghi (đo 30/11/2026). Tệp do người gõ tay ⇒ có ký tự trắng vô hình (U+200B), dòng 1 có thể
 * là dòng "ai điền" chứ không phải tiêu đề ⇒ dò dòng tiêu đề theo TÊN CỘT, không theo vị trí.
 */

// nhanHangHoan cũng THUẦN (không CSDL) — dấu dòng trạm quay dùng chung, đừng chép chữ
import { DAU_NHAN_HOAN, DAU_VAO_KHO_HU } from './nhanHangHoan'

/** Giá trị `OnlineChannel.platform` / `OnlineOrder.platform`. CỐ Ý không chứa chữ "shopee": `sanCuaDon` và nhiều chỗ khác
 *  so khớp `includes('shopee')` ⇒ đơn MII sẽ bị coi là đơn Shopee thường (131-SHOPEE, phí sàn, HĐĐT người mua). */
export const NEN_TANG_MII = 'mii'
export const TEN_KENH_MII = 'Shopee MII'
/** Khách nhận nợ của mọi phiếu MII. */
export const MA_KHACH_MII = 'SRETAIL'
export const TEN_KHACH_MII = 'Shopee (S-Retail)'
/** `OnlineOrder.customerName` — người mua lẻ trên Shopee không lộ tên trong tệp. */
export const TEN_NGUOI_MUA_MII = 'Shopee MII (S-Retail)'

export const maDonMii = (sn: string) => `MII-${sn}`
/** Số phiếu = 'ONLINE-' || orderNumber như mọi đơn sàn — ~20 chỗ (thuế, đối soát, sức khoẻ dữ liệu…) nối theo khoá này. */
export const maPhieuMii = (sn: string) => `ONLINE-${maDonMii(sn)}`
export const laPhieuMii = (receiptNumber?: string | null) => /^ONLINE-MII-/.test(String(receiptNumber || ''))
/** Mã đơn trên Shopee lấy ngược từ số phiếu. */
export const snTuPhieuMii = (receiptNumber?: string | null) => String(receiptNumber || '').replace(/^ONLINE-(MII-)?/, '')

const LECH_VN_MS = 7 * 3600_000

// ─── Chuẩn hoá chữ ───────────────────────────────────────────────────────────────

const KY_TU_AN = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g
const KHOANG_TRANG_LA = /[\u00A0\u2007\u202F]/g

/** Bỏ ký tự vô hình, khoảng trắng lạ, gộp khoảng trắng, NFC. null/undefined ⇒ ''. */
export function sach(v: unknown): string {
    if (v === null || v === undefined) return ''
    return String(v).normalize('NFC').replace(KY_TU_AN, '').replace(KHOANG_TRANG_LA, ' ').replace(/\s+/g, ' ').trim()
}

/** Khoá so sánh: chữ thường, "huỷ" ≡ "hủy" (hai cách bỏ dấu đều gặp). */
export const khoaChu = (v: unknown) => sach(v).toLowerCase().replace(/huỷ/g, 'hủy')

const rongThanhNull = (v: unknown): string | null => sach(v) || null

/** Link Google Sheet / Drive (hoặc mã tệp trần) ⇒ mã tệp. Không nhận ra ⇒ null. */
export function maTepTuLink(link: unknown): string | null {
    const s = sach(link)
    if (!s) return null
    const m = /\/spreadsheets\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{20,})/.exec(s)
        || /\/file\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{20,})/.exec(s)
        || /[?&]id=([A-Za-z0-9_-]{20,})/.exec(s)
    if (m) return m[1]
    return /^[A-Za-z0-9_-]{25,}$/.test(s) ? s : null
}

// ─── Đọc ô ───────────────────────────────────────────────────────────────────────

/**
 * Tiền VND. Ô số ⇒ làm tròn. Ô chữ: "123,450" / "123.450" / "1,234,567" là dấu NGĂN NGHÌN; "123450" trơn; "123450,5" lẻ thập
 * phân ⇒ làm tròn. Mọi dạng khác ⇒ null (để báo, không đoán).
 */
export function docTien(v: unknown): number | null {
    if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.round(v) : null
    const s = sach(v).replace(/\s/g, '').replace(/(vnđ|vnd|đ|₫)$/i, '')
    if (!s) return null
    if (/^\d{1,3}([.,]\d{3})+$/.test(s)) return Number(s.replace(/[.,]/g, ''))
    if (/^\d+$/.test(s)) return Number(s)
    if (/^\d+[.,]\d{1,2}$/.test(s)) return Math.round(Number(s.replace(',', '.')))
    return null
}

/** % VAT: "0%" ⇒ 0, "10%" ⇒ 10, ô số 0.1 (định dạng %) ⇒ 10, ô số 8 ⇒ 8. Không đọc được ⇒ null. */
export function docPhanTram(v: unknown): number | null {
    if (typeof v === 'number') {
        if (!Number.isFinite(v) || v < 0) return null
        return v > 0 && v < 1 ? Math.round(v * 10000) / 100 : v
    }
    const s = sach(v).replace(/\s/g, '')
    const m = /^(\d+(?:[.,]\d+)?)%?$/.exec(s)
    return m ? Number(m[1].replace(',', '.')) : null
}

/** Số lượng: số nguyên dương. */
export function docSoLuong(v: unknown): number | null {
    const s = sach(v)
    const n = typeof v === 'number' ? v : (/^\d+$/.test(s) ? Number(s) : NaN)
    return Number.isInteger(n) && n > 0 && n < 100_000 ? n : null
}

/** Mã số của Shopee (model_id, item_id): ô số nguyên hoặc chữ toàn số. */
export function docMaSo(v: unknown): string | null {
    if (typeof v === 'number') return Number.isSafeInteger(v) && v > 0 ? String(v) : null
    const s = sach(v)
    return /^\d{4,20}$/.test(s) ? s : null
}

/**
 * Ngày giờ trong tệp là GIỜ VIỆT NAM. Nhận: ô ngày của bảng tính (số sê-ri), "2026-11-20 20:19", "2026-11-23 0:00",
 * "20/11/2026 20:19" (ngày/tháng/năm). Ngày không có thật (31/02) hoặc dạng lạ ⇒ null.
 */
export function docNgayVN(v: unknown): Date | null {
    if (v instanceof Date) return isNaN(v.getTime()) ? null : v
    if (typeof v === 'number') {
        if (!(v > 20000 && v < 80000)) return null
        // sê-ri bảng tính: số ngày kể từ 30/12/1899 (25569 = 01/01/1970), là giờ ĐỒNG HỒ VN
        return new Date(Math.round((v - 25569) * 86400) * 1000 - LECH_VN_MS)
    }
    const s = sach(v)
    let y: number, mo: number, d: number, h = 0, mi = 0, se = 0
    let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s)
    if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; h = +(m[4] || 0); mi = +(m[5] || 0); se = +(m[6] || 0) }
    else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s))) {
        d = +m[1]; mo = +m[2]; y = +m[3]; h = +(m[4] || 0); mi = +(m[5] || 0); se = +(m[6] || 0)
    } else return null
    if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 59) return null
    const t = Date.UTC(y, mo - 1, d, h, mi, se)
    if (new Date(t).getUTCDate() !== d) return null
    return new Date(t - LECH_VN_MS)
}

// ─── Trạng thái ──────────────────────────────────────────────────────────────────

/** PROCESSED = «Chờ giao hàng» ĐÃ CÓ mã vận đơn (đã gói) — chữ trong tệp vẫn là «Chờ giao hàng», xem `gomDon`.
 *  UNPAID = «Chờ xác nhận»: bước TRƯỚC «Chờ giao hàng» — đơn chưa chốt, chưa gói, không lên phiếu. */
export type TrangThaiMii = 'UNPAID' | 'READY_TO_SHIP' | 'PROCESSED' | 'SHIPPED' | 'DELIVERED' | 'COMPLETED' | 'CANCELLED'

/**
 * Chữ trạng thái trong tệp ⇒ trạng thái Kengi. CHỈ những chữ đã đo (30/11/2026); chữ lạ ⇒ null: không ghi sổ, không đổi
 * trạng thái đã lưu, báo lên lượt đọc (đoán sai ở đây là giữ đơn huỷ / bỏ đơn thật). Theo DÒNG — «Đã gói» xét ở mức đơn.
 * Đo thêm tối 30/11/2026 trên tệp thật (mỗi chữ 1 đơn, trước đó bị bỏ vì «chữ lạ»):
 *  - «Chờ xác nhận» ⇒ UNPAID — đơn vừa đặt, chưa tới bước giao (tệp mẫu buổi sáng không có chữ này).
 *  - «Hoàn thành» ⇒ COMPLETED — bước SAU «Người mua xác nhận đã nhận…» (hết hạn đòi trả hàng; tệp có sẵn cột «Thời gian
 *    hoàn thành đơn hàng»). Đơn từng ở «Người mua xác nhận» đã là COMPLETED — nay chỉ đỡ bị coi là chữ lạ.
 */
export function trangThaiMii(goc: unknown): TrangThaiMii | null {
    const k = khoaChu(goc)
    if (!k) return null
    if (k === 'chờ xác nhận') return 'UNPAID'
    if (k === 'chờ giao hàng') return 'READY_TO_SHIP'
    if (k === 'đang giao' || k === 'đang giao hàng') return 'SHIPPED'
    if (k === 'đã giao' || k === 'đã giao hàng') return 'DELIVERED'
    // "Người mua xác nhận đã nhận được hàng, tuy nhiên Người mua vẫn có thể gửi yêu cầu Trả hàng/Hoàn tiền tới ngày …"
    if (k.startsWith('người mua xác nhận đã nhận')) return 'COMPLETED'
    if (k === 'hoàn thành') return 'COMPLETED'
    // Đo 07/12/2026 (1 đơn, ô «Thời gian hoàn thành đơn hàng» CÓ giờ — đơn từng ở «Người mua xác nhận…»): trước đó rơi vào
    // chữ lạ ⇒ không cập nhật gì. Cùng nhóm đã nhận hàng như «Người mua xác nhận…».
    if (k === 'đã nhận được hàng') return 'COMPLETED'
    if (k === 'đã hủy') return 'CANCELLED'
    return null
}

/** Đã bàn giao cho ĐVVC ⇒ hàng đã rời kho, S-Retail đã nhận nợ ⇒ lên phiếu. «Đã gói» (PROCESSED) CHƯA ghi: hàng còn nằm ở
 *  cửa hàng, S-Retail còn huỷ được — luật chủ shop duyệt 30/11/2026 là lên phiếu từ «Đang giao». */
export const TRANG_THAI_GHI_SO_MII: readonly TrangThaiMii[] = ['SHIPPED', 'DELIVERED', 'COMPLETED']
export const ghiSoDuoc = (t: string | null | undefined) => (TRANG_THAI_GHI_SO_MII as readonly string[]).includes(String(t))
/** Còn chờ ĐVVC lấy: chưa gói + đã gói. */
export const TRANG_THAI_CHO_GIAO_MII: readonly TrangThaiMii[] = ['READY_TO_SHIP', 'PROCESSED']
export const choGiaoMii = (t: string | null | undefined) => (TRANG_THAI_CHO_GIAO_MII as readonly string[]).includes(String(t))
/** Chưa bàn giao ĐVVC (chờ xác nhận + chờ giao) — đơn ĐÃ lên phiếu mà tệp lùi về một trong các bước này là bất thường, phải báo. */
export const TRANG_THAI_CHUA_BAN_GIAO_MII: readonly TrangThaiMii[] = ['UNPAID', ...TRANG_THAI_CHO_GIAO_MII]
export const chuaBanGiaoMii = (t: string | null | undefined) => (TRANG_THAI_CHUA_BAN_GIAO_MII as readonly string[]).includes(String(t))

/**
 * Ô «Mã vận đơn» có MÃ THẬT. Đo 30/11/2026: SPX ~15 ký tự, GHN 8 ký tự, chữ in + số. Ô ghi chữ kiểu «chưa có», «-», «N/A»
 * không tính — coi nhầm là đã gói thì đơn chưa gói biến khỏi danh sách cần gói.
 */
export const laMaVanDon = (v: unknown): boolean => /^[A-Za-z0-9][A-Za-z0-9-]{5,39}$/.test(sach(v).replace(/\s+/g, ''))

// ─── Bảng & dòng tiêu đề ─────────────────────────────────────────────────────────

export interface BangTho {
    ten: string
    /** Mảng dòng của trang tính, dong[0] là dòng số `dongDau` (mặc định 1). */
    dong: unknown[][]
    dongDau?: number
}

export interface BangDaTim {
    ten: string
    /** chỉ số (0-based trong `dong`) của dòng tiêu đề */
    tieuDe: number
    cot: Map<string, number>
    dong: unknown[][]
    dongDau: number
}

/** Tìm trang tính có dòng tiêu đề chứa ĐỦ các cột bắt buộc (dò 10 dòng đầu). Nhiều trang khớp ⇒ trang đầu tiên. */
export function timBang(bang: BangTho[], batBuoc: readonly string[]): BangDaTim | null {
    const can = batBuoc.map(khoaChu)
    for (const b of bang) {
        const toiDa = Math.min(10, b.dong.length)
        for (let r = 0; r < toiDa; r++) {
            const hang = (b.dong[r] || []).map(khoaChu)
            if (!can.every(c => hang.includes(c))) continue
            const cot = new Map<string, number>()
            hang.forEach((k, i) => { if (k && !cot.has(k)) cot.set(k, i) })
            return { ten: b.ten, tieuDe: r, cot, dong: b.dong, dongDau: b.dongDau ?? 1 }
        }
    }
    return null
}

const o = (t: BangDaTim, hang: unknown[], ten: string): unknown => {
    const i = t.cot.get(khoaChu(ten))
    return i === undefined ? null : hang[i]
}

// ─── Tab "1. Danh sách sản phẩm" ─────────────────────────────────────────────────

export const COT_SP = {
    modelId: 'MII - Mã phân loại',
    itemId: 'MII - Mã sản phẩm',
    ten: 'Tên sản phẩm',
    phanLoai: 'Tên phân loại',
    giaChuaVat: 'Giá nhập chưa VAT',
    giaCoVat: 'Giá nhập có VAT',
    vat: '% VAT',
    tinhTrang: 'Tình trạng sản phẩm',
} as const
export const BAT_BUOC_SP = [COT_SP.modelId, COT_SP.giaCoVat] as const

export interface SanPhamMii {
    soDong: number
    modelId: string
    itemId: string | null
    ten: string
    phanLoai: string
    giaCoVat: number | null
    giaChuaVat: number | null
    vat: number | null
    tinhTrang: string | null
    /** Giá nhập dùng để ghi sổ (có VAT). null ⇒ thiếu/không đọc được ⇒ đơn có mã này bị GIỮ. */
    gia: number | null
    loiGia: string | null
}

export function docBangSanPham(t: BangDaTim): { sp: SanPhamMii[]; boQua: string[] } {
    const boQua: string[] = []
    const theoMa = new Map<string, SanPhamMii>()
    for (let r = t.tieuDe + 1; r < t.dong.length; r++) {
        const hang = t.dong[r] || []
        const soDong = t.dongDau + r
        const maGoc = sach(o(t, hang, COT_SP.modelId))
        if (!maGoc) continue
        const modelId = docMaSo(o(t, hang, COT_SP.modelId))
        if (!modelId) { boQua.push(`Tab "${t.ten}" dòng ${soDong}: mã phân loại "${maGoc.slice(0, 30)}" không phải mã số`); continue }
        const giaCoVat = docTien(o(t, hang, COT_SP.giaCoVat))
        const giaChuaVat = docTien(o(t, hang, COT_SP.giaChuaVat))
        const vat = docPhanTram(o(t, hang, COT_SP.vat))
        // Giá CÓ VAT là giá ghi sổ. Ô đó trống mà VAT = 0 thì giá chưa VAT CHÍNH LÀ giá có VAT — không phải đoán.
        const gia = giaCoVat ?? (vat === 0 ? giaChuaVat : null)
        const sp: SanPhamMii = {
            soDong, modelId,
            itemId: docMaSo(o(t, hang, COT_SP.itemId)),
            ten: sach(o(t, hang, COT_SP.ten)),
            phanLoai: sach(o(t, hang, COT_SP.phanLoai)),
            giaCoVat, giaChuaVat, vat,
            tinhTrang: rongThanhNull(o(t, hang, COT_SP.tinhTrang)),
            gia: gia && gia > 0 ? gia : null,
            loiGia: gia && gia > 0 ? null : `ô giá nhập "${sach(o(t, hang, COT_SP.giaCoVat)).slice(0, 20)}" không đọc được`,
        }
        const cu = theoMa.get(modelId)
        if (cu) {
            if (cu.gia !== sp.gia) {
                cu.gia = null
                cu.loiGia = `mã có ở dòng ${cu.soDong} và dòng ${soDong} với hai giá khác nhau`
            }
            continue
        }
        theoMa.set(modelId, sp)
    }
    return { sp: [...theoMa.values()], boQua }
}

// ─── Tab "4. Danh sách đơn hàng" ─────────────────────────────────────────────────

export const COT_DON = {
    sn: 'Mã đơn hàng',
    kien: 'Mã Kiện Hàng',
    ngayDat: 'Ngày đặt hàng',
    trangThai: 'Trạng Thái Đơn Hàng',
    lyDoHuy: 'Lý do hủy',
    vanDon: 'Mã vận đơn',
    dvvc: 'Đơn Vị Vận Chuyển',
    hanGiao: 'Ngày giao hàng dự kiến',
    giaoLuc: 'Thời gian giao hàng',
    huyLuc: 'Ngày hủy thành công',
    ten: 'Tên sản phẩm',
    kho: 'Tên kho hàng',
    phanLoai: 'Tên phân loại hàng',
    soLuong: 'Số lượng',
    hoanThanhLuc: 'Thời gian hoàn thành đơn hàng',
    modelId: 'SKU phân loại hàng',
    khachTra: 'Tổng số tiền Người mua thanh toán',
    giaoNoiDiaLuc: 'Ngày giao hàng nội địa',
    ghiChu: 'NCC ghi chú',
} as const
export const BAT_BUOC_DON = [COT_DON.sn, COT_DON.trangThai, COT_DON.modelId, COT_DON.soLuong] as const

export interface DongDonMii {
    soDong: number
    sn: string
    kien: string | null
    ngayDat: Date | null
    trangThaiGoc: string
    trangThai: TrangThaiMii | null
    lyDoHuy: string | null
    vanDon: string | null
    dvvc: string | null
    hanGiao: Date | null
    giaoLuc: Date | null
    huyLuc: Date | null
    ten: string
    kho: string | null
    phanLoai: string
    soLuongGoc: string
    soLuong: number | null
    hoanThanhLuc: Date | null
    modelIdGoc: string
    modelId: string | null
    khachTra: number | null
    giaoNoiDiaLuc: Date | null
    ghiChu: string | null
}

export function docDongDon(t: BangDaTim): { dong: DongDonMii[]; boQua: string[] } {
    const dong: DongDonMii[] = []
    const boQua: string[] = []
    for (let r = t.tieuDe + 1; r < t.dong.length; r++) {
        const hang = t.dong[r] || []
        const soDong = t.dongDau + r
        const sn = sach(o(t, hang, COT_DON.sn)).toUpperCase()
        if (!sn) continue
        if (!/^[0-9A-Z]{8,32}$/.test(sn)) { boQua.push(`Tab "${t.ten}" dòng ${soDong}: mã đơn "${sn.slice(0, 30)}" không đúng dạng mã đơn Shopee`); continue }
        const trangThaiGoc = sach(o(t, hang, COT_DON.trangThai))
        dong.push({
            soDong, sn,
            kien: rongThanhNull(o(t, hang, COT_DON.kien)),
            ngayDat: docNgayVN(o(t, hang, COT_DON.ngayDat)),
            trangThaiGoc,
            trangThai: trangThaiMii(trangThaiGoc),
            lyDoHuy: rongThanhNull(o(t, hang, COT_DON.lyDoHuy)),
            vanDon: rongThanhNull(o(t, hang, COT_DON.vanDon)),
            dvvc: rongThanhNull(o(t, hang, COT_DON.dvvc)),
            hanGiao: docNgayVN(o(t, hang, COT_DON.hanGiao)),
            giaoLuc: docNgayVN(o(t, hang, COT_DON.giaoLuc)),
            huyLuc: docNgayVN(o(t, hang, COT_DON.huyLuc)),
            ten: sach(o(t, hang, COT_DON.ten)),
            kho: rongThanhNull(o(t, hang, COT_DON.kho)),
            phanLoai: sach(o(t, hang, COT_DON.phanLoai)),
            soLuongGoc: sach(o(t, hang, COT_DON.soLuong)),
            soLuong: docSoLuong(o(t, hang, COT_DON.soLuong)),
            hoanThanhLuc: docNgayVN(o(t, hang, COT_DON.hoanThanhLuc)),
            modelIdGoc: sach(o(t, hang, COT_DON.modelId)),
            modelId: docMaSo(o(t, hang, COT_DON.modelId)),
            khachTra: docTien(o(t, hang, COT_DON.khachTra)),
            giaoNoiDiaLuc: docNgayVN(o(t, hang, COT_DON.giaoNoiDiaLuc)),
            ghiChu: rongThanhNull(o(t, hang, COT_DON.ghiChu)),
        })
    }
    return { dong, boQua }
}

export interface DonMii {
    sn: string
    dong: DongDonMii[]
    trangThaiGoc: string
    /** null ⇒ chữ lạ hoặc các dòng của đơn ghi trạng thái khác nhau ⇒ không ghi sổ, không đổi trạng thái đã lưu */
    trangThai: TrangThaiMii | null
    ngayDat: Date | null
    hanGiao: Date | null
    giaoLuc: Date | null
    huyLuc: Date | null
    hoanThanhLuc: Date | null
    giaoNoiDiaLuc: Date | null
    vanDon: string | null
    dvvc: string | null
    kien: string | null
    lyDoHuy: string | null
    ghiChu: string | null
    /** Σ "Tổng số tiền Người mua thanh toán" — cột này tính THEO DÒNG (đo: đơn 2 dòng mang 2 số khác nhau). Có dòng không đọc được
     *  ⇒ 0 = chưa biết: số này thành số tiền trên hoá đơn điện tử (lib/hoaDonMii), cộng thiếu một dòng là xuất sai. */
    khachTra: number
    canhBao: string[]
}

const dauVet = (d: DongDonMii) => JSON.stringify({ ...d, soDong: 0 })
const dauTien = <T>(xs: T[]) => xs.find(x => x !== null && x !== undefined && x !== '') ?? null
const khacNhau = (xs: (string | null)[]) => [...new Set(xs.filter((x): x is string => !!x))]

/** Gom dòng theo mã đơn (giữ thứ tự xuất hiện). Dòng giống Y HỆT dòng trước (dán trùng) bị bỏ và đếm. */
export function gomDon(dong: DongDonMii[]): { don: DonMii[]; trungYHet: number } {
    const nhom = new Map<string, DongDonMii[]>()
    const daThay = new Set<string>()
    let trungYHet = 0
    for (const d of dong) {
        const dv = dauVet(d)
        if (daThay.has(dv)) { trungYHet++; continue }
        daThay.add(dv)
        const g = nhom.get(d.sn)
        if (g) g.push(d); else nhom.set(d.sn, [d])
    }
    const don: DonMii[] = []
    for (const [sn, ds] of nhom) {
        const canhBao: string[] = []
        const trangThaiGoc = khacNhau(ds.map(d => d.trangThaiGoc))
        /* So theo NGHĨA, không theo chữ: «Đã hủy» / «Đã huỷ», «Đang giao» / «Đang giao hàng» là một trạng thái. Dòng để trống ô
         * trạng thái (ô gộp khi dán) không tính; chữ lạ giữ nguyên chữ để hai chữ lạ khác nhau vẫn bị coi là khác nhau. */
        const nghia = [...new Set(ds.filter(d => d.trangThaiGoc).map(d => d.trangThai ?? `?${khoaChu(d.trangThaiGoc)}`))]
        let trangThai: TrangThaiMii | null = null
        if (nghia.length > 1) {
            canhBao.push(`các dòng của đơn ghi trạng thái khác nhau: ${trangThaiGoc.map(s => `«${s.slice(0, 40)}»`).join(' / ')}`)
        } else if (!nghia.length || nghia[0].startsWith('?')) {
            canhBao.push(`trạng thái lạ «${(trangThaiGoc[0] || '(trống)').slice(0, 60)}» — chưa biết nghĩa nên chưa ghi sổ`)
        } else {
            trangThai = nghia[0] as TrangThaiMii
        }
        // chỉ MÃ THẬT mới là mã vận đơn (ô ghi «chưa có», «-»… không lưu thành trackingNumber — trang Đơn online hiện + in theo ô đó)
        const vanDon = khacNhau(ds.map(d => (laMaVanDon(d.vanDon) ? d.vanDon : null)))
        /* PHÂN LOẠI ĐÃ GÓI (chủ shop 30/11/2026: "các đơn đã có mã vận đơn thì là đã gói"): «Chờ giao hàng» mà có mã vận đơn
         * ⇒ PROCESSED — tab «Đã xử lý» của Đơn online, nhãn «Đã gói»; chưa có ⇒ giữ READY_TO_SHIP «Chưa gói». CHỈ là phân loại:
         * chưa lên phiếu tới khi bàn giao ĐVVC (TRANG_THAI_GHI_SO_MII). Một dòng có mã là đủ — ô gộp khi dán để trống các dòng
         * sau, như ô trạng thái. */
        if (trangThai === 'READY_TO_SHIP' && vanDon.length) trangThai = 'PROCESSED'
        const kien = khacNhau(ds.map(d => d.kien))
        don.push({
            sn, dong: ds,
            // cùng nghĩa ⇒ chữ đầu tiên (đỡ «Đã hủy / Đã huỷ»); khác nghĩa ⇒ đủ các chữ để chủ shop thấy chỗ vênh
            trangThaiGoc: nghia.length > 1 ? trangThaiGoc.join(' / ') : (trangThaiGoc[0] || ''),
            trangThai,
            ngayDat: dauTien(ds.map(d => d.ngayDat)),
            hanGiao: dauTien(ds.map(d => d.hanGiao)),
            giaoLuc: dauTien(ds.map(d => d.giaoLuc)),
            huyLuc: dauTien(ds.map(d => d.huyLuc)),
            hoanThanhLuc: dauTien(ds.map(d => d.hoanThanhLuc)),
            giaoNoiDiaLuc: dauTien(ds.map(d => d.giaoNoiDiaLuc)),
            vanDon: vanDon.length ? vanDon.join(', ') : null,
            dvvc: dauTien(ds.map(d => d.dvvc)),
            kien: kien.length ? kien.join(', ') : null,
            lyDoHuy: dauTien(ds.map(d => d.lyDoHuy)),
            ghiChu: dauTien(ds.map(d => d.ghiChu)),
            khachTra: ds.some(d => d.khachTra === null) ? 0 : ds.reduce((s, d) => s + (d.khachTra || 0), 0),
            canhBao,
        })
    }
    return { don, trungYHet }
}

// ─── Ghép mã phân loại với hàng trong kho ────────────────────────────────────────

export interface HangKho {
    id: string
    sku: string
    name: string
    bundleId?: string | null
    mergedIntoId?: string | null
    mergedRate?: number | null
    productType?: string | null
}

/** Ánh xạ tay chủ shop khai (SkuMapping platform 'mii', platformSku = model_id). */
export interface AnhXaMii {
    modelId: string
    productId: string | null
    bundleId?: string | null
    heSo: number
}

export type NguonKhop = 'tay' | 'phan-loai' | 'ten'

export interface GoiYHang { id: string; sku: string; name: string }

export interface KhopHang {
    /** mặt hàng CUỐI (đã đi theo con trỏ gộp mã) */
    hang: HangKho | null
    /** số đơn vị kho cho 1 đơn vị trên đơn MII */
    heSo: number
    nguon: NguonKhop | null
    /** mã rút được đã dùng để khớp (nguồn 'phan-loai' / 'ten') */
    ma?: string
    lyDo?: string
    goiY: GoiYHang[]
}

/** Mã hàng so khớp: chữ hoa, bỏ khoảng trắng - _ . / */
export const chuanMa = (s: unknown) => sach(s).toUpperCase().replace(/[\s\-_.\/]/g, '')

const LA_DON_VI = /^\d+([.,]\d+)?(W|KW|CM|MM|M|L|ML|LIT|KG|G|V|A|MAH|INCH|HZ|GB|TB|K|P|X)$/i
/** Mã model kiểu SH…/KS… (SHX9001, SHQ-ZZTEST1, KS-ZZ990CP…) — chỉ dùng để PHÁT HIỆN tên có nhiều mã (mơ hồ). */
const LA_MA_MODEL = /^(SH|KS)[A-Z]*-?[A-Z0-9]*\d/i

/** Rút các "từ" trông như mã hàng (có cả chữ lẫn số, 4–30 ký tự, không phải đơn vị đo như 20W, 22cm). */
export function rutMa(text: unknown): string[] {
    const ra: string[] = []
    for (const tu of sach(text).split(/[^0-9A-Za-z-]+/)) {
        const t = tu.replace(/^-+|-+$/g, '')
        if (t.length < 4 || t.length > 30) continue
        if (!/[A-Za-z]/.test(t) || !/\d/.test(t)) continue
        if (LA_DON_VI.test(t)) continue
        if (!ra.includes(t)) ra.push(t)
    }
    return ra
}

/** Dấu hiệu một dòng hàng là NHIỀU món (combo / bộ N / N cái / xN) — khớp theo tên sẽ trừ sai số lượng. */
export function coDauCombo(ten: unknown): boolean {
    const k = khoaChu(ten)
    return /(^|[^\p{L}\p{N}])(combo|set)([^\p{L}\p{N}]|$)/u.test(k)
        || /bộ\s*\d+/u.test(k)
        || /\d+\s*(cái|chiếc|món|lõi|sản phẩm|sp|hộp|gói)(?![\p{L}])/u.test(k)
        || /(^|\s)x\s*\d+(\s|$)/u.test(k)
        || /\d+\s*x(\s|$)/u.test(k)
}

export class ChiMucKho {
    readonly theoId = new Map<string, HangKho>()
    readonly theoMa = new Map<string, HangKho[]>()
    constructor(hang: HangKho[]) {
        for (const h of hang) {
            this.theoId.set(h.id, h)
            const k = chuanMa(h.sku)
            if (!k) continue
            const ds = this.theoMa.get(k)
            if (ds) ds.push(h); else this.theoMa.set(k, [h])
        }
    }
    /** Gợi ý cho chủ shop: mã kho chứa mã rút được (hoặc ngược lại), tối đa `n`. */
    goiY(ma: string[], n = 5): GoiYHang[] {
        const can = ma.map(chuanMa).filter(m => m.length >= 5)
        if (!can.length) return []
        const ra: GoiYHang[] = []
        for (const [k, ds] of this.theoMa) {
            if (!can.some(c => k.includes(c) || (k.length >= 5 && c.includes(k)))) continue
            for (const h of ds) if (!h.mergedIntoId) { ra.push({ id: h.id, sku: h.sku, name: h.name }); if (ra.length >= n) return ra }
        }
        return ra
    }
}

/** Đi theo con trỏ gộp mã tới mặt hàng cuối (nhân hệ số), chặn combo. */
export function denHangCuoi(kho: ChiMucKho, h: HangKho, heSo: number): { hang: HangKho; heSo: number } | { lyDo: string } {
    let cur = h
    let rate = heSo
    for (let i = 0; i < 5 && cur.mergedIntoId; i++) {
        const dich = kho.theoId.get(cur.mergedIntoId)
        if (!dich) return { lyDo: `mã ${cur.sku} đã gộp sang một mặt hàng không còn trong kho` }
        rate *= Number(cur.mergedRate) || 1
        cur = dich
    }
    if (cur.mergedIntoId) return { lyDo: `mã ${h.sku}: chuỗi gộp mã quá dài` }
    if (cur.bundleId) return { lyDo: `mã ${cur.sku} là COMBO — đơn MII chưa bung combo, hãy nối mã phân loại vào từng mặt hàng` }
    return { hang: cur, heSo: rate }
}

/**
 * Ghép một mã phân loại MII với hàng kho. Thứ tự:
 *   1. ánh xạ TAY (chủ shop khai, có hệ số) — luôn thắng;
 *   2. mã trong TÊN PHÂN LOẠI khớp ĐÚNG MỘT mặt hàng (vd phân loại "SHX9001");
 *   3. mã trong TÊN SẢN PHẨM — chỉ khi sản phẩm MII có đúng một phân loại (`motPhanLoai`), tên không có dấu combo, tên có
 *      ĐÚNG MỘT mã kiểu model và mã đó khớp ĐÚNG MỘT mặt hàng.
 * Còn lại ⇒ chưa nối, kèm gợi ý — chủ shop tự chọn. Không đoán (trừ nhầm kho là hỏng hai sổ một lúc).
 */
export function khopHang(
    sp: { modelId: string; ten?: string | null; phanLoai?: string | null; motPhanLoai?: boolean },
    kho: ChiMucKho,
    tay: Map<string, AnhXaMii>,
): KhopHang {
    const ax = tay.get(sp.modelId)
    if (ax) {
        if (ax.bundleId || !ax.productId) return { hang: null, heSo: 1, nguon: 'tay', lyDo: 'ánh xạ tay trỏ vào COMBO — đơn MII chưa bung combo, hãy nối vào từng mặt hàng', goiY: [] }
        const h = kho.theoId.get(ax.productId)
        if (!h) return { hang: null, heSo: 1, nguon: 'tay', lyDo: 'ánh xạ tay trỏ vào mặt hàng không còn trong kho', goiY: [] }
        const c = denHangCuoi(kho, h, ax.heSo > 0 ? ax.heSo : 1)
        return 'lyDo' in c ? { hang: null, heSo: 1, nguon: 'tay', lyDo: c.lyDo, goiY: [] } : { hang: c.hang, heSo: c.heSo, nguon: 'tay', goiY: [] }
    }

    const maPL = rutMa(sp.phanLoai)
    const maTen = rutMa(sp.ten)
    const goiY = () => kho.goiY([...maPL, ...maTen])

    // 2. mã trong tên phân loại
    const khopPL = new Map<string, { h: HangKho; ma: string }>()
    let mhPL = false
    for (const m of maPL) {
        const ds = kho.theoMa.get(chuanMa(m))
        if (!ds) continue
        if (ds.length > 1) { mhPL = true; continue }
        khopPL.set(ds[0].id, { h: ds[0], ma: m })
    }
    if (khopPL.size === 1 && !mhPL) {
        const [{ h, ma }] = [...khopPL.values()]
        const c = denHangCuoi(kho, h, 1)
        if ('lyDo' in c) return { hang: null, heSo: 1, nguon: null, lyDo: c.lyDo, goiY: goiY() }
        return { hang: c.hang, heSo: c.heSo, nguon: 'phan-loai', ma, goiY: [] }
    }
    if (khopPL.size > 1 || mhPL) return { hang: null, heSo: 1, nguon: null, lyDo: 'tên phân loại khớp nhiều mặt hàng kho', goiY: goiY() }

    // 3. mã trong tên sản phẩm
    if (!sp.motPhanLoai) return { hang: null, heSo: 1, nguon: null, lyDo: 'sản phẩm có nhiều phân loại — chưa tự nối theo tên', goiY: goiY() }
    if (coDauCombo(sp.ten)) return { hang: null, heSo: 1, nguon: null, lyDo: 'tên có dấu hiệu combo/nhiều món — chưa tự nối', goiY: goiY() }
    const maXet = maTen.filter(m => kho.theoMa.has(chuanMa(m)) || LA_MA_MODEL.test(m))
    const maKhac = [...new Set(maXet.map(chuanMa))]
    if (maKhac.length !== 1) {
        return { hang: null, heSo: 1, nguon: null, lyDo: maKhac.length ? `tên có ${maKhac.length} mã hàng — chưa tự nối` : 'không thấy mã hàng trong tên', goiY: goiY() }
    }
    const ds = kho.theoMa.get(maKhac[0])
    if (!ds) return { hang: null, heSo: 1, nguon: null, lyDo: `mã ${maXet[0]} trong tên chưa có trong kho`, goiY: goiY() }
    if (ds.length > 1) return { hang: null, heSo: 1, nguon: null, lyDo: `mã ${maXet[0]} khớp ${ds.length} mặt hàng kho`, goiY: goiY() }
    const c = denHangCuoi(kho, ds[0], 1)
    if ('lyDo' in c) return { hang: null, heSo: 1, nguon: null, lyDo: c.lyDo, goiY: goiY() }
    return { hang: c.hang, heSo: c.heSo, nguon: 'ten', ma: maXet[0], goiY: [] }
}

// ─── Kế hoạch ghi sổ một đơn ─────────────────────────────────────────────────────

export type NguonGia = 'tay' | 'da-luu' | 'bang'

export interface DongKeHoach {
    soDong: number
    modelId: string | null
    ten: string
    phanLoai: string
    soLuong: number | null
    hang: HangKho | null
    heSo: number
    /** số đơn vị trừ kho = round(soLuong × heSo) */
    soLuongKho: number
    donGia: number | null
    nguonGia: NguonGia | null
    thanhTien: number
    nguonKhop: NguonKhop | null
    /** chưa nối: vì sao + gợi ý mặt hàng kho để chủ shop chọn */
    lyDoKhop: string | null
    goiY: GoiYHang[]
    lyDo: string[]
}

export interface GiaDong {
    gia: number | null
    nguon: NguonGia | null
    /** % VAT trong bảng giá — > 0 thì GIỮ đơn (chưa tách VAT cho đơn MII; đo 30/11/2026 mọi mã đều 0%) */
    vat?: number | null
}

export interface KeHoachDon {
    sn: string
    trangThai: TrangThaiMii | null
    /** đủ điều kiện lên phiếu (trạng thái ghi sổ + mọi dòng có hàng, giá, số lượng) */
    ghiDuoc: boolean
    /** lý do CHẶN (rỗng khi ghiDuoc hoặc khi đơn chỉ đơn giản là chưa tới lúc ghi) */
    lyDo: string[]
    dong: DongKeHoach[]
    tong: number
}

export function lapKeHoachDon(
    don: DonMii,
    timGia: (modelId: string, viTri: number) => GiaDong,
    timHang: (d: DongDonMii) => KhopHang,
): KeHoachDon {
    const dong: DongKeHoach[] = don.dong.map((d, i) => {
        const lyDo: string[] = []
        const nhan = `mã ${d.modelId} (${(d.ten || d.phanLoai).slice(0, 50)})`
        if (!d.modelId) lyDo.push(`dòng ${d.soDong}: mã phân loại "${d.modelIdGoc.slice(0, 30) || '(trống)'}" không đọc được`)
        if (!d.soLuong) lyDo.push(`dòng ${d.soDong}: số lượng "${d.soLuongGoc.slice(0, 10) || '(trống)'}" không đọc được`)
        const k: KhopHang = d.modelId ? timHang(d) : { hang: null, heSo: 1, nguon: null, goiY: [] }
        if (d.modelId && !k.hang) lyDo.push(`${nhan}: chưa nối hàng kho${k.lyDo ? ' — ' + k.lyDo : ''}`)
        const g: GiaDong = d.modelId ? timGia(d.modelId, i) : { gia: null, nguon: null }
        if (d.modelId && !(g.gia && g.gia > 0)) lyDo.push(`${nhan}: thiếu giá nhập`)
        // giá tay là chủ shop chốt ⇒ không xét VAT của bảng
        if (d.modelId && g.gia && g.nguon !== 'tay' && g.vat && g.vat > 0) lyDo.push(`${nhan}: giá nhập có VAT ${g.vat}% — chưa hỗ trợ tách VAT cho đơn MII`)
        const soLuong = d.soLuong
        const donGia = g.gia && g.gia > 0 ? g.gia : null
        return {
            soDong: d.soDong, modelId: d.modelId, ten: d.ten, phanLoai: d.phanLoai, soLuong,
            hang: k.hang, heSo: k.heSo,
            soLuongKho: soLuong ? Math.round(soLuong * k.heSo) : 0,
            donGia, nguonGia: donGia ? g.nguon : null,
            thanhTien: donGia && soLuong ? donGia * soLuong : 0,
            nguonKhop: k.hang ? k.nguon : null,
            lyDoKhop: k.hang ? null : (k.lyDo ?? null),
            goiY: k.hang ? [] : k.goiY,
            lyDo,
        }
    })
    const lyDo = [...don.canhBao, ...dong.flatMap(d => d.lyDo)]
    const tong = dong.reduce((s, d) => s + d.thanhTien, 0)
    const ghiDuoc = ghiSoDuoc(don.trangThai) && lyDo.length === 0 && dong.length > 0 && tong > 0
    return { sn: don.sn, trangThai: don.trangThai, ghiDuoc, lyDo, dong, tong }
}

/** Ngày lên phiếu: lúc BÀN GIAO cho ĐVVC (hàng rời kho); thiếu thì ngày đặt; thiếu nữa thì `bayGio`. */
export const ngayBanMii = (don: Pick<DonMii, 'giaoLuc' | 'ngayDat'>, bayGio: Date) => don.giaoLuc || don.ngayDat || bayGio

/** Ghi chú đơn (OnlineOrder.note) — thông tin để đối chiếu, KHÔNG phải doanh thu của mình. */
export function ghiChuDonMii(don: DonMii): string {
    const p: string[] = []
    if (don.khachTra > 0) p.push(`Người mua trả Shopee ${don.khachTra.toLocaleString('vi-VN')}đ (giá bán lẻ của S-Retail, không phải doanh thu)`)
    if (don.kien) p.push(`Kiện ${don.kien}`)
    if (don.lyDoHuy) p.push(don.lyDoHuy)
    if (don.ghiChu) p.push(`NCC ghi chú: ${don.ghiChu}`)
    return p.join(' · ').slice(0, 1000)
}

// ─── Tab "5. Trả hàng hoàn tiền" ─────────────────────────────────────────────────

/**
 * Đo trên tệp thật 07/12/2026 (6 dòng = 6 khiếu nại / 5 đơn): dòng tiêu đề ở dòng 2, khoá là «Mã số khiếu nại» — MỘT đơn có
 * thể có nhiều khiếu nại (khách huỷ yêu cầu rồi mở lại). «Tổng số tiền Hoàn trả» là tiền S-Retail hoàn cho NGƯỜI MUA theo
 * giá bán lẻ, KHÔNG phải tiền của mình (sổ mình đi theo giá nhập trên phiếu) — vụ «Hoàn tiền ngay» ghi 0. Cột «Trạng thái
 * trả hàng» luôn ghi «Không» ⇒ không đọc.
 * Hướng dẫn vận hành của S-Retail (tab đầu tệp): kiện trả / giao thất bại được ĐVVC hoàn về NHÀ CUNG CẤP (kho mình); hàng
 * hư, sai, thiếu, rỗng thì nhà cung cấp khiếu nại S-Retail trong 2 NGÀY kể từ lúc nhận kiện.
 */
export const COT_TRA = {
    maKhieuNai: 'Mã số khiếu nại',
    sn: 'Mã đơn hàng',
    ngayDat: 'Ngày đặt hàng',
    ten: 'Tên sản phẩm',
    phanLoai: 'Phân loại hàng',
    donGia: 'Đơn Giá',
    khieuNaiLuc: 'Thời gian khiếu nại',
    trangThai: 'Trạng thái Trả hàng/Hoàn tiền',
    toanBo: 'Trả hàng/Hoàn tiền toàn bộ Đơn Hàng?',
    soLuong: 'Số lượng Hoàn',
    phuongAn: 'Phương án',
    lyDo: 'Lí do Trả hàng/Hoàn tiền',
    ghiChuKhach: 'Ghi chú của Người mua khi trả hàng',
    tienHoan: 'Tổng số tiền Hoàn trả',
    hoanTienLuc: 'Thời gian hoàn tiền',
    dvvcTra: 'Đơn vị vận chuyển trả hàng',
    vanDonTra: 'Mã vận đơn trả hàng',
    hangVeLuc: 'Thời gian hoàn trả hàng thành công',
    hanPhanHoi: 'Người Bán cần phản hồi trước',
    lyDoKhieuNai: 'Lí Do Khiếu Nại',
    vanDonGiao: 'Mã vận đơn giao hàng',
    xuLyKhieuNai: 'Trạng thái xử lý khiếu nại',
    ghiChu: 'NCC ghi chú',
} as const
export const BAT_BUOC_TRA = [COT_TRA.maKhieuNai, COT_TRA.sn, COT_TRA.trangThai] as const

/** Hạn khiếu nại S-Retail kể từ lúc kiện trả về tới kho (hướng dẫn vận hành của S-Retail). */
export const HAN_KHIEU_NAI_MII_MS = 2 * 86_400_000

/**
 * DANG_TRA «Người mua đang trả hàng» · HANG_DA_VE «Chờ bạn xác nhận hàng trả về» (ĐVVC đã giao kiện trả) · DA_HOAN_TIEN «Đã
 * hoàn tiền cho Người mua» · DA_HUY «Yêu cầu của Người mua đã hủy». Chữ lạ ⇒ KHAC: hiện nguyên văn, KHÔNG đụng sổ.
 */
export type TrangThaiTraMii = 'DANG_TRA' | 'HANG_DA_VE' | 'DA_HOAN_TIEN' | 'DA_HUY' | 'KHAC'
export function trangThaiTraMii(goc: unknown): TrangThaiTraMii {
    const k = khoaChu(goc)
    if (k === 'người mua đang trả hàng') return 'DANG_TRA'
    if (k === 'chờ bạn xác nhận hàng trả về') return 'HANG_DA_VE'
    if (k === 'đã hoàn tiền cho người mua') return 'DA_HOAN_TIEN'
    if (k === 'yêu cầu của người mua đã hủy') return 'DA_HUY'
    return 'KHAC'
}

/** TRA_HANG «Trả hàng & Hoàn tiền» (kiện về kho mình) · HOAN_TIEN «Hoàn tiền ngay» (khách GIỮ hàng). Chữ lạ ⇒ null. */
export type PhuongAnTraMii = 'TRA_HANG' | 'HOAN_TIEN'
export function phuongAnTraMii(goc: unknown): PhuongAnTraMii | null {
    const k = khoaChu(goc).replace(/\s*(&|và)\s*/g, ' & ')
    if (k === 'trả hàng & hoàn tiền') return 'TRA_HANG'
    if (k === 'hoàn tiền ngay') return 'HOAN_TIEN'
    return null
}

export interface VuTraMii {
    soDong: number
    maKhieuNai: string
    sn: string
    ngayDat: Date | null
    ten: string
    phanLoai: string
    /** giá bán lẻ một cái của S-Retail — chỉ để xem */
    donGia: number | null
    khieuNaiLuc: Date | null
    trangThaiGoc: string
    trangThai: TrangThaiTraMii
    /** «Toàn bộ đơn hàng» ⇒ true; chữ khác ⇒ false; ô trống ⇒ null */
    toanBo: boolean | null
    toanBoGoc: string
    soLuong: number | null
    phuongAnGoc: string
    phuongAn: PhuongAnTraMii | null
    lyDo: string | null
    ghiChuKhach: string | null
    /** tiền S-Retail hoàn NGƯỜI MUA — không phải tiền của mình */
    tienHoan: number | null
    hoanTienLuc: Date | null
    dvvcTra: string | null
    /** chỉ mã thật (`laMaVanDon`) */
    vanDonTra: string | null
    /** lúc ĐVVC giao kiện trả về kho mình */
    hangVeLuc: Date | null
    hanPhanHoi: Date | null
    lyDoKhieuNai: string | null
    vanDonGiao: string | null
    xuLyKhieuNai: string | null
    ghiChu: string | null
}

const maVanDonThat = (v: unknown) => (laMaVanDon(v) ? sach(v).replace(/\s+/g, '').toUpperCase() : null)

/** Đọc tab trả hàng. Mã khiếu nại trùng (dán lại dòng) ⇒ giữ dòng SAU CÙNG — tệp cập nhật bằng cách chép đè. */
export function docBangTraHang(t: BangDaTim): { vu: VuTraMii[]; boQua: string[] } {
    const boQua: string[] = []
    const theoMa = new Map<string, VuTraMii>()
    for (let r = t.tieuDe + 1; r < t.dong.length; r++) {
        const hang = t.dong[r] || []
        const soDong = t.dongDau + r
        const maKhieuNai = sach(o(t, hang, COT_TRA.maKhieuNai)).toUpperCase()
        const sn = sach(o(t, hang, COT_TRA.sn)).toUpperCase()
        if (!maKhieuNai && !sn) continue
        if (!/^[0-9A-Z]{8,32}$/.test(maKhieuNai)) { boQua.push(`Tab "${t.ten}" dòng ${soDong}: mã khiếu nại "${maKhieuNai.slice(0, 30)}" không đúng dạng`); continue }
        if (!/^[0-9A-Z]{8,32}$/.test(sn)) { boQua.push(`Tab "${t.ten}" dòng ${soDong}: mã đơn "${sn.slice(0, 30)}" không đúng dạng mã đơn Shopee`); continue }
        const trangThaiGoc = sach(o(t, hang, COT_TRA.trangThai))
        const toanBoGoc = sach(o(t, hang, COT_TRA.toanBo))
        const phuongAnGoc = sach(o(t, hang, COT_TRA.phuongAn))
        const vu: VuTraMii = {
            soDong, maKhieuNai, sn,
            ngayDat: docNgayVN(o(t, hang, COT_TRA.ngayDat)),
            ten: sach(o(t, hang, COT_TRA.ten)),
            phanLoai: sach(o(t, hang, COT_TRA.phanLoai)),
            donGia: docTien(o(t, hang, COT_TRA.donGia)),
            khieuNaiLuc: docNgayVN(o(t, hang, COT_TRA.khieuNaiLuc)),
            trangThaiGoc,
            trangThai: trangThaiTraMii(trangThaiGoc),
            toanBo: toanBoGoc ? khoaChu(toanBoGoc) === 'toàn bộ đơn hàng' : null,
            toanBoGoc,
            soLuong: docSoLuong(o(t, hang, COT_TRA.soLuong)),
            phuongAnGoc,
            phuongAn: phuongAnTraMii(phuongAnGoc),
            lyDo: rongThanhNull(o(t, hang, COT_TRA.lyDo)),
            ghiChuKhach: rongThanhNull(o(t, hang, COT_TRA.ghiChuKhach)),
            tienHoan: docTien(o(t, hang, COT_TRA.tienHoan)),
            hoanTienLuc: docNgayVN(o(t, hang, COT_TRA.hoanTienLuc)),
            dvvcTra: rongThanhNull(o(t, hang, COT_TRA.dvvcTra)),
            vanDonTra: maVanDonThat(o(t, hang, COT_TRA.vanDonTra)),
            hangVeLuc: docNgayVN(o(t, hang, COT_TRA.hangVeLuc)),
            hanPhanHoi: docNgayVN(o(t, hang, COT_TRA.hanPhanHoi)),
            lyDoKhieuNai: rongThanhNull(o(t, hang, COT_TRA.lyDoKhieuNai)),
            vanDonGiao: maVanDonThat(o(t, hang, COT_TRA.vanDonGiao)),
            xuLyKhieuNai: rongThanhNull(o(t, hang, COT_TRA.xuLyKhieuNai)),
            ghiChu: rongThanhNull(o(t, hang, COT_TRA.ghiChu)),
        }
        if (theoMa.has(maKhieuNai)) boQua.push(`Tab "${t.ten}" dòng ${soDong}: mã khiếu nại trùng dòng ${theoMa.get(maKhieuNai)!.soDong} — lấy dòng sau`)
        theoMa.set(maKhieuNai, vu)
    }
    return { vu: [...theoMa.values()], boQua }
}

/**
 * Khiếu nại ĐẠI DIỆN cho một đơn: bỏ khiếu nại khách đã huỷ nếu còn cái khác; trong số còn lại lấy cái MỞ SAU CÙNG (giờ
 * khiếu nại, rồi thứ tự dòng). Đo 07/12/2026: một đơn có khiếu nại đầu «đã hủy», khiếu nại sau «Người mua đang trả hàng».
 */
export function vuDaiDien(ds: VuTraMii[]): VuTraMii | null {
    if (!ds.length) return null
    const conMo = ds.filter(v => v.trangThai !== 'DA_HUY')
    const nhom = conMo.length ? conMo : ds
    return [...nhom].sort((a, b) =>
        ((a.khieuNaiLuc?.getTime() ?? 0) - (b.khieuNaiLuc?.getTime() ?? 0)) || (a.soDong - b.soDong)).pop()!
}

/**
 * Tình trạng phiếu bán của đơn, đọc từ sổ:
 *  - 'song'        phiếu còn hiệu lực (S-Retail đang nợ theo giá nhập)
 *  - 'cho-hang'    đường này đã huỷ phiếu vì S-Retail hoàn tiền, kiện CHƯA ghi về nguyên vẹn (dấu chờ hàng về)
 *  - 'da-tra'      đường này đã huỷ phiếu và đã cộng kho
 *  - 'huy-khac'    phiếu bị huỷ bởi đường khác (đơn «Đã hủy», huỷ tay…) — không đụng
 *  - 'khong-co'    đơn chưa lên phiếu
 */
export type PhieuTraMii = 'song' | 'cho-hang' | 'da-tra' | 'huy-khac' | 'khong-co'

export interface BoiCanhTraMii {
    phieu: PhieuTraMii
    /** lần trạm quay ghi nhận kiện hoàn của đơn (lib/donHoanTienSan hangVeTuGhiChu, CHỈ dòng từ mốc vụ — locDongTramTheoVu):
     *  'chua' = chưa ghi */
    hangVe: 'nguyen-ven' | 'khac' | 'kho-hu' | 'chua'
    /** tổng số lượng các dòng của đơn (đơn đã lưu) — đối chiếu «Số lượng Hoàn» */
    soLuongDon: number
}

/**
 * Việc với sổ của MỘT đơn có vụ trả (chỉ dựa vào khiếu nại đại diện):
 *  - 'dao-cong-kho' huỷ phiếu + xoá nợ + đảo doanh thu VÀ giá vốn + cộng kho — kiện trả đã về NGUYÊN VẸN (sự thật ở kho)
 *  - 'dao-cho-hang' huỷ phiếu + xoá nợ + đảo doanh thu, GIỮ giá vốn, chờ kiện về nguyên vẹn mới cộng kho — S-Retail đã hoàn
 *                   tiền người mua cho vụ TRẢ HÀNG (luật «cộng kho khi hàng hoàn về» chủ shop chọn 02/12/2026)
 *  - 'cong-kho-cho' phiếu đã ở 'cho-hang' và trạm quay vừa ghi kiện về nguyên vẹn ⇒ cộng kho + đảo giá vốn (lưới đỡ — trạm
 *                   quay tự làm việc này lúc bấm, lượt đọc chỉ làm nốt nếu lần đó hỏng)
 *  - 'cho-chu-shop' Kengi KHÔNG tự quyết: «Hoàn tiền ngay» (khách giữ hàng — chưa rõ S-Retail có trừ tiền đơn này không),
 *                   trả một phần, chữ lạ
 *  - 'khong'        chưa tới lúc / không có gì để làm
 */
export type ViecTraMii = 'dao-cong-kho' | 'dao-cho-hang' | 'cong-kho-cho' | 'cho-chu-shop' | 'khong'

export function quyetDinhTraMii(vu: VuTraMii, bc: BoiCanhTraMii): { viec: ViecTraMii; lyDo: string } {
    const v = (viec: ViecTraMii, lyDo: string) => ({ viec, lyDo })
    if (bc.phieu === 'khong-co') return v('khong', 'đơn chưa lên phiếu bán — không có gì để đảo')
    if (bc.phieu === 'huy-khac') return v('khong', 'phiếu bán đã bị huỷ bởi đường khác')
    if (bc.phieu === 'da-tra') return v('khong', 'đã nhận hàng trả, đã cộng kho')
    if (bc.phieu === 'cho-hang') {
        return bc.hangVe === 'nguyen-ven'
            ? v('cong-kho-cho', 'kiện trả đã về nguyên vẹn — cộng kho + đảo giá vốn')
            : v('khong', bc.hangVe === 'chua' ? 'đã huỷ phiếu, chờ kiện trả về' : 'kiện trả về không nguyên vẹn — không cộng kho bán')
    }
    // phiếu còn sống
    if (vu.trangThai === 'DA_HUY') return v('khong', 'người mua đã huỷ yêu cầu trả hàng')
    if (vu.phuongAn === null) return v('cho-chu-shop', `phương án "${vu.phuongAnGoc || '(trống)'}" chưa từng gặp — xem tay`)
    if (vu.toanBo !== true) return v('cho-chu-shop', `trả MỘT PHẦN đơn ("${vu.toanBoGoc || '(trống)'}") — xử lý tay`)
    if (vu.soLuong !== null && bc.soLuongDon > 0 && vu.soLuong < bc.soLuongDon) {
        return v('cho-chu-shop', `hoàn ${vu.soLuong}/${bc.soLuongDon} cái dù ghi «toàn bộ đơn» — xử lý tay`)
    }
    if (vu.phuongAn === 'HOAN_TIEN') {
        return v('cho-chu-shop', vu.trangThai === 'DA_HOAN_TIEN'
            ? 'S-Retail đã hoàn tiền, khách GIỮ hàng — chưa rõ S-Retail có trừ tiền đơn này của mình không (đối chiếu email đối soát tuần)'
            : 'yêu cầu hoàn tiền không trả hàng — chờ kết quả')
    }
    // Trả hàng & Hoàn tiền: kiện về kho mình
    if (bc.hangVe === 'nguyen-ven') return v('dao-cong-kho', 'kiện trả đã về nguyên vẹn — nhập lại kho, huỷ phiếu, xoá nợ S-Retail')
    if (vu.trangThai === 'DA_HOAN_TIEN') {
        return v('dao-cho-hang', bc.hangVe === 'chua'
            ? 'S-Retail đã hoàn tiền người mua — huỷ phiếu, xoá nợ; kiện về nguyên vẹn mới cộng kho'
            : 'S-Retail đã hoàn tiền người mua — huỷ phiếu, xoá nợ; kiện về không nguyên vẹn nên không cộng kho bán')
    }
    if (vu.trangThai === 'KHAC') return v('khong', `trạng thái "${vu.trangThaiGoc}" chưa từng gặp — chưa đụng sổ`)
    // trạm quay đã kiểm kiện (dù tệp còn ghi «đang trả») — nói đúng kết quả kiểm, đừng bảo «chờ trạm quay»
    if (bc.hangVe === 'khac') return v('khong', 'kiện trả về KHÔNG nguyên vẹn — khiếu nại S-Retail (2 ngày); S-Retail hoàn tiền người mua thì huỷ phiếu, không cộng kho bán')
    if (bc.hangVe === 'kho-hu') return v('khong', 'hàng trả đã vào Kho Hư Hỏng — S-Retail hoàn tiền người mua thì huỷ phiếu')
    return v('khong', vu.trangThai === 'HANG_DA_VE' ? 'kiện trả đã về theo ĐVVC — chờ trạm quay kiểm hàng' : 'người mua đang gửi trả — chờ kiện về')
}

/** Hạn khiếu nại S-Retail (2 ngày kể từ lúc kiện về) — null khi chưa biết giờ kiện về. */
export const hanKhieuNaiMii = (hangVeLuc: Date | null | undefined) => (hangVeLuc ? new Date(hangVeLuc.getTime() + HAN_KHIEU_NAI_MII_MS) : null)

// ─── Dòng trạm quay có thuộc vụ trả này không (07/12/2026) ────────────────────────
// Trạm quay ghi «[Nhận hàng hoàn] 14:20 05/12/2026 — Nguyên vẹn — …» vào ghi chú ĐƠN (đơn MII không có phiếu trả). Đọc dòng
// CUỐI mà không xét giờ thì một lần quét nhầm cũ (đo trên prod 07/12: một đơn MII còn «Đã gói», chưa giao, đã bị quét
// «nguyên vẹn» ở trạm nhận hàng hoàn) sẽ thành «kiện trả đã về» của vụ trả SAU NÀY ⇒ huỷ phiếu + cộng kho khi kiện còn ở
// chỗ người mua. Kiện trả của một vụ chỉ có thể về SAU khi vụ đó bắt đầu.

/** Giờ của một dòng trạm quay (giờ VN, onlineOrders/hangHoanHu ghi bằng toLocaleString 'vi-VN' «14:20 05/12/2026»; nhận cả
 *  «05/12/2026 14:20») → Date; dòng tạm không có giờ («[Vào kho hư hỏng] (đang chuyển)») / chữ hỏng ⇒ null. */
export function gioDongTramMii(dong: string | null | undefined): Date | null {
    const dau = String(dong || '').split(' — ')[0]
    const n = /(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(dau)
    const g = /(\d{1,2}):(\d{2})/.exec(dau)
    if (!n || !g) return null
    const d = +n[1], mo = +n[2], y = +n[3], h = +g[1], mi = +g[2]
    if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null
    const t = Date.UTC(y, mo - 1, d, h, mi)
    if (new Date(t).getUTCDate() !== d) return null
    return new Date(t - LECH_VN_MS)
}

/** Mốc xét kiện trả của MỘT vụ: đầu NGÀY (giờ VN) của mốc SỚM NHẤT trong vụ (khiếu nại / hoàn tiền / ĐVVC báo kiện về — lấy
 *  sớm nhất cho chắc, tệp gõ tay có thể lệch). Tệp không ghi mốc nào ⇒ đầu ngày phiếu bán (bàn giao). Không có gì ⇒ null. */
export function mocKienTraMii(vu: Pick<VuTraMii, 'khieuNaiLuc' | 'hoanTienLuc' | 'hangVeLuc'>, ngayPhieu?: Date | null): Date | null {
    const moc = [vu.khieuNaiLuc, vu.hoanTienLuc, vu.hangVeLuc].filter((x): x is Date => !!x && !isNaN(x.getTime())).map(x => x.getTime())
    const goc = moc.length ? Math.min(...moc) : (ngayPhieu && !isNaN(new Date(ngayPhieu).getTime()) ? new Date(ngayPhieu).getTime() : null)
    if (goc === null) return null
    const vn = goc + LECH_VN_MS
    return new Date(vn - (((vn % 86_400_000) + 86_400_000) % 86_400_000) - LECH_VN_MS)
}

/** Ghi chú đơn chỉ còn những dòng trạm quay THUỘC vụ này (ghi từ mốc trở đi). Có mốc thì:
 *   · «[Nhận hàng hoàn]» phải ĐỌC ĐƯỢC giờ và không sớm hơn mốc — không chứng minh được ⇒ bỏ (coi như kiện chưa về: thà chờ
 *     còn hơn huỷ phiếu + cộng kho oan);
 *   · «[Vào kho hư hỏng]» chỉ bỏ khi CHẮC là cũ hơn mốc (dòng này chỉ chặn ghi sổ, giữ lại không bao giờ ghi oan).
 *  Không có mốc ⇒ giữ nguyên ghi chú. */
export function locDongTramTheoVu(ghiChu: string | null | undefined, moc: Date | null): string | null {
    if (ghiChu == null || !moc) return ghiChu ?? null
    return String(ghiChu).split(/\r?\n/).filter(l => {
        const t = l.trim()
        if (t.startsWith(DAU_NHAN_HOAN)) { const g = gioDongTramMii(t.slice(DAU_NHAN_HOAN.length)); return !!g && g.getTime() >= moc.getTime() }
        if (t.startsWith(DAU_VAO_KHO_HU)) { const g = gioDongTramMii(t.slice(DAU_VAO_KHO_HU.length)); return !g || g.getTime() >= moc.getTime() }
        return true
    }).join('\n')
}
