import { Router, Response } from 'express'
import { authMiddleware, getBranchFilter, AuthRequest, getBranchId, canAccessBranch } from '../middleware/auth'
import { requireRole } from '../middleware/roleMiddleware'
import { validate } from '../middleware/validate'
import { CreateExpenseSchema, UpdateExpenseSchema } from '../schemas'
import { cacheGet, cacheSet, cacheDel } from '../lib/cache'
import { enforcePeriodLock } from '../lib/periodLock'
import { emitEntityEvent } from '../lib/webhookDispatch'
import { postExpenseJournal, refsOfExpense, reverseJournalRefs } from '../lib/autoJournalPurchase'
import { mocNgayLoc } from '../lib/vnTime'

const router = Router()

// Payload gọn cho webhook phiếu chi
const expensePayload = (e: any) => ({
    id: e?.id, amount: e?.amount, category: e?.category, description: e?.description,
    paidBy: e?.paidBy ?? null, status: e?.status ?? null, date: e?.date, branchId: e?.branchId ?? null,
})

// GET /api/expenses
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const schema = req.user?.storeSchema || 'default'
        const cacheKey = `${schema}:expenses:${JSON.stringify(getBranchFilter(req))}:${JSON.stringify(req.query)}`
        const cached = await cacheGet(cacheKey)
        if (cached) return res.json(cached)
        const prisma = req.storePrisma!
        const branchId = getBranchId(req)
        const { search, category, status, startDate, endDate } = req.query as Record<string, string | undefined>
        const where: any = { ...getBranchFilter(req) }
        if (category && category !== 'all') where.category = category
        if (status && status !== 'all') where.status = status
        if (search) where.description = { contains: String(search) }
        if (startDate || endDate) {
            where.date = {}
            if (startDate) where.date.gte = mocNgayLoc(String(startDate), 'dau')   // 'YYYY-MM-DD' = ngày VN (lib/vnTime)
            if (endDate) where.date.lte = mocNgayLoc(String(endDate), 'cuoi')
        }

        const expenses = await prisma.expense.findMany({ where, orderBy: { date: 'desc' } })
        const _response = { success: true, data: expenses }
        await cacheSet(cacheKey, _response, 60)
        res.json(_response)
    } catch (err) {
        console.error('Get expenses error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// GET /api/expenses/stats
router.get('/stats', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const branchId = getBranchId(req)
        const expenses = await prisma.expense.findMany({ where: { ...getBranchFilter(req as any), status: 'active' } as any })
        const total = expenses.reduce((s, e) => s + e.amount, 0)
        const recurring = expenses.filter(e => e.recurring).reduce((s, e) => s + e.amount, 0)
        const categories: Record<string, number> = {}
        expenses.forEach(e => { categories[e.category] = (categories[e.category] || 0) + e.amount })
        res.json({ success: true, data: { total, recurring, count: expenses.length, categories } })
    } catch (err) {
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// POST /api/expenses
router.post('/', authMiddleware, requireRole('admin', 'manager'), validate(CreateExpenseSchema), enforcePeriodLock('date'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const branchId = getBranchId(req)
        const { description, amount, category, paidBy, recurring, date, bankAccountId } = req.body
        if (!description?.trim()) return res.status(400).json({ success: false, error: 'Description required' })
        if (!amount || amount <= 0) return res.status(400).json({ success: false, error: 'Valid amount required' })

        /* Phiếu chi + BÚT TOÁN + dòng ngân hàng phải cùng một khối (20/08/2026). Bản cũ ghi phiếu
         * xong mới `postExpenseJournal(...).catch(() => {})` — catch RỖNG, không cả log: bút toán
         * hỏng thì phiếu chi vẫn nằm đó còn sổ kế toán không có khoản chi nào. */
        const expense = await prisma.$transaction(async (t: any) => {
            const row = await t.expense.create({
                data: {
                    description: description.trim(),
                    amount: Number(amount),
                    category: category || 'other',
                    paidBy: paidBy || 'Admin',
                    recurring: recurring || false,
                    date: date ? new Date(date) : new Date(),
                    bankAccountId: bankAccountId || null,
                    branchId: getBranchId(req) || null,
                },
            })

            // Mirror to BankTransaction when paid from a bank account
            if (bankAccountId) {
                await t.bankTransaction.create({
                    data: {
                        bankAccountId,
                        /* PHẢI là 'debit' (20/08/2026). Module ngân hàng chỉ hiểu 'credit'/'debit'
                         * — `signed()` coi MỌI type khác 'debit' là TIỀN VÀO. Ghi 'withdraw' nghĩa
                         * là mỗi phiếu chi trả từ tài khoản ngân hàng bị đếm thành tiền VÀO: số dư
                         * tính lại, tổng thu/chi tháng và biểu đồ 6 tháng đều sai hướng. */
                        type: 'debit',
                        amount: Number(amount),
                        description: description.trim(),
                        reference: `EXP-${row.id}`,
                        date: date ? new Date(date) : new Date(),
                    },
                })   // trong transaction rồi thì KHÔNG nuốt lỗi: hỏng là cả khối phải quay đầu
            }

            /* Ghi sổ kế toán ngay: Nợ 641/642 (theo loại) / Có 111|112, tách VAT đầu
             * vào sang 1331. Phiếu 'pending' (bóc tự động từ hộp thư, chờ duyệt)
             * KHÔNG ghi — chưa được xác nhận thì chưa phải nghiệp vụ. */
            if ((row.status ?? 'active') === 'active') {
                await postExpenseJournal(t, row as any, {
                    branchId: row.branchId || null,
                    userId: req.user?.userId || null,
                })
            }
            return row
        })

        cacheDel(`${req.user?.storeSchema || 'default'}:expenses:*`).catch(() => {})
        res.status(201).json({ success: true, data: expense })
        emitEntityEvent(prisma, 'expense.created', expensePayload(expense), req.user?.storeSchema).catch(() => { })
    } catch (err) {
        console.error('Create expense error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// PUT /api/expenses/:id
router.put('/:id', authMiddleware, requireRole('admin', 'manager'), validate(UpdateExpenseSchema), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const branchId = getBranchId(req)
        const expId = String(req.params.id)
        const { description, amount, category, paidBy, recurring, date, bankAccountId } = req.body
        const existing = await prisma.expense.findUnique({ where: { id: expId } })
        if (!existing) return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu chi' })
        if (!canAccessBranch(req, existing.branchId)) return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu chi' })
        const expense = await prisma.expense.update({
            where: { id: expId },
            data: {
                ...(description !== undefined && { description }),
                ...(amount !== undefined && { amount: Number(amount) }),
                ...(category !== undefined && { category }),
                ...(paidBy !== undefined && { paidBy }),
                ...(recurring !== undefined && { recurring }),
                ...(date !== undefined && { date: new Date(date) }),
                ...(bankAccountId !== undefined && { bankAccountId: bankAccountId || null }),
            },
        })
        cacheDel(`${req.user?.storeSchema || 'default'}:expenses:*`).catch(() => {})
        res.json({ success: true, data: expense })
    } catch (err) {
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// POST /api/expenses/:id/cancel — soft-cancel with reason (reverses bank mirror)
router.post('/:id/cancel', authMiddleware, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const { reason } = req.body

        const existing = await prisma.expense.findUnique({ where: { id } })
        if (!existing) return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu chi' })
        if (!canAccessBranch(req, existing.branchId)) return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu chi' })
        if (existing.status === 'cancelled') return res.status(400).json({ success: false, error: 'Phiếu chi đã bị hủy trước đó' })

        /* Huỷ phiếu + BÚT TOÁN ĐẢO + dòng ngân hàng hoàn lại: cùng một khối. Bản cũ đảo sổ bằng
         * `reverseJournalRefs(...).catch(() => {})` — catch RỖNG: phiếu thành 'cancelled' mà sổ
         * vẫn giữ nguyên khoản chi, không ai biết (20/08/2026). */
        const expense = await prisma.$transaction(async (t: any) => {
            const row = await t.expense.update({
                where: { id },
                data: {
                    status: 'cancelled',
                    cancelledAt: new Date(),
                    cancelReason: reason?.trim() || null,
                },
            })

            // Đảo dòng ngân hàng nếu phiếu chi trả từ tài khoản ngân hàng
            if (existing.bankAccountId) {
                await t.bankTransaction.create({
                    data: {
                        bankAccountId: existing.bankAccountId,
                        // Huỷ phiếu chi = tiền quay lại ⇒ 'credit' (xem ghi chú ở cashReceipts.ts).
                        type: 'credit',
                        amount: existing.amount,
                        description: `Hủy phiếu chi: ${existing.description}`,
                        reference: `EXP-CANCEL-${existing.id}`,
                        date: new Date(),
                    },
                })
            }

            /* Hủy phiếu chi thì phải ghi BÚT TOÁN ĐẢO, không xóa bút toán cũ — sổ kế
             * toán sửa bằng bút toán đảo mới giữ được dấu vết kiểm toán. */
            await reverseJournalRefs(t, refsOfExpense(existing.id), {
                branchId: existing.branchId || null, userId: req.user?.userId || null,
            })
            return row
        })

        cacheDel(`${req.user?.storeSchema || 'default'}:expenses:*`).catch(() => {})
        res.json({ success: true, data: expense })
        emitEntityEvent(prisma, 'expense.cancelled', expensePayload(expense), req.user?.storeSchema).catch(() => { })
    } catch (err) {
        console.error('Cancel expense error:', err)
        res.status(500).json({ success: false, error: 'Lỗi khi hủy phiếu chi' })
    }
})

// POST /api/expenses/:id/approve — duyệt phiếu CHỜ (quét từ hộp thư tạo ra
// status 'pending', chưa tính vào thống kê). Duyệt xong mới thành 'active'.
router.post('/:id/approve', authMiddleware, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const existing = await prisma.expense.findUnique({ where: { id } })
        if (!existing) return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu chi' })
        if (!canAccessBranch(req, existing.branchId)) return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu chi' })
        if (existing.status !== 'pending') return res.status(400).json({ success: false, error: 'Phiếu không ở trạng thái chờ duyệt' })

        /* Duyệt = xác nhận nghiệp vụ ⇒ GHI SỔ NGAY, cùng một khối (08/12/2026). Bản cũ chỉ đổi trạng thái:
         * phiếu chi bóc từ hộp thư duyệt xong hiện ở thống kê nhưng sổ kế toán KHÔNG có Nợ 64x / Có 111|112
         * cho tới khi ai đó bấm «Ghi bù» ở Đối chiếu sổ. VAT khấu trừ theo loại hình như đường Ghi bù
         * (HKD/cá nhân ⇒ không tách 1331). Kỳ đã khoá sổ ⇒ PERIOD_LOCKED, phiếu vẫn CHỜ. Đổi trạng thái kiểu
         * so-rồi-đổi: hai lần bấm cùng lúc chỉ một lần qua (ghi() cũng chặn trùng mã EXP-<id>). */
        const loaiHinh = (await prisma.storeSettings.findFirst({ select: { businessType: true } }).catch(() => null))?.businessType || 'company'
        const expense = await prisma.$transaction(async (t: any) => {
            const doi = await t.expense.updateMany({ where: { id, status: 'pending' }, data: { status: 'active' } })
            if (!doi.count) throw Object.assign(new Error('Phiếu không ở trạng thái chờ duyệt'), { status: 400 })
            const row = await t.expense.findUnique({ where: { id } })
            await postExpenseJournal(t, row as any, {
                branchId: row.branchId || null,
                userId: req.user?.userId || null,
                vatKhauTru: !(loaiHinh === 'household' || loaiHinh === 'individual'),
            })
            return row
        })
        cacheDel(`${req.user?.storeSchema || 'default'}:expenses:*`).catch(() => {})
        res.json({ success: true, data: expense })
        emitEntityEvent(prisma, 'expense.approved', expensePayload(expense), req.user?.storeSchema).catch(() => { })
    } catch (err: any) {
        if (err?.code === 'PERIOD_LOCKED') return res.status(423).json({ success: false, error: err.message, code: 'PERIOD_LOCKED' })
        if (err?.status === 400) return res.status(400).json({ success: false, error: err.message })
        console.error('Approve expense error:', err)
        res.status(500).json({ success: false, error: 'Lỗi khi duyệt phiếu chi' })
    }
})

// DELETE /api/expenses/:id
router.delete('/:id', authMiddleware, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const id = String(req.params.id)
        const existing = await prisma.expense.findUnique({ where: { id } })
        if (!existing) return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu chi' })
        if (!canAccessBranch(req, existing.branchId)) return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu chi' })
        /* XOÁ CỨNG chỉ cho phiếu CHƯA vào sổ (02/12/2026). Bản cũ xoá mọi phiếu: phiếu hiệu lực đã có bút toán
         * Nợ 64x/331 / Có 111|112 (+ dòng ngân hàng) ⇒ xoá xong sổ kế toán vẫn giữ khoản chi mà không còn chứng từ.
         * Phiếu hiệu lực phải «Huỷ phiếu» (POST /:id/cancel đảo bút toán + dòng ngân hàng, giữ dấu vết).
         * Phiếu sổ quỹ KiotViet: bảng nối của đồng bộ vẫn giữ mã ⇒ xoá ở Kengi thì lần đồng bộ sau KHÔNG kéo lại. */
        if ((existing.status ?? 'active') === 'active') {
            return res.status(409).json({ success: false, error: 'Phiếu chi đang có hiệu lực (đã ghi sổ kế toán) — bấm «Huỷ phiếu» để đảo bút toán thay vì xoá.' })
        }
        if (/^KV\|/.test(String((existing as any).sourceRef || ''))) {
            return res.status(409).json({ success: false, error: 'Phiếu chi đồng bộ từ sổ quỹ KiotViet — xoá ở Kengi thì không kéo lại được nữa. Muốn bỏ khỏi Dòng Tiền thì bấm «Huỷ phiếu».' })
        }
        await prisma.expense.delete({ where: { id } })
        cacheDel(`${req.user?.storeSchema || 'default'}:expenses:*`).catch(() => {})
        res.json({ success: true })
    } catch (err) {
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

export default router
