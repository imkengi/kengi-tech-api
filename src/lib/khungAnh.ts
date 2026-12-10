/* ═══════════════════════════════════════════════════════════════════════════════
 *  KHUNG ẢNH THEO MÙA + ẢNH KHÔNG NỀN (09–10/12/2026)
 *
 *  Chủ shop: «trong phần pilot chưa có tự đăng sản phẩm lên nha, nó sẽ tự lấy ảnh không nền đưa vào
 *  frame có sẵn á» + «frame sẽ được đổi liên tục theo mùa vụ nha».
 *
 *  - KHO KHUNG: chủ shop tải khung PNG thiết kế sẵn (viền, logo, chữ mùa vụ), đặt NGÀY ÁP DỤNG (từ–đến, ngày VN,
 *    gồm cả hai đầu), gian áp dụng (trống = mọi gian), ưu tiên. Máy chọn khung đang hiệu lực theo ngày HÔM NAY
 *    ⇒ sang mùa là ảnh bìa tự đổi theo, không ai phải nhớ đổi tay.
 *  - ẢNH KHÔNG NỀN: tách trên TRÌNH DUYỆT (máy tách nền ở FE, mô hình BiRefNet_lite — giấy phép MIT) rồi gửi PNG
 *    trong suốt lên đây. Cloud Run 1Gi không gánh mô hình 115–224MB (xem oom-512). Người cũng tải được ảnh không
 *    nền tự làm, hoặc đánh dấu «dùng ảnh gốc» cho mã tách xấu.
 *  - GHÉP ở MÁY CHỦ (chu kỳ Pilot tự chạy, không cần trình duyệt nào mở): khung có vùng TRONG SUỐT ⇒ sản phẩm nằm
 *    DƯỚI khung, lọt trong vùng đó; khung kín ⇒ khung làm NỀN, sản phẩm đặt TRÊN trong vùng (mặc định giữa 80%).
 *    Chưa có ảnh không nền ⇒ đặt nguyên ảnh chính (vẫn đúng khung mùa). Ảnh ghép lưu bucket công khai theo BĂM
 *    (khung + ảnh + bố cục + phiên bản) ⇒ lần sau dùng lại, không ghép lại.
 *
 *  Thư viện ảnh: @napi-rs/canvas (Skia dựng sẵn; đã nằm trong lock từ trước qua pdfjs-dist, nay khai thẳng). Nạp
 *  LƯỜI — máy thiếu bản dựng thì chỉ phần ghép báo lỗi, đăng hàng vẫn chạy bằng ảnh gốc.
 *  Bảng TẠO LƯỜI (khuôn aiCauChuyen.ts): "KhungAnh", "AnhKhongNen", "MayTachNen" — tên KHÔNG kèm schema (client cửa
 *  hàng đã đặt search_path). Đường đọc nền (đăng hàng) dò to_regclass trước, không tạo bảng, không làm ồn log.
 * ═══════════════════════════════════════════════════════════════════════════════ */
import crypto from 'crypto'
import { laDiaChiNoiBo } from './shopeeTuQuan'
import { moTaLoi } from './gomLoi'

// ─── Hằng ───────────────────────────────────────────────────────────────────────

/** Đổi CÁCH GHÉP (bố cục, đệm, chất lượng) ⇒ tăng số này để ảnh bìa cũ trong bucket không bị dùng lại. */
export const PHIEN_BAN_GHEP = 2
/** Khung nhỏ hơn thế này thì ảnh bìa mờ trên sàn (Shopee khuyên ảnh ≥ 500×500). */
export const CANH_TOI_THIEU = 500
/** Ảnh giải nén nằm NGOÀI heap Node nhưng vẫn tính vào RAM 1Gi của Cloud Run: 4000² × 4 byte ≈ 64MB — đủ nét, không nghẹt máy. */
export const CANH_TOI_DA_KHUNG = 4000
/** Ảnh bìa xuất ra tối đa từng này điểm ảnh cạnh dài (đủ nét, tệp vừa phải để sàn nhận). */
export const CANH_XUAT_TOI_DA = 2000
export const TOI_DA_BYTE_ANH = 10 * 1024 * 1024
export const VUNG_MAC_DINH: Vung = { x: 0.1, y: 0.1, w: 0.8, h: 0.8 }
/** Vùng trong suốt nhỏ hơn tỷ lệ này của khung ⇒ coi như khung KÍN (chấm lỗ nhỏ, bóng mờ, viền khử răng cưa…). */
export const TY_LE_VUNG_TRONG_TOI_THIEU = 0.04
export const NGUON_ANH_KHONG_NEN = ['may-tach', 'tai-len', 'bo-qua', 'loi'] as const
export type NguonAnhKhongNen = typeof NGUON_ANH_KHONG_NEN[number]

// ─── Kiểu ───────────────────────────────────────────────────────────────────────

export type CheDo = 'tu-dong' | 'duoi-khung' | 'tren-khung'
/** Vùng tính theo TỶ LỆ cạnh khung (0..1), không theo điểm ảnh ⇒ đổi cỡ khung vẫn đúng chỗ. */
export type Vung = { x: number; y: number; w: number; h: number }
export type Hop = { x: number; y: number; w: number; h: number }

export interface KhungAnh {
    id: string
    ten: string
    url: string
    rong: number
    cao: number
    cheDo: CheDo
    /** người chỉnh tay; null = máy tự lấy (vùng trong suốt hoặc giữa 80%) */
    vung: Vung | null
    /** vùng trong suốt máy dò được lúc tải khung lên; null = khung kín */
    vungTrong: Vung | null
    mauNen: string
    tuNgay: string | null
    denNgay: string | null
    /** id gian áp dụng; null / rỗng = mọi gian */
    kenh: string[] | null
    uuTien: number
    dangBat: boolean
    nguoiTao: string | null
    createdAt: string
    updatedAt: string
}

export interface AnhKhongNen {
    productId: string
    url: string | null
    /** url ảnh chính lúc tách — ảnh chính đổi thì bản tách này CŨ, không dùng nữa */
    anhGoc: string | null
    nguon: NguonAnhKhongNen
    hop: Hop | null
    rong: number | null
    cao: number | null
    loi: string | null
    nguoiTao: string | null
    updatedAt: string
}

export class LoiKhungAnh extends Error {
    constructor(message: string, public status = 400) { super(message) }
}

// ─── Ngày VN ────────────────────────────────────────────────────────────────────

/** 'YYYY-MM-DD' theo giờ Việt Nam (UTC+7, không đổi giờ mùa hè). KHÔNG dùng new Date(y,m,d): prod chạy TZ VN còn máy
 *  kiểm chạy UTC — xem dong-ho-gia-tsx. */
export function ngayVN(d: Date = new Date()): string {
    return new Date(d.getTime() + 7 * 3600_000).toISOString().slice(0, 10)
}

