/**
 * ═══════════════════════════════════════════════════════════════════════════════
 *  DUNG LƯỢNG GOOGLE DRIVE CỦA CỬA HÀNG (05/12/2026)
 *
 *  Chủ shop gửi ảnh Media › Tự động: «Máy dựng tạm dừng … Google từ chối mở phiên tải lên (HTTP 403) …
 *  The user's Drive storage quota has been exceeded». Drive nối bằng TÀI KHOẢN CHỦ SHOP (lib/driveOAuth) và là chỗ
 *  chứa CHUNG của video đóng hàng (trạm quay) và video Media (máy dựng) — đầy thì cả hai cùng tắc. Đo 05/12: từ 08:08
 *  ngày 04/12 máy dựng hỏng 27 lượt liền, lượt nào cũng dựng XONG cả video (AI soát + giọng + mã hoá) rồi mới hỏng
 *  ở bước mở phiên tải lên.
 *
 *  Ở đây:
 *   · docDungLuongDrive — đọc hạn mức (about.get storageQuota: MỘT lời gọi rẻ), đệm theo cửa hàng.
 *   · laLoiDriveDay / cauDriveDay — nhận ra lỗi «hết dung lượng» của Google và nói cho chủ shop PHẢI LÀM GÌ
 *     (bản cũ ở trạm quay bảo «kết nối lại Drive» — sai hướng, kết nối lại không thêm được byte nào).
 *   · kiemDriveChoMayDung — máy dựng xin việc mà Drive đã đầy ⇒ khỏi giao việc (lib/videoTuDong nhanViec).
 *   · phanTichDriveKengi — Kengi đang để gì trong Drive (video đóng hàng sống / bản trùng / thùng rác, video Media).
 *
 *  Ranh giới: CHỈ ĐỌC. Xoá hẳn / dọn thùng rác là việc CỦA CHỦ SHOP — cron dọn video cũ cố ý chỉ cho vào thùng rác
 *  (Drive giữ 30 ngày, rác VẪN tính dung lượng), máy không tự xoá hẳn thay chủ shop.
 *  Đọc hỏng ≠ đầy: không đọc được thì trả `docDuoc:false` và KHÔNG chặn gì ([[khong-buoc-toi-oan]]).
 * ═══════════════════════════════════════════════════════════════════════════════
 */

/** Còn dưới mức này coi như đầy: một video Media 10–30MB, một video đóng hàng ~30MB — chừa đủ vài tệp. */
export const CON_TOI_THIEU = 300 * 1024 * 1024
/** Từ mức này báo «sắp đầy» (chuông một lần mỗi ngày). */
export const NGUONG_SAP_DAY = 95
const DEM_MS = 5 * 60_000
/** Đang đầy thì hỏi lại sớm hơn — chủ shop dọn xong là máy chạy lại ngay, khỏi chờ đủ 5 phút. */
const DEM_DAY_MS = 2 * 60_000

export type DungLuongDrive =
    | {
        docDuoc: true
        nguon: 'chu-shop' | 'service-account'
        email: string | null
        /** byte; null = tài khoản không giới hạn (Google không trả `limit`) */
        gioiHan: number | null
        /** tổng đã dùng trên MỌI dịch vụ của tài khoản (Drive + Gmail + Google Ảnh) */
        daDung: number
        /** tệp trong Drive (Google tính cả thùng rác) */
        trongDrive: number
        /** tệp đang nằm trong thùng rác Drive — vẫn tính dung lượng tới khi bị xoá hẳn */
        thungRac: number
        conTrong: number | null
        phanTram: number | null
        day: boolean
        sapDay: boolean
        docLuc: string
    }
    | { docDuoc: false; lyDo: string; docLuc: string }

export type KetNoiDrive = { drive: any; nguon: 'chu-shop' | 'service-account'; email?: string }
type Dem = { luc: number; kq: DungLuongDrive }

/** Đệm theo client cửa hàng (getStorePrisma giữ một client mỗi schema) — bị đẩy khỏi bộ nhớ thì đọc lại, không sao. */
const DEM = new WeakMap<object, Dem>()

const so = (x: unknown): number | null => {
    if (x == null || x === '') return null
    const n = Number(x)
    return Number.isFinite(n) && n >= 0 ? n : null
}

