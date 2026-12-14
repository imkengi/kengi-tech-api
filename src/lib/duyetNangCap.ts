// ═══════════════════════════════════════════════════════════════════════════════
//  DUYỆT YÊU CẦU NÂNG CẤP GÓI — PUT /api/admin/upgrade-requests/:storeCode/:id/approve (routes/admin.ts)
//
//  Cửa hàng gửi yêu cầu ở Cài đặt → Gói dịch vụ (POST /upgrade-requests, routes/upgradeRequests.ts); quản trị duyệt ở
//  kengi.vn/admin → «Yêu cầu nâng cấp». Duyệt THAY addOns của cửa hàng bằng danh sách trong yêu cầu, trừ tiện ích
//  chỉ-quản-trị (Shopee/Facebook/TikTok/Lazada Pilot) — chúng giữ nguyên hiện trạng (lib/tienIchCuaHang).
//
//  14/12/2026 — lỗi thấy 01/11: form cũ (PlanSelector) khởi tạo tiện ích RỖNG ⇒ cửa hàng chỉ đổi gói là yêu cầu THIẾU
//  tiện ích đang trả tiền; duyệt xong mất «Bán Online» / «Kế toán» (menu đơn sàn, chat… ẩn) mà không ai hay. Form đã
//  điền sẵn cái đang có từ 03/12 (FE dashboard-settings/muc/GoiDichVu.tsx). Chủ shop chốt 14/12: GIỮ «thay» (cửa hàng
//  được tự bỏ tiện ích) nhưng KHÔNG BAO GIỜ bỏ âm thầm — tiện ích nào sắp bị bỏ thì quản trị phải xác nhận ĐÚNG danh
//  sách đó (`xacNhanBo`); thiếu ⇒ 409 `se_bo_tien_ich`, không đổi gì. Chốt ở máy chủ nên phủ cả những đường form không
//  canh được: tab Cài đặt cũ còn mở, gọi thẳng API, quản trị bật thêm tiện ích trong lúc yêu cầu đang chờ.
//
//  Bộ soát: scripts/check-duyet-nang-cap.ts (chạy thật hàm duyệt với client giả).
// ═══════════════════════════════════════════════════════════════════════════════

import { docTienIch, tienIchSauDuyet, xoaDemTienIch } from './tienIchCuaHang'

/** Đủ dùng cho việc duyệt — registryPrisma thật, hoặc client giả của bộ soát. */
export interface ClientRegistry {
    store: {
        findUnique(args: { where: { code: string } }): Promise<{ schema: string; addOns?: unknown; extraBranches?: unknown } | null>
        update(args: { where: { code: string }; data: { plan: string; addOns: string; extraBranches: number } }): Promise<unknown>
    }
}

/** Đủ dùng cho việc duyệt — getStorePrisma(schema) thật, hoặc client giả của bộ soát. */
export interface ClientCuaHang {
    $queryRawUnsafe(sql: string, ...thamSo: unknown[]): Promise<any>
    $executeRawUnsafe(sql: string, ...thamSo: unknown[]): Promise<number>
    branch: {
        count(args: { where: { status: string } }): Promise<number>
        create(args: { data: { name: string; code: string; status: string } }): Promise<unknown>
    }
    notification: { create(args: { data: { title: string; message: string; type: string } }): Promise<unknown> }
}

export type KetQuaDuyet = { ma: number; than: Record<string, unknown> }

const KHONG_CON_CHO = 'Yêu cầu không còn chờ duyệt (đã duyệt / từ chối / huỷ) hoặc không tồn tại'
const TEN_GOI: Record<string, string> = { retail: 'Bán Lẻ', wholesale: 'Bán Sỉ', full: 'Đầy Đủ' }

/** Phần quản trị cần thấy TRƯỚC khi bấm Duyệt — gắn vào từng yêu cầu ĐANG CHỜ ở GET /admin/upgrade-requests.
 *  Yêu cầu đã xong (duyệt / từ chối) thì không còn gì «sẽ» xảy ra ⇒ {}. */
export function xemTruocDuyet(yeuCau: { status?: unknown; addOns?: unknown }, addOnsCuaHang: unknown):
    { tienIchHienTai?: string[]; seThem?: string[]; seBo?: string[] } {
    if (yeuCau?.status !== 'pending') return {}
    const { them, bo } = tienIchSauDuyet(yeuCau.addOns, addOnsCuaHang)
    return { tienIchHienTai: docTienIch(addOnsCuaHang), seThem: them, seBo: bo }
}

