/**
 * Bộ soát QUYỀN CỦA THU NGÂN / NHÂN VIÊN (28/12/2026).
 *   npx tsx scripts/check-quyen-thu-ngan.ts
 *
 * Canh năm chỗ: tích điểm, giá vốn (bảng giá + thẻ kho), số hoá đơn của phiếu bán, số dư + sao kê ngân hàng, phát hành
 * hoá đơn điện tử bằng tài khoản chủ (owner). Bảng quyền từng đường: xem chú thích ở lib/anTruongTheoQuyen.ts, routes/loyalty.ts,
 * routes/ebanking.ts.
 *  A. KIỂM KÊ loyalty.ts + ebanking.ts: chạy các lớp chặn thật của MỌI route với thu ngân ⇒ phải 403. Route mới thêm vào
 *     hai tệp này mà quên khoá ⇒ đỏ.
 *  B. HTTP THẬT qua Express: đúng middleware + handler của từng route, chỉ thay phần đăng nhập và CSDL (theo select). Mỗi chỗ
 *     có cả hai chiều: người thiếu quyền bị chặn (dữ liệu KHÔNG đổi) hoặc không thấy trường nhạy cảm; chủ và quản lý vẫn
 *     dùng được; việc hằng ngày của quầy (đọc bảng giá, chọn tài khoản nhận tiền, đánh dấu «Lấy HĐ») vẫn 200.
 *
 * Trường bị ẩn được dò hai lần: khoá không có trong JSON, và CON SỐ không nằm ở đâu trong cả câu trả lời (số vốn dưới đây là
 * số lạ, không trùng giá bán hay số lượng nào) — bắt được cả khi nó lọt ra dưới tên trường khác.
 *
 * Không DB, không mạng ngoài (máy chủ thử nghe 127.0.0.1 cổng ngẫu nhiên). Mọi số liệu là số bịa.
 */
import express from 'express'
import type { AddressInfo } from 'net'
import loyaltyRouter from '../src/routes/loyalty'
import priceListRouter from '../src/routes/priceLists'
import inventoryRouter from '../src/routes/inventory'
import transactionRouter from '../src/routes/transactions'
import ebankingRouter from '../src/routes/ebanking'
import bankAccountRouter from '../src/routes/bankAccounts'
import einvoiceRouter from '../src/routes/einvoice'
import { authMiddleware } from '../src/middleware/auth'