/** Dựng kết quả từ `storageQuota` của Drive API (số dạng chuỗi int64). Thuần — bộ kiểm gọi thẳng. */
export function tuStorageQuota(q: any, ketNoi: { nguon: 'chu-shop' | 'service-account'; email?: string | null }, now = Date.now()): DungLuongDrive {
    const gioiHan = so(q?.limit)
    const daDung = so(q?.usage) ?? 0
    const conTrong = gioiHan != null ? Math.max(0, gioiHan - daDung) : null
    const phanTram = gioiHan ? Math.min(100, Math.round((daDung / gioiHan) * 1000) / 10) : null
    return {
        docDuoc: true,
        nguon: ketNoi.nguon,
        email: ketNoi.email || null,
        gioiHan,
        daDung,
        trongDrive: so(q?.usageInDrive) ?? 0,
        thungRac: so(q?.usageInDriveTrash) ?? 0,
        conTrong,
        phanTram,
        day: conTrong != null && conTrong < CON_TOI_THIEU,
        sapDay: phanTram != null && phanTram >= NGUONG_SAP_DAY,
        docLuc: new Date(now).toISOString(),
    }
}

/**
 * Đọc hạn mức Drive của cửa hàng (tài khoản chủ shop đã kết nối; chưa kết nối thì là service account — SA không có
 * dung lượng riêng nên con số chỉ để tham khảo). `ketNoi` để bộ kiểm cắm Drive giả.
 */
export async function docDungLuongDrive(
    storePrisma: any,
    o: { lamMoi?: boolean; now?: number; ketNoi?: () => Promise<KetNoiDrive> } = {},
): Promise<DungLuongDrive> {
    const now = o.now ?? Date.now()
    const dem = storePrisma && typeof storePrisma === 'object' ? DEM.get(storePrisma) : undefined
    if (dem && !o.lamMoi) {
        const tuoi = now - dem.luc
        const han = dem.kq.docDuoc && dem.kq.day ? DEM_DAY_MS : DEM_MS
        if (tuoi >= 0 && tuoi < han) return dem.kq
    }
    let kq: DungLuongDrive
    try {
        const kn = o.ketNoi ? await o.ketNoi() : await (await import('./driveOAuth')).getStoreDriveWriter(storePrisma)
        const r = await kn.drive.about.get({ fields: 'storageQuota' }, { timeout: 20_000 })
        kq = tuStorageQuota(r?.data?.storageQuota, kn, now)
    } catch (e: any) {
        kq = { docDuoc: false, lyDo: moTaLoiGoogle(e), docLuc: new Date(now).toISOString() }
    }
    if (storePrisma && typeof storePrisma === 'object') DEM.set(storePrisma, { luc: now, kq })
    return kq
}

/**
 * Vừa thấy Google từ chối vì hết dung lượng (máy dựng / trạm quay báo) ⇒ ghi nhận NGAY vào đệm để lượt xin việc sau
 * khỏi giao việc, kể cả khi lượt đọc hạn mức (đọc TRƯỚC khi gọi hàm này, để lấy số mới) còn bảo «còn chỗ»: Google từ
 * chối là chắc chắn, số hạn mức thì có thể trễ. Trả bản ghi đã gộp để route trả luôn cho trình duyệt.
 */
export function danhDauDriveDay(storePrisma: any, now = Date.now()): DungLuongDrive {
    const cu = storePrisma && typeof storePrisma === 'object' ? DEM.get(storePrisma)?.kq : undefined
    const kq: DungLuongDrive = cu?.docDuoc
        ? { ...cu, day: true, sapDay: true, docLuc: new Date(now).toISOString() }
        : {
            docDuoc: true, nguon: 'chu-shop', email: null, gioiHan: null, daDung: 0, trongDrive: 0, thungRac: 0,
            conTrong: 0, phanTram: null, day: true, sapDay: true, docLuc: new Date(now).toISOString(),
        }
    if (storePrisma && typeof storePrisma === 'object') DEM.set(storePrisma, { luc: now, kq })
    return kq
}

/** Bộ kiểm dọn đệm giữa các ca. */
export function _xoaDemDungLuong(storePrisma: any): void {
    if (storePrisma && typeof storePrisma === 'object') DEM.delete(storePrisma)
}

