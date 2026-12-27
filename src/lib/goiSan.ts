/**
 * GỌI SHOPEE / LAZADA: ĐI THẲNG TRƯỚC, TINO LÀ ĐƯỜNG DỰ PHÒNG (27/12/2026)
 *
 * Hai sàn chỉ nhận lời gọi từ địa chỉ đã khai trong app. Máy chủ ra mạng bằng địa chỉ thay đổi, nên từ 07/2026 mọi lời gọi đi vòng qua
 * cổng chuyển tiếp trên Tino, nơi có địa chỉ cố định. Tino mất đường quốc tế là Shopee và Lazada đứng theo, có hôm cả ngày. Nay biết
 * trang app của hai sàn nhận khai cả DẢI địa chỉ ⇒ app nào đã khai dải của máy chủ thì gọi thẳng.
 *
 *  - Sàn từ chối vì địa chỉ, hoặc chưa nối được tới sàn ⇒ gửi lại NGAY qua Tino, kể cả lệnh ghi: lệnh chắc chắn CHƯA chạy. Đứt mạng giữa
 *    chừng thì không: lệnh có thể đã chạy, xử như trước nay (lệnh TẠO không bao giờ tự gửi lại).
 *  - Nhớ theo từng APP (mỗi app tự khai địa chỉ) và trong từng máy (mỗi máy một địa chỉ). App bị từ chối thì đi Tino; THU_LAI_MS sau mới
 *    cho MỘT lời gọi thử lại đường thẳng, còn lúc Tino cũng hỏng thì thử mỗi phút: khai thêm địa chỉ ở sàn xong là chạy, khỏi deploy.
 *  - Không khai cổng chuyển tiếp (máy lập trình) ⇒ chỉ có đường thẳng.
 *
 * Tắt: GOI_THANG_SAN=tat ⇒ mọi lời gọi qua Tino như cũ. Xem: GET /api/admin/do-hop-thu-webhook, mục duongRaSan.
 */
import { moTaLoi } from './gomLoi'
import { hoiKep } from './hoiKep'
import { phanLoaiLoiMang } from './loiMang'
import {
    docHetPhanHoi, dungPhanHoi, goiQuaProxy, loiHetLuotGoi, noteProxyFailure, noteProxySuccess, proxyCircuitError, proxyCircuitOpen, proxyDangQuaTai,
} from './proxyBreaker'

export type San = 'shopee' | 'lazada'
const TEN: Record<San, string> = { shopee: 'Shopee', lazada: 'Lazada' }

const THU_LAI_MS = 10 * 60_000
const THU_LAI_GAP_MS = 60_000
/** Câu báo lỗi của sàn chỉ vài trăm byte ⇒ thân dài hơn mức này là dữ liệu thật, khỏi đọc cả danh sách đơn để dò. */
const CAU_LOI_TOI_DA = 4096

/** Câu sàn trả khi địa chỉ gọi tới chưa khai trong app: chặn từ ngoài cửa, chưa làm gì. */
const TU_CHOI_DIA_CHI: Record<San, RegExp> = { shopee: /source_ip_undeclared/i, lazada: /AppWhiteIpLimit|IP whitelist/i }

const batGoiThang = () => String(process.env.GOI_THANG_SAN || '').trim().toLowerCase() !== 'tat'

interface CongTino { url: string; khoa: string }
/** null = chưa khai cổng chuyển tiếp. */
function congTino(san: San): CongTino | null {
    const e = process.env
    const url = (san === 'lazada' && e.PLATFORM_FORWARD_PROXY) || e.SHOPEE_FORWARD_PROXY
    return url ? { url, khoa: (san === 'lazada' && e.PLATFORM_FORWARD_SECRET) || e.SHOPEE_FORWARD_SECRET || '' } : null
}

/** 'chua-biet' = chưa lời gọi thẳng nào làm được việc, cũng chưa bị từ chối ⇒ cứ thử thẳng. 'khong-toi' = không nối được tới sàn. */
type TrangThai = 'chua-biet' | 'thang' | 'tu-choi' | 'khong-toi'
interface App { san: San; ma: string; tt: TrangThai; tuLuc: number; thuLuc: number; soThang: number; soTuChoi: number; soQuaTino: number }

const cacApp = new Map<string, App>()
const khoaApp = (san: San, maApp: unknown) => `${san}:${String(maApp ?? '').trim()}`

