// ═══════════════════════════════════════════════════════════════════════════════
//  KÍCH THƯỚC + CÂN NẶNG GÓI HÀNG của sản phẩm TikTok (08/12/2026)
//
//  Chủ shop: "bọn nó đòi tính cân nặng quy đổi á, quy đổi được k" — TikTok tính phí ship theo CÂN TÍNH PHÍ,
//  không theo cân thật. Trang này đọc số đang khai trên TikTok, tính cân quy đổi / cân tính phí đúng luật TikTok VN,
//  và (chỉ khi người bấm gửi) ghi D×R×C + cân nặng mới lên TikTok.
//
//  Luật TikTok Shop VN (ĐỌC trang chính thức seller-vn.tiktok.com/university ngày 08/12/2026):
//   - "Cách tính trọng lượng tính phí" (knowledge 6837780085393153, cập nhật 24/10/2025):
//       cân thể tích (kg) = Dài × Rộng × Cao (cm) / 6.000; cân tính phí = SỐ LỚN HƠN giữa cân thật và cân thể tích;
//       người bán trả theo số lớn hơn giữa cân tính phí theo số NGƯỜI BÁN KHAI và theo số ĐVVC ĐO.
//   - "Standard and Bulky Shipping Fees" (knowledge 1627135106762497, hiệu lực 11/09/2025):
//       "rounded UP to the nearest 0.5kg", tối thiểu 0,5 kg.
//   (TikTok Malaysia đổi hệ số 6000 → 5000 từ 09/2025 — KHÔNG áp cho VN.)
//
//  API (ĐỌC tài liệu Partner Center ngày 08/12/2026):
//   - Đọc: GET /product/202309/products/{id} (quyền seller.product.basic) — trả package_dimensions + package_weight.
//   - Ghi: POST /product/202309/products/{id}/partial_edit (quyền seller.product.write — CÙNG quyền với đẩy giá/tồn).
//     Trường cấp trên cùng KHÔNG gửi thì giữ nguyên ⇒ chỉ gửi đúng package_dimensions {length,width,height,unit} +
//     package_weight {value,unit}, mỗi object gửi ĐỦ trường con (thiếu trường con = TikTok ghi rỗng).
//     ⛔ KHÔNG BAO GIỜ gửi skus[]: SKU id nào vắng mặt bị TikTok XOÁ phân loại; trường con vắng bị ghi rỗng.
//     Kích thước: số cm NGUYÊN dương (chuỗi). Cân: KILOGRAM ≤ 3 chữ số thập phân, khác 0. VN: kích thước tuỳ chọn,
//     cân bắt buộc.
//   - Sửa xong TikTok DUYỆT LẠI sản phẩm: trong lúc duyệt bản cũ vẫn bán; bị từ chối thì giữ bản cũ. Mỗi ngày có hạn mức
//     số sản phẩm được gửi duyệt lại. GET mặc định trả bản ĐANG BÁN ⇒ số mới chỉ hiện khi TikTok duyệt xong — vì vậy mỗi
//     lần gửi ghi AuditLog để giao diện nói được "đã gửi lúc …, đang chờ duyệt".
//
//  Cân nặng giữa giao diện ↔ máy chủ đi bằng GAM NGUYÊN (người bán VN cân gói nhỏ theo gam; tránh "0,25" / "0.25").
//  Mọi phép làm tròn bậc 0,5 kg tính bằng số nguyên (gam, cm³) — không để sai số dấu phẩy động đẩy lên một bậc.
// ═══════════════════════════════════════════════════════════════════════════════

/** cm³ cho 1 kg cân thể tích — TikTok Shop VN */
export const HE_SO_QUY_DOI = 6000
/** cân tính phí làm tròn LÊN theo bậc này (kg) */
export const BAC_TINH_PHI_KG = 0.5
/** tối đa số sản phẩm một lượt gửi (mỗi sản phẩm một lời gọi + TikTok duyệt lại; hạn mức duyệt lại mỗi ngày) */
export const TOI_DA_MOT_LUOT = 50
/** chặn gõ nhầm đơn vị (mm thay cm, gam thay kg…) — KHÔNG phải luật TikTok */
const CANH_TOI_DA_CM = 1000
const CAN_TOI_DA_GRAM = 100_000
/** AuditLog.action cho mỗi lần gửi thành công */
export const LOAI_NHAT_KY = 'sua_kich_thuoc_goi_tiktok'

