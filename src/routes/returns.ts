import { Router, Response } from 'express'
import { errorDetail } from '../lib/errorResponse'
import { moTaLoi } from '../lib/gomLoi'
import { authMiddleware, getBranchFilter, AuthRequest, getBranchId, canAccessBranch } from '../middleware/auth'
import { validate } from '../middleware/validate'
import { coQuyen, requirePermission } from '../middleware/permissionMiddleware'
import { cacheDel } from '../lib/cache'
import { publishEvent } from '../lib/pubsub'
import { emitEntityEvent, invoicePayload } from '../lib/webhookDispatch'
import { chungTuPhieuTra, hoaDonCuaDanhSach } from '../lib/chungTuPhieuTra'
import { huyPhieuTraBan, LoiHuyTra } from '../lib/huyPhieuTraBan'
import { DA_VAO_KHO_HU, moTaHu, nhapHangHuKhachTra } from '../lib/hangHuKhachTra'
import { CreateReturnSchema, UpdateReturnSchema } from '../schemas'
import { nextCode } from '../lib/codeGenerator'
import { adjustSellableStock, getOrCreateDefaultWarehouse, khoHuHong } from '../lib/warehouseHelper'
import { postReturnJournal, postReturnRestockCogs, refsOfReturn } from '../lib/autoJournalPurchase'
import { docDauHuy, lyDoChanPhieu, mocNgayVN, ngayVN, gioVN } from '../lib/nguonPhieu'
import {
    nguonThatCuaCacPhieuTra, dieuKienNguonTra, viecPhieuTra, lyDoKhoaPhieuTra, NHAN_NGUON_TRA, MOI_NHOM_TRA, nhomPhieuTra, laPhieuGiamGia,
    DAU_MA_GIAM_GIA, TRANG_THAI_CHO_XU_LY, conChoXuLy, daHoanChoKhach, dieuKienNhomTrangThai, type NguonPhieuTra,
} from '../lib/traHangPhieu'
import { xemGiaVon } from '../lib/anTruongTheoQuyen'

const router = Router()

/* ═══════════════════════════════════════════════════════════════════════════════
 *  TRANG TRẢ HÀNG — 02/12/2026
 *
 *  Phiếu trả đến từ bốn nơi (lib/traHangPhieu.ts › nguonPhieuTra). Chỉ phiếu NHẬP TAY (trả không có hoá đơn Kengi)
 *  còn Duyệt / Từ chối / Hoàn tiền / Nhập kho / Huỷ hàng / Xoá ở đây — phiếu Giao dịch/POS đã ghi xong lúc trả,
 *  phiếu KiotViet do KiotViet giữ, phiếu sàn do sàn + Bán hàng online xử lý. Bản trước cho bấm mọi nút trên mọi
 *  phiếu: «Hoàn tiền» phiếu sàn lập phiếu RF- âm (tiền ra giả, giảm doanh thu), «Nhập kho lại» phiếu KiotViet /
 *  sàn cộng kho hai lần, Xoá xoá cứng phiếu đã cộng kho, Duyệt / Từ chối báo thành công mà không đổi gì (lược
 *  đồ kiểm tra bỏ `status`).
 *  Phiếu GIẢM GIÁ sau bán (mã GG-, PUT /transactions/:id/giam-gia) nằm chung danh sách, lọc bằng nguon=giam_gia; các thẻ số chỉ đếm hàng trả.
 *  Trả hàng của một phiếu bán TRONG Kengi phải đi PUT /transactions/:id/return (tính tiền theo giá đã bán, VAT,
 *  trừ nợ, chặn trả quá) — POST /returns từ chối và chỉ đường.
 * ═══════════════════════════════════════════════════════════════════════════════ */

/** Phiếu trả + nguồn THẬT + chặn chéo chi nhánh. null ⇒ đã trả lời 404. */
async function docPhieuTra(req: AuthRequest, res: Response): Promise<{ r: any; nguon: NguonPhieuTra } | null> {
    const prisma = req.storePrisma! as any
    const r = await prisma.returnOrder.findUnique({ where: { id: String(req.params.id) }, include: { items: true } })
    // Phiếu không gắn chi nhánh là phiếu chung của cửa hàng — danh sách cho mọi chi nhánh thấy thì mở cũng được
    if (!r || (r.branchId != null && !canAccessBranch(req, r.branchId))) {
        res.status(404).json({ success: false, error: 'Không tìm thấy phiếu trả' })
        return null
    }
    const nguon = (await nguonThatCuaCacPhieuTra(prisma, [r])).get(r.id)!
    return { r, nguon }
}

/** Chặn việc trên phiếu KHÔNG phải nhập tay — trả true nếu đã trả lời 409. */
function chanNeuKhoa(res: Response, r: any, nguon: NguonPhieuTra): boolean {
    const khoa = lyDoKhoaPhieuTra(nguon, r.code)
    if (!khoa) return false
    res.status(409).json({ success: false, error: khoa, code: 'PHIEU_TRA_KHOA', nguon })
    return true
}

const kemNguon = (r: any, nguon: NguonPhieuTra) => ({
    ...r,
    loai: laPhieuGiamGia(r.code) ? 'giam_gia' : 'tra_hang',
    nguon,
    nhanNguon: NHAN_NGUON_TRA[nhomPhieuTra(r.code, nguon)],
    daHoan: daHoanChoKhach(r),
    viec: viecPhieuTra(r, nguon),
    lyDoKhoa: r.status === 'cancelled' ? null : lyDoKhoaPhieuTra(nguon, r.code),
    dauHuy: r.status === 'cancelled' ? docDauHuy(r.notes) : null,
})

