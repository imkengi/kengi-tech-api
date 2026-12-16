/**
 * TỒN KHO DỰ KIẾN CHO TỆP SHOPEE MII — lệnh /tonkho trong nhóm Zalo (16/12/2026)
 *
 * Chủ shop: «chỉ đồng bộ tồn kho lên file excel theo mã hàng của MI shopee thôi». Tệp MII (Google Sheet của Shopee) có tab
 * «3. Check tồn kho dự kiến»: mỗi tuần Shopee thêm một KHỐI dòng (cột «Giai đoạn»), nhà cung cấp điền cột «NCC đề xuất số
 * lượng». Lõi THUẦN ở đây (phần gọi Google + CSDL ở services/tonKhoMii.ts):
 *   - tìm tab theo dòng tiêu đề, lấy KHỐI MỚI NHẤT = khối cuối bảng (ô «Giai đoạn» trống ⇒ thuộc khối của dòng trên:
 *     ô gộp chỉ giữ chữ ở dòng đầu);
 *   - nối từng mã phân loại với hàng kho Y LUẬT ĐƠN MII (lib/miiShopee.khopHang: ánh xạ tay thắng, rồi mã trong phân loại,
 *     rồi mã trong tên khi sản phẩm chỉ có một phân loại), rồi sang KHO GIỮ TỒN THẬT theo mã hàng — khớp DUY NHẤT mới nhận,
 *     đi theo con trỏ gộp mã. Không có ánh xạ tay mà kho bán không ra ⇒ khớp THẲNG kho giữ tồn bằng cùng luật (hàng chỉ
 *     có bên kho giữ tồn);
 *   - số điền = tồn ÷ hệ số quy đổi, làm tròn XUỐNG, âm ⇒ 0;
 *   - KHÔNG nối được ⇒ ĐỂ NGUYÊN ô (không đoán, không xoá số người đã điền tay), báo lý do;
 *   - chỉ cột «NCC đề xuất số lượng» của khối mới nhất. Không đụng «NCC phản hồi», khối cũ, cột khác.
 * Ánh xạ tay KHÁC mặt hàng mà mã trong tên/phân loại chỉ tới ⇒ vẫn theo ánh xạ tay (đơn MII cũng ghi sổ theo nó) nhưng nhắc
 * xem lại trong câu trả lời — sửa ánh xạ là việc của chủ shop ở trang Shopee MII.
 */
import * as M from './miiShopee'

/** Dòng đầu câu trả lời — kiemGoiVanDon.laTinCuaMay nhận «📦 Tồn kho…» là tin của máy (check-ton-kho-mii soát hai chỗ còn khớp). */
export const DAU_TON_KHO_MII = '📦 Tồn kho MII'
export const TOI_DA_KY_TU = 1900
/** Khối mới nhất dài hơn mức này ⇒ nhiều khả năng bảng mất cột «Giai đoạn» — không ghi đè cả bảng. */
export const TOI_DA_DONG_KHOI = 400
const TOI_DA_LIET_KE = 8

export const COT_TON = {
    itemId: 'Mã sản phẩm',
    modelId: 'Mã phân loại',
    ten: 'Tên sản phẩm',
    phanLoai: 'Tên phân loại',
    can: 'Tồn kho cần',
    giaiDoan: 'Giai đoạn',
    deXuat: 'NCC đề xuất số lượng',
} as const
/** Đủ để phân biệt: tab «2. SP mới» không có «Giai đoạn», tab «6. Check tồn tháng» ghi «MII - Mã phân loại». */
export const BAT_BUOC_TON = [COT_TON.modelId, COT_TON.giaiDoan, COT_TON.deXuat] as const

/**
 * Cửa hàng bán MII ⇒ cửa hàng GIỮ TỒN THẬT. Chủ shop 16/12/2026: «cập nhật tồn kho ở cột L bằng tồn kho thực tế bên HUTI»
 * (KENGISTORE bán sàn nhưng hàng nằm ở HUTI — cùng cặp với kho mẹ, lib/khoMe.ts, mà ở đây CHỈ ĐỌC tồn, không bật khoMeMa vì
 * khoMeMa còn đổi cách trừ kho đơn sàn). Bảng do người vận hành sửa (deploy): cửa hàng KHÔNG tự khai được để đọc tồn của
 * cửa hàng khác. Không có trong bảng ⇒ chính cửa hàng đó.
 */
