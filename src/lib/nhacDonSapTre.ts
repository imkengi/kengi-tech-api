/**
 * NHẮC ĐƠN SẮP TRỄ HẠN GIAO — n8n gửi vào nhóm Zalo đóng gói theo lịch (02/12/2026)
 *
 * Chủ shop duyệt «làm 1 2 3» (mục 3a): nhắc trong nhóm Zalo đóng gói những đơn sắp tới / đã quá hạn bàn giao ĐVVC mà
 * chưa xong. Luồng: n8n (Schedule) gọi GET /api/packing-logs/sap-tre ⇒ `coViec` thì gửi `traLoi` vào nhóm bằng node
 * Zalo của nó. Máy KHÔNG tự gửi Zalo.
 *
 * Đo prod KENGISTORE 02/12/2026 (chỉ đọc):
 *   - Hạn bàn giao ĐVVC của Shopee (ship_by_date ⇒ OnlineOrder.shipByDate) gần như luôn là 23:59 giờ VN (~99% đơn 14 ngày),
 *     trung vị 27 giờ sau lúc đặt ⇒ "sắp trễ" = hạn trong HÔM NAY (giờ VN) + đơn đã quá hạn mà ĐVVC chưa lấy.
 *   - Đơn READY_TO_SHIP chưa có mã vận đơn (Shopee cấp vận đơn SAU bước "Chuẩn bị hàng") ⇒ chưa in tem, càng chưa gói qua
 *     trạm (PackingLog khoá theo MÃ VẬN ĐƠN — xem lib/kiemGoiVanDon). Nói đúng: "chưa chuẩn bị hàng", không phải "chưa gói".
 *   - TikTok / Lazada chưa lưu hạn giao ⇒ KHÔNG đoán hạn. TikTok chỉ được đếm để người đọc tự xem hạn trên sàn.
 *   - Quá hạn hơn 3 ngày mà vẫn "chờ lấy" thường là trạng thái cũ chưa cập nhật ⇒ chỉ đếm, không liệt kê.
 * CHỈ ĐỌC. Mã vận đơn / mã đơn thật KHÔNG vào mã nguồn / ca kiểm (repo công khai).
 */
import { DAU_NHAC_HAN_GIAO, TOI_DA_KY_TU, gioVN } from './kiemGoiVanDon'

export { DAU_NHAC_HAN_GIAO }

/** Đơn đã sẵn sàng / chờ gửi mà ĐVVC chưa lấy. So theo CHỮ HOA; câu hỏi CSDL gửi cả chữ thường (đơn tay, Lazada). */
export const TT_TRUOC_LAY = ['READY_TO_SHIP', 'PROCESSED', 'RETRY_SHIP', 'AWAITING_SHIPMENT', 'AWAITING_COLLECTION', 'CONFIRMED', 'PROCESSING']
const TT_HOI = [...TT_TRUOC_LAY, ...TT_TRUOC_LAY.map(s => s.toLowerCase())]
/** Quá hạn lâu hơn chừng này mà vẫn chưa lấy ⇒ chỉ đếm (thường là trạng thái cũ chưa cập nhật) */
export const QUA_HAN_TOI_DA_GIO = 72
/** Đơn quá hạn cũ chỉ đếm trong chừng này ngày — xa hơn là rác lịch sử, không còn ai làm gì được */
const QUA_HAN_CU_TOI_DA_NGAY = 30
/** Trần đơn đọc mỗi lượt. Chạm trần thì NÓI RA trong tin, không cắt âm thầm. */
export const TRAN_DON = 2000
/** gioToi tối đa — xin xa hơn thì cắt về đây */
export const GIO_TOI_TOI_DA = 48
const TIKTOK_CHO_GUI = ['AWAITING_SHIPMENT', 'awaiting_shipment']

const TEN_SAN: Record<string, string> = { shopee: 'Shopee', tiktok: 'TikTok', mii: 'Shopee MII', lazada: 'Lazada' }

