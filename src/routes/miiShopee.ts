/**
 * /api/shopee-mii — tab «Shopee MII» ở Đơn online (S-Retail mua theo giá nhập, đơn qua Google Sheet; xem lib/miiShopee.ts).
 * Router riêng (không nằm trong /api/online-orders) để `/:id` của router đơn online không nuốt mất đường.
 *
 * Quyền: đọc = online_orders.view; nối tệp / nối mã / giá tay = cặp của POST /sku-mappings (online_orders.manage, orders.edit);
 * «Kéo ngay» = quyền xem, như POST /channels/:id/sync mà trang Đơn online tự gọi khi mở.
 * «/tonkho» (POST /dien-ton-kho, 16/12/2026) = quyền sửa: ghi số đề xuất vào tệp của Shopee.
 */
import { Router, Response } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { requirePermission } from '../middleware/permissionMiddleware'
import { registryPrisma } from '../lib/prisma'
import { moTaLoi } from '../lib/gomLoi'
import * as M from '../lib/miiShopee'
import { chayLuotMii, coBangMii, damBaoBangMii, docMiiSanPham, docNhatKyMii, docTraHangMii, emailMayChu, gianhLuotMii, PHU_THUOC_THAT } from '../services/miiShopee'
import { laChayThu, ketQuaLoi } from '../lib/tonKhoMii'
import { dienTonKhoMii } from '../services/tonKhoMii'

const router = Router()
const XEM = requirePermission('online_orders.view', 'orders.view')
const SUA = requirePermission('online_orders.manage', 'orders.edit')

const kenhMii = (sp: any) => sp.onlineChannel.findFirst({ where: { platform: M.NEN_TANG_MII }, orderBy: { createdAt: 'asc' } })

const ra = (k: any) => k && ({
    id: k.id, name: k.name, status: k.status, link: k.shopUrl, maTep: k.shopId,
    tuGhiSo: !!k.syncEnabled, lastSyncAt: k.lastSyncAt, createdAt: k.createdAt,
})

const loi500 = (res: Response, nhan: string, e: any) => {
    console.error(`[MII] ${nhan}: ${moTaLoi(e)}`)
    res.status(500).json({ success: false, error: `${nhan} hỏng — ${moTaLoi(e).slice(0, 300)}` })
}

// GET /api/shopee-mii/trang-thai — kênh, tài khoản đọc tệp, khách S-Retail, 10 lượt đọc gần nhất
router.get('/trang-thai', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        const sp: any = req.storePrisma!
        const kenh = await kenhMii(sp)
        let taiKhoan: { nguon: string; email: string | null }
        try {
            const st = await sp.storeSettings.findFirst({ select: { driveOauthToken: true, driveOauthEmail: true } })
            taiKhoan = st?.driveOauthToken ? { nguon: 'chu-shop', email: st.driveOauthEmail || null } : { nguon: 'service-account', email: await emailMayChu() }
        } catch { taiKhoan = { nguon: 'service-account', email: await emailMayChu() } }
        const khach = await sp.customer.findUnique({ where: { code: M.MA_KHACH_MII }, select: { id: true, code: true, name: true, debt: true } }).catch(() => null)
        const luot = kenh ? await docNhatKyMii(sp, kenh.id, 10) : []
        const dem: any[] = kenh ? await sp.onlineOrder.groupBy({ by: ['status'], where: { platform: M.NEN_TANG_MII }, _count: { _all: true } }) : []
        res.json({
            success: true,
            data: {
                kenh: ra(kenh), taiKhoan, khach,
                donTheoTrangThai: Object.fromEntries(dem.map((d: any) => [d.status, d._count._all])),
                luot: luot.map((l: any) => ({ id: l.id, batDau: l.batDau, ketThuc: l.ketThuc, nguon: l.nguon, ghiSo: l.ghiSo, ok: l.ok, loi: l.loi, ketQua: l.ketQua })),
            },
        })
    } catch (e) { loi500(res, 'Đọc trạng thái Shopee MII', e) }
})

