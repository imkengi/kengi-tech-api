/**
 * KIỂM MÃ VẬN ĐƠN ĐÃ GÓI CHƯA — n8n đọc tin nhóm Zalo rồi hỏi Kengi (01/12/2026)
 *
 * Chủ shop: "t muốn dùng n8n check xem mvđ gửi vào nhóm trong zalo xem đã gói hay chưa".
 * Cách cũ (workflow n8n của chủ shop): lệnh «check <mã>» tìm VIDEO đóng hàng trên Drive theo tên file. Hai chỗ hụt:
 *   - video quá 45 ngày bị cron dọn vào thùng rác (driveVideoCleanup) ⇒ đơn ĐÃ gói vẫn báo "Chưa thấy đóng gói";
 *   - mỗi tin chỉ đọc MỘT mã (chữ thứ hai của tin).
 *
 * NGUỒN "ĐÃ GÓI" = bảng PackingLog. Trạm đóng gói kengi.vn/video-online (cả trạm #mii) ghi MỖI đơn quét để quay.
 *   - orderCode là MÃ VẬN ĐƠN NGUYÊN như trên tem (đo prod KENGISTORE 01/12/2026).
 *     87% mã của 30 ngày khớp OnlineOrder.trackingNumber; 0 mã khớp mã đơn. Phần lệch là đơn đầu tháng 11, đã bị dọn
 *     khỏi OnlineOrder.
 *   - Đơn ĐVVC đã lấy trong 7 ngày gần như đều có nhật ký: Shopee 569/571, TikTok 236/238, MII 62/63.
 *     ⇒ Không có nhật ký mà ĐVVC đã lấy hàng = hàng gói NGOÀI trạm. Nói đúng như vậy, KHÔNG kết luận "chưa gói".
 *
 * OnlineOrder chỉ để nói thêm: sàn, trạng thái, đơn đã huỷ. Nó cũng giúp nhận MÃ ĐƠN thay cho mã vận đơn.
 *
 * CHỈ ĐỌC: không ghi gì, không gửi Zalo. n8n tự gửi `traLoi` vào nhóm bằng node Zalo của nó.
 * Mã vận đơn thật KHÔNG được vào mã nguồn / ca kiểm (repo công khai) — ca kiểm dùng mã giả TEST….
 */

/** Một tin tối đa bao nhiêu mã — n8n chuyển nguyên tin, người dán cả trăm mã thì trả lời vừa một tin Zalo */
export const TOI_DA_MA = 50
/** Câu trả lời của chính máy mở đầu bằng chữ này — tin của máy quay lại (n8n nghe cả tin mình gửi) thì bỏ qua */
export const DAU_TRA_LOI = '📦 Kengi kiểm đóng gói'
/** Tin nhắc hạn giao (lib/nhacDonSapTre, n8n gửi theo lịch vào CÙNG nhóm) — cũng là tin của máy, đầy mã vận đơn ⇒ đừng kiểm */
export const DAU_NHAC_HAN_GIAO = '⏰ Kengi nhắc hạn giao'
/**
 * Độ dài tối đa của câu trả lời. Zalo không công bố trần cho tin của tài khoản cá nhân, và zca-js không tự chặn.
 * 50 mã mỗi mã một dòng đầy đủ là ~4.000 ký tự; nếu Zalo từ chối thì nhóm không nhận được gì cả.
 * Vì vậy giữ dưới 2.000: dài quá thì gộp dòng «đã gói» thành MỘT dòng chỉ ghi mã. Vẫn dài thì cắt và NÓI RÕ còn bao nhiêu
 * dòng. Dòng đầu luôn đếm ĐỦ mọi mã.
 */
export const TOI_DA_KY_TU = 1900

export type LoaiMa = 'manh' | 'yeu'
/** Một chuỗi trong tin trông giống mã. 'manh' = chắc là mã (luôn trả lời, kể cả "không thấy"); 'yeu' = chỉ báo khi
 *  CSDL có (mã GHN toàn chữ, dãy số dài…) — không thì "GIAOHANG" hay số CCCD cũng thành một dòng "không thấy mã". */
export interface UngVien { ma: string; loai: LoaiMa }