export interface KichThuocGoi { dai: number; rong: number; cao: number; canNangGram: number }

export interface CanTinhPhi {
    /** cân thể tích (kg, 3 số lẻ) = D×R×C / 6000 */
    canQuyDoiKg: number
    /** cân tính phí (kg) = số lớn hơn giữa cân thật và cân thể tích, làm tròn LÊN bậc 0,5 kg, tối thiểu 0,5 kg */
    canTinhPhiKg: number
    /** true khi cân thể tích đẩy cân tính phí lên CAO HƠN cân thật (TikTok tính theo thể tích) */
    theoQuyDoi: boolean
}

/** Cân quy đổi + cân tính phí. Bậc 0,5 kg = 500 g = thể tích 3.000 cm³ — so bằng số nguyên. */
export function tinhCan(gt: KichThuocGoi): CanTinhPhi {
    const theTich = gt.dai * gt.rong * gt.cao
    const bacQuyDoi = Math.ceil(theTich / 3000)
    const bacThuc = Math.ceil(gt.canNangGram / 500)
    const bac = Math.max(1, bacQuyDoi, bacThuc)
    return {
        canQuyDoiKg: Math.round(theTich / 6) / 1000,
        canTinhPhiKg: bac * BAC_TINH_PHI_KG,
        theoQuyDoi: bacQuyDoi > bacThuc && bacQuyDoi > 1,
    }
}

/** gam nguyên → chuỗi kg tối đa 3 số lẻ, không số 0 thừa ("0.25", "1", "1.234") */
export function chuoiKg(gram: number): string {
    const g = Math.round(gram)
    const nguyen = Math.floor(g / 1000)
    const le = String(g % 1000).padStart(3, '0').replace(/0+$/, '')
    return le ? `${nguyen}.${le}` : String(nguyen)
}

const soNguyenDuong = (v: any): number | null => {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null
    const n = typeof v === 'number' ? v : Number(String(v).trim())
    return Number.isInteger(n) && n > 0 ? n : null
}

/** Kiểm một bộ số người dùng nhập. Sai ⇒ câu nói rõ ô nào; KHÔNG tự làm tròn (10,5 cm ≠ 10 cm hay 11 cm — để người nhập chọn). */
export function kiemKichThuoc(x: any): { ok: true; gt: KichThuocGoi } | { ok: false; loi: string } {
    const ten: Array<[keyof KichThuocGoi, string]> = [['dai', 'Dài'], ['rong', 'Rộng'], ['cao', 'Cao']]
    const gt: any = {}
    for (const [k, nhan] of ten) {
        const n = soNguyenDuong(x?.[k])
        if (n === null) return { ok: false, loi: `${nhan} phải là số cm NGUYÊN lớn hơn 0 (TikTok chỉ nhận số nguyên).` }
        if (n > CANH_TOI_DA_CM) return { ok: false, loi: `${nhan} ${n} cm — quá lớn, có nhập nhầm mm thay cm không?` }
        gt[k] = n
    }
    const g = soNguyenDuong(x?.canNangGram)
    if (g === null) return { ok: false, loi: 'Cân nặng phải là số GAM nguyên lớn hơn 0 (TikTok không nhận cân nặng 0).' }
    if (g > CAN_TOI_DA_GRAM) return { ok: false, loi: `Cân nặng ${g} g (${chuoiKg(g)} kg) — quá lớn, có nhập nhầm đơn vị không?` }
    gt.canNangGram = g
    return { ok: true, gt }
}