/** Lỗi «hết dung lượng» của Google Drive (mở phiên tải lên / gửi khối / tạo tệp). Nhận chuỗi, Error, hay JSON lỗi. */
export function laLoiDriveDay(x: unknown): boolean {
    let s = ''
    if (typeof x === 'string') s = x
    else if (x && typeof x === 'object') {
        const e: any = x
        s = [e.message, e.code, e.reason, e?.errors?.[0]?.reason, e?.response?.data?.error?.message,
            ...(e?.response?.data?.error?.errors || []).map((r: any) => r?.reason)].filter(Boolean).join(' ')
        if (!s) { try { s = JSON.stringify(x) } catch { s = '' } }
    } else s = String(x ?? '')
    return /storageQuotaExceeded|storage quota has been exceeded|DRIVE_DAY|Drive[^.]{0,40}hết dung lượng/i.test(s)
}

/** Số byte ra chữ cho chủ shop: «1.995 GB», «850 MB». */
export function chuDungLuong(b: number | null | undefined): string {
    if (b == null || !Number.isFinite(b)) return '—'
    const GB = 1024 ** 3, MB = 1024 ** 2
    if (b >= 100 * GB) return `${Math.round(b / GB).toLocaleString('vi-VN')} GB`
    if (b >= GB) return `${(Math.round((b / GB) * 10) / 10).toLocaleString('vi-VN')} GB`
    return `${Math.max(0, Math.round(b / MB)).toLocaleString('vi-VN')} MB`
}

/**
 * Đầy KIỂU NÀO — quyết định phải bảo chủ shop làm gì. Đo 05/12/2026: tài khoản bị Google tính hạn mức gói miễn phí (15 GB) mà
 * đang chứa gấp hàng chục lần, thùng rác chỉ là một phần ⇒ câu cũ «dọn thùng rác là có chỗ ngay» nói SAI (dọn xong vẫn vượt xa).
 *  · 'ha-han-muc'    — đang chứa vượt hạn mức hơn 20%: tải lên bình thường không thể vượt hạn mức (Google chặn ngay ở mức đó)
 *                      ⇒ hạn mức đã bị HẠ: gói Google One hết hạn / gia hạn hỏng thanh toán / hạ gói. Việc cần làm: gia hạn gói.
 *  · 'don-thung-rac' — thùng rác đủ nhả về dưới hạn mức (kèm 300 MB đệm): dọn thùng rác là xong.
 *  · 'can-them'      — thùng rác không đủ: mua thêm dung lượng, hoặc dọn rác + xoá bớt.
 * `canNha` = số byte phải nhả để tải lại được. Không có số / không giới hạn ⇒ null.
 */
export function kieuDriveDay(q: DungLuongDrive | null | undefined): { kieu: 'ha-han-muc' | 'don-thung-rac' | 'can-them'; canNha: number } | null {
    if (!q || !q.docDuoc || q.gioiHan == null) return null
    const canNha = Math.max(0, q.daDung - q.gioiHan + CON_TOI_THIEU)
    if (q.daDung > q.gioiHan * 1.2) return { kieu: 'ha-han-muc', canNha }
    if (q.thungRac > 0 && q.thungRac >= canNha) return { kieu: 'don-thung-rac', canNha }
    return { kieu: 'can-them', canNha }
}

/**
 * Câu cho chủ shop khi Drive đầy — nói PHẢI LÀM GÌ, theo kieuDriveDay. Có số đo thì kèm số (đã dùng / giới hạn, thùng rác
 * giữ bao nhiêu); chỉ bảo «dọn thùng rác là có chỗ» khi thùng rác ĐỦ nhả.
 */
