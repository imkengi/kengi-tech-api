import { ToolError, type Tool, type ToolCtx } from '../lib/mcpTypes'
import { goiLay } from '../lib/goiNoiBo'
import { catBot, chonKenh, dsMa, gioChu, tenSan } from '../lib/banHangAi'
import { cuaPilot, DUONG_DUYET, khoaViec, ngCanhLazadaAi, ngCanhTikTokAi, nguoiAi, traNhap } from './mcpBanHangHang'
import { chonKenhShopee, docMauPhiTheoNganh, moDichVuShopee } from '../lib/shopeeTuQuan'
import { giaVonHangLoat } from '../lib/shopeeThaoTac'
import { danhGiaGia, lyDoPhiChuaDuTin, tinhGiaDeXuat } from '../lib/giaShopee'
import { CAU_XEM_TRUOC, docChinhSachPilot, khoSql, taoKeHoachKhuyenMai, thamSoTinh, docCauHinh as docCauHinhShopee, type NgCanh } from '../lib/shopeePilot'
import { polCua, khoaListing } from '../lib/laiRiengPilot'
import { dauVaoTuGoiY, goiYCombo, lapKeHoachCombo, moTaQuyTac, TEN_TOI_DA } from '../lib/comboPilot'
import * as kmShopee from '../lib/shopeeKhuyenMaiApi'
import { giaTuDong } from '../lib/flashSaleTuDong'
import { phanTramGiam, type KetQuaKiemGia } from '../lib/flashSaleKiemGia'
import { canGianTikTokAi, docKhuyenMaiGianTikTok, moGianTikTokAi } from '../lib/tiktokPilot'
import { taoKeHoachComboLazada, taoKeHoachKetThucKmLazada, taoKeHoachKmLazada, xayTrangThaiLazada } from '../lib/lazadaPilot'
import { lyDoChanPilot, TIEN_ICH_LAZADA_PILOT, TIEN_ICH_SHOPEE_PILOT, TIEN_ICH_TIKTOK_PILOT } from '../lib/tienIchCuaHang'

/* ═══ CÔNG CỤ KHUYẾN MÃI + SOÁT PILOT CHO AI (29/12/2026) ══════════════════════════════════════════════════════════════
 * Khuyến mãi AI lập LUÔN dừng ở nháp cho người duyệt trên trang Pilot, kể cả khi Pilot đang Tự động: một chương trình đụng nhiều mã
 * cùng lúc, và phần tạo combo mới thử trên sàn giả. Riêng flash sale đi hàng đợi có sẵn của web (không có bước duyệt) nên phải
 * lam_that: true, và ở đây soát thêm GIÁ SÀN mà màn hình web không soát; phí sàn chưa đo chắc thì máy không tự hạ giá, đúng luật
 * của Pilot. */

const LAM_THAT = { type: 'boolean', description: 'false / bỏ trống = chỉ XEM TRƯỚC. true = làm thật. Luôn xem trước rồi mới làm thật.' }
const KENH_SHOPEE = { type: 'string', description: 'Tên / id gian Shopee' }
const GIO = 'yyyy-MM-dd HH:mm, giờ Việt Nam'
const NGAY = 86_400_000
const kepSo = (v: unknown, d: number, min: number, max: number) => { const n = Math.floor(Number(v)); return Math.min(Math.max(Number.isFinite(n) ? n : d, min), max) }
const loiGon = (e: any) => String(e?.message || e).slice(0, 300)

/** 'yyyy-MM-dd HH:mm' hiểu là giờ VIỆT NAM (máy chủ và AI có thể ở múi giờ khác); chuỗi có múi giờ rõ (Z, +07:00) thì theo nó */
export function mocVN(v: unknown, ten: string): number {
    const s = String(v ?? '').trim()
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::\d{2})?)?$/.exec(s)
    if (m) {
        const [y, th, ng, g, p] = [m[1], m[2], m[3], m[4] || '0', m[5] || '0'].map(Number)
        const utc = new Date(Date.UTC(y!, th! - 1, ng!, g!, p!))
        // 31/02, 25:70 bị Date tự cuộn sang ngày khác ⇒ coi là gõ sai
        if (utc.getUTCMonth() === th! - 1 && utc.getUTCDate() === ng && utc.getUTCHours() === g && utc.getUTCMinutes() === p) return utc.getTime() - 7 * 3600_000
    } else if (/T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(s) && Number.isFinite(Date.parse(s))) return Date.parse(s)
    throw new ToolError(`${ten}: "${s}" không đọc được — dùng dạng ${GIO}`)
}

const tyLe = (v: unknown, ten: string) => {
    const n = Number(v)
    if (!(n > 0) || n >= 100) throw new ToolError(`${ten} là số phần trăm, từ 1 tới 99 (nhận được "${v}")`)
    return n / 100
}

async function ngCanhShopeeAi(ctx: ToolCtx, kenh: unknown): Promise<{ c: NgCanh; ch: any }> {
    const ch = await chonKenhShopee(ctx.prisma, kenh ? String(kenh) : undefined)
    return { ch, c: { prisma: ctx.prisma, kho: ctx.khoPilot || khoSql(ctx.prisma), kenhId: ch.id, nguoi: nguoiAi(ctx) } }
}

/** item_id hoặc SKU → listing đang có trên gian. SKU trùng hai listing thì báo, không lấy bừa. */
async function timListingShopee(prisma: any, ch: any, ma: string[]): Promise<any[]> {
    const ds: any[] = await prisma.onlineProduct.findMany({
        where: { channelId: ch.id, OR: [{ platformProductId: { in: ma } }, ...ma.map(s => ({ sku: { equals: s, mode: 'insensitive' } }))] },
    })
    const ra: any[] = [], loi: string[] = []
    for (const m of ma) {
        const theoMa = ds.filter(l => String(l.platformProductId) === m)
        const trung = theoMa.length ? theoMa : ds.filter(l => String(l.sku || '').toLowerCase() === m.toLowerCase())
        if (trung.length === 1) { if (!ra.includes(trung[0])) ra.push(trung[0]) }
        else loi.push(trung.length ? `${m}: ${trung.length} sản phẩm cùng SKU (item_id ${trung.map(l => l.platformProductId).join(', ')}) — truyền item_id` : `${m}: không có trên gian`)
    }
    if (loi.length) throw new ToolError(`Gian «${ch.name}»: ${loi.slice(0, 10).join('; ')}`)
    return ra
}

