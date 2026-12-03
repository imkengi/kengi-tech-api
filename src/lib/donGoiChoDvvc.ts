/**
 * GÕ TÊN ĐVVC ⇒ ĐƠN ĐÃ GÓI MÀ ĐVVC CHƯA LẤY — nhóm Zalo đóng gói (03/12/2026)
 *
 * Chủ shop: "trong phần zalo check đơn thì sửa lại bên đvvc chỉ cần gõ tên đvvc thì hiện đơn nào đã đóng gói mà chưa lấy".
 * Luồng y như bot kiểm mã (lib/kiemGoiVanDon): n8n chuyển tin nhóm vào POST /api/packing-logs/kiem-goi. Tin CHỈ là tên một
 * ĐVVC («spx», «GHN», «j&t», «viettel post», «check spx», «spx lấy chưa»…) ⇒ trả các đơn của ĐVVC đó đã quét gói ở trạm
 * (kengi.vn/video-online) mà ĐVVC chưa lấy. Tin khác đi tiếp đường kiểm mã như cũ.
 *
 * Đo prod KENGISTORE 03/12/2026 15:25 (chỉ đọc):
 *   - «ĐVVC chưa lấy» = shippedAt NULL + trạng thái chờ lấy (TT_TRUOC_LAY của lib/nhacDonSapTre). Đơn 30 ngày: 0 đơn lệch giữa
 *     hai dấu hiệu. shippedAt là lúc lấy THẬT: Shopee pickup_done_time, TikTok collection_time (không phải rts_time — xem
 *     services/platforms/tiktok.ts), MII giờ bàn giao trong tệp.
 *   - «Đã gói» = có PackingLog theo MÃ VẬN ĐƠN (lib/kiemGoiVanDon). Đơn chưa có vận đơn là chưa hẹn ĐVVC ⇒ không tính.
 *   - ĐVVC = nhãn thô shippingCarrier gom qua lib/dvvc, TRỪ một chỗ: Shopee ghi «Điểm nhận hàng» (11 đơn/30 ngày) và
 *     «Tủ nhận hàng - Viettel Smartbox» (2 đơn) cho đơn mang vận đơn SPXVN… — SPX tới lấy kiện đó, không phải Viettel ⇒ vận
 *     đơn SPXVN quyết trước nhãn. Mọi cặp nhãn ⇔ khuôn vận đơn khác đều khớp (SPXVN ⇔ SPX; 8 ký tự đầu G ⇔ GHN của Shopee/MII;
 *     VN… ⇔ GHN của TikTok; 12 số ⇔ J&T; 24 ký tự ⇔ VTP; 13 ký tự ⇔ VNP). Đơn có vận đơn nào cũng có nhãn.
 *   - MII ghi nhãn «Nhanh-SPX Express», «Nhanh-Giao Hàng Nhanh», «Hàng Cồng Kềnh-GHN - Hàng Cồng Kềnh» ⇒ lib/dvvc gom đúng.
 *     «ĐVVC đã lấy» của MII đọc từ TỆP S-Retail (cập nhật ~2 lần/ngày) ⇒ đơn MII có thể còn hiện dù ĐVVC đã lấy — câu trả lời
 *     NÓI RA, không im.
 *   - Gói rồi mà đơn huỷ, ĐVVC chưa lấy: SPX 33 đơn mọi lúc, 5 đơn gói trong 3 ngày ⇒ chỉ cảnh báo đơn GÓI trong 72 giờ (kiện
 *     có thể còn nằm chung đống chờ giao); cũ hơn thì thôi nhắc mãi.
 *   - Lúc đo: 3 đơn đã gói chờ lấy (đều gói < 6 giờ); SPX còn 60 đơn có vận đơn mà chưa gói.
 * CHỈ ĐỌC: không ghi gì, không gửi Zalo — khoá API chỉ-đọc được POST tuyến kiem-goi (phamViKhoaApi).
 * Mã thật KHÔNG vào mã nguồn / ca kiểm (repo công khai): ca kiểm dùng mã giả TEST….
 */
