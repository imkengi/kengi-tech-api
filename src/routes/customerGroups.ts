import { Router, Response } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { requirePermission } from '../middleware/permissionMiddleware'

/* NHÓM KHÁCH HÀNG — soát lại 04/12/2026 (đợt «Đối tác»).
 *  - Trước đây KHÔNG kiểm quyền: ai đăng nhập (thu ngân, tài xế…) cũng thêm/sửa/xoá được nhóm.
 *    Nay: xem = customer_groups.view HOẶC customers.view (danh sách khách cần tên nhóm để hiện nhãn);
 *    thêm/sửa/xoá theo customer_groups.create / .edit / .delete (đã có trong bảng phân quyền).
 *  - Bỏ bộ đệm RAM 300 giây: prod chạy nhiều bản và không có Redis — sửa/xoá ở bản này, bản kia vẫn trả
 *    nhóm cũ tới 5 phút (PUT/DELETE còn không xoá bộ đệm ngay trên chính bản đó). Bảng nhóm chỉ vài dòng.
 *  - PUT không gửi `discount` ⇒ GIỮ nguyên (trước đây bị đặt về 0). Tên trống ⇒ 400, trùng tên ⇒ 409, nhóm đã xoá ⇒ 404.
 *  - Xoá nhóm đang có khách ⇒ gỡ khách khỏi nhóm trước (khách còn nguyên, chỉ thành «chưa vào nhóm»), cùng một giao dịch.
 *  - `discount` CHƯA được áp tự động khi bán (màn bán hàng không đọc cột này) — giữ cột cho dữ liệu cũ,
 *    giao diện không mời nhập nữa để khỏi hứa một mức giảm không xảy ra. */

const router = Router()

const KEM_SO_KHACH = { _count: { select: { customers: true } } } as const

const chuanTen = (v: unknown) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, 100)
/** Màu nhãn: mã hex hoặc tên màu CSS ngắn — giá trị khác bị từ chối thay vì lưu chuỗi lạ vào style */
const MAU_HOP_LE = /^(#[0-9a-f]{3,8}|[a-z]{3,20})$/i

function loi500(res: Response, err: unknown, viec: string) {
    console.error(`customer-groups ${viec}:`, err)
    res.status(500).json({ success: false, error: `Không ${viec} được nhóm khách — thử lại sau ít phút` })
}

async function trungTen(prisma: any, ten: string, boQuaId?: string): Promise<boolean> {
    const ds = await prisma.customerGroup.findMany({ where: { name: { equals: ten, mode: 'insensitive' } }, select: { id: true } })
    return ds.some((g: { id: string }) => g.id !== boQuaId)
}

// GET /api/customer-groups — kèm số khách mỗi nhóm
router.get('/', authMiddleware, requirePermission('customer_groups.view', 'customers.view'), async (req: AuthRequest, res: Response) => {
    try {
        const groups = await req.storePrisma!.customerGroup.findMany({ include: KEM_SO_KHACH, orderBy: { name: 'asc' } })
        res.json({ success: true, data: groups })
    } catch (err) {
        loi500(res, err, 'đọc')
    }
})

// POST /api/customer-groups
router.post('/', authMiddleware, requirePermission('customer_groups.create'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const name = chuanTen(req.body?.name)
        if (!name) return res.status(400).json({ success: false, error: 'Nhập tên nhóm' })
        if (await trungTen(prisma, name)) return res.status(409).json({ success: false, error: `Đã có nhóm «${name}»` })
        const mau = String(req.body?.color ?? '').trim()
        const ck = Number(req.body?.discount)
        const group = await prisma.customerGroup.create({
            data: {
                name,
                color: MAU_HOP_LE.test(mau) ? mau : '#6366f1',
                discount: Number.isFinite(ck) && ck > 0 ? Math.min(ck, 100) : 0,
            },
            include: KEM_SO_KHACH,
        })
        res.status(201).json({ success: true, data: group })
    } catch (err) {
        loi500(res, err, 'thêm')
    }
})

// PUT /api/customer-groups/:id — chỉ đổi trường được gửi
router.put('/:id', authMiddleware, requirePermission('customer_groups.edit'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const id = String(req.params.id)
        const cu = await prisma.customerGroup.findFirst({ where: { id }, select: { id: true } })
        if (!cu) return res.status(404).json({ success: false, error: 'Nhóm này không còn — tải lại trang' })

        const data: { name?: string; color?: string; discount?: number } = {}
        if (req.body?.name !== undefined) {
            const name = chuanTen(req.body.name)
            if (!name) return res.status(400).json({ success: false, error: 'Nhập tên nhóm' })
            if (await trungTen(prisma, name, id)) return res.status(409).json({ success: false, error: `Đã có nhóm «${name}»` })
            data.name = name
        }
        if (req.body?.color !== undefined) {
            const mau = String(req.body.color ?? '').trim()
            if (!MAU_HOP_LE.test(mau)) return res.status(400).json({ success: false, error: 'Màu nhãn không hợp lệ' })
            data.color = mau
        }
        if (req.body?.discount !== undefined) {
            const ck = Number(req.body.discount)
            if (!Number.isFinite(ck) || ck < 0 || ck > 100) return res.status(400).json({ success: false, error: 'Chiết khấu phải từ 0 đến 100%' })
            data.discount = ck
        }
        const group = await prisma.customerGroup.update({ where: { id }, data, include: KEM_SO_KHACH })
        res.json({ success: true, data: group })
    } catch (err) {
        loi500(res, err, 'sửa')
    }
})

// DELETE /api/customer-groups/:id — gỡ khách khỏi nhóm rồi xoá nhóm (cùng một giao dịch)
router.delete('/:id', authMiddleware, requirePermission('customer_groups.delete'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const id = String(req.params.id)
        const cu = await prisma.customerGroup.findFirst({ where: { id }, select: { id: true } })
        if (!cu) return res.status(404).json({ success: false, error: 'Nhóm này không còn — tải lại trang' })
        const [go] = await prisma.$transaction([
            prisma.customer.updateMany({ where: { groupId: id }, data: { groupId: null } }),
            prisma.customerGroup.delete({ where: { id } }),
        ])
        res.json({ success: true, data: { soKhachGo: go.count } })
    } catch (err) {
        loi500(res, err, 'xoá')
    }
})

export default router
