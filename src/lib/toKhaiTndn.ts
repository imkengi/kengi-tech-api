// ─────────────────────────────────────────────────────────────────────────────
//  TỜ KHAI / TẠM TÍNH THUẾ TNDN THEO SỔ — MỘT bản tính cho hai trang web (20/12/2026)
//    · tab «03/TNDN» (/dashboard-tax-report)          → /api/tax/cit-declaration*            (routes/tax.ts)
//    · trang «Thuế TNDN» (/dashboard-tax/cit-return)  → /api/tax/cit-return, /cit-quarterly  (routes/taxDeclarations.ts)
//
//  Trước đó mỗi trang một phép tính: tab 03/TNDN cộng gộp nên tính thuế cả trên phiếu đã huỷ, trang Thuế TNDN thì trừ đúng —
//  cùng một quý ra hai số thuế. Nay cả hai lấy lãi từ tinhLaiLo (lib/baoCaoTaiChinh); đổi cách tính thì đổi ở đó.
//
//  Đây là số THEO SỔ: chưa loại khoản chi không được trừ, chưa trừ lỗ năm trước. Bản có điều chỉnh: lib/citAdjustment.
// ─────────────────────────────────────────────────────────────────────────────

import { tinhLaiLo, type DongSo } from './baoCaoTaiChinh'
import { docThueSuatTndn } from './thueSuatTndn'

/** Số liệu TNDN của một kỳ, từ các bút toán trong kỳ đó (hàm thuần). thueSuat: 0,15 / 0,17 / 0,2 — của NĂM chứa kỳ đó. */
export function tinhTndn(dong: DongSo[], thueSuat: number) {
    const s = tinhLaiLo(dong)
    const taxableIncome = s.loiNhuanTruocThue // âm = lỗ; vẫn trả số âm để màn hình nói đúng là lỗ
    return {
        revenue: s.doanhThuThuan + s.doanhThuTaiChinh + s.thuNhapKhac,
        grossSales: s.doanhThu,
        salesDeductions: s.giamTruDoanhThu,
        salesRevenue: s.doanhThuThuan,
        financialIncome: s.doanhThuTaiChinh,
        otherIncome: s.thuNhapKhac,
        deductibleExpenses: s.giaVon + s.chiPhiTaiChinh + s.chiPhiBanHang + s.chiPhiQuanLy + s.chiPhiKhac,
        cogs: s.giaVon,
        financialExpense: s.chiPhiTaiChinh,
        sellingExpense: s.chiPhiBanHang,
        adminExpense: s.chiPhiQuanLy,
        otherExpense: s.chiPhiKhac,
        taxableIncome,
        citRate: thueSuat,
        citPayable: Math.round(Math.max(taxableIncome, 0) * thueSuat), // không tính thuế trên số lỗ
    }
}

export type SoTndn = ReturnType<typeof tinhTndn>

/** Đọc sổ một khoảng ngày rồi tính. Đọc hỏng thì NÉM — tờ khai «phải nộp 0đ» vì mất kết nối là số sai, không phải số 0. */
export async function docTndn(prisma: any, gte: string, lte: string): Promise<SoTndn> {
    const thueSuat = await docThueSuatTndn(prisma, Number(gte.slice(0, 4)))
    const dong: DongSo[] = await prisma.journalEntry.findMany({
        where: { date: { gte, lte } },
        select: { debitAccount: true, creditAccount: true, amount: true },
    })
    return tinhTndn(dong, thueSuat)
}

/** Bốn quý của một năm, đọc sổ MỘT lượt (pool prod = 1 kết nối). */
export async function docTndnBonQuy(prisma: any, nam: number): Promise<Array<{ quarter: number } & SoTndn>> {
    const thueSuat = await docThueSuatTndn(prisma, nam)
    const dong: Array<DongSo & { date: string }> = await prisma.journalEntry.findMany({
        where: { date: { gte: `${nam}-01-01`, lte: `${nam}-12-31` } },
        select: { date: true, debitAccount: true, creditAccount: true, amount: true },
    })
    return [1, 2, 3, 4].map(quarter => ({
        quarter,
        ...tinhTndn(dong.filter(e => Math.ceil(Number(String(e.date).slice(5, 7)) / 3) === quarter), thueSuat),
    }))
}

/**
 * Bảy chỉ tiêu của tab «03/TNDN»: web đọc thẳng ct01…ct07 + taxRate (CITCalculation trong features/tax/hooks/useTax.ts) và in công
 * thức [04] = 01 − 02 + 03, [06] = 04 − 05. Trước 20/12/2026 máy chủ chỉ trả mảng lineItems với nghĩa khác nên tab luôn hiện 0đ.
 * Chi phí tài chính (635) nằm trong [03] nên KHÔNG cộng ở [02] — cộng cả hai là trừ hai lần.
 */
export function chiTieuTndn(so: SoTndn) {
    const ct01 = so.salesRevenue
    const ct02 = so.cogs + so.sellingExpense + so.adminExpense + so.otherExpense
    const ct03 = so.financialIncome + so.otherIncome - so.financialExpense
    const ct04 = so.taxableIncome
    const ct05 = 0 // lỗ năm trước chỉ trừ khi quyết toán năm (lib/citAdjustment), không trừ ở bản tạm tính theo sổ
    const ct06 = Math.max(ct04 - ct05, 0)
    return { ct01, ct02, ct03, ct04, ct05, ct06, ct07: so.citPayable, taxRate: Math.round(so.citRate * 100) }
}

const NHAN_CHI_TIEU: Array<[ma: 'ct01' | 'ct02' | 'ct03' | 'ct04' | 'ct05' | 'ct06' | 'ct07', nhan: string]> = [
    ['ct01', 'Doanh thu thuần bán hàng và cung cấp dịch vụ (TK 511 − 521)'],
    ['ct02', 'Chi phí được trừ (TK 632 + 641 + 642 + 811)'],
    ['ct03', 'Lợi nhuận tài chính và thu nhập khác (TK 515 + 711 − 635)'],
    ['ct04', 'Lợi nhuận kế toán trước thuế (01 − 02 + 03)'],
    ['ct05', 'Lỗ kết chuyển từ kỳ trước'],
    ['ct06', 'Thu nhập tính thuế (04 − 05)'],
    ['ct07', 'Thuế TNDN phải nộp (06 × thuế suất)'],
]

/** Cùng bảy chỉ tiêu, dạng dòng có nhãn — lưu kèm tờ khai. */
export const dongChiTieuTndn = (ct: ReturnType<typeof chiTieuTndn>) =>
    NHAN_CHI_TIEU.map(([code, label]) => ({ code, label, value: ct[code] }))
