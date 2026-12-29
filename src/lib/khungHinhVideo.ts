/* ═══ CẮT KHUNG HÌNH TỪ VIDEO ĐÓNG GÓI / MỞ HÀNG HOÀN / VIDEO KHÁCH QUAY (28/12/2026) ═══════════════════════════════════════════════════════
 * AI không xem được video, chỉ xem được ảnh ⇒ lấy vài khung hình cho nó nhìn, và chính khung hình đó làm ảnh bằng chứng khi
 * khiếu nại (sàn chỉ nhận ảnh). Trước đây nhân viên mở video rồi tự chụp màn hình từng vụ.
 *
 * Máy chủ 1 vCPU, /tmp nằm trong RAM: mỗi lúc MỘT video, soát RAM trước khi tải, xong là xoá. Tệp ≤ 150MB; riêng webm (trạm quay) đổ
 * thẳng qua ffmpeg nên chỉ chiếm một bản ⇒ ≤ 300MB: đơn nhiều món, tiền lớn là đơn đóng lâu nhất, video nặng nhất (29/12/2026). */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Readable, Transform } from 'stream'
import { pipeline } from 'stream/promises'
import { ToolError } from './mcpTypes'
import { chupBoNho } from './canhBoNho'
import { laDiaChiNoiBo } from './shopeeTuQuan'
import { chayLenh, docFfprobe, duRam } from './tuCatVideo'

export const TRAN_KHUNG_MOT_LAN = 8
export const TRAN_BYTE_VIDEO = 150 * 1024 * 1024
export const TRAN_BYTE_WEBM = 300 * 1024 * 1024
/** Video khách gửi kèm vụ trả thường vài MB */
export const TRAN_BYTE_KHACH = 60 * 1024 * 1024
const TAI_TOI_DA_MS = 90_000
const CHO_TOI_DA_MS = 60_000

/** ffmpeg lấy MỘT khung, giải mã một luồng — đo 29/12/2026: 720p 41MB, 1080p 54MB, 4K 128–148MB; chừa gấp đôi. Mức 180–320MB của tuCatVideo là
 *  cho dựng lại cả video. Máy quay ở shop luôn 720p; video khách quay bằng điện thoại thì cỡ nào cũng có. */
const RAM_CAT_KHUNG_MB = 120
export const ramCatKhung = (w: number, h: number): number => w * h > 1920 * 1088 ? 320 : RAM_CAT_KHUNG_MB

/** Cạnh dài của khung cắt ra: đủ rõ làm ảnh bằng chứng; bản cho AI nhìn thì thu nhỏ lại (thuNhoAnh) */
const CANH_CAT = 1280

/** Tệp Drive của cửa hàng (drive + bytes), hoặc link SÀN trả về cho đúng vụ trả (url) */
export interface NguonVideo { id: string; ten: string; drive?: any; bytes?: number; url?: string }
export interface KhungHinh { giay: number; buf: Buffer }
export interface KetQuaCat { thoiLuong: number; khung: KhungHinh[]; loi: string[] }

/* Xem khung → xem trước khiếu nại → gửi thật là ba lần xin đúng những khung đó: giữ 10 phút để khỏi tải lại cả video.
 * Người gọi LUÔN soát video thuộc cửa hàng (videoCuaCuaHang) trước khi tới đây ⇒ kho nhớ này không làm lộ chéo cửa hàng. */
const NHO_MS = 10 * 60_000
const TRAN_VIDEO_NHO = 6
const nho = new Map<string, { thoiLuong: number; khung: Map<number, Buffer>; het: number }>()
const donNho = (bayGio: number) => {
    for (const [k, v] of nho) if (v.het <= bayGio) nho.delete(k)
    while (nho.size > TRAN_VIDEO_NHO) nho.delete(nho.keys().next().value as string)
}
/** CHỈ bộ kiểm */
export const _quenKhung = () => nho.clear()