export function laNgay(s: unknown): s is string {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
    const d = new Date(s + 'T00:00:00Z')
    return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

export type TrangThaiKhung = 'tat' | 'sap-toi' | 'het-han' | 'trong-mua'
export function trangThaiKhung(k: Pick<KhungAnh, 'dangBat' | 'tuNgay' | 'denNgay'>, ngay: string): TrangThaiKhung {
    if (!k.dangBat) return 'tat'
    if (k.tuNgay && k.tuNgay > ngay) return 'sap-toi'
    if (k.denNgay && k.denNgay < ngay) return 'het-han'
    return 'trong-mua'
}

// ─── Chọn khung ─────────────────────────────────────────────────────────────────

/**
 * Khung dùng cho MỘT gian vào MỘT ngày. Thứ tự thắng: ưu tiên cao hơn → khung THEO MÙA (có ngày) thắng khung quanh năm
 * → khung riêng gian thắng khung chung → mùa bắt đầu gần nhất → tải lên sau cùng. channelId null (xem thử không chọn
 * gian) ⇒ chỉ xét khung áp dụng mọi gian.
 */
export function khungHieuLuc(ds: KhungAnh[], channelId: string | null, ngay: string): KhungAnh | null {
    const hop = ds.filter(k => trangThaiKhung(k, ngay) === 'trong-mua'
        && (!k.kenh || !k.kenh.length || (channelId != null && k.kenh.includes(channelId))))
    hop.sort((a, b) => (Number(b.uuTien) || 0) - (Number(a.uuTien) || 0)
        || Number(!!(b.tuNgay || b.denNgay)) - Number(!!(a.tuNgay || a.denNgay))
        || Number(!!b.kenh?.length) - Number(!!a.kenh?.length)
        || String(b.tuNgay || '').localeCompare(String(a.tuNgay || ''))
        || String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    return hop[0] || null
}

// ─── Dò ảnh (thuần, kiểm được) ──────────────────────────────────────────────────

type Rgba = Uint8Array | Uint8ClampedArray

/** Ô trong suốt LỚN NHẤT của khung trên lưới ≤ 200 ô mỗi cạnh (ô vuông `buoc` điểm ảnh), loang 4 hướng. `nhan` = số vùng
 *  của từng ô (vùng lớn nhất là `tot.so`). Vùng nhỏ hơn TY_LE_VUNG_TRONG_TOI_THIEU ⇒ null (khung kín). */
function oTrongLonNhat(rgba: Rgba, w: number, h: number, nguongAlpha: number) {
    if (!(w > 0 && h > 0) || rgba.length < w * h * 4) return null
    const buoc = Math.max(1, Math.ceil(Math.max(w, h) / 200))
    const gw = Math.ceil(w / buoc), gh = Math.ceil(h / buoc)
    const trong = new Uint8Array(gw * gh)
    for (let gy = 0; gy < gh; gy++) {
        const py = Math.min(h - 1, gy * buoc + (buoc >> 1))
        for (let gx = 0; gx < gw; gx++) {
            const px = Math.min(w - 1, gx * buoc + (buoc >> 1))
            if (rgba[(py * w + px) * 4 + 3] < nguongAlpha) trong[gy * gw + gx] = 1
        }
    }
    const nhan = new Int32Array(gw * gh)
    const hang = new Int32Array(gw * gh)
    let tot = { so: 0, co: 0, x0: 0, y0: 0, x1: 0, y1: 0 }
    let so = 0
    for (let i = 0; i < gw * gh; i++) {
        if (!trong[i] || nhan[i]) continue
        so++
        let dau = 0, cuoi = 0
        hang[cuoi++] = i
        nhan[i] = so
        const v = { so, co: 0, x0: gw, y0: gh, x1: -1, y1: -1 }
        while (dau < cuoi) {
            const o = hang[dau++]
            const x = o % gw, y = (o - x) / gw
            v.co++
            if (x < v.x0) v.x0 = x
            if (x > v.x1) v.x1 = x
            if (y < v.y0) v.y0 = y
            if (y > v.y1) v.y1 = y
            const ke = [x > 0 ? o - 1 : -1, x < gw - 1 ? o + 1 : -1, y > 0 ? o - gw : -1, y < gh - 1 ? o + gw : -1]
            for (const k of ke) if (k >= 0 && trong[k] && !nhan[k]) { nhan[k] = so; hang[cuoi++] = k }
        }
        if (v.co > tot.co) tot = v
    }
    if (tot.co < TY_LE_VUNG_TRONG_TOI_THIEU * gw * gh) return null
    return { buoc, gw, gh, nhan, tot }
}

/** Ô lưới [x0..x1] × [y0..y1] → vùng theo tỷ lệ 0..1 của ảnh. */
function vungTuO(x0: number, y0: number, x1: number, y1: number, buoc: number, w: number, h: number): Vung {
    const x = (x0 * buoc) / w, y = (y0 * buoc) / h
    const x2 = Math.min(w, (x1 + 1) * buoc) / w, y2 = Math.min(h, (y1 + 1) * buoc) / h
    return { x: tron4(x), y: tron4(y), w: tron4(x2 - x), h: tron4(y2 - y) }
}

/**
 * Vùng trong suốt LỚN NHẤT của khung = chỗ đặt sản phẩm khi sản phẩm nằm DƯỚI khung (khung bao của ô). Ô nhỏ hơn
 * TY_LE_VUNG_TRONG_TOI_THIEU ⇒ null (khung kín).
 */
export function doVungTrong(rgba: Rgba, w: number, h: number, nguongAlpha = 24): Vung | null {
    const o = oTrongLonNhat(rgba, w, h, nguongAlpha)
    return o ? vungTuO(o.tot.x0, o.tot.y0, o.tot.x1, o.tot.y1, o.buoc, w, h) : null
}

/**
 * Chỗ đặt ẢNH KHÔNG NỀN trong ô trong suốt: hình chữ nhật nằm TRỌN trong ô mà sản phẩm tỷ lệ `tyLeSp` (rộng / cao) đặt
 * vào được TO NHẤT. Ô tròn, ô vòm, ô bo góc: đặt theo khung bao của ô thì góc sản phẩm bị viền khung che (thử 10/12/2026
 * với khung Tết ô tròn). Duyệt mọi hình chữ nhật cực đại theo từng hàng đáy (hình chữ nhật lớn nhất dưới biểu đồ cột);
 * hoà điểm ⇒ diện tích lớn hơn, rồi gần tâm ô hơn. null = khung kín.
 */
export function vungDatTrongO(rgba: Rgba, w: number, h: number, tyLeSp: number, nguongAlpha = 24): Vung | null {
    const o = oTrongLonNhat(rgba, w, h, nguongAlpha)
    if (!o) return null
    const { buoc, gw, nhan, tot } = o
    const r = Number.isFinite(tyLeSp) && tyLeSp > 0 ? tyLeSp : 1
    const tamX = (tot.x0 + tot.x1 + 1) / 2, tamY = (tot.y0 + tot.y1 + 1) / 2
    const cot = new Int32Array(gw)
    const ngan = new Int32Array(gw + 1)
    let best = { diem: 0, dt: 0, lech: Infinity, x0: 0, y0: 0, x1: -1, y1: -1 }
    for (let y = tot.y0; y <= tot.y1; y++) {
        for (let x = 0; x < gw; x++) cot[x] = nhan[y * gw + x] === tot.so ? cot[x] + 1 : 0
        let dinh = 0
        for (let x = 0; x <= gw; x++) {
            const cao = x < gw ? cot[x] : 0
            while (dinh > 0 && cot[ngan[dinh - 1]] >= cao) {
                const hc = cot[ngan[--dinh]]
                if (hc <= 0) continue
                const trai = dinh > 0 ? ngan[dinh - 1] + 1 : 0
                const rongO = x - trai
                const diem = Math.min(rongO / r, hc)          // cạnh cao của sản phẩm khi đặt vừa hình rongO × hc
                const dt = rongO * hc
                const lech = Math.abs((trai + x) / 2 - tamX) + Math.abs(y + 1 - hc / 2 - tamY)
                if (diem > best.diem + 1e-9 || (Math.abs(diem - best.diem) <= 1e-9 && (dt > best.dt || (dt === best.dt && lech < best.lech)))) {
                    best = { diem, dt, lech, x0: trai, x1: x - 1, y0: y - hc + 1, y1: y }
                }
            }
            ngan[dinh++] = x
        }
    }
    return best.x1 < 0 ? null : vungTuO(best.x0, best.y0, best.x1, best.y1, buoc, w, h)
}

/** Khung bao các điểm ảnh CÓ HÌNH (alpha > ngưỡng) + tỷ lệ phủ. null = ảnh trong suốt hết. */
export function hopAlpha(rgba: Rgba, w: number, h: number, nguong = 16): (Hop & { phu: number }) | null {
    let x0 = w, y0 = h, x1 = -1, y1 = -1, co = 0
    for (let y = 0; y < h; y++) {
        const hang = y * w * 4
        for (let x = 0; x < w; x++) {
            if (rgba[hang + x * 4 + 3] > nguong) {
                co++
                if (x < x0) x0 = x
                if (x > x1) x1 = x
                if (y < y0) y0 = y
                if (y > y1) y1 = y
            }
        }
    }
    if (x1 < 0) return null
    return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1, phu: co / (w * h) }
}

/** Đặt sản phẩm vào khung: chế độ thật, vùng thật, và hình chữ nhật đích (điểm ảnh) — vừa khít, giữ tỷ lệ, ở giữa vùng. */
export function cheDoThat(k: Pick<KhungAnh, 'cheDo' | 'vungTrong'>): 'duoi-khung' | 'tren-khung' {
    return k.cheDo === 'tu-dong' || !k.cheDo ? (k.vungTrong ? 'duoi-khung' : 'tren-khung') : k.cheDo
}

export function tinhBoCuc(o: {
    rong: number; cao: number
    khung: Pick<KhungAnh, 'cheDo' | 'vung' | 'vungTrong'>
    hopSp: Hop
    laKhongNen: boolean
    /** hình chữ nhật nằm TRỌN trong ô trong suốt (vungDatTrongO) — ảnh không nền dưới khung đặt vào đây, không theo khung bao ô */
    vungLot?: Vung | null
}): { cheDo: 'duoi-khung' | 'tren-khung'; vung: Vung; dich: Hop } {
    const k = o.khung
    const cheDo = cheDoThat(k)
    const tay = chuanVung(k.vung)
    const vungO = tay || (cheDo === 'duoi-khung' ? chuanVung(k.vungTrong) : null) || VUNG_MAC_DINH
    // vùng vẽ tay luôn thắng; ảnh gốc (có nền) lấp khung bao của ô — góc ảnh khuất sau viền trông như ảnh cắt khung
    const vung = !tay && o.laKhongNen && cheDo === 'duoi-khung' ? (chuanVung(o.vungLot) || vungO) : vungO
    const bx = vung.x * o.rong, by = vung.y * o.cao, bw = vung.w * o.rong, bh = vung.h * o.cao
    // ảnh không nền: chừa lề 6% cho sản phẩm "thở"; ảnh gốc (có nền riêng) thì lấp vừa vùng
    const dem = o.laKhongNen ? 0.06 * Math.min(bw, bh) : 0
    const sw = Math.max(1, o.hopSp.w), sh = Math.max(1, o.hopSp.h)
    const tyLe = Math.min((bw - 2 * dem) / sw, (bh - 2 * dem) / sh)
    const dw = sw * tyLe, dh = sh * tyLe
    return {
        cheDo, vung,
        dich: { x: Math.round(bx + (bw - dw) / 2), y: Math.round(by + (bh - dh) / 2), w: Math.max(1, Math.round(dw)), h: Math.max(1, Math.round(dh)) },
    }
}

export function chuanVung(v: any): Vung | null {
    if (!v || typeof v !== 'object') return null
    const x = Number(v.x), y = Number(v.y), w = Number(v.w), h = Number(v.h)
    if (![x, y, w, h].every(Number.isFinite)) return null
    if (x < 0 || y < 0 || w <= 0.02 || h <= 0.02 || x + w > 1.0001 || y + h > 1.0001) return null
    return { x: tron4(x), y: tron4(y), w: tron4(Math.min(w, 1 - x)), h: tron4(Math.min(h, 1 - y)) }
}

export function chuanMau(s: unknown): string | null {
    const m = String(s ?? '').trim()
    return /^#[0-9a-fA-F]{6}$/.test(m) ? m.toUpperCase() : null
}

function tron4(n: number): number { return Math.round(n * 10000) / 10000 }

// ─── Thư viện ảnh (nạp lười) ────────────────────────────────────────────────────

let napCanvasHua: Promise<any> | null = null
export function napCanvas(): Promise<any> {
    if (!napCanvasHua) {
        napCanvasHua = import('@napi-rs/canvas').then((m: any) => m?.createCanvas ? m : m?.default)
            .catch((e: any) => { napCanvasHua = null; throw new LoiKhungAnh(`Máy chủ chưa ghép ảnh được (thiếu thư viện ảnh): ${String(e?.message || e).slice(0, 200)}`, 503) })
    }
    return napCanvasHua
}

async function moAnh(buf: Buffer, ten: string): Promise<any> {
    const { loadImage } = await napCanvas()
    try {
        const img = await loadImage(buf)
        if (!(img?.width > 0 && img?.height > 0)) throw new Error('ảnh rỗng')
        return img
    } catch (e: any) {
        throw new LoiKhungAnh(`Không đọc được ${ten}: ${String(e?.message || e).slice(0, 160)}`)
    }
}

/** Điểm ảnh RGBA của một ảnh (thu nhỏ về tối đa `canhToiDa` cạnh dài cho nhanh). */
async function diemAnh(img: any, canhToiDa = 0): Promise<{ rgba: Uint8ClampedArray; w: number; h: number; tyLe: number }> {
    const { createCanvas } = await napCanvas()
    const tyLe = canhToiDa > 0 ? Math.min(1, canhToiDa / Math.max(img.width, img.height)) : 1
    const w = Math.max(1, Math.round(img.width * tyLe)), h = Math.max(1, Math.round(img.height * tyLe))
    const c = createCanvas(w, h)
    const ctx = c.getContext('2d')
    ctx.drawImage(img, 0, 0, w, h)
    return { rgba: ctx.getImageData(0, 0, w, h).data, w, h, tyLe }
}

/** Đọc khung vừa tải lên: cỡ, có trong suốt không, vùng trong suốt lớn nhất. */
export async function docKhungMoi(buf: Buffer): Promise<{ rong: number; cao: number; vungTrong: Vung | null; coTrongSuot: boolean }> {
    if (!laPng(buf)) throw new LoiKhungAnh('Khung phải là ảnh PNG (để giữ được phần trong suốt)')
    const img = await moAnh(buf, 'khung')
    const rong = img.width, cao = img.height
    if (Math.min(rong, cao) < CANH_TOI_THIEU) throw new LoiKhungAnh(`Khung ${rong}×${cao} nhỏ quá — cần cạnh ngắn ≥ ${CANH_TOI_THIEU} điểm ảnh để ảnh bìa không bị mờ`)
    if (Math.max(rong, cao) > CANH_TOI_DA_KHUNG) throw new LoiKhungAnh(`Khung ${rong}×${cao} lớn quá — tối đa ${CANH_TOI_DA_KHUNG} điểm ảnh mỗi cạnh`)
    const d = await diemAnh(img, 800)
    let coTrongSuot = false
    for (let i = 3; i < d.rgba.length; i += 16) if (d.rgba[i] < 250) { coTrongSuot = true; break }
    return { rong, cao, vungTrong: coTrongSuot ? doVungTrong(d.rgba, d.w, d.h) : null, coTrongSuot }
}

/** Đọc ảnh không nền gửi lên: phải là PNG có phần trong suốt và còn hình sản phẩm. Trả khung bao (điểm ảnh gốc). */
export async function docAnhKhongNenMoi(buf: Buffer): Promise<{ rong: number; cao: number; hop: Hop }> {
    if (!laPng(buf)) throw new LoiKhungAnh('Ảnh không nền phải là PNG trong suốt')
    const img = await moAnh(buf, 'ảnh không nền')
    if (Math.max(img.width, img.height) > CANH_TOI_DA_KHUNG) throw new LoiKhungAnh(`Ảnh ${img.width}×${img.height} lớn quá — tối đa ${CANH_TOI_DA_KHUNG} điểm ảnh mỗi cạnh`)
    const d = await diemAnh(img, 1200)
    const h = hopAlpha(d.rgba, d.w, d.h)
    if (!h) throw new LoiKhungAnh('Ảnh trong suốt hoàn toàn — không còn hình sản phẩm')
    if (h.phu > 0.995) throw new LoiKhungAnh('Ảnh này không có phần trong suốt — chưa phải ảnh đã tách nền')
    if (h.phu < 0.002) throw new LoiKhungAnh('Hình sản phẩm còn lại quá nhỏ — bản tách có vẻ hỏng')
    const k = 1 / d.tyLe
    const x = Math.max(0, Math.floor(h.x * k)), y = Math.max(0, Math.floor(h.y * k))
    return {
        rong: img.width, cao: img.height,
        hop: { x, y, w: Math.min(img.width - x, Math.ceil(h.w * k) + 1), h: Math.min(img.height - y, Math.ceil(h.h * k) + 1) },
    }
}

export function laPng(buf: Buffer): boolean {
    return buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
}

/**
 * GHÉP ảnh bìa: nền màu → (khung làm nền nếu sản phẩm nằm TRÊN) → sản phẩm → (khung đè lên nếu sản phẩm nằm DƯỚI).
 * Xuất JPEG 90 (sàn không cần trong suốt; JPEG nhẹ hơn PNG nhiều lần với ảnh có ảnh chụp).
 */
export async function ghepAnhBia(o: {
    khung: Buffer
    khungTt: Pick<KhungAnh, 'cheDo' | 'vung' | 'vungTrong' | 'mauNen'>
    anhSp: Buffer
    laKhongNen: boolean
    /** khung bao hình sản phẩm (điểm ảnh của ảnh gốc) đã đo lúc nhận ảnh không nền; trống thì đo lại */
    hopSp?: Hop | null
}): Promise<{ buf: Buffer; rong: number; cao: number; cheDo: 'duoi-khung' | 'tren-khung'; vung: Vung; dich: Hop }> {
    const { createCanvas } = await napCanvas()
    const [imgK, imgS] = await Promise.all([moAnh(o.khung, 'khung'), moAnh(o.anhSp, 'ảnh sản phẩm')])
    const tyLe = Math.min(1, CANH_XUAT_TOI_DA / Math.max(imgK.width, imgK.height))
    const rong = Math.round(imgK.width * tyLe), cao = Math.round(imgK.height * tyLe)

    let hop: Hop = { x: 0, y: 0, w: imgS.width, h: imgS.height }
    if (o.laKhongNen) {
        const daDo = o.hopSp && o.hopSp.w > 0 && o.hopSp.h > 0
            && o.hopSp.x + o.hopSp.w <= imgS.width + 1 && o.hopSp.y + o.hopSp.h <= imgS.height + 1 ? o.hopSp : null
        if (daDo) hop = { x: daDo.x, y: daDo.y, w: Math.min(daDo.w, imgS.width - daDo.x), h: Math.min(daDo.h, imgS.height - daDo.y) }
        else {
            const d = await diemAnh(imgS, 1200)
            const h = hopAlpha(d.rgba, d.w, d.h)
            if (!h) throw new LoiKhungAnh('Ảnh không nền trong suốt hoàn toàn')
            const k = 1 / d.tyLe
            const x = Math.max(0, Math.floor(h.x * k)), y = Math.max(0, Math.floor(h.y * k))
            hop = { x, y, w: Math.min(imgS.width - x, Math.ceil(h.w * k) + 1), h: Math.min(imgS.height - y, Math.ceil(h.h * k) + 1) }
        }
    }
    let vungLot: Vung | null = null
    if (o.laKhongNen && !chuanVung(o.khungTt.vung) && cheDoThat(o.khungTt) === 'duoi-khung') {
        const d = await diemAnh(imgK, 400)
        vungLot = vungDatTrongO(d.rgba, d.w, d.h, hop.w / Math.max(1, hop.h))
    }
    const bc = tinhBoCuc({ rong, cao, khung: o.khungTt, hopSp: hop, laKhongNen: o.laKhongNen, vungLot })

    const c = createCanvas(rong, cao)
    const ctx = c.getContext('2d')
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.fillStyle = chuanMau(o.khungTt.mauNen) || '#FFFFFF'
    ctx.fillRect(0, 0, rong, cao)
    if (bc.cheDo === 'tren-khung') ctx.drawImage(imgK, 0, 0, rong, cao)
    ctx.drawImage(imgS, hop.x, hop.y, hop.w, hop.h, bc.dich.x, bc.dich.y, bc.dich.w, bc.dich.h)
    if (bc.cheDo === 'duoi-khung') ctx.drawImage(imgK, 0, 0, rong, cao)
    const buf: Buffer = await c.encode('jpeg', 90)
    return { buf, rong, cao, ...bc }
}

/** Sản phẩm MẪU cho nút «xem thử» khi chưa chọn mã: hộp xám có bóng, nền trong suốt (không chữ — tránh lệ thuộc phông). */
export async function anhMau(): Promise<Buffer> {
    const { createCanvas } = await napCanvas()
    const c = createCanvas(800, 800)
    const ctx = c.getContext('2d')
    ctx.clearRect(0, 0, 800, 800)
    ctx.fillStyle = 'rgba(0,0,0,0.18)'
    ctx.beginPath(); ctx.ellipse(400, 690, 230, 34, 0, 0, Math.PI * 2); ctx.fill()
    const g = ctx.createLinearGradient(200, 150, 600, 650)
    g.addColorStop(0, '#9AA3AF'); g.addColorStop(1, '#4B5563')
    ctx.fillStyle = g
    ctx.beginPath(); ctx.roundRect(220, 150, 360, 520, 36); ctx.fill()
    ctx.fillStyle = '#E5E7EB'
    ctx.beginPath(); ctx.roundRect(270, 210, 260, 150, 18); ctx.fill()
    ctx.fillStyle = '#F59E0B'
    ctx.beginPath(); ctx.arc(400, 520, 70, 0, Math.PI * 2); ctx.fill()
    return c.encode('png')
}

// ─── Tải ảnh ────────────────────────────────────────────────────────────────────

/** Tải một ảnh về bộ nhớ (JPG/PNG/WEBP), có hạn giờ + trần dung lượng, chặn link trỏ vào mạng nội bộ. */
export async function taiAnhVe(url: string): Promise<Buffer> {
    if (!/^https?:\/\//i.test(url) || laDiaChiNoiBo(url)) throw new LoiKhungAnh('link ảnh không hợp lệ')
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), 20_000)
    try {
        const r = await fetch(url, { signal: ac.signal, redirect: 'follow' })
        if (!r.ok) throw new LoiKhungAnh(`tải ảnh lỗi HTTP ${r.status}`)
        const buf = Buffer.from(await r.arrayBuffer())
        if (buf.length > TOI_DA_BYTE_ANH) throw new LoiKhungAnh(`ảnh ${(buf.length / 1048576).toFixed(1)}MB > 10MB`)
        return buf
    } catch (e: any) {
        if (e instanceof LoiKhungAnh) throw e
        throw new LoiKhungAnh(`không tải được ảnh: ${String(e?.name === 'AbortError' ? 'quá 20 giây' : e?.message || e).slice(0, 160)}`)
    } finally {
        clearTimeout(t)
    }
}

