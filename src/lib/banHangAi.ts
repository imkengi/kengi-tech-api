import crypto from 'crypto'
import { ToolError } from './mcpTypes'
import { thuTruocNeuLon } from './anhLon'
import { moKhoMe } from './khoMe'
import { hangKhoDangBan } from './dayTonLenSan'
import { LISTING_DANG_BAN } from './chatbotSanPham'
import type { AuthPayload } from '../middleware/auth'

/* ═══ PHẦN DÙNG CHUNG CỦA CÔNG CỤ BÁN HÀNG CHO AI (28/12/2026) — routes/mcpBanHang*.ts ═══════════════════════════════════
 * Chỉ có việc tra cứu + định dạng. Mọi thao tác ghi đi qua lib/goiNoiBo (đúng đường web đang chạy). */

export const TEN_SAN: Record<string, string> = { shopee: 'Shopee', tiktok: 'TikTok', lazada: 'Lazada', mii: 'Shopee MII' }
export const tenSan = (p: unknown) => TEN_SAN[String(p || '').toLowerCase()] || String(p || 'không rõ sàn')

const LECH_VN = 7 * 3600_000
/** "14:05 28/12/2026" giờ VN; không đọc được ⇒ null */
export function gioChu(x: unknown): string | null {
    if (x === null || x === undefined || x === '') return null
    const t = x instanceof Date ? x.getTime() : typeof x === 'number' ? x : Date.parse(String(x))
    if (!Number.isFinite(t)) return null
    const s = new Date(t + LECH_VN).toISOString()
    return `${s.slice(11, 16)} ${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`
}

const GIO_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/
/** Mọi giờ trong kết quả đọc cùng một kiểu, giờ VN: công cụ mượn của cửa chung trả Date / ISO giờ UTC, AI đọc nhầm lệch 7 tiếng */
export function gioVnTrong(x: unknown, sau = 0): unknown {
    if (x instanceof Date || (typeof x === 'string' && GIO_ISO.test(x))) return gioChu(x) ?? x
    if (!x || typeof x !== 'object' || sau > 12) return x
    if (Array.isArray(x)) return x.map(y => gioVnTrong(y, sau + 1))
    const goc = Object.getPrototypeOf(x)
    return goc === Object.prototype || goc === null ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, gioVnTrong(y, sau + 1)])) : x
}

/** Danh sách mã AI gửi: nhận mảng hoặc chuỗi cách nhau bằng dấu phẩy / xuống dòng; bỏ trùng, giữ thứ tự */
export function dsMa(x: unknown, tran: number, ten = 'don'): string[] {
    const ds = (Array.isArray(x) ? x : typeof x === 'string' ? x.split(/[\s,;]+/) : [])
        .map(s => String(s ?? '').trim()).filter(Boolean)
    const gon = [...new Set(ds)]
    if (!gon.length) throw new ToolError(`Thiếu ${ten} — truyền mảng mã, ví dụ ["SPE-…"]`)
    if (gon.length > tran) throw new ToolError(`${gon.length} mã trong một lần gọi — tối đa ${tran}, chia nhỏ ra`)
    return gon
}

/** Danh sách bị cắt thì nói NGAY đầu kết quả (trải vào object trả về). Tổng đã đếm trên toàn bộ nên vẫn dùng được. Chưa cắt ⇒ {} */
export const catBot = (tong: number, hien: number, donVi: string): Record<string, string> => tong > hien
    ? { chuY: `Chỉ liệt kê ${hien} trong ${tong} ${donVi} — đừng tự cộng từ danh sách, đừng nói đây là tất cả. Muốn xem thêm: lọc hẹp lại hoặc tăng limit.` } : {}

// ─── Gian hàng ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface KenhGon {
    id: string; name: string; platform: string; shopId: string | null
    coToken: boolean; tokenHetHan: Date | null; dongBoCuoi: Date | null
}

