/* ═══════════════════════════════════════════════════════════════════════════════
 *  TỰ TUA VIDEO SHOPEE QUÁ 60 GIÂY RỒI TỰ ĐĂNG LẠI (05/12/2026)
 *
 *  Chủ shop: «chỗ media bán hàng chỉnh tự cắt các video trên 60s rồi tự đăng lại chứ». Shopee Video từ chối video dài
 *  hơn 60 giây (lib/tranVideoSan.ts); video câu chuyện dựng TRƯỚC máy dựng bản 11 dài 60,6–73 giây nằm chết ở trạng
 *  thái lỗi, kèm vài nháp tự động chưa xếp lịch được vì cùng lý do.
 *
 *  "CẮT" = TUA NHANH NHẸ cho vừa 59 giây (hệ số ≤ 1,3: giữ trọn hình + lời đọc, atempo giữ cao độ giọng), KHÔNG cắt
 *  đuôi — đuôi video dựng tự động là cảnh giá + «Bấm vào giỏ hàng». Chỉ video dài hơn 76,7 giây (phải tua > 1,3 lần,
 *  giọng nghe gấp) mới cắt đuôi, giữ 59 giây đầu. Bản tua là TỆP MỚI cùng thư mục Drive; tệp gốc GIỮ nguyên (Drive
 *  ghi appProperties kengiTuCatTu = mã tệp gốc; dòng SanMedia ghi bienThe.tuCat).
 *
 *  ĐĂNG LẠI: video 'loi' (đã từng được đưa đi đăng) và nháp TỰ ĐỘNG (khi cấu hình tự động bật hẹn giờ) tua xong thì xếp
 *  lịch như video vừa dựng (lapLich + apDungLich — cùng khung giờ / số video mỗi ngày / khoảng cách). Nháp TAY chỉ tua.
 *
 *  KHÔNG TRÙNG NỘI DUNG: cùng vân tay + cùng SKU đã có video SỐNG (thường là bản máy dựng bản 11 dựng lại) ⇒ không tua,
 *  không đăng lại, ghi lý do để chủ shop bấm Bỏ — luật «nội dung các video không được trùng nhau trên 1 mã hàng».
 *
 *  CHẠY Ở ĐÂU: máy chủ, ffmpeg trong ảnh Docker. Nhịp /api/cron/tick CHỈ dò (SQL rẻ) rồi gọi POST /api/cron/tu-cat-video:
 *  Cloud Scheduler KHÔNG chạy chồng nhịp (đo 05/12/2026: một nhịp 69 giây ⇒ nhịp phút sau bị BỎ), tua ngay trong nhịp là
 *  làm lỡ đăng video hẹn giờ / gửi Zalo. Yêu cầu riêng giữ CPU tới khi tua xong. Mỗi lượt một video; cả dịch vụ một video
 *  một lúc (giữ chỗ trên dòng, prod không có Redis); ban ngày 3 phút một lượt, đêm mỗi phút; ffmpeg một luồng, ưu tiên
 *  thấp. Công tắc khẩn: env TU_CAT_VIDEO=0.
 *
 *  Hỏng (mạng, Drive, ffmpeg, bản ra không đạt) thử lại tối đa 3 lần cách 30 phút, rồi ghi lỗi cho chủ shop. Drive đầy /
 *  RAM cao thì CHỜ, không tính lượt.
 * ═══════════════════════════════════════════════════════════════════════════════ */

import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn } from 'child_process'
import type { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { registryPrisma, getStorePrisma, giuClient } from './prisma'
import { GIAY_TOI_DA_SHOPEE, quaTranShopee, laVideoChetViDai } from './tranVideoSan'
import { laLoiDriveDay, moTaLoiGoogle, kiemDriveChoMayDung, danhDauDriveDay } from './dungLuongDrive'
import { chupBoNho, type AnhBoNho } from './canhBoNho'
import type { KetQuaKhoi } from './driveChunkUpload'

/** Bản tua dài đúng chừng này (giây) — Shopee nhận khi số giây làm tròn ≤ 60; chừa hơn 1 giây cho Drive đo lệch. */
export const GIAY_MUC_TIEU = 59
/** Tua nhanh hơn mức này giọng đọc nghe gấp ⇒ cắt đuôi thay vì tua (video > 76,7 giây). */
export const HE_SO_TUA_TOI_DA = 1.3
/** Bản ra dài hơn mức này là hỏng (ffprobe). */
export const GIAY_RA_TOI_DA = 59.5
/** /tmp của Cloud Run nằm trong RAM: tệp vào + tệp ra + ffmpeg. Lớn hơn ⇒ không tua, nói rõ. */
export const BYTES_TOI_DA = 120 * 1024 * 1024
export const THU_TOI_DA = 3
export const CACH_THU_MS = 30 * 60_000
/** Hạn giữ chỗ trên dòng — chết giữa chừng thì tự hết, lượt sau làm lại. */
const HAN_GIU_MS = 8 * 60_000
const FFMPEG_TOI_DA_MS = 300_000
const TAI_VE_TOI_DA_MS = 180_000

const FFMPEG = () => process.env.FFMPEG_PATH || 'ffmpeg'
const FFPROBE = () => process.env.FFPROBE_PATH || 'ffprobe'

/** Lời lỗi «dài quá» của máy đăng (lib/dangVideoShopee.ts) và của Shopee — cùng khuôn trang Media (tienIchMedia LOI_QUA_TRAN). */
export const LOI_QUA_TRAN = /cannot exceed 60|chỉ nhận video 1–60 giây/i

/** Giai đoạn hợp lệ của máy đăng Shopee (dangVideoShopee GIAI_DOAN_SHOPEE) — giữ chỗ phải mang giai đoạn hợp lệ để máy đăng THẤY. */
const GIAI_DOAN_SHOPEE = ['init', 'parts', 'complete', 'processing', 'cover', 'edit', 'post', 'xong']

export const tatTuCat = (): boolean => process.env.TU_CAT_VIDEO === '0'

const iso = (ms: number) => new Date(ms).toISOString()
const tron2 = (n: number) => Math.round(n * 100) / 100
const so1 = (n: number) => (Math.round(n * 10) / 10).toLocaleString('vi-VN')
const gioVN = (d: Date | string | number) => new Date(d).toLocaleString('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit',
})
const ngu = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

export function docTt(s?: string | null): any {
    try { const t = s ? JSON.parse(s) : null; return t && typeof t === 'object' && !Array.isArray(t) ? t : {} } catch { return {} }
}

/** Lỗi một dòng cho chủ shop / log — không kèm URL phiên, token. */
export function loiNgan(e: any): string {
    return moTaLoiGoogle(e).replace(/\s+/g, ' ').trim().slice(0, 300)
}

// ─── CÁCH TUA (hàm thuần) ─────────────────────────────────────────────────────────────────────────────────────────────

export type CachCat =
    | { cach: 'tua'; heSo: number; giayRa: number }
    | { cach: 'cat-duoi'; heSo: 1; giayRa: number }
    | { cach: 'khong-can' }

