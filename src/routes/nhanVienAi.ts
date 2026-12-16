// ═══════════════════════════════════════════════════════════════════════════════
//  NHÂN VIÊN AI  (/api/nhan-vien-ai/*) — 16/12/2026
//  Chủ shop: «1 trang có các nhân viên AI Agent đọc MCP cửa hàng để đưa ra các yêu cầu, đề xuất vận hành».
//  Lõi + luật an toàn: lib/nhanVienAi.ts. Trang web: kengi.vn/dashboard-nhan-vien-ai.
//
//  Quyền: XEM theo mục menu (dashboard.view) + mục dẫn căn cứ từ công cụ người xem thiếu quyền thì ẨN (lib/quyenToolAi —
//  cùng luật trợ lý chat). GIAO VIỆC / LỊCH / BỎ QUA: quản lý trở lên (như /api/ai-jobs) — mỗi lượt tốn quỹ AI của cửa hàng.
//  Đánh dấu «đang làm» / «xong»: ai xem được mục đó.
// ═══════════════════════════════════════════════════════════════════════════════

import { Router, Response } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { requirePermission } from '../middleware/permissionMiddleware'
import { requireRole } from '../middleware/roleMiddleware'
import { registryPrisma } from '../lib/prisma'
import { toolAiBiChan } from '../lib/quyenToolAi'
import { layKeyAi } from '../lib/keyAi'
import { tienIchCuaHang } from '../lib/tienIchCuaHang'
import { TOOLS } from './mcp'
import { moTaLoi } from '../lib/gomLoi'
import {
    NHAN_VIEN_AI, NHAN_CONG_CU, LoiNhanVienAi, khoSql, chayNhanVienAi, doiTrangThai, datLich, locTheoQuyen, anTrichTheoQuyen,
    timNhanVien, type TrangThai,
} from '../lib/nhanVienAi'

const router = Router()

const QUAN_LY = ['admin', 'manager', 'owner', 'superadmin'] as const
const XEM = 'dashboard.view'

function laQuanLy(req: AuthRequest): boolean {
    return (QUAN_LY as readonly string[]).includes(String(req.user?.role || '').toLowerCase())
}

/** Tên người thao tác — token KHÔNG mang tên (chỉ userId/email/role) ⇒ tra bảng User, hụt thì email. */
async function tenNguoi(req: AuthRequest): Promise<string | null> {
    const id = req.user?.userId
    if (id) {
        const u = await req.storePrisma?.user.findUnique({ where: { id }, select: { name: true } }).catch(() => null)
        if (u?.name) return String(u.name).slice(0, 80)
    }
    return String(req.user?.email || '').slice(0, 80) || null
}

function baoLoi(res: Response, e: any, viec: string) {
    if (e instanceof LoiNhanVienAi) return res.status(e.status).json({ success: false, error: e.message })
    console.error(`[NhanVienAi] ${viec}: ${moTaLoi(e)}`)
    return res.status(500).json({ success: false, error: `Lỗi máy chủ khi ${viec}.` })
}

/** Bật cờ registry để aiAgentCron ghé cửa hàng này (nhịp lịch chỉ chạm cửa hàng có cờ hasAiJobs). */
function batCoRegistry(schema?: string) {
    if (!schema) return
    ;(registryPrisma as any).store.updateMany({ where: { schema }, data: { hasAiJobs: true } })
        .catch((e: any) => console.error(`[NhanVienAi] bật cờ hasAiJobs ${schema}: ${moTaLoi(e)}`))
}

// ─── GET /api/nhan-vien-ai — bảng nhân viên + lịch + lượt gần nhất ─────────────
router.get('/', authMiddleware, requirePermission(XEM), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const kho = khoSql(prisma)
        const biChan = await toolAiBiChan(req)
        const batTienIch = await tienIchCuaHang(String(req.user?.storeCode || '')).catch(() => [] as string[])
        const caiDat = await kho.docCaiDat()
        const luotCuoi = await kho.luotCuoiMoiNhanVien()
        const key = await layKeyAi(prisma).catch(() => ({ gemini: '', deepseek: '' }))
        res.json({
            success: true,
            data: {
                coKeyAi: !!(key.gemini || key.deepseek),
                coTheGiaoViec: laQuanLy(req),
                nhanVien: NHAN_VIEN_AI.map(nv => {
                    const cd = caiDat.find(c => c.ma === nv.ma)
                    const l = luotCuoi.find(x => x.ma === nv.ma)
                    return {
                        ma: nv.ma, ten: nv.ten, vaiTro: nv.vaiTro, moTa: nv.moTa,
                        congCu: nv.congCu.map(ten => {
                            const t = TOOLS.find(x => x.name === ten)
                            const thieuTienIch = !!(t?.tienIch && !batTienIch.includes(t.tienIch))
                            return { ten, nhan: NHAN_CONG_CU[ten] || ten, biAn: biChan.has(ten) || thieuTienIch }
                        }),
                        lich: { batLich: !!cd?.batLich, gio: cd?.gio ?? 7, phut: cd?.phut ?? 0, lanKe: cd?.lanKe ?? null },
                        luotCuoi: l ? anTrichTheoQuyen(l, biChan) : null,
                    }
                }),
            },
        })
    } catch (e) { baoLoi(res, e, 'đọc bảng nhân viên AI') }
})

