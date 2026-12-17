import { registryPrisma, getStorePrisma, giuClient } from '../lib/prisma'
import { moTaLoi } from '../lib/gomLoi'
import { gomThieuTonThue, moTaThieuTonThue } from '../lib/gomThieuTonThue'
import type { PhieuThieuTon } from '../lib/gomThieuTonThue'
import { layHoaDonKhachShopee } from '../lib/hoaDonKhachShopee'
import {
    ensureEInvoiceTablesFor, getActiveConfig, parseConfigExtra,
    findInvoiceQueue, issueInvoiceForTransaction, docPhieuChoDuyet, docChotTonDem,
} from '../routes/einvoice'
import { mocQuetDem, chayLuotDem, demKetQua, moTaChamTran } from '../lib/maChanHoaDon'
import type { KetQuaXuatThat } from '../lib/maChanHoaDon'

/**
 * HÀNG ĐỢI XUẤT HOÁ ĐƠN THEO NGÀY — yêu cầu cơ quan thuế: chỉ xuất hoá đơn khi
 * khách NHẬN HÀNG thành công.
 *
 * Mỗi tối 20h30 VN (13:30 UTC) chạy 1 lần: với từng store đã BẬT cờ
 * autoIssueOnDelivery (PUT /einvoice/queue/auto) và có cấu hình NCC hoá đơn:
 * gom các phiếu bán online mà đơn gốc đã giao xong trong 7 ngày gần nhất và
 * chưa có hoá đơn → xuất lần lượt qua NCC. Idempotent (đơn đã có HĐ bị bỏ qua),
 * lỗi hôm nay tự thử lại tối hôm sau.
 *
 * Đơn POS bán trực tiếp (khách nhận tại quầy) KHÔNG vào hàng đợi này — xuất
 * theo luồng thủ công/POS như cũ.
 */

const RUN_HOUR_UTC = 13   // 20h30 VN — sau giờ các sàn chốt trạng thái giao trong ngày
const RUN_MINUTE = 30
/* Cửa sổ quét, trần gọi nhà cung cấp, trần quét, bộ lọc phiếu đủ điều kiện, chốt tồn và TRÌNH TỰ cả lượt
 * dùng CHUNG với màn «Mã đang chặn hoá đơn» (lib/maChanHoaDon → chayLuotDem, GET /einvoice/ma-chan-hoa-don)
 * — đổi luật ở đó, đừng chép lại ở đây, kẻo màn hình nói một đằng mà đêm xuất một nẻo. */
/** Nghỉ sau MỖI lần gọi nhà cung cấp — nhẹ tay với API NCC hoá đơn. Phiếu không tới NCC thì không nghỉ. */
const NGHI_SAU_MOI_LAN_GOI_MS = 300

let timer: NodeJS.Timeout | null = null
let lastRunDate = ''       // YYYY-MM-DD UTC — chống chạy lặp trong ngày
let running = false

/** `prisma` (và `o.nghiMs`) truyền vào được chỉ để bộ soát (scripts/check-ma-chan-hoa-don.ts) chạy CHÍNH
 *  lượt đêm trên CSDL giả và đối chiếu với màn «Mã đang chặn hoá đơn»; cron luôn để mặc định. */
