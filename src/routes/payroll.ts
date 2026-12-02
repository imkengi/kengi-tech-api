import { Router, Response } from 'express'
import { authMiddleware, AuthRequest, getBranchId, getBranchFilter } from '../middleware/auth'
import { requirePermission } from '../middleware/permissionMiddleware'
import { errMsg, guiLoi } from '../lib/errorResponse'
import { khoaSoChan, loiKhoaSo } from '../lib/periodLock'
import { mucGiamTruGiaCanh, namKyTinhThueLuong } from '../lib/giamTruGiaCanh'
import { tinhDongLuong, tranDongBaoHiem, docVung, kyLuongCua, thongTinBieuThue, type Vung } from '../lib/tinhLuong'

const router = Router()

/* QUYỀN (01/12/2026 — soát phần Nhân sự). Trước đó mọi route ĐỌC lương (bảng lương, phiếu lương, kỳ lương, hồ sơ
 * lương nhân viên kèm số tài khoản, mã số thuế) chỉ cần đăng nhập ⇒ thu ngân xem được lương cả tiệm; route GHI của
 * bảng lương nhân sự (POST /, đổi trạng thái "đã trả") cũng vậy. Nay: xem cần payroll.view; tính / sửa cần
 * payroll.calculate|edit; duyệt cần payroll.approve|lock; chi trả cần payroll.pay. Chủ / admin toàn quyền; quản lý
 * có cả mảng payroll (lib/rolePermissions.ts). Các route kỳ lương trước dùng requireRole('admin','manager',
 * 'superadmin') — bỏ sót vai trò owner — nay cùng một luật quyền.
 * Bỏ đệm 300 giây của GET / (đệm trong bộ nhớ từng bản Cloud Run và KHÔNG route ghi nào xoá nó ⇒ lưu bảng lương
 * xong, tải lại vẫn thấy bảng cũ tới 5 phút). */
const XEM = requirePermission('payroll.view')
const TINH = requirePermission('payroll.calculate', 'payroll.edit')
const SUA = requirePermission('payroll.edit')
const DUYET = requirePermission('payroll.approve', 'payroll.lock')
const CHI = requirePermission('payroll.pay')
const DOI_TRANG_THAI = requirePermission('payroll.pay', 'payroll.approve', 'payroll.edit')
const TRANG_THAI_BANG_LUONG = ['draft', 'pending', 'paid']

