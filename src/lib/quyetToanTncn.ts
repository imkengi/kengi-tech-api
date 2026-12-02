// ─────────────────────────────────────────────────────────────────────────────
//  QUYẾT TOÁN THUẾ TNCN NĂM (05/QTT-TNCN) — tách khỏi routes/tax.ts (22/10/2026)
//
//  Trang Kế Toán Lương (GET /api/tax/pit-settlement/*) và công cụ AI tax_pit (routes/mcpTaxTools)
//  dùng CHUNG một bộ tính: AI không được nói số khác màn hình chủ shop đang xem.
// ─────────────────────────────────────────────────────────────────────────────

// Tính thuế TNCN cuối năm cho từng nhân viên từ PayrollRecord (từ 02/12/2026 PayrollRecord được CHÉP từ kỳ lương
// kế toán lúc xác nhận — routes/payroll). Biểu luỹ tiến từng phần theo năm quyết toán — lib/tinhLuong.
// Mức giảm trừ gia cảnh đi theo NĂM QUYẾT TOÁN — lib/giamTruGiaCanh (14/11/2026). Bản cũ viết cứng
// 11tr/4,4tr cho MỌI năm ⇒ quyết toán 2026 ra thuế cao hơn luật (mức 2026: 15,5tr/6,2tr).
// Bảng lương gom theo năm của KỲ LƯƠNG (PayrollRecord.year) — xem ⚠ paidAt trong lib/giamTruGiaCanh.

import { mucGiamTruGiaCanh, BANG_MUC_GIAM_TRU } from './giamTruGiaCanh'
import { bieuThueNam, chiaTheoBac, thueTncnNam } from './tinhLuong'

export const PIT_FORM_TYPE = '05_QTT_TNCN'

/** Thuế TNCN NĂM luỹ tiến theo biểu của năm quyết toán `nam` (02/12/2026 — lib/tinhLuong: kỳ ≤ 2025 biểu 7 bậc,
 *  từ kỳ 2026 biểu 5 bậc Luật 109/2025/QH15). Bản cũ chép tay biểu 7 bậc cho MỌI năm ⇒ quyết toán 2026 lệch luật. */
export function calculatePitProgressive(taxableIncome: number, nam: number): number {
    return thueTncnNam(taxableIncome, nam)
}

/** Từng bậc của biểu năm: thu nhập tính thuế CỘNG của mọi người rơi vào bậc + thuế bậc đó (biểu đồ trang thuế).
 *  `rate` theo phần trăm (5…35) — trang web ghép theo `rate`. */
export function phanBacQuyetToan(employees: { taxableIncome: number }[], nam: number) {
    const bac = bieuThueNam(nam).bac
    const cong = bac.map(() => ({ taxableAmount: 0, taxAmount: 0 }))
    for (const e of employees) {
        chiaTheoBac(e.taxableIncome, bac).forEach((d, i) => { cong[i].taxableAmount += d.phanChiuThue; cong[i].taxAmount += d.thue })
    }
    return bac.map((b, i) => ({
        bac: i + 1,
        rate: Math.round(b.thueSuat * 100),
        from: i === 0 ? 0 : bac[i - 1].den,
        to: b.den === Infinity ? null : b.den,
        taxableAmount: Math.round(cong[i].taxableAmount),
        taxAmount: Math.round(cong[i].taxAmount),
    }))
}

export interface PitEmployeeBreakdown {
    employeeId: string
    employeeCode: string | null
    name: string
    department: string | null
    monthsWorked: number
    totalIncome: number          // Tổng thu nhập chịu thuế
    totalInsurance: number       // BHXH + BHYT + BHTN (phần NLĐ) — khấu trừ trước thuế
    selfDeduction: number        // Giảm trừ bản thân
    dependentDeduction: number   // Giảm trừ người phụ thuộc
    deductions: number           // Tổng giảm trừ (BH + bản thân + phụ thuộc)
    taxableIncome: number        // Thu nhập tính thuế
    taxAmount: number            // Thuế TNCN phải nộp theo biểu lũy tiến
    pitWithheld: number          // Thuế TNCN đã khấu trừ trong năm (sum monthly pit)
    balanceDue: number           // taxAmount - pitWithheld (>0: nộp thêm, <0: hoàn)
}