export async function runQueueForStore(schema: string, storeName: string, prisma: any = getStorePrisma(schema),
    o: { nghiMs?: number } = {}): Promise<void> {
    await ensureEInvoiceTablesFor(prisma, schema)

    const config = await getActiveConfig(prisma)
    if (!config) return
    const extra = parseConfigExtra(config)

    // HĐ đã xuất mà khách có khai HĐ công ty/hộ KD trên Shopee ⇒ điền sẵn + báo xuất thay thế (không tự xuất)
    try { await soatHoaDonDaXuat(prisma, storeName) } catch (e: any) { console.warn(`[EInvoiceQueue] ${storeName}: soát HĐ đã xuất hỏng —`, e?.message || e) }

    // Hai chế độ chạy song song:
    // 1) auto TOÀN CỤC (autoIssueOnDelivery): xuất mọi đơn giao xong từ mốc bật.
    // 2) đơn KHÁCH YÊU CẦU HĐ (vatBuyerInfo gắn trên phiếu): LUÔN tự xuất khi
    //    giao xong + gửi email — kể cả khi auto toàn cục tắt.
    // Mốc đủ điều kiện = ĐÚNG lúc bật nút, KHÔNG kẹp về 7 ngày (lý do ở mocQuetDem).
    // Quét từ mốc bật nút để gom hết tồn đọng, cũ trước, theo trang (tối đa TRAN_QUET_MOI_DEM phiếu). Trần
    // mỗi đêm là SỐ LẦN GỌI nhà cung cấp (TRAN_GOI_NCC_MOI_DEM): phiếu bị chặn vì thiếu tồn kho thuế không
    // gọi NCC nên không chiếm chỗ — trước 17/12/2026 chúng chiếm chỗ trong 300 phiếu đầu hàng đợi, phiếu mới
    // xuất được không bao giờ tới lượt. Auto tắt thì giữ cửa sổ 7 ngày cho nhánh khách-yêu-cầu-HĐ.
    const batDau = Date.now()
    const bayGio = new Date()
    const nghiMs = o.nghiMs ?? NGHI_SAU_MOI_LAN_GOI_MS
    const nghi = () => (nghiMs > 0 ? new Promise(r2 => setTimeout(r2, nghiMs)) : Promise.resolve())
    const { autoFrom, sweepFrom } = mocQuetDem(extra, bayGio)

    let issued = 0, failed = 0, mii = 0
    const errors: string[] = []
    /* Lỗi KHÔNG phải thiếu tồn (VNPT, mạng…) — dạng chữ, để bản gộp đếm "N lỗi khác". Thiếu tồn kho thuế thì
     * gom từ danh sách CÓ CẤU TRÚC của chốt tồn (dưới) — đo tối 16/08/2026: gần nửa số phiếu một đêm bị chặn mà chủ
     * shop chỉ thấy 3 dòng ví dụ, không biết phải nhập chứng từ cho mã nào. */
    const tatCaLoi: string[] = []
    const hoiShopee = { daHoi: 0, coKhai: 0, dungDuoc: 0, daGhi: 0, caNhanBiChe: 0, loi: [] as string[] }

    const luot = await chayLuotDem<any>({
        docTrang: (offset, limit) => findInvoiceQueue(prisma, { from: sweepFrom, to: bayGio, limit, offset }),
        docChotTon: ds => docChotTonDem(prisma, ds),
        /* 12/11/2026 — thông tin HĐ CÓ MST gửi qua trang công khai kengi.vn/hoadon mang cờ choDuyet (routes/yeuCauHoaDon):
         * ai cầm mã đơn (in trên tem kiện) cũng gửi được form ⇒ KHÔNG tự xuất HĐĐT thật theo MST người lạ khai, kể cả khi
         * bật tự xuất toàn cục. Nhân viên xác minh rồi bấm Lưu ở hàng chờ HĐ (PUT …/buyer ghi lại vatBuyerInfo ⇒ mất cờ)
         * thì đêm sau mới xuất. Đọc cờ hỏng ⇒ để lại MỌI phiếu có vatBuyerInfo của đoạn đó — thà xuất muộn một đêm còn
         * hơn xuất HĐ thật cho người lạ. */
        docChoDuyet: ids => docPhieuChoDuyet(prisma, ids),
        khiChoDuyetHong: 'de-lai',
        /* THÔNG TIN HĐ KHÁCH KHAI TRÊN SHOPEE (15/10/2026) — hỏi NGAY TRƯỚC khi xuất (Shopee không có push cho yêu cầu
         * hoá đơn): HĐ công ty/hộ KD có MST rõ ⇒ ghi lên phiếu ⇒ xuất đúng tên đơn vị/MST/email ngay lần đầu. Trước đây
         * phải bấm "Lấy từ Shopee" tay — quên là xuất thiếu MST, khách nhắn đòi, lại xuất thay thế (lib/hoaDonKhachShopee.ts).
         * Hỏi theo từng đoạn: lượt dừng vì đủ trần gọi thì các đoạn sau không tốn lượt hỏi Shopee. */
        truocKhiLoc: async (doan) => {
            const canHoi = doan.filter((r: any) => !r.hasBuyerInfo && /^ONLINE-SPE-/i.test(String(r.receiptNumber || '')))
            if (!canHoi.length) return
            try {
                const kq = await layHoaDonKhachShopee(prisma, canHoi, { ghi: true })
                const da = new Set(kq.daGhiPhieu)
                for (const r of doan) if (da.has(r.id)) r.hasBuyerInfo = true
                hoiShopee.daHoi += kq.daHoi; hoiShopee.coKhai += kq.coKhai; hoiShopee.dungDuoc += kq.dungDuoc
                hoiShopee.daGhi += kq.daGhiPhieu.length; hoiShopee.caNhanBiChe += kq.caNhanBiChe
                hoiShopee.loi.push(...kq.loi)
            } catch (e: any) { console.warn(`[EInvoiceQueue] ${storeName}: hỏi thông tin HĐ Shopee hỏng —`, e?.message || e) }
        },
        xuat: async (r): Promise<KetQuaXuatThat> => {
            try {
                const rs = await issueInvoiceForTransaction(prisma, r.id, {}, schema, { thongBaoLe: false })
                // Đã có số (vừa có người xuất tay) ⇒ không gọi NCC
                if (rs.success && rs.skipped) return { goiNcc: false, daPhatHanh: false, daCoSo: true }
                if (rs.success) {
                    issued++
                    await nghi()
                    return { goiNcc: true, daPhatHanh: true }
                }
                // Chốt tồn của chính đường xuất chặn (tồn đổi giữa lượt): KHÔNG gọi NCC, không tính trần, không phải lỗi
                if (rs.stockShort) {
                    if (!rs.thieu?.length) tatCaLoi.push(moTaLoi(rs.error))   // không kèm danh sách ⇒ dự phòng tách chữ
                    return { goiNcc: false, daPhatHanh: false, chan: true, thieu: rs.thieu || [] }
                }
                // Shopee MII: chủ shop chưa cho xuất HĐĐT — chừa lại, không phải lỗi
                if (rs.chanMii) { mii++; return { goiNcc: false, daPhatHanh: false } }
                failed++
                tatCaLoi.push(moTaLoi(rs.error))
                if (errors.length < 3) errors.push(`${r.receiptNumber}: ${rs.error}`)
                if (rs.goiNcc) await nghi()
                return { goiNcc: !!rs.goiNcc, daPhatHanh: false }
            } catch (e: any) {
                failed++
                tatCaLoi.push(moTaLoi(e))
                if (errors.length < 3) errors.push(`${r.receiptNumber}: ${moTaLoi(e)}`)
                await nghi()
                // Không biết lỗi nổ trước hay sau khi tới NCC ⇒ tính là ĐÃ GỌI (trần an toàn), không trừ tồn
                return { goiNcc: true, daPhatHanh: false }
            }
        },
    }, { autoFrom })

    const giay = Math.round((Date.now() - batDau) / 1000)
    const dem = demKetQua(luot.ketQua)
    const soChan = dem.chan
    if (luot.soCoTraHang) console.log(`[EInvoiceQueue] ${storeName}: bỏ qua ${luot.soCoTraHang} đơn có trả hàng/hoàn tiền`)
    if (hoiShopee.daHoi || hoiShopee.loi.length) {
        console.log(`[EInvoiceQueue] ${storeName}: hỏi Shopee thông tin HĐ ${hoiShopee.daHoi} đơn → ${hoiShopee.coKhai} có khai, ` +
            `${hoiShopee.dungDuoc} HĐ công ty/hộ KD, ghi ${hoiShopee.daGhi} phiếu` +
            (hoiShopee.caNhanBiChe ? `, ${hoiShopee.caNhanBiChe} cá nhân bị Shopee che (bỏ)` : '') +
            (hoiShopee.loi.length ? ` | lỗi: ${hoiShopee.loi.slice(0, 2).join('; ')}` : ''))
    }
    if (luot.soDeLaiDocCoHong) {
        console.warn(`[EInvoiceQueue] ${storeName}: đọc cờ chờ duyệt hỏng — đêm nay để lại ${luot.soDeLaiDocCoHong} phiếu có thông tin người mua`)
    }
    const soChoDuyetThat = luot.soChoDuyet - luot.soDeLaiDocCoHong
    if (soChoDuyetThat > 0) console.log(`[EInvoiceQueue] ${storeName}: để lại ${soChoDuyetThat} phiếu thông tin HĐ có MST gửi qua kengi.vn/hoadon — chờ nhân viên duyệt`)
    const cauTran = moTaChamTran(luot)
    if (dem.kiem === 0) {
        if (cauTran) console.warn(`[EInvoiceQueue] ${storeName}: ${cauTran}`)
        return
    }

    /* Gộp theo MÃ HÀNG: hàng chục phiếu bị chặn co về vài mã cần mua chứng từ đầu vào — đó mới là việc chủ shop
     * làm được. Nguồn: danh sách thiếu CÓ CẤU TRÚC của từng phiếu bị chặn (chốt tồn trước khi xuất, hoặc chốt
     * của chính đường xuất — `thieu`); lỗi khác vẫn ở dạng chữ để đếm. */
    const phieuChan: PhieuThieuTon[] = luot.ketQua
        .filter(k => k.ketQua === 'chan' && k.thieu.length)
        .map(k => ({ thieu: k.thieu }))
    const gomLai = gomThieuTonThue([...phieuChan, ...tatCaLoi])
    const tomTat = moTaThieuTonThue(gomLai)
    // "xuất N, lỗi M" giữ nguyên chữ — bộ lọc log đo theo mẫu `xu.t [0-9]+, l.i [0-9]+` (memory einvoice-delivery-queue)
    console.log(`[EInvoiceQueue] ${storeName}: quét ${luot.soQuet} phiếu, xét ${dem.kiem} phiếu đủ điều kiện → ` +
        `gọi NCC ${luot.soLanGoiNcc} lần: xuất ${issued}, lỗi ${failed}` +
        (soChan ? `, chặn ${soChan} phiếu thiếu tồn kho thuế (không tính vào trần)` : '') +
        (mii ? `, chừa ${mii} phiếu Shopee MII` : '') +
        ` · ${giay}s` +
        (tomTat ? ` | ${tomTat}` : '') +
        (errors.length ? ` | vd: ${errors.join('; ')}` : ''))
    if (cauTran) console.warn(`[EInvoiceQueue] ${storeName}: ${cauTran}`)
    // Thông báo tổng kết đêm (web + app Android đọc chung GET /notifications)
    if (issued > 0 || failed > 0 || soChan > 0) {
        // MỘT tin + MỘT push cho cả đêm (06/10/2026) — thay cho push từng hoá đơn.
        const tin = await (prisma as any).notification.create({
            data: {
                type: 'einvoice',
                /* Phiếu bị chặn KHÔNG còn đếm là "lỗi" (17/12/2026): chúng không tới nhà cung cấp; việc cần làm là
                 * nhập chứng từ đầu vào — danh sách mã ở thân tin. "Lỗi" chỉ còn là lỗi thật (VNPT, mạng…). */
                title: `🧾 Tự động xuất hoá đơn: ${issued} thành công${failed ? `, ${failed} lỗi` : ''}`
                    + (soChan ? `, ${soChan} chờ chứng từ đầu vào` : ''),
                /* Câu trần đặt TRƯỚC danh sách mã: tin bị cắt ở 500 ký tự thì mất đuôi danh sách ("…và N mã nữa"),
                 * không mất lời báo lượt đã dừng giữa chừng. Ví dụ lỗi chỉ còn là lỗi thật nên luôn kèm. */
                message: (`Lượt 20:30 xét ${dem.kiem} phiếu đủ điều kiện.`
                    + (cauTran ? ` ${cauTran}` : '')
                    + (tomTat ? ` ${tomTat}` : '')
                    + (errors.length ? ` · Lỗi: ${errors.join('; ')}` : '')).slice(0, 500),
            },
        }).catch(() => null)
        if (tin) {
            const { sendPushToStore } = await import('../routes/notifications')
            sendPushToStore(prisma, tin.title, tin.message, { id: tin.id, type: 'einvoice' }).catch(() => { })
        }
    }
}

