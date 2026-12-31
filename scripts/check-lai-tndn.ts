/**
 * Ca kiểm LÃI và THUẾ TNDN TÍNH TỪ SỔ — npx tsx scripts/check-lai-tndn.ts
 *
 * Lỗi 20/12/2026: tab «03/TNDN» cộng GỘP bên Có của doanh thu và bên Nợ của chi phí, nên phiếu bán đã huỷ (SALE- + VOID-SALE-)
 * vẫn nằm trong doanh thu, giá vốn và lãi tính thuế; trang «Thuế TNDN» của cùng quý lại ra số khác. Nơi trừ bút đảo thì quên
 * TK 521, và chưa nơi nào bỏ bút kết chuyển 911 (khoá sổ xong là lãi ra 0). Nay mọi nơi gọi tinhLaiLo (lib/baoCaoTaiChinh).
 *
 *  A. Tab «03/TNDN» và trang «Thuế TNDN»: từng quý và cả năm ra đúng số TÍNH TAY, hai trang bằng nhau từng đồng.
 *  B. Nơi khác lấy lãi từ sổ cũng ra đúng số đó: Quản Lý Thuế, Phân Tích DT, tổng hợp năm, KQKD, tạm nộp quý, quyết toán có
 *     điều chỉnh, công cụ AI, XML, phụ lục chi phí — kể cả khi bảng Expense có tiền trả nhà cung cấp, phiếu chờ duyệt, phiếu đã huỷ.
 *  C. Kết chuyển 911 — bằng CHÍNH hai route kết chuyển và bút gõ tay — không làm đổi số nào; bảng cân đối vẫn thấy bút kết chuyển.
 *  D. Lưu tờ khai: số tự tính lại từ sổ, danh sách trả đủ ct01…ct07 cho web.
 *  E. Lưu chuyển tiền (B03-DN, trực tiếp): từng dòng đúng mã số, cộng lại đúng bằng biến động 111 + 112 + 113 của sổ.
 *  F. Đọc sổ hỏng ⇒ báo lỗi, không ra «0đ». Quý sai ⇒ 400.
 *  G. Nhận diện bút kết chuyển.
 *  H. Kết chuyển: ăn cả hoặc không gì, kỳ đã chốt thì không chốt lại, số dư ngược chiều cũng về 0.
 *  I. Phiếu bán so với sổ: độ phủ sổ, năm chưa ghi sổ không bịa lãi, phụ lục doanh thu theo nhóm hàng, tệp XML tải về.
 *  J. Bảng kê mua vào / bán ra: kỳ theo ngày chứng từ, tiền thuế chỉ lấy từ chứng từ, tổng thuế bằng chỉ tiêu [25] / [35] của tờ khai.
 *  K. Số dư tài khoản, cân đối phát sinh.   L. Ngân sách.   M. Tỷ giá và đánh giá lại ngoại tệ.
 *  N. Hoá đơn điều chỉnh.   O. Nhật ký kiểm toán.   P. Thêm / xoá tài khoản.
 *  Q. Thuế suất TNDN chọn theo từng cửa hàng, từng năm: mọi nơi cùng đổi, lãi giữ nguyên, năm khác và cửa hàng khác vẫn 20%.
 *
 * Express thật, đúng thứ tự mount ở src/index.ts; prisma giả theo select/where. Mọi số tiền ở đây là số bịa.
 */
import express from 'express'
import type { AddressInfo } from 'net'
import taxRouter from '../src/routes/tax'
import taxAuditRouter from '../src/routes/taxAudit'
import taxDeclRouter from '../src/routes/taxDeclarations'
import accountingRouter from '../src/routes/accounting'
import { FINANCE_TOOLS } from '../src/routes/mcpFinanceTools'
import { authMiddleware } from '../src/middleware/auth'
import { laKetChuyen, tinhB01 } from '../src/lib/baoCaoTaiChinh'
import { layLaiLoTheoNam } from '../src/lib/citAdjustment'
import { phieuTraGia, themHangTra } from './gia-hang-tra'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}
const nhom = (ten: string) => console.log(`\n── ${ten}`)
/** Mọi khoá của `mong` phải có đúng giá trị đó trong `thuc`; sai khoá nào in khoá đó. */
const khopSo = (ten: string, thuc: any, mong: Record<string, unknown>) => {
    const sai = Object.entries(mong).filter(([k, v]) => JSON.stringify(thuc?.[k]) !== JSON.stringify(v)).map(([k, v]) => ({ [k]: thuc?.[k], mong: v }))
    dung(ten, sai.length === 0, sai)
}

// ─── Sổ giả ──────────────────────────────────────────────────────────────────────────────────────────────
const NAM = 2031
type BT = { date: string; debitAccount: string; creditAccount: string; amount: number; reference: string; referenceType: string }
const bt = (ngay: string, no: string, co: string, amount: number, reference: string, referenceType = 'sale'): BT =>
    ({ date: `${NAM}-${ngay}`, debitAccount: no, creditAccount: co, amount, reference, referenceType })
/** Bút đảo đúng kiểu hệ thống ghi lúc huỷ chứng từ: đổi chỗ Nợ/Có, cùng số tiền, ref thêm tiền tố. */
const dao = (b: BT, ngay: string, tienTo = 'VOID-'): BT =>
    ({ ...b, date: `${NAM}-${ngay}`, debitAccount: b.creditAccount, creditAccount: b.debitAccount, reference: tienTo + b.reference })

const HUY_B2 = [
    bt('10-12', '131', '511', 50_000_000, 'SALE-B2'),
    bt('10-12', '131', '3331', 4_000_000, 'VAT-B2'),
    bt('10-12', '521', '131', 2_000_000, 'DISC-B2'),
    bt('10-12', '632', '156', 41_000_000, 'COGS-B2'),
]
const HOAN_C1 = [bt('11-02', '131-SHOPEE', '511', 8_000_000, 'SALE-ONLINE-C1'), bt('11-02', '632', '156', 5_000_000, 'COGS-ONLINE-C1')]
const DIEU_CHINH_B3 = bt('11-05', '131', '511', 700_000, 'ADJ-SALE-B3')
const CHI_HUY = bt('11-06', '6421', '111', 5_000_000, 'EXP-9', 'expense')
const KHAU_HAO_NHAM = bt('11-28', '6424', '214', 100_000, 'DEP-NHAM', 'depreciation')
const LAI_VAY_NHAM = bt('11-29', '635', '112', 150_000, 'LAIVAY-NHAM', 'manual')
const NOP_THUE_NHAM = bt('12-02', '3334', '112', 300_000, 'NOPTHUE-NHAM', 'manual')
const CHIA_LAI_NHAM = bt('12-03', '421', '112', 500_000, 'COTUC-NHAM', 'manual')

const taoSo = (): BT[] => [
    // Năm trước: giảm giá 521 biến lãi gộp thành LỖ 300.000 (bỏ quên 521 là lỗ chỉ còn 100.000)
    { ...bt('12-31', '131', '511', 1_000_000, 'SALE-Z1'), date: `${NAM - 1}-12-31` },
    { ...bt('12-31', '521', '131', 200_000, 'DISC-Z1'), date: `${NAM - 1}-12-31` },
    { ...bt('12-31', '632', '156', 1_100_000, 'COGS-Z1'), date: `${NAM - 1}-12-31` },

    // Quý 1: lãi 3.000.000 (có bút đúng ngày cuối quý)
    bt('01-15', '131', '511', 10_000_000, 'SALE-A1'),
    bt('01-15', '131', '3331', 800_000, 'VAT-A1'),
    bt('01-15', '632', '156', 6_000_000, 'COGS-A1'),
    bt('03-31', '6421', '111', 1_000_000, 'EXP-A2', 'expense'),

    // Quý 2: LỖ 2.500.000 (bút đúng ngày đầu và ngày cuối quý)
    bt('04-01', '131', '511', 2_000_000, 'SALE-A3'),
    bt('04-01', '632', '156', 1_500_000, 'COGS-A3'),
    bt('06-30', '6411', '112', 3_000_000, 'EXP-A4', 'expense'),

    // Quý 3: bút toán lẻ đồng — doanh thu 1.000.000,4 và giá vốn 600.000,6
    bt('08-10', '131', '511', 1_000_000.4, 'SALE-F1'),
    bt('08-10', '632', '156', 600_000.6, 'COGS-F1'),

    // Quý 4: một phiếu giữ lại, phần còn lại là huỷ / hoàn / điều chỉnh / trả hàng
    bt('10-05', '131', '511', 20_000_000, 'SALE-B1'),
    bt('10-05', '131', '3331', 1_600_000, 'VAT-B1'),
    bt('10-05', '521', '131', 400_000, 'DISC-B1'),
    bt('10-05', '632', '156', 12_000_000, 'COGS-B1'),
    ...HUY_B2, ...HUY_B2.map(b => dao(b, '10-13')),                    // phiếu huỷ: VOID-SALE / VOID-VAT / VOID-DISC / VOID-COGS
    ...HOAN_C1, ...HOAN_C1.map(b => dao(b, '12-01', 'REV-')),          // đơn sàn hoàn tiền: REV-
    bt('11-04', '511', '131', 500_000, 'ADJ-SALE-B1'),                 // điều chỉnh giảm doanh thu
    bt('11-04', '632', '156', 300_000, 'ADJ-COGS-B1'),                 // điều chỉnh tăng giá vốn
    DIEU_CHINH_B3, dao(DIEU_CHINH_B3, '11-06'),                        // điều chỉnh rồi huỷ: VOID-ADJ-
    bt('11-10', '5212', '131', 1_500_000, 'RET-D1', 'return'),         // khách trả hàng
    bt('11-10', '156', '632', 900_000, 'RETCOGS-D1', 'return'),
    bt('11-11', '6411', '111', 1_000_000, 'EXP-B4', 'expense'),
    bt('11-12', '6421', '111', 1_200_000, 'EXP-B5', 'expense'),
    CHI_HUY, dao(CHI_HUY, '11-07'),
    bt('11-28', '6424', '214', 600_000, 'DEP-B6', 'depreciation'),
    KHAU_HAO_NHAM, dao(KHAU_HAO_NHAM, '11-28', 'REV-'),
    bt('11-30', '112', '515', 200_000, 'LAITG-B7', 'manual'),
    bt('11-30', '635', '112', 350_000, 'LAIVAY-B8', 'manual'),
    LAI_VAY_NHAM, dao(LAI_VAY_NHAM, '11-29', 'REV-'),
    bt('12-05', '111', '711', 120_000, 'TNK-B9', 'manual'),
    bt('12-05', '811', '111', 80_000, 'CPK-B10', 'manual'),
    bt('12-06', '214', '211', 250_000, 'KK-TS1', 'inventory-count'),   // thanh lý tài sản: xoá hao mòn + lỗ phần còn lại
    bt('12-06', '811', '211', 50_000, 'KK-TS1', 'inventory-count'),
    bt('12-20', '3334', '112', 1_000_000, 'NOPTHUE-B11', 'manual'),
    NOP_THUE_NHAM, dao(NOP_THUE_NHAM, '12-02', 'REV-'),
    bt('12-21', '421', '112', 2_000_000, 'COTUC-B12', 'manual'),
    CHIA_LAI_NHAM, dao(CHIA_LAI_NHAM, '12-03', 'REV-'),
    bt('12-31', '821', '3334', 900_000, 'CIT-B13', 'manual'),          // chi phí thuế TNDN: KHÔNG nằm trong lãi trước thuế
    bt('10-20', '133', '331', 500_000, 'IMPVAT-B14', 'import'),        // thuế GTGT đầu vào: khoá sổ bù với đầu ra, tờ khai phải giữ nguyên

    // Năm sau: không được lọt vào quý 4
    { ...bt('01-01', '131', '511', 77_000_000, 'SALE-Y1'), date: `${NAM + 1}-01-01` },
]

/* Số TÍNH TAY từ sổ trên. Quý 4: 511 = 20.000.000 − 500.000 · 521 = 400.000 + 1.500.000 · 632 = 12.000.000 + 300.000 − 900.000
 * · 641 = 1.000.000 · 642 = 1.200.000 + 600.000 · 811 = 80.000 + 50.000 · 515 = 200.000 · 635 = 350.000 · 711 = 120.000. */
const MONG_TAB: Record<number, Record<string, number>> = {
    1: { ct01: 10_000_000, ct02: 7_000_000, ct03: 0, ct04: 3_000_000, ct05: 0, ct06: 3_000_000, ct07: 600_000, taxRate: 20 },
    2: { ct01: 2_000_000, ct02: 4_500_000, ct03: 0, ct04: -2_500_000, ct05: 0, ct06: 0, ct07: 0, taxRate: 20 },
    3: { ct01: 1_000_000, ct02: 600_001, ct03: 0, ct04: 399_999, ct05: 0, ct06: 399_999, ct07: 80_000, taxRate: 20 },
    4: { ct01: 17_600_000, ct02: 14_330_000, ct03: -30_000, ct04: 3_240_000, ct05: 0, ct06: 3_240_000, ct07: 648_000, taxRate: 20 },
}
const MONG_TRANG: Record<number, Record<string, number>> = {
    1: { revenue: 10_000_000, deductibleExpenses: 7_000_000, taxableIncome: 3_000_000, citPayable: 600_000 },
    2: { revenue: 2_000_000, deductibleExpenses: 4_500_000, taxableIncome: -2_500_000, citPayable: 0 },
    3: { revenue: 1_000_000, deductibleExpenses: 600_001, taxableIncome: 399_999, citPayable: 80_000 },
    4: { revenue: 17_920_000, deductibleExpenses: 14_680_000, taxableIncome: 3_240_000, citPayable: 648_000 },
}
const CA_NAM = { revenue: 30_920_000, deductibleExpenses: 26_780_001, taxableIncome: 4_139_999, citPayable: 828_000 }
const LO_NAM_TRUOC = -300_000
/** Quản Lý Thuế (/summary): 635 + 641 + 642 + 811 = 350.000 + 4.000.000 + 2.800.000 + 130.000; thu nhập khác = 515 + 711. */
const MONG_TONG_HOP = {
    nguon: 'so', totalRevenue: 30_600_000, totalDiscount: 1_900_000, totalCOGS: 19_500_001, grossProfit: 11_099_999,
    totalExpenses: 7_280_000, otherIncome: 320_000, profitBeforeTax: 4_139_999, citExpense: 900_000, netProfit: 3_239_999,
}
/** Bảng Expense KHÔNG phải nguồn của lãi: trả nợ nhà cung cấp, phiếu KiotViet chờ duyệt, phiếu đã huỷ. Trừ vào là lỗ oan. */
const PHIEU_CHI = [
    { date: new Date(`${NAM}-03-10T03:00:00Z`), amount: 900_000_000, status: 'active', category: 'supplier_payment', description: 'Trả nợ nhà cung cấp' },
    { date: new Date(`${NAM}-07-10T03:00:00Z`), amount: 700_000_000, status: 'pending', category: 'other', description: 'Sổ quỹ KiotViet' },
    { date: new Date(`${NAM}-11-10T03:00:00Z`), amount: 80_000_000, status: 'cancelled', category: 'rent', description: 'Phiếu đã huỷ' },
]