// ─── Kho tệp (bucket công khai, cùng chỗ ảnh sản phẩm) ──────────────────────────

export interface KhoTep {
    luu(ten: string, buf: Buffer, loai: string): Promise<string>
    /** url công khai nếu tệp đã có, không thì null */
    co(ten: string): Promise<string | null>
    xoa(url: string): Promise<void>
}

const BUCKET = process.env.PRODUCT_IMAGE_BUCKET || 'kengi-tech-assets'
const GOC = `https://storage.googleapis.com/${BUCKET}/`
let khoGcsNho: KhoTep | null = null
let khoThu: KhoTep | null = null

/** Bộ kiểm thay kho tệp bằng bản trong bộ nhớ (không đụng bucket thật). */
export function datKhoTepThu(k: KhoTep | null): void { khoThu = k }

export function khoTep(): KhoTep {
    if (khoThu) return khoThu
    if (!khoGcsNho) {
        let bk: any = null
        const bucket = () => {
            if (!bk) {
                // eslint-disable-next-line @typescript-eslint/no-var-requires
                const { Storage } = require('@google-cloud/storage')
                bk = new Storage().bucket(BUCKET)
            }
            return bk
        }
        khoGcsNho = {
            async luu(ten, buf, loai) {
                await bucket().file(ten).save(buf, { resumable: false, contentType: loai, metadata: { cacheControl: 'public, max-age=31536000, immutable' } })
                return GOC + ten
            },
            async co(ten) {
                const [co] = await bucket().file(ten).exists()
                return co ? GOC + ten : null
            },
            async xoa(url) {
                // chỉ xoá tệp do phần này đặt (khung / ảnh không nền / ảnh bìa) — link ngoài thì thôi
                if (!url.startsWith(GOC)) return
                const ten = url.slice(GOC.length)
                if (!/^(khung-anh|anh-bia)\/|^anh-sp\/[a-z0-9_]+\/[^/]+\/khong-nen-/.test(ten)) return
                await bucket().file(ten).delete({ ignoreNotFound: true })
            },
        }
    }
    return khoGcsNho
}

