/**
 * LỆNH /tonkho TRONG NHÓM ZALO — gõ lệnh là bot trả tồn kho ngay trong nhóm (16/12/2026)
 *
 * Chủ shop: «hãy chỉnh khi trong nhóm zalo có lệnh /tonkho thì tự động đổ tồn kho nha».
 * Đi cùng đường với bot kiểm đóng gói (lib/kiemGoiVanDon.ts): n8n giữ bộ nghe Zalo của tài khoản cửa hàng, lọc tin bắt
 * đầu bằng /tonkho ⇒ POST /api/zalo/ton-kho ⇒ gửi `data.traLoi` lại vào nhóm.
 *   ⛔ Kengi KHÔNG tự mở bộ nghe Zalo: hai bộ nghe cùng tài khoản thì zca-js đá bộ đang chạy (cmd 3000) ⇒ bot n8n điếc.
 *   ZaloTin chỉ nhận /hoadon (n8n lọc sẵn) — lệnh này không đi qua /api/zalo/tin, cũng không lưu tin.
 *
 * Ba dạng lệnh:
 *   /tonkho              Nhóm đã nối khách (ZaloNhom + mã thêm ở ZaloNhomKhach): hàng nhóm đó hay lấy NGAY_HAY_LAY ngày qua,
 *                        kèm tồn hiện tại. Nhóm chưa nối / chưa có đơn ⇒ câu hướng dẫn.
 *                        KHÔNG đổ cả kho: ~1.700 mặt hàng còn hàng ≈ 80.000 ký tự (đo 16/12/2026) = vài chục tin liền.
 *   /tonkho nồi cơm      Tìm KHÔNG DẤU, mọi từ phải có trong mã / tên / mã vạch. Còn hàng lên trước.
 *   /tonkho MÃ1, MÃ2     Nhiều mã (phẩy, chấm phẩy, xuống dòng — hoặc mọi từ đều giống mã) ⇒ mỗi mã một dòng.
 *
 * Số tồn = Product.stock (cửa hàng nối KiotViet: KiotViet ghi đè + webhook). Âm ⇒ «hết hàng», không in số âm.
 * ⛔ KHÔNG BAO GIỜ đưa giá bán / giá vốn vào tin: nhóm là nhóm KHÁCH, mỗi khách một giá.
 * Bỏ khỏi danh sách: dịch vụ, hàng đã gộp mã (đi theo con trỏ mergedIntoId sang mã còn dùng), hàng NGỪNG KINH DOANH
 * (dấu "[NGỪNG KINH DOANH" ở đầu mô tả — kiotvietSync ghi khi isActive=false) — trừ khi gõ ĐÚNG mã của nó.
 *
 * CHỈ ĐỌC: không create/update/delete, không tự gửi Zalo. Khoá API chỉ-đọc được POST tuyến này (phamViKhoaApi.lyDoChanGhi)
 * — chỉ an toàn chừng nào lõi + handler không ghi gì (scripts/check-ton-kho-zalo.ts soát).
 */
import { TRANG_THAI_TINH } from './tinhLaiTongMuaKhach'
import { docKhachThem, khachCuaNhom } from './zaloNhomKhach'

/** Dòng đầu mọi câu trả lời — bot kiểm đóng gói (kiemGoiVanDon.laTinCuaMay) nhận ra đây là tin của máy, không trả lời lại */
export const DAU_TON_KHO = '📦 Tồn kho'
/** Như kiemGoiVanDon: Zalo không công bố trần độ dài tin, giữ một tin đọc được trên điện thoại */
export const TOI_DA_KY_TU = 1900
/** Số dòng hàng tối đa cho «hay lấy» và cho một lần tìm */
export const TOI_DA_DONG = 25
/** Số mã tối đa trong một lệnh nhiều mã */
export const TOI_DA_MA = 30
/** «Hay lấy» = hàng có trên phiếu bán của nhóm trong ngần ấy ngày */
export const NGAY_HAY_LAY = 180
/** Một lệnh nhiều mã: đoạn tìm theo tên ra ≤ ngần này hàng thì in luôn, nhiều hơn thì bảo gõ riêng */
export const IN_LUON_TOI_DA = 3
const TOI_DA_TEN = 60
const LECH_VN_MS = 7 * 3600_000

