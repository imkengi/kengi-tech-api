/* ═══ ẢNH RẤT LỚN (29/12/2026) ═══════════════════════════════════════════════════════════════════════════════════════════════
 * Điện thoại đời mới chụp 48–200 triệu điểm: tệp chỉ vài MB nhưng bung ra là 190–800MB RAM, mà bộ dọn rác của Node không thấy phần RAM đó nên
 * mấy ảnh liền nhau chồng lên. Đọc cùng MỘT vụ trả có 4 ảnh khách chụp đã làm máy chủ 1GB bị giết hai lần, kéo theo yêu cầu của người khác.
 *
 * ⇒ Ảnh quá NGUONG_DIEM thì nhờ ffmpeg thu xuống trước: tiến trình riêng nên xong là trả hết RAM, và JPEG được giải mã thẳng ở cỡ 1/2–1/8.
 * Đo 29/12/2026: JPEG 48 triệu điểm 198MB → 35MB. JPEG dựng dần (progressive) vẫn phải giữ hệ số của cả ảnh, khoảng 3 byte mỗi điểm. */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { chupBoNho, type AnhBoNho } from './canhBoNho'
import { ToolError } from './mcpTypes'

export const NGUONG_DIEM = 2_500_000
const RAM_TOI_DA_MB = 300

/** Hướng xoay (EXIF 0x0112) trong khối TIFF; 0 = không ghi */
function docHuong(t: Buffer): number {
    try {
        const le = t.toString('latin1', 0, 2) === 'II'
        const u16 = (o: number) => le ? t.readUInt16LE(o) : t.readUInt16BE(o)
        const ifd = le ? t.readUInt32LE(4) : t.readUInt32BE(4)
        for (let k = 0, n = Math.min(u16(ifd), 64); k < n; k++) {
            const o = ifd + 2 + k * 12
            if (u16(o) === 0x0112) { const h = u16(o + 8); return h >= 1 && h <= 8 ? h : 0 }
        }
    } catch { /* khối EXIF cụt */ }
    return 0
}

/** JPEG dựng dần hay không, chụp xoay hướng nào — chỉ đọc đầu tệp, không giải mã */
export function dauJpeg(buf: Buffer): { dungDan: boolean; huong: number } {
    let huong = 1, i = 2
    try {
        while (i + 4 < buf.length) {
            const m = buf[i + 1]!
            if (buf[i] !== 0xff || m === 0xff) { i++; continue }
            if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue }
            if (m === 0xd9 || m === 0xda) break
            const dai = buf.readUInt16BE(i + 2)
            if (m === 0xe1 && buf.toString('latin1', i + 4, i + 10) === 'Exif\0\0') huong = docHuong(buf.subarray(i + 10, i + 2 + dai)) || huong
            if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { dungDan: [0xc2, 0xc6, 0xca, 0xce].includes(m), huong }
            i += 2 + dai
        }
    } catch { /* tệp cụt */ }
    return { dungDan: false, huong }
}

/** Gắn lại dấu hướng vào JPEG ffmpeg vừa ghi (nó không chép EXIF) ⇒ bước vẽ sau tự xoay y như ảnh nhỏ */
export function themHuong(jpeg: Buffer, huong: number): Buffer {
    if (huong <= 1) return jpeg
    const app1 = Buffer.from([0xff, 0xe1, 0, 34, ...Buffer.from('Exif\0\0II*\0', 'latin1'), 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, huong, 0, 0, 0, 0, 0, 0, 0])
    return Buffer.concat([jpeg.subarray(0, 2), app1, jpeg.subarray(2)])
}

/** Cách thu một ảnh. null = vừa sức, để nguyên. `nho`: giải mã JPEG ở 1/2^nho nhưng không nhỏ hơn cỡ cần lấy. */
export function keHoachAnh(buf: Buffer, kt: { rong: number; cao: number } | null, canh: number): { laJpeg: boolean; nho: number; canMB: number; huong: number } | null {
    const diem = kt ? kt.rong * kt.cao : 0
    if (!kt || diem <= NGUONG_DIEM) return null
    const laJpeg = buf[0] === 0xff && buf[1] === 0xd8
    if (!laJpeg) return { laJpeg, nho: 0, canMB: 45 + Math.ceil(diem * 4 / 1e6), huong: 1 }
    const { dungDan, huong } = dauJpeg(buf)
    const nho = Math.min(3, Math.max(0, Math.floor(Math.log2(Math.max(kt.rong, kt.cao) / canh))))
    return { laJpeg, nho, canMB: 45 + Math.ceil(diem * ((dungDan ? 3 : 0) + 1.5 / 4 ** nho) / 1e6), huong }
}

let hang: Promise<unknown> = Promise.resolve()

/** Ảnh vừa sức thì trả nguyên; quá lớn thì trả bản đã thu về cạnh dài `canh`. Mỗi lúc một ảnh lớn. (`doRam`: bộ kiểm thay số đo) */
export async function thuTruocNeuLon(buf: Buffer, canh: number, doRam: () => AnhBoNho = chupBoNho): Promise<Buffer> {
    const { kichThuocAnh } = await import('./zaloKengi')
    const kt = kichThuocAnh(buf), kh = keHoachAnh(buf, kt, canh)
    if (!kh || !kt) return buf
    const co = `${Math.round(kt.rong * kt.cao / 1e6)} triệu điểm`
    if (kh.canMB > RAM_TOI_DA_MB) throw new ToolError(`Ảnh ${co} — lớn quá để mở trên máy chủ`)
    const lam = async () => {
        const { chayLenh, duRam } = await import('./tuCatVideo')
        if (!duRam(buf.length, doRam(), kh.canMB).ok) throw new ToolError(`Máy chủ đang thiếu bộ nhớ để mở ảnh ${co} — thử lại sau vài phút`)
        const thuMuc = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'anh-')), bd = Date.now()
        try {
            const vao = path.join(thuMuc, 'vao'), ra = path.join(thuMuc, kh.laJpeg ? 'ra.jpg' : 'ra.png')
            await fs.promises.writeFile(vao, buf)
            // PNG / WEBP ra PNG để giữ phần trong suốt (bước vẽ sau lót nền trắng)
            await chayLenh(process.env.FFMPEG_PATH || 'ffmpeg', ['-v', 'error', '-noautorotate', '-threads', '1', ...(kh.nho ? ['-lowres', String(kh.nho)] : []), '-i', vao,
                '-frames:v', '1', '-an', '-filter_threads', '1', '-vf', `scale=${canh}:${canh}:force_original_aspect_ratio=decrease`, ...(kh.laJpeg ? ['-q:v', '2'] : []), '-y', ra], 30_000)
            const nho = await fs.promises.readFile(ra)
            console.log(`[ảnh lớn] ${co}, tệp ${(buf.length / 1048576).toFixed(1)}MB → cạnh ${canh} trong ${Date.now() - bd}ms`)
            return kh.laJpeg ? themHuong(nho, kh.huong) : nho
        } catch (e: any) {
            if (e instanceof ToolError) throw e
            console.warn(`[ảnh lớn] không thu được ảnh ${co}:`, String(e?.message || e).slice(0, 200))
            throw new ToolError(`Không mở được ảnh ${co}`)
        } finally {
            await fs.promises.rm(thuMuc, { recursive: true, force: true }).catch(() => { })
        }
    }
    const viec = hang.then(lam, lam)
    hang = viec.catch(() => { })
    return viec
}
