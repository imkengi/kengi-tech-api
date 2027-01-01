/**
 * Bộ soát CẬP NHẬT PHIẾU — POST /api/transactions có revisionOfId + POST /api/transactions/:id/revise (10/11/2026).
 *   npx tsx scripts/check-cap-nhat-phieu.ts
 *
 * "Cập nhật" phiếu trên web = HUỶ phiếu gốc + bán phiếu mới "<gốc>.N". Từ 13/08/2026 việc huỷ phiếu gốc nằm trong POST
 * (hoàn kho, trả doanh số khách) nhưng thiếu ba thứ mà nút Huỷ (PUT /:id/void) có:
 *   - KHÔNG đảo bút toán phiếu gốc ⇒ sổ ghi doanh thu HAI LẦN (đo prod 10/11: HUTI 1 phiếu 2.446.380đ, KENGIONLINE 5 phiếu);
 *   - KHÔNG xoá nợ còn treo của phiếu gốc ghi nợ ⇒ phiếu mới ghi nợ lại ⇒ khách nợ hai lần;
 *   - KHÔNG chặn phiếu đã trả hàng ⇒ hoàn kho toàn bộ lần nữa phần đã trả.
 * Thêm: bấm hai lần ⇒ lần hai lập phiếu .2 như đơn bán MỚI (không hoàn kho) ⇒ bán trùng; /:id/revise (web gọi sau khi
 * bán) gặp phiếu gốc 'voided' là 400 ⇒ không nối revisionOfId, bảo hành ở lại phiếu đã huỷ; không chặn chéo chi nhánh.
 *
 * 28/12/2026: đang sửa phiếu thì khách trả nợ ở máy khác ⇒ lưu theo số cũ là mất khoản vừa thu. Máy bán gửi `phieuGocThay` (số đã thu +
 * trạng thái nó đang thấy); lệch — kể cả lệch ngay trước lúc giành phiếu gốc — ⇒ 409 PHIEU_GOC_DA_DOI, không ghi gì.
 *
 * 28/12/2026: khách trả nợ bằng «Thu nợ» theo khách thì nợ khách giảm mà phiếu vẫn ghi còn nợ ⇒ cập nhật phiếu đó phải giữ nguyên khoản đã trả,
 * ở lại đúng người đã trả. Mục 9 chạy cả chuỗi bán → thu nợ → cập nhật, so nợ khách, sổ nợ, TK 131 và Dòng Tiền. Mục 10 tới 12: cùng luật đó
 * (lib/noCuaPhieu.ts) cho nút Huỷ, Trả hàng, thu tiền trên chính phiếu, giảm giá sau bán; số dư do KiotViet, MISA đặt lại thì chỉ trừ tới 0. Mục 15: nhập Excel
 * khách hàng, nhà cung cấp không được tự đưa nợ về 0. Mục 16: bảo hành, đơn giao theo sang phiếu mới ngay lúc lưu, tiền thu hộ đi theo.
 *
 * Không DB: chạy requirePermission + validate + handler THẬT với storePrisma giả (bỏ authMiddleware, gắn sẵn req.user).
 */
import transactionsRouter from '../src/routes/transactions'
import shippingRouter from '../src/routes/shipping'
import debtsRouter from '../src/routes/debts'
import customersRouter from '../src/routes/customers'
import { thuNoKhach, huyPhieuThu } from '../src/lib/thuNoKhach'
import { docDongTien } from '../src/lib/dongTien'
import { ngayVN } from '../src/lib/vnTime'
import importDataRouter from '../src/routes/importData'
import * as XLSX from 'xlsx'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}

const cacBuoc = (router: any, method: string, duong: string): Function[] =>
    router.stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []

type Ghi = { ten: string; a: any }

/** lib/theoPhieuSua.ts hỏi bảng bảo hành, bảng đơn giao đã có cột nối phiếu chưa */
const coBang = (sql: string) => (sql.includes('to_regclass') ? [{ bang: 'Warranty' }, { bang: 'ShippingOrder' }] : [])

/** `where` của Prisma, so thật như Postgres. Phép chưa khai ở đây ⇒ ném lỗi, không đoán. */
const PHEP: Record<string, (x: any, y: any) => boolean> = {
    equals: (x, y) => x === y, not: (x, y) => x !== y, in: (x, y) => y.includes(x), notIn: (x, y) => !y.includes(x),
    startsWith: (x, y) => String(x ?? '').startsWith(y), contains: (x, y) => String(x ?? '').includes(y),
    gt: (x, y) => x !== null && x > y, gte: (x, y) => x !== null && x >= y, lt: (x, y) => x !== null && x < y, lte: (x, y) => x !== null && x <= y,
}
const khopWhere = (p: any, where: any): boolean => Object.entries(where || {}).every(([k, v]: [string, any]) => {
    if (k === 'OR') return v.some((w: any) => khopWhere(p, w))
    if (k === 'AND') return [v].flat().every((w: any) => khopWhere(p, w))
    if (k === 'NOT') return ![v].flat().some((w: any) => khopWhere(p, w))
    const x = p?.[k] ?? null
    if (v === null || typeof v !== 'object') return v === undefined || x === v
    return Object.entries(v).every(([phep, y]) => PHEP[phep](x, y))
})

/** `goc` = phiếu gốc (findUnique trả về); `huyDuoc` = updateMany giành quyền huỷ có được không (false = máy khác vừa huỷ);
 *  `gocLucGianh` = phiếu gốc đã đổi SAU lúc đọc, ngay trước lúc giành; `docGocHong` = đọc phiếu gốc hỏng. */
function taoPrismaGia(goc: any, o: { huyDuoc?: boolean; traTruoc?: any; khach?: any; butToanGoc?: any[]; phieuMoi?: any; daThuSauGianh?: number; gocLucGianh?: any; docGocHong?: boolean } = {}) {
    const ghi: Ghi[] = []
    const SP = { id: 'p1', name: 'Hàng A', sku: 'A1', productType: 'goods', stock: 10, baseUnit: 'Cái', costPrice: 50000, unitConversions: [] }
    const ham: Record<string, Record<string, (a?: any) => any>> = {
        user: { findUnique: () => ({ id: 'u1', name: 'Thu Ngân', permissions: '[]' }), findFirst: () => null },
        transaction: {
            findUnique: (a: any) => {
                // /revise tra phiếu MỚI theo id; đọc lại số đã thu sau khi giành (một lần thu nợ xen vào) ⇒ daThuSauGianh
                if (a?.where?.id === 't-moi' && 'phieuMoi' in o) return o.phieuMoi
                if (a?.select?.amountReceived && Object.keys(a.select).length === 1 && o.daThuSauGianh !== undefined) return { amountReceived: o.daThuSauGianh }
                if (a?.select?.status && o.gocLucGianh) return o.gocLucGianh
                if (o.docGocHong) throw new Error('CSDL chập chờn')
                return goc
            },
            count: () => 0,
            create: (a: any) => ({ id: 't-moi', ...a.data, items: (a.data.items?.create || []).map((i: any) => ({ ...i, product: { costPrice: 50000 } })), payments: a.data.payments?.create || [], createdAt: new Date() }),
            updateMany: (a: any) => ({ count: o.huyDuoc !== false && khopWhere(o.gocLucGianh || goc, a.where) ? 1 : 0 }),
            update: (a: any) => ({ ...goc, ...a.data }),
        },
        product: {
            findMany: () => [SP],
            update: () => ({ ...SP, stock: 9 }),
            updateMany: () => ({ count: 1 }),
            findUnique: () => ({ stock: 10, costPrice: 50000 }),
        },
        storeSettings: { findFirst: () => ({ allowNegativeStock: true, autoCreateJournalEntries: false }) },
        branch: { findFirst: () => null, findUnique: () => null },
        warehouse: { findFirst: () => ({ id: 'w1', type: 'main', isDefault: true, branchId: null }), findUnique: () => null, create: () => ({ id: 'w1' }) },
        warehouseStock: { upsert: () => ({}), findUnique: () => null, update: () => ({}), updateMany: () => ({ count: 1 }) },
        inventoryTransaction: { create: () => ({}) },
        returnOrder: { findFirst: () => o.traTruoc || null, findMany: () => [], updateMany: () => ({ count: 0 }) },
        customer: {
            findUnique: () => (o.khach ? { ...o.khach } : null),
            update: (a: any) => {
                if (o.khach && a.data?.debt) o.khach.debt += (a.data.debt.increment || 0) - (a.data.debt.decrement || 0)
                return { ...(o.khach || {}), ...a.data, debt: o.khach?.debt ?? 0 }
            },
            updateMany: () => ({ count: 1 }),
        },
        debtEntry: { create: () => ({}) },
        journalEntry: { findMany: () => o.butToanGoc || [], create: () => ({}) },
        warranty: { updateMany: () => ({ count: 2 }) },
        shippingOrder: { updateMany: () => ({ count: 1 }) },
        auditLog: { create: () => ({}) },
        webhookEndpoint: { findMany: () => [] },
    }
    const moHinh = (ten: string) => new Proxy({}, {
        get: (_f, fn: string) => async (a?: any) => {
            ghi.push({ ten: `${ten}.${fn}`, a })
            const f = ham[ten]?.[fn]
            return f ? f(a) : null
        },
    })
    const prisma: any = new Proxy({}, {
        get: (_m, model: string) => {
            if (model === 'then') return undefined
            if (model === '$executeRawUnsafe') return async () => 0
            if (model === '$queryRawUnsafe' || model === '$queryRaw') return async (sql: any) => coBang(String(sql))
            if (model === '$transaction') return async (fn: any) => {
                ghi.push({ ten: '$transaction', a: null })
                const tx = new Proxy({}, { get: (_t, m: string) => (m === 'then' ? undefined : m === '$queryRawUnsafe' ? async (sql: string) => coBang(sql) : moHinh(m)) })
                try { return await fn(tx) } catch (e) { ghi.push({ ten: 'LÙI', a: null }); throw e }
            }
            return moHinh(model)
        },
    })
    return { prisma, ghi }
}

async function goi(method: 'post' | 'put', duong: string, body: any, goc: any, o: Parameters<typeof taoPrismaGia>[1] = {}, user: any = {}) {
    if (duong === '/:id/revise' && !('phieuMoi' in o)) o = { ...o, phieuMoi: phieuMoiGia() }
    const { prisma, ghi } = taoPrismaGia(goc, o)
    const res = await chayRoute(prisma, method, duong, body, goc?.id, user)
    const co = (ten: string, loc?: (a: any) => boolean) => ghi.some((g) => g.ten === ten && (!loc || loc(g.a)))
    return { ma: res.ma, than: res.than, ghi, co, ten: ghi.map((g) => g.ten) }
}

async function chayRoute(prisma: any, method: 'post' | 'put' | 'delete', duong: string, body: any, id?: string, user: any = {}, router: any = transactionsRouter): Promise<{ ma: number; than: any }> {
    const buoc = cacBuoc(router, method, duong)
    const req: any = {
        params: { id, ma: id }, headers: {}, method: 'POST', originalUrl: '/api/transactions', body,
        storePrisma: prisma, user: { userId: 'u1', email: 'a@b.c', role: 'admin', storeSchema: 'store_thu', ...user },
    }
    const res: any = { ma: 200, than: null as any, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }
    // đảo bút toán chạy post-commit có await trong handler; webhook/emit chạy nền — chờ một nhịp cho chắc
    await new Promise((r) => setTimeout(r, 20))
    return res
}

