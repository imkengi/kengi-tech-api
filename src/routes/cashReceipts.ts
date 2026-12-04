import { Router, Response } from 'express'
import { authMiddleware, AuthRequest, getBranchFilter, getBranchId, canAccessBranch } from '../middleware/auth'
import { requireRole } from '../middleware/roleMiddleware'
import { enforcePeriodLock } from '../lib/periodLock'
import { postDebtCollectionJournal, reverseJournalByReference } from '../lib/autoJournal'
import { emitEntityEvent } from '../lib/webhookDispatch'
import { docPhieuThuRiengKV } from '../lib/phieuThuKiotViet'
import { mocNgayLoc, ngayVN } from '../lib/vnTime'
import { noTheoKiotViet, LOI_THU_NO_KIOTVIET } from '../lib/noKhachKiotViet'

const router = Router()

/** Thu nợ: lúc ghi thấy nợ đã đổi (vừa thu ở máy khác / đồng bộ chen giữa) ⇒ huỷ cả giao dịch, không phiếu nào được tạo */
class NoVuaDoi extends Error {}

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

/** Huỷ MỘT phiếu thu: đổi trạng thái, hoàn phần trừ nợ (kèm đảo bút toán COLLECT-CR) và đảo giao dịch ngân hàng
 *  đã soi gương. Dùng chung cho POST /cash-receipts/:id/cancel và nút «Huỷ phiếu thu» trong sổ nợ của khách
 *  (customers.ts /:id/cancel-receipt) — trước 04/12/2026 nút ở sổ nợ chỉ xoá dòng sổ: nợ về lại nhưng phiếu thu
 *  vẫn «hiệu lực» trong Sổ quỹ/Dòng tiền và bút toán thu nợ vẫn nằm trên sổ cái. */
