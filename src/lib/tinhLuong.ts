// ─────────────────────────────────────────────────────────────────────────────
//  BỘ TÍNH LƯƠNG MỘT CHỖ (02/12/2026) — bảng lương tháng (routes/payroll.ts), quyết toán TNCN năm
//  (lib/quyetToanTncn.ts), trang biểu thuế (GET /api/payroll/bieu-thue) cùng gọi vào đây. Trước ngày này
//  có HAI biểu luỹ tiến chép tay (payroll.ts tháng, quyetToanTncn.ts năm) + một bản ở trang web "Bảng lương
//  & BHXH" tự tính lương rồi gửi số lên — ba chỗ ba số. Chủ shop duyệt 02/12/2026: "Lương kế toán" làm
//  chuẩn, mọi màn đọc số do MÁY CHỦ tính.
//
//  1. Biểu thuế TNCN luỹ tiến từng phần theo NĂM KỲ TÍNH THUẾ (năm của ngày TRẢ lương — khoản 3 Điều 8
//     Luật Thuế TNCN 109/2025/QH15, xem namKyTinhThueLuong ở lib/giamTruGiaCanh):
//       kỳ ≤ 2025 — 7 bậc (Điều 22 Luật 04/2007/QH12 sửa đổi): tháng 5/10/18/32/52/80tr ⇒ 5…35%
//       kỳ ≥ 2026 — 5 bậc (Điều 9 Luật 109/2025/QH15, áp từ kỳ tính thuế 2026 với thu nhập từ tiền lương,
//                   tiền công): tháng ≤10 / ≤30 / ≤60 / ≤100tr / trên ⇒ 5 / 10 / 20 / 30 / 35%
//     Biểu NĂM = biểu tháng × 12 (quyết toán).
//  2. Trần đóng bảo hiểm bắt buộc theo THÁNG của kỳ lương:
//       BHXH, BHYT: 20 × lương cơ sở (từ 01/07/2025 gọi là "mức tham chiếu", Luật BHXH 41/2024/QH15)
//       BHTN: 20 × lương tối thiểu vùng nơi người lao động làm việc (Luật Việc làm)
//     Bản cũ KHÔNG có trần ⇒ người lương 60tr bị trừ BHXH trên cả 60tr (thừa ~1,3tr/tháng phần người LĐ).
//  3. Nền đóng BH = lương theo hợp đồng (Employee.baseSalary), KHÔNG chia theo ngày công, KHÔNG gồm thưởng /
//     phụ cấp nhập thêm (trang "Bảng lương & BHXH" cũ lấy cả lương sau ngày công + thưởng làm nền).
//  ⚠ Chưa làm: tháng nghỉ không lương ≥ 14 ngày thì không đóng BHXH; phần làm thêm giờ trả cao hơn được miễn
//    TNCN; phụ cấp miễn thuế (ăn trưa…). Bảng lương hiện đánh thuế trên toàn bộ tổng thu nhập nhập vào.
// ─────────────────────────────────────────────────────────────────────────────

import { giamTruThang, mucGiamTruGiaCanh } from './giamTruGiaCanh'

/** Một bậc thuế: phần thu nhập tính thuế tới `den` (đồng) chịu `thueSuat` (0,05 = 5%). Bậc cuối den = Infinity. */
export interface BacThue { den: number; thueSuat: number }

/** Kỳ tính thuế đầu tiên áp biểu 5 bậc. */
export const NAM_BIEU_5_BAC = 2026

const TR = 1_000_000
const BIEU_THANG_7_BAC: readonly BacThue[] = [
    { den: 5 * TR, thueSuat: 0.05 }, { den: 10 * TR, thueSuat: 0.10 }, { den: 18 * TR, thueSuat: 0.15 },
    { den: 32 * TR, thueSuat: 0.20 }, { den: 52 * TR, thueSuat: 0.25 }, { den: 80 * TR, thueSuat: 0.30 },
    { den: Infinity, thueSuat: 0.35 },
]
const BIEU_THANG_5_BAC: readonly BacThue[] = [
    { den: 10 * TR, thueSuat: 0.05 }, { den: 30 * TR, thueSuat: 0.10 }, { den: 60 * TR, thueSuat: 0.20 },
    { den: 100 * TR, thueSuat: 0.30 }, { den: Infinity, thueSuat: 0.35 },
]