export async function dsKenh(prisma: any, san?: string[]): Promise<KenhGon[]> {
    const ds: any[] = await prisma.onlineChannel.findMany({
        where: san ? { platform: { in: san } } : {}, orderBy: [{ platform: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true, platform: true, shopId: true, status: true, accessToken: true, tokenExpiresAt: true, lastSyncAt: true },
    })
    // Khoá / token KHÔNG ra khỏi hàm này: chỉ còn "đã kết nối hay chưa"
    return ds.filter(k => String(k.status || 'active') !== 'inactive').map(k => ({
        id: String(k.id), name: String(k.name || ''), platform: String(k.platform || '').toLowerCase(), shopId: k.shopId ? String(k.shopId) : null,
        coToken: !!k.accessToken, tokenHetHan: k.tokenExpiresAt || null, dongBoCuoi: k.lastSyncAt || null,
    }))
}

/** Token sàn ngắn hạn, máy tự làm mới; quá hạn hơn một ngày nghĩa là làm mới đang hỏng ⇒ coi như mất kết nối. MII đọc từ tệp, không có token. */
export const matKetNoi = (k: Pick<KenhGon, 'platform' | 'coToken' | 'tokenHetHan'>, bayGio = Date.now()): boolean =>
    k.platform !== 'mii' && (!k.coToken || (!!k.tokenHetHan && new Date(k.tokenHetHan).getTime() < bayGio - 86400_000))

/** Máy tự kéo đơn vài phút tới một giờ một lần; quá mốc này là đang không kéo */
const SO_CU_MS = 3 * 3600_000
/** "0 đơn", "0 vụ trả" của gian chưa kéo về / mất kết nối nghĩa là CHƯA BIẾT. Có gian như vậy ⇒ một câu nói rõ gian nào, làm gì; không có ⇒ null */
export function cauSoCu(ds: KenhGon[], congCu = 'sync_channel_orders', bayGio = Date.now()): string | null {
    const mat = ds.filter(k => matKetNoi(k, bayGio))
    const cu = ds.filter(k => !mat.includes(k) && !(k.dongBoCuoi && bayGio - new Date(k.dongBoCuoi).getTime() < SO_CU_MS))
    const cau = [
        cu.length ? `${cu.map(k => `«${k.name}» ${k.dongBoCuoi ? `đồng bộ lần cuối ${gioChu(k.dongBoCuoi)}` : 'chưa đồng bộ lần nào'}`).join('; ')} — gọi ${congCu} cho gian đó trước khi kết luận (vừa gọi rồi thì thôi)` : '',
        mat.length ? `${mat.map(k => `«${k.name}»`).join(', ')} mất kết nối nên số mới không về Kengi — xem trên trang của sàn, báo chủ shop kết nối lại` : '',
    ].filter(Boolean)
    return cau.length ? `SỐ CÓ THỂ THIẾU: ${cau.join('. ')}.` : null
}

const DANH_MUC_CU_MS = 24 * 3600_000
/** Danh mục hàng của gian (giá, tồn trên sàn, tin nào đang có) hơn một ngày chưa kéo lại ⇒ một câu nói gian nào, làm gì; còn mới ⇒ null.
 *  Máy chỉ tự kéo ĐƠN; danh mục về theo lượt Đồng bộ trọn gian ⇒ «đồng bộ lần cuối» vẫn mới trong khi danh mục đứng im nhiều ngày.
 *  Xét theo số đông của gian: đẩy tồn / đổi giá một mã đóng giờ mới cho riêng mã đó, còn tin đã gỡ trên sàn giữ giờ cũ mãi. */
export async function cauDanhMucCu(prisma: any, ds: Pick<KenhGon, 'id' | 'name' | 'platform' | 'coToken' | 'tokenHetHan'>[], bayGio = Date.now()): Promise<string | null> {
    const gian = ds.filter(k => k.platform !== 'mii' && !matKetNoi(k, bayGio))
    if (!gian.length) return null
    const where = { channelId: { in: gian.map(k => k.id) }, status: { in: LISTING_DANG_BAN } }
    const tat: any[] = await prisma.onlineProduct.groupBy({ by: ['channelId'], where, _count: { _all: true } })
    const cu: any[] = await prisma.onlineProduct.groupBy({
        by: ['channelId'], where: { ...where, OR: [{ syncedAt: null }, { syncedAt: { lt: new Date(bayGio - DANH_MUC_CU_MS) } }] }, _count: { _all: true }, _max: { syncedAt: true },
    })
    const cua = (x: any[], id: string) => x.find(y => y.channelId === id)
    const ten = gian.filter(k => (cua(cu, k.id)?._count._all || 0) * 2 > (cua(tat, k.id)?._count._all || 0))
        .map(k => `«${k.name}» (${tenSan(k.platform)}) từ ${gioChu(cua(cu, k.id)._max.syncedAt) || 'chưa rõ lúc nào'}`)
    return ten.length ? `DANH MỤC HÀNG TRÊN GIAN ĐÃ CŨ: ${ten.join('; ')}. Giá, tồn, tin đăng trên sàn có thể đã khác — gọi sync_channel_orders cho gian đó trước khi đăng hàng, đổi giá hay trả lời khách về giá.` : null
}

const boDau = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase().trim()

/** Chọn MỘT gian theo tên / id / mã shop. Bỏ trống chỉ được khi có đúng một gian hợp lệ — không tự đoán gian. */
export async function chonKenh(prisma: any, kenh: unknown, o: { san?: string[]; viec?: string } = {}): Promise<KenhGon> {
    if (kenh !== null && typeof kenh === 'object') throw new ToolError('kenh là chữ: tên hoặc id của gian')
    const ds = await dsKenh(prisma, o.san)
    const sanChu = o.san?.map(tenSan).join(' / ') || 'bán hàng'
    if (!ds.length) throw new ToolError(`Cửa hàng chưa có gian ${sanChu} nào${o.viec ? ` để ${o.viec}` : ''}`)
    const ke = ds.map(k => `«${k.name}» (${tenSan(k.platform)})`).join(', ')
    const q = String(kenh ?? '').trim()
    if (!q) {
        if (ds.length === 1) return ds[0]!
        throw new ToolError(`Chưa chọn gian — truyền kenh. Các gian: ${ke}`)
    }
    const dung = ds.filter(k => k.id === q || k.shopId === q || boDau(k.name) === boDau(q))
    const trung = dung.length ? dung : ds.filter(k => boDau(k.name).includes(boDau(q)))
    if (trung.length === 1) return trung[0]!
    throw new ToolError(trung.length ? `"${q}" khớp ${trung.length} gian — ghi rõ hơn hoặc dùng id: ${trung.map(k => `${k.name} (${tenSan(k.platform)}) = ${k.id}`).join(', ')}` : `Không có gian "${q}". Các gian: ${ke}`)
}

// ─── Đơn ────────────────────────────────────────────────────────────────────────────────────────────────────────────

export const CHON_DON = {
    id: true, orderNumber: true, externalOrderId: true, channelId: true, channelName: true, platform: true, status: true, externalStatus: true,
    trackingNumber: true, shippingCarrier: true, shipByDate: true, isInstant: true, total: true, paymentStatus: true, stockDeducted: true,
    internalNote: true, createdAt: true, shippedAt: true,
    items: { select: { productName: true, sku: true, quantity: true, unitPrice: true, productId: true, product: { select: { sku: true, name: true, stock: true, baseUnit: true } } } },
} as const

/** Bỏ tiền tố sàn mà Kengi thêm vào mã đơn */
export const goTienTo = (s: unknown) => String(s ?? '').trim().replace(/^(SPE|TIK|LZD|LAZ|MII)-/i, '')

/** Tìm đơn theo id / mã đơn / mã đơn của sàn / mã vận đơn. Một mã trúng nhiều đơn (chung vận đơn) thì báo, không chọn bừa. */
export async function timDon(prisma: any, ma: string[]): Promise<{ don: any[]; khongThay: string[]; trungNhieu: string[] }> {
    const tran = [...new Set(ma.flatMap(m => [m, goTienTo(m), m.toUpperCase()]))]
    const ds: any[] = await prisma.onlineOrder.findMany({
        where: { OR: [{ id: { in: tran } }, { orderNumber: { in: tran } }, { externalOrderId: { in: tran } }, { trackingNumber: { in: tran } }] },
        select: CHON_DON, take: 500,
    })
    const don: any[] = [], khongThay: string[] = [], trungNhieu: string[] = []
    const daLay = new Set<string>()
    for (const m of ma) {
        const g = goTienTo(m).toUpperCase(), M = m.toUpperCase()
        const trung = ds.filter(o => o.id === m || String(o.orderNumber || '').toUpperCase() === M
            || goTienTo(o.externalOrderId).toUpperCase() === g || String(o.trackingNumber || '').toUpperCase() === M)
        if (!trung.length) khongThay.push(m)
        else if (trung.length > 1) trungNhieu.push(`${m} (${trung.map(o => o.orderNumber).join(', ')})`)
        else if (!daLay.has(trung[0].id)) { daLay.add(trung[0].id); don.push(trung[0]) }
    }
    return { don, khongThay, trungNhieu }
}

export type BuocDon = 'cho_xac_nhan' | 'cho_lay' | 'khach_xin_huy' | 'chua_tra_tien' | 'dang_giao' | 'da_giao' | 'da_huy' | 'khac'
export const TEN_BUOC: Record<BuocDon, string> = {
    cho_xac_nhan: 'chờ xác nhận (chuẩn bị hàng)', cho_lay: 'đã xác nhận, chờ đóng gói / ĐVVC lấy', khach_xin_huy: 'khách xin huỷ, chờ shop trả lời',
    chua_tra_tien: 'khách chưa thanh toán', dang_giao: 'đang giao', da_giao: 'đã giao', da_huy: 'đã huỷ / hoàn', khac: 'khác',
}
const BUOC: Record<string, BuocDon> = {
    READY_TO_SHIP: 'cho_xac_nhan', AWAITING_SHIPMENT: 'cho_xac_nhan', RETRY_SHIP: 'cho_xac_nhan', CONFIRMED: 'cho_xac_nhan', PENDING: 'cho_xac_nhan',
    PROCESSED: 'cho_lay', AWAITING_COLLECTION: 'cho_lay', PROCESSING: 'cho_lay',
    IN_CANCEL: 'khach_xin_huy', UNPAID: 'chua_tra_tien', ON_HOLD: 'chua_tra_tien',
    SHIPPED: 'dang_giao', SHIPPING: 'dang_giao', IN_TRANSIT: 'dang_giao', PARTIALLY_SHIPPING: 'dang_giao',
    TO_CONFIRM_RECEIVE: 'da_giao', DELIVERED: 'da_giao', COMPLETED: 'da_giao',
    CANCELLED: 'da_huy', TO_RETURN: 'da_huy', RETURNED: 'da_huy', REFUNDED: 'da_huy',
}
/** Trạng thái THẬT của sàn (externalStatus) đi trước, thiếu mới dùng trạng thái của Kengi — cùng cách với route đổi trạng thái */
export const trangThaiSan = (o: any) => String(o?.externalStatus || o?.status || '').toUpperCase()
/** Lazada dùng chữ khác nghĩa. ready_to_ship = đã đóng gói, chờ ĐVVC lấy (Shopee: chưa xác nhận). confirmed = Lazada VN để đơn đứng mãi ở đó cả khi
 *  đã giao xong (đo 22/08/2026) ⇒ theo trạng thái Kengi dò từ vận đơn; Kengi cũng chưa dò ra thì là "khác", đừng gọi là chờ xác nhận. */
const buocLazada = (san: string, cuaKengi: string): BuocDon | null =>
    san.startsWith('READY_TO_SHIP') ? 'cho_lay' : san !== 'CONFIRMED' ? null : cuaKengi === 'CONFIRMED' ? 'khac' : BUOC[cuaKengi] || 'khac'
export const buocCua = (o: any): BuocDon => {
    const cuaKengi = String(o?.status || '').toUpperCase(), san = trangThaiSan(o)
    // Đơn đã trả hàng: Kengi ghi 'returned' còn sàn vẫn để COMPLETED ⇒ lần này Kengi biết nhiều hơn
    if (cuaKengi === 'RETURNED') return 'da_huy'
    return (String(o?.platform || '').toLowerCase() === 'lazada' && buocLazada(san, cuaKengi)) || BUOC[san] || BUOC[cuaKengi] || 'khac'
}

/** Trạng thái đang chờ shop xác nhận / chuẩn bị hàng. CSDL có cả chữ thường (Lazada, đơn tay) ⇒ hỏi bằng caHoaThuong */
export const TT_CHO_XAC_NHAN = ['READY_TO_SHIP', 'RETRY_SHIP', 'AWAITING_SHIPMENT', 'CONFIRMED', 'PENDING']
export const caHoaThuong = (ds: string[]) => [...ds, ...ds.map(s => s.toLowerCase())]
const DE_LAU_MS = 3 * 86400_000, TRAN_CHO_XAC_NHAN = 1000
/** Đơn đang chờ shop xác nhận, và riêng đơn bị để lâu: quá hạn giao, hoặc sàn không cho biết hạn (TikTok, Lazada) mà đặt hơn 3 ngày.
 *  Số đếm theo hạn giao (lib/nhacDonSapTre) coi đơn trễ hơn 72 giờ là trạng thái cũ và không đếm Lazada ⇒ 29/12/2026 có đơn nằm im nhiều ngày mà
 *  tổng quan không nhắc. Bỏ MII (S-Retail xác nhận) và gian mất kết nối (trạng thái đứng im, có khi đã giao). */
export async function donChoXacNhan(prisma: any, kenh: KenhGon[], bayGio = Date.now()): Promise<{ tong: number; chamTran: boolean; deLau: any[] }> {
    const mat = kenh.filter(k => matKetNoi(k, bayGio)).map(k => k.id)
    const ds: any[] = await prisma.onlineOrder.findMany({
        where: {
            status: { in: caHoaThuong(TT_CHO_XAC_NHAN) }, shippedAt: null, createdAt: { gte: new Date(bayGio - 90 * 86400_000) },
            ...(mat.length ? { OR: [{ channelId: null }, { channelId: { notIn: mat } }] } : {}),
        },
        select: { orderNumber: true, channelId: true, channelName: true, platform: true, status: true, externalStatus: true, trackingNumber: true, shipByDate: true, createdAt: true },
        orderBy: { createdAt: 'asc' }, take: TRAN_CHO_XAC_NHAN + 1,
    })
    // Có mã vận đơn = đã xác nhận rồi mà trạng thái chưa kịp đổi; riêng RETRY_SHIP là sàn đòi hẹn lấy lại
    const cho = ds.slice(0, TRAN_CHO_XAC_NHAN).filter(o => String(o.platform || '').toLowerCase() !== 'mii' && buocCua(o) === 'cho_xac_nhan'
        && (!o.trackingNumber || trangThaiSan(o) === 'RETRY_SHIP'))
    const deLau = cho.filter(o => o.shipByDate ? new Date(o.shipByDate).getTime() < bayGio : bayGio - new Date(o.createdAt).getTime() > DE_LAU_MS)
    return { tong: cho.length, chamTran: ds.length > TRAN_CHO_XAC_NHAN, deLau }
}
export const keDonDeLau = (ds: any[], tran = 10): string[] => [
    ...ds.slice(0, tran).map(o => `${o.orderNumber} — ${tenSan(o.platform)}${o.channelName ? ` «${o.channelName}»` : ''}, ${o.shipByDate ? `hạn giao ${gioChu(o.shipByDate)}` : `đặt ${gioChu(o.createdAt)}`}`),
    ...(ds.length > tran ? [`… còn ${ds.length - tran} đơn nữa: list_orders_to_ship với buoc "cho_xac_nhan"`] : []),
]

/** Hàng của một đơn cho AI đọc. Tồn là số SỔ, không phải số đếm: sổ âm / thiếu thì nói ra đúng nghĩa, đừng để AI tưởng hết hàng mà giữ hay huỷ đơn
 *  của khách (29/12/2026: bản đầu ghi «thieuHang» cho cả mã sổ âm). */
export function hangCuaDon(o: any) {
    return (o.items || []).map((i: any) => {
        const ton = i.product ? Number(i.product.stock) : null
        return {
            ten: i.product?.name || i.productName, sku: i.product?.sku || i.sku || null, soLuong: i.quantity,
            tonKho: ton,
            // Đơn đã trừ kho rồi thì tồn hiện tại không còn nói gì về đơn này
            ...(ton !== null && !o.stockDeducted && ton < Number(i.quantity)
                ? { ghiChuTon: ton < 0 ? 'sổ kho âm (thường thiếu phiếu nhập) — chưa chắc hết hàng' : 'sổ kho không đủ — hỏi người kho' } : {}),
            // Đơn huỷ / xin huỷ thì Kengi không đi nối hàng nữa — trống không có nghĩa là mã chưa nối
            ...(i.product || ['da_huy', 'khach_xin_huy'].includes(buocCua(o)) ? {} : { ghiChu: 'chưa nối với hàng trong kho' }),
        }
    })
}

/** Sổ kho có nói đúng hàng thật không? Quá nhiều mặt hàng đang bán trên sàn mà sổ từ 0 trở xuống ⇒ sổ thiếu phiếu nhập, hoặc hàng nằm ở kho khác —
 *  khi đó mặt hàng còn dương cũng không tin được theo. Cả cửa hàng chung một sổ nên đo trên MỌI gian, bất kể đang đẩy mã nào: cầu dao của lõi đẩy
 *  tồn chỉ nhìn các mã trong lượt, đẩy từng nhóm nhỏ là lọt. Mượn kho mẹ thì số đẩy lấy bên đó, không đo ở đây. null = tin được. */
export async function soKhoChuaTin(prisma: any, moMe: (sp: any) => Promise<unknown> = moKhoMe): Promise<{ cau: string; canKiem: { sku: string; ten: string; tonKengi: number }[] } | null> {
    if (await moMe(prisma)) return null
    const hang = await hangKhoDangBan(prisma), het = hang.filter(p => !(Number(p.stock) > 0))
    if (het.length < 10 || het.length < hang.length * 0.3) return null
    return {
        cau: `${het.length}/${hang.length} mặt hàng đang bán trên sàn có tồn Kengi từ 0 trở xuống — sổ thiếu phiếu nhập, hoặc hàng nằm ở kho khác`,
        canKiem: het.sort((a, b) => a.stock - b.stock).map(p => ({ sku: p.sku, ten: String(p.name || '').slice(0, 60), tonKengi: Number(p.stock) || 0 })),
    }
}

// ─── Ảnh cho AI nhìn ────────────────────────────────────────────────────────────────────────────────────────────────

let hua: Promise<any> | null = null
const canvas = () => (hua ||= import('@napi-rs/canvas').then((m: any) => (m?.createCanvas ? m : m?.default)))

/** Thu nhỏ về JPEG, cạnh dài tối đa `canh` px. Ảnh không đọc được thì ném lỗi — không đưa ảnh hỏng cho AI. Ảnh rất lớn đi qua thuTruocNeuLon. */
export async function thuNhoAnh(buf: Buffer, canh = 1000, chatLuong = 78): Promise<{ b64: string; mime: string; rong: number; cao: number; buf: Buffer }> {
    const { createCanvas, loadImage } = await canvas()
    const img = await loadImage(await thuTruocNeuLon(buf, canh))
    const k = Math.min(1, canh / Math.max(img.width, img.height))
    const w = Math.max(1, Math.round(img.width * k)), h = Math.max(1, Math.round(img.height * k))
    const c = createCanvas(w, h)
    const g = c.getContext('2d')
    g.fillStyle = '#ffffff'
    g.fillRect(0, 0, w, h)
    g.drawImage(img, 0, 0, w, h)
    const ra: Buffer = await c.encode('jpeg', chatLuong)
    return { b64: ra.toString('base64'), mime: 'image/jpeg', rong: w, cao: h, buf: ra }
}

/** Tổng ảnh (chữ base64) trong một câu trả lời. Ứng dụng AI bỏ cả câu trả lời khi quá to ⇒ quá trần thì nén / thu nhỏ dần CẢ LOẠT cho đều,
 *  không bỏ ảnh nào. Áp ở bộ xử lý chung của cửa MCP nên công cụ mới cũng được che. */
export const TRAN_TONG_ANH = 800_000
export async function gonTongAnh<T extends { mime: string; b64: string }>(ds: T[]): Promise<T[]> {
    let ra = ds
    for (const [canh, chatLuong] of [[1280, 62], [1000, 60], [800, 58], [640, 55], [480, 50]] as const) {
        if (ra.reduce((s, a) => s + a.b64.length, 0) <= TRAN_TONG_ANH) break
        ra = []
        for (const a of ds) { const t = await thuNhoAnh(Buffer.from(a.b64, 'base64'), canh, chatLuong); ra.push({ ...a, mime: t.mime, b64: t.b64 }) }
    }
    return ra
}

// ─── Link tải phiếu giao ────────────────────────────────────────────────────────────────────────────────────────────

/* AI không in được: nó đưa người một LINK mở thẳng ra PDF để in. Vé là một dòng NHẬT KÝ HOẠT ĐỘNG của cửa hàng (ai tạo, lúc nào, những đơn
 * nào — chủ shop đọc được), link chỉ mang mã cửa hàng + mã dòng đó + chữ ký: khoảng 100 ký tự dù 2 hay 40 đơn. Bản đầu nhét cả danh sách
 * đơn vào link: 40 đơn là 1.900 ký tự, AI phải chép lại từng chữ cho người in, sai một chữ là hỏng. Sống 30 phút vì phiếu có tên + địa
 * chỉ khách; mở link thì máy chủ mới xin phiếu từ sàn, theo quyền HIỆN TẠI của người đã xin link. */
export const HAN_LINK_PHIEU_MS = 30 * 60_000
export const TRAN_PHIEU_MOT_LINK = 40
const VIEC_LINK_PHIEU = 'link_phieu_giao'

const kyPhieu = (than: string) => crypto.createHmac('sha256', `${process.env.JWT_SECRET || ''}:phieu-giao-ai`).update(than).digest().subarray(0, 16).toString('base64url')

export async function taoVePhieu(prisma: any, o: { user: AuthPayload; nguoiLam: string; ip?: string | null }, maDon: string[], bayGio = Date.now()): Promise<{ ma: string; het: number }> {
    if (!process.env.JWT_SECRET) throw new ToolError('Máy chủ chưa đặt khoá ký — không tạo được link')
    const id = `pg${crypto.randomBytes(9).toString('base64url')}`, cuaHang = String(o.user.storeCode || '')
    await prisma.auditLog.create({
        data: {
            id, userId: o.user.userId, userName: o.nguoiLam, action: VIEC_LINK_PHIEU, entity: 'orders', ipAddress: o.ip || null, createdAt: new Date(bayGio),
            details: `Tạo link in phiếu giao cho ${maDon.length} đơn (mở được trong 30 phút): ${maDon.join(', ')}`,
        },
    })
    // Mã cửa hàng lấy từ tên nên có thể có dấu / khoảng trắng ⇒ '~' + base64url
    const than = `${/^[A-Za-z0-9_-]+$/.test(cuaHang) ? cuaHang : `~${Buffer.from(cuaHang).toString('base64url')}`}.${id}`
    return { ma: `${than}.${kyPhieu(than)}`, het: bayGio + HAN_LINK_PHIEU_MS }
}

/** Chữ ký đúng mới trả mã cửa hàng + mã vé ⇒ link bịa không chạm tới CSDL */
export function docMaPhieu(ma: unknown): { cuaHang: string; ve: string } | null {
    const m = /^((~?[A-Za-z0-9_-]{1,300})\.(pg[A-Za-z0-9_-]{12}))\.([A-Za-z0-9_-]{22})$/.exec(String(ma ?? ''))
    if (!m || !process.env.JWT_SECRET) return null
    const dung = Buffer.from(kyPhieu(m[1]!)), co = Buffer.from(m[4]!)
    if (dung.length !== co.length || !crypto.timingSafeEqual(dung, co)) return null
    return { cuaHang: m[2]!.startsWith('~') ? Buffer.from(m[2]!.slice(1), 'base64url').toString('utf8') : m[2]!, ve: m[3]! }
}

export async function docVePhieu(prisma: any, ve: string, bayGio = Date.now()): Promise<{ userId: string; maDon: string[] } | { loi: string }> {
    const d = await prisma.auditLog.findUnique({ where: { id: ve }, select: { action: true, userId: true, details: true, createdAt: true } })
    const chu = String(d?.details || ''), maDon = chu.slice(chu.lastIndexOf(': ') + 2).split(', ').filter(Boolean)
    if (!d || d.action !== VIEC_LINK_PHIEU || !d.userId || !maDon.length) return { loi: 'Link không hợp lệ' }
    if (!(new Date(d.createdAt).getTime() + HAN_LINK_PHIEU_MS > bayGio)) return { loi: 'Link đã hết hạn (30 phút) — nhờ AI tạo link mới' }
    return { userId: String(d.userId), maDon }
}
