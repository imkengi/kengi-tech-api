/**
 * check:danh-muc-bang-gia — Thương hiệu · Danh mục · Bảng giá (03/12/2026)
 *
 * Canh các lỗi đã sửa đợt làm lại trang Sản phẩm & Kho:
 *  1. Brand / Category KHÔNG có cột branchId ⇒ route không được lọc theo chi nhánh. Bản cũ rải getBranchFilter ⇒ người
 *     dùng chi nhánh PHỤ nhận 500 ở danh sách thương hiệu, sửa/xoá thương hiệu, cây danh mục.
 *  2. GET /brands/stats: noBrand = số mã brandId null (bản cũ trừ luôn nhóm null ⇒ LUÔN 0); "nhiều mã nhất" không được
 *     là nhóm null.
 *  3. Sửa / xoá thương hiệu phải xoá đệm (bản cũ: tên cũ / thương hiệu đã xoá còn hiện tới 5 phút).
 *  4. Danh mục: màu (color) phải lưu được (validate() từng cắt mất); parentId null = đưa lên cấp cao nhất; đổi cha ⇒ CẢ
 *     NHÁNH đổi cấp; chặn chọn chính nó / con cháu làm cha; chặn nhánh vượt 3 cấp.
 *  5. Bảng giá PUT items: giá ≤ 0 / không phải số / mã không tồn tại ⇒ 400 và KHÔNG ghi dòng nào; ghi theo LÔ trong giao
 *     dịch (không Promise.all hàng nghìn upsert trên pool 1 kết nối); DELETE dòng đã mất ⇒ vẫn 200; PUT bảng giá xoá đệm;
 *     GET có _count.items.
 *  6. GET /categories (28/12/2026): ai có products.view (thu ngân, nhân viên, kỹ thuật) cũng đọc được, nhưng KHÔNG thấy tồn, giá trị kho, giá
 *     trung bình của nhóm; hai bản không dùng chung ô đệm; thêm / sửa / xoá / thống kê vẫn 403 như cũ.
 *
 * Toàn dữ liệu GIẢ, prisma giả trong bộ nhớ — không chạm CSDL.
 * Chạy: npm run check:danh-muc-bang-gia
 */
import Module from 'module'

let soDat = 0
let soHong = 0
function nhom(t: string) { console.log(`\n── ${t}`) }
function dung(mo: string, ok: boolean, chiTiet?: unknown) {
    if (ok) { soDat++; console.log(`  ✓ ${mo}`) }
    else { soHong++; console.log(`  ✗ ${mo}`); if (chiTiet !== undefined) console.log('      ', String(JSON.stringify(chiTiet)).slice(0, 500)) }
}

// ─── prisma giả ──────────────────────────────────────────────────────────────
type Hang = Record<string, any>

function khop(r: Hang, where: any): boolean {
    if (!where) return true
    for (const [k, v] of Object.entries(where)) {
        if (k === 'AND') { if (!(v as any[]).every(w => khop(r, w))) return false; continue }
        if (k === 'OR') { if (!(v as any[]).some(w => khop(r, w))) return false; continue }
        if (k === 'NOT') { if (khop(r, v)) return false; continue }
        if (k === 'priceListId_productId') { if (!khop(r, v)) return false; continue }
        const gt = r[k]
        if (v !== null && typeof v === 'object' && !(v instanceof Date)) {
            const o = v as any
            if ('in' in o && !(o.in as any[]).includes(gt)) return false
            if ('not' in o && gt === o.not) return false
            if ('equals' in o) {
                const a = o.mode === 'insensitive' ? String(gt ?? '').toLowerCase() : gt
                const b = o.mode === 'insensitive' ? String(o.equals ?? '').toLowerCase() : o.equals
                if (a !== b) return false
            }
        } else if ((gt ?? null) !== (v ?? null)) return false
    }
    return true
}

/** Như PrismaPromise: CHƯA chạy cho tới khi await hoặc đưa vào $transaction. */
function luoi<T>(chay: () => Promise<T>) {
    return { __chay: chay, then(a: any, b: any) { return chay().then(a, b) } }
}

