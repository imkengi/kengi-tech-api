import { Router, Request, Response } from 'express'
import { authMiddleware, AuthRequest, getBranchId } from '../middleware/auth'
import { requireRole } from '../middleware/roleMiddleware'
import { requirePermission, coQuyen } from '../middleware/permissionMiddleware'
import { cacheDel } from '../lib/cache'
import { docDemTheoTon, ghiDemTheoTon } from '../lib/phienBanTon'
import { validate } from '../middleware/validate'
import { CreateProductSchema, UpdateProductSchema } from '../schemas'
import { emitProductEvent } from '../lib/webhookDispatch'
import { adjustSellableStock } from '../lib/warehouseHelper'
import { apLocTon, lapBaoCaoTonKho } from '../lib/tonKho'
import { loiGhiSanPham, loiXoaMaConTon } from '../lib/loiSanPham'
import { QUYEN_GIA_VON, xemGiaVon, boTruong, cheSoTien } from '../lib/anTruongTheoQuyen'

const router = Router()

/* GIÁ VỐN THEO QUYỀN (29/12/2026, lib/anTruongTheoQuyen): bốn đường đọc dưới đây mở cho cả người không có ô «Giá vốn» ⇒ bỏ trường
 * SAU khi đọc bộ đệm. Bộ đệm dùng chung mọi người cùng cửa hàng và luôn giữ bản ĐỦ trường. */
const boVonDanhSach = (r: any) => ({ ...r, data: { ...r.data, items: r.data.items.map((p: any) => boTruong(p, 'costPrice')) } })
const boVonThongKe = (r: any) => ({ ...r, data: boTruong(r.data, 'giaTriVon', 'thieuGiaVon') })
/** Nhóm hàng máy chủ xếp theo giá trị vốn — giữ thứ tự đó là vẫn lộ nhóm nào đọng vốn nhất, nên xếp lại theo số mã. */
const boVonBaoCaoTon = (r: any) => ({
    ...r, data: {
        ...r.data,
        tongQuan: boTruong(r.data.tongQuan, 'giaTriVon', 'thieuGiaVon'),
        theoNhom: r.data.theoNhom.map((n: any) => boTruong(n, 'giaTriVon', 'thieuGiaVon')).sort((a: any, b: any) => b.soMa - a.soMa),
    },
})

// ─── Products CRUD ──────────────────────────────────────────────────────────

