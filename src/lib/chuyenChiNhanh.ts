/**
 * CHUYỂN HÀNG GIỮA CHI NHÁNH — phương án A (chủ shop chốt 06/12/2026: nhập TẬP TRUNG ở chi nhánh chính rồi chuyển).
 *
 * Phiếu HAI BƯỚC kiểu KiotViet, dùng bảng StockTransfer với reason 'branch_transfer':
 *   GỬI  → 'in_transit': trừ kho chính chi nhánh gửi (chốt không âm) + Product.stock. Hàng trên đường không bán được ở
 *          đâu cả — cùng quy ước với kho hư hỏng / bảo hành / xe: hàng ngoài kho chính không nằm trong Product.stock.
 *          Gửi từ CHI NHÁNH CHÍNH: tồn được gửi = Product.stock − hàng ở chi nhánh phụ (lib/daChiNhanh — cùng số đẩy lên sàn),
 *          KHÔNG chốt theo dòng kho chính: dữ liệu cũ có mã thiếu / lệch dòng kho chính dù Product.stock đúng — chốt theo dòng
 *          là không chuyển nổi hàng có thật. Dòng kho chính vẫn trừ đúng số gửi (lệch cũ không to thêm).
 *   NHẬN → 'completed': cộng kho chính chi nhánh nhận theo số THỰC NHẬN từng dòng. Phần nhận THIẾU trả về kho chi nhánh
 *          gửi (thường là gửi thiếu); nếu hàng thật sự mất, kiểm kho chi nhánh gửi để ghi giảm có bút toán như mọi lần.
 *   HUỶ  → 'cancelled' (chỉ khi đang chuyển): trả toàn bộ về kho chi nhánh gửi.
 *
 * Thẻ kho ghi ĐỦ hai đầu, mỗi dòng mang branchId của chi nhánh nơi hàng ra / vào (referenceType 'branch_transfer'):
 *   transfer_out (− bên gửi) · transfer_in (+ bên nhận) · transfer_return (+ bên gửi: nhận thiếu / huỷ).
 * KHÔNG ghi bút toán: cùng một pháp nhân, hàng vẫn là TK 156 — chỉ đổi chỗ để.
 * Bất biến kho giữ nguyên: Σ kho chính các chi nhánh = Product.stock, cả lúc đang chuyển (hàng rời cả hai vế).
 */
import { adjustSellableStock, getOrCreateDefaultWarehouse, laDichVu, updateWarehouseStock } from './warehouseHelper'
import { emitStockChanged } from './webhookDispatch'
import { nextCode } from './codeGenerator'
import { tonOChiNhanhPhu, tonChiNhanhChinh } from './daChiNhanh'

export const LY_DO_CHUYEN_CHI_NHANH = 'branch_transfer'
export const TT_DANG_CHUYEN = 'in_transit'
export const TT_DA_NHAN = 'completed'
export const TT_DA_HUY = 'cancelled'

export class LoiChuyenChiNhanh extends Error {
    constructor(public http: number, message: string) { super(message) }
}

export interface ChiNhanhGon { id: string; name: string; laChiNhanhChinh?: boolean }
export interface NguoiLam { id: string | null; ten: string }
export interface DongGui { productId: string; quantity: number }

/** Gộp dòng trùng mã; số lượng phải là số nguyên dương. */
export function gopDongChuyen(dong: any): DongGui[] {
    if (!Array.isArray(dong)) throw new LoiChuyenChiNhanh(400, 'Phải có ít nhất một dòng hàng')
    const m = new Map<string, number>()
    for (const d of dong) {
        const id = String(d?.productId || '').trim()
        const sl = Number(d?.quantity)
        if (!id) throw new LoiChuyenChiNhanh(400, 'Dòng hàng thiếu mã sản phẩm')
        if (!Number.isInteger(sl) || sl <= 0) throw new LoiChuyenChiNhanh(400, 'Số lượng chuyển phải là số nguyên dương')
        m.set(id, (m.get(id) || 0) + sl)
    }
    if (!m.size) throw new LoiChuyenChiNhanh(400, 'Phải có ít nhất một dòng hàng')
    if (m.size > 500) throw new LoiChuyenChiNhanh(400, 'Một phiếu chuyển tối đa 500 mã hàng — chia thành nhiều phiếu')
    return [...m].map(([productId, quantity]) => ({ productId, quantity }))
}

