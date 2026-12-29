/* TRẢ HÀNG NHẬP — /api/supplier-returns (31/12/2026). Mọi phép tính và ghi ở lib/traHangNcc.ts; tệp này chỉ đọc yêu cầu,
 * xét chi nhánh và trả lời.
 *
 *   GET  /              danh sách phiếu trả (tìm, NCC, ngày trả, trạng thái, chờ hoá đơn điều chỉnh) + số tổng
 *   GET  /:id           một phiếu
 *   GET  /:id/chung-tu  phiếu nhập + hoá đơn gốc, phiếu thu tiền hoàn, bút toán, thẻ kho của phiếu đó (lib/chungTuPhieuTra)
 *   POST /xem-truoc     tính thử đúng như lúc ghi, KHÔNG ghi gì
 *   POST /              lập phiếu (theo phiếu nhập: receiptId; tự do: supplierId)
 *   PUT  /:id/hoa-don   ghi / bỏ hoá đơn điều chỉnh của NCC (giảm thuế đầu vào theo ngày tờ đó)
 *   PUT  /:id/cancel    huỷ phiếu lập nhầm
 */
import { Router, Response } from 'express'
import { authMiddleware, AuthRequest, canAccessBranch, getBranchFilter, getBranchId } from '../middleware/auth'
import { coQuyen, requirePermission } from '../middleware/permissionMiddleware'
import { boTienPhieuTraNcc, boTruong, xemGiaVonTheKho, xemTienNcc } from '../lib/anTruongTheoQuyen'
import { cacheDel } from '../lib/cache'
import { chungTuPhieuTraNcc } from '../lib/chungTuPhieuTra'
import { moTaLoi } from '../lib/gomLoi'
import { mocNgayLoc, ngayVN } from '../lib/vnTime'
import {
    coBangTraNcc, docVatKhauTru, ghiHoaDonDieuChinh, huyPhieuTraNcc, lapKeHoachTra, lapPhieuTraNcc, loiTraNccChoHttp,
    lyDoKhongLapTraNcc, LoiTraNcc, type LapPhieuTraVao,
} from '../lib/traHangNcc'

const router = Router()

/** JWT không mang tên ⇒ tra theo userId. */
export async function nguoiLam(req: AuthRequest): Promise<{ userId: string | null; userName: string }> {
    const userId = req.user?.userId || null
    const u = userId ? await req.storePrisma!.user.findUnique({ where: { id: userId }, select: { name: true } }).catch(() => null) : null
    return { userId, userName: u?.name || req.user?.email || 'Không rõ' }
}

/** Danh sách NCC đệm sẵn cột công nợ — trả hàng xong mà không dọn thì «Còn nợ» trễ tới 5 phút. */
export const donDemNcc = (req: AuthRequest) => { cacheDel(`${req.user?.storeSchema || 'default'}:suppliers:*`).catch(() => { }) }

function traLoi(res: Response, e: any, viec: string, hong: string) {
    const loi = loiTraNccChoHttp(e)
    if (loi) { res.status(loi.status).json(loi.than); return }
    console.error(`[tra-hang-ncc] ${viec}:`, moTaLoi(e))
    res.status(500).json({ success: false, error: hong })
}

/** Phiếu cho màn hình: ngày theo giờ VN, kèm nhãn hoá đơn. */
const gon = (p: any) => ({
    ...p,
    ngayTraVN: ngayVN(p.ngayTra),
    hdDieuChinhNgayVN: p.hdDieuChinhNgay ? ngayVN(p.hdDieuChinhNgay) : null,
    choHoaDon: p.status === 'completed' && !!p.canHoaDon && !p.hdDieuChinhSo,
})

/** Đường đọc mở cho cả người chỉ có «Tồn kho»: phiếu trả cho biết giá nhập và tiền với NCC y như phiếu nhập ⇒ cùng hai mức ẩn. */
async function mucXem(req: AuthRequest): Promise<{ xemTien: boolean; xemGia: boolean }> {
    const xemGia = await xemGiaVonTheKho(req)
    return { xemGia, xemTien: xemGia || await xemTienNcc(req) }
}

