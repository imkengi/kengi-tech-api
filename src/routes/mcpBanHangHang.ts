import crypto from 'crypto'
import { NoiDungCoAnh, ToolError, type Tool, type ToolCtx } from '../lib/mcpTypes'
import { goiLay, goiNoiBo, cauLoi, HAN_CONG_CU_MS } from '../lib/goiNoiBo'
import { catBot, cauDanhMucCu, chonKenh, dsMa, matKetNoi, soKhoChuaTin, tenSan, thuNhoAnh } from '../lib/banHangAi'
import { timHangKho } from '../lib/shopeeTuQuan'
import { timUngVien } from '../lib/shopeeThaoTac'
import { taiAnhVe } from '../lib/khungAnh'
import { lyDoChanPilot, TIEN_ICH_LAZADA_PILOT, TIEN_ICH_TIKTOK_PILOT } from '../lib/tienIchCuaHang'
import {
    khoSqlTikTok, thongTinTikTokChoAi, soatSanPhamTikTokChoAi, tinhGiaTikTokChoAi, doiGiaTikTokQuaPilot, type NgCanhTikTok,
} from '../lib/tiktokPilot'
import {
    khoSqlLazada, taoKeHoachDangLazada, tuyChonDangLazada, thuocTinhNganhLazada, timNganhLazada, timThuongHieuLazada, quetDanhBaThuongHieuLazada,
    type NgCanhLazada,
} from '../lib/lazadaPilot'
import { CAU_XEM_TRUOC, docCauHinh as docCauHinhShopee } from '../lib/shopeePilot'
import { taoNhapDangTikTok, tuyChonDangTikTok } from '../lib/dangNhapTikTok'
import { chonSoDo, docGoiDaKhai } from '../lib/goiHangDaKhai'
import { docBaiDang, timBaiDang, lanXemAnh } from '../lib/baiDangTrenSan'

/* ═══ CÔNG CỤ HÀNG HOÁ CHO AI (29/12/2026) — ảnh / mô tả, đăng sản phẩm, giá TikTok, đẩy tồn ═══════════════════════════════
 * Shopee đăng + đổi giá đã có ở mcpShopeeTools, Lazada đổi giá ở mcpLazadaTools; ở đây là phần còn thiếu của cả ba sàn.
 * Ghi lên sàn chỉ có hai đường: cửa AI của Pilot (nháp khi Xem trước), hoặc đúng route web đang chạy (lib/goiNoiBo). */

// ─── Ngữ cảnh Pilot cho AI ──────────────────────────────────────────────────────────────

/** Người lập kế hoạch là 'ai:<nguồn>' — Pilot tách AI khỏi chủ shop / chu kỳ theo tiền tố này */
export const nguoiAi = (ctx: ToolCtx) => `ai:${String(ctx.nguon || ctx.userName || 'không rõ nguồn').slice(0, 120)}`

export const ngCanhTikTokAi = (ctx: ToolCtx): NgCanhTikTok => {
    const gia = ctx.tiktokGia || {}
    return {
        prisma: ctx.prisma, kho: gia.kho || khoSqlTikTok(ctx.prisma), nguoi: nguoiAi(ctx),
        ...(gia.taoTikTok ? { taoTikTok: gia.taoTikTok } : {}), ...(gia.doi ? { doi: gia.doi } : {}), ...(gia.bayGio ? { bayGio: gia.bayGio } : {}),
    }
}
export const ngCanhLazadaAi = (ctx: ToolCtx): NgCanhLazada => {
    const gia = ctx.lazadaGia || {}
    return {
        prisma: ctx.prisma, kho: gia.kho || khoSqlLazada(ctx.prisma), nguoi: nguoiAi(ctx),
        ...(gia.taoLazada ? { taoLazada: gia.taoLazada } : {}), ...(gia.doi ? { doi: gia.doi } : {}), ...(gia.bayGio ? { bayGio: gia.bayGio } : {}),
    }
}

/** Tool là phần của một Pilot ⇒ chỉ chạy khi cửa hàng được bật tiện ích đó: chặn trong run, và cờ tienIch để tools/list ẩn đi */
export const cuaPilot = (tienIch: string, ds: Tool[]): Tool[] => ds.map(t => ({
    ...t, tienIch,
    run: async (a: any, ctx: ToolCtx) => {
        const lyDo = await lyDoChanPilot(ctx.storeCode, tienIch)
        if (lyDo) throw new ToolError(lyDo.loi)
        return t.run(a, ctx)
    },
}))

const ngayVN = (now = Date.now()) => new Date(now + 7 * 3600_000).toISOString().slice(0, 10)
/** Khoá chống lập trùng: cùng việc + cùng nội dung trong một ngày ⇒ cùng một kế hoạch. Tiền tố 'ai:' để chu kỳ không coi là của nó. */
export const khoaViec = (viec: string, noiDung: unknown, now = Date.now()) =>
    `ai:${viec}:${crypto.createHash('sha256').update(JSON.stringify(noiDung)).digest('hex').slice(0, 24)}:${ngayVN(now)}`

export const DUONG_DUYET: Record<string, string> = {
    shopee: 'Shopee Pilot (kengi.vn/pilot-shopee → Nhật ký → Chờ duyệt)', tiktok: 'TikTok Pilot (kengi.vn/pilot-tiktok → Nhật ký → Chờ duyệt)',
    lazada: 'Lazada Pilot (kengi.vn/pilot-lazada → Nhật ký → Chờ duyệt)',
}

/** Kế hoạch vừa lập (hoặc đã có, vì trùng khoá) ⇒ câu trả lời cho AI. Khuyến mãi / đăng Lazada luôn dừng ở nháp: người duyệt.
 *  `c` = ngữ cảnh Pilot đã lập kế hoạch: đang Xem trước thì phải nói luôn là duyệt cũng chưa ghi. */
