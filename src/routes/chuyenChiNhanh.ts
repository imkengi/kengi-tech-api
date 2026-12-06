/**
 * /api/chuyen-chi-nhanh — CHUYỂN HÀNG GIỮA CHI NHÁNH (phương án A, chủ shop chốt 06/12/2026). Lõi: lib/chuyenChiNhanh.ts.
 *
 *   GET  /chi-nhanh                    chi nhánh đang hoạt động + chi nhánh gửi được + chi nhánh của người gọi
 *   GET  /ton?chiNhanhId=&ma=a,b       tồn CÓ THỂ GỬI của một chi nhánh (≤ 200 mã)
 *   GET  /                             danh sách: trangThai, huong (di | den), chiNhanhId, tuNgay / denNgay (ngày VN), q (mã phiếu),
 *                                      trang, soDong (≤ 100); kèm choNhan = số phiếu đang chuyển ĐẾN chi nhánh đang xem
 *   GET  /:id                          chi tiết + dòng hàng
 *   POST /                             GỬI  { tuChiNhanhId?, denChiNhanhId, ghiChu?, items: [{ productId, quantity }] }
 *   POST /:id/nhan                     NHẬN { items?: [{ itemId, receivedQuantity }] } — không gửi dòng nào = nhận đủ
 *   POST /:id/huy                      HUỶ phiếu đang chuyển { lyDo? } — hàng về lại chi nhánh gửi
 *
 * Quyền: xem = inventory.view | inventory.transfer | inventory.receive; gửi + huỷ = inventory.transfer; nhận = inventory.transfer
 * | inventory.receive. Chi nhánh (canAccessBranch — admin / quản lý / người ở chi nhánh chính qua hết): người ở chi nhánh phụ chỉ
 * gửi TỪ và huỷ phiếu CỦA chi nhánh mình, chỉ nhận phiếu gửi ĐẾN chi nhánh mình, chỉ thấy phiếu có chi nhánh mình ở một đầu.
 */
import { Router, Response } from 'express'
import { authMiddleware, AuthRequest, canAccessBranch, diDuocMoiChiNhanh } from '../middleware/auth'
import { requirePermission } from '../middleware/permissionMiddleware'
import { errorDetail } from '../lib/errorResponse'
import { cacheDel } from '../lib/cache'
import { getOrCreateDefaultWarehouse } from '../lib/warehouseHelper'
import { baoPhieuChuyen } from '../lib/baoChuyenChiNhanh'
import {
    guiHang, nhanHang, huyPhieu, taiPhieu, docSoNhan, gopDongChuyen, tonTaiChiNhanh, LoiChuyenChiNhanh,
    LY_DO_CHUYEN_CHI_NHANH, TT_DANG_CHUYEN, TT_DA_NHAN, TT_DA_HUY,
} from '../lib/chuyenChiNhanh'

const router = Router()

const XEM = requirePermission('inventory.view', 'inventory.transfer', 'inventory.receive')
const GUI = requirePermission('inventory.transfer')
const NHAN = requirePermission('inventory.transfer', 'inventory.receive')
/** Phiếu vài trăm dòng × vài câu mỗi dòng — 5 giây mặc định của Prisma không đủ (cùng mức phiếu nhập hàng). */
const GIAO_DICH = { timeout: 60000, maxWait: 15000 }
const TRANG_THAI = [TT_DANG_CHUYEN, TT_DA_NHAN, TT_DA_HUY]
const NHAN_TRANG_THAI: Record<string, string> = { [TT_DANG_CHUYEN]: 'Đang chuyển', [TT_DA_NHAN]: 'Đã nhận', [TT_DA_HUY]: 'Đã huỷ' }

async function nguoiLam(prisma: any, req: AuthRequest) {
    const u = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { name: true } }).catch(() => null)
    return { id: req.user?.userId || null, ten: u?.name || req.user?.email || 'Nhân viên' }
}

function baoLoi(res: Response, e: any, viec: string) {
    if (e instanceof LoiChuyenChiNhanh) return res.status(e.http).json({ success: false, error: e.message })
    console.error(`[chuyen-chi-nhanh] ${viec}:`, e?.message || e)
    return res.status(500).json({ success: false, error: `Không ${viec} được — thử lại. Nếu lặp lại, chụp màn hình gửi hỗ trợ.`, detail: errorDetail(e) })
}