/**
 * Số THỰC NHẬN từng dòng phiếu. Không gửi dòng nào ⇒ nhận đủ. Mỗi số phải là số nguyên trong [0, số đã gửi]; nhận THỪA
 * không cho (lập phiếu chuyển mới — số thừa không có nguồn). Mã dòng lạ ⇒ báo lỗi, không lờ đi.
 */
export function docSoNhan(items: { id: string; quantity: number }[], guiLen: any): Map<string, number> {
    const nhap = new Map<string, number>()
    for (const d of Array.isArray(guiLen) ? guiLen : []) {
        const id = String(d?.itemId ?? d?.id ?? '').trim()
        if (!id) throw new LoiChuyenChiNhanh(400, 'Dòng nhận thiếu mã dòng phiếu (itemId)')
        nhap.set(id, Number(d?.receivedQuantity))
    }
    const biet = new Set(items.map(i => i.id))
    for (const id of nhap.keys()) {
        if (!biet.has(id)) throw new LoiChuyenChiNhanh(400, `Dòng ${id} không thuộc phiếu này`)
    }
    const kq = new Map<string, number>()
    for (const it of items) {
        const v = nhap.has(it.id) ? nhap.get(it.id)! : it.quantity
        if (!Number.isInteger(v) || v < 0) throw new LoiChuyenChiNhanh(400, 'Số thực nhận phải là số nguyên không âm')
        if (v > it.quantity) {
            throw new LoiChuyenChiNhanh(400, `Số thực nhận (${v}) lớn hơn số đã gửi (${it.quantity}) — nhận thừa thì lập phiếu chuyển mới`)
        }
        kq.set(it.id, v)
    }
    return kq
}

async function ghiTheKho(tx: any, d: {
    type: 'transfer_out' | 'transfer_in' | 'transfer_return'
    sp: { id: string; name: string; sku?: string | null; costPrice?: number | null }
    soLuong: number; lyDo: string; ma: string; branchId: string; nguoi: NguoiLam
}) {
    await tx.inventoryTransaction.create({
        data: {
            type: d.type,
            productId: d.sp.id,
            productName: d.sp.name,
            productSku: d.sp.sku || '',
            quantity: d.soLuong,
            reason: d.lyDo,
            note: `Phiếu chuyển ${d.ma}`,
            referenceId: d.ma,
            referenceType: LY_DO_CHUYEN_CHI_NHANH,
            unitPrice: d.sp.costPrice || 0,
            costPriceAfter: d.sp.costPrice || 0,
            branchId: d.branchId,
            userId: d.nguoi.id,
            userName: d.nguoi.ten || 'Nhân viên',
            transactionDate: new Date(),
        },
    })
}

/**
 * GỬI hàng: tạo phiếu 'in_transit', trừ kho chính chi nhánh gửi + Product.stock (có chốt không âm), ghi thẻ kho bên gửi.
 * Chạy TRONG $transaction (tx) — thiếu một mã là huỷ cả phiếu.
 */
