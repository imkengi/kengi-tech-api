import type { Tool, ToolCtx } from '../lib/mcpTypes'
import { ToolError } from '../lib/mcpTypes'
import { goiNoiBo, goiLay, cauLoi, tenAiLam, HAN_CONG_CU_MS } from '../lib/goiNoiBo'
import {
    CHON_DON, TEN_BUOC, TRAN_PHIEU_MOT_LINK, TT_CHO_XAC_NHAN, buocCua, caHoaThuong, catBot, cauSoCu, chonKenh, donChoXacNhan, dsKenh, dsMa, gioChu, goTienTo, hangCuaDon,
    keDonDeLau, matKetNoi, taoVePhieu, tenSan, timDon, trangThaiSan, type BuocDon,
} from '../lib/banHangAi'
import { getShopeeServiceForChannel, getTikTokServiceForChannel, withTokenRefresh } from './chat'

/* ═══ CÔNG CỤ ĐƠN HÀNG CHO AI (28/12/2026) — xem đơn, xác nhận, huỷ, in phiếu giao ═══════════════════════════════════════
 * Ghi = gọi lại đúng đường web (lib/goiNoiBo). Riêng PUT /:id/status có một cửa hở với Shopee / Lazada: trạng thái không khớp
 * điều kiện thì nó RƠI XUỐNG chỉ-ghi-vào-Kengi (sàn không hay biết) ⇒ công cụ ở đây tự soát trạng thái TRƯỚC, không khớp là
 * từ chối, không bao giờ để rơi xuống đó. Mặc định luôn là xem trước; làm thật phải có lam_that: true. */

const TRAN_XAC_NHAN = 20
const LAM_THAT = { type: 'boolean', description: 'false / bỏ trống = chỉ XEM TRƯỚC, không đổi gì. true = làm thật trên sàn. Luôn xem trước rồi mới làm thật.' }

const CHO_LAY = ['PROCESSED', 'AWAITING_COLLECTION', 'PROCESSING']
const TT_THEO_BUOC: Partial<Record<BuocDon, string[]>> = {
    cho_xac_nhan: caHoaThuong(TT_CHO_XAC_NHAN), cho_lay: caHoaThuong(CHO_LAY), khach_xin_huy: caHoaThuong(['IN_CANCEL']), chua_tra_tien: caHoaThuong(['UNPAID', 'ON_HOLD']),
}

/** Hàng đã rời shop (hoặc đơn đã huỷ) thì hạn giao cho ĐVVC không còn nghĩa — để lại là AI báo "quá hạn" oan */
const HET_HAN_GIAO: BuocDon[] = ['dang_giao', 'da_giao', 'da_huy']
const donGon = (o: any) => ({
    maDon: o.orderNumber, san: tenSan(o.platform), gian: o.channelName || null, buoc: TEN_BUOC[buocCua(o)], trangThaiSan: trangThaiSan(o),
    datLuc: gioChu(o.createdAt), ...(HET_HAN_GIAO.includes(buocCua(o)) ? {} : { hanGiao: gioChu(o.shipByDate) }), tienDon: o.total,
    maVanDon: o.trackingNumber || null, donViVanChuyen: o.shippingCarrier || null,
    ...(o.isInstant ? { hoaToc: true } : {}), ...(o.internalNote ? { ghiChuNoiBo: String(o.internalNote).slice(0, 200) } : {}),
    hang: hangCuaDon(o),
})

/** Vì sao đơn này KHÔNG xác nhận được qua API; null = được */
export function lyDoKhongXacNhan(o: any): string | null {
    const san = String(o.platform || '').toLowerCase(), tt = trangThaiSan(o)
    if (san === 'mii') return 'Đơn Shopee MII do S-Retail xác nhận — trạng thái lấy từ tệp của họ'
    if (san === 'lazada') return 'Kengi chưa xác nhận được đơn Lazada — làm trên Lazada Seller Center'
    if (san !== 'shopee' && san !== 'tiktok') return `Đơn ${tenSan(o.platform)} không xác nhận được qua công cụ này`
    if (tt === 'RETRY_SHIP') return 'Shopee đòi hẹn lấy hàng LẠI (RETRY_SHIP) — làm trên Seller Center'
    const can = san === 'shopee' ? 'READY_TO_SHIP' : 'AWAITING_SHIPMENT'
    if (tt !== can) return `Đơn đang ở bước "${TEN_BUOC[buocCua(o)]}" (${tt || '?'}) — chỉ đơn ${can} mới xác nhận được`
    return null
}

const LY_DO_HUY: Record<string, string> = { het_hang: 'OUT_OF_STOCK', khach_yeu_cau: 'CUSTOMER_REQUEST' }

/** Vì sao đơn này KHÔNG huỷ được qua API; null = được */
export function lyDoKhongHuy(o: any, lyDo: string): string | null {
    const san = String(o.platform || '').toLowerCase(), tt = trangThaiSan(o)
    if (san === 'mii') return 'Đơn Shopee MII do S-Retail quản lý — không huỷ từ đây'
    if (san !== 'shopee' && san !== 'tiktok') return `Kengi chưa huỷ được đơn ${tenSan(o.platform)} — làm trên trang người bán của sàn`
    if (tt === 'IN_CANCEL') return 'Khách đang xin huỷ đơn này — dùng answer_buyer_cancel'
    const duoc = san === 'shopee' ? ['UNPAID', 'READY_TO_SHIP', 'PROCESSED'] : ['UNPAID', 'ON_HOLD', 'AWAITING_SHIPMENT', 'AWAITING_COLLECTION']
    if (!duoc.includes(tt)) return `Đơn đang ở bước "${TEN_BUOC[buocCua(o)]}" (${tt || '?'}) — không huỷ được nữa`
    if (san === 'tiktok' && lyDo !== 'het_hang') return 'TikTok: qua Kengi chỉ huỷ được với lý do hết hàng. Khách muốn huỷ thì để khách tự bấm huỷ trên TikTok'
    return null
}

