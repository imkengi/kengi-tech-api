import { Router, Response } from 'express'
import { authMiddleware, AuthRequest, getBranchId } from '../middleware/auth'
import { cacheDel } from '../lib/cache'
import { nextCode } from '../lib/codeGenerator'

const router = Router()

/* Trạng thái đơn giao (03/12/2026). 'pending' là tên cũ của 'preparing' — vẫn nhận khi ĐỌC, không cho GHI mới.
 * Trước đây PUT nhận chuỗi bất kỳ ⇒ gõ sai một chữ là đơn biến mất khỏi mọi bộ lọc của trang Giao hàng. */
export const TRANG_THAI_GIAO = ['preparing', 'picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'failed', 'cancelled'] as const
/** Đơn còn «mở» = tài xế/xe vẫn đang bận với nó */
export const GIAO_DANG_MO = ['pending', 'preparing', 'picked_up', 'in_transit', 'out_for_delivery']
/** Chuyến bán trên xe còn chạy (SalesTrip.status) — xe đang dùng cho chuyến thì KHÔNG được trả về «sẵn sàng» */
const CHUYEN_XE_DANG_CHAY = ['loading', 'active', 'paused', 'reconciling', 'planned', 'loaded']
const hopLe = (s: unknown) => typeof s === 'string' && (TRANG_THAI_GIAO as readonly string[]).includes(s)

/**
 * Đơn rời trạng thái «mở» (đã giao / thất bại / huỷ) ⇒ trả tài xế + xe về «sẵn sàng» nếu không còn việc khác.
 * Trước đây POST đặt tài xế 'on_route' + xe 'in_use' mà không chỗ nào trả lại ⇒ sau đơn giao đầu tiên, tài xế
 * biến khỏi danh sách chọn ở màn hình bán hàng mãi mãi. updateMany có điều kiện trạng thái ⇒ không đè trạng thái
 * người dùng tự đặt (nghỉ, bảo dưỡng…), không ném khi id không tồn tại.
 */
async function traTaiXeVaXe(prisma: any, don: { id: string; driverId: string | null; vehicleId: string | null }) {
    if (don.driverId) {
        const conDon = await prisma.shippingOrder.count({ where: { driverId: don.driverId, status: { in: GIAO_DANG_MO }, id: { not: don.id } } })
        const conTuyen = conDon ? 1 : await prisma.deliveryRoute.count({ where: { driverId: don.driverId, status: 'in_progress' } })
        if (!conDon && !conTuyen) await prisma.driver.updateMany({ where: { id: don.driverId, status: 'on_route' }, data: { status: 'available' } })
    }
    if (don.vehicleId) {
        const conDon = await prisma.shippingOrder.count({ where: { vehicleId: don.vehicleId, status: { in: GIAO_DANG_MO }, id: { not: don.id } } })
        const conChuyen = conDon ? 1 : await prisma.salesTrip.count({ where: { vehicleId: don.vehicleId, status: { in: CHUYEN_XE_DANG_CHAY } } })
        if (!conDon && !conChuyen) await prisma.vehicle.updateMany({ where: { id: don.vehicleId, status: 'in_use' }, data: { status: 'available' } })
    }
}

/**
 * Cập nhật hoá đơn thì đơn giao của nó theo sang phiếu mới (POST /transactions/:id/revise). POS web và app máy tính cũ không biết: bật «Giao
 * hàng» lúc cập nhật là lập thêm một đơn ⇒ phiếu mới có hai đơn đang mở, tiền thu hộ cộng hai lần (28/12/2026). Phiếu đã có đơn lập cho chính
 * nó thì đơn còn mở của phiếu gốc quay về phiếu gốc, trang Giao hàng ghi «Hoá đơn đã huỷ» ở đơn đó.
 * Hai lệnh tới trước sau thế nào cũng được ⇒ gọi sau khi ghi ở CẢ HAI nơi. Trả số đơn đã đưa về.
 */
export async function traDonGiaoVePhieuGoc(prisma: any, idPhieu: string): Promise<number> {
    const hd = await prisma.transaction.findUnique({ where: { id: idPhieu }, select: { createdAt: true, revisionOfId: true } })
    if (!hd?.revisionOfId) return 0
    const don: any[] = await prisma.shippingOrder.findMany({ where: { transactionId: idPhieu }, select: { id: true, status: true, createdAt: true } })
    const theoSang = don.filter(d => d.createdAt < hd.createdAt)
    if (theoSang.length === don.length) return 0
    const id = theoSang.filter(d => GIAO_DANG_MO.includes(d.status)).map(d => d.id)
    if (!id.length) return 0
    return (await prisma.shippingOrder.updateMany({ where: { id: { in: id } }, data: { transactionId: hd.revisionOfId } })).count
}

/** Đơn quay lại trạng thái «mở» (vd «Giao lại» sau thất bại) ⇒ tài xế/xe đang rảnh thì đánh dấu bận như lúc tạo đơn */
async function danhDauBan(prisma: any, don: { driverId: string | null; vehicleId: string | null }) {
    // 'active' là mặc định của cột Driver.status = sẵn sàng (tài xế thêm từ app/nhập cũ chưa từng đổi trạng thái)
    if (don.driverId) await prisma.driver.updateMany({ where: { id: don.driverId, status: { in: ['available', 'active'] } }, data: { status: 'on_route' } })
    if (don.vehicleId) await prisma.vehicle.updateMany({ where: { id: don.vehicleId, status: 'available' }, data: { status: 'in_use' } })
}

// GET /api/shipping
// Không đệm (03/12/2026): đệm 300s nằm trong từng bản máy chủ — bấm «Đã giao» ở bản này, bản kia vẫn trả trạng thái cũ
// tới 5 phút. Kèm số hoá đơn + các món hàng của hoá đơn gốc để trang hiện/in đúng (trước đây in ghi chú như một dòng hàng).
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { search, status, transactionId } = req.query
        const where: any = {}
        if (status && status !== 'all') where.status = String(status)
        if (transactionId) where.transactionId = String(transactionId)
        if (search) {
            const q = String(search)
            where.OR = [
                { code: { contains: q, mode: 'insensitive' } },
                { customerName: { contains: q, mode: 'insensitive' } },
                { customerPhone: { contains: q } },
                { address: { contains: q, mode: 'insensitive' } },
                { trackingNumber: { contains: q, mode: 'insensitive' } },
            ]
        }
        const gioiHan = Math.min(Math.max(Number(req.query.limit) || 500, 1), 2000)
        const don = await prisma.shippingOrder.findMany({ where, orderBy: { createdAt: 'desc' }, take: gioiHan })

        // Hoá đơn gốc — truy vấn TUẦN TỰ sau danh sách (pool prod = 1)
        const idHd = [...new Set(don.map((d: any) => d.transactionId).filter(Boolean))] as string[]
        const hd = idHd.length
            ? await prisma.transaction.findMany({
                where: { id: { in: idHd } },
                select: { id: true, receiptNumber: true, status: true, total: true, items: { select: { productName: true, sku: true, quantity: true, unitPrice: true, lineTotal: true } } },
            })
            : []
        const theoId = new Map(hd.map((h: any) => [h.id, h]))
        const data = don.map((d: any) => {
            const h: any = d.transactionId ? theoId.get(d.transactionId) : null
            return {
                ...d,
                receiptNumber: h?.receiptNumber ?? null,
                transactionStatus: h?.status ?? null,
                transactionTotal: h?.total ?? null,
                items: h?.items ?? [],
            }
        })
        res.json({ success: true, data, gioiHan, conNua: don.length === gioiHan })
    } catch (err) {
        console.error('List shipping error:', err)
        res.status(500).json({ success: false, error: 'Không đọc được danh sách đơn giao' })
    }
})

