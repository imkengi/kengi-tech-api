/* ═══ ĐỔI ẢNH BÌA THEO KHUNG CHO HÀNG ĐANG BÁN (02/01/2027) ═══════════════════════════════════════════════════════════
 * Chủ shop: «hàng đã có không đổi ảnh bìa hả» → «Làm nút đổi ảnh bìa, thử 5–10 mã anh chọn, chưa đổi hàng loạt».
 * Người chọn từng bài đăng, XEM TRƯỚC ảnh ghép (chưa đụng Shopee), rồi bấm đổi. Chỉ gửi trường `image` của update_item —
 * giá, tên, mô tả, phân loại không nằm trong lời gọi.
 *
 *  - Ảnh bìa khung đứng đầu, ảnh bìa cũ lùi xuống vị trí 2. Bài đã đủ 9 ảnh thì ảnh khung THAY ảnh bìa cũ (giữ nguyên 8 ảnh
 *    kia); ảnh cũ được chép vào kho tệp trước, phòng Shopee dọn mất mã ảnh không còn ai dùng.
 *  - Ghi danh sách ảnh cũ vào CSDL TRƯỚC khi gọi Shopee ⇒ máy chết giữa chừng vẫn trả lại được.
 *  - Trả lại KHÔNG chép đè danh sách cũ: đọc ảnh đang để trên Shopee, chỉ gỡ đúng ảnh khung và đưa ảnh bìa cũ lên đầu ⇒ ảnh
 *    người bán thêm / bớt trong thời gian treo khung vẫn giữ. Người bán đã tự thay ảnh bìa ⇒ không đụng.
 *  - Khung hết ngày ⇒ nhipTraAnhBia (cron/tick) tự trả. Khung không có ngày kết thúc ⇒ chỉ trả khi người bấm.
 *  - Đang thử: tối đa TRAN_THU bài treo khung cùng lúc trên cả cửa hàng. */
import {
    LoiKhungAnh, anhBiaChoDang, anhChinhCua, docMotKhung, khoTep, laNgay, ngayVN, schemaCua, taiAnhVe, type HamAnhBia, type KhoTep,
} from './khungAnh'
import { giaVonHangLoat } from './shopeeThaoTac'
import { moDichVuShopee } from './shopeeTuQuan'
import { nhanDangAnh } from './anhSanPham'
import { registryPrisma, getStorePrisma } from './prisma'
import { guiTinPilot, type GuiDayPilot } from './pilotBaoChuShop'

export const TRAN_THU = 10
export const TRAN_ANH = 9
/** Việc dở (máy chết giữa chừng) quá mức này thì được làm lại */
const QUA_HAN_PHUT = 10

export type TrangThaiDoi = 'dang-doi' | 'da-doi' | 'khong-ro' | 'dang-tra' | 'da-tra' | 'loi'
/** Các trạng thái mà trên Shopee (có thể) đang để ảnh khung */
const DANG_TREO = `('dang-doi','da-doi','khong-ro','dang-tra')`

export interface DongDoi {
    channelId: string; itemId: string; productId: string | null; sku: string | null; ten: string | null
    khungId: string | null; khungTen: string | null; denNgay: string | null
    anhCu: string[]; anhCuUrl: string | null; tyLe: string | null; anhBiaUrl: string | null; anhBiaId: string | null
    trangThai: TrangThaiDoi; ghiChu: string | null; nguoi: string | null; updatedAt: string
}

export const DDL_DOI_ANH_BIA = `CREATE TABLE IF NOT EXISTS "AnhBiaTrenSan" (
    "channelId" TEXT NOT NULL, "itemId" TEXT NOT NULL, "productId" TEXT, sku TEXT, ten TEXT,
    "khungId" TEXT, "khungTen" TEXT, "denNgay" TEXT, "anhCu" JSONB NOT NULL, "anhCuUrl" TEXT, "tyLe" TEXT,
    "anhBiaUrl" TEXT, "anhBiaId" TEXT, "trangThai" TEXT NOT NULL, "ghiChu" TEXT, nguoi TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(), "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY ("channelId", "itemId"))`

