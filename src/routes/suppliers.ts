import { Router, Request, Response } from 'express'
import { authMiddleware, getBranchFilter, AuthRequest, getBranchId } from '../middleware/auth'
import { chayTheoDot } from '../lib/poolGuard'
import { requireRole } from '../middleware/roleMiddleware'
import { validate } from '../middleware/validate'
import { CreateSupplierSchema, UpdateSupplierSchema } from '../schemas'
import { suySoNgayTuNhan, nhanQuyTac, type QuyTacDieuKhoan } from '../lib/dieuKhoanThanhToan'
import { cacheDel } from '../lib/cache'
import { nextCode } from '../lib/codeGenerator'
import { emitEntityEvent } from '../lib/webhookDispatch'
import { conLaiPhieu } from '../lib/congNoNcc'
import { coBangTraNcc, docPhieuTraCuaNcc, docTruPhieuNhap } from '../lib/traHangNcc'
import { xemTienNcc, boTruong } from '../lib/anTruongTheoQuyen'

const router = Router()

// Payload gọn cho webhook nhà cung cấp
const supplierPayload = (s: any) => ({
    id: s?.id, code: s?.code, name: s?.name, contactName: s?.contactName ?? null,
    phone: s?.phone ?? null, email: s?.email ?? null, payable: s?.payable ?? null, status: s?.status ?? null,
})

/** Tài khoản DÙNG ĐỂ CHUYỂN TIỀN, đã chốt sẵn ở máy chủ: riêng thắng nhóm. Chốt ở đây thay vì để mỗi màn hình tự
 *  suy — hai nơi suy hai kiểu là tiền đi nhầm tài khoản, mà loại sai đó rất khó đòi lại. */
function bankHieuLucCua(s: any): any {
    const g: any = s?.group
    if (s?.bankBin && s?.bankAccountNo && s?.bankAccountName) {
        return { bankBin: s.bankBin, bankAccountNo: s.bankAccountNo, bankAccountName: s.bankAccountName, nguon: 'ncc', tenNhom: null }
    }
    if (g && g.bankBin && g.bankAccountNo && g.bankAccountName) {
        return { bankBin: g.bankBin, bankAccountNo: g.bankAccountNo, bankAccountName: g.bankAccountName, nguon: 'nhom', tenNhom: g.name }
    }
    return null
}

/**
 * SỐ ĐƠN / TỔNG NHẬP / CÔNG NỢ của từng NCC — MỘT cách tính cho danh sách VÀ màn chi tiết (03/12/2026).
 * Trước đây GET /:id tự đếm cả phiếu nháp + đã huỷ và không trả công nợ ⇒ màn chi tiết lệch danh sách.
 *  - Công nợ = số dư đầu kỳ (payable) + Σ phiếu nhập chưa trả (conLaiPhieu) + Σ đơn đặt chưa nhận/chưa huỷ — như cũ
 *    (lib/congNoNcc.ts), đừng đổi riêng ở đây.
 *  - Số đơn / tổng nhập: phiếu nhập bỏ nháp + đã huỷ; đơn đặt bỏ đã huỷ và ĐÃ NHẬN — từ 03/12/2026 nhận hàng lập phiếu
 *    nhập nên đếm cả đơn đã nhận là đếm đôi cùng một lô hàng.
 * Đọc TUẦN TỰ (pool prod = 1 kết nối).
 */
async function thongKeTheoNcc(prisma: any, ncc: { id: string; payable?: number | null }[]) {
    const agg = new Map<string, { orders: number; value: number; debt: number }>()
    for (const s of ncc) agg.set(s.id, { orders: 0, value: 0, debt: Number(s.payable) || 0 })
    const ids = ncc.map(s => s.id)
    if (!ids.length) return agg
    const phieu: any[] = await prisma.importReceipt.findMany({
        where: { supplierId: { in: ids }, status: { notIn: ['cancelled', 'draft'] } },
        select: { supplierId: true, totalCost: true, paidAmount: true, paymentStatus: true },
    })
    const donDat: any[] = await prisma.purchaseOrder.findMany({
        where: { supplierId: { in: ids } },
        select: { supplierId: true, totalAmount: true, status: true },
    })
    for (const ir of phieu) {
        const a = ir.supplierId ? agg.get(ir.supplierId) : undefined
        if (!a) continue
        a.orders++
        a.value += Number(ir.totalCost) || 0
        a.debt += conLaiPhieu(ir)
    }
    for (const po of donDat) {
        const a = po.supplierId ? agg.get(po.supplierId) : undefined
        if (!a || po.status === 'cancelled' || po.status === 'received') continue
        a.orders++
        a.value += Number(po.totalAmount) || 0
        a.debt += Number(po.totalAmount) || 0
    }
    return agg
}

