/**
 * THẺ KHO XUẤT CỦA ĐƠN SÀN — MỘT khuôn cho mọi đường trừ kho đơn sàn (05/12/2026).
 *
 * Trạm quay (services/daoPhieuDonHoanTien.congKhoKhiHangVeNguyenVen) và đường đảo theo tiền cộng lại kho THEO THẺ KHO:
 * phần còn âm của các dòng `referenceId = ONLINE-<mã đơn>`. Đường trừ nào không ghi thẻ thì đơn đó được cộng 0 mà cờ
 * stockDeducted vẫn bị nhả = mất tồn; thẻ kho thiếu dòng xuất thì đối chiếu kiểm kho lệch mà không giải thích được.
 * Tới ngày này PUT /online-orders/:id/status trừ kho KHÔNG ghi thẻ. Đo prod 05/12/2026 (chỉ đọc) thì đường đó gần như
 * không ai dùng (nhật ký 'status_change' cả đời một dòng); đơn mang cờ đã trừ mà thiếu thẻ xuất đều do LẬP PHIẾU hỏng
 * giữa chừng lúc CSDL nghẽn (P2024/P1001): orderSync giành cờ → trừ tồn → ghi thẻ là các câu rời, không chung giao dịch,
 * và phiếu đã có thì không bao giờ thử trừ lại. Hỏng ở lệnh trừ (product.update) thì tồn CHƯA trừ mà cờ đã bật; hỏng ở
 * thẻ thì tồn đã trừ mà thiếu thẻ — services/daoPhieuDonHoanTien.daoDonSanDaHoanTien để cách cũ cho cả hai ca.
 *
 * Khuôn thẻ — giữ y hệt, trạm quay / lib/hangHoanHu / đối chiếu kiểm kho đọc theo nó:
 *   type 'out' · quantity ÂM · reason 'Bán hàng online' · referenceId 'ONLINE-<mã đơn>' · referenceType 'sale' ·
 *   transactionDate = ngày đặt đơn trên sàn (OnlineOrder.createdAt).
 * Dùng ở services/orderSync (lập phiếu) và truKhoDoiTrangThaiTay bên dưới (PUT status). Đơn Shopee MII có phiếu riêng
 * (services/miiShopee). Bộ kiểm: scripts/check-don-hoan-tien.ts mục [17].
 */
import { adjustSellableStock } from './warehouseHelper'

type ChinhKho = typeof adjustSellableStock

export const LY_DO_BAN_ONLINE = 'Bán hàng online'
export const soPhieuDonSan = (maDon: string) => `ONLINE-${maDon}`

export interface DongTheXuat {
    maDon: string
    san?: string | null
    productId: string
    productName: string
    productSku: string
    /** số lượng DƯƠNG đã trừ khỏi tồn — thẻ ghi số âm */
    soLuong: number
    userId: string | null
    userName: string
    ngay?: Date | null
    /** nối vào ghi chú sau "Đơn <mã> (<sàn>)" — để thẻ nói đường nào đã trừ */
    ghiThem?: string
}

export function theKhoXuatDonSan(d: DongTheXuat) {
    return {
        type: 'out',
        productId: d.productId,
        productName: d.productName,
        productSku: d.productSku,
        quantity: -d.soLuong,
        reason: LY_DO_BAN_ONLINE,
        note: `Đơn ${d.maDon} (${d.san || 'Shopee'})${d.ghiThem ? ` — ${d.ghiThem}` : ''}`,
        referenceId: soPhieuDonSan(d.maDon),
        referenceType: 'sale',
        userId: d.userId,
        userName: d.userName,
        transactionDate: d.ngay,
    }
}

export const GHI_THEM_DOI_TAY = 'đổi trạng thái tay'

export interface DonTruKhoTay {
    id: string
    orderNumber: string
    platform?: string | null
    createdAt?: Date | null
    items?: Array<{ productId?: string | null; sku?: string | null; productName?: string | null; quantity?: number | null }> | null
}

export interface KetQuaTruKhoTay {
    /** số dòng đã trừ tồn + ghi thẻ xuất trong lần gọi này; 0 = không trừ gì */
    soDong: number
    /** dòng không khớp được hàng kho — không trừ, không thẻ */
    boQua: string[]
    /** vì sao không trừ (soDong = 0) */
    lyDo?: string
}