const bangSan = new Set<string>()
async function damBaoBang(prisma: any): Promise<void> {
    const sc = schemaCua(prisma)
    if (bangSan.has(sc)) return
    try { await prisma.$executeRawUnsafe(DDL_DOI_ANH_BIA) } catch (e: any) {
        if (!/already exists|pg_type_typname_nsp_index|42P07|23505/.test(String(e?.message || e))) throw e
    }
    bangSan.add(sc)
}

const dong = (r: any): DongDoi => ({
    ...r,
    anhCu: (typeof r.anhCu === 'string' ? JSON.parse(r.anhCu) : r.anhCu || []).map(String),
    updatedAt: r.updatedAt instanceof Date ? r.updatedAt.toISOString() : String(r.updatedAt || ''),
})

/** Phụ thuộc thay được trong bộ kiểm */
export interface PhuThuoc {
    moDichVu?: (prisma: any, ch: any) => Promise<any>
    anhBia?: HamAnhBia
    taiAnh?: (url: string) => Promise<Buffer>
    kho?: KhoTep
    guiDay?: GuiDayPilot
}

// ─── Phần thuần ─────────────────────────────────────────────────────────────────

/** Danh sách ảnh sau khi treo khung. `boBiaCu` = ảnh bìa cũ không còn chỗ trong bài. */
export function anhSauKhiDoi(cu: string[], bia: string, tran = TRAN_ANH): { anh: string[]; boBiaCu: boolean } {
    return cu.length >= tran ? { anh: [bia, ...cu.slice(1, tran)], boBiaCu: true } : { anh: [bia, ...cu], boBiaCu: false }
}

/** Danh sách ảnh để trả lại; null = trên Shopee không còn ảnh khung ở vị trí bìa, không có gì phải gỡ. */
export function anhSauKhiTra(dangDe: string[], biaKhung: string | null, cu: string[]): string[] | null {
    if (!biaKhung || dangDe[0] !== biaKhung) return null
    const conLai = dangDe.filter(x => x !== biaKhung)
    const biaCu = cu[0]
    return biaCu ? [biaCu, ...conLai.filter(x => x !== biaCu)] : conLai
}

/** Shopee trả lời từ chối rõ ràng (khác với đứt mạng / quá hạn / lỗi máy chủ Shopee — không biết đã ăn chưa) */
export function tuChoiRo(e: any): boolean {
    const m = String(e?.message || e || '')
    return /^Shopee (update_item|upload_image|get_item_base_info)/.test(m) && !/inner|server|system|busy|timeout/i.test(m)
}
const chuLoi = (e: any) => String(e?.message || e || 'không rõ').slice(0, 300)

// ─── Đọc ────────────────────────────────────────────────────────────────────────

async function kenhShopee(prisma: any, channelId: string): Promise<any> {
    const ch = channelId ? await prisma.onlineChannel.findUnique({ where: { id: channelId } }) : null
    if (!ch) throw new LoiKhungAnh('Không thấy gian hàng', 404)
    if (String(ch.platform || '').toLowerCase() !== 'shopee') throw new LoiKhungAnh('Hiện chỉ đổi được ảnh bìa trên gian Shopee')
    return ch
}

export interface BaiChon { itemId: string; sku: string | null; ten: string; anh: string | null; doi: DongDoi | null }