// GET /api/payroll?year=2024&month=2
router.get('/', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { year, month } = req.query
        const where: any = {}
        if (year) where.year = Number(year)
        if (month) where.month = Number(month)

        const records = await (prisma as any).payrollRecord.findMany({
            where,
            orderBy: [{ year: 'desc' }, { month: 'desc' }, { employeeName: 'asc' }],
        })
        res.json({ success: true, data: records })
    } catch (err) {
        console.error('Get payroll error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// GET /api/payroll/history — list distinct months that have payroll records
router.get('/history', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const records = await (prisma as any).payrollRecord.findMany({
            select: { year: true, month: true, status: true },
            orderBy: [{ year: 'desc' }, { month: 'desc' }],
            distinct: ['year', 'month'],
        })
        res.json({ success: true, data: records })
    } catch (err) {
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

/* POST /api/payroll — NGỪNG (02/12/2026, chủ shop duyệt "Lương kế toán làm chuẩn").
 * Trang "Bảng lương & BHXH" cũ tự TÍNH lương trên trình duyệt rồi gửi cả bảng số lên đây để ghi đè PayrollRecord:
 * mỗi lần bấm Lưu là mọi người về 26/26 ngày công, 0 người phụ thuộc, 0 thưởng (trang không có ô nhập) — và bảng
 * này nuôi quyết toán TNCN, sổ lương S5, bút toán lương. Nay bảng lương chỉ có MỘT đường ghi: kỳ lương kế toán
 * (POST /bang-cong hoặc /periods/:id/calculate — máy chủ tính), xác nhận kỳ thì PayrollRecord được chép từ kỳ. */
const DA_CHUYEN_LUONG_KE_TOAN = 'Bảng lương không còn lưu ở đây. Nhập ngày công, phụ cấp, người phụ thuộc ở «Bảng lương & BHXH» rồi bấm «Tính & chuyển sang Lương kế toán»; xác nhận, chi trả, phiếu lương ở «Lương kế toán».'
router.post('/', authMiddleware, TINH, (_req: AuthRequest, res: Response) => {
    res.status(410).json({ success: false, code: 'DA_CHUYEN_LUONG_KE_TOAN', error: DA_CHUYEN_LUONG_KE_TOAN })
})

/** Dòng PayrollRecord chép từ kỳ lương kế toán mang ghi chú này — trạng thái của nó do kỳ lương quyết. */
export const GHI_CHU_CHEP_TU_KY = 'ky-luong:'
const laDongChepTuKy = (r: any) => String(r?.notes || '').startsWith(GHI_CHU_CHEP_TU_KY)

// PUT /api/payroll/:id/status — mark as paid/pending/draft (chỉ dòng bảng lương CŨ; dòng chép từ kỳ ⇒ 409)
router.put('/:id/status', authMiddleware, DOI_TRANG_THAI, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { status } = req.body
        if (!TRANG_THAI_BANG_LUONG.includes(status)) {
            return res.status(400).json({ success: false, error: 'Invalid status' })
        }
        const dong = await (prisma as any).payrollRecord.findUnique({ where: { id: String(req.params.id) } }).catch(() => null)
        if (!dong) return res.status(404).json({ success: false, error: 'Không tìm thấy dòng bảng lương' })
        if (laDongChepTuKy(dong)) return res.status(409).json({ success: false, error: 'Dòng này thuộc kỳ lương kế toán — xác nhận / chi trả ở «Lương kế toán»' })
        const record = await (prisma as any).payrollRecord.update({
            where: { id: String(req.params.id) },
            data: {
                status,
                paidAt: status === 'paid' ? new Date() : null,
            },
        })
        res.json({ success: true, data: record })
    } catch (err) {
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// PUT /api/payroll/bulk-status — mark all rows for a month as paid
router.put('/bulk-status', authMiddleware, DOI_TRANG_THAI, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { year, month, status } = req.body
        if (!year || !month || !status) return res.status(400).json({ success: false, error: 'year, month, status required' })
        // Trước đây nhận MỌI chuỗi (vd 'Paid', 'done') ⇒ bảng lương mang trạng thái không màn nào hiểu
        if (!TRANG_THAI_BANG_LUONG.includes(status)) return res.status(400).json({ success: false, error: 'Invalid status' })

        /* Bỏ dòng chép từ kỳ lương kế toán: "đã trả" của chúng đi theo POST /periods/:id/pay (bút toán chi).
         * Ghi chú NULL phải nằm trong OR — NOT(notes LIKE …) với NULL ra NULL, SQL loại luôn dòng cũ. */
        const result = await (prisma as any).payrollRecord.updateMany({
            where: {
                year: Number(year), month: Number(month),
                OR: [{ notes: null }, { NOT: { notes: { startsWith: GHI_CHU_CHEP_TU_KY } } }],
            },
            data: {
                status,
                paidAt: status === 'paid' ? new Date() : undefined,
            },
        })
        res.json({ success: true, count: result.count })
    } catch (err) {
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ═════════════════════════════════════════════════════════════════════════════
//  Phase 4 — Tiền lương (rich model): Employee + PayrollPeriod + PayrollEntry
//
//  Flow: draft ──calculate / bang-cong──▶ calculated ──confirm──▶ confirmed ──pay──▶ paid
//  LÀ BẢNG LƯƠNG CHUẨN (chủ shop duyệt 02/12/2026): trang "Bảng lương & BHXH" chỉ nhập ngày công / phụ cấp /
//  người phụ thuộc rồi gửi POST /bang-cong vào đây; máy chủ tính MỌI con số (lib/tinhLuong).
//  Xác nhận ⇒ bút toán trích lương (ngày cuối tháng kỳ lương):
//    Nợ 6411 / Có 334   tổng thu nhập        Nợ 6411 / Có 3383·3384·3386   BH phần doanh nghiệp
//    Nợ 334 / Có 3383·3384·3386   BH trừ lương người LĐ      Nợ 334 / Có 3335   thuế TNCN khấu trừ
//  + chép từng dòng sang PayrollRecord (ghi chú "ky-luong:<id kỳ>") cho quyết toán TNCN, sổ lương, trang thuế.
//  Chi trả ⇒ Nợ 334 / Có 112 tổng thực lĩnh ⇒ TK 334 của kỳ về 0.
//
//  Biểu thuế TNCN theo NĂM KỲ TÍNH THUẾ (lib/tinhLuong): kỳ ≤ 2025 biểu 7 bậc, từ kỳ 2026 biểu 5 bậc
//  (Luật 109/2025/QH15). Giảm trừ gia cảnh theo năm (lib/giamTruGiaCanh): ≤ 2025 11tr + 4,4tr/NPT; từ 2026
//  15,5tr + 6,2tr/NPT. Năm kỳ tính thuế = năm của kỳ lương, trừ khi có `ngayTraLuong` (lương T12 trả tháng 1
//  năm sau ⇒ năm sau). BH người LĐ 8%/1,5%/1%, doanh nghiệp 17,5%/3%/1% trên lương hợp đồng, CÓ TRẦN theo tháng
//  của kỳ (20 × lương cơ sở cho BHXH/BHYT, 20 × lương tối thiểu vùng cho BHTN — vùng lưu theo kỳ, mặc định I).
// ═════════════════════════════════════════════════════════════════════════════

const pround = (v: any) => Math.round(Number(v) || 0)

// ─── Table provisioning (per-schema, cached once per process) ────────────────
const ensuredPayrollSchemas = new Set<string>()
async function ensurePayrollTables(req: AuthRequest): Promise<void> {
    const prisma = req.storePrisma! as any
    const key = req.user?.branchSchema || req.user?.storeSchema || 'default'
    if (ensuredPayrollSchemas.has(key)) return
    try {
        await prisma.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "Employee" (
                "id" TEXT NOT NULL, "code" TEXT NOT NULL, "name" TEXT NOT NULL,
                "position" TEXT, "department" TEXT,
                "baseSalary" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "bankAccount" TEXT, "bankName" TEXT, "taxCode" TEXT,
                "socialInsuranceNo" TEXT, "startDate" TEXT, "endDate" TEXT,
                "status" TEXT NOT NULL DEFAULT 'active',
                "dependents" INTEGER NOT NULL DEFAULT 0,
                "notes" TEXT, "branchId" TEXT,
                "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT "Employee_pkey" PRIMARY KEY ("id")
            )
        `)
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Employee_status_idx" ON "Employee"("status")`).catch(() => {})
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Employee_code_idx" ON "Employee"("code")`).catch(() => {})
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Employee_branchId_idx" ON "Employee"("branchId")`).catch(() => {})

        await prisma.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "PayrollPeriod" (
                "id" TEXT NOT NULL, "month" INTEGER NOT NULL, "year" INTEGER NOT NULL,
                "status" TEXT NOT NULL DEFAULT 'draft',
                "totalGross" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "totalDeductions" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "totalNet" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "notes" TEXT, "branchId" TEXT, "createdBy" TEXT,
                "confirmedAt" TIMESTAMP(3), "paidAt" TIMESTAMP(3),
                "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT "PayrollPeriod_pkey" PRIMARY KEY ("id")
            )
        `)
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PayrollPeriod_status_idx" ON "PayrollPeriod"("status")`).catch(() => {})
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PayrollPeriod_year_month_idx" ON "PayrollPeriod"("year","month")`).catch(() => {})
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PayrollPeriod_branchId_idx" ON "PayrollPeriod"("branchId")`).catch(() => {})

        await prisma.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "PayrollEntry" (
                "id" TEXT NOT NULL, "periodId" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
                "employeeCode" TEXT, "employeeName" TEXT,
                "workDays" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "baseSalary" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "allowances" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "overtimePay" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "grossSalary" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "bhxhEmployee" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "bhytEmployee" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "bhtnEmployee" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "bhxhEmployer" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "bhytEmployer" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "bhtnEmployer" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "totalInsuranceEmployee" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "totalInsuranceEmployer" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "totalInsuranceDeduction" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "taxableIncome" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "personalDeduction" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "dependentDeduction" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "dependents" INTEGER NOT NULL DEFAULT 0,
                "assessableIncome" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "pitAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "netSalary" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "bankTransferAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "notes" TEXT,
                "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT "PayrollEntry_pkey" PRIMARY KEY ("id")
            )
        `)
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PayrollEntry_periodId_idx" ON "PayrollEntry"("periodId")`).catch(() => {})
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PayrollEntry_employeeId_idx" ON "PayrollEntry"("employeeId")`).catch(() => {})
        /* Cài đặt của KỲ (02/12/2026): ngày công chuẩn + vùng lương tối thiểu. Không có hai cột này thì tính lại
         * kỳ (từ trang nào cũng vậy) lấy lại mặc định 26 ngày / vùng I ⇒ số người khác ngày công chuẩn chia lại
         * sai. Không khai trong schema Prisma (khỏi sinh lại client) — đọc / ghi bằng SQL ở docCaiDatKy/ghiCaiDatKy. */
        await prisma.$executeRawUnsafe(`ALTER TABLE "PayrollPeriod" ADD COLUMN IF NOT EXISTS "standardDays" DOUBLE PRECISION`)
        await prisma.$executeRawUnsafe(`ALTER TABLE "PayrollPeriod" ADD COLUMN IF NOT EXISTS "vung" INTEGER`)
        ensuredPayrollSchemas.add(key)
    } catch (e: any) {
        console.error('ensurePayrollTables error:', e?.message || e)
    }
}

/**
 * Một dòng lương của một nhân viên trong kỳ — MỌI con số từ lib/tinhLuong.tinhDongLuong (một bộ tính cho cả hệ).
 * `namKyTinhThue` quyết định biểu thuế + mức giảm trừ (xem namKyTinhThueLuong ở lib/giamTruGiaCanh); `kyLuong`
 * ('YYYY-MM') quyết định trần đóng BH của tháng; `vung` = vùng lương tối thiểu (trần BHTN), mặc định I.
 * Trả đúng các cột của PayrollEntry (dòng lương lưu), không thêm cột lạ.
 */
export function computeEntry(emp: any, opts: { namKyTinhThue: number; kyLuong: string; vung?: Vung | null; workDays?: number | null; standardDays?: number | null; allowances?: number | null; overtimePay?: number | null; notes?: string | null }) {
    const d = tinhDongLuong({
        luongCoBan: Number(emp.baseSalary) || 0,
        ngayCong: opts.workDays, ngayChuan: opts.standardDays,
        phuCap: opts.allowances, lamThem: opts.overtimePay,
        nguoiPhuThuoc: emp.dependents,
        namKyTinhThue: opts.namKyTinhThue, kyLuong: opts.kyLuong, vung: opts.vung,
    })
    return {
        employeeId: emp.id, employeeCode: emp.code || null, employeeName: emp.name || null,
        workDays: d.ngayCong, baseSalary: d.luongTheoCong, allowances: d.phuCap, overtimePay: d.lamThem, grossSalary: d.tongThuNhap,
        bhxhEmployee: d.bhxhNld, bhytEmployee: d.bhytNld, bhtnEmployee: d.bhtnNld,
        bhxhEmployer: d.bhxhDn, bhytEmployer: d.bhytDn, bhtnEmployer: d.bhtnDn,
        totalInsuranceEmployee: d.bhNld, totalInsuranceEmployer: d.bhDn, totalInsuranceDeduction: d.bhNld,
        taxableIncome: d.sauBaoHiem, personalDeduction: d.giamTruBanThan, dependentDeduction: d.giamTruPhuThuoc,
        dependents: d.nguoiPhuThuoc, assessableIncome: d.thuNhapTinhThue,
        pitAmount: d.thue, netSalary: d.thucLinh, bankTransferAmount: d.thucLinh, notes: opts.notes ?? null,
    }
}

/** Ngày công chuẩn + vùng đã lưu của kỳ (null = chưa lưu). Đọc hỏng (bảng cũ chưa có cột) ⇒ null, không ném. */
async function docCaiDatKy(prisma: any, periodId: string): Promise<{ standardDays: number | null; vung: Vung | null }> {
    try {
        const r: any[] = await prisma.$queryRawUnsafe(`SELECT "standardDays", "vung" FROM "PayrollPeriod" WHERE id = $1`, periodId)
        const sd = Number(r?.[0]?.standardDays)
        let vung: Vung | null = null
        try { vung = docVung(r?.[0]?.vung) } catch { vung = null }
        return { standardDays: sd > 0 ? sd : null, vung }
    } catch {
        return { standardDays: null, vung: null }
    }
}

/** Số đọc từ thân request: trống ⇒ undefined (giữ số cũ / mặc định); không phải số, âm, hoặc > `toiDa` ⇒ NÉM. */
function soKhongAm(v: unknown, ten: string, toiDa = Number.MAX_SAFE_INTEGER): number | undefined {
    if (v === undefined || v === null || v === '') return undefined
    const n = Number(v)
    if (!Number.isFinite(n) || n < 0 || n > toiDa) throw new RangeError(`${ten} không hợp lệ: "${String(v)}"`)
    return n
}

type DauVaoNhanVien = { workDays?: number; allowances?: number; overtimePay?: number; notes?: string | null }

/**
 * TÍNH (lại) MỘT KỲ LƯƠNG cho mọi nhân viên đang làm — chung cho POST /periods/:id/calculate và POST /bang-cong.
 * Dữ liệu nhập của từng người lấy theo thứ tự: `overrides[employeeId]` gửi lên ⇒ dòng lương ĐANG CÓ của kỳ
 * (tính lại không xoá ngày công / phụ cấp đã nhập — trước 02/12/2026 bấm "Tính lương" ở Lương kế toán là mọi
 * người về đủ công, 0 phụ cấp) ⇒ mặc định (đủ công). Ngày công chuẩn / vùng: gửi lên ⇒ đã lưu ở kỳ ⇒ 26 / I.
 * Người có số ngày công cũ = ngày công chuẩn cũ (đủ công) mà ngày chuẩn đổi ⇒ vẫn tính đủ công theo ngày chuẩn mới.
 * Xoá + tạo dòng + đổi trạng thái trong MỘT giao dịch: hỏng giữa chừng không để lại kỳ nửa cũ nửa mới.
 * Trả { loi } (400) hoặc kết quả.
 */
async function tinhKyLuong(prisma: any, req: AuthRequest, period: any, b: { standardDays?: unknown; vung?: unknown; ngayTraLuong?: unknown; overrides?: Record<string, DauVaoNhanVien> }) {
    let namKyTinhThue: number, standardDays: number, vung: Vung, kyLuong: string
    const caiDat = await docCaiDatKy(prisma, period.id)
    try {
        namKyTinhThue = namKyTinhThueLuong({ nam: Number(period.year), ngayTra: b.ngayTraLuong as any })
        mucGiamTruGiaCanh(namKyTinhThue)
        standardDays = soKhongAm(b.standardDays, 'Ngày công chuẩn', 31) || caiDat.standardDays || 26
        vung = docVung(b.vung) ?? caiDat.vung ?? 1
        kyLuong = kyLuongCua(Number(period.year), Number(period.month))
        tranDongBaoHiem(kyLuong, vung)
    } catch (e: any) {
        return { loi: e.message as string }
    }
    const employees = await prisma.employee.findMany({ where: { status: 'active', ...getBranchFilter(req) } })
    if (employees.length === 0) return { loi: 'Không có nhân viên đang làm việc để tính lương' }
    const cu = new Map<string, any>((await prisma.payrollEntry.findMany({ where: { periodId: period.id } })).map((e: any) => [e.employeeId, e]))
    const overrides = b.overrides || {}
    const ngayChuanCu = caiDat.standardDays || 26
    const created: any[] = []
    const period2 = await prisma.$transaction(async (t: any) => {
        /* KHÔNG nuốt lỗi ở lệnh XOÁ này (21/08/2026): xoá hỏng mà bị nuốt thì vòng dưới tạo dòng mới ĐÈ LÊN dòng
         * cũ ⇒ kỳ lương TRÙNG dòng, tổng lương / BHXH / TNCN nhân đôi mà API vẫn báo thành công. */
        await t.payrollEntry.deleteMany({ where: { periodId: period.id } })
        for (const emp of employees) {
            const ov = overrides[emp.id] || {}
            const dongCu = cu.get(emp.id)
            const congCu = dongCu && Number(dongCu.workDays) !== ngayChuanCu ? Number(dongCu.workDays) : undefined
            const computed = computeEntry(emp, {
                namKyTinhThue, kyLuong, vung, standardDays,
                workDays: ov.workDays ?? congCu,
                allowances: ov.allowances ?? dongCu?.allowances,
                overtimePay: ov.overtimePay ?? dongCu?.overtimePay,
                notes: ov.notes !== undefined ? ov.notes : (dongCu?.notes ?? null),
            })
            created.push(await t.payrollEntry.create({ data: { periodId: period.id, ...computed } }))
        }
        await t.$executeRawUnsafe(`UPDATE "PayrollPeriod" SET "standardDays" = $1, "vung" = $2 WHERE id = $3`, standardDays, vung, period.id)
        /* Tính xong ⇒ 'calculated' (01/12/2026): trang Lương kế toán chỉ hiện nút "Xác nhận" khi kỳ ở 'calculated'. */
        return t.payrollPeriod.update({ where: { id: period.id }, data: { status: 'calculated' } })
    })
    await recalcPeriodTotals(prisma, period.id)
    const muc = mucGiamTruGiaCanh(namKyTinhThue)
    const giamTru = { namKyTinhThue, banThanThang: muc.banThanThang, nguoiPhuThuocThang: muc.nguoiPhuThuocThang, canCu: muc.canCu }
    return { period: period2, entries: created, count: created.length, standardDays, vung, giamTru, bieuThue: thongTinBieuThue(namKyTinhThue, kyLuong, vung) }
}

export async function recalcPeriodTotals(prisma: any, periodId: string) {
    /* Tổng kỳ lương GHI ĐÈ vào PayrollPeriod. Nuốt lỗi ⇒ entries rỗng ⇒ ghi tổng lương = 0 đè
   * lên số đúng — sai vĩnh viễn cho tới khi ai đó tính lại (20/08/2026). */
    const entries = await prisma.payrollEntry.findMany({ where: { periodId } })
    let totalGross = 0, totalDeductions = 0, totalNet = 0
    for (const e of entries) {
        totalGross += Number(e.grossSalary) || 0
        totalDeductions += (Number(e.totalInsuranceEmployee) || 0) + (Number(e.pitAmount) || 0)
        totalNet += Number(e.netSalary) || 0
    }
    return prisma.payrollPeriod.update({
        where: { id: periodId },
        data: { totalGross: pround(totalGross), totalDeductions: pround(totalDeductions), totalNet: pround(totalNet) },
    }).catch(() => null)
}

/**
 * Ngày CUỐI tháng của kỳ lương 'YYYY-MM-DD' — ngày bút toán chi lương. Ghép thẳng từ năm / tháng / số ngày của
 * tháng (Date.UTC ⇒ không phụ thuộc múi giờ máy chủ). Bản cũ `new Date(y, m, 0).toISOString()`: máy chủ chạy giờ
 * VN (Dockerfile TZ) ⇒ 00:00 VN ngày 31 = 17:00 UTC ngày 30 ⇒ bút toán chi lương lùi MỘT ngày (01/12/2026).
 */
export function ngayCuoiKyLuong(nam: number, thang: number): string {
    const soNgay = new Date(Date.UTC(nam, thang, 0)).getUTCDate()
    return `${nam}-${String(thang).padStart(2, '0')}-${String(soNgay).padStart(2, '0')}`
}

/** Kỳ lương chưa xác nhận — còn tính lại / sửa / xoá được. */
const CHUA_CHOT = ['draft', 'calculated']

/**
 * Tổng từng kỳ cho bảng danh sách kỳ lương: số người, BH người LĐ, thuế TNCN, tổng chi phí (gộp + BH doanh nghiệp).
 * Trang Bảng lương kế toán đọc employeeCount / totalPit / totalInsurance / totalCost — bảng PayrollPeriod chỉ lưu
 * gộp / khấu trừ / thực lĩnh ⇒ ba cột kia luôn hiện 0 (01/12/2026). Tính từ dòng lương, không lưu thêm cột.
 */
async function kemTongKy(prisma: any, periods: any[]): Promise<any[]> {
    if (!periods.length) return periods
    const nhom: any[] = await prisma.payrollEntry.groupBy({
        by: ['periodId'],
        where: { periodId: { in: periods.map(p => p.id) } },
        _count: { _all: true },
        _sum: { totalInsuranceEmployee: true, totalInsuranceEmployer: true, pitAmount: true, grossSalary: true },
    })
    const theoKy = new Map(nhom.map(g => [g.periodId, g]))
    return periods.map(p => {
        const g = theoKy.get(p.id)
        const gross = pround(g?._sum?.grossSalary)
        return {
            ...p,
            employeeCount: g?._count?._all ?? 0,
            totalInsurance: pround(g?._sum?.totalInsuranceEmployee),
            totalPit: pround(g?._sum?.pitAmount),
            totalCost: gross + pround(g?._sum?.totalInsuranceEmployer),
        }
    })
}

// ─── Employees ───────────────────────────────────────────────────────────────

// GET /api/payroll/employees
router.get('/employees', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        await ensurePayrollTables(req)
        const prisma = req.storePrisma! as any
        const where: any = { ...getBranchFilter(req) }
        if (req.query.status) where.status = String(req.query.status)
        if (req.query.department) where.department = String(req.query.department)
        const data = await prisma.employee.findMany({ where, orderBy: { code: 'asc' } })
        res.json({ success: true, data })
    } catch (err: any) {
        console.error('GET /payroll/employees error:', err)
        guiLoi(res, err)
    }
})

