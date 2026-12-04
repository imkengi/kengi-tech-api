/* ═══════════════════════════════════════════════════════════════════════════════
 *  BỘ KIỂM «COMBO & QUÀ TẶNG» của Shopee Pilot (lib/comboPilot + lib/shopeeKhuyenMaiApi) — 05/12/2026
 *
 *  Shopee GIẢ hoàn toàn (đối tượng dịch vụ tự dựng, fetch thật bị chặn) — không lời gọi nào ra ngoài. Giá sàn từng món tính bằng
 *  ĐÚNG chuỗi của Pilot (vốn kho + phí đo từ 40 đơn đối soát + biên tối thiểu) ⇒ giá bán của gian giả đặt theo giá sàn.
 *    A. rào lỗ thuần: chuẩn hoá quy tắc (bậc tăng dần, ≤ 3 bậc), giá hiệu lực xấu nhất, soatCombo (mọi bậc, mọi phân loại, mức an
 *       toàn), quà tặng (dư biên, đơn tối thiểu làm tròn 10.000đ), mua kèm, giá mua kèm đề xuất, khung giờ
 *    B. lớp API khuyến mãi: thân lệnh đúng tài liệu, ghi MỘT lần, lỗi rõ / KHÔNG RÕ / chưa gửi, đọc lật trang
 *    C. lập combo bằng giá SỐNG: loại món đang KM / bị khoá / thiếu vốn / lãi mỏng / phân loại lỗ / Shopee không trả; khoá chống
 *       trùng; đọc giá hỏng; đọc lịch KM hỏng (người: cảnh báo, máy: từ chối); phí khai ⇒ feeWarning ⇒ máy không tạo; chưa biết phí
 *    D. thực thi combo: tạo + thêm món, Shopee từ chối một món ⇒ partial, KHÔNG RÕ ⇒ đối soát, chưa đối soát được ⇒ không xoá, combo
 *       rỗng ⇒ xoá, tạo không rõ ⇒ 'uncertain' (không tạo lại), giá tụt lúc thực thi ⇒ bỏ món; khẩn cấp / gian tạm dừng: máy không
 *       ghi, người vẫn ghi; Xem trước không ghi
 *    E. mua kèm / quà tặng: giá kèm đề xuất / dưới sàn / không rẻ hơn, món kèm có phân loại, quà hết hàng / thiếu vốn, đơn tối thiểu
 *       tự tính / thiếu, món chính lãi sát sàn; thực thi đúng loại; món chính bị từ chối ⇒ dọn; món kèm không rõ ⇒ đối soát
 *    F. sửa chương trình Pilot: gỡ món, kết thúc (đang chạy ⇒ end, chưa chạy ⇒ delete, giờ lệch ⇒ cách kia), không rõ ⇒ dừng,
 *       miễn trần ghi / ngày
 *    G. hạ giá một mã đang trong combo Pilot ⇒ chặn (soatGiaMoiVoiCombo + nhánh 'price' của thucThi)
 *    H. chu kỳ: theo dõi (Tự động gỡ / Xem trước nháp / khẩn cấp không ghi), kết thúc khi mọi món lỗ, hết giờ trên Shopee, thiếu vốn
 *       ⇒ cần người, huỷ nháp máy quá 3 ngày, sắp hết hạn; tự lập (Tự động tạo luôn, lượt sau né món đang chạy, Xem trước nháp rồi
 *       Tự động chạy nháp máy, phí chưa tin ⇒ nháp, nháp người mở ⇒ không lập thêm, trần 5 chương trình, người huỷ ⇒ 14 ngày)
 *    I. gợi ý từ giỏ 90 ngày + trạng thái tab (live đánh dấu chương trình của Pilot)
 *    J. nối dây: route + chu kỳ + thực thi
 *  Chạy: npm run check:combo-pilot
 * ═══════════════════════════════════════════════════════════════════════════════ */

import * as fs from 'fs'
import * as path from 'path'
import {
    chuanHoaQuyTac, giaHieuLuc, soatCombo, cauAnToan, soatQuaTang, soatMuaKem, giaMuaKemDeXuat, khungGio,
    lapKeHoachCombo, lapKeHoachSuaCombo, soatGiaMoiVoiCombo, goiYCombo, chuKyCombo, xayTrangThaiCombo, dauVaoTuGoiY,
    TRAN_DEAL_PILOT_MOI_GIAN,
} from '../src/lib/comboPilot'
import * as km from '../src/lib/shopeeKhuyenMaiApi'
import { khoBoNho, thucThi, huyKeHoach, chuanHoaChinhSach, thamSoTinh, keHoachMoi } from '../src/lib/shopeePilot'
import { khoDoiBoNho, datKhanCap, suaGianDoi } from '../src/lib/pilotDoi'
import { docMauPhiTheoNganh, xoaDemPhiTheoNganh } from '../src/lib/shopeeTuQuan'
import { tinhGiaDeXuat, danhGiaGia } from '../src/lib/giaShopee'
import { ToolError } from '../src/lib/mcpTypes'

let loi = 0, dat = 0
const dung = (ten: string, ok: boolean, chiTiet: any = '') => {
    if (ok) dat++; else loi++
    const ct = typeof chiTiet === 'string' ? chiTiet : JSON.stringify(chiTiet)
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && ct ? ' — ' + ct.slice(0, 900) : ''}`)
}
const muc = (s: string) => console.log(`\n── ${s}`)
const loiCua = (f: () => any): any => { try { f(); return null } catch (e) { return e } }
const loiCuaAsync = async (f: () => Promise<any>): Promise<any> => { try { await f(); return null } catch (e) { return e } }
const NGAY = 86400_000, GIO = 3600_000
;(globalThis as any).fetch = async (u: any) => { throw new Error(`bộ kiểm chặn mạng: ${String(u)}`) }

// ─── Cửa hàng giả: một gian Shopee ──────────────────────────────────────────────
const kenh: any[] = [
    { id: 'chA', name: 'Gian A', platform: 'shopee', shopId: '1', accessToken: 'tA', apiKey: '1', apiSecret: 's', commissionRate: 20, tokenExpiresAt: new Date(Date.now() + GIO), createdAt: new Date(1) },
]
const CH = kenh[0]
const hang: Record<string, any> = {}
const listing: any[] = []
let gioHang: any[] = []
let gioHangHong = false
let combosKho: any[] = []
const donDoiSoat = Array.from({ length: 40 }, (_, i) => { const g = 60000 + i * 10000; return { giaBan: g, phi: 0.14 * g + 3000 } })
let donGian: any[] = donDoiSoat
let donNganh: any[] = donDoiSoat.map(d => ({ ...d, nganh: '101' }))
/** tin = 40 đơn đối soát (phí ĐO được, đủ tin); không thì 0 đơn và ô phí kênh = `phiKhai`: 20 = gian đã KHAI phí (người duyệt được,
 *  máy không tự tạo), 6 = mặc định chưa khai ⇒ CHƯA BIẾT PHÍ */
const phiTin = (tin: boolean, phiKhai = 20) => {
    donGian = tin ? donDoiSoat : []; donNganh = tin ? donDoiSoat.map(d => ({ ...d, nganh: '101' })) : []
    for (const c of kenh) c.commissionRate = phiKhai
    xoaDemPhiTheoNganh()
}

const prisma: any = {
    onlineChannel: {
        findMany: async ({ where }: any = {}) => kenh.filter(c => !where?.platform || c.platform === where.platform),
        findFirst: async ({ where }: any = {}) => kenh.find(c => (!where?.id || c.id === where.id) && (!where?.platform || c.platform === where.platform)) || null,
        update: async () => ({}),
    },
    onlineProduct: {
        findMany: async ({ where }: any) => listing.filter(l => l.channelId === where.channelId && (!where.platformProductId?.in || where.platformProductId.in.includes(l.platformProductId))),
        findFirst: async ({ where }: any) => listing.find(l => l.channelId === where.channelId && (!where.platformProductId || l.platformProductId === String(where.platformProductId))) || null,
        update: async ({ where, data }: any) => { const l = listing.find(x => x.id === where.id); if (l) Object.assign(l, data); return l },
    },
    bundle: { findMany: async () => combosKho },
    product: { findFirst: async () => null, findMany: async () => [] },
    skuMapping: { findMany: async () => [], findFirst: async () => null },
    storeSettings: { findFirst: async () => null },
    notification: { create: async ({ data }: any) => data },
    $executeRawUnsafe: async () => 0,
    $queryRawUnsafe: async (sql: string, ...v: any[]) => {
        if (sql.includes('"externalItemId" AS ma')) { if (gioHangHong) throw new Error('Connection terminated unexpectedly'); return gioHang }
        if (sql.includes('AS nganh')) return donNganh
        if (sql.includes('"OnlineOrder" o') && sql.includes('platformFee')) return donGian
        if (sql.includes('FROM "Product"')) {
            const ids: string[] = v[0] || [], skus: string[] = v[1] || []
            return Object.values(hang).filter(h => ids.includes(h.id) || skus.includes(String(h.sku).toLowerCase()))
                .map(h => ({ id: h.id, sku: h.sku, name: h.name, description: '', costPrice: h.costPrice, mergedIntoId: null, mergedRate: 1, nhomHang: h.nhomHang ?? null }))
        }
        return []
    },
}

// ─── Shopee giả: khuyến mãi (bundle / add-on) + giá sống ─────────────────────────
type KieuHong = 'inner-xuly' | 'inner-khong' | 'ro' | 'chuaGui' | 'mang' | 'http500' | 'parse' | 'doc-hong' | 'rong'
interface DealCombo { id: number; name: string; start: number; end: number; rule: any; limit: number; items: Map<number, number> }
interface DealMuaKem {
    id: number; name: string; start: number; end: number; type: number; minSpend?: number; giftNum?: number; limit?: number
    main: Map<number, number>; sub: Map<number, { model_id: number | null; status: number; price: number | null; limit: number | null }>
}
const shop = {
    goi: [] as { api: string; method: string; body?: any; q: Record<string, string>; soLan?: number }[],
    combo: new Map<number, DealCombo>(),
    muaKem: new Map<number, DealMuaKem>(),
    seq: 9000,
    hong: new Map<string, { kieu: KieuHong; lan: number }>(),
    tuChoiMon: new Map<number, string>(),
    tuChoiGo: new Set<number>(),
    song: {} as Record<string, { goc: number; ban?: number; trangThai?: string; models?: { model_id: number; sku: string; name: string; gia: number }[] }>,
    km: {} as Record<string, string>,
    docGiaHong: false, kmHong: false, docGia: 0, docKm: 0,
}
const goiApi = (api: string) => shop.goi.filter(g => g.api === api)
const soGhi = () => shop.goi.filter(g => g.method === 'POST').length
const hong = (api: string, kieu: KieuHong, lan = 1) => shop.hong.set(api, { kieu, lan })

function xuLy(api: string, b: any, q: Record<string, string>): any {
    const now = Date.now()
    const ok = (response: any = {}) => ({ request_id: 'gia', response })
    const sai = (error: string, message: string) => ({ request_id: 'gia', error, message })
    const pha = (s: number, e: number) => (e <= now ? 4 : s > now ? 2 : 3)
    const giay = (ms: number) => Math.floor(ms / 1000)
    const cb = () => shop.combo.get(Number(b?.bundle_deal_id ?? q.bundle_deal_id))
    const mk = () => shop.muaKem.get(Number(b?.add_on_deal_id ?? q.add_on_deal_id))
    switch (api) {
        case 'add_bundle_deal': {
            const id = ++shop.seq
            shop.combo.set(id, {
                id, name: b.name, start: b.start_time * 1000, end: b.end_time * 1000, limit: b.purchase_limit, items: new Map(),
                rule: { rule_type: b.rule_type, min_amount: b.min_amount, fix_price: b.fix_price, discount_percentage: b.discount_percentage, discount_value: b.discount_value, additional_tiers: b.additional_tiers || [] },
            })
            return ok({ bundle_deal_id: id })
        }
        case 'add_bundle_deal_item': {
            const d = cb(); if (!d) return sai('bundle.bundle_deal_not_exist', 'không thấy combo')
            const failed_list: any[] = [], success_list: number[] = []
            for (const it of b.item_list || []) {
                const m = shop.tuChoiMon.get(Number(it.item_id))
                if (m) failed_list.push({ item_id: it.item_id, fail_error: 'bundle.item_invalid', fail_message: m })
                else { d.items.set(Number(it.item_id), 1); success_list.push(Number(it.item_id)) }
            }
            return ok({ failed_list, success_list })
        }
        case 'delete_bundle_deal_item': {
            const d = cb(); if (!d) return sai('bundle.bundle_deal_not_exist', 'không thấy combo')
            const failed_list: any[] = []
            for (const it of b.item_list || []) {
                if (shop.tuChoiGo.has(Number(it.item_id))) failed_list.push({ item_id: it.item_id, fail_error: 'bundle.item_locked', fail_message: 'món đang khoá (giả)' })
                else d.items.delete(Number(it.item_id))
            }
            return ok({ failed_list })
        }
        case 'get_bundle_deal_list': {
            const ts = Number(q.time_status) || 1, trang = Number(q.page_no) || 1, co = Number(q.page_size) || 100
            const ds = [...shop.combo.values()].filter(d => ts === 1 || pha(d.start, d.end) === ts)
            return ok({
                bundle_deal_list: ds.slice((trang - 1) * co, trang * co).map(d => ({ bundle_deal_id: d.id, name: d.name, start_time: giay(d.start), end_time: giay(d.end), bundle_deal_rule: d.rule, purchase_limit: d.limit })),
                more: trang * co < ds.length,
            })
        }
        case 'get_bundle_deal': {
            const d = cb(); if (!d) return sai('bundle.bundle_deal_not_exist', 'không thấy combo')
            return ok({ bundle_deal_id: d.id, name: d.name, start_time: giay(d.start), end_time: giay(d.end), bundle_deal_rule: d.rule, purchase_limit: d.limit })
        }
        case 'get_bundle_deal_item': {
            const d = cb(); if (!d) return sai('bundle.bundle_deal_not_exist', 'không thấy combo')
            return ok({ item_list: [...d.items].map(([item_id, status]) => ({ item_id, status })) })
        }
        case 'end_bundle_deal': {
            const d = cb(); if (!d) return sai('bundle.bundle_deal_not_exist', 'không thấy combo')
            if (!(d.start <= now && now < d.end)) return sai('bundle.bundle_deal_status_invalid', 'chỉ kết thúc được combo đang chạy')
            d.end = now; return ok()
        }
        case 'delete_bundle_deal': {
            const d = cb(); if (!d) return sai('bundle.bundle_deal_not_exist', 'không thấy combo')
            if (d.start <= now) return sai('bundle.bundle_deal_status_invalid', 'chỉ xoá được combo chưa bắt đầu')
            shop.combo.delete(d.id); return ok()
        }
        case 'add_add_on_deal': {
            const id = ++shop.seq
            shop.muaKem.set(id, {
                id, name: b.add_on_deal_name, start: b.start_time * 1000, end: b.end_time * 1000, type: b.promotion_type,
                minSpend: b.purchase_min_spend, giftNum: b.per_gift_num, limit: b.promotion_purchase_limit, main: new Map(), sub: new Map(),
            })
            return ok({ add_on_deal_id: id })
        }
        case 'add_add_on_deal_main_item': {
            const d = mk(); if (!d) return sai('add_on_deal.not_exist', 'không thấy chương trình')
            for (const it of b.main_item_list || []) d.main.set(Number(it.item_id), 1)
            return ok({ add_on_deal_id: d.id, main_item_list: (b.main_item_list || []).map((x: any) => ({ item_id: x.item_id, status: 1 })) })
        }
        case 'add_add_on_deal_sub_item': {
            const d = mk(); if (!d) return sai('add_on_deal.not_exist', 'không thấy chương trình')
            const sub_item_list: any[] = []
            for (const it of b.sub_item_list || []) {
                const m = shop.tuChoiMon.get(Number(it.item_id))
                if (m) sub_item_list.push({ item_id: it.item_id, model_id: it.model_id || 0, fail_error: 'add_on_deal.sub_item_invalid', fail_message: m })
                else d.sub.set(Number(it.item_id), { model_id: it.model_id ?? null, status: 1, price: it.sub_item_input_price ?? null, limit: it.sub_item_limit ?? null })
            }
            return ok({ add_on_deal_id: d.id, sub_item_list })
        }
        case 'delete_add_on_deal_sub_item': {
            const d = mk(); if (!d) return sai('add_on_deal.not_exist', 'không thấy chương trình')
            const sub_item_list: any[] = []
            for (const it of b.sub_item_list || []) {
                if (shop.tuChoiGo.has(Number(it.item_id))) sub_item_list.push({ item_id: it.item_id, fail_error: 'x', fail_message: 'không gỡ được (giả)' })
                else d.sub.delete(Number(it.item_id))
            }
            return ok({ sub_item_list })
        }
        case 'get_add_on_deal_list': {
            const st = ({ upcoming: 2, ongoing: 3, expired: 4 } as Record<string, number>)[String(q.promotion_status)] || 1
            const trang = Number(q.page_no) || 1, co = Number(q.page_size) || 100
            const ds = [...shop.muaKem.values()].filter(d => st === 1 || pha(d.start, d.end) === st)
            return ok({
                add_on_deal_list: ds.slice((trang - 1) * co, trang * co).map(d => ({
                    add_on_deal_id: d.id, add_on_deal_name: d.name, start_time: giay(d.start), end_time: giay(d.end), promotion_type: d.type,
                    purchase_min_spend: d.minSpend, per_gift_num: d.giftNum, promotion_purchase_limit: d.limit, source: 1,
                })),
                more: trang * co < ds.length,
            })
        }
        case 'get_add_on_deal_main_item': {
            const d = mk(); if (!d) return sai('add_on_deal.not_exist', 'không thấy chương trình')
            return ok({ main_item_list: [...d.main].map(([item_id, status]) => ({ item_id, status })) })
        }
        case 'get_add_on_deal_sub_item': {
            const d = mk(); if (!d) return sai('add_on_deal.not_exist', 'không thấy chương trình')
            return ok({ sub_item_list: [...d.sub].map(([item_id, s]) => ({ item_id, model_id: s.model_id || 0, status: s.status, price: { promo_input_price: s.price, promo_price: s.price }, sub_item_limit: s.limit })) })
        }
        case 'end_add_on_deal': {
            const d = mk(); if (!d) return sai('add_on_deal.not_exist', 'không thấy chương trình')
            if (!(d.start <= now && now < d.end)) return sai('add_on_deal.status_invalid', 'chỉ kết thúc được chương trình đang chạy')
            d.end = now; return ok()
        }
        case 'delete_add_on_deal': {
            const d = mk(); if (!d) return sai('add_on_deal.not_exist', 'không thấy chương trình')
            if (d.start <= now) return sai('add_on_deal.status_invalid', 'chỉ xoá được chương trình chưa bắt đầu')
            shop.muaKem.delete(d.id); return ok()
        }
    }
    return sai('error_not_found', `API giả chưa có: ${api}`)
}

const svc: any = {
    credentials: { shopId: '1', accessToken: 'tA' },
    apiUrl: (p: string) => `https://shopee.gia${p}?partner_id=1&timestamp=1&sign=gia`,
    shopeeFetch: async (url: string, method: 'GET' | 'POST', body?: any, soLan?: number) => {
        const u = new URL(url)
        const api = u.pathname.replace(/^\/api\/v2\/[a-z_]+\//, '')
        const q = Object.fromEntries(u.searchParams.entries())
        shop.goi.push({ api, method, body: body === undefined ? undefined : JSON.parse(JSON.stringify(body)), q, soLan })
        const h = shop.hong.get(api)
        let kieu: KieuHong | null = null
        if (h && h.lan > 0) { h.lan--; kieu = h.kieu }
        if (kieu === 'chuaGui') throw Object.assign(new Error('Máy trung chuyển đang ngắt mạch'), { chuaGui: true })
        if (kieu === 'mang') throw new Error('socket hang up')
        if (kieu === 'ro') return { status: 200, _data: { error: 'error_param', message: 'tham số sai (giả)' } }
        if (kieu === 'inner-khong') return { status: 200, _data: { error: 'error_inner', message: 'system error (giả)' } }
        if (kieu === 'http500') return { status: 502, _data: { error: '', message: 'bad gateway' } }
        if (kieu === 'parse') return { status: 200, _parseHong: true }
        if (kieu === 'doc-hong') return { status: 200, _data: { error: 'error_server', message: 'Shopee bận (giả)' } }
        if (kieu === 'rong') return { status: 200, _data: { request_id: 'gia', response: {} } }
        const r = xuLy(api, body, q)
        if (kieu === 'inner-xuly') return { status: 200, _data: { error: 'error_inner', message: 'timeout sau khi đã xử lý (giả)' } }
        return { status: 200, _data: r }
    },
    parseResponse: async (res: any) => { if (res._parseHong) throw new SyntaxError('Unexpected token < in JSON at position 0'); return res._data },
    getItemBaseInfo: async (ids: number[]) => {
        shop.docGia++
        if (shop.docGiaHong) throw new Error('Shopee get_item_base_info: error_server - Shopee đang bận (giả)')
        return ids.map(id => {
            const s = shop.song[String(id)]
            if (!s) return null
            return { item_id: id, item_status: s.trangThai || 'NORMAL', category_id: 101, has_model: !!s.models, ...(s.models ? {} : { price_info: [{ original_price: s.goc, current_price: s.ban ?? s.goc }] }) }
        }).filter(Boolean)
    },
    getItemPromotion: async (ids: number[]) => {
        shop.docKm++
        if (shop.kmHong) throw new Error('Shopee get_item_promotion: error_server - bận (giả)')
        return ids.filter(id => shop.km[String(id)]).map(id => ({ item_id: id, promotion: [{ promotion_type: 'Discount', promotion_staging: shop.km[String(id)] }] }))
    },
    getModelList: async (id: number) => (shop.song[String(id)]?.models || []).map(m => ({ model_id: m.model_id, sku: m.sku, name: m.name, giaHienTai: m.gia })),
}