export function schemaCua(prisma: any): string {
    const s = String(prisma?.__schema || '')
    if (!/^[a-z0-9_]+$/.test(s)) throw new LoiKhungAnh('Không xác định được cửa hàng', 500)
    return s
}

function maNgauNhien(n = 6): string { return crypto.randomBytes(n).toString('hex') }

// ─── Bảng tạo lười ──────────────────────────────────────────────────────────────

export const DDL_KHUNG_ANH = [
    `CREATE TABLE IF NOT EXISTS "KhungAnh" (
        id TEXT PRIMARY KEY, ten TEXT NOT NULL, url TEXT NOT NULL, rong INT NOT NULL, cao INT NOT NULL,
        "cheDo" TEXT NOT NULL DEFAULT 'tu-dong', vung JSONB, "vungTrong" JSONB, "mauNen" TEXT NOT NULL DEFAULT '#FFFFFF',
        "tuNgay" TEXT, "denNgay" TEXT, kenh JSONB, "uuTien" INT NOT NULL DEFAULT 0, "dangBat" BOOLEAN NOT NULL DEFAULT true,
        "nguoiTao" TEXT, "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(), "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now())`,
    `CREATE TABLE IF NOT EXISTS "AnhKhongNen" (
        "productId" TEXT PRIMARY KEY, url TEXT, "anhGoc" TEXT, nguon TEXT NOT NULL, hop JSONB, rong INT, cao INT, loi TEXT,
        "nguoiTao" TEXT, "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now())`,
    `CREATE TABLE IF NOT EXISTS "MayTachNen" (
        id TEXT PRIMARY KEY, ten TEXT, "thongTin" JSONB, "lanCuoi" TIMESTAMPTZ NOT NULL DEFAULT now())`,
]
const bangSan = new Set<string>()
const bangDangTao = new Map<string, Promise<void>>()