// ─── CSDL giả (theo select / where) ──────────────────────────────────────────────────────────────────────
type Dong = Record<string, any>
function khopDieuKien(v: any, dk: any): boolean {
    if (dk === null || typeof dk !== 'object' || dk instanceof Date) return (v ?? null) === dk
    if ('in' in dk) return dk.in.includes(v)
    if ('contains' in dk) return String(v ?? '').includes(String(dk.contains))
    if ('startsWith' in dk) return String(v ?? '').startsWith(String(dk.startsWith))
    if ('not' in dk) return (v ?? null) !== dk.not
    return (dk.gte === undefined || v >= dk.gte) && (dk.gt === undefined || v > dk.gt)
        && (dk.lte === undefined || v <= dk.lte) && (dk.lt === undefined || v < dk.lt)
}
const khop = (r: Dong, where: any): boolean => Object.entries(where || {}).every(([k, dk]) =>
    k === 'OR' ? (dk as any[]).some(w => khop(r, w))
        : k === 'AND' ? (Array.isArray(dk) ? dk : [dk]).every((w: any) => khop(r, w))
            : k === 'NOT' ? !khop(r, dk)
                : khopDieuKien(r[k], dk))
const chon = (r: Dong, select?: any) => select ? Object.fromEntries(Object.keys(select).filter(k => select[k]).map(k => [k, r[k]])) : { ...r }

let soThuTu = 0
function bang(ten: string, rows: Dong[] = []) {
    const tim = (where: any) => rows.filter(r => khop(r, where))
    const them = (data: any) => { const r = { id: `${ten}-${++soThuTu}`, createdAt: new Date(), updatedAt: new Date(), ...data }; rows.push(r); return r }
    return {
        rows,
        findMany: async (a: any = {}) => tim(a.where).slice(0, a.take || Infinity).map(r => chon(r, a.select)),
        findFirst: async (a: any = {}) => { const r = tim(a.where)[0]; return r ? chon(r, a.select) : null },
        findUnique: async (a: any = {}) => { const r = tim(a.where)[0]; return r ? chon(r, a.select) : null },
        create: async (a: any) => chon(them(a.data), a.select),
        createMany: async (a: any) => { a.data.forEach(them); return { count: a.data.length } },
        upsert: async (a: any) => { // where là một cột ({ id }) hoặc khoá ghép ({ taxType_period: {…} })
            const [w] = Object.values(a.where), r = tim(w && typeof w === 'object' ? w : a.where)[0]
            return r ? Object.assign(r, a.update) : them(a.create)
        },
        updateMany: async (a: any = {}) => { const ds = tim(a.where); ds.forEach(r => Object.assign(r, a.data)); return { count: ds.length } },
        deleteMany: async (a: any = {}) => { const bo = new Set(tim(a.where)); const giu = rows.filter(r => !bo.has(r)); rows.splice(0, rows.length, ...giu); return { count: bo.size } },
        count: async (a: any = {}) => tim(a.where).length,
        aggregate: async (a: any = {}) => ({ _sum: Object.fromEntries(Object.keys(a._sum || {}).map(f => [f, tim(a.where).reduce((s, r) => s + (Number(r[f]) || 0), 0)])), _count: { _all: tim(a.where).length }, _min: {}, _max: {}, _avg: {} }),
        update: async (a: any) => { const r = tim(a.where)[0]; if (!r) throw new Error('Record to update not found'); return Object.assign(r, a.data) },
        delete: async (a: any) => { const r = tim(a.where)[0]; if (!r) throw new Error('Record to delete does not exist'); return rows.splice(rows.indexOf(r), 1)[0] },
        groupBy: async (a: any) => {
            const gom = new Map<string, Dong[]>()
            for (const r of tim(a.where)) { const k = JSON.stringify(a.by.map((f: string) => r[f])); gom.set(k, [...(gom.get(k) || []), r]) }
            return [...gom.values()].map(ds => ({
                ...chon(ds[0]!, Object.fromEntries(a.by.map((f: string) => [f, true]))), _count: { _all: ds.length },
                _sum: Object.fromEntries(Object.keys(a._sum || {}).map(f => [f, ds.reduce((s, r) => s + (Number(r[f]) || 0), 0)])),
                _max: Object.fromEntries(Object.keys(a._max || {}).map(f => [f, ds.map(r => r[f]).filter(v => v != null).sort().at(-1) ?? null])),
            }))
        },
    }
}

const LOI_KET_NOI = "Can't reach database server"
function taoPrisma(so: BT[], docSoHong = false) {
    const cacBang: Record<string, any> = {
        journalEntry: bang('bt', so.map((b, i) => ({ id: `goc-${i}`, debitAccountName: null, creditAccountName: null, ...b }))),
        storeSettings: bang('cauhinh', [{ businessType: 'company', name: 'Công ty Thử Nghiệm', taxCode: '0000000000' }]),
    }
    if (docSoHong) cacBang.journalEntry.findMany = cacBang.journalEntry.groupBy = async () => { throw new Error(LOI_KET_NOI) }
    const goc: any = {
        $executeRawUnsafe: async () => 0,
        $executeRaw: async () => 0,
        $queryRaw: async () => [],
        /* Mô phỏng đúng bốn câu: gom sổ theo (năm | tháng, TK Nợ, TK Có), phiếu bán từng tháng kèm phần chưa vào sổ, phiếu huỷ còn
         * trên sổ. Câu khác ⇒ rỗng (bộ soát thuế chạy kèm ở quyết toán có hàng chục câu, không thuộc phần đang kiểm). */
        $queryRawUnsafe: async (sql: string, ...thamSo: any[]) => {
            if (docSoHong && sql.includes('"JournalEntry"')) throw new Error(LOI_KET_NOI)
            if (sql.includes(`to_regclass('"EInvoice"')`)) return [{ co: !!cacBang.eInvoice }]
            const so: Dong[] = cacBang.journalEntry.rows, phieu: Dong[] = cacBang.transaction?.rows || []
            const coBut = (ref: string) => so.find(e => e.reference === ref)
            const gop = (gom: Map<string, Dong>, khoa: string, moi: Dong) => { if (!gom.has(khoa)) gom.set(khoa, moi); return gom.get(khoa)! }

            if (sql.includes('AS so_thieu')) {
                const gom = new Map<string, Dong>()
                const coPhieuTra = (t: Dong) => sql.includes(`t.status = 'returned' AND EXISTS`) && (cacBang.returnOrder?.rows || []).some((r: Dong) =>
                    (r.transactionId === t.id || r.originalInvoice === t.receiptNumber) && !['rejected', 'cancelled'].includes(r.status))
                for (const t of phieu) {
                    const ngay: Date = t.transactionDate ?? t.createdAt
                    if (!(['completed', 'partial'].includes(t.status) || (t.status === 'returned' && coPhieuTra(t))) || ngay < thamSo[0] || ngay > thamSo[1]) continue
                    const thang = new Date(ngay.getTime() + 7 * 3600_000).toISOString().slice(0, 7), tien = t.total - (t.tax || 0)
                    const r = gop(gom, thang, { thang, so: 0, tien: 0, thue: 0, so_thieu: 0, tien_thieu: 0 })
                    r.so++; r.tien += tien; r.thue += t.tax || 0
                    if (coBut(`SALE-${t.receiptNumber}`) || !(t.total > 0)) continue
                    const a = sql.includes("'ADJ-SALE-' || t") ? coBut(`ADJ-SALE-${t.receiptNumber}`) : undefined
                    r.so_thieu++; r.tien_thieu += tien - (a ? (a.creditAccount.startsWith('511') ? a.amount : -a.amount) : 0)
                }
                return [...gom.values()]
            }
            if (sql.includes("t.status = 'voided'")) {
                const gom = new Map<string, Dong>()
                for (const t of phieu.filter(x => x.status === 'voided')) {
                    const j = coBut(`SALE-${t.receiptNumber}`)
                    if (!j || j.date < thamSo[0] || j.date > thamSo[1] || ['VOID-SALE-', 'REV-SALE-'].some(d => sql.includes(`'${d}' ||`) && coBut(d + t.receiptNumber))) continue
                    const r = gop(gom, j.date.slice(0, 7), { thang: j.date.slice(0, 7), so: 0, tien: 0 })
                    r.so++; r.tien += j.amount
                }
                return [...gom.values()]
            }
            if (!sql.includes('SUM(amount)') || !sql.includes('"debitAccount", "creditAccount"') || !sql.includes('GROUP BY 1, 2, 3')) return []
            const ky = /date >= '([\d-]{10})' AND date <= '([\d-]{10})'/.exec(sql)
            const tu = ky ? ky[1]! : thamSo[0], den = ky ? ky[2]! : thamSo[1]
            const cot = sql.includes('LEFT(date, 7)') ? 'thang' : 'nam'
            const gom = new Map<string, Dong>()
            for (const e of so) {
                if (e.date < tu || e.date > den) continue
                const moc = e.date.slice(0, cot === 'thang' ? 7 : 4)
                const r = gop(gom, [moc, e.debitAccount, e.creditAccount].join('|'), { [cot]: moc, debitAccount: e.debitAccount, creditAccount: e.creditAccount, amount: 0, so: 0 })
                r.amount += e.amount; r.so++
            }
            return [...gom.values()]
        },
        $transaction: async (fn: any) => {
            if (typeof fn !== 'function') return Promise.all(fn)
            const truoc = [...cacBang.journalEntry.rows]
            try { return await fn(prisma) } catch (e) { cacBang.journalEntry.rows.splice(0, Infinity, ...truoc); throw e } // quay lui như CSDL thật
        },
    }
    const prisma: any = new Proxy(goc, {
        get(t, k) {
            if (k in t) return t[k]
            if (typeof k !== 'string' || k === 'then' || k.startsWith('$') || k.startsWith('_')) return undefined
            return (cacBang[k] ||= bang(k))
        },
    })
    return { prisma, cacBang }
}

