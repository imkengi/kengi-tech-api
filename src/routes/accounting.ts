// ─────────────────────────────────────────────────────────────────────────────
//  Accounting period operations — /api/accounting
//
//    POST /api/accounting/lock-period      khoa so (freeze a period)
//    POST /api/accounting/unlock-period    bo khoa so (admin only)
//    GET  /api/accounting/lock-status      current lock date
//    GET  /api/accounting/close-period/preview   preview closing entries
//    POST /api/accounting/close-period     ket chuyen cuoi ky -> 911 -> 421 + VAT offset
//    GET  /api/accounting/carry-forward/preview  preview opening balances
//    POST /api/accounting/carry-forward    chuyen so du dau nam moi
// ─────────────────────────────────────────────────────────────────────────────

import { Router, Response } from 'express'
import { authMiddleware, AuthRequest, getBranchId } from '../middleware/auth'
import { requireRole } from '../middleware/roleMiddleware'
import { requirePermission } from '../middleware/permissionMiddleware'
import { errMsg } from '../lib/errorResponse'
import { getCurrentLock } from '../lib/periodLock'
import { accountName, classifyAccount } from '../lib/chartOfAccounts'
import { kyKetChuyen, duKienKetChuyen, ghiKetChuyen } from '../lib/ketChuyen'

const router = Router()

// ─── Helpers ─────────────────────────────────────────────────────────────────

const pad2 = (n: number) => String(n).padStart(2, '0')

/** Hai bản xem trước dưới đây là sổ cái (giá vốn, lãi, số dư cả cửa hàng) ⇒ cùng quyền với mọi trang sổ khác (29/12/2026). */
const XEM_SO = requirePermission('tax.view')

// ─── Period Lock ─────────────────────────────────────────────────────────────