/** Thời lượng thật (ffprobe) → tua bao nhiêu. Hệ số làm tròn LÊN 4 chữ số ⇒ bản ra không bao giờ quá 59 giây vì làm tròn. */
export function cachCat(giay: number): CachCat {
    const g = Number(giay)
    if (!Number.isFinite(g) || g <= GIAY_MUC_TIEU) return { cach: 'khong-can' }
    const k = Math.ceil((g / GIAY_MUC_TIEU) * 10_000) / 10_000
    if (k <= HE_SO_TUA_TOI_DA) return { cach: 'tua', heSo: k, giayRa: tron2(g / k) }
    return { cach: 'cat-duoi', heSo: 1, giayRa: GIAY_MUC_TIEU }
}

export type ThongTinVideo = {
    /** giây — lớn nhất trong (định dạng, luồng hình, luồng tiếng) */
    giay: number
    video: { w: number; h: number; fps: number; giay: number; codec: string } | null
    tieng: { giay: number; codec: string } | null
}

/** JSON `ffprobe -show_format -show_streams` → thông tin cần dùng. Bỏ ảnh bìa nhúng (attached_pic). */
export function docThongTin(j: any): ThongTinVideo {
    const so = (x: any) => { const n = Number(x); return Number.isFinite(n) && n > 0 ? n : 0 }
    const ss: any[] = Array.isArray(j?.streams) ? j.streams : []
    const v = ss.find(s => s?.codec_type === 'video' && !Number(s?.disposition?.attached_pic))
    const a = ss.find(s => s?.codec_type === 'audio')
    const giayDinhDang = so(j?.format?.duration)
    let fps = 0
    for (const k of ['avg_frame_rate', 'r_frame_rate']) {
        const [p, q] = String(v?.[k] || '').split('/').map(Number)
        if (p! > 0 && q! > 0 && p! / q! >= 1 && p! / q! <= 240) { fps = p! / q!; break }
    }
    const video = v ? { w: Number(v.width) || 0, h: Number(v.height) || 0, fps, giay: so(v.duration) || giayDinhDang, codec: String(v.codec_name || '') } : null
    const tieng = a ? { giay: so(a.duration) || giayDinhDang, codec: String(a.codec_name || '') } : null
    return { giay: Math.max(giayDinhDang, video?.giay || 0, tieng?.giay || 0), video, tieng }
}

/**
 * Lệnh ffmpeg. Tua: setpts=PTS/k cho hình (fps giữ như gốc), atempo=k cho tiếng (giữ cao độ). Cắt đuôi: mã hoá lại 59 giây
 * đầu (chép luồng thì GOP cuối gãy). Một luồng (-threads 1, -filter_threads 1): máy chủ 1 vCPU còn phục vụ yêu cầu khác.
 * `-t 59.5` là chốt chặn cuối. veryfast: đo 05/12/2026 trên tệp giả 72,9 giây giống máy dựng — 10s / 25MB (superfast 7s /
 * 42MB, ultrafast 4s / 60MB) — tệp nhỏ thì tải lên Drive rồi Shopee nhanh hơn.
 */
export function lenhFfmpeg(vao: string, ra: string, c: Exclude<CachCat, { cach: 'khong-can' }>, tt: ThongTinVideo): string[] {
    const fps = Math.max(10, Math.min(60, Math.round(tt.video?.fps || 30)))
    const coTieng = !!tt.tieng
    const k = c.cach === 'tua' ? c.heSo : 1
    const loc = k !== 1
        ? `[0:v]setpts=PTS/${k},fps=${fps}[v]` + (coTieng ? `;[0:a]atempo=${k}[a]` : '')
        : `[0:v]fps=${fps}[v]` + (coTieng ? ';[0:a]anull[a]' : '')
    return [
        '-hide_banner', '-nostdin', '-y', '-loglevel', 'error',
        '-threads', '1', '-i', vao,
        '-filter_threads', '1', '-filter_complex', loc,
        '-map', '[v]', ...(coTieng ? ['-map', '[a]'] : []),
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-maxrate', '8M', '-bufsize', '16M',
        '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-threads', '1',
        ...(coTieng ? ['-c:a', 'aac', '-b:a', '128k'] : []),
        '-t', String(c.cach === 'cat-duoi' ? c.giayRa : GIAY_RA_TOI_DA),
        '-map_metadata', '-1', '-movflags', '+faststart',
        ra,
    ]
}

/** Soát bản ra trước khi dùng — sai một điều là KHÔNG đưa lên (thà để video chết còn hơn đăng video hỏng). null = đạt. */
export function kiemDauRa(vao: ThongTinVideo, ra: ThongTinVideo): string | null {
    if (!ra.video || !ra.video.w || !ra.video.h) return 'bản tua không có hình'
    if (!(ra.giay > 0)) return 'không đọc được thời lượng bản tua'
    if (ra.giay > GIAY_RA_TOI_DA) return `bản tua vẫn dài ${ra.giay.toFixed(2)} giây`
    if (ra.giay < GIAY_MUC_TIEU - 1.5) return `bản tua chỉ dài ${ra.giay.toFixed(2)} giây — hụt so với ${GIAY_MUC_TIEU} giây`
    if (vao.video && vao.video.w && vao.video.h) {
        const cung = (ra.video.w === vao.video.w && ra.video.h === vao.video.h) || (ra.video.w === vao.video.h && ra.video.h === vao.video.w)
        if (!cung) return `khung hình đổi ${vao.video.w}×${vao.video.h} → ${ra.video.w}×${ra.video.h}`
    }
    if (vao.tieng && !ra.tieng) return 'bản tua mất tiếng'
    if (ra.tieng) {
        // lệch sẵn ở bản gốc (tiếng dài hơn hình…) thì bản tua mang theo — chỉ bắt lệch MỚI
        const lechGoc = vao.tieng && vao.video ? Math.abs(vao.tieng.giay - vao.video.giay) : 0
        const lech = Math.abs(ra.tieng.giay - ra.video.giay)
        if (lech > 0.6 + lechGoc) return `tiếng và hình lệch nhau ${lech.toFixed(2)} giây`
    }
    return null
}

// ─── CHẠY ffmpeg / ffprobe ────────────────────────────────────────────────────────────────────────────────────────────

type KetQuaLenh = { ma: number | null; ra: string; loi: string; ms: number }

/** Chạy một lệnh, quá giờ thì giết. Ưu tiên thấp (os.setPriority 19) — gVisor có thể bỏ qua, nên còn giãn nhịp ở trên.
 *  `vao` = luồng đổ vào stdin (tải tới đâu lệnh đọc tới đó); luồng đứt thì giết lệnh và ném đúng lỗi của luồng. */