export function cauDriveDay(q?: DungLuongDrive | null): string {
    const dau = 'Google Drive của cửa hàng đã hết dung lượng — Google không nhận thêm video'
    const tk = q?.docDuoc && q.nguon === 'chu-shop' && q.email ? ` (tài khoản ${q.email})` : ''
    const k = kieuDriveDay(q)
    if (!q || !q.docDuoc || !k) {
        return `${dau}${tk}. Dọn thùng rác Drive hoặc mua thêm dung lượng Google One; còn chỗ là máy tự chạy lại.`
    }
    const GB = 1024 ** 3
    if (k.kieu === 'ha-han-muc') {
        return `${dau}${tk}. Google đang tính tài khoản này ở mức ${chuDungLuong(q.gioiHan)} nhưng nó đang chứa ${chuDungLuong(q.daDung)} — `
            + `gói dung lượng trả phí (Google One) có vẻ đã hết hạn hoặc bị hạ. Vào one.google.com bằng tài khoản đó để gia hạn gói `
            + `(lớn hơn ${chuDungLuong(q.daDung)}); gia hạn xong là máy tự chạy lại. `
            + `Chỉ dọn thùng rác${q.thungRac >= GB ? ` (${chuDungLuong(q.thungRac)})` : ''} thì không đủ.`
    }
    const dung = `Đã dùng ${chuDungLuong(q.daDung)} / ${chuDungLuong(q.gioiHan)}`
    if (k.kieu === 'don-thung-rac') {
        return `${dau}${tk}. ${dung}, thùng rác Drive đang giữ ${chuDungLuong(q.thungRac)} — vào drive.google.com → Thùng rác → `
            + `«Dọn sạch thùng rác» là có chỗ ngay. Hoặc mua thêm dung lượng Google One; còn chỗ là máy tự chạy lại.`
    }
    const rac = q.thungRac >= GB ? `, thùng rác Drive giữ ${chuDungLuong(q.thungRac)}` : ''
    const viec = 'mua thêm dung lượng Google One, hoặc dọn thùng rác và xoá bớt tệp không cần; còn chỗ là máy tự chạy lại.'
    return `${dau}${tk}. ${dung}${rac}. ${k.canNha >= GB ? `Cần nhả ít nhất ${chuDungLuong(k.canNha)}: ${viec}` : viec[0]!.toUpperCase() + viec.slice(1)}`
}

/**
 * Máy dựng xin việc: Drive đã đầy thì trả câu báo (KHÔNG giao việc — dựng xong cũng không tải lên được). Không đọc được
 * hạn mức ⇒ null (không chặn: đọc hỏng ≠ đầy).
 */
export async function kiemDriveChoMayDung(storePrisma: any, o: { now?: number; ketNoi?: () => Promise<KetNoiDrive> } = {}): Promise<{ day: true; cau: string; dungLuong: DungLuongDrive } | null> {
    const q = await docDungLuongDrive(storePrisma, o).catch(() => null)
    if (!q || !q.docDuoc || !q.day) return null
    return { day: true, cau: cauDriveDay(q), dungLuong: q }
}

/** Lỗi Google ra một dòng ngắn (không kèm token / URL phiên). */
export function moTaLoiGoogle(e: any): string {
    const g = e?.response?.data?.error
    const s = String(g?.message || e?.message || e || 'lỗi không rõ')
    return s.replace(/https?:\/\/\S+/g, '<url>').slice(0, 200)
}

/** Che email khi in ra log / trả cho trang admin: «n***@gmail.com». */
export function cheEmail(e: string | null | undefined): string | null {
    if (!e) return null
    const [ten, mien] = String(e).split('@')
    return `${(ten || '').slice(0, 1)}***${mien ? '@' + mien : ''}`
}

/* ─── PHÂN TÍCH: KENGI ĐANG ĐỂ GÌ TRONG DRIVE ─────────────────────────────────────────────────────────────── */

export type NhomDungLuong = { soTep: number; bytes: number }
export type PhanTichDrive = {
    thuMuc: number
    dongHang: { song: NhomDungLuong; trung: NhomDungLuong; thungRac: NhomDungLuong; theoTuoi: Record<string, NhomDungLuong>; moiNhat: string | null }
    media: { song: NhomDungLuong; thungRac: NhomDungLuong }
    khac: { song: NhomDungLuong; thungRac: NhomDungLuong }
    nguoiSoHuu: { email: string | null; soTep: number; bytes: number }[]
    ms: number
    biCatTran: boolean
}

const TEN_DONG_HANG = /^(DON|HOAN)_/i
const MOC_TUOI: [string, number][] = [['0-7', 7], ['8-30', 30], ['31-45', 45], ['>45', Infinity]]

const them = (n: NhomDungLuong, b: number) => { n.soTep++; n.bytes += b }
const rong = (): NhomDungLuong => ({ soTep: 0, bytes: 0 })

/**
 * Thuần: phân loại danh sách tệp (sống + trong thùng rác) của cây thư mục video. `mediaIds` = fileId Drive của các
 * video Media (SanMedia.nguonId) — biết đích danh, khỏi đoán theo tên.
 */
