import { ToolError } from './mcpTypes'
import { tinhGiaDeXuat, danhGiaGia, chanGiaDuoiSan, lyDoPhiChuaDuTin, lyDoChuaBietPhi } from './giaShopee'
import { timHangKho, lyDoKhongDangDuoc, tonBanDuoc, listingDaCo, thuTuAnh, docMauPhiSanPham, tomTatMauPhi } from './shopeeTuQuan'
import { anhDangKemBia, taiAnhVe, type HamAnhBia } from './khungAnh'
import { nhanDangAnh } from './anhSanPham'
import { tenSan, thuNhoAnh } from './banHangAi'
import { hangChuaTruKho } from './dayTonLenSan'
import {
    canGianTikTokAi, moGianTikTokAi, conLuotGhiTikTok, lyDoDungMayTikTok, thamSoTinh, laLoiTokenTikTok,
    LoiKhongRoTikTok, LoiTokenTikTok, type NgCanhTikTok,
} from './tiktokPilot'
import type { TikTokService } from '../services/platforms/tiktok'

/* ═══ ĐĂNG SẢN PHẨM LÊN TIKTOK DẠNG BẢN NHÁP (29/12/2026) — tool tiktok_listing_options / tiktok_create_draft_listing ════════
 *
 * TikTok Pilot chưa bao giờ đăng được hàng mới (chỉ đổi giá + đẩy tồn) — thiếu đúng khâu này thì AI không bán trọn quy trình trên
 * TikTok được. Luật ở đây:
 *   - CHỈ tạo bản nháp (save_mode AS_DRAFT, ép ngay trong TikTokService.taoBanNhap): khách không thấy; người soát rồi bấm đăng trên
 *     TikTok Seller Center. Không có đường nào từ đây lên bán thẳng.
 *   - Giá theo cùng bộ tính với TikTok Pilot (giá vốn thật + phí đo được + chính sách của gian): dưới giá sàn / chưa biết phí /
 *     thiếu giá vốn ⇒ từ chối.
 *   - Một mã một lần: soát bản lưu của Kengi rồi hỏi thẳng TikTok (cả bản nháp) trước khi tạo.
 *   - Tính vào trần ghi / ngày của TikTok Pilot, ghi vào cùng sổ; Trung tâm Pilot đang dừng máy thì không ghi.
 *   - Thông tin AI không biết chắc (thuộc tính bắt buộc, giấy tờ) thì để TRỐNG cho người điền — không bịa.
 */

export type DichVuDangTikTok = Pick<TikTokService, 'goiYNganh' | 'thuocTinhNganhTho' | 'luatNganhTho' | 'dsKhoGui' | 'taiAnhSanPham' | 'taoBanNhap' | 'timSanPhamTho'>

const TEN_TOI_THIEU = 25, TEN_TOI_DA = 255, MO_TA_TOI_DA = 10_000, TRAN_ANH = 9, TRAN_TON = 99_999
/** Ngành có thuộc tính vài trăm giá trị (chất liệu, xuất xứ…) — đưa AI từng này, kèm tổng số */
const TRAN_GIA_TRI = 40

const vnd = (n: number) => `${Math.round(n).toLocaleString('vi-VN')}đ`
const pct = (r: number) => Math.round(r * 10) / 10
const so = (v: any) => { const n = Number(v); return Number.isFinite(n) ? n : 0 }
const boDau = (s: unknown) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase().replace(/\s+/g, ' ').trim()
const chuanTen = (s: unknown) => String(s ?? '').trim().replace(/\s+/g, ' ')

