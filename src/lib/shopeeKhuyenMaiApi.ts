/* ═══════════════════════════════════════════════════════════════════════════════
 *  SHOPEE — COMBO KHUYẾN MÃI (Bundle Deal) + MUA KÈM DEAL SỐC / QUÀ TẶNG KÈM (Add-on Deal) — v2 (05/12/2026)
 *
 *  Viết theo tài liệu Shopee Open Platform v2 (đọc 05/12/2026: v2.bundle_deal.*, v2.add_on_deal.*), CHƯA đo trên gian thật —
 *  lần gọi thật đầu tiên phải đọc kỹ Nhật ký Shopee Pilot. Những điểm tài liệu KHÔNG nói rõ:
 *    - add_bundle_deal đánh dấu fix_price / discount_percentage / discount_value cùng "bắt buộc" nhưng chú thích "chỉ nhập theo
 *      rule_type" ⇒ chỉ gửi trường của đúng loại;
 *    - giá món quà (promotion_type 1 — quà tặng kèm khi đủ mức chi) không có trường nào ⇒ KHÔNG gửi sub_item_input_price cho quà;
 *    - get_bundle_deal_item không có phân trang.
 *
 *  KHÔNG sửa services/platforms/shopee.ts: gọi qua apiUrl / shopeeFetch / parseResponse của chính ShopeeService (cùng ký, cùng máy
 *  trung chuyển Tino, cùng hạn giờ, cùng ngắt mạch). Lệnh TẠO / THÊM / XOÁ gửi MỘT lần (soLan = 1): đứt mạng sau khi Shopee đã nhận
 *  mà gửi lại là tạo TRÙNG deal. Lỗi KHÔNG RÕ Shopee đã nhận chưa (mạng / quá hạn / HTTP 5xx / phản hồi không phải JSON / lỗi phía
 *  máy chủ Shopee) ⇒ ném lỗi mang `khongRo: true` — bên gọi đọc lại deal để đối soát. Lỗi Shopee trả RÕ ⇒ "Shopee <api>: <mã> - <lời>".
 * ═══════════════════════════════════════════════════════════════════════════════ */

/** Lời gọi qua ShopeeService (thuộc tính private của TS — lúc chạy là hàm thường của đối tượng). */
function goi(svc: any) {
    if (!svc || typeof svc.apiUrl !== 'function' || typeof svc.shopeeFetch !== 'function' || typeof svc.parseResponse !== 'function') {
        throw new Error('Dịch vụ Shopee không hỗ trợ API khuyến mãi (thiếu apiUrl / shopeeFetch / parseResponse)')
    }
    return {
        url: (path: string): string => svc.apiUrl(path),
        fetch: (url: string, method: 'GET' | 'POST', body?: any, soLan?: number): Promise<any> => svc.shopeeFetch(url, method, body, soLan),
        parse: (res: any): Promise<any> => svc.parseResponse(res),
    }
}

const tenApi = (path: string) => path.replace(/^\/api\/v2\//, '').replace(/^[a-z_]+\//, '')
const loiNoiBo = (ma: string) => /inner|server|system|busy|timeout|time_out|internal/i.test(ma)

/** Lỗi KHÔNG RÕ Shopee đã nhận lệnh chưa — bên gọi đối soát trước khi làm lại. */
export function loiKhongRoKm(api: string, lyDo: string): Error & { khongRo: true } {
    return Object.assign(new Error(`KHÔNG RÕ Shopee đã nhận ${api} chưa: ${String(lyDo).slice(0, 300)}`), { khongRo: true as const })
}
export const laKhongRoKm = (e: any): boolean => e?.khongRo === true

/** ĐỌC (GET): thử lại như mọi lời đọc khác (an toàn — không đổi gì trên Shopee). */
async function doc(svc: any, path: string, q: Record<string, string | number | undefined>): Promise<any> {
    const g = goi(svc)
    const ts = Object.entries(q).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `&${k}=${encodeURIComponent(String(v))}`).join('')
    const data = await g.parse(await g.fetch(`${g.url(path)}${ts}`, 'GET'))
    if (data?.error) throw new Error(`Shopee ${tenApi(path)}: ${data.error} - ${data.message || ''}`.trim())
    return data?.response || {}
}

