/* ═══════════════════════════════════════════════════════════════════════════════
 *  NGUỒN CỦA MỘT PHIẾU BÁN (Transaction) — 02/12/2026
 *
 *  Trang Giao dịch trộn phiếu từ nhiều nơi: bán tại quầy Kengi, bán trên xe, đồng bộ
 *  KiotViet, nhập từ sổ MISA, đơn sàn (Shopee / TikTok / Lazada / Shopee MII).
 *
 *  Phiếu ĐỒNG BỘ không được huỷ / thu nợ / trả hàng / cập nhật ở Kengi:
 *   - KiotViet: lượt đồng bộ sau kéo trạng thái + số đã thu về đúng KiotViet
 *     (services/kiotvietSync.ts, nhánh "HOÁ ĐƠN ĐÃ CÓ VẪN PHẢI CẬP NHẬT") ⇒ phiếu
 *     huỷ ở Kengi sống lại, tiền thu ở Kengi biến khỏi phiếu, còn bút toán / dòng
 *     thanh toán / dòng công nợ vẫn nằm đó ⇒ sổ lệch.
 *   - Sổ MISA: nhập lại ghi đè trạng thái + số đã thu y như vậy (routes/misa.ts).
 *   - Đơn sàn: khi sàn huỷ / hoàn tiền, máy tự hoàn kho + đảo sổ (services/
 *     onlineOrderReversal.ts, daoPhieuDonHoanTien.ts) — huỷ tay ở Giao dịch rồi
 *     máy đảo thêm lần nữa ⇒ cộng kho hai lần, đảo doanh thu hai lần.
 *
 *  Nhận diện bằng chính các dấu đang có trong dữ liệu (không thêm cột):
 *   - createdByName 'KiotViet Sync' (kiotvietSync.ts) — cùng dấu các bộ soát KiotViet
 *     đang dùng (routes/kiotviet.ts, admin.ts).
 *   - createdByName 'Sổ MISA' (routes/misa.ts).
 *   - số phiếu ONLINE-<SPE|TIK|LZD|MII>-… (orderSync.ts, miiShopee.ts) hoặc channel 'online'.
 *   - channel 'van' = bán trên xe (chuyến Bán hàng lưu động).
 * ═══════════════════════════════════════════════════════════════════════════════ */

export type NguonPhieu = 'quay' | 'xe' | 'kiotviet' | 'misa' | 'shopee' | 'tiktok' | 'lazada' | 'mii' | 'san'

export const TEN_NGUOI_TAO_KIOTVIET = 'KiotViet Sync'
export const TEN_NGUOI_TAO_MISA = 'Sổ MISA'

export const NHAN_NGUON: Record<NguonPhieu, string> = {
    quay: 'Tại quầy',
    xe: 'Bán trên xe',
    kiotviet: 'KiotViet',
    misa: 'Sổ MISA',
    shopee: 'Shopee',
    tiktok: 'TikTok',
    lazada: 'Lazada',
    mii: 'Shopee MII',
    san: 'Sàn khác',
}

export const MOI_NGUON: NguonPhieu[] = ['quay', 'xe', 'kiotviet', 'misa', 'shopee', 'tiktok', 'lazada', 'mii', 'san']

export interface PhieuDeNhan {
    receiptNumber?: string | null
    channel?: string | null
    createdByName?: string | null
}

/** Nguồn của một phiếu — hàm thuần, chỉ nhìn các trường đã có trên dòng. */
export function nguonCuaPhieu(t: PhieuDeNhan): NguonPhieu {
    const rn = String(t?.receiptNumber || '')
    if (/^ONLINE-MII-/.test(rn)) return 'mii'
    if (/^ONLINE-SPE-/.test(rn)) return 'shopee'
    if (/^ONLINE-TIK-/.test(rn)) return 'tiktok'
    if (/^ONLINE-LZD-/.test(rn)) return 'lazada'
    if (rn.startsWith('ONLINE-') || t?.channel === 'online') return 'san'
    if (t?.createdByName === TEN_NGUOI_TAO_KIOTVIET) return 'kiotviet'
    if (t?.createdByName === TEN_NGUOI_TAO_MISA) return 'misa'
    if (t?.channel === 'van') return 'xe'
    return 'quay'
}