const thoatHtml = (x: string) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
/** Mô tả chữ thường ⇒ HTML TikTok nhận; mô tả đã là HTML thì giữ (ảnh trong mô tả phải là ảnh của TikTok nên bỏ thẻ img) */
export function moTaTikTok(s: unknown): string {
    const t = String(s ?? '').replace(/\r\n?/g, '\n').trim()
    if (!t) return ''
    if (/<(p|br|ul|ol|li|div|b|strong|h[1-6])\b[^>]*>/i.test(t)) return t.replace(/<img\b[^>]*>/gi, '').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
    return t.split(/\n\s*\n/).map(d => d.trim()).filter(Boolean).map(d => `<p>${d.split('\n').map(x => thoatHtml(x.trim())).join('<br>')}</p>`).join('')
}

// ─── Thuộc tính ngành ─────────────────────────────────────────────────────────────────

/** is_requried là chính tả của TikTok (tài liệu 202309); đọc cả hai cách viết */
const batBuocSan = (t: any) => t?.is_requried === true || t?.is_required === true
const laThuocTinhHang = (t: any) => String(t?.type || 'PRODUCT_PROPERTY') === 'PRODUCT_PROPERTY'

/** Danh sách thuộc tính cho AI đọc — bắt buộc đứng trước */
export function thuocTinhGon(ds: any[]) {
    return (ds || []).filter(laThuocTinhHang).map(t => {
        const gt: any[] = Array.isArray(t.values) ? t.values : []
        return {
            id: String(t.id), ten: String(t.name || ''), batBuoc: batBuocSan(t),
            ...(t.is_multiple_selection ? { chonNhieu: true } : {}), ...(t.is_customizable ? { tuNhapDuoc: true } : {}),
            ...(t.value_data_format ? { dang: String(t.value_data_format) } : {}),
            giaTri: gt.slice(0, TRAN_GIA_TRI).map(v => String(v?.name || '')), ...(gt.length > TRAN_GIA_TRI ? { tongSoGiaTri: gt.length } : {}),
        }
    }).sort((a, b) => Number(b.batBuoc) - Number(a.batBuoc))
}

/**
 * Thuộc tính AI điền ⇒ product_attributes của TikTok. Nhận id hoặc tên thuộc tính; giá trị khớp danh sách ⇒ gửi id, ngành cho tự nhập
 * ⇒ gửi chữ, còn lại là SAI (không tự đổi sang giá trị gần giống). `thieu`: bắt buộc mà chưa điền — kể cả loại chỉ bắt buộc khi một
 * thuộc tính khác mang giá trị nhất định (requirement_conditions). Hàm thuần.
 */
export function dungThuocTinh(ds: any[], vao: unknown): { gui: { id: string; values: ({ id: string } | { name: string })[] }[]; thieu: string[]; sai: string[] } {
    const hang = (ds || []).filter(laThuocTinhHang)
    const gui = new Map<string, { id: string; values: ({ id: string } | { name: string })[] }>()
    const sai: string[] = []
    for (const x of Array.isArray(vao) ? vao : []) {
        const khoa = String(x?.id ?? x?.ten ?? '').trim()
        const t = hang.find(h => String(h.id) === khoa) || hang.find(h => boDau(h.name) === boDau(x?.ten ?? khoa))
        if (!t) { sai.push(`«${x?.ten || khoa || '?'}» không phải thuộc tính của ngành này`); continue }
        const gt = (Array.isArray(x?.gia_tri) ? x.gia_tri : [x?.gia_tri]).map((v: any) => chuanTen(v)).filter(Boolean)
        if (!gt.length) continue
        if (gt.length > 1 && !t.is_multiple_selection) { sai.push(`«${t.name}» chỉ nhận một giá trị`); continue }
        const values: ({ id: string } | { name: string })[] = []
        for (const g of gt) {
            const co = (t.values || []).find((v: any) => String(v?.id) === g || boDau(v?.name) === boDau(g))
            if (co) values.push({ id: String(co.id) })
            else if (t.is_customizable) values.push({ name: g })
            else sai.push(`«${t.name}» không có giá trị "${g}" — chọn trong: ${(t.values || []).slice(0, 12).map((v: any) => v?.name).join(', ')}${(t.values || []).length > 12 ? '…' : ''}`)
        }
        if (values.length) gui.set(String(t.id), { id: String(t.id), values })
    }
    const canTheo = (t: any) => (Array.isArray(t.requirement_conditions) ? t.requirement_conditions : []).some((c: any) => {
        const cha = gui.get(String(c?.attribute_id || ''))
        return !!cha && cha.values.some(v => 'id' in v && v.id === String(c?.attribute_value_id || ''))
    })
    const thieu = hang.filter(t => (batBuocSan(t) || canTheo(t)) && !gui.has(String(t.id))).map(t => String(t.name || t.id))
    return { gui: [...gui.values()], thieu, sai }
}

