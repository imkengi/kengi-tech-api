import { Router, Response } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { validate } from '../middleware/validate'
import { CreateBrandSchema, UpdateBrandSchema } from '../schemas'
import { cacheGet, cacheSet, cacheDel } from '../lib/cache'

/* BẢNG Brand KHÔNG CÓ CỘT branchId (03/12/2026). Các truy vấn ở đây từng rải `...getBranchFilter(req)` — người dùng
 * chi nhánh PHỤ nhận { branchId } ⇒ Prisma báo "Unknown argument" ⇒ 500 ở cả danh sách lẫn sửa/xoá thương hiệu.
 * Thương hiệu dùng chung toàn cửa hàng, như Product/Category. */
const router = Router()

// GET /api/brands/stats
router.get('/stats', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const brands = await prisma.brand.findMany()
        /* groupBy theo brandId CÓ MỘT NHÓM brandId = null (mã chưa gắn thương hiệu). Bản cũ lấy "tổng mã − Σ các nhóm"
         * ⇒ trừ luôn nhóm null ⇒ noBrand LUÔN = 0; và "thương hiệu nhiều mã nhất" có thể rơi vào nhóm null ⇒ null. */
        const distribution: Array<{ brandId: string | null; _count: number }> = (await prisma.product.groupBy({ by: ['brandId'], _count: true })) as any
        const totalProducts = distribution.reduce((s, d) => s + (Number(d._count) || 0), 0)
        const noBrand = Number(distribution.find(d => d.brandId == null)?._count) || 0
        const topBrand = distribution.filter(d => d.brandId != null).sort((a, b) => b._count - a._count)[0]
        const topBrandName = topBrand ? brands.find((b: any) => b.id === topBrand.brandId)?.name ?? null : null
        const byBrand = brands.map((b: any) => ({
            id: b.id, name: b.name, products: distribution.find((d: any) => d.brandId === b.id)?._count || 0
        })).sort((a: any, b: any) => b.products - a.products)
        res.json({ success: true, data: { total: brands.length, totalProducts, noBrand, topBrand: topBrandName, byBrand } })
    } catch (err) { res.status(500).json({ success: false, error: 'Internal server error' }) }
})

// GET /api/brands
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const schema = req.user?.storeSchema || 'default'
        const cacheKey = `${schema}:brands:${JSON.stringify(req.query)}`
        const cached = await cacheGet(cacheKey)
        if (cached) return res.json(cached)
        const prisma = req.storePrisma!
        const brands = await prisma.brand.findMany({
            orderBy: { createdAt: 'desc' },
        })
        // Đếm số sản phẩm theo từng thương hiệu (1 query gộp thay vì N query)
        const distribution = await prisma.product.groupBy({ by: ['brandId'], _count: true })
        const countMap = new Map<string, number>(
            distribution.map((d: any) => [d.brandId, d._count as number]),
        )
        const _response = brands.map(b => ({
            ...b,
            createdAt: b.createdAt.toISOString(),
            productCount: countMap.get(b.id) || 0,
        }))
        await cacheSet(cacheKey, _response, 300)
        res.json(_response)
    } catch (err) {
        console.error('Get brands error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// POST /api/brands
router.post('/', authMiddleware, validate(CreateBrandSchema), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        // Trùng tên (không phân biệt hoa thường) ⇒ báo, đừng đẻ "Samsung" thứ hai — PUT đã chặn trùng, POST thì chưa
        const ten = String(req.body?.name ?? '').trim()
        if (ten) {
            const dup = await prisma.brand.findFirst({ where: { name: { equals: ten, mode: 'insensitive' } }, select: { id: true } })
            if (dup) return res.status(409).json({ success: false, error: `Thương hiệu «${ten}» đã có — tìm trong danh sách để dùng lại.` }) as any
        }
        const brand = await prisma.brand.create({ data: { ...req.body, ...(ten ? { name: ten } : {}) } })
        cacheDel(`${req.user?.storeSchema || 'default'}:brands:*`).catch(() => { })
        res.status(201).json({ success: true, data: { ...brand, createdAt: brand.createdAt.toISOString() } })
    } catch (err) {
        console.error('Create brand error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// PUT /api/brands/:id
router.put('/:id', authMiddleware, validate(UpdateBrandSchema), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { id } = req.params
        const { name, description } = req.body

        const existing = await prisma.brand.findFirst({
            where: { id: String(id) },
        })
        if (!existing) return res.status(404).json({ success: false, error: 'Không tìm thấy thương hiệu' }) as any

        // Check for duplicate name (exclude current brand)
        if (name) {
            const dup = await prisma.brand.findFirst({
                where: { name: { equals: String(name).trim(), mode: 'insensitive' }, id: { not: String(id) } },
            })
            if (dup) return res.status(409).json({ success: false, error: `Tên «${String(name).trim()}» đã là một thương hiệu khác — chọn tên khác.` }) as any
        }

        const brand = await prisma.brand.update({
            where: { id: String(id) },
            data: {
                ...(name !== undefined && { name }),
                ...(description !== undefined && { description }),
            },
        })
        // Sửa/xoá trước đây KHÔNG xoá đệm ⇒ danh sách vẫn hiện tên cũ / thương hiệu đã xoá tới 5 phút (03/12/2026)
        cacheDel(`${req.user?.storeSchema || 'default'}:brands:*`).catch(() => { })
        res.json({ success: true, data: { ...brand, createdAt: brand.createdAt.toISOString() } })
    } catch (err) {
        console.error('Update brand error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// DELETE /api/brands/:id
router.delete('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { id } = req.params

        const existing = await prisma.brand.findFirst({
            where: { id: String(id) },
        })
        if (!existing) return res.status(404).json({ success: false, error: 'Không tìm thấy thương hiệu' }) as any

        // Check if brand has products before deleting
        const productCount = await prisma.product.count({ where: { brandId: String(id) } })
        if (productCount > 0) {
            return res.status(409).json({
                success: false,
                error: `Thương hiệu «${existing.name}» đang gắn với ${productCount} mã hàng — đổi các mã đó sang thương hiệu khác rồi mới xoá được.`,
            }) as any
        }

        await prisma.brand.delete({ where: { id: String(id) } })
        cacheDel(`${req.user?.storeSchema || 'default'}:brands:*`).catch(() => { })
        res.json({ success: true, message: 'Brand deleted successfully' })
    } catch (err) {
        console.error('Delete brand error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

export default router