export function phanLoaiTep(
    tep: { id: string; name?: string | null; size?: string | number | null; createdTime?: string | null; trashed?: boolean | null; ownerEmail?: string | null }[],
    mediaIds: Set<string>,
    now = Date.now(),
): Omit<PhanTichDrive, 'thuMuc' | 'ms' | 'biCatTran'> {
    const dongHang = { song: rong(), trung: rong(), thungRac: rong(), theoTuoi: Object.fromEntries(MOC_TUOI.map(([k]) => [k, rong()])) as Record<string, NhomDungLuong>, moiNhat: null as string | null }
    const media = { song: rong(), thungRac: rong() }
    const khac = { song: rong(), thungRac: rong() }
    const chu = new Map<string, { soTep: number; bytes: number }>()
    const daThay = new Set<string>()
    // cũ trước ⇒ bản đầu tiên của một tên là bản giữ, bản sau là bản trùng
    const xep = [...tep].sort((a, b) => String(a.createdTime || '').localeCompare(String(b.createdTime || '')))
    for (const f of xep) {
        const b = Number(f.size) || 0
        const ten = String(f.name || '')
        const k = String(f.ownerEmail || '')
        const c = chu.get(k) || { soTep: 0, bytes: 0 }
        c.soTep++; c.bytes += b; chu.set(k, c)
        if (mediaIds.has(f.id)) { them(f.trashed ? media.thungRac : media.song, b); continue }
        if (!TEN_DONG_HANG.test(ten)) { them(f.trashed ? khac.thungRac : khac.song, b); continue }
        if (f.trashed) { them(dongHang.thungRac, b); continue }
        them(dongHang.song, b)
        if (daThay.has(ten)) them(dongHang.trung, b)
        daThay.add(ten)
        const t = Date.parse(String(f.createdTime || ''))
        if (Number.isFinite(t)) {
            const tuoi = (now - t) / 86400_000
            const moc = MOC_TUOI.find(([, max]) => tuoi <= max)!
            them(dongHang.theoTuoi[moc[0]], b)
            if (!dongHang.moiNhat || String(f.createdTime) > dongHang.moiNhat) dongHang.moiNhat = String(f.createdTime)
        }
    }
    const nguoiSoHuu = [...chu.entries()].map(([email, v]) => ({ email: email || null, ...v })).sort((a, b) => b.bytes - a.bytes)
    return { dongHang, media, khac, nguoiSoHuu }
}

const DEM_PHAN_TICH = new WeakMap<object, { luc: number; kq?: PhanTichDrive | { loi: string }; dang?: Promise<PhanTichDrive | { loi: string }> }>()
const PHAN_TICH_MS = 30 * 60_000

/** phanTichDriveKengi có đệm 30 phút + gộp lượt gọi trùng (trang mở hai tab không liệt kê Drive hai lần). */
export async function phanTichDriveCoDem(storePrisma: any, o: { lamMoi?: boolean } = {}): Promise<(PhanTichDrive | { loi: string }) & { docLuc: string }> {
    const now = Date.now()
    const dem = DEM_PHAN_TICH.get(storePrisma)
    if (dem?.dang) { const kq = await dem.dang; return { ...kq, docLuc: new Date(dem.luc).toISOString() } }
    if (dem?.kq && !o.lamMoi && now - dem.luc < PHAN_TICH_MS && !('loi' in dem.kq)) return { ...dem.kq, docLuc: new Date(dem.luc).toISOString() }
    const dang = phanTichDriveKengi(storePrisma).catch((e: any) => ({ loi: moTaLoiGoogle(e) }))
    DEM_PHAN_TICH.set(storePrisma, { luc: now, dang })
    const kq = await dang
    DEM_PHAN_TICH.set(storePrisma, { luc: now, kq })
    return { ...kq, docLuc: new Date(now).toISOString() }
}

/* ─── CHUÔNG «DRIVE SẮP ĐẦY / ĐÃ ĐẦY» (nhịp ngoài /api/cron/tick, mỗi giờ) ─────────────────────────────────
 * Đầy là tắc CẢ trạm quay video đóng hàng lẫn máy dựng — không nói thì chủ shop chỉ thấy khi đi tìm video khiếu nại.
 * Chỉ cửa hàng đã kết nối Drive bằng tài khoản chủ shop (SA không có dung lượng riêng). Một tin mỗi mức mỗi ngày. */