// ─── Chung ──────────────────────────────────────────────────────────────────────

async function moHang(ctx: NgCanhTikTok, a: any) {
    const { cfg, ch } = await canGianTikTokAi(ctx)
    const p = await timHangKho(ctx.prisma, a?.sku)
    const khongDuoc = lyDoKhongDangDuoc(p)
    if (khongDuoc) throw new ToolError(`Không đăng ${p.sku}: ${khongDuoc}`)
    return { cfg, ch, p }
}

async function giaCua(ctx: NgCanhTikTok, ch: any, pol: any, p: any, categoryId: string | null) {
    const mauPhi = await docMauPhiSanPham(ctx.prisma, ch, categoryId)
    const ts = thamSoTinh(pol, so(p.costPrice), mauPhi)
    return { mauPhi, ts, kq: tinhGiaDeXuat(ts) }
}

const giaGon = (g: Awaited<ReturnType<typeof giaCua>>, ch: any) => ({
    giaVon: Math.round(g.ts.giaVon) || null, giaSan: g.kq.giaSan || null, giaDeXuat: g.kq.hopLe ? g.kq.giaDeXuat : null,
    phiSan: g.mauPhi.chuaBiet ? lyDoChuaBietPhi(g.mauPhi.soDon, ch.name) : tomTatMauPhi(g.mauPhi).detail,
    ...(g.kq.hopLe ? {} : { chuaTinhDuoc: g.kq.lyDo || (g.ts.giaVon > 0 ? 'không tính được giá' : 'thiếu giá vốn') }),
})

/** Giá mã này đang để ở các gian khác, rẻ nhất đứng đầu — máy tính giá từ giá vốn nên có thể rẻ hẳn hơn chỗ khác mà không hay */
async function giaNoiKhac(prisma: any, kenhId: string, hangId: string): Promise<{ gian: string; gia: number }[]> {
    const ds: any[] = await prisma.onlineProduct.findMany({
        where: { localProductId: hangId, channelId: { not: kenhId }, price: { gt: 0 }, status: { notIn: ['DELETED', 'BANNED'] } },
        select: { price: true, channel: { select: { name: true, platform: true } } }, orderBy: { price: 'asc' }, take: 10,
    })
    return ds.map(x => ({ gian: `${x.channel?.name || '?'} (${tenSan(x.channel?.platform)})`, gia: so(x.price) }))
}

const doiLoi = (e: any, ten: string): Error => e instanceof ToolError ? e
    : laLoiTokenTikTok(e) ? new LoiTokenTikTok(String(e?.message || e).slice(0, 300), ten) : new ToolError(String(e?.message || e).slice(0, 500))

// ─── Tool đọc: chuẩn bị đăng ────────────────────────────────────────────────────────

