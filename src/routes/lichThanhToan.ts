// ─────────────────────────────────────────────────────────────────────────────
//  /api/lich-thanh-toan — LỊCH THANH TOÁN CHO NHÀ CUNG CẤP (02/12/2026). Luật dựng lịch + mã: lib/lichThanhToanNcc.ts.
//
//  CÔNG KHAI (không đăng nhập):
//    POST /xem  { maNcc, maBiMat } — NCC gõ ở kengi.vn/lich-thanh-toan (chủ shop: "nó sẽ nhập mã NCC và mã bí mật để
//               xem"). Sai mã NCC / sai mã bí mật / đã thu hồi / NCC đã xoá / cửa hàng ngừng ⇒ CÙNG MỘT câu 404 (không
//               cho dò cái nào đúng). Sai mã bí mật đủ lượt ⇒ mã NCC đó tạm khoá, 429 kèm giờ mở.
//    POST /xem  { ma, xemTruoc? } — mã chia sẻ <Store.id>.<bí mật 144 bit> sau dấu # (bản đầu): "Mở thử" của chủ shop
//               (`xemTruoc` ⇒ không đếm vào lượt xem của NCC) và liên kết lỡ gửi trước khi có mã NCC.
//    Hai tầng giới hạn lượt theo IP (mọi lượt + lượt hỏng) đứng trước cả hai lối.
//  CHỦ SHOP (đăng nhập). Bật / đổi / thu hồi / lấy mã đòi `suppliers.edit` — đưa dữ liệu ra NGOÀI cửa hàng là việc
//  của người được sửa NCC, không phải ai xem được hạn thanh toán cũng chia sẻ được:
//    GET  /lien-ket                      — trạng thái mọi NCC (KHÔNG kèm mã) cho trang Hạn thanh toán
//    GET  /lien-ket/:supplierId          — mã NCC + mã bí mật + bản xem trước ĐÚNG như NCC thấy (cùng docLichThanhToan)
//    POST /lien-ket/:supplierId          — bật: chưa có / đã thu hồi ⇒ mã MỚI; đang mở ⇒ trả lại mã cũ (bấm hai lần
//                                          không đẻ hai bộ mã)
//    POST /lien-ket/:supplierId/doi-ma   — đổi mã: mã NCC + mã bí mật + liên kết cũ chết ngay, xoá khoá / bộ đếm sai
//    POST /lien-ket/:supplierId/thu-hoi  — tắt
// ─────────────────────────────────────────────────────────────────────────────

import { Router, Request, Response } from 'express'
import rateLimit from 'express-rate-limit'
import { registryPrisma, getStorePrisma } from '../lib/prisma'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { requirePermission } from '../middleware/permissionMiddleware'
import { moTaLoi } from '../lib/gomLoi'
import {
    docLichThanhToan, tachMaChiaSe, ghepMaChiaSe, taoBiMat, bangLienKetChuaCo, cotLienKetChuaCo, lienKetChuaMigrate,
    taoMaNcc, taoMaBiMat, chuanMaNcc, chuanMaBiMat, theCuaHang, thuMaBiMat,
} from '../lib/lichThanhToanNcc'

const router = Router()

const KHONG_CON = 'Liên kết không đúng hoặc đã hết hiệu lực. Vui lòng liên hệ cửa hàng để nhận liên kết mới.'
const SAI_MA = 'Mã NCC hoặc mã bí mật không đúng. Kiểm tra lại tin nhắn cửa hàng gửi, hoặc liên hệ cửa hàng để nhận mã mới.'
const CHUA_SAN_SANG = 'Tính năng lịch thanh toán đang được cập nhật cho cửa hàng này — thử lại sau ít phút.'

const gioiHan = (phut: number, max: number, loi: string, chiDemLoi = false) => rateLimit({
    windowMs: phut * 60_000, max, standardHeaders: true, legacyHeaders: false,
    skipSuccessfulRequests: chiDemLoi,
    message: { success: false, error: loi },
})
const gioiHanXem = gioiHan(10, 60, 'Bạn tải trang quá nhiều lần — vui lòng thử lại sau 10 phút.')
/* Đếm riêng lượt HỎNG theo IP (sai mã, bị khoá). Mỗi mã NCC còn bộ khoá riêng trên CSDL (thuMaBiMat) — tầng này chặn
 * một máy gõ cửa hàng loạt mã NCC khác nhau. */
const gioiHanSai = gioiHan(15, 20, 'Bạn nhập sai mã quá nhiều lần — vui lòng thử lại sau 15 phút.', true)