// ─── Chuẩn hoá chữ ───────────────────────────────────────────────────────────

/** Bỏ dấu tiếng Việt. Vào là chuỗi NFC thì mỗi ký tự ra đúng một ký tự (tachLenhTonKho dựa vào điều này để cắt lệnh). */
export const boDau = (s: unknown): string =>
    String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D')

/** Chữ để so: không dấu, chữ thường, một dấu cách; «1,8L» = «1.8L» (dấu phẩy thập phân) */
export const chuanChu = (s: unknown): string =>
    boDau(s).toLowerCase().replace(/(\d),(?=\d)/g, '$1.').replace(/\s+/g, ' ').trim()

/** Khoá so MÃ: chỉ chữ + số, hoa — «ks-tu 500» = «KSTU500» */
export const khoaMa = (s: unknown): string => boDau(s).toUpperCase().replace(/[^A-Z0-9]/g, '')

// ─── Đọc lệnh ────────────────────────────────────────────────────────────────

const RE_LENH = /^\/\s*ton\s*kho(?![a-z0-9])/

/** «/tonkho …», «/TONKHO», «/tồn kho …», «/ton kho: …» ⇒ laLenh + phần sau lệnh. «tonkho» không có «/» hay «/tonkhoabc» ⇒ không. */
export function tachLenhTonKho(noiDung: unknown): { laLenh: boolean; thamSo: string } {
    const goc = String(noiDung ?? '').normalize('NFC').trim()
    const m = RE_LENH.exec(boDau(goc).toLowerCase())
    if (!m) return { laLenh: false, thamSo: '' }
    return { laLenh: true, thamSo: goc.slice(m[0].length).replace(/^[\s:：\-–—.]+/, '').trim().slice(0, 500) }
}

/** Phần sau lệnh ⇒ các đoạn cần tra. Phẩy giữa hai chữ số là dấu thập phân («1,8L»), không phải chỗ tách. */
export function tachTruyVan(thamSo: string): string[] {
    return String(thamSo || '')
        .replace(/(\d),(?=\d)/g, '$1.')
        .split(/[,;\n\r|]+/)
        .map(s => s.replace(/\s+/g, ' ').trim())
        .filter(s => s.length > 0)
}

/** Rút chữ + nhóm từ thân request: {groupId, noiDung} hoặc nguyên item node Zalo của n8n ({threadId, type, data:{content}}) */
export function docThanTonKho(b: any): { noiDung: string; groupId: string | null } {
    let x: any = b && typeof b === 'object' ? b : { noiDung: b }
    if (x.message && typeof x.message === 'object' && !Array.isArray(x.message) && x.noiDung == null) x = x.message
    let noiDung: any = x.noiDung ?? x.data?.content ?? x.content ?? x.text ?? ''
    if (noiDung && typeof noiDung === 'object') noiDung = [noiDung.title, noiDung.description, noiDung.msg].filter(v => typeof v === 'string').join(' ')
    const gid = String(x.groupId ?? x.threadId ?? '').trim()
    return { noiDung: String(noiDung ?? '').slice(0, 5000), groupId: /^\d{6,25}$/.test(gid) ? gid : null }
}

// ─── Kho hàng ────────────────────────────────────────────────────────────────

export interface HangTon {
    id: string
    sku: string
    ten: string
    ton: number
    donVi: string
    maVach: string | null
    gopVao: string | null
    ngungKD: boolean
    /** chuanChu(mã + tên + mã vạch) + khoá mã — mỗi từ tìm phải nằm trong đây */
    chuoiTim: string
    khoa: string
}

