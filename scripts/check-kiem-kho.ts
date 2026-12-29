/**
 * CA KIỂM — kiểm kho nhiều mã (lib/kiemKho.ts). Chạy: npm run check:kiem-kho
 * Mặc định dùng Prisma giả trong bộ nhớ (có hoàn tác giao dịch). KIEM_KHO_SCHEMA=<schema nháp> ⇒ chạy cùng kịch bản trên Prisma
 * thật; CHỈ nhận CSDL ở 127.0.0.1 vì kịch bản xoá và ghi dữ liệu.
 */
import fs from 'fs'
import path from 'path'
import {
    taoPhieu, themHang, ghiSoDem, docDongDem, boHang, huyPhieuKiem, chotPhieu, lyDoChanChot, chiNhanhKiem, tonMay, LoiKiemKho, TRAN_MA,
} from '../src/lib/kiemKho'
import { adjustSellableStock } from '../src/lib/warehouseHelper'

let dat = 0
const hong: string[] = []
const ca = (ten: string, dung: boolean, them?: any) => { if (dung) dat++; else { hong.push(ten); console.log('  ✗', ten, them === undefined ? '' : JSON.stringify(them)) } }
async function loi(f: () => Promise<any>): Promise<LoiKiemKho | null> { try { await f(); return null } catch (e: any) { if (e instanceof LoiKiemKho) return e; throw e } }

// ─── Prisma giả ───
const CHA: Record<string, [string, string]> = { count: ['inventoryCount', 'countId'] }
const MAC_DINH: Record<string, any> = {
    inventoryCountItem: { systemQty: 0, countedQty: null, variance: 0, notes: null },
    inventoryCount: { totalItems: 0, surplusCount: 0, shortageCount: 0, warehouseId: null, notes: null, branchId: null },
    product: { mergedIntoId: null, productType: 'goods', stock: 0, costPrice: 0 },
}
function prismaGia() {
    let kho: Record<string, any[]> = {}
    let dem = 0
    const khop = (r: any, w: any): boolean => Object.entries(w || {}).every(([k, v]: [string, any]) => {
        if (k === 'NOT') return !khop(r, v)
        if (k === 'AND') return v.every((x: any) => khop(r, x))
        if (k === 'OR') return v.some((x: any) => khop(r, x))
        if (CHA[k]) { const [b, c] = CHA[k]; return (kho[b] || []).some(x => x.id === r[c] && khop(x, v)) }
        if (/^[a-zA-Z]+_[a-zA-Z]+$/.test(k)) return khop(r, v)
        const o = r[k] ?? null
        if (v === undefined) return true
        if (v === null || typeof v !== 'object') return o === v
        if ('in' in v) return v.in.includes(o)
        if ('not' in v) return o !== v.not
        if ('startsWith' in v) return String(o).startsWith(v.startsWith)
        if ('gt' in v) return o > v.gt
        throw new Error('prisma giả chưa hỗ trợ: ' + JSON.stringify({ [k]: v }))
    })
    const doi = (r: any, d: any) => { for (const [k, v] of Object.entries<any>(d)) r[k] = v && typeof v === 'object' && 'increment' in v ? r[k] + v.increment : v && typeof v === 'object' && 'decrement' in v ? r[k] - v.decrement : v }
    const bang = (t: string) => {
        const ds = () => (kho[t] ||= [])
        const tao = (data: any) => {
            if (t === 'inventoryCount' && ds().some(x => x.code === data.code)) throw Object.assign(new Error('unique'), { code: 'P2002' })
            const r = { id: `${t}-${++dem}`, createdAt: new Date(), ...MAC_DINH[t], ...data }; ds().push(r); return { ...r }
        }
        return {
            findMany: async (o: any = {}) => {
                const ra = ds().filter(r => khop(r, o.where)).map(r => ({ ...r }))
                const s = o.orderBy && Object.keys(o.orderBy)[0]
                return s ? ra.sort((a, b) => (a[s] < b[s] ? -1 : a[s] > b[s] ? 1 : 0)) : ra
            },
            findFirst: async (o: any = {}) => { const r = ds().find(x => khop(x, o.where)); return r ? { ...r } : null },
            findUnique: async (o: any) => { const r = ds().find(x => khop(x, o.where)); return r ? { ...r } : null },
            count: async (o: any = {}) => ds().filter(r => khop(r, o.where)).length,
            create: async (o: any) => tao(o.data),
            createMany: async (o: any) => { o.data.forEach(tao); return { count: o.data.length } },
            update: async (o: any) => { const r = ds().find(x => khop(x, o.where)); if (!r) throw Object.assign(new Error('P2025'), { code: 'P2025' }); doi(r, o.data); return { ...r } },
            updateMany: async (o: any) => { const m = ds().filter(r => khop(r, o.where)); m.forEach(r => doi(r, o.data)); return { count: m.length } },
            deleteMany: async (o: any = {}) => { const n = ds().length; kho[t] = ds().filter(r => !khop(r, o.where)); return { count: n - kho[t].length } },
            upsert: async (o: any) => { const r = ds().find(x => khop(x, o.where)); if (r) { doi(r, o.update); return { ...r } } return tao(o.create) },
        }
    }
    const p: any = new Proxy({}, {
        get: (_t, k: string) => {
            if (k === 'then') return undefined
            if (k === '$transaction') return async (f: any) => { const luu = structuredClone(kho); try { return await f(p) } catch (e) { kho = luu; throw e } }
            return bang(k)
        },
    })
    return p
}