export const KHO_GIU_TON_MII: Readonly<Record<string, string>> = Object.freeze({ KENGISTORE: 'HUTI' })
export function khoGiuTon(maCuaHang: string): string {
    const ma = String(maCuaHang || '').trim().toUpperCase()
    return KHO_GIU_TON_MII[ma] || ma
}

// ─── Lệnh ───────────────────────────────────────────────────────────────────────

const boDau = (s: unknown) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase().trim()

/** «/tonkho», «/TONKHO», «/tồn kho», «/ton kho …» — y bộ lọc trong khối node n8n. */
export const laLenhTonKho = (noiDung: unknown) => /^\/\s*ton\s*kho(?![a-z0-9])/.test(boDau(noiDung))
/** «/tonkho thu» / «/tonkho thử» / «/tonkho xem» ⇒ chạy thử: tính và báo, KHÔNG ghi tệp. */
export const laChayThu = (noiDung: unknown) => /^\/\s*ton\s*kho\s+(thu|xem)(?![a-z0-9])/.test(boDau(noiDung))

// ─── Tab + khối ────────────────────────────────────────────────────────────────

/** Tab có đủ cột bắt buộc; nhiều tab khớp ⇒ ưu tiên tab tên có «tồn kho dự kiến», không thì tab đầu. */
export function timTabTon(bang: M.BangTho[]): M.BangDaTim | null {
    const khop = bang.map(b => M.timBang([b], BAT_BUOC_TON)).filter((t): t is M.BangDaTim => !!t)
    return khop.find(t => M.khoaChu(t.ten).includes('tồn kho dự kiến')) || khop[0] || null
}

export interface DongTon {
    /** số dòng trên trang tính (đếm từ 1) */
    soDong: number
    giaiDoan: string
    maGoc: string
    modelId: string | null
    itemId: string | null
    ten: string
    phanLoai: string
    /** giá trị đang có ở ô «NCC đề xuất số lượng» */
    deXuatCu: unknown
}

export interface KhoiTon {
    tab: string
    nhan: string
    tu: number
    den: number
    /** chỉ số cột (đếm từ 0) */
    cotMa: number
    cotDeXuat: number
    dong: DongTon[]
}

/** Khối mới nhất: các dòng có mã phân loại ở CUỐI bảng cùng nhãn «Giai đoạn» (ô trống ⇒ nhãn dòng trên). */
export function khoiMoiNhat(t: M.BangDaTim): KhoiTon | null {
    const cot = (ten: string) => t.cot.get(M.khoaChu(ten))
    const cMa = cot(COT_TON.modelId), cGd = cot(COT_TON.giaiDoan), cDx = cot(COT_TON.deXuat)
    if (cMa === undefined || cGd === undefined || cDx === undefined) return null
    const cItem = cot(COT_TON.itemId), cTen = cot(COT_TON.ten), cPl = cot(COT_TON.phanLoai)
    const ds: DongTon[] = []
    let nhan = ''
    for (let r = t.tieuDe + 1; r < t.dong.length; r++) {
        const h = t.dong[r] || []
        const gd = M.sach(h[cGd])
        if (gd) nhan = gd
        const maGoc = M.sach(h[cMa])
        if (!maGoc) continue
        ds.push({
            soDong: t.dongDau + r,
            giaiDoan: nhan,
            maGoc,
            modelId: M.docMaSo(h[cMa]),
            itemId: cItem === undefined ? null : M.docMaSo(h[cItem]),
            ten: cTen === undefined ? '' : M.sach(h[cTen]),
            phanLoai: cPl === undefined ? '' : M.sach(h[cPl]),
            deXuatCu: h[cDx] ?? null,
        })
    }
    if (!ds.length) return null
    const nhanCuoi = ds[ds.length - 1].giaiDoan
    let dau = ds.length - 1
    while (dau > 0 && ds[dau - 1].giaiDoan === nhanCuoi) dau--
    const dong = ds.slice(dau)
    return { tab: t.ten, nhan: nhanCuoi, tu: dong[0].soDong, den: dong[dong.length - 1].soDong, cotMa: cMa, cotDeXuat: cDx, dong }
}

// ─── Nối mã → tồn ────────────────────────────────────────────────────────────────

export type NguonNoi = M.NguonKhop | 'thang'

export interface DuLieuNoi {
    /** hàng của cửa hàng bán MII (nơi có ánh xạ tay) */
    khoBan: M.ChiMucKho
    tay: Map<string, M.AnhXaMii>
    /** hàng của cửa hàng giữ tồn thật */
    khoTon: M.ChiMucKho
    /** tồn theo id hàng ở kho giữ tồn */
    tonTheoId: Map<string, number>
    /** kho giữ tồn = chính cửa hàng bán ⇒ không nối sang */
    cungKho: boolean
}

