import { Router, Request, Response } from 'express'
import { authMiddleware, getBranchFilter, AuthRequest, getBranchId } from '../middleware/auth'
import { requireRole } from '../middleware/roleMiddleware'
import { nextCode, withCodeCollisionRetry } from '../lib/codeGenerator'
import { getCostPriceMethod } from '../lib/costPrice'
import { quyDoiDongMaGop, LoiQuyDoiMaGop, type DaQuyDoi } from '../lib/quyDoiMaGop'
import { ngayVN } from '../lib/vnTime'
import { cacheDel } from '../lib/cache'
import { nhapKhoCacDong, ghiSoPhieuNhap } from './importReceipts'
import { xemTienDatHang, boTienDonDat } from '../lib/anTruongTheoQuyen'

const router = Router()

/** Nhãn trạng thái — trùng chữ với trang Đặt hàng NCC (STATUS_CONFIG) để câu báo lỗi nói cùng một thứ tiếng */
const NHAN_TRANG_THAI_PO: Record<string, string> = {
    draft: 'Nháp', pending: 'Chờ duyệt', confirmed: 'Đã duyệt', shipping: 'Đang giao', checking: 'Chờ kiểm hàng',
    received: 'Đã nhận', rejected: 'Kiểm không đạt', cancelled: 'Đã hủy',
}

// Allowed status transitions
// CỔNG KIỂM HÀNG (2026-08-04): hàng về KHÔNG ghi kho ngay. Phiếu vào "checking"
// (chờ kiểm), người kiểm CHẤP NHẬN (→received) thì kho mới được ghi; sai lệch
// thì TỪ CHỐI (→rejected, kèm lý do) — không đụng tồn kho. Đường tắt
// shipping→received cũ đã bỏ: mọi phiếu đều phải qua tay người kiểm.
const STATUS_TRANSITIONS: Record<string, string[]> = {
    draft: ['pending', 'cancelled'],
    pending: ['confirmed', 'cancelled'],
    // Hàng có thể về khi phiếu còn ở "confirmed" (NCC giao không báo) → cho vào
    // thẳng bàn kiểm, khỏi phải bấm shipping giả.
    confirmed: ['shipping', 'checking', 'cancelled'],
    shipping: ['checking', 'cancelled'],
    checking: ['received', 'rejected'],
    // NCC xử lý xong (giao bù, đổi hàng...) → kiểm lại; hoặc huỷ hẳn phiếu
    rejected: ['checking', 'cancelled'],
    received: [],
    cancelled: [],
}

// GET /api/purchase-orders/stats
router.get('/stats', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const all = await prisma.purchaseOrder.findMany({
            where: { ...getBranchFilter(req as any) },
            select: { status: true, totalAmount: true },
        })
        const byStatus: Record<string, number> = {}
        let totalValue = 0
        for (const o of all) { byStatus[o.status] = (byStatus[o.status] || 0) + 1; if (o.status !== 'cancelled') totalValue += o.totalAmount }
        res.json({ success: true, data: { total: all.length, byStatus, ...((await xemTienDatHang(req)) && { totalValue }) } })
    } catch (err) {
        console.error('[purchase-orders] thống kê lỗi:', (err as any)?.message || err)
        res.status(500).json({ success: false, error: 'Không đọc được số liệu đơn đặt hàng — thử lại.' })
    }
})

// GET /api/purchase-orders
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { search, status } = req.query
        const where: any = { ...getBranchFilter(req as any) }
        if (status && status !== 'all') where.status = status
        if (search) {
            const q = String(search)
            where.OR = [
                { code: { contains: q, mode: 'insensitive' } },
                { supplierName: { contains: q, mode: 'insensitive' } },
            ]
        }
        const orders = await prisma.purchaseOrder.findMany({
            where,
            include: { items: true },
            orderBy: { createdAt: 'desc' },
        })
        const xemTien = await xemTienDatHang(req)
        res.json({ success: true, data: xemTien ? orders : orders.map(boTienDonDat) })
    } catch (err) {
        console.error('[purchase-orders] đọc danh sách lỗi:', (err as any)?.message || err)
        res.status(500).json({ success: false, error: 'Không đọc được danh sách đơn đặt hàng — thử lại.' })
    }
})