import { khoaNhomDVVC, tenNhomDVVC, khongDau } from './dvvc'
import { DAU_TRA_LOI, TOI_DA_KY_TU, gioVN, docThan, demTong, kiemTinNhan } from './kiemGoiVanDon'
import type { CheDo, KetQuaKiem } from './kiemGoiVanDon'
import { TT_TRUOC_LAY, khoangCach } from './nhacDonSapTre'

/** Hỏi CSDL theo cả chữ HOA lẫn chữ thường (đơn tay, Lazada ghi thường) — cùng cách lib/nhacDonSapTre */
const TT_CHO = [...TT_TRUOC_LAY, ...TT_TRUOC_LAY.map(s => s.toLowerCase())]
const TT_HUY = ['CANCELLED', 'CANCELED', 'IN_CANCEL']
const TT_HUY_HOI = [...TT_HUY, ...TT_HUY.map(s => s.toLowerCase())]
/** Đơn huỷ chỉ cảnh báo khi kiện GÓI trong chừng này giờ */
export const HUY_GOI_TRONG_GIO = 72
/**
 * Ứng viên đơn huỷ: đổi (updatedAt) trong 7 ngày. Đơn gói trong 72 giờ rồi mới huỷ thì updatedAt ≥ lúc gói; huỷ TRƯỚC rồi
 * mới gói thì phải là gói một đơn đã huỷ hơn 7 ngày — gần như không có. Lọc thật vẫn là lúc gói (HUY_GOI_TRONG_GIO).
 */
const HUY_DOI_TRONG_NGAY = 7
/** Trần đơn đọc mỗi lượt. Chạm trần thì NÓI RA trong tin, không cắt âm thầm. */
export const TRAN_DON = 2000
const LO = 200
const GIO = 3600_000
const TEN_SAN: Record<string, string> = { shopee: 'Shopee', tiktok: 'TikTok', mii: 'Shopee MII', lazada: 'Lazada' }

// ─── Nhận tên ĐVVC trong tin ─────────────────────────────────────────────────

/**
 * Tên người ta GÕ ⇒ khoá nhóm ĐVVC của lib/dvvc (khoá phải có trong bảng BANG ở đó — ca kiểm soát).
 * So NGUYÊN tin sau khi bỏ dấu, thường hoá, gộp khoảng trắng («J & T» ⇒ «j&t»); cho thêm MỘT chữ lệnh phía trước
 * («check spx», «kiểm ghn», «đơn spx») hoặc MỘT đuôi hỏi phía sau («spx lấy chưa»). Tin có chữ khác ⇒ KHÔNG phải lệnh này,
 * để «spx tới rồi nè» không bật cả danh sách vào nhóm.
 */
export const TEN_GO: Record<string, string[]> = {
    spx: ['spx', 'spx express', 'shopee express', 'shopee xpress', 'spx vn'],
    ghn: ['ghn', 'giao hang nhanh', 'ghn express'],
    ghtk: ['ghtk', 'giao hang tiet kiem'],
    jt: ['j&t', 'jt', 'jnt', 'j&t express', 'jt express'],
    vtp: ['vtp', 'viettel', 'viettel post', 'viettelpost', 'vietel post'],
    vnpost: ['vnp', 'vnpost', 'vn post', 'buu dien', 'vietnam post'],
    best: ['best', 'best express'],
    ninja: ['ninja', 'ninja van', 'ninjavan'],
    ahamove: ['ahamove'],
    grab: ['grab', 'grab express'],
    lex: ['lex', 'lazada express'],
}
const TEN_GO_NGUOC = new Map<string, string>(
    Object.entries(TEN_GO).flatMap(([khoa, ds]) => ds.map(t => [t, khoa] as [string, string])),
)
const CHU_LENH = /^(check|kiem tra|kiem|ktra|kt|xem|ds|danh sach|don)\s+/
const DUOI_HOI = /\s+(chua lay hang|lay hang chua|chua lay|lay chua|cho lay|da goi)$/

