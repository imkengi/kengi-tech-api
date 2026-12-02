import { Router, Response } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { requirePermission } from '../middleware/permissionMiddleware'
import { validate } from '../middleware/validate'
import { CreateQuotationSchema, UpdateQuotationSchema } from '../schemas'
import { nextCode } from '../lib/codeGenerator'
import { ngayVN, mocNgayLoc } from '../lib/vnTime'
import {
    TRANG_THAI_CHO, docDongHang, tinhTienBaoGia, hanBaoGia, hinhBaoGia, mocTrangThai, gioPOSTuBaoGia, ghiChuCoMa,
    trangThaiHienThi,
} from '../lib/baoGia'

/**
 * BÁO GIÁ (làm lại 02/12/2026). Tiền do máy chủ tính (lib/baoGia.ts), trả `items` dạng CHUỖI cho app Android,
 * hết hạn SUY RA theo ngày VN, «Bán ở POS» nạp giỏ POS qua localStorage (không đụng phần thanh toán của POS).
 * Quyền theo danh mục ở Cài đặt: quotations.view / create / edit / delete / convert_order.
 */
const router = Router()

/* Cột của Quotation thêm VỀ SAU. Đường chính là /admin/migrate (admin.ts); đây là lưới an toàn cho quãng giữa deploy
 * và migrate (client Prisma mới đòi đủ cột ⇒ thiếu một cột là P2022 cả trang) và cho schema không có trong sổ cửa
 * hàng. Đọc information_schema MỘT lần mỗi client — bản cũ chạy 3 lệnh ALTER ở MỌI lần mở danh sách. */
const COT_THEM: [string, string][] = [
    ['customerEmail', 'TEXT'], ['subtotal', 'DOUBLE PRECISION NOT NULL DEFAULT 0'], ['discount', 'DOUBLE PRECISION NOT NULL DEFAULT 0'],
    ['customerId', 'TEXT'], ['customerAddress', 'TEXT'], ['customerCompany', 'TEXT'], ['customerTaxId', 'TEXT'],
    ['discountPercent', 'DOUBLE PRECISION'], ['taxRate', 'DOUBLE PRECISION'], ['taxAmount', 'DOUBLE PRECISION NOT NULL DEFAULT 0'],
    ['createdById', 'TEXT'], ['createdByName', 'TEXT'], ['sentAt', 'TIMESTAMP(3)'], ['acceptedAt', 'TIMESTAMP(3)'],
    ['rejectedAt', 'TIMESTAMP(3)'], ['rejectReason', 'TEXT'], ['convertedAt', 'TIMESTAMP(3)'],
]
const daDamBao = new WeakSet<object>()
async function damBaoCot(prisma: any): Promise<void> {
    if (daDamBao.has(prisma)) return
    try {
        const co: { c: string }[] = await prisma.$queryRawUnsafe(
            `SELECT column_name AS c FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'Quotation'`)
        const daCo = new Set(co.map(r => r.c))
        for (const [ten, kieu] of COT_THEM) {
            if (!daCo.has(ten)) await prisma.$executeRawUnsafe(`ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "${ten}" ${kieu}`)
        }
        daDamBao.add(prisma)
    } catch (e: any) {
        console.error('[BaoGia] kiểm cột Quotation:', e?.message || e)
    }
}

function loiMayChu(res: Response, viec: string, err: unknown) {
    console.error(`[BaoGia] ${viec}:`, err)
    res.status(500).json({ success: false, error: `Lỗi máy chủ khi ${viec} báo giá` })
}

/** Token đăng nhập KHÔNG mang tên người dùng — phải tra bảng User (memory token-khong-mang-ten) */
async function tenNguoiLam(prisma: any, req: AuthRequest): Promise<string | null> {
    const id = req.user?.userId
    if (!id) return null
    try {
        const u = await prisma.user.findUnique({ where: { id }, select: { name: true } })
        return u?.name || req.user?.email || null
    } catch (e: any) {
        console.error('[BaoGia] tra tên người lập:', e?.message || e)
        return req.user?.email || null
    }
}