// GET /api/purchase-orders/:id
router.get('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const po = await prisma.purchaseOrder.findFirst({
            where: { id: String(req.params.id), ...getBranchFilter(req as any) },
            include: { items: true, supplier: true },
        })
        if (!po) return res.status(404).json({ success: false, error: 'Không tìm thấy đơn đặt hàng — có thể đã bị xoá' })
        res.json({ success: true, data: (await xemTienDatHang(req)) ? po : boTienDonDat(po) })
    } catch (err) {
        console.error('[purchase-orders] đọc đơn lỗi:', (err as any)?.message || err)
        res.status(500).json({ success: false, error: 'Không đọc được đơn đặt hàng — thử lại.' })
    }
})

// POST /api/purchase-orders
router.post('/', authMiddleware, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { supplierId, supplierName, items, notes, expectedDate } = req.body
        if (!supplierName?.trim()) return res.status(400).json({ success: false, error: 'Chọn nhà cung cấp cho đơn đặt hàng' })
        if (!items?.length) return res.status(400).json({ success: false, error: 'Đơn đặt hàng cần ít nhất một dòng hàng' })

        const branchId = getBranchId(req) || null
        const totalAmount = items.reduce((s: number, it: any) => s + (it.quantity || 0) * (it.unitPrice || 0), 0)

        const buildData = (code: string) => ({
            code,
            supplierId: supplierId || null,
            supplierName: supplierName.trim(),
            status: 'draft',
            totalAmount,
            notes,
            expectedDate: expectedDate ? new Date(expectedDate) : null,
            branchId,
            items: {
                create: items.map((it: any) => ({
                    productName: it.productName,
                    sku: it.sku || null,
                    quantity: it.quantity || 1,
                    unitPrice: it.unitPrice || 0,
                })),
            },
        })

        const po = await withCodeCollisionRetry(async () => {
            const code = await nextCode(prisma, 'purchaseOrderCodeSeq', 'PO', 3, '-', 'PurchaseOrder', 'code')
            return prisma.purchaseOrder.create({
                data: buildData(code) as any,
                include: { items: true },
            })
        })

        res.status(201).json({ success: true, data: po })
    } catch (err) {
        console.error('[purchase-orders] tạo đơn lỗi:', (err as any)?.message || err)
        res.status(500).json({ success: false, error: 'Không tạo được đơn đặt hàng — chưa ghi gì, thử lại.' })
    }
})

// PUT /api/purchase-orders/:id  — edit a PO (only when status is draft or pending)
router.put('/:id', authMiddleware, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { supplierId, supplierName, items, notes, expectedDate } = req.body

        const existing = await prisma.purchaseOrder.findFirst({
            where: { id: String(req.params.id), ...getBranchFilter(req as any) },
        })
        if (!existing) return res.status(404).json({ success: false, error: 'Không tìm thấy đơn đặt hàng — có thể đã bị xoá' })

        if (existing.status !== 'draft' && existing.status !== 'pending') {
            return res.status(409).json({
                success: false,
                error: `Đơn đang ở «${NHAN_TRANG_THAI_PO[existing.status] || existing.status}» — chỉ sửa được đơn Nháp hoặc Chờ duyệt. Tải lại trang để thấy trạng thái mới nhất.`,
            })
        }

        const data: any = {}
        if (supplierId !== undefined) data.supplierId = supplierId || null
        if (supplierName !== undefined) {
            if (!supplierName?.trim()) return res.status(400).json({ success: false, error: 'Chọn nhà cung cấp cho đơn đặt hàng' })
            data.supplierName = supplierName.trim()
        }
        if (notes !== undefined) data.notes = notes
        if (expectedDate !== undefined) data.expectedDate = expectedDate ? new Date(expectedDate) : null

        if (Array.isArray(items)) {
            if (items.length === 0) return res.status(400).json({ success: false, error: 'Đơn đặt hàng cần ít nhất một dòng hàng' })
            data.totalAmount = items.reduce((s: number, it: any) => s + (it.quantity || 0) * (it.unitPrice || 0), 0)
        }

        const po: any = await prisma.$transaction(async (tx: any) => {
            if (Array.isArray(items)) {
                await tx.purchaseOrderItem.deleteMany({ where: { purchaseOrderId: existing.id } })
                await tx.purchaseOrderItem.createMany({
                    data: items.map((it: any) => ({
                        purchaseOrderId: existing.id,
                        productName: it.productName,
                        sku: it.sku || null,
                        quantity: it.quantity || 1,
                        unitPrice: it.unitPrice || 0,
                    })),
                })
            }
            return tx.purchaseOrder.update({
                where: { id: existing.id },
                data,
                include: { items: true },
            })
        })

        res.json({ success: true, data: (await xemTienDatHang(req)) ? po : boTienDonDat(po) })
    } catch (err) {
        console.error('[purchase-orders] sửa đơn lỗi:', (err as any)?.message || err)
        res.status(500).json({ success: false, error: 'Không lưu được đơn đặt hàng — chưa thay đổi gì, thử lại.' })
    }
})