function layApp(san: San, maApp: unknown): App {
    const khoa = khoaApp(san, maApp)
    let a = cacApp.get(khoa)
    if (!a) cacApp.set(khoa, a = { san, ma: String(maApp ?? '').trim(), tt: 'chua-biet', tuLuc: Date.now(), thuLuc: 0, soThang: 0, soTuChoi: 0, soQuaTino: 0 })
    return a
}

function sang(a: App, tt: TrangThai, cau: string): void {
    a.thuLuc = Date.now()
    if (a.tt === tt) return
    a.tt = tt
    a.tuLuc = a.thuLuc
    if (cau) console[tt === 'thang' ? 'log' : 'warn'](`[Đường ra sàn] ${TEN[a.san]} app …${a.ma.slice(-4)}: ${cau}`)
}

const biChan = (a: App) => a.tt === 'tu-choi' || a.tt === 'khong-toi'

/** Lời gọi kế tiếp của app này có đi thẳng không. */
function seDiThang(a: App): boolean {
    if (!batGoiThang()) return false
    if (!biChan(a)) return true
    return Date.now() - a.thuLuc >= (a.tt === 'khong-toi' || proxyCircuitOpen() ? THU_LAI_GAP_MS : THU_LAI_MS)
}

/** Như trên, và nếu là lượt thử lại thì giữ luôn lượt đó: các lời gọi khác vẫn theo Tino tới khi biết kết quả. */
function nhanDiThang(a: App): boolean {
    if (!seDiThang(a)) return false
    a.thuLuc = Date.now()
    return true
}

/** 'khac' = sàn chê chuyện khác (chữ ký, khoá, tham số…) nên chưa nói lên gì về địa chỉ. */
function xetTraLoi(san: San, res: Response, than: ArrayBuffer): { kq: 'tot' | 'tu-choi' | 'khac'; cau: string } {
    if (res.ok && than.byteLength > CAU_LOI_TOI_DA) return { kq: 'tot', cau: '' }
    let j: any = null
    try { j = JSON.parse(Buffer.from(than).toString('utf8')) } catch { /* không phải JSON */ }
    // Trang 403 không phải JSON = tường lửa đứng trước sàn chặn, cũng là chưa vào tới nơi
    if (!j || typeof j !== 'object') return res.status === 403 ? { kq: 'tu-choi', cau: 'HTTP 403' } : { kq: 'khac', cau: '' }
    const loi = san === 'shopee' ? j.error : String(j.code ?? '') === '0' ? '' : j.code
    const cau = [loi, j.message].filter(x => typeof x === 'string' && x).join(' — ').slice(0, 200)
    if (loi && TU_CHOI_DIA_CHI[san].test(cau)) return { kq: 'tu-choi', cau }
    return { kq: res.ok && !loi ? 'tot' : 'khac', cau }
}

type KetQuaThang = { kq: 'tot' | 'khac'; res: Response } | { kq: 'chua-chay'; res?: Response; loi?: unknown }

/** Một lời gọi thẳng. 'chua-chay' = sàn từ chối địa chỉ hoặc chưa nối được tới sàn ⇒ gửi lại đường khác được. Lỗi mạng khác thì ném. */
async function goiThang(a: App, goi: () => Promise<Response>): Promise<KetQuaThang> {
    let res: Response, than: ArrayBuffer
    try {
        res = await goi()
        than = await res.arrayBuffer()
    } catch (loi) {
        if (!phanLoaiLoiMang(loi).chuaToi) throw loi
        sang(a, 'khong-toi', `chưa nối thẳng tới sàn được (${moTaLoi(loi)})${congTino(a.san) ? ', đi qua Tino' : ''}`)
        return { kq: 'chua-chay', loi }
    }
    const { kq, cau } = xetTraLoi(a.san, res, than)
    const lai = dungPhanHoi(than, res)
    if (kq === 'tu-choi') {
        a.soTuChoi++
        sang(a, 'tu-choi', `sàn từ chối địa chỉ của máy này (${cau})${congTino(a.san) ? ', đi qua Tino' : ''}`)
        return { kq: 'chua-chay', res: lai }
    }
    if (kq === 'tot') {
        a.soThang++
        sang(a, 'thang', 'gọi thẳng được, không cần Tino')
    } else if (biChan(a)) sang(a, 'chua-biet', '')
    return { kq, res: lai }
}