export async function traNhap(san: 'shopee' | 'lazada', c: any, plan: any, chiTiet: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (plan.status !== 'draft') {
        const tt: Record<string, string> = {
            succeeded: 'đã làm xong', cancelled: 'đã bị huỷ hôm nay — không lập lại', running: 'đang chạy', uncertain: 'KHÔNG RÕ đã lên sàn chưa — kiểm trên trang người bán', failed: 'đã thử và hỏng',
        }
        throw new ToolError(`Việc này đã lập trong hôm nay (kế hoạch ${plan.id}) và ${tt[plan.status] || `đang ở trạng thái ${plan.status}`}${plan.result?.message ? `: ${String(plan.result.message).slice(0, 300)}` : ''}.`)
    }
    const cheDo = san === 'shopee' ? (await docCauHinhShopee(c)).cheDo : (await (c as NgCanhLazada).kho.docCauHinh())?.executionMode
    return {
        nhap: true, planId: plan.id, ...chiTiet,
        thongBao: `Đã lập NHÁP, chờ chủ shop duyệt ở ${DUONG_DUYET[san]}. CHƯA có gì lên sàn — đừng báo là đã làm xong.${cheDo === 'auto' ? '' : ` ${CAU_XEM_TRUOC}`}`,
    }
}

const LAM_THAT = { type: 'boolean', description: 'false / bỏ trống = chỉ XEM TRƯỚC. true = làm thật. Luôn xem trước rồi mới làm thật.' }
const cat = (s: unknown, n: number) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t }
const kepSo = (v: unknown, d: number, min: number, max: number) => { const n = Math.floor(Number(v)); return Math.min(Math.max(Number.isFinite(n) ? n : d, min), max) }

// ─── Ảnh, mô tả, đặc điểm ───────────────────────────────────────────────────────────────

const TRAN_ANH_XEM = 6
const DUONG_TT = '/api/thong-tin-san-pham'

async function docNoiDung(ctx: ToolCtx, sku: unknown): Promise<{ p: any; d: any }> {
    const p = await timHangKho(ctx.prisma, String(sku || ''))
    return { p, d: await goiLay(ctx, 'GET', `${DUONG_TT}/${encodeURIComponent(p.id)}`) }
}

