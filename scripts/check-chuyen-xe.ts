/**
 * Bộ soát CHUYẾN XE (bán hàng lưu động) — src/routes/salesTrips.ts làm lại 02/12/2026.
 *   npx tsx scripts/check-chuyen-xe.ts
 *
 * Bản trước:
 *  - đóng chuyến dồn TỒN HỆ THỐNG của kho xe về kho chính, bỏ qua số tài xế đếm ⇒ hàng mất biến khỏi sổ không ai biết, hàng
 *    hư thành hàng bán được;
 *  - tiền thực nộp ghép chữ vào ghi chú và đọc dòng ĐẦU (đếm lại không đổi được số); tiền phải nộp tính lại mỗi lần xem (khách
 *    trả nợ ở quầy tuần sau làm chuyến cũ «thiếu» thêm); máy chủ không trả tiền dự kiến ⇒ giao diện luôn 0đ;
 *  - chất / dỡ / đóng / huỷ soát trạng thái NGOÀI giao dịch ⇒ bấm hai lần trừ kho hai lần, chuyến vừa đóng vẫn nhận hàng;
 *  - tài xế không thấy chuyến quản lý tạo cho mình; xoá được chuyến đã đóng (mất mối nối đơn ↔ chuyến);
 *  - «ghi nhanh số bán» trừ kho xe không chứng từ.
 *
 * Không DB: chạy validate + requireRole + handler THẬT của router với storePrisma giả CÓ TRẠNG THÁI — bộ lọc `where` tính
 * bằng logic BA GIÁ TRỊ như SQL (kèm lọc qua quan hệ `vehicle`), `$transaction` chụp / hoàn trạng thái như Postgres. `chen` =
 * thao tác của máy khác chen vào ngay TRƯỚC giao dịch (sau ô soát đọc trước) — đúng khe hở bấm đúp / hai máy.
 * Dữ liệu mẫu là giả, không phải số của cửa hàng nào.
 */
import salesTripsRouter from '../src/routes/salesTrips'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}

// ─── Bộ lọc Prisma, logic ba giá trị ─────────────────────────────────────────
type B3 = boolean | null
type Hang = Record<string, any>
const va = (ds: B3[]): B3 => ds.includes(false) ? false : ds.includes(null) ? null : true
const hoac = (ds: B3[]): B3 => ds.includes(true) ? true : ds.includes(null) ? null : false
const phu = (x: B3): B3 => x === null ? null : !x
const moc = (x: any) => +new Date(x)
const laPhep = (v: any) => v !== null && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)

function soTruong(gt: any, v: any): B3 {
    if (v === null) return gt == null
    if (!laPhep(v)) return gt == null ? null : (v instanceof Date ? moc(gt) === +v : gt === v)
    const thuong = (s: any) => v.mode === 'insensitive' ? String(s).toLowerCase() : String(s)
    const kq: B3[] = []
    for (const [op, x] of Object.entries(v)) {
        if (op === 'mode' || x === undefined) continue
        if (op === 'not') { kq.push(x === null ? gt != null : (gt == null ? null : (laPhep(x) ? phu(soTruong(gt, x)) : gt !== x))); continue }
        if (op === 'equals') { kq.push(soTruong(gt, x)); continue }
        if (gt == null) { kq.push(null); continue }
        switch (op) {
            case 'in': kq.push((x as any[]).includes(gt)); break
            case 'notIn': kq.push(!(x as any[]).includes(gt)); break
            case 'startsWith': kq.push(thuong(gt).startsWith(thuong(x))); break
            case 'contains': kq.push(thuong(gt).includes(thuong(x))); break
            case 'gte': kq.push(moc(gt) >= moc(x)); break
            case 'gt': kq.push(moc(gt) > moc(x)); break
            case 'lte': kq.push(moc(gt) <= moc(x)); break
            case 'lt': kq.push(moc(gt) < moc(x)); break
            default: throw new Error(`bộ lọc giả chưa hiểu toán tử ${op}`)
        }
    }
    return va(kq)
}

// ─── CSDL giả có trạng thái ──────────────────────────────────────────────────
interface CoSo {
    bang: Record<string, Hang[]>
    soId: number
    /** Dãy số mã (nextval) — KHÔNG hoàn khi giao dịch huỷ, như Postgres */
    soMa: number
    goi: string[]
    /** Thao tác của máy khác, chạy ngay trước lần gọi đầu tiên của `truoc` ('$transaction') */
    chen?: { truoc: string; lam: (db: CoSo) => void; daChay?: boolean }
}

/** Quan hệ dùng trong where / include / select: model → tên quan hệ → [model con, giá trị] */
const QUAN_HE: Record<string, Record<string, (db: CoSo, r: Hang) => [string, Hang | Hang[] | null]>> = {
    salesTrip: {
        vehicle: (db, r) => ['vehicle', db.bang.vehicle.find(v => v.id === r.vehicleId) ?? null],
        warehouse: (db, r) => ['warehouse', db.bang.warehouse.find(w => w.id === r.warehouseId) ?? null],
        items: (db, r) => ['salesTripItem', db.bang.salesTripItem.filter(i => i.tripId === r.id)],
    },
    stockTransfer: { items: (_db, r) => ['stockTransferItem', r.items || []] },
    transaction: { payments: (_db, r) => ['payment', r.payments || []] },
}

function khop(db: CoSo, ten: string, row: Hang, w: any): B3 {
    if (!w) return true
    const kq: B3[] = []
    for (const [k, v] of Object.entries(w)) {
        if (v === undefined) continue // Prisma bỏ qua khoá undefined
        if (k === 'AND') kq.push(va((Array.isArray(v) ? v : [v]).map(x => khop(db, ten, row, x))))
        else if (k === 'OR') kq.push(hoac((v as any[]).map(x => khop(db, ten, row, x))))
        else if (k === 'NOT') kq.push(va((Array.isArray(v) ? v : [v]).map(x => phu(khop(db, ten, row, x)))))
        else if (QUAN_HE[ten]?.[k]) {
            const [con, gt] = QUAN_HE[ten][k](db, row)
            if (Array.isArray(gt)) throw new Error(`bộ lọc giả chưa hiểu lọc quan hệ nhiều ${ten}.${k}`)
            kq.push(gt ? khop(db, con, gt, v) : false) // quan hệ một: không có bản ghi ⇒ không khớp
        } else kq.push(soTruong(row[k], v))
    }
    return va(kq)
}
const qua = (db: CoSo, ten: string, row: Hang, w: any) => khop(db, ten, row, w) === true

/** where có khoá ghép (warehouseId_productId…) ⇒ trải ra */
function trai(w: any): any {
    const ra: Hang = {}
    for (const [k, v] of Object.entries(w || {})) {
        if (k.includes('_') && laPhep(v) && !('in' in (v as any))) Object.assign(ra, v)
        else ra[k] = v
    }
    return ra
}

function apDuLieu(dich: Hang, data: Hang) {
    for (const [k, v] of Object.entries(data || {})) {
        if (v === undefined) continue
        if (laPhep(v)) {
            if ('increment' in (v as any)) dich[k] = (Number(dich[k]) || 0) + Number((v as any).increment)
            else if ('decrement' in (v as any)) dich[k] = (Number(dich[k]) || 0) - Number((v as any).decrement)
            else if ('set' in (v as any)) dich[k] = (v as any).set
            else throw new Error(`CSDL giả chưa hiểu phép ghi ${k}=${JSON.stringify(v)}`)
        } else dich[k] = v
    }
}

function sapXep(ds: Hang[], orderBy: any): Hang[] {
    if (!orderBy) return ds
    const cac = Array.isArray(orderBy) ? orderBy : [orderBy]
    return [...ds].sort((a, b) => {
        for (const o of cac) for (const [k, huong] of Object.entries(o)) {
            const x = a[k], y = b[k]
            const c = x instanceof Date || y instanceof Date ? moc(x) - moc(y) : (x < y ? -1 : x > y ? 1 : 0)
            if (c !== 0) return huong === 'desc' ? -c : c
        }
        return 0
    })
}

function chon(db: CoSo, ten: string, r: Hang, sel: Hang): Hang {
    const ra: Hang = {}
    for (const [k, v] of Object.entries(sel)) {
        if (!v) continue
        const qh = QUAN_HE[ten]?.[k]
        ra[k] = qh ? hinhCon(db, qh(db, r), v) : r[k]
    }
    return ra
}
function hinhCon(db: CoSo, [con, gt]: [string, Hang | Hang[] | null], v: any): any {
    if (gt == null) return null
    const f = (x: Hang) => v === true ? { ...x } : v.select ? chon(db, con, x, v.select) : hinh(db, con, x, v)
    return Array.isArray(gt) ? gt.map(f) : f(gt)
}
function hinh(db: CoSo, ten: string, r: Hang, a?: any): Hang {
    if (a?.select) return structuredClone(chon(db, ten, r, a.select))
    const ra: Hang = { ...r }
    if (a?.include) for (const [k, v] of Object.entries(a.include)) {
        const qh = QUAN_HE[ten]?.[k]
        if (v && qh) ra[k] = hinhCon(db, qh(db, r), v)
    }
    return structuredClone(ra)
}

const MAC_DINH: Record<string, () => Hang> = {
    salesTrip: () => ({
        totalLoaded: 0, totalSold: 0, totalReturned: 0, totalRevenue: 0, notes: null, plannedDate: null, startedAt: null,
        pausedAt: null, closedAt: null, expectedCash: null, actualCash: null, cashCountedAt: null, cashCountedBy: null,
        driverId: null, driverName: null, branchId: null,
    }),
    salesTripItem: () => ({ soldQty: 0, returnedQty: 0, damagedQty: 0, actualQty: 0, unitPrice: 0, notes: null }),
    salesTripLog: () => ({ userName: null, notes: null, metadata: null }),
    warehouseStock: () => ({ quantity: 0, productName: '', productSku: null }),
    warehouse: () => ({ isActive: true, isDefault: false, branchId: null, vehicleId: null }),
}
const DUY_NHAT: Record<string, string> = { salesTrip: 'code', stockTransfer: 'code', journalEntry: 'reference' }