/** Giá sàn (biên tối thiểu chủ shop đặt, theo phí ngành đo được) của từng listing — null kèm lý do khi không biết */
export type SanFlash = { san: number; ts: any; /** phí sàn có đủ tin để MÁY tự hạ xuống giá này không (null = được) */ nghiPhi?: (gia: number) => string | null }
async function giaSanCua(prisma: any, ch: any, listing: any[]): Promise<Map<string, SanFlash | { lyDo: string }>> {
    const [bang, pol, von] = [await docMauPhiTheoNganh(prisma, ch), await docChinhSachPilot(prisma), await giaVonHangLoat(prisma, listing)]
    const ra = new Map<string, SanFlash | { lyDo: string }>()
    for (const l of listing) {
        const id = String(l.platformProductId), v: any = von.get(l.id), phi = bang.chon(l.categoryId)
        if (!v || !(v.giaVon > 0)) { ra.set(id, { lyDo: 'thiếu giá vốn — không biết lãi hay lỗ' }); continue }
        if (phi.chuaBiet) { ra.set(id, { lyDo: 'chưa biết phí sàn của gian — không tính được giá sàn' }); continue }
        const polH = polCua(pol, khoaListing(l, v)), ts = thamSoTinh(polH, v.giaVon, phi)
        const kq = tinhGiaDeXuat(ts)
        ra.set(id, kq.giaSan > 0 ? { san: kq.giaSan, ts, nghiPhi: gia => lyDoPhiChuaDuTin(gia, phi, polH.minMarginRate * 100) } : { lyDo: kq.lyDo || 'không tính được giá sàn' })
    }
    return ra
}

// ─── Đọc khuyến mãi đang có ─────────────────────────────────────────────────────────────

const giay = (s: unknown) => gioChu(new Date(Number(s) * 1000))
const TT_FLASH: Record<string, string> = { active: 'đang chạy', queued: 'chờ tới lượt', dang_kich_hoat: 'đang đưa lên Shopee' }

/** Từng nguồn hỏng thì nói riêng nguồn đó — "không đọc được" không được trông như "không có khuyến mãi nào" */
async function docTungPhan(phan: Record<string, () => Promise<unknown>>): Promise<Record<string, unknown>> {
    const ra: Record<string, unknown> = {}
    for (const [k, f] of Object.entries(phan)) {
        try { ra[k] = await f() } catch (e: any) { ra[k] = { khongDocDuoc: loiGon(e) } }
    }
    return ra
}

async function kmShopeeCua(ctx: ToolCtx, id: string) {
    const ch = await chonKenhShopee(ctx.prisma, id)
    const svc: any = await moDichVuShopee(ctx.prisma, ch)
    const giam = async (tt: 'ongoing' | 'upcoming') => (await svc.getDiscountList(tt, 20)).map((d: any) => ({ id: d.discount_id, ten: d.discount_name, tu: giay(d.start_time), den: giay(d.end_time) }))
    const combo = async (tt: 'dang-chay' | 'sap-chay') => (await kmShopee.dsCombo(svc, tt)).map(c => ({ id: c.id, ten: c.ten, tu: gioChu(new Date(c.batDau)), den: gioChu(new Date(c.ketThuc)), quyTac: c.quyTac ? moTaQuyTac(c.quyTac) : null }))
    const kem = async (tt: 'ongoing' | 'upcoming') => (await kmShopee.dsMuaKem(svc, tt)).map((m: any) => ({ id: m.id, ten: m.ten, loai: m.loai === 'qua-tang' ? 'quà tặng kèm' : 'mua kèm', tu: gioChu(new Date(m.batDau)), den: gioChu(new Date(m.ketThuc)) }))
    return docTungPhan({
        giamGiaDangChay: () => giam('ongoing'), giamGiaSapChay: () => giam('upcoming'),
        comboDangChay: () => combo('dang-chay'), comboSapChay: () => combo('sap-chay'),
        muaKemQuaTangDangChay: () => kem('ongoing'), muaKemQuaTangSapChay: () => kem('upcoming'),
        flashSale: async () => (await dsFlash(ctx, ch.id)).filter(p => TT_FLASH[p.status]).slice(0, 20).map(tomTatFlash),
        flashSaleTuDong: async () => {
            const t: any = await goiLay(ctx, 'GET', '/api/flash-sales/tu-dong', { query: { channelId: ch.id } })
            const c = t?.cauHinh || t || {}
            return c.bat ? { bat: true, soMaMoiDot: c.soMa, kieuGia: c.kieuGia === 'phan-tram' ? `giảm ${c.phanTram}%` : 'giá đang bán −1đ' } : { bat: false }
        },
    })
}

async function kmTikTokCua(ctx: ToolCtx) {
    const c = ngCanhTikTokAi(ctx), { ch } = await canGianTikTokAi(c)
    const kq: any = await docKhuyenMaiGianTikTok(await moGianTikTokAi(c, ch))
    if (!kq.ok) return { gianPilot: ch.name, khongDocDuoc: kq.lyDo, ...(kq.thieuGoi ? { canLam: 'Ứng dụng chưa được TikTok cấp quyền đọc khuyến mãi — phải cấp ở TikTok Partner Center rồi uỷ quyền lại gian' } : {}) }
    const ds = [...kq.theoSanPham.entries()] as [string, any][]
    const ten: any[] = ds.length ? await ctx.prisma.onlineProduct.findMany({ where: { channelId: ch.id, platformProductId: { in: ds.slice(0, 100).map(x => x[0]) } }, select: { platformProductId: true, sku: true, name: true } }) : []
    const theoMa = new Map(ten.map(x => [String(x.platformProductId), x]))
    return {
        gianPilot: ch.name, chuongTrinhToanGian: kq.caGian, soSanPhamTrongChuongTrinh: ds.length, ...catBot(ds.length, Math.min(ds.length, 100), 'sản phẩm'),
        sanPham: ds.slice(0, 100).map(([id, x]) => ({ itemId: id, sku: theoMa.get(id)?.sku || null, ten: theoMa.get(id)?.name || null, chuongTrinh: x.moTa, dangChay: x.dangChay, ...(x.den ? { den: gioChu(new Date(x.den)) } : {}) })),
        ghiChu: 'Tạo khuyến mãi TikTok làm trên Seller Center. Chiến dịch do TikTok tổ chức và mã giảm giá không đọc được ở đây.',
    }
}

async function kmLazadaCua(ctx: ToolCtx) {
    const st: any = await xayTrangThaiLazada(ngCanhLazadaAi(ctx))
    if (!st.status?.shop) throw new ToolError(st.status?.notice || 'Chưa chọn gian Lazada cho Lazada Pilot')
    const co = (st.products || []).filter((p: any) => p.promoPrice)
    return {
        gianPilot: st.status.shop.name, ...(st.status.readError ? { khongDocDuoc: st.status.readError } : {}), soSkuKhuyenMai: co.length, ...catBot(co.length, Math.min(co.length, 100), 'SKU'),
        sku: co.slice(0, 100).map((p: any) => ({ sku: p.sellerSku || p.sku, ten: p.name, giaGoc: p.currentPrice, giaKhuyenMai: p.promoPrice, tu: p.promoStartDate || null, den: p.promoEndDate || null })),
        combo: (st.status.combos || []).slice(0, 30),
    }
}

// ─── Flash sale Shopee ──────────────────────────────────────────────────────────────────