/** Điều kiện lọc chung cho danh sách + thống kê (chi nhánh, nguồn, ngày VN, trạng thái, lý do, tìm). */
function dieuKienLocPhieuTra(req: AuthRequest, q: any, o: { macDinh30Ngay?: boolean } = {}): { AND: any[]; tu: Date | null; den: Date | null } {
    const AND: any[] = []
    // Phiếu sàn / KiotViet phần lớn không gắn chi nhánh (branchId null) — là phiếu chung của cửa hàng, vẫn cho thấy.
    // Bản trước lọc cứng branchId ⇒ thu ngân chi nhánh thấy thẻ thống kê 0 dù danh sách đầy phiếu.
    const bf = getBranchFilter(req)
    if (bf.branchId) AND.push({ OR: [{ branchId: bf.branchId }, { branchId: null }] })
    const nhom = dieuKienNhomTrangThai(q.nhom)
    if (nhom) AND.push(nhom)
    if (q.status && q.status !== 'all') AND.push({ status: { in: String(q.status).split(',').map((s: string) => s.trim()).filter(Boolean) } })
    if (q.reason && q.reason !== 'all') AND.push({ reason: String(q.reason) })
    const dkNguon = dieuKienNguonTra(q.nguon)
    if (dkNguon) AND.push(dkNguon)
    let tu = mocNgayVN(q.startDate ?? q.from)
    let den = mocNgayVN(q.endDate ?? q.to, true)
    if (!tu && !den && o.macDinh30Ngay && q.all !== '1') {
        const homNay = ngayVN(new Date())
        den = mocNgayVN(homNay, true)
        tu = new Date(den!.getTime() - 30 * 86400_000)
    }
    if (tu || den) AND.push({ createdAt: { ...(tu ? { gte: tu } : {}), ...(den ? { lt: den } : {}) } })
    const tim = String(q.search || '').trim()
    if (tim) {
        AND.push({
            OR: [
                { code: { contains: tim, mode: 'insensitive' } },
                { customerName: { contains: tim, mode: 'insensitive' } },
                { customerPhone: { contains: tim } },
                { originalInvoice: { contains: tim, mode: 'insensitive' } },
                { items: { some: { OR: [{ productName: { contains: tim, mode: 'insensitive' } }, { sku: { contains: tim, mode: 'insensitive' } }] } } },
            ],
        })
    }
    return { AND, tu, den }
}

/** ?nguon= có lọc mà nguồn THẬT của phiếu (gồm bảng nối KiotViet) không nằm trong đó ⇒ bỏ. */
function dungNguonLoc(q: any, r: any, n: NguonPhieuTra): boolean {
    const loc = nhomDangLoc(q)
    return !loc.length || loc.includes(nhomPhieuTra(r.code, n))
}
const nhomDangLoc = (q: any): string[] => String(q?.nguon || '').split(',').map((s: string) => s.trim()).filter((s: string) => (MOI_NHOM_TRA as string[]).includes(s))

