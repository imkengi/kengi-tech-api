/**
 * Bộ soát BÁO GIÁ (02/12/2026) — lib/baoGia.ts + routes/quotations.ts.
 *   npx tsx scripts/check-bao-gia.ts      (nằm trong npm run check:all)
 *
 * Canh:
 *  - Tiền do MÁY CHỦ tính: tạm tính = Σ dòng (sau giảm dòng), giảm cả đơn (% thắng tiền), VAT tính trên phần SAU giảm;
 *    tổng người gửi lên bị bỏ qua. Hàng ghi chữ tự do (app Android) dùng tạm tính người nhập; tổng không bao giờ âm.
 *  - `discount` đọc ra luôn là TIỀN — đúng cho bản ghi cũ của web (lưu %) lẫn của app (lưu tiền).
 *  - App Android: `items` trả về là CHUỖI (bản cũ trả mảng ⇒ app không giải mã nổi danh sách), có `total`;
 *    gửi `items: null`, tổng âm, PUT nguyên đối tượng ⇒ không 400, không mất trạng thái.
 *  - Hạn báo giá theo NGÀY VN (lưu 12:00 trưa VN), ngày không có thật ⇒ 400; «hết hạn» suy ra, lọc khớp hiển thị.
 *  - Trạng thái: mốc gửi/chốt/từ chối, lý do từ chối, mở lại xoá mốc; PUT thiếu status KHÔNG đặt lại «nháp».
 *  - «Bán ở POS»: VAT gộp vào đơn giá để khách trả ĐÚNG tổng báo giá; dòng không mã/mã đã xoá bị bỏ kèm lý do, giảm chia
 *    theo tỉ lệ; báo giá chữ tự do / đã từ chối không chuyển; mã khách đã xoá không gửi sang POS.
 *  - Phiếu bán tìm theo ghi chú «Theo báo giá <mã>» đúng biên (QT-0005 ≠ QT-00051); đọc hỏng ⇒ không nói «chưa bán».
 *  - Quyền THẬT (requirePermission): nhân viên xem/tạo/sửa/lên đơn được nhưng KHÔNG xoá; thu ngân không vào được.
 *  - Thống kê theo ngày VN; cột thiếu được bù MỘT lần mỗi client (bản cũ ALTER ở mọi lần mở danh sách).
 *
 * Dữ liệu GIẢ hoàn toàn (repo BE công khai). Không DB: lib/prisma được thay TRƯỚC khi nạp router; chạy handler THẬT.
 */
import Module from 'module'
import {
    chuanHoaDong, docDongHang, tinhTienBaoGia, hanBaoGia, trangThaiHienThi, hinhBaoGia, mocTrangThai, gioPOSTuBaoGia,
    ghiChuCoMa,
} from '../src/lib/baoGia'
import { ngayVN, mocNgayLoc } from '../src/lib/vnTime'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}
const nhom = (ten: string) => console.log(`\n── ${ten}`)
const NGAY = 86_400_000

// ─── CSDL giả ─────────────────────────────────────────────────────────────────
type Dong = Record<string, any>
const giaTri = (v: any) => (v instanceof Date ? v.getTime() : v)
const soMoc = (v: any) => (v instanceof Date ? v.getTime() : typeof v === 'string' ? Date.parse(v) : v)
function khopDieuKien(v: any, dk: any): boolean {
    if (dk === null) return v === null || v === undefined
    if (dk instanceof Date) return soMoc(v) === dk.getTime()
    if (typeof dk === 'object') {
        if ('in' in dk) return dk.in.includes(v)
        if ('contains' in dk) {
            const a = String(v ?? ''), b = String(dk.contains)
            return dk.mode === 'insensitive' ? a.toLowerCase().includes(b.toLowerCase()) : a.includes(b)
        }
        if (v === null || v === undefined) return false
        const x = soMoc(v)
        if (dk.gte !== undefined && !(x >= soMoc(dk.gte))) return false
        if (dk.lt !== undefined && !(x < soMoc(dk.lt))) return false
        return true
    }
    return v === dk
}
const khop = (r: Dong, where: any): boolean => Object.entries(where || {}).every(([k, dk]) =>
    k === 'OR' ? (dk as any[]).some(w => khop(r, w))
        : k === 'AND' ? (dk as any[]).every(w => khop(r, w))
            : khopDieuKien(r[k], dk))
function sapXep(ds: Dong[], orderBy: any): Dong[] {
    if (!orderBy) return ds
    const [k, huong] = Object.entries(orderBy)[0] as [string, string]
    return [...ds].sort((a, b) => {
        const x = giaTri(a[k]), y = giaTri(b[k])
        return x === y ? 0 : (x < y ? -1 : 1) * (huong === 'desc' ? -1 : 1)
    })
}
const chon = (r: Dong, select?: any) =>
    select ? Object.fromEntries(Object.keys(select).filter(k => select[k]).map(k => [k, r[k]])) : { ...r }