/** Tạo ba bảng lần đầu dùng. Trang mở gọi song song nhiều hàm cùng lúc ⇒ dùng chung MỘT lượt tạo; hai máy chủ cùng tạo một
 *  lúc thì Postgres có thể báo trùng (pg_type / already exists) dù IF NOT EXISTS — bảng đã có là được, không coi là lỗi. */
export async function damBaoBangKhung(prisma: any): Promise<void> {
    const sc = String(prisma?.__schema || 'mac-dinh')
    if (bangSan.has(sc)) return
    let dang = bangDangTao.get(sc)
    if (!dang) {
        dang = (async () => {
            for (const cau of DDL_KHUNG_ANH) {
                try { await prisma.$executeRawUnsafe(cau) } catch (e: any) {
                    const m = String(e?.message || e)
                    if (!/already exists|pg_type_typname_nsp_index|42P07|23505/.test(m)) throw e
                }
            }
            bangSan.add(sc)
        })().finally(() => bangDangTao.delete(sc))
        bangDangTao.set(sc, dang)
    }
    await dang
}

/** Đường đọc nền (đăng hàng): bảng chưa có ⇒ coi như chưa có khung, KHÔNG tạo bảng, không để Prisma in lỗi ra log. */
async function coBangKhung(prisma: any): Promise<boolean> {
    const sc = String(prisma?.__schema || 'mac-dinh')
    if (bangSan.has(sc)) return true
    const r: any[] = await prisma.$queryRawUnsafe(`SELECT to_regclass('"KhungAnh"') IS NOT NULL AS co, to_regclass('"AnhKhongNen"') IS NOT NULL AS co2`)
    if (r?.[0]?.co && r?.[0]?.co2) { bangSan.add(sc); return true }
    return false
}

function iso(d: any): string {
    if (!d) return ''
    const t = d instanceof Date ? d : new Date(d)
    return isNaN(t.getTime()) ? String(d) : t.toISOString()
}

function json(v: any): any {
    if (v == null) return null
    if (typeof v === 'string') { try { return JSON.parse(v) } catch { return null } }
    return v
}

export function dongKhung(r: any): KhungAnh {
    const kenh = json(r.kenh)
    return {
        id: String(r.id), ten: String(r.ten || ''), url: String(r.url || ''),
        rong: Number(r.rong) || 0, cao: Number(r.cao) || 0,
        cheDo: (['tu-dong', 'duoi-khung', 'tren-khung'].includes(r.cheDo) ? r.cheDo : 'tu-dong') as CheDo,
        vung: chuanVung(json(r.vung)), vungTrong: chuanVung(json(r.vungTrong)),
        mauNen: chuanMau(r.mauNen) || '#FFFFFF',
        tuNgay: laNgay(r.tuNgay) ? r.tuNgay : null, denNgay: laNgay(r.denNgay) ? r.denNgay : null,
        kenh: Array.isArray(kenh) ? kenh.map(String).filter(Boolean) : null,
        uuTien: Number(r.uuTien) || 0, dangBat: r.dangBat !== false,
        nguoiTao: r.nguoiTao ?? null, createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt),
    }
}

export function dongAnhKhongNen(r: any): AnhKhongNen {
    const hop = json(r.hop)
    return {
        productId: String(r.productId), url: r.url || null, anhGoc: r.anhGoc || null,
        nguon: (NGUON_ANH_KHONG_NEN as readonly string[]).includes(r.nguon) ? r.nguon : 'loi',
        hop: hop && [hop.x, hop.y, hop.w, hop.h].every((n: any) => Number.isFinite(Number(n))) ? { x: +hop.x, y: +hop.y, w: +hop.w, h: +hop.h } : null,
        rong: r.rong == null ? null : Number(r.rong), cao: r.cao == null ? null : Number(r.cao),
        loi: r.loi || null, nguoiTao: r.nguoiTao ?? null, updatedAt: iso(r.updatedAt),
    }
}

export async function docDanhSachKhung(prisma: any): Promise<KhungAnh[]> {
    await damBaoBangKhung(prisma)
    const r: any[] = await prisma.$queryRawUnsafe(`SELECT * FROM "KhungAnh" ORDER BY "createdAt" DESC LIMIT 500`)
    return r.map(dongKhung)
}

export async function docMotKhung(prisma: any, id: string): Promise<KhungAnh | null> {
    await damBaoBangKhung(prisma)
    const r: any[] = await prisma.$queryRawUnsafe(`SELECT * FROM "KhungAnh" WHERE id = $1`, id)
    return r[0] ? dongKhung(r[0]) : null
}

// ─── Kho khung: thêm / sửa / xoá ────────────────────────────────────────────────

export type ThongTinKhung = Partial<Pick<KhungAnh, 'ten' | 'cheDo' | 'vung' | 'mauNen' | 'tuNgay' | 'denNgay' | 'kenh' | 'uuTien' | 'dangBat'>>

/** Soát + chuẩn hoá phần chữ của khung (form gửi). Trường undefined = giữ nguyên; null = bỏ (ngày, vùng, gian). */
export function soatThongTinKhung(b: any, kenhCo: Set<string> | null): ThongTinKhung {
    const ra: ThongTinKhung = {}
    if (b?.ten !== undefined) {
        const ten = String(b.ten ?? '').trim().replace(/\s+/g, ' ')
        if (!ten) throw new LoiKhungAnh('Đặt tên cho khung (vd: «Tết 2027», «Sale 12.12»)')
        if (ten.length > 80) throw new LoiKhungAnh('Tên khung tối đa 80 ký tự')
        ra.ten = ten
    }
    if (b?.cheDo !== undefined) {
        if (!['tu-dong', 'duoi-khung', 'tren-khung'].includes(b.cheDo)) throw new LoiKhungAnh('Cách đặt sản phẩm không hợp lệ')
        ra.cheDo = b.cheDo
    }
    if (b?.vung !== undefined) {
        // form multipart gửi vùng dạng chuỗi JSON; '' = bỏ vùng chỉnh tay
        let vg = b.vung
        if (typeof vg === 'string') { try { vg = vg.trim() ? JSON.parse(vg) : null } catch { vg = 'hỏng' } }
        if (vg === null) ra.vung = null
        else {
            const v = chuanVung(vg)
            if (!v) throw new LoiKhungAnh('Vùng đặt sản phẩm không hợp lệ')
            ra.vung = v
        }
    }
    if (b?.mauNen !== undefined) {
        const m = chuanMau(b.mauNen)
        if (!m) throw new LoiKhungAnh('Màu nền phải dạng #RRGGBB')
        ra.mauNen = m
    }
    for (const f of ['tuNgay', 'denNgay'] as const) {
        if (b?.[f] === undefined) continue
        const v = b[f] === null || b[f] === '' ? null : String(b[f])
        if (v !== null && !laNgay(v)) throw new LoiKhungAnh(`${f === 'tuNgay' ? 'Từ ngày' : 'Đến ngày'} không hợp lệ (YYYY-MM-DD)`)
        ra[f] = v
    }
    if (b?.kenh !== undefined) {
        let k = b.kenh
        if (typeof k === 'string') { try { k = JSON.parse(k) } catch { k = k.split(',') } }
        if (k === null || (Array.isArray(k) && !k.length)) ra.kenh = null
        else {
            if (!Array.isArray(k)) throw new LoiKhungAnh('Danh sách gian không hợp lệ')
            const ds = [...new Set(k.map((x: any) => String(x || '').trim()).filter(Boolean))] as string[]
            if (kenhCo) {
                const la = ds.filter(x => !kenhCo.has(x))
                if (la.length) throw new LoiKhungAnh(`Không thấy gian: ${la.slice(0, 3).join(', ')}`)
            }
            ra.kenh = ds.length ? ds : null
        }
    }
    if (b?.uuTien !== undefined) {
        const u = Math.round(Number(b.uuTien))
        if (!Number.isFinite(u) || u < -100 || u > 100) throw new LoiKhungAnh('Ưu tiên là số từ -100 tới 100')
        ra.uuTien = u
    }
    if (b?.dangBat !== undefined) ra.dangBat = b.dangBat === true || b.dangBat === 'true' || b.dangBat === 1 || b.dangBat === '1'
    return ra
}