/** Bài đang bán của gian để người chọn (tìm theo mã / tên) + mọi bài đang treo khung của cả cửa hàng. */
export async function dsBaiDoiAnh(prisma: any, channelId: string, q: string): Promise<{ bai: BaiChon[]; treo: DongDoi[]; tran: number }> {
    await damBaoBang(prisma)
    await kenhShopee(prisma, channelId)
    const s = q.trim().slice(0, 80)
    const hang: any[] = await prisma.onlineProduct.findMany({
        where: {
            channelId, status: 'NORMAL',
            ...(s ? { OR: [{ sku: { contains: s, mode: 'insensitive' } }, { name: { contains: s, mode: 'insensitive' } }, { platformProductId: s }, { localProduct: { sku: { contains: s, mode: 'insensitive' } } }] } : {}),
        },
        select: { platformProductId: true, name: true, sku: true, imageUrl: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }], take: 30,
    })
    const ghi: DongDoi[] = (await prisma.$queryRawUnsafe(
        `SELECT * FROM "AnhBiaTrenSan" WHERE "trangThai" IN ${DANG_TREO} OR ("channelId" = $1 AND "itemId" = ANY($2::text[])) ORDER BY "updatedAt" DESC LIMIT 200`,
        channelId, hang.map(h => String(h.platformProductId)))).map(dong)
    const theo = new Map(ghi.filter(d => d.channelId === channelId).map(d => [d.itemId, d]))
    return {
        bai: hang.map(h => ({ itemId: String(h.platformProductId), sku: h.sku, ten: h.name, anh: h.imageUrl, doi: theo.get(String(h.platformProductId)) || null })),
        treo: ghi.filter(d => DANG_TREO.includes(`'${d.trangThai}'`)), tran: TRAN_THU,
    }
}

interface BaiSong { itemId: string; ten: string; trangThai: string; anh: string[]; anhUrl: string[]; tyLe: string | null; coPhanLoai: boolean }
async function docBaiSong(svc: any, itemId: string): Promise<BaiSong | null> {
    const it = (await svc.getItemBaseInfo([Number(itemId)])).find((x: any) => String(x?.item_id) === itemId)
    if (!it) return null
    return {
        itemId, ten: String(it.item_name || ''), trangThai: String(it.item_status || ''), coPhanLoai: !!it.has_model,
        anh: (it.image?.image_id_list || []).map(String), anhUrl: (it.image?.image_url_list || []).map(String),
        tyLe: it.image?.image_ratio ? String(it.image.image_ratio) : null,
    }
}

/** Bài + hàng kho + ảnh ghép. Mọi lý do KHÔNG đổi được thì ném ở đây, trước khi đụng Shopee. */
async function chuanBi(prisma: any, ch: any, svc: any, itemId: string, pt: PhuThuoc) {
    if (!/^\d{1,20}$/.test(itemId)) throw new LoiKhungAnh('Mã bài đăng không hợp lệ')
    const op = await prisma.onlineProduct.findFirst({ where: { channelId: ch.id, platformProductId: itemId }, select: { id: true, sku: true, name: true, localProductId: true } })
    if (!op) throw new LoiKhungAnh('Không thấy bài đăng này trong danh sách hàng của gian — đồng bộ sản phẩm rồi thử lại', 404)
    const noi = (await giaVonHangLoat(prisma, [{ id: op.id, localProductId: op.localProductId, sku: op.sku }])).get(op.id)
    const productId = noi?.productId || op.localProductId
    if (!productId) throw new LoiKhungAnh(`Bài «${op.name}» chưa nối với mã hàng nào trong kho nên không biết lấy ảnh không nền nào`)
    const song = await docBaiSong(svc, itemId)
    if (!song) throw new LoiKhungAnh('Shopee không trả về bài đăng này — có thể đã bị xoá', 404)
    if (song.trangThai !== 'NORMAL') throw new LoiKhungAnh(`Bài đang ở trạng thái ${song.trangThai || 'không rõ'} trên Shopee, không đổi ảnh`)
    if (!song.anh.length) throw new LoiKhungAnh('Shopee không trả về danh sách ảnh của bài — chưa đổi được')
    if (song.tyLe && song.tyLe !== '1:1') throw new LoiKhungAnh(`Bài dùng ảnh tỷ lệ ${song.tyLe}, khung là ảnh vuông — không đổi để khỏi méo cả bộ ảnh`)
    const bia = await (pt.anhBia || anhBiaChoDang)(prisma, { channelId: ch.id, productId, anhChinh: await anhChinhCua(prisma, productId) })
    if (!bia.url || !bia.khung) throw new LoiKhungAnh(`Chưa ghép được ảnh bìa: ${bia.lyDo || 'không rõ lý do'}`)
    return { productId, sku: noi?.sku || op.sku || null, song, bia: { url: bia.url, khung: bia.khung, dungAnhKhongNen: !!bia.dungAnhKhongNen } }
}