/** Tin chỉ là tên một ĐVVC ⇒ khoá nhóm ('spx', 'ghn'…); không phải ⇒ null. Hàm THUẦN, không đụng CSDL. */
export function nhanTenDVVC(noiDung: unknown): string | null {
    const tho = String(noiDung ?? '')
    if (!tho.trim() || tho.length > 60) return null
    const s = khongDau(tho.normalize('NFC'))
        .replace(/\s*&\s*/g, '&')
        .replace(/\s+/g, ' ')
        .replace(/^[^a-z0-9&]+|[^a-z0-9&]+$/g, '')
        .replace(CHU_LENH, '')
        .replace(DUOI_HOI, '')
    return TEN_GO_NGUOC.get(s) ?? null
}

/**
 * ĐVVC TỚI LẤY kiện này: vận đơn SPXVN… là SPX dù nhãn ghi «Điểm nhận hàng» / «Tủ nhận hàng - Viettel Smartbox»;
 * còn lại theo nhãn (lib/dvvc). Không đoán ĐVVC từ khuôn vận đơn nào khác — chỉ SPXVN là chắc chắn.
 */
export function khoaDvvcLayHang(vanDon: unknown, nhanTho: unknown): string {
    if (/^SPXVN/i.test(String(vanDon ?? '').trim())) return 'spx'
    return khoaNhomDVVC(nhanTho == null ? null : String(nhanTho))
}

// ─── Đọc CSDL ────────────────────────────────────────────────────────────────

export interface DonChoLay {
    vanDon: string
    maDon: string
    san: string
    /** nhãn ĐVVC thô của sàn */
    nhan: string
    trangThai: string
    huy: boolean
    hanGiao: Date | null
    /** lần gói SỚM nhất */
    goiLuc: Date
    nguoiGoi: string
    soLanGoi: number
}

export interface KetQuaChoDvvc {
    khoa: string
    ten: string
    /** đơn sống, đã gói, ĐVVC chưa lấy — lần gói sớm nhất trước */
    daGoi: DonChoLay[]
    /** đơn huỷ / đang huỷ mà đã gói trong HUY_GOI_TRONG_GIO giờ, ĐVVC chưa lấy */
    huyDaGoi: DonChoLay[]
    /** đơn sống đã có vận đơn (đã hẹn ĐVVC), ĐVVC chưa lấy, chưa quét gói */
    chuaGoi: number
    coMii: boolean
    chamTran: boolean
}

const tenKhongEmail = (x: unknown) => {
    const t = String(x ?? '').trim()
    return t && !t.includes('@') ? t : ''
}

/**
 * Bốn nhóm câu TUẦN TỰ (pool prod 1 kết nối): đơn chờ lấy → đơn huỷ 7 ngày → nhật ký gói theo vận đơn (lô 200) → tên người gói.
 * Lọc ĐVVC ở tầng ứng dụng: nhóm nhận theo chuỗi ĐÃ BỎ DẤU + vận đơn SPXVN, SQL không làm được mà không bật `unaccent`.
 * CHỈ ĐỌC.
 */