/* HĐ ĐÃ XUẤT (30 ngày) không MST mà khách có khai HĐ công ty/hộ KD trên Shopee — khai sau khi xuất, hoặc xuất trước khi có bước
 * tự lấy (đo 15/10: Kengi Tools đơn SPE-260922P2CABRFF) ⇒ ghi thông tin lên phiếu (nút "🔁 Xuất HĐ thay thế với thông tin này" ở
 * chi tiết đơn tự điền sẵn) + MỘT thông báo. KHÔNG tự xuất thay thế — HĐ thay thế là chứng từ với cơ quan thuế, chủ shop bấm. */
async function soatHoaDonDaXuat(prisma: any, storeName: string): Promise<void> {
    const ds: any[] = await prisma.$queryRawUnsafe(
        `SELECT DISTINCT t.id, t."receiptNumber" FROM "Transaction" t JOIN "EInvoice" e ON e."transactionId" = t.id
         WHERE t."receiptNumber" LIKE 'ONLINE-SPE-%' AND t."vatBuyerInfo" IS NULL
           AND e.status IN ('ISSUING','issued','SIGNED','SENT') AND coalesce(e."buyerTaxCode", '') = ''
           AND coalesce(e."issuedAt", e."createdAt") >= now() - interval '30 days'
         LIMIT 500`)
    if (!ds.length) return
    const kq = await layHoaDonKhachShopee(prisma, ds, { ghi: true })
    console.log(`[EInvoiceQueue] ${storeName}: soát ${kq.daHoi} HĐ đã xuất không MST → ${kq.dungDuoc} khách có khai HĐ công ty/hộ KD, ` +
        `điền sẵn ${kq.daGhiDon.length}` + (kq.loi.length ? ` | lỗi: ${kq.loi.slice(0, 2).join('; ')}` : ''))
    if (!kq.daGhiDon.length) return
    const tin = await prisma.notification.create({
        data: {
            type: 'einvoice',
            title: `🧾 ${kq.daGhiDon.length} đơn Shopee khách yêu cầu HĐ công ty — cần xuất HĐ thay thế`,
            message: (`Hoá đơn đã xuất KHÔNG có MST trong khi khách khai HĐ công ty/hộ kinh doanh trên Shopee. Thông tin đã điền sẵn — ` +
                `mở chi tiết đơn, bấm "Xuất HĐ thay thế với thông tin này": ${kq.daGhiDon.slice(0, 10).join(', ')}` +
                `${kq.daGhiDon.length > 10 ? ` …(+${kq.daGhiDon.length - 10})` : ''}`).slice(0, 500),
        },
    }).catch(() => null)
    if (tin) {
        const { sendPushToStore } = await import('../routes/notifications')
        sendPushToStore(prisma, tin.title, tin.message, { id: tin.id, type: 'einvoice' }).catch(() => { })
    }
}