export function dungHang(r: any): HangTon {
    const sku = String(r.sku ?? '').trim()
    const ten = String(r.name ?? '').replace(/\s+/g, ' ').trim()
    const maVach = r.barcode ? String(r.barcode).trim() || null : null
    return {
        id: String(r.id),
        sku, ten,
        ton: Number.isFinite(Number(r.stock)) ? Math.trunc(Number(r.stock)) : 0,
        donVi: String(r.baseUnit ?? '').trim(),
        maVach,
        gopVao: r.mergedIntoId ? String(r.mergedIntoId) : null,
        ngungKD: /^\s*\[NGỪNG KINH DOANH/i.test(String(r.moTaDau ?? r.description ?? '').normalize('NFC')),
        chuoiTim: `${chuanChu(`${sku} ${ten} ${maVach ?? ''}`)} ${khoaMa(sku).toLowerCase()}`,
        khoa: khoaMa(sku),
    }
}

/** Mọi hàng HOÁ của cửa hàng (gồm cả mã đã gộp — để đi theo con trỏ). Mô tả chỉ đọc 24 ký tự đầu: đủ nhận dấu ngừng KD. */
export async function docKho(sp: any): Promise<HangTon[]> {
    const rows: any[] = await sp.$queryRawUnsafe(
        `SELECT "id", "sku", "name", "stock", "baseUnit", "barcode", "mergedIntoId",
                LEFT(COALESCE("description", ''), 24) AS "moTaDau"
           FROM "Product" WHERE "productType" = 'goods'`,
    )
    return rows.map(dungHang)
}

/** Đi theo con trỏ gộp mã tới mã đang dùng (≤ 5 bước, vòng / đứt ⇒ null) */
export function denMaCuoi(theoId: Map<string, HangTon>, id: string): HangTon | null {
    let h = theoId.get(id)
    for (let i = 0; h && h.gopVao && i < 5; i++) h = theoId.get(h.gopVao)
    return h && !h.gopVao ? h : null
}

const dangBan = (h: HangTon) => !h.gopVao

/**
 * Hàng khớp ĐÚNG mã (hoặc đúng mã vạch) — kể cả hàng ngừng kinh doanh: người gõ đúng mã là đang hỏi chính nó.
 * Mã CŨ đã gộp ⇒ trả mã đang dùng (khách còn giữ mã cũ trên phiếu / báo giá cũ).
 */
export function khopDungMa(kho: HangTon[], q: string, theoId?: Map<string, HangTon>): HangTon[] {
    const k = khoaMa(q)
    if (k.length < 2) return []
    const trung = kho.filter(h => h.khoa === k || (!!h.maVach && khoaMa(h.maVach) === k))
    if (!trung.length) return []
    const map = theoId ?? new Map(kho.map(h => [h.id, h]))
    const ra = new Map<string, HangTon>()
    for (const h of trung) {
        const c = h.gopVao ? denMaCuoi(map, h.id) : h
        if (c) ra.set(c.id, c)
    }
    return [...ra.values()]
}

/** Từ có dáng mã hàng: có cả chữ lẫn số, ≥ 3 ký tự («ABC123», «X-12») */
export const giongMa = (tu: string): boolean => {
    const k = khoaMa(tu)
    return k.length >= 3 && /\d/.test(k) && /[A-Z]/.test(k)
}

/** Tìm theo từ: mọi từ phải có trong chuoiTim; bỏ hàng ngừng KD. Còn hàng trước, rồi mã bắt đầu bằng chữ gõ, rồi tên bắt đầu / chứa cụm, rồi A→Z. */
export function timTheoTu(kho: HangTon[], q: string): HangTon[] {
    const cum = chuanChu(q)
    const tu = cum.split(' ').filter(Boolean)
    if (!tu.length) return []
    const kq = khoaMa(q)
    const diem = (h: HangTon) => {
        const ten = chuanChu(h.ten)
        if (kq.length >= 2 && h.khoa.startsWith(kq)) return 3
        if (ten.startsWith(cum)) return 2
        return ten.includes(cum) ? 1 : 0
    }
    return kho
        .filter(h => dangBan(h) && !h.ngungKD && tu.every(w => h.chuoiTim.includes(w)))
        .map(h => ({ h, d: diem(h) }))
        .sort((a, b) => (Number(b.h.ton > 0) - Number(a.h.ton > 0)) || (b.d - a.d) || a.h.ten.localeCompare(b.h.ten, 'vi'))
        .map(x => x.h)
}

/** Một đoạn tra: đúng mã thì chỉ trả mã đó; không thì tìm theo từ */
export function traDoan(kho: HangTon[], q: string, theoId?: Map<string, HangTon>): { dungMa: boolean; ds: HangTon[] } {
    const dung = khopDungMa(kho, q, theoId)
    if (dung.length) return { dungMa: true, ds: dung }
    return { dungMa: false, ds: timTheoTu(kho, q) }
}

// ─── Hàng nhóm hay lấy ───────────────────────────────────────────────────────

export interface MonHayLay { hang: HangTon; lan: number; cuoi: Date }

/** Khách của nhóm: mã chính (ZaloNhom) + mã thêm (ZaloNhomKhach). Nhóm chưa nối ⇒ []. */
export async function khachCuaNhomZalo(sp: any, groupId: string | null): Promise<string[]> {
    if (!groupId) return []
    const nhom = await sp.zaloNhom.findUnique({ where: { groupId }, select: { customerId: true } })
    if (!nhom?.customerId) return []
    const them = await docKhachThem(sp, [groupId])
    return khachCuaNhom(nhom.customerId, them.get(groupId))
}

/** Hàng có trên phiếu bán (hoàn thành / một phần) của các khách này trong NGAY_HAY_LAY ngày — số lần lấy nhiều lên trước */
export async function hangHayLay(sp: any, khach: string[], kho: HangTon[], bayGio = new Date()): Promise<MonHayLay[]> {
    if (!khach.length) return []
    const tu = new Date(bayGio.getTime() - NGAY_HAY_LAY * 86_400_000)
    const rows: any[] = await sp.$queryRawUnsafe(
        `SELECT ti."productId" AS p, COUNT(DISTINCT t."id")::int AS lan,
                MAX(COALESCE(t."transactionDate", t."createdAt")) AS cuoi
           FROM "Transaction" t
           JOIN "TransactionItem" ti ON ti."transactionId" = t."id"
          WHERE t."customerId" = ANY($1::text[]) AND t."status" = ANY($2::text[])
            AND COALESCE(t."transactionDate", t."createdAt") >= $3 AND ti."productId" IS NOT NULL
          GROUP BY 1`,
        khach, [...TRANG_THAI_TINH], tu,
    )
    const theoId = new Map(kho.map(h => [h.id, h]))
    const gom = new Map<string, MonHayLay>()
    for (const r of rows) {
        const h = denMaCuoi(theoId, String(r.p))
        if (!h || h.ngungKD) continue
        const cuoi = new Date(r.cuoi)
        const cu = gom.get(h.id)
        if (!cu) gom.set(h.id, { hang: h, lan: Number(r.lan) || 0, cuoi })
        else { cu.lan += Number(r.lan) || 0; if (cuoi > cu.cuoi) cu.cuoi = cuoi }
    }
    return [...gom.values()].sort((a, b) => (b.lan - a.lan) || (b.cuoi.getTime() - a.cuoi.getTime()) || a.hang.ten.localeCompare(b.hang.ten, 'vi'))
}

// ─── Soạn câu trả lời ────────────────────────────────────────────────────────

export const soVN = (n: number): string => String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')

export function gioVN(d: Date): string {
    const v = new Date(d.getTime() + LECH_VN_MS)
    const p = (x: number) => String(x).padStart(2, '0')
    return `${p(v.getUTCHours())}:${p(v.getUTCMinutes())} ${p(v.getUTCDate())}/${p(v.getUTCMonth() + 1)}`
}

const rut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s)

