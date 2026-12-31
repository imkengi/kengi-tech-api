/**
 * QUẦY BÁN GIẢ — 31/12/2026: một cửa hàng có một phiếu bán, đủ bảng để chạy các tuyến THẬT của trả hàng, giảm giá sau bán, huỷ phiếu.
 * Dùng chung cho check-huy-phieu-tra và check-giam-gia-hang-ban. `chup` gom mọi con số mà một lần trả / giảm giá đụng tới để so trước và sau.
 */
import transactionsRouter from '../src/routes/transactions'
import returnsRouter from '../src/routes/returns'
import { csdlGia } from './gia-csdl'

export type O = Record<string, any>
export const HANG: O[] = [
    { id: 'p1', name: 'Hàng A', sku: 'A', stock: 50, costPrice: 40000, productType: 'product' },
    { id: 'p2', name: 'Hàng B', sku: 'B', stock: 50, costPrice: 25000, productType: 'product' },
    { id: 'noi', name: 'Nồi', sku: 'NOI', stock: 50, costPrice: 70000, productType: 'product', baseUnit: 'Cái' },
    { id: 'dv', name: 'Công lắp', sku: 'DV', stock: 0, costPrice: 0, productType: 'service' },
]
export const mon = (id: string, productId: string, quantity: number, unitPrice: number, them: O = {}) => {
    const sp = HANG.find(h => h.id === productId)!
    return { id, productId, productName: sp.name, sku: sp.sku, quantity, baseQuantity: quantity, unitPrice, discount: 0, lineTotal: quantity * unitPrice, ...them }
}
export function moCuaHang(items: O[], ban: O = {}, them: Record<string, O[]> = {}) {
    const subtotal = items.reduce((s, i) => s + i.lineTotal, 0), total = subtotal + (ban.tax || 0), luc = new Date(Date.now() - 86400_000)
    /** Phiếu trả đã có tờ hoá đơn điều chỉnh gửi cơ quan thuế */
    const daDieuChinh = new Set<string>()
    const db = csdlGia({
        branch: [{ id: 'cn1', name: 'Chính', isMainBranch: true }],
        warehouse: [
            { id: 'w1', type: 'main', isDefault: true, branchId: 'cn1', isActive: true }, { id: 'hu', type: 'damaged', branchId: 'cn1', isActive: true },
            { id: 'khoXe', type: 'mobile', branchId: 'cn1', isActive: true },
        ],
        product: HANG, unitConversion: [{ id: 'qd', productId: 'noi', fromUnit: 'Cái', toUnit: 'Thùng', conversionRate: 6 }],
        warehouseStock: HANG.map(h => ({ id: `ws-${h.id}`, warehouseId: 'w1', productId: h.id, quantity: h.stock })),
        customer: [{ id: 'k1', name: 'Chị Lan', phone: '0900000001', debt: ban.status === 'partial' ? total - (ban.amountReceived || 0) : 0, totalPurchases: total, totalOrders: 3 }],
        user: [{ id: 'u1', name: 'Chủ Thử' }],
        transaction: [{
            id: 't1', receiptNumber: 'HD-000123', status: 'completed', branchId: 'cn1', customerId: null, customerName: 'Khách lẻ', subtotal, total, discount: 0, discountType: 'fixed', tax: 0,
            amountReceived: total, createdAt: luc, transactionDate: luc, returnedAt: null, returnReason: null, createdByName: 'Chủ Thử', channel: 'direct', notes: null, vatStatus: 'none', ...ban,
        }],
        transactionItem: items.map(i => ({ transactionId: 't1', ...i })), payment: [{ id: 'tt1', transactionId: 't1', type: 'cash', amount: total }],
        ...them,
    }, {
        sql: (cau, ts) => {
            if (cau.includes(`to_regclass('"EInvoice"')`)) return [{ co: db.bang('eInvoice').length > 0 }]
            if (cau.includes('ro.code = ANY($1::text[])')) return db.bang('returnOrder').filter(r => ts[0].includes(r.code) && r.status !== 'cancelled' && !daDieuChinh.has(r.code)).map(r => ({
                ...db.bang('eInvoice')[0], nguonDong: 'tra', receiptNumber: r.originalInvoice, txTotal: total, returnId: r.id, returnCode: r.code, returnStatus: r.status, refundAmount: r.totalRefund,
                returnTotal: r.totalRefund, returnedAt: r.createdAt,
            }))
            return undefined
        },
    })
    return { ...db, daDieuChinh, ton: (id: string) => db.bang('product').find(x => x.id === id)!.stock, hu: (id: string) => db.bang('warehouseStock').find(x => x.warehouseId === 'hu' && x.productId === id)?.quantity ?? 0 }
}
export type CuaHang = ReturnType<typeof moCuaHang>