function taoDong(db: CoSo, ten: string, data: Hang): Hang {
    const { items, ...con } = data
    const id = con.id || `${ten}-${String(++db.soId).padStart(5, '0')}`
    const truong = DUY_NHAT[ten]
    if (truong && con[truong] != null && (db.bang[ten] ||= []).some(r => r[truong] === con[truong])) {
        throw Object.assign(new Error(`Unique constraint failed on the fields: (\`${truong}\`)`), { code: 'P2002', meta: { target: [truong] } })
    }
    const r: Hang = { ...(MAC_DINH[ten]?.() || {}), createdAt: new Date(), updatedAt: new Date(), ...con, id }
    if (items?.create) {
        if (ten === 'salesTrip') for (const it of items.create) taoDong(db, 'salesTripItem', { ...it, tripId: id })
        else r.items = items.create.map((it: Hang, j: number) => ({ id: `${id}-d${j + 1}`, ...it }))
    }
    (db.bang[ten] ||= []).push(r)
    return r
}

function phuongThuc(db: CoSo, ten: string): Record<string, (a?: any) => any> {
    const ds = () => (db.bang[ten] ||= [])
    const loc = (w: any) => ds().filter(x => qua(db, ten, x, w))
    const khongThay = () => Object.assign(new Error('Record to update not found.'), { code: 'P2025' })
    return {
        findUnique: (a) => { const r = ds().find(x => qua(db, ten, x, trai(a.where))); return r ? hinh(db, ten, r, a) : null },
        findFirst: (a) => { const r = sapXep(loc(a?.where), a?.orderBy)[0]; return r ? hinh(db, ten, r, a) : null },
        findMany: (a) => {
            let r = sapXep(loc(a?.where), a?.orderBy)
            if (a?.skip) r = r.slice(a.skip)
            if (a?.take) r = r.slice(0, a.take)
            return r.map(x => hinh(db, ten, x, a))
        },
        count: (a) => loc(a?.where).length,
        groupBy: (a) => {
            const nhom = new Map<string, Hang>()
            for (const r of loc(a.where)) {
                const khoa = JSON.stringify(a.by.map((k: string) => r[k]))
                if (!nhom.has(khoa)) nhom.set(khoa, { ...Object.fromEntries(a.by.map((k: string) => [k, r[k]])), _count: { _all: 0 } })
                nhom.get(khoa)!._count._all++
            }
            return [...nhom.values()]
        },
        create: (a) => hinh(db, ten, taoDong(db, ten, a.data), a),
        update: (a) => {
            const r = ds().find(x => qua(db, ten, x, trai(a.where)))
            if (!r) throw khongThay()
            apDuLieu(r, a.data)
            return hinh(db, ten, r, a)
        },
        updateMany: (a) => { const r = loc(a.where); r.forEach(x => apDuLieu(x, a.data)); return { count: r.length } },
        deleteMany: (a) => { const truoc = ds().length; db.bang[ten] = ds().filter(x => !qua(db, ten, x, a.where)); return { count: truoc - db.bang[ten].length } },
        upsert: (a) => {
            const w = trai(a.where)
            const r = ds().find(x => qua(db, ten, x, w))
            if (r) { apDuLieu(r, a.update); return hinh(db, ten, r, a) }
            return hinh(db, ten, taoDong(db, ten, { ...a.create }), a)
        },
    }
}

function taoPrisma(db: CoSo): any {
    const prisma: any = new Proxy({}, {
        get: (_m, ten: string) => {
            if (ten === 'then') return undefined
            if (ten === '$executeRawUnsafe' || ten === '$executeRaw') return async () => 0
            if (ten === '$queryRawUnsafe' || ten === '$queryRaw') {
                return async (sql: any) => /nextval/.test(String(sql)) ? [{ n: ++db.soMa }] : /is_called/.test(String(sql)) ? [{ is_called: true }] : []
            }
            if (ten === '$transaction') return async (fn: any) => {
                db.goi.push('$transaction')
                if (db.chen && !db.chen.daChay && db.chen.truoc === '$transaction') { db.chen.daChay = true; db.chen.lam(db) }
                const anh = structuredClone(db.bang)
                try {
                    return typeof fn === 'function' ? await fn(prisma) : await Promise.all(fn)
                } catch (e) {
                    db.bang = anh // ROLLBACK như Postgres (dãy số mã thì không lùi)
                    throw e
                }
            }
            const pt = phuongThuc(db, ten)
            return new Proxy({}, {
                get: (_f, fn: string) => {
                    if (fn === 'then') return undefined
                    return async (a?: any) => {
                        db.goi.push(`${ten}.${fn}`)
                        const f = pt[fn]
                        if (!f) throw new Error(`CSDL giả chưa có ${ten}.${fn}`)
                        return f(a)
                    }
                },
            })
        },
    })
    return prisma
}

// ─── Gọi tuyến thật ──────────────────────────────────────────────────────────
const QUAN_LY = { userId: 'u-ql', email: 'ql@thu.test', role: 'admin', storeSchema: 'store_thu' }
const TAI_XE = { userId: 'u-tx', email: 'txa@thu.test', role: 'driver', branchId: 'cn1', isMainBranch: true, storeSchema: 'store_thu' }
const THU_NGAN_CN2 = { userId: 'u-tn', email: 'tn@thu.test', role: 'cashier', branchId: 'cn2', isMainBranch: false, storeSchema: 'store_thu' }

const cacBuoc = (method: string, duong: string): Function[] =>
    (salesTripsRouter as any).stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []

async function goi(db: CoSo, method: string, duong: string, o: { id?: string; body?: any; query?: any; user?: any } = {}) {
    const buoc = cacBuoc(method, duong)
    if (!buoc.length) throw new Error(`không thấy tuyến ${method.toUpperCase()} ${duong}`)
    db.goi = []
    const req: any = {
        params: { id: o.id }, body: o.body ?? {}, query: o.query ?? {}, headers: {}, method: method.toUpperCase(),
        originalUrl: `/api/sales-trips${duong.replace(':id', String(o.id))}`, storePrisma: taoPrisma(db), user: o.user || QUAN_LY,
    }
    const res: any = { ma: 200, than: null as any, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    const [log, warn, err] = [console.log, console.warn, console.error]
    const loiRoute: unknown[][] = []
    console.log = () => { }
    console.warn = () => { }
    console.error = (...a: unknown[]) => { loiRoute.push(a) }
    try {
        // bỏ authMiddleware (req.user gắn sẵn); requireRole + validate + handler chạy THẬT
        for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }
    } finally {
        console.log = log
        console.warn = warn
        console.error = err
    }
    if (res.ma >= 500) for (const a of loiRoute) console.error(...a)
    return { ma: res.ma as number, than: res.than as any, loiCua: String(res.than?.error || ''), goi: [...db.goi] }
}

// ─── Dữ liệu mẫu (giả) ───────────────────────────────────────────────────────
const truoc = (gio: number) => new Date(Date.now() - gio * 3600_000)

function taoCoSo(): CoSo {
    const db: CoSo = { bang: {}, soId: 0, soMa: 100, goi: [] }
    const b = db.bang
    b.branch = [{ id: 'cn1', name: 'Chi nhánh chính', isMainBranch: true }, { id: 'cn2', name: 'Chi nhánh 2', isMainBranch: false }]
    b.user = [
        { id: 'u-ql', name: 'Quản Lý', email: 'ql@thu.test' },
        { id: 'u-tx', name: 'Tài Xế A', email: 'txa@thu.test' },
        { id: 'u-tx2', name: 'Tài Xế B', email: 'txb@thu.test' },
        { id: 'u-tn', name: '', email: 'tn@thu.test' },
    ]
    b.product = [
        { id: 'p1', name: 'Nước suối', sku: 'NS-01', stock: 100, sellingPrice: 6000, costPrice: 4000, productType: 'product' },
        { id: 'p2', name: 'Bánh quy', sku: 'BQ-01', stock: 50, sellingPrice: 20000, costPrice: 12000, productType: 'product' },
        { id: 'p3', name: 'Mì gói', sku: 'MG-01', stock: 20, sellingPrice: 5000, costPrice: 3000, productType: 'product' },
        { id: 's1', name: 'Phí giao hàng', sku: 'DV-01', stock: 0, sellingPrice: 15000, costPrice: 0, productType: 'service' },
    ]
    const kho = (id: string, o: Hang) => ({ id, code: id.toUpperCase(), isDefault: false, isActive: true, branchId: 'cn1', vehicleId: null, createdAt: truoc(9000), ...o })
    b.warehouse = [
        kho('kho-chinh', { name: 'Kho chính', type: 'main', isDefault: true }),
        kho('kho-hu', { name: 'Kho hư hỏng', type: 'damaged' }),
        kho('kho-xe1', { name: 'Kho xe - Xe tải nhỏ', type: 'mobile', vehicleId: 'xe1' }),
        kho('kho-xe2', { name: 'Kho xe - Xe ba gác', type: 'mobile', vehicleId: 'xe2' }),
        kho('kho-xe4', { name: 'Kho xe - Xe chi nhánh 2', type: 'mobile', vehicleId: 'xe4', branchId: 'cn2' }),
    ]
    b.vehicle = [
        { id: 'xe1', code: 'XE01', name: 'Xe tải nhỏ', licensePlate: '51C-000.01', status: 'in_use', assignedDriverId: 'u-tx', assignedDriverName: 'Tài Xế A', branchId: 'cn1' },
        { id: 'xe2', code: 'XE02', name: 'Xe ba gác', licensePlate: '51C-000.02', status: 'in_use', assignedDriverId: null, assignedDriverName: null, branchId: 'cn1' },
        { id: 'xe3', code: 'XE03', name: 'Xe máy giao hàng', licensePlate: '59X-000.03', status: 'available', assignedDriverId: 'u-tx', assignedDriverName: 'Tài Xế A', branchId: 'cn1' },
        { id: 'xe4', code: 'XE04', name: 'Xe chi nhánh 2', licensePlate: '60A-000.04', status: 'in_use', assignedDriverId: null, assignedDriverName: null, branchId: 'cn2' },
    ]
    // Kho chính = Product.stock (bất biến)
    b.warehouseStock = b.product.filter(p => p.productType !== 'service')
        .map(p => ({ id: `ws-chinh-${p.id}`, warehouseId: 'kho-chinh', productId: p.id, productName: p.name, productSku: p.sku, quantity: p.stock }))
    for (const k of ['salesTrip', 'salesTripItem', 'salesTripLog', 'stockTransfer', 'inventoryTransaction', 'journalEntry', 'transaction', 'periodLock', 'webhookEndpoint']) b[k] = []
    return db
}