export type TrangThaiGoi =
    | 'da_goi'                 // có nhật ký đóng gói, đơn không huỷ
    | 'da_goi_don_huy'         // có nhật ký nhưng đơn ĐÃ HUỶ — gói rồi mà không được giao
    | 'chua_goi'               // có đơn, chưa có nhật ký, ĐVVC chưa lấy
    | 'da_lay_khong_nhat_ky'   // ĐVVC đã lấy mà không có nhật ký — gói ngoài trạm / không quay video
    | 'don_huy'                // đơn huỷ, chưa gói
    | 'khong_thay'             // không nhật ký, không đơn nào mang mã này

export interface LanDong { nguoiDong: string; luc: Date }
export interface DonGon {
    maDon: string
    san: string
    trangThai: string
    nhanTrangThai: string
    vanDon: string | null
    daLayLuc: Date | null
    /** Hạn bàn giao ĐVVC (Shopee ship_by_date) — có thì nói ở dòng "chưa gói" cho người đóng biết gấp hay không */
    hanGiao: Date | null
    huy: boolean
    daLay: boolean
}
export interface KetQuaMa {
    ma: string
    trangThai: TrangThaiGoi
    lanDong: LanDong[]
    don: DonGon | null
}

// ─── Tách mã khỏi tin ────────────────────────────────────────────────────────

const coSo = (s: string) => /\d/.test(s)
const demSo = (s: string) => (s.match(/\d/g) || []).length
const demChu = (s: string) => (s.match(/[A-Z]/g) || []).length

/**
 * Xếp loại MỘT chữ (đã bỏ dấu câu). null = không phải mã.
 *
 * Các khuôn mã vận đơn đo trên prod KENGISTORE 01/12/2026:
 *   - SPX: SPXVN + 11 số + 1 chữ;
 *   - GHN: 8 ký tự bắt đầu G, có mã TOÀN CHỮ;
 *   - TikTok: VN… 15 ký tự, hoặc 12 số;
 *   - Shopee loại khác: 24 ký tự (11 chữ + 12 số + 1 chữ).
 * Mã đơn: Shopee 6 số + 8 chữ-số, TikTok 18 số.
 */
export function xepLoaiChu(goc: string): LoaiMa | null {
    const u = goc.toUpperCase()
    if (!/^[A-Z0-9]{8,30}$/.test(u)) return null
    // Chữ HOA–thường lẫn lộn (id Drive, base64 trong link…) không phải mã in trên tem — chỉ coi là yếu
    const lanHoaThuong = /[a-z]/.test(goc) && /[A-Z]/.test(goc)
    if (!lanHoaThuong) {
        if (/^SPXVN\d{8,14}[A-Z]?$/.test(u)) return 'manh'
        if (/^VN[A-Z0-9]{8,20}$/.test(u) && demSo(u) >= 6) return 'manh'
        if (/^G[A-Z0-9]{7}$/.test(u) && coSo(u)) return 'manh'
        if (/^\d{6}[A-Z0-9]{8}$/.test(u) && /[A-Z]/.test(u.slice(6))) return 'manh'   // mã đơn Shopee
        if (u.length >= 10 && demChu(u) >= 2 && demSo(u) >= 6) return 'manh'
    }
    if (/^\d{12,20}$/.test(u)) return 'yeu'          // TikTok 12 số / mã đơn 18 số — nhưng cũng có thể là CCCD, số TK
    if (/^G[A-Z]{7}$/.test(u)) return 'yeu'          // GHN toàn chữ — cũng có thể là một chữ viết liền
    if (coSo(u) && /[A-Z]/.test(u)) return 'yeu'
    return null
}

/** Tách mọi chuỗi giống mã trong tin (giữ thứ tự, bỏ trùng). `conLai` = số mã vượt trần TOI_DA_MA. */
export function tachUngVien(noiDung: string, toiDa = TOI_DA_MA): { ds: UngVien[]; conLai: number } {
    const thay = new Map<string, UngVien>()
    for (const chu of String(noiDung || '').normalize('NFC').split(/[^A-Za-z0-9]+/)) {
        if (!chu) continue
        const loai = xepLoaiChu(chu)
        if (!loai) continue
        const ma = chu.toUpperCase()
        const cu = thay.get(ma)
        if (!cu) thay.set(ma, { ma, loai })
        else if (loai === 'manh') cu.loai = 'manh'
    }
    const tatCa = [...thay.values()]
    return { ds: tatCa.slice(0, toiDa), conLai: Math.max(0, tatCa.length - toiDa) }
}