// ─── GET /api/nhan-vien-ai/de-xuat?nhom=can_lam|xong|bo_qua&ma= ───────────────
router.get('/de-xuat', authMiddleware, requirePermission(XEM), async (req: AuthRequest, res: Response) => {
    try {
        const nhom = String(req.query.nhom || 'can_lam')
        const trangThai: TrangThai[] = nhom === 'xong' ? ['xong'] : nhom === 'bo_qua' ? ['bo_qua'] : ['moi', 'dang_lam']
        const ma = req.query.ma ? String(req.query.ma) : undefined
        if (ma && !timNhanVien(ma)) return res.status(404).json({ success: false, error: 'Không có nhân viên AI này.' })
        const ds = await khoSql(req.storePrisma!).docDeXuat({ trangThai, ma, gioiHan: nhom === 'can_lam' ? 300 : 150 })
        const { thay, an } = locTheoQuyen(ds, await toolAiBiChan(req))
        res.json({ success: true, data: { ds: thay, anDoQuyen: an } })
    } catch (e) { baoLoi(res, e, 'đọc danh sách yêu cầu / đề xuất') }
})

// ─── GET /api/nhan-vien-ai/luot?ma= — nhật ký lượt làm việc ───────────────────
router.get('/luot', authMiddleware, requirePermission(XEM), async (req: AuthRequest, res: Response) => {
    try {
        const ma = req.query.ma ? String(req.query.ma) : undefined
        if (ma && !timNhanVien(ma)) return res.status(404).json({ success: false, error: 'Không có nhân viên AI này.' })
        const ds = await khoSql(req.storePrisma!).docLuot({ ma, gioiHan: Math.min(Number(req.query.limit) || 15, 50) })
        const biChan = await toolAiBiChan(req)
        res.json({ success: true, data: ds.map(l => anTrichTheoQuyen(l, biChan)) })
    } catch (e) { baoLoi(res, e, 'đọc nhật ký nhân viên AI') }
})

// ─── POST /api/nhan-vien-ai/:ma/giao-viec — chạy NGAY, chờ xong (30–120 giây) ─
router.post('/:ma/giao-viec', authMiddleware, requirePermission(XEM), requireRole(...QUAN_LY), async (req: AuthRequest, res: Response) => {
    try {
        const ma = String(req.params.ma)
        const biChan = await toolAiBiChan(req)
        const luot = await chayNhanVienAi(req.storePrisma!, ma, {
            storeCode: String(req.user?.storeCode || ''),
            kichHoat: 'tay',
            nguoiGiao: { id: req.user?.userId, ten: (await tenNguoi(req)) || undefined, branchId: req.user?.branchId ?? null },
            biChan,
        })
        res.json({ success: true, data: anTrichTheoQuyen(luot, biChan) })
    } catch (e) { baoLoi(res, e, 'giao việc cho nhân viên AI') }
})

// ─── PUT /api/nhan-vien-ai/:ma/lich — bật/tắt tự làm mỗi ngày (giờ VN) ─────────
router.put('/:ma/lich', authMiddleware, requirePermission(XEM), requireRole(...QUAN_LY), async (req: AuthRequest, res: Response) => {
    try {
        const b = req.body || {}
        if (typeof b.batLich !== 'boolean') return res.status(400).json({ success: false, error: 'Thiếu batLich (true/false).' })
        const cd = await datLich(khoSql(req.storePrisma!), String(req.params.ma), {
            batLich: b.batLich, gio: Number(b.gio ?? 7), phut: Number(b.phut ?? 0), nguoi: await tenNguoi(req),
        })
        if (cd.batLich) batCoRegistry(req.user?.storeSchema)
        res.json({ success: true, data: cd })
    } catch (e) { baoLoi(res, e, 'đặt lịch nhân viên AI') }
})

// ─── PATCH /api/nhan-vien-ai/de-xuat/:id — đổi trạng thái mục ─────────────────
router.patch('/de-xuat/:id', authMiddleware, requirePermission(XEM), async (req: AuthRequest, res: Response) => {
    try {
        const trangThai = String(req.body?.trangThai || '') as TrangThai
        if (!['moi', 'dang_lam', 'xong', 'bo_qua'].includes(trangThai)) {
            return res.status(400).json({ success: false, error: 'Trạng thái phải là moi / dang_lam / xong / bo_qua.' })
        }
        if ((trangThai === 'bo_qua' || trangThai === 'moi') && !laQuanLy(req)) {
            return res.status(403).json({ success: false, error: 'Chỉ quản lý / chủ cửa hàng được bỏ qua hoặc mở lại mục của nhân viên AI.' })
        }
        const kho = khoSql(req.storePrisma!)
        const cu = await kho.motDeXuat(String(req.params.id))
        // Mục người này không được xem (căn cứ từ công cụ thiếu quyền) ⇒ coi như không có
        if (!cu || locTheoQuyen([cu], await toolAiBiChan(req)).an) return res.status(404).json({ success: false, error: 'Không tìm thấy mục này.' })
        const moi = await doiTrangThai(kho, cu.id, trangThai, {
            ghiChu: req.body?.ghiChu === undefined ? undefined : String(req.body.ghiChu ?? ''),
            nguoi: await tenNguoi(req),
        })
        res.json({ success: true, data: moi })
    } catch (e) { baoLoi(res, e, 'cập nhật mục của nhân viên AI') }
})

export default router