/** Ghép và cho xem — KHÔNG ghi gì lên Shopee. */
export async function xemTruocDoiAnh(prisma: any, o: { channelId: string; itemId: string }, pt: PhuThuoc = {}) {
    const ch = await kenhShopee(prisma, o.channelId)
    const svc = await (pt.moDichVu || moDichVuShopee)(prisma, ch)
    const c = await chuanBi(prisma, ch, svc, o.itemId, pt)
    const k = await docMotKhung(prisma, c.bia.khung.id)
    return {
        itemId: o.itemId, ten: c.song.ten, sku: c.sku, anhCu: c.song.anhUrl[0] || null, anhMoi: c.bia.url, soAnh: c.song.anh.length,
        khung: c.bia.khung.ten, denNgay: k?.denNgay || null, dungAnhKhongNen: c.bia.dungAnhKhongNen,
        coPhanLoai: c.song.coPhanLoai, boBiaCu: c.song.anh.length >= TRAN_ANH,
    }
}

// ─── Đổi ────────────────────────────────────────────────────────────────────────

async function datTrangThai(prisma: any, channelId: string, itemId: string, tt: TrangThaiDoi, ghiChu: string | null, anhBiaId?: string) {
    await prisma.$executeRawUnsafe(
        `UPDATE "AnhBiaTrenSan" SET "trangThai" = $3, "ghiChu" = $4, "anhBiaId" = COALESCE($5, "anhBiaId"), "updatedAt" = now() WHERE "channelId" = $1 AND "itemId" = $2`,
        channelId, itemId, tt, ghiChu, anhBiaId || null)
}
async function docDong(prisma: any, channelId: string, itemId: string): Promise<DongDoi | null> {
    const r: any[] = await prisma.$queryRawUnsafe(`SELECT * FROM "AnhBiaTrenSan" WHERE "channelId" = $1 AND "itemId" = $2`, channelId, itemId)
    return r[0] ? dong(r[0]) : null
}
const kieuAnh = (buf: Buffer): 'image/jpeg' | 'image/png' => (nhanDangAnh(buf) === 'image/png' ? 'image/png' : 'image/jpeg')