/** Ngày gõ tay 'YYYY-MM-DD' = ngày VN (giữa trưa, để mọi phép đổi múi giờ vẫn ra đúng ngày); hôm nay ⇒ đúng giờ bấm. */
function ngayGoTay(v: unknown): Date | null {
    if (v === undefined || v === null || v === '') return null
    const s = String(v).trim()
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s === ngayVN() ? new Date() : new Date(`${s}T12:00:00+07:00`)
    return new Date(s)
}

const docThan = (req: AuthRequest, nguoi: { userId: string | null; userName: string }): LapPhieuTraVao => {
    const b = req.body || {}
    return {
        receiptId: b.receiptId || null, supplierId: b.supplierId || null, supplierName: b.supplierName || null,
        items: b.items, nguonKho: b.nguonKho, hoanTien: b.hoanTien === undefined || b.hoanTien === '' ? null : Number(b.hoanTien), hoanDu: b.hoanDu === true,
        hoanBang: b.hoanBang || null, bankAccountId: b.bankAccountId || null, lyDo: b.lyDo || null, ghiChu: b.ghiChu || null,
        ngayTra: ngayGoTay(b.ngayTra), maLenh: b.maLenh || null, dongYAmKho: b.dongYAmKho === true,
        branchId: getBranchId(req) || null, ...nguoi, storeSchema: req.user?.storeSchema ?? null,
    }
}

/** Phiếu nhập của chi nhánh khác thì coi như không có. */
async function chanPhieuChiNhanhKhac(req: AuthRequest, receiptId: unknown) {
    if (!receiptId) return
    const r = await req.storePrisma!.importReceipt.findUnique({ where: { id: String(receiptId) }, select: { branchId: true } })
    if (!r || !canAccessBranch(req, r.branchId)) throw new LoiTraNcc(404, 'Không tìm thấy phiếu nhập — có thể đã bị xoá')
}

// GET /api/supplier-returns
router.get('/', authMiddleware, requirePermission('import.view', 'inventory.view', 'payment_due.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const { search, supplierId, receiptId, status, hoaDon, startDate, endDate, page = '1', pageSize = '20' } = req.query
        const trang = Math.max(1, parseInt(String(page)) || 1)
        const co = Math.max(1, Math.min(200, parseInt(String(pageSize)) || 20))
        const khongLap = await lyDoKhongLapTraNcc(prisma)
        if (!(await coBangTraNcc(prisma))) {
            res.json({ success: true, data: { items: [], total: 0, page: trang, pageSize: co, totalPages: 0, tong: null, khongLap } }); return
        }
        const where: any = { ...getBranchFilter(req) }
        if (search) {
            const ci = { contains: String(search).trim(), mode: 'insensitive' as const }
            where.OR = [
                { code: ci }, { receiptCode: ci }, { supplierName: ci }, { hdDieuChinhSo: ci }, { lyDo: ci }, { ghiChu: ci },
                { items: { some: { OR: [{ productName: ci }, { productSku: ci }, { receiptCode: ci }] } } },
            ]
        }
        if (supplierId) where.supplierId = String(supplierId)
        // Phiếu nhập này: phiếu lập thẳng từ nó, và phiếu trả tự do được máy nối về một dòng của nó
        if (receiptId) {
            const p = await prisma.importReceipt.findUnique({ where: { id: String(receiptId) }, select: { code: true } })
            where.AND = [{ OR: [{ receiptId: String(receiptId) }, ...(p ? [{ items: { some: { receiptCode: p.code } } }] : [])] }]
        }
        if (startDate || endDate) {
            where.ngayTra = {}
            if (startDate) where.ngayTra.gte = mocNgayLoc(String(startDate), 'dau')
            if (endDate) where.ngayTra.lte = mocNgayLoc(String(endDate), 'cuoi')
        }
        const choHoaDon = { status: 'completed', canHoaDon: true, hdDieuChinhSo: null }
        const loc = { ...where }
        if (status === 'completed' || status === 'cancelled') loc.status = status
        if (hoaDon === 'cho') Object.assign(loc, choHoaDon)
        if (hoaDon === 'co') loc.hdDieuChinhSo = { not: null }

        // Tuần tự: mỗi cửa hàng chỉ có một kết nối
        const total = await prisma.supplierReturn.count({ where: loc })
        const items = await prisma.supplierReturn.findMany({ where: loc, include: { items: true }, orderBy: [{ ngayTra: 'desc' }, { createdAt: 'desc' }], skip: (trang - 1) * co, take: co })
        const song = await prisma.supplierReturn.aggregate({
            where: { ...where, status: 'completed' }, _count: true, _sum: { soLuong: true, tongTien: true, hoanTien: true, truPhieu: true, truNoChung: true },
        })
        const cho = await prisma.supplierReturn.aggregate({ where: { ...where, ...choHoaDon }, _count: true, _sum: { tienThue: true } })
        const huy = await prisma.supplierReturn.count({ where: { ...where, status: 'cancelled' } })
        const muc = await mucXem(req)
        res.json({
            success: true,
            data: {
                items: items.map((p: any) => boTienPhieuTraNcc(gon(p), muc)), total, page: trang, pageSize: co, totalPages: Math.ceil(total / co), khongLap,
                tong: {
                    soPhieu: song._count || 0, soLuong: song._sum.soLuong || 0,
                    ...(muc.xemTien && {
                        tongTien: song._sum.tongTien || 0, hoanTien: song._sum.hoanTien || 0, truNo: (song._sum.truPhieu || 0) + (song._sum.truNoChung || 0),
                    }),
                    choHoaDon: { so: cho._count || 0, ...(muc.xemTien && { tienThue: cho._sum.tienThue || 0 }) }, daHuy: huy,
                },
            },
        })
    } catch (e) { traLoi(res, e, 'đọc danh sách', 'Không đọc được danh sách phiếu trả hàng — thử tải lại trang') }
})