let soDat = 0, soHong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    if (ok) soDat++
    else soHong++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet).slice(0, 600) : ''}`)
}
const nhom = (ten: string) => console.log(`\n── ${ten}`)

// ─── Người dùng thử ──────────────────────────────────────────────────────────────────────────────────────
type Dong = Record<string, any>
const Q = (...ds: string[]) => JSON.stringify(ds)
const NGUOI: Dong[] = [
    { id: 'chu', role: 'admin', permissions: null },      // người tạo cửa hàng (auth.ts gán 'admin')
    { id: 'chuOwner', role: 'owner', permissions: null },
    { id: 'quanLy', role: 'manager', permissions: null },
    { id: 'thuNgan', role: 'cashier', permissions: null },
    { id: 'nhanVien', role: 'staff', permissions: '[]' },
    { id: 'baoHanh', role: 'warranty', permissions: null },
    { id: 'taiXe', role: 'driver', permissions: null },
    // Quyền lẻ — danh sách đã gán THAY quyền theo vai trò
    { id: 'thuNganThuChi', role: 'cashier', permissions: Q('pos', 'products.view_list', 'cashflow.view', 'cashflow.create_income', 'cashflow.create_expense') },
    { id: 'coGiaVon', role: 'staff', permissions: Q('products.view_list', 'products.view_cost') },
    { id: 'nhapHang', role: 'staff', permissions: Q('products.view_list', 'import.view', 'import.create') },
    { id: 'hopThu', role: 'staff', permissions: Q('mailbox.view', 'mailbox.manage') },
    { id: 'xemThu', role: 'staff', permissions: Q('mailbox.view') },
    { id: 'xemThue', role: 'staff', permissions: Q('tax.view') },
    { id: 'suaThue', role: 'staff', permissions: Q('tax.view', 'tax.edit') },
    { id: 'phatHanh', role: 'staff', permissions: Q('einvoice.view', 'einvoice.issue') },
    { id: 'xemDiem', role: 'staff', permissions: Q('loyalty.view') },
]
const CHU_VA_QUAN_LY = ['chu', 'chuOwner', 'quanLy']

// ─── CSDL giả: theo select / include, toán tử lạ ⇒ ném lỗi (không lặng lẽ «khớp hết») ────────────────────
const so = (v: any) => (v instanceof Date ? v.getTime() : v)
function khop(r: Dong, where: any): boolean {
    for (const [k, dk] of Object.entries(where || {}) as Array<[string, any]>) {
        if (dk === undefined) continue
        if (k === 'AND') { if (!(Array.isArray(dk) ? dk : [dk]).every((w: any) => khop(r, w))) return false; continue }
        if (k === 'OR') { if (!dk.some((w: any) => khop(r, w))) return false; continue }
        const v = r[k] ?? null
        if (dk === null || typeof dk !== 'object' || dk instanceof Date) { if (so(v) !== so(dk)) return false; continue }
        for (const [tt, gt] of Object.entries(dk) as Array<[string, any]>) {
            if (tt === 'mode') continue
            const ok = tt === 'in' ? gt.includes(v) : tt === 'not' ? v !== gt : tt === 'contains' ? String(v ?? '').toLowerCase().includes(String(gt).toLowerCase())
                : tt === 'gte' ? so(v) >= so(gt) : tt === 'lte' ? so(v) <= so(gt) : tt === 'lt' ? so(v) < so(gt) : tt === 'gt' ? so(v) > so(gt) : null
            if (ok === null) throw new Error(`CSDL giả chưa biết toán tử ${k}.${tt}`)
            if (!ok) return false
        }
    }
    return true
}
let soThuTu = 0
function bang(ten: string, rows: Dong[]) {
    const ra = (r: Dong, a: any = {}) => a.select
        ? Object.fromEntries(Object.keys(a.select).filter(k => a.select[k]).map(k => [k, r[k]]))
        : { ...r, ...(a.include?.transactions ? { transactions: r.transactions || [] } : {}) }
    const sap = (ds: Dong[], ob: any) => {
        const [k, huong] = Object.entries((Array.isArray(ob) ? ob[0] : ob) || {})[0] as [string, string] || []
        return k ? [...ds].sort((x, y) => (so(x[k]) < so(y[k]) ? -1 : so(x[k]) > so(y[k]) ? 1 : 0) * (huong === 'desc' ? -1 : 1)) : ds
    }
    const mot = (a: any) => rows.find(r => khop(r, a.where)) || null
    const ghi = (r: Dong, data: any) => {
        for (const [k, v] of Object.entries(data) as Array<[string, any]>) {
            if (v === undefined) continue
            r[k] = v && typeof v === 'object' && !(v instanceof Date)
                ? ('increment' in v ? (r[k] || 0) + v.increment : 'decrement' in v ? (r[k] || 0) - v.decrement : v) : v
        }
        return r
    }
    return {
        rows,
        findMany: async (a: any = {}) => sap(rows.filter(r => khop(r, a.where)), a.orderBy).slice(a.skip || 0, (a.skip || 0) + (a.take ?? 1e9)).map(r => ra(r, a)),
        findFirst: async (a: any = {}) => { const r = mot(a); return r ? ra(r, a) : null },
        findUnique: async (a: any) => { const r = mot(a); return r ? ra(r, a) : null },
        count: async (a: any = {}) => rows.filter(r => khop(r, a.where)).length,
        aggregate: async (a: any = {}) => ({
            _sum: Object.fromEntries(Object.keys(a._sum || {}).map(f => [f, rows.filter(r => khop(r, a.where)).reduce((s, r) => s + (r[f] || 0), 0)])),
        }),
        create: async (a: any) => { const r = ghi({ id: `${ten}-${++soThuTu}`, createdAt: new Date() }, a.data); rows.push(r); return ra(r, a) },
        update: async (a: any) => { const r = mot(a); if (!r) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' }); return ra(ghi(r, a.data), a) },
        delete: async (a: any) => { const r = mot(a); if (!r) throw Object.assign(new Error('Record to delete does not exist'), { code: 'P2025' }); return rows.splice(rows.indexOf(r), 1)[0] },
    }
}

/* Số lạ — dò được trong cả câu trả lời. Giá bán và số lượng dưới đây không chứa các chuỗi này. */
const VON = 61237, GIA_NHAP = 60419, SO_DU = 88123457, TIEN_SAO_KE = 7345671
const GIA_BAN = 99000, GIA_SI = 90000
const ngay = (n: number) => new Date(Date.UTC(2026, 10, n, 3))
/** Mỗi loại một dòng — loại nào ghi giá gì là theo nơi ghi thật (transactions, returns, importReceipts, chuyenChiNhanh, salesTrips). */
const THE_KHO: Array<[string | null, string, number, number, 'ban' | 'von']> = [
    ['import_receipt', 'import', 50, GIA_NHAP, 'von'],
    ['sale', 'sale', -3, GIA_BAN, 'ban'],
    ['void', 'adjustment', 1, GIA_BAN, 'ban'],
    ['revision', 'adjustment', 1, GIA_BAN, 'ban'],
    ['return', 'return', 1, GIA_BAN, 'ban'],
    ['sale_return', 'return', 1, GIA_BAN, 'ban'],
    ['sale_return_dispose', 'dispose', -1, GIA_BAN, 'ban'],
    ['import_return', 'export', -2, GIA_NHAP, 'von'],
    ['branch_transfer', 'transfer_out', -4, VON, 'von'],
    ['sales_trip_damaged', 'export', -1, VON, 'von'],
    ['sales_trip_shortage', 'adjustment', -1, VON, 'von'],
    ['sales_trip_surplus', 'adjustment', 1, VON, 'von'],
    ['loai_chua_khai', 'adjustment', -1, VON, 'von'], // loại thêm sau này mà quên khai ⇒ phải ẨN
    [null, 'import', 5, GIA_NHAP, 'von'],             // dòng cũ không ghi loại
]

function taoPrisma() {
    const B: Record<string, ReturnType<typeof bang>> = {
        user: bang('user', NGUOI.map(u => ({ ...u }))),
        loyaltyMember: bang('loyaltyMember', [
            { id: 'tv1', name: 'Khách Thử', phone: '0900000001', tier: 'bronze', totalPoints: 100, lifetimePoints: 100, totalSpent: 0, createdAt: ngay(1) },
        ]),
        loyaltyTransaction: bang('loyaltyTransaction', []),
        product: bang('product', [
            { id: 'sp1', name: 'Quạt thử', sku: 'QT-1', stock: 47, sellingPrice: GIA_BAN, costPrice: VON, category: { name: 'Quạt' }, mergedIntoId: null, mergedRate: null },
            // mã đã gộp: thẻ kho của nó là thẻ của sp1 quy đổi ×10 — đơn giá được TÍNH LẠI sau khi đọc dòng
            { id: 'spGop', name: 'Quạt thử (thùng 10)', sku: 'QT-T', stock: 0, sellingPrice: GIA_BAN, costPrice: 0, category: null, mergedIntoId: 'sp1', mergedRate: 10 },
        ]),
        priceListItem: bang('priceListItem', [{ id: 'g1', priceListId: 'bg1', productId: 'sp1', price: GIA_SI }]),
        priceList: bang('priceList', [{ id: 'bg1', name: 'Giá sỉ', active: true, isDefault: false, createdAt: ngay(1) }]),
        inventoryTransaction: bang('inventoryTransaction', THE_KHO.map(([referenceType, type, quantity, unitPrice], i) => ({
            id: `k${i}`, productId: 'sp1', productName: 'Quạt thử', productSku: 'QT-1', type, referenceType, referenceId: `CT-${i}`, quantity, unitPrice,
            costPriceAfter: VON, reason: 'thử', note: null, supplierId: null, supplierName: null, branchId: null, userId: 'chu', userName: 'Người thử', createdAt: ngay(i + 1),
        }))),
        transaction: bang('transaction', [
            { id: 'hd1', receiptNumber: 'HD-THU-1', branchId: null, vatStatus: 'none', vatInvoiceNumber: null, vatIssuedAt: null, layHoaDon: false },
        ]),
        bankAccount: bang('bankAccount', [
            { id: 'tk1', bankName: 'NH THỬ', accountNumber: '000111222', accountName: 'CUA HANG THU', isDefault: true, status: 'active', currency: 'VND', balance: SO_DU, branchId: null, createdAt: ngay(1) },
        ]),
        bankTransaction: bang('bankTransaction', [
            { id: 'gd1', bankAccountId: 'tk1', type: 'credit', amount: TIEN_SAO_KE, description: 'thử', date: ngay(5), isReconciled: false, createdAt: ngay(5) },
        ]),
        bankConnectionConfig: bang('bankConnectionConfig', []),
    }
    const goc: any = { $executeRawUnsafe: async () => 0, $queryRawUnsafe: async () => [], $transaction: async (f: any) => (typeof f === 'function' ? f(P) : Promise.all(f)) }
    // bảng chưa khai ⇒ bảng rỗng (vd cấu hình HĐĐT: chưa có ⇒ «Chưa cấu hình NCC hóa đơn»)
    const P: any = new Proxy(goc, {
        get: (t, k) => (k in t ? t[k] : typeof k !== 'string' || k === 'then' || k.startsWith('$') || k.startsWith('_') ? undefined : (B[k] ||= bang(k, []))),
    })
    return { P, B }
}

// ─── Route của một router ────────────────────────────────────────────────────────────────────────────────
const tuyenCua = (router: any) => router.stack.filter((l: any) => l.route).flatMap((l: any) =>
    Object.keys(l.route.methods).map(m => ({ k: `${m.toUpperCase()} ${l.route.path}`, method: m, lop: l.route.stack.map((x: any) => x.handle) as Function[] })))

/** Chạy các lớp GIỮA authMiddleware và handler ⇒ 0 = tới được handler, khác 0 = mã bị chặn. Body hợp lệ cho mọi schema. */
async function quaKhoa(lop: Function[], ai: string, P: any): Promise<number> {
    const u = NGUOI.find(x => x.id === ai)!
    const req: any = {
        user: { userId: u.id, role: u.role, storeSchema: 'store_thu', isMainBranch: true }, storePrisma: P, params: { id: 'x' }, query: {}, headers: {},
        body: { name: 'Khách', action: 'earn', amount: 10 },
    }
    for (const h of lop.slice(1, -1)) {
        let tiep = false
        const res: any = { ma: 200, status(c: number) { this.ma = c; return this }, json() { return this } }
        await h(req, res, () => { tiep = true })
        if (!tiep) return res.ma
    }
    return 0
}

async function main() {
    // ══ A. KIỂM KÊ ═════════════════════════════════════════════════════════════════════════════════════════
    nhom('A. Kiểm kê: mọi route của loyalty.ts và ebanking.ts đều chặn thu ngân')
    for (const [tep, router, toiThieu] of [['loyalty.ts', loyaltyRouter, 6], ['ebanking.ts', ebankingRouter, 22]] as Array<[string, any, number]>) {
        const ds = tuyenCua(router), { P } = taoPrisma()
        dung(`${tep}: đọc được route (≥ ${toiThieu})`, ds.length >= toiThieu, ds.length)
        dung(`${tep}: route nào cũng mở đầu bằng authMiddleware`, ds.every((t: any) => t.lop[0] === authMiddleware), ds.filter((t: any) => t.lop[0] !== authMiddleware).map((t: any) => t.k))
        for (const ai of ['thuNgan', 'baoHanh', 'taiXe']) {
            const lot: string[] = []
            for (const t of ds) if (await quaKhoa(t.lop, ai, P) !== 403) lot.push(t.k)
            dung(`${tep}: ${ai} ⇒ 403 ở cả ${ds.length} route`, lot.length === 0, lot)
        }
        const biChan: string[] = []
        for (const t of ds) for (const ai of ['chu', 'quanLy']) if (await quaKhoa(t.lop, ai, P) !== 0) biChan.push(`${ai} ${t.k}`)
        dung(`${tep}: chủ (admin) và quản lý qua mọi route`, biChan.length === 0, biChan)
    }

    // ══ B. HTTP THẬT ═══════════════════════════════════════════════════════════════════════════════════════
    let { P, B } = taoPrisma()
    const lamMoi = () => { ({ P, B } = taoPrisma()) }
    const choQua = (_req: any, _res: any, next: any) => next()
    for (const r of [loyaltyRouter, priceListRouter, inventoryRouter, transactionRouter, ebankingRouter, bankAccountRouter] as any[])
        for (const l of r.stack) for (const s of l.route?.stack || []) if (s.handle === authMiddleware) s.handle = choQua
    const app = express()
    app.use(express.json())
    app.use((req: any, res, next) => {
        const u = NGUOI.find(x => x.id === String(req.headers['x-thu-ai'] || ''))
        if (!u) return res.status(401).json({ error: 'chưa đăng nhập (bộ soát)' })
        req.user = { userId: u.id, email: `${u.id}@vi-du.test`, role: u.role, storeSchema: 'store_thu', branchSchema: 'store_thu', isMainBranch: true }
        req.storePrisma = P
        req.__viaAdminKey = true // einvoice.ts bọc authMiddleware trong einvoiceAuth: cờ này bỏ phần xác thực, vai trò vẫn là của người gọi
        next()
    })
    app.use('/api/loyalty', loyaltyRouter)
    app.use('/api/price-lists', priceListRouter)
    app.use('/api/inventory', inventoryRouter)
    app.use('/api/transactions', transactionRouter)
    app.use('/api/ebanking', ebankingRouter)
    app.use('/api/bank-accounts', bankAccountRouter)
    app.use('/api/einvoice', einvoiceRouter)
    const sv = app.listen(0, '127.0.0.1')
    await new Promise(r => sv.once('listening', r))
    const goc = `http://127.0.0.1:${(sv.address() as AddressInfo).port}/api`
    const goi = async (ai: string, method: string, duong: string, body?: any) => {
        const r = await fetch(goc + duong, { method, headers: { 'x-thu-ai': ai, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
        const chu = await r.text()
        let than: any = null
        try { than = JSON.parse(chu) } catch { /* không phải JSON */ }
        return { ma: r.status, than, chu }
    }
    /** Người trong `ds` đều nhận đúng mã `ma`. */
    const cungMa = async (ten: string, ds: string[], ma: number, method: string, duong: string, body?: any) => {
        const ra: Record<string, number> = {}
        for (const ai of ds) ra[ai] = (await goi(ai, method, duong, body)).ma
        dung(`${ten} ⇒ ${ma}: ${ds.join(', ')}`, Object.values(ra).every(x => x === ma), ra)
    }

    // ── 1. Tích điểm ──
    nhom('B1. Tích điểm')
    {
        const tv = () => B.loyaltyMember.rows.find(r => r.id === 'tv1')
        const NGOAI = ['thuNgan', 'baoHanh', 'taiXe', 'thuNganThuChi']
        await cungMa('Đọc danh sách thành viên', [...CHU_VA_QUAN_LY, 'nhanVien', 'xemDiem'], 200, 'GET', '/loyalty')
        await cungMa('Đọc danh sách (đệm 5 phút đã ấm từ lượt của chủ)', NGOAI, 403, 'GET', '/loyalty')
        await cungMa('Đọc thống kê điểm', NGOAI, 403, 'GET', '/loyalty/stats')
        await cungMa('Đọc thống kê điểm', [...CHU_VA_QUAN_LY, 'nhanVien'], 200, 'GET', '/loyalty/stats')

        const VIEC: Array<[string, string, string, any]> = [
            ['thêm thành viên', 'POST', '/loyalty', { name: 'Khách Lạ' }],
            ...(['earn', 'bonus', 'redeem', 'expire'].map(a => [`điểm: ${a}`, 'POST', '/loyalty/tv1/points', { action: a, amount: 30 }]) as Array<[string, string, string, any]>),
            ['đổi hạng', 'PUT', '/loyalty/tv1', { tier: 'diamond' }],
            ['đổi tên', 'PUT', '/loyalty/tv1', { name: 'Tên Khác' }],
            ['xoá thành viên', 'DELETE', '/loyalty/tv1', undefined],
        ]
        const anh = () => JSON.stringify([B.loyaltyMember.rows, B.loyaltyTransaction.rows])
        const truoc = anh()
        for (const [ten, m, d, b] of VIEC) await cungMa(`Ghi — ${ten}`, [...NGOAI, 'xemDiem'], 403, m, d, b)
        dung('… và không dòng nào bị ghi: thành viên, điểm, lịch sử điểm giữ nguyên', anh() === truoc, B.loyaltyMember.rows)

        // Nhân viên bán hàng: vai trò có sẵn Xem + Cộng điểm + Đổi thưởng
        dung('Nhân viên thêm thành viên ⇒ 201', (await goi('nhanVien', 'POST', '/loyalty', { name: 'Khách Mới' })).ma === 201 && B.loyaltyMember.rows.length === 2)
        await goi('nhanVien', 'POST', '/loyalty/tv1/points', { action: 'earn', amount: 30 })
        await goi('nhanVien', 'POST', '/loyalty/tv1/points', { action: 'bonus', amount: 20 })
        const doi = await goi('nhanVien', 'POST', '/loyalty/tv1/points', { action: 'redeem', amount: 10 })
        dung('Nhân viên cộng 30, thưởng 20, đổi thưởng 10 ⇒ 100 thành 140', doi.ma === 200 && tv()?.totalPoints === 140, tv())
        await cungMa('Nhân viên trừ điểm hết hạn', ['nhanVien'], 403, 'POST', '/loyalty/tv1/points', { action: 'expire', amount: 5 })
        await cungMa('Nhân viên đổi hạng', ['nhanVien'], 403, 'PUT', '/loyalty/tv1', { tier: 'gold' })
        await cungMa('Nhân viên xoá thành viên', ['nhanVien'], 403, 'DELETE', '/loyalty/tv1')
        const kc = await goi('nhanVien', 'POST', '/loyalty', { name: 'Khách Kim Cương', tier: 'diamond' })
        dung('Nhân viên thêm thành viên ở hạng Kim cương ⇒ 403 (không vòng qua ô «Đổi hạng»)', kc.ma === 403 && B.loyaltyMember.rows.length === 2, kc)
        dung('… điểm và hạng giữ nguyên sau ba lần bị chặn', tv()?.totalPoints === 140 && tv()?.tier === 'bronze', tv())
        dung('Câu 403 nói rõ thiếu ô nào', kc.than?.code === 'THIEU_QUYEN' && kc.than?.canQuyen?.includes('loyalty.adjust_tier'), kc.than)
        dung('Việc lạ ⇒ 400, không ghi', (await goi('nhanVien', 'POST', '/loyalty/tv1/points', { action: 'xoa-sach', amount: 5 })).ma === 400 && tv()?.totalPoints === 140)

        for (const ai of CHU_VA_QUAN_LY) {
            lamMoi()
            const ma: number[] = []
            for (const [, m, d, b] of VIEC) ma.push((await goi(ai, m, d, b)).ma)
            dung(`${ai} làm được cả ${VIEC.length} việc ghi`, ma.every(x => x === 200 || x === 201), ma)
        }
    }

    // ── 2. Giá vốn ──
    nhom('B2. Giá vốn trong bảng giá và thẻ kho')
    lamMoi()
    {
        const KHONG_XEM_VON = ['thuNgan', 'nhanVien', 'baoHanh', 'taiXe', 'thuNganThuChi']
        const loVon = (chu: string) => [VON, GIA_NHAP, VON * 10, GIA_NHAP * 10].filter(n => chu.includes(String(n)))

        for (const ai of [...KHONG_XEM_VON, 'nhapHang']) {
            const r = await goi(ai, 'GET', '/price-lists/bg1/items')
            const d = r.than?.data?.[0]
            dung(`Bảng giá, ${ai}: 200, đủ mã + giá bán, KHÔNG có giá vốn`, r.ma === 200 && d?.productId === 'sp1' && d.price === GIA_SI && d.sellingPrice === GIA_BAN
                && d.sku === 'QT-1' && !('costPrice' in d) && loVon(r.chu).length === 0, { ma: r.ma, d })
        }
        for (const ai of [...CHU_VA_QUAN_LY, 'coGiaVon']) {
            const r = await goi(ai, 'GET', '/price-lists/bg1/items')
            dung(`Bảng giá, ${ai}: vẫn thấy giá vốn`, r.ma === 200 && r.than?.data?.[0]?.costPrice === VON, r.than)
        }
        await cungMa('Danh sách bảng giá cho quầy', ['thuNgan', 'nhanVien'], 200, 'GET', '/price-lists')

        const DUONG: Array<[string, string, (t: any) => any[], number]> = [
            ['stock-card', '/inventory/stock-card/sp1', t => t?.data?.entries, 1],
            ['inventory/transactions', '/inventory/transactions?productId=sp1&pageSize=100', t => t?.data, 1],
            ['inventory/transactions của mã đã gộp (×10)', '/inventory/transactions?productId=spGop&pageSize=100', t => t?.data, 10],
        ]
        for (const [ten, duong, layDong, heSo] of DUONG) {
            const chuan = layDong((await goi('chu', 'GET', duong)).than) || []
            const theoId = (ds: any[]) => new Map(ds.map(e => [e.id, e]))
            const mc = theoId(chuan)
            dung(`${ten}, chủ: đủ ${THE_KHO.length} dòng, dòng nào cũng có đơn giá`, chuan.length === THE_KHO.length
                && THE_KHO.every(([, , , gia], i) => mc.get(`k${i}`)?.unitPrice === gia * heSo), chuan)
            for (const ai of [...CHU_VA_QUAN_LY.slice(1), 'coGiaVon', 'nhapHang']) {
                const r = await goi(ai, 'GET', duong)
                dung(`${ten}, ${ai}: thấy đúng như chủ`, r.ma === 200 && JSON.stringify(layDong(r.than)) === JSON.stringify(chuan), r.chu.slice(0, 300))
            }
            for (const ai of KHONG_XEM_VON) {
                const r = await goi(ai, 'GET', duong)
                const ds = layDong(r.than) || [], m = theoId(ds)
                const sai = THE_KHO.map(([loai, , , gia, nghia], i) => {
                    const e = m.get(`k${i}`)
                    if (!e) return `${loai}: mất dòng`
                    if ('costPriceAfter' in e) return `${loai}: còn costPriceAfter`
                    if (nghia === 'von' ? 'unitPrice' in e : e.unitPrice !== gia * heSo) return `${loai}: unitPrice = ${e.unitPrice}`
                    // ngoài giá, dòng phải y hệt bản của chủ (số lượng, số dư, chứng từ, người làm)
                    const boGia = (x: any) => { const { unitPrice: _u, costPriceAfter: _c, ...con } = x; return JSON.stringify(con) }
                    return boGia(e) === boGia(mc.get(`k${i}`)) ? null : `${loai}: trường khác bị đổi`
                }).filter(Boolean)
                dung(`${ten}, ${ai}: 200, đủ dòng, giá bán còn, giá vốn / giá nhập KHÔNG có ở đâu trong câu trả lời`,
                    r.ma === 200 && ds.length === THE_KHO.length && sai.length === 0 && loVon(r.chu).length === 0, { ma: r.ma, sai, lo: loVon(r.chu) })
            }
        }
        const theChu = (await goi('chu', 'GET', '/inventory/stock-card/sp1')).than?.data
        const theTn = (await goi('thuNgan', 'GET', '/inventory/stock-card/sp1')).than?.data
        dung('Thẻ kho: ô sản phẩm bỏ costPrice với thu ngân, chủ còn; tồn và tổng nhập / xuất không đổi',
            theChu?.product?.costPrice === VON && !!theTn && !('costPrice' in theTn.product) && theTn.product.currentStock === theChu.product.currentStock
            && theTn.totalIn === theChu.totalIn && theTn.totalOut === theChu.totalOut && theTn.closingBalance === theChu.closingBalance, theTn?.product)
        // Form trả hàng nhà cung cấp (web TraHangTuDo) điền sẵn giá nhập gần nhất từ đúng lệnh gọi này
        const gn = await goi('nhapHang', 'GET', '/inventory/transactions?productId=sp1&type=import&pageSize=1')
        dung('Người làm nhập hàng vẫn lấy được giá nhập gần nhất cho phiếu trả NCC', gn.than?.data?.[0]?.unitPrice === GIA_NHAP, gn.than)
    }

    // ── 3. Số hoá đơn của phiếu bán ──
    nhom('B3. Số hoá đơn + trạng thái hoá đơn của phiếu bán')
    lamMoi()
    {
        const hd = () => B.transaction.rows[0]
        const than = { vatStatus: 'issued', vatInvoiceNumber: '00001234' }
        await cungMa('Ghi số hoá đơn', ['thuNgan', 'nhanVien', 'baoHanh', 'taiXe', 'thuNganThuChi', 'xemThue'], 403, 'PUT', '/transactions/hd1/vat', than)
        await cungMa('Gỡ trạng thái hoá đơn', ['thuNgan', 'nhanVien'], 403, 'PUT', '/transactions/hd1/vat', { vatStatus: 'none' })
        dung('… phiếu giữ nguyên trạng thái và số hoá đơn', hd().vatStatus === 'none' && hd().vatInvoiceNumber === null, hd())
        for (const ai of [...CHU_VA_QUAN_LY, 'suaThue', 'phatHanh']) {
            lamMoi()
            const r = await goi(ai, 'PUT', '/transactions/hd1/vat', than)
            dung(`${ai} ghi được số hoá đơn`, r.ma === 200 && hd().vatStatus === 'issued' && hd().vatInvoiceNumber === '00001234', r)
        }
        const lay = await goi('thuNgan', 'PUT', '/transactions/hd1/lay-hoa-don', { layHoaDon: true })
        dung('Thu ngân vẫn đánh dấu được «Lấy HĐ» trên phiếu', lay.ma === 200 && hd().layHoaDon === true, lay)
    }

    // ── 4. Ngân hàng ──
    nhom('B4. Số dư + sao kê ngân hàng')
    lamMoi()
    {
        const DOC = ['/accounts', '/accounts/tk1', '/accounts/tk1/balance', '/accounts/tk1/transactions', '/transactions', '/overview', '/dashboard', '/connections']
        const loTien = (chu: string) => chu.includes(String(SO_DU)) || chu.includes(String(TIEN_SAO_KE))
        for (const d of DOC) {
            await cungMa(`GET /ebanking${d}`, ['thuNgan', 'nhanVien', 'baoHanh', 'taiXe', 'thuNganThuChi'], 403, 'GET', `/ebanking${d}`)
            await cungMa(`GET /ebanking${d}`, [...CHU_VA_QUAN_LY, 'xemThue'], 200, 'GET', `/ebanking${d}`)
        }
        const sk = await goi('quanLy', 'GET', '/ebanking/accounts/tk1/transactions')
        const sd = await goi('quanLy', 'GET', '/ebanking/accounts')
        dung('Quản lý vẫn thấy số dư và từng dòng sao kê', sk.than?.data?.[0]?.amount === TIEN_SAO_KE && sd.than?.data?.[0]?.balance === SO_DU, { sk: sk.than, sd: sd.than })

        // Hộp thư: hộp thoại «Trích xuất» đọc /ebanking/accounts để chọn tài khoản ghi vào
        const ht = await goi('hopThu', 'GET', '/ebanking/accounts')
        const t0 = ht.than?.data?.[0]
        dung('Người quản hộp thư chọn được tài khoản, KHÔNG thấy số dư', ht.ma === 200 && t0?.id === 'tk1' && t0.bankName === 'NH THỬ' && t0.accountNumber === '000111222'
            && !('balance' in t0) && !loTien(ht.chu), ht)
        for (const d of DOC.slice(1)) await cungMa(`Người quản hộp thư, GET /ebanking${d}`, ['hopThu'], 403, 'GET', `/ebanking${d}`)
        await cungMa('Người chỉ đọc thư (không có nút Trích xuất), GET /ebanking/accounts', ['xemThu'], 403, 'GET', '/ebanking/accounts')

        for (const ai of ['thuNgan', 'nhanVien', 'taiXe', 'thuNganThuChi']) {
            const r = await goi(ai, 'GET', '/bank-accounts')
            const t = r.than?.data?.[0]
            dung(`/bank-accounts, ${ai}: đủ thông tin để nhận chuyển khoản, KHÔNG có số dư`, r.ma === 200 && t?.id === 'tk1' && t.bankName === 'NH THỬ' && t.accountNumber === '000111222'
                && t.accountName === 'CUA HANG THU' && t.isDefault === true && t.status === 'active' && !('balance' in t) && !loTien(r.chu), r)
        }
        for (const ai of [...CHU_VA_QUAN_LY, 'xemThue']) {
            const r = await goi(ai, 'GET', '/bank-accounts')
            dung(`/bank-accounts, ${ai}: vẫn có số dư`, r.ma === 200 && r.than?.data?.[0]?.balance === SO_DU, r)
        }
    }

    // ── 5. Phát hành hoá đơn điện tử ──
    nhom('B5. Phát hành hoá đơn điện tử')
    lamMoi()
    {
        for (const ai of CHU_VA_QUAN_LY) {
            const r = await goi(ai, 'POST', '/einvoice/issue/hd1', {})
            // Cửa hàng thử chưa khai nhà cung cấp: qua được lớp vai trò thì handler trả đúng câu này, không gọi ra ngoài
            dung(`${ai} qua được lớp vai trò, tới bước đọc cấu hình`, r.ma === 400 && /Chưa cấu hình NCC/.test(String(r.than?.error)), r)
        }
        await cungMa('Phát hành hoá đơn', ['thuNgan', 'nhanVien', 'baoHanh', 'taiXe'], 403, 'POST', '/einvoice/issue/hd1', {})
    }

    sv.close()
    console.log(`\n${soHong ? '✗' : '✓'} check:quyen-thu-ngan — ${soDat}/${soDat + soHong} ca đạt`)
    process.exit(soHong ? 1 : 0)
}

main().catch(e => { console.error('[check:quyen-thu-ngan] vỡ:', e); process.exit(2) })
