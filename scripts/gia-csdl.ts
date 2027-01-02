/**
 * CSDL GIẢ CÓ TRẠNG THÁI — 31/12/2026, cho bộ kiểm chạy nguyên một luồng ghi (lập phiếu rồi huỷ phiếu).
 *
 * Kho giả trả lời sẵn từng câu thì không thấy được «huỷ xong có về y như trước không». Ở đây mỗi bảng là một mảng: ghi là ghi thật, đọc là đọc lại đúng dòng
 * đó, hỏng giữa $transaction thì mọi bảng quay về trước giao dịch như Postgres. Chỉ trả cột được chọn: mã nguồn đọc cột quên select thì ca kiểm phải đỏ.
 */
import { khopWhere } from './gia-hang-tra'

type Dong = Record<string, any>

/** bảng → khoá quan hệ → [bảng kia, cột khoá ngoại, nhiều dòng?] */
const QUAN_HE: Record<string, Record<string, [string, string, boolean]>> = {
    transaction: { items: ['transactionItem', 'transactionId', true], payments: ['payment', 'transactionId', true], customer: ['customer', 'customerId', false] },
    eInvoice: { items: ['eInvoiceItem', 'eInvoiceId', true] },
    transactionItem: { product: ['product', 'productId', false] },
    eInvoiceItem: { eInvoice: ['eInvoice', 'eInvoiceId', false] },
    returnOrder: { items: ['returnItem', 'returnOrderId', true] },
    supplierReturn: { items: ['supplierReturnItem', 'returnId', true] },
    product: { unitConversions: ['unitConversion', 'productId', true], category: ['category', 'categoryId', false] },
    salesTrip: { items: ['salesTripItem', 'tripId', true], vehicle: ['vehicle', 'vehicleId', false], warehouse: ['warehouse', 'warehouseId', false] },
}
const MAC_DINH: Record<string, Dong> = {
    returnItem: { restocked: false, disposed: false, condition: null, returnReason: null, productId: null, sku: null },
    returnOrder: { transactionId: null, channelId: null, notes: null, branchId: null },
    warehouseStock: { quantity: 0 },
    eInvoice: { invoiceType: 'SALE' },
}

