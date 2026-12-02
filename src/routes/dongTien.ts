import { Router, Response } from 'express'
import { authMiddleware, AuthRequest, getBranchFilter } from '../middleware/auth'
import { requirePermission } from '../middleware/permissionMiddleware'
import { docDongTien, LoiKy } from '../lib/dongTien'

const router = Router()

/**
 * GET /api/cash-flow?tu=YYYY-MM-DD&den=YYYY-MM-DD — trang Dòng Tiền (02/12/2026).
 *
 * Kỳ theo NGÀY VIỆT NAM, gồm cả hai đầu, tối đa 366 ngày. CHỈ ĐỌC. Trả từng khoản thu/chi (mỗi khoản đúng
 * một nhóm) + tổng theo nhóm, theo cách trả, theo ngày, và những gì KHÔNG tính kèm lý do — quy tắc ở
 * lib/dongTien.ts. Người bị khoá trong một chi nhánh chỉ thấy chứng từ của chi nhánh đó.
 */
router.get('/', authMiddleware, requirePermission('cashflow.view'), async (req: AuthRequest, res: Response) => {
    const tu = String(req.query.tu || '').trim()
    const den = String(req.query.den || '').trim()
    try {
        const loc = getBranchFilter(req) as { branchId?: string }
        const data = await docDongTien(req.storePrisma as any, { tu, den, branchId: loc.branchId || null })
        res.json({ success: true, data })
    } catch (e: any) {
        if (e instanceof LoiKy) return res.status(400).json({ success: false, error: e.message })
        console.error('[DongTien] GET /cash-flow:', e?.message || e)
        res.status(500).json({ success: false, error: 'Lỗi khi đọc dòng tiền' })
    }
})

export default router