/** Thân partial_edit — ĐÚNG HAI khoá, đủ trường con. ⛔ Không thêm khoá nào khác (đặc biệt skus). */
export function thanPartialEdit(gt: KichThuocGoi) {
    return {
        package_dimensions: { length: String(gt.dai), width: String(gt.rong), height: String(gt.cao), unit: 'CENTIMETER' },
        package_weight: { value: chuoiKg(gt.canNangGram), unit: 'KILOGRAM' },
    }
}

// ─── Đọc số đang khai từ product detail ─────────────────────────────────────────

export interface KichThuocDangKhai {
    dai: number | null; rong: number | null; cao: number | null
    /** đơn vị kích thước TikTok trả (VN: CENTIMETER); số đã đổi về cm */
    donViKichThuoc: string | null
    canNangGram: number | null
    donViCan: string | null
    /** product.status (ACTIVATE, PENDING, FAILED, SELLER_DEACTIVATED, PLATFORM_DEACTIVATED, FREEZE, DELETED, DRAFT…) */
    trangThai: string | null
    /** product.audit.status (vd AUDITING) — null khi TikTok không trả */
    duyet: string | null
    /** audit_failed_reasons: lý do + gợi ý NGUYÊN VĂN TikTok */
    lyDoTuChoi: string[]
    soPhanLoai: number
    /** số phân loại có cân / kích thước RIÊNG (sku_weight / sku_dimensions) — Kengi chỉ sửa số chung của sản phẩm */
    soPhanLoaiCoSoRieng: number
}

const soDuong = (v: any): number | null => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? n : null
}

const doiCm = (v: any, donVi: string | null): number | null => {
    const n = soDuong(v)
    if (n === null) return null
    const cm = String(donVi || 'CENTIMETER').toUpperCase() === 'INCH' ? n * 2.54 : n
    return Math.round(cm * 10) / 10
}

const doiGram = (v: any, donVi: string | null): number | null => {
    const n = soDuong(v)
    if (n === null) return null
    const dv = String(donVi || 'KILOGRAM').toUpperCase()
    return Math.round(dv === 'GRAM' ? n : dv === 'POUND' ? n * 453.59237 : n * 1000)
}

/** phân loại có cân / kích thước RIÊNG thật sự (số dương) — object chỉ có `unit` hay value rỗng/"0" thì không tính */
const coSoRieng = (s: any): boolean =>
    soDuong(s?.sku_weight?.value) !== null || ['length', 'width', 'height'].some(k => soDuong(s?.sku_dimensions?.[k]) !== null)

export function docKichThuocTuChiTiet(d: any): KichThuocDangKhai {
    const pd = d?.package_dimensions || null
    const pw = d?.package_weight || null
    const donViKT = pd?.unit ? String(pd.unit) : null
    const donViCan = pw?.unit ? String(pw.unit) : null
    const lyDo: string[] = []
    for (const r of Array.isArray(d?.audit_failed_reasons) ? d.audit_failed_reasons : []) {
        for (const s of [...(Array.isArray(r?.reasons) ? r.reasons : []), ...(Array.isArray(r?.suggestions) ? r.suggestions : [])]) {
            const t = String(s || '').trim()
            if (t && !lyDo.includes(t)) lyDo.push(t.slice(0, 300))
        }
    }
    const skus: any[] = Array.isArray(d?.skus) ? d.skus : []
    return {
        dai: doiCm(pd?.length, donViKT), rong: doiCm(pd?.width, donViKT), cao: doiCm(pd?.height, donViKT),
        donViKichThuoc: donViKT,
        canNangGram: doiGram(pw?.value, donViCan), donViCan,
        trangThai: d?.status ? String(d.status) : null,
        duyet: d?.audit?.status ? String(d.audit.status) : null,
        lyDoTuChoi: lyDo.slice(0, 8),
        soPhanLoai: skus.length,
        soPhanLoaiCoSoRieng: skus.filter(coSoRieng).length,
    }
}