/** Sổ của một cửa hàng nằm trong bộ nhớ: phiếu, khách, sổ nợ, phiếu thu, bút toán ghi được và đọc lại được (mục 9); phần còn lại dùng prisma giả ở trên. */
function soTrongBoNho() {
    let dem = 0
    const bang = (macDinh: any = {}, khoa?: string) => {
        const ds: any[] = []
        /** Đủ `where`, xếp theo `orderBy` như Postgres; bằng nhau thì giữ thứ tự ghi */
        const loc = (a: any) => {
            const khoa = [a?.orderBy ?? []].flat().flatMap((o: any) => Object.entries(o)) as [string, any][]
            const truoc = (x: any, y: any) => { for (const [k, chieu] of khoa) if (x[k] < y[k] || x[k] > y[k]) return x[k] < y[k] === (chieu !== 'desc') ? -1 : 1; return 0 }
            return ds.filter((d) => khopWhere(d, a?.where)).sort(truoc)
        }
        const ghi = (d: any, data: any) => {
            for (const [k, v] of Object.entries(data) as [string, any][]) {
                const cong = v?.increment !== undefined || v?.decrement !== undefined
                d[k] = cong ? (d[k] || 0) + (v.increment || 0) - (v.decrement || 0) : v
            }
            return { ...d }
        }
        return {
            ds,
            create: async ({ data }: any) => {
                if (khoa && ds.some((d) => d[khoa] === data[khoa])) throw Object.assign(new Error('trùng khoá'), { code: 'P2002' })
                const d = { id: `x${++dem}`, createdAt: new Date(), ...macDinh, ...data }
                ds.push(d)
                return { ...d }
            },
            findUnique: async (a: any) => { const d = loc(a)[0]; return d ? { ...d } : null },
            findFirst: async (a: any) => { const d = loc(a)[0]; return d ? { ...d } : null },
            findMany: async (a: any) => loc(a).map((d) => ({ ...d })),
            count: async (a: any) => loc(a).length,
            update: async (a: any) => ghi(loc(a)[0], a.data),
            updateMany: async (a: any) => { const x = loc(a); x.forEach((d) => ghi(d, a.data)); return { count: x.length } },
            delete: async (a: any) => ds.splice(ds.indexOf(loc(a)[0]), 1)[0],
            aggregate: async (a: any) => ({
                _count: { _all: loc(a).length },
                _sum: Object.fromEntries(Object.keys(a._sum || {}).map((k) => [k, loc(a).reduce((s, d) => s + (d[k] || 0), 0)])),
            }),
        }
    }
    const phieu = bang({ returnedAt: null, transactionDate: null, notes: null, createdByName: null }, 'receiptNumber')
    const phieuTra = bang({}, 'code')
    const b = {
        transaction: {
            ...phieu,
            create: ({ data }: any) => phieu.create({
                data: {
                    ...data,
                    items: data.items.create.map((i: any) => ({ id: `x${++dem}`, ...i, product: { costPrice: 50000 } })),
                    payments: data.payments.create.map((p: any) => ({ id: `x${++dem}`, reference: null, ...p })),
                },
            }),
        },
        customer: bang(), debtEntry: bang(), cashReceipt: bang({ status: 'active' }), journalEntry: bang({}, 'reference'), expense: bang(),
        kiotVietConfig: bang(), kiotVietMap: bang(), misaConfig: bang(), kiotVietSyncLog: bang(), misaSyncLog: bang(), supplier: bang(),
        shippingOrder: bang({ status: 'preparing' }), warranty: bang(), auditLog: bang(),
        payment: {
            create: async ({ data }: any) => {
                const p = { id: `x${++dem}`, reference: null, ...data }, t = phieu.ds.find((d) => d.id === data.transactionId)
                t.payments = [...t.payments, p]
                return p
            },
            deleteMany: async ({ where }: any) => {
                let count = 0
                for (const t of phieu.ds) { const con = t.payments.filter((p: any) => !khopWhere(p, where)); count += t.payments.length - con.length; t.payments = con }
                return { count }
            },
        },
        returnOrder: { ...phieuTra, create: ({ data }: any) => phieuTra.create({ data: { ...data, items: data.items.create } }) },
        $queryRawUnsafe: async (sql: string) => (sql.includes('nextval') ? [{ n: ++dem }] : coBang(sql)),
        storeSettings: { findFirst: async () => ({ allowNegativeStock: true, autoCreateJournalEntries: true }) },
    }
    for (const id of ['A', 'B']) b.customer.ds.push({ id, name: `Khách ${id}`, code: id, phone: null, debt: 0 })
    const { prisma: conLai } = taoPrismaGia(null)
    const prisma: any = new Proxy({}, { get: (_t, m: string) => (m === '$transaction' ? (lam: any) => lam(prisma) : (b as any)[m] ?? conLai[m]) })

    const ok = (r: { ma: number; than: any }) => { if (r.ma >= 300) throw new Error(`${r.ma} ${JSON.stringify(r.than)}`); return r.than.data }
    const than = (khach: string, sl: number, them: any = {}) => banSua({
        revisionOfId: undefined, customerId: khach, customerName: `Khách ${khach}`, status: 'partial', subtotal: sl * 100000, total: sl * 100000, amountReceived: 0,
        payments: [{ type: 'credit', amount: sl * 100000 }], items: [{ ...banSua().items[0], quantity: sl, lineTotal: sl * 100000 }], ...them,
    })
    /** bán chịu `sl` món 100.000 */
    const ban = async (khach: string, sl: number, them?: any) => ok(await chayRoute(prisma, 'post', '/', than(khach, sl, them)))
    return {
        b, ban, prisma,
        thu: async (khach: string, tien: number) => (await thuNoKhach(prisma, { customerId: khach, soTien: tien })).phieuThu,
        huyThu: (phieuThu: any) => huyPhieuThu(prisma, phieuThu),
        /** huỷ phần tiền thu lúc bán của hoá đơn: phiếu bán còn, khoản đó thành nợ */
        huyThuLucBan: async (goc: any) => ok(await chayRoute(prisma, 'post', '/:id/cancel-receipt', { entryId: `${goc.id}-receipt` }, goc.customerId, {}, customersRouter)),
        /** một bước: POST kèm revisionOfId (web, app máy tính) · hai bước: bán phiếu mới rồi /:id/revise (app Android) */
        sua: async (haiBuoc: boolean, goc: any, khach: string, sl: number) => {
            if (!haiBuoc) return ban(khach, sl, { revisionOfId: goc.id })
            const moi = await ban(khach, sl)
            ok(await chayRoute(prisma, 'post', '/:id/revise', { newTransactionId: moi.id, newReceiptNumber: moi.receiptNumber }, goc.id))
            return moi
        },
        /** thu nợ trên chính hoá đơn (khác «Thu nợ» theo khách ở `thu`) */
        thuTrenPhieu: async (goc: any, tien: number) => ok(await chayRoute(prisma, 'put', '/:id/pay-debt', { amount: tien, paymentType: 'cash' }, goc.id)),
        /** nút Huỷ phiếu */
        huy: async (goc: any) => ok(await chayRoute(prisma, 'put', '/:id/void', { reason: 'thử' }, goc.id)),
        /** trang Công Nợ: ghi nợ tay, xoá dòng nợ */
        ghiNoTay: async (khach: string, tien: number) => ok(await chayRoute(prisma, 'post', '/', { customerId: khach, type: 'debt', amount: tien }, undefined, {}, debtsRouter)),
        /** nhập khách hàng, nhà cung cấp từ tệp Excel */
        nhapExcel: async (loai: 'customers' | 'suppliers', dong: any[]) => {
            const buffer = XLSX.write({ SheetNames: ['a'], Sheets: { a: XLSX.utils.json_to_sheet(dong) } }, { type: 'buffer', bookType: 'xlsx' })
            let ra: any
            await cacBuoc(importDataRouter, 'post', `/${loai}`).at(-1)!({ file: { buffer }, query: {}, storePrisma: prisma, user: {} }, { json: (x: any) => { ra = x }, status: () => ({ json: (x: any) => { ra = x } }) }, () => { })
            if (ra?.imported !== dong.length) throw new Error(JSON.stringify(ra))
        },
        xoaDongNo: async (dong: any) => { const r = await chayRoute(prisma, 'delete', '/:id', {}, dong.id, {}, debtsRouter); if (r.ma >= 300) throw new Error(JSON.stringify(r.than)) },
        /** giảm giá sau bán, khách vẫn giữ hàng */
        giam: async (goc: any, tien: number) => ok(await chayRoute(prisma, 'put', '/:id/giam-gia', { tongGiam: tien, lyDo: 'giao trễ' }, goc.id)),
        /** nút Trả hàng, `sl` món */
        tra: async (goc: any, sl: number) => ok(await chayRoute(prisma, 'put', '/:id/return', { returnItems: [{ productId: 'p1', quantity: sl }], reason: 'thử' }, goc.id)),
        chot: async () => {
            const tong = (ds: any[], f: (d: any) => number) => ds.reduce((s, d) => s + f(d), 0)
            const no = Object.fromEntries(b.customer.ds.map((k) => [k.id, k.debt]))
            const dongNo = (id: string) => b.debtEntry.ds.filter((e) => e.customerId === id)
            const so = Object.fromEntries(b.customer.ds.map((k) => [k.id, tong(dongNo(k.id), (e) => (e.type === 'debt' ? e.amount : -e.amount))]))
            const homNay = ngayVN()
            return {
                no, so, tk131: tong(b.journalEntry.ds, (j) => (j.debitAccount === '131' ? j.amount : 0) - (j.creditAccount === '131' ? j.amount : 0)),
                dongTien: (await docDongTien(prisma, { tu: homNay, den: homNay })).tongHop.tongThu,
            }
        },
    }
}

const phieuGoc = (them: any = {}) => ({
    id: 'g1', receiptNumber: 'HD-0001', status: 'completed', branchId: null, customerId: null, customerName: null, notes: null,
    subtotal: 200000, total: 200000, discount: 0, tax: 0, amountReceived: 200000, returnedAt: null, createdAt: new Date(),
    items: [{ id: 'i1', productId: 'p1', productName: 'Hàng A', sku: 'A1', quantity: 2, baseQuantity: 2, unitPrice: 100000, lineTotal: 200000, discount: 0 }],
    ...them,
})
const phieuMoiGia = (them: any = {}) => ({ id: 't-moi', receiptNumber: 'HD-0001.1', branchId: null, status: 'completed', revisionOfId: null, ...them })
const banSua = (them: any = {}) => ({
    revisionOfId: 'g1',
    items: [{ productId: 'p1', productName: 'Hàng A', sku: 'A1', quantity: 1, unitPrice: 100000, lineTotal: 100000, discount: 0 }],
    payments: [{ type: 'cash', amount: 100000 }], subtotal: 100000, total: 100000, amountReceived: 100000, status: 'completed',
    ...them,
})
const BUT_TOAN_GOC = [
    { id: 'j1', reference: 'SALE-HD-0001', description: 'Doanh thu HD-0001', debitAccount: '111', creditAccount: '511', amount: 200000 },
    { id: 'j2', reference: 'COGS-HD-0001', description: 'Giá vốn HD-0001', debitAccount: '632', creditAccount: '156', amount: 100000 },
]