// ─── Có nên trả lời tin này không ────────────────────────────────────────────

/**
 * Câu trả lời của chính máy, tin nhắc hạn giao, câu trả lời lệnh /tonkho (lib/tonKhoMii DAU_TON_KHO_MII — chép chữ ở đây
 * thay vì import để lõi này không kéo theo lõi tồn kho; check-ton-kho-mii soát hai chỗ còn khớp), hoặc của bot Drive cũ
 * ("Đã đóng gói DON_…" / "Chưa thấy đóng gói")
 */
export function laTinCuaMay(noiDung: string): boolean {
    const t = String(noiDung || '').trim()
    return t.startsWith(DAU_TRA_LOI) || t.startsWith(DAU_NHAC_HAN_GIAO) || t.normalize('NFC').startsWith('📦 Tồn kho'.normalize('NFC'))
        || /^(đã đóng gói|chưa thấy đóng gói)/i.test(t.normalize('NFC'))
}

/** Lệnh của nhánh khác trong workflow nhóm đóng gói (khiếu nại / link video / unbox / lệnh "/") — để nhánh đó lo */
export function laLenhKhac(noiDung: string): boolean {
    const t = String(noiDung || '').trim().normalize('NFC').toLowerCase()
    return /^(khieu\s*nai|khiếu\s*nại|link\b|unbox\b|\/)/.test(t)
}

/** Tin có HỎI chuyện đóng gói không: «check …», «kiểm …», «… gói chưa», «đóng chưa»… */
export function laCauHoiGoi(noiDung: string): boolean {
    const t = String(noiDung || '').normalize('NFC').toLowerCase()
    if (/(^|[^a-zà-ỹđ])(check|kiem|kiểm|ktra|kt)([^a-zà-ỹđ]|$)/.test(t)) return true
    return /(gói|goi|đóng|dong)\s*(hàng\s*|hang\s*)?(chưa|chua|rồi|roi|hay)/.test(t)
}

export type CheDo = 'tatCa' | 'check'

/**
 * Quyết định có kiểm tin này không — TRƯỚC khi đụng CSDL.
 *   'tatCa' (mặc định): mọi tin có mã (đúng lời chủ shop: mã vận đơn GỬI VÀO NHÓM là kiểm);
 *   'check'           : chỉ tin hỏi chuyện gói («check …», «… gói chưa») — dùng khi nhóm còn bàn chuyện khác về mã.
 * Mã yếu không quyết ở đây: chúng được tra CSDL rồi mới biết có phải mã không.
 */
export function quyetDinhKiem(noiDung: string, o: { cheDo?: CheDo } = {}): { kiem: boolean; lyDo: string | null } {
    const t = String(noiDung || '').trim()
    if (!t) return { kiem: false, lyDo: 'tin không có chữ' }
    if (laTinCuaMay(t)) return { kiem: false, lyDo: 'tin trả lời của máy' }
    if (laLenhKhac(t)) return { kiem: false, lyDo: 'lệnh của nhánh khác (khiếu nại / link / unbox / "/")' }
    if (o.cheDo === 'check' && !laCauHoiGoi(t)) return { kiem: false, lyDo: 'chế độ check: tin không hỏi chuyện đóng gói' }
    return { kiem: true, lyDo: null }
}

// ─── Trạng thái đơn ──────────────────────────────────────────────────────────

