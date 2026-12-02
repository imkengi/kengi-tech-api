/**
 * Bộ soát LỊCH THANH TOÁN CHO NHÀ CUNG CẤP — kengi.vn/lich-thanh-toan (02/12/2026).
 *   npx tsx scripts/check-lich-thanh-toan.ts
 *
 * Canh:
 *  - Luật dựng lịch (lib/lichThanhToanNcc): quá hạn / trong 30 ngày / sau 30 ngày / chưa hẹn theo NGÀY VN (dueDate lưu
 *    hai kiểu), hạn suy từ điều khoản NCC, trả một phần, phiếu "chưa trả" mà hết nợ không lên trang, biên 30 ngày.
 *  - CÙNG SỐ với trang Hạn thanh toán của chủ shop (GET /import-receipts/payment-due) trên cùng dữ liệu.
 *  - Trang công khai /xem: mã đúng mới xem được; sai / thu hồi / đổi mã / NCC xoá / cửa hàng ngừng ⇒ CÙNG một câu 404;
 *    không lộ id nội bộ, mã bí mật, ghi chú; đếm lượt xem (xem thử của chủ shop không đếm); đọc hỏng ⇒ 500, không "0 đồng".
 *  - Phần chủ shop: bật hai lần không đẻ hai liên kết, đổi mã giết mã cũ, thu hồi rồi bật lại ra mã MỚI, quyền
 *    suppliers.edit, bảng chưa migrate ⇒ 503 rõ ràng, phiên lệch cửa hàng ⇒ không phát mã.
 *
 * Không DB: module lib/prisma được thay bằng CSDL giả TRƯỚC khi nạp router; chạy handler THẬT.
 */
import Module from 'module'
import {
    dungLichThanhToan, tachMaChiaSe, ghepMaChiaSe, taoBiMat, soNgayGiua, SO_NGAY_LICH, TRAN_PHIEU_LICH,
} from '../src/lib/lichThanhToanNcc'
import { ngayVN } from '../src/lib/vnTime'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}
const nhom = (ten: string) => console.log(`\n── ${ten}`)
const NGAY = 86_400_000

// ─── CSDL giả ─────────────────────────────────────────────────────────────────────────────────────────────
type Dong = Record<string, any>
const giaTri = (v: any) => (v instanceof Date ? v.getTime() : v)
const soMoc = (v: any) => (v instanceof Date ? v.getTime() : typeof v === 'string' ? Date.parse(v) : v)
function khopDieuKien(v: any, dk: any): boolean {
    if (dk === null) return v === null || v === undefined
    if (dk instanceof Date) return soMoc(v) === dk.getTime()
    if (typeof dk === 'object') {
        if ('in' in dk) return dk.in.includes(v)
        if ('notIn' in dk) return !dk.notIn.includes(v)
        if ('not' in dk) return dk.not === null ? v !== null && v !== undefined : v !== dk.not
        const x = soMoc(v)
        if (dk.gte !== undefined && !(x >= soMoc(dk.gte))) return false
        if (dk.lt !== undefined && !(x < soMoc(dk.lt))) return false
        return true
    }
    return v === dk
}
const khop = (r: Dong, where: any) => Object.entries(where || {}).every(([k, dk]) => khopDieuKien(r[k], dk))
function sapXep(ds: Dong[], orderBy: any): Dong[] {
    if (!orderBy) return ds
    const tieuChi = Array.isArray(orderBy) ? orderBy : [orderBy]
    return [...ds].sort((a, b) => {
        for (const tc of tieuChi) {
            const [k, huong] = Object.entries(tc)[0] as [string, string]
            const x = giaTri(a[k]), y = giaTri(b[k])
            if (x === y) continue
            if (x === null || x === undefined) return 1
            if (y === null || y === undefined) return -1
            return (x < y ? -1 : 1) * (huong === 'desc' ? -1 : 1)
        }
        return 0
    })
}
const chon = (r: Dong, select?: any) =>
    select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, r[k]])) : { ...r }

