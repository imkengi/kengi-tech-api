/**
 * Bộ soát TRANG TRẢ HÀNG — src/routes/returns.ts + lib/traHangPhieu.ts (làm lại 02/12/2026).
 *   npx tsx scripts/check-trang-tra-hang.ts
 *
 * Bản trước cho bấm mọi nút trên mọi phiếu trả: «Hoàn tiền» phiếu sàn lập phiếu bán RF- tổng ÂM (tiền ra giả, kéo
 * doanh thu xuống) và trừ nợ khách bất kỳ; «Nhập kho lại» phiếu KiotViet / sàn cộng kho hai lần; Xoá xoá cứng phiếu
 * đã cộng kho; Duyệt / Từ chối báo thành công mà không đổi gì (lược đồ kiểm tra gọt mất `status`); POST /returns tin
 * số tiền trình duyệt gửi và lập được phiếu trả cho hoá đơn Kengi (không chặn trả quá, không tính giảm giá / VAT).
 *
 * Luật mới: phiếu có NGUỒN (quay / nhap_tay / kiotviet / san); chỉ phiếu nhập tay còn thao tác ở trang Trả hàng,
 * mỗi thao tác GIÀNH phiếu / dòng (bấm đúp, hai người cùng bấm ⇒ người sau 409 hoặc bỏ qua, không ghi đúp).
 *
 * Không DB: chạy validate + handler thật của router với storePrisma giả CÓ TRẠNG THÁI. Bộ lọc `where` của Prisma được
 * tính bằng logic BA GIÁ TRỊ như SQL (so sánh với NULL ra «không biết», NOT của «không biết» vẫn là «không biết») —
 * đúng cái bẫy `{ not: x }` / `NOT` của Prisma bỏ mất dòng NULL.
 */
import returnsRouter from '../src/routes/returns'
import { nguonPhieuTra, nhomPhieuTra, dieuKienNguonTra, viecPhieuTra, MOI_NHOM_TRA, LY_DO_TRA_KIOTVIET } from '../src/lib/traHangPhieu'
import { UpdateReturnSchema } from '../src/schemas'
import fs from 'fs'
import path from 'path'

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

function soTruong(gt: any, v: any): B3 {
    if (v === null) return gt == null
    if (typeof v !== 'object' || v instanceof Date) return gt == null ? null : (v instanceof Date ? moc(gt) === +v : gt === v)
    const thuong = (s: any) => v.mode === 'insensitive' ? String(s).toLowerCase() : String(s)
    const kq: B3[] = []
    for (const [op, x] of Object.entries(v)) {
        if (op === 'mode') continue
        if (op === 'not') { kq.push(x === null ? gt != null : (gt == null ? null : gt !== x)); continue }
        if (gt == null) { kq.push(null); continue }
        switch (op) {
            case 'in': kq.push((x as any[]).includes(gt)); break
            case 'notIn': kq.push(!(x as any[]).includes(gt)); break
            case 'startsWith': kq.push(thuong(gt).startsWith(thuong(x))); break
            case 'contains': kq.push(thuong(gt).includes(thuong(x))); break
            case 'gte': kq.push(moc(gt) >= moc(x)); break
            case 'lt': kq.push(moc(gt) < moc(x)); break
            default: throw new Error(`bộ lọc giả chưa hiểu toán tử ${op}`)
        }
    }
    return va(kq)
}

function khop(row: Hang, w: any): B3 {
    if (!w) return true
    const kq: B3[] = []
    for (const [k, v] of Object.entries(w)) {
        if (k === 'AND') kq.push(va((Array.isArray(v) ? v : [v]).map(x => khop(row, x))))
        else if (k === 'OR') kq.push(hoac((v as any[]).map(x => khop(row, x))))
        else if (k === 'NOT') kq.push(va((Array.isArray(v) ? v : [v]).map(x => phu(khop(row, x)))))
        else if (k === 'items' && v && typeof v === 'object' && 'some' in (v as any)) kq.push((row.items || []).some((i: Hang) => khop(i, (v as any).some) === true))
        else kq.push(soTruong(row[k], v))
    }
    return va(kq)
}
const qua = (row: Hang, w: any) => khop(row, w) === true

// ─── CSDL giả có trạng thái ──────────────────────────────────────────────────
interface CoSo {
    phieu: Hang[]; giaoDich: Hang[]; kvMap: Hang[]; so: Hang[]; theKho: Hang[]
    ton: Record<string, number>; giaVon: Record<string, number>; caiDat: Hang | null
    goi: string[]
    /** Chen một thao tác "của người khác" ngay TRƯỚC lần gọi đầu tiên của `truoc` (vd 'returnOrder.updateMany') */
    chen?: { truoc: string; lam: (db: CoSo) => void; daChay?: boolean }
}
const taoCoSo = (o: Partial<CoSo> = {}): CoSo => ({
    phieu: [], giaoDich: [], kvMap: [], so: [], theKho: [], ton: {}, giaVon: { p1: 40000, p2: 25000 }, caiDat: null, goi: [], ...o,
})

function apDuLieu(dich: Hang, data: Hang) {
    for (const [k, v] of Object.entries(data || {})) {
        if (v && typeof v === 'object' && !(v instanceof Date)) {
            if ('increment' in v) dich[k] = (Number(dich[k]) || 0) + Number((v as any).increment)
            else if ('decrement' in v) dich[k] = (Number(dich[k]) || 0) - Number((v as any).decrement)
        } else dich[k] = v
    }
}