/** Gợi ý tiếng Việt cho mã lỗi TikTok hay gặp khi sửa gói hàng (mã lấy từ tài liệu Partial Edit Product); câu gốc giữ nguyên. */
const GOI_Y_LOI: Record<string, string> = {
    '12052901': 'TikTok không cho sửa sản phẩm ở trạng thái hiện tại (bị khoá, đã xoá hoặc đang có bản chờ duyệt).',
    '12052116': 'TikTok báo kích thước gói không hợp lệ.',
    '12052181': 'TikTok không nhận cân nặng bằng 0.',
    '12019011': 'TikTok báo cân nặng gói không hợp lệ.',
    '12052915': 'Đơn vị cân nặng và đơn vị kích thước không cùng hệ.',
    '12052916': 'Đơn vị không dùng được ở thị trường này.',
    '12052104': 'Ngành hàng của sản phẩm có thuộc tính BẮT BUỘC mới mà sản phẩm chưa điền — bổ sung trên Seller Center rồi gửi lại.',
    '12052922': 'TikTok giới hạn số trường được sửa.',
}

export function loiDeHieu(msg: string): string {
    const m = /\[(\d{6,9})\]/.exec(msg)
    const goiY = m ? GOI_Y_LOI[m[1]!] : undefined
    return goiY ? `${goiY} (${msg})` : msg
}

// ─── Lõi đọc / ghi ─────────────────────────────────────────────────────────────

export interface TuyChon {
    /** TikTokService giả cho bộ kiểm; bỏ trống ⇒ lib/tiktokPilot.moDichVuTikTok (tự làm mới token khi sắp hết hạn) */
    moDichVu?: (ch: any) => Promise<any>
    /** nghỉ giữa hai lời gọi ghi (ms) — mặc định 300 */
    nghiMs?: number
}

type KetQua<T> = { ok: true; data: T } | { ok: false; http: number; loi: string }

const moDichVuMacDinh = (prisma: any) => async (ch: any): Promise<any> => {
    const { moDichVuTikTok } = await import('./tiktokPilot')
    // TikTokService thật (giao diện DichVuTikTok của Pilot không khai suaKichThuocGoi)
    return (await moDichVuTikTok(prisma, ch)) as any
}

const CHON_SP = { id: true, name: true, sku: true, platform: true, platformProductId: true, channelId: true }

async function docLanGuiGanNhat(prisma: any, onlineProductId: string): Promise<{ data: any; docHong: boolean }> {
    try {
        const r = await prisma.auditLog.findFirst({
            where: { action: LOAI_NHAT_KY, entityId: onlineProductId },
            orderBy: { createdAt: 'desc' },
            select: { details: true, createdAt: true, userName: true },
        })
        if (!r) return { data: null, docHong: false }
        let ct: any = {}
        try { ct = JSON.parse(r.details || '{}') } catch { ct = {} }
        return {
            data: {
                luc: r.createdAt, nguoi: r.userName || null,
                dai: ct.dai ?? null, rong: ct.rong ?? null, cao: ct.cao ?? null, canNangGram: ct.canNangGram ?? null,
            },
            docHong: false,
        }
    } catch (e: any) {
        console.warn('[kich-thuoc-goi] đọc nhật ký lần gửi hỏng:', e?.message || e)
        return { data: null, docHong: true }
    }
}

