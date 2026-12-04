/**
 * Bộ soát PHẦN NHÂN SỰ — lịch ca, xe, giám sát sales, nhân viên, lương, quyền (01/12/2026).
 *   npx tsx scripts/check-nhan-su.ts
 *
 * Soát phần Nhân sự 01/12/2026 tìm ra (đã sửa, bộ này canh không tái phát):
 *  - Lịch ca: web và Android KHÔNG lưu được ca nào (zod cắt trường route cần; GET thiếu employeeId ⇒ lưới trống).
 *  - Xe: app Android lưu xe là xoá hạn đăng kiểm / bảo hiểm / km thay dầu / ghi chú; nhật ký kéo LÙI odo, hạn.
 *  - Nhân viên: quản lý tự tạo được tài khoản admin; app Android lưu nhân viên là gỡ chi nhánh, vai trò 'sales' 400.
 *  - Giám sát sales: check-in chồng đếm giờ hai lần; "hôm nay" theo ngày UTC; bảng xếp hạng 7 ngày gom 8 ngày.
 *  - Lương kế toán: tính xong vẫn 'draft' ⇒ trang web không bao giờ hiện nút Xác nhận; bút toán chi lương lùi 1 ngày.
 *  - Quyền: lương, lịch ca, xe, vị trí GPS, quyết toán TNCN chỉ cần đăng nhập — thu ngân xem / sửa được hết.
 *
 * Không DB: chạy handler THẬT (bỏ authMiddleware, gắn sẵn req.user) với storePrisma giả trong bộ nhớ.
 */
import scheduleRouter from '../src/routes/schedule'
import vehiclesRouter from '../src/routes/vehicles'
import salesRouter from '../src/routes/salesTracking'
import employeesRouter from '../src/routes/employees'
import payrollRouter, { ngayCuoiKyLuong } from '../src/routes/payroll'
import taxRouter from '../src/routes/tax'
import {
    docNgayLich, khoangNgayVN, docThanLichCa, laLoiLichCa, khuonLichCa, keHoachChepTuan, ngayVN, congNgay,
} from '../src/lib/lichCa'
import { chuanTrangThaiXe, trangThaiXeHien, docThanSuaXe, laLoiXe, capNhatXeTheoNhatKy } from '../src/lib/xeCo'
import { CreateEmployeeSchema, UpdateEmployeeSchema } from '../src/schemas'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}
const nhom = (ten: string) => console.log(`\n── ${ten}`)

// ─── CSDL giả ─────────────────────────────────────────────────────────────────────────────────────────────
type Dong = Record<string, any>
const giaTri = (v: any) => (v instanceof Date ? v.getTime() : v)
const soMoc = (v: any) => (v instanceof Date ? v.getTime() : typeof v === 'string' ? Date.parse(v) : v)

function khopDieuKien(v: any, dk: any): boolean {
    if (dk === null) return v === null || v === undefined
    if (dk instanceof Date) return soMoc(v) === dk.getTime()
    if (typeof dk === 'object') {
        if ('in' in dk) return dk.in.includes(v)
        if ('equals' in dk) {
            return dk.mode === 'insensitive' ? String(v ?? '').toLowerCase() === String(dk.equals).toLowerCase() : v === dk.equals
        }
        if ('contains' in dk) return String(v ?? '').toLowerCase().includes(String(dk.contains).toLowerCase())
        // SQL: NULL LIKE … ra NULL ⇒ dòng ghi chú NULL KHÔNG khớp startsWith, kể cả khi bọc NOT
        if ('startsWith' in dk) return v !== null && v !== undefined && String(v).startsWith(dk.startsWith)
        if ('not' in dk) return v !== dk.not
        const x = soMoc(v)
        if (dk.gte !== undefined && !(x >= soMoc(dk.gte))) return false
        if (dk.gt !== undefined && !(x > soMoc(dk.gt))) return false
        if (dk.lt !== undefined && !(x < soMoc(dk.lt))) return false
        if (dk.lte !== undefined && !(x <= soMoc(dk.lte))) return false
        return true
    }
    return v === dk
}
// SQL ba trị: startsWith (LIKE 'x%') trên cột NULL ra NULL, NOT(NULL) vẫn NULL ⇒ dòng bị LOẠI — muốn giữ dòng
// ghi chú NULL thì truy vấn phải tự thêm nhánh `{ cot: null }` (như PUT /payroll/bulk-status).
const nullTrongDieuKienChuoi = (r: Dong, where: any) => Object.entries(where || {}).some(([k, dk]: [string, any]) =>
    !['NOT', 'OR', 'AND'].includes(k) && dk && typeof dk === 'object' && 'startsWith' in dk && (r[k] === null || r[k] === undefined))
function khop(r: Dong, where: any): boolean {
    for (const [k, dk] of Object.entries(where || {})) {
        if (k === 'NOT') { if (nullTrongDieuKienChuoi(r, dk) || khop(r, dk)) return false; continue }
        if (k === 'OR') { if (!(dk as any[]).some((w) => khop(r, w))) return false; continue }
        if (k === 'AND') { if (!(dk as any[]).every((w) => khop(r, w))) return false; continue }
        if (!khopDieuKien(r[k], dk)) return false
    }
    return true
}
function sapXep(ds: Dong[], orderBy: any): Dong[] {
    if (!orderBy) return ds
    const tieuChi = Array.isArray(orderBy) ? orderBy : [orderBy]
    return [...ds].sort((a, b) => {
        for (const tc of tieuChi) {
            const [k, huong] = Object.entries(tc)[0] as [string, string]
            const x = giaTri(a[k]), y = giaTri(b[k])
            if (x < y) return huong === 'desc' ? 1 : -1
            if (x > y) return huong === 'desc' ? -1 : 1
        }
        return 0
    })
}
const chon = (r: Dong, select?: any) =>
    select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, r[k]])) : { ...r }

let soThuTu = 0
function bang(ten: string, rows: Dong[] = [], loiGhi?: { delete?: any; deleteMany?: any }) {
    const moi = (data: any) => ({ id: `${ten}-${++soThuTu}`, createdAt: new Date(Date.now() + soThuTu), updatedAt: new Date(), ...data })
    return {
        rows,
        findMany: async (a: any = {}) => {
            let ds = sapXep(rows.filter((r) => khop(r, a.where)), a.orderBy)
            if (a.take) ds = ds.slice(0, a.take)
            return ds.map((r) => chon(r, a.select))
        },
        findFirst: async (a: any = {}) => {
            const r = sapXep(rows.filter((x) => khop(x, a.where)), a.orderBy)[0]
            return r ? chon(r, a.select) : null
        },
        findUnique: async (a: any) => {
            const r = rows.find((x) => khop(x, a.where))
            return r ? chon(r, a.select) : null
        },
        create: async (a: any) => {
            const r = moi(a.data)
            rows.push(r)
            return chon(r, a.select)
        },
        createMany: async (a: any) => {
            for (const d of a.data) rows.push(moi(d))
            return { count: a.data.length }
        },
        update: async (a: any) => {
            const r = rows.find((x) => khop(x, a.where))
            if (!r) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' })
            Object.assign(r, a.data, { updatedAt: new Date() })
            return chon(r, a.select)
        },
        delete: async (a: any) => {
            if (loiGhi?.delete) throw loiGhi.delete
            const i = rows.findIndex((x) => khop(x, a.where))
            if (i < 0) throw Object.assign(new Error('Record to delete does not exist'), { code: 'P2025' })
            return rows.splice(i, 1)[0]
        },
        deleteMany: async (a: any = {}) => {
            if (loiGhi?.deleteMany) throw loiGhi.deleteMany
            const truoc = rows.length
            for (let i = rows.length - 1; i >= 0; i--) if (khop(rows[i], a.where)) rows.splice(i, 1)
            return { count: truoc - rows.length }
        },
        count: async (a: any = {}) => rows.filter((r) => khop(r, a.where)).length,
        updateMany: async (a: any = {}) => {
            let n = 0
            for (const r of rows) if (khop(r, a.where)) { Object.assign(r, a.data, { updatedAt: new Date() }); n++ }
            return { count: n }
        },
        upsert: async (a: any) => {
            // khoá ghép { employeeId_year_month: { employeeId, year, month } } ⇒ trải ra thành điều kiện thường
            const dk = Object.fromEntries(Object.entries(a.where).flatMap(([k, v]: [string, any]) =>
                k.includes('_') && v && typeof v === 'object' && Object.keys(v).every((x) => k.split('_').includes(x)) ? Object.entries(v) : [[k, v]]))
            const r = rows.find((x) => khop(x, dk))
            if (r) { Object.assign(r, a.update, { updatedAt: new Date() }); return { ...r } }
            const m = moi(a.create)
            rows.push(m)
            return { ...m }
        },
        aggregate: async (a: any = {}) => {
            const ds = rows.filter((r) => khop(r, a.where))
            const kq: any = {}
            if (a._count) kq._count = { _all: ds.length }
            if (a._sum) kq._sum = Object.fromEntries(Object.keys(a._sum).map((f) => [f, ds.length ? ds.reduce((s, r) => s + (Number(r[f]) || 0), 0) : null]))
            return kq
        },
        groupBy: async (a: any) => {
            const theo = new Map<string, Dong[]>()
            for (const r of rows.filter((x) => khop(x, a.where))) {
                const k = a.by.map((f: string) => r[f]).join('|')
                if (!theo.has(k)) theo.set(k, [])
                theo.get(k)!.push(r)
            }
            return [...theo.values()].map((ds) => {
                const g: any = Object.fromEntries(a.by.map((f: string) => [f, ds[0][f]]))
                if (a._count) g._count = { _all: ds.length }
                if (a._sum) g._sum = Object.fromEntries(Object.keys(a._sum).map((f) => [f, ds.reduce((s, r) => s + (Number(r[f]) || 0), 0)]))
                return g
            })
        },
    }
}