export async function docDonChoDvvc(prisma: any, khoa: string, o: { bayGio?: Date } = {}): Promise<KetQuaChoDvvc> {
    const bayGio = o.bayGio ?? new Date()
    const chon = {
        orderNumber: true, externalOrderId: true, platform: true, status: true,
        trackingNumber: true, shippingCarrier: true, shipByDate: true, createdAt: true,
    }
    const vd = (r: any) => String(r?.trackingNumber || '').trim().toUpperCase()
    const cuaDvvc = (r: any) => !!vd(r) && khoaDvvcLayHang(r.trackingNumber, r.shippingCarrier) === khoa

    // 1. Đơn chờ ĐVVC lấy, đã có vận đơn. Mới nhất trước để chạm trần thì bỏ đơn CŨ (thường là trạng thái cũ chưa cập nhật).
    const rows: any[] = await prisma.onlineOrder.findMany({
        where: { shippedAt: null, status: { in: TT_CHO }, trackingNumber: { not: null } },
        select: chon,
        orderBy: { createdAt: 'desc' },
        take: TRAN_DON + 1,
    })
    const chamTran = rows.length > TRAN_DON
    const cho: any[] = []
    const daThay = new Set<string>()
    for (const r of rows.slice(0, TRAN_DON)) {
        if (!cuaDvvc(r) || daThay.has(vd(r))) continue
        daThay.add(vd(r))
        cho.push(r)
    }

    // 2. Đơn huỷ mà ĐVVC chưa lấy, đổi trong 7 ngày. Vận đơn trùng một đơn còn sống ⇒ kiện là của đơn sống, đừng báo huỷ.
    const huyRows: any[] = await prisma.onlineOrder.findMany({
        where: {
            shippedAt: null, status: { in: TT_HUY_HOI }, trackingNumber: { not: null },
            updatedAt: { gte: new Date(bayGio.getTime() - HUY_DOI_TRONG_NGAY * 24 * GIO) },
        },
        select: chon,
        orderBy: { createdAt: 'desc' },
        take: TRAN_DON,
    })
    const huy: any[] = []
    for (const r of huyRows) {
        if (!cuaDvvc(r) || daThay.has(vd(r))) continue
        daThay.add(vd(r))
        huy.push(r)
    }

    // 3. Nhật ký gói theo vận đơn, không phân biệt hoa thường — giữ MỌI lần gói, lần sớm nhất trước
    const maVd = [...cho, ...huy].map(vd)
    const lanGoi = new Map<string, any[]>()
    for (let i = 0; i < maVd.length; i += LO) {
        const lo = maVd.slice(i, i + LO)
        const logs: any[] = await prisma.packingLog.findMany({
            where: { OR: lo.map(x => ({ orderCode: { equals: x, mode: 'insensitive' } })) },
            select: { orderCode: true, userId: true, userName: true, createdAt: true },
            orderBy: { createdAt: 'asc' },
        })
        for (const l of logs) {
            const k = String(l.orderCode || '').trim().toUpperCase()
            if (!k) continue
            const ds = lanGoi.get(k)
            if (ds) ds.push(l)
            else lanGoi.set(k, [l])
        }
    }

    // 4. Tên người gói: dòng trước 01/12/2026 lưu userName = EMAIL — KHÔNG đưa email vào nhóm Zalo (lib/kiemGoiVanDon)
    const ids = [...new Set([...lanGoi.values()].flat().map(l => String(l.userId || '')).filter(Boolean))]
    const ten = new Map<string, string>()
    if (ids.length) {
        const users: any[] = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, username: true } })
        for (const u of users) {
            const t = tenKhongEmail(u.name) || tenKhongEmail(u.username)
            if (t) ten.set(u.id, t)
        }
    }

    const gon = (r: any): DonChoLay | null => {
        const ls = lanGoi.get(vd(r))
        if (!ls?.length) return null
        const dau = ls[0]
        const han = r.shipByDate ? new Date(r.shipByDate) : null
        return {
            vanDon: vd(r),
            maDon: String(r.externalOrderId || r.orderNumber || ''),
            san: TEN_SAN[String(r.platform || '').toLowerCase()] || String(r.platform || 'đơn tay'),
            nhan: String(r.shippingCarrier || '').trim(),
            trangThai: String(r.status || ''),
            huy: TT_HUY.includes(String(r.status || '').toUpperCase()),
            hanGiao: han && !isNaN(han.getTime()) ? han : null,
            goiLuc: new Date(dau.createdAt),
            nguoiGoi: ten.get(String(dau.userId || '')) || tenKhongEmail(dau.userName) || 'nhân viên',
            soLanGoi: ls.length,
        }
    }
    const theoLucGoi = (a: DonChoLay, b: DonChoLay) => a.goiLuc.getTime() - b.goiLuc.getTime() || a.vanDon.localeCompare(b.vanDon)
    const daGoi = cho.map(gon).filter((d): d is DonChoLay => !!d).sort(theoLucGoi)
    const sanHuy = bayGio.getTime() - HUY_GOI_TRONG_GIO * GIO
    const huyDaGoi = huy.map(gon).filter((d): d is DonChoLay => !!d && d.goiLuc.getTime() >= sanHuy).sort(theoLucGoi)
    return {
        khoa,
        ten: tenNhomDVVC(khoa),
        daGoi,
        huyDaGoi,
        chuaGoi: cho.filter(r => !lanGoi.get(vd(r))?.length).length,
        coMii: [...daGoi, ...huyDaGoi].some(d => d.san === TEN_SAN.mii),
        chamTran,
    }
}