// POST /api/supplier-returns/xem-truoc — cùng phép tính với lúc ghi, không ghi gì
router.post('/xem-truoc', authMiddleware, requirePermission('import.create', 'import.edit'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        await chanPhieuChiNhanhKhac(req, req.body?.receiptId)
        const vatKhauTru = await docVatKhauTru(prisma)
        const kh = await lapKeHoachTra(prisma, docThan(req, { userId: null, userName: '' }), vatKhauTru)
        res.json({ success: true, data: { ...kh, khongLap: await lyDoKhongLapTraNcc(prisma) } })
    } catch (e) { traLoi(res, e, 'xem trước', 'Không tính được phiếu trả — thử lại') }
})

// GET /api/supplier-returns/:id
router.get('/:id', authMiddleware, requirePermission('import.view', 'inventory.view', 'payment_due.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const p = (await coBangTraNcc(prisma)) ? await prisma.supplierReturn.findUnique({ where: { id: String(req.params.id) }, include: { items: true } }) : null
        if (!p || !canAccessBranch(req, p.branchId)) { res.status(404).json({ success: false, error: 'Không tìm thấy phiếu trả hàng' }); return }
        res.json({ success: true, data: boTienPhieuTraNcc(gon(p), await mucXem(req)) })
    } catch (e) { traLoi(res, e, 'đọc phiếu', 'Không đọc được phiếu trả hàng — thử tải lại trang') }
})

// GET /api/supplier-returns/:id/chung-tu
router.get('/:id/chung-tu', authMiddleware, requirePermission('import.view', 'inventory.view', 'payment_due.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const co = await docPhieu(req, res)
        if (!co) return
        const p = await prisma.supplierReturn.findUnique({ where: { id: co.id }, include: { items: true } })
        const ct = await chungTuPhieuTraNcc(prisma, p, { butToan: await coQuyen(req, 'tax.view') })
        res.json({
            success: true,
            data: (await mucXem(req)).xemTien ? ct : { ...ct, phieuNhap: ct.phieuNhap?.map((n: any) => boTruong(n, 'tien')) ?? null, phieuThu: ct.phieuThu && boTruong(ct.phieuThu, 'tien') },
        })
    } catch (e) { traLoi(res, e, 'đọc chứng từ', 'Không đọc được chứng từ của phiếu trả — thử tải lại trang') }
})

// POST /api/supplier-returns — lập phiếu
router.post('/', authMiddleware, requirePermission('import.create', 'import.edit'), async (req: AuthRequest, res: Response) => {
    try {
        await chanPhieuChiNhanhKhac(req, req.body?.receiptId)
        const kq = await lapPhieuTraNcc(req.storePrisma!, docThan(req, await nguoiLam(req)))
        donDemNcc(req)
        res.status(kq.daGhiTruoc ? 200 : 201).json({ success: true, data: { ...gon(kq.phieu), daGhiTruoc: kq.daGhiTruoc, khongRaPhieu: kq.keHoach?.khongRaPhieu ?? 0 } })
    } catch (e) { traLoi(res, e, 'lập phiếu', 'Không lập được phiếu trả hàng — CHƯA ghi gì cả, thử lại. Nếu lặp lại, chụp màn hình gửi hỗ trợ.') }
})