// ─── Cách giao ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface CachGiao { toiLay: boolean | null; guiBuuCuc: boolean | null; khungGio: { id: string; chu: string }[]; loi?: string }

/** Đọc từ phản hồi get_shipping_parameter của Shopee. info_needed.pickup / dropoff là MẢNG (kể cả rỗng) ⇔ cách đó dùng được. */
export function cachGiaoShopee(r: any): CachGiao {
    const can = r?.info_needed || {}
    // Địa chỉ lấy hàng của shop đứng trước, đúng địa chỉ shipOrder chọn khi không chỉ định ⇒ khungGio[0] là khung sẽ dùng
    const laDiaChiLay = (a: any) => (a?.address_flag || []).includes('pickup_address')
    const khungGio = [...(r?.pickup?.address_list || [])].sort((x, y) => Number(laDiaChiLay(y)) - Number(laDiaChiLay(x))).flatMap((a: any) => (a?.time_slot_list || []).map((k: any) => ({
        id: String(k.pickup_time_id),
        chu: [k.date ? gioChu(Number(k.date) * 1000)?.slice(6) : null, k.time_text || null].filter(Boolean).join(' ') || 'không ghi giờ',
    }))).filter((k: any) => k.id && k.id !== 'undefined')
    return { toiLay: Array.isArray(can.pickup), guiBuuCuc: Array.isArray(can.dropoff), khungGio }
}

async function docCachGiao(ctx: ToolCtx, o: any): Promise<CachGiao> {
    const eid = goTienTo(o.externalOrderId)
    try {
        if (String(o.platform).toLowerCase() === 'shopee') {
            const { shopee, channel } = await getShopeeServiceForChannel(ctx.prisma, o.channelId)
            return cachGiaoShopee(await withTokenRefresh(ctx.prisma, channel, shopee, () => shopee.layThamSoGiao(eid)))
        }
        const { tiktok } = await getTikTokServiceForChannel(ctx.prisma, o.channelId)
        return await tiktok.layCachGiao(eid)
    } catch (e: any) {
        return { toiLay: null, guiBuuCuc: null, khungGio: [], loi: String(e?.message || e).slice(0, 300) }
    }
}

const cachGiaoGon = (c: CachGiao) => c.loi ? { khongDocDuoc: c.loi } : {
    dvvcToiLay: c.toiLay, guiTaiBuuCuc: c.guiBuuCuc,
    ...(c.khungGio.length ? { khungGioLay: c.khungGio.slice(0, 12) } : {}),
}

/** Cách giao sẽ dùng: người gọi chọn, hoặc chỉ có MỘT cách. Có hai cách mà chưa chọn ⇒ không tự quyết. */
export function quyetCachGiao(c: CachGiao, chon: string | undefined): { cach: 'pickup' | 'dropoff' } | { loi: string } {
    if (chon === 'pickup' || chon === 'dropoff') {
        if ((chon === 'pickup' ? c.toiLay : c.guiBuuCuc) === false) return { loi: chon === 'pickup' ? 'Sàn không cho ĐVVC tới lấy với đơn này' : 'Sàn không cho gửi tại bưu cục với đơn này' }
        return { cach: chon }
    }
    if (c.toiLay && c.guiBuuCuc === false) return { cach: 'pickup' }
    if (c.guiBuuCuc && c.toiLay === false) return { cach: 'dropoff' }
    if (c.loi) return { loi: `Chưa đọc được cách giao từ sàn (${c.loi}) — thử lại, hoặc truyền cach_giao` }
    return { loi: 'Đơn này có hai cách giao — phải chọn cach_giao: "pickup" (ĐVVC tới lấy) hoặc "dropoff" (mang ra bưu cục)' }
}

/** Lãi của một đơn, CÙNG con số với ô «Lợi nhuận» trên web (OLaiDon.tsx): sàn chưa chốt số thì lấy lãi dự kiến — phí Shopee đọc lúc đơn đang
 *  giao còn thiếu khoản nên estimatedProfit cao hơn thật. Không kết luận được (thiếu phí / giá vốn mà chưa lỗ) thì để trống, không bịa.
 *  Đơn huỷ / đang hoàn mà sàn chưa trả đồng nào thì không có lãi: số ước tính của nó là của một đơn không còn — AI cộng cả ngày là dư. */
export function laiCuaDon(o: any): Record<string, unknown> {
    const d = o.laiDuKien
    if (buocCua(o) === 'da_huy' && !o.netRevenue && !o.donHoanTra) return { giaVon: null, lai: null, daHuy: true }
    if ((o.estimatedProfit == null || o.uuTienDuKien) && d && (d.lo || d.soSkuLo > 0 || (d.phi != null && !d.thieuGiaVon))) {
        return { giaVon: d.giaVon, lai: d.lai, uocTinh: true, ...(d.thieuGiaVon ? { thieuGiaVon: true } : {}), ...(d.phi == null ? { chuaBietPhi: true } : {}), ...(d.soSkuLo > 0 ? { soMaBanLo: d.soSkuLo } : {}) }
    }
    return { giaVon: o.estimatedCost ?? null, lai: o.estimatedProfit ?? null, ...(o.profitIsEstimate ? { uocTinh: true } : {}), ...(o.profitMissingCost ? { thieuGiaVon: true } : {}) }
}