/** Số đang khai trên TikTok của MỘT sản phẩm (đọc sống) + cân quy đổi / tính phí + lần Kengi gửi gần nhất. */
export async function docKichThuocGoi(prisma: any, onlineProductId: string, o: TuyChon = {}): Promise<KetQua<any>> {
    const sp = await prisma.onlineProduct.findUnique({ where: { id: String(onlineProductId) }, select: CHON_SP })
    if (!sp) return { ok: false, http: 404, loi: 'Không tìm thấy sản phẩm' }
    if (sp.platform !== 'tiktok') return { ok: false, http: 400, loi: 'Chỉ sửa được kích thước gói của sản phẩm TikTok' }
    if (!sp.platformProductId) return { ok: false, http: 400, loi: 'Sản phẩm chưa có mã TikTok — đồng bộ lại danh mục kênh' }
    const ch = await prisma.onlineChannel.findUnique({ where: { id: sp.channelId } })
    if (!ch) return { ok: false, http: 404, loi: 'Kênh của sản phẩm không còn' }
    if (!ch.accessToken) return { ok: false, http: 400, loi: 'Kênh TikTok chưa kết nối API (thiếu access token)' }

    const svc = await (o.moDichVu || moDichVuMacDinh(prisma))(ch)
    let chiTiet: any
    try {
        chiTiet = await svc.getProductDetail(String(sp.platformProductId))
    } catch (e: any) {
        const loi = String(e?.message || e)
        return { ok: false, http: 502, loi: svc?.loiLamMoiToken ? `${loi} — làm mới token TikTok hỏng (${svc.loiLamMoiToken}); kết nối lại kênh TikTok.` : loi }
    }
    const dangKhai = docKichThuocTuChiTiet(chiTiet)
    const du = dangKhai.dai && dangKhai.rong && dangKhai.cao && dangKhai.canNangGram
    const can = du ? tinhCan({ dai: dangKhai.dai!, rong: dangKhai.rong!, cao: dangKhai.cao!, canNangGram: dangKhai.canNangGram! })
        : dangKhai.canNangGram ? tinhCan({ dai: 0, rong: 0, cao: 0, canNangGram: dangKhai.canNangGram }) : null
    const lan = await docLanGuiGanNhat(prisma, sp.id)
    return {
        ok: true,
        data: {
            sanPham: { id: sp.id, ten: sp.name, sku: sp.sku, platformProductId: sp.platformProductId },
            dangKhai: { ...dangKhai, ...(can ? { canQuyDoiKg: du ? can.canQuyDoiKg : null, canTinhPhiKg: can.canTinhPhiKg, theoQuyDoi: du ? can.theoQuyDoi : false } : {}) },
            lanGuiGanNhat: lan.data,
            docNhatKyHong: lan.docHong,
            heSoQuyDoi: HE_SO_QUY_DOI,
        },
    }
}

export interface DongKetQua {
    onlineProductId: string
    ten: string | null
    sku: string | null
    ok: boolean
    loi?: string
    canQuyDoiKg?: number
    canTinhPhiKg?: number
    theoQuyDoi?: boolean
}

/**
 * Sửa kích thước + cân nặng gói của ≤ 50 sản phẩm TikTok. `gui !== true` ⇒ chỉ kiểm + tính, KHÔNG gọi TikTok.
 * Số sai ở BẤT KỲ dòng nào ⇒ từ chối cả lượt (chưa gửi gì). Gửi thật: từng sản phẩm một, lỗi TikTok giữ nguyên văn;
 * dòng thành công ghi AuditLog (để biết đã gửi gì, lúc nào — TikTok còn phải duyệt).
 */