const chuHoacNull = (v: unknown) => (v == null ? null : String(v).trim() || null)
const COT_KHACH = ['customerPhone', 'customerEmail', 'customerId', 'customerAddress', 'customerCompany', 'customerTaxId', 'notes'] as const
const COT_TIEN = ['items', 'subtotal', 'discount', 'discountPercent', 'taxRate', 'total', 'totalAmount'] as const

/**
 * Dựng `data` để ghi từ thân yêu cầu (đã qua zod). `cu` = bản ghi hiện có (PUT) hoặc null (POST).
 * Chỉ trường CÓ gửi mới đổi; tiền tính lại khi bất kỳ trường tiền nào đổi — trên dòng hàng mới hoặc dòng đang lưu.
 */
function dungDuLieu(b: any, cu: any | null): { d: Record<string, any>; loi?: string } {
    const d: Record<string, any> = {}
    if (b.customerName !== undefined) d.customerName = String(b.customerName ?? '').trim()
    for (const k of COT_KHACH) if (b[k] !== undefined) d[k] = chuHoacNull(b[k])

    const han = hanBaoGia(b.validUntil)
    if (han === 'sai') return { d, loi: 'Hạn báo giá không phải một ngày hợp lệ (dạng YYYY-MM-DD)' }
    if (han !== undefined) d.validUntil = han

    if (!cu || COT_TIEN.some(k => b[k] !== undefined)) {
        const nguonHang = b.items !== undefined ? b.items : cu ? cu.items : null
        const doc = docDongHang(nguonHang)
        // Không có dòng nào ⇒ tính như chữ tự do (tạm tính người nhập): app Android gửi `items: null` kèm tạm tính
        const dong = doc.dong && doc.dong.length ? doc.dong : null
        if (b.items !== undefined || !cu) d.items = dong ? JSON.stringify(dong) : (doc.chu ?? '')

        // Tạm tính người nhập — CHỈ dùng khi hàng ghi chữ tự do (app Android). App rất cũ chỉ gửi tổng.
        let tamTinh: unknown = b.subtotal
        if (tamTinh == null) tamTinh = cu ? cu.subtotal : (b.totalAmount ?? b.total ?? 0)

        // Gửi `discount` mà không kèm `discountPercent` ⇒ người gửi tính theo TIỀN (app Android luôn như vậy)
        const giamPhanTram = b.discountPercent !== undefined ? b.discountPercent
            : b.discount !== undefined ? null
                : cu?.discountPercent ?? null
        const giam = b.discount !== undefined ? b.discount
            : cu ? Math.max(0, Number(cu.subtotal || 0) + Number(cu.taxAmount || 0) - Number(cu.totalAmount || 0))
                : 0
        const thueSuat = b.taxRate !== undefined ? b.taxRate : cu?.taxRate ?? null

        const t = tinhTienBaoGia({ dong, tamTinhNhap: tamTinh, giam, giamPhanTram, thueSuat })
        Object.assign(d, t)
    }
    return { d }
}

/** Đổi trạng thái + mốc thời gian + lý do từ chối */
function apTrangThai(d: Record<string, any>, b: any, cu: any | null) {
    if (b.status !== undefined) {
        d.status = b.status
        Object.assign(d, mocTrangThai(cu, b.status))
        if (b.status === 'rejected') d.rejectReason = chuHoacNull(b.rejectReason) ?? cu?.rejectReason ?? null
        else if (cu?.status === 'rejected') d.rejectReason = null
    } else if (b.rejectReason !== undefined) d.rejectReason = chuHoacNull(b.rejectReason)
}

