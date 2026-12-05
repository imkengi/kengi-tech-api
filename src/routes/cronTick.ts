/**
 * NHỊP NGOÀI cho việc chạy nền — Cloud Scheduler gọi POST /api/cron/tick mỗi phút
 * (30/09/2026, chủ shop chọn "cách 1").
 *
 * Vì sao: Cloud Run chạy cpu-throttling=true + min-instances 0 ⇒ setInterval trong tiến
 * trình CHỈ có CPU khi đang có request. Không ai dùng kengi.vn (tối muộn, 7 giờ sáng) là
 * worker đăng bài + tác vụ AI đứng im, kết nối DB nền rớt (>1.000 lỗi P1001 trong 24 giờ
 * đo 30/09). Việc chạy TRONG request này thì có CPU và kết nối.
 *
 * setInterval cũ vẫn để nguyên (ban ngày đông khách vẫn chạy bổ sung) — không đúp vì worker
 * giữ lease từng lượt đăng, tác vụ AI giành việc nguyên tử (aiAgentCron.gianhJob).
 *
 * Khoá: header x-cron-key = HMAC-SHA256(ADMIN_KEY, "kengi-cron-tick-v1"). Không thêm secret
 * mới, và cấu hình Cloud Scheduler KHÔNG chứa ADMIN_KEY thật — lộ khoá này cũng chỉ gọi
 * được nhịp (việc máy chủ vốn tự làm), không vào được route quản trị.
 */
import { Router, Request, Response } from 'express'
import { createHmac, timingSafeEqual } from 'crypto'
import { nhipMktTuNgoai } from '../cron/mktWorker'
import { quetTuNgoai } from '../cron/aiAgentCron'
import { nhacBangChungTuNgoai } from '../cron/nhacBangChungTikTokCron'
import { chupBoNho } from '../lib/canhBoNho'

const router = Router()

export const khoaNhip = (adminKey: string) => createHmac('sha256', adminKey).update('kengi-cron-tick-v1').digest('hex')

function dungKhoa(gui: unknown): boolean {
    const adminKey = process.env.ADMIN_KEY || ''
    if (!adminKey || typeof gui !== 'string' || !gui) return false
    const a = Buffer.from(gui), b = Buffer.from(khoaNhip(adminKey))
    return a.length === b.length && timingSafeEqual(a, b)
}