let soThuTu = 0
function bang(ten: string, rows: Dong[] = [], o: { duyNhat?: string[]; hongDoc?: () => boolean } = {}) {
    const doc = () => { if (o.hongDoc?.()) throw new Error(`đọc ${ten} hỏng (giả)`) }
    const trung = (r: Dong, bo?: Dong) => (o.duyNhat || []).some(k => r[k] != null && rows.some(x => x !== bo && x[k] === r[k]))
    return {
        rows,
        findMany: async (a: any = {}) => {
            doc()
            let ds = sapXep(rows.filter(r => khop(r, a.where)), a.orderBy)
            if (a.take) ds = ds.slice(0, a.take)
            return ds.map(r => chon(r, a.select))
        },
        findUnique: async (a: any) => { doc(); const r = rows.find(x => khop(x, a.where)); return r ? chon(r, a.select) : null },
        create: async (a: any) => {
            const r: Dong = { id: `${ten}-${++soThuTu}`, createdAt: new Date(), updatedAt: new Date(), ...a.data }
            if (trung(r)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
            rows.push(r)
            return chon(r, a.select)
        },
        update: async (a: any) => {
            const r = rows.find(x => khop(x, a.where))
            if (!r) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' })
            Object.assign(r, a.data, { updatedAt: new Date() })
            return chon(r, a.select)
        },
        delete: async (a: any) => {
            const i = rows.findIndex(x => khop(x, a.where))
            if (i < 0) throw Object.assign(new Error('Record to delete does not exist'), { code: 'P2025' })
            return rows.splice(i, 1)[0]
        },
    }
}

const COT_GOC = ['id', 'code', 'customerName', 'customerPhone', 'items', 'totalAmount', 'status', 'validUntil', 'notes', 'createdAt', 'updatedAt']
const COT_DU = [...COT_GOC, 'customerEmail', 'subtotal', 'discount', 'customerId', 'customerAddress', 'customerCompany', 'customerTaxId',
    'discountPercent', 'taxRate', 'taxAmount', 'createdById', 'createdByName', 'sentAt', 'acceptedAt', 'rejectedAt', 'rejectReason', 'convertedAt']
let docTxHong = false
function taoCuaHang(cot: string[] = COT_DU) {
    let seq = 0
    const p: any = {
        quotation: bang('qt', [], { duyNhat: ['code'] }),
        user: bang('user', [
            { id: 'chu', name: 'Chủ Tiệm Giả', role: 'admin', email: 'chu@vi-du.vn', permissions: null },
            { id: 'ql', name: 'Quản Lý Giả', role: 'manager', email: 'ql@vi-du.vn', permissions: null },
            { id: 'nv', name: 'Nhân Viên Giả', role: 'staff', email: 'nv@vi-du.vn', permissions: null },
            { id: 'tn', name: 'Thu Ngân Giả', role: 'cashier', email: 'tn@vi-du.vn', permissions: null },
            { id: 'chixem', name: 'Chỉ Xem', role: 'staff', email: 'cx@vi-du.vn', permissions: JSON.stringify(['quotations.view']) },
        ]),
        product: bang('sp', [
            { id: 'sp1', name: 'Máy Giả A', sku: 'GIA-A' },
            { id: 'sp2', name: 'Phụ Kiện Giả B', sku: 'GIA-B' },
        ]),
        customer: bang('kh', [{ id: 'kh1', name: 'Công Ty Giả', phone: '0900000001' }]),
        transaction: bang('tx', [], { hongDoc: () => docTxHong }),
        cotCo: new Set(cot),
        soAlter: 0,
        soDocCot: 0,
        $queryRawUnsafe: async (sql: string) => {
            if (/information_schema\.columns/.test(sql)) { p.soDocCot++; return [...p.cotCo].map((c: string) => ({ c })) }
            if (/SELECT is_called/.test(sql)) return [{ is_called: true }]
            if (/nextval/.test(sql)) return [{ n: ++seq }]
            throw new Error('SQL lạ trong bộ soát: ' + sql)
        },
        $executeRawUnsafe: async (sql: string) => {
            const m = sql.match(/ADD COLUMN IF NOT EXISTS "(\w+)"/)
            if (m) { p.soAlter++; p.cotCo.add(m[1]) }
            return 0
        },
    }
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
    default: {}, registryPrisma: {},
    getStorePrisma: () => { throw new Error('bộ soát không dùng getStorePrisma') },
    branchIdToSchema: (id: string) => `branch_${id}`,
    storeCodeToSchema: (id: string) => `branch_${id}`,
    laLoiMatKetNoi: () => false,
    giuClient: async (f: () => unknown) => f(),
})
// eslint-disable-next-line @typescript-eslint/no-var-requires
const router: any = require('../src/routes/quotations').default
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { authMiddleware } = require('../src/middleware/auth')

const cacBuoc = (method: string, duong: string): Function[] =>
    router.stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []
async function goi(P: any, method: string, duong: string, o: { ai?: string; params?: any; query?: any; body?: any } = {}) {
    const buoc = cacBuoc(method, duong)
    if (!buoc.length) throw new Error(`không thấy route ${method} ${duong}`)
    const ai = P.user.rows.find((u: any) => u.id === (o.ai || 'chu'))
    const req: any = {
        params: o.params || {}, query: o.query || {}, body: o.body === undefined ? {} : JSON.parse(JSON.stringify(o.body)),
        headers: {}, method: method.toUpperCase(), storePrisma: P,
        user: { userId: ai.id, email: ai.email, role: ai.role, storeId: 'cuahang1', branchSchema: 'store_thu', isMainBranch: true },
    }
    const res: any = { ma: 200, than: null, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    const chay = buoc[0] === authMiddleware ? buoc.slice(1) : buoc
    for (const b of chay) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }
    // Đi qua JSON như HTTP thật (Date ⇒ chuỗi ISO)
    return { ma: res.ma, than: res.than == null ? res.than : JSON.parse(JSON.stringify(res.than)) }
}

