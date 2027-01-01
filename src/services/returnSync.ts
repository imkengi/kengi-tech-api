// ═══════════════════════════════════════════════════════════════════════════════
//  RETURN / REFUND SYNC — shared by the manual sync-returns route and the
//  TikTok webhook (push type 2 = REVERSE_ORDER_STATUS_CHANGE) so returns update
//  per-webhook in realtime, with the manual button as fallback.
// ═══════════════════════════════════════════════════════════════════════════════

import { ShopeeService, TikTokService } from './platforms'
import { postReturnJournal } from '../lib/autoJournalPurchase'
import { PLATFORM_AR } from '../lib/autoJournal'
import { thuGhiSo, sanCuaDon } from '../lib/ghiSoDongBo'
import { soatTienHoanShopeeTheoLich, daoPhieuTikTokDaHoan, daoDonSanDaHoanTien } from './daoPhieuDonHoanTien'
import { dichLyDoTraHang } from '../lib/lyDoTraHang'
import { vongKhieuNai, ketQuaKhieuNai, ketCucVuaDoi, type VongKhieuNai } from '../lib/viecVuTra'
import { choKhieuNaiThang } from '../lib/nhanHangHoan'
import { chuyenHangHoanVaoKhoHu, baoHangHoanHu } from '../lib/hangHoanHu'
import { tranhChapCuoi, dongTranhChap } from '../lib/bangChungTikTok'

export interface ReturnsSyncResult {
    total: number
    synced: number
    skipped: number
    errors: string[]
}

/* ── THÔNG BÁO VỤ TRẢ (06/10/2026) ───────────────────────────────────────────
 * Chủ shop: "sau khi khiếu nại thì có kết quả khiếu nại có trả về thông báo hay
 * không" — đo: KHÔNG. Sync chỉ nối một dòng trạng thái vào ghi chú phiếu. Nay báo
 * (tin + push app Android) hai việc:
 *  1. Vụ trả MỚI từ khách — gộp MỘT tin cho mỗi kênh mỗi lượt sync.
 *  2. KẾT QUẢ KHIẾU NẠI — vụ shop đã khiếu nại (ghi chú có "[Khiếu nại]" / "[Từ chối
 *     TikTok]", do route khiếu nại ghi) đổi sang trạng thái QUYẾT ĐỊNH của sàn.
 * So TRẠNG THÁI GỐC của sàn chứ không chỉ trạng thái quy đổi: bảng quy đổi TikTok còn
 * tên cũ (REQUEST_REJECTED… rơi về 'pending') nên so bản quy đổi là lọt kết quả. */
/* Khiếu nại TRÊN SELLER CENTER cũng là khiếu nại (09/10/2026 — chủ shop: "khi khiếu nại lần 2, lần
 * 3 thì chưa hiện lên"): sàn ghi SELLER_DISPUTE / JUDGING mà app không có dòng "[Khiếu nại]" nào thì
 * bản cũ không ghi chuyển trạng thái gốc, không báo kết quả. Luật từng lượt: lib/viecVuTra.vongKhieuNai.
 * JUDGING lúc vụ vừa tạo là Shopee xét yêu cầu của KHÁCH (29/12/2026): vẫn ghi chuyển trạng thái gốc để biết
 * khi nào vụ mở cho shop, nhưng không báo «khiếu nại thắng / bị từ chối» vì shop chưa khiếu nại. */
const MA_DANG_KHIEU_NAI = /^(SELLER_DISPUTE|JUDGING)$/

/* TIKTOK (02/01/2027): shop từ chối hoặc bị khách kiện ngay trên Seller Center ⇒ kết quả có khi chỉ tới bằng dòng
 * "[Tranh chấp TikTok]", mã trạng thái đứng yên ở REJECT. Luật đọc: lib/viecVuTra.vongTikTok. Vụ cũ vì thế bỗng đọc ra
 * thắng / thua hàng loạt, nên báo và chuyển kho chỉ khi kết cục ĐỔI trong chính lượt đồng bộ đó (ketCucVuaDoi) VÀ vụ vừa
 * có chuyển động trên TikTok: kéo tay một khoảng dài gặp vụ đóng từ tháng trước thì chỉ ghi lại, không báo muộn, không đụng kho. */
const KET_QUA_CON_MOI_MS = 7 * 86400_000

interface KetQuaVuTra {
    ma: string; don: string; khach: string; tien: number; moi: string; goc: string; lan?: number; hangHu?: string
    /** TikTok: kết cục đọc từ ghi chú — mã trạng thái không nói được thắng thua (REJECT mà sàn đã xử cho khách) */
    vong?: VongKhieuNai
}