const NOI_DUNG: Tool[] = [
    {
        name: 'list_product_content',
        description: 'Hàng trong kho đang thiếu ảnh / thiếu mô tả, để bổ sung trước khi đăng sàn. Trả số mã mỗi nhóm và danh sách, hàng còn tồn nhiều đứng trước.',
        inputSchema: {
            type: 'object',
            properties: {
                loc: { type: 'string', enum: ['can-bo-sung', 'thieu-anh', 'thieu-mo-ta', 'du', 'tat-ca'], description: 'Mặc định can-bo-sung (thiếu ảnh hoặc mô tả)' },
                tu_khoa: { type: 'string', description: 'Tên / mã hàng' }, trang: { type: 'number' }, limit: { type: 'number', description: 'Mặc định 30, tối đa 60' },
            },
        },
        run: async (a, ctx) => {
            const d = await goiLay(ctx, 'GET', DUONG_TT, { query: { loc: a?.loc || 'can-bo-sung', q: a?.tu_khoa, sx: 'ton', trang: kepSo(a?.trang, 1, 1, 500), so: kepSo(a?.limit, 30, 1, 60) } })
            const ds: any[] = d?.items || []
            return {
                ...catBot(Number(d?.tong) || 0, ds.length, 'mã'), tong: d?.tong, soMaMoiNhom: d?.dem, trang: d?.trang,
                hang: ds.map(x => ({ sku: x.sku, ten: x.name, ton: x.stock, giaBanLe: x.sellingPrice, nhom: x.category || null, soAnh: x.soAnh, moTaDai: x.doDaiMoTa, soDacDiem: Array.isArray(x.dacDiem) ? x.dacDiem.length : 0 })),
                ghiChu: 'Ảnh phải là ảnh chụp hàng thật do người chụp — AI không tự tạo ảnh sản phẩm. Mô tả thì AI viết được: get_product_content → update_product_description.',
            }
        },
    },
    {
        name: 'get_product_content',
        description: 'Mô tả, đặc điểm, ảnh của MỘT mặt hàng và gợi ý còn thiếu ảnh nào. xem_anh: true ⇒ nhìn được ảnh thật (để viết mô tả đúng, chọn ảnh bìa).',
        inputSchema: {
            type: 'object',
            properties: {
                sku: { type: 'string', description: 'Mã hàng trong kho' }, xem_anh: { type: 'boolean', description: `Kèm ảnh, tối đa ${TRAN_ANH_XEM} ảnh` },
                anh_so: { type: 'array', items: { type: 'number' }, description: 'Chỉ xem các ảnh số này (theo danh sách anh)' },
            },
            required: ['sku'],
        },
        run: async (a, ctx) => {
            const { p, d } = await docNoiDung(ctx, a?.sku)
            const anh: any[] = d?.images || []
            const chu = {
                sku: d.sku, ten: d.name, nhom: d.category?.name ?? d.category ?? null, thuongHieu: d.brand?.name ?? d.brand ?? null, donVi: d.baseUnit, ton: d.stock, giaBanLe: d.sellingPrice,
                ...(d.mergedIntoId ? { luuY: 'Mã này đã gộp vào mã khác — sửa mã đích' } : {}),
                moTa: d.description || null, dacDiem: d.dacDiem || [], anh: anh.map((x, i) => ({ so: i + 1, id: x.id, anhBia: !!x.isPrimary })),
                goiYAnh: d.goiYAnh ? { muc: d.goiYAnh.muc, nenCo: d.goiYAnh.nenCo, canThem: d.goiYAnh.canThem, canChup: (d.goiYAnh.anh || []).map((x: any) => x.ten).slice(0, 9) } : null,
            }
            if (a?.xem_anh !== true || !anh.length) return chu
            const so = Array.isArray(a?.anh_so) && a.anh_so.length ? a.anh_so.map((x: any) => Number(x)).filter((n: number) => n >= 1 && n <= anh.length) : anh.map((_, i) => i + 1)
            const ra: { nhan: string; mime: string; b64: string }[] = [], hong: string[] = []
            for (const n of so.slice(0, TRAN_ANH_XEM)) {
                try {
                    const x = await thuNhoAnh(await taiAnhVe(String(anh[n - 1].url)), 800)
                    ra.push({ nhan: `Ảnh ${n}${anh[n - 1].isPrimary ? ' (ảnh bìa)' : ''}`, mime: x.mime, b64: x.b64 })
                } catch (e: any) { hong.push(`ảnh ${n}: ${String(e?.message || e).slice(0, 100)}`) }
            }
            return new NoiDungCoAnh({ ...chu, ...(hong.length ? { anhKhongXemDuoc: hong } : {}), ...(so.length > TRAN_ANH_XEM ? { conAnhChuaXem: so.slice(TRAN_ANH_XEM) } : {}), idTrongKho: p.id }, ra)
        },
    },
    {
        name: 'get_live_listing',
        description: 'Bài đăng ĐANG HIỆN trên một gian Shopee / TikTok, đọc thẳng từ sàn: tên, mô tả, thuộc tính, phân loại, giá, ảnh — đúng thứ khách nhìn thấy. Khách kêu hàng khác mô tả / khác mẫu thì so với bài này; mô tả trong Kengi (get_product_content) có thể khác.',
        inputSchema: {
            type: 'object',
            properties: {
                kenh: { type: 'string', description: 'Tên hoặc id của gian Shopee / TikTok' }, sku: { type: 'string', description: 'Mã hàng (trên sàn hoặc trong kho), hoặc mã bài đăng' },
                xem_anh: { type: 'boolean', description: `Kèm ảnh của bài, ${TRAN_ANH_XEM} ảnh một lần, và link từng ảnh (dùng làm bằng chứng khiếu nại được)` },
                tu_anh: { type: 'number', description: 'Xem từ ảnh thứ mấy — bài nhiều ảnh hơn một lần xem' },
            },
            required: ['kenh', 'sku'],
        },
        run: async (a, ctx) => {
            const k = await chonKenh(ctx.prisma, a?.kenh, { san: ['shopee', 'tiktok'], viec: 'đọc bài đăng' }), q = String(a?.sku ?? '').trim()
            if (!q) throw new ToolError('Thiếu sku')
            const tim = await timBaiDang(ctx.prisma, k.id, q), gian = `${k.name} (${tenSan(k.platform)})`
            // Bài mới đăng chưa có trong danh mục đã đồng bộ, nhưng có mã bài thì vẫn hỏi thẳng sàn được
            const ma = tim[0]?.ma ?? (/^\d{6,}$/.test(q) ? q : null)
            if (!ma) { const cu = await cauDanhMucCu(ctx.prisma, [k]); throw new ToolError(`Không thấy bài đăng nào của "${q}" trên gian ${gian}.${cu ? ` ${cu}` : ''} Có mã bài đăng thì truyền thẳng vào sku`) }
            const b = await docBaiDang(ctx.prisma, k, ma)
            const chu = {
                gian, maBaiDang: ma, ten: b.ten, trangThai: b.trangThai, giaDangBan: b.gia, moTa: cat(b.moTa, 8000) || null, thuocTinh: b.thuocTinh, ...(b.phanLoai.length ? { phanLoai: b.phanLoai.slice(0, 60) } : {}), soAnh: b.anh.length,
                ...(tim.length > 1 ? { baiKhacCungMa: tim.slice(1).map(t => ({ maBaiDang: t.ma, ten: t.ten, sku: t.sku })) } : {}),
                luuY: 'Bài đang hiện LÚC NÀY — shop có thể đã sửa sau khi khách mua.',
            }
            if (a?.xem_anh !== true || !b.anh.length) return chu
            const lan = lanXemAnh(b.anh, a?.tu_anh, TRAN_ANH_XEM), ra: { nhan: string; mime: string; b64: string }[] = [], hong: string[] = []
            for (const l of lan) {
                try { const x = await thuNhoAnh(await taiAnhVe(l.url), 800); ra.push({ nhan: `Ảnh ${l.anh} của bài đăng`, mime: x.mime, b64: x.b64 }) } catch (e: any) { hong.push(`ảnh ${l.anh}: ${String(e?.message || e).slice(0, 100)}`) }
            }
            return new NoiDungCoAnh({ ...chu, linkAnh: [...lan], ...(lan.con ? { conAnh: lan.con } : {}), ...(hong.length ? { anhKhongXemDuoc: hong } : {}) }, ra)
        },
    },
    {
        name: 'update_product_description',
        description: 'Ghi mô tả mặt hàng vào Kengi (dùng cho lần đăng sàn sau; KHÔNG sửa sản phẩm đã đăng trên sàn). Chỉ viết thông tin có thật: từ tên, đặc điểm, ảnh, mô tả cũ — không bịa thông số, xuất xứ, bảo hành. Hàng đã có mô tả thì phải ghi_de: true; kết quả trả lại mô tả cũ.',
        write: true,
        inputSchema: {
            type: 'object',
            properties: { sku: { type: 'string' }, mo_ta: { type: 'string', description: 'Chữ thường, xuống dòng bình thường. Shopee nhận tối đa 3.000 ký tự, TikTok / Lazada 10.000.' }, ghi_de: { type: 'boolean', description: 'true = thay mô tả đang có' } },
            required: ['sku', 'mo_ta'],
        },
        run: async (a, ctx) => {
            const { p, d } = await docNoiDung(ctx, a?.sku)
            const cu = String(d.description || '').trim(), moi = String(a?.mo_ta || '').replace(/\r\n?/g, '\n').trim()
            if (moi.length < 30) throw new ToolError(`Mô tả ${moi.length} ký tự — quá ngắn để khách hiểu món hàng`)
            if (moi.length > 10_000) throw new ToolError(`Mô tả ${moi.length} ký tự — tối đa 10.000`)
            if (cu === moi) return { daGhi: false, sku: p.sku, ghiChu: 'Mô tả đang có đã đúng như vậy.' }
            if (cu && a?.ghi_de !== true) throw new ToolError(`${p.sku} đã có mô tả ${cu.length} ký tự — truyền ghi_de: true nếu muốn thay. Đang có: ${cat(cu, 600)}`)
            await goiLay(ctx, 'PUT', `${DUONG_TT}/${encodeURIComponent(p.id)}/mo-ta`, { body: { description: moi } })
            return { daGhi: true, sku: p.sku, soKyTu: moi.length, ...(moi.length > 3000 ? { luuY: 'Dài hơn 3.000 ký tự — Shopee sẽ không nhận nguyên văn' } : {}), ...(cu ? { moTaCu: cu } : {}) }
        },
    },
    {
        name: 'extract_product_features',
        description: 'Rút đặc điểm (chất liệu, công suất, kích thước…) từ tên + mô tả bằng AI của Kengi và lưu vào mặt hàng. Bản người đã duyệt thì không bị đè trừ khi ghi_de: true.',
        write: true,
        inputSchema: { type: 'object', properties: { sku: { type: 'string' }, ghi_de: { type: 'boolean' } }, required: ['sku'] },
        run: async (a, ctx) => {
            const p = await timHangKho(ctx.prisma, String(a?.sku || ''))
            const d = await goiLay(ctx, 'POST', `${DUONG_TT}/${encodeURIComponent(p.id)}/dac-diem/ai`, { body: { ghiDe: a?.ghi_de === true }, hanMs: 90_000 })
            return { sku: p.sku, ketQua: d }
        },
    },
    {
        name: 'set_cover_photo',
        description: 'Chọn ảnh bìa cho mặt hàng trong Kengi (xem ảnh trước bằng get_product_content xem_anh: true). Ảnh bìa nên thấy rõ cả món hàng, nền gọn, không chữ.',
        write: true,
        inputSchema: { type: 'object', properties: { sku: { type: 'string' }, anh: { type: 'string', description: 'Số thứ tự hoặc id ảnh trong danh sách anh' } }, required: ['sku', 'anh'] },
        run: async (a, ctx) => {
            const { p, d } = await docNoiDung(ctx, a?.sku)
            const ds: any[] = d?.images || [], q = String(a?.anh ?? '').trim()
            const x = ds.find(i => String(i.id) === q) || (/^\d{1,2}$/.test(q) ? ds[Number(q) - 1] : null)
            if (!x) throw new ToolError(`${p.sku} không có ảnh "${q}" — có ${ds.length} ảnh, xem get_product_content`)
            if (x.isPrimary) return { daDoi: false, sku: p.sku, ghiChu: 'Ảnh này đang là ảnh bìa.' }
            await goiLay(ctx, 'PUT', `${DUONG_TT}/${encodeURIComponent(p.id)}/anh/${encodeURIComponent(x.id)}/dai-dien`)
            return { daDoi: true, sku: p.sku, anhBia: ds.indexOf(x) + 1, anhBiaCu: ds.findIndex(i => i.isPrimary) + 1 || null }
        },
    },
    {
        name: 'listing_candidates',
        description: 'Hàng còn trong kho mà CHƯA có trên một gian (Shopee / TikTok / Lazada): giá vốn, tồn bán được, số ảnh, còn thiếu gì để đăng. Dùng chọn hàng để đăng.',
        inputSchema: {
            type: 'object',
            properties: {
                kenh: { type: 'string', description: 'Tên / id gian' }, tu_khoa: { type: 'string' }, nhom_hang: { type: 'string' },
                chi_du_dieu_kien: { type: 'boolean', description: 'true = chỉ mã đủ giá vốn, ảnh, mô tả, tồn' }, limit: { type: 'number', description: 'Mặc định 20, tối đa 60' },
            },
        },
        run: async (a, ctx) => {
            const k = await chonKenh(ctx.prisma, a?.kenh, { san: ['shopee', 'tiktok', 'lazada'], viec: 'đăng hàng' })
            const cu = await cauDanhMucCu(ctx.prisma, [k]) // danh mục cũ ⇒ hàng đã đăng hiện thành «chưa có trên gian»
            const r = await timUngVien(ctx.prisma, k.id, { query: a?.tu_khoa, nhomHang: a?.nhom_hang, chiDuDieuKien: a?.chi_du_dieu_kien === true, lim: kepSo(a?.limit, 20, 1, 60) })
            return {
                gian: `${k.name} (${tenSan(k.platform)})`, ...(cu ? { canhBao: cu } : {}), soMaDaCoTrenGian: r.soListingDaCo, ...(r.chamTran ? { chuY: `Mới quét ${r.soQuet} mã trong kho — lọc theo tu_khoa / nhom_hang để tìm phần còn lại.` } : {}),
                ungVien: r.ungVien.map((u: any) => ({ sku: u.sku, ten: u.ten, nhom: u.nhomHang || null, giaVon: u.giaVon, giaBanLe: u.giaBanLe, tonBanDuoc: u.tonBanDuoc, soAnh: u.soAnh, moTaDai: u.doDaiMoTa, thieu: u.thieu })),
                buocTiep: `${{ shopee: 'shopee_suggest_price → shopee_category_suggest → shopee_create_listing', tiktok: 'tiktok_listing_options → tiktok_create_draft_listing', lazada: 'lazada_listing_options → lazada_create_listing' }[k.platform]}. Đăng cần cân nặng gói: get_package_size.`,
            }
        },
    },
    {
        name: 'get_package_size',
        description: 'Cân nặng + kích thước gói của MỘT mã, đọc từ số shop đã khai trên các gian Shopee / TikTok đang bán mã đó — dùng khi đăng mã sang gian khác. Kengi không lưu số đo này; không gian nào khai thì phải nhờ người cân đo, KHÔNG ước lượng. Chỉ đọc.',
        inputSchema: { type: 'object', properties: { sku: { type: 'string', description: 'Mã hàng trong kho' } }, required: ['sku'] },
        run: async (a, ctx) => {
            const p = await timHangKho(ctx.prisma, String(a?.sku || ''))
            const { khai, khongDoc } = await docGoiDaKhai(ctx.prisma, p), { soDo, lech } = chonSoDo(khai)
            const thieuCanh = !!soDo && !(soDo.dai_cm && soDo.rong_cm && soDo.cao_cm)
            return {
                sku: p.sku, ten: p.name, soDo, daKhai: khai, ...(khongDoc.length ? { khongDocDuoc: khongDoc } : {}),
                ketLuan: soDo ? `Dùng số này khi đăng (shop đã khai trên sàn, không phải máy đo)${thieuCanh ? '. Chưa gian nào khai kích thước — nhờ người đo nếu ngành đòi' : ''}.`
                    : lech ? 'Các gian khai cân nặng lệch nhau — hỏi người số nào đúng, đừng tự chọn.'
                        : khai.length ? 'Chỉ có số khai cho gói nhiều đơn vị hoặc sản phẩm có phân loại (xem luuY) — hỏi người trước khi dùng cho mã này.'
                            : `${khongDoc.length ? 'Chưa đọc được số đo từ gian nào' : 'Chưa gian Shopee / TikTok nào khai số đo của mã này'} — nhờ người cân gói hàng (gram) và đo dài × rộng × cao (cm), không ước lượng.`,
            }
        },
    },
]

