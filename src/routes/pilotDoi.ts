// ═══════════════════════════════════════════════════════════════════════════════
//  TRUNG TÂM PILOT (Đội Pilot) — API cho kengi.vn/pilot-doi (05/12/2026)
//
//  Một bảng cho MỌI gian Shopee / TikTok / Lazada của cửa hàng: gian nào đang chạy, lượt cuối ra sao, nháp chờ duyệt, lượt ghi
//  hôm nay, cầu dao (lỗi liên tiếp ⇒ máy tự tạm dừng gian), DỪNG KHẨN CẤP cả cửa hàng. Nghiệp vụ ở lib/pilotDoi.ts.
//
//  Xác thực: authMiddleware. Tiện ích: cửa hàng phải được bật ÍT NHẤT MỘT Pilot (shopee / tiktok / lazada / facebook) — sửa một gian
//  của sàn chưa bật ⇒ 403. Đọc: cùng quyền xem như trang Pilot (có số tiền — giá trị đơn 7 ngày). Ghi: quản lý / chủ, khoá read,write.
//  Dừng khẩn cấp: Shopee / TikTok / Lazada / Facebook Pilot chạy như Xem trước (máy / AI thôi tự ghi); người duyệt tay vẫn được;
//  Ads Pilot KHÔNG theo (chu kỳ của nó đang tự tắt chiến dịch lỗ).
// ═══════════════════════════════════════════════════════════════════════════════

import { Router, Response, NextFunction } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { ToolError } from '../lib/mcpTypes'
import { tienIchCuaHang, TIEN_ICH_CHI_QUAN_TRI } from '../lib/tienIchCuaHang'
import { chanXemPilot } from '../lib/quyenXemPilot'
import { khoDoiSql, xayTrangThaiDoi, datKhanCap, suaGianDoi, laSanDoi, TEN_SAN, type SanDoi } from '../lib/pilotDoi'

const router = Router()
const QUAN_LY = ['admin', 'manager', 'owner', 'superadmin']

const nguoi = (req: AuthRequest) => (req.user as any)?.email || req.user?.userId || null

function lyDoKhongGhi(req: AuthRequest): string | null {
    const scopes = (req as any).apiKeyScopes
    if (scopes !== undefined && !/admin|write|\*/i.test(String(scopes))) return 'API key chỉ có quyền đọc — Trung tâm Pilot cần khoá read,write.'
    if (!QUAN_LY.includes(String(req.user?.role || ''))) return 'Chỉ quản lý / chủ cửa hàng được điều hành Pilot.'
    return null
}

function traLoi(res: Response, e: any, viec: string) {
    if (e instanceof ToolError) { res.status(400).json({ error: e.message }); return }
    console.error(`[TrungTamPilot] ${viec} lỗi:`, e?.message || e)
    res.status(500).json({ error: `Lỗi máy chủ khi ${viec}: ${String(e?.message || e).slice(0, 300)}` })
}

/** Cửa hàng phải có ít nhất một tiện ích Pilot; danh sách gắn vào req cho các bước sau. Đọc registry hỏng ⇒ 503 (vẫn chặn). */
async function chanChuaBat(req: AuthRequest, res: Response, next: NextFunction) {
    let ds: string[]
    try { ds = await tienIchCuaHang(String(req.user?.storeCode || '')) } catch (e: any) {
        console.error('[TrungTamPilot] không đọc được tiện ích:', e?.message || e)
        res.status(503).json({ error: 'Chưa kiểm tra được cửa hàng có được dùng Pilot hay không — thử lại sau ít phút.', ma: 'khong_kiem_duoc_tien_ich' }); return
    }
    const co = ds.filter(x => TIEN_ICH_CHI_QUAN_TRI.includes(x))
    if (!co.length) { res.status(403).json({ error: 'Cửa hàng chưa được bật Pilot nào. Đây là tiện ích Kengi bật riêng cho từng cửa hàng — liên hệ Kengi để được bật.', ma: 'chua_bat_tien_ich' }); return }
    ;(req as any).tienIchPilot = co
    next()
}

const chanXem = chanXemPilot('Trung tâm Pilot', true)

router.get('/state', authMiddleware, chanChuaBat, chanXem, async (req: AuthRequest, res: Response) => {
    if (!req.storePrisma) { res.status(401).json({ error: 'Chưa xác thực cửa hàng' }); return }
    try { res.json(await xayTrangThaiDoi(req.storePrisma as any, { tienIch: (req as any).tienIchPilot || [] })) } catch (e) { traLoi(res, e, 'đọc Trung tâm Pilot') }
})