async function kichBan(db: any) {
    const TX = { timeout: 60_000 }
    const trong = <T,>(f: (tx: any) => Promise<T>): Promise<T> => db.$transaction(f, TX)
    for (const t of ['inventoryCountItem', 'inventoryCount', 'journalEntry', 'inventoryTransaction', 'warehouseStock', 'warehouse', 'kiotVietConfig', 'product', 'category', 'branch']) await db[t].deleteMany({})
    await db.branch.create({ data: { id: 'cn1', name: 'Chính', code: 'CN1', isMainBranch: true, status: 'active' } })
    await db.category.create({ data: { id: 'g1', name: 'Nhóm 1' } })
    const sp = (id: string, stock: number, them: any = {}) => db.product.create({ data: { id, name: `Hàng ${id}`, sku: id.toUpperCase(), stock, costPrice: 1000, sellingPrice: 2000, baseUnit: 'Cái', categoryId: 'g1', ...them } })
    await sp('a', 10); await sp('b', 5); await sp('c', 0); await sp('d', -3); await sp('dv', 0, { productType: 'service' }); await sp('gop', 4, { mergedIntoId: 'a' })
    await db.warehouse.create({ data: { id: 'k1', name: 'Kho chính', code: 'K1', type: 'main', isDefault: true, isActive: true, branchId: 'cn1' } })
    for (const [i, q] of [['a', 10], ['b', 5], ['c', 0], ['d', -3]] as const) await db.warehouseStock.create({ data: { warehouseId: 'k1', productId: i, productName: i, quantity: q } })
    const nguoi = { id: null, ten: 'Người kiểm' }
    const cn = await chiNhanhKiem(db, null)
    ca('chi nhánh mặc định = chính', cn?.id === 'cn1')
    const ton = async (id: string) => (await db.product.findUnique({ where: { id } })).stock
    const tonKho = async (id: string, k = 'k1') => (await db.warehouseStock.findFirst({ where: { warehouseId: k, productId: id } }))?.quantity
    const dong = async (phieuId: string, id: string) => db.inventoryCountItem.findFirst({ where: { countId: phieuId, refId: id } })

    const p1 = await taoPhieu(db, { cn, ghiChu: ' Kệ A ', nguoi }), p2 = await taoPhieu(db, { cn, nguoi })
    ca('mã phiếu nối số', /^KK-\d{8}-001$/.test(p1.code) && p2.code.endsWith('-002') && p1.notes === 'Kệ A')

    // ── thêm hàng ──
    let r = await trong(tx => themHang(tx, { phieuId: p1.id, cn, danhMuc: ['g1'] }))
    ca('thêm theo nhóm: bỏ dịch vụ + mã đã gộp', r.them === 4 && r.daCo === 0, r)
    r = await trong(tx => themHang(tx, { phieuId: p1.id, cn, productIds: ['a', 'b'] }))
    ca('thêm lại không nhân đôi', r.them === 0 && r.daCo === 2 && (await db.inventoryCountItem.count({ where: { countId: p1.id } })) === 4)
    r = await trong(tx => themHang(tx, { phieuId: p2.id, cn, danhMuc: ['g1'], chiConTon: true }))
    ca('chỉ mã khác 0 (gồm tồn âm)', r.them === 3, r)
    ca('không chọn gì ⇒ 400', (await loi(() => trong(tx => themHang(tx, { phieuId: p1.id, cn }))))?.http === 400)
    ca('chỉ có dịch vụ ⇒ 404', (await loi(() => trong(tx => themHang(tx, { phieuId: p1.id, cn, productIds: ['dv'] }))))?.http === 404)

    // ── số đếm ──
    ca('chưa đếm mã nào thì không chốt, phiếu còn nháp', (await loi(() => chotPhieu(db, { phieuId: p1.id, cn, nguoi })))?.http === 400
        && (await db.inventoryCount.findUnique({ where: { id: p1.id } })).status === 'draft')
    const dem = (phieuId: string, ds: any[]) => trong(tx => ghiSoDem(tx, { phieuId, cn, dong: docDongDem(ds) }))
    await dem(p1.id, [{ productId: 'a', soDem: 8 }, { productId: 'b', soDem: 5 }, { productId: 'd', soDem: 2, ghiChu: 'kệ dưới' }])
    let a = await dong(p1.id, 'a'); ca('chụp tồn lúc đếm', a.systemQty === 10 && a.variance === -2)
    let d = await dong(p1.id, 'd'); ca('tồn máy âm', d.systemQty === -3 && d.variance === 5 && d.notes === 'kệ dưới')
    await trong(tx => adjustSellableStock(tx, 'a', 'cn1', -3)) // quầy bán 3 cái sau khi đếm
    await dem(p1.id, [{ productId: 'a', soDem: 9 }])
    a = await dong(p1.id, 'a'); ca('sửa số giữ mốc cũ', a.systemQty === 10 && a.variance === -1)
    await dem(p1.id, [{ productId: 'c', cong: 1 }]); await dem(p1.id, [{ productId: 'c', cong: 1 }])
    let c = await dong(p1.id, 'c'); ca('quét cộng dồn', c.countedQty === 2 && c.variance === 2)
    await dem(p1.id, [{ productId: 'c', soDem: null }]); c = await dong(p1.id, 'c'); ca('đưa về chưa đếm', c.countedQty === null && c.variance === 0)
    for (const x of [1.5, -1, '3', NaN]) ca(`số đếm sai ${x} ⇒ 400`, (await loi(async () => docDongDem([{ productId: 'a', soDem: x }])))?.http === 400)
    ca('cộng xuống dưới 0 ⇒ 400', (await loi(() => dem(p1.id, [{ productId: 'b', cong: -9 }])))?.http === 400)
    ca('mã ngoài phiếu ⇒ 404', (await loi(() => dem(p1.id, [{ productId: 'gop', soDem: 1 }])))?.http === 404)
    ca('quá trần dòng ⇒ 400', (await loi(async () => docDongDem(Array.from({ length: TRAN_MA + 1 }, () => ({ productId: 'a', soDem: 1 })))))?.http === 400)

    // ── phiếu nháp thứ hai đếm cùng mã trước lượt chốt ──
    await dem(p2.id, [{ productId: 'a', soDem: 6 }]) // tồn máy đang 7
    // ── chốt ──
    const kq = await chotPhieu(db, { phieuId: p1.id, cn, nguoi })
    ca('đếm / chưa đếm / khớp / thừa / thiếu', kq.soDem === 3 && kq.chuaDem === 1 && kq.khop === 1 && kq.thua === 1 && kq.thieu === 1 && kq.chuaVaoSo === 0, kq)
    ca('giá trị lệch', kq.giaTriThua === 5000 && kq.giaTriThieu === 1000)
    ca('áp CHÊNH LỆCH, giữ hàng bán lúc đếm (10−3−1)', (await ton('a')) === 6 && (await tonKho('a')) === 6, await ton('a'))
    ca('mã khớp và mã chưa đếm giữ nguyên', (await ton('b')) === 5 && (await ton('c')) === 0)
    ca('tồn âm về đúng số đếm', (await ton('d')) === 2 && (await tonKho('d')) === 2)
    const the = await db.inventoryTransaction.findMany({ where: { referenceId: p1.code } })
    ca('thẻ kho: hai dòng điều chỉnh', the.length === 2 && the.every((t: any) => t.type === 'adjustment' && t.reason.includes(p1.code) && t.referenceType === 'kiem_kho'))
    const bt = await db.journalEntry.findMany({})
    const cua = (ma: string) => bt.find((x: any) => x.reference === `ADJ-${the.find((t: any) => t.productId === ma)?.id}`)
    ca('bút toán thiếu 1381/156, thừa 156/3381', bt.length === 2 && cua('a')?.debitAccount === '1381' && cua('a')?.creditAccount === '156' && cua('d')?.debitAccount === '156' && cua('d')?.creditAccount === '3381' && cua('d')?.amount === 5000)
    ca('chốt lần hai ⇒ 409, tồn không đổi', (await loi(() => chotPhieu(db, { phieuId: p1.id, cn, nguoi })))?.http === 409 && (await ton('a')) === 6)
    ca('phiếu đã chốt không sửa được', (await loi(() => dem(p1.id, [{ productId: 'a', soDem: 1 }])))?.http === 409 && (await loi(() => trong(tx => boHang(tx, p1.id, ['a']))))?.http === 409 && (await loi(() => huyPhieuKiem(db, p1.id)))?.http === 409)
    const a2 = await dong(p2.id, 'a'); ca('phiếu nháp kia dời mốc theo', a2.systemQty === 6 && a2.variance === 0, a2)
    await chotPhieu(db, { phieuId: p2.id, cn, nguoi }); ca('chốt phiếu kia không trừ lần hai', (await ton('a')) === 6)

    // ── hỏng giữa chừng ⇒ hoàn tác hết ──
    const p3 = await taoPhieu(db, { cn, nguoi })
    await trong(tx => themHang(tx, { phieuId: p3.id, cn, productIds: ['a', 'b'] }))
    await dem(p3.id, [{ productId: 'a', soDem: 0 }, { productId: 'b', soDem: 0 }])
    await db.product.update({ where: { id: 'b' }, data: { mergedIntoId: 'a' } })
    const e3 = await loi(() => chotPhieu(db, { phieuId: p3.id, cn, nguoi }))
    ca('mã đã gộp ⇒ 409, không đổi gì', e3?.http === 409 && /B/.test(e3.message) && (await ton('a')) === 6 && (await db.inventoryCount.findUnique({ where: { id: p3.id } })).status === 'draft')
    await trong(tx => boHang(tx, p3.id, ['b'])); ca('bỏ mã, đếm lại tổng', (await db.inventoryCount.findUnique({ where: { id: p3.id } })).totalItems === 1)
    await db.product.update({ where: { id: 'b' }, data: { mergedIntoId: null } })

    // ── hai người bấm chốt cùng lúc ──
    const hai = await Promise.allSettled([chotPhieu(db, { phieuId: p3.id, cn, nguoi }), chotPhieu(db, { phieuId: p3.id, cn, nguoi })])
    if (process.env.KIEM_KHO_SCHEMA) ca('bấm chốt hai lần cùng lúc: một lượt ăn', hai.filter(x => x.status === 'fulfilled').length === 1, hai.map(x => x.status))
    ca('tồn sau hai lần bấm', (await ton('a')) === 0 && (await tonKho('a')) === 0, await ton('a'))

    // ── KiotViet ──
    const p4 = await taoPhieu(db, { cn, nguoi })
    await trong(tx => themHang(tx, { phieuId: p4.id, cn, productIds: ['b'] })); await dem(p4.id, [{ productId: 'b', soDem: 9 }])
    ca('không nối KiotViet ⇒ chốt được', (await lyDoChanChot(db)) === null)
    await db.kiotVietConfig.create({ data: { id: 'default', clientId: 'x', clientSecret: 'x', retailer: 'x', webhookToken: 'x', enabled: true, overwriteStock: true } })
    ca('KiotViet ghi đè tồn ⇒ chặn chốt', (await loi(() => chotPhieu(db, { phieuId: p4.id, cn, nguoi })))?.http === 409 && (await ton('b')) === 5)
    await db.kiotVietConfig.update({ where: { id: 'default' }, data: { overwriteStock: false } })
    ca('KiotViet không ghi đè tồn ⇒ chốt được', (await lyDoChanChot(db)) === null)
    await huyPhieuKiem(db, p4.id); ca('huỷ phiếu nháp', (await db.inventoryCount.findUnique({ where: { id: p4.id } })).status === 'cancelled')

    // ── hai chi nhánh ──
    await db.branch.create({ data: { id: 'cn2', name: 'Phụ', code: 'CN2', isMainBranch: false, status: 'active' } })
    await db.warehouse.create({ data: { id: 'k2', name: 'Kho phụ', code: 'K2', type: 'main', isDefault: true, isActive: true, branchId: 'cn2' } })
    await db.warehouseStock.create({ data: { warehouseId: 'k2', productId: 'b', productName: 'b', quantity: 2 } }) // tổng 5 = 3 chính + 2 phụ
    await db.warehouseStock.updateMany({ where: { warehouseId: 'k1', productId: 'b' }, data: { quantity: 3 } })
    const phu = await chiNhanhKiem(db, 'cn2')
    ca('tồn máy theo chi nhánh', (await tonMay(db, phu, ['b'])).get('b') === 2 && (await tonMay(db, await chiNhanhKiem(db, 'cn1'), ['b'])).get('b') === 3)
    const p5 = await taoPhieu(db, { cn: phu, nguoi })
    await trong(tx => themHang(tx, { phieuId: p5.id, cn: phu, productIds: ['b'] }))
    await trong(tx => ghiSoDem(tx, { phieuId: p5.id, cn: phu, dong: [{ productId: 'b', soDem: 1 }] }))
    await chotPhieu(db, { phieuId: p5.id, cn: phu, nguoi })
    ca('chốt ở chi nhánh phụ chỉ đổi kho phụ', (await ton('b')) === 4 && (await tonKho('b', 'k2')) === 1 && (await tonKho('b')) === 3)
}