/** Tiền với NCC: tổng nhập, còn nợ, số dư đầu kỳ. Danh sách NCC mở cho mọi người đăng nhập (chọn NCC lúc nhập hàng, bảo hành) ⇒ thiếu
 *  quyền thì vẫn đủ NCC, chỉ không kèm ba số này (29/12/2026, lib/anTruongTheoQuyen). */
const TIEN_NCC = ['totalValue', 'debt', 'payable'] as const

/** Bản ghi NCC + số liệu tính động (danh sách và chi tiết dùng chung) */
function ghepSoLieu(s: any, agg: Map<string, { orders: number; value: number; debt: number }>) {
    const a = agg.get(s.id)
    return {
        ...s,
        bankHieuLuc: bankHieuLucCua(s),
        totalOrders: a?.orders ?? 0,
        totalValue: a?.value ?? 0,
        debt: Math.max(0, Math.round(a?.debt ?? 0)),
    }
}

// GET /api/suppliers/stats
router.get('/stats', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const [total, active, inactive] = await Promise.all([
            prisma.supplier.count(),
            prisma.supplier.count({ where: { status: 'active' } }),
            prisma.supplier.count({ where: { status: { not: 'active' } } }),
        ])
        const suppliers = await prisma.supplier.findMany({
            include: { _count: { select: { purchaseOrders: true } } },
            orderBy: { purchaseOrders: { _count: 'desc' } },
            take: 1,
        })
        const topSupplier = suppliers[0] ? { name: suppliers[0].name, poCount: suppliers[0]._count.purchaseOrders } : null
        res.json({ success: true, data: { total, active, inactive, topSupplier } })
    } catch (err) {
        console.error('Supplier stats error:', err)
        res.status(500).json({ success: false, error: 'Không đọc được thống kê nhà cung cấp — thử tải lại trang' })
    }
})

// GET /api/suppliers
/* KHÔNG ĐỆM (03/12/2026): đệm 300 s nằm trong TỪNG bản máy chủ — trả tiền NCC / nhập phiếu ở bản này chỉ xoá đệm của
 * bản này, bản kia trả công nợ + số tài khoản cũ tới 5 phút (mã QR chuyển khoản dựng từ đây). Bảng NCC chỉ vài chục dòng. */
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { search, status } = req.query
        const where: any = {}
        if (status && status !== 'all') where.status = status
        if (search) {
            const q = String(search)
            where.OR = [
                { name: { contains: q, mode: 'insensitive' } },
                { code: { contains: q, mode: 'insensitive' } },
                { contactName: { contains: q, mode: 'insensitive' } },
                { phone: { contains: q, mode: 'insensitive' } },
                // MST: nhập từ hoá đơn điện tử khớp NCC theo mã số thuế người bán — tên trên hoá đơn hay khác tên đã lưu (03/12/2026)
                { taxCode: { contains: q, mode: 'insensitive' } },
            ]
        }
        const suppliers = await prisma.supplier.findMany({
            where, orderBy: { createdAt: 'desc' },
            /* Kèm tài khoản của NHÓM để trang Hạn thanh toán dựng được mã QR mà
             * không phải gọi thêm lượt nữa. NCC khai riêng thì dùng riêng — nhóm
             * chỉ là mặc định dùng chung. */
            include: {
                group: { select: { id: true, name: true, bankBin: true, bankAccountNo: true, bankAccountName: true } },
            },
        })

        // Số đơn, tổng nhập, CÔNG NỢ phải trả hiện tại + tài khoản dùng để chuyển — tính động (cột lưu trên NCC luôn 0)
        const agg = await thongKeTheoNcc(prisma, suppliers as any[])
        const xemTien = await xemTienNcc(req)
        const data = suppliers.map(s => ghepSoLieu(s, agg))
        res.json({ success: true, data: xemTien ? data : data.map(s => boTruong(s, ...TIEN_NCC)) })
    } catch (err) {
        console.error('Get suppliers error:', err)
        res.status(500).json({ success: false, error: 'Không đọc được danh sách nhà cung cấp' })
    }
})