const ch = (db: CoSo, id: string) => db.bang.salesTrip.find(t => t.id === id)
const xe = (db: CoSo, id: string) => db.bang.vehicle.find(v => v.id === id)!
const sp = (db: CoSo, id: string) => db.bang.product.find(p => p.id === id)!
const dongCh = (db: CoSo, trip: string, p: string) => db.bang.salesTripItem.find(i => i.tripId === trip && i.productId === p)
const tonKho = (db: CoSo, kho: string, p: string) => Number(db.bang.warehouseStock.find(r => r.warehouseId === kho && r.productId === p)?.quantity ?? 0)
const tonSp = (db: CoSo, p: string) => Number(sp(db, p).stock)
const batBien = (db: CoSo) => db.bang.product.filter(p => p.productType !== 'service').every(p => tonKho(db, 'kho-chinh', p.id) === Number(p.stock))
const phieu = (db: CoSo, lyDo: string) => db.bang.stockTransfer.filter(t => t.reason === lyDo)
const slPhieu = (t: Hang | undefined, p: string) => (t?.items || []).filter((i: Hang) => i.productId === p).reduce((s: number, i: Hang) => s + Number(i.quantity), 0)
const nhatKy = (db: CoSo, trip: string, action: string) => sapXep(db.bang.salesTripLog.filter(l => l.tripId === trip && l.action === action), [{ createdAt: 'asc' }, { id: 'asc' }])
const soCai = (db: CoSo, ref: string) => db.bang.journalEntry.find(j => j.reference === ref)
/** Ảnh mọi thứ một lệnh hỏng KHÔNG được đụng: tồn từng kho, Product.stock, phiếu, thẻ kho, sổ, dòng chuyến */
const anhKho = (db: CoSo) => JSON.stringify({
    sp: db.bang.product.map(p => [p.id, p.stock]),
    ton: db.bang.warehouseStock.map(r => `${r.warehouseId}|${r.productId}|${r.quantity}`).sort(),
    phieu: db.bang.stockTransfer.length, theKho: db.bang.inventoryTransaction.length, so: db.bang.journalEntry.length,
    dong: db.bang.salesTripItem.map(i => [i.tripId, i.productId, i.loadedQty, i.soldQty, i.returnedQty, i.actualQty, i.damagedQty]),
})

function datTon(db: CoSo, kho: string, p: string, sl: number) {
    const r = db.bang.warehouseStock.find(x => x.warehouseId === kho && x.productId === p)
    if (r) { r.quantity = sl; return }
    const s = db.bang.product.find(x => x.id === p)
    db.bang.warehouseStock.push({ id: `ws-${kho}-${p}`, warehouseId: kho, productId: p, productName: s?.name ?? '', productSku: s?.sku ?? null, quantity: sl })
}

interface DongMau { p: string; chat: number; ban?: number; trenXe?: number }
function themChuyen(db: CoSo, o: Hang & { hang?: DongMau[] }): Hang {
    const { hang = [], ...con } = o
    const x = xe(db, con.vehicleId)
    const kho = db.bang.warehouse.find(w => w.vehicleId === x.id)!
    const t = taoDong(db, 'salesTrip', {
        warehouseId: kho.id, branchId: x.branchId, salesUserId: 'u-ql', salesUserName: 'Quản Lý',
        totalLoaded: hang.reduce((s, d) => s + d.chat, 0), totalSold: hang.reduce((s, d) => s + (d.ban || 0), 0),
        createdAt: truoc(24), ...con,
    })
    for (const d of hang) {
        const s = sp(db, d.p)
        taoDong(db, 'salesTripItem', { tripId: t.id, productId: d.p, productName: s.name, productSku: s.sku, loadedQty: d.chat, soldQty: d.ban || 0, unitPrice: s.sellingPrice })
        datTon(db, kho.id, d.p, d.trenXe ?? (d.chat - (d.ban || 0)))
    }
    return t
}
const themDon = (db: CoSo, o: Hang) => { db.bang.transaction.push({ createdAt: truoc(10), status: 'completed', amountReceived: o.total, payments: [], channel: 'van', ...o }) }
const themNhatKy = (db: CoSo, tripId: string, action: string, metadata: Hang | null, gio: number) =>
    taoDong(db, 'salesTripLog', { tripId, action, userId: 'u-tx', metadata: metadata ? JSON.stringify(metadata) : null, createdAt: truoc(gio) })

/**
 * Chuyến c1 trên xe1 (xe giao cho Tài Xế A, quản lý tạo). Trên xe theo hệ thống: p1 10, p2 5, p3 4. Đơn của chuyến:
 *   t1 300k tiền mặt — sau đó khách trả hàng trên xe, tài xế hoàn 50k TIỀN MẶT (còn 30k trừ nợ)
 *   t2 500k GHI NỢ, khách đưa trước 200k (POS web gửi { type: 'credit', amount: 200k }) — nhật ký cũ CHƯA có tienMat
 *   t3 150k tiền mặt — HUỶ NGAY TRÊN XE (tài xế không giữ tiền)
 *   t4 200k tiền mặt — huỷ Ở CỬA HÀNG (tài xế vẫn nộp, cửa hàng hoàn bằng két)
 *   t5 400k chuyển khoản — tiền không qua tay tài xế
 *   + một lượt «ghi nhanh số bán» cũ 90k (không hoá đơn) — không biết khách trả gì ⇒ không tính
 */
const PHAI_NOP = 300000 - 50000 + 200000 + 200000 // 650.000
function chuyenCoDon(db: CoSo, status = 'active'): void {
    themChuyen(db, {
        id: 'c1', code: 'TRIP-00001', vehicleId: 'xe1', status, driverName: 'Tài Xế A', startedAt: truoc(20), totalRevenue: 1640000,
        hang: [{ p: 'p1', chat: 12, ban: 2, trenXe: 10 }, { p: 'p2', chat: 6, ban: 1, trenXe: 5 }, { p: 'p3', chat: 4, trenXe: 4 }],
    })
    themNhatKy(db, 'c1', 'create', { vehicleId: 'xe1' }, 24)
    themNhatKy(db, 'c1', 'start', null, 20)
    themDon(db, { id: 't1', receiptNumber: 'HD-X1', total: 300000, payments: [{ type: 'cash', amount: 300000 }] })
    themNhatKy(db, 'c1', 'sale', { transactionId: 't1', total: 300000, tienMat: 300000 }, 19)
    themDon(db, { id: 't2', receiptNumber: 'HD-X2', total: 500000, status: 'partial', amountReceived: 200000, payments: [{ type: 'credit', amount: 200000 }] })
    themNhatKy(db, 'c1', 'sale', { transactionId: 't2', total: 500000 }, 18)
    themDon(db, { id: 't3', receiptNumber: 'HD-X3', total: 150000, status: 'voided', payments: [{ type: 'cash', amount: 150000 }] })
    themNhatKy(db, 'c1', 'sale', { transactionId: 't3', total: 150000, tienMat: 150000 }, 17)
    themNhatKy(db, 'c1', 'void', { transactionId: 't3' }, 16)
    themDon(db, { id: 't4', receiptNumber: 'HD-X4', total: 200000, status: 'voided', payments: [{ type: 'cash', amount: 200000 }] })
    themNhatKy(db, 'c1', 'sale', { transactionId: 't4', total: 200000, tienMat: 200000 }, 15)
    themDon(db, { id: 't5', receiptNumber: 'HD-X5', total: 400000, payments: [{ type: 'transfer', amount: 400000 }] })
    themNhatKy(db, 'c1', 'sale', { transactionId: 't5', total: 400000, tienMat: 0 }, 14)
    themNhatKy(db, 'c1', 'return', { transactionId: 't1', refund: 80000, cashRefund: 50000, debtReduction: 30000 }, 13)
    themNhatKy(db, 'c1', 'sale', { revenue: 90000, items: [{ productId: 'p3', qty: 0 }] }, 12)
}
const theoMa = (ds: any[] | undefined, khoa = 'productId') => Object.fromEntries((ds || []).map((x: any) => [x[khoa], x]))