/** "10:15 ngày 02/12" giờ VN — câu khoá cho NCC đọc. */
function gioPhutVN(d: Date): string {
    const t = new Date(d.getTime() + 7 * 3_600_000)
    const p = (n: number) => String(n).padStart(2, '0')
    return `${p(t.getUTCHours())}:${p(t.getUTCMinutes())} ngày ${p(t.getUTCDate())}/${p(t.getUTCMonth() + 1)}`
}

/** Gửi lịch của dòng liên kết `lk`. NCC đã xoá ⇒ false (người gọi trả câu 404 chung). */
async function guiLich(res: Response, tenDangKy: string, prisma: any, lk: any, demLuot: boolean): Promise<boolean> {
    const lich = await docLichThanhToan(prisma, lk.supplierId)
    if (!lich) return false
    /* Tên + SĐT cửa hàng để NCC biết ai đang nợ mình và gọi ai. Đọc hỏng thì lùi về tên đăng ký — KHÔNG phải số liệu
     * nợ, thiếu nó trang vẫn đúng. */
    let cai: any = null
    try {
        cai = await prisma.storeSettings.findFirst({ select: { name: true, phone: true } })
    } catch (e) {
        console.error('[lich-thanh-toan/xem] không đọc được tên cửa hàng — dùng tên đăng ký:', moTaLoi(e))
    }
    if (demLuot) {
        try {
            await prisma.lienKetLichNcc.update({ where: { id: lk.id }, data: { soLanXem: { increment: 1 }, xemLanCuoi: new Date() } })
        } catch (e) {
            console.error('[lich-thanh-toan/xem] không ghi được lượt xem:', moTaLoi(e))
        }
    }
    res.json({
        success: true,
        data: {
            cuaHang: { ten: (cai?.name || '').trim() || tenDangKy, soDienThoai: (cai?.phone || '').trim() || null },
            ...lich,
            capNhatLuc: new Date().toISOString(),
        },
    })
    return true
}

/** Tìm dòng liên kết đang mở theo mã NCC: thẻ 2 ký tự đầu ⇒ (các) cửa hàng mang thẻ đó ⇒ tra trong từng cửa hàng. */
async function timTheoMaNcc(maNcc: string): Promise<{ tenDangKy: string; prisma: any; lk: any } | null> {
    const the = maNcc.slice(0, 2)
    // Tên biến RIÊNG (không `ds`): check:cotma gán tên biến theo model trong cả tệp — trùng `ds` của GET /lien-ket là báo oan
    const cacCuaHang: any[] = await registryPrisma.store.findMany({ where: { status: 'active' }, select: { id: true, name: true, schema: true } })
    for (const st of cacCuaHang) {
        if (!st.schema || st.schema === 'pending' || theCuaHang(st.id) !== the) continue
        const prisma: any = getStorePrisma(st.schema)
        let lk: any = null
        try {
            lk = await prisma.lienKetLichNcc.findUnique({ where: { maNcc } })
        } catch (e) {
            if (lienKetChuaMigrate(e)) continue   // chưa có bảng / cột ⇒ cửa hàng này chưa từng phát mã NCC nào
            throw e
        }
        if (lk && !lk.thuHoiLuc) return { tenDangKy: st.name, prisma, lk }
    }
    return null
}

async function xemBangMaNcc(req: Request, res: Response) {
    const sai = () => { res.status(404).json({ success: false, error: SAI_MA }) }
    const maNcc = chuanMaNcc(req.body?.maNcc)
    const maBiMat = chuanMaBiMat(req.body?.maBiMat)
    if (!maNcc || !maBiMat) return sai()
    const tim = await timTheoMaNcc(maNcc)
    if (!tim) return sai()
    const kq = await thuMaBiMat(tim.prisma, tim.lk, maBiMat)
    if (!kq.ok) {
        if (!kq.khoaDen) return sai()
        res.status(429).json({
            success: false,
            error: `Nhập sai mã bí mật nhiều lần — mã NCC này tạm khoá đến ${gioPhutVN(kq.khoaDen)} (giờ Việt Nam). Cần xem gấp, vui lòng liên hệ cửa hàng.`,
            khoaDen: kq.khoaDen.toISOString(),
        })
        return
    }
    if (!(await guiLich(res, tim.tenDangKy, tim.prisma, tim.lk, true))) sai()
}

async function xemBangLienKet(req: Request, res: Response) {
    const khongCon = () => { res.status(404).json({ success: false, error: KHONG_CON }) }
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
        if (cotLienKetChuaCo(e)) { res.status(503).json({ success: false, error: CHUA_SAN_SANG }); return }
        throw e
    }
    if (!lk || lk.thuHoiLuc) return khongCon()
    if (!(await guiLich(res, store.name, prisma, lk, !req.body?.xemTruoc))) khongCon()
}

