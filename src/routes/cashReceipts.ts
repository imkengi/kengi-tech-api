import { Router, Response } from 'express'
import { authMiddleware, AuthRequest, getBranchFilter, getBranchId, canAccessBranch } from '../middleware/auth'
import { requireRole } from '../middleware/roleMiddleware'
import { enforcePeriodLock } from '../lib/periodLock'
import { emitEntityEvent } from '../lib/webhookDispatch'
import { docPhieuThuRiengKV } from '../lib/phieuThuKiotViet'
import { mocNgayLoc } from '../lib/vnTime'
import { coBangTraNcc } from '../lib/traHangNcc'
import { thuNoKhach, loiThuNoChoHttp, huyPhieuThu, revertDebtCollection, phieuThuGon as receiptPayload } from '../lib/thuNoKhach'

const router = Router()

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

/** Phiếu thu do phiếu trả hàng NCC sinh ra: sửa/xoá riêng ở sổ quỹ thì phiếu trả vẫn ghi «NCC đã hoàn» ⇒ chỉ đi qua phiếu trả. */
async function chanPhieuThuTraNcc(prisma: any, id: string): Promise<string | null> {
    if (!(await coBangTraNcc(prisma))) return null
    const p = await prisma.supplierReturn.findFirst({ where: { cashReceiptId: id, status: 'completed' }, select: { code: true } })
    return p ? `Phiếu thu này do phiếu trả hàng nhà cung cấp ${p.code} lập ra — vào Cung Ứng → Trả Hàng Nhập, huỷ phiếu ${p.code} rồi lập lại cho đúng.` : null
}

// Huỷ phiếu thu / hoàn phần trừ nợ: lib/thuNoKhach.ts (huyPhieuThu, revertDebtCollection) — dùng chung với sổ nợ khách và trang Công Nợ

// POST /api/cash-receipts — create
router.post('/', authMiddleware, requireRole('admin', 'manager'), enforcePeriodLock('date'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const {
            description, amount, category, date,
            receivedVia, bankAccountId, customerId, customerName, reference,
        } = req.body

        /* «Thu nợ» KHÔNG có khách (10/12/2026, soát vận hành A3): hộp Thêm phiếu thu ở Dòng Tiền mặc định loại này mà chỉ
         * gửi TÊN khách gõ tay ⇒ phiếu thu vào Sổ quỹ nhưng nợ khách KHÔNG giảm (thuNoKhach chỉ chạy khi có customerId) ⇒
         * thu lại ở trang Đối tác là tiền vào sổ hai lần. Từ chối ngay, nói rõ đường đúng — không lặng lẽ đổi sang «Thu khác». */
        if (category === 'debt_collection' && !customerId) {
            return res.status(400).json({
                success: false, code: 'THU_NO_CAN_KHACH',
                error: 'Phiếu «Thu nợ» phải chọn khách hàng trong danh sách để trừ nợ của khách. Thu khoản khác thì chọn loại «Thu khác».',
            })
        }
        if (!description?.trim()) return res.status(400).json({ success: false, error: 'Mô tả không được để trống' })
        if (!amount || Number(amount) <= 0) return res.status(400).json({ success: false, error: 'Số tiền phải lớn hơn 0' })
        // Ngày sai khuôn: trước đây rơi xuống lỗi 500 lúc ghi — nói thẳng ở đây
        if (date && isNaN(new Date(date).getTime())) return res.status(400).json({ success: false, error: 'Ngày phiếu thu không hợp lệ' })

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

        /* Phiếu thu NỢ KHÁCH (debt_collection + customerId) ⇒ lib/thuNoKhach: phiếu + trừ nợ có điều kiện + dòng sổ nợ + bút toán
         * trong MỘT giao dịch; chặn khách nợ theo KiotViet (409), thu quá nợ (400), ngày sau hôm nay (400). Cùng một hàm với
         * trang Công Nợ, app Android, máy bán hàng và MCP (04/12/2026) — hàm tự soi gương ngân hàng và phát webhook. */
        if (receiptData.category === 'debt_collection' && customerId) {
            try {
                const kq = await thuNoKhach(prisma, {
                    customerId: String(customerId),
                    soTien: Number(amount),
                    ngay: receiptData.date,
                    receivedVia: receiptData.receivedVia,
                    bankAccountId: receiptData.bankAccountId,
                    moTa: receiptData.description,
                    reference: receiptData.reference,
                    customerName: receiptData.customerName,
                    branchId: receiptData.branchId,
                    userId: req.user?.userId ?? null,
                    storeSchema: req.user?.storeSchema ?? null,
                })
                return res.status(201).json({ success: true, data: kq.phieuThu, noConLai: kq.noConLai })
            } catch (e) {
                const loi = loiThuNoChoHttp(e)
                if (loi) return res.status(loi.status).json({ success: false, error: loi.error, ...(loi.code ? { code: loi.code } : {}) })
                throw e
            }
        }

        const receipt = await prisma.cashReceipt.create({ data: receiptData })

        // Mirror to BankTransaction when paid via bank account
        if (bankAccountId) {
            await prisma.bankTransaction.create({
                data: {
                    bankAccountId,
                    /* 'deposit' hôm nay CHẠY ĐÚNG nhưng chỉ nhờ may: `signed()` mặc định mọi type
                     * khác 'debit' là tiền vào. Dùng đúng từ vựng của module ('credit') để nếu mai
                     * kia ai đổi mặc định thì không lật hướng trong im lặng (20/08/2026). */
                    type: 'credit',
                    amount: receiptData.amount,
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

        const chan = await chanPhieuThuTraNcc(prisma, id)
        if (chan) return res.status(409).json({ success: false, code: 'PHIEU_TRA_NCC', error: chan })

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
        const chan = await chanPhieuThuTraNcc(prisma, id)
        if (chan) return res.status(409).json({ success: false, code: 'PHIEU_TRA_NCC', error: chan })

        const receipt = await huyPhieuThu(prisma, existing, reason)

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

        const chan = await chanPhieuThuTraNcc(prisma, id)
        if (chan) return res.status(409).json({ success: false, code: 'PHIEU_TRA_NCC', error: chan })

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