export function soatKhoangNgay(tuNgay: string | null, denNgay: string | null): void {
    if (tuNgay && denNgay && denNgay < tuNgay) throw new LoiKhungAnh('«Đến ngày» phải sau hoặc bằng «Từ ngày»')
}

export async function themKhung(prisma: any, o: { buf: Buffer; tt: ThongTinKhung; nguoi: string | null; kho?: KhoTep }): Promise<KhungAnh> {
    const kho = o.kho || khoTep()
    const sc = schemaCua(prisma)
    if (!o.tt.ten) throw new LoiKhungAnh('Đặt tên cho khung')
    soatKhoangNgay(o.tt.tuNgay ?? null, o.tt.denNgay ?? null)
    const doc = await docKhungMoi(o.buf)
    await damBaoBangKhung(prisma)
    const id = 'ka_' + maNgauNhien(8)
    const url = await kho.luu(`khung-anh/${sc}/${id}-${maNgauNhien(3)}.png`, o.buf, 'image/png')
    await prisma.$executeRawUnsafe(
        `INSERT INTO "KhungAnh" (id, ten, url, rong, cao, "cheDo", vung, "vungTrong", "mauNen", "tuNgay", "denNgay", kenh, "uuTien", "dangBat", "nguoiTao")
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11, $12::jsonb, $13, $14, $15)`,
        id, o.tt.ten, url, doc.rong, doc.cao, o.tt.cheDo || 'tu-dong',
        o.tt.vung ? JSON.stringify(o.tt.vung) : null, doc.vungTrong ? JSON.stringify(doc.vungTrong) : null,
        o.tt.mauNen || '#FFFFFF', o.tt.tuNgay ?? null, o.tt.denNgay ?? null,
        o.tt.kenh?.length ? JSON.stringify(o.tt.kenh) : null, o.tt.uuTien ?? 0, o.tt.dangBat !== false, o.nguoi)
    const k = await docMotKhung(prisma, id)
    if (!k) throw new LoiKhungAnh('Lưu khung xong nhưng đọc lại không thấy', 500)
    return k
}

export async function suaKhung(prisma: any, id: string, tt: ThongTinKhung): Promise<KhungAnh> {
    const cu = await docMotKhung(prisma, id)
    if (!cu) throw new LoiKhungAnh('Không thấy khung', 404)
    soatKhoangNgay(tt.tuNgay !== undefined ? tt.tuNgay : cu.tuNgay, tt.denNgay !== undefined ? tt.denNgay : cu.denNgay)
    const sets: string[] = []
    const gt: any[] = []
    const dat = (cot: string, v: any, ep = '') => { gt.push(v); sets.push(`"${cot}" = $${gt.length}${ep}`) }
    if (tt.ten !== undefined) dat('ten', tt.ten)
    if (tt.cheDo !== undefined) dat('cheDo', tt.cheDo)
    if (tt.vung !== undefined) dat('vung', tt.vung ? JSON.stringify(tt.vung) : null, '::jsonb')
    if (tt.mauNen !== undefined) dat('mauNen', tt.mauNen)
    if (tt.tuNgay !== undefined) dat('tuNgay', tt.tuNgay)
    if (tt.denNgay !== undefined) dat('denNgay', tt.denNgay)
    if (tt.kenh !== undefined) dat('kenh', tt.kenh?.length ? JSON.stringify(tt.kenh) : null, '::jsonb')
    if (tt.uuTien !== undefined) dat('uuTien', tt.uuTien)
    if (tt.dangBat !== undefined) dat('dangBat', tt.dangBat)
    if (!sets.length) return cu
    gt.push(id)
    await prisma.$executeRawUnsafe(`UPDATE "KhungAnh" SET ${sets.join(', ')}, "updatedAt" = now() WHERE id = $${gt.length}`, ...gt)
    return (await docMotKhung(prisma, id))!
}

export async function xoaKhung(prisma: any, id: string, kho?: KhoTep): Promise<void> {
    const cu = await docMotKhung(prisma, id)
    if (!cu) throw new LoiKhungAnh('Không thấy khung', 404)
    await prisma.$executeRawUnsafe(`DELETE FROM "KhungAnh" WHERE id = $1`, id)
    // Ảnh bìa đã lên sàn vẫn giữ (sàn đã chép ảnh về máy họ); chỉ xoá tệp khung gốc
    await (kho || khoTep()).xoa(cu.url).catch((e: any) => console.warn(`[KhungAnh] xoá tệp khung ${cu.url}: ${moTaLoi(e)}`))
}

// ─── Ảnh không nền ──────────────────────────────────────────────────────────────

/** Ảnh chính hiện tại của một mã (cùng thứ tự trang Thông tin sản phẩm: đại diện trước, rồi theo thứ tự tải). */
export async function anhChinhCua(prisma: any, productId: string): Promise<string | null> {
    const r = await prisma.productImage.findFirst({
        where: { productId }, orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }], select: { url: true },
    })
    return r?.url || null
}

export async function docAnhKhongNen(prisma: any, productId: string): Promise<AnhKhongNen | null> {
    await damBaoBangKhung(prisma)
    const r: any[] = await prisma.$queryRawUnsafe(`SELECT * FROM "AnhKhongNen" WHERE "productId" = $1`, productId)
    return r[0] ? dongAnhKhongNen(r[0]) : null
}

/** Bản tách này còn dùng được cho ảnh chính hiện tại không. */
export function dungDuoc(a: AnhKhongNen | null, anhChinh: string | null): boolean {
    return !!(a && a.url && anhChinh && a.anhGoc === anhChinh && (a.nguon === 'may-tach' || a.nguon === 'tai-len'))
}

async function ghiDongAnhKhongNen(prisma: any, d: Omit<AnhKhongNen, 'updatedAt'>): Promise<void> {
    await prisma.$executeRawUnsafe(
        `INSERT INTO "AnhKhongNen" ("productId", url, "anhGoc", nguon, hop, rong, cao, loi, "nguoiTao", "updatedAt")
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, now())
         ON CONFLICT ("productId") DO UPDATE SET url = EXCLUDED.url, "anhGoc" = EXCLUDED."anhGoc", nguon = EXCLUDED.nguon,
             hop = EXCLUDED.hop, rong = EXCLUDED.rong, cao = EXCLUDED.cao, loi = EXCLUDED.loi, "nguoiTao" = EXCLUDED."nguoiTao", "updatedAt" = now()`,
        d.productId, d.url, d.anhGoc, d.nguon, d.hop ? JSON.stringify(d.hop) : null, d.rong, d.cao, d.loi, d.nguoiTao)
}

/**
 * Nhận ảnh không nền (máy tách hoặc người tải). `anhGoc` = ảnh chính lúc máy lấy việc: ảnh chính đã đổi trong lúc tách
 * thì từ chối (409) — bản tách của ảnh cũ ghép vào là sai món.
 */