/** GHI (POST) MỘT lần. Không rõ đã nhận ⇒ lỗi khongRo; Shopee từ chối rõ ⇒ Error thường. */
async function ghi(svc: any, path: string, body: any): Promise<any> {
    const g = goi(svc)
    const api = tenApi(path)
    let res: any
    try { res = await g.fetch(g.url(path), 'POST', body, 1) } catch (e: any) {
        // ngắt mạch máy trung chuyển mở TRƯỚC khi gửi (chuaGui) ⇒ chắc chắn chưa gửi: lỗi rõ
        if (e?.ngatMachProxy === true || e?.chuaGui === true) throw new Error(`Shopee ${api}: chưa gửi — ${String(e?.message || e).slice(0, 200)}`)
        throw loiKhongRoKm(api, String(e?.message || e))
    }
    let data: any
    try { data = await g.parse(res) } catch (e: any) { throw loiKhongRoKm(api, String(e?.message || e)) }
    if (Number(res?.status) >= 500) throw loiKhongRoKm(api, `HTTP ${res.status}${data?.error ? ` ${data.error} - ${data.message}` : ''}`)
    if (data?.error) {
        if (loiNoiBo(String(data.error))) throw loiKhongRoKm(api, `${data.error} - ${data.message || ''}`)
        throw new Error(`Shopee ${api}: ${data.error} - ${data.message || ''}`.trim())
    }
    return data?.response || {}
}

const giay = (ms: number) => Math.floor(ms / 1000)

// ─── Combo khuyến mãi (Bundle Deal) ──────────────────────────────────────────────

/** rule_type: 1 = đồng giá cả combo (fix_price), 2 = giảm % (discount_percentage), 3 = giảm số tiền (discount_value). */
export type LoaiQuyTac = 'dong-gia' | 'phan-tram' | 'giam-tien'
export const MA_QUY_TAC: Record<LoaiQuyTac, number> = { 'dong-gia': 1, 'phan-tram': 2, 'giam-tien': 3 }
const TU_MA_QUY_TAC: Record<number, LoaiQuyTac> = { 1: 'dong-gia', 2: 'phan-tram', 3: 'giam-tien' }

export interface BacCombo { soMon: number; giaCombo?: number; phanTram?: number; giamTien?: number }
export interface QuyTacCombo extends BacCombo { loai: LoaiQuyTac; bacThem?: BacCombo[] }

function bacGui(loai: LoaiQuyTac, b: BacCombo): any {
    return {
        min_amount: Math.floor(b.soMon),
        ...(loai === 'dong-gia' ? { fix_price: Number(b.giaCombo) } : {}),
        ...(loai === 'phan-tram' ? { discount_percentage: Math.floor(Number(b.phanTram)) } : {}),
        ...(loai === 'giam-tien' ? { discount_value: Number(b.giamTien) } : {}),
    }
}

function docBac(loai: LoaiQuyTac, r: any): BacCombo {
    return {
        soMon: Number(r?.min_amount) || 0,
        ...(loai === 'dong-gia' ? { giaCombo: Number(r?.fix_price) || 0 } : {}),
        ...(loai === 'phan-tram' ? { phanTram: Number(r?.discount_percentage) || 0 } : {}),
        ...(loai === 'giam-tien' ? { giamTien: Number(r?.discount_value) || 0 } : {}),
    }
}

export interface ComboShopee { id: number; ten: string; batDau: number; ketThuc: number; quyTac: QuyTacCombo | null; gioiHanMua: number | null }

function docCombo(r: any): ComboShopee {
    const luat = r?.bundle_deal_rule || {}
    const loai = TU_MA_QUY_TAC[Number(luat.rule_type)]
    return {
        id: Number(r?.bundle_deal_id) || 0, ten: String(r?.name || ''),
        batDau: (Number(r?.start_time) || 0) * 1000, ketThuc: (Number(r?.end_time) || 0) * 1000,
        quyTac: loai ? { loai, ...docBac(loai, luat), bacThem: (Array.isArray(luat.additional_tiers) ? luat.additional_tiers : []).map((t: any) => docBac(loai, t)) } : null,
        gioiHanMua: r?.purchase_limit != null ? Number(r.purchase_limit) : null,
    }
}

