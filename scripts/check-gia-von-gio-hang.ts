/**
 * Bộ soát NÚT XEM GIÁ VỐN TRONG GIỎ HÀNG Ở QUẦY (01/01/2027).
 *   npx tsx scripts/check-gia-von-gio-hang.ts [thư mục mã nguồn web]
 *
 * Canh GET /api/products/gia-von (routes/products.ts) — chủ shop: «hiện 1 nút xem giá vốn nhưng mà ai có thẩm quyền mới có nút đó».
 *  A. Ai đọc được: đúng bốn ô của QUYEN_GIA_VON; người khác 403 và con số không lọt ra ở đâu trong câu trả lời.
 *  B. Trả gì: giá vốn từng mã; chưa ghi giá vốn ⇒ null (không phải 0); mã không còn ⇒ không có khoá; quá trần ⇒ báo, không cắt bớt.
 *  C. Web chép danh sách quyền: lệch với máy chủ thì có người thấy nút mà bấm ra lỗi, hoặc có quyền mà không thấy nút.
 *
 * HTTP thật qua Express: đúng middleware + handler, chỉ thay phần đăng nhập và CSDL. Không DB, không mạng ngoài. Số liệu là số bịa.
 */
import fs from 'fs'
import http from 'http'
import path from 'path'
import express from 'express'
import type { AddressInfo } from 'net'
import productRouter from '../src/routes/products'
import { authMiddleware } from '../src/middleware/auth'
import { QUYEN_GIA_VON } from '../src/lib/anTruongTheoQuyen'