export async function luuAnhKhongNen(prisma: any, o: {
    productId: string; buf: Buffer; anhGoc: string | null; nguon: 'may-tach' | 'tai-len'; nguoi: string | null; kho?: KhoTep
}): Promise<AnhKhongNen> {
    const kho = o.kho || khoTep()
    const sc = schemaCua(prisma)
    if (!/^[a-z0-9]+$/i.test(o.productId)) throw new LoiKhungAnh('Mã sản phẩm không hợp lệ')
    const p = await prisma.product.findFirst({ where: { id: o.productId }, select: { id: true } })
    if (!p) throw new LoiKhungAnh('Không thấy sản phẩm', 404)
    const chinh = await anhChinhCua(prisma, o.productId)
    if (!chinh) throw new LoiKhungAnh('Sản phẩm chưa có ảnh chính')
    if (o.anhGoc && o.anhGoc !== chinh) throw new LoiKhungAnh('Ảnh chính của sản phẩm vừa đổi — tách lại theo ảnh mới', 409)
    const doc = await docAnhKhongNenMoi(o.buf)
    const cu = await docAnhKhongNen(prisma, o.productId)
    const url = await kho.luu(`anh-sp/${sc}/${o.productId}/khong-nen-${Date.now()}-${maNgauNhien(3)}.png`, o.buf, 'image/png')
    await ghiDongAnhKhongNen(prisma, {
        productId: o.productId, url, anhGoc: chinh, nguon: o.nguon, hop: doc.hop, rong: doc.rong, cao: doc.cao, loi: null, nguoiTao: o.nguoi,
    })
    if (cu?.url && cu.url !== url) await kho.xoa(cu.url).catch(() => { })
    return (await docAnhKhongNen(prisma, o.productId))!
}

/** Đánh dấu «dùng ảnh gốc» (bo-qua) hoặc «máy tách lỗi» (loi) cho ảnh chính hiện tại ⇒ máy tách nền không lấy lại mã này
 *  tới khi ảnh chính đổi hoặc người bấm tách lại. */
export async function danhDauAnhKhongNen(prisma: any, o: {
    productId: string; nguon: 'bo-qua' | 'loi'; anhGoc: string | null; loi?: string | null; nguoi: string | null; kho?: KhoTep
}): Promise<AnhKhongNen> {
    const chinh = await anhChinhCua(prisma, o.productId)
    if (!chinh) throw new LoiKhungAnh('Sản phẩm chưa có ảnh chính', 404)
    if (o.anhGoc && o.anhGoc !== chinh) throw new LoiKhungAnh('Ảnh chính của sản phẩm vừa đổi', 409)
    const cu = await docAnhKhongNen(prisma, o.productId)
    await ghiDongAnhKhongNen(prisma, {
        productId: o.productId, url: null, anhGoc: chinh, nguon: o.nguon, hop: null, rong: null, cao: null,
        loi: o.nguon === 'loi' ? String(o.loi || 'máy tách lỗi').slice(0, 300) : null, nguoiTao: o.nguoi,
    })
    if (cu?.url) await (o.kho || khoTep()).xoa(cu.url).catch(() => { })
    return (await docAnhKhongNen(prisma, o.productId))!
}

export async function xoaAnhKhongNen(prisma: any, productId: string, kho?: KhoTep): Promise<void> {
    const cu = await docAnhKhongNen(prisma, productId)
    await prisma.$executeRawUnsafe(`DELETE FROM "AnhKhongNen" WHERE "productId" = $1`, productId)
    if (cu?.url) await (kho || khoTep()).xoa(cu.url).catch(() => { })
}

const DIEU_KIEN_HANG = `p."productType" = 'goods' AND p."mergedIntoId" IS NULL AND p."bundleId" IS NULL`
/** Ảnh chính MỖI mã trong MỘT lượt quét (DISTINCT ON) — "ProductImage" không có chỉ mục productId, câu con tương quan
 *  theo từng mã sẽ quét cả bảng ảnh một lần cho mỗi mã. Thứ tự = anhChinhCua: đại diện trước, rồi id. */
const CTE_ANH_CHINH = `WITH anh_chinh AS (
            SELECT DISTINCT ON (i."productId") i."productId" AS pid, i.url AS anh
            FROM "ProductImage" i
            ORDER BY i."productId", i."isPrimary" DESC, i.id ASC)`

/** Hàng việc máy tách nền ($1 = số việc, $2 = mã bỏ qua). Xuất ra để soát cú pháp trên CSDL thật ở phiên CHỈ ĐỌC. */
export const SQL_VIEC_TACH_NEN = `${CTE_ANH_CHINH}
         SELECT p.id, p.sku, p.name, x.anh FROM "Product" p
         JOIN anh_chinh x ON x.pid = p.id
         LEFT JOIN "AnhKhongNen" a ON a."productId" = p.id
         WHERE ${DIEU_KIEN_HANG} AND (a."productId" IS NULL OR a."anhGoc" IS DISTINCT FROM x.anh)
           AND NOT (p.id = ANY($2::text[]))
         ORDER BY (p.stock > 0) DESC, p."updatedAt" DESC
         LIMIT $1`

export const SQL_DEM_ANH_KHONG_NEN = `${CTE_ANH_CHINH}
         SELECT count(*)::int AS tong,
                count(*) FILTER (WHERE a."anhGoc" = x.anh AND a.nguon IN ('may-tach','tai-len'))::int AS co,
                count(*) FILTER (WHERE a."anhGoc" = x.anh AND a.nguon = 'bo-qua')::int AS "boQua",
                count(*) FILTER (WHERE a."anhGoc" = x.anh AND a.nguon = 'loi')::int AS loi
         FROM "Product" p
         JOIN anh_chinh x ON x.pid = p.id
         LEFT JOIN "AnhKhongNen" a ON a."productId" = p.id
         WHERE ${DIEU_KIEN_HANG}`

/** Hàng việc cho máy tách nền: mã có ảnh chính mà chưa có bản tách đúng ảnh đó. Còn hàng trước, mới sửa trước. */
export async function viecTachNen(prisma: any, lim: number, boQua: string[] = []): Promise<{ productId: string; sku: string; ten: string; anhGoc: string }[]> {
    await damBaoBangKhung(prisma)
    const r: any[] = await prisma.$queryRawUnsafe(SQL_VIEC_TACH_NEN, Math.max(1, Math.min(20, Math.floor(lim) || 1)), boQua)
    return r.map(x => ({ productId: String(x.id), sku: String(x.sku || ''), ten: String(x.name || ''), anhGoc: String(x.anh) }))
}

export async function demAnhKhongNen(prisma: any): Promise<{ tong: number; co: number; boQua: number; loi: number; thieu: number }> {
    await damBaoBangKhung(prisma)
    const r: any[] = await prisma.$queryRawUnsafe(SQL_DEM_ANH_KHONG_NEN)
    const d = r[0] || {}
    const tong = Number(d.tong) || 0, co = Number(d.co) || 0, boQua = Number(d.boQua) || 0, loi = Number(d.loi) || 0
    return { tong, co, boQua, loi, thieu: Math.max(0, tong - co - boQua - loi) }
}

/** Máy tách nền báo còn sống (trang hiện «đang chạy, x phút trước»). */
export async function baoMayTachNen(prisma: any, o: { id: string; ten: string; thongTin: any }): Promise<void> {
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(o.id)) throw new LoiKhungAnh('Mã máy không hợp lệ')
    await damBaoBangKhung(prisma)
    await prisma.$executeRawUnsafe(
        `INSERT INTO "MayTachNen" (id, ten, "thongTin", "lanCuoi") VALUES ($1, $2, $3::jsonb, now())
         ON CONFLICT (id) DO UPDATE SET ten = EXCLUDED.ten, "thongTin" = EXCLUDED."thongTin", "lanCuoi" = now()`,
        o.id, String(o.ten || '').slice(0, 80), JSON.stringify(o.thongTin ?? {}).slice(0, 4000))
}