export interface VaoDong { modelId: string; ten: string; phanLoai: string; motPhanLoai: boolean }

export interface KetQuaDong {
    soDong: number
    modelId: string | null
    ten: string
    phanLoai: string
    /** số sẽ điền; null ⇒ để nguyên ô */
    deXuat: number | null
    nguon: NguonNoi | null
    /** mã hàng ở kho giữ tồn đã dùng (để soát / log — câu trả lời Zalo không in) */
    skuTon: string | null
    heSo: number | null
    ton: number | null
    lyDo: string | null
    /** ánh xạ tay khác mặt hàng mà mã trong tên/phân loại chỉ tới — vẫn điền theo ánh xạ tay, chỉ nhắc xem lại */
    nghi: string | null
}

export function tinhDong(v: VaoDong, d: DuLieuNoi): Omit<KetQuaDong, 'soDong'> {
    const k = M.khopHang(v, d.khoBan, d.tay)
    let hang: M.HangKho | null = null
    let heSo = 1
    let nguon: NguonNoi | null = null
    let lyDo: string | null = null
    if (k.hang) {
        if (d.cungKho) { hang = k.hang; heSo = k.heSo; nguon = k.nguon }
        else {
            const ds = d.khoTon.theoMa.get(M.chuanMa(k.hang.sku)) || []
            if (ds.length === 1) {
                const c = M.denHangCuoi(d.khoTon, ds[0], 1)
                if ('lyDo' in c) lyDo = `kho giữ tồn: ${c.lyDo}`
                else { hang = c.hang; heSo = k.heSo * c.heSo; nguon = k.nguon }
            } else lyDo = ds.length ? `mã ${k.hang.sku} khớp ${ds.length} mặt hàng ở kho giữ tồn` : `mã ${k.hang.sku} không có ở kho giữ tồn`
        }
    } else lyDo = k.lyDo || 'chưa nối mã'
    // Không có ánh xạ tay mà chưa ra ⇒ khớp THẲNG kho giữ tồn, cùng luật. Có ánh xạ tay thì tôn trọng nó, không vòng qua.
    if (!hang && k.nguon !== 'tay' && !d.cungKho) {
        const kt = M.khopHang(v, d.khoTon, new Map())
        if (kt.hang) { hang = kt.hang; heSo = kt.heSo; nguon = 'thang'; lyDo = null }
    }

    let nghi: string | null = null
    if (k.nguon === 'tay' && k.hang) {
        const tu = M.khopHang(v, d.khoBan, new Map())
        if (tu.hang && tu.hang.id !== k.hang.id) {
            nghi = `ánh xạ tay trỏ ${k.hang.sku}, còn mã trong ${tu.nguon === 'phan-loai' ? 'tên phân loại' : 'tên sản phẩm'} là ${tu.hang.sku}`
        }
    }

    const ra = { modelId: v.modelId, ten: v.ten, phanLoai: v.phanLoai, nghi }
    if (!hang) return { ...ra, deXuat: null, nguon: null, skuTon: null, heSo: null, ton: null, lyDo: lyDo || 'chưa nối mã' }
    const tonGoc = d.tonTheoId.get(hang.id)
    const ton = tonGoc === undefined || tonGoc === null ? NaN : Number(tonGoc)
    if (!Number.isFinite(ton)) return { ...ra, deXuat: null, nguon, skuTon: hang.sku, heSo, ton: null, lyDo: `không đọc được tồn của ${hang.sku}` }
    if (!(heSo > 0) || !Number.isFinite(heSo)) return { ...ra, deXuat: null, nguon, skuTon: hang.sku, heSo, ton, lyDo: `hệ số quy đổi ${heSo} không hợp lệ` }
    // + 1e-9: 6 ÷ 0,1×… ra 59,999… thì vẫn là 60
    const deXuat = Math.max(0, Math.floor(ton / heSo + 1e-9))
    return { ...ra, deXuat, nguon, skuTon: hang.sku, heSo, ton, lyDo: null }
}

export interface KeHoachTon {
    tab: string
    nhan: string
    tu: number
    den: number
    cotMa: number
    cotDeXuat: number
    dong: KetQuaDong[]
}

/**
 * Tính cả khối. Tên / phân loại lấy ở tab «1. Danh sách sản phẩm» (y lượt đọc đơn), thiếu thì lấy chính dòng ở tab tồn;
 * «một phân loại» đếm theo mã sản phẩm ở tab 1.
 */