/** Mọi thứ cần để đăng một mã: ngành TikTok gợi ý, thuộc tính, giấy tờ ngành đòi, giá sàn / đề xuất, ảnh, tồn, còn thiếu gì. CHỈ ĐỌC. */
export async function tuyChonDangTikTok(ctx: NgCanhTikTok, a: any): Promise<any> {
    const { cfg, ch, p } = await moHang(ctx, a)
    const trung = await listingDaCo(ctx.prisma, ch.id, p)
    const ton = await tonBanDuoc(ctx.prisma, p)
    const ten = chuanTen(a?.ten || p.name), moTa = String(p.description || '').trim(), anh = thuTuAnh(p.images || [])
    const fb = await moGianTikTokAi(ctx, ch) as unknown as DichVuDangTikTok

    let categoryId = String(a?.category_id || '').trim(), duong = '', loiNganh = '', chuaDuocPhep = false
    if (!categoryId) {
        // TikTok đòi tên 25–255 ký tự mới gợi ý; tên kho ngắn thì nối thêm nhóm hàng
        const tenHoi = (ten.length >= TEN_TOI_THIEU ? ten : chuanTen(`${ten} ${p.category?.name || ''} ${p.category?.parent?.name || ''}`)).slice(0, TEN_TOI_DA)
        if (tenHoi.length < TEN_TOI_THIEU) loiNganh = `Tên quá ngắn để TikTok gợi ý ngành (cần từ ${TEN_TOI_THIEU} ký tự) — truyền ten đầy đủ hơn hoặc category_id`
        else try {
            const g = (await fb.goiYNganh({ ten: tenHoi, ...(moTa ? { moTa: moTa.slice(0, 2000) } : {}) }))[0]
            if (g) { categoryId = g.id; duong = g.duong; chuaDuocPhep = !g.duocPhep } else loiNganh = 'TikTok không gợi ý được ngành — đổi ten cho rõ loại hàng, hoặc truyền category_id'
        } catch (e: any) {
            if (laLoiTokenTikTok(e)) throw doiLoi(e, ch.name)
            loiNganh = String(e?.message || e).slice(0, 300)
        }
    }
    let thuocTinh: ReturnType<typeof thuocTinhGon> = [], giayTo: string[] = [], canKichThuoc = false, loiThuocTinh = ''
    if (categoryId) {
        try {
            const [tt, luat] = [await fb.thuocTinhNganhTho(categoryId), await fb.luatNganhTho(categoryId)]
            thuocTinh = thuocTinhGon(tt)
            giayTo = (luat?.product_certifications || []).filter((c: any) => c?.is_required).map((c: any) => String(c.name || c.id))
            canKichThuoc = luat?.package_dimension?.is_required === true
        } catch (e: any) {
            if (laLoiTokenTikTok(e)) throw doiLoi(e, ch.name)
            loiThuocTinh = String(e?.message || e).slice(0, 300)
        }
    }
    const dangDung: any[] = await ctx.prisma.onlineProduct.findMany({
        where: { channelId: ch.id, categoryId: { not: null } }, distinct: ['categoryId'], select: { categoryId: true, categoryName: true }, take: 60,
    })
    const gia = await giaCua(ctx, ch, cfg.policy, p, categoryId || null), noiKhac = await giaNoiKhac(ctx.prisma, ch.id, p.id)
    const thieu = [
        !(so(p.costPrice) > 0) && 'giá vốn', !(ton.ton > 0) && `hàng tồn (${ton.nguon})`, !anh.length && 'ảnh sản phẩm', !moTa && 'mô tả',
        ten.length < TEN_TOI_THIEU && `tên đủ ${TEN_TOI_THIEU} ký tự (đang ${ten.length})`,
        `${canKichThuoc ? 'cân nặng + kích thước gói (can_nang_gram, dai_cm, rong_cm, cao_cm — ngành này bắt buộc cả hai)' : 'cân nặng gói (can_nang_gram)'}: Kengi không lưu, gọi get_package_size xem gian khác đã khai chưa; chưa có thì nhờ người cân đo`,
        ...thuocTinh.filter(t => t.batBuoc).map(t => `thuộc tính bắt buộc «${t.ten}»`),
    ].filter(Boolean)
    return {
        sku: p.sku, ten, ...(trung ? { daCoTrenGian: { itemId: trung.platformProductId, trangThai: trung.status, gia: trung.price } } : {}),
        gian: ch.name, tonBanDuoc: ton.ton, soAnh: anh.length, coMoTa: !!moTa,
        nganh: categoryId ? { id: categoryId, ...(duong ? { ten: duong } : {}), ...(chuaDuocPhep ? { canhBao: 'Gian chưa được TikTok mở ngành này — xin mở ngành trên Seller Center trước' } : {}) } : null,
        ...(loiNganh ? { loiNganh } : {}), ...(loiThuocTinh ? { loiThuocTinh } : {}),
        nganhGianDangBan: dangDung.map(d => ({ id: d.categoryId, ten: d.categoryName || null })),
        thuocTinh, ...(giayTo.length ? { giayToNganhDoi: giayTo } : {}), ...(canKichThuoc ? { batBuocKichThuocGoi: true } : {}),
        gia: giaGon(gia, ch), ...(noiKhac.length ? { giaGianKhac: noiKhac } : {}), conThieu: thieu,
        buocTiep: trung ? 'Mã này đã có trên gian — đổi giá / tồn thay vì đăng lại.'
            : 'tiktok_create_draft_listing (xem trước) với category_id + thuoc_tinh. Thuộc tính không biết chắc thì để trống và báo người điền — không đoán.',
    }
}