/** Trạng thái GỐC cuối cùng đã ghi trong ghi chú ("[Shopee] Status: X" lúc tạo,
 *  "[Shopee] X (giờ)" mỗi lần đổi). */
export function trangThaiGocCuoi(notes: string | null | undefined, san: string): string {
    const re = new RegExp(`\\[${san}\\] (?:Status: )?([A-Z_]+)`, 'g')
    let cuoi = ''
    for (const m of String(notes || '').matchAll(re)) cuoi = m[1] || cuoi
    return cuoi
}

/** Trạng thái mới có phải QUYẾT ĐỊNH của sàn không (bước trung gian như JUDGING,
 *  SELLER_DISPUTE, PROCESSING thì chỉ ghi vào phiếu, không báo). */
export function laQuyetDinh(trangThaiMoi: string, goc: string): boolean {
    return trangThaiMoi !== 'pending' || /REJECT|CANCEL|CLOS|COMPLETE|SUCCESS|REFUND/i.test(goc)
}

/* Nói theo NGÔN NGỮ NGƯỜI BÁN, khớp Seller Center (09/10/2026): có vụ Shopee
 * ghi "Khiếu nại của bạn bị từ chối" mà tin cũ lại viết "sàn chấp nhận yêu cầu trả hàng" — chủ
 * shop đọc ra là "không có thông báo". Sau khi khiếu nại, sàn chấp nhận trả / hoàn tiền = shop
 * THUA; vụ đóng / huỷ / từ chối = shop THẮNG. Không đoán "khách sẽ gửi hàng về" (vụ đó hàng
 * đã về shop từ trước). */
export function moTaKetQua(trangThaiMoi: string, goc: string, vong?: VongKhieuNai): { tieuDe: string; viec: string } {
    if (vong) return {
        tieuDe: `Khiếu nại ${vong.nhan.charAt(0).toLowerCase()}${vong.nhan.slice(1)}`,
        viec: vong.loai === 'thang' ? 'không cần làm gì thêm'
            : trangThaiMoi === 'refunded' ? 'xem lại hàng trả về ở mục Trả hàng'
                : 'xem lại hàng trả về; muốn phản đối tiếp thì làm trên Seller Center nếu sàn còn cho',
    }
    if (trangThaiMoi === 'refunded' || /REFUND_PAID|SUCCESS|COMPLETE/i.test(goc))
        return { tieuDe: 'Khiếu nại bị từ chối — sàn đã hoàn tiền cho khách', viec: 'xem lại hàng trả về ở mục Trả hàng' }
    if (trangThaiMoi === 'rejected' || /REJECT|CANCEL|CLOS/i.test(goc))
        return { tieuDe: 'Khiếu nại thắng — vụ đã đóng, khách không được hoàn tiền', viec: 'không cần làm gì thêm' }
    if (trangThaiMoi === 'approved')
        return { tieuDe: 'Khiếu nại bị từ chối — sàn chấp nhận cho khách trả hàng/hoàn tiền', viec: 'xem lại hàng trả về; muốn phản đối tiếp thì làm trên Seller Center nếu sàn còn cho' }
    return { tieuDe: 'Vụ đã khiếu nại đổi trạng thái', viec: 'xem chi tiết ở mục Trả hàng' }
}

const tienVnd = (n: number) => `${Math.round(n || 0).toLocaleString('vi-VN')}đ`

