// ─────────────────────────────────────────────────────────────────────────────
//  /api/lich-thanh-toan — LỊCH THANH TOÁN CHO NHÀ CUNG CẤP (02/12/2026). Luật dựng lịch: lib/lichThanhToanNcc.ts.
//
//  CÔNG KHAI (không đăng nhập):
//    POST /xem  { ma, xemTruoc? } — trang kengi.vn/lich-thanh-toan/#<ma>. Giới hạn lượt theo IP. Sai mã / đã thu hồi /
//               NCC đã xoá / cửa hàng ngừng ⇒ CÙNG MỘT câu 404 (không cho dò cái nào đúng). `xemTruoc` = chủ shop
//               mở thử từ màn quản lý ⇒ không đếm vào lượt xem của NCC.
//  CHỦ SHOP (đăng nhập). Bật / đổi / thu hồi / lấy mã đòi `suppliers.edit` — đưa dữ liệu ra NGOÀI cửa hàng là việc
//  của người được sửa NCC, không phải ai xem được hạn thanh toán cũng chia sẻ được:
//    GET  /lien-ket                      — trạng thái liên kết mọi NCC (KHÔNG kèm mã) cho trang Hạn thanh toán
//    GET  /lien-ket/:supplierId          — liên kết (kèm mã) + bản xem trước ĐÚNG như NCC thấy (cùng docLichThanhToan)
//    POST /lien-ket/:supplierId          — bật: chưa có / đã thu hồi ⇒ mã MỚI; đang mở ⇒ trả lại mã cũ (bấm hai lần
//                                          không đẻ hai liên kết)
//    POST /lien-ket/:supplierId/doi-ma   — đổi mã: liên kết cũ chết ngay (gửi nhầm người / NCC đổi nhân viên)
//    POST /lien-ket/:supplierId/thu-hoi  — tắt
// ─────────────────────────────────────────────────────────────────────────────

import { Router, Request, Response } from 'express'
import rateLimit from 'express-rate-limit'
import { registryPrisma, getStorePrisma } from '../lib/prisma'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { requirePermission } from '../middleware/permissionMiddleware'
import { moTaLoi } from '../lib/gomLoi'
import { docLichThanhToan, tachMaChiaSe, ghepMaChiaSe, taoBiMat, bangLienKetChuaCo } from '../lib/lichThanhToanNcc'

const router = Router()

const KHONG_CON = 'Liên kết không đúng hoặc đã hết hiệu lực. Vui lòng liên hệ cửa hàng để nhận liên kết mới.'
const CHUA_SAN_SANG = 'Tính năng lịch thanh toán đang được cập nhật cho cửa hàng này — thử lại sau ít phút.'

const gioiHan = (phut: number, max: number, loi: string, chiDemLoi = false) => rateLimit({
    windowMs: phut * 60_000, max, standardHeaders: true, legacyHeaders: false,
    skipSuccessfulRequests: chiDemLoi,
    message: { success: false, error: loi },
})
const gioiHanXem = gioiHan(10, 60, 'Bạn tải trang quá nhiều lần — vui lòng thử lại sau 10 phút.')
/* Đếm riêng lượt SAI mã: mã 144 bit thì dò không nổi, nhưng đừng để ai gõ cửa vô hạn. */
const gioiHanSai = gioiHan(15, 20, 'Bạn nhập sai liên kết quá nhiều lần — vui lòng thử lại sau 15 phút.', true)