function taoPrisma(db: CoSo): any {
    const sao = <T>(x: T): T => x == null ? x : structuredClone(x)
    const timDong = (id: string) => { for (const r of db.phieu) for (const i of r.items || []) if (i.id === id) return i; return null }
    const mau: Record<string, Record<string, (a?: any) => any>> = {
        returnOrder: {
            findUnique: (a) => sao(db.phieu.find(r => r.id === a.where.id) ?? null),
            findFirst: (a) => sao(db.phieu.find(r => qua(r, a?.where)) ?? null),
            findMany: (a) => {
                let ds = db.phieu.filter(r => qua(r, a?.where)).sort((x, y) => moc(y.createdAt) - moc(x.createdAt))
                if (a?.skip) ds = ds.slice(a.skip)
                if (a?.take) ds = ds.slice(0, a.take)
                return sao(ds)
            },
            count: (a) => db.phieu.filter(r => qua(r, a?.where)).length,
            create: (a) => {
                const { items, ...con } = a.data
                const id = `ro-moi-${db.phieu.length + 1}`
                const r: Hang = {
                    id, createdAt: new Date(), updatedAt: new Date(), channelId: null, processedAt: null, refundedAt: null, ...con,
                    items: (items?.create || []).map((it: Hang, j: number) => ({ id: `${id}-d${j + 1}`, returnOrderId: id, restocked: false, disposed: false, ...it })),
                }
                db.phieu.push(r)
                return sao(r)
            },
            updateMany: (a) => { const ds = db.phieu.filter(r => qua(r, a.where)); ds.forEach(r => apDuLieu(r, a.data)); return { count: ds.length } },
            update: (a) => { const r = db.phieu.find(x => x.id === a.where.id); if (!r) throw Object.assign(new Error('Record not found'), { code: 'P2025' }); apDuLieu(r, a.data); return sao(r) },
            deleteMany: (a) => { const truoc = db.phieu.length; db.phieu = db.phieu.filter(r => !qua(r, a.where)); return { count: truoc - db.phieu.length } },
        },
        returnItem: {
            update: (a) => { const i = timDong(a.where.id); if (!i) throw Object.assign(new Error('Record not found'), { code: 'P2025' }); apDuLieu(i, a.data); return sao(i) },
            updateMany: (a) => { const i = timDong(a.where.id); if (!i || !qua(i, a.where)) return { count: 0 }; apDuLieu(i, a.data); return { count: 1 } },
        },
        transaction: {
            findUnique: (a) => sao(db.giaoDich.find(t => t.id === a.where.id) ?? null),
            findFirst: (a) => sao(db.giaoDich.find(t => qua(t, a?.where)) ?? null),
            count: () => db.giaoDich.length,
        },
        kiotVietMap: {
            findMany: (a) => db.kvMap.filter(m => qua(m, a?.where)),
            findFirst: (a) => db.kvMap.find(m => qua(m, a?.where)) ?? null,
        },
        storeSettings: { findFirst: () => db.caiDat },
        user: { findUnique: () => ({ id: 'u1', name: 'Thu Ngân' }) },
        product: {
            findUnique: (a) => ({ id: a.where.id, name: `Hàng ${a.where.id}`, sku: String(a.where.id).toUpperCase(), stock: 10 + (db.ton[a.where.id] || 0), costPrice: db.giaVon[a.where.id] ?? 0 }),
            update: (a) => {
                const tang = Number(a.data?.stock?.increment ?? -(a.data?.stock?.decrement ?? 0)) || 0
                db.ton[a.where.id] = (db.ton[a.where.id] || 0) + tang
                return { id: a.where.id, sku: String(a.where.id).toUpperCase(), name: `Hàng ${a.where.id}`, stock: 10 + db.ton[a.where.id] }
            },
        },
        branch: { findFirst: () => null, findUnique: () => null },
        warehouse: { findFirst: () => ({ id: 'w1', type: 'main', isDefault: true }), create: () => ({ id: 'w1' }) },
        warehouseStock: { upsert: () => ({}), findUnique: () => null, update: () => ({}) },
        inventoryTransaction: { create: (a) => { db.theKho.push(a.data); return { id: `it${db.theKho.length}`, ...a.data } } },
        journalEntry: {
            create: (a) => {
                if (db.so.some(s => s.reference === a.data.reference)) throw Object.assign(new Error('Unique constraint failed on reference'), { code: 'P2002' })
                db.so.push(a.data)
                return { id: `je${db.so.length}` }
            },
            findFirst: (a) => db.so.find(s => qua(s, a?.where)) ?? null,
            findMany: (a) => db.so.filter(s => qua(s, a?.where)),
        },
        webhookEndpoint: { findMany: () => [] },
    }
    const prisma: any = new Proxy({}, {
        get: (_m, model: string) => {
            if (model === '$executeRawUnsafe') return async () => 0
            if (model === '$queryRawUnsafe') return async (sql: string) => /is_called/.test(sql) ? [{ is_called: true }] : [{ n: 7 }]
            if (model === '$transaction') return async (fn: any) => { db.goi.push('$transaction'); return typeof fn === 'function' ? fn(prisma) : Promise.all(fn) }
            if (model === 'then') return undefined
            return new Proxy({}, {
                get: (_f, fn: string) => async (a?: any) => {
                    const ten = `${model}.${fn}`
                    if (db.chen && !db.chen.daChay && db.chen.truoc === ten) { db.chen.daChay = true; db.chen.lam(db) }
                    db.goi.push(ten)
                    const f = mau[model]?.[fn]
                    return f ? f(a) : null
                },
            })
        },
    })
    return prisma
}

// ─── Gọi tuyến thật ──────────────────────────────────────────────────────────
const cacBuoc = (method: string, duong: string): Function[] =>
    (returnsRouter as any).stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []

const ADMIN = { userId: 'u1', email: 'a@b.c', role: 'admin', storeSchema: 'store_thu' }
const THU_NGAN_CN1 = { userId: 'u2', email: 'c@d.e', role: 'cashier', branchId: 'cn1', isMainBranch: false, storeSchema: 'store_thu' }

async function goi(db: CoSo, method: string, duong: string, o: { id?: string; body?: any; query?: any; user?: any } = {}) {
    const buoc = cacBuoc(method, duong)
    if (!buoc.length) throw new Error(`không thấy tuyến ${method.toUpperCase()} ${duong}`)
    const user = o.user || ADMIN
    const req: any = {
        params: { id: o.id }, body: o.body ?? {}, query: o.query ?? {}, headers: {}, method: method.toUpperCase(),
        originalUrl: `/api/returns${duong.replace(':id', String(o.id))}`, storePrisma: taoPrisma(db), user,
    }
    const res: any = { ma: 200, than: null as any, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    // bỏ authMiddleware (req.user gắn sẵn); không phải admin thì bỏ luôn requirePermission (nó tra quyền tuỳ biến trong CSDL thật)
    const chay = user.role === 'admin' ? buoc.slice(1) : buoc.slice(2)
    for (const b of chay) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }
    return { ma: res.ma as number, than: res.than as any }
}

// ─── Dữ liệu mẫu (giả, không phải số thật của cửa hàng nào) ──────────────────
const truoc = (ngay: number) => new Date(Date.now() - ngay * 86400_000)
let dem = 0
const phieuTra = (o: Hang = {}): Hang => {
    dem++
    const id = o.id || `r${dem}`
    return {
        id, code: `RT-${String(dem).padStart(4, '0')}`, originalInvoice: 'TRẢ NHANH', transactionId: null,
        customerName: 'Khách lẻ', customerPhone: null, status: 'pending', reason: 'Hàng lỗi', refundMethod: 'cash',
        refundAmount: 0, totalRefund: 200000, notes: null, staffName: null, branchId: null, channelId: null,
        processedAt: null, refundedAt: null, createdAt: truoc(1), updatedAt: truoc(1),
        items: [
            { id: `${id}-a`, returnOrderId: id, productId: 'p1', productName: 'Hàng tốt', sku: 'P1', quantity: 2, unitPrice: 60000, condition: 'new', returnReason: null, restocked: false, disposed: false },
            { id: `${id}-b`, returnOrderId: id, productId: 'p2', productName: 'Hàng vỡ', sku: 'P2', quantity: 1, unitPrice: 80000, condition: 'damaged', returnReason: null, restocked: false, disposed: false },
        ],
        ...o,
    }
}
const phieuQuay = (o: Hang = {}) => phieuTra({ status: 'completed', reason: 'Khách đổi ý', refundAmount: 200000, originalInvoice: 'HD-000123', transactionId: 't1', ...o })
const phieuKv = (o: Hang = {}) => phieuTra({ status: 'refunded', reason: LY_DO_TRA_KIOTVIET, code: `TH-GIA-${dem + 1}`, originalInvoice: 'HD-KV-GIA', ...o })
const phieuSan = (o: Hang = {}) => phieuTra({ code: `RTN-SH-GIA${dem + 1}`, refundMethod: 'platform_refund', originalInvoice: 'ONLINE-SPE-GIA', ...o })
const ref = (db: CoSo, r: string) => db.so.find(s => s.reference === r)
const daGhiGi = (db: CoSo) => db.goi.filter(g => /\.(create|update|updateMany|delete|deleteMany|upsert)$/.test(g) && !g.startsWith('warehouse.'))