async function runQueue(): Promise<void> {
    if (running) return
    running = true
    try {
        const stores = await registryPrisma.store.findMany({
            where: { status: 'active', hasOnlineChannels: true } as any,
        }) as any[]
        for (const store of stores) {
            // Giữ client suốt lượt (119 phiếu × 300ms + gọi VNPT có thể vượt 10 phút) — xem giuClient().
            const nhaClient = giuClient(store.schema)
            try {
                await runQueueForStore(store.schema, store.name)
            } catch (e: any) {
                if (!String(e?.message || '').includes('does not exist')) {
                    console.error(`[EInvoiceQueue] Lỗi store ${store.name}:`, e?.message || e)
                }
            } finally {
                nhaClient()
            }
        }
    } catch (e: any) {
        /* 27/08/2026 20:39: P1001 (khong voi toi Cloud SQL — gio nay nhieu cron
         * don cung luc) lam findMany nem loi → ca dem khong xuat mot hoa don nao,
         * vi lastRunDate da bi danh dau TRUOC khi chay. Tra lai co de tick 10'
         * sau THU LAI — issueInvoiceForTransaction idempotent nen chay bu an toan. */
        console.error('[EInvoiceQueue] Fatal:', e?.message || e)
        lastRunDate = ''
    } finally {
        running = false
    }
}