// GET /api/accounting/lock-status
router.get('/lock-status', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const branchId = getBranchId(req) || null
        const lock = await getCurrentLock(prisma, branchId)
        res.json({
            success: true,
            data: {
                locked: !!lock,
                lockDate: lock?.lockDate ?? null,
                periodType: lock?.periodType ?? null,
                lockedBy: lock?.lockedByName ?? lock?.lockedBy ?? null,
                lockedAt: lock?.lockedAt ?? null,
                note: lock?.note ?? null,
            },
        })
    } catch (err: any) {
        console.error('GET /accounting/lock-status error:', err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// POST /api/accounting/lock-period  { lockDate?, year?, month?, quarter?, periodType?, note? }
router.post('/lock-period', authMiddleware, requireRole('admin', 'manager', 'superadmin'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const body = req.body || {}
        let lockDate: string | null = body.lockDate ? String(body.lockDate).slice(0, 10) : null
        let periodType = body.periodType ? String(body.periodType) : 'custom'

        // Derive lockDate (= last day of period) from year/month/quarter when not given explicitly.
        if (!lockDate && body.year) {
            lockDate = kyKetChuyen(Number(body.year), body.month ? Number(body.month) : undefined, body.quarter ? Number(body.quarter) : undefined).den
            periodType = body.month ? 'month' : body.quarter ? 'quarter' : 'year'
        }
        if (!lockDate || !/^\d{4}-\d{2}-\d{2}$/.test(lockDate)) {
            return res.status(400).json({ success: false, error: 'lockDate (YYYY-MM-DD) hoặc year[+month|quarter] là bắt buộc' })
        }

        const branchId = getBranchId(req) || null

        // Reject locking to a date earlier than the current active lock (locks only move forward).
        const current = await getCurrentLock(prisma, branchId)
        if (current && lockDate < current.lockDate) {
            return res.status(400).json({
                success: false,
                error: `Kỳ đã khóa đến ${current.lockDate}. Không thể khóa lùi về ${lockDate}. Hãy bỏ khóa trước.`,
            })
        }

        // Deactivate any previous active locks for this scope, then create the new one.
        await prisma.periodLock.updateMany({
            where: { isActive: true, ...(branchId ? { branchId } : {}) },
            data: { isActive: false, unlockedAt: new Date(), unlockedBy: req.user?.userId || null, unlockReason: 'Thay bằng mốc khóa mới' },
        }).catch(() => { })

        const lock = await prisma.periodLock.create({
            data: {
                lockDate, periodType,
                note: body.note ? String(body.note) : null,
                isActive: true,
                lockedBy: req.user?.userId || null,
                lockedByName: (req.user as any)?.email || null,
                branchId,
            },
        })
        res.status(201).json({ success: true, data: lock })
    } catch (err: any) {
        console.error('POST /accounting/lock-period error:', err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// POST /api/accounting/unlock-period — owner/admin only
router.post('/unlock-period', authMiddleware, requireRole('owner', 'admin', 'superadmin'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const branchId = getBranchId(req) || null
        const current = await getCurrentLock(prisma, branchId)
        if (!current) {
            return res.status(400).json({ success: false, error: 'Không có kỳ nào đang khóa' })
        }
        const result = await prisma.periodLock.updateMany({
            where: { isActive: true, ...(branchId ? { OR: [{ branchId }, { branchId: null }] } : {}) },
            data: {
                isActive: false,
                unlockedAt: new Date(),
                unlockedBy: req.user?.userId || null,
                unlockReason: req.body?.reason ? String(req.body.reason) : 'Bỏ khóa sổ',
            },
        })
        res.json({ success: true, data: { unlocked: result.count, previousLockDate: current.lockDate } })
    } catch (err: any) {
        console.error('POST /accounting/unlock-period error:', err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// ─── Period-End Closing ──────────────────────────────────────────────────────
// Lập bút và ghi bút ở lib/ketChuyen, CHUNG với Thuế › Kết Chuyển. Màn này kèm bút khấu trừ thuế GTGT (Nợ 3331 / Có 133).

const kyTuYeuCau = (q: any) => kyKetChuyen(Number(q?.year) || new Date().getFullYear(), q?.month ? Number(q.month) : undefined, q?.quarter ? Number(q.quarter) : undefined)

// GET /api/accounting/close-period/preview?year=&month=&quarter= — xem trước, không ghi gì. `chan` = lý do kỳ này không kết chuyển được
router.get('/close-period/preview', authMiddleware, XEM_SO, async (req: AuthRequest, res: Response) => {
    try {
        const ky = kyTuYeuCau(req.query)
        const { plan, chan } = await duKienKetChuyen(req.storePrisma!, ky, { buVat: true })
        const tong = plan.reduce((s, b) => s + b.amount, 0)
        res.json({ success: true, data: { plan, periodLabel: ky.nhan, totalDebit: tong, totalCredit: tong, chan } })
    } catch (err: any) {
        console.error('GET /accounting/close-period/preview error:', err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// POST /api/accounting/close-period?year=&month=&quarter= (nhận cả trong body)
router.post('/close-period', authMiddleware, requireRole('admin', 'manager', 'superadmin'), async (req: AuthRequest, res: Response) => {
    try {
        const ky = kyTuYeuCau({ ...req.body, ...req.query })
        const kq = await ghiKetChuyen(req.storePrisma!, ky, { buVat: true, branchId: getBranchId(req) || null, userId: req.user?.userId || null })
        if (!kq.ok) return res.status(kq.ma).json({ success: false, error: kq.loi })
        res.status(201).json({ success: true, data: kq.data })
    } catch (err: any) {
        console.error('POST /accounting/close-period error:', err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// ─── Year-End Carry Forward ──────────────────────────────────────────────────

// Compute closing balances per account up to `${year}-12-31`, keeping only
// balance-sheet accounts (asset/liability/equity) — P&L accounts net to zero
// after closing and are never carried forward.
export async function computeOpeningBalances(prisma: any, year: number) {
    const entries = await prisma.journalEntry.findMany({
        where: { date: { lte: `${year}-12-31` } },
        select: { debitAccount: true, debitAccountName: true, creditAccount: true, creditAccountName: true, amount: true },
    })
    const acc: Record<string, { debit: number; credit: number; name: string }> = {}
    for (const e of entries) {
        if (!acc[e.debitAccount]) acc[e.debitAccount] = { debit: 0, credit: 0, name: e.debitAccountName || accountName(e.debitAccount) }
        if (!acc[e.creditAccount]) acc[e.creditAccount] = { debit: 0, credit: 0, name: e.creditAccountName || accountName(e.creditAccount) }
        acc[e.debitAccount].debit += e.amount
        acc[e.creditAccount].credit += e.amount
    }
    const carry: { code: string; name: string; balance: number; debit: number; credit: number }[] = []
    for (const [code, b] of Object.entries(acc)) {
        const cls = classifyAccount(code)
        if (cls !== 'asset' && cls !== 'liability' && cls !== 'equity') continue // skip P&L
        const balance = b.debit - b.credit // >0 = debit balance, <0 = credit balance
        if (Math.abs(balance) < 1) continue
        carry.push({ code, name: b.name, balance, debit: Math.max(balance, 0), credit: Math.max(-balance, 0) })
    }
    carry.sort((a, b) => a.code.localeCompare(b.code))
    return carry
}

// GET /api/accounting/carry-forward/preview?year=2025
router.get('/carry-forward/preview', authMiddleware, XEM_SO, async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const fromYear = Number(req.query.year) || (new Date().getFullYear() - 1)
        const toYear = fromYear + 1
        const carry = await computeOpeningBalances(prisma, fromYear)
        const totalDebit = carry.reduce((s, c) => s + c.debit, 0)
        const totalCredit = carry.reduce((s, c) => s + c.credit, 0)
        res.json({
            success: true,
            data: { fromYear, toYear, openingDate: `${toYear}-01-01`, accounts: carry, totalDebit, totalCredit, isBalanced: Math.abs(totalDebit - totalCredit) < 1 },
        })
    } catch (err: any) {
        console.error('GET /accounting/carry-forward/preview error:', err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// POST /api/accounting/carry-forward  { year } — create opening balances for year+1
// One balanced opening journal entry per account, dated Jan 1 of the new year,
// posted against TK911-equivalent opening-balance technique: we use a paired
// "số dư đầu kỳ" entry (Nợ TK / Có 4211 for debit balances; Nợ 4211 / Có TK for
// credit balances) so the new year's books open in balance.
router.post('/carry-forward', authMiddleware, requireRole('admin', 'manager', 'superadmin'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const fromYear = Number(req.query.year ?? req.body?.year) || (new Date().getFullYear() - 1)
        const toYear = fromYear + 1
        const openingDate = `${toYear}-01-01`
        const openingRef = `OPENING-${toYear}`

        /* SỔ KENGI LÀ SỔ LIÊN TỤC (03/12/2026): mọi báo cáo (bảng cân đối, sổ cái, cân đối phát sinh) tính số dư
         * bằng cách cộng MỌI bút toán từ đầu tới ngày xem — số dư cuối năm nay TỰ LÀ số dư đầu năm sau. Ghi thêm
         * bút toán OPENING-<năm> (Nợ TK / Có 4211 theo số dư luỹ kế) là cộng số dư đó LẦN HAI: tiền, hàng, công nợ
         * trên bảng cân đối nhân đôi, 4211 lệch theo, và năm sau chuyển tiếp lại nhân tiếp. Chặn ở máy chủ; xem số
         * dư chuyển sang năm mới ở GET /carry-forward/preview (chỉ đọc). Số dư đầu kỳ khi MỚI bắt đầu dùng sổ thì
         * nhập qua phần số dư ban đầu, không qua nút này. Sổ đã bị cắt phần đầu (thật sự không liên tục) mới gửi
         * `xacNhanSoKhongLienTuc: true` — không màn hình nào gửi cờ này. */
        if (req.body?.xacNhanSoKhongLienTuc !== true) {
            return res.status(409).json({
                success: false, code: 'SO_LIEN_TUC',
                error: `Không cần chuyển số dư sang năm ${toYear}: sổ trên Kengi chạy liên tục, số dư cuối năm ${fromYear} tự động là số dư đầu năm ${toYear} trong mọi báo cáo. Ghi bút toán chuyển số dư sẽ làm số dư bị tính hai lần.`,
            })
        }

        // Idempotency: refuse if opening entries for the new year already exist.
        const existing = await prisma.journalEntry.findFirst({
            where: { referenceType: 'opening', reference: { startsWith: openingRef } },
            select: { id: true },
        })
        if (existing) {
            return res.status(409).json({ success: false, error: `Đã có số dư đầu kỳ năm ${toYear}. Xóa các bút toán đầu kỳ cũ trước khi tạo lại.` })
        }

        const carry = await computeOpeningBalances(prisma, fromYear)
        if (carry.length === 0) {
            return res.status(400).json({ success: false, error: `Không có số dư nào để chuyển sang năm ${toYear}` })
        }

        const branchId = getBranchId(req) || null
        const userId = req.user?.userId || null
        const OPENING_COUNTER = '4211' // LNST chua phan phoi nam truoc — opening-balance balancing account

        const created: any[] = []
        let i = 0
        for (const c of carry) {
            if (c.code === OPENING_COUNTER) continue // avoid self-referential opening entry
            i++
            const isDebitBalance = c.balance > 0
            const data = isDebitBalance
                ? { debitAccount: c.code, debitAccountName: c.name, creditAccount: OPENING_COUNTER, creditAccountName: accountName(OPENING_COUNTER) }
                : { debitAccount: OPENING_COUNTER, debitAccountName: accountName(OPENING_COUNTER), creditAccount: c.code, creditAccountName: c.name }
            try {
                const entry = await prisma.journalEntry.create({
                    data: {
                        date: openingDate,
                        description: `Số dư đầu kỳ ${toYear} - ${c.code} ${c.name}`,
                        ...data,
                        amount: Math.abs(c.balance),
                        reference: `${openingRef}-${pad2(i)}`,
                        referenceType: 'opening', branchId, createdBy: userId,
                    },
                })
                created.push(entry)
            } catch (e) {
                console.error('Failed to create opening entry', c, e)
            }
        }

        res.status(201).json({
            success: true,
            data: { fromYear, toYear, openingDate, totalCreated: created.length, created },
        })
    } catch (err: any) {
        console.error('POST /accounting/carry-forward error:', err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

export default router