// POST /api/payroll/employees
router.post('/employees', authMiddleware, SUA, async (req: AuthRequest, res: Response) => {
    try {
        await ensurePayrollTables(req)
        const prisma = req.storePrisma! as any
        const b = req.body || {}
        if (!b.name) return res.status(400).json({ success: false, error: 'Tên nhân viên (name) là bắt buộc' })
        const code = (b.code || `NV${Date.now().toString().slice(-6)}`).toString().trim()
        /* Employee.code chỉ có @@index, KHÔNG @unique — chốt này là thứ DUY NHẤT chặn nhân viên
         * trùng mã, mà nhân viên đôi kéo theo dòng lương đôi (20/08/2026). */
        const existing = await prisma.employee.findFirst({ where: { code } })
        if (existing) return res.status(409).json({ success: false, error: `Mã nhân viên "${code}" đã tồn tại` })
        const data = await prisma.employee.create({
            data: {
                code, name: String(b.name), position: b.position ?? null, department: b.department ?? null,
                baseSalary: pround(b.baseSalary), bankAccount: b.bankAccount ?? null, bankName: b.bankName ?? null,
                taxCode: b.taxCode ?? null, socialInsuranceNo: b.socialInsuranceNo ?? null,
                startDate: b.startDate ?? null, endDate: b.endDate ?? null,
                status: b.status || 'active', dependents: Number(b.dependents) || 0,
                notes: b.notes ?? null, branchId: getBranchId(req) || null,
            },
        })
        res.status(201).json({ success: true, data })
    } catch (err: any) {
        console.error('POST /payroll/employees error:', err)
        guiLoi(res, err)
    }
})

