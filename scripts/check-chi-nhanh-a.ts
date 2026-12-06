/**
 * check-chi-nhanh-a — ĐA CHI NHÁNH, PHƯƠNG ÁN A (chủ shop chốt 06/12/2026: nhập tập trung ở chi nhánh chính rồi chuyển;
 * đơn sàn đóng ở chi nhánh chính). Chạy: npm run check:chi-nhanh-a
 *
 *  A. lib/daChiNhanh: đếm chi nhánh, hàng đang ở chi nhánh phụ (chỉ kho bán được của chi nhánh KHÁC chi nhánh chính, chỉ dòng
 *     dương, kho không gắn chi nhánh = chi nhánh chính), tồn chi nhánh chính = tồn tổng − phần đó, lọc thẻ kho theo chi nhánh.
 *  B. Đẩy tồn lên sàn (lib/dayTonLenSan) trên prisma giả + sàn Lazada giả: MỘT chi nhánh ⇒ Product.stock như cũ; HAI chi
 *     nhánh ⇒ trừ hàng ở chi nhánh phụ; không chi nhánh nào mang cờ "chính" ⇒ KHÔNG đọc sàn, KHÔNG đẩy, nói lý do.
 *  C. Chốt trong route (soát văn bản): MỌI dòng thẻ kho ở các route chạy được tại chi nhánh phụ đều mang branchId; POS ghi
 *     phiếu theo chi nhánh của kho bị trừ; chặn bán mã chưa có dòng tồn ở chi nhánh phụ CHỈ khi cửa hàng có ≥ 2 chi nhánh;
 *     thẻ kho lọc theo chi nhánh + số dư đầu kỳ; reindex coi dòng không gắn chi nhánh là chi nhánh chính; trả hàng NCC theo
 *     phiếu chặn phiếu chi nhánh khác.
 *
 * Không gọi mạng, không đụng CSDL.
 */
import fs from 'fs'
import path from 'path'
import {
    demChiNhanhHoatDong, tonOChiNhanhPhu, tonChiNhanhChinh, locTheKhoTheoChiNhanh, laNguoiChiNhanhPhu,
} from '../src/lib/daChiNhanh'
import { dayTonLenSan } from '../src/lib/dayTonLenSan'

let dat = 0, hong = 0
function ca(ten: string, dung: boolean, them = '') {
    if (dung) { dat++; console.log(`  ✓ ${ten}`) } else { hong++; console.log(`  ✗ ${ten}${them ? ` — ${them}` : ''}`) }
}
const doc = (tep: string) => fs.readFileSync(path.resolve(__dirname, '..', tep), 'utf8')

/** Prisma giả cho bảng Branch / Warehouse / WarehouseStock — so khớp theo ngữ nghĩa SQL (NULL <> x không đúng). */
function taoPrismaCN(o: { branches: any[]; warehouses: any[]; stocks: any[] }) {
    const goi: string[] = []
    const khongBang = (gt: any, dk: any) => (dk === null ? gt != null : gt != null && gt !== dk)
    const khopKho = (w: any, where: any) => {
        if (where?.type !== undefined && w.type !== where.type) return false
        for (const dk of where?.AND || []) {
            if (dk.branchId && 'not' in dk.branchId && !khongBang(w.branchId, dk.branchId.not)) return false
        }
        return true
    }
    return {
        goi,
        branch: {
            count: async ({ where }: any) => { goi.push('branch.count'); return o.branches.filter(b => !where?.status || b.status === where.status).length },
            findFirst: async ({ where }: any) => {
                goi.push('branch.findFirst')
                return o.branches.find(b => where?.isMainBranch === undefined || b.isMainBranch === where.isMainBranch) || null
            },
        },
        warehouse: {
            findMany: async ({ where }: any) => { goi.push('warehouse.findMany'); return o.warehouses.filter(w => khopKho(w, where)) },
        },
        warehouseStock: {
            findMany: async ({ where }: any) => {
                goi.push('warehouseStock.findMany')
                return o.stocks.filter(s => (!where?.warehouseId?.in || where.warehouseId.in.includes(s.warehouseId))
                    && (where?.quantity?.gt === undefined || s.quantity > where.quantity.gt)
                    && (!where?.productId?.in || where.productId.in.includes(s.productId)))
            },
        },
    }
}