/**
 * PUT /online-orders/:id/status đổi tay sang trạng thái đã xác nhận ⇒ trừ kho đơn sàn.
 *
 * Giành cờ stockDeducted + trừ tồn + ghi thẻ kho xuất trong MỘT giao dịch: hỏng giữa chừng thì lùi cả ba, cờ còn false
 * ⇒ lượt lập phiếu (orderSync) trừ lại sau. Bản cũ (trong route, tới 05/12/2026) giành cờ TRƯỚC rồi trừ ngoài giao dịch,
 * không ghi thẻ: hỏng giữa chừng là trừ thiếu mà cờ đã bật, trạm quay gặp đơn đó cộng 0.
 *
 * Khớp hàng GIỮ luật cũ của đường này: OnlineOrderItem.productId, không có thì SKU khớp chặt; số lượng sàn thô — không quy
 * đổi, không bung combo (lệch đã biết với đường lập phiếu, xem GET /admin/do-ton-don-san). Thẻ ghi ĐÚNG số đã trừ nên
 * trạm quay cộng lại đúng số đó. Không dòng nào khớp ⇒ KHÔNG giành cờ: giành mà không trừ thì lượt lập phiếu thấy cờ bật
 * và bỏ trừ vĩnh viễn, còn lần đảo sau lại cộng theo dòng hàng ⇒ tồn ảo.
 *
 * Đọc hàng + người làm TRƯỚC giao dịch; trong giao dịch chỉ dùng `tx` — pool prod 1 kết nối mỗi cửa hàng, gọi `sp` lúc
 * giao dịch đang giữ kết nối là treo tới hết giờ.
 */
export async function truKhoDoiTrangThaiTay(
    sp: any,
    order: DonTruKhoTay,
    nguoi: { userId?: string | null; email?: string | null } = {},
    deps: { chinhKho?: ChinhKho } = {},
): Promise<KetQuaTruKhoTay> {
    const chinhKho = deps.chinhKho || adjustSellableStock
    const chon = { id: true, name: true, sku: true }
    const dong: Array<{ productId: string; productName: string; productSku: string; soLuong: number }> = []
    const boQua: string[] = []
    for (const item of order.items || []) {
        const sl = Math.round(Number(item.quantity) || 0)
        if (sl <= 0) continue
        const hang = item.productId
            ? await sp.product.findUnique({ where: { id: item.productId }, select: chon })
            : item.sku ? await sp.product.findFirst({ where: { sku: item.sku }, select: chon }) : null
        if (!hang) { boQua.push(`${item.sku || item.productName || '(không mã)'} ×${sl}`); continue }
        dong.push({ productId: hang.id, productName: hang.name || item.productName || '', productSku: hang.sku || item.sku || '', soLuong: sl })
    }
    if (!dong.length) return { soDong: 0, boQua, lyDo: 'không dòng nào khớp hàng kho — chưa giành cờ, để lượt lập phiếu trừ theo quy đổi' }

    /* Người làm cho thẻ kho: token KHÔNG mang tên ⇒ tra theo userId, hụt thì email (cùng cách duyệt trả hàng). userId phải
     * có thật trong bảng User của cửa hàng — khoá ngoại hỏng giữa giao dịch là lùi cả lần trừ. */
    const u = nguoi.userId
        ? await sp.user.findUnique({ where: { id: nguoi.userId }, select: { id: true, name: true } }).catch(() => null)
        : null
    const userName = u?.name || nguoi.email || 'Hệ thống'

    const soDong: number = await sp.$transaction(async (tx: any) => {
        const claim = await tx.onlineOrder.updateMany({ where: { id: order.id, stockDeducted: false }, data: { stockDeducted: true } })
        if (claim.count === 0) return 0
        for (const d of dong) {
            // Đơn sàn không có branchId ⇒ null (kho main của chi nhánh chính) — cùng cách đường lập phiếu
            await chinhKho(tx, d.productId, null, -d.soLuong)
            await tx.inventoryTransaction.create({
                data: theKhoXuatDonSan({
                    maDon: order.orderNumber, san: order.platform, ...d,
                    userId: u?.id ?? null, userName, ngay: order.createdAt, ghiThem: GHI_THEM_DOI_TAY,
                }),
            })
        }
        return dong.length
    }, { maxWait: 10_000, timeout: 30_000 })
    return soDong
        ? { soDong, boQua }
        : { soDong: 0, boQua, lyDo: 'đơn đã trừ kho trước đó (cờ stockDeducted) — không trừ lần hai' }
}