// ─── Hàng hoá của gian giả (giá bán đặt theo giá sàn tính bằng chuỗi của Pilot) ──
const pol0 = chuanHoaChinhSach({})
let mau: any
const san = (von: number) => tinhGiaDeXuat(thamSoTinh(pol0, von, mau)).giaSan
const len = (n: number) => Math.ceil(n / 1000 - 1e-9) * 1000
const len10 = (n: number) => Math.ceil(n / 10000 - 1e-9) * 10000
const VON: Record<string, number> = {
    'AO-A': 50_000, 'AO-B': 60_000, QUAN: 80_000, MU: 30_000, TUI: 30_000, VI: 0, 'AOPL-S': 40_000, 'AOPL-L': 70_000,
    MOC: 10_000, TAT: 15_000, QUAHET: 8_000, GIAY: 100_000,
}
const NHOM: Record<string, string> = { 'AO-A': 'Áo', 'AO-B': 'Áo' }
interface DinhNghia { item: string; sku: string; ten: string; gia: () => number; them?: any; trangThai?: string; models?: () => { model_id: number; sku: string; name: string; gia: number }[] }
const DS: DinhNghia[] = [
    { item: '1001', sku: 'AO-A', ten: 'Áo thun A', gia: () => len(san(50_000) / 0.80) },          // dư 20%
    { item: '1002', sku: 'AO-B', ten: 'Áo thun B', gia: () => len(san(60_000) / 0.85) },          // dư 15%
    { item: '1003', sku: 'QUAN', ten: 'Quần lãi mỏng', gia: () => len(san(80_000) / 0.95) },      // dư ~5%
    { item: '1004', sku: 'MU', ten: 'Mũ đang giảm giá', gia: () => len(san(30_000) / 0.7) },
    { item: '1005', sku: 'TUI', ten: 'Túi bị khoá', gia: () => len(san(30_000) / 0.7), them: { status: 'BANNED' }, trangThai: 'BANNED' },
    { item: '1006', sku: 'VI', ten: 'Ví chưa giá vốn', gia: () => 90_000 },
    {
        item: '1007', sku: 'AOPL', ten: 'Áo phân loại', gia: () => len(san(40_000) / 0.7),
        models: () => [
            { model_id: 70071, sku: 'AOPL-S', name: 'Size S', gia: len(san(40_000) / 0.7) },
            { model_id: 70072, sku: 'AOPL-L', name: 'Size L', gia: len(san(70_000) / 0.95) },
        ],
    },
    { item: '1008', sku: 'MOC', ten: 'Móc khoá', gia: () => 39_000, them: { stock: 50 } },
    { item: '1009', sku: 'TAT', ten: 'Tất cổ ngắn', gia: () => len(san(15_000) / 0.7) },
    { item: '1010', sku: 'QUAHET', ten: 'Quà hết hàng', gia: () => 30_000, them: { stock: 0 } },
    { item: '1011', sku: 'GIAY', ten: 'Giày sát sàn', gia: () => san(100_000) - 2000 },
]
const GIA: Record<string, number> = {}
const GIO_HANG = [
    { don: 'd1', ma: '1001', sl: 1, tong: 150_000 }, { don: 'd1', ma: '1009', sl: 1, tong: 150_000 },
    { don: 'd2', ma: '1001', sl: 1, tong: 160_000 }, { don: 'd2', ma: '1009', sl: 1, tong: 160_000 },
    { don: 'd3', ma: '1001', sl: 1, tong: 170_000 }, { don: 'd3', ma: '1009', sl: 2, tong: 170_000 },
    { don: 'd4', ma: '1002', sl: 2, tong: 200_000 },
    { don: 'd5', ma: '1002', sl: 2, tong: 210_000 },
    { don: 'd6', ma: '1003', sl: 1, tong: 120_000 },
]

async function dungCuaHang() {
    phiTin(true)
    mau = (await docMauPhiTheoNganh(prisma, CH)).chon('101')
    for (const [sku, von] of Object.entries(VON)) hang[sku] = { id: `p-${sku}`, sku, name: `Hàng ${sku}`, costPrice: von, nhomHang: NHOM[sku] ?? null }
    for (const d of DS) {
        GIA[d.item] = d.gia()
        listing.push({
            id: `l-${d.item}`, channelId: 'chA', platform: 'shopee', platformProductId: d.item, name: d.ten, sku: d.sku, price: GIA[d.item], stock: 20,
            status: 'NORMAL', localProductId: hang[d.sku]?.id ?? null, categoryId: '101', ...(d.them || {}),
        })
    }
    gioHang = GIO_HANG
    combosKho = [
        { id: 'b1', name: 'Combo 2 áo A', items: JSON.stringify([{ productId: 'p-AO-A', quantity: 2 }]), bundlePrice: Math.round((2 * GIA['1001'] * 0.9) / 1000) * 1000, originalTotal: 2 * GIA['1001'], active: true, validUntil: null },
        { id: 'b2', name: 'Combo lỗ', items: JSON.stringify([{ productId: 'p-AO-B', quantity: 2 }]), bundlePrice: Math.round((2 * san(60_000) * 0.8) / 1000) * 1000, active: true, validUntil: null },
        { id: 'b3', name: 'Combo hàng ngoài gian', items: JSON.stringify([{ productId: 'p-KHONG-CO', quantity: 2 }]), bundlePrice: 100_000, active: true, validUntil: null },
    ]
}

function datLaiShop() {
    shop.goi.length = 0; shop.combo.clear(); shop.muaKem.clear(); shop.hong.clear(); shop.tuChoiMon.clear(); shop.tuChoiGo.clear()
    shop.docGiaHong = false; shop.kmHong = false; shop.docGia = 0; shop.docKm = 0
    shop.km = { '1004': 'ongoing' }
    shop.song = {}
    for (const d of DS) shop.song[d.item] = { goc: GIA[d.item], ...(d.trangThai ? { trangThai: d.trangThai } : {}), ...(d.models ? { models: d.models() } : {}) }
    for (const [sku, von] of Object.entries(VON)) hang[sku].costPrice = von
    gioHangHong = false
}

