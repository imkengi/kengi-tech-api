import type { Tool, ToolCtx } from '../lib/mcpTypes'
import { NoiDungCoAnh, ToolError } from '../lib/mcpTypes'
import { goiLay, HAN_CONG_CU_MS } from '../lib/goiNoiBo'
import { catBot, cauSoCu, chonKenh, dsKenh, gioChu, goTienTo, tenSan, thuNhoAnh } from '../lib/banHangAi'
import { KET_CUC_VU_TRA, ketCucVuTra, type KetCucVuTra } from '../lib/ketCucVuTra'
import { dichLyDoTraHang, khachKeuMay, laLoiKyThuat } from '../lib/lyDoTraHang'
import { lanNhanCuoi } from '../lib/nhanHangHoan'
import { canGuiHangLai, ketQuaKhieuNai, maVanDonTra, moTaKhieuNai } from '../lib/viecVuTra'
import { TRAN_KHUNG_MOT_LAN, catKhungHinh, type NguonVideo } from '../lib/khungHinhVideo'
import { taiAnhVe } from '../lib/khungAnh'
import { extractTrackingCandidates, videoCuaCuaHang } from './driveVideos'
import { getShopeeServiceForChannel, getTikTokServiceForChannel, withTokenRefresh } from './chat'

/* ═══ CÔNG CỤ TRẢ HÀNG + KHIẾU NẠI CHO AI (28/12/2026) ═════════════════════════════════════════════════════════════════════
 * Khiếu nại là lời khẳng định của shop với sàn về một người mua: bằng chứng phải là khung hình của ĐÚNG đơn đó ⇒ video được soát
 * theo mã trong tên tệp (mã vận đơn đi / về, mã đơn) trước khi dùng. Không khớp thì từ chối, không có đường vòng.
 *
 * CỐ Ý KHÔNG CÓ: chấp nhận trả hàng (route /process cộng hàng vào kho bán được khi hàng chưa về; không khiếu nại thì tới hạn sàn
 * tự hoàn tiền, shop không mất gì khi để yên), nhận hàng hoàn vào kho (chỉ trạm quay video mới được ghi — luật chủ shop). */

const LAM_THAT = { type: 'boolean', description: 'false / bỏ trống = chỉ XEM TRƯỚC, không gửi gì cho sàn. true = gửi thật. Luôn xem trước rồi mới gửi.' }

/** Vụ vừa tạo: sàn trả danh sách lý do RỖNG, không phải lỗi (gặp thật 29/12/2026) */
const SAN_CHUA_MO = 'Sàn CHƯA cho khiếu nại vụ này: chưa đưa ra lý do nào để chọn. Gọi lại get_return sau vài giờ, đừng tự đoán lý do.'
const sanCuaPhieu = (code: string) => code.startsWith('RTN-TT-') ? 'tiktok' : code.startsWith('RTN-SH-') ? 'shopee' : 'khac'
const maVuSan = (code: string) => code.replace(/^RTN-(TT|SH)-/, '')

const DA_CHOT: Partial<Record<KetCucVuTra, string>> = {
    khieu_nai_thang: 'Khiếu nại đã thắng — không phải làm gì thêm.',
    khieu_nai_thua: 'Khiếu nại đã bị bác, sàn xử hoàn tiền cho khách. Không gửi lại được, đừng gọi lại để chờ: báo chủ shop kết quả.',
    chap_nhan_hoan: 'Sàn đã chốt hoàn tiền cho khách, không khiếu nại được nữa. Đừng gọi lại để chờ.',
    khach_huy: 'Vụ đã đóng, shop không phải hoàn tiền — không phải làm gì thêm.',
}
/** Shop khiếu nại vụ này tới đâu. TikTok: từ chối, hoặc bị khách kiện, ngay trên Seller Center thì ghi chú không có dòng «[Khiếu nại]»
 *  nào nên ketQuaKhieuNai không thấy (29/12/2026: vụ TikTok đã phân xử xong mà cửa này nói «CHƯA khiếu nại», vụ đang phân xử thì bảo
 *  AI từ chối thêm lần nữa) ⇒ TikTok tin kết cục: nó đọc cả dòng «[Tranh chấp TikTok]» lẫn mã REJECT. */
const LOAI_THEO_KET_CUC: Partial<Record<KetCucVuTra, 'cho' | 'thang' | 'thua'>> = { dang_khieu_nai: 'cho', khieu_nai_thang: 'thang', khieu_nai_thua: 'thua' }
function khieuNaiToiDau(p: any): { loai: 'cho' | 'thang' | 'thua' | null; batDau?: string; cau: string } {
    const kq = ketQuaKhieuNai(p.notes), hoan = p.status === 'refunded', tt = sanCuaPhieu(p.code) === 'tiktok' ? LOAI_THEO_KET_CUC[ketCucVuTra(p).ketCuc] : undefined
    if (!tt || tt === kq?.loai) return { loai: kq?.loai ?? null, batDau: kq?.batDau, cau: moTaKhieuNai(p.notes, hoan) }
    return { loai: tt, batDau: kq?.batDau, cau: tt === 'cho' ? 'đang chờ sàn phân xử' : tt === 'thang' ? 'khiếu nại đã thắng' : `khiếu nại bị từ chối${hoan ? ' — sàn đã hoàn tiền' : ''}` }
}

/** Vụ sàn đã chốt thì danh sách lý do cũng RỖNG, y như vụ vừa tạo (29/12/2026: vụ vừa bị bác mà công cụ bảo AI «gọi lại sau vài giờ»).
 *  Tin trạng thái sống của sàn trước vì sổ Kengi về chậm vài phút. Shopee còn đưa lý do, hoặc lý do chưa đọc được, thì không gọi là chốt;
 *  TikTok lúc nào cũng liệt kê lý do nên chỉ nhìn trạng thái. */
function vuDaChot(phieu: any, d: any): string | null {
    if (!d || (sanCuaPhieu(phieu.code) === 'shopee' && (d.lyDo?.length || d.loi?.lyDo))) return null
    const goc = String(d.chiTiet?.trangThai || ''), hoan = /^(ACCEPTED|REFUND_PAID)$|SUCCESS|COMPLETE/.test(goc), daCai = khieuNaiToiDau(phieu).loai
    if (/REJECT/.test(goc)) return daCai === 'cho' ? null : 'Shop đã từ chối vụ này, khách chưa kiện lên sàn — không phải làm gì thêm, đừng gửi lại.'
    if (goc && !hoan && !/CLOSED|CANCEL/.test(goc)) return null
    return DA_CHOT[!goc ? ketCucVuTra(phieu).ketCuc : hoan ? (daCai ? 'khieu_nai_thua' : 'chap_nhan_hoan') : daCai ? 'khieu_nai_thang' : 'khach_huy'] || null
}