// GET /api/payroll/employees/:id
router.get('/employees/:id', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        await ensurePayrollTables(req)
        const prisma = req.storePrisma! as any
        const emp = await prisma.employee.findUnique({ where: { id: String(req.params.id) } }).catch(() => null)
        if (!emp) return res.status(404).json({ success: false, error: 'Không tìm thấy nhân viên' })
        res.json({ success: true, data: emp })
    } catch (err: any) {
        console.error('GET /payroll/employees/:id error:', err)
        guiLoi(res, err)
    }
})

// PUT /api/payroll/employees/:id
router.put('/employees/:id', authMiddleware, SUA, async (req: AuthRequest, res: Response) => {
    try {
        await ensurePayrollTables(req)
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const emp = await prisma.employee.findUnique({ where: { id } }).catch(() => null)
        if (!emp) return res.status(404).json({ success: false, error: 'Không tìm thấy nhân viên' })
        const b = req.body || {}
        const data: any = {}
        for (const f of ['name', 'position', 'department', 'bankAccount', 'bankName', 'taxCode', 'socialInsuranceNo', 'startDate', 'endDate', 'status', 'notes']) {
            if (b[f] !== undefined) data[f] = b[f]
        }
        if (b.baseSalary !== undefined) data.baseSalary = pround(b.baseSalary)
        if (b.dependents !== undefined) data.dependents = Number(b.dependents) || 0
        if (b.code !== undefined && b.code !== emp.code) {
            const dup = await prisma.employee.findFirst({ where: { code: String(b.code) } })   // xem ghi chú chốt trùng ở trên
            if (dup) return res.status(409).json({ success: false, error: `Mã nhân viên "${b.code}" đã tồn tại` })
            data.code = String(b.code)
        }
        const updated = await prisma.employee.update({ where: { id }, data })
        res.json({ success: true, data: updated })
    } catch (err: any) {
        console.error('PUT /payroll/employees/:id error:', err)
        guiLoi(res, err)
    }
})

