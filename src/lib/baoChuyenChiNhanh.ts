/**
 * BÁO PHIẾU CHUYỂN CHI NHÁNH (06/12/2026 — chủ shop «ok làm hết đi», mục "báo cho chi nhánh nhận"; trước đó chỉ có số vàng
 * trên menu web tự làm mới 3 phút một lần).
 *
 *   - GỬI        ⇒ báo chi nhánh NHẬN: hàng đang tới, bấm Nhận khi hàng về.
 *   - NHẬN THIẾU ⇒ báo chi nhánh GỬI: phần thiếu đã tự về lại kho gửi — soát lại hàng.
 *   - HUỶ        ⇒ báo chi nhánh NHẬN: khỏi chờ, hàng đã về lại kho gửi.
 *
 * Mỗi lần: MỘT tin bền (bảng Notification — chuông web + màn Thông báo trên app; cả cửa hàng thấy như mọi tin khác) + PUSH chỉ
 * tới máy của người làm ở chi nhánh được báo (User.branchId; chi nhánh CHÍNH gồm cả người chưa gán chi nhánh) và quản trị /
 * quản lý (vai trò đi được mọi chi nhánh — khớp POST /auth/switch-branch), TRỪ chính người vừa bấm.
 *
 * Type `chuyen_chi_nhanh` khai ĐỦ 3 nơi (memory thong-bao-nhom-kenh-android): BE phanNhomThongBao (nhóm kho, route
 * chuyen-chi-nhanh), Android NotificationWorker.nhomCuaLoai/manCuaLoai, chuông web NotificationDropdown.
 *
 * KHÔNG BAO GIỜ NÉM: phiếu đã ghi xong là chính, báo là phụ — lỗi chỉ ghi log.
 */
import { sendPushToStore, DAU_TIN_HANG_DANG_TOI, webTinChuyenChiNhanh } from '../routes/notifications'
import { ROLE_PERMISSIONS, effectivePermissions, permissionSatisfied } from './rolePermissions'

export const LOAI_TIN_CHUYEN = 'chuyen_chi_nhanh'
export const ROUTE_TIN_CHUYEN = 'chuyen-chi-nhanh'
/** Vai trò đi được mọi chi nhánh (POST /auth/switch-branch: admin/manager/superadmin) + chủ cửa hàng. */
const VAI_TRO_MOI_CHI_NHANH = ['owner', 'admin', 'manager', 'superadmin']

export type LoaiBaoChuyen = 'gui' | 'nhan_thieu' | 'huy'

export interface PhieuDeBao {
    code: string
    tu: { id: string; name: string; laChiNhanhChinh?: boolean }
    den: { id: string; name: string; laChiNhanhChinh?: boolean }
    /** số mã hàng (dòng) */
    soMa: number
    /** tổng số lượng gửi */
    tongSl: number
    /** số lượng nhận thiếu (chỉ tin nhận thiếu) */
    thieu?: number
    /** người bấm — tên hiện trong tin */
    nguoi?: string | null
}

const so = (n: number) => Math.round(Number(n) || 0).toLocaleString('vi-VN')

/** Tiêu đề + nội dung tin (hàm thuần — bộ kiểm soi chữ). */
export function soanTinChuyen(loai: LoaiBaoChuyen, p: PhieuDeBao): { title: string; message: string } {
    const ai = p.nguoi ? ` (${p.nguoi})` : ''
    if (loai === 'gui') {
        return {
            title: `${DAU_TIN_HANG_DANG_TOI} ${p.den.name}: ${p.code}`,
            message: `${p.tu.name}${ai} gửi ${so(p.soMa)} mã, ${so(p.tongSl)} sản phẩm. Kiểm đếm khi hàng tới rồi bấm Nhận — thiếu thì sửa số thực nhận, phần thiếu tự về lại ${p.tu.name}.`,
        }
    }
    if (loai === 'nhan_thieu') {
        return {
            title: `⚠️ ${p.code}: ${p.den.name} nhận thiếu ${so(p.thieu || 0)}`,
            message: `${p.den.name}${ai} chỉ nhận ${so(p.tongSl - (p.thieu || 0))}/${so(p.tongSl)} sản phẩm. Phần thiếu ${so(p.thieu || 0)} đã tự cộng lại kho ${p.tu.name} — soát lại hàng thực tế.`,
        }
    }
    return {
        title: `↩️ ${p.code} đã huỷ — không phải chờ nhận`,
        message: `${p.tu.name}${ai} huỷ phiếu chuyển tới ${p.den.name}: ${so(p.tongSl)} sản phẩm đã về lại kho ${p.tu.name}.`,
    }
}