export type NhomHan = 'qua_han' | 'sap_toi'
/** Việc còn lại của một đơn: chưa có vận đơn (chưa chuẩn bị hàng) / có vận đơn mà chưa gói / đã gói, chờ ĐVVC */
export type ViecCon = 'chua_vd' | 'chua_goi' | 'da_goi'

export interface DonNhac {
    maDon: string
    vanDon: string | null
    san: string
    kenh: string
    trangThai: string
    hanGiao: Date
    nhom: NhomHan
    viec: ViecCon
    daGoiLuc: Date | null
}

export interface TongNhac {
    quaHan: number
    quaHanChuaVd: number
    quaHanChuaGoi: number
    quaHanDaGoi: number
    sapToi: number
    sapToiChuaVd: number
    sapToiChuaGoi: number
    sapToiDaGoi: number
    /** quá hạn hơn QUA_HAN_TOI_DA_GIO mà vẫn chưa lấy — chỉ đếm */
    quaHanCu: number
    /** TikTok chờ gửi — Kengi chưa lưu hạn giao TikTok, chỉ đếm */
    tiktokChoGui: number
}

// ─── Hàm thuần ───────────────────────────────────────────────────────────────

const GIO = 3600_000

/** 23:59:59.999 giờ VN của NGÀY (giờ VN) chứa `bayGio` — cộng tay 7 giờ, không phụ thuộc múi giờ máy chạy */
export function cuoiNgayVN(bayGio: Date): Date {
    const v = new Date(bayGio.getTime() + 7 * GIO)
    return new Date(Date.UTC(v.getUTCFullYear(), v.getUTCMonth(), v.getUTCDate(), 23, 59, 59, 999) - 7 * GIO)
}

/** Mốc cuối của cửa sổ nhắc: hết hôm nay (giờ VN), hoặc xa hơn nếu xin thêm `gioToi` giờ (0–48) */
export function mocCuoi(bayGio: Date, gioToi: unknown = 0): Date {
    const g = Math.min(Math.max(0, Number(gioToi) || 0), GIO_TOI_TOI_DA)
    return new Date(Math.max(cuoiNgayVN(bayGio).getTime(), bayGio.getTime() + g * GIO))
}

export function xepViec(vanDon: string | null, daGoiLuc: Date | null): ViecCon {
    if (!vanDon) return 'chua_vd'
    return daGoiLuc ? 'da_goi' : 'chua_goi'
}

/** "trễ 5 giờ" / "còn 40 phút" / "trễ 2 ngày 3 giờ" */
export function khoangCach(hanGiao: Date, bayGio: Date): string {
    const phut = Math.round((hanGiao.getTime() - bayGio.getTime()) / 60_000)
    const a = Math.abs(phut)
    let chu: string
    if (a < 60) chu = `${a} phút`
    else if (a < 48 * 60) chu = `${Math.floor(a / 60)} giờ`
    else {
        const ngay = Math.floor(a / 1440), gio = Math.floor((a % 1440) / 60)
        chu = `${ngay} ngày${gio ? ` ${gio} giờ` : ''}`
    }
    return phut < 0 ? `trễ ${chu}` : `còn ${chu}`
}

/** Một dòng đơn từ CSDL ⇒ DonNhac. Không có hạn giao hợp lệ ⇒ null (không đoán hạn). */
export function gonDonNhac(o: any, daGoiLuc: Date | null, bayGio: Date): DonNhac | null {
    const han = o?.shipByDate ? new Date(o.shipByDate) : null
    if (!han || isNaN(han.getTime())) return null
    const vanDon = String(o?.trackingNumber || '').trim().toUpperCase() || null
    const goi = vanDon && daGoiLuc && !isNaN(daGoiLuc.getTime()) ? daGoiLuc : null
    return {
        maDon: String(o?.externalOrderId || o?.orderNumber || ''),
        vanDon,
        san: TEN_SAN[String(o?.platform || '').toLowerCase()] || String(o?.platform || 'đơn online'),
        kenh: String(o?.channelName || '').trim(),
        trangThai: String(o?.status || ''),
        hanGiao: han,
        nhom: han.getTime() < bayGio.getTime() ? 'qua_han' : 'sap_toi',
        viec: xepViec(vanDon, goi),
        daGoiLuc: goi,
    }
}

