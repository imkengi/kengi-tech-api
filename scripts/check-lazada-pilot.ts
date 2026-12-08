/* Kiểm chứng LAZADA PILOT (14/11/2026) — npm run check:lazada-pilot
 *
 * Kho kế hoạch trong bộ nhớ + prisma giả (theo `select`) + Lazada giả ghi lại mọi lời gọi + đồng hồ giả. Không gọi mạng, không
 * đụng CSDL. Canh:
 *  1. Chính sách: phần chung kẹp như Shopee Pilot; mặc định đổi giá BẬT, đẩy tồn TẮT, 10 SKU / chu kỳ. Chính sách cho nút tay
 *     "Đẩy giá lên sàn": chưa có bảng ⇒ mặc định (không tạo bảng), đọc hỏng ⇒ NÉM.
 *  2. SKU sống: khoá SKU, giá gốc / khuyến mãi, phân loại, trạng thái; lỗi token ≠ "IP whitelist" ≠ mất mạng.
 *  3. Trạng thái: MỖI SKU một dòng đọc thẳng Lazada; giá vốn SKU đại diện theo mã kho đã nối, phân loại khác theo SellerSku; SKU
 *     khuyến mãi / tắt / mã chưa đồng bộ / chưa nối ⇒ không đổi giá; đọc hỏng ⇒ readError + bản lưu, không dòng nào lập được;
 *     bản đọc ≤ 5 phút dùng lại; phân loại đang bán không bị kể "chưa có trên gian"; trạng thái không ghi gì.
 *  4. Kế hoạch: dưới sàn / vượt biên độ (trừ nâng lên sàn) / khuyến mãi / SKU tắt / thiếu giá vốn / mã nhiều phân loại không chọn
 *     SKU / giá 0 / đọc hỏng / chưa biết phí ⇒ từ chối; khoá idempotency.
 *  5. Thực thi: Xem trước KHÔNG gọi Lazada; Tự động gọi ĐÚNG MỘT lần (hai tab cùng bấm), đúng SkuId + SellerSku; giá Lazada đổi /
 *     SellerSku đổi / mất giá vốn / sàn tăng / SKU vừa khuyến mãi ⇒ không ghi; mất mạng ⇒ 'uncertain'; token ⇒ cờ; "IP whitelist"
 *     không phải token; trần ghi / ngày; chỉ SKU đại diện sửa giá lưu; phí chưa đủ tin ⇒ máy chỉ TĂNG, người duyệt thì hạ được.
 *  6. Chu kỳ: Xem trước chỉ lập nháp, đọc Lazada MỘT lần; sang Tự động thì huỷ nháp cũ + ghi; nghỉ 24 giờ; giá người sửa ⇒ để yên 7
 *     ngày; chưa biết phí ⇒ MỘT dòng, không đọc Lazada, đẩy tồn vẫn chạy; đọc hỏng ⇒ MỘT dòng; token (đọc / ghi / làm mới) ⇒ MỘT
 *     dòng 'token', dừng ghi; hết lượt ghi ⇒ MỘT dòng (cần người khi còn SKU dưới sàn); trần mỗi chu kỳ; phí khai ⇒ hạ giá chờ
 *     người; dọn nháp (3 ngày, người huỷ 14 ngày, nháp người lập để yên); 'running' quá 1 giờ ⇒ 'uncertain'; đẩy tồn; đồng bộ
 *     danh mục cũ.
 *  7. Lịch; cửa hàng bật tiện ích mà CHƯA mở trang (bảng chưa có) ⇒ 'chua-cau-hinh' êm: chỉ câu dò to_regclass, không câu nào
 *     đụng bảng thiếu (Prisma khỏi in 42P01 mỗi phút), ≤ MỘT dòng info / cửa hàng / tiến trình; bảng có ⇒ y như cũ; lỗi khác ⇒ ném.
 *  8. Kiểm kết nối (chỉ đọc), làm mới token.  9. Tiện ích lazada_pilot chỉ-quản-trị + nối dây (soát mã nguồn).
 * 10. Lãi riêng theo nhóm / mã hàng (08/12/2026): trạng thái / kế hoạch / thực thi (đọc lại quy tắc) / chu kỳ theo quy tắc của
 *     chính SKU; mã thắng nhóm, nhóm cha phủ nhóm con; SKU đại diện không lan sang phân loại khác; form chung không đè; trần 500;
 *     cảnh báo sàn riêng thấp hơn sàn chung; cùng khoá với nút «Đẩy giá lên sàn»; soát nguồn mọi chỗ tính giá đi qua polSku.
 * 11. Trợ lý AI quản giá Lazada — tool lazada_* (08/12/2026): đăng ký (bộ MCP, tool nhạy cảm, tiện ích, cửa quyền XEM của trang);
 *     tiện ích chưa bật ⇒ chặn trước khi chạm CSDL; shop_info / review / suggest CHỈ ĐỌC; update: Xem trước / Trung tâm Pilot dừng
 *     ⇒ chỉ NHÁP; Tự động ⇒ ghi ĐÚNG MỘT lần, gọi lại không ghi lần hai; rào như chu kỳ (nháp chờ, người huỷ 14 ngày, giá người
 *     sửa tay, nghỉ 24 giờ trừ nâng lên sàn); phí chưa đủ tin ⇒ hạ thành nháp chờ người; trần ghi / ngày; khuyến mãi; mất mạng ⇒
 *     KHÔNG RÕ (gọi lại không ghi); hỏng ⇒ lượt thử mới; token ⇒ câu uỷ quyền lại.
 */
import * as fs from 'fs'
import * as path from 'path'
import {
    khoBoNhoLazada, chuanHoaChinhSachLazada, docChinhSachLazada, xayTrangThaiLazada, taoKeHoachGiaLazada, thucThiLazada,
    chayChuKyLazada, luuCauHinhLazada, huyKeHoachLazada, chayTheoLichLazada, kiemKetNoiLazada, moDichVuLazada,
    laLoiTokenLazada, skuTuMaLazada, khoaSkuLazada, xoaBoNhoDocLazada, LoiKhuyenMaiLazada, LoiHetLuotGhi,
    luuLaiRiengLazada, xoaLaiRiengLazada, timHangKhoLazada, polSku,
    doiGiaLazadaQuaPilot, thongTinLazadaChoAi, soatSkuLazadaChoAi, tinhGiaSkuLazadaChoAi, LoiKhongRoLazada, LoiTokenLazada,
    type NgCanhLazada, type DichVuLazada,
} from '../src/lib/lazadaPilot'
import { LAZADA_TOOLS, LAZADA_TOOL_NHAY_CAM } from '../src/routes/mcpLazadaTools'
import { TOOL_LAZADA_PILOT, toolAiBiChan } from '../src/lib/quyenToolAi'
import { polCua, khoaListing } from '../src/lib/laiRiengPilot'
import { LazadaService } from '../src/services/platforms/lazada'
import { xoaDemPhiTheoNganh } from '../src/lib/shopeeTuQuan'
import { viecCanNguoi, ketQuaDeBao } from '../src/lib/pilotBaoChuShop'
import { dauNgayVN } from '../src/lib/shopeePilot'
import { ToolError } from '../src/lib/mcpTypes'
import { khoDoiBoNho, datKhanCap, suaGianDoi } from '../src/lib/pilotDoi'
import { lyDoChanPilot, datDemTienIch, giuTienIchQuanTri, TIEN_ICH_LAZADA_PILOT } from '../src/lib/tienIchCuaHang'

let loi = 0, dat = 0
const dung = (ten: string, ok: boolean, chiTiet = '') => { ok ? dat++ : loi++; console.log(`${ok ? '✓' : '✗'} ${ten}${chiTiet && !ok ? ' — ' + chiTiet : ''}`) }
const nem = async (f: () => Promise<any>) => { try { await f(); return null } catch (e: any) { return e } }

const GIO = 3600_000, NGAY = 86400_000
const NOW = dauNgayVN(Date.now()) + 9 * GIO
let bayGio = NOW

function chon(o: any, sel: any): any {
    if (!o) return o
    if (!sel) return { ...o }
    const ra: any = {}
    for (const [k, v] of Object.entries(sel)) {
        if (!v) continue
        const g = o[k]
        if (v && typeof v === 'object' && (v as any).select) ra[k] = Array.isArray(g) ? g.map((x: any) => chon(x, (v as any).select)) : g
        else ra[k] = g
    }
    return ra
}

/* ── Dữ liệu cửa hàng ── */
let kenh: any[] = []
let listing: any[] = []
let hang: any[] = []
let donPhi: Record<string, { giaBan: number; phi: number }[]> = {}
/** số bán 14 ngày (dòng kiểu cũ { sku, sl } — lib/shopeeThaoTac.soBan14Ngay đọc được) */
let daBan: any[] = []
/** câu lệnh tạo bảng prisma giả nhận — canh "không tạo bảng hộ" */
const taoBang: string[] = []

/**
 * Gian Lazada lz1 (+ gian Shopee sp1 phải bị bỏ qua). Phí đo: `soDon` đơn 14% + 3.000đ ⇒ hàng vốn 100.000đ: đề xuất 146.000 /
 * sàn 127.200 (hộ kinh doanh, như bộ kiểm Shopee / TikTok Pilot). Ít hơn 8 đơn: ô «Phí sàn (%)» 6 = CHƯA BIẾT PHÍ; khác 6 = KHAI.
 *   101 OC4  một SKU, vốn 100k, đang bán 120k < sàn ⇒ chu kỳ nâng lên 132k (+10%)
 *   202 Áo thun ba phân loại: AO-S (SKU lưu của listing, mã kho đã nối p3 vốn 40k), AO-M (mã kho TRÙNG SellerSku, vốn 50k),
 *       AO-L (không mã kho nào)
 *   303 KM   special_price 120k < giá gốc 150k, vốn 100k ⇒ giá khách trả DƯỚI sàn — Pilot để yên, báo chủ shop
 *   404 TAT  mã inactive trên Lazada
 *   505 MOI  có trên Lazada, chưa đồng bộ vào hệ thống
 */
function datLai(soDon = 40, them: { commissionRate?: number } = {}) {
    kenh = [
        { id: 'lz1', name: 'Kengi Lazada', platform: 'lazada', shopId: 'VN1A', accessToken: 'tok', refreshToken: 'r', apiKey: 'k', apiSecret: 's', commissionRate: them.commissionRate ?? 6, tokenExpiresAt: new Date(NOW + 3 * NGAY), createdAt: new Date(1) },
        { id: 'sp1', name: 'Kengi Shopee', platform: 'shopee', shopId: '8001', accessToken: 'tok', commissionRate: 6, createdAt: new Date(0) },
    ]
    const dongBo = new Date(NOW - 10 * 60_000)
    const l = (id: string, ma: string, ten: string, sku: string, price: number, localProductId: string | null, them2: any = {}) =>
        ({ id, channelId: 'lz1', categoryId: '601', platformProductId: ma, name: ten, sku, price, stock: 5, status: 'NORMAL', localProductId, imageUrl: null, updatedAt: new Date(5), syncedAt: dongBo, ...them2 })
    listing = [
        l('op1', '101', 'Ổ cắm điện 4 lỗ', 'OC4', 120000, 'p1', { updatedAt: new Date(5) }),
        l('op2', '202', 'Áo thun', 'AO-S', 90000, 'p3', { updatedAt: new Date(4), stock: 15 }),
        l('op3', '303', 'Bình khuyến mãi', 'KM', 150000, 'pKM', { updatedAt: new Date(3) }),
        l('op4', '404', 'Hàng đang tắt', 'TAT', 100000, 'pTAT', { updatedAt: new Date(2), status: 'UNLIST' }),
        // mã của gian SHOPEE cùng mã sàn 101 — Lazada Pilot không được đụng
        { ...l('opS', '101', 'Ổ cắm (Shopee)', 'OC4', 120000, 'p1'), channelId: 'sp1', updatedAt: new Date(9) },
    ]
    const sp = (id: string, sku: string, costPrice: number, stock = 10) => ({
        id, sku, name: sku, description: 'x', costPrice, sellingPrice: costPrice * 2, stock, productType: 'goods', mergedIntoId: null, bundleId: null,
        category: { name: 'Nhóm' }, _count: { images: 1 }, images: [{ url: `https://a/${id}.jpg` }],
    })
    // p3: mã kho của AO-S KHÁC SellerSku (nối tay) — chỉ đường "SKU đại diện dùng mã kho đã nối của listing" mới ra giá vốn
    hang = [sp('p1', 'OC4', 100000), sp('p3', 'AOTHUN-S', 40000), sp('pAM', 'AO-M', 50000), sp('pKM', 'KM', 100000), sp('pTAT', 'TAT', 50000), sp('p6', 'TUI', 45000, 60)]
    donPhi = { lz1: Array.from({ length: soDon }, (_, i) => { const g = 60000 + i * 10000; return { giaBan: g, phi: 0.14 * g + 3000 } }) }
    daBan = [{ sku: 'oc4', sl: 5 }, { sku: 'ao-s', sl: 3 }, { sku: 'ao-m', sl: 2 }]
    xoaDemPhiTheoNganh()
}

const prisma: any = {
    onlineChannel: {
        findMany: async ({ where, select }: any) => kenh.filter(c => !where?.platform || c.platform === where.platform)
            .sort((a, b) => a.createdAt - b.createdAt).map(c => chon(c, select)),
        findUnique: async ({ where }: any) => kenh.find(c => c.id === where.id) || null,
        update: async () => ({}),
    },
    onlineProduct: {
        findMany: async ({ where, select, take }: any) => listing.filter(l => l.channelId === where.channelId)
            .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, take ?? 1e9).map(l => chon(l, select)),
        // đồng bộ danh mục (lib/shopeeTuQuan.luuDanhMucSan) — đóng dấu theo đồng hồ giả
        upsert: async ({ where, create, update }: any) => {
            const k = where.channelId_platformProductId
            const l = listing.find(x => x.channelId === k.channelId && x.platformProductId === k.platformProductId)
            if (l) { Object.assign(l, update, { syncedAt: new Date(bayGio) }); return l }
            const moi = { id: `op-${k.platformProductId}`, localProductId: null, updatedAt: new Date(bayGio), ...create, syncedAt: new Date(bayGio) }
            listing.push(moi)
            return moi
        },
        findFirst: async ({ where, orderBy, select }: any) => {
            let ds = listing.filter(l => l.channelId === where.channelId && (!where.platformProductId || l.platformProductId === where.platformProductId)
                && (!where.syncedAt || l.syncedAt != null))
            if (orderBy?.syncedAt) ds = [...ds].sort((a, b) => +b.syncedAt - +a.syncedAt)
            return ds[0] ? (select ? chon(ds[0], select) : ds[0]) : null
        },
        update: async ({ where, data }: any) => { const l = listing.find(x => x.id === where.id); if (l) Object.assign(l, data); return l },
        count: async ({ where }: any) => listing.filter(l => l.channelId === where.channelId).length,
    },
    product: {
        findMany: async ({ where, select, take }: any) => hang.filter(h => h.productType === 'goods' && !h.mergedIntoId && !h.bundleId
            && (where?.stock?.gt === undefined || h.stock > where.stock.gt)
            // tìm mã (timHangKhoLazada): tên / SKU chứa từ khoá, không phân biệt hoa thường
            && (!where?.OR || where.OR.some((d: any) => (d.name?.contains && h.name.toLowerCase().includes(d.name.contains.toLowerCase()))
                || (d.sku?.contains && h.sku.toLowerCase().includes(d.sku.contains.toLowerCase())))))
            .sort((a, b) => b.stock - a.stock).slice(0, take ?? 1e9).map(h => chon(h, select)),
    },
    skuMapping: { findMany: async () => [] },
    storeSettings: { findFirst: async ({ select }: any = {}) => chon({ businessType: 'household', khoMeMa: null }, select) },
    $executeRawUnsafe: async (sql: string) => { taoBang.push(sql); return 0 },
    $queryRawUnsafe: async (sql: string, ...v: any[]) => {
        if (sql.includes('AS nganh')) return (donPhi[v[0]] || []).map(d => ({ ...d, nganh: '601' }))
        if (sql.includes('"OnlineOrder" o') && sql.includes('platformFee')) return (v[0] as string[]).flatMap(id => donPhi[id] || [])
        if (sql.includes('"OnlineOrderItem"')) return daBan.map(d => ({ ...d }))
        if (sql.includes('FROM "Product"')) {
            const ids: string[] = v[0] || [], skus: string[] = v[1] || []
            // nhomHang / nhomCha1 = cột COT_NHOM_SQL (lãi riêng theo nhóm hàng kho, mục 10)
            return hang.filter(h => ids.includes(h.id) || skus.includes(h.sku.toLowerCase()))
                .map(h => ({ id: h.id, sku: h.sku, name: h.name, description: h.description, costPrice: h.costPrice, mergedIntoId: null, mergedRate: 1, nhomHang: h.category?.name ?? null, nhomCha1: h.nhomCha1 ?? null, nhomCha2: null }))
        }
        return []
    },
}