/** Sàn mà cửa hàng này chưa từng xác nhận được đơn nào qua Kengi (chưa có dòng nhật ký): lượt đầu chỉ làm MỘT đơn */
const chuaTungXacNhan = async (ctx: ToolCtx, san: string): Promise<boolean> =>
    !(await ctx.prisma.auditLog.findFirst({ where: { action: san === 'shopee' ? 'shopee_rts' : 'tiktok_rts' }, select: { id: true } }))

const CACH_SOAT_DON_DAU = 'gọi sync_channel_orders cho gian đó (mã vận đơn về theo lần đồng bộ) rồi get_order: sang bước "đã xác nhận" và có mã vận đơn là đúng, khi đó gọi lại với các đơn còn lại, và nhờ chủ shop ngó đơn đó trên trang người bán'

// ─── Công cụ ────────────────────────────────────────────────────────────────────────────────────────────────────────

export const BAN_HANG_DON_TOOLS: Tool[] = [
    {
        name: 'list_orders_to_ship',
        description: 'Đơn sàn đang chờ shop làm: chờ xác nhận, đã xác nhận chờ đóng gói / ĐVVC lấy, khách xin huỷ. Kèm hạn giao, hàng trong đơn, tồn kho, đã đóng gói quay video chưa. Đơn gấp nhất đứng đầu.',
        inputSchema: {
            type: 'object',
            properties: {
                buoc: { type: 'string', enum: ['cho_xac_nhan', 'cho_lay', 'khach_xin_huy', 'chua_tra_tien'], description: 'Chỉ xem một bước. Bỏ trống = ba bước đầu.' },
                kenh: { type: 'string', description: 'Tên / id gian. Bỏ trống = mọi gian.' },
                limit: { type: 'number', description: 'Số đơn liệt kê, mặc định 40, tối đa 100' },
            },
        },
        run: async (a, ctx) => {
            const buoc: BuocDon[] = a?.buoc ? [a.buoc] : ['cho_xac_nhan', 'cho_lay', 'khach_xin_huy']
            if (buoc.some(b => !TT_THEO_BUOC[b])) throw new ToolError(`buoc phải là một trong: ${Object.keys(TT_THEO_BUOC).join(', ')}`)
            const kenh = a?.kenh ? await chonKenh(ctx.prisma, a.kenh) : null
            const dsK = kenh ? [kenh] : await dsKenh(ctx.prisma), soCu = cauSoCu(dsK)
            // Gian mất kết nối: trạng thái đứng im từ hôm đó, hạn giao cũ nhất nên chiếm hết đầu bảng — tách riêng, hỏi đích danh gian đó mới liệt kê
            const mat = kenh ? [] : dsK.filter(k => matKetNoi(k))
            const limit = Math.min(Math.max(1, Number(a?.limit) || 40), 100)
            const tt = buoc.flatMap(b => TT_THEO_BUOC[b]!)
            // Ba tháng gần đây: đơn cũ hơn còn "chờ" là trạng thái chết, không ai làm gì được nữa
            const nen = { status: { in: tt }, createdAt: { gte: new Date(Date.now() - 90 * 86400_000) }, ...(kenh ? { channelId: kenh.id } : {}) }
            const nhom: any[] = await ctx.prisma.onlineOrder.groupBy({ by: ['channelId', 'channelName', 'platform', 'status', 'externalStatus'], where: nen, _count: { _all: true } })
            // Đơn không có hạn giao xếp cuối bảng nên dễ bị cắt mất ⇒ đơn để lâu chưa ai xác nhận kê riêng ở đầu kết quả
            const deLau = buoc.includes('cho_xac_nhan') ? (await donChoXacNhan(ctx.prisma, dsK)).deLau.filter(o => !kenh || o.channelId === kenh.id) : []
            const ds: any[] = await ctx.prisma.onlineOrder.findMany({
                where: { ...nen, ...(mat.length ? { OR: [{ channelId: null }, { channelId: { notIn: mat.map(k => k.id) } }] } : {}) },
                select: CHON_DON, orderBy: [{ shipByDate: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }], take: limit,
            })
            const vd = ds.map(o => String(o.trackingNumber || '').toUpperCase()).filter(Boolean)
            const goi: any[] = vd.length ? await ctx.prisma.packingLog.findMany({ where: { orderCode: { in: vd } }, select: { orderCode: true, createdAt: true, userName: true } }) : []
            const daGoi = new Map(goi.map(g => [String(g.orderCode).toUpperCase(), g]))
            const bayGio = Date.now()
            const dem: Record<string, Record<string, number>> = {}
            for (const n of nhom) {
                const k = `${n.channelName || n.channelId || 'không rõ gian'} (${tenSan(n.platform)})`
                const b = TEN_BUOC[buocCua(n)]
                ;(dem[k] ||= {})[b] = (dem[k]![b] || 0) + n._count._all
            }
            const demDon = (ds: any[]) => ds.reduce((s, n) => s + n._count._all, 0), laMat = (n: any) => mat.some(k => k.id === n.channelId)
            const tong = demDon(nhom.filter(n => !laMat(n))), dungIm = demDon(nhom.filter(laMat))
            return {
                ...(soCu ? { canhBaoSoLieu: soCu } : {}), ...(deLau.length ? { chuaXacNhanDaLau: keDonDeLau(deLau) } : {}), ...catBot(tong, ds.length, 'đơn (gấp nhất đứng đầu)'),
                tongDon: tong, ...(dungIm ? { donGianMatKetNoi: `${dungIm} đơn của ${mat.map(k => `«${k.name}»`).join(', ')} không liệt kê: trạng thái đứng im từ lúc mất kết nối, có thể đã giao hoặc đã huỷ — xem trên trang của sàn` } : {}), demTheoGian: dem,
                don: ds.map(o => {
                    const han = o.shipByDate ? new Date(o.shipByDate).getTime() : null
                    const g = daGoi.get(String(o.trackingNumber || '').toUpperCase())
                    return {
                        ...donGon(o),
                        ...(han && han < bayGio ? { quaHan: `${Math.round((bayGio - han) / 3600_000)} giờ` } : {}),
                        ...(g ? { daDongGoi: `${gioChu(g.createdAt)} — ${g.userName || '?'}` } : {}),
                        ...(lyDoKhongXacNhan(o) && buocCua(o) === 'cho_xac_nhan' ? { ghiChu: lyDoKhongXacNhan(o) } : {}),
                    }
                }),
                luuY: 'TikTok và Lazada chưa có hạn giao trong Kengi (hanGiao trống) — đừng tự đoán. Số liệu theo lần đồng bộ gần nhất; muốn mới hơn thì gọi sync_channel_orders.',
            }
        },
    },
    {
        name: 'get_order',
        description: 'Chi tiết MỘT đơn sàn: hàng, bước đang ở, phí sàn, tiền sàn trả, phiếu bán trong Kengi, đã đóng gói chưa, các vụ trả của đơn. Không kèm số điện thoại / địa chỉ khách.',
        inputSchema: { type: 'object', properties: { don: { type: 'string', description: 'Mã đơn / mã vận đơn' } }, required: ['don'] },
        run: async (a, ctx) => {
            const { don, trungNhieu } = await timDon(ctx.prisma, dsMa(a?.don, 1))
            const o = don[0]
            if (!o) throw new ToolError(trungNhieu.length ? `Mã này trúng nhiều đơn: ${trungNhieu[0]}` : `Không thấy đơn "${a?.don}". Đơn mới thì gọi sync_channel_orders trước; đơn cũ quá 18 ngày Kengi đã dọn, xem ở Giao dịch`)
            const tien = await ctx.prisma.onlineOrder.findUnique({ where: { id: o.id }, select: { subtotal: true, shippingFee: true, discount: true, platformFee: true, netRevenue: true, note: true } })
            const phieu = await ctx.prisma.transaction.findFirst({ where: { receiptNumber: `ONLINE-${o.orderNumber}` }, select: { receiptNumber: true, status: true, transactionDate: true, createdAt: true } })
            const tra: any[] = await ctx.prisma.returnOrder.findMany({
                where: { originalInvoice: { in: [o.orderNumber, o.externalOrderId, goTienTo(o.externalOrderId)].filter(Boolean) } },
                select: { code: true, status: true, reason: true, totalRefund: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 10,
            })
            const goi: any[] = o.trackingNumber ? await ctx.prisma.packingLog.findMany({
                where: { orderCode: { equals: o.trackingNumber, mode: 'insensitive' } }, select: { createdAt: true, userName: true }, orderBy: { createdAt: 'asc' }, take: 5,
            }) : []
            const gian = (await dsKenh(ctx.prisma)).find(k => k.id === o.channelId)
            return {
                ...(gian && matKetNoi(gian) ? { canhBaoSoLieu: `Gian «${gian.name}» mất kết nối: trạng thái đơn này đứng im từ ${gioChu(gian.dongBoCuoi) || 'lúc đó'}, có thể đã giao hoặc đã huỷ — xem trên trang của sàn` } : {}),
                ...donGon(o),
                tien: {
                    tienHang: tien?.subtotal ?? null, giamGia: tien?.discount ?? null, phiShip: tien?.shippingFee ?? null,
                    // 0 = sàn chưa báo, không phải phí bằng 0
                    phiSan: tien?.platformFee || null, sanTra: tien?.netRevenue || null,
                    ...(tien?.netRevenue || buocCua(o) === 'da_huy' ? {} : { ghiChu: 'Sàn chưa quyết toán đơn này — lãi ước tính xem order_profit' }),
                },
                ...(tien?.note ? { khachDan: String(tien.note).slice(0, 300) } : {}),
                phieuBan: phieu ? { so: phieu.receiptNumber, trangThai: phieu.status, ngay: gioChu(phieu.transactionDate || phieu.createdAt) } : 'chưa có — đơn xác nhận rồi thì lần đồng bộ sau (máy tự chạy) Kengi mới lập phiếu và trừ kho',
                dongGoi: goi.length ? goi.map(g => `${gioChu(g.createdAt)} — ${g.userName || '?'}`) : 'sổ chưa có lần quét đóng gói nào — video thì xem find_packing_videos',
                vuTra: tra.map(p => ({ phieu: p.code, trangThai: p.status, lyDo: String(p.reason || '').slice(0, 160), soTien: p.totalRefund || null, luc: gioChu(p.createdAt) })),
            }
        },
    },
    {
        name: 'sync_channel_orders',
        description: 'Kéo đơn mới, trạng thái đơn và danh mục sản phẩm (giá, tồn, SKU đang để trên sàn) của MỘT gian về Kengi — đúng nút «Đồng bộ» trên web, nên đơn đã xác nhận / đã giao mà chưa có phiếu bán thì Kengi lập phiếu và TRỪ KHO luôn (converted). Kengi vốn tự kéo định kỳ — chỉ gọi khi cần số mới ngay. Có thể mất 1–3 phút.',
        write: true,
        inputSchema: { type: 'object', properties: { kenh: { type: 'string', description: 'Tên / id gian' } }, required: ['kenh'] },
        run: async (a, ctx) => {
            const k = await chonKenh(ctx.prisma, a?.kenh)
            const batDau = new Date()
            const d = await goiLay(ctx, 'POST', `/api/online-orders/channels/${encodeURIComponent(k.id)}/sync`, { body: {}, hanMs: HAN_CONG_CU_MS })
            let vuaTru: string[] = []
            if (Number(d?.converted) > 0) {
                const phieu: any[] = await ctx.prisma.transaction.findMany({ where: { receiptNumber: { startsWith: 'ONLINE-' }, createdAt: { gte: batDau } }, select: { receiptNumber: true }, take: 500 })
                const cua: any[] = await ctx.prisma.onlineOrder.findMany({ where: { channelId: k.id, orderNumber: { in: phieu.map(p => String(p.receiptNumber).slice(7)) } }, select: { orderNumber: true } })
                vuaTru = cua.map(o => o.orderNumber)
            }
            return { gian: k.name, san: tenSan(k.platform), ketQua: d, ...(vuaTru.length ? { ...catBot(vuaTru.length, 50, 'đơn vừa lập phiếu'), vuaLapPhieuTruKho: vuaTru.slice(0, 50) } : {}) }
        },
    },
    {
        name: 'confirm_orders',
        description: `Xác nhận đơn Shopee / TikTok (Chuẩn bị hàng → sàn cấp mã vận đơn). Tối đa ${TRAN_XAC_NHAN} đơn một lần. Gọi lần đầu KHÔNG có lam_that để xem hàng, tồn kho và cách giao; sau đó gọi lại với cach_giao + lam_that: true. Đơn không đúng bước thì bị bỏ qua kèm lý do. Lần ĐẦU TIÊN cửa hàng xác nhận đơn của một sàn qua Kengi, máy chỉ làm một đơn: soát đơn đó bằng get_order rồi gọi lại cho phần còn lại.`,
        write: true,
        inputSchema: {
            type: 'object',
            properties: {
                don: { type: 'array', items: { type: 'string' }, description: 'Mã đơn (SPE-…, TIK-…, mã của sàn đều được)' },
                cach_giao: { type: 'string', enum: ['pickup', 'dropoff'], description: 'pickup = ĐVVC tới lấy, dropoff = mang ra bưu cục. Bắt buộc khi sàn cho cả hai — hỏi chủ shop, đừng tự chọn.' },
                khung_gio: { type: 'string', description: 'id khung giờ lấy hàng (Shopee, từ lần xem trước). Bỏ trống = khung sớm nhất. Chỉ dùng khi xác nhận MỘT đơn.' },
                lam_that: LAM_THAT,
            },
            required: ['don'],
        },
        run: async (a, ctx) => {
            const ma = dsMa(a?.don, TRAN_XAC_NHAN)
            const that = a?.lam_that === true
            if (a?.cach_giao !== undefined && a.cach_giao !== 'pickup' && a.cach_giao !== 'dropoff') throw new ToolError('cach_giao phải là "pickup" hoặc "dropoff"')
            if (a?.khung_gio && ma.length > 1) throw new ToolError('khung_gio chỉ dùng khi xác nhận một đơn')
            const { don, khongThay, trungNhieu } = await timDon(ctx.prisma, ma)
            const lanDau: Record<string, boolean> = {}, donDau: Record<string, any> = {}
            const ketQua: any[] = [], batDau = Date.now()
            for (const o of don) {
                const san = String(o.platform || '').toLowerCase()
                // Một đơn có thể chờ sàn tới 90 giây: hết giờ của lượt gọi thì dừng ở ranh giới giữa hai đơn, nói rõ đơn nào chưa đụng tới
                if (Date.now() - batDau > HAN_CONG_CU_MS - 95_000) { ketQua.push({ maDon: o.orderNumber, ketQua: 'chưa làm', lyDo: 'Sàn trả lời chậm, lượt này hết giờ — gọi lại với các đơn còn lại' }); continue }
                const chan = lyDoKhongXacNhan(o)
                if (chan) { ketQua.push({ maDon: o.orderNumber, ketQua: 'bỏ qua', lyDo: chan }); continue }
                lanDau[san] ??= await chuaTungXacNhan(ctx, san)
                const cg = await docCachGiao(ctx, o)
                if (!that) {
                    ketQua.push({ ...donGon(o), cachGiao: cachGiaoGon(cg) })
                    continue
                }
                const q = quyetCachGiao(cg, a?.cach_giao)
                if ('loi' in q) { ketQua.push({ maDon: o.orderNumber, ketQua: 'chưa làm', lyDo: q.loi, cachGiao: cachGiaoGon(cg) }); continue }
                /* LẦN ĐẦU: tới 28/12/2026 chưa ai xác nhận đơn thật qua Kengi. Sàn nào cửa hàng chưa từng xác nhận được đơn nào thì lượt đầu chỉ
                 * làm MỘT đơn, soát đúng rồi mới làm loạt — sai thì chỉ sai một đơn. */
                const dau = donDau[san]
                if (lanDau[san] && dau) {
                    ketQua.push({
                        maDon: o.orderNumber, ketQua: 'chưa làm',
                        lyDo: `Lần đầu xác nhận đơn ${tenSan(san)} qua Kengi nên máy chỉ làm một đơn (${dau.maDon}: ${dau.ketQua}) — ${dau.ketQua === 'đã xác nhận' ? CACH_SOAT_DON_DAU : 'xử lý xong lỗi của đơn đó rồi gọi lại'}`,
                    })
                    continue
                }
                donDau[san] = { maDon: o.orderNumber, ketQua: 'chưa rõ' }
                try {
                    const kq = await goiNoiBo(ctx, 'PUT', `/api/online-orders/${encodeURIComponent(o.id)}/status`, {
                        body: { status: 'PROCESSED', cachGiao: q.cach, ...(a?.khung_gio ? { khungGioLay: String(a.khung_gio) } : {}) }, hanMs: 90_000,
                    })
                    if (!kq.ok) { donDau[san].ketQua = 'hỏng'; ketQua.push({ maDon: o.orderNumber, ketQua: 'hỏng', lyDo: cauLoi(kq) }); continue }
                    const m = kq.body?.data || {}
                    donDau[san].ketQua = 'đã xác nhận'
                    const khung = q.cach !== 'pickup' ? undefined : a?.khung_gio ? cg.khungGio.find(k => k.id === String(a.khung_gio)) : cg.khungGio[0]
                    ketQua.push({
                        maDon: o.orderNumber, ketQua: 'đã xác nhận', cachGiao: q.cach === 'pickup' ? 'ĐVVC tới lấy' : 'mang ra bưu cục', ...(khung ? { khungGioLay: khung.chu } : {}),
                        trangThai: m.externalStatus || m.status || null, maVanDon: m.trackingNumber || 'sàn chưa cấp — vài phút nữa sync_channel_orders gian này rồi xem lại',
                    })
                } catch (e: any) {
                    ketQua.push({ maDon: o.orderNumber, ketQua: 'chưa rõ', lyDo: String(e?.message || e).slice(0, 300) })
                }
            }
            const daLam = ketQua.filter(k => k.ketQua === 'đã xác nhận').length
            const moi = Object.keys(lanDau).filter(s => lanDau[s])
            return {
                cheDo: that ? `LÀM THẬT — xác nhận xong ${daLam}/${ma.length} đơn` : 'XEM TRƯỚC — chưa đổi gì. Gọi lại với lam_that: true để làm',
                ...(!that && moi.length ? { lanDau: `Cửa hàng chưa từng xác nhận đơn ${moi.map(tenSan).join(', ')} qua Kengi: lượt lam_that đầu tiên máy chỉ làm MỘT đơn mỗi sàn. Xong thì ${CACH_SOAT_DON_DAU}.` } : {}),
                don: ketQua, ...(khongThay.length ? { khongThay } : {}), ...(trungNhieu.length ? { maTrungNhieuDon: trungNhieu } : {}),
                ...(that && daLam ? { tiepTheo: 'In phiếu: get_shipping_labels. Người đóng gói quét mã ở trạm có quay video.' } : {}),
            }
        },
    },
    {
        name: 'cancel_order',
        description: 'Shop huỷ MỘT đơn Shopee / TikTok. Huỷ là không lấy lại được và bị sàn tính vào tỉ lệ huỷ của shop — chỉ làm khi chủ shop đã đồng ý với đúng đơn đó. Xem trước rồi mới lam_that.',
        write: true, nguyHiem: true,
        inputSchema: {
            type: 'object',
            properties: {
                don: { type: 'string', description: 'Mã đơn' },
                ly_do: { type: 'string', enum: Object.keys(LY_DO_HUY), description: 'het_hang | khach_yeu_cau (Shopee)' },
                lam_that: LAM_THAT,
            },
            required: ['don', 'ly_do'],
        },
        run: async (a, ctx) => {
            const lyDo = String(a?.ly_do || '')
            if (!LY_DO_HUY[lyDo]) throw new ToolError(`ly_do phải là một trong: ${Object.keys(LY_DO_HUY).join(', ')}`)
            const { don, trungNhieu } = await timDon(ctx.prisma, dsMa(a?.don, 1))
            if (!don.length) throw new ToolError(trungNhieu.length ? `Mã trúng nhiều đơn: ${trungNhieu[0]}` : `Không thấy đơn "${a.don}"`)
            const o = don[0]
            const chan = lyDoKhongHuy(o, lyDo)
            if (chan) throw new ToolError(chan)
            if (a?.lam_that !== true) return { cheDo: 'XEM TRƯỚC — chưa huỷ', don: donGon(o), lyDo, canhBao: 'Huỷ rồi không khôi phục được, và tính vào tỉ lệ huỷ đơn của shop trên sàn.' }
            const m = await goiLay(ctx, 'PUT', `/api/online-orders/${encodeURIComponent(o.id)}/status`, { body: { status: 'CANCELLED', cancelReason: LY_DO_HUY[lyDo] }, hanMs: 90_000 })
            return { daGuiHuy: true, maDon: o.orderNumber, trangThai: m?.externalStatus || m?.status || null }
        },
    },
    {
        name: 'answer_buyer_cancel',
        description: 'Trả lời yêu cầu HUỶ ĐƠN của khách (chỉ Shopee, đơn đang IN_CANCEL): đồng ý cho huỷ, hoặc từ chối để giao tiếp.',
        write: true, nguyHiem: true,
        inputSchema: {
            type: 'object',
            properties: { don: { type: 'string', description: 'Mã đơn' }, dong_y: { type: 'boolean', description: 'true = cho huỷ, false = từ chối huỷ, giao tiếp' }, lam_that: LAM_THAT },
            required: ['don', 'dong_y'],
        },
        run: async (a, ctx) => {
            if (typeof a?.dong_y !== 'boolean') throw new ToolError('dong_y phải là true hoặc false')
            const { don } = await timDon(ctx.prisma, dsMa(a?.don, 1))
            const o = don[0]
            if (!o) throw new ToolError(`Không thấy đúng một đơn "${a.don}"`)
            if (String(o.platform).toLowerCase() !== 'shopee') throw new ToolError(`Đơn ${tenSan(o.platform)}: trả lời yêu cầu huỷ trên trang người bán của sàn`)
            if (buocCua(o) !== 'khach_xin_huy') throw new ToolError(`Đơn không có yêu cầu huỷ đang chờ (đang ở bước "${TEN_BUOC[buocCua(o)]}")`)
            if (a?.lam_that !== true) return { cheDo: 'XEM TRƯỚC — chưa trả lời khách', seLam: a.dong_y ? 'đồng ý cho huỷ' : 'từ chối huỷ, giao tiếp', don: donGon(o) }
            const m = await goiLay(ctx, 'POST', `/api/online-orders/${encodeURIComponent(o.id)}/handle-cancellation`, { body: { operation: a.dong_y ? 'ACCEPT' : 'REJECT' }, hanMs: 90_000 })
            // Route trả nguyên đơn (có số điện thoại, địa chỉ khách) ⇒ chỉ lấy trạng thái
            return { daTraLoi: a.dong_y ? 'đồng ý cho huỷ' : 'từ chối huỷ', maDon: o.orderNumber, trangThai: m?.externalStatus || m?.status || null }
        },
    },
    {
        name: 'get_shipping_labels',
        description: `Tạo LINK mở ra phiếu giao (PDF gộp) của nhiều đơn Shopee / TikTok để người in. Tối đa ${TRAN_PHIEU_MOT_LINK} đơn một link, sống 30 phút. Chỉ đơn đã xác nhận mới có phiếu. Đưa link cho người in — phiếu có tên và địa chỉ khách, đừng gửi ra ngoài shop.`,
        inputSchema: { type: 'object', properties: { don: { type: 'array', items: { type: 'string' }, description: 'Mã đơn / mã vận đơn' } }, required: ['don'] },
        run: async (a, ctx) => {
            if (!ctx.phien || !ctx.gocApi) throw new ToolError('Công cụ này chỉ chạy qua cửa MCP bán hàng')
            const { don, khongThay, trungNhieu } = await timDon(ctx.prisma, dsMa(a?.don, TRAN_PHIEU_MOT_LINK))
            const duoc: any[] = [], boQua: any[] = []
            for (const o of don) {
                const san = String(o.platform).toLowerCase(), b = buocCua(o)
                const lyDo = san !== 'shopee' && san !== 'tiktok' ? `${tenSan(o.platform)}: in trên trang của sàn`
                    : b === 'cho_xac_nhan' ? 'chưa xác nhận đơn — gọi confirm_orders trước'
                        : b !== 'cho_lay' && b !== 'dang_giao' ? `đơn đang ở bước "${TEN_BUOC[b]}" — không còn phiếu` : null
                if (lyDo) boQua.push({ maDon: o.orderNumber, lyDo }); else duoc.push(o)
            }
            if (!duoc.length) throw new ToolError(`Không đơn nào có phiếu giao: ${[...boQua.map(b => `${b.maDon}: ${b.lyDo}`), ...khongThay.map(k => `${k}: không thấy`), ...trungNhieu].join('; ').slice(0, 900)}`)
            const { ma, het } = await taoVePhieu(ctx.prisma, { user: ctx.phien.user, nguoiLam: tenAiLam(ctx), ip: ctx.phien.ip }, duoc.map(o => o.orderNumber))
            return {
                link: `${ctx.gocApi}/api/mcp/ban-hang/phieu-giao?t=${ma}`, songDen: gioChu(het), soDon: duoc.length, don: duoc.map(o => o.orderNumber),
                ...(boQua.length ? { boQua } : {}), ...(khongThay.length ? { khongThay } : {}), ...(trungNhieu.length ? { maTrungNhieuDon: trungNhieu } : {}),
                luuY: 'Mở link thì Kengi mới xin phiếu từ sàn: khoảng 2–15 giây mỗi đơn Shopee.',
            }
        },
    },
    {
        name: 'packing_list',
        description: 'Tổng hợp hàng đã giao cho ĐVVC trong một ngày: mỗi mặt hàng kho bao nhiêu cái, bao nhiêu đơn (mã con quy về mã mẹ, combo đã bung).',
        inputSchema: {
            type: 'object',
            properties: {
                ngay: { type: 'string', description: 'YYYY-MM-DD, mặc định hôm nay' },
                kenh: { type: 'string', description: 'Tên / id gian. Bỏ trống = mọi gian' },
            },
        },
        run: async (a, ctx) => {
            const k = a?.kenh ? await chonKenh(ctx.prisma, a.kenh) : null
            const d = await goiLay(ctx, 'GET', '/api/online-orders/packing-list', { query: { ngay: a?.ngay, channelId: k?.id } })
            const hang = (d?.items || []).map((i: any) => ({ sku: i.sku, ten: i.ten, soLuong: i.soLuong, soDon: i.soDon, tonKho: i.tonKho, ...(i.chuaLienKet ? { chuaNoiKho: true } : {}) }))
            return {
                ...catBot(hang.length, 150, 'mặt hàng'),
                ngay: d?.ngay, gian: k?.name || 'mọi gian', soDon: d?.soDon, soMatHang: d?.soMaHang, tongSoLuong: d?.tongSoLuong,
                canhBao: d?.canhBao, hang: hang.slice(0, 150),
            }
        },
    },
    {
        name: 'order_profit',
        description: 'Lãi / lỗ từng đơn sàn: tiền sàn trả thật (hoặc ước tính khi chưa quyết toán) trừ giá vốn. Lọc theo mã đơn, gian, khoảng ngày đặt, hoặc chỉ đơn lãi thấp.',
        inputSchema: {
            type: 'object',
            properties: {
                tim: { type: 'string', description: 'Mã đơn / mã vận đơn / tên khách' },
                kenh: { type: 'string', description: 'Tên / id gian' },
                tu_ngay: { type: 'string', description: 'YYYY-MM-DD' }, den_ngay: { type: 'string', description: 'YYYY-MM-DD' },
                chi_lai_thap: { type: 'boolean', description: 'true = chỉ đơn Kengi đánh dấu lãi thấp / lỗ' },
                limit: { type: 'number', description: 'Mặc định 30, tối đa 100' },
            },
        },
        run: async (a, ctx) => {
            const k = a?.kenh ? await chonKenh(ctx.prisma, a.kenh) : null
            const limit = Math.min(Math.max(1, Number(a?.limit) || 30), 100)
            const d = await goiLay(ctx, 'GET', '/api/online-orders', {
                query: { search: a?.tim, channelId: k?.id, startDate: a?.tu_ngay, endDate: a?.den_ngay, loiNhuanThap: a?.chi_lai_thap === true ? 'true' : undefined, page: 1, pageSize: limit },
            })
            const items: any[] = d?.items || []
            const coLai = items.some(o => o.estimatedProfit !== undefined || o.laiDuKien !== undefined)
            return {
                ...catBot(Number(d?.total) || 0, items.length, 'đơn'),
                tongDonKhop: d?.total,
                don: items.map(o => ({
                    maDon: o.orderNumber, san: tenSan(o.platform), gian: o.channelName, datLuc: gioChu(o.createdAt), trangThai: o.externalStatus || o.status,
                    // 0 mà không phải đơn hoàn = sàn chưa báo tiền, không phải sàn trả 0đ
                    tienDon: o.total, sanTra: o.netRevenue || (o.donHoanTra ? 0 : null), ...laiCuaDon(o), ...(o.donHoanTra ? { hoanTra: true } : {}),
                })),
                luuY: coLai || !items.length
                    ? 'uocTinh = sàn chưa quyết toán, phí tính theo mức đã đo. thieuGiaVon / chuaBietPhi = lãi đang CAO hơn thật. lai: null = chưa đủ số để tính; daHuy = đơn huỷ / đang hoàn, không có lãi.'
                    : 'Tài khoản này không được xem lãi / giá vốn.',
            }
        },
    },
    {
        name: 'sync_channel_fees',
        description: 'Lấy lại phí sàn / tiền thực nhận của các đơn đã quyết toán trong N ngày qua cho MỘT gian, để tính lãi đúng. Có thể mất vài phút.',
        write: true,
        inputSchema: { type: 'object', properties: { kenh: { type: 'string', description: 'Tên / id gian' }, so_ngay: { type: 'number', description: '1–90, mặc định 30' } }, required: ['kenh'] },
        run: async (a, ctx) => {
            const k = await chonKenh(ctx.prisma, a?.kenh, { san: ['shopee', 'tiktok', 'lazada'] })
            const days = Math.min(Math.max(1, Math.round(Number(a?.so_ngay) || 30)), 90)
            return { gian: k.name, soNgay: days, ketQua: await goiLay(ctx, 'POST', `/api/online-orders/channels/${encodeURIComponent(k.id)}/sync-fees`, { body: { days }, hanMs: HAN_CONG_CU_MS }) }
        },
    },
    {
        name: 'list_channels',
        description: 'GỌI ĐẦU TIÊN: các gian bán hàng của cửa hàng (tên, id, sàn, còn kết nối không, đồng bộ lần cuối). Tên gian ở đây dùng cho tham số kenh của mọi công cụ khác.',
        inputSchema: { type: 'object', properties: {} },
        run: async (_a, ctx) => ({
            gian: (await dsKenh(ctx.prisma)).map(k => ({
                id: k.id, ten: k.name, san: tenSan(k.platform), daKetNoi: k.platform === 'mii' ? 'theo tệp S-Retail' : !matKetNoi(k),
                ...(k.coToken && matKetNoi(k) ? { canhBao: `Mất kết nối từ ${gioChu(k.tokenHetHan)} — chủ shop phải kết nối lại ở Đơn hàng online → Kênh bán hàng` } : {}),
                dongBoCuoi: gioChu(k.dongBoCuoi),
            })),
        }),
    },
]
