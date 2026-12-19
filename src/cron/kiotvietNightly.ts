import { registryPrisma, getStorePrisma, giuClient } from '../lib/prisma'
import { runSync } from '../services/kiotvietRunner'
import { errMsg } from '../lib/errorResponse'
import { ghiViecNen } from '../lib/viecNen'

/**
 * CRON ĐÊM KIOTVIET — 00:00 VN (28/08/2026, chủ shop: "làm cron 12h đêm đồng bộ
 * mấy cái không có webhook, như phiếu nhập hàng, phiếu trả á").
 *
 * Vì sao cần: webhook KiotViet KHÔNG có loại cho phiếu nhập (purchaseOrder) và
 * phiếu trả — giữa hai lần bấm đồng bộ tay, chứng từ kho lệch dần. Webhook lại
 * còn TỰ TẮT sau nhiều lần giao hỏng (đã cắn HUTI 36 giờ), nên lượt quét đêm
 * cũng là lưới an toàn cho cả tồn kho.
 *
 * Phạm vi mỗi đêm (theo đúng thứ tự phụ thuộc của SYNC_ENTITIES):
 *   categories → products → suppliers → invoices → returns → purchaseOrders
 * - products chạy trước để pha phiếu nhập TÁCH NHÃN thẻ kho được (xem
 *   ganTheKhoPhieuNhap) và tự chữa trôi tồn nếu webhook stock chết.
 * - invoices VÀO danh sách từ 28/08: webhook hoá đơn tự tắt ngầm lần nữa (im
 *   từ 09:07 26/08, chủ shop phát hiện thiếu HĐ) — webhook không tin được.
 * - cashflow (sổ quỹ) VÀO danh sách từ 23/10/2026 — chủ shop quyết sau khi thấy phiếu thu khách
 *   trả nợ không về: KiotViet không có webhook phiếu thu, còn hoá đơn được phân bổ tiền thì không
 *   đổi ngày nên cửa sổ 3 ngày theo ngày bán không bắt được. Chỉ cửa hàng bật đồng bộ hoá đơn.
 *   Phiếu CHI về hàng CHỜ DUYỆT (pending) như đồng bộ tay — chủ shop đã được báo trước.
 * - Chứng từ quét cửa sổ 3 ngày (bù đêm hỏng vẫn không sót); danh mục thì bộ
 *   chạy LUÔN lấy trọn bộ, không dính fromDate (quy ước data-sync-gate).
 *
 * Idempotent: saveMap chống trùng theo id KiotViet — chạy lại chỉ cập nhật.
 * Nhịp tim + watchdog dùng chung KiotVietSyncLog với lượt bấm tay (mode 'cron').
 */

const RUN_HOUR_UTC = 17    // 00:00 VN
const RUN_MINUTE = 0
const LOOKBACK_DAYS = 3
/** Phiếu nhập quét RỘNG hơn theo ngày nhập (18/10/2026): phiếu nhập lùi ngày / sửa muộn bên KV giữ ngày nhập cũ — cửa sổ
 *  3 ngày bỏ sót 3 phiếu tháng 9. Xem runSync.phieuNhap. Từ 07/12/2026 lượt đêm QUÉT TOÀN BỘ — xem QUET_HET_PHIEU_NHAP. */
const LOOKBACK_PHIEU_NHAP_DAYS = 45
const BAT_CUA_SO_PHIEU_NHAP = true   // chủ shop duyệt 18/10/2026 ("Nới 45 ngày, đêm nay tự nhập 3 phiếu")
/** QUÉT TOÀN BỘ phiếu nhập (chủ shop 07/12/2026: "nới lên quét hết phiếu nhập luôn đi"). Cửa sổ 45 ngày bỏ sót phiếu KV SỬA /
 *  HUỶ / trả tiền muộn hơn 45 ngày sau ngày nhập, và phiếu LÙI NGÀY quá 45 ngày (đo 07/12: một phiếu tạo đầu tháng 12, ngày nhập
 *  giữa tháng 10). Đo HUTI 07/12: KV ~4k phiếu (~40 trang) — vẫn rẻ. TẠO MỚI chỉ từ mốc = phiếu đồng bộ KV sớm nhất trong Kengi
 *  (hoặc cửa sổ 45 ngày nếu sớm hơn) ⇒ không đẻ lịch sử trước khi dùng Kengi (đo: hàng nghìn phiếu), không tạo ít hơn cửa sổ cũ.
 *  Phiếu cũ hơn cửa sổ 45 ngày mà một lượt định tạo quá TRAN_TAO_PHIEU_NHAP_CU = bất thường ⇒ giữ cả nhóm, báo (xem
 *  SyncOptions.taoMoiPhieuNhap). Tắt (false) = quay về cửa sổ 45 ngày. */