// DELETE /api/payroll/employees/:id
router.delete('/employees/:id', authMiddleware, SUA, async (req: AuthRequest, res: Response) => {
    try {
        await ensurePayrollTables(req)
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const emp = await prisma.employee.findUnique({ where: { id } }).catch(() => null)
        if (!emp) return res.status(404).json({ success: false, error: 'Không tìm thấy nhân viên' })
        await prisma.employee.delete({ where: { id } })
        res.json({ success: true, data: { id, deleted: true } })
    } catch (err: any) {
        console.error('DELETE /payroll/employees/:id error:', err)
        guiLoi(res, err)
    }
})

// ─── Periods ───────────────────────────────────────────────────────────────

// GET /api/payroll/periods
router.get('/periods', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        await ensurePayrollTables(req)
        const prisma = req.storePrisma! as any
        const where: any = { ...getBranchFilter(req) }
        if (req.query.status) where.status = String(req.query.status)
        if (req.query.year) where.year = Number(req.query.year)
        const data = await prisma.payrollPeriod.findMany({ where, orderBy: [{ year: 'desc' }, { month: 'desc' }] })
        res.json({ success: true, data: await kemTongKy(prisma, data) })
    } catch (err: any) {
        console.error('GET /payroll/periods error:', err)
        guiLoi(res, err)
    }
})

// POST /api/payroll/periods
router.post('/periods', authMiddleware, TINH, async (req: AuthRequest, res: Response) => {
    try {
        await ensurePayrollTables(req)
        const prisma = req.storePrisma! as any
        const b = req.body || {}
        const month = Number(b.month), year = Number(b.year)
        if (!month || month < 1 || month > 12) return res.status(400).json({ success: false, error: 'month (1-12) là bắt buộc' })
        if (!year) return res.status(400).json({ success: false, error: 'year là bắt buộc' })
        const branchId = getBranchId(req) || null
        /* Chốt trùng KỲ LƯƠNG: nuốt lỗi ⇒ tạo kỳ thứ hai cho cùng tháng ⇒ chi phí lương đôi. */
        const existing = await prisma.payrollPeriod.findFirst({ where: { month, year, ...(branchId ? { branchId } : {}) } })
        if (existing) return res.status(409).json({ success: false, error: `Kỳ lương T${month}/${year} đã tồn tại`, data: existing })
        const data = await prisma.payrollPeriod.create({
            data: { month, year, status: 'draft', notes: b.notes ?? null, branchId, createdBy: req.user?.userId || null },
        })
        res.status(201).json({ success: true, data })
    } catch (err: any) {
        console.error('POST /payroll/periods error:', err)
        guiLoi(res, err)
    }
})

// GET /api/payroll/periods/:id
router.get('/periods/:id', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        await ensurePayrollTables(req)
        const prisma = req.storePrisma! as any
        const period = await prisma.payrollPeriod.findUnique({ where: { id: String(req.params.id) } }).catch(() => null)
        if (!period) return res.status(404).json({ success: false, error: 'Không tìm thấy kỳ lương' })
        const [coTong] = await kemTongKy(prisma, [period])
        res.json({ success: true, data: { ...coTong, entryCount: coTong.employeeCount } })
    } catch (err: any) {
        console.error('GET /payroll/periods/:id error:', err)
        guiLoi(res, err)
    }
})

// PUT /api/payroll/periods/:id — nháp / đã tính (chưa xác nhận)
router.put('/periods/:id', authMiddleware, TINH, async (req: AuthRequest, res: Response) => {
    try {
        await ensurePayrollTables(req)
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const period = await prisma.payrollPeriod.findUnique({ where: { id } }).catch(() => null)
        if (!period) return res.status(404).json({ success: false, error: 'Không tìm thấy kỳ lương' })
        if (!CHUA_CHOT.includes(period.status)) return res.status(400).json({ success: false, error: `Chỉ sửa được kỳ lương chưa xác nhận. Trạng thái: ${period.status}` })
        const b = req.body || {}
        const data: any = {}
        if (b.notes !== undefined) data.notes = b.notes
        if (b.month !== undefined) data.month = Number(b.month)
        if (b.year !== undefined) data.year = Number(b.year)
        const updated = await prisma.payrollPeriod.update({ where: { id }, data })
        res.json({ success: true, data: updated })
    } catch (err: any) {
        console.error('PUT /payroll/periods/:id error:', err)
        guiLoi(res, err)
    }
})

// DELETE /api/payroll/periods/:id — nháp / đã tính (chưa xác nhận)
router.delete('/periods/:id', authMiddleware, TINH, async (req: AuthRequest, res: Response) => {
    try {
        await ensurePayrollTables(req)
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const period = await prisma.payrollPeriod.findUnique({ where: { id } }).catch(() => null)
        if (!period) return res.status(404).json({ success: false, error: 'Không tìm thấy kỳ lương' })
        if (!CHUA_CHOT.includes(period.status)) return res.status(400).json({ success: false, error: `Chỉ xóa được kỳ lương chưa xác nhận. Trạng thái: ${period.status}` })
        await prisma.payrollEntry.deleteMany({ where: { periodId: id } }).catch(() => {})
        await prisma.payrollPeriod.delete({ where: { id } })
        res.json({ success: true, data: { id, deleted: true } })
    } catch (err: any) {
        console.error('DELETE /payroll/periods/:id error:', err)
        guiLoi(res, err)
    }
})

// POST /api/payroll/periods/:id/calculate — auto-calc entries for active employees
// Body: { standardDays?, ngayTraLuong?: 'YYYY-MM-DD', overrides?: { [employeeId]: { workDays, allowances, overtimePay, notes } } }
// `ngayTraLuong` (tuỳ chọn): ngày THỰC TRẢ lương — quyết định năm kỳ tính thuế ⇒ mức giảm trừ gia cảnh
// (lương T12/2025 trả 09/01/2026 dùng mức 2026). Không gửi ⇒ năm của kỳ lương.
router.post('/periods/:id/calculate', authMiddleware, TINH, async (req: AuthRequest, res: Response) => {
    try {
        await ensurePayrollTables(req)
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const period = await prisma.payrollPeriod.findUnique({ where: { id } }).catch(() => null)
        if (!period) return res.status(404).json({ success: false, error: 'Không tìm thấy kỳ lương' })
        if (!CHUA_CHOT.includes(period.status)) return res.status(400).json({ success: false, error: `Chỉ tính được kỳ lương chưa xác nhận. Trạng thái: ${period.status}` })
        const b = req.body || {}
        let overrides: Record<string, DauVaoNhanVien>
        try { overrides = docDauVaoNhanVien(b.overrides) } catch (e: any) { return res.status(400).json({ success: false, error: e.message }) }
        const kq = await tinhKyLuong(prisma, req, period, { standardDays: b.standardDays, vung: b.vung, ngayTraLuong: b.ngayTraLuong, overrides })
        if ('loi' in kq) return res.status(400).json({ success: false, error: kq.loi })
        res.json({ success: true, data: kq })
    } catch (err: any) {
        console.error('POST /payroll/periods/:id/calculate error:', err)
        guiLoi(res, err)
    }
})