const TT_HUY = new Set(['CANCELLED', 'CANCELED', 'IN_CANCEL'])
const TT_DA_LAY = new Set(['SHIPPED', 'SHIPPING', 'IN_TRANSIT', 'TO_CONFIRM_RECEIVE', 'DELIVERED', 'COMPLETED', 'TO_RETURN', 'RETURNED'])
const NHAN_TT: Record<string, string> = {
    UNPAID: 'chờ xác nhận', PENDING: 'chờ xác nhận', ON_HOLD: 'chờ xác nhận',
    READY_TO_SHIP: 'chờ xử lý', AWAITING_SHIPMENT: 'chờ xử lý', CONFIRMED: 'chờ xử lý', PROCESSING: 'chờ xử lý',
    PROCESSED: 'chờ ĐVVC lấy', AWAITING_COLLECTION: 'chờ ĐVVC lấy', RETRY_SHIP: 'chờ ĐVVC lấy',
    SHIPPED: 'đang giao', SHIPPING: 'đang giao', IN_TRANSIT: 'đang giao',
    TO_CONFIRM_RECEIVE: 'đã giao', DELIVERED: 'đã giao', COMPLETED: 'hoàn thành',
    CANCELLED: 'đã huỷ', CANCELED: 'đã huỷ', IN_CANCEL: 'đang huỷ',
    TO_RETURN: 'trả hàng', RETURNED: 'trả hàng',
}
const TEN_SAN: Record<string, string> = { shopee: 'Shopee', tiktok: 'TikTok', mii: 'Shopee MII', lazada: 'Lazada' }

export function gonDon(o: any): DonGon {
    const tt = String(o?.status || '').trim()
    const TT = tt.toUpperCase()
    const daLayLuc = o?.shippedAt ? new Date(o.shippedAt) : null
    const hanGiao = o?.shipByDate ? new Date(o.shipByDate) : null
    return {
        maDon: String(o?.externalOrderId || o?.orderNumber || ''),
        san: TEN_SAN[String(o?.platform || '').toLowerCase()] || String(o?.channelName || o?.platform || 'đơn online'),
        trangThai: tt,
        nhanTrangThai: NHAN_TT[TT] || tt.toLowerCase() || 'không rõ',
        vanDon: o?.trackingNumber ? String(o.trackingNumber).toUpperCase() : null,
        daLayLuc: daLayLuc && !isNaN(daLayLuc.getTime()) ? daLayLuc : null,
        hanGiao: hanGiao && !isNaN(hanGiao.getTime()) ? hanGiao : null,
        huy: TT_HUY.has(TT),
        daLay: !!(daLayLuc && !isNaN(daLayLuc.getTime())) || TT_DA_LAY.has(TT),
    }
}

/** Xếp một mã — hàm THUẦN (bộ kiểm gọi thẳng) */
export function xepTrangThai(lanDong: LanDong[], don: DonGon | null): TrangThaiGoi {
    const daGoi = lanDong.length > 0
    if (daGoi) return don?.huy ? 'da_goi_don_huy' : 'da_goi'
    if (!don) return 'khong_thay'
    if (don.huy) return 'don_huy'
    if (don.daLay) return 'da_lay_khong_nhat_ky'
    return 'chua_goi'
}

// ─── Tra CSDL ────────────────────────────────────────────────────────────────

const khongDau = (ten: string) => !ten.includes('@')

/**
 * Tra từng mã: nhật ký đóng gói (PackingLog) + đơn (OnlineOrder theo mã vận đơn HOẶC mã đơn).
 * Ba câu tuần tự (pool prod 1 kết nối): đơn → nhật ký → tên người đóng. Mã yếu không có ở đâu cả ⇒ bỏ (không phải mã).
 */