const QUET_HET_PHIEU_NHAP = true
const TRAN_TAO_PHIEU_NHAP_CU = 30
const ENTITIES = ['categories', 'products', 'suppliers', 'invoices', 'returns', 'purchaseOrders']
const STALE_MS = 2 * 60_000

let timer: NodeJS.Timeout | null = null
let lastRunDate = ''
let running = false

/** 'ban' = có đợt khác đang sống (vd lượt "mã hàng mới" lúc 0h) ⇒ runAll cho chạy lại ở nhịp 10 phút sau. */
async function runForStore(schema: string, storeName: string): Promise<'ban' | void> {
    const sp: any = getStorePrisma(schema)
    const cfg = await sp.kiotVietConfig.findUnique({ where: { id: 'default' } }).catch(() => null)
    if (!cfg || !cfg.enabled || !cfg.clientId || !cfg.clientSecret || !cfg.retailer) return

    // Không chạy chồng lên đợt khác (tay HAY cron) — hai đợt song song đua nhau
    // tạo cùng bản ghi. Đợt cũ mất nhịp tim > 2 phút thì tự đóng rồi chạy tiếp.
    const dangChay = await sp.kiotVietSyncLog.findFirst({
        where: { status: 'running' },
        orderBy: { startedAt: 'desc' },
        select: { id: true, heartbeatAt: true, startedAt: true },
    }).catch(() => null)
    if (dangChay) {
        const lastBeat = dangChay.heartbeatAt || dangChay.startedAt
        if (Date.now() - new Date(lastBeat).getTime() > STALE_MS) {
            await sp.kiotVietSyncLog.update({
                where: { id: dangChay.id },
                data: { status: 'failed', finishedAt: new Date(), errors: 'Mất tín hiệu quá 2 phút — cron đêm tự đóng để chạy tiếp.' },
            }).catch(() => { })
        } else {
            // Trước 12/10/2026 là "bỏ qua đêm nay" — lượt mã hàng mới chạy lúc 0h mà trùng giờ là mất cả đêm
            console.log(`[KVNightly] ${storeName}: đang có đợt khác còn sống — thử lại sau 10 phút`)
            return 'ban'
        }
    }

    const fromDate = new Date(Date.now() - LOOKBACK_DAYS * 86400_000)
    // Sổ quỹ ĐỨNG CUỐI (sau hoá đơn) — phiếu thu đã gắn hoá đơn phải được biết trước khi sổ quỹ quyết định ghi riêng
    const entities = cfg.syncInvoices ? [...ENTITIES, 'cashflow'] : ENTITIES
    const log = await sp.kiotVietSyncLog.create({
        data: {
            entity: entities.join(','), mode: 'cron', dryRun: false,
            fromDate, toDate: null, status: 'running', startedAt: new Date(),
        },
    })
    console.log(`[KVNightly] ${storeName}: bắt đầu ${entities.join(',')} (chứng từ từ ${fromDate.toISOString().slice(0, 10)})`)
    try {
        // Lượt đầu (đêm 18→19/10) tự nhập 3 phiếu tháng 9 còn thiếu
        const cuaSoCu = new Date(Date.now() - LOOKBACK_PHIEU_NHAP_DAYS * 86400_000)
        let phieuNhap: Parameters<typeof runSync>[9] = BAT_CUA_SO_PHIEU_NHAP ? { tuNgay: cuaSoCu } : null
        if (QUET_HET_PHIEU_NHAP) {
            // Mốc tạo mới = phiếu đồng bộ KV sớm nhất. Đọc hỏng ⇒ chỉ tạo trong cửa sổ 45 ngày (hẹp lại = an toàn), có ghi log.
            let mocDau: Date | null = null
            try {
                const dau = await sp.importReceipt.findFirst({
                    where: { userName: 'KiotViet Sync' }, orderBy: { transactionDate: 'asc' }, select: { transactionDate: true },
                })
                const t = dau?.transactionDate ? new Date(dau.transactionDate) : null
                mocDau = t && Number.isFinite(t.getTime()) ? t : null
            } catch (e: any) {
                console.warn(`[KVNightly] ${storeName}: không đọc được mốc phiếu nhập đồng bộ đầu tiên — tạo mới chỉ trong ${LOOKBACK_PHIEU_NHAP_DAYS} ngày:`, e?.message || e)
            }
            phieuNhap = {
                quetHet: true,
                taoMoi: { tuNgay: mocDau && mocDau < cuaSoCu ? mocDau : cuaSoCu, cuaSoCu, tranCu: TRAN_TAO_PHIEU_NHAP_CU },
            }
        }
        await runSync(sp, cfg, entities, fromDate, null, true, log.id, false, false, phieuNhap)
        console.log(`[KVNightly] ${storeName}: xong — chi tiết ở lịch sử đồng bộ (log ${log.id})`)
    } catch (e: any) {
        await sp.kiotVietSyncLog.update({
            where: { id: log.id },
            data: { status: 'failed', errors: errMsg(e).slice(0, 2000), finishedAt: new Date() },
        }).catch(() => { })
        console.error(`[KVNightly] ${storeName}: hỏng —`, e?.message || e)
    }
}

