import { Router, Response } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { requirePermission } from '../middleware/permissionMiddleware'

const router = Router()

/*
 * NHẬT KÝ HOẠT ĐỘNG CỦA CỬA HÀNG (bảng AuditLog).
 *
 * Vá 05/12/2026 (đọc mã 03/12):
 *  - GET từng chỉ có authMiddleware ⇒ thu ngân, tài xế… đọc được 200 dòng nhật ký của CẢ cửa hàng. Nay đòi đúng quyền
 *    menu web đang dùng: «Nhật Ký» /dashboard-activity = activity_log.view, «Kiểm Tra» /dashboard-audit = audit.view
 *    (requirePermission là HOẶC; chủ/admin luôn qua). App Android gác màn "audit-logs" bằng họ quyền activity_log.
 *  - GET từng đệm 300 giây mỗi bộ lọc. Prod không có Redis ⇒ bộ đệm nằm trong RAM TỪNG bản máy (tới 3 bản), cacheDel của
 *    POST chỉ xoá ở bản nhận POST ⇒ bản khác trả nhật ký cũ tới 5 phút. Bỏ đệm: take 200 theo chỉ mục createdAt là rẻ.
 *  - POST từng lấy userId / userName / ipAddress từ body ⇒ tài khoản nào (kể cả khoá API) cũng ghi được dòng nhật ký đứng
 *    tên NGƯỜI KHÁC, IP tuỳ ý, action tuỳ ý. Nặng hơn vẻ ngoài: nhật ký không chỉ để xem — importReceipts.ts
 *    (demLanTraSauKhiLap) đếm dòng `pay_supplier` / `pay_supplier_batch` để CHẶN huỷ/xoá phiếu nhập, admin.ts đọc
 *    `reject_return_tiktok`. Nay: người ghi = chủ phiên (tên tra từ bảng User, chỉ select name), IP = req.ip (app đặt
 *    `trust proxy 1` ⇒ địa chỉ Cloud Run ghi nhận, khách không giả được bằng header X-Forwarded-For tự gửi; đo prod 05/12:
 *    trùng IP middleware ghi cho cùng lượt gọi 3/3), action chỉ trong HANH_DONG_TAY — không bao giờ trùng action máy chủ
 *    tự ghi rồi đọc lại. Đo 30 ngày (04/11→05/12): 0 lượt POST; web và Android chỉ GỌI GET.
 */

/** Action được ghi TAY qua POST — đúng bộ hai trang web hiểu (dashboard-audit AuditAction). Cố ý KHÔNG có action nghiệp vụ
 *  máy chủ tự ghi (pay_supplier, pay_debt, dispute_return, status_change…): có máy đọc chúng để ra quyết định. */
export const HANH_DONG_TAY = ['create', 'update', 'delete', 'view', 'export', 'login', 'logout', 'config'] as const
const DANG_DOI_TUONG = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/
const TOI_DA_MA_DOI_TUONG = 100
export const TOI_DA_CHI_TIET = 2000
const KY_TU_DIEU_KHIEN = /[\u0000-\u001f\u007f]/

export type DongNhatKyTay = { action: string; entity: string; entityId: string | null; details: string | null }

/**
 * Kiểm body của POST /api/audit-logs. Chỉ đọc action / entity / entityId / details; userId, userName, ipAddress,
 * deviceInfo trong body bị BỎ QUA (máy chủ tự điền). Sai thì trả lý do — KHÔNG cắt bớt cho vừa.
 */