let dangLam: Promise<unknown> = Promise.resolve()
let soCho = 0

/** Xếp hàng: mỗi lúc một video. Hàng dài / chờ quá lâu ⇒ báo bận, không để yêu cầu treo. */
async function tungCai<T>(viec: () => Promise<T>): Promise<T> {
    if (soCho >= 3) throw new ToolError('Máy chủ đang cắt khung hình cho nhiều video — thử lại sau 1 phút')
    soCho++
    const truoc = dangLam
    let mo!: () => void
    dangLam = new Promise<void>(r => { mo = r })
    try {
        let hen: ReturnType<typeof setTimeout> | undefined
        const het = await Promise.race([
            truoc.then(() => false, () => false),
            new Promise<boolean>(r => { hen = setTimeout(() => r(true), CHO_TOI_DA_MS) }),
        ])
        clearTimeout(hen)
        if (het) {
            // Việc trước chưa xong: nhường chỗ cho việc sau CHỜ TIẾP nó, không chạy chồng
            truoc.then(mo, mo)
            throw new ToolError('Máy chủ đang bận cắt video khác — thử lại sau 1 phút')
        }
        try { return await viec() } finally { mo() }
    } finally { soCho-- }
}

/** Máy quay web (MediaRecorder) ghi webm KHÔNG có thời lượng lẫn mục lục ⇒ tua tới giây nào cũng phải đọc lại từ đầu. Chép riêng luồng
 *  hình sang mkv (không giải mã) là có đủ cả hai. Chép hỏng thì dùng tệp gốc, chậm hơn chứ không sai. */
async function dungMucLuc(vao: string, ra: string): Promise<string> {
    const tt = await docFfprobe(vao).catch((e: any): never => {
        console.warn('[khung hình] không đọc được video:', String(e?.message || e).slice(0, 160))
        throw new ToolError('Tệp video này hỏng hoặc quay dở — không mở được')
    })
    if (!tt.video) throw new ToolError('Tệp này không có hình')
    if (tt.giay > 0) return vao
    try {
        await chayLenh(process.env.FFMPEG_PATH || 'ffmpeg', ['-v', 'error', '-fflags', '+genpts', '-i', vao, '-map', '0:v:0', '-c', 'copy', '-f', 'matroska', '-y', ra], 60_000)
        await fs.promises.rm(vao, { force: true })
        return ra
    } catch (e: any) {
        console.warn('[khung hình] không dựng được mục lục video:', String(e?.message || e).slice(0, 160))
        await fs.promises.rm(ra, { force: true }).catch(() => { })
        return vao
    }
}

/** webm của trạm quay: tải tới đâu ffmpeg chép luồng hình tới đó (không giải mã), ra thẳng tệp có mục lục — không bao giờ có hai bản trong /tmp. */
async function chepThang(tai: Readable, bytes: number, ra: string): Promise<string> {
    let da = 0, het = false
    const dem = new Transform({ transform(b, _kieu, tiep) { da += b.length; tiep(null, b) }, flush(tiep) { het = true; tiep() } })
    tai.on('error', e => dem.destroy(e)); dem.on('close', () => tai.destroy())
    const thieu = () => new ToolError(`Tải video về thiếu (${da}/${bytes} byte) — thử lại`)
    try {
        await chayLenh(process.env.FFMPEG_PATH || 'ffmpeg', ['-v', 'error', '-fflags', '+genpts', '-i', 'pipe:0', '-map', '0:v:0', '-c', 'copy', '-f', 'matroska', '-y', ra], TAI_TOI_DA_MS, tai.pipe(dem))
    } catch (e: any) {
        console.warn('[khung hình] không chép được video:', String(e?.message || e).slice(0, 200))
        if (!e?.kq || (het && da < bytes)) throw thieu()   // luồng tải đứt, không phải ffmpeg chê tệp
        throw new ToolError(/ quá \d+ giây/.test(e.message) ? `Tải video quá ${TAI_TOI_DA_MS / 1000} giây — thử lại` : 'Tệp video này hỏng hoặc quay dở — không mở được')
    }
    if (da !== bytes) throw thieu()
    return ra
}