async function runAll(): Promise<void> {
    if (running) return
    running = true
    try {
        const stores = await registryPrisma.store.findMany({
            where: { status: 'active' },
            select: { code: true, name: true, schema: true },
        }) as any[]
        // TUẦN TỰ từng store — PROD PRISMA_POOL_SIZE=1; giữ client suốt lượt vì
        // một đợt HUTI (3.6k sản phẩm) chạy vài phút, quá hạn thải nhàn rỗi.
        let ban = false
        for (const st of stores) {
            const nha = giuClient(st.schema)
            try {
                if ((await runForStore(st.schema, st.name || st.code)) === 'ban') ban = true
            } catch (e: any) {
                console.error(`[KVNightly] Lỗi store ${st.code}:`, e?.message || e)
            } finally {
                nha()
            }
        }
        // Có cửa hàng đang bận ⇒ trả cờ để nhịp 10 phút sau chạy lại (cửa hàng đã xong thì chạy lại chỉ
        // ra "cập nhật" — idempotent theo bảng nối)
        if (ban) lastRunDate = ''
    } catch (e: any) {
        /* Cùng bài học với cron hoá đơn 27/08: P1001 thoáng qua lúc nửa đêm không
         * được đốt cả đêm — trả cờ để tick 10' sau chạy bù (idempotent). */
        console.error('[KVNightly] Fatal:', e?.message || e)
        lastRunDate = ''
    } finally {
        running = false
    }
}

export function startKiotVietNightlyCron(): void {
    if (timer) return
    console.log(`🔄 KiotViet nightly cron started (daily ${RUN_HOUR_UTC}:${String(RUN_MINUTE).padStart(2, '0')} UTC = 00:00 VN)`)
    timer = setInterval(() => {
        const now = new Date()
        const today = now.toISOString().slice(0, 10)
        if (lastRunDate === today) return
        // "Từ 17:00 UTC trở đi trong ngày mà chưa chạy là chạy" — restart giữa
        // đêm hay lỗi thoáng qua đều tự chạy bù, không so cứng đúng khung giờ.
        const denGio = now.getUTCHours() > RUN_HOUR_UTC
            || (now.getUTCHours() === RUN_HOUR_UTC && now.getUTCMinutes() >= RUN_MINUTE)
        if (denGio) {
            lastRunDate = today
            void ghiViecNen('kiotviet-dem', runAll)
        }
    }, 10 * 60_000)
}

export function stopKiotVietNightlyCron(): void {
    if (timer) { clearInterval(timer); timer = null }
}