/** Như Prisma thật: có select thì chỉ trả đúng các cột được chọn. */
const theoSelect = (r: Hang, select?: Hang): Hang => (select ? Object.fromEntries(Object.keys(select).map(k => [k, r[k] ?? null])) : { ...r })

function taoPrisma() {
    const P: any = { soUpsert: 0, loGiaoDich: [] as number[], daDoc: [] as Hang[] }
    const bang = (ten: string, coCotChiNhanh: boolean) => {
        const rows: Hang[] = []
        let dem = 0
        const chan = (where: any) => {
            if (!coCotChiNhanh && where && JSON.stringify(where).includes('"branchId"')) {
                throw Object.assign(new Error(`Unknown argument \`branchId\` — bảng ${ten} không có cột này`), { code: 'P2009' })
            }
        }
        return {
            rows,
            async findMany(a: any = {}) { chan(a.where); P.daDoc.push({ ten, include: a.include }); return rows.filter(r => khop(r, a.where)).map(r => P.dinhKem(ten, r, a.include)) },
            async findFirst(a: any = {}) { chan(a.where); const r = rows.find(x => khop(x, a.where)); return r ? P.dinhKem(ten, r, a.include) : null },
            async findUnique(a: any) { chan(a.where); const r = rows.find(x => khop(x, a.where)); return r ? theoSelect(r, a.select) : null },
            async count(a: any = {}) { chan(a.where); return rows.filter(r => khop(r, a.where)).length },
            async create(a: any) { const r = { id: `${ten}-${++dem}`, createdAt: new Date(), ...a.data }; rows.push(r); return P.dinhKem(ten, r, a.include) },
            async update(a: any) {
                chan(a.where)
                const r = rows.find(x => khop(x, a.where))
                if (!r) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' })
                Object.assign(r, a.data)
                return P.dinhKem(ten, r, a.include)
            },
            async updateMany(a: any) { chan(a.where); const ds = rows.filter(r => khop(r, a.where)); ds.forEach(r => Object.assign(r, a.data)); return { count: ds.length } },
            async delete(a: any) {
                chan(a.where)
                const i = rows.findIndex(x => khop(x, a.where))
                if (i < 0) throw Object.assign(new Error('Record to delete does not exist'), { code: 'P2025' })
                return rows.splice(i, 1)[0]
            },
            async deleteMany(a: any = {}) {
                chan(a.where)
                let n = 0
                for (let i = rows.length - 1; i >= 0; i--) if (khop(rows[i]!, a.where)) { rows.splice(i, 1); n++ }
                return { count: n }
            },
        }
    }
    P.brand = bang('brand', false)
    P.category = bang('category', false)
    P.product = bang('product', false)
    P.priceList = bang('priceList', false)
    P.priceListItem = bang('priceListItem', false)
    P.user = bang('user', false)
    P.product.groupBy = async (a: any) => {
        const k = a.by[0]
        const dem = new Map<any, number>()
        for (const r of P.product.rows) dem.set(r[k] ?? null, (dem.get(r[k] ?? null) ?? 0) + 1)
        return Array.from(dem.entries()).map(([v, n]) => ({ [k]: v, _count: n }))
    }
    P.priceListItem.upsert = (a: any) => luoi(async () => {
        P.soUpsert++
        const { priceListId, productId } = a.where.priceListId_productId
        const r = P.priceListItem.rows.find((x: Hang) => x.priceListId === priceListId && x.productId === productId)
        if (r) { Object.assign(r, a.update); return { ...r } }
        const moi = { id: `pli-${P.priceListItem.rows.length + 1}-${productId}`, ...a.create }
        P.priceListItem.rows.push(moi)
        return { ...moi }
    })
    P.$transaction = async (ds: any) => {
        if (typeof ds === 'function') return ds(P)
        P.loGiaoDich.push(ds.length)
        const ra: any[] = []
        for (const x of ds) ra.push(await (x.__chay ? x.__chay() : x))
        return ra
    }
    P.dinhKem = (ten: string, r: Hang, include: any) => {
        const o: Hang = { ...r }
        if (!include) return o
        if (ten === 'category') {
            if (include._count) o._count = {
                products: P.product.rows.filter((p: Hang) => p.categoryId === r.id).length,
                children: P.category.rows.filter((c: Hang) => c.parentId === r.id).length,
            }
            if (include.parent) o.parent = P.category.rows.find((c: Hang) => c.id === r.parentId) ?? null
            if (include.products) o.products = P.product.rows.filter((p: Hang) => p.categoryId === r.id).map((p: Hang) => theoSelect(p, include.products.select))
        }
        if (ten === 'priceList') {
            if (include.rules) o.rules = []
            if (include._count) o._count = { items: P.priceListItem.rows.filter((i: Hang) => i.priceListId === r.id).length }
        }
        return o
    }
    return P
}