async function baoThongBaoVuTra(
    prisma: any, channel: any, san: string,
    vuMoi: { don: string; lyDo: string; daHoan: boolean }[],
    ketQua: KetQuaVuTra[],
): Promise<void> {
    const { sendPushToStore } = await import('../routes/notifications')
    if (vuMoi.length) {
        const tieuDe = vuMoi.length === 1
            ? `↩ Yêu cầu trả hàng mới — ${vuMoi[0]!.don}`
            : `↩ ${vuMoi.length} yêu cầu trả hàng / hoàn tiền mới`
        const noiDung = (`${channel.name} (${san}) · `
            + vuMoi.slice(0, 3).map(v => `${v.don}${v.lyDo ? `: ${v.lyDo}` : ''}${v.daHoan ? ' (đã hoàn tiền)' : ''}`).join(' · ')
            + (vuMoi.length > 3 ? ` (+${vuMoi.length - 3} vụ)` : '')
            + ' — vào Trả hàng để duyệt hoặc khiếu nại.').slice(0, 500)
        const tin = await prisma.notification.create({ data: { type: 'return_request', title: tieuDe, message: noiDung } }).catch(() => null)
        await sendPushToStore(prisma, tieuDe, noiDung.slice(0, 300), { id: tin?.id, type: 'return_request', route: 'returns' })
    }
    for (const k of ketQua.slice(0, 10)) {
        const { tieuDe, viec } = moTaKetQua(k.moi, k.goc, k.vong)
        // Lượt thứ mấy — khiếu nại lại trên Seller Center cũng tính (09/10/2026)
        const tieuDeDu = `⚖️ ${k.lan && k.lan > 1 ? `Lần ${k.lan}: ` : ''}${tieuDe}`
        // Hàng hoàn đã về KHÔNG nguyên vẹn mà vẫn thua → nhắc khiếu nại lại (09/10/2026); thắng thì có tin "đã vào kho hư hỏng" riêng
        const thua = k.vong ? k.vong.loai === 'thua' : !/REJECT|CANCEL|CLOS/i.test(k.goc) && k.moi !== 'rejected'
        const nhacHu = k.hangHu && thua ? ` Hàng hoàn về "${k.hangHu}" — khiếu nại lại (đã có trong Việc cần làm).` : ''
        const noiDung = `Vụ ${k.ma} · đơn ${k.don} · ${k.khach}${k.tien ? ` · ${tienVnd(k.tien)}` : ''} — ${viec}.${nhacHu} (${san}: ${k.goc || k.moi})`
        const tin = await prisma.notification.create({ data: { type: 'dispute_result', title: tieuDeDu, message: noiDung.slice(0, 500) } }).catch(() => null)
        await sendPushToStore(prisma, tieuDeDu, noiDung.slice(0, 300), { id: tin?.id, type: 'dispute_result', route: 'returns' })
    }
}

/**
 * Pull return/refund requests from the channel's platform (Shopee or TikTok)
 * since the given date and upsert them as ReturnOrder records. Refunded returns
 * also flip the original online order to returned/refunded.
 */
