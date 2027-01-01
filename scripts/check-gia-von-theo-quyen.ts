/**
 * Bộ soát GIÁ VỐN THEO QUYỀN (29/12/2026 — chủ shop: «theo phân quyền chứ»).
 *   npx tsx scripts/check-gia-von-theo-quyen.ts
 *
 * Người không có ô «Giá vốn» / «Lợi nhuận» không được nhận giá vốn, lãi, giá nhập từ máy chủ. Quy tắc ô nào thấy gì: lib/anTruongTheoQuyen.ts.
 * Chạy route THẬT qua Express, chỉ thay phần đăng nhập và CSDL. Bốn cách soi, cách sau bắt thứ cách trước bỏ sót:
 *  1. KÊ TRƯỜNG: câu trả lời của người thiếu quyền = câu của chủ BỚT đúng những trường đã kê ở DUONG. Thiếu một trường khác, hay
 *     còn một trường đã kê ⇒ đỏ (vừa canh lộ, vừa canh ẩn quá tay).
 *  2. ĐỔI VỐN: dựng hai CSDL giống hệt nhau, chỉ khác mọi con số tiền vốn. Người thiếu quyền phải nhận hai câu trả lời Y NHƯ NHAU —
 *     bắt cả khi vốn lọt ra dưới tên trường lạ, qua thứ tự sắp xếp, qua bộ lọc. Chủ phải nhận hai câu KHÁC nhau (nếu không thì
 *     dữ liệu thử không chạm tới giá vốn, ca đó vô nghĩa).
 *  3. BỘ ĐỆM: hỏi chủ trước rồi người thiếu quyền, và ngược lại — bản của người này không lọt sang người kia.
 *  4. GHI: sửa hàng khi không thấy giá vốn thì giá vốn cũ còn nguyên; sửa đơn đặt hàng thì đơn giá còn nguyên.
 *
 * Đường MỚI trả giá vốn thì thêm một dòng vào DUONG. Câu SQL thô phải khai ở SQL_MAU; câu có cột chưa khai cũng đỏ.
 * Không DB, không mạng ngoài. Mọi số liệu là số bịa.
 */
import express from 'express'
import type { AddressInfo } from 'net'
import productRouter from '../src/routes/products'
import categoryRouter from '../src/routes/categories'
import inventoryRouter from '../src/routes/inventory'
import kiemKhoRouter from '../src/routes/kiemKho'
import transactionRouter from '../src/routes/transactions'
import supplierRouter from '../src/routes/suppliers'
import purchaseOrderRouter from '../src/routes/purchaseOrders'
import supplierReturnRouter from '../src/routes/supplierReturns'
import importReceiptRouter from '../src/routes/importReceipts'
import importDataRouter from '../src/routes/importData'
import bundleRouter from '../src/routes/bundles'
import damagedRouter from '../src/routes/damagedWarehouse'
import customerRouter from '../src/routes/customers'
import onlineOrderRouter from '../src/routes/onlineOrders'
import financialReportRouter from '../src/routes/financialReports'
import accountingRouter from '../src/routes/accounting'
import misaDayRouter from '../src/routes/misaDay'
import returnRouter from '../src/routes/returns'
import notificationRouter, { sendPushToStore } from '../src/routes/notifications'
import strategyRouter from '../src/routes/strategy'
import dashboardRouter from '../src/routes/dashboard'
import { authMiddleware } from '../src/middleware/auth'
import { cacheDel } from '../src/lib/cache'
import { boGiaVonPhieuBan, cheGiaSan } from '../src/lib/anTruongTheoQuyen'
import { chanGiaDuoiSan } from '../src/lib/giaShopee'