/** Gian phải thuộc cửa hàng, đúng sàn, và sàn đó đã được bật Pilot. */
async function gianHopLe(req: AuthRequest, b: any): Promise<{ platform: SanDoi; ch: any }> {
    if (!laSanDoi(b?.platform)) throw new ToolError('Sàn phải là shopee / tiktok / lazada.')
    const platform = b.platform as SanDoi
    if (!((req as any).tienIchPilot || []).includes(`${platform}_pilot`)) throw new ToolError(`Cửa hàng chưa được bật ${TEN_SAN[platform]} Pilot.`)
    const ch = await (req.storePrisma as any).onlineChannel.findFirst({ where: { id: String(b?.channelId || ''), platform }, select: { id: true, name: true } })
    if (!ch) throw new ToolError(`Không thấy gian ${TEN_SAN[platform]} này trong cửa hàng.`)
    return { platform, ch }
}

type Viec = (req: AuthRequest, b: any) => Promise<any>
const VIEC: Record<string, Viec> = {
    /** Dừng khẩn cấp / bỏ dừng: { bat: boolean, lyDo? } */
    'khan-cap': async (req, b) => {
        if (typeof b?.bat !== 'boolean') throw new ToolError('Thiếu bat: true (dừng) / false (bỏ dừng).')
        return { khanCap: await datKhanCap(khoDoiSql(req.storePrisma as any), { bat: b.bat, lyDo: b?.lyDo, nguoi: nguoi(req) }) }
    },
    /** Sửa một gian: { platform, channelId, tamDung?, lyDo?, cheDo?, nhipPhut?, tranGhiNgay? } — null ở ghi đè = theo chung. Ghi đè chế
     *  độ / nhịp / trần chỉ có tác dụng khi Shopee Pilot chạy «cả các gian» (TikTok / Lazada Pilot quản một gian: chỉ tạm dừng). */
    gian: async (req, b) => {
        const { platform, ch } = await gianHopLe(req, b)
        const coGhiDe = ['cheDo', 'nhipPhut', 'tranGhiNgay'].some(k => b?.[k] !== undefined)
        if (coGhiDe && platform !== 'shopee') throw new ToolError(`${TEN_SAN[platform]} Pilot quản một gian — chế độ / nhịp / trần chỉnh ở trang ${TEN_SAN[platform]} Pilot. Ở đây chỉ tạm dừng / chạy lại.`)
        return {
            gian: await suaGianDoi(khoDoiSql(req.storePrisma as any), {
                platform, channelId: ch.id, tenGian: ch.name, nguoi: nguoi(req),
                ...(typeof b?.tamDung === 'boolean' ? { tamDung: b.tamDung, lyDo: b?.lyDo } : {}),
                ...(b?.cheDo !== undefined ? { cheDo: b.cheDo } : {}),
                ...(b?.nhipPhut !== undefined ? { nhipPhut: b.nhipPhut === null ? null : Number(b.nhipPhut) } : {}),
                ...(b?.tranGhiNgay !== undefined ? { tranGhiNgay: b.tranGhiNgay === null ? null : Number(b.tranGhiNgay) } : {}),
            }),
        }
    },
    /** Hẹn gian chạy lượt kế ngay (lịch đội gác mỗi phút): { platform, channelId } — chỉ Shopee Pilot chạy «cả các gian». */
    'chay-ngay': async (req, b) => {
        const { platform, ch } = await gianHopLe(req, b)
        if (platform !== 'shopee') throw new ToolError(`${TEN_SAN[platform]} Pilot: bấm «Chạy chu kỳ» ở trang ${TEN_SAN[platform]} Pilot.`)
        const kho = khoDoiSql(req.storePrisma as any)
        const cu = await kho.layGian(platform, ch.id)
        if (cu?.tamDung) throw new ToolError(`Gian "${ch.name}" đang tạm dừng — bấm «Chạy lại» trước.`)
        const g = await kho.suaGian(platform, ch.id, { nextRunAt: Date.now() })
        await kho.ghiNhatKy({ nguoi: nguoi(req), viec: 'chay-ngay', chiTiet: { platform, channelId: ch.id, ten: ch.name } })
        return { gian: g, message: 'Đã hẹn — gian chạy trong vài phút tới nếu lịch Shopee Pilot đang bật và chạy «cả các gian».' }
    },
}

router.post('/:action', authMiddleware, chanChuaBat, chanXem, async (req: AuthRequest, res: Response) => {
    if (!req.storePrisma) { res.status(401).json({ error: 'Chưa xác thực cửa hàng' }); return }
    const viec = VIEC[String(req.params.action)]
    if (!viec) { res.status(404).json({ error: `Không có thao tác "${req.params.action}"` }); return }
    const lyDo = lyDoKhongGhi(req)
    if (lyDo) { res.status(403).json({ error: lyDo }); return }
    try { res.json({ result: await viec(req, req.body || {}) }) } catch (e) { traLoi(res, e, String(req.params.action)) }
})

export default router