export async function guiHang(tx: any, p: {
    tu: ChiNhanhGon; den: ChiNhanhGon; dong: any; ghiChu?: string | null; nguoi: NguoiLam
}): Promise<any> {
    if (p.tu.id === p.den.id) throw new LoiChuyenChiNhanh(400, 'Chi nhánh gửi và chi nhánh nhận phải khác nhau')
    const dong = gopDongChuyen(p.dong)
    const sp: any[] = await tx.product.findMany({
        where: { id: { in: dong.map(d => d.productId) } },
        select: { id: true, name: true, sku: true, costPrice: true, productType: true, mergedIntoId: true },
    })
    const spMap = new Map<string, any>(sp.map((x: any) => [x.id, x]))
    for (const d of dong) {
        const x = spMap.get(d.productId)
        if (!x) throw new LoiChuyenChiNhanh(400, `Sản phẩm không tồn tại: ${d.productId}`)
        if (laDichVu(x)) throw new LoiChuyenChiNhanh(400, `"${x.name}" là dịch vụ — không có tồn để chuyển`)
        if (x.mergedIntoId) throw new LoiChuyenChiNhanh(400, `"${x.name}" đã gộp vào mã khác — chuyển mã đang dùng`)
    }

    const khoGui = await getOrCreateDefaultWarehouse(tx, p.tu.id, p.tu.name)
    const khoNhan = await getOrCreateDefaultWarehouse(tx, p.den.id, p.den.name)
    if (!khoGui?.id || !khoNhan?.id) throw new LoiChuyenChiNhanh(500, 'Không xác định được kho chính của chi nhánh')
    if (khoGui.id === khoNhan.id) throw new LoiChuyenChiNhanh(400, 'Hai chi nhánh đang dùng chung một kho — không chuyển được')

    // Gửi từ chi nhánh CHÍNH: hàng đang ở các chi nhánh phụ (đọc một lần cho cả phiếu) — xem đầu tệp
    const oPhu = p.tu.laChiNhanhChinh ? await tonOChiNhanhPhu(tx, dong.map(d => d.productId)) : null
    for (const d of dong) {
        const x = spMap.get(d.productId)
        if (p.tu.laChiNhanhChinh) {
            const phu = oPhu?.get(d.productId) || 0
            // Chốt trong một câu: tồn tổng phải ≥ số gửi + phần đang ở chi nhánh phụ ⇔ tồn chi nhánh chính ≥ số gửi
            const r = await tx.product.updateMany({
                where: { id: d.productId, stock: { gte: d.quantity + phu } },
                data: { stock: { decrement: d.quantity } },
            })
            if (r.count === 0) {
                const con = await tx.product.findUnique({ where: { id: d.productId }, select: { stock: true } })
                throw new LoiChuyenChiNhanh(409, `${p.tu.name} không đủ "${x.name}" (cần ${d.quantity}, còn ${Math.max(0, tonChiNhanhChinh(con?.stock, phu))})`)
            }
            await updateWarehouseStock(tx, khoGui.id, d.productId, -d.quantity)
            continue
        }
        // Chi nhánh phụ: kho của nó phải ĐỦ (chốt trong một câu — hai người gửi cùng lúc không làm kho âm)
        const r = await tx.warehouseStock.updateMany({
            where: { warehouseId: khoGui.id, productId: d.productId, quantity: { gte: d.quantity } },
            data: { quantity: { decrement: d.quantity } },
        })
        if (r.count === 0) {
            const con = await tx.warehouseStock.findUnique({
                where: { warehouseId_productId: { warehouseId: khoGui.id, productId: d.productId } },
                select: { quantity: true },
            })
            throw new LoiChuyenChiNhanh(409, `Kho ${p.tu.name} không đủ "${x.name}" (cần ${d.quantity}, còn ${con?.quantity ?? 0})`)
        }
        const r2 = await tx.product.updateMany({
            where: { id: d.productId, stock: { gte: d.quantity } },
            data: { stock: { decrement: d.quantity } },
        })
        if (r2.count === 0) {
            throw new LoiChuyenChiNhanh(409, `Tồn tổng của "${x.name}" nhỏ hơn ${d.quantity} trong khi kho ${p.tu.name} báo đủ — tồn kho đang lệch, kiểm kho trước khi chuyển`)
        }
    }

    const ma = await nextCode(tx, 'branchTransferCodeSeq', 'CCN', 5, '-', 'StockTransfer', 'code')
    const phieu = await tx.stockTransfer.create({
        data: {
            code: ma,
            fromWarehouseId: khoGui.id,
            toWarehouseId: khoNhan.id,
            status: TT_DANG_CHUYEN,
            reason: LY_DO_CHUYEN_CHI_NHANH,
            notes: p.ghiChu ? String(p.ghiChu).slice(0, 1000) : null,
            branchId: p.tu.id,
            userId: p.nguoi.id,
            userName: p.nguoi.ten || null,
            totalQuantity: dong.reduce((t, d) => t + d.quantity, 0),
            items: {
                create: dong.map(d => {
                    const x = spMap.get(d.productId)
                    return { productId: d.productId, productName: x.name, productSku: x.sku || null, quantity: d.quantity }
                }),
            },
        },
        include: { items: true },
    })

    for (const d of dong) {
        const x = spMap.get(d.productId)
        await ghiTheKho(tx, {
            type: 'transfer_out', sp: x, soLuong: -d.quantity, ma, branchId: p.tu.id, nguoi: p.nguoi,
            lyDo: `Chuyển hàng đến ${p.den.name} - ${ma}`,
        })
        const sau = await tx.product.findUnique({ where: { id: d.productId }, select: { stock: true } })
        await emitStockChanged(tx, {
            productId: d.productId, sku: x.sku, name: x.name, branchId: p.tu.id,
            delta: -d.quantity, stock: sau?.stock ?? 0, reason: 'branch_transfer_out',
        })
    }
    return phieu
}