// ─── Lazada: đăng sản phẩm ───────────────────────────────────────────────────────────────

const LAZADA: Tool[] = cuaPilot(TIEN_ICH_LAZADA_PILOT, [
    {
        name: 'lazada_listing_options',
        description: 'Chuẩn bị đăng một mã lên Lazada: ngành gợi ý, thuộc tính của ngành (truyền category_id), giá sàn / đề xuất theo phí ngành, tồn, ảnh, thương hiệu, điều gì đang chặn. Truyền thuong_hieu để tìm mã thương hiệu. Chỉ đọc.',
        inputSchema: {
            type: 'object',
            properties: {
                sku: { type: 'string', description: 'Mã hàng trong kho' }, tu_khoa: { type: 'string', description: 'Từ khoá tìm ngành (bỏ trống = theo tên hàng)' },
                category_id: { type: 'string', description: 'Ngành đã chọn ⇒ trả thuộc tính của ngành đó' }, thuong_hieu: { type: 'string', description: 'Tìm thương hiệu theo tên' },
            },
        },
        run: async (a, ctx) => {
            const c = ngCanhLazadaAi(ctx)
            if (!a?.sku && !a?.tu_khoa && !a?.category_id && !a?.thuong_hieu) throw new ToolError('Truyền sku (hoặc tu_khoa / category_id / thuong_hieu)')
            const ra: Record<string, unknown> = {}
            if (a?.sku) {
                const r = await tuyChonDangLazada(c, { sku: String(a.sku), keyword: a?.tu_khoa })
                const { images, description, imageGuide, ...con } = r
                Object.assign(ra, con, { soAnh: Array.isArray(images) ? images.length : 0, moTa: cat(description, 500), moTaDai: String(description || '').length })
            } else if (a?.tu_khoa) Object.assign(ra, await timNganhLazada(c, { keyword: String(a.tu_khoa) }))
            if (a?.category_id) ra.thuocTinhNganh = await thuocTinhNganhLazada(c, { categoryId: String(a.category_id) })
            if (a?.thuong_hieu) ra.thuongHieu = await timThuongHieuLazada(c, { keyword: String(a.thuong_hieu) })
            return ra
        },
    },
    {
        name: 'lazada_scan_brands',
        description: 'Chép danh bạ thương hiệu Lazada về Kengi — cần xong một lần trước khi đăng hàng (Lazada không cho tìm thương hiệu theo tên). Mỗi lần gọi chạy khoảng 20 giây; gọi lại tới khi xong: true. Chỉ đọc Lazada, không đổi gì trên gian.',
        write: true,
        inputSchema: { type: 'object', properties: {} },
        run: async (_a, ctx) => {
            const r = await quetDanhBaThuongHieuLazada(ngCanhLazadaAi(ctx))
            return {
                xong: r.done, daQuetPct: r.percent, soThuongHieu: r.count, ...(r.total ? { tongTrenLazada: r.total } : {}), ...(r.error ? { loi: r.error } : {}),
                ...(r.done ? {} : { buocTiep: r.error ? 'Đợi vài phút rồi gọi lại, máy quét tiếp từ chỗ dừng.' : 'Gọi lại để quét tiếp.' }),
            }
        },
    },
    {
        name: 'lazada_create_listing',
        description: 'Lập NHÁP đăng một mã lên Lazada (chủ shop duyệt ở Lazada Pilot mới lên sàn). Giá do Pilot tính từ giá vốn + phí ngành. Cân nặng, kích thước gói phải là số đo thật; thuộc tính không biết chắc thì hỏi người, không đoán.',
        write: true,
        inputSchema: {
            type: 'object',
            properties: {
                sku: { type: 'string' }, category_id: { type: 'string', description: 'Ngành lá, từ lazada_listing_options' },
                can_nang_gram: { type: 'number' }, dai_cm: { type: 'number' }, rong_cm: { type: 'number' }, cao_cm: { type: 'number' },
                thuoc_tinh: { type: 'array', description: 'Thuộc tính ngành', items: { type: 'object', properties: { name: { type: 'string' }, value: { type: 'string' } }, required: ['name', 'value'] } },
                ten: { type: 'string', description: 'Tên đăng (≤ 255). Bỏ trống = tên trong kho' }, mo_ta: { type: 'string', description: 'Bỏ trống = mô tả trong kho' },
                brand_id: { type: 'string', description: 'Bỏ trống = No Brand' }, ten_thuong_hieu: { type: 'string' }, ly_do: { type: 'string' },
            },
            required: ['sku', 'category_id', 'can_nang_gram', 'dai_cm', 'rong_cm', 'cao_cm'],
        },
        run: async (a, ctx) => {
            const b = {
                sku: String(a?.sku || ''), categoryId: String(a?.category_id || ''), weightGram: a?.can_nang_gram, lengthCm: a?.dai_cm, widthCm: a?.rong_cm, heightCm: a?.cao_cm,
                attributes: Array.isArray(a?.thuoc_tinh) ? a.thuoc_tinh : [], ...(a?.ten ? { title: String(a.ten) } : {}), ...(a?.mo_ta ? { description: String(a.mo_ta) } : {}),
                ...(a?.brand_id ? { brandId: String(a.brand_id), brandName: a?.ten_thuong_hieu ? String(a.ten_thuong_hieu) : undefined } : {}),
            }
            const c = ngCanhLazadaAi(ctx)
            let plan: any
            try {
                plan = await taoKeHoachDangLazada(c, { ...b, reason: a?.ly_do, idempotencyKey: khoaViec('listing', b) })
            } catch (e: any) {
                // câu của trang Pilot bảo bấm nút — AI thì gọi công cụ
                if (e instanceof ToolError && /Quét danh bạ thương hiệu/.test(e.message)) throw new ToolError('Chưa có danh bạ thương hiệu Lazada nên chưa chọn được «No Brand» — gọi lazada_scan_brands tới khi xong, rồi gọi lại.')
                throw e
            }
            const d = plan.data || {}
            return traNhap('lazada', c, plan, {
                sku: d.sku, ten: d.name, gia: d.price, giaSan: d.economics?.floor, loiNhuan: d.economics?.profit, tonKhai: d.stock, nganh: d.category?.path, soAnh: d.images?.length,
                ...(d.feeWarning ? { canhBaoPhi: d.feeWarning } : {}), ...(d.warnings?.length ? { canhBao: d.warnings } : {}),
            })
        },
    },
])