let soDat = 0, soHong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    if (ok) soDat++
    else soHong++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet).slice(0, 500) : ''}`)
}
const nhom = (ten: string) => console.log(`\n── ${ten}`)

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
    // Quyền lẻ: danh sách đã gán THAY quyền theo vai trò
    ...QUYEN_GIA_VON.map(o => ({ id: `o:${o}`, role: 'cashier', permissions: Q('pos.can_sell', 'products.view_list', o) })),
    { id: 'quanLyBiBot', role: 'manager', permissions: Q('pos', 'products.view_list', 'transactions.view_list', 'reports.view_sales') },
    { id: 'suaHang', role: 'staff', permissions: Q('products.view_list', 'products.view_stock', 'products.edit_info', 'transactions.view_detail') },
    { id: 'quyenHong', role: 'cashier', permissions: '{không phải JSON' },
]

/* Số lạ, dò được trong cả câu trả lời; giá bán và tồn dưới đây không chứa chuỗi này. */
const VON = 61237.5
const HANG: Dong[] = [
    { id: 'sp1', name: 'Quạt thử', sku: 'QT-1', sellingPrice: 99000, stock: 4, costPrice: VON },
    { id: 'sp2', name: 'Đèn thử', sku: 'DT-1', sellingPrice: 50000, stock: 2, costPrice: 30000 },
    { id: 'spChuaVon', name: 'Ổ cắm thử', sku: 'OC-1', sellingPrice: 20000, stock: 1, costPrice: 0 },
    { id: 'spVonAm', name: 'Dây thử', sku: 'DA-1', sellingPrice: 20000, stock: 1, costPrice: -5 },
]

async function main() {
    const ghiNhan: any[] = []
    let hong: 'user' | 'product' | null = null
    const P: any = {
        user: { findUnique: async (a: any) => { if (hong === 'user') throw new Error('thử: đứt kết nối'); return NGUOI.find(u => u.id === a.where.id) || null } },
        product: {
            findMany: async (a: any) => {
                ghiNhan.push(a)
                if (hong === 'product') throw new Error('thử: đứt kết nối')
                return HANG.filter(h => a.where.id.in.includes(h.id)).map(h => Object.fromEntries(Object.keys(a.select || h).map(k => [k, h[k]])))
            },
            // GET /:id đọc bằng hàm này — đường mới mà đứng dưới nó thì 'gia-von' bị hiểu là một mã hàng
            findFirst: async () => null,
        },
    }

    const tuyen = (productRouter as any).stack.find((l: any) => l.route?.path === '/gia-von' && l.route.methods.get)
    dung('có GET /gia-von, lớp đầu là đăng nhập', tuyen?.route.stack[0].handle === authMiddleware)
    for (const l of (productRouter as any).stack) for (const s of l.route?.stack || []) if (s.handle === authMiddleware) s.handle = (_q: any, _s: any, n: any) => n()

    const app = express()
    app.use((req: any, _res, next) => {
        const u = NGUOI.find(x => x.id === decodeURIComponent(String(req.headers['x-thu-nguoi'] || '')))
        if (u) req.user = { userId: u.id, role: u.role, storeSchema: 'store_thu', isMainBranch: true }
        req.storePrisma = P
        next()
    })
    app.use('/products', productRouter)
    const sv = app.listen(0, '127.0.0.1')
    await new Promise(r => sv.once('listening', r))
    const port = (sv.address() as AddressInfo).port
    // http.get chứ không fetch: Node trên Windows vỡ lúc thoát khi fetch đang dọn kết nối — ca nào cũng đạt mà mã thoát khác 0
    const goi = (ai: string, duoi: string) => new Promise<{ ma: number; than: any; chu: string }>((xong, loi) => {
        http.get({ host: '127.0.0.1', port, path: `/products/gia-von${duoi}`, agent: false, headers: { 'x-thu-nguoi': encodeURIComponent(ai) } }, r => {
            let chu = '', than: any = null
            r.setEncoding('utf8').on('data', d => { chu += d }).on('end', () => {
                try { than = JSON.parse(chu) } catch { /* để null */ }
                xong({ ma: r.statusCode || 0, than, chu })
            })
        }).on('error', loi)
    })
    const nuot = console.error
    const imLoi = async <T>(f: () => Promise<T>) => { console.error = () => { }; try { return await f() } finally { console.error = nuot } }

    nhom('A. Ai đọc được')
    for (const ai of ['chu', 'chuOwner', 'quanLy', ...QUYEN_GIA_VON.map(o => `o:${o}`)]) {
        const r = await goi(ai, '?ids=sp1')
        dung(`${ai}: đọc được`, r.ma === 200 && r.than?.data?.giaVon?.sp1 === VON, r)
    }
    for (const ai of ['thuNgan', 'nhanVien', 'baoHanh', 'taiXe', 'quanLyBiBot', 'suaHang', 'quyenHong']) {
        ghiNhan.length = 0
        const r = await goi(ai, '?ids=sp1')
        dung(`${ai}: 403, không đọc hàng, không lọt số`, r.ma === 403 && ghiNhan.length === 0 && !r.chu.includes('61237'), r)
    }
    dung('chưa đăng nhập: 401', (await goi('', '?ids=sp1')).ma === 401)
    hong = 'user'
    const rHong = await imLoi(() => goi('o:products.view_cost', '?ids=sp1'))
    dung('đọc quyền hỏng: không trả giá vốn', rHong.ma >= 400 && !rHong.chu.includes('61237'), rHong)
    hong = null

    nhom('B. Trả gì')
    {
        ghiNhan.length = 0
        const r = await goi('chu', '?ids=sp1,sp2,spChuaVon,spVonAm,khongCon')
        const g = r.than?.data?.giaVon || {}
        dung('từng mã một giá, số lẻ giữ nguyên', g.sp1 === VON && g.sp2 === 30000, g)
        dung('chưa ghi giá vốn ⇒ null, không phải 0', 'spChuaVon' in g && g.spChuaVon === null, g)
        dung('giá vốn âm ⇒ null', 'spVonAm' in g && g.spVonAm === null, g)
        dung('mã không còn ⇒ không có khoá', !('khongCon' in g), g)
        dung('chỉ có giá vốn, không kèm tên, tồn, giá bán', JSON.stringify(Object.keys(r.than?.data || {})) === '["giaVon"]' && !/Quạt|99000/.test(r.chu), r)
        dung('đọc một lượt, chỉ lấy hai cột', ghiNhan.length === 1 && Object.keys(ghiNhan[0].select || {}).sort().join() === 'costPrice,id', ghiNhan)
    }
    {
        ghiNhan.length = 0
        const r = await goi('chu', '?ids=%20sp1%20,,sp1,sp2')
        dung('mã trùng, khoảng trắng, dấu phẩy thừa: bỏ', r.ma === 200 && JSON.stringify(ghiNhan[0]?.where?.id?.in) === '["sp1","sp2"]', ghiNhan)
        dung('ids lặp lại nhiều lần trên đường dẫn: gộp', (await goi('chu', '?ids=sp1&ids=sp2')).than?.data?.giaVon?.sp2 === 30000)
    }
    for (const [ten, duoi] of [['thiếu ids', ''], ['ids rỗng', '?ids='], ['ids toàn dấu phẩy', '?ids=,,']]) {
        ghiNhan.length = 0
        const r = await goi('chu', duoi)
        dung(`${ten}: 400, không đọc hàng`, r.ma === 400 && ghiNhan.length === 0, r)
    }
    {
        const nhieu = (n: number) => '?ids=' + Array.from({ length: n }, (_, i) => `m${i}`).join()
        dung('đúng trần 200 mã: đọc', (await goi('chu', nhieu(200))).ma === 200)
        ghiNhan.length = 0
        const r = await goi('chu', nhieu(201))
        dung('quá trần: 400 nói rõ con số, không lặng lẽ cắt bớt', r.ma === 400 && /200/.test(String(r.than?.error)) && ghiNhan.length === 0, r)
    }
    hong = 'product'
    const rDb = await imLoi(() => goi('chu', '?ids=sp1'))
    dung('đọc hàng hỏng: 500 có câu báo, không trả bảng rỗng', rDb.ma === 500 && !!rDb.than?.error && !rDb.than?.data, rDb)
    hong = null

    nhom('C. Web chép đúng danh sách quyền')
    const tepWeb = path.join(process.argv[2] || path.resolve(__dirname, '../../open-retail'), 'src/features/pos/giaVonGio.ts')
    if (!fs.existsSync(tepWeb)) console.log('  (bỏ qua: không thấy mã nguồn web cạnh đây)')
    else {
        const o = /QUYEN_GIA_VON\s*=\s*'([^']+)'/.exec(fs.readFileSync(tepWeb, 'utf8'))?.[1]?.split('|') || []
        dung('bốn ô ở web khớp máy chủ', [...o].sort().join() === [...QUYEN_GIA_VON].sort().join(), o)
    }

    sv.close()
    console.log(`\n${soHong ? '✗' : '✓'} check:gia-von-gio-hang — ${soDat}/${soDat + soHong} ca đạt`)
    process.exit(soHong ? 1 : 0)
}

main().catch(e => { console.error('[check:gia-von-gio-hang] vỡ:', e); process.exit(2) })
