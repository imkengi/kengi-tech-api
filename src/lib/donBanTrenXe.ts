/**
 * HUỶ / TRẢ / CẬP NHẬT một ĐƠN BÁN TRÊN XE ngay TRÊN XE (14/11/2026).
 *
 * Đơn bán trên xe chỉ trừ KHO XE — Product.stock + kho chính đã trừ từ lúc chất hàng lên xe, phần chưa bán về lại kho
 * chính khi đóng chuyến (theo tồn THẬT của kho xe). Trước đây huỷ / trả / cập nhật phiếu luôn hoàn về Product.stock +
 * kho chính và không đụng tới chuyến, nên khi thao tác diễn ra NGAY TRÊN XE:
 *   - kho cửa hàng có thêm hàng chưa về, kho xe thiếu đúng số đó ⇒ bán lại món vừa huỷ trong chuyến bị chặn
 *     "chỉ còn 0 trên xe";
 *   - chuyến vẫn tính số bán, doanh thu và tiền mặt phải nộp của đơn đã huỷ / phần đã trả.
 *
 * Thao tác ở đâu thì máy chủ không tự biết ⇒ theo POS: đang ở chế độ bán trên xe thì POS gửi kèm x-sales-trip-id
 * (y như lúc bán). Chỉ khi đơn thuộc ĐÚNG chuyến đó (nhật ký 'sale' của chuyến có transactionId của đơn) và chuyến
 * còn mở thì hàng hoá mới lên lại xe và chuyến bị trừ số bán. Không có mã chuyến (làm ở cửa hàng) thì GIỮ NHƯ CŨ:
 * hàng đã rời xe và về cửa hàng; số bán của chuyến giữ nguyên — trừ đi thì đối soát ra "thiếu hàng" oan cho tài xế —
 * và tài xế vẫn nộp đủ tiền đã thu (cửa hàng hoàn tiền khách bằng két của mình).
 *
 * Dịch vụ không bao giờ nằm trên xe (bán đi đường quầy) ⇒ luôn hoàn đường quầy như cũ.
 * Bộ soát: npm run check:ban-tren-xe-dich-vu (nhóm ca F–J).
 */
import { laDichVu, updateWarehouseStock } from './warehouseHelper'

type AnyPrisma = any

/** Chuyến đã đóng / huỷ: xe đã dỡ hết hàng về kho chính ⇒ không còn gì "trên xe" để trả lên. */
const CHUYEN_DA_KET_THUC = ['closed', 'cancelled']

/** Trạng thái chuyến còn BÁN được (02/12/2026): đang chạy hoặc tạm dừng. Đang chất hàng / đang đối soát / đã đóng / đã
 *  huỷ ⇒ POS không được bán vào chuyến đó (POST /transactions, chuyển đơn sang xe). */
export const CHUYEN_DANG_BAN = ['active', 'paused']

const NHAN_TRANG_THAI_CHUYEN: Record<string, string> = {
    loading: 'đang chất hàng', planned: 'đang chất hàng', loaded: 'đang chất hàng',
    active: 'đang chạy', paused: 'đang tạm dừng', reconciling: 'đang đối soát',
    closed: 'đã đóng', cancelled: 'đã huỷ',
}
/** "đã đóng", "đang đối soát"… — dùng trong câu báo lỗi. */
export const nhanTrangThaiChuyen = (s: string | null | undefined) => NHAN_TRANG_THAI_CHUYEN[String(s || '')] || `ở trạng thái «${s}»`

/* Loại thanh toán tính là TIỀN MẶT tài xế cầm về (02/12/2026). ĐO trên mã từng ứng dụng (02/12/2026):
 *  - POS web «Ghi nợ» gửi MỘT dòng { type: 'credit', amount: phần khách trả TRƯỚC } — màn thanh toán không có ô chọn hình
 *    thức cho phần này; bút toán bán hàng (autoJournal, COLLECT-) cũng ghi nó vào 111 Tiền mặt. Bỏ sót nó là 300k khách đưa
 *    trước không bị đòi nộp (soát xe #8).
 *  - App Android «Ghi nợ» gửi { type: 'debt', amount: cả đơn } ⇒ không phải tiền mặt.
 *  - Chuyển khoản / thẻ / ví: tiền không qua tay tài xế ⇒ không tính.
 * 'credit' từng được dùng cho cả PHẦN NỢ (bộ soát cũ gửi cash + credit = tổng) ⇒ đơn GHI NỢ (status 'partial') kẹp thêm trong
 * amountReceived — số máy chủ dùng để tính nợ (nợ = tổng − đã thu), nên phần nợ không bao giờ thành tiền mặt. */
