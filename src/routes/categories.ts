import { Router, Response } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { requirePermission, coQuyen } from '../middleware/permissionMiddleware'
import { validate } from '../middleware/validate'
import { CreateCategorySchema, UpdateCategorySchema } from '../schemas'
import { cacheGet, cacheSet, cacheDel } from '../lib/cache'
import { xemGiaVon, boTruong } from '../lib/anTruongTheoQuyen'

const router = Router()

// GET /api/categories/stats
router.get('/stats', authMiddleware, requirePermission('categories.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const categories = await prisma.category.findMany({
            include: {
                _count: { select: { products: true } },
                products: { select: { stock: true, minStock: true } },
            },
        })
        const total = categories.length
        const totalProducts = categories.reduce((s, c) => s + c._count.products, 0)
        const emptyCategories = categories.filter(c => c._count.products === 0).length
        const allProds = categories.flatMap(c => (c as any).products || [])
        const outOfStock = allProds.filter((p: any) => (p.stock ?? 0) <= 0).length
        const lowStock = allProds.filter((p: any) => (p.stock ?? 0) > 0 && (p.stock ?? 0) <= (p.minStock ?? 5)).length
        res.json({ success: true, data: { total, totalProducts, emptyCategories, outOfStock, lowStock } })
    } catch (err) {
        console.error('Category stats error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// GET /api/categories — tree or flat
/* Ai xem được hàng hoá (products.view: thu ngân, nhân viên, kỹ thuật) cũng đọc được danh mục (28/12/2026): app bán hàng phải biết cây nhóm hàng mới
 * áp được khuyến mãi theo nhóm. Không có categories.view thì KHÔNG kèm tồn, giá trị kho (tính từ giá vốn), giá trung bình của nhóm. Hai bản để
 * HAI ô đệm — chung một ô là bản có giá vốn của chủ trả thẳng cho thu ngân. */
router.get('/', authMiddleware, requirePermission('categories.view', 'products.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const schema = req.user?.storeSchema || 'default'
        const { format, parentId, level } = req.query
        const kemSoKho = await coQuyen(req, 'categories.view')

        const cacheKey = `${schema}:categories:${kemSoKho ? 'du' : 'gon'}:${format || 'flat'}:${parentId || ''}:${level || ''}`
        // Giá trị kho tính theo giá vốn: có «Danh mục › Xem» mà không có ô «Giá vốn» thì bỏ, SAU khi đọc đệm (29/12/2026)
        const traVe = async (kq: any) => res.json(!kemSoKho || format === 'tree' || await xemGiaVon(req)
            ? kq : { ...kq, data: kq.data.map((c: any) => boTruong(c, 'totalStockValue')) })
        const cached = await cacheGet(cacheKey)
        if (cached) return await traVe(cached)

        const where: any = {}
        if (parentId) where.parentId = parentId as string
        if (level) where.level = parseInt(level as string)

        if (format === 'tree') {
            // Category KHÔNG có cột branchId — getBranchFilter ở đây làm người dùng chi nhánh phụ nhận 500 (03/12/2026)
            const allCategories = await prisma.category.findMany({
                orderBy: [{ level: 'asc' }, { name: 'asc' }],
                include: { _count: { select: { products: true } } },
            })

            const roots = allCategories.filter(c => c.level === 1)
            const tree = roots.map(root => {
                const subs = allCategories
                    .filter(c => c.parentId === root.id)
                    .map(sub => ({
                        ...mapCategory(sub),
                        productCount: sub._count.products,
                        children: allCategories
                            .filter(c => c.parentId === sub.id)
                            .map(leaf => ({
                                ...mapCategory(leaf),
                                productCount: leaf._count.products,
                                children: [],
                            })),
                    }))
                return {
                    ...mapCategory(root),
                    productCount: root._count.products,
                    children: subs,
                }
            })
            const treeResponse = { success: true, data: tree }
            await cacheSet(cacheKey, treeResponse, 300)
            res.json(treeResponse)
        } else {
            const categories = await prisma.category.findMany({
                where,
                orderBy: [{ level: 'asc' }, { name: 'asc' }],
                include: {
                    parent: { select: { id: true, name: true } },
                    _count: { select: { products: true, children: true } },
                    ...(kemSoKho && {
                        products: {
                            select: { stock: true, costPrice: true, sellingPrice: true, minStock: true, productType: true, mergedIntoId: true },
                        },
                    }),
                },
            })
            const data = categories.map(c => {
                const chung = {
                    ...mapCategory(c),
                    parentName: (c as any).parent?.name ?? null,
                    productCount: (c as any)._count?.products ?? 0,
                    childrenCount: (c as any)._count?.children ?? 0,
                }
                if (!kemSoKho) return chung
                const prods = (c as any).products ?? []
                /* Tồn + giá trị dùng ĐÚNG vị từ của báo cáo tồn kho (lib/tonKho.ts) và thẻ "Vốn nằm trong kho" trang Sản
                 * phẩm (03/12/2026): chỉ hàng hoá, chỉ tồn DƯƠNG, bỏ mã đã gộp. Bản cũ cộng cả tồn âm (giá trị tụt lặng
                 * lẽ) và mã gộp (hàng đếm hai lần) ⇒ trang Danh mục và trang Sản phẩm ra hai con số "giá trị kho". */
                const coTon = prods.filter((p: any) => (p.productType ?? 'goods') === 'goods' && !p.mergedIntoId && (p.stock ?? 0) > 0)
                const totalStock = coTon.reduce((s: number, p: any) => s + (p.stock ?? 0), 0)
                const totalStockValue = coTon.reduce((s: number, p: any) => s + ((p.costPrice ?? 0) * (p.stock ?? 0)), 0)
                const totalRetailValue = coTon.reduce((s: number, p: any) => s + ((p.sellingPrice ?? 0) * (p.stock ?? 0)), 0)
                const outOfStockCount = prods.filter((p: any) => (p.stock ?? 0) <= 0).length
                const lowStockCount = prods.filter((p: any) => (p.stock ?? 0) > 0 && (p.stock ?? 0) <= (p.minStock ?? 5)).length
                // Giá bán TB của nhóm (03/12/2026) — trang Danh mục từng tự tính từ useProducts({pageSize: 9999}) mà
                // /products kẹp 1000 mã ⇒ nhóm nào nằm ngoài 1000 mã đầu ra "TB 0₫"; tính ở đây trên đủ mã.
                const avgPrice = prods.length ? Math.round(prods.reduce((s: number, p: any) => s + (p.sellingPrice ?? 0), 0) / prods.length) : 0
                return {
                    ...chung,
                    totalStock,
                    totalStockValue,
                    totalRetailValue,
                    outOfStockCount,
                    lowStockCount,
                    avgPrice,
                }
            })
            const flatResponse = { success: true, data }
            await cacheSet(cacheKey, flatResponse, 300)
            await traVe(flatResponse)
        }
    } catch (err) {
        console.error('Get categories error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// GET /api/categories/:id
router.get('/:id', authMiddleware, requirePermission('categories.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const category = await prisma.category.findFirst({
            where: { id: req.params.id as string },
            include: {
                parent: { select: { id: true, name: true } },
                children: { include: { children: true, _count: { select: { products: true } } } },
                _count: { select: { products: true } },
            },
        })
        if (!category) { res.status(404).json({ success: false, error: 'Không tìm thấy nhóm hàng' }); return }

        res.json({
            success: true,
            data: {
                ...mapCategory(category),
                parent: category.parent,
                children: category.children.map((c: any) => ({
                    ...mapCategory(c),
                    productCount: c._count?.products ?? 0,
                    children: c.children?.map((gc: any) => ({ ...mapCategory(gc) })) ?? [],
                })),
                productCount: category._count.products,
            },
        })
    } catch (err) {
        console.error('Get category error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// POST /api/categories
router.post('/', authMiddleware, requirePermission('categories.create'), validate(CreateCategorySchema), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { name, description, color, parentId } = req.body
        if (!name) { res.status(400).json({ success: false, error: 'Chưa nhập tên nhóm hàng' }); return }

        let level = 1
        if (parentId) {
            const parent = await prisma.category.findUnique({ where: { id: parentId }, select: { level: true } })
            if (!parent) { res.status(400).json({ success: false, error: 'Không tìm thấy nhóm cha — có thể vừa bị xoá; tải lại trang rồi chọn lại.' }); return }
            if (parent.level >= 3) { res.status(400).json({ success: false, error: 'Danh mục tối đa 3 cấp — nhóm cha đã ở cấp 3, chọn nhóm cha cấp cao hơn.' }); return }
            level = parent.level + 1
        }

        const category = await prisma.category.create({ data: { name, description, color, parentId, level } })
        cacheDel(`${req.user?.storeSchema || 'default'}:categories:*`).catch(() => { })
        res.status(201).json({ success: true, data: mapCategory(category) })
    } catch (err) {
        console.error('Create category error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// PUT /api/categories/:id
router.put('/:id', authMiddleware, requirePermission('categories.edit'), validate(UpdateCategorySchema), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { name, description, color, parentId } = req.body
        const catId = String(req.params.id)

        const existing = await prisma.category.findFirst({ where: { id: catId } })
        if (!existing) { res.status(404).json({ success: false, error: 'Không tìm thấy nhóm hàng' }); return }

        /* ĐỔI NHÓM CHA ⇒ CẢ NHÁNH ĐI THEO (03/12/2026). Bản cũ chỉ đổi `level` của chính nhóm này: nhóm con/cháu giữ cấp
         * cũ (sai), chuyển được nhóm vào CON CHÁU của chính nó (vòng cha–con ⇒ cả nhánh biến khỏi cây), và nhánh nhiều
         * tầng chuyển xuống dưới nhóm khác thành 4–5 cấp trong khi cây chỉ hiện 3. Trang web đã chặn chọn con cháu làm
         * cha, nhưng máy chủ là chốt cuối (app/API gọi thẳng). */
        let level = existing.level
        let capMoiNhanh: Array<{ id: string; level: number }> = []
        const moiCha: string | null | undefined = parentId === undefined ? undefined : (parentId || null)
        if (moiCha !== undefined && moiCha !== (existing.parentId || null)) {
            if (moiCha === catId) { res.status(400).json({ success: false, error: 'Không chọn chính nhóm này làm nhóm cha được.' }); return }
            if (moiCha) {
                const parent = await prisma.category.findUnique({ where: { id: moiCha }, select: { level: true } })
                if (!parent) { res.status(400).json({ success: false, error: 'Không tìm thấy nhóm cha — có thể vừa bị xoá; tải lại trang rồi chọn lại.' }); return }
                level = parent.level + 1
            } else level = 1
            const tatCa: Array<{ id: string; parentId: string | null }> = await prisma.category.findMany({ select: { id: true, parentId: true } })
            const conCua = new Map<string, string[]>()
            for (const n of tatCa) if (n.parentId) conCua.set(n.parentId, [...(conCua.get(n.parentId) ?? []), n.id])
            // Độ sâu TƯƠNG ĐỐI của từng nhóm trong nhánh (nhóm này = 0) — đo theo cây thật, không tin cột level cũ
            const sauCua = new Map<string, number>([[catId, 0]])
            const hang = [catId]
            while (hang.length) {
                const x = hang.shift()!
                for (const c of conCua.get(x) ?? []) if (!sauCua.has(c)) { sauCua.set(c, (sauCua.get(x) ?? 0) + 1); hang.push(c) }
            }
            if (moiCha && sauCua.has(moiCha)) { res.status(400).json({ success: false, error: 'Không chuyển nhóm vào bên trong nhóm con của chính nó được.' }); return }
            const sauNhat = Math.max(0, ...Array.from(sauCua.values()))
            if (level + sauNhat > 3) {
                res.status(400).json({
                    success: false,
                    error: level > 3
                        ? 'Danh mục tối đa 3 cấp — nhóm cha đã ở cấp 3, chọn nhóm cha cấp cao hơn.'
                        : `Danh mục tối đa 3 cấp — nhóm này còn ${sauNhat} tầng nhóm con, chuyển vào đây sẽ thành ${level + sauNhat} cấp. Chọn nhóm cha cấp cao hơn.`,
                })
                return
            }
            capMoiNhanh = Array.from(sauCua.entries()).filter(([id]) => id !== catId).map(([id, d]) => ({ id, level: level + d }))
        }

        const category = await prisma.category.update({
            where: { id: catId },
            data: { ...(name !== undefined && { name }), ...(description !== undefined && { description }), ...(color !== undefined && { color }), ...(moiCha !== undefined && { parentId: moiCha }), level },
        })
        for (const n of capMoiNhanh) await prisma.category.update({ where: { id: n.id }, data: { level: n.level } })
        cacheDel(`${req.user?.storeSchema || 'default'}:categories:*`).catch(() => { })
        res.json({ success: true, data: mapCategory(category) })
    } catch (err) {
        console.error('Update category error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// DELETE /api/categories/:id
router.delete('/:id', authMiddleware, requirePermission('categories.delete'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        // Lời báo tiếng Việt, nói cách gỡ (03/12/2026) — trang Danh mục trước đây chỉ hiện "Lỗi xóa"
        const childCount = await prisma.category.count({ where: { parentId: req.params.id as string } })
        if (childCount > 0) { res.status(400).json({ success: false, error: `Nhóm này còn ${childCount} nhóm con — xoá hoặc chuyển các nhóm con sang nhóm khác trước.` }); return }

        const productCount = await prisma.product.count({ where: { categoryId: req.params.id as string } })
        if (productCount > 0) { res.status(400).json({ success: false, error: `Nhóm này còn ${productCount} mã hàng — chuyển các mã sang nhóm khác (sửa sản phẩm hoặc nhập Excel) rồi mới xoá được.` }); return }

        await prisma.category.delete({ where: { id: req.params.id as string } })
        cacheDel(`${req.user?.storeSchema || 'default'}:categories:*`).catch(() => { })
        res.json({ success: true, message: 'Category deleted' })
    } catch (err) {
        console.error('Delete category error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

function mapCategory(c: any) {
    return {
        id: c.id, name: c.name, description: c.description, color: c.color,
        level: c.level, parentId: c.parentId,
        createdAt: c.createdAt instanceof Date ? c.createdAt.toISOString() : c.createdAt,
    }
}

export default router