// POST /api/shipping
router.post('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const branchId = getBranchId(req)
        const {
            transactionId,
            customerName,
            customerPhone,
            address,
            driverId,
            driverName,
            vehicleId,
            vehiclePlate,
            carrier,
            trackingNumber,
            shippingFee,
            cod,
            estimatedDate,
            notes,
            status,
        } = req.body
        if (!customerName?.trim() || !address?.trim()) {
            return res.status(400).json({ success: false, error: 'Thiếu tên khách hoặc địa chỉ giao' })
        }
        if (status !== undefined && status !== null && status !== '' && !hopLe(status)) {
            return res.status(400).json({ success: false, error: `Trạng thái đơn giao không hợp lệ: ${String(status)}` })
        }

        // Resolve driver name from id if name not supplied
        let resolvedDriverName: string | null = driverName || null
        let resolvedVehiclePlate: string | null = vehiclePlate || null
        let resolvedDriverId: string | null = driverId || null

        if (vehicleId) {
            try {
                const veh = await prisma.vehicle.findUnique({ where: { id: String(vehicleId) } })
                if (veh) {
                    if (!resolvedVehiclePlate) resolvedVehiclePlate = veh.licensePlate
                    if (!resolvedDriverId && veh.assignedDriverId) resolvedDriverId = veh.assignedDriverId
                    if (!resolvedDriverName && veh.assignedDriverName) resolvedDriverName = veh.assignedDriverName
                }
            } catch {}
        }

        if (!resolvedDriverName && resolvedDriverId) {
            try {
                const drv = await prisma.driver.findUnique({ where: { id: String(resolvedDriverId) } })
                if (drv) resolvedDriverName = drv.name
            } catch {}
        }

        const code = await nextCode(prisma, 'shippingOrderCodeSeq', 'SH', 4, '-', 'ShippingOrder', 'code')
        const data = await prisma.shippingOrder.create({
            data: {
                code,
                transactionId: transactionId || null,
                customerName,
                customerPhone: customerPhone || null,
                address,
                driverId: resolvedDriverId,
                driverName: resolvedDriverName,
                vehicleId: vehicleId || null,
                vehiclePlate: resolvedVehiclePlate,
                carrier: carrier || 'self',
                trackingNumber: trackingNumber || code,
                status: status || 'preparing',
                shippingFee: Number(shippingFee) || 0,
                cod: Number(cod) || 0,
                estimatedDate: estimatedDate ? new Date(estimatedDate) : null,
                notes: notes || null,
                branchId: branchId || null,
            },
        })

        if (data.transactionId) await traDonGiaoVePhieuGoc(prisma, data.transactionId).catch(e => console.error(`Shipping: không đưa được đơn giao cũ về phiếu gốc (${code}):`, e))

        // Bump driver to "on_route" if newly assigned & currently available ('active' = mặc định của cột = sẵn sàng)
        if (resolvedDriverId) {
            try {
                const drv = await prisma.driver.findUnique({ where: { id: String(resolvedDriverId) } })
                if (drv && (drv.status === 'available' || drv.status === 'active')) {
                    await prisma.driver.update({ where: { id: drv.id }, data: { status: 'on_route' } })
                }
            } catch {}
        }
        // Mark vehicle in_use if it was available
        if (vehicleId) {
            try {
                const veh = await prisma.vehicle.findUnique({ where: { id: String(vehicleId) } })
                if (veh && veh.status === 'available') {
                    await prisma.vehicle.update({ where: { id: veh.id }, data: { status: 'in_use' } })
                }
            } catch {}
        }

        cacheDel(`${req.user?.storeSchema || 'default'}:shipping:*`).catch(() => {})
        cacheDel(`${req.user?.storeSchema || 'default'}:drivers:*`).catch(() => {})
        res.status(201).json({ success: true, data })
    } catch (err) {
        console.error('Create shipping error:', err)
        res.status(500).json({ success: false, error: 'Không tạo được đơn giao hàng — tải lại trang xem đơn đã tạo chưa rồi mới tạo lại' })
    }
})