// GET /api/suppliers/:id
router.get('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const supplier = await prisma.supplier.findUnique({
            where: { id: String(req.params.id) },
            include: { group: { select: { id: true, name: true, bankBin: true, bankAccountNo: true, bankAccountName: true } } },
        })
        if (!supplier) return res.status(404).json({ success: false, error: 'Không tìm thấy nhà cung cấp — có thể đã bị xoá' })
        // Cùng cách tính với danh sách (thongKeTheoNcc) — trước đây màn chi tiết tự đếm cả phiếu nháp/đã huỷ, không có công nợ
        const agg = await thongKeTheoNcc(prisma, [supplier as any])
        const data = ghepSoLieu(supplier, agg)
        res.json({ success: true, data: (await xemTienNcc(req)) ? data : boTruong(data, ...TIEN_NCC) })
    } catch (err) {
        console.error('Get supplier by ID error:', err)
        res.status(500).json({ success: false, error: 'Không đọc được nhà cung cấp' })
    }
})

// GET /api/suppliers/:id/purchases — Purchase history from BOTH PurchaseOrder AND ImportReceipt
router.get('/:id/purchases', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const supplierId = String(req.params.id)

        // Hai bảng, đọc TUẦN TỰ (pool prod = 1). Trần 300 mỗi bảng (bản cũ 100 — NCC lớn có hơn 100 phiếu bị cắt im lặng)
        const purchaseOrders = await prisma.purchaseOrder.findMany({
            where: { supplierId },
            orderBy: { createdAt: 'desc' },
            take: 300,
        })
        const importReceipts = await prisma.importReceipt.findMany({
            where: { supplierId },
            orderBy: { createdAt: 'desc' },
            take: 300,
        })

        const purchases: any[] = []

        // Map PurchaseOrders
        for (const po of purchaseOrders) {
            purchases.push({
                id: po.id,
                code: po.code,
                date: (po.createdAt).toISOString(),
                items: 0,
                total: po.totalAmount || 0,
                status: po.status,
                source: 'purchase_order',
            })
        }

        // Map ImportReceipts
        for (const ir of importReceipts) {
            purchases.push({
                id: ir.id,
                code: ir.code,
                date: (ir.transactionDate || ir.createdAt).toISOString(),
                items: ir.totalItems || 0,
                total: ir.totalCost || 0,
                status: ir.status,
                source: 'import_receipt',
            })
        }

        // Sort newest first
        purchases.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())

        const xemTien = await xemTienNcc(req)
        res.json(xemTien ? purchases : purchases.map(p => boTruong(p, 'total')))
    } catch (err) {
        console.error('Get supplier purchases error:', err)
        res.status(500).json({ success: false, error: 'Không đọc được lịch sử nhập hàng của NCC' })
    }
})