/** «SKU – tên: còn 24 cái» / «…: hết hàng». Tên đã chứa mã thì không lặp mã. KHÔNG có giá. */
export function dongHang(h: HangTon, dau = '• '): string {
    const ten = rut(h.ten, TOI_DA_TEN)
    const nhan = h.sku && !chuanChu(ten).includes(chuanChu(h.sku)) ? `${h.sku} – ${ten}` : (ten || h.sku)
    const ton = h.ton > 0 ? `còn ${soVN(h.ton)}${h.donVi ? ' ' + h.donVi : ''}` : 'hết hàng'
    return `${dau}${nhan}${h.ngungKD ? ' (ngừng kinh doanh)' : ''}: ${ton}`
}

/**
 * Ghép đầu + các dòng + đuôi trong TOI_DA_KY_TU; thiếu chỗ thì bỏ dòng cuối và NÓI RÕ còn bao nhiêu (không cắt ngầm).
 * `conThem` = số đã bị bỏ TRƯỚC khi vào đây (vượt TOI_DA_DONG / TOI_DA_MA), đếm cùng đơn vị `donVi`.
 */
export function ghepTin(dau: string[], dong: string[], duoi: string[] = [], conThem = 0, donVi = 'mặt hàng'): string {
    const tin = (n: number) => {
        const du = dong.length - n + conThem
        return [...dau, ...dong.slice(0, n), ...(du > 0 ? [`…và ${du} ${donVi} nữa — gõ cụ thể hơn để xem`] : []), ...duoi].join('\n')
    }
    let n = dong.length
    while (n > 0 && tin(n).length > TOI_DA_KY_TU) n--
    return tin(n)
}