/** Phiếu bán mang ghi chú «Theo báo giá <mã>» (nút «Bán ở POS» ghi sẵn). Đọc hỏng ⇒ `null` — KHÔNG được nói «chưa bán». */
async function timPhieuBan(prisma: any, ds: any[]): Promise<boolean> {
    const daLen = ds.filter(q => q.convertedAt).slice(0, 200)
    if (!daLen.length) return true
    try {
        const tu = new Date(Math.min(...daLen.map(q => new Date(q.convertedAt).getTime())) - 24 * 60 * 60_000)
        const tx: any[] = await prisma.transaction.findMany({
            where: { createdAt: { gte: tu }, OR: daLen.map(q => ({ notes: { contains: q.code } })) },
            select: { id: true, receiptNumber: true, total: true, status: true, createdAt: true, notes: true },
            orderBy: { createdAt: 'asc' },
            take: 1000,
        })
        for (const q of daLen) {
            q.phieuBan = tx.filter(t => ghiChuCoMa(t.notes, q.code))
                .map(t => ({ id: t.id, receiptNumber: t.receiptNumber, total: t.total, status: t.status, createdAt: t.createdAt }))
        }
        return true
    } catch (e: any) {
        console.error('[BaoGia] tìm phiếu bán theo báo giá:', e?.message || e)
        return false
    }
}

// ─── GET /api/quotations/stats ───────────────────────────────────────────────
router.get('/stats', authMiddleware, requirePermission('quotations.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        await damBaoCot(prisma)
        const all = await prisma.quotation.findMany({
            select: { status: true, totalAmount: true, customerName: true, validUntil: true, createdAt: true },
        })
        const homNay = ngayVN()
        const sau3Ngay = ngayVN(new Date(Date.now() + 3 * 24 * 60 * 60_000))

        const byStatus: Record<string, number> = {}
        let totalValue = 0, totalValueAccepted = 0, openCount = 0, openValue = 0, daGui = 0, expiringIn3Days = 0
        for (const q of all) {
            const tt = trangThaiHienThi(q.status, q.validUntil, homNay)
            byStatus[tt] = (byStatus[tt] || 0) + 1
            totalValue += q.totalAmount
            if (tt === 'accepted') totalValueAccepted += q.totalAmount
            if ((q.status || 'draft') !== 'draft') daGui++
            if (TRANG_THAI_CHO.includes(tt)) {
                openCount++
                openValue += q.totalAmount
                if (q.validUntil) {
                    const h = ngayVN(q.validUntil)
                    if (h >= homNay && h <= sau3Ngay) expiringIn3Days++
                }
            }
        }
        const accepted = byStatus['accepted'] || 0
        // Tỉ lệ chốt = khách chốt / báo giá đã gửi khách (bản nháp chưa gửi không tính)
        const conversionRate = daGui > 0 ? Math.round(accepted / daGui * 100) : 0
        const avgQuoteValue = all.length > 0 ? Math.round(totalValue / all.length) : 0

        // 7 ngày gần nhất — theo NGÀY VN (bản cũ cắt theo UTC: báo giá trước 7 giờ sáng rơi về hôm trước)
        const last7Days: { date: string; count: number; value: number }[] = []
        for (let i = 6; i >= 0; i--) {
            const key = ngayVN(new Date(Date.now() - i * 24 * 60 * 60_000))
            const trongNgay = all.filter(q => ngayVN(q.createdAt) === key)
            last7Days.push({ date: key, count: trongNgay.length, value: trongNgay.reduce((s, q) => s + q.totalAmount, 0) })
        }

        const custMap: Record<string, { name: string; value: number; count: number }> = {}
        for (const q of all) {
            const n = q.customerName || 'Khách lẻ'
            if (!custMap[n]) custMap[n] = { name: n, value: 0, count: 0 }
            custMap[n].value += q.totalAmount
            custMap[n].count++
        }
        const topCustomers = Object.values(custMap).sort((a, b) => b.value - a.value).slice(0, 5)

        res.json({
            success: true,
            data: {
                total: all.length, byStatus, totalValue, totalValueAccepted, openCount, openValue,
                conversionRate, avgQuoteValue, last7Days, topCustomers, expiringIn3Days,
            },
        })
    } catch (err) { loiMayChu(res, 'thống kê', err) }
})

