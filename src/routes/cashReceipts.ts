import { Router, Response } from 'express'
import { authMiddleware, AuthRequest, getBranchFilter, getBranchId, canAccessBranch } from '../middleware/auth'
import { requireRole } from '../middleware/roleMiddleware'
import { enforcePeriodLock } from '../lib/periodLock'
import { postDebtCollectionJournal, reverseJournalByReference } from '../lib/autoJournal'
import { emitEntityEvent } from '../lib/webhookDispatch'
import { docPhieuThuRiengKV } from '../lib/phieuThuKiotViet'
import { mocNgayLoc } from '../lib/vnTime'

const router = Router()

// Payload gọn cho webhook phiếu thu
const receiptPayload = (r: any) => ({
    id: r?.id, amount: r?.amount, category: r?.category, description: r?.description,
    receivedVia: r?.receivedVia ?? null, customerId: r?.customerId ?? null, customerName: r?.customerName ?? null,
    reference: r?.reference ?? null, status: r?.status ?? null, date: r?.date, branchId: r?.branchId ?? null,
})

// ─── Cash Receipts (Phiếu thu) ─────────────────────────────────────────────

// GET /api/cash-receipts — list with filters
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const { startDate, endDate, category, search, status } = req.query
        const where: any = { ...getBranchFilter(req) }

        if (category && category !== 'all') where.category = String(category)
        if (status && status !== 'all') where.status = String(status)
        if (search) where.description = { contains: String(search) }
        if (startDate || endDate) {
            where.date = {}
            if (startDate) where.date.gte = mocNgayLoc(String(startDate), 'dau')   // 'YYYY-MM-DD' = ngày VN (lib/vnTime)
            if (endDate) where.date.lte = mocNgayLoc(String(endDate), 'cuoi')
        }

        const receipts = await prisma.cashReceipt.findMany({ where, orderBy: { date: 'desc' } })
        res.json({ success: true, data: receipts })
    } catch (err) {
        console.error('Get cash receipts error:', err)
        res.status(500).json({ success: false, error: 'Lỗi khi lấy danh sách phiếu thu' })
    }
})

// GET /api/cash-receipts/stats — totals by category
router.get('/stats', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const { startDate, endDate } = req.query
        const where: any = { ...getBranchFilter(req), status: 'active' }
        if (startDate || endDate) {
            where.date = {}
            if (startDate) where.date.gte = mocNgayLoc(String(startDate), 'dau')   // 'YYYY-MM-DD' = ngày VN (lib/vnTime)
            if (endDate) where.date.lte = mocNgayLoc(String(endDate), 'cuoi')
        }

        const receipts = await prisma.cashReceipt.findMany({ where })
        const total = receipts.reduce((s: number, r: any) => s + r.amount, 0)
        const categories: Record<string, number> = {}
        receipts.forEach((r: any) => { categories[r.category] = (categories[r.category] || 0) + r.amount })

        res.json({ success: true, data: { total, count: receipts.length, categories } })
    } catch (err) {
        console.error('Get cash receipts stats error:', err)
        res.status(500).json({ success: false, error: 'Lỗi khi lấy thống kê phiếu thu' })
    }
})

/**
 * GET /api/cash-receipts/phieu-thu-kv — phiếu thu RIÊNG của KiotViet theo NGÀY THU, cho trang Dòng Tiền
 * (18/11/2026, lib/phieuThuKiotViet.ts `docPhieuThuRiengKV`). Mỗi mã một dòng, gom đủ các mẩu KiotViet đã
 * phân bổ vào hoá đơn cũ + phiếu không phân bổ. Chỉ ĐỌC — tiền vẫn ở Payment / DebtEntry.
 * startDate / endDate dạng YYYY-MM-DD = trọn ngày GIỜ VN (như GET /transactions); `ma` = tìm đúng một mã.
 */
