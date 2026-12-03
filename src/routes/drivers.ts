import { Router, Response } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
// Đơn giao còn mở — MỘT bộ chung với trang Giao hàng (đổi ở shipping.ts là đổi cả tài xế / tuyến)
import { GIAO_DANG_MO } from './shipping'
import { nextCode } from '../lib/codeGenerator'

const router = Router()

/* Tài xế (làm lại 03/12/2026).
 * - KHÔNG đệm danh sách: đệm 300 s nằm trong từng bản máy chủ và PUT/DELETE không xoá đệm ⇒ đổi trạng thái xong, tải lại
 *   vẫn thấy trạng thái cũ (bật về). Bảng tài xế chỉ vài dòng.
 * - Trạng thái: 'active' là MẶC ĐỊNH của cột (schema) ⇒ hiểu như 'available' (sẵn sàng). 'on_route' do máy chủ tự đặt khi
 *   tài xế chạy tuyến / nhận đơn giao; 'offline' = tạm nghỉ; 'inactive' = ngưng hoạt động. 'busy', 'break' là tên cũ —
 *   vẫn nhận để không chặn app / bản ghi cũ. */
const TRANG_THAI = ['available', 'active', 'on_route', 'busy', 'offline', 'inactive', 'break']

const chuoi = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
/** Chữ số của SĐT, +84 ⇒ 0 — «0912 345 678» và «+84912345678» là một người */
const soDT = (s: unknown) => {
    const d = String(s ?? '').replace(/\D/g, '')
    return d.startsWith('84') && d.length >= 11 ? '0' + d.slice(2) : d
}

/** Tài xế KHÁC đang dùng SĐT này (bảng chỉ vài dòng — so chữ số trong bộ nhớ) */
async function trungSdt(prisma: any, sdt: string, boQuaId?: string) {
    const so = soDT(sdt)
    if (!so) return null
    const ds: { id: string; code: string; name: string; phone: string }[] = await prisma.driver.findMany({
        select: { id: true, code: true, name: true, phone: true },
    })
    return ds.find(d => d.id !== boQuaId && soDT(d.phone) === so) || null
}

// GET /api/drivers/stats
router.get('/stats', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const all = await prisma.driver.findMany({ select: { status: true } })
        const byStatus: Record<string, number> = {}
        for (const d of all) {
            const s = d.status || 'available'
            byStatus[s] = (byStatus[s] || 0) + 1
        }
        // 'active' (mặc định của cột) cũng là sẵn sàng
        const available = (byStatus.available || 0) + (byStatus.active || 0)
        res.json({ success: true, data: { total: all.length, available, byStatus } })
    } catch (err) {
        console.error('Driver stats error:', err)
        res.status(500).json({ success: false, error: 'Không đọc được số liệu tài xế' })
    }
})

// GET /api/drivers — ?search= · ?status= ('available' gồm cả 'active')
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { search, status } = req.query
        const where: any = {}
        if (status && status !== 'all') where.status = status === 'available' ? { in: ['available', 'active'] } : String(status)
        if (search) {
            const q = String(search)
            where.OR = [
                { name: { contains: q, mode: 'insensitive' } },
                { code: { contains: q, mode: 'insensitive' } },
                { phone: { contains: q, mode: 'insensitive' } },
                { vehiclePlate: { contains: q, mode: 'insensitive' } },
            ]
        }
        const data = await prisma.driver.findMany({ where, orderBy: { createdAt: 'desc' } })
        res.json({ success: true, data })
    } catch (err) {
        console.error('List drivers error:', err)
        res.status(500).json({ success: false, error: 'Không đọc được danh sách tài xế' })
    }
})