export async function suaKichThuocGoi(
    prisma: any,
    body: { items?: any; gui?: any },
    nguoi: { userId?: string | null; userName?: string | null; ip?: string | null } = {},
    o: TuyChon = {},
): Promise<KetQua<{ chayThu: boolean; daGui: number; hong: number; ketQua: DongKetQua[] }>> {
    const items: any[] = Array.isArray(body?.items) ? body.items : []
    if (!items.length) return { ok: false, http: 400, loi: 'Chưa chọn sản phẩm nào' }
    if (items.length > TOI_DA_MOT_LUOT) return { ok: false, http: 400, loi: `Tối đa ${TOI_DA_MOT_LUOT} sản phẩm mỗi lượt (TikTok duyệt lại từng sản phẩm, mỗi ngày có hạn mức).` }

    const dong: Array<{ id: string; gt: KichThuocGoi }> = []
    const daCo = new Set<string>()
    for (const [i, it] of items.entries()) {
        const id = String(it?.onlineProductId || '').trim()
        if (!id) return { ok: false, http: 400, loi: `Dòng ${i + 1}: thiếu mã sản phẩm` }
        if (daCo.has(id)) continue
        const k = kiemKichThuoc(it)
        if (!k.ok) return { ok: false, http: 400, loi: items.length > 1 ? `Dòng ${i + 1}: ${k.loi}` : k.loi }
        daCo.add(id)
        dong.push({ id, gt: k.gt })
    }

    const sps: any[] = await prisma.onlineProduct.findMany({ where: { id: { in: dong.map(d => d.id) } }, select: CHON_SP })
    const theoId = new Map(sps.map(s => [String(s.id), s]))
    const chayThu = body?.gui !== true
    const ketQua: DongKetQua[] = []
    const choGui: Array<{ d: (typeof dong)[number]; sp: any; kq: DongKetQua }> = []

    for (const d of dong) {
        const sp = theoId.get(d.id)
        const can = tinhCan(d.gt)
        const kq: DongKetQua = { onlineProductId: d.id, ten: sp?.name ?? null, sku: sp?.sku ?? null, ok: false, ...can }
        ketQua.push(kq)
        if (!sp) { kq.loi = 'Không tìm thấy sản phẩm (đã bị xoá khi đồng bộ?)'; continue }
        if (sp.platform !== 'tiktok') { kq.loi = 'Không phải sản phẩm TikTok'; continue }
        if (!sp.platformProductId) { kq.loi = 'Sản phẩm chưa có mã TikTok'; continue }
        if (chayThu) { kq.ok = true; continue }
        choGui.push({ d, sp, kq })
    }

    if (!chayThu && choGui.length) {
        const nghi = o.nghiMs ?? 300
        const moDV = o.moDichVu || moDichVuMacDinh(prisma)
        const dichVu = new Map<string, any>()
        let lanGoi = 0
        for (const { d, sp, kq } of choGui) {
            let svc = dichVu.get(sp.channelId)
            if (svc === undefined) {
                const ch = await prisma.onlineChannel.findUnique({ where: { id: sp.channelId } })
                svc = !ch ? null : !ch.accessToken ? 'thieuToken' : await moDV(ch)
                dichVu.set(sp.channelId, svc)
            }
            if (svc === null) { kq.loi = 'Kênh của sản phẩm không còn'; continue }
            if (svc === 'thieuToken') { kq.loi = 'Kênh TikTok chưa kết nối API (thiếu access token)'; continue }
            /* Làm mới token hỏng ⇒ KHÔNG ghi (cùng luật TikTok Pilot TT-20): token cũ có thể vừa hết hạn giữa chừng. */
            if (svc.loiLamMoiToken) { kq.loi = `Làm mới token TikTok hỏng (${svc.loiLamMoiToken}) — kết nối lại kênh TikTok rồi gửi lại.`; continue }
            if (lanGoi++ > 0 && nghi > 0) await new Promise(r => setTimeout(r, nghi))
            try {
                await svc.suaKichThuocGoi(String(sp.platformProductId), thanPartialEdit(d.gt))
                kq.ok = true
            } catch (e: any) {
                kq.loi = loiDeHieu(String(e?.message || e))
                continue
            }
            try {
                await prisma.auditLog.create({
                    data: {
                        userId: nguoi.userId || null,
                        userName: nguoi.userName || null,
                        action: LOAI_NHAT_KY,
                        entity: 'OnlineProduct',
                        entityId: sp.id,
                        details: JSON.stringify({
                            ten: sp.name, sku: sp.sku, platformProductId: sp.platformProductId,
                            dai: d.gt.dai, rong: d.gt.rong, cao: d.gt.cao, canNangGram: d.gt.canNangGram,
                            canQuyDoiKg: kq.canQuyDoiKg, canTinhPhiKg: kq.canTinhPhiKg,
                        }),
                        ...(nguoi.ip ? { ipAddress: nguoi.ip } : {}),
                    },
                })
            } catch (e: any) {
                // TikTok ĐÃ nhận — chỉ mất dấu "đã gửi lúc nào" trên giao diện; không biến thành lỗi của dòng
                console.error('[kich-thuoc-goi] ghi nhật ký hỏng (TikTok đã nhận):', e?.message || e)
            }
        }
    }

    return {
        ok: true,
        data: {
            chayThu,
            daGui: chayThu ? 0 : ketQua.filter(k => k.ok).length,
            hong: ketQua.filter(k => !k.ok).length,
            ketQua,
        },
    }
}