// GET /api/suppliers/:id/debt-history — Build debt movement history from BOTH PurchaseOrders AND ImportReceipts
router.get('/:id/debt-history', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const supplierId = String(req.params.id)

        const supplier = await prisma.supplier.findUnique({
            where: { id: supplierId },
            select: { name: true, totalValue: true, payable: true, createdAt: true },
        })
        if (!supplier) return res.status(404).json({ success: false, error: 'Không tìm thấy nhà cung cấp — có thể đã bị xoá' })

        // Tuần tự — mỗi cửa hàng chỉ có một kết nối
        const purchaseOrders = await prisma.purchaseOrder.findMany({ where: { supplierId }, orderBy: { createdAt: 'asc' } })
        const importReceipts = await prisma.importReceipt.findMany({ where: { supplierId }, orderBy: { createdAt: 'asc' } })
        const phieuTra = await docPhieuTraCuaNcc(prisma, supplierId)
        const truHangTra = await docTruPhieuNhap(prisma, importReceipts.map(r => r.id))

        interface DebtHistoryItem {
            id: string
            code: string
            date: string
            type: 'purchase' | 'payment' | 'return'
            label: string
            amount: number
            balance: number
        }

        const history: DebtHistoryItem[] = []

        // Process PurchaseOrders
        for (const po of purchaseOrders) {
            if (po.status === 'cancelled') continue // khớp với list (PO hủy không tính nợ)
            if (po.totalAmount > 0) {
                history.push({
                    id: po.id,
                    code: po.code,
                    date: po.createdAt.toISOString(),
                    type: 'purchase',
                    label: 'Đặt hàng NCC',
                    amount: po.totalAmount,
                    balance: 0,
                })
            }
            if (po.status === 'received' && po.totalAmount > 0) {
                history.push({
                    id: `${po.id}-pay`,
                    code: `TT-${po.code}`,
                    /**
                     * NGÀY CHỨNG TỪ, KHÔNG PHẢI `updatedAt`.
                     * `updatedAt` là @updatedAt — nó nhảy theo MỌI lần ghi vào
                     * bản ghi (sửa ghi chú, đợt đồng bộ KiotViet quét lại...),
                     * nên cả sổ thanh toán NCC bị dồn về ngày sửa gần nhất.
                     * Ngày đúng của khoản trả là ngày hàng về / ngày kiểm.
                     */
                    date: ((po as any).receivedDate || (po as any).checkedAt || po.createdAt).toISOString(),
                    type: 'payment',
                    // Từ 03/12/2026 nhận hàng lập phiếu nhập CHƯA TRẢ (dòng phiếu nhập ngay dưới mang nợ) — dòng này chỉ là đơn đặt khép lại, không phải tiền
                    label: 'Nhận hàng — đơn đặt khép lại',
                    amount: -po.totalAmount,
                    balance: 0,
                })
            }
        }

        // Process ImportReceipts
        for (const ir of importReceipts) {
            // Bỏ cả 'draft' cho KHỚP trang danh sách NCC (nó lọc
            // status notIn ['cancelled','draft']). Trước đây sổ chi tiết tính
            // thêm phiếu nháp nên tổng ở hai màn không bằng nhau.
            if (ir.status === 'cancelled' || ir.status === 'draft') continue
            if (ir.totalCost > 0) {
                history.push({
                    id: ir.id,
                    code: ir.code,
                    date: (ir.transactionDate || ir.createdAt).toISOString(),
                    type: 'purchase',
                    label: 'Nhập hàng',
                    amount: ir.totalCost,
                    balance: 0,
                })
            }
            // Real payment tracking: paidAmount on the receipt. Receipts created
            // before tracking default to paymentStatus 'paid' with paidAmount 0 —
            // treat those as fully settled.
            const paid = ((ir as any).paymentStatus === 'paid'
                ? ir.totalCost
                : Math.min(ir.totalCost, (ir as any).paidAmount || 0)) - (truHangTra.get(ir.id) || 0)   // hàng trả có dòng riêng bên dưới
            if (paid > 0) {
                history.push({
                    id: `${ir.id}-pay`,
                    code: `TT-${ir.code}`,
                    // Cùng NGÀY CHỨNG TỪ với dòng nhập hàng ở trên — không dùng
                    // `updatedAt` (xem ghi chú ở phần thanh toán PO)
                    date: (ir.transactionDate || ir.createdAt).toISOString(),
                    type: 'payment',
                    label: 'Thanh toán nhập hàng',
                    amount: -paid,
                    balance: 0,
                })
            }
        }

        // Phiếu trả hàng NCC (31/12/2026): phần trừ nợ; phần NCC hoàn tiền ngay không đụng công nợ
        for (const t of phieuTra) {
            const tien = (t.truPhieu || 0) + (t.truNoChung || 0)
            if (tien > 0) {
                history.push({
                    id: t.id,
                    code: t.code,
                    date: t.ngayTra.toISOString(),
                    type: 'return',
                    label: t.receiptCode ? `Trả hàng nhập (phiếu ${t.receiptCode})` : 'Trả hàng nhập',
                    amount: -tien,
                    balance: 0,
                })
            }
        }

        // Sort and calculate running balance
        history.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())

        /**
         * SỐ DƯ ĐẦU KỲ — ĐỪNG "sửa" thành suy ngược như bên khách hàng.
         *
         * `Supplier.payable` là SỐ DƯ ĐẦU KỲ (nhập tay / import / đồng bộ),
         * KHÔNG phải số dư hiện tại — khác hẳn `Customer.debt`. Trang danh sách
         * NCC cũng tính: công nợ = payable + Σ phiếu nhập chưa trả + Σ PO chưa
         * nhận. Nên ở đây phải đẩy thẳng payable lên đầu rồi cộng tiếp phát
         * sinh thì dòng cuối mới khớp con số trang danh sách.
         */
        const openingPayable = ((supplier as any).payable || 0) + phieuTra.reduce((s, t) => s + (t.truNoChung || 0), 0)   // phần này đã có dòng «Trả hàng» riêng
        if (Math.round(openingPayable) !== 0) {
            history.unshift({
                id: `${supplierId}-opening`,
                code: 'SDĐK',
                date: history[0]?.date || ((supplier as any).createdAt || new Date(0)).toISOString(),
                // payable ÂM (từ 18/08/2026, lib/congNoNcc.ts): KiotViet nói nợ ÍT hơn Σ phiếu chưa trả ⇒ có
                // khoản đã trả chưa gắn phiếu — là dòng TRẢ, không phải mua hàng âm.
                type: openingPayable < 0 ? 'payment' : 'purchase',
                label: openingPayable < 0 ? 'Số dư đầu kỳ (đã trả chưa gắn phiếu)' : 'Số dư đầu kỳ',
                amount: openingPayable,
                balance: openingPayable,
            })
        }

        // KHÔNG kẹp về 0: số âm nghĩa là đã trả thừa cho NCC, kẹp đi là cả cột
        // luỹ kế hiện sai (đã dính đúng lỗi này bên công nợ khách hàng)
        let runningBalance = 0
        for (const item of history) {
            runningBalance += item.amount
            item.balance = runningBalance
        }

        // Return newest first
        history.reverse()

        const xemTien = await xemTienNcc(req)
        res.json({ success: true, data: xemTien ? history : history.map(d => boTruong(d, 'amount', 'balance')) })
    } catch (err) {
        console.error('Get supplier debt history error:', err)
        res.status(500).json({ success: false, error: 'Không đọc được lịch sử công nợ của NCC' })
    }
})

