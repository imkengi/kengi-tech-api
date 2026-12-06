/**
 * PHẠM VI CHI NHÁNH CỦA BÁO CÁO (06/12/2026 — chủ shop «ok làm hết đi», mục "báo cáo, lãi lỗ theo chi nhánh").
 *
 * Web gắn lựa chọn ô "Chi nhánh" vào MỌI lệnh gọi (FE lib/apiClient.ts — `?branchId=<id>` hoặc `?all=true`; chi nhánh đang
 * đăng nhập thì không gửi gì), nhưng trước đây máy chủ chỉ đọc nó ở Hàng hoá / Tồn kho ⇒ 7 trang báo cáo có ô chọn mà số
 * không đổi. File này đọc lựa chọn đó MỘT chỗ cho mọi báo cáo.
 *
 * LUẬT (khớp canAccessBranch + POST /auth/switch-branch):
 *   1. Người làm ở chi nhánh PHỤ, vai trò không đi được mọi chi nhánh ⇒ LUÔN chỉ chi nhánh của mình — tham số gửi lên bị
 *      bỏ qua (y như getBranchFilter trước nay; gõ tay ?all=true không mở rộng được quyền).
 *   2. Còn lại (chủ / quản lý / người ở chi nhánh chính):
 *        ?all=true          ⇒ cả cửa hàng;
 *        ?branchId=<id>     ⇒ đúng chi nhánh đó. Chi nhánh CHÍNH gồm cả dòng KHÔNG gắn chi nhánh — đơn sàn, KiotViet,
 *                             mọi dòng ghi trước khi mở chi nhánh (quy ước của cả hệ thống, xem lib/daChiNhanh);
 *        không gửi gì        ⇒ như trước: token ở chi nhánh phụ ⇒ chi nhánh đó; token ở chi nhánh chính ⇒ cả cửa hàng.
 *      id lạ (chi nhánh đã xoá, gõ tay) ⇒ bỏ qua, về mặc định — không ném lỗi làm trắng cả trang.
 *
 * Thuế / sổ kế toán KHÔNG dùng file này: người nộp thuế là cả hộ kinh doanh (mọi chi nhánh gộp) — trang Soát thuế và Đối
 * chiếu sổ nói rõ điều đó thay cho ô chọn chi nhánh.
 */
import { NextFunction, Response } from 'express'
import { AuthRequest, getBranchFilter } from '../middleware/auth'
import { VAI_TRO_MOI_CHI_NHANH } from './chiNhanhDangNhap'
export { sqlChiNhanh, SQL_ID_CHI_NHANH_CHINH, sqlTonChiNhanh } from './sqlChiNhanh'

export interface PhamViBaoCao {
    /** null = cả cửa hàng */
    id: string | null
    /** chi nhánh được chọn là chi nhánh chính (⇒ gồm dòng không gắn chi nhánh) */
    laChinh: boolean
    ten: string | null
}

export const CA_CUA_HANG: PhamViBaoCao = Object.freeze({ id: null, laChinh: false, ten: null }) as PhamViBaoCao

/** Đệm cờ chi nhánh chính theo (schema, id) — đổi chi nhánh chính là việc hiếm; 5 phút là đủ, đỡ một lượt đọc mỗi yêu cầu. */
const DEM_MS = 5 * 60_000
const dem = new Map<string, { laChinh: boolean; ten: string | null; luc: number } | null>()

async function traChiNhanh(req: AuthRequest, id: string): Promise<{ laChinh: boolean; ten: string | null } | null> {
    const khoa = `${req.user?.storeSchema || req.user?.branchSchema || '?'}:${id}`
    const co = dem.get(khoa)
    if (co && Date.now() - co.luc < DEM_MS) return co
    const br = await (req.storePrisma as any)?.branch?.findUnique({ where: { id }, select: { id: true, name: true, isMainBranch: true } })
        .catch(() => null)
    if (!br) return null
    const ra = { laChinh: br.isMainBranch === true, ten: br.name ?? null, luc: Date.now() }
    if (dem.size > 2000) dem.clear()
    dem.set(khoa, ra)
    return ra
}

/** Người chỉ được xem chi nhánh của mình (luật 1). */
export function biGioiHanChiNhanh(req: AuthRequest): boolean {
    const vaiTro = String(req.user?.role || '').toLowerCase()
    return !req.user?.isMainBranch && !!req.user?.branchId && !VAI_TRO_MOI_CHI_NHANH.includes(vaiTro)
}

/** Phạm vi chi nhánh cho một yêu cầu báo cáo. Tính một lần rồi giữ trên req. */
export async function phamViBaoCao(req: AuthRequest): Promise<PhamViBaoCao> {
    const daCo = (req as any).__phamViBaoCao as PhamViBaoCao | undefined
    if (daCo) return daCo
    const tokenCn = req.user?.branchId || null
    const tokenLaPhu = !req.user?.isMainBranch && !!tokenCn
    let pv: PhamViBaoCao
    if (biGioiHanChiNhanh(req)) {
        pv = { id: tokenCn, laChinh: false, ten: null }
    } else {
        const q: any = req.query || {}
        const tatCa = String(q.all ?? '').toLowerCase() === 'true'
        const chon = String(q.branchId ?? '').trim()
        const br = !tatCa && chon ? await traChiNhanh(req, chon) : null
        if (tatCa) pv = CA_CUA_HANG
        else if (chon && br) pv = { id: chon, laChinh: br.laChinh, ten: br.ten }
        else if (tokenLaPhu) pv = { id: tokenCn, laChinh: false, ten: null }
        else pv = CA_CUA_HANG
    }
    ;(req as any).__phamViBaoCao = pv
    return pv
}

/** Middleware: tính phạm vi trước khi vào route (cho hàm lọc ĐỒNG BỘ như dieuKienLocGiaoDich). Đặt SAU authMiddleware. */
export async function napPhamViBaoCao(req: AuthRequest, _res: Response, next: NextFunction) {
    try { await phamViBaoCao(req) } catch { /* không tính được ⇒ hàm lọc rơi về getBranchFilter như trước */ }
    next()
}

/** Điều kiện Prisma theo phạm vi: {} · { branchId } · chi nhánh chính = { OR: [id, null] }. */
export function whereChiNhanh(pv: PhamViBaoCao, cot = 'branchId'): Record<string, any> {
    if (!pv.id) return {}
    return pv.laChinh ? { OR: [{ [cot]: pv.id }, { [cot]: null }] } : { [cot]: pv.id }
}

/** Điều kiện Prisma cho route đã chạy napPhamViBaoCao; chưa chạy ⇒ getBranchFilter như trước (không đổi hành vi). */
export function locChiNhanhBaoCao(req: AuthRequest): Record<string, any> {
    const pv = (req as any).__phamViBaoCao as PhamViBaoCao | undefined
    return pv ? whereChiNhanh(pv) : getBranchFilter(req)
}

/** Mảnh khoá đệm: hai phạm vi khác nhau không bao giờ dùng chung một bản đệm. */
export function khoaPhamVi(pv: PhamViBaoCao): string {
    return pv.id ? `cn:${pv.id}` : 'all'
}

/** `{ branchId }` cho các hàm SQL thô của lib/queries (null = cả cửa hàng). */
export function locSqlChiNhanh(pv: PhamViBaoCao): Record<string, any> {
    return pv.id ? { branchId: pv.id } : {}
}