export function demNhac(ds: DonNhac[], them: { quaHanCu?: number; tiktokChoGui?: number } = {}): TongNhac {
    const t: TongNhac = {
        quaHan: 0, quaHanChuaVd: 0, quaHanChuaGoi: 0, quaHanDaGoi: 0,
        sapToi: 0, sapToiChuaVd: 0, sapToiChuaGoi: 0, sapToiDaGoi: 0,
        quaHanCu: Number(them.quaHanCu) || 0, tiktokChoGui: Number(them.tiktokChoGui) || 0,
    }
    for (const d of ds) {
        if (d.nhom === 'qua_han') {
            t.quaHan++
            if (d.viec === 'chua_vd') t.quaHanChuaVd++; else if (d.viec === 'chua_goi') t.quaHanChuaGoi++; else t.quaHanDaGoi++
        } else {
            t.sapToi++
            if (d.viec === 'chua_vd') t.sapToiChuaVd++; else if (d.viec === 'chua_goi') t.sapToiChuaGoi++; else t.sapToiDaGoi++
        }
    }
    return t
}

/**
 * Có việc để nhắc không: còn đơn QUÁ HẠN (kể cả đã gói — ĐVVC chưa tới lấy là việc của người gọi ĐVVC / mang ra bưu cục),
 * hoặc đơn sắp tới hạn còn chưa gói / chưa chuẩn bị hàng. Chỉ còn đơn đã gói chờ lấy ⇒ im (n8n không gửi gì).
 */
export function laCoViec(t: TongNhac): boolean {
    return t.quaHan > 0 || t.sapToiChuaVd + t.sapToiChuaGoi > 0
}

const BAO_CON = (n: number) => `… còn ${n} dòng chưa hiện (tin dài quá) — xem đủ ở kengi.vn → Đơn online.`

/** Ghép mã thành MỘT dòng, dài quá thì dừng và nói còn bao nhiêu mã */
function dongMa(nhan: string, ma: string[], toiDa = 900): string {
    const giu: string[] = []
    for (const m of ma) {
        if ((giu.join(', ') + ', ' + m).length > toiDa) break
        giu.push(m)
    }
    const con = ma.length - giu.length
    return `${nhan}${giu.join(', ')}${con > 0 ? ` … (+${con} mã)` : ''}`
}

/**
 * Câu gửi vào nhóm. Dòng đầu + các dòng đếm luôn ĐỦ; liệt kê đơn quá hạn trước (đã xếp theo hạn tăng dần), rồi đơn có vận
 * đơn mà chưa gói; đơn chưa có vận đơn chỉ đếm theo gian (người gói chưa làm gì được với chúng). Dài quá TOI_DA_KY_TU thì
 * gộp dòng "chưa gói" thành một dòng mã; vẫn dài thì cắt từ dưới lên và NÓI RÕ còn bao nhiêu dòng.
 */