const DUOI_TRA_KHAC = 'Tra mã khác: gõ /tonkho + tên hoặc mã hàng'

export function soanHuongDan(ghiChu?: string | null): string {
    return [
        `${DAU_TON_KHO} — cách tra`,
        '• /tonkho nồi cơm → các mặt hàng có chữ «nồi cơm»',
        '• /tonkho + mã hàng → đúng mã đó',
        '• Nhiều mã: /tonkho mã1, mã2, mã3',
        ...(ghiChu ? [ghiChu] : []),
    ].join('\n')
}

export function soanHayLay(ds: MonHayLay[], bayGio: Date): string {
    const lay = ds.slice(0, TOI_DA_DONG)
    return ghepTin(
        [`${DAU_TON_KHO} lúc ${gioVN(bayGio)}`, `Hàng Quý khách hay lấy (${Math.round(NGAY_HAY_LAY / 30)} tháng qua):`],
        lay.map((m, i) => dongHang(m.hang, `${i + 1}. `)),
        [DUOI_TRA_KHAC],
        ds.length - lay.length,
    )
}

export function soanTim(q: string, kq: { dungMa: boolean; ds: HangTon[] }, bayGio: Date): string {
    const dau = `${DAU_TON_KHO} lúc ${gioVN(bayGio)}`
    if (!kq.ds.length) return [dau, `🔎 «${rut(q, 60)}» — không thấy mặt hàng nào. Thử gõ ít chữ hơn hoặc gõ mã hàng.`].join('\n')
    const con = kq.ds.filter(h => h.ton > 0).length
    const lay = kq.ds.slice(0, TOI_DA_DONG)
    const tieuDe = kq.ds.length === 1 ? `🔎 «${rut(q, 60)}»:` : `🔎 «${rut(q, 60)}» — ${kq.ds.length} mặt hàng (${con} còn hàng):`
    return ghepTin([dau, tieuDe], lay.map((h, i) => dongHang(h, kq.ds.length === 1 ? '' : `${i + 1}. `)), [], kq.ds.length - lay.length)
}