/** AI không có đồng hồ nên nói luôn còn bao lâu. Quá hạn mà vụ còn mở: Shopee thường gom chốt lúc nửa đêm. */
function cauHan(han: unknown): string | null {
    if (!Number(han)) return null
    const phut = Math.floor((Number(han) - Date.now()) / 60_000)
    return `${gioChu(Number(han))} — ${phut < 0 ? 'ĐÃ QUÁ HẠN mà sàn chưa chốt, chưa chắc còn nhận khiếu nại' : phut < 60 ? `CÒN ${phut} PHÚT` : phut < 2880 ? `còn ${Math.floor(phut / 60)} giờ` : `còn ${Math.floor(phut / 1440)} ngày`}`
}

/** Shop từng khiếu nại những vụ giống vụ này thì thắng mấy: cùng lý do khách chọn, và cùng tình trạng hàng lúc về (120 ngày, cùng sàn).
 *  Dưới 5 vụ đã phân xử thì chưa nói lên gì nên không kê. itThang = chưa tới một phần ba. */
async function khieuNaiTruocDay(prisma: any, phieu: any): Promise<{ ke: Record<string, string>; itThang: string[] }> {
    const ds: any[] = await prisma.returnOrder.findMany({
        where: {
            code: { startsWith: String(phieu.code).slice(0, 7) }, createdAt: { gte: new Date(Date.now() - 120 * 86400_000) },
            OR: ['[Khiếu nại]', '[Từ chối TikTok]', '[Tranh chấp TikTok]', 'REJECT', 'SELLER_DISPUTE', 'JUDGING'].map(x => ({ notes: { contains: x } })),
        },
        select: { code: true, status: true, reason: true, notes: true }, orderBy: { createdAt: 'desc' }, take: 500,
    })
    const xong = ds.map(p => ({ lyDo: p.reason, hang: lanNhanCuoi(p.notes)?.tinhTrang, kq: khieuNaiToiDau(p).loai })).filter(x => x.kq && x.kq !== 'cho')
    const hang = lanNhanCuoi(phieu.notes)?.tinhTrang, ke: Record<string, string> = {}, itThang: string[] = []
    const dem = (khoa: string, ten: string, giong: typeof xong) => {
        if (giong.length < 5) return
        const thang = giong.filter(x => x.kq === 'thang').length, cau = `${ten}: thắng ${thang} / ${giong.length} vụ`
        ke[khoa] = cau
        if (thang * 3 < giong.length) itThang.push(cau)
    }
    if (phieu.reason) dem('cungLyDoKhach', `khách chọn «${dichLyDoTraHang(phieu.reason)}»`, xong.filter(x => x.lyDo === phieu.reason))
    if (hang) dem('hangVeCungTinhTrang', `hàng về «${hang}»`, xong.filter(x => x.hang === hang))
    return { ke, itThang }
}

/** Một phiếu trả theo mã phiếu / mã vụ của sàn / mã đơn. Đơn có nhiều vụ thì hỏi lại, không chọn bừa. */
/** Khách kiện hàng không giống bài đăng — mã của Shopee, chữ của TikTok */
const laKhacBaiDang = (r?: string | null): boolean => /^(DIFF_DESC|DIFFERENT_DESCRIPTION|EXPECTATION_FAILED|ITEM_NOT_FIT|SIZE_DEVIATION|LOOK_DEVIATION|DATE_DEVIATION|(SELLER_SENT_)?WRONG_ITEM)$/i.test(String(r || '').trim())
    || /không (khớp|giống|đúng) (với )?(mô tả|mẫu|hình|ảnh)|khác (mô tả|mẫu|hình)|sai (hàng|mẫu|kích thước)|not (as described|match)|wrong (item|product)/i.test(String(r || '').normalize('NFC'))

async function timPhieu(prisma: any, ma: unknown): Promise<{ phieu: any; don: any }> {
    const q = String(ma ?? '').trim()
    if (q.length < 5) throw new ToolError('Thiếu phieu — mã phiếu trả (RTN-…), lấy từ list_returns')
    const tho = goTienTo(q)
    const ds: any[] = await prisma.returnOrder.findMany({
        where: { OR: [{ id: q }, { code: q.toUpperCase() }, { code: `RTN-SH-${q}` }, { code: `RTN-TT-${q}` }, { originalInvoice: { in: [q, tho, `SPE-${tho}`, `TIK-${tho}`] } }] },
        include: { items: true }, orderBy: { createdAt: 'desc' }, take: 10,
    })
    const dung = ds.filter(p => p.id === q || p.code === q.toUpperCase() || maVuSan(p.code) === q)
    const chon = dung.length ? dung : ds
    if (!chon.length) throw new ToolError(`Không thấy phiếu trả "${q}". Đơn mới bị trả thì gọi sync_returns trước`)
    if (chon.length > 1) throw new ToolError(`"${q}" có ${chon.length} phiếu trả — ghi rõ một mã: ${chon.map(p => p.code).join(', ')}`)
    const phieu = chon[0]
    const don = phieu.originalInvoice ? await prisma.onlineOrder.findFirst({
        where: { OR: [{ orderNumber: phieu.originalInvoice }, { externalOrderId: phieu.originalInvoice }] },
        select: { id: true, orderNumber: true, externalOrderId: true, trackingNumber: true, channelId: true, channelName: true, total: true, externalStatus: true, status: true, items: { select: { sku: true, externalItemId: true } } },
    }) : null
    return { phieu, don }
}

/** Mọi mã nhận diện vụ này: vận đơn đi, vận đơn về, mã đơn, mã vụ */
const maCuaVu = (phieu: any, don: any): string[] => [...new Set([
    don?.trackingNumber, maVanDonTra(phieu.notes), goTienTo(don?.orderNumber || phieu.originalInvoice), goTienTo(don?.externalOrderId), maVuSan(phieu.code),
].map(x => String(x || '').trim().toUpperCase()).filter(x => x.length >= 6))]

/** SPX thêm đuôi "A" cho vận đơn chiều về ⇒ hai mã chỉ hơn kém đúng đuôi đó là cùng một kiện */
const cungMa = (a: string, b: string) => a === b || a === `${b}A` || b === `${a}A`
export const videoThuocVu = (tenVideo: string, ma: string[]) =>
    extractTrackingCandidates(tenVideo).some(c => ma.some(m => cungMa(c.toUpperCase(), m)))

/* Lý do Shopee trả về KHÔNG kèm câu mô tả và 0 ô bằng chứng (mã đổi theo vụ) = «chưa nhận được hàng trả về», cùng luật với hộp Khiếu Nại trên
 * web (KhieuNaiModal.laChuaNhanHangVe, chủ shop xác nhận 11/09/2026). Để trống tên thì AI thấy một lý do khỏi cần ảnh mà chọn, trong khi hàng
 * đã nằm ở shop: khai sai với sàn (gặp khi làm thử trên vụ thật 29/12/2026). */
