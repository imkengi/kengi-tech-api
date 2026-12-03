/**
 * LUẬT THUẾ HỘ, CÁ NHÂN KINH DOANH THEO NĂM — MỘT CHỖ DUY NHẤT.
 *
 * Soát lại ngày 03/12/2026. Ngưỡng của hộ kinh doanh đổi BA lần trong một năm, và mỗi lần
 * mã chỉ đuổi theo được một phần — có lúc cùng một cửa hàng bị ba màn hình nói ba ngưỡng khác
 * nhau. Nên gom vào đây, mọi nơi khác đọc từ đây:
 *
 *   - ≤ 2025: 100 triệu/năm (Thông tư 40/2021/TT-BTC).
 *   - Luật Thuế GTGT 48/2024: 200 triệu từ 2026 → Luật 149/2025/QH15 (11/12/2025) nâng lên 500 triệu,
 *     NĐ 68/2026/NĐ-CP cũng ghi 500 triệu.
 *   - 24/4/2026 Quốc hội sửa luật, bỏ con số cứng khỏi luật và giao Chính phủ quy định;
 *     NĐ 141/2026/NĐ-CP (29/4/2026, sửa NĐ 68/2026) đặt 1 TỶ đồng/năm, áp từ 01/01/2026.
 *
 * Từ kỳ 2026 (theo NĐ 68/2026 sửa bởi NĐ 141/2026 và Luật Thuế TNCN 109/2025/QH15):
 *   - Doanh thu năm ≤ 1 tỷ: không nộp GTGT, TNCN; chỉ thông báo doanh thu năm (mẫu 01/TKN-CNKD,
 *     Thông tư 18/2026/TT-BTC) chậm nhất 31/01 năm sau.
 *   - Trên 1 tỷ: GTGT = tỷ lệ ngành × TOÀN BỘ doanh thu (không trừ 1 tỷ).
 *   - TNCN: trên 1 tỷ tới 3 tỷ = (doanh thu − 1 tỷ) × tỷ lệ ngành, hoặc hộ chọn 15% × (doanh thu − chi phí);
 *           trên 3 tỷ tới 50 tỷ = 17% × (doanh thu − chi phí hợp lý); trên 50 tỷ = 20%.
 *   - Doanh thu bán qua sàn vẫn CỘNG GỘP để xét ngưỡng; phần thuế sàn đã khấu trừ là tiền đã nộp.
 *   - Lệ phí môn bài chấm dứt thu từ 01/01/2026 cho cả doanh nghiệp lẫn hộ kinh doanh
 *     (khoản 7 Điều 10 Nghị quyết 198/2025/QH15). Nghĩa vụ các năm trước vẫn còn.
 *
 * Các văn bản trên đọc qua bài tổng hợp của cơ quan nhà nước và nhà cung cấp phần mềm kế toán,
 * chưa đọc nguyên văn nghị định. Luật đổi thì sửa ở đây trước, rồi chạy scripts/check-hkd-transition.ts
 * (phần «hàm thuần») và scripts/check-tax-audit.ts, check-tax-calendar.ts.
 */

/** Doanh thu năm vượt mức này thì TNCN tính trên THU NHẬP (17%), không theo tỷ lệ doanh thu. */
export const NGUONG_TNCN_THEO_THU_NHAP = 3_000_000_000
/** Doanh thu năm vượt mức này thì thuế suất TNCN trên thu nhập là 20%. */
export const NGUONG_TNCN_THUE_SUAT_20 = 50_000_000_000
/** Thuế suất TNCN trên thu nhập — Luật Thuế TNCN 109/2025/QH15. */
export const THUE_SUAT_TNCN_THU_NHAP = { bac15: 0.15, bac17: 0.17, bac20: 0.2 } as const

/**
 * Hộ / cá nhân kinh doanh hay doanh nghiệp? Cài đặt cửa hàng có HAI giá trị cùng nghĩa HKD:
 * 'household' (hộ kinh doanh) và 'individual' (cá nhân kinh doanh) — cùng một chế độ thuế.
 * Nhiều chỗ từng chỉ so 'household' ⇒ cửa hàng khai 'individual' bị coi là doanh nghiệp: lịch
 * thuế sinh tờ khai GTGT khấu trừ, tạm nộp TNDN, báo cáo tài chính — những thứ hộ không phải làm.
 */