router.post('/xem', gioiHanXem, gioiHanSai, async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store')
    res.set('X-Robots-Tag', 'noindex, nofollow')
    const khongCon = () => { res.status(404).json({ success: false, error: KHONG_CON }) }
    try {
        const tach = tachMaChiaSe(req.body?.ma)
        if (!tach) return khongCon()
        const store: any = await registryPrisma.store.findUnique({
            where: { id: tach.storeId }, select: { id: true, name: true, schema: true, status: true },
        })
        if (!store || store.status !== 'active' || !store.schema || store.schema === 'pending') return khongCon()
        const prisma: any = getStorePrisma(store.schema)
        let lk: any = null
        try {
            lk = await prisma.lienKetLichNcc.findUnique({ where: { biMat: tach.biMat } })
        } catch (e) {
            // Cửa hàng chưa có bảng ⇒ chưa từng có liên kết nào ⇒ đúng là "không còn hiệu lực"
            if (bangLienKetChuaCo(e)) return khongCon()
            throw e
        }
        if (!lk || lk.thuHoiLuc) return khongCon()
        const lich = await docLichThanhToan(prisma, lk.supplierId)
        if (!lich) return khongCon()
        /* Tên + SĐT cửa hàng để NCC biết ai đang nợ mình và gọi ai. Đọc hỏng thì lùi về tên đăng ký — KHÔNG phải số
         * liệu nợ, thiếu nó trang vẫn đúng. */
        let cai: any = null
        try {
            cai = await prisma.storeSettings.findFirst({ select: { name: true, phone: true } })
        } catch (e) {
            console.error('[lich-thanh-toan/xem] không đọc được tên cửa hàng — dùng tên đăng ký:', moTaLoi(e))
        }
        if (!req.body?.xemTruoc) {
            try {
                await prisma.lienKetLichNcc.update({ where: { id: lk.id }, data: { soLanXem: { increment: 1 }, xemLanCuoi: new Date() } })
            } catch (e) {
                console.error('[lich-thanh-toan/xem] không ghi được lượt xem:', moTaLoi(e))
            }
        }
        res.json({
            success: true,
            data: {
                cuaHang: { ten: (cai?.name || '').trim() || store.name, soDienThoai: (cai?.phone || '').trim() || null },
                ...lich,
                capNhatLuc: new Date().toISOString(),
            },
        })
    } catch (err) {
        console.error('[lich-thanh-toan/xem]', moTaLoi(err))
        res.status(500).json({ success: false, error: 'Chưa tải được lịch thanh toán — vui lòng thử lại sau ít phút.' })
    }
})

// ─── Phần chủ shop ─────────────────────────────────────────────────────────────

const quyenChiaSe = requirePermission('suppliers.edit')

/** Store.id của phiên — CHỈ khi registry nói schema của cửa hàng đó đúng là schema phiên đang dùng. Lệch (phiên cũ,
 *  cửa hàng đổi schema) ⇒ null: mã ghép từ id ấy sẽ mở ra dữ liệu chỗ khác, thà không phát. */
async function idCuaHang(req: AuthRequest): Promise<string | null> {
    const storeId = req.user?.storeId
    const schema = req.user?.branchSchema || req.user?.storeSchema
    if (!storeId || !schema) return null
    const st: any = await registryPrisma.store.findUnique({ where: { id: storeId }, select: { id: true, schema: true } })
    return st && st.schema === schema ? st.id : null
}

async function tenNguoi(req: AuthRequest): Promise<string | null> {
    try {
        const u = await (req.storePrisma as any).user.findUnique({ where: { id: req.user!.userId }, select: { name: true } })
        return (u?.name || '').trim() || req.user?.email || null
    } catch {
        return req.user?.email || null
    }
}

function raLienKet(lk: any, storeId: string | null) {
    if (!lk) return null
    const dangMo = !lk.thuHoiLuc
    return {
        dangMo,
        ma: dangMo && storeId ? ghepMaChiaSe(storeId, lk.biMat) : null,
        moLuc: lk.moLuc, nguoiMo: lk.nguoiMo || null,
        thuHoiLuc: lk.thuHoiLuc || null, nguoiThuHoi: lk.nguoiThuHoi || null,
        soLanXem: lk.soLanXem || 0, xemLanCuoi: lk.xemLanCuoi || null,
    }
}