/**
 * Đọc điều khoản thanh toán từ body — MỘT chỗ cho cả POST lẫn PUT.
 *
 * Trả về {} khi body KHÔNG đụng tới điều khoản (PUT không gửi → giữ nguyên).
 * Có `paymentTermType` (client mới) → dùng kiểu + tham số, nhãn tự sinh nếu client
 * không gửi. Không có type (client cũ chỉ gửi days/nhãn) → giữ hành vi cũ và đặt
 * type = "net" khi có số ngày, để phiếu nhập suy được hạn.
 *
 * Ba trạng thái của days vẫn phân biệt: KHÔNG GỬI → suy từ nhãn; GỬI NULL → xoá;
 * GỬI SỐ → dùng số (bài học sáng 18/08 với `??`).
 */
function docDieuKhoanTuBody(b: any): Record<string, any> {
    const dung = ['paymentTermType', 'paymentTermDays', 'paymentTermDom', 'paymentTermMonthOffset', 'paymentTerms'].some(k => b[k] !== undefined)
    if (!dung) return {}
    const type: QuyTacDieuKhoan['type'] | null = b.paymentTermType ?? null
    if (type === 'dom' || type === 'eom') {
        const q: QuyTacDieuKhoan = { type, days: null, dom: type === 'dom' ? (b.paymentTermDom ?? null) : null, monthOffset: b.paymentTermMonthOffset ?? 0 }
        return { paymentTermType: type, paymentTermDays: null, paymentTermDom: q.dom, paymentTermMonthOffset: q.monthOffset,
            paymentTerms: b.paymentTerms || nhanQuyTac(q) }
    }
    if (type === 'net') {
        const days = b.paymentTermDays === undefined ? suySoNgayTuNhan(b.paymentTerms) : b.paymentTermDays
        return { paymentTermType: days === null || days === undefined ? null : 'net', paymentTermDays: days ?? null, paymentTermDom: null, paymentTermMonthOffset: null,
            paymentTerms: b.paymentTerms || nhanQuyTac({ type: 'net', days }) }
    }
    // Client cũ / xoá: chỉ có days + nhãn (hoặc gửi type=null để xoá)
    const days = b.paymentTermDays === undefined ? suySoNgayTuNhan(b.paymentTerms) : b.paymentTermDays
    const xoaHet = b.paymentTermType === null && (b.paymentTermDays === null || b.paymentTermDays === undefined) && !b.paymentTerms
    return { paymentTermType: xoaHet ? null : (days === null || days === undefined ? null : 'net'),
        paymentTermDays: days ?? null, paymentTermDom: null, paymentTermMonthOffset: null,
        paymentTerms: b.paymentTerms || null }   // rỗng → null, cùng chuẩn với create cũ
}