export function csdlGia(dauVao: Record<string, Dong[]>, o: { sql?: (cau: string, ts: any[]) => any } = {}) {
    let bang: Record<string, Dong[]> = structuredClone(dauVao), dem = 0, dongHo = 0, so = 0
    const goi: string[] = [], chen = new Map<string, () => void>()
    const cua = (t: string) => (bang[t] ??= [])
    const luc = () => new Date(dongHo = Math.max(dongHo + 1, Date.now()))   // không bao giờ trùng nhau: sắp theo giờ luôn ra một thứ tự
    /** `{ warehouseId_productId: { … } }` ⇒ hai cột */
    const phang = (w: any): any => Object.assign({}, ...Object.entries(w || {}).map(([k, v]: [string, any]) => /^[a-zA-Z]+_[a-zA-Z]+$/.test(k) ? v : { [k]: v }))
    /** Khớp điều kiện, kể cả lọc theo quan hệ một (`eInvoiceItem.where.eInvoice`) */
    const khop = (t: string, r: Dong, w: any): boolean => {
        const con = Object.entries(phang(w)), qh = QUAN_HE[t] || {}, laQh = ([k]: [string, any]) => !!qh[k] && !qh[k][2]
        return khopWhere(r, Object.fromEntries(con.filter(x => !laQh(x)))) && con.filter(laQh).every(([k, v]) => { const x = cua(qh[k][0]).find(y => y.id === r[qh[k][1]]); return !!x && khop(qh[k][0], x, v) })
    }
    const lay = (t: string, r: Dong, a: any): Dong => {
        const qh = QUAN_HE[t] || {}
        const noi = (k: string, con: any) => {
            const [kia, cot, nhieu] = qh[k]
            const c = con === true ? {} : con
            if (nhieu) return doc(kia, { ...c, where: { ...c.where, [cot]: r.id } })
            const x = cua(kia).find(y => y.id === r[cot])
            return x ? lay(kia, x, c) : null
        }
        const chon = (ds: any) => Object.entries(ds || {}).filter(([, v]) => v)
        if (a?.select) return Object.fromEntries(chon(a.select).map(([k, v]) => [k, qh[k] ? noi(k, v) : structuredClone(r[k] ?? null)]))
        return { ...structuredClone(r), ...Object.fromEntries(chon(a?.include).map(([k, v]) => [k, noi(k, v)])) }
    }
    const doc = (t: string, a: any = {}): Dong[] => {
        let ds = cua(t).filter(r => khop(t, r, a.where))
        for (const x of [a.orderBy || []].flat().reverse()) {
            const [cot, chieu] = Object.entries(x)[0]
            ds = [...ds].sort((p, q) => (p[cot] > q[cot] ? 1 : p[cot] < q[cot] ? -1 : 0) * (chieu === 'desc' ? -1 : 1))
        }
        return ds.slice(a.skip || 0, a.take ? (a.skip || 0) + a.take : undefined).map(r => lay(t, r, a))
    }
    const ap = (r: Dong, data: any) => {
        for (const [k, v] of Object.entries(data || {}) as Array<[string, any]>) {
            if (v === undefined) continue
            if (v && typeof v === 'object' && 'increment' in v) r[k] = (Number(r[k]) || 0) + v.increment
            else if (v && typeof v === 'object' && 'decrement' in v) r[k] = (Number(r[k]) || 0) - v.decrement
            else r[k] = v
        }
        if (r.updatedAt !== undefined && data?.updatedAt === undefined) r.updatedAt = luc()
        return r
    }
    const loiPrisma = (code: string, cau: string) => Object.assign(new Error(cau), { code })
    const tao = (t: string, data: any): Dong => {
        const r: Dong = { id: `${t}-${++dem}`, createdAt: luc(), ...MAC_DINH[t] }, qh = QUAN_HE[t] || {}
        if (t === 'eInvoice') r.updatedAt = r.createdAt
        for (const [k, v] of Object.entries(data)) if (v !== undefined && !qh[k]) r[k] = v
        if (t === 'journalEntry' && cua(t).some(x => x.reference === r.reference)) throw loiPrisma('P2002', 'Unique constraint failed on reference')
        cua(t).push(r)
        for (const [k, [kia, cot]] of Object.entries(qh)) for (const x of [data[k]?.create || []].flat()) tao(kia, { ...x, [cot]: r.id })
        return r
    }
    const mot = (t: string, w: any) => cua(t).find(r => khopWhere(r, phang(w)))
    const phaiCo = (t: string, w: any) => { const r = mot(t, w); if (!r) throw loiPrisma('P2025', `Record not found: ${t}`); return r }
    const nhieu = (t: string, w: any, lam: (r: Dong) => void) => { const ds = cua(t).filter(r => khopWhere(r, phang(w))); ds.forEach(lam); return { count: ds.length } }
    const bo = (t: string, r: Dong) => { bang[t] = cua(t).filter(x => x !== r) }
    const cong = (ds: Dong[], a: any) => ({
        _sum: Object.fromEntries(Object.keys(a._sum || {}).map(k => [k, ds.length ? ds.reduce((s, r) => s + (Number(r[k]) || 0), 0) : null])), _count: a._count === true ? ds.length : { _all: ds.length },
    })
    const VIEC: Record<string, (t: string, a: any) => any> = {
        aggregate: (t, a) => cong(cua(t).filter(r => khop(t, r, a.where)), a),
        groupBy: (t, a) => {
            const nhom = new Map<string, Dong[]>()
            for (const r of cua(t).filter(r => khop(t, r, a.where))) { const k = JSON.stringify(a.by.map((c: string) => r[c] ?? null)); nhom.set(k, [...(nhom.get(k) || []), r]) }
            return [...nhom.values()].map(ds => ({ ...Object.fromEntries(a.by.map((c: string) => [c, ds[0][c] ?? null])), ...cong(ds, a) }))
        },
        findMany: doc,
        findFirst: (t, a) => doc(t, { ...a, take: 1 })[0] ?? null,
        findUnique: (t, a) => doc(t, a)[0] ?? null,
        count: (t, a) => doc(t, { where: a?.where }).length,
        create: (t, a) => lay(t, tao(t, a.data), a),
        update: (t, a) => lay(t, ap(phaiCo(t, a.where), a.data), a),
        updateMany: (t, a) => nhieu(t, a.where, r => ap(r, a.data)),
        delete: (t, a) => { const r = phaiCo(t, a.where); bo(t, r); return r },
        deleteMany: (t, a) => nhieu(t, a?.where, r => bo(t, r)),
        upsert: (t, a) => { const r = mot(t, a.where); return lay(t, r ? ap(r, a.update) : tao(t, a.create), a) },
    }
    const prisma: any = new Proxy({}, {
        get: (_m, t: string) => {
            if (t === 'then') return undefined
            if (t === '$executeRawUnsafe') return async () => 0
            if (t === '$queryRawUnsafe') return async (cau: string, ...ts: any[]) => {
                const kq = o.sql?.(cau, ts)
                if (kq !== undefined) return kq
                if (/is_called/.test(cau)) return [{ is_called: true }]
                if (/nextval/.test(cau)) return [{ n: ++so }]
                throw new Error(`SQL lạ trong CSDL giả: ${cau.slice(0, 90)}`)
            }
            if (t === '$transaction') return async (f: any) => {
                if (typeof f !== 'function') return Promise.all(f)
                const truoc = structuredClone(bang)
                try { return await f(prisma) } catch (e) { bang = truoc; throw e }
            }
            return new Proxy({}, {
                get: (_f, viec: string) => async (a?: any) => {
                    const ten = `${t}.${viec}`, lam = chen.get(ten)
                    if (lam) { chen.delete(ten); lam() }
                    goi.push(ten)
                    if (!VIEC[viec]) throw new Error(`CSDL giả chưa làm được ${ten}`)
                    return VIEC[viec](t, a)
                },
            })
        },
    })
    return {
        prisma, goi,
        /** Dòng thật của bảng (sửa được tại chỗ) */
        bang: cua,
        /** Chen một việc của «người khác» ngay trước lần gọi kế tiếp của câu này, vd 'returnOrder.updateMany' */
        chen: (ten: string, lam: () => void) => { chen.set(ten, lam) },
    }
}