export function soanNhac(ds: DonNhac[], tong: TongNhac, o: { bayGio: Date; moc: Date; chamTran?: boolean }): string {
    const { bayGio, moc } = o
    const dau = `${DAU_NHAC_HAN_GIAO} — ${gioVN(bayGio, bayGio)}`
    const tenKenh = (d: DonNhac) => (d.kenh && d.kenh !== d.san ? `${d.san} · ${d.kenh}` : d.san)
    const dongDon = (d: DonNhac) => {
        const ma = d.vanDon || `đơn ${d.maDon}`
        const viec = d.viec === 'chua_vd' ? 'CHƯA chuẩn bị hàng (chưa có vận đơn)'
            : d.viec === 'chua_goi' ? 'CHƯA GÓI'
                : `đã gói ${gioVN(d.daGoiLuc!, bayGio)}, ĐVVC chưa lấy`
        return `${d.viec === 'da_goi' ? '📦' : '❌'} ${ma} — ${tenKenh(d)} · ${khoangCach(d.hanGiao, bayGio)} · ${viec}`
    }
    const demTheoKenh = (x: DonNhac[]) => {
        const m = new Map<string, number>()
        for (const d of x) { const k = d.kenh || d.san; m.set(k, (m.get(k) || 0) + 1) }
        return [...m].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(' · ')
    }

    const quaHan = ds.filter(d => d.nhom === 'qua_han')
    const sapToi = ds.filter(d => d.nhom === 'sap_toi')
    const sapChuaGoi = sapToi.filter(d => d.viec === 'chua_goi')
    const sapChuaVd = sapToi.filter(d => d.viec === 'chua_vd')
    const chuaXong = sapChuaGoi.length + sapChuaVd.length

    const phanQuaHan = quaHan.length ? [`⚠️ QUÁ HẠN giao ĐVVC mà chưa lấy: ${quaHan.length} đơn`, ...quaHan.map(dongDon)] : []
    const dauSapToi = chuaXong ? [`🕐 Hạn tới ${gioVN(moc, bayGio)}: ${chuaXong} đơn chưa xong`] : []
    const chuaGoiDay = sapChuaGoi.map(dongDon)
    const chuaGoiGon = sapChuaGoi.length ? [dongMa(`❌ Chưa gói ${sapChuaGoi.length} mã: `, sapChuaGoi.map(d => d.vanDon || d.maDon))] : []
    const chuaVd = sapChuaVd.length ? [`📝 ${sapChuaVd.length} đơn chưa chuẩn bị hàng (chưa có vận đơn): ${demTheoKenh(sapChuaVd)}`] : []
    const daGoi = tong.sapToiDaGoi ? [`✅ ${tong.sapToiDaGoi} đơn đã gói, chờ ĐVVC lấy`] : []
    const duoi = [
        tong.quaHanCu ? `(+ ${tong.quaHanCu} đơn quá hạn hơn ${QUA_HAN_TOI_DA_GIO / 24} ngày vẫn ghi "chờ lấy" — thường là trạng thái cũ, kiểm lại trên sàn)` : '',
        tong.tiktokChoGui ? `TikTok: ${tong.tiktokChoGui} đơn chờ gửi — Kengi chưa có hạn giao của TikTok, xem hạn trên TikTok Seller Center.` : '',
        o.chamTran ? `… mỗi lượt đọc tối đa ${TRAN_DON} đơn — còn đơn chưa xét.` : '',
    ].filter(Boolean)

    const ghep = (dong: string[]) => [dau, ...dong].join('\n')
    const day = [...phanQuaHan, ...dauSapToi, ...chuaGoiDay, ...chuaVd, ...daGoi, ...duoi]
    if (ghep(day).length <= TOI_DA_KY_TU) return ghep(day)
    const gon = [...phanQuaHan, ...dauSapToi, ...chuaGoiGon, ...chuaVd, ...daGoi, ...duoi]
    if (ghep(gon).length <= TOI_DA_KY_TU) return ghep(gon)
    // Vẫn dài (rất nhiều đơn quá hạn): giữ từ trên xuống, nói rõ còn bao nhiêu dòng — không cắt âm thầm
    const giu: string[] = []
    for (const d of gon) {
        const conSau = gon.length - giu.length - 1
        if (ghep([...giu, d, ...(conSau > 0 ? [BAO_CON(conSau)] : [])]).length > TOI_DA_KY_TU) break
        giu.push(d)
    }
    const con = gon.length - giu.length
    return ghep(con > 0 ? [...giu, BAO_CON(con)] : giu)
}

// ─── Đọc CSDL ────────────────────────────────────────────────────────────────

