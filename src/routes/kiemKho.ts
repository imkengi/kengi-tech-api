/**
 * /api/kiem-kho — KIỂM KHO NHIỀU MÃ (27/12/2026). Lõi + luật: lib/kiemKho.ts. Màn hình: Kho → tab «Kiểm kho».
 *
 *   GET  /?trang=&soDong=&trangThai=   danh sách phiếu (draft | finalized | cancelled), kèm chanChot
 *   POST /                             tạo phiếu nháp { ghiChu? }
 *   GET  /:id                          phiếu + mọi dòng (≤ 2.000); mã chưa đếm kèm tồn máy hiện tại
 *   PUT  /:id                          sửa ghi chú { ghiChu }
 *   POST /:id/hang                     thêm mã { productIds } | { danhMuc, chiConTon? } | { ma } (đúng SKU / mã vạch)
 *   PUT  /:id/dong                     ghi số đếm { dong: [{ productId, soDem | cong, ghiChu? }] }
 *   POST /:id/bo-hang                  bỏ mã khỏi phiếu { productIds }
 *   POST /:id/chot                     chốt: điều chỉnh tồn theo chênh lệch + ghi sổ
 *   POST /:id/huy                      huỷ phiếu nháp
 *
 * Quyền: xem = inventory.view hoặc một trong ba quyền sửa tồn; làm = cùng bộ quyền với POST /inventory/adjustments.
 */
import { Router, Response } from 'express'
import { authMiddleware, AuthRequest, canAccessBranch } from '../middleware/auth'
import { requirePermission } from '../middleware/permissionMiddleware'
import { errorDetail } from '../lib/errorResponse'
import { cacheDel } from '../lib/cache'
import { phamViBaoCao } from '../lib/phamViBaoCao'
import { boTruong, xemGiaVon } from '../lib/anTruongTheoQuyen'
import {
    LoiKiemKho, DK_PHIEU, GIAO_DICH_KIEM_KHO, chiNhanhKiem, tonMay, taoPhieu, themHang, docDongDem, ghiSoDem, boHang,
    huyPhieuKiem, chotPhieu, lyDoChanChot,
} from '../lib/kiemKho'

const router = Router()
const LAM = requirePermission('inventory.adjust', 'inventory.stocktake', 'products.edit_stock')
const XEM = requirePermission('inventory.view', 'inventory.adjust', 'inventory.stocktake', 'products.edit_stock')

function baoLoi(res: Response, e: any, viec: string) {
    if (e instanceof LoiKiemKho) return res.status(e.http).json({ success: false, error: e.message })
    console.error(`[kiem-kho] ${viec}:`, e?.message || e)
    return res.status(500).json({ success: false, error: `Không ${viec} được — thử lại. Nếu lặp lại, chụp màn hình gửi hỗ trợ.`, detail: errorDetail(e) })
}

async function nguoiLam(prisma: any, req: AuthRequest) {
    const u = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { id: true, name: true } })
    return { id: u?.id || null, ten: u?.name || req.user?.email || 'Nhân viên' }
}

/** Đọc phiếu + chặn người của chi nhánh khác. */
async function docPhieu(req: AuthRequest): Promise<any> {
    const p = await (req.storePrisma as any).inventoryCount.findFirst({ where: { id: String(req.params.id), ...DK_PHIEU } })
    if (!p || !canAccessBranch(req, p.branchId)) throw new LoiKiemKho(404, 'Không tìm thấy phiếu kiểm kho')
    return p
}

const dangPhieu = (p: any, ten: Map<string, string>) => ({
    id: p.id, code: p.code, ngay: p.countDate, trangThai: p.status, ghiChu: p.notes, soMa: p.totalItems,
    thua: p.surplusCount, thieu: p.shortageCount, giaTriThua: p.surplusValue, giaTriThieu: p.shortageValue,
    chiNhanh: p.branchId ? ten.get(p.branchId) || null : null, nguoiTao: ten.get(p.createdBy) || null, nguoiChot: ten.get(p.finalizedBy) || null,
    taoLuc: p.createdAt, chotLuc: p.finalizedAt,
})

const dangDong = (i: any) => ({
    productId: i.refId, sku: i.refCode, ten: i.name, dvt: i.unit, giaVon: i.unitCost, ghiChu: i.notes,
    soDem: i.countedQty, tonMay: i.countedQty == null ? null : i.systemQty, lech: i.countedQty == null ? null : i.variance,
})

/** Giá vốn từng dòng, giá trị thừa / thiếu (tính theo giá vốn) chỉ gửi cho người có ô giá vốn — lib/anTruongTheoQuyen (29/12/2026).
 *  Người đếm hàng vẫn thấy đủ số lượng. */