const dsFlash = async (ctx: ToolCtx, channelId: string): Promise<any[]> => { const d = await goiLay(ctx, 'GET', '/api/flash-sales/plans', { query: { channelId } }); return Array.isArray(d) ? d : [] }
const mang = (v: any): any[] => { if (Array.isArray(v)) return v; try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x : [] } catch { return [] } }
/** 'active' = đã đẩy lên Shopee, chưa chắc đã tới giờ */
export const ttFlash = (p: any, now = Date.now()) => p.status === 'active' && new Date(p.startTime).getTime() > now ? 'đã lên Shopee, chờ tới giờ' : TT_FLASH[p.status] || p.status
const tomTatFlash = (p: any) => ({ planId: p.id, ten: p.title, tu: gioChu(p.startTime), den: gioChu(p.endTime), trangThai: ttFlash(p), soMa: mang(p.items).length, tuDong: !!p.tuDong })

export type MaFlash = { itemId: string; sku: string | null; ten: string; dat: boolean; giaGoc?: number; giaDangBan?: number; giaFlash?: number; giamPct?: number; giaSan?: number; laiMoiCai?: number; ton?: number; lyDo?: string; nghiPhi?: string }

/** Một mã vào flash sale được không: còn hàng, đúng điều kiện Shopee, và KHÔNG dưới giá sàn. Hàng có phân loại: giá vốn từng phân
 *  loại không đọc chắc được ở đây ⇒ để người làm trên web. */
export function soatFlash(l: any, k: KetQuaKiemGia | undefined, san: SanFlash | { lyDo: string } | undefined, o: { phanTram: number | null; soLuong: number }): MaFlash {
    const goc: MaFlash = { itemId: String(l.platformProductId), sku: l.sku || null, ten: String(l.name || '').slice(0, 80), dat: false }
    if (!k) return { ...goc, lyDo: 'Shopee không trả giá của mã này' }
    if (k.loi) return { ...goc, lyDo: k.loi }
    if (k.coPhanLoai) return { ...goc, lyDo: 'hàng có phân loại — làm ở trang Flash Sale trên web để soát từng phân loại' }
    const giaFlash = giaTuDong({ kieuGia: o.phanTram ? 'phan-tram' : 'tru-1d', phanTram: o.phanTram || 0 }, k.giaGoc, k.giaDangBan)
    const x: MaFlash = { ...goc, giaGoc: k.giaGoc, giaDangBan: k.giaDangBan, giaFlash, giamPct: phanTramGiam(k.giaGoc, giaFlash), ton: k.ton }
    const dk = k.dieuKien
    if (!(k.giaGoc > 0) || !(k.giaDangBan > 0)) return { ...x, lyDo: 'không đọc được giá trên Shopee' }
    if (k.ton < o.soLuong) return { ...x, lyDo: `tồn trên Shopee ${k.ton}, ít hơn ${o.soLuong} cái định bán` }
    if (dk && o.soLuong < dk.tonToiThieu) return { ...x, lyDo: `ngành này đòi đăng ký ít nhất ${dk.tonToiThieu} cái` }
    if (giaFlash >= k.giaDangBan) return { ...x, lyDo: `giá flash ${giaFlash.toLocaleString('vi-VN')}đ không thấp hơn giá khách đang thấy` }
    const min = dk?.giamToiThieu ?? 5, max = dk?.giamToiDa ?? 100
    if (x.giamPct! < min || x.giamPct! > max) return { ...x, lyDo: `giảm ${x.giamPct}% so với giá gốc — Shopee đòi từ ${min}%${max < 100 ? ` tới ${max}%` : ''}` }
    if (!san || 'lyDo' in san) return { ...x, lyDo: san ? san.lyDo : 'không tính được giá sàn' }
    x.giaSan = san.san; x.laiMoiCai = danhGiaGia(giaFlash, san.ts).loiNhuan
    // giá "đang bán −1đ" của một mã đang bán đúng giá sàn thì vẫn cho
    if (giaFlash + 1 < san.san) return { ...x, lyDo: `giá flash ${giaFlash.toLocaleString('vi-VN')}đ dưới giá sàn ${san.san.toLocaleString('vi-VN')}đ` }
    // hạ thật (không phải "đang bán −1đ") mà phí sàn chưa đo chắc ⇒ giá sàn ở trên cũng chưa chắc
    const nghi = giaFlash + 1 < k.giaDangBan ? san.nghiPhi?.(giaFlash) : null
    if (nghi) return { ...x, lyDo: 'phí sàn chưa đo chắc nên máy không tự hạ giá — người xếp được ở trang Flash Sale trên web', nghiPhi: nghi }
    return { ...x, dat: true }
}