/** Đổi ảnh bìa MỘT bài. Trả dòng đã ghi; từ chối / hỏng thì ném câu đọc được. */
export async function doiAnhBia(prisma: any, o: { channelId: string; itemId: string; nguoi: string | null }, pt: PhuThuoc = {}): Promise<DongDoi> {
    await damBaoBang(prisma)
    const ch = await kenhShopee(prisma, o.channelId)
    const svc = await (pt.moDichVu || moDichVuShopee)(prisma, ch)
    const c = await chuanBi(prisma, ch, svc, o.itemId, pt)
    const k = await docMotKhung(prisma, c.bia.khung.id)
    const taiAnh = pt.taiAnh || taiAnhVe

    const { boBiaCu } = anhSauKhiDoi(c.song.anh, 'x')
    let anhCuUrl = c.song.anhUrl[0] || null
    if (boBiaCu) {
        if (!anhCuUrl) throw new LoiKhungAnh('Bài đã đủ 9 ảnh và không đọc được ảnh bìa cũ để cất lại — không đổi')
        const buf = await taiAnh(anhCuUrl)
        anhCuUrl = await (pt.kho || khoTep()).luu(`anh-bia/${schemaCua(prisma)}/bia-cu/${o.itemId}-${Date.now()}.${kieuAnh(buf) === 'image/png' ? 'png' : 'jpg'}`, buf, kieuAnh(buf))
    }
    const tep = await taiAnh(c.bia.url)
    const { imageId } = await svc.uploadImage(tep, kieuAnh(tep))

    // Giữ chỗ + cất danh sách ảnh cũ TRƯỚC khi sửa bài. Trần và trùng bài xét ngay trong câu ghi.
    const giu: any[] = await prisma.$queryRawUnsafe(
        `INSERT INTO "AnhBiaTrenSan" ("channelId", "itemId", "productId", sku, ten, "khungId", "khungTen", "denNgay", "anhCu", "anhCuUrl", "tyLe", "anhBiaUrl", "anhBiaId", "trangThai", nguoi)
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, 'dang-doi', $14
         WHERE (SELECT count(*) FROM "AnhBiaTrenSan" WHERE "trangThai" IN ${DANG_TREO}) < ${TRAN_THU}
         ON CONFLICT ("channelId", "itemId") DO UPDATE SET "productId" = EXCLUDED."productId", sku = EXCLUDED.sku, ten = EXCLUDED.ten,
            "khungId" = EXCLUDED."khungId", "khungTen" = EXCLUDED."khungTen", "denNgay" = EXCLUDED."denNgay", "anhCu" = EXCLUDED."anhCu",
            "anhCuUrl" = EXCLUDED."anhCuUrl", "tyLe" = EXCLUDED."tyLe", "anhBiaUrl" = EXCLUDED."anhBiaUrl", "anhBiaId" = EXCLUDED."anhBiaId",
            "trangThai" = 'dang-doi', "ghiChu" = NULL, nguoi = EXCLUDED.nguoi, "updatedAt" = now()
         WHERE "AnhBiaTrenSan"."trangThai" IN ('da-tra', 'loi')
         RETURNING "itemId"`,
        o.channelId, o.itemId, c.productId, c.sku, c.song.ten, c.bia.khung.id, c.bia.khung.ten, k?.denNgay || null,
        JSON.stringify(c.song.anh), anhCuUrl, c.song.tyLe, c.bia.url, imageId, o.nguoi)
    if (!giu.length) {
        const cu = await docDong(prisma, o.channelId, o.itemId)
        if (cu && DANG_TREO.includes(`'${cu.trangThai}'`)) throw new LoiKhungAnh('Bài này đang treo khung rồi — trả ảnh cũ trước nếu muốn đổi khung khác', 409)
        throw new LoiKhungAnh(`Đang thử nên chỉ treo tối đa ${TRAN_THU} bài cùng lúc — trả bớt ảnh cũ rồi đổi tiếp`, 409)
    }

    const { anh } = anhSauKhiDoi(c.song.anh, imageId)
    try {
        const sau: string[] = await svc.updateItemImages(o.itemId, anh, c.song.tyLe)
        // Shopee trả danh sách ảnh sau khi sửa; mã ảnh bìa đổi khác mã mình gửi thì nhớ theo Shopee, để lúc trả còn nhận ra
        await datTrangThai(prisma, o.channelId, o.itemId, 'da-doi', null, sau[0] && !c.song.anh.includes(sau[0]) ? sau[0] : undefined)
    } catch (e: any) {
        if (tuChoiRo(e)) {
            await datTrangThai(prisma, o.channelId, o.itemId, 'loi', chuLoi(e))
            throw new LoiKhungAnh(`Shopee không cho đổi ảnh bài này: ${chuLoi(e)}`)
        }
        // đứt mạng sau khi gửi ⇒ hỏi lại Shopee xem ảnh đã lên chưa
        const song = await docBaiSong(svc, o.itemId).catch(() => null)
        if (song?.anh[0] === imageId) await datTrangThai(prisma, o.channelId, o.itemId, 'da-doi', null)
        else {
            await datTrangThai(prisma, o.channelId, o.itemId, 'khong-ro', chuLoi(e))
            throw new LoiKhungAnh(`Mất kết nối lúc đổi ảnh, chưa rõ Shopee đã nhận chưa (${chuLoi(e)}). Mở bài trên Shopee xem, rồi bấm «Trả ảnh cũ» để đưa về như trước.`, 502)
        }
    }
    return (await docDong(prisma, o.channelId, o.itemId))!
}