const LOAI_TIEN_MAT = new Set(['cash', 'tien-mat', 'tienmat', '', 'credit'])

/** Tiền mặt của MỘT đơn từ danh sách thanh toán, kẹp trong [0, tổng đơn] (khách đưa dư thì POS đã thối lại); đơn ghi nợ kẹp
 *  thêm trong số đã thu. */
export function tienMatCuaThanhToan(
    payments: Array<{ type?: string | null; amount?: number | null }> | null | undefined,
    total: number | null | undefined,
    don?: { status?: string | null; amountReceived?: number | null } | null,
): number {
    let s = 0
    for (const p of payments || []) {
        if (LOAI_TIEN_MAT.has(String(p?.type ?? '').trim().toLowerCase())) s += Number(p?.amount) || 0
    }
    let tran = Math.round(Number(total) || 0)
    if (String(don?.status || '') === 'partial') tran = Math.min(tran, Math.round(Math.max(0, Number(don?.amountReceived) || 0)))
    return Math.max(0, Math.min(Math.round(s), tran))
}

export interface ChuyenXe {
    id: string
    code: string
    warehouseId: string
    status: string
}

export interface DongLenXe {
    productId: string
    productName?: string | null
    sku?: string | null
    /** Số lượng theo ĐƠN VỊ GỐC (đúng số kho xe đã trừ lúc bán). */
    soLuong: number
}

/** Mã chuyến POS gửi kèm (chế độ bán trên xe). Không có ⇒ null. */
export function maChuyenTuHeader(headers: Record<string, any> | undefined): string | null {
    const h = headers?.['x-sales-trip-id']
    const v = Array.isArray(h) ? h[0] : h
    const s = typeof v === 'string' ? v.trim() : ''
    return s || null
}

/**
 * Chuyến CÒN MỞ mà đơn này đã bán trên đó, và đúng là chuyến POS đang bán (maChuyen). Mọi điều kiện khác ⇒ null ⇒ nơi
 * gọi hoàn kho như đơn quầy (hành vi cũ). Nhật ký 'sale' do cả POS bán trên xe lẫn "chuyển đơn sang xe" ghi, metadata
 * JSON có "transactionId":"<id>".
 */
export async function chuyenDangMoCuaDon(
    db: AnyPrisma,
    don: { id?: string | null; channel?: string | null } | null | undefined,
    maChuyen: string | null | undefined,
): Promise<ChuyenXe | null> {
    if (!don?.id || don.channel !== 'van' || !maChuyen) return null
    const vet = await db.salesTripLog.findFirst({
        where: { tripId: String(maChuyen), action: 'sale', metadata: { contains: `"transactionId":"${String(don.id)}"` } },
        select: { id: true },
    })
    if (!vet) return null
    const chuyen = await db.salesTrip.findUnique({
        where: { id: String(maChuyen) },
        select: { id: true, code: true, warehouseId: true, status: true },
    })
    if (!chuyen?.warehouseId || CHUYEN_DA_KET_THUC.includes(String(chuyen.status))) return null
    return chuyen as ChuyenXe
}

/** Mã các sản phẩm là DỊCH VỤ trong danh sách (dòng đơn không mang productType ⇒ tra Product). */
export async function maDichVuTrongDon(db: AnyPrisma, productIds: Array<string | null | undefined>): Promise<Set<string>> {
    const ma = [...new Set(productIds.filter(Boolean).map(String))]
    if (ma.length === 0) return new Set()
    const sp = await db.product.findMany({ where: { id: { in: ma } }, select: { id: true, productType: true } })
    return new Set((sp || []).filter((p: any) => laDichVu(p)).map((p: any) => String(p.id)))
}

/**
 * Trừ số bán của chuyến cho phần hàng vừa lên lại xe + trừ doanh thu, ghi nhật ký chuyến. KHÔNG đụng kho (xem
 * traHangLenXe). Kẹp ở 0: dữ liệu cũ có thể đã lệch, số bán âm chỉ làm bảng đối soát khó hiểu hơn.
 *   soTien: huỷ / cập nhật phiếu = tổng tiền đơn (đúng số đã cộng vào totalRevenue lúc bán); trả hàng = tiền hoàn.
 */