const FLASH: Tool[] = [
    {
        name: 'shopee_flash_sale_slots',
        description: 'Các khung giờ flash sale của shop trên Shopee còn đăng ký được (tối đa 7 ngày tới) và khung nào đã có đợt.',
        inputSchema: { type: 'object', properties: { kenh: KENH_SHOPEE, ngay: { type: 'number', description: 'Số ngày tới, mặc định 2, tối đa 7' } } },
        run: async (a, ctx) => {
            const ch = await chonKenh(ctx.prisma, a?.kenh, { san: ['shopee'], viec: 'chạy flash sale' })
            const ds: any[] = (await goiLay(ctx, 'GET', '/api/flash-sales/slots', { query: { channelId: ch.id, days: kepSo(a?.ngay, 2, 1, 7) } })) || []
            const co = new Map((await dsFlash(ctx, ch.id)).filter(p => TT_FLASH[p.status]).map(p => [Number(p.timeslotId), p]))
            return { gian: ch.name, khung: ds.slice(0, 80).map(s => ({ khung: s.timeslot_id, tu: giay(s.start_time), den: giay(s.end_time), ...(co.has(Number(s.timeslot_id)) ? { daCoDot: co.get(Number(s.timeslot_id)).title } : {}) })) }
        },
    },
    {
        name: 'shopee_flash_sale_create',
        description: 'Xếp flash sale của shop trên Shopee: máy tự đẩy lên sàn khi tới lượt. Mặc định chỉ xem trước giá flash, lãi, mã nào không đạt. Mỗi mã phải giảm ít nhất 5% so với giá gốc và không dưới giá sàn. Hàng có phân loại làm trên web.',
        write: true, nguyHiem: true,
        inputSchema: {
            type: 'object',
            properties: {
                kenh: KENH_SHOPEE, khung: { type: 'array', items: { type: 'number' }, description: 'Mã khung từ shopee_flash_sale_slots, tối đa 10' },
                mon: { type: 'array', items: { type: 'string' }, description: 'item_id hoặc SKU, tối đa 50' },
                giam_pct: { type: 'number', description: 'Giảm bao nhiêu % so với giá gốc (5–90). Bỏ trống = giá đang bán trừ 1đ.' },
                so_luong: { type: 'number', description: 'Số cái mỗi mã mỗi đợt, mặc định 1' }, gioi_han_mua: { type: 'number', description: 'Mỗi khách mua tối đa, mặc định 1; 0 = không giới hạn' },
                ten: { type: 'string' }, lam_that: LAM_THAT,
            },
            required: ['khung', 'mon'],
        },
        run: async (a, ctx) => {
            const ch = await chonKenhShopee(ctx.prisma, a?.kenh)
            const khung = [...new Set((Array.isArray(a?.khung) ? a.khung : [a?.khung]).map(Number).filter((n: number) => n > 0))] as number[]
            if (!khung.length || khung.length > 10) throw new ToolError('khung: chọn 1–10 khung giờ từ shopee_flash_sale_slots')
            const ptram = a?.giam_pct === undefined || a?.giam_pct === null ? null : Number(a.giam_pct)
            if (ptram !== null && !(ptram >= 5 && ptram <= 90)) throw new ToolError('giam_pct trong khoảng 5–90')
            const soLuong = kepSo(a?.so_luong, 1, 1, 1000), gioiHan = kepSo(a?.gioi_han_mua, 1, 0, 100)
            const listing = await timListingShopee(ctx.prisma, ch, dsMa(a?.mon, 50, 'mon'))
            const slots: any[] = (await goiLay(ctx, 'GET', '/api/flash-sales/slots', { query: { channelId: ch.id, days: 7 } })) || []
            const chon = khung.map(k => slots.find(s => Number(s.timeslot_id) === k))
            if (chon.some(s => !s)) throw new ToolError(`Khung ${khung.filter((_, i) => !chon[i]).join(', ')} không còn đăng ký được — gọi lại shopee_flash_sale_slots`)
            const daCo = (await dsFlash(ctx, ch.id)).filter(p => TT_FLASH[p.status] && khung.includes(Number(p.timeslotId)))
            if (daCo.length) throw new ToolError(`Khung này đã có đợt flash sale: ${daCo.map(p => `«${p.title}» ${gioChu(p.startTime)}`).join(', ')} — chọn khung khác`)
            const kg: any = await goiLay(ctx, 'POST', '/api/flash-sales/kiem-gia', { body: { channelId: ch.id, itemIds: listing.map(l => Number(l.platformProductId)) } })
            if (kg?.loiDieuKien) throw new ToolError(`Không đọc được điều kiện flash sale của Shopee: ${kg.loiDieuKien}`)
            const theoMa = new Map<string, KetQuaKiemGia>((kg?.items || []).map((x: any) => [String(x.itemId), x]))
            const san = await giaSanCua(ctx.prisma, ch, listing)
            const ma = listing.map(l => soatFlash(l, theoMa.get(String(l.platformProductId)), san.get(String(l.platformProductId)), { phanTram: ptram, soLuong }))
            const dat = ma.filter(m => m.dat), hong = ma.filter(m => !m.dat).map(({ dat: _, nghiPhi: __, ...m }) => m)
            const nghiPhi = ma.find(m => m.nghiPhi)?.nghiPhi, phiChuaChac = nghiPhi ? { phiChuaChac: nghiPhi } : {}
            const dot = chon.map(s => ({ khung: s.timeslot_id, tu: giay(s.start_time), den: giay(s.end_time) }))
            if (!dat.length) throw new ToolError(`Không mã nào vào flash sale được: ${hong.slice(0, 10).map(m => `${m.sku || m.itemId} — ${m.lyDo}`).join('; ')}${nghiPhi ? `. ${nghiPhi}` : ''}`)
            if (a?.lam_that !== true) return { cheDo: 'XEM TRƯỚC — chưa xếp gì. Đúng rồi thì gọi lại với lam_that: true.', gian: ch.name, dot, soLuongMoiMa: soLuong, vaoDuoc: dat.map(({ dat: _, ...m }) => m), khongVaoDuoc: hong, ...phiChuaChac }
            const d = await goiLay(ctx, 'POST', '/api/flash-sales/plans', {
                body: {
                    channelId: ch.id, slots: chon.map(s => ({ timeslotId: s.timeslot_id, startTime: s.start_time, endTime: s.end_time })),
                    items: dat.map(m => ({ itemId: Number(m.itemId), name: m.ten, price: m.giaDangBan })), kieuGia: ptram ? 'phan-tram' : 'tru-1d', ...(ptram ? { discountPercent: ptram } : {}),
                    stockPerItem: soLuong, purchaseLimit: gioiHan, title: String(a?.ten || '').trim().slice(0, 80) || `AI — ${ptram ? `giảm ${ptram}%` : 'giá đang bán −1đ'}`,
                },
            })
            return { daXep: d?.created, gian: ch.name, dot, soMa: dat.length, ...(hong.length ? { khongVaoDuoc: hong } : {}), ...phiChuaChac, ghiChu: 'Máy đẩy lên Shopee lần lượt khi gần tới giờ; xem kết quả ở channel_promotions. Muốn bỏ thì shopee_flash_sale_cancel trước giờ chạy.' }
        },
    },
    {
        name: 'shopee_flash_sale_cancel',
        description: 'Bỏ một đợt flash sale còn đang chờ (chưa đẩy lên Shopee). Đợt đang chạy phải tắt trên web.',
        write: true,
        inputSchema: { type: 'object', properties: { kenh: KENH_SHOPEE, plan_id: { type: 'string', description: 'planId từ channel_promotions' }, lam_that: LAM_THAT }, required: ['plan_id'] },
        run: async (a, ctx) => {
            const ch = await chonKenh(ctx.prisma, a?.kenh, { san: ['shopee'], viec: 'bỏ flash sale' })
            const p = (await dsFlash(ctx, ch.id)).find(x => String(x.id) === String(a?.plan_id || ''))
            if (!p) throw new ToolError(`Gian «${ch.name}» không có đợt flash sale này`)
            if (p.status !== 'queued' || p.shopeeFlashSaleId) throw new ToolError(`Đợt «${p.title}» ${TT_FLASH[p.status] ? ttFlash(p) : `ở trạng thái ${p.status}`}${p.shopeeFlashSaleId && p.status !== 'active' ? ', đã có trên Shopee' : ''} — tắt ở trang Flash Sale trên web`)
            if (a?.lam_that !== true) return { cheDo: 'XEM TRƯỚC — chưa bỏ gì. Đúng rồi thì gọi lại với lam_that: true.', dot: tomTatFlash(p) }
            await goiLay(ctx, 'DELETE', `/api/flash-sales/plans/${encodeURIComponent(p.id)}`)
            return { daBo: true, dot: tomTatFlash(p) }
        },
    },
]

// ─── Giảm giá + combo Shopee ───────────────────────────────────────────────────────────────

const monGon = (m: any) => ({ itemId: m.itemId, sku: m.sku || null, ten: m.ten, gia: m.gia, giaSan: m.san, ...(m.giaKem != null ? { giaKem: m.giaKem } : {}) })