export async function traMa(prisma: any, ds: UngVien[]): Promise<KetQuaMa[]> {
    if (!ds.length) return []
    const ma = ds.map(u => u.ma)
    const bang = (truong: string) => ma.map(m => ({ [truong]: { equals: m, mode: 'insensitive' } }))

    // 1. Đơn: theo mã vận đơn, mã đơn sàn, hoặc mã đơn Kengi (SPE-…)
    const donRows: any[] = await prisma.onlineOrder.findMany({
        where: { OR: [...bang('trackingNumber'), ...bang('externalOrderId'), ...bang('orderNumber')] },
        select: {
            orderNumber: true, externalOrderId: true, platform: true, channelName: true, status: true, trackingNumber: true,
            shippedAt: true, shipByDate: true, createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 300,
    })
    const donCuaMa = new Map<string, any>()
    for (const o of donRows) {   // createdAt giảm dần ⇒ đơn MỚI NHẤT thắng khi một mã khớp nhiều đơn
        for (const k of [o.trackingNumber, o.externalOrderId, o.orderNumber]) {
            const K = String(k || '').toUpperCase()
            if (K && ma.includes(K) && !donCuaMa.has(K)) donCuaMa.set(K, o)
        }
    }

    // 2. Nhật ký đóng gói: theo chính mã + mã vận đơn của đơn tra được (người gửi MÃ ĐƠN thay vì mã vận đơn)
    const vanDonCuaMa = new Map<string, Set<string>>()
    const tatCaVanDon = new Set<string>()
    for (const m of ma) {
        const s = new Set<string>([m])
        const vd = donCuaMa.get(m)?.trackingNumber
        if (vd) s.add(String(vd).toUpperCase())
        vanDonCuaMa.set(m, s)
        for (const x of s) tatCaVanDon.add(x)
    }
    const dongRows: any[] = await prisma.packingLog.findMany({
        where: { OR: [...tatCaVanDon].map(x => ({ orderCode: { equals: x, mode: 'insensitive' } })) },
        select: { orderCode: true, userId: true, userName: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
        take: 1000,
    })

    // 3. Tên người đóng: dòng trước 01/12/2026 lưu userName = EMAIL — KHÔNG được đưa email vào nhóm Zalo
    const ids = [...new Set(dongRows.map(r => String(r.userId || '')).filter(Boolean))]
    const ten = new Map<string, string>()
    if (ids.length) {
        const users: any[] = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, username: true } })
        for (const u of users) {
            // tài khoản tạo bằng email hay để name = email ⇒ lấy cái nào KHÔNG phải email
            const t = [u.name, u.username].map(x => String(x || '').trim()).find(x => x && khongDau(x))
            if (t) ten.set(u.id, t)
        }
    }
    const tenNguoi = (r: any) => ten.get(r.userId) || (r.userName && khongDau(String(r.userName)) ? String(r.userName).trim() : '') || 'nhân viên'

    const ketQua: KetQuaMa[] = []
    for (const u of ds) {
        const vd = vanDonCuaMa.get(u.ma)!
        const lanDong: LanDong[] = dongRows
            .filter(r => vd.has(String(r.orderCode || '').toUpperCase()))
            .map(r => ({ nguoiDong: tenNguoi(r), luc: new Date(r.createdAt) }))
        const o = donCuaMa.get(u.ma)
        const don = o ? gonDon(o) : null
        if (u.loai === 'yeu' && !lanDong.length && !don) continue
        ketQua.push({ ma: u.ma, trangThai: xepTrangThai(lanDong, don), lanDong, don })
    }
    return ketQua
}

// ─── Soạn câu trả lời ────────────────────────────────────────────────────────

const hai = (n: number) => String(n).padStart(2, '0')
/** Giờ VN "HH:mm dd/MM" — cộng tay 7 giờ, không phụ thuộc múi giờ của máy chạy */
export function gioVN(d: Date, bayGio = new Date()): string {
    const v = new Date(d.getTime() + 7 * 3600_000)
    const namNay = new Date(bayGio.getTime() + 7 * 3600_000).getUTCFullYear()
    const ngay = `${hai(v.getUTCDate())}/${hai(v.getUTCMonth() + 1)}${v.getUTCFullYear() !== namNay ? `/${v.getUTCFullYear()}` : ''}`
    return `${hai(v.getUTCHours())}:${hai(v.getUTCMinutes())} ${ngay}`
}

const THU_TU: Record<TrangThaiGoi, number> = { chua_goi: 0, da_goi_don_huy: 1, khong_thay: 2, don_huy: 3, da_lay_khong_nhat_ky: 4, da_goi: 5 }

