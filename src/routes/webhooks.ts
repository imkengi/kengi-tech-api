import { Router, Request, Response, text } from 'express'
import crypto from 'crypto'
import registryPrisma, { getStorePrisma, giuClient } from '../lib/prisma'
import { ShopeeService } from '../services/platforms/shopee'
import { TikTokService } from '../services/platforms/tiktok'
import { convertOnlineOrderToTransaction, lienKetHangDon } from '../services/orderSync'
import { xetLaiDuKienAnToan, CUA_SO_DON_MOI_MS } from '../lib/laiDuKienDon'
import { syncChannelReturns } from '../services/returnSync'
import { reverseOnlineOrderEffects, isReversalStatus } from '../services/onlineOrderReversal'
import { moTaLoi } from '../lib/gomLoi'
import { cacheGet, cacheSet, cacheDel } from '../lib/cache'
import { publishEvent } from '../lib/pubsub'
import { ghiTinHieuChat } from '../lib/tinHieuChat'
import { tuTraLoiShopee, phuThuocTuTraLoiThat } from '../lib/tuTraLoiShopee'
import { tuTraLoiTikTok, phuThuocTuTraLoiTikTokThat } from '../lib/tuTraLoiTikTok'
import { soanGoiYChoSan } from './chatbot'
import { processComment } from '../services/fanpageAutoReply'
import { nhanPush, dangKyBoXuLyPush, xongPush, boPush, hoanPush, gomTinShopeeBat, MA_PUSH_DON_SHOPEE } from '../services/hopThuWebhook'
import type { TinPush, KetQuaPush } from '../services/hopThuWebhook'
import { nhanPushDon, demTinKhongDung, dangKyGianShopee, type GianShopee, type MaVanDonMoi, type TuPush } from '../services/gomTinShopee'
import type { PlatformOrder } from '../services/platforms/base'
import { giuKhoa, traKhoa } from '../lib/leaderLock'
import { xuLyPushShopeeVideo } from '../lib/pushShopeeVideo'
import { nhanCallbackMisa, xuLyCallbackMisa } from '../lib/misaCallback'
import { kichSomTheoBinhLuan } from '../lib/facebookPilot'
import { docTienIch, TIEN_ICH_FACEBOOK_PILOT } from '../lib/tienIchCuaHang'
import { timKenhVaBanGhi } from '../lib/timKenhWebhook'

const router = Router()

// shop_id / page_id → cửa hàng: lib/timKenhWebhook (gộp lượt dò, một truy vấn registry, đệm riêng 6 giờ — 17/11/2026).