function namKy(nam: number): number {
    const n = Number(nam)
    // Cùng biên với bảng giảm trừ gia cảnh: năm lạ ⇒ NÉM, đừng lặng lẽ áp biểu của năm khác
    mucGiamTruGiaCanh(n)
    return n
}

/** Biểu thuế THÁNG của kỳ tính thuế `nam`. */
export function bieuThueThang(nam: number): { nam: number; bac: BacThue[]; canCu: string } {
    const n = namKy(nam)
    return n >= NAM_BIEU_5_BAC
        ? { nam: n, bac: BIEU_THANG_5_BAC.map(b => ({ ...b })), canCu: 'Điều 9 Luật Thuế TNCN 109/2025/QH15 (biểu 5 bậc, từ kỳ tính thuế 2026)' }
        : { nam: n, bac: BIEU_THANG_7_BAC.map(b => ({ ...b })), canCu: 'Điều 22 Luật Thuế TNCN 04/2007/QH12 sửa đổi (biểu 7 bậc)' }
}

/** Biểu thuế NĂM (quyết toán) = biểu tháng × 12. */
export function bieuThueNam(nam: number): { nam: number; bac: BacThue[]; canCu: string } {
    const t = bieuThueThang(nam)
    return { ...t, bac: t.bac.map(b => ({ den: b.den === Infinity ? Infinity : b.den * 12, thueSuat: b.thueSuat })) }
}

/** Chia thu nhập tính thuế theo từng bậc: phần rơi vào bậc + thuế của phần đó (bậc không có thu nhập ⇒ 0). */
export function chiaTheoBac(thuNhapTinhThue: number, bac: readonly BacThue[]) {
    const tn = Math.max(0, Number(thuNhapTinhThue) || 0)
    let tu = 0
    return bac.map(b => {
        const phan = Math.max(0, Math.min(tn, b.den) - tu)
        const dong = { tu, den: b.den, thueSuat: b.thueSuat, phanChiuThue: phan, thue: phan * b.thueSuat }
        tu = b.den
        return dong
    })
}

/** Thuế luỹ tiến từng phần (làm tròn đồng). */
export function thueLuyTien(thuNhapTinhThue: number, bac: readonly BacThue[]): number {
    return Math.round(chiaTheoBac(thuNhapTinhThue, bac).reduce((s, d) => s + d.thue, 0))
}

export const thueTncnThang = (thuNhapTinhThue: number, nam: number) => thueLuyTien(thuNhapTinhThue, bieuThueThang(nam).bac)
export const thueTncnNam = (thuNhapTinhThue: number, nam: number) => thueLuyTien(thuNhapTinhThue, bieuThueNam(nam).bac)

// ─── Bảo hiểm bắt buộc ───────────────────────────────────────────────────────

/** Tỷ lệ đóng (Luật BHXH, Luật BHYT, Luật Việc làm). DN 17,5% BHXH = 14% hưu trí-tử tuất + 3% ốm đau-thai sản
 *  + 0,5% tai nạn lao động-bệnh nghề nghiệp. */
export const TY_LE_BH = {
    nld: { bhxh: 0.08, bhyt: 0.015, bhtn: 0.01 },
    dn: { bhxh: 0.175, bhyt: 0.03, bhtn: 0.01 },
} as const

/** Lương cơ sở / mức tham chiếu — xếp theo `tu` TĂNG dần. Không khai trước 07/2019: không có kỳ lương nào trước đó. */
export const BANG_LUONG_CO_SO: readonly { tu: string; muc: number; canCu: string }[] = [
    { tu: '2019-07-01', muc: 1_490_000, canCu: 'NĐ 38/2019/NĐ-CP' },
    { tu: '2023-07-01', muc: 1_800_000, canCu: 'NĐ 24/2023/NĐ-CP' },
    { tu: '2024-07-01', muc: 2_340_000, canCu: 'NĐ 73/2024/NĐ-CP' },
    { tu: '2026-07-01', muc: 2_530_000, canCu: 'NĐ 161/2026/NĐ-CP' },
]