/** Tải phiếu chuyển chi nhánh kèm dòng + chi nhánh hai đầu (theo kho). null = không có / không phải phiếu chuyển chi nhánh. */
export async function taiPhieu(client: any, id: string): Promise<null | {
    phieu: any; tu: ChiNhanhGon; den: ChiNhanhGon
}> {
    const phieu = await client.stockTransfer.findUnique({
        where: { id },
        include: {
            items: true,
            fromWarehouse: { select: { id: true, name: true, branchId: true } },
            toWarehouse: { select: { id: true, name: true, branchId: true } },
        },
    })
    if (!phieu || phieu.reason !== LY_DO_CHUYEN_CHI_NHANH) return null
    const ids = [phieu.fromWarehouse?.branchId, phieu.toWarehouse?.branchId].filter(Boolean) as string[]
    const cn: any[] = ids.length ? await client.branch.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, isMainBranch: true } }) : []
    const gon = (bid: string): ChiNhanhGon => {
        const c = cn.find(x => x.id === bid)
        return { id: bid, name: c?.name || 'Chi nhánh đã xoá', laChiNhanhChinh: c?.isMainBranch === true }
    }
    const tuId = phieu.fromWarehouse?.branchId || phieu.branchId
    const denId = phieu.toWarehouse?.branchId
    if (!tuId || !denId) return null
    return { phieu, tu: gon(tuId), den: gon(denId) }
}

/**
 * Tồn CÓ THỂ GỬI của một chi nhánh theo mã — CHỈ ĐỌC (không tạo kho). Chi nhánh chính: Product.stock − hàng ở chi nhánh phụ
 * (cùng số đẩy lên sàn và cùng luật chốt lúc gửi); chi nhánh phụ: dòng tồn kho chính của nó (chưa có dòng = 0).
 */
export async function tonTaiChiNhanh(client: any, cn: ChiNhanhGon, productIds: string[]): Promise<Map<string, number>> {
    const kq = new Map<string, number>()
    if (!productIds.length) return kq
    if (cn.laChiNhanhChinh) {
        const sp: any[] = await client.product.findMany({ where: { id: { in: productIds } }, select: { id: true, stock: true } })
        const phu = await tonOChiNhanhPhu(client, productIds)
        for (const x of sp) kq.set(String(x.id), tonChiNhanhChinh(x.stock, phu?.get(String(x.id))))
        return kq
    }
    const kho = await client.warehouse.findFirst({ where: { type: 'main', isDefault: true, branchId: cn.id }, select: { id: true } })
    const dong: any[] = kho?.id
        ? await client.warehouseStock.findMany({ where: { warehouseId: kho.id, productId: { in: productIds } }, select: { productId: true, quantity: true } })
        : []
    for (const id of productIds) kq.set(id, 0)
    for (const d of dong) kq.set(String(d.productId), Number(d.quantity) || 0)
    return kq
}

async function giuTrangThai(tx: any, id: string, tuTrangThai: string, data: any, ma: string) {
    const r = await tx.stockTransfer.updateMany({ where: { id, status: tuTrangThai }, data })
    if (r.count !== 1) throw new LoiChuyenChiNhanh(409, `Phiếu ${ma} vừa được nhận / huỷ ở thao tác khác — tải lại trang`)
}