export function soanNhieuMa(cac: Array<{ q: string; dungMa: boolean; ds: HangTon[] }>, bayGio: Date, conLai = 0): string {
    const dong: string[] = []
    cac.forEach((c, i) => {
        const so = `${i + 1}. `
        if (!c.ds.length) dong.push(`${so}«${rut(c.q, 40)}»: không thấy mã này`)
        else if (c.ds.length === 1) dong.push(dongHang(c.ds[0], so))
        else if (c.ds.length <= IN_LUON_TOI_DA) {
            dong.push(`${so}«${rut(c.q, 40)}»:`)
            for (const h of c.ds) dong.push(dongHang(h, '   • '))
        } else dong.push(`${so}«${rut(c.q, 40)}»: ${c.ds.length} mặt hàng — gõ riêng /tonkho ${rut(c.q, 40)} để xem`)
    })
    // dòng ≠ mặt hàng ở đây (đoạn 2–3 hàng in thêm dòng con) ⇒ đếm phần bị bỏ theo DÒNG
    return ghepTin([`${DAU_TON_KHO} lúc ${gioVN(bayGio)}`], dong, [], conLai, 'dòng')
}

// ─── Một lượt trọn: tin vào → câu trả lời ─────────────────────────────────────

export type LoaiTraLoi = 'hay-lay' | 'tim' | 'nhieu-ma' | 'huong-dan'

export interface KetQuaTonKho {
    /** true = n8n gửi `traLoi` vào nhóm */
    tra: boolean
    lyDo: string | null
    loai: LoaiTraLoi | null
    /** số mặt hàng có trong câu trả lời (trước khi cắt cho vừa tin) / số trong đó đã hết */
    soHang: number
    soHet: number
    traLoi: string
}

const KHONG_TRA: Omit<KetQuaTonKho, 'lyDo'> = { tra: false, loai: null, soHang: 0, soHet: 0, traLoi: '' }

export async function traLenhTonKho(sp: any, than: any, o: { bayGio?: Date } = {}): Promise<KetQuaTonKho> {
    const bayGio = o.bayGio ?? new Date()
    const { noiDung, groupId } = docThanTonKho(than)
    const lenh = tachLenhTonKho(noiDung)
    if (!lenh.laLenh) return { ...KHONG_TRA, lyDo: 'không phải lệnh /tonkho' }
    const doan = tachTruyVan(lenh.thamSo)
    const ra = (loai: LoaiTraLoi, ds: HangTon[], traLoi: string): KetQuaTonKho =>
        ({ tra: true, lyDo: null, loai, soHang: ds.length, soHet: ds.filter(h => h.ton <= 0).length, traLoi })

    // «/tonkho» trơn ⇒ hàng nhóm hay lấy; nhóm chưa nối / chưa có đơn ⇒ hướng dẫn
    if (!doan.length) {
        const khach = await khachCuaNhomZalo(sp, groupId)
        if (!khach.length) return ra('huong-dan', [], soanHuongDan())
        const ds = await hangHayLay(sp, khach, await docKho(sp), bayGio)
        if (!ds.length) return ra('huong-dan', [], soanHuongDan(`(Chưa thấy đơn nào của nhóm này ${Math.round(NGAY_HAY_LAY / 30)} tháng qua để liệt kê hàng hay lấy.)`))
        return ra('hay-lay', ds.map(m => m.hang), soanHayLay(ds, bayGio))
    }

    const kho = await docKho(sp)
    const theoId = new Map(kho.map(h => [h.id, h]))
    // Một đoạn có nhiều từ mà MỌI từ đều giống mã («A12 B34») và cả đoạn không phải một mã có dấu cách ⇒ coi là nhiều mã
    let cacDoan = doan
    if (doan.length === 1) {
        const tu = doan[0].split(' ')
        if (tu.length > 1 && !khopDungMa(kho, doan[0], theoId).length && tu.every(giongMa)) cacDoan = tu
    }
    if (cacDoan.length === 1) {
        const kq = traDoan(kho, cacDoan[0], theoId)
        return ra('tim', kq.ds, soanTim(cacDoan[0], kq, bayGio))
    }
    const lay = cacDoan.slice(0, TOI_DA_MA)
    const cac = lay.map(q => ({ q, ...traDoan(kho, q, theoId) }))
    const tatCa = cac.flatMap(c => (c.ds.length <= IN_LUON_TOI_DA ? c.ds : []))
    return ra('nhieu-ma', tatCa, soanNhieuMa(cac, bayGio, cacDoan.length - lay.length))
}