/** Phiếu trong tầm của người gọi, hoặc null sau khi đã trả 404. */
async function docPhieu(req: AuthRequest, res: Response): Promise<any | null> {
    const prisma = req.storePrisma! as any
    const p = (await coBangTraNcc(prisma)) ? await prisma.supplierReturn.findUnique({ where: { id: String(req.params.id) }, select: { id: true, branchId: true } }) : null
    if (p && canAccessBranch(req, p.branchId)) return p
    res.status(404).json({ success: false, error: 'Không tìm thấy phiếu trả hàng' })
    return null
}

// PUT /api/supplier-returns/:id/hoa-don — hoá đơn điều chỉnh của NCC; `so` rỗng = bỏ số đã ghi nhầm
router.put('/:id/hoa-don', authMiddleware, requirePermission('import.edit', 'tax.edit'), async (req: AuthRequest, res: Response) => {
    try {
        const p = await docPhieu(req, res)
        if (!p) return
        const b = req.body || {}
        const soHoac = (v: unknown) => v === undefined || v === null || v === '' ? null : Number(v)
        const kq = await ghiHoaDonDieuChinh(req.storePrisma!, p.id, {
            so: b.so, kyHieu: b.kyHieu, ngay: ngayGoTay(b.ngay), tienHang: soHoac(b.tienHang), tienThue: soHoac(b.tienThue), ...(await nguoiLam(req)),
        })
        res.json({ success: true, data: gon(kq.phieu), canhBao: kq.canhBao })
    } catch (e) { traLoi(res, e, 'ghi hoá đơn điều chỉnh', 'Không ghi được hoá đơn điều chỉnh — CHƯA đổi gì, thử lại') }
})

// PUT /api/supplier-returns/:id/cancel
router.put('/:id/cancel', authMiddleware, requirePermission('import.cancel', 'import.edit'), async (req: AuthRequest, res: Response) => {
    try {
        const p = await docPhieu(req, res)
        if (!p) return
        const moi = await huyPhieuTraNcc(req.storePrisma!, p.id, { lyDo: req.body?.lyDo, ...(await nguoiLam(req)) })
        donDemNcc(req)
        res.json({ success: true, data: gon(moi) })
    } catch (e) { traLoi(res, e, 'huỷ phiếu', 'Không huỷ được phiếu trả hàng — CHƯA đổi gì, thử lại') }
})

/* ─── ĐƯỜNG CŨ (trang còn mở bản web trước 31/12/2026) ─────────────────────────────────────────────
 * Cùng địa chỉ, cùng hình dạng trả về, nhưng ghi bằng phiếu trả ở trên. `batchId` cũ = mã phiếu THN-…. Khai tuyến ở
 * importReceipts.ts (/:id/return…) và inventory.ts (/free-return). */

const docPhieuNhap = async (req: AuthRequest, res: Response): Promise<any | null> => {
    const r = await req.storePrisma!.importReceipt.findUnique({ where: { id: String(req.params.id) }, include: { items: true } })
    if (r && canAccessBranch(req, r.branchId)) return r
    res.status(404).json({ success: false, error: 'Không tìm thấy phiếu nhập — có thể đã bị xoá' })
    return null
}
const phieuNhapGon = (r: any) => ({ ...r, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() })

/** PUT /api/import-receipts/:id/return */
export async function traTheoPhieuCu(req: AuthRequest, res: Response) {
    try {
        if (!(await docPhieuNhap(req, res))) return
        const { phieu } = await lapPhieuTraNcc(req.storePrisma!, {
            receiptId: String(req.params.id), items: req.body?.items, dongYAmKho: true,
            branchId: getBranchId(req) || null, ...(await nguoiLam(req)), storeSchema: req.user?.storeSchema ?? null,
        })
        donDemNcc(req)
        const moi = await req.storePrisma!.importReceipt.findUnique({ where: { id: String(req.params.id) }, include: { items: true } })
        res.json({ success: true, data: { ...phieuNhapGon(moi), returnedQty: phieu.soLuong, returnedCost: phieu.tienHang, batchId: phieu.code } })
    } catch (e) { traLoi(res, e, 'trả theo phiếu (đường cũ)', 'Không ghi được lần trả hàng NCC — CHƯA ghi gì cả, thử lại') }
}