async function main() {
    // ═══ A. ĐỐI SOÁT RỒI ĐÓNG CHUYẾN THEO SỐ ĐẾM ═════════════════════════════
    {
        const db = taoCoSo()
        chuyenCoDon(db, 'paused')
        const dem = await goi(db, 'put', '/:id/reconcile', {
            id: 'c1', user: TAI_XE, body: {
                items: [{ productId: 'p1', actualQuantity: 7, damagedQuantity: 2 }, { productId: 'p2', actualQuantity: 6, damagedQuantity: 0 }],
                actualCash: 600000,
            },
        })
        const t = ch(db, 'c1')!
        dung('[A1] tài xế của xe đối soát được: chuyến → đang đối soát; tiền đếm vào CỘT actualCash (+ lúc đếm, người đếm), không ghép chữ vào ghi chú',
            dem.ma === 200 && t.status === 'reconciling' && t.actualCash === 600000 && t.cashCountedAt instanceof Date && t.cashCountedBy === 'Tài Xế A'
            && !/Tiền thực nộp/.test(String(t.notes || '')), { ma: dem.ma, loi: dem.loiCua, t })
        const m = JSON.parse(nhatKy(db, 'c1', 'reconcile')[0]?.metadata || '{}')
        dung('[A2] nhật ký đối soát lưu số đếm từng mặt hàng (tốt / hư) + tiền đếm',
            JSON.stringify(m.daDem) === JSON.stringify([{ productId: 'p1', tot: 7, hu: 2 }, { productId: 'p2', tot: 6, hu: 0 }]) && m.actualCash === 600000, m)
        dung('[A3] dòng chuyến: p1 mang về 9 (tốt 7 + hư 2), p2 mang về 6',
            dongCh(db, 'c1', 'p1')?.returnedQty === 9 && dongCh(db, 'c1', 'p1')?.actualQty === 7 && dongCh(db, 'c1', 'p1')?.damagedQty === 2
            && dongCh(db, 'c1', 'p2')?.returnedQty === 6, db.bang.salesTripItem)

        const tk = await goi(db, 'get', '/:id/summary', { id: 'c1', user: TAI_XE })
        const d = tk.than?.data
        const pa = theoMa(d?.dongChuyen)
        dung('[A4] xem trước đóng chuyến = đúng việc sẽ làm: p1 trên xe 10 / tốt 7 / hư 2 / THIẾU 1; p2 trên xe 5 / tốt 6 / THỪA 1; p3 CHƯA ĐẾM ⇒ về đủ 4',
            tk.ma === 200 && pa.p1?.trenXe === 10 && pa.p1.tot === 7 && pa.p1.hu === 2 && pa.p1.thieu === 1 && pa.p1.thua === 0 && pa.p1.daDem === true
            && pa.p2?.trenXe === 5 && pa.p2.tot === 6 && pa.p2.thua === 1 && pa.p2.thieu === 0
            && pa.p3?.daDem === false && pa.p3.tot === 4 && pa.p3.thieu === 0 && pa.p3.hu === 0, d?.dongChuyen)
        const muc = theoMa(d?.items)
        dung('[A5] tổng kết: ô đếm điền sẵn số còn trên xe (onVehicle) + cờ «đã đếm» từng mặt hàng',
            muc.p1?.onVehicle === 10 && muc.p3?.onVehicle === 4 && muc.p1.daDem === true && muc.p3.daDem === false, d?.items)
        dung('[A6] tiền phải nộp 650.000 (300k − hoàn tiền mặt 50k + 200k khách đưa trước của đơn ghi nợ + 200k đơn huỷ Ở CỬA HÀNG; bỏ đơn huỷ trên xe, chuyển khoản, ghi nhanh); đếm 600.000 ⇒ thiếu 50.000',
            d?.totals?.expectedCash === PHAI_NOP && d.totals.actualCash === 600000 && d.totals.cashShortage === 50000
            && d.totals.cashCountedBy === 'Tài Xế A' && d.trip?.cashShortage === 50000 && d.trip?.expectedCash === PHAI_NOP, d?.totals)
        const don = theoMa(d?.transactions, 'id')
        dung('[A7] danh sách đơn: đủ 4 đơn (không có đơn huỷ trên xe), đơn huỷ ở cửa hàng gắn cờ, tiền mặt từng đơn đã trừ phần hoàn',
            d?.transactions?.length === 4 && !don.t3 && don.t4?.huyOCuaHang === true && don.t1?.huyOCuaHang === false
            && don.t1?.tienMat === 250000 && don.t2?.tienMat === 200000 && don.t5?.tienMat === 0, d?.transactions)
        const gc = (d?.ghiChu || []).join(' | ')
        dung('[A8] ghi chú nói rõ từng chỗ: 1 đơn huỷ trên xe, đã trừ 50.000đ hoàn, 1 đơn huỷ ở cửa hàng vẫn tính, 1 đơn tính lại theo thanh toán, 1 lượt ghi nhanh không tính',
            /1 đơn đã huỷ ngay trên xe/.test(gc) && /50\.000đ hoàn tiền mặt/.test(gc) && /1 đơn của chuyến đã huỷ ở cửa hàng/.test(gc)
            && /1 đơn bán trước khi chuyến lưu tiền mặt/.test(gc) && /1 lượt «ghi nhanh số bán»/.test(gc), d?.ghiChu)

        const r0 = await goi(db, 'put', '/:id/close', { id: 'c1', user: TAI_XE })
        dung('[A9 phải chặn] tài xế bấm Đóng chuyến ⇒ 403 (chỉ quản lý đóng), chuyến vẫn đang đối soát', r0.ma === 403 && ch(db, 'c1')!.status === 'reconciling', { ma: r0.ma })

        const dong = await goi(db, 'put', '/:id/close', { id: 'c1' })
        const t2 = ch(db, 'c1')!
        dung('[A10] quản lý đóng: chuyến «đã đóng» có giờ đóng, xe về «sẵn sàng», kho xe về 0 mọi mặt hàng',
            dong.ma === 200 && t2.status === 'closed' && t2.closedAt instanceof Date && xe(db, 'xe1').status === 'available'
            && tonKho(db, 'kho-xe1', 'p1') === 0 && tonKho(db, 'kho-xe1', 'p2') === 0 && tonKho(db, 'kho-xe1', 'p3') === 0, { ma: dong.ma, loi: dong.loiCua, t2 })
        dung('[A11] hàng TỐT về hàng bán được: p1 100→107, p2 50→56, p3 20→24 (chưa đếm ⇒ về đủ số hệ thống); kho chính = Product.stock',
            tonSp(db, 'p1') === 107 && tonSp(db, 'p2') === 56 && tonSp(db, 'p3') === 24 && batBien(db), db.bang.product)
        dung('[A12] hàng HƯ vào KHO HƯ HỎNG (p1: 2), không lẫn vào hàng bán được', tonKho(db, 'kho-hu', 'p1') === 2, db.bang.warehouseStock)
        const pTra = phieu(db, 'sales_trip_return'), pHu = phieu(db, 'sales_trip_damaged')
        dung('[A13] hai phiếu chuyển: về kho chính 17 (p1 7, p2 6, p3 4) và về kho hư hỏng 2 (p1) — hàng hư = hàng có phiếu',
            pTra.length === 1 && pTra[0].totalQuantity === 17 && pTra[0].fromWarehouseId === 'kho-xe1' && slPhieu(pTra[0], 'p1') === 7 && slPhieu(pTra[0], 'p2') === 6
            && slPhieu(pTra[0], 'p3') === 4 && pHu.length === 1 && pHu[0].toWarehouseId === 'kho-hu' && pHu[0].totalQuantity === 2 && slPhieu(pHu[0], 'p1') === 2,
            db.bang.stockTransfer)
        const tk2 = db.bang.inventoryTransaction
        const xuatHu = tk2.filter(l => l.referenceType === 'sales_trip_damaged')
        const thieu = tk2.filter(l => l.referenceType === 'sales_trip_shortage')
        const thua = tk2.filter(l => l.referenceType === 'sales_trip_surplus')
        dung('[A14] thẻ kho: xuất p1 −2 (hàng hư sang kho hư hỏng), điều chỉnh p1 −1 (thiếu), p2 +1 (thừa); p3 không có dòng',
            xuatHu.length === 1 && xuatHu[0].type === 'export' && xuatHu[0].quantity === -2 && xuatHu[0].productId === 'p1'
            && thieu.length === 1 && thieu[0].type === 'adjustment' && thieu[0].quantity === -1 && thieu[0].productId === 'p1'
            && thua.length === 1 && thua[0].type === 'adjustment' && thua[0].quantity === 1 && thua[0].productId === 'p2'
            && !tk2.some(l => l.productId === 'p3') && tk2.length === 3 && tk2.every(l => l.referenceId === 'TRIP-00001'), tk2)
        const adjThieu = soCai(db, `ADJ-${thieu[0]?.id}`), adjThua = soCai(db, `ADJ-${thua[0]?.id}`)
        dung('[A15] bút toán như kiểm kê: thiếu Nợ 1381 / Có 156 = 4.000 (giá vốn p1); thừa Nợ 156 / Có 3381 = 12.000; không bút toán nào khác',
            adjThieu?.debitAccount === '1381' && adjThieu.creditAccount === '156' && adjThieu.amount === 4000
            && adjThua?.debitAccount === '156' && adjThua.creditAccount === '3381' && adjThua.amount === 12000 && db.bang.journalEntry.length === 2,
            db.bang.journalEntry)
        const kq = dong.than?.data?.ketQuaDong
        dung('[A16] kết quả đóng trả về: về kho chính 17, kho hư 2, thiếu 1, thừa 1, 1 mặt hàng chưa đếm, không cảnh báo',
            kq?.veKhoChinh === 17 && kq.veKhoHu === 2 && kq.thieu === 1 && kq.thua === 1 && kq.chuaDem === 1 && Array.isArray(kq.canhBao) && kq.canhBao.length === 0, kq)
        const dl = dong.than?.data
        dung('[A17] CHỤP tiền phải nộp vào cột expectedCash = 650.000; totalReturned 19; phản hồi có tên xe / biển số / kho / người bán + thiếu 50.000',
            t2.expectedCash === PHAI_NOP && t2.totalReturned === 19 && dl?.expectedCash === PHAI_NOP && dl.actualCash === 600000 && dl.cashShortage === 50000
            && dl.vehicleName === 'Xe tải nhỏ' && dl.licensePlate === '51C-000.01' && dl.warehouseName === 'Kho xe - Xe tải nhỏ' && dl.salespersonName === 'Quản Lý',
            { t2, dl })
        dung('[A18] dòng chuyến chốt theo số đếm: p1 mang về 9 (tốt 7, hư 2), p2 6/6/0, p3 4/4/0',
            ['p1:9/7/2', 'p2:6/6/0', 'p3:4/4/0'].every(s => {
                const [p, so] = s.split(':'); const [r, a, h] = so.split('/').map(Number); const i = dongCh(db, 'c1', p)
                return i?.returnedQty === r && i.actualQty === a && i.damagedQty === h
            }), db.bang.salesTripItem)
        const mDong = JSON.parse(nhatKy(db, 'c1', 'close')[0]?.metadata || '{}')
        dung('[A19] nhật ký đóng ghi chi tiết từng mặt hàng + tiền phải nộp / thực nộp',
            mDong.chiTiet?.length === 3 && mDong.expectedCash === PHAI_NOP && mDong.actualCash === 600000 && mDong.thieu === 1 && mDong.thua === 1, mDong)
        const ls = await goi(db, 'get', '/:id/transfers', { id: 'c1' })
        const loai = (ls.than?.data || []).map((x: any) => x.type).sort().join(',')
        dung('[A20] lịch sử phiếu của chuyến ĐÃ ĐÓNG có cả phiếu về kho chính lẫn phiếu hàng hư (mốc đóng ghi SAU khi lập phiếu)',
            ls.ma === 200 && loai === 'damaged,return', loai)

        // Khách trả nốt nợ đơn t2 ở quầy SAU khi chuyến đã đóng
        const t2don = db.bang.transaction.find(x => x.id === 't2')!
        t2don.payments.push({ type: 'cash', amount: 300000 }); t2don.amountReceived = 500000; t2don.status = 'completed'
        const xem = await goi(db, 'get', '/:id', { id: 'c1' })
        const tk3 = await goi(db, 'get', '/:id/summary', { id: 'c1' })
        dung('[A21] khách trả nợ ở quầy SAU khi đóng ⇒ chuyến cũ vẫn nộp 650.000 (số chụp lúc đóng), tổng kết ghi rõ là số chốt, không còn xem trước đóng',
            xem.than?.data?.expectedCash === PHAI_NOP && xem.than.data.cashShortage === 50000 && tk3.than?.data?.totals?.expectedCash === PHAI_NOP
            && /số chốt lúc đóng/.test((tk3.than?.data?.ghiChu || []).join(' ')) && (tk3.than?.data?.dongChuyen || []).length === 0,
            { xem: xem.than?.data?.expectedCash, tk: tk3.than?.data?.totals })
        const anh = anhKho(db)
        const lai = await goi(db, 'put', '/:id/close', { id: 'c1' })
        dung('[A22 phải chặn] bấm Đóng lần hai ⇒ 400 «đã đóng», không đụng kho / phiếu / thẻ kho / sổ',
            lai.ma === 400 && /hiện tại: closed/.test(lai.loiCua) && anhKho(db) === anh, { ma: lai.ma, loi: lai.loiCua })
    }

    // ═══ B. HAI MÁY CÙNG BẤM ĐÓNG ═══════════════════════════════════════════
    {
        const db = taoCoSo()
        chuyenCoDon(db, 'reconciling')
        themNhatKy(db, 'c1', 'reconcile', { daDem: [{ productId: 'p1', tot: 7, hu: 2 }] }, 1)
        const anh = anhKho(db)
        db.chen = { truoc: '$transaction', lam: (d) => { ch(d, 'c1')!.status = 'closed' } } // máy kia vừa đóng xong
        const r = await goi(db, 'put', '/:id/close', { id: 'c1' })
        dung('[B1 phải chặn] hai máy cùng bấm Đóng (máy kia vừa xong) ⇒ 409; lượt sau KHÔNG dồn kho / lập phiếu / ghi thẻ kho / ghi sổ lần hai',
            r.ma === 409 && anhKho(db) === anh && tonKho(db, 'kho-xe1', 'p1') === 10, { ma: r.ma, loi: r.loiCua })
    }

    // ═══ C. CHƯA CÓ KHO HƯ HỎNG ═════════════════════════════════════════════
    {
        const db = taoCoSo()
        db.bang.warehouse = db.bang.warehouse.filter(w => w.type !== 'damaged')
        chuyenCoDon(db, 'reconciling')
        themNhatKy(db, 'c1', 'reconcile', { daDem: [{ productId: 'p1', tot: 7, hu: 2 }] }, 1)
        const anh = anhKho(db)
        const r = await goi(db, 'put', '/:id/close', { id: 'c1' })
        dung('[C1 phải chặn] có hàng hư mà cửa hàng chưa có Kho hư hỏng ⇒ 409 chỉ cách tạo kho; chuyến VẪN đang đối soát (huỷ cả giao dịch), không đụng kho',
            r.ma === 409 && /Kho hư hỏng/.test(r.loiCua) && ch(db, 'c1')!.status === 'reconciling' && anhKho(db) === anh, { ma: r.ma, loi: r.loiCua })
        const r2 = await goi(db, 'put', '/:id/reconcile', { id: 'c1', body: { items: [{ productId: 'p1', actualQuantity: 9, damagedQuantity: 0 }] } })
        const r3 = await goi(db, 'put', '/:id/close', { id: 'c1' })
        dung('[C2] đếm lại hư = 0 ⇒ đóng được dù chưa có kho hư hỏng: p1 về 9 (100→109), thiếu 1 ghi thẻ kho',
            r2.ma === 200 && r3.ma === 200 && tonSp(db, 'p1') === 109 && batBien(db)
            && db.bang.inventoryTransaction.filter(l => l.referenceType === 'sales_trip_shortage').length === 1 && phieu(db, 'sales_trip_damaged').length === 0,
            { r2: r2.loiCua, r3: r3.loiCua })
    }

    // ═══ D. ĐÓNG KHI CHƯA ĐẾM ═══════════════════════════════════════════════
    {
        const db = taoCoSo()
        chuyenCoDon(db, 'active')
        const r = await goi(db, 'put', '/:id/close', { id: 'c1' })
        dung('[D1] đóng khi CHƯA đếm (đang chạy) ⇒ về kho chính đúng số hệ thống (10 / 5 / 4), không thiếu / thừa / hư, không bút toán',
            r.ma === 200 && tonSp(db, 'p1') === 110 && tonSp(db, 'p2') === 55 && tonSp(db, 'p3') === 24 && batBien(db)
            && db.bang.inventoryTransaction.length === 0 && db.bang.journalEntry.length === 0 && r.than?.data?.ketQuaDong?.chuaDem === 3
            && phieu(db, 'sales_trip_damaged').length === 0 && phieu(db, 'sales_trip_return')[0]?.totalQuantity === 19, { ma: r.ma, loi: r.loiCua })
        dung('[D2] chưa đếm tiền ⇒ thực nộp null (KHÔNG phải 0 — 0 là «thiếu toàn bộ»), chênh lệch null; vẫn chụp tiền phải nộp',
            r.than?.data?.actualCash === null && r.than.data.cashShortage === null && ch(db, 'c1')!.expectedCash === PHAI_NOP, r.than?.data)
    }

    // ═══ E. ĐỐI SOÁT — SOÁT ĐẦU VÀO, ĐẾM LẠI ════════════════════════════════
    {
        const db = taoCoSo()
        chuyenCoDon(db, 'active')
        const r1 = await goi(db, 'put', '/:id/reconcile', { id: 'c1', body: { items: [{ productId: 's1', actualQuantity: 1 }] } })
        dung('[E1 phải chặn] đếm mặt hàng không có trong chuyến ⇒ 400 (trước đây báo thành công mà không lưu); chuyến không đổi',
            r1.ma === 400 && /không có trong chuyến/.test(r1.loiCua) && ch(db, 'c1')!.status === 'active' && nhatKy(db, 'c1', 'reconcile').length === 0, r1.loiCua)
        const r2 = await goi(db, 'put', '/:id/reconcile', { id: 'c1', body: { items: [{ productId: 'p1', damagedQuantity: 1 }] } })
        dung('[E2 phải chặn] thiếu số hàng tốt mang về ⇒ 400', r2.ma === 400 && /Thiếu số đếm/.test(r2.loiCua), r2.loiCua)
        const r3 = await goi(db, 'put', '/:id/reconcile', { id: 'c1', body: { items: [{ productId: 'p1', actualReturnedQty: 9, damagedQuantity: 2, actualQuantity: null }], actualCash: 500000 } })
        const m3 = JSON.parse(nhatKy(db, 'c1', 'reconcile')[0]?.metadata || '{}')
        dung('[E3] app cũ gửi TỔNG mang về 9 + hư 2 (actualQuantity null) ⇒ tốt = 7', r3.ma === 200 && m3.daDem?.[0]?.tot === 7 && m3.daDem[0].hu === 2, { loi: r3.loiCua, m3 })
        const r4 = await goi(db, 'put', '/:id/reconcile', { id: 'c1', body: { items: [{ productId: 'p1', actualQuantity: 8, damagedQuantity: 2 }] } })
        const tk = await goi(db, 'get', '/:id/summary', { id: 'c1' })
        const pa = theoMa(tk.than?.data?.dongChuyen)
        dung('[E4] đếm lại không gửi tiền ⇒ GIỮ số tiền đã đếm (500.000, không về 0); số đếm mặt hàng lần sau thắng (p1 tốt 8, hư 2 = đủ 10)',
            r4.ma === 200 && ch(db, 'c1')!.actualCash === 500000 && pa.p1?.tot === 8 && pa.p1.hu === 2 && pa.p1.thieu === 0 && pa.p1.thua === 0, { a: ch(db, 'c1')!.actualCash, p1: pa.p1 })
        const r5 = await goi(db, 'put', '/:id/reconcile', { id: 'c1', body: { actualCash: 640000 } })
        dung('[E5] đếm lại tiền ⇒ lần sau cùng thắng (640.000); số đếm hàng giữ nguyên',
            r5.ma === 200 && ch(db, 'c1')!.actualCash === 640000 && dongCh(db, 'c1', 'p1')?.actualQty === 8, ch(db, 'c1'))
        // 03/12/2026: đang đối soát, p2 / p3 CHƯA đếm (returnedQty = 0) — bản trước tính 5 + 4 hàng còn trên xe thành «thiếu»
        const tk8 = await goi(db, 'get', '/:id/summary', { id: 'c1' })
        const dong8 = theoMa(tk8.than?.data?.items)
        dung('[E8] tổng kết lúc đang đối soát: dòng CHƯA đếm không tính thiếu (p2, p3 = 0); tổng thiếu = 0',
            tk8.ma === 200 && dong8.p2?.shortage === 0 && dong8.p3?.shortage === 0 && dong8.p1?.shortage === 0 && tk8.than.data.totals.itemsShortage === 0,
            { p1: dong8.p1, p2: dong8.p2, p3: dong8.p3, tong: tk8.than?.data?.totals?.itemsShortage })
    }
    {
        const db = taoCoSo()
        chuyenCoDon(db, 'reconciling')
        themNhatKy(db, 'c1', 'reconcile', { daDem: [{ productId: 'p1', tot: 10, hu: 0 }] }, 1)
        const truocDong = JSON.stringify(db.bang.salesTripItem)
        db.chen = { truoc: '$transaction', lam: (d) => { ch(d, 'c1')!.status = 'closed' } }
        const r = await goi(db, 'put', '/:id/reconcile', { id: 'c1', body: { items: [{ productId: 'p1', actualQuantity: 3, damagedQuantity: 0 }], actualCash: 1 } })
        dung('[E6 phải chặn] chuyến vừa đóng ở máy khác giữa lúc soát và lúc ghi ⇒ 409; số đếm dòng chuyến + tiền KHÔNG đổi (huỷ cả giao dịch)',
            r.ma === 409 && JSON.stringify(db.bang.salesTripItem) === truocDong && ch(db, 'c1')!.actualCash === null && nhatKy(db, 'c1', 'reconcile').length === 1,
            { ma: r.ma, loi: r.loiCua })
    }
    {
        const db = taoCoSo()
        themChuyen(db, { id: 'c3', code: 'TRIP-00003', vehicleId: 'xe2', status: 'loading', hang: [{ p: 'p1', chat: 5 }] })
        const r = await goi(db, 'put', '/:id/reconcile', { id: 'c3', body: { items: [{ productId: 'p1', actualQuantity: 5 }] } })
        dung('[E7 phải chặn] đối soát chuyến chưa chạy (đang chất hàng) ⇒ 400', r.ma === 400 && ch(db, 'c3')!.status === 'loading', r.loiCua)
    }

    // ═══ F. TẠM DỪNG / TIẾP TỤC ═════════════════════════════════════════════
    {
        const db = taoCoSo()
        chuyenCoDon(db, 'active')
        await goi(db, 'put', '/:id/reconcile', { id: 'c1', body: { items: [{ productId: 'p1', actualQuantity: 6, damagedQuantity: 1 }], actualCash: 300000 } })
        const r = await goi(db, 'put', '/:id/resume', { id: 'c1', user: TAI_XE })
        const t = ch(db, 'c1')!
        dung('[F1] tiếp tục từ ĐANG ĐỐI SOÁT (còn phải đi bán) ⇒ đang chạy; số đếm dòng chuyến về 0; tiền đã đếm xoá về null; nhật ký đánh dấu bỏ số đếm',
            r.ma === 200 && t.status === 'active' && t.actualCash === null && t.cashCountedAt === null && t.cashCountedBy === null
            && dongCh(db, 'c1', 'p1')?.actualQty === 0 && dongCh(db, 'c1', 'p1')?.damagedQty === 0 && dongCh(db, 'c1', 'p1')?.returnedQty === 0
            && JSON.parse(nhatKy(db, 'c1', 'resume')[0]?.metadata || '{}').boSoDem === true, { ma: r.ma, loi: r.loiCua, t })
        const tk = await goi(db, 'get', '/:id/summary', { id: 'c1' })
        dung('[F2] tổng kết sau khi tiếp tục: không mặt hàng nào «đã đếm», thực nộp null, chênh lệch null',
            (tk.than?.data?.dongChuyen || []).length === 3 && tk.than.data.dongChuyen.every((x: any) => !x.daDem)
            && tk.than.data.totals.actualCash === null && tk.than.data.totals.cashShortage === null, tk.than?.data?.totals)
        const dg = await goi(db, 'put', '/:id/close', { id: 'c1' })
        dung('[F3] đóng sau khi tiếp tục ⇒ KHÔNG dùng số đếm cũ (không thiếu, không hư): p1 về đủ 10',
            dg.ma === 200 && tonSp(db, 'p1') === 110 && tonKho(db, 'kho-hu', 'p1') === 0 && db.bang.inventoryTransaction.length === 0, { ma: dg.ma, loi: dg.loiCua })
        const r2 = await goi(db, 'put', '/:id/resume', { id: 'c1' })
        dung('[F4 phải chặn] tiếp tục chuyến đã đóng ⇒ 400', r2.ma === 400 && ch(db, 'c1')!.status === 'closed', r2.loiCua)
    }
    {
        const db = taoCoSo()
        chuyenCoDon(db, 'active')
        const p = await goi(db, 'post', '/:id/pause', { id: 'c1', user: TAI_XE, body: { notes: 'Nghỉ trưa' } })
        const p2 = await goi(db, 'post', '/:id/pause', { id: 'c1', user: TAI_XE })
        const r = await goi(db, 'post', '/:id/resume', { id: 'c1', user: TAI_XE })
        dung('[F5] tạm dừng → tiếp tục (giữ hàng trên xe): «tạm dừng» có giờ, ghi chú nối thêm; tạm dừng lần hai ⇒ 400; tiếp tục ⇒ đang chạy',
            p.ma === 200 && p.than?.data?.status === 'paused' && p2.ma === 400 && r.ma === 200 && ch(db, 'c1')!.status === 'active'
            && ch(db, 'c1')!.pausedAt instanceof Date && /Nghỉ trưa/.test(ch(db, 'c1')!.notes || '') && tonKho(db, 'kho-xe1', 'p1') === 10,
            { p: p.ma, p2: p2.ma, r: r.ma })
    }

    // ═══ G. CHẤT THÊM / DỠ HÀNG ═════════════════════════════════════════════
    {
        const db = taoCoSo()
        chuyenCoDon(db, 'active')
        const r = await goi(db, 'put', '/:id/load', { id: 'c1', user: TAI_XE, body: { items: [{ productId: 'p1', quantity: 5 }] } })
        dung('[G1] chất thêm khi đang chạy: kho xe p1 10→15, hàng bán được 100→95 (kho chính theo), dòng chuyến chất 17, tổng chất 27, có phiếu chất hàng',
            r.ma === 200 && tonKho(db, 'kho-xe1', 'p1') === 15 && tonSp(db, 'p1') === 95 && batBien(db) && dongCh(db, 'c1', 'p1')?.loadedQty === 17
            && ch(db, 'c1')!.totalLoaded === 27 && phieu(db, 'sales_trip_load').length === 1 && phieu(db, 'sales_trip_load')[0].totalQuantity === 5,
            { ma: r.ma, loi: r.loiCua })
        const r2 = await goi(db, 'put', '/:id/load', { id: 'c1', body: { items: [{ productId: 'p3', quantity: 15 }, { productId: 'p3', quantity: 10 }] } })
        dung('[G2 phải chặn] cùng mã gửi hai dòng vượt tồn (15 + 10 > 20) ⇒ 400 «cần 25, còn 20»; không đụng kho',
            r2.ma === 400 && /cần 25, còn 20/.test(r2.loiCua) && tonSp(db, 'p3') === 20 && tonKho(db, 'kho-xe1', 'p3') === 4, r2.loiCua)
        const r3 = await goi(db, 'put', '/:id/load', { id: 'c1', body: { items: [{ productId: 's1', quantity: 1 }] } })
        dung('[G3 phải chặn] chất DỊCH VỤ lên xe ⇒ 400', r3.ma === 400 && /dịch vụ/.test(r3.loiCua), r3.loiCua)
        const anh = anhKho(db)
        db.chen = { truoc: '$transaction', lam: (d) => { ch(d, 'c1')!.status = 'reconciling' } }
        const r4 = await goi(db, 'put', '/:id/load', { id: 'c1', body: { items: [{ productId: 'p2', quantity: 2 }] } })
        dung('[G4 phải chặn] chuyến vừa sang đối soát giữa lúc soát và lúc ghi ⇒ 409, huỷ cả lệnh (kho xe / hàng bán được / phiếu / dòng chuyến), trạng thái KHÔNG bị lật lại',
            r4.ma === 409 && anhKho(db) === anh && ch(db, 'c1')!.status === 'reconciling', { ma: r4.ma, loi: r4.loiCua })
        const r5 = await goi(db, 'put', '/:id/load', { id: 'c1', body: { items: [{ productId: 'p2', quantity: 2 }] } })
        dung('[G5 phải chặn] chất hàng lên chuyến đang đối soát ⇒ 400', r5.ma === 400 && anhKho(db) === anh, r5.loiCua)
    }
    {
        const db = taoCoSo()
        themChuyen(db, { id: 'c2', code: 'TRIP-00002', vehicleId: 'xe2', status: 'planned', hang: [{ p: 'p1', chat: 5 }] })
        const r = await goi(db, 'post', '/:id/load', { id: 'c2', body: { items: [{ productId: 'p2', quantity: 3 }] } })
        dung('[G6] chuyến mang tên trạng thái cũ «planned» chất thêm ⇒ chuẩn hoá về «loading»; dòng chuyến mới p2 = 3',
            r.ma === 200 && ch(db, 'c2')!.status === 'loading' && r.than?.data?.status === 'loading' && dongCh(db, 'c2', 'p2')?.loadedQty === 3
            && tonKho(db, 'kho-xe2', 'p2') === 3 && tonSp(db, 'p2') === 47 && batBien(db), { ma: r.ma, loi: r.loiCua })
        const d = await goi(db, 'put', '/:id/unload', { id: 'c2', body: { items: [{ productId: 'p1', quantity: 3 }] } })
        dung('[G7] dỡ hàng khi ĐANG CHẤT HÀNG (chất nhầm): kho xe p1 5→2, hàng bán được +3, dòng chuyến chất 2, tổng chất 8→5, có phiếu dỡ',
            d.ma === 200 && tonKho(db, 'kho-xe2', 'p1') === 2 && tonSp(db, 'p1') === 103 && batBien(db) && dongCh(db, 'c2', 'p1')?.loadedQty === 2
            && ch(db, 'c2')!.totalLoaded === 5 && phieu(db, 'sales_trip_unload').length === 1, { ma: d.ma, loi: d.loiCua })
        const d2 = await goi(db, 'put', '/:id/unload', { id: 'c2', body: { items: [{ productId: 'p1', quantity: 2 }, { productId: 'p1', quantity: 1 }] } })
        dung('[G8 phải chặn] dỡ quá số trên xe (gộp hai dòng = 3 > 2) ⇒ 400 «Trên xe chỉ còn 2 … không dỡ được 3»',
            d2.ma === 400 && /chỉ còn 2 .*không dỡ được 3/.test(d2.loiCua) && tonKho(db, 'kho-xe2', 'p1') === 2, d2.loiCua)
        db.chen = { truoc: '$transaction', lam: (x) => { datTon(x, 'kho-xe2', 'p1', 1) } } // máy khác vừa bán 1
        const d3 = await goi(db, 'put', '/:id/unload', { id: 'c2', body: { items: [{ productId: 'p1', quantity: 2 }] } })
        dung('[G9 phải chặn] hàng trên xe vừa bị bán ở máy khác (còn 1) ⇒ 409, kho xe không âm, hàng bán được không cộng',
            d3.ma === 409 && tonKho(db, 'kho-xe2', 'p1') === 1 && tonSp(db, 'p1') === 103 && dongCh(db, 'c2', 'p1')?.loadedQty === 2 && ch(db, 'c2')!.totalLoaded === 5,
            { ma: d3.ma, loi: d3.loiCua })
        const d4 = await goi(db, 'put', '/:id/unload', { id: 'c2', body: { items: [{ productId: 'p3', quantity: 1 }] } })
        dung('[G10 phải chặn] dỡ mặt hàng không có trong chuyến ⇒ 400', d4.ma === 400 && /không có trong chuyến/.test(d4.loiCua), d4.loiCua)
    }

    // ═══ H. «GHI NHANH SỐ BÁN» ĐÃ BỎ ═══════════════════════════════════════
    {
        const db = taoCoSo()
        chuyenCoDon(db, 'active')
        const r = await goi(db, 'post', '/:id/sales', { id: 'c1', user: TAI_XE, body: { items: [{ productId: 'p1', quantity: 2 }] } })
        dung('[H1] ghi nhanh số bán ⇒ 410 DA_BO chỉ sang POS; không đọc / ghi CSDL', r.ma === 410 && r.than?.code === 'DA_BO' && /POS/.test(r.loiCua)
            && r.goi.length === 0 && tonKho(db, 'kho-xe1', 'p1') === 10, { ma: r.ma, goi: r.goi })
    }

    // ═══ I. HUỶ CHUYẾN ══════════════════════════════════════════════════════
    {
        const db = taoCoSo()
        themChuyen(db, { id: 'c3', code: 'TRIP-00003', vehicleId: 'xe2', status: 'loading', hang: [{ p: 'p1', chat: 5 }, { p: 'p2', chat: 3 }] })
        const r = await goi(db, 'post', '/:id/cancel', { id: 'c3', body: { reason: 'Xe hỏng' } })
        const t = ch(db, 'c3')!
        dung('[I1] huỷ chuyến đang chất hàng: hàng về hàng bán được (p1 +5, p2 +3), kho xe 0, phiếu huỷ 8, xe «sẵn sàng», ghi lý do',
            r.ma === 200 && t.status === 'cancelled' && t.closedAt instanceof Date && tonSp(db, 'p1') === 105 && tonSp(db, 'p2') === 53 && batBien(db)
            && tonKho(db, 'kho-xe2', 'p1') === 0 && tonKho(db, 'kho-xe2', 'p2') === 0 && phieu(db, 'sales_trip_cancel')[0]?.totalQuantity === 8
            && xe(db, 'xe2').status === 'available' && /Huỷ: Xe hỏng/.test(t.notes || '') && t.totalReturned === 8, { ma: r.ma, loi: r.loiCua, t })
        const ls = await goi(db, 'get', '/:id/transfers', { id: 'c3' })
        dung('[I2] lịch sử phiếu của chuyến đã huỷ có phiếu «cancel» (mốc huỷ ghi sau khi lập phiếu)',
            ls.ma === 200 && (ls.than?.data || []).some((x: any) => x.type === 'cancel'), ls.than?.data)
    }
    {
        const db = taoCoSo()
        themChuyen(db, { id: 'c3', code: 'TRIP-00003', vehicleId: 'xe2', status: 'loading', hang: [{ p: 'p1', chat: 5, ban: 2 }] })
        const r = await goi(db, 'post', '/:id/cancel', { id: 'c3' })
        dung('[I3 phải chặn] chuyến đang chất hàng ĐÃ có đơn bán ⇒ 409 (tiền đơn phải đối soát qua đóng chuyến), không mở giao dịch',
            r.ma === 409 && /đã có đơn bán/.test(r.loiCua) && ch(db, 'c3')!.status === 'loading' && tonKho(db, 'kho-xe2', 'p1') === 3 && !r.goi.includes('$transaction'),
            { ma: r.ma, loi: r.loiCua })
    }
    {
        const db = taoCoSo()
        themChuyen(db, { id: 'c3', code: 'TRIP-00003', vehicleId: 'xe2', status: 'loading', hang: [{ p: 'p1', chat: 5 }] })
        const anh = anhKho(db)
        db.chen = { truoc: '$transaction', lam: (d) => { ch(d, 'c3')!.totalRevenue = 12000 } } // đơn vừa được chuyển sang chuyến
        const r = await goi(db, 'post', '/:id/cancel', { id: 'c3' })
        dung('[I4 phải chặn] đơn vừa chuyển sang chuyến giữa lúc soát và lúc huỷ ⇒ 409, chuyến vẫn đang chất hàng, không trả hàng',
            r.ma === 409 && ch(db, 'c3')!.status === 'loading' && anhKho(db) === anh && xe(db, 'xe2').status === 'in_use', { ma: r.ma, loi: r.loiCua })
    }
    {
        const db = taoCoSo()
        themChuyen(db, { id: 'c3', code: 'TRIP-00003', vehicleId: 'xe2', status: 'loading', hang: [{ p: 'p1', chat: 5 }] })
        db.chen = {
            truoc: '$transaction', lam: (d) => { // lệnh chất thêm 4 ở máy khác vừa xong
                datTon(d, 'kho-xe2', 'p1', 9); sp(d, 'p1').stock -= 4; datTon(d, 'kho-chinh', 'p1', tonKho(d, 'kho-chinh', 'p1') - 4)
                dongCh(d, 'c3', 'p1')!.loadedQty = 9; ch(d, 'c3')!.totalLoaded = 9
            },
        }
        const r = await goi(db, 'post', '/:id/cancel', { id: 'c3' })
        dung('[I5] lệnh chất thêm chen vào ngay trước lúc huỷ ⇒ huỷ trả về ĐỦ 9 (đọc kho xe trong giao dịch), không bỏ 4 cái nằm lì trên xe',
            r.ma === 200 && tonKho(db, 'kho-xe2', 'p1') === 0 && tonSp(db, 'p1') === 105 && batBien(db) && phieu(db, 'sales_trip_cancel')[0]?.totalQuantity === 9,
            { ma: r.ma, loi: r.loiCua, p1: tonSp(db, 'p1') })
    }
    {
        const db = taoCoSo()
        chuyenCoDon(db, 'active')
        const r = await goi(db, 'post', '/:id/cancel', { id: 'c1' })
        dung('[I6 phải chặn] huỷ chuyến đã chạy ⇒ 400 (đối soát rồi đóng)', r.ma === 400 && ch(db, 'c1')!.status === 'active', r.loiCua)
    }

    // ═══ J. XOÁ CHUYẾN ══════════════════════════════════════════════════════
    {
        const db = taoCoSo()
        chuyenCoDon(db, 'active')
        await goi(db, 'put', '/:id/close', { id: 'c1' })
        const r = await goi(db, 'delete', '/:id', { id: 'c1' })
        dung('[J1 phải chặn] xoá chuyến ĐÃ ĐÓNG ⇒ 409 (chứng từ đối soát hàng + tiền), chuyến còn nguyên', r.ma === 409 && !!ch(db, 'c1'), { ma: r.ma, loi: r.loiCua })
    }
    {
        const db = taoCoSo()
        chuyenCoDon(db, 'active')
        const r = await goi(db, 'delete', '/:id', { id: 'c1' })
        dung('[J2 phải chặn] xoá chuyến đang chạy ⇒ 400', r.ma === 400 && !!ch(db, 'c1'), r.loiCua)
    }
    {
        const db = taoCoSo()
        themChuyen(db, { id: 'c4', code: 'TRIP-00004', vehicleId: 'xe2', status: 'cancelled', hang: [{ p: 'p1', chat: 5, trenXe: 0 }] })
        const r = await goi(db, 'delete', '/:id', { id: 'c4' })
        dung('[J3] xoá chuyến ĐÃ HUỶ chưa từng bán ⇒ 200, chuyến mất', r.ma === 200 && !ch(db, 'c4'), { ma: r.ma, loi: r.loiCua })
    }
    {
        const db = taoCoSo()
        themChuyen(db, { id: 'c4', code: 'TRIP-00004', vehicleId: 'xe2', status: 'cancelled', hang: [{ p: 'p1', chat: 5, trenXe: 0 }] })
        themNhatKy(db, 'c4', 'sale', { transactionId: 'tx-cu', tienMat: 0 }, 5)
        const r = await goi(db, 'delete', '/:id', { id: 'c4' })
        dung('[J4 phải chặn] chuyến đã huỷ nhưng có nhật ký bán (mối nối đơn ↔ chuyến) ⇒ 409', r.ma === 409 && !!ch(db, 'c4'), { ma: r.ma, loi: r.loiCua })
    }
    {
        const db = taoCoSo()
        themChuyen(db, { id: 'c5', code: 'TRIP-00005', vehicleId: 'xe2', status: 'loading' })
        const r = await goi(db, 'delete', '/:id', { id: 'c5', user: TAI_XE })
        dung('[J5 phải chặn] tài xế xoá chuyến ⇒ 403 (chỉ quản lý)', r.ma === 403 && !!ch(db, 'c5'), r.ma)
        const r2 = await goi(db, 'delete', '/:id', { id: 'c5' })
        dung('[J6] xoá nháp trống ⇒ 200, xe về «sẵn sàng» (trước đây kẹt «đang dùng» mãi)', r2.ma === 200 && !ch(db, 'c5') && xe(db, 'xe2').status === 'available',
            { ma: r2.ma, loi: r2.loiCua, xe: xe(db, 'xe2').status })
    }
    {
        const db = taoCoSo()
        themChuyen(db, { id: 'c5', code: 'TRIP-00005', vehicleId: 'xe2', status: 'loading' })
        datTon(db, 'kho-xe2', 'p2', 2) // hàng sót trên xe
        const r = await goi(db, 'delete', '/:id', { id: 'c5' })
        dung('[J7 phải chặn] nháp trống nhưng kho xe còn hàng ⇒ 409 «huỷ chuyến để trả hàng về kho trước»',
            r.ma === 409 && /Kho xe vẫn còn hàng/.test(r.loiCua) && !!ch(db, 'c5'), { ma: r.ma, loi: r.loiCua })
    }
    {
        const db = taoCoSo()
        themChuyen(db, { id: 'c5', code: 'TRIP-00005', vehicleId: 'xe2', status: 'loading' })
        db.chen = { truoc: '$transaction', lam: (d) => { ch(d, 'c5')!.totalLoaded = 3 } } // vừa có lệnh chất hàng
        const r = await goi(db, 'delete', '/:id', { id: 'c5' })
        dung('[J8 phải chặn] lệnh chất hàng chen vào lúc xoá nháp ⇒ 409, chuyến còn, xe vẫn «đang dùng»',
            r.ma === 409 && !!ch(db, 'c5') && xe(db, 'xe2').status === 'in_use', { ma: r.ma, loi: r.loiCua })
    }

    // ═══ K. AI THẤY CHUYẾN NÀO ══════════════════════════════════════════════
    {
        const db = taoCoSo()
        chuyenCoDon(db, 'active') // c1: xe1 giao cho Tài Xế A, quản lý tạo
        themChuyen(db, { id: 'c6', code: 'TRIP-00006', vehicleId: 'xe2', status: 'paused', driverId: 'u-tx', driverName: 'Tài Xế A', hang: [{ p: 'p2', chat: 2 }] })
        themChuyen(db, { id: 'c7', code: 'TRIP-00007', vehicleId: 'xe2', status: 'closed', salesUserId: 'u-tx2', salesUserName: 'Tài Xế B', driverId: 'u-tx2' })
        themChuyen(db, { id: 'c8', code: 'TRIP-00008', vehicleId: 'xe4', status: 'loading', salesUserId: 'u-tn', salesUserName: 'tn@thu.test' })
        themChuyen(db, { id: 'c9', code: 'TRIP-00009', vehicleId: 'xe4', status: 'planned' })
        const a = await goi(db, 'get', '/', { user: TAI_XE })
        const ids = (a.than?.data?.items || []).map((x: any) => x.id).sort().join(',')
        dung('[K1] tài xế thấy chuyến của XE được giao (quản lý tạo) + chuyến ghi mình là tài xế; không thấy chuyến người khác', a.ma === 200 && ids === 'c1,c6', ids)
        const dem = a.than?.data?.demTheoTrangThai
        dung('[K2] thẻ đếm theo trạng thái cùng phạm vi: tất cả 2 (đang chạy 1, tạm dừng 1, đã đóng 0)',
            dem?.all === 2 && dem.active === 1 && dem.paused === 1 && dem.closed === 0, dem)
        const b = await goi(db, 'get', '/:id', { id: 'c7', user: TAI_XE })
        const b2 = await goi(db, 'get', '/:id/summary', { id: 'c7', user: TAI_XE })
        dung('[K3 phải chặn] tài xế mở chuyến / tổng kết của người khác ⇒ 404', b.ma === 404 && b2.ma === 404, { b: b.ma, b2: b2.ma })
        const c = await goi(db, 'get', '/', { user: THU_NGAN_CN2 })
        dung('[K4] thu ngân chi nhánh 2 chỉ thấy chuyến CỦA MÌNH ở chi nhánh 2', (c.than?.data?.items || []).map((x: any) => x.id).join(',') === 'c8',
            (c.than?.data?.items || []).map((x: any) => x.id))
        const q = await goi(db, 'get', '/', { query: { search: '000.02', status: 'closed' } })
        dung('[K5] tìm theo BIỂN SỐ + lọc «đã đóng» ⇒ chỉ c7; thẻ đếm vẫn đếm mọi trạng thái của kết quả tìm (c6 tạm dừng, c7 đã đóng)',
            (q.than?.data?.items || []).map((x: any) => x.id).join(',') === 'c7' && q.than?.data?.demTheoTrangThai?.all === 2
            && q.than.data.demTheoTrangThai.paused === 1 && q.than.data.demTheoTrangThai.closed === 1, q.than?.data)
        const it = (a.than?.data?.items || []).find((x: any) => x.id === 'c1')
        dung('[K6] danh sách có trường phẳng cho giao diện: tên xe, biển số, kho, người bán',
            it?.vehicleName === 'Xe tải nhỏ' && it.licensePlate === '51C-000.01' && it.warehouseName === 'Kho xe - Xe tải nhỏ' && it.salespersonName === 'Quản Lý', it)
        const lg = await goi(db, 'get', '/', { query: { status: 'loading' } })
        const lgIds = (lg.than?.data?.items || []).map((x: any) => `${x.id}:${x.status}`).sort().join(',')
        dung('[K7] lọc «đang chất hàng» gồm cả tên trạng thái cũ (planned ⇒ hiện là loading); thẻ đếm gộp đúng',
            lgIds === 'c8:loading,c9:loading' && lg.than?.data?.demTheoTrangThai?.loading === 2 && lg.than.data.demTheoTrangThai.all === 5, { lgIds, dem: lg.than?.data?.demTheoTrangThai })
    }

    // ═══ L. TẠO CHUYẾN ══════════════════════════════════════════════════════
    {
        const db = taoCoSo()
        const r = await goi(db, 'post', '/', { body: { vehicleId: 'xe3', driverId: 'u-tx2', driverName: 'Tên Gõ Tay', items: [{ productId: 'p1', quantity: 4 }] } })
        const t = r.than?.data
        dung('[L1] chọn tài xế từ danh sách ⇒ tên lấy từ CSDL (Tài Xế B), không tin tên trình duyệt gửi', r.ma === 201 && t?.driverId === 'u-tx2' && t.driverName === 'Tài Xế B',
            { ma: r.ma, loi: r.loiCua, t })
        dung('[L2] tạo kèm chất hàng: kho xe mới cho xe3, p1 lên xe 4, hàng bán được 100→96, xe «đang dùng», người tạo = tên người dùng, trường phẳng đủ',
            tonKho(db, String(t?.warehouseId), 'p1') === 4 && tonSp(db, 'p1') === 96 && batBien(db) && xe(db, 'xe3').status === 'in_use'
            && t?.salespersonName === 'Quản Lý' && t.vehicleName === 'Xe máy giao hàng' && t.status === 'loading' && phieu(db, 'sales_trip_load').length === 1,
            { t, ton: tonKho(db, String(t?.warehouseId), 'p1') })
        xe(db, 'xe3').status = 'available' // dữ liệu lệch: xe báo sẵn sàng mà vẫn có chuyến mở
        const r2 = await goi(db, 'post', '/', { body: { vehicleId: 'xe3' } })
        dung('[L3 phải chặn] xe đang có chuyến mở ⇒ 409, không tạo chuyến thứ hai', r2.ma === 409 && /đang ở trong chuyến/.test(r2.loiCua) && db.bang.salesTrip.length === 1,
            { ma: r2.ma, loi: r2.loiCua })
    }
    {
        const db = taoCoSo()
        const r = await goi(db, 'post', '/', { body: { vehicleId: 'xe3', driverId: 'u-khong-co' } })
        dung('[L4 phải chặn] mã tài xế không có ⇒ 400, không tạo chuyến, xe vẫn sẵn sàng',
            r.ma === 400 && db.bang.salesTrip.length === 0 && xe(db, 'xe3').status === 'available', { ma: r.ma, loi: r.loiCua })
        const r2 = await goi(db, 'post', '/', { body: { vehicleId: 'xe3', driverName: '  Anh Tư (thuê ngoài) ' } })
        dung('[L5] chỉ gõ tên (tài xế thuê ngoài) ⇒ không gắn mã người, tên đã cắt khoảng trắng',
            r2.ma === 201 && r2.than?.data?.driverId === null && r2.than.data.driverName === 'Anh Tư (thuê ngoài)', r2.than?.data)
    }
    {
        const db = taoCoSo()
        const r = await goi(db, 'post', '/', { body: { vehicleId: 'xe3' } })
        dung('[L6] không chọn tài xế ⇒ tài xế được giao cho xe', r.ma === 201 && r.than?.data?.driverId === 'u-tx' && r.than.data.driverName === 'Tài Xế A', r.than?.data)
        const a = await goi(db, 'get', '/', { user: TAI_XE })
        dung('[L7] tài xế được giao thấy ngay chuyến quản lý vừa tạo cho mình (POS chọn được chuyến)',
            (a.than?.data?.items || []).some((x: any) => x.id === r.than?.data?.id), (a.than?.data?.items || []).map((x: any) => x.id))
    }
    {
        const db = taoCoSo()
        const r = await goi(db, 'post', '/', { body: { vehicleId: 'xe3' }, user: { ...THU_NGAN_CN2, branchId: 'cn1', isMainBranch: true } })
        dung('[L8] người tạo không có tên ⇒ ghi email (token không mang tên)', r.ma === 201 && r.than?.data?.salesUserName === 'tn@thu.test', r.than?.data?.salesUserName)
    }

    // ═══ M. TIỀN TRÊN CHI TIẾT CHUYẾN ═══════════════════════════════════════
    {
        const db = taoCoSo()
        chuyenCoDon(db, 'active')
        const r = await goi(db, 'get', '/:id', { id: 'c1' })
        dung('[M1] chi tiết chuyến đang chạy: tiền phải nộp tính sống 650.000 (trước đây không trả ⇒ «Dự kiến 0đ»); chưa đếm ⇒ thực nộp null',
            r.than?.data?.expectedCash === PHAI_NOP && r.than.data.actualCash === null && r.than.data.cashShortage === null, r.than?.data)
        ch(db, 'c1')!.notes = 'Tiền thực nộp: 500.000 đ\nĐếm lại\nTiền thực nộp: 640.000 đ'
        const r2 = await goi(db, 'get', '/:id', { id: 'c1' })
        dung('[M2] chuyến cũ ghi tiền trong ghi chú ⇒ đọc dòng CUỐI (640.000 — lần đếm sau cùng), chênh lệch 10.000',
            r2.than?.data?.actualCash === 640000 && r2.than.data.cashShortage === 10000, r2.than?.data)
    }
    {
        const db = taoCoSo()
        themChuyen(db, { id: 'c11', code: 'TRIP-00011', vehicleId: 'xe2', status: 'active', totalRevenue: 250000, hang: [{ p: 'p1', chat: 3, ban: 1 }] })
        const r = await goi(db, 'get', '/:id/summary', { id: 'c11' })
        dung('[M3] chuyến cũ chưa có vết đơn mà có doanh thu ⇒ KHÔNG đoán tiền phải nộp (null) + ghi chú nói rõ',
            r.than?.data?.totals?.expectedCash === null && /chưa có vết từng đơn/.test((r.than?.data?.ghiChu || []).join(' ')), r.than?.data?.totals)
    }

    // ═══ N. BẮT ĐẦU CHUYẾN ══════════════════════════════════════════════════
    {
        const db = taoCoSo()
        themChuyen(db, { id: 'c5', code: 'TRIP-00005', vehicleId: 'xe2', status: 'loading' })
        const r = await goi(db, 'post', '/:id/start', { id: 'c5' })
        dung('[N1 phải chặn] bắt đầu chuyến chưa chất hàng ⇒ 400', r.ma === 400 && /chưa có hàng/.test(r.loiCua) && ch(db, 'c5')!.status === 'loading', r.loiCua)
    }
    {
        const db = taoCoSo()
        themChuyen(db, { id: 'c3', code: 'TRIP-00003', vehicleId: 'xe2', status: 'loading', hang: [{ p: 'p1', chat: 5 }] })
        const r = await goi(db, 'put', '/:id/start', { id: 'c3' })
        const r2 = await goi(db, 'put', '/:id/start', { id: 'c3' })
        dung('[N2] bắt đầu ⇒ đang chạy (có giờ bắt đầu); bấm lần hai ⇒ 400',
            r.ma === 200 && ch(db, 'c3')!.status === 'active' && ch(db, 'c3')!.startedAt instanceof Date && r2.ma === 400, { r: r.ma, r2: r2.ma })
    }
    {
        const db = taoCoSo()
        themChuyen(db, { id: 'c3', code: 'TRIP-00003', vehicleId: 'xe2', status: 'loading', hang: [{ p: 'p1', chat: 5 }] })
        db.chen = { truoc: '$transaction', lam: (d) => { ch(d, 'c3')!.status = 'cancelled' } }
        const r = await goi(db, 'put', '/:id/start', { id: 'c3' })
        dung('[N3 phải chặn] chuyến vừa bị huỷ ở máy khác ⇒ 409, không lật về «đang chạy»', r.ma === 409 && ch(db, 'c3')!.status === 'cancelled', { ma: r.ma, loi: r.loiCua })
    }

    console.log(`\n${tong - loi}/${tong} ca đạt`)
    if (loi > 0) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