export interface LoiGoiSan {
    san: San
    /** partner_id / app_key */
    maApp: unknown
    url: string
    method: 'GET' | 'POST'
    body?: any
    /** Số lần thử. Lệnh TẠO để 1: đứt mạng sau khi sàn đã nhận mà thử lại là tạo TRÙNG. */
    soLan: number
    /** Hạn của MỖI lần thử, mỗi đường. */
    hanMs: number
    /** Chỉ lệnh đọc: chờ quá chừng này thì hỏi thêm một lượt y hệt song song (lib/hoiKep). 0 = không. */
    kepSauMs?: number
}

export async function goiSan(y: LoiGoiSan): Promise<Response> {
    const tino = congTino(y.san), app = layApp(y.san, y.maApp), ten = TEN[y.san]
    const than = y.method === 'POST' ? (y.body ?? {}) : undefined
    /** Lượt gần nhất đi đường nào: chỉ lỗi của đường Tino mới tính vào ngắt mạch. */
    let quaTino = false

    /** Một lời gọi có hạn giờ, dừng sớm được khi lượt hỏi song song đã có trả lời trước. Hạn phủ luôn phần đọc thân. */
    const coHan = async <T>(huy: AbortSignal | undefined, lam: (dung: AbortSignal) => Promise<T>): Promise<T> => {
        const ac = new AbortController()
        const cat = () => ac.abort()
        const hen = setTimeout(cat, y.hanMs)
        if (huy?.aborted) cat()
        else huy?.addEventListener('abort', cat, { once: true })
        try { return await lam(ac.signal) }
        finally { clearTimeout(hen); huy?.removeEventListener('abort', cat) }
    }
    const guiJson = (toi: string, method: string, noiDung: unknown, signal: AbortSignal) => fetch(toi, {
        method, signal, headers: { 'Content-Type': 'application/json' }, body: noiDung === undefined ? undefined : JSON.stringify(noiDung),
    })

    const motLuot = async (huy?: AbortSignal, coCho?: () => void): Promise<Response> => {
        if (!tino || nhanDiThang(app)) {
            quaTino = false
            coCho?.()
            const t = await coHan(huy, dung => goiThang(app, () => guiJson(y.url, y.method, than, dung)))
            if (t.kq !== 'chua-chay') return t.res
            if (!tino) { if (t.res) return t.res; throw t.loi }
        }
        quaTino = true
        // Tino đang hỏng ⇒ báo ngay, đừng để mỗi đơn treo 30 giây
        if (proxyCircuitOpen()) throw proxyCircuitError()
        // Xếp hàng (xem proxyBreaker). Hạn giờ tính từ lúc CÓ CHỖ; đọc hết thân trong lúc còn giữ chỗ.
        const res = await goiQuaProxy(() => {
            coCho?.()
            return coHan(huy, async dung => docHetPhanHoi(await guiJson(tino.url, 'POST', { secret: tino.khoa, url: y.url, method: y.method, body: than }, dung)))
        })
        app.soQuaTino++
        noteProxySuccess()
        return res
    }

    const kepSauMs = y.method === 'GET' ? y.kepSauMs ?? 0 : 0
    const motLan = () => (kepSauMs > 0
        ? hoiKep(motLuot, kepSauMs, {
            dungDuoc: r => r.ok,
            khiKep: (luot, ms) => console.log(`[${ten} fetch] quá ${kepSauMs / 1000}s chưa trả lời, đã hỏi thêm một lượt — ${luot ? `lượt ${luot} về trước` : 'không lượt nào dùng được'}, ${(ms / 1000).toFixed(1)}s`),
        })
        : motLuot())

    const cacLoi: any[] = []
    for (let i = 0; i < y.soLan; i++) {
        try {
            return await motLan()
        } catch (e: any) {
            // Ngắt mạch / hàng chờ đầy: lệnh CHƯA gửi — ném nguyên (giữ chuaGui), không thử lại, không đếm là Tino hỏng thêm lần nữa
            if (e?.ngatMachProxy === true) throw e
            cacLoi.push(e)
            if (i < y.soLan - 1) {
                console.warn(`[${ten} fetch] lần ${i + 1} ${e?.name === 'AbortError' ? 'quá hạn' : 'lỗi'}${tino ? (quaTino ? ', qua Tino' : ', gọi thẳng') : ''} (${moTaLoi(e)}) — thử lại`)
                await new Promise(r => setTimeout(r, 1000 * 2 ** i))   // đợi tăng dần: bên kia đang nghẽn thì thử dồn chỉ làm nghẽn thêm
            }
        }
    }
    if (quaTino) noteProxyFailure()
    throw loiHetLuotGoi(quaTino ? `proxy ${tino!.url}` : `${ten} trực tiếp`, cacLoi, y.hanMs)
}