/** GET /api/import-receipts/:id/return-history */
export async function lichSuTraCu(req: AuthRequest, res: Response) {
    try {
        const r = await docPhieuNhap(req, res)
        if (!r) return
        const prisma = req.storePrisma! as any
        const ds: any[] = (await coBangTraNcc(prisma)) ? await prisma.supplierReturn.findMany({ where: { receiptId: r.id, status: 'completed' }, include: { items: true }, orderBy: { createdAt: 'desc' } }) : []
        const muc = await mucXem(req)
        res.json({
            success: true,
            data: ds.map(p => ({
                batchId: p.code, createdAt: p.createdAt.toISOString(), userName: p.userName, totalQty: p.soLuong, ...(muc.xemTien && { totalCost: p.tienHang }),
                items: p.items.map((i: any) => ({
                    productId: i.productId, productName: i.productName, productSku: i.productSku, quantity: i.quantity, ...(muc.xemGia && { unitPrice: i.unitPrice }),
                })),
            })),
        })
    } catch (e) { traLoi(res, e, 'lịch sử trả (đường cũ)', 'Không đọc được lịch sử trả hàng — thử tải lại trang') }
}

/** DELETE /api/import-receipts/:id/return/:batchId */
export async function huyTraCu(req: AuthRequest, res: Response) {
    try {
        const r = await docPhieuNhap(req, res)
        if (!r) return
        const prisma = req.storePrisma! as any
        const p = (await coBangTraNcc(prisma)) ? await prisma.supplierReturn.findFirst({ where: { code: String(req.params.batchId), receiptId: r.id }, select: { id: true } }) : null
        if (!p) { res.status(404).json({ success: false, error: `Không tìm thấy phiếu trả ${String(req.params.batchId)}` }); return }
        const huy = await huyPhieuTraNcc(prisma, p.id, { lyDo: null, ...(await nguoiLam(req)) })
        donDemNcc(req)
        const moi = await prisma.importReceipt.findUnique({ where: { id: r.id }, include: { items: true } })
        res.json({
            success: true, message: `Đã huỷ phiếu trả ${huy.code}`,
            data: { ...phieuNhapGon(moi), returnedQtyMap: Object.fromEntries(moi.items.map((i: any) => [i.productId, i.returnedQuantity ?? 0])) },
        })
    } catch (e) { traLoi(res, e, 'huỷ lần trả (đường cũ)', 'Không huỷ được lần trả hàng — CHƯA đổi gì, thử lại') }
}

/** POST /api/inventory/free-return */
export async function traTuDoCu(req: AuthRequest, res: Response) {
    try {
        const b = req.body || {}
        const { phieu } = await lapPhieuTraNcc(req.storePrisma!, {
            supplierId: b.supplierId || null, supplierName: b.supplierName || null,
            // Bản cũ coi giá 0 là «không nhập giá»
            items: Array.isArray(b.items) ? b.items.map((i: any) => ({ ...i, unitPrice: Number(i?.unitPrice) || null })) : b.items,
            hoanDu: b.refundMethod === 'cash', hoanBang: 'cash', lyDo: b.reason || 'Trả hàng nhập tự do (thanh lý)', dongYAmKho: true,
            branchId: getBranchId(req) || null, ...(await nguoiLam(req)), storeSchema: req.user?.storeSchema ?? null,
        })
        donDemNcc(req)
        const ton: any[] = await req.storePrisma!.product.findMany({ where: { id: { in: phieu.items.map((i: any) => i.productId) } }, select: { id: true, stock: true } })
        const theoMa = new Map(ton.map(p => [p.id, p.stock]))
        res.json({
            success: true,
            data: { batchId: phieu.code, items: phieu.items.map((i: any) => ({ productId: i.productId, productName: i.productName, quantity: i.quantity, unitPrice: i.unitPrice, newStock: theoMa.get(i.productId) ?? null })) },
        })
    } catch (e) { traLoi(res, e, 'trả tự do (đường cũ)', 'Không ghi được phiếu trả hàng — CHƯA ghi gì cả, thử lại') }
}

export default router