export async function goi(ch: CuaHang, router: any, method: string, duong: string, o: { id?: string; body?: O; headers?: O; query?: O } = {}) {
    const buoc: Function[] = router.stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []
    if (!buoc.length) throw new Error(`không thấy tuyến ${method} ${duong}`)
    const req: any = {
        params: { id: o.id }, body: o.body ?? {}, query: o.query ?? {}, headers: o.headers ?? {}, method: method.toUpperCase(), originalUrl: '/api/thu', storePrisma: ch.prisma,
        user: { userId: 'u1', email: 'a@b.c', role: 'admin', storeSchema: 'store_thu', branchId: 'cn1', isMainBranch: true },
    }
    const res: any = { ma: 200, than: null, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }   // bỏ authMiddleware
    return { ma: res.ma as number, d: res.than as any }
}
export const tra = async (ch: CuaHang, chon: Array<[string, number, O?]> | null, them: O = {}, headers: O = {}) => {
    const r = await goi(ch, transactionsRouter, 'put', '/:id/return', { id: 't1', headers, body: { reason: 'Khách đổi ý', ...(chon ? { returnItems: chon.map(([dongId, quantity, x]) => ({ dongId, quantity, ...x })) } : {}), ...them } })
    return { ...r, ro: r.d?.data?.returnOrder as any }
}
export const huy = (ch: CuaHang, id: string, body: O = { lyDo: 'Chọn nhầm món' }) => goi(ch, returnsRouter, 'put', '/:id/cancel', { id, body })
export const xemPhieu = async (ch: CuaHang) => (await goi(ch, transactionsRouter, 'get', '/:id', { id: 't1' })).d.data
export const cuaPhieu = (ch: CuaHang, id: string) => ch.bang('returnOrder').find(r => r.id === id)!

/** Mọi con số một lần trả đụng tới */
export function chup(ch: CuaHang): string {
    const so: Record<string, number> = {}
    for (const j of ch.bang('journalEntry')) { so[j.debitAccount] = (so[j.debitAccount] || 0) + j.amount; so[j.creditAccount] = (so[j.creditAccount] || 0) - j.amount }
    const t = ch.bang('transaction')[0], k = ch.bang('customer')[0], c = ch.bang('salesTrip')[0]
    return JSON.stringify({
        so: Object.entries(so).filter(([, v]) => v).sort(), ton: ch.bang('product').map(p => [p.id, p.stock]),
        kho: ch.bang('warehouseStock').filter(w => w.quantity).map(w => `${w.warehouseId}/${w.productId}=${w.quantity}`).sort(), lo: ch.bang('damagedEntry').map(l => [l.productId, l.conLai]),
        phieu: [t.status, t.returnedAt, t.returnReason, t.amountReceived], khach: [k.debt, k.totalPurchases, k.totalOrders],
        xe: c && [c.totalSold, c.totalRevenue, ch.bang('salesTripItem').map(i => i.soldQty)],
        the: ch.bang('product').map(p => ch.bang('inventoryTransaction').filter(x => x.productId === p.id && x.type !== 'dispose').reduce((s, x) => s + x.quantity, 0)),
    })
}
export const mon2 = () => [mon('d1', 'p1', 5, 100000), mon('d2', 'p2', 2, 60000)]
