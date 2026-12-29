/**
 * Bộ soát CỬA MCP BÁN HÀNG (/api/mcp/ban-hang — routes/mcpBanHang*.ts, lib/goiNoiBo.ts, lib/banHangAi.ts) — 29/12/2026.
 *   npx tsx scripts/check-mcp-ban-hang.ts
 * AI ngoài cầm MỘT khoá hẹp mà làm việc thật trên sàn, nên soát đúng những luật hỏng là mất tiền, lộ khách hoặc vượt quyền: công cụ
 * nào chạy ngay / phải xem trước, đường nội bộ nào được gọi, đơn nào được xác nhận / huỷ, giá nào được hạ. Prisma giả + fetch giả ghi
 * lại từng lời gọi, không CSDL, không mạng. Số liệu bịa.
 */
import fs from 'fs'
import path from 'path'
import { PDFDocument } from 'pdf-lib'
import { TOOLS, mcpAuth, taoXuLyMcp } from '../src/routes/mcp'
import cua, { MUON_CUA_CHUNG, TOOLS_BAN_HANG, cauLoiHeThong, chanPhien, chanSaiKieu, gocCongKhai, nhanMaKetNoi, themTrangThieu } from '../src/routes/mcpBanHang'
import { datDemTienIch } from '../src/lib/tienIchCuaHang'
import { BAN_HANG_DON_TOOLS, cachGiaoShopee, laiCuaDon, lyDoKhongHuy, lyDoKhongXacNhan, quyetCachGiao } from '../src/routes/mcpBanHangDon'
import { soatO, videoKhachCuaVu, videoThuocVu } from '../src/routes/mcpBanHangTra'
import { khoaViec } from '../src/routes/mcpBanHangHang'
import { khoaSku, mocVN, soatFlash, ttFlash } from '../src/routes/mcpBanHangKm'
import { TRAN_TONG_ANH, buocCua, cauDanhMucCu, cauSoCu, donChoXacNhan, gioVnTrong, docMaPhieu, docVePhieu, hangCuaDon, keDonDeLau, matKetNoi, soKhoChuaTin, taoVePhieu } from '../src/lib/banHangAi'
import { chonSoDo, docGoiDaKhai, goiTuShopee } from '../src/lib/goiHangDaKhai'
import { baiTuShopee, baiTuTikTok, docBaiDang, lanXemAnh, timBaiDang } from '../src/lib/baiDangTrenSan'
import { HAN_CONG_CU_MS, TIEU_DE_VE, _soVe, duocGoiNoiBo, nhanVe, phatVe } from '../src/lib/goiNoiBo'
import { dungThuocTinh, moTaTikTok } from '../src/lib/dangNhapTikTok'
import { catKhungHinh, mocGiay, ramCatKhung } from '../src/lib/khungHinhVideo'
import { gonLoiKhach, khachKeuMay } from '../src/lib/lyDoTraHang'
import donOnline from '../src/routes/onlineOrders'
import { dauJpeg, keHoachAnh, themHuong, thuTruocNeuLon } from '../src/lib/anhLon'
import { chupBoNho } from '../src/lib/canhBoNho'
import { kichThuocAnh } from '../src/lib/zaloKengi'
import { CAU_XEM_TRUOC, CHINH_SACH_MAC_DINH, cauNangLenSan, khoBoNho, thamSoTinh, vuotBienDong } from '../src/lib/shopeePilot'
import { TikTokService } from '../src/services/platforms/tiktok'
import { NoiDungCoAnh, ToolError } from '../src/lib/mcpTypes'

process.env.JWT_SECRET = 'khoa-cua-bo-soat'
let dat = 0
const hong: string[] = []
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    if (ok) { dat++; return }
    hong.push(ten)
    console.log(`✗ ${ten}${chiTiet === undefined ? '' : ' — ' + (JSON.stringify(chiTiet) ?? String(chiTiet)).slice(0, 500)}`)
}
const loiCua = async (f: () => unknown): Promise<string> => { try { await f(); return '' } catch (e: any) { return e instanceof ToolError ? e.message : `KHÔNG PHẢI ToolError: ${e?.message}` } }
const nguon = (t: string) => fs.readFileSync(path.join(__dirname, '..', t), 'utf8')
const cong = (ten: string) => TOOLS_BAN_HANG.find(t => t.name === ten)!
const giong = (a: string[], b: string[]) => [...a].sort().join() === [...b].sort().join()

const NGUOI: any = { userId: 'u1', email: 'chu@thu.test', role: 'admin', storeId: 's1', storeCode: 'THU', branchId: 'b1', branchSchema: 'x', storeSchema: 'x', isMainBranch: true }
const PHIEN = { user: NGUOI, storePrisma: {} }

/** fetch giả: ghi lại lời gọi nội bộ, trả theo hàm; lời gọi ra ngoài thì hỏng luôn như đứt mạng */
const goi: { method: string; duong: string; body: any; ve: string }[] = []
let tra: (g: { method: string; duong: string; body: any }) => { ma?: number; j: any } = () => ({ j: { success: true, data: {} } })
globalThis.fetch = (async (u: any, o: any = {}) => {
    const url = new URL(String(u))
    if (url.hostname !== '127.0.0.1') throw new Error('bộ soát chặn mạng')
    const g = { method: o.method, duong: url.pathname + url.search, body: o.body ? JSON.parse(o.body) : undefined, ve: o.headers?.[TIEU_DE_VE] }
    nhanVe(g.ve, g.method, g.duong, '127.0.0.1'); goi.push(g)
    const r = tra(g)
    return new Response(JSON.stringify(r.j), { status: r.ma || 200, headers: { 'content-type': 'application/json' } })
}) as any