const laChuaNhanHang = (l: any) => !l?.nhan && !(l?.o || []).length
const tenLyDo = (l: any): string => l?.nhan || (laChuaNhanHang(l) ? 'Chưa nhận được hàng trả về (chỉ đúng khi kiện trả CHƯA về tới shop)' : `Lý do ${l?.id}`)

/** Dấu cho thấy kiện trả đã về shop: dòng trạm quay ghi, hoặc video mở hàng. null = không thấy dấu nào (chưa chắc là chưa về). */
async function dauHangDaVe(ctx: ToolCtx, phieu: any, don: any): Promise<string | null> {
    const n = lanNhanCuoi(phieu.notes)
    if (n) return `trạm quay nhận lúc ${n.luc} (${n.tinhTrang})`
    for (const m of maCuaVu(phieu, don).filter(x => /^[A-Z0-9]{6,40}$/.test(x)).slice(0, 4)) {
        const d = await goiLay(ctx, 'GET', '/api/drive-videos/videos', { query: { search: m, exact: 1, limit: 20 }, hanMs: 60_000 })
        const v = (d?.items || []).find((x: any) => x.videoType === 'return')
        if (v) return `có video mở hàng ${v.videoName} (${gioChu(v.createdTime)})`
    }
    return null
}

/** Link video khách gửi khi đòi trả, đúng thứ tự sàn đưa; '' = sàn báo có video mà không kèm link. Shopee: {video_url, thumbnail_url}; TikTok: {url, anhBia} */
const linkVideoKhach = (ct: any): string[] => (Array.isArray(ct?.videoKhach) ? ct.videoKhach : [])
    .map((v: any) => String((typeof v === 'string' ? v : v?.url || v?.video_url) || '').trim().replace(/^http:/i, 'https:'))

/** Sàn không đưa chi tiết / lịch sử vụ (loi) thì KHÔNG được nói «khách không gửi» */
const chuaDocDuocKhachGui = (d: any): string => String(d?.loi?.chiTiet || d?.loi?.lichSu || '').slice(0, 200)

/** Video khách quay của ĐÚNG vụ này: link hỏi lại sàn mỗi lần, không nhận link người gọi tự đưa */
export async function videoKhachCuaVu(ctx: ToolCtx, ma: unknown, thu: unknown): Promise<NguonVideo> {
    const { phieu } = await timPhieu(ctx.prisma, ma)
    if (sanCuaPhieu(phieu.code) === 'khac') throw new ToolError('Phiếu trả này không phải của Shopee / TikTok')
    const d = await goiLay(ctx, 'GET', `/api/online-orders/returns/${encodeURIComponent(phieu.id)}/bang-chung`, { hanMs: 60_000 })
    const ds = linkVideoKhach(d?.chiTiet), n = Number(thu)
    if (!ds.length) throw new ToolError(chuaDocDuocKhachGui(d) ? `Sàn chưa cho đọc phần khách gửi (${chuaDocDuocKhachGui(d)}) — thử lại sau` : `Vụ ${phieu.code}: khách không gửi video`)
    if (!Number.isInteger(n) || n < 1 || n > ds.length) throw new ToolError(`Vụ ${phieu.code} có ${ds.length} video khách gửi — video_khach là số từ 1 đến ${ds.length}`)
    const url = ds[n - 1]
    if (!url) throw new ToolError(`Sàn báo vụ ${phieu.code} có video ${n} nhưng không đưa link — mở vụ trên trang của sàn để xem`)
    return { id: `khach:${phieu.id}:${n}:${url.split('?')[0]}`, ten: `Video khách gửi ${n}/${ds.length} — ${phieu.code}`, url }
}

/** Trạm quay hai phần cho hàng kêu hỏng: _GD1 = mở hộp, _GD2 = thử máy; ghép xong thì tên không còn đuôi */
const loaiVideo = (ten: unknown, hoan: boolean) => !hoan ? 'đóng gói' : /_GD1\.\w+$/i.test(String(ten)) ? 'mở hàng hoàn — mới có phần 1 (mở hộp)' : /_GD2\.\w+$/i.test(String(ten)) ? 'mở hàng hoàn — phần 2 (thử máy)' : 'mở hàng hoàn'

/** maBaiDang = đúng bài khách đã mua: Shopee ghi mã bài ở dòng đơn; TikTok ghi mã DÒNG đơn ở đó nên không dùng được */
const hangTra = (p: any, don?: any) => (p.items || []).map((i: any) => {
    const bai = don && sanCuaPhieu(String(p.code)) === 'shopee' ? (don.items || []).find((d: any) => d.sku && d.sku === i.sku)?.externalItemId : null
    return { ten: i.productName, sku: i.sku, ...(bai ? { maBaiDang: bai } : {}), soLuong: i.quantity, donGia: i.unitPrice, ...(i.returnReason ? { lyDo: i.returnReason } : {}) }
})

// ─── Bằng chứng ─────────────────────────────────────────────────────────────────────────────────────────────────────

const O_BANG_CHUNG = {
    type: 'array',
    description: `Ảnh bằng chứng, tối đa ${TRAN_KHUNG_MOT_LAN}. Mỗi ảnh là MỘT khung hình {video_id, giay} (từ find_packing_videos + video_frames) hoặc {url} ảnh chụp có sẵn. o = số ô bằng chứng (get_return cho biết; TikTok bỏ trống).`,
    items: {
        type: 'object',
        properties: {
            video_id: { type: 'string' }, giay: { type: 'number', description: 'Giây thứ mấy trong video' },
            url: { type: 'string', description: 'Link https của ảnh chụp' }, o: { type: 'number', description: 'Số ô bằng chứng (moduleIndex)' },
        },
    },
}

interface AnhBangChung { ten: string; buf: Buffer; o: number | null; nguon: string }