export async function docMayTachNen(prisma: any): Promise<{ id: string; ten: string; thongTin: any; lanCuoi: string }[]> {
    await damBaoBangKhung(prisma)
    const r: any[] = await prisma.$queryRawUnsafe(`SELECT * FROM "MayTachNen" WHERE "lanCuoi" > now() - interval '7 days' ORDER BY "lanCuoi" DESC LIMIT 10`)
    return r.map(x => ({ id: String(x.id), ten: String(x.ten || ''), thongTin: json(x.thongTin) || {}, lanCuoi: iso(x.lanCuoi) }))
}

// ─── Ảnh bìa cho đăng hàng ──────────────────────────────────────────────────────

export type KetQuaAnhBia = {
    url: string | null
    khung?: { id: string; ten: string }
    dungAnhKhongNen?: boolean
    /** vì sao không có ảnh bìa (không phải lỗi: chưa có khung / chưa tới mùa…) */
    lyDo?: string
}

/** Băm đầu vào ảnh bìa — cùng khung (kể cả lần sửa), cùng ảnh, cùng cách ghép ⇒ cùng tệp. */
export function bamAnhBia(k: KhungAnh, nguonAnh: string, hopSp: Hop | null): string {
    return crypto.createHash('sha1').update([
        PHIEN_BAN_GHEP, k.url, k.updatedAt, k.cheDo, JSON.stringify(k.vung), JSON.stringify(k.vungTrong), k.mauNen, nguonAnh, JSON.stringify(hopSp),
    ].join('|')).digest('hex').slice(0, 20)
}

/**
 * Ảnh bìa (khung đang hiệu lực của gian + ảnh không nền, chưa có thì ảnh chính) cho MỘT mã sắp đăng. Không có khung
 * nào hiệu lực ⇒ url null + lý do (đăng như cũ). Lỗi thật (tải ảnh, thư viện ảnh) ⇒ NÉM — người gọi quyết định.
 */
export async function anhBiaChoDang(prisma: any, o: {
    channelId: string | null; productId: string; anhChinh: string | null; ngay?: string; kho?: KhoTep; khungId?: string
}): Promise<KetQuaAnhBia> {
    if (!o.anhChinh) return { url: null, lyDo: 'chưa có ảnh chính' }
    if (!(await coBangKhung(prisma))) return { url: null, lyDo: 'chưa có khung nào' }
    // ảnh chính theo CÙNG thứ tự với lúc tách nền (đại diện trước, rồi id) — người gọi có thể đưa danh sách chưa xếp
    const anhChinh = (await anhChinhCua(prisma, o.productId)) || o.anhChinh
    const ngay = o.ngay || ngayVN()
    const ds = await docDanhSachKhung(prisma)
    const k = o.khungId ? ds.find(x => x.id === o.khungId) || null : khungHieuLuc(ds, o.channelId, ngay)
    if (!k) return { url: null, lyDo: ds.length ? `không có khung nào đang áp dụng cho gian này ngày ${ngay}` : 'chưa có khung nào' }
    const a = await docAnhKhongNen(prisma, o.productId)
    const dung = dungDuoc(a, anhChinh)
    const nguonAnh = dung ? a!.url! : anhChinh
    const hopSp = dung ? a!.hop : null
    const kho = o.kho || khoTep()
    const ten = `anh-bia/${schemaCua(prisma)}/${o.productId}/${bamAnhBia(k, nguonAnh, hopSp)}.jpg`
    const daCo = await kho.co(ten)
    if (daCo) return { url: daCo, khung: { id: k.id, ten: k.ten }, dungAnhKhongNen: dung }
    const [bufK, bufS] = await Promise.all([taiAnhVe(k.url), taiAnhVe(nguonAnh)])
    const g = await ghepAnhBia({ khung: bufK, khungTt: k, anhSp: bufS, laKhongNen: dung, hopSp })
    const url = await kho.luu(ten, g.buf, 'image/jpeg')
    return { url, khung: { id: k.id, ten: k.ten }, dungAnhKhongNen: dung }
}

/**
 * Danh sách ảnh đăng sàn khi có ảnh bìa: ảnh bìa đứng đầu, rồi các ảnh cũ (ảnh chính thật vẫn giữ ở vị trí 2 để khách
 * thấy ảnh chụp thật), cắt theo trần ảnh của sàn.
 */
export function ghepDanhSachAnh(anhBia: string | null, anh: string[], tran = 9): string[] {
    const ds = anhBia ? [anhBia, ...anh.filter(u => u !== anhBia)] : [...anh]
    return ds.slice(0, Math.max(1, tran))
}

export type HamAnhBia = (prisma: any, o: { channelId: string | null; productId: string; anhChinh: string | null }) => Promise<KetQuaAnhBia>

/**
 * Danh sách ảnh ĐĂNG SÀN kèm ảnh bìa theo khung mùa — dùng chung mọi sàn (Shopee trước; Lazada / TikTok sau).
 * KHÔNG ném: ghép hỏng ⇒ ảnh gốc + cảnh báo trong `ve` (đăng hàng vẫn chạy). `ve` gộp thẳng vào kết quả đăng / chạy thử.
 */
export async function anhDangKemBia(prisma: any, o: {
    channelId: string | null; productId: string; sku?: string; anhGoc: string[]; tran: number; anhBia?: HamAnhBia
}): Promise<{ anh: string[]; anhBia: KetQuaAnhBia | null; ve: Record<string, any> }> {
    const anhGoc = [...(o.anhGoc || [])].slice(0, Math.max(1, o.tran))
    try {
        const kq = await (o.anhBia || anhBiaChoDang)(prisma, { channelId: o.channelId, productId: o.productId, anhChinh: anhGoc[0] || null })
        if (!kq?.url) return { anh: anhGoc, anhBia: kq || null, ve: {} }
        return {
            anh: ghepDanhSachAnh(kq.url, o.anhGoc, o.tran),
            anhBia: kq,
            ve: { anhBia: { url: kq.url, khung: kq.khung?.ten || null, dungAnhKhongNen: !!kq.dungAnhKhongNen } },
        }
    } catch (e: any) {
        const canhBaoAnhBia = `Không ghép được ảnh bìa theo khung (${String(e?.message || e).slice(0, 160)}) — đăng bằng ảnh gốc.`
        console.warn(`[KhungAnh] ${o.sku || o.productId}: ${canhBaoAnhBia}`)
        return { anh: anhGoc, anhBia: null, ve: { canhBaoAnhBia } }
    }
}

// ─── Tự kiểm trên máy đang chạy ─────────────────────────────────────────────────

/** Khung MẪU: nền đỏ kín, khoét một ô trong suốt — cho tự kiểm và bộ kiểm. */
export async function khungMau(rong = 1000, cao = 1000): Promise<Buffer> {
    const { createCanvas } = await napCanvas()
    const c = createCanvas(rong, cao)
    const ctx = c.getContext('2d')
    ctx.fillStyle = '#C81E1E'
    ctx.fillRect(0, 0, rong, cao)
    ctx.clearRect(Math.round(rong * 0.12), Math.round(cao * 0.1), Math.round(rong * 0.76), Math.round(cao * 0.7))
    return c.encode('png')
}

/** Ghép thử khung mẫu + sản phẩm mẫu HOÀN TOÀN trong bộ nhớ (không DB, không bucket) — chứng minh thư viện ảnh chạy
 *  được trên máy chủ thật (Alpine/musl) sau mỗi lần deploy. */
export async function tuKiemGhep(): Promise<{ ms: number; rong: number; cao: number; byte: number; vungTrong: Vung | null; cheDo: string; dich: Hop }> {
    const t0 = Date.now()
    const khung = await khungMau(1000, 1000)
    const doc = await docKhungMoi(khung)
    if (!doc.vungTrong) throw new Error('không dò ra ô trong suốt của khung mẫu')
    const sp = await anhMau()
    const docSp = await docAnhKhongNenMoi(sp)
    const g = await ghepAnhBia({
        khung, khungTt: { cheDo: 'tu-dong', vung: null, vungTrong: doc.vungTrong, mauNen: '#FFFFFF' }, anhSp: sp, laKhongNen: true, hopSp: docSp.hop,
    })
    if (!(g.buf[0] === 0xff && g.buf[1] === 0xd8)) throw new Error('ảnh ra không phải JPEG')
    return { ms: Date.now() - t0, rong: g.rong, cao: g.cao, byte: g.buf.length, vungTrong: doc.vungTrong, cheDo: g.cheDo, dich: g.dich }
}
