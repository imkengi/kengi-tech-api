/* ═══════════════════════════════════════════════════════════════════════════════
 *  /api/admin — CÔNG TẮC TÍNH NĂNG THEO CỬA HÀNG (14/12/2026)
 *
 *  Thẻ «Tính năng» ở kengi.vn/admin: xem / bật / tắt từng mục menu cho từng cửa hàng. Lõi ở lib/tinhNangCuaHang.ts
 *  (vì sao lưu bảng riêng, tính năng nào bị chặn cả API). Router này gắn vào routes/admin.ts NGAY SAU
 *  `router.use(adminKeyAuth)` ⇒ cùng cổng x-admin-key / JWT trang admin (mfa) như mọi đường /admin khác.
 * ═══════════════════════════════════════════════════════════════════════════════ */
import { Router, Request, Response } from 'express'
import { registryPrisma } from '../lib/prisma'
import { docTienIch } from '../lib/tienIchCuaHang'
import { moTaLoi } from '../lib/gomLoi'
import { ipNguoiGoi } from '../lib/ipNguoiGoi'
import {
    CHAN_API, LUON_BAT, LoiCongTac, docTatCaTinhNang, doiTinhNang, kiemTraDoi, chuanHoaKhoa, type DoiTinhNang, type DongTinhNang,
} from '../lib/tinhNangCuaHang'

const router = Router()

// ─── GET /admin/tinh-nang — mọi cửa hàng + công tắc đang đặt ──────────────────
router.get('/tinh-nang', async (_req: Request, res: Response) => {
    try {
        const ds = await registryPrisma.store.findMany({
            select: { id: true, code: true, name: true, status: true, plan: true, addOns: true, extraBranches: true, createdAt: true },
            orderBy: { createdAt: 'asc' },
        })
        /* Đọc công tắc hỏng ⇒ vẫn trả danh sách cửa hàng nhưng docDuoc:false — trang tô vàng và KHÓA công tắc. Đừng trả
         * rỗng như thể "chưa tắt gì": quản trị nhìn thấy mọi thứ đang bật sẽ tưởng việc mình tắt hôm trước đã mất. */
        let congTac = new Map<string, DongTinhNang>()
        let docDuoc = true
        let loi: string | null = null
        try {
            congTac = await docTatCaTinhNang()
        } catch (e) {
            docDuoc = false
            loi = moTaLoi(e)
            console.error('[admin/tinh-nang] không đọc được bảng công tắc:', loi)
        }
        res.json({
            success: true,
            data: {
                docDuoc,
                loi,
                luonBat: LUON_BAT,
                chanApi: CHAN_API.map(c => ({ khoa: c.khoa, ten: c.ten })),
                cuaHang: ds.map(s => {
                    const d = congTac.get(s.id)
                    return {
                        id: s.id, code: s.code, name: s.name, status: s.status,
                        plan: s.plan || 'full', addOns: docTienIch(s.addOns), extraBranches: s.extraBranches || 0,
                        tat: d?.tat ?? [], bat: d?.bat ?? [],
                        capNhatLuc: d?.capNhatLuc ?? null, capNhatBoi: d?.capNhatBoi ?? null,
                    }
                }),
            },
        })
    } catch (e) {
        console.error('[admin/tinh-nang] lỗi:', e)
        res.status(500).json({ success: false, error: `Không đọc được danh sách cửa hàng: ${moTaLoi(e)}` })
    }
})

// ─── PUT /admin/stores/:id/tinh-nang — { doi: [{ khoa, che: 'tat'|'bat'|'mac-dinh' }] } ──
/* Gửi TỪNG THAY ĐỔI, không gửi cả danh sách: máy chủ áp lên dòng đang có trong một giao dịch khoá dòng ⇒ hai tab
 * quản trị bấm hai công tắc khác nhau cùng lúc thì giữ được cả hai (gửi cả danh sách thì tab sau xoá việc tab trước). */
router.put('/stores/:id/tinh-nang', async (req: Request, res: Response) => {
    const doi = req.body?.doi
    const loiLenh = kiemTraDoi(doi)
    if (loiLenh) return res.status(400).json({ success: false, error: loiLenh })
    try {
        const store = await registryPrisma.store.findUnique({ where: { id: String(req.params.id) }, select: { id: true, code: true } })
        if (!store) return res.status(404).json({ success: false, error: 'Cửa hàng không tồn tại' })
        const boi = req.headers['x-admin-key'] ? 'khoa-quan-tri' : 'trang-admin'
        const dsDoi: DoiTinhNang[] = (doi as any[]).map(d => ({ khoa: chuanHoaKhoa(d.khoa) as string, che: d.che }))
        const kq = await doiTinhNang(store.id, dsDoi, boi)
        console.log(`[Admin] Tính năng ${store.code}: ${dsDoi.map(d => `${d.khoa}=${d.che}`).join(', ')} — bởi ${boi}, IP ${ipNguoiGoi(req) || '?'}`)
        res.json({ success: true, data: { id: store.id, code: store.code, tat: kq.tat, bat: kq.bat, capNhatLuc: kq.capNhatLuc, capNhatBoi: kq.capNhatBoi } })
    } catch (e) {
        if (e instanceof LoiCongTac) return res.status(400).json({ success: false, error: e.message })
        console.error('[admin/tinh-nang] ghi lỗi:', e)
        res.status(500).json({ success: false, error: `Chưa lưu được công tắc: ${moTaLoi(e)}` })
    }
})

export default router