const boVon = (x: any) => {
    const con: any = boTruong(x, 'giaTriThua', 'giaTriThieu')
    if (Array.isArray(con.dong)) con.dong = con.dong.map((d: any) => boTruong(d, 'giaVon'))
    return con
}

/** id → tên cho chi nhánh và nhân viên xuất hiện trên các phiếu. */
async function bangTen(prisma: any, ds: any[]): Promise<Map<string, string>> {
    const gom = (...ks: string[]) => Array.from(new Set(ds.flatMap(p => ks.map(k => p[k])).filter(Boolean)))
    const cn: any[] = await prisma.branch.findMany({ where: { id: { in: gom('branchId') } }, select: { id: true, name: true } })
    const nv: any[] = await prisma.user.findMany({ where: { id: { in: gom('createdBy', 'finalizedBy') } }, select: { id: true, name: true } })
    return new Map([...cn, ...nv].map(x => [x.id, x.name]))
}

router.get('/', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma as any
        const trang = Math.max(1, parseInt(String(req.query.trang || '1'), 10) || 1)
        const soDong = Math.min(100, Math.max(1, parseInt(String(req.query.soDong || '20'), 10) || 20))
        const where: any = { ...DK_PHIEU }
        const tt = String(req.query.trangThai || '')
        if (['draft', 'finalized', 'cancelled'].includes(tt)) where.status = tt
        const pv = await phamViBaoCao(req)
        if (pv.id) where.OR = pv.laChinh ? [{ branchId: pv.id }, { branchId: null }] : [{ branchId: pv.id }]
        const tong = await prisma.inventoryCount.count({ where })
        const ds = await prisma.inventoryCount.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (trang - 1) * soDong, take: soDong })
        const ten = await bangTen(prisma, ds)
        const phieu = ds.map((p: any) => dangPhieu(p, ten))
        res.json({
            success: true,
            data: { phieu: await xemGiaVon(req) ? phieu : phieu.map(boVon), tong, trang, soTrang: Math.max(1, Math.ceil(tong / soDong)), chanChot: await lyDoChanChot(prisma) },
        })
    } catch (e) { baoLoi(res, e, 'đọc danh sách phiếu kiểm kho') }
})

router.post('/', authMiddleware, LAM, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma as any
        // Kiểm kho luôn ở MỘT chi nhánh: chi nhánh đang chọn, không thì chi nhánh đang đăng nhập, không nữa thì chi nhánh chính
        const pv = await phamViBaoCao(req)
        const cn = await chiNhanhKiem(prisma, pv.id || req.user?.branchId)
        const p = await taoPhieu(prisma, { cn, ghiChu: req.body?.ghiChu, nguoi: await nguoiLam(prisma, req) })
        res.status(201).json({ success: true, data: { id: p.id, code: p.code } })
    } catch (e) { baoLoi(res, e, 'tạo phiếu kiểm kho') }
})

router.get('/:id', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma as any
        const p = await docPhieu(req)
        const ds: any[] = await prisma.inventoryCountItem.findMany({ where: { countId: p.id }, orderBy: [{ name: 'asc' }, { id: 'asc' }] })
        const chuaDem = p.status === 'draft' ? ds.filter(i => i.countedQty == null).map(i => i.refId) : []
        const ton = await tonMay(prisma, chuaDem.length ? await chiNhanhKiem(prisma, p.branchId) : null, chuaDem)
        const maVach: any[] = ds.length && p.status === 'draft'
            ? await prisma.product.findMany({ where: { id: { in: ds.map(i => i.refId) } }, select: { id: true, barcode: true } }) : []
        const vach = new Map(maVach.map(x => [x.id, x.barcode]))
        const data = {
            ...dangPhieu(p, await bangTen(prisma, [p])),
            chanChot: p.status === 'draft' ? await lyDoChanChot(prisma) : null,
            dong: ds.map(i => ({ ...dangDong(i), maVach: vach.get(i.refId) || null, tonHienTai: ton.get(i.refId) ?? null })),
        }
        res.json({ success: true, data: await xemGiaVon(req) ? data : boVon(data) })
    } catch (e) { baoLoi(res, e, 'mở phiếu kiểm kho') }
})

