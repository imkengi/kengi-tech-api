/* Kiểm chứng DUNG LƯỢNG GOOGLE DRIVE + máy dựng chờ khi Drive đầy (lib/dungLuongDrive.ts, lib/videoTuDong.ts) — 05/12/2026.
 *   npx tsx scripts/check-dung-luong-drive.ts
 * Chủ shop gửi ảnh: «Google từ chối mở phiên tải lên (HTTP 403) … The user's Drive storage quota has been exceeded». Đo
 * 04–05/12: máy dựng hỏng 27 lượt liền, lượt nào cũng dựng XONG cả video rồi mới hỏng ở bước tải lên. Bộ này canh:
 *   · nhận đúng lỗi «hết dung lượng» (và KHÔNG nhận nhầm lỗi quyền / lỗi nhịp gọi),
 *   · số đo hạn mức ⇒ đầy / sắp đầy / không giới hạn; đọc hỏng ≠ đầy (không chặn),
 *   · máy dựng xin việc khi Drive đầy ⇒ 'drive-day', KHÔNG giữ chỗ, KHÔNG giao việc; còn chỗ / đọc hỏng ⇒ như cũ,
 *   · máy báo lỗi Drive đầy ⇒ đánh dấu ngay, tạm dừng giữ dấu,
 *   · phân loại tệp trong cây thư mục video (đóng hàng sống / bản trùng / thùng rác / Media). */
import {
    tuStorageQuota, laLoiDriveDay, cauDriveDay, chuDungLuong, docDungLuongDrive, danhDauDriveDay, kiemDriveChoMayDung,
    phanLoaiTep, cheEmail, _xoaDemDungLuong, CON_TOI_THIEU, kieuDriveDay, gopNgoaiCay,
} from '../src/lib/dungLuongDrive'
import { loiDriveDay } from '../src/lib/driveChunkUpload'
import { nhanViec, xongViec } from '../src/lib/videoTuDong'

let loi = 0
const dung = (ten: string, ok: boolean, chiTiet = '') => { if (!ok) loi++; console.log(`${ok ? '✓' : '✗'} ${ten}${chiTiet ? ' — ' + chiTiet : ''}`) }
const GB = 1024 ** 3

/** Nguyên văn thân lỗi Google trong ảnh chủ shop gửi 05/12 (đã rút gọn khoảng trắng). */
const LOI_THAT = `{ "error": { "code": 403, "message": "The user's Drive storage quota has been exceeded.", "errors": [ { "message": "The user's Drive storage quota has been exceeded.", "domain": "usageLimits", "reason": "storageQuotaExceeded" } ] } }`

/** Prisma giả đủ cho nhanViec / xongViec: một dòng SanMediaTuDong, một gian Shopee đã uỷ quyền, chưa video nào hôm nay. */
function prismaGia(o: { choGiuCho?: boolean } = {}) {
    const dong: any = {
        id: 'mac-dinh', bat: true, cauHinh: JSON.stringify({ gioTao: '00:00', moiGian: 2 }), mayDung: null, nhatKy: '[]', giuChoBoi: null, giuChoDen: null,
    }
    let soGiuCho = 0
    return {
        dong, get soGiuCho() { return soGiuCho },
        sanMediaTuDong: {
            findUnique: async () => ({ ...dong }),
            upsert: async ({ update }: any) => { Object.assign(dong, update); return dong },
            updateMany: async ({ data }: any) => {
                if (data?.giuChoBoi) { soGiuCho++; if (!o.choGiuCho) return { count: 0 } }
                Object.assign(dong, data); return { count: 1 }
            },
        },
        onlineChannel: { findMany: async () => [{ id: 'k1', name: 'Gian Một', status: 'active', videoUserId: 'v1' }] },
        sanMedia: { groupBy: async () => [] },
        sanMediaSanPham: { findMany: async () => [] },
    }
}
const MAY = { id: 'may-thu-0001', ten: 'Máy thử', luc: new Date().toISOString() }

