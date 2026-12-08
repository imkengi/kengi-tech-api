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
 * 12. Khuyến mãi — giá special price có hạn ngày (08/12/2026): đọc hạn (Long Time / có hạn / sắp chạy / hết hạn + biên 1 giờ / +100
 *     năm), payload JSON + rào trước khi gửi; KM hết hạn ⇒ đổi giá gốc như thường, sắp chạy ⇒ để yên; đặt mới (giảm %, hạn, nâng
 *     lên sàn, loại từng SKU, chồng kế hoạch), sửa (giữ hạn; hạ theo mức giảm + biên độ, nâng luôn được), kết thúc sớm (hạn hôm
 *     nay); thực thi: Xem trước không ghi, Tự động mỗi SKU một lời gọi + một dòng sổ, đủ lượt cho cả kế hoạch, soát lại giá / KM /
 *     vốn lúc ghi, mất mạng ⇒ KHÔNG RÕ + dừng, lỗi thường ⇒ từng dòng, token ⇒ dừng, duyệt muộn ⇒ chạy từ hôm nay.
 * 13. Đăng sản phẩm mới (08/12/2026): lớp gọi API (cây ngành, thuộc tính, gợi ý ngành, lỗi đọc), danh bạ thương hiệu, form, kế
 *     hoạch, thực thi (KHÔNG RÕ / hỏng / ảnh / rào lúc ghi), chu kỳ tự đăng theo hồ sơ (mặc định TẮT), nối dây.
 * 14. Combo & quà tặng — Flexi Combo (08/12/2026): tham số gửi + đọc phản hồi + phân loại lỗi CHẮC chưa ghi ≠ KHÔNG RÕ; rào lãi
 *     đơn xấu nhất (theo món: món này + món rẻ nhất; theo tiền: max(ngưỡng, giá)); lập kế hoạch (bậc, ngày, quà, loại từng SKU,
 *     idempotency); khoá chéo combo ↔ khuyến mãi / hạ giá gốc (người, AI, chu kỳ) — nâng giá vẫn được; thực thi Xem trước không
 *     ghi, Tự động tạo ĐÚNG MỘT lần + thêm SKU + đọc lại; giá / vốn đổi lúc duyệt ⇒ bỏ SKU; thiếu quyền ⇒ câu xin nhóm quyền;
 *     mất mạng ⇒ dò lại theo tên, không thấy ⇒ KHÔNG RÕ; kết thúc combo (đọc lại khi Lazada báo lỗi); kẹt 'running' ⇒ KHÔNG RÕ.
 */