/** overrides = { [employeeId]: { workDays, allowances, overtimePay, notes } } — kiểm số, NÉM khi sai. */
function docDauVaoNhanVien(raw: unknown): Record<string, DauVaoNhanVien> {
    if (raw === undefined || raw === null) return {}
    if (typeof raw !== 'object' || Array.isArray(raw)) throw new RangeError('overrides phải là object { employeeId: {...} }')
    const ra: Record<string, DauVaoNhanVien> = {}
    for (const [id, v] of Object.entries(raw as Record<string, any>)) {
        if (!v || typeof v !== 'object') continue
        ra[id] = {
            workDays: soKhongAm(v.workDays, 'Ngày công', 31),
            allowances: soKhongAm(v.allowances, 'Phụ cấp'),
            overtimePay: soKhongAm(v.overtimePay, 'Tiền làm thêm'),
            ...(v.notes !== undefined ? { notes: v.notes === null ? null : String(v.notes).slice(0, 500) } : {}),
        }
    }
    return ra
}

/* POST /api/payroll/bang-cong — trang "Bảng lương & BHXH" gửi DỮ LIỆU NHẬP của một tháng (02/12/2026):
 * { year, month, standardDays?, vung?, ngayTraLuong?, rows: [{ employeeId, workDays?, allowances?, overtimePay?,
 *   dependents?, notes? }] }. Máy chủ: tìm / tạo kỳ lương của tháng (theo chi nhánh), cập nhật số người phụ thuộc
 * vào hồ sơ nhân viên (giảm trừ gia cảnh là của NGƯỜI, không phải của tháng), rồi tính cả kỳ như nút Tính lương
 * ở Lương kế toán. Người không có trong rows ⇒ giữ dữ liệu đã nhập / đủ công. Kỳ đã xác nhận ⇒ 409, không đụng. */
router.post('/bang-cong', authMiddleware, TINH, async (req: AuthRequest, res: Response) => {
    try {
        await ensurePayrollTables(req)
        const prisma = req.storePrisma! as any
        const b = req.body || {}
        const month = Number(b.month), year = Number(b.year)
        if (!Number.isInteger(month) || month < 1 || month > 12) return res.status(400).json({ success: false, error: 'month (1-12) là bắt buộc' })
        if (!Number.isInteger(year) || year < 2020 || year > 2100) return res.status(400).json({ success: false, error: 'year không hợp lệ' })
        if (!Array.isArray(b.rows) || b.rows.length > 1000) return res.status(400).json({ success: false, error: 'rows phải là mảng (tối đa 1000 dòng)' })
        const overridesTho: Record<string, any> = {}
        const nguoiPhuThuoc = new Map<string, number>()
        for (const r of b.rows) {
            const eid = typeof r?.employeeId === 'string' ? r.employeeId.trim() : ''
            if (!eid) return res.status(400).json({ success: false, error: 'Mỗi dòng cần employeeId' })
            overridesTho[eid] = r
            if (r.dependents !== undefined && r.dependents !== null && r.dependents !== '') {
                const n = Number(r.dependents)
                if (!Number.isInteger(n) || n < 0 || n > 20) return res.status(400).json({ success: false, error: `Số người phụ thuộc không hợp lệ: "${String(r.dependents)}"` })
                nguoiPhuThuoc.set(eid, n)
            }
        }
        let overrides: Record<string, DauVaoNhanVien>
        try { overrides = docDauVaoNhanVien(overridesTho) } catch (e: any) { return res.status(400).json({ success: false, error: e.message }) }

        const ids = Object.keys(overrides)
        if (ids.length) {
            const coThat = await prisma.employee.findMany({ where: { id: { in: ids }, status: 'active', ...getBranchFilter(req) }, select: { id: true, dependents: true } })
            const biet = new Map<string, any>(coThat.map((e: any) => [e.id, e]))
            const la = ids.filter(id => !biet.has(id))
            if (la.length) return res.status(400).json({ success: false, error: `${la.length} dòng không phải nhân viên đang làm của chi nhánh này (đã nghỉ / bị xoá?) — tải lại trang`, data: { khongThay: la.slice(0, 20) } })
            for (const [id, n] of nguoiPhuThuoc) {
                if (Number(biet.get(id)?.dependents) !== n) await prisma.employee.update({ where: { id }, data: { dependents: n } })
            }
        }

        const branchId = getBranchId(req) || null
        let period = await prisma.payrollPeriod.findFirst({ where: { month, year, ...(branchId ? { branchId } : {}) } })
        if (period && !CHUA_CHOT.includes(period.status)) {
            return res.status(409).json({ success: false, error: `Kỳ lương T${month}/${year} đã ${period.status === 'paid' ? 'chi trả' : 'xác nhận'} — không sửa được nữa`, data: { period } })
        }
        if (!period) {
            period = await prisma.payrollPeriod.create({ data: { month, year, status: 'draft', notes: null, branchId, createdBy: req.user?.userId || null } })
        }
        const kq = await tinhKyLuong(prisma, req, period, { standardDays: b.standardDays, vung: b.vung, ngayTraLuong: b.ngayTraLuong, overrides })
        if ('loi' in kq) return res.status(400).json({ success: false, error: kq.loi })
        res.json({ success: true, data: kq })
    } catch (err: any) {
        console.error('POST /payroll/bang-cong error:', err)
        guiLoi(res, err)
    }
})

/* GET /api/payroll/bieu-thue?nam=2026&ky=2026-07&vung=1 — biểu thuế TNCN tháng / năm, mức giảm trừ, tỷ lệ + trần
 * đóng BH của kỳ. Chỉ là luật (không có số liệu cửa hàng) ⇒ chỉ cần đăng nhập: trang thuế cũng đọc. Trang web hiện
 * biểu theo đây, KHÔNG chép tay biểu thuế (trước 02/12/2026 có 4 bản chép tay, đều 7 bậc). */
router.get('/bieu-thue', authMiddleware, (req: AuthRequest, res: Response) => {
    try {
        const nam = Number(req.query.nam) || new Date(Date.now() + 7 * 3600_000).getUTCFullYear()
        const ky = req.query.ky ? String(req.query.ky) : null
        res.json({ success: true, data: thongTinBieuThue(nam, ky, docVung(req.query.vung)) })
    } catch (e: any) {
        res.status(400).json({ success: false, error: e?.message || 'Tham số không hợp lệ' })
    }
})

/**
 * Bút toán TRÍCH LƯƠNG của một kỳ (gộp cả kỳ) — dòng nào số 0 thì bỏ. Khoá tham chiếu `PAYROLL-YYYY-MM-<loại>`
 * (chi trả có sẵn `-PAY`). Hai vế TK 334: Có = tổng thu nhập; Nợ = BH người LĐ + thuế TNCN (+ chi trả thực lĩnh lúc
 * chi) ⇒ chi xong 334 của kỳ về đúng 0. Tài khoản 6411 "CP lương nhân viên" — trùng bộ map chi phí loại 'salary'
 * (lib/autoJournalPurchase), 3383 / 3384 / 3386 / 3335 theo hệ thống tài khoản (lib/chartOfAccounts).
 */