async function ghiNhatKy(req: AuthRequest, action: string, supplierId: string, chiTiet: Record<string, unknown>) {
    try {
        await (req.storePrisma as any).auditLog.create({
            data: {
                userId: req.user?.userId || null, userName: await tenNguoi(req),
                action, entity: 'Supplier', entityId: supplierId,
                details: JSON.stringify(chiTiet), ipAddress: req.ip || null,
            },
        })
    } catch (e) {
        console.error(`[lich-thanh-toan] không ghi được nhật ký ${action}:`, moTaLoi(e))
    }
}

const idHopLe = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(s)

function traLoi(res: Response, tag: string, e: any) {
    if (bangLienKetChuaCo(e)) { res.status(503).json({ success: false, error: CHUA_SAN_SANG }); return }
    console.error(`[lich-thanh-toan] ${tag}:`, moTaLoi(e))
    res.status(500).json({ success: false, error: 'Internal server error' })
}

/** Trạng thái liên kết mọi NCC (không kèm mã) — để trang Hạn thanh toán gắn nhãn "đã gửi lịch · NCC xem N lần". */
router.get('/lien-ket', authMiddleware, requirePermission('payment_due.view', 'import.view', 'suppliers.edit'), async (req: AuthRequest, res: Response) => {
    try {
        let ds: any[] = []
        try {
            ds = await (req.storePrisma as any).lienKetLichNcc.findMany({
                select: { supplierId: true, thuHoiLuc: true, moLuc: true, soLanXem: true, xemLanCuoi: true },
                take: 5000,
            })
        } catch (e) {
            if (bangLienKetChuaCo(e)) { res.json({ success: true, data: [], chuaSanSang: true }); return }
            throw e
        }
        res.json({
            success: true,
            data: ds.map(x => ({ supplierId: x.supplierId, dangMo: !x.thuHoiLuc, moLuc: x.moLuc, soLanXem: x.soLanXem || 0, xemLanCuoi: x.xemLanCuoi || null })),
        })
    } catch (e) { traLoi(res, 'GET /lien-ket', e) }
})

router.get('/lien-ket/:supplierId', authMiddleware, quyenChiaSe, async (req: AuthRequest, res: Response) => {
    try {
        const supplierId = req.params.supplierId
        if (!idHopLe(supplierId)) { res.status(400).json({ success: false, error: 'Mã NCC không hợp lệ' }); return }
        const prisma: any = req.storePrisma
        const xemTruoc = await docLichThanhToan(prisma, supplierId)
        if (!xemTruoc) { res.status(404).json({ success: false, error: 'Không tìm thấy nhà cung cấp' }); return }
        let lk: any = null
        let chuaSanSang = false
        try {
            lk = await prisma.lienKetLichNcc.findUnique({ where: { supplierId } })
        } catch (e) {
            if (!bangLienKetChuaCo(e)) throw e
            chuaSanSang = true
        }
        const storeId = lk && !lk.thuHoiLuc ? await idCuaHang(req) : null
        res.json({ success: true, data: { lienKet: raLienKet(lk, storeId), xemTruoc, chuaSanSang } })
    } catch (e) { traLoi(res, 'GET /lien-ket/:id', e) }
})

/** Ghi mã mới lên dòng của NCC (tạo dòng nếu chưa có). Hai lượt bấm cùng lúc ⇒ khoá duy nhất supplierId chặn dòng
 *  thứ hai (P2002) ⇒ trả lại dòng đã có. */
async function phatMaMoi(req: AuthRequest, supplierId: string, cu: any) {
    const prisma: any = req.storePrisma
    const data = {
        biMat: taoBiMat(), moLuc: new Date(), nguoiMo: await tenNguoi(req),
        thuHoiLuc: null, nguoiThuHoi: null, soLanXem: 0, xemLanCuoi: null,
    }
    if (cu) return prisma.lienKetLichNcc.update({ where: { id: cu.id }, data })
    try {
        return await prisma.lienKetLichNcc.create({ data: { supplierId, ...data } })
    } catch (e: any) {
        if (e?.code === 'P2002') return prisma.lienKetLichNcc.findUnique({ where: { supplierId } })
        throw e
    }
}