// PUT /api/shipping/:id
router.put('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { status, driverId, driverName, vehicleId, vehiclePlate, carrier, trackingNumber, notes, shippingFee, cod } = req.body
        if (status && !hopLe(status)) {
            return res.status(400).json({ success: false, error: `Trạng thái đơn giao không hợp lệ: ${String(status)}` })
        }
        const cu = await prisma.shippingOrder.findUnique({ where: { id: String(req.params.id) } })
        if (!cu) return res.status(404).json({ success: false, error: 'Không tìm thấy đơn giao — có thể đã bị xoá' })
        const d: any = {}
        if (status) {
            d.status = status
            if (status === 'delivered') d.deliveredDate = new Date()
            // «Giao lại» sau khi đã giao/thất bại ⇒ bỏ ngày giao cũ, kẻo đơn mở mà vẫn mang ngày đã giao
            else if (GIAO_DANG_MO.includes(status)) d.deliveredDate = null
        }
        if (driverId !== undefined) d.driverId = driverId
        if (driverName !== undefined) d.driverName = driverName
        if (vehicleId !== undefined) d.vehicleId = vehicleId
        if (vehiclePlate !== undefined) d.vehiclePlate = vehiclePlate
        if (carrier !== undefined) d.carrier = carrier
        if (trackingNumber !== undefined) d.trackingNumber = trackingNumber
        if (notes !== undefined) d.notes = notes
        if (shippingFee !== undefined) d.shippingFee = Number(shippingFee) || 0
        if (cod !== undefined) d.cod = Number(cod) || 0
        const data = await prisma.shippingOrder.update({ where: { id: cu.id }, data: d })

        // Trả / giữ tài xế + xe theo trạng thái MỚI (lỗi ở bước phụ này không được làm hỏng việc đổi trạng thái đã ghi)
        const moCu = GIAO_DANG_MO.includes(cu.status)
        const moMoi = GIAO_DANG_MO.includes(data.status)
        try {
            if (moCu && !moMoi) await traTaiXeVaXe(prisma, cu)
            else if (!moCu && moMoi) await danhDauBan(prisma, data)
            // Đổi tài xế/xe khi đơn còn mở ⇒ người/xe cũ có thể đã rảnh
            else if (moMoi && (cu.driverId !== data.driverId || cu.vehicleId !== data.vehicleId)) {
                await traTaiXeVaXe(prisma, {
                    id: cu.id,
                    driverId: cu.driverId !== data.driverId ? cu.driverId : null,
                    vehicleId: cu.vehicleId !== data.vehicleId ? cu.vehicleId : null,
                })
                await danhDauBan(prisma, data)
            }
        } catch (e) {
            console.error('Shipping: không cập nhật được trạng thái tài xế/xe:', e)
        }
        const schema = req.user?.storeSchema || 'default'
        cacheDel(`${schema}:drivers:*`).catch(() => {})
        cacheDel(`${schema}:vehicles:*`).catch(() => {})
        res.json({ success: true, data })
    } catch (err) {
        console.error('Update shipping error:', err)
        res.status(500).json({ success: false, error: 'Không cập nhật được đơn giao' })
    }
})

// DELETE /api/shipping/:id
router.delete('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const cu = await prisma.shippingOrder.findUnique({ where: { id: String(req.params.id) } })
        if (!cu) return res.json({ success: true, daXoaTruoc: true })
        await prisma.shippingOrder.delete({ where: { id: cu.id } })
        if (GIAO_DANG_MO.includes(cu.status)) await traTaiXeVaXe(prisma, cu).catch(e => console.error('Shipping: không trả tài xế/xe:', e))
        res.json({ success: true })
    } catch (err) {
        console.error('Delete shipping error:', err)
        res.status(500).json({ success: false, error: 'Không xoá được đơn giao' })
    }
})

export default router