// POST /api/shopee-mii/doc-thu { link } — ĐỌC THỬ: không ghi gì, cho xem trước sẽ lên bao nhiêu phiếu / giữ bao nhiêu đơn
router.post('/doc-thu', authMiddleware, SUA, async (req: AuthRequest, res: Response) => {
    try {
        const sp: any = req.storePrisma!
        const maTep = M.maTepTuLink(req.body?.link)
        if (!maTep) { res.status(400).json({ success: false, error: 'Link không phải link Google Sheet (dạng docs.google.com/spreadsheets/d/…)' }); return }
        const kq = await chayLuotMii(sp, await kenhMii(sp), { luu: false, ghiSo: false, nguon: 'thu', maTep })
        res.json({ success: true, data: kq })
    } catch (e) { loi500(res, 'Đọc thử tệp Shopee MII', e) }
})

// POST /api/shopee-mii/ket-noi { link, tuGhiSo? } — tạo/cập nhật kênh rồi chạy NGAY một lượt
router.post('/ket-noi', authMiddleware, SUA, async (req: AuthRequest, res: Response) => {
    try {
        const sp: any = req.storePrisma!
        const link = String(req.body?.link || '').trim().slice(0, 1000)
        const maTep = M.maTepTuLink(link)
        if (!maTep) { res.status(400).json({ success: false, error: 'Link không phải link Google Sheet (dạng docs.google.com/spreadsheets/d/…)' }); return }
        const tuGhiSo = req.body?.tuGhiSo !== false
        const cu = await kenhMii(sp)
        const kenh = cu
            ? await sp.onlineChannel.update({ where: { id: cu.id }, data: { shopUrl: link, shopId: maTep, status: 'active', syncEnabled: tuGhiSo } })
            : await sp.onlineChannel.create({ data: { name: M.TEN_KENH_MII, platform: M.NEN_TANG_MII, shopUrl: link, shopId: maTep, status: 'active', syncEnabled: tuGhiSo, commissionRate: 0 } })
        // cờ registry: cron (nhịp MII, dọn đơn…) chỉ quét cửa hàng có kênh online
        if (req.user?.storeSchema) {
            await (registryPrisma as any).store.updateMany({ where: { schema: req.user.storeSchema }, data: { hasOnlineChannels: true } }).catch(() => { })
        }
        const gianh = await gianhLuotMii(sp, kenh, 1)
        const ketQua = gianh ? await chayLuotMii(sp, kenh, { luu: true, ghiSo: tuGhiSo, nguon: 'tay', baoDonMoi: false }) : null
        res.json({ success: true, data: { kenh: ra(await kenhMii(sp)), ketQua } })
    } catch (e) { loi500(res, 'Nối tệp Shopee MII', e) }
})

// PUT /api/shopee-mii/kenh { tuGhiSo?, dangChay? } — bật/tắt tự lên phiếu, tạm dừng đọc tệp
router.put('/kenh', authMiddleware, SUA, async (req: AuthRequest, res: Response) => {
    try {
        const sp: any = req.storePrisma!
        const kenh = await kenhMii(sp)
        if (!kenh) { res.status(404).json({ success: false, error: 'Chưa nối tệp Shopee MII' }); return }
        const data: any = {}
        if (typeof req.body?.tuGhiSo === 'boolean') data.syncEnabled = req.body.tuGhiSo
        if (typeof req.body?.dangChay === 'boolean') data.status = req.body.dangChay ? 'active' : 'inactive'
        if (!Object.keys(data).length) { res.status(400).json({ success: false, error: 'Không có gì để đổi' }); return }
        res.json({ success: true, data: ra(await sp.onlineChannel.update({ where: { id: kenh.id }, data })) })
    } catch (e) { loi500(res, 'Đổi cài đặt Shopee MII', e) }
})

// POST /api/shopee-mii/keo-ngay — đọc tệp ngay (giãn 1 phút)
router.post('/keo-ngay', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        const sp: any = req.storePrisma!
        const kenh = await kenhMii(sp)
        if (!kenh) { res.status(404).json({ success: false, error: 'Chưa nối tệp Shopee MII' }); return }
        if (kenh.status !== 'active') { res.status(400).json({ success: false, error: 'Kênh Shopee MII đang tạm dừng' }); return }
        if (!(await gianhLuotMii(sp, kenh, 1))) { res.status(409).json({ success: false, error: 'Tệp vừa được đọc chưa tới 1 phút — đợi chút rồi bấm lại' }); return }
        res.json({ success: true, data: await chayLuotMii(sp, kenh, { luu: true, ghiSo: !!kenh.syncEnabled, nguon: 'tay', baoDonMoi: !!kenh.lastSyncAt }) })
    } catch (e) { loi500(res, 'Đọc tệp Shopee MII', e) }
})