export interface KetQuaNhac {
    coViec: boolean
    traLoi: string
    bayGio: string
    /** mốc cuối của cửa sổ "sắp tới hạn" */
    moc: string
    chamTran: boolean
    tong: TongNhac
    ds: Array<Omit<DonNhac, 'hanGiao' | 'daGoiLuc'> & { hanGiao: string; daGoiLuc: string | null }>
}

/**
 * Đọc đơn cần nhắc. Bốn câu TUẦN TỰ (pool prod 1 kết nối): đơn trong cửa sổ → đếm quá hạn cũ → đếm TikTok chờ gửi →
 * nhật ký đóng gói theo mã vận đơn. CHỈ ĐỌC.
 */
export async function docDonSapTre(prisma: any, o: { bayGio?: Date; gioToi?: unknown } = {}): Promise<KetQuaNhac> {
    const bayGio = o.bayGio ?? new Date()
    const moc = mocCuoi(bayGio, o.gioToi)
    const sanQuaHan = new Date(bayGio.getTime() - QUA_HAN_TOI_DA_GIO * GIO)

    const rows: any[] = await prisma.onlineOrder.findMany({
        where: { shippedAt: null, status: { in: TT_HOI }, shipByDate: { gte: sanQuaHan, lte: moc } },
        select: {
            orderNumber: true, externalOrderId: true, platform: true, channelName: true, status: true,
            trackingNumber: true, shipByDate: true,
        },
        orderBy: { shipByDate: 'asc' },
        take: TRAN_DON + 1,
    })
    const chamTran = rows.length > TRAN_DON
    const don = rows.slice(0, TRAN_DON)

    const quaHanCu: number = await prisma.onlineOrder.count({
        where: {
            shippedAt: null, status: { in: TT_HOI },
            shipByDate: { gte: new Date(bayGio.getTime() - QUA_HAN_CU_TOI_DA_NGAY * 24 * GIO), lt: sanQuaHan },
        },
    })
    const tiktokChoGui: number = await prisma.onlineOrder.count({
        where: {
            platform: 'tiktok', shippedAt: null, status: { in: TIKTOK_CHO_GUI }, shipByDate: null,
            createdAt: { gte: new Date(bayGio.getTime() - 7 * 24 * GIO) },
        },
    })

    // Nhật ký đóng gói: PackingLog.orderCode = MÃ VẬN ĐƠN nguyên trên tem (lib/kiemGoiVanDon). Lần gói SỚM nhất thắng.
    const vanDon = [...new Set(don.map(r => String(r.trackingNumber || '').trim().toUpperCase()).filter(Boolean))]
    const goiLuc = new Map<string, Date>()
    for (let i = 0; i < vanDon.length; i += 200) {
        const lo = vanDon.slice(i, i + 200)
        const logs: any[] = await prisma.packingLog.findMany({
            where: { OR: lo.map(x => ({ orderCode: { equals: x, mode: 'insensitive' } })) },
            select: { orderCode: true, createdAt: true },
            orderBy: { createdAt: 'asc' },
        })
        for (const l of logs) {
            const k = String(l.orderCode || '').trim().toUpperCase()
            if (k && !goiLuc.has(k)) goiLuc.set(k, new Date(l.createdAt))
        }
    }

    const ds = don
        .map(r => gonDonNhac(r, goiLuc.get(String(r.trackingNumber || '').trim().toUpperCase()) ?? null, bayGio))
        .filter((d): d is DonNhac => !!d)
    const tong = demNhac(ds, { quaHanCu, tiktokChoGui })
    const coViec = laCoViec(tong)
    return {
        coViec,
        traLoi: coViec ? soanNhac(ds, tong, { bayGio, moc, chamTran }) : '',
        bayGio: bayGio.toISOString(),
        moc: moc.toISOString(),
        chamTran,
        tong,
        ds: ds.map(d => ({ ...d, hanGiao: d.hanGiao.toISOString(), daGoiLuc: d.daGoiLuc ? d.daGoiLuc.toISOString() : null })),
    }
}