// ─── Trả lại ────────────────────────────────────────────────────────────────────

/** Trả ảnh bìa cũ MỘT bài. Làm lại bao nhiêu lần cũng được: không còn ảnh khung ở vị trí bìa thì không ghi gì. */
export async function traAnhBia(prisma: any, o: { channelId: string; itemId: string }, pt: PhuThuoc = {}): Promise<DongDoi> {
    await damBaoBang(prisma)
    const ch = await kenhShopee(prisma, o.channelId)
    const nhan: any[] = await prisma.$queryRawUnsafe(
        `UPDATE "AnhBiaTrenSan" SET "trangThai" = 'dang-tra', "updatedAt" = now() WHERE "channelId" = $1 AND "itemId" = $2
           AND ("trangThai" IN ('da-doi', 'khong-ro') OR ("trangThai" IN ('dang-doi', 'dang-tra') AND "updatedAt" < now() - interval '${QUA_HAN_PHUT} minutes'))
         RETURNING *`, o.channelId, o.itemId)
    if (!nhan.length) {
        const cu = await docDong(prisma, o.channelId, o.itemId)
        if (!cu) throw new LoiKhungAnh('Bài này chưa từng đổi ảnh bìa', 404)
        if (cu.trangThai === 'da-tra' || cu.trangThai === 'loi') return cu
        throw new LoiKhungAnh('Bài này đang được xử lý — chờ vài phút rồi thử lại', 409)
    }
    const d = dong(nhan[0])
    const xong = async (ghiChu: string | null) => { await datTrangThai(prisma, d.channelId, d.itemId, 'da-tra', ghiChu); return (await docDong(prisma, d.channelId, d.itemId))! }
    try {
        const svc = await (pt.moDichVu || moDichVuShopee)(prisma, ch)
        const song = await docBaiSong(svc, d.itemId)
        if (!song || /DELETE/.test(song.trangThai)) return await xong('Bài đã bị xoá trên Shopee — không có gì để trả')
        const anh = anhSauKhiTra(song.anh, d.anhBiaId, d.anhCu)
        if (!anh) return await xong('Ảnh bìa trên Shopee không còn là ảnh khung — giữ nguyên, không đụng')
        if (!anh.length) throw new Error('bài không còn ảnh nào khác để làm ảnh bìa')
        try {
            await svc.updateItemImages(d.itemId, anh, song.tyLe)
        } catch (e: any) {
            // mã ảnh bìa cũ không còn dùng được ⇒ nạp lại từ bản đã cất
            if (!tuChoiRo(e) || song.anh.includes(d.anhCu[0]!) || !d.anhCuUrl) throw e
            const buf = await (pt.taiAnh || taiAnhVe)(d.anhCuUrl)
            const { imageId } = await svc.uploadImage(buf, kieuAnh(buf))
            await svc.updateItemImages(d.itemId, [imageId, ...anh.slice(1)], song.tyLe)
        }
        return await xong(null)
    } catch (e: any) {
        // còn treo khung (hoặc chưa rõ) ⇒ về lại 'da-doi' để bấm / nhịp sau làm tiếp
        await datTrangThai(prisma, d.channelId, d.itemId, 'da-doi', `Chưa trả được ảnh cũ: ${chuLoi(e)}`)
        throw new LoiKhungAnh(`Chưa trả được ảnh cũ: ${chuLoi(e)}`, 502)
    }
}