router.get('/phieu-thu-kv', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const q: any = req.query
        const chiNgay = (v: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''))
        const tu = q.startDate
            ? (chiNgay(q.startDate) ? new Date(`${q.startDate}T00:00:00+07:00`) : new Date(String(q.startDate)))
            : null
        // Nửa mở: chỉ ngày ⇒ < đầu ngày HÔM SAU (bao trọn ngày cuối); có giờ ⇒ gồm đúng mốc đó
        const den = q.endDate
            ? (chiNgay(q.endDate)
                ? new Date(new Date(`${q.endDate}T00:00:00+07:00`).getTime() + 86400_000)
                : new Date(new Date(String(q.endDate)).getTime() + 1))
            : null
        if ((tu && isNaN(tu.getTime())) || (den && isNaN(den.getTime()))) {
            return res.status(400).json({ success: false, error: 'Ngày không hợp lệ (cần YYYY-MM-DD)' })
        }
        const loc = getBranchFilter(req) as { branchId?: string }
        const r = await docPhieuThuRiengKV(prisma, {
            tu, den, branchId: loc.branchId ?? null,
            ma: q.ma ? String(q.ma) : null,
            gioiHan: 1000,
        })
        res.json({
            success: true,
            data: {
                phieu: r.phieu.map(p => ({
                    ...p,
                    ngay: p.ngay.toISOString(),
                    hoaDon: p.hoaDon.map(h => ({ ...h, ngay: h.ngay.toISOString() })),
                })),
                catBot: r.catBot,
            },
        })
    } catch (err) {
        console.error('Get KiotViet receipts (cash flow) error:', err)
        res.status(500).json({ success: false, error: 'Lỗi khi lấy phiếu thu KiotViet' })
    }
})

// Hoàn tác phần trừ nợ của một phiếu thu debt_collection (khi hủy/xóa phiếu):
// xóa dòng sổ DebtEntry đã ghi lúc tạo phiếu và cộng lại Customer.debt.
async function revertDebtCollection(prisma: any, receipt: any): Promise<void> {
    if (receipt.category !== 'debt_collection' || !receipt.customerId) return
    const entry = await prisma.debtEntry.findFirst({
        where: { customerId: receipt.customerId, type: 'payment', description: { contains: receipt.id } },
    })
    if (!entry) return
    await prisma.$transaction(async (tx: any) => {
        await tx.debtEntry.delete({ where: { id: entry.id } })
        await tx.customer.update({
            where: { id: receipt.customerId },
            data: { debt: { increment: entry.amount } },
        })
        // Đảo bút toán thu nợ đã post (Nợ 111/112 / Có 131) → post ngược để GL khớp sổ
        await reverseJournalByReference(tx, `COLLECT-CR-${receipt.id}`, { branchId: receipt.branchId ?? null })
    })
}