/** `namKyTinhThue` = năm quyết toán: quyết định mức giảm trừ gia cảnh áp cho MỌI tháng trong bảng. */
export function aggregatePitByEmployee(records: any[], namKyTinhThue: number): PitEmployeeBreakdown[] {
    const muc = mucGiamTruGiaCanh(namKyTinhThue)
    const byEmp = new Map<string, any[]>()
    for (const r of records) {
        const key = r.employeeId || r.employeeName
        if (!key) continue
        if (!byEmp.has(key)) byEmp.set(key, [])
        byEmp.get(key)!.push(r)
    }

    const result: PitEmployeeBreakdown[] = []
    for (const [employeeId, recs] of byEmp.entries()) {
        const sample = recs[0]
        let totalIncome = 0
        let totalInsurance = 0
        let dependentMonths = 0
        let pitWithheld = 0
        const monthsSeen = new Set<number>()
        for (const r of recs) {
            const gross = Number(r.actualGross) || Number(r.grossSalary) || 0
            const bonus = Number(r.bonus) || 0
            // actualGross may or may not already include bonus depending on how payroll was entered.
            // If actualGross < grossSalary, treat bonus as not yet rolled in.
            const hasBonusInActual = gross >= Number(r.grossSalary || 0)
            totalIncome += gross + (hasBonusInActual ? 0 : bonus)
            totalInsurance += (Number(r.bhxh_emp) || 0) + (Number(r.bhyt_emp) || 0) + (Number(r.bhtn_emp) || 0)
            dependentMonths += Number(r.dependents) || 0
            pitWithheld += Number(r.pit) || 0
            if (typeof r.month === 'number') monthsSeen.add(r.month)
        }
        const monthsWorked = monthsSeen.size || recs.length
        const selfDeduction = monthsWorked * muc.banThanThang
        const dependentDeduction = dependentMonths * muc.nguoiPhuThuocThang
        const deductions = totalInsurance + selfDeduction + dependentDeduction
        const taxableIncome = Math.max(0, totalIncome - deductions)
        const taxAmount = calculatePitProgressive(taxableIncome, namKyTinhThue)
        result.push({
            employeeId,
            employeeCode: sample.employeeCode || null,
            name: sample.employeeName || '',
            department: sample.department || null,
            monthsWorked,
            totalIncome: Math.round(totalIncome),
            totalInsurance: Math.round(totalInsurance),
            selfDeduction,
            dependentDeduction,
            deductions: Math.round(deductions),
            taxableIncome: Math.round(taxableIncome),
            taxAmount,
            pitWithheld: Math.round(pitWithheld),
            balanceDue: taxAmount - Math.round(pitWithheld),
        })
    }
    result.sort((a, b) => a.name.localeCompare(b.name, 'vi'))
    return result
}

export function pitSummary(employees: PitEmployeeBreakdown[]) {
    return {
        totalEmployees: employees.length,
        totalIncome: employees.reduce((s, e) => s + e.totalIncome, 0),
        totalDeductions: employees.reduce((s, e) => s + e.deductions, 0),
        totalTaxableIncome: employees.reduce((s, e) => s + e.taxableIncome, 0),
        totalTax: employees.reduce((s, e) => s + e.taxAmount, 0),
        totalWithheld: employees.reduce((s, e) => s + e.pitWithheld, 0),
        totalBalanceDue: employees.reduce((s, e) => s + e.balanceDue, 0),
    }
}

// Parse the structured PIT payload we store inside TaxDeclaration.notes.
// Returns null if notes is plain text (legacy / user-entered) rather than our JSON envelope.
export function parsePitNotes(notes: string | null | undefined): { userNotes?: string; employees?: PitEmployeeBreakdown[]; summary?: any } | null {
    if (!notes) return null
    try {
        const obj = JSON.parse(notes)
        if (obj && obj.__pit === true) return obj
        return null
    } catch { return null }
}