export const laNguonSan = (n: NguonPhieu) => n === 'shopee' || n === 'tiktok' || n === 'lazada' || n === 'mii' || n === 'san'

/** Phiếu đồng bộ từ nơi khác — Kengi không được đổi tiền / kho / trạng thái của nó. */
export const laPhieuDongBo = (n: NguonPhieu) => n === 'kiotviet' || n === 'misa' || laNguonSan(n)

export type ViecTrenPhieu = 'huy' | 'thu_no' | 'tra_hang' | 'giam_gia' | 'cap_nhat' | 'chuyen_xe'

const TEN_VIEC: Record<ViecTrenPhieu, string> = {
    huy: 'huỷ',
    thu_no: 'thu nợ',
    tra_hang: 'trả hàng',
    giam_gia: 'giảm giá',
    cap_nhat: 'cập nhật',
    chuyen_xe: 'chuyển sang xe',
}

/** Câu báo vì sao không làm được việc này trên phiếu có nguồn `n` (null = làm được). */
export function lyDoChanTheoNguon(n: NguonPhieu, receiptNumber: string | null | undefined, viec: ViecTrenPhieu): string | null {
    if (!laPhieuDongBo(n)) return null
    const so = receiptNumber ? `Phiếu ${receiptNumber}` : 'Phiếu này'
    if (n === 'kiotviet') {
        return `${so} đồng bộ từ KiotViet — ${TEN_VIEC[viec]} trên KiotViet, Kengi tự cập nhật theo. Làm ở đây thì lượt đồng bộ sau sẽ lật lại và sổ sách lệch.`
    }
    if (n === 'misa') {
        return `${so} nhập từ sổ MISA — ${TEN_VIEC[viec]} bên MISA rồi nhập lại. Làm ở đây thì lần nhập sau sẽ ghi đè và sổ sách lệch.`
    }
    if (n === 'mii') {
        return `${so} là đơn Shopee MII — huỷ / trả theo tệp S-Retail, máy tự huỷ phiếu và hoàn kho khi tệp báo đơn huỷ. Xem ở Bán hàng online → Shopee MII.`
    }
    return `${so} là đơn ${NHAN_NGUON[n]} — huỷ / hoàn do sàn quyết. Khi sàn huỷ hoặc hoàn tiền, máy tự hoàn kho và đảo sổ đúng một lần. Xem đơn ở Bán hàng online.`
}

/** Câu báo vì sao không làm được việc này trên phiếu đồng bộ — chỉ nhìn các trường trên dòng (null = làm được). */
export function lyDoChanPhieuDongBo(t: PhieuDeNhan, viec: ViecTrenPhieu): string | null {
    return lyDoChanTheoNguon(nguonCuaPhieu(t), t?.receiptNumber, viec)
}

/**
 * Nguồn THẬT: như nguonCuaPhieu, soát thêm bảng nối KiotViet — phiếu nhập bằng bản đồng bộ cũ có thể mang tên người
 * tạo khác mà vẫn nằm trong KiotVietMap (entity 'invoice', localId = id phiếu). Đọc bảng nối hỏng ⇒ coi như không có
 * nối (giữ cách cũ), không chặn oan.
 */
export async function nguonThatCuaPhieu(prisma: any, t: PhieuDeNhan & { id?: string | null }): Promise<NguonPhieu> {
    const n = nguonCuaPhieu(t)
    if (laPhieuDongBo(n) || !t?.id) return n
    try {
        const noi = await prisma.kiotVietMap.findFirst({ where: { entity: 'invoice', localId: String(t.id) }, select: { id: true } })
        if (noi) return 'kiotviet'
    } catch { /* bảng nối chưa có ở cửa hàng chưa từng nối KiotViet */ }
    return n
}