export function lapKeHoachTon(khoi: KhoiTon, tab1: M.SanPhamMii[], d: DuLieuNoi): KeHoachTon {
    const theoMa = new Map(tab1.map(x => [x.modelId, x]))
    const dem = new Map<string, number>()
    for (const x of tab1) if (x.itemId) dem.set(x.itemId, (dem.get(x.itemId) || 0) + 1)
    const dong: KetQuaDong[] = khoi.dong.map(r => {
        if (!r.modelId) {
            return {
                soDong: r.soDong, modelId: null, ten: r.ten, phanLoai: r.phanLoai, deXuat: null, nguon: null, skuTon: null,
                heSo: null, ton: null, lyDo: `ô mã phân loại «${r.maGoc.slice(0, 30)}» không phải mã số`, nghi: null,
            }
        }
        const s = theoMa.get(r.modelId)
        const itemId = r.itemId || s?.itemId || null
        const v: VaoDong = {
            modelId: r.modelId,
            ten: s?.ten || r.ten,
            phanLoai: s?.phanLoai || r.phanLoai,
            motPhanLoai: itemId ? dem.get(itemId) === 1 : false,
        }
        return { soDong: r.soDong, ...tinhDong(v, d) }
    })
    return { tab: khoi.tab, nhan: khoi.nhan, tu: khoi.tu, den: khoi.den, cotMa: khoi.cotMa, cotDeXuat: khoi.cotDeXuat, dong }
}

// ─── Ô sẽ ghi ────────────────────────────────────────────────────────────────────

/** Ô đang giữ đúng số này chưa (ô số, hoặc chữ toàn số). Trống / chữ khác ⇒ chưa. */
export function cungSo(cu: unknown, moi: number): boolean {
    if (typeof cu === 'number') return cu === moi
    const s = M.sach(cu)
    return /^\d+$/.test(s) && Number(s) === moi
}

/** Chỉ dòng CÓ số và số khác ô hiện tại. `hienTai` theo số dòng; thiếu ⇒ coi như ô trống. */
export function oCanGhi(dong: KetQuaDong[], hienTai: Map<number, unknown>): { soDong: number; giaTri: number }[] {
    const ra: { soDong: number; giaTri: number }[] = []
    for (const r of dong) {
        if (r.deXuat === null) continue
        if (cungSo(hienTai.get(r.soDong), r.deXuat)) continue
        ra.push({ soDong: r.soDong, giaTri: r.deXuat })
    }
    return ra
}

/**
 * Đọc lại cột mã ngay trước khi ghi (vùng `tu`..`den`, mỗi phần tử một dòng, Google bỏ ô trống cuối) và so với khối đã tính.
 * Lệch ⇒ có người vừa chèn / xoá / sửa dòng: ghi theo số dòng cũ là ghi NHẦM DÒNG. Trả các số dòng lệch.
 */
export function lechMa(khoi: KhoiTon, cotMaMoi: unknown[][] | null | undefined): number[] {
    const lech: number[] = []
    for (const r of khoi.dong) {
        const v = cotMaMoi?.[r.soDong - khoi.tu]?.[0]
        const moi = M.docMaSo(v) ?? M.sach(v)
        if (moi !== (r.modelId ?? r.maGoc)) lech.push(r.soDong)
    }
    return lech
}

// ─── Địa chỉ ô (A1) ─────────────────────────────────────────────────────────────

/** 0 ⇒ A, 25 ⇒ Z, 26 ⇒ AA */
export function chuCot(i: number): string {
    let s = ''
    for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s
    return s
}
export const tenTabA1 = (ten: string) => `'${String(ten).replace(/'/g, "''")}'`
export const vungCot = (tab: string, cot: number, tu: number, den: number) => `${tenTabA1(tab)}!${chuCot(cot)}${tu}:${chuCot(cot)}${den}`
export const vungO = (tab: string, cot: number, dong: number) => `${tenTabA1(tab)}!${chuCot(cot)}${dong}`

// ─── Câu trả lời ─────────────────────────────────────────────────────────────────