/** Quyền mở được trang Chuyển Chi Nhánh (khớp XEM của routes/chuyenChiNhanh + menu web). */
const QUYEN_XEM_CHUYEN = ['inventory.view', 'inventory.transfer', 'inventory.receive']

/**
 * Người nhận push: người làm ở chi nhánh `cn` (chi nhánh chính gồm người chưa gán chi nhánh) + vai trò đi mọi chi nhánh, CHỈ
 * người mở được trang Chuyển Chi Nhánh (thu ngân không có quyền kho thì bấm tin cũng 403 — không báo), trừ `tru` (người bấm).
 */
export async function nguoiNhanTinChuyen(prisma: any, cn: { id: string; laChiNhanhChinh?: boolean }, tru?: string | null): Promise<string[]> {
    const ds: any[] = await prisma.user.findMany({
        where: {
            OR: [
                { role: { in: VAI_TRO_MOI_CHI_NHANH } },
                { branchId: cn.id },
                ...(cn.laChiNhanhChinh ? [{ branchId: null }] : []),
            ],
        },
        select: { id: true, role: true, permissions: true },
    })
    const ra = ds.filter(u => {
        const vaiTro = String(u.role || '').toLowerCase()
        if (ROLE_PERMISSIONS[vaiTro]?.includes('*')) return true
        let luu: string[] = []
        try { luu = JSON.parse(u.permissions || '[]') } catch { luu = [] }
        const co = effectivePermissions(vaiTro, Array.isArray(luu) ? luu : [])
        return QUYEN_XEM_CHUYEN.some(q => permissionSatisfied(q, co))
    })
    return [...new Set(ra.map(u => String(u.id)))].filter(id => id !== (tru || ''))
}

/** Ghi tin + bắn push. Trả số máy đã bắn (0 khi lỗi / không ai có máy) — không bao giờ ném. */
export async function baoPhieuChuyen(prisma: any, loai: LoaiBaoChuyen, p: PhieuDeBao, nguoiBamId?: string | null): Promise<{ tinId: string | null; push: number }> {
    try {
        const { title, message } = soanTinChuyen(loai, p)
        const tin = await prisma.notification.create({ data: { type: LOAI_TIN_CHUYEN, title, message } }).catch((e: any) => {
            console.error(`[chuyen-chi-nhanh] ${p.code}: ghi tin "${loai}" lỗi:`, e?.message || e)
            return null
        })
        const cnBao = loai === 'nhan_thieu' ? p.tu : p.den
        const chiNguoi = await nguoiNhanTinChuyen(prisma, cnBao, nguoiBamId)
        const push = await sendPushToStore(prisma, title, message, {
            id: tin?.id, type: LOAI_TIN_CHUYEN, route: ROUTE_TIN_CHUYEN, nhom: 'kho', web: webTinChuyenChiNhanh(title), chiNguoi,
        })
        return { tinId: tin?.id ?? null, push }
    } catch (e: any) {
        console.error(`[chuyen-chi-nhanh] ${p?.code}: báo "${loai}" lỗi:`, e?.message || e)
        return { tinId: null, push: 0 }
    }
}
