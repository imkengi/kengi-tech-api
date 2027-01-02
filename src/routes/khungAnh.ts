/* ═══════════════════════════════════════════════════════════════════════════════
 *  /api/khung-anh — KHUNG ẢNH THEO MÙA + ẢNH KHÔNG NỀN (09–10/12/2026)
 *
 *  Lõi ở lib/khungAnh.ts. Trang kengi.vn/pilot-khung-anh quản kho khung; máy tách nền (FE, chạy trên trình duyệt
 *  máy được bật cờ) xin việc / gửi PNG trong suốt qua các đường /tach-nen/*.
 *
 *  Quyền:
 *   - xem kho khung, xem thử ảnh ghép: online_products.view (như Trung tâm Pilot) hoặc quyền ảnh sản phẩm
 *   - thêm / sửa / xoá khung: quản lý / chủ cửa hàng (khung quyết định ảnh bìa lên sàn — như thao tác ghi Pilot)
 *   - ảnh không nền (máy tách, tải tay, bỏ qua): product_info.edit | products.edit — cùng quyền tải ảnh sản phẩm
 * ═══════════════════════════════════════════════════════════════════════════════ */
import { Router, Request, Response, NextFunction } from 'express'
import crypto from 'crypto'
import multer from 'multer'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { requirePermission } from '../middleware/permissionMiddleware'
import { moTaLoi } from '../lib/gomLoi'
import { nhanDangAnh } from '../lib/anhSanPham'
import {
    LoiKhungAnh, ngayVN, trangThaiKhung, khungHieuLuc, docDanhSachKhung, docMotKhung, soatThongTinKhung, themKhung,
    suaKhung, xoaKhung, ghepAnhBia, anhMau, taiAnhVe, anhChinhCua, docAnhKhongNen, dungDuoc, luuAnhKhongNen,
    danhDauAnhKhongNen, xoaAnhKhongNen, viecTachNen, demAnhKhongNen, baoMayTachNen, docMayTachNen, chuanVung, chuanMau,
    TOI_DA_BYTE_ANH, tuKiemGhep, type KhungAnh,
} from '../lib/khungAnh'
import { dsBaiDoiAnh, xemTruocDoiAnh, doiAnhBia, traAnhBia } from '../lib/doiAnhBia'

const router = Router()

const XEM = requirePermission('online_products.view', 'product_info.view', 'product_info.edit', 'products.edit')
const TACH = requirePermission('product_info.edit', 'products.edit')
const QUAN_LY = ['admin', 'manager', 'owner', 'superadmin']

function chiQuanLy(req: AuthRequest, res: Response, next: NextFunction) {
    if (QUAN_LY.includes(String(req.user?.role || ''))) { next(); return }
    res.status(403).json({ success: false, error: 'Chỉ quản lý / chủ cửa hàng được sửa khung ảnh và ảnh bìa trên sàn.' })
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: TOI_DA_BYTE_ANH, files: 1 } })
function nhanMotAnh(req: AuthRequest, res: Response, next: NextFunction) {
    upload.single('file')(req as any, res as any, (err: any) => {
        if (!err) return next()
        const quaCo = err?.code === 'LIMIT_FILE_SIZE'
        res.status(400).json({ success: false, error: quaCo ? 'Ảnh lớn quá 10MB' : `Không nhận được ảnh: ${moTaLoi(err)}` })
    })
}

function nguoi(req: AuthRequest): string | null {
    return (req.user as any)?.email || req.user?.userId || null
}

function traLoi(res: Response, e: any, viec: string) {
    if (e instanceof LoiKhungAnh) { res.status(e.status).json({ success: false, error: e.message }); return }
    console.error(`[KhungAnh] ${viec}:`, e)
    res.status(500).json({ success: false, error: `Lỗi máy chủ khi ${viec}: ${moTaLoi(e).slice(0, 300)}` })
}

function maSp(req: AuthRequest): string {
    const id = String(req.params.productId || '')
    if (!/^[a-z0-9]+$/i.test(id)) throw new LoiKhungAnh('Mã sản phẩm không hợp lệ')
    return id
}

async function kenhCuaHang(prisma: any): Promise<{ id: string; name: string; platform: string }[]> {
    // CHỈ id / tên / sàn — không bao giờ trả khoá kênh ra trình duyệt (kenh-ban-khoa-khong-ra-trinh-duyet)
    const ds: any[] = await prisma.onlineChannel.findMany({ select: { id: true, name: true, platform: true }, orderBy: { createdAt: 'asc' } })
    return ds.map(c => ({ id: String(c.id), name: String(c.name || ''), platform: String(c.platform || '') }))
}