import * as fs from 'fs'
import * as path from 'path'
import {
    khoBoNhoLazada, chuanHoaChinhSachLazada, docChinhSachLazada, xayTrangThaiLazada, taoKeHoachGiaLazada, thucThiLazada,
    chayChuKyLazada, luuCauHinhLazada, huyKeHoachLazada, chayTheoLichLazada, kiemKetNoiLazada, moDichVuLazada,
    laLoiTokenLazada, skuTuMaLazada, khoaSkuLazada, xoaBoNhoDocLazada, LoiKhuyenMaiLazada, LoiHetLuotGhi,
    luuLaiRiengLazada, xoaLaiRiengLazada, timHangKhoLazada, polSku,
    taoKeHoachKmLazada, taoKeHoachSuaKmLazada, taoKeHoachKetThucKmLazada,
    doiGiaLazadaQuaPilot, thongTinLazadaChoAi, soatSkuLazadaChoAi, tinhGiaSkuLazadaChoAi, LoiKhongRoLazada, LoiTokenLazada,
    quetDanhBaThuongHieuLazada, timThuongHieuLazada, tuyChonDangLazada, thuocTinhNganhLazada, timNganhLazada, goiYAnhChoSkuLazada,
    taoKeHoachDangLazada, luuHoSoLazada, xoaHoSoLazada, loiDangChacChuaTao, HUONG_DAN_LAZADA_PILOT,
    taoKeHoachComboLazada, taoKeHoachKetThucComboLazada, kinhTeComboSku, locSkuComboLazada, chuanBacComboLazada, loiComboChacChuaGui,
    type NgCanhLazada, type DichVuLazada,
} from '../src/lib/lazadaPilot'
import { LAZADA_TOOLS, LAZADA_TOOL_NHAY_CAM } from '../src/routes/mcpLazadaTools'
import { TOOL_LAZADA_PILOT, toolAiBiChan } from '../src/lib/quyenToolAi'
import { polCua, khoaListing } from '../src/lib/laiRiengPilot'
import { LazadaService, LoiChuaGuiLazada, LoiQuyenApiLazada } from '../src/services/platforms/lazada'
import { danhGiaGia } from '../src/lib/giaShopee'
import { xoaDemPhiTheoNganh } from '../src/lib/shopeeTuQuan'
import { viecCanNguoi, ketQuaDeBao } from '../src/lib/pilotBaoChuShop'
import { dauNgayVN } from '../src/lib/shopeePilot'
import { ToolError } from '../src/lib/mcpTypes'
import { khoDoiBoNho, datKhanCap, suaGianDoi } from '../src/lib/pilotDoi'
import { lyDoChanPilot, datDemTienIch, giuTienIchQuanTri, TIEN_ICH_LAZADA_PILOT } from '../src/lib/tienIchCuaHang'
import { NHAN_LAZADA } from '../src/lib/pilotDoiCauHinh'
import { goiYAnh } from '../src/lib/goiYAnhSanPham'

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
                && (!where.syncedAt || l.syncedAt != null)
                // mã kho đã có trên gian (lib/shopeeTuQuan.listingDaCo): nối mã kho HOẶC cùng SKU (không phân biệt hoa thường)
                && (!where.OR || where.OR.some((c: any) => (c.localProductId !== undefined && l.localProductId === c.localProductId)
                    || (c.sku?.equals !== undefined && String(l.sku || '').toLowerCase() === String(c.sku.equals).toLowerCase()))))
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
        // tìm MỘT mặt hàng (lib/shopeeTuQuan.timHangKho): SKU không phân biệt hoa thường / id / mã vạch — kèm ảnh + nhóm
        findFirst: async ({ where }: any) => {
            const h = hang.find(x => (where?.OR || []).some((c: any) => (c.sku?.equals !== undefined && x.sku.toLowerCase() === String(c.sku.equals).toLowerCase())
                || (c.id !== undefined && x.id === c.id) || (c.barcode !== undefined && x.barcode === c.barcode)))
            return h ? JSON.parse(JSON.stringify(h)) : null
        },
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
/** lỗi lệnh ghi GIÁ KHUYẾN MÃI (updateSalePrice) — mục 12 */
let loiKm: any = null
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
    loiDoc = null; loiGia = null; loiKm = null; giaSongTheoGhi = true; loiLamMoi = null; coFetch = false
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
        updateSalePrice: async (o: any) => {
            goi.push(['promo', { ...o }])
            if (loiKm) throw loiKm
            // payload thật đi qua bộ dựng JSON của LazadaService — rào trước khi gửi (giá KM < giá gốc, tỷ lệ, ngày) chạy y hệt
            LazadaService.jsonKmMotSku(o)
            const s = items.find(i => String(i.item_id) === String(o.itemId))?.skus.find((x: any) => String(x.SkuId) === String(o.skuId ?? '') || (!o.skuId && x.SellerSku === o.sellerSku))
            if (s && giaSongTheoGhi) {
                s.special_price = o.giaKm
                for (const k of ['special_from_date', 'special_to_date', 'special_from_time', 'special_to_time']) delete s[k]
                if (o.tuNgay) Object.assign(s, { special_from_date: o.tuNgay, special_to_date: o.denNgay })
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
/** lệnh ghi giá khuyến mãi đã gửi Lazada giả (mục 12) */
const ghiKm = () => goi.filter(g => g[0] === 'promo').map(g => g[1])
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

/* ── Lazada giả: ĐĂNG SẢN PHẨM MỚI (mục 13b–13d) — cây ngành, thuộc tính, danh bạ thương hiệu, chuyển ảnh, CreateProduct ── */
let cayGia: any[] = []
let ttGia: Record<string, any[]> = {}
let thGia: { id: string; ten: string; tenEn: string }[] = []
let goiYGia: any[] = []
let loiTH: { tu: number; loi: any } | null = null
let loiTao: any = null
let traTao: any = null
let loiAnh: Record<string, any> = {}
let soTao = 0
const hangMoi = (id: string, sku: string, costPrice: number, stock: number, them: any = {}) => ({
    id, sku, name: sku, description: 'x', costPrice, sellingPrice: costPrice * 2, stock, productType: 'goods', mergedIntoId: null, bundleId: null,
    category: { name: 'Nhóm' }, _count: { images: 1 }, images: [{ url: `https://a/${id}.jpg` }], ...them,
})
/** Gọi SAU datLai + datLazada. Hàng kho thêm: TUI (p6, 2 ảnh, vốn 200k), TUI2, XE (nhóm khác — chưa hồ sơ), MOI (SellerSku ĐÃ có trên
 *  Lazada mã 505, chưa đồng bộ), KHONGVON, KHONGANH, HET (hết hàng). Danh bạ thương hiệu giả 450 dòng: Sunhouse ở dòng 10, No Brand
 *  ở dòng 250 (trang 2). Mã 101 / 202 trên Lazada mang thương hiệu "Sunhouse" (GetProducts chỉ trả TÊN). */
function datDang() {
    cayGia = [
        { id: '10', ten: 'Nhà cửa', duong: 'Nhà cửa', la: false },
        { id: '601', ten: 'Ổ cắm', duong: 'Nhà cửa > Điện > Ổ cắm', la: true },
        { id: '20', ten: 'Thời trang', duong: 'Thời trang', la: false },
        { id: '777', ten: 'Túi xách nữ', duong: 'Thời trang > Túi xách nữ', la: true },
        { id: '888', ten: 'Tranh treo tường', duong: 'Nhà cửa > Tranh treo tường', la: true },
    ]
    const tt = (ten: string, o: any = {}) => ({ id: ten, ten, nhan: ten, batBuoc: false, loai: 'normal', kieuNhap: 'text', laPhanLoai: false, luaChon: [], ...o })
    ttGia = {
        '601': [tt('name', { batBuoc: true }), tt('description'), tt('brand', { batBuoc: true, kieuNhap: 'singleSelect' }), tt('price', { batBuoc: true, loai: 'sku' }),
            tt('SellerSku', { batBuoc: true, loai: 'sku' }), tt('package_weight', { batBuoc: true, loai: 'sku' }),
            tt('warranty_type', { kieuNhap: 'singleSelect', luaChon: [{ id: '1', ten: 'Không bảo hành', tenEn: 'No Warranty' }] })],
        '777': [tt('name', { batBuoc: true }), tt('short_description', { batBuoc: true, kieuNhap: 'richText' }),
            tt('material', { batBuoc: true, nhan: 'Chất liệu', kieuNhap: 'singleSelect', luaChon: [{ id: '1', ten: 'Da', tenEn: 'Leather' }, { id: '2', ten: 'Vải', tenEn: 'Fabric' }] }),
            tt('color_family', { loai: 'sku', nhan: 'Màu', kieuNhap: 'singleSelect', laPhanLoai: true, luaChon: [{ id: '5', ten: 'Đen', tenEn: 'Black' }] }),
            tt('size_cm', { kieuNhap: 'numeric' })],
        '888': [tt('name', { batBuoc: true }), tt('certificate', { batBuoc: true, nhan: 'Giấy chứng nhận', kieuNhap: 'img' })],
    }
    thGia = Array.from({ length: 450 }, (_, i) => ({ id: String(1000 + i), ten: `Hiệu ${i}`, tenEn: '' }))
    thGia[10] = { id: '555', ten: 'Sunhouse', tenEn: 'Sunhouse' }
    thGia[250] = { id: '30768', ten: 'No Brand', tenEn: 'No Brand' }
    goiYGia = [{ id: '777', ten: 'Handbags', duong: 'Fashion > Handbags' }, { id: '99999', ten: 'Ghost', duong: 'Không có trong cây tiếng Việt' }]
    loiTH = null; loiTao = null; traTao = null; loiAnh = {}; soTao = 0
    items[0].attributes.brand = 'Sunhouse'; items[1].attributes.brand = 'Sunhouse'; items[2].attributes.brand = 'No Brand'
    const p6 = hang.find(h => h.id === 'p6')
    Object.assign(p6, { costPrice: 200000, images: [{ url: 'https://a/p6.jpg', isPrimary: true }, { url: 'https://a/p6b.jpg' }], _count: { images: 2 } })
    hang.push(
        hangMoi('p7', 'TUI2', 220000, 20),
        hangMoi('p9', 'XE', 150000, 15, { category: { name: 'Đồ chơi' } }),
        hangMoi('pMOI', 'MOI', 90000, 8),
        hangMoi('pNV', 'KHONGVON', 0, 7),
        hangMoi('pNA', 'KHONGANH', 80000, 6, { _count: { images: 0 }, images: [] }),
        hangMoi('pHET', 'HET', 80000, 0),
    )
    xoaBoNhoDocLazada(prisma)
}
const lzDang = async (): Promise<DichVuLazada> => {
    const fb = await lzGia()
    return {
        ...fb,
        docCayNganh: async () => { goi.push(['cay']); return JSON.parse(JSON.stringify(cayGia)) },
        goiYNganh: async (ten: string, anh?: string | null) => { goi.push(['goiy', ten, anh ?? null]); return goiYGia.map(x => ({ ...x })) },
        docThuocTinhNganh: async (id: any) => { goi.push(['tt', String(id)]); return JSON.parse(JSON.stringify(ttGia[String(id)] || [])) },
        trangThuongHieu: async (startRow: number, pageSize = 200) => {
            goi.push(['th', startRow])
            if (loiTH && startRow >= loiTH.tu) throw loiTH.loi
            return { ds: thGia.slice(startRow, startRow + pageSize).map(x => ({ ...x })), tong: thGia.length, soTrang: Math.ceil(thGia.length / pageSize) }
        },
        chuyenAnh: async (url: string) => { goi.push(['anh', url]); if (loiAnh[url]) throw loiAnh[url]; return `https://vn-live.slatic.net/p/${url.split('/').pop()}` },
        taoSanPham: async (payload: any) => {
            goi.push(['tao', JSON.parse(JSON.stringify(payload))])
            if (loiTao) throw loiTao
            const sku = payload?.Request?.Product?.Skus?.Sku?.[0] || {}
            const id = 9000 + (++soTao)
            const r = traTao ?? { itemId: String(id), skus: [{ sellerSku: sku.SellerSku, skuId: `${id}1`, shopSku: `shop-${id}` }], trangThai: 'Pending QC' }
            // Lazada tạo thật ⇒ lần đọc sau thấy mã mới (SellerSku trùng thì soát trùng phải bắt)
            if (r.itemId) items.push(maLz(Number(r.itemId), payload.Request.Product.Attributes.name, [skuLz(Number(`${id}1`), sku.SellerSku, Number(sku.price))], { primary_category: Number(payload.Request.Product.PrimaryCategory) }))
            return JSON.parse(JSON.stringify(r))
        },
    }
}
/** thân CreateProduct đã gửi Lazada giả */
const taoGui = () => goi.filter(g => g[0] === 'tao').map(g => g[1])
const anhGui = () => goi.filter(g => g[0] === 'anh').map(g => g[1])
const thGoi = () => goi.filter(g => g[0] === 'th').map(g => g[1])

type Kho = ReturnType<typeof khoBoNhoLazada>
const khoMoi = (): Kho => khoBoNhoLazada(() => bayGio)
function ngCanh(kho: Kho = khoMoi()): NgCanhLazada & { kho: Kho } {
    return { prisma, kho, nguoi: 'chu@shop', taoLazada: lzGia, dayTon: dayTonGia, bayGio: () => bayGio } as any
}
/** ngữ cảnh có Lazada giả đủ đường ĐĂNG SẢN PHẨM MỚI */
const ngCanhDang = (kho: Kho = khoMoi()): NgCanhLazada & { kho: Kho } => ({ ...ngCanh(kho), taoLazada: lzDang }) as any
const dongSku = (st: any, sku: string) => st.products.find((p: any) => p.sellerSku === sku)
const listingCua = (id: string) => listing.find(l => l.id === id)
const json = (x: any) => JSON.stringify(x).slice(0, 1500)


/* ── Lazada giả: FLEXI COMBO (mục 14) — combo trên "Lazada" nằm trong `combos`; `daLamDu` = Lazada ĐÃ làm dù trả lỗi (mất kết nối) ── */
let combos: { id: string; ten: string; trangThai: string; tuMs: number; denMs: number; sku: string[] }[] = []
let loiCTao: any = null, loiCThem: any = null, loiCDsSp: any = null, loiCCt: any = null, loiCTat: any = null, loiCDs: any = null
let hongThem: Record<string, string> = {}
let ttSauTao = 'NOT_START'
let daLamDu = false
let soCombo = 0
function datCombo() {
    combos = []; loiCTao = null; loiCThem = null; loiCDsSp = null; loiCCt = null; loiCTat = null; loiCDs = null
    hongThem = {}; ttSauTao = 'NOT_START'; daLamDu = false; soCombo = 0
}
const comboRa = (c: typeof combos[number]) => ({ id: c.id, ten: c.ten, trangThai: c.trangThai, tuMs: c.tuMs, denMs: c.denMs, apDung: 'SPECIFIC_PRODUCTS', tieuChi: '', nguong: [], loaiGiam: '', giam: [], soDon: null, daDung: null, quaTang: [] })
const lzCombo = async (): Promise<DichVuLazada> => {
    const fb = await lzGia()
    const tim = (id: string) => combos.find(c => c.id === id)
    return {
        ...fb,
        taoFlexiCombo: async (o: any) => {
            goi.push(['ctao', JSON.parse(JSON.stringify(o))])
            LazadaService.thamSoTaoCombo(o)   // tham số thật qua bộ dựng của LazadaService — rào trước khi gửi chạy y hệt
            const c = { id: String(9616200353530 + (++soCombo)), ten: o.ten, trangThai: ttSauTao, tuMs: o.tuMs, denMs: o.denMs, sku: [] as string[] }
            if (loiCTao) { if (daLamDu) combos.push(c); throw loiCTao }
            combos.push(c)
            return { id: c.id }
        },
        themSpFlexiCombo: async (id: string, skuIds: string[]) => {
            goi.push(['cthem', id, [...skuIds]])
            const c = tim(id)
            if (loiCThem) { if (daLamDu && c) c.sku.push(...skuIds); throw loiCThem }
            if (c) c.sku.push(...skuIds.filter(s => !hongThem[s]))
            return { hong: { ...hongThem } }
        },
        dsSpFlexiCombo: async (id: string) => { goi.push(['cdssp', id]); if (loiCDsSp) throw loiCDsSp; return [...(tim(id)?.sku || [])] },
        chiTietFlexiCombo: async (id: string) => {
            goi.push(['cct', id])
            if (loiCCt) throw loiCCt
            const c = tim(id)
            if (!c) throw new Error(`Lazada flexicombo/details không trả combo ${id}`)
            return comboRa(c)
        },
        dsFlexiCombo: async (o: any = {}) => {
            goi.push(['cds', { ...o }])
            if (loiCDs) throw loiCDs
            const ds = combos.filter(c => !o.ten || c.ten === o.ten).map(comboRa)
            return { ds, tong: ds.length }
        },
        tatFlexiCombo: async (id: string) => {
            goi.push(['ctat', id])
            const c = tim(id)
            if (loiCTat) { if (daLamDu && c) c.trangThai = 'SUSPEND'; throw loiCTat }
            if (c) c.trangThai = 'SUSPEND'
        },
    }
}
/** lời gọi Flexi Combo đã gửi Lazada giả theo loại: ctao / cthem / cdssp / cct / cds / ctat */
const cGoi = (t: string) => goi.filter(g => g[0] === t)
/** ngữ cảnh có Lazada giả đủ đường COMBO */
const ngCanhCombo = (kho: Kho = khoMoi()): NgCanhLazada & { kho: Kho } => ({ ...ngCanh(kho), taoLazada: lzCombo }) as any
/** món quà rẻ: mã 606 «Móc khoá» (một SKU 6061 MK, 15.000đ, vốn 5.000đ, tồn 5 — đã đồng bộ, đã nối mã kho) */
function themQua() {
    items.push(maLz(606, 'Móc khoá', [skuLz(6061, 'MK', 15000)]))
    hang.push(hangMoi('pMK', 'MK', 5000, 10))
    listing.push({ id: 'op6', channelId: 'lz1', categoryId: '601', platformProductId: '606', name: 'Móc khoá', sku: 'MK', price: 15000, stock: 5, status: 'NORMAL', localProductId: 'pMK', imageUrl: null, updatedAt: new Date(1), syncedAt: new Date(NOW - 10 * 60_000) })
    xoaBoNhoDocLazada(prisma)
}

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
        const nhap = ctx.kho._keHoach.filter(k => k.status === 'draft' && k.kind === 'price')
        dung('6a. Xem trước: chỉ lập nháp (OC4 120.000 → 132.000 vì dưới sàn), KHÔNG gọi ghi Lazada',
            ghiLz().length === 0 && nhap.length === 1 && nhap[0].data.khoa === '101:1011' && nhap[0].data.price === 132000 && String(nhap[0].idempotencyKey).startsWith('cycle:xem:'), json(kq.results))
        dung('6b. chu kỳ đọc Lazada ĐÚNG một lần cho cả gian', doc().length === 1)
        const kmDuoi = kq.results.find((r: any) => r.action === 'promo' && r.canNguoi && r.status === 'draft')
        const nhapKm = ctx.kho._keHoach.filter(k => k.status === 'draft' && k.kind === 'promo')
        dung('6c. giá KHUYẾN MÃI dưới sàn (KM 120.000 < sàn 127.200) ⇒ NHÁP "sua" nâng lên 128.000 (giữ không hạn), dòng cần người CHỜ NGƯỜI DUYỆT, không ghi',
            !!kmDuoi && /Giá khuyến mãi 120\.000đ DƯỚI GIÁ SÀN 127\.200đ — nháp nâng lên 128\.000đ \(không hạn\), CHỜ NGƯỜI DUYỆT/.test(kmDuoi.message)
            && nhapKm.length === 1 && nhapKm[0].data.op === 'sua' && nhapKm[0].data.lines[0].khoa === '303:3031' && nhapKm[0].data.lines[0].salePrice === 128000
            && nhapKm[0].data.lines[0].startDate === '' && nhapKm[0].data.lines[0].endDate === '' && String(nhapKm[0].idempotencyKey).startsWith('cycle:km:303:3031:')
            && ghiKm().length === 0, json(kq.results))
        dung('6d. SKU khuyến mãi để yên (đếm), mã chưa đồng bộ nói ra, SKU tắt KHÔNG báo',
            kq.results.some((r: any) => /1 SKU đang có giá khuyến mãi/.test(r.message)) && kq.results.some((r: any) => /1 SKU của mã chưa đồng bộ/.test(r.message))
            && !kq.results.some((r: any) => /TAT/.test(r.message || '')), json(kq.results))
        dung('6e. đẩy tồn TẮT mặc định ⇒ không gọi', daySo.length === 0)
        const bao = viecCanNguoi(ketQuaDeBao({ ok: true, results: kq.results }, true).results).dong
        dung('6f. Xem trước: báo chủ shop KHÔNG kể nháp / khuyến mãi (chưa đụng sàn)', bao.length === 0, json(bao))
        const kq2 = await chayChuKyLazada(ngCanh(ctx.kho))
        dung('6g. Xem trước lần hai: nháp cũ GIỮ (giá + khuyến mãi), không lập trùng, nói "đang có nháp chờ duyệt"',
            ctx.kho._keHoach.filter(k => k.status === 'draft' && k.kind === 'price').length === 1 && ctx.kho._keHoach.filter(k => k.status === 'draft' && k.kind === 'promo').length === 1
            && kq2.results.some((r: any) => /2 SKU đang có nháp chờ duyệt/.test(r.message)), json(kq2.results))

        await luuCauHinhLazada(ctx, { executionMode: 'auto' })
        const kq3 = await chayChuKyLazada(ngCanh(ctx.kho))
        const huy = ctx.kho._keHoach.find(k => String(k.idempotencyKey).startsWith('cycle:xem:'))
        const g = ghiLz()
        dung('6h. sang Tự động: nháp Xem trước tự huỷ (tuHuy) rồi lập lại + GHI đúng một lần, đúng SKU',
            huy?.status === 'cancelled' && huy?.result?.tuHuy === true && g.length === 1 && g[0][1] === '101' && g[0][2] === 132000 && g[0][3] === '1011'
            && kq3.results.some((r: any) => r.action === 'plan' && /Huỷ 1 nháp/.test(r.message)), json(kq3.results))
        const dong = kq3.results.find((r: any) => r.action === 'price' && r.sku === 'OC4')
        dung('6i. dòng kết quả: succeeded, giá cũ → giá mới + lý do', dong?.status === 'succeeded' && /120\.000đ → 132\.000đ: Đang dưới giá sàn/.test(dong?.message || ''), json(dong))
        dung('6j. Tự động: nháp nâng giá KM (từ lượt Xem trước) GIỮ — không tự huỷ, không lập trùng, máy KHÔNG ghi khuyến mãi',
            ctx.kho._keHoach.filter(k => k.kind === 'promo').length === 1 && ctx.kho._keHoach.find(k => k.kind === 'promo')?.status === 'draft' && ghiKm().length === 0, json(kq3.results))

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
        // gian sang Tự động ngay từ đầu: lượt đầu lập nháp KM ⇒ dòng cần người "DƯỚI GIÁ SÀN … CHỜ NGƯỜI DUYỆT" (báo chủ shop)
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const ctx = ngCanh()
        await luuCauHinhLazada(ctx, { executionMode: 'auto' })
        const kq = await chayChuKyLazada(ctx)
        dung('6j2. Tự động lượt đầu: báo chủ shop dòng giá khuyến mãi DƯỚI GIÁ SÀN — nháp chờ duyệt, máy KHÔNG ghi khuyến mãi',
            viecCanNguoi(kq.results).dong.some(d => /DƯỚI GIÁ SÀN/.test(d) && /CHỜ NGƯỜI DUYỆT/.test(d)) && ghiKm().length === 0, json(kq.results))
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
        dung('6z. hết lượt ghi ⇒ không để nháp GIÁ sót (nháp khuyến mãi chờ người thì vẫn lập — nháp không phải lệnh ghi)',
            ctx.kho._keHoach.filter(k => k.status === 'draft' && k.kind === 'price').length === 0 && ctx.kho._keHoach.filter(k => k.status === 'draft' && k.kind === 'promo').length === 1)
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
        const nhap = ctx.kho._keHoach.filter(k => k.status === 'draft' && k.kind === 'price')
        dung('6B. phí KHAI: máy TĂNG OC4 thẳng lên sàn (142.900) ⇒ ghi; HẠ AO-S ⇒ nháp CHỜ NGƯỜI DUYỆT, không ghi',
            g.length === 1 && g[0][1] === '101' && g[0][2] === 142900 && nhap.length === 1 && nhap[0].data.sellerSku === 'AO-S'
            && kq.results.some((r: any) => r.canNguoi && /CHỜ NGƯỜI DUYỆT/.test(r.message)), json(kq.results))
        const kq2 = await chayChuKyLazada(ngCanh(ctx.kho))
        dung('6C. nháp HẠ giá chờ người: lượt Tự động sau KHÔNG tự huỷ, không lập trùng', ctx.kho._keHoach.filter(k => k.status === 'draft' && k.kind === 'price').length === 1 && (await ctx.kho.layKeHoach(nhap[0].id))?.status === 'draft', json(kq2.results))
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
        // OC4: người huỷ nháp giá; KM: nháp khuyến mãi của lượt đầu còn chờ ⇒ 2 SKU
        dung('6E. NGƯỜI huỷ ⇒ 14 ngày không đề xuất lại', ctx.kho._keHoach.filter(k => k.status === 'draft' && k.kind === 'price').length === 0 && kq2.results.some((r: any) => /2 SKU đang có nháp chờ duyệt \/ người vừa huỷ/.test(r.message)), json(kq2.results))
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
        dung('8a. kiểm kết nối chỉ ĐỌC, đủ bước (gian, sản phẩm + giá từng SKU, tài chính, danh bạ thương hiệu, token), đều đạt — danh bạ chưa quét KHÔNG phải lỗi',
            kn.tong === 5 && kn.dat === 5 && ghiLz().length === 0 && /5 mã \/ 7 SKU \(6 đang bán, 1 mã nhiều phân loại\) · 1 SKU có giá khuyến mãi/.test(kn.buoc[1]?.chiTiet || '')
            && kn.buoc.some((b: any) => b.ten.startsWith('Danh bạ thương hiệu') && b.ok && /Chưa quét/.test(b.chiTiet))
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

    // ─── 12. Khuyến mãi — giá special price có hạn ngày (08/12/2026) ─────────────
    {
        const ngay = (ms: number) => new Date(ms + 7 * GIO).toISOString().slice(0, 10)
        const dau = dauNgayVN(NOW)
        const H = ngay(NOW), HQ = ngay(NOW - NGAY), MAI = ngay(NOW + NGAY), M2 = ngay(NOW + 2 * NGAY), M3 = ngay(NOW + 3 * NGAY)
        const ms = (v: any, cuoi?: boolean) => LazadaService.msNgayLazada(v, cuoi)
        dung('12a. ngày Lazada: ngày trơn = 0 giờ VN, cuoiNgay = HẾT ngày; giờ phút theo giờ VN; chuỗi số = epoch ms; lạ / rỗng ⇒ null',
            ms(H) === dau && ms(H, true) === dau + NGAY - 1 && ms(`${H} 10:30`) === dau + 10.5 * GIO && ms(`${H} 10:30`, true) === dau + 10.5 * GIO
            && ms(String(NOW)) === NOW && ms('abc') === null && ms('') === null && ms(undefined) === null, json([ms(H), dau]))
        const km = (s: any, now = NOW) => LazadaService.kmCuaSku(s, now)
        const lt = km({ special_price: 120000 })
        const chay = km({ special_price: 100000, special_from_date: H, special_to_date: M2 })
        const sap = km({ special_price: 100000, special_from_date: MAI, special_to_date: M3 })
        const het = km({ special_price: 100000, special_from_date: HQ, special_to_date: HQ })
        const bien = km({ special_price: 100000, special_from_date: HQ, special_to_date: HQ }, dau + 30 * 60_000)
        const cu100 = km({ special_price: 100000, special_from_date: '2020-01-01', special_to_date: '2126-12-31' })
        const gio = km({ special_price: 100000, special_from_time: `${HQ} 08:00`, special_to_time: `${H} 07:00`, special_to_date: H })
        const khong = km({ special_price: '0', special_from_date: H, special_to_date: M2 })
        dung('12b. hạn khuyến mãi: không ngày = Long Time (ngày rỗng); có hạn đang chạy / sắp chạy; hết hạn = qua giờ kết thúc + 1 giờ (0:30 sáng nay, KM hết hôm qua vẫn tính chạy); +100 năm = Long Time; giờ thắng ngày trơn; giá 0 = không',
            lt.trangThai === 'dang-chay' && lt.vinhVien && lt.tuNgay === '' && lt.denNgay === ''
            && chay.trangThai === 'dang-chay' && chay.tuNgay === H && chay.denNgay === M2 && !chay.vinhVien
            && sap.trangThai === 'sap-chay' && sap.tuNgay === MAI && sap.denNgay === M3
            && het.trangThai === 'het-han' && bien.trangThai === 'dang-chay'
            && cu100.vinhVien && cu100.trangThai === 'dang-chay' && cu100.tuNgay === '' && cu100.denNgay === ''
            && gio.trangThai === 'het-han' && khong.trangThai === 'khong' && khong.gia === 0, json({ lt, chay, sap, het, bien, cu100, gio, khong }))
        const gb = (s: any) => LazadaService.giaDangBanSku(s, NOW)
        dung('12c. giá khách trả: KM đang chạy ⇒ giá KM; KM hết hạn / sắp chạy ⇒ giá gốc',
            gb({ price: 150000, special_price: 120000 }) === 120000
            && gb({ price: 150000, special_price: 120000, special_from_date: HQ, special_to_date: HQ }) === 150000
            && gb({ price: 150000, special_price: 120000, special_from_date: MAI, special_to_date: M3 }) === 150000)

        const sku = JSON.parse(LazadaService.jsonKmMotSku({ itemId: '101', skuId: '1011', sellerSku: 'OC4', gia: 120000, giaKm: 108000, tuNgay: H, denNgay: M2 }))?.Request?.Product?.Skus?.Sku
        const skuLt = JSON.parse(LazadaService.jsonKmMotSku({ itemId: '303', sellerSku: 'KM', gia: 150000, giaKm: 128000, tuNgay: '', denNgay: '' }))?.Request?.Product?.Skus?.Sku
        dung('12d. payload khuyến mãi: mọi giá trị là CHUỖI, kèm Price gốc, ngày VN, KHÔNG có Quantity; Long Time = hai ngày rỗng; không SkuId thì SellerSku',
            sku?.ItemId === '101' && sku?.SkuId === '1011' && sku?.SellerSku === 'OC4' && sku?.Price === '120000' && sku?.SalePrice === '108000'
            && sku?.SaleStartDate === H && sku?.SaleEndDate === M2 && !('Quantity' in sku)
            && skuLt?.SaleStartDate === '' && skuLt?.SaleEndDate === '' && !('SkuId' in skuLt) && skuLt?.SellerSku === 'KM', json({ sku, skuLt }))
        const loiJson = (o: any) => { try { LazadaService.jsonKmMotSku({ itemId: '1', skuId: '2', tuNgay: '', denNgay: '', ...o }); return null } catch (e: any) { return String(e?.message) } }
        const sai = [
            loiJson({ gia: 100000, giaKm: 100000 }), loiJson({ gia: 100000, giaKm: 19999 }), loiJson({ gia: 100000, giaKm: 0 }),
            loiJson({ gia: 100000, giaKm: 90000, tuNgay: H }), loiJson({ gia: 100000, giaKm: 90000, tuNgay: M2, denNgay: H }),
            loiJson({ gia: 100000, giaKm: 90000, tuNgay: '08/12/2026', denNgay: '09/12/2026' }), loiJson({ gia: 100000, giaKm: 90000, skuId: '' }),
        ]
        dung('12e. rào trước khi gửi: giá KM ≥ giá gốc (4157) / dưới 20% (4119) / 0 / một ngày rỗng / bắt đầu sau kết thúc (4117) / sai dạng ngày / thiếu cả SkuId lẫn SellerSku ⇒ NÉM, không gửi',
            sai.every(m => !!m && /KHÔNG gửi/.test(m)) && /thấp hơn giá gốc/.test(sai[0]!) && /4119/.test(sai[1]!) && /4117/.test(sai[4]!) && /SellerSku/.test(sai[6]!), json(sai))

        // ── trạng thái: KM hết hạn / sắp chạy / Long Time
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        doiSan(() => {
            Object.assign(skuCua('OC4'), { special_price: 100000, special_from_date: HQ, special_to_date: HQ })   // KM có hạn ĐÃ HẾT (hết hôm qua)
            Object.assign(skuCua('AO-M'), { special_price: 85000, special_from_date: MAI, special_to_date: M3 })   // KM SẮP chạy
        })
        const c0 = ngCanh()
        const st = await xayTrangThaiLazada(c0)
        const oc = dongSku(st, 'OC4'), am = dongSku(st, 'AO-M'), kmd = dongSku(st, 'KM')
        dung('12f. KM có hạn ĐÃ HẾT ⇒ như không có KM: khách trả giá gốc, Pilot đổi giá gốc như thường (không kẹt mãi sau một đợt KM)',
            oc?.promoPrice === null && oc?.customerPrice === 120000 && oc?.enabled === true && !('promoEndDate' in oc), json(oc))
        dung('12g. KM SẮP chạy ⇒ khách còn trả giá gốc nhưng Pilot KHÔNG đổi giá gốc (lệch mức giảm đã đặt); hiện hạn + "Sắp chạy"',
            am?.promoPrice === 85000 && am?.customerPrice === 95000 && am?.enabled === false && am?.promoUpcoming === true && am?.promoStartDate === MAI && am?.promoEndDate === M3
            && /Sắp chạy giá khuyến mãi 85\.000đ \(từ \d\d\/\d\d tới \d\d\/\d\d/.test(am?.error || ''), json(am))
        dung('12h. KM Long Time: promoLongTime, ngày rỗng, lãi ở CHÍNH giá KM, làm KM được (không promoBlock); AO-L chưa vốn / TAT đang tắt ⇒ promoBlock nói lý do',
            kmd?.promoLongTime === true && kmd?.promoStartDate === null && kmd?.promoEndDate === null && kmd?.promoUpcoming === false
            && typeof kmd?.promoProfit === 'number' && typeof kmd?.promoMarginRate === 'number' && !kmd?.promoBlock && !oc?.promoBlock
            && /giá vốn/.test(dongSku(st, 'AO-L')?.promoBlock || '') && /đang bán/.test(dongSku(st, 'TAT')?.promoBlock || ''), json([kmd, dongSku(st, 'AO-L')?.promoBlock]))
        const kOc = await taoKeHoachGiaLazada(c0, { itemId: '101', price: 132000 })
        const kAm = await nem(() => taoKeHoachGiaLazada(c0, { itemId: '202', skuId: '2022', price: 100000 }))
        dung('12i. kế hoạch GIÁ GỐC: SKU có KM đã hết hạn ⇒ lập được; SKU có KM sắp chạy ⇒ từ chối (LoiKhuyenMaiLazada)',
            kOc.status === 'draft' && kOc.data.price === 132000 && kAm instanceof LoiKhuyenMaiLazada && /Sắp chạy/.test(kAm.message), kAm?.message)
        const m0 = chuanHoaChinhSachLazada({}), k0 = chuanHoaChinhSachLazada({ maxDiscountRate: 5, maxCampaignDays: 999 })
        dung('12j. chính sách khuyến mãi: mặc định giảm tối đa 30%, dài tối đa 7 ngày; kẹp 90% / 180 ngày; nhãn sổ «Đổi cấu hình»',
            m0.maxDiscountRate === 0.3 && m0.maxCampaignDays === 7 && k0.maxDiscountRate === 0.9 && k0.maxCampaignDays === 180
            && NHAN_LAZADA['policy.maxDiscountRate']?.[0] === 'Giảm khuyến mãi tối đa' && NHAN_LAZADA['policy.maxCampaignDays']?.[0] === 'Khuyến mãi dài tối đa (ngày)', json([m0, k0]))

        // ── đặt khuyến mãi mới ('tao')
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c1 = ngCanh()
        const tao1 = (b: any) => nem(() => taoKeHoachKmLazada(c1, { keys: ['202:2021'], discountRate: 0.1, startDate: H, endDate: M2, ...b }))
        const v: any[] = []
        for (const b of [{ keys: [] }, { keys: Array.from({ length: 51 }, (_, i) => `9:${i}`) }, { discountRate: 0.005 }, { discountRate: 0.31 },
            { startDate: HQ }, { startDate: M2, endDate: H }, { endDate: ngay(NOW + 7 * NGAY) }, { startDate: '2026-02-30' }]) v.push(await tao1(b))
        dung('12k. đặt KM: ≥ 1 SKU, ≤ 50 SKU; giảm 1%–30% (chính sách); bắt đầu ≥ hôm nay; kết thúc ≥ bắt đầu; ≤ 7 ngày; ngày có thật ⇒ từ chối, không lập, không ghi',
            v.every(e => e instanceof ToolError) && /ít nhất một SKU/.test(v[0].message) && /tối đa 50 SKU/.test(v[1].message) && /1%–30%/.test(v[2].message)
            && /1%–30%/.test(v[3].message) && /trước hôm nay/.test(v[4].message) && /từ ngày bắt đầu/.test(v[5].message) && /tối đa 7 ngày.*8 ngày/.test(v[6].message)
            && /ngày có thật/.test(v[7].message) && c1.kho._keHoach.length === 0 && ghiKm().length === 0, json(v.map(e => e?.message)))
        await luuCauHinhLazada(c1, { policy: { maxDiscountRate: 0.9 } })
        const v9 = await tao1({ discountRate: 0.85 })
        dung('12k2. chính sách cho giảm 90% ⇒ vẫn chỉ tới 80% (Lazada không nhận giá KM dưới 20% giá gốc — 4119)',
            v9 instanceof ToolError && /1%–80%/.test(v9.message) && /20% giá gốc/.test(v9.message), v9?.message)
        datLai(5); datLazada(); goi.length = 0
        const v5 = await nem(() => taoKeHoachKmLazada(ngCanh(), { keys: ['202:2021'], discountRate: 0.1, startDate: H, endDate: M2 }))
        dung('12l. chưa biết phí (< 8 đơn, chưa khai) ⇒ không đặt KM', v5 instanceof ToolError && /Chưa biết phí sàn/.test(v5.message) && ghiKm().length === 0, v5?.message)

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c2 = ngCanh()
        const st2 = await xayTrangThaiLazada(c2)
        const sanAS = dongSku(st2, 'AO-S')?.pricing?.floor
        const p = await taoKeHoachKmLazada(c2, { keys: ['202:2021', '202:2022', '101:1011', '303:3031', '404:4041', '202:2023', '999:1', '202:2021'], discountRate: 0.1, startDate: H, endDate: M2, idempotencyKey: 'km-1' })
        const dong = (k: any, s: string) => (k.data.lines || []).find((l: any) => l.sellerSku === s)
        const lyDo = (s: string) => (p.data.rejected || []).find((r: any) => r.sku === s)?.reason || ''
        const lAS = dong(p, 'AO-S'), lAM = dong(p, 'AO-M')
        dung('12m. đặt KM 10% từ hôm nay: AO-S 81.000 / AO-M 86.000 (85.500 làm tròn LÊN bước giá); dòng giữ ảnh chụp giá gốc + hạn + giá sàn + lãi ở giá KM; kế hoạch promo NHÁP, op tao, tên tự đặt',
            p.kind === 'promo' && p.status === 'draft' && p.data.op === 'tao' && p.data.lines.length === 2 && lAS?.khoa === '202:2021' && lAS?.salePrice === 81000 && lAS?.price === 90000
            && lAS?.startDate === H && lAS?.endDate === M2 && lAS?.oldSalePrice === 0 && Math.abs(lAS?.discountRate - 0.1) < 1e-9 && sanAS > 0 && lAS?.floor === sanAS && typeof lAS?.profit === 'number'
            && lAM?.salePrice === 86000 && /^Giảm 10% /.test(p.data.name) && ghiKm().length === 0, json(p.data))
        dung('12n. SKU không đặt được ⇒ loại TỪNG SKU kèm lý do: giá sàn ≥ giá gốc (OC4) / đang có KM (KM) / đang tắt (TAT) / chưa vốn (AO-L) / Lazada không trả (999:1); khoá trùng gộp',
            p.data.rejected.length === 5 && /không thấp hơn giá gốc/.test(lyDo('OC4')) && /Đang có giá khuyến mãi 120\.000đ \(không hạn\)/.test(lyDo('KM'))
            && /đang bán/.test(lyDo('TAT')) && /giá vốn/.test(lyDo('AO-L')) && /không trả SKU/.test(lyDo('999:1')), json(p.data.rejected))
        const p2 = await taoKeHoachKmLazada(c2, { keys: ['202:2021'], discountRate: 0.2, startDate: H, endDate: H, idempotencyKey: 'km-1' })
        const p3 = await nem(() => taoKeHoachKmLazada(c2, { keys: ['202:2021', '202:2022'], discountRate: 0.2, startDate: H, endDate: H }))
        dung('12o. cùng khoá idempotency ⇒ trả kế hoạch cũ; SKU đang trong kế hoạch KM khác chờ duyệt ⇒ không lập chồng',
            p2.id === p.id && p3 instanceof ToolError && /kế hoạch khuyến mãi khác/.test(p3.message) && c2.kho._keHoach.length === 1, p3?.message)

        // ── thực thi
        const xem = await thucThiLazada(c2, p.id)
        dung('12p. Xem trước: duyệt kế hoạch KM KHÔNG gọi Lazada, kế hoạch vẫn nháp', xem.executed === false && ghiKm().length === 0 && (await c2.kho.layKeHoach(p.id))?.status === 'draft')
        await luuCauHinhLazada(c2, { executionMode: 'auto' })
        await Promise.all([thucThiLazada(c2, p.id), thucThiLazada(c2, p.id)])
        const g = ghiKm()
        const xong = await c2.kho.layKeHoach(p.id)
        dung('12q. Tự động: hai tab cùng bấm ⇒ MỖI SKU đúng MỘT lời gọi, đúng item / SkuId / SellerSku / giá gốc / giá KM / ngày VN',
            g.length === 2 && g[0].itemId === '202' && g[0].skuId === '2021' && g[0].sellerSku === 'AO-S' && g[0].gia === 90000 && g[0].giaKm === 81000
            && g[0].tuNgay === H && g[0].denNgay === M2 && g[1].skuId === '2022' && g[1].giaKm === 86000, json(g))
        dung('12r. succeeded: mỗi SKU MỘT dòng sổ "promo" (ăn trần ghi / ngày), kết quả từng dòng; giá lưu listing (SKU đại diện AO-S) = giá khách trả',
            xong?.status === 'succeeded' && c2.kho._nhatKy.filter(w => w.action === 'promo' && w.status === 'succeeded').length === 2
            && (await c2.kho.demGhiTuLuc(dauNgayVN(bayGio))) === 2 && xong?.result?.lines?.[0]?.new_sale_price === 81000 && /^2\/2 SKU/.test(xong?.result?.message || '')
            && listingCua('op2')?.price === 81000, json(xong?.result))
        const as3 = dongSku(await xayTrangThaiLazada(c2), 'AO-S')
        dung('12s. ghi xong ⇒ trang hiện giá KM + hạn mới ngay (bản đọc nhớ); AO-S thôi được đổi giá gốc',
            as3?.promoPrice === 81000 && as3?.promoStartDate === H && as3?.promoEndDate === M2 && as3?.customerPrice === 81000 && as3?.enabled === false, json(as3))

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c3 = ngCanh()
        await luuCauHinhLazada(c3, { executionMode: 'auto', policy: { maxWritesPerDay: 3 } })
        for (let i = 0; i < 2; i++) await c3.kho.ghiNhatKy({ action: 'price', status: 'succeeded', planId: null, payload: {}, response: null })
        const p4 = await taoKeHoachKmLazada(c3, { keys: ['202:2021', '202:2022'], discountRate: 0.1, startDate: H, endDate: M2 })
        const r4 = await nem(() => thucThiLazada(c3, p4.id))
        dung('12t. thiếu lượt ghi cho CẢ kế hoạch (cần 2, còn 1/3) ⇒ hết lượt, kế hoạch GIỮ nháp, không gửi dòng nào (không ghi nửa chừng)',
            r4 instanceof LoiHetLuotGhi && /cần 2 lượt ghi, hôm nay còn 1\/3/.test(r4.message) && (await c3.kho.layKeHoach(p4.id))?.status === 'draft' && ghiKm().length === 0, r4?.message)

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c4 = ngCanh()
        await luuCauHinhLazada(c4, { executionMode: 'auto' })
        const p5 = await taoKeHoachKmLazada(c4, { keys: ['202:2021', '202:2022'], discountRate: 0.1, startDate: H, endDate: M2 })
        doiSan(() => { skuCua('AO-M').price = 99000 })   // người sửa giá gốc AO-M trên Seller Center sau khi lập
        const r5 = await thucThiLazada(c4, p5.id)
        const d5 = (s: string) => (r5.result?.lines || []).find((l: any) => l.sku === s)
        dung('12u. giá gốc đổi sau khi lập ⇒ dòng đó failed (KHÔNG gửi), dòng kia vẫn ghi ⇒ kế hoạch partial; cả hai dòng vào sổ',
            r5.status === 'partial' && d5('AO-S')?.status === 'succeeded' && d5('AO-M')?.status === 'failed' && /Giá gốc trên Lazada đã đổi/.test(d5('AO-M')?.message || '')
            && ghiKm().length === 1 && ghiKm()[0].skuId === '2021' && c4.kho._nhatKy.filter(w => w.action === 'promo').length === 2 && /1 SKU không ghi/.test(r5.result?.message || ''), json(r5.result))

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c5 = ngCanh()
        await luuCauHinhLazada(c5, { executionMode: 'auto' })
        const p6 = await taoKeHoachKmLazada(c5, { keys: ['202:2021'], discountRate: 0.1, startDate: H, endDate: M2 })
        doiSan(() => { skuCua('AO-S').special_price = 85000 })   // vừa đặt KM trên Seller Center
        const r6 = await thucThiLazada(c5, p6.id)
        dung('12v. SKU vừa có giá KM (đặt trên Seller Center) ⇒ không đặt chồng: failed, không gửi',
            r6.status === 'failed' && /vừa có giá khuyến mãi 85\.000đ/.test(r6.result?.lines?.[0]?.message || '') && ghiKm().length === 0, json(r6.result))

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c6 = ngCanh()
        await luuCauHinhLazada(c6, { executionMode: 'auto' })
        const p7 = await taoKeHoachKmLazada(c6, { keys: ['202:2021'], discountRate: 0.1, startDate: H, endDate: M2 })
        hang.find(h => h.id === 'p3')!.costPrice = 70000   // giá vốn tăng sau khi lập ⇒ sàn mới cao hơn 81.000
        const r7 = await thucThiLazada(c6, p7.id)
        dung('12w. giá vốn tăng sau khi lập (sàn mới cao hơn giá KM) ⇒ soát lại lúc ghi: failed, không gửi',
            r7.status === 'failed' && /đã đổi từ lúc lập kế hoạch.*GIÁ SÀN/.test(r7.result?.lines?.[0]?.message || '') && ghiKm().length === 0, json(r7.result))

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c7 = ngCanh()
        await luuCauHinhLazada(c7, { executionMode: 'auto' })
        const p8 = await taoKeHoachKmLazada(c7, { keys: ['202:2021', '202:2022'], discountRate: 0.1, startDate: H, endDate: M2 })
        loiKm = new Error('fetch failed')
        const r8 = await thucThiLazada(c7, p8.id)
        loiKm = null
        dung('12x. mất kết nối ở dòng 1 ⇒ dòng 1 KHÔNG RÕ (kiểm Seller Center), dòng 2 KHÔNG gửi; kế hoạch uncertain',
            r8.status === 'uncertain' && r8.result?.lines?.[0]?.status === 'uncertain' && /Seller Center/.test(r8.result?.lines?.[0]?.message || '')
            && r8.result?.lines?.[1]?.status === 'skipped' && ghiKm().length === 1 && /KHÔNG RÕ/.test(r8.result?.message || ''), json(r8.result))

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c8 = ngCanh()
        await luuCauHinhLazada(c8, { executionMode: 'auto' })
        const p9 = await taoKeHoachKmLazada(c8, { keys: ['202:2021', '202:2022'], discountRate: 0.1, startDate: H, endDate: M2 })
        loiKm = new Error('Lazada price_quantity/update (khuyến mãi): [501] E501: Update product failed')
        const r9 = await thucThiLazada(c8, p9.id)
        loiKm = null
        dung('12y. Lazada từ chối (lỗi thường) ⇒ từng dòng failed NGUYÊN VĂN lỗi, vẫn gửi dòng sau; kế hoạch failed',
            r9.status === 'failed' && (r9.result?.lines || []).length === 2 && r9.result.lines.every((l: any) => l.status === 'failed' && /E501/.test(l.message || '')) && ghiKm().length === 2, json(r9.result))

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c9 = ngCanh()
        await luuCauHinhLazada(c9, { executionMode: 'auto' })
        const p10 = await taoKeHoachKmLazada(c9, { keys: ['202:2021', '202:2022'], discountRate: 0.1, startDate: H, endDate: M2 })
        loiKm = new Error('Lazada từ chối kênh: [IllegalAccessToken] The specified access token is invalid or expired')
        const r10 = await thucThiLazada(c9, p10.id)
        loiKm = null
        dung('12z. token hỏng lúc ghi ⇒ dừng: dòng sau KHÔNG gửi, cờ loiToken + câu «Cấp lại quyền»',
            r10.status === 'failed' && r10.result?.loiToken === true && /Cấp lại quyền/.test(r10.result?.message || '') && r10.result?.lines?.[1]?.status === 'skipped'
            && ghiKm().length === 1, json(r10.result))

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const c10 = ngCanh()
        const p11 = await taoKeHoachKmLazada(c10, { keys: ['202:2021'], discountRate: 0.1, startDate: MAI, endDate: M3 })
        const p12 = await taoKeHoachKmLazada(c10, { keys: ['202:2022'], discountRate: 0.1, startDate: H, endDate: MAI })
        bayGio = NOW + 2 * NGAY   // duyệt muộn: p11 đã qua ngày bắt đầu (mai); p12 đã qua ngày kết thúc
        await luuCauHinhLazada(c10, { executionMode: 'auto' })
        const r11 = await thucThiLazada(c10, p11.id)
        const r12 = await thucThiLazada(c10, p12.id)
        dung('12z1. duyệt SAU ngày bắt đầu ⇒ chạy từ HÔM NAY (chỉ ngắn lại, có ghi chú), giữ ngày kết thúc; duyệt sau ngày kết thúc ⇒ failed, không gửi',
            r11.status === 'succeeded' && ghiKm().length === 1 && ghiKm()[0].tuNgay === M2 && ghiKm()[0].denNgay === M3 && /Duyệt sau ngày bắt đầu/.test(r11.result?.lines?.[0]?.note || '')
            && r12.status === 'failed' && /đã qua/.test(r12.result?.lines?.[0]?.message || ''), json([r11.result, r12.result]))
        bayGio = NOW

        // ── sửa giá khuyến mãi đang có ('sua')
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const cS = ngCanh()
        const sua = (b: any) => nem(() => taoKeHoachSuaKmLazada(cS, { key: '303:3031', ...b }))
        const s1 = await sua({ salePrice: 125000 }), s2 = await sua({ salePrice: 150000 }), s3 = await sua({ salePrice: 120000 })
        const s4 = await sua({ key: '101:1011', salePrice: 110000 }), s5 = await sua({ salePrice: 25000 })
        dung('12z2. sửa giá KM: dưới giá sàn / ≥ giá gốc (4157) / không đổi / SKU không có KM / dưới 20% giá gốc (4119) ⇒ từ chối, không lập',
            /GIÁ SÀN 127\.200đ/.test(s1?.message || '') && /THẤP HƠN giá gốc/.test(s2?.message || '') && /không có gì để đổi/.test(s3?.message || '')
            && /không có giá khuyến mãi/.test(s4?.message || '') && /20% giá gốc/.test(s5?.message || '') && cS.kho._keHoach.length === 0, json([s1, s2, s3, s4, s5].map(e => e?.message)))
        const sOk = await taoKeHoachSuaKmLazada(cS, { key: '303:3031', salePrice: 128000, idempotencyKey: 'sua-1' })
        const dS = sOk.data.lines?.[0]
        dung('12z3. sửa giá KM Long Time 120.000 → 128.000 (lên trên sàn): kế hoạch promo op sua, hạn GIỮ không hạn (hai ngày rỗng), ghi chú nâng lên sàn',
            sOk.kind === 'promo' && sOk.data.op === 'sua' && dS?.salePrice === 128000 && dS?.oldSalePrice === 120000 && dS?.startDate === '' && dS?.endDate === ''
            && dS?.oldStartDate === '' && dS?.oldEndDate === '' && dS?.adjusted === 'Nâng lên giá sàn', json(sOk.data))
        await luuCauHinhLazada(cS, { executionMode: 'auto' })
        const rS = await thucThiLazada(cS, sOk.id)
        const gS = ghiKm()[0]
        dung('12z4. ghi sửa: MỘT lời gọi giá gốc 150.000 + giá KM 128.000, hai ngày RỖNG (vẫn Long Time); trang thấy giá KM mới',
            rS.status === 'succeeded' && ghiKm().length === 1 && gS?.gia === 150000 && gS?.giaKm === 128000 && gS?.tuNgay === '' && gS?.denNgay === '' && gS?.skuId === '3031'
            && dongSku(await xayTrangThaiLazada(cS), 'KM')?.promoPrice === 128000, json({ r: rS.result, gS }))

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        doiSan(() => Object.assign(skuCua('AO-S'), { special_price: 81000, special_from_date: HQ, special_to_date: M3 }))
        const cH = ngCanh()
        const h0 = await nem(() => taoKeHoachSuaKmLazada(cH, { key: '202:2021', salePrice: 62000 }))
        const h1 = await nem(() => taoKeHoachSuaKmLazada(cH, { key: '202:2021', salePrice: 70000 }))
        const h2 = await taoKeHoachSuaKmLazada(cH, { key: '202:2021', salePrice: 74000 })
        dung('12z5. HẠ giá KM: theo mức giảm tối đa (30% giá gốc) + biên độ 10% mỗi lần so với giá KM đang có; KM có hạn ĐANG chạy ⇒ gửi bắt đầu = HÔM NAY, giữ ngày kết thúc',
            /vượt mức giảm tối đa 30%/.test(h0?.message || '') && /so với giá khuyến mãi đang có 81\.000đ/.test(h1?.message || '')
            && h2.data.lines?.[0]?.salePrice === 74000 && h2.data.lines?.[0]?.startDate === H && h2.data.lines?.[0]?.endDate === M3 && h2.data.lines?.[0]?.oldStartDate === HQ,
            json([h0?.message, h1?.message, h2.data.lines?.[0]]))
        await huyKeHoachLazada(cH, h2.id)
        const h3 = await taoKeHoachSuaKmLazada(cH, { key: '202:2021', salePrice: 89900 })
        dung('12z6. NÂNG giá KM luôn được (lãi tăng) dù vượt biên độ 10%; người huỷ kế hoạch cũ thì lập lại được ngay',
            h3.data.lines?.[0]?.salePrice === 89900 && !h3.data.lines?.[0]?.adjusted, json(h3.data.lines?.[0]))

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        doiSan(() => Object.assign(skuCua('AO-M'), { special_price: 85000, special_from_date: MAI, special_to_date: M3 }))
        const cU = ngCanh()
        const u1 = await taoKeHoachSuaKmLazada(cU, { key: '202:2022', salePrice: 86000 })
        const u2 = await nem(() => taoKeHoachKetThucKmLazada(cU, { key: '202:2022' }))
        dung('12z7. KM SẮP chạy: sửa giữ NGUYÊN hai ngày (không bật sớm); kết thúc ⇒ từ chối (đặt hạn hôm nay là BẬT nó) — chỉ Seller Center',
            u1.data.lines?.[0]?.startDate === MAI && u1.data.lines?.[0]?.endDate === M3 && u2 instanceof ToolError && /chưa bắt đầu/.test(u2.message) && /Seller Center/.test(u2.message),
            json([u1.data.lines?.[0], u2?.message]))
        doiSan(() => { skuCua('AO-M').special_price = 84000 })   // người đổi giá KM trên Seller Center sau khi lập
        await luuCauHinhLazada(cU, { executionMode: 'auto' })
        const rU = await thucThiLazada(cU, u1.id)
        dung('12z8. giá / hạn KM trên Lazada đổi sau khi lập ⇒ failed, không gửi',
            rU.status === 'failed' && /đã đổi từ lúc lập kế hoạch/.test(rU.result?.lines?.[0]?.message || '') && ghiKm().length === 0, json(rU.result))

        // ── kết thúc sớm ('ket-thuc')
        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        const cK = ngCanh()
        const k1 = await nem(() => taoKeHoachKetThucKmLazada(cK, { key: '101:1011' }))
        const kt = await taoKeHoachKetThucKmLazada(cK, { key: '303:3031' })
        const dK = kt.data.lines?.[0]
        dung('12z9. kết thúc sớm: SKU không có KM ⇒ từ chối; KM Long Time ⇒ giữ giá KM 120.000, hạn hôm nay → hôm nay, NÓI THẬT chưa rõ 0 giờ hay hết ngày; lãi sau = ở giá gốc',
            k1 instanceof ToolError && /không có giá khuyến mãi/.test(k1.message) && kt.kind === 'promo' && kt.data.op === 'ket-thuc' && dK?.salePrice === 120000
            && dK?.startDate === H && dK?.endDate === H && dK?.priceAfter === 150000 && /không có lệnh gỡ/.test(kt.data.warning || '') && /chậm nhất hết hôm nay/.test(kt.data.warning || '')
            && dK?.profitAfter > dK?.profit, json(kt.data))
        await luuCauHinhLazada(cK, { executionMode: 'auto' })
        const rK = await thucThiLazada(cK, kt.id)
        const gK = ghiKm()[0]
        dung('12z10. ghi kết thúc: gửi lại CHÍNH giá KM 120.000 với hạn hôm nay → hôm nay (Lazada không có lệnh gỡ)',
            rK.status === 'succeeded' && ghiKm().length === 1 && gK?.giaKm === 120000 && gK?.gia === 150000 && gK?.tuNgay === H && gK?.denNgay === H, json(gK))
        const sau1 = dongSku(await xayTrangThaiLazada(cK), 'KM')
        bayGio = dau + NGAY + 2 * GIO   // 2 giờ sáng mai: qua hết hôm nay + biên 1 giờ
        const sau2 = dongSku(await xayTrangThaiLazada(cK), 'KM')
        const kG = await taoKeHoachGiaLazada(cK, { itemId: '303', price: 155000 })
        dung('12z11. tới hết hôm nay khách vẫn trả 120.000; qua hôm nay + biên 1 giờ ⇒ hết hạn: khách trả giá gốc, Pilot đổi giá gốc được',
            sau1?.promoPrice === 120000 && sau1?.promoEndDate === H && sau1?.customerPrice === 120000 && sau2?.promoPrice === null && sau2?.customerPrice === 150000
            && sau2?.enabled === true && kG.status === 'draft' && kG.data.price === 155000, json([sau1, sau2]))
        bayGio = NOW

        datLai(); datLazada(); goi.length = 0; bayGio = NOW
        doiSan(() => Object.assign(skuCua('KM'), { special_from_date: HQ, special_to_date: H }))
        const k2 = await nem(() => taoKeHoachKetThucKmLazada(ngCanh(), { key: '303:3031' }))
        dung('12z12. KM có hạn tự hết hết hôm nay ⇒ không cần kết thúc sớm (không lập)', k2 instanceof ToolError && /tự hết hạn hết ngày/.test(k2.message), k2?.message)

        const rt12 = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'lazadaPilot.ts'), 'utf8')
        dung('12z13. route: promo-create / promo-edit / promo-end là việc GHI (chỉ quản lý), chỉ LẬP kế hoạch — ghi lên Lazada qua /execute',
            /'promo-create':\s*\{\s*ghi:\s*true,\s*chay:[^\n]*taoKeHoachKmLazada\(/.test(rt12) && /'promo-edit':\s*\{\s*ghi:\s*true,[^\n]*taoKeHoachSuaKmLazada\(/.test(rt12)
            && /'promo-end':\s*\{\s*ghi:\s*true,[^\n]*taoKeHoachKetThucKmLazada\(/.test(rt12))
    }

    // ─── 13a. Đăng sản phẩm mới — lớp gọi API Lazada (08/12/2026) ─────────────────────────────────
    {
        const { LoiChuaGuiLazada } = await import('../src/services/platforms/lazada')
        const json = (x: any) => JSON.stringify(x)
        LazadaService.xoaNhoDanhMuc()
        const cay = LazadaService.traiCayNganh([
            { category_id: 1, name: 'Nhà cửa', leaf: false, children: [
                { category_id: 11, name: 'Nhà bếp', leaf: false, children: [{ category_id: 111, name: 'Nồi cơm', leaf: true }] },
                { category_id: 12, name: 'Đèn' },          // leaf vắng, không con ⇒ lá
                { name: 'thiếu mã', leaf: true },          // không category_id ⇒ bỏ
            ] },
        ])
        dung('13a1. cây ngành trải phẳng: đường "Cha > Con > Lá", lá theo `leaf` (vắng + không con ⇒ lá), nút thiếu mã bỏ',
            json(cay) === json([
                { id: '1', ten: 'Nhà cửa', duong: 'Nhà cửa', la: false }, { id: '11', ten: 'Nhà bếp', duong: 'Nhà cửa > Nhà bếp', la: false },
                { id: '111', ten: 'Nồi cơm', duong: 'Nhà cửa > Nhà bếp > Nồi cơm', la: true }, { id: '12', ten: 'Đèn', duong: 'Nhà cửa > Đèn', la: true },
            ]), json(cay))
        const tt = LazadaService.chuanThuocTinh({ id: 9, name: 'color_family', label: 'Màu', is_mandatory: 1, attribute_type: 'sku', input_type: 'singleSelect', is_sale_prop: 1, options: [{ id: 5, name: 'Đen', en_name: 'Black' }, { name: '' }] })
        dung('13a2. thuộc tính: khoá GỬI = name, label chỉ hiện, bắt buộc / sku / phân loại, lựa chọn gửi en_name; thiếu name ⇒ null',
            json(tt) === json({ id: '9', ten: 'color_family', nhan: 'Màu', batBuoc: true, loai: 'sku', kieuNhap: 'singleSelect', laPhanLoai: true, luaChon: [{ id: '5', ten: 'Đen', tenEn: 'Black' }] })
            && LazadaService.chuanThuocTinh({ label: 'x' }) === null && LazadaService.chuanThuocTinh({ name: 'model' })?.loai === 'normal', json(tt))
        const l1 = LazadaService.loiDoc({ code: '0', data: [] }, 'x'), l2 = LazadaService.loiDoc({ success: false, error_code: 'E022', error_msg: 'validate param error' }, 'brands')
        const l3 = LazadaService.loiDoc({ code: 'IllegalAccessToken', message: 'token expired' }, 'tree')
        dung('13a3. lỗi đọc: code 0 ⇒ không lỗi; success:false ⇒ lỗi nguyên văn; lỗi token ⇒ nhãn "từ chối kênh"',
            l1 === null && l2?.message === 'Lazada brands: [E022] validate param error' && /^Lazada từ chối kênh: \[IllegalAccessToken\] token expired$/.test(l3?.message || ''), json([l2?.message, l3?.message]))

        const svc: any = new LazadaService({ apiKey: 'k', apiSecret: 's', accessToken: 't' } as any)
        const goiDoc: URL[] = []
        let traVe: (u: URL) => any = () => ({ code: '0', data: [] })
        svc.httpGet = async (url: string) => { const u = new URL(url); goiDoc.push(u); return traVe(u) }
        traVe = () => ({ code: '0', data: [{ category_id: 5, name: 'A', leaf: true }] })
        const c1 = await svc.docCayNganh(NOW), c2 = await svc.docCayNganh(NOW + 11 * GIO)
        const c3 = await svc.docCayNganh(NOW + 13 * GIO)
        dung('13a4. cây ngành: vi_VN, nhớ 12 giờ (lần 2 không gọi), quá 12 giờ đọc lại',
            goiDoc.length === 2 && goiDoc[0].pathname.endsWith('/category/tree/get') && goiDoc[0].searchParams.get('language_code') === 'vi_VN' && c1.length === 1 && c2 === c1 && c3.length === 1, String(goiDoc.length))
        LazadaService.xoaNhoDanhMuc(); goiDoc.length = 0
        traVe = () => ({ code: '0', data: [] })
        const e4 = await nem(() => svc.docCayNganh(NOW))
        dung('13a5. cây ngành rỗng ⇒ NÉM (không nhớ cây rỗng)', /cây ngành rỗng/.test(e4?.message || ''), e4?.message)

        goiDoc.length = 0
        traVe = () => ({ code: '701', message: 'empty suggestion' })
        const g1 = await svc.goiYNganh('Nồi cơm điện', 'https://storage.googleapis.com/x/a.jpg')
        traVe = () => ({ code: '0', data: { categorySuggestions: [{ categoryPath: 'A>B', categoryId: 111, categoryName: 'B' }, { categoryId: 'x' }] } })
        const g2 = await svc.goiYNganh('Nồi', null)
        const g3 = await svc.goiYNganh('   ', 'https://a/b.jpg')
        dung('13a6. gợi ý ngành: gửi product_name + image_url; 701 ⇒ rỗng (không phải hỏng); camelCase đọc được, mã không số bỏ; tên rỗng ⇒ không gọi',
            json(g1) === '[]' && goiDoc[0].searchParams.get('image_url') === 'https://storage.googleapis.com/x/a.jpg' && goiDoc[0].searchParams.get('product_name') === 'Nồi cơm điện'
            && json(g2) === json([{ id: '111', ten: 'B', duong: 'A>B' }]) && !goiDoc[1].searchParams.has('image_url') && json(g3) === '[]' && goiDoc.length === 2, json([g1, g2, goiDoc.length]))

        goiDoc.length = 0
        const e7 = await nem(() => svc.docThuocTinhNganh('abc'))
        traVe = () => ({ code: '0', data: [{ name: 'warranty_type', is_mandatory: 1, input_type: 'singleSelect', options: [{ name: 'Không bảo hành', en_name: 'No Warranty' }] }] })
        const t1 = await svc.docThuocTinhNganh(111, NOW), t2 = await svc.docThuocTinhNganh('111', NOW + GIO)
        dung('13a7. thuộc tính ngành: mã không phải số ⇒ chưa gửi (LoiChuaGuiLazada); primary_category_id + vi_VN; nhớ theo ngành',
            e7 instanceof LoiChuaGuiLazada && goiDoc.length === 1 && goiDoc[0].searchParams.get('primary_category_id') === '111' && t1.length === 1 && t2 === t1, json([e7?.message, goiDoc.length]))

        goiDoc.length = 0
        const trang = (start: number) => Array.from({ length: 200 }, (_, i) => ({ brand_id: 1000 + start + i, name: `Hiệu ${start + i}`, name_en: '' }))
        traVe = (u) => {
            const s = Number(u.searchParams.get('startRow'))
            const ds = trang(s)
            if (s === 200) ds[57] = { brand_id: 30768, name: 'No brand', name_en: 'No Brand' } as any
            return { success: true, data: { total_record: 9000, total_page: 45, module: ds } }
        }
        const b1 = await svc.timThuongHieu('No Brand', { now: NOW })
        const b2 = await svc.timThuongHieu('NO-BRAND', { now: NOW + GIO })
        dung('13a8. tìm thương hiệu: lật trang startRow 0, 200 (pageSize 200) tới khi thấy, so tên bỏ hoa thường / khoảng trắng / gạch; nhớ — lần 2 không gọi',
            b1.th?.id === '30768' && goiDoc.length === 2 && goiDoc[1].searchParams.get('startRow') === '200' && goiDoc[1].searchParams.get('pageSize') === '200'
            && b2.th?.id === '30768' && goiDoc.length === 2, json([b1, goiDoc.length]))
        goiDoc.length = 0
        traVe = (u) => ({ success: true, data: { total_record: 250, module: Number(u.searchParams.get('startRow')) ? trang(200).slice(0, 50) : trang(0) } })
        const b3 = await svc.timThuongHieu('Hiệu Không Có', { now: NOW, toiDaTrang: 10 })
        dung('13a9. không thấy ⇒ dừng ở trang cuối (ít hơn 200 dòng), trả null + số đã quét — không lật đủ 10 trang',
            b3.th === null && goiDoc.length === 2 && b3.daQuet === 250 && b3.tong === 250, json([b3, goiDoc.length]))

        const goiGhi: { u: URL; body: any }[] = []
        svc.httpPost = async (url: string, body: any) => { goiGhi.push({ u: new URL(url), body }); return { code: '0', data: { image: { url: 'https://vn-live.slatic.net/p/abc.jpg', hash_code: 'h' } } } }
        const a1 = await svc.chuyenAnh('https://storage.googleapis.com/kengi/a.jpg?x=1&y=2')
        const e10 = await nem(() => svc.chuyenAnh('file:///etc/passwd'))
        dung('13a10. chuyển ảnh: POST /image/migrate, URL bọc CDATA (giữ "&"), trả url Lazada; không phải http(s) ⇒ chưa gửi',
            a1 === 'https://vn-live.slatic.net/p/abc.jpg' && goiGhi.length === 1 && goiGhi[0].u.pathname.endsWith('/image/migrate')
            && goiGhi[0].u.searchParams.get('payload') === '<Request><Image><Url><![CDATA[https://storage.googleapis.com/kengi/a.jpg?x=1&y=2]]></Url></Image></Request>'
            && e10 instanceof LoiChuaGuiLazada, json(goiGhi.map(g => g.u.searchParams.get('payload'))))

        // taoSanPham đi goiLazada → lazadaFetch → fetch thật: thay fetch toàn cục, tắt proxy, đếm lượt gửi
        const envCu = { a: process.env.PLATFORM_FORWARD_PROXY, b: process.env.SHOPEE_FORWARD_PROXY }
        delete process.env.PLATFORM_FORWARD_PROXY; delete process.env.SHOPEE_FORWARD_PROXY
        const fetchCu = globalThis.fetch
        let soGui = 0
        let traFetch: () => Promise<Response> = async () => new Response(json({ code: '0', data: { item_id: 3443468004, sku_list: [{ shop_sku: 'x', seller_sku: 'SHD1', sku_id: 22890118010 }], item_status: 'Pending QC' } }), { status: 200 })
        ;(globalThis as any).fetch = async () => { soGui++; return traFetch() }
        try {
            const svc2: any = new LazadaService({ apiKey: 'k', apiSecret: 's', accessToken: 't' } as any)
            const p = { Request: { Product: { PrimaryCategory: '111', Attributes: { name: 'Nồi', brand_id: '30768' }, Skus: { Sku: [{ SellerSku: 'SHD1', price: '100000' }] } } } }
            const r1 = await svc2.taoSanPham(p)
            dung('13a11. đăng: đọc item_id / sku_list / item_status (số ⇒ chuỗi)', r1.itemId === '3443468004' && r1.skus[0]?.skuId === '22890118010' && r1.skus[0]?.sellerSku === 'SHD1' && r1.trangThai === 'Pending QC' && soGui === 1, json(r1))
            soGui = 0
            traFetch = async () => { throw new Error('fetch failed') }
            const e12 = await nem(() => svc2.taoSanPham(p))
            dung('13a12. đăng gặp lỗi mạng ⇒ gửi ĐÚNG MỘT lần (không tự gửi lại — đẻ thêm sản phẩm), ném lỗi mạng', soGui === 1 && /fetch failed/.test(e12?.message || ''), `${soGui} ${e12?.message}`)
            soGui = 0
            const dai = { Request: { Product: { ...p.Request.Product, Attributes: { name: 'Nồi', brand_id: '1', description: 'Mô tả tiếng Việt có dấu. '.repeat(400) } } } }
            const e13 = await nem(() => svc2.taoSanPham(dai))
            dung('13a13. URL vượt trần ⇒ LoiChuaGuiLazada, KHÔNG gửi; doDaiUrlTaoSanPham ước tính vượt trần như vậy',
                e13 instanceof LoiChuaGuiLazada && soGui === 0 && LazadaService.doDaiUrlTaoSanPham(dai) > LazadaService.TRAN_URL && LazadaService.doDaiUrlTaoSanPham(p) < LazadaService.TRAN_URL, e13?.message)
            traFetch = async () => new Response('<html><body>414 Request-URI Too Large</body></html>', { status: 414, statusText: 'Request-URI Too Large' })
            const e14 = await nem(() => svc2.taoSanPham(p))
            dung('13a14. cổng trả trang HTML (414) ⇒ lỗi "HTTP 414 …" (chỗ gọi phân biệt được: Lazada chưa xử lý)', /^HTTP 414/.test(e14?.message || ''), e14?.message)
            traFetch = async () => new Response(json({ code: '500', message: 'E500: Create product failed', detail: [{ field: 'brand_id', message: '[Brand ID] is not valid' }] }), { status: 200 })
            const e15 = await nem(() => svc2.taoSanPham(p))
            dung('13a15. Lazada từ chối ⇒ ném NGUYÊN VĂN kèm detail từng trường', e15?.message === 'Lazada product/create: [500] E500: Create product failed — brand_id [Brand ID] is not valid', e15?.message)
            traFetch = async () => new Response(json({ data: { item_id: 1 } }), { status: 200 })
            const e16 = await nem(() => svc2.taoSanPham(p))
            dung('13a16. phản hồi KHÔNG có mã code (máy trung chuyển trả JSON lạ) ⇒ ném, và KHÔNG xếp "chắc chưa tạo" (kế hoạch ⇒ KHÔNG RÕ)',
                /không phải của Lazada/.test(e16?.message || '') && !loiDangChacChuaTao(e16), e16?.message)
        } finally {
            ;(globalThis as any).fetch = fetchCu
            if (envCu.a !== undefined) process.env.PLATFORM_FORWARD_PROXY = envCu.a
            if (envCu.b !== undefined) process.env.SHOPEE_FORWARD_PROXY = envCu.b
        }
        LazadaService.xoaNhoDanhMuc()
    }

    // ─── 13b. Đăng sản phẩm mới — danh bạ thương hiệu, form, kế hoạch, thực thi (08/12/2026) ─────────────────────────────
    {
        dung('13b0. lỗi CHẮC CHƯA TẠO (chưa gửi / Lazada trả lời từ chối / HTTP 4xx) ≠ KHÔNG RÕ (mất mạng, quá hạn, HTTP 5xx, phản hồi lạ)',
            [new (await import('../src/services/platforms/lazada')).LoiChuaGuiLazada('x'), new ToolError('x'), Object.assign(new Error('proxy'), { ngatMachProxy: true }),
                new Error('Lazada product/create: [500] E500: Create product failed'), new Error('Lazada từ chối kênh: [IllegalAccessToken] x'), new Error('HTTP 414 Request-URI Too Large')].every(loiDangChacChuaTao)
            && ![new Error('HTTP 502 Bad Gateway'), new Error('fetch failed'), new Error('The operation was aborted due to timeout'),
                new Error('Phản hồi đăng sản phẩm không phải của Lazada (không có mã code): {}')].some(loiDangChacChuaTao))

        // danh bạ thương hiệu: quét dần, tiếp chỗ dừng, 30 ngày không quét lại
        datLai(); datLazada(); datDang(); goi.length = 0; bayGio = NOW
        const kho = khoMoi(), ctx = ngCanhDang(kho)
        loiTH = { tu: 200, loi: new Error('Lazada brands: [ApiCallLimit] busy') }
        const q0 = await quetDanhBaThuongHieuLazada(ctx)
        dung('13b1. quét danh bạ gặp lỗi Lazada ⇒ KHÔNG ném: ghi lỗi, chưa nhích mốc, chưa ghi dòng nào (trang cùng lô hỏng thì bỏ cả lô)',
            !!q0.error && /busy/.test(q0.error) && q0.next === 0 && q0.count === 0 && !q0.done && q0.pagesThisCall === 0, json(q0))
        loiTH = null; goi.length = 0
        const q1 = await quetDanhBaThuongHieuLazada(ctx)
        dung('13b2. quét tiếp: 2 trang song song (startRow 0, 200), trang ngắn cuối (400) ⇒ XONG; 450 thương hiệu, hết lỗi, 100%',
            q1.done && q1.count === 450 && q1.total === 450 && q1.pagesThisCall === 3 && !q1.error && q1.percent === 100 && json(thGoi()) === '[0,200,400]', json([q1, thGoi()]))
        goi.length = 0; bayGio = NOW + 29 * NGAY
        const q2 = await quetDanhBaThuongHieuLazada(ctx)
        const q3 = await quetDanhBaThuongHieuLazada(ctx, { batDauLai: true })
        dung('13b3. quét xong trong 30 ngày ⇒ không gọi Lazada nữa; «quét lại» ⇒ quét lại từ đầu', q2.pagesThisCall === 0 && q2.done && q3.pagesThisCall === 3 && thGoi().length === 3, json([q2, q3]))
        bayGio = NOW
        const t1 = await timThuongHieuLazada(ctx, { keyword: 'sun' }), t2 = await timThuongHieuLazada(ctx, { keyword: 'NO-BRAND' }), t3 = await timThuongHieuLazada(ctx, { keyword: 'n' })
        dung('13b4. tìm thương hiệu trong danh bạ (bỏ hoa thường / gạch / khoảng trắng), 1 ký tự ⇒ rỗng, kèm tình trạng danh bạ — KHÔNG gọi Lazada',
            json(t1.brands) === json([{ id: '555', name: 'Sunhouse', nameEn: 'Sunhouse' }]) && t2.brands[0]?.id === '30768' && t3.brands.length === 0 && t1.directory.done && thGoi().length === 3, json([t1, t2.brands]))

        // form «Đăng lên Lazada»: CHỈ ĐỌC
        goi.length = 0
        const op = await tuyChonDangLazada(ctx, { sku: 'tui' })
        const ids = op.categories.map((c: any) => `${c.id}:${c.source}`)
        dung('13b5. form đăng: ngành Lazada gợi ý (chỉ ngành LÁ có trong cây tiếng Việt) rồi ngành gian đang dùng, mỗi ngành kèm GIÁ theo phí ngành; ảnh gợi ý gửi ảnh chính',
            json(ids) === json(['777:suggest', '601:shop']) && op.categories.every((c: any) => c.pricing?.price > 0) && op.blocked === null && op.stock === 60 && op.images.length === 2
            && goi.some(g => g[0] === 'goiy' && g[1] === 'TUI' && g[2] === 'https://a/p6.jpg'), json({ ids, blocked: op.blocked, stock: op.stock, goi: goi.filter(g => g[0] === 'goiy') }))
        dung('13b6. thương hiệu gợi ý = thương hiệu các mã đang bán (tên ⇒ brand_id trong danh bạ), No Brand cuối; form không ghi gì lên Lazada',
            json(op.brand.suggestions) === json([{ id: '555', name: 'Sunhouse', uses: 2 }, { id: '30768', name: 'No Brand', uses: 0, noBrand: true }])
            && op.brand.directory.done && !goi.some(g => ['tao', 'anh', 'price', 'promo'].includes(g[0])), json(op.brand))
        const opDaCo = await tuyChonDangLazada(ctx, { sku: 'OC4' }), opMoi = await tuyChonDangLazada(ctx, { sku: 'MOI' })
        dung('13b7. mã đã có trên gian (danh mục) / SellerSku đã có trên Lazada (chưa đồng bộ) ⇒ form báo chặn ngay',
            (opDaCo.blocked || []).some((x: string) => /ĐÃ CÓ trên gian/.test(x)) && (opMoi.blocked || []).some((x: string) => /SellerSku MOI ĐÃ CÓ trên Lazada \(mã 505\)/.test(x)), json([opDaCo.blocked, opMoi.blocked]))
        const a777 = await thuocTinhNganhLazada(ctx, { categoryId: '777' }), a888 = await thuocTinhNganhLazada(ctx, { categoryId: '888' }), a10 = await thuocTinhNganhLazada(ctx, { categoryId: '10' })
        dung('13b8. thuộc tính ngành: chỉ thuộc tính BẮT BUỘC người phải điền (bỏ name / short_description hệ thống tự điền), lựa chọn gửi en_name hiện tên Việt; ngành đòi ẢNH / không phải ngành cuối ⇒ chặn',
            json(a777.attributes.map((a: any) => a.name)) === json(['material']) && json(a777.attributes[0].options) === json([{ value: 'Leather', label: 'Da' }, { value: 'Fabric', label: 'Vải' }])
            && /dạng ảnh/.test(a888.blocked || '') && /cấp cuối/.test(a10.blocked || '') && a777.path === 'Thời trang > Túi xách nữ', json([a777, a888.blocked, a10.blocked]))
        const n1 = await timNganhLazada(ctx, { keyword: 'tui xach' }), n2 = await timNganhLazada(ctx, { keyword: 'Ổ CẮM' }), n3 = await timNganhLazada(ctx, { keyword: 'x' })
        dung('13b9. tìm ngành không cần dấu, chỉ ngành cuối; 1 ký tự ⇒ rỗng', json(n1.categories.map(c => c.id)) === '["777"]' && json(n2.categories.map(c => c.id)) === '["601"]' && n3.categories.length === 0, json([n1, n2]))
        const ag = await goiYAnhChoSkuLazada(ctx, { sku: 'TUI' })
        dung('13b10. ảnh cần chụp: bản Lazada — tối đa 8 ảnh, lời dặn nói 8 ảnh, không còn chữ Shopee', ag.sku === 'TUI' && ag.toiDa === 8 && /tối đa 8 ảnh/.test(ag.luuY?.[0] || '') && !/shopee/i.test(json(ag)) && Array.isArray(ag.anh) && ag.soAnh === 2, json(ag).slice(0, 300))
        const gl = goiYAnh({ ten: 'Quần jean nữ ống rộng', soAnh: 9, san: 'lazada' }), gs = goiYAnh({ ten: 'Quần jean nữ ống rộng', soAnh: 9 })
        dung('13b11. ảnh Lazada: thời trang vẫn bảng size bắt buộc, không chữ Shopee, kho 9 ảnh ⇒ nói Lazada nhận 8 ảnh đầu (không in 9/8); bản Shopee (không truyền sàn) giữ 9 + chữ cũ',
            gl.anh.some(a => a.ma === 'bang_size' && a.batBuoc) && !/shopee/i.test(json(gl)) && gl.tomTat.includes('9 ảnh (Lazada nhận 8 ảnh đầu)') &&!gl.tomTat.includes('9/8')
            && gs.toiDa === 9 && gs.tomTat.includes('9/9 ảnh') && /^Shopee nhận tối đa 9 ảnh/.test(gs.luuY[0]) && /trên Shopee/.test(gs.anh.find(a => a.ma === 'bang_size')?.cach || ''), json([gl.tomTat, gs.tomTat]))

        // lập kế hoạch: rào
        const goiTui = { sku: 'TUI', categoryId: '777', weightGram: 500, lengthCm: 30, widthCm: 20, heightCm: 10, attributes: [{ name: 'material', value: 'Da' }, { name: 'color_family', value: 'Đen' }] }
        const tu = async (b: any) => nem(() => taoKeHoachDangLazada(ctx, { ...goiTui, ...b }))
        const r = {
            can: await tu({ weightGram: 0 }), canh: await tu({ lengthCm: 200, widthCm: 80, heightCm: 30 }), la: await tu({ categoryId: '10' }),
            thieuTT: await tu({ attributes: [] }), saiTT: await tu({ attributes: [{ name: 'material', value: 'Nhựa' }] }), anhTT: await tu({ categoryId: '888' }),
            daCo: await tu({ sku: 'OC4' }), song: await tu({ sku: 'MOI' }), von: await tu({ sku: 'KHONGVON' }), anh: await tu({ sku: 'KHONGANH' }), het: await tu({ sku: 'HET' }),
            nganh: await tu({ categoryId: '' }),
        }
        const ok = (e: any, re: RegExp) => e instanceof ToolError && re.test(e.message)
        dung('13b11. lập kế hoạch đăng từ chối: cân nặng / tổng 3 cạnh > 300 cm / ngành không phải cuối (4134) / thiếu & sai thuộc tính bắt buộc / ngành đòi ảnh / chưa chọn ngành',
            ok(r.can, /Cân nặng/) && ok(r.canh, /tối đa 300 cm/) && ok(r.la, /cấp cuối/) && ok(r.thieuTT, /Chất liệu \(chưa nhập\)/) && ok(r.saiTT, /«Nhựa» không có trong lựa chọn/)
            && ok(r.anhTT, /dạng ảnh/) && ok(r.nganh, /Chọn ngành/), json(Object.fromEntries(Object.entries(r).map(([k, e]) => [k, e?.message]))))
        dung('13b12. … và: đã có trên gian / SellerSku đã có trên Lazada (Lazada KHÔNG chặn trùng SellerSku) / chưa giá vốn / chưa ảnh / hết hàng — không lời ghi nào tới Lazada',
            ok(r.daCo, /ĐÃ CÓ trên gian/) && ok(r.song, /SellerSku MOI ĐÃ CÓ trên Lazada \(mã 505/) && ok(r.von, /giá vốn/) && ok(r.anh, /chưa có ảnh/) && ok(r.het, /hết hàng/)
            && taoGui().length === 0 && anhGui().length === 0 && kho._keHoach.length === 0, json(Object.fromEntries(Object.entries(r).map(([k, e]) => [k, e?.message]))))
        const kho2 = khoMoi(), ctx2 = ngCanhDang(kho2)
        const chuaQuet = await nem(() => taoKeHoachDangLazada(ctx2, goiTui))
        dung('13b13. chưa chọn thương hiệu mà danh bạ chưa quét (chưa có No Brand) ⇒ bảo quét danh bạ, không đoán brand_id', ok(chuaQuet, /Quét danh bạ thương hiệu/), chuaQuet?.message)

        // lập kế hoạch thành công
        const kh = await taoKeHoachDangLazada(ctx, { ...goiTui, idempotencyKey: 'form:tui:1' })
        const pr = kh.data.payloadPreview.Request.Product
        const giaForm = op.categories.find((c: any) => c.id === '777').pricing.price
        dung('13b14. kế hoạch kind listing, NHÁP; giá = giá đề xuất theo phí ngành (khớp form); thương hiệu vắng ⇒ No Brand trong danh bạ + cảnh báo LazMall',
            kh.kind === 'listing' && kh.status === 'draft' && kh.data.price === giaForm && kh.data.brand.id === '30768' && kh.data.brand.noBrand === true
            && (kh.data.warnings || []).some((w: string) => /No Brand/.test(w)) && kh.data.stock === 60 && kh.data.category.path === 'Thời trang > Túi xách nữ', json(kh.data).slice(0, 900))
        dung('13b15. thân CreateProduct: mọi giá trị là CHUỖI, Image / Sku là MẢNG; thuộc tính chọn gửi en_name (Da ⇒ Leather, Đen ⇒ Black ở Sku); cân kg, cạnh cm; mô tả ngắn bắt buộc có',
            pr.PrimaryCategory === '777' && Array.isArray(pr.Images.Image) && pr.Images.Image.length === 2 && pr.Attributes.material === 'Leather' && pr.Attributes.brand_id === '30768'
            && typeof pr.Attributes.short_description === 'string' && pr.Attributes.short_description.length > 0
            && Array.isArray(pr.Skus.Sku) && json(pr.Skus.Sku[0]) === json({ SellerSku: 'TUI', quantity: '60', price: String(kh.data.price), package_weight: '0.5', package_length: '30', package_width: '20', package_height: '10', color_family: 'Black' }),
            json(pr))
        dung('13b16. ngành chưa đủ đơn đo phí riêng ⇒ kế hoạch mang feeWarning (máy không tự đăng); lập kế hoạch không ghi gì lên Lazada',
            /chưa đủ đơn/.test(kh.data.feeWarning || '') && taoGui().length === 0 && anhGui().length === 0, kh.data.feeWarning)
        const kh1b = await taoKeHoachDangLazada(ctx, { ...goiTui, idempotencyKey: 'form:tui:1' })
        const trungNhap = await nem(() => taoKeHoachDangLazada(ctx, { ...goiTui, idempotencyKey: 'form:tui:2' }))
        dung('13b17. cùng khoá ⇒ cùng kế hoạch; khoá khác cùng mã khi đang có nháp ⇒ chặn (không hai kế hoạch đăng một mã)',
            kh1b.id === kh.id && ok(trungNhap, /chờ duyệt/), trungNhap?.message)

        // thực thi
        const xem = await thucThiLazada(ctx, kh.id)
        dung('13b18. Xem trước ⇒ không thực thi, không gọi Lazada', xem.executed === false && taoGui().length === 0 && anhGui().length === 0, json(xem).slice(0, 200))
        await luuCauHinhLazada(ctx, { executionMode: 'auto' })
        const may = await thucThiLazada(ctx, kh.id, { tuDong: true })
        dung('13b19. MÁY tự thực thi kế hoạch còn cảnh báo phí ⇒ không đăng (failed, chưa gửi gì)', may.status === 'failed' && /Không tự đăng/.test(may.result?.message || '') && taoGui().length === 0, json(may.result))
        const kh2 = await taoKeHoachDangLazada(ctx, { ...goiTui, idempotencyKey: 'form:tui:3' })
        const xong = await thucThiLazada(ctx, kh2.id)
        const gui = taoGui()[0]?.Request?.Product
        const lst = listing.find(l => l.platformProductId === '9001')
        dung('13b20. NGƯỜI duyệt ⇒ chuyển ảnh (2) rồi CreateProduct ĐÚNG MỘT lần với ảnh trên kho Lazada; kế hoạch succeeded, mã mới, Pending QC được giải thích',
            xong.status === 'succeeded' && xong.result?.item_id === '9001' && xong.result?.item_status === 'Pending QC' && /duyệt nội dung/.test(xong.result?.message || '')
            && taoGui().length === 1 && json(anhGui()) === json(['https://a/p6.jpg', 'https://a/p6b.jpg']) && json(gui?.Images?.Image) === json(['https://vn-live.slatic.net/p/p6.jpg', 'https://vn-live.slatic.net/p/p6b.jpg']),
            json({ st: xong.status, r: xong.result, n: taoGui().length }))
        dung('13b21. mã mới vào danh mục gian, NỐI mã kho (đổi giá / đẩy tồn dùng ngay), đúng ngành; nhật ký listing tính một lượt ghi',
            lst?.channelId === 'lz1' && lst?.platform === 'lazada' && lst?.localProductId === 'p6' && lst?.sku === 'TUI' && lst?.categoryId === '777' && lst?.price === kh2.data.price
            && kho._nhatKy.some(w => w.action === 'listing' && w.status === 'succeeded' && w.planId === kh2.id), json(lst))
        const lai = await thucThiLazada(ctx, kh2.id)
        const sauDang = await nem(() => taoKeHoachDangLazada(ctx, { ...goiTui, idempotencyKey: 'form:tui:4' }))
        dung('13b22. bấm lại ⇒ không đăng lần hai; lập kế hoạch đăng lại mã vừa đăng ⇒ chặn', lai.status === 'succeeded' && taoGui().length === 1 && ok(sauDang, /ĐÃ CÓ|vừa được Pilot đăng/), sauDang?.message)
    }

    // ─── 13c. Đăng sản phẩm mới — kết quả KHÔNG RÕ / hỏng / ảnh / rào lúc ghi ─────────────────────────────────────────────
    {
        const ok2 = (e: any, re: RegExp) => e instanceof ToolError && re.test(e.message)
        const moi = async (them: any = {}) => {
            datLai(); datLazada(); datDang(); goi.length = 0; bayGio = NOW
            const kho = khoMoi(), ctx = ngCanhDang(kho)
            await quetDanhBaThuongHieuLazada(ctx)
            await luuCauHinhLazada(ctx, { executionMode: 'auto' })
            const kh = await taoKeHoachDangLazada(ctx, { sku: 'TUI', categoryId: '601', weightGram: 800, lengthCm: 30, widthCm: 20, heightCm: 15, brandId: '555', brandName: 'Sunhouse', ...them })
            goi.length = 0
            return { kho, ctx, kh }
        }
        let c = await moi()
        dung('13c0. ngành gian đã đo đủ đơn ⇒ kế hoạch KHÔNG cảnh báo phí; thương hiệu chọn ⇒ brand_id đúng, không cảnh báo No Brand',
            !c.kh.data.feeWarning && c.kh.data.brand.id === '555' && !(c.kh.data.warnings || []).some((w: string) => /No Brand/.test(w)), json([c.kh.data.feeWarning, c.kh.data.warnings]))
        loiTao = new Error('fetch failed')
        const kr = await thucThiLazada(c.ctx, c.kh.id)
        dung('13c1. mất kết nối lúc CreateProduct ⇒ KHÔNG RÕ (uncertain), câu báo bảo đồng bộ + kiểm Seller Center; gửi đúng một lần, không thêm vào danh mục',
            kr.status === 'uncertain' && /KHÔNG RÕ/.test(kr.result?.message || '') && taoGui().length === 1 && !listing.some(l => l.sku === 'TUI'), json(kr.result))
        const chan2h = await nem(() => taoKeHoachDangLazada(c.ctx, { sku: 'TUI', categoryId: '601', weightGram: 800, lengthCm: 30, widthCm: 20, heightCm: 15 }))
        bayGio = NOW + 3 * GIO; xoaBoNhoDocLazada(prisma)
        const sau2h = await taoKeHoachDangLazada(c.ctx, { sku: 'TUI', categoryId: '601', weightGram: 800, lengthCm: 30, widthCm: 20, heightCm: 15 })
        dung('13c2. trong 2 giờ sau lần đăng KHÔNG RÕ ⇒ chặn đăng lại; quá 2 giờ ⇒ soát trùng bằng bản đọc THẲNG Lazada (không thấy mã ⇒ cho lập)',
            chan2h instanceof ToolError && /KHÔNG RÕ/.test(chan2h.message) && sau2h.status === 'draft', chan2h?.message)

        for (const [ten, loiX, mong] of [
            ['Lazada từ chối (có mã lỗi)', new Error('Lazada product/create: [500] E500: Create product failed — brand_id [Brand ID] is not valid'), 'failed'],
            ['HTTP 4xx', new Error('HTTP 414 Request-URI Too Large'), 'failed'],
            ['HTTP 5xx', new Error('HTTP 502 Bad Gateway'), 'uncertain'],
        ] as const) {
            c = await moi(); loiTao = loiX
            const kq = await thucThiLazada(c.ctx, c.kh.id)
            dung(`13c3. ${ten} ⇒ ${mong}`, kq.status === mong && taoGui().length === 1, json(kq.result))
        }
        c = await moi(); traTao = { itemId: '', skus: [], trangThai: '' }
        const rong = await thucThiLazada(c.ctx, c.kh.id)
        dung('13c4. Lazada trả "xong" mà không có mã sản phẩm ⇒ KHÔNG RÕ (đừng đăng lại mù)', rong.status === 'uncertain' && /không trả mã/.test(rong.result?.message || ''), json(rong.result))
        c = await moi(); loiTao = new Error('Lazada từ chối kênh: [IllegalAccessToken] The specified access token is invalid or expired')
        const tok = await thucThiLazada(c.ctx, c.kh.id)
        dung('13c5. token hỏng lúc đăng ⇒ failed + cờ loiToken (chu kỳ đổi thành MỘT dòng uỷ quyền lại)', tok.status === 'failed' && tok.result?.loiToken === true, json(tok.result))

        c = await moi(); loiAnh = { 'https://a/p6b.jpg': new Error('Lazada image/migrate: [E1] bad image') }
        const motAnh = await thucThiLazada(c.ctx, c.kh.id)
        dung('13c6. một ảnh không chuyển được ⇒ vẫn đăng với ảnh còn lại + ghi chú', motAnh.status === 'succeeded' && /1 ảnh không chuyển được/.test(motAnh.result?.imageWarning || '')
            && json(taoGui()[0]?.Request?.Product?.Images?.Image) === json(['https://vn-live.slatic.net/p/p6.jpg']), json(motAnh.result))
        c = await moi(); loiAnh = { 'https://a/p6.jpg': new Error('x'), 'https://a/p6b.jpg': new Error('y') }
        const khongAnh = await thucThiLazada(c.ctx, c.kh.id)
        dung('13c7. không ảnh nào chuyển được ⇒ không đăng (failed), không gọi CreateProduct', khongAnh.status === 'failed' && /Không chuyển được ảnh nào/.test(khongAnh.result?.message || '') && taoGui().length === 0, json(khongAnh.result))
        c = await moi(); hang.find(h => h.id === 'p6').costPrice = 400000
        const vonTang = await thucThiLazada(c.ctx, c.kh.id)
        dung('13c8. giá vốn tăng sau khi lập (giá đã duyệt dưới sàn mới) ⇒ không đăng, không chuyển ảnh', vonTang.status === 'failed' && /đã đổi từ lúc lập kế hoạch/.test(vonTang.result?.message || '')
            && taoGui().length === 0 && anhGui().length === 0, json(vonTang.result))
        c = await moi(); doiSan(() => items.push(maLz(707, 'Túi đăng tay', [skuLz(7071, 'TUI', 300000)])))
        const tayDang = await thucThiLazada(c.ctx, c.kh.id)
        dung('13c9. trong lúc chờ duyệt chủ shop đăng tay cùng SellerSku trên Seller Center ⇒ lúc ghi đọc lại thấy ⇒ không đăng trùng', tayDang.status === 'failed' && /ĐÃ CÓ trên Lazada \(mã 707/.test(tayDang.result?.message || '') && taoGui().length === 0, json(tayDang.result))
        c = await moi(); await luuCauHinhLazada(c.ctx, { policy: { maxWritesPerDay: 1 } })
        await c.kho.ghiNhatKy({ action: 'price', status: 'succeeded', planId: 'x', payload: {}, response: {} })
        const hetLuot = await nem(() => thucThiLazada(c.ctx, c.kh.id))
        dung('13c10. hết lượt ghi hôm nay ⇒ từ chối trước khi đụng Lazada, kế hoạch vẫn NHÁP', hetLuot instanceof LoiHetLuotGhi && (await c.kho.layKeHoach(c.kh.id))?.status === 'draft' && taoGui().length === 0, hetLuot?.message)

        // hồ sơ đăng hàng
        c = await moi()
        const hs = await luuHoSoLazada(c.ctx, { scope: 'nhom', key: 'Nhóm', categoryId: '601', categoryPath: 'Nhà cửa > Điện > Ổ cắm', weightGram: 800, lengthCm: 30, widthCm: 20, heightCm: 15, brandId: '555', brandName: 'Sunhouse' })
        const hs2 = await luuHoSoLazada(c.ctx, { scope: 'nhom', key: 'nhóm', categoryId: '777', weightGram: 600, lengthCm: 30, widthCm: 20, heightCm: 10, attributes: [{ name: 'material', value: 'Vải' }] })
        const hsSai = await nem(() => luuHoSoLazada(c.ctx, { scope: 'nhom', key: 'X', categoryId: '601', weightGram: 50000, lengthCm: 1, widthCm: 1, heightCm: 1 }))
        dung('13c11. hồ sơ: trùng phạm vi + khoá (không phân biệt hoa thường) ⇒ thay; cân > 40 kg ⇒ từ chối; sổ «Đổi cấu hình» ghi',
            hs.profiles.length === 1 && hs2.profiles.length === 1 && hs2.profiles[0].categoryId === '777' && ok2(hsSai, /40 kg/)
            && c.kho._nhatKy.filter(w => w.action === 'config').length >= 2, json([hs2.profiles, hsSai?.message]))
        const xoa = await xoaHoSoLazada(c.ctx, { id: hs2.profile.id })
        dung('13c12. xoá hồ sơ theo id', xoa.daXoa && xoa.profiles.length === 0 && (await xoaHoSoLazada(c.ctx, { id: 'khong-co' })).daXoa === false)
        const khLuu = await taoKeHoachDangLazada(c.ctx, { sku: 'TUI2', categoryId: '777', weightGram: 500, lengthCm: 30, widthCm: 20, heightCm: 10, attributes: [{ name: 'material', value: 'Da' }], saveProfile: 'nhom' })
        const cfgLuu = await c.kho.docCauHinh()
        dung('13c13. form đăng «lưu làm hồ sơ nhóm» ⇒ hồ sơ theo NHÓM HÀNG kho (ngành, gói, thuộc tính, thương hiệu) — không lưu tên / mô tả riêng của mã',
            khLuu.status === 'draft' && cfgLuu?.profiles.length === 1 && cfgLuu.profiles[0].scope === 'nhom' && cfgLuu.profiles[0].key === 'Nhóm' && cfgLuu.profiles[0].categoryId === '777'
            && cfgLuu.profiles[0].weightGram === 500 && json(cfgLuu.profiles[0].attributes) === json([{ name: 'material', value: 'Da' }]) && !(cfgLuu.profiles[0] as any).title, json(cfgLuu?.profiles))
        // trạng thái trang
        const st = await xayTrangThaiLazada(c.ctx)
        const uTui = st.unlisted.find((u: any) => u.sku === 'TUI'), uXe = st.unlisted.find((u: any) => u.sku === 'XE'), uNv = st.unlisted.find((u: any) => u.sku === 'KHONGVON')
        dung('13c14. trang: hồ sơ + danh bạ thương hiệu; hàng chưa đăng kèm hồ sơ áp được, giá đăng dự kiến theo phí ngành hồ sơ, ảnh cần chụp, lý do chưa đăng được',
            st.status.profiles.length === 1 && st.status.brandDirectory?.done === true && uTui?.profile?.categoryId === '777' && uTui?.pricing?.price > 0 && uTui?.imageCount === 2
            && uTui?.imageNeed?.soAnh === 2 && !uTui?.listBlock && uXe?.profile === null && /giá vốn/.test(uNv?.listBlock || '') && !st.unlisted.some((u: any) => u.sku === 'MOI'),
            json({ uTui, uXe, uNv, d: st.status.brandDirectory }))
    }

    // ─── 13d. Đăng sản phẩm mới — chu kỳ tự đăng theo hồ sơ (chủ shop bật; mặc định TẮT) ──────────────────────────────────
    {
        datLai(); datLazada(); datDang(); goi.length = 0; bayGio = NOW
        let kho = khoMoi(), ctx = ngCanhDang(kho)
        dung('13d0. mặc định: tự đăng hàng mới TẮT, 3 mặt hàng / chu kỳ', chuanHoaChinhSachLazada({}).automation.publishNewProducts === false && chuanHoaChinhSachLazada({}).maxPublishPerCycle === 3)
        const tat = await chayChuKyLazada(ctx)
        dung('13d1. tắt ⇒ chu kỳ không có dòng đăng, không đọc ngành / thương hiệu, không CreateProduct', !tat.results.some((x: any) => x.action === 'listing') && !goi.some(g => ['cay', 'th', 'tao', 'anh', 'tt'].includes(g[0])), json(tat.results))

        await quetDanhBaThuongHieuLazada(ctx)
        await luuHoSoLazada(ctx, { scope: 'nhom', key: 'Nhóm', categoryId: '601', weightGram: 800, lengthCm: 30, widthCm: 20, heightCm: 15 })
        await luuCauHinhLazada(ctx, { policy: { maxPublishPerCycle: 1, automation: { publishNewProducts: true, reprice: false } } })
        goi.length = 0
        const xem = await chayChuKyLazada(ctx)
        const dXem = xem.results.filter((x: any) => x.action === 'listing')
        const nhapXem = kho._keHoach.filter(k => k.kind === 'listing')
        dung('13d2. Xem trước: hàng có hồ sơ ⇒ NHÁP đăng (tồn nhiều trước: TUI), mỗi chu kỳ tối đa 1; hàng đã có SellerSku trên Lazada (AO-M, MOI) không thành ứng viên; không ghi gì lên Lazada',
            nhapXem.length === 1 && nhapXem[0].data.sku === 'TUI' && String(nhapXem[0].idempotencyKey).startsWith('cycle:xem:listing:lz1:TUI:')
            && dXem.some((x: any) => x.status === 'draft' && x.sku === 'TUI' && /Theo hồ sơ nhóm «Nhóm»/.test(x.message)) && dXem.some((x: any) => /Còn 1 mặt hàng có hồ sơ/.test(x.message))
            && taoGui().length === 0 && anhGui().length === 0 && !nhapXem.some(k => ['AO-M', 'MOI'].includes(k.data.sku)), json(dXem))
        dung('13d3. hàng chưa có hồ sơ ⇒ MỘT dòng theo nhóm, CẦN NGƯỜI', dXem.some((x: any) => x.canNguoi && /CHƯA CÓ HỒ SƠ ĐĂNG/.test(x.message) && /Đồ chơi \(1\)/.test(x.message)), json(dXem))

        await luuCauHinhLazada(ctx, { executionMode: 'auto' })
        goi.length = 0
        const t1 = await chayChuKyLazada(ctx)
        const dT1 = t1.results.filter((x: any) => x.action === 'listing')
        dung('13d4. sang Tự động: huỷ nháp của lượt Xem trước, lập lại + ĐĂNG (một CreateProduct), dòng succeeded',
            taoGui().length === 1 && taoGui()[0].Request.Product.Skus.Sku[0].SellerSku === 'TUI' && dT1.some((x: any) => x.status === 'succeeded' && x.sku === 'TUI')
            && kho._keHoach.some(k => k.kind === 'listing' && String(k.idempotencyKey).startsWith('cycle:xem:') && k.status === 'cancelled' && k.result?.tuHuy), json(dT1))
        goi.length = 0
        const t2 = await chayChuKyLazada(ctx)
        dung('13d5. lượt sau: mã vừa đăng không đăng lại; mã kế tiếp (TUI2) được đăng', taoGui().length === 1 && taoGui()[0].Request.Product.Skus.Sku[0].SellerSku === 'TUI2'
            && !t2.results.some((x: any) => x.action === 'listing' && x.sku === 'TUI'), json(t2.results.filter((x: any) => x.action === 'listing')))
        goi.length = 0
        const t3 = await chayChuKyLazada(ctx)
        dung('13d6. hết hàng có hồ sơ ⇒ không CreateProduct nữa', taoGui().length === 0 && !t3.results.some((x: any) => x.action === 'listing' && ['draft', 'succeeded'].includes(x.status)), json(t3.results))

        // hồ sơ ngành chưa đo phí ⇒ nháp chờ người
        await luuHoSoLazada(ctx, { scope: 'nhom', key: 'Đồ chơi', categoryId: '777', weightGram: 900, lengthCm: 40, widthCm: 30, heightCm: 20, attributes: [{ name: 'material', value: 'Vải' }] })
        goi.length = 0
        const t4 = await chayChuKyLazada(ctx)
        const dXe = t4.results.find((x: any) => x.action === 'listing' && x.sku === 'XE')
        dung('13d7. Tự động + ngành chưa đủ đơn đo phí ⇒ NHÁP CHỜ NGƯỜI DUYỆT (cần người), không CreateProduct', dXe?.status === 'draft' && dXe?.canNguoi === true && /CHỜ NGƯỜI DUYỆT/.test(dXe?.message || '') && taoGui().length === 0, json(dXe))
        const t5 = await chayChuKyLazada(ctx)
        dung('13d8. lượt sau: nháp chờ người GIỮ (không huỷ, không lập thêm) — một dòng đếm', kho._keHoach.filter(k => k.kind === 'listing' && k.data.sku === 'XE').length === 1
            && kho._keHoach.find(k => k.kind === 'listing' && k.data.sku === 'XE')?.status === 'draft' && t5.results.some((x: any) => x.action === 'listing' && /1 mặt hàng có hồ sơ đang có kế hoạch đăng/.test(x.message)), json(t5.results.filter((x: any) => x.action === 'listing')))

        // 'running' quá 1 giờ ⇒ KHÔNG RÕ
        const kXe = kho._keHoach.find(k => k.kind === 'listing' && k.data.sku === 'XE')!
        kXe.status = 'running'; kXe.updatedAt = bayGio - 2 * GIO
        const t6 = await chayChuKyLazada(ctx)
        const dUn = t6.results.find((x: any) => x.action === 'listing' && x.status === 'uncertain')
        dung('13d9. lượt đăng dừng giữa chừng quá 1 giờ ⇒ KHÔNG RÕ (cần người, câu riêng của đăng), không lập lại mã đó', dUn?.sku === 'XE' && dUn?.canNguoi === true && /KHÔNG RÕ Lazada đã tạo sản phẩm/.test(dUn?.message || '')
            && kho._keHoach.find(k => k.id === kXe.id)?.status === 'uncertain' && taoGui().length === 0, json(dUn))

        // chưa biết phí ⇒ MỘT dòng cho cả đổi giá lẫn đăng
        datLai(3); datLazada(); datDang(); goi.length = 0; bayGio = NOW
        kho = khoMoi(); ctx = ngCanhDang(kho)
        await quetDanhBaThuongHieuLazada(ctx)
        await luuHoSoLazada(ctx, { scope: 'nhom', key: 'Nhóm', categoryId: '601', weightGram: 800, lengthCm: 30, widthCm: 20, heightCm: 15 })
        await luuCauHinhLazada(ctx, { executionMode: 'auto', policy: { automation: { publishNewProducts: true } } })
        goi.length = 0
        const cbp = await chayChuKyLazada(ctx)
        const dongPhi = cbp.results.filter((x: any) => /CHƯA BIẾT PHÍ/.test(x.message))
        dung('13d10. chưa biết phí ⇒ MỘT dòng nói cả hai việc (chưa đổi giá, chưa đăng), không dòng đăng, không gọi Lazada ghi',
            dongPhi.length === 1 && /chưa đổi giá SKU nào, chưa đăng mặt hàng mới nào/.test(dongPhi[0].message) && !cbp.results.some((x: any) => x.action === 'listing') && taoGui().length === 0, json(cbp.results))

        // token hỏng / đọc hỏng / hết lượt
        datLai(); datLazada(); datDang(); goi.length = 0; bayGio = NOW
        kho = khoMoi(); ctx = ngCanhDang(kho)
        await quetDanhBaThuongHieuLazada(ctx)
        await luuHoSoLazada(ctx, { scope: 'nhom', key: 'Nhóm', categoryId: '601', weightGram: 800, lengthCm: 30, widthCm: 20, heightCm: 15 })
        await luuCauHinhLazada(ctx, { executionMode: 'auto', policy: { maxPublishPerCycle: 5, maxWritesPerDay: 1, automation: { publishNewProducts: true, reprice: false } } })
        loiLamMoi = 'Lazada refresh error: [IllegalRefreshToken] refresh token expired'
        goi.length = 0
        const tk = await chayChuKyLazada(ctx)
        dung('13d11. token hỏng ⇒ MỘT dòng token + dòng "không đăng mới lượt này", không CreateProduct', tk.results.filter((x: any) => x.action === 'token').length === 1
            && tk.results.some((x: any) => x.action === 'listing' && /Không đăng mới lượt này/.test(x.message)) && taoGui().length === 0, json(tk.results))
        loiLamMoi = null; loiDoc = new Error('Lazada products/get: [E1] busy'); xoaBoNhoDocLazada(prisma)
        goi.length = 0
        const dh = await chayChuKyLazada(ctx)
        dung('13d12. không đọc được sản phẩm trên Lazada ⇒ không đăng mặt hàng nào (soát trùng cần bản đọc THẲNG), một dòng lý do',
            dh.results.some((x: any) => x.action === 'listing' && x.status === 'failed' && /để soát trùng/.test(x.message)) && taoGui().length === 0, json(dh.results))
        loiDoc = null; xoaBoNhoDocLazada(prisma)
        goi.length = 0
        const hl = await chayChuKyLazada(ctx)
        dung('13d13. trần ghi / ngày: đăng 1 mã rồi hết lượt ⇒ MỘT dòng "hết lượt ghi", mã còn lại để mai', taoGui().length === 1
            && hl.results.some((x: any) => x.action === 'listing' && /Đã hết lượt ghi hôm nay \(1\/1/.test(x.message) && /còn \d+ mặt hàng có hồ sơ để mai/.test(x.message)), json(hl.results.filter((x: any) => x.action === 'listing')))
    }

    // ─── 13e. Đăng sản phẩm mới — nối dây (soát mã nguồn) ────────────────────────────────────────────────────────────────
    {
        const route = fs.readFileSync(path.join(__dirname, '../src/routes/lazadaPilot.ts'), 'utf8')
        const viec = (ten: string, ghi: boolean) => new RegExp(`'?${ten}'?: \\{ ghi: ${ghi}, chay: `).test(route)
        dung('13e1. đường API: đọc (listing-options, listing-attributes, category-search, brand-search, image-guide) ghi:false; brand-scan, listing, profile-save, profile-delete ghi:true',
            ['listing-options', 'listing-attributes', 'category-search', 'brand-search', 'image-guide'].every(t => viec(t, false))
            && ['brand-scan', 'listing', 'profile-save', 'profile-delete'].every(t => viec(t, true)))
        const lib = fs.readFileSync(path.join(__dirname, '../src/lib/lazadaPilot.ts'), 'utf8')
        dung('13e2. thực thi kế hoạch listing đi qua conLuotGhi + gianhKeHoach rồi thucThiDangLazada (một lượt ghi, hai tab bấm cùng lúc chỉ một chạy)',
            /else await conLuotGhi\(ctx, cfg\.policy\)\s+if \(!\(await ctx\.kho\.gianhKeHoach\(plan\.id\)\)\)[\s\S]{0,400}if \(plan\.kind === 'listing'\) return thucThiDangLazada\(/.test(lib))
        dung('13e3. hướng dẫn có mục «Đăng sản phẩm mới» (hồ sơ, danh bạ thương hiệu, Pending QC, tự đăng mặc định TẮT)',
            /Đăng sản phẩm mới/.test(HUONG_DAN_LAZADA_PILOT) && /danh bạ thương hiệu/i.test(HUONG_DAN_LAZADA_PILOT) && /Pending QC/.test(HUONG_DAN_LAZADA_PILOT) && /Hồ sơ đăng hàng/.test(HUONG_DAN_LAZADA_PILOT))
    }

    // ─── 14. Combo & quà tặng — Flexi Combo (08/12/2026) ─────────────────────────────────────────────────────────────────
    {
        const ngay = (ms: number) => new Date(ms + 7 * GIO).toISOString().slice(0, 10)
        const H = ngay(NOW), HQ = ngay(NOW - NGAY), MAI = ngay(NOW + NGAY), M2 = ngay(NOW + 2 * NGAY)
        const ms = (v: any, cuoi?: boolean) => LazadaService.msNgayLazada(v, cuoi) as number

        // ── lớp gọi API: tham số gửi, phản hồi, lỗi
        const ts0 = { ten: 'Mua 2 giảm', tieuChi: 'QUANTITY' as const, nguong: [2, 3], loaiGiam: 'money' as const, giam: [10000, 20000], soDon: 1000, tuMs: NOW + 600_000, denMs: NOW + 2 * NGAY }
        const p0 = LazadaService.thamSoTaoCombo(ts0)
        dung('14a. tham số tạo combo giảm tiền: áp cho SKU chọn, không cộng dồn, kênh 1, ngưỡng / mức giảm là MẢNG CHUỖI, giờ epoch ms, không có quà',
            p0.apply === 'SPECIFIC_PRODUCTS' && p0.stackable === 'false' && p0.platform_channel === '1' && p0.criteria_type === 'QUANTITY'
            && p0.criteria_value === '["2","3"]' && p0.discount_type === 'money' && p0.discount_value === '["10000","20000"]' && p0.order_numbers === '1000'
            && p0.start_time === String(NOW + 600_000) && p0.end_time === String(NOW + 2 * NGAY) && !('gift_skus' in p0), json(p0))
        const pq = LazadaService.thamSoTaoCombo({ ...ts0, loaiGiam: 'freeGift', nguong: [2], giam: [], qua: [{ itemId: '123456789012345678', skuId: '6061' }] })
        dung('14b. tham số combo tặng quà: freeGift, mức giảm "0" mỗi bậc, gift_skus ghép THẲNG chuỗi số (mã dài không mất chữ số), 1 quà / đơn',
            pq.discount_type === 'freeGift' && pq.discount_value === '["0"]' && pq.gift_skus === '[{"productId":123456789012345678,"skuId":6061}]' && pq.gift_buy_limit_value === '["1"]', json(pq))
        const saiTs = (o: any) => { try { LazadaService.thamSoTaoCombo({ ...ts0, ...o }); return null } catch (e: any) { return e } }
        const sai = [saiTs({ ten: ' ' }), saiTs({ ten: 'x'.repeat(101) }), saiTs({ tieuChi: 'X' }), saiTs({ loaiGiam: 'discount' }), saiTs({ nguong: [], giam: [] }),
            saiTs({ nguong: [1, 2, 3, 4], giam: [1000, 2000, 3000, 4000] }), saiTs({ nguong: [3, 2] }), saiTs({ giam: [10000] }), saiTs({ giam: [20000, 10000] }),
            saiTs({ tieuChi: 'AMOUNT', nguong: [100000, 200000], giam: [100000, 150000] }), saiTs({ soDon: 0 }), saiTs({ denMs: NOW }), saiTs({ tuMs: 1.5 }),
            saiTs({ loaiGiam: 'freeGift', qua: [] }), saiTs({ loaiGiam: 'freeGift', qua: [{ itemId: 'a1', skuId: '2' }] }), saiTs({ loaiGiam: 'freeGift', qua: [{ itemId: '1', skuId: '2' }], soQua: 11 })]
        dung('14c. rào trước khi gửi: tên rỗng / > 100 ký tự, tiêu chí lạ, kiểu % (discount), 0 / 4 bậc, ngưỡng không tăng, số mức giảm lệch, giảm không tăng, giảm ≥ ngưỡng đơn, số đơn 0, giờ ngược / lẻ, quà thiếu / mã không số / > 10 quà ⇒ LoiChuaGuiLazada "KHÔNG gửi"',
            sai.every(e => e instanceof LoiChuaGuiLazada && /KHÔNG gửi/.test(e.message)), json(sai.map(e => e?.message || null)))
        const lk = (d: any) => LazadaService.loiKhuyenMai(d, 'flexicombo/create')
        const k1 = lk({ data: 9616200353530, success: true }), k2 = lk({ code: '0', data: { data: 5, success: true } })
        const k3 = lk({ success: false, error_code: 'E022', error_msg: 'Param invalid' }), k4 = lk({ code: 'IllegalAccessToken', message: 'The specified access token is invalid' })
        const k5 = lk({ code: 'InsufficientPermission', message: 'App does not have permission to call this API' })
        const k6 = lk({ code: '0', data: { success: 'false', errorCode: 'E023', errorMsg: 'deactivate failed' } }), k7 = lk({ foo: 1 })
        const k8 = lk({ code: '0', success: true, data: { success: false, error_code: 'E021', error_msg: 'x' } })
        dung('14d. phản hồi nhóm khuyến mãi: thành công (một tầng / lồng, code "0") ⇒ null; success false (snake / camel, tầng lồng) ⇒ lỗi NGUYÊN VĂN nhãn "Lazada flexicombo/…"; token ⇒ "Lazada từ chối kênh"; thiếu quyền ⇒ LoiQuyenApiLazada; không code lẫn success ⇒ lỗi KHÔNG nhãn',
            k1 === null && k2 === null && LazadaService.thanKm({ code: '0', data: { data: 5, success: true } }) === 5
            && /^Lazada flexicombo\/create: \[E022\] Param invalid$/.test(k3?.message || '') && /^Lazada từ chối kênh: \[IllegalAccessToken\]/.test(k4?.message || '')
            && k5 instanceof LoiQuyenApiLazada && /^Lazada flexicombo\/create: /.test(k5.message)
            && /\[E023\] deactivate failed/.test(k6?.message || '') && !!k7 && !/^Lazada /.test(k7.message) && /không phải của Lazada/.test(k7.message)
            && /\[E021\] x/.test(k8?.message || ''), json([k1, k2, k3?.message, k4?.message, k5?.message, k6?.message, k7?.message, k8?.message]))
        const cg = (e: any) => loiComboChacChuaGui(e)
        dung('14e. lỗi CHẮC chưa ghi (chưa gửi / Lazada từ chối có nhãn / thiếu quyền / token / HTTP 4xx) ≠ KHÔNG RÕ (mất mạng / 5xx / phản hồi lạ / thành công thiếu mã)',
            cg(new LoiChuaGuiLazada('x')) && cg(new ToolError('x')) && cg(k5) && cg(k3) && cg(k4) && cg(new Error('HTTP 404 Not Found: x'))
            && !cg(new Error('fetch failed')) && !cg(new Error('HTTP 502 Bad Gateway: x')) && !cg(k7) && !cg(new Error('Phản hồi tạo combo báo thành công nhưng không có mã combo hợp lệ: null')))
        const cc = LazadaService.chuanCombo({ id: 77, name: 'A', status: 'ongoing', start_time: 1, end_time: 2, criteria_type: 'quantity', criteria_value: ['2'], discount_type: 'money', discount_value: ['10000'], order_numbers: '1000', gift_skus: [{ product_id: 9, sku_id: 8, tier: 1 }] })
        const cc2 = LazadaService.chuanCombo({ id: '78', name: 'B', status: 'FINISH', startTime: 3, endTime: 4, criteriaType: 'AMOUNT', criteriaValue: ['500000'], discountType: 'freeGift', giftSkus: [{ productId: 1, skuId: 2 }] })
        dung('14f. đọc combo: snake_case lẫn camelCase, trạng thái viết hoa, quà tặng; không id ⇒ null',
            cc?.id === '77' && cc.trangThai === 'ONGOING' && cc.tuMs === 1 && cc.tieuChi === 'QUANTITY' && cc.nguong[0] === '2' && cc.soDon === 1000 && cc.quaTang[0]?.skuId === '8' && cc.quaTang[0]?.bac === 1
            && cc2?.id === '78' && cc2.tuMs === 3 && cc2.tieuChi === 'AMOUNT' && cc2.loaiGiam === 'freeGift' && cc2.quaTang[0]?.itemId === '1' && LazadaService.chuanCombo({ name: 'x' }) === null, json([cc, cc2]))

        // ── rào lãi đơn xấu nhất (hàm thuần) — phí 14% + 3.000đ / đơn, vốn 40.000đ ⇒ sàn (5%) 53.100đ
        const tsA: any = { giaVon: 40000, phi: { tyLe: 0.14, coDinh: 3000 }, bienLoiNhuanPct: 15, bienToiThieuPct: 5 }
        const kt = (o: any) => kinhTeComboSku({ p: 90000, pMin: 90000, tieuChi: 'QUANTITY', loai: 'money', bac: [{ nguong: 2, giam: 20000 }], vonQua: 0, ts: tsA, giaSan: 53100, giamToiDa: 0.3, ...o })
        const e1 = kt({}), e2 = kt({ bac: [{ nguong: 2, giam: 100000 }] }), e3 = kt({ bac: [{ nguong: 2, giam: 100000 }], giamToiDa: 0.9 }), e4 = kt({ tieuChi: 'AMOUNT', bac: [{ nguong: 500000, giam: 30000 }] })
        dung('14g. đơn XẤU NHẤT theo số món = SKU + (N−1) món rẻ nhất (180.000): giảm 20.000 ⇒ giá sau 80.000 ≥ sàn; giảm 100.000 ⇒ quá mức giảm tối đa 30%; chính sách cho 90% ⇒ DƯỚI giá sàn; theo tiền đơn ⇒ đơn = ngưỡng 500.000 (giá sau 84.600)',
            e1.loi === null && e1.bac[0].don === 180000 && Math.round(e1.bac[0].giaSau) === 80000 && e1.bac[0].loiNhuan === danhGiaGia(80000, tsA).loiNhuan
            && /quá mức giảm tối đa 30%/.test(e2.loi || '') && /DƯỚI giá sàn 53\.100đ/.test(e3.loi || '') && e4.loi === null && e4.bac[0].don === 500000 && Math.round(e4.bac[0].giaSau) === 84600, json([e1, e2.loi, e3.loi, e4]))
        const g1 = kt({ loai: 'gift', bac: [{ nguong: 2, giam: 0 }], vonQua: 20000 }), g2 = kt({ loai: 'gift', bac: [{ nguong: 1, giam: 0 }], vonQua: 80000 })
        const g3 = kt({ loai: 'gift', bac: [{ nguong: 1, giam: 0 }], vonQua: 80000, giamToiDa: 0.95 })
        dung('14h. quà: vốn quà chia theo tỷ lệ giá trong đơn xấu nhất (20.000 × 90.000 / 180.000 = 10.000) trừ vào lãi; quà ≥ 30% đơn ⇒ quá mức giảm; cho 95% ⇒ lãi sau quà THẤP hơn lãi ở giá sàn',
            g1.loi === null && g1.bac[0].loiNhuan === danhGiaGia(90000, tsA).loiNhuan - 10000 && /quá mức giảm tối đa 30%/.test(g2.loi || '') && /THẤP hơn lãi ở giá sàn/.test(g3.loi || ''), json([g1, g2.loi, g3.loi]))
        const ungVien = [{ ten: 'A', p: 30000, ts: { ...tsA, giaVon: 20000 }, giaSan: 28000 }, { ten: 'B', p: 90000, ts: tsA, giaSan: 53100 }, { ten: 'C', p: 100000, ts: { ...tsA, giaVon: 75000 }, giaSan: 95000 }]
        const lc = locSkuComboLazada(ungVien, { tieuChi: 'QUANTITY', loai: 'money', bac: [{ nguong: 2, giam: 20000 }], vonQua: 0, giamToiDa: 0.3 })
        dung('14i. lọc SKU theo số món: món RẺ NHẤT trượt cùng món khác ⇒ chỉ bỏ món rẻ nhất rồi tính lại (B qua, đơn 180.000); C trượt cả khi món rẻ nhất là B ⇒ bỏ; còn B',
            lc.giu.map(x => x.d.ten).join() === 'B' && lc.truot.map(x => x.d.ten).join() === 'A,C' && lc.pMin === 90000 && lc.giu[0].k.bac[0].don === 180000
            && /quá mức giảm/.test(lc.truot[0].loi) && /DƯỚI giá sàn/.test(lc.truot[1].loi), json(lc))
        const cb = (t: any, loai: any = 'money', tc: any = 'QUANTITY') => { try { return chuanBacComboLazada(t, loai, tc) } catch (e: any) { return e } }
        const bacs = [cb([{ threshold: 2, discount: 10000 }, { threshold: 3, discount: 20000 }]), cb([]), cb([{ threshold: 2, discount: 999 }]), cb([{ threshold: 0, discount: 10000 }]),
            cb([{ threshold: 101, discount: 10000 }]), cb([{ threshold: 3, discount: 10000 }, { threshold: 2, discount: 20000 }]), cb([{ threshold: 2, discount: 20000 }, { threshold: 3, discount: 20000 }]),
            cb([{ threshold: 2 }, { threshold: 3 }], 'gift'), cb([{ threshold: 500000, discount: 500000 }], 'money', 'AMOUNT'), cb([{ threshold: 500, discount: 100 }], 'money', 'AMOUNT'),
            cb([1, 2, 3, 4].map(i => ({ threshold: i, discount: i * 1000 })))]
        dung('14j. bậc combo: hợp lệ ⇒ {nguong, giam}; rỗng / giảm < 1.000đ / ngưỡng 0 / > 100 món / ngưỡng không tăng / giảm không tăng / quà nhiều bậc / giảm ≥ ngưỡng đơn / ngưỡng đơn < 1.000đ / > 3 bậc ⇒ ToolError',
            Array.isArray(bacs[0]) && bacs[0][1].nguong === 3 && bacs[0][1].giam === 20000 && bacs.slice(1).every(e => e instanceof ToolError), json(bacs.map(e => e?.message || e)))

        // ── trang + lập kế hoạch trên gian giả (AO-S 90.000 vốn 40.000; AO-M 95.000 vốn 50.000; quà MK vốn 5.000)
        datLai(); datLazada(); datCombo(); themQua(); goi.length = 0; bayGio = NOW
        const c1 = ngCanhCombo()
        const st1 = await xayTrangThaiLazada(c1)
        const sanAS = dongSku(st1, 'AO-S')?.pricing?.floor
        dung('14k. trang: mục combo (ghi chú quyền «Flexicombo API», trần SKU / bậc / số đơn), danh sách combo rỗng; AO-S / AO-M làm combo được; OC4 / KM dưới sàn, AO-L chưa vốn, TAT tắt, MOI chưa đồng bộ ⇒ comboBlock nói lý do; quà MK được, AO-L thiếu vốn ⇒ giftBlock',
            st1.status.combo?.maxSkus === 100 && st1.status.combo?.maxTiers === 3 && st1.status.combo?.defaultOrderLimit === 1000 && /Flexicombo API/.test(st1.status.combo?.note || '')
            && Array.isArray(st1.status.combos) && st1.status.combos.length === 0
            && !dongSku(st1, 'AO-S')?.comboBlock && !dongSku(st1, 'AO-M')?.comboBlock && dongSku(st1, 'AO-S')?.comboBasePrice === 90000
            && /DƯỚI giá sàn/.test(dongSku(st1, 'OC4')?.comboBlock || '') && /DƯỚI giá sàn/.test(dongSku(st1, 'KM')?.comboBlock || '')
            && /giá vốn/.test(dongSku(st1, 'AO-L')?.comboBlock || '') && /đang bán/.test(dongSku(st1, 'TAT')?.comboBlock || '') && /Đồng bộ/.test(dongSku(st1, 'MOI')?.comboBlock || '')
            && !dongSku(st1, 'MK')?.giftBlock && /giá vốn/.test(dongSku(st1, 'AO-L')?.giftBlock || ''),
            json([st1.status.combo, ...['AO-S', 'OC4', 'KM', 'AO-L', 'TAT', 'MOI', 'MK'].map(s => [s, dongSku(st1, s)?.comboBlock, dongSku(st1, s)?.giftBlock])]))
        const tc = (b: any) => nem(() => taoKeHoachComboLazada(c1, { type: 'money', criteria: 'QUANTITY', tiers: [{ threshold: 2, discount: 10000 }], keys: ['202:2021'], startDate: H, endDate: M2, ...b }))
        const v: any[] = []
        for (const b of [{ type: 'discount' }, { type: 'x' }, { criteria: 'X' }, { tiers: [] }, { orderLimit: 0 }, { orderLimit: 100001 }, { startDate: HQ },
            { startDate: ngay(NOW + 61 * NGAY), endDate: ngay(NOW + 62 * NGAY) }, { startDate: M2, endDate: MAI }, { endDate: ngay(NOW + 7 * NGAY) }, { keys: [] },
            { keys: Array.from({ length: 101 }, (_, i) => `9:${i}`) }, { type: 'gift', tiers: [{ threshold: 2 }] }, { type: 'gift', tiers: [{ threshold: 2 }], giftKey: '202:2023' }]) v.push(await tc(b))
        dung('14l. lập combo: kiểu % ⇒ nói chưa làm; kiểu / tiêu chí lạ, không bậc, số đơn 0 / > 100.000, bắt đầu trước hôm nay / quá 60 ngày, kết thúc trước bắt đầu, dài > 7 ngày (chính sách), không SKU / > 100 SKU, quà thiếu / quà chưa vốn ⇒ ToolError, không lập, không gọi Lazada ghi',
            v.every(e => e instanceof ToolError) && /giảm theo %/.test(v[0].message) && /60 ngày/.test(v[7].message) && /tối đa 7 ngày.*8 ngày/.test(v[9].message)
            && /tối đa 100 SKU/.test(v[11].message) && /Chọn SKU làm quà/.test(v[12].message) && /giá vốn/.test(v[13].message)
            && c1.kho._keHoach.length === 0 && cGoi('ctao').length === 0, json(v.map(e => e?.message)))
        datLai(5); datLazada(); datCombo(); goi.length = 0
        const v5 = await nem(() => taoKeHoachComboLazada(ngCanhCombo(), { type: 'money', criteria: 'QUANTITY', tiers: [{ threshold: 2, discount: 10000 }], keys: ['202:2021'], startDate: H, endDate: M2 }))
        dung('14m. chưa biết phí (< 8 đơn, chưa khai) ⇒ không lập combo', v5 instanceof ToolError && /Chưa biết phí sàn/.test(v5.message), v5?.message)

        datLai(); datLazada(); datCombo(); themQua(); goi.length = 0; bayGio = NOW
        const c2 = ngCanhCombo()
        const kp = await taoKeHoachComboLazada(c2, {
            type: 'money', criteria: 'QUANTITY', tiers: [{ threshold: 2, discount: 10000 }, { threshold: 3, discount: 20000 }],
            keys: ['202:2021', '202:2022', '101:1011', '202:2023', '303:3031', '404:4041', '999:1', '505:5051', '202:2021'], startDate: H, endDate: M2, idempotencyKey: 'cb-1',
        })
        const ld = (s: string) => (kp.data.lines || []).find((l: any) => l.sellerSku === s)
        const ly = (s: string) => (kp.data.rejected || []).find((r: any) => r.sku === s)?.reason || ''
        const lAS = ld('AO-S'), lAM = ld('AO-M')
        dung('14n. lập combo giảm tiền theo số món: kế hoạch combo NHÁP op tao; AO-S + AO-M vào; đơn xấu nhất theo món rẻ nhất 90.000 (AO-S bậc 1 = 180.000, bậc 2 = 270.000; AO-M bậc 1 = 185.000); ảnh chụp giá khách trả + sàn + lãi tệ nhất; tên tự đặt; tham số gửi dựng sẵn; chưa gọi Lazada ghi',
            kp.kind === 'combo' && kp.status === 'draft' && kp.data.op === 'tao' && kp.data.lines.length === 2 && kp.data.type === 'money' && kp.data.criteria === 'QUANTITY'
            && lAS?.khoa === '202:2021' && lAS?.skuId === '2021' && lAS?.customerPrice === 90000 && lAS?.floor === sanAS && lAS?.tiers?.[0]?.basket === 180000 && lAS?.tiers?.[1]?.basket === 270000
            && lAM?.tiers?.[0]?.basket === 185000 && typeof lAS?.worstProfit === 'number' && kp.data.minPrice === 90000 && kp.data.orderLimit === 1000
            && kp.data.name === 'Mua 2 món giảm 10.000đ, mua 3 món giảm 20.000đ' && kp.data.payload?.criteria_value === '["2","3"]' && kp.data.payload?.sku_ids === '[2021,2022]'
            && kp.data.skuIds.join() === '2021,2022' && /Flexicombo API/.test(kp.data.note) && kp.data.warnings.some((w: string) => /ĐƠN XẤU NHẤT/.test(w)) && cGoi('ctao').length === 0, json(kp.data))
        dung('14o. SKU bị loại nói lý do: OC4 / KM dưới giá sàn (KM tính trên giá khuyến mãi), AO-L chưa vốn, TAT không bán, 999:1 không có trên Lazada, MOI chưa đồng bộ',
            /DƯỚI giá sàn/.test(ly('OC4')) && /120\.000đ — DƯỚI giá sàn 127\.200đ/.test(ly('KM')) && /giá vốn/.test(ly('AO-L')) && /đang bán/.test(ly('TAT')) && /không trả SKU/.test(ly('999:1')) && /hệ thống/.test(ly('MOI'))
            && kp.data.rejected.length === 6, json(kp.data.rejected))
        const kp2 = await taoKeHoachComboLazada(c2, { type: 'money', criteria: 'QUANTITY', tiers: [{ threshold: 2, discount: 10000 }], keys: ['202:2021'], startDate: H, endDate: M2, idempotencyKey: 'cb-1' })
        dung('14p. khoá idempotency ⇒ trả lại kế hoạch cũ, không lập thêm', kp2.id === kp.id && c2.kho._keHoach.length === 1)
        const kmMo = await nem(() => taoKeHoachKmLazada(c2, { keys: ['202:2021', '202:2022'], discountRate: 0.1, startDate: H, endDate: M2 }))
        const giaHa = await nem(() => taoKeHoachGiaLazada(c2, { itemId: '202', skuId: '2021', price: 85000 }))
        const giaNang = await taoKeHoachGiaLazada(c2, { itemId: '202', skuId: '2021', price: 95000 })
        // bỏ thẳng khỏi sổ (KHÔNG huỷ tay: người huỷ ⇒ chu kỳ né SKU 14 ngày, ca 14w thành đếm sai)
        c2.kho._keHoach.splice(c2.kho._keHoach.findIndex((k: any) => k.id === giaNang.id), 1)
        const cbChong = await nem(() => taoKeHoachComboLazada(c2, { type: 'money', criteria: 'QUANTITY', tiers: [{ threshold: 2, discount: 10000 }], keys: ['202:2021'], startDate: H, endDate: M2 }))
        dung('14q. khoá chéo khi kế hoạch combo CHỜ DUYỆT: đặt khuyến mãi SKU trong combo ⇒ loại (nói kế hoạch combo); HẠ giá gốc ⇒ từ chối; NÂNG giá gốc ⇒ được; combo khác lấy SKU đó ⇒ loại',
            kmMo instanceof ToolError && /AO-S \(Đang nằm trong kế hoạch combo «Mua 2 món/.test(kmMo.message) && giaHa instanceof ToolError && /^AO-S: Đang nằm trong kế hoạch combo .*hạ giá gốc/.test(giaHa.message)
            && giaNang.status === 'draft' && cbChong instanceof ToolError && /đưa vào combo mới/.test(cbChong.message), json([kmMo?.message, giaHa?.message, cbChong?.message]))

        // ── thực thi
        const x0 = await thucThiLazada(c2, kp.id)
        dung('14r. Xem trước: duyệt combo KHÔNG gọi Lazada (executed:false), kế hoạch vẫn nháp', x0?.executed === false && cGoi('ctao').length === 0 && (await c2.kho.layKeHoach(kp.id))?.status === 'draft', json(x0))
        await luuCauHinhLazada(c2, { executionMode: 'auto' })
        await Promise.all([thucThiLazada(ngCanhCombo(c2.kho), kp.id), thucThiLazada(ngCanhCombo(c2.kho), kp.id)])
        const tao = cGoi('ctao'), them = cGoi('cthem')
        const kx = await c2.kho.layKeHoach(kp.id)
        const nk = c2.kho._nhatKy.filter(n => n.action === 'combo' && n.planId === kp.id)
        dung('14s. Tự động (hai tab cùng bấm): tạo combo ĐÚNG MỘT lần — bắt đầu = lúc duyệt + 10 phút (0 giờ hôm nay đã qua), kết thúc 23:59:59 ngày cuối; thêm 2 SKU theo SkuId; đọc lại SKU + trạng thái ⇒ succeeded, mã combo, inCombo; 2 dòng sổ combo (2 lượt ghi)',
            tao.length === 1 && tao[0][1].tuMs === NOW + 600_000 && tao[0][1].denMs === ms(M2, true) - 999 && tao[0][1].nguong.join() === '2,3' && tao[0][1].giam.join() === '10000,20000' && tao[0][1].soDon === 1000
            && them.length === 1 && them[0][2].join() === '2021,2022' && kx?.status === 'succeeded' && /^\d+$/.test(kx?.result?.comboId || '') && kx?.result?.inCombo?.join() === '202:2021,202:2022'
            && kx?.result?.comboStatus === 'NOT_START' && /chưa bắt đầu/.test(kx?.result?.message || '') && nk.length === 2 && nk.every(n => n.status === 'succeeded')
            && (await c2.kho.demGhiTuLuc(dauNgayVN(NOW))) === 2, json([kx?.result, tao[0]?.[1], nk]))
        const st2 = await xayTrangThaiLazada(ngCanhCombo(c2.kho))
        const cbr = st2.status.combos?.[0]
        const cbrSau = (await xayTrangThaiLazada({ ...ngCanhCombo(c2.kho), bayGio: () => NOW + 660_000 })).status.combos?.[0]
        dung('14t. trang sau khi tạo: danh sách combo Pilot (mã, kiểu, số SKU; chưa tới giờ bắt đầu = lúc duyệt + 10 phút ⇒ «sắp chạy», qua giờ đó ⇒ «đang chạy»); SKU trong combo mang nhãn combo + comboBlock (không vào combo mới)',
            cbr?.planId === kp.id && cbr?.comboId === kx?.result?.comboId && cbr?.skuCount === 2 && cbr?.state === 'upcoming' && cbrSau?.state === 'running' && cbr?.type === 'money'
            && dongSku(st2, 'AO-S')?.combo?.name === kp.data.name && dongSku(st2, 'AO-S')?.combo?.pending === false && dongSku(st2, 'AO-S')?.combo?.unknown === undefined && /Đang trong combo/.test(dongSku(st2, 'AO-S')?.comboBlock || ''), json([cbr, dongSku(st2, 'AO-S')?.combo]))
        const km2 = await nem(() => taoKeHoachKmLazada(ngCanhCombo(c2.kho), { keys: ['202:2021'], discountRate: 0.1, startDate: H, endDate: M2 }))
        const gia2 = await nem(() => taoKeHoachGiaLazada(ngCanhCombo(c2.kho), { itemId: '202', skuId: '2022', price: 90000 }))
        dung('14u. khoá chéo khi combo ĐANG CHẠY: đặt khuyến mãi / hạ giá gốc SKU trong combo ⇒ từ chối, nói combo tới hết ngày nào + kết thúc combo trước',
            km2 instanceof ToolError && /Đang trong combo «.+» \(Pilot tạo\) tới hết \d\d\/\d\d/.test(km2.message) && /Kết thúc combo/.test(km2.message)
            && gia2 instanceof ToolError && /^AO-M: Đang trong combo/.test(gia2.message), json([km2?.message, gia2?.message]))
        // kế hoạch khuyến mãi lọt vào sổ từ trước (vd. lập lúc đọc combo hỏng) ⇒ lúc GHI vẫn chặn, không gửi Lazada
        const khoKm = khoMoi()
        datLai(); datLazada(); themQua()
        const kmCu = await taoKeHoachKmLazada(ngCanhCombo(khoKm), { keys: ['202:2021'], discountRate: 0.1, startDate: H, endDate: M2 })
        await c2.kho.taoKeHoach({ ...kmCu, id: 'km-lot', idempotencyKey: null })
        const xKm = await thucThiLazada(ngCanhCombo(c2.kho), 'km-lot')
        dung('14v. kế hoạch đặt khuyến mãi cho SKU đang trong combo (lọt từ trước) ⇒ lúc ghi vẫn chặn: dòng hỏng nói combo, KHÔNG gọi Lazada',
            xKm?.status === 'failed' && /Đang trong combo/.test(xKm?.result?.lines?.[0]?.message || '') && ghiKm().length === 0, json(xKm?.result))

        // chu kỳ: 14 ngày không bán + lãi cao ⇒ máy muốn HẠ giá AO-S / AO-M — đang trong combo ⇒ không hạ, MỘT dòng nói lý do
        const ganDay = await (async () => {
            datLai(); datLazada(); goi.length = 0; bayGio = NOW; daBan = []
            const cx = ngCanh()
            await chayChuKyLazada(cx)
            return cx.kho._keHoach.filter(k => k.kind === 'price' && k.status === 'draft').map(k => `${k.data.khoa}=${k.data.price}`)
        })()
        datLai(); datLazada(); themQua(); goi.length = 0; bayGio = NOW; daBan = []
        const ck = await chayChuKyLazada(ngCanhCombo(c2.kho))
        const hHa = ghiLz().filter(g => g[3] === '2021' || g[3] === '2022')
        dung('14w. chu kỳ (đối chứng: không combo thì hạ AO-S / AO-M) — SKU trong combo còn hiệu lực ⇒ KHÔNG hạ giá gốc, một dòng "2 SKU đang trong combo"; tăng giá SKU khác vẫn chạy',
            ganDay.includes('202:2021=81000') && ganDay.includes('202:2022=86000') && hHa.length === 0 && ghiLz().some(g => g[3] === '1011')
            && ck.results.some((r: any) => r.action === 'price' && /2 SKU đang trong combo Pilot còn hiệu lực — máy không hạ giá gốc/.test(r.message)), json([ganDay, ck.results]))

        // ── kết thúc combo
        const kt1 = await taoKeHoachKetThucComboLazada(ngCanhCombo(c2.kho), { planId: kp.id })
        const kt1b = await taoKeHoachKetThucComboLazada(ngCanhCombo(c2.kho), { planId: kp.id })
        dung('14x. lập kết thúc combo: kế hoạch combo op ket-thuc (mã combo, kế hoạch gốc); bấm lại ⇒ cùng kế hoạch đang mở; trang hiện endPlanId',
            kt1.kind === 'combo' && kt1.status === 'draft' && kt1.data.op === 'ket-thuc' && kt1.data.comboId === kx?.result?.comboId && kt1.data.sourcePlanId === kp.id && kt1b.id === kt1.id
            && (await xayTrangThaiLazada(ngCanhCombo(c2.kho))).status.combos?.[0]?.endPlanId === kt1.id, json(kt1.data))
        const xk = await thucThiLazada(ngCanhCombo(c2.kho), kt1.id)
        const goc = await c2.kho.layKeHoach(kp.id)
        dung('14y. duyệt kết thúc: deactivate ĐÚNG MỘT lần ⇒ succeeded; kế hoạch tạo combo giữ trạng thái + đánh dấu endedAt; dòng sổ combo',
            cGoi('ctat').length === 1 && cGoi('ctat')[0][1] === kx?.result?.comboId && xk?.status === 'succeeded' && /Đã dừng combo/.test(xk?.result?.message || '')
            && goc?.status === 'succeeded' && typeof goc?.result?.endedAt === 'number' && goc?.result?.endedBy === kt1.id
            && c2.kho._nhatKy.some(n => n.action === 'combo' && n.planId === kt1.id && n.status === 'succeeded'), json([xk?.result, goc?.result]))
        const km3 = await taoKeHoachKmLazada(ngCanhCombo(c2.kho), { keys: ['202:2021'], discountRate: 0.1, startDate: H, endDate: M2 })
        const kt2 = await nem(() => taoKeHoachKetThucComboLazada(ngCanhCombo(c2.kho), { planId: kp.id }))
        const st3 = await xayTrangThaiLazada(ngCanhCombo(c2.kho))
        dung('14z. combo đã kết thúc ⇒ SKU hết bị giữ (đặt khuyến mãi lại được), không kết thúc lần hai, trang hiện state ended',
            km3.status === 'draft' && km3.data.lines.length === 1 && kt2 instanceof ToolError && /đã kết thúc/.test(kt2.message) && st3.status.combos?.[0]?.state === 'ended' && !dongSku(st3, 'AO-S')?.combo,
            json([kt2?.message, st3.status.combos?.[0]]))
    }
    {
        // ── tạo combo: các đường hỏng — mỗi ca một gian giả mới, chế độ Tự động
        const ngay = (ms: number) => new Date(ms + 7 * GIO).toISOString().slice(0, 10)
        const H = ngay(NOW), M2 = ngay(NOW + 2 * NGAY)
        const lapVaDuyet = async (o: { truoc?: () => void; b?: any; pol?: any; luc?: number; dv?: 'gia' } = {}) => {
            datLai(); datLazada(); datCombo(); themQua(); goi.length = 0; bayGio = NOW
            const c = ngCanhCombo()
            await luuCauHinhLazada(c, { executionMode: 'auto', ...(o.pol ? { policy: o.pol } : {}) })
            const k = await taoKeHoachComboLazada(c, { type: 'money', criteria: 'QUANTITY', tiers: [{ threshold: 2, discount: 10000 }], keys: ['202:2021', '202:2022'], startDate: H, endDate: M2, ...(o.b || {}) })
            o.truoc?.()
            if (o.luc) bayGio = o.luc
            const cx = o.dv === 'gia' ? ngCanh(c.kho) : ngCanhCombo(c.kho)
            const r = await nem(() => thucThiLazada(cx, k.id))
            return { c, k, r, kx: (await c.kho.layKeHoach(k.id))!, nk: c.kho._nhatKy.filter(n => n.action === 'combo' && n.planId === k.id) }
        }
        let t = await lapVaDuyet({ truoc: () => doiSan(() => { skuCua('AO-M').price = 99000 }) })
        dung('14A. giá AO-M đổi từ lúc lập ⇒ bỏ AO-M (nói lý do), tạo combo với AO-S; kết quả kể SKU bỏ lúc duyệt',
            t.kx.status === 'succeeded' && cGoi('cthem')[0]?.[2]?.join() === '2021' && /Giá khách trả đã đổi từ lúc lập \(95\.000đ → 99\.000đ\)/.test(t.kx.result?.dropped?.[0]?.reason || '')
            && /1 SKU bỏ khỏi combo lúc duyệt/.test(t.kx.result?.message || ''), json(t.kx.result))
        t = await lapVaDuyet({ truoc: () => { hang.find(h => h.sku === 'AO-M')!.costPrice = 70000 } })
        dung('14B. vốn AO-M tăng (sàn mới 90.200) ⇒ đơn xấu nhất bậc 1 dưới sàn mới ⇒ bỏ AO-M lúc duyệt: "đã đổi từ lúc lập: Bậc 1 …"',
            t.kx.status === 'succeeded' && cGoi('cthem')[0]?.[2]?.join() === '2021' && /đã đổi từ lúc lập: Bậc 1 \(mua 2 món giảm 10\.000đ\).*DƯỚI giá sàn/.test(t.kx.result?.dropped?.[0]?.reason || ''), json(t.kx.result))
        t = await lapVaDuyet({ truoc: () => doiSan(() => { skuCua('AO-S').price = 91000; skuCua('AO-M').price = 99000 }) })
        dung('14C. không SKU nào còn qua rào ⇒ failed, KHÔNG tạo combo, một dòng sổ', t.kx.status === 'failed' && cGoi('ctao').length === 0 && /Không SKU nào còn qua rào/.test(t.kx.result?.message || '') && t.nk.length === 1, json(t.kx.result))
        t = await lapVaDuyet({ truoc: () => { loiCTao = new LoiQuyenApiLazada('Lazada flexicombo/create: [InsufficientPermission] App does not have permission to call this API') } })
        const kmSau = await taoKeHoachKmLazada(ngCanhCombo(t.c.kho), { keys: ['202:2021'], discountRate: 0.1, startDate: H, endDate: M2 })
        dung('14D. app chưa có nhóm quyền «Flexicombo API» ⇒ failed + cờ quyenApi, câu chỉ đường (open.lazada.com → xin nhóm → uỷ quyền lại) đứng đầu; không thêm SKU; SKU không bị giữ',
            t.kx.status === 'failed' && t.kx.result?.quyenApi === true && /^Lazada chưa cho app của gian Lazada "Kengi Lazada" dùng combo/.test(t.kx.result?.message || '')
            && /Flexicombo API/.test(t.kx.result?.message || '') && /Cấp lại quyền/.test(t.kx.result?.message || '') && cGoi('cthem').length === 0 && t.nk.length === 1 && t.nk[0].status === 'failed'
            && kmSau.status === 'draft', json(t.kx.result))
        t = await lapVaDuyet({ truoc: () => { loiCTao = new Error('fetch failed') } })
        const kmKhongRo = await nem(() => taoKeHoachKmLazada(ngCanhCombo(t.c.kho), { keys: ['202:2021'], discountRate: 0.1, startDate: H, endDate: M2 }))
        const stKhongRo = await xayTrangThaiLazada(ngCanhCombo(t.c.kho))
        dung('14E. mất kết nối lúc tạo, dò lại (đọc danh sách combo theo tên) không thấy ⇒ KHÔNG RÕ: uncertain, không thêm SKU, câu "ĐỪNG lập lại ngay"; SKU vẫn bị giữ (có thể đã có combo) — trạng thái gắn cờ combo.unknown',
            t.kx.status === 'uncertain' && /KHÔNG RÕ Lazada đã tạo combo/.test(t.kx.result?.message || '') && /ĐỪNG lập lại ngay/.test(t.kx.result?.message || '') && cGoi('cds').length === 1
            && cGoi('cthem').length === 0 && t.nk.length === 1 && t.nk[0].status === 'uncertain' && kmKhongRo instanceof ToolError && /Nằm trong combo «.+» KHÔNG RÕ đã tạo trên Lazada chưa/.test(kmKhongRo.message)
            && dongSku(stKhongRo, 'AO-S')?.combo?.unknown === true && dongSku(stKhongRo, 'AO-S')?.combo?.pending === false, json([t.kx.result, kmKhongRo?.message, dongSku(stKhongRo, 'AO-S')?.combo]))
        t = await lapVaDuyet({ truoc: () => { loiCTao = new Error('socket hang up'); daLamDu = true } })
        dung('14F. mất kết nối lúc tạo nhưng Lazada ĐÃ tạo ⇒ dò lại thấy đúng một combo (tên + giờ) ⇒ dùng mã đó, thêm SKU, succeeded, ghi "dò lại thấy"',
            t.kx.status === 'succeeded' && t.kx.result?.recovered === true && t.kx.result?.comboId === combos[0]?.id && cGoi('cthem').length === 1 && /dò lại thấy/.test(t.nk[0]?.response?.note || ''), json([t.kx.result, t.nk]))
        t = await lapVaDuyet({ truoc: () => { hongThem = { '2022': 'SKU không đủ điều kiện tham gia' } } })
        dung('14G. Lazada không thêm AO-M (trả lý do) ⇒ partial: AO-M failed kèm lý do nguyên văn, inCombo chỉ AO-S',
            t.kx.status === 'partial' && t.kx.result?.lines?.find((l: any) => l.sku === 'AO-M')?.status === 'failed' && /không đủ điều kiện/.test(t.kx.result?.lines?.find((l: any) => l.sku === 'AO-M')?.message || '')
            && t.kx.result?.inCombo?.join() === '202:2021' && /1\/2 SKU vào combo/.test(t.kx.result?.message || ''), json(t.kx.result))
        t = await lapVaDuyet({ truoc: () => { loiCThem = new Error('socket hang up'); loiCDsSp = new Error('fetch failed') } })
        dung('14H. thêm SKU mất kết nối + đọc lại hỏng ⇒ uncertain: từng SKU KHÔNG RÕ, vẫn giữ mã combo',
            t.kx.status === 'uncertain' && t.kx.result?.lines?.every((l: any) => l.status === 'uncertain') && /^\d+$/.test(t.kx.result?.comboId || '') && /KHÔNG RÕ đã vào combo/.test(t.kx.result?.message || ''), json(t.kx.result))
        t = await lapVaDuyet({ truoc: () => { loiCThem = new Error('Lazada flexicombo/products/add: [E031] sku invalid') } })
        dung('14I. Lazada từ chối thêm SKU (có nhãn) ⇒ partial: combo rỗng, nói rõ "chưa có SKU nào nên không áp cho đơn nào"',
            t.kx.status === 'partial' && t.kx.result?.lines?.every((l: any) => l.status === 'failed') && /Combo chưa có SKU nào/.test(t.kx.result?.message || '') && (t.kx.result?.inCombo || []).length === 0, json(t.kx.result))
        t = await lapVaDuyet({ truoc: () => { ttSauTao = 'SUSPEND' } })
        dung('14J. Lazada để combo ở trạng thái TẠM DỪNG ⇒ partial, nói bật trên Seller Center (Kengi không tự bật)',
            t.kx.status === 'partial' && t.kx.result?.comboStatus === 'SUSPEND' && /trạng thái tạm dừng — bật trên Lazada Seller Center/.test(t.kx.result?.message || ''), json(t.kx.result))
        t = await lapVaDuyet({ truoc: () => { loiCTao = new Error('Lazada từ chối kênh: [IllegalAccessToken] The specified access token is invalid') } })
        dung('14K. token hỏng lúc tạo ⇒ failed + cờ loiToken (chu kỳ / trang chỉ đường uỷ quyền lại)', t.kx.status === 'failed' && t.kx.result?.loiToken === true && cGoi('cthem').length === 0, json(t.kx.result))
        t = await lapVaDuyet({ pol: { maxWritesPerDay: 1 } })
        dung('14L. tạo combo cần 2 lượt ghi, hôm nay còn 1 ⇒ không chạy (LoiHetLuotGhi), kế hoạch vẫn nháp, không gọi Lazada',
            t.r instanceof LoiHetLuotGhi && /cần 2 lượt ghi/.test(t.r.message) && t.kx.status === 'draft' && cGoi('ctao').length === 0, t.r?.message)
        t = await lapVaDuyet({ dv: 'gia' })
        dung('14M. máy chủ không có đường combo (dịch vụ thiếu hàm) ⇒ failed "chưa hỗ trợ", không đoán đường khác', t.kx.status === 'failed' && /chưa hỗ trợ combo/.test(t.kx.result?.message || ''), json(t.kx.result))
        t = await lapVaDuyet({ luc: NOW + NGAY })
        dung('14N. duyệt muộn (qua ngày bắt đầu) ⇒ bắt đầu từ lúc duyệt + 10 phút, câu báo "combo chạy từ hôm nay"',
            t.kx.status === 'succeeded' && cGoi('ctao')[0]?.[1]?.tuMs === NOW + NGAY + 600_000 && /combo chạy từ hôm nay/.test(t.kx.result?.message || ''), json(t.kx.result))
        t = await lapVaDuyet({ b: { endDate: H }, luc: NOW + NGAY })
        dung('14O. duyệt sau ngày kết thúc ⇒ failed "đã qua", không gọi Lazada', t.kx.status === 'failed' && /đã qua/.test(t.kx.result?.message || '') && cGoi('ctao').length === 0, json(t.kx.result))
        t = await lapVaDuyet({ b: { type: 'gift', tiers: [{ threshold: 2 }], giftKey: '606:6061' } })
        const tq = cGoi('ctao')[0]?.[1]
        dung('14P. combo tặng quà: kế hoạch ghi quà (MK, vốn 5.000, 1 quà / đơn) + cảnh báo mức giảm 0 chưa xác nhận; tạo combo freeGift kèm SKU quà',
            t.k.data.type === 'gift' && t.k.data.gift?.sku === 'MK' && t.k.data.gift?.cost === 5000 && t.k.data.gift?.quantity === 1 && t.k.data.payload?.gift_skus === '[{"productId":606,"skuId":6061}]'
            && t.k.data.warnings.some((w: string) => /Kengi gửi 0/.test(w)) && t.kx.status === 'succeeded' && tq?.loaiGiam === 'freeGift' && tq?.qua?.[0]?.skuId === '6061' && tq?.soQua === 1, json([t.k.data, tq]))
        t = await lapVaDuyet({ b: { type: 'gift', tiers: [{ threshold: 2 }], giftKey: '606:6061' }, truoc: () => doiSan(() => { skuCua('MK').quantity = 0 }) })
        dung('14Q. quà hết hàng lúc duyệt ⇒ failed, không tạo combo', t.kx.status === 'failed' && /hết hàng/.test(t.kx.result?.message || '') && cGoi('ctao').length === 0, json(t.kx.result))

        // kết thúc: Lazada báo lỗi nhưng đọc lại thấy đã dừng ⇒ coi như xong; mất kết nối + đọc lại vẫn chạy ⇒ KHÔNG RÕ
        t = await lapVaDuyet()
        const ketThuc = async (truoc: () => void) => {
            const k = await taoKeHoachKetThucComboLazada(ngCanhCombo(t.c.kho), { planId: t.k.id })
            truoc()
            await thucThiLazada(ngCanhCombo(t.c.kho), k.id)
            return (await t.c.kho.layKeHoach(k.id))!
        }
        let e = await ketThuc(() => { loiCTat = new Error('fetch failed') })
        dung('14R. dừng combo mất kết nối, đọc lại thấy combo vẫn chạy ⇒ uncertain "KHÔNG RÕ đã dừng"; kế hoạch tạo chưa đánh dấu kết thúc',
            e.status === 'uncertain' && /KHÔNG RÕ Lazada đã dừng combo/.test(e.result?.message || '') && !(await t.c.kho.layKeHoach(t.k.id))?.result?.endedAt, json(e.result))
        e = await ketThuc(() => { loiCTat = new Error('Lazada flexicombo/deactivate: [E023] deactivate failed'); combos[0].trangThai = 'FINISH' })
        dung('14S. Lazada báo "deactivate failed" nhưng đọc lại combo đã kết thúc ⇒ succeeded kèm ghi chú; kế hoạch tạo đánh dấu endedAt',
            e.status === 'succeeded' && /đọc lại thấy combo đã kết thúc/.test(e.result?.message || '') && typeof (await t.c.kho.layKeHoach(t.k.id))?.result?.endedAt === 'number', json(e.result))
        t = await lapVaDuyet({ truoc: () => { loiCTao = new Error('fetch failed') } })
        const ktKhongRo = await nem(() => taoKeHoachKetThucComboLazada(ngCanhCombo(t.c.kho), { planId: t.k.id }))
        dung('14T. combo KHÔNG RÕ đã tạo (không có mã) ⇒ không lập kết thúc được, chỉ đường kiểm trên Seller Center', ktKhongRo instanceof ToolError && /KHÔNG RÕ/.test(ktKhongRo.message), ktKhongRo?.message)

        // sửa giá khuyến mãi của SKU trong combo: hạ ⇒ chặn, nâng ⇒ được
        datLai(); datLazada(); datCombo(); goi.length = 0; bayGio = NOW
        doiSan(() => { skuCua('AO-M').special_price = 92000 })
        const c3 = ngCanhCombo()
        await luuCauHinhLazada(c3, { executionMode: 'auto' })
        const k3 = await taoKeHoachComboLazada(c3, { type: 'money', criteria: 'QUANTITY', tiers: [{ threshold: 2, discount: 10000 }], keys: ['202:2021', '202:2022'], startDate: H, endDate: M2 })
        await thucThiLazada(ngCanhCombo(c3.kho), k3.id)
        const suaHa = await nem(() => taoKeHoachSuaKmLazada(ngCanhCombo(c3.kho), { key: '202:2022', salePrice: 88000 }))
        const suaNang = await taoKeHoachSuaKmLazada(ngCanhCombo(c3.kho), { key: '202:2022', salePrice: 94000 })
        dung('14U. SKU có khuyến mãi vào combo tính trên GIÁ KHUYẾN MÃI (92.000, cảnh báo giảm chồng); trong combo: HẠ giá khuyến mãi ⇒ chặn, NÂNG ⇒ được',
            k3.data.lines.find((l: any) => l.sellerSku === 'AO-M')?.customerPrice === 92000 && k3.data.warnings.some((w: string) => /1 SKU đang có giá khuyến mãi/.test(w))
            && (await c3.kho.layKeHoach(k3.id))?.status === 'succeeded' && suaHa instanceof ToolError && /^AO-M: Đang trong combo.*hạ giá khuyến mãi/.test(suaHa.message) && suaNang.status === 'draft',
            json([suaHa?.message, k3.data.warnings]))

        // lượt tạo combo kẹt 'running' quá 1 giờ (máy chủ khởi động lại) ⇒ chu kỳ đánh dấu KHÔNG RÕ, báo người
        datLai(); datLazada(); datCombo(); goi.length = 0; bayGio = NOW
        const c4 = ngCanhCombo()
        const k4 = await taoKeHoachComboLazada(c4, { type: 'money', criteria: 'QUANTITY', tiers: [{ threshold: 2, discount: 10000 }], keys: ['202:2021'], startDate: H, endDate: M2 })
        await c4.kho.gianhKeHoach(k4.id)
        bayGio = NOW + 2 * GIO
        const ck4 = await chayChuKyLazada(ngCanhCombo(c4.kho))
        const dk4 = ck4.results.find((r: any) => r.action === 'combo')
        dung('14V. lượt tạo combo kẹt quá 1 giờ ⇒ uncertain "KHÔNG RÕ Lazada đã tạo combo", một dòng cần người; chu kỳ không tự lập / ghi combo',
            (await c4.kho.layKeHoach(k4.id))?.status === 'uncertain' && dk4?.status === 'uncertain' && dk4?.canNguoi === true && /KHÔNG RÕ Lazada đã tạo combo/.test(dk4?.message || '')
            && cGoi('ctao').length === 0, json(ck4.results))

        // kiểm kết nối: bước «Quyền combo»
        datLai(); datLazada(); datCombo(); goi.length = 0; bayGio = NOW
        const kn1 = await kiemKetNoiLazada(ngCanhCombo())
        loiCDs = new LoiQuyenApiLazada('Lazada flexicombo/list: [InsufficientPermission] App does not have permission to call this API')
        const kn2 = await kiemKetNoiLazada(ngCanhCombo())
        const kn3 = await kiemKetNoiLazada(ngCanh())
        const bq = (k: any) => k.buoc.find((b: any) => /Quyền combo/.test(b.ten))
        dung('14W. kiểm kết nối có bước «Quyền combo & quà tặng»: đọc được ⇒ đạt; thiếu nhóm quyền ⇒ không đạt + đường xin quyền; dịch vụ không có đường combo ⇒ không có bước',
            bq(kn1)?.ok === true && /Đọc được combo/.test(bq(kn1)?.chiTiet || '') && bq(kn2)?.ok === false && /Flexicombo API/.test(bq(kn2)?.chiTiet || '') && !bq(kn3), json([bq(kn1), bq(kn2)]))

        // nối dây (soát mã nguồn)
        const route = fs.readFileSync(path.join(__dirname, '../src/routes/lazadaPilot.ts'), 'utf8')
        const lib = fs.readFileSync(path.join(__dirname, '../src/lib/lazadaPilot.ts'), 'utf8')
        dung('14X. đường API combo-plan / combo-end ghi:true; thực thi combo đủ lượt ghi (tạo 2, kết thúc 1) rồi mới giành kế hoạch; chu kỳ / tool AI không lập combo; hướng dẫn có mục Combo & quà tặng',
            /'combo-plan': \{ ghi: true, chay: /.test(route) && /'combo-end': \{ ghi: true, chay: /.test(route)
            && /else if \(plan\.kind === 'combo'\) await conLuotGhiKm\(ctx, cfg\.policy, plan\.data\?\.op === 'ket-thuc' \? 1 : 2\)/.test(lib)
            && /if \(plan\.kind === 'combo'\) return thucThiComboLazada\(/.test(lib)
            && (lib.match(/taoKeHoachComboLazada\(/g) || []).length === 1 && !/taoKeHoachComboLazada/.test(fs.readFileSync(path.join(__dirname, '../src/routes/mcpLazadaTools.ts'), 'utf8'))
            && /Combo & quà tặng/.test(HUONG_DAN_LAZADA_PILOT) && /Flexicombo API/.test(HUONG_DAN_LAZADA_PILOT) && /Combo giảm theo %/.test(HUONG_DAN_LAZADA_PILOT))
    }

    console.log(`\n${dat} ca đạt, ${loi} ca hỏng`)
    if (loi) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