/* ── Lazada giả (hình GetProducts đo thật 13/11/2026, rút gọn) ── */
const goi: any[] = []
let items: any[] = []
let loiDoc: any = null
let loiGia: any = null
/** ghi giá thành công ⇒ giá trên Lazada giả đổi theo */
let giaSongTheoGhi = true
let loiLamMoi: string | null = null
let coFetch = false
const skuLz = (SkuId: number | null, SellerSku: string, price: number, them: any = {}) =>
    ({ ...(SkuId != null ? { SkuId } : {}), SellerSku, price, Status: 'active', quantity: 5, Images: [], saleProp: {}, ...them })
const maLz = (item_id: number, ten: string, skus: any[], them: any = {}) =>
    ({ item_id, primary_category: 601, attributes: { name: ten }, status: 'Active', skus, images: [], ...them })
function datLazada() {
    items = [
        maLz(101, 'Ổ cắm điện 4 lỗ', [skuLz(1011, 'OC4', 120000)]),
        maLz(202, 'Áo thun', [
            skuLz(2021, 'AO-S', 90000, { saleProp: { size: 'S' } }),
            skuLz(2022, 'AO-M', 95000, { saleProp: { size: 'M' } }),
            skuLz(2023, 'AO-L', 99000, { saleProp: { size: 'L' } }),
        ]),
        maLz(303, 'Bình khuyến mãi', [skuLz(3031, 'KM', 150000, { special_price: 120000 })]),
        maLz(404, 'Hàng đang tắt', [skuLz(4041, 'TAT', 100000)], { status: 'inactive' }),
        maLz(505, 'Mã chưa đồng bộ', [skuLz(5051, 'MOI', 100000)]),
    ]
    loiDoc = null; loiGia = null; giaSongTheoGhi = true; loiLamMoi = null; coFetch = false
    xoaBoNhoDocLazada(prisma)
}
const lzGia = async (): Promise<DichVuLazada> => {
    const fb: DichVuLazada = {
        testConnection: async () => ({ success: true, shopName: 'Kengi Lazada' }),
        docSanPhamTho: async () => {
            goi.push(['doc'])
            if (loiDoc) throw loiDoc
            return { items: JSON.parse(JSON.stringify(items)), tong: items.length }
        },
        updatePrice: async (itemId: string, price: number, skuId?: string, sellerSku?: string) => {
            goi.push(['price', itemId, price, skuId, sellerSku])
            if (loiGia) throw loiGia
            if (giaSongTheoGhi) {
                const s = items.find(i => String(i.item_id) === itemId)?.skus.find((x: any) => String(x.SkuId) === skuId)
                if (s) s.price = price
            }
        },
        docGiaoDichTaiChinh: async (o: any) => { goi.push(['taichinh', o]); return { dong: [{ a: 1 }, { a: 2 }] } },
        ...(coFetch ? {
            fetchProducts: async () => { goi.push(['fetch']); return { products: items.map(it => LazadaService.chuyenSanPham(it)).filter(Boolean) as any[] } },
        } : {}),
    }
    if (loiLamMoi) fb.loiLamMoiToken = loiLamMoi
    return fb
}
const doc = () => goi.filter(g => g[0] === 'doc')
const ghiLz = () => goi.filter(g => g[0] === 'price')
/** SKU thô trên Lazada giả theo SellerSku */
const skuCua = (sellerSku: string): any => {
    for (const it of items) for (const s of it.skus) if (s.SellerSku === sellerSku) return s
    throw new Error(`Lazada giả không có SKU ${sellerSku}`)
}
/** sửa dữ liệu Lazada giả rồi bỏ bản đọc nhớ — lần sau đọc lại */
const doiSan = (f: () => void) => { f(); xoaBoNhoDocLazada(prisma) }
const daySo: any[] = []
const dayTonGia = async (_p: any, channelId: string, o: { dryRun?: boolean }) => {
    daySo.push({ channelId, ...o })
    return o.dryRun ? { ok: true, data: { seDay: 3, seBoQua: 7 } } : { ok: true, data: { pushed: 3, skipped: 7, failed: 0 } }
}

type Kho = ReturnType<typeof khoBoNhoLazada>
const khoMoi = (): Kho => khoBoNhoLazada(() => bayGio)
function ngCanh(kho: Kho = khoMoi()): NgCanhLazada & { kho: Kho } {
    return { prisma, kho, nguoi: 'chu@shop', taoLazada: lzGia, dayTon: dayTonGia, bayGio: () => bayGio } as any
}
const dongSku = (st: any, sku: string) => st.products.find((p: any) => p.sellerSku === sku)
const listingCua = (id: string) => listing.find(l => l.id === id)
const json = (x: any) => JSON.stringify(x).slice(0, 1500)