// ═══════════════════════════════════════════════════════════════════════════════
//  GET /api/returns — ?nguon=quay,nhap_tay,kiotviet,san,giam_gia &nhom=cho|xong|tu_choi &status= &search= &startDate= &endDate= (ngày VN) &page &limit
//  &kemHoaDon=1 (chỉ khi có limit): mỗi phiếu kèm tình trạng hoá đơn của đơn gốc; `hoaDon` null = không đọc được
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/', authMiddleware, requirePermission('returns.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const q = req.query as any
        const { AND } = dieuKienLocPhieuTra(req, q)
        const where = AND.length ? { AND } : {}
        // Có limit ⇒ phân trang (trang mới); không có ⇒ trả hết như cũ (app cũ), chặn trần 5.000 phiếu kèm cờ
        const limit = q.limit ? Math.min(500, Math.max(1, Number(q.limit) || 50)) : null
        const page = Math.max(1, Number(q.page) || 1)
        const total = limit ? await prisma.returnOrder.count({ where }) : null
        const rows: any[] = await prisma.returnOrder.findMany({
            where,
            include: { items: true },
            orderBy: { createdAt: 'desc' },
            ...(limit ? { skip: (page - 1) * limit, take: limit } : { take: 5001 }),
        })
        const catBot = !limit && rows.length > 5000
        const nguonMap = await nguonThatCuaCacPhieuTra(prisma, catBot ? rows.slice(0, 5000) : rows)
        // Lọc nguồn bằng điều kiện CSDL không thấy bảng nối KiotViet — lọc lại theo nguồn THẬT
        const ds = (catBot ? rows.slice(0, 5000) : rows).filter(r => dungNguonLoc(q, r, nguonMap.get(r.id)!))
        const kemHoaDon = !!limit && q.kemHoaDon === '1'
        const hoaDon = kemHoaDon ? await hoaDonCuaDanhSach(prisma, ds).catch((e: any) => {
            console.error('[returns] không đọc được hoá đơn của danh sách phiếu trả:', moTaLoi(e))
            return null
        }) : null
        res.json({
            success: true,
            data: ds.map(r => ({ ...kemNguon(r, nguonMap.get(r.id)!), ...(kemHoaDon ? { hoaDon: hoaDon?.get(r.id) ?? null } : {}) })),
            ...(limit ? { pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil((total || 0) / limit)) } } : {}),
            ...(catBot ? { catBot: true } : {}),
        })
    } catch (err) {
        console.error('Get returns error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// GET /api/returns/:id/chung-tu — hoá đơn, tờ điều chỉnh, tiền hoàn, bút toán, thẻ kho, lô hàng hư nối với phiếu này (lib/chungTuPhieuTra)
router.get('/:id/chung-tu', authMiddleware, requirePermission('returns.view'), async (req: AuthRequest, res: Response) => {
    try {
        const doc = await docPhieuTra(req, res)
        if (!doc) return
        res.json({ success: true, data: await chungTuPhieuTra(req.storePrisma!, doc.r, doc.nguon, { butToan: await coQuyen(req, 'tax.view') }) })
    } catch (err) {
        console.error('Return documents error:', moTaLoi(err))
        res.status(500).json({ success: false, error: 'Không đọc được chứng từ của phiếu trả — thử tải lại trang' })
    }
})

// ═══════════════════════════════════════════════════════════════════════════════
//  GET /api/returns/stats — cùng bộ lọc với danh sách; mặc định 30 ngày gần nhất theo giờ VN (?all=1 ⇒ mọi lúc)
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/stats', authMiddleware, requirePermission('returns.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const q = req.query as any
        const { AND, tu, den } = dieuKienLocPhieuTra(req, q, { macDinh30Ngay: true })
        const where = AND.length ? { AND } : {}
        const rows: any[] = await prisma.returnOrder.findMany({
            where,
            select: { id: true, code: true, status: true, reason: true, refundMethod: true, totalRefund: true, refundAmount: true, createdAt: true, channelId: true, transactionId: true },
            take: 20001,
        })
        const catBot = rows.length > 20000
        const nguonMap = await nguonThatCuaCacPhieuTra(prisma, catBot ? rows.slice(0, 20000) : rows)
        const tatCa = (catBot ? rows.slice(0, 20000) : rows).filter(r => dungNguonLoc(q, r, nguonMap.get(r.id)!))
        // Thẻ số, lý do, biểu đồ nói về HÀNG TRẢ ⇒ phiếu giảm giá sau bán đếm riêng, trừ khi đang lọc đúng nhóm đó
        const ds = nhomDangLoc(q).join() === 'giam_gia' ? tatCa : tatCa.filter(r => !laPhieuGiamGia(r.code))

        const dem = (st: string) => ds.filter(r => r.status === st).length
        const cong = (loc: (r: any) => boolean, truong: 'totalRefund' | 'refundAmount' = 'totalRefund') =>
            Math.round(ds.filter(loc).reduce((s, r) => s + (Number(r[truong]) || 0), 0))
        const laSan = (r: any) => nguonMap.get(r.id) === 'san'
        const hieuLuc = (r: any) => r.status !== 'rejected' && r.status !== 'cancelled'

        const byReason: Record<string, { count: number; amount: number }> = {}
        const byMethod: Record<string, number> = {}
        const theoNguon: Record<string, { soPhieu: number; tien: number; choXuLy: number }> = {}
        for (const n of MOI_NHOM_TRA) theoNguon[n] = { soPhieu: 0, tien: 0, choXuLy: 0 }
        for (const r of tatCa) {
            const n = nhomPhieuTra(r.code, nguonMap.get(r.id)!)
            if (hieuLuc(r)) { theoNguon[n].soPhieu++; theoNguon[n].tien += Number(r.totalRefund) || 0 }
            if (conChoXuLy(r)) theoNguon[n].choXuLy++
        }
        for (const r of ds) {
            if (hieuLuc(r)) {
                const k = String(r.reason || 'other')
                byReason[k] = byReason[k] || { count: 0, amount: 0 }
                byReason[k].count++
                byReason[k].amount += Number(r.totalRefund) || 0
            }
            if (r.refundMethod) byMethod[r.refundMethod] = (byMethod[r.refundMethod] || 0) + 1
        }

        // Xu hướng theo NGÀY VN (≤ 62 ngày) hoặc theo THÁNG — bản cũ cắt ngày theo UTC: trả lúc 0h–7h sáng rơi sang hôm trước
        const tuNgay = tu ? ngayVN(tu) : (ds.length ? ngayVN(new Date(Math.min(...ds.map(r => new Date(r.createdAt).getTime())))) : ngayVN(new Date()))
        const denNgay = den ? ngayVN(new Date(den.getTime() - 1)) : ngayVN(new Date())
        const soNgay = Math.round((new Date(`${denNgay}T00:00:00Z`).getTime() - new Date(`${tuNgay}T00:00:00Z`).getTime()) / 86400_000) + 1
        const chiaTheo: 'ngay' | 'thang' = soNgay <= 62 ? 'ngay' : 'thang'
        const khoa = (d: Date) => chiaTheo === 'ngay' ? ngayVN(d) : ngayVN(d).slice(0, 7)
        const trendMap = new Map<string, { date: string; count: number; amount: number }>()
        if (chiaTheo === 'ngay') {
            for (let i = 0; i < soNgay; i++) {
                const d = new Date(new Date(`${tuNgay}T00:00:00Z`).getTime() + i * 86400_000).toISOString().slice(0, 10)
                trendMap.set(d, { date: d, count: 0, amount: 0 })
            }
        }
        for (const r of ds) {
            if (!hieuLuc(r)) continue
            const k = khoa(new Date(r.createdAt))
            const o = trendMap.get(k) || { date: k, count: 0, amount: 0 }
            o.count++
            o.amount += Number(r.totalRefund) || 0
            trendMap.set(k, o)
        }
        const trend = [...trendMap.values()].sort((a, b) => a.date.localeCompare(b.date)).map(t => ({ ...t, amount: Math.round(t.amount) }))

        res.json({
            success: true,
            data: {
                total: ds.length,
                pending: dem('pending'), approved: dem('approved'), processing: dem('processing'),
                refunded: dem('refunded'), rejected: dem('rejected'), exchanged: dem('exchanged'), completed: dem('completed'),
                // Giá trị hàng trả ĐÃ xử lý xong (gồm phiếu trả ở Giao dịch 'completed' — bản cũ bỏ sót)
                totalRefund: cong(daHoanChoKhach),
                // Tiền THẬT cửa hàng đã đưa lại khách (phần trừ nợ không tính); đơn online thì sàn hoàn, không qua quỹ cửa hàng
                tienChiRa: cong(r => daHoanChoKhach(r) && !laSan(r), 'refundAmount'),
                tienSanHoan: cong(r => daHoanChoKhach(r) && laSan(r)),
                pendingRefund: cong(conChoXuLy),
                choXuLy: ds.filter(conChoXuLy).length,
                byReason: Object.entries(byReason).map(([reason, v]) => ({ reason, count: v.count, amount: Math.round(v.amount) })).sort((a, b) => b.count - a.count),
                byMethod: Object.entries(byMethod).map(([method, count]) => ({ method, count })),
                theoNguon: MOI_NHOM_TRA.map(n => ({ nguon: n, nhan: NHAN_NGUON_TRA[n], ...theoNguon[n], tien: Math.round(theoNguon[n].tien) })),
                trend,
                chiaTheo,
                khoang: { tu: tu ? ngayVN(tu) : null, den: den ? ngayVN(new Date(den.getTime() - 1)) : null },
                ...(catBot ? { catBot: true } : {}),
            },
        })
    } catch (err) {
        console.error('Return stats error:', moTaLoi(err))
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ═══════════════════════════════════════════════════════════════════════════════
//  GET /api/returns/analytics
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/analytics', authMiddleware, requirePermission('returns.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { days = '30' } = req.query
        const since = new Date(Date.now() - Number(days) * 86400_000)

        const returns = await prisma.returnOrder.findMany({
            where: { createdAt: { gte: since }, status: { notIn: ['rejected', 'cancelled'] }, NOT: { code: { startsWith: DAU_MA_GIAM_GIA } } },
            include: { items: true },
        })

        // Return rate (vs total transactions) — phiếu bán còn hiệu lực
        const totalTx = await prisma.transaction.count({ where: { createdAt: { gte: since }, status: { notIn: ['voided'] } } })
        const returnRate = totalTx > 0 ? (returns.length / totalTx * 100) : 0

        // Top returned products
        const productMap: Record<string, { name: string; count: number; amount: number }> = {}
        returns.forEach(r => {
            r.items.forEach(item => {
                const key = item.productName
                if (!productMap[key]) productMap[key] = { name: key, count: 0, amount: 0 }
                productMap[key].count += item.quantity
                productMap[key].amount += item.quantity * item.unitPrice
            })
        })
        const topProducts = Object.values(productMap).sort((a, b) => b.count - a.count).slice(0, 10)

        // Avg processing time (pending → refunded)
        const processed = returns.filter(r => r.processedAt)
        const avgProcessingHours = processed.length > 0
            ? processed.reduce((s, r) => s + (r.processedAt!.getTime() - r.createdAt.getTime()) / 3600000, 0) / processed.length
            : 0

        // Restock rate
        const allItems = returns.flatMap(r => r.items)
        const restockedCount = allItems.filter(i => i.restocked).length
        const restockRate = allItems.length > 0 ? (restockedCount / allItems.length * 100) : 0

        res.json({
            success: true,
            data: {
                returnRate: Math.round(returnRate * 10) / 10,
                topProducts,
                avgProcessingHours: Math.round(avgProcessingHours * 10) / 10,
                restockRate: Math.round(restockRate * 10) / 10,
                totalReturns: returns.length,
                totalRefundAmount: returns.reduce((s, r) => s + r.totalRefund, 0),
            },
        })
    } catch (err) {
        console.error('Return analytics error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ═══════════════════════════════════════════════════════════════════════════════
//  POST /api/returns — trả hàng KHÔNG có hoá đơn Kengi (phiếu giấy, trả nhanh)
// ═══════════════════════════════════════════════════════════════════════════════

const HD_KHONG_SO = ['TRẢ NHANH', 'Không Hóa Đơn']

router.post('/', authMiddleware, requirePermission('returns.create'), validate(CreateReturnSchema), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const b = req.body || {}
        const soHD = String(b.originalInvoice || '').trim()
        const tenKhach = String(b.customerName || '').trim()
        if (!soHD) return res.status(400).json({ success: false, error: 'Original invoice required' })
        if (!tenKhach) return res.status(400).json({ success: false, error: 'Customer name required' })
        if (laPhieuGiamGia(String(b.code || '').trim())) return res.status(400).json({ success: false, error: `Mã ${DAU_MA_GIAM_GIA}… dành cho phiếu giảm giá sau bán — đổi mã phiếu trả.` })

        /* 1. Hoá đơn là PHIẾU BÁN TRONG KENGI ⇒ không lập ở đây. Bản trước: tiền hoàn lấy từ trình duyệt (đơn giá × SL,
         * bỏ giảm giá / VAT), không chặn trả quá / trả phiếu đã huỷ, trừ Customer.debt hễ khách còn nợ BẤT KỲ phiếu nào
         * mà bút toán lại ghi Có 111 tiền mặt ⇒ sổ 131 lệch nợ thật. Trả ở Giao dịch tính đúng cả. */
        const chon = { id: true, receiptNumber: true, status: true, channel: true, createdByName: true, branchId: true }
        const idGui = b.transactionId || b.originalTransactionId || null
        let goc: any = idGui ? await prisma.transaction.findUnique({ where: { id: String(idGui) }, select: chon }) : null
        if (!goc && !HD_KHONG_SO.includes(soHD)) goc = await prisma.transaction.findFirst({ where: { receiptNumber: soHD }, select: chon })
        if (goc) {
            const chan = await lyDoChanPhieu(prisma, goc, 'tra_hang')
            if (chan) return res.status(409).json({ success: false, error: chan, code: 'PHIEU_DONG_BO' })
            return res.status(409).json({
                success: false,
                code: 'TRA_THEO_PHIEU',
                transactionId: goc.id,
                receiptNumber: goc.receiptNumber,
                error: `Hoá đơn ${goc.receiptNumber} là phiếu bán trong Kengi — trả hàng ở Giao dịch › mở phiếu › Trả hàng: máy tính tiền hoàn theo giá đã bán (gồm giảm giá, VAT), trừ nợ nếu phiếu còn nợ và chặn trả quá số đã bán.`,
            })
        }

        // 2. Không có hoá đơn Kengi ⇒ không có khoản nợ nào để trừ: chỉ hoàn tiền mặt / chuyển khoản
        const cach = String(b.refundMethod || 'cash')
        if (cach !== 'cash' && cach !== 'bank_transfer') {
            return res.status(400).json({
                success: false,
                error: cach === 'exchange'
                    ? 'Đổi hàng: lập phiếu trả (hoàn tiền) rồi bán món mới ở POS — để kho và doanh thu khớp.'
                    : 'Trả hàng không có hoá đơn Kengi chỉ hoàn tiền mặt hoặc chuyển khoản — không có khoản nợ nào để trừ.',
            })
        }
        const dong: any[] = Array.isArray(b.items) ? b.items : []
        // Tiền hoàn tính ở MÁY CHỦ từ chính các dòng (bản trước tin số trình duyệt gửi)
        const tong = Math.round(dong.reduce((s, it) => s + Math.max(0, Number(it.quantity) || 0) * Math.max(0, Number(it.unitPrice) || 0), 0))
        const branchId = getBranchId(req) || null
        const returnCode = String(b.code || '').trim() || await nextCode(prisma, 'returnOrderCodeSeq', 'RT', 4, '-', 'ReturnOrder', 'code')
        const caiDat = await prisma.storeSettings.findFirst({ select: { autoRestockOnReturn: true } }).catch(() => null)
        const tuNhapKho = !!caiDat?.autoRestockOnReturn
        if (tuNhapKho) await getOrCreateDefaultWarehouse(prisma, branchId)   // tạo trước, NGOÀI giao dịch
        const laHu = (it: any) => it.productId && (it.condition === 'damaged' || it.condition === 'defective')
        const khoHu = b.hangHuVaoKho && dong.some(laHu) ? await khoHuHong(prisma, branchId) : null
        if (b.hangHuVaoKho && dong.some(laHu) && !khoHu) return res.status(409).json({ success: false, error: KHONG_CO_KHO_HU, code: 'KHONG_CO_KHO_HU' })
        const nguoi = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { name: true } }).catch(() => null)
        const now = new Date()

        // 3. Phiếu + nhập lại kho (tuỳ cài đặt) trong MỘT giao dịch — bản trước đánh dấu "đã nhập" trước rồi cộng kho
        // ngoài giao dịch, hỏng giữa chừng là nuốt lỗi: phiếu báo đã nhập mà kho không tăng.
        const nhapLai: Array<{ id: string; productId: string; productName: string; quantity: number }> = []
        const id = await prisma.$transaction(async (tx: any) => {
            const phieu = await tx.returnOrder.create({
                data: {
                    code: returnCode,
                    originalInvoice: soHD,
                    transactionId: null,
                    customerName: tenKhach,
                    customerPhone: b.customerPhone || null,
                    reason: b.reason || 'other',
                    totalRefund: tong,
                    refundMethod: cach,
                    refundAmount: tong,
                    staffName: b.staffName || nguoi?.name || null,
                    notes: b.notes || null,
                    status: 'refunded',
                    processedAt: now,
                    refundedAt: now,
                    branchId,
                    items: {
                        create: dong.map((it: any) => ({
                            productId: it.productId || null,
                            productName: it.productName,
                            sku: it.sku || null,
                            quantity: Math.max(1, Math.round(Number(it.quantity) || 1)),
                            unitPrice: Math.max(0, Number(it.unitPrice) || 0),
                            returnReason: it.returnReason || null,
                            condition: it.condition || null,
                        })),
                    },
                },
                include: { items: true },
            })
            if (tuNhapKho) {
                for (const it of phieu.items) {
                    if (!it.productId || it.condition === 'damaged' || it.condition === 'defective') continue
                    await tx.returnItem.update({ where: { id: it.id }, data: { restocked: true } })
                    await adjustSellableStock(tx, it.productId, branchId, it.quantity, 'return')
                    await tx.inventoryTransaction.create({
                        data: {
                            type: 'return', productId: it.productId, productName: it.productName || 'Unknown', productSku: it.sku || '',
                            quantity: it.quantity,
                            reason: `Nhập lại kho hàng trả ${returnCode} (${soHD})`,
                            referenceId: returnCode, referenceType: 'sale_return',
                            unitPrice: it.unitPrice || 0,
                            branchId: branchId ?? null,
                            userId: req.user?.userId || 'system', userName: nguoi?.name || 'Trả hàng (tự nhập kho)',
                        },
                    })
                    nhapLai.push({ id: it.id, productId: it.productId, productName: it.productName, quantity: it.quantity })
                }
            }
            if (khoHu) {
                for (const it of phieu.items.filter(laHu)) {
                    await tx.returnItem.update({ where: { id: it.id }, data: { disposed: true } })
                    await ghiHangKhongVaoTon(tx, phieu, it, khoHu, null, { userId: req.user!.userId, userName: nguoi?.name || 'Trả hàng' })
                }
            }
            return phieu.id
        }, { timeout: 30000 })

        /* 4. Sổ (sau khi chốt, không chặn): Nợ 5212 / Có 111|112 + Nợ 156 / Có 632 cho phần đã nhập lại kho. */
        try {
            let giaVon = 0
            for (const d of nhapLai) {
                const p = await prisma.product.findUnique({ where: { id: d.productId }, select: { costPrice: true } })
                giaVon += (Number(p?.costPrice) || 0) * d.quantity
            }
            await postReturnJournal(prisma, {
                code: returnCode, customerName: tenKhach, originalInvoice: soHD,
                totalRefund: tong, refundMethod: cach, costValue: giaVon, vatAmount: 0,
                branchId, createdAt: now,
            }, { branchId, userId: req.user?.userId || null })
        } catch (jErr) {
            console.error(`[tra-hang] Ghi sổ phiếu trả ${returnCode} HỎNG (phiếu vẫn lập) — chạy Đối chiếu sổ để ghi bù:`, moTaLoi(jErr))
        }

        const phieu = await prisma.returnOrder.findUnique({ where: { id }, include: { items: true } })
        res.status(201).json({ success: true, data: kemNguon(phieu, 'nhap_tay') })
    } catch (err: any) {
        console.error('Create return error:', err)
        res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
    }
})