type NguoiDung = { id: string; name: string; role: string; email?: string; permissions?: string | null; employeeStatus?: string; branchId?: string | null; salary?: number | null; username?: string | null; code?: string }
function nguoiDung(): NguoiDung[] {
    return [
        { id: 'chu', name: 'Chủ Tiệm', role: 'admin', email: 'chu@x.vn', employeeStatus: 'active', branchId: null },
        { id: 'ql', name: 'Quản Lý', role: 'manager', email: 'ql@x.vn', permissions: null, employeeStatus: 'active', branchId: 'cn1' },
        { id: 'tn', name: 'Thu Ngân', role: 'cashier', email: 'tn@x.vn', permissions: null, employeeStatus: 'active', branchId: 'cn1' },
        { id: 'an', name: 'An', role: 'staff', email: 'an@x.vn', employeeStatus: 'active', branchId: 'cn1', salary: 5_000_000 },
        { id: 'binh1', name: 'Bình', role: 'staff', email: 'b1@x.vn', employeeStatus: 'active' },
        { id: 'binh2', name: 'bình', role: 'cashier', email: 'b2@x.vn', employeeStatus: 'active' },
        { id: 'cu', name: 'Sales Cũ', role: 'sales', email: 'sc@x.vn', employeeStatus: 'active' },
        { id: 'nghi', name: 'Đã Nghỉ', role: 'staff', email: 'nghi@x.vn', employeeStatus: 'inactive' },
        { id: 'xemlich', name: 'Chỉ Xem Lịch', role: 'staff', email: 'xl@x.vn', permissions: JSON.stringify(['schedule.view']), employeeStatus: 'active' },
    ]
}

function taoPrisma(bangPhu: Record<string, any> = {}, nguoi: NguoiDung[] = nguoiDung()) {
    const goiTho: any[][] = []
    const prisma: any = {
        user: bang('user', nguoi as Dong[]),
        schedule: bang('schedule'),
        vehicle: bang('vehicle'),
        vehicleMaintenance: bang('vm'),
        vehicleFuelLog: bang('vf'),
        vehicleDocument: bang('vd'),
        salesCheckin: bang('sc'),
        transaction: bang('tx'),
        employee: bang('employee'),
        payrollPeriod: bang('pp'),
        payrollEntry: bang('pe'),
        payrollRecord: bang('pr'),
        expense: bang('expense'),
        journalEntry: bang('je'),
        // Cột thô của kỳ lương (ngày công chuẩn / vùng — routes/payroll ALTER TABLE, không có trong schema Prisma)
        $executeRawUnsafe: async (sql: string, ...thamSo: any[]) => {
            if (/UPDATE "PayrollPeriod" SET "standardDays"/.test(String(sql))) {
                const [standardDays, vung, id] = thamSo
                const r = (prisma.payrollPeriod.rows as Dong[]).find((x) => x.id === id)
                if (r) Object.assign(r, { standardDays, vung })
                return r ? 1 : 0
            }
            return 0
        },
        $queryRawUnsafe: async (...a: any[]) => {
            if (/SELECT "standardDays", "vung" FROM "PayrollPeriod"/.test(String(a[0]))) {
                const r = (prisma.payrollPeriod.rows as Dong[]).find((x) => x.id === a[1])
                return r ? [{ standardDays: r.standardDays ?? null, vung: r.vung ?? null }] : []
            }
            goiTho.push(a)
            return []
        },
        $transaction: async (fn: any) => (typeof fn === 'function' ? fn(prisma) : Promise.all(fn)),
        ...bangPhu,
    }
    return { prisma, goiTho }
}

const cacBuoc = (router: any, method: string, duong: string): Function[] =>
    router.stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []

async function goi(router: any, method: string, duong: string, prisma: any, opts: { ai?: string; vaiTro?: string; body?: any; params?: any; query?: any } = {}) {
    const buoc = cacBuoc(router, method, duong)
    if (!buoc.length) throw new Error(`không thấy route ${method} ${duong}`)
    const ai = (prisma.user.rows as NguoiDung[]).find((u) => u.id === (opts.ai || 'chu'))
    const req: any = {
        params: opts.params || {}, query: opts.query || {}, headers: {}, method: method.toUpperCase(), body: opts.body,
        storePrisma: prisma,
        user: { userId: opts.ai || 'chu', email: ai?.email, role: opts.vaiTro || ai?.role || 'admin', storeSchema: `store_thu_nhan_su_${++soThuTu}`, isMainBranch: true },
    }
    const res: any = { ma: 200, than: null as any, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }
    return { ma: res.ma as number, than: res.than }
}

const iso = (d: any) => (d instanceof Date ? d.toISOString() : d)

/** Chạy `fn` với đồng hồ ĐỨNG YÊN ở `moc`: `Date.now()`, `new Date()`, `Date()` — của route lẫn CSDL giả — đều ra mốc này
 *  (`new Date(x)` có tham số vẫn như thường, đối tượng tạo ra vẫn là Date thật). Dùng cho ca tính lùi từ "bây giờ" hoặc
 *  theo "hôm nay" giờ VN khi route đọc đồng hồ thật, không nhận tiêm ngày — để giờ thật thì kết quả đổi theo LÚC CHẠY.
 *  Ra khỏi `fn` (kể cả khi ném lỗi) trả lại đồng hồ cũ. */
async function voiDongHoGhim<T>(moc: string, fn: () => Promise<T>): Promise<T> {
    const DateCu = globalThis.Date
    const ms = DateCu.parse(moc)
    if (Number.isNaN(ms)) throw new Error(`mốc đồng hồ ghim hỏng: ${moc}`)
    globalThis.Date = new Proxy(DateCu, {
        construct: (D, thamSo, newTarget) => Reflect.construct(D, thamSo.length ? thamSo : [ms], newTarget),
        apply: () => new DateCu(ms).toString(),
        get: (D, k, nhan) => (k === 'now' ? () => ms : Reflect.get(D, k, nhan)),
    })
    try {
        return await fn()
    } finally {
        globalThis.Date = DateCu
    }
}