export function butToanTrichLuong(period: { year: number; month: number }, entries: any[]) {
    const tong = (f: string) => pround(entries.reduce((s, e) => s + (Number(e[f]) || 0), 0))
    const nhan = `T${period.month}/${period.year}`
    const ref = `PAYROLL-${period.year}-${String(period.month).padStart(2, '0')}`
    const dong = [
        { loai: 'LUONG', amount: tong('grossSalary'), description: `Trích lương ${nhan}`, no: ['6411', 'CP lương nhân viên'], co: ['334', 'Phải trả người lao động'] },
        { loai: 'BHXH-DN', amount: tong('bhxhEmployer'), description: `BHXH doanh nghiệp đóng ${nhan}`, no: ['6411', 'CP lương nhân viên'], co: ['3383', 'Bảo hiểm xã hội'] },
        { loai: 'BHYT-DN', amount: tong('bhytEmployer'), description: `BHYT doanh nghiệp đóng ${nhan}`, no: ['6411', 'CP lương nhân viên'], co: ['3384', 'Bảo hiểm y tế'] },
        { loai: 'BHTN-DN', amount: tong('bhtnEmployer'), description: `BHTN doanh nghiệp đóng ${nhan}`, no: ['6411', 'CP lương nhân viên'], co: ['3386', 'Bảo hiểm thất nghiệp'] },
        { loai: 'BHXH-NV', amount: tong('bhxhEmployee'), description: `BHXH trừ lương người lao động ${nhan}`, no: ['334', 'Phải trả người lao động'], co: ['3383', 'Bảo hiểm xã hội'] },
        { loai: 'BHYT-NV', amount: tong('bhytEmployee'), description: `BHYT trừ lương người lao động ${nhan}`, no: ['334', 'Phải trả người lao động'], co: ['3384', 'Bảo hiểm y tế'] },
        { loai: 'BHTN-NV', amount: tong('bhtnEmployee'), description: `BHTN trừ lương người lao động ${nhan}`, no: ['334', 'Phải trả người lao động'], co: ['3386', 'Bảo hiểm thất nghiệp'] },
        { loai: 'TNCN', amount: tong('pitAmount'), description: `Thuế TNCN khấu trừ ${nhan}`, no: ['334', 'Phải trả người lao động'], co: ['3335', 'Thuế thu nhập cá nhân'] },
    ]
    return dong.filter(d => d.amount > 0).map(d => ({
        description: d.description, amount: d.amount, reference: `${ref}-${d.loai}`, referenceType: 'payroll',
        debitAccount: d.no[0], debitAccountName: d.no[1], creditAccount: d.co[0], creditAccountName: d.co[1],
    }))
}

/** Dòng PayrollRecord chép từ một dòng lương kỳ kế toán — các trang đọc PayrollRecord (quyết toán TNCN, sổ lương,
 *  thuế) thấy ĐÚNG số của kỳ. totalCost = tổng thu nhập + BH doanh nghiệp. */
function dongBangLuongTuKy(period: any, e: any, emp: any, standardDays: number) {
    return {
        employeeName: e.employeeName || emp?.name || 'NV', employeeCode: e.employeeCode || emp?.code || null,
        department: emp?.department || null,
        grossSalary: pround(emp?.baseSalary), workdays: Math.round(standardDays), actualDays: Math.round(Number(e.workDays) || 0),
        bonus: pround((Number(e.allowances) || 0) + (Number(e.overtimePay) || 0)), actualGross: pround(e.grossSalary),
        bhxh_emp: pround(e.bhxhEmployee), bhyt_emp: pround(e.bhytEmployee), bhtn_emp: pround(e.bhtnEmployee),
        bhxh_er: pround(e.bhxhEmployer), bhyt_er: pround(e.bhytEmployer), bhtn_er: pround(e.bhtnEmployer),
        pit: pround(e.pitAmount), netSalary: pround(e.netSalary),
        totalCost: pround(e.grossSalary) + pround(e.totalInsuranceEmployer),
        dependents: Number(e.dependents) || 0, status: 'pending', notes: `${GHI_CHU_CHEP_TU_KY}${period.id}`,
    }
}

// POST /api/payroll/periods/:id/confirm — draft|calculated → confirmed (+ bút toán trích lương + chép PayrollRecord)
router.post('/periods/:id/confirm', authMiddleware, DUYET, async (req: AuthRequest, res: Response) => {
    try {
        await ensurePayrollTables(req)
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const period = await prisma.payrollPeriod.findUnique({ where: { id } }).catch(() => null)
        if (!period) return res.status(404).json({ success: false, error: 'Không tìm thấy kỳ lương' })
        if (!CHUA_CHOT.includes(period.status)) return res.status(400).json({ success: false, error: `Chỉ xác nhận được kỳ lương chưa xác nhận. Trạng thái: ${period.status}` })
        const entries = await prisma.payrollEntry.findMany({ where: { periodId: id } })
        if (entries.length === 0) return res.status(400).json({ success: false, error: 'Kỳ lương chưa có bảng lương. Hãy tính lương trước.' })
        const branchId = getBranchId(req) || null
        const ngay = ngayCuoiKyLuong(Number(period.year), Number(period.month))
        const nhan = `T${period.month}/${period.year}`
        {
            const khoa = await khoaSoChan(prisma, branchId, ngay)
            if (khoa) {
                return res.status(423).json({
                    success: false, code: 'PERIOD_LOCKED', lockDate: khoa.lockDate,
                    error: `Kỳ kế toán đã khoá sổ đến ${khoa.lockDate}, không ghi được bút toán trích lương ${nhan} vào kỳ đó. Bỏ khoá sổ rồi xác nhận lại.`,
                })
            }
        }
        const caiDat = await docCaiDatKy(prisma, id)
        const nhanVien = await prisma.employee.findMany({ where: { id: { in: entries.map((e: any) => e.employeeId) } } })
        const nvTheoId = new Map<string, any>(nhanVien.map((e: any) => [e.id, e]))
        const butToan = butToanTrichLuong(period, entries)
        const userId = req.user?.userId || null
        /* MỘT giao dịch: giành kỳ (updateMany có điều kiện trạng thái — hai lần bấm cùng lúc chỉ một lần qua) ⇒ bút
         * toán trích lương ⇒ chép PayrollRecord. Hỏng ở đâu cũng không còn kỳ "đã xác nhận" mà sổ thiếu bút toán. */
        const updated = await prisma.$transaction(async (t: any) => {
            const gianh = await t.payrollPeriod.updateMany({ where: { id, status: { in: CHUA_CHOT } }, data: { status: 'confirmed', confirmedAt: new Date() } })
            if (gianh.count !== 1) return null
            for (const bt of butToan) {
                await t.journalEntry.create({ data: { ...bt, date: ngay, branchId, createdBy: userId } })
            }
            for (const e of entries) {
                const dong = dongBangLuongTuKy(period, e, nvTheoId.get(e.employeeId), caiDat.standardDays || 26)
                await t.payrollRecord.upsert({
                    where: { employeeId_year_month: { employeeId: e.employeeId, year: Number(period.year), month: Number(period.month) } },
                    create: { employeeId: e.employeeId, year: Number(period.year), month: Number(period.month), ...dong },
                    update: dong,
                })
            }
            return t.payrollPeriod.findUnique({ where: { id } })
        })
        if (!updated) return res.status(409).json({ success: false, error: 'Kỳ lương vừa được xác nhận ở nơi khác — tải lại trang' })
        await recalcPeriodTotals(prisma, id)
        /* Đã ghi lương bằng PHIẾU CHI loại "Lương" (Nợ 6411) cho tháng này ⇒ xác nhận kỳ là chi phí lương vào sổ HAI lần. */
        let canhBao: string | null = null
        try {
            const dau = new Date(`${kyLuongCua(Number(period.year), Number(period.month))}-01T00:00:00+07:00`)
            const cuoi = new Date(`${ngay}T23:59:59.999+07:00`)
            const chi = await prisma.expense.aggregate({ where: { category: 'salary', status: { not: 'cancelled' }, date: { gte: dau, lte: cuoi } }, _sum: { amount: true }, _count: { _all: true } })
            const so = Number(chi?._count?._all) || 0
            if (so > 0) canhBao = `Tháng ${nhan} đã có ${so} phiếu chi loại «Lương» (${pround(chi._sum?.amount).toLocaleString('vi-VN')}đ). Kỳ lương vừa ghi chi phí lương vào sổ — nếu các phiếu chi đó là trả CHÍNH khoản lương này thì chi phí đang tính hai lần: huỷ phiếu chi hoặc đổi loại.`
        } catch { /* không đọc được phiếu chi ⇒ không cảnh báo (thà im còn hơn báo sai) */ }
        res.json({ success: true, data: { ...updated, butToan: butToan.length, canhBao } })
    } catch (err: any) {
        console.error('POST /payroll/periods/:id/confirm error:', err)
        guiLoi(res, err)
    }
})