async function main() {
    // ─── 1. Chính sách ───────────────────────────────────────────────────────────
    {
        const c = chuanHoaChinhSachLazada({ targetMarginRate: 0.02, minMarginRate: 0.08, maxWritesPerDay: -5, maxRepricePerCycle: 99, automation: { syncStock: true } })
        dung('1a. mục tiêu không dưới biên tối thiểu, số âm kẹp (như Shopee Pilot)', c.targetMarginRate === 0.08 && c.maxWritesPerDay === 1)
        dung('1b. đổi giá mỗi chu kỳ ≤ 50 SKU; bật đẩy tồn giữ, đổi giá mặc định bật', c.maxRepricePerCycle === 50 && c.automation.syncStock === true && c.automation.reprice === true)
        const m = chuanHoaChinhSachLazada({})
        dung('1c. mặc định: đẩy tồn TẮT, 10 SKU / chu kỳ, sàn 5%, mục tiêu 15%, biên độ 10%, 50 lượt ghi / ngày',
            m.automation.syncStock === false && m.maxRepricePerCycle === 10 && m.minMarginRate === 0.05 && m.targetMarginRate === 0.15 && m.maxPriceChangeRate === 0.1 && m.maxWritesPerDay === 50)
        dung('1d. maxRepricePerCycle âm ⇒ 0 (chu kỳ không đổi giá)', chuanHoaChinhSachLazada({ maxRepricePerCycle: -3 }).maxRepricePerCycle === 0)
        const pz = (f: () => any) => ({ $queryRawUnsafe: async () => f(), $executeRawUnsafe: async (sql: string) => { taoBang.push(sql); return 0 } })
        taoBang.length = 0
        const thieu = await docChinhSachLazada(pz(() => { throw Object.assign(new Error('relation "LazadaPilotConfig" does not exist'), { meta: { code: '42P01' } }) }))
        dung('1e. nút "Đẩy giá": chưa từng dùng Pilot (chưa có bảng) ⇒ chính sách mặc định, KHÔNG tạo bảng hộ', thieu.minMarginRate === 0.05 && thieu.maxRepricePerCycle === 10 && taoBang.length === 0)
        const hong = await nem(() => docChinhSachLazada(pz(() => { throw new Error('Connection terminated unexpectedly') })))
        dung('1f. đọc chính sách hỏng vì lý do khác ⇒ NÉM (không rơi về mặc định có thể lỏng hơn)', hong instanceof ToolError && /Không đọc được chính sách Lazada Pilot/.test(hong.message), hong?.message)
        const daLuu = await docChinhSachLazada(pz(() => [{ policy: JSON.stringify({ minMarginRate: 0.2, targetMarginRate: 0.3 }) }]))
        dung('1g. đã lưu ⇒ đọc đúng', daLuu.minMarginRate === 0.2 && daLuu.targetMarginRate === 0.3)
    }

    // ─── 2. SKU sống + nhận lỗi token ────────────────────────────────────────────
    {
        const ds = skuTuMaLazada(maLz(202, 'Áo thun', [
            skuLz(2021, 'AO-S', 90000, { saleProp: { size: 'S', mau: 'Đỏ' } }),
            skuLz(null, 'AO-X', 0, { special_price: '0' }),
            skuLz(2023, 'AO-L', 99000, { special_price: 80000, Status: 'inactive' }),
        ]))
        dung('2a. khoá SKU = item:SkuId; thiếu SkuId ⇒ item:s:SellerSku', ds[0].khoa === '202:2021' && ds[1].khoa === '202:s:AO-X' && khoaSkuLazada(1, '', 'Z') === '1:s:Z', json(ds.map(s => s.khoa)))
        dung('2b. tên phân loại theo saleProp, số SKU, giá gốc rỗng ⇒ 0, special_price "0" = không khuyến mãi',
            ds[0].phanLoai === 'S / Đỏ' && ds[0].soSku === 3 && ds[1].giaGoc === 0 && ds[1].giaKm === 0 && ds[2].giaKm === 80000, json(ds))
        dung('2c. trạng thái: mã Active ⇒ NORMAL, SKU giữ Status thô', ds[0].trangThaiMa === 'NORMAL' && ds[2].trangThaiSku === 'inactive')
        const mot = skuTuMaLazada(maLz(101, 'Ổ cắm', [skuLz(1011, 'OC4', 120000)], { status: 'inactive' }))
        dung('2d. mã một SKU: không tên phân loại; mã inactive ⇒ UNLIST', mot[0].phanLoai === '' && mot[0].soSku === 1 && mot[0].trangThaiMa === 'UNLIST')
        dung('2e. lỗi token Lazada (IllegalAccessToken / InvalidToken / AccessTokenExpire / làm mới hỏng) ⇒ cần uỷ quyền lại',
            ['Lazada từ chối kênh: [IllegalAccessToken] The specified access token is invalid or expired', 'InvalidToken', 'AccessTokenExpire', 'Lazada refresh error: [IllegalRefreshToken] x']
                .every(m => laLoiTokenLazada(new Error(m))))
        dung('2f. "IP whitelist" / mất mạng / lỗi thường KHÔNG phải token (uỷ quyền lại không ích gì)',
            !laLoiTokenLazada(new Error('Lazada từ chối kênh: [AppWhiteIpLimit] IP whitelist check failed')) && !laLoiTokenLazada(new Error('fetch failed'))
            && !laLoiTokenLazada(new Error('Lazada price_quantity/update: [501] E501: Update product failed')))
    }

    // ─── 3. Trạng thái ───────────────────────────────────────────────────────────
    {
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const st = await xayTrangThaiLazada(ngCanh())
        dung('3a. tự chọn gian Lazada duy nhất (bỏ gian Shopee), mặc định Xem trước', st.status.shop?.id === 'lz1' && st.status.executionMode === 'preview' && st.status.channels.length === 1)
        dung('3b. MỖI SKU một dòng đọc thẳng Lazada (5 mã / 7 SKU), khoá item:SkuId',
            st.products.length === 7 && st.status.liveRead?.items === 5 && st.status.liveRead?.skus === 7 && dongSku(st, 'AO-M')?.key === '202:2022', json(st.status.liveRead))
        const oc = dongSku(st, 'OC4')
        dung('3c. giá đề xuất / sàn theo phí Lazada đo từ đơn (14% + 3.000đ ⇒ 146.000 / 127.200); giá đang bán = giá ĐỌC THẲNG',
            oc?.pricing.price === 146000 && oc?.pricing.floor === 127200 && oc?.currentPrice === 120000 && oc?.enabled === true, json(oc))
        dung('3d. phí đủ tin (40 đơn)', st.status.feeModel.trusted === true && st.status.feeModel.orders === 40, json(st.status.feeModel))
        const as = dongSku(st, 'AO-S'), am = dongSku(st, 'AO-M'), al = dongSku(st, 'AO-L')
        dung('3e. nhiều phân loại: SKU đại diện (AO-S) lấy giá vốn mã kho đã nối, phân loại khác (AO-M) theo mã kho TRÙNG SellerSku',
            as?.costPrice === 40000 && as?.enabled === true && am?.costPrice === 50000 && am?.enabled === true && am?.variant === 'M' && am?.skuCount === 3 && am?.mapped === true, json([as, am]))
        dung('3f. phân loại không trùng mã kho nào (AO-L) ⇒ chưa nối, không đổi giá', al?.mapped === false && al?.enabled === false && /Chưa nối/.test(al?.error || ''), json(al))
        const km = dongSku(st, 'KM')
        dung('3g. SKU có giá khuyến mãi ⇒ để yên; giá khách trả = special_price',
            km?.enabled === false && km?.promoPrice === 120000 && km?.customerPrice === 120000 && km?.currentPrice === 150000 && /giá khuyến mãi/.test(km?.error || ''), json(km))
        dung('3h. mã đang tắt trên Lazada ⇒ không đổi giá', dongSku(st, 'TAT')?.enabled === false && /UNLIST/.test(dongSku(st, 'TAT')?.error || ''))
        dung('3i. mã có trên Lazada mà chưa đồng bộ vào hệ thống ⇒ không đổi giá, bảo đồng bộ', dongSku(st, 'MOI')?.enabled === false && /Đồng bộ/.test(dongSku(st, 'MOI')?.error || ''))
        dung('3j. đã bán 14 ngày theo TỪNG SKU', as?.sold14 === 3 && am?.sold14 === 2 && oc?.sold14 === 5, json([as?.sold14, am?.sold14, oc?.sold14]))
        dung('3k. hàng kho chưa có trên gian (TUI) hiện; phân loại ĐANG BÁN trên Lazada (AO-M — listing chỉ lưu SKU đại diện) KHÔNG bị kể là chưa đăng',
            st.unlisted.some((u: any) => u.sku === 'TUI') && !st.unlisted.some((u: any) => u.sku === 'AO-M') && !st.unlisted.some((u: any) => u.sku === 'OC4'), json(st.unlisted.map((u: any) => u.sku)))
        dung('3l. trạng thái ĐỌC Lazada một lần, không ghi gì', doc().length === 1 && ghiLz().length === 0)
        await xayTrangThaiLazada(ngCanh())
        dung('3m. tải lại trong 5 phút ⇒ dùng bản đọc nhớ (không gọi Lazada lần hai)', doc().length === 1)
        bayGio = NOW + 6 * 60_000
        await xayTrangThaiLazada(ngCanh())
        dung('3n. quá 5 phút ⇒ đọc lại', doc().length === 2)
        bayGio = NOW
        dung('3o. hộ kinh doanh + chưa khai thuế ⇒ không nhắc thuế', !st.status.taxNote)

        datLazada(); loiDoc = new Error('Lazada products/get: [E0001] boom')
        const hong = await xayTrangThaiLazada(ngCanh())
        dung('3p. đọc Lazada hỏng ⇒ readError nói rõ, hiện theo bản lưu (4 mã), KHÔNG dòng nào lập kế hoạch được',
            /Không đọc được giá đang bán trên Lazada/.test(hong.status.readError || '') && hong.products.length === 4 && hong.products.every((p: any) => p.enabled === false), json(hong.status))
        datLazada(); loiDoc = new Error('Lazada từ chối kênh: [IllegalAccessToken] The specified access token is invalid or expired')
        const tk = await xayTrangThaiLazada(ngCanh())
        dung('3q. token hỏng ⇒ readError chỉ đường «Cấp lại quyền»', /Cấp lại quyền/.test(tk.status.readError || ''), tk.status.readError)

        datLazada()
        kenh.push({ id: 'lz2', name: 'Lazada 2', platform: 'lazada', shopId: 'VN2', accessToken: 'tok', commissionRate: 6, createdAt: new Date(2) })
        const hai = await xayTrangThaiLazada(ngCanh())
        dung('3r. hai gian Lazada chưa chọn ⇒ không đoán gian, bảo chọn', !hai.status.shop && /2 gian Lazada/.test(hai.status.notice || '') && hai.products.length === 0, json(hai.status))
        const sai = await nem(() => luuCauHinhLazada(ngCanh(), { channelId: 'sp1' }))
        dung('3s. chọn gian không phải Lazada của cửa hàng ⇒ từ chối', sai instanceof ToolError, sai?.message)
    }

    // ─── 4. Kế hoạch giá ─────────────────────────────────────────────────────────
    {
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const ctx = ngCanh()
        const k1 = await taoKeHoachGiaLazada(ctx, { itemId: '101', price: 132000 })
        dung('4a. mã một SKU: item_id là đủ; kế hoạch mang khoá SKU, SkuId, SellerSku, giá đang bán ĐỌC THẲNG, giá sàn',
            k1.status === 'draft' && k1.data.khoa === '101:1011' && k1.data.skuId === '1011' && k1.data.sellerSku === 'OC4' && k1.data.snapshot.price === 120000 && k1.data.economics.floor === 127200, json(k1.data))
        const duoi = await nem(() => taoKeHoachGiaLazada(ctx, { itemId: '101', price: 125000 }))
        dung('4b. dưới giá sàn ⇒ từ chối', duoi instanceof ToolError && /sàn/i.test(duoi.message), duoi?.message)
        const vuot = await nem(() => taoKeHoachGiaLazada(ctx, { itemId: '101', price: 140000 }))
        dung('4c. đổi quá biên độ 10% so với giá ĐỌC THẲNG (120.000) ⇒ từ chối', vuot instanceof ToolError && /vượt biên độ/.test(vuot.message), vuot?.message)
        const am = await taoKeHoachGiaLazada(ctx, { itemId: '202', sellerSku: 'ao-m', price: 100000 })
        dung('4d. phân loại chọn theo SellerSku (không phân biệt hoa thường) ⇒ đúng SkuId, giá vốn RIÊNG (50.000)',
            am.data.skuId === '2022' && am.data.sellerSku === 'AO-M' && am.data.variant === 'M' && am.data.economics.cost === 50000 && am.data.snapshot.price === 95000, json(am.data))
        const khongChon = await nem(() => taoKeHoachGiaLazada(ctx, { itemId: '202', price: 95000 }))
        dung('4e. mã nhiều phân loại mà không chọn SKU ⇒ từ chối, nói đúng việc (không phải "Lazada không trả SKU")', khongChon instanceof ToolError && /3 SKU/.test(khongChon.message), khongChon?.message)
        const al = await nem(() => taoKeHoachGiaLazada(ctx, { itemId: '202', skuId: '2023', price: 100000 }))
        dung('4f. SKU chưa có giá vốn ⇒ từ chối', al instanceof ToolError && /giá vốn/.test(al.message), al?.message)
        const km = await nem(() => taoKeHoachGiaLazada(ctx, { itemId: '303', price: 150000 }))
        dung('4g. SKU đang có giá khuyến mãi ⇒ từ chối (để yên cả hai chiều)', km instanceof LoiKhuyenMaiLazada && /khuyến mãi/.test(km.message), km?.message)
        const tat = await nem(() => taoKeHoachGiaLazada(ctx, { itemId: '404', price: 100000 }))
        dung('4h. SKU đang tắt ⇒ từ chối', tat instanceof ToolError && /UNLIST/.test(tat.message), tat?.message)
        const moi = await nem(() => taoKeHoachGiaLazada(ctx, { itemId: '505', price: 100000 }))
        dung('4i. mã chưa đồng bộ vào hệ thống ⇒ từ chối, bảo đồng bộ', moi instanceof ToolError && /Đồng bộ/.test(moi.message), moi?.message)
        const lap = await taoKeHoachGiaLazada(ctx, { itemId: '101', price: 132000, idempotencyKey: 'k-1' })
        const lap2 = await taoKeHoachGiaLazada(ctx, { itemId: '101', price: 131000, idempotencyKey: 'k-1' })
        dung('4j. khoá idempotency ⇒ cùng một kế hoạch', lap.id === lap2.id && lap2.data.price === 132000)
        dung('4k. lập kế hoạch KHÔNG ghi gì lên Lazada; các lần lập trong 60 giây dùng chung MỘT bản đọc', ghiLz().length === 0 && doc().length === 1, `doc=${doc().length}`)
        doiSan(() => { skuCua('OC4').price = 100000 })
        const len = await nem(() => taoKeHoachGiaLazada(ctx, { itemId: '101', price: 127200 }))
        const quaSan = await nem(() => taoKeHoachGiaLazada(ctx, { itemId: '101', price: 130000 }))
        dung('4l. đang dưới sàn: nâng THẲNG lên giá sàn được dù vượt biên độ (+27%); quá giá sàn thì vẫn theo biên độ',
            len === null && quaSan instanceof ToolError && /vượt biên độ/.test(quaSan.message), `${len?.message} | ${quaSan?.message}`)
        doiSan(() => { skuCua('OC4').price = 0 })
        const khong = await nem(() => taoKeHoachGiaLazada(ctx, { itemId: '101', price: 127200 }))
        dung('4m. Lazada trả giá gốc 0 / rỗng ⇒ từ chối (không có mốc biên độ)', khong instanceof ToolError && /giá gốc 0/.test(khong.message), khong?.message)
        doiSan(() => { skuCua('OC4').price = 120000; loiDoc = new Error('Lazada products/get: [E0001] boom') })
        const so = ctx.kho._keHoach.length
        const hong = await nem(() => taoKeHoachGiaLazada(ctx, { itemId: '101', price: 130000 }))
        dung('4n. đọc Lazada hỏng ⇒ từ chối, không lưu kế hoạch', hong instanceof ToolError && /Không đọc được giá đang bán/.test(hong.message) && ctx.kho._keHoach.length === so, hong?.message)
        doiSan(() => { loiDoc = new Error('Lazada từ chối kênh: [IllegalAccessToken] The specified access token is invalid or expired') })
        const tok = await nem(() => taoKeHoachGiaLazada(ctx, { itemId: '101', price: 130000 }))
        dung('4o. token hỏng lúc đọc ⇒ từ chối, chỉ đường «Cấp lại quyền»', tok instanceof ToolError && /Cấp lại quyền/.test(tok.message), tok?.message)
        datLai(5); datLazada()
        const cb = await nem(() => taoKeHoachGiaLazada(ngCanh(), { itemId: '101', price: 130000 }))
        dung('4p. CHƯA BIẾT PHÍ (5 đơn, ô phí còn 6% mặc định) ⇒ từ chối', cb instanceof ToolError && /Chưa biết phí/.test(cb.message), cb?.message)
    }

    // ─── 5. Thực thi ─────────────────────────────────────────────────────────────
    {
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const ctx = ngCanh()
        const k = await taoKeHoachGiaLazada(ctx, { itemId: '101', price: 132000 })
        const xem = await thucThiLazada(ctx, k.id)
        dung('5a. Xem trước: thực thi KHÔNG gọi Lazada, kế hoạch vẫn nháp', xem.executed === false && ghiLz().length === 0 && (await ctx.kho.layKeHoach(k.id))?.status === 'draft')
        await luuCauHinhLazada(ctx, { executionMode: 'auto' })
        await Promise.all([thucThiLazada(ctx, k.id), thucThiLazada(ctx, k.id)])
        const g = ghiLz()
        dung('5b. Tự động: hai tab bấm cùng lúc ⇒ Lazada được gọi ĐÚNG MỘT lần, đúng item + giá + SkuId + SellerSku',
            g.length === 1 && g[0][1] === '101' && g[0][2] === 132000 && g[0][3] === '1011' && g[0][4] === 'OC4', json(g))
        const kXong = await ctx.kho.layKeHoach(k.id)
        dung('5c. succeeded, sổ ghi một dòng price, giá lưu của SKU đại diện cập nhật — listing gian Shopee cùng mã sàn KHÔNG đổi',
            kXong?.status === 'succeeded' && ctx.kho._nhatKy.filter(w => w.action === 'price').length === 1
            && listingCua('op1')?.price === 132000 && listingCua('opS')?.price === 120000)
        dung('5c2. kết quả ghi đúng giá CŨ (120.000, đọc trước lần ghi) → giá mới — không lấy nhầm bản đọc nhớ đã sửa',
            kXong?.result?.old_price === 120000 && kXong?.result?.new_price === 132000 && kXong?.result?.sku_id === '1011', json(kXong?.result))
        const st5 = await xayTrangThaiLazada(ctx)
        dung('5c3. ghi xong ⇒ trang (bản đọc nhớ) hiện giá MỚI, không đọc lại Lazada', dongSku(st5, 'OC4')?.currentPrice === 132000 && doc().length === 1, `${dongSku(st5, 'OC4')?.currentPrice} doc=${doc().length}`)
        dung('5d. đổi cấu hình ghi sổ "config" nhưng KHÔNG ăn trần ghi / ngày', (await ctx.kho.demGhiTuLuc(dauNgayVN(bayGio))) === 1 && ctx.kho._nhatKy.some(w => w.action === 'config'))

        const kAm = await taoKeHoachGiaLazada(ctx, { itemId: '202', skuId: '2022', price: 100000 })
        await thucThiLazada(ctx, kAm.id)
        const gAm = ghiLz().at(-1)
        dung('5e. phân loại AO-M (không đại diện): ghi đúng SkuId 2022, KHÔNG sửa giá lưu của listing (giá của AO-S)',
            gAm?.[1] === '202' && gAm?.[3] === '2022' && gAm?.[4] === 'AO-M' && gAm?.[2] === 100000 && listingCua('op2')?.price === 90000, json(gAm))
        const kAs = await taoKeHoachGiaLazada(ctx, { itemId: '202', skuId: '2021', price: 95000 })
        await thucThiLazada(ctx, kAs.id)
        dung('5f. SKU đại diện AO-S ⇒ sửa giá lưu của listing', listingCua('op2')?.price === 95000)

        const so = () => ghiLz().length
        const kDoi = await taoKeHoachGiaLazada(ctx, { itemId: '202', skuId: '2022', price: 108000 })
        doiSan(() => { skuCua('AO-M').price = 125000 })   // người sửa trên Seller Center ⇒ 108.000 thành −13,6%
        let n = so()
        const rDoi = await thucThiLazada(ctx, kDoi.id)
        dung('5g. giá trên Lazada đổi từ lúc lập (vượt biên độ so với giá MỚI) ⇒ failed, không ghi', rDoi.status === 'failed' && /đã đổi từ lúc lập kế hoạch/.test(rDoi.result?.message || '') && so() === n, rDoi.result?.message)

        const kSku = await taoKeHoachGiaLazada(ctx, { itemId: '101', price: 138000 })
        doiSan(() => { skuCua('OC4').SellerSku = 'OC4-MOI' })
        n = so()
        const rSku = await thucThiLazada(ctx, kSku.id)
        dung('5h. SellerSku của SKU đổi trên Lazada ⇒ failed (giá vốn có thể khác), không ghi', rSku.status === 'failed' && /SellerSku/.test(rSku.result?.message || '') && so() === n, rSku.result?.message)
        doiSan(() => { skuCua('OC4-MOI').SellerSku = 'OC4' })

        const kVon = await taoKeHoachGiaLazada(ctx, { itemId: '101', price: 138000 })
        hang.find(h => h.id === 'p1')!.costPrice = 0
        n = so()
        const rVon = await thucThiLazada(ctx, kVon.id)
        dung('5i. mất giá vốn lúc thực thi ⇒ failed, không ghi', rVon.status === 'failed' && /giá vốn/.test(rVon.result?.message || '') && so() === n, rVon.result?.message)
        hang.find(h => h.id === 'p1')!.costPrice = 100000

        const kSan = await taoKeHoachGiaLazada(ctx, { itemId: '101', price: 138000 })
        hang.find(h => h.id === 'p1')!.costPrice = 120000   // sàn mới ~152.600 > 138.000
        n = so()
        const rSan = await thucThiLazada(ctx, kSan.id)
        dung('5j. giá vốn tăng ⇒ giá kế hoạch thành dưới sàn ⇒ failed, không ghi', rSan.status === 'failed' && /đã đổi từ lúc lập kế hoạch/.test(rSan.result?.message || '') && so() === n, rSan.result?.message)
        hang.find(h => h.id === 'p1')!.costPrice = 100000

        const kKm = await taoKeHoachGiaLazada(ctx, { itemId: '101', price: 138000 })
        doiSan(() => { skuCua('OC4').special_price = 125000 })
        n = so()
        const rKm = await thucThiLazada(ctx, kKm.id)
        dung('5k. SKU vừa có giá khuyến mãi lúc thực thi ⇒ skipped (không phải hỏng), không ghi', rKm.status === 'skipped' && rKm.result?.khuyenMai === true && so() === n, json(rKm.result))
        doiSan(() => { delete skuCua('OC4').special_price })

        const kMang = await taoKeHoachGiaLazada(ctx, { itemId: '101', price: 138000 })
        loiGia = new Error('fetch failed')
        const rMang = await thucThiLazada(ctx, kMang.id)
        dung('5l. mất mạng lúc gửi ⇒ uncertain, bảo kiểm Lazada Seller Center', rMang.status === 'uncertain' && /Lazada Seller Center/.test(rMang.result?.message || ''), json(rMang.result))
        const kTok = await taoKeHoachGiaLazada(ctx, { itemId: '101', price: 138000 })
        loiGia = new Error('Lazada từ chối kênh: [IllegalAccessToken] The specified access token is invalid or expired')
        const rTok = await thucThiLazada(ctx, kTok.id)
        dung('5m. Lazada báo token hỏng lúc ghi ⇒ failed + cờ loiToken (chu kỳ đổi thành MỘT dòng token)', rTok.status === 'failed' && rTok.result?.loiToken === true && /IllegalAccessToken/.test(rTok.result?.lyDoToken || ''), json(rTok.result))
        const kIp = await taoKeHoachGiaLazada(ctx, { itemId: '101', price: 138000 })
        loiGia = new Error('Lazada từ chối kênh: [AppWhiteIpLimit] IP whitelist check failed')
        const rIp = await thucThiLazada(ctx, kIp.id)
        dung('5n. "IP whitelist" ⇒ failed thường, KHÔNG cờ token', rIp.status === 'failed' && !rIp.result?.loiToken, json(rIp.result))
        loiGia = null

        loiLamMoi = 'Lazada refresh error: [IllegalRefreshToken] refresh token expired'
        const ctx2 = ngCanh(ctx.kho)   // lượt mới ⇒ mở dịch vụ lại, lần này làm mới token hỏng
        const kLm = await taoKeHoachGiaLazada(ctx2, { itemId: '101', price: 138000 })
        n = so()
        const rLm = await thucThiLazada(ctx2, kLm.id)
        dung('5o. làm mới token hỏng lúc mở dịch vụ ⇒ failed + cờ token, KHÔNG gọi Lazada, câu báo chỉ đường «Cấp lại quyền»',
            rLm.status === 'failed' && rLm.result?.loiToken === true && so() === n && /Cấp lại quyền/.test(rLm.result?.message || ''), json(rLm.result))
        loiLamMoi = null

        const daGhi = await ctx.kho.demGhiTuLuc(dauNgayVN(bayGio))
        await luuCauHinhLazada(ctx, { policy: { maxWritesPerDay: daGhi } })
        const kTran = await taoKeHoachGiaLazada(ctx, { itemId: '101', price: 138000 })
        n = so()
        const rTran = await nem(() => thucThiLazada(ctx, kTran.id))
        dung('5p. chạm trần thao tác ghi / ngày ⇒ dừng (LoiHetLuotGhi), kế hoạch vẫn nháp, không gọi Lazada',
            rTran instanceof LoiHetLuotGhi && (await ctx.kho.layKeHoach(kTran.id))?.status === 'draft' && so() === n, rTran?.message)
    }
    {
        // phí KHAI 25% (5 đơn — chưa đo được): sàn OC4 142.900 / đề xuất 167.000; AO-S sàn 57.200 / đề xuất 67.000
        datLai(5, { commissionRate: 25 }); datLazada(); goi.length = 0; bayGio = NOW
        const ctx = ngCanh()
        await luuCauHinhLazada(ctx, { executionMode: 'auto' })
        const kHa = await taoKeHoachGiaLazada(ctx, { itemId: '202', skuId: '2021', price: 81000 })
        dung('5q. phí KHAI (chưa đo) ⇒ kế hoạch mang cảnh báo phí chưa đủ tin', !!kHa.data.feeWarning, json(kHa.data))
        const rTay = await thucThiLazada(ctx, kHa.id)
        dung('5r. NGƯỜI duyệt HẠ giá với phí khai ⇒ được ghi', rTay.status === 'succeeded' && ghiLz().length === 1, json(rTay.result))
        const kMay = await taoKeHoachGiaLazada(ctx, { itemId: '202', skuId: '2021', price: 74000 })
        const rMay = await thucThiLazada(ctx, kMay.id, { tuDong: true })
        dung('5s. MÁY tự HẠ giá khi phí chưa đủ tin ⇒ failed "Không tự hạ giá", không ghi', rMay.status === 'failed' && /Không tự hạ giá/.test(rMay.result?.message || '') && ghiLz().length === 1, rMay.result?.message)
        const kTang = await taoKeHoachGiaLazada(ctx, { itemId: '101', price: 142900 })
        const rTang = await thucThiLazada(ctx, kTang.id, { tuDong: true })
        dung('5t. MÁY TĂNG giá khi phí chưa đủ tin ⇒ được ghi, kèm cảnh báo', rTang.status === 'succeeded' && /Chỉ được TĂNG giá/.test(rTang.result?.warning || '') && ghiLz().length === 2, json(rTang.result))
    }

    // ─── 6. Chu kỳ ───────────────────────────────────────────────────────────────
    {
        datLai(); datLazada(); goi.length = 0; daySo.length = 0; bayGio = NOW
        const ctx = ngCanh()
        const kq = await chayChuKyLazada(ctx)
        const nhap = ctx.kho._keHoach.filter(k => k.status === 'draft')
        dung('6a. Xem trước: chỉ lập nháp (OC4 120.000 → 132.000 vì dưới sàn), KHÔNG gọi ghi Lazada',
            ghiLz().length === 0 && nhap.length === 1 && nhap[0].data.khoa === '101:1011' && nhap[0].data.price === 132000 && String(nhap[0].idempotencyKey).startsWith('cycle:xem:'), json(kq.results))
        dung('6b. chu kỳ đọc Lazada ĐÚNG một lần cho cả gian', doc().length === 1)
        const kmDuoi = kq.results.find((r: any) => r.canNguoi && /DƯỚI GIÁ SÀN đang chạy giá khuyến mãi/.test(r.message))
        dung('6c. SKU khuyến mãi mà giá khách trả DƯỚI SÀN ⇒ dòng cần người (KM 120.000đ < sàn 127.200đ)', !!kmDuoi && /KM 120\.000đ < sàn 127\.200đ/.test(kmDuoi.message), json(kq.results))
        dung('6d. SKU khuyến mãi để yên (đếm), mã chưa đồng bộ nói ra, SKU tắt KHÔNG báo',
            kq.results.some((r: any) => /1 SKU đang có giá khuyến mãi/.test(r.message)) && kq.results.some((r: any) => /1 SKU của mã chưa đồng bộ/.test(r.message))
            && !kq.results.some((r: any) => /TAT/.test(r.message || '')), json(kq.results))
        dung('6e. đẩy tồn TẮT mặc định ⇒ không gọi', daySo.length === 0)
        const bao = viecCanNguoi(ketQuaDeBao({ ok: true, results: kq.results }, true).results).dong
        dung('6f. Xem trước: báo chủ shop KHÔNG kể nháp / khuyến mãi (chưa đụng sàn)', bao.length === 0, json(bao))
        const kq2 = await chayChuKyLazada(ngCanh(ctx.kho))
        dung('6g. Xem trước lần hai: nháp cũ GIỮ, không lập trùng, nói "đang có nháp chờ duyệt"',
            ctx.kho._keHoach.filter(k => k.status === 'draft').length === 1 && kq2.results.some((r: any) => /1 SKU đang có nháp chờ duyệt/.test(r.message)), json(kq2.results))

        await luuCauHinhLazada(ctx, { executionMode: 'auto' })
        const kq3 = await chayChuKyLazada(ngCanh(ctx.kho))
        const huy = ctx.kho._keHoach.find(k => String(k.idempotencyKey).startsWith('cycle:xem:'))
        const g = ghiLz()
        dung('6h. sang Tự động: nháp Xem trước tự huỷ (tuHuy) rồi lập lại + GHI đúng một lần, đúng SKU',
            huy?.status === 'cancelled' && huy?.result?.tuHuy === true && g.length === 1 && g[0][1] === '101' && g[0][2] === 132000 && g[0][3] === '1011'
            && kq3.results.some((r: any) => r.action === 'plan' && /Huỷ 1 nháp/.test(r.message)), json(kq3.results))
        const dong = kq3.results.find((r: any) => r.action === 'price' && r.sku === 'OC4')
        dung('6i. dòng kết quả: succeeded, giá cũ → giá mới + lý do', dong?.status === 'succeeded' && /120\.000đ → 132\.000đ: Đang dưới giá sàn/.test(dong?.message || ''), json(dong))
        dung('6j. Tự động: báo chủ shop có dòng SKU khuyến mãi dưới sàn (cần người)', viecCanNguoi(kq3.results).dong.some(d => /DƯỚI GIÁ SÀN/.test(d)))

        bayGio = NOW + 2 * GIO
        const kq4 = await chayChuKyLazada(ngCanh(ctx.kho))
        dung('6k. vừa đổi trong 24 giờ (132.000 đã trên sàn, lãi 8% < mục tiêu) ⇒ CHỜ, không ghi lần hai', ghiLz().length === 1 && kq4.results.some((r: any) => /1 SKU vừa đổi giá trong 24 giờ/.test(r.message)), json(kq4.results))
        bayGio = NOW + 25 * GIO
        const kq5 = await chayChuKyLazada(ngCanh(ctx.kho))
        dung('6l. quá 24 giờ tính từ lúc THỰC THI ⇒ đổi tiếp (132.000 → 145.000, tối đa +10%)', ghiLz().length === 2 && ghiLz()[1][2] === 145000, json(kq5.results))

        bayGio = NOW + 50 * GIO
        doiSan(() => { skuCua('OC4').price = 140000 })
        const kq6 = await chayChuKyLazada(ngCanh(ctx.kho))
        const ghiNho = ctx.kho._keHoach.find(k => k.status === 'skipped' && k.data?.nguoiSua)
        dung('6m. giá đang bán (140.000) ≠ giá Pilot ghi (145.000) ⇒ người sửa tay: để yên, KHÔNG ghi, nói tới ngày nào',
            ghiLz().length === 2 && ghiNho?.data?.nguoiSua?.gia === 140000 && ghiNho?.data?.nguoiSua?.giaPilot === 145000
            && kq6.results.some((r: any) => /1 SKU chủ shop vừa sửa giá tay trên Lazada — Pilot để yên tới/.test(r.message)), json(kq6.results))
        dung('6n. giá lưu của SKU đại diện theo giá người sửa', listingCua('op1')?.price === 140000)
        const st = await xayTrangThaiLazada(ngCanh(ctx.kho))
        dung('6o. trang: SKU mang hold "manual"; dòng ghi nhớ không lẫn vào danh sách kế hoạch', dongSku(st, 'OC4')?.hold?.reason === 'manual' && !st.plans.some((p: any) => p.id === ghiNho?.id), json(dongSku(st, 'OC4')?.hold))
        bayGio = NOW + 50 * GIO + 8 * NGAY
        const kq7 = await chayChuKyLazada(ngCanh(ctx.kho))
        dung('6p. hết 7 ngày để yên ⇒ xét lại như thường (140.000 → 146.000)', ghiLz().length === 3 && ghiLz()[2][2] === 146000, json(kq7.results))
    }
    {
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const ctx = ngCanh()
        await xayTrangThaiLazada(ctx)              // trang vừa đọc (bản nhớ còn hạn 5 phút)
        skuCua('OC4').price = 128000               // chủ shop sửa trên Seller Center — bản đọc nhớ KHÔNG bị bỏ
        bayGio = NOW + 60_000
        await chayChuKyLazada(ngCanh(ctx.kho))
        const nhap = ctx.kho._keHoach.find(k => k.status === 'draft' && k.data?.khoa === '101:1011')
        dung('6P. chu kỳ đọc MỚI, không dùng bản đọc của trang 1 phút trước: OC4 nay 128.000 (≥ sàn) ⇒ quyết theo giá mới (→ 140.000)',
            doc().length === 2 && nhap?.data?.snapshot?.price === 128000 && nhap?.data?.price === 140000, `doc=${doc().length} ${json(nhap?.data)}`)
    }
    {
        datLai(5); datLazada(); goi.length = 0; daySo.length = 0; bayGio = NOW
        const ctx = ngCanh()
        await luuCauHinhLazada(ctx, { executionMode: 'auto', policy: { automation: { syncStock: true } } })
        const kq = await chayChuKyLazada(ctx)
        const cb = kq.results.filter((r: any) => r.action === 'cycle')
        dung('6q. CHƯA BIẾT PHÍ ⇒ MỘT dòng cần người (khai phí), KHÔNG đọc Lazada, không ghi',
            cb.length === 1 && cb[0].canNguoi === true && /CHƯA BIẾT PHÍ/.test(cb[0].message) && doc().length === 0 && ghiLz().length === 0, json(kq.results))
        dung('6r. … đẩy tồn vẫn chạy (chạy thử rồi đẩy thật, đúng gian)', daySo.some(d => d.dryRun) && daySo.some(d => !d.dryRun) && daySo.every(d => d.channelId === 'lz1'), json(daySo))
    }
    {
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const ctx = ngCanh()
        await luuCauHinhLazada(ctx, { executionMode: 'auto' })
        loiDoc = new Error('Lazada products/get: [E0001] boom')
        const kq = await chayChuKyLazada(ctx)
        const gia = kq.results.filter((r: any) => r.action === 'price')
        dung('6s. đọc Lazada hỏng ⇒ MỘT dòng lý do, không SKU nào đổi giá, không nháp',
            gia.length === 1 && /chu kỳ không đổi giá SKU nào/.test(gia[0].message) && ghiLz().length === 0 && ctx.kho._keHoach.length === 0, json(kq.results))
        loiDoc = new Error('Lazada từ chối kênh: [IllegalAccessToken] The specified access token is invalid or expired')
        const kt = await chayChuKyLazada(ngCanh(ctx.kho))
        const tok = kt.results.filter((r: any) => r.action === 'token')
        dung('6t. token hỏng lúc đọc ⇒ MỘT dòng token cần người; «Cấp lại quyền» nằm trong 180 ký tự đầu của tin báo',
            tok.length === 1 && tok[0].canNguoi === true && viecCanNguoi(kt.results).dong.some(d => /Cấp lại quyền/.test(d)) && ghiLz().length === 0, json(kt.results))
        dung('6u. Xem trước cũng báo token (ketQuaDeBao giữ dòng token)', ketQuaDeBao({ ok: true, results: kt.results }, true).results.some((r: any) => r.action === 'token'))
        loiDoc = new Error('Lazada từ chối kênh: [AppWhiteIpLimit] IP whitelist check failed')
        const kip = await chayChuKyLazada(ngCanh(ctx.kho))
        dung('6v. "IP whitelist" ⇒ dòng lỗi thường (nguyên văn), KHÔNG dòng token',
            !kip.results.some((r: any) => r.action === 'token') && kip.results.some((r: any) => r.action === 'price' && r.status === 'failed' && /IP whitelist/.test(r.message)), json(kip.results))
        loiDoc = null
        loiLamMoi = 'Lazada refresh error: [IllegalRefreshToken] refresh token expired'
        goi.length = 0
        const klm = await chayChuKyLazada(ngCanh(ctx.kho))
        dung('6w. làm mới token hỏng ⇒ MỘT dòng token, KHÔNG đọc / ghi Lazada',
            klm.results.filter((r: any) => r.action === 'token').length === 1 && goi.length === 0 && klm.results.some((r: any) => /Không đổi giá lượt này — token/.test(r.message)), json(klm.results))
        loiLamMoi = null
    }
    {
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        doiSan(() => { skuCua('AO-M').price = 60000 })   // AO-M dưới sàn (~65.500) ⇒ ứng viên thứ hai
        const ctx = ngCanh()
        await luuCauHinhLazada(ctx, { executionMode: 'auto' })
        loiGia = new Error('Lazada từ chối kênh: [IllegalAccessToken] The specified access token is invalid or expired')
        const kq = await chayChuKyLazada(ctx)
        dung('6x. token hỏng ngay lần ghi đầu ⇒ MỘT dòng token, DỪNG (không thử SKU thứ hai), không dòng "failed" lẻ',
            ghiLz().length === 1 && kq.results.filter((r: any) => r.action === 'token').length === 1 && !kq.results.some((r: any) => r.action === 'price' && r.status === 'failed'), json(kq.results))
        loiGia = null
    }
    {
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const ctx = ngCanh()
        await luuCauHinhLazada(ctx, { executionMode: 'auto', policy: { maxWritesPerDay: 1 } })
        await ctx.kho.ghiNhatKy({ action: 'price', status: 'succeeded', planId: null, payload: {}, response: null })   // đã ghi 1 lần hôm nay
        const kq = await chayChuKyLazada(ctx)
        const het = kq.results.filter((r: any) => /Đã hết lượt ghi hôm nay/.test(r.message || ''))
        dung('6y. hết lượt ghi trước chu kỳ ⇒ MỘT dòng skipped (không failed), CẦN NGƯỜI vì OC4 đang dưới sàn, chỉ Lazada Seller Center',
            het.length === 1 && het[0].status === 'skipped' && het[0].canNguoi === true && /OC4 120\.000đ < sàn 127\.200đ/.test(het[0].message) && /Lazada Seller Center/.test(het[0].message)
            && ghiLz().length === 0 && !kq.results.some((r: any) => r.status === 'failed'), json(kq.results))
        dung('6z. hết lượt ghi ⇒ không để nháp sót', ctx.kho._keHoach.filter(k => k.status === 'draft').length === 0)
    }
    {
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        doiSan(() => { skuCua('AO-M').price = 60000 })
        const ctx = ngCanh()
        await luuCauHinhLazada(ctx, { executionMode: 'auto', policy: { maxRepricePerCycle: 1 } })
        const kq = await chayChuKyLazada(ctx)
        dung('6A. trần mỗi chu kỳ 1 SKU ⇒ ghi 1, báo còn 1 SKU chờ chu kỳ sau', ghiLz().length === 1 && kq.results.some((r: any) => /Mỗi chu kỳ đổi tối đa 1 SKU — còn 1 SKU/.test(r.message)), json(kq.results))
    }
    {
        datLai(5, { commissionRate: 25 }); datLazada(); goi.length = 0; bayGio = NOW
        daBan = [{ sku: 'oc4', sl: 5 }]   // AO-S 14 ngày không bán, lãi 30,6% > mục tiêu + 10 ⇒ máy muốn HẠ
        const ctx = ngCanh()
        await luuCauHinhLazada(ctx, { executionMode: 'auto' })
        const kq = await chayChuKyLazada(ctx)
        const g = ghiLz()
        const nhap = ctx.kho._keHoach.filter(k => k.status === 'draft')
        dung('6B. phí KHAI: máy TĂNG OC4 thẳng lên sàn (142.900) ⇒ ghi; HẠ AO-S ⇒ nháp CHỜ NGƯỜI DUYỆT, không ghi',
            g.length === 1 && g[0][1] === '101' && g[0][2] === 142900 && nhap.length === 1 && nhap[0].data.sellerSku === 'AO-S'
            && kq.results.some((r: any) => r.canNguoi && /CHỜ NGƯỜI DUYỆT/.test(r.message)), json(kq.results))
        const kq2 = await chayChuKyLazada(ngCanh(ctx.kho))
        dung('6C. nháp HẠ giá chờ người: lượt Tự động sau KHÔNG tự huỷ, không lập trùng', ctx.kho._keHoach.filter(k => k.status === 'draft').length === 1 && (await ctx.kho.layKeHoach(nhap[0].id))?.status === 'draft', json(kq2.results))
    }
    {
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const ctx = ngCanh()
        ctx.kho._keHoach.push({
            id: 'cu1', kind: 'price', status: 'draft', idempotencyKey: 'cycle:xem:price:101:1011:2026-01-01:130000',
            data: { khoa: '101:1011', itemId: '101', sku: 'OC4', price: 130000, snapshot: { price: 120000 } }, result: null, createdBy: 'lich', createdAt: NOW - 4 * NGAY, updatedAt: NOW - 4 * NGAY,
        })
        const kq = await chayChuKyLazada(ctx)
        const c = await ctx.kho.layKeHoach('cu1')
        dung('6D. nháp máy lập quá 3 ngày ⇒ tự huỷ (tuHuy) + lập nháp mới theo giá hiện tại', c?.status === 'cancelled' && c?.result?.tuHuy === true
            && ctx.kho._keHoach.some(k => k.status === 'draft' && k.data?.price === 132000), json(kq.results))
        const moi = ctx.kho._keHoach.find(k => k.status === 'draft' && k.data?.price === 132000)!
        await huyKeHoachLazada(ctx, moi.id)
        bayGio = NOW + 2 * NGAY
        const kq2 = await chayChuKyLazada(ngCanh(ctx.kho))
        dung('6E. NGƯỜI huỷ ⇒ 14 ngày không đề xuất lại', ctx.kho._keHoach.filter(k => k.status === 'draft').length === 0 && kq2.results.some((r: any) => /1 SKU đang có nháp chờ duyệt \/ người vừa huỷ/.test(r.message)), json(kq2.results))
        bayGio = NOW + 15 * NGAY
        await chayChuKyLazada(ngCanh(ctx.kho))
        dung('6F. quá 14 ngày ⇒ đề xuất lại', ctx.kho._keHoach.some(k => k.status === 'draft' && k.data?.khoa === '101:1011'))
        const huyLai = await nem(() => huyKeHoachLazada(ctx, 'cu1'))
        dung('6G. huỷ kế hoạch không còn là nháp ⇒ từ chối', huyLai instanceof ToolError)
    }
    {
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const ctx = ngCanh()
        const tay = await taoKeHoachGiaLazada(ctx, { itemId: '101', price: 130000 })
        await luuCauHinhLazada(ctx, { executionMode: 'auto' })
        const kq = await chayChuKyLazada(ngCanh(ctx.kho))
        dung('6H. nháp NGƯỜI lập: máy không huỷ, không ghi đè SKU đó', (await ctx.kho.layKeHoach(tay.id))?.status === 'draft' && ghiLz().length === 0
            && kq.results.some((r: any) => /1 SKU đang có nháp chờ duyệt/.test(r.message)), json(kq.results))
    }
    {
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const ctx = ngCanh()
        ctx.kho._keHoach.push({
            id: 'chay1', kind: 'price', status: 'running', idempotencyKey: null,
            data: { khoa: '202:2022', itemId: '202', sku: 'AO-M', price: 100000, snapshot: { price: 95000 } }, result: null, createdBy: 'chu@shop', createdAt: NOW - 3 * GIO, updatedAt: NOW - 2 * GIO,
        })
        const kq = await chayChuKyLazada(ctx)
        const u = kq.results.filter((r: any) => r.status === 'uncertain')
        dung('6I. "running" quá 1 giờ ⇒ uncertain, báo MỘT lần (kiểm Lazada Seller Center)', u.length === 1 && u[0].planId === 'chay1' && /Lazada Seller Center/.test(u[0].message)
            && (await ctx.kho.layKeHoach('chay1'))?.status === 'uncertain', json(kq.results))
        dung('6J. sau uncertain: giá đang bán = giá TRƯỚC lần ghi (95.000) ⇒ KHÔNG coi là người sửa', !ctx.kho._keHoach.some(k => k.data?.nguoiSua))
        const kq2 = await chayChuKyLazada(ngCanh(ctx.kho))
        dung('6K. lượt sau không báo lại', !kq2.results.some((r: any) => r.status === 'uncertain'), json(kq2.results))
    }
    {
        datLai(); datLazada(); goi.length = 0; daySo.length = 0; bayGio = NOW
        const ctx = ngCanh()
        await luuCauHinhLazada(ctx, { policy: { automation: { syncStock: true, reprice: false } } })
        const kq = await chayChuKyLazada(ctx)
        dung('6L. Xem trước + bật đẩy tồn ⇒ CHỈ chạy thử; tắt đổi giá ⇒ không đọc Lazada',
            daySo.length === 1 && daySo[0].dryRun === true && daySo[0].channelId === 'lz1' && kq.results.some((r: any) => r.action === 'stock' && r.status === 'preview' && /sẽ đẩy 3 mã/.test(r.message))
            && doc().length === 0, json(kq.results))
        await luuCauHinhLazada(ctx, { policy: { automation: { syncStock: false, reprice: false } } })
        const tat = await chayChuKyLazada(ngCanh(ctx.kho))
        dung('6M. tắt cả hai ⇒ một dòng "Chính sách đang tắt", không gọi gì', tat.results.length === 1 && /đang tắt/.test(tat.results[0].message) && daySo.length === 1 && doc().length === 0, json(tat.results))
    }
    {
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        for (const l of listing) l.syncedAt = new Date(NOW - 3 * GIO)
        coFetch = true
        const ctx = ngCanh()
        const kq = await chayChuKyLazada(ctx)
        const dm = kq.results.find((r: any) => r.action === 'catalog')
        dung('6N. danh mục cũ hơn 2 giờ ⇒ đồng bộ lại (mã 505 vào hệ thống), không xoá mã nào, mã kho đã nối giữ nguyên',
            dm?.status === 'succeeded' && listing.some(l => l.channelId === 'lz1' && l.platformProductId === '505') && listing.filter(l => l.channelId === 'lz1').length === 5
            && listingCua('op1')?.localProductId === 'p1', json(dm))
        goi.length = 0
        const kq2 = await chayChuKyLazada(ngCanh(ctx.kho))
        dung('6O. vừa đồng bộ ⇒ lượt sau không đồng bộ lại', !kq2.results.some((r: any) => r.action === 'catalog') && !goi.some(g => g[0] === 'fetch'))
    }

    // ─── 6'. Trung tâm Pilot: DỪNG KHẨN CẤP + gian TẠM DỪNG (05/12/2026) ─────────
    {
        datLai(); datLazada(); goi.length = 0; daySo.length = 0; bayGio = NOW
        const doi = khoDoiBoNho()
        const ctx = { ...ngCanh(), doi }
        await luuCauHinhLazada(ctx, { executionMode: 'auto' })
        await datKhanCap(doi, { bat: true, lyDo: 'Thử dừng', nguoi: 'chu@shop' })
        const kq = await chayChuKyLazada(ctx)
        const nhap = ctx.kho._keHoach.find(k => k.kind === 'price' && k.status === 'draft')
        dung("6P. DỪNG KHẨN CẤP: chu kỳ Tự động KHÔNG ghi Lazada, vẫn lập nháp, báo như Xem trước + nói rõ đang dừng",
            ghiLz().length === 0 && !!nhap && kq.executionMode === 'preview'
            && kq.results.some((r: any) => r.action === 'cycle' && r.status === 'skipped' && /DỪNG KHẨN CẤP/.test(r.message || '')), json(kq.results))
        dung("6Q. máy tự thực thi nháp khi đang dừng ⇒ chặn, không gọi Lazada", !!nhap && /DỪNG KHẨN CẤP/.test((await nem(() => thucThiLazada(ctx, nhap!.id, { tuDong: true })))?.message || '') && ghiLz().length === 0)
        const tay: any = nhap ? await thucThiLazada(ctx, nhap.id) : null
        dung("6R. người bấm duyệt tay TỪNG nháp vẫn ghi được khi đang dừng", tay?.status === 'succeeded' && ghiLz().length === 1, json(tay?.result || tay))
        await datKhanCap(doi, { bat: false, nguoi: 'chu@shop' })
        await suaGianDoi(doi, { platform: 'lazada', channelId: 'lz1', tamDung: true, lyDo: 'Đang sửa giá tay', nguoi: 'chu@shop' })
        goi.length = 0
        const kq2 = await chayChuKyLazada(ctx)
        dung("6S. gian TẠM DỪNG: chu kỳ bấm tay không ghi gì, nói rõ gian đang tạm dừng", ghiLz().length === 0 && kq2.executionMode === 'preview' && kq2.results.some((r: any) => /TẠM DỪNG/.test(r.message || '')), json(kq2.results))
        const kq3 = await chayChuKyLazada({ ...ctx, nguoi: 'lich' })
        dung("6T. gian TẠM DỪNG: lịch bỏ hẳn lượt (một dòng skipped)", kq3.results.length === 1 && kq3.results[0].status === 'skipped' && /Lịch bỏ lượt này/.test(kq3.results[0].message) && ghiLz().length === 0, json(kq3.results))
        await suaGianDoi(doi, { platform: 'lazada', channelId: 'lz1', tamDung: false, nguoi: 'chu@shop' })
        const kq4 = await chayChuKyLazada(ctx)
        dung("6U. chạy lại gian ⇒ Tự động như thường (không còn dòng dừng)", kq4.executionMode === 'auto' && !kq4.results.some((r: any) => /TẠM DỪNG|DỪNG KHẨN CẤP/.test(r.message || '')), json(kq4.results))
        const doiHong: any = { ...khoDoiBoNho(), docKhanCap: async () => { throw new Error('mất kết nối CSDL') } }
        goi.length = 0
        const kq5 = await chayChuKyLazada({ ...ngCanh(ctx.kho), doi: doiHong })
        dung("6V. đọc Trung tâm Pilot HỎNG ⇒ lượt đó máy không tự ghi + nói thật là đọc hỏng", ghiLz().length === 0 && kq5.executionMode === 'preview' && kq5.results.some((r: any) => /Không đọc được trạng thái Trung tâm Pilot/.test(r.message || '')), json(kq5.results))
        bayGio = NOW
    }

    // ─── 7. Chạy theo lịch ──────────────────────────────────────────────────────
    {
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const kho = khoMoi()
        const ctx = ngCanh(kho)
        const ngoai = { taoLazada: lzGia, dayTon: dayTonGia, bayGio: () => bayGio }
        dung('7a. chưa có cấu hình ⇒ không dùng', (await chayTheoLichLazada(prisma, kho, ngoai)) === 'khong-dung')
        taoBang.length = 0
        dung('7b. cửa hàng chưa từng dùng Pilot (không bảng) ⇒ không dùng, KHÔNG tạo bảng hộ', (await chayTheoLichLazada(prisma, undefined, ngoai)) === 'khong-dung' && taoBang.length === 0)
        await luuCauHinhLazada(ctx, { schedule: { enabled: true, intervalMinutes: 60 } })
        dung('7c. chưa tới hẹn ⇒ chưa chạy', (await chayTheoLichLazada(prisma, kho, ngoai)) === 'chua-toi')
        bayGio = NOW + 61 * 60_000
        const r = await chayTheoLichLazada(prisma, kho, ngoai)
        const c = await kho.docCauHinh()
        dung('7d. tới hẹn ⇒ chạy, ghi kết quả, hẹn lượt kế; Xem trước ⇒ không ghi giá',
            r === 'da-chay' && c?.lastRunAt === bayGio && c?.nextRunAt === bayGio + 60 * 60_000 && ghiLz().length === 0 && c?.lastResult?.ok === true, `${r} ${json(c?.lastResult)}`)
        dung('7e. kế hoạch của lượt lịch ghi người "lich"', kho._keHoach.length > 0 && kho._keHoach.every(k => k.createdBy === 'lich'))
        bayGio = NOW + 125 * 60_000
        dung('7f. bản khác đã giành lượt ⇒ bi-gianh, không chạy', (await chayTheoLichLazada(prisma, { ...kho, gianhLich: async () => false } as any, ngoai)) === 'bi-gianh')
        const kenhCu = kenh
        kenh = kenh.filter(k => k.platform !== 'lazada')
        const rl = await chayTheoLichLazada(prisma, kho, ngoai)
        const c2 = await kho.docCauHinh()
        dung('7g. chu kỳ gãy (mất gian) ⇒ loi, vẫn hẹn lượt kế, ghi lý do', rl === 'loi' && c2?.nextRunAt === bayGio + 60 * 60_000 && c2?.lastResult?.ok === false
            && /chưa kết nối gian Lazada/.test(c2?.lastResult?.message || ''), json(c2?.lastResult))
        kenh = kenhCu
        await luuCauHinhLazada(ctx, { schedule: { enabled: false } })
        bayGio = NOW + 300 * 60_000
        dung('7h. tắt lịch ⇒ không dùng', (await chayTheoLichLazada(prisma, kho, ngoai)) === 'khong-dung')
        bayGio = NOW
    }

    // ─── 7'. Lịch ở cửa hàng bật tiện ích mà CHƯA ai mở trang (bảng chưa có) — 17/11/2026 ─────────
    // Prod in "Raw query failed … 42P01 relation "LazadaPilotConfig" does not exist" MỖI PHÚT: mã bắt lỗi êm nhưng Prisma tự in mọi
    // câu hỏng. Canh: không câu nào đụng bảng thiếu (chỉ câu dò to_regclass — không bao giờ lỗi), tối đa MỘT dòng info / cửa hàng
    // / tiến trình, không tạo bảng hộ, không đụng lịch; bảng có thì y như cũ; lỗi khác không bị giả làm "chưa cấu hình".
    {
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const ngoai = { taoLazada: lzGia, dayTon: dayTonGia, bayGio: () => bayGio }
        /** prisma giả của đường cron (không kho): `coBang` trả lời câu dò to_regclass, `doc` trả lời câu đọc cấu hình; ghi lại MỌI câu */
        const pzLich = (o: { schema: string; coBang: () => any; doc?: () => any }) => {
            const sql: string[] = []
            return {
                __schema: o.schema, sql,
                $queryRawUnsafe: async (s: string) => {
                    sql.push(s)
                    if (s.includes('to_regclass')) return o.coBang()
                    if (s.includes('"LazadaPilotConfig"')) return o.doc ? o.doc() : []
                    return []
                },
                $executeRawUnsafe: async (s: string) => { sql.push(s); return 0 },
            } as any
        }
        const dungBang = (sql: string[]) => sql.filter(s => /FROM "LazadaPilotConfig"/.test(s)).length
        const ghiGi = (sql: string[]) => sql.some(s => /CREATE|INSERT|UPDATE|DELETE/i.test(s))
        const soDo = (sql: string[]) => sql.filter(s => s.includes('to_regclass')).length
        // hình lỗi Prisma THẬT của SQL thô thiếu bảng: P2010 + meta.code 42P01 (dòng log prod đo 17/11 là đúng chuỗi này)
        const loi42P01 = () => Object.assign(new Error('Invalid `prisma.$queryRawUnsafe()` invocation:\n\nRaw query failed. Code: `42P01`. Message: `relation "LazadaPilotConfig" does not exist`'),
            { code: 'P2010', meta: { code: '42P01', message: 'relation "LazadaPilotConfig" does not exist' } })
        /** chạy f, gom mọi dòng console.log / warn / error trong lúc chạy (không in ra) */
        const batLog = async (f: () => Promise<any>) => {
            const goc = { log: console.log, warn: console.warn, error: console.error }
            const dong: { muc: string; text: string }[] = []
            for (const muc of ['log', 'warn', 'error'] as const) (console as any)[muc] = (...a: any[]) => { dong.push({ muc, text: a.map(x => String(x)).join(' ') }) }
            try { return { kq: await f(), loi: null as any, dong } } catch (e) { return { kq: undefined, loi: e as any, dong } } finally { Object.assign(console, goc) }
        }

        const p1 = pzLich({ schema: 'kiem_lz_a', coBang: () => [{ co: false }] })
        const a1 = await batLog(() => chayTheoLichLazada(p1, undefined, ngoai))
        dung("7i. bật tiện ích mà CHƯA ai mở trang (bảng chưa có) ⇒ 'chua-cau-hinh', KHÔNG ném; chỉ MỘT câu dò to_regclass, không câu nào đụng bảng thiếu (Prisma không có gì để in 42P01), không tạo bảng, không gọi Lazada",
            a1.kq === 'chua-cau-hinh' && !a1.loi && p1.sql.length === 1 && /to_regclass\('"LazadaPilotConfig"'\)/.test(p1.sql[0]) && dungBang(p1.sql) === 0 && !ghiGi(p1.sql) && goi.length === 0,
            json({ kq: a1.kq, loi: a1.loi?.message, sql: p1.sql }))
        const a2 = await batLog(async () => {
            await chayTheoLichLazada(p1, undefined, ngoai)                                                             // nhịp kế, cùng client
            await chayTheoLichLazada(pzLich({ schema: 'kiem_lz_a', coBang: () => [{ co: false }] }), undefined, ngoai) // client bị thải rồi tạo lại
            return chayTheoLichLazada(pzLich({ schema: 'kiem_lz_b', coBang: () => [{ co: false }] }), undefined, ngoai) // cửa hàng khác
        })
        const tatCa = [...a1.dong, ...a2.dong]
        dung('7j. tối đa MỘT dòng info / cửa hàng / tiến trình (nhịp sau, client tạo lại ⇒ im); cửa hàng khác có dòng riêng; không dòng warn / error nào',
            a2.kq === 'chua-cau-hinh' && !a2.loi && a1.dong.length === 1 && /chưa cấu hình/.test(a1.dong[0].text) && tatCa.filter(d => /kiem_lz_a/.test(d.text)).length === 1
            && tatCa.filter(d => /kiem_lz_b/.test(d.text)).length === 1 && tatCa.length === 2 && tatCa.every(d => d.muc === 'log') && dungBang(p1.sql) === 0,
            json(tatCa))

        const p3 = pzLich({ schema: 'kiem_lz_c', coBang: () => [{ co: true }], doc: () => { throw loi42P01() } })
        const a3 = await batLog(async () => [await chayTheoLichLazada(p3, undefined, ngoai), await chayTheoLichLazada(p3, undefined, ngoai)])
        const p3b = pzLich({ schema: 'kiem_lz_c', coBang: () => [{ co: true }], doc: () => { throw Object.assign(new Error('The table `LazadaPilotConfig` does not exist in the current database.'), { code: 'P2021' }) } })
        const a3b = await batLog(() => chayTheoLichLazada(p3b, undefined, ngoai))
        dung("7k. dò thấy bảng mà câu đọc ra thiếu bảng (SQL thô P2010/42P01, hay P2021) ⇒ vẫn 'chua-cau-hinh', không ném, không tạo bảng; quên \"có bảng\" ⇒ nhịp sau dò lại",
            JSON.stringify(a3.kq) === '["chua-cau-hinh","chua-cau-hinh"]' && !a3.loi && soDo(p3.sql) === 2 && a3b.kq === 'chua-cau-hinh' && !a3b.loi && !ghiGi([...p3.sql, ...p3b.sql]),
            json({ a3: a3.kq, l3: a3.loi?.message, a3b: a3b.kq, l3b: a3b.loi?.message, sql: p3.sql }))

        const p4 = pzLich({ schema: 'kiem_lz_d', coBang: () => [{ co: true }], doc: () => { throw Object.assign(new Error("Can't reach database server at `/cloudsql/x`"), { code: 'P1001' }) } })
        const a4 = await batLog(() => chayTheoLichLazada(p4, undefined, ngoai))
        const a5 = await batLog(() => chayTheoLichLazada(pzLich({ schema: 'kiem_lz_e', coBang: () => { throw new Error('Connection terminated unexpectedly') } }), undefined, ngoai))
        dung('7l. đọc cấu hình / câu dò hỏng vì lý do KHÁC (mất kết nối) ⇒ NÉM để cron ghi kèm mã cửa hàng — không giả làm "chưa cấu hình"',
            a4.loi?.code === 'P1001' && /Connection terminated/.test(a5.loi?.message || '') && ![...a4.dong, ...a5.dong].some(d => /chưa cấu hình/.test(d.text)),
            json({ l4: a4.loi?.message, l5: a5.loi?.message }))

        const lichTat = (nextRunAt: number | null) => [{ nextRunAt, schedule: JSON.stringify({ enabled: false, intervalMinutes: 180 }) }]
        const p6 = pzLich({ schema: 'kiem_lz_f', coBang: () => [{ co: true }], doc: () => lichTat(null) })
        const p6b = pzLich({ schema: 'kiem_lz_f2', coBang: () => [{ co: true }], doc: () => lichTat(bayGio - 60_000) })
        goi.length = 0
        const a6 = await batLog(async () => [await chayTheoLichLazada(p6, undefined, ngoai), await chayTheoLichLazada(p6b, undefined, ngoai)])
        dung("7m. bảng CÓ, lịch TẮT (KENGISTORE sau khi mở trang: xem trước, lịch tắt) ⇒ 'khong-dung' như cũ — kể cả nextRunAt cũ đã qua: không giành lượt, không ghi gì, không gọi Lazada, không dòng log",
            JSON.stringify(a6.kq) === '["khong-dung","khong-dung"]' && !a6.loi && a6.dong.length === 0 && !ghiGi([...p6.sql, ...p6b.sql]) && goi.length === 0
            && dungBang(p6.sql) === 1 && dungBang(p6b.sql) === 1, json({ kq: a6.kq, sql: [...p6.sql, ...p6b.sql], dong: a6.dong }))

        const p7 = pzLich({ schema: 'kiem_lz_g', coBang: () => [{ co: true }], doc: () => [{ nextRunAt: bayGio + 30 * 60_000, schedule: JSON.stringify({ enabled: true, intervalMinutes: 60 }) }] })
        const k1 = await chayTheoLichLazada(p7, undefined, ngoai), k2 = await chayTheoLichLazada(p7, undefined, ngoai)
        dung("7n. bảng CÓ, lịch BẬT chưa tới hẹn ⇒ 'chua-toi' như cũ (câu dò không chặn lịch đã bật); \"có bảng\" nhớ theo client ⇒ nhịp sau không dò lại",
            k1 === 'chua-toi' && k2 === 'chua-toi' && soDo(p7.sql) === 1 && dungBang(p7.sql) === 2, json(p7.sql))

        let daMoTrang = false
        const p8 = pzLich({ schema: 'kiem_lz_h', coBang: () => [{ co: daMoTrang }], doc: () => [{ nextRunAt: null, schedule: '{}' }] })
        const a8 = await batLog(async () => {
            const truoc = await chayTheoLichLazada(p8, undefined, ngoai)
            daMoTrang = true            // chủ shop mở trang (ở bản máy nào cũng được) ⇒ bảng được tạo
            return [truoc, await chayTheoLichLazada(p8, undefined, ngoai)]
        })
        dung("7o. \"chưa có bảng\" KHÔNG nhớ: vừa mở trang ⇒ nhịp kế đọc cấu hình bình thường (không phải đợi khởi động lại)",
            JSON.stringify(a8.kq) === '["chua-cau-hinh","khong-dung"]' && dungBang(p8.sql) === 1, json({ kq: a8.kq, sql: p8.sql }))

        const p9 = pzLich({ schema: 'kiem_lz_i', coBang: () => [], doc: () => [{ nextRunAt: bayGio + 60_000, schedule: JSON.stringify({ enabled: true, intervalMinutes: 60 }) }] })
        dung("7p. câu dò trả kết quả LẠ (không phải true / false) ⇒ cứ đọc như cũ — không bỏ nhầm lịch chủ shop đã bật",
            (await chayTheoLichLazada(p9, undefined, ngoai)) === 'chua-toi' && dungBang(p9.sql) === 1, json(p9.sql))
    }

    // ─── 8. Kiểm kết nối + làm mới token ────────────────────────────────────────
    {
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const kn = await kiemKetNoiLazada(ngCanh())
        dung('8a. kiểm kết nối chỉ ĐỌC, đủ bước (gian, sản phẩm + giá từng SKU, tài chính, token), đều đạt',
            kn.tong === 4 && kn.dat === 4 && ghiLz().length === 0 && /5 mã \/ 7 SKU \(6 đang bán, 1 mã nhiều phân loại\) · 1 SKU có giá khuyến mãi/.test(kn.buoc[1]?.chiTiet || '')
            && goi.some(g => g[0] === 'taichinh'), json(kn))
        loiLamMoi = 'Lazada refresh error: [IllegalRefreshToken] refresh token expired'
        const kh = await kiemKetNoiLazada(ngCanh())
        dung('8b. làm mới token hỏng ⇒ bước «Làm mới token» trượt, chỉ đường uỷ quyền lại; bước Token API trượt',
            kh.buoc[0]?.ten === 'Làm mới token' && kh.buoc[0]?.ok === false && /Cấp lại quyền/.test(kh.buoc[0]?.chiTiet || '') && kh.buoc.find((b: any) => b.ten === 'Token API')?.ok === false, json(kh))
        loiLamMoi = null

        const goc = LazadaService.prototype.refreshAccessToken
        const capNhat: any[] = []
        let kenhMoi: any = null
        const pz: any = { onlineChannel: { update: async (a: any) => { capNhat.push(a); return {} }, findUnique: async () => kenhMoi } }
        const sapHet = () => new Date(Date.now() + 60_000)
        try {
            let lam = 0
            LazadaService.prototype.refreshAccessToken = async function () { lam++; return { accessToken: 'moi', refreshToken: 'r2', expiresIn: 604800 } as any }
            await moDichVuLazada(pz, { id: 'c', name: 'G', accessToken: 'cu', refreshToken: 'r', tokenExpiresAt: new Date(Date.now() + 3 * NGAY) })
            dung('8c. token còn hạn ⇒ KHÔNG làm mới', lam === 0 && capNhat.length === 0)
            const ch: any = { id: 'c', name: 'G', accessToken: 'cu', refreshToken: 'r', tokenExpiresAt: sapHet() }
            const fb: any = await moDichVuLazada(pz, ch)
            dung('8d. còn < 5 phút ⇒ làm mới, LƯU token mới, dịch vụ dùng token mới', lam === 1 && capNhat[0]?.data?.accessToken === 'moi' && fb.credentials.accessToken === 'moi' && !fb.loiLamMoiToken && ch.accessToken === 'moi')
            LazadaService.prototype.refreshAccessToken = async function () { throw new Error('Lazada refresh error: [IllegalRefreshToken] x') }
            kenhMoi = { id: 'c', accessToken: 'cu', refreshToken: 'r', tokenExpiresAt: sapHet() }
            const fb2: any = await moDichVuLazada(pz, { id: 'c', name: 'G', accessToken: 'cu', refreshToken: 'r', tokenExpiresAt: sapHet() })
            dung('8e. làm mới hỏng, không bản nào vừa làm mới ⇒ ghi lý do lên dịch vụ (chu kỳ ra dòng token)', /IllegalRefreshToken/.test(fb2.loiLamMoiToken || ''))
            kenhMoi = { id: 'c', accessToken: 'banKhac', refreshToken: 'r3', tokenExpiresAt: new Date(Date.now() + 7 * NGAY) }
            const fb3: any = await moDichVuLazada(pz, { id: 'c', name: 'G', accessToken: 'cu', refreshToken: 'r', tokenExpiresAt: sapHet() })
            dung('8f. làm mới hỏng nhưng bản khác VỪA làm mới ⇒ dùng token đó, không báo lỗi', fb3.credentials.accessToken === 'banKhac' && !fb3.loiLamMoiToken)
        } finally { LazadaService.prototype.refreshAccessToken = goc }
    }

    // ─── 9. Tiện ích + nối dây (soát mã nguồn) ──────────────────────────────────
    {
        datDemTienIch('CH_A', ['shopee_pilot', 'tiktok_pilot', 'facebook_pilot'])
        datDemTienIch('CH_B', ['lazada_pilot'])
        const a = await lyDoChanPilot('CH_A', TIEN_ICH_LAZADA_PILOT)
        dung('9a. bật Shopee / TikTok / Facebook Pilot KHÔNG mở Lazada Pilot', a?.ma === 'chua_bat_tien_ich' && /Lazada Pilot/.test(a.loi), json(a))
        dung('9b. bật lazada_pilot ⇒ dùng được', (await lyDoChanPilot('CH_B', TIEN_ICH_LAZADA_PILOT)) === null)
        dung('9c. lazada_pilot chỉ quản trị bật: duyệt nâng cấp giữ, yêu cầu không tự bật được',
            TIEN_ICH_LAZADA_PILOT === 'lazada_pilot' && giuTienIchQuanTri(['online'], ['lazada_pilot']).includes('lazada_pilot') && !giuTienIchQuanTri(['lazada_pilot'], []).includes('lazada_pilot'))
        const nguon = (p: string) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8')
        const idx = nguon('src/index.ts'), cron = nguon('src/cron/aiAgentCron.ts'), adm = nguon('src/routes/admin.ts'), bao = nguon('src/lib/pilotBaoChuShop.ts')
        const rt = nguon('src/routes/lazadaPilot.ts'), dg = nguon('src/lib/dayGiaLenSan.ts'), dc = nguon('src/lib/pilotDoiCauHinh.ts')
        dung('9d. route /api/lazada-pilot gắn vào app', /app\.use\('\/api\/lazada-pilot', lazadaPilotRoutes\)/.test(idx) && /import lazadaPilotRoutes from '\.\/routes\/lazadaPilot'/.test(idx))
        dung('9e. cron chạy lịch Lazada Pilot CHỈ cho cửa hàng bật lazada_pilot, giữ kết nối (giuClient)',
            /includes\(TIEN_ICH_LAZADA_PILOT\)\)\s*\{\s*const nha = giuClient\(store\.schema\)[\s\S]{0,120}chayTheoLichLazada\(getStorePrisma\(store\.schema\)\)[\s\S]{0,400}finally\s*\{\s*nha\(\)/.test(cron))
        dung('9f. /admin/migrate tạo bảng Lazada Pilot', /for \(const sql of SQL_TAO_BANG_LAZADA_PILOT\)/.test(adm))
        dung('9g. thông báo bấm vào mở /pilot-lazada', /\['Lazada Pilot', '\/pilot-lazada'\]/.test(bao))
        dung('9h. route: chặn tiện ích chưa bật + quyền xem giá vốn + chỉ quản lý được ghi',
            /lyDoChanPilot\(req\.user\?\.storeCode, TIEN_ICH_LAZADA_PILOT\)/.test(rt) && /chanXemPilot\('Lazada Pilot', true\)/.test(rt) && /QUAN_LY\.includes/.test(rt)
            && /router\.post\('\/:action', authMiddleware, chanChuaBat, chanXem,/.test(rt) && /router\.get\('\/state', authMiddleware, chanChuaBat, chanXem,/.test(rt))
        dung('9i. nút "Đẩy giá lên sàn" kênh Lazada theo chính sách Lazada Pilot', /await docChinhSachLazada\(prisma\)/.test(dg))
        dung('9j. sổ đổi cấu hình có nhãn Lazada (gian, SKU / chu kỳ)', /export const NHAN_LAZADA/.test(dc) && /Gian Lazada Pilot quản/.test(dc))
    }

    // ─── 10. Lãi riêng theo nhóm / mã hàng (08/12/2026) ─────────────────────────
    {
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        // nhóm hàng kho: AO-M (pAM) thuộc «Áo», nhóm cha «Thời trang»; các mã khác «Nhóm»
        const pAM = hang.find(h => h.id === 'pAM')!
        pAM.category = { name: 'Áo' }; pAM.nhomCha1 = 'Thời trang'
        const ctx = ngCanh()
        const st0 = await xayTrangThaiLazada(ctx)
        const san0 = dongSku(st0, 'OC4')?.pricing.floor, sanAs0 = dongSku(st0, 'AO-S')?.pricing.floor
        const r1 = await luuLaiRiengLazada(ctx, { rule: { scope: 'sku', key: 'OC4', targetMarginRate: 0.3, minMarginRate: 0.2 } })
        dung('10a. lưu quy tắc theo mã ⇒ trả danh sách, không cảnh báo (sàn riêng ≥ sàn chung)', r1.rules.length === 1 && r1.rule.key === 'OC4' && !r1.warning, json(r1))
        const st1 = await xayTrangThaiLazada(ctx)
        const oc = dongSku(st1, 'OC4')
        dung('10b. trạng thái: SKU có quy tắc ⇒ giá đề xuất / sàn theo lãi riêng, dòng mang marginRule; SKU khác giữ mức chung',
            san0 === 127200 && oc?.pricing.floor > 132000 && oc?.pricing.price > 146000 && oc?.marginRule?.key === 'OC4'
            && dongSku(st1, 'AO-S')?.pricing.floor === sanAs0 && !dongSku(st1, 'AO-S')?.marginRule, json(oc))
        dung('10c. trạng thái có danh sách nhóm hàng kho (khoGroups) và nhóm của từng SKU (localCategory)',
            Array.isArray(st1.status.khoGroups) && dongSku(st1, 'AO-M')?.localCategory === 'Áo' && dongSku(st1, 'OC4')?.localCategory === 'Nhóm')
        const duoi = await nem(() => taoKeHoachGiaLazada(ctx, { itemId: '101', price: 132000 }))
        dung('10d. kế hoạch: giá trên sàn CHUNG (127.200) nhưng dưới sàn RIÊNG ⇒ từ chối', duoi instanceof ToolError, duoi?.message)
        const kLen = await taoKeHoachGiaLazada(ctx, { itemId: '101', price: oc.pricing.floor })
        dung('10e. nâng đúng lên sàn riêng (vượt biên độ 10%) được; kế hoạch ghi quy tắc đang áp + sàn riêng',
            kLen.status === 'draft' && kLen.data.economics.marginRule?.key === 'OC4' && kLen.data.economics.floor === oc.pricing.floor, json(kLen.data.economics))

        const r2 = await luuLaiRiengLazada(ctx, { rule: { scope: 'nhom', key: 'Thời trang', targetMarginRate: 0.25, minMarginRate: 0.03 } })
        dung('10f. sàn riêng THẤP hơn sàn chung ⇒ vẫn lưu, kèm cảnh báo', r2.rules.length === 2 && /THẤP hơn biên tối thiểu chung/.test(r2.warning || ''), json(r2))
        const st2 = await xayTrangThaiLazada(ctx)
        dung('10g. quy tắc nhóm CHA («Thời trang») phủ SKU thuộc nhóm con («Áo»); AO-S (nhóm khác) giữ mức chung',
            dongSku(st2, 'AO-M')?.marginRule?.key === 'Thời trang' && !dongSku(st2, 'AO-S')?.marginRule, json(dongSku(st2, 'AO-M')?.marginRule))
        await luuLaiRiengLazada(ctx, { rule: { scope: 'sku', key: 'ao-m', targetMarginRate: 0.4, minMarginRate: 0.1 } })
        await luuLaiRiengLazada(ctx, { rule: { scope: 'sku', key: 'AO-S', targetMarginRate: 0.4, minMarginRate: 0.3 } })
        const st3 = await xayTrangThaiLazada(ctx)
        dung('10h. quy tắc theo MÃ thắng quy tắc nhóm (khoá không phân biệt hoa thường)', /^ao-m$/i.test(dongSku(st3, 'AO-M')?.marginRule?.key || ''), json(dongSku(st3, 'AO-M')?.marginRule))
        dung('10i. quy tắc của SKU đại diện (AO-S) KHÔNG lan sang phân loại khác của cùng mã (AO-L)',
            dongSku(st3, 'AO-S')?.marginRule?.key === 'AO-S' && !dongSku(st3, 'AO-L')?.marginRule, json(dongSku(st3, 'AO-L')))

        await luuCauHinhLazada(ctx, { policy: { marginRules: [], targetMarginRate: 0.2 } })
        const cfgSau = await ctx.kho.docCauHinh()
        dung('10j. form chính sách chung KHÔNG đè / xoá quy tắc lãi riêng', cfgSau?.policy.marginRules?.length === 4 && cfgSau?.policy.targetMarginRate === 0.2, json(cfgSau?.policy))
        const soDoi = ctx.kho._nhatKy.filter(w => w.action === 'config' && /Lãi riêng theo nhóm \/ mã hàng/.test(w.payload?.tomTat || ''))
        dung('10k. sổ "Đổi cấu hình" ghi TỪNG quy tắc (một dòng mỗi lần lưu) dưới nhãn Lazada', soDoi.length === 4 && /OC4/.test(soDoi[0].payload.tomTat) && !/Thời trang/.test(soDoi[0].payload.tomTat), json(soDoi.map(w => w.payload.tomTat)))

        const x1 = await xoaLaiRiengLazada(ctx, { scope: 'sku', key: 'oc4' })
        const nSo = ctx.kho._nhatKy.length
        const x2 = await xoaLaiRiengLazada(ctx, { scope: 'sku', key: 'KHONG-CO' })
        const st4 = await xayTrangThaiLazada(ctx)
        dung('10l. xoá quy tắc ⇒ SKU về mức chung; xoá quy tắc không có ⇒ daXoa false, không ghi sổ',
            x1.daXoa && x1.rules.length === 3 && !x2.daXoa && ctx.kho._nhatKy.length === nSo && !dongSku(st4, 'OC4')?.marginRule, json({ x1, x2 }))

        // thực thi đọc lại quy tắc HIỆN TẠI: lập theo sàn chung, chủ shop thêm quy tắc nâng sàn rồi mới duyệt ⇒ không ghi Lazada
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const ctx2 = ngCanh()
        const k2 = await taoKeHoachGiaLazada(ctx2, { itemId: '101', price: 132000 })
        await luuCauHinhLazada(ctx2, { executionMode: 'auto' })
        await luuLaiRiengLazada(ctx2, { rule: { scope: 'sku', key: 'OC4', targetMarginRate: 0.3, minMarginRate: 0.2 } })
        const r = await thucThiLazada(ctx2, k2.id)
        dung('10m. thực thi đọc lại lãi riêng: quy tắc thêm SAU khi lập ⇒ failed, KHÔNG ghi Lazada',
            r.status === 'failed' && /đã đổi từ lúc lập kế hoạch/.test(r.result?.message || '') && ghiLz().length === 0, json(r.result))

        // chu kỳ: OC4 theo quy tắc riêng — kế hoạch mang quy tắc, giá ≥ sàn riêng
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const ctx3 = ngCanh()
        await luuLaiRiengLazada(ctx3, { rule: { scope: 'sku', key: 'OC4', targetMarginRate: 0.3, minMarginRate: 0.2 } })
        const sanRieng = dongSku(await xayTrangThaiLazada(ctx3), 'OC4')?.pricing.floor
        await chayChuKyLazada(ctx3)
        const kOc = ctx3.kho._keHoach.find(k => k.data?.sellerSku === 'OC4')
        dung('10n. chu kỳ: SKU theo lãi riêng — kế hoạch mang quy tắc, giá không dưới sàn riêng',
            kOc?.data?.economics?.marginRule?.key === 'OC4' && kOc.data.price >= sanRieng && kOc.data.economics.floor === sanRieng, json(kOc?.data))

        // trần 500 quy tắc — sửa quy tắc đã có khi đầy vẫn được
        const ctx4 = ngCanh()
        for (let i = 0; i < 500; i++) await luuLaiRiengLazada(ctx4, { scope: 'sku', key: `M${i}`, targetMarginRate: 0.2, minMarginRate: 0.1 })
        const tran = await nem(() => luuLaiRiengLazada(ctx4, { scope: 'sku', key: 'M500', targetMarginRate: 0.2, minMarginRate: 0.1 }))
        const sua = await luuLaiRiengLazada(ctx4, { scope: 'sku', key: 'M7', targetMarginRate: 0.3, minMarginRate: 0.1 })
        dung('10o. tối đa 500 quy tắc; sửa quy tắc đã có khi đầy vẫn được', tran instanceof ToolError && /Tối đa 500/.test(tran.message) && sua.rules.length === 500, tran?.message)

        // cùng khoá với nút «Đẩy giá lên sàn» (lib/dayGiaLenSan nhánh Lazada: khoaListing({ sku: SellerSku }, vốn))
        const pol = chuanHoaChinhSachLazada({ marginRules: [{ scope: 'nhom', key: 'Áo', targetMarginRate: 0.3, minMarginRate: 0.2 }, { scope: 'sku', key: 'X1', targetMarginRate: 0.4, minMarginRate: 0.25 }] })
        const v = { giaVon: 1, sku: 'KHO-1', nhomHang: 'Áo', nhomCha: [] as string[] }
        const a = polSku(pol, { sellerSku: 'X1' }, v), b = polCua(pol, khoaListing({ sku: 'X1' }, v))
        const c = polSku(pol, { sellerSku: 'Y' }, v), d = polCua(pol, khoaListing({ sku: 'Y' }, v))
        const e = polSku(pol, { sellerSku: 'Y' }, { ...v, sku: 'X1' })
        dung('10p. polSku = đúng khoá của nút «Đẩy giá lên sàn»: SellerSku, rồi mã kho, rồi nhóm',
            a.laiRieng?.key === 'X1' && b.laiRieng?.key === 'X1' && c.laiRieng?.key === 'Áo' && d.laiRieng?.key === 'Áo' && e.laiRieng?.key === 'X1' && a.minMarginRate === 0.25)

        const nguon = (p: string) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8')
        const lz = nguon('src/lib/lazadaPilot.ts'), rt = nguon('src/routes/lazadaPilot.ts'), dc = nguon('src/lib/pilotDoiCauHinh.ts')
        const goiTinh = (lz.match(/thamSoTinh\(/g) || []).length - 1   // trừ chính dòng khai báo hàm
        dung('10q. lazadaPilot: MỌI thamSoTinh(…) theo chính sách của SKU (polH), không theo chính sách cả gian',
            goiTinh >= 4 && goiTinh === (lz.match(/thamSoTinh\(polH,/g) || []).length, `${goiTinh} lời gọi`)
        dung('10r. lyDoPhiChuaDuTin theo biên của SKU, không theo biên cả gian', !/lyDoPhiChuaDuTin\([^)]*\b(pol|cfg\.policy|polS)\.minMarginRate/.test(lz))
        dung('10s. route: margin-rule-save / -delete là thao tác GHI', /'margin-rule-save': \{ ghi: true/.test(rt) && /'margin-rule-delete': \{ ghi: true/.test(rt))
        dung('10t. form chính sách bỏ marginRules; sổ đổi cấu hình Lazada có nhãn lãi riêng',
            /marginRules: _boQua/.test(lz) && /export const NHAN_LAZADA[\s\S]*?'policy\.marginRules'[\s\S]*?\n\}/.test(dc) && /NHAN_LAZADA[^}]*'policy\.marginRules'/.test(dc))

        // bộ chọn «Một mã hàng»: tìm trong kho, chỉ đọc
        datLai(); datLazada(); goi.length = 0
        const ctx5 = ngCanh()
        const tim = await timHangKhoLazada(ctx5, { keyword: 'ao' })
        const tSku = tim.products.map((p: any) => p.sku).sort()
        const tS = tim.products.find((p: any) => p.sku === 'AOTHUN-S'), tM = tim.products.find((p: any) => p.sku === 'AO-M')
        dung('10u. tìm mã hàng trong kho theo tên / SKU; mã kho đã nối với gian ⇒ listed; trường đủ cho bộ chọn; không gọi Lazada',
            JSON.stringify(tSku) === JSON.stringify(['AO-M', 'AOTHUN-S']) && tS?.listed === true && tM?.listed === false && tS?.hasCost === true && tS?.hasImage === true
            && tS?.category === 'Nhóm' && goi.length === 0 && ctx5.kho._nhatKy.length === 0, json(tim))
        dung('10v. từ khoá rỗng ⇒ không tìm; route product-search là thao tác ĐỌC',
            (await timHangKhoLazada(ctx5, { keyword: '  ' })).products.length === 0 && /'product-search': \{ ghi: false/.test(rt))
    }

    // ─── 11. Trợ lý AI quản giá Lazada — tool lazada_* (08/12/2026) ─────────────
    {
        // Nạp muộn: bộ MCP kéo theo nhiều module, mục 1–10 không cần
        const { TOOLS } = await import('../src/routes/mcp')
        const { TOOL_NHAY_CAM } = await import('../src/services/aiAgentRunner')
        const tenLz = LAZADA_TOOLS.map(t => t.name)
        dung('11a. 4 tool lazada_* nằm trong bộ MCP; chỉ lazada_update_price GHI và nằm trong TOOL_NHAY_CAM; cả bộ thuộc tiện ích lazada_pilot',
            tenLz.length === 4 && tenLz.every(n => TOOLS.some(t => t.name === n))
            && LAZADA_TOOLS.filter(t => t.write).map(t => t.name).join() === 'lazada_update_price' && LAZADA_TOOL_NHAY_CAM.every(n => TOOL_NHAY_CAM.has(n))
            && LAZADA_TOOLS.every(t => t.tienIch === TIEN_ICH_LAZADA_PILOT), json(tenLz))
        dung('11b. cửa quyền xem (lib/quyenToolAi.TOOL_LAZADA_PILOT) đúng bằng bộ lazada_*',
            JSON.stringify([...TOOL_LAZADA_PILOT].sort()) === JSON.stringify([...tenLz].sort()), json(TOOL_LAZADA_PILOT))
        const anVoi = async (role: string, quyen: string[] | null, hong = false) => toolAiBiChan({
            user: { userId: 'u', role, isMainBranch: true },
            storePrisma: { user: { findUnique: async () => { if (hong) throw new Error('mất kết nối'); return { permissions: quyen ? JSON.stringify(quyen) : null } } } },
        } as any)
        const coLz = (s: Set<string>) => tenLz.filter(n => s.has(n))
        const thieuTien = coLz(await anVoi('staff', ['online_products.view']))
        const duQuyen = coLz(await anVoi('staff', ['online_products.view', 'products.view_cost']))
        const quanLy = coLz(await anVoi('manager', null))
        const chu = coLz(await anVoi('admin', null))
        const hong = coLz(await anVoi('staff', ['online_products.view', 'products.view_cost'], true))
        dung('11c. Trợ lý AI theo đúng cửa XEM của trang Lazada Pilot: thiếu «Giá vốn» / «Lợi nhuận» ⇒ ẩn cả 4 tool; đủ quyền / quản lý / chủ ⇒ không ẩn; đọc quyền hỏng ⇒ ẩn',
            thieuTien.length === 4 && duQuyen.length === 0 && quanLy.length === 0 && chu.length === 0 && hong.length === 4, json({ thieuTien, duQuyen, quanLy, chu, hong }))

        datDemTienIch('LZ_CHUA', ['online', 'shopee_pilot'])
        let cham = 0
        const csdlCam: any = new Proxy({}, { get: (_t, k) => { if (k === 'then') return undefined; cham++; throw new Error('không được chạm CSDL') } })
        const chuaBat: any[] = []
        for (const t of LAZADA_TOOLS) {
            chuaBat.push(await nem(() => t.run(t.write ? { item_id: '101', gia_moi: 132000 } : {}, { prisma: csdlCam, scopes: 'read,write', storeCode: 'LZ_CHUA' } as any)))
        }
        dung('11d. cửa hàng chưa bật Lazada Pilot ⇒ cả 4 tool từ chối bằng câu rõ ràng, KHÔNG chạm CSDL',
            chuaBat.every(e => e instanceof ToolError && /Lazada Pilot/.test(e.message)) && cham === 0, json(chuaBat.map(e => e?.message)))

        const nguoiAi = 'ai:MCP (thử)'
        const ctxAi = (kho: Kho = khoMoi(), them: any = {}) => ({ ...ngCanh(kho), nguoi: nguoiAi, ...them }) as NgCanhLazada & { kho: Kho }

        // ── ba tool CHỈ ĐỌC
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c1 = ctxAi()
        const tt = await thongTinLazadaChoAi(c1)
        dung('11e. lazada_shop_info: gian, Xem trước (nói rõ chỉ lập NHÁP), phí 14% đo từ 40 đơn đủ tin, 7 SKU / 3 đổi được / 1 khuyến mãi, hàng kho chưa đăng (TUI), lượt ghi còn đủ; không ghi gì',
            tt.gian?.ten === 'Kengi Lazada' && /Xem trước/.test(tt.cheDo) && /NHÁP/.test(tt.cheDo) && tt.phiSan?.tyLePct === 14 && tt.phiSan?.soDonDaDo === 40 && tt.phiSan?.duTinChoMayTuHaGia === true
            && tt.soSku === 7 && tt.soSkuDoiDuocGia === 3 && tt.soSkuKhuyenMai === 1 && tt.soNhapChoDuyet === 0 && tt.hangKhoConTonChuaCoTrenGian.some((u: any) => u.sku === 'TUI')
            && tt.chinhSach.bienDoMoiLanDoiGiaPct === 10 && tt.chinhSach.conLuotGhiHomNay === tt.chinhSach.thaoTacGhiMoiNgay && ghiLz().length === 0 && c1.kho._keHoach.length === 0, json(tt))
        const so = await soatSkuLazadaChoAi(c1, {})
        const dongAi = (sku: string) => so.sku.find((x: any) => x.sellerSku === sku)
        const st11 = await xayTrangThaiLazada(c1)
        dung('11f. lazada_review_skus: OC4 + KM DƯỚI GIÁ SÀN (KM tính ở giá khuyến mãi 120.000), AO-L + MOI chưa nối mã kho, TAT (tắt) không liệt kê; OC4 sàn 127.200 / đề xuất 146.000, lãi mỗi đơn = cột trang',
            so.duoiGiaSan === 2 && dongAi('OC4')?.vanDe.includes('DƯỚI GIÁ SÀN') && dongAi('KM')?.vanDe.includes('DƯỚI GIÁ SÀN') && dongAi('KM')?.giaKhachTra === 120000
            && so.chuaNoiMaKho === 2 && !!dongAi('AO-L') && !!dongAi('MOI') && !dongAi('TAT') && so.khuyenMai === 1
            && dongAi('OC4')?.giaSan === 127200 && dongAi('OC4')?.giaDeXuat === 146000 && typeof dongAi('OC4')?.laiMoiDonHienTai === 'number'
            && dongAi('OC4')?.laiMoiDonHienTai === dongSku(st11, 'OC4')?.currentProfit && dongAi('OC4')?.doiGiaDuoc === true && dongAi('KM')?.doiGiaDuoc === false, json(so))
        dung('11g. trang: lãi / biên ở giá khách trả có cho SKU đủ vốn + phí (OC4), không có cho SKU thiếu vốn (AO-L)',
            dongSku(st11, 'OC4')?.currentProfit != null && dongSku(st11, 'OC4')?.currentMarginRate != null && dongSku(st11, 'AO-L')?.currentProfit === undefined,
            json([dongSku(st11, 'OC4'), dongSku(st11, 'AO-L')]))
        const loc = await soatSkuLazadaChoAi(c1, { tu_khoa: 'ao-', chi_van_de: false })
        const cat = await soatSkuLazadaChoAi(c1, { chi_van_de: false, limit: 2 })
        dung('11h. lọc từ khoá (cả SKU không vấn đề) + cắt limit nhưng số đếm vẫn trên toàn gian',
            JSON.stringify(loc.sku.map((x: any) => x.sellerSku).sort()) === JSON.stringify(['AO-L', 'AO-M', 'AO-S']) && cat.sku.length === 2 && cat.duoiGiaSan === 2 && !!cat.ghiChuDanhSach,
            json({ loc: loc.sku.map((x: any) => x.sellerSku), cat }))
        const g = await tinhGiaSkuLazadaChoAi(c1, { item_id: '101' })
        dung('11i. lazada_suggest_price OC4: vốn 100.000, sàn 127.200, đề xuất 146.000, lãi ở giá khách trả = cột trang, biên độ 108.000–132.000',
            g.tinhDuoc === true && g.giaVon === 100000 && g.giaSan === 127200 && g.giaDeXuat === 146000 && g.oGiaKhachTra?.loiNhuan === dongSku(st11, 'OC4')?.currentProfit
            && g.bienDoMoiLan?.tu === 108000 && g.bienDoMoiLan?.den === 132000 && !g.thuGia, json(g))
        const t132 = (await tinhGiaSkuLazadaChoAi(c1, { item_id: '101', gia_thu: 132000 })).thuGia
        const t125 = (await tinhGiaSkuLazadaChoAi(c1, { item_id: '101', gia_thu: 125000 })).thuGia
        const t200 = (await tinhGiaSkuLazadaChoAi(c1, { item_id: '101', gia_thu: 200000 })).thuGia
        dung('11j. thử giá: 132.000 ghi được (Xem trước ⇒ nói rõ chỉ lập NHÁP); 125.000 dưới GIÁ SÀN; 200.000 vượt biên độ — kèm lý do',
            t132?.ghiDuoc === true && /NHÁP/.test(t132.sauKhiGoiUpdate) && t125?.ghiDuoc === false && t125.viSaoKhong.some((x: string) => /GIÁ SÀN/.test(x))
            && t200?.ghiDuoc === false && t200.viSaoKhong.some((x: string) => /vượt biên độ/.test(x)) && /TỪ CHỐI/.test(t200.sauKhiGoiUpdate), json({ t132, t125, t200 }))
        const nhieu = await nem(() => tinhGiaSkuLazadaChoAi(c1, { item_id: '202' }))
        const am = await tinhGiaSkuLazadaChoAi(c1, { seller_sku: 'ao-m' })
        const al = await tinhGiaSkuLazadaChoAi(c1, { item_id: '202', sku_id: '2023' })
        const km = await tinhGiaSkuLazadaChoAi(c1, { item_id: '303', gia_thu: 160000 })
        dung('11k. mã nhiều phân loại không chọn SKU ⇒ liệt kê SKU; chỉ seller_sku (không phân biệt hoa thường) ⇒ tìm cả gian; SKU thiếu vốn ⇒ tinhDuoc=false; SKU khuyến mãi ⇒ thử giá báo lý do khuyến mãi',
            nhieu instanceof ToolError && /3 SKU/.test(nhieu.message) && /AO-S/.test(nhieu.message) && /AO-L/.test(nhieu.message)
            && am.sellerSku === 'AO-M' && am.giaVon === 50000 && am.tinhDuoc === true && al.tinhDuoc === false && !!al.lyDo
            && km.thuGia?.ghiDuoc === false && km.thuGia.viSaoKhong.some((x: string) => /khuyến mãi/.test(x)), json({ nhieu: nhieu?.message, am, al, km: km.thuGia }))
        const sai = await nem(() => tinhGiaSkuLazadaChoAi(c1, { item_id: '999' }))
        const rong = await nem(() => tinhGiaSkuLazadaChoAi(c1, {}))
        dung('11l. mã không có trên Lazada / thiếu cả item_id lẫn seller_sku ⇒ ToolError nói rõ; ba tool đọc không gọi ghi, không lập kế hoạch',
            sai instanceof ToolError && /999/.test(sai.message) && rong instanceof ToolError && /item_id/.test(rong.message) && ghiLz().length === 0 && c1.kho._keHoach.length === 0,
            json([sai?.message, rong?.message]))

        // ── lazada_update_price: Xem trước ⇒ chỉ nháp
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c2 = ctxAi()
        const u1 = await doiGiaLazadaQuaPilot(c2, { item_id: '101', gia_moi: 132000, ly_do: 'Đang dưới giá sàn' })
        const kh = c2.kho._keHoach
        dung('11m. Xem trước: lazada_update_price CHỈ lập nháp (nhap, nói rõ CHƯA ghi), người lập ai:…, khoá ai:price:…, lý do AI lưu vào kế hoạch; KHÔNG gọi ghi Lazada',
            u1.nhap === true && u1.daDoi === false && /CHƯA ghi lên Lazada/.test(u1.thongBao) && u1.giaCu === 120000 && u1.giaMoi === 132000
            && kh.length === 1 && kh[0].status === 'draft' && kh[0].createdBy === nguoiAi && String(kh[0].idempotencyKey).startsWith('ai:price:lz1:101:1011:132000:')
            && kh[0].data.reason === 'Đang dưới giá sàn' && ghiLz().length === 0, json({ u1, kh }))
        const u2 = await doiGiaLazadaQuaPilot(c2, { item_id: '101', gia_moi: 132000 })
        const u3 = await nem(() => doiGiaLazadaQuaPilot(c2, { item_id: '101', gia_moi: 130000 }))
        dung('11n. gọi lại y hệt ⇒ CÙNG nháp ("đã có từ trước"); giá khác cùng SKU ⇒ từ chối vì đang có nháp chờ duyệt — không nháp chồng',
            u2.nhap === true && u2.planId === u1.planId && /đã có từ trước/.test(u2.thongBao) && u3 instanceof ToolError && /nháp chờ duyệt/.test(u3.message)
            && c2.kho._keHoach.length === 1 && ghiLz().length === 0, json({ u2, u3: u3?.message }))

        // ── Tự động ⇒ ghi thật, một lần
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c3 = ctxAi()
        await luuCauHinhLazada(c3, { executionMode: 'auto' })
        const a1 = await doiGiaLazadaQuaPilot(c3, { item_id: '101', gia_moi: 132000 })
        const g1 = ghiLz()
        dung('11o. Tự động: ghi Lazada ĐÚNG MỘT lần (101 / SkuId 1011 / OC4 / 132.000), daDoi + giá cũ / mới / sàn + lãi sau đổi, sổ ghi một dòng price, người lập ai:…',
            a1.daDoi === true && g1.length === 1 && g1[0][1] === '101' && g1[0][2] === 132000 && g1[0][3] === '1011' && g1[0][4] === 'OC4'
            && a1.giaCu === 120000 && a1.giaMoi === 132000 && a1.giaSan === 127200 && typeof a1.sau?.loiNhuan === 'number'
            && c3.kho._nhatKy.filter(w => w.action === 'price').length === 1 && c3.kho._keHoach[0]?.createdBy === nguoiAi, json(a1))
        const a2 = await doiGiaLazadaQuaPilot(c3, { item_id: '101', gia_moi: 132000 })
        dung('11p. gọi lại y hệt trong ngày ⇒ báo đã đổi xong, KHÔNG ghi lần hai', a2.daDoi === true && /đã đổi xong/.test(a2.ghiChu || '') && ghiLz().length === 1, json(a2))
        const a3 = await nem(() => doiGiaLazadaQuaPilot(c3, { item_id: '101', gia_moi: 140000 }))
        dung('11q. giá khác trong 24 giờ (SKU đã trên sàn) ⇒ từ chối "vừa đổi giá", KHÔNG lập kế hoạch, không ghi',
            a3 instanceof ToolError && /vừa đổi giá/.test(a3.message) && c3.kho._keHoach.length === 1 && ghiLz().length === 1, a3?.message)
        bayGio = NOW + 25 * GIO
        const a4 = await doiGiaLazadaQuaPilot(ctxAi(c3.kho), { item_id: '101', gia_moi: 140000 })
        dung('11r. qua 24 giờ ⇒ đổi được', a4.daDoi === true && ghiLz().length === 2 && ghiLz()[1][2] === 140000, json(a4))
        bayGio = NOW

        // ── rào như chu kỳ
        const keHoachCu = (id: string, status: string, price: number, giaTruoc: number, tuoi: number, result: any) => ({
            id, kind: 'price', status, idempotencyKey: `tay:${id}`,
            data: { khoa: '101:1011', itemId: '101', sku: 'OC4', sellerSku: 'OC4', price, snapshot: { price: giaTruoc } }, result,
            createdBy: 'lich', createdAt: NOW - tuoi, updatedAt: NOW - tuoi,
        })
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c4 = ctxAi()
        await luuCauHinhLazada(c4, { executionMode: 'auto' })
        c4.kho._keHoach.push(keHoachCu('ok1', 'succeeded', 120000, 125000, GIO, { old_price: 125000, new_price: 120000 }))
        const b1 = await doiGiaLazadaQuaPilot(c4, { item_id: '101', gia_moi: 130000 })
        dung('11s. vừa đổi 1 giờ trước nhưng đang DƯỚI GIÁ SÀN và AI nâng lên ⇒ được (như chu kỳ)', b1.daDoi === true && ghiLz().length === 1 && ghiLz()[0][2] === 130000, json(b1))

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c5 = ctxAi()
        c5.kho._keHoach.push(keHoachCu('ok2', 'succeeded', 125000, 120000, 2 * NGAY, { old_price: 120000, new_price: 125000 }))
        const b2 = await nem(() => doiGiaLazadaQuaPilot(c5, { item_id: '101', gia_moi: 130000 }))
        const b2t = (await tinhGiaSkuLazadaChoAi(c5, { item_id: '101', gia_thu: 130000 })).thuGia
        dung('11t. giá đang bán ≠ giá Pilot ghi lần cuối (chủ shop sửa tay) ⇒ AI để yên — Xem trước cũng không lập nháp; suggest báo trước cùng lý do',
            b2 instanceof ToolError && /sửa tay/.test(b2.message) && c5.kho._keHoach.length === 1 && b2t?.ghiDuoc === false && b2t.viSaoKhong.some((x: string) => /sửa tay/.test(x)),
            json([b2?.message, b2t]))

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c6 = ctxAi()
        c6.kho._keHoach.push(keHoachCu('huy1', 'cancelled', 130000, 120000, 3 * NGAY, null))
        const b3 = await nem(() => doiGiaLazadaQuaPilot(c6, { item_id: '101', gia_moi: 132000 }))
        c6.kho._keHoach[0].result = { tuHuy: true, message: 'máy tự huỷ' }
        const b4 = await doiGiaLazadaQuaPilot(c6, { item_id: '101', gia_moi: 132000 })
        dung('11u. chủ shop HUỶ kế hoạch SKU này 3 ngày trước ⇒ AI không đề xuất lại (14 ngày); máy tự huỷ thì không tính',
            b3 instanceof ToolError && /đã huỷ kế hoạch/.test(b3.message) && b4.nhap === true, json([b3?.message, b4]))

        // phí KHAI 25% (5 đơn — chưa đo): OC4 sàn 142.900; AO-S sàn 57.200
        datLai(5, { commissionRate: 25 }); datLazada(); goi.length = 0; bayGio = NOW
        const c7 = ctxAi()
        await luuCauHinhLazada(c7, { executionMode: 'auto' })
        const h1 = await nem(() => doiGiaLazadaQuaPilot(c7, { item_id: '202', seller_sku: 'AO-S', gia_moi: 81000 }))
        const h2 = await nem(() => doiGiaLazadaQuaPilot(c7, { item_id: '202', seller_sku: 'AO-S', gia_moi: 81000 }))
        const nhapAs = c7.kho._keHoach.filter(k => k.status === 'draft')
        const h3 = await doiGiaLazadaQuaPilot(c7, { item_id: '101', gia_moi: 142900 })
        dung('11v. phí KHAI (chưa đo): AI HẠ giá ⇒ không ghi, để NHÁP chờ chủ shop (gọi lại không nháp chồng); AI TĂNG lên sàn ⇒ ghi',
            h1 instanceof ToolError && /nháp chờ/.test(h1.message) && h2 instanceof ToolError && /nháp chờ/.test(h2.message) && nhapAs.length === 1 && nhapAs[0].data.sellerSku === 'AO-S'
            && h3.daDoi === true && ghiLz().length === 1 && ghiLz()[0][2] === 142900, json({ h1: h1?.message, h2: h2?.message, h3 }))

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c8 = ctxAi()
        await luuCauHinhLazada(c8, { executionMode: 'auto', policy: { maxWritesPerDay: 1 } })
        await c8.kho.ghiNhatKy({ action: 'price', status: 'succeeded', planId: null, payload: {}, response: null })
        const tr = await nem(() => doiGiaLazadaQuaPilot(c8, { item_id: '101', gia_moi: 132000 }))
        dung('11w. hết lượt ghi hôm nay (trần CHUNG với chu kỳ / người) ⇒ từ chối TRƯỚC khi lập kế hoạch, không gọi Lazada',
            tr instanceof LoiHetLuotGhi && /giới hạn 1/.test(tr.message) && c8.kho._keHoach.length === 0 && ghiLz().length === 0, tr?.message)

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const doi = khoDoiBoNho()
        const c9 = ctxAi(khoMoi(), { doi })
        await luuCauHinhLazada(c9, { executionMode: 'auto' })
        await datKhanCap(doi, { bat: true, lyDo: 'Thử dừng', nguoi: 'chu@shop' })
        const d1t = (await tinhGiaSkuLazadaChoAi(c9, { item_id: '101', gia_thu: 132000 })).thuGia
        const d1 = await doiGiaLazadaQuaPilot(c9, { item_id: '101', gia_moi: 132000 })
        dung('11x. Trung tâm Pilot DỪNG KHẨN CẤP ⇒ Tự động mà AI cũng chỉ lập NHÁP (nói rõ đang dừng), không gọi Lazada; suggest báo trước',
            d1.nhap === true && /DỪNG KHẨN CẤP/.test(d1.thongBao) && /chỉ lập nháp/.test(d1.thongBao) && ghiLz().length === 0 && /dừng máy/.test(d1t?.sauKhiGoiUpdate || ''),
            json({ d1, d1t }))

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c10 = ctxAi()
        await luuCauHinhLazada(c10, { executionMode: 'auto' })
        const p1 = await nem(() => doiGiaLazadaQuaPilot(c10, { item_id: '303', gia_moi: 140000 }))
        const p2 = await nem(() => doiGiaLazadaQuaPilot(c10, { item_id: '404', gia_moi: 100000 }))
        const p3 = await nem(() => doiGiaLazadaQuaPilot(c10, { item_id: '101', gia_moi: 0 }))
        dung('11y. SKU đang khuyến mãi / đang tắt trên Lazada / giá 0 ⇒ từ chối, không lập kế hoạch, không ghi',
            p1 instanceof ToolError && /khuyến mãi/.test(p1.message) && p2 instanceof ToolError && /trạng thái/.test(p2.message) && p3 instanceof ToolError
            && c10.kho._keHoach.length === 0 && ghiLz().length === 0, json([p1?.message, p2?.message, p3?.message]))

        // ── lỗi lúc ghi
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c11 = ctxAi()
        await luuCauHinhLazada(c11, { executionMode: 'auto' })
        loiGia = new Error('fetch failed')
        const m1 = await nem(() => doiGiaLazadaQuaPilot(c11, { item_id: '101', gia_moi: 132000 }))
        loiGia = null
        const m2 = await nem(() => doiGiaLazadaQuaPilot(c11, { item_id: '101', gia_moi: 132000 }))
        dung('11z. mất mạng lúc ghi ⇒ KHÔNG RÕ (kiểm Seller Center), kế hoạch uncertain; gọi lại ⇒ vẫn KHÔNG RÕ, KHÔNG ghi lần hai',
            m1 instanceof LoiKhongRoLazada && /Seller Center/.test(m1.message) && c11.kho._keHoach[0]?.status === 'uncertain'
            && m2 instanceof LoiKhongRoLazada && /KHÔNG RÕ/.test(m2.message) && ghiLz().length === 1 && c11.kho._keHoach.length === 1, json([m1?.message, m2?.message]))

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c12 = ctxAi()
        await luuCauHinhLazada(c12, { executionMode: 'auto' })
        loiGia = new Error('Lazada từ chối: [E501] Update product price failed')
        const f1 = await nem(() => doiGiaLazadaQuaPilot(c12, { item_id: '101', gia_moi: 132000 }))
        loiGia = null
        const f2 = await doiGiaLazadaQuaPilot(c12, { item_id: '101', gia_moi: 132000 })
        const khoa12 = c12.kho._keHoach.map(k => `${k.status}:${k.idempotencyKey}`)
        dung('11z2. Lazada từ chối (lỗi thường) ⇒ "Không đổi giá", kế hoạch failed; gọi lại ⇒ lượt thử MỚI (khoá đuôi :2) và ghi được',
            f1 instanceof ToolError && !(f1 instanceof LoiKhongRoLazada) && /Không đổi giá OC4/.test(f1.message) && f2.daDoi === true
            && c12.kho._keHoach.length === 2 && c12.kho._keHoach[0].status === 'failed' && String(c12.kho._keHoach[1].idempotencyKey).endsWith(':2'), json({ f1: f1?.message, khoa12 }))

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c13 = ctxAi()
        await luuCauHinhLazada(c13, { executionMode: 'auto' })
        loiGia = new Error('Lazada từ chối kênh: [IllegalAccessToken] The specified access token is invalid or expired')
        const tk = await nem(() => doiGiaLazadaQuaPilot(c13, { item_id: '101', gia_moi: 132000 }))
        loiGia = null
        doiSan(() => { loiDoc = new Error('Lazada từ chối kênh: [IllegalAccessToken] expired') })
        const tk2 = await nem(() => tinhGiaSkuLazadaChoAi(ctxAi(), { item_id: '101' }))
        doiSan(() => { loiDoc = null })
        dung('11z3. token hỏng (lúc ghi / lúc đọc) ⇒ câu uỷ quyền lại chỉ đường «Cấp lại quyền»',
            tk instanceof LoiTokenLazada && /Cấp lại quyền/.test(tk.message) && tk2 instanceof LoiTokenLazada && /Cấp lại quyền/.test(tk2.message), json([tk?.message, tk2?.message]))

        // ── qua lớp tool (tiện ích bật), kho chung với trang
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        datDemTienIch('LZ_AI', [TIEN_ICH_LAZADA_PILOT])
        const khoT = khoMoi()
        const ctxTool: any = { prisma, scopes: 'read,write', storeCode: 'LZ_AI', nguon: 'MCP (chu@shop)', lazadaGia: { kho: khoT, taoLazada: lzGia, bayGio: () => bayGio } }
        const tool = (n: string) => LAZADA_TOOLS.find(t => t.name === n)!
        const e1 = await tool('lazada_update_price').run({ item_id: '101', gia_moi: 132000, ly_do: 'nâng lên sàn' }, ctxTool)
        const e2 = await tool('lazada_shop_info').run({}, ctxTool)
        dung('11z4. qua tool (tiện ích bật): update lập nháp, người lập "ai:MCP (chu@shop)"; shop_info thấy 1 nháp chờ duyệt; không ghi Lazada',
            e1.nhap === true && khoT._keHoach[0]?.createdBy === 'ai:MCP (chu@shop)' && e2.soNhapChoDuyet === 1 && ghiLz().length === 0, json({ e1, nhap: e2.soNhapChoDuyet }))
    }

    console.log(`\n${dat} ca đạt, ${loi} ca hỏng`)
    if (loi) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