export interface KetQuaTai { status: number; text: string }

/**
 * Tải MỘT tệp lên sàn, cũng thẳng trước, Tino sau. Khác goiSan: đường thẳng hỏng kiểu gì cũng thử tiếp qua Tino, vì tải lại một tệp là vô hại
 * (khối video ghi đè đúng số thứ tự, ảnh thừa thì sàn tự bỏ) và hai đường đóng gói tệp khác nhau (multipart / JSON + base64).
 */
export async function taiTepSan(san: San, maApp: unknown, thang: () => Promise<Response>, quaTino: (cong: CongTino) => Promise<KetQuaTai>): Promise<KetQuaTai> {
    const tino = congTino(san), app = layApp(san, maApp)
    const doc = async (r: Response): Promise<KetQuaTai> => ({ status: r.status, text: await r.text() })
    /** Sàn đã trả lời đường thẳng mà không ưng: Tino cũng không xong thì trả lại đúng câu này. */
    let che: KetQuaTai | null = null
    if (!tino || nhanDiThang(app)) {
        try {
            const t = await goiThang(app, thang)
            if (t.kq === 'tot' || (!tino && t.res)) return await doc(t.res!)
            if (t.kq === 'chua-chay') { if (!tino) throw t.loi }
            else che = await doc(t.res)
        } catch (e) {
            if (!tino) throw e
            console.warn(`[${TEN[san]} tải tệp] đường thẳng hỏng (${moTaLoi(e)}), thử qua Tino`)
        }
        if (che) {
            if (proxyCircuitOpen()) return che
            console.warn(`[${TEN[san]} tải tệp] đường thẳng bị chê (HTTP ${che.status} ${che.text.slice(0, 200)}), thử qua Tino`)
        }
    }
    try {
        const r = await quaTino(tino!)
        app.soQuaTino++
        return r
    } catch (e) {
        if (che) return che
        throw e
    }
}

/**
 * Máy này chỉ còn trông vào Tino: có app bị chặn đường thẳng mà không app nào gọi thẳng được. Chưa app nào gọi lần nào = chưa biết ⇒ false.
 * lib/doiMay.ts hỏi trước khi đổi máy: máy đang gọi thẳng được thì Tino chặn cũng không phải lý do bỏ nó.
 */
export function chiConTino(): boolean {
    if (!batGoiThang()) return true
    const ds = [...cacApp.values()]
    return ds.some(biChan) && !ds.some(a => a.tt === 'thang')
}

/**
 * Gọi sàn lúc này gần như chắc hỏng: phải qua Tino, mà Tino đang ngắt mạch hoặc hàng chờ đang đầy ⇒ việc nền không gấp khoan gọi.
 * Không nói app nào = xét mọi app của sàn đó, còn một app đi thẳng được (hoặc đã tới lượt thử lại) thì chưa phải nghẽn.
 */
export function duongSanNghen(san: San, maApp?: unknown): boolean {
    if (!proxyCircuitOpen() && !proxyDangQuaTai()) return false
    if (!batGoiThang()) return true
    const mot = maApp === undefined ? undefined : cacApp.get(khoaApp(san, maApp))
    const ds = maApp === undefined ? [...cacApp.values()].filter(a => a.san === san) : mot ? [mot] : []
    return ds.length > 0 && !ds.some(seDiThang)
}

/** Của máy trả lời, đếm từ lúc máy đó bật. */
export const trangThaiDuongRa = () => ({
    goiThang: batGoiThang(),
    app: [...cacApp.values()].map(a => ({
        san: a.san, app: `…${a.ma.slice(-4)}`, trangThai: a.tt, tuLuc: new Date(a.tuLuc).toISOString(), soThang: a.soThang, soBiTuChoi: a.soTuChoi, soQuaTino: a.soQuaTino,
    })),
})

/** Chỉ cho bộ kiểm chứng. */
export const _quenDuongRa = () => cacApp.clear()