/** Lương tối thiểu tháng theo vùng I–IV — xếp theo `tu` TĂNG dần. */
export const BANG_LUONG_TOI_THIEU_VUNG: readonly { tu: string; vung: readonly [number, number, number, number]; canCu: string }[] = [
    { tu: '2020-01-01', vung: [4_420_000, 3_920_000, 3_430_000, 3_070_000], canCu: 'NĐ 90/2019/NĐ-CP' },
    { tu: '2022-07-01', vung: [4_680_000, 4_160_000, 3_640_000, 3_250_000], canCu: 'NĐ 38/2022/NĐ-CP' },
    { tu: '2024-07-01', vung: [4_960_000, 4_410_000, 3_860_000, 3_450_000], canCu: 'NĐ 74/2024/NĐ-CP' },
    { tu: '2026-01-01', vung: [5_310_000, 4_730_000, 4_140_000, 3_700_000], canCu: 'NĐ 293/2025/NĐ-CP' },
]

export type Vung = 1 | 2 | 3 | 4

/** Vùng lương tối thiểu hợp lệ (1–4); trống ⇒ null (để bên gọi lấy mặc định), sai ⇒ NÉM. */
export function docVung(v: unknown): Vung | null {
    if (v === undefined || v === null || v === '') return null
    const n = Number(v)
    if (n === 1 || n === 2 || n === 3 || n === 4) return n
    throw new RangeError(`Vùng lương tối thiểu phải là 1, 2, 3 hoặc 4 (nhận "${String(v)}")`)
}

/** Kỳ lương 'YYYY-MM' hợp lệ. */
export function laKyLuong(ky: unknown): ky is string {
    return typeof ky === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(ky)
}

export const kyLuongCua = (nam: number, thang: number) => `${nam}-${String(thang).padStart(2, '0')}`

/** Trần nền đóng BH của kỳ lương `kyLuong` ('YYYY-MM'): mức hiệu lực tại NGÀY ĐẦU tháng đó. */
export function tranDongBaoHiem(kyLuong: string, vung: Vung = 1) {
    if (!laKyLuong(kyLuong)) throw new RangeError(`Kỳ lương phải dạng YYYY-MM (nhận "${String(kyLuong)}")`)
    const ngay = `${kyLuong}-01`
    const lcs = [...BANG_LUONG_CO_SO].reverse().find(m => m.tu <= ngay)
    const lttv = [...BANG_LUONG_TOI_THIEU_VUNG].reverse().find(m => m.tu <= ngay)
    if (!lcs || !lttv) throw new RangeError(`Chưa khai lương cơ sở / lương tối thiểu vùng cho kỳ ${kyLuong} (bảng chỉ có từ ${BANG_LUONG_TOI_THIEU_VUNG[0].tu.slice(0, 7)})`)
    const toiThieuVung = lttv.vung[vung - 1]
    return {
        kyLuong, vung,
        luongCoSo: lcs.muc,
        luongToiThieuVung: toiThieuVung,
        /** Trần nền BHXH + BHYT = 20 × lương cơ sở / mức tham chiếu. */
        tranBhxhBhyt: 20 * lcs.muc,
        /** Trần nền BHTN = 20 × lương tối thiểu vùng. */
        tranBhtn: 20 * toiThieuVung,
        canCu: `Lương cơ sở ${lcs.canCu}; lương tối thiểu vùng ${lttv.canCu}`,
    }
}

// ─── Một dòng lương ──────────────────────────────────────────────────────────

export interface DauVaoLuong {
    /** Lương theo hợp đồng / tháng — cũng là nền đóng BH (trước trần). */
    luongCoBan: number
    /** Ngày công thực tế; trống ⇒ đủ công (= ngày công chuẩn). */
    ngayCong?: number | null
    /** Ngày công chuẩn của tháng; trống / ≤ 0 ⇒ 26. */
    ngayChuan?: number | null
    /** Phụ cấp, thưởng nhập thêm trong tháng (chịu thuế, KHÔNG vào nền BH). */
    phuCap?: number | null
    /** Tiền làm thêm giờ (chịu thuế toàn bộ — xem ⚠ đầu tệp). */
    lamThem?: number | null
    nguoiPhuThuoc?: number | null
    /** Năm kỳ tính thuế — mức giảm trừ gia cảnh + biểu thuế. */
    namKyTinhThue: number
    /** Kỳ lương 'YYYY-MM' — trần đóng BH theo tháng. */
    kyLuong: string
    vung?: Vung | null
}

const tron = (v: unknown) => Math.round(Number(v) || 0)