// ─── TikTok: giá + đăng bản nháp ─────────────────────────────────────────────────────────

const CHI_MA_TIKTOK = { item_id: { type: 'string', description: 'Mã sản phẩm TikTok — từ tiktok_review_products' }, sku: { type: 'string', description: 'SKU, thay cho item_id' } } as const

const TIKTOK: Tool[] = cuaPilot(TIEN_ICH_TIKTOK_PILOT, [
    {
        name: 'tiktok_shop_info',
        description: 'GỌI ĐẦU TIÊN khi quản giá gian TikTok: chế độ Pilot (Xem trước = chỉ lập nháp / Tự động = ghi thật), chính sách giá, phí sàn đo từ đơn, lịch chạy, số nháp chờ duyệt, lượt ghi còn lại hôm nay.',
        inputSchema: { type: 'object', properties: {} },
        run: async (_a, ctx) => thongTinTikTokChoAi(ngCanhTikTokAi(ctx)),
    },
    {
        name: 'tiktok_review_products',
        description: 'SOÁT GIÁ sản phẩm trên gian TikTok: giá vs giá vốn → lãi, biên, giá sàn, giá đề xuất; cờ dưới giá sàn / dưới mục tiêu / bán chậm / hết hàng / thiếu giá vốn / đang để yên. Chỉ đọc.',
        inputSchema: {
            type: 'object',
            properties: {
                chi_van_de: { type: 'boolean', description: 'Mặc định true: chỉ sản phẩm đang bán có vấn đề' }, tu_khoa: { type: 'string' }, limit: { type: 'number', description: 'Mặc định 30, tối đa 100' },
            },
        },
        run: async (a, ctx) => soatSanPhamTikTokChoAi(ngCanhTikTokAi(ctx), a),
    },
    {
        name: 'tiktok_suggest_price',
        description: 'TÍNH GIÁ một sản phẩm TikTok (đọc giá đang đặt trên sàn): giá sàn, hoà vốn, đề xuất, khuyến mãi đang chạy. gia_thu ⇒ lãi ở giá đó và tiktok_update_price có nhận không. Chỉ đọc.',
        inputSchema: { type: 'object', properties: { ...CHI_MA_TIKTOK, gia_thu: { type: 'number', description: 'Giá muốn thử (VND)' } } },
        run: async (a, ctx) => tinhGiaTikTokChoAi(ngCanhTikTokAi(ctx), a),
    },
    {
        name: 'tiktok_update_price',
        description: 'ĐỔI GIÁ một sản phẩm TikTok qua TikTok Pilot. Pilot Xem trước ⇒ chỉ lập NHÁP cho chủ shop duyệt; Tự động ⇒ ghi thật. Từ chối khi: dưới giá sàn, thiếu giá vốn, chưa biết phí, đang khuyến mãi, vượt biên độ mỗi lần, vừa đổi trong 24 giờ, chủ shop vừa sửa tay / vừa huỷ, đang có nháp. Riêng mã đang bán DƯỚI giá sàn thì nâng thẳng lên đúng giá sàn được, không phải chia bước.',
        write: true,
        inputSchema: { type: 'object', properties: { ...CHI_MA_TIKTOK, gia_moi: { type: 'number', description: 'Giá mới (VND)' }, ly_do: { type: 'string', description: 'Lý do, cho chủ shop đọc' } }, required: ['gia_moi'] },
        run: async (a, ctx) => doiGiaTikTokQuaPilot(ngCanhTikTokAi(ctx), a),
    },
    {
        name: 'tiktok_listing_options',
        description: 'Chuẩn bị đăng một mã lên TikTok: ngành TikTok gợi ý, thuộc tính (bắt buộc đứng đầu), giấy tờ ngành đòi, giá sàn / đề xuất theo phí ngành, còn thiếu gì. Chỉ đọc.',
        inputSchema: {
            type: 'object',
            properties: { sku: { type: 'string', description: 'Mã hàng trong kho' }, ten: { type: 'string', description: 'Tên định đăng (25–255 ký tự) — TikTok gợi ý ngành theo tên' }, category_id: { type: 'string', description: 'Ngành đã chọn, thay cho gợi ý' } },
            required: ['sku'],
        },
        run: async (a, ctx) => tuyChonDangTikTok(ngCanhTikTokAi(ctx), a),
    },
    {
        name: 'tiktok_create_draft_listing',
        description: 'Tạo BẢN NHÁP sản phẩm trên TikTok Seller Center từ hàng trong kho (tên, mô tả, ảnh, giá, tồn). Khách CHƯA thấy: người mở Seller Center soát rồi bấm Đăng. Mặc định chỉ xem trước. Thông số phải thật; thuộc tính bắt buộc không biết chắc thì de_nguoi_dien: true.',
        write: true,
        inputSchema: {
            type: 'object',
            properties: {
                sku: { type: 'string' }, category_id: { type: 'string', description: 'Ngành lá, từ tiktok_listing_options' }, can_nang_gram: { type: 'number', description: 'Cân nặng gói hàng, đo thật' },
                dai_cm: { type: 'number' }, rong_cm: { type: 'number' }, cao_cm: { type: 'number' },
                ten: { type: 'string', description: '25–255 ký tự. Bỏ trống = tên trong kho' }, mo_ta: { type: 'string', description: 'Bỏ trống = mô tả trong kho' },
                gia: { type: 'number', description: 'Bỏ trống = giá đề xuất. Dưới giá sàn thì từ chối' }, so_luong_dang: { type: 'number', description: 'Bỏ trống = cả tồn bán được' },
                thuoc_tinh: {
                    type: 'array', description: 'Thuộc tính ngành: id (hoặc ten) + gia_tri lấy trong danh sách của tiktok_listing_options',
                    items: { type: 'object', properties: { id: { type: 'string' }, ten: { type: 'string' }, gia_tri: { type: 'array', items: { type: 'string' } } }, required: ['gia_tri'] },
                },
                de_nguoi_dien: { type: 'boolean', description: 'true = chấp nhận để trống thuộc tính bắt buộc cho người điền trên Seller Center' }, lam_that: LAM_THAT,
            },
            required: ['sku', 'category_id', 'can_nang_gram'],
        },
        run: async (a, ctx) => taoNhapDangTikTok(ngCanhTikTokAi(ctx), a, { lamThat: a?.lam_that === true, ...(ctx.tiktokGia?.anhBia ? { anhBia: ctx.tiktokGia.anhBia } : {}), ...(ctx.tiktokGia?.taiAnh ? { taiAnh: ctx.tiktokGia.taiAnh } : {}) }),
    },
])