/** Tạo combo rỗng ⇒ bundle_deal_id. `batDau` / `ketThuc` epoch ms. */
export async function taoCombo(svc: any, b: { ten: string; batDau: number; ketThuc: number; quyTac: QuyTacCombo; gioiHanMua: number }): Promise<number> {
    const q = b.quyTac
    const r = await ghi(svc, '/api/v2/bundle_deal/add_bundle_deal', {
        rule_type: MA_QUY_TAC[q.loai], ...bacGui(q.loai, q),
        start_time: giay(b.batDau), end_time: giay(b.ketThuc), name: String(b.ten).slice(0, 25),
        purchase_limit: Math.max(1, Math.floor(b.gioiHanMua) || 1),
        ...(q.bacThem?.length ? { additional_tiers: q.bacThem.slice(0, 2).map(t => bacGui(q.loai, t)) } : {}),
    })
    const id = Number(r?.bundle_deal_id)
    if (!id) throw loiKhongRoKm('add_bundle_deal', `Shopee không trả bundle_deal_id: ${JSON.stringify(r).slice(0, 200)}`)
    return id
}

export interface KetQuaThemMon { vao: number[]; loi: { itemId: number; lyDo: string }[] }

/** Thêm món vào combo (MỘT lần gửi). Trả món vào được + món Shopee từ chối kèm lý do. */
export async function themMonCombo(svc: any, id: number, itemIds: (string | number)[]): Promise<KetQuaThemMon> {
    const ds = [...new Set(itemIds.map(Number).filter(n => n > 0))]
    const r = await ghi(svc, '/api/v2/bundle_deal/add_bundle_deal_item', { bundle_deal_id: id, item_list: ds.map(item_id => ({ item_id, status: 1 })) })
    const loi = (Array.isArray(r?.failed_list) ? r.failed_list : []).map((x: any) => ({ itemId: Number(x.item_id), lyDo: String(x.fail_message || x.fail_error || 'bị từ chối').slice(0, 200) }))
    const hong = new Set(loi.map((x: { itemId: number }) => x.itemId))
    const vao = Array.isArray(r?.success_list) && r.success_list.length
        ? r.success_list.map((x: any) => Number(x?.item_id ?? x)).filter((n: number) => n > 0)
        : ds.filter(x => !hong.has(x))
    return { vao, loi }
}

/** Gỡ món khỏi combo. */
export async function goMonCombo(svc: any, id: number, itemIds: (string | number)[]): Promise<{ loi: { itemId: number; lyDo: string }[] }> {
    const r = await ghi(svc, '/api/v2/bundle_deal/delete_bundle_deal_item', { bundle_deal_id: id, item_list: itemIds.map(x => ({ item_id: Number(x) })) })
    return { loi: (Array.isArray(r?.failed_list) ? r.failed_list : []).map((x: any) => ({ itemId: Number(x.item_id), lyDo: String(x.fail_message || x.fail_error || 'bị từ chối').slice(0, 200) })) }
}

/** Danh sách combo theo trạng thái (lật trang tới hết, tối đa 20 trang × 100). */
export async function dsCombo(svc: any, trangThai: 'tat-ca' | 'sap-chay' | 'dang-chay' | 'het-han' = 'tat-ca'): Promise<ComboShopee[]> {
    const ma = { 'tat-ca': 1, 'sap-chay': 2, 'dang-chay': 3, 'het-han': 4 }[trangThai]
    const ra: ComboShopee[] = []
    for (let trang = 1; trang <= 20; trang++) {
        const r = await doc(svc, '/api/v2/bundle_deal/get_bundle_deal_list', { time_status: ma, page_no: trang, page_size: 100 })
        const ds = Array.isArray(r?.bundle_deal_list) ? r.bundle_deal_list : []
        for (const x of ds) ra.push(docCombo(x))
        if (!r?.more || !ds.length) return ra
    }
    return ra
}

export async function layCombo(svc: any, id: number): Promise<ComboShopee> {
    return docCombo(await doc(svc, '/api/v2/bundle_deal/get_bundle_deal', { bundle_deal_id: id }))
}

/** Món đang có trong combo (status 1 = bật). */
export async function monCombo(svc: any, id: number): Promise<{ itemId: number; bat: boolean }[]> {
    const r = await doc(svc, '/api/v2/bundle_deal/get_bundle_deal_item', { bundle_deal_id: id })
    return (Array.isArray(r?.item_list) ? r.item_list : []).map((x: any) => ({ itemId: Number(x.item_id), bat: Number(x.status) === 1 }))
}

/** Kết thúc combo ĐANG chạy. */
export async function ketThucCombo(svc: any, id: number): Promise<void> {
    await ghi(svc, '/api/v2/bundle_deal/end_bundle_deal', { bundle_deal_id: id })
}
/** Xoá combo CHƯA bắt đầu. */
export async function xoaCombo(svc: any, id: number): Promise<void> {
    await ghi(svc, '/api/v2/bundle_deal/delete_bundle_deal', { bundle_deal_id: id })
}