export function kiemDongNhatKy(body: unknown): { loi: string } | { dong: DongNhatKyTay } {
    const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>

    if (typeof b.action !== 'string' || !(HANH_DONG_TAY as readonly string[]).includes(b.action)) {
        return { loi: `action phải là một trong: ${HANH_DONG_TAY.join(', ')}` }
    }
    if (typeof b.entity !== 'string' || !DANG_DOI_TUONG.test(b.entity)) {
        return { loi: 'entity bắt buộc: chữ cái đầu, chỉ chữ / số / _ / -, tối đa 40 ký tự (vd "products", "Product")' }
    }

    let entityId: string | null = null
    if (b.entityId !== undefined && b.entityId !== null) {
        if (typeof b.entityId === 'number' && Number.isFinite(b.entityId)) entityId = String(b.entityId)
        else if (typeof b.entityId === 'string') entityId = b.entityId.trim() || null
        else return { loi: 'entityId phải là chuỗi hoặc số' }
        if (entityId && (entityId.length > TOI_DA_MA_DOI_TUONG || KY_TU_DIEU_KHIEN.test(entityId))) {
            return { loi: `entityId tối đa ${TOI_DA_MA_DOI_TUONG} ký tự, không chứa ký tự điều khiển` }
        }
    }

    let details: string | null = null
    if (b.details !== undefined && b.details !== null) {
        if (typeof b.details === 'string') details = b.details
        else if (typeof b.details === 'object') details = JSON.stringify(b.details)
        else details = String(b.details)
        if (details.length > TOI_DA_CHI_TIET) {
            return { loi: `details tối đa ${TOI_DA_CHI_TIET} ký tự (đang có ${details.length})` }
        }
        if (!details) details = null
    }

    return { dong: { action: b.action, entity: b.entity, entityId, details } }
}

/** Tên người ghi: tên trong bảng User của cửa hàng (token không mang tên), hụt thì email. Đi bằng khoá API thì ghi rõ. */
async function tenNguoiGhi(req: AuthRequest): Promise<string> {
    let ten = ''
    try {
        const u = await req.storePrisma!.user.findUnique({ where: { id: req.user!.userId }, select: { name: true } })
        ten = String(u?.name || '').trim()
    } catch {
        /* đọc tên hỏng ⇒ dùng email: vẫn đúng người, chỉ kém dễ đọc */
    }
    const nguoi = ten || req.user?.email || req.user!.userId
    return (req as any).viaApiKey ? `${nguoi} (khoá API)` : nguoi
}

// GET /api/audit-logs
router.get('/', authMiddleware, requirePermission('activity_log.view', 'audit.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { search, action, entity } = req.query
        // Chỉ nhận chuỗi: ?action[]=a hay ?action[not]=x (qs dựng mảng / đối tượng) không được thành toán tử Prisma hay lỗi 500
        for (const [ten, gt] of Object.entries({ search, action, entity })) {
            if (gt !== undefined && typeof gt !== 'string') {
                return res.status(400).json({ success: false, error: `Tham số ${ten} phải là chuỗi` })
            }
        }
        const where: any = {}
        if (action && action !== 'all') where.action = action
        if (entity && entity !== 'all') where.entity = entity
        if (search) {
            const q = String(search)
            where.OR = [
                { userName: { contains: q, mode: 'insensitive' } },
                { details: { contains: q, mode: 'insensitive' } },
                { entity: { contains: q, mode: 'insensitive' } },
            ]
        }
        const data = await prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, take: 200 })
        res.json({ success: true, data })
    } catch (err) {
        console.error('[audit-logs] GET lỗi:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// POST /api/audit-logs — ghi tay một dòng nhật ký ĐỨNG TÊN CHÍNH NGƯỜI GỌI
router.post('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        if (!req.user?.userId) {
            return res.status(401).json({ success: false, error: 'Không xác định được người ghi nhật ký' })
        }
        const kq = kiemDongNhatKy(req.body)
        if ('loi' in kq) return res.status(400).json({ success: false, error: kq.loi })

        const prisma = req.storePrisma!
        const data = await prisma.auditLog.create({
            data: {
                ...kq.dong,
                userId: req.user.userId,
                userName: await tenNguoiGhi(req),
                ipAddress: req.ip || null,
            },
        })
        res.status(201).json({ success: true, data })
    } catch (err) {
        console.error('[audit-logs] POST lỗi:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

export default router