type MoiTruong = { kho: ReturnType<typeof khoBoNho>; doi: ReturnType<typeof khoDoiBoNho>; ctx: any; cfg: () => Promise<any> }
async function moi(o: { cheDo?: 'auto' | 'preview'; tuLap?: boolean; enabled?: boolean; maxWritesPerDay?: number; maxComboDays?: number } = {}): Promise<MoiTruong> {
    datLaiShop()
    const kho = khoBoNho()
    const doi = khoDoiBoNho()
    await kho.luuCauHinh({
        channelId: 'chA', executionMode: o.cheDo || 'auto',
        policy: chuanHoaChinhSach({
            ...(o.maxWritesPerDay ? { maxWritesPerDay: o.maxWritesPerDay } : {}), ...(o.maxComboDays ? { maxComboDays: o.maxComboDays } : {}),
            automation: { combo: { enabled: o.enabled !== false, tuLap: !!o.tuLap } },
        }),
        updatedAt: Date.now(), profiles: [], schedule: { enabled: false, intervalMinutes: 180 }, nextRunAt: null, lastRunAt: null, lastResult: null,
    } as any)
    const ctx: any = { prisma, kho, doi, nguoi: 'chu@test', _dichVu: new Map([['chA', Promise.resolve(svc)]]) }
    return { kho, doi, ctx, cfg: async () => (await kho.docCauHinh())! }
}
async function datCheDo(m: MoiTruong, cheDo: 'auto' | 'preview', them: any = {}) {
    const c = await m.cfg()
    await m.kho.luuCauHinh({ ...c, executionMode: cheDo, policy: chuanHoaChinhSach({ ...c.policy, ...them }) })
}
const Q10 = { loai: 'phan-tram', soMon: 2, phanTram: 10 }
async function taoComboThat(m: MoiTruong, mon: string[] = ['1001', '1002'], quyTac: any = Q10) {
    const k = await lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac, mon })
    const r = await thucThi(m.ctx, k.id)
    return { k, r }
}
/** Chương trình đã bắt đầu `truoc` ms trước — cả trên Shopee giả lẫn trong kết quả kế hoạch. */
function choChay(m: MoiTruong, planId: string, truoc = GIO) {
    const k: any = m.kho._keHoach.find(x => x.id === planId)
    const id = Number(k.result.dealId), luc = Date.now() - truoc
    const d: any = shop.combo.get(id) || shop.muaKem.get(id)
    if (d) d.start = luc
    k.result.batDau = luc; k.data.batDau = luc
}
const chuKy = async (m: MoiTruong, tuDong: boolean) => chuKyCombo(m.ctx, { cfg: await m.cfg(), ch: CH, tuDong, svc })
const dv = (itemId: string, gia: number, sanG: number, them: any = {}) => ({ itemId, modelId: null, ten: `Món ${itemId}`, gia, san: sanG, giaVon: Math.round(sanG * 0.7), bienXau: 0.2, bienToiThieu: 0.05, ...them })