router.post('/xem', gioiHanXem, gioiHanSai, async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store')
    res.set('X-Robots-Tag', 'noindex, nofollow')
    try {
        const b = req.body || {}
        if (b.maNcc !== undefined || b.maBiMat !== undefined) await xemBangMaNcc(req, res)
        else await xemBangLienKet(req, res)
    } catch (err) {
        console.error('[lich-thanh-toan/xem]', moTaLoi(err))
        res.status(500).json({ success: false, error: 'Chưa tải được lịch thanh toán — vui lòng thử lại sau ít phút.' })
    }
})

// ─── Phần chủ shop ─────────────────────────────────────────────────────────────

const quyenChiaSe = requirePermission('suppliers.edit')

/** Cửa hàng của phiên — CHỈ khi registry nói schema của cửa hàng đó đúng là schema phiên đang dùng. Lệch (phiên cũ,
 *  cửa hàng đổi schema) ⇒ null: mã ghép / thẻ tính từ id ấy sẽ mở ra dữ liệu chỗ khác, thà không phát. */
async function cuaHangPhien(req: AuthRequest): Promise<{ id: string; name: string } | null> {
    const storeId = req.user?.storeId
    const schema = req.user?.branchSchema || req.user?.storeSchema
    if (!storeId || !schema) return null
    const st: any = await registryPrisma.store.findUnique({ where: { id: storeId }, select: { id: true, name: true, schema: true } })
    return st && st.schema === schema ? { id: st.id, name: st.name } : null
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
    const coMa = dangMo && !!storeId
    const khoaDen = lk.khoaDen && new Date(lk.khoaDen).getTime() > Date.now() ? lk.khoaDen : null
    return {
        dangMo,
        ma: coMa ? ghepMaChiaSe(storeId as string, lk.biMat) : null,
        maNcc: coMa && lk.maNcc ? lk.maNcc : null,
        maBiMat: coMa && lk.maBiMat ? lk.maBiMat : null,
        moLuc: lk.moLuc, nguoiMo: lk.nguoiMo || null,
        thuHoiLuc: lk.thuHoiLuc || null, nguoiThuHoi: lk.nguoiThuHoi || null,
        soLanXem: lk.soLanXem || 0, xemLanCuoi: lk.xemLanCuoi || null,
        tongLanSai: lk.tongLanSai || 0, saiLanCuoi: lk.saiLanCuoi || null, khoaDen,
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
    if (lienKetChuaMigrate(e)) { res.status(503).json({ success: false, error: CHUA_SAN_SANG }); return }
    console.error(`[lich-thanh-toan] ${tag}:`, moTaLoi(e))
    res.status(500).json({ success: false, error: 'Internal server error' })
}

/** Dòng bật TRƯỚC khi có mã NCC (bản đầu chỉ có liên kết) ⇒ cấp mã NCC + mã bí mật, GIỮ liên kết cũ. Điều kiện
 *  maNcc = null ⇒ hai lượt cùng lúc không ghi đè mã của nhau (lượt sau đọc lại mã lượt trước đã cấp). */
async function boSungMa(prisma: any, lk: any, storeId: string) {
    if (!lk || lk.thuHoiLuc || (lk.maNcc && lk.maBiMat)) return lk
    for (let lan = 0; lan < 3; lan++) {
        try {
            await prisma.lienKetLichNcc.updateMany({ where: { id: lk.id, maNcc: null }, data: { maNcc: taoMaNcc(storeId), maBiMat: taoMaBiMat() } })
            return (await prisma.lienKetLichNcc.findUnique({ where: { id: lk.id } })) || lk
        } catch (e: any) {
            if (e?.code !== 'P2002') throw e   // trùng mã NCC với dòng khác (gần như không thể) ⇒ ra mã khác
        }
    }
    return lk
}

/** Ghi bộ mã mới lên dòng của NCC (tạo dòng nếu chưa có). Hai lượt bấm cùng lúc ⇒ khoá duy nhất supplierId chặn dòng
 *  thứ hai (P2002) ⇒ trả lại dòng đã có. Trùng mã NCC / bí mật với dòng khác ⇒ ra mã khác, thử lại. */
async function phatMaMoi(req: AuthRequest, supplierId: string, cu: any, storeId: string) {
    const prisma: any = req.storePrisma
    const nguoiMo = await tenNguoi(req)
    const boMa = () => ({
        biMat: taoBiMat(), maNcc: taoMaNcc(storeId), maBiMat: taoMaBiMat(), moLuc: new Date(), nguoiMo,
        thuHoiLuc: null, nguoiThuHoi: null, soLanXem: 0, xemLanCuoi: null,
        soLanSai: 0, soLanKhoa: 0, khoaDen: null, tongLanSai: 0, saiLanCuoi: null,
    })
    for (let lan = 0; ; lan++) {
        try {
            if (cu) return await prisma.lienKetLichNcc.update({ where: { id: cu.id }, data: boMa() })
            return await prisma.lienKetLichNcc.create({ data: { supplierId, ...boMa() } })
        } catch (e: any) {
            if (e?.code !== 'P2002' || lan >= 2) throw e
            if (!cu) {
                const da = await prisma.lienKetLichNcc.findUnique({ where: { supplierId } })
                if (da) return da
            }
        }
    }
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
            if (lienKetChuaMigrate(e)) { res.json({ success: true, data: [], chuaSanSang: true }); return }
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
            if (!lienKetChuaMigrate(e)) throw e
            chuaSanSang = true
        }
        const phien = await cuaHangPhien(req)
        if (lk && !lk.thuHoiLuc && phien) lk = await boSungMa(prisma, lk, phien.id)
        /* Tên cửa hàng cho câu nhắn gửi NCC — như trang NCC thấy (Cài đặt cửa hàng, lùi về tên đăng ký). */
        let ten: string | null = null
        try {
            const cai = await prisma.storeSettings.findFirst({ select: { name: true } })
            ten = (cai?.name || '').trim() || null
        } catch { /* chỉ là câu nhắn */ }
        res.json({ success: true, data: { lienKet: raLienKet(lk, phien?.id ?? null), xemTruoc, chuaSanSang, cuaHang: { ten: ten || phien?.name || null } } })
    } catch (e) { traLoi(res, 'GET /lien-ket/:id', e) }
})

