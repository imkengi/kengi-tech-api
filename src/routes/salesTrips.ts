import { Router, Response } from 'express'
import { errorDetail } from '../lib/errorResponse'
import { authMiddleware, AuthRequest, getBranchFilter, getBranchId } from '../middleware/auth'
import { requireRole } from '../middleware/roleMiddleware'
import { validate } from '../middleware/validate'
import { nextCode, withCodeCollisionRetry } from '../lib/codeGenerator'
import {
    CreateSalesTripSchema,
    LoadSalesTripSchema,
    UnloadSalesTripSchema,
    ReconcileSalesTripSchema,
    CloseSalesTripSchema,
    CancelSalesTripSchema,
    PauseSalesTripSchema,
    ResumeSalesTripSchema,
} from '../schemas'
import { adjustSellableStock, getOrCreateDefaultWarehouse, updateWarehouseStock, laDichVu, khoHuHong } from '../lib/warehouseHelper'
import { postStockAdjustJournal } from '../lib/autoJournalPurchase'
import { tienMatCuaThanhToan } from '../lib/donBanTrenXe'

// Trừ hàng bán được (Product.stock + kho main) CÓ GUARD gte chống tồn âm do race.
// Ném TripConflictError nếu tồn không đủ tại thời điểm ghi. delta là số dương (qty xuất).
/* 02/12/2026: bỏ `catch {}` quanh bước kho main — lời gọi chạy TRONG giao dịch, câu lỗi làm Postgres huỷ cả giao dịch nên
 * catch không cứu được gì, chỉ giấu nguyên nhân (mọi cửa hàng đã có bảng kho từ lâu). */
async function decrementSellableGuarded(tx: any, productId: string, branchId: string | null, qty: number, label: string) {
    if (qty <= 0) return
    const r = await tx.product.updateMany({
        where: { id: productId, stock: { gte: qty } },
        data: { stock: { decrement: qty } },
    })
    if (r.count === 0) {
        throw new TripConflictError(`Tồn kho chính không đủ cho "${label}" (đã thay đổi trong lúc xử lý)`)
    }
    const mainWh = await getOrCreateDefaultWarehouse(tx, branchId)
    if (mainWh?.id) await updateWarehouseStock(tx, mainWh.id, productId, -qty)
}

const router = Router()

// Ném ra khi guard tồn (gte) / optimistic lock không khớp do race → rollback + 409.
class TripConflictError extends Error {}

// ─── State machine ────────────────────────────────────────────────────────────
// loading → active ⇄ paused → reconciling → closed
//   ↘ cancelled (from loading only — refunds load back to main stock)
//
// `paused` = tạm nghỉ (end-of-day pause, vehicle keeps stock, resume next day)
//
// Legacy: existing rows may carry status 'planned' or 'loaded' (now collapsed
// into 'loading'). Reads accept all three; new writes always use 'loading'.
type TripStatus = 'loading' | 'active' | 'paused' | 'reconciling' | 'closed' | 'cancelled'

// Status values that the API treats as the "loading" phase. Includes legacy
// values so existing trips keep working without a data migration.
const LOADING_STATUSES = ['loading', 'planned', 'loaded']
// Statuses that allow adding more stock (loading + active + paused trips)
const LOAD_ALLOWED_STATUSES = [...LOADING_STATUSES, 'active', 'paused']
// Statuses that indicate an open trip blocking another trip on the same vehicle.
const OPEN_TRIP_STATUSES = [...LOADING_STATUSES, 'active', 'paused', 'reconciling']

// Translate legacy DB status values to the canonical public status.
function publicTripStatus(dbStatus: string): string {
    return dbStatus === 'planned' || dbStatus === 'loaded' ? 'loading' : dbStatus
}

// Re-shape a trip object so the response matches the frontend's status enum.
function shapeTrip<T extends { status?: string } | null | undefined>(trip: T): T {
    if (!trip) return trip
    const s = (trip as any).status
    if (typeof s !== 'string') return trip
    const mapped = publicTripStatus(s)
    return mapped === s ? trip : ({ ...(trip as any), status: mapped } as T)
}

// Translate a public status filter (e.g. "loading") into a Prisma where clause.
function statusFilterToDb(s?: string) {
    if (!s || s === 'all') return undefined
    return s === 'loading' ? { in: LOADING_STATUSES } : s
}

const TRIP_INCLUDE = {
    vehicle: {
        select: {
            id: true,
            code: true,
            name: true,
            licensePlate: true,
            status: true,
            assignedDriverId: true,
            assignedDriverName: true,
        },
    },
    warehouse: { select: { id: true, code: true, name: true, type: true } },
    items: true,
}

const MANAGER_ROLES = ['admin', 'manager', 'superadmin', 'owner']
const TRIP_OPERATOR_ROLES = ['admin', 'manager', 'superadmin', 'owner', 'cashier', 'driver', 'staff', 'sales']

function isManager(role?: string): boolean {
    return !!role && MANAGER_ROLES.includes(role)
}

// ─── Helper: create a SalesTripLog entry ─────────────────────────────────────
async function logTripAction(
    tx: any,
    tripId: string,
    action: string,
    userId: string,
    userName?: string | null,
    notes?: string | null,
    metadata?: any,
) {
    await tx.salesTripLog.create({
        data: {
            tripId,
            action,
            userId,
            userName: userName || null,
            notes: notes || null,
            metadata: metadata ? JSON.stringify(metadata) : null,
        },
    })
}

// Vehicle is fit-to-trip when in one of these statuses
const VEHICLE_AVAILABLE_STATUSES = new Set(['available', 'active'])
// Vehicle status while a trip is active
const VEHICLE_BUSY_STATUS = 'in_use'

// ─── Helper: ensure mobile warehouse exists for the given vehicle ─────────────
// Each vehicle gets its own mobile warehouse (1:1 via Warehouse.vehicleId).
async function ensureVehicleWarehouse(prisma: any, vehicle: any): Promise<any> {
    let wh = await prisma.warehouse.findFirst({ where: { vehicleId: vehicle.id } })
    if (wh) return wh

    const code = `WH-VEH-${vehicle.code}`.toUpperCase().slice(0, 50)
    try {
        wh = await prisma.warehouse.create({
            data: {
                code,
                name: `Kho xe - ${vehicle.name}`,
                type: 'mobile',
                vehicleId: vehicle.id,
                branchId: vehicle.branchId || null,
                description: `Kho lưu động gắn với xe ${vehicle.code} (${vehicle.licensePlate || ''})`.trim(),
                isDefault: false,
                isActive: true,
            },
        })
    } catch {
        // Concurrent create — fetch the now-existing warehouse
        wh = await prisma.warehouse.findFirst({ where: { vehicleId: vehicle.id } })
        if (!wh) throw new Error('Không tạo được kho cho xe')
    }
    return wh
}

// ─── Helper: generate unique trip code via Postgres sequence ──────────────────
async function nextTripCode(tx: any): Promise<string> {
    return nextCode(tx, 'salesTripCodeSeq', 'TRIP', 5, '-', 'SalesTrip', 'code')
}

async function nextTransferCode(tx: any): Promise<string> {
    return nextCode(tx, 'stockTransferCodeSeq', 'TRF', 5, '-', 'StockTransfer', 'code')
}

// ─── Helper: load product info for a list of productIds ───────────────────────
async function loadProducts(prisma: any, productIds: string[]) {
    const products = await prisma.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, name: true, sku: true, stock: true, sellingPrice: true, productType: true },
    })
    return new Map<string, any>(products.map((p: any) => [p.id, p]))
}

/* DỊCH VỤ không chất lên xe (14/11/2026). Mọi đường bán trên xe bỏ dịch vụ khỏi kho xe và SalesTripItem; nếu
 * vẫn cho chất thì phần "chất" của dịch vụ nằm lì trên xe (bán không trừ) và đối soát báo thiếu hụt oan. */
function loiChatDichVu(p: any): string {
    return `"${p.name}" là dịch vụ — không chất lên xe. Dịch vụ bán thẳng trên POS khi đang chạy chuyến, không cần có hàng trên xe.`
}

// Chuyến ĐỐI SOÁT / ĐÓNG được: đã chạy (đang chạy, tạm dừng) hoặc đang đối soát (đếm lại được nhiều lần).
const CHUYEN_DONG_DUOC = ['active', 'paused', 'reconciling']

// ─── Helper: scope filter ─────────────────────────────────────────────────────
/* Người KHÔNG phải quản lý thấy chuyến MÌNH tạo, chuyến MÌNH lái (driverId) và chuyến của XE được giao cho mình
 * (02/12/2026, soát xe #3). Trước đây chỉ lọc theo người tạo ⇒ quản lý tạo chuyến cho tài xế thì tài xế không thấy chuyến,
 * POS không chọn được chuyến ⇒ bán dưới biểu ngữ «đang bán trên xe» mà trừ kho cửa hàng. Bọc trong AND để không đè OR của
 * ô tìm kiếm. */
function scopeFilter(req: AuthRequest, base: any = {}): any {
    const where: any = { ...base, ...getBranchFilter(req as any) }
    if (!isManager(req.user?.role)) {
        const uid = req.user!.userId
        where.AND = [...(Array.isArray(where.AND) ? where.AND : []), {
            OR: [{ salesUserId: uid }, { driverId: uid }, { vehicle: { assignedDriverId: uid } }],
        }]
    }
    return where
}

/** Tên người đang thao tác: User.name, hụt thì email (token không mang tên). Gọi NGOÀI giao dịch (pool 1). */
async function tenNguoi(prisma: any, req: AuthRequest): Promise<string | null> {
    const u = req.user?.userId
        ? await prisma.user.findUnique({ where: { id: req.user.userId }, select: { name: true, email: true } }).catch(() => null)
        : null
    return (u?.name && String(u.name).trim()) || u?.email || req.user?.email || null
}

/* Trường PHẲNG cho giao diện (02/12/2026, soát xe #13): web đọc vehicleName / licensePlate / warehouseName / salespersonName
 * mà máy chủ chỉ gửi vehicle{} / warehouse{} / salesUserName ⇒ cột xe / người trống, lọc Nhân viên / Xe / Kho luôn rỗng.
 * Giữ nguyên các trường lồng cũ cho app Android. cashShortage DƯƠNG = nộp thiếu, ÂM = nộp thừa. */
function phangChuyen<T>(trip: T): T {
    const t: any = shapeTrip(trip as any)
    if (!t) return t
    const phaiNop = t.expectedCash ?? null
    const thucNop = t.actualCash ?? null
    return {
        ...t,
        vehicleCode: t.vehicle?.code ?? null,
        vehicleName: t.vehicle?.name ?? null,
        licensePlate: t.vehicle?.licensePlate ?? null,
        warehouseName: t.warehouse?.name ?? null,
        salespersonName: t.salesUserName ?? null,
        cashShortage: phaiNop != null && thucNop != null ? Math.round(phaiNop - thucNop) : null,
    }
}

/* TIỀN MẶT PHẢI NỘP của một chuyến — MỘT hàm cho tổng kết, chi tiết và ảnh chụp lúc đóng (02/12/2026).
 *  - Đơn của chuyến = nhật ký 'sale' (mối nối DUY NHẤT đơn ↔ chuyến — Transaction không có tripId). Bỏ trần 500 dòng nhật ký
 *    (soát xe #17): chuyến dài vượt trần là mất đơn cũ nhất khỏi tiền phải nộp mà không ai biết.
 *  - Tiền mặt của đơn = `tienMat` ghi vào nhật ký LÚC BÁN. Nhật ký cũ chưa có ⇒ tính lại từ thanh toán hiện có của đơn — có
 *    thể lẫn tiền khách trả nợ SAU ở quầy (Payment không có mốc giờ) ⇒ đếm `soDonTinhLai` để ghi chú nói rõ (soát xe #6).
 *  - 'void' trên xe ⇒ đơn ra khỏi danh sách (tài xế không giữ tiền đơn đã huỷ); 'return' trên xe ⇒ trừ phần tài xế hoàn
 *    TIỀN MẶT (cashRefund; nhật ký cũ: hoàn − trừ nợ), kẹp trong tiền mặt của chính đơn. 'return_cancel' = huỷ phiếu trả đó ⇒ cộng lại.
 *  - Huỷ / trả ở CỬA HÀNG không ghi nhật ký chuyến ⇒ vẫn tính: tài xế đã thu số tiền đó, cửa hàng tự hoàn cho khách.
 *  - «Ghi nhanh số bán» cũ (nhật ký 'sale' không có transactionId): không biết khách trả bằng gì ⇒ KHÔNG cộng, chỉ đếm để báo. */