const SHOPEE: Tool[] = [
    {
        name: 'shopee_create_discount',
        description: 'Lập NHÁP chương trình giảm giá Shopee cho nhiều mã (chủ shop duyệt ở Shopee Pilot mới chạy). Máy đọc giá sống, tự nâng mã nào xuống dưới giá sàn, loại mã không giảm được và nói lý do.',
        write: true,
        inputSchema: {
            type: 'object',
            properties: {
                kenh: KENH_SHOPEE, ten: { type: 'string', description: 'Tên chương trình' }, mon: { type: 'array', items: { type: 'string' }, description: 'item_id hoặc SKU, tối đa 50' },
                giam_pct: { type: 'number', description: 'Giảm bao nhiêu % so với giá gốc đang để trên Shopee' }, bat_dau: { type: 'string', description: GIO }, ket_thuc: { type: 'string', description: GIO },
                gioi_han_mua: { type: 'number', description: 'Mỗi khách mua tối đa, mặc định 5' },
            },
            required: ['ten', 'mon', 'giam_pct', 'bat_dau', 'ket_thuc'],
        },
        run: async (a, ctx) => {
            const { c, ch } = await ngCanhShopeeAi(ctx, a?.kenh)
            const listing = await timListingShopee(ctx.prisma, ch, dsMa(a?.mon, 50, 'mon'))
            const b = {
                name: String(a?.ten || '').trim(), skus: [], itemIds: listing.map(l => String(l.platformProductId)), discountRate: tyLe(a?.giam_pct, 'giam_pct'),
                startTime: Math.floor(mocVN(a?.bat_dau, 'bat_dau') / 1000), endTime: Math.floor(mocVN(a?.ket_thuc, 'ket_thuc') / 1000), purchaseLimit: kepSo(a?.gioi_han_mua, 5, 1, 1000),
            }
            const plan = await taoKeHoachKhuyenMai(c, { ...b, idempotencyKey: khoaViec('campaign', { ch: ch.id, ...b }) })
            const d = plan.data || {}
            return traNhap('shopee', c, plan, {
                gian: ch.name, ten: d.name, tu: giay(d.startTime), den: giay(d.endTime),
                mon: (d.lines || []).map((l: any) => ({ sku: l.sku, itemId: l.itemId, giaCu: l.originalPrice, giaMoi: l.price, lai: l.profit, ...(l.adjusted ? { luuY: l.adjusted } : {}) })),
                ...(d.rejected?.length ? { biLoai: d.rejected } : {}), ...(d.warning ? { canhBao: d.warning } : {}),   // d.warning đã gồm cả lời nhắc về phí
            })
        },
    },
    {
        name: 'shopee_combo_suggestions',
        description: 'Gợi ý combo / mua kèm / quà tặng cho một gian Shopee, rút từ đơn 90 ngày của chính gian (hai mã hay mua chung, khách mua nhiều cái…), đã soát lãi. Lấy id gợi ý đưa vào shopee_create_combo.',
        inputSchema: { type: 'object', properties: { kenh: KENH_SHOPEE } },
        run: async (a, ctx) => {
            const { c, ch } = await ngCanhShopeeAi(ctx, a?.kenh)
            const { cfg } = await docCauHinhShopee(c)
            const g = await goiYCombo(c, { ch, pol: cfg.policy })
            return {
                gian: ch.name, ...catBot(g.goiY.length, Math.min(g.goiY.length, 20), 'gợi ý'), ...(g.canhBao.length ? { canhBao: g.canhBao } : {}),
                goiY: g.goiY.slice(0, 20).map(x => ({
                    id: x.id, loai: x.loai, ten: x.ten, lyDo: x.lyDo, ...(x.quyTac ? { quyTac: moTaQuyTac(x.quyTac) } : {}),
                    ...(x.mon ? { mon: x.mon.map((m: any) => ({ itemId: m.itemId, ten: m.ten })) } : {}), ...(x.monChinh ? { monChinh: x.monChinh.map((m: any) => ({ itemId: m.itemId, ten: m.ten })) } : {}),
                    ...(x.monPhu ? { monPhu: x.monPhu.map((m: any) => ({ itemId: m.itemId, ten: m.ten, gia: m.giaKem ?? null })) } : {}), ...(x.chiToiThieu ? { donToiThieu: x.chiToiThieu, soQua: x.soQua } : {}),
                })),
            }
        },
    },
    {
        name: 'shopee_create_combo',
        description: 'Lập NHÁP combo / mua kèm / quà tặng trên Shopee (chủ shop duyệt ở Shopee Pilot). Nhanh nhất: goi_y_id từ shopee_combo_suggestions. Tự dựng: loai combo cần mon + quy_tac; mua-kem / qua-tang cần mon_chinh + mon_phu.',
        write: true,
        inputSchema: {
            type: 'object',
            properties: {
                kenh: KENH_SHOPEE, goi_y_id: { type: 'string' }, loai: { type: 'string', enum: ['combo', 'mua-kem', 'qua-tang'] }, ten: { type: 'string', description: `Tối đa ${TEN_TOI_DA} ký tự` },
                mon: { type: 'array', items: { type: 'string' }, description: 'combo: item_id hoặc SKU' },
                quy_tac: {
                    type: 'object', description: 'combo: mua so_mon món thì được gì',
                    properties: { loai: { type: 'string', enum: ['phan-tram', 'dong-gia', 'giam-tien'] }, so_mon: { type: 'number' }, gia_tri: { type: 'number', description: 'phan-tram: số %; dong-gia: giá cả combo; giam-tien: số tiền giảm' } },
                },
                mon_chinh: { type: 'array', items: { type: 'string' } },
                mon_phu: { type: 'array', items: { type: 'object', properties: { mon: { type: 'string' }, gia: { type: 'number', description: 'Giá mua kèm; bỏ trống = máy đề xuất' } }, required: ['mon'] } },
                don_toi_thieu: { type: 'number', description: 'qua-tang: đơn từ bao nhiêu tiền; bỏ trống = máy tính mức đủ gánh quà' }, so_qua: { type: 'number' }, gioi_han_mua: { type: 'number' },
                bat_dau: { type: 'string', description: `${GIO}. Bỏ trống = máy chọn` }, ket_thuc: { type: 'string', description: GIO }, ly_do: { type: 'string' },
            },
        },
        run: async (a, ctx) => {
            const { c, ch } = await ngCanhShopeeAi(ctx, a?.kenh)
            let b: any
            if (a?.goi_y_id) {
                const { cfg } = await docCauHinhShopee(c)
                const g = (await goiYCombo(c, { ch, pol: cfg.policy })).goiY.find(x => x.id === String(a.goi_y_id))
                if (!g) throw new ToolError('Gợi ý này không còn (đơn / giá đã đổi) — gọi lại shopee_combo_suggestions')
                b = dauVaoTuGoiY(g)
            } else {
                if (!['combo', 'mua-kem', 'qua-tang'].includes(a?.loai)) throw new ToolError('Truyền goi_y_id, hoặc loai (combo / mua-kem / qua-tang)')
                const ma = async (v: unknown, ten: string) => (await timListingShopee(ctx.prisma, ch, dsMa(v, 50, ten))).map(l => String(l.platformProductId))
                if (a.loai === 'combo') {
                    const q = a?.quy_tac || {}, gt = Number(q.gia_tri)
                    b = { loai: 'combo', mon: await ma(a?.mon, 'mon'), quyTac: { loai: q.loai, soMon: Number(q.so_mon), ...(q.loai === 'phan-tram' ? { phanTram: gt } : q.loai === 'dong-gia' ? { giaCombo: gt } : { giamTien: gt }) } }
                } else {
                    const phu: any[] = (Array.isArray(a?.mon_phu) ? a.mon_phu : []).map((x: any) => (typeof x === 'string' ? { mon: x } : x))
                    // tra từng món phụ một để giá đi đúng món
                    const monPhu: any[] = []
                    for (const x of phu.slice(0, 20)) monPhu.push({ itemId: (await ma([x?.mon], 'mon_phu'))[0], gia: Number(x?.gia) > 0 ? Number(x.gia) : null })
                    b = { loai: a.loai, monChinh: await ma(a?.mon_chinh, 'mon_chinh'), monPhu, chiToiThieu: Number(a?.don_toi_thieu) || null, soQua: Number(a?.so_qua) || null }
                }
            }
            if (a?.ten) b.ten = String(a.ten).trim().slice(0, TEN_TOI_DA)
            if (a?.bat_dau) b.batDau = mocVN(a.bat_dau, 'bat_dau')
            if (a?.ket_thuc) b.ketThuc = mocVN(a.ket_thuc, 'ket_thuc')
            if (a?.gioi_han_mua) b.gioiHanMua = kepSo(a.gioi_han_mua, 1, 1, 100)
            if (a?.ly_do) b.lyDo = String(a.ly_do)
            const plan = await lapKeHoachCombo(c, { ...b, channelId: ch.id, idempotencyKey: khoaViec('combo', { ch: ch.id, ...b }) })
            const d: any = plan.data || {}
            return traNhap('shopee', c, plan, {
                gian: ch.name, loai: d.loai, ten: d.ten, tu: gioChu(new Date(d.batDau)), den: gioChu(new Date(d.ketThuc)), ...(d.quyTac ? { quyTac: moTaQuyTac(d.quyTac) } : {}),
                ...(d.mon ? { mon: d.mon.map(monGon) } : {}), ...(d.monChinh ? { monChinh: d.monChinh.map(monGon), monPhu: (d.monPhu || []).map(monGon) } : {}), ...(d.chiToiThieu ? { donToiThieu: d.chiToiThieu, soQua: d.soQua } : {}),
                ...(d.boQua?.length ? { biLoai: d.boQua } : {}), ...(d.warning ? { canhBao: d.warning } : {}), ...(d.feeWarning ? { canhBaoPhi: d.feeWarning } : {}),
            })
        },
    },
]