/** Mức giảm trừ áp cho quyết toán năm `year` — trả kèm để màn hình / AI nói được đang tính theo mức nào. */
export function giamTruQuyetToan(year: number) {
    const muc = mucGiamTruGiaCanh(year)
    return {
        namKyTinhThue: muc.namKyTinhThue,
        banThanMoiThang: muc.banThanThang,
        moiNguoiPhuThuocMoiThang: muc.nguoiPhuThuocThang,
        canCu: muc.canCu,
    }
}

/** TÍNH quyết toán năm từ PayrollRecord (không đọc bản đã lưu) — dùng chung cho
 *  GET /tax/pit-settlement/calculate và docQuyetToanTncn, để hai đường không bao giờ ra hai số. */
export async function tinhQuyetToanTuBangLuong(prisma: any, year: number) {
    const records = await prisma.payrollRecord.findMany({
        where: { year },
        orderBy: [{ employeeName: 'asc' }, { month: 'asc' }],
    })
    const employees = aggregatePitByEmployee(records, year)
    return {
        year, summary: pitSummary(employees), employees, giamTru: giamTruQuyetToan(year),
        bracketBreakdown: phanBacQuyetToan(employees, year), bieuThue: { soBac: bieuThueNam(year).bac.length, canCu: bieuThueNam(year).canCu },
    }
}

/** Bản quyết toán ĐÃ LƯU tính theo mức giảm trừ KHÁC mức luật của năm đó (vd lưu năm 2026 khi bộ tính
 *  còn 11tr) ⇒ trả mô tả để cảnh báo; KHÔNG ghi đè bản đã lưu. Chỉ kêu khi mức/tháng của bản lưu TRÙNG
 *  ĐÚNG một mức có trong bảng (bằng chứng rõ là dùng mức năm khác) — số lạ (0, tháng lẻ…) thì im. */
export function giamTruBanDaLuuLech(employees: PitEmployeeBreakdown[] | undefined, year: number) {
    const dung = mucGiamTruGiaCanh(year).banThanThang
    const mucDaBiet = new Set(BANG_MUC_GIAM_TRU.map(m => m.banThanThang))
    const lech = (employees || []).filter(e => {
        const thang = Number(e?.monthsWorked) || 0
        if (thang <= 0) return false
        const moiThang = Math.round((Number(e?.selfDeduction) || 0) / thang)
        return mucDaBiet.has(moiThang) && moiThang !== dung
    })
    if (lech.length === 0) return null
    const mucDaLuu = Math.round((Number(lech[0].selfDeduction) || 0) / (Number(lech[0].monthsWorked) || 1))
    return { soNhanVien: lech.length, banThanMoiThangDaLuu: mucDaLuu, banThanMoiThangDung: dung }
}

/** Bảng quyết toán TNCN của năm y như GET /api/tax/pit-settlement/:year/employees: bản ĐÃ LƯU
 *  (TaxDeclaration period QTT-<năm>) nếu có, không thì TÍNH từ PayrollRecord. */
export async function docQuyetToanTncn(prisma: any, year: number) {
    const decl = await prisma.taxDeclaration.findUnique({ where: { period: `QTT-${year}` } })
    const parsed = decl ? parsePitNotes(decl.notes) : null
    if (parsed?.employees) {
        return {
            year,
            source: 'saved' as const,
            declarationId: decl.id as string,
            status: decl.status as string,
            summary: parsed.summary || pitSummary(parsed.employees),
            employees: parsed.employees,
            giamTru: giamTruQuyetToan(year),
            giamTruLech: giamTruBanDaLuuLech(parsed.employees, year),
        }
    }
    const tinh = await tinhQuyetToanTuBangLuong(prisma, year)
    return {
        year,
        source: 'calculated' as const,
        summary: tinh.summary,
        employees: tinh.employees,
        giamTru: tinh.giamTru,
    }
}
