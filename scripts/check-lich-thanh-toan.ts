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
 *  - MỘT mã cho cả NHÓM NCC + cửa sổ "phiếu nhập N ngày qua" (02/12 chiều): cắt theo ngày VN, hạn suy theo điều khoản
 *    từng NCC, NCC ngoài nhóm không lọt vào, trang NCC không thấy số phiếu cũ hơn cửa sổ, đổi cửa sổ giữ mã, hộp thoại bản
 *    cũ (không gửi số ngày) vẫn ra mọi phiếu như trước.
 *
 * Không DB: module lib/prisma được thay bằng CSDL giả TRƯỚC khi nạp router; chạy handler THẬT.
 */
import Module from 'module'
import {
    dungLichThanhToan, tachMaChiaSe, ghepMaChiaSe, taoBiMat, soNgayGiua, SO_NGAY_LICH, TRAN_PHIEU_LICH,
    taoMaNcc, taoMaBiMat, chuanMaNcc, chuanMaBiMat, hienMaNcc, theCuaHang, phutKhoaLanThu, BANG_CHU_MA,
    dungLichNhom, tuNgayQuaKhu, chuanSoNgayQuaKhu, cotLienKetChuaCo,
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
        if (dk.gt !== undefined && !(x > soMoc(dk.gt))) return false
        if (dk.lt !== undefined && !(x < soMoc(dk.lt))) return false
        if (dk.lte !== undefined && !(x <= soMoc(dk.lte))) return false
        return true
    }
    return v === dk
}
const khop = (r: Dong, where: any): boolean => Object.entries(where || {}).every(([k, dk]) =>
    k === 'OR' ? (dk as any[]).some(w => khop(r, w)) : khopDieuKien(r[k], dk))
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
        /* Như Postgres: xét điều kiện + ghi trong MỘT bước (không await giữa chừng) ⇒ lượt song song thấy giá trị mới. */
        updateMany: async (a: any) => {
            const ds = rows.filter((x) => khop(x, a.where))
            for (const r of ds) {
                const thu = { ...r }
                ghiGiaTri(thu, a.data)
                if (trung(thu, r)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
                Object.assign(r, thu, { updatedAt: new Date() })
            }
            return { count: ds.length }
        },
    }
}
const bangChuaMigrate = () => {
    const nem = async () => { throw loiP2021() }
    return { rows: [], findMany: nem, findFirst: nem, findUnique: nem, create: nem, update: nem, updateMany: nem }
}
/* Bảng có mà thiếu cột mới — vài phút giữa lúc bản mới lên và lúc chạy /admin/migrate */
const loiP2022 = () => Object.assign(new Error('The column `LienKetLichNcc.maNcc` does not exist in the current database.'), { code: 'P2022', meta: { column: 'LienKetLichNcc.maNcc' } })
const bangThieuCot = () => {
    const nem = async () => { throw loiP2022() }
    return { rows: [], findMany: nem, findFirst: nem, findUnique: nem, create: nem, update: nem, updateMany: nem }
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
function taoCuaHang(schema: string, phieu: Dong[], ncc: Dong[], lienKet: any = null, nhomNcc: Dong[] = []) {
    const p: any = {
        supplier: bang('ncc', ncc),
        supplierGroup: bang('nhom', nhomNcc),
        importReceipt: bang('phieu', phieu, { hongDoc: () => docPhieuHong }),
        lienKetLichNcc: lienKet || bang('lk', [], { duyNhat: ['supplierId', 'groupId', 'biMat', 'maNcc'] }),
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
/** NCC gõ Mã NCC + Mã bí mật ở trang công khai */
const xm = (maNcc: unknown, maBiMat: unknown) => goi(router, 'post', '/xem', null, { body: { maNcc, maBiMat }, chiHandler: true })
const SAI_MA_CAU = 'Mã NCC hoặc mã bí mật không đúng. Kiểm tra lại tin nhắn cửa hàng gửi, hoặc liên hệ cửa hàng để nhận mã mới.'
const saiChung = (r: any) => r.ma === 404 && r.than?.error === SAI_MA_CAU
const MAU_MA_NCC = new RegExp(`^[${BANG_CHU_MA}]{8}$`)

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

    nhom('Cửa sổ "phiếu nhập N ngày qua" (hàm thuần)')
    dung('ngày đầu cửa sổ: N = 30 ngày 02/12 ⇒ 03/11 (tính cả hôm nay); N = 1 ⇒ hôm nay; không N ⇒ không lọc',
        tuNgayQuaKhu(HOM_NAY, 30) === '2026-11-03' && tuNgayQuaKhu(HOM_NAY, 1) === '2026-12-02' && tuNgayQuaKhu(HOM_NAY, null) === null,
        [tuNgayQuaKhu(HOM_NAY, 30), tuNgayQuaKhu(HOM_NAY, 1)])
    dung('số ngày: số / chuỗi số ⇒ số; null / "" / "tat-ca" ⇒ mọi phiếu',
        chuanSoNgayQuaKhu(30) === 30 && chuanSoNgayQuaKhu('45') === 45 && chuanSoNgayQuaKhu(3650) === 3650
        && chuanSoNgayQuaKhu(null) === null && chuanSoNgayQuaKhu('') === null && chuanSoNgayQuaKhu('tat-ca') === null)
    dung('số ngày sai (0, âm, lẻ, chữ, quá 3650, mảng, thiếu) ⇒ undefined — route trả 400, không tự đoán',
        [0, -5, 1.5, 'abc', 3651, '30 ngày', undefined, {}, [30], NaN, Infinity, '1e3'].every(x => chuanSoNgayQuaKhu(x) === undefined))
    const CS = dungLichThanhToan([
        ph('CS-1', { transactionDate: new Date('2026-11-02T16:59:00Z'), dueDate: new Date('2026-12-20T00:00:00Z') }),   // 23:59 ngày 02/11 giờ VN ⇒ NGOÀI
        ph('CS-2', { transactionDate: new Date('2026-11-02T17:00:00Z'), dueDate: new Date('2026-12-20T00:00:00Z') }),   // 00:00 ngày 03/11 giờ VN ⇒ TRONG (biên)
        ph('CS-3', { createdAt: new Date('2026-11-10T03:00:00Z'), dueDate: new Date('2026-11-25T00:00:00Z') }),          // không ngày chứng từ ⇒ theo ngày tạo
        ph('CS-4', { transactionDate: new Date('2026-10-01T03:00:00Z'), createdAt: new Date('2026-11-30T03:00:00Z') }),  // chứng từ cũ, tạo gần ⇒ NGOÀI
        ph('CS-5', { transactionDate: new Date('2026-10-01T03:00:00Z'), paidAmount: 1_000_000 }),                        // cũ mà hết nợ ⇒ bỏ qua
    ], NET30, HOM_NAY, SO_NGAY_LICH, { soNgayQuaKhu: 30 })
    const maCS = [...CS.ngay.flatMap(n => n.phieu), ...CS.chuaHen].map(x => x.ma).sort().join(',')
    dung('cắt theo NGÀY VN: 00:00 ngày 03/11 vào, 23:59 ngày 02/11 ra; ngày chứng từ thắng ngày tạo', maCS === 'CS-2,CS-3', maCS)
    dung('tóm tắt CHỈ tính phiếu trong cửa sổ', CS.tomTat.soPhieu === 2 && CS.tomTat.tongConLai === 2_000_000, CS.tomTat)
    dung('phiếu cũ còn nợ ⇒ ngoaiKy (2 phiếu · 2 triệu); phiếu hết nợ không đếm vào', CS.ngoaiKy.so === 2 && CS.ngoaiKy.tien === 2_000_000 && CS.tomTat.boQuaDaHet === 1, [CS.ngoaiKy, CS.tomTat.boQuaDaHet])
    dung('lịch khai tuNgay + soNgayQuaKhu cho trang nói ra', CS.tuNgay === '2026-11-03' && CS.soNgayQuaKhu === 30, [CS.tuNgay, CS.soNgayQuaKhu])
    dung('không cửa sổ ⇒ tuNgay null, không phiếu nào ngoài kỳ (như bản đầu)', L.tuNgay === null && L.soNgayQuaKhu === null && L.ngoaiKy.so === 0, [L.tuNgay, L.ngoaiKy])

    nhom('Lịch chung cả nhóm NCC (hàm thuần)')
    const cacNccG: any[] = [
        { id: 'A', ten: 'NCC An', ma: 'NA', paymentTermType: 'net', paymentTermDays: 15 },
        { id: 'B', ten: 'NCC Bình', ma: 'NB' },                                              // chưa đặt điều khoản
        { id: 'C', ten: 'NCC Chưa Nợ', ma: null, paymentTermType: 'net', paymentTermDays: 15 },
    ]
    const G = dungLichNhom(cacNccG, [
        ph('G-A1', { supplierId: 'A', transactionDate: new Date('2026-11-25T03:00:00Z') }),   // không hạn ⇒ suy net 15 ⇒ 10/12
        ph('G-B1', { supplierId: 'B', transactionDate: new Date('2026-11-25T03:00:00Z') }),   // NCC không điều khoản ⇒ chưa hẹn
        ph('G-B2', { supplierId: 'B', dueDate: new Date('2026-11-30T00:00:00Z') }),           // tự ghi hạn ⇒ quá hạn
        ph('G-X', { supplierId: 'NGOAI', dueDate: new Date('2026-12-05T00:00:00Z') }),        // NCC ngoài nhóm ⇒ bỏ
    ], HOM_NAY)
    const timG = (ma: string) => [...G.ngay.flatMap(n => n.phieu), ...G.chuaHen].find(x => x.ma === ma)
    dung('hạn suy theo điều khoản CỦA TỪNG NCC (An net 15 ⇒ 10/12; Bình không điều khoản ⇒ chưa hẹn; hạn tự ghi vẫn dùng)',
        timG('G-A1')?.han === '2026-12-10' && timG('G-A1')?.hanSuy === true && timG('G-B1')?.nhom === 'chua-hen' && timG('G-B2')?.nhom === 'qua-han', [timG('G-A1'), timG('G-B1'), timG('G-B2')])
    dung('mỗi phiếu ghi tên NCC của nó', timG('G-A1')?.ncc === 'NCC An' && timG('G-B1')?.ncc === 'NCC Bình' && timG('G-B2')?.ncc === 'NCC Bình')
    dung('phiếu của NCC ngoài nhóm KHÔNG lên lịch nhóm', !timG('G-X') && G.tomTat.soPhieu === 3, G.tomTat)
    dung('thành viên: đủ 3 NCC (cả NCC không còn nợ), số phiếu + còn lại từng NCC',
        G.thanhVien.map(x => `${x.ten}:${x.soPhieu}:${x.conLai}`).join('|') === 'NCC An:1:1000000|NCC Bình:2:2000000|NCC Chưa Nợ:0:0', G.thanhVien)
    dung('có NCC chưa đặt điều khoản ⇒ coDieuKhoan false; điều khoản khác nhau ⇒ không ghi chung', G.coDieuKhoan === false && G.dieuKhoan === null && G.thanhVien[1].coDieuKhoan === false)
    const G2 = dungLichNhom([cacNccG[0], cacNccG[2]], [], HOM_NAY)
    dung('cùng điều khoản ⇒ ghi chung; nhóm không còn phiếu ⇒ lịch rỗng, không lỗi', G2.coDieuKhoan === true && G2.dieuKhoan === 'Sau 15 ngày' && G2.tomTat.soPhieu === 0, [G2.dieuKhoan, G2.tomTat])
    dung('lịch MỘT NCC: dòng phiếu không mang trường ncc', [...L.ngay.flatMap(n => n.phieu), ...L.chuaHen].every(x => !('ncc' in x)))
    const GW = dungLichNhom(cacNccG, [ph('GW-1', { supplierId: 'A', transactionDate: new Date('2026-10-20T03:00:00Z') }), ph('GW-2', { supplierId: 'B', transactionDate: new Date('2026-11-20T03:00:00Z') })], HOM_NAY, SO_NGAY_LICH, { soNgayQuaKhu: 30 })
    dung('lịch nhóm cũng cắt theo cửa sổ (phiếu 20/10 ra ngoài)', GW.tomTat.soPhieu === 1 && GW.ngoaiKy.so === 1 && GW.thanhVien[0].soPhieu === 0 && GW.thanhVien[1].soPhieu === 1, [GW.tomTat, GW.thanhVien])

    nhom('Mã chia sẻ')
    const bm = taoBiMat()
    dung('bí mật 24 ký tự base64url', /^[A-Za-z0-9_-]{24}$/.test(bm), bm)
    dung('1.000 lần tạo không trùng', new Set(Array.from({ length: 1000 }, taoBiMat)).size === 1000)
    const ma = ghepMaChiaSe('cuahang1', bm)
    dung('tách lại đúng (kể cả có # đầu, khoảng trắng)', JSON.stringify(tachMaChiaSe(ma)) === JSON.stringify({ storeId: 'cuahang1', biMat: bm }) && tachMaChiaSe(`  #${ma} `)?.biMat === bm)
    dung('sai dạng ⇒ null', [null, 123, '', 'khongcodaucham', `cuahang1.${'a'.repeat(10)}`, `cua.hang.${bm}`, `cuahang1.${bm}x/`, `${'a'.repeat(100)}.${bm}`].every(x => tachMaChiaSe(x) === null))

    nhom('Mã NCC + mã bí mật (hàm thuần)')
    const mn = taoMaNcc('cuahang1')
    dung('mã NCC 8 ký tự trong bảng chữ, 2 ký tự đầu = thẻ cửa hàng', MAU_MA_NCC.test(mn) && mn.startsWith(theCuaHang('cuahang1')), mn)
    dung('bảng chữ 31 ký tự, không có 0 O 1 I L (đọc qua điện thoại không nhầm)', BANG_CHU_MA.length === 31 && !/[0O1IL]/.test(BANG_CHU_MA) && new Set(BANG_CHU_MA).size === 31)
    dung('1.000 mã NCC không trùng', new Set(Array.from({ length: 1000 }, () => taoMaNcc('cuahang1'))).size === 1000)
    dung('thẻ cố định theo Store.id, cửa hàng khác thường ra thẻ khác', theCuaHang('cuahang1') === theCuaHang('cuahang1') && new Set(['a1', 'b2', 'c3', 'd4', 'e5', 'f6'].map(theCuaHang)).size > 1)
    const nghin = Array.from({ length: 2000 }, taoMaBiMat)
    dung('mã bí mật 6 chữ số, có cả mã bắt đầu bằng 0 (không cắt mất số 0)', nghin.every(x => /^\d{6}$/.test(x)) && nghin.some(x => x.startsWith('0')))
    dung('gõ mã NCC kiểu gì cũng nhận: chữ thường, có gạch, khoảng trắng, dấu chấm',
        [mn.toLowerCase(), hienMaNcc(mn), ` ${mn.slice(0, 4)} ${mn.slice(4)} `, `${mn.slice(0, 4)}.${mn.slice(4)}`].every(x => chuanMaNcc(x) === mn), hienMaNcc(mn))
    dung('mã NCC sai dạng ⇒ null', [null, 123, '', mn.slice(0, 7), mn + 'A', mn.slice(0, 7) + '0', mn.slice(0, 7) + 'O', mn.slice(0, 7) + 'I', 'A'.repeat(50)].every(x => chuanMaNcc(x) === null))
    dung('mã bí mật: nhận "012 345", loại chữ / thiếu / thừa / kiểu số',
        chuanMaBiMat('012 345') === '012345' && chuanMaBiMat('012345') === '012345' && [null, 12345, '12345', '1234567', 'abcdef', '12a456'].every(x => chuanMaBiMat(x) === null))
    dung('khoá dài dần 15 phút → 1 giờ → 4 giờ → 24 giờ (rồi giữ 24 giờ)', [1, 2, 3, 4, 9].map(phutKhoaLanThu).join() === '15,60,240,1440,1440')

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
    const lk1 = b1.than?.data?.lienKet || {}
    dung('bật ⇒ cấp Mã NCC (thẻ cửa hàng + 6 ký tự) + Mã bí mật 6 số', MAU_MA_NCC.test(lk1.maNcc || '') && lk1.maNcc.startsWith(theCuaHang('cuahang1')) && /^\d{6}$/.test(lk1.maBiMat || ''), lk1)
    const b2 = await goi(router, 'post', '/lien-ket/:supplierId', P, { params: { supplierId: 'ncc1' } })
    dung('bấm bật lần hai ⇒ TRẢ LẠI mã cũ, không đẻ dòng mới', b2.than?.data?.moi === false && b2.than?.data?.lienKet?.ma === ma1 && b2.than?.data?.lienKet?.maNcc === lk1.maNcc && b2.than?.data?.lienKet?.maBiMat === lk1.maBiMat && P.lienKetLichNcc.rows.length === 1, b2.than)
    const nk = P.auditLog.rows.filter((x: any) => x.action === 'lich_ncc_bat')
    dung('nhật ký ghi MỘT lần bật, không chứa bí mật liên kết / mã NCC / mã bí mật', nk.length === 1 && !JSON.stringify(nk).includes(ma1.split('.')[1]) && !JSON.stringify(nk).includes(lk1.maNcc) && !JSON.stringify(nk).includes(`"${lk1.maBiMat}"`), nk)
    const xt1 = await goi(router, 'get', '/lien-ket/:supplierId', P, { params: { supplierId: 'ncc1' } })
    dung('xem lại: trả đúng bộ mã đang mở để chủ shop gửi lại + tên cửa hàng cho câu nhắn', xt1.than?.data?.lienKet?.ma === ma1 && xt1.than?.data?.lienKet?.maNcc === lk1.maNcc && xt1.than?.data?.lienKet?.maBiMat === lk1.maBiMat && xt1.than?.data?.cuaHang?.ten === 'Cửa Hàng Thử Nghiệm', xt1.than?.data)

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

    nhom('NCC gõ Mã NCC + Mã bí mật')
    const dongP = () => P.lienKetLichNcc.rows[0]
    const truocXem = dongP().soLanXem
    const g1 = await xm(hienMaNcc(lk1.maNcc).toLowerCase(), lk1.maBiMat)
    dung('đúng mã (gõ chữ thường, có gạch) ⇒ 200, cùng tóm tắt với xem trước', g1.ma === 200 && JSON.stringify(g1.than?.data?.tomTat) === JSON.stringify(lich0?.tomTat) && g1.than?.data?.ncc?.ten === 'Công ty Cung Ứng Một', g1.than)
    dung('NCC tự gõ mã ⇒ CÓ đếm lượt xem', dongP().soLanXem === truocXem + 1, [truocXem, dongP().soLanXem])
    dung('không cho lưu đệm / lập chỉ mục ở lối gõ mã', g1.dau['Cache-Control'] === 'no-store' && /noindex/.test(g1.dau['X-Robots-Tag'] || ''))
    const chuoiC1 = JSON.stringify(g1.than)
    dung('trả về KHÔNG kèm mã bí mật, bí mật liên kết, id nội bộ', !chuoiC1.includes(`"${lk1.maBiMat}"`) && !chuoiC1.includes(ma1.split('.')[1]) && !chuoiC1.includes('"ncc1"') && !chuoiC1.includes('"r1"'))
    const pinSai = lk1.maBiMat === '000000' ? '111111' : '000000'
    dung('mã NCC lạ / sai dạng / thiếu một trong hai ⇒ CÙNG câu 404', saiChung(await xm(taoMaNcc('cuahang1'), lk1.maBiMat)) && saiChung(await xm('abc', lk1.maBiMat))
        && saiChung(await xm(lk1.maNcc, undefined)) && saiChung(await xm(undefined, lk1.maBiMat)) && saiChung(await xm(lk1.maNcc, '12ab56')))
    dung('gõ sai dạng / mã NCC lạ KHÔNG ăn vào lượt thử của mã NCC thật', (dongP().soLanSai || 0) === 0 && (dongP().tongLanSai || 0) === 0, dongP())
    const s1 = await xm(lk1.maNcc, pinSai)
    dung('đúng mã NCC + SAI mã bí mật ⇒ cùng câu 404 (không lộ mã NCC nào có thật)', saiChung(s1), s1.than)
    dung('ghi lần sai + giờ sai cho chủ shop thấy', dongP().tongLanSai === 1 && !!dongP().saiLanCuoi && dongP().soLanSai === 1, dongP())
    const s2 = await xm(lk1.maNcc, lk1.maBiMat)
    dung('gõ lại đúng ⇒ xem được, lượt sai trong cửa sổ về 0 (tổng sai vẫn giữ)', s2.ma === 200 && dongP().soLanSai === 0 && dongP().tongLanSai === 1, dongP())

    nhom('Gõ sai mã bí mật nhiều lần ⇒ khoá')
    for (let i = 0; i < 4; i++) await xm(lk1.maNcc, pinSai)
    const lan5 = await xm(lk1.maNcc, pinSai)
    const den5 = Date.parse(lan5.than?.khoaDen || '')
    dung('lần sai thứ 5 ⇒ 429, khoá ~15 phút, câu nói rõ giờ mở', lan5.ma === 429 && Math.abs(den5 - Date.now() - 15 * 60_000) < 10_000 && /tạm khoá đến \d{2}:\d{2} ngày \d{2}\/\d{2}/.test(lan5.than?.error || ''), lan5.than)
    const dungKhiKhoa = await xm(lk1.maNcc, lk1.maBiMat)
    dung('đang khoá thì gõ ĐÚNG mã cũng chưa cho xem (429)', dungKhiKhoa.ma === 429 && !dungKhiKhoa.than?.data, dungKhiKhoa.than)
    const tongKhiKhoa = dongP().tongLanSai
    await xm(lk1.maNcc, pinSai)
    dung('đang khoá: lượt gõ thêm KHÔNG được so mã (tổng sai đứng yên)', dongP().tongLanSai === tongKhiKhoa, [tongKhiKhoa, dongP().tongLanSai])
    const xtK = await goi(router, 'get', '/lien-ket/:supplierId', P, { params: { supplierId: 'ncc1' } })
    dung('chủ shop thấy tổng lần sai + giờ mở khoá', xtK.than?.data?.lienKet?.tongLanSai === tongKhiKhoa && Math.abs(new Date(xtK.than?.data?.lienKet?.khoaDen).getTime() - den5) < 1000, xtK.than?.data?.lienKet)
    dongP().khoaDen = new Date(Date.now() - 1000)   // hết giờ khoá
    let lan10: any = null
    for (let i = 0; i < 5; i++) lan10 = await xm(lk1.maNcc, pinSai)
    const den10 = Date.parse(lan10?.than?.khoaDen || '')
    dung('hết khoá, sai đủ 5 lần nữa ⇒ khoá lần hai DÀI HƠN (1 giờ)', lan10?.ma === 429 && Math.abs(den10 - Date.now() - 60 * 60_000) < 10_000, lan10?.than)
    dongP().khoaDen = new Date(Date.now() - 1000)
    const moKhoa = await xm(lk1.maNcc, lk1.maBiMat)
    dung('hết khoá, gõ đúng ⇒ xem được, xoá khoá + bậc khoá về 0', moKhoa.ma === 200 && dongP().khoaDen === null && dongP().soLanKhoa === 0 && dongP().soLanSai === 0, dongP())
    const xtMo = await goi(router, 'get', '/lien-ket/:supplierId', P, { params: { supplierId: 'ncc1' } })
    dung('hết khoá ⇒ chủ shop không còn thấy "đang khoá"', xtMo.than?.data?.lienKet?.khoaDen === null, xtMo.than?.data?.lienKet)

    const tongTruocDon = dongP().tongLanSai
    const don = await Promise.all(Array.from({ length: 30 }, () => xm(lk1.maNcc, pinSai)))
    dung('30 lượt sai bắn CÙNG LÚC ⇒ chỉ 5 lượt được so mã, còn lại 429 khoá', dongP().tongLanSai - tongTruocDon === 5 && don.filter(r => r.ma === 429).length >= 25 && don.every(r => r.ma === 429 || saiChung(r)),
        [dongP().tongLanSai - tongTruocDon, don.map(r => r.ma).join(',')])
    dongP().khoaDen = new Date(Date.now() - 1000)
    dung('gõ đúng sau đợt bắn (hết khoá) ⇒ vẫn xem được', (await xm(lk1.maNcc, lk1.maBiMat)).ma === 200)
    Object.assign(dongP(), { soLanSai: 5, khoaDen: null })   // lượt trước chết giữa "đủ 5" và "đặt khoá"
    const ket = await xm(lk1.maNcc, lk1.maBiMat)
    dung('dòng kẹt đủ lượt mà chưa có khoá ⇒ tự khoá nốt (429), không kẹt vĩnh viễn', ket.ma === 429 && !!dongP().khoaDen && dongP().soLanSai === 0, [ket.than, dongP()])
    dongP().khoaDen = new Date(Date.now() - 1000)
    dung('…hết khoá đó ⇒ gõ đúng xem được', (await xm(lk1.maNcc, lk1.maBiMat)).ma === 200)

    nhom('Đổi mã, thu hồi, bật lại')
    const dm = await goi(router, 'post', '/lien-ket/:supplierId/doi-ma', P, { params: { supplierId: 'ncc1' } })
    const ma2: string = dm.than?.data?.lienKet?.ma
    dung('đổi mã ⇒ mã mới khác mã cũ, đếm lượt xem về 0', dm.ma === 200 && !!ma2 && ma2 !== ma1 && dm.than.data.lienKet.soLanXem === 0, dm.than)
    dung('mã CŨ chết ngay', cungCau(await xem(ma1)))
    dung('mã mới xem được', (await xem(ma2)).ma === 200)
    const lk2 = dm.than?.data?.lienKet || {}
    dung('đổi mã ⇒ ra CẢ Mã NCC lẫn Mã bí mật mới, xoá bộ đếm sai', MAU_MA_NCC.test(lk2.maNcc || '') && lk2.maNcc !== lk1.maNcc && /^\d{6}$/.test(lk2.maBiMat || '') && lk2.tongLanSai === 0 && lk2.khoaDen === null, lk2)
    dung('bộ mã CŨ chết ngay, bộ mã mới xem được', saiChung(await xm(lk1.maNcc, lk1.maBiMat)) && (await xm(lk2.maNcc, lk2.maBiMat)).ma === 200)
    const nkDoi = P.auditLog.rows.filter((x: any) => x.action === 'lich_ncc_doi_ma')
    dung('nhật ký đổi mã ghi số lần sai của mã cũ, không ghi mã', nkDoi.length === 1 && JSON.parse(nkDoi[0].details).soLanSaiMaCu > 0 && !nkDoi[0].details.includes(lk2.maNcc), nkDoi)
    const th = await goi(router, 'post', '/lien-ket/:supplierId/thu-hoi', P, { params: { supplierId: 'ncc1' } })
    dung('thu hồi ⇒ tắt, không còn trả mã nào, ghi người thu hồi', th.ma === 200 && th.than?.data?.lienKet?.dangMo === false && th.than.data.lienKet.ma === null && th.than.data.lienKet.maNcc === null && th.than.data.lienKet.maBiMat === null && th.than.data.lienKet.nguoiThuHoi === 'Chủ Tiệm', th.than)
    dung('mã đã thu hồi ⇒ 404 chung', cungCau(await xem(ma2)))
    dung('Mã NCC + Mã bí mật đã thu hồi ⇒ 404 chung', saiChung(await xm(lk2.maNcc, lk2.maBiMat)))
    const th2 = await goi(router, 'post', '/lien-ket/:supplierId/thu-hoi', P, { params: { supplierId: 'ncc1' } })
    dung('thu hồi lần hai ⇒ vô hại', th2.ma === 200 && th2.than?.data?.daTatTuTruoc === true)
    const dmTat = await goi(router, 'post', '/lien-ket/:supplierId/doi-ma', P, { params: { supplierId: 'ncc1' } })
    dung('đổi mã khi đang tắt ⇒ 409 hướng dẫn bật lại', dmTat.ma === 409, dmTat.than)
    const xtTat = await goi(router, 'get', '/lien-ket/:supplierId', P, { params: { supplierId: 'ncc1' } })
    dung('xem khi đang tắt ⇒ không trả mã cũ', xtTat.than?.data?.lienKet?.dangMo === false && xtTat.than.data.lienKet.ma === null && xtTat.than.data.lienKet.maNcc === null && xtTat.than.data.lienKet.maBiMat === null, xtTat.than?.data?.lienKet)
    const b3 = await goi(router, 'post', '/lien-ket/:supplierId', P, { params: { supplierId: 'ncc1' } })
    const ma3: string = b3.than?.data?.lienKet?.ma
    const lk3 = b3.than?.data?.lienKet || {}
    dung('bật lại sau thu hồi ⇒ mã MỚI (không hồi sinh mã cũ), vẫn MỘT dòng', !!ma3 && ma3 !== ma1 && ma3 !== ma2 && lk3.maNcc !== lk2.maNcc && lk3.maNcc !== lk1.maNcc && P.lienKetLichNcc.rows.length === 1, b3.than)
    dung('mã cũ vẫn chết sau khi bật lại', cungCau(await xem(ma1)) && cungCau(await xem(ma2)) && (await xem(ma3)).ma === 200)
    dung('bộ Mã NCC cũ vẫn chết, bộ mới xem được', saiChung(await xm(lk2.maNcc, lk2.maBiMat)) && (await xm(lk3.maNcc, lk3.maBiMat)).ma === 200)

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
    dung('mã NCC mang thẻ cửa hàng chưa migrate ⇒ 404 chung (không 500)', saiChung(await xm(taoMaNcc('cuahang3'), '123456')))

    nhom('Bảng có mà THIẾU cột mới (bản mới vừa lên, chưa chạy /admin/migrate)')
    REG.store.push({ id: 'cuahang4', code: 'COT', name: 'Thiếu cột', schema: 'store_thieucot', status: 'active' })
    const PTC = taoCuaHang('store_thieucot', [], [{ id: 'ncc1', code: 'X', name: 'X' }], bangThieuCot())
    dung('liên kết cũ ⇒ 503 "đang cập nhật", không 500', (await xem(ghepMaChiaSe('cuahang4', taoBiMat()))).ma === 503)
    dung('mã NCC ⇒ 404 chung (cửa hàng đó chưa phát mã NCC nào)', saiChung(await xm(taoMaNcc('cuahang4'), '123456')))
    const tc1 = await goi(router, 'get', '/lien-ket/:supplierId', PTC, { params: { supplierId: 'ncc1' }, schemaPhien: 'store_thieucot', storeId: 'cuahang4' })
    dung('hộp thoại chủ shop vẫn mở, báo chuaSanSang', tc1.ma === 200 && tc1.than?.data?.chuaSanSang === true && tc1.than?.data?.lienKet === null, tc1.than)
    const tc2 = await goi(router, 'post', '/lien-ket/:supplierId', PTC, { params: { supplierId: 'ncc1' }, schemaPhien: 'store_thieucot', storeId: 'cuahang4' })
    dung('bật ⇒ 503 nói rõ đang cập nhật', tc2.ma === 503 && /cập nhật/.test(tc2.than?.error || ''), tc2.than)
    const tc3 = await goi(router, 'get', '/lien-ket', PTC, { schemaPhien: 'store_thieucot', storeId: 'cuahang4' })
    dung('danh sách trạng thái ⇒ rỗng + chuaSanSang', tc3.ma === 200 && tc3.than?.chuaSanSang === true, tc3.than)

    nhom('Liên kết bật TRƯỚC khi có mã NCC')
    // Dòng bản đầu SAU khi /admin/migrate thêm cột: mã NCC / mã bí mật NULL, bộ đếm nhận DEFAULT 0
    P.lienKetLichNcc.rows.push({ id: 'lk-cu', supplierId: 'ncc2', biMat: 'c'.repeat(24), moLuc: new Date(), nguoiMo: 'Chủ Tiệm', thuHoiLuc: null, soLanXem: 2,
        maNcc: null, maBiMat: null, soLanSai: 0, soLanKhoa: 0, khoaDen: null, tongLanSai: 0, saiLanCuoi: null, createdAt: new Date(), updatedAt: new Date() })
    const xtCu = await goi(router, 'get', '/lien-ket/:supplierId', P, { params: { supplierId: 'ncc2' } })
    const lkCu = xtCu.than?.data?.lienKet || {}
    dung('mở hộp thoại ⇒ tự cấp Mã NCC + Mã bí mật, GIỮ liên kết cũ + lượt xem', MAU_MA_NCC.test(lkCu.maNcc || '') && /^\d{6}$/.test(lkCu.maBiMat || '') && lkCu.ma === `cuahang1.${'c'.repeat(24)}` && lkCu.soLanXem === 2, lkCu)
    dung('liên kết cũ vẫn mở được', (await xem(`cuahang1.${'c'.repeat(24)}`)).ma === 200)
    dung('bộ mã vừa cấp xem được', (await xm(lkCu.maNcc, lkCu.maBiMat)).ma === 200)
    const xtCu2 = await goi(router, 'get', '/lien-ket/:supplierId', P, { params: { supplierId: 'ncc2' } })
    dung('mở lại hộp thoại ⇒ CÙNG bộ mã (không cấp lại mỗi lần mở)', xtCu2.than?.data?.lienKet?.maNcc === lkCu.maNcc && xtCu2.than?.data?.lienKet?.maBiMat === lkCu.maBiMat)

    nhom('Hai cửa hàng trùng thẻ 2 ký tự')
    let idTrung = ''
    for (let i = 0; i < 200_000 && !idTrung; i++) if (theCuaHang(`cuahangT${i}`) === theCuaHang('cuahang1')) idTrung = `cuahangT${i}`
    REG.store.push({ id: idTrung, code: 'TRUNG', name: 'Trùng thẻ', schema: 'store_trung', status: 'active' })
    const PT = taoCuaHang('store_trung', phieuThat.map(r => ({ ...r })), nccThat.map(r => ({ ...r, name: `${r.name} (cửa hàng trùng thẻ)` })))
    const bt = await goi(router, 'post', '/lien-ket/:supplierId', PT, { params: { supplierId: 'ncc1' }, schemaPhien: 'store_trung', storeId: idTrung })
    const lkT = bt.than?.data?.lienKet || {}
    dung('cửa hàng khác mà trùng thẻ ⇒ mã NCC cùng 2 ký tự đầu', !!idTrung && lkT.maNcc?.slice(0, 2) === lk3.maNcc.slice(0, 2), [idTrung, lkT.maNcc, lk3.maNcc])
    const xT = await xm(lkT.maNcc, lkT.maBiMat)
    dung('tra ra ĐÚNG cửa hàng mang mã (không lẫn sang cửa hàng kia)', xT.ma === 200 && /trùng thẻ/.test(xT.than?.data?.ncc?.ten || '') && PT.lienKetLichNcc.rows[0].soLanXem === 1, xT.than?.data?.ncc)
    dung('mã của cửa hàng kia vẫn đúng chỗ', (await xm(lk3.maNcc, lk3.maBiMat)).than?.data?.ncc?.ten === 'Công ty Cung Ứng Một')
    dung('mã bí mật của cửa hàng này KHÔNG mở được mã NCC cửa hàng kia', lkT.maBiMat === lk3.maBiMat || saiChung(await xm(lk3.maNcc, lkT.maBiMat)))

    nhom('Cửa hàng ngừng hoạt động')
    const maNgung = taoMaNcc('cuahang2')
    cuaHangGia.get('store_ngung').lienKetLichNcc.rows.push({ id: 'lk-ngung', supplierId: 'x', biMat: 'd'.repeat(24), maNcc: maNgung, maBiMat: '123456', thuHoiLuc: null, soLanSai: 0, soLanKhoa: 0 })
    dung('đúng mã nhưng cửa hàng ngừng ⇒ 404 chung', saiChung(await xm(maNgung, '123456')))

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

    // ═══ 3. MỘT MÃ CHO CẢ NHÓM NCC + SỐ NGÀY QUÁ KHỨ ═══════════════════════════════════════════════════════════
    nhom('Hộp thoại bản cũ (không gửi số ngày) — không đổi hành vi')
    dung('xem trước không gửi số ngày, NCC chưa có mã ⇒ mọi phiếu như trước', xt0.than?.data?.soNgayQuaKhu === null && lich0?.tuNgay === null, [xt0.than?.data?.soNgayQuaKhu, lich0?.tuNgay])
    const xtMacDinh = await goi(router, 'get', '/lien-ket/:supplierId', P, { params: { supplierId: 'ncc1' }, query: { soNgayQuaKhu: 'mac-dinh' } })
    dung('hộp thoại mới, NCC đang có mã (cấp từ bản cũ, không số ngày) ⇒ giữ "mọi phiếu" của mã đó', xtMacDinh.ma === 200 && xtMacDinh.than?.data?.soNgayQuaKhu === null && xtMacDinh.than?.data?.lienKet?.soNgayQuaKhu === null, xtMacDinh.than?.data?.soNgayQuaKhu)

    nhom('Một mã cho cả nhóm NCC + số ngày quá khứ (route thật)')
    REG.store.push({ id: 'cuahangNhom', code: 'NHOM', name: 'Cửa hàng nhóm', schema: 'store_nhom', status: 'active' })
    const phieuNhom: Dong[] = [
        { id: 'n1', code: 'PN100001', supplierId: 'nA', status: 'completed', paymentStatus: 'unpaid', totalCost: 4_000_000, paidAmount: 0, dueDate: ngayCach(5), createdAt: ngayCach(-10), transactionDate: ngayCach(-10) },
        { id: 'n2', code: 'PN100002', supplierId: 'nA', status: 'completed', paymentStatus: 'unpaid', totalCost: 7_000_000, paidAmount: 0, dueDate: ngayCach(-20), createdAt: ngayCach(-50), transactionDate: ngayCach(-50) },   // nhập 50 ngày trước
        { id: 'n3', code: 'PN100003', supplierId: 'nB', status: 'completed', paymentStatus: 'partial', totalCost: 3_000_000, paidAmount: 1_000_000, dueDate: null, createdAt: ngayCach(-3), transactionDate: ngayCach(-3) },
        { id: 'n4', code: 'PN100004', supplierId: 'nNgoai', status: 'completed', paymentStatus: 'unpaid', totalCost: 9_000_000, paidAmount: 0, dueDate: ngayCach(2), createdAt: ngayCach(-1), transactionDate: ngayCach(-1) },   // NCC KHÔNG trong nhóm
    ]
    const nccNhom: Dong[] = [
        { id: 'nA', code: 'NA1', name: 'Pháp Nhân An', groupId: 'g1', paymentTermType: 'net', paymentTermDays: 15 },
        { id: 'nB', code: 'NB1', name: 'Pháp Nhân Bình', groupId: 'g1' },
        { id: 'nNgoai', code: 'NN1', name: 'NCC Ngoài Nhóm', groupId: null },
    ]
    const PG = taoCuaHang('store_nhom', phieuNhom, nccNhom, null, [{ id: 'g1', name: 'Tập Đoàn Thử' }, { id: 'gRong', name: 'Nhóm Rỗng' }])
    const goiG = (method: string, duong: string, o: Record<string, any> = {}) => goi(router, method, duong, PG, { schemaPhien: 'store_nhom', storeId: 'cuahangNhom', ...o })
    const dongG = () => PG.lienKetLichNcc.rows.find((r: any) => r.groupId === 'g1')

    const gx0 = await goiG('get', '/lien-ket-nhom/:groupId', { params: { groupId: 'g1' }, query: { soNgayQuaKhu: 'mac-dinh' } })
    const lg0 = gx0.than?.data?.xemTruoc
    dung('xem trước nhóm chưa có mã: chọn sẵn 30 ngày, lịch nhóm 2 NCC, tên nhóm', gx0.ma === 200 && gx0.than?.data?.lienKet === null && gx0.than?.data?.soNgayQuaKhu === 30
        && lg0?.laNhom === true && lg0?.thanhVien?.length === 2 && lg0?.ncc?.ten === 'Tập Đoàn Thử' && lg0?.tuNgay === ngayVN(new Date(Date.now() - 29 * NGAY)), gx0.than)
    dung('cửa sổ 30 ngày: phiếu nhập 50 ngày trước KHÔNG lên; chủ shop thấy ngoaiKy (1 phiếu · 7 triệu)',
        lg0?.tomTat?.soPhieu === 2 && lg0?.tomTat?.tongConLai === 6_000_000 && lg0?.ngoaiKy?.so === 1 && lg0?.ngoaiKy?.tien === 7_000_000, [lg0?.tomTat, lg0?.ngoaiKy])
    dung('phiếu / tên NCC ngoài nhóm KHÔNG có trong lịch nhóm', !JSON.stringify(gx0.than).includes('PN100004') && !JSON.stringify(gx0.than).includes('NCC Ngoài Nhóm'))
    const gTatCa = await goiG('get', '/lien-ket-nhom/:groupId', { params: { groupId: 'g1' }, query: { soNgayQuaKhu: 'tat-ca' } })
    dung('chọn "tất cả" ⇒ đủ 3 phiếu, không có phiếu ngoài kỳ', gTatCa.than?.data?.soNgayQuaKhu === null && gTatCa.than?.data?.xemTruoc?.tomTat?.soPhieu === 3 && gTatCa.than?.data?.xemTruoc?.ngoaiKy?.so === 0, gTatCa.than?.data?.xemTruoc?.tomTat)
    const tongTungNcc = (await Promise.all(['nA', 'nB'].map(id => goiG('get', '/lien-ket/:supplierId', { params: { supplierId: id }, query: { soNgayQuaKhu: 'tat-ca' } }))))
        .reduce((s, r) => s + (r.than?.data?.xemTruoc?.tomTat?.tongConLai || 0), 0)
    dung('lịch nhóm "tất cả" = Σ lịch riêng từng NCC trong nhóm (không rơi, không đếm đôi)', gTatCa.than?.data?.xemTruoc?.tomTat?.tongConLai === tongTungNcc && tongTungNcc === 13_000_000, [gTatCa.than?.data?.xemTruoc?.tomTat?.tongConLai, tongTungNcc])
    const gSai = await goiG('get', '/lien-ket-nhom/:groupId', { params: { groupId: 'g1' }, query: { soNgayQuaKhu: '0' } })
    const gKhong = await goiG('get', '/lien-ket-nhom/:groupId', { params: { groupId: 'g-khong-co' }, query: { soNgayQuaKhu: 'mac-dinh' } })
    const gIdSai = await goiG('get', '/lien-ket-nhom/:groupId', { params: { groupId: 'a b;--' } })
    dung('số ngày sai ⇒ 400; nhóm không có ⇒ 404; mã nhóm lạ ⇒ 400', gSai.ma === 400 && gKhong.ma === 404 && gIdSai.ma === 400, [gSai.ma, gKhong.ma, gIdSai.ma])

    const gb = await goiG('post', '/lien-ket-nhom/:groupId', { params: { groupId: 'g1' }, body: { soNgayQuaKhu: 30 } })
    const lkg = gb.than?.data?.lienKet || {}
    dung('cấp mã nhóm: Mã NCC + Mã bí mật, dòng mang groupId KHÔNG supplierId, nhớ 30 ngày',
        gb.ma === 200 && gb.than?.data?.moi === true && MAU_MA_NCC.test(lkg.maNcc || '') && /^\d{6}$/.test(lkg.maBiMat || '') && lkg.soNgayQuaKhu === 30
        && !dongG()?.supplierId && dongG()?.soNgayQuaKhu === 30, gb.than)
    const gb2lan = await goiG('post', '/lien-ket-nhom/:groupId', { params: { groupId: 'g1' }, body: { soNgayQuaKhu: 90 } })
    dung('bấm cấp lần hai ⇒ trả lại mã cũ, KHÔNG đổi số ngày, vẫn MỘT dòng nhóm', gb2lan.than?.data?.moi === false && gb2lan.than?.data?.lienKet?.maNcc === lkg.maNcc && dongG()?.soNgayQuaKhu === 30
        && PG.lienKetLichNcc.rows.filter((r: any) => r.groupId === 'g1').length === 1)
    const nkG = PG.auditLog.rows.filter((x: any) => x.action === 'lich_ncc_bat')
    dung('nhật ký ghi đối tượng SupplierGroup + số ngày, không ghi mã', nkG.length === 1 && nkG[0].entity === 'SupplierGroup' && nkG[0].entityId === 'g1' && JSON.parse(nkG[0].details).soNgayQuaKhu === 30 && !nkG[0].details.includes(lkg.maNcc), nkG)
    const gCapSai = await goiG('post', '/lien-ket-nhom/:groupId', { params: { groupId: 'gRong' }, body: { soNgayQuaKhu: 'mot thang' } })
    const gCapKhong = await goiG('post', '/lien-ket-nhom/:groupId', { params: { groupId: 'g-khong-co' }, body: { soNgayQuaKhu: 30 } })
    dung('cấp mã với số ngày sai ⇒ 400; nhóm không có ⇒ 404; không đẻ dòng', gCapSai.ma === 400 && gCapKhong.ma === 404 && PG.lienKetLichNcc.rows.length === 1, [gCapSai.ma, gCapKhong.ma])

    const gxem = await xm(lkg.maNcc, lkg.maBiMat)
    const dg = gxem.than?.data
    const dongDg: any[] = [...(dg?.ngay || []).flatMap((n: any) => n.phieu), ...(dg?.chuaHen || [])]
    dung('NCC gõ mã nhóm ⇒ thấy phiếu CẢ nhóm trong 30 ngày, mỗi phiếu ghi tên NCC', gxem.ma === 200 && dg?.laNhom === true && dg?.tomTat?.soPhieu === 2
        && dongDg.map(p => `${p.ma}:${p.ncc}`).sort().join('|') === 'PN100001:Pháp Nhân An|PN100003:Pháp Nhân Bình', dongDg)
    dung('trang NCC có cửa sổ (tuNgay, 30 ngày) nhưng KHÔNG có số phiếu cũ hơn (ngoaiKy)', !!dg?.tuNgay && dg?.soNgayQuaKhu === 30 && !('ngoaiKy' in (dg || {})), Object.keys(dg || {}))
    dung('cùng tóm tắt với xem trước của chủ shop (cùng 30 ngày)', JSON.stringify(dg?.tomTat) === JSON.stringify(lg0?.tomTat), [dg?.tomTat, lg0?.tomTat])
    const chuoiG = JSON.stringify(gxem.than)
    dung('KHÔNG lộ phiếu / tên NCC ngoài nhóm, id nội bộ NCC / nhóm, mã bí mật', !chuoiG.includes('PN100004') && !chuoiG.includes('NCC Ngoài Nhóm') && !chuoiG.includes('"nA"') && !chuoiG.includes('"g1"') && !chuoiG.includes(`"${lkg.maBiMat}"`))
    dung('đếm lượt xem trên dòng nhóm', dongG()?.soLanXem === 1, dongG()?.soLanXem)

    const gsn = await goiG('post', '/lien-ket-nhom/:groupId/so-ngay', { params: { groupId: 'g1' }, body: { soNgayQuaKhu: null } })
    const sauDoi = await xm(lkg.maNcc, lkg.maBiMat)
    dung('đổi sang "tất cả" ⇒ GIỮ mã, NCC thấy đủ 3 phiếu ngay', gsn.ma === 200 && gsn.than?.data?.lienKet?.maNcc === lkg.maNcc && gsn.than?.data?.lienKet?.maBiMat === lkg.maBiMat
        && gsn.than?.data?.lienKet?.soNgayQuaKhu === null && sauDoi.than?.data?.tomTat?.soPhieu === 3 && sauDoi.than?.data?.tuNgay === null, [gsn.than, sauDoi.than?.data?.tomTat])
    const gsnSai = await Promise.all([{}, { soNgayQuaKhu: 0 }, { soNgayQuaKhu: -3 }, { soNgayQuaKhu: 2.5 }, { soNgayQuaKhu: 'abc' }, { soNgayQuaKhu: 4000 }]
        .map(b => goiG('post', '/lien-ket-nhom/:groupId/so-ngay', { params: { groupId: 'g1' }, body: b })))
    dung('đổi số ngày thiếu / sai ⇒ 400, giữ nguyên', gsnSai.every(r => r.ma === 400) && dongG()?.soNgayQuaKhu === null, gsnSai.map(r => r.ma))
    await goiG('post', '/lien-ket-nhom/:groupId/so-ngay', { params: { groupId: 'g1' }, body: { soNgayQuaKhu: '7' } })
    dung('đổi sang 7 ngày (gửi dạng chuỗi) ⇒ NCC chỉ còn thấy phiếu 3 ngày trước', dongG()?.soNgayQuaKhu === 7 && (await xm(lkg.maNcc, lkg.maBiMat)).than?.data?.tomTat?.soPhieu === 1)
    const nkSn = PG.auditLog.rows.filter((x: any) => x.action === 'lich_ncc_so_ngay')
    dung('nhật ký đổi số ngày ghi trước / sau', nkSn.length === 2 && JSON.parse(nkSn[1].details).truoc === null && JSON.parse(nkSn[1].details).sau === 7, nkSn.map((x: any) => x.details))
    const gdm = await goiG('post', '/lien-ket-nhom/:groupId/doi-ma', { params: { groupId: 'g1' } })
    const lkg2 = gdm.than?.data?.lienKet || {}
    dung('đổi mã nhóm ⇒ mã mới, GIỮ cửa sổ 7 ngày, mã cũ chết', gdm.ma === 200 && !!lkg2.maNcc && lkg2.maNcc !== lkg.maNcc && lkg2.soNgayQuaKhu === 7 && saiChung(await xm(lkg.maNcc, lkg.maBiMat)), gdm.than)
    const snTat = await goiG('post', '/lien-ket/:supplierId/so-ngay', { params: { supplierId: 'nB' }, body: { soNgayQuaKhu: 30 } })
    dung('đổi số ngày khi NCC chưa có mã ⇒ 409 hướng dẫn cấp mã', snTat.ma === 409, snTat.than)

    const gRieng = await goiG('post', '/lien-ket/:supplierId', { params: { supplierId: 'nA' }, body: { soNgayQuaKhu: 'tat-ca' } })
    const lkA = gRieng.than?.data?.lienKet || {}
    const xemA = await xm(lkA.maNcc, lkA.maBiMat)
    dung('NCC trong nhóm vẫn có mã RIÊNG song song — chỉ thấy phiếu của mình', gRieng.ma === 200 && lkA.maNcc !== lkg2.maNcc && lkA.soNgayQuaKhu === null
        && xemA.than?.data?.laNhom === false && xemA.than?.data?.tomTat?.soPhieu === 2 && !JSON.stringify(xemA.than).includes('Pháp Nhân Bình'), xemA.than?.data?.tomTat)
    const dsG = await goiG('get', '/lien-ket', { ai: 'xemhan' })
    dung('danh sách trạng thái tách NCC và nhóm, kèm số ngày, KHÔNG kèm mã', dsG.ma === 200 && dsG.than?.data?.length === 1 && dsG.than.data[0].supplierId === 'nA'
        && dsG.than?.nhom?.length === 1 && dsG.than.nhom[0].groupId === 'g1' && dsG.than.nhom[0].dangMo === true && dsG.than.nhom[0].soNgayQuaKhu === 7
        && !JSON.stringify(dsG.than).includes(lkg2.maNcc) && !JSON.stringify(dsG.than).includes(lkA.maNcc), dsG.than)

    PG.supplier.rows.find((r: any) => r.id === 'nB').groupId = null
    await goiG('post', '/lien-ket-nhom/:groupId/so-ngay', { params: { groupId: 'g1' }, body: { soNgayQuaKhu: 'tat-ca' } })
    const gRa = await xm(lkg2.maNcc, lkg2.maBiMat)
    dung('NCC rời nhóm (trang Nhà cung cấp) ⇒ lịch nhóm thôi hiện NCC đó', gRa.ma === 200 && gRa.than?.data?.thanhVien?.length === 1 && !JSON.stringify(gRa.than).includes('Pháp Nhân Bình') && gRa.than?.data?.tomTat?.soPhieu === 2, gRa.than?.data?.thanhVien)
    const gRong = await goiG('get', '/lien-ket-nhom/:groupId', { params: { groupId: 'gRong' }, query: { soNgayQuaKhu: 'mac-dinh' } })
    dung('nhóm chưa có NCC nào ⇒ 200, lịch rỗng (hộp thoại tự cảnh báo)', gRong.ma === 200 && gRong.than?.data?.xemTruoc?.thanhVien?.length === 0 && gRong.than?.data?.xemTruoc?.tomTat?.soPhieu === 0, gRong.than)

    const gth = await goiG('post', '/lien-ket-nhom/:groupId/thu-hoi', { params: { groupId: 'g1' } })
    dung('thu hồi mã nhóm ⇒ tắt, NCC gõ mã ⇒ 404 chung; mã RIÊNG của NCC trong nhóm vẫn sống', gth.ma === 200 && gth.than?.data?.lienKet?.dangMo === false && saiChung(await xm(lkg2.maNcc, lkg2.maBiMat))
        && (await xm(lkA.maNcc, lkA.maBiMat)).ma === 200)
    const gb3 = await goiG('post', '/lien-ket-nhom/:groupId', { params: { groupId: 'g1' }, body: { soNgayQuaKhu: 60 } })
    const lkg3 = gb3.than?.data?.lienKet || {}
    dung('cấp lại sau thu hồi ⇒ bộ mã MỚI, số ngày theo lần cấp này (60), vẫn MỘT dòng nhóm', gb3.than?.data?.moi === true && lkg3.maNcc !== lkg2.maNcc && lkg3.soNgayQuaKhu === 60
        && PG.lienKetLichNcc.rows.filter((r: any) => r.groupId === 'g1').length === 1, gb3.than)
    PG.supplierGroup.rows.splice(PG.supplierGroup.rows.findIndex((r: any) => r.id === 'g1'), 1)
    dung('nhóm bị xoá sau khi gửi mã ⇒ 404 chung', saiChung(await xm(lkg3.maNcc, lkg3.maBiMat)))
    PG.lienKetLichNcc.rows.push({ id: 'lk-hong', biMat: 'e'.repeat(24), maNcc: taoMaNcc('cuahangNhom'), maBiMat: '135790', thuHoiLuc: null, soLanSai: 0, soLanKhoa: 0 })
    dung('dòng hỏng (không NCC, không nhóm) ⇒ 404 chung, không 500', saiChung(await xm(PG.lienKetLichNcc.rows[PG.lienKetLichNcc.rows.length - 1].maNcc, '135790')))

    nhom('Nhóm + số ngày: quyền, chưa migrate')
    const capDuongMoi: [string, string][] = [['post', '/lien-ket/:supplierId/so-ngay'], ['get', '/lien-ket-nhom/:groupId'], ['post', '/lien-ket-nhom/:groupId'],
        ['post', '/lien-ket-nhom/:groupId/doi-ma'], ['post', '/lien-ket-nhom/:groupId/thu-hoi'], ['post', '/lien-ket-nhom/:groupId/so-ngay']]
    dung('route nhóm + đổi số ngày: authMiddleware đứng đầu, đòi đúng suppliers.edit',
        capDuongMoi.every(([m, d]) => cacBuoc(router, m, d)[0] === authMiddleware && JSON.stringify((cacBuoc(router, m, d)[1] as any)?.quyenCan) === '["suppliers.edit"]'))
    const qG = async (ai: string, method: string, duong: string) => (await goiG(method, duong, { ai, params: { groupId: 'gRong', supplierId: 'nA' }, body: { soNgayQuaKhu: 30 } })).ma
    dung('thu ngân / chỉ xem hạn KHÔNG lấy / cấp / đổi số ngày mã nhóm', (await qG('tn', 'get', '/lien-ket-nhom/:groupId')) === 403 && (await qG('tn', 'post', '/lien-ket-nhom/:groupId')) === 403
        && (await qG('xemhan', 'get', '/lien-ket-nhom/:groupId')) === 403 && (await qG('xemhan', 'post', '/lien-ket/:supplierId/so-ngay')) === 403)
    dung('quyền lẻ suppliers.edit ⇒ lấy mã nhóm được', (await qG('suancc', 'get', '/lien-ket-nhom/:groupId')) === 200)
    const loiCotNhom = Object.assign(new Error('The column `LienKetLichNcc.groupId` does not exist in the current database.'), { code: 'P2022', meta: { column: 'LienKetLichNcc.groupId' } })
    dung('thiếu cột groupId / soNgayQuaKhu (bản mới lên, chưa migrate) ⇒ coi là "đang cập nhật" (503), không 500',
        cotLienKetChuaCo(loiCotNhom) && cotLienKetChuaCo({ code: 'P2022', message: 'The column `soNgayQuaKhu` does not exist' }) && !cotLienKetChuaCo({ code: 'P2025', message: 'groupId' }))
    REG.store.push({ id: 'cuahang5', code: 'COT2', name: 'Thiếu cột nhóm', schema: 'store_thieucot2', status: 'active' })
    const PTC2 = taoCuaHang('store_thieucot2', [], [{ id: 'ncc1', code: 'X', name: 'X' }], (() => {
        const nem = async () => { throw loiCotNhom }
        return { rows: [], findMany: nem, findFirst: nem, findUnique: nem, create: nem, update: nem, updateMany: nem }
    })(), [{ id: 'g1', name: 'N' }])
    const oTc = { schemaPhien: 'store_thieucot2', storeId: 'cuahang5' }
    const tcG1 = await goi(router, 'get', '/lien-ket-nhom/:groupId', PTC2, { params: { groupId: 'g1' }, ...oTc })
    const tcG2 = await goi(router, 'post', '/lien-ket-nhom/:groupId', PTC2, { params: { groupId: 'g1' }, ...oTc })
    const tcG3 = await goi(router, 'get', '/lien-ket', PTC2, oTc)
    dung('thiếu cột nhóm: hộp thoại vẫn mở (chuaSanSang), cấp mã ⇒ 503, danh sách ⇒ rỗng', tcG1.ma === 200 && tcG1.than?.data?.chuaSanSang === true && tcG2.ma === 503
        && tcG3.ma === 200 && tcG3.than?.chuaSanSang === true && Array.isArray(tcG3.than?.nhom), [tcG1.ma, tcG2.ma, tcG3.than])

    console.log(`\n${tong - loi}/${tong} ca đạt`)
    if (loi) process.exit(1)
}

main().catch(e => { console.error('LỖI BỘ SOÁT:', e); process.exit(1) })