async function main() {
    // ══ LỊCH CA — hàm thuần ═══════════════════════════════════════════════════════════════════════════════
    nhom('Lịch ca — hàm thuần')
    dung('docNgayLich: YYYY-MM-DD giữ nguyên', docNgayLich('2026-12-01') === '2026-12-01')
    dung('docNgayLich: 30/02 ⇒ hỏng (không lặng lẽ lăn sang 02/03)', docNgayLich('2026-02-30') === null)
    dung('docNgayLich: ISO có giờ ⇒ NGÀY VN (18:00Z 30/11 = 01:00 VN 01/12)', docNgayLich('2026-11-30T18:00:00.000Z') === '2026-12-01')
    dung('docNgayLich: dd/mm/yyyy ⇒ hỏng', docNgayLich('30/11/2026') === null)
    const k = khoangNgayVN('2026-12-01')
    dung('khoangNgayVN: [00:00 VN, 00:00 VN hôm sau)', iso(k.gte) === '2026-11-30T17:00:00.000Z' && iso(k.lt) === '2026-12-01T17:00:00.000Z', k)
    dung('congNgay: qua tháng', congNgay('2026-11-30', 1) === '2026-12-01' && congNgay('2026-12-01', -1) === '2026-11-30')

    const web = docThanLichCa({ employeeId: 'an', employeeName: 'An', date: '2026-12-01', shiftType: 'Morning', note: ' mở cửa ' }, true)
    dung('thân web (employeeId / shiftType / note) ⇒ đọc đủ', !laLoiLichCa(web) && web.userId === 'an' && web.ngay === '2026-12-01' && web.shift === 'morning' && web.notes === 'mở cửa', web)
    const and = docThanLichCa({ employeeId: null, employeeName: 'An', date: '2026-12-01', shift: 'night', notes: null }, true)
    dung('thân Android (employeeId null, notes null) ⇒ theo tên, ca "night", ghi chú KHÔNG đổi', !laLoiLichCa(and) && !and.userId && and.userName === 'An' && and.shift === 'night' && !('notes' in and), and)
    dung('thiếu ca ⇒ lỗi', laLoiLichCa(docThanLichCa({ employeeId: 'an', date: '2026-12-01' }, true)))
    dung('ca lạ ⇒ lỗi', laLoiLichCa(docThanLichCa({ employeeId: 'an', date: '2026-12-01', shift: 'sáng' }, true)))
    const caNgay = docThanLichCa({ employeeId: null, employeeName: 'An', date: '2026-12-01', shift: 'fullday' }, true)
    dung('Android «Cả ngày» gửi "fullday" ⇒ nhận, lưu "full" (trước đây 400 «Ca không hợp lệ»)', !laLoiLichCa(caNgay) && caNgay.shift === 'full', caNgay)
    dung('ngày hỏng ⇒ lỗi', laLoiLichCa(docThanLichCa({ employeeId: 'an', date: '2026-13-01', shift: 'off' }, true)))
    dung('thiếu người ⇒ lỗi', laLoiLichCa(docThanLichCa({ date: '2026-12-01', shift: 'off' }, true)))
    dung('PUT chỉ đổi ca ⇒ không đòi người / ngày', !laLoiLichCa(docThanLichCa({ shift: 'evening' }, false)))
    const kh = khuonLichCa({ id: 'x', userId: 'an', userName: 'An', date: new Date('2026-11-30T17:00:00.000Z') })
    dung('khuonLichCa: dòng cũ lưu 00:00 VN ⇒ date về 00:00Z đúng ngày + employeeId / employeeName',
        kh.date === '2026-12-01T00:00:00.000Z' && kh.ngay === '2026-12-01' && kh.employeeId === 'an' && kh.employeeName === 'An', kh)
    const chep = keHoachChepTuan(
        [
            { userId: 'an', userName: 'An', date: new Date('2026-11-23T00:00:00Z'), shift: 'morning', notes: null },
            { userId: 'binh1', userName: 'Bình', date: new Date('2026-11-24T00:00:00Z'), shift: 'evening', notes: 'kho' },
            { userId: null, userName: 'gõ tay', date: new Date('2026-11-25T00:00:00Z'), shift: 'off', notes: null },
        ],
        [{ userId: 'an', date: new Date('2026-11-30T00:00:00Z') }],
        '2026-11-23', '2026-11-30',
    )
    dung('chép tuần: giữ lịch đã có, bỏ dòng không gắn người, chép đúng thứ',
        chep.tao.length === 1 && chep.tao[0].userId === 'binh1' && chep.tao[0].ngay === '2026-12-01' && chep.boQuaDaCo === 1 && chep.boQuaKhongNguoi === 1, chep)

    // ══ LỊCH CA — route thật ══════════════════════════════════════════════════════════════════════════════
    nhom('Lịch ca — route')
    {
        const { prisma } = taoPrisma()
        const lich = prisma.schedule.rows as Dong[]
        const r1 = await goi(scheduleRouter, 'post', '/', prisma, { body: { employeeId: 'an', employeeName: 'An', date: '2026-12-01', shiftType: 'morning', note: 'mở cửa' } })
        dung('POST từ web (employeeId / shiftType) ⇒ 201 — trước đây LUÔN 400',
            r1.ma === 201 && lich.length === 1 && iso(lich[0].date) === '2026-12-01T00:00:00.000Z' && lich[0].shift === 'morning' && lich[0].notes === 'mở cửa', { r1, lich })
        dung('POST trả employeeId + date 10 ký tự đầu đúng ngày (lưới tuần web / Android xếp được ô)',
            r1.than?.data?.employeeId === 'an' && String(r1.than?.data?.date).slice(0, 10) === '2026-12-01', r1.than)

        const r2 = await goi(scheduleRouter, 'post', '/', prisma, { body: { employeeId: 'an', date: '2026-12-01', shift: 'evening' } })
        dung('POST trùng người + ngày ⇒ 200 daCo, đổi ca dòng cũ, KHÔNG đẻ dòng thứ hai, ghi chú giữ',
            r2.ma === 200 && r2.than?.daCo === true && lich.length === 1 && lich[0].shift === 'evening' && lich[0].notes === 'mở cửa', { r2, lich })

        const r3 = await goi(scheduleRouter, 'post', '/', prisma, { body: { employeeId: null, employeeName: 'an', date: '2026-12-02', shift: 'night', notes: null } })
        dung('POST từ Android (employeeId null, tên gõ tay khác hoa thường) ⇒ 201, gắn đúng người', r3.ma === 201 && lich[1]?.userId === 'an' && lich[1]?.userName === 'An', { r3, l: lich[1] })

        const r4 = await goi(scheduleRouter, 'post', '/', prisma, { body: { employeeName: 'Bình', date: '2026-12-01', shift: 'off' } })
        dung('POST tên trùng hai người ⇒ 400 nói rõ, không đoán', r4.ma === 400 && /nhiều nhân viên/.test(r4.than?.error || ''), r4)
        const r5 = await goi(scheduleRouter, 'post', '/', prisma, { body: { employeeName: 'Không Ai', date: '2026-12-01', shift: 'off' } })
        dung('POST tên không có ⇒ 400', r5.ma === 400, r5)
        const r6 = await goi(scheduleRouter, 'post', '/', prisma, { body: { employeeId: 'khong-co', date: '2026-12-01', shift: 'off' } })
        dung('POST mã nhân viên không có ⇒ 404', r6.ma === 404, r6)
        const r7 = await goi(scheduleRouter, 'post', '/', prisma, { body: { employeeId: 'an', date: '2026-12-03' } })
        dung('POST thiếu ca ⇒ 400', r7.ma === 400, r7)

        // dòng cũ lưu kiểu 00:00 giờ VN (17:00Z hôm trước)
        lich.push({ id: 'cu', userId: 'binh1', userName: 'Bình', date: new Date('2026-12-02T17:00:00.000Z'), shift: 'morning', status: 'scheduled', notes: null, createdAt: new Date(0) })
        const g1 = await goi(scheduleRouter, 'get', '/', prisma, { query: { from: '2026-12-01', to: '2026-12-07' } })
        dung('GET ?from=&to= ⇒ 3 dòng, có employeeId', g1.ma === 200 && g1.than?.data?.length === 3 && g1.than.data.every((x: any) => x.employeeId), g1.than)
        const g2 = await goi(scheduleRouter, 'get', '/', prisma, { query: { date: '2026-12-03' } })
        dung('GET ?date= bắt cả dòng cũ lưu 00:00 VN, trả date đúng ngày', g2.than?.data?.length === 1 && g2.than.data[0].id === 'cu' && g2.than.data[0].date === '2026-12-03T00:00:00.000Z', g2.than)

        const idAn02 = lich[1].id
        const p1 = await goi(scheduleRouter, 'put', '/:id', prisma, { params: { id: idAn02 }, body: { employeeId: null, employeeName: 'An', date: '2026-12-02', shift: 'afternoon', notes: null } })
        dung('PUT từ Android (gửi lại nguyên tên) ⇒ đổi ca, giữ người — trước đây zod cắt `shift` ⇒ "Đã cập nhật" mà không đổi',
            p1.ma === 200 && lich[1].shift === 'afternoon' && lich[1].userId === 'an', { p1, l: lich[1] })
        const p2 = await goi(scheduleRouter, 'put', '/:id', prisma, { params: { id: idAn02 }, body: { date: '2026-12-01' } })
        dung('PUT dời sang ngày người đó đã có lịch ⇒ 409', p2.ma === 409, p2)
        const p3 = await goi(scheduleRouter, 'put', '/:id', prisma, { params: { id: idAn02 }, body: { shift: 'xyz' } })
        dung('PUT ca lạ ⇒ 400', p3.ma === 400, p3)
        const p4 = await goi(scheduleRouter, 'put', '/:id', prisma, { params: { id: 'khong-co' }, body: { shift: 'off' } })
        dung('PUT mã không có ⇒ 404', p4.ma === 404, p4)
        const d1 = await goi(scheduleRouter, 'delete', '/:id', prisma, { params: { id: 'khong-co' } })
        const d2 = await goi(scheduleRouter, 'delete', '/:id', prisma, { params: { id: 'cu' } })
        dung('DELETE: mã không có ⇒ 404 (trước đây 500); có ⇒ 200', d1.ma === 404 && d2.ma === 200 && !lich.some((x) => x.id === 'cu'), { d1, d2 })

        // quyền
        const x1 = await goi(scheduleRouter, 'get', '/', prisma, { ai: 'tn', query: { userId: 'tn' } })
        const x2 = await goi(scheduleRouter, 'get', '/', prisma, { ai: 'tn' })
        const x3 = await goi(scheduleRouter, 'post', '/', prisma, { ai: 'tn', body: { employeeId: 'tn', date: '2026-12-05', shift: 'off' } })
        const x4 = await goi(scheduleRouter, 'delete', '/:id', prisma, { ai: 'tn', params: { id: idAn02 } })
        dung('thu ngân: xem lịch CỦA MÌNH được; xem cả tiệm / xếp ca / xoá ⇒ 403',
            x1.ma === 200 && x2.ma === 403 && x3.ma === 403 && x4.ma === 403 && lich.some((x) => x.id === idAn02), { x1: x1.ma, x2: x2.ma, x3: x3.ma, x4: x4.ma })
        const x5 = await goi(scheduleRouter, 'get', '/', prisma, { ai: 'xemlich' })
        const x6 = await goi(scheduleRouter, 'put', '/:id', prisma, { ai: 'xemlich', params: { id: idAn02 }, body: { shift: 'off' } })
        dung('chỉ có schedule.view: xem được, sửa ⇒ 403', x5.ma === 200 && x6.ma === 403, { x5: x5.ma, x6: x6.ma })
        const x7 = await goi(scheduleRouter, 'post', '/', prisma, { ai: 'ql', body: { employeeId: 'tn', date: '2026-12-05', shift: 'full' } })
        dung('quản lý (theo vai trò) xếp ca ⇒ 201', x7.ma === 201, x7)
    }
    {
        const { prisma } = taoPrisma()
        const lich = prisma.schedule.rows as Dong[]
        const dong = (id: string, userId: string | null, ngay: string, shift: string) =>
            lich.push({ id, userId, userName: userId || 'gõ tay', date: new Date(`${ngay}T00:00:00.000Z`), shift, status: 'scheduled', notes: null, createdAt: new Date(0) })
        dong('s1', 'an', '2026-11-23', 'morning'); dong('s2', 'binh1', '2026-11-25', 'evening'); dong('s3', 'nghi', '2026-11-24', 'night')
        dong('s4', null, '2026-11-26', 'off'); dong('d1', 'an', '2026-11-30', 'off')
        const c1 = await goi(scheduleRouter, 'post', '/copy-week', prisma, { body: { from: '2026-11-23', to: '2026-11-30' } })
        dung('chép tuần ⇒ chỉ chép người ĐANG LÀM, không đè lịch đã xếp, báo rõ từng loại bỏ qua (trước đây nút chỉ hiện thông báo)',
            c1.ma === 200 && c1.than?.data?.copied === 1 && c1.than.data.skippedExisting === 1 && c1.than.data.skippedInactive === 1 && c1.than.data.skippedNoEmployee === 1
            && lich.some((x) => x.userId === 'binh1' && iso(x.date) === '2026-12-02T00:00:00.000Z') && lich.find((x) => x.id === 'd1')?.shift === 'off', { c1, lich })
        const c2 = await goi(scheduleRouter, 'post', '/copy-week', prisma, { body: { from: '2026-11-23', to: '2026-11-30' } })
        dung('chép lại lần hai ⇒ 0 dòng mới (hội tụ)', c2.ma === 200 && c2.than?.data?.copied === 0, c2.than)
        const c3 = await goi(scheduleRouter, 'post', '/copy-week', prisma, { body: { from: '2026-10-01', to: '2026-10-08' } })
        dung('chép tuần trống ⇒ 400 nói rõ', c3.ma === 400, c3)
    }

    // ══ XE ════════════════════════════════════════════════════════════════════════════════════════════════
    nhom('Xe — hàm thuần')
    dung('trạng thái: active (Android) ⇒ available (web)', chuanTrangThaiXe('active') === 'available' && trangThaiXeHien('active') === 'available' && trangThaiXeHien(null) === 'available')
    dung('trạng thái: inactive (Tạm dừng) giữ; từ lạ ⇒ lỗi; không gửi ⇒ null',
        chuanTrangThaiXe('inactive') === 'inactive' && laLoiXe(chuanTrangThaiXe('bay')) && chuanTrangThaiXe(undefined) === null)
    const thanAndroid = { name: 'Xe tải', type: 'truck', licensePlate: '51C-123', brand: null, model: null, year: null, color: null, currentKm: 20500, lastOilChangeKm: 0, inspectionExpiry: null, insuranceExpiry: null, notes: null, status: 'active' }
    const sx = docThanSuaXe(thanAndroid)
    dung('thân sửa xe Android ⇒ KHÔNG đụng km thay dầu / hạn kiểm định / hạn bảo hiểm / ghi chú',
        !laLoiXe(sx) && !('lastOilChangeKm' in sx) && !('inspectionExpiry' in sx) && !('insuranceExpiry' in sx) && !('notes' in sx) && sx.status === 'available' && sx.currentKm === 20500, sx)
    const xoa = docThanSuaXe({ inspectionExpiry: '', lastOilChangeKm: '', notes: '' })
    dung('chuỗi rỗng = xoá thật (web xoá trắng ô)', !laLoiXe(xoa) && xoa.inspectionExpiry === null && xoa.lastOilChangeKm === 0 && xoa.notes === null, xoa)
    dung('tên / biển số trống ⇒ lỗi', laLoiXe(docThanSuaXe({ name: '  ' })) && laLoiXe(docThanSuaXe({ licensePlate: '' })))
    dung('năm / km âm / chữ ⇒ lỗi', laLoiXe(docThanSuaXe({ year: 'abc' })) && laLoiXe(docThanSuaXe({ currentKm: -1 })) && laLoiXe(docThanSuaXe({ inspectionExpiry: 'rác' })))
    const xe0 = { currentKm: 20000, lastOilChangeKm: 18000, inspectionExpiry: new Date('2027-03-01'), insuranceExpiry: new Date('2027-01-01') }
    dung('nhật ký km NHỎ hơn ⇒ xe không lùi', Object.keys(capNhatXeTheoNhatKy(xe0, { loai: 'repair', km: 15000 })).length === 0)
    const tien = capNhatXeTheoNhatKy(xe0, { loai: 'oil_change', km: 21000 })
    dung('thay dầu km lớn hơn ⇒ tiến cả odo lẫn km thay dầu', tien.currentKm === 21000 && tien.lastOilChangeKm === 21000, tien)
    dung('giấy tờ hạn CŨ hơn ⇒ không kéo lùi hạn', Object.keys(capNhatXeTheoNhatKy(xe0, { loai: 'insurance', hanMoi: new Date('2026-01-01') })).length === 0)
    const han = capNhatXeTheoNhatKy(xe0, { loai: 'inspection', hanMoi: new Date('2027-09-01') })
    dung('giấy tờ hạn MỚI hơn ⇒ cập nhật hạn', iso(han.inspectionExpiry) === new Date('2027-09-01').toISOString(), han)

    nhom('Xe — route')
    {
        const xe = () => ({ id: 'v1', code: 'XE-001', name: 'Xe tải', licensePlate: '51C-123', type: 'truck', currentKm: 20000, lastOilChangeKm: 18000, inspectionExpiry: new Date('2027-03-01'), insuranceExpiry: new Date('2027-01-01'), notes: 'xe chính', status: 'active', branchId: null, createdAt: new Date(0) })
        const { prisma } = taoPrisma({ vehicle: bang('vehicle', [xe()]) })
        const v = () => (prisma.vehicle.rows as Dong[])[0]
        const g = await goi(vehiclesRouter, 'get', '/', prisma, { ai: 'tn' })
        dung('GET danh sách xe vẫn MỞ cho thu ngân (POS / giao hàng dùng); dòng "active" hiện "available"', g.ma === 200 && g.than?.data?.[0]?.status === 'available', g.than)

        const p1 = await goi(vehiclesRouter, 'put', '/:id', prisma, { params: { id: 'v1' }, body: thanAndroid })
        dung('PUT từ Android ⇒ giữ hạn kiểm định, hạn bảo hiểm, km thay dầu, ghi chú (trước đây xoá sạch)',
            p1.ma === 200 && iso(v().inspectionExpiry) === new Date('2027-03-01').toISOString() && iso(v().insuranceExpiry) === new Date('2027-01-01').toISOString()
            && v().lastOilChangeKm === 18000 && v().notes === 'xe chính' && v().currentKm === 20500 && v().status === 'available', { p1, xe: v() })
        const p2 = await goi(vehiclesRouter, 'put', '/:id', prisma, { params: { id: 'v1' }, body: { inspectionExpiry: '' } })
        dung('PUT hạn kiểm định "" ⇒ xoá', p2.ma === 200 && v().inspectionExpiry === null, v())
        const p3 = await goi(vehiclesRouter, 'put', '/:id', prisma, { params: { id: 'v1' }, body: { status: 'bay' } })
        dung('PUT trạng thái lạ ⇒ 400', p3.ma === 400, p3)
        const p4 = await goi(vehiclesRouter, 'put', '/:id', prisma, { ai: 'tn', params: { id: 'v1' }, body: { name: 'Xe của tôi' } })
        dung('thu ngân sửa xe ⇒ 403', p4.ma === 403 && v().name === 'Xe tải', p4)
        const p5 = await goi(vehiclesRouter, 'put', '/:id', prisma, { params: { id: 'khong-co' }, body: { name: 'x' } })
        dung('PUT xe không có ⇒ 404', p5.ma === 404, p5)

        const m1 = await goi(vehiclesRouter, 'post', '/:id/maintenance', prisma, { params: { id: 'v1' }, body: { type: 'oil_change', description: 'Nhập bù lần thay dầu tháng trước', kmAtService: 19000 } })
        dung('nhập bù thay dầu km 19.000 ⇒ odo xe GIỮ 20.500, km thay dầu tiến lên 19.000', m1.ma === 201 && v().currentKm === 20500 && v().lastOilChangeKm === 19000, v())
        const f1 = await goi(vehiclesRouter, 'post', '/:id/fuel', prisma, { params: { id: 'v1' }, body: { liters: 30, pricePerLiter: 20000, kmAtFill: 21000 } })
        dung('đổ dầu km 21.000 ⇒ odo tiến', f1.ma === 201 && v().currentKm === 21000, v())
        const d1 = await goi(vehiclesRouter, 'post', '/:id/documents', prisma, { params: { id: 'v1' }, body: { type: 'insurance', name: 'Bảo hiểm 2025', expiryDate: '2026-01-01' } })
        dung('thêm bảo hiểm năm cũ ⇒ hạn bảo hiểm xe KHÔNG lùi', d1.ma === 201 && iso(v().insuranceExpiry) === new Date('2027-01-01').toISOString(), v())
        const m2 = await goi(vehiclesRouter, 'post', '/:id/maintenance', prisma, { params: { id: 'khong-co' }, body: { type: 'repair', description: 'x' } })
        dung('nhật ký cho xe không có ⇒ 404 (trước đây 500 khoá ngoại)', m2.ma === 404, m2)
        const m3 = await goi(vehiclesRouter, 'post', '/:id/fuel', prisma, { ai: 'tn', params: { id: 'v1' }, body: { liters: 1, kmAtFill: 99999 } })
        dung('thu ngân ghi nhiên liệu ⇒ 403, odo không đổi', m3.ma === 403 && v().currentKm === 21000, m3)
    }
    {
        const { prisma } = taoPrisma({ vehicle: bang('vehicle', [{ id: 'v1' }], { deleteMany: Object.assign(new Error('fk'), { code: 'P2003' }) }) })
        const x = await goi(vehiclesRouter, 'delete', '/:id', prisma, { params: { id: 'v1' } })
        dung('xoá xe đã có chuyến ⇒ 400 hướng dẫn "Tạm dừng" (trước đây 500)', x.ma === 400 && /Tạm dừng/.test(x.than?.error || ''), x)
        const { prisma: p2 } = taoPrisma()
        const y = await goi(vehiclesRouter, 'delete', '/:id', p2, { params: { id: 'khong-co' } })
        dung('xoá xe không có ⇒ 404', y.ma === 404, y)
    }
    {
        // Tài xế tự cập nhật xe MÌNH phụ trách (thẻ «Phương tiện phụ trách» app Android): khoá vehicles.edit ở 8cc70f8
        // làm nút «Cập nhật» của tài xế 403 — app ≤ 1.0.58 còn "lưu" tại chỗ như thành công.
        const nguoi: NguoiDung[] = [...nguoiDung(),
            { id: 'tx', name: 'Phạm Tài Xế', role: 'driver', email: 'tx@x.vn', employeeStatus: 'active', branchId: null },
            { id: 'tx2', name: 'Tài Xế Khác', role: 'driver', email: 'tx2@x.vn', employeeStatus: 'active', branchId: null }]
        const xeTx = () => ({ id: 'v1', code: 'XE-001', name: 'Xe tải', licensePlate: '51C-123', type: 'truck', currentKm: 20000, lastOilChangeKm: 18000, inspectionExpiry: new Date('2027-03-01'), insuranceExpiry: new Date('2027-01-01'), notes: null, status: 'broken', branchId: null, assignedDriverId: 'tx', assignedDriverName: null, createdAt: new Date(0) })
        const xeTen = { ...xeTx(), id: 'v2', code: 'XE-002', assignedDriverId: 'id-bang-driver-cu', assignedDriverName: ' phạm tài xế ', status: 'in_use' }
        const { prisma } = taoPrisma({ vehicle: bang('vehicle', [xeTx(), xeTen]) }, nguoi)
        const v = (id: string) => (prisma.vehicle.rows as Dong[]).find((x) => x.id === id)!
        const thanApp = { name: 'Đổi tên', type: 'car', licensePlate: '99A-999', brand: null, model: null, year: null, color: null, currentKm: 20600, lastOilChangeKm: 20000, inspectionExpiry: '2027-06-01', insuranceExpiry: null, notes: 'phanh kêu', status: 'available' }
        const t1 = await goi(vehiclesRouter, 'put', '/:id', prisma, { ai: 'tx', params: { id: 'v1' }, body: thanApp })
        dung('tài xế sửa xe MÌNH (khớp id) ⇒ 200: km, km thay dầu, hạn, ghi chú, «Sẵn sàng»; tên / biển số / loại GIỮ',
            t1.ma === 200 && v('v1').currentKm === 20600 && v('v1').lastOilChangeKm === 20000 && iso(v('v1').inspectionExpiry) === new Date('2027-06-01').toISOString()
            && iso(v('v1').insuranceExpiry) === new Date('2027-01-01').toISOString() && v('v1').notes === 'phanh kêu' && v('v1').status === 'available'
            && v('v1').name === 'Xe tải' && v('v1').licensePlate === '51C-123' && v('v1').type === 'truck' && t1.than?.data?.status === 'available', { t1, xe: v('v1') })
        const t2 = await goi(vehiclesRouter, 'put', '/:id', prisma, { ai: 'tx', params: { id: 'v2' }, body: { ...thanApp, currentKm: 30000, status: 'in_use' } })
        dung('tài xế sửa xe gán theo TÊN (khác hoa thường, thừa cách) đang chạy chuyến ⇒ 200, km đổi, "in_use" gửi kèm thì giữ, không báo lỗi',
            t2.ma === 200 && v('v2').currentKm === 30000 && v('v2').status === 'in_use', { t2, xe: v('v2') })
        const t3 = await goi(vehiclesRouter, 'put', '/:id', prisma, { ai: 'tx', params: { id: 'v2' }, body: { status: 'inactive' } })
        dung('tài xế tự đặt «Tạm dừng» ⇒ 400 nói rõ, trạng thái không đổi', t3.ma === 400 && /Tài xế/.test(t3.than?.error || '') && v('v2').status === 'in_use', t3)
        const t4 = await goi(vehiclesRouter, 'put', '/:id', prisma, { ai: 'tx2', params: { id: 'v1' }, body: { currentKm: 1 } })
        dung('tài xế KHÁC sửa xe không phải của mình ⇒ 403, km không đổi', t4.ma === 403 && v('v1').currentKm === 20600, t4)
        const t5 = await goi(vehiclesRouter, 'put', '/:id', prisma, { ai: 'tx', params: { id: 'khong-co' }, body: { currentKm: 1 } })
        dung('tài xế sửa xe không có ⇒ 403 (không lộ xe có hay không)', t5.ma === 403, t5)
        const t6 = await goi(vehiclesRouter, 'put', '/:id', prisma, { ai: 'tx', params: { id: 'v1' }, body: { assignedDriverId: 'tx2', assignedDriverName: 'Tài Xế Khác', branchId: 'cn9' } })
        dung('tài xế đổi người phụ trách / chi nhánh ⇒ bỏ qua (xe vẫn của mình)', t6.ma === 200 && v('v1').assignedDriverId === 'tx' && v('v1').branchId === null, { t6, xe: v('v1') })
        const t7 = await goi(vehiclesRouter, 'put', '/:id', prisma, { ai: 'tn', params: { id: 'v1' }, body: { currentKm: 1 } })
        dung('thu ngân (không phụ trách xe) ⇒ vẫn 403', t7.ma === 403 && v('v1').currentKm === 20600, t7)
        const t8 = await goi(vehiclesRouter, 'put', '/:id', prisma, { ai: 'ql', params: { id: 'v2' }, body: { status: 'inactive', name: 'Xe tải 2' } })
        dung('quản lý (vehicles theo vai trò) vẫn sửa mọi trường', t8.ma === 200 && v('v2').status === 'inactive' && v('v2').name === 'Xe tải 2', t8)
    }

    // ══ GIÁM SÁT SALES ════════════════════════════════════════════════════════════════════════════════════
    nhom('Giám sát sales')
    /* Cả nhóm chạy với đồng hồ GHIM 06:30 giờ VN 03/12/2026: mọi mốc dưới đây tính lùi từ "bây giờ", còn /stats và bảng
     * xếp hạng lấy "hôm nay" theo giờ VN. Để giờ thật thì chạy lúc 00:00–00:45 giờ VN, check-in "45 phút trước" rơi sang
     * HÔM QUA ⇒ /stats đỏ oan (05/12/2026). Chọn 06:30 vì: lùi 45' (05:45) vẫn trong hôm nay; 'dem' lùi 10 giờ = 20:30
     * TỐI QUA ⇒ ca "đang hoạt động" lần nào cũng thử phiên qua nửa đêm; ngày UTC (02/12) khác ngày VN (03/12) ⇒ route
     * lỡ lấy ngày UTC thì /stats và bảng xếp hạng đỏ. */
    await voiDongHoGhim('2026-12-03T06:30:00+07:00', async () => {
        const { prisma, goiTho } = taoPrisma()
        const lan = prisma.salesCheckin.rows as Dong[]
        const gps = { latitude: 10.77, longitude: 106.7 }
        const c1 = await goi(salesRouter, 'post', '/checkin', prisma, { ai: 'tn', body: { ...gps, customerName: 'Tạp hoá Lan' } })
        dung('check-in ⇒ 201', c1.ma === 201 && lan.length === 1, c1)
        const c2 = await goi(salesRouter, 'post', '/checkin', prisma, { ai: 'tn', body: gps })
        dung('check-in CHỒNG khi đang mở phiên ⇒ 409 DANG_CHECK_IN (trước đây đếm giờ hai lần)', c2.ma === 409 && c2.than?.code === 'DANG_CHECK_IN' && lan.length === 1, c2)
        lan[0].createdAt = new Date(Date.now() - 45 * 60_000)
        const o1 = await goi(salesRouter, 'post', '/checkout', prisma, { ai: 'tn', body: gps })
        dung('check-out ⇒ 201, sessionDuration NẰM TRONG data (web + Android đọc ở đó) và giữ bản ngoài',
            o1.ma === 201 && o1.than?.data?.sessionDuration === 45 && o1.than?.sessionDuration === 45, o1.than)
        const o2 = await goi(salesRouter, 'post', '/checkout', prisma, { ai: 'tn', body: gps })
        dung('check-out khi không có phiên ⇒ 409 CHUA_CHECK_IN', o2.ma === 409 && o2.than?.code === 'CHUA_CHECK_IN', o2)
        lan.push({ id: 'cu', userId: 'an', type: 'checkin', latitude: 1, longitude: 1, createdAt: new Date(Date.now() - 17 * 3600_000) })
        const c3 = await goi(salesRouter, 'post', '/checkin', prisma, { ai: 'an', body: gps })
        dung('phiên quên check-out quá 16 giờ ⇒ không chặn check-in mới', c3.ma === 201, c3)
        const c4 = await goi(salesRouter, 'post', '/checkin', prisma, { ai: 'binh1', body: {} })
        dung('check-in thiếu GPS ⇒ 400', c4.ma === 400, c4)

        const q1 = await goi(salesRouter, 'get', '/', prisma, { ai: 'tn', query: { userId: 'tn' } })
        const q2 = await goi(salesRouter, 'get', '/', prisma, { ai: 'tn' })
        const q3 = await goi(salesRouter, 'get', '/active', prisma, { ai: 'tn' })
        const q4 = await goi(salesRouter, 'get', '/:userId/history', prisma, { ai: 'tn', params: { userId: 'tn' } })
        const q5 = await goi(salesRouter, 'get', '/:userId/history', prisma, { ai: 'tn', params: { userId: 'an' } })
        const q6 = await goi(salesRouter, 'get', '/', prisma, { ai: 'tn', query: { userId: 'an' } })
        const chiCuaMinh = (r: any) => r.ma === 200 && Array.isArray(r.than?.data) && r.than.data.every((x: any) => x.userId === 'tn')
        dung('thu ngân: lượt / lịch sử của MÌNH được; hỏi ĐÍCH DANH người khác ⇒ 403',
            q1.ma === 200 && q4.ma === 200 && q5.ma === 403 && q6.ma === 403, { q1: q1.ma, q4: q4.ma, q5: q5.ma, q6: q6.ma })
        dung('thu ngân gọi danh sách chung / "đang hoạt động" KHÔNG kèm userId (app Android ≤ 1.0.58) ⇒ 200, chỉ thấy của MÌNH (trước: 403 ⇒ app mất nút Check-out)',
            chiCuaMinh(q2) && q2.than.data.length > 0 && q3.ma === 200 && Array.isArray(q3.than?.data) && q3.than.data.every((x: any) => x.id === 'tn'),
            { q2: q2.than?.data?.map((x: any) => x.userId), q3: q3.than?.data?.map((x: any) => x.id) })

        const s = await goi(salesRouter, 'get', '/stats', prisma)
        const ten = new Set((s.than?.data?.uncheckedIn || []).map((x: any) => x.id))
        dung('/stats: đếm cả nhân viên vai trò staff + "sales" cũ; người đã check-in không nằm trong "chưa check-in"; bỏ người đã nghỉ',
            s.ma === 200 && s.than.data.totalEmployees === 6 && !ten.has('tn') && !ten.has('an') && ten.has('binh1') && ten.has('cu') && !ten.has('nghi'), s.than)
        const s2 = await goi(salesRouter, 'get', '/stats', prisma, { query: { date: 'hôm qua' } })
        dung('/stats ?date= sai dạng ⇒ 400', s2.ma === 400, s2)

        const b1 = await goi(salesRouter, 'get', '/leaderboard', prisma, { query: { days: '7' } })
        const moc = khoangNgayVN(congNgay(ngayVN(new Date()), -6)).gte
        dung('bảng xếp hạng 7 ngày = hôm nay + 6 ngày trước (giờ VN) — trước đây gom 8 ngày',
            b1.ma === 200 && iso(goiTho[0]?.[1]) === moc.toISOString(), { moc, tham: goiTho[0]?.[1] })
        await goi(salesRouter, 'get', '/leaderboard', prisma, { query: { days: '100000' } })
        dung('bảng xếp hạng: days kẹp ≤ 366', iso(goiTho[1]?.[1]) === khoangNgayVN(congNgay(ngayVN(new Date()), -365)).gte.toISOString(), goiTho[1]?.[1])
        const b2 = await goi(salesRouter, 'get', '/leaderboard', prisma, { ai: 'tn' })
        dung('bảng xếp hạng: thu ngân ⇒ 403', b2.ma === 403, b2)

        // "Đang hoạt động" = phiên mở theo luật 16 giờ, không cắt nửa đêm: 'dem' = 20:30 TỐI QUA, 'quen' = 10:30 tối qua
        // (đồng hồ ghim 06:30). Vẫn đặt SAU /stats: đổi mốc ghim muộn hơn thì các lượt này có thể rơi vào hôm nay.
        lan.push({ id: 'dem', userId: 'binh1', type: 'checkin', latitude: 1, longitude: 1, createdAt: new Date(Date.now() - 10 * 3600_000) })
        lan.push({ id: 'quen', userId: 'cu', type: 'checkin', latitude: 1, longitude: 1, createdAt: new Date(Date.now() - 20 * 3600_000) })
        const q7 = await goi(salesRouter, 'get', '/active', prisma)
        const dangLam = new Set((q7.than?.data || []).map((x: any) => x.id))
        dung('quản lý: "đang hoạt động" gồm người check-in 10 giờ trước chưa check-out (có thể là tối qua) + người vừa check-in; KHÔNG gồm người đã check-out / quên check-out quá 16 giờ',
            q7.ma === 200 && dangLam.has('binh1') && dangLam.has('an') && !dangLam.has('tn') && !dangLam.has('cu'), [...dangLam])
    })

    // ══ NHÂN VIÊN ═════════════════════════════════════════════════════════════════════════════════════════
    nhom('Nhân viên')
    {
        const vt = (v: string) => { const r = CreateEmployeeSchema.safeParse({ name: 'A', phone: '0909', role: v }); return r.success ? (r.data as any).role : 'LỖI' }
        dung('vai trò cũ của app Android: sales ⇒ staff, delivery / Shipper ⇒ driver, repairs ⇒ warranty',
            vt('sales') === 'staff' && vt('delivery') === 'driver' && vt('Shipper') === 'driver' && vt('repairs') === 'warranty' && vt('cashier') === 'cashier', [vt('sales'), vt('delivery'), vt('Shipper')])
        dung('vai trò lạ ⇒ zod chặn', vt('trùm') === 'LỖI')
        const thanNv = { name: 'An', phone: '0909', email: null, role: 'sales', salary: null, notes: null, branchId: null, password: null }
        const u = UpdateEmployeeSchema.safeParse(thanNv)
        dung('thân sửa nhân viên của Android qua zod (null khắp nơi) ⇒ hợp lệ', u.success, u)

        const { prisma } = taoPrisma({ transaction: bang('tx', [{ id: 't1', createdBy: 'binh1' }]) })
        const nv = prisma.user.rows as Dong[]
        const an = () => nv.find((x) => x.id === 'an')!
        const a1 = await goi(employeesRouter, 'post', '/', prisma, { ai: 'ql', body: { name: 'Mới', phone: '0911', role: 'admin' } })
        dung('quản lý TỰ TẠO tài khoản admin ⇒ 403 (trước đây leo quyền được)', a1.ma === 403 && nv.length === 9, a1)
        const a2 = await goi(employeesRouter, 'put', '/:id', prisma, { ai: 'ql', params: { id: 'an' }, body: thanNv })
        dung('quản lý lưu nhân viên từ Android ⇒ 200; GIỮ chi nhánh + email; vai trò sales ⇒ staff; lương trống ⇒ null',
            a2.ma === 200 && an().branchId === 'cn1' && an().email === 'an@x.vn' && an().role === 'staff' && an().salary === null, { a2, an: an() })
        const a3 = await goi(employeesRouter, 'put', '/:id', prisma, { ai: 'ql', params: { id: 'chu' }, body: { name: 'Đổi tên chủ' } })
        dung('quản lý sửa tài khoản admin ⇒ 403', a3.ma === 403, a3)
        const a4 = await goi(employeesRouter, 'put', '/:id', prisma, { params: { id: 'an' }, body: { email: 'tn@x.vn' } })
        dung('đổi sang email đã có người dùng ⇒ 400 (trước đây 500)', a4.ma === 400 && an().email === 'an@x.vn', a4)
        const a5 = await goi(employeesRouter, 'put', '/:id', prisma, { params: { id: 'chu' }, body: { employeeStatus: 'inactive' } })
        dung('tự cho mình nghỉ việc ⇒ 400', a5.ma === 400, a5)
        const a6 = await goi(employeesRouter, 'put', '/:id', prisma, { params: { id: 'an' }, body: { branchId: '' } })
        dung('gửi branchId "" ⇒ gỡ chi nhánh (chủ ý)', a6.ma === 200 && an().branchId === null, an())

        const t1 = await goi(employeesRouter, 'put', '/:id/toggle-status', prisma, { params: { id: 'chu' } })
        const t2 = await goi(employeesRouter, 'put', '/:id/toggle-status', prisma, { ai: 'ql', params: { id: 'chu' } })
        const t3 = await goi(employeesRouter, 'put', '/:id/toggle-status', prisma, { ai: 'ql', params: { id: 'an' } })
        dung('khoá tài khoản: tự khoá mình ⇒ 400; quản lý khoá admin ⇒ 403; quản lý khoá nhân viên ⇒ 200',
            t1.ma === 400 && t2.ma === 403 && t3.ma === 200 && an().employeeStatus === 'inactive', { t1: t1.ma, t2: t2.ma, t3: t3.ma })

        const x1 = await goi(employeesRouter, 'delete', '/:id', prisma, { params: { id: 'chu' } })
        dung('xoá chính mình ⇒ 400', x1.ma === 400, x1)
        const x2 = await goi(employeesRouter, 'delete', '/:id', prisma, { ai: 'he-thong', vaiTro: 'admin', params: { id: 'chu' } })
        dung('xoá admin CUỐI CÙNG ⇒ 400', x2.ma === 400 && /cuối cùng/.test(x2.than?.error || ''), x2)
        const x3 = await goi(employeesRouter, 'delete', '/:id', prisma, { params: { id: 'binh1' } })
        dung('xoá người đã lập phiếu ⇒ 400 tiếng Việt, gợi ý cho nghỉ việc', x3.ma === 400 && /cho nghỉ việc/.test(x3.than?.error || ''), x3)

        const l1 = await goi(employeesRouter, 'get', '/', prisma, { query: { department: 'sales', role: 'cashier' } })
        dung('lọc phòng Bán hàng + vai trò Thu ngân ⇒ GIAO (trước đây bỏ qua vai trò)', l1.ma === 200 && l1.than.data.every((x: any) => x.role === 'cashier') && l1.than.data.length === 2, l1.than)
        const l2 = await goi(employeesRouter, 'get', '/', prisma, { query: { department: 'sales' } })
        dung('phòng Bán hàng gồm cả vai trò "sales" cũ', l2.than?.data?.some((x: any) => x.id === 'cu'), l2.than)
        const l3 = await goi(employeesRouter, 'get', '/', prisma, { query: { department: 'office', role: 'cashier' } })
        dung('phòng Văn phòng + vai trò Thu ngân ⇒ rỗng', l3.than?.data?.length === 0, l3.than)
    }
    {
        const { prisma } = taoPrisma({}, [{ id: 'chu', name: 'Chủ', role: 'admin', email: 'c@x.vn' }, { id: 'an', name: 'An', role: 'staff', email: 'a@x.vn' }])
        prisma.user = bang('user', prisma.user.rows, { delete: Object.assign(new Error('fk'), { code: 'P2003' }) })
        const x = await goi(employeesRouter, 'delete', '/:id', prisma, { params: { id: 'an' } })
        dung('xoá nhân viên còn dữ liệu liên quan (khoá ngoại) ⇒ 400 (trước đây 500)', x.ma === 400 && /cho nghỉ việc/.test(x.than?.error || ''), x)
    }

    // ══ LƯƠNG ═════════════════════════════════════════════════════════════════════════════════════════════
    nhom('Lương (kế toán)')
    dung('ngày chi lương = ngày CUỐI tháng (không lùi 1 ngày theo múi giờ)',
        ngayCuoiKyLuong(2026, 12) === '2026-12-31' && ngayCuoiKyLuong(2026, 2) === '2026-02-28' && ngayCuoiKyLuong(2028, 2) === '2028-02-29' && ngayCuoiKyLuong(2026, 1) === '2026-01-31',
        [ngayCuoiKyLuong(2026, 12), ngayCuoiKyLuong(2026, 1)])
    {
        /* Kỳ lương kế toán là bảng lương CHUẨN (02/12/2026): bảng công ⇒ máy chủ tính ⇒ xác nhận ghi bút toán trích
         * lương + chép PayrollRecord ⇒ chi trả. Số liệu tổng hợp (không phải người thật). */
        const { prisma } = taoPrisma({
            payrollPeriod: bang('pp', [{ id: 'p1', month: 11, year: 2026, status: 'draft', totalGross: 0, totalDeductions: 0, totalNet: 0, createdAt: new Date(0) }]),
            employee: bang('employee', [
                { id: 'e1', code: 'NV-001', name: 'Nhân viên A', baseSalary: 30_000_000, dependents: 0, status: 'active' },
                { id: 'e2', code: 'NV-002', name: 'Nhân viên B', baseSalary: 8_000_000, dependents: 1, status: 'active' },
                { id: 'e3', code: 'NV-003', name: 'Đã nghỉ', baseSalary: 9_000_000, dependents: 0, status: 'inactive' },
                { id: 'e4', code: 'NV-004', name: 'Nhân viên D', baseSalary: 60_000_000, dependents: 0, status: 'active' },
            ]),
            expense: bang('expense', [
                { id: 'x1', category: 'salary', status: 'active', amount: 5_000_000, date: new Date('2026-11-15T03:00:00Z') },
                { id: 'x2', category: 'salary', status: 'cancelled', amount: 9_000_000, date: new Date('2026-11-16T03:00:00Z') },
                { id: 'x3', category: 'salary', status: 'active', amount: 7_000_000, date: new Date('2026-12-01T03:00:00Z') },
                { id: 'x4', category: 'rent', status: 'active', amount: 4_000_000, date: new Date('2026-11-10T03:00:00Z') },
            ]),
            // bảng «Tự sinh bút toán» (tax.ts /auto-journal) đọc thêm — để trống
            storeSettings: bang('ss'), importReceipt: bang('ir'), product: bang('product'), returnOrder: bang('ro'),
            onlineOrder: bang('oo'), fixedAsset: bang('fa'),
        })
        const ky = () => (prisma.payrollPeriod.rows as Dong[])[0]
        const dongNv = (id: string) => (prisma.payrollEntry.rows as Dong[]).find((r) => r.employeeId === id)
        const l0 = await goi(payrollRouter, 'get', '/periods', prisma, { ai: 'tn' })
        dung('thu ngân xem kỳ lương ⇒ 403 (trước đây mở cho mọi vai trò ở vài route)', l0.ma === 403, l0)
        const l1 = await goi(payrollRouter, 'get', '/periods', prisma, { ai: 'ql' })
        dung('quản lý (theo vai trò) xem kỳ lương ⇒ 200', l1.ma === 200, l1)

        const t1 = await goi(payrollRouter, 'post', '/periods/:id/calculate', prisma, { params: { id: 'p1' }, body: {} })
        dung('tính lương ⇒ kỳ chuyển "calculated" (trước đây kẹt "draft" ⇒ web không hiện nút Xác nhận), bỏ người đã nghỉ',
            t1.ma === 200 && ky().status === 'calculated' && t1.than?.data?.count === 3 && !dongNv('e3'), { ma: t1.ma, ky: ky(), loi: t1.than?.error })
        dung('mặc định: đủ công 26/26, vùng I — lưu vào kỳ', dongNv('e1')?.workDays === 26 && ky().standardDays === 26 && ky().vung === 1, { e1: dongNv('e1'), ky: ky() })
        const gd = dongNv('e4')
        // T11/2026: trần BHXH/BHYT = 20 × 2,53tr = 50,6tr (60tr VƯỢT); trần BHTN vùng I = 20 × 5,31tr = 106,2tr (chưa chạm)
        dung('lương 60tr: BHXH/BHYT trên TRẦN 50,6tr (8% = 4.048.000, 1,5% = 759.000; DN 17,5% = 8.855.000), BHTN trên lương thật 600.000',
            gd?.bhxhEmployee === 4_048_000 && gd.bhytEmployee === 759_000 && gd.bhtnEmployee === 600_000 && gd.bhxhEmployer === 8_855_000 && gd.bhtnEmployer === 600_000, gd)
        // 60tr − 5.407.000 BH − 15,5tr ⇒ tính thuế 39.093.000 ⇒ biểu 5 bậc 2026: 500.000 + 2.000.000 + 9.093.000 × 20%
        dung('thuế TNCN kỳ 2026 theo biểu 5 bậc: tính thuế 39.093.000 ⇒ 4.318.600 (biểu 7 bậc cũ ra 6.523.250)',
            gd?.assessableIncome === 39_093_000 && gd.pitAmount === 4_318_600 && gd.netSalary === 60_000_000 - 5_407_000 - 4_318_600, gd)

        const bc = await goi(payrollRouter, 'post', '/bang-cong', prisma, {
            body: { year: 2026, month: 11, rows: [{ employeeId: 'e1', workDays: 20, allowances: 1_000_000 }, { employeeId: 'e2', dependents: 2 }] },
        })
        const hoSoB = (prisma.employee.rows as Dong[]).find((r) => r.id === 'e2')
        dung('bảng công (POST /bang-cong) vào kỳ SẴN CÓ của tháng: ghi ngày công / phụ cấp; người phụ thuộc lưu vào HỒ SƠ nhân viên',
            bc.ma === 200 && (prisma.payrollPeriod.rows as Dong[]).length === 1 && dongNv('e1')?.workDays === 20 && dongNv('e1')?.allowances === 1_000_000
            && hoSoB?.dependents === 2 && dongNv('e2')?.dependents === 2 && dongNv('e2')?.dependentDeduction === 12_400_000,
            { bc: bc.than?.error, e1: dongNv('e1'), hoSoB })
        // 30tr × 20/26 = 23.076.923 + 1tr phụ cấp; BH trên lương HỢP ĐỒNG 30tr = 3.150.000; 20.926.923 − 15,5tr ⇒ 5.426.923 × 5%
        const a = dongNv('e1')
        dung('nghỉ 6 ngày: lương theo công 23.076.923 + phụ cấp ⇒ tổng 24.076.923; BH tính trên lương hợp đồng (3.150.000); TNCN 271.346',
            a?.grossSalary === 24_076_923 && a.totalInsuranceEmployee === 3_150_000 && a.pitAmount === 271_346 && a.netSalary === 24_076_923 - 3_150_000 - 271_346, a)

        const t2 = await goi(payrollRouter, 'post', '/periods/:id/calculate', prisma, { params: { id: 'p1' }, body: {} })
        dung('bấm «Tính lương» LẠI ở Lương kế toán ⇒ GIỮ ngày công / phụ cấp đã nhập (trước 02/12 mọi người về 26/26, 0 phụ cấp), không nhân đôi dòng',
            t2.ma === 200 && (prisma.payrollEntry.rows as Dong[]).length === 3 && dongNv('e1')?.workDays === 20 && dongNv('e1')?.allowances === 1_000_000 && dongNv('e2')?.dependents === 2,
            { loi: t2.than?.error, e1: dongNv('e1') })
        const t2b = await goi(payrollRouter, 'post', '/periods/:id/calculate', prisma, { params: { id: 'p1' }, body: { standardDays: 24 } })
        const t2c = await goi(payrollRouter, 'post', '/periods/:id/calculate', prisma, { params: { id: 'p1' }, body: {} })
        dung('ngày công chuẩn 26 → 24: người đủ công theo chuẩn mới (24), người đã nhập 20 ngày giữ 20; tính lại sau đó vẫn 24 (lưu ở kỳ)',
            t2b.ma === 200 && t2c.ma === 200 && ky().standardDays === 24 && dongNv('e2')?.workDays === 24 && dongNv('e1')?.workDays === 20 && dongNv('e1')?.baseSalary === 25_000_000,
            { ky: ky(), e1: dongNv('e1'), e2: dongNv('e2') })
        const ds = await goi(payrollRouter, 'get', '/periods/:id/entries', prisma, { params: { id: 'p1' } })
        dung('GET /periods/:id/entries trả kèm caiDat { ngày công chuẩn 24, vùng 1 } — trang bảng công điền lại ô nhập',
            ds.ma === 200 && ds.than?.data?.length === 3 && ds.than?.caiDat?.standardDays === 24 && ds.than?.caiDat?.vung === 1, ds.than?.caiDat)
        const sai = await Promise.all([
            goi(payrollRouter, 'post', '/periods/:id/calculate', prisma, { params: { id: 'p1' }, body: { standardDays: 40 } }),
            goi(payrollRouter, 'post', '/periods/:id/calculate', prisma, { params: { id: 'p1' }, body: { vung: 5 } }),
            goi(payrollRouter, 'post', '/bang-cong', prisma, { body: { year: 2026, month: 11, rows: [{ employeeId: 'e1', workDays: -1 }] } }),
            goi(payrollRouter, 'post', '/bang-cong', prisma, { body: { year: 2026, month: 11, rows: [{ employeeId: 'e3', workDays: 10 }] } }),
            goi(payrollRouter, 'post', '/bang-cong', prisma, { body: { year: 2026, month: 11, rows: [{ employeeId: 'e2', dependents: 1.5 }] } }),
            goi(payrollRouter, 'post', '/bang-cong', prisma, { body: { year: 2026, month: 13, rows: [] } }),
        ])
        dung('nhập sai (ngày chuẩn 40, vùng 5, ngày công âm, người đã nghỉ, NPT lẻ, tháng 13) ⇒ 400, kỳ giữ nguyên',
            sai.every((r) => r.ma === 400) && ky().standardDays === 24 && dongNv('e1')?.workDays === 20 && hoSoB?.dependents === 2, sai.map((r) => [r.ma, r.than?.error]))

        const l2 = await goi(payrollRouter, 'get', '/periods', prisma)
        const p = l2.than?.data?.[0]
        const dongs = prisma.payrollEntry.rows as Dong[]
        const tong = (f: string) => dongs.reduce((s, r) => s + (Number(r[f]) || 0), 0)
        dung('danh sách kỳ có số người / BH người LĐ / thuế TNCN / tổng chi phí (trước đây luôn 0)',
            p?.employeeCount === 3 && p.totalInsurance === tong('totalInsuranceEmployee') && p.totalCost === tong('grossSalary') + tong('totalInsuranceEmployer') && p.totalPit === tong('pitAmount'), p)

        const x0 = await goi(payrollRouter, 'post', '/periods/:id/confirm', prisma, { ai: 'tn', params: { id: 'p1' } })
        dung('thu ngân xác nhận kỳ lương ⇒ 403', x0.ma === 403 && ky().status === 'calculated', x0)
        const x1 = await goi(payrollRouter, 'post', '/periods/:id/confirm', prisma, { params: { id: 'p1' } })
        const butToan = () => prisma.journalEntry.rows as Dong[]
        const ref = (r: string) => butToan().find((e) => e.reference === `PAYROLL-2026-11-${r}`)
        dung('xác nhận ⇒ "confirmed" + 8 bút toán trích lương ngày 30/11: Nợ 6411/Có 334 = tổng thu nhập; BH DN Nợ 6411/Có 3383·3384·3386',
            x1.ma === 200 && ky().status === 'confirmed' && x1.than?.data?.butToan === 8 && butToan().length === 8
            && ref('LUONG')?.amount === tong('grossSalary') && ref('LUONG')?.debitAccount === '6411' && ref('LUONG')?.creditAccount === '334' && ref('LUONG')?.date === '2026-11-30'
            && ref('BHXH-DN')?.amount === tong('bhxhEmployer') && ref('BHXH-DN')?.debitAccount === '6411' && ref('BHXH-DN')?.creditAccount === '3383'
            && ref('BHYT-DN')?.creditAccount === '3384' && ref('BHTN-DN')?.creditAccount === '3386',
            { ma: x1.ma, loi: x1.than?.error, refs: butToan().map((e) => [e.reference, e.debitAccount, e.creditAccount, e.amount]) })
        dung('… BH trừ lương người LĐ Nợ 334/Có 3383·3384·3386, thuế TNCN khấu trừ Nợ 334/Có 3335',
            ref('BHXH-NV')?.amount === tong('bhxhEmployee') && ref('BHXH-NV')?.debitAccount === '334' && ref('BHXH-NV')?.creditAccount === '3383'
            && ref('BHYT-NV')?.creditAccount === '3384' && ref('BHTN-NV')?.creditAccount === '3386'
            && ref('TNCN')?.amount === tong('pitAmount') && ref('TNCN')?.debitAccount === '334' && ref('TNCN')?.creditAccount === '3335',
            { tncn: ref('TNCN'), bhxhNv: ref('BHXH-NV') })
        const chep = prisma.payrollRecord.rows as Dong[]
        const chepA = chep.find((r) => r.employeeId === 'e1')
        dung('xác nhận ⇒ chép 3 dòng sang bảng lương (PayrollRecord, ghi chú "ky-luong:p1") — quyết toán TNCN / sổ lương đọc ĐÚNG số của kỳ',
            chep.length === 3 && chep.every((r) => r.notes === 'ky-luong:p1' && r.status === 'pending' && r.year === 2026 && r.month === 11)
            && chepA?.actualDays === 20 && chepA.workdays === 24 && chepA.actualGross === dongNv('e1')?.grossSalary && chepA.pit === dongNv('e1')?.pitAmount
            && chepA.bhxh_er === dongNv('e1')?.bhxhEmployer && chepA.dependents === 0 && chep.find((r) => r.employeeId === 'e2')?.dependents === 2,
            chep)
        dung('tháng đã có phiếu chi loại «Lương» (bỏ phiếu huỷ, phiếu tháng khác, loại khác) ⇒ xác nhận kèm cảnh báo chi phí lương hai lần',
            typeof x1.than?.data?.canhBao === 'string' && /1 phiếu chi/.test(x1.than.data.canhBao) && /5\.000\.000/.test(x1.than.data.canhBao), x1.than?.data?.canhBao)

        const x2 = await goi(payrollRouter, 'post', '/periods/:id/confirm', prisma, { params: { id: 'p1' } })
        const t3 = await goi(payrollRouter, 'post', '/periods/:id/calculate', prisma, { params: { id: 'p1' }, body: {} })
        const bc2 = await goi(payrollRouter, 'post', '/bang-cong', prisma, { body: { year: 2026, month: 11, rows: [{ employeeId: 'e1', workDays: 26 }] } })
        dung('kỳ đã xác nhận: xác nhận lần hai 400, tính lại 400, bảng công 409 — không thêm bút toán, không đổi số',
            x2.ma === 400 && t3.ma === 400 && bc2.ma === 409 && butToan().length === 8 && dongNv('e1')?.workDays === 20, [x2.ma, t3.ma, bc2.ma])

        const cu = await goi(payrollRouter, 'post', '/', prisma, { body: { year: 2026, month: 11, records: [] } })
        dung('POST /api/payroll (trang cũ tự tính trên trình duyệt rồi ghi đè bảng lương 26/26, 0 NPT) ⇒ 410, chỉ đường sang bảng công',
            cu.ma === 410 && cu.than?.code === 'DA_CHUYEN_LUONG_KE_TOAN' && chep.length === 3, cu)
        chep.push({ id: 'cu1', employeeId: 'u-cu', employeeName: 'Dòng cũ', year: 2026, month: 11, status: 'pending', notes: null,
            grossSalary: 5_000_000, actualGross: 5_000_000, bhxh_er: 875_000, bhyt_er: 150_000, bhtn_er: 50_000, totalCost: 6_075_000 })
        chep.push({ id: 'cu0', employeeId: 'u-0', employeeName: 'Dòng 0đ', year: 2026, month: 11, status: 'pending', notes: null, grossSalary: 0, actualGross: 0 })
        const s1 = await goi(payrollRouter, 'put', '/:id/status', prisma, { params: { id: chepA?.id }, body: { status: 'paid' } })
        const s2 = await goi(payrollRouter, 'put', '/bulk-status', prisma, { body: { year: 2026, month: 11, status: 'paid' } })
        dung('dòng chép từ kỳ: đổi trạng thái lẻ ⇒ 409; «đánh dấu cả tháng» chỉ đụng dòng CŨ (ghi chú trống) — "đã trả" của dòng chép do kỳ quyết',
            s1.ma === 409 && s2.ma === 200 && s2.than?.count === 2 && chep.filter((r) => r.notes === 'ky-luong:p1').every((r) => r.status === 'pending') && chep.find((r) => r.id === 'cu1')?.status === 'paid',
            { s1: s1.ma, s2: s2.than, chep: chep.map((r) => [r.id, r.status]) })

        const aj = await goi(taxRouter, 'post', '/auto-journal', prisma, { query: { year: '2026', month: '11' } })
        const ghiLai = butToan().filter((e) => /^(PAY|BH)-e\d-/.test(String(e.reference || '')))
        const luongCu = butToan().find((e) => e.reference === 'PAY-u-cu-2026-11'), bhCu = butToan().find((e) => e.reference === 'BH-u-cu-2026-11')
        dung('«Tự sinh bút toán» (trang Thuế) BỎ dòng chép từ kỳ — chi phí lương đã ghi lúc xác nhận, không ghi lần hai',
            aj.ma === 200 && ghiLai.length === 0 && !!luongCu, { ma: aj.ma, loi: aj.than?.error, ghiLai })
        dung('… dòng bảng lương CŨ: Nợ 622/Có 334 = lương GỘP 5tr (trước đây totalCost 6.075.000 ⇒ BH doanh nghiệp vào sổ hai lần cùng dòng BH-) ; dòng 0đ không ghi',
            luongCu?.amount === 5_000_000 && luongCu.debitAccount === '622' && bhCu?.amount === 1_075_000 && !butToan().some((e) => e.reference === 'PAY-u-0-2026-11'),
            { luongCu, bhCu })

        const c1 = await goi(payrollRouter, 'post', '/periods/:id/pay', prisma, { params: { id: 'p1' } })
        const chi = ref('PAY')
        const so334 = butToan().filter((e) => String(e.reference || '').startsWith('PAYROLL-2026-11-'))
            .reduce((s, e) => s + (e.creditAccount === '334' ? e.amount : 0) - (e.debitAccount === '334' ? e.amount : 0), 0)
        dung('chi lương T11/2026 ⇒ Nợ 334/Có 112 ngày 2026-11-30 = tổng thực lĩnh; TK 334 của kỳ về ĐÚNG 0; dòng chép ⇒ "paid"',
            c1.ma === 200 && ky().status === 'paid' && chi?.date === '2026-11-30' && chi.amount === ky().totalNet && chi.amount === tong('netSalary')
            && chi.debitAccount === '334' && chi.creditAccount === '112' && so334 === 0
            && chep.filter((r) => r.notes === 'ky-luong:p1').every((r) => r.status === 'paid' && r.paidAt),
            { c1: c1.than?.error, chi, so334 })

        const b26 = await goi(payrollRouter, 'get', '/bieu-thue', prisma, { ai: 'tn', query: { nam: '2026', ky: '2026-07', vung: '2' } })
        const b25 = await goi(payrollRouter, 'get', '/bieu-thue', prisma, { ai: 'tn', query: { nam: '2025' } })
        dung('GET /bieu-thue (thu ngân xem được — chỉ là luật): 2026 = 5 bậc, trần BHXH T7/2026 50,6tr, BHTN vùng II 94,6tr; 2025 = 7 bậc',
            b26.ma === 200 && b26.than?.data?.soBac === 5 && b26.than.data.tran?.tranBhxhBhyt === 50_600_000 && b26.than.data.tran?.tranBhtn === 94_600_000
            && b25.ma === 200 && b25.than?.data?.soBac === 7 && b25.than.data.tran === null,
            { b26: b26.than?.data?.tran, b25: b25.than?.data?.soBac })
    }
    {
        const taoKy = (them: Record<string, any> = {}) => taoPrisma({
            payrollPeriod: bang('pp', [{ id: 'p2', month: 10, year: 2026, status: 'draft', totalGross: 0, totalDeductions: 0, totalNet: 0, createdAt: new Date(0) }]),
            employee: bang('employee', [{ id: 'e1', code: 'NV-001', name: 'Nhân viên A', baseSalary: 10_000_000, dependents: 0, status: 'active' }]),
            ...them,
        }).prisma
        const pk = taoKy({ periodLock: bang('pl', [{ id: 'l1', isActive: true, branchId: null, lockDate: '2026-10-31', periodType: 'month', createdAt: new Date(0) }]) })
        await goi(payrollRouter, 'post', '/periods/:id/calculate', pk, { params: { id: 'p2' }, body: {} })
        const k1 = await goi(payrollRouter, 'post', '/periods/:id/confirm', pk, { params: { id: 'p2' } })
        dung('đã khoá sổ tới 31/10 ⇒ xác nhận lương T10 bị chặn 423, kỳ vẫn "calculated", KHÔNG bút toán, không chép bảng lương',
            k1.ma === 423 && k1.than?.code === 'PERIOD_LOCKED' && pk.payrollPeriod.rows[0].status === 'calculated' && pk.journalEntry.rows.length === 0 && pk.payrollRecord.rows.length === 0, k1)
        const pt = taoKy()
        await goi(payrollRouter, 'post', '/periods/:id/calculate', pt, { params: { id: 'p2' }, body: {} })
        pt.payrollPeriod.updateMany = async () => ({ count: 0 })   // nơi khác vừa giành kỳ xong
        const k2 = await goi(payrollRouter, 'post', '/periods/:id/confirm', pt, { params: { id: 'p2' } })
        dung('hai lần bấm Xác nhận cùng lúc: lần thua giành kỳ ⇒ 409, không ghi bút toán thứ hai, không chép bảng lương',
            k2.ma === 409 && pt.journalEntry.rows.length === 0 && pt.payrollRecord.rows.length === 0, k2)
    }

    // ══ THUẾ — phần lương ════════════════════════════════════════════════════════════════════════════════
    nhom('Kế toán lương / quyết toán TNCN')
    {
        const { prisma } = taoPrisma()
        const kq = await Promise.all([
            goi(taxRouter, 'get', '/payroll-accounting', prisma, { ai: 'tn' }),
            goi(taxRouter, 'get', '/pit-settlement', prisma, { ai: 'tn' }),
            goi(taxRouter, 'get', '/pit-settlement/calculate', prisma, { ai: 'tn' }),
            goi(taxRouter, 'get', '/pit-settlement/:year/employees', prisma, { ai: 'tn', params: { year: '2026' } }),
            goi(taxRouter, 'post', '/pit-settlement', prisma, { ai: 'tn', body: {} }),
        ])
        dung('thu ngân: bảng lương kế toán + quyết toán TNCN (lương từng người) ⇒ 403 cả năm route', kq.every((r) => r.ma === 403), kq.map((r) => r.ma))
    }

    console.log(`\n${tong - loi}/${tong} ca đạt`)
    process.exit(loi ? 1 : 0)
}

main().catch((e) => {
    console.error(e)
    process.exit(1)
})