// ─── nạp route với prisma/đệm giả ────────────────────────────────────────────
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
const xoaDem: string[] = []
/** null = không đệm. Nhóm nào soát đệm thì đặt Map mới: khoá → chuỗi JSON, xoá theo mẫu «…*» như lib/cache thật. */
let dem: Map<string, string> | null = null
caiModuleGia('../src/lib/cache', {
    __esModule: true,
    cacheGet: async (k: string) => (dem?.has(k) ? JSON.parse(dem.get(k)!) : null),
    cacheSet: async (k: string, v: unknown) => { dem?.set(k, JSON.stringify(v)) },
    cacheDel: async (mau: string) => { xoaDem.push(mau); for (const k of Array.from(dem?.keys() ?? [])) if (mau.endsWith('*') ? k.startsWith(mau.slice(0, -1)) : k === mau) dem!.delete(k) },
    withCache: async (_k: string, f: () => unknown) => f(),
    cacheInvalidateStore: async () => { },
})
// eslint-disable-next-line @typescript-eslint/no-var-requires
const routeThuongHieu: any = require('../src/routes/brands').default
// eslint-disable-next-line @typescript-eslint/no-var-requires
const routeDanhMuc: any = require('../src/routes/categories').default
// eslint-disable-next-line @typescript-eslint/no-var-requires
const routeBangGia: any = require('../src/routes/priceLists').default
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { authMiddleware } = require('../src/middleware/auth')

// Người dùng CHI NHÁNH PHỤ: getBranchFilter() sẽ trả { branchId } — route nào còn rải nó lên Brand/Category là prisma giả ném lỗi
const NV_CHI_NHANH_PHU = { userId: 'u1', email: 'nv@vi-du.test', role: 'admin', storeId: 'ch1', storeSchema: 'store_thu', isMainBranch: false, branchId: 'cn-phu' }

async function goi(router: any, P: any, method: string, duong: string, o: { params?: any; query?: any; body?: any; ai?: Hang } = {}) {
    const buoc: Function[] = router.stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []
    if (!buoc.length) throw new Error(`không thấy route ${method} ${duong}`)
    const req: any = {
        params: o.params || {}, query: o.query || {}, body: o.body === undefined ? {} : JSON.parse(JSON.stringify(o.body)),
        headers: {}, method: method.toUpperCase(), storePrisma: P, user: { ...NV_CHI_NHANH_PHU, ...o.ai },
    }
    const res: any = { ma: 200, than: null, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    const chay = buoc[0] === authMiddleware ? buoc.slice(1) : buoc
    for (const b of chay) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }
    return { ma: res.ma, than: res.than == null ? res.than : JSON.parse(JSON.stringify(res.than)) }
}