async function main() {
    // ═══ A. Hàm thuần ═══════════════════════════════════════════════════════
    dung('nguồn: phiếu trả ở Giao dịch (completed) ⇒ quay', nguonPhieuTra(phieuQuay()) === 'quay')
    dung('nguồn: lý do «Nhập từ KiotViet» ⇒ kiotviet', nguonPhieuTra(phieuKv()) === 'kiotviet')
    dung('nguồn: mã RTN- / platform_refund / có channelId ⇒ san',
        nguonPhieuTra(phieuSan()) === 'san' && nguonPhieuTra(phieuTra({ channelId: 'kenh1' })) === 'san' && nguonPhieuTra(phieuTra({ code: 'RTN-TT-GIA', refundMethod: null })) === 'san')
    dung('nguồn: còn lại ⇒ nhap_tay', nguonPhieuTra(phieuTra()) === 'nhap_tay' && nguonPhieuTra(phieuTra({ refundMethod: null, status: 'refunded' })) === 'nhap_tay')

    // Bộ lọc nguồn CSDL chia ĐÚNG MỘT nguồn cho mọi dòng, kể cả refundMethod / channelId NULL (bẫy NOT bỏ dòng NULL)
    const mau = [
        phieuQuay(), phieuQuay({ refundMethod: null }), phieuKv(), phieuKv({ refundMethod: null }), phieuSan(),
        phieuSan({ refundMethod: null, channelId: 'kenh1', code: 'XX-GIA-1' }), phieuTra({ code: 'RTN-TT-GIA2', refundMethod: null }),
        phieuTra(), phieuTra({ refundMethod: null }), phieuTra({ status: 'rejected', refundMethod: 'bank_transfer' }),
        phieuTra({ status: 'completed', channelId: 'kenh2' }), phieuKv({ status: 'completed' }),
        phieuQuay({ status: 'cancelled' }), phieuTra({ status: 'cancelled' }), phieuSan({ status: 'cancelled', transactionId: 't1' }), phieuKv({ status: 'cancelled', transactionId: 't1' }),
        phieuQuay({ code: 'GG-0001' }), phieuQuay({ code: 'GG-0002', status: 'cancelled', refundMethod: null }),
    ]
    dung('nguồn: phiếu ở quầy đã huỷ vẫn là quay (nhận ra nhờ gắn phiếu bán), phiếu nhập tay đã huỷ vẫn là nhap_tay',
        nguonPhieuTra(phieuQuay({ status: 'cancelled' })) === 'quay' && nguonPhieuTra(phieuTra({ status: 'cancelled' })) === 'nhap_tay')
    const lech: any[] = []
    for (const r of mau) {
        const trung = MOI_NHOM_TRA.filter(n => qua(r, dieuKienNguonTra(n))), dungNhom = nhomPhieuTra(r.code, nguonPhieuTra(r))
        if (trung.length !== 1 || trung[0] !== dungNhom) lech.push({ code: r.code, refundMethod: r.refundMethod, trung, dung: dungNhom })
    }
    dung(`bộ lọc nguồn CSDL: ${mau.length} phiếu mẫu, mỗi phiếu khớp ĐÚNG một nhóm (phiếu giảm giá GG- đứng riêng)`, lech.length === 0, lech)
    dung('bộ lọc nhiều nguồn ?nguon=quay,san = OR của từng nguồn',
        mau.every(r => qua(r, dieuKienNguonTra('quay,san')) === (['quay', 'san'].includes(nhomPhieuTra(r.code, nguonPhieuTra(r))))))
    dung('nguồn lạ / rỗng ⇒ không lọc (null)', dieuKienNguonTra('xyz') === null && dieuKienNguonTra('') === null && dieuKienNguonTra(undefined) === null)

    const vTay = viecPhieuTra(phieuTra())
    dung('việc: phiếu nhập tay chờ ⇒ mọi nút', vTay.duyet && vTay.tu_choi && vTay.hoan_tien && vTay.nhap_kho && vTay.huy_hang && vTay.xoa, vTay)
    for (const [ten, r] of [['quay đã huỷ', phieuQuay({ status: 'cancelled' })], ['kiotviet', phieuKv({ status: 'pending' })], ['kiotviet đã hoàn', phieuKv()], ['san', phieuSan()], ['san đã hoàn', phieuSan({ status: 'refunded' })]] as const) {
        const v = viecPhieuTra(r)
        dung(`việc: phiếu ${ten} ⇒ KHÔNG nút nào`, Object.values(v).every(x => !x), v)
    }
    // 31/12/2026: phiếu lập ở Giao dịch / POS chỉ có một việc là huỷ cả phiếu (scripts/check-huy-phieu-tra)
    const vQuay = viecPhieuTra(phieuQuay())
    dung('việc: phiếu quay ⇒ chỉ có «Huỷ phiếu trả»', Object.entries(vQuay).every(([k, x]) => x === (k === 'huy_phieu')), vQuay)
    const daNhap = phieuTra({ items: [{ id: 'x1', productId: 'p1', productName: 'A', quantity: 1, unitPrice: 1, restocked: true, disposed: false }, { id: 'x2', productId: 'p2', productName: 'B', quantity: 1, unitPrice: 1, restocked: false, disposed: false }] })
    const vDaNhap = viecPhieuTra(daNhap)
    dung('việc: đã nhập kho một dòng ⇒ không Xoá, không Từ chối; vẫn nhập kho dòng còn lại', !vDaNhap.xoa && !vDaNhap.tu_choi && vDaNhap.nhap_kho && vDaNhap.hoan_tien, vDaNhap)
    const vXong = viecPhieuTra(phieuTra({ status: 'refunded' }))
    dung('việc: phiếu nhập tay đã hoàn ⇒ không Duyệt / Từ chối / Hoàn / Xoá, mà Huỷ phiếu', !vXong.duyet && !vXong.tu_choi && !vXong.hoan_tien && !vXong.xoa && vXong.nhap_kho && vXong.huy_phieu && !vTay.huy_phieu, vXong)
    // 03/12/2026: phiếu ĐÃ HUỶ cũng như từ chối — không nhập kho / huỷ hàng (bản trước chỉ loại 'rejected' ⇒ nút hiện, bấm 400)
    for (const st of ['rejected', 'cancelled']) {
        const v = viecPhieuTra(phieuTra({ status: st }))
        dung(`việc: phiếu nhập tay '${st}' ⇒ không Nhập kho, không Huỷ hàng`, !v.nhap_kho && !v.huy_hang, v)
    }

    const sch = UpdateReturnSchema.safeParse({ status: 'approved', notes: 'ok' })
    dung('lược đồ PUT giữ `status` (bản trước gọt mất ⇒ Duyệt không đổi gì)', sch.success && (sch as any).data.status === 'approved', sch)
    const sch2 = UpdateReturnSchema.safeParse({ notes: 'x' })
    dung('lược đồ PUT không tự chèn totalRefund = 0', sch2.success && !('totalRefund' in (sch2 as any).data && (sch2 as any).data.totalRefund !== undefined), sch2)

    const nguonKho = fs.readFileSync(path.join(__dirname, '../src/routes/inventory.ts'), 'utf8')
    dung("thẻ kho: dòng referenceType 'return' (SL dương) hiện «Trả hàng bán», không phải «Nhập kho»",
        /referenceType === 'return' && quantity >= 0\)\) \{\s*return \{ label: 'Trả hàng bán'/.test(nguonKho))

    // ═══ B. Danh sách ═══════════════════════════════════════════════════════
    {
        const kvBanCu = phieuTra({ reason: 'Khác', status: 'refunded' })   // phiếu KiotViet bản cũ: chỉ nhận ra qua bảng nối
        const db = taoCoSo({
            phieu: [phieuQuay(), phieuKv(), phieuSan(), phieuTra(), kvBanCu, phieuTra({ branchId: 'cn1' }), phieuTra({ branchId: 'cn2' })],
            kvMap: [{ entity: 'return', localId: kvBanCu.id }],
        })
        const a = await goi(db, 'get', '/')
        const nguonCua = (id: string) => a.than?.data?.find((r: any) => r.id === id)?.nguon
        dung('GET / ⇒ 200, mỗi phiếu kèm nguon / nhanNguon / viec / lyDoKhoa', a.ma === 200 && a.than.data.length === 7 && a.than.data.every((r: any) => r.nguon && r.nhanNguon && r.viec && 'lyDoKhoa' in r), a.than?.data?.[0])
        dung('GET / ⇒ phiếu KiotViet bản cũ (chỉ có trong bảng nối) vẫn nhận ra kiotviet + bị khoá', nguonCua(kvBanCu.id) === 'kiotviet' && !!a.than.data.find((r: any) => r.id === kvBanCu.id).lyDoKhoa)
        const b = await goi(db, 'get', '/', { query: { nguon: 'nhap_tay' } })
        dung('GET /?nguon=nhap_tay ⇒ chỉ phiếu nhập tay THẬT (bỏ phiếu KiotViet bản cũ dù lý do trông như nhập tay)',
            b.ma === 200 && b.than.data.length === 3 && b.than.data.every((r: any) => r.nguon === 'nhap_tay'), b.than?.data?.map((r: any) => [r.code, r.nguon]))
        const c = await goi(db, 'get', '/', { query: { limit: '2', page: '2' } })
        dung('GET /?limit=2&page=2 ⇒ phân trang (2 dòng, tổng 7, 4 trang)', c.than?.data?.length === 2 && c.than?.pagination?.total === 7 && c.than?.pagination?.totalPages === 4, c.than?.pagination)
        const d = await goi(db, 'get', '/', { user: THU_NGAN_CN1 })
        const maCn = d.than?.data?.map((r: any) => r.branchId ?? null)
        dung('thu ngân chi nhánh 1 ⇒ thấy phiếu cn1 + phiếu chung (không chi nhánh), KHÔNG thấy cn2', d.ma === 200 && maCn.includes('cn1') && maCn.includes(null) && !maCn.includes('cn2'), maCn)
        const e = await goi(db, 'post', '/:id/restock', { id: db.phieu.find(r => r.branchId === 'cn2')!.id, user: THU_NGAN_CN1 })
        dung('thu ngân chi nhánh 1 thao tác phiếu chi nhánh 2 ⇒ 404', e.ma === 404, e)
        const f = await goi(db, 'get', '/', { query: { search: 'hàng vỡ' } })
        dung('tìm theo tên hàng trong phiếu (không phân biệt hoa thường) ⇒ ra phiếu có dòng đó', f.ma === 200 && f.than.data.length === 7, f.than?.data?.length)
    }
    {
        // Ngày theo giờ VN: 30/11 17:30Z = 01/12 00:30 giờ VN
        const db = taoCoSo({
            phieu: [
                phieuTra({ code: 'RT-VN-1', createdAt: new Date('2026-11-30T17:30:00Z') }),
                phieuTra({ code: 'RT-VN-2', createdAt: new Date('2026-11-30T16:59:00Z') }),
            ],
        })
        const a = await goi(db, 'get', '/', { query: { startDate: '2026-12-01', endDate: '2026-12-01' } })
        dung('lọc ngày theo GIỜ VN: 00:30 ngày 01/12 (17:30Z hôm trước) VÀO, 23:59 ngày 30/11 RA', a.than?.data?.length === 1 && a.than.data[0].code === 'RT-VN-1', a.than?.data?.map((r: any) => r.code))
    }

    // ═══ C. Thống kê ════════════════════════════════════════════════════════
    {
        const db = taoCoSo({
            phieu: [
                phieuQuay({ totalRefund: 300000, refundAmount: 100000 }),        // trả ở Giao dịch: 200.000 trừ nợ + 100.000 tiền
                phieuTra({ status: 'refunded', totalRefund: 150000, refundAmount: 150000 }),
                phieuTra({ status: 'pending', totalRefund: 90000 }),
                phieuTra({ status: 'rejected', totalRefund: 70000, reason: 'Không hợp lệ' }),
                phieuSan({ status: 'pending', totalRefund: 50000 }),
                phieuTra({ status: 'refunded', totalRefund: 999000, refundAmount: 999000, createdAt: truoc(60) }),   // ngoài 30 ngày
            ],
        })
        const a = await goi(db, 'get', '/stats')
        const d = a.than?.data || {}
        dung('stats mặc định 30 ngày VN ⇒ bỏ phiếu 60 ngày trước (5 phiếu)', a.ma === 200 && d.total === 5 && !!d.khoang?.tu && !!d.khoang?.den, { total: d.total, khoang: d.khoang })
        dung('stats: giá trị đã xử lý GỒM phiếu trả ở Giao dịch (completed) = 450.000', d.totalRefund === 450000, d.totalRefund)
        dung('stats: tiền thật chi ra (refundAmount) = 250.000 — phần trừ nợ không tính là tiền ra', d.tienChiRa === 250000, d.tienChiRa)
        dung('stats: chờ xử lý = 2 phiếu / 140.000', d.choXuLy === 2 && d.pendingRefund === 140000, { choXuLy: d.choXuLy, pendingRefund: d.pendingRefund })
        const tn = Object.fromEntries((d.theoNguon || []).map((x: any) => [x.nguon, x]))
        dung('stats: theoNguon đủ 4 nguồn + giảm giá sau bán, đếm đúng (quay 1, nhập tay 2 hiệu lực, sàn 1 chờ)',
            d.theoNguon?.length === 5 && tn.giam_gia?.soPhieu === 0 && tn.quay?.soPhieu === 1 && tn.nhap_tay?.soPhieu === 2 && tn.san?.choXuLy === 1 && tn.kiotviet?.soPhieu === 0, d.theoNguon)
        dung('stats: lý do của phiếu bị từ chối không vào byReason', !(d.byReason || []).some((x: any) => x.reason === 'Không hợp lệ'), d.byReason)
        const b = await goi(db, 'get', '/stats', { query: { all: '1' } })
        dung('stats ?all=1 ⇒ mọi lúc (6 phiếu)', b.than?.data?.total === 6, b.than?.data?.total)
    }
    {
        // «Đã duyệt»: Shopee là đã hoàn xong, TikTok là mới nhận yêu cầu, phiếu nhập tay là chờ đưa tiền
        const db = taoCoSo({
            phieu: [
                phieuSan({ code: 'RTN-SH-1', status: 'approved', totalRefund: 80000, refundAmount: 80000 }), phieuSan({ code: 'RTN-SH-2', status: 'pending', totalRefund: 50000, refundAmount: 50000 }),
                phieuSan({ code: 'RTN-TT-3', status: 'approved', totalRefund: 60000, refundAmount: 60000 }), phieuSan({ code: 'RTN-TT-4', status: 'refunded', totalRefund: 40000, refundAmount: 40000 }),
                phieuSan({ code: 'RTN-SH-5', status: 'rejected', totalRefund: 7000 }), phieuTra({ code: 'RT-6', status: 'approved', totalRefund: 90000 }), phieuTra({ code: 'RT-7', status: 'processing', totalRefund: 1000 }),
                phieuQuay({ code: 'RT-8', totalRefund: 300000, refundAmount: 100000 }), phieuTra({ code: 'RT-9', status: 'exchanged', totalRefund: 20000, refundAmount: 0 }), phieuQuay({ code: 'RT-10', status: 'cancelled' }),
            ],
        })
        const ma = (x: any) => (x.than?.data || []).map((r: any) => r.code).sort().join(), hoi = (query: any) => goi(db, 'get', '/', { query })
        const [cho, xong, tuChoi, het, la, cu] = [await hoi({ nhom: 'cho' }), await hoi({ nhom: 'xong' }), await hoi({ nhom: 'tu_choi' }), await hoi({}), await hoi({ nhom: 'la' }), await hoi({ status: 'approved' })]
        dung('lọc «chờ xử lý»: có TikTok đã duyệt và phiếu nhập tay đã duyệt, không có Shopee đã duyệt', ma(cho) === 'RT-6,RT-7,RTN-SH-2,RTN-TT-3', ma(cho))
        dung('lọc «đã xong»: có Shopee đã duyệt', ma(xong) === 'RT-8,RT-9,RTN-SH-1,RTN-TT-4', ma(xong))
        dung('lọc «từ chối, huỷ»; ba nhóm cộng lại đủ mọi phiếu', ma(tuChoi) === 'RT-10,RTN-SH-5' && [cho, xong, tuChoi].reduce((s, x) => s + x.than.data.length, 0) === het.than.data.length, ma(tuChoi))
        dung('nhóm lạ ⇒ không lọc; ?status= của app cũ vẫn như trước', ma(la) === ma(het) && ma(cu) === 'RT-6,RTN-SH-1,RTN-TT-3', [ma(la), ma(cu)])
        dung('mỗi phiếu nói khách đã được hoàn chưa, khớp với bộ lọc', het.than.data.every((r: any) => r.daHoan === ma(xong).split(',').includes(r.code)), het.than.data.map((r: any) => [r.code, r.daHoan]))
        const d = (await goi(db, 'get', '/stats')).than.data, tn = Object.fromEntries(d.theoNguon.map((x: any) => [x.nguon, x.choXuLy]))
        dung('stats: chờ xử lý không đếm Shopee đã hoàn (4 phiếu, 201.000)', d.choXuLy === 4 && d.pendingRefund === 201000 && tn.san === 2 && tn.nhap_tay === 2, [d.choXuLy, d.pendingRefund, tn])
        dung('stats: đã hoàn 440.000, trong đó sàn hoàn 120.000', d.totalRefund === 440000 && d.tienSanHoan === 120000, [d.totalRefund, d.tienSanHoan])
        dung('stats: tiền cửa hàng chi chỉ gồm phiếu ở quầy, không gồm tiền sàn hoàn', d.tienChiRa === 100000, d.tienChiRa)
    }
    {
        const db = taoCoSo({
            phieu: [
                phieuTra({ status: 'refunded', totalRefund: 10000, createdAt: new Date('2026-11-10T18:30:00Z') }),   // 11/11 01:30 VN
                phieuTra({ status: 'refunded', totalRefund: 20000, createdAt: new Date('2026-10-31T17:30:00Z') }),   // 01/11 00:30 VN
                phieuTra({ status: 'refunded', totalRefund: 40000, createdAt: new Date('2026-11-30T17:30:00Z') }),   // 01/12 VN — ngoài kỳ
            ],
        })
        const a = await goi(db, 'get', '/stats', { query: { startDate: '2026-11-01', endDate: '2026-11-30' } })
        const tr = a.than?.data?.trend || []
        const ngay = (s: string) => tr.find((x: any) => x.date === s)
        dung('xu hướng theo NGÀY VN: đủ 30 ngày tháng 11, 01:30 sáng 11/11 VN rơi vào 11/11 (bản cũ cắt UTC ⇒ 10/11)',
            a.than?.data?.chiaTheo === 'ngay' && tr.length === 30 && ngay('2026-11-11')?.count === 1 && !ngay('2026-11-10')?.count && ngay('2026-11-01')?.count === 1 && a.than?.data?.total === 2,
            { chiaTheo: a.than?.data?.chiaTheo, soNgay: tr.length, total: a.than?.data?.total })
        dung('khoảng kỳ trả về đúng ngày VN', a.than?.data?.khoang?.tu === '2026-11-01' && a.than?.data?.khoang?.den === '2026-11-30', a.than?.data?.khoang)
    }
    {
        const db = taoCoSo({ phieu: [phieuTra({ status: 'refunded' }), phieuTra({ status: 'rejected' }), phieuTra({ status: 'cancelled' })], giaoDich: [{ id: 't1' }, { id: 't2' }] })
        const a = await goi(db, 'get', '/analytics')
        dung('analytics bỏ phiếu từ chối / huỷ', a.ma === 200 && a.than?.data?.totalReturns === 1, a.than?.data)
    }

    // ═══ D. Lập phiếu trả nhập tay (POST /) ═════════════════════════════════
    const than = (o: Hang = {}) => ({
        originalInvoice: 'TRẢ NHANH', customerName: 'Anh Ba', reason: 'Hàng lỗi', refundMethod: 'cash', totalRefund: 999999,
        items: [
            { productId: 'p1', productName: 'Hàng tốt', sku: 'P1', quantity: 2, unitPrice: 50000, condition: 'new' },
            { productId: 'p2', productName: 'Hàng vỡ', sku: 'P2', quantity: 1, unitPrice: 30000, condition: 'damaged' },
            { productName: 'Quà tặng kèm', quantity: 1, unitPrice: 0 },
        ],
        ...o,
    })
    {
        const db = taoCoSo({ giaoDich: [{ id: 't1', receiptNumber: 'HD-000123', status: 'completed', channel: 'direct', createdByName: 'Thu Ngân', branchId: null }] })
        const a = await goi(db, 'post', '/', { body: than({ originalInvoice: 'HD-000123' }) })
        dung('hoá đơn là phiếu bán TRONG Kengi ⇒ 409 TRA_THEO_PHIEU chỉ đường sang Giao dịch, KHÔNG lập phiếu',
            a.ma === 409 && a.than?.code === 'TRA_THEO_PHIEU' && a.than?.transactionId === 't1' && db.phieu.length === 0 && !daGhiGi(db).length, { a, ghi: daGhiGi(db) })
        const b = await goi(db, 'post', '/', { body: than({ originalInvoice: 'xyz', transactionId: 't1' }) })
        dung('gửi transactionId của phiếu Kengi ⇒ cũng 409 TRA_THEO_PHIEU', b.ma === 409 && b.than?.code === 'TRA_THEO_PHIEU', b)
    }
    {
        const db = taoCoSo({
            giaoDich: [
                { id: 'tkv', receiptNumber: 'HD-KV-01', status: 'completed', channel: 'direct', createdByName: 'Thu Ngân', branchId: null },
                { id: 'tsan', receiptNumber: 'ONLINE-SPE-GIA01', status: 'completed', channel: 'online', createdByName: null, branchId: null },
            ],
            kvMap: [{ entity: 'invoice', localId: 'tkv' }],
        })
        const a = await goi(db, 'post', '/', { body: than({ originalInvoice: 'HD-KV-01' }) })
        dung('hoá đơn đồng bộ KiotViet ⇒ 409 PHIEU_DONG_BO, không lập', a.ma === 409 && a.than?.code === 'PHIEU_DONG_BO' && db.phieu.length === 0, a)
        const b = await goi(db, 'post', '/', { body: than({ originalInvoice: 'ONLINE-SPE-GIA01' }) })
        dung('đơn sàn ⇒ 409 PHIEU_DONG_BO, không lập', b.ma === 409 && b.than?.code === 'PHIEU_DONG_BO' && db.phieu.length === 0, b)
    }
    {
        const db = taoCoSo()
        const a = await goi(db, 'post', '/', { body: than({ refundMethod: 'exchange' }) })
        const b = await goi(db, 'post', '/', { body: than({ refundMethod: 'store_credit' }) })
        dung('không hoá đơn Kengi + đổi hàng / trừ nợ ⇒ 400, không lập', a.ma === 400 && b.ma === 400 && db.phieu.length === 0, { a: a.than, b: b.than })
    }
    {
        const db = taoCoSo()
        const a = await goi(db, 'post', '/', { body: than() })
        const p = db.phieu[0]
        dung('TRẢ NHANH tiền mặt ⇒ 201, tiền hoàn TÍNH Ở MÁY CHỦ = 130.000 (bỏ số 999.999 trình duyệt gửi)',
            a.ma === 201 && p?.totalRefund === 130000 && p?.refundAmount === 130000 && p?.status === 'refunded' && a.than?.data?.nguon === 'nhap_tay', { ma: a.ma, p: p && { totalRefund: p.totalRefund, status: p.status } })
        dung('sổ: Nợ 5212 / Có 111 = 130.000 (RET-RT-0007), không giá vốn khi chưa nhập kho',
            ref(db, 'RET-RT-0007')?.amount === 130000 && ref(db, 'RET-RT-0007')?.creditAccount === '111' && !ref(db, 'RETCOGS-RT-0007'), db.so)
        dung('không lập phiếu bán RF- âm, không đụng nợ khách', !db.goi.some(g => g.startsWith('transaction.create') || g.startsWith('debtEntry') || g.startsWith('customer.')), db.goi)
        dung('chưa bật tự nhập kho ⇒ không cộng tồn', !Object.keys(db.ton).length && !db.theKho.length, { ton: db.ton })
    }
    {
        const db = taoCoSo({ caiDat: { autoRestockOnReturn: true } })
        const a = await goi(db, 'post', '/', { body: than({ refundMethod: 'bank_transfer' }) })
        const p = db.phieu[0]
        dung('bật tự nhập kho ⇒ chỉ nhập dòng còn tốt (p1 +2); hàng vỡ + dòng không mã KHÔNG nhập',
            a.ma === 201 && db.ton.p1 === 2 && !db.ton.p2 && p.items.filter((i: any) => i.restocked).map((i: any) => i.productId).join() === 'p1', { ton: db.ton, items: p?.items })
        dung("thẻ kho: một dòng 'sale_return' +2 cho p1", db.theKho.length === 1 && db.theKho[0].referenceType === 'sale_return' && db.theKho[0].quantity === 2 && db.theKho[0].productId === 'p1', db.theKho)
        dung('sổ chuyển khoản: Có 112; giá vốn nhập lại Nợ 156 / Có 632 = 2 × 40.000',
            ref(db, 'RET-RT-0007')?.creditAccount === '112' && ref(db, 'RETCOGS-RT-0007')?.amount === 80000 && ref(db, 'RETCOGS-RT-0007')?.debitAccount === '156', db.so)
        dung('lập phiếu + cộng kho trong MỘT giao dịch CSDL', db.goi.indexOf('$transaction') >= 0 && db.goi.indexOf('$transaction') < db.goi.indexOf('product.update'), db.goi)
    }

    // ═══ E. PUT /:id ════════════════════════════════════════════════════════
    {
        const p = phieuTra()
        const db = taoCoSo({ phieu: [p] })
        const a = await goi(db, 'put', '/:id', { id: p.id, body: { status: 'approved' } })
        dung('Duyệt phiếu nhập tay ⇒ 200 và trạng thái ĐỔI THẬT (bản trước báo thành công mà không đổi)', a.ma === 200 && db.phieu[0].status === 'approved' && a.than?.data?.status === 'approved', { ma: a.ma, st: db.phieu[0].status })
        const b = await goi(db, 'put', '/:id', { id: p.id, body: { status: 'refunded' } })
        dung('đặt tay "refunded" ⇒ 400 (phải bấm Hoàn tiền để ghi sổ)', b.ma === 400 && db.phieu[0].status === 'approved', b.than)
        const c = await goi(db, 'put', '/:id', { id: p.id, body: { status: 'exchanged' } })
        dung('đặt tay "exchanged" ⇒ 400', c.ma === 400, c.than)
    }
    {
        const p = phieuTra()
        const db = taoCoSo({ phieu: [p] })
        const a = await goi(db, 'put', '/:id', { id: p.id, body: { status: 'processing' } })
        dung('chờ → đang xử lý (bỏ qua bước duyệt) ⇒ 400', a.ma === 400 && db.phieu[0].status === 'pending', a.than)
    }
    {
        const q = phieuQuay()
        const db = taoCoSo({ phieu: [q] })
        const a = await goi(db, 'put', '/:id', { id: q.id, body: { status: 'rejected' } })
        dung('đổi trạng thái phiếu trả ở Giao dịch ⇒ 409 PHIEU_TRA_KHOA, không đổi', a.ma === 409 && a.than?.code === 'PHIEU_TRA_KHOA' && db.phieu[0].status === 'completed', a.than)
        const b = await goi(db, 'put', '/:id', { id: q.id, body: { notes: 'Khách gọi lại' } })
        dung('ghi chú trên phiếu khoá vẫn sửa được', b.ma === 200 && db.phieu[0].notes === 'Khách gọi lại', b.than)
    }
    {
        const p = phieuTra()
        const db = taoCoSo({ phieu: [p], chen: { truoc: 'returnOrder.updateMany', lam: d => { d.phieu[0].status = 'rejected' } } })
        const a = await goi(db, 'put', '/:id', { id: p.id, body: { status: 'approved' } })
        dung('hai người cùng bấm: người kia vừa Từ chối ⇒ Duyệt 409, giữ "rejected"', a.ma === 409 && db.phieu[0].status === 'rejected', { ma: a.ma, st: db.phieu[0].status })
    }
    {
        const p = phieuTra()
        p.items[0].restocked = true
        const db = taoCoSo({ phieu: [p] })
        const a = await goi(db, 'put', '/:id', { id: p.id, body: { status: 'rejected' } })
        dung('đã nhập kho rồi mới Từ chối ⇒ 409 (hàng đã ở lại cửa hàng)', a.ma === 409 && db.phieu[0].status === 'pending', a.than)
    }
    {
        const p = phieuTra({ status: 'refunded' })
        const db = taoCoSo({ phieu: [p] })
        const a = await goi(db, 'put', '/:id', { id: p.id, body: { refundMethod: 'bank_transfer' } })
        dung('đổi cách hoàn trên phiếu đã hoàn ⇒ 400', a.ma === 400 && db.phieu[0].refundMethod === 'cash', a.than)
    }

    // ═══ F. Hoàn tiền ═══════════════════════════════════════════════════════
    {
        const p = phieuTra({ status: 'approved', totalRefund: 200000 })
        const db = taoCoSo({ phieu: [p] })
        const a = await goi(db, 'post', '/:id/process-refund', { id: p.id, body: {} })
        dung('hoàn tiền phiếu nhập tay ⇒ 200, refunded, refundAmount 200.000', a.ma === 200 && db.phieu[0].status === 'refunded' && db.phieu[0].refundAmount === 200000, { ma: a.ma, p: db.phieu[0] })
        dung('hoàn tiền: CHỈ ghi sổ Nợ 5212 / Có 111 — không lập phiếu RF- âm, không trừ nợ khách',
            ref(db, `RET-${p.code}`)?.amount === 200000 && ref(db, `RET-${p.code}`)?.debitAccount === '5212' && !db.goi.some(g => g.startsWith('transaction.') || g.startsWith('debtEntry') || g.startsWith('customer.')), { so: db.so, goi: db.goi })
        const b = await goi(db, 'post', '/:id/process-refund', { id: p.id, body: {} })
        dung('bấm Hoàn tiền lần hai ⇒ 400, sổ vẫn MỘT bút toán', b.ma === 400 && db.so.length === 1, { ma: b.ma, so: db.so.length })
    }
    {
        const p = phieuTra({ totalRefund: 200000 })
        const db = taoCoSo({ phieu: [p] })
        const a = await goi(db, 'post', '/:id/process-refund', { id: p.id, body: { refundAmount: 250000 } })
        dung('hoàn nhiều hơn giá trị hàng trả ⇒ 400, không ghi', a.ma === 400 && db.phieu[0].status === 'pending' && !db.so.length, a.than)
        const b = await goi(db, 'post', '/:id/process-refund', { id: p.id, body: { refundAmount: 150000, refundMethod: 'bank_transfer' } })
        dung('hoàn một phần 150.000 chuyển khoản ⇒ refundAmount 150.000, sổ Có 112 = 150.000',
            b.ma === 200 && db.phieu[0].refundAmount === 150000 && ref(db, `RET-${p.code}`)?.amount === 150000 && ref(db, `RET-${p.code}`)?.creditAccount === '112', { p: db.phieu[0], so: db.so })
    }
    {
        const p = phieuTra()
        const db = taoCoSo({ phieu: [p] })
        const a = await goi(db, 'post', '/:id/process-refund', { id: p.id, body: { refundMethod: 'exchange' } })
        dung('đổi hàng ⇒ exchanged, tiền 0, KHÔNG ghi sổ tiền', a.ma === 200 && db.phieu[0].status === 'exchanged' && db.phieu[0].refundAmount === 0 && !db.so.length, { p: db.phieu[0], so: db.so })
    }
    for (const [ten, r] of [['sàn', phieuSan()], ['KiotViet', phieuKv({ status: 'pending' })], ['Giao dịch', phieuQuay()]] as const) {
        const db = taoCoSo({ phieu: [r] })
        const a = await goi(db, 'post', '/:id/process-refund', { id: r.id, body: {} })
        dung(`hoàn tiền phiếu ${ten} ⇒ 409 PHIEU_TRA_KHOA, không ghi gì`, a.ma === 409 && a.than?.code === 'PHIEU_TRA_KHOA' && !db.so.length && db.phieu[0].status === r.status, { ma: a.ma, so: db.so.length })
    }
    {
        const p = phieuTra()
        const db = taoCoSo({ phieu: [p], chen: { truoc: 'returnOrder.updateMany', lam: d => { d.phieu[0].status = 'refunded' } } })
        const a = await goi(db, 'post', '/:id/process-refund', { id: p.id, body: {} })
        dung('hai người cùng bấm Hoàn tiền ⇒ người sau 409, không ghi sổ lần hai', a.ma === 409 && !db.so.length, { ma: a.ma, so: db.so })
    }

    // ═══ G. Nhập kho ════════════════════════════════════════════════════════
    {
        const p = phieuTra({ status: 'refunded' })
        const db = taoCoSo({ phieu: [p] })
        const a = await goi(db, 'post', '/:id/restock', { id: p.id, body: {} })
        dung('nhập kho mặc định ⇒ chỉ dòng còn tốt (p1 +2), hàng vỡ để lại', a.ma === 200 && a.than?.data?.restocked === 1 && db.ton.p1 === 2 && !db.ton.p2, { than: a.than, ton: db.ton })
        dung("nhập kho ⇒ thẻ kho 'sale_return' + sổ Nợ 156 / Có 632 = 80.000 khoá theo DÒNG",
            db.theKho.length === 1 && db.theKho[0].referenceType === 'sale_return' && ref(db, `RETCOGS-${p.code}-${p.id}-a`)?.amount === 80000 && ref(db, `RETCOGS-${p.code}-${p.id}-a`)?.creditAccount === '632', { theKho: db.theKho, so: db.so })
        const b = await goi(db, 'post', '/:id/restock', { id: p.id, body: {} })
        dung('bấm Nhập kho lần hai ⇒ 0 dòng, kho KHÔNG cộng đúp, sổ không thêm', b.ma === 200 && b.than?.data?.restocked === 0 && db.ton.p1 === 2 && db.so.length === 1, { than: b.than, ton: db.ton })
        const c = await goi(db, 'post', '/:id/restock', { id: p.id, body: { itemIds: [`${p.id}-b`] } })
        dung('chọn đích danh dòng hàng vỡ ⇒ nhập được (người dùng quyết)', c.than?.data?.restocked === 1 && db.ton.p2 === 1, { than: c.than, ton: db.ton })
    }
    {
        const p = phieuTra()
        const db = taoCoSo({ phieu: [p], chen: { truoc: 'returnItem.updateMany', lam: d => { d.phieu[0].items[0].restocked = true } } })
        const a = await goi(db, 'post', '/:id/restock', { id: p.id, body: {} })
        dung('hai người cùng bấm Nhập kho ⇒ người sau giành hụt dòng, KHÔNG cộng kho lần hai', a.ma === 200 && a.than?.data?.restocked === 0 && !db.ton.p1 && !db.theKho.length && !db.so.length, { than: a.than, ton: db.ton })
    }
    for (const [ten, r] of [['KiotViet', phieuKv()], ['sàn', phieuSan()], ['Giao dịch', phieuQuay()]] as const) {
        const db = taoCoSo({ phieu: [r] })
        const a = await goi(db, 'post', '/:id/restock', { id: r.id, body: {} })
        dung(`nhập kho phiếu ${ten} ⇒ 409 (bản trước cộng kho hai lần)`, a.ma === 409 && !Object.keys(db.ton).length && !db.theKho.length, { ma: a.ma, ton: db.ton })
    }
    {
        const p = phieuTra({ status: 'rejected' })
        const db = taoCoSo({ phieu: [p] })
        const a = await goi(db, 'post', '/:id/restock', { id: p.id, body: {} })
        dung('nhập kho phiếu đã từ chối ⇒ 400', a.ma === 400 && !Object.keys(db.ton).length, a.than)
    }

    // ═══ H. Huỷ hàng ════════════════════════════════════════════════════════
    {
        const p = phieuTra()
        const db = taoCoSo({ phieu: [p] })
        const a = await goi(db, 'post', '/:id/dispose', { id: p.id, body: { reason: 'Vỡ nát' } })
        dung('huỷ hàng mặc định ⇒ dòng hư hỏng, giá trị theo GIÁ VỐN (1 × 25.000)', a.ma === 200 && a.than?.data?.disposed === 1 && a.than?.data?.giaTriHuy === 25000 && db.phieu[0].items[1].disposed === true, a.than)
        /* Dòng 'dispose' +SL theo MÃ PHIẾU TRẢ là DẤU (tồn không đổi): bộ cộng kho khi sàn hoàn tiền (services/daoPhieuDonHoanTien)
         * cộng thẻ kho phiếu bán + phiếu trả của đơn — bỏ dấu này là món đã huỷ bị cộng vào tồn bán được. */
        dung('huỷ hàng ⇒ KHÔNG đổi tồn; thẻ kho có đúng MỘT dấu dispose +SL theo mã phiếu trả',
            !Object.keys(db.ton).length && db.theKho.length === 1 && db.theKho[0].type === 'dispose' && db.theKho[0].quantity === 1
            && db.theKho[0].referenceId === p.code && db.theKho[0].productId === 'p2', { ton: db.ton, theKho: db.theKho })
        dung('huỷ hàng ⇒ ghi dấu vào ghi chú phiếu (ai, lúc nào, món gì, vì sao)', /\[Huỷ hàng trả .*Thu Ngân: Hàng vỡ ×1: Vỡ nát\]/.test(db.phieu[0].notes || ''), db.phieu[0].notes)
        const b = await goi(db, 'post', '/:id/dispose', { id: p.id, body: {} })
        dung('huỷ lần hai ⇒ 0 dòng', b.than?.data?.disposed === 0, b.than)
    }
    {
        const p = phieuTra()
        p.items[0].restocked = true
        const db = taoCoSo({ phieu: [p] })
        const a = await goi(db, 'post', '/:id/dispose', { id: p.id, body: { itemIds: [`${p.id}-a`, `${p.id}-b`] } })
        dung('chọn huỷ cả dòng đã nhập kho ⇒ bỏ qua dòng đó, báo boQuaViDaNhapKho = 1', a.than?.data?.disposed === 1 && a.than?.data?.boQuaViDaNhapKho === 1 && db.phieu[0].items[0].disposed === false, a.than)
    }
    {
        const r = phieuSan()
        const db = taoCoSo({ phieu: [r] })
        const a = await goi(db, 'post', '/:id/dispose', { id: r.id, body: {} })
        dung('huỷ hàng phiếu sàn ⇒ 409 (xử lý ở Bán hàng online › kho hư hỏng)', a.ma === 409 && !db.phieu[0].items.some((i: any) => i.disposed), a.than)
    }
    for (const st of ['rejected', 'cancelled']) {
        // 03/12/2026: bản trước KHÔNG chặn ⇒ ghi dấu 'dispose' theo mã phiếu trả cho hàng chưa từng nhận
        const p = phieuTra({ status: st })
        const db = taoCoSo({ phieu: [p] })
        const a = await goi(db, 'post', '/:id/dispose', { id: p.id, body: {} })
        dung(`huỷ hàng phiếu '${st}' ⇒ 400, không dòng nào disposed, không dấu thẻ kho`, a.ma === 400 && !db.phieu[0].items.some((i: any) => i.disposed) && !db.theKho.length, { ma: a.ma, than: a.than })
    }

    // ═══ I. Xoá ═════════════════════════════════════════════════════════════
    {
        const p = phieuTra()
        const db = taoCoSo({ phieu: [p] })
        const a = await goi(db, 'delete', '/:id', { id: p.id })
        dung('xoá phiếu nhập tay chờ, chưa đụng gì ⇒ 200, phiếu mất', a.ma === 200 && db.phieu.length === 0, a.than)
    }
    {
        const ds = [
            ['đã hoàn tiền', phieuTra({ status: 'refunded' })],
            ['đã duyệt', phieuTra({ status: 'approved' })],
            ['phiếu Giao dịch', phieuQuay()],
            ['phiếu KiotViet', phieuKv({ status: 'pending' })],
        ] as const
        for (const [ten, r] of ds) {
            const db = taoCoSo({ phieu: [r] })
            const a = await goi(db, 'delete', '/:id', { id: r.id })
            dung(`xoá ${ten} ⇒ 409, phiếu còn nguyên`, a.ma === 409 && db.phieu.length === 1, a.than)
        }
        const p = phieuTra()
        p.items[0].restocked = true
        const db = taoCoSo({ phieu: [p] })
        const a = await goi(db, 'delete', '/:id', { id: p.id })
        dung('xoá phiếu đã nhập kho một dòng ⇒ 409 (bản trước xoá cứng, kho thừa vĩnh viễn)', a.ma === 409 && db.phieu.length === 1, a.than)
        const q = phieuTra({ status: 'rejected' })
        const db2 = taoCoSo({ phieu: [q], so: [{ reference: `RETCOGS-${q.code}-${q.id}-a`, amount: 1 }] })
        const b = await goi(db2, 'delete', '/:id', { id: q.id })
        dung('xoá phiếu đã có bút toán (kể cả khoá theo dòng) ⇒ 409', b.ma === 409 && db2.phieu.length === 1, b.than)
        const r = phieuTra()
        const db3 = taoCoSo({ phieu: [r], chen: { truoc: 'returnOrder.deleteMany', lam: d => { d.phieu[0].status = 'refunded' } } })
        const c = await goi(db3, 'delete', '/:id', { id: r.id })
        dung('người khác vừa hoàn tiền lúc đang xoá ⇒ 409, phiếu còn', c.ma === 409 && db3.phieu.length === 1, c.than)
    }

    console.log(`\n${tong - loi}/${tong} ca đúng`)
    if (loi) { console.error(`✗ ${loi} ca SAI`); process.exit(1) }
}

main().catch(e => { console.error(e); process.exit(1) })