// PUT /api/purchase-orders/:id/status
router.put('/:id/status', authMiddleware, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { status } = req.body
        const validStatuses = ['draft', 'pending', 'confirmed', 'shipping', 'checking', 'received', 'rejected', 'cancelled']
        if (!validStatuses.includes(status)) return res.status(400).json({ success: false, error: 'Trạng thái không hợp lệ' })

        // Fetch full PO before update (to check previous status and items)
        const existing: any = await prisma.purchaseOrder.findFirst({
            where: { id: String(req.params.id), ...getBranchFilter(req as any) },
            include: { items: true },
        })
        if (!existing) return res.status(404).json({ success: false, error: 'Không tìm thấy đơn đặt hàng — có thể đã bị xoá' })

        // ─── State machine guard ──────────────────────────────────────────────
        if (status !== existing.status) {
            const allowed = STATUS_TRANSITIONS[existing.status] || []
            if (!allowed.includes(status)) {
                return res.status(409).json({
                    success: false,
                    error: `Không chuyển được từ «${NHAN_TRANG_THAI_PO[existing.status] || existing.status}» sang «${NHAN_TRANG_THAI_PO[status] || status}» — tải lại trang để thấy trạng thái mới nhất.`,
                })
            }
        }

        /* ─── NHẬN HÀNG = LẬP PHIẾU NHẬP (03/12/2026) ───────────────────────────────────────────────────────
         * Bản cũ cộng thẳng Product.stock: không thẻ kho, không giá vốn, không bút toán, không phiếu nhập; dòng không
         * khớp mã hàng bị BỎ QUA (chỉ console.warn) mà màn hình vẫn báo nhận xong; ai lập thêm phiếu nhập cho chính lô
         * đó là tồn bị cộng HAI lần. Nay: mọi dòng phải khớp một mã hàng (thiếu ⇒ 409 kèm danh sách, chưa ghi gì), nhận
         * hàng tạo MỘT phiếu nhập 'completed' CHƯA TRẢ — nợ chuyển từ «đơn đặt chưa nhận» sang «phiếu nhập chưa trả»,
         * tổng công nợ NCC không nhảy — qua đúng đường nhập kho chuẩn (nhapKhoCacDong), cùng transaction với việc đổi
         * trạng thái đơn. Tiền trả NCC ghi ở phiếu nhập như mọi phiếu khác (Hạn thanh toán / Trả tiền NCC). */
        const isReceiving = status === 'received' && existing.status !== 'received'
        let dongNhap: any[] = []
        let daDoi: DaQuyDoi[] = []
        let maPhieu = ''
        let phuongPhapGia: any = null
        let tenNguoi = ''
        let vatKhauTru = true
        if (isReceiving) {
            const thieu: string[] = []
            for (const item of existing.items) {
                const sl = Number(item.quantity) || 0
                if (sl <= 0) continue
                let product: any = null
                if (item.sku?.trim()) {
                    product = await prisma.product.findFirst({
                        where: { sku: { equals: item.sku.trim(), mode: 'insensitive' } }, select: { id: true, sku: true, name: true },
                    })
                }
                if (!product && item.productName?.trim()) {
                    product = await prisma.product.findFirst({
                        where: { name: { equals: item.productName.trim(), mode: 'insensitive' } }, select: { id: true, sku: true, name: true },
                    })
                }
                if (!product) { thieu.push([item.sku?.trim(), item.productName?.trim()].filter(Boolean).join(' — ') || '(dòng không tên)'); continue }
                const gia = Number(item.unitPrice) || 0
                dongNhap.push({ productId: product.id, productName: product.name, productSku: product.sku, quantity: sl, costPrice: gia, total: Math.round(sl * gia) })
            }
            if (thieu.length) {
                return res.status(409).json({
                    success: false, code: 'DONG_CHUA_KHOP', thieu,
                    error: `${thieu.length} dòng chưa khớp mã hàng nào: ${thieu.slice(0, 5).join('; ')}${thieu.length > 5 ? '…' : ''}. Sửa SKU trên đơn hoặc tạo mã hàng trước — chưa nhận gì cả.`,
                })
            }
            if (!dongNhap.length) return res.status(409).json({ success: false, error: 'Đơn không có dòng nào có số lượng — chưa nhận gì cả.' })
            // Mã đã gộp ⇒ mã đích (đơn giá ÷ hệ số, thành tiền giữ nguyên) — như phiếu nhập
            try {
                ({ items: dongNhap, daDoi } = await quyDoiDongMaGop(prisma, dongNhap))
            } catch (e: any) {
                if (e instanceof LoiQuyDoiMaGop) return res.status(400).json({ success: false, error: e.message, code: 'QUY_DOI_MA_GOP' })
                throw e
            }
            // Đọc hết NGOÀI transaction (pool prod 1 kết nối)
            phuongPhapGia = await getCostPriceMethod(prisma as any)
            const loaiHinh = (await prisma.storeSettings.findFirst({ select: { businessType: true } }))?.businessType || 'company'
            vatKhauTru = !(loaiHinh === 'household' || loaiHinh === 'individual')
            const nguoi = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { name: true } }).catch(() => null)
            tenNguoi = nguoi?.name || (req.user as any)?.email || 'Không rõ'
            maPhieu = await nextCode(prisma, 'importReceiptNHCodeSeq', `NH-${ngayVN().replace(/-/g, '')}`, 3, '-', 'ImportReceipt', 'code')
        }

        // Tên NGƯỜI KIỂM: token không mang tên (chỉ userId/email) ⇒ đọc bảng User. Bản cũ ghi EMAIL vào ô «người kiểm».
        let tenNguoiKiem: string | null = null
        if ((status === 'received' || status === 'rejected') && req.user?.userId) {
            const u = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { name: true } }).catch(() => null)
            tenNguoiKiem = u?.name?.trim() || (req.user as any)?.email || null
        }
        const data: any = { status }
        if (status === 'received') {
            data.receivedDate = new Date()
            // Ghi dấu NGƯỜI KIỂM chấp nhận phiếu — received giờ chỉ tới được từ
            // "checking" nên đây chính là chữ ký của người duyệt ghi kho.
            data.checkedBy = req.user?.userId || null
            data.checkedByName = tenNguoiKiem
            data.checkedAt = new Date()
        }
        if (status === 'rejected') {
            data.rejectReason = String(req.body?.rejectReason || '').trim() || 'Không đạt kiểm hàng'
            data.checkedBy = req.user?.userId || null
            data.checkedByName = tenNguoiKiem
            data.checkedAt = new Date()
        }
        // Kiểm lại sau từ chối → xoá dấu vết lượt kiểm cũ
        if (status === 'checking') {
            data.rejectReason = null
        }

        // ─── Đổi trạng thái + (khi nhận) lập phiếu nhập và nhập kho — MỘT transaction ───
        let phieuMoi: any = null
        let po: any
        try {
            po = await prisma.$transaction(async (tx: any) => {
                // Giành theo trạng thái cũ: hai người cùng bấm «Nhận» thì người sau 409, tồn không cộng hai lần
                const w = await tx.purchaseOrder.updateMany({ where: { id: existing.id, status: existing.status }, data })
                if (w.count === 0) throw new Error('PO_DA_DOI')
                if (isReceiving) {
                    const tong = dongNhap.reduce((t: number, d: any) => t + (Number(d.total) || 0), 0)
                    phieuMoi = await tx.importReceipt.create({
                        data: {
                            code: maPhieu, branchId: existing.branchId ?? null,
                            supplierId: existing.supplierId || null, supplierName: existing.supplierName || null,
                            totalCost: tong, totalItems: dongNhap.reduce((t: number, d: any) => t + (Number(d.quantity) || 0), 0),
                            status: 'completed', paidAmount: 0, paymentStatus: tong > 0 ? 'unpaid' : 'paid',
                            note: `Nhận hàng từ đơn đặt hàng ${existing.code}`,
                            userId: req.user!.userId, userName: tenNguoi,
                            transactionDate: new Date(),
                            items: {
                                create: dongNhap.map((d: any) => ({
                                    productId: d.productId, productName: d.productName, productSku: d.productSku,
                                    quantity: d.quantity, costPrice: d.costPrice, total: d.total,
                                })),
                            },
                        },
                        include: { items: true },
                    })
                    await nhapKhoCacDong(tx, {
                        code: maPhieu, branchId: existing.branchId ?? null,
                        supplierId: phieuMoi.supplierId, supplierName: phieuMoi.supplierName,
                        dongs: phieuMoi.items,
                        // Đơn đặt không có VAT/phí cấp phiếu ⇒ giá vốn = thành tiền ÷ số lượng
                        giaVonDong: (it: any) => Math.round((Number(it.total) || 0) / (Number(it.quantity) || 1)),
                        method: phuongPhapGia, userId: req.user!.userId, userName: tenNguoi, daDoi,
                    })
                }
                return tx.purchaseOrder.findUnique({ where: { id: existing.id }, include: { items: true } })
            }, { timeout: 60000, maxWait: 15000 })
        } catch (e: any) {
            if (e?.message === 'PO_DA_DOI') return res.status(409).json({ success: false, error: 'Đơn vừa được xử lý ở thao tác khác — tải lại trang.' })
            throw e
        }

        let canhBaoSo: string | null = null
        if (phieuMoi) {
            canhBaoSo = await ghiSoPhieuNhap(prisma, phieuMoi, { branchId: existing.branchId ?? null, userId: req.user!.userId, vatKhauTru })
            // Công nợ NCC trên danh sách NCC đệm 300 giây — nợ vừa chuyển sang phiếu nhập
            cacheDel(`${req.user?.storeSchema || 'default'}:suppliers:*`).catch(() => { })
        }

        const xemTien = await xemTienDatHang(req)
        res.json({
            success: true, data: xemTien ? po : boTienDonDat(po),
            phieuNhap: phieuMoi ? { id: phieuMoi.id, code: phieuMoi.code, ...(xemTien && { tong: phieuMoi.totalCost }) } : null, canhBaoSo,
        })
    } catch (err) {
        console.error('Update PO status error:', err)
        res.status(500).json({ success: false, error: 'Không đổi được trạng thái đơn — chưa ghi gì, thử lại.' })
    }
})