export async function nhipBaoDriveDay(now = Date.now()): Promise<string> {
    const { registryPrisma, getStorePrisma, giuClient } = await import('./prisma')
    const { baoChuong } = await import('./henGioDangVideo')
    const ngay = new Date(now + 7 * 3600_000).toISOString().slice(0, 10)
    const ra: string[] = []
    const stores = await registryPrisma.store.findMany({ where: { status: 'active' }, select: { code: true, schema: true } }) as any[]
    for (const st of stores) {
        const schema = String(st.schema || '').replace(/[^A-Za-z0-9_]/g, '')
        if (!schema) continue
        let coKetNoi = false
        try {
            const r: any[] = await registryPrisma.$queryRawUnsafe(`SELECT ("driveOauthToken" IS NOT NULL AND "driveOauthToken" <> '') AS co FROM "${schema}"."StoreSettings" LIMIT 1`)
            coKetNoi = !!r[0]?.co
        } catch { continue }   // schema cũ chưa có cột ⇒ chưa kết nối
        if (!coKetNoi) continue
        const nha = giuClient(st.schema)
        try {
            const sp: any = getStorePrisma(st.schema)
            const q = await docDungLuongDrive(sp, { lamMoi: true, now })
            if (!q.docDuoc || !(q.day || q.sapDay)) { ra.push(`${st.code}: ${q.docDuoc ? `${q.phanTram ?? '?'}%` : 'khong-doc-duoc'}`); continue }
            if (q.day) {
                await baoChuong(sp, 'warning', 'Google Drive đã HẾT dung lượng — video không lên được',
                    `${cauDriveDay(q)} Trạm quay video đóng hàng đang giữ video trong máy chờ Drive có chỗ — đừng xoá dữ liệu trình duyệt ở máy trạm.`,
                    `[drive-day:${ngay}]`)
            } else {
                await baoChuong(sp, 'warning', `Google Drive sắp đầy (${q.phanTram}%)`,
                    `Còn ${chuDungLuong(q.conTrong)} / ${chuDungLuong(q.gioiHan)}${q.thungRac >= 1024 ** 3 ? `; thùng rác Drive đang giữ ${chuDungLuong(q.thungRac)} — dọn thùng rác là nhả ra ngay` : ''}. Đầy rồi thì video đóng hàng và video Media đều không lên được.`,
                    `[drive-sap-day:${ngay}]`)
            }
            ra.push(`${st.code}: bao ${q.day ? 'day' : 'sap-day'} ${q.phanTram ?? '?'}%`)
        } catch (e: any) {
            ra.push(`${st.code}: loi ${String(e?.message || e).slice(0, 80)}`)
        } finally {
            nha()
        }
    }
    return ra.join('; ') || 'khong-co-cua-hang'
}

/** Liệt kê cả cây thư mục video của cửa hàng (sống + thùng rác) rồi phân loại. Chậm (~vài chục giây) — chỉ gọi khi cần. */
export async function phanTichDriveKengi(storePrisma: any, o: { hanMs?: number; tranTep?: number } = {}): Promise<PhanTichDrive | { loi: string }> {
    const batDau = Date.now()
    const han = o.hanMs ?? 150_000
    const tran = o.tranTep ?? 60_000
    const st = await storePrisma.storeSettings.findFirst({ select: { driveFolderId: true } as any }).catch(() => null) as any
    const goc = String(st?.driveFolderId || '').trim()
    if (!goc) return { loi: 'Cửa hàng chưa khai thư mục Google Drive chứa video' }
    let drive: any
    try { drive = (await (await import('./driveOAuth')).getStoreDriveWriter(storePrisma)).drive } catch (e: any) { return { loi: moTaLoiGoogle(e) } }
    const thuMuc = await lietKeCay(drive, goc)
    const media = await storePrisma.sanMedia.findMany({ where: { nguon: 'drive', nguonId: { not: null } }, select: { nguonId: true } }).catch(() => []) as any[]
    const mediaIds = new Set<string>(media.map(m => String(m.nguonId)))
    const tep: any[] = []
    let biCatTran = false
    outer:
    for (const fid of thuMuc) {
        let pageToken: string | undefined
        do {
            if (Date.now() - batDau > han || tep.length >= tran) { biCatTran = true; break outer }
            const r = await drive.files.list({
                // KHÔNG lọc trashed ⇒ lấy cả tệp trong thùng rác (vẫn giữ cha cũ)
                q: `'${fid}' in parents and mimeType != 'application/vnd.google-apps.folder'`,
                fields: 'nextPageToken, files(id, name, size, createdTime, trashed, owners(emailAddress))',
                pageSize: 1000, pageToken,
            }, { timeout: 60_000 })
            for (const f of r.data.files || []) tep.push({ ...f, ownerEmail: f.owners?.[0]?.emailAddress || null })
            pageToken = r.data.nextPageToken || undefined
        } while (pageToken)
    }
    return { thuMuc: thuMuc.length, ...phanLoaiTep(tep, mediaIds), ms: Date.now() - batDau, biCatTran }
}