export function chayLenh(bin: string, args: string[], toiDaMs: number, vao?: Readable): Promise<KetQuaLenh> {
    return new Promise((resolve, reject) => {
        const t0 = Date.now()
        let xong = false
        const het = (f: () => void) => { if (!xong) { xong = true; f() } }
        let p: ReturnType<typeof spawn>
        try { p = spawn(bin, args, { stdio: [vao ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true }) } catch (e) { vao?.destroy(); reject(e); return }
        if (p.pid) { try { os.setPriority(p.pid, 19) } catch { /* không hạ được ưu tiên thì thôi */ } }
        const out: Buffer[] = []
        let outLen = 0, err = '', quaGio = false, loiVao: Error | null = null
        p.stdout?.on('data', (b: Buffer) => { if (outLen < 4 * 1048576) { out.push(b); outLen += b.length } })
        p.stderr?.on('data', (b: Buffer) => { if (err.length < 8000) err += b.toString('utf8') })
        const giet = () => { try { p.kill('SIGKILL') } catch { /* đã chết */ } }
        const hen = setTimeout(() => { quaGio = true; giet() }, toiDaMs)
        if (vao && p.stdin) {
            p.stdin.on('error', () => { /* lệnh thoát trước khi đọc hết — mã thoát ở 'close' nói lý do */ })
            vao.on('error', e => { loiVao = e; giet() })   // chờ 'close' rồi mới ném: người gọi còn xoá tệp dở
            vao.pipe(p.stdin)
        }
        p.on('error', e => { clearTimeout(hen); vao?.destroy(); het(() => reject(e)) })
        p.on('close', (ma, tin) => {
            clearTimeout(hen); vao?.destroy()
            if (loiVao) { het(() => reject(loiVao)); return }
            const kq: KetQuaLenh = { ma, ra: Buffer.concat(out).toString('utf8'), loi: err, ms: Date.now() - t0 }
            if (ma === 0) { het(() => resolve(kq)); return }
            const duoi = err.trim().split('\n').slice(-3).join(' | ').slice(0, 300)
            het(() => reject(Object.assign(new Error(`${path.basename(bin)} ${quaGio ? `quá ${Math.round(toiDaMs / 1000)} giây` : `thoát mã ${ma ?? tin}`}${duoi ? `: ${duoi}` : ''}`), { kq })))
        })
    })
}

export async function docFfprobe(tep: string): Promise<ThongTinVideo> {
    const r = await chayLenh(FFPROBE(), ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', tep], 30_000)
    let j: any
    try { j = JSON.parse(r.ra) } catch { throw new Error('ffprobe không trả JSON') }
    return docThongTin(j)
}

/** Lỗi "không làm được, đừng thử lại" — mang mã lý do để ghi tuCatBo. */
function loiBo(ly: string, cau: string): Error & { boVinhVien: string } {
    return Object.assign(new Error(cau), { boVinhVien: ly })
}

export type KetQuaTua = { ttVao: ThongTinVideo; ttRa: ThongTinVideo; cach: Exclude<CachCat, { cach: 'khong-can' }>; msFfmpeg: number }

/** Tua một tệp trên đĩa: đo → tính cách → ffmpeg → đo lại → soát. Ném lỗi nếu bản ra không đạt. */
export async function tuaTep(vao: string, ra: string): Promise<KetQuaTua> {
    const ttVao = await docFfprobe(vao)
    if (!ttVao.video) throw loiBo('khong-hinh', 'Tệp trên Drive không có hình (không phải video?) — máy chủ không tua được.')
    // Trên 1080p: một luồng ffmpeg vượt cả RAM lẫn hạn 300 giây của máy chủ — nói thẳng, đừng thử 3 lần cho hỏng
    if (ttVao.video.w * ttVao.video.h > 1920 * 1088) {
        throw loiBo('lon', `Video ${ttVao.video.w}×${ttVao.video.h} — độ phân giải lớn quá để máy chủ tự tua (tối đa 1080p). Dựng lại video bản ngắn hơn, hoặc xuất ở 1080p.`)
    }
    const c = cachCat(ttVao.giay)
    if (c.cach === 'khong-can') {
        throw loiBo('ngan', `Máy chủ đo tệp này dài ${so1(ttVao.giay)} giây — không quá ${GIAY_MUC_TIEU} giây nên không tua. Bấm «Tiếp tục đăng» để thử đăng lại; vẫn báo dài quá thì dựng lại video.`)
    }
    const t0 = Date.now()
    await chayLenh(FFMPEG(), lenhFfmpeg(vao, ra, c, ttVao), FFMPEG_TOI_DA_MS)
    const msFfmpeg = Date.now() - t0
    const ttRa = await docFfprobe(ra)
    const loi = kiemDauRa(ttVao, ttRa)
    if (loi) throw new Error(`bản tua không đạt: ${loi}`)
    return { ttVao, ttRa, cach: c, msFfmpeg }
}

/* TỰ KIỂM ffmpeg trên bản máy (một lần / 6 giờ; hỏng thì 10 phút thử lại): dựng clip 3 giây có hình + tiếng rồi tua đúng
 * đường thật. Thiếu ffmpeg / thiếu libx264 / thiếu atempo ⇒ KHÔNG giữ chỗ video nào. */
let tuKiem: { ok: boolean; lyDo?: string; phienBan?: string; ms?: number; luc: number } | null = null
export async function tuKiemFfmpeg(lamMoi = false): Promise<{ ok: boolean; lyDo?: string; phienBan?: string; ms?: number }> {
    if (!lamMoi && tuKiem && Date.now() - tuKiem.luc < (tuKiem.ok ? 6 * 3600_000 : 10 * 60_000)) return tuKiem
    const t0 = Date.now()
    let thuMuc: string | null = null
    try {
        const v = await chayLenh(FFMPEG(), ['-hide_banner', '-version'], 15_000)
        const phienBan = (v.ra.split('\n')[0] || '').trim().slice(0, 80)
        thuMuc = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tucat-thu-'))
        const goc = path.join(thuMuc, 'goc.mp4'), ra = path.join(thuMuc, 'ra.mp4')
        await chayLenh(FFMPEG(), ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error',
            '-f', 'lavfi', '-i', 'testsrc2=s=180x320:r=30:d=3', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', goc], 30_000)
        const ttGoc = await docFfprobe(goc)
        await chayLenh(FFMPEG(), lenhFfmpeg(goc, ra, { cach: 'tua', heSo: 1.2, giayRa: 2.5 }, ttGoc), 30_000)
        const ttRa = await docFfprobe(ra)
        const dat = !!ttRa.video && !!ttRa.tieng && Math.abs(ttRa.giay - 2.5) < 0.2 && ttRa.video.w === 180 && ttRa.video.h === 320
        tuKiem = dat
            ? { ok: true, phienBan, ms: Date.now() - t0, luc: Date.now() }
            : { ok: false, lyDo: `clip thử tua ra ${ttRa.giay.toFixed(2)} giây, hình ${!!ttRa.video}, tiếng ${!!ttRa.tieng}`, phienBan, luc: Date.now() }
    } catch (e: any) {
        tuKiem = { ok: false, lyDo: loiNgan(e), luc: Date.now() }
    } finally {
        if (thuMuc) await fs.promises.rm(thuMuc, { recursive: true, force: true }).catch(() => { })
    }
    return tuKiem
}

// ─── CHỌN VIDEO (hàm thuần + SQL) ─────────────────────────────────────────────────────────────────────────────────────

export type DongUng = {
    id: string; kenh?: string | null; nguon?: string | null; nguonId?: string | null; trangThai: string; tuDong?: string | null
    thoiLuongS?: number | null; loiCuoi?: string | null; tienTrinhDang?: string | null
}

/** Quá trần Shopee: theo thời lượng đã lưu, hoặc máy đăng / Shopee đã báo dài quá (Drive đo lệch thời lượng đã lưu). */
export function laQuaTran(m: DongUng): boolean {
    return quaTranShopee(m.thoiLuongS) || (m.trangThai === 'loi' && LOI_QUA_TRAN.test(String(m.loiCuoi || '')))
}

export type XetUng = { ok: true } | { ok: false; ly: 'khong-phai' | 'da-bo' | 'dang-cat' | 'dang-dang' | 'het-luot' | 'cho-thu-lai' }

/** Video này có phải việc của máy tua lúc này không: 'loi' hoặc 'nhap' (nháp tự động LẪN nháp tay — trang Media khoá nút Đăng
 *  của video Shopee quá 60 giây, nên máy chủ là đường duy nhất; nháp tay tua xong vẫn là nháp, không tự xếp lịch — nenXepLai). */
export function laUngVien(m: DongUng, now = Date.now()): XetUng {
    if (m.kenh !== 'shopee' || m.nguon !== 'drive' || !m.nguonId) return { ok: false, ly: 'khong-phai' }
    if (!(m.trangThai === 'loi' || m.trangThai === 'nhap')) return { ok: false, ly: 'khong-phai' }
    if (!laQuaTran(m)) return { ok: false, ly: 'khong-phai' }
    const t = docTt(m.tienTrinhDang)
    if (t.tuCatBo) return { ok: false, ly: 'da-bo' }
    if (t.dangChayDen && Date.parse(t.dangChayDen) > now) return { ok: false, ly: String(t.dangChayBoi || '').startsWith('cat:') ? 'dang-cat' : 'dang-dang' }
    const thu = Number(t.catThu) || 0
    if (thu >= THU_TOI_DA) return { ok: false, ly: 'het-luot' }
    if (thu > 0 && now - (Date.parse(t.catThuLuc) || 0) < CACH_THU_MS) return { ok: false, ly: 'cho-thu-lai' }
    return { ok: true }
}

/** Tua xong có xếp lịch đăng lại không: 'loi' = đã từng được đưa đi đăng ⇒ có; nháp tự động ⇒ khi cấu hình tự động bật hẹn giờ. */
export function nenXepLai(m: { trangThai: string; tuDong?: string | null }, henGio: boolean): boolean {
    return m.trangThai === 'loi' || (m.trangThai === 'nhap' && !!m.tuDong && henGio)
}

/** Giãn nhịp: 7–22 giờ VN (đông khách) 3 phút một lượt, đêm mỗi phút. */
export function denLuot(now = Date.now()): boolean {
    const d = new Date(now + 7 * 3600_000)
    const gio = d.getUTCHours()
    return gio >= 7 && gio < 22 ? d.getUTCMinutes() % 3 === 0 : true
}

const SQL_UNG = (schema: string) => `
    SELECT id, kenh, nguon, "nguonId", "trangThai", "tuDong", "thoiLuongS", "loiCuoi", "tienTrinhDang"
      FROM "${schema}"."SanMedia"
     WHERE kenh = 'shopee' AND nguon = 'drive' AND "nguonId" IS NOT NULL
       AND "trangThai" IN ('loi', 'nhap')
       AND ("thoiLuongS" >= 60.5 OR ("trangThai" = 'loi' AND ("loiCuoi" ILIKE $1 OR "loiCuoi" ILIKE $2)))
     ORDER BY "createdAt" ASC
     LIMIT 300`
const THAM_SO_UNG = ['%cannot exceed 60%', '%chỉ nhận video 1–60 giây%']

export type ViecTua = {
    dau: { code: string; schema: string; id: string } | null
    soUng: number
    /** có video đang được tua ở đâu đó (giữ chỗ 'cat:' còn hạn) ⇒ cả dịch vụ đợi */
    dangCat: boolean
    hetLuot: { code: string; schema: string; id: string }[]
    theoCuaHang: Record<string, Record<string, number>>
}

/** Dò mọi cửa hàng bằng SQL thô trên kết nối sổ đăng ký (cửa hàng không dùng Media thì không mở client) — rẻ, chạy mỗi nhịp được. */
export async function timViec(now = Date.now()): Promise<ViecTua> {
    const kq: ViecTua = { dau: null, soUng: 0, dangCat: false, hetLuot: [], theoCuaHang: {} }
    const stores = await registryPrisma.store.findMany({ where: { status: 'active' }, select: { code: true, schema: true } }) as any[]
    for (const st of stores) {
        const schema = String(st.schema || '').replace(/[^A-Za-z0-9_]/g, '')
        if (!schema) continue
        let ds: DongUng[] = []
        try { ds = await registryPrisma.$queryRawUnsafe(SQL_UNG(schema), ...THAM_SO_UNG) as DongUng[] } catch { continue }   // chưa có bảng
        for (const r of ds) {
            const u = laUngVien(r, now)
            const ly = u.ok ? 'san-sang' : u.ly
            if (ly === 'khong-phai') continue
            const dem = (kq.theoCuaHang[st.code] ||= {})
            dem[ly] = (dem[ly] || 0) + 1
            if (u.ok) { kq.soUng++; if (!kq.dau) kq.dau = { code: st.code, schema: st.schema, id: r.id } }
            else if (u.ly === 'dang-cat') kq.dangCat = true
            else if (u.ly === 'het-luot') kq.hetLuot.push({ code: st.code, schema: st.schema, id: r.id })
        }
    }
    return kq
}

// ─── GHI TRÊN DÒNG (so-và-ghi theo chuỗi tiến trình — prod không có Redis) ──────────────────────────────────────────

export type GiuCho = { claimStr: string; truoc: string | null; cl: any }

/**
 * Giữ chỗ: ghi hạn + người giữ vào tienTrinhDang bằng so-và-ghi trên ĐÚNG chuỗi cũ. Mang `san: 'shopee'` + giai đoạn hợp lệ
 * để máy đăng (chayBuocDangShopee) và nút Hẹn giờ (datHenGio) THẤY chỗ đang bị giữ mà đợi. Tăng `catThu` NGAY lúc giữ:
 * bản máy chết giữa chừng (hết RAM…) cũng tính một lượt ⇒ không lặp chết mãi.
 */
export async function giuChoCat(sp: any, m: { id: string; tienTrinhDang?: string | null }, now = Date.now()): Promise<GiuCho | null> {
    const truoc = m.tienTrinhDang ?? null
    const t = docTt(truoc)
    const giaiDoan = (!t.san || t.san === 'shopee') && GIAI_DOAN_SHOPEE.includes(t.giaiDoan) ? t.giaiDoan : 'init'
    const cl = {
        ...t, san: 'shopee', giaiDoan,
        dangChayDen: iso(now + HAN_GIU_MS), dangChayBoi: `cat:${crypto.randomBytes(4).toString('hex')}`,
        catThu: (Number(t.catThu) || 0) + 1, catThuLuc: iso(now),
    }
    const claimStr = JSON.stringify(cl)
    const r = await sp.sanMedia.updateMany({ where: { id: m.id, tienTrinhDang: truoc }, data: { tienTrinhDang: claimStr } })
    return r.count === 1 ? { claimStr, truoc, cl } : null
}

async function casGhi(sp: any, id: string, claimStr: string, data: Record<string, any>): Promise<boolean> {
    const r = await sp.sanMedia.updateMany({ where: { id, tienTrinhDang: claimStr }, data })
    return r.count === 1
}

/** Trả chỗ y nguyên như trước — Drive đầy / RAM cao: không phải lỗi của video, không tính lượt. */
export async function traChoCat(sp: any, id: string, g: GiuCho): Promise<boolean> {
    return casGhi(sp, id, g.claimStr, { tienTrinhDang: g.truoc })
}

export const cauHong = (lan: number, loi: string) =>
    `Máy chủ đã thử tự tua video này cho vừa ${GIAY_TOI_DA_SHOPEE} giây ${lan} lần nhưng hỏng (lỗi cuối: ${loi || 'máy chủ dừng giữa chừng'}). `
    + 'Dựng lại video bản ngắn hơn, hoặc bấm «Bỏ».'

export const cauTrung = (t: { ten: string; createdAt: Date | string }) =>
    `Trùng nội dung với video «${String(t.ten).slice(0, 80)}» (tạo ${gioVN(t.createdAt)}) của cùng mã hàng — bản này không tua, không đăng lại `
    + 'để Shopee không thấy hai video giống nhau. Bấm «Bỏ» để xoá khỏi danh sách.'

/** Hỏng một lượt: ghi lỗi, trả chỗ; lượt thứ THU_TOI_DA thì dừng hẳn + chuông. */
export async function ghiHong(sp: any, m: { id: string; ten?: string }, g: GiuCho, loi: string, now = Date.now()): Promise<boolean> {
    const t: any = { ...g.cl, catLoi: loi.slice(0, 300) }
    delete t.dangChayDen; delete t.dangChayBoi
    const lan = Number(t.catThu) || 1
    const het = lan >= THU_TOI_DA
    const data: any = { tienTrinhDang: JSON.stringify(het ? { ...t, tuCatBo: 'hong', tuCatLuc: iso(now) } : t) }
    if (het) { data.trangThai = 'loi'; data.loiCuoi = cauHong(lan, loi) }
    const ok = await casGhi(sp, m.id, g.claimStr, data)
    if (ok && het) await baoHong(sp, m, loi)
    return ok
}

/** Không làm được và không thử lại (trùng nội dung, mất tệp, tệp quá lớn…): giữ 'loi', ghi lý do cho chủ shop. */
export async function ghiBo(sp: any, m: { id: string }, g: GiuCho, ly: string, cau: string, them: Record<string, any> = {}, now = Date.now()): Promise<boolean> {
    const t = { ...docTt(g.truoc), ...them, tuCatBo: ly, tuCatLuc: iso(now) }
    return casGhi(sp, m.id, g.claimStr, { tienTrinhDang: JSON.stringify(t), trangThai: 'loi', loiCuoi: cau.slice(0, 1000) })
}

/** Dòng hết lượt mà chưa ghi lỗi (bản máy chết giữa các lượt) — ghi nốt để trang Media nói đúng. */
export async function danhDauHetLuot(sp: any, id: string, now = Date.now()): Promise<boolean> {
    const m = await sp.sanMedia.findUnique({ where: { id }, select: { id: true, ten: true, kenh: true, nguon: true, nguonId: true, trangThai: true, tuDong: true, thoiLuongS: true, loiCuoi: true, tienTrinhDang: true } })
    if (!m) return false
    const u = laUngVien(m, now)
    if (u.ok || u.ly !== 'het-luot') return false
    const t = docTt(m.tienTrinhDang)
    const r = await sp.sanMedia.updateMany({
        where: { id, tienTrinhDang: m.tienTrinhDang },
        data: { tienTrinhDang: JSON.stringify({ ...t, tuCatBo: 'hong', tuCatLuc: iso(now) }), trangThai: 'loi', loiCuoi: cauHong(Number(t.catThu) || THU_TOI_DA, t.catLoi || '') },
    })
    if (r.count === 1) await baoHong(sp, m, t.catLoi || 'máy chủ dừng giữa chừng')
    return r.count === 1
}

async function baoHong(sp: any, m: { id: string; ten?: string }, loi: string): Promise<void> {
    try {
        const { baoChuong } = await import('./henGioDangVideo')
        await baoChuong(sp, 'warning', 'Không tự tua được video quá 60 giây',
            `Video «${String(m.ten || '').slice(0, 60)}» — máy chủ thử tua ${THU_TOI_DA} lần đều hỏng (${loi.slice(0, 120)}). Mở Media Bán Hàng › Cần xử lý.`,
            `[tu-cat-hong:${m.id}]`)
    } catch { /* chuông hỏng không chặn việc chính */ }
}

/** Video SỐNG khác cùng vân tay + cùng SKU — cùng luật với POST /san-media (video Shopee chết vì dài không tính). */
export async function timBanSong(sp: any, m: { id: string; vanTay?: string | null; sanPham?: { sku: string }[] }): Promise<{ id: string; ten: string; createdAt: Date } | null> {
    const skus = (m.sanPham || []).map(s => s.sku).filter(Boolean)
    if (!m.vanTay || !skus.length) return null
    const ds: any[] = await sp.sanMedia.findMany({
        where: { vanTay: m.vanTay, id: { not: m.id }, sanPham: { some: { sku: { in: skus } } } },
        select: { id: true, ten: true, createdAt: true, kenh: true, trangThai: true, thoiLuongS: true },
        orderBy: { createdAt: 'asc' }, take: 20,
    })
    const t = ds.find(x => !laVideoChetViDai(x))
    return t ? { id: t.id, ten: t.ten, createdAt: t.createdAt } : null
}

/** Chốt bản tua lên dòng (so-và-ghi): tệp mới, thời lượng mới, về Nháp, xoá lỗi + tiến trình cũ (máy đăng tải lại từ đầu). */
export async function chotBanTua(
    sp: any, m: { id: string; nguonId?: string | null; bienThe?: string | null }, g: GiuCho,
    x: { tepMoi: string; bytes: number; tua: KetQuaTua; tenGoc?: string | null }, now = Date.now(),
): Promise<boolean> {
    const data: any = {
        nguonId: x.tepMoi, bytes: x.bytes, thoiLuongS: tron2(x.tua.ttRa.giay), mime: 'video/mp4',
        tienTrinhDang: null, loiCuoi: null, trangThai: 'nhap', henDangLuc: null,
    }
    /* bienThe = null là video TẢI TAY (schema-store) — đừng biến nó thành "video dựng"; chỉ ghi dấu tua lên video có bienThe. */
    const bt = docTt(m.bienThe)
    if (m.bienThe && Object.keys(bt).length) {
        data.bienThe = JSON.stringify({
            ...bt,
            tuCat: {
                tu: m.nguonId, tenGoc: x.tenGoc ? String(x.tenGoc).slice(0, 120) : undefined,
                giayGoc: tron2(x.tua.ttVao.giay), giay: tron2(x.tua.ttRa.giay), cach: x.tua.cach.cach,
                ...(x.tua.cach.cach === 'tua' ? { heSo: x.tua.cach.heSo } : {}), luc: iso(now),
            },
        })
    }
    return casGhi(sp, m.id, g.claimStr, data)
}

// ─── DRIVE ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export const tenBanTua = (ten: string) => `${String(ten || 'video').replace(/\.(mp4|mov|m4v|webm|mkv)$/i, '').slice(0, 160)} (tua ${GIAY_MUC_TIEU}s).mp4`

/** Tải lên theo khối 8MB qua phiên nối tiếp — đường đã chạy thật trên prod (lib/driveChunkUpload.ts). Trả mã tệp mới. */
async function taiLenDrive(sp: any, tep: string, ten: string, thuMucDrive: string, them: Record<string, unknown>): Promise<string> {
    const { layTokenGhiDrive } = await import('./driveOAuth')
    const { moPhienResumable, guiKhoiResumable, KICH_THUOC_KHOI } = await import('./driveChunkUpload')
    const { token } = await layTokenGhiDrive(sp)
    const tong = (await fs.promises.stat(tep)).size
    const phien = await moPhienResumable(token, thuMucDrive, ten, 'video/mp4', tong, them)
    const fh = await fs.promises.open(tep, 'r')
    try {
        const dem = Buffer.allocUnsafe(KICH_THUOC_KHOI)
        let tu = 0
        while (tu < tong) {
            const n = Math.min(KICH_THUOC_KHOI, tong - tu)
            const { bytesRead } = await fh.read(dem, 0, n, tu)
            if (bytesRead !== n) throw new Error('đọc tệp tạm thiếu byte')
            let kq: KetQuaKhoi | undefined
            for (let lan = 1; ; lan++) {
                try { kq = await guiKhoiResumable(phien, dem.subarray(0, n), tu, tong); break } catch (e) {
                    if (laLoiDriveDay(e) || lan >= 3) throw e
                    await ngu(2000 * lan)
                }
            }
            if (!kq) throw new Error('không gửi được khối')
            if (kq.xong) {
                const id = kq.file?.id
                if (!id) throw new Error('Drive báo xong mà không trả mã tệp')
                return String(id)
            }
            tu = kq.daNhan && kq.daNhan > tu ? kq.daNhan : tu + n
        }
        throw new Error('đã gửi hết byte mà Drive chưa báo xong')
    } finally {
        await fh.close().catch(() => { })
    }
}

/** Bỏ tệp MÌNH vừa tạo vào thùng rác (không xoá hẳn — xoá hẳn là việc của chủ shop). */
async function boTepMoi(drive: any, id: string): Promise<void> {
    await drive.files.update({ fileId: id, requestBody: { trashed: true }, supportsAllDrives: true }).catch(() => { })
}

/* RAM ffmpeg theo khung hình — đo 05/12/2026 (một luồng, veryfast): 720×1280 đỉnh ~151MB, 1080×1920 đỉnh ~287MB.
 * Chưa biết khung (Drive chưa xử lý xong siêu dữ liệu video) ⇒ tính như 1080p. */
export function ramFfmpegMB(w?: number | null, h?: number | null): number {
    const px = Number(w) > 0 && Number(h) > 0 ? Number(w) * Number(h) : 0
    return px && px <= 1280 * 720 ? 180 : 320
}

/** RAM đủ cho tệp vào + tệp ra (/tmp nằm trong RAM) + ffmpeg (ramFfmpegMB), chừa 80MB. */
export function duRam(bytes: number, anh: AnhBoNho = chupBoNho(), mbFfmpeg = 320): { ok: boolean; muc: number; can: number } {
    const muc = anh.cgroupMB ?? anh.rssMB
    const can = Math.ceil((bytes * 2.2) / 1048576) + mbFfmpeg
    return { ok: muc + can <= anh.tranMB - 80, muc, can }
}

// ─── MỘT VIDEO ──────────────────────────────────────────────────────────────────────────────────────────────────────

const CHON_MOT = {
    id: true, ten: true, kenh: true, nguon: true, nguonId: true, trangThai: true, tuDong: true, thoiLuongS: true,
    loiCuoi: true, tienTrinhDang: true, vanTay: true, bienThe: true, channelId: true, sanPham: { select: { sku: true } },
}

export type KetQuaMot = { kq: 'xong' | 'thu' | 'trung' | 'bo' | 'hong' | 'cho' | 'bo-qua'; [k: string]: any }

/**
 * Tua MỘT video. `thu` = chạy thử cho trang quản trị: tải về + tua + soát thật nhưng KHÔNG giữ chỗ, KHÔNG tải lên,
 * KHÔNG ghi dòng nào.
 */
export async function xuLyMot(sp: any, id: string, o: { thu?: boolean } = {}): Promise<KetQuaMot> {
    const thu = o.thu === true
    const m = await sp.sanMedia.findUnique({ where: { id }, select: CHON_MOT })
    if (!m) return { kq: 'bo-qua', ly: 'khong-con-dong' }
    if (m.nguon !== 'drive' || !m.nguonId) return { kq: 'bo-qua', ly: 'khong-nam-trong-drive' }
    let g: GiuCho | null = null
    if (!thu) {
        const u = laUngVien(m)
        if (!u.ok) return { kq: 'bo-qua', ly: u.ly }
        g = await giuChoCat(sp, m)
        if (!g) return { kq: 'bo-qua', ly: 'tranh-cho' }
    }
    let thuMuc: string | null = null
    let drive: any = null
    let tepMoi: string | null = null
    try {
        // 1. Trùng nội dung với video SỐNG cùng mã ⇒ không tua, không đăng lại
        const trung = await timBanSong(sp, m)
        if (trung) {
            if (g) await ghiBo(sp, m, g, 'trung', cauTrung(trung), { trungVoi: trung.id })
            return { kq: 'trung', trungVoi: trung.id }
        }
        // 2. Drive đầy ⇒ tải lên cũng hỏng: đợi, không tính lượt
        if (g && await kiemDriveChoMayDung(sp)) { await traChoCat(sp, m.id, g); return { kq: 'cho', ly: 'drive-day' } }
        // 3. Thông tin tệp gốc
        drive = (await (await import('./driveOAuth')).getStoreDriveWriter(sp)).drive
        let meta: any
        try {
            meta = (await drive.files.get({ fileId: m.nguonId, supportsAllDrives: true, fields: 'id,name,size,mimeType,parents,trashed,videoMediaMetadata(width,height)' })).data
        } catch (e: any) {
            if (Number(e?.code ?? e?.response?.status) === 404) throw loiBo('mat-tep', 'Không còn tệp video này trên Drive (đã xoá?) — máy chủ không tua được. Bấm «Bỏ».')
            throw e
        }
        if (meta?.trashed) throw loiBo('mat-tep', 'Tệp video đang nằm trong thùng rác Drive — máy chủ không tua. Khôi phục tệp trên Drive hoặc bấm «Bỏ».')
        const bytesVao = Number(meta?.size || 0)
        if (!bytesVao) throw new Error('Drive không trả dung lượng tệp')
        if (bytesVao > BYTES_TOI_DA) {
            throw loiBo('lon', `Tệp ${Math.round(bytesVao / 1048576)}MB — lớn quá để máy chủ tự tua (tối đa ${Math.round(BYTES_TOI_DA / 1048576)}MB). Dựng lại video bản ngắn hơn.`)
        }
        // 4. RAM — /tmp nằm trong RAM
        const ram = duRam(bytesVao, chupBoNho(), ramFfmpegMB(meta?.videoMediaMetadata?.width, meta?.videoMediaMetadata?.height))
        if (!ram.ok) { if (g) await traChoCat(sp, m.id, g); return { kq: 'cho', ly: `ram ${ram.muc}+${ram.can}MB` } }
        // 5. Tải về
        thuMuc = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tucat-'))
        const vao = path.join(thuMuc, 'vao.mp4'), ra = path.join(thuMuc, 'ra.mp4')
        const t0 = Date.now()
        const r = await drive.files.get({ fileId: m.nguonId, alt: 'media', supportsAllDrives: true }, { responseType: 'stream', timeout: TAI_VE_TOI_DA_MS })
        await pipeline(r.data, fs.createWriteStream(vao))
        const msTai = Date.now() - t0
        const daTai = (await fs.promises.stat(vao)).size
        if (daTai !== bytesVao) throw new Error(`tải về thiếu: ${daTai}/${bytesVao} byte`)
        // 6. Tua + soát
        const tua = await tuaTep(vao, ra)
        const bytesRa = (await fs.promises.stat(ra)).size
        if (thu || !g) {
            return { kq: 'thu', cach: tua.cach, vao: tua.ttVao, ra: tua.ttRa, msTai, msFfmpeg: tua.msFfmpeg, bytesVao, bytesRa, ram }
        }
        // 7. Tải lên Drive — tệp MỚI cạnh tệp gốc
        let thuMucDrive: string | null = Array.isArray(meta?.parents) && meta.parents[0] ? String(meta.parents[0]) : null
        if (!thuMucDrive) {
            const st = await sp.storeSettings.findFirst({ select: { driveFolderId: true } as any }).catch(() => null) as any
            thuMucDrive = st?.driveFolderId || null
        }
        if (!thuMucDrive) throw new Error('không biết thư mục Drive để lưu bản tua')
        try {
            tepMoi = await taiLenDrive(sp, ra, tenBanTua(meta?.name || m.ten), thuMucDrive, {
                appProperties: { kengiTuCatTu: String(m.nguonId) },
                description: `Kengi tự tua cho vừa ${GIAY_MUC_TIEU} giây (Shopee Video ≤ ${GIAY_TOI_DA_SHOPEE} giây) từ tệp ${m.nguonId}`,
            })
        } catch (e) {
            if (laLoiDriveDay(e)) { danhDauDriveDay(sp); await traChoCat(sp, m.id, g); return { kq: 'cho', ly: 'drive-day' } }
            throw e
        }
        // 8. Chống đua: trong lúc tua có ai làm video cùng nội dung chưa
        const trung2 = await timBanSong(sp, m)
        if (trung2) {
            await boTepMoi(drive, tepMoi); tepMoi = null
            await ghiBo(sp, m, g, 'trung', cauTrung(trung2), { trungVoi: trung2.id })
            return { kq: 'trung', trungVoi: trung2.id }
        }
        // 9. Chốt lên dòng
        if (!await chotBanTua(sp, m, g, { tepMoi, bytes: bytesRa, tua, tenGoc: meta?.name })) {
            await boTepMoi(drive, tepMoi); tepMoi = null
            return { kq: 'bo-qua', ly: 'dong-doi-giua-chung' }   // dòng bị xoá / sửa giữa chừng
        }
        const tepXong = tepMoi
        tepMoi = null
        // 10. Xếp lịch đăng lại
        const xep = await xepLaiSauTua(sp, m, tua.ttRa.giay)
        return {
            kq: 'xong', tepMoi: tepXong, giayGoc: tron2(tua.ttVao.giay), giay: tron2(tua.ttRa.giay), cach: tua.cach.cach,
            heSo: tua.cach.cach === 'tua' ? tua.cach.heSo : undefined, msTai, msFfmpeg: tua.msFfmpeg, bytesVao, bytesRa, xep,
        }
    } catch (e: any) {
        if (tepMoi && drive) await boTepMoi(drive, tepMoi)
        const loi = e?.boVinhVien ? String(e.message) : loiNgan(e)
        if (e?.boVinhVien) {
            if (g) await ghiBo(sp, m, g, e.boVinhVien, loi)
            return { kq: 'bo', ly: e.boVinhVien, cau: loi }
        }
        if (g) await ghiHong(sp, m, g, loi).catch(() => false)
        return { kq: 'hong', loi, lan: g ? Number(g.cl.catThu) : 0 }
    } finally {
        if (thuMuc) await fs.promises.rm(thuMuc, { recursive: true, force: true }).catch(() => { })
    }
}

/** Xếp lịch như máy dựng tự động xếp video vừa làm (videoTuDong.xongViec). Không xếp được thì ghi lý do vào lỗi cuối. */
async function xepLaiSauTua(sp: any, m: { id: string; trangThai: string; tuDong?: string | null }, giay: number): Promise<{ ok: boolean; henDangLuc?: string; lyDo?: string } | null> {
    const { docTuDong, chuanTuDong } = await import('./videoTuDong')
    let cauHinh = chuanTuDong({})
    try { cauHinh = (await docTuDong(sp)).cauHinh } catch { /* chưa có bảng tự động ⇒ mặc định */ }
    if (!nenXepLai(m, !!cauHinh.henGio)) return null
    let ket: { ok: boolean; henDangLuc?: string; lyDo?: string }
    try {
        const { lapLich, apDungLich } = await import('./xepLichVideo')
        const kh = await lapLich(sp, { ids: [m.id], xep: cauHinh.xepLich })
        if (!kh.ke.length) ket = { ok: false, lyDo: kh.boQua[0]?.lyDo || 'Không xếp được lịch' }
        else {
            const kq = (await apDungLich(sp, kh.ke))[0]!
            ket = kq.ok ? { ok: true, henDangLuc: kq.henDangLuc } : { ok: false, lyDo: kq.loi || 'Không hẹn được' }
        }
    } catch (e) {
        ket = { ok: false, lyDo: loiNgan(e) }
    }
    if (!ket.ok) {
        await sp.sanMedia.update({ where: { id: m.id }, data: { loiCuoi: `Đã tua vừa ${so1(giay)} giây nhưng chưa tự xếp lịch đăng được: ${ket.lyDo}` } }).catch(() => { })
    }
    return ket
}

// ─── NHỊP ───────────────────────────────────────────────────────────────────────────────────────────────────────────

let dangChay = false

/** Bản máy này đang tua (hoặc chạy thử) — trang quản trị và nhịp đọc để khỏi chồng. */
export const dangTua = () => dangChay

/** Giữ khoá bản máy quanh một việc tua (nhịp, chạy thử quản trị) — một ffmpeg một lúc trên một bản máy. */
export async function voiKhoaMay<T>(f: () => Promise<T>): Promise<T | 'dang-chay'> {
    if (dangChay) return 'dang-chay'
    dangChay = true
    try { return await f() } finally { dangChay = false }
}

/** POST /api/cron/tu-cat-video: tua MỘT video (cả dịch vụ một video một lúc). */
export async function chayTuCat(): Promise<string> {
    if (tatTuCat()) return 'tat'
    const kq = await voiKhoaMay(async () => {
        const ff = await tuKiemFfmpeg()
        if (!ff.ok) return `khong-dung-duoc-ffmpeg: ${ff.lyDo}`
        const viec = await timViec()
        for (const h of viec.hetLuot.slice(0, 3)) {
            const nha = giuClient(h.schema)
            try { await danhDauHetLuot(getStorePrisma(h.schema), h.id) } catch { /* lượt sau ghi tiếp */ } finally { nha() }
        }
        if (viec.dangCat) return 'dang-cat-noi-khac'
        if (!viec.dau) return 'khong-co-viec'
        const v = viec.dau
        const nha = giuClient(v.schema)
        try {
            const r = await xuLyMot(getStorePrisma(v.schema), v.id)
            const chiTiet = r.kq === 'xong'
                ? `${r.giayGoc}→${r.giay}s ${r.cach}${r.heSo ? ' x' + r.heSo : ''} · tải ${r.msTai}ms · ffmpeg ${r.msFfmpeg}ms · ${Math.round(r.bytesVao / 1048576)}→${Math.round(r.bytesRa / 1048576)}MB · lịch ${r.xep ? (r.xep.ok ? r.xep.henDangLuc : 'không: ' + r.xep.lyDo) : 'giữ nháp'}`
                : (r.ly || r.loi || r.trungVoi || '')
            return `${v.code}/${v.id.slice(-6)}: ${r.kq} ${String(chiTiet).slice(0, 240)} · còn ${Math.max(0, viec.soUng - 1)}`
        } finally {
            nha()
        }
    })
    return kq
}

/** Gốc API công khai — cloudbuild đặt PUBLIC_API_URL KHÔNG có /api; vẫn đỡ kiểu có /api. */
const gocApi = () => (process.env.PUBLIC_API_URL || 'https://api.kengi.vn').replace(/\/+$/, '').replace(/\/api$/, '')

/**
 * Gọi từ /api/cron/tick: dò rẻ, có việc thì gọi POST /api/cron/tu-cat-video (yêu cầu RIÊNG giữ CPU tới khi tua xong) rồi
 * về ngay — chỉ đợi tới khi thấy đầu đáp (route đẩy header ngay), tối đa 5 giây, KHÔNG huỷ yêu cầu.
 */
export async function kichTuCatVideo(khoaNhip: string, now = Date.now()): Promise<string> {
    if (tatTuCat()) return 'tat'
    if (!khoaNhip) return 'thieu-khoa'
    if (!denLuot(now)) return 'gian-nhip'
    if (dangChay) return 'dang-cat'
    const viec = await timViec(now)
    if (viec.dangCat) return 'dang-cat-noi-khac'
    if (!viec.dau && !viec.hetLuot.length) return 'khong-co-viec'
    const p = fetch(`${gocApi()}/api/cron/tu-cat-video`, {
        method: 'POST', headers: { 'x-cron-key': khoaNhip, 'content-type': 'application/json' }, body: '{}',
    })
    p.then(r => r.text()).catch(() => { /* lỗi đọc thân — route tự ghi log kết quả */ })
    const kq = await Promise.race([
        p.then(r => `kich ${r.status}`, (e: any) => `kich-hong ${loiNgan(e)}`),
        ngu(5000).then(() => 'kich (chua thay dau dap)'),
    ])
    return `${kq} · ${viec.soUng} video chờ tua`
}

/* ─── TRANG QUẢN TRỊ: GET /api/admin/do-tu-cat-video?store=…[&thu=<mediaId>] ───────────────────────────────────────── */
export async function baoCaoTuCat(sp: any, schema: string, o: { thu?: string } = {}): Promise<any> {
    const s = String(schema || '').replace(/[^A-Za-z0-9_]/g, '')
    const now = Date.now()
    const ffmpeg = await tuKiemFfmpeg()
    const ds = await registryPrisma.$queryRawUnsafe(SQL_UNG(s), ...THAM_SO_UNG) as DongUng[]
    const dem: Record<string, number> = {}
    const dong = ds.map(r => {
        const u = laUngVien(r, now)
        const ly = u.ok ? 'san-sang' : u.ly
        dem[ly] = (dem[ly] || 0) + 1
        const t = docTt(r.tienTrinhDang)
        return { id: r.id, trangThai: r.trangThai, tuDong: !!r.tuDong, giay: r.thoiLuongS, ly, catThu: t.catThu || 0, catLoi: t.catLoi || null, tuCatBo: t.tuCatBo || null }
    }).filter(d => d.ly !== 'khong-phai')
    const daTua: any[] = await registryPrisma.$queryRawUnsafe(`
        SELECT id, "trangThai", "henDangLuc", "thoiLuongS", "bienThe", LEFT(COALESCE("loiCuoi", ''), 160) AS "loiCuoi"
          FROM "${s}"."SanMedia" WHERE "bienThe" LIKE '%"tuCat"%' ORDER BY "updatedAt" DESC LIMIT 30`)
    const r: any = {
        tat: tatTuCat(), dangTuaTrenMayNay: dangChay, ffmpeg, ram: chupBoNho(), demTheoLyDo: dem, choTua: dong,
        daTua: daTua.map(x => ({ id: x.id, trangThai: x.trangThai, henDangLuc: x.henDangLuc, giay: x.thoiLuongS, tuCat: docTt(x.bienThe).tuCat || null, loiCuoi: x.loiCuoi || null })),
    }
    if (o.thu) {
        const kq = await voiKhoaMay(() => xuLyMot(sp, o.thu!, { thu: true }))
        r.chayThu = kq === 'dang-chay' ? { kq: 'dang-chay', ly: 'bản máy này đang tua một video khác — gọi lại sau' } : kq
    }
    return r
}