// Shopee push signature: HMAC-SHA256(partner_key, push_url + "|" + raw_body) hex.
// Sent in the Authorization header. Returns true when signature matches.
function verifyShopeeSignature(rawBody: Buffer, url: string, partnerKey: string, signature: string): boolean {
    const baseString = `${url}|${rawBody.toString('utf8')}`
    const expected = crypto.createHmac('sha256', partnerKey).update(baseString).digest('hex')
    try {
        const a = Buffer.from(expected, 'hex')
        const b = Buffer.from(signature, 'hex')
        if (a.length !== b.length) return false
        return crypto.timingSafeEqual(a, b)
    } catch {
        return false
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  SHOPEE WEBHOOK (PUSH NOTIFICATION)
//  No auth required — Shopee sends POST to this endpoint
//  Push Codes:
//    0  = shop authorization
//    3  = order status change  
//    4  = tracking number update
//    5  = Shopee updates
// ═══════════════════════════════════════════════════════════════════════════════

/* ─── PUSH PHIẾU TRẢ QUA HỘP THƯ (13/09/2026, sửa lần 2) ─────────────────────
 *
 * Đo ngay sau khi hộp thư lên: một lượt syncChannelReturns mất ~6,5 PHÚT (gọi ngược
 * API qua proxy, CPU bị bóp), mà khoá debounce 60 s hết hạn giữa chừng → push kế tiếp
 * mở lượt thứ HAI chồng lên lượt đầu (15:44→15:51 và 15:46→15:52, cùng một kênh), và
 * vì lượt quét hộp thư chạy tuần tự nên cả hàng đợi kẹt 6 phút sau nó.
 *
 * Nay mỗi kênh MỘT lượt quét, giành bằng khoá nguyên tử (push code 29 tới THEO CẶP
 * cách nhau ~1 s, từ hai app), chạy NỀN — xử lý push chỉ tốn vài ms:
 *   • lượt quét XONG gần nhất bắt đầu sau lúc push tới → đã bao phủ → xong
 *   • giành được khoá → mở lượt quét nền → hoãn 60 s chờ nó xong
 *   • đang có lượt chạy → hoãn 60 s; lượt đó bắt đầu TRƯỚC push thì lần sau tự mở
 *     lượt mới — một đợt push dồn tốn tối đa HAI lượt quét
 * Hoãn không ăn vào số lần thử của hộp thư. Lượt quét hỏng thì không ghi mốc xong →
 * push còn hoãn tự mở lại lượt khác. */
async function xuLyPushPhieuTra(
    tin: TinPush, channel: any, storePrisma: any, soNgay: number, nhan: string,
): Promise<KetQuaPush> {
    const mocXong = `webhook:${tin.platform}:returns:${channel.id}:xong`
    const xongLuc = Number(await cacheGet(mocXong)) || 0
    if (xongLuc >= tin.nhanLuc.getTime()) {
        console.log(`${nhan} — lượt quét bắt đầu sau push này đã xong`)
        return xongPush('lượt quét phiếu trả bắt đầu sau push đã xong')
    }
    const tenKhoa = `quet-phieu-tra:${tin.platform}:${channel.id}`
    if (!(await giuKhoa(tenKhoa, 30 * 60_000))) {
        return hoanPush('đang có lượt quét phiếu trả chạy — đợi xong', 60)
    }
    const batDau = Date.now()
    void (async () => {
        try {
            const r = await syncChannelReturns(storePrisma, channel, new Date(batDau - soNgay * 86400_000))
            /* Lùi mốc 2 s: đồng hồ DB (nhanLuc) và đồng hồ máy chủ lệch nhau cỡ dưới 1 s —
             * thà quét thừa một lượt còn hơn coi nhầm push tới NGAY sau lúc bắt đầu là đã bao phủ. */
            await cacheSet(mocXong, batDau - 2_000, 24 * 3600)
            console.log(`${nhan} → +${r.synced} mới, ${r.skipped} đã có, ${r.errors.length} lỗi (quét ${Math.round((Date.now() - batDau) / 1000)}s)`)
        } catch (e: any) {
            console.error(`${nhan} — đồng bộ phiếu trả HỎNG cho ${channel.name}: ${moTaLoi(e)}`)
        } finally {
            await traKhoa(tenKhoa)
        }
    })()
    console.log(`${nhan} — mở lượt quét phiếu trả chạy nền`)
    return hoanPush('đã mở lượt quét phiếu trả chạy nền — đợi xong', 60)
}

router.post('/shopee', async (req: Request, res: Response) => {
    /* TRẢ 200 VỚI THÂN RỖNG (03/09/2026).
     *
     * Shopee đòi phản hồi 2xx và THÂN RỖNG. Bản trước trả `{"success":true}` —
     * vẫn là 200 nhưng có thân, và bấm "Verify" bên console thì Shopee gửi lại
     * tin xác minh liên tục mà không chịu qua (đo: 13 lượt code=0 trong một giờ,
     * không có lấy một push đơn nào).
     *
     * Trả lời NGAY rồi mới xử lý: Shopee tính giờ chờ ngắn và gửi lại nếu chậm,
     * mà lấy chi tiết đơn thì phải gọi ngược API Shopee nên không kịp. */
    /* GHI XONG MỚI TRẢ 200 (13/09/2026). "Trả ngay" làm RƠI push: lỗi sau khi đã trả
     * 200 chỉ console.error nên Shopee không bao giờ đẩy lại (đo 24 h: rơi 416/5.027).
     * Giờ GHI push vào hộp thư trước (một INSERT) → xử lý tại chỗ tối đa 2 s → trả 200
     * thân rỗng; chưa xong hay hỏng thì hộp thư chạy tiếp/thử lại. Ghi hộp thư hỏng →
     * 503 cho Shopee đẩy lại. Xem services/hopThuWebhook.ts. */
    const body = req.body || {}
    const pushCode = body.code

    // code 0 = Shopee xác minh URL (bấm Verify bên console) → 200 rỗng ngay, không vào hộp thư.
    if (pushCode === 0) {
        console.log(`[Shopee Webhook] ✅ Xác minh URL — đã trả 200 thân rỗng`)
        res.status(200).end()
        return
    }

    /* LOẠI PUSH KHÔNG DÙNG (19/12/2026): chừng 1/5 số push là loại hệ thống không xử lý (đổi giá, đổi tồn trên sàn…). Trước đây
     * vẫn ghi hộp thư rồi mới bỏ; nay nhận rồi thôi, chỉ đếm. */
    if (!MA_PUSH_NHAN.has(Number(pushCode))) {
        demTinKhongDung()
        res.status(200).end()
        return
    }

    const rawBody: Buffer | undefined = (req as any).rawBody
    const signature = String(req.header('authorization') || req.header('x-shopee-signature') || '').trim()
    const pushUrl = process.env.SHOPEE_WEBHOOK_URL ||
        `${req.protocol}://${req.get('host')}${req.originalUrl}`

    console.log(`[Shopee Webhook] code=${pushCode} shop=${String(body.shop_id)} data=${JSON.stringify(body.data || {}).substring(0, 300)}`)

    /* Push mang mã ĐƠN: ghi rồi trả lời ngay, lượt gom hỏi Shopee theo lô (services/gomTinShopee.ts, 19/12/2026).
     * Chat (10) và phiếu trả (29) không hỏi chi tiết đơn ⇒ vẫn xử lý từng tin như cũ. */
    const nhan = gomTinShopeeBat() && MA_PUSH_DON_SHOPEE.includes(Number(pushCode)) ? nhanPushDon : nhanPush
    await nhan(
        { platform: 'shopee', body, rawBody, signature, pushUrl },
        () => { res.status(200).end() },
        () => { res.status(503).end() },
    )
})

/* MÃ PUSH NHẬN (12/09/2026, chủ shop: "ráng sửa webhook nhận đầy đủ nhất có thể
 * để không phải phụ thuộc sync cron"). Đếm 7 ngày log prod TRƯỚC khi mở, kèm
 * payload thật của từng mã:
 *   3  trạng thái đơn                                        308 lượt
 *   30 fulfillment_status, LOGISTICS_DELIVERY_DONE + giờ     237 — GIỜ NHẬN HÀNG
 *   47 changed_fields logistics_channel_id / ship_by_date    117 — đổi ĐVVC, hạn bàn giao
 *   4  mã vận đơn                                             85
 *   29 return_status + return_sn                              32 — PHIẾU TRẢ HÀNG
 *   15 kiện hàng status READY                                 22
 *   10 chat                                                   13
 * Trước đó chỉ nhận 3, 4, 10: ba loại còn lại rơi vào log "bỏ qua" rồi phải chờ
 * cron 30' vớt, riêng phiếu trả chờ tới lượt quét trả hàng. */
const MA_PUSH_NHAN = new Set([3, 4, 10, 15, 29, 30, 47])

/* ── Dò kênh theo shop_id (17/11/2026, lib/timKenhWebhook): GỘP lượt dò — push cùng shop chờ chung một lượt —,
 * MỘT truy vấn qua client registry thay cho mở client từng cửa hàng, đệm riêng 6 giờ. Trước đây bản máy vừa bật
 * giữa đợt dồn để ~100 push cùng tự dò 12 cửa hàng ⇒ 689 "Too many database connections" trong 25 giây (16/11 07:03).
 * Đọc hỏng (pool đầy, mất kết nối) thì NÉM để hộp thư thử lại — không đọc được ≠ không có kênh. */
async function timGianShopee(shopId: string): Promise<{ channel: any; storePrisma: any; schema: string } | null> {
    const tim = await timKenhVaBanGhi('shopee', shopId, schema =>
        getStorePrisma(schema).onlineChannel.findFirst({ where: { platform: 'shopee', shopId } }))
    return tim ? { channel: tim.banGhi, storePrisma: getStorePrisma(tim.schema), schema: tim.schema } : null
}

const maDonShopee = (tin: TinPush): string => { const d = tin.body?.data || {}; return String(d.ordersn || d.order_sn || '') }

type KhoaKy = { ten: string; key: string }

/* ── KIỂM CHỮ KÝ: THỬ NHIỀU KHOÁ (03/09/2026) ────────────────────────
 *
 * Shopee ký push bằng "Live Push Partner Key" — bên console nó là ô RIÊNG,
 * có nút Reset riêng, nên rất có thể KHÁC khoá API đang lưu ở `apiSecret`.
 * Bản cũ chỉ thử một khoá rồi im lặng bỏ push; chủ shop sẽ thấy "Shopee báo
 * gửi thành công" mà mã vận đơn không về, không có manh mối nào.
 *
 * Ba cửa hàng của mình nằm trên BA app Shopee khác nhau, mỗi app một khoá,
 * nên KHÔNG dùng được một biến môi trường chung — `SHOPEE_PARTNER_KEY` đặt
 * vào là hỏng hai shop. Ưu tiên khoá theo TỪNG KÊNH.
 *
 * Thử lần lượt và nói rõ khoá nào khớp, để lần sau khỏi mò. */
/* 10/09/2026 — thêm khoá của APP VIDEO. Đo 24h: 1.366 push của Kengi Store bị
 * "chữ ký không khớp" mà vẫn có push cùng đơn qua được — mỗi sự kiện Shopee
 * đẩy HAI bản, từ HAI app cùng trỏ một URL (app bán hàng + app Shopee Video
 * uỷ quyền 08/09), mỗi app ký bằng khoá riêng. Bản của app Video bị bỏ; bình
 * thường vô hại vì bản kia đã lưu — nhưng khi bản kia hỏng giữa chừng (gọi
 * chi tiết đơn lỗi) thì MẤT LUÔN mã vận đơn, quét đóng gói không ra. */
/* Đo sau vá (10:28–10:42 10/09): khoá app Video KHÔNG khớp bản nào (0/58), bản
 * thứ hai vẫn bị bỏ ⇒ nó ký bằng khoá KHÁC. Một cửa hàng có nhiều gian trên
 * nhiều app (Kengi Store / Tools / Electric), shop có thể được uỷ quyền cho
 * hơn một app của cùng chủ ⇒ thử luôn khoá của MỌI kênh Shopee trong cửa
 * hàng. Vẫn là HMAC kiểm thật, chỉ mở rộng tập khoá của chính chủ shop. */
/* Đọc khoá hỏng thì NÉM cho hộp thư thử lại (19/12/2026): thiếu khoá gian anh em là chữ ký "không khớp" ⇒ bỏ oan push thật. */
async function khoaKyCuaGian(channel: any, storePrisma: any): Promise<KhoaKy[]> {
    const kenhAnhEm: any[] = await storePrisma.onlineChannel.findMany({
        where: { platform: 'shopee', id: { not: channel.id } },
        select: { name: true, webhookSecret: true, apiSecret: true, videoPartnerKey: true },
    })
    const ungVienKhoaTho: KhoaKy[] = [
        { ten: 'channel.webhookSecret', key: channel.webhookSecret || '' },
        { ten: 'channel.apiSecret', key: channel.apiSecret || '' },
        { ten: 'channel.videoPartnerKey', key: channel.videoPartnerKey || '' },
        { ten: 'env.SHOPEE_PARTNER_KEY', key: process.env.SHOPEE_PARTNER_KEY || '' },
        ...kenhAnhEm.flatMap(k => [
            { ten: `kênh "${k.name}".webhookSecret`, key: k.webhookSecret || '' },
            { ten: `kênh "${k.name}".apiSecret`, key: k.apiSecret || '' },
            { ten: `kênh "${k.name}".videoPartnerKey`, key: k.videoPartnerKey || '' },
        ]),
    ].filter(x => !!x.key)
    const daThay = new Set<string>()
    return ungVienKhoaTho.filter(x => (daThay.has(x.key) ? false : (daThay.add(x.key), true)))
}

const daBaoKhoaKhop = new Set<string>()
/** null = chữ ký đúng; chuỗi = lý do bỏ push. */
function kiemChuKyShopee(tin: TinPush, channel: any, ungVienKhoa: KhoaKy[]): string | null {
    const { rawBody, signature, pushUrl } = tin
    const shopId = String(tin.body?.shop_id)
    const pushCode = tin.body?.code
    /* 12/11/2026 — ba nhánh dưới từng "xử lý mà KHÔNG kiểm": ai biết shop_id (công khai trên trang gian hàng) bỏ header
     * Authorization là đẩy được push giả (đổi trạng thái đơn, kích đồng bộ). Đo nhật ký 30 ngày (13/10→12/11): 0 lần đi
     * ba nhánh này — push thật của Shopee luôn có chữ ký ⇒ chặn hết, không mất push thật nào. */
    if (ungVienKhoa.length === 0) {
        console.warn(`[Shopee Webhook] Kênh ${channel.name} chưa có khoá nào để kiểm chữ ký (shop_id=${shopId}) — BỎ push`)
        return `kênh ${channel.name} chưa có khoá kiểm chữ ký`
    } else if (!signature) {
        console.warn(`[Shopee Webhook] Không có header Authorization (shop_id=${shopId}) — BỎ push`)
        return 'push không có chữ ký'
    } else if (!rawBody) {
        console.warn(`[Shopee Webhook] Không đọc được thân thô — BỎ push (không kiểm được chữ ký)`)
        return 'không đọc được thân thô để kiểm chữ ký'
    } else {
        /* Thử thêm URL thay thế: Shopee ký theo URL KHAI TRONG CONSOLE, còn ta ghép
         * từ host thật. App khác có thể khai kengi.vn (302 sang api) hay lệch dấu
         * '/'. Ghi rõ cặp (khoá, url) nào khớp để lần sau khỏi mò. */
        const ungVienUrl = [...new Set([
            pushUrl,
            'https://api.kengi.vn/api/webhooks/shopee',
            'https://kengi.vn/api/webhooks/shopee',
            pushUrl.endsWith('/') ? pushUrl.slice(0, -1) : pushUrl + '/',
        ])]
        let khop: { ten: string; key: string; url?: string } | undefined
        for (const u of ungVienUrl) {
            const k = ungVienKhoa.find(x => verifyShopeeSignature(rawBody, u, x.key, signature))
            if (k) { khop = { ...k, url: u }; break }
        }
        if (!khop) {
            // Chẩn đoán: bản bị bỏ đến từ đâu, dài bao nhiêu — để phân biệt "app khác"
            // với "Shopee gửi lại" hay "thân bị đổi dọc đường".
            // (13/09: chạy từ hộp thư nên không còn IP/user-agent của request; pushUrl đã gồm host + path.)
            console.error(`[Shopee Webhook] chẩn đoán chữ ký: sig=${signature.slice(0, 10)}… url=${pushUrl} tin=${tin.id} lần=${tin.soLanThu} ` +
                `khoá=${ungVienKhoa.length} url=${ungVienUrl.length} body=${rawBody.length}B`)
        }
        if (!khop) {
            console.error(
                `[Shopee Webhook] ❌ CHỮ KÝ KHÔNG KHỚP — bỏ push code=${pushCode} của kênh "${channel.name}" (shop_id=${shopId}).
` +
                `   Đã thử ${ungVienKhoa.length} khoá: ${ungVienKhoa.map(x => x.ten).join(', ')}.
` +
                `   URL dùng để ký: ${pushUrl}
` +
                `   CÁCH CHỮA: vào Shopee Open Platform → Push Mechanism → Set Push, chép "Live Push Partner Key" ` +
                `của app này rồi lưu vào webhookSecret của kênh. Nếu URL trên KHÁC chuỗi đã khai bên console ` +
                `thì đặt biến SHOPEE_WEBHOOK_URL đúng bằng chuỗi đó (Shopee ký theo URL, sai một ký tự là lệch).`,
            )
            return `chữ ký không khớp ${ungVienKhoa.length} khoá (bản của app khác?)`
        }
        if (khop.ten !== 'channel.webhookSecret' && !daBaoKhoaKhop.has(`${channel.id}|${khop.ten}`)) {
            // Khớp bằng khoá dự phòng — chạy được, nhưng nên khai đúng chỗ cho rõ ràng (mỗi khoá báo một lần là đủ)
            daBaoKhoaKhop.add(`${channel.id}|${khop.ten}`)
            console.log(`[Shopee Webhook] chữ ký khớp bằng ${khop.ten} @ ${khop.url} (kênh ${channel.name})`)
        }
    }
    return null
}

/** Push nói sẵn gì về đơn, khỏi hỏi Shopee: mã vận đơn (mã 4) và giờ giao xong (mã 30). */
function tuPushShopee(tin: TinPush): TuPush {
    const data = tin.body?.data || {}
    /* MÃ VẬN ĐƠN LẤY THẲNG TỪ PUSH (03/09/2026).
     *
     * Push code 4 mang sẵn `tracking_no` trong thân, nhưng bản cũ bỏ qua nó và
     * chỉ đọc `orderDetail.trackingNumber` từ lượt gọi ngược API — mà lượt đó
     * trả rỗng. Đo thật hôm nay: push nói `"tracking_no":"GYYUGRH6"` mà log ghi
     * `tracking=none` — đúng thứ chủ shop cần thì bị vứt đi.
     *
     * Đây cũng là đường NHANH NHẤT: khỏi chờ Shopee cập nhật xong bên API. */
    const maVanDonTuPush = String((data as any).tracking_no || (data as any).tracking_number || '').trim()
    /* Push 30 `fulfillment_status=LOGISTICS_DELIVERY_DONE` + `update_time` (giây) = đúng
     * lúc giao thành công. CHỈ nhận mốc này, không nhận mốc khác của code 30
     * (PICKUP_DONE, DELIVERY_FAILED…) kẻo ghi nhầm ngày nhận hàng. */
    const ngayNhanTuPush = Number(tin.body?.code) === 30
        && /DELIVERY_DONE/i.test(String((data as any).fulfillment_status || ''))
        && Number((data as any).update_time) > 0
        ? new Date(Number((data as any).update_time) * 1000)
        : null
    return { maVanDon: maVanDonTuPush, ngayNhan: ngayNhanTuPush }
}

/**
 * Lưu một đơn vừa hỏi được từ Shopee: tạo / cập nhật, nối hàng với kho, đảo đơn huỷ, xét lãi dự kiến. Dùng chung cho đường
 * từng tin và lượt gom. `chiDienMaTrong`: mã vận đơn trong push chỉ điền khi đơn chưa có mã (lượt gom đã ghi mã từ trước).
 */
async function luuDonShopee(storePrisma: any, channel: any, orderSn: string, orderDetail: PlatformOrder, tuPush: TuPush, chiDienMaTrong = false): Promise<void> {
    const { maVanDon: maVanDonTuPush, ngayNhan: ngayNhanTuPush } = tuPush
    // Find existing order in DB
    const existing = await storePrisma.onlineOrder.findFirst({
        where: { externalOrderId: orderSn, channelId: channel.id },
    })
    /** đơn cần xét lãi dự kiến cuối handler — đơn mới, hoặc đơn đã có nhưng còn trong cửa sổ "đơn mới" */
    let idXetLai: string | null = existing && Date.now() - new Date(existing.createdAt).getTime() < CUA_SO_DON_MOI_MS ? existing.id : null

    if (existing) {
        const maTuPush = chiDienMaTrong && existing.trackingNumber ? '' : maVanDonTuPush
        const _mvd = maTuPush || orderDetail.trackingNumber
        // Update existing order
        await storePrisma.onlineOrder.update({
            where: { id: existing.id },
            data: {
                status: orderDetail.status,
                externalStatus: orderDetail.externalStatus,
                paymentStatus: orderDetail.paymentStatus,
                /* Không có mã mới thì KHÔNG đụng cột này: ghi lại mã cũ vừa đọc là đè mất mã mà push khác vừa ghi xen vào. */
                ...(_mvd ? { trackingNumber: _mvd } : {}),
                shippingCarrier: orderDetail.shippingCarrier || existing.shippingCarrier,
                shippedAt: orderDetail.shippedAt ? new Date(orderDetail.shippedAt) : existing.shippedAt,
                /* GIỜ NHẬN HÀNG: get_order_detail của Shopee KHÔNG trả giờ giao thành công
                 * — đó là lý do cron phải gọi thêm API hành trình để vá (đo 12/09: 8–11 đơn
                 * mỗi lượt). Push code 30 mang sẵn giờ đó ở `update_time`, lấy luôn. */
                deliveredAt: orderDetail.deliveredAt ? new Date(orderDetail.deliveredAt) : (ngayNhanTuPush || existing.deliveredAt),
                paidAt: orderDetail.paidAt ? new Date(orderDetail.paidAt) : existing.paidAt,
                /* Hạn bàn giao + cờ hoả tốc: push 47 báo đổi đơn vị vận chuyển / ship_by_date.
                 * Chỉ NÂNG cờ hoả tốc, không hạ (get_channel_list lỗi → false giả) — cùng quy
                 * ước với đường sync ở onlineOrders.ts. */
                shipByDate: (orderDetail as any).shipByDate ? new Date((orderDetail as any).shipByDate) : (existing as any).shipByDate,
                ...((orderDetail as any).isInstant ? { isInstant: true } : {}),
                syncedAt: new Date(),
            },
        })
        console.log(`[Shopee Webhook] ✅ Updated ${orderSn} → status=${orderDetail.status} `
            + `tracking=${_mvd || existing.trackingNumber || 'none'}${maTuPush ? ' (từ push)' : ''}`)

        /* Liên kết hàng ↔ kho NGAY khi đơn về, không đợi lập phiếu: đơn chờ xác
         * nhận không lập phiếu (09/09) mà trang đóng gói cần mã hàng + ảnh từ
         * liên kết này. Đã liên kết hết thì hàm trả 0 sau một truy vấn. */
        try { await lienKetHangDon(storePrisma, existing.id) } catch { /* không chặn webhook */ }

        // Đơn chuyển sang hủy/hoàn chung cuộc → đảo hiệu ứng (hoàn kho + void
        // HĐ đã convert + đảo bút toán). Idempotent nên gọi lặp lại vô hại.
        if (isReversalStatus(orderDetail.status)) {
            try {
                await reverseOnlineOrderEffects(storePrisma, existing)
            } catch (revErr: any) {
                // Đảo hiệu ứng idempotent → để hộp thư thử lại, đừng bỏ đơn huỷ chưa hoàn kho.
                console.error(`[Shopee Webhook] Reversal failed for ${orderSn}: ${moTaLoi(revErr)}`)
                throw revErr
            }
        }
    } else {
        // Create new order
        const newOrder = await storePrisma.onlineOrder.create({
            data: {
                orderNumber: orderDetail.orderNumber,
                channelId: channel.id,
                channelName: channel.name,
                platform: 'shopee',
                externalOrderId: orderSn,
                externalStatus: orderDetail.externalStatus,
                customerName: orderDetail.customerName,
                customerPhone: orderDetail.customerPhone || null,
                customerEmail: orderDetail.customerEmail || null,
                shippingAddress: orderDetail.shippingAddress || null,
                status: orderDetail.status,
                subtotal: orderDetail.subtotal,
                discount: orderDetail.discount,
                shippingFee: orderDetail.shippingFee,
                total: orderDetail.total,
                paymentMethod: orderDetail.paymentMethod || null,
                paymentStatus: orderDetail.paymentStatus,
                trackingNumber: maVanDonTuPush || orderDetail.trackingNumber || null,
                shippingCarrier: orderDetail.shippingCarrier || null,
                paidAt: orderDetail.paidAt ? new Date(orderDetail.paidAt) : null,
                shippedAt: orderDetail.shippedAt ? new Date(orderDetail.shippedAt) : null,
                deliveredAt: orderDetail.deliveredAt ? new Date(orderDetail.deliveredAt) : null,
                shipByDate: (orderDetail as any).shipByDate ? new Date((orderDetail as any).shipByDate) : null,
                isInstant: !!(orderDetail as any).isInstant,
                syncedAt: new Date(),
                createdAt: new Date(orderDetail.createdAt),
                // PHÍ SÀN KHÔNG TỰ TÍNH — đồng nhất với đường sync tay/cron
                // (onlineOrders.ts, khối tạo đơn). Trước đây chỗ này ghi
                // total × hoa hồng cấu hình (mặc định 6%) và netRevenue = total −
                // phí − shippingFee, rồi để đó NHƯ PHÍ THẬT. Hai hậu quả đo được
                // 06/09/2026:
                //  1. cron đối soát phí (autoSync) chỉ quét đơn platformFee = 0,
                //     nên đơn webhook mang số ước tính > 0 KHÔNG BAO GIỜ được đối
                //     soát lại — giữ phí bịa vĩnh viễn.
                //  2. computeOrderProfits coi netRevenue > 0 là "đã đối soát" →
                //     lợi nhuận của chúng hiện KHÔNG có dấu "~" dù là ước tính.
                // Để 0/0/0 = "chưa đối soát"; giao diện hiện "—"; cron và
                // /sync-fees sẽ điền phí THẬT từ escrow/settlement.
                platformFeeRate: 0,
                platformFee: 0,
                netRevenue: 0,
                items: {
                    create: orderDetail.items.map(item => ({
                        externalItemId: item.externalItemId || '',
                        productName: item.productName,
                        sku: item.sku || null,
                        quantity: item.quantity,
                        unitPrice: item.unitPrice,
                        discount: item.discount || 0,
                        lineTotal: item.lineTotal,
                    })),
                },
            },
        })
        console.log(`[Shopee Webhook] ✅ Created new order ${orderSn} → ${orderDetail.status}`)
        // Liên kết hàng ↔ kho ngay lúc về (xem chú thích ở nhánh Updated phía trên).
        try { await lienKetHangDon(storePrisma, newOrder.id) } catch { /* không chặn webhook */ }
        idXetLai = newOrder.id
    }

    /* LÃI DỰ KIẾN + BÁO ĐỘNG LỖ NGAY (18/11/2026) — đặt CUỐI, sau liên kết hàng ↔ kho (giá vốn cần mã hàng). Đơn mới, hoặc push
     * đổi trạng thái của đơn ≤ 24 giờ mà lần trước chưa xét được (đã xét thì một truy vấn khoá chính). Không bao giờ ném. */
    if (idXetLai) await xetLaiDuKienAnToan(storePrisma, [idXetLai], 'webhook')
}

/** Xử lý một push Shopee lấy từ hộp thư. Ném = lỗi tạm thời → hộp thư thử lại. */
async function xuLyPushShopee(tin: TinPush): Promise<KetQuaPush> {
    const body = tin.body || {}
    const shopId = String(body.shop_id)
    const pushCode = body.code
    const data = body.data || {}

    if (tin.soLanThu > 1) {
        console.log(`[Shopee Webhook] (thử lại lần ${tin.soLanThu}, tin ${tin.id}) code=${pushCode} shop=${shopId} đơn=${data.ordersn || data.order_sn || ''}`)
    }
    if (!MA_PUSH_NHAN.has(Number(pushCode))) {
        console.log(`[Shopee Webhook] Bỏ qua push code ${pushCode} (nhận ${[...MA_PUSH_NHAN].join(', ')})`)
        return boPush(`mã push ${pushCode} không nhận`)
    }

    const orderSn = maDonShopee(tin)
    if (!orderSn && pushCode !== 10) {
        console.log(`[Shopee Webhook] No ordersn in data`)
        return boPush('push không có ordersn')
    }

    const gian = await timGianShopee(shopId)
    if (!gian) {
        console.log(`[Shopee Webhook] No channel found for shop_id=${shopId}`)
        return boPush(`không có kênh Shopee nào mang shop_id=${shopId}`)
    }
    const { channel, storePrisma } = gian
    const resolvedSchema: string | null = gian.schema

    const saiChuKy = kiemChuKyShopee(tin, channel, await khoaKyCuaGian(channel, storePrisma))
    if (saiChuKy) return boPush(saiChuKy)

    // ── Code 10: tin nhắn chat mới → đẩy realtime cho FE refresh khung chat ──
    // (FE đang poll chat; event này cho phép refresh tức thì khi có socket.)
    if (pushCode === 10) {
        let content: any = data.content || data
        if (typeof content === 'string') { try { content = JSON.parse(content) } catch { } }
        /* Tín hiệu trong DB (24/10/2026, lib/tinHieuChat.ts) — sự kiện publishEvent bên dưới chỉ tới được
         * trình duyệt nối cùng bản Cloud Run (prod không có Redis). Web hỏi tín hiệu 5 giây/lần rồi mới gọi
         * Shopee. Ghi hỏng thì NÉM: hộp thư webhook thử lại push này, đừng để tin mới lặng lẽ không báo. */
        await ghiTinHieuChat(storePrisma, String(channel.id), String(content.conversation_id || '') || null)
        publishEvent(resolvedSchema || undefined, 'chat:new-platform-message', {
            platform: 'shopee',
            channelId: channel.id,
            channelName: channel.name,
            conversationId: String(content.conversation_id || ''),
            messageId: String(content.message_id || ''),
            fromUserName: content.from_user_name || content.from_user_id || '',
            messageType: content.message_type || 'text',
            text: content.content?.text || '',
        }).catch(() => { })
        /* Tự trả lời bằng chatbot (24/10/2026, lib/tuTraLoiShopee.ts) — công tắc từng gian, MẶC ĐỊNH TẮT. Chạy NỀN (đợi
         * gom tin + một lượt AI 5–20 giây), không giữ push trong hộp thư; tuTraLoiShopee không bao giờ ném. */
        const sch = resolvedSchema || ''
        void tuTraLoiShopee(channel, content, phuThuocTuTraLoiThat(storePrisma, (cauHoi, lichSu, tenKenh) =>
            soanGoiYChoSan(storePrisma, sch, '', { name: tenKenh, platform: 'shopee' }, cauHoi, lichSu)))
        console.log(`[Shopee Webhook] 💬 New chat message → published for channel ${channel.name}`)
        return xongPush('tin nhắn chat')
    }

    /* ── Code 29: phiếu trả hàng đổi trạng thái → đồng bộ NGAY ──────────────
     * Push mang sẵn return_sn + order_sn, nhưng bộ đồng bộ phiếu trả làm việc
     * theo KHUNG NGÀY (upsert, nắn ngày phiếu, đảo đơn khi hoàn tiền, vá mã vận
     * đơn trả) nên gọi lại chính nó với khung hẹp 3 ngày, đừng chép tay logic đó
     * ra đây. Debounce 60s/kênh: Shopee bắn 2–3 push cho một phiếu (return_status
     * rồi return_solution rồi logistics_status) — đo 7 ngày: 32 push. */
    if (pushCode === 29) {
        return xuLyPushPhieuTra(tin, channel, storePrisma, 3,
            `[Shopee Webhook] 🔄 Phiếu trả ${data.return_sn || ''} (đơn ${orderSn})`)
    }

    const tuPush = tuPushShopee(tin)
    const orderDetail = await dichVuShopee(channel).getOrderDetail(orderSn)
    if (!orderDetail) {
        /* Gọi chi tiết đơn hỏng KHÔNG được kéo theo mất mã vận đơn: push code 4
         * đã mang sẵn `tracking_no`, ghi ngay cho đơn đang có rồi mới thôi. Đo
         * 10/09: đơn 260909JP54NHW1 — chi tiết lỗi, mã bị vứt, đơn SHIPPED cả
         * ngày không có mã, quét đóng gói không ra. */
        if (tuPush.maVanDon) {
            const n = await ghiMaVanDonShopee(storePrisma, channel, [{ maDon: orderSn, maVanDon: tuPush.maVanDon }]).catch(() => 0)
            if (n) console.log(`[Shopee Webhook] Chi tiết đơn ${orderSn} lỗi nhưng ĐÃ ghi mã vận đơn ${tuPush.maVanDon} từ push`)
        }
        /* 13/09/2026: KHÔNG bỏ push nữa — ném để hộp thư thử lại (đo 24 h: 168 push bị
         * bỏ ở đây). Mã vận đơn đã ghi ở trên thì lần thử lại chỉ cập nhật nốt phần còn lại. */
        console.log(`[Shopee Webhook] Could not fetch order detail for ${orderSn}`)
        throw new Error(`Không lấy được chi tiết đơn ${orderSn} từ Shopee`)
    }
    await luuDonShopee(storePrisma, channel, orderSn, orderDetail, tuPush)
    return xongPush()
}
dangKyBoXuLyPush('shopee', xuLyPushShopee)

const dichVuShopee = (channel: any) => new ShopeeService({
    apiKey: channel.apiKey,
    apiSecret: channel.apiSecret,
    accessToken: channel.accessToken,
    refreshToken: channel.refreshToken,
    shopId: channel.shopId,
})

/** Ghi mã vận đơn của push cho các đơn ĐÃ có. Đơn chưa có thì bỏ qua: lúc lưu đơn sẽ tạo kèm mã. Trả số đơn vừa đổi mã. */
async function ghiMaVanDonShopee(storePrisma: any, channel: any, ds: MaVanDonMoi[]): Promise<number> {
    const theoDon = new Map(ds.map(d => [d.maDon, d]))
    const co: Array<{ id: string; externalOrderId: string; trackingNumber: string | null }> = await storePrisma.onlineOrder.findMany({
        where: { channelId: channel.id, externalOrderId: { in: [...theoDon.keys()] } },
        select: { id: true, externalOrderId: true, trackingNumber: true },
    })
    let n = 0
    for (const o of co) {
        const d = theoDon.get(o.externalOrderId)
        if (!d || o.trackingNumber === d.maVanDon || (d.chiDienTrong && o.trackingNumber)) continue
        await storePrisma.onlineOrder.update({ where: { id: o.id }, data: { trackingNumber: d.maVanDon, syncedAt: new Date() } })
        n++
    }
    return n
}

/** Hạn mỗi lần hỏi lô: bình thường Shopee trả lời trong một, hai giây; treo thì cắt sớm rồi hỏi lại, đừng bắt cả lô chờ 30 giây. */
const HAN_HOI_LO_MS = 12_000
/** Bình thường trả lời về dưới một giây. Quá chừng này thì gửi thêm một lượt y hệt song song, lượt nào về trước thì dùng (lib/hoiKep.ts). */
const KEP_HOI_LO_MS = 2_500

/** Mở một gian cho lượt gom (services/gomTinShopee.ts) — cùng các hàm với đường từng tin ở trên. */
async function moGianShopee(shopId: string): Promise<GianShopee | null> {
    const g = await timGianShopee(shopId)
    if (!g) return null
    const { channel, storePrisma, schema } = g
    const khoa = await khoaKyCuaGian(channel, storePrisma)
    const shopee = dichVuShopee(channel)
    return {
        ten: channel.name,
        giu: () => giuClient(schema),
        maDon: maDonShopee,
        tuPush: tuPushShopee,
        kiemChuKy: tin => kiemChuKyShopee(tin, channel, khoa),
        ghiMaVanDon: ds => ghiMaVanDonShopee(storePrisma, channel, ds),
        hoiDon: ds => shopee.layChiTietNhieuDon(ds, HAN_HOI_LO_MS, KEP_HOI_LO_MS),
        loiCuaDon: ShopeeService.laLoiCuaDon,
        luuDon: (maDon, chiTiet, tuPush) => luuDonShopee(storePrisma, channel, maDon, chiTiet, tuPush, true),
    }
}
dangKyGianShopee(moGianShopee)

/* ═══ PUSH CỦA APP SHOPEE VIDEO — cửa RIÊNG (11/10/2026) ═══════════════════════
 * Chủ shop: "thêm cái set push của đăng video nha". App Video là app RIÊNG trên console,
 * ký push bằng khoá RIÊNG của trang Set Push (OnlineChannel.videoPushKey). Khai trên console:
 *   Live Call Back URL = https://api.kengi.vn/api/webhooks/shopee-video, vùng Singapore.
 * Cùng nếp cửa /shopee: code 0 (bấm Verify) → 200 thân rỗng ngay; còn lại ghi hộp thư rồi mới
 * trả 200. Xử lý ở lib/pushShopeeVideo.ts. */
router.post('/shopee-video', async (req: Request, res: Response) => {
    const body = req.body || {}
    if (body.code === 0 || body.code == null) {
        console.log(`[Push Shopee Video] ✅ Xác minh URL (code=${body.code ?? 'trống'}) — đã trả 200 thân rỗng`)
        res.status(200).end()
        return
    }
    const rawBody: Buffer | undefined = (req as any).rawBody
    const signature = String(req.header('authorization') || '').trim()
    const pushUrl = process.env.SHOPEE_VIDEO_WEBHOOK_URL || `${req.protocol}://${req.get('host')}${req.originalUrl}`
    console.log(`[Push Shopee Video] code=${body.code} shop=${String(body.shop_id ?? '')} data=${JSON.stringify(body.data || {}).substring(0, 300)}`)
    await nhanPush(
        { platform: 'shopee-video', body, rawBody, signature, pushUrl },
        () => { res.status(200).end() },
        () => { res.status(503).end() },
    )
})
dangKyBoXuLyPush('shopee-video', xuLyPushShopeeVideo)

/* ═══ MISA AMIS KẾ TOÁN BÁO KẾT QUẢ PHIẾU ĐÃ ĐẨY (18/12/2026) ═══════════════════
 * Khai ở developer.misa.vn › AMIS Kế toán DN › "Cấu hình Webhook". Kiểm chữ ký + xử lý: lib/misaCallback.ts.
 * GET chỉ để kiểm địa chỉ còn sống. Bộ đọc JSON chung (index.ts) bỏ qua thân không khai application/json ⇒ đọc nốt ở đây dạng
 * chữ, kẻo trả "đã nhận" cho một tin chưa hề đọc. Thân đã đọc rồi thì bộ này tự đứng ngoài. */
router.get('/misa', (_req: Request, res: Response) => { res.json({ Success: true, ErrorMessage: '' }) })
router.post('/misa', text({ type: () => true, limit: '10mb' }), async (req: Request, res: Response) => {
    await nhanCallbackMisa(
        { body: req.body, rawBody: (req as any).rawBody, kieu: req.header('content-type') },
        (ma, than) => { res.status(ma).json(than) },
    )
})
dangKyBoXuLyPush('misa', tin => xuLyCallbackMisa(tin))

// ═══════════════════════════════════════════════════════════════════════════════
//  TIKTOK SHOP WEBHOOK (PUSH NOTIFICATION)
//  No auth required — TikTok sends POST to this endpoint
//  The Push Notification URL must be registered in TikTok Partner Center.
//  Event types (type field):
//    1  = ORDER_STATUS_CHANGE
//    2  = REVERSE_ORDER_STATUS_CHANGE (return/refund)
//    6  = PACKAGE_UPDATE
//    9  = PRODUCT_STATUS_CHANGE
// ═══════════════════════════════════════════════════════════════════════════════

// TikTok push signature: HMAC-SHA256(app_secret, path + timestamp + raw_body) hex.
// Sent in the `x-tts-sign` header. Very few public docs clarify the exact algorithm,
// so we accept both a strict verification and a lenient mode when no app_secret is
// available for the shop.
function verifyTikTokSignature(rawBody: Buffer, appKey: string, appSecret: string, signature: string): boolean {
    const safeEq = (expected: string) => {
        try {
            const a = Buffer.from(expected, 'hex')
            const b = Buffer.from(signature, 'hex')
            return a.length === b.length && crypto.timingSafeEqual(a, b)
        } catch {
            return false
        }
    }
    // Known variants in the wild: HMAC(body) and HMAC(app_key + body)
    return safeEq(crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex'))
        || safeEq(crypto.createHmac('sha256', appSecret).update(appKey + rawBody.toString('utf8')).digest('hex'))
}

router.post('/tiktok', async (req: Request, res: Response) => {
    /* GHI XONG MỚI TRẢ 200 (13/09/2026). Trước đây trả 200 NGAY rồi mới xử lý, nên lỗi
     * là rơi push — TikTok chỉ đẩy lại khi nhận non-200. Giờ ghi hộp thư trước → xử lý
     * tại chỗ tối đa 2 s → 200; ghi hộp thư hỏng → 503 cho TikTok đẩy lại. Xem
     * services/hopThuWebhook.ts. */
    const body = req.body || {}
    const rawBody: Buffer | undefined = (req as any).rawBody
    const signature = String(req.header('x-tts-sign') || '').trim()

    console.log(`[TikTok Webhook] type=${body.type} shop=${String(body.shop_id || '')} data=${JSON.stringify(body.data || {}).substring(0, 300)}`)

    await nhanPush(
        { platform: 'tiktok', body, rawBody, signature, pushUrl: '' },
        () => { res.json({ success: true }) },
        () => { res.status(503).json({ success: false }) },
    )
})

/** Xử lý một push TikTok lấy từ hộp thư. Ném = lỗi tạm thời → hộp thư thử lại. */
async function xuLyPushTikTok(tin: TinPush): Promise<KetQuaPush> {
    const body = tin.body || {}
    const pushType = body.type
    const shopId = String(body.shop_id || '')
    const data = body.data || {}

    const rawBody = tin.rawBody
    const signature = tin.signature

    if (tin.soLanThu > 1) {
        console.log(`[TikTok Webhook] (thử lại lần ${tin.soLanThu}, tin ${tin.id}) type=${pushType} shop=${shopId} đơn=${data.order_id || ''}`)
    }

    /* LOẠI PUSH NHẬN (12/09/2026). Đếm 7 ngày log prod kèm payload thật:
     *   1  đổi trạng thái đơn                                        82 lượt
     *   2  đơn hoàn/trả đổi trạng thái                                4
     *   12 return_id + return_status (RETURN_OR_REFUND_REQUEST_…)     2 — PHIẾU TRẢ, trước bỏ qua
     *   11 cancel_id + cancel_status (khách/shop huỷ đơn)             4 — trước bỏ qua
     *   4  đổi kiện hàng
     * Type 12 chính là loại mang vụ trả 4042223877292721302 mà mình xử lý hôm 11/09
     * — nó bị bỏ qua, phải chờ cron quét trả hàng mới thấy. */
    // 14 = tin nhắn chat mới (scope Customer Service được cấp 30/10/2026) — không có order_id, xử lý riêng bên dưới
    if (pushType !== 1 && pushType !== 2 && pushType !== 4 && pushType !== 11 && pushType !== 12 && pushType !== 14) {
        console.log(`[TikTok Webhook] Ignoring push type ${pushType}`)
        return boPush(`loại push ${pushType} không nhận`)
    }

    const orderId = data.order_id
    if (pushType !== 2 && pushType !== 12 && pushType !== 14 && !orderId) {
        console.log(`[TikTok Webhook] No order_id in data`)
        return boPush('push không có order_id')
    }

    // TikTok webhooks carry the NUMERIC shop id, while channel.shopId stores the
    // shop_cipher (order APIs require the cipher) — so match on either shopId or
    // platformShopId (populated at connect + self-healed by sync/cron).
    const channelWhere = {
        platform: 'tiktok',
        OR: [{ shopId }, { platformShopId: shopId }],
    }

    // ── Dò kênh theo shop_id: gộp lượt dò + một truy vấn registry, đọc hỏng thì NÉM (xem nhánh Shopee, lib/timKenhWebhook) ──
    const tim = await timKenhVaBanGhi('tiktok', shopId, schema =>
        getStorePrisma(schema).onlineChannel.findFirst({ where: channelWhere }))
    if (!tim) {
        console.log(`[TikTok Webhook] No channel found for shop_id=${shopId}`)
        return boPush(`không có kênh TikTok nào mang shop_id=${shopId}`)
    }
    const channel: any = tim.banGhi
    const storePrisma: any = getStorePrisma(tim.schema)
    const resolvedSchema: string | null = tim.schema

    // ── Verify HMAC signature ──
    const appSecret = channel.apiSecret || process.env.TIKTOK_APP_SECRET || ''
    if (!appSecret) {
        console.warn(`[TikTok Webhook] No app secret for shop_id=${shopId} — processing without signature check`)
    } else if (!signature) {
        console.warn(`[TikTok Webhook] Missing x-tts-sign header — processing without signature check`)
    } else if (!rawBody) {
        console.warn(`[TikTok Webhook] Raw body unavailable — processing without signature check`)
    } else if (!verifyTikTokSignature(rawBody, channel.apiKey || '', appSecret, signature)) {
        // TikTok's exact signing base string is poorly documented (body-only vs
        // app_key+body variants exist in the wild). The handler re-fetches the
        // authoritative order from TikTok's API with our own credentials anyway,
        // so a signature mismatch can't inject data — log loudly but continue
        // rather than silently dropping real status updates.
        console.warn(`[TikTok Webhook] ⚠️ Signature mismatch for shop_id=${shopId} — processing anyway (order re-fetched from API)`)
    }

    // ── Type 14: tin nhắn chat mới (scope Customer Service, 30/10/2026) → tín hiệu cho web làm mới khung chat ──
    // Cùng nếp push mã 10 của Shopee: ghi TinHieuChatSan (web hỏi 5 giây/lần) + publishEvent cho bản máy đang nối. Thân
    // push: data.{message_id, conversation_id, type, content (JSON chuỗi), create_time, sender{im_user_id, role}}.
    if (pushType === 14) {
        const vaiTro = String(data.sender?.role || '').toUpperCase()
        let text = ''
        try { text = String(data.type || 'TEXT').toUpperCase() === 'TEXT' ? String(JSON.parse(String(data.content || '{}'))?.content || '') : '' } catch { text = '' }
        await ghiTinHieuChat(storePrisma, String(channel.id), String(data.conversation_id || '') || null)
        publishEvent(resolvedSchema || undefined, 'chat:new-platform-message', {
            platform: 'tiktok',
            channelId: channel.id,
            channelName: channel.name,
            conversationId: String(data.conversation_id || ''),
            messageId: String(data.message_id || ''),
            fromUserName: '',
            messageType: String(data.type || 'TEXT').toLowerCase(),
            text,
        }).catch(() => { })
        /* Tự trả lời bằng chatbot (30/10/2026, lib/tuTraLoiTikTok.ts) — công tắc từng gian (chung bảng với Shopee), MẶC ĐỊNH
         * TẮT. Chỉ tin của KHÁCH (role BUYER) mới kích; chạy NỀN, không giữ push trong hộp thư; không bao giờ ném. */
        if (vaiTro === 'BUYER') {
            const sch = resolvedSchema || ''
            void tuTraLoiTikTok(channel, data, phuThuocTuTraLoiTikTokThat(storePrisma, (cauHoi, lichSu, tenKenh) =>
                soanGoiYChoSan(storePrisma, sch, '', { name: tenKenh, platform: 'tiktok' }, cauHoi, lichSu)))
        }
        return xongPush(`chat TikTok (${vaiTro || '?'}) hội thoại ${data.conversation_id || ''}`)
    }

    // ── Type 2: return/refund status change → sync returns realtime ──
    // Webhook là kênh cập nhật chính cho trả hàng; nút sync tay chỉ là fallback.
    // Debounce 60s/kênh: một đợt event dồn dập chỉ chạy 1 lần quét (7 ngày).
    // Type 12 mang return_id + return_status, cùng đường với type 2.
    if (pushType === 2 || pushType === 12) {
        return xuLyPushPhieuTra(tin, channel, storePrisma, 7,
            `[TikTok Webhook] 🔄 Trả hàng (type ${pushType}${data.return_id ? `, vụ ${data.return_id}` : ''}) kênh ${channel.name}`)
    }

    // ── Fetch full order detail from TikTok API ──
    const tiktok = new TikTokService({
        apiKey: channel.apiKey,
        apiSecret: channel.apiSecret,
        accessToken: channel.accessToken,
        refreshToken: channel.refreshToken,
        shopId: channel.shopId,
    })

    // Handle token refresh if needed
    let orderDetail = await tiktok.getOrderDetail(orderId)

    if (!orderDetail && channel.refreshToken) {
        try {
            const newTokens = await tiktok.refreshAccessToken()
            if (newTokens.accessToken) {
                // Update channel credentials
                await storePrisma.onlineChannel.update({
                    where: { id: channel.id },
                    data: {
                        accessToken: newTokens.accessToken,
                        refreshToken: newTokens.refreshToken || channel.refreshToken,
                        tokenExpiresAt: new Date(Date.now() + (newTokens.expiresIn || 86400) * 1000),
                    },
                })
                // Retry with new token
                const refreshedTiktok = new TikTokService({
                    apiKey: channel.apiKey,
                    apiSecret: channel.apiSecret,
                    accessToken: newTokens.accessToken,
                    refreshToken: newTokens.refreshToken || channel.refreshToken,
                    shopId: channel.shopId,
                })
                orderDetail = await refreshedTiktok.getOrderDetail(orderId)
            }
        } catch (refreshErr: any) {
            console.error(`[TikTok Webhook] Token refresh failed: ${moTaLoi(refreshErr)}`)
        }
    }

    if (!orderDetail) {
        // Không bỏ push nữa (13/09/2026) — ném để hộp thư thử lại.
        console.log(`[TikTok Webhook] Could not fetch order detail for ${orderId}`)
        throw new Error(`Không lấy được chi tiết đơn ${orderId} từ TikTok`)
    }

    // ── Upsert order in DB ──
    const existing = await storePrisma.onlineOrder.findFirst({
        where: { externalOrderId: String(orderId), channelId: channel.id },
    })
    /** đơn cần xét lãi dự kiến cuối handler — như nhánh Shopee */
    let idXetLai: string | null = existing && Date.now() - new Date(existing.createdAt).getTime() < CUA_SO_DON_MOI_MS ? existing.id : null

    if (existing) {
        await storePrisma.onlineOrder.update({
            where: { id: existing.id },
            data: {
                status: orderDetail.status,
                externalStatus: orderDetail.externalStatus,
                paymentStatus: orderDetail.paymentStatus,
                trackingNumber: orderDetail.trackingNumber || existing.trackingNumber,
                shippingCarrier: orderDetail.shippingCarrier || existing.shippingCarrier,
                shippedAt: orderDetail.shippedAt ? new Date(orderDetail.shippedAt) : existing.shippedAt,
                deliveredAt: orderDetail.deliveredAt ? new Date(orderDetail.deliveredAt) : existing.deliveredAt,
                paidAt: orderDetail.paidAt ? new Date(orderDetail.paidAt) : existing.paidAt,
                syncedAt: new Date(),
            },
        })
        console.log(`[TikTok Webhook] ✅ Updated ${orderId} → status=${orderDetail.status} tracking=${orderDetail.trackingNumber || 'none'}`)
        // Liên kết hàng ↔ kho ngay lúc về — đơn chờ xác nhận không lập phiếu nên
        // không còn được liên kết ở hàm lập phiếu (10/09/2026, xem lienKetHangDon).
        try { await lienKetHangDon(storePrisma, existing.id) } catch { /* không chặn webhook */ }

        // Đơn CANCELLED/hoàn → đảo hiệu ứng (hoàn kho + void HĐ + đảo bút toán)
        if (isReversalStatus(orderDetail.status)) {
            try {
                await reverseOnlineOrderEffects(storePrisma, existing)
            } catch (revErr: any) {
                // Đảo hiệu ứng idempotent → để hộp thư thử lại, đừng bỏ đơn huỷ chưa hoàn kho.
                console.error(`[TikTok Webhook] Reversal failed for ${orderId}: ${moTaLoi(revErr)}`)
                throw revErr
            }
        }

        // Auto-convert eligible orders to transactions
        try {
            await convertOnlineOrderToTransaction(storePrisma, existing.id)
        } catch (convErr: any) {
            /* `${convErr.message}` RỖNG với lỗi Prisma (nội dung ở code/meta) — mà đây
             * là đường cập nhật CHÍNH của TikTok, hỏng ở đây là đơn không vào sổ. */
            console.warn(`[TikTok Webhook] Order conversion failed for ${orderId}: ${moTaLoi(convErr)}`)
        }
    } else {
        const newOrder = await storePrisma.onlineOrder.create({
            data: {
                orderNumber: orderDetail.orderNumber,
                channelId: channel.id,
                channelName: channel.name,
                platform: 'tiktok',
                externalOrderId: String(orderId),
                externalStatus: orderDetail.externalStatus,
                customerName: orderDetail.customerName,
                customerPhone: orderDetail.customerPhone || null,
                customerEmail: null,
                shippingAddress: orderDetail.shippingAddress || null,
                status: orderDetail.status,
                subtotal: orderDetail.subtotal,
                discount: orderDetail.discount,
                shippingFee: orderDetail.shippingFee,
                total: orderDetail.total,
                paymentMethod: orderDetail.paymentMethod || null,
                paymentStatus: orderDetail.paymentStatus,
                trackingNumber: orderDetail.trackingNumber || null,
                shippingCarrier: orderDetail.shippingCarrier || null,
                paidAt: orderDetail.paidAt ? new Date(orderDetail.paidAt) : null,
                shippedAt: orderDetail.shippedAt ? new Date(orderDetail.shippedAt) : null,
                deliveredAt: orderDetail.deliveredAt ? new Date(orderDetail.deliveredAt) : null,
                syncedAt: new Date(),
                createdAt: new Date(orderDetail.createdAt),
                // PHÍ SÀN KHÔNG TỰ TÍNH — đồng nhất với đường sync tay/cron
                // (onlineOrders.ts, khối tạo đơn). Trước đây chỗ này ghi
                // total × hoa hồng cấu hình (mặc định 6%) và netRevenue = total −
                // phí − shippingFee, rồi để đó NHƯ PHÍ THẬT. Hai hậu quả đo được
                // 06/09/2026:
                //  1. cron đối soát phí (autoSync) chỉ quét đơn platformFee = 0,
                //     nên đơn webhook mang số ước tính > 0 KHÔNG BAO GIỜ được đối
                //     soát lại — giữ phí bịa vĩnh viễn.
                //  2. computeOrderProfits coi netRevenue > 0 là "đã đối soát" →
                //     lợi nhuận của chúng hiện KHÔNG có dấu "~" dù là ước tính.
                // Để 0/0/0 = "chưa đối soát"; giao diện hiện "—"; cron và
                // /sync-fees sẽ điền phí THẬT từ escrow/settlement.
                platformFeeRate: 0,
                platformFee: 0,
                netRevenue: 0,
                items: {
                    create: orderDetail.items.map(item => ({
                        externalItemId: item.externalItemId || '',
                        productName: item.productName,
                        sku: item.sku || null,
                        quantity: item.quantity,
                        unitPrice: item.unitPrice,
                        discount: item.discount || 0,
                        lineTotal: item.lineTotal,
                    })),
                },
            },
        })
        console.log(`[TikTok Webhook] ✅ Created new order ${orderId} → ${orderDetail.status}`)
        // Liên kết hàng ↔ kho ngay lúc về (xem lienKetHangDon).
        try { await lienKetHangDon(storePrisma, newOrder.id) } catch { /* không chặn webhook */ }

        // Auto-convert if eligible
        try {
            await convertOnlineOrderToTransaction(storePrisma, newOrder.id)
        } catch (convErr: any) {
            /* `${convErr.message}` RỖNG với lỗi Prisma (nội dung ở code/meta) — mà đây
             * là đường cập nhật CHÍNH của TikTok, hỏng ở đây là đơn không vào sổ. */
            console.warn(`[TikTok Webhook] Order conversion failed for ${orderId}: ${moTaLoi(convErr)}`)
        }
        idXetLai = newOrder.id
    }

    // LÃI DỰ KIẾN + BÁO ĐỘNG LỖ NGAY (18/11/2026) — cuối handler, như nhánh Shopee. Không bao giờ ném.
    if (idXetLai) await xetLaiDuKienAnToan(storePrisma, [idXetLai], 'webhook')

    return xongPush()
}
dangKyBoXuLyPush('tiktok', xuLyPushTikTok)

// ═══════════════════════════════════════════════════════════════════════════════
//  FACEBOOK PAGE WEBHOOK (Fanpage Manager)
//  GET  = xác minh (hub.challenge) khi đăng ký callback URL trong FB App
//  POST = sự kiện `feed` (comment mới) → chạy engine auto-reply server-side
//  FB gửi numeric page id trong entry[].id → khớp FbPage.pageId (quét store).
// ═══════════════════════════════════════════════════════════════════════════════

// Cache MISS trong bộ nhớ (pageId → timestamp, TTL 10 phút): pageId lạ không có
// cache hit ở trên → mỗi request spam sẽ quét lại MỌI schema. Nhớ pageId không
// tìm thấy để các request sau trả về null ngay, khỏi quét.
const FB_PAGE_MISS_TTL_MS = 10 * 60 * 1000
const fbPageMissCache = new Map<string, number>()

// Tìm store schema + FbPage theo pageId: gộp lượt dò + MỘT truy vấn registry, đệm 6 giờ (lib/timKenhWebhook, 17/11/2026).
async function resolveFbPage(pageId: string): Promise<{ storePrisma: any; page: any; schema: string } | null> {
    // MISS cache: pageId đã biết là không có → khỏi quét lại trong TTL
    const missedAt = fbPageMissCache.get(pageId)
    if (missedAt !== undefined) {
        if (Date.now() - missedAt < FB_PAGE_MISS_TTL_MS) return null
        fbPageMissCache.delete(pageId) // hết TTL → cho quét lại
    }

    /* Đọc hỏng (pool đầy, mất kết nối) thì NÉM — handler ghi lỗi, KHÔNG nhớ "không có" 10 phút. Bản cũ nuốt mọi lỗi
     * từng cửa hàng rồi ghi MISS ⇒ một lần CSDL chập chờn là bỏ bình luận của page đó suốt 10 phút. */
    const tim = await timKenhVaBanGhi('facebook', pageId, schema =>
        getStorePrisma(schema).fbPage.findUnique({ where: { pageId } }))
    if (tim) return { storePrisma: getStorePrisma(tim.schema), page: tim.banGhi, schema: tim.schema }
    // Không tìm thấy → ghi nhớ MISS. Dọn entry hết hạn khi Map phình (bị spam
    // pageId ngẫu nhiên) để không rò bộ nhớ.
    if (fbPageMissCache.size > 1000) {
        const now = Date.now()
        for (const [k, t] of fbPageMissCache) {
            if (now - t >= FB_PAGE_MISS_TTL_MS) fbPageMissCache.delete(k)
        }
    }
    fbPageMissCache.set(pageId, Date.now())
    return null
}

// Facebook webhook signature: header `X-Hub-Signature-256` = 'sha256=' +
// HMAC-SHA256(app_secret, raw_body) hex — mirror pattern verify của Shopee/TikTok
// ở trên (rawBody stash sẵn trong express.json verify hook, xem src/index.ts).
function verifyFacebookSignature(rawBody: Buffer, appSecret: string, header: string): boolean {
    const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex')
    try {
        const a = Buffer.from(expected)
        const b = Buffer.from(header)
        if (a.length !== b.length) return false
        return crypto.timingSafeEqual(a, b)
    } catch {
        return false
    }
}

// GET /api/webhooks/facebook — verification handshake
router.get('/facebook', (req: Request, res: Response) => {
    const mode = req.query['hub.mode']
    const token = req.query['hub.verify_token']
    const challenge = req.query['hub.challenge']
    const verifyToken = process.env.FB_WEBHOOK_VERIFY_TOKEN || ''
    if (mode === 'subscribe' && token === verifyToken && verifyToken) {
        return res.status(200).send(String(challenge))
    }
    return res.sendStatus(403)
})

// POST /api/webhooks/facebook — feed events
router.post('/facebook', async (req: Request, res: Response) => {
    // ── Verify chữ ký TRƯỚC KHI xử lý — khác Shopee/TikTok (re-fetch từ API),
    // body FB được dùng TRỰC TIẾP (processComment ghi DB + gọi Graph API) nên
    // thiếu secret hoặc sai chữ ký là từ chối thẳng, không có chế độ lenient.
    const fbAppSecret = process.env.FB_APP_SECRET || ''
    const fbSignature = String(req.header('x-hub-signature-256') || '').trim()
    const fbRawBody: Buffer | undefined = (req as any).rawBody
    if (!fbAppSecret || !fbSignature || !fbRawBody
        || !verifyFacebookSignature(fbRawBody, fbAppSecret, fbSignature)) {
        console.warn(`[FB Webhook] ❌ Từ chối: ${!fbAppSecret ? 'thiếu FB_APP_SECRET' : !fbSignature ? 'thiếu X-Hub-Signature-256' : 'chữ ký không hợp lệ'}`)
        res.sendStatus(403)
        return
    }

    // Trả 200 ngay (FB retry nếu non-200)
    res.sendStatus(200)

    try {
        const body = req.body
        if (body?.object !== 'page') return

        for (const entry of body.entry || []) {
            const pageId = String(entry.id)
            const commentChanges = (entry.changes || []).filter(
                (c: any) => c.field === 'feed' && c.value?.item === 'comment' && c.value?.verb === 'add',
            )
            if (!commentChanges.length) continue

            const resolved = await resolveFbPage(pageId)
            if (!resolved) {
                console.log(`[FB Webhook] Không tìm thấy page ${pageId} (chưa kết nối)`)
                continue
            }
            /* FB-09 (10/11/2026): khách bình luận ⇒ kéo lượt chạy theo lịch của Facebook Pilot về sớm (1 phút nữa), khỏi chờ hết chu kỳ.
             * Chỉ cửa hàng BẬT tiện ích facebook_pilot mới đụng tới bảng Pilot; bình luận của chính fanpage không kích (chặn vòng lặp
             * khi Pilot tự trả lời). Không gọi Facebook, không chạy gì ở đây — chỉ dời giờ hẹn; hỏng thì thôi, lịch thường vẫn chạy. */
            if (commentChanges.some((c: any) => String(c.value?.from?.id || '') !== pageId)) {
                try {
                    const ch = await registryPrisma.store.findFirst({ where: { schema: resolved.schema }, select: { addOns: true } })
                    if (ch && docTienIch(ch.addOns).includes(TIEN_ICH_FACEBOOK_PILOT)) {
                        const kq = await kichSomTheoBinhLuan(resolved.storePrisma, pageId)
                        if (kq === 'da-kich') console.log(`[FB Webhook] Facebook Pilot: kich som luot soat binh luan page=${pageId}`)
                    }
                } catch (e: any) {
                    console.warn(`[FB Webhook] kich som Pilot hong page=${pageId}:`, e?.message)
                }
            }
            if (!resolved.page.autoReplyEnabled) continue

            for (const change of commentChanges) {
                const v = change.value
                try {
                    await processComment(resolved.storePrisma, resolved.page, {
                        commentId: String(v.comment_id),
                        postId: v.post_id ? String(v.post_id) : undefined,
                        message: String(v.message || ''),
                        fromId: v.from?.id ? String(v.from.id) : undefined,
                        fromName: v.from?.name,
                    })
                } catch (e: any) {
                    console.error(`[FB Webhook] auto-reply error page=${pageId}:`, e.message)
                }
            }
        }
    } catch (err: any) {
        console.error('[FB Webhook] Error:', err.message)
    }
})

export default router