export function dongTraLoi(k: KetQuaMa, bayGio = new Date()): string {
    const d = k.don
    const vanDonKhac = d?.vanDon && d.vanDon !== k.ma ? ` (vận đơn ${d.vanDon})` : ''
    const dau = `${k.ma}${vanDonKhac}`
    const sanTT = d ? `${d.san} · ${d.nhanTrangThai}` : ''
    const lan = k.lanDong
    const ai = lan.length ? `${lan[lan.length - 1].nguoiDong} · ${gioVN(lan[lan.length - 1].luc, bayGio)}` : ''
    const nhieuLan = lan.length > 1 ? ` · ⚠ đóng ${lan.length} lần (lần đầu ${lan[0].nguoiDong} ${gioVN(lan[0].luc, bayGio)})` : ''
    switch (k.trangThai) {
        case 'da_goi':
            return `✅ ${dau} — đã gói · ${ai}${nhieuLan}`
        case 'da_goi_don_huy':
            return `⚠️ ${dau} — ĐÃ GÓI nhưng đơn ĐÃ HUỶ${d?.daLay ? ' sau khi ĐVVC lấy, chờ hàng hoàn' : ' — giữ lại, đừng giao'} · ${ai}${nhieuLan}`
        case 'chua_goi':
            return `❌ ${dau} — CHƯA GÓI · ${sanTT}${d && !d.vanDon ? ' · chưa có mã vận đơn' : ''}`
                + `${d?.hanGiao ? ` · hạn giao ĐVVC ${gioVN(d.hanGiao, bayGio)}` : ''}`
        case 'da_lay_khong_nhat_ky':
            return `🚚 ${dau} — ĐVVC đã lấy${d?.daLayLuc ? ` lúc ${gioVN(d.daLayLuc, bayGio)}` : ''} nhưng không có nhật ký đóng gói (không quay video) · ${sanTT}`
        case 'don_huy':
            return `🚫 ${dau} — đơn đã huỷ${d?.daLay ? ' sau khi ĐVVC lấy' : ''}, chưa gói${d?.san ? ` · ${d.san}` : ''}`
        case 'khong_thay':
        default:
            return `❓ ${dau} — chưa thấy đóng gói, Kengi cũng chưa có đơn mang mã này (kiểm lại mã, hoặc đơn chưa về)`
    }
}

export interface TongKiem { daGoi: number; chuaGoi: number; daLayKhongNhatKy: number; donHuy: number; khongThay: number }

export function demTong(ds: KetQuaMa[]): TongKiem {
    const t: TongKiem = { daGoi: 0, chuaGoi: 0, daLayKhongNhatKy: 0, donHuy: 0, khongThay: 0 }
    for (const k of ds) {
        if (k.trangThai === 'da_goi' || k.trangThai === 'da_goi_don_huy') t.daGoi++
        else if (k.trangThai === 'chua_goi') t.chuaGoi++
        else if (k.trangThai === 'da_lay_khong_nhat_ky') t.daLayKhongNhatKy++
        else if (k.trangThai === 'don_huy') t.donHuy++
        else t.khongThay++
    }
    return t
}

/** Câu gửi vào nhóm: dòng đầu đếm, rồi từng mã — việc cần làm (chưa gói, gói mà đơn huỷ…) lên trước, đã gói xuống cuối */
export function soanTraLoi(ds: KetQuaMa[], conLai = 0, bayGio = new Date()): string {
    if (!ds.length) return ''
    const t = demTong(ds)
    const phan = [
        t.daGoi ? `${t.daGoi} đã gói` : '',
        t.chuaGoi ? `${t.chuaGoi} chưa gói` : '',
        t.daLayKhongNhatKy ? `${t.daLayKhongNhatKy} ĐVVC đã lấy (không nhật ký)` : '',
        t.donHuy ? `${t.donHuy} đơn huỷ` : '',
        t.khongThay ? `${t.khongThay} không thấy` : '',
    ].filter(Boolean)
    const dau = ds.length === 1 ? DAU_TRA_LOI : `${DAU_TRA_LOI} — ${ds.length} mã: ${phan.join(', ')}`
    const xep = ds
        .map((k, i) => ({ k, i }))
        .sort((a, b) => THU_TU[a.k.trangThai] - THU_TU[b.k.trangThai] || a.i - b.i)
        .map(x => x.k)
    const duoi = conLai > 0 ? [`… còn ${conLai} mã chưa kiểm — mỗi tin tối đa ${TOI_DA_MA} mã, gửi phần còn lại thành tin khác.`] : []
    const ghep = (dong: string[]) => [dau, ...dong, ...duoi].join('\n')

    const day = xep.map(k => dongTraLoi(k, bayGio))
    if (ghep(day).length <= TOI_DA_KY_TU) return ghep(day)

    // Dài quá ⇒ «đã gói» gộp MỘT dòng chỉ ghi mã; việc cần làm (chưa gói, huỷ…) vẫn giữ đủ chi tiết
    const daGoi = xep.filter(k => k.trangThai === 'da_goi')
    const gon = [
        ...xep.filter(k => k.trangThai !== 'da_goi').map(k => dongTraLoi(k, bayGio)),
        ...(daGoi.length ? [`✅ Đã gói ${daGoi.length} mã: ${daGoi.map(k => k.ma).join(', ')}`] : []),
    ]
    if (ghep(gon).length <= TOI_DA_KY_TU) return ghep(gon)

    // Vẫn dài (rất nhiều mã có vấn đề) ⇒ giữ các dòng đầu, nói RÕ còn bao nhiêu dòng — không cắt âm thầm
    const giu: string[] = []
    for (const d of gon) {
        const conSau = gon.length - giu.length - 1
        const baoCat = conSau > 0 ? [`… còn ${conSau} dòng chưa hiện (tin dài quá) — gửi ít mã hơn để xem đủ.`] : []
        if (ghep([...giu, d, ...baoCat]).length > TOI_DA_KY_TU) break
        giu.push(d)
    }
    const conDong = gon.length - giu.length
    return ghep(conDong > 0 ? [...giu, `… còn ${conDong} dòng chưa hiện (tin dài quá) — gửi ít mã hơn để xem đủ.`] : giu)
}