export function laHoKinhDoanh(businessType: unknown): boolean {
    const b = String(businessType ?? '').trim().toLowerCase()
    return b === 'household' || b === 'individual'
}

/** Ngưỡng doanh thu năm KHÔNG phải nộp GTGT và TNCN của hộ, cá nhân kinh doanh. */
export function nguongChiuThueHKD(nam: number): number {
    return nam >= 2026 ? 1_000_000_000 : 100_000_000
}

/** Căn cứ của ngưỡng — để mọi màn hình dẫn cùng một văn bản. */
export function canCuNguongHKD(nam: number): string {
    return nam >= 2026
        ? 'NĐ 68/2026/NĐ-CP, sửa đổi bởi NĐ 141/2026/NĐ-CP: doanh thu năm từ 1 tỷ đồng trở xuống không phải nộp thuế GTGT, TNCN (áp dụng từ 01/01/2026)'
        : 'Thông tư 40/2021/TT-BTC: doanh thu năm từ 100 triệu đồng trở xuống không phải nộp thuế GTGT, TNCN'
}

export type BacTncnHKD = 'khong-chiu' | 'ty-le-doanh-thu' | 'thu-nhap'

export interface CachTinhTncnHKD {
    bac: BacTncnHKD
    /** Thuế suất trên thu nhập — chỉ có ở bậc 'thu-nhap' */
    thueSuatThuNhap: number | null
    /** Phần doanh thu được trừ trước khi nhân tỷ lệ (bậc 'ty-le-doanh-thu') */
    mienTru: number
    /** Bậc 1–3 tỷ được chọn tính 15% trên thu nhập thay cho tỷ lệ doanh thu */
    duocChon15: boolean
    moTa: string
    canCu: string
}

/** Doanh thu năm rơi vào bậc nào thì TNCN tính theo cách nào. */
export function cachTinhTncnHKD(doanhThuNam: number, nam: number): CachTinhTncnHKD {
    const nguong = nguongChiuThueHKD(nam)
    const dt = Number(doanhThuNam) || 0
    if (dt <= nguong) {
        return {
            bac: 'khong-chiu', thueSuatThuNhap: null, mienTru: 0, duocChon15: false,
            moTa: `Doanh thu năm không quá ${trieu(nguong)} — không phải nộp TNCN`,
            canCu: canCuNguongHKD(nam),
        }
    }
    if (nam < 2026) {
        return {
            bac: 'ty-le-doanh-thu', thueSuatThuNhap: null, mienTru: 0, duocChon15: false,
            moTa: 'TNCN = tỷ lệ ngành × toàn bộ doanh thu',
            canCu: 'Thông tư 40/2021/TT-BTC',
        }
    }
    if (dt <= NGUONG_TNCN_THEO_THU_NHAP) {
        return {
            bac: 'ty-le-doanh-thu', thueSuatThuNhap: null, mienTru: nguong, duocChon15: true,
            moTa: `TNCN = (doanh thu − ${trieu(nguong)}) × tỷ lệ ngành; hộ cũng được chọn 15% × (doanh thu − chi phí)`,
            canCu: 'Luật Thuế TNCN 109/2025/QH15 (áp từ kỳ tính thuế 2026); NĐ 68/2026/NĐ-CP sửa bởi NĐ 141/2026/NĐ-CP',
        }
    }
    const ts = dt > NGUONG_TNCN_THUE_SUAT_20 ? THUE_SUAT_TNCN_THU_NHAP.bac20 : THUE_SUAT_TNCN_THU_NHAP.bac17
    return {
        bac: 'thu-nhap', thueSuatThuNhap: ts, mienTru: 0, duocChon15: false,
        moTa: `Doanh thu năm trên ${trieu(dt > NGUONG_TNCN_THUE_SUAT_20 ? NGUONG_TNCN_THUE_SUAT_20 : NGUONG_TNCN_THEO_THU_NHAP)} — TNCN = ${Math.round(ts * 100)}% × (doanh thu − chi phí hợp lý), quyết toán năm`,
        canCu: 'Luật Thuế TNCN 109/2025/QH15 (áp từ kỳ tính thuế 2026); NĐ 68/2026/NĐ-CP',
    }
}

/**
 * TNCN theo tỷ lệ trên doanh thu của CẢ NĂM. Từ 2026 trừ ngưỡng trước khi nhân tỷ lệ;
 * trước 2026 nhân trên toàn bộ doanh thu. Chưa vượt ngưỡng thì 0.
 */