function soatRam(bytes: number, mbFfmpeg = RAM_CAT_KHUNG_MB): void {
    if (!duRam(bytes, chupBoNho(), mbFfmpeg).ok) throw new ToolError('Máy chủ đang thiếu bộ nhớ để mở video — thử lại sau vài phút')
}

/** Tải video khách quay theo link sàn đưa. Có máy chủ không khai dung lượng ⇒ trần soát cả lúc khai lẫn lúc tải. */
async function taiLink(url: string, ra: string): Promise<void> {
    if (!/^https:\/\//i.test(url) || laDiaChiNoiBo(url)) throw new ToolError('Link video khách gửi không hợp lệ')
    const quaLon = () => new ToolError(`Video khách gửi lớn quá ${TRAN_BYTE_KHACH / 1048576}MB — mở trên trang của sàn để xem`)
    const ac = new AbortController(), hen = setTimeout(() => ac.abort(), TAI_TOI_DA_MS)
    let than: any = null
    try {
        const r = await fetch(url, { signal: ac.signal, redirect: 'follow' })
        than = r.body
        if (!r.ok || !than) throw new ToolError(`Sàn không đưa video này (HTTP ${r.status}) — link có thể đã hết hạn: thử lại, hoặc mở trên trang của sàn`)
        const khai = Number(r.headers.get('content-length')) || 0
        if (khai > TRAN_BYTE_KHACH) throw quaLon()
        soatRam(khai || TRAN_BYTE_KHACH)
        let da = 0
        const dem = new Transform({ transform(b, _kieu, tiep) { da += b.length; if (da > TRAN_BYTE_KHACH) tiep(quaLon()); else tiep(null, b) } })
        await pipeline(Readable.fromWeb(than), dem, fs.createWriteStream(ra))   // đứt giữa chừng thì fetch tự ném lỗi
    } catch (e: any) {
        if (than && !than.locked) await than.cancel().catch(() => { })
        if (e instanceof ToolError) throw e
        throw new ToolError(`Không tải được video khách gửi: ${ac.signal.aborted ? `quá ${TAI_TOI_DA_MS / 1000} giây` : String(e?.message || e).slice(0, 160)}`)
    } finally { clearTimeout(hen) }
}

/** Không đọc được thời lượng ⇒ lấy mốc của gói hình cuối cùng (chỉ tách luồng, không giải mã) */
async function doThoiLuong(tep: string): Promise<number> {
    const tt = await docFfprobe(tep)
    if (!tt.video) throw new ToolError('Tệp này không có hình')
    const ram = ramCatKhung(tt.video.w, tt.video.h)
    if (ram > RAM_CAT_KHUNG_MB) soatRam(0, ram)
    if (tt.giay > 0) return tt.giay
    const r = await chayLenh(process.env.FFPROBE_PATH || 'ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', tep], 30_000)
    let cuoi = 0
    for (const d of r.ra.split('\n')) { const n = parseFloat(d); if (n > cuoi) cuoi = n }
    return cuoi
}

/** Mốc giây cần lấy: người gọi chỉ định, hoặc chia đều cả video (bỏ sát hai đầu — hay là khung đen / tay che) */
export function mocGiay(dai: number, chon: { giay?: number[]; so?: number }): number[] {
    if (chon.giay?.length) return [...new Set(chon.giay.map(g => Math.round(Number(g) * 10) / 10))].filter(g => Number.isFinite(g) && g >= 0)
    const so = Math.min(Math.max(1, Math.round(chon.so || 6)), TRAN_KHUNG_MOT_LAN)
    return Array.from({ length: so }, (_, i) => Math.round(((i + 0.5) / so) * dai * 10) / 10)
}