async function main() {
    const homNay = ngayVN()
    const ngayCach = (n: number) => ngayVN(new Date(Date.now() + n * NGAY))

    // ═══ 1. Hàm thuần ═══════════════════════════════════════════════════════════
    nhom('Dòng hàng + đọc cột items')
    const dCu = chuanHoaDong({ productName: 'Hàng Giả', quantity: 2, unitPrice: 150_000, unit: 'cái', total: 999 })
    dung('Dòng kiểu web cũ {productName, quantity, unitPrice, unit, total}: thành tiền TÍNH LẠI = 300.000 (bỏ total gửi lên)',
        dCu?.lineTotal === 300_000 && dCu.unit === 'cái' && dCu.productId === null, dCu)
    const dGon = chuanHoaDong({ name: 'Gọn', qty: 3, price: 10_000, discount: 50_000 })
    dung('Dòng kiểu gọn {name, qty, price}; giảm dòng vượt thành tiền ⇒ kẹp, thành tiền 0', dGon?.lineTotal === 0 && dGon.discount === 30_000, dGon)
    dung('Dòng trống (không tên, không mã) ⇒ bỏ', chuanHoaDong({ quantity: 1, unitPrice: 5 }) === null)
    const j = docDongHang(JSON.stringify([{ productName: 'A', quantity: 1, unitPrice: 1 }, { productName: '' }]))
    dung('items JSON mảng ⇒ dòng (bỏ dòng trống)', j.dong?.length === 1 && j.chu === null, j)
    const tuDo = docDongHang('[Gấp] 2 máy lạnh + công lắp')
    dung('Chữ tự do của app Android (kể cả bắt đầu bằng «[») ⇒ dong = null, giữ nguyên văn',
        tuDo.dong === null && tuDo.chu === '[Gấp] 2 máy lạnh + công lắp', tuDo)
    dung('items rỗng / null ⇒ báo giá chưa có dòng (dong = [])', docDongHang('').dong?.length === 0 && docDongHang(null).dong?.length === 0)

    nhom('Tính tiền')
    const dong3 = docDongHang([
        { productId: 'sp1', productName: 'Máy Giả A', quantity: 2, unitPrice: 1_000_000 },
        { productId: 'sp2', productName: 'Phụ Kiện Giả B', quantity: 3, unitPrice: 150_000, discount: 50_000 },
        { productName: 'Công lắp đặt', quantity: 1, unitPrice: 300_000 },
    ]).dong
    const t1 = tinhTienBaoGia({ dong: dong3, giamPhanTram: 10, giam: 999_999, thueSuat: 8 })
    dung('Σ dòng 2.700.000; giảm 10% (thắng số tiền gửi kèm) = 270.000; VAT 8% trên 2.430.000 = 194.400; tổng 2.624.400',
        t1.subtotal === 2_700_000 && t1.discount === 270_000 && t1.taxAmount === 194_400 && t1.totalAmount === 2_624_400 && t1.discountPercent === 10 && t1.taxRate === 8, t1)
    const t2 = tinhTienBaoGia({ dong: null, tamTinhNhap: 100_000, giam: 150_000 })
    dung('Chữ tự do: tạm tính người nhập; giảm > tạm tính ⇒ kẹp, tổng 0 (app cũ gửi tổng ÂM)', t2.subtotal === 100_000 && t2.discount === 100_000 && t2.totalAmount === 0, t2)
    const t3 = tinhTienBaoGia({ dong: dong3, giam: 200_000, thueSuat: 0 })
    dung('VAT 0 ⇒ không thuế, taxRate null; giảm tiền giữ nguyên', t3.taxAmount === 0 && t3.taxRate === null && t3.totalAmount === 2_500_000 && t3.discountPercent === null, t3)

    nhom('Hạn báo giá theo ngày VN')
    const h1 = hanBaoGia('2026-12-20')
    dung('«2026-12-20» ⇒ lưu 12:00 trưa VN (05:00Z) — cắt 10 ký tự ISO (app) vẫn là 2026-12-20', h1 instanceof Date && h1.toISOString() === '2026-12-20T05:00:00.000Z', h1)
    const h2 = hanBaoGia('2026-12-31T18:30:00.000Z')
    dung('ISO đủ giờ 01:30 sáng 01/01 giờ VN ⇒ ngày VN 2027-01-01', h2 instanceof Date && h2.toISOString().slice(0, 10) === '2027-01-01', h2)
    dung('Ngày không có thật «2026-02-31» ⇒ sai (V8 tự đẩy thành 03/03)', hanBaoGia('2026-02-31') === 'sai')
    dung('Chữ linh tinh ⇒ sai; chuỗi rỗng ⇒ xoá hạn (null); không gửi ⇒ giữ (undefined)',
        hanBaoGia('mai') === 'sai' && hanBaoGia('') === null && hanBaoGia(null) === null && hanBaoGia(undefined) === undefined)

    nhom('Trạng thái hiển thị + mốc')
    dung('Đã gửi, hạn hôm qua ⇒ «expired»', trangThaiHienThi('sent', hanBaoGia(ngayCach(-1)), homNay) === 'expired')
    dung('Đã gửi, hạn HÔM NAY ⇒ vẫn «sent» (hết ngày mới hết hạn)', trangThaiHienThi('sent', hanBaoGia(homNay), homNay) === 'sent')
    dung('Khách đã chốt rồi quá hạn ⇒ vẫn «accepted»', trangThaiHienThi('accepted', hanBaoGia(ngayCach(-5)), homNay) === 'accepted')
    dung('Hạn lưu kiểu cũ 00:00Z (app gửi YYYY-MM-DD trước bản này) ⇒ vẫn đúng ngày',
        trangThaiHienThi('sent', `${homNay}T00:00:00.000Z`, homNay) === 'sent' && trangThaiHienThi('sent', `${ngayCach(-1)}T00:00:00.000Z`, homNay) === 'expired')
    const luc = new Date('2026-12-02T03:00:00Z')
    const m1 = mocTrangThai({ status: 'draft', sentAt: null }, 'accepted', luc)
    dung('Nháp ⇒ chốt thẳng: có cả sentAt lẫn acceptedAt', m1.sentAt === luc && m1.acceptedAt === luc && m1.rejectedAt === null, m1)
    const m2 = mocTrangThai({ status: 'rejected', sentAt: luc, rejectedAt: luc }, 'sent', luc)
    dung('Mở lại (từ chối ⇒ đã gửi): xoá acceptedAt/rejectedAt, giữ sentAt cũ', m2.rejectedAt === null && m2.acceptedAt === null && !('sentAt' in m2), m2)
    dung('Cùng trạng thái ⇒ không đụng mốc', Object.keys(mocTrangThai({ status: 'sent', sentAt: luc }, 'sent', luc)).length === 0)

    nhom('Hình dạng trả về — bản ghi CŨ')
    const cuWeb = hinhBaoGia({ id: 'a', status: 'sent', subtotal: 1_000_000, discount: 10, totalAmount: 900_000, items: '[{"productName":"X","quantity":1,"unitPrice":1000000,"unit":"cái","total":1000000}]' }, homNay)
    dung('Bản ghi web cũ (discount = 10 nghĩa là 10%) ⇒ discount đọc ra 100.000 đồng; items là CHUỖI; total = totalAmount',
        cuWeb.discount === 100_000 && typeof cuWeb.items === 'string' && cuWeb.total === 900_000 && cuWeb.dongHang?.length === 1, cuWeb)
    const cuApp = hinhBaoGia({ id: 'b', status: 'draft', subtotal: 500_000, discount: 50_000, totalAmount: 450_000, items: '2 cái máy giả' }, homNay)
    dung('Bản ghi app cũ (discount = tiền) ⇒ 50.000; chữ tự do ở moTaHang', cuApp.discount === 50_000 && cuApp.dongHang === null && cuApp.moTaHang === '2 cái máy giả', cuApp)

    nhom('Giỏ POS từ báo giá')
    const spMap = new Map([['sp1', { name: 'Máy Giả A', sku: 'GIA-A' }], ['sp2', { name: 'Phụ Kiện Giả B', sku: 'GIA-B' }]])
    const g1 = gioPOSTuBaoGia({ dong: dong3!.slice(0, 2), taxRate: 8, totalAmount: tinhTienBaoGia({ dong: dong3!.slice(0, 2), giamPhanTram: 10, thueSuat: 8 }).totalAmount, sanPham: spMap })
    const tongPOS = (g: typeof g1) => g.dong.reduce((s, d) => s + d.lineTotal, 0) - g.giam
    const tongBG1 = tinhTienBaoGia({ dong: dong3!.slice(0, 2), giamPhanTram: 10, thueSuat: 8 }).totalAmount
    dung('VAT 8% gộp vào đơn giá (1.000.000 ⇒ 1.080.000); mọi khoản giảm gom thành giảm cả đơn ⇒ POS thu ĐÚNG tổng báo giá',
        g1.dong[0]!.unitPrice === 1_080_000 && g1.dong[1]!.unitPrice === 162_000 && tongPOS(g1) === tongBG1 && g1.boQua.length === 0, { g1, tongBG1 })
    const tongBG3 = tinhTienBaoGia({ dong: dong3, giamPhanTram: 10, thueSuat: 8 }).totalAmount
    const g2 = gioPOSTuBaoGia({ dong: dong3!, taxRate: 8, totalAmount: tongBG3, sanPham: spMap })
    // phần đưa sang = thành tiền SAU giảm dòng (2.000.000 + 400.000) / tạm tính 2.700.000 của tổng báo giá
    dung('Dòng không gắn mã ⇒ bỏ kèm lý do; POS thu đúng PHẦN của các dòng đưa sang (giảm dòng ở lại với dòng đó)',
        g2.dong.length === 2 && g2.boQua[0]?.lyDo === 'không gắn mã hàng' && Math.abs(tongPOS(g2) - tongBG3 * 2_400_000 / 2_700_000) <= 1, { g2, tongBG3 })
    const g3 = gioPOSTuBaoGia({ dong: dong3!, taxRate: null, totalAmount: 2_700_000, sanPham: new Map([['sp2', { name: 'Tên Mới', sku: 'MOI' }]]) })
    dung('Mã hàng đã xoá ⇒ bỏ «mã hàng đã bị xoá»; dòng còn lại lấy TÊN/MÃ hiện hành; giảm = đúng 50.000 giảm dòng của nó',
        g3.dong.length === 1 && g3.dong[0]!.productName === 'Tên Mới' && g3.dong[0]!.productSku === 'MOI' && g3.giam === 50_000 && g3.boQua.some(b => b.lyDo === 'mã hàng đã bị xoá'), g3)
    const g4 = gioPOSTuBaoGia({ dong: docDongHang([{ productId: 'sp1', productName: 'A', quantity: 1, unitPrice: 0 }]).dong!, taxRate: null, totalAmount: 0, sanPham: spMap })
    dung('Báo giá 0 đồng ⇒ không chia cho 0, giảm 0', g4.giam === 0 && g4.dong.length === 1, g4)

    nhom('Ghi chú phiếu bán khớp đúng mã')
    dung('«Theo báo giá QT-0005» khớp QT-0005', ghiChuCoMa('Theo báo giá QT-0005', 'QT-0005'))
    dung('«Theo báo giá QT-00051» KHÔNG khớp QT-0005', !ghiChuCoMa('Theo báo giá QT-00051', 'QT-0005'))
    dung('«QT-0005.» cuối câu vẫn khớp; ghi chú rỗng không khớp', ghiChuCoMa('Giao sau, xem QT-0005.', 'QT-0005') && !ghiChuCoMa(null, 'QT-0005'))

    // ═══ 2. Route THẬT ═══════════════════════════════════════════════════════════
    const P = taoCuaHang()

    nhom('Tạo báo giá (web) — máy chủ tự tính')
    const c1 = await goi(P, 'post', '/', {
        ai: 'nv',
        body: {
            customerName: '  Anh Khách Giả ', customerPhone: '0900000002', customerCompany: 'Công Ty Giả', customerTaxId: '0000000000',
            customerId: 'kh1',
            items: [
                { productId: 'sp1', productName: 'Máy Giả A', sku: 'GIA-A', unit: 'cái', quantity: 2, unitPrice: 1_000_000 },
                { productId: 'sp2', productName: 'Phụ Kiện Giả B', quantity: 3, unitPrice: 150_000, discount: 50_000 },
                { productName: 'Công lắp đặt', quantity: 1, unitPrice: 300_000 },
            ],
            discountPercent: 10, discount: 5, taxRate: 8, totalAmount: 1, total: 1, subtotal: 1,
            validUntil: ngayCach(10), notes: 'Giá chưa gồm vận chuyển',
        },
    })
    const q1 = c1.than?.data
    dung('Nhân viên (quyền mặc định) tạo được ⇒ 201, mã QT-0001, người lập = tên trong bảng User',
        c1.ma === 201 && q1?.code === 'QT-0001' && q1.createdByName === 'Nhân Viên Giả' && q1.customerName === 'Anh Khách Giả', c1)
    dung('Tổng do MÁY CHỦ tính (bỏ total = 1 gửi lên): 2.624.400; discount đọc ra là TIỀN 270.000',
        q1?.totalAmount === 2_624_400 && q1.total === 2_624_400 && q1.discount === 270_000 && q1.taxAmount === 194_400 && q1.discountPercent === 10, q1)
    dung('items trả về là CHUỖI (app Android đọc được), dongHang 3 dòng; nháp chưa có sentAt',
        typeof q1?.items === 'string' && q1.dongHang?.length === 3 && q1.status === 'draft' && q1.sentAt == null && q1.trangThai === 'draft', q1)
    dung('Hạn lưu 12:00 trưa VN của ngày đã chọn', q1?.validUntil === `${ngayCach(10)}T05:00:00.000Z`, q1?.validUntil)

    const c403 = await goi(P, 'post', '/', { ai: 'tn', body: { customerName: 'X' } })
    const c403b = await goi(P, 'post', '/', { ai: 'chixem', body: { customerName: 'X' } })
    dung('Thu ngân / người chỉ có quotations.view KHÔNG tạo được (403)', c403.ma === 403 && c403b.ma === 403, [c403.ma, c403b.ma])
    const cSaiHan = await goi(P, 'post', '/', { body: { customerName: 'X', validUntil: '2026-02-31' } })
    const cKhongTen = await goi(P, 'post', '/', { body: { customerName: '   ', items: [] } })
    dung('Hạn không có thật ⇒ 400 nói rõ; thiếu tên khách ⇒ 400', cSaiHan.ma === 400 && /Hạn báo giá/.test(cSaiHan.than?.error) && cKhongTen.ma === 400, [cSaiHan, cKhongTen])

    nhom('App Android (UpsertQuotationRequest, encodeDefaults)')
    const bodyApp = (o: Dong = {}) => ({
        customerName: 'Chị Giả App', customerPhone: '0900000003', customerEmail: null, items: '2 máy giả + công lắp',
        subtotal: 5_000_000, discount: 200_000, total: 4_800_000, status: 'sent', validUntil: ngayCach(20), notes: null, ...o,
    })
    const a1 = await goi(P, 'post', '/', { ai: 'nv', body: bodyApp() })
    const qa = a1.than?.data
    dung('Tạo từ app: chữ tự do giữ nguyên, tạm tính/giảm của người nhập, tổng 4.800.000, có sentAt (tạo là «đã gửi»)',
        a1.ma === 201 && qa.items === '2 máy giả + công lắp' && qa.dongHang === null && qa.totalAmount === 4_800_000 && qa.discount === 200_000 && !!qa.sentAt, a1)
    const a2 = await goi(P, 'post', '/', { ai: 'nv', body: bodyApp({ items: null, subtotal: 100_000, discount: 150_000, total: -50_000, status: 'draft' }) })
    dung('App gửi items: null và tổng ÂM ⇒ KHÔNG 400; giảm kẹp, tổng 0', a2.ma === 201 && a2.than.data.totalAmount === 0 && a2.than.data.items === '', a2)
    const sentAtCu = qa.sentAt
    const a3 = await goi(P, 'put', '/:id', { ai: 'nv', params: { id: qa.id }, body: bodyApp({ discount: 300_000, total: 4_700_000 }) })
    dung('App PUT nguyên đối tượng: tổng 4.700.000, trạng thái + sentAt giữ nguyên',
        a3.ma === 200 && a3.than.data.totalAmount === 4_700_000 && a3.than.data.status === 'sent' && a3.than.data.sentAt === sentAtCu, a3)
    const a4 = await goi(P, 'put', '/:id', { ai: 'nv', params: { id: q1.id }, body: { ...bodyApp(), items: q1.items, subtotal: 999, discount: q1.discount, status: 'draft', customerName: q1.customerName } })
    dung('App sửa báo giá TẠO TỪ WEB (gửi lại chuỗi JSON): tiền vẫn tính từ dòng hàng; % chuyển thành tiền cùng số',
        a4.ma === 200 && a4.than.data.subtotal === 2_700_000 && a4.than.data.discount === 270_000 && a4.than.data.discountPercent === null && a4.than.data.totalAmount === 2_624_400, a4.than?.data)

    nhom('Sửa từng phần (web)')
    const s1 = await goi(P, 'put', '/:id', { params: { id: q1.id }, body: { discountPercent: 10 } })
    const s2 = await goi(P, 'put', '/:id', { params: { id: q1.id }, body: { notes: 'Đổi ghi chú' } })
    dung('PUT chỉ ghi chú: tiền, %, VAT, trạng thái GIỮ NGUYÊN (zod partial không đặt lại «nháp»)',
        s2.ma === 200 && s2.than.data.totalAmount === 2_624_400 && s2.than.data.discountPercent === 10 && s2.than.data.taxRate === 8 && s2.than.data.status === 'draft' && s1.ma === 200, s2.than?.data)
    const s3 = await goi(P, 'put', '/:id', { params: { id: q1.id }, body: { discount: 100_000 } })
    dung('PUT discount (tiền) không kèm % ⇒ chuyển sang giảm tiền; VAT tính lại trên 2.600.000 = 208.000',
        s3.than?.data.discountPercent === null && s3.than.data.discount === 100_000 && s3.than.data.taxAmount === 208_000 && s3.than.data.totalAmount === 2_808_000, s3.than?.data)
    const s4 = await goi(P, 'put', '/:id', { params: { id: q1.id }, body: { taxRate: null } })
    dung('Bỏ VAT ⇒ tổng 2.600.000, giảm 100.000 giữ nguyên', s4.than?.data.taxAmount === 0 && s4.than.data.totalAmount === 2_600_000 && s4.than.data.discount === 100_000, s4.than?.data)
    const s5 = await goi(P, 'put', '/:id', { params: { id: 'khong-co' }, body: { notes: 'x' } })
    const s6 = await goi(P, 'put', '/:id', { params: { id: q1.id }, body: { customerName: '' } })
    const s7 = await goi(P, 'put', '/:id', { params: { id: q1.id }, body: { validUntil: '' } })
    dung('Sửa mã không có ⇒ 404 (bản cũ 500); xoá tên ⇒ 400; gửi hạn rỗng ⇒ xoá hạn',
        s5.ma === 404 && s6.ma === 400 && s7.ma === 200 && s7.than.data.validUntil === null, [s5.ma, s6.ma, s7.than?.data?.validUntil])
    await goi(P, 'put', '/:id', { params: { id: q1.id }, body: { validUntil: ngayCach(10), taxRate: 8, discountPercent: 10 } })

    nhom('Trạng thái')
    const t1r = await goi(P, 'put', '/:id', { ai: 'nv', params: { id: q1.id }, body: { status: 'rejected', rejectReason: 'Giá cao hơn chỗ khác' } })
    dung('Khách từ chối: rejectedAt + sentAt + lý do', t1r.than?.data.status === 'rejected' && !!t1r.than.data.rejectedAt && !!t1r.than.data.sentAt && t1r.than.data.rejectReason === 'Giá cao hơn chỗ khác', t1r.than?.data)
    const lenTuChoi = await goi(P, 'post', '/:id/len-don', { ai: 'nv', params: { id: q1.id } })
    dung('Báo giá đã từ chối ⇒ «Bán ở POS» bị chặn 409', lenTuChoi.ma === 409, lenTuChoi)
    const t2r = await goi(P, 'put', '/:id', { ai: 'nv', params: { id: q1.id }, body: { status: 'sent' } })
    dung('Mở lại ⇒ xoá mốc từ chối + lý do', t2r.than?.data.status === 'sent' && t2r.than.data.rejectedAt === null && t2r.than.data.rejectReason === null, t2r.than?.data)

    nhom('«Bán ở POS»')
    const thu = await goi(P, 'post', '/:id/len-don', { ai: 'tn', params: { id: q1.id } })
    dung('Thu ngân (không có quyền báo giá) ⇒ 403', thu.ma === 403, thu.ma)
    const len = await goi(P, 'post', '/:id/len-don', { ai: 'nv', params: { id: q1.id } })
    const gio = len.than?.data?.gioPOS
    const tongGio = gio ? gio.items.reduce((s: number, i: any) => s + i.lineTotal, 0) - gio.discount : -1
    dung('Nhân viên lên đơn được (quotations.edit): 2 dòng có mã sang POS, dòng «Công lắp đặt» báo bỏ, ghi chú «Theo báo giá QT-0001»',
        len.ma === 200 && gio.items.length === 2 && len.than.data.boQua.length === 1 && gio.notes === 'Theo báo giá QT-0001' && gio.customerId === 'kh1', len.than)
    dung('POS thu đúng phần báo giá của 2 dòng có mã (VAT gộp vào giá, sai số làm tròn ≤ 1đ)',
        Math.abs(tongGio - 2_624_400 * 2_400_000 / 2_700_000) <= 1 && gio.items[0].unitPrice === 1_080_000, { tongGio })
    dung('Báo giá chuyển «Khách chốt» + có convertedAt, acceptedAt', len.than?.data.baoGia.status === 'accepted' && !!len.than.data.baoGia.convertedAt && !!len.than.data.baoGia.acceptedAt)
    const lenApp = await goi(P, 'post', '/:id/len-don', { ai: 'nv', params: { id: qa.id } })
    dung('Báo giá ghi hàng bằng chữ (app) ⇒ 400 nói rõ phải thêm hàng ở POS', lenApp.ma === 400 && /chữ/.test(lenApp.than?.error), lenApp)
    P.customer.rows.length = 0
    const c2 = await goi(P, 'post', '/', { body: { customerName: 'Khách Đã Xoá', customerId: 'kh1', items: [{ productId: 'sp1', productName: 'Máy Giả A', quantity: 1, unitPrice: 500_000 }] } })
    const len2 = await goi(P, 'post', '/:id/len-don', { params: { id: c2.than.data.id } })
    dung('Mã khách đã bị xoá ⇒ không gửi customerId sang POS (tránh phiếu bán hỏng khoá ngoại)', len2.ma === 200 && len2.than.data.gioPOS.customerId === null, len2.than?.data?.gioPOS)

    nhom('Danh sách — lọc, hết hạn, phiếu bán')
    const cHet = await goi(P, 'post', '/', { body: { customerName: 'Khách Quá Hạn', status: 'sent', validUntil: ngayCach(-2), items: [] } })
    const ds = await goi(P, 'get', '/', { ai: 'nv' })
    const hetTrongDs = ds.than?.data?.find((x: any) => x.id === cHet.than.data.id)
    dung('Danh sách: báo giá đã gửi mà quá hạn ⇒ trangThai «expired», status DB vẫn «sent»',
        ds.ma === 200 && hetTrongDs?.trangThai === 'expired' && hetTrongDs.status === 'sent' && ds.than.catBot === false, hetTrongDs)
    const lHet = await goi(P, 'get', '/', { query: { status: 'expired' } })
    const lGui = await goi(P, 'get', '/', { query: { status: 'sent' } })
    dung('Lọc «Hết hạn» lấy được báo giá quá hạn; lọc «Đã gửi» KHÔNG lẫn báo giá quá hạn',
        lHet.than.data.some((x: any) => x.id === cHet.than.data.id) && !lGui.than.data.some((x: any) => x.id === cHet.than.data.id) && lGui.than.data.some((x: any) => x.id === qa.id),
        { het: lHet.than.data.map((x: any) => x.code), gui: lGui.than.data.map((x: any) => x.code) })
    const lTim = await goi(P, 'get', '/', { query: { search: 'công ty giả' } })
    const lSdt = await goi(P, 'get', '/', { query: { search: '0900000003' } })
    dung('Tìm theo tên công ty (không phân biệt hoa/thường) và theo SĐT', lTim.than.data.some((x: any) => x.id === q1.id) && lSdt.than.data.some((x: any) => x.id === qa.id))
    const thuCx = await goi(P, 'get', '/', { ai: 'chixem' })
    const thuTn = await goi(P, 'get', '/', { ai: 'tn' })
    dung('quotations.view xem được; thu ngân 403', thuCx.ma === 200 && thuTn.ma === 403, [thuCx.ma, thuTn.ma])

    P.transaction.rows.push(
        { id: 'tx1', receiptNumber: 'HD-GIA-1', total: 2_339_000, status: 'completed', createdAt: new Date(), notes: 'Theo báo giá QT-0001' },
        { id: 'tx2', receiptNumber: 'HD-GIA-2', total: 1, status: 'completed', createdAt: new Date(), notes: 'Theo báo giá QT-00012' },
    )
    const dsPB = await goi(P, 'get', '/', {})
    const q1Ds = dsPB.than.data.find((x: any) => x.id === q1.id)
    dung('Phiếu bán tìm theo ghi chú: đúng HD-GIA-1, không lẫn QT-00012', dsPB.than.docPhieuBan === true && q1Ds?.phieuBan?.length === 1 && q1Ds.phieuBan[0].receiptNumber === 'HD-GIA-1', q1Ds?.phieuBan)
    docTxHong = true
    const dsHong = await goi(P, 'get', '/', {})
    docTxHong = false
    const q1Hong = dsHong.than?.data?.find((x: any) => x.id === q1.id)
    dung('Đọc phiếu bán hỏng ⇒ vẫn 200, docPhieuBan = false, KHÔNG có phieuBan (không được nói «chưa bán»)',
        dsHong.ma === 200 && dsHong.than.docPhieuBan === false && q1Hong && !('phieuBan' in q1Hong), dsHong.than?.docPhieuBan)
    const mot = await goi(P, 'get', '/:id', { params: { id: q1.id } })
    const motKhong = await goi(P, 'get', '/:id', { params: { id: 'khong-co' } })
    dung('GET /:id trả một báo giá (kèm phiếu bán); mã không có ⇒ 404', mot.ma === 200 && mot.than.data.phieuBan?.length === 1 && motKhong.ma === 404)

    nhom('Xoá')
    const xNv = await goi(P, 'delete', '/:id', { ai: 'nv', params: { id: qa.id } })
    dung('Nhân viên quyền mặc định KHÔNG xoá được (403)', xNv.ma === 403, xNv.ma)
    const xDaLen = await goi(P, 'delete', '/:id', { ai: 'ql', params: { id: q1.id } })
    dung('Báo giá đã sang POS ⇒ 409, giữ làm lịch sử', xDaLen.ma === 409, xDaLen)
    const xOk = await goi(P, 'delete', '/:id', { ai: 'ql', params: { id: qa.id } })
    const xLai = await goi(P, 'delete', '/:id', { ai: 'ql', params: { id: qa.id } })
    dung('Quản lý xoá được báo giá thường; xoá lần hai ⇒ 404 (bản cũ 500)', xOk.ma === 200 && xLai.ma === 404, [xOk.ma, xLai.ma])

    nhom('Thống kê theo ngày VN')
    const P2 = taoCuaHang()
    const dau = mocNgayLoc(homNay, 'dau')
    P2.quotation.rows.push(
        // 00:30 sáng nay giờ VN = HÔM QUA theo UTC — bản cũ xếp nhầm sang hôm qua
        { id: 'k1', code: 'QT-9001', customerName: 'A', items: '', subtotal: 100, discount: 0, taxAmount: 0, totalAmount: 100, status: 'accepted', validUntil: null, createdAt: new Date(dau.getTime() + 30 * 60_000) },
        { id: 'k2', code: 'QT-9002', customerName: 'B', items: '', subtotal: 200, discount: 0, taxAmount: 0, totalAmount: 200, status: 'sent', validUntil: hanBaoGia(ngayCach(2)), createdAt: new Date(dau.getTime() - 3 * NGAY) },
        { id: 'k3', code: 'QT-9003', customerName: 'C', items: '', subtotal: 300, discount: 0, taxAmount: 0, totalAmount: 300, status: 'sent', validUntil: hanBaoGia(ngayCach(-1)), createdAt: new Date(dau.getTime() - 5 * NGAY) },
        { id: 'k4', code: 'QT-9004', customerName: 'D', items: '', subtotal: 400, discount: 0, taxAmount: 0, totalAmount: 400, status: 'draft', validUntil: null, createdAt: new Date(dau.getTime() - 1 * NGAY) },
    )
    const tk = await goi(P2, 'get', '/stats', {})
    const d7 = tk.than?.data
    dung('Báo giá 00:30 sáng nay (giờ VN) nằm ở cột HÔM NAY', d7?.last7Days?.[6]?.date === homNay && d7.last7Days[6].count === 1, d7?.last7Days)
    dung('Quá hạn đếm vào «expired»; còn chờ = 2 (nháp + đã gửi còn hạn) = 600; sắp hết hạn trong 3 ngày = 1',
        d7?.byStatus?.expired === 1 && d7.openCount === 2 && d7.openValue === 600 && d7.expiringIn3Days === 1, d7)
    dung('Tỉ lệ chốt = chốt / đã gửi (bỏ nháp) = 1/3 ⇒ 33%', d7?.conversionRate === 33, d7?.conversionRate)

    nhom('Cột thiếu được bù MỘT lần')
    const P3 = taoCuaHang(COT_GOC)
    await goi(P3, 'get', '/', {})
    const alterLan1 = P3.soAlter
    await goi(P3, 'get', '/', {})
    await goi(P3, 'get', '/stats', {})
    dung('Schema thiếu 17 cột ⇒ lần đầu ALTER đúng 17 cột; các lần sau KHÔNG đọc/ALTER lại',
        alterLan1 === 17 && P3.soAlter === 17 && P3.soDocCot === 1, { alterLan1, sau: P3.soAlter, doc: P3.soDocCot })
    const P4 = taoCuaHang()
    await goi(P4, 'get', '/', {})
    dung('Schema đủ cột ⇒ 0 lệnh ALTER', P4.soAlter === 0, P4.soAlter)

    console.log(`\n${tong - loi}/${tong} ca đạt`)
    if (loi) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