// GET /api/shopee-mii/san-pham — bảng giá đã đọc + mặt hàng kho đang nối (tay / tự) + gợi ý cho mã chưa nối
router.get('/san-pham', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        const sp: any = req.storePrisma!
        const ds = await docMiiSanPham(sp)
        const hang: M.HangKho[] = await sp.product.findMany({ select: { id: true, sku: true, name: true, bundleId: true, mergedIntoId: true, mergedRate: true, productType: true } })
        const kho = new M.ChiMucKho(hang)
        const anhXa: any[] = await sp.skuMapping.findMany({ where: { platform: M.NEN_TANG_MII } })
        const tay = new Map<string, M.AnhXaMii>(anhXa.map(a => [String(a.platformSku).trim(), { modelId: String(a.platformSku).trim(), productId: a.productId || null, bundleId: a.bundleId || null, heSo: Number(a.conversionRate) || 1 }]))
        const dem = new Map<string, number>()
        for (const x of ds) if (x.coTrongBang && x.itemId) dem.set(x.itemId, (dem.get(x.itemId) || 0) + 1)
        const tonTheoId = new Map<string, number>()
        const ids = new Set<string>()
        const data = ds.map(x => {
            const k = M.khopHang({ modelId: x.modelId, ten: x.ten, phanLoai: x.phanLoai, motPhanLoai: x.itemId ? dem.get(x.itemId) === 1 : false }, kho, tay)
            if (k.hang) ids.add(k.hang.id)
            for (const g of k.goiY) ids.add(g.id)
            return {
                modelId: x.modelId, itemId: x.itemId, ten: x.ten, phanLoai: x.phanLoai, coTrongBang: x.coTrongBang,
                giaNhap: x.giaNhap, vat: x.vat, loiGia: x.loiGia, tinhTrang: x.tinhTrang, giaTay: x.giaTay, giaTayLuc: x.giaTayLuc,
                gia: x.giaTay && x.giaTay > 0 ? x.giaTay : x.giaNhap,
                hang: k.hang ? { id: k.hang.id, sku: k.hang.sku, name: k.hang.name } : null,
                heSo: k.heSo, nguonKhop: k.hang ? k.nguon : null, lyDoKhop: k.hang ? null : (k.lyDo || null), goiY: k.goiY,
                anhXaTay: tay.has(x.modelId),
            }
        })
        if (ids.size) {
            for (const p of await sp.product.findMany({ where: { id: { in: [...ids] } }, select: { id: true, stock: true } })) tonTheoId.set(p.id, p.stock)
        }
        for (const d of data as any[]) {
            if (d.hang) d.hang.ton = tonTheoId.get(d.hang.id) ?? null
            d.goiY = d.goiY.map((g: any) => ({ ...g, ton: tonTheoId.get(g.id) ?? null }))
        }
        res.json({ success: true, data })
    } catch (e) { loi500(res, 'Đọc bảng hàng Shopee MII', e) }
})

// GET /api/shopee-mii/tim-hang?q= — tìm hàng kho để nối (mã hoặc tên)
router.get('/tim-hang', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        const sp: any = req.storePrisma!
        const q = M.sach(req.query.q).slice(0, 60)
        if (q.length < 2) { res.json({ success: true, data: [] }); return }
        const ds = await sp.product.findMany({
            where: { mergedIntoId: null, OR: [{ sku: { contains: q, mode: 'insensitive' } }, { name: { contains: q, mode: 'insensitive' } }] },
            select: { id: true, sku: true, name: true, stock: true, bundleId: true },
            orderBy: { name: 'asc' }, take: 20,
        })
        res.json({ success: true, data: ds.map((p: any) => ({ id: p.id, sku: p.sku, name: p.name, ton: p.stock, combo: !!p.bundleId })) })
    } catch (e) { loi500(res, 'Tìm hàng kho', e) }
})

const MA_SO = /^\d{4,20}$/