async function main() {
    /* ── 1. Nhận lỗi «hết dung lượng» ── */
    dung('thân lỗi 403 thật (ảnh chủ shop) ⇒ Drive đầy', laLoiDriveDay(`Google từ chối mở phiên tải lên (HTTP 403). ${LOI_THAT}`))
    dung('lỗi bị cắt 400 ký tự còn «storageQ…» vẫn nhận nhờ câu message', laLoiDriveDay(`Google từ chối mở phiên tải lên (HTTP 403). { "error": { "code": 403, "message": "The user's Drive storage quota has been exceeded.", "errors": [ { "message": "The user's Drive storage quota has been exceeded.", "domain": "usageLimits", "reason": "storageQ`))
    dung('Error có code DRIVE_DAY ⇒ đầy', laLoiDriveDay(loiDriveDay('mở phiên tải lên (HTTP 403)')))
    dung('câu báo cho chủ shop (máy dựng gửi lại làm thongDiep) ⇒ đầy', laLoiDriveDay(cauDriveDay(null)))
    dung('JSON lỗi googleapis (response.data.error.errors[].reason) ⇒ đầy', laLoiDriveDay({ response: { data: { error: { message: 'x', errors: [{ reason: 'storageQuotaExceeded' }] } } } }))
    dung('lỗi QUYỀN KHÔNG phải đầy', !laLoiDriveDay('Google từ chối mở phiên tải lên (HTTP 403). {"error":{"code":403,"message":"The user does not have sufficient permissions for this file.","errors":[{"reason":"insufficientFilePermissions"}]}}'))
    dung('lỗi NHỊP GỌI (userRateLimitExceeded) KHÔNG phải đầy', !laLoiDriveDay('{"error":{"code":403,"message":"User Rate Limit Exceeded","errors":[{"domain":"usageLimits","reason":"userRateLimitExceeded"}]}}'))
    dung('lỗi giọng đọc / mạng KHÔNG phải đầy', !laLoiDriveDay('Máy giọng đọc chưa mở trên máy dựng: Failed to fetch') && !laLoiDriveDay(undefined) && !laLoiDriveDay(''))

    /* ── 2. Số đo hạn mức ── */
    {
        const q = tuStorageQuota({ limit: String(100 * GB), usage: String(100 * GB - 50 * 1024 * 1024), usageInDrive: String(90 * GB), usageInDriveTrash: String(40 * GB) }, { nguon: 'chu-shop', email: 'a@b.c' })
        dung('còn 50MB / 100GB ⇒ đầy + sắp đầy, phần trăm 100', q.docDuoc && q.day && q.sapDay && q.phanTram === 100 && q.conTrong === 50 * 1024 * 1024, JSON.stringify({ p: (q as any).phanTram, c: (q as any).conTrong }))
        const c = cauDriveDay(q)
        dung('câu Drive đầy có số đã dùng / giới hạn + chỉ vào thùng rác 40 GB + tài khoản', /Đã dùng 100 GB \/ 100 GB/.test(c) && /thùng rác Drive đang giữ 40 GB/.test(c) && /Dọn sạch thùng rác/.test(c) && c.includes('a@b.c'), c)
    }
    {
        const q = tuStorageQuota({ limit: String(2048 * GB), usage: String(1960 * GB), usageInDriveTrash: '0' }, { nguon: 'chu-shop' })
        dung('1.960 / 2.048 GB (95,7%) ⇒ sắp đầy, chưa đầy', q.docDuoc && !q.day && q.sapDay && q.phanTram === 95.7, String((q as any).phanTram))
        dung('thùng rác rỗng ⇒ câu KHÔNG bảo dọn thùng rác', !/thùng rác Drive đang giữ/.test(cauDriveDay({ ...(q as any), day: true })))
    }
    {
        const q = tuStorageQuota({ usage: String(5000 * GB), usageInDrive: String(4000 * GB) }, { nguon: 'chu-shop' })
        dung('không có limit (không giới hạn) ⇒ không bao giờ đầy', q.docDuoc && q.gioiHan === null && !q.day && !q.sapDay && q.phanTram === null)
        dung('câu khi chưa có số ⇒ câu chung, không bịa số', !/Đã dùng/.test(cauDriveDay(q)) && /Dọn thùng rác Drive hoặc mua thêm/.test(cauDriveDay(q)))
    }
    {
        const q = tuStorageQuota({ limit: String(15 * GB), usage: String(15 * GB - CON_TOI_THIEU) }, { nguon: 'chu-shop' })
        dung('còn ĐÚNG ngưỡng 300MB ⇒ chưa đầy (biên)', q.docDuoc && !q.day)
    }
    /* ── 2b. Đầy KIỂU NÀO — dáng ca thật 05/12/2026 (số giả): hạn mức gói miễn phí 15 GB mà đang chứa gấp hàng chục lần ── */
    {
        const q = tuStorageQuota({ limit: String(15 * GB), usage: String(600 * GB), usageInDrive: String(599 * GB), usageInDriveTrash: String(150 * GB) }, { nguon: 'chu-shop', email: 'a@b.c' })
        const k = kieuDriveDay(q)
        dung('15 GB mà chứa 600 GB ⇒ hạn mức bị HẠ (gói Google One hết hạn)', k?.kieu === 'ha-han-muc', JSON.stringify(k))
        const c = cauDriveDay(q)
        dung('câu hạ hạn mức: bảo gia hạn Google One, nói rõ dọn thùng rác KHÔNG đủ', /Google One/.test(c) && /hết hạn/.test(c) && /one\.google\.com/.test(c) && /thì không đủ/.test(c), c)
        dung('câu hạ hạn mức KHÔNG bảo «dọn thùng rác là có chỗ ngay» (câu cũ nói sai)', !/là có chỗ ngay/.test(c))
        dung('câu hạ hạn mức vẫn là lời Drive đầy (máy dựng gửi lại làm thongDiep)', laLoiDriveDay(c))
    }
    {
        // đầy sát mức, thùng rác 20 GB ≥ phần cần nhả ⇒ dọn thùng rác là đủ
        const q = tuStorageQuota({ limit: String(100 * GB), usage: String(100 * GB - 10 * 1024 * 1024), usageInDrive: String(99 * GB), usageInDriveTrash: String(20 * GB) }, { nguon: 'chu-shop' })
        dung('thùng rác đủ nhả ⇒ «don-thung-rac»', kieuDriveDay(q)?.kieu === 'don-thung-rac')
        dung('câu dọn thùng rác: chỉ thẳng «Dọn sạch thùng rác»', /Dọn sạch thùng rác/.test(cauDriveDay(q)) && /là có chỗ ngay/.test(cauDriveDay(q)))
    }
    {
        // đầy sát mức, thùng rác 50 MB < phần cần nhả (~290 MB) ⇒ phải mua thêm / xoá bớt
        const q = tuStorageQuota({ limit: String(100 * GB), usage: String(100 * GB - 10 * 1024 * 1024), usageInDrive: String(99 * GB), usageInDriveTrash: String(50 * 1024 * 1024) }, { nguon: 'chu-shop' })
        const c = cauDriveDay(q)
        dung('thùng rác không đủ ⇒ «can-them», câu bảo mua thêm / xoá bớt, KHÔNG hứa «có chỗ ngay»', kieuDriveDay(q)?.kieu === 'can-them' && /^Google Drive/.test(c) && /Mua thêm dung lượng Google One/.test(c) && !/là có chỗ ngay/.test(c), c)
        // vượt 10 GB (dưới ngưỡng 20%) với thùng rác 4 GB ⇒ vẫn «can-them», kèm số cần nhả
        const q2 = tuStorageQuota({ limit: String(100 * GB), usage: String(110 * GB), usageInDrive: String(109 * GB), usageInDriveTrash: String(4 * GB) }, { nguon: 'chu-shop' })
        dung('vượt 10% ⇒ «can-them» kèm «Cần nhả ít nhất 10,3 GB»', kieuDriveDay(q2)?.kieu === 'can-them' && /Cần nhả ít nhất 10,3 GB/.test(cauDriveDay(q2)), cauDriveDay(q2))
    }
    dung('không có số / không giới hạn ⇒ kieuDriveDay = null', kieuDriveDay(null) === null && kieuDriveDay({ docDuoc: false, lyDo: 'x', docLuc: '' }) === null
        && kieuDriveDay(tuStorageQuota({ usage: '1' }, { nguon: 'chu-shop' })) === null)

    /* ── 2c. Phần Drive NGOÀI cây video Kengi — chỉ gộp số ── */
    {
        const MB = 1024 * 1024
        const g = gopNgoaiCay([
            { name: 'DON_A_1.webm', size: 30 * MB, mimeType: 'video/webm', parents: ['cay1'], createdTime: '2026-12-01T00:00:00Z' },   // trong cây ⇒ bỏ
            { name: 'DON_B_1.webm', size: 30 * MB, mimeType: 'video/webm', parents: ['cu1'], createdTime: '2025-03-01T00:00:00Z' },
            { name: 'HOAN_C_1.webm', size: 20 * MB, mimeType: 'video/webm', parents: ['cu1'], createdTime: '2025-05-01T00:00:00Z' },
            { name: 'DON_D_1.webm', size: 10 * MB, mimeType: 'video/webm', parents: [], createdTime: '2025-01-01T00:00:00Z' },
            { name: 'quay-tet.mp4', size: 500 * MB, mimeType: 'video/mp4', parents: ['rieng'] },
            { name: 'live-1.mp4', size: 300 * MB, mimeType: 'video/mp4', parents: ['live'], createdTime: '2025-06-01T00:00:00Z' },
            { name: 'cam.mov', size: 100 * MB, mimeType: 'video/quicktime', parents: [], createdTime: '2025-02-01T00:00:00Z' },
            { name: 'media-sp.mp4', size: 15 * MB, mimeType: 'video/mp4', parents: ['cay1'] },   // video Media trong cây ⇒ bỏ
            { name: 'anh.jpg', size: 5 * MB, mimeType: 'image/jpeg', parents: ['rieng'] },
            { name: 'so.xlsx', size: 1 * MB, mimeType: 'application/vnd.ms-excel', parents: ['rieng'] },
        ], new Set(['cay1']))
        dung('ngoài cây: đóng hàng 3 tệp / 60MB, bỏ tệp trong cây', g.dongHang.soTep === 3 && g.dongHang.bytes === 60 * MB, JSON.stringify(g.dongHang))
        dung('ngoài cây: cũ nhất / mới nhất của video đóng hàng', g.dongHang.cuNhat === '2025-01-01T00:00:00Z' && g.dongHang.moiNhat === '2025-05-01T00:00:00Z')
        dung('ngoài cây: gộp theo thư mục cha (tệp ở gốc Drive có nhóm riêng)', g.thuMucDongHang.get('cu1')?.bytes === 50 * MB && g.thuMucDongHang.get('(gốc Drive)')?.soTep === 1)
        dung('ngoài cây: video khác / ảnh / khác tách riêng, video trong cây bỏ', g.video.soTep === 3 && g.video.bytes === 900 * MB && g.anh.soTep === 1 && g.khac.soTep === 1, JSON.stringify(g.video))
        dung('ngoài cây: video khác theo định dạng, lớn trước', g.video.theoKieu.length === 2 && g.video.theoKieu[0].mime === 'video/mp4' && g.video.theoKieu[0].bytes === 800 * MB
            && g.video.theoKieu[1].mime === 'video/quicktime' && g.video.theoKieu[1].soTep === 1, JSON.stringify(g.video.theoKieu))
        dung('ngoài cây: video khác gộp theo thư mục + ngày (tệp thiếu ngày không làm lệch)', g.thuMucVideo.get('rieng')?.bytes === 500 * MB && g.thuMucVideo.get('rieng')?.cuNhat === null
            && g.thuMucVideo.get('live')?.moiNhat === '2025-06-01T00:00:00Z' && g.thuMucVideo.get('(gốc Drive)')?.soTep === 1
            && g.video.cuNhat === '2025-02-01T00:00:00Z' && g.video.moiNhat === '2025-06-01T00:00:00Z', JSON.stringify([...g.thuMucVideo]))
    }

    dung('chữ dung lượng: 1.995 GB / 1,5 GB / 850 MB', chuDungLuong(1995 * GB) === '1.995 GB' && chuDungLuong(1.5 * GB) === '1,5 GB' && chuDungLuong(850 * 1024 * 1024) === '850 MB' && chuDungLuong(null) === '—', [chuDungLuong(1995 * GB), chuDungLuong(1.5 * GB), chuDungLuong(850 * 1024 * 1024)].join(' | '))
    dung('che email: chỉ chữ đầu + miền', cheEmail('chu.cua.hang@example.com') === 'c***@example.com' && cheEmail(null) === null)

    /* ── 3. Đọc hạn mức có đệm; đọc hỏng ≠ đầy ── */
    {
        const sp = {}
        let goi = 0
        let quota: any = { limit: String(100 * GB), usage: String(99.99 * GB) }
        const ketNoi = async () => ({ nguon: 'chu-shop' as const, email: 'x@y.z', drive: { about: { get: async () => { goi++; return { data: { storageQuota: quota } } } } } })
        const t0 = Date.parse('2026-12-05T02:00:00Z')
        const a = await docDungLuongDrive(sp, { ketNoi, now: t0 })
        const b = await docDungLuongDrive(sp, { ketNoi, now: t0 + 60_000 })
        dung('đầy ⇒ đọc một lần, lượt sau trong 2 phút dùng đệm', a.docDuoc && a.day && b === a && goi === 1, `goi=${goi}`)
        quota = { limit: String(100 * GB), usage: String(60 * GB) }   // chủ shop dọn thùng rác
        const c = await docDungLuongDrive(sp, { ketNoi, now: t0 + 3 * 60_000 })
        dung('đang đầy thì đệm chỉ 2 phút ⇒ dọn xong là thấy còn chỗ', c.docDuoc && !c.day && goi === 2, `goi=${goi}`)
        const d = await docDungLuongDrive(sp, { ketNoi, now: t0 + 6 * 60_000 })
        dung('còn chỗ thì đệm 5 phút', d === c && goi === 2, `goi=${goi}`)
        const e = await docDungLuongDrive(sp, { ketNoi, now: t0 + 6 * 60_000, lamMoi: true })
        dung('lamMoi ⇒ đọc lại ngay', e !== c && goi === 3)
        // Google từ chối thật (máy dựng / trạm báo) mà số đo còn bảo dư ⇒ vẫn coi là đầy
        danhDauDriveDay(sp, t0 + 7 * 60_000)
        const f = await kiemDriveChoMayDung(sp, { ketNoi, now: t0 + 7 * 60_000 + 1000 })
        dung('đánh dấu đầy (Google đã từ chối) ⇒ máy dựng bị chặn dù số đo cũ còn dư, không gọi lại Google', !!f?.day && goi === 3 && /hết dung lượng/.test(f!.cau), `goi=${goi}`)
        _xoaDemDungLuong(sp)
    }
    {
        const sp = {}
        const hong = async () => { throw new Error('invalid_grant: Token has been expired or revoked.') }
        const q = await docDungLuongDrive(sp, { ketNoi: hong })
        dung('token hỏng ⇒ docDuoc:false kèm lý do, KHÔNG phải đầy', !q.docDuoc && /invalid_grant/.test((q as any).lyDo))
        const k = await kiemDriveChoMayDung(sp, { ketNoi: hong })
        dung('đọc hỏng ⇒ máy dựng KHÔNG bị chặn (đọc hỏng ≠ đầy)', k === null)
        _xoaDemDungLuong(sp)
    }

    /* ── 4. Máy dựng xin việc khi Drive đầy ── */
    const now = Date.parse('2026-12-05T03:00:00Z')   // 10:00 VN, đã qua giờ tạo 00:00
    {
        const p: any = prismaGia({ choGiuCho: true })
        const r: any = await nhanViec(p, { ...MAY }, now, { kiemDrive: async () => ({ day: true, cau: cauDriveDay(null) }) })
        const may = JSON.parse(p.dong.mayDung || 'null')
        dung('Drive đầy ⇒ lyDo drive-day, KHÔNG giao việc', r.viec === null && r.lyDo === 'drive-day' && /hết dung lượng/.test(r.loiMay || ''), r.lyDo)
        dung('Drive đầy ⇒ KHÔNG giữ chỗ máy dựng', p.soGiuCho === 0 && !p.dong.giuChoBoi, `giuCho=${p.soGiuCho}`)
        dung('Drive đầy ⇒ trang thấy dấu drive-day + câu báo, không có hạn tạm dừng', may?.trangThai === 'drive-day' && /hết dung lượng/.test(may?.loiMay || '') && !may?.tamDungDen)
    }
    for (const [ten, kiemDrive] of [
        ['Drive còn chỗ (null)', async () => null],
        ['đọc hạn mức NÉM lỗi', async () => { throw new Error('mạng') }],
        ['route cũ không truyền kiemDrive', undefined],
    ] as const) {
        const p: any = prismaGia({ choGiuCho: false })
        const r: any = await nhanViec(p, { ...MAY }, now, kiemDrive ? { kiemDrive } : {})
        dung(`${ten} ⇒ đi tiếp như cũ (tới bước giữ chỗ)`, r.lyDo === 'may-khac' && p.soGiuCho === 1, r.lyDo)
    }
    {
        // Máy báo lỗi Drive đầy ⇒ tạm dừng 15 phút, dấu drive-day; xin việc giữa lúc tạm dừng ⇒ giữ dấu
        const p: any = prismaGia({ choGiuCho: true })
        await xongViec(p, { ...MAY }, { loai: 'loi-may', thongDiep: `Google từ chối mở phiên tải lên (HTTP 403). ${LOI_THAT}`, channelId: 'k1', sku: 'SKU1' }, now)
        let may = JSON.parse(p.dong.mayDung)
        dung('báo lỗi Drive đầy ⇒ tạm dừng 15 phút + dấu drive-day', may.trangThai === 'drive-day' && Date.parse(may.tamDungDen) === now + 15 * 60_000)
        const k = await kiemDriveChoMayDung(p, { now: now + 30_000, ketNoi: async () => { throw new Error('không được gọi Google') } })
        dung('báo lỗi Drive đầy ⇒ đã đánh dấu đầy trong đệm (khỏi gọi Google)', !!k?.day)
        const r: any = await nhanViec(p, { ...MAY }, now + 60_000)
        may = JSON.parse(p.dong.mayDung)
        dung('xin việc lúc đang tạm dừng ⇒ tam-dung, GIỮ dấu drive-day + câu lỗi', r.lyDo === 'tam-dung' && may.trangThai === 'drive-day' && /storage quota/.test(may.loiMay || ''), r.lyDo)
        _xoaDemDungLuong(p)
    }
    {
        const p: any = prismaGia({ choGiuCho: true })
        await xongViec(p, { ...MAY }, { loai: 'loi-may', thongDiep: 'Máy giọng đọc chưa mở trên máy dựng: Failed to fetch' }, now)
        const may = JSON.parse(p.dong.mayDung)
        dung('lỗi máy KHÁC (giọng đọc) ⇒ tạm dừng như cũ, KHÔNG dấu drive-day', !may.trangThai && Date.parse(may.tamDungDen) === now + 15 * 60_000)
        const k = await kiemDriveChoMayDung(p, { now, ketNoi: async () => ({ nguon: 'chu-shop' as const, drive: { about: { get: async () => ({ data: { storageQuota: { limit: String(100 * GB), usage: String(10 * GB) } } }) } } }) })
        dung('lỗi giọng đọc KHÔNG đánh dấu Drive đầy', k === null)
        _xoaDemDungLuong(p)
    }

    /* ── 5. Phân loại tệp trong cây thư mục video ── */
    {
        const t = (ngayTruoc: number) => new Date(now - ngayTruoc * 86400_000).toISOString()
        const MB = 1024 * 1024
        const r = phanLoaiTep([
            { id: 'a', name: 'DON_SPXVN1_LAN_1.webm', size: 30 * MB, createdTime: t(2), ownerEmail: 'chu@x.y' },
            { id: 'b', name: 'DON_SPXVN1_LAN_1.webm', size: 30 * MB, createdTime: t(2 - 0.001), ownerEmail: 'chu@x.y' },   // bản trùng tải sau
            { id: 'c', name: 'HOAN_GYR9BXMG_1.webm', size: 20 * MB, createdTime: t(40), ownerEmail: 'script@x.y' },
            { id: 'd', name: 'DON_OLD_1.webm', size: 25 * MB, createdTime: t(60), trashed: true, ownerEmail: 'chu@x.y' },
            { id: 'm1', name: 'SKU1_Gian.mp4', size: 18 * MB, createdTime: t(10), ownerEmail: 'chu@x.y' },
            { id: 'm2', name: 'SKU2_Gian.mp4', size: 12 * MB, createdTime: t(10), trashed: true, ownerEmail: 'chu@x.y' },
            { id: 'z', name: 'ghi-chu.txt', size: 1 * MB, createdTime: t(1), ownerEmail: 'chu@x.y' },
        ], new Set(['m1', 'm2']), now)
        dung('đóng hàng sống 3 tệp / 80MB, trùng 1 tệp / 30MB (bản tải SAU)', r.dongHang.song.soTep === 3 && r.dongHang.song.bytes === 80 * MB && r.dongHang.trung.soTep === 1 && r.dongHang.trung.bytes === 30 * MB, JSON.stringify(r.dongHang.song) + JSON.stringify(r.dongHang.trung))
        dung('đóng hàng trong thùng rác 1 tệp / 25MB', r.dongHang.thungRac.soTep === 1 && r.dongHang.thungRac.bytes === 25 * MB)
        dung('tuổi: 0–7 ngày 60MB, 31–45 ngày 20MB', r.dongHang.theoTuoi['0-7'].bytes === 60 * MB && r.dongHang.theoTuoi['31-45'].bytes === 20 * MB && r.dongHang.theoTuoi['>45'].soTep === 0)
        dung('Media nhận theo fileId (sống 18MB, rác 12MB), tệp lạ vào «khác»', r.media.song.bytes === 18 * MB && r.media.thungRac.bytes === 12 * MB && r.khac.song.soTep === 1)
        dung('mới nhất = tệp đóng hàng mới nhất', r.dongHang.moiNhat === t(2 - 0.001))
        dung('chủ sở hữu: tách theo tài khoản, nhiều byte trước', r.nguoiSoHuu[0].email === 'chu@x.y' && r.nguoiSoHuu.length === 2 && r.nguoiSoHuu[1].bytes === 20 * MB)
    }

    console.log(loi ? `\n✗ ${loi} ca SAI` : '\n✓ Tất cả ca đều đúng')
    process.exit(loi ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