router.post('/tick', async (req: Request, res: Response) => {
    if (!dungKhoa(req.headers['x-cron-key'])) {
        res.status(401).json({ success: false, error: 'Sai khoá nhịp' })
        return
    }
    const batDau = Date.now()
    const ramDau = chupBoNho()
    const ra: Record<string, string> = {}
    /* Đăng bài trước (nhanh, có giờ hẹn), tác vụ AI sau (có thể vài phút). Một phần hỏng
     * không chặn phần kia. */
    try { ra.dangBai = await nhipMktTuNgoai() } catch (e: any) { ra.dangBai = 'loi: ' + (e?.message || e) }
    /* Kéo mã hàng mới từ KiotViet lúc 0h (12/10/2026): ngoài 00:00–05:59 giờ VN thì về ngay. Trong cửa sổ
     * chạy NGAY TRONG request này để có CPU — lượt đêm bằng setInterval đo 4–7 tiếng vì bị hãm CPU. */
    try {
        const { nhipKeoMaMoi } = await import('../services/kiotvietMaMoi')
        ra.kvMaMoi = await nhipKeoMaMoi()
    } catch (e: any) { ra.kvMaMoi = 'loi: ' + (e?.message || e) }
    /* Hẹn giờ đăng video lên Shopee Video / TikTok (14/10/2026) — đứng TRƯỚC tác vụ AI (có thể chạy vài
     * phút) để video lên đúng giờ. Ngân sách 40 giây; video lớn tải qua nhiều nhịp. lib/henGioDangVideo.ts */
    try {
        const { nhipDangHenGio } = await import('../lib/henGioDangVideo')
        ra.henGioVideo = await nhipDangHenGio(40_000)
    } catch (e: any) { ra.henGioVideo = 'loi: ' + (e?.message || e) }
    try { ra.tacVuAi = (await quetTuNgoai()) ? 'xong' : 'bo-qua' } catch (e: any) { ra.tacVuAi = 'loi: ' + (e?.message || e) }
    /* Flash sale Shopee hàng đợi (15/10/2026): đẩy plan kế tiếp + đóng plan hết giờ mỗi 3 phút. setInterval cũ vẫn chạy bổ
     * sung ban ngày; giành plan trên dòng CSDL nên chạy đôi không đẩy trùng. cron/flashSaleScheduler.ts */
    if (new Date().getUTCMinutes() % 3 === 0) {
        try {
            const { nhipFlashSale } = await import('../cron/flashSaleScheduler')
            ra.flashSale = await nhipFlashSale()
        } catch (e: any) { ra.flashSale = 'loi: ' + (e?.message || e) }
    }
    /* Tự tạo video theo giờ (14/10/2026): video DỰNG trên trình duyệt (máy dựng = tab kengi.vn được chỉ định). Quá
     * giờ tạo 45 phút mà không máy nào xin việc ⇒ báo chuông một lần mỗi ngày. Mỗi 10 phút. lib/videoTuDong.ts */
    if (new Date().getUTCMinutes() % 10 === 5) {
        try {
            const { nhipNhacMayDung } = await import('../lib/videoTuDong')
            ra.mayDungVideo = await nhipNhacMayDung()
        } catch (e: any) { ra.mayDungVideo = 'loi: ' + (e?.message || e) }
    }
    /* Google Drive sắp đầy / đã đầy (05/12/2026): Drive chủ shop là chỗ chứa CHUNG của video đóng hàng và video Media —
     * đầy là cả hai cùng tắc. Mỗi giờ đọc hạn mức (about.get, rẻ), chuông một lần mỗi mức mỗi ngày. lib/dungLuongDrive.ts */
    if (new Date().getUTCMinutes() === 25) {
        try {
            const { nhipBaoDriveDay } = await import('../lib/dungLuongDrive')
            ra.driveDay = await nhipBaoDriveDay()
        } catch (e: any) { ra.driveDay = 'loi: ' + (e?.message || e) }
    }
    /* Nhắc TikTok xác nhận đủ bằng chứng (09/10/2026) — mỗi 10 phút; mỗi giờ một tin / cửa hàng do dấu
     * trong thông báo lo. Chạy ở NHỊP NGOÀI để có CPU cả đêm (cpu-throttling). */
    /* Gửi tin Zalo cho khách (18/10/2026): hàng đợi ZaloDotGuiNhom, mỗi phút tối đa guiMoiPhut nhóm/cửa hàng —
     * gửi dồn bằng Zalo cá nhân là bị khoá tài khoản. Ngân sách 40 giây/nhịp. Xem lib/zaloGui.ts. */
    try {
        const { nhipGuiZalo } = await import('../lib/zaloGui')
        ra.guiZalo = await nhipGuiZalo()
    } catch (e: any) { ra.guiZalo = 'loi: ' + (e?.message || e) }
    /* "Lấy HĐ" theo lệnh /hoadon nhóm Zalo (18/10/2026): bật cho phiếu tạo SAU tin nhắn trong cùng ngày —
     * đơn HUTI về qua webhook KiotViet. Mỗi 5 phút, xét hôm nay + hôm qua. Xem lib/zaloNhom.ts. */
    if (new Date().getUTCMinutes() % 5 === 2) {
        try {
            const { nhipLayHoaDon } = await import('../lib/zaloNhom')
            ra.layHoaDon = await nhipLayHoaDon()
        } catch (e: any) { ra.layHoaDon = 'loi: ' + (e?.message || e) }
    }
    /* Gửi hoá đơn MISA meInvoice cho khách qua nhóm Zalo (29/10/2026, chủ shop: "làm phần gửi luôn đi"): mỗi 10 phút, 7–21 giờ VN,
     * chỉ cửa hàng BẬT tự động gửi; hoá đơn đủ điều kiện vào hàng đợi Zalo (nhipGuiZalo gửi giãn nhịp). lib/guiHoaDonMisa.ts */
    if (new Date().getUTCMinutes() % 10 === 6) {
        try {
            const { nhipGuiHoaDonMisa } = await import('../lib/guiHoaDonMisa')
            ra.guiHoaDonMisa = await nhipGuiHoaDonMisa()
        } catch (e: any) { ra.guiHoaDonMisa = 'loi: ' + (e?.message || e) }
    }
    /* Tồn kẹt ở MÃ ĐÃ GỘP (30/10/2026, chủ shop: "phải luôn có logic chứ"): mỗi 10 phút dời sang mã đích ×hệ số,
     * kèm dòng phiếu/thẻ kho + giá vốn. Dò bằng kết nối registry, cửa hàng không có gì thì không mở client. lib/donTonMaGop.ts */
    if (new Date().getUTCMinutes() % 10 === 8) {
        try {
            const { nhipDonTonMaGop } = await import('../lib/donTonMaGop')
            ra.donTonMaGop = await nhipDonTonMaGop()
        } catch (e: any) { ra.donTonMaGop = 'loi: ' + (e?.message || e) }
    }
    if (new Date().getUTCMinutes() % 10 === 0) {
        try { ra.nhacBangChungTikTok = (await nhacBangChungTuNgoai()) ? 'xong' : 'bo-qua' } catch (e: any) { ra.nhacBangChungTikTok = 'loi: ' + (e?.message || e) }
    }
    /* Push app Shopee Video (11/10/2026): lượt THỬ LẠI của push 38 là thứ đăng nốt video lên Shopee
     * (bìa, sản phẩm, post_video) khi web đã đóng — chạy ở nhịp ngoài để có CPU cả đêm. Quét RIÊNG
     * loại này, ngân sách 40 giây; quét chung vẫn ở hopThuWebhookCron. Xem lib/pushShopeeVideo.ts. */
    try {
        const { quetHopThu } = await import('../services/hopThuWebhook')
        await quetHopThu({ chiNenTang: 'shopee-video', nganSachMs: 40_000 })
        ra.pushVideo = 'xong'
    } catch (e: any) { ra.pushVideo = 'loi: ' + (e?.message || e) }
    /* Tự động đẩy hoá đơn sang MISA theo giờ đặt (20/10/2026, chủ shop: "cron tự động đẩy theo ngày giờ luôn"). Xét mỗi 5 phút;
     * mỗi cửa hàng một lượt/ngày, giành lượt trên dòng MisaConfig. Lượt đầu ngày có thể đọc danh mục MISA 10–60 giây. lib/misaTuDong.ts */
    if (new Date().getUTCMinutes() % 5 === 4) {
        try {
            const { nhipTuDongDayMisa } = await import('../lib/misaTuDong')
            ra.tuDongMisa = await nhipTuDongDayMisa()
        } catch (e: any) { ra.tuDongMisa = 'loi: ' + (e?.message || e) }
    }
    /* Kengi Vault (20/10/2026): nhắc giấy tờ sắp hết hạn (1 tin/cửa hàng/ngày, 8h–21h), dọn thùng rác 30 ngày +
     * phiên tải lên bỏ dở, AI đọc nốt tệp mà tab đã đóng. Mỗi 3 phút; tự giãn nhắc/dọn 15 phút. cron/vaultCron.ts */
    if (new Date().getUTCMinutes() % 3 === 1) {
        try {
            const { nhipKhoTaiLieu } = await import('../cron/vaultCron')
            ra.khoTaiLieu = await nhipKhoTaiLieu(30_000)
        } catch (e: any) { ra.khoTaiLieu = 'loi: ' + (e?.message || e) }
    }
    /* Phiếu thu KiotViet (23/10/2026): kéo sổ quỹ 2 ngày gần nhất, gắn phiếu thu khách vào đúng hoá đơn KV đã
     * phân bổ. Xét ở phút 26 và 56; mỗi cửa hàng tối đa một lượt / 2 giờ (mốc trong KiotVietSyncLog). cron/phieuThuKiotViet.ts */
    if (new Date().getUTCMinutes() % 30 === 26) {
        try {
            const { nhipPhieuThuKV } = await import('../cron/phieuThuKiotViet')
            ra.phieuThuKV = await nhipPhieuThuKV(35_000)
        } catch (e: any) { ra.phieuThuKV = 'loi: ' + (e?.message || e) }
    }

    /* Shopee MII (30/11/2026): đọc tệp Google Sheet S-Retail chia sẻ — mỗi giờ một lượt ở phút 11 (phút trống,
     * không trùng nhịp nào ở trên). Mỗi kênh còn khoá 50 phút trên CSDL (lastSyncAt) nên nhiều bản chạy cùng
     * phút cũng chỉ một bản đọc. services/miiShopee.ts */
    if (new Date().getUTCMinutes() === 11) {
        try {
            const { nhipMii } = await import('../services/miiShopee')
            ra.mii = await nhipMii(40_000)
        } catch (e: any) { ra.mii = 'loi: ' + (e?.message || e) }
    }

    /* Tự tua video Shopee quá 60 giây rồi xếp lịch đăng lại (05/12/2026). Nhịp CHỈ dò (SQL rẻ) rồi gọi yêu cầu riêng
     * POST /tu-cat-video ở dưới: tua mất 30–90 giây, mà Cloud Scheduler KHÔNG chạy chồng nhịp — tua ngay trong nhịp là
     * nhịp phút sau bị bỏ (lỡ đăng video hẹn giờ, gửi Zalo). lib/tuCatVideo.ts */
    try {
        const { kichTuCatVideo } = await import('../lib/tuCatVideo')
        ra.tuCatVideo = await kichTuCatVideo(process.env.ADMIN_KEY ? khoaNhip(process.env.ADMIN_KEY) : '')
    } catch (e: any) { ra.tuCatVideo = 'loi: ' + (e?.message || e) }
    /* Một dòng mỗi nhịp (27/10/2026): RAM đầu → cuối nhịp + việc đăng video đã làm. Cloud Run từng giết máy chủ
     * vì vượt 512 MiB giữa nhịp lúc đang đẩy video lên Shopee — dòng này cho thấy nhịp nào làm RAM nhích bao nhiêu. */
    const ramCuoi = chupBoNho()
    const video = ra.henGioVideo && ra.henGioVideo !== 'khong-co-viec' ? ` · video: ${ra.henGioVideo.slice(0, 160)}` : ''
    const tua = ra.tuCatVideo && /^kich|^loi/.test(ra.tuCatVideo) ? ` · tua: ${ra.tuCatVideo.slice(0, 120)}` : ''
    console.log(`[Nhịp] ${Date.now() - batDau}ms · RAM ${ramDau.cgroupMB ?? ramDau.rssMB}→${ramCuoi.cgroupMB ?? ramCuoi.rssMB}/${ramCuoi.tranMB}MB (rss ${ramCuoi.rssMB}, heap ${ramCuoi.heapMB}, arrayBuffers ${ramCuoi.arrayBuffersMB})${video}${tua}`)
    res.json({ success: true, data: { ...ra, ms: Date.now() - batDau } })
})