// POST /api/drivers — { name, phone, vehicleType?, vehiclePlate? (tên cũ: licensePlate), notes? }
router.post('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { name, phone, vehicleType, vehiclePlate, licensePlate, notes } = req.body || {}
        const ten = chuoi(name)
        const sdt = chuoi(phone)
        if (!ten) return res.status(400).json({ success: false, error: 'Thiếu tên tài xế' })
        if (!sdt) return res.status(400).json({ success: false, error: 'Thiếu số điện thoại tài xế' })
        const trung = await trungSdt(prisma, sdt)
        if (trung) return res.status(409).json({ success: false, error: `Số ${sdt} đã là tài xế ${trung.code} — ${trung.name}` })
        const code = await nextCode(prisma, 'driverCodeSeq', 'TX', 3, '-', 'Driver', 'code')
        const data = await prisma.driver.create({
            data: {
                code,
                name: ten,
                phone: sdt,
                vehicleType: chuoi(vehicleType) || null,
                vehiclePlate: chuoi(vehiclePlate) || chuoi(licensePlate) || null,
                notes: chuoi(notes) || null,
                status: 'available',
            },
        })
        res.status(201).json({ success: true, data })
    } catch (err) {
        console.error('Create driver error:', err)
        res.status(500).json({ success: false, error: 'Không thêm được tài xế' })
    }
})

// PUT /api/drivers/:id
router.put('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { name, phone, vehicleType, vehiclePlate, licensePlate, status, notes } = req.body || {}
        const cu = await prisma.driver.findUnique({ where: { id: String(req.params.id) }, select: { id: true } })
        if (!cu) return res.status(404).json({ success: false, error: 'Không tìm thấy tài xế — có thể đã bị xoá' })
        const d: any = {}
        // Tên / SĐT gửi rỗng ⇒ giữ nguyên (như bản cũ — app Android gửi cả khối)
        if (chuoi(name)) d.name = chuoi(name)
        if (chuoi(phone)) {
            const trung = await trungSdt(prisma, chuoi(phone), cu.id)
            if (trung) return res.status(409).json({ success: false, error: `Số ${chuoi(phone)} đã là tài xế ${trung.code} — ${trung.name}` })
            d.phone = chuoi(phone)
        }
        if (vehicleType !== undefined) d.vehicleType = chuoi(vehicleType) || null
        if (vehiclePlate !== undefined || licensePlate !== undefined) d.vehiclePlate = chuoi(vehiclePlate) || chuoi(licensePlate) || null
        if (status !== undefined && status !== null && status !== '') {
            if (!TRANG_THAI.includes(String(status))) {
                return res.status(400).json({ success: false, error: `Trạng thái tài xế không hợp lệ: ${String(status)}` })
            }
            d.status = String(status)
        }
        if (notes !== undefined) d.notes = chuoi(notes) || null
        const data = await prisma.driver.update({ where: { id: cu.id }, data: d })
        res.json({ success: true, data })
    } catch (err) {
        console.error('Update driver error:', err)
        res.status(500).json({ success: false, error: 'Không cập nhật được tài xế' })
    }
})

// DELETE /api/drivers/:id — còn tuyến chưa kết thúc / đơn giao mở ⇒ 409 (chuyển «Ngưng hoạt động» thay vì xoá)
router.delete('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const cu = await prisma.driver.findUnique({ where: { id: String(req.params.id) }, select: { id: true } })
        if (!cu) return res.json({ success: true, daXoaTruoc: true })
        const tuyenMo = await prisma.deliveryRoute.count({ where: { driverId: cu.id, status: { in: ['planned', 'in_progress'] } } })
        const donMo = tuyenMo ? 0 : await prisma.shippingOrder.count({ where: { driverId: cu.id, status: { in: GIAO_DANG_MO } } })
        if (tuyenMo || donMo) {
            return res.status(409).json({
                success: false,
                error: `Tài xế còn ${tuyenMo ? `${tuyenMo} tuyến chưa kết thúc` : `${donMo} đơn giao đang mở`} — xong việc trước, hoặc chuyển tài xế sang «Ngưng hoạt động»`,
            })
        }
        await prisma.driver.delete({ where: { id: cu.id } })
        res.json({ success: true })
    } catch (err) {
        console.error('Delete driver error:', err)
        res.status(500).json({ success: false, error: 'Không xoá được tài xế' })
    }
})

export default router