/** Như nguonThatCuaPhieu cho cả trang: MỘT truy vấn bảng nối cho mọi phiếu trông như bán ở quầy / trên xe. */
export async function nguonThatCuaCacPhieu(prisma: any, ds: Array<PhieuDeNhan & { id: string }>): Promise<Map<string, NguonPhieu>> {
    const kq = new Map<string, NguonPhieu>()
    for (const t of ds) kq.set(t.id, nguonCuaPhieu(t))
    const canSoat = ds.filter(t => !laPhieuDongBo(kq.get(t.id)!)).map(t => String(t.id))
    if (!canSoat.length) return kq
    try {
        const noi: any[] = await prisma.kiotVietMap.findMany({ where: { entity: 'invoice', localId: { in: canSoat } }, select: { localId: true } })
        for (const r of noi || []) if (r?.localId) kq.set(String(r.localId), 'kiotviet')
    } catch { /* bảng nối chưa có */ }
    return kq
}

/** Như lyDoChanPhieuDongBo nhưng theo nguồn THẬT (soát cả bảng nối KiotViet). */
export async function lyDoChanPhieu(prisma: any, t: PhieuDeNhan & { id?: string | null }, viec: ViecTrenPhieu): Promise<string | null> {
    return lyDoChanTheoNguon(await nguonThatCuaPhieu(prisma, t), t?.receiptNumber, viec)
}

/** Những việc làm được trên phiếu theo nguồn + trạng thái — để giao diện chỉ hiện nút bấm được. */
export function viecDuocLam(
    t: PhieuDeNhan & { status?: string | null; returnedAt?: Date | string | null },
    nguonDaBiet?: NguonPhieu,
): Record<ViecTrenPhieu, boolean> {
    const n = nguonDaBiet ?? nguonCuaPhieu(t)
    const dongBo = laPhieuDongBo(n)
    const st = String(t?.status || '')
    const conHieuLuc = st === 'completed' || st === 'partial'
    return {
        huy: !dongBo && conHieuLuc && !t?.returnedAt,
        thu_no: !dongBo && st === 'partial',
        tra_hang: !dongBo && conHieuLuc,
        giam_gia: !dongBo && conHieuLuc,
        cap_nhat: !dongBo && conHieuLuc && !t?.returnedAt,
        chuyen_xe: n === 'quay' && conHieuLuc && !t?.returnedAt,
    }
}

/** 'YYYY-MM-DD' (hoặc chuỗi ngày giờ đầy đủ) → mốc theo GIỜ VN. Sai dạng ⇒ null. `cuoiNgay` ⇒ đầu ngày HÔM SAU (nửa mở). */
export function mocNgayVN(v: unknown, cuoiNgay = false): Date | null {
    const s = String(v ?? '').trim()
    if (!s) return null
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        const dau = new Date(`${s}T00:00:00+07:00`)
        if (isNaN(dau.getTime())) return null
        return cuoiNgay ? new Date(dau.getTime() + 86400_000) : dau
    }
    const d = new Date(s)
    return isNaN(d.getTime()) ? null : d
}

/** 'YYYY-MM-DD' của một thời điểm theo giờ VN. */
export const ngayVN = (d: Date): string => new Date(d.getTime() + 7 * 3600_000).toISOString().slice(0, 10)

/** 'HH:mm dd/MM/yyyy' theo giờ VN — máy chủ chạy UTC nên không dùng toLocaleString theo múi máy. */
export function gioVN(d: Date): string {
    const s = new Date(d.getTime() + 7 * 3600_000).toISOString()
    return `${s.slice(11, 16)} ${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`
}