async function main() {
    await dungCuaHang()

    // ═══ A. Rào lỗ thuần ═══════════════════════════════════════════════════════
    muc('A. Rào lỗ thuần')
    let e: any = loiCua(() => chuanHoaQuyTac({ loai: 'abc', soMon: 2, phanTram: 10 }))
    dung('A1 kiểu combo lạ ⇒ ToolError nói rõ', e instanceof ToolError && /Kiểu combo/.test(e.message), e?.message)
    e = loiCua(() => chuanHoaQuyTac({ loai: 'phan-tram', soMon: 1, phanTram: 10 }))
    dung('A2 combo 1 món ⇒ ToolError', e instanceof ToolError && /số món phải từ 2/.test(e.message), e?.message)
    e = loiCua(() => chuanHoaQuyTac({ loai: 'phan-tram', soMon: 2, phanTram: 100 }))
    dung('A3 giảm 100% ⇒ ToolError', e instanceof ToolError && /1% đến 99%/.test(e.message), e?.message)
    const q3 = chuanHoaQuyTac({ loai: 'phan-tram', soMon: 2, phanTram: 5, bacThem: [{ soMon: 3, phanTram: 8 }, { soMon: 5, phanTram: 12 }] })
    dung('A4 ba bậc tăng dần ⇒ giữ đủ 3 bậc', q3.soMon === 2 && q3.phanTram === 5 && q3.bacThem?.length === 2 && q3.bacThem[1].phanTram === 12, q3)
    e = loiCua(() => chuanHoaQuyTac({ loai: 'phan-tram', soMon: 2, phanTram: 5, bacThem: [{ soMon: 3, phanTram: 8 }, { soMon: 4, phanTram: 9 }, { soMon: 5, phanTram: 10 }] }))
    dung('A5 bốn bậc ⇒ ToolError (Shopee tối đa 3)', e instanceof ToolError && /tối đa 3 bậc/.test(e.message), e?.message)
    e = loiCua(() => chuanHoaQuyTac({ loai: 'phan-tram', soMon: 3, phanTram: 5, bacThem: [{ soMon: 2, phanTram: 8 }] }))
    dung('A6 bậc thêm ít món hơn ⇒ ToolError', e instanceof ToolError && /nhiều món hơn/.test(e.message), e?.message)
    e = loiCua(() => chuanHoaQuyTac({ loai: 'phan-tram', soMon: 2, phanTram: 8, bacThem: [{ soMon: 3, phanTram: 8 }] }))
    dung('A7 bậc thêm không giảm sâu hơn ⇒ ToolError', e instanceof ToolError && /sâu hơn/.test(e.message), e?.message)
    e = loiCua(() => chuanHoaQuyTac({ loai: 'dong-gia', soMon: 2, giaCombo: 100_000, bacThem: [{ soMon: 3, giaCombo: 160_000 }] }))
    dung('A8 đồng giá: bậc thêm đắt hơn mỗi món ⇒ ToolError', e instanceof ToolError && /rẻ hơn mỗi món/.test(e.message), e?.message)
    e = loiCua(() => chuanHoaQuyTac({ loai: 'giam-tien', soMon: 2, giamTien: 20_000, bacThem: [{ soMon: 3, giamTien: 20_000 }] }))
    dung('A9 giảm tiền: bậc thêm không giảm nhiều hơn ⇒ ToolError', e instanceof ToolError && /nhiều tiền hơn/.test(e.message), e?.message)
    const qd = chuanHoaQuyTac({ loai: 'dong-gia', soMon: '2', giaCombo: '99999.6' })
    dung('A10 số dạng chuỗi ⇒ chuẩn hoá (làm tròn đồng)', qd.soMon === 2 && qd.giaCombo === 100_000 && !('bacThem' in qd), qd)

    dung('A11 giá hiệu lực: giảm 10% của 100.000đ = 90.000đ', giaHieuLuc({ loai: 'phan-tram', soMon: 2, phanTram: 10 }, { soMon: 2, phanTram: 10 }, { gia: 100_000 }) === 90_000)
    dung('A12 giá hiệu lực: mua 3 chỉ 240.000đ = 80.000đ/món bất kể giá', giaHieuLuc({ loai: 'dong-gia', soMon: 3, giaCombo: 240_000 }, { soMon: 3, giaCombo: 240_000 }, { gia: 500_000 }) === 80_000)
    dung('A13 giá hiệu lực: mua 2 giảm 30.000đ ⇒ mỗi món gánh 15.000đ', giaHieuLuc({ loai: 'giam-tien', soMon: 2, giamTien: 30_000 }, { soMon: 2, giamTien: 30_000 }, { gia: 100_000 }) === 85_000)

    const hai = [dv('1', 100_000, 90_000), dv('2', 200_000, 150_000)]
    let s = soatCombo({ loai: 'phan-tram', soMon: 2, phanTram: 10 }, hai)
    dung('A14 giảm đúng ngưỡng (90.000đ = giá sàn) ⇒ đạt, mức an toàn 10%', s.hopLe && !s.vuot.length && s.anToan?.phanTramMax === 10, s)
    s = soatCombo({ loai: 'phan-tram', soMon: 2, phanTram: 11 }, hai)
    dung('A15 giảm 11% ⇒ món 1 dưới sàn, nói rõ giá còn / giá sàn', !s.hopLe && s.vuot.length === 1 && s.vuot[0].itemId === '1' && /dưới giá sàn 90\.000đ/.test(s.vuot[0].lyDo), s)
    s = soatCombo({ loai: 'phan-tram', soMon: 2, phanTram: 5, bacThem: [{ soMon: 3, phanTram: 20 }] }, hai)
    dung('A16 bậc 1 đạt nhưng bậc 2 sâu hơn trượt ⇒ trượt (soát MỌI bậc)', !s.hopLe && s.vuot.map(v => v.itemId).join() === '1' && /mua 3 giảm 20%/.test(s.vuot[0].lyDo), s)
    s = soatCombo({ loai: 'phan-tram', soMon: 2, phanTram: 10 }, [dv('7', 100_000, 50_000, { modelId: 'S' }), dv('7', 100_000, 95_000, { modelId: 'L' }), dv('8', 100_000, 50_000)])
    dung('A17 một phân loại dưới sàn ⇒ trượt CẢ mặt hàng (combo áp cả mặt hàng)', !s.hopLe && s.vuot.length === 1 && s.vuot[0].itemId === '7', s)
    s = soatCombo({ loai: 'dong-gia', soMon: 2, giaCombo: 299_000 }, hai)
    dung('A18 đồng giá 299.000đ cho 2 món ⇒ món sàn 150.000đ trượt; giá combo tối thiểu 300.000đ', !s.hopLe && s.vuot.map(v => v.itemId).join() === '2' && s.anToan?.giaComboMin === 300_000, s)
    s = soatCombo({ loai: 'dong-gia', soMon: 2, giaCombo: 300_000 }, hai)
    dung('A19 đồng giá 300.000đ ⇒ đạt + cảnh báo không rẻ hơn mua lẻ 2 món rẻ nhất', s.hopLe && s.canhBao.some(c => /không rẻ hơn mua lẻ/.test(c)), s)
    s = soatCombo({ loai: 'giam-tien', soMon: 2, giamTien: 20_000 }, hai)
    const s2 = soatCombo({ loai: 'giam-tien', soMon: 2, giamTien: 21_000 }, hai)
    dung('A20 giảm tiền: 20.000đ đạt (= 2 × dư nhỏ nhất), 21.000đ trượt', s.hopLe && s.anToan?.giamTienMax === 20_000 && !s2.hopLe && s2.vuot[0]?.itemId === '1', { s, s2 })
    s = soatCombo({ loai: 'phan-tram', soMon: 2, phanTram: 2 }, hai)
    dung('A21 giảm 2% ⇒ đạt kèm cảnh báo "khá nhẹ"', s.hopLe && s.canhBao.some(c => /khá nhẹ/.test(c)), s)
    s = soatCombo({ loai: 'phan-tram', soMon: 2, phanTram: 10 }, [])
    dung('A22 không đơn vị nào ⇒ không hợp lệ, không có mức an toàn', !s.hopLe && s.anToan === null)
    dung('A23 câu mức an toàn khi hết chỗ giảm', /không còn chỗ giảm/.test(cauAnToan({ loai: 'phan-tram', soMon: 2, phanTram: 5 }, { phanTramMax: 0, giaComboMin: 0, giamTienMax: 0 })))

    const chinh = [dv('1', 100_000, 80_000, { bienXau: 0.25 }), dv('2', 150_000, 100_000, { bienXau: 0.15 })]
    let r: any = soatQuaTang({ monChinh: chinh, qua: [{ ten: 'Quà', giaVon: 12_000 }], soQua: 1, chiToiThieu: 0 })
    dung('A24 quà 12.000đ, món yếu dư 10% ⇒ cần đơn từ 120.000đ (làm tròn 10.000đ), nêu món yếu', !r.hopLe && r.chiToiThieuCan === 120_000 && r.monYeu === 'Món 2', r)
    r = soatQuaTang({ monChinh: chinh, qua: [{ ten: 'Quà', giaVon: 12_000 }], soQua: 1, chiToiThieu: 120_000 })
    dung('A25 đơn tối thiểu đủ ⇒ hợp lệ', r.hopLe && r.lyDo === null, r)
    r = soatQuaTang({ monChinh: chinh, qua: [{ ten: 'Quà', giaVon: 12_000 }], soQua: 2, chiToiThieu: 120_000 })
    dung('A26 tặng 2 quà ⇒ cần gấp đôi (240.000đ)', !r.hopLe && r.chiToiThieuCan === 240_000, r)
    r = soatQuaTang({ monChinh: [dv('3', 100_000, 95_000, { bienXau: 0.054 })], qua: [{ ten: 'Quà', giaVon: 5_000 }], soQua: 1, chiToiThieu: 10_000_000 })
    dung('A27 món chính chỉ dư 0,4% ⇒ không gánh quà dù đơn tối thiểu cao', !r.hopLe && r.chiToiThieuCan === null && /không gánh được quà/.test(r.lyDo), r)
    r = soatQuaTang({ monChinh: chinh, qua: [{ ten: 'Quà', giaVon: 0 }], soQua: 1, chiToiThieu: 500_000 })
    dung('A28 quà thiếu giá vốn ⇒ từ chối', !r.hopLe && /thiếu giá vốn/.test(r.lyDo), r)
    r = soatQuaTang({ monChinh: [], qua: [{ ten: 'Quà', giaVon: 5_000 }], soQua: 1, chiToiThieu: 500_000 })
    dung('A29 không món chính ⇒ từ chối', !r.hopLe && /Chưa có món chính/.test(r.lyDo), r)

    const kem = { ten: 'Kèm', gia: 100_000, san: 70_000 }
    dung('A30 mua kèm 85.000đ (sàn 70.000đ, bán 100.000đ) ⇒ được', soatMuaKem(kem, 85_000) === null)
    dung('A31 mua kèm dưới giá sàn ⇒ từ chối', /dưới giá sàn/.test(String(soatMuaKem(kem, 69_000))))
    dung('A32 mua kèm không rẻ hơn giá đang bán ⇒ từ chối', /không rẻ hơn/.test(String(soatMuaKem(kem, 100_000))))
    dung('A33 mua kèm 0đ ⇒ từ chối', /không hợp lệ/.test(String(soatMuaKem(kem, 0))))
    dung('A34 giá kèm đề xuất = giảm ~15% (85.000đ)', giaMuaKemDeXuat({ gia: 100_000, san: 70_000 }, 1000) === 85_000)
    dung('A35 giá kèm đề xuất không dưới sàn (sàn 90.500đ ⇒ 91.000đ)', giaMuaKemDeXuat({ gia: 100_000, san: 90_500 }, 1000) === 91_000)
    dung('A36 hết chỗ giảm ⇒ không đề xuất', giaMuaKemDeXuat({ gia: 100_000, san: 100_000 }, 1000) === null)

    const t0 = Date.UTC(2026, 11, 5, 3, 2, 0)
    let kg = khungGio('combo', null, null, { maxComboDays: 30 }, t0)
    dung('A37 khung mặc định: bắt đầu sau 2 giờ (tròn 5 phút), dài 14 ngày', kg.batDau === Math.ceil((t0 + 2 * GIO) / 300_000) * 300_000 && kg.ketThuc - kg.batDau === 14 * NGAY, kg)
    kg = khungGio('combo', null, null, { maxComboDays: 7 }, t0)
    dung('A38 trần chính sách 7 ngày ⇒ mặc định dài 7 ngày', kg.ketThuc - kg.batDau === 7 * NGAY, kg)
    kg = khungGio('combo', t0 + 60_000, null, { maxComboDays: 30 }, t0)
    const kg2 = khungGio('mua-kem', t0 + 60_000, null, { maxComboDays: 30 }, t0)
    dung('A39 bắt đầu quá sớm ⇒ dời: combo ≥ 10 phút, mua kèm / quà ≥ 65 phút (Shopee đòi ≥ 1 giờ)', kg.batDau >= t0 + 10 * 60_000 && kg2.batDau >= t0 + 65 * 60_000 && kg2.batDau < t0 + 75 * 60_000, { kg, kg2 })
    e = loiCua(() => khungGio('combo', t0 + 3 * GIO, t0 + 3 * GIO + 30 * 60_000, { maxComboDays: 30 }, t0))
    dung('A40 chương trình 30 phút ⇒ ToolError (≥ 1 giờ)', e instanceof ToolError && /ít nhất 1 giờ/.test(e.message), e?.message)
    e = loiCua(() => khungGio('combo', null, t0 + 40 * NGAY, { maxComboDays: 30 }, t0))
    dung('A41 dài quá trần chính sách ⇒ ToolError chỉ chỗ nâng', e instanceof ToolError && /dài quá 30 ngày/.test(e.message), e?.message)

    // ═══ B. Lớp API khuyến mãi ═══════════════════════════════════════════════════
    muc('B. Lớp API khuyến mãi Shopee')
    datLaiShop()
    const bd = Date.now() + 2 * GIO, kt = bd + 3 * NGAY
    const idB = await km.taoCombo(svc, { ten: 'Combo tên rất dài vượt quá hai mươi lăm ký tự', batDau: bd, ketThuc: kt, quyTac: { loai: 'phan-tram', soMon: 2, phanTram: 5, bacThem: [{ soMon: 3, phanTram: 8 }] }, gioiHanMua: 3 })
    let g: any = goiApi('add_bundle_deal')[0]
    dung('B1 tạo combo %: POST MỘT lần, rule_type 2, min_amount, discount_percentage, bậc thêm, tên ≤ 25, giờ tính giây',
        idB > 0 && g.method === 'POST' && g.soLan === 1 && g.body.rule_type === 2 && g.body.min_amount === 2 && g.body.discount_percentage === 5
        && g.body.additional_tiers?.[0]?.discount_percentage === 8 && g.body.additional_tiers?.[0]?.min_amount === 3 && g.body.name.length === 25
        && g.body.start_time === Math.floor(bd / 1000) && g.body.end_time === Math.floor(kt / 1000) && g.body.purchase_limit === 3, g)
    await km.taoCombo(svc, { ten: 'Đồng giá', batDau: bd, ketThuc: kt, quyTac: { loai: 'dong-gia', soMon: 2, giaCombo: 199_000 }, gioiHanMua: 0 })
    await km.taoCombo(svc, { ten: 'Giảm tiền', batDau: bd, ketThuc: kt, quyTac: { loai: 'giam-tien', soMon: 3, giamTien: 30_000 }, gioiHanMua: 2 })
    const [, gDong, gTien] = goiApi('add_bundle_deal')
    dung('B2 đồng giá ⇒ rule_type 1 + fix_price; giảm tiền ⇒ rule_type 3 + discount_value; giới hạn mua ≥ 1',
        gDong.body.rule_type === 1 && gDong.body.fix_price === 199_000 && gDong.body.purchase_limit === 1 && !('discount_percentage' in gDong.body)
        && gTien.body.rule_type === 3 && gTien.body.discount_value === 30_000 && gTien.body.min_amount === 3, { gDong, gTien })
    const loiTao = async (kieu: KieuHong) => {
        datLaiShop(); hong('add_bundle_deal', kieu)
        return loiCuaAsync(() => km.taoCombo(svc, { ten: 'X', batDau: bd, ketThuc: kt, quyTac: { loai: 'phan-tram', soMon: 2, phanTram: 5 }, gioiHanMua: 1 }))
    }
    e = await loiTao('chuaGui')
    dung('B3 ngắt mạch TRƯỚC khi gửi ⇒ lỗi rõ "chưa gửi" (không phải không rõ)', e && !km.laKhongRoKm(e) && /chưa gửi/.test(e.message), e?.message)
    e = await loiTao('mang')
    dung('B4 lỗi mạng sau khi gửi ⇒ KHÔNG RÕ', km.laKhongRoKm(e) && /KHÔNG RÕ Shopee đã nhận add_bundle_deal/.test(e.message), e?.message)
    e = await loiTao('parse')
    dung('B5 phản hồi không đọc được ⇒ KHÔNG RÕ', km.laKhongRoKm(e), e?.message)
    e = await loiTao('http500')
    dung('B6 HTTP 5xx ⇒ KHÔNG RÕ', km.laKhongRoKm(e) && /HTTP 502/.test(e.message), e?.message)
    e = await loiTao('inner-khong')
    dung('B7 error_inner ⇒ KHÔNG RÕ', km.laKhongRoKm(e), e?.message)
    e = await loiTao('ro')
    dung('B8 Shopee từ chối RÕ ⇒ lỗi thường kèm mã + lời Shopee', e && !km.laKhongRoKm(e) && e.message === 'Shopee add_bundle_deal: error_param - tham số sai (giả)', e?.message)
    e = await loiTao('rong')
    dung('B9 thành công mà không trả bundle_deal_id ⇒ KHÔNG RÕ', km.laKhongRoKm(e) && /không trả bundle_deal_id/.test(e.message), e?.message)
    datLaiShop()
    const idC = await km.taoCombo(svc, { ten: 'Đọc', batDau: bd, ketThuc: kt, quyTac: { loai: 'phan-tram', soMon: 2, phanTram: 5 }, gioiHanMua: 1 })
    const info = await km.layCombo(svc, idC)
    g = goiApi('get_bundle_deal')[0]
    dung('B10 đọc combo: GET kèm &bundle_deal_id, đọc lại quy tắc / giờ (ms)', g.method === 'GET' && g.q.bundle_deal_id === String(idC) && g.q.partner_id === '1'
        && info.quyTac?.loai === 'phan-tram' && info.quyTac?.phanTram === 5 && info.batDau === Math.floor(bd / 1000) * 1000, { g, info })
    hong('get_bundle_deal', 'doc-hong')
    e = await loiCuaAsync(() => km.layCombo(svc, idC))
    dung('B11 đọc hỏng ⇒ lỗi thường (đọc thì cứ thử lại, không phải KHÔNG RÕ)', e && !km.laKhongRoKm(e) && /Shopee get_bundle_deal: error_server/.test(e.message), e?.message)
    for (let i = 0; i < 101; i++) { const id = ++shop.seq; shop.combo.set(id, { id, name: `C${i}`, start: bd, end: kt, rule: { rule_type: 2, min_amount: 2, discount_percentage: 5 }, limit: 1, items: new Map() }) }
    const truocLat = goiApi('get_bundle_deal_list').length
    const ds101 = await km.dsCombo(svc, 'sap-chay')
    const lat = goiApi('get_bundle_deal_list').slice(truocLat)
    dung('B12 danh sách combo lật trang tới hết (102 combo sắp chạy, 2 trang)', ds101.length === 102 && lat.length === 2 && lat[1].q.page_no === '2' && lat[0].q.time_status === '2', { n: ds101.length, lat: lat.map(x => x.q) })
    const idM = await km.taoMuaKem(svc, { ten: 'Quà', batDau: bd, ketThuc: kt, loai: 'qua-tang', chiToiThieu: 300_000, soQua: 99, gioiHanMua: 500 })
    g = goiApi('add_add_on_deal')[0]
    dung('B13 tạo quà tặng: promotion_type 1, đơn tối thiểu, số quà kẹp 50, giới hạn kẹp 100', idM > 0 && g.body.promotion_type === 1 && g.body.purchase_min_spend === 300_000 && g.body.per_gift_num === 50 && g.body.promotion_purchase_limit === 100, g)
    await km.taoMuaKem(svc, { ten: 'Kèm', batDau: bd, ketThuc: kt, loai: 'mua-kem' })
    g = goiApi('add_add_on_deal')[1]
    dung('B14 tạo mua kèm: promotion_type 0, không gửi đơn tối thiểu / số quà', g.body.promotion_type === 0 && !('purchase_min_spend' in g.body) && !('per_gift_num' in g.body), g)
    shop.tuChoiMon.set(1009, 'giá kèm quá thấp (giả)')
    const tp = await km.themMonPhu(svc, idM, [{ itemId: 1008, gia: 20_000, gioiHan: 2 }, { itemId: '1009', gia: 1000 }])
    g = goiApi('add_add_on_deal_sub_item')[0]
    dung('B15 thêm món kèm: giá kèm + giới hạn gửi đúng trường; món bị từ chối tách riêng', tp.vao.join() === '1008' && tp.loi[0]?.itemId === 1009 && /quá thấp/.test(tp.loi[0]?.lyDo)
        && g.body.sub_item_list[0].sub_item_input_price === 20_000 && g.body.sub_item_list[0].sub_item_limit === 2 && g.body.sub_item_list[0].status === 1, { tp, g })
    await km.themMonPhu(svc, idM, [{ itemId: 1011, gia: null }])
    g = goiApi('add_add_on_deal_sub_item')[1]
    dung('B16 quà (giá null) ⇒ KHÔNG gửi sub_item_input_price', !('sub_item_input_price' in g.body.sub_item_list[0]), g)
    const phu = await km.monPhuMuaKem(svc, idM)
    dung('B17 đọc món kèm: giá nhập / giá KM / giới hạn / bật', phu.find(x => x.itemId === 1008)?.giaNhap === 20_000 && phu.find(x => x.itemId === 1008)?.gioiHan === 2 && phu.every(x => x.bat), phu)

    // ═══ C. Lập kế hoạch combo bằng giá sống ═══════════════════════════════════
    muc('C. Lập kế hoạch combo (giá sống, rào lỗ từng món)')
    {
        const mTen = await moi()
        const kTen = await lapKeHoachCombo(mTen.ctx, { loai: 'combo', quyTac: Q10, mon: ['1001'], ten: 'Mua giá treo, thêm muỗng gỗ giá hời' })
        dung('C0 tên dài cắt đúng 25 ký tự Shopee rồi bỏ dấu cách cuối (không ra "…thêm muỗng ")', kTen.data.ten === 'Mua giá treo, thêm muỗng', kTen.data.ten)
    }
    let m = await moi()
    const kC = await lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1001', '1002', '1003', '1004', '1005', '1006', '1007', '999'] })
    const boQua = new Map<string, string>((kC.data.boQua || []).map((x: any) => [x.itemId, x.lyDo]))
    dung('C1 nháp combo chỉ giữ món đạt (1001, 1002)', kC.kind === 'combo' && kC.status === 'draft' && kC.data.mon.map((x: any) => x.itemId).join() === '1001,1002' && kC.data.channelId === 'chA', kC.data)
    dung('C2 lý do bỏ từng món: lãi mỏng / đang KM / bị khoá / thiếu vốn / phân loại lỗ / Shopee không trả',
        /dưới giá sàn/.test(boQua.get('1003') || '') && /Discount đang chạy/.test(boQua.get('1004') || '') && /BANNED/.test(boQua.get('1005') || '')
        && /chưa có giá vốn/.test(boQua.get('1006') || '') && /Size L/.test(boQua.get('1007') || '') && /không trả thông tin/.test(boQua.get('999') || ''), [...boQua])
    dung('C3 tên mặc định, giới hạn mua 5, bắt đầu ≥ 10 phút, dài 14 ngày, mức an toàn, người lập',
        kC.data.ten === 'Mua 2 giảm 10%' && kC.data.gioiHanMua === 5 && kC.data.batDau >= Date.now() + 9 * 60_000 && kC.data.ketThuc - kC.data.batDau === 14 * NGAY
        && kC.data.anToan?.phanTramMax >= 0 && kC.createdBy === 'chu@test' && !kC.data.feeWarning && shop.docKm > 0, kC.data)
    const mon1001 = kC.data.mon.find((x: any) => x.itemId === '1001')
    dung('C4 tóm tắt món mang giá đang bán + giá sàn đọc sống', mon1001.gia === GIA['1001'] && mon1001.san === san(50_000) && mon1001.giaVon === 50_000, mon1001)
    const kPl = await lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: { loai: 'phan-tram', soMon: 2, phanTram: 2 }, mon: ['1007', '1003'] })
    dung('C5 giảm nhẹ 2% ⇒ phân loại L còn giữ sàn ⇒ món phân loại vào (đếm 2 phân loại), kèm cảnh báo giảm nhẹ',
        kPl.data.mon.find((x: any) => x.itemId === '1007')?.soPhanLoai === 2 && kPl.data.mon.length === 2 && /khá nhẹ/.test(kPl.data.warning || ''), kPl.data)
    e = await loiCuaAsync(() => lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1003'] }))
    dung('C6 không món nào đạt ⇒ ToolError kèm mức an toàn', e instanceof ToolError && /Không món nào vào combo được/.test(e.message) && /giảm tối đa \d+%|không còn chỗ giảm/.test(e.message), e?.message)
    const docTruoc = shop.docGia
    const kI1 = await lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1001'], idempotencyKey: 'thu-khoa-1' })
    const docGiua = shop.docGia
    const kI2 = await lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1001'], idempotencyKey: 'thu-khoa-1' })
    dung('C7 cùng khoá chống trùng ⇒ trả lại kế hoạch cũ, không đọc Shopee lần hai', kI1.id === kI2.id && docGiua > docTruoc && shop.docGia === docGiua)
    shop.docGiaHong = true
    e = await loiCuaAsync(() => lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1001', '1002'] }))
    dung('C8 đọc giá Shopee hỏng ⇒ không lập (không soát được giá sàn)', e instanceof ToolError && /Không đọc được giá đang để trên Shopee/.test(e.message), e?.message)
    shop.docGiaHong = false; shop.kmHong = true
    const kKm = await lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1001', '1002'] })
    e = await loiCuaAsync(() => lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1001', '1002'], tuDong: true }))
    dung('C9 đọc lịch KM hỏng: người ⇒ nháp kèm cảnh báo giảm chồng; máy ⇒ từ chối', /Chưa kiểm được chương trình khác/.test(kKm.data.warning || '') && e instanceof ToolError && /máy không tạo chương trình khi chưa biết/.test(e.message), { w: kKm.data.warning, e: e?.message })
    shop.kmHong = false
    phiTin(false, 20)
    const kFee = await lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1001'] })
    dung('C10 phí chỉ là số KHAI ⇒ kế hoạch mang feeWarning', /Phí sàn CHƯA ĐO được/.test(kFee.data.feeWarning || ''), kFee.data)
    let truocGhi = soGhi()
    const rFeeMay = await thucThi(m.ctx, kFee.id, { tuDong: true })
    dung('C11 máy thực thi kế hoạch phí chưa tin ⇒ từ chối, không gửi gì lên Shopee', rFeeMay.status === 'failed' && /Máy không tự tạo chương trình khi phí sàn chưa đủ tin/.test(rFeeMay.result?.message) && soGhi() === truocGhi, rFeeMay.result)
    const kFee2 = await lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1001'] })
    const rFeeNguoi = await thucThi(m.ctx, kFee2.id)
    dung('C12 NGƯỜI duyệt kế hoạch phí chưa tin ⇒ được tạo', rFeeNguoi.status === 'succeeded' && rFeeNguoi.result?.dealId > 0, rFeeNguoi.result)
    phiTin(false, 6)
    e = await loiCuaAsync(() => lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1001', '1002'] }))
    dung('C13 CHƯA BIẾT PHÍ ⇒ không món nào vào được, nói đường khai phí', e instanceof ToolError && /Chưa biết phí sàn/.test(e.message), e?.message)
    phiTin(true)
    e = await loiCuaAsync(() => lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: [] }))
    dung('C14 không chọn món ⇒ ToolError', e instanceof ToolError && /ít nhất một sản phẩm/.test(e.message), e?.message)
    e = await loiCuaAsync(() => lapKeHoachCombo(m.ctx, { loai: 'abc' as any, quyTac: Q10, mon: ['1001'] }))
    dung('C15 loại chương trình lạ ⇒ ToolError', e instanceof ToolError && /Loại chương trình/.test(e.message), e?.message)

    // ═══ D. Thực thi combo ══════════════════════════════════════════════════════
    muc('D. Thực thi combo trên Shopee giả')
    m = await moi()
    let kD = await lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1001', '1002'] })
    let rD = await thucThi(m.ctx, kD.id)
    const dealD = shop.combo.get(Number(rD.result?.dealId))
    g = goiApi('add_bundle_deal_item')[0]
    dung('D1 người duyệt ⇒ tạo combo + thêm 2 món, kết quả "succeeded"', rD.status === 'succeeded' && !!dealD && [...dealD.items.keys()].join() === '1001,1002' && rD.result.vao.join() === '1001,1002'
        && g?.body.item_list.every((x: any) => typeof x.item_id === 'number' && x.status === 1) && /Đã tạo combo "Mua 2 giảm 10%"/.test(rD.result.message), rD.result)
    const nk = m.kho._nhatKy.filter(w => w.planId === kD.id)
    dung('D2 sổ ghi từng lệnh (combo + comboItems) mang gian + người', nk.map(w => `${w.action}:${w.status}`).join() === 'combo:succeeded,comboItems:succeeded' && nk.every(w => w.payload?.channelId === 'chA' && w.payload?.actor === 'chu@test'), nk)
    const truocGoi = shop.goi.length
    const rLai = await thucThi(m.ctx, kD.id)
    dung('D3 thực thi lại kế hoạch đã chạy ⇒ không gọi Shopee lần hai', rLai.status === 'succeeded' && shop.goi.length === truocGoi)

    const thuCombo = async (truoc: () => void, mon = ['1001', '1002']) => {
        const mm = await moi(); truoc()
        const k = await lapKeHoachCombo(mm.ctx, { loai: 'combo', quyTac: Q10, mon })
        return { mm, r: await thucThi(mm.ctx, k.id) }
    }
    let t = await thuCombo(() => shop.tuChoiMon.set(1002, 'Sản phẩm đã ở combo khác (giả)'))
    dung('D4 Shopee từ chối một món ⇒ "partial", nêu món + lý do', t.r.status === 'partial' && t.r.result.loi?.[0]?.itemId === 1002 && /Shopee không nhận 1 món: Áo thun B \(Sản phẩm đã ở combo khác/.test(t.r.result.message), t.r.result)
    t = await thuCombo(() => hong('add_bundle_deal_item', 'inner-xuly'))
    dung('D5 thêm món KHÔNG RÕ nhưng Shopee đã nhận ⇒ đối soát thấy đủ ⇒ succeeded + cảnh báo đối soát', t.r.status === 'succeeded' && /đối soát trên Shopee: 2\/2/.test(t.r.result.warning || ''), t.r.result)
    t = await thuCombo(() => hong('add_bundle_deal_item', 'mang'))
    dung('D6 thêm món KHÔNG RÕ, đối soát chưa thấy món nào ⇒ "uncertain", KHÔNG xoá combo', t.r.status === 'uncertain' && goiApi('delete_bundle_deal').length === 0 && shop.combo.size === 1 && /KHÔNG tự xoá combo/.test(t.r.result.message), t.r.result)
    t = await thuCombo(() => { hong('add_bundle_deal_item', 'mang'); hong('get_bundle_deal_item', 'doc-hong') })
    dung('D7 thêm món KHÔNG RÕ + đọc lại hỏng ⇒ "uncertain", không xoá, chỉ Seller Center', t.r.status === 'uncertain' && goiApi('delete_bundle_deal').length === 0 && /đọc lại combo để đối soát cũng hỏng/.test(t.r.result.message), t.r.result)
    t = await thuCombo(() => { shop.tuChoiMon.set(1001, 'món cấm (giả)'); shop.tuChoiMon.set(1002, 'món cấm (giả)') })
    dung('D8 Shopee từ chối RÕ mọi món ⇒ xoá combo rỗng, "failed", đánh dấu đã kết thúc', t.r.status === 'failed' && goiApi('delete_bundle_deal').length === 1 && shop.combo.size === 0 && t.r.result.daKetThuc === true && /đã xoá combo rỗng/.test(t.r.result.message), t.r.result)
    t = await thuCombo(() => { shop.tuChoiMon.set(1001, 'x'); shop.tuChoiMon.set(1002, 'x'); hong('delete_bundle_deal', 'ro') })
    dung('D9 xoá combo rỗng hỏng ⇒ KHÔNG nuốt: dòng CẦN NGƯỜI xoá tay', t.r.status === 'failed' && /CẦN NGƯỜI: xoá tay combo rỗng/.test(t.r.result.warning || '') && !t.r.result.daKetThuc, t.r.result)
    t = await thuCombo(() => hong('add_bundle_deal', 'mang'))
    dung('D10 tạo combo KHÔNG RÕ ⇒ "uncertain", không thêm món, nói kiểm Seller Center trước khi tạo lại',
        t.r.status === 'uncertain' && goiApi('add_bundle_deal_item').length === 0 && /KHÔNG RÕ Shopee đã tạo combo/.test(t.r.result.message)
        && t.mm.kho._nhatKy.some(w => w.action === 'combo' && w.status === 'uncertain'), t.r.result)
    const goiTruoc = shop.goi.length
    const rLai2 = await thucThi(t.mm.ctx, t.r.id)
    dung('D11 kế hoạch "uncertain" bấm lại ⇒ không tạo lần hai', rLai2.status === 'uncertain' && shop.goi.length === goiTruoc)
    t = await thuCombo(() => hong('add_bundle_deal', 'ro'))
    dung('D12 Shopee từ chối RÕ lệnh tạo ⇒ "failed" kèm lời Shopee', t.r.status === 'failed' && /error_param/.test(t.r.result.message), t.r.result)
    m = await moi()
    kD = await lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1001', '1002'] })
    shop.song['1002'].goc = len(san(60_000) / 0.93)   // giảm 10% ⇒ còn ~0,97 × giá sàn
    rD = await thucThi(m.ctx, kD.id)
    dung('D13 giá Shopee tụt sau lúc lập ⇒ lúc thực thi BỎ món đó, chỉ gửi món còn giữ sàn', rD.status === 'partial' && goiApi('add_bundle_deal_item')[0]?.body.item_list.map((x: any) => x.item_id).join() === '1001'
        && rD.result.boQua?.[0]?.itemId === '1002' && /Bỏ 1 món không còn đủ điều kiện lúc thực thi/.test(rD.result.message), rD.result)
    m = await moi()
    kD = await lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1001'] })
    shop.song['1001'].goc = san(50_000)
    rD = await thucThi(m.ctx, kD.id)
    dung('D14 mọi món tụt dưới sàn lúc thực thi ⇒ "failed", KHÔNG tạo combo', rD.status === 'failed' && goiApi('add_bundle_deal').length === 0 && /Không còn món nào giữ được giá sàn/.test(rD.result.message), rD.result)

    m = await moi()
    kD = await lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1001', '1002'] })
    await datKhanCap(m.doi, { bat: true, lyDo: 'thử dừng', nguoi: 'chu' })
    truocGhi = soGhi()
    e = await loiCuaAsync(() => thucThi(m.ctx, kD.id, { tuDong: true }))
    let conNhap = (await m.kho.layKeHoach(kD.id))?.status === 'draft'
    dung('D15 DỪNG KHẨN CẤP ⇒ máy thực thi bị từ chối, kế hoạch còn nháp, không gửi gì', e instanceof ToolError && /DỪNG KHẨN CẤP/.test(e.message) && conNhap && soGhi() === truocGhi, e?.message)
    rD = await thucThi(m.ctx, kD.id)
    dung('D16 đang dừng khẩn cấp, NGƯỜI bấm duyệt ⇒ vẫn tạo được', rD.status === 'succeeded' && soGhi() > truocGhi, rD.result)
    await datKhanCap(m.doi, { bat: false, nguoi: 'chu' })
    kD = await lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1001', '1002'] })
    await suaGianDoi(m.doi, { platform: 'shopee', channelId: 'chA', tenGian: 'Gian A', nguoi: 'chu', tamDung: true, lyDo: 'thử tạm dừng' })
    truocGhi = soGhi()
    e = await loiCuaAsync(() => thucThi(m.ctx, kD.id, { tuDong: true }))
    conNhap = (await m.kho.layKeHoach(kD.id))?.status === 'draft'
    dung('D17 gian TẠM DỪNG ở Trung tâm Pilot ⇒ máy không ghi, kế hoạch còn nháp', e instanceof ToolError && conNhap && soGhi() === truocGhi, e?.message)
    await suaGianDoi(m.doi, { platform: 'shopee', channelId: 'chA', tenGian: 'Gian A', nguoi: 'chu', tamDung: false })
    await datCheDo(m, 'preview')
    const rXem: any = await thucThi(m.ctx, kD.id)
    dung('D18 Xem trước ⇒ không thực thi (executed:false), kế hoạch còn nháp', rXem.executed === false && (await m.kho.layKeHoach(kD.id))?.status === 'draft' && soGhi() === truocGhi)

    // ═══ E. Mua kèm / quà tặng ══════════════════════════════════════════════════
    muc('E. Mua kèm deal sốc / Quà tặng kèm')
    m = await moi()
    const sanTat = san(15_000)
    const kE = await lapKeHoachCombo(m.ctx, { loai: 'mua-kem', monChinh: ['1001'], monPhu: [{ itemId: '1009' }] })
    const giaKemMong = giaMuaKemDeXuat({ gia: GIA['1009'], san: sanTat }, 1000)
    dung('E1 mua kèm: giá kèm đề xuất (giảm ~15%, không dưới sàn), bắt đầu ≥ 65 phút, tên mặc định',
        kE.kind === 'addon' && kE.data.loai === 'mua-kem' && kE.data.monPhu[0].giaKem === giaKemMong && giaKemMong! >= sanTat && giaKemMong! < GIA['1009']
        && kE.data.batDau >= Date.now() + 64 * 60_000 && kE.data.ten === 'Mua kèm deal sốc' && kE.data.monChinh[0].itemId === '1001', kE.data)
    e = await loiCuaAsync(() => lapKeHoachCombo(m.ctx, { loai: 'mua-kem', monChinh: ['1001'], monPhu: [{ itemId: '1009', gia: sanTat - 1000 }] }))
    dung('E2 giá kèm dưới sàn ⇒ bỏ món kèm ⇒ ToolError nêu lý do', e instanceof ToolError && /Không còn món kèm nào đạt điều kiện/.test(e.message) && /dưới giá sàn/.test(e.message), e?.message)
    e = await loiCuaAsync(() => lapKeHoachCombo(m.ctx, { loai: 'mua-kem', monChinh: ['1001'], monPhu: [{ itemId: '1009', gia: GIA['1009'] }] }))
    dung('E3 giá kèm không rẻ hơn giá đang bán ⇒ từ chối', e instanceof ToolError && /không rẻ hơn giá đang bán/.test(e.message), e?.message)
    const kE4 = await lapKeHoachCombo(m.ctx, { loai: 'mua-kem', monChinh: ['1001'], monPhu: [{ itemId: '1007' }, { itemId: '1001' }, { itemId: '1009' }] })
    const bq4 = new Map<string, string>((kE4.data.boQua || []).map((x: any) => [x.itemId, x.lyDo]))
    dung('E4 món kèm có phân loại / vừa là món chính ⇒ bỏ có lý do, giữ món hợp lệ', kE4.data.monPhu.map((x: any) => x.itemId).join() === '1009' && /có phân loại/.test(bq4.get('1007') || '') && /vừa là món chính/.test(bq4.get('1001') || ''), kE4.data)
    const kQ = await lapKeHoachCombo(m.ctx, { loai: 'qua-tang', monChinh: ['1001', '1002'], monPhu: [{ itemId: '1008' }] })
    const duMin = Math.min(...[['1001', 50_000], ['1002', 60_000]].map(([id, von]) => danhGiaGia(GIA[id as string], thamSoTinh(pol0, von as number, mau), true).bienPct / 100 - pol0.minMarginRate))
    const chiMong = len10(10_000 / duMin)
    dung('E5 quà tặng: đơn tối thiểu tự tính = vốn quà / biên dư mỏng nhất (tròn 10.000đ), tên «Quà đơn từ …»',
        kQ.data.loai === 'qua-tang' && kQ.data.chiToiThieu === chiMong && kQ.data.chiToiThieuCan === chiMong && kQ.data.soQua === 1 && /^Quà đơn từ /.test(kQ.data.ten), { data: kQ.data, chiMong })
    e = await loiCuaAsync(() => lapKeHoachCombo(m.ctx, { loai: 'qua-tang', monChinh: ['1001', '1002'], monPhu: [{ itemId: '1008' }], chiToiThieu: chiMong - 10_000 }))
    dung('E6 đơn tối thiểu người nhập thấp hơn mức gánh nổi ⇒ ToolError nêu mức cần', e instanceof ToolError && /chưa gánh nổi quà — cần từ/.test(e.message), e?.message)
    e = await loiCuaAsync(() => lapKeHoachCombo(m.ctx, { loai: 'qua-tang', monChinh: ['1011'], monPhu: [{ itemId: '1008' }] }))
    dung('E7 món chính bán sát / dưới sàn ⇒ không gánh được quà ⇒ không còn món chính', e instanceof ToolError && /Không còn món chính nào/.test(e.message) && /không gánh được quà/.test(e.message), e?.message)
    e = await loiCuaAsync(() => lapKeHoachCombo(m.ctx, { loai: 'qua-tang', monChinh: ['1001'], monPhu: [{ itemId: '1010' }] }))
    dung('E8 quà hết hàng ⇒ từ chối', e instanceof ToolError && /hết hàng/.test(e.message), e?.message)
    e = await loiCuaAsync(() => lapKeHoachCombo(m.ctx, { loai: 'qua-tang', monChinh: ['1001'], monPhu: [{ itemId: '1006' }] }))
    dung('E9 quà chưa có giá vốn ⇒ từ chối (không biết tặng tốn bao nhiêu)', e instanceof ToolError && /chưa có giá vốn/.test(e.message), e?.message)
    let rE = await thucThi(m.ctx, kE.id)
    let gAdd: any = goiApi('add_add_on_deal')[0], gSub: any = goiApi('add_add_on_deal_sub_item')[0]
    dung('E10 thực thi mua kèm: loại 0, món chính rồi món kèm kèm giá kèm ⇒ succeeded',
        rE.status === 'succeeded' && gAdd.body.promotion_type === 0 && !('purchase_min_spend' in gAdd.body) && gAdd.body.start_time * 1000 >= Date.now() + 64 * 60_000
        && goiApi('add_add_on_deal_main_item')[0].body.main_item_list[0].item_id === 1001 && gSub.body.sub_item_list[0].sub_item_input_price === giaKemMong
        && rE.result.monChinh.join() === '1001' && rE.result.monPhu.join() === '1009', { r: rE.result, gAdd, gSub })
    rE = await thucThi(m.ctx, kQ.id)
    gAdd = goiApi('add_add_on_deal')[1]; gSub = goiApi('add_add_on_deal_sub_item')[1]
    dung('E11 thực thi quà tặng: loại 1 + đơn tối thiểu + số quà, quà KHÔNG gửi giá ⇒ succeeded',
        rE.status === 'succeeded' && gAdd.body.promotion_type === 1 && gAdd.body.purchase_min_spend === chiMong && gAdd.body.per_gift_num === 1
        && !('sub_item_input_price' in gSub.body.sub_item_list[0]) && /tặng 1 quà cho đơn món chính từ/.test(rE.result.message), { r: rE.result, gAdd })
    const thuMuaKem = async (truoc: () => void) => {
        const mm = await moi()
        const k = await lapKeHoachCombo(mm.ctx, { loai: 'mua-kem', monChinh: ['1001'], monPhu: [{ itemId: '1009' }] })
        truoc()
        return { mm, r: await thucThi(mm.ctx, k.id) }
    }
    let tE = await thuMuaKem(() => hong('add_add_on_deal_main_item', 'ro'))
    dung('E12 món chính bị từ chối RÕ ⇒ xoá chương trình rỗng, "failed"', tE.r.status === 'failed' && goiApi('delete_add_on_deal').length === 1 && shop.muaKem.size === 0 && tE.r.result.daKetThuc === true && /Shopee không nhận món chính/.test(tE.r.result.message), tE.r.result)
    tE = await thuMuaKem(() => { hong('add_add_on_deal_sub_item', 'mang'); hong('get_add_on_deal_sub_item', 'doc-hong') })
    dung('E13 món kèm KHÔNG RÕ + đọc lại hỏng ⇒ "uncertain", KHÔNG xoá', tE.r.status === 'uncertain' && goiApi('delete_add_on_deal').length === 0 && /KHÔNG xoá/.test(tE.r.result.message), tE.r.result)
    tE = await thuMuaKem(() => hong('add_add_on_deal_sub_item', 'inner-xuly'))
    dung('E14 món kèm KHÔNG RÕ nhưng đã vào ⇒ đối soát thấy ⇒ succeeded + cảnh báo', tE.r.status === 'succeeded' && /đối soát trên Shopee: 1\/1/.test(tE.r.result.warning || ''), tE.r.result)
    tE = await thuMuaKem(() => shop.tuChoiMon.set(1009, 'giá kèm không hợp lệ (giả)'))
    dung('E15 Shopee từ chối RÕ mọi món kèm ⇒ xoá chương trình rỗng, "failed"', tE.r.status === 'failed' && goiApi('delete_add_on_deal').length === 1 && tE.r.result.daKetThuc === true, tE.r.result)
    tE = await thuMuaKem(() => hong('add_add_on_deal_main_item', 'mang'))
    dung('E16 món chính KHÔNG RÕ, đối soát thấy chưa vào ⇒ "uncertain", không xoá', tE.r.status === 'uncertain' && goiApi('delete_add_on_deal').length === 0, tE.r.result)

    // ═══ F. Sửa chương trình Pilot ══════════════════════════════════════════════
    muc('F. Gỡ món / kết thúc chương trình Pilot (combo-sua)')
    m = await moi()
    let tao = await taoComboThat(m)
    let sua = await lapKeHoachSuaCombo(m.ctx, { planId: tao.r.id, viec: 'go-mon', mon: ['1002'] })
    dung('F1 kế hoạch gỡ món mang mã chương trình + món + kế hoạch gốc', sua.kind === 'combo-sua' && sua.data.dealId === tao.r.result.dealId && sua.data.mon?.[0]?.itemId === '1002' && sua.data.planGoc === tao.r.id, sua.data)
    let rF = await thucThi(m.ctx, sua.id)
    let goc: any = await m.kho.layKeHoach(tao.r.id)
    dung('F2 gỡ món ⇒ delete_bundle_deal_item; kế hoạch gốc bớt món, ghi món đã gỡ', rF.status === 'succeeded' && goiApi('delete_bundle_deal_item')[0]?.body.item_list[0].item_id === 1002
        && goc.result.vao.join() === '1001' && goc.result.monGo?.[0]?.itemId === '1002' && [...shop.combo.get(tao.r.result.dealId)!.items.keys()].join() === '1001', { rF: rF.result, goc: goc.result })
    sua = await lapKeHoachSuaCombo(m.ctx, { planId: tao.r.id, viec: 'ket-thuc' })
    rF = await thucThi(m.ctx, sua.id)
    goc = await m.kho.layKeHoach(tao.r.id)
    dung('F3 kết thúc combo CHƯA chạy ⇒ xoá (delete_bundle_deal); kế hoạch gốc đã kết thúc', rF.status === 'succeeded' && goiApi('delete_bundle_deal').length === 1 && !shop.combo.has(tao.r.result.dealId) && goc.result.daKetThuc === true && /Đã xoá combo/.test(rF.result.message), rF.result)
    e = await loiCuaAsync(() => lapKeHoachSuaCombo(m.ctx, { planId: tao.r.id, viec: 'ket-thuc' }))
    dung('F4 chương trình đã kết thúc ⇒ không lập sửa nữa', e instanceof ToolError && /đã kết thúc/.test(e.message), e?.message)
    tao = await taoComboThat(m)
    choChay(m, tao.r.id)
    sua = await lapKeHoachSuaCombo(m.ctx, { planId: tao.r.id, viec: 'ket-thuc', lyDo: 'hết hàng' })
    rF = await thucThi(m.ctx, sua.id)
    dung('F5 kết thúc combo ĐANG chạy ⇒ end_bundle_deal (không xoá)', rF.status === 'succeeded' && goiApi('end_bundle_deal').length === 1 && shop.combo.get(tao.r.result.dealId)!.end <= Date.now() && /Đã kết thúc combo .* — hết hàng/.test(rF.result.message), rF.result)
    tao = await taoComboThat(m)
    shop.combo.get(tao.r.result.dealId)!.start = Date.now() - 60_000   // Shopee đã chạy, kế hoạch tưởng chưa (giờ lệch)
    sua = await lapKeHoachSuaCombo(m.ctx, { planId: tao.r.id, viec: 'ket-thuc' })
    rF = await thucThi(m.ctx, sua.id)
    dung('F6 giờ lệch: xoá bị Shopee từ chối RÕ ⇒ thử kết thúc ⇒ được', rF.status === 'succeeded' && /Đã kết thúc combo/.test(rF.result.message), rF.result)
    tao = await taoComboThat(m)
    choChay(m, tao.r.id)
    hong('end_bundle_deal', 'mang')
    sua = await lapKeHoachSuaCombo(m.ctx, { planId: tao.r.id, viec: 'ket-thuc' })
    const xoaTruoc = goiApi('delete_bundle_deal').length
    rF = await thucThi(m.ctx, sua.id)
    dung('F7 kết thúc KHÔNG RÕ ⇒ "uncertain", KHÔNG thử xoá tiếp', rF.status === 'uncertain' && goiApi('delete_bundle_deal').length === xoaTruoc && /KHÔNG RÕ Shopee đã kết thúc/.test(rF.result.message), rF.result)
    tao = await taoComboThat(m)
    choChay(m, tao.r.id)
    hong('end_bundle_deal', 'ro'); hong('delete_bundle_deal', 'ro')
    sua = await lapKeHoachSuaCombo(m.ctx, { planId: tao.r.id, viec: 'ket-thuc' })
    rF = await thucThi(m.ctx, sua.id)
    dung('F8 cả kết thúc lẫn xoá bị từ chối ⇒ "failed", chỉ làm tay', rF.status === 'failed' && /Không kết thúc được/.test(rF.result.message) && /Seller Center/.test(rF.result.message), rF.result)
    const nhap = await lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1001'] })
    e = await loiCuaAsync(() => lapKeHoachSuaCombo(m.ctx, { planId: nhap.id, viec: 'ket-thuc' }))
    dung('F9 kế hoạch còn nháp (chưa tạo trên Shopee) ⇒ không sửa được', e instanceof ToolError && /chưa được tạo trên Shopee/.test(e.message), e?.message)
    e = await loiCuaAsync(() => lapKeHoachSuaCombo(m.ctx, { planId: 'khong-co', viec: 'ket-thuc' }))
    dung('F10 mã kế hoạch lạ ⇒ không thấy chương trình', e instanceof ToolError && /Không thấy chương trình Pilot/.test(e.message), e?.message)
    tao = await taoComboThat(m)
    e = await loiCuaAsync(() => lapKeHoachSuaCombo(m.ctx, { planId: tao.r.id, viec: 'go-mon', mon: [] }))
    dung('F11 gỡ món mà không chọn món ⇒ ToolError', e instanceof ToolError && /Chọn món cần gỡ/.test(e.message), e?.message)
    const kQua = await lapKeHoachCombo(m.ctx, { loai: 'qua-tang', monChinh: ['1001'], monPhu: [{ itemId: '1008' }] })
    const rQua = await thucThi(m.ctx, kQua.id)
    e = await loiCuaAsync(() => lapKeHoachSuaCombo(m.ctx, { planId: rQua.id, viec: 'go-mon', mon: ['1008'] }))
    dung('F12 quà tặng: gỡ món chưa hỗ trợ ⇒ bảo kết thúc rồi lập lại', rQua.status === 'succeeded' && e instanceof ToolError && /gỡ món chưa hỗ trợ/.test(e.message), e?.message)
    sua = await lapKeHoachSuaCombo(m.ctx, { planId: rQua.id, viec: 'ket-thuc' })
    rF = await thucThi(m.ctx, sua.id)
    dung('F13 kết thúc quà tặng chưa chạy ⇒ delete_add_on_deal', rF.status === 'succeeded' && goiApi('delete_add_on_deal').length === 1 && /Đã xoá chương trình quà tặng/.test(rF.result.message), rF.result)
    // trần ghi / ngày: tạo mới bị chặn, gỡ món (rào bảo vệ) vẫn chạy
    m = await moi()
    tao = await taoComboThat(m)
    await datCheDo(m, 'auto', { maxWritesPerDay: 2 })
    const kMoi = await lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1001'] })
    e = await loiCuaAsync(() => thucThi(m.ctx, kMoi.id))
    sua = await lapKeHoachSuaCombo(m.ctx, { planId: tao.r.id, viec: 'go-mon', mon: ['1002'] })
    rF = await thucThi(m.ctx, sua.id)
    dung('F14 hết lượt ghi trong ngày: tạo combo mới bị chặn, GỠ MÓN vẫn chạy (rào bảo vệ)', e instanceof ToolError && /giới hạn 2 thao tác ghi/.test(e.message) && rF.status === 'succeeded', { e: e?.message, r: rF.result })

    // ═══ G. Hạ giá mã đang trong combo Pilot ═══════════════════════════════════
    muc('G. Hạ giá một mã đang nằm trong combo / quà tặng Pilot')
    m = await moi()
    tao = await taoComboThat(m)
    const polM = (await m.cfg()).policy
    const sanB = san(60_000)
    const giaHa = Math.ceil((GIA['1002'] * 0.9) / 1000) * 1000
    let chan = await soatGiaMoiVoiCombo(m.ctx, CH, polM, '1002', giaHa, sanB)
    dung('G1 hạ 10% mã trong combo giảm 10% ⇒ mỗi món còn dưới sàn ⇒ CHẶN, chỉ đường gỡ', /đang nằm trong combo Pilot "Mua 2 giảm 10%"/.test(String(chan)) && /Gỡ mã khỏi combo/.test(String(chan)), chan)
    chan = await soatGiaMoiVoiCombo(m.ctx, CH, polM, '1002', Math.ceil((GIA['1002'] * 0.98) / 1000) * 1000, sanB)
    dung('G2 hạ nhẹ vẫn giữ sàn ⇒ cho hạ', chan === null, chan)
    chan = await soatGiaMoiVoiCombo(m.ctx, CH, polM, '1003', 50_000, san(80_000))
    dung('G3 mã không trong combo nào ⇒ cho hạ', chan === null, chan)
    const pPrice = keHoachMoi('price', { channelId: 'chA', itemId: '1002', sku: 'AO-B', price: giaHa, snapshot: { price: GIA['1002'] }, lyDo: 'thử hạ' }, null, 'chu@test')
    await m.kho.taoKeHoach(pPrice)
    const rP = await thucThi(m.ctx, pPrice.id)
    dung('G4 kế hoạch ĐỔI GIÁ (người duyệt) hạ mã trong combo ⇒ "failed", không ghi giá', rP.status === 'failed' && /đang nằm trong combo Pilot/.test(rP.result?.message), rP.result)
    sua = await lapKeHoachSuaCombo(m.ctx, { planId: tao.r.id, viec: 'go-mon', mon: ['1002'] })
    await thucThi(m.ctx, sua.id)
    chan = await soatGiaMoiVoiCombo(m.ctx, CH, polM, '1002', giaHa, sanB)
    dung('G5 đã gỡ mã khỏi combo ⇒ cho hạ', chan === null, chan)
    m = await moi()
    await taoComboThat(m, ['1001', '1002'], { loai: 'dong-gia', soMon: 2, giaCombo: 2 * len(sanB / 0.9) })
    chan = await soatGiaMoiVoiCombo(m.ctx, CH, (await m.cfg()).policy, '1002', giaHa, sanB)
    dung('G6 combo ĐỒNG GIÁ không phụ thuộc giá gốc ⇒ không chặn', chan === null, chan)

    // ═══ H. Chu kỳ ══════════════════════════════════════════════════════════════
    muc('H. Chu kỳ: theo dõi + tự lập')
    m = await moi()
    tao = await taoComboThat(m)
    choChay(m, tao.r.id)
    hang['AO-B'].costPrice = 80_000
    let lines = await chuKy(m, true)
    goc = await m.kho.layKeHoach(tao.r.id)
    dung('H1 Tự động: món xuống dưới sàn (vốn tăng) ⇒ máy GỠ món ngay', lines.some(l => l.action === 'combo' && l.status === 'succeeded' && /Đã gỡ 1 món/.test(l.message))
        && goiApi('delete_bundle_deal_item')[0]?.body.item_list[0].item_id === 1002 && goc.result.vao.join() === '1001', lines)
    m = await moi()
    tao = await taoComboThat(m)
    choChay(m, tao.r.id)
    hang['AO-B'].costPrice = 80_000
    truocGhi = soGhi()
    lines = await chuKy(m, false)
    const suaNhap = () => m.kho._keHoach.filter(k => k.kind === 'combo-sua')
    dung('H2 Xem trước: lập NHÁP gỡ món chờ người, không ghi gì', lines.some(l => l.status === 'draft' && /CHỜ NGƯỜI DUYỆT: gỡ 1 món/.test(l.message) && l.canNguoi) && soGhi() === truocGhi && suaNhap().length === 1, lines)
    lines = await chuKy(m, false)
    dung('H3 lượt sau vẫn Xem trước ⇒ không lập trùng nháp gỡ món', suaNhap().length === 1 && lines.some(l => /CHỜ NGƯỜI DUYỆT/.test(l.message)) && soGhi() === truocGhi, lines)
    await datKhanCap(m.doi, { bat: true, lyDo: 'thử', nguoi: 'chu' })
    lines = await chuKy(m, true)
    dung('H4 đang DỪNG KHẨN CẤP mà chu kỳ vẫn gọi Tự động ⇒ thực thi tự từ chối, không ghi, dòng cần người', soGhi() === truocGhi && lines.some(l => l.status === 'skipped' && /chưa chạy/.test(l.message) && /DỪNG KHẨN CẤP/.test(l.message) && l.canNguoi), lines)
    await datKhanCap(m.doi, { bat: false, nguoi: 'chu' })
    lines = await chuKy(m, true)
    dung('H5 bỏ dừng, Tự động ⇒ máy chạy nháp gỡ món đang chờ', lines.some(l => l.status === 'succeeded' && /Đã gỡ 1 món/.test(l.message)) && suaNhap()[0].status === 'succeeded', lines)
    m = await moi()
    tao = await taoComboThat(m)
    choChay(m, tao.r.id)
    hang['AO-A'].costPrice = 80_000; hang['AO-B'].costPrice = 80_000
    lines = await chuKy(m, true)
    goc = await m.kho.layKeHoach(tao.r.id)
    dung('H6 mọi món dưới sàn ⇒ KẾT THÚC combo đang chạy (end_bundle_deal)', goiApi('end_bundle_deal').length === 1 && goc.result.daKetThuc === true && lines.some(l => l.status === 'succeeded' && /Đã kết thúc combo/.test(l.message)), lines)
    m = await moi()
    tao = await taoComboThat(m)
    shop.combo.get(tao.r.result.dealId)!.end = Date.now() - 1000
    lines = await chuKy(m, true)
    goc = await m.kho.layKeHoach(tao.r.id)
    dung('H7 combo đã hết giờ trên Shopee ⇒ đánh dấu đã kết thúc, không làm gì thêm', goc.result.daKetThuc === true && /hết giờ/.test(goc.result.lyDoKetThuc) && !lines.length, { lines, goc: goc.result })
    m = await moi()
    tao = await taoComboThat(m)
    hang['AO-A'].costPrice = 0
    lines = await chuKy(m, true)
    dung('H8 món mất giá vốn ⇒ không đoán: dòng CẦN NGƯỜI, không gỡ', lines.some(l => l.canNguoi && /không soát được giá sàn/.test(l.message)) && goiApi('delete_bundle_deal_item').length === 0, lines)
    m = await moi()
    const kMay = await lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1001'], idempotencyKey: 'combo:thu-cu:2026-12-01' })
    const kNguoi = await lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1002'] })
    for (const k of m.kho._keHoach) if (k.id === kMay.id || k.id === kNguoi.id) k.createdAt = Date.now() - 4 * NGAY
    lines = await chuKy(m, false)
    dung('H9 nháp MÁY lập quá 3 ngày ⇒ tự huỷ; nháp NGƯỜI lập giữ nguyên', lines.some(l => /Tự huỷ 1 nháp/.test(l.message)) && (await m.kho.layKeHoach(kMay.id))?.status === 'cancelled' && (await m.kho.layKeHoach(kNguoi.id))?.status === 'draft', lines)
    m = await moi()
    tao = await taoComboThat(m)
    for (const k of m.kho._keHoach) if (k.id === tao.r.id) k.result.ketThuc = Date.now() + 3 * GIO
    lines = await chuKy(m, false)
    dung('H10 chương trình hết hạn trong 24 giờ ⇒ nhắc', lines.some(l => /hết hạn trong 24 giờ/.test(l.message)), lines)

    // tự lập
    m = await moi({ tuLap: true })
    lines = await chuKy(m, true)
    const kTu = m.kho._keHoach.find(k => k.kind === 'combo')
    dung('H11 tự lập + Tự động + phí tin ⇒ lấy gợi ý tốt nhất (combo trong kho) và TẠO luôn', lines.some(l => l.status === 'succeeded' && /Đã tạo combo "Combo 2 áo A"/.test(l.message)) && shop.combo.size === 1
        && String(kTu?.idempotencyKey).startsWith('combo:combo-kengi-') && kTu?.status === 'succeeded', lines)
    lines = await chuKy(m, true)
    const kTu2 = m.kho._keHoach.filter(k => k.kind === 'combo' && k.status === 'succeeded')
    dung('H12 lượt sau: né món đang có chương trình Pilot ⇒ lập gợi ý khác (mua từ 2 cái)', shop.combo.size === 2 && kTu2.length === 2 && kTu2.some(k => String(k.data?.goiYId).startsWith('mua-nhieu-')), { lines, goiY: kTu2.map(k => k.data?.goiYId) })
    m = await moi({ tuLap: true, cheDo: 'preview' })
    truocGhi = soGhi()
    lines = await chuKy(m, false)
    dung('H13 tự lập ở Xem trước ⇒ chỉ NHÁP, không ghi', lines.some(l => l.status === 'draft' && /Lập nháp combo «Combo 2 áo A»/.test(l.message)) && soGhi() === truocGhi, lines)
    lines = await chuKy(m, false)
    dung('H14 còn nháp chờ duyệt ⇒ không lập thêm', lines.some(l => /chờ duyệt — chu kỳ không lập thêm/.test(l.message)) && m.kho._keHoach.filter(k => k.kind === 'combo').length === 1, lines)
    await datCheDo(m, 'auto')
    lines = await chuKy(m, true)
    dung('H15 chuyển Tự động ⇒ máy chạy nháp MÁY lập (phí tin)', lines.some(l => l.status === 'succeeded' && /Đã tạo combo/.test(l.message)) && shop.combo.size === 1, lines)
    m = await moi({ tuLap: true })
    await lapKeHoachCombo(m.ctx, { loai: 'combo', quyTac: Q10, mon: ['1003'].length ? ['1002'] : [] })
    truocGhi = soGhi()
    lines = await chuKy(m, true)
    dung('H16 nháp NGƯỜI lập đang mở ⇒ máy không chạy hộ, không lập thêm, báo cần người', lines.some(l => l.status === 'draft' && /CHỜ NGƯỜI DUYỆT — chu kỳ không lập thêm/.test(l.message) && l.canNguoi) && soGhi() === truocGhi, lines)
    m = await moi({ tuLap: true })
    phiTin(false, 20)
    truocGhi = soGhi()
    lines = await chuKy(m, true)
    phiTin(true)
    dung('H17 phí chỉ là số khai ⇒ tự lập chỉ NHÁP chờ người, không ghi', lines.some(l => l.status === 'draft' && /CHỜ NGƯỜI DUYỆT/.test(l.message) && l.canNguoi) && soGhi() === truocGhi, lines)
    m = await moi({ tuLap: true })
    for (let i = 0; i < TRAN_DEAL_PILOT_MOI_GIAN; i++) {
        const id = ++shop.seq, bd2 = Date.now() + GIO, kt2 = Date.now() + 5 * NGAY
        shop.combo.set(id, { id, name: `CT ${i}`, start: bd2, end: kt2, rule: { rule_type: 2, min_amount: 2, discount_percentage: 5, additional_tiers: [] }, limit: 5, items: new Map() })
        const k = keHoachMoi('combo', { channelId: 'chA', channelName: 'Gian A', loai: 'combo', ten: `CT ${i}`, quyTac: { loai: 'phan-tram', soMon: 2, phanTram: 5 }, mon: [], batDau: bd2, ketThuc: kt2 }, null, 'chu')
        k.status = 'succeeded'; k.result = { dealId: id, loai: 'combo', ten: `CT ${i}`, batDau: bd2, ketThuc: kt2, quyTac: { loai: 'phan-tram', soMon: 2, phanTram: 5 }, vao: [] }
        m.kho._keHoach.push(k)
    }
    truocGhi = soGhi()
    lines = await chuKy(m, true)
    dung(`H18 gian đã có ${TRAN_DEAL_PILOT_MOI_GIAN} chương trình Pilot ⇒ không lập thêm`, lines.some(l => new RegExp(`đã có ${TRAN_DEAL_PILOT_MOI_GIAN} chương trình Pilot`).test(l.message)) && soGhi() === truocGhi, lines)
    m = await moi({ tuLap: true })
    const gy = await goiYCombo(m.ctx, { ch: CH, pol: (await m.cfg()).policy })
    const top = gy.goiY[0]
    const kHuy = await lapKeHoachCombo(m.ctx, { ...dauVaoTuGoiY(top), channelId: 'chA' })
    await huyKeHoach(m.ctx, kHuy.id)
    lines = await chuKy(m, true)
    // gợi ý kế (mua cặp áo A + tất) có món giá ~29k, dưới vùng giá đã đo phí ⇒ phí chưa tin ⇒ NHÁP chờ người (đúng rào), không tự tạo
    const kSau = m.kho._keHoach.find(k => k.kind === 'combo' && k.id !== kHuy.id)
    dung('H19 người HUỶ một gợi ý ⇒ máy không lập lại gợi ý đó (14 ngày), lấy gợi ý kế',
        top.nguon === 'combo-kengi' && !!kSau && kSau.data?.goiYId !== top.id && String(kSau.data?.goiYId).startsWith('mua-cung-')
        && !m.kho._keHoach.some(k => k.id !== kHuy.id && k.data?.goiYId === top.id), { lines, goiY: kSau?.data?.goiYId })
    dung('H20 gợi ý kế có món dưới vùng giá đã đo phí ⇒ chỉ NHÁP chờ người, không ghi lên Shopee',
        kSau?.status === 'draft' && !!kSau?.data?.feeWarning && shop.combo.size === 0 && lines.some(l => l.status === 'draft' && l.canNguoi && /CHỜ NGƯỜI DUYỆT/.test(l.message)), lines)
    m = await moi({ tuLap: false })
    truocGhi = soGhi()
    lines = await chuKy(m, true)
    dung('H21 tắt tự lập ⇒ chu kỳ không lập gì', !lines.length && soGhi() === truocGhi && !m.kho._keHoach.length, lines)

    // ═══ I. Gợi ý + trạng thái tab ══════════════════════════════════════════════
    muc('I. Gợi ý từ giỏ hàng 90 ngày + trạng thái tab')
    m = await moi()
    const polI = (await m.cfg()).policy
    const gI = await goiYCombo(m.ctx, { ch: CH, pol: polI })
    const nguon = new Set(gI.goiY.map(x => x.nguon))
    dung('I1 đủ sáu nguồn gợi ý (combo trong kho, mua cùng, mua nhiều, cùng nhóm, mua kèm, hàng chậm làm quà)',
        ['combo-kengi', 'mua-cung', 'mua-nhieu', 'cung-nhom', 'mua-kem', 'hang-cham'].every(n => nguon.has(n as any)), [...nguon])
    dung('I2 xếp theo điểm giảm dần; số liệu giỏ đúng (6 đơn, 3 đơn nhiều mã)', gI.goiY.every((x, i) => i === 0 || gI.goiY[i - 1].diem >= x.diem) && gI.soLieu?.soDon === 6 && gI.soLieu?.donNhieuMa === 3, gI.soLieu)
    const comboGoiY = gI.goiY.filter(x => x.loai === 'combo')
    dung('I3 mọi gợi ý combo đều qua rào lỗ (giá sàn từng món)', comboGoiY.length >= 4 && comboGoiY.every(x => soatCombo(x.quyTac!, (x.mon || []).map(mm => ({ itemId: mm.itemId, modelId: null, ten: mm.ten, gia: mm.gia, san: mm.san, giaVon: 0, bienXau: 0, bienToiThieu: 0 }))).hopLe), comboGoiY)
    const gKem = gI.goiY.find(x => x.nguon === 'mua-kem')!
    dung('I4 gợi ý mua kèm: món rẻ đi cùng món chính, giá kèm từ sàn tới dưới giá bán', gKem.monChinh?.[0]?.itemId === '1001' && gKem.monPhu?.[0]?.itemId === '1009' && gKem.monPhu[0].giaKem! >= gKem.monPhu[0].san && gKem.monPhu[0].giaKem! < gKem.monPhu[0].gia, gKem)
    const gQua = gI.goiY.find(x => x.nguon === 'hang-cham')!
    dung('I5 gợi ý quà: hàng tồn 90 ngày không bán (không lấy hàng hết), đơn tối thiểu tròn 10.000đ', gQua.monPhu?.[0]?.itemId === '1008' && (gQua.chiToiThieu || 0) % 10_000 === 0 && (gQua.chiToiThieu || 0) > 0, gQua)
    dung('I6 combo trong kho dưới giá sàn ⇒ KHÔNG gợi ý, có cảnh báo; combo hàng ngoài gian bỏ qua im lặng', gI.canhBao.some(c => /Combo trong kho «Combo lỗ»/.test(c)) && !gI.goiY.some(x => /Combo lỗ|ngoài gian/.test(x.ten)), gI.canhBao)
    const gI2 = await goiYCombo(m.ctx, { ch: CH, pol: polI })
    dung('I7 mã gợi ý ổn định giữa hai lần (để nhớ "người đã huỷ")', gI2.goiY.map(x => x.id).join() === gI.goiY.map(x => x.id).join())
    const kTuGoiY = await lapKeHoachCombo(m.ctx, { ...dauVaoTuGoiY(gKem), channelId: 'chA' })
    dung('I8 gợi ý ⇒ kế hoạch (giá đọc sống lại), giữ mã gợi ý + nguồn', kTuGoiY.kind === 'addon' && kTuGoiY.data.goiYId === gKem.id && kTuGoiY.data.nguon === 'mua-kem' && kTuGoiY.data.monPhu[0].giaKem === gKem.monPhu![0].giaKem, kTuGoiY.data)
    gioHangHong = true
    const gHong = await goiYCombo(m.ctx, { ch: CH, pol: polI })
    gioHangHong = false
    dung('I9 đọc giỏ hàng hỏng ⇒ cảnh báo rõ, vẫn gợi ý combo trong kho', gHong.canhBao.some(c => /Không đọc được đơn 90 ngày/.test(c)) && gHong.goiY.some(x => x.nguon === 'combo-kengi') && !gHong.goiY.some(x => x.nguon === 'mua-cung'), gHong.canhBao)
    phiTin(false, 6)
    const gPhi = await goiYCombo(m.ctx, { ch: CH, pol: polI })
    phiTin(true)
    dung('I10 chưa biết phí ⇒ không gợi ý gì, nói lý do', !gPhi.goiY.length && /Chưa biết phí sàn/.test(gPhi.canhBao[0] || ''), gPhi)
    {
        // cặp 1001 + 1002 vừa «hay mua cùng» (3 đơn) vừa «cùng nhóm Áo» ⇒ trước đây hai thẻ y hệt bộ món
        const gioCu = gioHang
        gioHang = [...GIO_HANG, ...['d7', 'd8', 'd9'].flatMap(d => [{ don: d, ma: '1001', sl: 1, tong: 180_000 }, { don: d, ma: '1002', sl: 1, tong: 180_000 }])]
        const gTrung = await goiYCombo(m.ctx, { ch: CH, pol: polI })
        gioHang = gioCu
        const boAo = gTrung.goiY.filter(x => x.loai === 'combo' && (x.mon || []).map(mm => mm.itemId).sort().join() === '1001,1002')
        dung('I10b một bộ món chỉ MỘT thẻ gợi ý dù nhiều nguồn cùng ra (giữ thẻ điểm cao nhất)',
            boAo.length === 1 && boAo[0].diem === Math.max(...boAo.map(x => x.diem)) && gTrung.goiY.every((x, i) => i === 0 || gTrung.goiY[i - 1].diem >= x.diem), boAo.map(x => [x.nguon, x.diem]))
    }
    tao = await taoComboThat(m)
    const idChu = ++shop.seq
    shop.combo.set(idChu, { id: idChu, name: 'Combo chủ shop tự tạo', start: Date.now() + GIO, end: Date.now() + 3 * NGAY, rule: { rule_type: 1, min_amount: 3, fix_price: 300_000 }, limit: 2, items: new Map() })
    let st = await xayTrangThaiCombo(m.ctx)
    const dealSt = st.deals.find((d: any) => d.planId === tao.r.id)
    dung('I11 trạng thái tab: gian, chính sách, gợi ý, chương trình Pilot (sắp chạy), giới hạn', st.channel?.id === 'chA' && st.policy.enabled === true && st.policy.tuLap === false && st.suggestions.length > 0
        && dealSt?.trangThai === 'sap-chay' && dealSt?.mon.join() === '1001,1002' && st.limits.dealsPerChannel === TRAN_DEAL_PILOT_MOI_GIAN && st.machineBlocked === null && st.shopDeals === null, { ...st, plans: undefined, suggestions: st.suggestions.length })
    {
        // chương trình vừa tạo (sắp chạy) giữ 1001 + 1002 ⇒ gợi ý có hai mã này máy tự lập bỏ qua ⇒ giao diện phải nói ra.
        // Gian giả nhỏ: mọi gợi ý đều dính 1001/1002 ⇒ đánh dấu hết.
        const tenCt = String(tao.k.data?.ten)
        const coMon = (x: any, ma: string[]) => [...(x.mon || []), ...(x.monChinh || []), ...(x.monPhu || [])].some((mm: any) => ma.includes(String(mm.itemId)))
        const hetDanhDau = st.suggestions.every((x: any) => coMon(x, ['1001', '1002']) ? x.trungVoi?.includes(tenCt) : !x.trungVoi)
        // đổi tạm món của chương trình sang chỉ 1009 (món kèm rẻ) ⇒ chỉ thẻ có 1009 bị đánh dấu, và dồn xuống cuối
        const kTam: any = m.kho._keHoach.find((x: any) => x.id === tao.r.id)
        const vaoCu = kTam.result.vao
        kTam.result.vao = ['1009']
        const st2 = await xayTrangThaiCombo(m.ctx)
        kTam.result.vao = vaoCu
        const trung = st2.suggestions.filter((x: any) => coMon(x, ['1009'])), dau = st2.suggestions.findIndex((x: any) => !!x.trungVoi)
        dung('I11b gợi ý có món đang trong chương trình Pilot còn hiệu lực ⇒ đánh dấu trungVoi + dồn xuống cuối (máy tự lập cũng bỏ qua)',
            hetDanhDau && trung.length > 0 && trung.length < st2.suggestions.length && trung.every((x: any) => x.trungVoi?.includes(tenCt))
            && dau === st2.suggestions.length - trung.length && st2.suggestions.slice(0, dau).every((x: any) => !x.trungVoi),
            st2.suggestions.map((x: any) => [x.ten, x.trungVoi]))
    }
    st = await xayTrangThaiCombo(m.ctx, { live: true })
    const cuaPilot = st.shopDeals?.combo.find((c: any) => c.id === tao.r.result.dealId), cuaChu = st.shopDeals?.combo.find((c: any) => c.id === idChu)
    dung('I12 xem LIVE: chương trình trên Shopee đánh dấu của Pilot / của chủ shop', cuaPilot?.cuaPilot === true && cuaPilot?.moTa === 'mua 2 giảm 10%' && cuaChu?.cuaPilot === false, st.shopDeals)
    await datKhanCap(m.doi, { bat: true, lyDo: 'thử', nguoi: 'chu' })
    st = await xayTrangThaiCombo(m.ctx)
    await datKhanCap(m.doi, { bat: false, nguoi: 'chu' })
    dung('I13 đang dừng khẩn cấp ⇒ tab hiện lý do máy bị dừng', /DỪNG KHẨN CẤP/.test(String(st.machineBlocked)), st.machineBlocked)

    // ═══ J. Nối dây ═════════════════════════════════════════════════════════════
    muc('J. Nối dây')
    const doc = (p: string) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8')
    const route = doc('src/routes/shopeePilot.ts')
    dung('J1 GET /combo-state gắn chanXem (quyền xem Pilot có số tiền)', /router\.get\('\/combo-state', authMiddleware, chanChuaBat, chanXem/.test(route))
    dung('J2 combo-plan / combo-fix là thao tác GHI (khoá read,write + quản lý)', /'combo-plan': \{\s*ghi: true/.test(route) && /'combo-fix': \{\s*ghi: true/.test(route))
    const pilot = doc('src/lib/shopeePilot.ts')
    dung('J3 thucThi: máy bị dừng ⇒ ném trước khi giành kế hoạch; combo-sua miễn trần ghi', /if \(tuyChon\.tuDong === true && may\.chanMay\) throw new ToolError\(may\.chanMay\)/.test(pilot) && /if \(plan\.kind !== 'combo-sua'\) await conLuotGhi/.test(pilot))
    const thanChuKy = pilot.slice(pilot.indexOf('export async function chayChuKy'), pilot.indexOf('m.chuKyCombo(ctx') + 80)
    dung('J4 chayChuKy: tuDong = Tự động && máy không bị dừng, truyền vào chuKyCombo khi bật combo', /const tuDong = cheDo === 'auto' && !may\.chanMay/.test(thanChuKy) && /if \(pol\.automation\.combo\?\.enabled\)/.test(thanChuKy) && /chuKyCombo\(ctx, \{ cfg, ch, tuDong/.test(thanChuKy))
    const bo = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    dung('J5 combo / API khuyến mãi không tự gọi mạng (chỉ qua dịch vụ Shopee)', !/(^|[^.\w])fetch\(|axios|https?\.request/.test(bo(doc('src/lib/comboPilot.ts'))) && !/(^|[^.\w])fetch\(|axios|https?\.request/.test(bo(doc('src/lib/shopeeKhuyenMaiApi.ts'))))
}

main()
    .then(() => { console.log(`\n${dat} đạt, ${loi} hỏng`); process.exit(loi ? 1 : 0) })
    .catch(e => { console.error('✗ bộ kiểm gãy:', e); console.log(`\n${dat} đạt, ${loi + 1} hỏng`); process.exit(1) })