let soThuTu = 0
const loiP2021 = () => Object.assign(new Error('The table `store_thu.LienKetLichNcc` does not exist in the current database.'), { code: 'P2021' })
function bang(ten: string, rows: Dong[] = [], tuyChon: { duyNhat?: string[]; hongDoc?: () => boolean } = {}) {
    const moi = (data: any) => ({ id: `${ten}-${++soThuTu}`, createdAt: new Date(), updatedAt: new Date(), ...data })
    const trung = (r: Dong, bo?: Dong) => (tuyChon.duyNhat || []).some(k => r[k] !== undefined && r[k] !== null && rows.some(x => x !== bo && x[k] === r[k]))
    const ghiGiaTri = (r: Dong, data: Dong) => {
        for (const [k, v] of Object.entries(data)) {
            if (v && typeof v === 'object' && 'increment' in (v as any)) r[k] = (Number(r[k]) || 0) + (v as any).increment
            else r[k] = v
        }
    }
    const doc = () => { if (tuyChon.hongDoc?.()) throw new Error(`đọc ${ten} hỏng (giả)`) }
    return {
        rows,
        findMany: async (a: any = {}) => {
            doc()
            let ds = sapXep(rows.filter((r) => khop(r, a.where)), a.orderBy)
            if (a.take) ds = ds.slice(0, a.take)
            return ds.map((r) => chon(r, a.select))
        },
        findFirst: async (a: any = {}) => { doc(); const r = sapXep(rows.filter((x) => khop(x, a.where)), a.orderBy)[0]; return r ? chon(r, a.select) : null },
        findUnique: async (a: any) => { doc(); const r = rows.find((x) => khop(x, a.where)); return r ? chon(r, a.select) : null },
        create: async (a: any) => {
            const r = moi({})
            ghiGiaTri(r, a.data)
            if (trung(r)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
            rows.push(r)
            return chon(r, a.select)
        },
        update: async (a: any) => {
            const r = rows.find((x) => khop(x, a.where))
            if (!r) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' })
            const thu = { ...r }
            ghiGiaTri(thu, a.data)
            if (trung(thu, r)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
            Object.assign(r, thu, { updatedAt: new Date() })
            return chon(r, a.select)
        },
    }
}
const bangChuaMigrate = () => {
    const nem = async () => { throw loiP2021() }
    return { rows: [], findMany: nem, findFirst: nem, findUnique: nem, create: nem, update: nem }
}

// Registry + cửa hàng giả
const REG = {
    store: [
        { id: 'cuahang1', code: 'THU', name: 'Tên đăng ký', schema: 'store_thu', status: 'active' },
        { id: 'cuahang2', code: 'NGUNG', name: 'Cửa hàng ngừng', schema: 'store_ngung', status: 'suspended' },
        { id: 'cuahang3', code: 'MIGRATE', name: 'Chưa migrate', schema: 'store_cu', status: 'active' },
    ] as Dong[],
}
const registryGia: any = { store: bang('store', REG.store) }
const cuaHangGia = new Map<string, any>()
const getStorePrismaGia = (schema: string) => {
    const p = cuaHangGia.get(schema)
    if (!p) throw new Error(`getStorePrisma lạ: ${schema}`)
    return p
}
function caiModuleGia(duong: string, xuat: Record<string, unknown>) {
    const ten = require.resolve(duong)
    const m: any = new (Module as any)(ten, module)
    m.filename = ten
    m.loaded = true
    m.exports = xuat
    ;(require.cache as any)[ten] = m
}
process.env.DATABASE_URL = 'postgresql://khong-dung-db@127.0.0.1:9/khong' // phòng hờ: bộ soát không bao giờ chạm CSDL thật
caiModuleGia('../src/lib/prisma', {
    __esModule: true,
    default: registryGia,
    registryPrisma: registryGia,
    getStorePrisma: getStorePrismaGia,
    branchIdToSchema: (id: string) => `branch_${id}`,
    storeCodeToSchema: (id: string) => `branch_${id}`,
    laLoiMatKetNoi: () => false,
    giuClient: async (f: () => unknown) => f(),
})
// eslint-disable-next-line @typescript-eslint/no-var-requires
const router: any = require('../src/routes/lichThanhToan').default
// eslint-disable-next-line @typescript-eslint/no-var-requires
const importReceiptsRouter: any = require('../src/routes/importReceipts').default
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { authMiddleware } = require('../src/middleware/auth')

let docPhieuHong = false
function taoCuaHang(schema: string, phieu: Dong[], ncc: Dong[], lienKet: any = null) {
    const p: any = {
        supplier: bang('ncc', ncc),
        importReceipt: bang('phieu', phieu, { hongDoc: () => docPhieuHong }),
        lienKetLichNcc: lienKet || bang('lk', [], { duyNhat: ['supplierId', 'biMat'] }),
        storeSettings: bang('cai', [{ id: 'default', name: 'Cửa Hàng Thử Nghiệm', phone: '0900000000' }]),
        auditLog: bang('nhatky'),
        user: bang('user', [
            { id: 'chu', name: 'Chủ Tiệm', role: 'admin', email: 'chu@x.vn', permissions: null },
            { id: 'ql', name: 'Quản Lý', role: 'manager', email: 'ql@x.vn', permissions: null },
            { id: 'tn', name: 'Thu Ngân', role: 'cashier', email: 'tn@x.vn', permissions: null },
            { id: 'xemhan', name: 'Chỉ Xem Hạn', role: 'staff', email: 'xh@x.vn', permissions: JSON.stringify(['payment_due.view']) },
            { id: 'suancc', name: 'Sửa NCC', role: 'staff', email: 'sn@x.vn', permissions: JSON.stringify(['suppliers.edit']) },
        ]),
    }
    cuaHangGia.set(schema, p)
    return p
}

const cacBuoc = (r: any, method: string, duong: string): Function[] =>
    r.stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []
const resGia = () => ({
    ma: 200, than: null as any, dau: {} as Record<string, string>,
    status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this }, set(k: string, v: string) { this.dau[k] = v; return this },
})
/** Gọi route: bỏ authMiddleware (gắn sẵn req.user), CHẠY quyền thật. `chiHandler` = chỉ handler cuối (bỏ giới hạn lượt). */
async function goi(r: any, method: string, duong: string, prisma: any, o: { ai?: string; params?: any; query?: any; body?: any; schemaPhien?: string; storeId?: string; chiHandler?: boolean } = {}) {
    const buoc = cacBuoc(r, method, duong)
    if (!buoc.length) throw new Error(`không thấy route ${method} ${duong}`)
    const ai = prisma?.user?.rows.find((u: any) => u.id === (o.ai || 'chu'))
    const req: any = {
        params: o.params || {}, query: o.query || {}, body: o.body, headers: {}, method: method.toUpperCase(), ip: '203.0.113.9',
        storePrisma: prisma,
        user: { userId: o.ai || 'chu', email: ai?.email, role: ai?.role || 'admin', storeId: o.storeId ?? 'cuahang1', branchSchema: o.schemaPhien ?? 'store_thu', storeSchema: o.schemaPhien ?? 'store_thu', isMainBranch: true },
    }
    const res = resGia()
    const chay = o.chiHandler ? [buoc[buoc.length - 1]] : buoc[0] === authMiddleware ? buoc.slice(1) : buoc
    for (const b of chay) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }
    return { ma: res.ma, than: res.than, dau: res.dau }
}
const xem = (ma: unknown, xemTruoc = false) => goi(router, 'post', '/xem', null, { body: xemTruoc ? { ma, xemTruoc } : { ma }, chiHandler: true })