export function tinhDongLuong(v: DauVaoLuong) {
    const ngayChuan = Number(v.ngayChuan) > 0 ? Number(v.ngayChuan) : 26
    const ngayCong = v.ngayCong !== undefined && v.ngayCong !== null && Number.isFinite(Number(v.ngayCong)) ? Number(v.ngayCong) : ngayChuan
    const luongHopDong = Math.max(0, tron(v.luongCoBan))
    const luongTheoCong = tron(luongHopDong * ngayCong / ngayChuan)
    const phuCap = tron(v.phuCap)
    const lamThem = tron(v.lamThem)
    const tongThuNhap = luongTheoCong + phuCap + lamThem

    const tran = tranDongBaoHiem(v.kyLuong, v.vung || 1)
    const nenBhxhBhyt = Math.min(luongHopDong, tran.tranBhxhBhyt)
    const nenBhtn = Math.min(luongHopDong, tran.tranBhtn)
    const bhxhNld = tron(nenBhxhBhyt * TY_LE_BH.nld.bhxh)
    const bhytNld = tron(nenBhxhBhyt * TY_LE_BH.nld.bhyt)
    const bhtnNld = tron(nenBhtn * TY_LE_BH.nld.bhtn)
    const bhxhDn = tron(nenBhxhBhyt * TY_LE_BH.dn.bhxh)
    const bhytDn = tron(nenBhxhBhyt * TY_LE_BH.dn.bhyt)
    const bhtnDn = tron(nenBhtn * TY_LE_BH.dn.bhtn)
    const bhNld = bhxhNld + bhytNld + bhtnNld
    const bhDn = bhxhDn + bhytDn + bhtnDn

    const nguoiPhuThuoc = Math.max(0, Math.floor(Number(v.nguoiPhuThuoc) || 0))
    const giamTru = giamTruThang(v.namKyTinhThue, nguoiPhuThuoc)
    // Tên trường giữ như bảng lương cũ: "thu nhập chịu thuế" ở đây = tổng thu nhập − BH người LĐ
    const sauBaoHiem = Math.max(0, tongThuNhap - bhNld)
    const thuNhapTinhThue = Math.max(0, sauBaoHiem - giamTru.banThan - giamTru.nguoiPhuThuoc)
    const thue = thueTncnThang(thuNhapTinhThue, v.namKyTinhThue)
    const thucLinh = tongThuNhap - bhNld - thue

    return {
        ngayCong, ngayChuan, luongHopDong, luongTheoCong, phuCap, lamThem, tongThuNhap,
        nenBhxhBhyt, nenBhtn, chamTranBhxh: luongHopDong > tran.tranBhxhBhyt, chamTranBhtn: luongHopDong > tran.tranBhtn,
        bhxhNld, bhytNld, bhtnNld, bhNld, bhxhDn, bhytDn, bhtnDn, bhDn,
        nguoiPhuThuoc, giamTruBanThan: giamTru.banThan, giamTruPhuThuoc: giamTru.nguoiPhuThuoc,
        sauBaoHiem, thuNhapTinhThue, thue, thucLinh,
        /** Tổng chi phí doanh nghiệp = tổng thu nhập + BH phần doanh nghiệp. */
        chiPhiDoanhNghiep: tongThuNhap + bhDn,
        tran,
    }
}

/** Thông tin cho màn hình: biểu tháng + năm, mức giảm trừ, trần BH của một kỳ — KHÔNG để trang web chép tay biểu. */
export function thongTinBieuThue(nam: number, kyLuong?: string | null, vung?: Vung | null) {
    const thang = bieuThueThang(nam)
    const namBieu = bieuThueNam(nam)
    const gt = mucGiamTruGiaCanh(nam)
    const hienBac = (bac: BacThue[]) => bac.map((b, i) => ({
        bac: i + 1,
        tu: i === 0 ? 0 : bac[i - 1].den,
        den: b.den === Infinity ? null : b.den,
        thueSuat: b.thueSuat,
    }))
    return {
        nam: thang.nam,
        soBac: thang.bac.length,
        canCu: thang.canCu,
        bacThang: hienBac(thang.bac),
        bacNam: hienBac(namBieu.bac),
        giamTru: { banThanThang: gt.banThanThang, nguoiPhuThuocThang: gt.nguoiPhuThuocThang, canCu: gt.canCu },
        tyLe: TY_LE_BH,
        tran: kyLuong ? tranDongBaoHiem(kyLuong, vung || 1) : null,
    }
}