export async function truSoBanChuyen(
    tx: AnyPrisma,
    chuyen: ChuyenXe,
    dong: DongLenXe[],
    soTien: number,
    nhatKy: { action: 'void' | 'return'; notes: string; userId: string; userName?: string | null; metadata: Record<string, any> },
): Promise<{ soLuong: number }> {
    let tong = 0
    for (const d of dong) {
        const sl = Math.round(Number(d.soLuong) || 0)
        if (!(sl > 0)) continue
        const giam = await tx.salesTripItem.updateMany({
            where: { tripId: chuyen.id, productId: d.productId, soldQty: { gte: sl } },
            data: { soldQty: { decrement: sl } },
        })
        if (giam.count === 0) {
            await tx.salesTripItem.updateMany({ where: { tripId: chuyen.id, productId: d.productId }, data: { soldQty: 0 } })
        }
        tong += sl
    }
    if (tong > 0) {
        const g = await tx.salesTrip.updateMany({ where: { id: chuyen.id, totalSold: { gte: tong } }, data: { totalSold: { decrement: tong } } })
        if (g.count === 0) await tx.salesTrip.updateMany({ where: { id: chuyen.id }, data: { totalSold: 0 } })
    }
    const tien = Math.max(0, Number(soTien) || 0)
    if (tien > 0) {
        const g = await tx.salesTrip.updateMany({ where: { id: chuyen.id, totalRevenue: { gte: tien } }, data: { totalRevenue: { decrement: tien } } })
        if (g.count === 0) await tx.salesTrip.updateMany({ where: { id: chuyen.id }, data: { totalRevenue: 0 } })
    }
    await tx.salesTripLog.create({
        data: {
            tripId: chuyen.id,
            action: nhatKy.action,
            notes: nhatKy.notes,
            userId: nhatKy.userId,
            userName: nhatKy.userName ?? null,
            metadata: JSON.stringify({
                ...nhatKy.metadata,
                items: dong.map(d => ({ productId: d.productId, sku: d.sku ?? null, qty: Math.round(Number(d.soLuong) || 0) })),
            }),
        },
    })
    return { soLuong: tong }
}

/**
 * Ngược của trả hàng trên xe, cho HUỶ PHIẾU TRẢ (31/12/2026, lib/huyPhieuTraBan): hàng rời xe theo khách, số bán + doanh thu chuyến cộng lại, nhật ký
 * 'return_cancel' bỏ phần tiền mặt tài xế đã hoàn (routes/salesTrips › tienCuaChuyen). false = chuyến vừa đóng, nơi gọi phải huỷ cả giao dịch CSDL.
 */
export async function layHangTraXuongXe(
    tx: AnyPrisma, chuyen: ChuyenXe, dong: DongLenXe[], soTien: number,
    nhatKy: { notes: string; userId: string; userName?: string | null; metadata: Record<string, any> },
): Promise<boolean> {
    let tong = 0
    for (const d of dong) {
        await updateWarehouseStock(tx, chuyen.warehouseId, d.productId, -d.soLuong)
        await tx.salesTripItem.updateMany({ where: { tripId: chuyen.id, productId: d.productId }, data: { soldQty: { increment: d.soLuong } } })
        tong += d.soLuong
    }
    const g = await tx.salesTrip.updateMany({
        where: { id: chuyen.id, status: { notIn: CHUYEN_DA_KET_THUC } }, data: { totalSold: { increment: tong }, totalRevenue: { increment: soTien } },
    })
    if (g.count !== 1) return false
    await tx.salesTripLog.create({
        data: {
            tripId: chuyen.id, action: 'return_cancel', notes: nhatKy.notes, userId: nhatKy.userId, userName: nhatKy.userName ?? null,
            metadata: JSON.stringify({ ...nhatKy.metadata, items: dong.map(d => ({ productId: d.productId, sku: d.sku ?? null, qty: d.soLuong })) }),
        },
    })
    return true
}

/** Hàng hoá lên lại xe (cộng kho XE, không cộng Product.stock / kho chính) + truSoBanChuyen. Gọi TRONG giao dịch CSDL. */
export async function traHangLenXe(
    tx: AnyPrisma,
    chuyen: ChuyenXe,
    dong: DongLenXe[],
    soTien: number,
    nhatKy: { action: 'void' | 'return'; notes: string; userId: string; userName?: string | null; metadata: Record<string, any> },
): Promise<{ soLuong: number }> {
    for (const d of dong) {
        const sl = Math.round(Number(d.soLuong) || 0)
        if (sl > 0) await updateWarehouseStock(tx, chuyen.warehouseId, d.productId, sl)
    }
    return truSoBanChuyen(tx, chuyen, dong, soTien, nhatKy)
}