// ─── Soạn câu trả lời ────────────────────────────────────────────────────────

/** Ghép mã thành MỘT dòng; dài quá `toiDa` thì dừng và nói còn bao nhiêu mã — không cắt âm thầm */
function dongMa(nhan: string, ma: string[], toiDa: number): string {
    const giu: string[] = []
    for (const m of ma) {
        if ((giu.length ? giu.join(', ') + ', ' : '').length + m.length > toiDa) break
        giu.push(m)
    }
    const con = ma.length - giu.length
    return `${nhan}${giu.join(', ')}${con > 0 ? ` … (+${con} mã)` : ''}`
}

const BAO_CON = (n: number) => `… còn ${n} dòng chưa hiện (tin dài quá).`

/**
 * Câu gửi vào nhóm. Dòng đầu luôn đếm ĐỦ. Đơn HUỶ mà đã gói lên trước (kiện phải rút ra trước khi giao), rồi danh sách đã gói
 * chờ lấy (gói sớm nhất trước), rồi số đơn chưa gói và lời dặn MII. Dài quá TOI_DA_KY_TU thì gộp dần thành dòng chỉ ghi mã,
 * giữ chi tiết cho đơn cần chú ý (đóng nhiều lần, quá hạn giao); vẫn dài thì cắt từ dưới lên và NÓI RÕ còn bao nhiêu dòng.
 */
export function soanChoDvvc(kq: KetQuaChoDvvc, bayGio = new Date()): string {
    const n = kq.daGoi.length
    const dau = n
        ? `${DAU_TRA_LOI} — ${kq.ten}: ${n} đơn đã gói, ĐVVC chưa lấy`
        : `${DAU_TRA_LOI} — ${kq.ten}: không có đơn nào đã gói mà ĐVVC chưa lấy`
    const quaHan = (d: DonChoLay) => !!d.hanGiao && d.hanGiao.getTime() < bayGio.getTime()
    const canChuY = (d: DonChoLay) => d.soLanGoi > 1 || quaHan(d)
    const dongGoi = (d: DonChoLay) => `📦 ${d.vanDon} — ${d.san} · gói ${gioVN(d.goiLuc, bayGio)} · ${d.nguoiGoi}`
        + (d.soLanGoi > 1 ? ` · ⚠ đóng ${d.soLanGoi} lần` : '')
        + (quaHan(d) ? ` · ⚠ quá hạn giao (${khoangCach(d.hanGiao!, bayGio)})` : '')
    const dongHuy = (d: DonChoLay) => `🚫 ${d.vanDon} — ${d.san} · ${d.trangThai.toUpperCase() === 'IN_CANCEL' ? 'đang huỷ' : 'đã huỷ'}`
        + ` · gói ${gioVN(d.goiLuc, bayGio)} · ${d.nguoiGoi}`
    const dauHuy = kq.huyDaGoi.length
        ? [`⚠️ ${kq.huyDaGoi.length} đơn ĐÃ HUỶ mà đã gói (${HUY_GOI_TRONG_GIO} giờ qua) — rút ra, ĐỪNG giao:`]
        : []
    const duoi = [
        kq.chuaGoi ? `❌ Còn ${kq.chuaGoi} đơn ${kq.ten} đã có vận đơn mà CHƯA GÓI.` : '',
        kq.coMii ? 'ℹ️ Đơn Shopee MII: «ĐVVC đã lấy» theo tệp S-Retail (cập nhật khoảng 2 lần/ngày) nên có thể vẫn hiện ở đây dù ĐVVC đã lấy.' : '',
        kq.chamTran ? `… mỗi lượt đọc tối đa ${TRAN_DON} đơn chờ lấy — còn đơn chưa xét.` : '',
    ].filter(Boolean)
    const ghep = (giua: string[]) => [dau, ...giua, ...duoi].join('\n')

    // Mức 1: đủ chi tiết
    const huyDay = kq.huyDaGoi.length ? [...dauHuy, ...kq.huyDaGoi.map(dongHuy)] : []
    const muc1 = [...huyDay, ...kq.daGoi.map(dongGoi)]
    if (ghep(muc1).length <= TOI_DA_KY_TU) return ghep(muc1)

    // Mức 2: đơn huỷ vẫn đủ dòng; đã gói thì đơn cần chú ý giữ dòng, còn lại gộp MỘT dòng chỉ ghi mã
    const chuY = kq.daGoi.filter(canChuY)
    const thuong = kq.daGoi.filter(d => !canChuY(d))
    const gopThuong = (toiDa: number) => thuong.length
        ? [dongMa(`📦 ${thuong.length} mã${chuY.length ? ' khác' : ''}: `, thuong.map(d => d.vanDon), toiDa)]
        : []
    const muc2 = [...huyDay, ...chuY.map(dongGoi), ...gopThuong(1000)]
    if (ghep(muc2).length <= TOI_DA_KY_TU) return ghep(muc2)

    // Mức 3: gộp cả đơn huỷ lẫn mọi đơn đã gói thành dòng mã
    const muc3 = [
        ...(kq.huyDaGoi.length ? [...dauHuy, dongMa('🚫 ', kq.huyDaGoi.map(d => d.vanDon), 400)] : []),
        ...(n ? [dongMa(`📦 ${n} mã: `, kq.daGoi.map(d => d.vanDon), 900)] : []),
    ]
    if (ghep(muc3).length <= TOI_DA_KY_TU) return ghep(muc3)

    // Vẫn dài (lời dặn cuối quá dài?) — giữ từ trên xuống, nói rõ còn bao nhiêu dòng
    const tatCa = [...muc3, ...duoi]
    const giu: string[] = []
    for (const d of tatCa) {
        const conSau = tatCa.length - giu.length - 1
        if ([dau, ...giu, d, ...(conSau > 0 ? [BAO_CON(conSau)] : [])].join('\n').length > TOI_DA_KY_TU) break
        giu.push(d)
    }
    const con = tatCa.length - giu.length
    return [dau, ...giu, ...(con > 0 ? [BAO_CON(con)] : [])].join('\n')
}