/** Khung của dòng đã hết ngày chưa — theo ngày HIỆN TẠI của khung (chủ shop có thể kéo dài mùa), khung đã xoá thì theo ngày lúc đổi. */
export function hetKhung(denNgay: string | null | undefined, homNay: string): boolean {
    return !!denNgay && laNgay(denNgay) && denNgay < homNay
}

export async function traAnhHetKhung(prisma: any, pt: PhuThuoc = {}, o: { homNay?: string; gio?: number; hetHanLuc?: number } = {}): Promise<{ tra: number; hong: string[] }> {
    const homNay = o.homNay || ngayVN()
    const ds: DongDoi[] = (await prisma.$queryRawUnsafe(`SELECT * FROM "AnhBiaTrenSan" WHERE "trangThai" IN ${DANG_TREO} ORDER BY "updatedAt" LIMIT 200`)).map(dong)
    let tra = 0
    const hong: string[] = []
    for (const d of ds) {
        if (o.hetHanLuc && Date.now() > o.hetHanLuc) break
        const k = d.khungId ? await docMotKhung(prisma, d.khungId) : null
        if (!hetKhung(k ? k.denNgay : d.denNgay, homNay)) continue
        try { await traAnhBia(prisma, d, pt); tra++ } catch (e: any) { hong.push(`${d.sku || d.itemId}: ${chuLoi(e)}`) }
    }
    // mỗi ngày nhắc một lần (nhịp 9 giờ sáng VN), không kêu mỗi giờ
    if (hong.length && (o.gio ?? gioVN()) === 9) {
        await guiTinPilot(prisma, 'Shopee Pilot', `Còn ${hong.length} bài Shopee chưa trả được ảnh bìa cũ`,
            `Khung đã hết ngày nhưng ảnh bìa chưa đổi lại. Mở Khung Ảnh Theo Mùa → «Hàng đang bán» để bấm trả. ${hong.slice(0, 3).join(' · ')}`.slice(0, 500), pt.guiDay)
    }
    return { tra, hong }
}
const gioVN = () => new Date(Date.now() + 7 * 3600_000).getUTCHours()

/** Nhịp ngoài (cron/tick), mỗi giờ: dò bằng kết nối registry, cửa hàng không treo khung nào thì không mở client riêng. */
export async function nhipTraAnhBia(nganSachMs = 30_000): Promise<string> {
    const hetHanLuc = Date.now() + nganSachMs
    const ra: string[] = []
    const stores: any[] = await (registryPrisma as any).store.findMany({ where: { status: 'active' }, select: { schema: true, code: true } })
    for (const s of stores) {
        const sc = String(s.schema || '')
        if (!/^[a-z0-9_]+$/.test(sc)) continue
        if (Date.now() > hetHanLuc) { ra.push('het-gio'); break }
        try {
            const co: any[] = await (registryPrisma as any).$queryRawUnsafe(`SELECT to_regclass($1) IS NOT NULL AS co`, `"${sc}"."AnhBiaTrenSan"`)
            if (!co[0]?.co) continue
            const n: any[] = await (registryPrisma as any).$queryRawUnsafe(`SELECT count(*)::int AS n FROM "${sc}"."AnhBiaTrenSan" WHERE "trangThai" IN ${DANG_TREO}`)
            if (!(Number(n[0]?.n) > 0)) continue
            const kq = await traAnhHetKhung(getStorePrisma(sc), {}, { hetHanLuc })
            if (kq.tra || kq.hong.length) console.log(`[DoiAnhBia] ${s.code}: trả ${kq.tra} bài${kq.hong.length ? `, HỎNG ${kq.hong.join(' | ')}` : ''}`)
            ra.push(`${s.code}:${kq.tra}/${kq.hong.length}`)
        } catch (e: any) {
            console.error(`[DoiAnhBia] ${s.code}: lỗi — ${chuLoi(e)}`)
            ra.push(`${s.code}:loi`)
        }
    }
    return ra.join(' ') || 'khong-co-gi'
}
