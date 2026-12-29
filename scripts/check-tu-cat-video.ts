/* Kiểm chứng MÁY TỰ TUA VIDEO QUÁ 60 GIÂY (lib/tuCatVideo.ts) — 05/12/2026.
 *   npx tsx scripts/check-tu-cat-video.ts
 * Hàm thuần (cách tua, lệnh ffmpeg, soát bản ra, chọn video, giãn nhịp) + giữ chỗ / trả chỗ / hỏng / bỏ / chốt / trùng nội
 * dung trên prisma giả — mỗi luật có ca "phải làm" lẫn ca "phải chừa". Có FFMPEG_PATH (+ FFPROBE_PATH) thì chạy thêm phần
 * ffmpeg THẬT: tự kiểm + tua tệp giả giống máy dựng (720×1280 30fps, AAC 48k mono), không tiếng, và cắt đuôi. */
import fs from 'fs'
import os from 'os'
import { Readable } from 'stream'
import path from 'path'
import {
    cachCat, lenhFfmpeg, docThongTin, kiemDauRa, laQuaTran, laUngVien, nenXepLai, denLuot, giuChoCat, traChoCat, ghiHong, ghiBo,
    chotBanTua, timBanSong, danhDauHetLuot, cauTrung, docTt, tenBanTua, duRam, ramFfmpegMB, THU_TOI_DA, CACH_THU_MS, GIAY_RA_TOI_DA,
    tuKiemFfmpeg, tuaTep, chayLenh, type ThongTinVideo, type KetQuaTua,
} from '../src/lib/tuCatVideo'
import { catKhungHinh } from '../src/lib/khungHinhVideo'
import { docTienTrinh } from '../src/lib/dangVideoShopee'

let loi = 0
const dung = (ten: string, ok: boolean, chiTiet = '') => { if (!ok) loi++; console.log(`${ok ? '✓' : '✗'} ${ten}${chiTiet ? ' — ' + chiTiet : ''}`) }

type M = any
function prismaGia(rows: M[]) {
    const media = new Map<string, M>(rows.map(r => [r.id, { ...r }]))
    const thongBao: any[] = []
    const khop = (m: M, w: any): boolean => {
        for (const [k, v] of Object.entries<any>(w || {})) {
            if (k === 'sanPham') {
                const skus: string[] = v?.some?.sku?.in || []
                if (!(m.sanPham || []).some((s: any) => skus.includes(s.sku))) return false
            } else if (v && typeof v === 'object' && 'not' in v) {
                if (m[k] === v.not) return false
            } else if ((m[k] ?? null) !== (v ?? null)) return false
        }
        return true
    }
    return {
        _media: media, _thongBao: thongBao,
        sanMedia: {
            findUnique: async ({ where }: any) => (media.get(where.id) ? { ...media.get(where.id) } : null),
            findMany: async ({ where, take }: any) => [...media.values()].filter(m => khop(m, where))
                .sort((a, b) => +new Date(a.createdAt || 0) - +new Date(b.createdAt || 0)).slice(0, take || 100).map(m => ({ ...m })),
            updateMany: async ({ where, data }: any) => {
                const m = media.get(where.id)
                if (!m) return { count: 0 }
                if ('tienTrinhDang' in where && (m.tienTrinhDang ?? null) !== (where.tienTrinhDang ?? null)) return { count: 0 }
                Object.assign(m, data)
                return { count: 1 }
            },
            update: async ({ where, data }: any) => { const m = media.get(where.id); Object.assign(m, data); return { ...m } },
        },
        notification: {
            findFirst: async ({ where }: any) => thongBao.find(t => String(t.message).includes(where?.message?.contains)) || null,
            create: async ({ data }: any) => { thongBao.push(data); return { id: 'tb' + thongBao.length } },
        },
    }
}