// ─── Một cửa cho tuyến kiem-goi ──────────────────────────────────────────────

type DonChoLayJson = Omit<DonChoLay, 'goiLuc' | 'hanGiao'> & { goiLuc: string; hanGiao: string | null }

export interface KetQuaDvvc {
    khoa: string
    ten: string
    daGoi: number
    huyDaGoi: number
    chuaGoi: number
    chamTran: boolean
    ds: DonChoLayJson[]
    huy: DonChoLayJson[]
}

export type KetQuaKiemTin = KetQuaKiem & { dvvc?: KetQuaDvvc }

/**
 * Tin chỉ là tên ĐVVC ⇒ danh sách đã gói mà ĐVVC chưa lấy; tin khác ⇒ kiểm mã như cũ (lib/kiemGoiVanDon.kiemTinNhan).
 * Tên ĐVVC là lệnh rõ ràng ⇒ chạy cả ở chế độ «check». Câu trả lời mở đầu bằng DAU_TRA_LOI ⇒ quay lại máy là bị bỏ qua.
 */
export async function kiemTin(prisma: any, than: any, o: { cheDo?: CheDo; bayGio?: Date } = {}): Promise<KetQuaKiemTin> {
    const { noiDung } = docThan(than)
    const khoa = nhanTenDVVC(noiDung)
    if (!khoa) return kiemTinNhan(prisma, than, o)
    const bayGio = o.bayGio ?? new Date()
    const kq = await docDonChoDvvc(prisma, khoa, { bayGio })
    const json = (d: DonChoLay): DonChoLayJson => ({ ...d, goiLuc: d.goiLuc.toISOString(), hanGiao: d.hanGiao ? d.hanGiao.toISOString() : null })
    return {
        kiem: true,
        lyDo: null,
        soMa: 0,
        conLai: 0,
        tong: demTong([]),
        ketQua: [],
        traLoi: soanChoDvvc(kq, bayGio),
        dvvc: {
            khoa, ten: kq.ten,
            daGoi: kq.daGoi.length, huyDaGoi: kq.huyDaGoi.length, chuaGoi: kq.chuaGoi, chamTran: kq.chamTran,
            ds: kq.daGoi.map(json), huy: kq.huyDaGoi.map(json),
        },
    }
}