router.post('/lien-ket/:supplierId', authMiddleware, quyenChiaSe, async (req: AuthRequest, res: Response) => {
    try {
        const supplierId = req.params.supplierId
        if (!idHopLe(supplierId)) { res.status(400).json({ success: false, error: 'Mã NCC không hợp lệ' }); return }
        const prisma: any = req.storePrisma
        const storeId = await idCuaHang(req)
        if (!storeId) { res.status(409).json({ success: false, error: 'Phiên đăng nhập không gắn đúng cửa hàng — đăng nhập lại rồi thử lại.' }); return }
        const ncc = await prisma.supplier.findUnique({ where: { id: supplierId }, select: { id: true } })
        if (!ncc) { res.status(404).json({ success: false, error: 'Không tìm thấy nhà cung cấp' }); return }
        const cu = await prisma.lienKetLichNcc.findUnique({ where: { supplierId } })
        if (cu && !cu.thuHoiLuc) { res.json({ success: true, data: { lienKet: raLienKet(cu, storeId), moi: false } }); return }
        const lk = await phatMaMoi(req, supplierId, cu)
        await ghiNhatKy(req, 'lich_ncc_bat', supplierId, { batLai: !!cu })
        res.json({ success: true, data: { lienKet: raLienKet(lk, storeId), moi: true } })
    } catch (e) { traLoi(res, 'POST /lien-ket/:id', e) }
})

router.post('/lien-ket/:supplierId/doi-ma', authMiddleware, quyenChiaSe, async (req: AuthRequest, res: Response) => {
    try {
        const supplierId = req.params.supplierId
        if (!idHopLe(supplierId)) { res.status(400).json({ success: false, error: 'Mã NCC không hợp lệ' }); return }
        const prisma: any = req.storePrisma
        const storeId = await idCuaHang(req)
        if (!storeId) { res.status(409).json({ success: false, error: 'Phiên đăng nhập không gắn đúng cửa hàng — đăng nhập lại rồi thử lại.' }); return }
        const cu = await prisma.lienKetLichNcc.findUnique({ where: { supplierId } })
        if (!cu || cu.thuHoiLuc) { res.status(409).json({ success: false, error: 'Liên kết đang tắt — bấm "Bật liên kết" để tạo liên kết mới.' }); return }
        const lk = await phatMaMoi(req, supplierId, cu)
        await ghiNhatKy(req, 'lich_ncc_doi_ma', supplierId, { soLanXemMaCu: cu.soLanXem || 0 })
        res.json({ success: true, data: { lienKet: raLienKet(lk, storeId) } })
    } catch (e) { traLoi(res, 'POST /lien-ket/:id/doi-ma', e) }
})

router.post('/lien-ket/:supplierId/thu-hoi', authMiddleware, quyenChiaSe, async (req: AuthRequest, res: Response) => {
    try {
        const supplierId = req.params.supplierId
        if (!idHopLe(supplierId)) { res.status(400).json({ success: false, error: 'Mã NCC không hợp lệ' }); return }
        const prisma: any = req.storePrisma
        const cu = await prisma.lienKetLichNcc.findUnique({ where: { supplierId } })
        if (!cu || cu.thuHoiLuc) { res.json({ success: true, data: { lienKet: raLienKet(cu, null), daTatTuTruoc: true } }); return }
        const lk = await prisma.lienKetLichNcc.update({
            where: { id: cu.id }, data: { thuHoiLuc: new Date(), nguoiThuHoi: await tenNguoi(req) },
        })
        await ghiNhatKy(req, 'lich_ncc_thu_hoi', supplierId, { soLanXem: cu.soLanXem || 0 })
        res.json({ success: true, data: { lienKet: raLienKet(lk, null) } })
    } catch (e) { traLoi(res, 'POST /lien-ket/:id/thu-hoi', e) }
})

export default router