// ─── Khuyến mãi Lazada ───────────────────────────────────────────────────────────────────

/** SellerSku / SkuId / item_id → khoá SKU của Lazada Pilot. item_id nhiều phân loại thì đòi SellerSku. */
export function khoaSku(ds: any[], ma: string[]): string[] {
    const ra: string[] = [], loi: string[] = []
    for (const m of ma) {
        const M = m.toLowerCase()
        const dung = ds.filter(p => [p.sellerSku, p.skuId, p.key].some(x => String(x ?? '').toLowerCase() === M))
        const trung = dung.length ? dung : ds.filter(p => String(p.itemId) === m)
        if (trung.length === 1) ra.push(String(trung[0].key))
        else loi.push(trung.length ? `${m}: ${trung.length} phân loại (${trung.slice(0, 5).map(p => p.sellerSku || p.skuId).join(', ')}) — truyền SellerSku` : `${m}: không có trên gian`)
    }
    if (loi.length) throw new ToolError(`Lazada: ${loi.slice(0, 10).join('; ')}`)
    return [...new Set(ra)]
}

const NGAY_LAZADA = { type: 'string', description: 'yyyy-MM-dd' }
const dongLazada = (l: any) => ({ sku: l.sellerSku || l.sku, ten: l.name, giaGoc: l.price ?? l.originalPrice, giaMoi: l.salePrice, lai: l.profit, ...(l.adjusted ? { luuY: l.adjusted } : {}) })

const LAZADA: Tool[] = cuaPilot(TIEN_ICH_LAZADA_PILOT, [
    {
        name: 'lazada_create_promo',
        description: 'Lập NHÁP giá khuyến mãi Lazada cho nhiều SKU theo % (chủ shop duyệt ở Lazada Pilot). Máy tự nâng SKU nào xuống dưới giá sàn, loại SKU không giảm được và nói lý do.',
        write: true,
        inputSchema: {
            type: 'object',
            properties: { sku: { type: 'array', items: { type: 'string' }, description: 'SellerSku (hoặc item_id nếu chỉ một phân loại), tối đa 50' }, giam_pct: { type: 'number' }, tu_ngay: NGAY_LAZADA, den_ngay: NGAY_LAZADA, ten: { type: 'string' } },
            required: ['sku', 'giam_pct', 'tu_ngay', 'den_ngay'],
        },
        run: async (a, ctx) => {
            const c = ngCanhLazadaAi(ctx), ma = dsMa(a?.sku, 50, 'sku')
            const b = { keys: khoaSku((await xayTrangThaiLazada(c)).products || [], ma), discountRate: tyLe(a?.giam_pct, 'giam_pct'), startDate: String(a?.tu_ngay || ''), endDate: String(a?.den_ngay || ''), name: a?.ten ? String(a.ten) : undefined }
            const plan = await taoKeHoachKmLazada(c, { ...b, idempotencyKey: khoaViec('promo', b) }), d = plan.data || {}
            return traNhap('lazada', c, plan, { ten: d.name, tu: d.startDate, den: d.endDate, sku: (d.lines || []).map(dongLazada), ...(d.rejected?.length ? { biLoai: d.rejected } : {}), ...(d.feeWarning ? { canhBaoPhi: d.feeWarning } : {}) })
        },
    },
    {
        name: 'lazada_end_promo',
        description: 'Lập NHÁP kết thúc sớm giá khuyến mãi của một SKU Lazada (chủ shop duyệt).',
        write: true,
        inputSchema: { type: 'object', properties: { sku: { type: 'string', description: 'SellerSku' } }, required: ['sku'] },
        run: async (a, ctx) => {
            const c = ngCanhLazadaAi(ctx)
            const [key] = khoaSku((await xayTrangThaiLazada(c)).products || [], dsMa(a?.sku, 1, 'sku'))
            const plan = await taoKeHoachKetThucKmLazada(c, { key, idempotencyKey: khoaViec('promo-ket-thuc', { key }) }), d = plan.data || {}
            return traNhap('lazada', c, plan, { viec: d.name, ...(d.warning ? { canhBao: d.warning } : {}) })
        },
    },
    {
        name: 'lazada_create_combo',
        description: 'Lập NHÁP combo Lazada (Flexi Combo): mua đủ số món hoặc đủ tiền thì giảm tiền hoặc tặng quà (chủ shop duyệt). Máy tính lãi ở đơn xấu nhất, loại SKU không gánh nổi.',
        write: true,
        inputSchema: {
            type: 'object',
            properties: {
                sku: { type: 'array', items: { type: 'string' }, description: 'SellerSku, tối đa 100' }, kieu: { type: 'string', enum: ['giam_tien', 'tang_qua'] }, theo: { type: 'string', enum: ['so_mon', 'tien_don'], description: 'Mặc định so_mon' },
                bac: { type: 'array', description: 'Các bậc: đạt nguong thì giảm giam (đồng)', items: { type: 'object', properties: { nguong: { type: 'number' }, giam: { type: 'number' } }, required: ['nguong'] } },
                qua_sku: { type: 'string', description: 'tang_qua: SellerSku món quà' }, so_don_toi_da: { type: 'number' }, tu_ngay: NGAY_LAZADA, den_ngay: NGAY_LAZADA, ten: { type: 'string' },
            },
            required: ['sku', 'kieu', 'bac', 'tu_ngay', 'den_ngay'],
        },
        run: async (a, ctx) => {
            const c = ngCanhLazadaAi(ctx), ds = (await xayTrangThaiLazada(c)).products || []
            if (!['giam_tien', 'tang_qua'].includes(a?.kieu)) throw new ToolError('kieu là giam_tien hoặc tang_qua')
            const b = {
                type: a.kieu === 'tang_qua' ? 'gift' : 'money', criteria: a?.theo === 'tien_don' ? 'AMOUNT' : 'QUANTITY', keys: khoaSku(ds, dsMa(a?.sku, 100, 'sku')),
                tiers: (Array.isArray(a?.bac) ? a.bac : []).map((x: any) => ({ threshold: Number(x?.nguong), discount: Number(x?.giam) || 0 })),
                ...(a.kieu === 'tang_qua' ? { giftKey: khoaSku(ds, dsMa(a?.qua_sku, 1, 'qua_sku'))[0] } : {}), ...(a?.so_don_toi_da ? { orderLimit: Number(a.so_don_toi_da) } : {}),
                startDate: String(a?.tu_ngay || ''), endDate: String(a?.den_ngay || ''), ...(a?.ten ? { name: String(a.ten) } : {}),
            }
            const plan = await taoKeHoachComboLazada(c, { ...b, idempotencyKey: khoaViec('combo', b) }), d = plan.data || {}
            return traNhap('lazada', c, plan, {
                ten: d.name, tu: d.startDate, den: d.endDate, bac: (d.tiers || []).map((t: any) => t.label), ...(d.gift ? { qua: { sku: d.gift.sku, ten: d.gift.name } } : {}), soSku: d.lines?.length,
                sku: (d.lines || []).slice(0, 50).map((l: any) => ({ sku: l.sellerSku || l.sku, ten: l.name })), ...(d.rejected?.length ? { biLoai: d.rejected } : {}), ...(d.warnings?.length ? { canhBao: d.warnings } : {}), ...(d.feeWarning ? { canhBaoPhi: d.feeWarning } : {}),
            })
        },
    },
])