async function tienCuaChuyen(client: any, trip: { id: string; totalRevenue?: number | null }) {
    const logs: any[] = await client.salesTripLog.findMany({
        where: { tripId: trip.id, action: { in: ['sale', 'void', 'return', 'return_cancel'] } },
        select: { action: true, metadata: true, createdAt: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
    const thuTu: string[] = []
    const daCo = new Set<string>()
    const tienMatLucBan = new Map<string, number>()
    const huyTrenXe = new Set<string>()
    let soCapNhatTrenXe = 0
    const hoanTrenXe = new Map<string, number>()
    let soGhiNhanh = 0
    let tienGhiNhanh = 0
    for (const l of logs) {
        let m: any
        try { m = JSON.parse(String(l.metadata || '{}')) } catch { continue } // nhật ký cũ metadata không phải JSON
        const loai = String(l.action || 'sale')
        const id = m?.transactionId ? String(m.transactionId) : ''
        if (!id) {
            if (loai === 'sale' && Number(m?.revenue) > 0) { soGhiNhanh++; tienGhiNhanh += Number(m.revenue) || 0 }
            continue
        }
        if (loai === 'void') {
            if (!huyTrenXe.has(id) && m.capNhatThanh) soCapNhatTrenXe++
            huyTrenXe.add(id)
        } else if (loai === 'return' || loai === 'return_cancel') {
            const coSoTienMat = m.cashRefund !== undefined && m.cashRefund !== null && Number.isFinite(Number(m.cashRefund))
            const hoan = coSoTienMat
                ? Math.max(0, Number(m.cashRefund))
                : Math.max(0, (Number(m.refund) || 0) - (Number(m.debtReduction) || 0))
            hoanTrenXe.set(id, (hoanTrenXe.get(id) || 0) + (loai === 'return' ? hoan : -hoan))
        } else {
            if (!daCo.has(id)) { daCo.add(id); thuTu.push(id) }
            if (m.tienMat !== undefined && m.tienMat !== null && Number.isFinite(Number(m.tienMat))) {
                tienMatLucBan.set(id, Math.max(0, Number(m.tienMat)))
            }
        }
    }
    const idConHieuLuc = thuTu.filter(id => !huyTrenXe.has(id))
    const donDb: any[] = idConHieuLuc.length > 0
        ? await client.transaction.findMany({
            where: { id: { in: idConHieuLuc } },
            select: { id: true, receiptNumber: true, total: true, createdAt: true, status: true, amountReceived: true, payments: { select: { type: true, amount: true } } },
        })
        : []
    const theoId = new Map(donDb.map((d: any) => [String(d.id), d]))
    let phaiNop = 0
    let hoanTien = 0
    let soDonTinhLai = 0
    const donHang: Array<{ id: string; receiptNumber: string; total: number; createdAt: any; status: string; tienMat: number; huyOCuaHang: boolean }> = []
    for (const id of idConHieuLuc) {
        const d = theoId.get(id)
        if (!d) continue // đơn đã bị xoá cứng — không còn gì để tính
        let tm = tienMatLucBan.get(id)
        if (tm === undefined) { tm = tienMatCuaThanhToan(d.payments, d.total, d); soDonTinhLai++ }
        const hoan = Math.min(tm, hoanTrenXe.get(id) || 0)
        hoanTien += hoan
        phaiNop += tm - hoan
        donHang.push({
            id, receiptNumber: String(d.receiptNumber || ''), total: Math.round(Number(d.total) || 0), createdAt: d.createdAt,
            status: String(d.status || ''), tienMat: Math.round(tm - hoan),
            // Huỷ ở CỬA HÀNG (không qua nhật ký chuyến) — tài xế vẫn phải nộp tiền đã thu (soát xe UX #6)
            huyOCuaHang: String(d.status || '') === 'voided',
        })
    }
    donHang.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    // Không có vết đơn nào mà chuyến có doanh thu (đơn bán trước khi POS ghi nhật ký chuyến) ⇒ KHÔNG tính được
    const truyDuoc = thuTu.length > 0 || Math.round(Number(trip.totalRevenue) || 0) <= 0
    return {
        donHang,
        phaiNop: Math.round(phaiNop),
        hoanTien: Math.round(hoanTien),
        soHuyTrenXe: huyTrenXe.size - soCapNhatTrenXe,
        soCapNhatTrenXe,
        soDonTinhLai,
        soGhiNhanh,
        tienGhiNhanh: Math.round(tienGhiNhanh),
        truyDuoc,
    }
}

/** Tiền thực nộp: cột actualCash (02/12/2026); chuyến cũ còn ghi trong notes «Tiền thực nộp: X đ» ⇒ lấy dòng CUỐI (lần đếm
 *  sau cùng thắng — trước đây đọc dòng ĐẦU, đếm lại không đổi được số; soát xe #7). Chưa đếm ⇒ null, KHÔNG phải 0. */
function tienThucNop(trip: any): number | null {
    if (trip?.actualCash !== undefined && trip?.actualCash !== null && Number.isFinite(Number(trip.actualCash))) {
        return Math.round(Number(trip.actualCash))
    }
    const cac = [...String(trip?.notes || '').matchAll(/Tiền thực nộp:\s*([\d.,]+)/g)]
    if (cac.length === 0) return null
    const n = Number(cac[cac.length - 1][1].replace(/[.,]/g, ''))
    return Number.isFinite(n) ? n : null
}

/** Tiền phải nộp hiển thị: chuyến ĐÃ ĐÓNG có ảnh chụp lúc đóng ⇒ dùng ảnh chụp (khách trả nợ ở quầy tuần sau không làm
 *  chuyến cũ "thiếu" thêm); còn lại tính sống. */
async function tienPhaiNop(client: any, trip: any): Promise<{ phaiNop: number | null; laAnhChup: boolean; chiTiet: Awaited<ReturnType<typeof tienCuaChuyen>> | null }> {
    if (trip.status === 'closed' && trip.expectedCash !== null && trip.expectedCash !== undefined) {
        return { phaiNop: Math.round(Number(trip.expectedCash) || 0), laAnhChup: true, chiTiet: null }
    }
    const chiTiet = await tienCuaChuyen(client, trip)
    return { phaiNop: chiTiet.truyDuoc ? chiTiet.phaiNop : null, laAnhChup: false, chiTiet }
}

/* SỐ ĐẾM hàng mang về — gộp các lần đối soát kể từ lần «tiếp tục chuyến» gần nhất (tiếp tục bán ⇒ số đếm cũ hết giá trị).
 * Lần đếm sau đè lần trước theo từng mặt hàng. Mặt hàng KHÔNG có trong số đếm = chưa đếm ⇒ lúc đóng lấy theo tồn hệ thống
 * của kho xe (như trước). Cột actualQty / damagedQty mặc định 0 nên không phân biệt được "đếm 0" với "chưa đếm" ⇒ đọc
 * nhật ký 'reconcile' (metadata.daDem). */
async function docSoDem(client: any, tripId: string): Promise<Map<string, { tot: number; hu: number }>> {
    const logs: any[] = await client.salesTripLog.findMany({
        where: { tripId, action: { in: ['reconcile', 'resume'] } },
        select: { action: true, metadata: true, createdAt: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
    const dem = new Map<string, { tot: number; hu: number }>()
    for (const l of logs) {
        if (l.action === 'resume') { dem.clear(); continue }
        let m: any
        try { m = JSON.parse(String(l.metadata || '{}')) } catch { continue }
        for (const d of Array.isArray(m?.daDem) ? m.daDem : []) {
            if (!d?.productId) continue
            dem.set(String(d.productId), {
                tot: Math.max(0, Math.round(Number(d.tot) || 0)),
                hu: Math.max(0, Math.round(Number(d.hu) || 0)),
            })
        }
    }
    return dem
}

/* PHƯƠNG ÁN ĐÓNG CHUYẾN theo số đếm (02/12/2026, soát xe #1) — hàm THUẦN, dùng chung cho xem trước (tổng kết) và lúc đóng.
 * Trước đây đóng chuyến dồn TỒN HỆ THỐNG của kho xe về kho chính, bỏ qua số tài xế đếm: hàng mất biến mất khỏi sổ mà không
 * ai biết, hàng hư thành hàng bán được. Giờ với mỗi mặt hàng (R = còn trên xe theo hệ thống):
 *   đã đếm  : tốt = số đếm tốt → kho chính; hư = số đếm hư → kho hư hỏng (có phiếu chuyển); R − tốt − hư > 0 ⇒ THIẾU,
 *             < 0 ⇒ THỪA — mỗi bên một dòng thẻ kho điều chỉnh + bút toán (Nợ 1381 / Có 156 hoặc Nợ 156 / Có 3381).
 *   chưa đếm: tốt = R (như cũ), không hư / thiếu / thừa. */
interface DongDong {
    productId: string; productName: string; productSku: string | null
    trenXe: number; daDem: boolean; tot: number; hu: number; thieu: number; thua: number
}
function phuongAnDong(
    trenXe: Array<{ productId: string; productName?: string | null; productSku?: string | null; quantity: number }>,
    dem: Map<string, { tot: number; hu: number }>,
    dongChuyen: Array<{ productId: string; productName?: string | null; productSku?: string | null }>,
): DongDong[] {
    const ten = new Map<string, { productName: string; productSku: string | null }>()
    for (const d of dongChuyen) ten.set(String(d.productId), { productName: String(d.productName || ''), productSku: d.productSku || null })
    for (const r of trenXe) if (!ten.has(String(r.productId))) ten.set(String(r.productId), { productName: String(r.productName || ''), productSku: r.productSku || null })
    const conLai = new Map<string, number>()
    for (const r of trenXe) conLai.set(String(r.productId), (conLai.get(String(r.productId)) || 0) + (Number(r.quantity) || 0))
    const ma = [...new Set([...conLai.keys(), ...dem.keys()])]
    const ra: DongDong[] = []
    for (const p of ma) {
        const r = Math.max(0, Math.round(conLai.get(p) || 0))
        const d = dem.get(p)
        const tot = d ? d.tot : r
        const hu = d ? d.hu : 0
        if (r === 0 && tot === 0 && hu === 0) continue
        ra.push({
            productId: p, productName: ten.get(p)?.productName || '', productSku: ten.get(p)?.productSku || null,
            trenXe: r, daDem: !!d, tot, hu,
            thieu: Math.max(0, r - tot - hu),
            thua: Math.max(0, tot + hu - r),
        })
    }
    return ra.sort((a, b) => a.productName.localeCompare(b.productName, 'vi'))
}

const NHAN_TRANG_THAI_PUBLIC = ['loading', 'active', 'paused', 'reconciling', 'closed', 'cancelled']

// ═════════════════════════════════════════════════════════════════════════════
// GET /api/sales-trips
// ═════════════════════════════════════════════════════════════════════════════
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const { status, vehicleId, search, page = '1', pageSize = '20' } = req.query

        const where: any = scopeFilter(req)
        if (vehicleId) where.vehicleId = String(vehicleId)
        if (search) {
            const q = String(search).trim()
            if (q) where.OR = [
                { code: { contains: q, mode: 'insensitive' } },
                { driverName: { contains: q, mode: 'insensitive' } },
                { salesUserName: { contains: q, mode: 'insensitive' } },
                { notes: { contains: q, mode: 'insensitive' } },
                { vehicle: { name: { contains: q, mode: 'insensitive' } } },
                { vehicle: { licensePlate: { contains: q, mode: 'insensitive' } } },
            ]
        }
        // Đếm theo trạng thái cho các thẻ lọc: CÙNG phạm vi + tìm kiếm, KHÔNG lọc trạng thái (giao diện cũ tự đếm trên 20 dòng
        // của trang đang xem — soát xe #17)
        const whereDem = { ...where }
        const statusFilter = statusFilterToDb(status ? String(status) : undefined)
        if (statusFilter !== undefined) where.status = statusFilter

        const pageNum = Math.max(1, parseInt(String(page)) || 1)
        const size = Math.max(1, Math.min(100, parseInt(String(pageSize)) || 20))

        // Tuần tự: pool mỗi cửa hàng nhỏ
        const total = await prisma.salesTrip.count({ where })
        const items = await prisma.salesTrip.findMany({
            where,
            include: TRIP_INCLUDE,
            orderBy: { createdAt: 'desc' },
            skip: (pageNum - 1) * size,
            take: size,
        })
        const nhom: any[] = await (prisma.salesTrip as any).groupBy({ by: ['status'], where: whereDem, _count: { _all: true } })
        const demTheoTrangThai: Record<string, number> = { all: 0 }
        for (const s of NHAN_TRANG_THAI_PUBLIC) demTheoTrangThai[s] = 0
        for (const g of nhom) {
            const s = publicTripStatus(String(g.status))
            const n = Number(g._count?._all) || 0
            demTheoTrangThai[s] = (demTheoTrangThai[s] || 0) + n
            demTheoTrangThai.all += n
        }

        res.json({
            success: true,
            data: {
                items: items.map(phangChuyen),
                total,
                page: pageNum,
                pageSize: size,
                totalPages: Math.ceil(total / size),
                demTheoTrangThai,
            },
        })
    } catch (err) {
        console.error('List sales trips error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ═════════════════════════════════════════════════════════════════════════════
// GET /api/sales-trips/:id
// 02/12/2026: kèm expectedCash / actualCash / cashShortage THẬT (soát xe #11 — web đọc ba trường này từ đây mà máy chủ không
// trả ⇒ «Dự kiến» luôn 0đ, mọi lần đếm đều «Thừa»).
// ═════════════════════════════════════════════════════════════════════════════
router.get('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const trip = await prisma.salesTrip.findFirst({
            where: scopeFilter(req, { id: String(req.params.id) }),
            include: TRIP_INCLUDE,
        })
        if (!trip) return res.status(404).json({ success: false, error: 'Không tìm thấy chuyến bán hàng' })
        const tien = await tienPhaiNop(prisma, trip)
        const thucNop = tienThucNop(trip)
        res.json({
            success: true,
            data: phangChuyen({ ...trip, expectedCash: tien.phaiNop, actualCash: thucNop }),
        })
    } catch (err) {
        console.error('Get sales trip error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ═════════════════════════════════════════════════════════════════════════════
// GET /api/sales-trips/:id/summary — bảng tổng kết chuyến
//
// Bốn chỗ dễ nói sai, đã xử lý riêng:
//  1. THIẾU HỤT chỉ có nghĩa SAU khi đã đếm hàng về (chuyến ở trạng thái đối soát hoặc đã đóng). Trước đó hàng chưa bán vẫn
//     đang nằm trên xe — hiện nó lên là vu cho nhân viên làm mất hàng.
//  2. TIỀN THỰC NỘP: cột actualCash (02/12/2026; chuyến cũ đọc notes). Chưa đếm thì null để giao diện hiện "chưa đếm",
//     KHÔNG trả 0 — trả 0 sẽ thành "thiếu toàn bộ tiền hàng".
//  3. DANH SÁCH ĐƠN + TIỀN MẶT PHẢI NỘP: tienCuaChuyen (một hàm cho mọi màn). Chuyến đã đóng dùng ảnh chụp lúc đóng.
//  4. XEM TRƯỚC ĐÓNG CHUYẾN (dongChuyen): đúng phương án máy chủ sẽ làm khi bấm Đóng — tốt về kho chính, hư về kho hư hỏng,
//     thiếu / thừa ghi thẻ kho. Chỉ có khi chuyến chưa đóng.
// ═════════════════════════════════════════════════════════════════════════════
router.get('/:id/summary', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const trip = await prisma.salesTrip.findFirst({
            where: scopeFilter(req, { id: String(req.params.id) }),
            include: TRIP_INCLUDE,
        })
        if (!trip) return res.status(404).json({ success: false, error: 'Không tìm thấy chuyến bán hàng' })

        const daDemHang = ['reconciling', 'closed'].includes(String(trip.status))
        const conMo = !['closed', 'cancelled'].includes(String(trip.status))
        const ghiChu: string[] = []

        // Tồn THẬT trên xe + số đếm (chỉ khi chuyến còn mở — đóng / huỷ rồi thì kho xe đã về 0)
        const trenXe: any[] = conMo
            ? await prisma.warehouseStock.findMany({
                where: { warehouseId: trip.warehouseId },
                select: { productId: true, productName: true, productSku: true, quantity: true },
            })
            : []
        const soDem = conMo ? await docSoDem(prisma, trip.id) : new Map<string, { tot: number; hu: number }>()
        const trenXeTheoMa = new Map(trenXe.map((r: any) => [String(r.productId), Number(r.quantity) || 0]))

        const items = (trip.items || []).map((it: any) => {
            const loaded = Number(it.loadedQty) || 0
            const sold = Number(it.soldQty) || 0
            const returned = Number(it.returnedQty) || 0
            const damaged = Number(it.damagedQty) || 0
            const actual = Number(it.actualQty) || 0
            /* returnedQty đã bao gồm cả hàng hỏng (lúc đối soát ghi returned = tốt + hư), nên KHÔNG trừ damaged thêm lần nữa.
             * Đang đối soát: CHỈ dòng đã đếm mới có returnedQty — dòng chưa đếm returned = 0 nên bản trước tính cả hàng còn
             * nằm trên xe thành «thiếu» (03/12/2026). Đã đóng thì mọi dòng đều đã ghi số về (đóng lấy theo số máy). */
            const daDemDong = String(trip.status) === 'closed' || soDem.has(String(it.productId))
            const thieu = daDemHang && daDemDong ? Math.max(0, loaded - sold - returned) : 0
            return {
                productId: String(it.productId),
                productName: String(it.productName || ''),
                sku: it.productSku || undefined,
                loaded, sold, damaged, actual,
                shortage: thieu,
                revenue: Math.round(sold * (Number(it.unitPrice) || 0)),
                // Còn trên xe theo hệ thống (chuyến còn mở) — ô đếm điền sẵn số này
                onVehicle: conMo ? Math.max(0, Math.round(trenXeTheoMa.get(String(it.productId)) || 0)) : null,
                daDem: soDem.has(String(it.productId)),
            }
        })
        if (items.some((i: any) => i.revenue > 0)) {
            ghiChu.push('Doanh thu từng mặt hàng tính theo đơn giá gần nhất của chuyến — nếu trong chuyến có bán nhiều mức giá thì con số này là xấp xỉ. Doanh thu tổng lấy từ tiền thật của đơn (gồm cả dịch vụ — dịch vụ không nằm trên xe nên không có dòng mặt hàng) nên vẫn chính xác.')
        }
        if (!daDemHang && conMo) {
            ghiChu.push('Chuyến chưa đối soát nên chưa tính thiếu hụt — hàng chưa bán vẫn đang nằm trên xe, không phải mất.')
        }

        // ── Đơn đã bán + tiền mặt phải nộp ──────────────────────────────────
        const chiTiet = await tienCuaChuyen(prisma, trip)
        const laAnhChup = trip.status === 'closed' && trip.expectedCash !== null && trip.expectedCash !== undefined
        const phaiNop = laAnhChup ? Math.round(Number(trip.expectedCash) || 0) : (chiTiet.truyDuoc ? chiTiet.phaiNop : null)
        if (chiTiet.soHuyTrenXe > 0) {
            ghiChu.push(`${chiTiet.soHuyTrenXe} đơn đã huỷ ngay trên xe — không tính vào danh sách đơn và tiền mặt phải nộp; hàng của các đơn đó đã lên lại xe.`)
        }
        if (chiTiet.soCapNhatTrenXe > 0) {
            ghiChu.push(`${chiTiet.soCapNhatTrenXe} phiếu đã cập nhật ngay trên xe — chỉ tính phiếu mới; phiếu cũ không vào danh sách đơn và tiền mặt phải nộp.`)
        }
        if (chiTiet.hoanTien > 0) {
            ghiChu.push(`Đã trừ ${chiTiet.hoanTien.toLocaleString('vi-VN')}đ hoàn tiền mặt cho khách trả hàng ngay trên xe khỏi tiền mặt phải nộp.`)
        }
        const soHuyOCuaHang = chiTiet.donHang.filter(d => d.huyOCuaHang).length
        if (soHuyOCuaHang > 0) {
            ghiChu.push(`${soHuyOCuaHang} đơn của chuyến đã huỷ ở cửa hàng (không phải trên xe) — vẫn tính vào tiền phải nộp: tài xế đã thu tiền, cửa hàng hoàn cho khách bằng két của mình.`)
        }
        if (chiTiet.soDonTinhLai > 0 && !laAnhChup) {
            ghiChu.push(`${chiTiet.soDonTinhLai} đơn bán trước khi chuyến lưu tiền mặt lúc bán — tiền mặt của các đơn đó tính theo thanh toán hiện có, có thể lẫn cả tiền khách trả nợ sau ở cửa hàng.`)
        }
        if (chiTiet.soGhiNhanh > 0) {
            ghiChu.push(`${chiTiet.soGhiNhanh} lượt «ghi nhanh số bán» (không hoá đơn, ${chiTiet.tienGhiNhanh.toLocaleString('vi-VN')}đ) — không tính vào tiền mặt phải nộp vì không biết khách trả bằng gì.`)
        }
        if (!chiTiet.truyDuoc && !laAnhChup) {
            ghiChu.push('Chuyến này chưa có vết từng đơn nên chưa liệt kê được danh sách hoá đơn và chưa tính được tiền mặt phải nộp. Doanh thu tổng vẫn đúng.')
        }
        if (laAnhChup) {
            ghiChu.push('Tiền mặt phải nộp là số chốt lúc đóng chuyến — khách trả nợ ở cửa hàng sau đó không làm đổi số này.')
        }

        const thucNop = tienThucNop(trip)
        const dongChuyen = conMo ? phuongAnDong(trenXe, soDem, trip.items || []) : []

        const tong = (f: (i: any) => number) => items.reduce((s: number, i: any) => s + f(i), 0)
        res.json({
            success: true,
            data: {
                trip: phangChuyen({ ...trip, expectedCash: phaiNop, actualCash: thucNop }),
                totals: {
                    revenue: Math.round(Number(trip.totalRevenue) || 0),
                    itemsLoaded: tong(i => i.loaded),
                    itemsSold: tong(i => i.sold),
                    itemsDamaged: tong(i => i.damaged),
                    itemsShortage: tong(i => i.shortage),
                    transactionCount: chiTiet.donHang.length,
                    expectedCash: phaiNop,
                    actualCash: thucNop,
                    cashShortage: phaiNop !== null && thucNop !== null ? Math.round(phaiNop - thucNop) : null,
                    cashCountedAt: trip.cashCountedAt ?? null,
                    cashCountedBy: trip.cashCountedBy ?? null,
                },
                items,
                // Đủ mọi đơn (không còn cắt 50 — soát xe #17); mỗi đơn kèm tiền mặt tính cho chuyến
                transactions: chiTiet.donHang,
                dongChuyen,
                daDoiSoat: daDemHang,
                ghiChu,
            },
        })
    } catch (err) {
        console.error('Get sales trip summary error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ═════════════════════════════════════════════════════════════════════════════
// POST /api/sales-trips — create trip + (optional) initial load
// ═════════════════════════════════════════════════════════════════════════════
router.post(
    '/',
    authMiddleware,
    requireRole(...TRIP_OPERATOR_ROLES),
    validate(CreateSalesTripSchema),
    async (req: AuthRequest, res: Response) => {
        try {
            const prisma = req.storePrisma! as any
            const { vehicleId, plannedDate, notes, items, driverId, driverName } = req.body

            // Resolve vehicle within branch scope
            const branchScope = getBranchFilter(req as any)
            const vehicle = await prisma.vehicle.findFirst({ where: { id: vehicleId, ...branchScope } })
            if (!vehicle) return res.status(404).json({ success: false, error: 'Không tìm thấy xe' })
            if (!VEHICLE_AVAILABLE_STATUSES.has(vehicle.status)) {
                return res.status(400).json({
                    success: false,
                    error: `Xe đang ở trạng thái "${vehicle.status}", không thể tạo chuyến mới`,
                })
            }

            // Block if vehicle already has an open trip
            const openTrip = await prisma.salesTrip.findFirst({
                where: { vehicleId, status: { in: OPEN_TRIP_STATUSES } },
                select: { id: true, code: true, status: true },
            })
            if (openTrip) {
                return res.status(409).json({
                    success: false,
                    error: `Xe đang ở trong chuyến ${openTrip.code} (${publicTripStatus(openTrip.status)})`,
                })
            }

            // Ensure mobile warehouse for this vehicle
            const warehouse = await ensureVehicleWarehouse(prisma, vehicle)

            // Validate stock for any initial-load items
            const inputItems: any[] = Array.isArray(items) ? items : []
            const productMap = inputItems.length
                ? await loadProducts(prisma, inputItems.map(i => i.productId))
                : new Map<string, any>()
            for (const it of inputItems) {
                const p = productMap.get(it.productId)
                if (!p) return res.status(400).json({ success: false, error: `Sản phẩm không tồn tại: ${it.productId}` })
                if (laDichVu(p)) return res.status(400).json({ success: false, error: loiChatDichVu(p) })
                if ((p.stock || 0) < it.quantity) {
                    return res.status(400).json({
                        success: false,
                        error: `Không đủ tồn kho chính cho "${p.name}" (cần ${it.quantity}, còn ${p.stock || 0})`,
                    })
                }
            }

            const branchId = getBranchId(req) || null
            const callerName = await tenNguoi(prisma, req)
            /* TÀI XẾ (02/12/2026, soát xe UX #4): chọn từ danh sách nhân viên ⇒ tên tra lại trong CSDL, không tin tên client gửi.
             * Chỉ gõ tên (tài xế thuê ngoài) ⇒ không gắn mã người. Không chọn gì ⇒ tài xế được giao cho xe (như cũ). */
            let taiXeId: string | null = vehicle.assignedDriverId ?? null
            let taiXeTen: string | null = vehicle.assignedDriverName ?? null
            if (driverId) {
                const nguoiLai = await prisma.user.findUnique({
                    where: { id: String(driverId) }, select: { id: true, name: true, email: true },
                }).catch(() => null)
                if (!nguoiLai) return res.status(400).json({ success: false, error: 'Không tìm thấy nhân viên được chọn làm tài xế' })
                taiXeId = nguoiLai.id
                taiXeTen = (nguoiLai.name && String(nguoiLai.name).trim()) || nguoiLai.email || null
            } else if (driverName && String(driverName).trim()) {
                taiXeId = null
                taiXeTen = String(driverName).trim()
            }
            const initialStatus: TripStatus = 'loading'
            const totalLoaded = inputItems.reduce((s, it) => s + (it.quantity || 0), 0)

            // Wrap the whole create-trip transaction in a code-collision retry.
            // The sequence used by nextTripCode starts at 1, so on stores that
            // had trips before the sequence was introduced it can hand out
            // codes that already exist. On retry, nextval advances past the
            // colliding number; the transaction rolled back so no stock moves
            // are duplicated.
            const trip = await withCodeCollisionRetry<any>(() => prisma.$transaction(async (tx: any) => {
                const code = await nextTripCode(tx)

                const created = await tx.salesTrip.create({
                    data: {
                        code,
                        vehicleId: vehicle.id,
                        warehouseId: warehouse.id,
                        status: initialStatus,
                        driverId: taiXeId,
                        driverName: taiXeTen,
                        salesUserId: req.user!.userId,
                        salesUserName: callerName,
                        branchId,
                        plannedDate: plannedDate ? new Date(plannedDate) : null,
                        notes: notes || null,
                        totalLoaded,
                        items: {
                            create: inputItems.map((it: any) => {
                                const p = productMap.get(it.productId)
                                return {
                                    productId: it.productId,
                                    productName: p.name,
                                    productSku: p.sku || null,
                                    loadedQty: it.quantity,
                                    unitPrice: it.unitPrice ?? p.sellingPrice ?? 0,
                                    notes: it.notes || null,
                                }
                            }),
                        },
                    },
                    include: TRIP_INCLUDE,
                })

                // Apply load: main stock → vehicle warehouse
                if (inputItems.length > 0) {
                    // 1) Stock-transfer record (main → vehicle warehouse)
                    const transferCode = await nextTransferCode(tx)
                    await tx.stockTransfer.create({
                        data: {
                            code: transferCode,
                            fromWarehouseId: null,
                            toWarehouseId: warehouse.id,
                            status: 'completed',
                            reason: 'sales_trip_load',
                            notes: `Chất hàng lên xe cho chuyến ${created.code}`,
                            branchId,
                            userId: req.user!.userId,
                            userName: callerName,
                            totalQuantity: totalLoaded,
                            items: {
                                create: inputItems.map((it: any) => {
                                    const p = productMap.get(it.productId)
                                    return {
                                        productId: it.productId,
                                        productName: p.name,
                                        productSku: p.sku || null,
                                        quantity: it.quantity,
                                    }
                                }),
                            },
                        },
                    })

                    // 2) Move stock: hàng rời quầy lên xe = rời hàng bán được. Trừ CẢ
                    //    Product.stock LẪN kho main (guard gte), rồi tăng WarehouseStock[kho xe].
                    for (const it of inputItems) {
                        const p = productMap.get(it.productId)
                        await decrementSellableGuarded(tx, it.productId, branchId, it.quantity, p.name)
                        await tx.warehouseStock.upsert({
                            where: { warehouseId_productId: { warehouseId: warehouse.id, productId: it.productId } },
                            update: { quantity: { increment: it.quantity }, productName: p.name, productSku: p.sku || null },
                            create: {
                                warehouseId: warehouse.id,
                                productId: it.productId,
                                productName: p.name,
                                productSku: p.sku || null,
                                quantity: it.quantity,
                            },
                        })
                    }
                }

                // Mark vehicle as in_use from the moment a trip is created
                await tx.vehicle.update({
                    where: { id: vehicle.id },
                    data: { status: VEHICLE_BUSY_STATUS },
                })

                // Log trip creation
                await logTripAction(tx, created.id, 'create', req.user!.userId, callerName, notes || null, {
                    vehicleId: vehicle.id,
                    itemCount: inputItems.length,
                    totalLoaded,
                })

                return created
            }, { maxWait: 10_000, timeout: 30_000 }))

            res.status(201).json({ success: true, data: phangChuyen(trip) })
        } catch (err: any) {
            if (err instanceof TripConflictError) {
                return res.status(409).json({ success: false, error: err.message })
            }
            console.error('Create sales trip error:', err)
            res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
        }
    },
)

// ═════════════════════════════════════════════════════════════════════════════
// POST|PUT /api/sales-trips/:id/load — add more stock to an existing trip
// (allowed while trip is loading / active / paused)
//
// 02/12/2026 (soát xe #16): chốt trạng thái chuyến TRONG giao dịch (updateMany có điều kiện) — trước đây chỉ soát lúc đọc rồi
// cuối giao dịch GHI LẠI trạng thái đọc từ trước ⇒ chuyến vừa chuyển sang đối soát / đóng vẫn nhận hàng và bị lật trạng thái
// ngược lại. Thứ tự khoá giống đường bán trên xe (kho xe → dòng chuyến → chuyến) để hai lệnh chạm nhau thì chờ nhau chứ không
// khoá chéo.
// ═════════════════════════════════════════════════════════════════════════════
const loadHandler = async (req: AuthRequest, res: Response) => {
        try {
            const prisma = req.storePrisma! as any
            const tripId = String(req.params.id)
            const { items } = req.body as { items: Array<{ productId: string; quantity: number; unitPrice?: number; notes?: string }> }

            const trip = await prisma.salesTrip.findFirst({
                where: scopeFilter(req, { id: tripId }),
                include: { items: true },
            })
            if (!trip) return res.status(404).json({ success: false, error: 'Không tìm thấy chuyến bán hàng' })
            if (!LOAD_ALLOWED_STATUSES.includes(trip.status)) {
                return res.status(400).json({
                    success: false,
                    error: `Chỉ chất hàng được khi chuyến đang chất hàng, đang chạy hoặc tạm dừng (hiện tại: ${publicTripStatus(trip.status)})`,
                })
            }

            const productMap = await loadProducts(prisma, items.map(i => i.productId))
            // Cùng một mã gửi hai dòng ⇒ soát tồn theo TỔNG (trước đây soát từng dòng nên lọt quá tồn)
            const canTheoMa = new Map<string, number>()
            for (const it of items) canTheoMa.set(it.productId, (canTheoMa.get(it.productId) || 0) + (it.quantity || 0))
            for (const [maSp, can] of canTheoMa) {
                const p = productMap.get(maSp)
                if (!p) return res.status(400).json({ success: false, error: `Sản phẩm không tồn tại: ${maSp}` })
                if (laDichVu(p)) return res.status(400).json({ success: false, error: loiChatDichVu(p) })
                if ((p.stock || 0) < can) {
                    return res.status(400).json({
                        success: false,
                        error: `Không đủ tồn kho chính cho "${p.name}" (cần ${can}, còn ${p.stock || 0})`,
                    })
                }
            }

            const totalAdded = items.reduce((s, it) => s + (it.quantity || 0), 0)
            const branchId = trip.branchId || getBranchId(req) || null
            const callerName = await tenNguoi(prisma, req)

            const updated = await withCodeCollisionRetry<any>(() => prisma.$transaction(async (tx: any) => {
                // Stock transfer record
                const transferCode = await nextTransferCode(tx)
                await tx.stockTransfer.create({
                    data: {
                        code: transferCode,
                        fromWarehouseId: null,
                        toWarehouseId: trip.warehouseId,
                        status: 'completed',
                        reason: 'sales_trip_load',
                        notes: `Bổ sung hàng lên xe cho chuyến ${trip.code}`,
                        branchId,
                        userId: req.user!.userId,
                        userName: callerName,
                        totalQuantity: totalAdded,
                        items: {
                            create: items.map(it => {
                                const p = productMap.get(it.productId)
                                return {
                                    productId: it.productId,
                                    productName: p.name,
                                    productSku: p.sku || null,
                                    quantity: it.quantity,
                                }
                            }),
                        },
                    },
                })

                // Move stock: rời quầy lên xe = rời hàng bán được → tăng WarehouseStock[kho xe], trừ Product.stock +
                // kho main (guard gte — thiếu là huỷ cả lệnh).
                for (const it of items) {
                    const p = productMap.get(it.productId)
                    await tx.warehouseStock.upsert({
                        where: { warehouseId_productId: { warehouseId: trip.warehouseId, productId: it.productId } },
                        update: { quantity: { increment: it.quantity }, productName: p.name, productSku: p.sku || null },
                        create: {
                            warehouseId: trip.warehouseId,
                            productId: it.productId,
                            productName: p.name,
                            productSku: p.sku || null,
                            quantity: it.quantity,
                        },
                    })
                    await decrementSellableGuarded(tx, it.productId, branchId, it.quantity, p.name)

                    // Update trip item (upsert pattern)
                    await tx.salesTripItem.upsert({
                        where: { tripId_productId: { tripId: trip.id, productId: it.productId } },
                        update: {
                            loadedQty: { increment: it.quantity },
                            unitPrice: it.unitPrice ?? undefined,
                        },
                        create: {
                            tripId: trip.id,
                            productId: it.productId,
                            productName: p.name,
                            productSku: p.sku || null,
                            loadedQty: it.quantity,
                            unitPrice: it.unitPrice ?? p.sellingPrice ?? 0,
                            notes: it.notes || null,
                        },
                    })
                }

                // GIÀNH chuyến (cuối cùng — xem ghi chú đầu mục): chuyến phải VẪN chất hàng / chạy / tạm dừng lúc ghi
                const gianh = await tx.salesTrip.updateMany({
                    where: { id: trip.id, status: { in: LOAD_ALLOWED_STATUSES } },
                    data: { totalLoaded: { increment: totalAdded } },
                })
                if (gianh.count !== 1) {
                    throw new TripConflictError(`Chuyến ${trip.code} vừa chuyển sang đối soát / đóng / huỷ ở thao tác khác — không chất thêm được.`)
                }
                // Tên trạng thái cũ 'planned' / 'loaded' ⇒ chuẩn hoá về 'loading' (chỉ đổi đúng hai tên cũ, không đè trạng thái khác)
                await tx.salesTrip.updateMany({
                    where: { id: trip.id, status: { in: ['planned', 'loaded'] } },
                    data: { status: 'loading' },
                })

                // Log load action
                await logTripAction(tx, trip.id, 'load', req.user!.userId, callerName, null, {
                    items: items.map(it => ({ productId: it.productId, quantity: it.quantity })),
                    totalAdded,
                })

                return tx.salesTrip.findUnique({ where: { id: trip.id }, include: TRIP_INCLUDE })
            }, { maxWait: 10_000, timeout: 30_000 }))

            res.json({ success: true, data: phangChuyen(updated) })
        } catch (err: any) {
            if (err instanceof TripConflictError) {
                return res.status(409).json({ success: false, error: err.message })
            }
            console.error('Load sales trip error:', err)
            res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
        }
}

router.post(
    '/:id/load',
    authMiddleware,
    requireRole(...TRIP_OPERATOR_ROLES),
    validate(LoadSalesTripSchema),
    loadHandler,
)
router.put(
    '/:id/load',
    authMiddleware,
    requireRole(...TRIP_OPERATOR_ROLES),
    validate(LoadSalesTripSchema),
    loadHandler,
)

// ═════════════════════════════════════════════════════════════════════════════
// PUT /api/sales-trips/:id/unload — dỡ một phần hàng khỏi xe về kho chính mà không đóng chuyến.
// Mirrors /load in reverse: decrement vehicle stock, decrement loadedQty + totalLoaded, increment main Product.stock,
// log a StockTransfer.
//
// 02/12/2026: dỡ được cả khi chuyến ĐANG CHẤT HÀNG (chất nhầm — soát xe UX #3); "còn trên xe" lấy theo TỒN KHO XE thật
// (không phải chất − bán); trừ kho xe bằng updateMany có điều kiện TRONG giao dịch + giành trạng thái chuyến (soát xe #16 —
// trước đây soát ngoài giao dịch ⇒ bấm hai lần dỡ hai lần, kho xe âm).
// ═════════════════════════════════════════════════════════════════════════════
const unloadHandler = async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const tripId = String(req.params.id)
        const { items, notes } = req.body as {
            items: Array<{ productId: string; quantity: number }>
            notes?: string
        }

        const trip = await prisma.salesTrip.findFirst({
            where: scopeFilter(req, { id: tripId }),
            include: { items: true },
        })
        if (!trip) return res.status(404).json({ success: false, error: 'Không tìm thấy chuyến bán hàng' })
        if (!LOAD_ALLOWED_STATUSES.includes(trip.status)) {
            return res.status(400).json({
                success: false,
                error: `Chỉ dỡ hàng khỏi xe khi chuyến đang chất hàng, đang chạy hoặc tạm dừng (hiện tại: ${publicTripStatus(trip.status)})`,
            })
        }

        // Gộp dòng trùng mã; soát theo tồn kho xe (đọc trước cho câu báo lỗi rõ — chốt thật nằm trong giao dịch).
        // Dịch vụ không có dòng chuyến (không chất lên xe) nên rơi vào "không có trong chuyến".
        const tripItemMap = new Map<string, any>(trip.items.map((ti: any) => [ti.productId, ti]))
        const doTheoMa = new Map<string, number>()
        for (const it of items) doTheoMa.set(it.productId, (doTheoMa.get(it.productId) || 0) + (it.quantity || 0))
        const trenXe: any[] = await prisma.warehouseStock.findMany({
            where: { warehouseId: trip.warehouseId, productId: { in: [...doTheoMa.keys()] } },
            select: { productId: true, quantity: true },
        })
        const conTrenXe = new Map(trenXe.map((r: any) => [String(r.productId), Math.max(0, Number(r.quantity) || 0)]))
        for (const [maSp, sl] of doTheoMa) {
            const ti = tripItemMap.get(maSp)
            if (!ti) {
                return res.status(400).json({
                    success: false,
                    error: `Sản phẩm "${maSp}" không có trong chuyến — không thể dỡ`,
                })
            }
            const con = conTrenXe.get(maSp) || 0
            if (sl > con) {
                return res.status(400).json({
                    success: false,
                    error: `Trên xe chỉ còn ${con} "${ti.productName}" — không dỡ được ${sl}`,
                })
            }
        }

        const totalUnloaded = items.reduce((s, it) => s + (it.quantity || 0), 0)
        const branchId = trip.branchId || getBranchId(req) || null
        const callerName = await tenNguoi(prisma, req)

        const updated = await withCodeCollisionRetry<any>(() => prisma.$transaction(async (tx: any) => {
            // Audit: vehicle warehouse → main stock
            const transferCode = await nextTransferCode(tx)
            await tx.stockTransfer.create({
                data: {
                    code: transferCode,
                    fromWarehouseId: trip.warehouseId,
                    toWarehouseId: null,
                    status: 'completed',
                    reason: 'sales_trip_unload',
                    notes: `Dỡ hàng khỏi xe chuyến ${trip.code} về kho chính`,
                    branchId,
                    userId: req.user!.userId,
                    userName: callerName,
                    totalQuantity: totalUnloaded,
                    items: {
                        create: [...doTheoMa].map(([maSp, sl]) => {
                            const ti = tripItemMap.get(maSp)
                            return {
                                productId: maSp,
                                productName: ti.productName,
                                productSku: ti.productSku || null,
                                quantity: sl,
                            }
                        }),
                    },
                },
            })

            // Move stock back: kho xe −n (CÓ ĐIỀU KIỆN đủ hàng), dòng chuyến −n, hàng bán được (Product.stock + kho main) +n
            for (const [maSp, sl] of doTheoMa) {
                const tru = await tx.warehouseStock.updateMany({
                    where: { warehouseId: trip.warehouseId, productId: maSp, quantity: { gte: sl } },
                    data: { quantity: { decrement: sl } },
                })
                if (tru.count !== 1) {
                    throw new TripConflictError(`Trên xe không còn đủ "${tripItemMap.get(maSp)?.productName || maSp}" — vừa bán / dỡ ở thao tác khác. Tải lại rồi thử lại.`)
                }
                await tx.salesTripItem.updateMany({
                    where: { tripId: trip.id, productId: maSp },
                    data: { loadedQty: { decrement: sl } },
                })
                await adjustSellableStock(tx, maSp, branchId, sl)
            }

            // GIÀNH chuyến (cuối cùng — cùng thứ tự khoá với đường bán)
            const gianh = await tx.salesTrip.updateMany({
                where: { id: trip.id, status: { in: LOAD_ALLOWED_STATUSES } },
                data: {
                    totalLoaded: { decrement: totalUnloaded },
                    ...(notes ? { notes: `${trip.notes ? trip.notes + '\n' : ''}${notes}` } : {}),
                },
            })
            if (gianh.count !== 1) {
                throw new TripConflictError(`Chuyến ${trip.code} vừa chuyển sang đối soát / đóng / huỷ ở thao tác khác — không dỡ hàng được.`)
            }

            // Log unload action
            await logTripAction(tx, trip.id, 'unload', req.user!.userId, callerName, notes || null, {
                items: [...doTheoMa].map(([productId, quantity]) => ({ productId, quantity })),
                totalUnloaded,
            })

            return tx.salesTrip.findUnique({ where: { id: trip.id }, include: TRIP_INCLUDE })
        }, { maxWait: 10_000, timeout: 30_000 }))

        res.json({ success: true, data: phangChuyen(updated) })
    } catch (err: any) {
        if (err instanceof TripConflictError) {
            return res.status(409).json({ success: false, error: err.message })
        }
        console.error('Unload sales trip error:', err)
        res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
    }
}

router.put(
    '/:id/unload',
    authMiddleware,
    requireRole(...TRIP_OPERATOR_ROLES),
    validate(UnloadSalesTripSchema),
    unloadHandler,
)
router.post(
    '/:id/unload',
    authMiddleware,
    requireRole(...TRIP_OPERATOR_ROLES),
    validate(UnloadSalesTripSchema),
    unloadHandler,
)

// ═════════════════════════════════════════════════════════════════════════════
// POST|PUT /api/sales-trips/:id/start — begin the run (loading → active).
// Requires at least one item already loaded onto the vehicle. 02/12/2026: giành trạng thái trong giao dịch.
// ═════════════════════════════════════════════════════════════════════════════
const startHandler = async (req: AuthRequest, res: Response) => {
        try {
            const prisma = req.storePrisma! as any
            const tripId = String(req.params.id)

            const trip = await prisma.salesTrip.findFirst({
                where: scopeFilter(req, { id: tripId }),
            })
            if (!trip) return res.status(404).json({ success: false, error: 'Không tìm thấy chuyến bán hàng' })
            if (!LOADING_STATUSES.includes(trip.status)) {
                return res.status(400).json({
                    success: false,
                    error: `Chỉ bắt đầu được chuyến đang chất hàng (hiện tại: ${publicTripStatus(trip.status)})`,
                })
            }
            if ((trip.totalLoaded ?? 0) < 1) {
                return res.status(400).json({
                    success: false,
                    error: 'Chuyến chưa có hàng — chất hàng lên xe trước khi bắt đầu',
                })
            }
            const callerName = await tenNguoi(prisma, req)

            const updated = await prisma.$transaction(async (tx: any) => {
                const gianh = await tx.salesTrip.updateMany({
                    where: { id: trip.id, status: { in: LOADING_STATUSES }, totalLoaded: { gte: 1 } },
                    data: { status: 'active', startedAt: new Date() },
                })
                if (gianh.count !== 1) {
                    throw new TripConflictError(`Chuyến ${trip.code} vừa đổi ở thao tác khác (đã bắt đầu / huỷ / dỡ hết hàng) — tải lại trang.`)
                }
                await tx.vehicle.update({ where: { id: trip.vehicleId }, data: { status: VEHICLE_BUSY_STATUS } })
                await logTripAction(tx, trip.id, 'start', req.user!.userId, callerName)
                return tx.salesTrip.findUnique({ where: { id: trip.id }, include: TRIP_INCLUDE })
            })

            res.json({ success: true, data: phangChuyen(updated) })
        } catch (err: any) {
            if (err instanceof TripConflictError) {
                return res.status(409).json({ success: false, error: err.message })
            }
            console.error('Start sales trip error:', err)
            res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
        }
}

router.post('/:id/start', authMiddleware, requireRole(...TRIP_OPERATOR_ROLES), startHandler)
router.put('/:id/start', authMiddleware, requireRole(...TRIP_OPERATOR_ROLES), startHandler)

// ═════════════════════════════════════════════════════════════════════════════
// POST|PUT /api/sales-trips/:id/pause — tạm dừng chuyến (cuối ngày).
// Vehicle keeps stock, status → paused. Can resume next day. POS vẫn bán được vào chuyến tạm dừng (CHUYEN_DANG_BAN).
// ═════════════════════════════════════════════════════════════════════════════
const pauseHandler = async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const tripId = String(req.params.id)
        const { notes } = (req.body || {}) as { notes?: string }

        const trip = await prisma.salesTrip.findFirst({
            where: scopeFilter(req, { id: tripId }),
        })
        if (!trip) return res.status(404).json({ success: false, error: 'Không tìm thấy chuyến bán hàng' })
        if (trip.status !== 'active') {
            return res.status(400).json({
                success: false,
                error: `Chỉ tạm dừng được chuyến đang chạy (hiện tại: ${publicTripStatus(trip.status)})`,
            })
        }
        const callerName = await tenNguoi(prisma, req)

        const updated = await prisma.$transaction(async (tx: any) => {
            const gianh = await tx.salesTrip.updateMany({
                where: { id: trip.id, status: 'active' },
                data: {
                    status: 'paused',
                    pausedAt: new Date(),
                    ...(notes ? { notes: `${trip.notes ? trip.notes + '\n' : ''}${notes}` } : {}),
                },
            })
            if (gianh.count !== 1) throw new TripConflictError(`Chuyến ${trip.code} vừa đổi trạng thái ở thao tác khác — tải lại trang.`)
            await logTripAction(tx, trip.id, 'pause', req.user!.userId, callerName, notes || null)
            return tx.salesTrip.findUnique({ where: { id: trip.id }, include: TRIP_INCLUDE })
        })

        res.json({ success: true, data: phangChuyen(updated) })
    } catch (err: any) {
        if (err instanceof TripConflictError) {
            return res.status(409).json({ success: false, error: err.message })
        }
        console.error('Pause sales trip error:', err)
        res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
    }
}

router.post('/:id/pause', authMiddleware, requireRole(...TRIP_OPERATOR_ROLES), validate(PauseSalesTripSchema), pauseHandler)
router.put('/:id/pause', authMiddleware, requireRole(...TRIP_OPERATOR_ROLES), validate(PauseSalesTripSchema), pauseHandler)

// ═════════════════════════════════════════════════════════════════════════════
// POST|PUT /api/sales-trips/:id/resume — tiếp tục chuyến (tạm dừng → đang chạy).
// 02/12/2026 (soát xe UX #2): tiếp tục được cả từ ĐANG ĐỐI SOÁT (đếm xong mới thấy còn phải đi bán tiếp) — số đếm hàng và
// tiền đã đếm BỎ (bán tiếp thì số cũ sai), nhật ký 'resume' đánh dấu mốc để bước đóng không dùng số đếm cũ.
// ═════════════════════════════════════════════════════════════════════════════
const resumeHandler = async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const tripId = String(req.params.id)
        const { notes } = (req.body || {}) as { notes?: string }

        const trip = await prisma.salesTrip.findFirst({
            where: scopeFilter(req, { id: tripId }),
        })
        if (!trip) return res.status(404).json({ success: false, error: 'Không tìm thấy chuyến bán hàng' })
        if (!['paused', 'reconciling'].includes(trip.status)) {
            return res.status(400).json({
                success: false,
                error: `Chỉ tiếp tục được chuyến đang tạm dừng hoặc đang đối soát (hiện tại: ${publicTripStatus(trip.status)})`,
            })
        }
        const tuDoiSoat = trip.status === 'reconciling'
        const callerName = await tenNguoi(prisma, req)

        const updated = await prisma.$transaction(async (tx: any) => {
            if (tuDoiSoat) {
                await tx.salesTripItem.updateMany({
                    where: { tripId: trip.id },
                    data: { returnedQty: 0, actualQty: 0, damagedQty: 0 },
                })
            }
            const gianh = await tx.salesTrip.updateMany({
                where: { id: trip.id, status: trip.status },
                data: {
                    status: 'active',
                    ...(tuDoiSoat ? { actualCash: null, cashCountedAt: null, cashCountedBy: null } : {}),
                    ...(notes ? { notes: `${trip.notes ? trip.notes + '\n' : ''}${notes}` } : {}),
                },
            })
            if (gianh.count !== 1) throw new TripConflictError(`Chuyến ${trip.code} vừa đổi trạng thái ở thao tác khác — tải lại trang.`)
            await logTripAction(tx, trip.id, 'resume', req.user!.userId, callerName, notes || null,
                tuDoiSoat ? { boSoDem: true } : undefined)
            return tx.salesTrip.findUnique({ where: { id: trip.id }, include: TRIP_INCLUDE })
        })

        res.json({ success: true, data: phangChuyen(updated) })
    } catch (err: any) {
        if (err instanceof TripConflictError) {
            return res.status(409).json({ success: false, error: err.message })
        }
        console.error('Resume sales trip error:', err)
        res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
    }
}

router.post('/:id/resume', authMiddleware, requireRole(...TRIP_OPERATOR_ROLES), validate(ResumeSalesTripSchema), resumeHandler)
router.put('/:id/resume', authMiddleware, requireRole(...TRIP_OPERATOR_ROLES), validate(ResumeSalesTripSchema), resumeHandler)

// ═════════════════════════════════════════════════════════════════════════════
// GET /api/sales-trips/:id/logs — activity history for this trip
// ═════════════════════════════════════════════════════════════════════════════
router.get('/:id/logs', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const trip = await prisma.salesTrip.findFirst({
            where: scopeFilter(req, { id: String(req.params.id) }),
            select: { id: true },
        })
        if (!trip) return res.status(404).json({ success: false, error: 'Không tìm thấy chuyến bán hàng' })

        const logs = await prisma.salesTripLog.findMany({
            where: { tripId: trip.id },
            orderBy: { createdAt: 'desc' },
        })

        res.json({ success: true, data: logs })
    } catch (err) {
        console.error('Get trip logs error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ═════════════════════════════════════════════════════════════════════════════
// POST /api/sales-trips/:id/sales — «GHI NHANH SỐ BÁN» — ĐÃ BỎ 02/12/2026 (soát xe #5)
//
// Đường này trừ kho xe + cộng doanh thu chuyến mà KHÔNG lập phiếu, không thanh toán, không thẻ kho, không bút toán ⇒ hàng ra
// khỏi xe không có chứng từ, tiền không ai đối soát được. Bán trên xe đi đường POS (chế độ bán trên xe): có hoá đơn, thanh
// toán, thẻ kho, bút toán, nhật ký chuyến. Trả 410 kèm mã để app cũ hiện đúng lời nhắn thay vì lỗi chung.
// ═════════════════════════════════════════════════════════════════════════════
router.post('/:id/sales', authMiddleware, (_req: AuthRequest, res: Response) => {
    res.status(410).json({
        success: false,
        code: 'DA_BO',
        error: 'Đã bỏ «Ghi nhanh số bán» (không có hoá đơn, không vào sổ). Bán trên xe bằng POS: bật chế độ bán trên xe rồi chọn chuyến này.',
    })
})

// ═════════════════════════════════════════════════════════════════════════════
// POST|PUT /api/sales-trips/:id/reconcile — ĐỐI SOÁT: đếm hàng mang về (tốt / hư) + tiền mặt thực nộp.
// Both verbs are accepted because the dashboard frontend uses PUT. Đếm lại được nhiều lần — lần sau đè lần trước theo từng
// mặt hàng; tiền: lần đếm sau cùng thắng.
//
// 02/12/2026 (soát xe #1, #7):
//  - số đếm ghi vào nhật ký 'reconcile' (metadata.daDem) — bước đóng đóng THEO SỐ ĐẾM này (xem phuongAnDong);
//  - tiền thực nộp vào CỘT actualCash (+ cashCountedAt / cashCountedBy), không còn ghép chữ vào notes; không gửi tiền thì
//    giữ số đã đếm trước (không xoá về 0);
//  - mặt hàng không có trong chuyến ⇒ 400 (trước đây updateMany 0 dòng, báo thành công mà không lưu gì).
// ═════════════════════════════════════════════════════════════════════════════
const reconcileHandler = async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const tripId = String(req.params.id)
        const { items, notes, actualCash } = req.body as {
            items?: Array<{
                productId: string
                actualReturnedQty?: number
                actualQuantity?: number
                damagedQuantity?: number
                notes?: string
            }>
            notes?: string
            actualCash?: number
        }

        const trip = await prisma.salesTrip.findFirst({
            where: scopeFilter(req, { id: tripId }),
            include: { items: true },
        })
        if (!trip) return res.status(404).json({ success: false, error: 'Không tìm thấy chuyến bán hàng' })
        if (!CHUYEN_DONG_DUOC.includes(trip.status)) {
            return res.status(400).json({
                success: false,
                error: `Chỉ đối soát được chuyến đang chạy, tạm dừng hoặc đang đối soát (hiện tại: ${publicTripStatus(trip.status)})`,
            })
        }

        const dongChuyen = new Map<string, any>(trip.items.map((ti: any) => [String(ti.productId), ti]))
        const daDem = new Map<string, { productId: string; tot: number; hu: number; notes?: string }>()
        for (const it of items || []) {
            const ti = dongChuyen.get(String(it.productId))
            if (!ti) {
                return res.status(400).json({ success: false, error: `Mặt hàng "${it.productId}" không có trong chuyến — không đếm được` })
            }
            const hu = Math.max(0, Math.round(Number(it.damagedQuantity) || 0))
            /* Ứng dụng gửi { actualQuantity (tốt), damagedQuantity (hư) }. App cũ có thể chỉ gửi actualReturnedQty = tổng mang
             * về (tốt + hư) ⇒ tốt = tổng − hư. */
            let tot: number | null = null
            if (it.actualQuantity !== undefined && it.actualQuantity !== null) tot = Math.max(0, Math.round(Number(it.actualQuantity) || 0))
            else if (it.actualReturnedQty !== undefined && it.actualReturnedQty !== null) tot = Math.max(0, Math.round(Number(it.actualReturnedQty) || 0) - hu)
            if (tot === null) {
                return res.status(400).json({ success: false, error: `Thiếu số đếm hàng tốt mang về của "${ti.productName}"` })
            }
            daDem.set(String(it.productId), { productId: String(it.productId), tot, hu, notes: it.notes })
        }
        const coTien = typeof actualCash === 'number' && Number.isFinite(actualCash)
        const tienDem = coTien ? Math.max(0, Math.round(actualCash as number)) : null
        const callerName = await tenNguoi(prisma, req)

        const updated = await prisma.$transaction(async (tx: any) => {
            // Dòng chuyến trước, chuyến sau (cùng thứ tự khoá với đường bán)
            for (const d of daDem.values()) {
                await tx.salesTripItem.updateMany({
                    where: { tripId: trip.id, productId: d.productId },
                    data: {
                        returnedQty: d.tot + d.hu,
                        actualQty: d.tot,
                        damagedQty: d.hu,
                        ...(d.notes !== undefined ? { notes: d.notes } : {}),
                    },
                })
            }
            const gianh = await tx.salesTrip.updateMany({
                where: { id: trip.id, status: { in: CHUYEN_DONG_DUOC } },
                data: {
                    status: 'reconciling',
                    ...(tienDem !== null ? { actualCash: tienDem, cashCountedAt: new Date(), cashCountedBy: callerName } : {}),
                    ...(notes ? { notes: `${trip.notes ? trip.notes + '\n' : ''}${notes}` } : {}),
                },
            })
            if (gianh.count !== 1) {
                throw new TripConflictError(`Chuyến ${trip.code} vừa được đóng / huỷ ở thao tác khác — tải lại trang.`)
            }

            await logTripAction(tx, trip.id, 'reconcile', req.user!.userId, callerName, notes || null, {
                daDem: [...daDem.values()].map(d => ({ productId: d.productId, tot: d.tot, hu: d.hu })),
                ...(tienDem !== null ? { actualCash: tienDem } : {}),
            })

            return tx.salesTrip.findUnique({ where: { id: trip.id }, include: TRIP_INCLUDE })
        }, { maxWait: 10_000, timeout: 30_000 })

        res.json({ success: true, data: phangChuyen(updated) })
    } catch (err: any) {
        if (err instanceof TripConflictError) {
            return res.status(409).json({ success: false, error: err.message })
        }
        console.error('Reconcile sales trip error:', err)
        res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
    }
}

router.post(
    '/:id/reconcile',
    authMiddleware,
    requireRole(...TRIP_OPERATOR_ROLES),
    validate(ReconcileSalesTripSchema),
    reconcileHandler,
)
router.put(
    '/:id/reconcile',
    authMiddleware,
    requireRole(...TRIP_OPERATOR_ROLES),
    validate(ReconcileSalesTripSchema),
    reconcileHandler,
)

// ═════════════════════════════════════════════════════════════════════════════
// POST|PUT /api/sales-trips/:id/close — ĐÓNG CHUYẾN THEO SỐ ĐẾM. Manager-only.
//
// 02/12/2026 (soát xe #1, #6, #16) — xem phuongAnDong:
//   tốt  → kho chính (phiếu chuyển 'sales_trip_return', cộng hàng bán được — thẻ kho không đổi: hàng trên xe vẫn tính là
//          hàng của cửa hàng từ lúc chất, chỉ lượt BÁN mới ghi thẻ kho);
//   hư   → KHO HƯ HỎNG (phiếu chuyển 'sales_trip_damaged' — «hàng hư = hàng có phiếu») + thẻ kho xuất khỏi hàng bán được;
//   thiếu/thừa → thẻ kho 'adjustment' + bút toán ADJ- (Nợ 1381 / Có 156 hoặc Nợ 156 / Có 3381) như kiểm kê.
// Tiền mặt phải nộp CHỤP lại lúc đóng (cột expectedCash) — khách trả nợ ở quầy tuần sau không làm chuyến cũ "thiếu" thêm.
// Giành chuyến bằng updateMany (status → closed) NGAY đầu giao dịch, sau khi khoá các dòng kho xe (cùng thứ tự khoá với
// đường bán) ⇒ bấm hai lần / hai máy: lượt sau 409, không đụng kho; đơn bán đang chạy dở thì chờ nhau, không khoá chéo.
// ═════════════════════════════════════════════════════════════════════════════
const closeHandler = async (req: AuthRequest, res: Response) => {
        try {
            const prisma = req.storePrisma! as any
            const tripId = String(req.params.id)
            const { notes } = (req.body || {}) as { notes?: string }

            const trip = await prisma.salesTrip.findFirst({
                where: { id: tripId, ...getBranchFilter(req as any) },
            })
            if (!trip) return res.status(404).json({ success: false, error: 'Không tìm thấy chuyến bán hàng' })
            if (!CHUYEN_DONG_DUOC.includes(trip.status)) {
                return res.status(400).json({
                    success: false,
                    error: `Chỉ đóng được chuyến đang chạy, tạm dừng hoặc đang đối soát (hiện tại: ${publicTripStatus(trip.status)})`,
                })
            }

            const branchId = trip.branchId || getBranchId(req) || null
            const callerName = await tenNguoi(prisma, req)
            const userId = req.user!.userId

            const ketQua = await withCodeCollisionRetry<any>(() => prisma.$transaction(async (tx: any) => {
                // 1) Khoá các dòng kho xe (UPDATE +0) — xem ghi chú đầu mục
                await tx.warehouseStock.updateMany({
                    where: { warehouseId: trip.warehouseId },
                    data: { quantity: { increment: 0 } },
                })
                // 2) GIÀNH chuyến. closedAt ghi ở CUỐI (bước 6): GET /:id/transfers lọc phiếu của chuyến theo createdAt ≤ closedAt —
                //    ghi mốc ở đây thì phiếu trả về kho / hàng hư lập ngay sau bị loại khỏi lịch sử của chính chuyến này.
                const gianh = await tx.salesTrip.updateMany({
                    where: { id: trip.id, status: { in: CHUYEN_DONG_DUOC } },
                    data: { status: 'closed' },
                })
                if (gianh.count !== 1) {
                    throw new TripConflictError(`Chuyến ${trip.code} vừa được đóng / huỷ ở thao tác khác — tải lại trang.`)
                }

                // 3) Đọc lại TRONG giao dịch: tồn kho xe, số đếm, dòng chuyến ⇒ phương án đóng
                const trenXe: any[] = await tx.warehouseStock.findMany({
                    where: { warehouseId: trip.warehouseId },
                    select: { productId: true, productName: true, productSku: true, quantity: true },
                })
                const dem = await docSoDem(tx, trip.id)
                const dongChuyen: any[] = await tx.salesTripItem.findMany({
                    where: { tripId: trip.id },
                    select: { productId: true, productName: true, productSku: true },
                })
                const pa = phuongAnDong(trenXe, dem, dongChuyen)

                const coHu = pa.some(d => d.hu > 0)
                const khoHu = coHu ? await khoHuHong(tx, branchId) : null
                if (coHu && !khoHu) {
                    throw new TripConflictError('Cửa hàng chưa có Kho hư hỏng — tạo kho loại «Hư hỏng» ở trang Kho hàng rồi đóng lại, hoặc đếm lại số hàng hư về 0.')
                }
                const giaVon = new Map<string, number>()
                if (pa.length > 0) {
                    const sp: any[] = await tx.product.findMany({
                        where: { id: { in: pa.map(d => d.productId) } },
                        select: { id: true, costPrice: true },
                    })
                    for (const p of sp) giaVon.set(String(p.id), Number(p.costPrice) || 0)
                }

                // 4) Phiếu chuyển: tốt → kho chính, hư → kho hư hỏng
                const veKho = pa.filter(d => d.tot > 0)
                if (veKho.length > 0) {
                    await tx.stockTransfer.create({
                        data: {
                            code: await nextTransferCode(tx),
                            fromWarehouseId: trip.warehouseId,
                            toWarehouseId: null,
                            status: 'completed',
                            reason: 'sales_trip_return',
                            notes: `Trả hàng từ xe về kho chính khi đóng chuyến ${trip.code}`,
                            branchId,
                            userId,
                            userName: callerName,
                            totalQuantity: veKho.reduce((s, d) => s + d.tot, 0),
                            items: {
                                create: veKho.map(d => ({
                                    productId: d.productId, productName: d.productName, productSku: d.productSku, quantity: d.tot,
                                })),
                            },
                        },
                    })
                }
                const veKhoHu = pa.filter(d => d.hu > 0)
                if (veKhoHu.length > 0) {
                    await tx.stockTransfer.create({
                        data: {
                            code: await nextTransferCode(tx),
                            fromWarehouseId: trip.warehouseId,
                            toWarehouseId: khoHu,
                            status: 'completed',
                            reason: 'sales_trip_damaged',
                            notes: `Hàng hư mang về khi đóng chuyến ${trip.code}`,
                            branchId,
                            userId,
                            userName: callerName,
                            totalQuantity: veKhoHu.reduce((s, d) => s + d.hu, 0),
                            items: {
                                create: veKhoHu.map(d => ({
                                    productId: d.productId, productName: d.productName, productSku: d.productSku, quantity: d.hu,
                                })),
                            },
                        },
                    })
                }

                // 5) Từng mặt hàng: kho xe về 0, tốt → hàng bán được, hư → kho hư hỏng + thẻ kho, thiếu / thừa → thẻ kho
                const dieuChinh: Array<{ id: string; productName: string; quantity: number; costPrice: number }> = []
                for (const d of pa) {
                    const gia = giaVon.get(d.productId) || 0
                    await tx.warehouseStock.updateMany({
                        where: { warehouseId: trip.warehouseId, productId: d.productId },
                        data: { quantity: 0 },
                    })
                    if (d.tot > 0) await adjustSellableStock(tx, d.productId, branchId, d.tot)
                    if (d.hu > 0) {
                        await updateWarehouseStock(tx, khoHu as string, d.productId, d.hu)
                        await tx.inventoryTransaction.create({
                            data: {
                                type: 'export',
                                productId: d.productId,
                                productName: d.productName,
                                productSku: d.productSku || '',
                                quantity: -d.hu,
                                reason: `Hàng hư mang về từ chuyến ${trip.code} — chuyển vào kho hư hỏng`,
                                referenceId: trip.code,
                                referenceType: 'sales_trip_damaged',
                                unitPrice: gia,
                                branchId,
                                userId,
                                userName: callerName || 'Hệ thống',
                            },
                        })
                    }
                    const lech = d.thua - d.thieu
                    if (lech !== 0) {
                        const dong = await tx.inventoryTransaction.create({
                            data: {
                                type: 'adjustment',
                                productId: d.productId,
                                productName: d.productName,
                                productSku: d.productSku || '',
                                quantity: lech,
                                reason: lech < 0
                                    ? `Thiếu ${-lech} khi đóng chuyến ${trip.code} (đếm về ít hơn số còn trên xe)`
                                    : `Thừa ${lech} khi đóng chuyến ${trip.code} (đếm về nhiều hơn số còn trên xe)`,
                                referenceId: trip.code,
                                referenceType: lech < 0 ? 'sales_trip_shortage' : 'sales_trip_surplus',
                                unitPrice: gia,
                                branchId,
                                userId,
                                userName: callerName || 'Hệ thống',
                            },
                        })
                        dieuChinh.push({ id: dong.id, productName: d.productName, quantity: lech, costPrice: gia })
                    }
                    await tx.salesTripItem.updateMany({
                        where: { tripId: trip.id, productId: d.productId },
                        data: { returnedQty: d.tot + d.hu, actualQty: d.tot, damagedQty: d.hu },
                    })
                }

                // 6) Tiền mặt phải nộp — chụp lúc đóng (đọc qua tx: pool 1)
                const tien = await tienCuaChuyen(tx, trip)
                const phaiNop = tien.truyDuoc ? tien.phaiNop : null
                const tong = {
                    veKhoChinh: veKho.reduce((s, d) => s + d.tot, 0),
                    veKhoHu: veKhoHu.reduce((s, d) => s + d.hu, 0),
                    thieu: pa.reduce((s, d) => s + d.thieu, 0),
                    thua: pa.reduce((s, d) => s + d.thua, 0),
                    chuaDem: pa.filter(d => !d.daDem).length,
                }
                const totalReturned = tong.veKhoChinh + tong.veKhoHu

                // Free the vehicle
                await tx.vehicle.update({
                    where: { id: trip.vehicleId },
                    data: { status: 'available' },
                })

                await logTripAction(tx, trip.id, 'close', userId, callerName, notes || null, {
                    totalReturned, ...tong,
                    expectedCash: phaiNop,
                    actualCash: tienThucNop(trip),
                    chiTiet: pa.map(d => ({ productId: d.productId, trenXe: d.trenXe, daDem: d.daDem, tot: d.tot, hu: d.hu, thieu: d.thieu, thua: d.thua })),
                })

                const capNhat = await tx.salesTrip.update({
                    where: { id: trip.id },
                    data: {
                        closedAt: new Date(),
                        totalReturned,
                        expectedCash: phaiNop,
                        ...(notes ? { notes: `${trip.notes ? trip.notes + '\n' : ''}${notes}` } : {}),
                    },
                    include: TRIP_INCLUDE,
                })
                return { capNhat, dieuChinh, tong }
            }, { maxWait: 10_000, timeout: 60_000 }))

            /* Bút toán thiếu / thừa SAU commit (như kiểm kê): lỗi (kỳ đã khoá sổ…) KHÔNG huỷ việc đóng chuyến — dòng thẻ kho
             * 'adjustment' chưa có ADJ- sẽ hiện ở Đối chiếu sổ sách, bấm «Ghi bù» là vào sổ. */
            const canhBao: string[] = []
            for (const a of ketQua.dieuChinh) {
                try {
                    await postStockAdjustJournal(prisma, {
                        id: a.id, productName: a.productName, quantity: a.quantity, costPrice: a.costPrice,
                        reason: `Đóng chuyến ${trip.code}`, branchId, date: new Date(),
                    }, { branchId, userId })
                } catch (e: any) {
                    canhBao.push(`Chưa ghi được bút toán ${a.quantity < 0 ? 'thiếu' : 'thừa'} của "${a.productName}": ${e?.message || e}. Vào Kế toán → Đối chiếu sổ sách để ghi bù.`)
                }
            }

            res.json({
                success: true,
                data: {
                    ...phangChuyen({ ...ketQua.capNhat, actualCash: tienThucNop(ketQua.capNhat) }),
                    ketQuaDong: { ...ketQua.tong, canhBao },
                },
            })
        } catch (err: any) {
            if (err instanceof TripConflictError) {
                return res.status(409).json({ success: false, error: err.message })
            }
            console.error('Close sales trip error:', err)
            res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
        }
}

router.post(
    '/:id/close',
    authMiddleware,
    requireRole(...MANAGER_ROLES),
    validate(CloseSalesTripSchema),
    closeHandler,
)
router.put(
    '/:id/close',
    authMiddleware,
    requireRole(...MANAGER_ROLES),
    validate(CloseSalesTripSchema),
    closeHandler,
)

// ═════════════════════════════════════════════════════════════════════════════
// POST /api/sales-trips/:id/cancel — only while still loading; refunds load
//
// 02/12/2026 (soát xe #16): đọc tồn kho xe TRONG giao dịch sau khi giành chuyến (trước đây đọc trước ⇒ lệnh chất hàng chen
// giữa thì phần mới chất nằm lì trên xe của chuyến đã huỷ). Chuyến đã có đơn bán (đơn chuyển sang xe từ trước) ⇒ không huỷ:
// tiền của các đơn đó phải đối soát qua đóng chuyến.
// ═════════════════════════════════════════════════════════════════════════════
router.post(
    '/:id/cancel',
    authMiddleware,
    requireRole(...TRIP_OPERATOR_ROLES),
    validate(CancelSalesTripSchema),
    async (req: AuthRequest, res: Response) => {
        try {
            const prisma = req.storePrisma! as any
            const tripId = String(req.params.id)
            const { reason } = req.body as { reason?: string }

            const trip = await prisma.salesTrip.findFirst({
                where: scopeFilter(req, { id: tripId }),
            })
            if (!trip) return res.status(404).json({ success: false, error: 'Không tìm thấy chuyến bán hàng' })
            if (!LOADING_STATUSES.includes(trip.status)) {
                return res.status(400).json({
                    success: false,
                    error: `Chỉ huỷ được chuyến chưa khởi hành (hiện tại: ${publicTripStatus(trip.status)}). Chuyến đã chạy thì đối soát rồi đóng chuyến.`,
                })
            }
            const loiCoDon = `Chuyến ${trip.code} đã có đơn bán — không huỷ được. Bắt đầu chuyến rồi đối soát và đóng chuyến để nộp tiền các đơn đó.`
            if ((Number(trip.totalSold) || 0) > 0 || Math.round(Number(trip.totalRevenue) || 0) > 0) {
                return res.status(409).json({ success: false, error: loiCoDon })
            }

            const branchId = trip.branchId || getBranchId(req) || null
            const callerName = await tenNguoi(prisma, req)

            const updated = await withCodeCollisionRetry<any>(() => prisma.$transaction(async (tx: any) => {
                // Khoá dòng kho xe trước (cùng thứ tự khoá với chất hàng), rồi giành chuyến
                await tx.warehouseStock.updateMany({
                    where: { warehouseId: trip.warehouseId },
                    data: { quantity: { increment: 0 } },
                })
                // closedAt ghi ở cuối (như đóng chuyến) — phiếu trả hàng về kho lập sau bước này phải nằm trong lịch sử chuyến
                const lock = await tx.salesTrip.updateMany({
                    where: { id: trip.id, status: { in: LOADING_STATUSES }, totalSold: 0 },
                    data: { status: 'cancelled' },
                })
                if (lock.count === 0) {
                    throw new TripConflictError(`Chuyến ${trip.code} vừa đổi ở thao tác khác (đã bắt đầu / huỷ / có đơn bán) — tải lại trang.`)
                }
                const lai = await tx.salesTrip.findUnique({ where: { id: trip.id }, select: { totalRevenue: true } })
                if (Math.round(Number(lai?.totalRevenue) || 0) > 0) throw new TripConflictError(loiCoDon)

                const stocks: any[] = await tx.warehouseStock.findMany({
                    where: { warehouseId: trip.warehouseId, quantity: { gt: 0 } },
                })
                const totalReturned = stocks.reduce((s: number, r: any) => s + r.quantity, 0)

                if (stocks.length > 0) {
                    const transferCode = await nextTransferCode(tx)
                    await tx.stockTransfer.create({
                        data: {
                            code: transferCode,
                            fromWarehouseId: trip.warehouseId,
                            toWarehouseId: null,
                            status: 'completed',
                            reason: 'sales_trip_cancel',
                            notes: `Huỷ chuyến ${trip.code} - trả hàng về kho chính`,
                            branchId,
                            userId: req.user!.userId,
                            userName: callerName,
                            totalQuantity: totalReturned,
                            items: {
                                create: stocks.map((r: any) => ({
                                    productId: r.productId,
                                    productName: r.productName,
                                    productSku: r.productSku || null,
                                    quantity: r.quantity,
                                })),
                            },
                        },
                    })

                    for (const r of stocks) {
                        await tx.warehouseStock.updateMany({
                            where: { warehouseId: trip.warehouseId, productId: r.productId },
                            data: { quantity: 0 },
                        })
                        // Trả hàng về quầy = quay lại hàng bán được → tăng cả Product.stock lẫn kho main.
                        await adjustSellableStock(tx, r.productId, branchId, r.quantity)
                        // Mirror the physical return on the trip item so the books line up after cancellation.
                        await tx.salesTripItem.updateMany({
                            where: { tripId: trip.id, productId: r.productId },
                            data: { returnedQty: r.quantity, actualQty: r.quantity },
                        })
                    }
                }

                await logTripAction(tx, trip.id, 'cancel', req.user!.userId, callerName, reason || null, { totalReturned })

                const result = await tx.salesTrip.update({
                    where: { id: trip.id },
                    data: {
                        closedAt: new Date(),
                        totalReturned,
                        notes: reason
                            ? `${trip.notes ? trip.notes + '\n' : ''}Huỷ: ${reason}`
                            : trip.notes,
                    },
                    include: TRIP_INCLUDE,
                })

                // Trả xe (xe chỉ có một chuyến mở — tạo chuyến đã chặn chuyến thứ hai)
                if (trip.vehicleId) {
                    await tx.vehicle.update({
                        where: { id: trip.vehicleId },
                        data: { status: 'available' },
                    })
                }

                return result
            }, { maxWait: 10_000, timeout: 30_000 }))

            res.json({ success: true, data: phangChuyen(updated) })
        } catch (err: any) {
            if (err instanceof TripConflictError) {
                return res.status(409).json({ success: false, error: err.message })
            }
            console.error('Cancel sales trip error:', err)
            res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
        }
    },
)

// ═════════════════════════════════════════════════════════════════════════════
// GET /api/sales-trips/:id/transfers — stock transfer history for this trip
// Returns all load/unload stock transfers associated with the trip's warehouse
// ═════════════════════════════════════════════════════════════════════════════
// Loại phiếu chuyển của chuyến — 02/12/2026 thêm trả về khi đóng / hàng hư / huỷ (giao diện từng ghi mọi loại là «Xuống hàng»)
const LOAI_PHIEU_CHUYEN: Record<string, string> = {
    sales_trip_load: 'load', sales_trip_unload: 'unload', sales_trip_return: 'return',
    sales_trip_damaged: 'damaged', sales_trip_cancel: 'cancel',
}

router.get('/:id/transfers', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const trip = await prisma.salesTrip.findFirst({
            where: scopeFilter(req, { id: String(req.params.id) }),
            select: { id: true, warehouseId: true, code: true, createdAt: true, closedAt: true },
        })
        if (!trip) return res.status(404).json({ success: false, error: 'Không tìm thấy chuyến bán hàng' })

        // Scope transfers to this trip's lifetime only (warehouse is reused across trips on the same vehicle)
        const timeFilter: any = { gte: trip.createdAt }
        if (trip.closedAt) timeFilter.lte = trip.closedAt

        const transfers = await prisma.stockTransfer.findMany({
            where: {
                OR: [
                    { toWarehouseId: trip.warehouseId, reason: { startsWith: 'sales_trip' } },
                    { fromWarehouseId: trip.warehouseId, reason: { startsWith: 'sales_trip' } },
                ],
                createdAt: timeFilter,
            },
            include: {
                items: { select: { productId: true, productName: true, productSku: true, quantity: true } },
            },
            orderBy: { createdAt: 'desc' },
        })

        const data = transfers.map((t: any) => ({
            id: t.id,
            code: t.code,
            type: LOAI_PHIEU_CHUYEN[String(t.reason)] || t.reason,
            reason: t.reason,
            notes: t.notes,
            totalQuantity: t.totalQuantity,
            userName: t.userName,
            createdAt: t.createdAt,
            items: t.items,
        }))

        res.json({ success: true, data })
    } catch (err) {
        console.error('Get trip transfers error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ═════════════════════════════════════════════════════════════════════════════
// DELETE /api/sales-trips/:id — xoá chuyến. Manager-only.
//
// 02/12/2026 (soát xe #15): chỉ xoá chuyến NHÁP TRỐNG (đang chất hàng, chưa chất gì, chưa bán) hoặc chuyến ĐÃ HUỶ chưa từng
// bán. Chuyến ĐÃ ĐÓNG là chứng từ đối soát hàng + tiền — nhật ký chuyến là mối nối DUY NHẤT đơn bán ↔ chuyến, xoá chuyến là
// xoá luôn mối nối (trước đây cho xoá). Xoá nháp thì trả xe về «sẵn sàng» (trước đây xe kẹt «đang dùng» mãi).
// ═════════════════════════════════════════════════════════════════════════════
router.delete(
    '/:id',
    authMiddleware,
    requireRole(...MANAGER_ROLES),
    async (req: AuthRequest, res: Response) => {
        try {
            const prisma = req.storePrisma! as any
            const tripId = String(req.params.id)

            const trip = await prisma.salesTrip.findFirst({
                where: { id: tripId, ...getBranchFilter(req as any) },
            })
            if (!trip) return res.status(404).json({ success: false, error: 'Không tìm thấy chuyến bán hàng' })

            if (trip.status === 'closed') {
                return res.status(409).json({
                    success: false,
                    error: `Chuyến ${trip.code} đã đóng — đây là chứng từ đối soát hàng và tiền (nhật ký chuyến nối với từng đơn bán) nên không xoá được.`,
                })
            }
            const laNhapTrong = LOADING_STATUSES.includes(trip.status) && (trip.totalLoaded ?? 0) === 0
            if (trip.status !== 'cancelled' && !laNhapTrong) {
                return res.status(400).json({
                    success: false,
                    error: `Chỉ xoá được chuyến đã huỷ hoặc chuyến nháp chưa chất hàng (hiện tại: ${publicTripStatus(trip.status)}). Chuyến đang chất hàng thì huỷ chuyến; chuyến đã chạy thì đối soát rồi đóng.`,
                })
            }
            const soLuotBan = await prisma.salesTripLog.count({ where: { tripId: trip.id, action: 'sale' } })
            if (soLuotBan > 0 || (Number(trip.totalSold) || 0) > 0 || Math.round(Number(trip.totalRevenue) || 0) > 0) {
                return res.status(409).json({
                    success: false,
                    error: `Chuyến ${trip.code} đã có đơn bán — giữ lại làm chứng từ, không xoá được.`,
                })
            }
            if (laNhapTrong) {
                const conHang = await prisma.warehouseStock.count({ where: { warehouseId: trip.warehouseId, quantity: { gt: 0 } } })
                if (conHang > 0) {
                    return res.status(409).json({
                        success: false,
                        error: 'Kho xe vẫn còn hàng — huỷ chuyến để trả hàng về kho chính trước khi xoá.',
                    })
                }
            }

            await prisma.$transaction(async (tx: any) => {
                // Giành theo đúng trạng thái đã soát (chuyến vừa được chất hàng / bắt đầu ở máy khác ⇒ 409)
                const xoa = await tx.salesTrip.deleteMany({
                    where: { id: trip.id, status: trip.status, totalLoaded: trip.totalLoaded ?? 0, totalSold: 0 },
                })
                if (xoa.count !== 1) {
                    throw new TripConflictError(`Chuyến ${trip.code} vừa đổi ở thao tác khác — tải lại trang.`)
                }
                if (laNhapTrong && trip.vehicleId) {
                    const conMo = await tx.salesTrip.count({
                        where: { vehicleId: trip.vehicleId, status: { in: OPEN_TRIP_STATUSES } },
                    })
                    if (conMo === 0) {
                        await tx.vehicle.updateMany({
                            where: { id: trip.vehicleId, status: VEHICLE_BUSY_STATUS },
                            data: { status: 'available' },
                        })
                    }
                }
            })
            res.json({ success: true })
        } catch (err: any) {
            if (err instanceof TripConflictError) {
                return res.status(409).json({ success: false, error: err.message })
            }
            console.error('Delete sales trip error:', err)
            res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
        }
    },
)

export default router