function xoaDem(req: AuthRequest) {
    const schema = req.user?.storeSchema || 'default'
    cacheDel(`${schema}:inventory:*`).catch(() => { })
    cacheDel(`${schema}:products:*`).catch(() => { })
    cacheDel(`products:${schema}:*`).catch(() => { })
}

/** 'YYYY-MM-DD' theo NGÀY VIỆT NAM → mốc tuyệt đối đầu / cuối ngày (không phụ thuộc múi giờ máy chủ). Sai dạng ⇒ null. */
export function ngayVN(s: any, cuoiNgay: boolean): Date | null {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? '').trim())
    if (!m) return null
    const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${cuoiNgay ? '23:59:59.999' : '00:00:00.000'}+07:00`)
    return Number.isNaN(d.getTime()) ? null : d
}

type TenCn = (id: string | null | undefined) => { id: string | null; name: string; laChiNhanhChinh: boolean }

async function bangTenChiNhanh(prisma: any): Promise<TenCn> {
    const ds: any[] = await prisma.branch.findMany({ select: { id: true, name: true, isMainBranch: true } })
    const m = new Map<string, any>(ds.map(b => [b.id, b]))
    return (id) => {
        const b = id ? m.get(id) : null
        return { id: id || null, name: b?.name || (id ? 'Chi nhánh đã xoá' : '—'), laChiNhanhChinh: b?.isMainBranch === true }
    }
}

function dangPhieu(p: any, tenCn: TenCn, coDong: boolean) {
    const items: any[] = p.items || []
    // Danh sách cũng nạp hai cột số của từng dòng (gửi / thực nhận) ⇒ phiếu nhận THIẾU hiện ngay trên danh sách, không phải mở từng phiếu
    const daNhan = p.status === TT_DA_NHAN && items.length > 0
    const tongNhan = daNhan ? items.reduce((t, i) => t + (i.receivedQuantity ?? i.quantity), 0) : null
    return {
        id: p.id,
        code: p.code,
        status: p.status,
        trangThai: NHAN_TRANG_THAI[p.status] || p.status,
        tuChiNhanh: tenCn(p.fromWarehouse?.branchId || p.branchId),
        denChiNhanh: tenCn(p.toWarehouse?.branchId),
        totalQuantity: p.totalQuantity,
        soDong: p._count?.items ?? items.length,
        tongNhan,
        thieu: tongNhan == null ? null : p.totalQuantity - tongNhan,
        notes: p.notes,
        userName: p.userName,
        createdAt: p.createdAt,
        receivedAt: p.receivedAt ?? null,
        receivedByName: p.receivedByName ?? null,
        ...(coDong ? {
            items: items.map(i => ({
                id: i.id, productId: i.productId, productName: i.productName, productSku: i.productSku,
                quantity: i.quantity, receivedQuantity: i.receivedQuantity ?? null,
            })),
        } : {}),
    }
}

// ─── GET /chi-nhanh ────────────────────────────────────────────────────────────
router.get('/chi-nhanh', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const ds: any[] = await prisma.branch.findMany({
            select: { id: true, name: true, code: true, isMainBranch: true, status: true, address: true, phone: true },
            orderBy: [{ isMainBranch: 'desc' }, { name: 'asc' }],
        })
        const hoatDong = ds.filter(b => b.status === 'active')
        res.json({
            success: true,
            data: {
                chiNhanh: hoatDong.map(b => ({
                    id: b.id, name: b.name, code: b.code, laChiNhanhChinh: b.isMainBranch === true,
                    // in phiếu chuyển (06/12/2026): ô "Từ / Đến" ghi địa chỉ, SĐT chi nhánh
                    diaChi: b.address ?? null, dienThoai: b.phone ?? null,
                    guiTuDuoc: canAccessBranch(req, b.id),
                })),
                chiNhanhCuaToi: req.user?.branchId || ds.find(b => b.isMainBranch)?.id || null,
                duocChuyen: hoatDong.length >= 2,
            },
        })
    } catch (e) { baoLoi(res, e, 'đọc danh sách chi nhánh') }
})

// ─── GET /ton ──────────────────────────────────────────────────────────────────
router.get('/ton', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const cnId = String(req.query.chiNhanhId || '').trim()
        const ma = [...new Set(String(req.query.ma || '').split(',').map(s => s.trim()).filter(Boolean))]
        if (!cnId) return res.status(400).json({ success: false, error: 'Thiếu chi nhánh (chiNhanhId)' })
        if (ma.length > 200) return res.status(400).json({ success: false, error: 'Tối đa 200 mã mỗi lần' })
        if (!canAccessBranch(req, cnId)) return res.status(403).json({ success: false, error: 'Bạn không xem được tồn của chi nhánh này' })
        const br = await prisma.branch.findUnique({ where: { id: cnId }, select: { id: true, name: true, isMainBranch: true } })
        if (!br) return res.status(404).json({ success: false, error: 'Không tìm thấy chi nhánh' })
        const m = await tonTaiChiNhanh(prisma, { id: br.id, name: br.name, laChiNhanhChinh: br.isMainBranch === true }, ma)
        res.json({ success: true, data: Object.fromEntries(m) })
    } catch (e) { baoLoi(res, e, 'đọc tồn chi nhánh') }
})

// ─── GET / ─────────────────────────────────────────────────────────────────────
router.get('/', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const q = req.query
        /* chiNhanhId rỗng = ô «Tất cả chi nhánh». Web/app chỉ hiện ô đó cho người đi được mọi chi nhánh, nên chỉ người CHỈ đi
         * được chi nhánh mình mới bị ép về chi nhánh đang đứng. Trước 06/12 chiều cả chủ shop đã ĐỔI sang chi nhánh phụ cũng bị
         * ép ⇒ ô ghi «Tất cả chi nhánh» mà danh sách chỉ có phiếu của chi nhánh đang đứng. */
        const cnNguoi = diDuocMoiChiNhanh(req) ? '' : String(req.user?.branchId || '')
        const cn = String(q.chiNhanhId || '').trim() || cnNguoi
        if (cn && !canAccessBranch(req, cn)) {
            return res.status(403).json({ success: false, error: 'Bạn không xem được phiếu chuyển của chi nhánh này' })
        }
        const where: any = { reason: LY_DO_CHUYEN_CHI_NHANH }
        const trangThai = String(q.trangThai || '').trim()
        if (trangThai) {
            if (!TRANG_THAI.includes(trangThai)) return res.status(400).json({ success: false, error: `Trạng thái không hợp lệ: ${trangThai}` })
            where.status = trangThai
        }
        if (cn) {
            const di = { fromWarehouse: { is: { branchId: cn } } }
            const den = { toWarehouse: { is: { branchId: cn } } }
            const huong = String(q.huong || '').trim()
            if (huong === 'di') Object.assign(where, di)
            else if (huong === 'den') Object.assign(where, den)
            else where.OR = [di, den]
        }
        const tuNgay = ngayVN(q.tuNgay, false), denNgay = ngayVN(q.denNgay, true)
        if (tuNgay || denNgay) where.createdAt = { ...(tuNgay ? { gte: tuNgay } : {}), ...(denNgay ? { lte: denNgay } : {}) }
        const ma = String(q.q || '').trim()
        if (ma) where.code = { contains: ma, mode: 'insensitive' }
        const soDong = Math.min(100, Math.max(1, parseInt(String(q.soDong || '30'), 10) || 30))
        const trang = Math.max(1, parseInt(String(q.trang || '1'), 10) || 1)

        // Tuần tự — pool prod một kết nối
        const ds: any[] = await prisma.stockTransfer.findMany({
            where,
            include: {
                fromWarehouse: { select: { branchId: true } },
                toWarehouse: { select: { branchId: true } },
                _count: { select: { items: true } },
                items: { select: { quantity: true, receivedQuantity: true } },
            },
            orderBy: { createdAt: 'desc' },
            skip: (trang - 1) * soDong,
            take: soDong,
        })
        const tong = await prisma.stockTransfer.count({ where })
        const choNhan = await prisma.stockTransfer.count({
            where: {
                reason: LY_DO_CHUYEN_CHI_NHANH, status: TT_DANG_CHUYEN,
                ...(cn ? { toWarehouse: { is: { branchId: cn } } } : {}),
            },
        })
        const tenCn = await bangTenChiNhanh(prisma)
        res.json({
            success: true,
            data: { items: ds.map(p => dangPhieu(p, tenCn, false)), tong, trang, soDong, choNhan, chiNhanhXem: cn ? tenCn(cn) : null },
        })
    } catch (e) { baoLoi(res, e, 'đọc danh sách phiếu chuyển') }
})

// ─── GET /:id ──────────────────────────────────────────────────────────────────
router.get('/:id', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const t = await taiPhieu(prisma, String(req.params.id))
        if (!t || !(canAccessBranch(req, t.tu.id) || canAccessBranch(req, t.den.id))) {
            return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu chuyển hàng' })
        }
        res.json({ success: true, data: dangPhieu(t.phieu, await bangTenChiNhanh(prisma), true) })
    } catch (e) { baoLoi(res, e, 'đọc phiếu chuyển') }
})

// ─── POST / — GỬI ──────────────────────────────────────────────────────────────
router.post('/', authMiddleware, GUI, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const b = req.body || {}
        gopDongChuyen(b.items)   // sai dòng ⇒ 400 trước khi đụng gì
        const ds: any[] = await prisma.branch.findMany({ select: { id: true, name: true, isMainBranch: true, status: true } })
        const tuId = String(b.tuChiNhanhId || req.user?.branchId || ds.find(c => c.isMainBranch)?.id || '').trim()
        const denId = String(b.denChiNhanhId || '').trim()
        const tu = ds.find(c => c.id === tuId)
        const den = ds.find(c => c.id === denId)
        if (!tu) return res.status(400).json({ success: false, error: 'Không xác định được chi nhánh gửi' })
        if (!den) return res.status(400).json({ success: false, error: 'Chọn chi nhánh nhận hàng' })
        if (tu.id === den.id) return res.status(400).json({ success: false, error: 'Chi nhánh gửi và chi nhánh nhận phải khác nhau' })
        if (tu.status !== 'active') return res.status(400).json({ success: false, error: `${tu.name} đã ngừng hoạt động — không gửi hàng đi được` })
        if (den.status !== 'active') return res.status(400).json({ success: false, error: `${den.name} đã ngừng hoạt động — không nhận hàng được` })
        if (!canAccessBranch(req, tu.id)) return res.status(403).json({ success: false, error: 'Bạn chỉ gửi được hàng từ chi nhánh của mình' })

        const gonTu = { id: tu.id, name: tu.name, laChiNhanhChinh: tu.isMainBranch === true }
        const gonDen = { id: den.id, name: den.name, laChiNhanhChinh: den.isMainBranch === true }
        /* Kho chính hai đầu tạo TRƯỚC, NGOÀI giao dịch (như trả hàng nhập lại kho): tạo kho đụng mã trong giao dịch Postgres là
         * huỷ cả giao dịch. Bên trong guiHang gọi lại chỉ còn tìm thấy. */
        await getOrCreateDefaultWarehouse(prisma, gonTu.id, gonTu.name)
        await getOrCreateDefaultWarehouse(prisma, gonDen.id, gonDen.name)
        const nguoi = await nguoiLam(prisma, req)
        const phieu = await prisma.$transaction(
            (tx: any) => guiHang(tx, { tu: gonTu, den: gonDen, dong: b.items, ghiChu: b.ghiChu ?? b.notes ?? null, nguoi }),
            GIAO_DICH,
        )
        xoaDem(req)
        console.log(`[chuyen-chi-nhanh] ${phieu.code}: ${gonTu.name} → ${gonDen.name}, ${phieu.totalQuantity} sp / ${phieu.items?.length ?? 0} mã — ${nguoi.ten}`)
        const t = await taiPhieu(prisma, phieu.id)
        res.status(201).json({ success: true, data: dangPhieu(t ? t.phieu : phieu, await bangTenChiNhanh(prisma), true) })
        // Báo chi nhánh nhận (tin + push tới máy người làm ở đó) — SAU khi trả lời, không bao giờ ném (lib/baoChuyenChiNhanh)
        void baoPhieuChuyen(prisma, 'gui', {
            code: phieu.code, tu: gonTu, den: gonDen, soMa: phieu.items?.length ?? 0, tongSl: Number(phieu.totalQuantity) || 0, nguoi: nguoi.ten,
        }, req.user?.userId)
    } catch (e) { baoLoi(res, e, 'gửi hàng') }
})

// ─── POST /:id/nhan — NHẬN ─────────────────────────────────────────────────────
router.post('/:id/nhan', authMiddleware, NHAN, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const t = await taiPhieu(prisma, String(req.params.id))
        if (!t || !(canAccessBranch(req, t.tu.id) || canAccessBranch(req, t.den.id))) {
            return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu chuyển hàng' })
        }
        if (!canAccessBranch(req, t.den.id)) {
            return res.status(403).json({ success: false, error: `Chỉ ${t.den.name} (chi nhánh nhận) mới bấm nhận phiếu này` })
        }
        if (t.phieu.status !== TT_DANG_CHUYEN) {
            return res.status(409).json({ success: false, error: `Phiếu ${t.phieu.code} ${(NHAN_TRANG_THAI[t.phieu.status] || t.phieu.status).toLowerCase()} — không nhận được nữa` })
        }
        const soNhan = docSoNhan(t.phieu.items, req.body?.items)
        const nguoi = await nguoiLam(prisma, req)
        const kq = await prisma.$transaction(
            (tx: any) => nhanHang(tx, { phieu: t.phieu, tu: t.tu, den: t.den, soNhan, nguoi }),
            GIAO_DICH,
        )
        xoaDem(req)
        console.log(`[chuyen-chi-nhanh] ${t.phieu.code}: ${t.den.name} nhận ${kq.nhan}${kq.thieu ? `, thiếu ${kq.thieu} trả về ${t.tu.name}` : ''} — ${nguoi.ten}`)
        const sau = await taiPhieu(prisma, t.phieu.id)
        res.json({ success: true, data: { ...dangPhieu(sau ? sau.phieu : t.phieu, await bangTenChiNhanh(prisma), true), ketQua: kq } })
        // Nhận THIẾU ⇒ báo chi nhánh gửi: phần thiếu đã tự về lại kho của họ, cần soát hàng thực tế
        if (Number(kq.thieu) > 0) {
            void baoPhieuChuyen(prisma, 'nhan_thieu', {
                code: t.phieu.code, tu: t.tu, den: t.den, soMa: t.phieu.items?.length ?? 0,
                tongSl: Number(t.phieu.totalQuantity) || 0, thieu: Number(kq.thieu) || 0, nguoi: nguoi.ten,
            }, req.user?.userId)
        }
    } catch (e) { baoLoi(res, e, 'nhận hàng') }
})

// ─── POST /:id/huy — HUỶ ───────────────────────────────────────────────────────
router.post('/:id/huy', authMiddleware, GUI, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const t = await taiPhieu(prisma, String(req.params.id))
        if (!t || !(canAccessBranch(req, t.tu.id) || canAccessBranch(req, t.den.id))) {
            return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu chuyển hàng' })
        }
        if (!canAccessBranch(req, t.tu.id)) {
            return res.status(403).json({ success: false, error: `Chỉ ${t.tu.name} (chi nhánh gửi) mới huỷ được phiếu này` })
        }
        if (t.phieu.status !== TT_DANG_CHUYEN) {
            return res.status(409).json({ success: false, error: `Phiếu ${t.phieu.code} ${(NHAN_TRANG_THAI[t.phieu.status] || t.phieu.status).toLowerCase()} — không huỷ được nữa` })
        }
        const nguoi = await nguoiLam(prisma, req)
        const tra = await prisma.$transaction(
            (tx: any) => huyPhieu(tx, { phieu: t.phieu, tu: t.tu, nguoi, lyDo: req.body?.lyDo ?? null }),
            GIAO_DICH,
        )
        xoaDem(req)
        console.log(`[chuyen-chi-nhanh] ${t.phieu.code}: huỷ, ${tra} sp về lại ${t.tu.name} — ${nguoi.ten}`)
        const sau = await taiPhieu(prisma, t.phieu.id)
        res.json({ success: true, data: dangPhieu(sau ? sau.phieu : t.phieu, await bangTenChiNhanh(prisma), true) })
        // Huỷ ⇒ báo chi nhánh nhận khỏi chờ
        void baoPhieuChuyen(prisma, 'huy', {
            code: t.phieu.code, tu: t.tu, den: t.den, soMa: t.phieu.items?.length ?? 0, tongSl: Number(t.phieu.totalQuantity) || 0, nguoi: nguoi.ten,
        }, req.user?.userId)
    } catch (e) { baoLoi(res, e, 'huỷ phiếu chuyển') }
})

export default router