// PUT /api/shopee-mii/san-pham/:modelId/anh-xa { productId | null, heSo? } — nối tay (null = bỏ nối tay, quay về tự nối)
router.put('/san-pham/:modelId/anh-xa', authMiddleware, SUA, async (req: AuthRequest, res: Response) => {
    try {
        const sp: any = req.storePrisma!
        const modelId = String(req.params.modelId || '')
        if (!MA_SO.test(modelId)) { res.status(400).json({ success: false, error: 'Mã phân loại không hợp lệ' }); return }
        const productId = req.body?.productId ? String(req.body.productId) : null
        if (!productId) {
            await sp.skuMapping.deleteMany({ where: { platformSku: modelId, platform: M.NEN_TANG_MII } })
            res.json({ success: true, data: { modelId, productId: null } })
            return
        }
        const heSo = req.body?.heSo === undefined || req.body?.heSo === null || req.body?.heSo === '' ? 1 : Number(req.body.heSo)
        if (!(Number.isFinite(heSo) && heSo > 0 && heSo <= 1000)) { res.status(400).json({ success: false, error: 'Hệ số phải là số dương (1 cái trên Shopee = mấy đơn vị kho)' }); return }
        const p = await sp.product.findUnique({ where: { id: productId }, select: { id: true, sku: true, name: true, bundleId: true, mergedIntoId: true } })
        if (!p) { res.status(404).json({ success: false, error: 'Không thấy mặt hàng kho' }); return }
        if (p.bundleId) { res.status(400).json({ success: false, error: `«${p.name}» là combo — đơn Shopee MII chưa bung combo, hãy nối vào từng mặt hàng` }); return }
        const m = await sp.skuMapping.upsert({
            where: { platformSku_platform: { platformSku: modelId, platform: M.NEN_TANG_MII } },
            create: { platformSku: modelId, platform: M.NEN_TANG_MII, productId, conversionRate: heSo, note: 'Shopee MII' },
            update: { productId, conversionRate: heSo, bundleId: null },
        })
        res.json({ success: true, data: { modelId, productId: m.productId, heSo: m.conversionRate, hang: { id: p.id, sku: p.sku, name: p.name } } })
    } catch (e) { loi500(res, 'Nối mã Shopee MII', e) }
})

// PUT /api/shopee-mii/san-pham/:modelId/gia { gia | null } — giá nhập tay (thắng giá trong tệp; null = bỏ, quay về giá tệp)
router.put('/san-pham/:modelId/gia', authMiddleware, SUA, async (req: AuthRequest, res: Response) => {
    try {
        const sp: any = req.storePrisma!
        const modelId = String(req.params.modelId || '')
        if (!MA_SO.test(modelId)) { res.status(400).json({ success: false, error: 'Mã phân loại không hợp lệ' }); return }
        const tho = req.body?.gia
        const gia = tho === null || tho === undefined || tho === '' ? null : M.docTien(tho)
        if (tho !== null && tho !== undefined && tho !== '' && !(gia && gia > 0)) { res.status(400).json({ success: false, error: 'Giá phải là số tiền dương (vd 123450)' }); return }
        await damBaoBangMii(sp)
        await sp.$executeRawUnsafe(
            `INSERT INTO "MiiSanPham" ("modelId","coTrongBang","giaTay","giaTayLuc","giaTayBoi") VALUES ($1, false, $2, now(), $3)
             ON CONFLICT ("modelId") DO UPDATE SET "giaTay" = EXCLUDED."giaTay", "giaTayLuc" = now(), "giaTayBoi" = EXCLUDED."giaTayBoi"`,
            modelId, gia, String((req.user as any)?.email || req.user?.userId || '').slice(0, 200) || null,
        )
        // đơn CHƯA lên phiếu mang mã này lấy giá tay ở lượt đọc kế tiếp (giá tay thắng giá đã lưu) — phiếu đã lập không đổi
        res.json({ success: true, data: { modelId, giaTay: gia } })
    } catch (e) { loi500(res, 'Lưu giá tay Shopee MII', e) }
})