// ─── GET /tu-kiem — vận hành (x-admin-key): thư viện ảnh có chạy trên máy chủ này không ─
//  Ghép khung mẫu + sản phẩm mẫu trong bộ nhớ, không đụng DB / bucket. Dùng sau mỗi lần deploy.
function dungKhoaQuanTri(req: Request): boolean {
    const khoa = process.env.ADMIN_KEY
    const gui = String(req.headers['x-admin-key'] || '')
    if (!khoa || !gui) return false
    const a = crypto.createHash('sha256').update(gui).digest(), b = crypto.createHash('sha256').update(khoa).digest()
    return crypto.timingSafeEqual(a, b)
}
router.get('/tu-kiem', async (req: Request, res: Response) => {
    if (!dungKhoaQuanTri(req)) { res.status(403).json({ success: false, error: 'Unauthorized' }); return }
    try {
        res.json({ success: true, data: await tuKiemGhep() })
    } catch (e) {
        res.status(500).json({ success: false, error: moTaLoi(e).slice(0, 400) })
    }
})

// ─── GET / — kho khung + khung đang dùng từng gian + tình hình ảnh không nền ──
router.get('/', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const homNay = ngayVN()
        const [khung, kenh, dem, may] = await Promise.all([
            docDanhSachKhung(prisma), kenhCuaHang(prisma), demAnhKhongNen(prisma), docMayTachNen(prisma),
        ])
        res.json({
            success: true,
            data: {
                homNay,
                khung: khung.map(k => ({ ...k, trangThai: trangThaiKhung(k, homNay) })),
                kenh,
                dangDung: kenh.map(c => ({ channelId: c.id, khungId: khungHieuLuc(khung, c.id, homNay)?.id || null })),
                anhKhongNen: dem,
                may,
            },
        })
    } catch (e) { traLoi(res, e, 'đọc kho khung') }
})

// ─── POST / — tải khung mới (multipart: file PNG + ten, tuNgay, denNgay, kenh, uuTien, cheDo, mauNen, dangBat) ─
router.post('/', authMiddleware, XEM, chiQuanLy, nhanMotAnh, async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const file = (req as any).file as Express.Multer.File | undefined
        if (!file?.buffer?.length) throw new LoiKhungAnh('Chưa chọn tệp khung (PNG)')
        const kenh = new Set((await kenhCuaHang(prisma)).map(c => c.id))
        const tt = soatThongTinKhung(req.body || {}, kenh)
        const k = await themKhung(prisma, { buf: file.buffer, tt, nguoi: nguoi(req) })
        res.json({ success: true, data: { ...k, trangThai: trangThaiKhung(k, ngayVN()) } })
    } catch (e) { traLoi(res, e, 'lưu khung') }
})

// ─── PUT /:id — sửa tên / ngày / gian / ưu tiên / bật tắt / cách đặt / vùng / màu nền ─
router.put('/:id', authMiddleware, XEM, chiQuanLy, async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const kenh = new Set((await kenhCuaHang(prisma)).map(c => c.id))
        const tt = soatThongTinKhung(req.body || {}, kenh)
        const k = await suaKhung(prisma, String(req.params.id), tt)
        res.json({ success: true, data: { ...k, trangThai: trangThaiKhung(k, ngayVN()) } })
    } catch (e) { traLoi(res, e, 'sửa khung') }
})

// ─── DELETE /:id ─────────────────────────────────────────────────────────────
router.delete('/:id', authMiddleware, XEM, chiQuanLy, async (req: AuthRequest, res: Response) => {
    try {
        await xoaKhung(req.storePrisma as any, String(req.params.id))
        res.json({ success: true })
    } catch (e) { traLoi(res, e, 'xoá khung') }
})