// ─── Mua kèm deal sốc / Quà tặng kèm (Add-on Deal) ──────────────────────────────

/** promotion_type: 0 = mua kèm deal sốc (giá món kèm), 1 = quà tặng kèm khi đơn đủ mức chi. */
export type LoaiMuaKem = 'mua-kem' | 'qua-tang'
export const MA_MUA_KEM: Record<LoaiMuaKem, number> = { 'mua-kem': 0, 'qua-tang': 1 }

export interface MuaKemShopee {
    id: number; ten: string; batDau: number; ketThuc: number; loai: LoaiMuaKem
    chiToiThieu: number | null; soQua: number | null; gioiHanMua: number | null
    /** 'shop' = shop tạo (sửa được qua API); 'shopee' = quản trị Shopee tạo (không sửa được) */
    nguon: 'shop' | 'shopee' | null
}

function docMuaKem(r: any): MuaKemShopee {
    return {
        id: Number(r?.add_on_deal_id) || 0, ten: String(r?.add_on_deal_name || ''),
        batDau: (Number(r?.start_time) || 0) * 1000, ketThuc: (Number(r?.end_time) || 0) * 1000,
        loai: Number(r?.promotion_type) === 1 ? 'qua-tang' : 'mua-kem',
        chiToiThieu: r?.purchase_min_spend != null ? Number(r.purchase_min_spend) : null,
        soQua: r?.per_gift_num != null ? Number(r.per_gift_num) : null,
        gioiHanMua: r?.promotion_purchase_limit != null ? Number(r.promotion_purchase_limit) : null,
        nguon: r?.source == null ? null : Number(r.source) === 1 ? 'shop' : 'shopee',
    }
}

export async function taoMuaKem(svc: any, b: { ten: string; batDau: number; ketThuc: number; loai: LoaiMuaKem; chiToiThieu?: number; soQua?: number; gioiHanMua?: number }): Promise<number> {
    const r = await ghi(svc, '/api/v2/add_on_deal/add_add_on_deal', {
        add_on_deal_name: String(b.ten).slice(0, 25), start_time: giay(b.batDau), end_time: giay(b.ketThuc), promotion_type: MA_MUA_KEM[b.loai],
        ...(b.loai === 'qua-tang' ? { purchase_min_spend: Number(b.chiToiThieu), per_gift_num: Math.max(1, Math.min(50, Math.floor(Number(b.soQua) || 1))) } : {}),
        ...(b.gioiHanMua ? { promotion_purchase_limit: Math.max(1, Math.min(100, Math.floor(b.gioiHanMua))) } : {}),
    })
    const id = Number(r?.add_on_deal_id)
    if (!id) throw loiKhongRoKm('add_add_on_deal', `Shopee không trả add_on_deal_id: ${JSON.stringify(r).slice(0, 200)}`)
    return id
}

/** Món CHÍNH (người mua món này mới được mua kèm / nhận quà). Tài liệu không có danh sách lỗi theo món — lỗi là lỗi cả lệnh. */
export async function themMonChinh(svc: any, id: number, itemIds: (string | number)[]): Promise<{ vao: number[] }> {
    const ds = [...new Set(itemIds.map(Number).filter(n => n > 0))]
    const r = await ghi(svc, '/api/v2/add_on_deal/add_add_on_deal_main_item', { add_on_deal_id: id, main_item_list: ds.map(item_id => ({ item_id, status: 1 })) })
    const ve = Array.isArray(r?.main_item_list) ? r.main_item_list.map((x: any) => Number(x.item_id)).filter((n: number) => n > 0) : ds
    return { vao: ve }
}

export interface MonPhu { itemId: string | number; modelId?: string | number | null; gia?: number | null; gioiHan?: number | null }