// ─── Ba Pilot: tình trạng + nháp ───────────────────────────────────────────────────────────

const PILOT = {
    shopee: { ten: 'Shopee Pilot', tienIch: TIEN_ICH_SHOPEE_PILOT, kho: (ctx: ToolCtx): any => ctx.khoPilot || khoSql(ctx.prisma), nhap: async (k: any) => (await k.dsKeHoachMo(Number.MAX_SAFE_INTEGER)).filter((p: any) => p.status === 'draft') },
    tiktok: { ten: 'TikTok Pilot', tienIch: TIEN_ICH_TIKTOK_PILOT, kho: (ctx: ToolCtx): any => ngCanhTikTokAi(ctx).kho, nhap: (k: any) => k.dsKeHoachTheoTrangThai(['draft'], 0) },
    lazada: { ten: 'Lazada Pilot', tienIch: TIEN_ICH_LAZADA_PILOT, kho: (ctx: ToolCtx): any => ngCanhLazadaAi(ctx).kho, nhap: (k: any) => k.dsKeHoachTheoTrangThai(['draft'], 0) },
} as const
type TenPilot = keyof typeof PILOT
const VIEC: Record<string, string> = { price: 'đổi giá', publish: 'đăng sản phẩm', listing: 'đăng sản phẩm', campaign: 'giảm giá', promo: 'khuyến mãi', combo: 'combo', addon: 'mua kèm / quà tặng', 'combo-sua': 'sửa combo' }

const laCuaAi = (k: any) => String(k.idempotencyKey || '').startsWith('ai:') || String(k.createdBy || '').startsWith('ai:')
const tomTatNhap = (k: any) => {
    const d = k.data || {}
    return {
        planId: k.id, viec: VIEC[k.kind] || k.kind, lapLuc: gioChu(new Date(k.createdAt)), lapBoi: laCuaAi(k) ? 'AI' : String(k.idempotencyKey || '').startsWith('cycle:') ? 'máy (chu kỳ)' : 'người',
        ...(d.sku || d.itemId ? { sku: d.sku || d.itemId } : {}), ...(d.name || d.ten ? { ten: String(d.name || d.ten).slice(0, 90) } : {}), ...(d.channelName ? { gian: d.channelName } : {}),
        ...(k.kind === 'price' ? { giaCu: d.snapshot?.price ?? null, giaMoi: d.price, lai: d.economics?.profit ?? null } : {}),
        ...(Array.isArray(d.lines) ? { soMon: d.lines.length } : Array.isArray(d.mon) ? { soMon: d.mon.length } : {}), ...(d.warning || d.feeWarning ? { canhBao: String(d.warning || d.feeWarning).slice(0, 200) } : {}), ...(d.reason ? { lyDo: String(d.reason).slice(0, 200) } : {}),
    }
}
const chonPilot = (v: unknown): TenPilot => {
    const s = String(v || '').toLowerCase() as TenPilot
    if (!Object.prototype.hasOwnProperty.call(PILOT, s)) throw new ToolError('san là shopee, tiktok hoặc lazada')
    return s
}
async function doiBat(ctx: ToolCtx, s: TenPilot): Promise<void> {
    const lyDo = await lyDoChanPilot(ctx.storeCode, PILOT[s].tienIch)
    if (lyDo) throw new ToolError(lyDo.loi)
}