async function main() {
    dung('tìm được POST / và POST /:id/revise', cacBuoc(transactionsRouter, 'post', '/').length === 4 && cacBuoc(transactionsRouter, 'post', '/:id/revise').length === 3)

    // 1. phiếu gốc thường ⇒ 201, nối revisionOfId, ĐẢO bút toán phiếu gốc
    const a = await goi('post', '/', banSua(), phieuGoc(), { butToanGoc: BUT_TOAN_GOC })
    dung('cập nhật phiếu thường ⇒ 201, số mới HD-0001.1', a.ma === 201 && a.than?.data?.receiptNumber === 'HD-0001.1', { ma: a.ma, than: a.than })
    dung('phiếu mới mang revisionOfId = phiếu gốc ngay khi tạo', a.co('transaction.create', (x) => x?.data?.revisionOfId === 'g1'), a.ghi.find((g) => g.ten === 'transaction.create')?.a?.data?.revisionOfId)
    const dao = a.ghi.filter((g) => g.ten === 'journalEntry.create').map((g) => g.a?.data?.reference)
    dung('đảo ĐỦ bút toán phiếu gốc: VOID-SALE-HD-0001 + VOID-COGS-HD-0001', dao.includes('VOID-SALE-HD-0001') && dao.includes('VOID-COGS-HD-0001'), dao)
    dung('tìm bút toán cần đảo đúng theo số phiếu GỐC (không chạm phiếu mới .1)', a.co('journalEntry.findMany', (x) => JSON.stringify(x?.where).includes('SALE-HD-0001') && !JSON.stringify(x?.where).includes('HD-0001.1')), a.ghi.find((g) => g.ten === 'journalEntry.findMany')?.a)
    dung('đơn bán thường (không sửa) KHÔNG gửi cột revisionOfId', !(await goi('post', '/', { ...banSua(), revisionOfId: undefined }, phieuGoc())).co('transaction.create', (x) => 'revisionOfId' in (x?.data || {})))

    // 2. phiếu gốc GHI NỢ còn treo 150.000 ⇒ xoá nợ như nút Huỷ (khách đang nợ 400.000)
    const no = phieuGoc({ status: 'partial', customerId: 'c1', customerName: 'Chị Lan', amountReceived: 50000 })
    const b = await goi('post', '/', banSua({ customerId: 'c1', customerName: 'Chị Lan' }), no, { khach: { id: 'c1', name: 'Chị Lan', phone: '090', debt: 400000 } })
    dung('cập nhật phiếu ghi nợ ⇒ 201', b.ma === 201, { ma: b.ma, than: b.than })
    dung('xoá nợ treo phiếu gốc: customer.update debt −150.000', b.co('customer.update', (x) => x?.data?.debt?.decrement === 150000), b.ghi.filter((g) => g.ten === 'customer.update').map((g) => g.a?.data))
    dung('ghi sổ nợ "Hủy đơn HD-0001 - xóa nợ" 150.000, số dư 250.000', b.co('debtEntry.create', (x) => x?.data?.description === 'Hủy đơn HD-0001 - xóa nợ' && x?.data?.amount === 150000 && x?.data?.type === 'return' && x?.data?.balance === 250000), b.ghi.filter((g) => g.ten === 'debtEntry.create').map((g) => g.a?.data))
    const nk = b.ten.indexOf('debtEntry.create')
    dung('xoá nợ nằm TRONG giao dịch (trước lúc ghi bút toán phiếu mới)', b.ten.indexOf('$transaction') < nk && nk < b.ten.indexOf('journalEntry.findMany'), b.ten)
    const c = await goi('post', '/', banSua(), phieuGoc({ status: 'partial', customerId: 'c1', amountReceived: 50000 }), { khach: { id: 'c1', name: 'Chị Lan', debt: 60000 } })
    dung('nợ khách (60.000) < nợ phiếu ⇒ chỉ xoá 60.000, không âm', c.co('customer.update', (x) => x?.data?.debt?.decrement === 60000), c.ghi.filter((g) => g.ten === 'customer.update').map((g) => g.a?.data))
    /* Khách trả nợ bằng «Thu nợ» theo khách: nợ khách đã giảm mà phiếu gốc vẫn 'partial', còn treo 150.000. Xoá nợ phiếu gốc TRƯỚC khi ghi nợ
     * phiếu mới thì chỉ trừ được tới 0 ⇒ phần khách đã trả quay lại thành nợ (28/12/2026). */
    const banNo = (sl: number) => banSua({ customerId: 'c1', customerName: 'Chị Lan', status: 'partial', subtotal: sl * 100000, total: sl * 100000, amountReceived: 50000, payments: [{ type: 'cash', amount: 50000 }], items: [{ ...banSua().items[0], quantity: sl, lineTotal: sl * 100000 }] })
    for (const [ten, noKhach, sl, dung0] of [['khách đã trả hết, sửa ghi chú', 0, 2, 0], ['khách đã trả hết, thêm một món 100.000', 0, 3, 100000], ['khách đã trả 90.000, bớt một món', 60000, 1, 0], ['khách chưa trả gì, còn nợ phiếu khác 250.000', 400000, 3, 500000]] as const) {
        const khach = { id: 'c1', name: 'Chị Lan', phone: '090', debt: noKhach }
        const k = await goi('post', '/', banNo(sl), phieuGoc({ status: 'partial', customerId: 'c1', customerName: 'Chị Lan', amountReceived: 50000 }), { khach })
        const so = k.ghi.filter((g) => g.ten === 'debtEntry.create').reduce((s, g) => s + (g.a.data.type === 'debt' ? g.a.data.amount : -g.a.data.amount), noKhach)
        dung(`${ten} ⇒ khách nợ ${dung0}, sổ nợ khớp`, k.ma === 201 && khach.debt === dung0 && so === dung0, [k.ma, khach.debt, so])
    }
    const d = await goi('post', '/', banSua(), phieuGoc({ customerId: 'c1' }), { khach: { id: 'c1', name: 'Chị Lan', debt: 400000 } })
    dung('phiếu gốc đã trả đủ (completed) ⇒ KHÔNG đụng nợ', d.ma === 201 && !d.co('debtEntry.create') && !d.co('customer.update', (x) => x?.data?.debt), d.ten)

    // 3. chặn TRƯỚC khi ghi: phiếu đã trả hàng / phiếu RT- / 'returned' / đã huỷ / chéo chi nhánh
    const e = await goi('post', '/', banSua(), phieuGoc({ returnedAt: new Date() }))
    dung('phiếu gốc đã trả hàng một phần ⇒ 400, không mở giao dịch', e.ma === 400 && /đã có trả hàng/.test(e.than?.error || '') && !e.co('$transaction'), { ma: e.ma, than: e.than })
    const f = await goi('post', '/', banSua(), phieuGoc(), { traTruoc: { code: 'RT-0003' } })
    dung('phiếu gốc có phiếu RT-0003 còn hiệu lực ⇒ 400 nêu RT-0003', f.ma === 400 && /RT-0003/.test(f.than?.error || '') && !f.co('$transaction'), { ma: f.ma, than: f.than })
    const g = await goi('post', '/', banSua(), phieuGoc({ status: 'returned' }))
    dung("phiếu gốc 'returned' ⇒ 400", g.ma === 400 && !g.co('$transaction'), { ma: g.ma, than: g.than })
    const h = await goi('post', '/', banSua(), phieuGoc({ status: 'voided', notes: '[Cập nhật] → HD-0001.1' }))
    dung('phiếu gốc ĐÃ huỷ (bấm lần hai / máy khác) ⇒ 409, KHÔNG lập phiếu .2', h.ma === 409 && !h.co('$transaction') && !h.co('transaction.create'), { ma: h.ma, than: h.than })
    const k = await goi('post', '/', banSua(), phieuGoc(), { huyDuoc: false })
    dung('đua: lúc đọc còn hiệu lực nhưng máy khác huỷ trước (updateMany 0) ⇒ 409, không trừ kho', k.ma === 409 && !k.co('inventoryTransaction.create'), { ma: k.ma, than: k.than })
    const l = await goi('post', '/', banSua(), phieuGoc({ branchId: 'b2' }), {}, { role: 'cashier', branchId: 'b1', isMainBranch: false })
    dung('thu ngân chi nhánh b1 cập nhật phiếu của b2 ⇒ 404, không ghi', l.ma === 404 && !l.co('$transaction'), { ma: l.ma, than: l.than })

    // 4. /:id/revise SAU khi POST đã huỷ phiếu gốc (POS web vẫn gọi) ⇒ 200, chỉ NỐI: không hoàn kho/trả doanh số lần nữa
    const daHuy = phieuGoc({ status: 'voided', notes: '[Cập nhật] → HD-0001.1', customerId: 'c1' })
    const m = await goi('post', '/:id/revise', { newTransactionId: 't-moi', newReceiptNumber: 'HD-0001.1' }, daHuy, { khach: { id: 'c1', debt: 0 } })
    dung('/revise sau POST ⇒ 200 (trước đây 400 "already voided")', m.ma === 200 && m.than?.success === true, { ma: m.ma, than: m.than })
    dung('/revise sau POST ⇒ KHÔNG hoàn kho lần hai, KHÔNG trừ doanh số khách lần hai', !m.co('product.update') && !m.co('inventoryTransaction.create') && !m.co('customer.update'), m.ten)
    dung('/revise sau POST ⇒ chuyển bảo hành sang phiếu mới + nối revisionOfId', m.co('warranty.updateMany', (x) => x?.data?.transactionId === 't-moi') && m.co('transaction.update', (x) => x?.where?.id === 't-moi' && x?.data?.revisionOfId === 'g1'), m.ten)
    dung('/revise sau POST ⇒ đơn giao của phiếu gốc gắn sang phiếu mới', m.co('shippingOrder.updateMany', (x) => x?.where?.transactionId === 'g1' && x?.data?.transactionId === 't-moi' && Object.keys(x.data).length === 1), m.ghi.filter((g2) => g2.ten.startsWith('shippingOrder')))
    const n = await goi('post', '/:id/revise', { newTransactionId: 't-moi', newReceiptNumber: 'HD-0001.1' }, phieuGoc({ status: 'voided', notes: null }))
    dung('/revise trên phiếu bị HUỶ TAY (không có dấu cập nhật) ⇒ vẫn 400', n.ma === 400, { ma: n.ma, than: n.than })
    const p = await goi('post', '/:id/revise', { newTransactionId: 't-moi', newReceiptNumber: 'HD-0001.2' }, phieuGoc({ status: 'voided', notes: '[Cập nhật] → HD-0001.1' }))
    dung('/revise ghi số mới KHÁC số trong dấu cập nhật ⇒ 400 (không nối nhầm)', p.ma === 400, { ma: p.ma, than: p.than })

    /* 4b. Đơn giao theo phiếu gốc sang phiếu mới, mà POS web (và app máy tính cũ) bật «Giao hàng» lúc cập nhật thì lập thêm một đơn ⇒ hai đơn
     * cùng mở, tiền thu hộ cộng hai lần (28/12/2026). Đơn lập cho chính phiếu mới thắng, hai lệnh tới trước sau thế nào cũng vậy. */
    const LUC = (phut: number) => new Date(Date.UTC(2026, 11, 28, 3, phut))
    const giaoHang = async (donCu: string, lapThem: boolean, noiTruoc: boolean) => {
        const hd = [{ id: 'g1', receiptNumber: 'HD-0001', status: 'voided', branchId: null, notes: '[Cập nhật] → HD-0001.1', revisionOfId: null, items: [], createdAt: LUC(0) }, { ...phieuMoiGia({ revisionOfId: 'g1' }), createdAt: LUC(10) }]
        const don: any[] = [{ id: 's1', code: 'SH-0001', transactionId: 'g1', status: donCu, createdAt: LUC(1) }]
        const khop = (d: any, w: any) => Object.entries(w || {}).every(([k, v]: [string, any]) => (v && typeof v === 'object' ? v.in.includes(d[k]) : d[k] === v))
        const that: any = {
            transaction: { findUnique: async (a: any) => hd.find((t) => t.id === a.where.id) ?? null, update: async () => ({}) },
            shippingOrder: {
                create: async (a: any) => { const d = { id: 's2', createdAt: LUC(11), ...a.data }; don.push(d); return d },
                findMany: async (a: any) => don.filter((d) => khop(d, a.where)),
                updateMany: async (a: any) => { const x = don.filter((d) => khop(d, a.where)); x.forEach((d) => Object.assign(d, a.data)); return { count: x.length } },
            },
            $queryRawUnsafe: async (sql: string) => (sql.includes('to_regclass') ? coBang(sql) : [{ n: 2, nextval: 2 }]), $executeRawUnsafe: async () => 0,
        }
        const rong: any = new Proxy({}, { get: (_t, f) => async () => (f === 'updateMany' ? { count: 0 } : /Many$/.test(String(f)) ? [] : null) })
        const prisma: any = new Proxy({}, { get: (_t, m: string) => (m === 'then' ? undefined : that[m] ?? rong) })
        const chay = async (router: any, duong: string, body: any, params: any = {}) => {
            const h = cacBuoc(router, 'post', duong).pop() as Function
            const res: any = { ma: 200, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
            await h({ params, headers: {}, body, storePrisma: prisma, user: { userId: 'u1', role: 'admin', storeSchema: 'store_thu' } }, res)
            return res
        }
        const noi = () => chay(transactionsRouter, '/:id/revise', { newTransactionId: 't-moi', newReceiptNumber: 'HD-0001.1' }, { id: 'g1' })
        const lap = () => chay(shippingRouter, '/', { transactionId: 't-moi', customerName: 'Chị Lan', address: '45 Hai Bà Trưng', cod: 400000, status: 'preparing' })
        const kq = lapThem ? (noiTruoc ? [await noi(), await lap()] : [await lap(), await noi()]) : [await noi()]
        return { ma: kq.map((r) => r.ma), cua: Object.fromEntries(don.map((d) => [d.id, d.transactionId])) }
    }
    const gh1 = await giaoHang('preparing', true, true), gh2 = await giaoHang('preparing', true, false)
    dung('cập nhật phiếu rồi lập đơn giao mới ⇒ đơn cũ quay về phiếu gốc, phiếu mới một đơn', JSON.stringify(gh1) === '{"ma":[200,201],"cua":{"s1":"g1","s2":"t-moi"}}', gh1)
    dung('…đơn giao mới tới trước lệnh nối ⇒ cũng vậy', JSON.stringify(gh2) === '{"ma":[201,200],"cua":{"s1":"g1","s2":"t-moi"}}', gh2)
    const gh3 = await giaoHang('preparing', false, true), gh4 = await giaoHang('delivered', true, true)
    dung('không lập đơn mới ⇒ đơn cũ theo sang phiếu mới', gh3.cua.s1 === 't-moi', gh3)
    dung('đơn cũ đã giao xong ⇒ ở lại phiếu mới, đơn mới là chuyến thứ hai', gh4.cua.s1 === 't-moi' && gh4.cua.s2 === 't-moi', gh4)

    // 5. đường cũ: /revise trên phiếu CHƯA huỷ (POST không đọc được phiếu gốc) ⇒ huỷ + hoàn kho + xoá nợ + đảo bút toán
    const q = await goi('post', '/:id/revise', { newTransactionId: 't-moi', newReceiptNumber: 'HD-0001.1' }, no, { khach: { id: 'c1', name: 'Chị Lan', debt: 400000 }, butToanGoc: BUT_TOAN_GOC })
    dung('/revise đường cũ ⇒ 200, huỷ phiếu gốc + hoàn kho', q.ma === 200 && q.co('transaction.updateMany', (x) => x?.data?.status === 'voided') && q.co('product.update'), { ma: q.ma, ten: q.ten })
    dung('/revise đường cũ ⇒ GIÀNH quyền huỷ có điều kiện (còn hiệu lực + returnedAt null)', q.co('transaction.updateMany', (x) => x?.where?.id === 'g1' && x?.where?.returnedAt === null && JSON.stringify(x?.where?.status) === JSON.stringify({ notIn: ['voided', 'returned'] })), q.ghi.filter((g2) => g2.ten === 'transaction.updateMany').map((g2) => g2.a?.where))
    const qt = q.ten.indexOf('$transaction')
    dung('/revise đường cũ ⇒ giành + hoàn kho + thẻ kho + xoá nợ đều NẰM TRONG một giao dịch', qt >= 0 && qt < q.ten.indexOf('transaction.updateMany') && qt < q.ten.indexOf('product.update') && qt < q.ten.indexOf('inventoryTransaction.create') && qt < q.ten.indexOf('debtEntry.create'), q.ten)
    dung('/revise đường cũ ⇒ xoá nợ treo 150.000 + đảo bút toán phiếu gốc', q.co('debtEntry.create', (x) => x?.data?.amount === 150000) && q.ghi.filter((g2) => g2.ten === 'journalEntry.create').map((g2) => g2.a?.data?.reference).includes('VOID-SALE-HD-0001'), q.ten)
    const r = await goi('post', '/:id/revise', { newTransactionId: 't-moi', newReceiptNumber: 'HD-0001.1' }, phieuGoc({ returnedAt: new Date() }))
    dung('/revise đường cũ trên phiếu đã trả hàng ⇒ 400, không huỷ', r.ma === 400 && !r.co('transaction.update') && !r.co('transaction.updateMany'), { ma: r.ma, than: r.than })

    // 6. 02/12/2026 — chốt đường cũ (app Android còn dùng) + kiểm phiếu mới
    const s1 = await goi('post', '/:id/revise', { newTransactionId: 't-moi', newReceiptNumber: 'HD-0001.1' }, phieuGoc(), { huyDuoc: false })
    dung('đường cũ: bấm hai lần / máy khác huỷ trước (giành 0) ⇒ 409, KHÔNG hoàn kho, KHÔNG nối bảo hành', s1.ma === 409 && !s1.co('product.update') && !s1.co('inventoryTransaction.create') && !s1.co('warranty.updateMany'), { ma: s1.ma, than: s1.than, ten: s1.ten })
    const s2 = await goi('post', '/:id/revise', { newTransactionId: 't-moi', newReceiptNumber: 'HD-0001.1' }, phieuGoc({ createdByName: 'KiotViet Sync' }))
    dung('đường cũ: phiếu đồng bộ KiotViet ⇒ 409 PHIEU_DONG_BO, không mở giao dịch', s2.ma === 409 && s2.than?.code === 'PHIEU_DONG_BO' && !s2.co('$transaction'), { ma: s2.ma, than: s2.than })
    const s3 = await goi('post', '/:id/revise', { newTransactionId: 't-moi', newReceiptNumber: 'HD-0001.1' }, phieuGoc(), { phieuMoi: null })
    dung('phiếu mới không có thật ⇒ 400, không huỷ, không nối bảo hành', s3.ma === 400 && !s3.co('$transaction') && !s3.co('warranty.updateMany'), { ma: s3.ma, than: s3.than })
    const s4 = await goi('post', '/:id/revise', { newTransactionId: 't-moi', newReceiptNumber: 'HD-0001.1' }, phieuGoc({ branchId: 'b1' }), { phieuMoi: phieuMoiGia({ branchId: 'b2' }) }, { role: 'cashier', branchId: 'b1', isMainBranch: false })
    dung('phiếu mới thuộc chi nhánh khác ⇒ 400, không ghi', s4.ma === 400 && !s4.co('$transaction') && !s4.co('warranty.updateMany'), { ma: s4.ma, than: s4.than })
    const s5 = await goi('post', '/:id/revise', { newTransactionId: 't-moi', newReceiptNumber: 'HD-0001.1' }, phieuGoc(), { phieuMoi: phieuMoiGia({ revisionOfId: 'g-khac' }) })
    dung('phiếu mới đã là bản cập nhật của phiếu KHÁC ⇒ 409, không ghi', s5.ma === 409 && !s5.co('$transaction') && !s5.co('warranty.updateMany'), { ma: s5.ma, than: s5.than })
    const s6 = await goi('post', '/:id/revise', { newTransactionId: 't-moi', newReceiptNumber: 'HD-0001.1' }, no, { khach: { id: 'c1', name: 'Chị Lan', debt: 400000 }, daThuSauGianh: 150000 })
    dung('đường cũ: thu nợ xen vào trước lúc giành (đã thu 150.000) ⇒ chỉ xoá nợ treo 50.000', s6.co('debtEntry.create', (x) => x?.data?.amount === 50000) && !s6.co('debtEntry.create', (x) => x?.data?.amount === 150000), s6.ghi.filter((g2) => g2.ten === 'debtEntry.create').map((g2) => g2.a?.data?.amount))
    const s7 = await goi('post', '/', banSua({ customerId: 'c1', customerName: 'Chị Lan' }), no, { khach: { id: 'c1', name: 'Chị Lan', phone: '090', debt: 400000 }, daThuSauGianh: 150000 })
    dung('POST / có revisionOfId: thu nợ xen vào trước lúc giành ⇒ chỉ xoá nợ treo 50.000', s7.co('debtEntry.create', (x) => x?.data?.description === 'Hủy đơn HD-0001 - xóa nợ' && x?.data?.amount === 50000), s7.ghi.filter((g2) => g2.ten === 'debtEntry.create').map((g2) => g2.a?.data))
    dung('POST / có revisionOfId: giành quyền huỷ chặn cả phiếu vừa bị TRẢ HÀNG chen giữa (returnedAt null, notIn voided/returned)', a.co('transaction.updateMany', (x) => x?.where?.id === 'g1' && x?.where?.returnedAt === null && JSON.stringify(x?.where?.status) === JSON.stringify({ notIn: ['voided', 'returned'] })), a.ghi.filter((g2) => g2.ten === 'transaction.updateMany').map((g2) => g2.a?.where))

    // 7. 03/12/2026 — PUT /:id (sửa ghi chú / tên khách): phiếu ĐÃ HUỶ giữ nguyên ghi chú (dấu huỷ, dấu cập nhật, dấu đảo hoàn tiền)
    dung('tìm được PUT /:id', cacBuoc(transactionsRouter, 'put', '/:id').length === 3)
    const DAU = '[Huỷ 10:00 01/12/2026 — Quản lý: Nhập sai]'
    const u1 = await goi('put', '/:id', { notes: 'ghi đè cho gọn' }, phieuGoc({ status: 'voided', notes: DAU }))
    dung('phiếu đã huỷ: sửa ghi chú ⇒ 409 PHIEU_HUY_GIU_GHI_CHU, KHÔNG ghi', u1.ma === 409 && u1.than?.code === 'PHIEU_HUY_GIU_GHI_CHU' && !u1.co('transaction.update'), { ma: u1.ma, than: u1.than })
    const u2 = await goi('put', '/:id', { notes: '' }, phieuGoc({ status: 'voided', notes: '[Cập nhật] → HD-0001.1' }))
    dung('phiếu đã huỷ: xoá trắng ghi chú (mất dấu [Cập nhật]) ⇒ 409, KHÔNG ghi', u2.ma === 409 && !u2.co('transaction.update'), { ma: u2.ma, than: u2.than })
    const u3 = await goi('put', '/:id', { notes: DAU, customerName: 'Chị Lan' }, phieuGoc({ status: 'voided', notes: DAU }))
    dung('phiếu đã huỷ: gửi lại ghi chú Y HỆT + đổi tên khách ⇒ 200, chỉ ghi tên (không đụng ghi chú)',
        u3.ma === 200 && u3.co('transaction.update', (x) => x?.data?.customerName === 'Chị Lan' && !('notes' in (x?.data || {}))), { ma: u3.ma, than: u3.than })
    const u4 = await goi('put', '/:id', { notes: 'Giao trước 10h' }, phieuGoc())
    dung('phiếu còn hiệu lực: sửa ghi chú bình thường ⇒ 200, ghi ghi chú mới', u4.ma === 200 && u4.co('transaction.update', (x) => x?.data?.notes === 'Giao trước 10h'), { ma: u4.ma, than: u4.than })
    const u5 = await goi('put', '/:id', { notes: 'x' }, phieuGoc({ status: 'voided', notes: DAU, branchId: 'b2' }), {}, { role: 'cashier', branchId: 'b1', isMainBranch: false })
    dung('phiếu chi nhánh khác ⇒ 404 như GET (không lộ là phiếu huỷ)', u5.ma === 404 && !u5.co('transaction.update'), { ma: u5.ma, than: u5.than })

    // 8. 28/12/2026 — phieuGocThay: máy bán nói nó đang nhìn phiếu gốc đã thu bao nhiêu, trạng thái gì (`no`: ghi nợ, đã thu 50.000)
    const sua = (thay: any, o: Parameters<typeof taoPrismaGia>[1] = {}, gocNay: any = no, user: any = {}) =>
        goi('post', '/', banSua({ customerId: 'c1', customerName: 'Chị Lan', phieuGocThay: thay }), gocNay, { khach: { id: 'c1', name: 'Chị Lan', phone: '090', debt: 400000 }, ...o }, user)
    const tuChoi = (x: Awaited<ReturnType<typeof goi>>, daThu: number, trangThai: string) => x.ma === 409 && x.than?.success === false && x.than?.code === 'PHIEU_GOC_DA_DOI'
        && JSON.stringify(x.than?.data) === JSON.stringify({ daThu, trangThai })
    const thay = { daThu: 50000, trangThai: 'partial' }
    const DA_THU_DU = { ...no, amountReceived: 200000, status: 'completed' }
    const CAU = 'Phiếu HD-0001 vừa thu thêm tiền / đổi trạng thái — xem lại số tiền rồi lưu lại.'
    const v1 = await sua(thay)
    dung('phieuGocThay đúng như sổ ⇒ 201, phiếu gốc huỷ + xoá nợ như thường', v1.ma === 201 && v1.than?.data?.receiptNumber === 'HD-0001.1' && v1.co('debtEntry.create', (x) => x?.data?.amount === 150000), { ma: v1.ma, than: v1.than })
    dung('… và trường này không lọt vào dữ liệu phiếu mới', !JSON.stringify(v1.ghi.find((g2) => g2.ten === 'transaction.create')?.a?.data || {}).includes('phieuGocThay'))
    const v2 = await sua(thay, {}, DA_THU_DU)
    dung('máy khác vừa thu nốt 150.000 ⇒ 409 PHIEU_GOC_DA_DOI kèm số mới, đúng câu, không mở giao dịch', tuChoi(v2, 200000, 'completed') && v2.than?.error === CAU && !v2.co('$transaction'), { ma: v2.ma, than: v2.than })
    const v3 = await sua(thay, {}, { ...no, amountReceived: 80000 })
    dung('… vừa thu thêm 30.000, vẫn còn nợ (trạng thái không đổi) ⇒ 409', tuChoi(v3, 80000, 'partial') && !v3.co('$transaction'), { ma: v3.ma, than: v3.than })
    const v4 = await sua({ daThu: 200000, trangThai: 'completed' }, {}, { ...no, amountReceived: 0 })
    dung('phiếu thu bị huỷ trên web (đã thu GIẢM) ⇒ 409', tuChoi(v4, 0, 'partial'), { ma: v4.ma, than: v4.than })
    const v5 = await sua({ daThu: 50000, trangThai: 'completed' })
    dung('tiền không đổi, chỉ trạng thái khác ⇒ 409', tuChoi(v5, 50000, 'partial') && v5.than?.error === CAU, { ma: v5.ma, than: v5.than })
    for (const [lech, nhan] of [[0.4, true], [-0.4, true], [1, false], [-1, false]] as const) {
        const x = await sua({ daThu: 50000 + lech, trangThai: 'partial' })
        dung(`daThu lệch ${lech}đ ⇒ ${nhan ? 'coi là khớp, 201' : '409'}`, nhan ? x.ma === 201 : tuChoi(x, 50000, 'partial'), { ma: x.ma, than: x.than })
    }
    const v6 = await sua(thay, {}, { ...no, status: 'voided' })
    dung('phiếu gốc đã huỷ / đã cập nhật ở máy khác ⇒ 409 cùng mã, câu nói tải lại danh sách (không xui «lưu lại»)', tuChoi(v6, 50000, 'voided') && /tải lại danh sách phiếu/.test(v6.than?.error) && !v6.co('$transaction'), { ma: v6.ma, than: v6.than })
    // giữa lúc so và lúc giành: updateMany so `where` thật với phiếu gốc đã đổi
    const khongGhiSau = (x: Awaited<ReturnType<typeof goi>>) => x.co('LÙI') && !x.co('inventoryTransaction.create') && !x.co('debtEntry.create') && !x.co('product.update') && !x.co('customer.update') && !x.co('journalEntry.create')
    const w1 = await sua(thay, { gocLucGianh: DA_THU_DU, butToanGoc: BUT_TOAN_GOC })
    dung('đua: thu nợ xen vào SAU lúc so, TRƯỚC lúc giành ⇒ 409 PHIEU_GOC_DA_DOI kèm số mới, cả giao dịch lùi lại', tuChoi(w1, 200000, 'completed') && w1.than?.error === CAU && khongGhiSau(w1), { ma: w1.ma, than: w1.than, ten: w1.ten })
    const w2 = await sua(thay, { gocLucGianh: { ...no, amountReceived: 80000 } })
    dung('đua: thu thêm 30.000 vẫn còn nợ ⇒ 409, lùi lại', tuChoi(w2, 80000, 'partial') && khongGhiSau(w2), { ma: w2.ma, than: w2.than })
    const w3 = await sua(thay, { gocLucGianh: { ...no, status: 'voided' } })
    dung('đua: máy khác vừa huỷ / cập nhật ⇒ 409 kèm trạng thái mới, lùi lại', tuChoi(w3, 50000, 'voided') && khongGhiSau(w3), { ma: w3.ma, than: w3.than })
    const w4 = await sua(thay, { gocLucGianh: { ...no, returnedAt: new Date() } })
    dung('đua: trả hàng một phần xen vào (tiền + trạng thái không đổi) ⇒ vẫn 409 như cũ, lùi lại', w4.ma === 409 && !w4.than?.code && /tải lại danh sách phiếu/.test(w4.than?.error) && khongGhiSau(w4), { ma: w4.ma, than: w4.than })
    const w5 = await sua(thay, { gocLucGianh: { ...no, status: 'completed' } })
    dung('đua: chỉ trạng thái đổi ⇒ 409, lùi lại', tuChoi(w5, 50000, 'completed') && khongGhiSau(w5), { ma: w5.ma, than: w5.than })
    // không so được thì không bán
    const y1 = await sua(thay, { docGocHong: true })
    dung('đọc phiếu gốc hỏng ⇒ 500, KHÔNG lập đơn mới cạnh phiếu gốc', y1.ma === 500 && !y1.co('$transaction'), { ma: y1.ma, than: y1.than })
    const y2 = await goi('post', '/', banSua({ phieuGocThay: thay }), null)
    dung('không thấy phiếu gốc ⇒ 404, KHÔNG lập đơn mới', y2.ma === 404 && !y2.co('$transaction'), { ma: y2.ma, than: y2.than })
    const y3 = await sua(thay, {}, { ...DA_THU_DU, branchId: 'b2' }, { role: 'cashier', branchId: 'b1', isMainBranch: false })
    dung('phiếu của chi nhánh khác ⇒ 404, không lộ số đã thu', y3.ma === 404 && !y3.than?.data && !y3.co('$transaction'), { ma: y3.ma, than: y3.than })
    const y4 = await sua(thay, {}, { ...DA_THU_DU, createdByName: 'KiotViet Sync' })
    dung('phiếu đồng bộ KiotViet ⇒ vẫn 409 PHIEU_DONG_BO (lý do dứt khoát nói trước)', y4.ma === 409 && y4.than?.code === 'PHIEU_DONG_BO', { ma: y4.ma, than: y4.than })
    for (const [ten, sai] of [['daThu là chữ', { daThu: '50000', trangThai: 'partial' }], ['thiếu trangThai', { daThu: 50000 }]] as [string, any][]) {
        const x = await sua(sai)
        dung(`phieuGocThay ${ten} ⇒ 400, không âm thầm bỏ qua việc so`, x.ma === 400 && !x.co('$transaction'), { ma: x.ma, than: x.than })
    }
    // máy không gửi trường này (web, app Android) ⇒ y như cũ
    for (const boQua of [undefined, null]) {
        const x = await sua(boQua, { gocLucGianh: DA_THU_DU })
        dung(`không gửi phieuGocThay (${boQua}) ⇒ không so: phiếu gốc vừa đổi tiền vẫn cập nhật được, điều kiện giành như cũ`, x.ma === 201
            && x.co('transaction.updateMany', (g2) => JSON.stringify(g2?.where) === JSON.stringify({ id: 'g1', status: { notIn: ['voided', 'returned'] }, returnedAt: null })), { ma: x.ma, than: x.than })
    }
    // dấu «Lấy HĐ» của phiếu gốc
    const dau = async (them: any, goc: any = {}) => {
        const x = await goi('post', '/', banSua({ customerId: 'c1', customerName: 'Chị Lan', ...them }), { ...no, customerId: 'c1', layHoaDon: true, ...goc }, { khach: { id: 'c1', name: 'Chị Lan', phone: '090', debt: 400000 } })
        const moi = x.ghi.find((g2) => g2.ten === 'transaction.create')?.a?.data
        return moi ? moi.layHoaDon === true : { ma: x.ma, than: x.than }
    }
    dung('phiếu gốc có dấu «Lấy HĐ», web / app cũ cập nhật ⇒ phiếu mới còn dấu', await dau({}) === true)
    dung('… phiếu gốc không có dấu ⇒ phiếu mới không có', await dau({}, { layHoaDon: false }) === false)
    dung('… đổi sang khách khác ⇒ không mang dấu theo', await dau({}, { customerId: 'c2' }) === false)
    dung('… máy gửi phieuGocThay tự đặt dấu (có khi vừa bỏ) ⇒ máy chủ không đặt hộ', await dau({ phieuGocThay: thay }) === false)
    const z1 = await goi('post', '/', { ...banSua(), revisionOfId: undefined, phieuGocThay: thay }, phieuGoc())
    dung('đơn bán thường mà lỡ kèm phieuGocThay ⇒ bán như thường', z1.ma === 201 && !z1.co('transaction.updateMany'), { ma: z1.ma, than: z1.than })

    /* 9. 28/12/2026 — khách trả nợ bằng «Thu nợ» theo khách, phiếu gốc vẫn ghi còn nợ, rồi phiếu mới được cập nhật. Phiếu gốc nào cũng là 3 món bán
     * chịu cho khách A = 300.000. Số âm = khách trả trước. */
    type So = ReturnType<typeof soTrongBoNho>
    const NGHIN = 1000
    const caCua = (cach: string) => async (ten: string, phai: { A: number; B?: number; tien: number }, lam: (s: So) => Promise<any>) => {
        const s = soTrongBoNho()
        await lam(s)
        const c = await s.chot()
        const A = phai.A * NGHIN, B = (phai.B || 0) * NGHIN
        dung(`${cach}: ${ten} ⇒ A ${phai.A}k, B ${phai.B || 0}k; sổ nợ, TK 131 khớp; Dòng Tiền thu ${phai.tien}k`,
            c.no.A === A && c.no.B === B && c.so.A === A && c.so.B === B && c.tk131 === A + B && c.dongTien === phai.tien * NGHIN, c)
    }
    /** phiếu gốc 3 món của A, thêm phiếu khác `khac` món nếu có, rồi A trả chung `tien` */
    const daThu = async (s: So, tien: number, khac = 0) => {
        const goc = await s.ban('A', 3)
        if (khac) await s.ban('A', khac)
        return { goc, phieuThu: await s.thu('A', tien) }
    }
    const noiKiotViet = (s: So, cfg: any) => {
        s.b.kiotVietConfig.ds.push({ id: 'default', syncCustomers: true, ...cfg })
        s.b.kiotVietMap.ds.push({ entity: 'customer', localId: 'A' })
    }
    const sauDo = () => new Date(Date.now() + 1000), truocDo = () => new Date(Date.now() - 1000)
    const noiMisa = (s: So, entity: string) => {
        s.b.misaConfig.ds.push({ id: 'default', overwriteDebt: true, lastSyncAt: sauDo() })
        s.b.misaSyncLog.ds.push({ id: 'm1', entity, dryRun: false, finishedAt: sauDo() })
    }
    const tatKiotVietSauLuot = (s: So, log: any) => {
        noiKiotViet(s, { enabled: false, lastWebhookAt: truocDo(), updatedAt: sauDo() })
        s.b.kiotVietSyncLog.ds.push({ id: 'k1', dryRun: false, finishedAt: sauDo(), ...log })
    }
    /** Những nơi đặt lại số dư của A SAU khi lập phiếu gốc */
    const DAT_LAI: [string, (s: So) => void][] = [
        ['nợ khách A do KiotViet giữ (đồng bộ vừa ghi đè còn 60k)', (s) => noiKiotViet(s, { enabled: true })],
        ['KiotViet ghi đè còn 60k rồi mới tắt', (s) => noiKiotViet(s, { enabled: false, lastWebhookAt: sauDo() })],
        ['KiotViet đối chiếu nợ đêm còn 60k rồi mới tắt', (s) => tatKiotVietSauLuot(s, { entity: 'doi-chieu-no' })],
        ['KiotViet kéo phiếu thu theo nhịp 2 giờ, còn 60k rồi mới tắt', (s) => tatKiotVietSauLuot(s, { entity: 'phieu-thu' })],
        ['quản trị bấm đối chiếu nợ, còn 60k rồi mới tắt KiotViet', (s) => tatKiotVietSauLuot(s, { entity: 'doi-chieu-no-tay' })],
        ['MISA ghi đè công nợ còn 60k', (s) => noiMisa(s, 'partners,debtCustomer')],
    ]
    /** Số dư của A không chứa nợ của phiếu gốc ⇒ chỉ trừ tới 0, không bịa ra khoản trả trước */
    const keVe0 = async (cach: string, noB: number, lam: (s: So, goc: any) => Promise<any>) => {
        for (const [ten, truoc] of [...DAT_LAI, ['phiếu gốc không có dòng sổ nợ, khách A nợ 60k', (s: So) => { s.b.debtEntry.ds.length = 0 }] as typeof DAT_LAI[0]]) {
            const s = soTrongBoNho(), g = await s.ban('A', 3)
            truoc(s)
            s.b.customer.ds.find((k) => k.id === 'A').debt = 60000
            await lam(s, g)
            const { no } = await s.chot()
            dung(`${cach}: ${ten} ⇒ A 0k, B ${noB}k`, no.A === 0 && no.B === noB * NGHIN, no)
        }
    }
    for (const haiBuoc of [false, true]) {
        const cach = haiBuoc ? 'hai bước' : 'một bước'
        const ca = caCua(cach)
        const sua = (s: So, goc: any, khach: string, sl: number) => s.sua(haiBuoc, goc, khach, sl)
        await ca('chưa trả đồng nào, sửa y nguyên', { A: 300, tien: 0 }, async (s) => sua(s, await s.ban('A', 3), 'A', 3))
        await ca('chưa trả đồng nào, đổi sang khách B', { A: 0, B: 300, tien: 0 }, async (s) => sua(s, await s.ban('A', 3), 'B', 3))
        await ca('đã trả chung đủ, sửa y nguyên', { A: 0, tien: 300 }, async (s) => sua(s, (await daThu(s, 300000)).goc, 'A', 3))
        await ca('đã trả chung 100k, sửa y nguyên', { A: 200, tien: 100 }, async (s) => sua(s, (await daThu(s, 100000)).goc, 'A', 3))
        await ca('còn nợ phiếu khác 200k, đã trả chung 300k, sửa y nguyên', { A: 200, tien: 300 }, async (s) => sua(s, (await daThu(s, 300000, 2)).goc, 'A', 3))
        await ca('đã trả chung đủ, thêm một món', { A: 100, tien: 300 }, async (s) => sua(s, (await daThu(s, 300000)).goc, 'A', 4))
        await ca('đã trả chung đủ, bớt hai món', { A: -200, tien: 300 }, async (s) => sua(s, (await daThu(s, 300000)).goc, 'A', 1))
        await ca('đã trả chung đủ, đổi sang khách B', { A: -300, B: 300, tien: 300 }, async (s) => sua(s, (await daThu(s, 300000)).goc, 'B', 3))
        await ca('đã trả chung 100k, đổi sang khách B', { A: -100, B: 300, tien: 100 }, async (s) => sua(s, (await daThu(s, 100000)).goc, 'B', 3))
        await ca('còn nợ phiếu khác 200k, đã trả chung 300k, đổi sang khách B', { A: -100, B: 300, tien: 300 }, async (s) => sua(s, (await daThu(s, 300000, 2)).goc, 'B', 3))
        await ca('đã trả chung đủ, đổi sang khách B rồi huỷ phiếu thu', { A: 0, B: 300, tien: 0 }, async (s) => {
            const { goc, phieuThu } = await daThu(s, 300000)
            await sua(s, goc, 'B', 3)
            await s.huyThu(phieuThu)
        })
        await ca('đã trả chung đủ, đổi sang khách B rồi đổi lại về A', { A: 0, tien: 300 }, async (s) => sua(s, await sua(s, (await daThu(s, 300000)).goc, 'B', 3), 'A', 3))
        await ca('khách đang trả trước 200k, mua chịu 300k, sửa y nguyên', { A: 100, tien: 300 }, async (s) => {
            await sua(s, (await daThu(s, 300000)).goc, 'A', 1)
            await sua(s, await s.ban('A', 3), 'A', 3)
        })
        await keVe0(`${cach}, đổi sang khách B`, 300, (s, g) => sua(s, g, 'B', 3))
        // vẫn khách A: nợ của phiếu mới phải nằm đủ trong số dư, không thì thu đủ phiếu đó xong A thành khách trả trước
        for (const [ten, datLai] of DAT_LAI) for (const sl of [3, 2]) {
            const s = soTrongBoNho(), g = await s.ban('A', 3)
            datLai(s)
            s.b.customer.ds.find((k) => k.id === 'A').debt = 60000
            await sua(s, g, 'A', sl)
            const { no } = await s.chot()
            dung(`${cach}, vẫn khách A, phiếu mới ${sl} món: ${ten} ⇒ A nợ đủ ${sl * 100}k của phiếu mới`, no.A === sl * 100 * NGHIN, no)
        }
    }

    /* 10. 29/12/2026 — vẫn khách đã trả chung như mục 9, rồi bấm nút Huỷ phiếu hoặc Trả hàng: tiền khách đã trả phải thành khoản trả trước. */
    for (const [cach, lam] of [
        ['nút Huỷ', (s: So, g: any) => s.huy(g)],
        ['nút Trả hàng, trả hết', (s: So, g: any) => s.tra(g, 3)],
    ] as [string, (s: So, g: any) => Promise<any>][]) {
        const ca = caCua(cach)
        await ca('chưa trả đồng nào', { A: 0, tien: 0 }, async (s) => lam(s, await s.ban('A', 3)))
        await ca('đã trả chung đủ', { A: -300, tien: 300 }, async (s) => lam(s, (await daThu(s, 300000)).goc))
        await ca('đã trả chung 100k', { A: -100, tien: 100 }, async (s) => lam(s, (await daThu(s, 100000)).goc))
        await ca('còn nợ phiếu khác 200k, đã trả chung 300k', { A: -100, tien: 300 }, async (s) => lam(s, (await daThu(s, 300000, 2)).goc))
        await ca('đã trả chung đủ, rồi huỷ phiếu thu', { A: 0, tien: 0 }, async (s) => {
            const { goc, phieuThu } = await daThu(s, 300000)
            await lam(s, goc)
            await s.huyThu(phieuThu)
        })
        await ca('đã trả chung đủ, sửa phiếu y nguyên rồi mới bấm', { A: -300, tien: 300 }, async (s) => lam(s, await s.sua(false, (await daThu(s, 300000)).goc, 'A', 3)))
        await keVe0(cach, 0, lam)
    }
    /** `viec` của máy khác xảy ra ngay trước lúc giành phiếu */
    const chenVao = (s: So, viec: () => Promise<any>) => {
        const giu = s.b.transaction.updateMany
        s.b.transaction.updateMany = async (a: any) => { s.b.transaction.updateMany = giu; await viec(); return giu(a) }
    }
    await caCua('nút Huỷ')('thu nợ trên phiếu 100k chen vào giữa lúc đọc và lúc huỷ', { A: 0, tien: 0 }, async (s) => {
        const goc = await s.ban('A', 3)
        chenVao(s, () => s.thuTrenPhieu(goc, 100000))
        await s.huy(goc)
    })
    // phiếu đã thu đủ, máy khác huỷ phiếu thu đó chen vào: lúc đọc phiếu không còn nợ, lúc giành thì nợ đã quay lại
    for (const [cach, B, lam] of [
        ['nút Huỷ', 0, (s: So, g: any) => s.huy(g)],
        ['một bước, đổi sang khách B', 300, (s: So, g: any) => s.sua(false, g, 'B', 3)],
        ['hai bước, đổi sang khách B', 300, (s: So, g: any) => s.sua(true, g, 'B', 3)],
    ] as [string, number, (s: So, g: any) => Promise<any>][]) {
        await caCua(cach)('bán thu đủ 300k, huỷ phiếu thu đó chen vào giữa lúc đọc và lúc giành', { A: 0, B, tien: 0 }, async (s) => {
            const goc = await s.ban('A', 3, { status: 'completed', amountReceived: 300000, payments: [{ type: 'cash', amount: 300000 }] })
            chenVao(s, () => s.huyThuLucBan(goc))
            await lam(s, goc)
        })
    }
    const caTra = caCua('nút Trả hàng')
    await caTra('chưa trả đồng nào, trả 1 món', { A: 200, tien: 0 }, async (s) => s.tra(await s.ban('A', 3), 1))
    await caTra('đã trả chung đủ, trả 1 món', { A: -100, tien: 300 }, async (s) => s.tra((await daThu(s, 300000)).goc, 1))
    await caTra('đã trả chung đủ, trả 1 món rồi trả nốt 2 món', { A: -300, tien: 300 }, async (s) => {
        const { goc } = await daThu(s, 300000)
        await s.tra(goc, 1)
        await s.tra(goc, 2)
    })
    await caTra('lúc bán đưa 100k tiền mặt, trả chung 200k, trả hết (chi lại 100k tiền mặt)', { A: -200, tien: 300 }, async (s) => {
        const goc = await s.ban('A', 3, { amountReceived: 100000, payments: [{ type: 'cash', amount: 100000 }, { type: 'credit', amount: 200000 }] })
        await s.thu('A', 200000)
        await s.tra(goc, 3)
        dung('… phần chi lại khách đúng 100k, phần trừ nợ đúng 200k', s.b.returnOrder.ds.length === 1 && s.b.returnOrder.ds[0].refundAmount === 100000 && s.b.returnOrder.ds[0].totalRefund === 300000, s.b.returnOrder.ds)
    })

    /* 11. 01/01/2027 — thu tiền ngay trên phiếu cho khách đang trả trước: trước đây trừ tới 0 rồi thôi, khoản trả trước biến mất. */
    const caThu = caCua('thu trên phiếu')
    /** A trả trước 300k: trả chung đủ một phiếu rồi huỷ phiếu đó */
    const traTruoc300 = async (s: So) => s.huy((await daThu(s, 300000)).goc)
    await caThu('chưa trả đồng nào, thu đủ', { A: 0, tien: 300 }, async (s) => s.thuTrenPhieu(await s.ban('A', 3), 300000))
    await caThu('chưa trả đồng nào, thu 100k', { A: 200, tien: 100 }, async (s) => s.thuTrenPhieu(await s.ban('A', 3), 100000))
    await caThu('đang trả trước 300k, mua chịu 300k, thu đủ', { A: -300, tien: 600 }, async (s) => {
        await traTruoc300(s)
        await s.thuTrenPhieu(await s.ban('A', 3), 300000)
    })
    await caThu('đang trả trước 300k, mua chịu 200k, thu 50k', { A: -150, tien: 350 }, async (s) => {
        await traTruoc300(s)
        await s.thuTrenPhieu(await s.ban('A', 2), 50000)
    })
    await caThu('đã trả chung đủ, lại đưa thêm 300k trên phiếu', { A: -300, tien: 600 }, async (s) => s.thuTrenPhieu((await daThu(s, 300000)).goc, 300000))
    await caThu('… rồi huỷ phiếu: tiền thu trên phiếu đi theo phiếu, tiền trả chung ở lại', { A: -300, tien: 300 }, async (s) => {
        const { goc } = await daThu(s, 300000)
        await s.thuTrenPhieu(goc, 200000)
        await s.thuTrenPhieu(goc, 100000)
        await s.huy(goc)
    })
    await keVe0('thu trên phiếu', 0, (s, g) => s.thuTrenPhieu(g, 300000))

    /* 12. 01/01/2027 — giảm giá sau bán cho khách đã trả chung: cùng luật. */
    const caGiam = caCua('giảm giá sau bán')
    await caGiam('chưa trả đồng nào, giảm 100k', { A: 200, tien: 0 }, async (s) => s.giam(await s.ban('A', 3), 100000))
    await caGiam('đã trả chung đủ, giảm 100k', { A: -100, tien: 300 }, async (s) => s.giam((await daThu(s, 300000)).goc, 100000))
    await caGiam('đã trả chung 250k, giảm 100k', { A: -50, tien: 250 }, async (s) => s.giam((await daThu(s, 250000)).goc, 100000))
    await keVe0('giảm giá sau bán', 0, (s, g) => s.giam(g, 100000))

    // 13. xoá một dòng nợ ghi tay không được kéo luôn khoản khách trả trước về 0
    for (const [ten, cfg, phai] of [['cửa hàng không nối KiotViet', null, -300], ['KiotViet đang giữ nợ', { enabled: true }, -250]] as [string, any, number][]) {
        const s = soTrongBoNho()
        await traTruoc300(s)
        const dong = await s.ghiNoTay('A', 50000)
        if (cfg) noiKiotViet(s, cfg)
        await s.xoaDongNo(dong)
        dung(`khách trả trước 300k, ghi nợ tay 50k rồi xoá dòng đó (${ten}) ⇒ ${phai}k`, (await s.chot()).no.A === phai * NGHIN, (await s.chot()).no)
    }

    // 14. Không nơi nào đặt lại số dư SAU khi lập phiếu ⇒ số dư là của Kengi, khoản khách đã trả phải còn
    for (const [ten, noi] of [
        ['KiotViet đã tắt từ trước, sau đó có người lưu lại cấu hình', (s) => noiKiotViet(s, { enabled: false, lastWebhookAt: truocDo(), updatedAt: sauDo() })],
        ['KiotViet đã tắt, sau đó chỉ kéo hàng hoá', (s) => tatKiotVietSauLuot(s, { entity: 'categories,products,suppliers' })],
        ['KiotViet đã tắt, sau đó chỉ chạy thử', (s) => tatKiotVietSauLuot(s, { entity: 'customers,invoices', dryRun: true })],
        ['KiotViet đã tắt, lượt đối chiếu nợ cuối xong trước khi lập phiếu', (s) => tatKiotVietSauLuot(s, { entity: 'doi-chieu-no', finishedAt: truocDo() })],
        ['MISA không ghi đè công nợ', (s) => { noiMisa(s, 'debtCustomer'); s.b.misaConfig.ds[0].overwriteDebt = false }],
        ['MISA ghi đè công nợ nhưng lượt sau đó chỉ kéo hàng hoá', (s) => noiMisa(s, 'products,stocks,balance')],
    ] as [string, (s: So) => void][]) {
        await caCua(ten)('đã trả chung đủ, huỷ phiếu', { A: -300, tien: 300 }, async (s) => {
            noi(s)
            await s.huy((await daThu(s, 300000)).goc)
        })
    }

    // 15. nhập tệp Excel khách hàng, nhà cung cấp: tệp không có cột «Công nợ» (hoặc để trống ô) thì số đang nợ giữ nguyên
    for (const [ten, them, phai] of [['không có cột «Công nợ»', {}, 300], ['ô «Công nợ» để trống', { 'Công nợ': '' }, 300], ['ô «Công nợ» ghi «-»', { 'Công nợ': '-' }, 300], ['«Công nợ» ghi 0', { 'Công nợ': 0 }, 0], ['«Công nợ» ghi 50000', { 'Công nợ': 50000 }, 50]] as [string, any, number][]) {
        const s = soTrongBoNho()
        await s.ban('A', 3)
        await s.nhapExcel('customers', [{ 'Mã KH': 'A', 'Tên khách hàng': 'Khách A', 'Địa chỉ': 'Huế', ...them }])
        const A = s.b.customer.ds.find((k) => k.id === 'A')
        dung(`khách đang nợ 300k, nhập Excel ${ten} ⇒ nợ ${phai}k, địa chỉ vẫn được nhập`, A.debt === phai * NGHIN && A.address === 'Huế', A)
        s.b.supplier.ds.push({ id: 'N', code: 'N', name: 'Nhà N', payable: 300000 })
        await s.nhapExcel('suppliers', [{ 'Mã NCC': 'N', 'Tên NCC': 'Nhà N', 'Địa chỉ': 'Huế', ...them }])
        const N = s.b.supplier.ds[0]
        dung(`đang nợ nhà cung cấp 300k, nhập Excel ${ten} ⇒ nợ ${phai}k, địa chỉ vẫn được nhập`, N.payable === phai * NGHIN && N.address === 'Huế', N)
    }

    /* 16. 02/01/2027 — bảo hành, đơn giao của phiếu gốc theo sang NGAY lúc lưu phiếu mới, tiền thu hộ theo phiếu mới khi quầy gửi `phiGiao`
     * (lib/theoPhieuSua.ts). Trước đây quầy lưu xong mới gọi thêm hai lệnh: rớt mạng giữa chừng là tài xế thu theo số cũ. */
    const K = NGHIN, truocPhieu = () => new Date(Date.now() - 60_000)
    /** Nghìn đồng: [tổng, đã thu, trong đó không phải tiền mặt] */
    type Tien = [number, number, number?]
    /** [tình huống, phiếu gốc, phiếu mới, đơn giao cũ (thu hộ, phí), phí giao trong phiếu cũ → mới, phải ra (thu hộ, phí), 'giu' = để số cũ vì không suy ra chắc được, quầy phải nhắc thu ngân] */
    const CA_GIAO: [string, Tien, Tien, [number, number], [number, number] | null, [number, number], 'giu'?][] = [
        ['thu hộ bằng số nợ ⇒ theo số nợ mới', [300, 0], [500, 0], [300, 0], [0, 0], [500, 0]],
        ['phí trong phiếu 30k → 50k', [330, 0], [350, 0], [330, 30], [30, 50], [350, 50]],
        ['bỏ phí giao khỏi phiếu', [330, 0], [300, 0], [330, 30], [30, 0], [300, 0]],
        ['sửa thành đã trả đủ ⇒ thôi thu hộ', [300, 0], [300, 300], [300, 0], [0, 0], [0, 0]],
        ['phiếu trả đủ, không thu hộ, sửa thêm hàng còn nợ 100k', [300, 300], [400, 300], [0, 0], [0, 0], [100, 0]],
        // tài xế thu thêm phí ship không ghi trong phiếu
        ['thu hộ dôi đúng phí ship thu ngoài phiếu ⇒ giữ phần dôi', [300, 0], [500, 0], [330, 30], [0, 0], [530, 30]],
        ['trả đủ tiền hàng, phí ship thu ngoài, sửa thêm món trả đủ ⇒ vẫn chỉ thu phí', [200, 200], [300, 300], [30, 30], [0, 0], [30, 30]],
        ['… sửa thêm món còn nợ 100k ⇒ thu phí và phần nợ', [200, 200], [300, 200], [30, 30], [0, 0], [130, 30]],
        ['phí ship thu ngoài nay ghi vào phiếu nợ ⇒ không thu phí hai lần', [300, 0], [330, 0], [330, 30], [0, 30], [330, 30]],
        ['… ghi vào phiếu và khách trả đủ cả ⇒ thôi thu hộ', [300, 0], [330, 330], [330, 30], [0, 30], [0, 30]],
        ['… phiếu vốn đã trả đủ ⇒ không biết khách trả phí chưa, để nguyên', [200, 200], [230, 230], [30, 30], [0, 30], [30, 30], 'giu'],
        // phiếu ghi thu đủ, khách trả tiền hàng trước, tài xế chỉ thu phí ship
        ['chỉ thu phí ship, phí 30k → 50k', [230, 230], [250, 250], [30, 30], [30, 50], [50, 50]],
        ['chỉ thu phí ship, phí 30k → 60k', [230, 230], [260, 260], [30, 30], [30, 60], [60, 60]],
        ['chỉ thu phí ship, phí 50k → 30k', [250, 250], [230, 230], [50, 50], [50, 30], [30, 30]],
        ['chỉ thu phí ship, bỏ phí khỏi phiếu', [230, 230], [200, 200], [30, 30], [30, 0], [0, 0]],
        ['chỉ thu phí ship, thêm món trả đủ ⇒ vẫn chỉ thu phí', [230, 230], [330, 330], [30, 30], [30, 30], [30, 30]],
        ['… nay ghi phần phí là còn nợ ⇒ không cộng phí lần nữa', [230, 230], [230, 200], [30, 30], [30, 30], [30, 30], 'giu'],
        ['… thêm món ghi nợ đúng bằng phí ⇒ hai số tình cờ bằng nhau, vẫn phải nhắc', [230, 230], [260, 230], [30, 30], [30, 30], [30, 30], 'giu'],
        // phiếu ghi thu đủ mà tài xế đi thu cả phiếu
        ['tài xế thu cả phiếu bằng tiền mặt ⇒ theo tổng mới', [300, 300], [500, 500], [300, 0], [0, 0], [500, 0]],
        ['… phần thêm khách chuyển khoản ⇒ chỉ thu phần tiền mặt', [200, 200], [300, 300, 100], [200, 0], [0, 0], [200, 0]],
        ['… khách đổi sang chuyển khoản hết ⇒ thôi thu hộ', [200, 200], [200, 200, 200], [200, 0], [0, 0], [0, 0]],
        ['… phiếu cũ vốn là chuyển khoản ⇒ không đoán', [200, 200, 200], [300, 300], [200, 0], [0, 0], [200, 0], 'giu'],
        ['… sửa thành còn nợ thì không đoán', [300, 300], [500, 100], [300, 0], [0, 0], [300, 0], 'giu'],
        ['… lấy gấp đôi, phần thêm ghi nợ ⇒ hai số tình cờ bằng nhau, vẫn phải nhắc', [100, 100], [200, 100], [100, 0], [0, 0], [100, 0], 'giu'],
        ['ghi tay «không thu hộ», sửa thành đã trả đủ ⇒ không có gì phải nhắc', [300, 0], [300, 300], [0, 30], [0, 0], [0, 30]],
        ['thu hộ là số ghi tay ⇒ để nguyên', [300, 0], [500, 0], [200, 30], [0, 0], [200, 30], 'giu'],
        ['khách trả trước 30k mà vẫn thu hộ cả phiếu ⇒ không cộng phần thêm vào số ghi tay', [330, 30], [430, 30], [330, 30], [30, 30], [330, 30], 'giu'],
        ['ghi tay mà phí trong phiếu đổi ⇒ chỉ đổi phí', [300, 0], [550, 0], [200, 30], [30, 50], [200, 50], 'giu'],
        ['app máy tính không gửi phí giao ⇒ để nguyên hai số', [300, 0], [500, 0], [300, 20], null, [300, 20]],
    ]
    const suaCoGiao = async (goc: Tien, moi: Tien, don: any, phi: [number, number] | null, them: any = {}) => {
        const tien = ([tong, thu, khac = 0]: Tien) => ({
            total: tong * K, subtotal: tong * K, amountReceived: thu * K, status: thu < tong ? 'partial' : 'completed',
            payments: thu ? [{ type: 'cash', amount: (thu - khac) * K }, { type: 'transfer', amount: khac * K }].filter((k) => k.amount) : [{ type: 'credit', amount: tong * K }],
        })
        const s = soTrongBoNho()
        const g = await s.ban('A', 3, tien(goc))
        s.b.shippingOrder.ds.push({ id: 's1', code: 'SH-0001', transactionId: g.id, status: 'preparing', createdAt: truocPhieu(), ...don })
        s.b.warranty.ds.push({ id: 'bh1', transactionId: g.id })
        const than = { ...tien(moi), revisionOfId: g.id, ...(phi ? { phiGiao: { cu: phi[0] * K, moi: phi[1] * K } } : {}), ...them }
        const m = await s.ban('A', 5, than)
        return { s, g, m, than, don: s.b.shippingOrder.ds[0] }
    }
    for (const [ten, goc, moi, [cod, phi], phiPhieu, [codMoi, phiMoi], giu] of CA_GIAO) {
        const { s, g, m, don } = await suaCoGiao(goc, moi, { cod: cod * K, shippingFee: phi * K }, phiPhieu)
        const t = m.donGiaoTheo
        dung(`sửa phiếu có đơn giao: ${ten}`, don.transactionId === m.id && don.cod === codMoi * K && don.shippingFee === phiMoi * K && t?.code === 'SH-0001' && !!t.giuThuHo === !!giu && t.cod === don.cod && t.shippingFee === don.shippingFee && t.conNo === (moi[0] - moi[1]) * K, { don, t })
        if (ten !== CA_GIAO[0][0]) continue
        dung('… bảo hành của phiếu gốc cũng sang phiếu mới, nhật ký ghi một dòng sửa phiếu', s.b.warranty.ds[0].transactionId === m.id && s.b.auditLog.ds.filter((d) => d.action === 'revise').length === 1, s.b.auditLog.ds)
        // quầy web bản cũ, app máy tính vẫn gọi lệnh nối sau khi lưu
        const noi = await chayRoute(s.prisma, 'post', '/:id/revise', { newTransactionId: m.id, newReceiptNumber: m.receiptNumber }, g.id)
        dung('… máy bán bản cũ gọi thêm /revise ⇒ 200, không gì đổi, không thêm dòng nhật ký', noi.ma === 200 && don.cod === codMoi * K && don.transactionId === m.id && s.b.auditLog.ds.length === 1, { noi, don })
        const lan2 = await s.ban('A', 7, { revisionOfId: m.id, phiGiao: { cu: 0, moi: 0 } })
        dung('… sửa tiếp lần nữa ⇒ thu hộ theo phiếu cuối cùng', don.transactionId === lan2.id && don.cod === 700 * K && lan2.donGiaoTheo?.cod === 700 * K, don)
    }
    const daGiao = await suaCoGiao([300, 0], [500, 0], { cod: 300 * K, shippingFee: 0, status: 'delivered' }, [0, 0])
    dung('đơn giao đã giao xong ⇒ theo sang phiếu mới, số thu hộ giữ nguyên, quầy không báo gì', daGiao.don.transactionId === daGiao.m.id && daGiao.don.cod === 300 * K && daGiao.m.donGiaoTheo === null, daGiao.don)
    const giaoHut = await suaCoGiao([300, 0], [500, 0], { cod: 300 * K, shippingFee: 0, status: 'failed' }, [0, 0])
    dung('đơn giao hụt, còn bấm «Giao lại» được ⇒ thu hộ theo phiếu mới, quầy có báo', giaoHut.don.transactionId === giaoHut.m.id && giaoHut.don.cod === 500 * K && giaoHut.m.donGiaoTheo?.cod === 500 * K, giaoHut.don)
    // Phiếu có hai đơn giao (giao hụt rồi lập đơn khác): đổi và báo theo đơn còn phải đi
    for (const [ten, cu, sau, doi] of [
        ['đơn đầu giao hụt, đơn sau đã giao xong ⇒ không đổi, không báo theo đơn hụt', 'failed', 'delivered', null],
        ['đơn đầu «Giao lại» đang đi, đơn sau đã giao xong ⇒ đổi đơn đang đi', 'out_for_delivery', 'delivered', 's1'],
        ['đơn đầu «Giao lại» đang đi, đơn sau giao hụt ⇒ đổi đơn đang đi', 'out_for_delivery', 'failed', 's1'],
        ['hai đơn đều giao hụt ⇒ đổi đơn mới nhất', 'failed', 'failed', 's2'],
    ] as const) {
        const so = soTrongBoNho(), goc = await so.ban('A', 3), don = so.b.shippingOrder.ds
        for (const [id, status, phut] of [['s1', cu, 3], ['s2', sau, 2]] as const) don.push({ id, code: id, transactionId: goc.id, status, cod: 300 * K, shippingFee: 0, createdAt: new Date(Date.now() - phut * 60_000) })
        const moi = await so.ban('A', 5, { revisionOfId: goc.id, phiGiao: { cu: 0, moi: 0 } })
        dung(ten, don.every((d) => d.transactionId === moi.id && d.cod === (d.id === doi ? 500 : 300) * K) && (moi.donGiaoTheo?.code ?? null) === doi, { don, tra: moi.donGiaoTheo })
    }
    const haiBuoc = soTrongBoNho()
    const gocHaiBuoc = await haiBuoc.ban('A', 3)
    haiBuoc.b.shippingOrder.ds.push({ id: 's1', code: 'SH-0001', transactionId: gocHaiBuoc.id, status: 'preparing', createdAt: truocPhieu(), cod: 300 * K, shippingFee: 0 })
    const moiHaiBuoc = await haiBuoc.sua(true, gocHaiBuoc, 'A', 5)
    dung('app Android (lập phiếu rồi mới /revise) ⇒ đơn giao vẫn theo sang, nhật ký một dòng', haiBuoc.b.shippingOrder.ds[0].transactionId === moiHaiBuoc.id && haiBuoc.b.auditLog.ds.filter((d) => d.action === 'revise').length === 1, haiBuoc.b.shippingOrder.ds[0])
    dung('bán mới ⇒ câu trả lời không có donGiaoTheo', !('donGiaoTheo' in moiHaiBuoc), moiHaiBuoc)
    // Mất câu trả lời rồi gửi lại, hoặc hỏi lại theo mã lượt: vẫn phải nói được đơn giao đang thu hộ bao nhiêu
    const maLuotBan = 'cphieusua0000000000000001'
    const guiLai = await suaCoGiao([300, 0], [500, 0], { cod: 300 * K, shippingFee: 0 }, [0, 0], { maLuotBan })
    const lan2 = await guiLai.s.ban('A', 5, guiLai.than)
    dung('gửi lại đúng lượt sửa phiếu ⇒ cùng phiếu, đơn giao không đổi thêm lần nữa', lan2.daCo === true && lan2.id === guiLai.m.id && guiLai.don.cod === 500 * K && lan2.donGiaoTheo?.cod === 500 * K, { lan2, don: guiLai.don })
    const hoiLai = await chayRoute(guiLai.s.prisma, 'get', '/luot-ban/:ma', {}, maLuotBan)
    dung('hỏi lại theo mã lượt ⇒ có số đơn giao, thu hộ', hoiLai.than?.data?.phieu?.donGiaoTheo?.code === 'SH-0001' && hoiLai.than.data.phieu.donGiaoTheo.cod === 500 * K, hoiLai.than)
    const gioKhac = await guiLai.s.ban('A', 6, { ...guiLai.than, total: 600 * K, subtotal: 600 * K }).then(() => null, (e) => String(e))
    dung('gửi lại với giỏ khác ⇒ 409, tóm tắt phiếu có đơn giao', /LUOT_DA_GHI/.test(gioKhac || '') && /"donGiaoTheo":\{"[^}]*"cod":500000/.test(gioKhac || ''), gioKhac)
    for (const thieu of ['Warranty', 'ShippingOrder']) {
        const s = soTrongBoNho()
        const g = await s.ban('A', 3)
        s.b.shippingOrder.ds.push({ id: 's1', code: 'SH-0001', transactionId: g.id, status: 'preparing', createdAt: truocPhieu(), cod: 300 * K, shippingFee: 0 })
        s.b.warranty.ds.push({ id: 'bh1', transactionId: g.id })
        s.b.$queryRawUnsafe = async (sql: string) => coBang(sql).filter((d) => d.bang !== thieu)
        const m = await s.ban('A', 5, { revisionOfId: g.id, phiGiao: { cu: 0, moi: 0 } })
        const [o, conLaiO] = thieu === 'Warranty' ? [s.b.warranty.ds[0], s.b.shippingOrder.ds[0]] : [s.b.shippingOrder.ds[0], s.b.warranty.ds[0]]
        dung(`${thieu === 'Warranty' ? 'bảng bảo hành' : 'bảng đơn giao'} ở cửa hàng chưa có cột nối phiếu ⇒ vẫn sửa được phiếu, không đụng bảng đó`, o.transactionId === g.id && conLaiO.transactionId === m.id, { o, conLaiO })
    }
    const hong = taoPrismaGia(phieuGoc())
    const giaoHong: any = new Proxy({}, { get: (_t, m: string) => (m === '$transaction' ? (lam: any) => hong.prisma.$transaction((tx: any) => lam(new Proxy({}, { get: (_x, k: string) => (k === 'shippingOrder' ? { updateMany: async () => { throw new Error('CSDL chập chờn') } } : tx[k]) }))) : hong.prisma[m]) })
    const khongLuu = await chayRoute(giaoHong, 'post', '/', banSua(), 'g1')
    dung('chuyển đơn giao hỏng ⇒ lùi cả phiếu, báo lỗi, không lưu nửa vời', khongLuu.ma >= 500 && hong.ghi.some((x) => x.ten === 'LÙI') && !hong.ghi.some((x) => x.ten === 'auditLog.create'), { ma: khongLuu.ma, ten: hong.ghi.map((x) => x.ten) })
    for (const phiGiao of [{ cu: -1, moi: 0 }, { cu: '30000', moi: 0 }, { cu: 30000 }]) {
        const x = await goi('post', '/', banSua({ phiGiao }), phieuGoc())
        dung(`phiGiao ${JSON.stringify(phiGiao)} ⇒ 400, không lưu`, x.ma === 400 && !x.co('$transaction'), { ma: x.ma, than: x.than })
    }

    console.log(`\n${tong - loi}/${tong} ca đạt${loi ? ` — ${loi} HỎNG` : ''}`)
    process.exit(loi ? 1 : 0)
}
main().catch((e) => { console.error(e); process.exit(1) })