// ─── POST /xem-thu — ghép thử KHÔNG lưu: { khungId, productId?, cheDo?, vung?, mauNen? } ─
//  Đè tạm cheDo / vung / mauNen để người chỉnh xem ngay trước khi bấm lưu.
router.post('/xem-thu', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const b = req.body || {}
        const k = await docMotKhung(prisma, String(b.khungId || ''))
        if (!k) throw new LoiKhungAnh('Không thấy khung', 404)
        const tam: KhungAnh = { ...k }
        if (['tu-dong', 'duoi-khung', 'tren-khung'].includes(b.cheDo)) tam.cheDo = b.cheDo
        if (b.vung === null) tam.vung = null
        else if (b.vung !== undefined) { const v = chuanVung(b.vung); if (!v) throw new LoiKhungAnh('Vùng đặt sản phẩm không hợp lệ'); tam.vung = v }
        if (b.mauNen !== undefined) { const m = chuanMau(b.mauNen); if (!m) throw new LoiKhungAnh('Màu nền phải dạng #RRGGBB'); tam.mauNen = m }

        let anhSp: Buffer, laKhongNen = false, hop = null as any, nguon: 'anh-khong-nen' | 'anh-chinh' | 'mau' = 'mau'
        let id = b.productId ? String(b.productId) : ''
        if (!id && b.sku) {
            // xem thử bằng mã hàng người gõ (mã / mã vạch), không cần biết id
            const s = String(b.sku).trim()
            const sp = s ? await prisma.product.findFirst({ where: { OR: [{ sku: { equals: s, mode: 'insensitive' } }, { barcode: s }] }, select: { id: true } }) : null
            if (!sp) throw new LoiKhungAnh(`Không thấy mã hàng «${s.slice(0, 60)}»`, 404)
            id = sp.id
        }
        if (id) {
            if (!/^[a-z0-9]+$/i.test(id)) throw new LoiKhungAnh('Mã sản phẩm không hợp lệ')
            const chinh = await anhChinhCua(prisma, id)
            if (!chinh) throw new LoiKhungAnh('Sản phẩm này chưa có ảnh — tải ảnh ở mục Thông tin sản phẩm trước')
            const a = await docAnhKhongNen(prisma, id)
            if (dungDuoc(a, chinh)) { anhSp = await taiAnhVe(a!.url!); laKhongNen = true; hop = a!.hop; nguon = 'anh-khong-nen' }
            else { anhSp = await taiAnhVe(chinh); nguon = 'anh-chinh' }
        } else {
            anhSp = await anhMau(); laKhongNen = true
        }
        const g = await ghepAnhBia({ khung: await taiAnhVe(k.url), khungTt: tam, anhSp, laKhongNen, hopSp: hop })
        res.json({
            success: true,
            data: { anh: `data:image/jpeg;base64,${g.buf.toString('base64')}`, rong: g.rong, cao: g.cao, cheDo: g.cheDo, vung: g.vung, nguon },
        })
    } catch (e) { traLoi(res, e, 'ghép thử') }
})

// ─── Đổi ảnh bìa hàng ĐANG BÁN (lib/doiAnhBia.ts) — mỗi lời gọi một bài, trang web gọi lần lượt ─
const baiVao = (req: AuthRequest) => ({ channelId: String(req.body?.channelId || ''), itemId: String(req.body?.itemId || '') })
router.get('/hang-dang-ban', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        res.json({ success: true, data: await dsBaiDoiAnh(req.storePrisma as any, String(req.query.channelId || ''), String(req.query.q || '')) })
    } catch (e) { traLoi(res, e, 'đọc hàng đang bán') }
})
router.post('/hang-dang-ban/xem-truoc', authMiddleware, XEM, chiQuanLy, async (req: AuthRequest, res: Response) => {
    try {
        res.json({ success: true, data: await xemTruocDoiAnh(req.storePrisma as any, baiVao(req)) })
    } catch (e) { traLoi(res, e, 'xem trước ảnh bìa') }
})
router.post('/hang-dang-ban/doi', authMiddleware, XEM, chiQuanLy, async (req: AuthRequest, res: Response) => {
    try {
        res.json({ success: true, data: await doiAnhBia(req.storePrisma as any, { ...baiVao(req), nguoi: nguoi(req) }) })
    } catch (e) { traLoi(res, e, 'đổi ảnh bìa') }
})
router.post('/hang-dang-ban/tra', authMiddleware, XEM, chiQuanLy, async (req: AuthRequest, res: Response) => {
    try {
        res.json({ success: true, data: await traAnhBia(req.storePrisma as any, baiVao(req)) })
    } catch (e) { traLoi(res, e, 'trả ảnh bìa cũ') }
})

// ─── Máy tách nền ───────────────────────────────────────────────────────────────

// GET /tach-nen/viec?lim=3&boQua=id1,id2 — mã cần tách (máy tự bỏ qua mã vừa lỗi trong phiên)
router.get('/tach-nen/viec', authMiddleware, TACH, async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const boQua = String(req.query.boQua || '').split(',').map(s => s.trim()).filter(s => /^[a-z0-9]+$/i.test(s)).slice(0, 200)
        const [viec, dem] = await Promise.all([viecTachNen(prisma, Number(req.query.lim) || 3, boQua), demAnhKhongNen(prisma)])
        res.json({ success: true, data: { viec, dem } })
    } catch (e) { traLoi(res, e, 'lấy việc tách nền') }
})