async function main() {
    // ═══ 1. LUẬT DỰNG LỊCH (hàm thuần) ═══════════════════════════════════════════════════════════════════════
    nhom('Dựng lịch — ngày VN, nhóm, hạn suy, trả một phần')
    const HOM_NAY = new Date('2026-12-02T03:00:00Z')   // 10:00 sáng 02/12 giờ VN
    const NET30 = { paymentTerms: null, paymentTermType: 'net', paymentTermDays: 30 }
    const ph = (code: string, x: Dong) => ({ code, totalCost: 1_000_000, paidAmount: 0, paymentStatus: 'unpaid', createdAt: new Date('2026-11-01T03:00:00Z'), ...x })
    const L = dungLichThanhToan([
        ph('PN-A', { dueDate: new Date('2026-11-20T00:00:00Z') }),                    // hạn lưu nửa đêm UTC ⇒ ngày 20/11
        ph('PN-B', { dueDate: new Date('2026-12-01T17:00:00Z') }),                    // hạn lưu nửa đêm VN ⇒ ngày 02/12 = HÔM NAY
        ph('PN-C', { transactionDate: new Date('2026-11-15T10:00:00Z') }),            // không ghi hạn ⇒ suy net 30 ⇒ 15/12
        ph('PN-D', { dueDate: new Date('2027-01-01T00:00:00Z'), vatInvoiceNo: ' 0001234 ' }), // đúng biên ngày thứ 30
        ph('PN-E', { dueDate: new Date('2027-01-02T00:00:00Z') }),                    // qua biên ⇒ sau kỳ
        ph('PN-F', { dueDate: new Date('2026-12-10T00:00:00Z'), totalCost: 1_000_000, paidAmount: 400_000, paymentStatus: 'partial', paymentTerm: 'Hẹn 10/12' }),
        ph('PN-G', { dueDate: new Date('2026-12-10T00:00:00Z'), paidAmount: 1_000_000 }), // ghi "chưa trả" mà đã đủ ⇒ không lên
        ph('PN-H', { dueDate: new Date('2026-11-20T09:00:00Z') }),                    // cùng ngày hạn với PN-A ⇒ chung một ngày
    ], NET30, HOM_NAY)
    const tim = (ma: string) => [...L.ngay.flatMap(n => n.phieu), ...L.chuaHen].find(x => x.ma === ma)
    dung('hôm nay / đến ngày theo giờ VN', L.homNay === '2026-12-02' && L.denNgay === '2027-01-01' && L.soNgayLich === SO_NGAY_LICH, [L.homNay, L.denNgay])
    dung('hạn lưu nửa đêm UTC ⇒ đúng ngày, quá hạn 12 ngày', tim('PN-A')?.han === '2026-11-20' && tim('PN-A')?.nhom === 'qua-han' && tim('PN-A')?.soNgay === -12, tim('PN-A'))
    dung('hạn lưu nửa đêm VN ⇒ đúng ngày, đến hạn HÔM NAY (trong kỳ, 0 ngày)', tim('PN-B')?.han === '2026-12-02' && tim('PN-B')?.nhom === 'trong-ky' && tim('PN-B')?.soNgay === 0, tim('PN-B'))
    dung('không ghi hạn ⇒ suy từ điều khoản NCC theo NGÀY CHỨNG TỪ, ghi rõ hạn suy + nhãn điều khoản',
        tim('PN-C')?.han === '2026-12-15' && tim('PN-C')?.hanSuy === true && tim('PN-C')?.dieuKhoan === 'Sau 30 ngày' && tim('PN-C')?.ngayNhap === '2026-11-15', tim('PN-C'))
    dung('đúng ngày thứ 30 vẫn trong kỳ; số HĐ được cắt khoảng trắng', tim('PN-D')?.nhom === 'trong-ky' && tim('PN-D')?.soHoaDon === '0001234', tim('PN-D'))
    dung('qua biên 30 ngày ⇒ KHÔNG liệt kê, chỉ vào tổng sau kỳ (kèm ngày gần nhất)', !tim('PN-E') && L.tomTat.sauKy.so === 1 && L.tomTat.sauKy.tien === 1_000_000 && L.tomTat.sauKy.ganNhat === '2027-01-02', L.tomTat.sauKy)
    dung('trả một phần ⇒ còn lại 600k, đã trả 400k, giữ điều khoản ghi trên phiếu', tim('PN-F')?.conLai === 600_000 && tim('PN-F')?.daTra === 400_000 && tim('PN-F')?.dieuKhoan === 'Hẹn 10/12' && tim('PN-F')?.hanSuy === false, tim('PN-F'))
    dung('phiếu ghi "chưa trả" mà đã đủ tiền ⇒ không lên trang, đếm riêng', !tim('PN-G') && L.tomTat.boQuaDaHet === 1, L.tomTat.boQuaDaHet)
    const ngay20 = L.ngay.find(n => n.ngay === '2026-11-20')
    dung('hai phiếu cùng ngày hạn ⇒ gom một ngày, cộng tiền', ngay20?.phieu.length === 2 && ngay20?.tien === 2_000_000, ngay20)
    dung('ngày xếp tăng dần, quá hạn đứng trước', L.ngay.map(n => n.ngay).join(',') === '2026-11-20,2026-12-02,2026-12-10,2026-12-15,2027-01-01', L.ngay.map(n => n.ngay))
    dung('tóm tắt khớp từng nhóm', L.tomTat.quaHan.so === 2 && L.tomTat.quaHan.tien === 2_000_000 && L.tomTat.trongKy.so === 4 && L.tomTat.trongKy.tien === 3_600_000
        && L.tomTat.chuaHen.so === 0 && L.tomTat.soPhieu === 7 && L.tomTat.tongConLai === 6_600_000, L.tomTat)
    dung('tổng = Σ nhóm (không rơi đồng nào)', L.tomTat.tongConLai === L.tomTat.quaHan.tien + L.tomTat.trongKy.tien + L.tomTat.sauKy.tien + L.tomTat.chuaHen.tien)
    dung('dòng phiếu KHÔNG mang id nội bộ', L.ngay.every(n => n.phieu.every(x => !('id' in x))))

    nhom('Dựng lịch — NCC chưa đặt điều khoản, biên nửa đêm VN')
    const K = dungLichThanhToan([ph('PN-1', { createdAt: new Date('2026-11-05T03:00:00Z') }), ph('PN-2', { createdAt: new Date('2026-10-05T03:00:00Z') })], null, HOM_NAY)
    dung('không điều khoản, phiếu không hạn ⇒ CHƯA HẸN (không bịa hạn), xếp theo ngày nhập',
        K.chuaHen.map(x => x.ma).join(',') === 'PN-2,PN-1' && K.chuaHen.every(x => x.han === null && x.soNgay === null && !x.hanSuy) && K.ngay.length === 0 && !K.coDieuKhoan && K.dieuKhoan === null, K)
    const truocNuaDem = dungLichThanhToan([ph('PN-X', { dueDate: new Date('2026-12-02T00:00:00Z') })], null, new Date('2026-12-02T16:59:59Z'))
    const sauNuaDem = dungLichThanhToan([ph('PN-X', { dueDate: new Date('2026-12-02T00:00:00Z') })], null, new Date('2026-12-02T17:00:00Z'))
    dung('23:59:59 giờ VN ngày hạn ⇒ vẫn "hôm nay"', truocNuaDem.ngay[0]?.phieu[0]?.nhom === 'trong-ky' && truocNuaDem.ngay[0]?.soNgay === 0, truocNuaDem.ngay)
    dung('00:00 giờ VN hôm sau ⇒ quá hạn 1 ngày', sauNuaDem.ngay[0]?.phieu[0]?.nhom === 'qua-han' && sauNuaDem.ngay[0]?.soNgay === -1, sauNuaDem.ngay)
    const eom = dungLichThanhToan([ph('PN-E1', { transactionDate: new Date('2026-11-20T18:30:00Z') })], { paymentTermType: 'eom', paymentTermMonthOffset: 0 }, HOM_NAY)
    dung('ngày chứng từ 01:30 sáng 21/11 giờ VN, điều khoản cuối tháng ⇒ hạn 30/11 (quá hạn)', eom.ngay[0]?.ngay === '2026-11-30' && eom.ngay[0]?.phieu[0]?.ngayNhap === '2026-11-21', eom.ngay)
    dung('soNgayGiua đếm ngày lịch', soNgayGiua('2026-12-31', '2027-01-01') === 1 && soNgayGiua('2026-12-02', '2026-11-20') === -12)

    nhom('Mã chia sẻ')
    const bm = taoBiMat()
    dung('bí mật 24 ký tự base64url', /^[A-Za-z0-9_-]{24}$/.test(bm), bm)
    dung('1.000 lần tạo không trùng', new Set(Array.from({ length: 1000 }, taoBiMat)).size === 1000)
    const ma = ghepMaChiaSe('cuahang1', bm)
    dung('tách lại đúng (kể cả có # đầu, khoảng trắng)', JSON.stringify(tachMaChiaSe(ma)) === JSON.stringify({ storeId: 'cuahang1', biMat: bm }) && tachMaChiaSe(`  #${ma} `)?.biMat === bm)
    dung('sai dạng ⇒ null', [null, 123, '', 'khongcodaucham', `cuahang1.${'a'.repeat(10)}`, `cua.hang.${bm}`, `cuahang1.${bm}x/`, `${'a'.repeat(100)}.${bm}`].every(x => tachMaChiaSe(x) === null))

    // ═══ 2. ROUTE CHỦ SHOP + TRANG CÔNG KHAI ══════════════════════════════════════════════════════════════════
    const now = Date.now()
    const ngayCach = (n: number) => new Date(now + n * NGAY)
    const phieuThat: Dong[] = [
        { id: 'r1', code: 'PN000001', supplierId: 'ncc1', status: 'completed', paymentStatus: 'unpaid', totalCost: 5_000_000, paidAmount: 0, dueDate: ngayCach(-5), createdAt: ngayCach(-40), note: 'GHI-CHU-NOI-BO', userName: 'Người Nhập Kín', vatInvoiceNo: '00042' },
        { id: 'r2', code: 'PN000002', supplierId: 'ncc1', status: 'completed', paymentStatus: 'partial', totalCost: 3_000_000, paidAmount: 1_000_000, dueDate: ngayCach(10), createdAt: ngayCach(-20) },
        { id: 'r3', code: 'PN000003', supplierId: 'ncc1', status: 'completed', paymentStatus: 'unpaid', totalCost: 2_000_000, paidAmount: 0, dueDate: ngayCach(45), createdAt: ngayCach(-2) },
        { id: 'r4', code: 'PN000004', supplierId: 'ncc1', status: 'completed', paymentStatus: 'unpaid', totalCost: 1_500_000, paidAmount: 0, dueDate: null, transactionDate: ngayCach(-12), createdAt: ngayCach(-12) },
        { id: 'r5', code: 'PN000005', supplierId: 'ncc1', status: 'draft', paymentStatus: 'unpaid', totalCost: 9_000_000, paidAmount: 0, dueDate: ngayCach(3), createdAt: ngayCach(-1) },     // nháp ⇒ không phải nợ
        { id: 'r6', code: 'PN000006', supplierId: 'ncc1', status: 'completed', paymentStatus: 'paid', totalCost: 7_000_000, paidAmount: 7_000_000, dueDate: ngayCach(3), createdAt: ngayCach(-1) },
        { id: 'r7', code: 'PN000007', supplierId: 'ncc1', status: 'cancelled', paymentStatus: 'unpaid', totalCost: 4_000_000, paidAmount: 0, dueDate: ngayCach(3), createdAt: ngayCach(-1) },
        { id: 'r8', code: 'PN000008', supplierId: 'ncc2', status: 'completed', paymentStatus: 'unpaid', totalCost: 8_000_000, paidAmount: 0, dueDate: ngayCach(4), createdAt: ngayCach(-1) },   // NCC KHÁC
        { id: 'r9', code: 'PN000009', supplierId: 'ncc3', status: 'completed', paymentStatus: 'unpaid', totalCost: 1_000_000, paidAmount: 0, dueDate: null, createdAt: ngayCach(-3) },
    ]
    const nccThat: Dong[] = [
        { id: 'ncc1', code: 'NCC001', name: 'Công ty Cung Ứng Một', payable: 0, paymentTerms: null, paymentTermType: 'net', paymentTermDays: 15, bankAccountNo: 'STK-KIN-999' },
        { id: 'ncc2', code: 'NCC002', name: 'Nhà Cung Cấp Hai', payable: 0 },
        { id: 'ncc3', code: 'NCC003', name: 'NCC Ba', payable: 0 },
    ]
    const P = taoCuaHang('store_thu', phieuThat, nccThat)
    taoCuaHang('store_ngung', [], [])
    taoCuaHang('store_cu', [], [{ id: 'ncc1', code: 'X', name: 'X' }], bangChuaMigrate())

    nhom('Cùng số với trang Hạn thanh toán của chủ shop')
    const hanTT = await goi(importReceiptsRouter, 'get', '/payment-due', P, { query: { supplierId: 'ncc1' } })
    const xt0 = await goi(router, 'get', '/lien-ket/:supplierId', P, { params: { supplierId: 'ncc1' } })
    const lich0 = xt0.than?.data?.xemTruoc
    dung('xem trước của chủ shop: 200, chưa có liên kết', xt0.ma === 200 && xt0.than?.data?.lienKet === null && !!lich0, xt0.than)
    const itemsHT: any[] = hanTT.than?.data?.items || []
    dung('trang Hạn thanh toán đọc được (đối chứng)', hanTT.ma === 200 && itemsHT.length > 0, hanTT.than)
    dung('cùng số phiếu còn nợ', itemsHT.length === lich0?.tomTat?.soPhieu, [itemsHT.length, lich0?.tomTat?.soPhieu])
    dung('cùng tổng còn nợ', hanTT.than?.data?.tomTat?.tongConLai === lich0?.tomTat?.tongConLai, [hanTT.than?.data?.tomTat?.tongConLai, lich0?.tomTat?.tongConLai])
    dung('cùng số phiếu quá hạn / chưa có hạn', hanTT.than?.data?.tomTat?.quaHan?.so === lich0?.tomTat?.quaHan?.so && hanTT.than?.data?.tomTat?.khongHan?.so === lich0?.tomTat?.chuaHen?.so,
        [hanTT.than?.data?.tomTat, lich0?.tomTat])
    const dongLich: any[] = [...(lich0?.ngay || []).flatMap((n: any) => n.phieu), ...(lich0?.chuaHen || [])]
    const lechPhieu = itemsHT.filter(it => {
        const d = dongLich.find(x => x.ma === it.code)
        const hanHT = it.dueDate ? ngayVN(new Date(it.dueDate)) : null
        if (!d) return !(hanHT && hanHT > lich0.denNgay)     // không liệt kê ⇒ phải là phiếu sau kỳ
        return d.conLai !== it.conLai || d.han !== hanHT || d.hanSuy !== it.hanSuy
    })
    dung('từng phiếu: cùng còn lại, cùng ngày hạn, cùng cờ hạn suy', lechPhieu.length === 0, lechPhieu.map(x => x.code))
    dung('hạn suy từ điều khoản NCC (net 15) cho phiếu không ghi hạn', dongLich.find(x => x.ma === 'PN000004')?.hanSuy === true && dongLich.find(x => x.ma === 'PN000004')?.han === ngayVN(ngayCach(3)), dongLich.find(x => x.ma === 'PN000004'))
    dung('nháp / đã trả / huỷ / NCC khác KHÔNG lên lịch', !['PN000005', 'PN000006', 'PN000007', 'PN000008'].some(m => dongLich.some(x => x.ma === m)))

    nhom('Bật / đổi / thu hồi liên kết')
    const b1 = await goi(router, 'post', '/lien-ket/:supplierId', P, { params: { supplierId: 'ncc1' } })
    const ma1: string = b1.than?.data?.lienKet?.ma
    dung('bật: mã = <Store.id>.<bí mật>, đang mở, mới', b1.ma === 200 && b1.than?.data?.moi === true && b1.than?.data?.lienKet?.dangMo === true && /^cuahang1\.[A-Za-z0-9_-]{24}$/.test(ma1 || ''), b1.than)
    dung('ghi người bật (tên lấy từ bảng người dùng)', b1.than?.data?.lienKet?.nguoiMo === 'Chủ Tiệm', b1.than?.data?.lienKet)
    const b2 = await goi(router, 'post', '/lien-ket/:supplierId', P, { params: { supplierId: 'ncc1' } })
    dung('bấm bật lần hai ⇒ TRẢ LẠI mã cũ, không đẻ dòng mới', b2.than?.data?.moi === false && b2.than?.data?.lienKet?.ma === ma1 && P.lienKetLichNcc.rows.length === 1, b2.than)
    const nk = P.auditLog.rows.filter((x: any) => x.action === 'lich_ncc_bat')
    dung('nhật ký ghi MỘT lần bật, không chứa mã bí mật', nk.length === 1 && !JSON.stringify(nk).includes(ma1.split('.')[1]), nk)
    const xt1 = await goi(router, 'get', '/lien-ket/:supplierId', P, { params: { supplierId: 'ncc1' } })
    dung('xem lại: trả đúng mã đang mở để chủ shop sao chép', xt1.than?.data?.lienKet?.ma === ma1, xt1.than?.data?.lienKet)

    nhom('Trang công khai /xem')
    const x1 = await xem(ma1)
    const d1 = x1.than?.data
    dung('mã đúng ⇒ 200, tên + SĐT cửa hàng theo cài đặt, tên NCC', x1.ma === 200 && d1?.cuaHang?.ten === 'Cửa Hàng Thử Nghiệm' && d1?.cuaHang?.soDienThoai === '0900000000' && d1?.ncc?.ten === 'Công ty Cung Ứng Một', d1)
    dung('cùng tóm tắt với xem trước của chủ shop', JSON.stringify(d1?.tomTat) === JSON.stringify(lich0?.tomTat), [d1?.tomTat, lich0?.tomTat])
    dung('không cho lưu đệm, không cho máy tìm kiếm lập chỉ mục', x1.dau['Cache-Control'] === 'no-store' && /noindex/.test(x1.dau['X-Robots-Tag'] || ''), x1.dau)
    const chuoi = JSON.stringify(x1.than)
    const lo = ['ncc1', 'r1', 'r2', ma1.split('.')[1], 'GHI-CHU-NOI-BO', 'Người Nhập Kín', 'STK-KIN-999', 'PN000008', 'Nhà Cung Cấp Hai'].filter(s => chuoi.includes(`"${s}"`) || chuoi.includes(s.length > 6 ? s : '\u0000'))
    dung('KHÔNG lộ id nội bộ, mã bí mật, ghi chú, người nhập, STK, phiếu NCC khác', lo.length === 0, lo)
    dung('đếm lượt xem = 1 + giờ xem cuối', P.lienKetLichNcc.rows[0].soLanXem === 1 && !!P.lienKetLichNcc.rows[0].xemLanCuoi)
    await xem(ma1, true)
    dung('xem thử của chủ shop (xemTruoc) KHÔNG đếm', P.lienKetLichNcc.rows[0].soLanXem === 1, P.lienKetLichNcc.rows[0].soLanXem)
    const ds = await goi(router, 'get', '/lien-ket', P, { ai: 'xemhan' })
    dung('danh sách trạng thái (quyền xem hạn): có NCC, đang mở, 1 lượt, KHÔNG kèm mã', ds.ma === 200 && ds.than?.data?.length === 1 && ds.than.data[0].dangMo === true && ds.than.data[0].soLanXem === 1 && !JSON.stringify(ds.than).includes(ma1.split('.')[1]), ds.than)

    const SAI = 'Liên kết không đúng hoặc đã hết hiệu lực. Vui lòng liên hệ cửa hàng để nhận liên kết mới.'
    const cungCau = (r: any) => r.ma === 404 && r.than?.error === SAI
    dung('mã sai dạng ⇒ 404 chung', cungCau(await xem('abc')) && cungCau(await xem(undefined)) && cungCau(await xem({ ma: 1 })))
    dung('bí mật sai ⇒ 404 chung', cungCau(await xem(ghepMaChiaSe('cuahang1', taoBiMat()))))
    dung('đúng bí mật nhưng Store.id khác ⇒ 404 chung', cungCau(await xem(ghepMaChiaSe('cuahang9', ma1.split('.')[1]))))
    dung('cửa hàng ngừng hoạt động ⇒ 404 chung', cungCau(await xem(ghepMaChiaSe('cuahang2', ma1.split('.')[1]))))
    dung('cửa hàng chưa migrate bảng liên kết ⇒ 404 chung (không 500)', cungCau(await xem(ghepMaChiaSe('cuahang3', taoBiMat()))))

    docPhieuHong = true
    const hong = await xem(ma1)
    docPhieuHong = false
    dung('đọc phiếu hỏng ⇒ 500 có lời nhắn, KHÔNG trả "không nợ đồng nào"', hong.ma === 500 && !hong.than?.data && /thử lại/.test(hong.than?.error || ''), hong.than)

    nhom('Đổi mã, thu hồi, bật lại')
    const dm = await goi(router, 'post', '/lien-ket/:supplierId/doi-ma', P, { params: { supplierId: 'ncc1' } })
    const ma2: string = dm.than?.data?.lienKet?.ma
    dung('đổi mã ⇒ mã mới khác mã cũ, đếm lượt xem về 0', dm.ma === 200 && !!ma2 && ma2 !== ma1 && dm.than.data.lienKet.soLanXem === 0, dm.than)
    dung('mã CŨ chết ngay', cungCau(await xem(ma1)))
    dung('mã mới xem được', (await xem(ma2)).ma === 200)
    const th = await goi(router, 'post', '/lien-ket/:supplierId/thu-hoi', P, { params: { supplierId: 'ncc1' } })
    dung('thu hồi ⇒ tắt, không còn trả mã, ghi người thu hồi', th.ma === 200 && th.than?.data?.lienKet?.dangMo === false && th.than.data.lienKet.ma === null && th.than.data.lienKet.nguoiThuHoi === 'Chủ Tiệm', th.than)
    dung('mã đã thu hồi ⇒ 404 chung', cungCau(await xem(ma2)))
    const th2 = await goi(router, 'post', '/lien-ket/:supplierId/thu-hoi', P, { params: { supplierId: 'ncc1' } })
    dung('thu hồi lần hai ⇒ vô hại', th2.ma === 200 && th2.than?.data?.daTatTuTruoc === true)
    const dmTat = await goi(router, 'post', '/lien-ket/:supplierId/doi-ma', P, { params: { supplierId: 'ncc1' } })
    dung('đổi mã khi đang tắt ⇒ 409 hướng dẫn bật lại', dmTat.ma === 409, dmTat.than)
    const xtTat = await goi(router, 'get', '/lien-ket/:supplierId', P, { params: { supplierId: 'ncc1' } })
    dung('xem khi đang tắt ⇒ không trả mã cũ', xtTat.than?.data?.lienKet?.dangMo === false && xtTat.than.data.lienKet.ma === null, xtTat.than?.data?.lienKet)
    const b3 = await goi(router, 'post', '/lien-ket/:supplierId', P, { params: { supplierId: 'ncc1' } })
    const ma3: string = b3.than?.data?.lienKet?.ma
    dung('bật lại sau thu hồi ⇒ mã MỚI (không hồi sinh mã cũ), vẫn MỘT dòng', !!ma3 && ma3 !== ma1 && ma3 !== ma2 && P.lienKetLichNcc.rows.length === 1, b3.than)
    dung('mã cũ vẫn chết sau khi bật lại', cungCau(await xem(ma1)) && cungCau(await xem(ma2)) && (await xem(ma3)).ma === 200)

    nhom('NCC không tồn tại / bị xoá')
    const khongNcc = await goi(router, 'post', '/lien-ket/:supplierId', P, { params: { supplierId: 'ncc-khong-co' } })
    dung('bật cho NCC không có ⇒ 404', khongNcc.ma === 404, khongNcc.than)
    const idSai = await goi(router, 'post', '/lien-ket/:supplierId', P, { params: { supplierId: 'a b;--' } })
    dung('mã NCC lạ ⇒ 400', idSai.ma === 400, idSai.than)
    const b4 = await goi(router, 'post', '/lien-ket/:supplierId', P, { params: { supplierId: 'ncc3' } })
    P.supplier.rows.splice(P.supplier.rows.findIndex((x: any) => x.id === 'ncc3'), 1)
    dung('NCC bị xoá sau khi gửi liên kết ⇒ 404 chung', cungCau(await xem(b4.than?.data?.lienKet?.ma)))

    nhom('Đua hai lượt bật cùng lúc')
    const lkDua = bang('lk', [], { duyNhat: ['supplierId', 'biMat'] })
    const P2 = taoCuaHang('store_dua', [], [{ id: 'nccD', code: 'D', name: 'Đ' }], lkDua)
    const goc = lkDua.findUnique
    let lan = 0
    lkDua.findUnique = async (a: any) => (a.where?.supplierId && lan++ === 0 ? null : goc(a))   // lượt kia vừa tạo xong sau khi ta đọc
    await lkDua.create({ data: { supplierId: 'nccD', biMat: 'b'.repeat(24), moLuc: new Date(), soLanXem: 0 } })
    const dua = await goi(router, 'post', '/lien-ket/:supplierId', P2, { params: { supplierId: 'nccD' }, schemaPhien: 'store_dua', storeId: 'cuahangDua' })
    REG.store.push({ id: 'cuahangDua', code: 'DUA', name: 'Đua', schema: 'store_dua', status: 'active' })
    const dua2 = await goi(router, 'post', '/lien-ket/:supplierId', P2, { params: { supplierId: 'nccD' }, schemaPhien: 'store_dua', storeId: 'cuahangDua' })
    dung('phiên lệch cửa hàng (Store.id không trỏ về schema phiên) ⇒ 409, không phát mã', dua.ma === 409 && lkDua.rows.length === 1, dua.than)
    dung('P2002 (lượt kia tạo trước) ⇒ trả lại dòng đã có, không lỗi, vẫn MỘT dòng', dua2.ma === 200 && lkDua.rows.length === 1 && dua2.than?.data?.lienKet?.ma === `cuahangDua.${'b'.repeat(24)}`, dua2.than)

    nhom('Bảng chưa migrate')
    const PC = cuaHangGia.get('store_cu')
    const c1 = await goi(router, 'post', '/lien-ket/:supplierId', PC, { params: { supplierId: 'ncc1' }, schemaPhien: 'store_cu', storeId: 'cuahang3' })
    dung('bật ⇒ 503 nói rõ đang cập nhật', c1.ma === 503 && /cập nhật/.test(c1.than?.error || ''), c1.than)
    const c2 = await goi(router, 'get', '/lien-ket', PC, { schemaPhien: 'store_cu', storeId: 'cuahang3' })
    dung('danh sách ⇒ rỗng + chuaSanSang (trang Hạn thanh toán không vỡ)', c2.ma === 200 && c2.than?.chuaSanSang === true && c2.than?.data?.length === 0, c2.than)
    const c3 = await goi(router, 'get', '/lien-ket/:supplierId', PC, { params: { supplierId: 'ncc1' }, schemaPhien: 'store_cu', storeId: 'cuahang3' })
    dung('xem trước vẫn chạy, báo chuaSanSang', c3.ma === 200 && c3.than?.data?.chuaSanSang === true && c3.than?.data?.lienKet === null, c3.than)

    nhom('Quyền')
    const q = async (ai: string, method: string, duong: string) => (await goi(router, method, duong, P, { ai, params: { supplierId: 'ncc1' } })).ma
    dung('thu ngân KHÔNG bật / xem mã / đổi / thu hồi', (await q('tn', 'post', '/lien-ket/:supplierId')) === 403 && (await q('tn', 'get', '/lien-ket/:supplierId')) === 403
        && (await q('tn', 'post', '/lien-ket/:supplierId/doi-ma')) === 403 && (await q('tn', 'post', '/lien-ket/:supplierId/thu-hoi')) === 403)
    dung('chỉ có quyền xem hạn ⇒ xem danh sách trạng thái được, KHÔNG lấy được mã', (await q('xemhan', 'get', '/lien-ket')) === 200 && (await q('xemhan', 'get', '/lien-ket/:supplierId')) === 403)
    dung('quyền lẻ suppliers.edit ⇒ lấy mã được', (await q('suancc', 'get', '/lien-ket/:supplierId')) === 200)
    dung('quản lý (mặc định theo vai trò) ⇒ được', (await q('ql', 'get', '/lien-ket/:supplierId')) === 200)
    const capDuong: [string, string][] = [['get', '/lien-ket'], ['get', '/lien-ket/:supplierId'], ['post', '/lien-ket/:supplierId'], ['post', '/lien-ket/:supplierId/doi-ma'], ['post', '/lien-ket/:supplierId/thu-hoi']]
    dung('mọi route chủ shop có authMiddleware đứng đầu', capDuong.every(([m, d]) => cacBuoc(router, m, d)[0] === authMiddleware))
    dung('route ghi / lấy mã đòi đúng suppliers.edit', capDuong.slice(1).every(([m, d]) => JSON.stringify((cacBuoc(router, m, d)[1] as any)?.quyenCan) === '["suppliers.edit"]'))
    dung('/xem có HAI tầng giới hạn lượt trước handler, không authMiddleware', cacBuoc(router, 'post', '/xem').length === 3 && !cacBuoc(router, 'post', '/xem').includes(authMiddleware))

    nhom('Trần phiếu')
    const nhieu: Dong[] = Array.from({ length: TRAN_PHIEU_LICH + 1 }, (_, i) => ({ id: `n${i}`, code: `PN9${String(i).padStart(6, '0')}`, supplierId: 'nccN', status: 'completed', paymentStatus: 'unpaid', totalCost: 1000, paidAmount: 0, dueDate: ngayCach(5), createdAt: new Date(now - (TRAN_PHIEU_LICH + 1 - i) * 60_000) }))
    const PN = taoCuaHang('store_nhieu', nhieu, [{ id: 'nccN', code: 'N', name: 'N' }])
    const xn = await goi(router, 'get', '/lien-ket/:supplierId', PN, { params: { supplierId: 'nccN' }, schemaPhien: 'store_nhieu' })
    dung('chạm trần ⇒ khai biCat + con số trần (không cắt ngầm)', xn.than?.data?.xemTruoc?.biCat === true && xn.than?.data?.xemTruoc?.tranPhieu === TRAN_PHIEU_LICH && xn.than?.data?.xemTruoc?.tomTat?.soPhieu === TRAN_PHIEU_LICH, xn.than?.data?.xemTruoc?.tomTat)

    console.log(`\n${tong - loi}/${tong} ca đạt`)
    if (loi) process.exit(1)
}

main().catch(e => { console.error('LỖI BỘ SOÁT:', e); process.exit(1) })