/* TỰ TUA VIDEO QUÁ 60 GIÂY (05/12/2026) — nhịp ở trên gọi vào đây khi dò thấy việc. Cùng khoá nhịp. Đẩy đầu đáp NGAY
 * (nhịp chỉ đợi tới đó rồi về) nhưng GIỮ yêu cầu tới khi tua xong: Cloud Run chỉ cấp CPU khi đang có yêu cầu
 * (cpu-throttling). Mỗi lượt một video; cả dịch vụ một video một lúc (giữ chỗ trên dòng SanMedia). lib/tuCatVideo.ts */
router.post('/tu-cat-video', async (req: Request, res: Response) => {
    if (!dungKhoa(req.headers['x-cron-key'])) {
        res.status(401).json({ success: false, error: 'Sai khoá nhịp' })
        return
    }
    res.status(200)
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.flushHeaders()
    const batDau = Date.now()
    let kq: string
    try {
        const { chayTuCat } = await import('../lib/tuCatVideo')
        kq = await chayTuCat()
    } catch (e: any) { kq = 'loi: ' + String(e?.message || e).slice(0, 300) }
    const ram = chupBoNho()
    if (kq !== 'khong-co-viec' && kq !== 'dang-chay') {
        console.log(`[Tự tua video] ${Date.now() - batDau}ms · RAM ${ram.cgroupMB ?? ram.rssMB}/${ram.tranMB}MB · ${kq}`)
    }
    res.end(JSON.stringify({ success: true, data: { kq, ms: Date.now() - batDau } }))
})

export default router