// POST /api/payroll/periods/:id/pay — confirmed → paid + journal (Nợ 334/Có 112)
router.post('/periods/:id/pay', authMiddleware, CHI, async (req: AuthRequest, res: Response) => {
    try {
        await ensurePayrollTables(req)
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const period = await prisma.payrollPeriod.findUnique({ where: { id } }).catch(() => null)
        if (!period) return res.status(404).json({ success: false, error: 'Không tìm thấy kỳ lương' })
        if (period.status === 'paid') return res.status(400).json({ success: false, error: 'Kỳ lương đã chi trả' })
        if (period.status !== 'confirmed') return res.status(400).json({ success: false, error: `Chỉ chi trả được kỳ lương đã xác nhận. Trạng thái: ${period.status}` })
        await recalcPeriodTotals(prisma, id)
        const refreshed = await prisma.payrollPeriod.findUnique({ where: { id } })
        /* `findUnique` trả `T | null` — phải chặn (21/08/2026). Đây là đường CHI TRẢ LƯƠNG: kỳ lương
         * biến mất giữa chừng (ai đó xoá, hoặc đọc hỏng) thì `refreshed.totalNet` ném TypeError,
         * route 500 giữa lúc đang chi. Lỗi này TypeScript thấy ngay khi bỏ `as any` — nó bị che vì
         * cả file ép `any`. Xem `DE-XUAT-bo-as-any.md`. */
        if (!refreshed) return res.status(409).json({ success: false, error: 'Kỳ lương vừa bị thay đổi hoặc xoá — tải lại rồi thử lại' })
        const totalNet = pround(refreshed.totalNet)
        const branchId = getBranchId(req) || null
        const userId = req.user?.userId || null
        const monthLabel = `T${period.month}/${period.year}`
        const payDate = ngayCuoiKyLuong(Number(period.year), Number(period.month))
        const ref = `PAYROLL-${period.year}-${String(period.month).padStart(2, '0')}`
        /* GHI SỔ VÀ ĐÁNH DẤU "ĐÃ CHI" PHẢI ĐI CÙNG NHAU (20/08/2026). Bản cũ: bút toán hỏng thì chỉ
         * `console.error` rồi VẪN đặt status='paid' — kỳ lương báo đã chi trong khi sổ không có
         * đồng nào chi lương. Đúng cơ chế làm "sổ kế toán không phản ánh" (xem memory cùng tên). */
        /* KHOÁ SỔ (03/09/2026 — điểm lỗi 6). Route này ghi THẲNG journalEntry.create
         * chứ không đi qua autoJournal*, nên chốt khoá sổ đặt trong hai lib đó không
         * chạm tới. Bút toán chi lương mang ngày CUỐI THÁNG của kỳ lương, tức rất dễ
         * rơi vào kỳ đã khoá khi trả lương chậm — đúng ca cần chặn. */
        {
            const khoa = await khoaSoChan(prisma, branchId, payDate)
            if (khoa) {
                res.status(423).json({
                    success: false, code: 'PERIOD_LOCKED', lockDate: khoa.lockDate,
                    error: `Kỳ kế toán đã khoá sổ đến ${khoa.lockDate}, không ghi được bút toán chi lương ${monthLabel} vào kỳ đó. Bỏ khoá sổ rồi chi lại, hoặc kiểm tra lại kỳ lương.`,
                })
                return
            }
        }

        const created: any[] = []
        const updated = await prisma.$transaction(async (t: any) => {
            if (totalNet > 0) {
                // Chi lương: Nợ 334 (Phải trả người LĐ) / Có 112 (Tiền gửi ngân hàng)
                const entry = await t.journalEntry.create({
                    data: {
                        date: payDate, description: `Chi lương ${monthLabel}`,
                        debitAccount: '334', debitAccountName: 'Phải trả người lao động',
                        creditAccount: '112', creditAccountName: 'Tiền gửi ngân hàng',
                        amount: totalNet, reference: `${ref}-PAY`, referenceType: 'payroll',
                        branchId, createdBy: userId,
                    },
                })
                created.push(entry)
            }
            const luc = new Date()
            // Dòng PayrollRecord chép lúc xác nhận đi theo kỳ: "đã trả" cùng lúc với bút toán chi
            await t.payrollRecord.updateMany({ where: { notes: `${GHI_CHU_CHEP_TU_KY}${id}` }, data: { status: 'paid', paidAt: luc } })
            return t.payrollPeriod.update({ where: { id }, data: { status: 'paid', paidAt: luc } })
        })
        res.json({ success: true, data: { period: updated, journalEntries: created, totalPaid: totalNet } })
    } catch (err: any) {
        console.error('POST /payroll/periods/:id/pay error:', err)
        guiLoi(res, err)
    }
})

// GET /api/payroll/periods/:id/entries
router.get('/periods/:id/entries', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        await ensurePayrollTables(req)
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const period = await prisma.payrollPeriod.findUnique({ where: { id } }).catch(() => null)
        if (!period) return res.status(404).json({ success: false, error: 'Không tìm thấy kỳ lương' })
        const entries = await prisma.payrollEntry.findMany({ where: { periodId: id }, orderBy: { employeeCode: 'asc' } })
        // caiDat: ngày công chuẩn + vùng đã lưu của kỳ (cột thô, không có trong model) — trang bảng công điền lại ô nhập
        res.json({ success: true, data: entries, caiDat: await docCaiDatKy(prisma, id) })
    } catch (err: any) {
        console.error('GET /payroll/periods/:id/entries error:', err)
        guiLoi(res, err)
    }
})

// GET /api/payroll/periods/:id/payslip/:employeeId
router.get('/periods/:id/payslip/:employeeId', authMiddleware, requirePermission('payroll.view', 'payroll.print_slip'), async (req: AuthRequest, res: Response) => {
    try {
        await ensurePayrollTables(req)
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const employeeId = String(req.params.employeeId)
        const period = await prisma.payrollPeriod.findUnique({ where: { id } }).catch(() => null)
        if (!period) return res.status(404).json({ success: false, error: 'Không tìm thấy kỳ lương' })
        const entry = await prisma.payrollEntry.findFirst({ where: { periodId: id, employeeId } }).catch(() => null)
        if (!entry) return res.status(404).json({ success: false, error: 'Không tìm thấy bảng lương của nhân viên trong kỳ này' })
        const employee = await prisma.employee.findUnique({ where: { id: employeeId } }).catch(() => null)
        res.json({
            success: true,
            data: {
                period: { id: period.id, month: period.month, year: period.year, status: period.status, label: `T${period.month}/${period.year}` },
                employee, payslip: entry,
            },
        })
    } catch (err: any) {
        console.error('GET /payroll/periods/:id/payslip/:employeeId error:', err)
        guiLoi(res, err)
    }
})

export default router