export async function syncChannelReturns(prisma: any, channel: any, since: Date, until?: Date): Promise<ReturnsSyncResult> {
    const isTikTok = channel.platform === 'tiktok'
    const platformLabel = isTikTok ? 'TikTok' : 'Shopee'
    // Mã phiếu trả khác prefix theo sàn để dedup không đụng nhau
    const codePrefix = isTikTok ? 'RTN-TT-' : 'RTN-SH-'

    const creds = {
        apiKey: channel.apiKey || '', apiSecret: channel.apiSecret || '',
        accessToken: channel.accessToken || undefined,
        refreshToken: channel.refreshToken || undefined,
        shopId: channel.shopId || undefined,
    }
    const service = isTikTok ? new TikTokService(creds) : new ShopeeService(creds)

    // Auto-refresh token if expired or about to expire (5 min buffer)
    const tokenExpiresAt = channel.tokenExpiresAt
    if (tokenExpiresAt && new Date(tokenExpiresAt).getTime() < Date.now() + 5 * 60 * 1000) {
        try {
            const tokens = await service.refreshAccessToken();
            (service as any).credentials.accessToken = tokens.accessToken;
            (service as any).credentials.refreshToken = tokens.refreshToken;
            await prisma.onlineChannel.update({
                where: { id: channel.id },
                data: {
                    accessToken: tokens.accessToken,
                    refreshToken: tokens.refreshToken,
                    tokenExpiresAt: new Date(Date.now() + tokens.expiresIn * 1000),
                },
            })
        } catch (refreshErr: any) {
            console.error(`[Sync Returns] ${platformLabel} token refresh failed:`, refreshErr.message)
        }
    }

    const platformReturns = await service.fetchReturns({ since, until })

    let synced = 0, skipped = 0
    const errors: string[] = []

    // Sàn còn phiếu mà đã chạm trần phân trang → phải NÓI RA. Trước đây phần dư
    // bị vứt lặng lẽ, "sync đủ" và "sync thiếu" nhìn y hệt nhau — đúng cảm giác
    // "sao thiếu đơn" mà không ai chứng minh được.
    if ((platformReturns as any).truncated) {
        errors.push(`Chạm trần phân trang ${platformLabel} — CÓ PHIẾU BỊ SÓT trong khoảng này, bấm "Kéo từ ngày" với khoảng hẹp hơn để lấy đủ`)
    }

    // ── Vá mã vận đơn TRẢ cho Shopee ─────────────────────────────────────────
    // get_return_list không trả tracking_number (cùng bệnh với get_order_detail
    // không trả tracking_no) → ret.trackingNumber luôn rỗng, dòng "Tracking:" ở
    // notes mãi là N/A dù nhánh làm tươi đã có. Mã thật nằm ở get_return_detail.
    // Chỉ hỏi phiếu KHÁCH PHẢI GỬI HÀNG LẠI (needReturn) và chưa có mã; chặn trần
    // để lượt sync không phình — phiếu chưa tới lượt thì lượt sau hỏi tiếp.
    if (!isTikTok && service instanceof ShopeeService) {
        const DETAIL_CAP = 15
        let asked = 0
        for (const ret of platformReturns) {
            if (asked >= DETAIL_CAP) break
            if (ret.trackingNumber || !ret.needReturn) continue
            asked++
            try {
                const detail = await (service as ShopeeService).getReturnDetail(ret.returnSn)
                if (detail?.trackingNumber) ret.trackingNumber = detail.trackingNumber
            } catch (dErr: any) {
                const m = String(dErr?.message || dErr)
                // Kênh chết (token/proxy) thì các phiếu còn lại cũng vậy — thôi hỏi
                if (/từ chối kênh|error_auth|access_token|thất bại sau/i.test(m)) break
                console.warn(`[Sync Returns] chi tiết phiếu ${ret.returnSn}: ${m}`)
            }
        }
        if (asked > 0) console.log(`[Sync Returns] ${channel.name}: hỏi chi tiết ${asked} phiếu để lấy mã vận đơn trả`)
    }

    const vuMoi: { don: string; lyDo: string; daHoan: boolean }[] = []
    const ketQua: KetQuaVuTra[] = []

    for (const ret of platformReturns) {
        try {
            const nativeStatus = (ret as any).platformStatus || (ret as any).shopeeStatus || ''
            const tranhChap = isTikTok ? String((ret as any).arbitrationStatus || '') : ''
            const sanCapNhat = ret.updateTime instanceof Date && !isNaN(ret.updateTime.getTime()) ? ret.updateTime : new Date()
            // Check if already synced
            const existingReturn = await prisma.returnOrder.findFirst({
                where: { code: `${codePrefix}${ret.returnSn}` },
            })
            if (existingReturn) {
                // Backfill channelId for returns synced before the column existed
                if (!existingReturn.channelId) {
                    await prisma.returnOrder.update({
                        where: { id: existingReturn.id },
                        data: { channelId: channel.id },
                    }).catch(() => { })
                }
                // Backfill NGÀY PHIẾU: bản ghi cũ lưu createdAt = lúc sync (sai).
                // Gặp lại phiếu thì nắn về ngày mở yêu cầu trên sàn — lệch >1 ngày
                // mới sửa để tránh ghi đè vô ích.
                const pCreated = ret.createTime instanceof Date && !isNaN(ret.createTime.getTime())
                    ? ret.createTime : null
                if (pCreated && Math.abs(new Date(existingReturn.createdAt).getTime() - pCreated.getTime()) > 86400_000) {
                    await prisma.returnOrder.update({
                        where: { id: existingReturn.id },
                        data: { createdAt: pCreated },
                    }).catch(() => { })
                }
                // Mã vận đơn TRẢ thường được sàn cấp SAU khi phiếu đã tạo (khách mở
                // yêu cầu → notes ghi "Tracking: N/A" → vài ngày sau mới có mã khi
                // khách gửi hàng). Nhánh update cũ chỉ nối thêm dòng trạng thái,
                // không bao giờ làm tươi dòng Tracking → phiếu giữ N/A vĩnh viễn và
                // màn hình "Vận đơn trả" trống. Gặp lại phiếu mà sàn đã có mã thì
                // thay dòng Tracking cũ (parser /returns/list đọc dòng đầu tiên).
                // Gom MỌI thay đổi notes vào một biến rồi ghi MỘT lần — hai lệnh
                // update nối tiếp cùng đọc existingReturn.notes (bản cũ trong bộ
                // nhớ) sẽ ghi đè lẫn nhau.
                let notesMoi = existingReturn.notes || ''
                let notesDoi = false
                if (ret.trackingNumber && !notesMoi.includes(`Tracking: ${ret.trackingNumber}`)) {
                    notesMoi = /Tracking:\s*[^\n]*/.test(notesMoi)
                        ? notesMoi.replace(/Tracking:\s*[^\n]*/, `Tracking: ${ret.trackingNumber}`)
                        : `${notesMoi}\nTracking: ${ret.trackingNumber}`
                    notesDoi = true
                }
                // Update status if changed — hoặc vụ ĐÃ KHIẾU NẠI mà trạng thái GỐC của sàn đổi
                // (TikTok: tên mới chưa có trong bảng quy đổi vẫn phải thấy kết quả).
                /* TRANH CHẤP TikTok (09/10/2026): khách đưa vụ lên sàn phân xử → shop phải xác nhận ĐỦ BẰNG
                 * CHỨNG trong 24 giờ (cron nhacBangChungTikTok nhắc mỗi giờ). Ghi mỗi lần arbitration_status
                 * ĐỔI, mốc = update_time của vụ (lúc khách đưa lên, không phải lúc mình thấy). Dòng KHÔNG mở
                 * đầu "[TikTok]" — bộ đọc mã trạng thái gốc (trangThaiGocCuoi, maGocCuoi) khỏi hiểu nhầm. */
                const doiTranhChap = !!tranhChap && tranhChap !== tranhChapCuoi(notesMoi)
                if (doiTranhChap) {
                    notesMoi = `${notesMoi}\n${dongTranhChap(tranhChap, sanCapNhat)}`
                    notesDoi = true
                }
                const daKhieuNai = vongKhieuNai(existingReturn.notes).length > 0
                const gocCu = trangThaiGocCuoi(existingReturn.notes, platformLabel)
                // Sàn vừa sang SELLER_DISPUTE / JUDGING (khiếu nại trên Seller Center) cũng phải ghi lại
                // dù trạng thái quy đổi vẫn 'pending' — không thì hệ thống không hề biết vụ đã khiếu nại.
                // TikTok từ chối bằng tên mới (REQUEST_REJECTED…) cũng quy đổi thành 'pending' ⇒ bắt theo mã gốc.
                const doiGoc = (daKhieuNai || MA_DANG_KHIEU_NAI.test(gocCu) || MA_DANG_KHIEU_NAI.test(nativeStatus || '') || (isTikTok && /REJECT/.test(nativeStatus)))
                    && !!nativeStatus && !!gocCu && gocCu !== nativeStatus
                const doiTrangThai = existingReturn.status !== ret.status
                const doiTrenSan = doiTrangThai || doiGoc
                // notesDoi một mình: sàn vừa cấp mã vận đơn trả, hoặc TikTok vừa đổi dòng tranh chấp mà mã trạng thái đứng yên
                if (doiTrenSan || notesDoi) {
                    // Chốt bằng trạng thái + ghi chú CŨ: cron và webhook TikTok có thể chạy
                    // chồng — lượt về sau thấy count=0 thì không ghi đè, không báo lần hai.
                    const notesSau = doiTrenSan ? `${notesMoi}\n[${platformLabel}] ${nativeStatus} (${new Date().toLocaleString('vi-VN')})` : notesMoi
                    const doi = await prisma.returnOrder.updateMany({
                        where: { id: existingReturn.id, status: existingReturn.status, notes: existingReturn.notes },
                        data: {
                            status: ret.status,
                            notes: notesSau,
                            ...(doiTrangThai && ret.status === 'refunded' ? { refundedAt: new Date(), processedAt: new Date() } : {}),
                        },
                    })
                    // TikTok: kết cục phải vừa ĐỔI trong chính lượt này. Shopee: trạng thái quy đổi KHÔNG đổi thì chỉ báo
                    // khi trạng thái gốc là quyết định thật.
                    const ketCucTikTok = isTikTok && Date.now() - sanCapNhat.getTime() < KET_QUA_CON_MOI_MS ? ketCucVuaDoi(existingReturn.notes, notesSau) : null
                    const baoKetQua = isTikTok ? !!ketCucTikTok
                        : doiTrenSan && daKhieuNai && (doiTrangThai
                            ? laQuyetDinh(ret.status, nativeStatus)
                            : /REJECT|CANCEL|CLOS|COMPLETE|SUCCESS|REFUND/i.test(nativeStatus))
                    if (doi.count === 1 && baoKetQua) {
                        ketQua.push({
                            ma: ret.returnSn, don: existingReturn.originalInvoice || ret.orderSn,
                            khach: existingReturn.customerName || '', tien: existingReturn.refundAmount || 0,
                            moi: ret.status, goc: doiTranhChap ? tranhChap : nativeStatus,
                            lan: vongKhieuNai(notesSau).length,
                            hangHu: choKhieuNaiThang(notesSau)?.tinhTrang,
                            vong: ketCucTikTok ?? undefined,
                        })
                    }

                    /* KHIẾU NẠI THẮNG mà hàng hoàn đã về KHÔNG nguyên vẹn → giờ mới vào kho hư hỏng
                     * (chủ shop 09/10/2026). Hàng về SAU khi thắng thì trạm quay tự chuyển. Hỏng ở đây
                     * không được làm hỏng lượt sync — vụ vẫn nằm trong Việc cần làm để xem tay. */
                    if (doi.count === 1 && choKhieuNaiThang(notesSau)) {
                        const kqVong = isTikTok ? ketCucTikTok : doiTrenSan ? ketQuaKhieuNai(notesSau) : null
                        if (kqVong?.loai === 'thang') {
                            const maPhieu = existingReturn.code || `${codePrefix}${ret.returnSn}`
                            try {
                                const kq = await chuyenHangHoanVaoKhoHu(prisma, { loai: 'phieu', id: existingReturn.id }, {
                                    vi: `khiếu nại thắng${kqVong.soLan > 1 ? ` lần ${kqVong.lan}` : ''} (${platformLabel})`,
                                })
                                const mon = (ds: any[]) => ds.map(x => `${x.sl ?? ''}${x.sl ? '×' : ''}${x.sku || x.ten}${x.lyDo ? ` (${x.lyDo})` : ''}`).join(', ')
                                await baoHangHoanHu(prisma,
                                    kq.ok ? `📦 Khiếu nại thắng — ${maPhieu} đã vào Kho Hư Hỏng` : `⚠️ Khiếu nại thắng nhưng chưa vào được Kho Hư Hỏng — ${maPhieu}`,
                                    kq.ok
                                        ? `${mon(kq.daChuyen)}${kq.boQua.length ? ` · CHƯA chuyển: ${mon(kq.boQua)}` : ''}`
                                        : `${kq.lyDo || 'Không chuyển được'}${kq.boQua.length ? `: ${mon(kq.boQua)}` : ''}. Xem tay ở Việc cần làm.`)
                            } catch (e: any) {
                                console.error(`[Sync Returns] đưa hàng hoàn ${maPhieu} vào kho hư hỏng hỏng:`, e?.message || e)
                            }
                        }
                    }

                    // If refunded, update order status + đảo hiệu ứng của đơn
                    // (hoàn kho + void HĐ đã convert + đảo bút toán) — idempotent
                    if (doi.count === 1 && doiTrangThai && ret.status === 'refunded') {
                        const order = await prisma.onlineOrder.findFirst({
                            where: { externalOrderId: ret.orderSn, channelId: channel.id },
                        })
                        if (order) {
                            await prisma.onlineOrder.update({
                                where: { id: order.id },
                                data: { status: 'returned', paymentStatus: 'refunded' },
                            })
                            try {
                                // Kho + giá vốn theo công tắc DAO_PHIEU_HOAN_TIEN (05/12/2026): khi-hang-ve ⇒ chờ trạm quay ghi hàng về nguyên vẹn
                                await daoDonSanDaHoanTien(prisma, order, { lyDo: `Hoàn tiền ${platformLabel} - phiếu ${ret.returnSn}`, returnOrderId: existingReturn.id })
                            } catch (revErr: any) {
                                console.error(`[Sync Returns] Reversal failed for ${order.orderNumber}:`, revErr.message)
                            }
                        } else if (isTikTok) {
                            // Đơn gốc đã bị cron dọn ⇒ đảo theo số phiếu ONLINE-TIK-… (01/12/2026). Shopee đi lượt soát tiền cuối hàm.
                            await daoPhieuTikTokDaHoan(prisma, { orderSn: ret.orderSn, tienHoan: ret.refundAmount, nhan: String(channel.name || channel.id) })
                                .catch((e: any) => console.error(`[Sync Returns] đảo phiếu đơn đã dọn ${ret.orderSn}:`, e?.message || e))
                        }
                    }
                }
                skipped++
                continue
            }

            // Find original order
            const order = await prisma.onlineOrder.findFirst({
                where: { externalOrderId: ret.orderSn, channelId: channel.id },
                include: { items: true },
            })

            // Create ReturnOrder
            const returnCode = `${codePrefix}${ret.returnSn}`
            const refundAmount = typeof ret.refundAmount === 'number' ? ret.refundAmount : 0

            // Lấy sku + productId từ OnlineOrderItem của đơn gốc — nếu để sku rỗng
            // thì phiếu trả từ sàn không bao giờ hoàn kho được. Match theo thứ tự:
            // externalItemId (Shopee item_id / TikTok order_line_item_id) → tên SP
            // → nếu đơn chỉ có 1 item thì lấy luôn item đó.
            const orderItems: any[] = order?.items || []
            const matchOrderItem = (i: any) => {
                const rid = String(i.itemId || '')
                return (rid && orderItems.find((oi: any) => String(oi.externalItemId || '') === rid))
                    || orderItems.find((oi: any) => i.name && oi.productName === i.name)
                    || (orderItems.length === 1 ? orderItems[0] : undefined)
            }
            const returnItems = ret.items.map((i: any) => {
                const oi = matchOrderItem(i)
                return {
                    productId: oi?.productId || undefined,
                    productName: i.name || i.modelName || oi?.productName || `SP ${platformLabel}`,
                    sku: oi?.sku || '',
                    quantity: i.amount || 1,
                    unitPrice: i.itemPrice || 0,
                    returnReason: ret.reason || ret.textReason || `Trả hàng từ ${platformLabel}`,
                    condition: 'used',
                }
            })

            // NGÀY PHIẾU = ngày khách mở yêu cầu trả TRÊN SÀN (ret.createTime),
            // KHÔNG phải lúc chạy sync. Trước đây bỏ trống → createdAt = now()
            // nên mọi phiếu (kể cả trả từ tháng 6) đều đội ngày sync → nhìn như
            // "trước ngày sync đầu tiên không có phiếu nào".
            const platformCreatedAt = ret.createTime instanceof Date && !isNaN(ret.createTime.getTime())
                ? ret.createTime : undefined

            await prisma.returnOrder.create({
                data: {
                    code: returnCode,
                    channelId: channel.id,
                    ...(platformCreatedAt ? { createdAt: platformCreatedAt } : {}),
                    originalInvoice: order?.orderNumber || ret.orderSn,
                    customerName: order?.customerName || `Khách ${platformLabel}`,
                    customerPhone: order?.customerPhone || undefined,
                    reason: ret.reason || ret.textReason || `Trả hàng từ ${platformLabel}`,
                    refundMethod: 'platform_refund',
                    refundAmount,
                    totalRefund: refundAmount,
                    // Tranh chấp có sẵn từ đầu thì ghi ngay — để lượt sau mới ghi là lượt sau tưởng kết cục vừa đổi
                    notes: `[${platformLabel}] Status: ${nativeStatus}\nReturn SN: ${ret.returnSn}\nTracking: ${ret.trackingNumber || 'N/A'}\nNeed return: ${ret.needReturn ? 'Có' : 'Không'}`
                        + (tranhChap ? `\n${dongTranhChap(tranhChap, sanCapNhat)}` : ''),
                    staffName: `${platformLabel} Auto-Sync`,
                    status: ret.status,
                    ...(ret.status === 'refunded' ? { refundedAt: ret.updateTime, processedAt: ret.updateTime } : {}),
                    items: {
                        create: returnItems.length > 0 ? returnItems : [{
                            productName: `SP từ ${platformLabel}`,
                            quantity: 1,
                            unitPrice: refundAmount,
                            returnReason: ret.reason || `Trả hàng ${platformLabel}`,
                            condition: 'used',
                        }],
                    },
                },
            })

            /* GHI SỔ (03/09/2026 — điểm đứt 3): Nợ 5212 / Có 131-<SÀN>.
             *
             * CHỈ ghi khi phiếu đã ở trạng thái HOÀN TIỀN. Phiếu trả đang chờ duyệt
             * chưa phải nghiệp vụ kế toán — ghi sớm là giảm doanh thu cho một khoản
             * sàn có thể từ chối.
             *
             * Đối ứng là 131-<SÀN> chứ không phải 111: sàn hoàn tiền bằng cách trừ
             * vào khoản họ còn nợ shop, tiền không ra khỏi quỹ. Ghi Có 111 là làm
             * hụt sổ quỹ tiền mặt một khoản không có thật.
             *
             * KHÔNG ghi vế nhập lại kho (Nợ 156 / Có 632): hàng trả từ sàn thường
             * chưa về tới kho lúc này, và sàn không cho biết giá vốn.
             *
             * CHỈ ghi khi KHÔNG còn đường đảo phiếu bán (03/12/2026). Còn đơn gốc thì ngay dưới đây
             * daoDonSanDaHoanTien đảo SALE-/VAT- (Nợ 511 / Có 131-<SÀN>), COGS- theo công tắc kho; đơn TikTok đã
             * bị dọn thì daoPhieuTikTokDaHoan đảo. Ghi thêm RET- (Nợ 5212 / Có 131-<SÀN>) là giảm doanh
             * thu HAI lần cho cùng một vụ hoàn tiền và kéo 131-<SÀN> âm. */
            if (ret.status === 'refunded' && !order && !isTikTok) {
                const tkSan = PLATFORM_AR[sanCuaDon(platformLabel)]!
                await thuGhiSo(`Trả hàng sàn ${returnCode}`, () => postReturnJournal(prisma, {
                    code: returnCode,
                    customerName: order?.customerName || `Khách ${platformLabel}`,
                    originalInvoice: order?.orderNumber || ret.orderSn,
                    totalRefund: refundAmount,
                    refundMethod: 'platform_refund',
                    costValue: 0,
                    createdAt: platformCreatedAt || ret.updateTime || new Date(),
                    taiKhoanDoiUng: { code: tkSan.account, name: tkSan.name },
                }, {}))
            }

            // Update order status if refunded + đảo hiệu ứng (kho/HĐ/bút toán)
            if (order && ret.status === 'refunded') {
                await prisma.onlineOrder.update({
                    where: { id: order.id },
                    data: { status: 'returned', paymentStatus: 'refunded' },
                })
                try {
                    // Kho + giá vốn theo công tắc DAO_PHIEU_HOAN_TIEN (05/12/2026): khi-hang-ve ⇒ chờ trạm quay ghi hàng về nguyên vẹn
                    await daoDonSanDaHoanTien(prisma, order, { lyDo: `Hoàn tiền ${platformLabel} - phiếu ${ret.returnSn}`, maPhieuTra: returnCode })
                } catch (revErr: any) {
                    console.error(`[Sync Returns] Reversal failed for ${order.orderNumber}:`, revErr.message)
                }
            } else if (!order && ret.status === 'refunded' && isTikTok) {
                // Đơn gốc đã bị cron dọn — trước 01/12/2026 nhánh này bỏ qua lặng lẽ, phiếu bán sống mãi
                await daoPhieuTikTokDaHoan(prisma, { orderSn: ret.orderSn, tienHoan: refundAmount, nhan: String(channel.name || channel.id) })
                    .catch((e: any) => console.error(`[Sync Returns] đảo phiếu đơn đã dọn ${ret.orderSn}:`, e?.message || e))
            }

            vuMoi.push({
                don: order?.orderNumber || ret.orderSn,
                // Tin báo đọc bằng tiếng Việt ("Hàng bị ôi thiu, hư thối"), không phải SPOILED_ROTTEN
                lyDo: dichLyDoTraHang(ret.reason || ret.textReason).slice(0, 60),
                daHoan: ret.status === 'refunded',
            })
            synced++
        } catch (itemErr: any) {
            errors.push(`Return ${ret.returnSn}: ${itemErr.message}`)
        }
    }

    /* SOÁT TIỀN HOÀN SHOPEE (01/12/2026): Shopee để phần lớn vụ trả ở ACCEPTED ('approved') dù tiền đã hoàn, và đơn
     * vẫn COMPLETED ⇒ không đường nào đảo phiếu bán. Hỏi số quyết toán cuối của vài đơn mỗi lượt; hoàn TOÀN BỘ thì đảo
     * theo số phiếu (đơn đã dọn cũng được). Chỉ ghi khi bật DAO_PHIEU_HOAN_TIEN — tắt thì in log "SẼ đảo". Hỏng ở đây
     * không được làm hỏng lượt sync. Xem services/daoPhieuDonHoanTien.ts. */
    if (!isTikTok && service instanceof ShopeeService) {
        const svc = service as ShopeeService
        await soatTienHoanShopeeTheoLich(prisma, channel, sn => svc.getEscrowDetail(sn, { nemLoi: true, imLang: true }))
            .then(r => { if (r.xet) console.log(`[Sync Returns] ${channel.name}: soát tiền hoàn ${r.xet} đơn — đảo ${r.daDao}, sẽ đảo (công tắc tắt) ${r.seDao}, lỗi ${r.loi}`) })
            .catch((e: any) => console.error(`[Sync Returns] ${channel.name}: soát tiền hoàn hỏng —`, e?.message || e))
    }

    // Báo sau cùng — thông báo hỏng KHÔNG được làm hỏng lượt sync
    if (vuMoi.length || ketQua.length) {
        await baoThongBaoVuTra(prisma, channel, platformLabel, vuMoi, ketQua)
            .catch((e: any) => console.error(`[Sync Returns] thông báo ${channel.name}:`, e?.message || e))
    }

    return { total: platformReturns.length, synced, skipped, errors }
}