// ─── GET /api/quotations?search=&status=&customerId= ─────────────────────────
const TRAN_DANH_SACH = 1000
router.get('/', authMiddleware, requirePermission('quotations.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        await damBaoCot(prisma)
        const homNay = ngayVN()
        const dauHomNay = mocNgayLoc(homNay, 'dau')
        const AND: any[] = []
        const st = String(req.query.status || '')
        if (st && st !== 'all') {
            // «Hết hạn» là trạng thái SUY RA — lọc phải khớp đúng cách hiển thị
            if (st === 'expired') AND.push({ OR: [{ status: 'expired' }, { status: { in: [...TRANG_THAI_CHO] }, validUntil: { lt: dauHomNay } }] })
            else if (TRANG_THAI_CHO.includes(st)) AND.push({ status: st }, { OR: [{ validUntil: null }, { validUntil: { gte: dauHomNay } }] })
            else AND.push({ status: st })
        }
        const q = String(req.query.search || '').trim()
        if (q) {
            AND.push({
                OR: [
                    { code: { contains: q, mode: 'insensitive' } },
                    { customerName: { contains: q, mode: 'insensitive' } },
                    { customerPhone: { contains: q } },
                    { customerCompany: { contains: q, mode: 'insensitive' } },
                ],
            })
        }
        if (req.query.customerId) AND.push({ customerId: String(req.query.customerId) })

        const rows = await prisma.quotation.findMany({
            where: AND.length ? { AND } : {},
            orderBy: { createdAt: 'desc' },
            take: TRAN_DANH_SACH + 1,
        })
        const catBot = rows.length > TRAN_DANH_SACH
        const ds: any[] = rows.slice(0, TRAN_DANH_SACH).map(r => hinhBaoGia(r, homNay))
        const docPhieuBan = await timPhieuBan(prisma, ds)
        res.json({ success: true, data: ds, catBot, tran: TRAN_DANH_SACH, docPhieuBan })
    } catch (err) { loiMayChu(res, 'tải danh sách', err) }
})

// ─── GET /api/quotations/:id ─────────────────────────────────────────────────
router.get('/:id', authMiddleware, requirePermission('quotations.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        await damBaoCot(prisma)
        const r = await prisma.quotation.findUnique({ where: { id: String(req.params.id) } })
        if (!r) return res.status(404).json({ success: false, error: 'Không tìm thấy báo giá' })
        const q: any = hinhBaoGia(r)
        const docPhieuBan = await timPhieuBan(prisma, [q])
        res.json({ success: true, data: q, docPhieuBan })
    } catch (err) { loiMayChu(res, 'tải', err) }
})

// ─── POST /api/quotations ────────────────────────────────────────────────────
router.post('/', authMiddleware, requirePermission('quotations.create'), validate(CreateQuotationSchema), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        await damBaoCot(prisma)
        const { d, loi } = dungDuLieu(req.body, null)
        if (loi) return res.status(400).json({ success: false, error: loi })
        if (!d.customerName) return res.status(400).json({ success: false, error: 'Cần tên khách hàng' })
        apTrangThai(d, { ...req.body, status: req.body.status || 'draft' }, null)
        d.createdById = req.user?.userId || null
        d.createdByName = await tenNguoiLam(prisma, req)
        const code = String(req.body.code || '').trim() || await nextCode(prisma, 'quotationCodeSeq', 'QT', 4, '-', 'Quotation', 'code')
        const r = await prisma.quotation.create({ data: { ...d, code } as any })
        res.status(201).json({ success: true, data: hinhBaoGia(r) })
    } catch (err: any) {
        if (err?.code === 'P2002') return res.status(409).json({ success: false, error: 'Mã báo giá đã tồn tại' })
        loiMayChu(res, 'tạo', err)
    }
})

// ─── PUT /api/quotations/:id ─────────────────────────────────────────────────
// App Android gửi NGUYÊN đối tượng mỗi lần lưu (encodeDefaults) — dungDuLieu chấp nhận cả kiểu đó.
router.put('/:id', authMiddleware, requirePermission('quotations.edit'), validate(UpdateQuotationSchema), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        await damBaoCot(prisma)
        const id = String(req.params.id)
        const cu = await prisma.quotation.findUnique({ where: { id } })
        if (!cu) return res.status(404).json({ success: false, error: 'Không tìm thấy báo giá' })
        const { d, loi } = dungDuLieu(req.body, cu)
        if (loi) return res.status(400).json({ success: false, error: loi })
        if (d.customerName !== undefined && !d.customerName) return res.status(400).json({ success: false, error: 'Cần tên khách hàng' })
        apTrangThai(d, req.body, cu)
        const r = await prisma.quotation.update({ where: { id }, data: d })
        res.json({ success: true, data: hinhBaoGia(r) })
    } catch (err) { loiMayChu(res, 'cập nhật', err) }
})