/** Tình trạng một Pilot từ sổ của Kengi, không gọi sàn: nhanh, và gian hỏng khoá vẫn đọc được */
export async function tinhTrangPilot(ctx: ToolCtx, s: TenPilot): Promise<Record<string, unknown>> {
    await doiBat(ctx, s)
    const kho = PILOT[s].kho(ctx)
    const cfg = await kho.docCauHinh()
    if (!cfg) return { trangThai: 'chưa cài đặt lần nào — chủ shop mở trang Pilot để chọn gian và chính sách' }
    const gian = cfg.channelId ? await ctx.prisma.onlineChannel.findUnique({ where: { id: cfg.channelId }, select: { name: true, tokenExpiresAt: true, accessToken: true } }) : null
    const nhap: any[] = await PILOT[s].nhap(kho), kq = cfg.lastResult
    // Shopee: gian có thể bị ghi đè chế độ ở Trung tâm Pilot ⇒ lấy chế độ HIỆU LỰC, không chỉ chế độ chung
    const cheDo = s === 'shopee' ? (await docCauHinhShopee({ prisma: ctx.prisma, kho, nguoi: nguoiAi(ctx) })).cheDo : cfg.executionMode
    const dem: Record<string, number> = {}
    for (const r of kq?.results || []) dem[r.status] = (dem[r.status] || 0) + 1
    const het = gian?.tokenExpiresAt ? new Date(gian.tokenExpiresAt).getTime() : null
    return {
        gian: gian?.name || null, cheDo: cheDo === 'auto' ? 'Tự động — giá ghi thật trong rào' : `Xem trước — chỉ lập nháp. ${CAU_XEM_TRUOC}`,
        ...(gian && !gian.accessToken ? { ketNoi: 'gian CHƯA uỷ quyền' } : het && het < Date.now() ? { ketNoi: `khoá kết nối đã hết hạn từ ${gioChu(new Date(het))}` } : {}),
        lich: cfg.schedule?.enabled ? `mỗi ${cfg.schedule.intervalMinutes} phút` : 'tắt', ...(cfg.lastRunAt ? { lanChayCuoi: gioChu(new Date(cfg.lastRunAt)) } : {}),
        ...(kq ? { ketQuaLanCuoi: kq.ok === false ? `HỎNG: ${loiGon(kq.message)}` : { theoTrangThai: dem, canChuY: (kq.results || []).filter((r: any) => ['failed', 'uncertain', 'blocked'].includes(r.status) || !r.sku).slice(0, 5).map((r: any) => String(r.message || r.status).slice(0, 250)) } } : {}),
        thaoTacGhiHomNay: await kho.demGhiTuLuc(Math.floor((Date.now() + 7 * 3600_000) / NGAY) * NGAY - 7 * 3600_000), tranGhiMoiNgay: cfg.policy?.maxWritesPerDay,
        nhapChoDuyet: nhap.length, nhapCuaAi: nhap.filter(laCuaAi).length, duyetO: DUONG_DUYET[s],
    }
}

const CHUNG: Tool[] = [
    {
        name: 'channel_promotions',
        description: 'Khuyến mãi đang / sắp chạy trên một gian: Shopee (giảm giá, combo, mua kèm, flash sale), TikTok, Lazada. Xem trước khi tạo khuyến mãi mới hoặc đổi giá.',
        inputSchema: { type: 'object', properties: { kenh: { type: 'string', description: 'Tên / id gian' } }, required: ['kenh'] },
        run: async (a, ctx) => {
            const k = await chonKenh(ctx.prisma, a?.kenh, { san: ['shopee', 'tiktok', 'lazada'], viec: 'xem khuyến mãi' })
            const gian = `${k.name} (${tenSan(k.platform)})`
            if (k.platform === 'shopee') return { gian, ...(await kmShopeeCua(ctx, k.id)) }
            const s = k.platform as 'tiktok' | 'lazada'
            await doiBat(ctx, s)
            return { gian, ...(s === 'tiktok' ? await kmTikTokCua(ctx) : await kmLazadaCua(ctx)) }
        },
    },
    ...FLASH,
    ...cuaPilot(TIEN_ICH_SHOPEE_PILOT, SHOPEE),
    ...LAZADA,
    {
        name: 'pilot_status',
        description: 'Tình trạng ba Pilot (Shopee, TikTok, Lazada): Xem trước hay Tự động, lịch chạy, kết quả lần cuối, lỗi kết nối, số nháp chờ duyệt.',
        inputSchema: { type: 'object', properties: { san: { type: 'string', enum: ['shopee', 'tiktok', 'lazada'], description: 'Bỏ trống = cả ba' } } },
        run: async (a, ctx) => {
            const ra: Record<string, unknown> = {}
            for (const s of a?.san ? [chonPilot(a.san)] : (Object.keys(PILOT) as TenPilot[])) {
                try { ra[s] = await tinhTrangPilot(ctx, s) } catch (e: any) { ra[s] = { khongDocDuoc: loiGon(e) } }
            }
            return ra
        },
    },
    {
        name: 'list_pilot_drafts',
        description: 'Nháp đang chờ chủ shop duyệt ở một Pilot (đổi giá, đăng hàng, khuyến mãi), mới nhất trước. AI không tự duyệt được; đọc để báo chủ shop nên duyệt cái nào.',
        inputSchema: { type: 'object', properties: { san: { type: 'string', enum: ['shopee', 'tiktok', 'lazada'] }, chi_cua_ai: { type: 'boolean' }, limit: { type: 'number', description: 'Mặc định 40, tối đa 100' } }, required: ['san'] },
        run: async (a, ctx) => {
            const s = chonPilot(a?.san)
            await doiBat(ctx, s)
            const ds: any[] = (await PILOT[s].nhap(PILOT[s].kho(ctx))).filter((k: any) => a?.chi_cua_ai !== true || laCuaAi(k)).sort((x: any, y: any) => y.createdAt - x.createdAt)
            const lim = kepSo(a?.limit, 40, 1, 100)
            return { ...catBot(ds.length, Math.min(ds.length, lim), 'nháp'), tong: ds.length, nhap: ds.slice(0, lim).map(tomTatNhap), duyetO: DUONG_DUYET[s] }
        },
    },
    {
        name: 'cancel_pilot_draft',
        description: 'Rút lại nháp do AI lập (lập nhầm, giá đã đổi). Không rút được nháp của người hay của chu kỳ Pilot.',
        write: true,
        inputSchema: { type: 'object', properties: { san: { type: 'string', enum: ['shopee', 'tiktok', 'lazada'] }, plan_id: { type: 'string' }, ly_do: { type: 'string' } }, required: ['san', 'plan_id'] },
        run: async (a, ctx) => {
            const s = chonPilot(a?.san)
            await doiBat(ctx, s)
            const kho = PILOT[s].kho(ctx), k = await kho.layKeHoach(String(a?.plan_id || ''))
            if (!k) throw new ToolError(`${PILOT[s].ten} không có kế hoạch này`)
            if (!laCuaAi(k)) throw new ToolError('Nháp này do người hoặc chu kỳ Pilot lập — chỉ chủ shop huỷ được, ở trang Pilot')
            // tuHuy: rút lại không phải là chủ shop chê ⇒ không khoá mã đó 14 ngày
            const kq = { tuHuy: true, message: `AI rút lại${a?.ly_do ? `: ${String(a.ly_do).slice(0, 200)}` : ''}` }
            if (!(await kho.huyKeHoach(k.id, kq))) throw new ToolError(`Kế hoạch không còn là nháp (đang ${k.status}) — không rút được`)
            if (s !== 'shopee') await kho.capNhatKeHoach(k.id, 'cancelled', kq)
            return { daRut: true, nhap: tomTatNhap(k) }
        },
    },
]

export const BAN_HANG_KM_TOOLS: Tool[] = CHUNG