// ─── Tool ghi: tạo bản nháp ────────────────────────────────────────────────────────

export interface TuyChonDangNhap { lamThat: boolean; anhBia?: HamAnhBia; taiAnh?: (url: string) => Promise<Buffer> }

/** JPG / PNG gửi nguyên; định dạng khác (webp…) đổi sang JPEG trước khi gửi */
async function anhGuiDuoc(buf: Buffer): Promise<{ buf: Buffer; kieu: string; duoi: string }> {
    const loai = nhanDangAnh(buf)
    if (loai === 'image/jpeg') return { buf, kieu: loai, duoi: 'jpg' }
    if (loai === 'image/png') return { buf, kieu: loai, duoi: 'png' }
    if (!loai) throw new Error('không phải ảnh')
    return { buf: (await thuNhoAnh(buf, 2000, 90)).buf, kieu: 'image/jpeg', duoi: 'jpg' }
}

export async function taoNhapDangTikTok(ctx: NgCanhTikTok, a: any, o: TuyChonDangNhap): Promise<any> {
    const { cfg, ch, p } = await moHang(ctx, a)
    const daCo = await listingDaCo(ctx.prisma, ch.id, p)
    if (daCo) throw new ToolError(`${p.sku} ĐÃ CÓ trên gian "${ch.name}" (mã sản phẩm ${daCo.platformProductId}, trạng thái ${daCo.status}) — đổi giá / tồn thay vì đăng lại.`)
    const sku = String(p.sku || '').trim()
    if (!sku || sku.length > 50) throw new ToolError(`SKU ${sku.length} ký tự — TikTok nhận từ 1 tới 50.`)
    const categoryId = String(a?.category_id || '').trim()
    if (!/^\d+$/.test(categoryId)) throw new ToolError('category_id (ngành TikTok) không hợp lệ — lấy từ tiktok_listing_options')

    const ten = chuanTen(a?.ten || p.name)
    if (ten.length < TEN_TOI_THIEU) throw new ToolError(`Tên ${ten.length} ký tự, TikTok đòi tối thiểu ${TEN_TOI_THIEU} — viết tên đầy đủ hơn (chỉ thông tin thật).`)
    if (ten.length > TEN_TOI_DA) throw new ToolError(`Tên ${ten.length} ký tự, TikTok cho tối đa ${TEN_TOI_DA} — rút gọn.`)
    const moTa = moTaTikTok(a?.mo_ta || p.description)
    if (!moTa) throw new ToolError(`${sku} chưa có mô tả — viết mô tả từ thông tin thật (update_product_description) rồi đăng.`)
    if (moTa.length > MO_TA_TOI_DA) throw new ToolError(`Mô tả ${moTa.length} ký tự (tính cả thẻ HTML), TikTok cho tối đa ${MO_TA_TOI_DA} — rút gọn.`)

    const gram = so(a?.can_nang_gram)
    if (!(gram > 0) || gram > 100_000) throw new ToolError('can_nang_gram phải là cân nặng thật của gói hàng (gram, > 0)')
    const canh = [a?.dai_cm, a?.rong_cm, a?.cao_cm].map(so)
    const coCanh = canh.filter(x => x > 0).length
    if (coCanh && coCanh < 3) throw new ToolError('Kích thước gói: truyền đủ dai_cm, rong_cm, cao_cm hoặc bỏ cả ba')

    const g = await giaCua(ctx, ch, cfg.policy, p, categoryId)
    if (!(g.ts.giaVon > 0)) throw new ToolError(`${sku} thiếu giá vốn — không đăng khi không biết lãi / lỗ.`)
    if (g.mauPhi.chuaBiet) throw new ToolError(`Không đăng ${sku}: ${lyDoChuaBietPhi(g.mauPhi.soDon, ch.name)}`)
    if (!g.kq.hopLe && !a?.gia) throw new ToolError(`Không tính được giá cho ${sku}: ${g.kq.lyDo}`)
    const gia = a?.gia ? Math.round(so(a.gia)) : g.kq.giaDeXuat
    if (!(gia > 0)) throw new ToolError('gia không hợp lệ')
    const chan = chanGiaDuoiSan(gia, g.kq)
    if (chan) throw new ToolError(`${sku}: ${chan}`)

    // Khách ở gian khác đã đặt mà kho chưa trừ thì không bày bán phần đó lần nữa, như lúc đẩy tồn (kho mẹ đã tự trừ đơn treo)
    const ton = await tonBanDuoc(ctx.prisma, p), daHua = /^kho mẹ/.test(ton.nguon) ? 0 : (await hangChuaTruKho(ctx.prisma)).get(p.id) || 0
    const conBan = Math.floor(ton.ton - daHua)
    if (!(conBan > 0)) throw new ToolError(`${sku} hết hàng (${ton.nguon}${daHua ? `, đã trừ ${daHua} khách đặt` : ''}) — không đăng.`)
    const soLuong = Math.min(TRAN_TON, conBan, a?.so_luong_dang ? Math.max(1, Math.floor(so(a.so_luong_dang))) : conBan)
    const anhGoc = thuTuAnh(p.images || [])
    if (!anhGoc.length) throw new ToolError(`${sku} chưa có ảnh — tải ảnh chụp thật ở mục Thông tin sản phẩm trước.`)

    const fb = await moGianTikTokAi(ctx, ch) as unknown as DichVuDangTikTok
    let thuocTinhTho: any[], luat: any, kho: Awaited<ReturnType<TikTokService['dsKhoGui']>>
    try {
        thuocTinhTho = await fb.thuocTinhNganhTho(categoryId)
        luat = await fb.luatNganhTho(categoryId)
        kho = (await fb.dsKhoGui()).filter(k => k.dungDuoc)
    } catch (e: any) { throw doiLoi(e, ch.name) }
    const tt = dungThuocTinh(thuocTinhTho, a?.thuoc_tinh)
    if (tt.sai.length) throw new ToolError(`Thuộc tính sai: ${tt.sai.join('; ')}`)
    if (tt.thieu.length && a?.de_nguoi_dien !== true) {
        throw new ToolError(`Ngành này bắt buộc: ${tt.thieu.join(', ')} — điền theo thông tin THẬT của hàng. Không biết chắc thì truyền de_nguoi_dien: true để người điền trên Seller Center.`)
    }
    if (luat?.package_dimension?.is_required === true && !coCanh) throw new ToolError('Ngành này bắt buộc kích thước gói — truyền dai_cm, rong_cm, cao_cm đo thật')
    const khoGui = kho.find(k => k.macDinh) || kho[0]
    if (!khoGui) throw new ToolError('Gian TikTok chưa có kho gửi hàng nào dùng được — mở kho trên Seller Center trước.')
    const giayTo: string[] = (luat?.product_certifications || []).filter((c: any) => c?.is_required).map((c: any) => String(c.name || c.id))

    const than: Record<string, any> = {
        title: ten, description: moTa, category_id: categoryId, category_version: 'v2', main_images: [] as { uri: string }[],
        skus: [{ seller_sku: sku, price: { amount: String(gia), currency: 'VND' }, inventory: [{ warehouse_id: khoGui.id, quantity: soLuong }] }],
        package_weight: { value: String(Math.round(gram) / 1000), unit: 'KILOGRAM' },
        ...(coCanh ? { package_dimensions: { length: String(Math.ceil(canh[0]!)), width: String(Math.ceil(canh[1]!)), height: String(Math.ceil(canh[2]!)), unit: 'CENTIMETER' } } : {}),
        ...(tt.gui.length ? { product_attributes: tt.gui } : {}),
    }
    const dk = danhGiaGia(gia, g.ts), phiChuaTin = lyDoPhiChuaDuTin(gia, g.mauPhi, cfg.policy.minMarginRate * 100)
    const noiKhac = await giaNoiKhac(ctx.prisma, ch.id, p.id), reNhat = noiKhac[0]?.gia || 0
    const nguoiCanLam = [
        ...(tt.thieu.length ? [`Điền thuộc tính bắt buộc: ${tt.thieu.join(', ')}`] : []), ...(giayTo.length ? [`Tải giấy tờ ngành đòi: ${giayTo.join(', ')}`] : []),
        'Chọn thương hiệu (để trống = không thương hiệu)', 'Soát ảnh, tên, giá rồi bấm Đăng',
    ]
    const chung = {
        gian: ch.name, sku, ten, gia, giaSan: g.kq.giaSan, giaDeXuat: g.kq.hopLe ? g.kq.giaDeXuat : null, duKien: { loiNhuan: dk.loiNhuan, bienPct: pct(dk.bienPct) },
        ...(noiKhac.length ? { giaGianKhac: noiKhac } : {}),
        ...(gia < reNhat * 0.9 ? { canhBaoGia: `Giá này thấp hơn hẳn gian rẻ nhất đang bán (${vnd(reNhat)}). Muốn để ngang thì truyền gia.` } : {}),
        // Câu đuôi của luật phí nói về việc duyệt kế hoạch trên Pilot; bản nháp TikTok thì người soát ngay lúc bấm Đăng
        soLuong, ...(daHua ? { khachDatChuaTruKho: daHua } : {}), kho: khoGui.ten || khoGui.id, ...(phiChuaTin ? { canhBaoPhi: phiChuaTin.replace(/\s*Máy không tự đăng[\s\S]*$/, '') } : {}), nguoiCanLamTrenSellerCenter: nguoiCanLam,
    }
    if (!o.lamThat) {
        return { cheDo: 'XEM TRƯỚC — chưa tải ảnh, chưa tạo gì trên TikTok. Đúng rồi thì gọi lại với lam_that: true.', ...chung, soAnh: Math.min(TRAN_ANH, anhGoc.length), thuocTinh: tt.gui.length }
    }

    // ── Ghi ──
    const dungMay = await lyDoDungMayTikTok(ctx, ch)
    if (dungMay) throw new ToolError(dungMay)
    await conLuotGhiTikTok(ctx, cfg.policy)
    // Hỏi thẳng TikTok (cả bản nháp / hàng ẩn): Kengi chỉ biết tới lần đồng bộ gần nhất, tạo hai lần là hai sản phẩm
    try {
        const trung = (await fb.timSanPhamTho()).find(x => String(x?.status || '') !== 'DELETED' && (x?.skus || []).some((s: any) => boDau(s?.seller_sku) === boDau(sku)))
        if (trung) throw new ToolError(`${sku} đã có trên TikTok (mã sản phẩm ${trung.id}, trạng thái ${trung.status}) — đồng bộ gian (sync_channel_orders) rồi sửa sản phẩm đó, không đăng lại.`)
    } catch (e: any) { throw doiLoi(e, ch.name) }

    const { anh, ve } = await anhDangKemBia(ctx.prisma, { channelId: ch.id, productId: p.id, sku, anhGoc, tran: TRAN_ANH, anhBia: o.anhBia })
    const loiAnh: string[] = []
    for (const [i, url] of anh.entries()) {
        try {
            const x = await anhGuiDuoc(await (o.taiAnh || taiAnhVe)(url))
            than.main_images.push({ uri: (await fb.taiAnhSanPham(x.buf, `${i + 1}.${x.duoi}`, x.kieu)).uri })
        } catch (e: any) {
            if (laLoiTokenTikTok(e)) throw doiLoi(e, ch.name)
            loiAnh.push(`ảnh ${i + 1}: ${String(e?.message || e).slice(0, 160)}`)
        }
    }
    if (!than.main_images.length) throw new ToolError(`Không nạp được ảnh nào lên TikTok — chưa tạo gì: ${loiAnh.join(' | ')}`)

    const ghi = (status: string, response: any) => ctx.kho.ghiNhatKy({
        action: 'listing', status, planId: null, payload: { sku, price: gia, ten, nguoi: ctx.nguoi || null, banNhap: true }, response,
    }).catch((e: any) => console.error('[DangNhapTikTok] ghi sổ hỏng:', e?.message || e))
    let r: Awaited<ReturnType<TikTokService['taoBanNhap']>>
    try {
        r = await fb.taoBanNhap(than)
    } catch (e: any) {
        const loi = String(e?.message || e).slice(0, 500)
        // TikTok trả lời từ chối rõ ràng ⇒ chắc chắn chưa tạo; còn lại (đứt mạng, quá hạn sau khi gửi) ⇒ không rõ
        if (/^TikTok tạo bản nháp: \[/.test(loi)) { await ghi('failed', { message: loi }); throw doiLoi(new Error(loi), ch.name) }
        await ghi('uncertain', { message: loi })
        throw new LoiKhongRoTikTok(`KHÔNG RÕ TikTok đã tạo bản nháp ${sku} chưa (${loi.slice(0, 200)}). ĐỪNG tạo lại ngay: đồng bộ gian (sync_channel_orders) rồi xem mã này đã có chưa.`)
    }
    await ghi('succeeded', { item_id: r.productId, ...(r.canhBao.length ? { warning: r.canhBao.join(' · ') } : {}) })
    await ctx.prisma.onlineProduct.upsert({
        where: { channelId_platformProductId: { channelId: ch.id, platformProductId: r.productId } },
        create: { channelId: ch.id, platform: 'tiktok', platformProductId: r.productId, name: ten, sku, price: gia, stock: soLuong, status: 'DRAFT', imageUrl: anh[0] || null, categoryId, localProductId: p.id, syncedAt: new Date() },
        update: { name: ten, sku, price: gia, stock: soLuong, localProductId: p.id, syncedAt: new Date() },
    }).catch((e: any) => console.error('[DangNhapTikTok] ghi OnlineProduct hỏng:', e?.message || e))
    console.log(`[DangNhapTikTok] BẢN NHÁP ${sku} → ${ch.name} sản phẩm ${r.productId}`)
    return {
        daTaoBanNhap: true, itemId: r.productId, ...chung, soAnh: than.main_images.length, ...(loiAnh.length ? { anhLoi: loiAnh } : {}), ...ve,
        ...(r.canhBao.length ? { canhBaoTikTok: r.canhBao } : {}),
        thongBao: 'Đã tạo BẢN NHÁP — khách CHƯA thấy. Người mở TikTok Seller Center → Sản phẩm → Bản nháp để hoàn tất và bấm Đăng. Đừng báo là đã lên bán.',
    }
}