const DAU_HUY = /\[Huỷ (\d{2}:\d{2} \d{2}\/\d{2}\/\d{4}) — ([^\]:]+?)(?:: ([^\]]*?))?(?: — ĐÃ xuất HĐĐT[^\]]*)?\]/g

/** Dấu huỷ MỚI NHẤT trên ghi chú phiếu `[Huỷ HH:mm dd/MM/yyyy — Tên: lý do]` (PUT /transactions/:id/void ghi). */
export function docDauHuy(notes: string | null | undefined): { luc: string; nguoi: string; lyDo: string } | null {
    const ds = [...String(notes || '').matchAll(DAU_HUY)]
    const m = ds[ds.length - 1]
    return m ? { luc: m[1], nguoi: m[2].trim(), lyDo: (m[3] || '').trim() } : null
}

/** Số phiếu MỚI khi phiếu bị huỷ vì "Cập nhật phiếu" (ghi chú `[Cập nhật] → <số mới>`, transactions.ts). Không có ⇒ null. */
export function soPhieuSuaThanh(notes: string | null | undefined): string | null {
    const ds = [...String(notes || '').matchAll(/\[Cập nhật\] → (\S+)/g)]
    return ds.length ? ds[ds.length - 1][1] : null
}

/**
 * Điều kiện Prisma lọc theo một hoặc nhiều nguồn (chuỗi 'quay,kiotviet'). Không nhận ra nguồn nào ⇒ null (không lọc).
 * ⚠ `createdByName` có NULL: `NOT {createdByName: x}` của Prisma loại luôn dòng NULL ⇒ phải OR với `null`.
 */
export function dieuKienNguon(chuoi: unknown): any | null {
    const ds = String(chuoi || '').split(',').map(s => s.trim()).filter(Boolean)
        .filter((s): s is NguonPhieu => (MOI_NGUON as string[]).includes(s))
    if (!ds.length) return null
    const khongPhaiTen = (ten: string) => ({ OR: [{ createdByName: null }, { createdByName: { not: ten } }] })
    const khongPhaiSan = { AND: [{ NOT: { receiptNumber: { startsWith: 'ONLINE-' } } }, { NOT: { channel: 'online' } }] }
    const mot = (n: NguonPhieu): any => {
        switch (n) {
            case 'shopee': return { receiptNumber: { startsWith: 'ONLINE-SPE-' } }
            case 'tiktok': return { receiptNumber: { startsWith: 'ONLINE-TIK-' } }
            case 'lazada': return { receiptNumber: { startsWith: 'ONLINE-LZD-' } }
            case 'mii': return { receiptNumber: { startsWith: 'ONLINE-MII-' } }
            case 'san': return {
                AND: [
                    { OR: [{ receiptNumber: { startsWith: 'ONLINE-' } }, { channel: 'online' }] },
                    ...['ONLINE-SPE-', 'ONLINE-TIK-', 'ONLINE-LZD-', 'ONLINE-MII-'].map(p => ({ NOT: { receiptNumber: { startsWith: p } } })),
                ],
            }
            case 'kiotviet': return { AND: [{ createdByName: TEN_NGUOI_TAO_KIOTVIET }, khongPhaiSan] }
            case 'misa': return { AND: [{ createdByName: TEN_NGUOI_TAO_MISA }, khongPhaiSan] }
            case 'xe': return { AND: [{ channel: 'van' }, khongPhaiSan, khongPhaiTen(TEN_NGUOI_TAO_KIOTVIET), khongPhaiTen(TEN_NGUOI_TAO_MISA)] }
            case 'quay': return {
                AND: [khongPhaiSan, { NOT: { channel: 'van' } }, khongPhaiTen(TEN_NGUOI_TAO_KIOTVIET), khongPhaiTen(TEN_NGUOI_TAO_MISA)],
            }
        }
    }
    return ds.length === 1 ? mot(ds[0]) : { OR: ds.map(mot) }
}