export async function huyPhieuThu(prisma: any, existing: any, reason?: unknown): Promise<any> {
    const receipt = await prisma.cashReceipt.update({
        where: { id: existing.id },
        data: {
            status: 'cancelled',
            cancelledAt: new Date(),
            cancelReason: typeof reason === 'string' && reason.trim() ? reason.trim() : null,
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
    return receipt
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

        // Phiếu thu nợ khách hàng: phải giảm Customer.debt + ghi sổ DebtEntry cùng
        // transaction với phiếu — nếu không, màn hình công nợ không thấy tiền thu.
        let receipt: any
        let noConLai: number | undefined
        if (receiptData.category === 'debt_collection' && customerId) {
            const customer = await prisma.customer.findUnique({ where: { id: String(customerId) } })
            if (!customer) return res.status(404).json({ success: false, error: 'Không tìm thấy khách hàng' })

            /* SIẾT 04/12/2026 — trang «Đối tác» thu nợ qua đây để tiền vào Sổ quỹ/Dòng tiền như mọi phiếu thu.
             * Trước đó không giao diện nào gửi customerId nên nhánh này chưa chạy từ web.
             *  - Khách lấy nợ từ KiotViet ⇒ 409 (lib/noKhachKiotViet): thu ở đây bị đồng bộ ghi đè, tiền dễ tính hai lần.
             *  - Thu QUÁ nợ ⇒ 400. Bản cũ trừ nợ tối đa bằng số nợ mà phiếu vẫn ghi đủ tiền ⇒ phần dư thành tiền vào
             *    không gắn với ai (không thành tiền khách trả trước).
             *  - Trừ nợ CÓ ĐIỀU KIỆN ngay trong giao dịch (nợ còn ≥ số thu), vẫn là phép trừ nguyên tử ở DB như bản
             *    20/08 — nhưng lệnh thua (hai máy cùng thu / đồng bộ chen giữa) nay bị TỪ CHỐI cả phiếu (409),
             *    thay vì vẫn ghi phiếu đủ tiền mà chỉ trừ được một phần nợ.
             *  - Bút toán mang NGÀY PHIẾU theo giờ VN (bản cũ: ngày UTC của lúc bấm — 0–7h sáng rơi sang hôm qua). */
            if (await noTheoKiotViet(prisma, customer.id)) {
                return res.status(409).json({ success: false, error: LOI_THU_NO_KIOTVIET, code: 'NO_THEO_KIOTVIET' })
            }
            // Thu nợ ghi lùi được (ngày trước), không ghi trước ngày: nợ đã trừ từ bây giờ mà phiếu lại nằm ở ngày mai
            if (ngayVN(receiptData.date) > ngayVN(new Date())) {
                return res.status(400).json({ success: false, error: 'Ngày thu nợ không được sau hôm nay' })
            }
            const soThu = Math.round(Number(amount))
            const noHienCo = Math.round(Number(customer.debt) || 0)
            if (soThu > noHienCo) {
                return res.status(400).json({
                    success: false,
                    error: noHienCo > 0
                        ? `Khách chỉ còn nợ ${noHienCo.toLocaleString('vi-VN')}đ — số thu không được lớn hơn số nợ`
                        : 'Khách không còn nợ — không cần lập phiếu thu nợ',
                })
            }
            receiptData.amount = soThu

            try {
                receipt = await prisma.$transaction(async (tx: any) => {
                    const tru = await tx.customer.updateMany({
                        where: { id: customer.id, debt: { gte: soThu - 0.5 } },
                        data: { debt: { decrement: soThu } },
                    })
                    if (tru.count !== 1) throw new NoVuaDoi()
                    const created = await tx.cashReceipt.create({ data: receiptData })
                    const sauTru = await tx.customer.findUnique({ where: { id: customer.id }, select: { debt: true } })
                    let con = Number(sauTru?.debt) || 0
                    if (con < 0) {   // nợ lẻ (99.999,6đ) thu tròn 100.000đ ⇒ âm vài hào — kẹp về 0
                        await tx.customer.update({ where: { id: customer.id }, data: { debt: 0 } })
                        con = 0
                    }
                    noConLai = con
                    await tx.debtEntry.create({
                        data: {
                            customerId: customer.id,
                            customerName: customer.name,
                            phone: customer.phone || null,
                            type: 'payment',
                            amount: soThu,
                            description: `Thu nợ - phiếu thu ${created.id}`,
                            balance: con,
                            // Cùng NGÀY PHIẾU: thu lùi ngày (khách trả hôm qua, hôm nay mới nhập) thì sổ nợ, sao kê công nợ
                            // (accountingReports lọc theo createdAt) và Sổ quỹ nói cùng một ngày
                            createdAt: receiptData.date,
                        },
                    })
                    // Bút toán giảm phải thu: Nợ 111/112 / Có 131
                    await postDebtCollectionJournal(tx, {
                        amount: soThu,
                        refKey: `COLLECT-CR-${created.id}`,
                        date: ngayVN(receiptData.date),
                        paymentType: bankAccountId ? 'bank' : 'cash',
                        customerName: customer.name,
                        receiptNumber: receiptData.reference,
                        branchId: receiptData.branchId,
                        userId: req.user?.userId ?? null,
                    })
                    return created
                })
            } catch (e) {
                if (e instanceof NoVuaDoi) {
                    return res.status(409).json({ success: false, error: 'Nợ của khách vừa thay đổi (có thể vừa thu ở máy khác) — tải lại để xem số nợ mới; chưa lập phiếu thu nào' })
                }
                throw e
            }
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
                    amount: receiptData.amount,
                    description: String(description).trim(),
                    reference: reference?.trim() || `CR-${receipt.id}`,
                    date: date ? new Date(date) : new Date(),
                },
            }).catch((e: any) => console.error('Bank transaction mirror failed:', e.message))
        }

        res.status(201).json({ success: true, data: receipt, ...(noConLai !== undefined ? { noConLai } : {}) })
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