// ═══════════════════════════════════════════════════════════════════════════════
//  PUT /api/returns/:id — ghi chú / người xử lý (mọi phiếu); trạng thái (CHỈ phiếu nhập tay)
// ═══════════════════════════════════════════════════════════════════════════════

/** Chuyển trạng thái tay được phép. Hoàn tiền / đổi hàng KHÔNG qua đây — bấm «Hoàn tiền» để máy ghi sổ. */
const CHUYEN_DUOC: Record<string, string[]> = {
    pending: ['approved', 'rejected'],
    approved: ['processing', 'rejected', 'pending'],
    processing: ['approved', 'rejected'],
}

router.put('/:id', authMiddleware, requirePermission('returns.edit', 'returns.create'), validate(UpdateReturnSchema), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const doc = await docPhieuTra(req, res)
        if (!doc) return
        const { r, nguon } = doc
        const { status, notes, staffName, refundMethod } = req.body || {}
        const data: any = {}
        if (notes !== undefined) data.notes = notes
        if (staffName !== undefined) data.staffName = staffName
        if (status !== undefined && status !== r.status) {
            if (chanNeuKhoa(res, r, nguon)) return
            if (status === 'refunded' || status === 'exchanged') {
                return res.status(400).json({ success: false, error: 'Hoàn tiền / đổi hàng: bấm «Hoàn tiền» — để máy ghi tiền ra và sổ.' })
            }
            if (!(CHUYEN_DUOC[r.status] || []).includes(String(status))) {
                return res.status(400).json({ success: false, error: `Không chuyển được phiếu ${r.code} từ "${r.status}" sang "${status}".` })
            }
            if (status === 'rejected' && (r.items as any[] || []).some(i => i.restocked || i.disposed)) {
                return res.status(409).json({ success: false, error: `Phiếu ${r.code} đã nhập kho / huỷ hàng — hàng đã ở lại cửa hàng nên không từ chối được.` })
            }
            data.status = status
            if (status === 'approved' || status === 'rejected') data.processedAt = new Date()
        }
        if (refundMethod !== undefined && refundMethod !== r.refundMethod) {
            if (chanNeuKhoa(res, r, nguon)) return
            if (!TRANG_THAI_CHO_XU_LY.includes(r.status)) {
                return res.status(400).json({ success: false, error: `Phiếu ${r.code} đã xử lý — không đổi cách hoàn tiền nữa.` })
            }
            if (!['cash', 'bank_transfer'].includes(String(refundMethod))) {
                return res.status(400).json({ success: false, error: 'Cách hoàn chỉ là tiền mặt hoặc chuyển khoản.' })
            }
            data.refundMethod = refundMethod
        }
        if (!Object.keys(data).length) return res.json({ success: true, data: kemNguon(r, nguon) })

        // Giành theo trạng thái lúc đọc: hai người cùng bấm Duyệt / Từ chối ⇒ người sau 409
        const g = await prisma.returnOrder.updateMany({ where: { id: r.id, status: r.status }, data })
        if (g.count !== 1) {
            return res.status(409).json({ success: false, error: `Phiếu ${r.code} vừa được xử lý ở thao tác khác — tải lại danh sách.` })
        }
        const sau = await prisma.returnOrder.findUnique({ where: { id: r.id }, include: { items: true } })
        res.json({ success: true, data: kemNguon(sau, nguon) })
    } catch (err) {
        console.error('Update return error:', moTaLoi(err))
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ═══════════════════════════════════════════════════════════════════════════════
//  POST /api/returns/:id/process-refund — hoàn tiền phiếu nhập tay đang chờ
// ═══════════════════════════════════════════════════════════════════════════════

router.post('/:id/process-refund', authMiddleware, requirePermission('returns.edit', 'returns.create'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const doc = await docPhieuTra(req, res)
        if (!doc) return
        const { r, nguon } = doc
        if (chanNeuKhoa(res, r, nguon)) return
        if (!TRANG_THAI_CHO_XU_LY.includes(r.status)) {
            return res.status(400).json({ success: false, error: `Phiếu ${r.code} đã được xử lý (${r.status}).` })
        }
        const cach = String(req.body?.refundMethod || r.refundMethod || 'cash')
        if (!['cash', 'bank_transfer', 'exchange'].includes(cach)) {
            return res.status(400).json({ success: false, error: 'Cách hoàn chỉ là tiền mặt, chuyển khoản hoặc đổi hàng.' })
        }
        const gui = Number(req.body?.refundAmount)
        const amount = cach === 'exchange' ? 0 : Math.round(gui > 0 ? gui : (Number(r.totalRefund) || 0))
        if (amount > Math.round(Number(r.totalRefund) || 0)) {
            return res.status(400).json({ success: false, error: `Số hoàn ${amount.toLocaleString('vi-VN')}đ lớn hơn giá trị hàng trả ${Math.round(r.totalRefund || 0).toLocaleString('vi-VN')}đ.` })
        }
        const now = new Date()
        const g = await prisma.returnOrder.updateMany({
            where: { id: r.id, status: r.status },
            data: {
                status: cach === 'exchange' ? 'exchanged' : 'refunded',
                refundMethod: cach,
                refundAmount: amount,
                staffName: req.body?.staffName || r.staffName,
                processedAt: r.processedAt || now,
                refundedAt: now,
            },
        })
        if (g.count !== 1) {
            return res.status(409).json({ success: false, error: `Phiếu ${r.code} vừa được xử lý ở thao tác khác — tải lại danh sách.` })
        }

        /* Bản trước lập một phiếu bán RF- tổng ÂM (tiền ra giả trong sổ quỹ, kéo doanh thu xuống) và trừ nợ khách hễ
         * khách còn nợ. Giờ: chỉ ghi sổ đúng chuẩn Nợ 5212 / Có 111|112 (khoá RET-<mã>, ghi một lần). Đổi hàng không
         * có tiền ⇒ không ghi tiền; phần nhập lại kho ghi Nợ 156 / Có 632 lúc bấm «Nhập kho». */
        if (cach !== 'exchange' && amount > 0) {
            await postReturnJournal(prisma, {
                code: r.code, customerName: r.customerName, originalInvoice: r.originalInvoice,
                totalRefund: amount, refundMethod: cach, costValue: 0, vatAmount: 0,
                branchId: r.branchId ?? null, createdAt: now,
            }, { branchId: r.branchId ?? null, userId: req.user?.userId || null })
                .catch((e: any) => console.error(`[tra-hang] Ghi sổ hoàn tiền ${r.code} HỎNG — chạy Đối chiếu sổ để ghi bù:`, moTaLoi(e)))
        }

        const sau = await prisma.returnOrder.findUnique({ where: { id: r.id }, include: { items: true } })
        res.json({ success: true, data: kemNguon(sau, nguon) })
    } catch (err) {
        console.error('Process refund error:', moTaLoi(err))
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ═══════════════════════════════════════════════════════════════════════════════
//  POST /api/returns/:id/restock — nhập lại kho hàng của phiếu nhập tay
// ═══════════════════════════════════════════════════════════════════════════════

router.post('/:id/restock', authMiddleware, requirePermission('returns.edit', 'returns.create'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const doc = await docPhieuTra(req, res)
        if (!doc) return
        const { r, nguon } = doc
        if (chanNeuKhoa(res, r, nguon)) return
        if (r.status === 'rejected' || r.status === 'cancelled') {
            return res.status(400).json({ success: false, error: `Phiếu ${r.code} đã ${r.status === 'cancelled' ? 'huỷ' : 'từ chối'} — không nhập kho.` })
        }
        const itemIds: string[] | null = Array.isArray(req.body?.itemIds) && req.body.itemIds.length ? req.body.itemIds.map(String) : null
        const chon = (r.items as any[]).filter(i => i.productId && !i.restocked && !i.disposed &&
            (itemIds ? itemIds.includes(i.id) : (i.condition !== 'damaged' && i.condition !== 'defective')))
        if (!chon.length) {
            return res.json({ success: true, data: { restocked: 0, total: r.items.length, ghiChu: 'Không còn dòng nào chờ nhập kho' } })
        }
        const branchId = r.branchId ?? getBranchId(req) ?? null
        await getOrCreateDefaultWarehouse(prisma, branchId)   // tạo trước, NGOÀI giao dịch
        const nguoi = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { name: true } }).catch(() => null)

        // Mỗi dòng GIÀNH cờ restocked (false → true) rồi mới cộng kho, cùng một giao dịch ⇒ bấm hai lần không cộng đúp
        const daNhap = await prisma.$transaction(async (tx: any) => {
            const kq: Array<{ id: string; productName: string; giaVon: number }> = []
            for (const it of chon) {
                const g = await tx.returnItem.updateMany({ where: { id: it.id, restocked: false, disposed: false }, data: { restocked: true } })
                if (g.count !== 1) continue
                await adjustSellableStock(tx, it.productId, branchId, it.quantity, 'return')
                const sp = await tx.product.findUnique({ where: { id: it.productId }, select: { costPrice: true } })
                await tx.inventoryTransaction.create({
                    data: {
                        type: 'return', productId: it.productId, productName: it.productName || 'Unknown', productSku: it.sku || '',
                        quantity: it.quantity,
                        reason: `Nhập lại kho hàng trả ${r.code} (${r.originalInvoice})`,
                        referenceId: r.code, referenceType: 'sale_return',
                        unitPrice: it.unitPrice || 0, costPriceAfter: Number(sp?.costPrice) || 0,
                        branchId: branchId ?? null,
                        userId: req.user!.userId, userName: nguoi?.name || 'Trả hàng',
                    },
                })
                kq.push({ id: it.id, productName: it.productName, giaVon: (Number(sp?.costPrice) || 0) * it.quantity })
            }
            return kq
        }, { timeout: 30000 })

        // Nợ 156 / Có 632 từng dòng (khoá RETCOGS-<mã>-<dòng>) — bản trước cộng kho mà sổ không biết
        for (const d of daNhap) {
            await postReturnRestockCogs(prisma, { code: r.code, itemId: d.id, amount: d.giaVon, productName: d.productName, branchId }, { branchId, userId: req.user?.userId || null })
                .catch((e: any) => console.error(`[tra-hang] Ghi sổ nhập lại kho ${r.code} HỎNG:`, moTaLoi(e)))
        }
        res.json({ success: true, data: { restocked: daNhap.length, total: r.items.length } })
    } catch (err) {
        console.error('Restock error:', moTaLoi(err))
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

/**
 * Hàng trả không vào tồn bán được của phiếu nhập tay: huỷ bỏ, hoặc (`khoHu`) thành lô của kho hư hỏng. Gọi TRONG giao dịch.
 * Dấu thẻ kho theo MÃ PHIẾU TRẢ, số dương, KHÔNG đổi tồn (hàng chưa từng nhập lại kho): bộ cộng kho khi sàn hoàn tiền (services/daoPhieuDonHoanTien ›
 * dongKhoConAm) cộng thẻ kho phiếu bán + các phiếu trả của đơn — thiếu dấu này là món đã huỷ bị cộng vào tồn bán được.
 */
async function ghiHangKhongVaoTon(tx: any, r: { id: string; code: string; originalInvoice: string; branchId?: string | null }, it: any, khoHu: string | null, lyDo: string | null, nguoi: { userId: string; userName: string }) {
    const maLyDo = [moTaHu(it.returnReason), lyDo].filter(Boolean).join(' — ') || (it.condition === 'defective' ? 'Lỗi' : 'Hư hỏng')
    if (khoHu) {
        await tx.returnItem.update({ where: { id: it.id }, data: { condition: DA_VAO_KHO_HU, returnReason: maLyDo.slice(0, 500) } })
        await nhapHangHuKhachTra(tx, khoHu, r, {
            productId: it.productId, productName: it.productName || 'Unknown', sku: it.sku, soLuong: it.quantity, lyDo: maLyDo, branchId: r.branchId ?? null, ...nguoi,
        })
    }
    if (it.productId) {
        await tx.inventoryTransaction.create({
            data: {
                type: 'dispose', productId: it.productId, productName: it.productName || 'Unknown', productSku: it.sku || '',
                quantity: it.quantity,
                reason: khoHu ? `Hàng trả hư, chuyển kho hư hỏng — phiếu ${r.code} (${maLyDo.slice(0, 120)})`
                    : `Huỷ hàng trả không dùng lại được — phiếu ${r.code}${lyDo ? ` (${lyDo.slice(0, 120)})` : ''}`,
                referenceId: r.code, referenceType: 'sale_return_dispose',
                unitPrice: it.unitPrice || 0,
                branchId: r.branchId ?? null,
                ...nguoi,
            },
        })
    }
}

const KHONG_CO_KHO_HU = 'Cửa hàng chưa có kho hư hỏng — tạo kho loại «Hư hỏng» ở trang Kho Hàng rồi làm lại.'

// ═══════════════════════════════════════════════════════════════════════════════
//  POST /api/returns/:id/dispose { itemIds, reason, vaoKhoHu } — hàng trả hỏng, KHÔNG nhập kho bán (phiếu nhập tay): bỏ hẳn hoặc đưa vào kho hư hỏng
//
//  Hàng chưa từng vào kho nên không trừ tồn, không ghi thẻ kho (bản trước ghi một dòng +SL "Nhập kho" trên thẻ
//  mà tồn không đổi ⇒ số dư thẻ kho lệch). Ghi dấu trên phiếu: ai, lúc nào, bao nhiêu món, vì sao.
// ═══════════════════════════════════════════════════════════════════════════════
router.post('/:id/dispose', authMiddleware, requirePermission('returns.edit', 'returns.create'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const doc = await docPhieuTra(req, res)
        if (!doc) return
        const { r, nguon } = doc
        if (chanNeuKhoa(res, r, nguon)) return
        /* Phiếu từ chối / đã huỷ: hàng KHÔNG về cửa hàng ⇒ không có gì để huỷ (03/12/2026 — bản trước không chặn: ghi dấu
         * 'dispose' theo mã phiếu trả cho hàng chưa từng nhận, giá trị huỷ vào báo cáo hư hỏng). Khớp viecPhieuTra.huy_hang. */
        if (r.status === 'rejected' || r.status === 'cancelled') {
            return res.status(400).json({ success: false, error: `Phiếu ${r.code} đã ${r.status === 'cancelled' ? 'huỷ' : 'từ chối'} — không huỷ hàng.` })
        }
        const { itemIds, reason } = req.body || {}
        const chonIds: string[] | null = Array.isArray(itemIds) && itemIds.length ? itemIds.map(String) : null
        const canHuy = (r.items as any[]).filter(i => !i.restocked && !i.disposed &&
            (chonIds ? chonIds.includes(i.id) : (i.condition === 'damaged' || i.condition === 'defective')))
        const boQua = chonIds ? (r.items as any[]).filter(i => chonIds.includes(i.id) && i.restocked).length : 0
        const khoHu = req.body?.vaoKhoHu === true ? await khoHuHong(prisma, r.branchId ?? null) : null
        if (req.body?.vaoKhoHu === true) {
            if (!khoHu) return res.status(409).json({ success: false, error: KHONG_CO_KHO_HU, code: 'KHONG_CO_KHO_HU' })
            const chuaNoi = canHuy.find(i => !i.productId)
            if (chuaNoi) return res.status(400).json({ success: false, error: `«${chuaNoi.productName}» chưa nối với mã hàng nào trong Kengi nên không đưa vào kho hư hỏng được — chọn «Bỏ hẳn» cho món này.` })
        }
        const nguoi = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { name: true } }).catch(() => null)

        const daHuy = await prisma.$transaction(async (tx: any) => {
            const kq: any[] = []
            for (const it of canHuy) {
                const g = await tx.returnItem.updateMany({ where: { id: it.id, restocked: false, disposed: false }, data: { disposed: true } })
                if (g.count !== 1) continue
                kq.push(it)
                await ghiHangKhongVaoTon(tx, r, it, khoHu, reason ? String(reason).trim() : null, { userId: req.user!.userId, userName: nguoi?.name || 'Trả hàng' })
            }
            if (kq.length) {
                const lyDo = reason ? `: ${String(reason).slice(0, 120)}` : ''
                const dau = `[${khoHu ? 'Vào kho hư hỏng' : 'Huỷ hàng trả'} ${gioVN(new Date())} — ${nguoi?.name || req.user?.email || 'Người dùng'}: ${kq.map(i => `${i.productName} ×${i.quantity}`).join(', ')}${lyDo}]`
                await tx.returnOrder.update({ where: { id: r.id }, data: { notes: `${r.notes ? r.notes + '\n' : ''}${dau}`.slice(0, 2000) } })
            }
            return kq
        }, { timeout: 30000 })

        // Giá trị theo GIÁ VỐN (bản trước lấy giá bán) — để kế toán biết khoản mất
        let giaTri = 0
        for (const it of daHuy) {
            const sp = it.productId ? await prisma.product.findUnique({ where: { id: it.productId }, select: { costPrice: true } }) : null
            giaTri += (Number(it.quantity) || 0) * (sp ? Number(sp.costPrice) || 0 : Number(it.unitPrice) || 0)
        }
        const xemVon = await xemGiaVon(req)
        res.json({ success: true, data: { disposed: daHuy.length, total: r.items.length, ...(xemVon && { giaTriHuy: Math.round(giaTri) }), boQuaViDaNhapKho: boQua, vaoKhoHu: !!khoHu } })
    } catch (err) {
        console.error('Dispose return items error:', moTaLoi(err))
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ═══════════════════════════════════════════════════════════════════════════════
//  PUT /api/returns/:id/cancel { lyDo, dongYAmKho } — huỷ phiếu trả lập nhầm: đảo kho, nợ, tiền, sổ (lib/huyPhieuTraBan)
// ═══════════════════════════════════════════════════════════════════════════════

router.put('/:id/cancel', authMiddleware, requirePermission('returns.edit', 'returns.delete'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const doc = await docPhieuTra(req, res)
        if (!doc) return
        const { r, nguon } = doc
        const nguoi = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { name: true } }).catch(() => null)
        const { phieu, ban } = await huyPhieuTraBan(prisma, r, nguon, {
            userId: req.user!.userId, userName: nguoi?.name || req.user?.email || 'Người dùng', lyDo: req.body?.lyDo, dongYAmKho: req.body?.dongYAmKho === true,
        })

        const cuaHang = req.user?.storeSchema || 'default'
        for (const mau of [`${cuaHang}:*:transactions:*`, `${cuaHang}:*:dashboard:*`, `${cuaHang}:dashboard:*`]) cacheDel(mau).catch(() => { })
        if (ban) {
            publishEvent(req.user?.storeSchema, 'transaction:return_cancelled', { id: ban.id, receiptNumber: ban.receiptNumber, returnCode: r.code }, getBranchId(req)).catch(() => { })
            emitEntityEvent(prisma, 'invoice.updated', { ...invoicePayload(ban), changeType: 'return_cancel', returnCode: r.code }, req.user?.storeSchema).catch(() => { })
        }
        res.json({ success: true, data: { ...kemNguon(phieu, nguon), phieuBan: ban ? { id: ban.id, receiptNumber: ban.receiptNumber, status: ban.status } : null } })
    } catch (err) {
        if (err instanceof LoiHuyTra) return res.status(err.ma).json({ success: false, error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.them || {}) })
        console.error('Cancel return error:', moTaLoi(err))
        res.status(500).json({ success: false, error: 'Không huỷ được phiếu trả — chưa có gì thay đổi, thử lại sau.' })
    }
})