export function tncnTheoTyLeNam(doanhThuNam: number, tyLe: number, nam: number): number {
    const nguong = nguongChiuThueHKD(nam)
    const dt = Number(doanhThuNam) || 0
    if (dt <= nguong) return 0
    return (nam >= 2026 ? dt - nguong : dt) * tyLe
}

/**
 * Phần TNCN theo tỷ lệ doanh thu của MỘT KỲ khai (tháng/quý), khi đã biết doanh thu luỹ kế
 * từ đầu năm tới đầu kỳ và tới cuối kỳ. Lấy hiệu của số luỹ kế cả năm ⇒ ngưỡng chỉ được trừ
 * MỘT lần trong năm, kỳ vượt ngưỡng chịu đúng phần vượt.
 */
export function tncnTheoTyLeKy(luyKeDauKy: number, luyKeCuoiKy: number, tyLe: number, nam: number): number {
    return Math.max(0, tncnTheoTyLeNam(luyKeCuoiKy, tyLe, nam) - tncnTheoTyLeNam(luyKeDauKy, tyLe, nam))
}

/**
 * GTGT theo tỷ lệ trên doanh thu của MỘT KỲ khai. Vượt ngưỡng thì GTGT tính trên TOÀN BỘ doanh
 * thu năm, nên kỳ vượt ngưỡng phải gánh cả phần doanh thu các kỳ trước (lúc đó chưa phải khai);
 * các kỳ sau chỉ phần của kỳ. Chưa vượt thì 0.
 */
export function gtgtTheoTyLeKy(luyKeDauKy: number, luyKeCuoiKy: number, tyLe: number, nam: number): number {
    const nguong = nguongChiuThueHKD(nam)
    if (luyKeCuoiKy <= nguong) return 0
    if (luyKeDauKy <= nguong) return luyKeCuoiKy * tyLe
    return Math.max(0, luyKeCuoiKy - luyKeDauKy) * tyLe
}

export interface DauVaoThueKyHKD {
    nam: number
    /** Doanh thu từ đầu năm tới TRƯỚC kỳ khai */
    luyKeDauKy: number
    /** TOÀN BỘ doanh thu của kỳ — dùng xét ngưỡng và bậc */
    doanhThuCaKy: number
    /** Phần doanh thu đưa vào tờ khai khi chọn lẻ giao dịch; bỏ trống = cả kỳ */
    doanhThuKhai?: number
    /** Giá vốn + chi phí hiệu lực của CẢ kỳ — chỉ dùng ở bậc TNCN trên thu nhập */
    chiPhiKy?: number
    /** % GTGT trên doanh thu; mặc định 1 (phân phối, cung cấp hàng hoá) */
    tyLeGtgtPct?: number
    /** Bậc tỷ lệ: % trên doanh thu (mặc định 0,5). Bậc thu nhập: % trên thu nhập (mặc định 17 hoặc 20). */
    tyLeTncnPct?: number
}

export interface KetQuaThueKyHKD {
    gtgt: number
    tncn: number
    tyLeGtgtPct: number
    tyLeTncnPct: number
    bac: BacTncnHKD
    luyKeCuoiKy: number
    /** Thu nhập của phần khai (doanh thu − chi phí) — chỉ có ở bậc thu nhập */
    thuNhapKy: number | null
    nguong: number
}

/**
 * Thuế của MỘT kỳ khai 01/CNKD theo luật của năm. Ngưỡng và bậc xét trên doanh thu LUỸ KẾ CẢ NĂM
 * (không quy đổi một kỳ ra cả năm). Chọn lẻ giao dịch thì tính cho cả kỳ rồi lấy theo tỷ trọng doanh
 * thu khai — chọn hết giao dịch ra đúng bằng khai cả kỳ.
 *
 * Tỷ lệ TNCN nhập tay được hiểu theo bậc: dưới 10% là tỷ lệ trên DOANH THU (các ngành 0,5–5%),
 * từ 10% là thuế suất trên THU NHẬP (15/17/20%). Số không khớp bậc hiện tại (vd 0,5 còn sót khi doanh
 * thu năm đã vượt 3 tỷ) thì dùng mức mặc định của bậc, không nhân nhầm 0,5% lên thu nhập.
 */