async function main() {
    const schema = process.env.KIEM_KHO_SCHEMA
    let db: any
    if (schema) {
        for (const k of ['DATABASE_URL', 'STORE_DATABASE_URL']) if (!/@127\.0\.0\.1:/.test(process.env[k] || '')) throw new Error(`${k} phải trỏ 127.0.0.1 — kịch bản này XOÁ dữ liệu`)
        db = (await import('../src/lib/prisma')).getStorePrisma(schema)
    } else db = prismaGia()
    await kichBan(db)

    const doc = (f: string) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')
    ca('route đã gắn', /'\/api\/kiem-kho', kiemKhoRoutes/.test(doc('src/index.ts')))
    const route = doc('src/routes/kiemKho.ts')
    const ghi = route.split('\n').filter(l => /^router\.(post|put|delete)\(/.test(l))
    ca('mọi lệnh ghi đòi quyền sửa tồn', ghi.length === 7 && ghi.every(l => /authMiddleware, LAM,/.test(l)), ghi.length)
    ca('mọi lệnh theo mã phiếu đều chặn chi nhánh', (route.match(/docPhieu\(req\)/g) || []).length === (route.match(/^router\.\w+\('\/:id/gm) || []).length)
    ca('kiểm kê phần thuế chốt bằng lõi chung', /chotPhieu\(prisma/.test(doc('src/routes/tax.ts')))
    console.log(`\n${dat} đạt, ${hong.length} hỏng`)
    process.exit(hong.length ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