// Cửa hàng mẫu: CN-A chính, CN-B phụ đang hoạt động, CN-C phụ đã ngừng (hàng còn nằm đó)
const CN = [
    { id: 'cn-a', isMainBranch: true, status: 'active' },
    { id: 'cn-b', isMainBranch: false, status: 'active' },
    { id: 'cn-c', isMainBranch: false, status: 'inactive' },
]
const KHO = [
    { id: 'wA', type: 'main', branchId: 'cn-a' },
    { id: 'wNull', type: 'main', branchId: null },        // kho gieo lúc đăng ký = chi nhánh chính
    { id: 'wB', type: 'main', branchId: 'cn-b' },
    { id: 'wBhu', type: 'damaged', branchId: 'cn-b' },    // kho hư — không thuộc tồn bán được
    { id: 'wC', type: 'main', branchId: 'cn-c' },
]
const TON = [
    { warehouseId: 'wA', productId: 'p1', quantity: 50 },
    { warehouseId: 'wNull', productId: 'p1', quantity: 9 },
    { warehouseId: 'wB', productId: 'p1', quantity: 5 },
    { warehouseId: 'wB', productId: 'p2', quantity: -3 },  // CN-B bán âm — không được cộng ngược vào chi nhánh chính
    { warehouseId: 'wBhu', productId: 'p1', quantity: 100 },
    { warehouseId: 'wC', productId: 'p1', quantity: 2 },
]