async function layAnh(ctx: ToolCtx, vao: unknown, ma: string[]): Promise<AnhBangChung[]> {
    const ds: any[] = Array.isArray(vao) ? vao : []
    if (ds.length > TRAN_KHUNG_MOT_LAN) throw new ToolError(`Tối đa ${TRAN_KHUNG_MOT_LAN} ảnh một lần`)
    const theoVideo = new Map<string, number[]>()
    for (const [i, a] of ds.entries()) {
        if (a?.video_id) {
            if (!Number.isFinite(Number(a.giay)) || Number(a.giay) < 0 || a.giay === null) throw new ToolError(`Ảnh thứ ${i + 1}: thiếu giay (giây thứ mấy trong video)`)
            theoVideo.set(String(a.video_id), [...(theoVideo.get(String(a.video_id)) || []), Math.round(Number(a.giay) * 10) / 10])
        } else if (!/^https:\/\//i.test(String(a?.url || ''))) throw new ToolError(`Ảnh thứ ${i + 1}: phải có {video_id, giay} hoặc {url: "https://…"}`)
    }
    const khung = new Map<string, Buffer>()
    const tenVideo = new Map<string, string>()
    for (const [id, giay] of theoVideo) {
        const v = await videoCuaCuaHang(ctx.prisma, id)
        if (!v) throw new ToolError(`Không thấy video ${id} trong thư mục của cửa hàng`)
        if (!videoThuocVu(v.ten, ma)) throw new ToolError(`Video "${v.ten}" không phải của vụ này (mã của vụ: ${ma.join(', ')}) — không dùng làm bằng chứng được`)
        tenVideo.set(id, v.ten)
        const kq = await catKhungHinh(v, { giay })
        if (kq.loi.length) throw new ToolError(`Không lấy được khung hình: ${kq.loi.join('; ')}`)
        for (const k of kq.khung) khung.set(`${id}:${k.giay}`, k.buf)
    }
    const ra: AnhBangChung[] = []
    for (const [i, a] of ds.entries()) {
        const o = Number.isFinite(Number(a.o)) && a.o !== null && a.o !== '' ? Number(a.o) : null
        if (a.video_id) {
            const g = Math.round(Number(a.giay) * 10) / 10
            ra.push({ ten: `khung-${i + 1}.jpg`, buf: khung.get(`${a.video_id}:${g}`)!, o, nguon: `${tenVideo.get(String(a.video_id))} — giây ${g}` })
        } else {
            try { ra.push({ ten: `anh-${i + 1}.jpg`, buf: (await thuNhoAnh(await taiAnhVe(String(a.url)), 1600, 88)).buf, o, nguon: String(a.url).slice(0, 200) }) }
            catch (e: any) { throw new ToolError(`Ảnh thứ ${i + 1}: ${String(e?.message || e).slice(0, 160)}`) }
        }
    }
    return ra
}

const anhChoAi = async (ds: { nhan: string; buf: Buffer }[], canh = 800) => {
    const ra: { nhan: string; mime: string; b64: string }[] = []
    for (const a of ds) { const t = await thuNhoAnh(a.buf, canh); ra.push({ nhan: a.nhan, mime: t.mime, b64: t.b64 }) }
    return ra
}

/** Soát ảnh theo ô TRƯỚC khi gửi — cùng luật route /khieu-nai soát, để bản xem trước nói được còn thiếu gì */
export function soatO(oCuaLyDo: { moduleIndex: number; yeuCau: string; batBuoc: boolean }[], anh: { o: number | null }[]): { bang: { o: number; yeuCau: string; batBuoc: boolean; soAnh: number }[]; loi: string[] } {
    const loi: string[] = []
    const motO = oCuaLyDo.length === 1 ? oCuaLyDo[0]!.moduleIndex : null
    const theo = new Map<number, number>()
    for (const [i, a] of anh.entries()) {
        const o = a.o ?? motO
        if (o === null) { loi.push(`ảnh thứ ${i + 1} chưa nói thuộc ô nào (o)`); continue }
        if (!oCuaLyDo.some(x => x.moduleIndex === o)) { loi.push(`ô ${o} không thuộc lý do này`); continue }
        a.o = o
        theo.set(o, (theo.get(o) || 0) + 1)
    }
    const bang = oCuaLyDo.map(x => ({ o: x.moduleIndex, yeuCau: x.yeuCau, batBuoc: x.batBuoc, soAnh: theo.get(x.moduleIndex) || 0 }))
    for (const b of bang) {
        if (b.batBuoc && !b.soAnh) loi.push(`ô ${b.o} BẮT BUỘC có ảnh: ${b.yeuCau}`)
        if (b.soAnh > 3) loi.push(`ô ${b.o} có ${b.soAnh} ảnh — sàn chỉ nhận 3`)
    }
    return { bang, loi }
}

// ─── Công cụ ────────────────────────────────────────────────────────────────────────────────────────────────────────

export const BAN_HANG_TRA_TOOLS: Tool[] = [
    {
        name: 'sync_returns',
        description: 'Kéo các vụ trả hàng / hoàn tiền từ sàn về cho MỘT gian Shopee hoặc TikTok. Kengi vốn tự kéo định kỳ — gọi khi cần số mới ngay.',
        write: true,
        inputSchema: { type: 'object', properties: { kenh: { type: 'string', description: 'Tên / id gian' }, so_ngay: { type: 'number', description: 'Số ngày gần đây, 1–60, mặc định 15' } }, required: ['kenh'] },
        run: async (a, ctx) => {
            const k = await chonKenh(ctx.prisma, a?.kenh, { san: ['shopee', 'tiktok'], viec: 'kéo vụ trả' })
            const days = Math.min(Math.max(1, Math.round(Number(a?.so_ngay) || 15)), 60)
            return { gian: k.name, soNgay: days, ketQua: await goiLay(ctx, 'POST', `/api/online-orders/channels/${encodeURIComponent(k.id)}/sync-returns`, { body: { days }, hanMs: HAN_CONG_CU_MS }) }
        },
    },
    {
        name: 'list_returns',
        description: 'Các vụ trả hàng / hoàn tiền trên sàn, lọc theo kết cục. Mặc định: vụ CHỜ XỬ LÝ. xem_han: true thì hỏi sàn hạn trả lời của từng vụ (tối đa 15 vụ, chậm hơn).',
        inputSchema: {
            type: 'object',
            properties: {
                ket_cuc: { type: 'string', enum: ['tat_ca', ...KET_CUC_VU_TRA], description: 'cho_xu_ly (mặc định) | dang_khieu_nai | khieu_nai_thang | khieu_nai_thua | chap_nhan_hoan | khach_huy | tat_ca' },
                kenh: { type: 'string', description: 'Tên / id gian' }, tim: { type: 'string', description: 'Mã phiếu / mã đơn / tên khách' },
                xem_han: { type: 'boolean' }, trang: { type: 'number' }, limit: { type: 'number', description: 'Mặc định 20, tối đa 50' },
            },
        },
        run: async (a, ctx) => {
            const kc = String(a?.ket_cuc || 'cho_xu_ly')
            if (kc !== 'tat_ca' && !(KET_CUC_VU_TRA as readonly string[]).includes(kc)) throw new ToolError(`ket_cuc phải là một trong: tat_ca, ${KET_CUC_VU_TRA.join(', ')}`)
            const k = a?.kenh ? await chonKenh(ctx.prisma, a.kenh) : null
            const soCu = cauSoCu(k ? [k] : await dsKenh(ctx.prisma, ['shopee', 'tiktok']), 'sync_returns')
            const limit = Math.min(Math.max(1, Number(a?.limit) || 20), 50), trang = Math.max(1, Number(a?.trang) || 1)
            const d = await goiLay(ctx, 'GET', '/api/online-orders/returns/list', { query: { ketCuc: kc === 'tat_ca' ? undefined : kc, channelId: k?.id, search: a?.tim, page: trang, pageSize: limit } })
            const ds: any[] = d?.data || d?.items || []
            const han = new Map<string, string>()
            if (a?.xem_han === true) for (const p of ds.slice(0, 15)) han.set(p.id, await hanCuaVu(ctx, p))
            return {
                ...(soCu ? { canhBaoSoLieu: soCu } : {}), ...catBot(Number(d?.total) || 0, ds.length, `vụ (trang ${trang})`),
                tongVu: d?.total, trang,
                vu: ds.map(p => ({
                    phieu: p.code, san: tenSan(sanCuaPhieu(p.code)), gian: p.order?.channelName || null, maDon: p.order?.orderNumber || p.originalInvoice,
                    ketCuc: p.ketCucChiTiet || p.ketCuc, khieuNai: khieuNaiToiDau(p).cau, taoLuc: gioChu(p.createdAt),
                    soTien: p.totalRefund || p.refundAmount || null, khachNoi: String(p.reason || '').slice(0, 200) || null,
                    vanDonDi: p.order?.trackingNumber || null, vanDonVe: p.returnTracking || null, hang: hangTra(p),
                    ...(han.has(p.id) ? { hanTraLoi: han.get(p.id) } : {}),
                })),
            }
        },
    },
    {
        name: 'get_return',
        description: 'Một vụ trả: khách nói gì, ảnh khách gửi (hiện thành ảnh), hàng về shop ra sao, hạn trả lời, các LÝ DO khiếu nại sàn cho chọn và ô bằng chứng của từng lý do. Gọi trước khi khiếu nại.',
        inputSchema: { type: 'object', properties: { phieu: { type: 'string', description: 'Mã phiếu trả RTN-… (hoặc mã đơn)' }, xem_anh: { type: 'boolean', description: 'Mặc định true: kèm ảnh khách gửi' } }, required: ['phieu'] },
        run: async (a, ctx) => {
            const { phieu, don } = await timPhieu(ctx.prisma, a?.phieu)
            if (sanCuaPhieu(phieu.code) === 'khac') throw new ToolError('Phiếu trả này không phải của Shopee / TikTok — xem trên web, mục Trả hàng')
            const d = await goiLay(ctx, 'GET', `/api/online-orders/returns/${encodeURIComponent(phieu.id)}/bang-chung`, { hanMs: 60_000 })
            const ct = d?.chiTiet || {}
            const kq = khieuNaiToiDau(phieu), nhan = lanNhanCuoi(phieu.notes), chot = vuDaChot(phieu, d), cho = kq.loai === 'cho' && !chot
            const videoKhach = linkVideoKhach(ct), truocDay = chot || cho ? null : (await khieuNaiTruocDay(ctx.prisma, phieu)).ke
            const keuHong = laLoiKyThuat(phieu.reason) || laLoiKyThuat(ct.khachLyDo) || khachKeuMay(ct.khachGhiChu), keuKhacBai = laKhacBaiDang(phieu.reason) || laKhacBaiDang(ct.khachLyDo)
            const duLieu = {
                phieu: phieu.code, san: tenSan(sanCuaPhieu(phieu.code)), gian: don?.channelName || null, ...(don?.channelId ? { kenhId: don.channelId } : {}), maDon: don?.orderNumber || phieu.originalInvoice,
                vanDonDi: don?.trackingNumber || null, vanDonVe: maVanDonTra(phieu.notes), tienDon: don?.total ?? null, soTienTra: phieu.totalRefund || phieu.refundAmount || ct.soTienHoan || null,
                hang: hangTra(phieu, don), khieuNai: kq.cau, dangChoPhanXu: cho,
                trangThaiSan: ct.trangThai || null, hanTraLoi: chot || cho ? null : cauHan(ct.hanXuLy),
                khachChonLyDo: ct.khachLyDo || null, sanXacDinhLai: ct.sanDanhGiaLai || null, khachGhiChu: ct.khachGhiChu || null,
                hangVe: nhan ? `${nhan.luc} — ${nhan.tinhTrang}` : 'trạm quay CHƯA ghi nhận hàng về (có khi đã mở kiện mà chưa chọn tình trạng: xem find_packing_videos)',
                ...(keuHong && !chot ? { thuMay: /video 2 giai đoạn/.test(nhan?.dong || '') ? 'đã quay phần thử máy — xem trong video mở hàng hoàn'
                    : 'Khách kêu hỏng mà CHƯA ghi nhận video thử máy. Nhắc người làm thử đúng cách khách dùng (máy thì cắm điện, nồi chảo thì đặt lên bếp) và quay lại trước hạn: chạy tốt thì khiếu nại bằng hình đó, hỏng thật thì để yên. Đừng khiếu nại bằng suy đoán.' } : {}),
                ...(keuKhacBai && !chot ? { xemBaiDang: 'Khách kêu khác mô tả / khác mẫu: get_live_listing (kenh = kenhId, sku = maBaiDang hoặc sku của món hàng, xem_anh: true) xem đúng bài khách đã đọc, so với ảnh khách gửi, rồi mới kết luận. Bài đăng nói rõ điều khách kêu thì khiếu nại, kèm ảnh bài đăng ({url} lấy từ linkAnh). Ảnh khách ra một mẫu khác bài đăng thì có thể shop gửi nhầm: để người kiểm, đừng khiếu nại.' } : {}),
                videoKhach: videoKhach.map(u => u || 'sàn báo có video nhưng không đưa link'),
                ...(videoKhach.length && !chot ? { xemVideoKhach: `Khách gửi ${videoKhach.length} video: xem hình TRƯỚC khi kết luận bằng video_frames (phieu, video_khach: 1${videoKhach.length > 1 ? ` … ${videoKhach.length}` : ''}).${keuHong ? ' Khách kêu hỏng thì nhìn xem khách đã cắm điện, lắp khớp, bật đúng nút chưa, rồi nhắc người thử máy thử đúng chỗ đó.' : ''}` } : {}),
                sanDoiBoSung: ct.sellerProof || null, ...(d?.quyetDinh ? { neuTuChoi: d.quyetDinh.nhan } : {}),
                lyDoKhieuNai: (d?.lyDo || []).map((l: any) => ({ id: l.id, nhan: tenLyDo(l), yeuCau: l.yeuCau || undefined, oBangChung: (l.o || []).map((o: any) => ({ o: o.moduleIndex, batBuoc: o.batBuoc, yeuCau: o.yeuCau })) })),
                ...(d?.loi && Object.keys(d.loi).length ? { sanBaoLoi: d.loi } : {}), ...(truocDay && Object.keys(truocDay).length ? { khieuNaiTruocDay: truocDay } : {}),
                tiepTheo: chot || (/PENDING/.test(ct.sellerProof?.trangThai || '') ? 'Sàn ĐANG ĐÒI bổ sung bằng chứng (sanDoiBoSung): lấy khung hình video rồi add_return_evidence trước hạn đó. ' : '') + (cho ? 'Đã khiếu nại, chờ sàn phân xử — không gửi lại. Sàn đòi bổ sung thì add_return_evidence.'
                    : kq.loai === 'thang' && !(ct.trangThai && sanCuaPhieu(phieu.code) === 'tiktok') ? 'Khiếu nại đã thắng — không phải làm gì thêm.'   // TikTok: khách yêu cầu lại từ đầu thì vụ mở lại
                    : d?.loi?.quyetDinh ? 'Sàn không cho từ chối vụ này (xem sanBaoLoi).'
                    : d && !d.lyDo?.length && !d.loi?.lyDo ? `${SAN_CHUA_MO} Tìm sẵn video (find_packing_videos → video_frames) để khi sàn mở là gửi được.`
                    : `${!nhan && canGuiHangLai(phieu.notes) ? 'Khách còn phải gửi hàng về mà trạm quay chưa ghi nhận: chưa có video mở hàng thì chờ kiện về, mở ở trạm quay trước camera, rồi mới khiếu nại được. ' : ''}Tìm video: find_packing_videos → video_frames → so với lời khách. Đúng là khách sai thì dispute_return; shop sai thì để yên, tới hạn sàn tự hoàn tiền.`),
            }
            if (a?.xem_anh === false) return duLieu
            const anh: Awaited<ReturnType<typeof anhChoAi>> = [], hong: string[] = []
            const link: string[] = (ct.anhKhach || []).map((x: any) => typeof x === 'string' ? x : x?.url).filter(Boolean)
            for (const [i, u] of link.slice(0, 6).entries()) {
                // Tải tấm nào thu nhỏ luôn tấm đó: không giữ nhiều ảnh gốc trong RAM, một tấm hỏng không mất cả vụ
                try { anh.push(...await anhChoAi([{ nhan: `Ảnh khách gửi ${i + 1}`, buf: await taiAnhVe(u) }])) } catch (e: any) { hong.push(`ảnh ${i + 1}: ${String(e?.message || e).slice(0, 120)}`) }
            }
            if (!link.length) return { ...duLieu, anhKhach: chuaDocDuocKhachGui(d) ? 'CHƯA đọc được từ sàn (sanBaoLoi) — đừng hiểu là khách không gửi ảnh, gọi lại sau' : 'khách không gửi ảnh' }
            return new NoiDungCoAnh({ ...duLieu, soAnhKhach: link.length, ...(link.length > 6 ? { chiHien: 6 } : {}), ...(hong.length ? { anhKhongMoDuoc: hong } : {}) }, anh)
        },
    },
    {
        name: 'find_packing_videos',
        description: 'Tìm video đóng gói và video mở hàng hoàn của một đơn / vụ trả. Video tự xoá sau 45 ngày.',
        inputSchema: { type: 'object', properties: { ma: { type: 'string', description: 'Mã đơn, mã phiếu trả RTN-… hoặc mã vận đơn' } }, required: ['ma'] },
        run: async (a, ctx) => {
            const q = String(a?.ma || '').trim()
            if (q.length < 6) throw new ToolError('Thiếu ma — mã đơn, mã phiếu trả hoặc mã vận đơn')
            const tho = goTienTo(q)
            const ma = new Set<string>()
            const dons: any[] = await ctx.prisma.onlineOrder.findMany({
                where: { OR: [{ orderNumber: q }, { externalOrderId: { in: [q, tho] } }, { trackingNumber: q }] }, select: { orderNumber: true, externalOrderId: true, trackingNumber: true }, take: 5,
            })
            const phieus: any[] = await ctx.prisma.returnOrder.findMany({
                where: { OR: [{ code: q.toUpperCase() }, { originalInvoice: { in: [q, tho, ...dons.flatMap(o => [o.orderNumber, o.externalOrderId].filter(Boolean))] } }] }, select: { code: true, notes: true, originalInvoice: true }, take: 10,
            })
            if (!dons.length && phieus[0]?.originalInvoice) dons.push(...await ctx.prisma.onlineOrder.findMany({ where: { OR: [{ orderNumber: phieus[0].originalInvoice }, { externalOrderId: phieus[0].originalInvoice }] }, select: { orderNumber: true, externalOrderId: true, trackingNumber: true }, take: 2 }))
            for (const o of dons) if (o.trackingNumber) ma.add(String(o.trackingNumber))
            for (const p of phieus) { const v = maVanDonTra(p.notes); if (v) ma.add(v) }
            if (!dons.length && !phieus.length) ma.add(q)
            for (const o of dons) ma.add(goTienTo(o.orderNumber))
            const thay = new Map<string, any>()
            const daTim = [...ma].filter(m => /^[A-Za-z0-9]{6,40}$/.test(m)).slice(0, 6)
            for (const m of daTim) {
                const d = await goiLay(ctx, 'GET', '/api/drive-videos/videos', { query: { search: m, exact: 1, limit: 20 }, hanMs: 60_000 })
                if (d?.configured === false) throw new ToolError('Cửa hàng chưa nối thư mục Drive chứa video đóng gói')
                for (const v of d?.items || []) thay.set(v.videoId, v)
            }
            return {
                daTimTheoMa: daTim, soVideo: thay.size,
                video: [...thay.values()].map(v => ({ video_id: v.videoId, loai: loaiVideo(v.videoName, v.videoType === 'return'), ten: v.videoName, luc: gioChu(v.createdTime), link: v.videoUrl })),
                ...(thay.size ? { tiepTheo: 'Xem hình: video_frames' } : { ghiChu: 'Không có video nào mang các mã này: đơn không quay lúc đóng, video quá 45 ngày đã xoá, hoặc hàng hoàn chưa mở ở trạm.' }),
            }
        },
    },
    {
        name: 'video_frames',
        description: `Xem một video bằng khung hình (trả về ảnh): video đóng gói / mở hàng hoàn của shop (video_id), hoặc video KHÁCH quay khi đòi trả (phieu + video_khach). Gọi lần đầu không có giay để lướt cả video, rồi gọi lại với giay cụ thể để nhìn kỹ. Tối đa ${TRAN_KHUNG_MOT_LAN} khung một lần.`,
        inputSchema: {
            type: 'object',
            properties: {
                video_id: { type: 'string', description: 'Video của shop, lấy từ find_packing_videos' },
                phieu: { type: 'string', description: 'Mã phiếu trả RTN-…, đi cùng video_khach' }, video_khach: { type: 'number', description: 'Video thứ mấy khách gửi trong vụ đó, từ 1 (get_return kê ra)' },
                so_khung: { type: 'number', description: 'Số khung chia đều cả video, mặc định 6' },
                giay: { type: 'array', items: { type: 'number' }, description: 'Các giây cụ thể muốn xem' }, ro: { type: 'boolean', description: 'true = ảnh to hơn để đọc chữ trên nhãn; xem 1–3 giây một lần cho rõ' },
            },
        },
        run: async (a, ctx) => {
            const cuaKhach = a?.video_khach !== undefined && a?.video_khach !== null
            if (cuaKhach === !!a?.video_id) throw new ToolError('Chọn MỘT: video_id (video của shop, từ find_packing_videos), hoặc phieu + video_khach (video khách quay)')
            const cuaShop = cuaKhach ? null : await videoCuaCuaHang(ctx.prisma, String(a?.video_id || ''))
            if (!cuaKhach && !cuaShop) throw new ToolError('Không thấy video này trong thư mục của cửa hàng — lấy video_id từ find_packing_videos')
            const v: NguonVideo = cuaShop || await videoKhachCuaVu(ctx, a?.phieu, a?.video_khach)
            const giay = Array.isArray(a?.giay) ? a.giay.map(Number).filter((g: number) => Number.isFinite(g) && g >= 0) : undefined
            const kq = await catKhungHinh(v, giay?.length ? { giay } : { so: Number(a?.so_khung) || 6 })
            if (!kq.khung.length) throw new ToolError(`Không cắt được khung hình nào: ${kq.loi.join('; ').slice(0, 400)}`)
            return new NoiDungCoAnh(
                { video: v.ten, ...(cuaShop ? { loai: loaiVideo(v.ten, cuaShop.laVideoHoan), quayLuc: gioChu(cuaShop.luc) } : { loai: 'video khách quay, gửi sàn khi đòi trả' }), dai: `${kq.thoiLuong} giây`, khung: kq.khung.map(k => k.giay), ...(kq.loi.length ? { loi: kq.loi } : {}) },
                await anhChoAi(kq.khung.map(k => ({ nhan: `Giây ${k.giay}`, buf: k.buf })), a?.ro === true ? 1280 : 800))
        },
    },
    {
        name: 'dispute_return',
        description: 'KHIẾU NẠI (Shopee) / TỪ CHỐI (TikTok) một vụ trả, kèm ảnh bằng chứng. Chỉ khiếu nại điều nhìn thấy được trong video / ảnh — không bịa, không chọn lý do cho dễ thắng. Xem trước để soát ô bằng chứng rồi mới lam_that.',
        write: true, nguyHiem: true,
        inputSchema: {
            type: 'object',
            properties: {
                phieu: { type: 'string', description: 'Mã phiếu trả RTN-…' },
                ly_do_id: { type: 'string', description: 'id lý do lấy từ get_return' },
                ghi_chu: { type: 'string', description: 'Lời giải thích gửi cho sàn: ngắn, đúng sự thật, nói rõ bằng chứng cho thấy gì' },
                anh: O_BANG_CHUNG,
                email: { type: 'string', description: 'Email liên hệ (Shopee bắt buộc). Bỏ trống = email trong cài đặt cửa hàng' },
                lam_that: LAM_THAT,
            },
            required: ['phieu', 'ly_do_id', 'ghi_chu'],
        },
        run: async (a, ctx) => {
            const { phieu, don } = await timPhieu(ctx.prisma, a?.phieu)
            const san = sanCuaPhieu(phieu.code)
            if (san === 'khac') throw new ToolError('Phiếu này không phải của Shopee / TikTok — không khiếu nại được')
            const kq = khieuNaiToiDau(phieu)
            if (kq.loai === 'cho') throw new ToolError(`Vụ này đã khiếu nại, đang chờ sàn phân xử${kq.batDau ? ` (từ ${kq.batDau})` : ''} — không gửi thêm lần nữa. Sàn đòi bổ sung thì dùng add_return_evidence`)
            const ghiChu = String(a?.ghi_chu || '').trim()
            if (ghiChu.length < 10) throw new ToolError('ghi_chu quá ngắn — nói rõ bằng chứng cho thấy điều gì')
            const duong = `/api/online-orders/returns/${encodeURIComponent(phieu.id)}`
            const d = await goiLay(ctx, 'GET', `${duong}/bang-chung`, { hanMs: 60_000 })
            if (d?.loi?.lyDo) throw new ToolError(`Sàn không cho danh sách lý do: ${d.loi.lyDo}`)
            const chot = vuDaChot(phieu, d)
            if (chot) throw new ToolError(chot)
            if (san === 'tiktok' && !d?.quyetDinh) throw new ToolError(d?.loi?.quyetDinh || 'TikTok không cho từ chối vụ này')
            if (!d?.lyDo?.length) throw new ToolError(SAN_CHUA_MO)
            const lyDo = d.lyDo.find((l: any) => String(l.id) === String(a?.ly_do_id))
            if (!lyDo) throw new ToolError(`Không có lý do "${a?.ly_do_id}". Các lý do sàn cho chọn: ${d.lyDo.map((l: any) => `${l.id} = ${tenLyDo(l)}`).join('; ').slice(0, 900)}`)
            const chuaVe = laChuaNhanHang(lyDo)
            if (chuaVe) {
                const dau = await dauHangDaVe(ctx, phieu, don)
                if (dau) throw new ToolError(`Không khiếu nại «chưa nhận được hàng trả về» được: hàng đã về shop, ${dau}. Chọn lý do đúng với tình trạng hàng`)
            }
            const anh = await layAnh(ctx, a?.anh, maCuaVu(phieu, don))
            if (san === 'tiktok' && anh.length > 6) throw new ToolError('TikTok nhận nhiều nhất 6 ảnh')
            const soat = san === 'shopee' ? soatO(lyDo.o || [], anh) : { bang: [], loi: [] as string[] }
            const email = san === 'shopee' ? String(a?.email || d?.emailGoiY || '').trim() : ''
            if (san === 'shopee' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) soat.loi.push('thiếu email liên hệ (Shopee bắt buộc) — truyền email')
            const tom = {
                phieu: phieu.code, maDon: don?.orderNumber || phieu.originalInvoice, lyDo: tenLyDo(lyDo), ...(d?.quyetDinh ? { se: d.quyetDinh.nhan } : {}),
                ghiChuGuiSan: ghiChu, ...(email ? { emailLienHe: email } : {}), hanTraLoi: cauHan(d?.chiTiet?.hanXuLy), ...(soat.bang.length ? { oBangChung: soat.bang } : {}), anh: anh.map((x, i) => `${i + 1}. ${x.nguon}${x.o !== null ? ` → ô ${x.o}` : ''}`),
            }
            if (a?.lam_that !== true) {
                const { ke, itThang } = await khieuNaiTruocDay(ctx.prisma, phieu)
                const canhBao = [
                    chuaVe ? 'Kengi không thấy dấu hàng đã về, nhưng kiện có thể đang nằm ở shop chưa mở: hỏi người làm chắc chắn rồi mới gửi' : anh.length ? '' : 'Không có ảnh nào — sàn thường xử thua khi thiếu bằng chứng',
                    itThang.length ? `Loại vụ này shop ít khi thắng (${itThang.join('; ')}): nói rõ cho chủ shop trước khi xin gật` : '',
                ].filter(Boolean).join('. ')
                return new NoiDungCoAnh({ cheDo: 'XEM TRƯỚC — chưa gửi gì cho sàn', ...tom, ...(Object.keys(ke).length ? { khieuNaiTruocDay: ke } : {}), ...(soat.loi.length ? { conThieu: soat.loi } : { duDieuKien: true }), ...(canhBao ? { canhBao } : {}) },
                    await anhChoAi(anh.map((x, i) => ({ nhan: `Bằng chứng ${i + 1}${x.o !== null ? ` (ô ${x.o})` : ''}`, buf: x.buf }))))
            }
            if (soat.loi.length) throw new ToolError(`Chưa gửi được: ${soat.loi.join('; ')}`)
            const daTai: any[] = []
            for (const [i, x] of anh.entries()) {
                try { daTai.push({ ...(await goiLay(ctx, 'POST', `${duong}/anh-khieu-nai`, { body: { ten: x.ten, b64: x.buf.toString('base64') }, hanMs: 60_000 })), o: x.o }) }
                catch (e: any) { throw new ToolError(`Chưa khiếu nại — ảnh thứ ${i + 1} không tải lên sàn được: ${String(e?.message || e).slice(0, 300)}`) }
            }
            const than = san === 'shopee'
                ? { lyDoId: Number(lyDo.id), email, ghiChu, oBangChung: [...new Set(daTai.map(x => x.o))].map(o => ({ moduleIndex: o, urls: daTai.filter(x => x.o === o).map(x => x.url) })) }
                : { lyDoId: String(lyDo.id), ghiChu, anh: daTai.map(x => ({ imageId: x.imageId, width: x.width, height: x.height, mimeType: x.mimeType })) }
            const r = await goiLay(ctx, 'POST', `${duong}/khieu-nai`, { body: than, hanMs: 90_000 })
            return { daGui: true, ...tom, ketQua: r, tiepTheo: 'Chờ sàn phân xử. Kết quả về theo lần đồng bộ sau (list_returns ket_cuc = dang_khieu_nai / khieu_nai_thang / khieu_nai_thua).' }
        },
    },
    {
        name: 'add_return_evidence',
        description: 'BỔ SUNG bằng chứng cho vụ Shopee đang chờ phân xử, khi sàn đòi thêm (get_return → sanDoiBoSung). Tối đa 5 ảnh, phải có ghi chú.',
        write: true, nguyHiem: true,
        inputSchema: { type: 'object', properties: { phieu: { type: 'string' }, ghi_chu: { type: 'string', description: 'Lời giải thích gửi cho sàn' }, anh: O_BANG_CHUNG, lam_that: LAM_THAT }, required: ['phieu', 'ghi_chu', 'anh'] },
        run: async (a, ctx) => {
            const { phieu, don } = await timPhieu(ctx.prisma, a?.phieu)
            if (sanCuaPhieu(phieu.code) !== 'shopee') throw new ToolError('Chỉ vụ Shopee mới có bước bổ sung bằng chứng')
            const ghiChu = String(a?.ghi_chu || '').trim()
            if (ghiChu.length < 10) throw new ToolError('ghi_chu quá ngắn — nói rõ bằng chứng cho thấy điều gì')
            const anh = await layAnh(ctx, a?.anh, maCuaVu(phieu, don))
            if (!anh.length || anh.length > 5) throw new ToolError('Phải có 1–5 ảnh')
            const tom = { phieu: phieu.code, maDon: don?.orderNumber || phieu.originalInvoice, ghiChuGuiSan: ghiChu, anh: anh.map((x, i) => `${i + 1}. ${x.nguon}`) }
            if (a?.lam_that !== true) return new NoiDungCoAnh({ cheDo: 'XEM TRƯỚC — chưa gửi gì cho sàn', ...tom }, await anhChoAi(anh.map((x, i) => ({ nhan: `Bằng chứng ${i + 1}`, buf: x.buf }))))
            const r = await goiLay(ctx, 'POST', `/api/online-orders/returns/${encodeURIComponent(phieu.id)}/bang-chung`, { body: { ghiChu, anh: anh.map(x => ({ ten: x.ten, b64: x.buf.toString('base64') })) }, hanMs: 180_000 })
            return { daGui: true, ...tom, ketQua: { daNop: r?.daNop, boQua: r?.boQua } }
        },
    },
]

/** Hạn trả lời của một vụ, hỏi thẳng sàn. Hỏng ⇒ nói không đọc được, KHÔNG trả "không có hạn". */
async function hanCuaVu(ctx: ToolCtx, p: any): Promise<string> {
    const san = sanCuaPhieu(String(p.code)), kenhId = p.order?.channelId || p.channelId
    if (!kenhId || san === 'khac') return 'không rõ gian — chưa hỏi được'
    try {
        if (san === 'shopee') {
            const { shopee, channel } = await getShopeeServiceForChannel(ctx.prisma, kenhId)
            const d: any = await withTokenRefresh(ctx.prisma, channel, shopee, () => shopee.getReturnDetailRaw(maVuSan(p.code)))
            if (d?.status === 'SELLER_DISPUTE') return 'đã khiếu nại, chờ sàn xử (SELLER_DISPUTE)'
            return d?.return_seller_due_date ? `${cauHan(d.return_seller_due_date * 1000)} (${d.status || '?'})` : `sàn không ghi hạn (${d?.status || '?'})`
        }
        const { tiktok } = await getTikTokServiceForChannel(ctx.prisma, kenhId)
        const r: any = await tiktok.layVuTra(maVuSan(p.code))
        const han = (Array.isArray(r?.seller_next_action_response) ? r.seller_next_action_response : []).map((x: any) => Number(x?.deadline) || 0).filter(Boolean)
        return han.length ? `${cauHan(Math.min(...han) * 1000)} (${r?.return_status || '?'})` : `sàn không đòi shop làm gì (${r?.return_status || '?'})`
    } catch (e: any) { return `không đọc được từ sàn: ${String(e?.message || e).slice(0, 120)}` }
}