;(async () => {
    // ── 1. Cách tua ─────────────────────────────────────────────────────────────────────────────────────────────────
    const c729 = cachCat(72.9)
    dung('72,9 giây ⇒ tua ×1,2356 ra ≤ 59 giây', c729.cach === 'tua' && c729.heSo === 1.2356 && c729.giayRa <= 59 && c729.giayRa > 58.9, JSON.stringify(c729))
    dung('60,6 giây ⇒ tua nhẹ', cachCat(60.6).cach === 'tua')
    dung('76,6 giây ⇒ vẫn tua (≤ 1,3 lần)', cachCat(76.6).cach === 'tua')
    const c80 = cachCat(80)
    dung('80 giây ⇒ cắt đuôi giữ 59 giây (tua > 1,3 lần giọng gấp)', c80.cach === 'cat-duoi' && c80.giayRa === 59, JSON.stringify(c80))
    dung('59 giây / NaN ⇒ không cần', cachCat(59).cach === 'khong-can' && cachCat(NaN).cach === 'khong-can')
    for (const g of [59.01, 60.5, 61, 65.3, 70.07, 72.9, 76.69]) {
        const c = cachCat(g)
        if (c.cach !== 'tua') { dung(`${g} giây tua`, false, c.cach); continue }
        if (g / c.heSo > 59 + 1e-9) dung(`${g} giây: hệ số làm tròn LÊN ⇒ bản ra không quá 59`, false, String(g / c.heSo))
    }

    // ── 2. Lệnh ffmpeg ──────────────────────────────────────────────────────────────────────────────────────────────
    const tt: ThongTinVideo = { giay: 72.9, video: { w: 720, h: 1280, fps: 30, giay: 72.87, codec: 'h264' }, tieng: { giay: 72.9, codec: 'aac' } }
    const a = lenhFfmpeg('vao.mp4', 'ra.mp4', c729 as any, tt)
    const fc = a[a.indexOf('-filter_complex') + 1] || ''
    dung('hình: setpts=PTS/k + giữ fps gốc', fc.includes('setpts=PTS/1.2356') && fc.includes('fps=30'), fc)
    dung('tiếng: atempo=k (giữ cao độ)', fc.includes('atempo=1.2356'), fc)
    dung('một luồng (giải mã, lọc, mã hoá)', a.filter(x => x === '-threads').length === 2 && a.includes('-filter_threads'))
    dung('chốt chặn -t 59.5', a[a.indexOf('-t') + 1] === String(GIAY_RA_TOI_DA))
    dung('H.264 yuv420p + AAC + faststart', a.includes('libx264') && a.includes('yuv420p') && a.includes('aac') && a.includes('+faststart') && a[a.length - 1] === 'ra.mp4')
    const kt = lenhFfmpeg('v', 'r', c729 as any, { ...tt, tieng: null })
    dung('không tiếng ⇒ không atempo, không map [a]', !kt.join(' ').includes('atempo') && !kt.includes('[a]') && !kt.includes('aac'))
    const cd = lenhFfmpeg('v', 'r', c80 as any, tt)
    dung('cắt đuôi ⇒ không tua, -t 59, mã hoá lại', !cd.join(' ').includes('setpts') && !cd.join(' ').includes('atempo') && cd[cd.indexOf('-t') + 1] === '59' && cd.includes('libx264'))
    dung('fps gốc 25 ⇒ giữ 25', lenhFfmpeg('v', 'r', c729 as any, { ...tt, video: { ...tt.video!, fps: 25 } }).join(' ').includes('fps=25'))
    dung('fps lạ (0) ⇒ 30', lenhFfmpeg('v', 'r', c729 as any, { ...tt, video: { ...tt.video!, fps: 0 } }).join(' ').includes('fps=30'))

    // ── 3. Đọc ffprobe ──────────────────────────────────────────────────────────────────────────────────────────────
    const t1 = docThongTin({
        format: { duration: '72.900000' },
        streams: [
            { codec_type: 'video', codec_name: 'mjpeg', width: 320, height: 320, disposition: { attached_pic: 1 } },
            { codec_type: 'video', codec_name: 'h264', width: 720, height: 1280, avg_frame_rate: '30/1', r_frame_rate: '30/1', duration: '72.866667' },
            { codec_type: 'audio', codec_name: 'aac', duration: '72.900000' },
        ],
    })
    dung('bỏ ảnh bìa nhúng, lấy đúng luồng hình', t1.video?.w === 720 && t1.video?.h === 1280 && t1.video?.codec === 'h264', JSON.stringify(t1.video))
    dung('thời lượng = lớn nhất', t1.giay === 72.9 && t1.tieng?.giay === 72.9)
    const vfr = docThongTin({ format: { duration: '61' }, streams: [{ codec_type: 'video', width: 720, height: 1280, avg_frame_rate: '0/0', r_frame_rate: '30/1' }] })
    dung('VFR (avg 0/0) ⇒ lấy r_frame_rate; luồng thiếu duration ⇒ lấy định dạng', vfr.video?.fps === 30 && vfr.video?.giay === 61 && vfr.tieng === null)
    dung('JSON rỗng ⇒ 0 giây, không hình', docThongTin({}).giay === 0 && docThongTin(null).video === null)

    // ── 4. Soát bản ra ──────────────────────────────────────────────────────────────────────────────────────────────
    const raDat: ThongTinVideo = { giay: 59.005, video: { w: 720, h: 1280, fps: 30, giay: 59, codec: 'h264' }, tieng: { giay: 59.005, codec: 'aac' } }
    dung('bản ra đúng ⇒ đạt', kiemDauRa(t1, raDat) === null)
    dung('59,8 giây ⇒ không đạt', /vẫn dài/.test(kiemDauRa(t1, { ...raDat, giay: 59.8 }) || ''))
    dung('55 giây ⇒ hụt', /hụt/.test(kiemDauRa(t1, { giay: 55, video: { ...raDat.video!, giay: 55 }, tieng: { giay: 55, codec: 'aac' } }) || ''))
    dung('mất tiếng ⇒ không đạt', /mất tiếng/.test(kiemDauRa(t1, { ...raDat, tieng: null }) || ''))
    dung('tiếng lệch hình 1 giây ⇒ không đạt', /lệch/.test(kiemDauRa(t1, { ...raDat, video: { ...raDat.video!, giay: 58 } }) || ''))
    dung('không hình ⇒ không đạt', /không có hình/.test(kiemDauRa(t1, { ...raDat, video: null }) || ''))
    dung('xoay dọc/ngang (đổi chiều) vẫn đạt', kiemDauRa(t1, { ...raDat, video: { ...raDat.video!, w: 1280, h: 720 } }) === null)
    dung('đổi cỡ khung ⇒ không đạt', /khung/.test(kiemDauRa(t1, { ...raDat, video: { ...raDat.video!, w: 540, h: 960 } }) || ''))
    const gocLech: ThongTinVideo = { giay: 74.9, video: { w: 720, h: 1280, fps: 30, giay: 72.9, codec: 'h264' }, tieng: { giay: 74.9, codec: 'aac' } }
    dung('lệch sẵn ở bản gốc (tiếng dài hơn 2s) không tính là lỗi tua',
        kiemDauRa(gocLech, { giay: 59, video: { ...raDat.video!, giay: 57.4 }, tieng: { giay: 59, codec: 'aac' } }) === null)

    // ── 5. Chọn video ───────────────────────────────────────────────────────────────────────────────────────────────
    const now = Date.parse('2026-12-05T10:00:00Z')
    const ttGoc = JSON.stringify({ giaiDoan: 'init', san: 'shopee' })
    const goc = {
        id: 'loi1', kenh: 'shopee', nguon: 'drive', nguonId: 'f-goc', trangThai: 'loi', tuDong: '2026-12-01', thoiLuongS: 72.9,
        loiCuoi: 'Video dài 73 giây — Shopee Video chỉ nhận video 1–60 giây. Dựng lại bản ngắn hơn.', tienTrinhDang: ttGoc,
    }
    const ly = (m: any, t = now) => { const u = laUngVien(m, t); return u.ok ? 'ok' : u.ly }
    dung('lỗi dài quá ⇒ ứng viên', ly(goc) === 'ok')
    dung('nháp TỰ ĐỘNG dài quá ⇒ ứng viên', ly({ ...goc, trangThai: 'nhap', loiCuoi: null, tienTrinhDang: null }) === 'ok')
    dung('nháp TAY dài quá ⇒ có (trang Media khoá nút Đăng video quá 60 giây — máy chủ là đường duy nhất)', ly({ ...goc, trangThai: 'nhap', tuDong: null }) === 'ok')
    dung('lỗi dài quá của video TẢI TAY ⇒ có (đã bấm đăng)', ly({ ...goc, tuDong: null }) === 'ok')
    dung('đã hẹn / đã lên lịch / đã đăng ⇒ không', ['hen_gio', 'da_len_lich', 'da_dang', 'cho_dang'].every(s => ly({ ...goc, trangThai: s }) === 'khong-phai'))
    dung('TikTok / liên kết ngoài / chưa có tệp ⇒ không', ly({ ...goc, kenh: 'tiktok' }) === 'khong-phai' && ly({ ...goc, nguon: 'lien_ket' }) === 'khong-phai' && ly({ ...goc, nguonId: null }) === 'khong-phai')
    dung('60,4 giây, lỗi khác ⇒ không', ly({ ...goc, thoiLuongS: 60.4, loiCuoi: 'post_video: copyright_not_agree' }) === 'khong-phai')
    dung('60,4 giây nhưng máy đăng báo dài quá (Drive đo lệch) ⇒ có', ly({ ...goc, thoiLuongS: 60.4 }) === 'ok')
    dung('Shopee báo "cannot exceed 60" ⇒ có', ly({ ...goc, thoiLuongS: 59.9, loiCuoi: 'init_video_upload: error_param — Video duration cannot exceed 60 seconds.' }) === 'ok')
    dung('laQuaTran: nháp chỉ theo thời lượng', !laQuaTran({ ...goc, trangThai: 'nhap', thoiLuongS: 59 }) && laQuaTran({ ...goc, trangThai: 'nhap', thoiLuongS: 60.5 }))
    const giu = (boi: string, den: number, them: any = {}) => JSON.stringify({ giaiDoan: 'init', san: 'shopee', dangChayDen: new Date(den).toISOString(), dangChayBoi: boi, ...them })
    dung('máy tua đang giữ ⇒ dang-cat', ly({ ...goc, tienTrinhDang: giu('cat:ab12', now + 60_000) }) === 'dang-cat')
    dung('máy đăng đang giữ ⇒ dang-dang (không giành)', ly({ ...goc, tienTrinhDang: giu('web:ab12', now + 60_000) }) === 'dang-dang')
    dung('giữ chỗ hết hạn ⇒ làm lại được', ly({ ...goc, tienTrinhDang: giu('cat:ab12', now - 1000, { catThu: 1, catThuLuc: new Date(now - 40 * 60_000).toISOString() }) }) === 'ok')
    dung('đã bỏ (trùng / hỏng hẳn) ⇒ không', ly({ ...goc, tienTrinhDang: JSON.stringify({ tuCatBo: 'trung' }) }) === 'da-bo')
    const hong = (lan: number, truocMs: number) => JSON.stringify({ giaiDoan: 'init', san: 'shopee', catThu: lan, catThuLuc: new Date(now - truocMs).toISOString(), catLoi: 'x' })
    dung('hỏng 1 lần, mới 10 phút ⇒ chờ', ly({ ...goc, tienTrinhDang: hong(1, 10 * 60_000) }) === 'cho-thu-lai')
    dung('hỏng 1 lần, quá 30 phút ⇒ làm lại', ly({ ...goc, tienTrinhDang: hong(1, CACH_THU_MS + 1000) }) === 'ok')
    dung(`hỏng ${THU_TOI_DA} lần ⇒ hết lượt`, ly({ ...goc, tienTrinhDang: hong(THU_TOI_DA, 99 * 60_000) }) === 'het-luot')
    dung('tiến trình hỏng JSON ⇒ coi như trống', ly({ ...goc, tienTrinhDang: '{hỏng' }) === 'ok' && JSON.stringify(docTt('[1,2]')) === '{}')

    // ── 6. Đăng lại + giãn nhịp ─────────────────────────────────────────────────────────────────────────────────────
    dung('lỗi ⇒ xếp lịch lại (kể cả cấu hình tắt hẹn giờ)', nenXepLai({ trangThai: 'loi' }, false))
    dung('nháp tự động + bật hẹn giờ ⇒ xếp', nenXepLai({ trangThai: 'nhap', tuDong: '2026-12-03' }, true))
    dung('nháp tự động + tắt hẹn giờ ⇒ giữ nháp', !nenXepLai({ trangThai: 'nhap', tuDong: '2026-12-03' }, false))
    dung('nháp tay ⇒ giữ nháp', !nenXepLai({ trangThai: 'nhap', tuDong: null }, true))
    const vn = (hhmm: string) => Date.parse(`2026-12-05T${hhmm}:00+07:00`)
    dung('ban ngày 10:03 ⇒ tới lượt, 10:04 ⇒ giãn', denLuot(vn('10:03')) && !denLuot(vn('10:04')) && !denLuot(vn('21:59')))
    dung('đêm 22:01, 23:04, 06:59 ⇒ mỗi phút', denLuot(vn('22:01')) && denLuot(vn('23:04')) && denLuot(vn('06:59')))
    dung('tên bản tua', tenBanTua('SKU1 câu chuyện.mp4') === 'SKU1 câu chuyện (tua 59s).mp4' && tenBanTua('') === 'video (tua 59s).mp4')
    dung('cổng RAM: 400MB + tệp 53MB ⇒ được; 700MB ⇒ chờ',
        duRam(53 * 1048576, { cgroupMB: 400, tranMB: 1024 } as any).ok && !duRam(53 * 1048576, { cgroupMB: 700, tranMB: 1024 } as any).ok)
    dung('RAM ffmpeg theo khung: 720p 180MB, 1080p 320MB, chưa biết khung tính như 1080p',
        ramFfmpegMB(720, 1280) === 180 && ramFfmpegMB(1280, 720) === 180 && ramFfmpegMB(1080, 1920) === 320 && ramFfmpegMB(null, undefined) === 320 && ramFfmpegMB(0, 0) === 320)
    dung('cổng RAM: 540MB + tệp 100MB ⇒ 720p được, 1080p chờ',
        duRam(100 * 1048576, { cgroupMB: 540, tranMB: 1024 } as any, 180).ok && !duRam(100 * 1048576, { cgroupMB: 540, tranMB: 1024 } as any, 320).ok)

    // ── 7. Giữ chỗ / trả / hỏng / bỏ / chốt trên prisma giả ─────────────────────────────────────────────────────────
    {
        const sp: any = prismaGia([{ ...goc, ten: 'v1', bienThe: JSON.stringify({ bt: 2, kieu: 'cau-chuyen' }), vanTay: 'a'.repeat(16), sanPham: [{ sku: 'S1' }] }])
        const g = await giuChoCat(sp, sp._media.get('loi1'), now)
        const dong = () => sp._media.get('loi1')
        const tt0 = docTt(dong().tienTrinhDang)
        dung('giữ chỗ được', !!g && String(tt0.dangChayBoi).startsWith('cat:') && tt0.catThu === 1 && tt0.san === 'shopee' && tt0.giaiDoan === 'init')
        const tp = docTienTrinh(dong().tienTrinhDang)
        dung('MÁY ĐĂNG thấy chỗ đang giữ (docTienTrinh giữ dangChayDen) ⇒ không đăng chen', !!tp.dangChayDen && Date.parse(tp.dangChayDen!) > now)
        dung('giữ lần hai trên chuỗi cũ ⇒ hỏng (so-và-ghi)', (await giuChoCat(sp, { id: 'loi1', tienTrinhDang: ttGoc }, now)) === null)
        dung('laUngVien thấy đang tua', ly(dong(), now + 1000) === 'dang-cat')
        dung('trả chỗ (Drive đầy) ⇒ y nguyên chuỗi cũ, không tính lượt', await traChoCat(sp, 'loi1', g!) && dong().tienTrinhDang === ttGoc)

        const g1 = (await giuChoCat(sp, dong(), now))!
        await ghiHong(sp, dong(), g1, 'ffmpeg thoát mã 1', now)
        const t1h = docTt(dong().tienTrinhDang)
        dung('hỏng lần 1: ghi lỗi, trả chỗ, vẫn "loi", lỗi cuối giữ nguyên', t1h.catThu === 1 && t1h.catLoi === 'ffmpeg thoát mã 1' && !t1h.dangChayDen && !t1h.tuCatBo
            && dong().trangThai === 'loi' && /Shopee Video chỉ nhận/.test(dong().loiCuoi))
        dung('ngay sau hỏng ⇒ chờ 30 phút', ly(dong(), now + 60_000) === 'cho-thu-lai')
        const g2 = (await giuChoCat(sp, dong(), now + CACH_THU_MS + 1))!
        await ghiHong(sp, dong(), g2, 'mạng', now + CACH_THU_MS + 2)
        const g3 = (await giuChoCat(sp, dong(), now + 2 * CACH_THU_MS + 3))!
        dung('lượt thứ 3 mang catThu = 3', g3.cl.catThu === 3)
        await ghiHong(sp, dong(), g3, 'bản tua không đạt: tiếng lệch', now + 2 * CACH_THU_MS + 4)
        dung(`hỏng ${THU_TOI_DA} lần ⇒ dừng hẳn, nói cho chủ shop`, docTt(dong().tienTrinhDang).tuCatBo === 'hong' && /3 lần/.test(dong().loiCuoi) && /tiếng lệch/.test(dong().loiCuoi))
        dung('… và báo chuông một lần', sp._thongBao.length === 1 && /tu-cat-hong:loi1/.test(sp._thongBao[0].message))
        dung('… rồi không đụng nữa', ly(dong(), now + 99 * CACH_THU_MS) === 'da-bo')
    }
    {
        // chốt bản tua
        const sp: any = prismaGia([
            { ...goc, ten: 'v1', henDangLuc: new Date(now - 3600_000), bienThe: JSON.stringify({ bt: 2, kieu: 'cau-chuyen' }), vanTay: 'b'.repeat(16), sanPham: [{ sku: 'S1' }] },
            { ...goc, id: 'tay', ten: 'tải tay', tuDong: null, bienThe: null, vanTay: null, sanPham: [] },
        ])
        const tua: KetQuaTua = { ttVao: t1, ttRa: raDat, cach: c729 as any, msFfmpeg: 1 }
        const g = (await giuChoCat(sp, sp._media.get('loi1'), now))!
        const sai = await chotBanTua(sp, sp._media.get('loi1'), { ...g, claimStr: 'khac' }, { tepMoi: 'f-moi', bytes: 9, tua }, now)
        dung('chốt trên chỗ KHÔNG còn của mình ⇒ không ghi', !sai && sp._media.get('loi1').nguonId === 'f-goc')
        const ok = await chotBanTua(sp, sp._media.get('loi1'), g, { tepMoi: 'f-moi', bytes: 25_000_000, tua, tenGoc: 'v1.mp4' }, now)
        const d = sp._media.get('loi1')
        const bt = docTt(d.bienThe)
        dung('chốt: tệp mới, 59 giây, về Nháp, xoá lỗi + tiến trình + giờ hẹn cũ', ok && d.nguonId === 'f-moi' && Math.abs(d.thoiLuongS - 59) < 0.02 && d.trangThai === 'nhap'
            && d.loiCuoi === null && d.tienTrinhDang === null && d.henDangLuc === null && d.bytes === 25_000_000 && d.mime === 'video/mp4', JSON.stringify({ t: d.thoiLuongS, s: d.trangThai }))
        dung('bienThe giữ nguyên + dấu tuCat trỏ tệp gốc', bt.bt === 2 && bt.kieu === 'cau-chuyen' && bt.tuCat?.tu === 'f-goc' && bt.tuCat?.giayGoc === 72.9 && bt.tuCat?.cach === 'tua' && bt.tuCat?.heSo === 1.2356)
        dung('tua xong ⇒ không còn là ứng viên', ly(d, now) === 'khong-phai')
        const g2 = (await giuChoCat(sp, sp._media.get('tay'), now))!
        await chotBanTua(sp, sp._media.get('tay'), g2, { tepMoi: 'f-tay', bytes: 1, tua }, now)
        dung('video TẢI TAY (bienThe null) ⇒ không biến thành video dựng', sp._media.get('tay').bienThe === null && sp._media.get('tay').nguonId === 'f-tay')
    }
    {
        // trùng nội dung
        const vt = 'c'.repeat(16)
        const sp: any = prismaGia([
            { ...goc, id: 'chet', ten: 'bản cũ 72s', vanTay: vt, sanPham: [{ sku: 'S1' }], createdAt: new Date(now - 5 * 86400_000) },
            { id: 'song', ten: 'bản dựng lại 59s', kenh: 'shopee', trangThai: 'da_len_lich', thoiLuongS: 59, vanTay: vt, sanPham: [{ sku: 'S1' }], createdAt: new Date(now - 86400_000) },
            { ...goc, id: 'chet2', ten: 'bản chết khác', vanTay: 'd'.repeat(16), sanPham: [{ sku: 'S2' }] },
            { ...goc, id: 'chet3', ten: 'đôi chết', vanTay: 'd'.repeat(16), sanPham: [{ sku: 'S2' }], createdAt: new Date(now - 86400_000) },
            { id: 'maKhac', ten: 'cùng vân tay khác mã', kenh: 'shopee', trangThai: 'da_dang', thoiLuongS: 40, vanTay: 'e'.repeat(16), sanPham: [{ sku: 'S9' }] },
            { ...goc, id: 'e1', vanTay: 'e'.repeat(16), sanPham: [{ sku: 'S3' }] },
        ])
        const t = await timBanSong(sp, sp._media.get('chet'))
        dung('đã có bản SỐNG cùng vân tay + mã ⇒ trùng', t?.id === 'song')
        dung('bản kia cũng chết vì dài ⇒ không tính là trùng', (await timBanSong(sp, sp._media.get('chet2'))) === null)
        dung('cùng vân tay nhưng khác mã ⇒ không trùng', (await timBanSong(sp, sp._media.get('e1'))) === null)
        dung('không vân tay / không mã ⇒ không xét', (await timBanSong(sp, { id: 'x', vanTay: null, sanPham: [{ sku: 'S1' }] })) === null && (await timBanSong(sp, { id: 'x', vanTay: vt, sanPham: [] })) === null)
        const g = (await giuChoCat(sp, sp._media.get('chet'), now))!
        await ghiBo(sp, sp._media.get('chet'), g, 'trung', cauTrung(t!), { trungVoi: t!.id }, now)
        const d = sp._media.get('chet')
        dung('ghi bỏ vì trùng: giữ "loi", lý do có tên video sống, tiến trình KHÔNG tăng lượt', d.trangThai === 'loi' && /Trùng nội dung/.test(d.loiCuoi) && /bản dựng lại 59s/.test(d.loiCuoi)
            && docTt(d.tienTrinhDang).tuCatBo === 'trung' && docTt(d.tienTrinhDang).trungVoi === 'song' && !docTt(d.tienTrinhDang).catThu && !docTt(d.tienTrinhDang).dangChayDen)
        // đôi chết: tua bản cũ trước (xếp theo ngày tạo) ⇒ bản sau thành trùng
        const g3 = (await giuChoCat(sp, sp._media.get('chet3'), now))!
        await chotBanTua(sp, sp._media.get('chet3'), g3, { tepMoi: 'f3', bytes: 1, tua: { ttVao: t1, ttRa: raDat, cach: c729 as any, msFfmpeg: 1 } }, now)
        dung('đôi chết: bản đầu tua xong ⇒ bản sau thấy trùng', (await timBanSong(sp, sp._media.get('chet2')))?.id === 'chet3')
        // nháp tự động trùng ⇒ chuyển "loi" để hiện ở Cần xử lý
        const sp2: any = prismaGia([{ ...goc, id: 'n1', trangThai: 'nhap', tienTrinhDang: null }])
        const gn = (await giuChoCat(sp2, sp2._media.get('n1'), now))!
        await ghiBo(sp2, sp2._media.get('n1'), gn, 'trung', 'Trùng nội dung…', {}, now)
        dung('nháp trùng ⇒ "loi" + lý do', sp2._media.get('n1').trangThai === 'loi' && docTt(sp2._media.get('n1').tienTrinhDang).tuCatBo === 'trung')
    }
    {
        // bản máy chết giữa chừng 3 lần ⇒ ghi nốt
        const sp: any = prismaGia([{ ...goc, ten: 'v', tienTrinhDang: JSON.stringify({ giaiDoan: 'init', san: 'shopee', catThu: 3, catThuLuc: new Date(now - 3600_000).toISOString() }) }])
        dung('hết lượt mà chưa ghi lỗi ⇒ ghi nốt + chuông', await danhDauHetLuot(sp, 'loi1', now) && /3 lần/.test(sp._media.get('loi1').loiCuoi)
            && /máy chủ dừng giữa chừng/.test(sp._media.get('loi1').loiCuoi) && sp._thongBao.length === 1)
        dung('… lần hai không ghi nữa', !(await danhDauHetLuot(sp, 'loi1', now)))
    }

    // ── 7b. chayLenh có luồng đổ vào (29/12/2026: video trạm quay đổ thẳng qua ffmpeg, khỏi giữ hai bản trong /tmp) — dùng node làm lệnh
    {
        const loiSot: any[] = [], bat = (e: any) => { loiSot.push(e) }
        process.on('uncaughtException', bat); process.on('unhandledRejection', bat)
        const khoi = (so: number) => Readable.from((function* () { for (let i = 0; i < so; i++) yield Buffer.alloc(65536, 7) })())
        const DEM = "let n=0;process.stdin.on('data',b=>n+=b.length).on('end',()=>console.log(n))"
        dung('lệnh nhận đủ từng byte của luồng', (await chayLenh(process.execPath, ['-e', DEM], 20_000, khoi(200))).ra.trim() === String(200 * 65536))
        const thu = async (ma: string, luong: Readable, ms = 20_000) => { const t = Date.now(); try { await chayLenh(process.execPath, ['-e', ma], ms, luong); return { loi: '', coKq: false, ms: Date.now() - t, luong } } catch (e: any) { return { loi: String(e?.message), coKq: !!e?.kq, ms: Date.now() - t, luong } } }
        const dut = khoi(5000); let dem = 0
        dut.on('data', () => { if (++dem === 20) dut.destroy(new Error('đứt mạng')) })
        const a = await thu(DEM, dut)
        dung('luồng đứt ⇒ giết lệnh, ném lỗi của LUỒNG (không kèm mã thoát)', a.loi === 'đứt mạng' && !a.coKq && a.ms < 15_000, JSON.stringify({ loi: a.loi, coKq: a.coKq, ms: a.ms }))
        const b = await thu('process.exit(3)', khoi(5000))
        dung('lệnh thoát sớm ⇒ ném mã thoát, dừng luôn việc tải', /thoát mã 3/.test(b.loi) && b.coKq && b.luong.destroyed, b.loi)
        const c = await thu('process.stdin.on("data",()=>{});setInterval(()=>{},1e3)', new Readable({ read() { /* luồng treo */ } }), 1500)
        dung('luồng treo ⇒ quá giờ thì giết và dừng tải', / quá \d+ giây/.test(c.loi) && c.coKq && c.luong.destroyed, c.loi)
        await new Promise(r => setTimeout(r, 50)); process.off('uncaughtException', bat); process.off('unhandledRejection', bat)
        dung('không để lọt lỗi nào ra ngoài (EPIPE lúc lệnh thoát sớm)', !loiSot.length, String(loiSot[0]?.message || ''))
    }

    // ── 8. ffmpeg THẬT (chỉ khi có FFMPEG_PATH) ─────────────────────────────────────────────────────────────────────
    if (process.env.FFMPEG_PATH) {
        const tk = await tuKiemFfmpeg(true)
        dung('tự kiểm ffmpeg (clip 3 giây có hình + tiếng, tua ×1,2)', tk.ok, `${tk.phienBan || ''} ${tk.lyDo || ''} ${tk.ms ?? ''}ms`)
        const thuMuc = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'check-tu-cat-'))
        const ff = process.env.FFMPEG_PATH
        // moov đầu tệp (+faststart) như máy dựng trên trình duyệt
        const taoGia = async (ten: string, giay: number, coTieng: boolean, kich = '720x1280') => {
            const tep = path.join(thuMuc, ten)
            await chayLenh(ff, ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error',
                '-f', 'lavfi', '-i', `testsrc2=s=${kich}:r=30:d=${giay}`,
                ...(coTieng ? ['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${giay}`] : []),
                '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', ...(coTieng ? ['-c:a', 'aac', '-ac', '1'] : []), '-shortest',
                '-movflags', '+faststart', tep], 120_000)
            return tep
        }
        try {
            const v729 = await taoGia('v729.mp4', 72.9, true)
            const r1 = await tuaTep(v729, path.join(thuMuc, 'r729.mp4'))
            dung('tệp 72,9 giây có tiếng ⇒ tua ra ≤ 59,5 giây, đủ hình + tiếng, cùng khung', r1.ttRa.giay <= 59.5 && r1.ttRa.giay >= 57.5 && !!r1.ttRa.tieng && r1.ttRa.video?.w === 720 && r1.ttRa.video?.h === 1280,
                `${r1.ttRa.giay}s · ffmpeg ${r1.msFfmpeg}ms`)
            const v65 = await taoGia('v65.mp4', 65, false)
            const r2 = await tuaTep(v65, path.join(thuMuc, 'r65.mp4'))
            dung('tệp 65 giây KHÔNG tiếng ⇒ tua được', r2.ttRa.giay <= 59.5 && r2.ttRa.giay >= 57.5 && r2.ttRa.tieng === null, `${r2.ttRa.giay}s`)
            const v80 = await taoGia('v80.mp4', 80, true)
            const r3 = await tuaTep(v80, path.join(thuMuc, 'r80.mp4'))
            dung('tệp 80 giây ⇒ cắt đuôi còn 59 giây', r3.cach.cach === 'cat-duoi' && Math.abs(r3.ttRa.giay - 59) < 0.2, `${r3.ttRa.giay}s`)
            const v58 = await taoGia('v58.mp4', 58, true)
            let boVinhVien = ''
            try { await tuaTep(v58, path.join(thuMuc, 'r58.mp4')) } catch (e: any) { boVinhVien = e?.boVinhVien || '' }
            dung('tệp 58 giây ⇒ không tua, báo "ngan" (không thử lại)', boVinhVien === 'ngan')
            // Tệp CỤT (đo 05/12/2026: một tệp máy dựng chỉ còn 8MB đầu — moov báo 60,4 giây, dữ liệu dừng ở 26 giây):
            // bản tua hụt ⇒ KHÔNG được đưa lên; lỗi thường (thử lại tối đa 3 lần rồi dừng hẳn), không phải lý do bỏ ngay
            const vCut = path.join(thuMuc, 'cut.mp4')
            const day = await fs.promises.readFile(v729)
            await fs.promises.writeFile(vCut, day.subarray(0, Math.floor(day.length * 0.4)))
            let loiCut: any = null
            try { await tuaTep(vCut, path.join(thuMuc, 'rcut.mp4')) } catch (e: any) { loiCut = e }
            dung('tệp cụt (moov 72,9 giây, dữ liệu ~40%) ⇒ từ chối bản tua, lỗi thường', !!loiCut && !loiCut.boVinhVien, String(loiCut?.message || 'KHÔNG lỗi').slice(0, 90))
            // webm không thời lượng, không mục lục như máy quay trên trình duyệt ghi ra
            const vWeb = path.join(thuMuc, 'may-quay.webm')
            await chayLenh(ff, ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=12', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-live', '1', '-f', 'webm', vWeb], 60_000)
            const bytes = (await fs.promises.stat(vWeb)).size
            const cat = async (id: string, luong: () => Readable) => { try { const k = await catKhungHinh({ id, ten: 'DON_X_1.webm', bytes, drive: { files: { get: async () => ({ data: luong() }) } } }, { giay: [1, 11] }); return `${k.thoiLuong}|${k.khung.map(x => `${x.giay}:${x.buf.subarray(0, 2).toString('hex')}`)}|${k.loi}` } catch (e: any) { return String(e?.message) } }
            const tamCu = [process.env.TMPDIR, process.env.TEMP, process.env.TMP]; process.env.TMPDIR = process.env.TEMP = process.env.TMP = thuMuc
            let banThuHai = false
            const du = await cat('w1', () => Readable.from((async function* () { for await (const b of fs.createReadStream(vWeb)) yield b; banThuHai = fs.readdirSync(thuMuc).some(x => x.startsWith('khung-') && fs.existsSync(path.join(thuMuc, x, 'vao'))) })()))
            ;['TMPDIR', 'TEMP', 'TMP'].forEach((k, i) => { if (tamCu[i] === undefined) delete process.env[k]; else process.env[k] = tamCu[i] })
            dung('… không giữ thêm bản tải về bên cạnh bản có mục lục (/tmp là RAM)', !banThuHai)
            const thieu = await cat('w2', () => fs.createReadStream(vWeb, { end: Math.floor(bytes / 2) })), rac = await cat('w3', () => Readable.from([Buffer.alloc(bytes, 5)]))
            dung('webm của máy quay đổ thẳng qua ffmpeg ⇒ đúng độ dài, đủ hình', du === '12|1:ffd8,11:ffd8|', du)
            dung('… tải thiếu ⇒ nói tải thiếu, không cắt nửa video', /^Tải video về thiếu \(\d+\/\d+ byte\)/.test(thieu), thieu)
            dung('… không phải video ⇒ nói tệp hỏng', /hỏng hoặc quay dở/.test(rac), rac)
            const v1440 = await taoGia('v1440.mp4', 1, false, '2560x1440')
            let boLon = ''
            try { await tuaTep(v1440, path.join(thuMuc, 'r1440.mp4')) } catch (e: any) { boLon = e?.boVinhVien || '' }
            dung('video 2560×1440 ⇒ bỏ ngay "lon" (trên 1080p vượt RAM + hạn giờ)', boLon === 'lon')
        } finally {
            await fs.promises.rm(thuMuc, { recursive: true, force: true }).catch(() => { })
        }
    } else {
        console.log('· bỏ qua phần ffmpeg thật (đặt FFMPEG_PATH + FFPROBE_PATH để chạy)')
    }

    console.log(loi ? `\n✗ ${loi} ca hỏng` : '\n✓ tất cả đạt')
    process.exit(loi ? 1 : 0)
})().catch(e => { console.error(e); process.exit(1) })