// GET /api/products
router.get('/', authMiddleware, requirePermission('products.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        // Branch context: explicit ?branchId wins, then the X-Branch-Id header the
        // frontend sets when the user switches branches, else the caller's own JWT
        // branch. Used below to surface per-branch stock from the branch's default
        // warehouse — without the header check, branch switching had no effect and
        // every request showed main-branch stock.
        const branchContextId = (req.query.branchId as string) || (req.headers['x-branch-id'] as string) || getBranchId(req) || null

        const xemVon = await xemGiaVon(req)
        const traVe = (r: any) => res.json(xemVon ? r : boVonDanhSach(r))
        // Xếp theo giá vốn cũng là đọc giá vốn ⇒ thiếu quyền thì xếp như mặc định (String: `?sortBy[]=` ra mảng)
        const truyVan: any = !xemVon && String(req.query.sortBy) === 'costPrice' ? { ...req.query, sortBy: 'createdAt' } : req.query

        // Cache check — keyed on the branch context so two branches don't share a page.
        // ĐỆM THEO PHIÊN BẢN TỒN (09/11/2026): bản cũ đệm 300s trong bộ nhớ TỪNG bản Cloud Run và phiếu
        // bán không xoá ⇒ POS web / app PC / Android thấy tồn cũ tới 5 phút sau mỗi phiếu. Nay hỏi CSDL
        // phiên bản tồn TRƯỚC khi đọc dữ liệu — lệch là dựng lại, đúng trên mọi bản máy (lib/phienBanTon.ts).
        const cacheKey = `products:${req.user?.storeSchema || 'default'}:${branchContextId || 'nobranch'}:${JSON.stringify(truyVan)}`
        const { data: cached, phienBan } = await docDemTheoTon(prisma, cacheKey)
        if (cached) return traVe(cached)

        const {
            search, categoryId, brandId, stockStatus, productType, warehouseId,
            page = '1', pageSize = '20', sortBy = 'createdAt', sortOrder = 'desc' } = truyVan

        // Note: Product table does not have branchId column, so no branch filtering
        const where: any = {}

        if (search) {
            where.OR = [
                { name: { contains: search as string, mode: 'insensitive' } },
                { sku: { contains: search as string, mode: 'insensitive' } },
                { barcode: { contains: search as string, mode: 'insensitive' } },
            ]
        }
        /* LỌC NHÓM GỒM CẢ NHÓM CON (03/12/2026). Bản cũ so khớp đúng một id: chọn nhóm cha "Điện thoại" mà hàng
         * nằm hết ở nhóm con "iPhone"/"Samsung" ⇒ danh sách TRỐNG — ở bộ lọc trang Sản phẩm, POS, app. Cây tối đa
         * 3 cấp, bảng Category nhỏ ⇒ đọc một lần rồi gom hậu duệ (có chặn vòng cha–con). */
        if (categoryId) {
            const goc = String(categoryId)
            const dsNhom: Array<{ id: string; parentId: string | null }> = await prisma.category.findMany({ select: { id: true, parentId: true } })
            const conCua = new Map<string, string[]>()
            for (const n of dsNhom) if (n.parentId) conCua.set(n.parentId, [...(conCua.get(n.parentId) ?? []), n.id])
            const ids = new Set<string>([goc])
            const hang = [goc]
            while (hang.length) for (const c of conCua.get(hang.pop()!) ?? []) if (!ids.has(c)) { ids.add(c); hang.push(c) }
            where.categoryId = ids.size === 1 ? goc : { in: Array.from(ids) }
        }
        if (brandId) where.brandId = brandId as string
        if (productType) where.productType = productType as string
        /* LỌC TỒN PHẢI NẰM TRONG WHERE (15/09/2026). Bản cũ:
         *  - "Sắp hết" lọc SAU khi đã cắt trang → chỉ soi 20–50 mã của trang đang
         *    xem, còn `total`/`totalPages` thành số mã sắp hết TRONG TRANG ĐÓ;
         *  - "Hết hàng" lấy `stock = 0` trong khi /stats đếm `stock <= 0` → mã tồn
         *    âm biến mất khỏi mọi bộ lọc mà vẫn nằm trong con số "Hết hàng";
         *  - "Còn hàng" lấy `stock > 0`, gồm luôn mã sắp hết, trong khi /stats và các
         *    nút lọc đặt nó CẠNH "Sắp hết" như hai nhóm tách rời.
         * Vị từ ba nhóm nay ở MỘT chỗ: lib/tonKho.ts (dùng chung với báo cáo tồn kho
         * và bộ đo /admin/do-ton-kho). */
        await apLocTon(prisma, where, stockStatus)

        const pageNum = Math.max(1, parseInt(page as string))
        const size = Math.max(1, Math.min(1000, parseInt(pageSize as string)))
        const skip = (pageNum - 1) * size

        const [total, products] = await Promise.all([
            prisma.product.count({ where }),
            prisma.product.findMany({
                where,
                include: {
                    category: true,
                    brand: true,
                    images: true,
                    unitConversions: true
                },
                orderBy: { [sortBy as string]: sortOrder as string },
                skip,
                take: size
            }),
        ])

        let filteredProducts = products
        let filteredTotal = total

        // When warehouseId is provided (e.g. van sales), replace stock with
        // warehouse-specific quantities and filter to only stocked products.
        let warehouseStockMap: Map<string, number> | null = null
        if (warehouseId) {
            const wStocks = await (prisma as any).warehouseStock.findMany({
                where: { warehouseId: warehouseId as string, quantity: { gt: 0 } },
                select: { productId: true, quantity: true },
            })
            warehouseStockMap = new Map(wStocks.map((ws: any) => [ws.productId, ws.quantity]))
            filteredProducts = filteredProducts.filter((p: any) => warehouseStockMap!.has(p.id))
            filteredTotal = filteredProducts.length
        }

        // Per-branch stock: when a branch context exists, surface the quantity held in
        // that branch's default "main" warehouse as `branchStock`. Product.stock is left
        // as the global cross-warehouse total for backward compatibility.
        let branchStockMap: Map<string, number> | null = null
        let khoChiNhanhId: string | null = null
        let laChiNhanhChinh = false
        if (branchContextId) {
            const branchWarehouse = await (prisma as any).warehouse.findFirst({
                where: { type: 'main', isDefault: true, branchId: branchContextId },
                select: { id: true },
            })
            if (branchWarehouse) {
                khoChiNhanhId = branchWarehouse.id
                const ids = filteredProducts.map((p: any) => p.id)
                const bStocks = ids.length > 0
                    ? await (prisma as any).warehouseStock.findMany({
                        where: { warehouseId: branchWarehouse.id, productId: { in: ids } },
                        select: { productId: true, quantity: true },
                    })
                    : []
                branchStockMap = new Map(bStocks.map((ws: any) => [ws.productId, ws.quantity]))

                // Self-heal: products with no WarehouseStock row for this branch warehouse
                // get one lazily created. For the MAIN branch, seed with Product.stock
                // (legacy global stock lives there). For other branches, start at 0 —
                // stock should arrive via imports or transfers, not be duplicated.
                const isMainBranch = !!(await (prisma as any).branch.findFirst({
                    where: { id: branchContextId, isMainBranch: true },
                    select: { id: true },
                }))
                laChiNhanhChinh = isMainBranch
                const missing = filteredProducts.filter((p: any) => !branchStockMap!.has(p.id))
                for (const p of missing) {
                    try {
                        const seedQty = isMainBranch ? (p.stock ?? 0) : 0
                        await (prisma as any).warehouseStock.upsert({
                            where: { warehouseId_productId: { warehouseId: branchWarehouse.id, productId: p.id } },
                            update: {},
                            create: {
                                warehouseId: branchWarehouse.id,
                                productId: p.id,
                                productName: p.name,
                                productSku: p.sku ?? null,
                                quantity: seedQty,
                            },
                        })
                        /* Hiện ĐÚNG số vừa ghi (06/12/2026): bản cũ ghi 0 cho chi nhánh phụ nhưng trả p.stock (tồn TOÀN
                         * cửa hàng) ⇒ lần xem đầu tiên ở chi nhánh phụ thấy hàng "có sẵn" mà kho chi nhánh trống. */
                        branchStockMap!.set(p.id, seedQty)
                    } catch (err) {
                        console.error('[products] WarehouseStock auto-heal failed for', p.id, err)
                    }
                }
            }
        }

        // MÃ ĐÃ GỘP: hàng nằm ở mã đích, nhưng mã này vẫn phải hiện TỒN QUY ĐỔI
        // (26 cái = 2,6 vỉ) chứ không phải 0 kèm nhãn "Hết" — nếu không người dùng
        // tưởng hết hàng và đi nhập thêm, hoặc sàn thấy 0 rồi tắt phân loại.
        const mergedIds = [...new Set(filteredProducts
            .map((p: any) => p.mergedIntoId).filter(Boolean))] as string[]
        const mergedTargets = mergedIds.length > 0
            ? await prisma.product.findMany({
                where: { id: { in: mergedIds } },
                select: { id: true, sku: true, name: true, stock: true, baseUnit: true },
            })
            : []
        const targetMap = new Map(mergedTargets.map((t: any) => [t.id, t]))
        // Tồn CHI NHÁNH của mã gộp cũng quy đổi từ mã đích — đọc tồn riêng của mã gộp
        // là hiện "1 quy đổi" trong khi mã đích đang −5 (chủ shop hỏi 30/10/2026).
        const tonChiNhanhDich = new Map<string, number>()
        if (khoChiNhanhId && mergedIds.length > 0) {
            const rows = await (prisma as any).warehouseStock.findMany({
                where: { warehouseId: khoChiNhanhId, productId: { in: mergedIds } },
                select: { productId: true, quantity: true },
            })
            for (const r of rows) tonChiNhanhDich.set(r.productId, r.quantity)
        }
        const tonChiNhanhMaGop = (p: any) => {
            const t: any = targetMap.get(p.mergedIntoId)
            // Chưa có dòng kho: chi nhánh chính giữ tồn chung (Product.stock), chi nhánh khác = 0 — y như tự vá ở trên
            const ton = tonChiNhanhDich.get(p.mergedIntoId) ?? (laChiNhanhChinh ? (t?.stock || 0) : 0)
            return Math.round(ton / (Number(p.mergedRate) || 1) * 100) / 100
        }

        const data = filteredProducts.map((p: any) => ({
            id: p.id,
            name: p.name,
            sku: p.sku,
            barcode: p.barcode,
            description: p.description,
            productType: p.productType || 'goods',
            categoryId: p.categoryId,
            categoryName: p.category?.name || '',
            brandId: p.brandId,
            brandName: p.brand?.name || '',
            costPrice: p.costPrice,
            sellingPrice: p.sellingPrice,
            taxInclusive: p.taxInclusive,
            stock: p.mergedIntoId && targetMap.has(p.mergedIntoId)
                // Tồn theo ĐƠN VỊ CỦA MÃ NÀY = tồn mã đích ÷ hệ số, giữ số lẻ
                ? Math.round(((targetMap.get(p.mergedIntoId) as any).stock || 0) / (Number(p.mergedRate) || 1) * 100) / 100
                : (warehouseStockMap ? (warehouseStockMap.get(p.id) ?? 0) : p.stock),
            // Thông tin gộp để giao diện hiện nhãn + nhảy sang mã đích
            mergedInto: p.mergedIntoId && targetMap.has(p.mergedIntoId)
                ? {
                    id: p.mergedIntoId,
                    sku: (targetMap.get(p.mergedIntoId) as any).sku,
                    name: (targetMap.get(p.mergedIntoId) as any).name,
                    rate: Number(p.mergedRate) || 1,
                    stockGoc: (targetMap.get(p.mergedIntoId) as any).stock || 0,
                    donViGoc: (targetMap.get(p.mergedIntoId) as any).baseUnit || '',
                }
                : null,
            branchStock: !branchStockMap ? null
                : (p.mergedIntoId && targetMap.has(p.mergedIntoId) ? tonChiNhanhMaGop(p) : (branchStockMap.get(p.id) ?? 0)),
            minStock: p.minStock,
            maxStock: p.maxStock,
            baseUnit: p.baseUnit,
            invoiceUnit: (p as any).invoiceUnit ?? null,
            trackSerial: p.trackSerial,
            images: (p.images || []).map((img: any) => ({ id: img.id, url: img.url, isPrimary: img.isPrimary })),
            unitConversions: p.unitConversions || [],
            createdAt: p.createdAt?.toISOString?.() || p.createdAt,
            updatedAt: p.updatedAt?.toISOString?.() || p.updatedAt
        }))

        const response = {
            success: true,
            data: {
                items: data,
                total: filteredTotal,
                page: pageNum,
                pageSize: size,
                totalPages: Math.ceil(filteredTotal / size)
            }
        }
        // 60s chỉ còn chặn trên cho thứ NẰM NGOÀI hai bảng tồn (tên danh mục/thương hiệu, ảnh, quy đổi
        // đơn vị) — tồn/giá/mã đã có phiên bản lo. Chú thích cũ ghi "60s" nhưng mã đặt 300.
        await ghiDemTheoTon(cacheKey, phienBan, response, 60)
        traVe(response)
    } catch (err) {
        console.error('Get products error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// GET /api/products/stats — aggregate inventory stats across ALL products
router.get('/stats', authMiddleware, requirePermission('products.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const xemVon = await xemGiaVon(req)
        const traVe = (r: any) => res.json(xemVon ? r : boVonThongKe(r))

        const cacheKey = `product-stats:${req.user?.storeSchema || 'default'}`
        const { data: cached, phienBan } = await docDemTheoTon(prisma, cacheKey)   // lib/phienBanTon.ts
        if (cached) return traVe(cached)

        // Note: Product table does not have branchId column
        const [total, outOfStock, allProducts] = await Promise.all([
            prisma.product.count(),
            prisma.product.count({ where: { stock: { lte: 0 } } }),
            prisma.product.findMany({
                select: { stock: true, minStock: true, sellingPrice: true, costPrice: true, categoryId: true, productType: true, mergedIntoId: true }
            })
        ])

        // Compute lowStock (0 < stock <= minStock) and inStock (stock > minStock)
        let lowStock = 0
        let totalStockValue = 0
        let totalPrice = 0
        /* GIÁ TRỊ TỒN THEO GIÁ VỐN (03/12/2026) — `totalStockValue` cũ nhân GIÁ BÁN, cộng cả tồn âm lẫn mã đã gộp,
         * mà trang Sản phẩm ghi "GT tồn kho" ⇒ chủ shop đọc thành vốn đang nằm trong kho (thổi phồng cỡ biên lãi).
         * Giữ nguyên trường cũ cho app cũ; trường mới tính ĐÚNG vị từ của báo cáo tồn kho (lib/tonKho.ts):
         * chỉ hàng hoá, chỉ tồn DƯƠNG, bỏ mã đã gộp (hàng nằm ở mã đích). `thieuGiaVon` = mã còn tồn mà giá vốn
         * <= 0 ⇒ tổng bị hụt, màn hình phải nói ra. */
        let giaTriVon = 0
        let giaTriBan = 0
        let thieuGiaVon = 0
        const categoryCounts = new Map<string, number>()

        for (const p of allProducts) {
            const min = p.minStock ?? 5
            if (p.stock > 0 && p.stock <= min) lowStock++
            totalStockValue += p.stock * p.sellingPrice
            totalPrice += p.sellingPrice
            if (p.productType === 'goods' && !p.mergedIntoId && p.stock > 0) {
                giaTriVon += p.stock * (p.costPrice || 0)
                giaTriBan += p.stock * (p.sellingPrice || 0)
                if (!(p.costPrice > 0)) thieuGiaVon++
            }
            const catId = p.categoryId || '__none__'
            categoryCounts.set(catId, (categoryCounts.get(catId) || 0) + 1)
        }

        const inStock = total - outOfStock - lowStock
        const avgPrice = total > 0 ? Math.round(totalPrice / total) : 0

        // Get category names for top categories
        const topCats = Array.from(categoryCounts.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 6)

        const categoryIds = topCats.map(([id]) => id).filter(id => id !== '__none__')
        const categories = categoryIds.length > 0
            ? await prisma.category.findMany({ where: { id: { in: categoryIds } }, select: { id: true, name: true } })
            : []
        const catNameMap = new Map(categories.map(c => [c.id, c.name]))

        const topCategories = topCats.map(([id, count]) => ({
            id,
            name: id === '__none__' ? 'Không phân loại' : (catNameMap.get(id) || 'Không phân loại'),
            count
        }))

        const response = {
            success: true,
            data: {
                total, inStock, lowStock, outOfStock, totalStockValue, avgPrice, topCategories,
                giaTriVon: Math.round(giaTriVon), giaTriBan: Math.round(giaTriBan), thieuGiaVon,
            }
        }
        await ghiDemTheoTon(cacheKey, phienBan, response, 120)
        traVe(response)
    } catch (err) {
        console.error('Get product stats error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

/* ─── GET /api/products/bao-cao-ton-kho — BÁO CÁO TỒN KHO (15/09/2026) ──────
 *
 * Chủ shop: "báo cáo hàng tồn kho chưa có" (app Android). Web có tab Tồn Kho ở
 * Báo cáo chi tiết nhưng tính TẠI TRÌNH DUYỆT từ toàn bộ mã hàng (vài MB) — trên
 * điện thoại thì nặng, nên gom sẵn ở máy chủ bằng MỘT câu GROUP BY.
 *
 * Chỉ hàng hoá (`productType = 'goods'`, cùng nếp các câu tồn kho khác) — dịch vụ
 * không có tồn, đếm vào là thành "hết hàng" oan.
 *
 * Đếm nhóm DÙNG ĐÚNG VỊ TỪ của bộ lọc /products?stockStatus= để số trên nút lọc
 * khớp danh sách: hết = stock <= 0 · sắp hết = 0 < stock <= minStock · còn = phần
 * còn lại. Ba nhóm cộng lại đúng bằng soMa.
 *
 * GIÁ TRỊ chỉ cộng tồn DƯƠNG và bỏ MÃ ĐÃ GỘP:
 *  - tồn âm là số sai cần kiểm kê, không phải "giá trị âm" — cộng vào thì tổng
 *    giá trị tụt xuống lặng lẽ; nên đếm riêng `tonAm` cho người ta thấy;
 *  - mã đã gộp (mergedIntoId) giữ hàng ở MÃ ĐÍCH, cộng cả hai là đếm hàng hai lần.
 * Mã còn tồn mà giá vốn <= 0 thì giá trị vốn bị hụt — đếm `thieuGiaVon` để màn
 * hình nói ra, đừng để tổng trông như đủ. Câu SQL + vị từ ở lib/tonKho.ts. */
router.get('/bao-cao-ton-kho', authMiddleware, requirePermission('products.view', 'inventory.view', 'reports.view'), async (req: AuthRequest, res: Response) => {
    try {
        const xemVon = await xemGiaVon(req)
        const traVe = (r: any) => res.json(xemVon ? r : boVonBaoCaoTon(r))
        const cacheKey = `bao-cao-ton-kho:${req.user?.storeSchema || 'default'}`
        const { data: cached, phienBan } = await docDemTheoTon(req.storePrisma!, cacheKey)   // lib/phienBanTon.ts
        if (cached) return traVe(cached)
        const response = { success: true, data: await lapBaoCaoTonKho(req.storePrisma!) }
        await ghiDemTheoTon(cacheKey, phienBan, response, 60)
        traVe(response)
    } catch (err) {
        console.error('Bao cao ton kho error:', err)
        res.status(500).json({ success: false, error: 'Không lập được báo cáo tồn kho' })
    }
})

/* GIÁ VỐN CHO GIỎ HÀNG Ở QUẦY (01/01/2027 — chủ shop: «hiện 1 nút xem giá vốn nhưng mà ai có thẩm quyền mới có nút đó»).
 * Web chỉ ẩn nút; chặn là ở đây, đúng bốn ô của QUYEN_GIA_VON. Hỏi theo mã hàng vì giỏ có món không nằm trong danh sách quầy đang
 * hiện (quét mã, đơn giữ, chép từ phiếu cũ).
 * ?ids=a,b ⇒ { giaVon: { a: 85000, b: null } }, giá của 1 ĐƠN VỊ GỐC. null = chưa ghi giá vốn (cột mặc định 0): trả 0 thì quầy
 * hiểu là hàng không tốn vốn. Mã không còn thì không có khoá. Phải đứng TRÊN '/:id'. */
const TRAN_MA_GIA_VON = 200
router.get('/gia-von', authMiddleware, requirePermission(...QUYEN_GIA_VON), async (req: AuthRequest, res: Response) => {
    const ids = Array.from(new Set(String(req.query.ids ?? '').split(',').map(s => s.trim()).filter(Boolean)))
    if (!ids.length || ids.length > TRAN_MA_GIA_VON) {
        return res.status(400).json({ success: false, error: `Mỗi lần hỏi giá vốn của 1 đến ${TRAN_MA_GIA_VON} mã hàng` })
    }
    try {
        const ds = await req.storePrisma!.product.findMany({ where: { id: { in: ids } }, select: { id: true, costPrice: true } })
        res.json({ success: true, data: { giaVon: Object.fromEntries(ds.map(p => [p.id, p.costPrice > 0 ? p.costPrice : null])) } })
    } catch (err) {
        console.error('Gia von gio hang error:', err)
        res.status(500).json({ success: false, error: 'Không đọc được giá vốn' })
    }
})

// GET /api/products/:id
router.get('/:id', authMiddleware, requirePermission('products.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const product = await prisma.product.findFirst({
            where: { id: String(req.params.id) },
            include: {
                category: true,
                brand: true,
                images: true,
                unitConversions: true,
                serials: true
            }
        })
        if (!product) return res.status(404).json({ success: false, error: 'Product not found' })

        // Per-branch stock from the branch's default "main" warehouse (see list route).
        const branchContextId = (req.query.branchId as string) || (req.headers['x-branch-id'] as string) || getBranchId(req) || null
        let branchStock: number | null = null
        if (branchContextId) {
            const branchWarehouse = await (prisma as any).warehouse.findFirst({
                where: { type: 'main', isDefault: true, branchId: branchContextId },
                select: { id: true },
            })
            if (branchWarehouse) {
                const ws = await (prisma as any).warehouseStock.findUnique({
                    where: { warehouseId_productId: { warehouseId: branchWarehouse.id, productId: product.id } },
                    select: { quantity: true },
                })
                if (ws) {
                    branchStock = ws.quantity
                } else {
                    // Self-heal: main branch gets Product.stock, others start at 0
                    const isMain = !!(await (prisma as any).branch.findFirst({
                        where: { id: branchContextId, isMainBranch: true },
                        select: { id: true },
                    }))
                    const seedQty = isMain ? (product.stock ?? 0) : 0
                    branchStock = seedQty
                    try {
                        await (prisma as any).warehouseStock.upsert({
                            where: { warehouseId_productId: { warehouseId: branchWarehouse.id, productId: product.id } },
                            update: {},
                            create: {
                                warehouseId: branchWarehouse.id,
                                productId: product.id,
                                productName: product.name,
                                productSku: product.sku ?? null,
                                quantity: seedQty,
                            },
                        })
                    } catch (err) {
                        console.error('[products] WarehouseStock auto-heal failed for', product.id, err)
                    }
                }
            }
        }

        // Per-branch stock breakdown across every branch's default "main" warehouse.
        // Restricted to admin/manager/superadmin so regular staff can't see other
        // branches' stock; regular staff only get their own `branchStock` above.
        let allBranchStock: Array<{ branchId: string | null; branchName: string | null; warehouseId: string; quantity: number }> | undefined
        const role = req.user?.role
        if (role === 'admin' || role === 'manager' || role === 'superadmin') {
            const mainWarehouses = await (prisma as any).warehouse.findMany({
                where: { type: 'main', isDefault: true },
                select: { id: true, branchId: true },
            })
            const warehouseIds = mainWarehouses.map((w: any) => w.id)
            const stocks = warehouseIds.length > 0
                ? await (prisma as any).warehouseStock.findMany({
                    where: { productId: product.id, warehouseId: { in: warehouseIds } },
                    select: { warehouseId: true, quantity: true },
                })
                : []
            const stockMap = new Map<string, number>(stocks.map((s: any) => [s.warehouseId, s.quantity]))

            const branchIds = [...new Set(mainWarehouses.map((w: any) => w.branchId).filter(Boolean))] as string[]
            const branchMap = new Map<string, string>()
            if (branchIds.length > 0) {
                const branches = await (prisma as any).branch.findMany({
                    where: { id: { in: branchIds } },
                    select: { id: true, name: true },
                })
                branches.forEach((b: any) => branchMap.set(b.id, b.name))
            }

            allBranchStock = mainWarehouses.map((w: any) => ({
                branchId: w.branchId ?? null,
                branchName: w.branchId ? (branchMap.get(w.branchId) ?? null) : null,
                warehouseId: w.id,
                quantity: stockMap.get(w.id) ?? 0,
            }))
        }

        // Mã ĐÃ GỘP: tồn thật nằm ở mã đích → trả TỒN QUY ĐỔI (26 cái = 2,6 vỉ)
        // để màn chi tiết/thẻ kho không hiện 0 như thể mất sạch dữ liệu.
        let mergedInfo: any = null
        let stockOut = product.stock
        if ((product as any).mergedIntoId) {
            const tgt = await prisma.product.findUnique({
                where: { id: (product as any).mergedIntoId },
                select: { id: true, sku: true, name: true, stock: true, baseUnit: true },
            }).catch(() => null)
            if (tgt) {
                const rate = Number((product as any).mergedRate) || 1
                stockOut = Math.round(((tgt.stock || 0) / rate) * 100) / 100
                mergedInfo = { id: tgt.id, sku: tgt.sku, name: tgt.name, rate, stockGoc: tgt.stock || 0, donViGoc: tgt.baseUnit || '' }
            }
        }
        const xemVon = await xemGiaVon(req)
        res.json({
            success: true,
            data: {
                ...(xemVon ? product : boTruong(product, 'costPrice')),
                stock: stockOut,
                mergedInto: mergedInfo,
                branchStock,
                ...(allBranchStock ? { allBranchStock } : {}),
                createdAt: product.createdAt.toISOString(),
                updatedAt: product.updatedAt.toISOString()
            }
        })
    } catch (err) {
        console.error('Get product error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// GET /api/products/:productId/price-history?customerId=...
// Returns every past sale line of this product (optionally filtered by customer),
// one row per transaction-line, newest first. `price` is the effective per-unit
// amount actually paid (lineTotal / quantity, post-discount), not the list price.
router.get('/:productId/price-history', authMiddleware, requirePermission('products.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const productId = String(req.params.productId)
        const customerId = req.query.customerId ? String(req.query.customerId) : undefined
        const limit = Math.max(1, Math.min(500, parseInt(String(req.query.limit ?? '200'))))

        // When a customer is specified, match transactions by id OR by stored
        // name/phone — older transactions may have been keyed to the customer
        // by name/phone before a customer record was attached, so customerId
        // alone can miss legitimate prior purchases.
        let transactionFilter: any = { status: { not: 'voided' } }
        if (customerId) {
            const customer = await prisma.customer.findFirst({
                where: { id: customerId },
                select: { name: true, phone: true },
            })
            const orClauses: any[] = [{ customerId }]
            if (customer?.name) orClauses.push({ customerName: customer.name })
            if (customer?.phone) orClauses.push({ customerPhone: customer.phone })
            transactionFilter = { AND: [{ status: { not: 'voided' } }, { OR: orClauses }] }
        }

        const items = await prisma.transactionItem.findMany({
            where: {
                productId,
                transaction: transactionFilter,
            },
            orderBy: { transaction: { createdAt: 'desc' } },
            take: limit,
            select: {
                unitPrice: true,
                quantity: true,
                discount: true,
                lineTotal: true,
                transaction: {
                    select: {
                        id: true,
                        receiptNumber: true,
                        createdAt: true,
                        customerId: true,
                        customerName: true,
                    },
                },
            },
        })

        const data = items.map(it => {
            const qty = it.quantity || 1
            // Effective per-unit price actually paid (post-discount).
            const effective = qty > 0 ? it.lineTotal / qty : it.unitPrice
            return {
                price: effective,
                unitPrice: it.unitPrice,
                discount: it.discount,
                lineTotal: it.lineTotal,
                quantity: it.quantity,
                date: it.transaction.createdAt.toISOString(),
                receiptNumber: it.transaction.receiptNumber,
                transactionId: it.transaction.id,
                customerId: it.transaction.customerId,
                customerName: it.transaction.customerName,
            }
        })

        res.json({ success: true, data })
    } catch (err) {
        console.error('Product price-history error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

const PRODUCT_ALLOWED_FIELDS = [
    'name', 'sku', 'barcode', 'description', 'categoryId', 'brandId',
    'costPrice', 'sellingPrice', 'taxInclusive', 'stock', 'minStock', 'maxStock',
    'baseUnit', 'invoiceUnit', 'trackSerial', 'productType',
] as const

function sanitizeUnitConversions(arr: any[]): { fromUnit: string; toUnit: string; conversionRate: number }[] {
    return arr
        .filter((uc) => uc && uc.toUnit && String(uc.toUnit).trim())
        .map((uc) => ({
            fromUnit: String(uc.fromUnit ?? ''),
            toUnit: String(uc.toUnit),
            conversionRate: Number(uc.conversionRate) || 1,
        }))
}

function sanitizeImages(arr: any[]): { url: string; isPrimary: boolean }[] {
    return arr
        .filter((img) => img && img.url)
        .map((img) => ({
            url: String(img.url),
            isPrimary: Boolean(img.isPrimary),
        }))
}

function pickProductFields(raw: Record<string, any>): any {
    const out: any = {}
    for (const key of PRODUCT_ALLOWED_FIELDS) {
        if (raw[key] !== undefined) out[key] = raw[key]
    }
    // Empty string FK fields would violate FK constraint — coerce to null
    if (out.categoryId === '') out.categoryId = null
    if (out.brandId === '') out.brandId = null
    return out
}

// POST /api/products
router.post('/', authMiddleware, requirePermission('products.create'), validate(CreateProductSchema), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { unitConversions, images, ...rawData } = req.body
        const productData = pickProductFields(rawData)

        /* TỒN ĐẦU KHI TẠO MÃ (03/12/2026): trước đây product.create ghi THẲNG `stock` ⇒ Product.stock = N mà
         * WarehouseStock[kho main] không có dòng nào ⇒ gãy bất biến kho (POS kiểm tồn theo kho), thẻ kho cũng
         * không có dòng nào giải thích N cái từ đâu ra. Nay tạo mã với tồn 0 rồi cộng qua adjustSellableStock,
         * kèm một dòng thẻ kho «tồn đầu» — y như đường nhập Excel (importData.ts). */
        const tonDau = Math.max(0, Math.round(Number(productData.stock) || 0))
        delete productData.stock

        const cleanConversions = Array.isArray(unitConversions) ? sanitizeUnitConversions(unitConversions) : []
        const cleanImages = Array.isArray(images) ? sanitizeImages(images) : []

        const product = await prisma.product.create({
            data: {
                ...productData,
                unitConversions: cleanConversions.length ? {
                    createMany: { data: cleanConversions }
                } : undefined,
                images: cleanImages.length ? {
                    createMany: { data: cleanImages }
                } : undefined
            },
            include: { category: true, brand: true, images: true, unitConversions: true }
        })

        if (tonDau > 0) {
            const branchId = getBranchId(req) ?? null
            await adjustSellableStock(prisma, product.id, branchId, tonDau, 'initial-stock')
            await prisma.inventoryTransaction.create({
                data: {
                    type: 'stocktaking', productId: product.id, productName: product.name, productSku: product.sku,
                    quantity: tonDau, reason: 'Tồn đầu khi tạo mã', referenceType: 'adjustment', referenceId: `NEW-${product.sku}`,
                    branchId, userName: req.user?.email || 'system',
                },
            })
            product.stock = tonDau
        }

        const xemVon = await xemGiaVon(req)
        res.status(201).json({
            success: true,
            data: {
                ...(xemVon ? product : boTruong(product, 'costPrice')),
                createdAt: product.createdAt.toISOString(),
                updatedAt: product.updatedAt.toISOString()
            }
        })
        // Invalidate products cache
        cacheDel(`products:${req.user?.storeSchema || 'default'}:*`).catch(() => { })
        cacheDel(`product-stats:${req.user?.storeSchema || 'default'}`).catch(() => { })
        emitProductEvent(prisma, 'product.created', product, req.user?.storeSchema).catch(() => { })
    } catch (err) {
        const loi = loiGhiSanPham(err, 'tao', { sku: req.body?.sku })
        if (loi) return res.status(loi.status).json({ success: false, code: loi.code, error: loi.error })
        console.error('Create product error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// PUT /api/products/:id
router.put('/:id', authMiddleware, requirePermission('products.edit'), validate(UpdateProductSchema), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        // Verify product belongs to store
        const existing = await prisma.product.findFirst({ where: { id: String(req.params.id) } })
        if (!existing) return res.status(404).json({ success: false, error: 'Product not found' })

        const { unitConversions, images, ...rawUpdates } = req.body
        const updates = pickProductFields(rawUpdates)

        /* SKU trùng phải chặn TRƯỚC mọi lần ghi: dưới đây xoá đơn vị quy đổi / ảnh
         * TRƯỚC product.update — để update nổ P2002 rồi mới báo thì mấy thứ đó đã ghi dở. */
        if (updates.sku !== undefined && String(updates.sku) !== existing.sku) {
            const trung = await prisma.product.findFirst({ where: { sku: String(updates.sku), NOT: { id: existing.id } }, select: { id: true } })
            if (trung) {
                const loi = loiGhiSanPham({ code: 'P2002', meta: { target: ['sku'] } }, 'sua', { sku: String(updates.sku) })!
                return res.status(loi.status).json({ success: false, code: loi.code, error: loi.error })
            }
        }

        /* TỒN KHÔNG SỬA Ở ĐÂY (10/12/2026). Bản cũ lấy `stock` form gửi lên trừ tồn HIỆN TẠI rồi cộng phần chênh —
         * mà form gửi lại số tồn LÚC MỞ: mở lúc 50, bán 3 còn 47, bấm Lưu để đổi giá ⇒ tồn quay về 50 và đẩy lên sàn.
         * Mã đã gộp còn tệ hơn: form hiện tồn QUY ĐỔI của mã đích, Lưu là cộng khống vào mã gộp. Lại không có dòng
         * thẻ kho nào giải thích. Nay tồn chỉ đổi qua Kho › Điều chỉnh tồn (có thẻ kho, có bút toán chênh lệch).
         * `stock` gửi lên mà KHÁC tồn hiện tại ⇒ 409 nói rõ — không lặng lẽ bỏ qua (người cố ý sửa tồn bằng form
         * cũ còn mở trong trình duyệt phải biết là chưa đổi), không ghi đè. Bằng nhau (form cũ, tồn không đổi) ⇒ cho qua. */
        if (updates.stock !== undefined && updates.stock !== null && Number(updates.stock) !== Number(existing.stock)) {
            return res.status(409).json({
                success: false, code: 'TON_KHONG_SUA_O_FORM',
                error: `Form hàng hoá không còn sửa tồn kho (tồn hiện tại là ${existing.stock}, form gửi ${updates.stock} — có thể đã bán/nhập trong lúc mở form). `
                    + 'Tải lại trang rồi lưu lại; muốn đổi tồn thì dùng Kho › Điều chỉnh tồn.',
            })
        }
        delete updates.stock

        /* QUYỀN THEO Ô (10/12/2026): route chỉ đòi 'products.edit' — mà theo khớp họ, MỌI ô products.edit_*
         * (sửa thông tin, sửa ảnh…) đều thoả nó ⇒ người chỉ được sửa ảnh vẫn đổi được giá bán / giá vốn. Chỉ xét ô
         * THỰC SỰ đổi: form gửi lại cả giá cũ, bằng nhau thì không đòi quyền. */
        /* GIÁ VỐN 0 TỪ NGƯỜI KHÔNG THẤY GIÁ VỐN = Ô TRỐNG (29/12/2026). Màn sửa hàng nạp sản phẩm rồi gửi lại cả thân; người không có ô
         * «Giá vốn» nạp được bản KHÔNG có giá vốn, web và app cũ điền 0 vào chỗ trống ⇒ sửa mỗi cái tên là giá vốn về 0, mọi đơn sau đó
         * lãi khống. Số khác 0 là người đó tự gõ ⇒ vẫn qua ô «Sửa giá vốn» như cũ. */
        const xemVon = await xemGiaVon(req)
        if (!xemVon && updates.costPrice !== undefined && !(Number(updates.costPrice) > 0)) delete updates.costPrice

        const doiGiaBan = updates.sellingPrice !== undefined && Number(updates.sellingPrice) !== Number(existing.sellingPrice)
        const doiGiaVon = updates.costPrice !== undefined && Number(updates.costPrice) !== Number(existing.costPrice)
        if (doiGiaBan && !(await coQuyen(req, 'products.edit_price'))) {
            return res.status(403).json({ success: false, code: 'CAN_QUYEN_SUA_GIA', error: 'Tài khoản chưa được cấp quyền «Sửa giá bán» (Sản phẩm). Nhờ chủ cửa hàng cấp ở Cài đặt › Phân quyền.' })
        }
        if (doiGiaVon && !(await coQuyen(req, 'products.edit_cost'))) {
            return res.status(403).json({ success: false, code: 'CAN_QUYEN_SUA_GIA_VON', error: 'Tài khoản chưa được cấp quyền «Sửa giá vốn» (Sản phẩm). Nhờ chủ cửa hàng cấp ở Cài đặt › Phân quyền.' })
        }

        const cleanConversions = Array.isArray(unitConversions) ? sanitizeUnitConversions(unitConversions) : null
        const cleanImages = Array.isArray(images) ? sanitizeImages(images) : null

        if (cleanConversions !== null) {
            await prisma.unitConversion.deleteMany({ where: { productId: String(req.params.id) } })
        }
        if (cleanImages !== null) {
            await prisma.productImage.deleteMany({ where: { productId: String(req.params.id) } })
        }

        const imagesToCreate = (images || []).filter((img: any) => img.url).map(({ id, ...rest }: any) => rest)

        const product = await prisma.product.update({
            where: { id: String(req.params.id) },
            data: {
                ...updates,
                unitConversions: cleanConversions?.length ? {
                    createMany: { data: cleanConversions }
                } : undefined,
                images: imagesToCreate?.length ? {
                    createMany: { data: imagesToCreate }
                } : undefined
            },
            include: { category: true, brand: true, images: true, unitConversions: true }
        })

        res.json({
            success: true,
            data: {
                ...(xemVon ? product : boTruong(product, 'costPrice')),
                createdAt: product.createdAt.toISOString(),
                updatedAt: product.updatedAt.toISOString()
            }
        })
        cacheDel(`products:${req.user?.storeSchema || 'default'}:*`).catch(() => { })
        cacheDel(`product-stats:${req.user?.storeSchema || 'default'}`).catch(() => { })
        emitProductEvent(prisma, 'product.updated', product, req.user?.storeSchema).catch(() => { })
    } catch (err) {
        const loi = loiGhiSanPham(err, 'sua', { sku: req.body?.sku })
        if (loi) return res.status(loi.status).json({ success: false, code: loi.code, error: loi.error })
        console.error('Update product error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// DELETE /api/products/:id
router.delete('/:id', authMiddleware, requirePermission('products.delete'), async (req: AuthRequest, res: Response) => {
    let ten: string | undefined
    try {
        const prisma = req.storePrisma!
        const existing = await prisma.product.findFirst({ where: { id: String(req.params.id) } })
        if (!existing) return res.status(404).json({ success: false, error: 'Product not found' })
        ten = existing.name

        const dongTon: any[] = await prisma.warehouseStock.findMany({
            where: { productId: existing.id, quantity: { not: 0 } },
            select: { quantity: true, warehouse: { select: { name: true } } },
        }).catch(() => [])
        const ton = dongTon.map(d => ({ kho: d.warehouse?.name || 'kho', soLuong: Number(d.quantity) || 0 }))
        if (existing.stock !== 0 && !ton.length) ton.push({ kho: 'tồn bán được', soLuong: existing.stock })
        const loiTon = loiXoaMaConTon(existing.name, ton)
        if (loiTon) return res.status(loiTon.status).json({ success: false, code: loiTon.code, error: loiTon.error })

        await prisma.product.delete({ where: { id: String(req.params.id) } })
        res.json({ success: true })
        cacheDel(`products:${req.user?.storeSchema || 'default'}:*`).catch(() => { })
        cacheDel(`product-stats:${req.user?.storeSchema || 'default'}`).catch(() => { })
        emitProductEvent(prisma, 'product.deleted', existing, req.user?.storeSchema).catch(() => { })
    } catch (err) {
        const loi = loiGhiSanPham(err, 'xoa', { ten })
        if (loi) return res.status(loi.status).json({ success: false, code: loi.code, error: loi.error })
        console.error('Delete product error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// POST /api/products/bulk-import
// POST /api/products/:id/define-combo — ĐỊNH NGHĨA COMBO cho sản phẩm ĐÃ NHẬP.
// Nhiều combo đã được nhập vào kho như một mã hàng bình thường; khai thành phần
// ở đây thì từ đó mọi đơn bán mã này sẽ TỰ BUNG thành từng mặt hàng: kho trừ
// đúng từng mã, tồn kho thuế đúng từng mã, HOÁ ĐƠN XUẤT TỪNG SẢN PHẨM.
// Body: { items: [{ productId, quantity }], name? }. items rỗng = huỷ định nghĩa.
router.post('/:id/define-combo', authMiddleware, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const product = await prisma.product.findUnique({ where: { id } })
        if (!product) { res.status(404).json({ success: false, error: 'Không tìm thấy sản phẩm' }); return }

        const raw = Array.isArray(req.body?.items) ? req.body.items : []
        // Huỷ định nghĩa combo
        if (raw.length === 0) {
            await prisma.product.update({ where: { id }, data: { bundleId: null } })
            res.json({ success: true, data: { bundleId: null } })
            return
        }

        const comps: any[] = []
        for (const it of raw) {
            const cp = await prisma.product.findUnique({ where: { id: String(it.productId || '') } }).catch(() => null)
            if (!cp) continue
            if (cp.id === id) { res.status(400).json({ success: false, error: 'Combo không thể chứa chính nó' }); return }
            comps.push({
                productId: cp.id, sku: cp.sku, name: cp.name,
                quantity: Math.max(1, Number(it.quantity) || 1),
                originalPrice: cp.sellingPrice || 0,
            })
        }
        if (comps.length === 0) { res.status(400).json({ success: false, error: 'Không có thành phần hợp lệ' }); return }

        const originalTotal = comps.reduce((s: number, c: any) => s + c.originalPrice * c.quantity, 0)
        const payload = {
            name: String(req.body?.name || `Combo ${product.sku}`),
            items: JSON.stringify(comps),
            originalTotal,
            bundlePrice: product.sellingPrice || 0,
            discount: Math.max(0, originalTotal - (product.sellingPrice || 0)),
            active: true,
        }
        // Sửa lại định nghĩa cũ nếu đã có, tránh đẻ combo rác mỗi lần lưu
        const bundle = product.bundleId
            ? await prisma.bundle.update({ where: { id: product.bundleId }, data: payload }).catch(() => null)
            : null
        const saved = bundle || await prisma.bundle.create({ data: payload })
        await prisma.product.update({ where: { id }, data: { bundleId: saved.id } })
        res.json({ success: true, data: { bundleId: saved.id, items: comps, originalTotal } })
    } catch (err: any) {
        console.error('Define combo error:', err)
        res.status(400).json({ success: false, error: err?.message || 'Lỗi định nghĩa combo' })
    }
})

// GET /api/products/:id/combo — đọc định nghĩa combo hiện tại (nếu có)
router.get('/:id/combo', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const product = await prisma.product.findUnique({ where: { id: String(req.params.id) } })
        if (!product?.bundleId) { res.json({ success: true, data: null }); return }
        const bundle = await prisma.bundle.findUnique({ where: { id: product.bundleId } }).catch(() => null)
        let items: any[] = []
        try { items = JSON.parse(bundle?.items || '[]') } catch { items = [] }
        // Bản khai thành phần chỉ có giá bán lẻ; combo lưu từ trang Combo giữ nguyên thứ trình duyệt gửi, có thể kèm giá vốn
        if (!(await xemGiaVon(req))) items = items.map(i => boTruong(i, 'costPrice'))
        res.json({ success: true, data: bundle ? { bundleId: bundle.id, name: bundle.name, items } : null })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message || 'Lỗi đọc combo' })
    }
})

// POST /api/products/merge — GỘP 2 mã hàng + đồng hoá số lượng theo hệ số.
// Dùng cho hàng nhập theo vỉ/thùng nhưng bán theo cái (2 mã tách rời làm tồn kho
// thuế không bao giờ khớp). dryRun=true chỉ xem trước, không ghi gì.
router.post('/merge', authMiddleware, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        const { mergeProduct } = await import('../lib/mergeProduct')
        const b = req.body || {}
        const fromSku = String(b.fromSku || '').trim()
        const toSku = String(b.toSku || '').trim()
        const rate = Number(b.rate) || 1
        const dryRun = b.dryRun !== false && b.dryRun !== 'false'
        if (!fromSku || !toSku) { res.status(400).json({ success: false, error: 'Thiếu mã nguồn / mã đích' }); return }
        if (!(rate > 0)) { res.status(400).json({ success: false, error: 'Hệ số quy đổi phải lớn hơn 0' }); return }
        const force = b.force === true || b.force === 'true'
        const data = await mergeProduct(req.storePrisma as any, {
            fromSku, toSku, rate, dryRun, force,
            mainUnit: b.mainUnit === 'source' ? 'source' : 'target',
            unitName: b.unitName ? String(b.unitName) : undefined,
        })
        res.json({
            success: true, dryRun, data: (await xemGiaVon(req)) ? data : {
                ...data, from: boTruong(data.from, 'costPrice'), to: boTruong(data.to, 'costPrice'),
                after: data.after && boTruong(data.after, 'costPrice'), warning: cheSoTien(data.warning),
            },
        })
    } catch (err: any) {
        console.error('Merge product error:', err)
        const loi = err?.message || 'Lỗi gộp mã hàng'
        res.status(400).json({ success: false, error: (await xemGiaVon(req)) ? loi : cheSoTien(loi) })
    }
})

router.post('/bulk-import', authMiddleware, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        /* 03/12/2026 — ĐƯỜNG API (trang web nhập Excel qua /import-data/products, không qua đây):
         *  - nhận `rows` hoặc `products`, giá bán `sellingPrice` hoặc `price`;
         *  - mã ĐÃ CÓ: chỉ sửa trường có gửi (bản cũ ghi giá vốn/giá bán/tồn về 0 khi dòng thiếu cột);
         *    tồn chỉ đổi khi `options.updateStock` = true, và đi qua adjustSellableStock (bản cũ ghi thẳng
         *    Product.stock ⇒ gãy bất biến kho main);
         *  - mã MỚI: tồn đầu cũng qua adjustSellableStock;
         *  - bỏ getBranchFilter: Product / Category KHÔNG có cột branchId ⇒ người ở chi nhánh phụ gọi là 500. */
        const rows = Array.isArray(req.body?.rows) ? req.body.rows : req.body?.products
        const capNhatTon = req.body?.options?.updateStock === true
        if (!Array.isArray(rows) || rows.length === 0) {
            return res.status(400).json({ success: false, error: 'No rows provided' })
        }
        const coGui = (v: any) => v !== undefined && v !== null && String(v).trim() !== ''
        const branchIdNhap = getBranchId(req) ?? null

        const allCategories = await prisma.category.findMany()
        const catByName = new Map<string, string>()
        for (const c of allCategories) catByName.set(c.name.toLowerCase(), c.id)

        async function findOrCreateCategory(name: string, level: number, parentId?: string): Promise<string> {
            const key = (parentId ? parentId + ':' : '') + name.toLowerCase()
            if (catByName.has(key)) return catByName.get(key)!
            const existing = await prisma.category.findFirst({
                where: { name, level, parentId: parentId || null }
            })
            if (existing) { catByName.set(key, existing.id); return existing.id }
            const created = await prisma.category.create({
                data: { name, level, parentId: parentId || null }
            })
            catByName.set(key, created.id)
            return created.id
        }

        const existingProducts = await prisma.product.findMany({
            select: { id: true, sku: true, stock: true }
        })
        const productBySku = new Map<string, { id: string; stock: number }>()
        for (const p of existingProducts) productBySku.set(p.sku, { id: p.id, stock: p.stock })

        let created = 0, updated = 0, skipped = 0, errors: string[] = []

        for (const row of rows) {
            try {
                if (!row.name || !row.sku) { skipped++; continue }
                const existing = productBySku.get(row.sku)

                let categoryId: string | undefined
                if (row.category) {
                    const names = String(row.category).split('>').map((s: string) => s.trim()).filter(Boolean)
                    let parentId: string | undefined
                    for (let i = 0; i < names.length; i++) {
                        parentId = await findOrCreateCategory(names[i], i + 1, parentId)
                    }
                    categoryId = parentId
                }
                const giaBan = coGui(row.sellingPrice) ? row.sellingPrice : row.price

                if (existing) {
                    const data: any = { name: row.name }
                    if (categoryId) data.categoryId = categoryId
                    if (coGui(row.barcode)) data.barcode = String(row.barcode)
                    if (coGui(row.description)) data.description = String(row.description)
                    if (coGui(row.costPrice)) data.costPrice = parseFloat(row.costPrice) || 0
                    if (coGui(giaBan)) data.sellingPrice = parseFloat(giaBan) || 0
                    if (coGui(row.minStock)) data.minStock = parseInt(row.minStock) || 0
                    if (coGui(row.unit)) data.baseUnit = String(row.unit)
                    await prisma.product.update({ where: { id: existing.id }, data })
                    if (capNhatTon && coGui(row.stock)) {
                        const delta = Math.round(Number(row.stock) || 0) - existing.stock
                        if (delta) await adjustSellableStock(prisma, existing.id, branchIdNhap, delta, 'bulk-import')
                    }
                    updated++
                } else {
                    const tonDau = Math.max(0, Math.round(Number(row.stock) || 0))
                    const moi = await prisma.product.create({
                        data: {
                            name: row.name,
                            sku: row.sku,
                            barcode: coGui(row.barcode) ? String(row.barcode) : null,
                            description: coGui(row.description) ? String(row.description) : null,
                            categoryId: categoryId || await findOrCreateCategory('Chung', 1),
                            costPrice: parseFloat(row.costPrice) || 0,
                            sellingPrice: parseFloat(giaBan) || 0,
                            minStock: parseInt(row.minStock) || 0,
                            baseUnit: coGui(row.unit) ? String(row.unit) : 'Cái',
                        },
                    })
                    if (tonDau > 0) {
                        await adjustSellableStock(prisma, moi.id, branchIdNhap, tonDau, 'initial-stock')
                        await prisma.inventoryTransaction.create({
                            data: {
                                type: 'stocktaking', productId: moi.id, productName: moi.name, productSku: moi.sku,
                                quantity: tonDau, reason: 'Tồn đầu kỳ - Import', referenceType: 'adjustment', referenceId: `IMP-${moi.sku}`,
                                branchId: branchIdNhap, userName: req.user?.email || 'system',
                            },
                        })
                    }
                    productBySku.set(moi.sku, { id: moi.id, stock: tonDau })
                    created++
                }
            } catch (err: any) {
                errors.push(`${row.sku || 'unknown'}: ${err.message?.slice(0, 60)}`)
                if (errors.length >= 10) break
            }
        }

        res.json({ success: true, created, updated, skipped, errors: errors.slice(0, 10) })
    } catch (err) {
        console.error('Bulk import error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

export default router