/**
 * NHẬN hàng: 'in_transit' → 'completed'. Cộng kho chính chi nhánh nhận theo số thực nhận; phần thiếu trả về kho gửi.
 * Chạy TRONG $transaction (tx). Trả về { nhan, thieu } tổng số lượng.
 */
export async function nhanHang(tx: any, p: {
    phieu: any; tu: ChiNhanhGon; den: ChiNhanhGon; soNhan: Map<string, number>; nguoi: NguoiLam
}): Promise<{ nhan: number; thieu: number }> {
    const ma = p.phieu.code
    await giuTrangThai(tx, p.phieu.id, TT_DANG_CHUYEN, {
        status: TT_DA_NHAN, receivedAt: new Date(), receivedById: p.nguoi.id, receivedByName: p.nguoi.ten || null,
    }, ma)
    const sp: any[] = await tx.product.findMany({
        where: { id: { in: p.phieu.items.map((i: any) => i.productId) } },
        select: { id: true, name: true, sku: true, costPrice: true },
    })
    const spMap = new Map<string, any>(sp.map((x: any) => [x.id, x]))
    let tongNhan = 0, tongThieu = 0
    for (const it of p.phieu.items) {
        const x = spMap.get(it.productId) || { id: it.productId, name: it.productName, sku: it.productSku, costPrice: 0 }
        const nhan = p.soNhan.get(it.id) ?? it.quantity
        const thieu = it.quantity - nhan
        await tx.stockTransferItem.update({ where: { id: it.id }, data: { receivedQuantity: nhan } })
        if (nhan > 0) {
            await adjustSellableStock(tx, it.productId, p.den.id, nhan, 'branch_transfer_in')
            await ghiTheKho(tx, {
                type: 'transfer_in', sp: x, soLuong: nhan, ma, branchId: p.den.id, nguoi: p.nguoi,
                lyDo: `Nhận hàng từ ${p.tu.name} - ${ma}`,
            })
        }
        if (thieu > 0) {
            await adjustSellableStock(tx, it.productId, p.tu.id, thieu, 'branch_transfer_return')
            await ghiTheKho(tx, {
                type: 'transfer_return', sp: x, soLuong: thieu, ma, branchId: p.tu.id, nguoi: p.nguoi,
                lyDo: `${p.den.name} nhận thiếu ${thieu} — trả về kho gửi - ${ma}`,
            })
        }
        tongNhan += nhan
        tongThieu += thieu
    }
    return { nhan: tongNhan, thieu: tongThieu }
}

/** HUỶ phiếu đang chuyển: trả toàn bộ về kho chi nhánh gửi. Chạy TRONG $transaction (tx). */
export async function huyPhieu(tx: any, p: { phieu: any; tu: ChiNhanhGon; nguoi: NguoiLam; lyDo?: string | null }): Promise<number> {
    const ma = p.phieu.code
    const ghiChuHuy = `[Huỷ bởi ${p.nguoi.ten || 'nhân viên'}${p.lyDo ? `: ${String(p.lyDo).slice(0, 300)}` : ''}]`
    await giuTrangThai(tx, p.phieu.id, TT_DANG_CHUYEN, {
        status: TT_DA_HUY,
        notes: p.phieu.notes ? `${p.phieu.notes}\n${ghiChuHuy}` : ghiChuHuy,
    }, ma)
    const sp: any[] = await tx.product.findMany({
        where: { id: { in: p.phieu.items.map((i: any) => i.productId) } },
        select: { id: true, name: true, sku: true, costPrice: true },
    })
    const spMap = new Map<string, any>(sp.map((x: any) => [x.id, x]))
    let tong = 0
    for (const it of p.phieu.items) {
        const x = spMap.get(it.productId) || { id: it.productId, name: it.productName, sku: it.productSku, costPrice: 0 }
        await adjustSellableStock(tx, it.productId, p.tu.id, it.quantity, 'branch_transfer_cancel')
        await ghiTheKho(tx, {
            type: 'transfer_return', sp: x, soLuong: it.quantity, ma, branchId: p.tu.id, nguoi: p.nguoi,
            lyDo: `Huỷ phiếu chuyển — trả về kho gửi - ${ma}`,
        })
        tong += it.quantity
    }
    return tong
}