// DELETE /api/purchase-orders/:id
router.delete('/:id', authMiddleware, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const existing = await prisma.purchaseOrder.findFirst({
            where: { id: String(req.params.id), ...getBranchFilter(req as any) },
            select: { id: true, status: true },
        })
        // Đã xoá rồi (bấm hai lần) ⇒ coi như xong
        if (!existing) return res.json({ success: true, daXoaTruoc: true })
        /* Chỉ xoá đơn Nháp / Đã hủy (03/12/2026). Bản cũ xoá mọi trạng thái: đơn ĐÃ NHẬN là chỗ dựa của phiếu nhập kho
         * sinh ra lúc nhận hàng; đơn đang chờ/đang giao là khoản nợ NCC «đặt chưa nhận» — xoá là nợ biến mất không dấu vết. */
        if (existing.status !== 'draft' && existing.status !== 'cancelled') {
            return res.status(409).json({
                success: false,
                error: `Đơn đang ở «${NHAN_TRANG_THAI_PO[existing.status] || existing.status}» — chỉ xoá được đơn Nháp hoặc Đã hủy. ${existing.status === 'received' ? 'Đơn đã nhận hàng giữ lại làm chứng từ cho phiếu nhập kho.' : 'Hủy đơn trước rồi mới xoá.'}`,
            })
        }
        await prisma.purchaseOrder.delete({ where: { id: existing.id } })
        res.json({ success: true })
    } catch (err) {
        console.error('[purchase-orders] xoá đơn lỗi:', (err as any)?.message || err)
        res.status(500).json({ success: false, error: 'Không xoá được đơn đặt hàng — chưa thay đổi gì, thử lại.' })
    }
})

export default router