export function thueKyHKD(v: DauVaoThueKyHKD): KetQuaThueKyHKD {
    const nguong = nguongChiuThueHKD(v.nam)
    const caKy = Math.max(0, Number(v.doanhThuCaKy) || 0)
    const khai = v.doanhThuKhai == null ? caKy : Math.max(0, Number(v.doanhThuKhai) || 0)
    /* Giao dịch chọn lẻ không thể nhiều hơn cả kỳ — dữ liệu lệch thì lấy số lớn làm cả kỳ. */
    const coSo = Math.max(caKy, khai)
    const tyTrong = coSo > 0 ? khai / coSo : 1
    const dau = Math.max(0, Number(v.luyKeDauKy) || 0)
    const cuoi = dau + coSo
    const tyLeGtgtPct = v.tyLeGtgtPct != null && Number.isFinite(Number(v.tyLeGtgtPct)) && Number(v.tyLeGtgtPct) >= 0
        ? Number(v.tyLeGtgtPct) : 1
    const gtgt = gtgtTheoTyLeKy(dau, cuoi, tyLeGtgtPct / 100, v.nam) * tyTrong
    const cach = cachTinhTncnHKD(cuoi, v.nam)
    const nhap = v.tyLeTncnPct != null && Number.isFinite(Number(v.tyLeTncnPct)) && Number(v.tyLeTncnPct) >= 0
        ? Number(v.tyLeTncnPct) : null
    if (cach.bac === 'thu-nhap') {
        const tyLeTncnPct = nhap != null && nhap >= 10 ? nhap : (cach.thueSuatThuNhap || 0) * 100
        const thuNhapKy = Math.max(0, coSo - Math.max(0, Number(v.chiPhiKy) || 0)) * tyTrong
        return { gtgt, tncn: thuNhapKy * tyLeTncnPct / 100, tyLeGtgtPct, tyLeTncnPct, bac: cach.bac, luyKeCuoiKy: cuoi, thuNhapKy, nguong }
    }
    const tyLeTncnPct = nhap != null && nhap < 10 ? nhap : 0.5
    const tncn = tncnTheoTyLeKy(dau, cuoi, tyLeTncnPct / 100, v.nam) * tyTrong
    return { gtgt, tncn, tyLeGtgtPct, tyLeTncnPct, bac: cach.bac, luyKeCuoiKy: cuoi, thuNhapKy: null, nguong }
}

/** Tỷ lệ sàn TMĐT có chức năng thanh toán khấu trừ, nộp thay khi hộ bán HÀNG HOÁ (NĐ 117/2025/NĐ-CP). */
export const SAN_KHAU_TRU = { gtgt: 0.01, tncn: 0.005 } as const

/** Năm nào còn thu lệ phí môn bài. */
export function conThuMonBai(nam: number): boolean {
    return nam <= 2025
}

export const CAN_CU_BO_MON_BAI = 'Khoản 7 Điều 10 Nghị quyết 198/2025/QH15 — chấm dứt thu, nộp lệ phí môn bài từ 01/01/2026 (nghĩa vụ các năm trước vẫn phải nộp đủ)'

/**
 * Phiếu chi có được tính là CHI PHÍ không (sổ S2c, ước tính TNCN trên thu nhập).
 *  - 'pending' = hoá đơn đầu vào CHỜ DUYỆT, chưa vào thống kê; 'cancelled' = đã huỷ.
 *  - 'supplier_payment' = TRẢ NỢ nhà cung cấp (Nợ 331), không phải chi phí: tiền hàng đã vào
 *    giá vốn lúc bán. Cộng nó vào chi phí là tính tiền hàng HAI lần và kéo thu nhập chịu thuế xuống.
 * Cùng luật lọc với phần soát thuế (taxAudit) — trạng thái rỗng coi như 'active' (mặc định của bảng).
 */
export function laChiPhiHieuLuc(e: { status?: string | null; category?: string | null }): boolean {
    return (e.status ?? 'active') === 'active' && String(e.category || '') !== 'supplier_payment'
}

/** Điều kiện Prisma tương ứng `laChiPhiHieuLuc`, để lọc ngay khi đọc. */
export const DIEU_KIEN_CHI_PHI_HIEU_LUC = {
    status: 'active',
    NOT: { category: 'supplier_payment' },
} as const

function trieu(v: number): string {
    return v >= 1_000_000_000
        ? `${(v / 1_000_000_000).toLocaleString('vi-VN')} tỷ`
        : `${Math.round(v / 1_000_000).toLocaleString('vi-VN')} triệu`
}