router.put('/:id', authMiddleware, LAM, async (req: AuthRequest, res: Response) => {
    try {
        const p = await docPhieu(req)
        const r = await (req.storePrisma as any).inventoryCount.updateMany({
            where: { id: p.id, status: 'draft' }, data: { notes: String(req.body?.ghiChu || '').trim().slice(0, 1000) || null },
        })
        if (r.count !== 1) throw new LoiKiemKho(409, 'Phiếu kiểm kho đã chốt hoặc đã huỷ — tải lại trang')
        res.json({ success: true })
    } catch (e) { baoLoi(res, e, 'lưu ghi chú') }
})

const dsChuoi = (v: any): string[] => (Array.isArray(v) ? Array.from(new Set(v.map(x => String(x || '').trim()).filter(Boolean))) : [])

router.post('/:id/hang', authMiddleware, LAM, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma as any
        const p = await docPhieu(req)
        let productIds = dsChuoi(req.body?.productIds)
        const ma = String(req.body?.ma || '').trim()
        if (ma) {
            const bang = { equals: ma, mode: 'insensitive' }
            const sp: any[] = await prisma.product.findMany({
                where: { mergedIntoId: null, OR: [{ sku: bang }, { barcode: bang }] }, select: { id: true, sku: true, name: true }, take: 5,
            })
            if (!sp.length) throw new LoiKiemKho(404, `Không có mã hàng nào mang SKU / mã vạch «${ma}»`)
            // trùng đúng SKU thắng; còn lại nhiều mã chung một mã vạch thì không đoán
            const chon = sp.filter(x => String(x.sku).toLowerCase() === ma.toLowerCase())
            const ds = chon.length ? chon : sp
            if (ds.length > 1) throw new LoiKiemKho(409, `Mã vạch «${ma}» đang gắn với ${ds.length} mã hàng (${ds.map(x => x.sku).join(', ')}) — tìm theo tên để chọn đúng mã`)
            productIds = [ds[0].id]
        }
        const cn = await chiNhanhKiem(prisma, p.branchId)
        const kq = await prisma.$transaction((tx: any) => themHang(tx, {
            phieuId: p.id, cn, productIds, danhMuc: productIds.length ? [] : dsChuoi(req.body?.danhMuc), chiConTon: req.body?.chiConTon === true,
        }), GIAO_DICH_KIEM_KHO)
        res.json({ success: true, data: { ...kq, productId: ma ? productIds[0] : null } })
    } catch (e) { baoLoi(res, e, 'thêm hàng vào phiếu') }
})

router.put('/:id/dong', authMiddleware, LAM, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma as any
        const p = await docPhieu(req)
        const dong = docDongDem(req.body?.dong)
        const cn = await chiNhanhKiem(prisma, p.branchId)
        const ds = await prisma.$transaction((tx: any) => ghiSoDem(tx, { phieuId: p.id, cn, dong }), GIAO_DICH_KIEM_KHO)
        const data = { dong: ds.map(dangDong) }
        res.json({ success: true, data: await xemGiaVon(req) ? data : boVon(data) })
    } catch (e) { baoLoi(res, e, 'lưu số đếm') }
})

router.post('/:id/bo-hang', authMiddleware, LAM, async (req: AuthRequest, res: Response) => {
    try {
        const p = await docPhieu(req)
        const ids = dsChuoi(req.body?.productIds)
        if (!ids.length) throw new LoiKiemKho(400, 'Chọn mã cần bỏ khỏi phiếu')
        const soDong = await (req.storePrisma as any).$transaction((tx: any) => boHang(tx, p.id, ids), GIAO_DICH_KIEM_KHO)
        res.json({ success: true, data: { bo: soDong } })
    } catch (e) { baoLoi(res, e, 'bỏ mã khỏi phiếu') }
})

router.post('/:id/chot', authMiddleware, LAM, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma as any
        const p = await docPhieu(req)
        const kq = await chotPhieu(prisma, { phieuId: p.id, cn: await chiNhanhKiem(prisma, p.branchId), nguoi: await nguoiLam(prisma, req) })
        const schema = req.user?.storeSchema || 'default'
        for (const k of [`${schema}:inventory:*`, `${schema}:products:*`, `products:${schema}:*`]) cacheDel(k).catch(() => { })
        const { phieu, ...so } = kq
        const data = { id: phieu.id, code: phieu.code, ...so }
        res.json({ success: true, data: await xemGiaVon(req) ? data : boVon(data) })
    } catch (e) { baoLoi(res, e, 'chốt phiếu kiểm kho') }
})

router.post('/:id/huy', authMiddleware, LAM, async (req: AuthRequest, res: Response) => {
    try {
        const p = await docPhieu(req)
        await huyPhieuKiem(req.storePrisma, p.id)
        res.json({ success: true })
    } catch (e) { baoLoi(res, e, 'huỷ phiếu kiểm kho') }
})

export default router