router.post('/lien-ket/:supplierId', authMiddleware, quyenChiaSe, async (req: AuthRequest, res: Response) => {
    try {
        const supplierId = req.params.supplierId
        if (!idHopLe(supplierId)) { res.status(400).json({ success: false, error: 'Mã NCC không hợp lệ' }); return }
        const prisma: any = req.storePrisma
        const phien = await cuaHangPhien(req)
        if (!phien) { res.status(409).json({ success: false, error: 'Phiên đăng nhập không gắn đúng cửa hàng — đăng nhập lại rồi thử lại.' }); return }
        const ncc = await prisma.supplier.findUnique({ where: { id: supplierId }, select: { id: true } })
        if (!ncc) { res.status(404).json({ success: false, error: 'Không tìm thấy nhà cung cấp' }); return }
        const cu = await prisma.lienKetLichNcc.findUnique({ where: { supplierId } })
        if (cu && !cu.thuHoiLuc) {
            res.json({ success: true, data: { lienKet: raLienKet(await boSungMa(prisma, cu, phien.id), phien.id), moi: false } })
            return
        }
        const lk = await boSungMa(prisma, await phatMaMoi(req, supplierId, cu, phien.id), phien.id)
        await ghiNhatKy(req, 'lich_ncc_bat', supplierId, { batLai: !!cu })
        res.json({ success: true, data: { lienKet: raLienKet(lk, phien.id), moi: true } })
    } catch (e) { traLoi(res, 'POST /lien-ket/:id', e) }
})

router.post('/lien-ket/:supplierId/doi-ma', authMiddleware, quyenChiaSe, async (req: AuthRequest, res: Response) => {
    try {
        const supplierId = req.params.supplierId
        if (!idHopLe(supplierId)) { res.status(400).json({ success: false, error: 'Mã NCC không hợp lệ' }); return }
        const prisma: any = req.storePrisma
        const phien = await cuaHangPhien(req)
        if (!phien) { res.status(409).json({ success: false, error: 'Phiên đăng nhập không gắn đúng cửa hàng — đăng nhập lại rồi thử lại.' }); return }
        const cu = await prisma.lienKetLichNcc.findUnique({ where: { supplierId } })
        if (!cu || cu.thuHoiLuc) { res.status(409).json({ success: false, error: 'Lịch đang tắt — bấm "Bật" để cấp mã mới.' }); return }
        const lk = await phatMaMoi(req, supplierId, cu, phien.id)
        await ghiNhatKy(req, 'lich_ncc_doi_ma', supplierId, { soLanXemMaCu: cu.soLanXem || 0, soLanSaiMaCu: cu.tongLanSai || 0 })
        res.json({ success: true, data: { lienKet: raLienKet(lk, phien.id) } })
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