export async function catKhungHinh(n: NguonVideo, chon: { giay?: number[]; so?: number }): Promise<KetQuaCat> {
    if (chon.giay && chon.giay.length > TRAN_KHUNG_MOT_LAN) throw new ToolError(`Tối đa ${TRAN_KHUNG_MOT_LAN} khung hình một lần`)
    donNho(Date.now())
    const cu = nho.get(n.id)
    if (cu) {
        const moc = mocGiay(cu.thoiLuong, chon)
        if (moc.every(g => cu.khung.has(g))) return { thoiLuong: cu.thoiLuong, khung: moc.map(giay => ({ giay, buf: cu.khung.get(giay)! })), loi: [] }
    }
    const bytes = Number(n.bytes) || 0
    if (!n.url && !bytes) throw new ToolError('Drive không cho biết dung lượng video')
    const webm = !n.url && /\.webm$/i.test(n.ten), tran = webm ? TRAN_BYTE_WEBM : TRAN_BYTE_VIDEO
    if (bytes > tran) throw new ToolError(`Video ${Math.round(bytes / 1048576)}MB — lớn quá để cắt trên máy chủ (tối đa ${tran / 1048576}MB). Mở video trên Drive rồi chụp tay`)
    return tungCai(async () => {
        soatRam(webm ? bytes / 2 : bytes)
        const thuMuc = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'khung-'))
        try {
            const vao = path.join(thuMuc, 'vao'), mucLuc = path.join(thuMuc, 'muc-luc.mkv')
            let nguon = ''
            if (n.url) await taiLink(n.url, vao)
            else {
                const r = await n.drive.files.get({ fileId: n.id, alt: 'media', supportsAllDrives: true }, { responseType: 'stream', timeout: TAI_TOI_DA_MS })
                if (webm) nguon = await chepThang(r.data, bytes, mucLuc)
                else {
                    await pipeline(r.data, fs.createWriteStream(vao))
                    const daTai = (await fs.promises.stat(vao)).size
                    if (daTai !== bytes) throw new ToolError(`Tải video về thiếu (${daTai}/${bytes} byte) — thử lại`)
                }
            }
            nguon ||= await dungMucLuc(vao, mucLuc)
            const dai = await doThoiLuong(nguon)
            const khung: KhungHinh[] = [], loi: string[] = []
            for (const [i, g] of mocGiay(dai, chon).entries()) {
                if (dai > 0 && g > dai) { loi.push(`giây ${g}: video chỉ dài ${Math.round(dai)} giây`); continue }
                const ra = path.join(thuMuc, `k${i}.jpg`)
                try {
                    await chayLenh(process.env.FFMPEG_PATH || 'ffmpeg', [
                        '-v', 'error', '-threads', '1', '-ss', String(g), '-i', nguon, '-frames:v', '1', '-an', '-threads', '1',
                        '-vf', `scale='min(${CANH_CAT},iw)':-2`, '-q:v', '3', '-y', ra], 30_000)
                    khung.push({ giay: g, buf: await fs.promises.readFile(ra) })
                } catch (e: any) { console.warn('[khung hình] cắt hỏng:', String(e?.message || e).slice(0, 200)); loi.push(`giây ${g}: không lấy được hình`) }
            }
            const thoiLuong = Math.round(dai * 10) / 10
            const o = nho.get(n.id) || { thoiLuong, khung: new Map<number, Buffer>(), het: 0 }
            for (const k of khung) o.khung.set(k.giay, k.buf)
            while (o.khung.size > 16) o.khung.delete(o.khung.keys().next().value as number)
            o.het = Date.now() + NHO_MS
            nho.set(n.id, o)
            donNho(Date.now())
            return { thoiLuong, khung, loi }
        } finally {
            await fs.promises.rm(thuMuc, { recursive: true, force: true }).catch(() => { })
        }
    })
}