// POST /api/suppliers
router.post('/', authMiddleware, requireRole('admin', 'manager'), validate(CreateSupplierSchema), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { name, contactName, phone, email, address, taxCode, status, notes, payable,
            bankBin, bankAccountNo, bankAccountName, groupId } = req.body
        if (!name?.trim()) return res.status(400).json({ success: false, error: 'Thiếu tên nhà cung cấp' })
        const code = await nextCode(prisma, 'supplierCodeSeq', 'NCC', 3, '-', 'Supplier', 'code')
        /* Điều khoản thanh toán: nhận số ngày tường minh; chỉ có nhãn thì suy
         * ("Sau 30 ngày" → 30). Không có gì → null (chưa thoả thuận ≠ trả ngay). */
        /* Ba trạng thái phải phân biệt: KHÔNG GỬI (undefined) → suy từ nhãn;
         * GỬI NULL → người dùng cố ý xoá, giữ null dù nhãn còn; GỬI SỐ → dùng số.
         * `??` gộp undefined với null nên client xoá số mà còn nhãn sẽ bị suy lại. */
        const supplier = await prisma.supplier.create({
            data: { code, name: name.trim(), contactName, phone, email, address, taxCode, status: status || 'active', notes, payable: payable ?? 0,
                bankBin, bankAccountNo, bankAccountName, groupId,
                    ...docDieuKhoanTuBody(req.body) },
        })
        cacheDel(`${req.user?.storeSchema || 'default'}:suppliers:*`).catch(() => { })
        res.status(201).json({ success: true, data: supplier })
        emitEntityEvent(prisma, 'supplier.created', supplierPayload(supplier), req.user?.storeSchema).catch(() => { })
    } catch (err) {
        console.error('Create supplier error:', err)
        res.status(500).json({ success: false, error: 'Không thêm được nhà cung cấp — chưa lưu gì, thử lại.' })
    }
})

// PUT /api/suppliers/:id
router.put('/:id', authMiddleware, requireRole('admin', 'manager'), validate(UpdateSupplierSchema), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { name, contactName, phone, email, address, taxCode, status, notes, payable,
            bankBin, bankAccountNo, bankAccountName, groupId } = req.body
        const cu = await prisma.supplier.findUnique({ where: { id: String(req.params.id) }, select: { id: true } })
        if (!cu) return res.status(404).json({ success: false, error: 'Không tìm thấy nhà cung cấp — có thể đã bị xoá' })
        const supplier = await prisma.supplier.update({
            where: { id: cu.id },
            data: { name, contactName, phone, email, address, taxCode, status, notes, payable,
                bankBin, bankAccountNo, bankAccountName, groupId,
                    ...docDieuKhoanTuBody(req.body) },
        })
        res.json({ success: true, data: (await xemTienNcc(req)) ? supplier : boTruong(supplier, 'totalValue', 'payable') })
        /* DỌN CACHE DANH SÁCH (03/09/2026). GET /suppliers cache 300 GIÂY, mà chỉ
         * lượt TẠO mới dọn — lượt SỬA thì không, nên sửa xong danh sách giữ số cũ
         * tới 5 phút. Người dùng thấy "sửa xong không lưu" y hệt lỗi 21/08 dù dữ
         * liệu đã vào DB đúng. Đo thật hôm nay: khai số tài khoản NCC xong đọc lại
         * vẫn null, tưởng mất cột. */
        cacheDel(`${req.user?.storeSchema || 'default'}:suppliers:*`).catch(() => { })
        emitEntityEvent(prisma, 'supplier.updated', supplierPayload(supplier), req.user?.storeSchema).catch(() => { })
    } catch (err) {
        console.error('Update supplier error:', err)
        res.status(500).json({ success: false, error: 'Không lưu được nhà cung cấp — chưa thay đổi gì, thử lại.' })
    }
})