export interface KetQuaDien {
    /** luôn true: n8n gửi `traLoi` vào nhóm, kể cả khi chưa điền được (im lặng dễ bị hiểu là đã xong) */
    tra: true
    traLoi: string
    chayThu: boolean
    /** mã lỗi khi CHƯA điền được; null = đã chạy xong */
    loi: string | null
    /** lời gốc của Google (chỉ trong dữ liệu trả về / log, không đưa vào nhóm) */
    chiTiet?: string | null
    tab?: string
    nhan?: string
    tu?: number
    den?: number
    tong?: number
    coSo?: number
    doi?: number
    giu?: number
    chuaNoi?: { soDong: number; modelId: string | null; ten: string; lyDo: string }[]
    nghi?: { soDong: number; modelId: string | null; ten: string; nghi: string }[]
}

const hai = (n: number) => String(n).padStart(2, '0')
export function gioVN(d: Date): string {
    const v = new Date(d.getTime() + 7 * 3_600_000)
    return `${hai(v.getUTCHours())}:${hai(v.getUTCMinutes())} ${hai(v.getUTCDate())}/${hai(v.getUTCMonth() + 1)}`
}

const ngan = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s)
const tenDong = (r: { ten: string; phanLoai: string }) => ngan([r.ten, r.phanLoai].filter(Boolean).join(' — ') || '(không tên)', 70)

export function ketQuaLoi(lyDo: string, ma: string, chiTiet?: string | null): KetQuaDien {
    return { tra: true, traLoi: ngan(`${DAU_TON_KHO_MII} — CHƯA điền được: ${lyDo}`, TOI_DA_KY_TU), chayThu: false, loi: ma, chiTiet: chiTiet ?? null }
}

/** `doi` = số ô đã ghi (chạy thử: sẽ ghi). */
export function ketQua(ke: KeHoachTon, o: { chayThu: boolean; doi: number; bayGio: Date }): KetQuaDien {
    const coSo = ke.dong.filter(r => r.deXuat !== null)
    const chuaNoi = ke.dong.filter(r => r.deXuat === null).map(r => ({ soDong: r.soDong, modelId: r.modelId, ten: tenDong(r), lyDo: r.lyDo || 'chưa nối mã' }))
    const nghi = ke.dong.filter(r => r.nghi).map(r => ({ soDong: r.soDong, modelId: r.modelId, ten: tenDong(r), nghi: r.nghi! }))
    const giu = coSo.length - o.doi
    const dau = o.chayThu
        ? `${DAU_TON_KHO_MII} (CHẠY THỬ — chưa ghi gì) · ${gioVN(o.bayGio)}`
        : `${DAU_TON_KHO_MII} — đã điền cột «${COT_TON.deXuat}» · ${gioVN(o.bayGio)}`
    const dong: string[] = [
        dau,
        `Tab «${ke.tab}», khối «${ke.nhan || '(không ghi giai đoạn)'}», dòng ${ke.tu}–${ke.den}`,
        `• ${coSo.length}/${ke.dong.length} mã có số theo tồn kho thực tế: ${o.chayThu ? 'sẽ đổi' : 'đổi'} ${o.doi} ô, ${giu} ô đã đúng`,
    ]
    if (chuaNoi.length) {
        dong.push(`• ${chuaNoi.length} mã chưa nối được với hàng trong kho nên để nguyên ô:`)
        for (const r of chuaNoi.slice(0, TOI_DA_LIET_KE)) dong.push(`  – dòng ${r.soDong}: ${r.ten} (${ngan(r.lyDo, 70)})`)
        if (chuaNoi.length > TOI_DA_LIET_KE) dong.push(`  …và ${chuaNoi.length - TOI_DA_LIET_KE} mã khác — xem trang Shopee MII trong Kengi`)
    }
    if (nghi.length) {
        dong.push(`• Xem lại ${nghi.length} mã (đã điền theo ánh xạ tay):`)
        for (const r of nghi.slice(0, TOI_DA_LIET_KE)) dong.push(`  – dòng ${r.soDong}: ${r.ten} — ${ngan(r.nghi, 90)}`)
        if (nghi.length > TOI_DA_LIET_KE) dong.push(`  …và ${nghi.length - TOI_DA_LIET_KE} mã khác`)
    }
    if (o.chayThu) dong.push('Gõ /tonkho (không kèm chữ «thử») để ghi thật.')
    let traLoi = dong.join('\n')
    if (traLoi.length > TOI_DA_KY_TU) traLoi = traLoi.slice(0, TOI_DA_KY_TU - 1).trimEnd() + '…'
    return {
        tra: true, traLoi, chayThu: o.chayThu, loi: null,
        tab: ke.tab, nhan: ke.nhan, tu: ke.tu, den: ke.den,
        tong: ke.dong.length, coSo: coSo.length, doi: o.doi, giu,
        chuaNoi, nghi,
    }
}