// ═══════════════════════════════════════════════════════════════════════════════
//  DELETE /api/returns/:id — chỉ phiếu nhập tay CHƯA đụng gì (chờ / từ chối, chưa nhập kho, chưa ghi sổ)
// ═══════════════════════════════════════════════════════════════════════════════

router.delete('/:id', authMiddleware, requirePermission('returns.delete', 'returns.edit'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const doc = await docPhieuTra(req, res)
        if (!doc) return
        const { r, nguon } = doc
        if (chanNeuKhoa(res, r, nguon)) return
        if (r.status !== 'pending' && r.status !== 'rejected') {
            return res.status(409).json({ success: false, error: `Phiếu ${r.code} đã hoàn tiền / xử lý — tiền, kho và sổ đã ghi nên không xoá được.` })
        }
        if ((r.items as any[]).some(i => i.restocked || i.disposed)) {
            return res.status(409).json({ success: false, error: `Phiếu ${r.code} đã nhập kho / huỷ hàng — không xoá được.` })
        }
        const coSo = await prisma.journalEntry.findFirst({
            where: { OR: [{ reference: { in: refsOfReturn(r.code) } }, { reference: { startsWith: `RETCOGS-${r.code}-` } }] },
            select: { id: true },
        }).catch(() => null)
        if (coSo) return res.status(409).json({ success: false, error: `Phiếu ${r.code} đã có bút toán — không xoá được.` })
        // Giành theo trạng thái lúc đọc (người khác vừa hoàn tiền thì thôi)
        const g = await prisma.returnOrder.deleteMany({ where: { id: r.id, status: r.status } })
        if (g.count !== 1) return res.status(409).json({ success: false, error: `Phiếu ${r.code} vừa được xử lý ở thao tác khác — tải lại danh sách.` })
        res.json({ success: true })
    } catch (err) {
        console.error('Delete return error:', moTaLoi(err))
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

export default router