// DELETE /api/suppliers/:id
/* CHẶN XOÁ NCC CÒN LỊCH SỬ (03/12/2026). Phiếu nhập trỏ NCC bằng supplierId KHÔNG có khoá ngoại ⇒ bản cũ xoá
 * được NCC còn nợ: phiếu mồ côi, dòng công nợ của NCC biến mất khỏi danh sách và trang Hạn thanh toán — không ai
 * đòi, không ai trả. Chỉ cho xoá NCC «trắng» (không phiếu nhập, không đặt hàng, số dư đầu kỳ 0); còn lại thì
 * chuyển «Ngừng hợp tác» — giữ lịch sử mà không hiện ở chỗ chọn NCC. */
router.delete('/:id', authMiddleware, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const id = String(req.params.id)
        const toDelete = await prisma.supplier.findUnique({ where: { id } })
        // Đã xoá rồi (bấm hai lần / xoá hàng loạt trùng) ⇒ coi như xong
        if (!toDelete) return res.json({ success: true, daXoaTruoc: true })
        const soPhieu = await prisma.importReceipt.count({ where: { supplierId: id } })
        if (soPhieu > 0) {
            return res.status(409).json({ success: false, code: 'CO_PHIEU_NHAP', error: `«${toDelete.name}» đã có ${soPhieu} phiếu nhập — xoá sẽ làm mất chỗ dựa của lịch sử nhập hàng và công nợ. Chuyển sang «Ngừng hợp tác» thay vì xoá.` })
        }
        const soPhieuTra = await coBangTraNcc(prisma) ? await (prisma as any).supplierReturn.count({ where: { supplierId: id } }) : 0
        if (soPhieuTra > 0) {
            return res.status(409).json({ success: false, code: 'CO_PHIEU_TRA', error: `«${toDelete.name}» đã có ${soPhieuTra} phiếu trả hàng — chuyển sang «Ngừng hợp tác» thay vì xoá.` })
        }
        const poCount = await prisma.purchaseOrder.count({ where: { supplierId: id } })
        if (poCount > 0) {
            return res.status(409).json({ success: false, code: 'CO_DAT_HANG', error: `«${toDelete.name}» đã có ${poCount} đơn đặt hàng — chuyển sang «Ngừng hợp tác» thay vì xoá.` })
        }
        if (Math.round(Number((toDelete as any).payable) || 0) !== 0) {
            return res.status(409).json({ success: false, code: 'CON_SO_DU', error: `«${toDelete.name}» còn số dư công nợ đầu kỳ ${Math.round(Number((toDelete as any).payable)).toLocaleString('vi-VN')}đ — đưa về 0 hoặc chuyển «Ngừng hợp tác».` })
        }
        await prisma.supplier.delete({ where: { id } })
        res.json({ success: true })
        // Xoá NCC cũng phải dọn cache danh sách, cùng lý do với lượt sửa
        cacheDel(`${req.user?.storeSchema || 'default'}:suppliers:*`).catch(() => { })
        if (toDelete) emitEntityEvent(prisma, 'supplier.deleted', supplierPayload(toDelete), req.user?.storeSchema).catch(() => { })
    } catch (err) {
        console.error('[suppliers] xoá NCC lỗi:', (err as any)?.message || err)
        res.status(500).json({ success: false, error: 'Không xoá được nhà cung cấp — chưa thay đổi gì, thử lại.' })
    }
})

export default router