/** Món KÈM / QUÀ (≤ 100). `gia` = giá mua kèm (trước thuế) — quà tặng (loại 1) KHÔNG gửi giá. */
export async function themMonPhu(svc: any, id: number, ds: MonPhu[]): Promise<KetQuaThemMon & { loiMd: { itemId: number; modelId: number | null; lyDo: string }[] }> {
    const r = await ghi(svc, '/api/v2/add_on_deal/add_add_on_deal_sub_item', {
        add_on_deal_id: id,
        sub_item_list: ds.slice(0, 100).map(m => ({
            item_id: Number(m.itemId), ...(m.modelId ? { model_id: Number(m.modelId) } : {}), status: 1,
            ...(m.gia != null ? { sub_item_input_price: Number(m.gia) } : {}),
            ...(m.gioiHan ? { sub_item_limit: Math.max(1, Math.floor(m.gioiHan)) } : {}),
        })),
    })
    const tra = Array.isArray(r?.sub_item_list) ? r.sub_item_list : []
    const loiMd = tra.filter((x: any) => x?.fail_error || x?.fail_message)
        .map((x: any) => ({ itemId: Number(x.item_id), modelId: x.model_id ? Number(x.model_id) : null, lyDo: String(x.fail_message || x.fail_error).slice(0, 200) }))
    const hong = new Set(loiMd.map((x: { itemId: number }) => x.itemId))
    const vao = [...new Set(ds.map(m => Number(m.itemId)).filter(n => n > 0 && !hong.has(n)))]
    return { vao, loi: loiMd.map((x: { itemId: number; lyDo: string }) => ({ itemId: x.itemId, lyDo: x.lyDo })), loiMd }
}

export async function goMonPhu(svc: any, id: number, ds: { itemId: string | number; modelId?: string | number | null }[]): Promise<{ loi: { itemId: number; lyDo: string }[] }> {
    const r = await ghi(svc, '/api/v2/add_on_deal/delete_add_on_deal_sub_item', {
        add_on_deal_id: id, sub_item_list: ds.map(m => ({ item_id: Number(m.itemId), ...(m.modelId ? { model_id: Number(m.modelId) } : {}) })),
    })
    const tra = Array.isArray(r?.sub_item_list) ? r.sub_item_list : []
    return { loi: tra.filter((x: any) => x?.fail_error || x?.fail_message).map((x: any) => ({ itemId: Number(x.item_id), lyDo: String(x.fail_message || x.fail_error).slice(0, 200) })) }
}

export async function dsMuaKem(svc: any, trangThai: 'all' | 'upcoming' | 'ongoing' | 'expired' = 'all'): Promise<MuaKemShopee[]> {
    const ra: MuaKemShopee[] = []
    for (let trang = 1; trang <= 20; trang++) {
        const r = await doc(svc, '/api/v2/add_on_deal/get_add_on_deal_list', { promotion_status: trangThai, page_no: trang, page_size: 100 })
        const ds = Array.isArray(r?.add_on_deal_list) ? r.add_on_deal_list : []
        for (const x of ds) ra.push(docMuaKem(x))
        if (!r?.more || !ds.length) return ra
    }
    return ra
}

export async function monChinhMuaKem(svc: any, id: number): Promise<{ itemId: number; bat: boolean }[]> {
    const r = await doc(svc, '/api/v2/add_on_deal/get_add_on_deal_main_item', { add_on_deal_id: id })
    return (Array.isArray(r?.main_item_list) ? r.main_item_list : []).map((x: any) => ({ itemId: Number(x.item_id), bat: Number(x.status) === 1 }))
}

export interface MonPhuShopee { itemId: number; modelId: number | null; bat: boolean; giaNhap: number | null; giaKm: number | null; gioiHan: number | null }
export async function monPhuMuaKem(svc: any, id: number): Promise<MonPhuShopee[]> {
    const r = await doc(svc, '/api/v2/add_on_deal/get_add_on_deal_sub_item', { add_on_deal_id: id })
    return (Array.isArray(r?.sub_item_list) ? r.sub_item_list : []).map((x: any) => ({
        itemId: Number(x.item_id), modelId: x.model_id ? Number(x.model_id) : null, bat: Number(x.status) === 1,
        giaNhap: x.price?.promo_input_price != null ? Number(x.price.promo_input_price) : null,
        giaKm: x.price?.promo_price != null ? Number(x.price.promo_price) : null,
        gioiHan: x.sub_item_limit != null ? Number(x.sub_item_limit) : null,
    }))
}

export async function ketThucMuaKem(svc: any, id: number): Promise<void> {
    await ghi(svc, '/api/v2/add_on_deal/end_add_on_deal', { add_on_deal_id: id })
}
export async function xoaMuaKem(svc: any, id: number): Promise<void> {
    await ghi(svc, '/api/v2/add_on_deal/delete_add_on_deal', { add_on_deal_id: id })
}