/** Cây thư mục video Kengi: thư mục gốc (StoreSettings.driveFolderId) + mọi thư mục con còn sống. */
export async function lietKeCay(drive: any, goc: string): Promise<string[]> {
    const thuMuc: string[] = [goc]
    for (let i = 0; i < thuMuc.length && i < 500; i++) {
        let pageToken: string | undefined
        do {
            const r = await drive.files.list({
                q: `'${thuMuc[i]}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
                fields: 'nextPageToken, files(id)', pageSize: 200, pageToken,
            }, { timeout: 60_000 })
            for (const f of r.data.files || []) thuMuc.push(f.id)
            pageToken = r.data.nextPageToken || undefined
        } while (pageToken)
    }
    return thuMuc
}

/* ─── PHẦN DRIVE NGOÀI CÂY VIDEO KENGI ─────────────────────────────────────────────────────────────────────── */

/** Nhóm có ngày tạo cũ nhất / mới nhất — đủ để chủ shop nhận ra «à, video của đợt đó» mà không cần kể tên tệp */
export type NhomCoNgay = NhomDungLuong & { cuNhat: string | null; moiNhat: string | null }
export type ThuMucNgoaiCay = NhomCoNgay & { ten: string | null }

export type PhanTichNgoaiCay = {
    /** tệp tên DON_/HOAN_ (video đóng hàng) nằm NGOÀI cây — cron dọn 45 ngày không với tới */
    dongHang: NhomCoNgay & { thuMuc: ThuMucNgoaiCay[] }
    /** video KHÔNG mang tên video đóng hàng — theo định dạng + những thư mục chứa nhiều nhất, để chủ shop nhận ra là video gì */
    video: NhomCoNgay & { theoKieu: (NhomDungLuong & { mime: string })[]; thuMuc: ThuMucNgoaiCay[] }
    anh: NhomDungLuong
    khac: NhomDungLuong
    ms: number
    biCatTran: boolean
}

export const GOC_DRIVE = '(gốc Drive)'

/** Tên thư mục kèm tên thư mục cha («Cha / Con») — tên trơn như «Video» dễ lẫn; hỏng thì null (không đoán). */
export async function tenThuMucDrive(drive: any, id: string): Promise<string | null> {
    if (id === GOC_DRIVE) return GOC_DRIVE
    try {
        const r = (await drive.files.get({ fileId: id, fields: 'name, parents' }, { timeout: 20_000 })).data || {}
        const ten = String(r.name || '') || null
        const cha = r.parents?.[0]
        if (!ten || !cha) return ten
        const tenCha = await drive.files.get({ fileId: cha, fields: 'name' }, { timeout: 20_000 }).then((x: any) => String(x.data?.name || ''), () => '')
        return tenCha ? `${tenCha} / ${ten}` : ten
    } catch { return null }
}

const rongNgay = (): NhomCoNgay => ({ soTep: 0, bytes: 0, cuNhat: null, moiNhat: null })
function themNgay(n: NhomCoNgay, b: number, t: string | null) {
    them(n, b)
    if (t && (!n.cuNhat || t < n.cuNhat)) n.cuNhat = t
    if (t && (!n.moiNhat || t > n.moiNhat)) n.moiNhat = t
}

/**
 * Thuần: gộp các tệp CÒN SỐNG của tài khoản mà KHÔNG nằm trong cây video Kengi. Đo 05/12/2026: phần cây Kengi (sống + thùng
 * rác) chỉ khoảng 3/5 dung lượng Drive ⇒ phần còn lại nằm chỗ khác, và phần lớn là video KHÔNG mang tên video đóng hàng.
 * CHỈ gộp số — KHÔNG trả tên tệp riêng của chủ shop; thư mục gộp theo id (tên do bên gọi hỏi cho vài thư mục lớn nhất).
 */
export function gopNgoaiCay(
    tep: { name?: string | null; size?: string | number | null; mimeType?: string | null; parents?: string[] | null; createdTime?: string | null }[],
    cay: Set<string>,
): Omit<PhanTichNgoaiCay, 'ms' | 'biCatTran'> & { thuMucDongHang: Map<string, NhomCoNgay>; thuMucVideo: Map<string, NhomCoNgay> } {
    const dongHang = { ...rongNgay(), thuMuc: [] as ThuMucNgoaiCay[] }
    const video = { ...rongNgay(), theoKieu: [] as (NhomDungLuong & { mime: string })[], thuMuc: [] as ThuMucNgoaiCay[] }
    const anh = rong(), khac = rong()
    const thuMucDongHang = new Map<string, NhomCoNgay>()
    const thuMucVideo = new Map<string, NhomCoNgay>()
    const kieuVideo = new Map<string, NhomDungLuong>()
    const vaoThuMuc = (m: Map<string, NhomCoNgay>, cha: string, b: number, t: string | null) => {
        const n = m.get(cha) || rongNgay()
        themNgay(n, b, t); m.set(cha, n)
    }
    for (const f of tep) {
        if ((f.parents || []).some(p => cay.has(p))) continue
        const b = Number(f.size) || 0
        const mime = String(f.mimeType || '')
        const t = f.createdTime ? String(f.createdTime) : null
        const cha = String(f.parents?.[0] || GOC_DRIVE)
        if (TEN_DONG_HANG.test(String(f.name || ''))) {
            themNgay(dongHang, b, t)
            vaoThuMuc(thuMucDongHang, cha, b, t)
        } else if (mime.startsWith('video/')) {
            themNgay(video, b, t)
            vaoThuMuc(thuMucVideo, cha, b, t)
            const k = kieuVideo.get(mime) || rong()
            them(k, b); kieuVideo.set(mime, k)
        } else if (mime.startsWith('image/')) them(anh, b)
        else them(khac, b)
    }
    video.theoKieu = [...kieuVideo.entries()].sort((a, b) => b[1].bytes - a[1].bytes).map(([mime, n]) => ({ mime, ...n }))
    return { dongHang, video, anh, khac, thuMucDongHang, thuMucVideo }
}

/**
 * Liệt kê tệp còn sống do chính tài khoản sở hữu, bỏ phần trong cây video Kengi, gộp theo loại (gopNgoaiCay). CHỈ ĐỌC.
 * Tên thư mục (kèm tên thư mục cha) chỉ hỏi cho tối đa 8 thư mục chứa nhiều video đóng hàng nhất và 8 thư mục chứa nhiều
 * video khác nhất.
 */
export async function phanTichNgoaiCayKengi(storePrisma: any, o: { hanMs?: number; tranTep?: number } = {}): Promise<PhanTichNgoaiCay | { loi: string }> {
    const batDau = Date.now()
    const han = o.hanMs ?? 150_000
    const tran = o.tranTep ?? 100_000
    const st = await storePrisma.storeSettings.findFirst({ select: { driveFolderId: true } as any }).catch(() => null) as any
    const goc = String(st?.driveFolderId || '').trim()
    if (!goc) return { loi: 'Cửa hàng chưa khai thư mục Google Drive chứa video' }
    let drive: any
    try { drive = (await (await import('./driveOAuth')).getStoreDriveWriter(storePrisma)).drive } catch (e: any) { return { loi: moTaLoiGoogle(e) } }
    const cay = new Set(await lietKeCay(drive, goc))
    const tep: any[] = []
    let biCatTran = false
    let pageToken: string | undefined
    do {
        if (Date.now() - batDau > han || tep.length >= tran) { biCatTran = true; break }
        const r = await drive.files.list({
            q: `'me' in owners and trashed = false and mimeType != 'application/vnd.google-apps.folder'`,
            fields: 'nextPageToken, files(name, size, mimeType, parents, createdTime)',
            pageSize: 1000, pageToken,
        }, { timeout: 60_000 })
        tep.push(...(r.data.files || []))
        pageToken = r.data.nextPageToken || undefined
    } while (pageToken)
    const { thuMucDongHang, thuMucVideo, ...gop } = gopNgoaiCay(tep, cay)
    const lonNhat = (m: Map<string, NhomCoNgay>) => [...m.entries()].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 8)
    for (const [id, n] of lonNhat(thuMucDongHang)) gop.dongHang.thuMuc.push({ ten: await tenThuMucDrive(drive, id), ...n })
    for (const [id, n] of lonNhat(thuMucVideo)) gop.video.thuMuc.push({ ten: await tenThuMucDrive(drive, id), ...n })
    return { ...gop, ms: Date.now() - batDau, biCatTran }
}