// POST /api/cash-receipts — create
router.post('/', authMiddleware, requireRole('admin', 'manager'), enforcePeriodLock('date'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const {
            description, amount, category, date,
            receivedVia, bankAccountId, customerId, customerName, reference,
        } = req.body

        if (!description?.trim()) return res.status(400).json({ success: false, error: 'Mô tả không được để trống' })
        if (!amount || Number(amount) <= 0) return res.status(400).json({ success: false, error: 'Số tiền phải lớn hơn 0' })

        const receiptData = {
            description: String(description).trim(),
            amount: Number(amount),
            category: category || 'other',
            date: date ? new Date(date) : new Date(),
            receivedVia: receivedVia || (bankAccountId ? 'Chuyển khoản' : 'Tiền mặt'),
            bankAccountId: bankAccountId || null,
            customerId: customerId || null,
            customerName: customerName?.trim() || null,
            reference: reference?.trim() || null,
            branchId: getBranchId(req) || null,
        }

        // Phiếu thu nợ khách hàng: phải giảm Customer.debt + ghi sổ DebtEntry cùng
        // transaction với phiếu — nếu không, màn hình công nợ không thấy tiền thu.
        let receipt: any
        if (receiptData.category === 'debt_collection' && customerId) {
            const customer = await prisma.customer.findUnique({ where: { id: String(customerId) } })
            if (!customer) return res.status(404).json({ success: false, error: 'Không tìm thấy khách hàng' })

            const currentDebt = Math.max(0, customer.debt ?? 0)
            // Số trừ nợ tối đa bằng nợ hiện có — phần vượt vẫn ghi nhận trên phiếu thu
            const reduction = Math.min(Number(amount), currentDebt)

            receipt = await prisma.$transaction(async (tx: any) => {
                const created = await tx.cashReceipt.create({ data: receiptData })
                if (reduction > 0) {
                    /* GHI TƯƠNG ĐỐI, không ghi đè bằng số đọc TRƯỚC transaction (20/08/2026).
                     * `debt: currentDebt - reduction` là "lost update" kinh điển: hai phiếu thu
                     * cùng lúc (hoặc một lần đồng bộ KiotViet chen giữa) thì bản ghi sau ĐÈ bản
                     * trước — đúng họ với sự cố ghi 0 đè nợ thật hôm nay. `decrement` là phép
                     * cộng trừ nguyên tử ở DB, rồi kẹp ≥ 0 ngay trong cùng transaction. */
                    const sauTru = await tx.customer.update({
                        where: { id: customer.id },
                        data: { debt: { decrement: reduction } },
                        select: { debt: true },
                    })
                    let noConLai = Number(sauTru?.debt) || 0
                    if (noConLai < 0) {
                        await tx.customer.update({ where: { id: customer.id }, data: { debt: 0 } })
                        noConLai = 0
                    }
                    await tx.debtEntry.create({
                        data: {
                            customerId: customer.id,
                            customerName: customer.name,
                            phone: customer.phone || null,
                            type: 'payment',
                            amount: reduction,
                            description: `Thu nợ - phiếu thu ${created.id}`,
                            balance: noConLai,
                        },
                    })
                    // Bút toán giảm phải thu: Nợ 111/112 / Có 131
                    await postDebtCollectionJournal(tx, {
                        amount: reduction,
                        refKey: `COLLECT-CR-${created.id}`,
                        date: new Date().toISOString().slice(0, 10),
                        paymentType: bankAccountId ? 'bank' : 'cash',
                        customerName: customer.name,
                        receiptNumber: receiptData.reference,
                        branchId: receiptData.branchId,
                        userId: req.user?.userId ?? null,
                    })
                }
                return created
            })
        } else {
            receipt = await prisma.cashReceipt.create({ data: receiptData })
        }

        // Mirror to BankTransaction when paid via bank account
        if (bankAccountId) {
            await prisma.bankTransaction.create({
                data: {
                    bankAccountId,
                    /* 'deposit' hôm nay CHẠY ĐÚNG nhưng chỉ nhờ may: `signed()` mặc định mọi type
                     * khác 'debit' là tiền vào. Dùng đúng từ vựng của module ('credit') để nếu mai
                     * kia ai đổi mặc định thì không lật hướng trong im lặng (20/08/2026). */
                    type: 'credit',
                    amount: Number(amount),
                    description: String(description).trim(),
                    reference: reference?.trim() || `CR-${receipt.id}`,
                    date: date ? new Date(date) : new Date(),
                },
            }).catch((e: any) => console.error('Bank transaction mirror failed:', e.message))
        }

        res.status(201).json({ success: true, data: receipt })
        emitEntityEvent(prisma, 'cash_receipt.created', receiptPayload(receipt), req.user?.storeSchema).catch(() => { })
    } catch (err) {
        console.error('Create cash receipt error:', err)
        res.status(500).json({ success: false, error: 'Lỗi khi tạo phiếu thu' })
    }
})