async function main() {
    console.log('\nA. lib/daChiNhanh')
    ca('A1 prisma giả không có bảng Branch ⇒ coi là MỘT chi nhánh', (await demChiNhanhHoatDong({})) === 1)
    ca('A2 đếm CHỈ chi nhánh đang hoạt động', (await demChiNhanhHoatDong(taoPrismaCN({ branches: CN, warehouses: [], stocks: [] }))) === 2)
    {
        const pz = taoPrismaCN({ branches: [CN[0], CN[2]], warehouses: KHO, stocks: TON })
        ca('A3 một chi nhánh đang hoạt động ⇒ null, KHÔNG đọc kho', (await tonOChiNhanhPhu(pz)) === null && !pz.goi.some(g => g.startsWith('warehouse')), pz.goi.join())
    }
    {
        const pz = taoPrismaCN({ branches: CN, warehouses: KHO, stocks: TON })
        const m = await tonOChiNhanhPhu(pz)
        ca('A4 hàng ở chi nhánh phụ: kho bán được của CN-B + CN-C (kể cả CN đã ngừng) = 5 + 2; kho hư, kho CN chính, kho không gắn CN KHÔNG tính',
            m?.get('p1') === 7, JSON.stringify(m && [...m]))
        ca('A5 dòng ÂM ở chi nhánh phụ không cộng (không đẩy thừa lên sàn)', m != null && !m.has('p2'), JSON.stringify(m && [...m]))
        const m2 = await tonOChiNhanhPhu(pz, ['p2'])
        ca('A6 lọc theo danh sách mã', m2 != null && m2.size === 0)
    }
    {
        const pz = taoPrismaCN({ branches: CN.map(b => ({ ...b, isMainBranch: false })), warehouses: KHO, stocks: TON })
        let loi = ''
        try { await tonOChiNhanhPhu(pz) } catch (e: any) { loi = e.message }
        ca('A7 nhiều chi nhánh mà không chi nhánh nào mang cờ "chính" ⇒ NÉM (không đoán kho đóng đơn)', /không chi nhánh nào được đánh dấu là chi nhánh chính/.test(loi), loi)
    }
    {
        const pz = taoPrismaCN({ branches: CN, warehouses: [KHO[0], KHO[1]], stocks: TON })
        const m = await tonOChiNhanhPhu(pz)
        ca('A8 hai chi nhánh nhưng chi nhánh phụ chưa có kho ⇒ bản đồ rỗng (tồn chi nhánh chính = tồn tổng)', m != null && m.size === 0 && !pz.goi.includes('warehouseStock.findMany'))
    }
    ca('A9 tồn chi nhánh chính = tồn tổng − ở chi nhánh phụ; mã chưa từng chuyển giữ nguyên; không kẹp âm',
        tonChiNhanhChinh(10, 3) === 7 && tonChiNhanhChinh(10, undefined) === 10 && tonChiNhanhChinh(2, 5) === -3 && tonChiNhanhChinh(null, null) === 0)
    ca('A10 thẻ kho chi nhánh CHÍNH gồm dòng không gắn chi nhánh', JSON.stringify(locTheKhoTheoChiNhanh('cn-a', true)) === JSON.stringify({ OR: [{ branchId: 'cn-a' }, { branchId: null }] }))
    ca('A11 thẻ kho chi nhánh phụ CHỈ dòng của nó', JSON.stringify(locTheKhoTheoChiNhanh('cn-b', false)) === JSON.stringify({ branchId: 'cn-b' }))
    ca('A12 người ở chi nhánh phụ theo token', laNguoiChiNhanhPhu({ branchId: 'cn-b', isMainBranch: false }) && laNguoiChiNhanhPhu({ branchId: 'cn-b' }))
    ca('A13 chi nhánh chính / chưa gán chi nhánh KHÔNG phải chi nhánh phụ',
        !laNguoiChiNhanhPhu({ branchId: 'cn-a', isMainBranch: true }) && !laNguoiChiNhanhPhu({}) && !laNguoiChiNhanhPhu(null) && !laNguoiChiNhanhPhu({ branchId: '', isMainBranch: false }))

    console.log('\nB. Đẩy tồn lên sàn (prisma giả + Lazada giả)')
    const kenh = { id: 'chL', name: 'Gian thử', platform: 'lazada', shopId: '', accessToken: 'tL', apiKey: 'k', apiSecret: 's', tokenExpiresAt: null }
    const taoCuaHang = (cn?: { branches: any[]; warehouses: any[]; stocks: any[] }) => {
        const ghi: string[] = []
        const listing = [{ id: 'o1', channelId: 'chL', platformProductId: '101', sku: 'MOT', name: 'Một SKU', stock: 10, localProduct: { id: 'p1', sku: 'MOT', stock: 8 } }]
        const khoSku = [{ id: 'p1', sku: 'MOT', stock: 8, mergedIntoId: null, mergedRate: 1 }]
        const pz: any = {
            onlineChannel: { findUnique: async ({ where }: any) => (where.id === kenh.id ? kenh : null), update: async () => { ghi.push('kenh'); return {} } },
            onlineProduct: {
                findMany: async ({ where }: any) => listing.filter(l => l.channelId === where.channelId && (!where.id?.in || where.id.in.includes(l.id))),
                update: async ({ where, data }: any) => { ghi.push(`sp:${where.id}:${data.stock}`); return listing.find(x => x.id === where.id) },
            },
            product: {
                findFirst: async ({ where }: any) => khoSku.find(h => where?.sku != null && h.sku === where.sku) || null,
                findUnique: async ({ where }: any) => khoSku.find(h => h.id === where?.id) || null,
            },
            skuMapping: { findFirst: async () => null },
            syncLog: { create: async ({ data }: any) => { ghi.push(`so:${data.details}`); return data } },
            ...(cn ? taoPrismaCN(cn) : {}),
        }
        return { pz, ghi }
    }
    const sanGia = () => {
        const goi: string[] = [], docs: string[] = []
        const skuSan = { Status: 'active', quantity: 10, Available: 10, SellerSku: 'MOT', SkuId: 5101, ShopSku: 'x', Images: [], saleProp: {}, multiWarehouseInventories: [{ sellableQuantity: 10, quantity: 10, totalQuantity: 10, warehouseCode: 'dropshipping' }], fblWarehouseInventories: [], channelInventories: [], price: 1 }
        return {
            goi, docs,
            dichVu: {
                credentials: {},
                docSanPhamTho: async () => { docs.push('products/get'); return { tong: 1, items: [{ item_id: 101, attributes: { name: 'Một SKU' }, status: 'Active', skus: [skuSan] }] } },
                updateStock: async (id: string, n: number, skuId?: string) => { goi.push(`ton:${id}:${n}:${skuId ?? '-'}`) },
                refreshAccessToken: async () => { throw new Error('bộ kiểm không cho làm mới token') },
            },
        }
    }
    const dongMOT = (kq: any) => (kq.data?.bang || []).find((x: any) => x.sku === 'MOT')
    {
        const g = taoCuaHang(), san = sanGia()
        const thu = await dayTonLenSan(g.pz, 'chL', { dryRun: true, giaLap: { dichVu: san.dichVu } })
        ca('B1 MỘT chi nhánh (không bảng Branch) ⇒ đẩy Product.stock 8 như cũ, không ghi nguồn tồn', thu.ok && dongMOT(thu)?.seDay === 8 && !thu.data?.nguonTon, JSON.stringify(dongMOT(thu)))
    }
    {
        const g = taoCuaHang({ branches: [CN[0], CN[2]], warehouses: KHO, stocks: TON }), san = sanGia()
        const thu = await dayTonLenSan(g.pz, 'chL', { dryRun: true, giaLap: { dichVu: san.dichVu } })
        ca('B2 một chi nhánh ĐANG hoạt động (chi nhánh kia đã ngừng) ⇒ vẫn Product.stock 8', thu.ok && dongMOT(thu)?.seDay === 8 && !thu.data?.nguonTon, JSON.stringify(dongMOT(thu)))
    }
    {
        const g = taoCuaHang({ branches: CN, warehouses: KHO, stocks: TON }), san = sanGia()
        const thu = await dayTonLenSan(g.pz, 'chL', { dryRun: true, giaLap: { dichVu: san.dichVu } })
        ca('B3 HAI chi nhánh: tồn 8 − 7 đang ở chi nhánh phụ ⇒ đẩy 1, có ghi nguồn tồn', thu.ok && dongMOT(thu)?.seDay === 1 && /CHI NHÁNH CHÍNH/.test(thu.data?.nguonTon || ''), JSON.stringify({ dong: dongMOT(thu), nguon: thu.data?.nguonTon }))
        const that = await dayTonLenSan(g.pz, 'chL', { giaLap: { dichVu: san.dichVu } })
        ca('B4 chạy thật đẩy đúng 1, sổ đồng bộ ghi rõ cách tính', that.ok && san.goi.join() === 'ton:101:1:5101' && g.ghi.some(x => /^so:.*nhiều chi nhánh: tồn chi nhánh chính = tồn tổng − hàng ở chi nhánh phụ/.test(x)),
            JSON.stringify({ goi: san.goi, ghi: g.ghi }))
    }
    {
        const tonNhieu = TON.map(t => (t.warehouseId === 'wB' && t.productId === 'p1' ? { ...t, quantity: 20 } : t))
        const g = taoCuaHang({ branches: CN, warehouses: KHO, stocks: tonNhieu }), san = sanGia()
        const thu = await dayTonLenSan(g.pz, 'chL', { dryRun: true, giaLap: { dichVu: san.dichVu } })
        ca('B5 chi nhánh phụ giữ nhiều hơn tồn tổng ⇒ đẩy 0 (không âm)', thu.ok && dongMOT(thu)?.seDay === 0, JSON.stringify(dongMOT(thu)))
    }
    {
        const g = taoCuaHang({ branches: CN.map(b => ({ ...b, isMainBranch: false })), warehouses: KHO, stocks: TON }), san = sanGia()
        const thu = await dayTonLenSan(g.pz, 'chL', { dryRun: true, giaLap: { dichVu: san.dichVu } })
        const that = await dayTonLenSan(g.pz, 'chL', { giaLap: { dichVu: san.dichVu } })
        ca('B6 không chi nhánh nào mang cờ "chính" ⇒ 500, KHÔNG đọc sàn, KHÔNG đẩy, KHÔNG ghi gì — cả chạy thử lẫn chạy thật',
            thu.http === 500 && !thu.ok && /không đọc được tồn các chi nhánh phụ — chưa đẩy gì lên sàn/.test(thu.loi || '')
            && that.http === 500 && san.docs.length === 0 && san.goi.length === 0 && g.ghi.length === 0,
            JSON.stringify({ thu: thu.loi, docs: san.docs, goi: san.goi, ghi: g.ghi }))
    }

    console.log('\nC. Chốt trong route')
    /* C1: MỌI inventoryTransaction.create ở các route chạy được tại chi nhánh phụ phải mang branchId — thiếu thì dòng thẻ kho
     * rơi về chi nhánh chính (quy ước null = chi nhánh chính), thẻ kho từng chi nhánh lệch. Đơn sàn / KiotViet / MISA / admin
     * (services, lib, admin.ts, misa.ts, kiotviet.ts) cố tình không nằm ở đây: chúng đúng là chi nhánh chính. */
    const timKhoiGoi = (s: string, i: number) => {
        let j = s.indexOf('(', i), sau = 0
        for (let k = j; k < s.length; k++) {
            if (s[k] === '(') sau++
            else if (s[k] === ')') { sau--; if (sau === 0) return s.slice(i, k + 1) }
        }
        return s.slice(i)
    }
    for (const tep of ['src/routes/transactions.ts', 'src/routes/returns.ts', 'src/routes/inventory.ts', 'src/routes/importReceipts.ts',
        'src/routes/mcp.ts', 'src/routes/repairs.ts', 'src/routes/salesTrips.ts', 'src/routes/products.ts', 'src/routes/importData.ts',
        'src/routes/onlineOrders.ts']) {
        const s = doc(tep)
        const thieu: number[] = []
        let tong = 0
        for (let i = s.indexOf('inventoryTransaction.create('); i >= 0; i = s.indexOf('inventoryTransaction.create(', i + 10)) {
            tong++
            if (!/\bbranchId\b/.test(timKhoiGoi(s, i))) thieu.push(s.slice(0, i).split('\n').length)
        }
        ca(`C1 ${tep}: ${tong} dòng thẻ kho đều mang branchId`, tong > 0 && thieu.length === 0, `thiếu ở dòng ${thieu.join(', ')}`)
    }

    const tx = doc('src/routes/transactions.ts')
    ca('C2 POS: phiếu, bút toán, thẻ kho dòng bán, webhook tồn cùng dùng chi nhánh của KHO bị trừ (chiNhanhPhieu)',
        /let chiNhanhPhieu: string \| null = branchId \|\| null/.test(tx)
        && /if \(!branchId && chon\.branchId\) \{\s*chiNhanhPhieu = String\(chon\.branchId\)/.test(tx)
        && /transactionDate: revisionSource[\s\S]{0,300}branchId: chiNhanhPhieu,\s*appliedPromotionIds/.test(tx)
        && /branchId: chiNhanhPhieu,\s*userId: req\.user!\.userId,\s*skipDupCheck: false,/.test(tx)
        && /referenceType: 'sale',\s*unitPrice: item\.unitPrice \|\| 0,\s*costPriceAfter: productAfter\?\.costPrice \|\| 0,\s*branchId: chiNhanhPhieu,/.test(tx)
        && /branchId: chiNhanhPhieu, delta: -agg\.delta/.test(tx))
    ca('C3 POS: mã chưa có dòng tồn ở chi nhánh phụ ⇒ chặn, CHỈ khi cửa hàng có từ hai chi nhánh đang hoạt động',
        /if \(laChiNhanhPhu\) \{\s*throw new StockConflictError\(`Sản phẩm "\$\{item\.productName\}" chưa có hàng ở chi nhánh này/.test(tx)
        && /if \(laChiNhanhPhu && \(await demChiNhanhHoatDong\(prisma\)\) < 2\) laChiNhanhPhu = false/.test(tx))
    ca('C4 POS: chủ shop (không gán chi nhánh) chọn kho chi nhánh PHỤ ⇒ cùng luật chặn (tra cờ chính trong CSDL, không đoán)',
        /const cnKho = await \(prisma as any\)\.branch\.findUnique\(\{ where: \{ id: chiNhanhPhieu \}, select: \{ isMainBranch: true \} \}\)/.test(tx)
        && /if \(cnKho && cnKho\.isMainBranch !== true\) laChiNhanhPhu = true/.test(tx))

    const inv = doc('src/routes/inventory.ts')
    const iThe = inv.indexOf("router.get('/stock-card/:productId'")
    const the = iThe > 0 ? inv.slice(iThe, inv.indexOf('export default router', iThe)) : ''
    ca('C5 thẻ kho: lọc theo chi nhánh xem + chặn chi nhánh không được vào',
        /Object\.assign\(where, locTheKhoTheoChiNhanh\(br\.id, br\.isMainBranch\)\)/.test(the) && /if \(!canAccessBranch\(req, br\.id\)\) \{ res\.status\(403\)/.test(the))
    ca('C6 thẻ kho: tồn hiện tại chi nhánh chính = tồn tổng − chi nhánh phụ (cùng số đẩy lên sàn); chi nhánh phụ = kho của nó',
        /tonHienTai = phu \? tonChiNhanhChinh\(product\.stock, phu\.get\(String\(productId\)\)\) : product\.stock/.test(the)
        && /tonHienTai = Number\(dongTon\?\.quantity \?\? 0\)/.test(the))
    ca('C7 thẻ kho lọc từ ngày: số dư ĐẦU KỲ = tổng các dòng trước ngày bắt đầu, cùng bộ lọc (bỏ điều kiện ngày)',
        /const \{ createdAt: _boNgay, \.\.\.dieuKienKhac \} = where/.test(the)
        && /where: \{ \.\.\.dieuKienKhac, createdAt: \{ lt: new Date\(startDate as string\) \} \}/.test(the)
        && /let runningBalance = dauKy/.test(the) && /openingBalance: dauKy,/.test(the))
    ca('C8 reindex: dòng không gắn chi nhánh = chi nhánh CHÍNH, không phải chi nhánh người bấm',
        /const fallbackBranchId: string \| null = null/.test(inv) && !/const fallbackBranchId = getBranchId\(req\)/.test(inv))
    ca('C9 nhập nhanh: thẻ kho theo chi nhánh của KHO nhận', /if \(khoNhan\) chiNhanhNhap = khoNhan\.branchId \?\? null/.test(inv) && /branchId: chiNhanhNhap,/.test(inv))

    const ir = doc('src/routes/importReceipts.ts')
    for (const [ten, mau] of [['PUT /:id/return', "router.put('/:id/return'"], ['GET /:id/return-history', "router.get('/:id/return-history'"], ['DELETE /:id/return/:batchId', "router.delete('/:id/return/:batchId'"]] as const) {
        const i = ir.indexOf(mau)
        const doan = i > 0 ? ir.slice(i, i + 1200) : ''
        ca(`C10 phiếu nhập ${ten}: phiếu chi nhánh khác ⇒ 404 như các nút khác của phiếu`, /if \(!receipt \|\| !canAccessBranch\(req, receipt\.branchId\)\)/.test(doan))
    }
    ca('C11 nhapKhoCacDong ghi branchId của phiếu vào thẻ kho', /supplierName: p\.supplierName,\s*branchId: p\.branchId,/.test(ir))

    const dt = doc('src/lib/dayTonLenSan.ts')
    ca('C12 đẩy tồn: đọc hàng ở chi nhánh phụ TRƯỚC khi đọc sàn; hỏng ⇒ trả 500 ngay',
        dt.indexOf('oChiNhanhPhu = await tonOChiNhanhPhu(prisma)') > 0
        && dt.indexOf('oChiNhanhPhu = await tonOChiNhanhPhu(prisma)') < dt.indexOf('Token làm mới TRƯỚC lượt 0'))

    console.log(`\n${hong ? '✗' : '✓'} ${dat} đạt, ${hong} hỏng`)
    if (hong) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