// GET /api/shopee-mii/tra-hang — khiếu nại trả hàng / hoàn tiền (tab 5 của tệp, lưu ở MỖI lượt đọc) + việc sổ TÍNH LẠI theo sổ
// lúc xem (trạm quay vừa nhận kiện thì thấy ngay, không chờ lượt đọc). Chỉ đọc.
router.get('/tra-hang', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        const sp: any = req.storePrisma!
        const kenh = await kenhMii(sp)
        const ds = await docTraHangMii(sp, 300)
        const dem = (f: (d: any) => boolean) => ds.filter(f).length
        res.json({
            success: true,
            data: {
                tuGhiSo: !!kenh?.syncEnabled,
                // công tắc chung đảo phiếu đơn sàn hoàn tiền (DAO_PHIEU_HOAN_TIEN) — tắt thì lượt đọc chỉ báo SẼ làm
                congTacDao: PHU_THUOC_THAT.choPhepDaoTra(),
                tomTat: {
                    don: ds.length,
                    dangTra: dem(d => d.trangThai === 'DANG_TRA'),
                    hangDaVe: dem(d => d.trangThai === 'HANG_DA_VE'),
                    daHoanTien: dem(d => d.trangThai === 'DA_HOAN_TIEN'),
                    daHuy: dem(d => d.trangThai === 'DA_HUY'),
                    choChuShop: dem(d => d.viec === 'cho-chu-shop'),
                    seGhiSo: dem(d => ['dao-cong-kho', 'dao-cho-hang', 'cong-kho-cho'].includes(d.viec)),
                },
                ds,
            },
        })
    } catch (e) { loi500(res, 'Đọc trả hàng Shopee MII', e) }
})

// GET /api/shopee-mii/luot/:id — kết quả đầy đủ một lượt đọc
router.get('/luot/:id', authMiddleware, XEM, async (req: AuthRequest, res: Response) => {
    try {
        const sp: any = req.storePrisma!
        if (!(await coBangMii(sp))) { res.status(404).json({ success: false, error: 'Chưa có lượt đọc nào' }); return }
        const r: any[] = await sp.$queryRawUnsafe(`SELECT * FROM "MiiLuotDoc" WHERE "id" = $1`, String(req.params.id))
        if (!r.length) { res.status(404).json({ success: false, error: 'Không thấy lượt đọc' }); return }
        res.json({ success: true, data: r[0] })
    } catch (e) { loi500(res, 'Đọc lượt Shopee MII', e) }
})

// POST /api/shopee-mii/dien-ton-kho — lệnh /tonkho trong nhóm Zalo (16/12/2026; lõi lib/tonKhoMii.ts, services/tonKhoMii.ts)
// n8n lọc tin mở đầu /tonkho, gọi đây, gửi `data.traLoi` vào nhóm. Thân {noiDung?, chayThu?}: «/tonkho thử» hoặc
// chayThu:true ⇒ chỉ tính và báo. Điền «NCC đề xuất số lượng» khối mới nhất của tab tồn kho dự kiến bằng tồn kho giữ tồn
// (KENGISTORE ⇒ HUTI). KHÔNG ghi CSDL Kengi ⇒ khoá API chỉ-đọc được POST (phamViKhoaApi). Log chỉ in số đếm.
const DANG_DIEN = new Set<string>()
const GHI_LUC = new Map<string, number>()
const GIAN_MS = 30_000
router.post('/dien-ton-kho', authMiddleware, SUA, async (req: AuthRequest, res: Response) => {
    const ma = String(req.user?.storeCode || '').trim().toUpperCase()
    const chayThu = req.body?.chayThu === true || laChayThu(req.body?.noiDung)
    if (DANG_DIEN.has(ma)) { res.json({ success: true, data: ketQuaLoi('lệnh trước đang điền — đợi chút rồi xem tệp', 'dang-chay') }); return }
    const truoc = GHI_LUC.get(ma)
    if (!chayThu && truoc && Date.now() - truoc < GIAN_MS) {
        res.json({ success: true, data: ketQuaLoi('vừa điền xong chưa tới 30 giây — xem tệp, hoặc gõ lại sau ít phút', 'vua-dien') })
        return
    }
    DANG_DIEN.add(ma)
    const t0 = Date.now()
    try {
        const kq = await dienTonKhoMii(req.storePrisma!, ma, { chayThu })
        if (!chayThu && !kq.loi) GHI_LUC.set(ma, Date.now())
        console.log(`[MII] /tonkho ${ma} ${chayThu ? 'chạy thử' : 'ghi'}: ${kq.loi ? `CHƯA điền (${kq.loi})${kq.chiTiet ? ` — ${kq.chiTiet}` : ''}` : `${kq.coSo}/${kq.tong} mã có số, đổi ${kq.doi} ô, ${kq.chuaNoi?.length || 0} chưa nối, ${kq.nghi?.length || 0} cần xem`} · ${Date.now() - t0}ms`)
        res.json({ success: true, data: kq })
    } catch (e) {
        loi500(res, 'Điền tồn kho tệp Shopee MII', e)
    } finally {
        DANG_DIEN.delete(ma)
    }
})

export default router