export function startEInvoiceQueueCron(): void {
    if (timer) return
    console.log(`🧾 E-invoice queue cron started (daily ${RUN_HOUR_UTC}:${RUN_MINUTE} UTC = 20:30 VN)`)
    // Tick 10 phút: tới giờ + chưa chạy hôm nay → chạy. Instance restart giữa
    // ngày không sao — issueInvoiceForTransaction idempotent.
    timer = setInterval(() => {
        const now = new Date()
        const today = now.toISOString().slice(0, 10)
        if (lastRunDate === today) return
        /* "Tu 13:30 UTC tro di trong ngay" chu khong phai "dung khung 13:3x":
         * truoc day so sanh === gio nen Fatal luc 13:39 la het cua thu lai (tick
         * sau roi sang 14h). Gio moi tick 10' con chua-chay-hom-nay deu chay bu
         * duoc — ke ca instance restart giua toi. */
        const denGio = now.getUTCHours() > RUN_HOUR_UTC
            || (now.getUTCHours() === RUN_HOUR_UTC && now.getUTCMinutes() >= RUN_MINUTE)
        if (denGio) {
            lastRunDate = today
            runQueue()
        }
    }, 10 * 60_000)
}

export function stopEInvoiceQueueCron(): void {
    if (timer) { clearInterval(timer); timer = null }
}