// ─── POST /api/quotations/:id/len-don — «Bán ở POS» ──────────────────────────
// Ghi mốc chuyển + khách chốt, trả giỏ POS để trình duyệt nạp qua localStorage `kengi-pos-duplicate`.
router.post('/:id/len-don', authMiddleware, requirePermission('quotations.convert_order', 'quotations.edit'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        await damBaoCot(prisma)
        const id = String(req.params.id)
        const q = await prisma.quotation.findUnique({ where: { id } })
        if (!q) return res.status(404).json({ success: false, error: 'Không tìm thấy báo giá' })
        if (q.status === 'rejected') return res.status(409).json({ success: false, error: 'Khách đã từ chối báo giá này — bấm «Mở lại» trước khi lên đơn' })

        const { dong } = docDongHang(q.items)
        if (!dong) return res.status(400).json({ success: false, error: 'Báo giá này ghi hàng bằng chữ (tạo từ app) nên không có mã hàng để đưa sang POS — hãy thêm hàng trực tiếp ở POS' })
        if (!dong.length) return res.status(400).json({ success: false, error: 'Báo giá chưa có dòng hàng nào' })

        const ids = [...new Set(dong.map(x => x.productId).filter((x): x is string => !!x))]
        const sp: any[] = ids.length
            ? await prisma.product.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, sku: true } })
            : []
        const gio = gioPOSTuBaoGia({
            dong, taxRate: q.taxRate ?? null, totalAmount: q.totalAmount,
            sanPham: new Map(sp.map(p => [p.id, { name: p.name, sku: p.sku }])),
        })
        if (!gio.dong.length) {
            return res.status(400).json({
                success: false,
                error: 'Không dòng nào đưa sang POS được: ' + gio.boQua.map(x => `${x.productName} (${x.lyDo})`).join(', '),
            })
        }
        // Mã khách sai/đã xoá mà vẫn gửi sang POS là phiếu bán hỏng khoá ngoại ⇒ kiểm trước
        let customerId: string | null = null
        if (q.customerId) {
            const c = await prisma.customer.findUnique({ where: { id: q.customerId }, select: { id: true } })
            customerId = c?.id ?? null
        }
        const luc = new Date()
        const d: Record<string, any> = { convertedAt: luc }
        if (q.status !== 'accepted') { d.status = 'accepted'; Object.assign(d, mocTrangThai(q, 'accepted', luc)) }
        const moi = await prisma.quotation.update({ where: { id }, data: d })

        res.json({
            success: true,
            data: {
                baoGia: hinhBaoGia(moi),
                gioPOS: {
                    items: gio.dong,
                    discount: gio.giam,
                    customerId,
                    customerName: q.customerName,
                    notes: `Theo báo giá ${q.code}`,
                    sourceReceipt: q.code,
                },
                boQua: gio.boQua,
                thueGopVaoGia: q.taxRate || null,
            },
        })
    } catch (err) { loiMayChu(res, 'chuyển sang POS', err) }
})

// ─── DELETE /api/quotations/:id ──────────────────────────────────────────────
router.delete('/:id', authMiddleware, requirePermission('quotations.delete'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        await damBaoCot(prisma)
        const id = String(req.params.id)
        const q = await prisma.quotation.findUnique({ where: { id }, select: { id: true, convertedAt: true } })
        if (!q) return res.status(404).json({ success: false, error: 'Không tìm thấy báo giá' })
        if (q.convertedAt) return res.status(409).json({ success: false, error: 'Báo giá đã chuyển sang bán — giữ lại làm lịch sử, không xoá' })
        await prisma.quotation.delete({ where: { id } })
        res.json({ success: true })
    } catch (err) { loiMayChu(res, 'xoá', err) }
})

export default router