async function main() {
    // ═══ 1. Thương hiệu ═════════════════════════════════════════════════════
    nhom('Thương hiệu — chi nhánh phụ, đếm mã chưa gắn, đệm')
    {
        const P = taoPrisma()
        P.brand.rows.push({ id: 'b1', name: 'Hãng Giả A', createdAt: new Date() }, { id: 'b2', name: 'Hãng Giả B', createdAt: new Date() }, { id: 'b3', name: 'Hãng Giả Trống', createdAt: new Date() })
        // 5 mã chưa gắn (nhiều hơn mọi thương hiệu), 3 mã A, 1 mã B
        for (let i = 0; i < 5; i++) P.product.rows.push({ id: `sp-tr-${i}`, brandId: null })
        for (let i = 0; i < 3; i++) P.product.rows.push({ id: `sp-a-${i}`, brandId: 'b1' })
        P.product.rows.push({ id: 'sp-b-0', brandId: 'b2' })

        const ds = await goi(routeThuongHieu, P, 'get', '/')
        dung('GET /brands với NV chi nhánh phụ ⇒ 200 (không lọc branchId lên bảng không có cột)', ds.ma === 200 && Array.isArray(ds.than), ds)
        const a = (Array.isArray(ds.than) ? ds.than : []).find((b: any) => b.id === 'b1')
        dung('Số mã của từng thương hiệu đúng (A = 3)', a?.productCount === 3, a)

        const tk = await goi(routeThuongHieu, P, 'get', '/stats')
        dung('GET /brands/stats: noBrand = 5 (bản cũ luôn 0 vì trừ luôn nhóm brandId null)', tk.than?.data?.noBrand === 5, tk.than)
        dung('GET /brands/stats: tổng mã = 9', tk.than?.data?.totalProducts === 9, tk.than)
        dung('GET /brands/stats: "nhiều mã nhất" là Hãng Giả A — KHÔNG phải nhóm chưa gắn (5 mã)', tk.than?.data?.topBrand === 'Hãng Giả A', tk.than)

        const trung = await goi(routeThuongHieu, P, 'post', '/', { body: { name: '  hãng giả a ' } })
        dung('Thêm trùng tên (khác hoa thường, thừa khoảng trắng) ⇒ 409, không đẻ bản thứ hai', trung.ma === 409 && P.brand.rows.length === 3, trung)

        xoaDem.length = 0
        const sua = await goi(routeThuongHieu, P, 'put', '/:id', { params: { id: 'b2' }, body: { name: 'Hãng Giả B Mới' } })
        dung('Sửa thương hiệu (NV chi nhánh phụ) ⇒ 200', sua.ma === 200 && P.brand.rows.find((b: Hang) => b.id === 'b2')?.name === 'Hãng Giả B Mới', sua)
        dung('Sửa thương hiệu ⇒ xoá đệm brands', xoaDem.some(m => m.includes(':brands:')), xoaDem)
        const suaTrung = await goi(routeThuongHieu, P, 'put', '/:id', { params: { id: 'b2' }, body: { name: 'HÃNG GIẢ A' } })
        dung('Đổi tên trùng thương hiệu khác ⇒ 409', suaTrung.ma === 409, suaTrung)

        const xoaConMa = await goi(routeThuongHieu, P, 'delete', '/:id', { params: { id: 'b1' } })
        dung('Xoá thương hiệu còn mã ⇒ 409 kèm số mã, không xoá', xoaConMa.ma === 409 && /3 mã/.test(xoaConMa.than?.error || '') && P.brand.rows.some((b: Hang) => b.id === 'b1'), xoaConMa)
        xoaDem.length = 0
        const xoa = await goi(routeThuongHieu, P, 'delete', '/:id', { params: { id: 'b3' } })
        dung('Xoá thương hiệu không còn mã ⇒ 200 + xoá đệm', xoa.ma === 200 && !P.brand.rows.some((b: Hang) => b.id === 'b3') && xoaDem.some(m => m.includes(':brands:')), { xoa, xoaDem })
        const xoaLan2 = await goi(routeThuongHieu, P, 'delete', '/:id', { params: { id: 'b3' } })
        dung('Xoá lại thương hiệu đã mất ⇒ 404 (không 500)', xoaLan2.ma === 404, xoaLan2)
    }

    // ═══ 2. Danh mục ═══════════════════════════════════════════════════════
    nhom('Danh mục — màu, lên cấp cao nhất, dời cả nhánh, chặn vòng, ≤ 3 cấp')
    {
        const P = taoPrisma()
        // A (1) → A1 (2) → A1a (3);  B (1);  C (1) → C1 (2)
        P.category.rows.push(
            { id: 'A', name: 'Nhóm A', level: 1, parentId: null, color: null },
            { id: 'A1', name: 'Nhóm A1', level: 2, parentId: 'A', color: null },
            { id: 'A1a', name: 'Nhóm A1a', level: 3, parentId: 'A1', color: null },
            { id: 'B', name: 'Nhóm B', level: 1, parentId: null, color: null },
            { id: 'C', name: 'Nhóm C', level: 1, parentId: null, color: null },
            { id: 'C1', name: 'Nhóm C1', level: 2, parentId: 'C', color: null },
        )
        const cap = (id: string) => P.category.rows.find((c: Hang) => c.id === id)?.level
        const cha = (id: string) => P.category.rows.find((c: Hang) => c.id === id)?.parentId ?? null

        const cay = await goi(routeDanhMuc, P, 'get', '/', { query: { format: 'tree' } })
        dung('Cây danh mục với NV chi nhánh phụ ⇒ 200 (bản cũ lọc branchId ⇒ 500)', cay.ma === 200 && Array.isArray(cay.than?.data), cay)
        const phang = await goi(routeDanhMuc, P, 'get', '/')
        dung('Danh sách phẳng ⇒ 200', phang.ma === 200 && phang.than?.data?.length === 6, phang.ma)

        const mau = await goi(routeDanhMuc, P, 'put', '/:id', { params: { id: 'B' }, body: { color: 'emerald' } })
        dung('Sửa MÀU nhóm ⇒ lưu được (validate() từng cắt mất color)', mau.ma === 200 && P.category.rows.find((c: Hang) => c.id === 'B')?.color === 'emerald', mau)
        const moi = await goi(routeDanhMuc, P, 'post', '/', { body: { name: 'Nhóm Mới', color: 'rose' } })
        dung('Thêm nhóm có màu ⇒ màu được lưu', moi.ma === 201 && moi.than?.data?.color === 'rose', moi)

        const vong = await goi(routeDanhMuc, P, 'put', '/:id', { params: { id: 'A' }, body: { parentId: 'A1a' } })
        dung('Chuyển A vào CHÁU của nó (A1a) ⇒ 400, không đổi gì', vong.ma === 400 && cha('A') === null, vong)
        const chinhNo = await goi(routeDanhMuc, P, 'put', '/:id', { params: { id: 'A' }, body: { parentId: 'A' } })
        dung('Chọn chính nó làm cha ⇒ 400', chinhNo.ma === 400 && cha('A') === null, chinhNo)

        const sau = await goi(routeDanhMuc, P, 'put', '/:id', { params: { id: 'A' }, body: { parentId: 'B' } })
        dung('Chuyển A (nhánh 3 tầng) xuống dưới B ⇒ thành 4 cấp ⇒ 400, giữ nguyên', sau.ma === 400 && cha('A') === null && cap('A1a') === 3, sau)

        const doiNhanh = await goi(routeDanhMuc, P, 'put', '/:id', { params: { id: 'C' }, body: { parentId: 'B' } })
        dung('Chuyển C (có con C1) xuống dưới B ⇒ 200', doiNhanh.ma === 200 && cha('C') === 'B', doiNhanh)
        dung('…C thành cấp 2 VÀ con C1 thành cấp 3 (bản cũ C1 kẹt cấp 2)', cap('C') === 2 && cap('C1') === 3, { C: cap('C'), C1: cap('C1') })

        const thuong = await goi(routeDanhMuc, P, 'put', '/:id', { params: { id: 'A1' }, body: { parentId: null } })
        dung('parentId null ⇒ A1 lên CẤP CAO NHẤT, con A1a theo thành cấp 2', thuong.ma === 200 && cha('A1') === null && cap('A1') === 1 && cap('A1a') === 2, { cha: cha('A1'), A1: cap('A1'), A1a: cap('A1a') })

        const giu = await goi(routeDanhMuc, P, 'put', '/:id', { params: { id: 'C1' }, body: { name: 'Nhóm C1 đổi tên' } })
        dung('Không gửi parentId ⇒ GIỮ cha cũ, chỉ đổi tên', giu.ma === 200 && cha('C1') === 'C' && cap('C1') === 3, { cha: cha('C1'), cap: cap('C1') })

        const capBa = await goi(routeDanhMuc, P, 'post', '/', { body: { name: 'Nhóm cấp 4', parentId: 'C1' } })
        dung('Thêm nhóm dưới nhóm cấp 3 ⇒ 400 lời tiếng Việt', capBa.ma === 400 && /3 cấp/.test(capBa.than?.error || ''), capBa)
    }

    // ═══ 2b. Danh mục: ai đọc được gì ══════════════════════════════════════
    nhom('Danh mục — xem được hàng hoá thì đọc được cây nhóm, KHÔNG thấy tồn / giá vốn; hai bản hai ô đệm')
    {
        const SO_KHO = ['totalStock', 'totalStockValue', 'totalRetailValue', 'outOfStockCount', 'lowStockCount', 'avgPrice']
        const tao = () => {
            const P = taoPrisma()
            P.category.rows.push(
                { id: 'A', name: 'Nhóm A', level: 1, parentId: null, color: 'rose' }, { id: 'A1', name: 'Nhóm A1', level: 2, parentId: 'A', color: null },
                { id: 'B', name: 'Nhóm B', level: 1, parentId: null, color: null },
            )
            const sp = (id: string, stock: number, sellingPrice: number) => ({ id, categoryId: 'A1', stock, costPrice: 61_001, sellingPrice, minStock: 5, productType: 'goods', mergedIntoId: null })
            P.product.rows.push(sp('sp1', 4, 90_000), sp('sp2', 0, 110_000))
            for (const vai of ['admin', 'manager', 'cashier', 'staff', 'warranty', 'driver']) P.user.rows.push({ id: vai, permissions: '[]' })
            P.user.rows.push({ id: 'rieng-hang', permissions: '["products.view"]' }, { id: 'rieng-nhom', permissions: '["categories.view"]' }, { id: 'rieng-nhom-von', permissions: '["categories.view","products.view_cost"]' }, { id: 'rieng-don', permissions: '["orders.view"]' })
            return P
        }
        const vai = (id: string) => ({ ai: { userId: id, role: id.startsWith('rieng') ? 'staff' : id } })
        const xem = (P: any, id: string, query: any = {}) => goi(routeDanhMuc, P, 'get', '/', { query, ...vai(id) })
        const daDocKho = (P: any) => P.daDoc.some((d: Hang) => d.ten === 'category' && d.include?.products)

        for (const id of ['cashier', 'staff', 'warranty', 'rieng-hang']) {
            const P = tao()
            const r = await xem(P, id), cay = await xem(P, id, { format: 'tree' })
            const d = r.than?.data?.find((x: Hang) => x.id === 'A1') ?? {}
            dung(`${id}: đọc được cây nhóm (mã, tên, nhóm cha, cấp, số mã)`, r.ma === 200 && r.than.data.length === 3 && d.name === 'Nhóm A1' && d.parentId === 'A' && d.parentName === 'Nhóm A'
                && d.level === 2 && d.productCount === 2 && d.childrenCount === 0 && cay.ma === 200 && cay.than.data[0].children[0].id === 'A1', { r, cay })
            dung('…không có tồn, giá trị kho, giá trung bình; giá vốn không hề được đọc lên', r.ma === 200 && r.than.data.every((x: Hang) => SO_KHO.every(k => !(k in x)) && !('products' in x))
                && !/61001|244004|costPrice/.test(JSON.stringify([r, cay])) && !daDocKho(P), r.than)
        }
        for (const id of ['driver', 'rieng-don']) dung(`${id}: không xem được hàng hoá ⇒ vẫn 403`, (await xem(tao(), id)).ma === 403)
        for (const id of ['cashier', 'staff']) {
            const P = tao()
            const truoc = JSON.stringify(P.category.rows)
            const kq = [
                await goi(routeDanhMuc, P, 'post', '/', { body: { name: 'Nhóm lạ' }, ...vai(id) }), await goi(routeDanhMuc, P, 'put', '/:id', { params: { id: 'B' }, body: { name: 'Đổi tên' }, ...vai(id) }),
                await goi(routeDanhMuc, P, 'delete', '/:id', { params: { id: 'B' }, ...vai(id) }), await goi(routeDanhMuc, P, 'get', '/stats', vai(id)), await goi(routeDanhMuc, P, 'get', '/:id', { params: { id: 'B' }, ...vai(id) }),
            ]
            dung(`${id}: thêm / sửa / xoá / thống kê / chi tiết nhóm vẫn 403, không đổi gì`, kq.every(r => r.ma === 403) && JSON.stringify(P.category.rows) === truoc, kq.map(r => r.ma))
        }
        for (const id of ['admin', 'manager', 'rieng-nhom-von']) {
            const r = await xem(tao(), id)
            const d = r.than?.data?.find((x: Hang) => x.id === 'A1') ?? {}
            dung(`${id}: đủ số liệu kho như cũ`, r.ma === 200 && JSON.stringify(SO_KHO.map(k => d[k])) === '[4,244004,360000,1,1,100000]' && d.productCount === 2, d)
        }
        {   // 29/12/2026: có «Danh mục › Xem» mà không có ô «Giá vốn» ⇒ đủ số kho, TRỪ giá trị kho (tính theo giá vốn)
            const r = await xem(tao(), 'rieng-nhom')
            const d = r.than?.data?.find((x: Hang) => x.id === 'A1') ?? {}
            dung('rieng-nhom: đủ số liệu kho, trừ giá trị kho tính theo giá vốn', r.ma === 200 && JSON.stringify(SO_KHO.map(k => k in d ? d[k] : 'vắng')) === '[4,"vắng",360000,1,1,100000]' && d.productCount === 2 && !/244004|61001/.test(JSON.stringify(r)), d)
        }

        for (const [truoc, sau] of [['admin', 'cashier'], ['cashier', 'admin']] as const) {
            const P = tao()
            dem = new Map()
            const r: Record<string, any> = { [truoc]: await xem(P, truoc), [sau]: await xem(P, sau) }
            const soLanDoc = P.daDoc.length
            const lai: Record<string, any> = { admin: await xem(P, 'admin'), cashier: await xem(P, 'cashier') }
            dung(`${truoc} đọc trước rồi ${sau}: thu ngân không lấy nhầm bản có giá vốn, chủ không lấy nhầm bản gọn`, r.cashier.than.data?.every((d: Hang) => !('totalStockValue' in d)) === true && r.admin.than.data.every((d: Hang) => 'totalStockValue' in d), r)
            dung('…lần sau lấy từ đệm, vẫn đúng bản của mình', P.daDoc.length === soLanDoc && ['admin', 'cashier'].every(id => JSON.stringify(lai[id]) === JSON.stringify(r[id])), lai)
            await goi(routeDanhMuc, P, 'put', '/:id', { params: { id: 'B' }, body: { name: 'Nhóm B đổi tên' }, ...vai('admin') })
            const moi = [await xem(P, 'admin'), await xem(P, 'cashier')]
            dung('…sửa một nhóm ⇒ cả hai bản đều thấy tên mới ngay', moi.every(x => x.than.data?.some((d: Hang) => d.name === 'Nhóm B đổi tên')), moi.map(x => x.than))
            dem = null
        }
    }

    // ═══ 3. Bảng giá ═══════════════════════════════════════════════════════
    nhom('Bảng giá — soát giá trước khi ghi, ghi theo lô, xoá dòng, đệm')
    {
        const P = taoPrisma()
        P.priceList.rows.push({ id: 'bg1', name: 'Giá sỉ giả', isDefault: false, active: true, createdAt: new Date() })
        for (let i = 0; i < 450; i++) P.product.rows.push({ id: `sp${i}`, name: `Mã giả ${i}`, sku: `GIA-${i}`, sellingPrice: 10_000, costPrice: 6_000 })

        const giaKhong = await goi(routeBangGia, P, 'put', '/:id/items', { params: { id: 'bg1' }, body: { items: [{ productId: 'sp1', price: 9_000 }, { productId: 'sp2', price: 0 }] } })
        dung('Có dòng giá 0đ ⇒ 400 và KHÔNG dòng nào được ghi (bản cũ ghi 0đ ⇒ POS bán 0đ)', giaKhong.ma === 400 && P.soUpsert === 0 && P.priceListItem.rows.length === 0, giaKhong)
        const giaChu = await goi(routeBangGia, P, 'put', '/:id/items', { params: { id: 'bg1' }, body: { items: [{ productId: 'sp1', price: 'abc' }] } })
        dung('Giá không phải số ⇒ 400 (bản cũ NaN ⇒ 500 giữa chừng)', giaChu.ma === 400 && P.soUpsert === 0, giaChu)
        const giaAm = await goi(routeBangGia, P, 'put', '/:id/items', { params: { id: 'bg1' }, body: { items: [{ productId: 'sp1', price: -5 }] } })
        dung('Giá âm ⇒ 400', giaAm.ma === 400 && P.soUpsert === 0, giaAm)
        const maLa = await goi(routeBangGia, P, 'put', '/:id/items', { params: { id: 'bg1' }, body: { items: [{ productId: 'sp1', price: 9_000 }, { productId: 'khong-co', price: 9_000 }] } })
        dung('Mã không tồn tại ⇒ 400, không ghi dòng nào (bản cũ đẻ dòng "Sản phẩm đã xóa")', maLa.ma === 400 && P.soUpsert === 0, maLa)
        const bangLa = await goi(routeBangGia, P, 'put', '/:id/items', { params: { id: 'khong-co' }, body: { items: [{ productId: 'sp1', price: 9_000 }] } })
        dung('Bảng giá không tồn tại ⇒ 404', bangLa.ma === 404 && P.soUpsert === 0, bangLa)

        const nhieu = Array.from({ length: 450 }, (_, i) => ({ productId: `sp${i}`, price: 9_000 + i }))
        const ghi = await goi(routeBangGia, P, 'put', '/:id/items', { params: { id: 'bg1' }, body: { items: nhieu } })
        dung('450 dòng hợp lệ ⇒ 200, ghi đủ 450', ghi.ma === 200 && ghi.than?.data?.updated === 450 && P.priceListItem.rows.length === 450, ghi.than)
        dung('Ghi theo LÔ trong giao dịch, mỗi lô ≤ 200 (200 + 200 + 50) — không Promise.all trần', JSON.stringify(P.loGiaoDich) === '[200,200,50]', P.loGiaoDich)
        const ghiLai = await goi(routeBangGia, P, 'put', '/:id/items', { params: { id: 'bg1' }, body: { items: [{ productId: 'sp7', price: 7_777 }] } })
        dung('Ghi lại một mã đã có ⇒ cập nhật, không đẻ dòng mới', ghiLai.ma === 200 && P.priceListItem.rows.length === 450 && P.priceListItem.rows.find((r: Hang) => r.productId === 'sp7')?.price === 7_777, ghiLai.than)

        const xoa1 = await goi(routeBangGia, P, 'delete', '/:id/items/:productId', { params: { id: 'bg1', productId: 'sp7' } })
        const xoa2 = await goi(routeBangGia, P, 'delete', '/:id/items/:productId', { params: { id: 'bg1', productId: 'sp7' } })
        dung('Bỏ một mã khỏi bảng ⇒ 200; bỏ lại lần nữa (tab khác đã bỏ) ⇒ vẫn 200, không 500', xoa1.ma === 200 && xoa2.ma === 200 && P.priceListItem.rows.length === 449, { xoa1, xoa2 })

        xoaDem.length = 0
        const tat = await goi(routeBangGia, P, 'put', '/:id', { params: { id: 'bg1' }, body: { active: false } })
        dung('Tắt bảng giá ⇒ 200 và xoá đệm priceLists (bản cũ: POS còn thấy bảng đã tắt tới 5 phút)', tat.ma === 200 && P.priceList.rows[0].active === false && xoaDem.some(m => m.includes(':priceLists:')), { tat: tat.ma, xoaDem })
        const ds = await goi(routeBangGia, P, 'get', '/')
        dung('GET /price-lists có _count.items (cột trái hiện "N mã")', ds.ma === 200 && ds.than?.data?.[0]?._count?.items === 449, ds.than?.data?.[0]?._count)
    }

    console.log(`\n${soHong ? '✗' : '✓'} check:danh-muc-bang-gia — ${soDat}/${soDat + soHong} ca đạt`)
    process.exit(soHong ? 1 : 0)
}

main().catch(e => { console.error('[check:danh-muc-bang-gia] vỡ:', e); process.exit(2) })