// POST /tach-nen/may — máy báo còn sống { id, ten, thongTin }
router.post('/tach-nen/may', authMiddleware, TACH, async (req: AuthRequest, res: Response) => {
    try {
        const b = req.body || {}
        await baoMayTachNen(req.storePrisma as any, { id: String(b.id || ''), ten: String(b.ten || nguoi(req) || ''), thongTin: b.thongTin || {} })
        res.json({ success: true })
    } catch (e) { traLoi(res, e, 'ghi nhịp máy tách nền') }
})

// GET /tach-nen/anh/:productId?anhGoc= — byte ảnh chính (đi qua máy chủ: bucket công khai không mở CORS cho canvas đọc
//  điểm ảnh). Gửi kèm anhGoc (url trong việc nhận được) ⇒ ảnh chính đã đổi thì 409, máy khỏi tách nhầm ảnh cũ.
router.get('/tach-nen/anh/:productId', authMiddleware, TACH, async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const chinh = await anhChinhCua(prisma, maSp(req))
        if (!chinh) throw new LoiKhungAnh('Sản phẩm chưa có ảnh chính', 404)
        if (req.query.anhGoc && String(req.query.anhGoc) !== chinh) throw new LoiKhungAnh('Ảnh chính của sản phẩm vừa đổi', 409)
        const buf = await taiAnhVe(chinh)
        const loai = nhanDangAnh(buf)
        if (!loai || loai === 'heic') throw new LoiKhungAnh('Ảnh chính không phải JPG/PNG/WEBP — máy tách nền không đọc được')
        res.setHeader('Content-Type', loai)
        res.setHeader('Cache-Control', 'private, no-store')
        res.send(buf)
    } catch (e) { traLoi(res, e, 'đọc ảnh chính') }
})

// GET /tach-nen/:productId — tình trạng ảnh không nền của một mã
router.get('/tach-nen/:productId', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const id = maSp(req)
        const [chinh, a] = await Promise.all([anhChinhCua(prisma, id), docAnhKhongNen(prisma, id)])
        res.json({ success: true, data: { anhChinh: chinh, banTach: a, dungDuoc: dungDuoc(a, chinh), cu: !!(a && chinh && a.anhGoc !== chinh) } })
    } catch (e) { traLoi(res, e, 'đọc ảnh không nền') }
})

// POST /tach-nen/:productId — gửi PNG trong suốt (multipart 'file' + anhGoc + nguon 'may-tach' | 'tai-len')
router.post('/tach-nen/:productId', authMiddleware, TACH, nhanMotAnh, async (req: AuthRequest, res: Response) => {
    try {
        const file = (req as any).file as Express.Multer.File | undefined
        if (!file?.buffer?.length) throw new LoiKhungAnh('Chưa có ảnh')
        const b = req.body || {}
        const a = await luuAnhKhongNen(req.storePrisma as any, {
            productId: maSp(req), buf: file.buffer, anhGoc: b.anhGoc ? String(b.anhGoc) : null,
            nguon: b.nguon === 'may-tach' ? 'may-tach' : 'tai-len', nguoi: nguoi(req),
        })
        res.json({ success: true, data: a })
    } catch (e) { traLoi(res, e, 'lưu ảnh không nền') }
})

// POST /tach-nen/:productId/danh-dau — { nguon: 'bo-qua' (dùng ảnh gốc) | 'loi' (máy tách hỏng), anhGoc?, loi? }
router.post('/tach-nen/:productId/danh-dau', authMiddleware, TACH, async (req: AuthRequest, res: Response) => {
    try {
        const b = req.body || {}
        if (b.nguon !== 'bo-qua' && b.nguon !== 'loi') throw new LoiKhungAnh('nguon phải là bo-qua hoặc loi')
        const a = await danhDauAnhKhongNen(req.storePrisma as any, {
            productId: maSp(req), nguon: b.nguon, anhGoc: b.anhGoc ? String(b.anhGoc) : null, loi: b.loi ? String(b.loi) : null, nguoi: nguoi(req),
        })
        res.json({ success: true, data: a })
    } catch (e) { traLoi(res, e, 'đánh dấu ảnh không nền') }
})

// DELETE /tach-nen/:productId — xoá bản tách ⇒ máy tách nền sẽ tách lại
router.delete('/tach-nen/:productId', authMiddleware, TACH, async (req: AuthRequest, res: Response) => {
    try {
        await xoaAnhKhongNen(req.storePrisma as any, maSp(req))
        res.json({ success: true })
    } catch (e) { traLoi(res, e, 'xoá ảnh không nền') }
})

export default router