export async function duyetYeuCauNangCap(o: {
    registry: ClientRegistry
    layClient: (schema: string) => ClientCuaHang
    storeCode: string
    id: string
    /** body.xacNhanBo — mảng id tiện ích quản trị ĐÃ xác nhận cho bỏ (trang admin gửi đúng `seBo` đã hiện). */
    xacNhanBo?: unknown
}): Promise<KetQuaDuyet> {
    const { registry, storeCode, id } = o
    const store = await registry.store.findUnique({ where: { code: storeCode } })
    if (!store) return { ma: 404, than: { success: false, error: 'Store not found' } }
    const sp = o.layClient(store.schema)

    const rows: any[] = await sp.$queryRawUnsafe(`SELECT * FROM "UpgradeRequest" WHERE "id" = $1 AND "status" = 'pending'`, id)
    const request = rows?.[0]
    if (!request) return { ma: 409, than: { success: false, error: KHONG_CON_CHO } }

    /* Tính trên hiện trạng LÚC DUYỆT (không phải lúc cửa hàng gửi): quản trị bật thêm gì trong lúc chờ mà yêu cầu không
     * có thì cũng hiện ra ở đây để xác nhận, không rơi âm thầm. */
    const { ketQua, them, bo } = tienIchSauDuyet(request.addOns, store.addOns)
    const daXacNhan = Array.isArray(o.xacNhanBo) ? o.xacNhanBo.map(String) : []
    const chuaXacNhan = bo.filter(x => !daXacNhan.includes(x))
    if (chuaXacNhan.length) {
        return {
            ma: 409,
            than: {
                success: false, ma: 'se_bo_tien_ich', seBo: bo, seThem: them,
                error: `Duyệt yêu cầu này sẽ BỎ tiện ích cửa hàng đang dùng: ${chuaXacNhan.join(', ')} — xác nhận rồi duyệt lại`,
            },
        }
    }

    /* Chỉ duyệt yêu cầu ĐANG CHỜ (03/12/2026) — giành bằng một câu UPDATE có điều kiện: bấm đúp / mở hai tab thì chỉ một
     * lần đi tiếp (trước đây duyệt lần hai chạy lại toàn bộ, kể cả tạo chi nhánh); yêu cầu vừa bị huỷ giữa chừng ⇒ 409. */
    const soDuyet = await sp.$executeRawUnsafe(
        `UPDATE "UpgradeRequest" SET "status" = 'approved', "updatedAt" = NOW() WHERE "id" = $1 AND "status" = 'pending'`, id
    )
    if (!soDuyet) return { ma: 409, than: { success: false, error: KHONG_CON_CHO } }

    await registry.store.update({
        where: { code: storeCode },
        data: {
            plan: request.requestedPlan,
            /* THAY theo danh sách cửa hàng xin; tiện ích chỉ-quản-trị giữ hiện trạng (01/11/2026); phần bị bỏ (nếu có)
             * quản trị đã xác nhận ở trên (14/12/2026). */
            addOns: JSON.stringify(ketQua),
            extraBranches: Number(request.extraBranches) || 0,
        },
    })
    xoaDemTienIch(storeCode)

    /* Tự tạo chi nhánh cho PHẦN TĂNG thêm (03/12/2026). Trước đây mỗi lần duyệt tạo ĐỦ `extraBranches` chi nhánh mới —
     * cửa hàng đang có 2 chi nhánh thêm, xin đổi gói (vẫn 2) là bị đẻ thêm 2 chi nhánh «Chi nhánh 4/5» trống. Giờ:
     * chỉ tạo số tăng so với gói cũ, và không vượt hạn mức 1 + extraBranches tính trên chi nhánh đang hoạt động. */
    const truoc = docTienIch(store.addOns).includes('extra_branch') ? Number(store.extraBranches || 0) : 0
    let soDaTao = 0
    if (ketQua.includes('extra_branch') && Number(request.extraBranches) > 0) {
        const existingBranches = await sp.branch.count({ where: { status: 'active' } })
        const canTao = Math.max(0, Math.min(Number(request.extraBranches) - truoc, 1 + Number(request.extraBranches) - existingBranches))
        for (let i = 0; i < canTao; i++) {
            const branchNum = existingBranches + i + 1
            try {
                await sp.branch.create({
                    data: {
                        name: `Chi nhánh ${branchNum}`,
                        code: `${storeCode}-CN${branchNum}`,
                        status: 'active',
                    },
                })
                soDaTao++
                console.log(`[Admin] Auto-created branch: ${storeCode}-CN${branchNum}`)
            } catch (branchErr) {
                console.error(`[Admin] Failed to create branch ${branchNum}:`, branchErr)
            }
        }
    }

    console.log(`[Admin] Approved upgrade: ${storeCode} → ${request.requestedPlan}` +
        `${them.length ? ` · thêm ${them.join(',')}` : ''}${bo.length ? ` · bỏ ${bo.join(',')} (đã xác nhận)` : ''}`)

    try {
        await sp.notification.create({
            data: {
                title: '✅ Yêu cầu nâng cấp đã được duyệt',
                message: `Gói dịch vụ của bạn đã được nâng cấp lên ${TEN_GOI[request.requestedPlan] || request.requestedPlan}${soDaTao > 0 ? `. ${soDaTao} chi nhánh mới đã được tạo.` : ''}`,
                type: 'success',
            },
        })
    } catch { /* notification table might not exist */ }

    return { ma: 200, than: { success: true, message: 'Đã duyệt yêu cầu nâng cấp', daThem: them, daBo: bo } }
}