// ─── Một lượt trọn: tin vào → kết quả ────────────────────────────────────────

/**
 * Rút chữ của tin từ thân request: {noiDung} / {ma} / nguyên item của node Zalo trong n8n.
 *   n8n-nodes-social-zalo («Zalo Event Trigger»): item PHẲNG {threadId, type, data: {content, …}, isSelf}
 *   n8n-nodes-zalo-tools («Zalo Message Trigger»): item BỌC {message: {threadId, type, data: {content}}}
 * content là chuỗi với tin chữ; là object {title, description, href…} với tin link / ảnh có chú thích.
 * KHÔNG chặn theo isSelf: chủ shop có thể tự gõ mã từ chính tài khoản Zalo mà n8n nghe — vòng lặp tin của máy đã chặn
 * bằng dòng đầu DAU_TRA_LOI (laTinCuaMay).
 */
export function docThan(b: any): { noiDung: string } {
    let x: any = b && typeof b === 'object' ? b : { noiDung: b }
    if (x.message && typeof x.message === 'object' && !Array.isArray(x.message)) x = x.message
    let noiDung: any = x.noiDung ?? x.ma ?? x.data?.content ?? x.content ?? x.text ?? (typeof x.message === 'string' ? x.message : '')
    if (Array.isArray(noiDung)) noiDung = noiDung.join(' ')
    if (noiDung && typeof noiDung === 'object') {
        noiDung = [noiDung.title, noiDung.description, noiDung.msg, noiDung.text].filter(v => typeof v === 'string').join(' ')
    }
    return { noiDung: String(noiDung ?? '').slice(0, 5000) }
}

export interface KetQuaKiem {
    kiem: boolean
    lyDo: string | null
    soMa: number
    conLai: number
    tong: TongKiem
    ketQua: Array<Omit<KetQuaMa, 'lanDong'> & { lanDong: Array<{ nguoiDong: string; luc: string }> }>
    traLoi: string
}

export async function kiemTinNhan(prisma: any, than: any, o: { cheDo?: CheDo; bayGio?: Date } = {}): Promise<KetQuaKiem> {
    const { noiDung } = docThan(than)
    const rong: KetQuaKiem = { kiem: false, lyDo: null, soMa: 0, conLai: 0, tong: demTong([]), ketQua: [], traLoi: '' }
    const qd = quyetDinhKiem(noiDung, { cheDo: o.cheDo })
    if (!qd.kiem) return { ...rong, lyDo: qd.lyDo }
    const { ds, conLai } = tachUngVien(noiDung)
    if (!ds.length) return { ...rong, lyDo: 'tin không có mã vận đơn' }
    const ketQua = await traMa(prisma, ds)
    if (!ketQua.length) return { ...rong, lyDo: 'các chuỗi giống mã đều không có trên Kengi' }
    return {
        kiem: true,
        lyDo: null,
        soMa: ketQua.length,
        conLai,
        tong: demTong(ketQua),
        ketQua: ketQua.map(k => ({ ...k, lanDong: k.lanDong.map(l => ({ nguoiDong: l.nguoiDong, luc: l.luc.toISOString() })) })),
        traLoi: soanTraLoi(ketQua, conLai, o.bayGio),
    }
}