// ─── Đẩy tồn ──────────────────────────────────────────────────────────────────────────

const TRAN_SKU_TON = 200, TRAN_BANG_TON = 60

const TON: Tool[] = [{
    name: 'push_channel_stock',
    description: 'Đẩy tồn kho Kengi lên một gian Shopee / TikTok / Lazada (cả gian, hoặc chỉ các SKU truyền vào). Mặc định chỉ xem trước: mã nào sẽ đổi từ mấy sang mấy. Số đẩy đã trừ sẵn hàng khách đặt mà kho chưa trừ (đơn chờ xác nhận, đơn vừa xác nhận). Mã sổ âm thì để nguyên số trên sàn. Sổ kho sai nhiều thì máy không đẩy, trả về mặt hàng cần kiểm. Nhiều mã cùng về 0 thì máy chặn — chỉ người mới xác nhận được, trên web.',
    write: true,
    nguyHiem: true,
    inputSchema: {
        type: 'object',
        properties: { kenh: { type: 'string', description: 'Tên / id gian' }, sku: { type: 'array', items: { type: 'string' }, description: `Chỉ các SKU này, tối đa ${TRAN_SKU_TON}. Bỏ trống = cả gian.` },
            da_kiem_kho: { type: 'boolean', description: 'true = chủ shop vừa nói tồn trong Kengi của đúng các sku này đã kiểm, đã đúng. Chỉ cần khi máy báo sổ kho chưa tin được. Đừng tự đặt.' }, lam_that: LAM_THAT },
    },
    run: async (a, ctx) => {
        const k = await chonKenh(ctx.prisma, a?.kenh, { san: ['shopee', 'tiktok', 'lazada'], viec: 'đẩy tồn' })
        const that = a?.lam_that === true, body: Record<string, unknown> = { dryRun: !that, truDonChuaTruKho: true, giuMaAm: true }
        let khongCo: string[] = []
        if (a?.sku !== undefined && a?.sku !== null && String(a.sku).length) {
            const ma = dsMa(a.sku, TRAN_SKU_TON, 'sku')
            const ds: any[] = await ctx.prisma.onlineProduct.findMany({ where: { channelId: k.id, OR: ma.map(s => ({ sku: { equals: s, mode: 'insensitive' } })) }, select: { id: true, sku: true } })
            const co = new Set(ds.map(x => String(x.sku || '').toLowerCase()))
            khongCo = ma.filter(m => !co.has(m.toLowerCase()))
            if (!ds.length) throw new ToolError(`Không SKU nào trong danh sách có trên gian «${k.name}» — nếu vừa đăng ngoài Kengi thì gọi sync_channel_orders trước`)
            body.onlineProductIds = ds.map(x => x.id)
        } else if (a?.da_kiem_kho === true) throw new ToolError('da_kiem_kho phải đi kèm sku: đúng các mã chủ shop vừa kiểm')
        const so = a?.da_kiem_kho === true ? null : await soKhoChuaTin(ctx.prisma)
        const chanSo = so && `SỔ KHO CHƯA TIN ĐƯỢC: ${so.cau}. Đẩy lúc này thì hàng đang bán tụt về 0 hoặc còn vài cái. Nhờ chủ shop nhập hàng / kiểm kho trong Kengi trước; mã nào vừa kiểm xong thì gọi lại với đúng sku đó và da_kiem_kho: true.`
        if (chanSo && that) throw new ToolError(chanSo)
        // Cả gian mà sổ sai thì khỏi đọc sàn (nửa phút, vô ích): trả ngay thứ dùng được là danh sách cần kiểm
        if (so && !body.onlineProductIds) {
            return { cheDo: 'CHƯA ĐẨY ĐƯỢC — chưa đổi gì.', gian: `${k.name} (${tenSan(k.platform)})`, ...(matKetNoi(k) ? { canhBao: 'Gian này còn đang mất kết nối với sàn — chủ shop phải kết nối lại ở Đơn hàng online → Kênh bán hàng thì mới đẩy được.' } : {}), biChan: chanSo, ...catBot(so.canKiem.length, Math.min(so.canKiem.length, TRAN_BANG_TON), 'mặt hàng cần kiểm (âm nhiều nhất đứng đầu)'), canKiem: so.canKiem.slice(0, TRAN_BANG_TON) }
        }
        const kq = await goiNoiBo(ctx, 'POST', `/api/online-orders/channels/${encodeURIComponent(k.id)}/push-stock`, { body, hanMs: HAN_CONG_CU_MS })
        const gian = `${k.name} (${tenSan(k.platform)})`, thieu = khongCo.length ? { skuKhongCoTrenGian: khongCo } : {}
        if (!kq.ok) {
            const vd = kq.body?.data?.viDuVeKhong
            throw new ToolError(`${cauLoi(kq)}${Array.isArray(vd) && vd.length ? ` — ví dụ: ${vd.slice(0, 8).map((x: any) => `${x.sku} ${x.tonDangTrenSan}→0`).join(', ')}` : ''}${kq.status === 409 ? '. Báo người kiểm tồn rồi tự xác nhận ở Kênh bán hàng → Đẩy tồn; AI không vượt chặn này được.' : ''}`)
        }
        const d = kq.body?.data || {}
        const giuAm = d.giuVeAm ? { deNguyenVeSoAm: { ...d.giuVeAm, ghiChu: 'Đang bán mà sổ kho Kengi âm: máy để nguyên số trên sàn, không kéo về 0. Nhờ người đếm rồi kiểm kho trong Kengi (hết thật thì ghi 0), xong gọi lại.' } } : {}
        if (!that) {
            // `bang` của lõi cắt 300 dòng; soMaSeDay đếm đủ
            const seDoi: any[] = (Array.isArray(d.bang) ? d.bang : []).filter((x: any) => !x?.boQua), doi = seDoi.slice(0, TRAN_BANG_TON)
            const biChan = [chanSo, d.cauDao].filter(Boolean).join(' | ')
            return {
                cheDo: biChan ? 'XEM TRƯỚC — chưa đẩy gì, và lượt này ĐANG BỊ CHẶN (xem biChan).' : 'XEM TRƯỚC — chưa đẩy gì. Đúng rồi thì gọi lại với lam_that: true.',
                gian, soMaSeDay: d.seDay, soMaDungTonRoi: d.dungTonRoi, soMaVeKhong: d.veKhong, ...(biChan ? { biChan } : {}), ...giuAm, ...thieu,
                ...(d.chuaNoiKho ? { chuaNoiHangTrongKho: { ...d.chuaNoiKho, ghiChu: 'Không biết là mặt hàng nào trong kho nên không đẩy — chủ shop nối ở Sản Phẩm Trên Sàn → Liên kết kho hàng' } } : {}),
                ...(d.boQuaViKhongCoOKhoMe ? { khongCoOKhoMe: { so: d.boQuaViKhongCoOKhoMe, viDu: d.viDuBoQua } } : {}),
                ...catBot(Number(d.seDay) || 0, doi.length, 'mã sẽ đổi'),
                doi: doi.map((x: any) => ({
                    sku: x.sku, ten: x.tenSan, dangTrenSan: x.tonDangTrenSan, seThanh: x.seDay, ...(x.tonAm < 0 ? { tonKengi: x.tonAm } : {}),
                    ...(x.tonSo !== undefined ? { tonKengi: x.tonSo, khachDatChuaTruKho: x.donTreo } : {}), ...(x.heSo ? { quyDoi: x.heSo } : {}),
                })),
                ...(d.phanLoai?.boQua ? { phanLoaiBoQua: { so: d.phanLoai.boQua, viDu: d.phanLoai.viDuBoQua } } : {}), ...(d.docSan?.length ? { docSan: d.docSan } : {}),
            }
        }
        const daDay: any[] = Array.isArray(d.daDay) ? d.daDay : []
        return {
            gian, soMaDaDay: d.pushed, soMaDungTonRoi: d.dungTonRoi, soMaBoQua: Math.max(0, (Number(d.skipped) || 0) - (Number(d.dungTonRoi) || 0)), hong: d.failed, veKhong: d.veKhong, ...giuAm, ...thieu,
            ...(d.errors?.length ? { loi: d.errors.slice(0, 20) } : {}), ...(d.chuaNoiKho ? { chuaNoiHangTrongKho: d.chuaNoiKho } : {}),
            ...(d.phanLoai?.boQua ? { phanLoaiBoQua: { so: d.phanLoai.boQua, viDu: d.phanLoai.viDuBoQua } } : {}),
            ...catBot(Number(d.pushed) || 0, Math.min(daDay.length, TRAN_BANG_TON), 'mã vừa đẩy'), daDay: daDay.slice(0, TRAN_BANG_TON),
        }
    },
}]

export const BAN_HANG_HANG_TOOLS: Tool[] = [...NOI_DUNG, ...TIKTOK, ...LAZADA, ...TON]