// ─── Máy chủ thử ─────────────────────────────────────────────────────────────────────────────────────────
let hienTai: any
let nguoi: Dong = {} // đổi vai người gọi khi cần
const authGia = (req: any, _res: any, next: any) => {
    req.user = { userId: 'chu', role: 'admin', storeSchema: 'store_thu_lai_tndn', isMainBranch: true, ...nguoi }
    req.storePrisma = hienTai
    next()
}
let goc = ''
async function goi(url: string, body?: any, method = body === undefined ? 'GET' : 'POST') {
    const r = await fetch(goc + url, body === undefined ? { method } : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const j: any = await r.json().catch(() => ({}))
    return { status: r.status, data: j.data, error: j.error }
}

/** Chụp mọi con số lãi / thuế TNDN mà web và trợ lý AI lấy ra từ một cuốn sổ. */
async function chupSo(prisma: any) {
    hienTai = prisma
    const anh: Record<string, any> = {}
    for (const q of [1, 2, 3, 4]) {
        anh[`tab Q${q}`] = (await goi(`/api/tax/cit-declaration/calculate?year=${NAM}&quarter=${q}`)).data
        anh[`trang Q${q}`] = (await goi(`/api/tax/cit-return?year=${NAM}&quarter=${q}`)).data
        anh[`phụ lục chi phí Q${q}`] = (await goi(`/api/tax/cit-declaration/appendix/pl01-2?year=${NAM}&quarter=${q}`)).data?.rows
    }
    anh['trang cả năm'] = (await goi(`/api/tax/cit-return?year=${NAM}`)).data
    anh['bảng bốn quý'] = (await goi(`/api/tax/cit-quarterly?year=${NAM}`)).data?.quarters
    anh['lưu chuyển tiền'] = (await goi(`/api/tax/cash-flow-statement?year=${NAM}`)).data?.current
    const th = (await goi(`/api/tax/summary?year=${NAM}`)).data || {}
    anh['Quản Lý Thuế'] = Object.fromEntries(Object.keys(MONG_TONG_HOP).map(k => [k, th[k]]))
    const pt = (await goi(`/api/tax/revenue-analysis?year=${NAM}`)).data || {}
    anh['Phân Tích DT'] = { nguon: pt.nguon, kpis: pt.kpis, monthly: pt.monthly }
    anh['tờ khai GTGT'] = []
    for (const q of [1, 2, 3, 4]) {
        const g = (await goi(`/api/tax/vat-return?year=${NAM}&quarter=${q}`)).data || {}
        anh['tờ khai GTGT'].push([g.outputVat, g.inputVat, g.vatPayable, g.vatCarryForward])
    }
    anh['tổng hợp năm'] = (await goi(`/api/tax/reports/summary?year=${NAM}`)).data?.incomeStatement
    const kq = (await goi(`/api/tax/income-statement?year=${NAM}`)).data || {}
    anh['KQKD'] = Object.fromEntries(['netRevenue', 'discount', 'cogs', 'profitBeforeTax', 'netIncome', 'grossMargin', 'netMargin', 'rawExpenses', 'expenseBreakdown'].map(k => [k, kq[k]]))
    const moc: any[] = (await goi(`/api/tax/deadlines?year=${NAM}`)).data || []
    anh['tạm nộp quý'] = [1, 2, 3, 4].map(q => moc.find(m => m.taxType === 'TNDN_TAM_NOP' && m.period === `TN-Q${q}/${NAM}`)?.estimatedAmount)
    const qt = (await goi(`/api/tax/cit-adjustment?year=${NAM}`)).data || {}
    anh['quyết toán'] = { loiNhuanKeToan: qt.loiNhuanKeToan, laiLoCacNam: qt.laiLoCacNam }
    const ai: any = await FINANCE_TOOLS.find(t => t.name === 'tax_cit_settlement')!.run({ year: NAM }, { prisma } as any)
    anh['trợ lý AI'] = { loiNhuanKeToan: ai.loiNhuanKeToan }
    const xml: string = (await goi('/api/tax/export-xml', { type: 'cit', year: NAM, quarter: 4 })).data?.xml || ''
    anh['XML Q4'] = Object.fromEntries(['ctA1', 'ctB1', 'ctC1', 'ctC7', 'ctD1'].map(t => [t, new RegExp(`<${t}>(.*?)</${t}>`).exec(xml)?.[1]]))
    return anh
}

async function main() {
    let soThay = 0
    for (const r of [taxDeclRouter, taxAuditRouter, taxRouter, accountingRouter] as any[]) {
        for (const l of r.stack) for (const s of l.route?.stack || []) if (s.handle === authMiddleware) { s.handle = authGia; soThay++ }
    }
    const app = express()
    app.use(express.json())
    app.use('/api/tax', taxDeclRouter)
    app.use('/api/tax', taxAuditRouter)
    app.use('/api/tax', taxRouter)
    app.use('/api/accounting', accountingRouter)
    const sv = app.listen(0, '127.0.0.1')
    await new Promise(ok => sv.once('listening', ok))
    goc = `http://127.0.0.1:${(sv.address() as AddressInfo).port}`
    dung('thay được lớp đăng nhập của các route', soThay > 150, soThay)

    const { prisma, cacBang } = taoPrisma(taoSo())
    cacBang.expense = bang('chi', PHIEU_CHI)
    const truoc = await chupSo(prisma)

    nhom('A. Tab «03/TNDN» và trang «Thuế TNDN»')
    for (const q of [1, 2, 3, 4]) {
        const tab = truoc[`tab Q${q}`], trang = truoc[`trang Q${q}`]
        khopSo(`tab 03/TNDN quý ${q} đúng số tính tay`, tab, MONG_TAB[q]!)
        khopSo(`trang Thuế TNDN quý ${q} đúng số tính tay`, trang, { ...MONG_TRANG[q]!, quarter: q, period: `Q${q}/${NAM}`, taxRate: 20 })
        dung(`quý ${q}: hai trang cùng lãi, cùng thuế`, tab?.ct04 === trang?.taxableIncome && tab?.ct07 === trang?.citPayable, [tab?.ct04, trang?.taxableIncome, tab?.ct07, trang?.citPayable])
        dung(`quý ${q}: [04] = 01 − 02 + 03 khớp từng đồng`, tab?.ct01 - tab?.ct02 + tab?.ct03 === tab?.ct04)
        khopSo(`bảng «Chi tiết theo quý», dòng quý ${q}`, truoc['bảng bốn quý']?.[q - 1], { quarter: q, ...MONG_TRANG[q]! })
    }
    khopSo('trang Thuế TNDN cả năm', truoc['trang cả năm'], { ...CA_NAM, quarter: null, period: `${NAM}` })
    khopSo('chi tiết doanh thu quý 4 tách riêng giảm trừ 521', truoc['tab Q4']?.revenue, { tk511: 19_500_000, tk521: 1_900_000, tk515: 200_000, tk711: 120_000, total: 17_920_000 })
    khopSo('chi tiết chi phí quý 4', truoc['tab Q4']?.expenses, { tk632: 11_400_000, tk635: 350_000, tk641: 1_000_000, tk642: 1_800_000, tk811: 130_000, total: 14_680_000 })
    dung('lineItems mang đúng bảy chỉ tiêu như ct01…ct07', [1, 2, 3, 4, 5, 6, 7].every(i => {
        const tab = truoc['tab Q4'], ma = `ct0${i}`
        return tab?.lineItems?.find((l: any) => l.code === ma)?.value === tab?.[ma]
    }), truoc['tab Q4']?.lineItems)

    nhom('B. Nơi khác lấy lãi từ sổ')
    khopSo('lưu chuyển tiền kinh doanh: từng dòng đúng số tính tay, phiếu đã đảo không để lại gì', truoc['lưu chuyển tiền']?.operating, {
        ct01_receiptsFromCustomers: 0, ct02_paidToSuppliers: -2_200_000, ct03_paidToEmployees: -4_000_000, ct04_interestPaid: -350_000,
        ct05_citPaid: -1_000_000, ct06_otherReceipts: 120_000, ct07_otherPayments: -80_000, ct20_netCashOperating: -7_510_000,
    })
    khopSo('lưu chuyển tiền: lãi tiền gửi ở [27], lợi nhuận đã chia ở [36]', { ...truoc['lưu chuyển tiền']?.investing, ...truoc['lưu chuyển tiền']?.financing }, {
        ct27_interestDividendsReceived: 200_000, ct30_netCashInvesting: 200_000, ct36_dividendsPaid: -2_000_000, ct40_netCashFinancing: -2_000_000,
    })
    khopSo('lưu chuyển tiền: [50], [60], [70]', truoc['lưu chuyển tiền'], { ct50_netCashChange: -9_310_000, ct60_openingCash: 0, ct70_closingCash: -9_310_000 })
    khopSo('Quản Lý Thuế: lãi đúng số của sổ, không trừ phiếu trả nhà cung cấp / chờ duyệt / đã huỷ', truoc['Quản Lý Thuế'], MONG_TONG_HOP)
    khopSo('Phân Tích DT: cùng lãi với Quản Lý Thuế; EBITDA = lãi trước thuế + lãi vay + khấu hao', truoc['Phân Tích DT']?.kpis, {
        netRevenue: 30_600_000, cogs: 19_500_001, grossProfit: 11_099_999, totalExpenses: 7_280_000, netProfit: 3_239_999, ebitda: 4_139_999 + 350_000 + 600_000,
    })
    {
        const thang: any[] = truoc['Phân Tích DT']?.monthly || []
        dung('Phân Tích DT: đủ 12 tháng T1…T12, cộng lại đúng cả năm', thang.length === 12 && thang[0].month === 'T1' && thang[11].month === 'T12'
            && thang.reduce((s, t) => s + t.revenue, 0) === 30_600_000 && thang.reduce((s, t) => s + t.netProfit, 0) === 3_239_999, thang)
        // Tháng 11: 511 = −500.000 (điều chỉnh giảm) + 700.000 − 700.000 + 8.000.000 (đơn sàn, tháng 12 mới đảo) · 521 = 1.500.000 · 632 = 5.000.000 + 300.000 − 900.000
        khopSo('Phân Tích DT: tháng 11 đúng số tính tay', thang[10], { revenue: 6_000_000, cogs: 4_400_000, grossProfit: 1_600_000, sellingExp: 1_000_000, adminExp: 1_800_000, netProfit: -1_350_000 })
    }
    dung('tờ khai GTGT từng quý', JSON.stringify(truoc['tờ khai GTGT']) === JSON.stringify([[800_000, 0, 800_000, 0], [0, 0, 0, 0], [0, 0, 0, 0], [1_600_000, 500_000, 1_100_000, 0]]), truoc['tờ khai GTGT'])
    khopSo('tổng hợp năm: lãi trước thuế và sau thuế', truoc['tổng hợp năm'], {
        revenue: { sales: 30_600_000, financial: 200_000, other: 120_000, total: CA_NAM.revenue },
        cogs: 19_500_001, operatingExpenses: 6_800_000, profitBeforeTax: CA_NAM.taxableIncome, cit: 900_000, netProfit: CA_NAM.taxableIncome - 900_000,
    })
    khopSo('KQKD (B02)', truoc['KQKD'], { netRevenue: 30_600_000, discount: 1_900_000, cogs: 19_500_001, profitBeforeTax: CA_NAM.taxableIncome, netIncome: CA_NAM.taxableIncome - 900_000 })
    khopSo('KQKD: biên lãi chia cho doanh thu trên sổ, bằng trang Phân Tích DT', truoc['KQKD'], { grossMargin: truoc['Phân Tích DT']?.kpis?.grossMargin, netMargin: truoc['Phân Tích DT']?.kpis?.netMargin })
    khopSo('KQKD: bảng chi phí theo tài khoản của sổ, không có phiếu trả nhà cung cấp / chờ duyệt / đã huỷ', truoc['KQKD'], {
        rawExpenses: MONG_TONG_HOP.totalExpenses,
        expenseBreakdown: [['TK 6411', 4_000_000], ['TK 6421', 2_200_000], ['TK 6424', 600_000], ['TK 635', 350_000], ['TK 811', 130_000]].map(([category, amount]) => ({ category, amount })),
    })
    dung('Nghĩa Vụ Thuế: tạm nộp TNDN từng quý = thuế của quý đó', JSON.stringify(truoc['tạm nộp quý']) === JSON.stringify([600_000, 0, 80_000, 648_000]), truoc['tạm nộp quý'])
    khopSo('quyết toán có điều chỉnh: lãi kế toán + lỗ năm trước đã trừ 521', truoc['quyết toán'], {
        loiNhuanKeToan: CA_NAM.taxableIncome, laiLoCacNam: [{ nam: NAM - 1, laiLo: LO_NAM_TRUOC }, { nam: NAM, laiLo: CA_NAM.taxableIncome }],
    })
    khopSo('trợ lý AI (tax_cit_settlement) nói đúng số đó', truoc['trợ lý AI'], { loiNhuanKeToan: CA_NAM.taxableIncome })
    khopSo('XML tờ khai quý 4', truoc['XML Q4'], { ctA1: '17920000', ctB1: '14680000', ctC1: '3240000', ctC7: '20', ctD1: '648000' })
    const phuLuc: any[] = truoc['phụ lục chi phí Q4'] || []
    dung('phụ lục chi phí quý 4: từng tài khoản là số thuần', JSON.stringify(phuLuc.map(r => [r.accountCode, r.amount])) === JSON.stringify([['632', 11_400_000], ['635', 350_000], ['641', 1_000_000], ['642', 1_800_000], ['811', 130_000]]), phuLuc.map(r => [r.accountCode, r.amount]))
    dung('phụ lục chi phí: tiểu khoản 642 trừ phiếu chi đã huỷ', JSON.stringify(phuLuc.find(r => r.accountCode === '642')?.breakdown?.map((b: any) => [b.code, b.amount])) === JSON.stringify([['6421', 1_200_000], ['6424', 600_000]]), phuLuc.find(r => r.accountCode === '642')?.breakdown)
    for (const q of [1, 2, 3, 4]) {
        const tongPl = (truoc[`phụ lục chi phí Q${q}`] || []).reduce((s: number, r: any) => s + r.amount, 0)
        dung(`phụ lục chi phí quý ${q}: tổng = chi phí được trừ trên tờ khai`, tongPl === MONG_TRANG[q]!.deductibleExpenses, tongPl)
    }

    nhom('C. Kết chuyển 911 không làm đổi số nào')
    const soSanh = (ten: string, sau: Record<string, any>) => {
        const khac = Object.keys(truoc).filter(k => JSON.stringify(truoc[k]) !== JSON.stringify(sau[k]))
        dung(ten, khac.length === 0, khac.map(k => ({ [k]: sau[k] })).slice(0, 3))
    }
    {   // Kế Toán › khoá sổ từng quý: có cả bước Nợ 511 / Có 521 và bù trừ VAT
        const kc = taoPrisma(taoSo())
        hienTai = kc.prisma
        const ma: number[] = []
        for (const q of [1, 2, 3, 4]) ma.push((await goi(`/api/accounting/close-period?year=${NAM}&quarter=${q}`, {})).status)
        const daGhi = kc.cacBang.journalEntry.rows.filter((e: any) => e.referenceType === 'closing')
        dung('kết chuyển bốn quý ở trang Kế Toán ghi được, có cặp Nợ 511 / Có 521', ma.every(m => m === 201) && daGhi.some((e: any) => e.debitAccount === '511' && e.creditAccount === '521'), { ma, soBut: daGhi.length })
        soSanh('…mọi báo cáo giữ nguyên số', await chupSo(kc.prisma))
    }
    {   // Thuế › kết chuyển cuối kỳ: một lượt cả năm, ghi ngày 31/12 ⇒ dồn hết vào quý 4 nếu không được bỏ ra
        const kc = taoPrisma(taoSo())
        hienTai = kc.prisma
        const r = await goi(`/api/tax/closing-entries?year=${NAM}`, {})
        dung('kết chuyển cả năm ở trang Thuế ghi được', r.status === 201 && r.data?.totalCreated >= 9, r)
        soSanh('…mọi báo cáo giữ nguyên số', await chupSo(kc.prisma))
    }
    {   // Kế toán tự gõ bút kết chuyển ở Sổ Nhật Ký: không mang nhãn 'closing', dùng tài khoản chi tiết
        const kc = taoPrisma([...taoSo(),
            bt('12-31', '5111', '9111', 19_500_000, 'KC-TAY-1', 'manual'),
            bt('12-31', '9111', '632', 11_400_000, 'KC-TAY-2', 'manual'),
            bt('12-31', '5111', '5212', 1_900_000, 'KC-TAY-3', 'manual'),
        ])
        soSanh('bút kết chuyển gõ tay cũng không làm đổi báo cáo nào', await chupSo(kc.prisma))
    }
    {   // Bảng cân đối thì ngược lại, PHẢI thấy bút kết chuyển: chúng đưa lãi sang 421. Bỏ hai bút lẻ đồng cho số tròn
        const kc = taoPrisma(taoSo().filter(b => !b.reference.endsWith('-F1')))
        hienTai = kc.prisma
        const laiSauThue = CA_NAM.taxableIncome - MONG_TRANG[3]!.taxableIncome! - 900_000
        const so421 = (b: Awaited<ReturnType<typeof tinhB01>>) => b.vonChuSoHuu.find(r => r.ma === '421')?.kyNay ?? 0
        const b1 = await tinhB01(kc.prisma, { ngay: `${NAM}-12-31` })
        for (const q of [1, 2, 4]) await goi(`/api/accounting/close-period?year=${NAM}&quarter=${q}`, {})
        const b2 = await tinhB01(kc.prisma, { ngay: `${NAM}-12-31` })
        dung('bảng cân đối vẫn thấy bút kết chuyển: lãi năm nay rời phần «chưa kết chuyển» sang TK 421',
            b1.loiNhuanChuaKetChuyen === LO_NAM_TRUOC + laiSauThue && b2.loiNhuanChuaKetChuyen === LO_NAM_TRUOC && so421(b2) - so421(b1) === laiSauThue && b2.canDoi,
            { chuaKetChuyen: [b1.loiNhuanChuaKetChuyen, b2.loiNhuanChuaKetChuyen], tk421: [so421(b1), so421(b2)], canDoi: b2.canDoi })
    }

    nhom('D. Lưu tờ khai')
    {
        const luu = taoPrisma(taoSo())
        hienTai = luu.prisma
        // Web gửi kèm ct01…ct07 đang hiện trên màn hình; máy chủ tự tính lại từ sổ, không tin số gửi lên
        const tuWeb = { year: NAM, quarter: 4, ct01: 1, ct02: 2, ct03: 3, ct04: 4, ct05: 5, ct06: 6, ct07: 7, taxRate: 20, companyName: 'Công ty Thử Nghiệm', notes: 'ghi chú' }
        const r = await goi('/api/tax/cit-declaration', tuWeb)
        dung('lưu được', r.status === 201, r)
        khopSo('trả về đúng số của sổ', r.data, MONG_TAB[4]!)
        const ds = await goi(`/api/tax/cit-declaration?year=${NAM}`)
        khopSo('danh sách «Tờ khai đã lưu» có đủ ct01…ct07', ds.data?.[0], { ...MONG_TAB[4]!, quarter: 4, year: NAM, status: 'draft' })
        dung('lưu lần hai cùng quý ⇒ 409', (await goi('/api/tax/cit-declaration', tuWeb)).status === 409)
        luu.cacBang.taxDeclaration.rows[0].notes = 'không phải JSON'
        const hong = await goi(`/api/tax/cit-declaration?year=${NAM}`)
        dung('ghi chú cũ không đọc được thì danh sách vẫn hiện, không bịa số', hong.status === 200 && hong.data?.[0]?.ct07 === undefined && hong.data?.[0]?.lineItems?.length === 0, hong.data?.[0])
    }

    nhom('E. Lưu chuyển tiền khớp biến động tiền thật')
    {
        // Đủ loại chứng từ của một cửa hàng bán lẻ, gồm thuế GTGT, lương, tạm ứng, thu hộ / chi hộ ⇒ [50] phải đúng bằng biến động 111 + 112
        const huy = [bt('05-02', '111', '511', 9_000_000, 'SALE-T3'), bt('05-02', '632', '156', 7_000_000, 'COGS-T3'), bt('05-02', '521', '111', 500_000, 'DISC-T3')]
        const nham = [
            bt('05-06', '6421', '111', 1_000_000, 'EXP-T6X', 'expense'), bt('05-07', '6424', '214', 70_000, 'DEP-T7X', 'depreciation'),
            bt('05-08', '635', '112', 30_000, 'LV-T8X', 'manual'), bt('05-09', '3334', '112', 200_000, 'NT-T9X', 'manual'), bt('05-10', '421', '112', 150_000, 'CT-T10X', 'manual'),
        ]
        const so: BT[] = [
            { ...bt('01-01', '111', '411', 1_000_000, 'VON-T0', 'manual'), date: `${NAM - 1}-01-01` },
            bt('05-01', '131', '511', 5_000_000, 'SALE-T1'), bt('05-01', '632', '156', 3_000_000, 'COGS-T1'), bt('05-01', '521', '131', 100_000, 'DISC-T1'),
            bt('05-01', '111', '511', 2_000_000, 'SALE-T2'), bt('05-01', '632', '156', 1_200_000, 'COGS-T2'),
            ...huy, ...huy.map(b => dao(b, '05-03')),
            bt('05-04', '5212', '111', 300_000, 'RET-T4', 'return'), bt('05-04', '156', '632', 180_000, 'RETCOGS-T4', 'return'),
            bt('05-05', '156', '331', 6_000_000, 'IMP-T5', 'import'), bt('05-05', '331', '112', 2_500_000, 'IMPPAY-T5', 'import'),
            bt('05-06', '6421', '111', 400_000, 'EXP-T6', 'expense'), bt('05-07', '6424', '214', 250_000, 'DEP-T7', 'depreciation'),
            bt('05-08', '635', '112', 60_000, 'LV-T8', 'manual'), bt('05-09', '3334', '112', 500_000, 'NT-T9', 'manual'), bt('05-10', '421', '112', 800_000, 'CT-T10', 'manual'),
            ...nham, ...nham.map(b => dao(b, '05-11', 'REV-')),
            bt('05-12', '112', '341', 10_000_000, 'VAY-T12', 'manual'), bt('05-13', '341', '112', 1_000_000, 'TRAVAY-T13', 'manual'),
            bt('05-14', '211', '112', 4_000_000, 'TS-T14', 'manual'), bt('05-15', '112', '131', 3_000_000, 'COLLECT-T15'),
            bt('05-01', '131', '3331', 400_000, 'VAT-T1'), bt('05-01', '111', '3331', 160_000, 'VAT-T2'), bt('05-05', '133', '331', 480_000, 'VATIN-T5', 'import'),
            bt('05-16', '3331', '112', 100_000, 'NOPVAT-T16', 'manual'), bt('05-17', '6421', '334', 700_000, 'LUONG-T17', 'manual'), bt('05-18', '334', '112', 500_000, 'TRALUONG-T18', 'manual'),
            bt('05-19', '138', '112', 350_000, 'CHIHO-T19', 'manual'), bt('05-20', '111', '338', 900_000, 'THUHO-T20', 'manual'), bt('05-21', '141', '111', 60_000, 'TAMUNG-T21', 'manual'),
            bt('05-31', '821', '3334', 300_000, 'CIT-T22', 'manual'), // thuế TNDN tính trên lãi: không phải tiền, không nằm trong lãi trước thuế
        ]
        hienTai = taoPrisma(so).prisma
        const f = (await goi(`/api/tax/cash-flow-statement?year=${NAM}`)).data?.current
        khopSo('[50] biến động và [70] tiền cuối kỳ đúng bằng sổ quỹ + ngân hàng', f, { ct50_netCashChange: 5_490_000, ct60_openingCash: 1_000_000, ct70_closingCash: 6_490_000 })
        khopSo('[01]…[20] dòng tiền kinh doanh đúng số tính tay', f?.operating, {
            ct01_receiptsFromCustomers: 4_860_000, ct02_paidToSuppliers: -2_900_000, ct03_paidToEmployees: -500_000, ct04_interestPaid: -60_000,
            ct05_citPaid: -500_000, ct06_otherReceipts: 900_000, ct07_otherPayments: -510_000, ct20_netCashOperating: 1_290_000,
        })
        khopSo('[21]…[40] đầu tư và tài chính đúng số tính tay', { ...f?.investing, ...f?.financing }, {
            ct21_acquireFixedAssets: -4_000_000, ct30_netCashInvesting: -4_000_000,
            ct33_borrowingsReceived: 10_000_000, ct34_borrowingsRepaid: -1_000_000, ct36_dividendsPaid: -800_000, ct40_netCashFinancing: 8_200_000,
        })
        const quy = so.reduce((t, b) => t + (/^11[12]/.test(b.debitAccount) ? b.amount : 0) - (/^11[12]/.test(b.creditAccount) ? b.amount : 0), 0)
        dung('số tính tay ở trên đúng là số dư 111 + 112 của sổ', quy === 6_490_000, quy)
    }
    {   // Các cặp còn lại của B03: chuyển quỹ, tiền đang chuyển, góp vốn, cho vay, thanh lý, hoàn VAT cho khách, chênh lệch tỷ giá
        hienTai = taoPrisma([
            bt('06-01', '112', '411', 5_000_000, 'GOPVON-1', 'manual'), bt('06-02', '111', '112', 1_500_000, 'RUT-1', 'manual'),   // rút quỹ: không phải dòng tiền
            bt('06-03', '113', '131', 700_000, 'COLLECT-P1'), bt('06-04', '112', '113', 700_000, 'TIENVE-1', 'manual'),               // thẻ / ví: tiền đang chuyển rồi mới về ngân hàng
            bt('06-05', '128', '112', 2_000_000, 'GUI-1', 'manual'), bt('06-06', '112', '128', 500_000, 'RUTGUI-1', 'manual'),
            bt('06-07', '112', '711', 300_000, 'TLY-1', 'manual'), bt('06-08', '112', '211', 400_000, 'BANTS-1', 'manual'),
            bt('06-09', '5212', '111', 200_000, 'RET-P2', 'return'), bt('06-09', '3331', '111', 20_000, 'RETVAT-P2', 'return'),
            bt('06-10', '3331', '112', 60_000, 'NOPVAT-1', 'manual'), bt('06-11', '3335', '112', 40_000, 'NOPTNCN-1', 'manual'),
            bt('06-12', '112', '413', 10_000, 'TYGIA-1', 'manual'), bt('06-13', '411', '112', 1_000_000, 'RUTVON-1', 'manual'),
        ]).prisma
        const f = (await goi(`/api/tax/cash-flow-statement?year=${NAM}&month=6`)).data?.current
        khopSo('chuyển quỹ không tính, hoàn VAT cho khách trừ ở [01], nộp GTGT + TNCN ở [07]', f?.operating, {
            ct01_receiptsFromCustomers: 480_000, ct06_otherReceipts: 300_000, ct07_otherPayments: -100_000, ct20_netCashOperating: 680_000,
        })
        khopSo('gửi / rút tiền gửi, thanh lý tài sản, góp / rút vốn đúng dòng', { ...f?.investing, ...f?.financing, tyGia: f?.ct61_fxEffect }, {
            ct22_disposeFixedAssets: 400_000, ct23_loansGranted: -2_000_000, ct24_loansCollected: 500_000, ct30_netCashInvesting: -1_100_000,
            ct31_capitalReceived: 5_000_000, ct32_capitalReturned: -1_000_000, ct40_netCashFinancing: 4_000_000, tyGia: 10_000,
        })
        khopSo('[70] = [50] + [60] + [61]', f, { ct50_netCashChange: 3_580_000, ct60_openingCash: 0, ct70_closingCash: 3_590_000 })
    }

    nhom('F. Đọc sổ hỏng, tham số sai')
    {
        hienTai = taoPrisma(taoSo(), true).prisma
        const inLoi = console.error
        console.error = () => { } // route in vết lỗi thật; ở đây lỗi là cố ý
        for (const [ten, url, body] of [
            ['tab 03/TNDN', `/api/tax/cit-declaration/calculate?year=${NAM}&quarter=4`],
            ['trang Thuế TNDN', `/api/tax/cit-return?year=${NAM}`],
            ['bảng bốn quý', `/api/tax/cit-quarterly?year=${NAM}`],
            ['phụ lục chi phí', `/api/tax/cit-declaration/appendix/pl01-2?year=${NAM}&quarter=4`],
            ['lưu chuyển tiền', `/api/tax/cash-flow-statement?year=${NAM}`],
            ['lưu chuyển tiền tóm tắt', `/api/tax/cash-flow?year=${NAM}`],
            ['bảng cân đối kế toán', `/api/tax/balance-sheet?year=${NAM}`],
            ['KQKD', `/api/tax/income-statement?year=${NAM}`],
            ['tổng hợp năm', `/api/tax/reports/summary?year=${NAM}`],
            ['quyết toán có điều chỉnh', `/api/tax/cit-adjustment?year=${NAM}`],
            ['Quản Lý Thuế', `/api/tax/summary?year=${NAM}`],
            ['Phân Tích DT', `/api/tax/revenue-analysis?year=${NAM}`],
            ['độ phủ sổ', `/api/tax/ledger-coverage?year=${NAM}`],
            ['tờ khai GTGT', `/api/tax/vat-return?year=${NAM}&quarter=4`],
            ['xem trước kết chuyển (Thuế)', `/api/tax/closing-entries/preview?year=${NAM}`],
            ['xem trước kết chuyển (Kế Toán)', `/api/accounting/close-period/preview?year=${NAM}`],
            ['xuất XML TNDN', '/api/tax/export-xml', { type: 'cit', year: NAM, quarter: 4 }],
            ['xuất XML GTGT', '/api/tax/export-xml', { type: 'vat', year: NAM, quarter: 4 }],
            ['xuất XML TNCN', '/api/tax/export-xml', { type: 'pit', year: NAM, quarter: 4 }],
            ['lưu tờ khai', '/api/tax/cit-declaration', { year: NAM, quarter: 4 }],
        ] as Array<[string, string, any?]>) {
            const r = await goi(url, body)
            dung(`${ten}: mất kết nối ⇒ 500, không hiện 0đ`, r.status === 500 && r.data === undefined, { status: r.status, data: r.data })
        }
        {   // Chỉ lượt đọc sổ hỏng, lượt đọc phiếu bán ngay sau đó vẫn được: không được ra «lãi 0đ» bên cạnh doanh thu có thật
            const chapChon = taoPrisma(taoSo())
            chapChon.cacBang.journalEntry.findMany = async () => { throw new Error(LOI_KET_NOI) }
            hienTai = chapChon.prisma
            dung('KQKD: chỉ lượt đọc sổ hỏng cũng ⇒ 500', (await goi(`/api/tax/income-statement?year=${NAM}`)).status === 500)
            hienTai = taoPrisma(taoSo(), true).prisma
        }
        const ai = await Promise.resolve(FINANCE_TOOLS.find(t => t.name === 'tax_cit_settlement')!.run({ year: NAM }, { prisma: hienTai } as any)).then(() => 'trả số', (e: any) => e.message)
        console.error = inLoi
        dung('trợ lý AI: mất kết nối ⇒ báo lỗi, không nói «lãi 0đ»', ai === LOI_KET_NOI, ai)

        // Gọi thẳng: ở hai chỗ trên còn truy vấn khác cùng hỏng, hàm này có nuốt lỗi cũng không lộ ra
        const laiTungNam = (loiDoc: string) => layLaiLoTheoNam({ $queryRawUnsafe: async () => { throw new Error(loiDoc) } }, NAM).then(m => `${m.size} năm`, (e: any) => e.message)
        dung('lãi từng năm: mất kết nối ⇒ ném lỗi', await laiTungNam(LOI_KET_NOI) === LOI_KET_NOI)
        dung('lãi từng năm: cửa hàng chưa có bảng sổ ⇒ chưa có năm nào, không báo lỗi', await laiTungNam('relation "JournalEntry" does not exist') === '0 năm')

        hienTai = prisma
        for (const q of ['0', '5', 'abc']) {
            const a = await goi(`/api/tax/cit-return?year=${NAM}&quarter=${q}`), b = await goi(`/api/tax/cit-quarterly?year=${NAM}&quarter=${q}`)
            dung(`quarter=${q} ⇒ 400, không lặng lẽ trả số cả năm`, a.status === 400 && b.status === 400, [a.status, b.status])
        }
    }

    nhom('G. Nhận diện bút kết chuyển')
    for (const [no, co, mong, vi] of [
        ['511', '911', true, 'doanh thu sang 911'], ['911', '632', true, 'chi phí sang 911'], ['911', '421', true, 'lãi sang 421'], ['421', '9111', true, 'lỗ, tài khoản chi tiết'],
        ['511', '521', true, 'giảm trừ về 511'], ['5212', '511', true, 'giảm trừ âm về 511'], ['5111', '5212', true, 'giảm trừ về 511, tài khoản chi tiết'],
        ['521', '131', false, 'chiết khấu'], ['131', '521', false, 'đảo chiết khấu (VOID-DISC)'], ['5212', '111', false, 'trả hàng hoàn tiền mặt'],
        ['511', '131', false, 'đảo doanh thu (VOID-SALE)'], ['156', '632', false, 'đảo giá vốn (VOID-COGS)'], ['3331', '133', false, 'bù trừ VAT: không đụng lãi lỗ'],
        [null, '511', false, 'bút thiếu tài khoản'],
    ] as Array<[string | null, string, boolean, string]>) {
        dung(`Nợ ${no} / Có ${co} — ${vi} ⇒ ${mong ? 'bỏ ra' : 'giữ lại'}`, laKetChuyen({ debitAccount: no, creditAccount: co }) === mong)
    }

    nhom('H. Kết chuyển cuối kỳ: hai trang một cách lập bút')
    const soDu = (rows: Dong[], tk: string) => rows.reduce((s, e) => s + (String(e.debitAccount).startsWith(tk) ? e.amount : 0) - (String(e.creditAccount).startsWith(tk) ? e.amount : 0), 0)
    const LAI_LO = ['5', '6', '7', '8', '9']
    const conDu = (rows: Dong[]) => LAI_LO.filter(tk => Math.abs(soDu(rows, tk)) > 0.01)
    for (const [ten, xem, ghi, buVat] of [
        ['trang Thuế', '/api/tax/closing-entries/preview', '/api/tax/closing-entries', false],
        ['trang Kế Toán', '/api/accounting/close-period/preview', '/api/accounting/close-period', true],
    ] as Array<[string, string, string, boolean]>) {
        const kc = taoPrisma(taoSo().filter(b => b.date.startsWith(`${NAM}`)))
        hienTai = kc.prisma
        const rows: Dong[] = kc.cacBang.journalEntry.rows
        const soButTruoc = rows.length, du = (await goi(`${xem}?year=${NAM}`)).data
        dung(`${ten}: xem trước không ghi gì`, rows.length === soButTruoc && du?.chan === null && du?.plan?.length >= 9, du)
        const r = await goi(`${ghi}?year=${NAM}`, {})
        const daGhi = rows.filter(e => e.referenceType === 'closing')
        dung(`${ten}: ghi ra đúng các bút đã xem`, JSON.stringify(du?.plan?.map((b: any) => [b.debitAccount, b.creditAccount, b.amount])) === JSON.stringify(daGhi.map(b => [b.debitAccount, b.creditAccount, b.amount])), daGhi.length)
        dung(`${ten}: mọi TK 5–9 về 0, TK 421 nhận đúng lãi sau thuế`, conDu(rows).length === 0 && Math.round(-soDu(daGhi, '421')) === 3_240_000, { con: conDu(rows), tk421: soDu(daGhi, '421') })
        dung(`${ten}: ${buVat ? 'có' : 'không có'} bút khấu trừ thuế GTGT`, daGhi.some(e => e.debitAccount === '3331' && e.creditAccount === '133' && e.amount === 500_000) === buVat)
        dung(`${ten}: ngày ghi là ngày cuối kỳ, ghi lại người bấm`, daGhi.every(e => e.date === `${NAM}-12-31` && e.createdBy === 'chu'), daGhi[0])
        khopSo(`${ten}: trả đúng khuôn cho web`, r.data, { periodLabel: `năm ${NAM}`, totalCreated: daGhi.length })
        const lai = await goi(`${ghi}?year=${NAM}`, {}), xemLai = (await goi(`${xem}?year=${NAM}`)).data
        dung(`${ten}: kết chuyển lần hai ⇒ 409, xem trước nói lý do`, lai.status === 409 && /Đã có \d+ bút toán kết chuyển/.test(lai.error) && xemLai?.plan?.length === 0 && xemLai?.chan === lai.error, { lai, xemLai })
        const trong = await goi(`${ghi}?year=${NAM}&month=5`, {})
        dung(`${ten}: tháng nằm trong năm đã kết chuyển ⇒ 409`, trong.status === 409 && trong.error.includes(`năm ${NAM}`), trong)
    }
    {   // Khoá từng tháng rồi khoá cả quý: lượt sau chỉ còn phần chưa chuyển
        const kc = taoPrisma(taoSo().filter(b => b.date.startsWith(`${NAM}`)))
        hienTai = kc.prisma
        const rows: Dong[] = kc.cacBang.journalEntry.rows
        const ma: number[] = []
        for (const thang of [10, 11, 12]) ma.push((await goi(`/api/accounting/close-period?year=${NAM}&month=${thang}`, {})).status)
        const quy = await goi(`/api/accounting/close-period?year=${NAM}&quarter=4`, {})
        dung('khoá đủ ba tháng thì khoá cả quý không còn gì để chuyển', ma.join() === '201,201,201' && quy.status === 400, { ma, quy })
        rows.push({ id: 'tre', ...bt('11-20', '131', '511', 250_000, 'SALE-TRE') })
        const bu = await goi(`/api/accounting/close-period?year=${NAM}&quarter=4`, {})
        dung('phiếu ghi trễ vào tháng đã khoá: khoá quý chuyển đúng phần còn lại', bu.status === 201 && bu.data?.totalCreated === 2 && bu.data?.totalAmount === 500_000, bu)
        const quy4 = rows.filter(e => e.date >= `${NAM}-10-01`)
        dung('cả quý 4: TK 5–9 về 0', conDu(quy4).length === 0, conDu(quy4))
    }
    {   // Tháng trả hàng nhiều hơn bán: 632 dư CÓ, 521 dư CÓ (đảo chiết khấu của tháng trước)
        const kc = taoPrisma([
            bt('05-02', '131', '511', 1_000_000, 'SALE-N1'), bt('05-02', '632', '156', 600_000, 'COGS-N1'),
            bt('05-03', '156', '632', 900_000, 'RETCOGS-N0', 'return'), bt('05-03', '131', '521', 50_000, 'VOID-DISC-N0'),
        ])
        hienTai = kc.prisma
        const rows: Dong[] = kc.cacBang.journalEntry.rows
        const r = await goi(`/api/tax/closing-entries?year=${NAM}&month=5`, {})
        dung('số dư ngược chiều cũng về 0, lãi sang 421 = 1.050.000 + 300.000', r.status === 201 && conDu(rows).length === 0 && -soDu(rows, '421') === 1_350_000, { r, con: conDu(rows), tk421: soDu(rows, '421') })
    }
    {   // Hỏng giữa chừng: không để lại bút nào, bấm lại chạy được
        const kc = taoPrisma(taoSo())
        hienTai = kc.prisma
        const bangSo = kc.cacBang.journalEntry, taoThat = bangSo.create
        let lan = 0
        bangSo.create = async (a: any) => { if (++lan === 3) throw new Error(LOI_KET_NOI); return taoThat(a) }
        const inLoi = console.error
        console.error = () => { }
        const r = await goi(`/api/accounting/close-period?year=${NAM}&quarter=4`, {})
        console.error = inLoi
        const sot = bangSo.rows.filter((e: any) => e.referenceType === 'closing').length
        bangSo.create = taoThat
        dung('hỏng ở bút thứ ba ⇒ 500 và không bút nào nằm lại', r.status === 500 && sot === 0, { status: r.status, sot })
        dung('bấm lại chạy được, không kẹt 409', (await goi(`/api/accounting/close-period?year=${NAM}&quarter=4`, {})).status === 201)
    }
    {   // Kế toán đã gõ tay bút kết chuyển CẢ NĂM vào tháng 12: chốt riêng tháng 12 là mở lại các tháng trước
        hienTai = taoPrisma([...taoSo(), bt('12-31', '511', '911', 32_500_000.4, 'KC-TAY-N', 'manual')]).prisma
        const r = await goi(`/api/tax/closing-entries?year=${NAM}&month=12`, {})
        dung('bút kết chuyển gõ tay của kỳ khác ⇒ 409, không đụng sổ', r.status === 409 && /TK 511/.test(r.error), r)
    }

    nhom('I. Phiếu bán so với sổ')
    {
        const phieu = (receiptNumber: string, ngay: string, total: number, tax = 0, status = 'completed', them: Dong = {}) =>
            ({ receiptNumber, transactionDate: new Date(`${ngay}T03:00:00Z`), createdAt: new Date(`${NAM}-12-30T03:00:00Z`), total, tax, status, items: [], ...them })
        const hang = (quantity: number, unitPrice: number, discount: number, nhomHang?: string) =>
            ({ quantity, unitPrice, discount, lineTotal: quantity * unitPrice - discount, product: nhomHang ? { category: { id: `n-${nhomHang}`, name: nhomHang } } : null })
        const ban = taoPrisma([...taoSo(), bt('10-08', '131', '511', 3_000_000, 'SALE-H1'), bt('08-20', '131', '511', 700_000, 'ADJ-SALE-B4')])
        ban.cacBang.expense = bang('chi', PHIEU_CHI)
        ban.cacBang.transaction = bang('phieu', [
            phieu('A1', `${NAM}-01-15`, 10_800_000, 800_000),
            phieu('A3', `${NAM}-04-01`, 2_000_000),
            phieu('T1', `${NAM}-05-05`, 5_400_000, 400_000),          // chưa vào sổ
            phieu('T2', `${NAM}-05-06`, 0),                           // phiếu 0đ: không cần bút, không tính là thiếu
            phieu('B4', `${NAM}-08-20`, 1_700_000, 0, 'partial'),     // chỉ có bút điều chỉnh ADJ-SALE- 700.000, thiếu 1.000.000
            phieu('B1', `${NAM}-10-05`, 21_200_000, 1_600_000, 'completed', { items: [hang(2, 6_000_000, 500_000, 'Nồi'), hang(1, 8_400_000, 0, 'Chảo'), hang(1, 200_000, 0)] }), // Σ dòng 20.100.000, giảm cả phiếu 500.000
            phieu('B2', `${NAM}-10-12`, 52_000_000, 4_000_000, 'voided'),   // huỷ, đã có VOID-SALE-
            phieu('ONLINE-C1', `${NAM}-11-02`, 8_000_000, 0, 'voided'),     // huỷ, đã có REV-SALE-
            phieu('H1', `${NAM}-10-08`, 3_000_000, 0, 'voided'),            // huỷ mà bút doanh thu còn nguyên
            // 00:30 ngày 01/01 năm sau giờ VN = 17:30 UTC ngày 31/12: thuộc năm sau
            phieu('Y0', `${NAM}-12-31`, 9_000_000, 0, 'completed', { transactionDate: new Date(`${NAM}-12-31T17:30:00Z`) }),
            phieu('Y9', `${NAM + 5}-02-03`, 4_400_000, 400_000),
        ])
        hienTai = ban.prisma
        const p = (await goi(`/api/tax/ledger-coverage?year=${NAM}`)).data
        khopSo('độ phủ cả năm: 2 phiếu thiếu 6.000.000đ, 1 phiếu huỷ còn trên sổ', p, {
            soPhieu: 6, doanhThuPhieu: 10_000_000 + 2_000_000 + 5_000_000 + 1_700_000 + 19_600_000,
            thieu: { soPhieu: 2, tien: 6_000_000 }, huyConTrenSo: { soPhieu: 1, tien: 3_000_000 },
        })
        dung('độ phủ từng quý', JSON.stringify(p?.quarters?.map((q: any) => [q.quarter, q.soPhieu, q.thieu.tien, q.huyConTrenSo.tien])) === JSON.stringify([[1, 1, 0, 0], [2, 3, 5_000_000, 0], [3, 1, 1_000_000, 0], [4, 1, 0, 3_000_000]]), p?.quarters)

        const t = (await goi(`/api/tax/summary?year=${NAM}`)).data
        khopSo('Quản Lý Thuế: lãi theo sổ, kèm doanh thu và thuế theo phiếu bán', t, { nguon: 'so', totalRevenue: 34_300_000, profitBeforeTax: 7_839_999, doanhThuPhieu: 38_300_000, totalTax: 2_800_000, txCount: 6 })
        dung('so với năm trước: cả hai năm có doanh thu trên sổ thì ra %', t?.revenueTrend === 4187.5, t?.revenueTrend)
        dung('…sổ năm trước chưa có doanh thu thì không so', (await goi(`/api/tax/summary?year=${NAM - 1}`)).data?.revenueTrend === null)
        khopSo('năm chưa ghi sổ: doanh thu theo phiếu, lãi để trống chứ không ra 0đ', (await goi(`/api/tax/summary?year=${NAM + 5}`)).data, {
            nguon: 'chung-tu', totalRevenue: 4_000_000, totalCOGS: null, grossProfit: null, totalExpenses: null, profitBeforeTax: null, netProfit: null, revenueTrend: null, txCount: 1,
        })
        const chua = (await goi(`/api/tax/revenue-analysis?year=${NAM + 5}`)).data
        dung('Phân Tích DT năm chưa ghi sổ: có doanh thu tháng 2, không có lãi', chua?.nguon === 'chung-tu' && chua.kpis.netRevenue === 4_000_000 && chua.kpis.netProfit === null && chua.monthly[1].revenue === 4_000_000 && chua.monthly[1].netProfit === null, chua)
        dung('Phân Tích DT: cột doanh thu theo phiếu bán của tháng 10', (await goi(`/api/tax/revenue-analysis?year=${NAM}`)).data?.monthly?.[9]?.doanhThuPhieu === 19_600_000)

        khopSo('KQKD cả năm: số phiếu và doanh thu theo phiếu bán để đối chiếu', (await goi(`/api/tax/income-statement?year=${NAM}`)).data, { txCount: 6, rawRevenue: 38_300_000, netRevenue: 34_300_000 })
        khopSo('KQKD tháng 10: theo ngày trên phiếu, không theo ngày nhập máy', (await goi(`/api/tax/income-statement?year=${NAM}&month=10`)).data, { txCount: 1, rawRevenue: 19_600_000 })

        const nhomHang = (await goi(`/api/tax/cit-declaration/appendix/pl01-1?year=${NAM}&quarter=4`)).data
        dung('phụ lục doanh thu: từng nhóm hàng, giảm giá cả phiếu một dòng riêng, cộng đúng tổng', JSON.stringify(nhomHang?.lines?.map((l: any) => [l.label, l.amount])) === JSON.stringify([['Nồi', 11_500_000], ['Chảo', 8_400_000], ['Khác', 200_000], ['Giảm giá, phụ thu tính trên cả phiếu', -500_000]])
            && nhomHang.total === 19_600_000, nhomHang)
        khopSo('phụ lục doanh thu: kèm doanh thu trên sổ và phần chênh', nhomHang, { ledgerRevenue: 20_600_000, difference: -1_000_000 })
        nguoi = { isMainBranch: false, branchId: 'cn-2' }
        khopSo('người của chi nhánh phụ: không so với sổ cả công ty', (await goi(`/api/tax/cit-declaration/appendix/pl01-1?year=${NAM}&quarter=4`)).data, { total: 0, ledgerRevenue: null, difference: null })
        nguoi = {}
        const chiPhi = (await goi(`/api/tax/cit-declaration/appendix/pl01-2?year=${NAM}&quarter=4`)).data
        dung('phụ lục chi phí: dòng nào cũng có mã + tên, cộng đúng tổng', chiPhi?.total === 14_680_000 && chiPhi.lines.reduce((s: number, l: any) => s + l.amount, 0) === 14_680_000 && chiPhi.lines.every((l: any) => l.code && l.label), chiPhi?.lines)

        for (const [type, ma, mong] of [
            ['vat', '01-GTGT', { ct35: '1600000', ct25: '500000', ct36: '1100000', ct40: '1100000', ct43: '0' }],
            ['cit', '03-TNDN', { ctC1: '6240000', ctD1: '1248000' }],
        ] as Array<[string, string, Record<string, string>]>) {
            const r = await fetch(`${goc}/api/tax/export-xml`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type, year: NAM, quarter: 4, download: true }) })
            const xml = await r.text()
            dung(`XML ${type}: tải về thành tệp, đúng số của trang tờ khai`, r.status === 200 && /application\/xml/.test(r.headers.get('content-type') || '') && (r.headers.get('content-disposition') || '').includes(`ToKhai_${ma}_Q4-${NAM}.xml`)
                && Object.entries(mong).every(([k, v]) => xml.includes(`<${k}>${v}</${k}>`)), xml.slice(-700))
        }
    }

    const im = async <T>(viec: () => Promise<T>) => { const giu = console.error; console.error = () => { }; try { return await viec() } finally { console.error = giu } }
    const luc = (iso: string) => new Date(`${NAM}-${iso}`)

    {   // Khách trả hàng (31/12/2026): doanh thu theo phiếu giữ nguyên ở tháng bán, trừ ở tháng khách trả — đúng như bút RET- trên sổ
        const phieu = (id: string, ngay: string, total: number, tax: number, status = 'completed') => ({ id, receiptNumber: id, transactionDate: luc(`${ngay}T03:00:00Z`), createdAt: luc('12-30T03:00:00Z'),
            total, tax, subtotal: total - tax, discount: 0, discountType: 'fixed', status, returnedAt: null, customerName: null, items: [] })
        const phieuBan = [phieu('R1', '03-10', 11_000_000, 1_000_000, 'returned'), phieu('R2', '04-12', 5_500_000, 500_000), phieu('R3', '05-02', 7_000_000, 0, 'returned'), phieu('R4', '05-03', 2_200_000, 200_000)]
        const phieuTra = [
            phieuTraGia('RT-1', phieuBan[0], luc('08-20T03:00:00Z'), 11_000_000),                          // trả hết, tháng 8
            phieuTraGia('RT-2', phieuBan[1], luc('10-31T18:00:00Z'), 1_100_000),                           // trả một phần, 01:00 ngày 01/11 giờ VN
            phieuTraGia('RT-4', phieuBan[3], luc('09-01T03:00:00Z'), 2_200_000, { status: 'cancelled' }),  // đã huỷ
        ]   // R3: trả hết đời cũ, không có phiếu trả nào ⇒ sổ cũng không ghi gì
        const tra = taoPrisma([...taoSo(), bt('03-10', '131', '511', 10_000_000, 'SALE-R1'), bt('05-03', '131', '511', 2_000_000, 'SALE-R4')])
        tra.cacBang.transaction = bang('phieu', phieuBan)
        tra.cacBang.returnOrder = bang('tra', phieuTra)
        hienTai = tra.prisma
        const p = (await goi(`/api/tax/ledger-coverage?year=${NAM}`)).data
        khopSo('hàng khách trả: doanh thu theo phiếu 17.000.000 bán − 11.000.000 trả, chỉ phiếu R2 thiếu bút toán', p, { soPhieu: 3, doanhThuPhieu: 6_000_000, thieu: { soPhieu: 1, tien: 5_000_000 } })
        dung('…trừ ở quý khách trả (quý 3 âm), quý đã bán giữ nguyên số', JSON.stringify(p?.quarters?.map((q: any) => q.doanhThuPhieu)) === JSON.stringify([10_000_000, 7_000_000, -10_000_000, -1_000_000]), p?.quarters)
        const thang = (await goi(`/api/tax/revenue-analysis?year=${NAM}`)).data
        dung('…Phân Tích DT: tháng 11 trừ 1.000.000 (01:00 ngày 01/11 giờ VN), tháng 10 không', thang?.monthly?.[10]?.doanhThuPhieu === -1_000_000 && thang.monthly[9].doanhThuPhieu === 0 && thang.kpis.taxDue === 600_000, thang?.monthly?.map((m: any) => m.doanhThuPhieu))
        tra.cacBang.returnOrder.findMany = async () => { throw new Error(LOI_KET_NOI) }
        const hong = await im(() => goi(`/api/tax/ledger-coverage?year=${NAM}`))
        dung('…không đọc được phiếu trả ⇒ 500, không ra số chưa trừ', hong.status === 500 && hong.data === undefined, hong)
    }

    nhom('J. Bảng kê mua vào, bán ra')
    {
        const nhap = (code: string, ngay: string, totalCost: number, them: Dong = {}) =>
            ({ code, status: 'completed', supplierId: null, supplierName: null, totalCost, totalDiscount: 0, vatAmount: 0, hasVatInvoice: false, vatInvoiceNo: null, transactionDate: luc(ngay), createdAt: luc('12-30T03:00:00Z'), ...them })
        const chi = (description: string, amount: number, them: Dong = {}) =>
            ({ description, amount, vatAmount: null, invoiceNo: null, invoiceSymbol: null, invoiceDate: null, supplierName: null, supplierTaxCode: null, status: 'active', category: 'rent', date: luc('10-10T03:00:00Z'), ...them })
        const ban = (receiptNumber: string, total: number, tax: number, them: Dong = {}) =>
            ({ id: `gd-${receiptNumber}`, receiptNumber, total, tax, status: 'completed', vatStatus: 'none', vatInvoiceNumber: null, customerName: null, transactionDate: luc('10-05T03:00:00Z'), createdAt: luc('12-30T03:00:00Z'), ...them })
        const hoaDon = (phieu: string, them: Dong) => ({ transactionId: `gd-${phieu}`, status: 'SENT', invoiceType: 'SALE', invoiceSymbol: 'C31TMI', buyerName: null, buyerTaxCode: null, ...them })
        const traThue = bt('10-21', '3331', '131', 40_000, 'RETVAT-TH2', 'return')
        const kho = taoPrisma([
            bt('10-03', '1331', '331', 760_000, 'IMPVAT-PN1', 'import'), bt('10-15', '1331', '331', 75_000, 'IMPVAT-PN6', 'import'),
            bt('10-10', '1331', '111', 500_000, 'EXPVAT-E1', 'expense'),
            { ...bt('10-31', '641', '131-SHOPEE', 2_000_000, `PFEEINV-SHOPEE-${NAM}-10`, 'platform-fee-invoice'), description: `Phí sàn Shopee kỳ ${NAM}-10 - HĐ 555` } as BT,
            { ...bt('10-31', '133', '131-SHOPEE', 200_000, `PFEEINV-VAT-SHOPEE-${NAM}-10`, 'platform-fee-invoice'), description: `VAT phí sàn Shopee kỳ ${NAM}-10 - HĐ 555` } as BT,
            bt('10-05', '131', '3331', 1_600_000, 'VAT-B1'), bt('10-05', '131', '3331', 72_000, 'VAT-B3'), bt('10-05', '131', '3331', 100_000, 'VAT-B6'),
            bt('10-20', '5212', '131', 2_000_000, 'RET-TH1', 'return'), bt('10-20', '3331', '131', 160_000, 'RETVAT-TH1', 'return'),
            bt('10-21', '5212', '131', 500_000, 'RET-TH2', 'return'), traThue, dao(traThue, '10-22'),
            bt('10-25', '131', '3331', 100_000, 'HDDC-DC1-VAT', 'adjustment-invoice'), bt('10-31', '3331', '131', 24_000, 'HDDC-DC4-VAT', 'adjustment-invoice'),
        ])
        kho.cacBang.supplier = bang('ncc', [{ id: 'ncc1', name: 'NCC Một', taxCode: '0100000001' }])
        kho.cacBang.importReceipt = bang('pn', [
            nhap('PN1', '10-03T03:00:00Z', 10_000_000, { totalDiscount: 500_000, vatAmount: 760_000, hasVatInvoice: true, vatInvoiceNo: '123', supplierId: 'ncc1', supplierName: 'NCC Một' }),
            nhap('PN2', '10-04T03:00:00Z', 3_000_000),                                                  // không hoá đơn: không được bịa tiền thuế
            nhap('PN3', '10-05T03:00:00Z', 2_000_000, { hasVatInvoice: true, vatInvoiceNo: '124' }),     // có hoá đơn, chưa ghi tiền thuế
            nhap('PN4', '09-30T18:00:00Z', 1_000_000),                                                  // 01:00 ngày 01/10 giờ VN
            nhap('PN5', '10-31T17:30:00Z', 99_000_000, { hasVatInvoice: true, vatInvoiceNo: '125' }),    // 00:30 ngày 01/11 giờ VN: tháng sau
            nhap('PN6', '', 1_500_000, { transactionDate: null, createdAt: luc('10-15T03:00:00Z'), vatAmount: 75_000 }),
            nhap('PN7', '10-06T03:00:00Z', 88_000_000, { status: 'draft' }),
        ])
        kho.cacBang.expense = bang('chi', [
            chi('Tiền nhà tháng 10', 5_500_000, { vatAmount: 500_000, invoiceNo: 'HD-9', invoiceSymbol: '1C31TAA', supplierName: 'Chủ nhà' }),
            chi('Trả tiền hàng', 70_000_000, { category: 'supplier_payment', vatAmount: 7_000_000, invoiceNo: 'HD-8' }),
            chi('Chờ duyệt', 60_000_000, { status: 'pending', vatAmount: 6_000_000, invoiceNo: 'HD-7' }),
            chi('Quảng cáo', 1_000_000, { invoiceNo: 'HD-10' }),
            chi('Không hoá đơn', 4_000_000), chi('Số hoá đơn để trống', 4_000_000, { invoiceNo: '' }),
        ])
        kho.cacBang.transaction = bang('gd', [
            ban('B1', 21_600_000, 1_600_000, { customerName: 'Khách Một' }),
            ban('ONLINE-MII-S1', 200_000, 0, { vatStatus: 'issued', vatInvoiceNumber: '7' }),            // sàn mua 200.000, khách trả 240.000
            ban('B3', 972_000, 72_000, { vatStatus: 'issued' }),
            ban('B4', 5_000_000, 0), ban('B5', 10_800_000, 800_000, { status: 'voided' }),
            ban('B6', 1_100_000, 100_000, { status: 'partial' }),
            ban('B7', 33_000_000, 3_000_000, { transactionDate: luc('10-31T18:00:00Z'), createdAt: luc('10-31T03:00:00Z') }), // 01:00 ngày 01/11 giờ VN
        ])
        kho.cacBang.returnOrder = bang('th', [{ code: 'TH1', customerName: 'Khách Trả' }, { code: 'TH2', customerName: 'Khách Trả' }])
        const dieuChinh = (code: string, adjustmentDate: string, type: string, subtotal: number, vatAmount: number, status = 'approved') => ({ code, adjustmentDate: `${NAM}-${adjustmentDate}`, type, subtotal, vatAmount, status, buyerName: 'Khách Một', buyerTaxCode: null })
        kho.cacBang.adjustmentInvoice = bang('dc', [
            dieuChinh('DC1', '10-25', 'increase', 1_000_000, 100_000), dieuChinh('DC2', '10-25', 'increase', 8_000_000, 800_000, 'draft'),
            dieuChinh('DC3', '10-25', 'info_correction', 0, 0), dieuChinh('DC4', '10-31', 'decrease', -300_000, -24_000),
        ])
        hienTai = kho.prisma

        const mua = (await goi(`/api/tax/vat-purchase-list?year=${NAM}&month=10`)).data, dongMua = (ma: string) => mua?.rows?.find((r: any) => r.documentNo === ma)
        dung('mua vào: kỳ cắt theo ngày chứng từ giờ VN, bỏ phiếu nháp, phiếu chờ duyệt, tiền trả nhà cung cấp', JSON.stringify(mua?.rows?.map((r: any) => r.documentNo)) === JSON.stringify(['PN4', 'PN1', 'PN2', 'PN3', 'Tiền nhà tháng 10', 'Quảng cáo', 'PN6', `Phí sàn Shopee kỳ ${NAM}-10 - HĐ 555`]), mua?.rows?.map((r: any) => r.documentNo))
        khopSo('phiếu không có hoá đơn: tiền thuế và số hoá đơn để trống, không tự nhân 10%', dongMua('PN2'), { vatAmount: null, vatRate: null, invoiceNo: null, hasInvoice: false, goodsValue: 3_000_000 })
        khopSo('phiếu có hoá đơn: giá trị trừ chiết khấu, đúng thuế trên chứng từ, có MST nhà cung cấp', dongMua('PN1'), { goodsValue: 9_500_000, vatAmount: 760_000, vatRate: 8, invoiceNo: '123', supplierTaxCode: '0100000001' })
        khopSo('phiếu chi: tách thuế ra khỏi số đã chi', dongMua('Tiền nhà tháng 10'), { goodsValue: 5_000_000, vatAmount: 500_000, vatRate: 10, invoiceNo: 'HD-9', invoiceSymbol: '1C31TAA' })
        khopSo('hoá đơn phí sàn: ghép đúng tiền thuế của chính tờ đó', mua?.rows?.at(-1), { goodsValue: 2_000_000, vatAmount: 200_000, invoiceNo: '555', supplierName: 'Shopee' })
        khopSo('tổng mua vào: tách phần vào tờ khai, phần chưa có hoá đơn, phần chưa ghi thuế', mua?.totals, {
            count: 8, goodsValue: 25_000_000, vatAmount: 1_535_000, invoiced: { count: 6, goodsValue: 21_000_000, vatAmount: 1_535_000 },
            missingInvoice: { count: 2, goodsValue: 4_000_000, vatAmount: 0 }, missingVat: { count: 2, goodsValue: 3_000_000, vatAmount: 0 },
        })

        const ra = (await goi(`/api/tax/vat-sales-list?year=${NAM}&month=10`)).data, dongBan = (ma: string) => ra?.rows?.filter((r: any) => r.documentNo === ma)
        khopSo('bán ra khi chưa có bảng hoá đơn điện tử: lấy số trên phiếu', dongBan('ONLINE-MII-S1')?.[0], { goodsValue: 200_000, vatAmount: 0, invoiceNo: '7' })
        kho.cacBang.eInvoice = bang('hd', [
            hoaDon('ONLINE-MII-S1', { invoiceNumber: '7', buyerName: 'Người Mua', totalBeforeVat: 240_000, vatAmount: 0, totalAmount: 240_000 }),
            hoaDon('B3', { status: 'REPLACED', invoiceNumber: '11', buyerName: 'Ghi Nhầm', totalBeforeVat: 500_000, vatAmount: 40_000, totalAmount: 540_000 }),
            hoaDon('B3', { status: 'SIGNED', invoiceType: 'REPLACEMENT', invoiceNumber: '12', buyerName: 'Công ty Mua', buyerTaxCode: '0200000002', totalBeforeVat: 900_000, vatAmount: 72_000, totalAmount: 972_000 }),
            hoaDon('B3', { invoiceType: 'ADJUSTMENT', invoiceNumber: '13', totalBeforeVat: -1, vatAmount: -1, totalAmount: -2 }),
        ])
        const ban2 = (await goi(`/api/tax/vat-sales-list?year=${NAM}&month=10`)).data, dong2 = (ma: string) => ban2?.rows?.filter((r: any) => r.documentNo === ma)
        khopSo('đơn MII: kê theo giá người mua trả trên hoá đơn', dong2('ONLINE-MII-S1')?.[0], { goodsValue: 240_000, invoiceNo: '7', customerName: 'Người Mua' })
        khopSo('hoá đơn đã thay thế: lấy tờ còn hiệu lực, đủ MST người mua', dong2('B3')?.[0], { goodsValue: 900_000, vatAmount: 72_000, vatRate: 8, invoiceNo: '12', customerName: 'Công ty Mua', customerTaxCode: '0200000002' })
        dung('khách trả hàng ghi âm, phiếu trả đã huỷ thì cộng lại', JSON.stringify([...dong2('TH1'), ...dong2('TH2')].map((r: any) => [r.goodsValue, r.vatAmount, r.customerName])) === JSON.stringify([[-2_000_000, -160_000, 'Khách Trả'], [-500_000, -40_000, 'Khách Trả'], [500_000, 40_000, 'Khách Trả']]), ban2?.rows)
        khopSo('tổng bán ra: phiếu chưa xuất hoá đơn đếm riêng', ban2?.totals, { count: 9, goodsValue: 20_840_000, vatAmount: 1_688_000, missingInvoice: { count: 1, goodsValue: 5_000_000 } })

        const tk = (await goi(`/api/tax/vat-return?year=${NAM}&month=10`)).data
        dung('thuế của hai bảng kê bằng đúng chỉ tiêu [25] và [35] trên tờ khai', tk?.inputVat === mua?.totals.vatAmount && tk?.outputVat === ban2?.totals.vatAmount, { inputVat: tk?.inputVat, outputVat: tk?.outputVat })
        for (const [duong, bangHong] of [['vat-purchase-list', 'importReceipt'], ['vat-purchase-list', 'expense'], ['vat-sales-list', 'transaction'], ['vat-sales-list', 'eInvoice'], ['vat-sales-list', 'journalEntry']] as const) {
            const giu = kho.cacBang[bangHong].findMany
            kho.cacBang[bangHong].findMany = async () => { throw new Error(LOI_KET_NOI) }
            const r = await im(() => goi(`/api/tax/${duong}?year=${NAM}&month=10`))
            kho.cacBang[bangHong].findMany = giu
            dung(`${duong}: không đọc được ${bangHong} ⇒ 500, không trả bảng rỗng`, r.status === 500 && r.data === undefined, r)
        }
    }

    nhom('K. Số dư tài khoản, cân đối phát sinh')
    {
        const so = [...taoSo(), { ...bt('12-20', '111', '131', 5_000_000, 'COC-KH', 'manual'), date: `${NAM - 1}-12-20`, debitAccountName: 'Tiền mặt' } as BT]
        hienTai = taoPrisma(so).prisma
        await hienTai.chartOfAccount.createMany({ data: [{ code: '131', name: 'Phải thu khách (đã đổi tên)', nature: 'Debit', type: 'Asset' }] })
        const ds: any[] = (await goi(`/api/tax/account-balances?year=${NAM}`)).data || [], cua = (ma: string) => ds.find(a => a.code === ma)
        const trong = so.filter(e => e.date <= `${NAM}-12-31`)
        dung('số dư từng tài khoản bằng sổ, không lấy bút của năm sau', ds.length > 15 && ds.every(a => Math.abs(a.balance - trong.reduce((s, e) => s + (e.debitAccount === a.code ? e.amount : 0) - (e.creditAccount === a.code ? e.amount : 0), 0)) < 0.01), ds)
        dung('cộng mọi số dư ra 0', Math.abs(ds.reduce((s, a) => s + a.balance, 0)) < 0.01)
        dung('tên: hệ thống tài khoản, rồi tên trên bút toán, rồi tên mẫu', cua('131')?.name === 'Phải thu khách (đã đổi tên)' && cua('111')?.name === 'Tiền mặt' && /thuế/i.test(cua('3331')?.name || ''), [cua('131'), cua('111'), cua('3331')])

        const lech = []
        for (const ma of ['131', '133', '333', '642', '511', '632']) for (const ky of ['', '&month=11']) {
            const c = (await goi(`/api/tax/ledger?account=${ma}&year=${NAM}${ky}`)).data, den = ky ? `${NAM}-11-31` : `${NAM}-12-31`
            const dung1 = so.filter(e => e.date <= den).reduce((s, e) => s + (e.debitAccount.startsWith(ma) ? e.amount : 0) - (e.creditAccount.startsWith(ma) ? e.amount : 0), 0)
            if (!c || (!ky && !c.entries.length) || Math.abs(c.closingBalance - dung1) > 0.01 || Math.abs(c.openingBalance + c.totalDebit - c.totalCredit - c.closingBalance) > 0.01 || (c.entries.at(-1)?.balance ?? c.openingBalance) !== c.closingBalance) lech.push([ma + ky, c?.closingBalance, dung1])
        }
        const soCai = (await goi(`/api/tax/ledger?account=131&year=${NAM}`)).data
        dung('sổ cái: tài khoản cha gồm cả tài khoản con, số dư cuối bằng sổ', lech.length === 0 && soCai?.entries.some((e: any) => e.account.startsWith('131-')) && soCai.accountName === 'Phải thu khách (đã đổi tên)', { lech, ten: soCai?.accountName })

        const cd = (await goi(`/api/tax/export/trial-balance?year=${NAM}`)).data, t = cd?.totals || {}
        khopSo('đầu kỳ: khách trả trước nằm bên Có của 131, không mất đi', cd?.rows?.find((r: any) => r.accountCode === '131'), { openingDebit: 0, openingCredit: 4_200_000 })
        dung('đầu kỳ, phát sinh, cuối kỳ đều cân hai bên', [['openingDebit', 'openingCredit'], ['periodDebit', 'periodCredit'], ['closingDebit', 'closingCredit']].every(([a, b]) => t[a!] > 0 && Math.abs(t[a!] - t[b!]) < 0.01), t)
        hienTai = taoPrisma(so, true).prisma
        for (const duong of ['account-balances', 'export/trial-balance', 'ledger']) {
            const r = await im(() => goi(`/api/tax/${duong}?year=${NAM}&account=131`))
            dung(`${duong}: đọc sổ hỏng ⇒ 500`, r.status === 500 && r.data === undefined, r)
        }
    }

    nhom('L. Ngân sách')
    {
        const ns = taoPrisma(taoSo())
        hienTai = ns.prisma
        ns.cacBang.user = bang('nd', [{ id: 'chu', name: 'Chủ Cửa Hàng' }])
        const dat = (accountCode: string, amount: unknown, month?: number) => goi('/api/tax/budget', { accountCode, year: NAM, month, amount })
        const lan = [await dat('641', 1), await dat('641', 4_000_000), await dat('6411', 1_000_000), await dat('511', 30_000_000), await dat('641', 500_000, 11)]
        dung('lưu kế hoạch cả năm hai lần: sửa dòng cũ, không hỏng, không đẻ thêm dòng', lan.every(r => r.status === 201) && ns.cacBang.taxBudget.rows.length === 4, { ma: lan.map(r => r.status), rows: ns.cacBang.taxBudget.rows })
        dung('số tiền không hợp lệ ⇒ 400', (await dat('642', 'abc')).status === 400 && (await dat('642', -5)).status === 400)
        khopSo('nhật ký ghi tên người làm, không phải email', ns.cacBang.taxAuditLog.rows[0], { userId: 'chu', userName: 'Chủ Cửa Hàng', action: 'budget.upsert' })
        const boDi = (await dat('642', 9, 3)).data?.id, han = await hienTai.taxDeadline.create({ data: { taxType: 'BCTC', period: `${NAM}`, status: 'pending' } })
        const xong = [await goi(`/api/tax/budget/${boDi}`, { amount: 8 }, 'PUT'), await goi(`/api/tax/budget/${boDi}`, undefined, 'DELETE'), await goi(`/api/tax/deadlines/${han.id}/submit`, {}), await goi(`/api/tax/deadlines/${han.id}`, { status: 'pending' }, 'PUT')]
        const ghi = ns.cacBang.taxAuditLog.rows.slice(-4).map((r: any) => [r.action, JSON.parse(r.changes)]), tk = { accountCode: '642', year: NAM, month: 3 }, ky = { taxType: 'BCTC', period: `${NAM}` }
        dung('sửa / xoá ngân sách, đánh dấu đã nộp, sửa hạn nộp: nhật ký nói rõ tài khoản hoặc loại thuế, kỳ', xong.every(r => r.status === 200) && JSON.stringify(ghi) === JSON.stringify([
            ['budget.update', { ...tk, amount: 8 }], ['budget.delete', { ...tk, amount: 8 }], ['deadline.update', { ...ky, status: 'submitted', filedAt: ghi[2]?.[1]?.filedAt }], ['deadline.update', { ...ky, status: 'pending' }],
        ]) && !!ghi[2]?.[1]?.filedAt, { ma: xong.map(r => r.status), ghi })

        const tron = (o: any): any => typeof o === 'number' ? Math.round(o * 100) / 100 : Array.isArray(o) ? o.map(tron) : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, tron(v)])) : o
        const xem = async (q: string) => tron((await goi(`/api/tax/budget-vs-actual?year=${NAM}${q}`)).data)
        const nam = await xem(''), dong = (d: any, ma: string) => d?.rows?.find((r: any) => r.accountCode === ma)
        khopSo('cả năm: đặt cho 641 thì gồm cả 6411', dong(nam, '641'), { budget: 4_000_000, actual: 4_000_000, status: 'on-target', kind: 'expense' })
        khopSo('doanh thu là phần ròng sau bút đảo và điều chỉnh', dong(nam, '511'), { budget: 30_000_000, actual: 32_500_000.4, status: 'over', kind: 'revenue' })
        khopSo('tổng: doanh thu và chi phí tách riêng, 6411 không cộng lần nữa vào 641', nam?.summary, {
            revenue: { count: 1, budget: 30_000_000, actual: 32_500_000.4, variance: 2_500_000.4 }, expense: { count: 1, budget: 4_000_000, actual: 4_000_000, variance: 0 }, overCount: 2, underCount: 0,
        })
        const t11 = await xem('&month=11')
        dung('xem tháng 11: chỉ kế hoạch của tháng 11', t11?.rows?.length === 1 && t11.rows[0].budget === 500_000 && t11.rows[0].actual === 1_000_000, t11?.rows)
        await hienTai.journalEntry.createMany({ data: [bt('12-31', '511', '911', 32_500_000.4, 'CLOSE-511', 'closing'), bt('12-31', '911', '6411', 4_000_000, 'CLOSE-6411', 'closing')] })
        dung('khoá sổ cuối năm không làm thực tế về 0', JSON.stringify(await xem('')) === JSON.stringify(nam))
        hienTai = taoPrisma(taoSo(), true).prisma
        await hienTai.taxBudget.create({ data: { accountCode: '641', year: NAM, month: null, amount: 1 } })
        const hong = await im(() => goi(`/api/tax/budget-vs-actual?year=${NAM}`))
        dung('đọc sổ hỏng ⇒ 500, không hiện thực tế 0đ', hong.status === 500 && hong.data === undefined, hong)
    }

    nhom('M. Tỷ giá, đánh giá lại ngoại tệ')
    {
        const tg = taoPrisma([])
        hienTai = tg.prisma
        const rows: Dong[] = tg.cacBang.journalEntry.rows
        const luu = (them: Dong) => goi('/api/tax/exchange-rates', { date: `${NAM}-10-31`, fromCurrency: 'USD', rate: 25_000, ...them })
        dung('lưu tỷ giá: mặc định quy ra VND, lưu lại cùng ngày thì sửa dòng cũ', (await luu({})).status === 201 && (await luu({ rate: 25_100 })).status === 201 && tg.cacBang.exchangeRate.rows.length === 1
            && tg.cacBang.exchangeRate.rows[0].toCurrency === 'VND' && tg.cacBang.exchangeRate.rows[0].rate === 25_100, tg.cacBang.exchangeRate?.rows)
        dung('thiếu mã tiền hoặc tỷ giá bằng 0 ⇒ 400', (await luu({ fromCurrency: '' })).status === 400 && (await luu({ rate: 0 })).status === 400)

        const danhGia = (them: Dong = {}) => goi('/api/tax/exchange-rates/revalue', {
            date: `${NAM}-11-30`, fromCurrency: 'usd', newRate: 25_000, balances: [{ account: '1122', foreignAmount: 1000, oldRate: 24_000 }, { account: '331', foreignAmount: 500, oldRate: 24_000 }], ...them,
        })
        const taoThat = tg.cacBang.journalEntry.create
        let lan = 0
        tg.cacBang.journalEntry.create = async (a: any) => { if (++lan === 2) throw new Error(LOI_KET_NOI); return taoThat(a) }
        const giuaChung = await im(() => danhGia())
        tg.cacBang.journalEntry.create = taoThat
        dung('hỏng ở tài khoản thứ hai ⇒ 500 và không bút nào nằm lại', giuaChung.status === 500 && rows.length === 0, { status: giuaChung.status, rows })
        const r = await danhGia()
        khopSo('hai tài khoản cùng ngày: ghi đủ hai bút', r.data, { entriesCreated: 2, totalGain: 1_000_000, totalLoss: 500_000, netImpact: 500_000, fromCurrency: 'USD' })
        dung('tiền gửi tăng giá là lãi (Nợ 1122 / Có 413), nợ phải trả tăng giá là lỗ (Nợ 413 / Có 331)', JSON.stringify(rows.map(e => [e.debitAccount, e.creditAccount, e.amount])) === JSON.stringify([['1122', '413', 1_000_000], ['413', '331', 500_000]]) && new Set(rows.map(e => e.reference)).size === 2, rows)
        const lai = await danhGia()
        dung('bấm lần hai ⇒ 409, không ghi thêm', lai.status === 409 && rows.length === 2, lai)
        const xau: Array<[string, Dong]> = [['ngày sai', { date: '30/11' }], ['VND', { fromCurrency: 'VND' }], ['tỷ giá 0', { newRate: 0 }], ['không có dòng nào', { balances: [] }],
            ['dòng thiếu số dư', { date: `${NAM}-12-31`, balances: [{ account: '1122', foreignAmount: 0, oldRate: 1 }] }], ['tài khoản lạ', { date: `${NAM}-12-31`, balances: [{ account: 'abc', foreignAmount: 1, oldRate: 1 }] }],
            ['một tài khoản hai dòng', { date: `${NAM}-12-31`, balances: [{ account: '1122', foreignAmount: 1, oldRate: 1 }, { account: '1122', foreignAmount: 2, oldRate: 1 }] }]]
        const ma = []
        for (const [, them] of xau) ma.push((await danhGia(them)).status)
        dung('nhập sai ⇒ 400, sổ giữ nguyên', ma.every(m => m === 400) && rows.length === 2, xau.map(([ten], i) => [ten, ma[i]]))
        await hienTai.periodLock.create({ data: { isActive: true, lockDate: `${NAM}-12-31`, periodType: 'year', branchId: null } })
        const khoa = await danhGia({ date: `${NAM}-12-31` })
        dung('kỳ đã khoá ⇒ 423, sổ giữ nguyên', khoa.status === 423 && rows.length === 2, khoa)
    }

    nhom('N. Hoá đơn điều chỉnh')
    {
        const dc = taoPrisma([])
        hienTai = dc.prisma
        const rows: Dong[] = dc.cacBang.journalEntry.rows
        const lap = (type: string) => goi('/api/tax/adjustment-invoices', {
            adjustmentDate: `${NAM}-10-20`, type, originalInvoiceNumber: '00000123', originalInvoiceDate: `${NAM}-10-02`, reason: 'Sai số lượng',
            items: [{ productName: 'Nồi', quantity: 2, unitPrice: 500_000, vatRate: 8 }],
        })
        const giam = await lap('decrease'), nham = await lap('increase')
        khopSo('lập bản giảm: máy chủ tự ghi âm', giam.data, { status: 'draft', subtotal: -1_000_000, vatAmount: -80_000, totalAmount: -1_080_000 })
        const khoa = await hienTai.periodLock.create({ data: { isActive: true, lockDate: `${NAM}-10-31`, periodType: 'month', branchId: null } })
        const chan = await goi(`/api/tax/adjustment-invoices/${giam.data?.id}/approve`, {})
        dung('kỳ đã khoá: duyệt ⇒ 423, vẫn là bản nháp, sổ giữ nguyên', chan.status === 423 && rows.length === 0 && dc.cacBang.adjustmentInvoice.rows[0].status === 'draft', chan)
        await hienTai.periodLock.delete({ where: { id: khoa.id } })
        const duyet = await goi(`/api/tax/adjustment-invoices/${giam.data?.id}/approve`, {})
        dung('duyệt ghi hai bút đảo chiều', duyet.status === 200 && JSON.stringify(rows.map(e => [e.debitAccount, e.creditAccount, e.amount])) === JSON.stringify([['511', '131', 1_000_000], ['3331', '131', 80_000]]), rows)
        const xoaDaDuyet = await goi(`/api/tax/adjustment-invoices/${giam.data?.id}`, undefined, 'DELETE'), xoaNhap = await goi(`/api/tax/adjustment-invoices/${nham.data?.id}`, undefined, 'DELETE')
        dung('xoá được bản nháp, không xoá được bản đã vào sổ', xoaDaDuyet.status === 400 && xoaNhap.status === 200 && dc.cacBang.adjustmentInvoice.rows.map((x: any) => x.id).join() === giam.data?.id, { xoaDaDuyet, xoaNhap })
    }

    nhom('O. Nhật ký kiểm toán')
    {
        const nk = taoPrisma([])
        hienTai = nk.prisma
        nk.cacBang.taxAuditLog = bang('nk', ['10-04T16:30:00Z', '10-04T17:30:00Z', '10-05T16:30:00Z', '10-05T17:30:00Z'].map((t, i) => ({ id: `nk-${i}`, action: 'budget.update', entityType: 'TaxBudget', timestamp: luc(t) })))
        const r: any = await (await fetch(`${goc}/api/tax/audit-log?from=${NAM}-10-05&to=${NAM}-10-05`)).json()
        const ds = Array.isArray(r.data) ? r.data : r.data?.rows || r.data?.items || []
        dung('lọc một ngày: trọn ngày đó theo giờ VN, kể cả buổi tối', ds.map((x: any) => x.id).sort().join() === 'nk-1,nk-2', r)
    }

    nhom('P. Thêm, xoá tài khoản')
    {
        const tk = taoPrisma(taoSo())
        hienTai = tk.prisma
        const them = (code: string, type: string, nature: string, name = 'Tài khoản thử') => goi('/api/tax/chart-of-accounts', { code, name, type, nature })
        dung('loại hoặc tính chất ngoài bộ chuẩn ⇒ 400, không lưu', (await them('1129', 'TS', 'D')).status === 400 && (await them('1129', 'Asset', 'DC')).status === 400 && !(tk.cacBang.chartOfAccount?.rows.length), tk.cacBang.chartOfAccount?.rows)
        dung('đúng bộ chuẩn thì lưu, trùng số hiệu ⇒ 409', (await them('1129', 'Asset', 'Debit')).status === 201 && (await them('1129', 'Asset', 'Debit')).status === 409)
        dung('sửa sang loại lạ ⇒ 400', (await goi('/api/tax/chart-of-accounts/1129', { type: 'TS' }, 'PUT')).status === 400 && (await goi('/api/tax/chart-of-accounts/1129', { name: 'Tên mới' }, 'PUT')).status === 200)
        const xoa = (ma: string) => goi(`/api/tax/chart-of-accounts/${ma}`, undefined, 'DELETE')
        await them('6411', 'Expense', 'Debit')
        dung('tài khoản đã có bút toán: không xoá được', (await xoa('6411')).status === 400 && tk.cacBang.chartOfAccount.rows.find((a: any) => a.code === '6411').isActive === true)
        const da = await xoa('1129'), laiThem = await them('1129', 'Asset', 'Debit', 'Thêm lại')
        dung('xoá rồi thêm lại được, vẫn một dòng', da.status === 200 && laiThem.status === 201 && JSON.stringify(tk.cacBang.chartOfAccount.rows.filter((a: any) => a.code === '1129').map((a: any) => [a.name, a.isActive])) === '[["Thêm lại",true]]', tk.cacBang.chartOfAccount.rows)
    }

    nhom('Q. Thuế suất TNDN theo cửa hàng, theo năm')
    {
        const ch = taoPrisma(taoSo()), khac = taoPrisma(taoSo())
        const datMuc = (year: unknown, rate: unknown) => goi('/api/tax/cit-rate', { year, rate }, 'PUT')
        const thue = async (nam = NAM) => {
            const lay = async (duoi: string) => (await goi(`/api/tax/${duoi}`)).data
            const tab = await Promise.all([1, 2, 3, 4].map(q => lay(`cit-declaration/calculate?year=${nam}&quarter=${q}`)))
            const trang = await Promise.all([1, 2, 3, 4].map(q => lay(`cit-return?year=${nam}&quarter=${q}`)))
            const caNam = await lay(`cit-return?year=${nam}`), quyet = await lay(`cit-adjustment?year=${nam}`), soat = await lay(`audit-check?year=${nam}`)
            const moc: any[] = (await lay(`deadlines?year=${nam}`)) || []
            const ai: any = await FINANCE_TOOLS.find(t => t.name === 'tax_cit_settlement')!.run({ year: nam }, { prisma: hienTai } as any)
            const xml: string = (await goi('/api/tax/export-xml', { type: 'cit', year: nam, quarter: 4 })).data?.xml || ''
            const the = (t: string) => Number(new RegExp(`<${t}>(.*?)</${t}>`).exec(xml)?.[1])
            return {
                muc: [...tab.map(t => t?.taxRate), ...trang.map(t => t?.taxRate), caNam?.taxRate, quyet?.thueSuat * 100, soat?.khoanBiLoai?.thueSuat, ai.thueSuatPhanTram, the('ctC7')],
                tab: tab.map(t => t?.ct07), trang: trang.map(t => t?.citPayable), bang: (await lay(`cit-quarterly?year=${nam}`))?.quarters.map((q: any) => q.citPayable),
                tamNop: [1, 2, 3, 4].map(q => moc.find(m => m.taxType === 'TNDN_TAM_NOP' && m.period === `TN-Q${q}/${nam}`)?.estimatedAmount),
                caNam: caNam?.citPayable, quyet: quyet?.thueTndnPhaiNop, ai: ai.thueTndnPhaiNop, xml: the('ctD1'),
                lai: JSON.stringify([tab.map(t => [t?.ct01, t?.ct02, t?.ct03, t?.ct04, t?.ct05, t?.ct06]), quyet?.thuNhapTinhThue]),
            }
        }
        const moiMuc = (t: { muc: number[] }, muc: number) => t.muc.length === 13 && t.muc.every(m => m === muc)

        hienTai = ch.prisma
        const luc20 = await thue()
        dung('chưa chọn mức: mọi nơi 20%', moiMuc(luc20, 20), luc20.muc)

        for (const [ten, nam, muc] of [['mức lạ 18%', NAM, 18], ['mức dạng 0,17', NAM, 0.17], ['17% cho năm 2024', 2024, 17], ['thiếu năm', undefined, 17], ['thiếu mức', NAM, undefined]] as const) {
            const r = await datMuc(nam, muc)
            dung(`${ten} ⇒ 400, không lưu`, r.status === 400 && !!r.error && !ch.cacBang.taxConfig?.rows.length, r)
        }

        dung('chọn 17% ⇒ 200', (await datMuc(NAM, 17)).status === 200)
        const luc17 = await thue()
        dung('mọi nơi cùng sang 17%', moiMuc(luc17, 17), luc17.muc)
        // 3.000.000 · lỗ · 399.999 · 3.240.000 nhân 17%; cả năm 4.139.999, lỗ năm trước 300.000 chỉ trừ khi quyết toán
        const QUY_17 = [510_000, 0, 68_000, 550_800]
        khopSo('thuế 17% từng quý đúng số tính tay ở tab, trang, bảng bốn quý và mốc tạm nộp', luc17, { tab: QUY_17, trang: QUY_17, bang: QUY_17, tamNop: QUY_17, xml: 550_800 })
        khopSo('cả năm và quyết toán đúng số tính tay, trợ lý AI cùng số', luc17, { caNam: 703_800, quyet: 652_800, ai: 652_800 })
        dung('lãi và mọi chỉ tiêu trước thuế giữ nguyên', luc17.lai === luc20.lai, [luc17.lai, luc20.lai])
        khopSo('nhật ký ghi năm, mức cũ, mức mới', ch.cacBang.taxAuditLog?.rows.at(-1) || {}, { action: 'cit_rate.update', entityId: `TNDN-${NAM}`, changes: JSON.stringify({ year: NAM, citRate: 17, citRateTruoc: 20 }) })

        dung('năm khác của chính cửa hàng đó vẫn 20%', moiMuc(await thue(NAM + 1), 20))
        dung('không lẫn vào danh sách thuế suất GTGT', (await goi('/api/tax')).data?.length === 0 && ch.cacBang.taxConfig.rows.length === 1, ch.cacBang.taxConfig.rows)
        hienTai = khac.prisma
        dung('cửa hàng khác vẫn 20%', moiMuc(await thue(), 20))

        hienTai = ch.prisma
        await datMuc(NAM, 15)
        dung('đổi tiếp sang 15%: vẫn một dòng cho mỗi năm', moiMuc(await thue(), 15) && ch.cacBang.taxConfig.rows.length === 1)
        await datMuc(NAM, 20)
        const ve20 = await thue()
        dung('đổi về 20%: mọi số trở lại như lúc đầu', JSON.stringify(ve20) === JSON.stringify(luc20), ve20)

        await datMuc(NAM, 17)
        ch.cacBang.taxConfig.findUnique = async () => { throw new Error(LOI_KET_NOI) }
        const hong = await Promise.all(['cit-return?', 'cit-quarterly?', 'cit-adjustment?', 'cit-declaration/calculate?quarter=1&'].map(d => goi(`/api/tax/${d}year=${NAM}`)))
        dung('đọc mức thuế hỏng ⇒ báo lỗi, không lặng lẽ tính 20%', hong.every(r => r.status === 500 && !r.data), hong.map(r => [r.status, r.data?.taxRate]))
    }

    sv.close()
    console.log(`\n${tong - loi}/${tong} ca đạt`)
    process.exit(loi ? 1 : 0)
}
main().catch(e => { console.error('✗ Ca kiểm chết giữa chừng:', e); process.exit(1) })