async function main() {
    // ─── 1. Cửa: có gì, không có gì ───────────────────────────────────────────────────────
    const ten = TOOLS_BAN_HANG.map(t => t.name), chung = new Set(TOOLS.map(t => t.name))
    dung('tên công cụ không trùng nhau', new Set(ten).size === ten.length, ten.filter((t, i) => ten.indexOf(t) !== i))
    dung('mượn từ cửa chung đúng 18 công cụ đã duyệt — thêm công cụ có tên / điện thoại / địa chỉ khách, sổ sách, lương, thuế là lộ cho AI ngoài', giong([...MUON_CUA_CHUNG], [
        'search_products', 'get_product', 'low_stock_products', 'reorder_plan', 'online_orders_by_day', 'shopee_shop_info', 'shopee_sync_listings', 'shopee_suggest_price', 'shopee_category_suggest',
        'shopee_category_attributes', 'shopee_create_listing', 'shopee_review_listings', 'shopee_update_price', 'shopee_toggle_listing', 'lazada_shop_info', 'lazada_review_skus', 'lazada_suggest_price', 'lazada_update_price']))
    dung('công cụ bán hàng mới KHÔNG lọt sang danh sách chung (trợ lý web, việc AI hẹn giờ, 7 nhân viên AI chỉ đọc)', ten.every(t => !chung.has(t) || MUON_CUA_CHUNG.includes(t as any)))
    const coThat = (t: any) => !!t.inputSchema?.properties?.lam_that
    dung('công cụ có bước xem trước (lam_that)', giong(TOOLS_BAN_HANG.filter(coThat).map(t => t.name), ['confirm_orders', 'cancel_order', 'answer_buyer_cancel', 'dispute_return', 'add_return_evidence',
        'tiktok_create_draft_listing', 'push_channel_stock', 'shopee_flash_sale_create', 'shopee_flash_sale_cancel']) && TOOLS_BAN_HANG.filter(coThat).every(t => t.write))
    dung('công cụ ghi KHÔNG có bước xem trước: chỉ đồng bộ, soạn nháp, nội dung hàng, và 4 công cụ giá / đăng đi qua luật của Pilot', giong(TOOLS_BAN_HANG.filter(t => t.write && !coThat(t)).map(t => t.name), [
        'sync_channel_orders', 'sync_channel_fees', 'sync_returns', 'draft_chat_reply', 'discard_chat_drafts', 'update_product_description', 'extract_product_features', 'set_cover_photo', 'tiktok_update_price',
        'lazada_scan_brands', 'lazada_create_listing', 'shopee_create_discount', 'shopee_create_combo', 'lazada_create_promo', 'lazada_end_promo', 'lazada_create_combo', 'cancel_pilot_draft',
        'shopee_sync_listings', 'shopee_create_listing', 'shopee_update_price', 'shopee_toggle_listing', 'lazada_update_price']))
    dung('việc khó lấy lại được đánh dấu nguy hiểm cho ứng dụng AI hỏi người', ['cancel_order', 'answer_buyer_cancel', 'dispute_return', 'add_return_evidence', 'push_channel_stock', 'shopee_flash_sale_create'].every(t => cong(t).nguyHiem === true))
    dung('công cụ của Pilot nào thì gắn Pilot đó (chưa bật thì ẩn)', TOOLS_BAN_HANG.every(t => /^(tiktok|lazada)_/.test(t.name) ? t.tienIch === `${t.name.split('_')[0]}_pilot`
        : /^shopee_/.test(t.name) && !/^shopee_flash_sale_/.test(t.name) ? t.tienIch === 'shopee_pilot' : !t.tienIch))
    const TEP = ['Don', 'Tra', 'Chat', 'Hang', 'Km'].map(x => `src/routes/mcpBanHang${x}.ts`), ma = TEP.map(nguon)
    const soSanh = ma.flatMap(s => [...s.matchAll(/a\??\.lam_that([^,;)?]{0,12})/g)].map(m => m[1]!.trim()))
    dung('lam_that luôn so ĐÚNG true — chữ "false" không thành làm thật', soSanh.length >= 9 && soSanh.every(s => /^[!=]== true/.test(s)), soSanh)
    dung('không công cụ nào nhận hàng hoàn / duyệt trả / đổi trạng thái hàng loạt / gửi tin cho khách', ma.every(s => !/['`][^'`\n]*(\/process|bulk-update|\/send|sync-products)['`?$]|send_autoreply|\.sendMessage\(/.test(s)))

    // ─── 2. Phiên + vé nội bộ ───────────────────────────────────────────────────────────
    const phien = (req: any) => { let ma = 0, qua = false; chanPhien(req, { status: (m: number) => { ma = m; return { json: () => undefined } } } as any, () => { qua = true }); return qua ? 'qua' : ma }
    dung('đăng nhập: chỉ chủ / quản lý; thu ngân, nhân viên, bảo hành, tài xế ⇒ 403', ['admin', 'owner', 'manager'].every(role => phien({ user: { role } }) === 'qua') && ['cashier', 'staff', 'warranty', 'driver', '', undefined].every(role => phien({ user: { role } }) === 403))
    dung('khoá API đi qua bước này (phạm vi khoá đã soát ở authMiddleware)', phien({ user: { role: 'cashier' }, apiKeyScopes: 'ban-hang' }) === 'qua')
    // Mã kết nối một dòng (Claude web / điện thoại): tách thành hai tiêu đề quen thuộc TRƯỚC bước kiểm khoá; tiêu đề khác để nguyên
    const quaBuoc = (cua as any).stack.find((l: any) => l.route?.path === '/' && l.route.methods.post).route.stack.map((l: any) => l.handle)
    dung('thứ tự ở cửa: tách mã kết nối → kiểm khoá → chặn vai trò → chạy', quaBuoc.length === 4 && quaBuoc[0] === nhanMaKetNoi && quaBuoc[1] === mcpAuth && quaBuoc[2] === chanPhien)
    const tach = (headers: any) => { const r: any = { headers: { ...headers } }; let tiep = 0; nhanMaKetNoi(r, {} as any, () => { tiep++ }); return tiep === 1 ? r.headers : null }
    dung('mã kết nối ⇒ khoá + mã cửa hàng trong mã thắng tiêu đề gửi kèm, bỏ authorization', JSON.stringify(tach({ authorization: 'Bearer THU~ak_1a.2b', 'x-store-code': 'KHAC' })) === JSON.stringify({ 'x-store-code': 'THU', 'x-api-key': 'ak_1a.2b' }))
    dung('JWT / khoá thường: không đụng tới tiêu đề', [{ authorization: 'Bearer aaa.bbb.ccc' }, { 'x-api-key': 'ak_1a.2b', 'x-store-code': 'THU' }, {}].every(h => JSON.stringify(tach(h)) === JSON.stringify(h)))
    const D = '/api/online-orders?page=1', DC = '127.0.0.1'
    let v = phatVe(PHIEN, 'GET', D)
    dung('vé nội bộ: đúng thì nhận, lần hai thì không', nhanVe(v, 'GET', D, DC)?.user === NGUOI && nhanVe(v, 'GET', D, DC) === null)
    for (const [t, f] of [['đường khác', (x: string) => nhanVe(x, 'GET', '/api/online-orders?page=2', DC)], ['phương thức khác', (x: string) => nhanVe(x, 'POST', D, DC)], ['địa chỉ ngoài', (x: string) => nhanVe(x, 'GET', D, '169.254.8.1')],
        ['không địa chỉ', (x: string) => nhanVe(x, 'GET', D, undefined)], ['quá 30 giây', (x: string) => nhanVe(x, 'GET', D, DC, Date.now() + 30_001)]] as const) {
        v = phatVe(PHIEN, 'GET', D); dung(`vé nội bộ: ${t} ⇒ từ chối và cháy luôn`, f(v) === null && nhanVe(v, 'GET', D, DC) === null)
    }
    const cam: [string, string][] = [['POST', '/api/api-keys'], ['GET', '/api/employees'], ['PUT', '/api/online-orders/returns/r1/process'], ['POST', '/api/online-orders/bulk-update'], ['POST', '/api/online-orders/chat/shopee/send'],
        ['GET', '/api/online-orders/../api-keys'], ['GET', '/api/thong-tin-san-pham/..%2f..%2fapi-keys'], ['GET', '/api/thong-tin-san-pham/a/../../api-keys'], ['PUT', '/api/online-orders/../employees/x/status'],
        ['DELETE', '/api/flash-sales/plans/..'], ['PUT', '/api/online-orders/../status'], ['GET', '/api/thong-tin-san-pham/..'], ['DELETE', '/api/online-orders/x'], ['POST', '/api/shopee-pilot/execute'], ['POST', '/api/pilot-doi/khan-cap'], ['POST', '/api/online-orders/channels'], ['PATCH', '/api/online-orders/x/status']]
    dung('đường ngoài danh sách thì không phát vé', cam.every(([m, d]) => !duocGoiNoiBo(m, d)), cam.filter(([m, d]) => duocGoiNoiBo(m, d)))
    dung('xin vé cho đường cấm ⇒ ToolError, không vé nào nằm lại', /không hợp lệ/.test(await loiCua(() => phatVe(PHIEN, 'POST', '/api/api-keys'))) && _soVe() === 0)
    // Đường mà mã nguồn các công cụ gọi phải có đủ trong danh sách — thiếu thì công cụ hỏng lúc chạy thật
    const DUONG_TT = '/api/thong-tin-san-pham', thieu: string[] = []
    let soDuong = 0
    for (const [i, s] of [...ma, nguon('src/routes/mcpBanHang.ts')].entries()) for (const m of s.matchAll(/goi(?:Lay|NoiBo)\(ctx, '([A-Z]+)', (`[^`]+`|'[^']+'|DUONG_TT)/g)) {
        const d = m[2] === 'DUONG_TT' ? DUONG_TT : m[2]!.slice(1, -1).replace('${DUONG_TT}', DUONG_TT).replace('${duong}', '/api/online-orders/returns/x').replace('${k.platform}', 'shopee').replace(/\$\{[^}]+\}/g, 'x')
        soDuong++; if (!duocGoiNoiBo(m[1]!, d)) thieu.push(`${TEP[i] || 'mcpBanHang.ts'}: ${m[1]} ${d}`)
    }
    dung('mọi đường nội bộ trong mã nguồn đều được phép', soDuong >= 30 && !thieu.length, { soDuong, thieu })

    // ─── 3. Đơn ─────────────────────────────────────────────────────────────────────────
    const TT = ['UNPAID', 'ON_HOLD', 'READY_TO_SHIP', 'RETRY_SHIP', 'AWAITING_SHIPMENT', 'PROCESSED', 'AWAITING_COLLECTION', 'SHIPPED', 'IN_TRANSIT', 'TO_CONFIRM_RECEIVE', 'DELIVERED', 'COMPLETED', 'IN_CANCEL', 'CANCELLED', 'TO_RETURN', '', 'LẠ']
    const SAN = ['shopee', 'tiktok', 'lazada', 'mii', 'website', '']
    const luoi = (f: (o: any) => boolean) => SAN.flatMap(platform => TT.filter(t => f({ platform, status: t, externalStatus: t })).map(t => `${platform}:${t}`))
    dung('xác nhận: chỉ Shopee READY_TO_SHIP và TikTok AWAITING_SHIPMENT', giong(luoi(o => lyDoKhongXacNhan(o) === null), ['shopee:READY_TO_SHIP', 'tiktok:AWAITING_SHIPMENT']))
    dung('xác nhận: trạng thái THẬT của sàn thắng trạng thái Kengi', !!lyDoKhongXacNhan({ platform: 'shopee', status: 'READY_TO_SHIP', externalStatus: 'CANCELLED' }) && lyDoKhongXacNhan({ platform: 'Shopee', status: 'processing', externalStatus: 'ready_to_ship' }) === null)
    dung('huỷ vì hết hàng: đúng các bước sàn còn cho huỷ', giong(luoi(o => lyDoKhongHuy(o, 'het_hang') === null), ['shopee:UNPAID', 'shopee:READY_TO_SHIP', 'shopee:PROCESSED', 'tiktok:UNPAID', 'tiktok:ON_HOLD', 'tiktok:AWAITING_SHIPMENT', 'tiktok:AWAITING_COLLECTION']))
    dung('huỷ theo yêu cầu khách: TikTok không nhận lý do này', giong(luoi(o => lyDoKhongHuy(o, 'khach_yeu_cau') === null), ['shopee:UNPAID', 'shopee:READY_TO_SHIP', 'shopee:PROCESSED']))
    dung('đơn đã trả hàng (Kengi "returned", sàn vẫn COMPLETED) không bị coi là đã giao', buocCua({ status: 'returned', externalStatus: 'COMPLETED' }) === 'da_huy' && buocCua({ status: 'COMPLETED', externalStatus: 'COMPLETED' }) === 'da_giao')
    const buocLz = (status: string, externalStatus: string, platform = 'lazada') => buocCua({ platform, status, externalStatus })
    dung('Lazada: đứng mãi ở "confirmed" cả khi đã giao xong ⇒ theo Kengi, Kengi chưa dò ra thì không gọi là chờ xác nhận; ready_to_ship là chờ lấy', buocLz('delivered', 'confirmed') === 'da_giao' && buocLz('shipping', 'confirmed') === 'dang_giao'
        && buocLz('confirmed', 'confirmed') === 'khac' && buocLz('confirmed', 'ready_to_ship') === 'cho_lay' && buocLz('confirmed', 'packed') === 'cho_xac_nhan' && buocLz('pending', 'pending') === 'cho_xac_nhan' && buocLz('pending', 'unpaid') === 'chua_tra_tien')
    dung('sàn khác: ready_to_ship, confirmed vẫn là chờ xác nhận', buocLz('READY_TO_SHIP', 'READY_TO_SHIP', 'shopee') === 'cho_xac_nhan' && buocLz('confirmed', 'confirmed', 'website') === 'cho_xac_nhan')
    const cg = (r: any, c?: string) => quyetCachGiao(cachGiaoShopee(r), c) as any
    dung('cách giao: sàn cho một cách thì lấy cách đó (mảng rỗng vẫn là "được")', cg({ info_needed: { pickup: [] } }).cach === 'pickup' && cg({ info_needed: { dropoff: ['branch_id'] } }).cach === 'dropoff')
    dung('cách giao: sàn cho hai cách thì PHẢI hỏi, chọn cách sàn không cho thì từ chối', /hai cách/.test(cg({ info_needed: { pickup: [], dropoff: [] } }).loi) && !!cg({ info_needed: { pickup: [] } }, 'dropoff').loi && cg({ info_needed: { pickup: [], dropoff: [] } }, 'dropoff').cach === 'dropoff')
    const diaChi = (id: number, khung: string[], co: string[] = []) => ({ address_id: id, address_flag: co, time_slot_list: khung.map(k => ({ pickup_time_id: k, time_text: `khung ${k}` })) })
    dung('khung giờ lấy: địa chỉ lấy hàng của shop đứng trước ⇒ khung đầu đúng là khung sàn sẽ dùng', cachGiaoShopee({ info_needed: { pickup: [] }, pickup: { address_list: [diaChi(1, ['a1']), diaChi(2, ['b1', 'b2'], ['pickup_address'])] } }).khungGio.map(k => k.id).join() === 'b1,b2,a1')
    dung('cách giao: không đọc được thì không đoán', /Chưa đọc được/.test((quyetCachGiao({ toiLay: null, guiBuuCuc: null, khungGio: [], loi: 'đứt mạng' }, undefined) as any).loi))

    const don = (id: string, o: any = {}) => ({ id, orderNumber: `SPE-${id}`, externalOrderId: id, channelId: 'k1', channelName: 'Gian Thử', platform: 'shopee', status: 'READY_TO_SHIP', externalStatus: 'READY_TO_SHIP', trackingNumber: null,
        total: 100000, createdAt: new Date(), customerPhone: '0900000001', shippingAddress: 'Đường Bịa', items: [{ productName: 'Đèn', sku: 'DEN', quantity: 1, unitPrice: 100000, productId: null, product: null }], ...o })
    let kho: any[] = [], daTungLam = false
    const nhatKy = new Map<string, any>()
    const prisma: any = new Proxy({ onlineOrder: { findMany: async () => kho, findFirst: async () => kho[0], findUnique: async () => kho[0] }, auditLog: {
        findFirst: async () => daTungLam ? { id: 'a' } : null, create: async ({ data }: any) => { nhatKy.set(data.id, data); return data }, findUnique: async ({ where }: any) => nhatKy.get(where.id) ?? null } }, {
        get: (t: any, k: string) => t[k] ?? { findFirst: async () => null, findUnique: async () => null, findMany: async () => [] },
    })
    const ctx: any = { prisma, scopes: 'read,write', storeCode: 'THU', phien: PHIEN, gocApi: 'https://api.thu.test', nguon: 'MCP (bộ soát)' }
    const chay = async (t: string, a: any) => { goi.length = 0; const r: any = await cong(t).run(a, ctx); return r instanceof NoiDungCoAnh ? r.duLieu : r }
    const ghi = () => goi.filter(g => g.method !== 'GET')
    kho = [don('A1'), don('A2'), don('A3', { externalStatus: 'SHIPPED' })]
    tra = () => ({ j: { success: true, data: { externalStatus: 'PROCESSED', trackingNumber: 'VD1', customerPhone: '0900000001' } } })
    for (const lam_that of [undefined, false, 'true', 1]) { const r = await chay('confirm_orders', { don: ['A1'], cach_giao: 'pickup', lam_that }); dung(`xác nhận đơn với lam_that = ${JSON.stringify(lam_that)} ⇒ chỉ xem trước`, !ghi().length && /XEM TRƯỚC/.test(r.cheDo), goi) }
    let r = await chay('confirm_orders', { don: ['A1', 'A2', 'A3'], cach_giao: 'pickup' })
    dung('LẦN ĐẦU xác nhận qua Kengi: xem trước nói sẵn là chỉ làm một đơn và cách soát', /chỉ làm MỘT đơn/.test(r.lanDau) && /get_order/.test(r.lanDau), r)
    r = await chay('confirm_orders', { don: ['A1', 'A2', 'A3'], cach_giao: 'pickup', lam_that: true })
    dung('LẦN ĐẦU: làm đúng một đơn, chỉ cách AI tự soát rồi gọi lại phần còn lại', ghi().length === 1 && /chỉ làm một đơn \(SPE-A1: đã xác nhận\)/.test(r.don[1].lyDo) && /get_order/.test(r.don[1].lyDo) && r.don[2].ketQua === 'bỏ qua', r.don)
    { const cu = tra; tra = () => ({ ma: 400, j: { success: false, error: 'Shopee từ chối: hết hạn' } }); r = await chay('confirm_orders', { don: ['A1', 'A2'], cach_giao: 'pickup', lam_that: true }); tra = cu }
    dung('LẦN ĐẦU mà đơn đầu hỏng: không bảo gọi lại phần còn lại như thể đã xong', ghi().length === 1 && /SPE-A1: hỏng/.test(r.don[1].lyDo) && !/get_order/.test(r.don[1].lyDo), r.don)
    dung('gọi đúng đường web, mang cách giao đã chọn', ghi()[0]?.method === 'PUT' && ghi()[0]?.duong === '/api/online-orders/A1/status' && ghi()[0]?.body.status === 'PROCESSED' && ghi()[0]?.body.cachGiao === 'pickup', ghi()[0])
    daTungLam = true
    r = await chay('confirm_orders', { don: ['A1', 'A2', 'A3'], cach_giao: 'pickup', lam_that: true })
    dung('đã từng xác nhận thì làm cả loạt, vẫn bỏ qua đơn sai trạng thái', ghi().length === 2 && !JSON.stringify(ghi()).includes('A3'))
    dung('đã từng xác nhận thì xem trước không nhắc chuyện lần đầu', !(await chay('confirm_orders', { don: ['A1'], cach_giao: 'pickup' })).lanDau)
    r = await chay('confirm_orders', { don: ['A1'], lam_that: true })
    dung('chưa biết cách giao thì chưa làm', !ghi().length && r.don[0].ketQua === 'chưa làm', r.don)
    // Ứng dụng Claude tự bỏ lượt gọi sau 240 giây: công cụ phải trả lời trước, dừng GIỮA hai đơn và nói đơn nào chưa đụng tới
    const gioThat = Date.now; let troi = 0; Date.now = () => gioThat() + troi
    const traCu = tra; tra = () => { troi += 140_000; return traCu() }
    r = await chay('confirm_orders', { don: ['A1', 'A2'], cach_giao: 'pickup', lam_that: true }); Date.now = gioThat; tra = traCu
    dung('sàn trả lời chậm: hết giờ thì dừng, đơn sau báo CHƯA LÀM', ghi().length === 1 && r.don[0].ketQua === 'đã xác nhận' && r.don[1].ketQua === 'chưa làm' && /hết giờ/.test(r.don[1].lyDo), r.don)
    const cho = [...ma, nguon('src/lib/goiNoiBo.ts')].flatMap(s => [...s.matchAll(/hanMs(?::| = o\.hanMs \?\?) ([\w]+)/g)].map(m => m[1]!)).filter(x => x !== 'number')
    dung('không công cụ nào chờ quá 240 giây', HAN_CONG_CU_MS <= 230_000 && cho.length >= 15 && cho.every(x => x === 'HAN_CONG_CU_MS' || Number(x.replace(/_/g, '')) <= 230_000), cho)
    tra = () => ({ ma: 400, j: { success: false, error: 'Shopee từ chối: hết hạn' } })
    r = await chay('confirm_orders', { don: ['A1'], cach_giao: 'pickup', lam_that: true })
    dung('sàn từ chối ⇒ báo hỏng nguyên câu, không báo xong', r.don[0].ketQua === 'hỏng' && /Shopee từ chối/.test(r.don[0].lyDo) && /0\/1/.test(r.cheDo), r)
    dung('quá 20 đơn một lần ⇒ từ chối', /tối đa 20/.test(await loiCua(() => chay('confirm_orders', { don: Array.from({ length: 21 }, (_, i) => `X${i}`) }))))

    tra = () => ({ j: { success: true, data: { externalStatus: 'CANCELLED', customerPhone: '0900000001', shippingAddress: 'Đường Bịa' } } })
    kho = [don('A1')]
    r = await chay('cancel_order', { don: 'A1', ly_do: 'het_hang' }); dung('huỷ đơn: mặc định chỉ xem trước', !ghi().length && /chưa huỷ/.test(r.cheDo))
    dung('huỷ đơn: thiếu lý do ⇒ từ chối', /ly_do/.test(await loiCua(() => chay('cancel_order', { don: 'A1' }))))
    r = await chay('cancel_order', { don: 'A1', ly_do: 'het_hang', lam_that: true }); dung('huỷ đơn: làm thật gửi đúng lý do của sàn', ghi().length === 1 && ghi()[0]!.body.cancelReason === 'OUT_OF_STOCK' && r.daGuiHuy)
    kho = [don('A1', { externalStatus: 'IN_CANCEL' })]
    dung('khách đang xin huỷ ⇒ không huỷ ngang', /answer_buyer_cancel/.test(await loiCua(() => chay('cancel_order', { don: 'A1', ly_do: 'het_hang', lam_that: true }))) && !ghi().length)
    r = await chay('answer_buyer_cancel', { don: 'A1', dong_y: true, lam_that: true })
    dung('trả lời khách xin huỷ: không trả số điện thoại / địa chỉ khách cho AI', ghi()[0]!.body.operation === 'ACCEPT' && !/0900000001|Đường Bịa/.test(JSON.stringify(r)), r)
    dung('trả lời khách xin huỷ: phải nói rõ đồng ý hay không', /dong_y/.test(await loiCua(() => cong('answer_buyer_cancel').run({ don: 'A1', dong_y: 'true' }, ctx))))
    kho = [don('A1', { externalStatus: 'PROCESSED', trackingNumber: 'VD1' }), don('A2')]
    r = await chay('get_order', { don: 'A1' }); dung('xem đơn: không có số điện thoại / địa chỉ khách', r.maDon === 'SPE-A1' && !/0900000001|Đường Bịa/.test(JSON.stringify(r)), r)
    r = await chay('get_shipping_labels', { don: ['A1', 'A2'] })
    const m = new URL(r.link).searchParams.get('t')!, g = docMaPhieu(m)!, dong = nhatKy.get(g?.ve)
    dung('link phiếu: đúng tên miền, chỉ đơn đã xác nhận', r.link.startsWith('https://api.thu.test/api/mcp/ban-hang/phieu-giao?t=') && g?.cuaHang === 'THU' && r.boQua.length === 1, r)
    const ve: any = await docVePhieu(prisma, g.ve)
    dung('vé phiếu là dòng nhật ký chủ shop đọc được: AI nào tạo, đơn nào; không có thông tin khách', ve.userId === 'u1' && ve.maDon.join() === 'SPE-A1' && dong.userName === 'AI bán hàng — MCP (bộ soát)' && dong.action === 'link_phieu_giao' && !/0900000001|Đường Bịa|chu@thu/.test(JSON.stringify(dong)), dong)
    const NHIEU = Array.from({ length: 40 }, (_, i) => `SPE-${270101000 + i}ABCDEF`), v40 = await taoVePhieu(prisma, { user: NGUOI, nguoiLam: 'x' }, NHIEU), d40: any = await docVePhieu(prisma, docMaPhieu(v40.ma)!.ve)
    dung('link phiếu: 40 đơn vẫn ngắn như 1 đơn (AI phải chép lại cho người in), mở ra đủ 40', v40.ma.length === m.length && r.link.length < 125 && d40.maDon.join() === NHIEU.join(), r.link.length)
    const vLa = await taoVePhieu(prisma, { user: { ...NGUOI, storeCode: 'Cửa Hàng ~ Thử' }, nguoiLam: 'x' }, ['A'])
    dung('link phiếu: mã cửa hàng có dấu / khoảng trắng vẫn đọc lại đúng, link không cần mã hoá', docMaPhieu(vLa.ma)?.cuaHang === 'Cửa Hàng ~ Thử' && encodeURIComponent(vLa.ma) === vLa.ma, vLa.ma)
    dung('link phiếu: đổi cửa hàng, đổi vé, đổi chữ ký, thiếu khúc ⇒ không đọc', ['', undefined, 'abc.def', m.replace(/^THU/, 'KHAC'), m.replace(g.ve, docMaPhieu(v40.ma)!.ve), `${m.slice(0, -4)}AAAA`, m.slice(0, -1), `${m}A`].every(x => docMaPhieu(x) === null))
    nhatKy.set('pgKHACVIEC0000', { id: 'pgKHACVIEC0000', action: 'update', userId: 'u1', details: 'x: SPE-A1', createdAt: new Date() })
    dung('vé phiếu: quá 30 phút, dòng nhật ký việc khác, vé không có ⇒ không mở', 'loi' in await docVePhieu(prisma, g.ve, Date.now() + 31 * 60_000) && !('loi' in await docVePhieu(prisma, g.ve, Date.now() + 29 * 60_000)) && 'loi' in await docVePhieu(prisma, 'pgKHACVIEC0000') && 'loi' in await docVePhieu(prisma, 'pg000000000000'))
    process.env.JWT_SECRET = 'khoa-khac'; dung('link phiếu: khoá ký khác ⇒ không mở', docMaPhieu(m) === null); process.env.JWT_SECRET = 'khoa-cua-bo-soat'
    const soVe = nhatKy.size
    dung('link phiếu: máy chủ chưa đặt khoá ký ⇒ không tạo', await (async () => { const k = process.env.JWT_SECRET; delete process.env.JWT_SECRET; const l = await loiCua(() => taoVePhieu(prisma, { user: NGUOI, nguoiLam: 'x' }, ['A1'])); process.env.JWT_SECRET = k; return /khoá ký/.test(l) && nhatKy.size === soVe })())
    const p1 = await PDFDocument.create(); p1.addPage(); const goc = Buffer.from(await p1.save())
    dung('phiếu thiếu đơn nào thì thêm một trang ghi rõ (chữ có dấu không làm hỏng tệp)', (await PDFDocument.load(await themTrangThieu(goc, ['SPE-A9: lỗi thử — «chữ có dấu»']))).getPageCount() === 2)

    // Số chưa về đủ thì nói là chưa đủ: gian mất kết nối / lâu chưa kéo về mà báo "0 đơn" là AI kết luận hết việc
    const GIO = Date.parse('2027-01-05T03:00:00Z'), gianK = (o: any = {}) => ({ id: 'k', name: 'Gian A', platform: 'shopee', shopId: '1', coToken: true, tokenHetHan: new Date(GIO + 3600_000), dongBoCuoi: new Date(GIO - 600_000), ...o })
    const cu3 = (o: any, cc?: string) => cauSoCu([gianK(o)], cc, GIO)
    dung('số cũ: vừa kéo về ⇒ không kêu; token vừa hết ít giờ (máy tự làm mới) ⇒ không kêu', cu3({}) === null && cu3({ tokenHetHan: new Date(GIO - 5 * 3600_000) }) === null && !matKetNoi(gianK({ tokenHetHan: null }), GIO))
    dung('số cũ: 4 giờ chưa kéo, chưa kéo lần nào ⇒ nêu gian và công cụ phải gọi', /«Gian A» đồng bộ lần cuối .*sync_channel_orders/.test(cu3({ dongBoCuoi: new Date(GIO - 4 * 3600_000) }) || '') && /chưa đồng bộ lần nào.*sync_returns/.test(cu3({ dongBoCuoi: null }, 'sync_returns') || ''))
    dung('số cũ: chưa nối, token chết hơn một ngày ⇒ mất kết nối, không bảo đồng bộ', [{ coToken: false }, { tokenHetHan: new Date(GIO - 25 * 3600_000) }].every(o => /mất kết nối/.test(cu3(o) || '') && !/sync_/.test(cu3(o) || '')))
    dung('số cũ: MII đọc từ tệp, không có token ⇒ không phải mất kết nối', cu3({ platform: 'mii', coToken: false, tokenHetHan: null }) === null)
    // Danh mục hàng: máy chỉ tự kéo ĐƠN nên gian vẫn hiện «vừa đồng bộ» trong khi giá, tồn, tin đăng đứng im
    const GIO_MOI = new Date(GIO - 3600_000), GIO_CU = new Date(GIO - 5 * 86400_000)
    const nhomTin = (tin: any[]) => ({ groupBy: async (q: any) => {
        const moc = q.where.OR?.[1]?.syncedAt.lt, ds = tin.filter(x => q.where.channelId.in.includes(x.k) && q.where.status.in.includes(x.s || 'NORMAL') && (!moc || (q.where.OR[0].syncedAt === null && x.t === null) || (x.t && x.t < moc)))
        return [...new Set(ds.map(x => x.k))].map(k => { const c = ds.filter(x => x.k === k); return { channelId: k, _count: { _all: c.length }, _max: { syncedAt: c.reduce((m: any, x) => x.t && (!m || x.t > m) ? x.t : m, null) } } })
    } })
    const dmCu = (tin: any[], o: any = {}) => cauDanhMucCu({ onlineProduct: nhomTin(tin) }, [gianK(o), gianK({ id: 'k2', name: 'Gian B', platform: 'tiktok' })], GIO)
    const tinCu = [{ k: 'k', t: GIO_CU }, { k: 'k', t: new Date(+GIO_CU - 86400_000) }, { k: 'k', t: GIO_MOI }]
    const dm1 = await dmCu([...tinCu, { k: 'k2', t: GIO_MOI }])
    dung('danh mục cũ: quá nửa số tin đang bán chưa kéo lại ⇒ nêu gian, mốc kéo gần nhất, công cụ phải gọi; gian mới thì không nêu', /«Gian A» \(Shopee\) từ 10:00 31\/12\/2026/.test(dm1 || '') && /sync_channel_orders/.test(dm1 || '') && !/Gian B/.test(dm1 || ''), dm1)
    dung('danh mục cũ: chỉ một tin cũ (đã gỡ trên sàn), hoặc gian chưa có tin nào ⇒ không kêu', await dmCu([{ k: 'k', t: GIO_CU }, { k: 'k', t: GIO_MOI }, { k: 'k2', t: GIO_MOI }]) === null && await dmCu([]) === null)
    dung('danh mục cũ: tin đã ẩn / đã xoá không tính; tin chưa từng ghi giờ là cũ', await dmCu([{ k: 'k', t: GIO_CU, s: 'DELETED' }, { k: 'k', t: GIO_CU, s: 'DELETED' }, { k: 'k', t: GIO_MOI }]) === null && /«Gian A» \(Shopee\) từ chưa rõ lúc nào/.test(await dmCu([{ k: 'k', t: null }]) || ''))
    dung('danh mục cũ: gian mất kết nối, gian MII không bảo đồng bộ', await dmCu(tinCu, { coToken: false }) === null && await dmCu(tinCu, { platform: 'mii' }) === null)
    const hanCua = async (externalStatus: string) => { kho = [don('A1', { externalStatus, shipByDate: new Date(0) })]; return JSON.stringify(await chay('get_order', { don: 'A1' })).includes('"hanGiao":"07:00 01/01/1970"') }
    const chuCua = async (externalStatus: string) => { kho = [don('A1', { externalStatus })]; return JSON.stringify((await chay('get_order', { don: 'A1' })).hang) }
    dung('hàng chưa nối kho: đơn đang làm thì báo; đơn huỷ / xin huỷ Kengi không đi nối nữa nên không báo oan', /chưa nối/.test(await chuCua('READY_TO_SHIP')) && !/chưa nối/.test(await chuCua('IN_CANCEL')) && !/chưa nối/.test(await chuCua('CANCELLED')))
    dung('đơn đã rời shop / đã huỷ không còn hạn giao (để lại là AI báo quá hạn oan); đơn chưa giao thì có', await hanCua('READY_TO_SHIP') && await hanCua('PROCESSED') && !await hanCua('SHIPPED') && !await hanCua('COMPLETED') && !await hanCua('CANCELLED'))
    // Tồn là số SỔ: sổ âm không phải hết hàng, nói sai là AI giữ hay huỷ đơn của khách
    const ghiTon = (stock: number, o: any = {}) => (hangCuaDon(don('A1', { items: [{ productName: 'Đèn', sku: 'DEN', quantity: 2, productId: 'p', product: { sku: 'DEN', name: 'Đèn', stock } }], ...o }))[0] as any).ghiChuTon
    dung('hàng trong đơn: sổ âm ⇒ nói chưa chắc hết hàng; sổ thiếu ⇒ hỏi người kho; đủ hàng hoặc đơn đã trừ kho ⇒ không nói gì', /chưa chắc hết hàng/.test(ghiTon(-6)) && /hỏi người kho/.test(ghiTon(1)) && /hỏi người kho/.test(ghiTon(0)) && ghiTon(2) === undefined && ghiTon(-6, { stockDeducted: true }) === undefined)
    // Gian mất kết nối: đơn đứng im, hạn cũ nhất nên chiếm hết đầu bảng ⇒ tách ra, vẫn đếm và nói tên gian
    const hoiDon: any[] = [], pMat: any = new Proxy({
        onlineChannel: { findMany: async () => [{ id: 'k1', name: 'Gian Sống', platform: 'shopee', status: 'active', accessToken: 'x', tokenExpiresAt: new Date(Date.now() + 3600_000), lastSyncAt: new Date() }, { id: 'k9', name: 'Gian Chết', platform: 'shopee', status: 'active', accessToken: 'x', tokenExpiresAt: new Date(Date.now() - 9 * 86400_000), lastSyncAt: new Date(0) }] },
        onlineOrder: { findMany: async (q: any) => { if (!q.select.items) return []; hoiDon.push(q.where); return [don('A1', { channelId: q.where.channelId || 'k1' })] }, groupBy: async (q: any) => [['k1', 'Gian Sống', 2], ['k9', 'Gian Chết', 3]].filter(x => !q.where.channelId || q.where.channelId === x[0]).map(([channelId, channelName, n]) => ({ channelId, channelName, platform: 'shopee', status: 'READY_TO_SHIP', _count: { _all: n } })) },
    }, { get: (x: any, k: string) => x[k] ?? prisma[k] })
    r = await cong('list_orders_to_ship').run({}, { ...ctx, prisma: pMat })
    dung('đơn chờ giao: đơn của gian mất kết nối không lẫn vào danh sách, vẫn đếm và nói tên gian', r.tongDon === 2 && /^3 đơn của «Gian Chết»/.test(r.donGianMatKetNoi) && JSON.stringify(hoiDon[0].OR) === JSON.stringify([{ channelId: null }, { channelId: { notIn: ['k9'] } }]) && !r.chuY === false, [r, hoiDon])
    r = await cong('list_orders_to_ship').run({ kenh: 'Gian Chết' }, { ...ctx, prisma: pMat })
    dung('đơn chờ giao: hỏi đích danh gian mất kết nối thì liệt kê, kèm cảnh báo số cũ', hoiDon[1].channelId === 'k9' && !hoiDon[1].OR && r.tongDon === 3 && !r.donGianMatKetNoi && /mất kết nối/.test(r.canhBaoSoLieu), [r, hoiDon])
    // Đơn để lâu chưa ai xác nhận: số đếm theo hạn giao bỏ qua đơn trễ hơn 72 giờ và bỏ qua Lazada ⇒ kê riêng, gọi tên từng đơn
    const H = 3600_000, hoiLau: any[] = [], gianLau = [gianK(), gianK({ id: 'mii', platform: 'mii', coToken: false }), gianK({ id: 'chet', name: 'Gian Chết', coToken: false })]
    const dl = (ma: string, tre: number | null, dat: number, o: any = {}, luc = GIO) => ({ orderNumber: ma, channelId: 'k', channelName: 'Gian A', platform: 'shopee', status: 'READY_TO_SHIP', externalStatus: o.status || 'READY_TO_SHIP', trackingNumber: null, shippedAt: null,
        shipByDate: tre === null ? null : new Date(luc - tre * H), createdAt: new Date(luc - dat * H), ...o })
    const khoLau = (ds: any[]): any => ({ onlineOrder: { findMany: async (q: any) => {
        hoiLau.push(q); const w = q.where
        return ds.filter(x => w.status.in.includes(x.status) && x.shippedAt === w.shippedAt && x.createdAt >= w.createdAt.gte && (!w.OR || (w.OR[0].channelId === null && x.channelId === null) || (x.channelId !== null && !w.OR[1].channelId.notIn.includes(x.channelId))))
            .sort((a, b) => (q.orderBy?.createdAt === 'asc' ? 1 : -1) * (a.createdAt - b.createdAt)).slice(0, q.take)
    } } })
    const GIAN_LZ = { platform: 'lazada', channelName: 'Gian L' }
    const cxn = await donChoXacNhan(khoLau([
        dl('TRE-NHIEU-NGAY', 100, 150), dl('TRE-1-GIO', 1, 30), dl('DAT-TRUOC', -200, 160), dl('CO-VAN-DON', 100, 149, { trackingNumber: 'VD1' }), dl('HEN-LAY-LAI', 90, 148, { status: 'RETRY_SHIP', trackingNumber: 'VD2' }),
        dl('LZ-30-NGAY', null, 720, { ...GIAN_LZ, status: 'pending' }), dl('LZ-MOI', null, 10, { ...GIAN_LZ, status: 'pending' }), dl('LZ-XONG', null, 500, { ...GIAN_LZ, status: 'confirmed' }), dl('LZ-CHO-LAY', null, 90, { ...GIAN_LZ, status: 'confirmed', externalStatus: 'ready_to_ship' }),
        dl('TT-4-NGAY', null, 96, { platform: 'tiktok', status: 'AWAITING_SHIPMENT' }), dl('TT-2-NGAY', null, 48, { platform: 'tiktok', status: 'AWAITING_SHIPMENT' }), dl('TAY', null, 120, { channelId: null, channelName: null, platform: 'website', status: 'pending' }),
        dl('CUA-MII', 100, 140, { channelId: 'mii', platform: 'mii' }), dl('GIAN-CHET', 100, 141, { channelId: 'chet' }), dl('XUA', 2300, 2400), dl('DA-LAY', 100, 142, { shippedAt: new Date(GIO) }), dl('KHACH-HUY', 100, 143, { status: 'IN_CANCEL' }),
    ]), gianLau, GIO)
    dung('đơn để lâu: quá hạn giao bao lâu cũng kê; sàn không cho biết hạn thì quá 3 ngày; đơn đặt trước, đã có vận đơn, MII, gian mất kết nối, đã giao xong, đã lấy thì không', cxn.deLau.map(o => o.orderNumber).join() === 'LZ-30-NGAY,TRE-NHIEU-NGAY,HEN-LAY-LAI,TAY,TT-4-NGAY,TRE-1-GIO', cxn.deLau.map(o => o.orderNumber))
    dung('đơn chờ xác nhận: đếm cả đơn chưa tới hạn; chưa chạm trần', cxn.tong === 9 && !cxn.chamTran, cxn.tong)
    const lauNhieu = await donChoXacNhan(khoLau(Array.from({ length: 1001 }, (_, i) => dl(`N${i}`, 5, 100 + i / 1000))), gianLau, GIO)
    dung('đơn chờ xác nhận: chạm trần 1000 thì nói ra', lauNhieu.tong === 1000 && lauNhieu.chamTran)
    dung('kê đơn để lâu: mã, sàn, gian, hạn giao hoặc lúc đặt; quá 10 đơn thì nói còn bao nhiêu', giong(keDonDeLau(cxn.deLau.slice(0, 2)), ['LZ-30-NGAY — Lazada «Gian L», đặt 10:00 06/12/2026', 'TRE-NHIEU-NGAY — Shopee «Gian A», hạn giao 06:00 01/01/2027'])
        && keDonDeLau(lauNhieu.deLau).length === 11 && /còn 990 đơn nữa.*cho_xac_nhan/.test(keDonDeLau(lauNhieu.deLau)[10]!) && keDonDeLau(lauNhieu.deLau.slice(0, 10)).length === 10, keDonDeLau(cxn.deLau.slice(0, 2)))
    const NOW = Date.now(), hoiNhom: any[] = [], lauLz = dl('LZ-LAU', null, 300, { ...GIAN_LZ, channelId: 'k1', status: 'pending' }, NOW)
    const pLau: any = new Proxy({ onlineChannel: pMat.onlineChannel, onlineOrder: { findMany: async (q: any) => q.select.items ? [don('A1')] : khoLau([lauLz]).onlineOrder.findMany(q), groupBy: async (q: any) => { hoiNhom.push(q.by); return [['confirmed', 'confirmed', 4], ['confirmed', 'packed', 1]].map(([status, externalStatus, n]) => ({ channelId: 'k1', channelName: 'Gian L', platform: 'lazada', status, externalStatus, _count: { _all: n } })) } } } as any, { get: (x, k: string) => x[k] ?? prisma[k] })
    const xemDs = async (a: any): Promise<any> => cong('list_orders_to_ship').run(a, { ...ctx, prisma: pLau })
    const [dsHet, dsLay, dsKhac] = [await xemDs({ limit: 1 }), await xemDs({ buoc: 'cho_lay' }), await xemDs({ kenh: 'k9' })]
    dung('đơn chờ giao: danh sách bị cắt vẫn kê đơn để lâu ở đầu; hỏi bước khác, gian khác thì không', dsHet.chuY && /^LZ-LAU — Lazada/.test(dsHet.chuaXacNhanDaLau?.[0]) && !('chuaXacNhanDaLau' in dsLay) && !('chuaXacNhanDaLau' in dsKhac), [dsHet, dsLay, dsKhac])
    dung('đơn chờ giao: đếm theo gian cũng dùng trạng thái thật của sàn, khớp với từng dòng', hoiNhom[0].includes('externalStatus') && dsHet.demTheoGian['Gian L (Lazada)']['khác'] === 4 && dsHet.demTheoGian['Gian L (Lazada)']['chờ xác nhận (chuẩn bị hàng)'] === 1, dsHet.demTheoGian)
    const xemDon = async (channelId: string) => { const o = don('A1', { channelId }); return await cong('get_order').run({ don: 'A1' }, { ...ctx, prisma: new Proxy({ onlineChannel: pMat.onlineChannel, onlineOrder: { findMany: async () => [o], findUnique: async () => o } } as any, { get: (x, k: string) => x[k] ?? prisma[k] }) }) as any }
    dung('xem đơn: đơn của gian mất kết nối phải nói trạng thái đứng im từ bao giờ; gian đang nối thì không', /«Gian Chết» mất kết nối.*07:00 01\/01\/1970/.test((await xemDon('k9')).canhBaoSoLieu) && !(await xemDon('k1')).canhBaoSoLieu)
    // Đồng bộ lập phiếu + trừ kho cho đơn nào thì nói tên đơn đó; phiếu của gian khác lập cùng lúc không tính
    const hoiPhieu: any[] = [], pDongBo: any = new Proxy({
        onlineChannel: { findMany: async () => [{ id: 'k1', name: 'Gian Thử', platform: 'shopee', status: 'active' }] },
        transaction: { findMany: async (q: any) => { hoiPhieu.push(q); return [{ receiptNumber: 'ONLINE-SPE-A1' }, { receiptNumber: 'ONLINE-SPE-KHAC' }] } },
        onlineOrder: { findMany: async (q: any) => q.where.channelId === 'k1' ? [{ orderNumber: 'SPE-A1' }].filter(x => q.where.orderNumber.in.includes(x.orderNumber)) : [] },
    }, { get: (x: any, k: string) => x[k] ?? prisma[k] })
    tra = () => ({ j: { success: true, data: { orders: 3, converted: 1 } } })
    r = await cong('sync_channel_orders').run({ kenh: 'k1' }, { ...ctx, prisma: pDongBo })
    dung('đồng bộ: nói tên đơn vừa lập phiếu, trừ kho', r.vuaLapPhieuTruKho?.join() === 'SPE-A1' && hoiPhieu[0].where.receiptNumber.startsWith === 'ONLINE-' && Date.now() - hoiPhieu[0].where.createdAt.gte.getTime() < 60_000, r)
    tra = () => ({ j: { success: true, data: { orders: 3, converted: 0 } } }); hoiPhieu.length = 0
    r = await cong('sync_channel_orders').run({ kenh: 'k1' }, { ...ctx, prisma: pDongBo })
    dung('đồng bộ: không đơn nào lập phiếu ⇒ không đi tra, không bịa', !('vuaLapPhieuTruKho' in r) && !hoiPhieu.length, r)
    // Giờ: Date và ISO giờ UTC đổi hết sang giờ VN; ngày trơn, chữ có lẫn giờ, đối tượng lạ để nguyên
    const banDo = new Map([['a', 1]])
    dung('giờ trong kết quả đều là giờ VN', JSON.stringify(gioVnTrong({ a: new Date('2027-01-04T20:05:00Z'), b: ['2027-01-04T20:05:00.000Z', '2027-01-04'], c: { d: 'lúc 2027-01-04T20:05:00Z', e: null, f: 5 } }))
        === JSON.stringify({ a: '03:05 05/01/2027', b: ['03:05 05/01/2027', '2027-01-04'], c: { d: 'lúc 2027-01-04T20:05:00Z', e: null, f: 5 } }) && gioVnTrong(banDo) === banDo)
    // Lãi: cùng con số với ô Lợi nhuận trên web
    const DK = { lai: 20000, giaVon: 60000, phi: 15000, thieuGiaVon: false, lo: false, soSkuLo: 0 }
    dung('lãi đơn: Shopee chưa chốt số ⇒ lấy lãi dự kiến như web, ghi là ước tính', JSON.stringify(laiCuaDon({ estimatedProfit: 35000, estimatedCost: 60000, uuTienDuKien: true, laiDuKien: DK })) === JSON.stringify({ giaVon: 60000, lai: 20000, uocTinh: true }) && laiCuaDon({ estimatedProfit: null, laiDuKien: DK }).lai === 20000)
    dung('lãi đơn: đã chốt số ⇒ số thật; chưa kết luận được ⇒ để trống, không bịa; lỗ chắc thì nói dù thiếu số', laiCuaDon({ estimatedProfit: 35000, estimatedCost: 60000, laiDuKien: DK }).lai === 35000 && laiCuaDon({ estimatedProfit: null, laiDuKien: { ...DK, phi: null } }).lai === null
        && JSON.stringify(laiCuaDon({ estimatedProfit: null, laiDuKien: { ...DK, phi: null, lai: -5000, lo: true } })) === JSON.stringify({ giaVon: 60000, lai: -5000, uocTinh: true, chuaBietPhi: true }))
    const HUY = { status: 'CANCELLED', externalStatus: 'CANCELLED', estimatedProfit: 35000, estimatedCost: 60000, laiDuKien: DK }
    dung('lãi đơn: đơn huỷ / đang hoàn mà sàn chưa trả đồng nào ⇒ không có lãi ước tính', [HUY, { ...HUY, uuTienDuKien: true }, { ...HUY, status: 'TO_RETURN', externalStatus: 'TO_RETURN' }].every(o => JSON.stringify(laiCuaDon(o)) === JSON.stringify({ giaVon: null, lai: null, daHuy: true }))
        && laiCuaDon({ ...HUY, donHoanTra: true, estimatedProfit: -9000 }).lai === -9000 && laiCuaDon({ ...HUY, netRevenue: -4000, estimatedProfit: -4000 }).lai === -4000)
    tra = () => ({ j: { success: true, data: { total: 3, items: [{ orderNumber: 'X1', netRevenue: 0, estimatedProfit: null }, { orderNumber: 'X2', netRevenue: 0, donHoanTra: true, estimatedProfit: -1000 }, { orderNumber: 'X3', netRevenue: -500, estimatedProfit: -500 }] } } })
    r = await chay('order_profit', {})
    dung('tiền sàn trả: 0 khi chưa quyết toán là CHƯA BIẾT, 0 của đơn hoàn là thật, số âm giữ nguyên', JSON.stringify(r.don.map((x: any) => x.sanTra)) === '[null,0,-500]', r.don)

    // Công cụ cũ ở cửa chung: "huỷ / xác nhận" đơn của sàn mà chỉ sửa sổ Kengi thì sàn không biết
    const cu = TOOLS.find(t => t.name === 'update_online_order_status')!
    kho = [don('A1')]
    dung('cửa chung: đổi trạng thái đơn của sàn ⇒ từ chối, chỉ sang công cụ gọi sàn', /confirm_orders/.test(await loiCua(() => cu.run({ order_number: 'SPE-A1', status: 'cancelled' }, ctx))))

    // ─── 4. Trả hàng, chat ──────────────────────────────────────────────────────────────
    const MA = ['SPXVN0000001', '250101AAAA0001']
    dung('bằng chứng: chỉ nhận video có đúng mã của vụ (kể cả đuôi A chiều về)', videoThuocVu('DON_SPXVN0000001_An_1.webm', MA) && videoThuocVu('HOAN_SPXVN0000001A_1200.webm', MA) && !videoThuocVu('DON_SPXVN0000002_An_1.webm', MA) && !videoThuocVu('DON_SPXVN00000011_An_1.webm', MA))
    let vuTruoc: any[] = [], hoiTruoc: any[] = []
    const vuTra = async (notes: string, ten = 'get_return', a: any = {}, them: any = {}, phieuThem: any = {}) => {
        const phieu = { id: 'v1', code: 'RTN-SH-2501010000001', originalInvoice: 'SPE-A1', status: 'pending', notes, items: [], ...phieuThem }
        tra = () => ({ j: { success: true, data: { chiTiet: {}, emailGoiY: 'cskh@thu.test', lyDo: [{ id: 12, nhan: 'Thiếu hàng', o: [] }], ...them } } })
        const x: any = await cong(ten).run({ phieu: phieu.code, ...a }, { ...ctx, prisma: new Proxy({ returnOrder: { findMany: async (q: any) => q.where.createdAt ? (hoiTruoc.push(q), vuTruoc) : [phieu] }, ...(phieuThem.don ? { onlineOrder: { findFirst: async () => phieuThem.don } } : {}) } as any, { get: (t, k: string) => t[k] ?? prisma[k] }) })
        return x instanceof NoiDungCoAnh ? x.duLieu as any : x
    }
    dung('vụ trả: việc tiếp theo tuỳ khiếu nại tới đâu — đang chờ sàn hoặc đã thắng thì không giục khiếu nại nữa', /dispute_return/.test((await vuTra('')).tiepTheo) && !/dispute_return/.test((await vuTra('[Khiếu nại] 08:00 01/01/2027 — thiếu hàng')).tiepTheo)
        && /không phải làm gì/.test((await vuTra('[Khiếu nại] 08:00 01/01/2027 — x\n[Shopee] Status: CLOSED (09:00 02/01/2027)')).tiepTheo) && /dispute_return/.test((await vuTra('[Khiếu nại] 08:00 01/01/2027 — x\n[Shopee] Status: ACCEPTED (09:00 02/01/2027)')).tiepTheo))
    goi.length = 0; r = await vuTra('', 'dispute_return', { ly_do_id: '12', ghi_chu: 'Trong hộp chỉ có thân đèn, thiếu bóng.' })
    dung('khiếu nại: xem trước nói sẵn email sẽ gửi cho sàn, chưa gửi gì', r.emailLienHe === 'cskh@thu.test' && /XEM TRƯỚC/.test(r.cheDo) && !ghi().length, r)
    goi.length = 0; const l0 = await loiCua(() => vuTra('', 'dispute_return', { ly_do_id: '12', ghi_chu: 'Trong hộp chỉ có thân đèn, thiếu bóng.', lam_that: true }, { lyDo: [] }))
    dung('vụ mới tạo, sàn chưa đưa lý do nào ⇒ nói sàn chưa mở khiếu nại, không giục khiếu nại, không gửi gì; đọc lý do hỏng thì KHÔNG nói vậy', /CHƯA cho khiếu nại/.test(l0) && !ghi().length && /CHƯA cho khiếu nại/.test((await vuTra('', 'get_return', {}, { lyDo: [] })).tiepTheo)
        && !/CHƯA cho khiếu nại/.test((await vuTra('', 'get_return', {}, { lyDo: [], loi: { lyDo: 'sàn bận' } })).tiepTheo) && /sàn bận/.test(await loiCua(() => vuTra('', 'dispute_return', { ly_do_id: '12', ghi_chu: 'Trong hộp chỉ có thân đèn.' }, { lyDo: [], loi: { lyDo: 'sàn bận' } }))), l0)
    dung('vụ sàn không cho từ chối ⇒ không giục khiếu nại', !/dispute_return/.test((await vuTra('', 'get_return', {}, { loi: { quyetDinh: 'hoàn tiền nhanh' } })).tiepTheo))
    // Vụ đã chốt: sàn cũng trả danh sách lý do rỗng như vụ vừa tạo ⇒ 29/12/2026 công cụ bảo AI «gọi lại sau vài giờ» cho vụ vừa bị bác
    const CAI = '[Khiếu nại] 08:00 01/01/2027 — thiếu hàng', HET = (trangThai?: string, them: any = {}) => ({ lyDo: [], chiTiet: { trangThai, khachLyDo: 'DIFFERENT_DESCRIPTION', videoKhach: ['https://cf.shopee.vn/v.mp4'], hanXuLy: Date.now() - 3600_000 }, ...them })
    const chotSao = async (notes: string, them: any, phieuThem: any = {}) => await vuTra(notes, 'get_return', { xem_anh: false }, them, { reason: 'FUNCTIONAL_DMG', ...phieuThem })
    let ch = await chotSao(`${CAI}\n[Shopee] Status: ACCEPTED (09:00 02/01/2027)`, HET('ACCEPTED'))
    dung('khiếu nại bị bác ⇒ nói đã bị bác, không bảo gọi lại chờ, thôi nhắc thử máy / xem bài / xem video', /bị bác/.test(ch.tiepTheo) && !/CHƯA cho khiếu nại|vài giờ/.test(ch.tiepTheo) && !ch.thuMay && !ch.xemBaiDang && !ch.xemVideoKhach && ch.hanTraLoi === null && ch.dangChoPhanXu === false, ch)
    ch = await chotSao(CAI, HET('ACCEPTED'))
    dung('sổ Kengi về chậm: sàn đã xử mà ghi chú còn «đang chờ» ⇒ tin sàn', /bị bác/.test(ch.tiepTheo) && ch.dangChoPhanXu === false, ch.tiepTheo)
    dung('chưa khiếu nại mà sàn đã chốt ⇒ nói đã hoàn tiền, không bịa là bị bác', (await Promise.all(['ACCEPTED', 'REFUND_PAID'].map(async t => (await chotSao('', HET(t))).tiepTheo))).every(x => /chốt hoàn tiền/.test(x) && !/bác/.test(x)))
    dung('sàn đóng vụ: từng khiếu nại là thắng, chưa khiếu nại là khách huỷ', /đã thắng/.test((await chotSao(CAI, HET('CLOSED'))).tiepTheo) && /Vụ đã đóng/.test((await chotSao('', HET('CANCELLED'))).tiepTheo))
    ch = await chotSao('', HET('PROCESSING'))
    dung('vụ còn mở, sàn chưa đưa lý do ⇒ vẫn là «sàn chưa mở», còn nhắc thử máy và xem bài', /CHƯA cho khiếu nại/.test(ch.tiepTheo) && /CHƯA ghi nhận video thử máy/.test(ch.thuMay) && !!ch.xemBaiDang && !!ch.xemVideoKhach, ch.tiepTheo)
    dung('không đọc được trạng thái sàn ⇒ theo sổ Kengi; sổ còn chờ thì không gọi là chốt', /chốt hoàn tiền/.test((await chotSao('', HET(), { status: 'approved' })).tiepTheo) && /CHƯA cho khiếu nại/.test((await chotSao('', HET())).tiepTheo))
    dung('sàn còn đưa lý do thì chưa gọi là chốt dù trạng thái nói gì', /dispute_return/.test((await chotSao('', { ...HET('ACCEPTED'), lyDo: [{ id: 12, nhan: 'Thiếu hàng', o: [] }] })).tiepTheo))
    dung('lý do đọc hỏng ⇒ không kết luận là đã chốt', !/chốt|bác/.test((await chotSao('', HET('ACCEPTED', { loi: { lyDo: 'sàn bận' } }))).tiepTheo))
    const PHIEU_TT = { code: 'RTN-TT-4030000000000000001' }
    dung('TikTok: hoàn xong là đã chốt dù màn hình còn nút từ chối; đang chờ khách gửi hàng, hoặc khách vừa yêu cầu thì chưa', /chốt hoàn tiền/.test((await chotSao('', HET('RETURN_OR_REFUND_REQUEST_COMPLETE'), PHIEU_TT)).tiepTheo) && !/chốt/.test((await chotSao('', HET('AWAITING_BUYER_SHIP'), { ...PHIEU_TT, status: 'approved' })).tiepTheo)
        && /chốt hoàn tiền/.test((await chotSao('', HET('RETURN_OR_REFUND_REQUEST_COMPLETE', { quyetDinh: { nhan: 'Từ chối' }, lyDo: [{ id: 'x', nhan: 'x', o: [] }] }), PHIEU_TT)).tiepTheo)
        && !/chốt/.test((await chotSao('', HET('RETURN_OR_REFUND_REQUEST_PENDING', { quyetDinh: { nhan: 'Từ chối' }, lyDo: [{ id: 'x', nhan: 'x', o: [] }] }), { ...PHIEU_TT, status: 'refunded' })).tiepTheo))
    // 29/12/2026: từ chối / bị kiện ngay trên TikTok Seller Center thì sổ không có dòng «[Khiếu nại]» ⇒ vụ đã phân xử vẫn hiện «CHƯA khiếu nại»
    const PX = (ma: string) => `[TikTok] Status: REFUND_OR_RETURN_REQUEST_REJECT\n[Tranh chấp TikTok] ${ma} — từ 09:00 02/01/2027`, CO_NUT = { quyetDinh: { nhan: 'Từ chối' }, lyDo: [{ id: 12, nhan: 'x', o: [] }] }
    ch = await chotSao(PX('SUPPORT_SELLER (sàn xử cho shop)'), HET('RETURN_OR_REFUND_REQUEST_CANCEL'), PHIEU_TT)
    dung('TikTok xử cho shop ⇒ nói đã thắng, không nói chưa khiếu nại', ch.khieuNai === 'khiếu nại đã thắng' && /đã thắng/.test(ch.tiepTheo) && ch.dangChoPhanXu === false, ch)
    ch = await chotSao(PX('SUPPORT_BUYER (sàn xử cho khách)'), HET('RETURN_OR_REFUND_REQUEST_COMPLETE'), { ...PHIEU_TT, status: 'refunded' })
    dung('TikTok xử cho khách ⇒ nói bị bác, sàn đã hoàn tiền', ch.khieuNai === 'khiếu nại bị từ chối — sàn đã hoàn tiền' && /bị bác/.test(ch.tiepTheo), ch)
    goi.length = 0; ch = await chotSao(PX('IN_PROGRESS'), HET('REFUND_OR_RETURN_REQUEST_REJECT', CO_NUT), PHIEU_TT); let ttLan2 = await loiCua(() => vuTra(PX('IN_PROGRESS'), 'dispute_return', { ly_do_id: '12', ghi_chu: 'Trong hộp chỉ có thân đèn, thiếu bóng.', lam_that: true }, HET('REFUND_OR_RETURN_REQUEST_REJECT', CO_NUT), PHIEU_TT))
    dung('khách kiện lên TikTok, sàn đang xử ⇒ là đang chờ, chặn từ chối thêm lần nữa', ch.dangChoPhanXu === true && ch.khieuNai === 'đang chờ sàn phân xử' && /chờ sàn phân xử/.test(ch.tiepTheo) && /đang chờ sàn phân xử/.test(ttLan2) && !ghi().length, [ch, ttLan2])
    const DA_TU_CHOI = '[TikTok] Status: REFUND_OR_RETURN_REQUEST_REJECT'; ch = await chotSao(DA_TU_CHOI, HET('REFUND_OR_RETURN_REQUEST_REJECT', CO_NUT), PHIEU_TT); ttLan2 = await loiCua(() => vuTra(DA_TU_CHOI, 'dispute_return', { ly_do_id: '12', ghi_chu: 'Trong hộp chỉ có thân đèn, thiếu bóng.', lam_that: true }, HET('REFUND_OR_RETURN_REQUEST_REJECT', CO_NUT), PHIEU_TT))
    dung('shop đã từ chối trên TikTok, khách chưa kiện ⇒ không bảo gửi lại, gửi lại thì chặn; khách yêu cầu lại từ đầu thì từ chối được', /Shop đã từ chối vụ này/.test(ch.tiepTheo) && /Shop đã từ chối vụ này/.test(ttLan2) && !ghi().length
        && /dispute_return/.test((await chotSao(DA_TU_CHOI, HET('RETURN_OR_REFUND_REQUEST_PENDING', CO_NUT), PHIEU_TT)).tiepTheo), [ch.tiepTheo, ttLan2])
    vuTruoc = [...Array(6)].map((_, i) => ({ code: `RTN-TT-40300000000000001${i}`, status: i < 2 ? 'refunded' : 'rejected', reason: 'FUNCTIONAL_DMG', notes: PX(i < 2 ? 'SUPPORT_BUYER' : i < 5 ? 'SUPPORT_SELLER' : 'IN_PROGRESS') })); hoiTruoc = []
    ch = await vuTra('', 'get_return', { xem_anh: false }, {}, { ...PHIEU_TT, reason: 'FUNCTIONAL_DMG' }); const hoiTT = JSON.stringify(hoiTruoc[0]); vuTruoc = []
    dung('đếm kết quả cũ của TikTok tính cả vụ phân xử trên Seller Center, bỏ vụ còn đang xử', /thắng 3 \/ 5 vụ/.test(ch.khieuNaiTruocDay?.cungLyDoKhach) && /Tranh chấp TikTok/.test(hoiTT) && /"REJECT"/.test(hoiTT) && hoiTruoc[0].select.code && hoiTruoc[0].select.status, [ch.khieuNaiTruocDay, hoiTT])
    tra = () => ({ j: { success: true, data: { total: 1, data: [{ id: 'l1', status: 'rejected', ...PHIEU_TT, notes: PX('SUPPORT_SELLER'), ketCuc: 'khieu_nai_thang', ketCucChiTiet: 'TikTok xử cho shop', items: [] }] } } })
    r = await cong('list_returns').run({ ket_cuc: 'khieu_nai_thang' }, ctx); dung('danh sách vụ: lời khiếu nại khớp với kết cục bên cạnh', r.vu?.[0]?.ketCuc === 'TikTok xử cho shop' && r.vu[0].khieuNai === 'khiếu nại đã thắng', r)
    const CAI_LAI = { ly_do_id: '12', ghi_chu: 'Trong hộp chỉ có thân đèn, thiếu bóng.', lam_that: true }
    goi.length = 0; const lc = [await loiCua(() => vuTra(`${CAI}\n[Shopee] Status: ACCEPTED (09:00 02/01/2027)`, 'dispute_return', CAI_LAI, HET('ACCEPTED'))), await loiCua(() => vuTra('', 'dispute_return', CAI_LAI, HET('RETURN_OR_REFUND_REQUEST_COMPLETE', { quyetDinh: { nhan: 'Từ chối' }, lyDo: [{ id: 12, nhan: 'x', o: [] }] }), PHIEU_TT))]
    dung('khiếu nại vụ đã chốt ⇒ từ chối đúng lý do, không bảo chờ sàn mở, không gửi gì', /bị bác/.test(lc[0]!) && /chốt hoàn tiền/.test(lc[1]!) && !/vài giờ/.test(lc.join()) && !ghi().length, lc)
    // 29/12/2026: Shopee xét yêu cầu của khách TRƯỚC (JUDGING) rồi mới mở vụ cho shop; công cụ tưởng shop đã khiếu nại nên bảo AI ngồi chờ và chặn khiếu nại
    const XET_TRUOC = '[Shopee] Status: JUDGING\nNeed return: Có\nTracking: SPXVN0000009\n[Shopee] PROCESSING (09:00:00 02/01/2027)'
    ch = await vuTra(XET_TRUOC); goi.length = 0; const xtr = await vuTra(XET_TRUOC, 'dispute_return', { ly_do_id: '12', ghi_chu: 'Trong hộp chỉ có thân đèn, thiếu bóng.' })
    dung('Shopee xét trước rồi mở vụ ⇒ là vụ CHƯA khiếu nại: không bảo ngồi chờ, xem trước khiếu nại được', ch.khieuNai === 'CHƯA khiếu nại' && ch.dangChoPhanXu === false && /dispute_return/.test(ch.tiepTheo) && /XEM TRƯỚC/.test(xtr.cheDo) && !ghi().length, ch)
    dung('sàn đang đòi bổ sung bằng chứng ⇒ việc đầu tiên là nộp, kể cả lúc Shopee còn xét yêu cầu của khách; không đòi hoặc vụ đã chốt thì không nhắc', /^Sàn ĐANG ĐÒI bổ sung.*add_return_evidence/.test((await vuTra('[Shopee] Status: JUDGING', 'get_return', {}, { lyDo: [], chiTiet: { trangThai: 'JUDGING', sellerProof: { trangThai: 'PENDING' } } })).tiepTheo)
        && !/ĐANG ĐÒI/.test((await vuTra('', 'get_return', {}, { chiTiet: { sellerProof: { trangThai: 'NOT_NEEDED' } } })).tiepTheo) && !/ĐANG ĐÒI/.test((await chotSao(CAI, HET('ACCEPTED', { chiTiet: { trangThai: 'ACCEPTED', sellerProof: { trangThai: 'PENDING' } } }))).tiepTheo))
    dung('khách còn phải gửi hàng về ⇒ dặn chờ kiện, mở trước camera; trạm đã ghi nhận hoặc khách không phải gửi hàng thì thôi dặn', /chờ kiện về, mở ở trạm quay/.test(ch.tiepTheo) && !/chờ kiện về/.test((await vuTra(`${XET_TRUOC}\n[Nhận hàng hoàn] 08:06 02/01/2027 — Hư vỏ hộp — video HOAN_X_1.webm`)).tiepTheo) && !/chờ kiện về/.test((await vuTra(XET_TRUOC.replace('Có', 'Không'))).tiepTheo), ch.tiepTheo)
    // AI không có đồng hồ ⇒ hạn trả lời phải kèm còn bao lâu
    const hanSau = async (phut: number) => String((await vuTra('', 'get_return', {}, { chiTiet: { hanXuLy: Date.now() + phut * 60_000 + 5_000 } })).hanTraLoi)
    dung('hạn trả lời kèm còn bao lâu: phút, giờ, ngày, đã quá', / — CÒN 30 PHÚT$/.test(await hanSau(30)) && / — còn 5 giờ$/.test(await hanSau(330)) && / — còn 47 giờ$/.test(await hanSau(2879)) && / — còn 3 ngày$/.test(await hanSau(5000)) && / — ĐÃ QUÁ HẠN/.test(await hanSau(-10)) && /^\d\d:\d\d \d\d\/\d\d\/\d{4} — /.test(await hanSau(30)), [await hanSau(30), await hanSau(330), await hanSau(-10)])
    dung('đã khiếu nại, đang chờ sàn xử ⇒ thôi nói hạn trả lời: shop trả lời rồi', (await vuTra(CAI, 'get_return', {}, { chiTiet: { trangThai: 'SELLER_DISPUTE', hanXuLy: Date.now() - 3600_000 } })).hanTraLoi === null)
    const thangKho = async (nhan: string) => (await vuTra(`${CAI}${nhan}\n[Shopee] CLOSED (09:00 02/01/2027)`)).khieuNai
    dung('khiếu nại thắng ⇒ chỉ nhắc «chưa chuyển được kho» khi hàng về hư mà chưa vào Kho Hư Hỏng', await thangKho('') === 'khiếu nại đã thắng' && await thangKho('\n[Nhận hàng hoàn] 08:06 02/01/2027 — Nguyên vẹn') === 'khiếu nại đã thắng'
        && /chưa chuyển được kho/.test(await thangKho('\n[Nhận hàng hoàn] 08:06 02/01/2027 — Vỡ, hư hỏng')), [await thangKho(''), await thangKho('\n[Nhận hàng hoàn] 08:06 02/01/2027 — Nguyên vẹn'), await thangKho('\n[Nhận hàng hoàn] 08:06 02/01/2027 — Vỡ, hư hỏng')])
    dung('sàn không ghi hạn ⇒ để trống, không bịa', (await vuTra('')).hanTraLoi === null)
    // Tỉ lệ thắng của chính shop ở những vụ giống vụ này
    const vuCu = (reason: string, hang: string, ket?: string) => ({ code: 'RTN-SH-2501010000009', status: 'pending', reason, notes: `[Nhận hàng hoàn] 08:00 01/11/2026 — ${hang} — video X — nv@thu.test\n[Khiếu nại] 09:00 01/11/2026 — x${ket ? `\n[Shopee] Status: ${ket} (09:00 03/11/2026)` : ''}` })
    vuTruoc = [...Array.from({ length: 6 }, () => vuCu('USED', 'Nguyên vẹn', 'ACCEPTED')), ...Array.from({ length: 5 }, (_, i) => vuCu('DIFF_DESC', 'Đã qua sử dụng', i ? 'CLOSED' : 'ACCEPTED')), vuCu('DIFF_DESC', 'Đã qua sử dụng'), ...Array.from({ length: 4 }, () => vuCu('ITEM_MISSING', 'Hư vỏ hộp', 'CLOSED'))]
    const NV = '[Nhận hàng hoàn] 08:06 02/01/2027 — Nguyên vẹn — video HOAN_X_1.webm — nv@thu.test'
    hoiTruoc = []; let td = (await vuTra(NV, 'get_return', {}, {}, { reason: 'DIFF_DESC' })).khieuNaiTruocDay
    dung('kê tỉ lệ thắng theo lý do khách chọn và theo tình trạng hàng về; vụ còn chờ sàn không tính', /«Hàng khác mô tả»: thắng 4 \/ 5 vụ$/.test(td.cungLyDoKhach) && /«Nguyên vẹn»: thắng 0 \/ 6 vụ$/.test(td.hangVeCungTinhTrang), td)
    dung('tỉ lệ thắng chỉ lấy vụ cùng sàn, 120 ngày gần đây, có khiếu nại', hoiTruoc.length === 1 && hoiTruoc[0].where.code.startsWith === 'RTN-SH-' && Math.abs(Date.now() - 120 * 86400_000 - +hoiTruoc[0].where.createdAt.gte) < 60_000 && hoiTruoc[0].where.OR.length === 6, hoiTruoc[0]?.where)
    dung('dưới 5 vụ đã phân xử thì không kê tỉ lệ', (await vuTra(NV.replace('Nguyên vẹn', 'Hư vỏ hộp'), 'get_return', {}, {}, { reason: 'ITEM_MISSING' })).khieuNaiTruocDay === undefined)
    hoiTruoc = []; await vuTra(CAI); await vuTra('', 'get_return', {}, HET('ACCEPTED'))
    dung('vụ đang chờ sàn xử hoặc đã chốt thì khỏi hỏi tỉ lệ', hoiTruoc.length === 0)
    const LY = { ly_do_id: '12', ghi_chu: 'Trong hộp chỉ có thân đèn, thiếu bóng.' }
    goi.length = 0; let xt = await vuTra(NV, 'dispute_return', LY, {}, { reason: 'DIFF_DESC' })
    dung('xem trước khiếu nại: loại vụ shop ít khi thắng ⇒ dặn nói rõ cho chủ shop; loại hay thắng thì không doạ', /ít khi thắng.*«Nguyên vẹn»: thắng 0 \/ 6/.test(xt.canhBao) && !/Hàng khác mô tả/.test(xt.canhBao) && /Không có ảnh nào/.test(xt.canhBao) && xt.khieuNaiTruocDay.cungLyDoKhach && !ghi().length, xt)
    xt = await vuTra(NV.replace('Nguyên vẹn', 'Đã qua sử dụng'), 'dispute_return', LY, {}, { reason: 'DIFF_DESC' })
    dung('xem trước khiếu nại: loại hay thắng ⇒ chỉ kê tỉ lệ', !/ít khi thắng/.test(xt.canhBao) && /thắng 4 \/ 5/.test(xt.khieuNaiTruocDay.hangVeCungTinhTrang), xt)
    vuTruoc = []
    // Làm thử trên vụ thật 29/12/2026: Shopee đưa một lý do KHÔNG tên, 0 ô ảnh = «chưa nhận được hàng trả về»
    const NHAN = '[Nhận hàng hoàn] 08:06 02/01/2027 — Nguyên vẹn — video HOAN_X_1.webm — nv@thu.test', KHONG_TEN = { lyDo: [{ id: 46, nhan: null, yeuCau: '', o: [] }, { id: 47, nhan: 'Hàng vỡ', yeuCau: '', o: [] }] }
    const chuaVe = { ly_do_id: '46', ghi_chu: 'Shop chưa nhận được kiện hàng trả về.' }
    let vg: any = await vuTra(NHAN, 'get_return', {}, KHONG_TEN)
    dung('lý do sàn không đặt tên được gọi đúng tên, lý do có tên giữ nguyên', /Chưa nhận được hàng trả về/.test(vg.lyDoKhieuNai[0].nhan) && vg.lyDoKhieuNai[1].nhan === 'Hàng vỡ', vg.lyDoKhieuNai)
    dung('vụ trả: nói tình trạng trạm quay đã ghi, không kèm người quay; chưa ghi thì nói chưa ghi', vg.hangVe === '08:06 02/01/2027 — Nguyên vẹn' && !JSON.stringify(vg).includes('nv@thu.test') && /CHƯA ghi nhận/.test((await vuTra('')).hangVe), vg.hangVe)
    goi.length = 0; const l1 = await loiCua(() => vuTra(NHAN, 'dispute_return', { ...chuaVe, lam_that: true }, KHONG_TEN))
    dung('hàng đã về shop ⇒ không khiếu nại «chưa nhận được hàng» được, không gửi gì cho sàn', /hàng đã về shop.*08:06 02\/01\/2027/.test(l1) && !ghi().length, l1)
    vg = await vuTra(NHAN, 'dispute_return', { ...chuaVe, ly_do_id: '47' }, KHONG_TEN)
    dung('hàng đã về mà chọn lý do khác ⇒ vẫn khiếu nại được', vg.duDieuKien === true && vg.lyDo === 'Hàng vỡ' && !/chưa nhận/i.test(vg.canhBao), vg)
    const vuVideo = async (items: any[], a: any = {}) => {
        const phieu = { id: 'v1', code: 'RTN-SH-2501010000001', originalInvoice: 'SPE-A1', status: 'pending', notes: 'Tracking: SPXVN0000009', items: [] }
        tra = g => ({ j: { success: true, data: /drive-videos/.test(g.duong) ? { items } : { chiTiet: {}, emailGoiY: 'cskh@thu.test', ...KHONG_TEN } } })
        const x: any = await cong('dispute_return').run({ phieu: phieu.code, ...chuaVe, ...a }, { ...ctx, prisma: new Proxy({ returnOrder: { findMany: async () => [phieu] } } as any, { get: (t, k: string) => t[k] ?? prisma[k] }) })
        return x instanceof NoiDungCoAnh ? x.duLieu as any : x
    }
    goi.length = 0; const l2 = await loiCua(() => vuVideo([{ videoType: 'return', videoName: 'HOAN_SPXVN0000009_1.webm' }], { lam_that: true }))
    dung('trạm quay chưa ghi mà có video mở hàng ⇒ cũng là đã về', /có video mở hàng HOAN_SPXVN0000009_1/.test(l2) && !ghi().length, l2)
    vg = await vuVideo([{ videoType: 'packing', videoName: 'DON_SPXVN0000009_1.webm' }])
    dung('không thấy dấu hàng về ⇒ cho xem trước, dặn hỏi người trước khi gửi, không chê thiếu ảnh', vg.duDieuKien === true && /hỏi người làm/.test(vg.canhBao), vg)
    const keuHong = async (reason: string, notes = '', khachGhiChu?: string) => { const phieu = { id: 'v1', code: 'RTN-SH-2501010000001', originalInvoice: 'SPE-A1', status: 'pending', notes, reason, items: [] }; tra = () => ({ j: { success: true, data: { chiTiet: { khachGhiChu }, lyDo: [] } } })
        return await cong('get_return').run({ phieu: phieu.code }, { ...ctx, prisma: new Proxy({ returnOrder: { findMany: async () => [phieu] } } as any, { get: (t, k: string) => t[k] ?? prisma[k] }) }) as any }
    dung('khách kêu máy hỏng: chưa quay thử máy ⇒ nhắc người thử trước, đừng đoán; đã quay hai phần ⇒ nói đã có; lý do khác ⇒ không nhắc', /CHƯA ghi nhận video thử máy/.test((await keuHong('FUNCTIONAL_DMG', NHAN)).thuMay)
        && /đã quay phần thử máy/.test((await keuHong('FUNCTIONAL_DMG', '[Nhận hàng hoàn] 08:06 02/01/2027 — Đã qua sử dụng — video 2 giai đoạn (mở hộp + test kỹ thuật)')).thuMay) && (await keuHong('USED')).thuMay === undefined)
    // Khách bấm nhầm mục («khác mô tả») mà lời ghi kêu máy hỏng ⇒ vẫn phải có hình thử máy
    const KEU = ['Bật lên kêu rất ồn', 'có mùi khét', 'cam dien ma ko len', 'nấu hoài không sôi', 'Bếp chưa đủ nóng', 'Xay đá không được', 'bật hoài k lên', 'Máy cháy rồi', 'hàng lỗi', 'may hu', 'quạt tự ngắt', 'Rò điện tê tay', 'Đèn không sáng', 'It does not work', 'Bàn ủi không ra hơi']
    const IM = ['Giao sai màu', 'Nhỏ hơn trong hình', 'Không còn nhu cầu', 'Hộp móp một góc', 'Đặt nhầm, hàng chưa khui', 'Máy chạy êm nhưng mình không thích màu', 'may chay tot, doi mau khac', 'Màu hồng lên hình khác', 'Nắp nhìn không chắc chắn', '', null, undefined]
    dung('đọc ra lời khách kêu máy hỏng, gõ không dấu cũng ra', KEU.every(khachKeuMay), KEU.filter(x => !khachKeuMay(x)))
    dung('lời khách không kêu máy hỏng ⇒ không nhắc thử máy', !IM.some(khachKeuMay), IM.filter(khachKeuMay))
    dung('lời khách in lên video: một dòng, bỏ câu lặp và câu chép lý do, che email + số điện thoại, cắt ngắn', gonLoiKhach(['Khác mô tả', 'Nắp  lỏng\nnắp lỏng\ngọi 0900 000 000 hoặc a@thu.test'], 'khác mô tả') === 'Nắp lỏng. gọi (số điện thoại) hoặc (email)'
        && gonLoiKhach(['a'.repeat(200)]) === `${'a'.repeat(80)}…` && gonLoiKhach(['Đổi ý', ''], 'đổi ý') === null && gonLoiKhach([]) === null, gonLoiKhach(['Khác mô tả', 'Nắp  lỏng\nnắp lỏng\ngọi 0900 000 000 hoặc a@thu.test'], 'khác mô tả'))
    dung('AI: khách chọn «khác mô tả» mà ghi máy khét ⇒ vẫn đòi video thử máy', /CHƯA ghi nhận video thử máy/.test((await keuHong('DIFFERENT_DESCRIPTION', NHAN, 'Chạy một lúc thì khét')).thuMay) && (await keuHong('DIFFERENT_DESCRIPTION', NHAN, 'Nhỏ hơn hình')).thuMay === undefined)
    const quayTram = (donOnline as any).stack.find((l: any) => l.route?.path === '/returns/theo-van-don').route.stack.at(-1).handle
    /** Quét một kiện ở trạm quay: sàn giả trả lời khách ghi (hoặc hỏng / treo) */
    const quet = async (code: string, reason: string, san: (u: URL) => any, kenh: any = {}) => {
        const cu = globalThis.fetch, hoi: string[] = []; let ra: any
        globalThis.fetch = (async (u: any) => { const url = new URL(String(u)); hoi.push(url.pathname); return new Response(JSON.stringify(await san(url)), { status: 200, headers: { 'content-type': 'application/json' } }) }) as any
        const phieu = { id: 'v1', code, reason, status: 'pending', channelId: 'k1', originalInvoice: 'D1', notes: 'Tracking: VDTRA0001', totalRefund: 1, items: [] }
        const p = { returnOrder: { findFirst: async () => phieu }, onlineOrder: { findFirst: async () => null }, onlineChannel: { findUnique: async () => ({ id: 'k1', platform: /-TT-/.test(code) ? 'tiktok' : 'shopee', accessToken: 't', apiKey: '1', apiSecret: 's', shopId: '1', ...kenh }) } }
        try { await quayTram({ query: { ma: 'VDTRA0001' }, storePrisma: p, user: NGUOI }, { json: (j: any) => { ra = j }, status: () => ({ json: (j: any) => { ra = j } }) }) } finally { globalThis.fetch = cu }
        return { ...ra?.data?.phieu, hoi }
    }
    const sp = (text_reason: string) => () => ({ error: '', message: '', response: { return_sn: '1', text_reason } })
    let tram = await quet('RTN-SH-2501010000001', 'DIFFERENT_DESCRIPTION', sp('Chạy ồn, có mùi khét'))
    dung('trạm quay: mã «khác mô tả» mà khách ghi máy khét ⇒ báo quay hai phần và cho người đứng trạm thấy lời khách', tram.loiKyThuat === true && tram.lyDoViet === 'Hàng khác mô tả — khách ghi: Chạy ồn, có mùi khét' && tram.lyDo === 'DIFFERENT_DESCRIPTION', tram)
    tram = await quet('RTN-SH-2501010000001', 'DIFFERENT_DESCRIPTION', sp('Nhỏ hơn hình'))
    dung('trạm quay: lời khách không kêu hỏng ⇒ không bắt quay hai phần', tram.loiKyThuat === false && /khách ghi: Nhỏ hơn hình$/.test(tram.lyDoViet), tram)
    tram = await quet('RTN-TT-4030001', 'Change of mind', () => ({ code: 0, data: { records: [{ role: 'BUYER', note: 'Change of mind' }, { role: 'BUYER', note: 'Bật không lên' }, { role: 'SELLER', note: 'máy cháy' }] } }))
    dung('trạm quay TikTok: chỉ đọc lời của KHÁCH, bỏ câu chép lại lý do', tram.loiKyThuat === true && / — khách ghi: Bật không lên$/.test(tram.lyDoViet) && !/cháy/.test(tram.lyDoViet), tram)
    const batDau = Date.now(); tram = await quet('RTN-SH-2501010000001', 'USED', () => new Promise(() => { /* sàn treo */ }))
    dung('trạm quay: sàn treo ⇒ dưới 5 giây vẫn trả lý do như cũ', Date.now() - batDau < 5_000 && tram.lyDoViet === 'Hàng đã qua sử dụng' && tram.loiKyThuat === false && tram.hoi.length > 0, { ...tram, ms: Date.now() - batDau })
    tram = await quet('RTN-SH-2501010000001', 'FUNCTIONAL_DMG', () => ({ error: 'error_auth', message: 'hỏng' }))
    dung('trạm quay: sàn báo lỗi ⇒ vẫn theo mã lý do', tram.loiKyThuat === true && !/khách ghi/.test(tram.lyDoViet), tram)
    for (const con of [-60 * 60_000, 4 * 60_000]) {
        tram = await quet('RTN-SH-2501010000001', 'USED', sp('khét'), { tokenExpiresAt: new Date(Date.now() + con), refreshToken: 'r' })
        dung(`trạm quay: khoá ${con < 0 ? 'đã' : 'sắp'} hết hạn ⇒ không hỏi sàn, không đụng tới khoá`, !tram.hoi.length && tram.lyDoViet === 'Hàng đã qua sử dụng', tram)
    }
    tram = await quet('RTN-SH-2501010000001', 'USED', sp('khét'), { tokenExpiresAt: new Date(Date.now() + 60 * 60_000) })
    dung('trạm quay: khoá còn hạn ⇒ hỏi được', tram.hoi.length === 1 && tram.loiKyThuat === true, tram)
    tram = await quet('RTN-MII-1', 'USED', sp('khét'))
    dung('trạm quay: phiếu không của Shopee / TikTok ⇒ không hỏi sàn', !tram.hoi.length && tram.loiKyThuat === false, tram)
    tra = g => ({ j: { success: true, data: /drive-videos/.test(g.duong) ? { items: ['HOAN_M1_1_GD1.webm', 'HOAN_M1_1_GD2.webm', 'HOAN_M1_1.webm'].map(n => ({ videoId: n, videoName: n, videoType: 'return' })).concat([{ videoId: 'd', videoName: 'DON_M1_1.webm', videoType: 'packing' }]) } : {} } })
    r = await cong('find_packing_videos').run({ ma: 'SPXVN0000009' }, { ...ctx, prisma: new Proxy({ returnOrder: { findMany: async () => [] }, onlineOrder: { findMany: async () => [] } } as any, { get: (t, k: string) => t[k] ?? prisma[k] }) })
    dung('video hai phần: nói rõ phần nào mở hộp, phần nào thử máy', r.video.map((v: any) => v.loai).join('|') === 'mở hàng hoàn — mới có phần 1 (mở hộp)|mở hàng hoàn — phần 2 (thử máy)|mở hàng hoàn|đóng gói', r.video)
    // Video khách quay: trước 29/12/2026 chỉ đưa đường link, AI không nhìn được khách làm gì với món hàng
    const HAI_VIDEO = { chiTiet: { videoKhach: [{ video_url: 'https://down.vod.test/a.mp4?sig=1', thumbnail_url: 'x' }, { url: 'http://down.vod.test/b.mp4', anhBia: 'y' }] } }
    vg = await vuTra('', 'get_return', { xem_anh: false }, HAI_VIDEO, { reason: 'FUNCTIONAL_DMG' })
    dung('vụ trả có video khách: kê link đúng thứ tự, chỉ cách xem hình, kêu hỏng thì nhắc nhìn phích cắm', vg.videoKhach.join() === 'https://down.vod.test/a.mp4?sig=1,https://down.vod.test/b.mp4' && /video_khach: 1 … 2/.test(vg.xemVideoKhach) && /cắm điện/.test(vg.xemVideoKhach), vg)
    dung('vụ trả: không có video thì không nhắc xem; lý do khác thì không nhắc phích cắm', (await vuTra('')).xemVideoKhach === undefined && !/cắm điện/.test((await vuTra('', 'get_return', {}, HAI_VIDEO, { reason: 'USED' })).xemVideoKhach))
    dung('sàn không cho đọc phần khách gửi ⇒ nói chưa đọc được, không nói «khách không gửi»', /CHƯA đọc được/.test((await vuTra('', 'get_return', {}, { loi: { chiTiet: 'sàn bận' } })).anhKhach) && (await vuTra('')).anhKhach === 'khách không gửi ảnh')
    const fetchGoc = globalThis.fetch, raNgoai: string[] = []
    const videoKhach = async (a: any, them: any = HAI_VIDEO, tl: () => Response = () => new Response('khong phai video')) => {
        raNgoai.length = 0
        globalThis.fetch = (async (u: any, o: any) => /^http:\/\/127\.0\.0\.1/.test(String(u)) ? fetchGoc(u, o) : (raNgoai.push(String(u)), tl())) as any
        try { return await loiCua(() => vuTra('', 'video_frames', a, them)) } finally { globalThis.fetch = fetchGoc }
    }
    dung('xem khung hình: phải chọn đúng một nguồn, video của shop hay video của khách', /Chọn MỘT/.test(await videoKhach({})) && /Chọn MỘT/.test(await videoKhach({ video_id: 'abcdefghij12', video_khach: 1 })) && !raNgoai.length)
    const saiSo: string[] = []; for (const so of [0, 3, 1.5]) { saiSo.push(await videoKhach({ video_khach: so })); saiSo.push(raNgoai.join()) }
    dung('video khách: số thứ tự ngoài khoảng ⇒ nói có mấy video, không tải gì', saiSo.every((x, i) => i % 2 ? x === '' : /từ 1 đến 2/.test(x)), saiSo)
    dung('video khách: vụ không có video khác với sàn chưa cho đọc', /khách không gửi video/.test(await videoKhach({ video_khach: 1 }, { chiTiet: {} })) && /chưa cho đọc phần khách gửi \(sàn bận\)/.test(await videoKhach({ video_khach: 1 }, { chiTiet: {}, loi: { lichSu: 'sàn bận' } })))
    dung('video khách: tải đúng link sàn đưa cho số đó', /không mở được/.test(await videoKhach({ video_khach: 2 })) && raNgoai.join() === 'https://down.vod.test/b.mp4', raNgoai)
    dung('video khách: link trỏ vào mạng nội bộ ⇒ không gọi', /không hợp lệ/.test(await videoKhach({ video_khach: 1 }, { chiTiet: { videoKhach: ['https://169.254.169.254/x.mp4'] } })) && !raNgoai.length, raNgoai)
    const KHONG_LINK = { chiTiet: { videoKhach: [{ url: '', anhBia: 'x' }] } }
    dung('sàn báo có video mà không đưa link ⇒ nói đúng như vậy, không nói «khách không gửi»', /không đưa link/.test((await vuTra('', 'get_return', { xem_anh: false }, KHONG_LINK)).videoKhach[0]) && /không đưa link/.test(await videoKhach({ video_khach: 1 }, KHONG_LINK)) && !raNgoai.length)
    const ctxVu: any = { ...ctx, prisma: new Proxy({ returnOrder: { findMany: async () => [{ id: 'v1', code: 'RTN-SH-2501010000001', originalInvoice: 'SPE-A1', status: 'pending', notes: '', items: [] }] } } as any, { get: (t, k: string) => t[k] ?? prisma[k] }) }
    tra = () => ({ j: { success: true, data: { chiTiet: { videoKhach: [1, 2].map(i => ({ url: `https://v.test/xem?id=${i}` })) } } } })
    const hai = [await videoKhachCuaVu(ctxVu, 'RTN-SH-2501010000001', 1), await videoKhachCuaVu(ctxVu, 'RTN-SH-2501010000001', 2)]
    dung('hai video của một vụ không lẫn khung hình đã nhớ của nhau', hai[0]!.id !== hai[1]!.id && hai[1]!.url === 'https://v.test/xem?id=2', hai)
    const MB = 1048576, luong = (soMB: number) => { let n = 0; return new ReadableStream({ pull(c) { if (n++ < soMB) c.enqueue(new Uint8Array(MB)); else c.close() } }, { highWaterMark: 0 }) }
    let daDoc = 0; const khaiTo = new ReadableStream({ pull(c) { daDoc++; c.enqueue(new Uint8Array(10)); c.close() } }, { highWaterMark: 0 })
    dung('video khách quá 60MB ⇒ dừng: khai trước thì không tải, không khai thì dừng giữa chừng', /lớn quá 60MB/.test(await videoKhach({ video_khach: 1 }, HAI_VIDEO, () => new Response(khaiTo, { headers: { 'content-length': String(61 * MB) } }))) && daDoc === 0
        && /lớn quá 60MB/.test(await videoKhach({ video_khach: 1 }, HAI_VIDEO, () => new Response(luong(62)))) && /không mở được/.test(await videoKhach({ video_khach: 1 }, HAI_VIDEO, () => new Response(luong(3)))), daDoc)
    dung('video khách: link hết hạn ⇒ nói rõ, không hiểu là video hỏng', /HTTP 403.*hết hạn/.test(await videoKhach({ video_khach: 1 }, HAI_VIDEO, () => new Response('x', { status: 403 }))))
    dung('RAM cắt khung: máy quay của shop (720p) như cũ, video khách trên 1080p đòi nhiều hơn; ffmpeg giải mã một luồng', ramCatKhung(1280, 720) === 120 && ramCatKhung(1080, 1920) === 120 && ramCatKhung(2160, 3840) === 320 && /'-threads', '1', '-ss'/.test(nguon('src/lib/khungHinhVideo.ts')) && /if \(ram > RAM_CAT_KHUNG_MB\) soatRam\(0, ram\)/.test(nguon('src/lib/khungHinhVideo.ts')))
    const O = [{ moduleIndex: 1, yeuCau: 'Ảnh kiện', batBuoc: true }, { moduleIndex: 2, yeuCau: 'Ảnh hàng', batBuoc: false }]
    dung('bằng chứng: thiếu ô bắt buộc, ô lạ, quá 3 ảnh, ảnh không ghi ô ⇒ nói ngay ở bước xem trước', soatO(O, [{ o: 2 }]).loi.length === 1 && soatO(O, [{ o: 1 }, { o: 7 }]).loi.length === 1 && soatO(O, [1, 1, 1, 1].map(o => ({ o }))).loi.length === 1 && soatO(O, [{ o: 1 }, { o: null }]).loi.length === 1 && !soatO(O, [{ o: 1 }]).loi.length)
    const coVideo = async (ten: string, mb: number, url?: string) => { try { await catKhungHinh({ id: `${ten}-${mb}`, ten, bytes: mb * 1048576, url, drive: { files: { get: async () => { throw new Error('ĐÃ XIN DRIVE') } } } }, {}); return '' } catch (e: any) { return String(e?.message) } }
    dung('video trạm quay (webm) tới 300MB vẫn mở: đơn nhiều món, tiền lớn đóng lâu nên video nặng; loại khác vẫn 150MB, quá trần thì không tải', await coVideo('DON_X_1.webm', 160) === 'ĐÃ XIN DRIVE' && await coVideo('DON_X_1.WEBM', 299) === 'ĐÃ XIN DRIVE'
        && /^Video 301MB.*tối đa 300MB/.test(await coVideo('DON_X_1.webm', 301)) && /^Video 160MB.*tối đa 150MB/.test(await coVideo('may-dung.mp4', 160)) && await coVideo('may-dung.mp4', 100) === 'ĐÃ XIN DRIVE', [await coVideo('DON_X_1.webm', 160), await coVideo('DON_X_1.WEBM', 299)])
    dung('cắt khung: tối đa 8, luôn trong độ dài video', mocGiay(60, { so: 50 }).length === 8 && mocGiay(10, {}).every(x => x > 0 && x < 10) && mocGiay(10, { giay: [-5, 3, 3] }).join() === '3')
    // Ảnh rất lớn: một vụ có 4 ảnh khách chụp đã làm máy chủ hết RAM (29/12/2026)
    const dauAnh = (rong: number, cao: number, sof = 0xc0) => Buffer.from([0xff, 0xd8, 0xff, sof, 0, 17, 8, cao >> 8, cao & 255, rong >> 8, rong & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xda, 0, 2, 0, 0, 0, 0, 0, 0])
    const ke = (b: Buffer, canh = 800) => keHoachAnh(b, kichThuocAnh(b), canh)
    dung('ảnh thường để nguyên; ảnh 48 triệu điểm giải mã thẳng ở cỡ nhỏ, không nhỏ hơn cỡ cần lấy', ke(dauAnh(1600, 1200)) === null && ke(dauAnh(8000, 6000))!.nho === 3 && ke(dauAnh(8000, 6000), 1600)!.nho === 2 && ke(dauAnh(6000, 8000), 5000)!.nho === 0 && ke(dauAnh(8000, 6000))!.canMB < 60, ke(dauAnh(8000, 6000)))
    dung('ảnh dựng dần: tính cả phần RAM giữ hệ số của toàn ảnh', ke(dauAnh(8000, 6000, 0xc2))!.canMB > 150 && ke(dauAnh(16320, 12240))!.canMB < 60, ke(dauAnh(8000, 6000, 0xc2)))
    const quaTo = await loiCua(() => thuTruocNeuLon(dauAnh(16320, 12240, 0xc2), 800)), thieuRam = await loiCua(() => thuTruocNeuLon(dauAnh(8000, 6000), 800, () => ({ ...chupBoNho(), cgroupMB: 950, tranMB: 1024 })))
    dung('ảnh quá sức hoặc máy chủ sắp hết RAM ⇒ nói ra, không mở', /200 triệu điểm — lớn quá/.test(quaTo) && /thiếu bộ nhớ để mở ảnh 48 triệu điểm/.test(thieuRam), [quaTo, thieuRam])
    const mm = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 34]), Buffer.from('Exif\0\0MM\0*', 'latin1'), Buffer.from([0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, 8, 0, 0, 0, 0, 0, 0]), dauAnh(8000, 6000, 0xc2).subarray(2)])
    dung('ảnh chụp dọc: giữ dấu xoay khi thu nhỏ, đọc được cả hai kiểu ghi; đầu ảnh cụt thì không xoay', dauJpeg(themHuong(dauAnh(8000, 6000), 6)).huong === 6 && ke(mm)!.huong === 8 && dauJpeg(mm).dungDan && dauJpeg(mm.subarray(0, 24)).huong === 1 && kichThuocAnh(themHuong(dauAnh(8000, 6000), 6))?.rong === 8000 && themHuong(dauAnh(8000, 6000), 1).length === dauAnh(8000, 6000).length)
    const fetchCu = globalThis.fetch, anhTot = await (await import('@napi-rs/canvas') as any).createCanvas(40, 30).encode('jpeg')
    globalThis.fetch = (async (u: any, o: any) => /^https:\/\/cf\.shopee\.vn\//.test(String(u)) ? new Response(/hong/.test(String(u)) ? 'khong phai anh' : new Uint8Array(anhTot)) : fetchCu(u, o)) as any
    const vuAnh = await vuTra('', 'get_return', {}, { chiTiet: { anhKhach: ['a', 'hong', 'b'].map(x => `https://cf.shopee.vn/file/${x}`) } }).catch(e => ({ loi: e.message })) as any
    globalThis.fetch = fetchCu
    const baiCua = async (khachLyDo: string) => !!(await vuTra('', 'get_return', { xem_anh: false }, { chiTiet: { khachLyDo } })).xemBaiDang
    dung('vụ trả: khách kêu khác mô tả / khác mẫu thì chỉ sang bài đăng; kêu hỏng, thiếu thì không', await baiCua('DIFFERENT_DESCRIPTION') && await baiCua('WRONG_ITEM') && await baiCua('Sản phẩm không khớp với mô tả') && !await baiCua('FUNCTIONAL_DMG') && !await baiCua('ITEM_MISSING') && !await baiCua('Khách đổi ý'))
    const monTra = { items: [{ productName: 'Chảo', sku: 'CHAO28', quantity: 1 }], don: { orderNumber: 'SPE-A1', channelId: 'k1', items: [{ sku: 'KHAC', externalItemId: '900001' }, { sku: 'CHAO28', externalItemId: '900009' }] } }
    dung('vụ trả Shopee: đưa đúng mã bài khách đã mua; TikTok ghi mã dòng đơn ở đó nên không đưa', (await vuTra('', 'get_return', { xem_anh: false }, {}, monTra)).hang[0].maBaiDang === '900009' && !('maBaiDang' in (await vuTra('', 'get_return', { xem_anh: false }, {}, { ...monTra, code: 'RTN-TT-2501010000001' })).hang[0]))
    dung('một ảnh khách gửi bị hỏng ⇒ vẫn đọc được vụ và các ảnh còn lại', vuAnh.soAnhKhach === 3 && vuAnh.anhKhongMoDuoc?.length === 1 && /^ảnh 2:/.test(vuAnh.anhKhongMoDuoc[0]), vuAnh)
    dung('mọi ảnh đưa AI xem đều qua cửa ảnh lớn', /loadImage\(await thuTruocNeuLon\(buf, canh\)\)/.test(nguon('src/lib/banHangAi.ts')) && !/loadImage\(/.test(['Don', 'Tra', 'Chat', 'Hang', 'Km'].map(x => nguon(`src/routes/mcpBanHang${x}.ts`)).join()))
    const kenh = [{ id: 'k2', name: 'Gian TikTok', platform: 'tiktok', shopId: '1', status: 'active', accessToken: 'BÍ-MẬT', tokenExpiresAt: null, lastSyncAt: null }]
    const ctxChat = { ...ctx, prisma: { onlineChannel: { findMany: async () => kenh } } }
    const soan = (cau: string) => cong('draft_chat_reply').run({ kenh: 'k2', hoi_thoai_id: '123', cau }, ctxChat) as Promise<any>
    goi.length = 0
    dung('chat: chỉ soạn, không gửi', (await soan('Dạ sản phẩm bảo hành 12 tháng ạ.')).daGui === false && !goi.length)
    dung('chat: quá 1000 ký tự ⇒ từ chối, không cắt ngang câu', /tối đa 1000/.test(await loiCua(() => soan('a'.repeat(1001)))))
    dung('chat: có số điện thoại / link ngoài ⇒ từ chối', !!await loiCua(() => soan('Anh gọi 0900000001 nhé')) && !!await loiCua(() => soan('Xem tại https://vi-du.test/abc')))
    const dsGian: any = await cong('list_channels').run({}, { ...ctx, prisma: new Proxy({ onlineChannel: { findMany: async () => kenh } } as any, { get: (t, k: string) => t[k] ?? prisma[k] }) })
    dung('danh sách gian không lộ khoá', dsGian.gian[0].ten === 'Gian TikTok' && dsGian.gian[0].daKetNoi === true && !/BÍ-MẬT/.test(JSON.stringify(dsGian)), dsGian)

    // ─── 5. Hàng, giá, khuyến mãi ─────────────────────────────────────────────────────────
    const ngay = Date.parse('2027-03-10T10:00:00Z')
    dung('khoá việc: gọi lại cùng ngày VN ra cùng nháp; khác nội dung / khác ngày VN ra nháp khác', khoaViec('x', { a: 1 }, ngay) === khoaViec('x', { a: 1 }, ngay + 6 * 3600_000) && khoaViec('x', { a: 2 }, ngay) !== khoaViec('x', { a: 1 }, ngay)
        && khoaViec('x', { a: 1 }, ngay) !== khoaViec('x', { a: 1 }, ngay + 8 * 3600_000) && khoaViec('x', {}, ngay).startsWith('ai:'))
    dung('nói thật: đang Xem trước thì duyệt cũng chưa ghi lên sàn', /Xem trước/.test(CAU_XEM_TRUOC) && /Tự động/.test(CAU_XEM_TRUOC))
    const than: any[] = [], tk: any = Object.create(TikTokService.prototype)
    tk.goiTho = async (_m: string, _d: string, _q: any, b: any) => { than.push(b); return { code: 0, data: { product_id: '1', skus: [] } } }
    const khac = await tk.taoBanNhap({ save_mode: 'LISTING' }).then(() => '', (e: any) => e.message)
    await tk.taoBanNhap({ title: 'x', save_mode: undefined })   // TikTok hiểu thiếu save_mode là ĐĂNG BÁN
    dung('TikTok: chỉ tạo bản nháp, đòi đăng bán thẳng ⇒ nổ trước khi gọi sàn', /nháp/.test(khac) && than.length === 1 && than[0].save_mode === 'AS_DRAFT')
    const TTINH = [{ id: '1', name: 'Chất liệu', is_requried: true, values: [{ id: '11', name: 'Nhựa' }, { id: '12', name: 'Sắt' }] }, { id: '2', name: 'Màu', is_customizable: true, values: [] },
        { id: '3', name: 'Loại pin', requirement_conditions: [{ attribute_id: '1', attribute_value_id: '12' }], values: [{ id: '31', name: 'AA' }] }]
    let t = dungThuocTinh(TTINH, [{ ten: 'chat lieu', gia_tri: ['nhựa'] }, { ten: 'Màu', gia_tri: ['Đỏ gạch'] }])
    dung('TikTok thuộc tính: khớp danh sách gửi id, ngành cho tự nhập thì gửi chữ', JSON.stringify(t.gui) === JSON.stringify([{ id: '1', values: [{ id: '11' }] }, { id: '2', values: [{ name: 'Đỏ gạch' }] }]) && !t.thieu.length && !t.sai.length, t)
    t = dungThuocTinh(TTINH, [{ ten: 'Chất liệu', gia_tri: ['Sắt'] }]); dung('TikTok thuộc tính: bắt buộc theo điều kiện cũng báo thiếu', t.thieu.join() === 'Loại pin', t)
    t = dungThuocTinh(TTINH, [{ ten: 'Chất liệu', gia_tri: ['Gỗ'] }]); dung('TikTok thuộc tính: giá trị ngoài danh sách là SAI, không đổi bừa', t.sai.length === 1 && t.thieu.includes('Chất liệu'), t)
    dung('TikTok mô tả: chữ thường ra HTML đã thoát ký tự; HTML thì bỏ ảnh + mã chạy', moTaTikTok('a < b\nc\n\nd') === '<p>a &lt; b<br>c</p><p>d</p>' && !/script|<img/i.test(moTaTikTok('<p>x</p><img src=1><script>1</script>')))
    dung('giờ khuyến mãi hiểu theo giờ VIỆT NAM; ngày không có thật thì từ chối', mocVN('2027-01-05 08:30', 'x') === Date.parse('2027-01-05T01:30:00Z') && mocVN('2027-01-05T08:30:00Z', 'x') === Date.parse('2027-01-05T08:30:00Z')
        && !!await loiCua(() => mocVN('2027-02-31 08:00', 'x')) && !!await loiCua(() => mocVN('05/01/2027', 'x')))
    const L = { platformProductId: '9', sku: 'DEN', name: 'Đèn' }, K: any = { giaGoc: 200000, giaDangBan: 200000, ton: 10, coPhanLoai: false }
    const TS = thamSoTinh(CHINH_SACH_MAC_DINH, 100000, { tyLe: 0.14, coDinh: 0, nguon: 'hoi-quy-don', soDon: 40, ghiChu: '' }), sanGia = (san: number, nghi: string | null = null): any => ({ san, ts: TS, nghiPhi: () => nghi })
    const flash = (k: any, s: any, phanTram: number | null = 10, soLuong = 1) => { try { return soatFlash(L, { ...K, ...k }, s, { phanTram, soLuong }) } catch (e: any) { return { dat: false, lyDo: `NỔ ${e.message}` } as any } }
    dung('flash sale: đủ điều kiện thì vào', flash({}, sanGia(150000)).dat, flash({}, sanGia(150000)))
    dung('flash sale: dưới giá sàn ⇒ không', /dưới giá sàn/.test(flash({}, sanGia(190000)).lyDo || ''))
    dung('flash sale: phí sàn chưa đo chắc ⇒ máy không tự hạ giá', !flash({}, sanGia(150000, 'phí mới khai')).dat && flash({}, sanGia(150000, 'phí mới khai')).nghiPhi === 'phí mới khai')
    dung('flash sale: thiếu giá vốn / không biết phí ⇒ không', !flash({}, { lyDo: 'thiếu giá vốn' }).dat && !flash({}, undefined).dat)
    dung('flash sale: thiếu tồn, có phân loại, Shopee không trả giá, giảm dưới 5% ⇒ không', !flash({ ton: 2 }, sanGia(150000), 10, 3).dat && !flash({ coPhanLoai: true }, sanGia(150000)).dat && !flash({ giaDangBan: 0 }, sanGia(150000)).dat && !flash({}, sanGia(150000), null).dat && !soatFlash(L, undefined, sanGia(1), { phanTram: 10, soLuong: 1 }).dat)
    dung('flash sale: "đang bán −1đ" (gần như không hạ) thì không vướng luật phí', flash({ giaGoc: 250000 }, sanGia(200000, 'phí mới khai'), null).dat, flash({ giaGoc: 250000 }, sanGia(200000, 'phí mới khai'), null))
    const gio = Date.now()
    dung('flash sale: đã lên Shopee mà chưa tới giờ thì không nói "đang chạy"', /chờ tới giờ/.test(ttFlash({ status: 'active', startTime: new Date(gio + 60_000) }, gio)) && ttFlash({ status: 'active', startTime: new Date(gio - 60_000) }, gio) === 'đang chạy')
    const LZ = [{ key: 'a', itemId: '5', sellerSku: 'DEN-DO', skuId: '51' }, { key: 'b', itemId: '5', sellerSku: 'DEN-XANH', skuId: '52' }, { key: 'c', itemId: '6', sellerSku: 'QUAT', skuId: '61' }]
    dung('Lazada: mã nhiều phân loại thì đòi SellerSku, không chọn bừa', khoaSku(LZ, ['den-do', '61', '6']).join() === 'a,c' && /phân loại/.test(await loiCua(() => khoaSku(LZ, ['5']))) && /không có/.test(await loiCua(() => khoaSku(LZ, ['X']))))
    const kenhS = [{ id: 'k1', name: 'Gian Thử', platform: 'shopee', shopId: '1', status: 'active' }]
    const ctxTon = { ...ctx, prisma: { onlineChannel: { findMany: async () => kenhS }, onlineProduct: { findMany: async () => [{ id: 'op1', sku: 'DEN' }] }, product: { findMany: async () => [] }, skuMapping: { findMany: async () => [] } } }
    tra = () => ({ j: { success: true, data: { bang: [{ sku: 'DEN', tenSan: 'Đèn', tonDangTrenSan: 5, seDay: 3 }], seDay: 1 } } })
    goi.length = 0; r = await cong('push_channel_stock').run({ kenh: 'k1', sku: ['DEN'], lam_that: 'true' }, ctxTon)
    dung('đẩy tồn: xem trước cũng xin trừ hàng khách đặt mà kho chưa trừ và xin để nguyên mã sổ âm, đường web chuyển đúng hai lời xin đó', ['truDonChuaTruKho', 'giuMaAm'].every(x => goi[0]?.body[x] === true && nguon('src/routes/onlineOrders.ts').includes(`${x}: req.body?.${x} === true`)))
    dung('đẩy tồn: mặc định chỉ xem trước', goi[0]?.body.dryRun === true && r.doi[0].seThanh === 3 && goi[0]?.body.onlineProductIds.join() === 'op1', goi)
    const GIU = { giuVeAm: { so: 1, viDu: [{ sku: 'DEN', tonDangTrenSan: 5, tonAm: -3 }] } }
    tra = () => ({ j: { success: true, data: { ...GIU, seDay: 1, dungTonRoi: 4, veKhong: 0, chuaNoiKho: { so: 2, viDu: ['LẠ-1', 'LẠ-2'] }, bang: [{ sku: 'DEN', tonDangTrenSan: 5, seDay: 0, tonAm: -3, giuLai: true, boQua: true }, { sku: 'QUAT', tonDangTrenSan: 1, seDay: 2 }, { sku: 'ỔN', tonDangTrenSan: 2, seDay: 2, boQua: true }] } } })
    r = await cong('push_channel_stock').run({ kenh: 'k1' }, ctxTon) as any
    dung('đẩy tồn: mã đang bán mà tồn Kengi ÂM ⇒ nói đã để nguyên, nhờ người đếm; không nằm trong bảng sẽ đổi', r.deNguyenVeSoAm.so === 1 && r.deNguyenVeSoAm.viDu[0].tonAm === -3 && /kiểm kho/.test(r.deNguyenVeSoAm.ghiChu) && r.doi.map((x: any) => x.sku).join() === 'QUAT' && !r.biChan, r)
    dung('đẩy tồn: nói rõ mã nào đã đúng tồn, mã nào chưa nối với hàng trong kho', r.soMaDungTonRoi === 4 && r.chuaNoiHangTrongKho.so === 2 && r.chuaNoiHangTrongKho.viDu.length === 2 && r.doi.every((x: any) => x.sku !== 'ỔN'), r)
    tra = () => ({ j: { success: true, data: { ...GIU, pushed: 2, skipped: 5, dungTonRoi: 4, failed: 0, veKhong: 0, chuaNoiKho: { so: 1, viDu: ['LẠ'] }, daDay: [{ sku: 'DEN', tu: 35, thanh: 34 }, { sku: 'QUAT', tu: 0, thanh: 2 }] } } })
    goi.length = 0; r = await cong('push_channel_stock').run({ kenh: 'k1', lam_that: true }, ctxTon) as any
    dung('đẩy tồn thật: xin trừ y như lúc xem trước, trả về từng mã từ mấy sang mấy và vì sao bỏ qua', goi[0]?.body.dryRun === false && goi[0]?.body.truDonChuaTruKho === true && r.daDay[0].tu === 35 && r.daDay[0].thanh === 34 && r.soMaDaDay === 2 && r.soMaDungTonRoi === 4 && r.soMaBoQua === 1 && r.chuaNoiHangTrongKho.so === 1 && r.deNguyenVeSoAm.so === 1 && !r.chuY, r)
    tra = () => ({ j: { success: true, data: { seDay: 1, bang: [{ sku: 'DEN', tonDangTrenSan: 35, seDay: 34, tonSo: 39, donTreo: 5 }] } } })
    r = await cong('push_channel_stock').run({ kenh: 'k1' }, ctxTon) as any
    dung('đẩy tồn: bảng xem trước nói tồn sổ và phần khách đặt chưa trừ', r.doi[0].tonKengi === 39 && r.doi[0].khachDatChuaTruKho === 5 && r.doi[0].seThanh === 34 && !r.deNguyenVeSoAm, r.doi)
    tra = () => ({ ma: 409, j: { success: false, error: 'Nhiều mã cùng về 0', data: { viDuVeKhong: [{ sku: 'DEN', tonDangTrenSan: 5 }] } } })
    goi.length = 0; const l409 = await loiCua(() => cong('push_channel_stock').run({ kenh: 'k1', lam_that: true }, ctxTon))
    dung('đẩy tồn: cầu dao chặn ⇒ dừng, nêu ví dụ, không tự gửi lại kèm chấp nhận', /DEN 5→0/.test(l409) && goi.length === 1 && !/chapNhan/i.test(JSON.stringify(goi)), l409)

    // Sổ kho sai cả loạt (thiếu phiếu nhập, hàng nằm kho khác): cầu dao chỉ nhìn mã trong lượt nên AI đẩy từng nhóm nhỏ là hàng đang bán về 0
    const banTren = (het: number, con: number, soGian = 1) => Array.from({ length: soGian }, () => [...Array(het + con).keys()].map(i => ({ localProduct: i < het ? { id: `h${i}`, sku: `HET-${i}`, name: 'Hết', stock: -i } : { id: `c${i}`, sku: `CON-${i}`, name: 'Còn', stock: 5 } }))).flat()
    const doSo = (het: number, con: number, soGian = 1, me: any = null) => soKhoChuaTin({ onlineProduct: { findMany: async () => banTren(het, con, soGian) } }, async () => me)
    const s1 = await doSo(10, 20), s3 = await doSo(10, 20, 3)
    dung('sổ kho: từ 10 mặt hàng và 30% đang bán mà sổ ≤ 0 ⇒ chưa tin được, âm nhiều nhất đứng đầu; một mặt hàng ở ba gian chỉ đếm một lần', /^10\/30 /.test(s1?.cau || '') && s1?.canKiem.length === 10 && s1.canKiem[0]!.tonKengi === -9 && s3?.cau === s1.cau, [s1, s3])
    dung('sổ kho: ít mặt hàng, tỉ lệ thấp, hoặc đang mượn kho mẹ ⇒ tin được', await doSo(9, 3) === null && await doSo(10, 30) === null && await doSo(0, 0) === null && await doSo(10, 20, 1, { ma: 'ME' }) === null)
    // Hơn nửa listing chỉ nối với kho qua SKU / bảng ánh xạ: nối thiếu là đếm thiếu, sổ sai mà tưởng ổn
    const khoSku = [...Array(20).keys()].map(i => ({ id: `p${i}`, sku: `MA-${i}`, name: 'x', stock: i < 11 ? -i : 7, mergedIntoId: null as string | null })), hoiBan: any[] = []
    khoSku[12]!.mergedIntoId = 'p19' // mã đích không có listing nào khác
    const khoNoi: any = {
        onlineProduct: { findMany: async (q: any) => { hoiBan.push(q.where); return [{ sku: 'x', localProduct: khoSku[0] }, ...[...Array(8).keys()].map(i => ({ sku: `MA-${i + 1}`, localProduct: null })), { sku: 'san-9', localProduct: null }, { sku: 'SAN-10', localProduct: null }, { sku: 'MA-12', localProduct: null }, { sku: 'MA-13', localProduct: null }, { sku: 'LẠ', localProduct: null }, { sku: null, localProduct: null }] } },
        product: { findMany: async (q: any) => khoSku.filter(p => q.where.sku ? q.where.sku.in.includes(p.sku) : q.where.id.in.includes(p.id)) },
        skuMapping: { findMany: async (q: any) => [{ platformSku: 'SAN-9', productId: 'p9' }, { platformSku: 'san-10', productId: 'p10' }].filter(m => q.where.platformSku.mode === 'insensitive' && q.where.platformSku.in.some((s: string) => s.toLowerCase() === m.platformSku.toLowerCase())) },
    }
    const sNoi = await soKhoChuaTin(khoNoi, async () => null)
    dung('sổ kho: đếm cả mã chỉ nối qua SKU, qua bảng ánh xạ (không phân hoa thường), mã đã gộp tính về mã đích; mã không biết là hàng gì thì bỏ', /^11\/13 /.test(sNoi?.cau || '') && sNoi?.canKiem[0]?.sku === 'MA-10' && !sNoi.canKiem.some(x => x.sku === 'MA-12') && hoiBan[0].stock.gt === 0 && hoiBan[0].status.in.includes('ACTIVATE') && !hoiBan[0].status.in.includes('DELETED'), [sNoi?.cau, hoiBan])
    dung('sổ kho: đọc hỏng ⇒ báo hỏng, không coi là sổ ổn', !!await loiCua(() => soKhoChuaTin({ ...khoNoi, skuMapping: { findMany: async () => { throw new ToolError('đứt') } } }, async () => null)) && !!await loiCua(() => soKhoChuaTin({ ...khoNoi, product: { findMany: async () => { throw new ToolError('đứt') } } }, async () => null)))
    const ctxSai = { ...ctxTon, prisma: { ...ctxTon.prisma, onlineChannel: { findMany: async () => kenhS.map((k: any) => ({ ...k, accessToken: 'x' })) }, onlineProduct: { findMany: async (q: any) => q.where.channelId ? [{ id: 'op1', sku: 'DEN' }] : banTren(12, 8) } } }
    tra = () => ({ j: { success: true, data: { seDay: 1, pushed: 1, bang: [{ sku: 'DEN', tonDangTrenSan: 5, seDay: 3 }] } } })
    const dayTon = async (a: any) => { goi.length = 0; let x: any = null; const loi = await loiCua(async () => { x = await cong('push_channel_stock').run({ kenh: 'k1', ...a }, ctxSai) }); return { loi, x, goi: goi.length, that: goi[0]?.body.dryRun === false } }
    let dt = await dayTon({})
    dung('sổ sai, cả gian: không đọc sàn, trả ngay danh sách cần kiểm', !dt.goi && /CHƯA ĐẨY ĐƯỢC/.test(dt.x.cheDo) && /SỔ KHO CHƯA TIN/.test(dt.x.biChan) && dt.x.canKiem.length === 12 && dt.x.canKiem[0].tonKengi === -11 && !dt.x.canhBao, dt)
    dung('sổ sai mà gian còn mất kết nối ⇒ nói luôn cả hai, khỏi sửa sổ xong mới biết', /mất kết nối/.test((await cong('push_channel_stock').run({ kenh: 'k1' }, { ...ctxSai, prisma: { ...ctxSai.prisma, onlineChannel: ctxTon.prisma.onlineChannel } }) as any).canhBao))
    dt = await dayTon({ sku: ['DEN'] }); dung('sổ sai, vài mã: cho xem số nhưng nói đang bị chặn', dt.goi === 1 && !dt.that && /ĐANG BỊ CHẶN/.test(dt.x.cheDo) && /SỔ KHO CHƯA TIN/.test(dt.x.biChan) && dt.x.doi.length === 1, dt)
    for (const a of [{}, { sku: ['DEN'] }, { sku: ['DEN'], da_kiem_kho: 'true' }]) { dt = await dayTon({ ...a, lam_that: true }); dung(`sổ sai, làm thật với ${JSON.stringify(a)} ⇒ từ chối, không gọi sàn`, /SỔ KHO CHƯA TIN.*da_kiem_kho/.test(dt.loi) && !dt.goi, dt) }
    dt = await dayTon({ sku: ['DEN'], da_kiem_kho: true, lam_that: true }); dung('sổ sai nhưng chủ shop vừa kiểm đúng mã đó ⇒ đẩy được', !dt.loi && dt.that && dt.x.soMaDaDay === 1, dt)
    dt = await dayTon({ da_kiem_kho: true, lam_that: true }); dung('nói đã kiểm mà không nói mã nào ⇒ từ chối', /phải đi kèm sku/.test(dt.loi) && !dt.goi, dt)

    // Cân nặng + kích thước gói: đọc đúng số shop đã khai trên gian khác, không bao giờ ước lượng
    dung('số đo gói Shopee: kg dạng chữ ⇒ gram; 0 = chưa khai', JSON.stringify(goiTuShopee({ weight: '0.45', dimension: { package_length: 20, package_width: 12, package_height: 8 } })) === JSON.stringify({ can_nang_gram: 450, dai_cm: 20, rong_cm: 12, cao_cm: 8 })
        && Object.values(goiTuShopee({ weight: '0', dimension: { package_length: 0, package_width: 0, package_height: 0 } })).every(x => x === null) && Object.values(goiTuShopee(undefined)).every(x => x === null))
    const SAU = new Date(Date.now() + 3600_000), gianGoi = [{ id: 's', name: 'S', accessToken: 'x', tokenExpiresAt: SAU }, { id: 't', name: 'T', accessToken: 'x', tokenExpiresAt: SAU }, { id: 'c', name: 'Chết', accessToken: 'x', tokenExpiresAt: new Date(0) }]
    const tinGoi = [{ platform: 'shopee', platformProductId: '1', sku: 'DEN', channelId: 's' }, { platform: 'tiktok', platformProductId: '2', sku: 'den', channelId: 't' }, { platform: 'shopee', platformProductId: '3', sku: 'DEN', channelId: 'c' }, { platform: 'shopee', platformProductId: '4', sku: 'DEN-VI10', channelId: 's' }]
    let hoiDb: any = null
    const spGoi: any = { skuMapping: { findMany: async () => [{ platformSku: 'DEN-VI10', conversionRate: 10 }] }, onlineProduct: { findMany: async (q: any) => { hoiDb = q; return tinGoi } }, onlineChannel: { findMany: async () => gianGoi } }
    const TT_GOI: any = { package_weight: { value: '0.5', unit: 'KILOGRAM' }, package_dimensions: { length: '20', width: '12', height: '8', unit: 'CENTIMETER' }, skus: [{}] }
    const moGoi = (shopee: any, tiktok: any = TT_GOI) => ({ shopee: async () => ({ getItemBaseInfo: async (i: number[]) => { if (shopee instanceof Error) throw shopee; return [shopee[i[0]!]] } }), tiktok: async () => ({ getProductDetail: async () => tiktok }) })
    const G1 = await docGoiDaKhai(spGoi, { id: 'p', sku: 'DEN' }, moGoi({ 1: { weight: '0.48' }, 4: { weight: '4.8' } }))
    dung('số đo gói: gian mất kết nối thì báo, gói 10 cái không dùng cho hàng lẻ, ưu tiên gian khai đủ kích thước', G1.khongDoc.join() === 'Chết (Shopee): mất kết nối' && G1.khai.length === 3 && /10 đơn vị/.test(G1.khai.find(x => x.ma === 'DEN-VI10')?.luuY || '') && JSON.stringify(chonSoDo(G1.khai)) === JSON.stringify({ soDo: { can_nang_gram: 500, dai_cm: 20, rong_cm: 12, cao_cm: 8 }, lech: false }) && !/"x"/.test(JSON.stringify(G1)), G1)
    dung('số đo gói: tìm cả tin nối sẵn, trùng mã và mã ánh xạ', JSON.stringify(hoiDb.where.OR) === JSON.stringify([{ localProductId: 'p' }, { sku: { equals: 'DEN', mode: 'insensitive' } }, { sku: { equals: 'DEN-VI10', mode: 'insensitive' } }]), hoiDb.where)
    const G2 = await docGoiDaKhai(spGoi, { id: 'p', sku: 'DEN' }, moGoi({ 1: { weight: '0.9' }, 4: { weight: '4.8' } }))
    dung('số đo gói: hai gian khai lệch hơn 20% ⇒ không chọn thay người', chonSoDo(G2.khai).soDo === null && chonSoDo(G2.khai).lech, G2.khai)
    const G3 = await docGoiDaKhai(spGoi, { id: 'p', sku: 'DEN' }, moGoi(new Error('Shopee đang bận'), { skus: [{ sku_weight: { value: '0.3', unit: 'KILOGRAM' } }], package_weight: TT_GOI.package_weight }))
    dung('số đo gói: sàn lỗi thì nói lỗi; số của sản phẩm có phân loại không tự dùng', G3.khongDoc.some(x => /Shopee đang bận/.test(x)) && G3.khai.length === 1 && /phân loại/.test(G3.khai[0]!.luuY || '') && chonSoDo(G3.khai).soDo === null, G3)
    let docSan = 0
    const chinTin = await docGoiDaKhai({ ...spGoi, onlineProduct: { findMany: async () => Array.from({ length: 9 }, (_, i) => ({ platform: 'shopee', platformProductId: String(i + 1), sku: 'DEN', channelId: 's' })) } }, { id: 'p', sku: 'DEN' },
        { shopee: async () => ({ getItemBaseInfo: async () => { docSan++; return [{ weight: '0.5' }] } }), tiktok: async () => { throw new Error('không được gọi') } })
    dung('số đo gói: mã có chín tin thì chỉ đọc bốn tin trên sàn', docSan === 4 && chinTin.khai.length === 4, { docSan, so: chinTin.khai.length })
    // Bài đăng đang hiện trên sàn: khách kêu khác mô tả thì so với đúng bài khách đã đọc
    const itS = {
        item_name: 'Chảo thử 28cm', item_status: 'NORMAL', description: '', price_info: [{ current_price: 99000, original_price: 120000 }], image: { image_url_list: ['https://cf.shopee.vn/file/a'] },
        description_info: { extended_description: { field_list: [{ field_type: 'text', text: 'Dùng bếp gas.' }, { field_type: 'image', image_info: { image_url: 'https://cf.shopee.vn/file/mo-ta' } }, { field_type: 'text', text: 'Không dùng bếp từ.' }] } },
        attribute_list: [{ original_attribute_name: 'Chất liệu', attribute_value_list: [{ original_value_name: 'Nhôm' }] }, { original_attribute_name: 'Đường kính', attribute_value_list: [{ original_value_name: '28', value_unit: 'cm' }] }, { original_attribute_name: 'Trống', attribute_value_list: [] }],
    }
    const bS = baiTuShopee(itS)
    dung('bài Shopee: mô tả chữ xen ảnh đọc đủ chữ và ảnh, giá đang bán, bỏ thuộc tính trống', bS.moTa === 'Dùng bếp gas.\nKhông dùng bếp từ.' && bS.anh.length === 2 && bS.gia === 99000 && bS.thuocTinh.join('|') === 'Chất liệu: Nhôm|Đường kính: 28 cm' && baiTuShopee({ ...itS, description: 'Mô tả thường' }).moTa === 'Mô tả thường', bS)
    const bT = baiTuTikTok({ title: 'Đèn thử', status: 'ACTIVATE', description: '<p>Công suất&nbsp;10W</p><ul><li>Sáng &lt; 800 lm</li></ul>', product_attributes: [{ name: 'Điện áp', values: [{ name: '220V' }] }], skus: [{ seller_sku: 'DEN-TRANG', sales_attributes: [{ name: 'Màu', value_name: 'Trắng' }], price: { sale_price: '88000', tax_exclusive_price: '90000' } }], main_images: [{ urls: ['https://p16.tiktok.test/1.jpg'] }] })
    dung('bài TikTok: mô tả HTML thành chữ, có thuộc tính, phân loại, giá đang bán', bT.moTa === 'Công suất 10W\nSáng < 800 lm' && bT.thuocTinh.join() === 'Điện áp: 220V' && bT.phanLoai.join() === 'Trắng (DEN-TRANG) — 88.000đ' && bT.gia === 88000 && bT.anh.length === 1, bT)
    let hoiTin: any = null
    const spBai = (tin: any[]): any => ({ product: { findFirst: async () => ({ id: 'p', sku: 'CHAO28' }) }, skuMapping: { findMany: async () => [{ platformSku: 'CHAO-28', productId: 'p' }] }, onlineProduct: { findMany: async (o: any) => { hoiTin = o; return tin } }, onlineChannel: { findUnique: async () => ({ id: 'k1' }) } })
    const tinBai = await timBaiDang(spBai([{ platformProductId: '900002', name: 'Bộ 2 chảo', sku: 'BO2' }, { platformProductId: '900001', name: 'Chảo', sku: 'chao28' }]), 'k1', 'CHAO28')
    dung('tìm bài đăng: chỉ trong gian đang hỏi, theo cả mã nối; bài mang đúng mã đứng trước', tinBai.map(t => t.ma).join() === '900001,900002' && hoiTin.where.channelId === 'k1' && /CHAO-28/.test(JSON.stringify(hoiTin.where)) && /localProductId/.test(JSON.stringify(hoiTin.where)), [tinBai, hoiTin?.where])
    const tamAnh = Array.from({ length: 8 }, (_, i) => `https://cf.shopee.vn/file/${i + 1}`), l1a = lanXemAnh(tamAnh, undefined, 6), l2a = lanXemAnh(tamAnh, 7, 6)
    dung('ảnh bài đăng: xem từng lượt, đúng số thứ tự và link; còn ảnh chưa xem thì nói, xem hết thì thôi', l1a.map(x => x.anh).join() === '1,2,3,4,5,6' && /Còn 2 ảnh.*tu_anh: 7/.test(l1a.con || '') && l2a.map(x => x.url.slice(-1)).join() === '7,8' && l2a[0].anh === 7 && !l2a.con && lanXemAnh(tamAnh, 99, 6).map(x => x.anh).join() === '8' && lanXemAnh(tamAnh, 'x', 6)[0].anh === 1 && lanXemAnh([], 3, 6).length === 0, [l1a, l2a])
    // Bài có nhiều phân loại: danh mục không giữ mã phân loại, phải lần theo dòng đơn đã bán ở ĐÚNG gian đó
    const hoiBai: any[] = [], hoiDong: any[] = [], spDon = (dong: any[]): any => ({ ...spBai([]), onlineProduct: { findMany: async (o: any) => { hoiBai.push(o); return hoiBai.length > 1 ? [{ platformProductId: '900009', name: 'Chảo nhiều cỡ', sku: null }] : [] } }, onlineOrderItem: { findMany: async (o: any) => { hoiDong.push(o); return dong } } })
    const qua = await timBaiDang(spDon([{ externalItemId: '900009', productName: 'Chảo nhiều cỡ [28cm]' }, { externalItemId: null, productName: 'Chảo nhiều cỡ [24cm]' }]), 'k1', 'CHAO28')
    dung('mã phân loại không có trong danh mục ⇒ lần theo dòng đơn của đúng gian đó: theo mã bài lẫn tên bài', qua[0]?.ma === '900009' && hoiDong[0].where.onlineOrder.channelId === 'k1' && hoiBai[1].where.channelId === 'k1' && JSON.stringify(hoiBai[1].where.OR) === '[{"platformProductId":{"in":["900009"]}},{"name":{"in":["Chảo nhiều cỡ [28cm]","Chảo nhiều cỡ","Chảo nhiều cỡ [24cm]"]}}]', [qua, hoiBai[1]?.where])
    // Ba đường tạo đơn từ sàn đều phải ghi mã bài ở dòng hàng, không thì vụ trả không lần ra bài khách đã mua
    const taoDon = ['src/cron/autoSync.ts', 'src/routes/onlineOrders.ts', 'src/routes/webhooks.ts'].map(f => ({ f, khoi: [...nguon(f).matchAll(/create: order(?:Detail)?\.items\.map\(\(?item[^{]*\{([\s\S]*?)\}\)/g)].map(m => m[1]) }))
    dung('đơn kéo về / báo về đều ghi mã bài ở từng dòng hàng', taoDon.every(x => x.khoi.length > 0 && x.khoi.every(k => /externalItemId: item\.externalItemId/.test(k))), taoDon.map(x => [x.f, x.khoi.length]))
    hoiBai.length = 0; dung('mã chưa từng bán ⇒ không thấy, không đoán bừa', !(await timBaiDang(spDon([]), 'k1', 'CHAO28')).length && hoiBai.length === 1)
    const kBai: any = { id: 'k1', name: 'Gian Thử', platform: 'shopee', shopId: '1', status: 'active', coToken: true, tokenHetHan: null }
    let moLan = 0
    const moBai = (it: any): any => ({ shopee: async () => { moLan++; return { getItemBaseInfo: async () => { if (it instanceof Error) throw it; return it ? [it] : [] }, getModelList: async () => [{ name: 'Đỏ', sku: 'CHAO-DO', giaHienTai: 95000 }, { name: 'Đen', sku: '', giaHienTai: 0 }] } }, tiktok: async () => { throw new Error('không gọi') } })
    dung('đọc bài đăng: có phân loại thì kê phân loại; bài đã xoá / sàn báo lỗi ⇒ nói rõ', (await docBaiDang(spBai([]), kBai, '1', moBai({ ...itS, has_model: true }))).phanLoai.join() === 'Đỏ (CHAO-DO) — 95.000đ,Đen' && /không còn bài đăng/.test(await loiCua(() => docBaiDang(spBai([]), kBai, '1', moBai(null)))) && /không trả bài đăng 1: sàn bận/.test(await loiCua(() => docBaiDang(spBai([]), kBai, '1', moBai(new Error('sàn bận'))))))
    moLan = 0
    dung('gian mất kết nối ⇒ không gọi sàn', /mất kết nối/.test(await loiCua(() => docBaiDang(spBai([]), { ...kBai, coToken: false }, '1', moBai(itS)))) && moLan === 0)
    const khongKhai: any = await cong('get_package_size').run({ sku: 'DEN' }, { ...ctx, prisma: { ...spGoi, onlineProduct: { findMany: async () => [] }, product: { findFirst: async () => ({ id: 'p', sku: 'DEN', name: 'Đèn' }) } } })
    dung('số đo gói: không gian nào khai ⇒ nhờ người cân, không đưa số', khongKhai.soDo === null && /nhờ người cân/.test(khongKhai.ketLuan) && /không ước lượng/.test(khongKhai.ketLuan), khongKhai)
    // Đang bán dưới giá sàn: AI chạy thử thấy "mỗi lần 10%" nên bỏ cuộc với đúng món đang lỗ ⇒ mọi chỗ báo giá phải nói được nâng thẳng
    dung('đổi giá: công cụ của cả ba sàn đều nói mã dưới giá sàn được nâng thẳng lên giá sàn', ['shopee_update_price', 'lazada_update_price', 'tiktok_update_price'].every(x => /DƯỚI giá sàn/.test(cong(x).description)))
    dung('vượt biên độ khi đang dưới giá sàn: chỉ đúng con số ghi được', /nâng thẳng lên đúng giá sàn 130\.000đ/.test(vuotBienDong(100000, 150000, 0.1, 130000) || '') && !/trong khoảng/.test(vuotBienDong(100000, 150000, 0.1, 130000) || '')
        && /105\.000đ \(giá sàn\)–110\.000đ/.test(vuotBienDong(100000, 150000, 0.1, 105000) || '') && /90\.000đ–110\.000đ\.$/.test(vuotBienDong(100000, 150000, 0.1, 80000) || '') && vuotBienDong(100000, 130000, 0.1, 130000) === null, vuotBienDong(100000, 150000, 0.1, 130000))
    dung('câu nâng lên giá sàn chỉ có khi đang bán dưới sàn', cauNangLenSan(100000, 100000) === null && cauNangLenSan(0, 100000) === null && !!cauNangLenSan(99000, 100000))

    // Tổng quan: đơn chờ giao đã tách rõ ở donCanGiao thì không nhắc lần nữa bằng con số gộp; đọc hỏng phần đó thì phải giữ
    const demBa = (hongDon: boolean): any => new Proxy({}, { get: (_t, m) => ({ findMany: async () => { if (hongDon && m === 'onlineOrder') throw new Error('đứt'); return [] }, findFirst: async () => null, findUnique: async () => null, groupBy: async () => [], aggregate: async () => ({}), count: async () => 3 }) })
    const tq = async (hongDon: boolean): Promise<any> => cong('selling_overview').run({}, { ...ctx, prisma: demBa(hongDon) }), maViec = (x: any) => (x.viecKhac || []).map((v: any) => v.ma)
    datDemTienIch('THU', [])
    const [tq1, tq2] = [await tq(false), await tq(true)]
    dung('tổng quan: không giục xác nhận bằng con số gộp cả đơn đã xác nhận; đọc hỏng đơn thì vẫn còn chỗ nhắc', !!tq1.donCanGiao && maViec(tq1).includes('het-hang') && !maViec(tq1).includes('don-san-cho') && tq2.donCanGiao === null && maViec(tq2).includes('don-san-cho') && /KHÔNG đọc được/.test(tq2.khongDocDuoc), [tq1, tq2])

    const tqLau = async (ds: any[]): Promise<any> => cong('selling_overview').run({}, { ...ctx, prisma: new Proxy({ onlineChannel: pMat.onlineChannel, onlineOrder: { ...demBa(false).x, findMany: async (q: any) => q?.take === 1001 ? khoLau(ds).onlineOrder.findMany(q) : [], count: async () => 0 } } as any, { get: (t, k: string) => t[k] ?? demBa(false)[k] }) })
    const [lauNhieuDon, lauChet] = [await tqLau(Array.from({ length: 1001 }, (_, i) => dl(`N${i}`, -5, 1 + i / 1000, {}, NOW))), await tqLau([dl('CHET', 90, 140, { channelId: 'k9' }, NOW)])]
    dung('tổng quan: quá trần thì ghi «hơn 1000», đơn của gian mất kết nối không tính', lauNhieuDon.donCanGiao?.choXacNhan === 'hơn 1000' && lauChet.donCanGiao?.choXacNhan === 0 && !('chuaXacNhanDaLau' in lauChet.donCanGiao), [lauNhieuDon.donCanGiao, lauChet.donCanGiao])
    const [lauCo, lauMoi, lauKhong] = [await tqLau([lauLz, dl('SPE-LAU', 90, 140, {}, NOW), dl('SPE-MOI', -5, 3, {}, NOW)]), await tqLau([dl('LZ-MOI', null, 5, { ...GIAN_LZ, status: 'pending' }, NOW)]), await tqLau([])]
    dung('tổng quan: đơn để lâu chưa ai xác nhận được gọi tên và đứng đầu việc nên làm; Lazada thì bảo nhờ người', lauCo.donCanGiao?.choXacNhan === 3 && lauCo.donCanGiao.chuaXacNhanDaLau.map((x: string) => x.split(' ')[0]).join() === 'LZ-LAU,SPE-LAU' && /^GẤP — đơn ở chuaXacNhanDaLau.*Lazada Seller Center/.test(lauCo.nenLam[0]), [lauCo.donCanGiao, lauCo.nenLam])
    dung('tổng quan: chỉ có một đơn Lazada mới cũng nhắc có đơn chờ, không báo gấp; hết đơn thì im', lauMoi.donCanGiao?.choXacNhan === 1 && lauMoi.nenLam.some((x: string) => /^Đơn chờ giao/.test(x)) && !lauMoi.nenLam.some((x: string) => /^GẤP/.test(x)) && !('chuaXacNhanDaLau' in lauMoi.donCanGiao)
        && lauKhong.donCanGiao?.choXacNhan === 0 && !lauKhong.nenLam.some((x: string) => /Đơn chờ giao|^GẤP/.test(x)), [lauMoi.donCanGiao, lauMoi.nenLam, lauKhong.nenLam])

    const tqSo: any = await cong('selling_overview').run({}, { ...ctx, prisma: new Proxy({ onlineProduct: { findMany: async () => banTren(12, 8) } } as any, { get: (t, k: string) => t[k] ?? demBa(false)[k] }) })
    dung('tổng quan: sổ kho sai cả loạt thì nói ngay, dặn đừng huỷ đơn vì tồn; sổ ổn thì im', /12\/20 .*Đừng kết luận hết hàng, đừng giữ hay huỷ đơn/.test(tqSo.canhBaoSoKho) && !tq1.canhBaoSoKho && !/sổ kho/.test(tq1.khongDocDuoc || ''), [tqSo.canhBaoSoKho, tq1.khongDocDuoc])

    // Danh mục cũ: tổng quan nói ngay, tìm hàng để đăng thì cảnh báo, đăng Shopee thì dừng (Shopee không chặn hộ tin trùng)
    const gianDm = [{ id: 'k1', name: 'Gian Thử', platform: 'shopee', shopId: '1', status: 'active', accessToken: 'x', tokenExpiresAt: new Date(Date.now() + 3600_000), lastSyncAt: new Date() }]
    const ctxDm = (t: Date | null, hong = false): any => ({ ...ctx, prisma: new Proxy({
        onlineChannel: { findMany: async () => gianDm }, onlineProduct: { ...demBa(false).x, groupBy: hong ? async () => { throw new Error('đứt') } : nhomTin([{ k: 'k1', t }]).groupBy },
        branch: { count: async () => 1, findMany: async () => [{ id: 'b', isMain: true }], findFirst: async () => ({ id: 'b', isMain: true }) },
    } as any, { get: (x, k: string) => x[k] ?? demBa(false)[k] }) })
    const NAY = new Date(), XUA = new Date(Date.now() - 3 * 86400_000)
    datDemTienIch('THU', [])
    const [dmA, dmB, dmC]: any[] = [await cong('selling_overview').run({}, ctxDm(XUA)), await cong('selling_overview').run({}, ctxDm(NAY)), await cong('selling_overview').run({}, ctxDm(NAY, true))]
    dung('tổng quan: danh mục cũ thì nói ngay dù đơn vừa đồng bộ; còn mới thì im; đọc hỏng thì báo là không đọc được', /«Gian Thử»/.test(dmA.canhBaoDanhMuc) && !dmA.canhBaoSoLieu && !('canhBaoDanhMuc' in dmB) && /danh mục hàng/.test(dmC.khongDocDuoc) && !('canhBaoDanhMuc' in dmC), [dmA.canhBaoDanhMuc, dmC.khongDocDuoc])
    const [uvCu, uvMoi]: any[] = [await cong('listing_candidates').run({ kenh: 'k1' }, ctxDm(XUA)), await cong('listing_candidates').run({ kenh: 'k1' }, ctxDm(NAY))]
    dung('tìm hàng để đăng: danh mục cũ ⇒ cảnh báo, vì hàng đã đăng hiện thành chưa có trên gian', /ĐÃ CŨ/.test(uvCu.canhBao) && !('canhBao' in uvMoi), [uvCu, uvMoi])
    datDemTienIch('THU', ['shopee_pilot'])
    const dangThu = (t: Date) => loiCua(() => cong('shopee_create_listing').run({ kenh: 'k1', sku: 'KHONG-CO', category_id: 1, can_nang_gram: 100, chay_thu: true }, ctxDm(t)))
    const [dangCu, dangMoi] = [await dangThu(XUA), await dangThu(NAY)]
    dung('đăng Shopee: danh mục cũ ⇒ chưa đăng, bảo đồng bộ; danh mục mới ⇒ đi tiếp vào công cụ chung', /^Chưa đăng .*sync_channel_orders/.test(dangCu) && !!dangMoi && !/ĐÃ CŨ/.test(dangMoi), [dangCu, dangMoi])

    // Rút nháp: chỉ nháp AI lập
    const khoP: any = khoBoNho(), nhap = (id: string, khoa: string) => ({ id, kind: 'price', title: 'x', risk: 'low', status: 'draft', idempotencyKey: khoa, createdBy: 'x', createdAt: Date.now(), updatedAt: Date.now(), data: {} })
    for (const [id, k] of [['p1', 'ai:price:1'], ['p2', 'cycle:price:1'], ['p3', 'nguoi:1']]) await khoP.taoKeHoach(nhap(id!, k!))
    datDemTienIch('THU', ['shopee_pilot'])
    const ctxP = { ...ctx, khoPilot: khoP }
    const haiGian = [{ id: 'a', name: 'Sống', shopId: '1', status: 'active', accessToken: 'BÍ-MẬT', tokenExpiresAt: new Date(Date.now() + 3600_000) }, { id: 'b', name: 'Chết', shopId: '2', status: 'active', accessToken: 'BÍ-MẬT', tokenExpiresAt: new Date(Date.now() - 9 * 86400_000) }]
    const cg2: any = await cong('shopee_shop_info').run({}, { ...ctx, prisma: new Proxy({ onlineChannel: { findMany: async () => haiGian } } as any, { get: (t, k: string) => t[k] ?? prisma[k] }) })
    dung('danh sách gian Shopee: gian mất kết nối phải nói ra (trạng thái trong Kengi vẫn ghi active), không lộ khoá', /mất kết nối từ/.test(cg2.cacGian[1].canhBao) && !cg2.cacGian[0].canhBao && !/BÍ-MẬT/.test(JSON.stringify(cg2)), cg2)
    const rut = (id: string) => loiCua(() => cong('cancel_pilot_draft').run({ san: 'shopee', plan_id: id }, ctxP))
    dung('rút nháp: nháp của người và của chu kỳ Pilot thì không', /chỉ chủ shop huỷ/.test(await rut('p2')) && /chỉ chủ shop huỷ/.test(await rut('p3')))
    dung('rút nháp: nháp của AI thì được, và không tính là chủ shop chê', await rut('p1') === '' && (await khoP.layKeHoach('p1')).status === 'cancelled' && (await khoP.layKeHoach('p1')).result.tuHuy === true)

    // ─── 6. Cả cửa chạy thật (handler của route, không qua HTTP) ─────────────────────────────────
    const tay = (cua as any).stack.find((l: any) => l.route?.path === '/' && l.route.methods.post).route.stack.at(-1).handle
    const rpc = async (method: string, params: any, khoa?: string): Promise<any> => {
        let j: any
        const res: any = { status: () => res, json: (x: any) => { j = x }, end: () => undefined }
        await tay({ storePrisma: prisma, user: NGUOI, headers: {}, ip: '1.2.3.4', socket: {}, body: { jsonrpc: '2.0', id: 1, method, params }, ...(khoa === undefined ? {} : { apiKeyScopes: khoa, viaApiKey: true, apiKeyTen: 'AI thử' }) }, res)
        return j?.result ?? j?.error
    }
    const chu = (x: any) => String(x?.content?.[0]?.text ?? x?.message ?? '')
    kho = [don('A1')]; goi.length = 0
    const XN = { name: 'confirm_orders', arguments: { don: ['A1'], cach_giao: 'pickup', lam_that: true } }
    dung('khoá chỉ đọc và phiên đăng nhập: không chạy được công cụ ghi', /scope write/.test(chu(await rpc('tools/call', XN, 'read'))) && /scope write/.test(chu(await rpc('tools/call', XN))) && !goi.length)
    tra = () => ({ j: { success: true, data: { externalStatus: 'PROCESSED' } } })
    dung('khoá bán hàng: chạy được, việc ghi tên khoá AI', /LÀM THẬT/.test(chu(await rpc('tools/call', XN, 'ban-hang'))) && goi.length === 1)
    // Ảnh: quá trần thì thu nhỏ CẢ LOẠT, không bỏ ảnh nào; vừa thì để nguyên
    const { createCanvas } = await import('@napi-rs/canvas') as any, nhieu = createCanvas(1280, 720), but = nhieu.getContext('2d'), o = but.createImageData(1280, 720)
    for (let i = 0; i < o.data.length; i++) o.data[i] = i % 4 === 3 ? 255 : (i * 7919 + (i >> 3) * 104729) & 255
    but.putImageData(o, 0, 0)
    const to = (await nhieu.encode('jpeg', 88) as Buffer).toString('base64'), tongAnh = (ds: any[]) => ds.reduce((s, a) => s + (a.data ?? a.b64).length, 0)
    const cuaThu = taoXuLyMcp({ serverInfo: { name: 'thu', version: '1' }, instructions: '', tools: [{ name: 'xem', description: '', inputSchema: { type: 'object' }, run: async (a: any) => new NoiDungCoAnh({ a: 1 }, Array.from({ length: a.so }, (_, i) => ({ nhan: `Giây ${i}`, mime: 'image/jpeg', b64: a.b64 }))) }] })
    const xemAnh = async (so: number, b64: string) => { let j: any; const res: any = { status: () => res, json: (x: any) => { j = x }, end: () => undefined }; await cuaThu({ storePrisma: prisma, user: NGUOI, headers: {}, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'xem', arguments: { so, b64 } } } } as any, res); return j.result.content as any[] }
    const nhieuAnh = await xemAnh(8, to), motAnh = await xemAnh(1, to.slice(0, 1000))
    dung('8 ảnh to: tổng gửi AI dưới trần, đủ 8 ảnh kèm nhãn', tongAnh(Array(8).fill({ b64: to })) > TRAN_TONG_ANH && tongAnh(nhieuAnh.filter(x => x.type === 'image')) <= TRAN_TONG_ANH && nhieuAnh.filter(x => x.type === 'image').length === 8 && nhieuAnh.some(x => x.text === 'Giây 7'), [to.length, tongAnh(nhieuAnh.filter(x => x.type === 'image'))])
    const cuaGio = taoXuLyMcp({ serverInfo: { name: 'thu', version: '1' }, instructions: '', doiKetQua: gioVnTrong, tools: [{ name: 'gio', description: '', inputSchema: { type: 'object' }, run: async (a: any) => a.anh ? new NoiDungCoAnh({ luc: new Date('2027-01-04T20:05:00Z') }, [{ nhan: 'x', mime: 'image/jpeg', b64: 'AAAA' }]) : { luc: '2027-01-04T20:05:00.000Z' } }] })
    const goiGio = async (anh: boolean) => { let j: any; const res: any = { status: () => res, json: (x: any) => { j = x }, end: () => undefined }; await cuaGio({ storePrisma: prisma, user: NGUOI, headers: {}, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gio', arguments: { anh } } } } as any, res); return j.result.content as any[] }
    const coAnh = await goiGio(true)
    dung('cửa bán hàng đổi giờ của MỌI kết quả, kể cả kết quả kèm ảnh', /03:05 05\/01\/2027/.test((await goiGio(false))[0].text) && /03:05 05\/01\/2027/.test(coAnh[0].text) && coAnh.some(x => x.type === 'image') && /doiKetQua: gioVnTrong/.test(nguon('src/routes/mcpBanHang.ts')), coAnh)
    dung('ảnh vừa trần: gửi nguyên, không nén lại', motAnh.find(x => x.type === 'image').data === to.slice(0, 1000))
    datDemTienIch('THU', [])
    const thay = async () => ((await rpc('tools/list', {}, 'ban-hang')).tools as any[])
    let ds = await thay(); dung('chưa bật Pilot nào: ẩn công cụ Pilot, việc thường ngày vẫn đủ', ds.every(x => !cong(x.name).tienIch) && ['confirm_orders', 'dispute_return', 'draft_chat_reply', 'push_channel_stock', 'shopee_flash_sale_create'].every(n => ds.some(x => x.name === n)), ds.length)
    dung('chưa bật Pilot mà gọi thẳng ⇒ từ chối', TOOLS_BAN_HANG.filter(t => t.tienIch).length === 28 && (await Promise.all(TOOLS_BAN_HANG.filter(t => t.tienIch).map(async t => {
        const a = Object.fromEntries(Object.entries((t.inputSchema as any).properties || {}).map(([k, s]: any) => [k, s.enum?.[0] ?? (s.type === 'number' ? 1 : s.type === 'array' ? ['1'] : s.type === 'boolean' ? true : '1')]))
        return /Pilot|quản trị|chưa bật|chưa mở/i.test(await loiCua(() => t.run(a, ctx)))
    }))).every(Boolean))
    datDemTienIch('THU', ['shopee_pilot']); ds = await thay(); dung('bật Shopee Pilot thì chỉ hiện thêm công cụ Shopee', ds.some(x => x.name === 'shopee_update_price') && !ds.some(x => /^(tiktok|lazada)_/.test(x.name)))
    dung('ứng dụng AI biết công cụ nào chỉ đọc, công cụ nào nguy hiểm', ds.every(x => x.annotations.readOnlyHint === !cong(x.name).write && x.annotations.destructiveHint === !!cong(x.name).nguyHiem))
    // Lời dặn / câu mẫu / mô tả nhắc tên công cụ nào thì cửa này phải có công cụ đó
    const mau = (await rpc('prompts/list', {}, 'ban-hang')).prompts as any[], dan = String((await rpc('initialize', {}, 'ban-hang')).instructions)
    const loiMau = await Promise.all(mau.map(async p => chu({ content: [(await rpc('prompts/get', { name: p.name, arguments: Object.fromEntries((p.arguments || []).map((a: any) => [a.name, 'X'])) }, 'ban-hang')).messages[0].content] })))
    const BIET = new Set<string>([...ten, 'shop_id', 'logistics_channel_id']), gom = (s: any): void => { for (const [k, x] of Object.entries(s?.properties || {}) as [string, any][]) { BIET.add(k); (x.enum || x.items?.enum || []).forEach((e: any) => BIET.add(String(e))); gom(x); gom(x.items) } }
    TOOLS_BAN_HANG.forEach(t => gom(t.inputSchema))
    const la = [['lời dặn', dan], ...mau.map((p, i) => [`câu mẫu ${p.name}`, loiMau[i]!]), ...TOOLS_BAN_HANG.map(t => [t.name, `${t.description} ${JSON.stringify(t.inputSchema)}`])]
        .flatMap(([noi, s]) => [...new Set(String(s).match(/\b[a-z]+(?:_[a-z0-9]+)+\b/g) || [])].filter(x => !BIET.has(x)).map(x => `${noi}: ${x}`))
    dung('câu mẫu buổi sáng: danh mục hàng cũ cũng phải đồng bộ trước', /canhBaoDanhMuc thì sync_channel_orders/.test(loiMau[mau.findIndex(p => p.name === 'buoi_sang')]!))
    dung('7 câu mẫu; không chỗ nào nhắc công cụ mà cửa này không có', mau.length === 7 && loiMau.every(x => x.length > 80) && !la.length, la)

    // ─── 7. Câu lỗi ─────────────────────────────────────────────────────────────────────
    const S = { inputSchema: { type: 'object', properties: { ma: { type: 'string', description: 'Mã đơn' }, so: { type: 'number' } }, required: ['ma'] } } as any
    dung('thiếu tham số bắt buộc / truyền object vào chỗ chữ ⇒ câu lỗi nói đúng chỗ', /Thiếu ma: Mã đơn/.test(await loiCua(() => chanSaiKieu(S, {}))) && /ma phải là chữ/.test(await loiCua(() => chanSaiKieu(S, { ma: { a: 1 } }))) && await loiCua(() => chanSaiKieu(S, { ma: 'x', so: '5' })) === '' && await loiCua(() => chanSaiKieu(S, { ma: 5 })) === '')
    dung('mọi công cụ của cửa đều đi qua bước đó', /^Thiếu sku_or_id: SKU/.test(await loiCua(() => cong('get_product').run({}, ctx))) && /^kenh phải là chữ/.test(await loiCua(() => cong('push_channel_stock').run({ kenh: {} }, ctx))) && /^Thiếu kenh/.test(await loiCua(() => cong('channel_promotions').run({}, ctx))) && /^Thiếu san.*shopee, tiktok, lazada/.test(await loiCua(() => cong('list_pilot_drafts').run({}, ctx))) && BAN_HANG_DON_TOOLS.every(x => cong(x.name).run !== x.run))
    const kin = [new TypeError("Cannot read properties of undefined (reading 'x')"), Object.assign(new Error('Unique constraint'), { code: 'P2002' }), new Error('Invalid `prisma.x()` invocation'), new Error('ENOENT: /app/dist/a.js'), new Error('')]
    dung('lỗi ruột máy chủ không đưa ra ngoài, câu của sàn thì giữ', kin.every(e => /phía máy chủ/.test(cauLoiHeThong('x', e)) && !/undefined|constraint|prisma|app\/dist/i.test(cauLoiHeThong('x', e))) && /Shopee từ chối: ngành sai/.test(cauLoiHeThong('x', new Error('Shopee từ chối: ngành sai'))))
    dung('link phiếu dựng từ tên miền công khai, không lặp /api', gocCongKhai('https://api.thu.test/api/') === 'https://api.thu.test' && gocCongKhai('https://api.thu.test') === 'https://api.thu.test')
    dung('không vé nội bộ nào nằm lại sau cả bộ soát', _soVe() === 0, _soVe())

    console.log(hong.length ? `\n❌ HỎNG ${hong.length} — ${dat} đạt\n  ✗ ${hong.join('\n  ✗ ')}` : `✅ Cửa MCP bán hàng: ${TOOLS_BAN_HANG.length} công cụ, ${dat} đạt, 0 hỏng`)
    process.exit(hong.length ? 1 : 0)
}
main().catch(e => { console.error('✗ bộ soát nổ:', e); process.exit(2) })