let soDat = 0, soHong = 0
const inRa = console.log
console.log = () => { }
/** Lỗi route in ra trong lúc chạy ca — vài ca cố ý làm route báo lỗi, nên chỉ in khi ca đó đỏ. */
let loiIn: string[] = []
console.error = (...a: any[]) => { loiIn.push(a.map(x => x?.stack || x?.message || String(x)).join(' ').split('\n').slice(0, 3).join(' ↵ ').slice(0, 400)) }
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    if (ok) soDat++
    else soHong++
    inRa(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet).slice(0, 700) : ''}`)
    if (!ok) for (const l of loiIn.slice(-2)) inRa('    route in: ' + l)
    loiIn = []
}
const nhom = (ten: string) => inRa(`\n── ${ten}`)

// ─── Người dùng thử ───────────────────────────────────────────────────────────────
type Dong = Record<string, any>
const Q = (...ds: string[]) => JSON.stringify(ds)
const NGUOI: Dong[] = [
    { id: 'chu', role: 'admin', permissions: null },
    { id: 'chuOwner', role: 'owner', permissions: null },
    { id: 'quanLy', role: 'manager', permissions: null },
    { id: 'thuNgan', role: 'cashier', permissions: null },
    { id: 'nhanVien', role: 'staff', permissions: '[]' },
    { id: 'baoHanh', role: 'warranty', permissions: null },
    { id: 'taiXe', role: 'driver', permissions: null },
    // Quyền lẻ — danh sách đã gán THAY quyền theo vai trò. Bốn ô, mỗi ô một người: ô nào cũng đủ mở giá vốn
    { id: 'oGiaVon', role: 'staff', permissions: Q('products.view_list', 'products.view_cost', 'pos.view') },
    { id: 'oGiaVonGiaoDich', role: 'staff', permissions: Q('products.view_list', 'transactions.view_cost', 'pos.view') },
    { id: 'oLoiNhuan', role: 'staff', permissions: Q('products.view_list', 'transactions.view_profit', 'pos.view') },
    { id: 'oLoiNhuanTongHop', role: 'staff', permissions: Q('products.view_list', 'reports.view_profit', 'pos.view') },
    { id: 'nhapHang', role: 'staff', permissions: Q('products.view_list', 'import.view', 'import.create') },
    { id: 'xemTon', role: 'staff', permissions: Q('inventory.view', 'products.view_list') },
    { id: 'demKho', role: 'staff', permissions: Q('inventory.view', 'inventory.stocktake') },
    { id: 'xemNo', role: 'staff', permissions: Q('suppliers.view_list', 'suppliers.view_debt') },
    { id: 'xemNcc', role: 'staff', permissions: Q('suppliers.view_list', 'suppliers.view_detail', 'suppliers.view_history') },
    { id: 'hanNcc', role: 'staff', permissions: Q('payment_due.view') },
    { id: 'datHang', role: 'staff', permissions: Q('purchase_orders.view') },
    { id: 'baoCaoTon', role: 'staff', permissions: Q('reports.view_inventory') },
    { id: 'baoCaoLai', role: 'staff', permissions: Q('reports.view_profit') },
    { id: 'baoCaoLaiLo', role: 'staff', permissions: Q('reports.view_inventory', 'financial_reports.view_pnl') },
    { id: 'oLoiNhuanBaoCao', role: 'staff', permissions: Q('reports.view_revenue', 'transactions.view_profit') },
    { id: 'baoCaoThue', role: 'staff', permissions: Q('reports.view_sales', 'tax.view') },
    { id: 'lichTien', role: 'staff', permissions: Q('reports.view_sales', 'tax.view', 'suppliers.view_debt') },
    { id: 'xuatHoaDon', role: 'staff', permissions: Q('einvoice.view') },
    { id: 'danhMuc', role: 'staff', permissions: Q('categories.view_list') },
    { id: 'suaTen', role: 'staff', permissions: Q('products.view_list', 'products.edit_info') },
    { id: 'suaVon', role: 'staff', permissions: Q('products.view_list', 'products.edit_info', 'products.edit_cost') },
    // Quản lý bị chủ shop bỏ tích các ô tiền hàng — vai trò vẫn là manager, qua được requireRole
    { id: 'quanLyKhongVon', role: 'manager', permissions: Q('products.view_list', 'products.edit_info', 'suppliers.view_list', 'inventory.view', 'online_orders.view', 'online_orders.manage', 'pos.view') },
    { id: 'quanLyDatHang', role: 'manager', permissions: Q('purchase_orders.view', 'purchase_orders.edit') },
    { id: 'taoNhanh', role: 'staff', permissions: Q('products.create_simple', 'products.create') },
    { id: 'khoHu', role: 'staff', permissions: Q('damaged_warehouse.view', 'damaged_warehouse.edit') },
    { id: 'traHang', role: 'staff', permissions: Q('returns.view', 'returns.create') },
]

// ─── CSDL giả: quan hệ nằm sẵn trong dòng, đọc đúng select / include; toán tử lạ ⇒ ném lỗi (không lặng lẽ «khớp hết») ──
const so = (v: any) => (v instanceof Date ? v.getTime() : v)
const laQuanHe = (v: any) => v !== null && typeof v === 'object' && !(v instanceof Date)
function khop(r: Dong, where: any): boolean {
    for (const [k, dk] of Object.entries(where || {}) as Array<[string, any]>) {
        if (dk === undefined) continue
        if (k === 'AND') { if (!(Array.isArray(dk) ? dk : [dk]).every((w: any) => khop(r, w))) return false; continue }
        if (k === 'OR') { if (!dk.some((w: any) => khop(r, w))) return false; continue }
        if (k === 'NOT') { if ((Array.isArray(dk) ? dk : [dk]).some((w: any) => khop(r, w))) return false; continue }
        if (/^[a-z]\w*_[a-z]\w*$/i.test(k) && laQuanHe(dk) && !(k in r)) { if (!khop(r, dk)) return false; continue } // khoá ghép
        const v = r[k] ?? null
        if (dk === null || typeof dk !== 'object' || dk instanceof Date) { if (so(v) !== so(dk)) return false; continue }
        for (const [tt, gt] of Object.entries(dk) as Array<[string, any]>) {
            if (tt === 'mode') continue
            const chu = String(v ?? '').toLowerCase(), tim = String(gt).toLowerCase()
            const ok = tt === 'in' ? gt.includes(v) : tt === 'notIn' ? !gt.includes(v) : tt === 'equals' ? so(v) === so(gt)
                : tt === 'not' ? (laQuanHe(gt) ? !khop(r, { [k]: gt }) : so(v) !== so(gt)) : tt === 'contains' ? chu.includes(tim) : tt === 'startsWith' ? chu.startsWith(tim)
                : tt === 'gte' ? v !== null && so(v) >= so(gt) : tt === 'lte' ? v !== null && so(v) <= so(gt) : tt === 'lt' ? v !== null && so(v) < so(gt) : tt === 'gt' ? v !== null && so(v) > so(gt)
                : tt === 'some' ? (v || []).some((x: any) => khop(x, gt)) : tt === 'none' ? !(v || []).some((x: any) => khop(x, gt)) : tt === 'is' ? khop(v || {}, gt)
                : laQuanHe(v) && !Array.isArray(v) ? khop(v, { [tt]: gt }) : null
            if (ok === null) throw new Error(`CSDL giả chưa biết toán tử ${k}.${tt}`)
            if (!ok) return false
        }
    }
    return true
}
const sap = (ds: Dong[], ob: any) => {
    const [k, huong] = Object.entries((Array.isArray(ob) ? ob[0] : ob) || {})[0] as [string, any] || []
    return k && typeof huong === 'string' ? [...ds].sort((x, y) => (so(x[k]) < so(y[k]) ? -1 : so(x[k]) > so(y[k]) ? 1 : 0) * (huong === 'desc' ? -1 : 1)) : ds
}
function chieu(v: any, a: any): any {
    if (v === null || v === undefined) return v === undefined ? null : v
    if (Array.isArray(v)) return sap(v.filter(r => khop(r, a?.where)), a?.orderBy).slice(0, a?.take ?? 1e9).map(r => chieu(r, a))
    const dem = (s: any) => Object.fromEntries(Object.keys(s.select || {}).map(k => [k, (v[k] || []).length]))
    if (a?.select) return Object.fromEntries(Object.entries(a.select).filter(([, c]) => c).map(([k, c]) => [k, k === '_count' ? dem(c) : laQuanHe(v[k]) ? chieu(v[k], c === true ? {} : c) : v[k] ?? null]))
    const ra: Dong = Object.fromEntries(Object.entries(v).filter(([, x]) => !laQuanHe(x)))
    for (const [k, c] of Object.entries(a?.include || {})) if (c) ra[k] = k === '_count' ? dem(c) : chieu(v[k] ?? null, c === true ? {} : c)
    return ra
}
let soThuTu = 0
function bang(ten: string, rows: Dong[]) {
    const mot = (a: any) => rows.find(r => khop(r, a?.where)) || null
    const ghi = (r: Dong, data: any) => {
        for (const [k, v] of Object.entries(data) as Array<[string, any]>) {
            if (v === undefined) continue
            if (!laQuanHe(v)) r[k] = v
            else if ('increment' in v) r[k] = (r[k] || 0) + v.increment
            else if ('decrement' in v) r[k] = (r[k] || 0) - v.decrement
            else if ('create' in v) r[k] = (Array.isArray(v.create) ? v.create : [v.create]).map((x: any) => ({ id: `${ten}-${k}-${++soThuTu}`, ...x }))
        }
        return r
    }
    const khongCo = () => Object.assign(new Error('Record not found'), { code: 'P2025' })
    return {
        rows,
        findMany: async (a: any = {}) => sap(rows.filter(r => khop(r, a.where)), a.orderBy).slice(a.skip || 0, (a.skip || 0) + (a.take ?? 1e9)).map(r => chieu(r, a)),
        findFirst: async (a: any = {}) => { const r = mot(a); return r ? chieu(r, a) : null },
        findUnique: async (a: any) => { const r = mot(a); return r ? chieu(r, a) : null },
        count: async (a: any = {}) => rows.filter(r => khop(r, a.where)).length,
        aggregate: async (a: any = {}) => {
            const ds = rows.filter(r => khop(r, a.where)), tong = (f: string) => ds.reduce((s, r) => s + (r[f] || 0), 0)
            return { _sum: Object.fromEntries(Object.keys(a._sum || {}).map(f => [f, tong(f)])), _avg: Object.fromEntries(Object.keys(a._avg || {}).map(f => [f, ds.length ? tong(f) / ds.length : null])), _count: a._count === true ? ds.length : { _all: ds.length } }
        },
        groupBy: async (a: any) => {
            const m = new Map<string, Dong[]>()
            for (const r of rows.filter(x => khop(x, a.where))) { const k = JSON.stringify(a.by.map((f: string) => r[f] ?? null)); (m.get(k) || m.set(k, []).get(k)!).push(r) }
            return [...m].map(([k, ds]) => ({
                ...Object.fromEntries(a.by.map((f: string, i: number) => [f, JSON.parse(k)[i]])),
                _sum: Object.fromEntries(Object.keys(a._sum || {}).map(f => [f, ds.reduce((s, r) => s + (r[f] || 0), 0)])), _count: a._count === true ? ds.length : Object.fromEntries(Object.keys(a._count || {}).map(f => [f, ds.length])),
            }))
        },
        create: async (a: any) => { const r = ghi({ id: `${ten}-${++soThuTu}`, createdAt: ngay(20), updatedAt: ngay(20) }, a.data); rows.push(r); return chieu(r, a) },
        upsert: async (a: any) => { const r = mot(a); if (r) return chieu(ghi(r, a.update), a); const moi = ghi({ id: `${ten}-${++soThuTu}`, createdAt: ngay(20), updatedAt: ngay(20) }, a.create); rows.push(moi); return chieu(moi, a) },
        createMany: async (a: any) => { for (const d of a.data) rows.push(ghi({ id: `${ten}-${++soThuTu}` }, d)); return { count: a.data.length } },
        update: async (a: any) => { const r = mot(a); if (!r) throw khongCo(); return chieu(ghi(r, a.data), a) },
        updateMany: async (a: any) => { const ds = rows.filter(r => khop(r, a.where)); ds.forEach(r => ghi(r, a.data)); return { count: ds.length } },
        delete: async (a: any) => { const r = mot(a); if (!r) throw khongCo(); return rows.splice(rows.indexOf(r), 1)[0] },
        deleteMany: async (a: any = {}) => { const ds = rows.filter(r => khop(r, a.where)); ds.forEach(r => rows.splice(rows.indexOf(r), 1)); return { count: ds.length } },
    }
}
/** Ngày mẫu lùi từ hôm nay (n = 1…30 ⇒ 39…10 ngày trước): mốc cố định thì sang năm các đường «12 tháng gần đây» hết dữ liệu, bài kiểm tự đỏ. */
const GOC_NGAY = Date.now() - 40 * 86400_000
const ngay = (n: number) => new Date(GOC_NGAY + n * 86400_000)
const ngayChu = (n: number) => ngay(n).toISOString().slice(0, 10)
const GIA_BAN = 99000
/** Ngày VN của hai hôm trước — ô nằm chắc trong biểu đồ 7 ngày của Tổng Quan. */
const haiNgayTruoc = new Date(Date.now() + 7 * 3600_000 - 2 * 86400_000).toISOString().slice(0, 10)

/** Mọi con số tiền vốn của cửa hàng thử. Hai bộ khác hẳn nhau, cả thứ tự mã nào đắt hơn cũng đảo. */
type Von = { quat: number; den: number; nhapQuat: number; nhapDen: number; tongPhieu: number; daTra: number; dat: number; no: number; chuong: string }
const VON_1: Von = { quat: 61237, den: 43219, nhapQuat: 60419, nhapDen: 41017, tongPhieu: 4251461, daTra: 1000003, dat: 59009, no: 7345671, chuong: '61.237' }
const VON_2: Von = { quat: 21013, den: 68011, nhapQuat: 20507, nhapDen: 67003, tongPhieu: 3035441, daTra: 700001, dat: 22003, no: 2718281, chuong: '21.013' }

/** Câu SQL thô các đường dưới đây gọi: nhận ra bằng một mẩu chữ riêng của nó, trả dòng mẫu. Cột nào câu đó đặt tên (AS x) mà không dòng mẫu nào
 *  có ⇒ đỏ: cột mới có thể là giá vốn. Tồn mẫu: quạt 47, đèn 6. */
const SQL_MAU: Array<[string, RegExp, (v: Von) => Dong[]]> = [
    ['phiên bản tồn', /AS wn, MAX\("updatedAt"\) AS wm/, () => [{ n: 2, m: ngay(1), s: 53, wn: 1, wm: ngay(1), ws: 4 }]],
    ['máy nhận thông báo', /FROM "DeviceToken"/, () => []],
    ['sàn: phí đơn gần nhất theo mã', /DISTINCT ON \(LOWER\(TRIM\(i\.sku\)\)\)/, () => [{ sku: 'qt-1', fee: 7000, rate: 0, total: 120000, at: ngay(5) }]],
    ['các bảng có cột mã hàng', /FROM information_schema\.columns/, () => []],
    ['số phiếu trả kế tiếp', /"returnOrderCodeSeq"/, () => [{ n: 1, is_called: true }]],
    ['đã có bảng phiếu trả hàng nhập', /to_regclass\('"SupplierReturnItem"'\)/, () => [{ co: true }]],
    ['đã có bảng hoá đơn điện tử', /to_regclass\('"EInvoice"'\)/, () => [{ co: false }]],
    ['mã sắp hết', /SELECT id FROM "Product" WHERE stock > 0 AND stock <= "minStock"/, () => [{ id: 'sp1' }]],
    ['tồn theo nhóm', /AS "thieuGiaVon"/, v => [
        { categoryId: 'dm1', ten: 'Quạt', soMa: 1, hetHang: 0, sapHet: 1, conHang: 0, tonAm: 0, maGop: 0, thieuGiaVon: 0, tongTon: 47, giaTriVon: 47 * v.quat, giaTriBan: 47 * GIA_BAN },
        { categoryId: 'dm2', ten: 'Đèn', soMa: 1, hetHang: 0, sapHet: 0, conHang: 1, tonAm: 0, maGop: 0, thieuGiaVon: 0, tongTon: 6, giaTriVon: 6 * v.den, giaTriBan: 6 * 70000 },
    ].sort((x, y) => y.giaTriVon - x.giaTriVon)],
    ['kho: ô tổng', /AS "tonAmSoLuong"/, v => [{ soMaHang: 2, tongTonKho: 53, giaTriVon: 47 * v.quat + 6 * v.den, giaTriBan: 47 * GIA_BAN + 6 * 70000, hetHang: 0, sapHet: 1, duHang: 1, tonAm: 0, tonAmSoLuong: 0 }]],
    ['kho: theo danh mục', /AS "danhMuc",\s+COALESCE\(SUM/, v => [{ danhMuc: 'Quạt', giaTri: 47 * v.quat }, { danhMuc: 'Đèn', giaTri: 6 * v.den }]],
    ['kho: 5 mã nhiều vốn nhất', /DESC LIMIT 5$/, v => [{ id: 'sp1', sku: 'QT-1', name: 'Quạt thử', dvt: 'Cái', stock: 47, costPrice: v.quat, giaTri: 47 * v.quat }]],
    ['kho: cần nhập', /ASC LIMIT 20$/, v => [{ id: 'sp1', sku: 'QT-1', name: 'Quạt thử', dvt: 'Cái', stock: 47, minStock: 80, costPrice: v.quat }]],
    ['danh sách tồn: tổng', /AS "tongGiaTri" FROM ds/, v => [{ tong: 2, tongTon: 53, tongGiaTri: 47 * v.quat + 6 * v.den }]],
    ['danh sách tồn: dòng', /SELECT \* FROM ds/, v => [{ id: 'sp1', sku: 'QT-1', ten: 'Quạt thử', dvt: 'Cái', maVach: null, danhMucId: 'dm1', danhMuc: 'Quạt', taoLuc: ngay(2), ton: 47, tonToiThieu: 80, giaVon: v.quat, giaBan: GIA_BAN, giaTri: 47 * v.quat }]],
    ['xuất nhập tồn', /AS closing_qty/, v => [{ id: 'sp1', sku: 'QT-1', name: 'Quạt thử', cost_price: v.quat, closing_qty: 47, qty_in: 50, qty_out: -3, net_later: 0 }]],
    // Kế hoạch đặt hàng: quạt bán đều 10 cái một ngày ⇒ cần đặt; đèn 90 ngày không bán ⇒ đọng vốn
    ['đặt hàng: sức bán', /AS "tongBinhPhuong"/, () => [{ productId: 'sp1', tong: 900, tongBinhPhuong: 9000, soNgayCoBan: 90, banDauTien: null }]],
    ['đặt hàng: nguồn nhập', /DISTINCT ON \(iri\."productId"\)/, () => [{ productId: 'sp1', supplierId: 'ncc1' }]],
    ['đặt hàng: hàng đang về', /FROM "PurchaseOrderItem" poi/, () => [{ productId: 'sp1', q: 5 }]],
    // Báo cáo tài chính
    ['BCTC: doanh thu, giá vốn', /AS total_cogs/, v => [{ total_revenue: 268000, total_discount: 0, total_tax: 0, total_orders: 1, total_cogs: 2 * v.quat + v.den }]],
    ['BCTC: chi phí', /FROM "Expense"[\s\S]*GROUP BY category/, () => [{ category: 'rent', total: 15000 }]],
    ['BCTC: hàng tồn', /AS inventory_cost/, v => [{ inventory_cost: 47 * v.quat + 6 * v.den, inventory_retail: 47 * GIA_BAN + 6 * 70000, total_skus: 2 }]],
    ['BCTC: mã sắp hết', /AS low_stock_count/, () => [{ low_stock_count: 1 }]],
    ['BCTC: nợ khách', /FROM "DebtEntry"/, () => [{ type: 'debt', total: 5000 }]],
    ['BCTC: theo ngày', /to_char\(d\.bucket/, v => [{ bucket: ngayChu(5), revenue: 268000, orders: 1, cogs: 2 * v.quat + v.den }]],
    ['BCTC: chi phí theo ngày', /AS expense\s+FROM "Expense"/, () => [{ bucket: ngayChu(5), expense: 15000 }]],
    ['BCTC: cách trả tiền', /FROM "Payment" pm/, () => [{ type: 'cash', amount: 268000 }]],
    ['BCTC: hàng bán chạy', /AS product_id/, v => [{ product_id: 'sp1', name: 'Quạt thử', revenue: 198000, quantity: 2, cost: 2 * v.quat }, { product_id: 'sp2', name: 'Đèn thử', revenue: 70000, quantity: 1, cost: v.den }]],
    ['BCTC: doanh thu kỳ trước', /AS revenue\s+FROM "Transaction"/, () => [{ revenue: 100000 }]],
    // Tổng Quan
    ['tổng quan: phiếu bán', /AS prev_period_orders/, () => [{ total_revenue: 268000, total_orders: 1, today_revenue: 0, today_orders: 0, this_month_revenue: 268000, same_last_month_revenue: 200000, period_revenue: 268000, period_orders: 1, prev_period_revenue: 200000, prev_period_orders: 1, yesterday_same_orders: 0, yesterday_same_revenue: 0 }]],
    ['tổng quan: hàng', /AS out_of_stock/, () => [{ total_products: 2, low_stock: 1, out_of_stock: 0 }]],
    ['tổng quan: khách', /AS customers_with_debt/, () => [{ total_customers: 1, new_this_month: 0, new_last_month: 1, customers_with_debt: 1, debt_total: 5000 }]],
    ['tổng quan: chi phí', /AS this_month_expenses/, () => [{ this_month_expenses: 15000, last_month_expenses: 10000, period_expenses: 15000 }]],
    ['tổng quan: giá vốn', /AS period_cogs/, v => [{ period_cogs: 2 * v.quat + v.den, prev_period_cogs: v.quat + v.den, period_no_cost_products: 1, period_no_cost_revenue: 9000 }]],
    ['tổng quan: phí sàn', /AS khau_tru/, () => [{ khau_tru: 12000, chua_so_don: 1, chua_doanh_thu: 99000 }]],
    ['tổng quan: kênh bán', /AS kenh, COUNT/, () => [{ kenh: 'direct', so_phieu: 1, doanh_thu: 268000 }]],
    ['tổng quan: biểu đồ theo kỳ', /SELECT d\.khoa, d\.doanh_thu/, v => [{ khoa: haiNgayTruoc, doanh_thu: 268000, so_don: 1, gia_von: 2 * v.quat + v.den }]],
    ['tổng quan: biểu đồ theo ngày', /to_char\(d\.ngay, 'DD\/MM'\)/, v => [{ ngay: haiNgayTruoc.split('-').slice(1).reverse().join('/'), doanh_thu: 268000, so_don: 1, gia_von: 2 * v.quat + v.den }]],
    ['việc cần làm: có cấu hình hoá đơn điện tử', /to_regclass\('"EInvoiceConfig"'\)/, () => [{ co: false }]],
    ['lịch tiền: tiền thu mỗi ngày', /AS "lanThuDauTien"/, () => [{ tien: 268000, soNgay: 1, lanThuDauTien: ngay(5) }]],
]
const sqlLa = new Set<string>()
/** `SELECT a FROM (SELECT …) x` ⇒ `SELECT a FROM () x`. Câu bắt đầu bằng WITH thì để nguyên (cột nằm trong các khối WITH). */
function boTruyVanCon(s: string): string {
    if (/^\s*WITH\b/.test(s)) return s
    for (let m = /\(\s*SELECT\b/.exec(s); m; m = /\(\s*SELECT\b/.exec(s)) {
        let i = m.index + 1
        for (let sau = 1; i < s.length && sau > 0; i++) sau += s[i] === '(' ? 1 : s[i] === ')' ? -1 : 0
        s = `${s.slice(0, m.index)}()${s.slice(i)}`
    }
    return s
}

function taoPrisma(v: Von) {
    const sp1: Dong = { id: 'sp1', name: 'Quạt thử', sku: 'QT-1', barcode: null, categoryId: 'dm1', brandId: null, productType: 'goods', costPrice: v.quat, sellingPrice: GIA_BAN, stock: 47, minStock: 80, maxStock: 0, baseUnit: 'Cái', bundleId: 'cb1', mergedIntoId: null, mergedRate: 1, createdAt: ngay(2), updatedAt: ngay(2) }
    const sp2: Dong = { id: 'sp2', name: 'Đèn thử', sku: 'DT-1', barcode: null, categoryId: 'dm2', brandId: null, productType: 'goods', costPrice: v.den, sellingPrice: 70000, stock: 6, minStock: 1, maxStock: 0, baseUnit: 'Cái', bundleId: null, mergedIntoId: null, mergedRate: 1, createdAt: ngay(1), updatedAt: ngay(1) }
    for (const s of [sp1, sp2]) Object.assign(s, { category: { id: s.categoryId, name: s.categoryId === 'dm1' ? 'Quạt' : 'Đèn' }, brand: null, images: [], unitConversions: [] })
    const ncc: Dong = { id: 'ncc1', code: 'NCC1', name: 'NCC Thử', phone: '0900000001', taxCode: '0300000001', status: 'active', totalOrders: 1, totalValue: v.no, payable: v.no, createdAt: ngay(1), updatedAt: ngay(1), groupId: null, group: null }
    const dongNhap = [
        { id: 'dn1', receiptId: 'pn1', productId: 'sp1', productName: 'Quạt thử', productSku: 'QT-1', quantity: 50, returnedQuantity: 0, costPrice: v.nhapQuat, discount: Math.round(v.nhapQuat / 100), total: v.nhapQuat * 50, product: sp1 },
        { id: 'dn2', receiptId: 'pn1', productId: 'sp2', productName: 'Đèn thử', productSku: 'DT-1', quantity: 30, returnedQuantity: 0, costPrice: v.nhapDen, discount: 0, total: v.nhapDen * 30, product: sp2 },
    ]
    const phieuNhap = (id: string, ngayLap: number): Dong => ({
        id, code: `NH-${id}`, supplierId: 'ncc1', supplierName: 'NCC Thử', totalCost: v.tongPhieu, totalItems: 80, status: 'completed', paidAmount: v.daTra, paymentStatus: 'partial', dueDate: null, hasVatInvoice: true, vatInvoiceNo: 'HD-777',
        vatAmount: Math.round(v.tongPhieu / 10), shippingFee: 0, importTax: 0, otherFees: 0, totalDiscount: 0, note: null, branchId: null, userId: 'chu', userName: 'Người thử', transactionDate: ngay(ngayLap), createdAt: ngay(ngayLap), updatedAt: ngay(ngayLap),
        items: dongNhap.map(d => ({ ...d, id: `${id}-${d.id}`, receiptId: id })),
    })
    const phieuBan: Dong = {
        id: 'hd1', receiptNumber: 'HD-THU-1', branchId: null, status: 'completed', subtotal: 268000, discount: 0, tax: 0, total: 268000, paymentMethod: 'cash', customerId: null, customerName: null, customerPhone: null, notes: null, vatStatus: 'none', layHoaDon: false,
        createdById: 'thuNgan', createdByName: 'Người thử', transactionDate: ngay(5), createdAt: ngay(5), returnedAt: null, voidedAt: null, payments: [{ id: 'tt1', type: 'cash', amount: 268000 }], customer: null,
        items: [
            { id: 'db1', transactionId: 'hd1', productId: 'sp1', productName: 'Quạt thử', sku: 'QT-1', quantity: 2, unitPrice: GIA_BAN, discount: 0, discountType: 'fixed', lineTotal: 198000, baseQuantity: 2, product: sp1 },
            { id: 'db2', transactionId: 'hd1', productId: 'sp2', productName: 'Đèn thử', sku: 'DT-1', quantity: 1, unitPrice: 70000, discount: 0, discountType: 'fixed', lineTotal: 70000, baseQuantity: 1, product: sp2 },
        ],
    }
    // Kiểm kho: một phiếu đã chốt (thừa 2 quạt, thiếu 1 đèn), một phiếu đang đếm
    const phieuKiem = { type: 'goods', warehouseId: null, countDate: ngayChu(10), totalItems: 2, notes: null, branchId: null, createdBy: 'quanLy', finalizedBy: null, finalizedAt: null, createdAt: ngay(10), surplusCount: 0, shortageCount: 0, surplusValue: 0, shortageValue: 0 }
    const kk1: Dong = { ...phieuKiem, id: 'kk1', code: 'KK-1', status: 'finalized', finalizedBy: 'quanLy', finalizedAt: ngay(10), surplusCount: 1, shortageCount: 1, surplusValue: 2 * v.quat, shortageValue: v.den }
    const kk2: Dong = { ...phieuKiem, id: 'kk2', code: 'KK-2', status: 'draft' }
    const dongTra = { id: 'dt1', returnOrderId: 'th1', productId: 'sp1', productName: 'Quạt thử', sku: 'QT-1', quantity: 1, unitPrice: GIA_BAN, condition: 'damaged', restocked: false, disposed: false }
    // Phiếu trả hàng nhập: trả 2 quạt của phiếu nhập pn1, trừ vào nợ phiếu một phần, phần còn lại nhà cung cấp hoàn tiền mặt
    const phieuTraNcc: Dong = {
        id: 'tn1', code: 'THN-THU-1', status: 'completed', receiptId: 'pn1', receiptCode: 'NH-pn1', supplierId: 'ncc1', supplierName: 'NCC Thử', nguonKho: 'kho-chinh', soLuong: 2,
        tienHang: 2 * v.nhapQuat, giamGiaPhieu: Math.round(v.nhapQuat / 50), tienThue: Math.round(v.nhapQuat / 5), tongTien: 2 * v.nhapQuat + 7, giaTriKho: 2 * v.quat, hoanTien: v.nhapQuat, hoanBang: 'cash', bankAccountId: null, cashReceiptId: 'pt1',
        truPhieu: v.nhapQuat + 7, truNoChung: 3, canHoaDon: true, hdDieuChinhSo: '88', hdDieuChinhKyHieu: 'C27TAA', hdDieuChinhNgay: ngay(8), hdDieuChinhTien: 2 * v.nhapQuat, hdDieuChinhThue: Math.round(v.nhapQuat / 5),
        lyDo: 'vỡ cánh', ghiChu: null, ngayTra: ngay(7), maLenh: null, branchId: null, userId: 'chu', userName: 'Người thử', cancelledAt: null, createdAt: ngay(7), updatedAt: ngay(7),
        items: [{ id: 'dtn1', returnId: 'tn1', receiptItemId: 'pn1-dn1', receiptCode: 'NH-pn1', productId: 'sp1', productName: 'Quạt thử', productSku: 'QT-1', quantity: 2, unitPrice: v.nhapQuat, total: 2 * v.nhapQuat, giaTriKho: 2 * v.quat, coHoaDon: true, loHu: null, lyDo: null }],
    }
    const B: Record<string, ReturnType<typeof bang>> = {
        user: bang('user', NGUOI.map(u => ({ ...u, name: u.id, email: `${u.id}@vi-du.test` }))),
        product: bang('product', [sp1, sp2]),
        category: bang('category', [
            { id: 'dm1', name: 'Quạt', description: null, color: null, level: 1, parentId: null, createdAt: ngay(1), products: [sp1], children: [], parent: null },
            { id: 'dm2', name: 'Đèn', description: null, color: null, level: 1, parentId: null, createdAt: ngay(1), products: [sp2], children: [], parent: null },
        ]),
        bundle: bang('bundle', [{
            id: 'cb1', name: 'Combo thử', category: null, originalTotal: 169000, bundlePrice: 150000, discount: 0, active: true, soldCount: 0, validUntil: null, maxUsage: null, createdAt: ngay(1), updatedAt: ngay(1),
            items: JSON.stringify([{ productId: 'sp1', name: 'Quạt thử', sku: 'QT-1', quantity: 1, originalPrice: GIA_BAN, costPrice: v.quat }, { productId: 'sp2', name: 'Đèn thử', sku: 'DT-1', quantity: 1, originalPrice: 70000 }]),
        }]),
        supplier: bang('supplier', [ncc]),
        customer: bang('customer', [{ id: 'khNo', code: 'KH-NO', name: 'Khách nợ thử', phone: '0900000009', debt: 5000, status: 'active', createdAt: ngay(1), updatedAt: ngay(1) }]),
        importReceipt: bang('importReceipt', [phieuNhap('pn1', 3), { ...phieuNhap('pn2', 4), dueDate: ngay(34) }]), // pn2 quá hạn trả
        importReceiptItem: bang('importReceiptItem', dongNhap.map(d => ({ ...d, receiptId: 'pn2' }))),
        purchaseOrder: bang('purchaseOrder', [{
            id: 'po1', code: 'PO-001', supplierId: 'ncc1', supplierName: 'NCC Thử', status: 'draft', totalAmount: v.dat * 5, notes: null, expectedDate: null, receivedDate: null, branchId: null, createdAt: ngay(6), updatedAt: ngay(6), supplier: ncc,
            items: [{ id: 'dd1', purchaseOrderId: 'po1', productName: 'Quạt thử', sku: 'QT-1', quantity: 5, unitPrice: v.dat }],
        }]),
        transaction: bang('transaction', [phieuBan]),
        inventoryTransaction: bang('inventoryTransaction', [
            { id: 'k1', productId: 'sp1', productName: 'Quạt thử', productSku: 'QT-1', type: 'import', referenceType: 'import_receipt', referenceId: 'pn1', quantity: 50, unitPrice: v.nhapQuat, costPriceAfter: v.quat, reason: 'thử', note: null, supplierId: 'ncc1', supplierName: 'NCC Thử', branchId: null, userId: 'chu', userName: 'Người thử', transactionDate: ngay(3), createdAt: ngay(3) },
            { id: 'k2', productId: 'sp1', productName: 'Quạt thử', productSku: 'QT-1', type: 'export', referenceType: 'import_return', referenceId: 'NH-pn1', quantity: -2, unitPrice: v.nhapQuat, costPriceAfter: v.quat, reason: 'trả NCC', note: null, supplierId: 'ncc1', supplierName: 'NCC Thử', branchId: null, userId: 'chu', userName: 'Người thử', transactionDate: ngay(4), createdAt: ngay(4) },
        ]),
        warehouse: bang('warehouse', [
            { id: 'kChinh', code: 'K1', name: 'Kho chính', type: 'main', branchId: null, isDefault: true, isActive: true, createdAt: ngay(1) }, { id: 'kHu', code: 'HU', name: 'Kho hư hỏng', type: 'damaged', branchId: null, isDefault: false, isActive: true, createdAt: ngay(1) },
        ]),
        warehouseStock: bang('warehouseStock', [{ id: 'ws1', warehouseId: 'kHu', productId: 'sp1', productName: 'Quạt thử', productSku: 'QT-1', quantity: 4, notes: null, createdAt: ngay(7), updatedAt: ngay(7) }]),
        damagedEntry: bang('damagedEntry', [
            { id: 'lo1', warehouseId: 'kHu', loai: 'nhap', productId: 'sp1', productName: 'Quạt thử', productSku: 'QT-1', quantity: 4, conLai: 4, nguon: 'ton', cachXuLy: null, phiSuaChua: 0, giaVonMoi: null, lyDo: 'vỡ cánh', ghiChu: null, branchId: null, userId: 'chu', userName: 'Người thử', createdAt: ngay(7) },
            { id: 'xu1', warehouseId: 'kHu', loai: 'xuat', productId: 'sp1', productName: 'Quạt thử', productSku: 'QT-1', quantity: 1, conLai: null, nguon: null, cachXuLy: 'sua', phiSuaChua: 5000, productDichId: 'sp1', giaVonMoi: v.quat + 5000, lyDo: null, ghiChu: null, branchId: null, userId: 'chu', userName: 'Người thử', createdAt: ngay(8) },
        ]),
        inventoryCount: bang('inventoryCount', [kk1, kk2]),
        inventoryCountItem: bang('inventoryCountItem', [
            { id: 'ki1', countId: 'kk1', count: kk1, refId: 'sp1', refCode: 'QT-1', name: 'Quạt thử', unit: 'Cái', unitCost: v.quat, countedQty: 49, systemQty: 47, variance: 2, notes: null },
            { id: 'ki2', countId: 'kk1', count: kk1, refId: 'sp2', refCode: 'DT-1', name: 'Đèn thử', unit: 'Cái', unitCost: v.den, countedQty: 5, systemQty: 6, variance: -1, notes: null },
            { id: 'ki3', countId: 'kk2', count: kk2, refId: 'sp1', refCode: 'QT-1', name: 'Quạt thử', unit: 'Cái', unitCost: v.quat, countedQty: 50, systemQty: 47, variance: 3, notes: null },
            { id: 'ki4', countId: 'kk2', count: kk2, refId: 'sp2', refCode: 'DT-1', name: 'Đèn thử', unit: 'Cái', unitCost: v.den, countedQty: null, systemQty: 0, variance: 0, notes: null },
        ]),
        misaConfig: bang('misaConfig', [{ id: 'default', appId: 'app-gia', accessCode: 'ma-gia', orgCompanyCode: 'cty-gia', clientId: null, clientSecret: null, baseUrl: null, pushConfig: null }]),
        onlineChannel: bang('onlineChannel', [{ id: 'gian1', name: 'Gian thử', platform: 'shopee', status: 'active', commissionRate: 6, createdAt: ngay(1) }]),
        onlineProduct: bang('onlineProduct', [{ id: 'op1', channelId: 'gian1', platform: 'shopee', platformProductId: '111', name: 'Quạt thử trên sàn', sku: 'QT-1', price: 120000, stock: 10, status: 'NORMAL', imageUrl: null, categoryId: null, categoryName: null, localProductId: 'sp1', localProduct: sp1, syncedAt: ngay(2), createdAt: ngay(2), updatedAt: ngay(2) }]),
        supplierReturn: bang('supplierReturn', [phieuTraNcc, { ...phieuTraNcc, id: 'tn2', code: 'THN-THU-2', receiptId: null, hdDieuChinhSo: null, cashReceiptId: null, hoanTien: 0, truPhieu: 0, truNoChung: 2 * v.nhapQuat + 7, ngayTra: ngay(8), createdAt: ngay(8) }]),
        cashReceipt: bang('cashReceipt', [{ id: 'pt1', amount: v.nhapQuat, date: ngay(7), receivedVia: 'Tiền mặt', reference: 'THN-THU-1', status: 'completed', createdAt: ngay(7) }]),
        returnItem: bang('returnItem', [dongTra]),
        returnOrder: bang('returnOrder', [{ id: 'th1', code: 'TH-1', transactionId: null, status: 'approved', reason: 'hỏng', notes: null, totalRefund: GIA_BAN, branchId: null, customerName: null, createdAt: ngay(9), updatedAt: ngay(9), items: [dongTra] }]),
        notification: bang('notification', [
            ['tb1', 'loi_nhuan_thap', 'Lợi nhuận thấp', `Đơn A: giá vốn ${v.chuong}đ`], ['tb2', 'payment_due', 'Sắp tới hạn trả nhà cung cấp', `Còn nợ ${v.no}đ`], ['tb3', 'weekly-brief', 'Tóm tắt tuần', `Lãi gộp ${v.quat * 3}đ`],
            ['tb4', 'warning', 'Shopee Pilot: đổi giá', `Giá vốn ${v.chuong}đ`], ['tb5', 'info', 'Lịch nghỉ', 'Nghỉ Tết Dương lịch'],
        ].map(([id, type, title, message]) => ({ id, type, title, message, read: false, userId: null, createdAt: ngay(8) }))),
        storeSettings: bang('storeSettings', [{ id: 'default', name: 'CỬA HÀNG THỬ', allowNegativeStock: true, businessType: 'company' }]),
    }
    const goi: string[] = []
    const tho = async (cau: any, ...tham: any[]) => {
        const chu = String(Array.isArray(cau) ? cau.join('?') : cau?.sql ?? cau)
        goi.push(chu + ' ## ' + JSON.stringify(tham))
        const m = SQL_MAU.find(([, re]) => re.test(chu))
        if (!m) { sqlLa.add(`chưa khai câu SQL: ${chu.replace(/\s+/g, ' ').trim().slice(0, 150)}`); return [] }
        const ds = m[2](v)
        // Chỉ soi cột của câu SELECT ngoài cùng: bỏ truy vấn con trong ngoặc; câu có WITH lấy câu cuối, trừ khi câu đó lấy tất (SELECT *)
        for (const [, cot] of boTruyVanCon(chu.replace(/--.*$/gm, '').replace(/^\s*WITH[\s\S]*\)\s+SELECT (?!\*)/, '')).matchAll(/\bAS\s+"?([A-Za-z_]\w*)"?/g)) if (ds.length && !(cot in ds[0])) sqlLa.add(`«${m[0]}»: câu SQL có cột "${cot}" chưa khai ở dòng mẫu`)
        return ds
    }
    const goc: any = { $executeRawUnsafe: async () => 0, $executeRaw: async () => 0, $queryRawUnsafe: tho, $queryRaw: tho, $transaction: async (f: any) => (typeof f === 'function' ? f(P) : Promise.all(f)) }
    const P: any = new Proxy(goc, {
        get: (t, k) => (k in t ? t[k] : typeof k !== 'string' || k === 'then' || k.startsWith('$') || k.startsWith('_') ? undefined : (B[k] ||= bang(k, []))),
    })
    return { P, B, goi }
}

type Kho = ReturnType<typeof taoPrisma>
/** «Cơ hội tăng trưởng» cần nhiều đơn mới chịu kết luận: 8 mã, 30 ngày × 5 đơn. Có đơn sỉ và đơn lẻ, cặp hay mua cùng (sp3 + sp4, sp5 + sp6), mã
 *  đổi giá (sp1 khách nhạy giá, sp2 ít nhạy). Vốn từng mã lấy theo `v` nên hai bộ vốn xếp hạng lãi ngược nhau. */
function nhieuDon(kho: Kho, v: Von) {
    const GIA = [GIA_BAN, 70000, 50000, 45000, 120000, 88000, 30000, 25000]
    for (let i = 2; i < 8; i++) {
        kho.B.product.rows.push({ id: `sp${i + 1}`, name: `Hàng thử ${i + 1}`, sku: `HT-${i + 1}`, costPrice: Math.round(GIA[i] * (i % 2 ? v.den : v.quat) / 80000), sellingPrice: GIA[i], stock: 9, productType: 'goods' })
    }
    const don = (n: number, thu: number, mon: Array<[number, number, number?]>, khach: string | null = null) => {
        const items = mon.map(([ma, sl, gia = GIA[ma - 1]]) => ({ productId: `sp${ma}`, productName: `Hàng thử ${ma}`, quantity: sl, unitPrice: gia, lineTotal: sl * gia }))
        kho.B.transaction.rows.push({ id: `don-${n}-${thu}`, status: 'completed', branchId: null, total: items.reduce((t, x) => t + x.lineTotal, 0), customerId: khach, transactionDate: ngay(n), createdAt: ngay(n), items })
    }
    for (let n = 1; n <= 30; n++) {
        don(n, 1, [[1, [23, 20, 18][n % 3], [90000, 99000, 108000][n % 3]]])
        don(n, 2, [[2, [21, 20, 19][n % 3], [63000, 70000, 77000][n % 3]]])
        don(n, 3, n <= 15 ? [[3, 1], [4, 1]] : n <= 27 ? [[5, 1], [6, 1]] : [[7, 1], [8, 1]])
        don(n, 4, [[3 + n % 6, 1]])
        don(n, 5, [[5, 1]], `kh${n % 7}`)
    }
}

// ─── So câu trả lời ───────────────────────────────────────────────────────────────
const phang = (v: any, duong = '', ra = new Map<string, any>()) => {
    if (laQuanHe(v)) for (const k of Object.keys(v)) phang(v[k], Array.isArray(v) ? `${duong}[]` : duong ? `${duong}.${k}` : k, ra)
    else ra.set(duong, v)
    return ra
}
/** Bỏ các trường kê theo đường `a.b[].c`. */
function bo(v: any, cacDuong: string[]): any {
    const di = (x: any, phan: string[]): any => {
        if (!laQuanHe(x)) return x
        if (phan[0] === '[]') return Array.isArray(x) ? x.map(y => di(y, phan.slice(1))) : x
        const { [phan[0]]: con, ...khac } = x
        if (con === undefined && !(phan[0] in x)) return x
        return phan.length === 1 ? khac : { ...khac, [phan[0]]: di(con, phan.slice(1)) }
    }
    return cacDuong.reduce((x, d) => di(x, d.replace(/\[\]/g, '.[]').split('.').filter(Boolean)), v)
}
/** JSON với khoá xếp theo tên, mốc giờ trong vòng một ngày quanh lúc chạy thay bằng «giờ chạy» — so nội dung, không so thứ tự khoá hay đồng hồ. */
const laGioChay = (x: any) => typeof x === 'string' && /^\d{4}-\d\d-\d\dT/.test(x) && Math.abs(Date.parse(x) - Date.now()) % (365 * 86400_000) < 86400_000
const chuan = (v: any): string => JSON.stringify(v, (_k, x) => (laGioChay(x) ? '«giờ chạy»' : laQuanHe(x) && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x))

// ─── Bảng đường đọc ───────────────────────────────────────────────────────────────
const VAI_THUONG = ['thuNgan', 'nhanVien', 'baoHanh', 'taiXe']
const HANG = ['thuNgan', 'nhanVien', 'baoHanh', 'xemTon', 'nhapHang', 'quanLyKhongVon'] // có ô xem sản phẩm, không có ô giá vốn
const BA_O = ['oGiaVon', 'oGiaVonGiaoDich', 'oLoiNhuan', 'oLoiNhuanTongHop']
type Ca = {
    d: string
    /** Trường người thiếu quyền không nhận, theo đường `a.b[].c`. */
    mat: string[]
    thieu: string[]
    /** Người thấy đúng như chủ. */
    du?: string[]
    /** Câu trả lời khác chủ ở thứ tự / phạm vi dòng (lọc, xếp theo vốn bị bỏ qua) ⇒ chỉ soi cách 2. */
    khacDong?: boolean
    /** Trường khác nhau theo vai trò vì lý do KHÁC giá vốn — bỏ khỏi cả hai vế trước khi so. */
    rieng?: string[]
    /** Người thiếu ô vẫn thấy tiền CẢ PHIẾU (ô «Xem nợ», «Hạn thanh toán NCC») nên đổi vốn thì câu trả lời đổi là đúng. */
    conTien?: boolean
    /** Dữ liệu riêng của ca này, thêm vào sau khi dựng kho. */
    them?: (kho: Kho, v: Von) => void
}
const TIEN_PHIEU = ['totalCost', 'paidAmount', 'vatAmount', 'shippingFee', 'importTax', 'otherFees', 'totalDiscount'], TIEN_DONG = ['costPrice', 'discount', 'total']
const TIEN_TRA = ['tienHang', 'giamGiaPhieu', 'tienThue', 'tongTien', 'giaTriKho', 'hoanTien', 'truPhieu', 'truNoChung', 'hdDieuChinhTien', 'hdDieuChinhThue'], DONG_TRA = ['unitPrice', 'total', 'giaTriKho']
const dau = (goc: string, ds: string[]) => ds.map(x => goc + x)
const LAI_DAT = [...dau('data.tomTat.', ['matMoiNgayDoHetHang', 'vonKetODongHang']), ...['canDat', 'tonDong'].flatMap(n => dau(`data.${n}[].`, ['matMoiNgay', 'vonKet']))]
const CO_HOI = `/strategy/opportunity?from=${ngayChu(0)}&to=${ngayChu(31)}`
const DUONG: Ca[] = [
    // Hàng hoá
    { d: '/products', mat: ['data.items[].costPrice'], thieu: HANG, du: BA_O },
    { d: '/products?sortBy=costPrice&sortOrder=asc', mat: [], thieu: HANG, khacDong: true },
    { d: '/products/sp1', mat: ['data.costPrice'], thieu: HANG, du: BA_O, rieng: ['data.allBranchStock'] }, // tồn từng chi nhánh: chỉ quản lý
    { d: '/products/stats', mat: ['data.giaTriVon', 'data.thieuGiaVon'], thieu: HANG, du: BA_O },
    { d: '/products/bao-cao-ton-kho', mat: ['data.tongQuan.giaTriVon', 'data.tongQuan.thieuGiaVon', 'data.theoNhom[].giaTriVon', 'data.theoNhom[].thieuGiaVon'], thieu: [...HANG, 'baoCaoTon'], du: BA_O, khacDong: true },
    { d: '/products/sp1/combo', mat: ['data.items[].costPrice'], thieu: [...HANG, 'taiXe'], du: BA_O },
    { d: '/categories', mat: ['data[].totalStockValue'], thieu: ['danhMuc'], du: ['quanLy'] },
    { d: '/bundles', mat: ['data[].giaVon', 'data[].lai', 'data[].bienLai', 'data[].soMonThieuGiaVon', 'data[].items[].costPrice'], thieu: [...HANG, 'taiXe'], du: BA_O },
    // Kho
    { d: '/inventory/overview', mat: ['data.giaTriVon', 'data.loiNhuanTiemNang', 'data.margin', 'data.theoDanhMuc', 'data.top5', 'data.canNhap[].costPrice'], thieu: [...VAI_THUONG, 'xemTon', 'nhapHang'], du: BA_O },
    { d: '/inventory/ton-kho', mat: ['data.dong[].giaVon', 'data.dong[].giaTri', 'data.tongGiaTri'], thieu: [...VAI_THUONG, 'xemTon', 'nhapHang'], du: BA_O },
    { d: `/inventory/io-report?startDate=${ngayChu(1)}&endDate=${ngayChu(30)}`, mat: ['costPrice', 'openingValue', 'inValue', 'outValue', 'closingValue'].map(x => `data[].${x}`), thieu: [...VAI_THUONG, 'xemTon'], du: BA_O },
    { d: '/inventory/receipts', mat: [...dau('[].', TIEN_PHIEU), ...dau('[].items[].', TIEN_DONG)], thieu: [...VAI_THUONG, 'xemTon', 'xemNcc', 'datHang'], du: [...BA_O, 'nhapHang'] },
    { d: '/strategy/reorder', mat: [...LAI_DAT, 'data.tomTat.tienCanBoNgay', 'data.tomTat.tienCanBoNgayGiatCuc', 'data.canDat[].tienCanBo', 'data.tonDong[].tienCanBo'], thieu: [...VAI_THUONG, 'xemTon', 'quanLyKhongVon'], du: [...BA_O, 'quanLy'] },
    { d: '/strategy/reorder?', mat: LAI_DAT, thieu: ['nhapHang', 'datHang', 'quanLyDatHang'], du: ['quanLy'], conTien: true }, // lập đơn đặt hàng ⇒ thấy tiền cần bỏ ra, không thấy lãi
    { d: '/damaged-warehouse/ton', mat: ['data.items[].giaVonHienTai'], thieu: ['xemTon'], du: ['quanLy'] },
    { d: '/damaged-warehouse/chi-tiet', mat: ['data.hang[].giaVon', 'data.tong.giaVon'], thieu: ['xemTon'], du: ['quanLy'] },
    { d: '/damaged-warehouse/nhat-ky?ngay=180', mat: ['data.items[].giaVonMoi'], thieu: ['xemTon'], du: ['quanLy'] },
    // Phiếu nhập, nhà cung cấp, đơn đặt hàng
    { d: '/import-receipts', mat: ['data.items[].truHangTra', ...dau('data.items[].', TIEN_PHIEU), ...dau('data.items[].items[].', TIEN_DONG), 'data.summary.totalValue', 'data.summary.avgValue', 'data.summary.topSuppliers', 'data.summary.conNo.tien'], thieu: ['xemTon', 'xemNcc'], du: ['quanLy', 'nhapHang'] },
    { d: '/import-receipts?', mat: dau('data.items[].items[].', TIEN_DONG), thieu: ['hanNcc', 'xemNo'], du: ['quanLy'], conTien: true }, // xem được tiền cả phiếu, không xem giá từng món
    { d: '/import-receipts/pn1', mat: ['data.truHangTra', ...dau('data.', TIEN_PHIEU), ...dau('data.items[].', TIEN_DONG)], thieu: ['xemTon'], du: ['quanLy', 'nhapHang'] },
    { d: '/import-receipts/pn1/return-history', mat: ['data[].totalCost', 'data[].items[].unitPrice'], thieu: ['xemTon'], du: ['quanLy', 'nhapHang'] },
    { d: '/import-receipts/pn1/return-history?', mat: ['data[].items[].unitPrice'], thieu: ['hanNcc'], du: ['quanLy'], conTien: true },
    // Phiếu trả hàng nhập: cùng hai mức với phiếu nhập
    { d: '/supplier-returns', mat: [...dau('data.items[].', TIEN_TRA), ...dau('data.items[].items[].', DONG_TRA), ...dau('data.tong.', ['tongTien', 'hoanTien', 'truNo', 'choHoaDon.tienThue'])], thieu: ['xemTon', 'demKho'], du: ['quanLy', 'nhapHang'] },
    { d: '/supplier-returns?', mat: dau('data.items[].items[].', DONG_TRA), thieu: ['hanNcc'], du: ['quanLy'], conTien: true },
    { d: '/supplier-returns/tn1', mat: [...dau('data.', TIEN_TRA), ...dau('data.items[].', DONG_TRA)], thieu: ['xemTon'], du: ['quanLy', 'nhapHang'] },
    { d: '/supplier-returns/tn1/chung-tu', mat: ['data.phieuNhap[].tien', 'data.phieuThu.tien'], thieu: ['xemTon'], du: ['quanLy', 'nhapHang', 'hanNcc'], rieng: ['data.butToan', 'data.xemButToan'] }, // bút toán: theo ô Thuế
    { d: '/import-receipts/duplicates', mat: ['data.tongGhiThua', 'data.cap[].phieu[].tien', 'data.cap[].tienGhiThua'], thieu: ['xemTon'], du: ['quanLy', 'nhapHang', 'hanNcc'] },
    { d: '/suppliers', mat: ['data[].totalValue', 'data[].debt', 'data[].payable'], thieu: [...VAI_THUONG, 'xemNcc', 'datHang'], du: [...BA_O, 'xemNo', 'hanNcc', 'nhapHang'] },
    { d: '/suppliers/ncc1', mat: ['data.totalValue', 'data.debt', 'data.payable'], thieu: [...VAI_THUONG, 'xemNcc'], du: [...BA_O, 'xemNo', 'nhapHang'] },
    { d: '/suppliers/ncc1/purchases', mat: ['[].total'], thieu: [...VAI_THUONG, 'xemNcc'], du: [...BA_O, 'xemNo', 'nhapHang'] },
    { d: '/suppliers/ncc1/debt-history', mat: ['data[].amount', 'data[].balance'], thieu: [...VAI_THUONG, 'xemNcc'], du: [...BA_O, 'xemNo', 'nhapHang'] },
    { d: '/purchase-orders', mat: ['data[].totalAmount', 'data[].items[].unitPrice'], thieu: [...VAI_THUONG, 'xemNcc'], du: [...BA_O, 'nhapHang', 'datHang', 'quanLyDatHang'] },
    { d: '/purchase-orders/po1', mat: ['data.totalAmount', 'data.items[].unitPrice', 'data.supplier.totalValue', 'data.supplier.payable'], thieu: [...VAI_THUONG, 'xemNcc'], du: [...BA_O, 'datHang', 'quanLyDatHang'] },
    { d: '/purchase-orders/stats', mat: ['data.totalValue'], thieu: [...VAI_THUONG, 'xemNcc'], du: [...BA_O, 'datHang'] },
    // Phiếu bán, sàn, báo cáo, chuông
    { d: '/transactions', mat: ['data.items[].cogs', 'data.items[].profit', 'data.items[].thieuGiaVon', 'data.items[].items[].costPrice', 'data.items[].items[].product'], thieu: ['thuNgan', 'nhanVien', 'quanLyKhongVon'], du: BA_O },
    { d: '/transactions/hd1', mat: ['data.items[].product'], thieu: ['thuNgan', 'nhanVien', 'quanLyKhongVon'], du: BA_O },
    { d: '/online-orders/products', mat: ['data.items[].costPrice'], thieu: ['taiXe', 'quanLyKhongVon'], du: ['quanLy'] },
    { d: '/misa-day/lien-ket/xuat?phamVi=tat-ca', mat: ['data.dong[].giaVon'], thieu: ['xuatHoaDon'], du: ['quanLy'] },
    {
        d: '/reports/financial?period=year', thieu: ['baoCaoTon'], du: ['quanLy', 'baoCaoLai', 'baoCaoLaiLo', 'oLoiNhuanBaoCao'],
        mat: [...dau('data.pnl.', ['cogs', 'grossProfit', 'grossMargin', 'operatingProfit', 'netProfit', 'netMargin']), 'data.balance.assets.inventoryCost', 'data.balance.assets.total', ...dau('data.balance.liabilities.', ['accountsPayable', 'total']),
            ...dau('data.balance.equity.', ['retainedEarnings', 'inventoryCapital', 'total']), 'data.cashflow.outflow', 'data.cashflow.net', 'data.cashflow.byActivity.operating.outflow', 'data.dailyData[].cogs', ...dau('data.topProducts[].', ['cost', 'profit', 'margin'])],
    },
    // Kiểm kho: người đếm thấy đủ số lượng thừa / thiếu, không thấy giá vốn và giá trị lệch
    { d: '/kiem-kho', mat: ['data.phieu[].giaTriThua', 'data.phieu[].giaTriThieu'], thieu: ['demKho', 'xemTon', 'quanLyKhongVon'], du: ['quanLy'] },
    { d: '/kiem-kho/kk1', mat: ['data.giaTriThua', 'data.giaTriThieu', 'data.dong[].giaVon'], thieu: ['demKho', 'xemTon', 'quanLyKhongVon'], du: ['quanLy'] },
    { d: '/kiem-kho/kk2', mat: ['data.giaTriThua', 'data.giaTriThieu', 'data.dong[].giaVon'], thieu: ['demKho', 'xemTon'], du: ['quanLy'] },
    { d: '/notifications?limit=50', mat: [], thieu: [...VAI_THUONG, 'xemTon'], du: ['quanLy'], khacDong: true },
    // Tổng Quan: mở cho mọi tài khoản, kể cả người không có ô xem sản phẩm
    { d: '/dashboard/stats?period=thisYear', mat: ['data.laiLo', ...dau('data.period.', ['profit', 'profitGrowth', 'margin', 'soSanh.laiGop'])], thieu: [...VAI_THUONG, 'xemTon', 'nhapHang', 'xemNo', 'quanLyKhongVon'], du: [...BA_O, 'quanLy'], rieng: ['source'] },
    { d: '/dashboard/revenue?ky=7days', mat: ['data.diem[].profit'], thieu: [...VAI_THUONG, 'xemTon', 'nhapHang', 'quanLyKhongVon'], du: [...BA_O, 'quanLy'], rieng: ['source'] },
    { d: '/dashboard/revenue?days=7', mat: ['data[].profit'], thieu: [...VAI_THUONG, 'xemTon', 'nhapHang', 'quanLyKhongVon'], du: [...BA_O, 'quanLy'], rieng: ['source'] },
    { d: '/dashboard/viec-can-lam', mat: [], thieu: [...VAI_THUONG, 'xemTon', 'xemNcc', 'datHang', 'quanLyKhongVon'], du: [...BA_O, 'quanLy', 'hanNcc', 'xemNo', 'nhapHang'], khacDong: true, rieng: ['source'] }, // soi từng việc ở nhóm A2
    // Chiến Lược: ai có «Xem báo cáo» cũng mở được trang; thiếu ô giá vốn, lợi nhuận thì bản tính theo doanh thu
    {
        d: CO_HOI, them: nhieuDon, thieu: ['baoCaoTon', 'baoCaoThue', 'lichTien'], du: ['quanLy', 'baoCaoLai', 'oLoiNhuanTongHop', 'oLoiNhuanBaoCao'], khacDong: true,
        mat: ['data.quyMo.loiNhuan', ...dau('data.siLe.nhom[].', ['loiNhuan', 'bienLai', 'tyTrongLoiNhuan']), 'data.banKem.tongTiemNangLoiNhuan', ...dau('data.banKem.cap[].', ['laiTrungBinhB', 'tiemNangLoiNhuan']),
            'data.tapTrung.maHangDauTau[].loiNhuan', ...dau('data.doNhayGia.matHang[].', ['bienLai', 'tang5.loiNhuan', 'giam5.loiNhuan'])],
    },
    { d: '/strategy/cash-forecast?soNgay=30', mat: [], thieu: [], du: ['quanLy', 'lichTien'] }, // ai không đủ hai ô thì bị từ chối — nhóm A2
]

async function main() {
    const ROUTER: Array<[string, any]> = [
        ['products', productRouter], ['categories', categoryRouter], ['inventory', inventoryRouter], ['transactions', transactionRouter], ['suppliers', supplierRouter], ['purchase-orders', purchaseOrderRouter], ['supplier-returns', supplierReturnRouter],
        ['import-receipts', importReceiptRouter], ['import-data', importDataRouter], ['bundles', bundleRouter], ['damaged-warehouse', damagedRouter], ['customers', customerRouter], ['online-orders', onlineOrderRouter],
        ['kiem-kho', kiemKhoRouter], ['reports/financial', financialReportRouter], ['accounting', accountingRouter], ['misa-day', misaDayRouter], ['notifications', notificationRouter], ['returns', returnRouter],
        ['strategy', strategyRouter], ['dashboard', dashboardRouter],
    ]
    let kho = taoPrisma(VON_1)
    const app = express()
    app.use(express.json())
    app.use((req: any, res, next) => {
        const u = NGUOI.find(x => x.id === String(req.headers['x-thu-ai'] || ''))
        if (!u) return res.status(401).json({ error: 'chưa đăng nhập (bộ soát)' })
        req.user = { userId: u.id, email: `${u.id}@vi-du.test`, role: u.role, storeSchema: 'store_thu', branchSchema: 'store_thu', isMainBranch: true }
        req.storePrisma = kho.P
        next()
    })
    for (const [d, r] of ROUTER) {
        for (const l of r.stack) for (const s of [l, ...(l.route?.stack || [])]) if (s.handle === authMiddleware) s.handle = (_q: any, _s: any, n: any) => n()
        app.use('/api/' + d, r)
    }
    const sv = app.listen(0, '127.0.0.1')
    await new Promise(r => sv.once('listening', r))
    // Không ra mạng ngoài: MISA trả danh mục rỗng, chỗ khác thì ghi lại rồi ném
    const fetchThat = globalThis.fetch, ngoaiMang = new Set<string>()
    globalThis.fetch = (async (u: any, o: any) => {
        const url = String(u?.url || u)
        if (url.startsWith('http://127.0.0.1:')) return fetchThat(u, o)
        if (/misa/i.test(url)) return new Response(JSON.stringify({ Success: true, Data: /connect$|token$/.test(url) ? { access_token: 'tk' } : [] }))
        ngoaiMang.add(url.slice(0, 80))
        throw new Error('bộ soát không ra mạng')
    }) as any
    const goc = `http://127.0.0.1:${(sv.address() as AddressInfo).port}/api`
    const goi = async (ai: string, method: string, duong: string, body?: any) => {
        const r = await fetch(goc + duong, { method, headers: { 'x-thu-ai': ai, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
        const chu = await r.text()
        let than: any = null
        try { than = JSON.parse(chu) } catch { /* không phải JSON */ }
        return { ma: r.status, than, chu }
    }
    /** Hỏi một đường khi CSDL mang bộ vốn `v`, theo thứ tự người; bộ đệm trống ở đầu lượt. */
    const hoi = async (v: Von, d: string, ais: string[], them?: Ca['them']) => {
        kho = taoPrisma(v)
        them?.(kho, v)
        await cacheDel('*')
        const ra: Record<string, Awaited<ReturnType<typeof goi>>> = {}
        for (const ai of ais) ra[ai] = await goi(ai, 'GET', d)
        return ra
    }

    // ══ A. ĐƯỜNG ĐỌC ═══════════════════════════════════════════════════════════════════
    nhom('A. Đường đọc: chủ thấy đủ, người thiếu ô thấy bớt đúng các trường đã kê')
    for (const c of DUONG) {
        const du = ['chu', 'chuOwner', ...(c.du || [])]
        const m1 = await hoi(VON_1, c.d, [...du, ...c.thieu], c.them), m2 = await hoi(VON_2, c.d, [...du, ...c.thieu], c.them)
        const nguoc = await hoi(VON_1, c.d, [...c.thieu, ...du], c.them) // người thiếu quyền hỏi TRƯỚC, đệm ấm bằng lượt của họ
        for (const m of [m1, m2, nguoc]) for (const x of Object.values(m)) if (c.rieng) x.than = bo(x.than, c.rieng)
        const cua = m1.chu
        const loi: string[] = []
        if (cua.ma !== 200) loi.push(`chủ nhận ${cua.ma} ${cua.chu.slice(0, 200)}`)
        const coTruong = phang(cua.than)
        for (const t of c.mat) if (![...coTruong.keys()].some(k => k === t || k.startsWith(t + '.') || k.startsWith(t + '['))) loi.push(`bản của chủ không có «${t}» — dữ liệu thử chưa chạm tới`)
        if (chuan(m1.chu.than) === chuan(m2.chu.than)) loi.push('đổi vốn mà bản của chủ không đổi — ca này không soi được gì')
        for (const ai of du) for (const [ten, x] of [['', m1], [' (đệm ấm từ người thiếu quyền)', nguoc]] as const) if (chuan(x[ai].than) !== chuan(cua.than)) loi.push(`${ai}${ten}: khác bản của chủ — ${x[ai].ma} ${x[ai].chu.slice(0, 160)}`)
        const dem = bo(cua.than, c.mat)
        for (const ai of c.thieu) {
            if (m1[ai].ma !== 200) { loi.push(`${ai}: ${m1[ai].ma} ${m1[ai].chu.slice(0, 160)}`); continue }
            for (const t of c.mat) if ([...phang(m1[ai].than).keys()].some(k => k === t || k.startsWith(t + '.') || k.startsWith(t + '['))) loi.push(`${ai}: còn «${t}»`)
            if (!c.khacDong && chuan(m1[ai].than) !== chuan(dem)) {
                const a = phang(m1[ai].than), b = phang(dem)
                loi.push(`${ai}: khác bản của chủ ở chỗ KHÔNG kê — thiếu ${JSON.stringify([...b.keys()].filter(k => !a.has(k)))}, thừa ${JSON.stringify([...a.keys()].filter(k => !b.has(k)))}`)
            }
            if (!c.conTien && chuan(m1[ai].than) !== chuan(m2[ai].than)) loi.push(`${ai}: đổi vốn thì câu trả lời đổi theo — còn lộ`)
            if (chuan(m1[ai].than) !== chuan(nguoc[ai].than)) loi.push(`${ai}: hỏi trước và hỏi sau chủ ra hai bản khác nhau — đệm lẫn quyền`)
        }
        dung(`${c.d}${c.thieu.length ? ` — ẩn với ${c.thieu.length} người, ${du.length} người thấy đủ` : ''}`, loi.length === 0, loi.slice(0, 6))
    }

    nhom('A2. Tổng Quan, Chiến Lược: phần không kê được thành trường')
    {
        // Việc cần làm: người thiếu ô vẫn thấy ĐỦ việc, hai việc với nhà cung cấp chỉ mất số tiền
        const m = await hoi(VON_1, '/dashboard/viec-can-lam', ['chu', 'thuNgan'])
        const cua = m.chu.than.data, an = m.thuNgan.than.data
        const cat = (ds: any[]) => ds.map(v => (NCC.includes(v.ma) ? bo(v, ['soTien', 'chiTiet', 'danhSach[].moTa']) : v))
        const NCC = ['han-tra-ncc', 'tra-ncc-cho-hoa-don'], haiViec = NCC.map(ma => an.items.find((v: any) => v.ma === ma))
        dung('Việc cần làm: đủ việc như chủ, hai việc với nhà cung cấp chỉ mất số tiền', chuan(cat(cua.items)) === chuan(cat(an.items)) && haiViec.every(v => v && !('soTien' in v) && v.soLuong > 0)
            && cua.items.filter((v: any) => NCC.includes(v.ma)).every((v: any) => v.soTien > 0) && an.items.some((v: any) => v.ma === 'khach-no' && v.soTien > 0), { chu: cua.items.map((v: any) => v.ma), an: an.items })
        dung('Việc cần làm: câu chữ không còn số tiền, phần còn lại đọc được', haiViec[0]?.chiTiet === 'Trả trễ là mất chiết khấu và mất cửa lấy hàng gối đầu lần sau.'
            && haiViec[1]?.danhSach.length > 0 && haiViec[1].danhSach.every((d: any) => /^NCC Thử · \d\d\/\d\d\/\d{4}$/.test(d.moTa)), haiViec)

        // Sơ đồ quy trình đọc chung bộ đệm với Việc cần làm: ai mở trước thì bản nằm trong đệm vẫn phải đủ
        kho = taoPrisma(VON_1); await cacheDel('*')
        const soDo = await goi('thuNgan', 'GET', '/dashboard/so-do-quy-trinh')
        const sau = [await goi('chu', 'GET', '/dashboard/viec-can-lam'), await goi('thuNgan', 'GET', '/dashboard/viec-can-lam')]
        dung('Sơ đồ quy trình mở trước: chủ vẫn thấy đủ tiền, người thiếu ô vẫn không thấy', soDo.ma === 200 && sau.every(x => x.than.source === 'cache') && chuan(sau[0].than.data) === chuan(cua) && chuan(sau[1].than.data) === chuan(an),
            { soDo: soDo.ma, nguon: sau.map(x => x.than.source) })
        const sd = [await hoi(VON_1, '/dashboard/so-do-quy-trinh', ['chu', 'thuNgan']), await hoi(VON_2, '/dashboard/so-do-quy-trinh', ['chu', 'thuNgan'])]
        dung('Sơ đồ quy trình: không mang tiền vốn, tiền nợ — đổi vốn không đổi gì, mọi người thấy như nhau', new Set(sd.flatMap(x => [chuan(x.chu.than.data), chuan(x.thuNgan.than.data)])).size === 1)

        // Cơ hội tăng trưởng: dữ liệu thử chạm tới đủ các phần, bản theo doanh thu có nội dung và không bảo người xem đi nhập giá vốn
        const ch = await hoi(VON_1, CO_HOI, ['chu', 'baoCaoTon'], nhieuDon)
        const c = ch.chu.than.data, a = ch.baoCaoTon.than.data, chu = ch.baoCaoTon.chu, khuyen = (x: any, ma: string) => x.khuyenNghi.find((k: any) => k.ma === ma)
        dung('Cơ hội: dữ liệu thử đủ để cả bốn phần có lãi chịu kết luận', [c, a].every(x => x.siLe.duocKetLuan && x.siLe.nhom.every((n: any) => n.soDon > 0) && x.banKem.cap.length > 0 && x.tapTrung.duocKetLuan && x.doNhayGia.matHang.length === 2)
            && !!khuyen(c, 'gia') && khuyen(c, 'combo')?.uocTinh > 0, { c: c?.khuyenNghi, nhay: c?.doNhayGia })
        dung('Cơ hội: người thiếu ô nhận bản xếp theo doanh thu', a.tapTrung.maHangDauTau.length > 0 && a.tapTrung.maHangDauTau.every((x: any, i: number, ds: any[]) => x.doanhThu > 0 && (i === 0 || ds[i - 1].doanhThu >= x.doanhThu))
            && /tạo ra 80% doanh thu/.test(a.tapTrung.nhanXet) && !khuyen(a, 'gia') && khuyen(a, 'combo')?.uocTinh === null && /doanh thu tăng khoảng [\d.]+đ/.test(khuyen(a, 'combo').lamGi), a.tapTrung)
        dung('Cơ hội: nói rõ vì sao không có lãi, không bảo nhập giá vốn', a.ghiChu.some((g: string) => g.includes('chưa được cấp quyền xem giá vốn')) && !/Chưa có giá vốn|Thiếu giá vốn|Nhập giá vốn|lợi nhuận ước tính bên cạnh|Lợi nhuận trải/.test(chu)
            && !/chưa được cấp quyền/.test(ch.chu.chu), a.ghiChu)

        // Lịch tiền: phải có CẢ ô xem số dư ngân hàng lẫn ô xem tiền nhà cung cấp; thiếu ô nào thì câu từ chối gọi tên ô đó
        const o = { nganHang: '«Xem» ở mục Thuế & Kế toán', ncc: '«Xem nợ» ở mục Nhà cung cấp' }
        const lt = await hoi(VON_1, '/strategy/cash-forecast', ['thuNgan', 'xemNo', 'baoCaoLai', 'baoCaoThue', 'baoCaoTon'])
        const cam = (ai: string, co: string[], khong: string[]) => lt[ai].ma === 403 && lt[ai].than.code === 'THIEU_QUYEN' && !('data' in lt[ai].than) && co.every(x => lt[ai].than.error.includes(x)) && !khong.some(x => lt[ai].than.error.includes(x))
        dung('Lịch tiền: thiếu ô nào thì từ chối và gọi tên ô đó', cam('baoCaoLai', [o.nganHang], [o.ncc]) && cam('baoCaoThue', [o.ncc], [o.nganHang]) && cam('baoCaoTon', [o.nganHang, o.ncc], []), lt)
        dung('Chiến Lược: không có «Xem báo cáo» thì không mở được đường nào', cam('thuNgan', ['reports.view'], []) && cam('xemNo', ['reports.view'], []) && (await hoi(VON_1, CO_HOI, ['thuNgan'])).thuNgan.ma === 403)
    }

    // ══ B. LỆNH GHI ════════════════════════════════════════════════════════════════════
    const ghi = async (v: Von, ai: string, method: string, d: string, body?: any) => {
        kho = taoPrisma(v)
        await cacheDel('*')
        return { r: await goi(ai, method, d, body), B: kho.B }
    }
    const hang = (B: any, id = 'sp1') => B.product.rows.find((x: Dong) => x.id === id)

    nhom('B1. Câu trả lời của lệnh ghi: người thiếu ô nhận y như nhau dù vốn khác, chủ thì thấy số')
    const LENH: Array<[string, string, string, string, any, number]> = [
        ['Sửa tên hàng', 'suaTen', 'PUT', '/products/sp1', { name: 'Quạt đổi tên' }, 200],
        ['Tạo nhanh mã lúc nhập hàng, tên đã có', 'taoNhanh', 'POST', '/import-data/quick-product', { name: 'Quạt thử' }, 200],
        ['Xem trước gộp hai mã', 'quanLyKhongVon', 'POST', '/products/merge', { fromSku: 'QT-1', toSku: 'DT-1', rate: 24, dryRun: true }, 200],
        ['Gộp hai mã, bị chặn vì vốn lệch hệ số', 'quanLyKhongVon', 'POST', '/products/merge', { fromSku: 'QT-1', toSku: 'DT-1', rate: 24, dryRun: false }, 400],
        ['Nối hàng trên sàn với mã trong kho', 'quanLyKhongVon', 'PUT', '/online-orders/products/op1/link', { localProductId: 'sp1' }, 200],
        ['Đưa hàng hư đã sửa về kho bán', 'khoHu', 'POST', '/damaged-warehouse/xuat', { productId: 'sp1', entryIds: ['lo1'], quantity: 1, cachXuLy: 'sua-xong', phiSuaChua: 5000 }, 201],
        ['Kiểm kho: ghi số đếm', 'demKho', 'PUT', '/kiem-kho/kk2/dong', { dong: [{ productId: 'sp1', soDem: 48 }] }, 200],
        ['Kiểm kho: chốt phiếu', 'demKho', 'POST', '/kiem-kho/kk2/chot', {}, 200],
        ['Huỷ hàng khách trả', 'traHang', 'POST', '/returns/th1/dispose', { reason: 'vỡ' }, 200],
    ]
    for (const [ten, ai, method, d, body, ma] of LENH) {
        const a = await ghi(VON_1, ai, method, d, body), b = await ghi(VON_2, ai, method, d, body), c1 = await ghi(VON_1, 'chu', method, d, body), c2 = await ghi(VON_2, 'chu', method, d, body)
        const sach = (x: any) => chuan(x.r.than).replace(/"(id|entryId)":"[^"]*-\d+"/g, '"$1":"…"')
        dung(ten, a.r.ma === ma && c1.r.ma === ma && sach(a) === sach(b) && sach(c1) !== sach(c2),
            { ma: [a.r.ma, c1.r.ma], doiVonThiDoi: sach(a) !== sach(b), chuThay: sach(c1) !== sach(c2), nhan: a.r.chu.slice(0, 500) })
    }

    nhom('B2. Lưu hàng không mất giá vốn')
    const luu = async (ten: string, ai: string, body: any, ma: number, vonSau: number, tenSau = 'Quạt đổi tên') => {
        const { r, B } = await ghi(VON_1, ai, 'PUT', '/products/sp1', { name: 'Quạt đổi tên', ...body })
        dung(ten, r.ma === ma && hang(B).costPrice === vonSau && hang(B).name === tenSau, { ma: r.ma, von: hang(B).costPrice, ten: hang(B).name, tra: r.chu.slice(0, 200) })
    }
    await luu('Không thấy vốn, form gửi vốn 0 (web, app Android bản cũ) ⇒ giữ vốn, vẫn đổi tên', 'suaTen', { costPrice: 0 }, 200, VON_1.quat)
    await luu('Không thấy vốn, form không gửi vốn ⇒ giữ vốn', 'suaTen', {}, 200, VON_1.quat)
    await luu('Không thấy vốn nhưng có ô «Sửa giá vốn», để trống ⇒ giữ vốn', 'suaVon', { costPrice: 0 }, 200, VON_1.quat)
    await luu('Không thấy vốn nhưng có ô «Sửa giá vốn», gõ số mới ⇒ ghi số mới', 'suaVon', { costPrice: 70001 }, 200, 70001)
    await luu('Không có ô «Sửa giá vốn» mà gõ số mới ⇒ từ chối, không ghi gì', 'suaTen', { costPrice: 70001 }, 403, VON_1.quat, 'Quạt thử')
    await luu('Chủ cố ý ghi vốn 0 ⇒ ghi 0', 'chu', { costPrice: 0 }, 200, 0)
    {
        // Đúng việc màn sửa làm: nạp hàng, đổi tên, gửi lại CẢ thân; chỗ trống web cũ điền 0
        kho = taoPrisma(VON_1); await cacheDel('*')
        const nap = (await goi('suaTen', 'GET', '/products/sp1')).than.data
        const r = await goi('suaTen', 'PUT', '/products/sp1', { ...nap, name: 'Quạt đổi tên', costPrice: Number(nap.costPrice) || 0, category: undefined, brand: undefined })
        dung('Nạp hàng rồi gửi lại cả thân ⇒ giữ vốn, tồn, giá bán', !('costPrice' in nap) && r.ma === 200 && hang(kho.B).costPrice === VON_1.quat && hang(kho.B).stock === 47 && hang(kho.B).sellingPrice === GIA_BAN && hang(kho.B).name === 'Quạt đổi tên', { ma: r.ma, sau: hang(kho.B), tra: r.chu.slice(0, 200) })
        // Đơn đặt hàng: người sửa thấy đơn giá nên lưu lại không về 0
        kho = taoPrisma(VON_1); await cacheDel('*')
        const don = (await goi('quanLyDatHang', 'GET', '/purchase-orders/po1')).than.data
        const r2 = await goi('quanLyDatHang', 'PUT', '/purchase-orders/po1', { supplierId: don.supplierId, supplierName: don.supplierName, notes: 'giao sớm', items: don.items })
        const sau = kho.B.purchaseOrder.rows[0]
        dung('Sửa ghi chú đơn đặt hàng ⇒ đơn giá, tổng tiền còn nguyên', r2.ma === 200 && sau.notes === 'giao sớm' && sau.items[0].unitPrice === VON_1.dat && sau.totalAmount === VON_1.dat * 5, { ma: r2.ma, sau, tra: r2.chu.slice(0, 200) })
        const t = await ghi(VON_1, 'taoNhanh', 'POST', '/products', { name: 'Hàng mới', sku: 'HM-1', categoryId: 'dm1', costPrice: 5003, sellingPrice: 9000 })
        const moi = t.B.product.rows.find((x: Dong) => x.sku === 'HM-1')
        dung('Tạo hàng: vốn người đó gõ được ghi, câu trả lời không nhắc lại vốn', t.r.ma === 201 && moi?.costPrice === 5003 && !t.r.chu.includes('costPrice'), { ma: t.r.ma, moi, tra: t.r.chu.slice(0, 200) })
    }

    nhom('B3. Bán, trả, huỷ ở quầy: thu ngân làm được như cũ, câu trả lời không mang vốn, lãi')
    const BAN = {
        items: [{ productId: 'sp1', productName: 'Quạt thử', sku: 'QT-1', quantity: 2, unitPrice: GIA_BAN, discount: 0, lineTotal: 198000 }],
        payments: [{ type: 'cash', amount: 198000 }], subtotal: 198000, discount: 0, tax: 0, total: 198000,
    }
    for (const [ten, method, d, body, ma, tonSau] of [
        ['Bán 2 quạt', 'POST', '/transactions', BAN, 201, 45], ['Khách trả cả phiếu', 'PUT', '/transactions/hd1/return', { reason: 'đổi ý' }, 200, 49], ['Huỷ phiếu', 'PUT', '/transactions/hd1/void', { reason: 'bấm nhầm' }, 200, 49],
    ] as Array<[string, string, string, any, number, number]>) {
        const a = await ghi(VON_1, 'thuNgan', method, d, body), b = await ghi(VON_2, 'thuNgan', method, d, body)
        const sach = (x: any) => chuan(x.r.than).replace(/"(id|receiptNumber|code|transactionId)":"[^"]*"/g, '"$1":"…"')
        dung(ten, a.r.ma === ma && hang(a.B).stock === tonSau && !/"(costPrice|cogs|profit)"/.test(a.r.chu) && sach(a) === sach(b), { ma: a.r.ma, ton: hang(a.B).stock, doiVonThiDoi: sach(a) !== sach(b), nhan: a.r.chu.slice(0, 500) })
    }

    // ══ C. THÔNG BÁO ĐẨY ═══════════════════════════════════════════════════════════════
    nhom('C. Thông báo đẩy về máy: tin mang vốn, lãi, tiền nợ NCC chỉ tới người có ô')
    const CO_VON = ['chu', 'chuOwner', 'quanLy', ...BA_O, 'oLoiNhuanBaoCao', 'baoCaoLai']
    for (const [type, title, can] of [
        ['loi_nhuan_thap', 'Lợi nhuận thấp', CO_VON], ['weekly-brief', 'Tóm tắt tuần', CO_VON], ['warning', 'Shopee Pilot: đổi giá', CO_VON],
        ['payment_due', 'Sắp tới hạn trả nhà cung cấp', [...CO_VON, 'nhapHang', 'xemNo', 'hanNcc', 'lichTien']], ['info', 'Lịch nghỉ', null],
    ] as Array<[string, string, string[] | null]>) {
        kho = taoPrisma(VON_1)
        await sendPushToStore(kho.P, title, 'nội dung', { type })
        const cau = kho.goi.find(x => x.includes('SELECT token FROM "DeviceToken"')) || ''
        const toi = cau.includes('ANY($1') ? (JSON.parse(cau.split(' ## ')[1])[0] as string[]).sort() : cau ? null : []
        dung(`${title} ⇒ ${can ? can.length + ' người' : 'mọi máy'}`, JSON.stringify(toi) === JSON.stringify(can && [...can].sort()), { toi, can })
    }

    // ══ D. CÂU CHỮ, PHIẾU BÁN ══════════════════════════════════════════════════════════
    nhom('D. Câu báo giá sàn, câu trả lời lúc bán')
    const cauSan = chanGiaDuoiSan(80000, { hopLe: true, giaSan: 93217, giaHoaVon: 88121, thamSo: { bienToiThieuPct: 5, phiAffiliatePct: 0 } } as any) || ''
    const che = cheGiaSan(cauSan)
    dung('Câu chặn giá dưới sàn: che giá sàn, giá hoà vốn, giữ giá đang bán', /93\.217đ/.test(cauSan) && /88\.121đ/.test(cauSan) && !/93\.217|88\.121/.test(che) && che.includes('80.000đ'), { cauSan, che })
    const phieu = boGiaVonPhieuBan({ id: 'hd1', total: 198000, cogs: 5, profit: 6, thieuGiaVon: false, items: [{ id: 'db1', unitPrice: GIA_BAN, costPrice: 7, product: { costPrice: 8, name: 'Quạt' } }, { id: 'db2', unitPrice: 1, product: { costPrice: 9 } }] })
    dung('Phiếu bán: bỏ vốn, lãi ở đầu phiếu và từng dòng, giữ phần còn lại', chuan(phieu) === chuan({ id: 'hd1', total: 198000, items: [{ id: 'db1', unitPrice: GIA_BAN, product: { name: 'Quạt' } }, { id: 'db2', unitPrice: 1 }] }), phieu)

    nhom('E. Bộ soát tự kiểm')
    dung('Mọi câu SQL thô đều có dòng mẫu, không cột lạ', sqlLa.size === 0, [...sqlLa])
    dung('Không ra mạng ngoài', ngoaiMang.size === 0, [...ngoaiMang])

    sv.close()
    inRa(`\n${soHong ? '✗' : '✓'} check:gia-von-theo-quyen — ${soDat}/${soDat + soHong} ca đạt`)
    process.exit(soHong ? 1 : 0)
}

main().catch(e => { inRa('[check:gia-von-theo-quyen] vỡ:', e); process.exit(2) })