// PUT /api/cash-receipts/:id — update
router.put('/:id', authMiddleware, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const {
            description, amount, category, date,
            receivedVia, bankAccountId, customerId, customerName, reference,
        } = req.body

        const existing = await prisma.cashReceipt.findUnique({ where: { id } })
        if (!existing) return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu thu' })
        if (!canAccessBranch(req, existing.branchId)) return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu thu' })

        const data: any = {}
        if (description !== undefined) data.description = String(description).trim()
        if (amount !== undefined) data.amount = Number(amount)
        if (category !== undefined) data.category = category
        if (date !== undefined) data.date = new Date(date)
        if (receivedVia !== undefined) data.receivedVia = receivedVia
        if (bankAccountId !== undefined) data.bankAccountId = bankAccountId || null
        if (customerId !== undefined) data.customerId = customerId || null
        if (customerName !== undefined) data.customerName = customerName?.trim() || null
        if (reference !== undefined) data.reference = reference?.trim() || null

        const receipt = await prisma.cashReceipt.update({ where: { id }, data })
        res.json({ success: true, data: receipt })
    } catch (err) {
        console.error('Update cash receipt error:', err)
        res.status(500).json({ success: false, error: 'Lỗi khi cập nhật phiếu thu' })
    }
})

// POST /api/cash-receipts/:id/cancel — soft-cancel with reason
router.post('/:id/cancel', authMiddleware, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const { reason } = req.body

        const existing = await prisma.cashReceipt.findUnique({ where: { id } })
        if (!existing) return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu thu' })
        if (!canAccessBranch(req, existing.branchId)) return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu thu' })
        if (existing.status === 'cancelled') return res.status(400).json({ success: false, error: 'Phiếu thu đã bị hủy trước đó' })

        const receipt = await prisma.cashReceipt.update({
            where: { id },
            data: {
                status: 'cancelled',
                cancelledAt: new Date(),
                cancelReason: reason?.trim() || null,
            },
        })

        // Restore customer debt if this receipt had reduced it
        await revertDebtCollection(prisma, existing)
            .catch((e: any) => console.error('Debt collection reversal failed:', e.message))

        // Reverse the mirrored bank transaction (withdraw same amount) if it was a bank receipt
        if (existing.bankAccountId) {
            await prisma.bankTransaction.create({
                data: {
                    bankAccountId: existing.bankAccountId,
                    // 'withdraw' bị module ngân hàng đọc thành TIỀN VÀO ⇒ huỷ phiếu thu lại làm
                    // số dư TĂNG. Xem ghi chú dài ở routes/expenses.ts (20/08/2026).
                    type: 'debit',
                    amount: existing.amount,
                    description: `Hủy phiếu thu: ${existing.description}`,
                    reference: `CR-CANCEL-${existing.id}`,
                    date: new Date(),
                },
            }).catch((e: any) => console.error('Bank transaction reversal failed:', e.message))
        }

        res.json({ success: true, data: receipt })
        emitEntityEvent(prisma, 'cash_receipt.cancelled', receiptPayload(receipt), req.user?.storeSchema).catch(() => { })
    } catch (err) {
        console.error('Cancel cash receipt error:', err)
        res.status(500).json({ success: false, error: 'Lỗi khi hủy phiếu thu' })
    }
})

// DELETE /api/cash-receipts/:id — hard delete
router.delete('/:id', authMiddleware, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const existing = await prisma.cashReceipt.findUnique({ where: { id } })
        if (!existing) return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu thu' })
        if (!canAccessBranch(req, existing.branchId)) return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu thu' })

        // A cancelled receipt was already reverted at cancel time — only revert active ones
        if (existing.status !== 'cancelled') {
            await revertDebtCollection(prisma, existing)
                .catch((e: any) => console.error('Debt collection reversal failed:', e.message))
        }

        await prisma.cashReceipt.delete({ where: { id } })
        res.json({ success: true })
    } catch (err) {
        console.error('Delete cash receipt error:', err)
        res.status(500).json({ success: false, error: 'Lỗi khi xóa phiếu thu' })
    }
})

export default router
