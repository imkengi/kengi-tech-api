import { ToolError } from './mcpTypes'
import { matKetNoi, tenSan, type KenhGon } from './banHangAi'
import { moDichVuShopee } from './shopeeTuQuan'
import { moDichVuTikTok } from './tiktokPilot'

/* ═══ BÀI ĐĂNG ĐANG HIỆN TRÊN SÀN (29/12/2026) — chỉ đọc ═══════════════════════════════════════════════════════════════
 * Khách kiện «khác mô tả», «không đúng mẫu» thì phải so với đúng chữ và ảnh khách đã đọc trên gian. Mô tả trong Kengi là bản khác:
 * hàng đăng tay, hoặc sửa mô tả trong Kengi mà chưa đẩy lên, là hai bên nói hai đằng. */

export interface BaiDang { ten: string; trangThai: string; moTa: string; thuocTinh: string[]; phanLoai: string[]; gia: number | null; anh: string[] }

const so = (v: unknown): number | null => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null }
const goi = (ten: unknown, gt: unknown[]): string | null => { const g = gt.map(x => String(x ?? '').trim()).filter(Boolean); return String(ten ?? '').trim() && g.length ? `${String(ten).trim()}: ${g.join(', ')}` : null }
const coChu = (x: string | null): x is string => !!x
/** «7 Inch (MA7) — 206.000đ»: phân loại nào là mã nào trong kho, khỏi phải đoán */
const phan = (ten: unknown, sku: unknown, gia: number | null): string | null => { const t = String(ten ?? '').trim(), m = String(sku ?? '').trim(); return t ? `${t}${m ? ` (${m})` : ''}${gia ? ` — ${gia.toLocaleString('vi-VN')}đ` : ''}` : null }

const THUC_THE: Record<string, string> = { nbsp: ' ', lt: '<', gt: '>', quot: '"', '#39': '\'', amp: '&' }
export const chuTuHtml = (h: unknown): string => String(h ?? '')
    .replace(/<\s*(?:br|\/p|\/li|\/h\d|\/div|\/tr)\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&(nbsp|lt|gt|quot|#39|amp);/gi, (_, k: string) => THUC_THE[k.toLowerCase()]!)
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()

/** get_item_base_info. Mô tả «mở rộng» (chữ xen ảnh) nằm ở description_info, khi đó `description` để trống */
export function baiTuShopee(it: any, phanLoai: { name: string; sku?: string; giaHienTai?: number }[] = []): BaiDang {
    const doan: any[] = it?.description_info?.extended_description?.field_list || []
    const p = it?.price_info?.[0]
    return {
        ten: String(it?.item_name || ''), trangThai: String(it?.item_status || ''),
        moTa: String(it?.description || '').trim() || doan.filter(d => d?.field_type === 'text').map(d => String(d.text || '')).join('\n').trim(),
        thuocTinh: (it?.attribute_list || []).map((a: any) => goi(a.original_attribute_name, (a.attribute_value_list || []).map((v: any) => `${v.original_value_name ?? ''}${v.value_unit ? ` ${v.value_unit}` : ''}`))).filter(coChu),
        phanLoai: phanLoai.map(m => phan(m.name, m.sku, so(m.giaHienTai))).filter(coChu), gia: so(p?.current_price) ?? so(p?.original_price),
        anh: [...(it?.image?.image_url_list || []), ...doan.filter(d => d?.field_type === 'image').map(d => d.image_info?.image_url)].map(x => String(x || '')).filter(Boolean),
    }
}

/** product/202309/products/{id} — mô tả là HTML */
export function baiTuTikTok(d: any): BaiDang {
    const skus: any[] = d?.skus || [], giaCua = (s: any) => so(s?.price?.sale_price) ?? so(s?.price?.tax_exclusive_price)
    return {
        ten: String(d?.title || ''), trangThai: String(d?.status || ''), moTa: chuTuHtml(d?.description),
        thuocTinh: (d?.product_attributes || []).map((a: any) => goi(a.name, (a.values || []).map((v: any) => v.name))).filter(coChu),
        phanLoai: skus.map(s => phan((s.sales_attributes || []).map((x: any) => x.value_name).filter(Boolean).join(' / '), s.seller_sku, giaCua(s))).filter(coChu), gia: giaCua(skus[0]),
        anh: (d?.main_images || []).map((x: any) => String(x?.urls?.[0] || '')).filter(Boolean),
    }
}

/** Một lần xem ảnh: `tu` = từ ảnh thứ mấy (đếm từ 1). Còn ảnh chưa xem thì nói rõ, để không ai kết luận «bài không có ảnh mẫu này» khi mới xem vài ảnh đầu. */
export function lanXemAnh(anh: string[], tu: unknown, moiLan: number): { anh: number; url: string }[] & { con?: string } {
    const dau = Math.min(Math.max(anh.length, 1), Math.max(1, Math.floor(Number(tu)) || 1)) - 1
    const lan: { anh: number; url: string }[] & { con?: string } = anh.slice(dau, dau + moiLan).map((url, i) => ({ anh: dau + i + 1, url }))
    const con = anh.length - dau - lan.length
    if (con > 0) lan.con = `Còn ${con} ảnh chưa xem — gọi lại với tu_anh: ${dau + lan.length + 1}. Đừng kết luận «bài không có ảnh mẫu này» khi chưa xem hết`
    return lan
}

export interface TinTim { ma: string; ten: string; sku: string | null }

/** Các bài của một mã trên một gian. `q` = SKU trên sàn, SKU trong kho, hoặc mã bài đăng. Bài mang đúng SKU đó đứng trước.
 *  Bài có nhiều phân loại thì danh mục KHÔNG giữ mã từng phân loại ⇒ lần theo dòng đơn đã bán: Shopee ghi mã bài, TikTok chỉ có tên bài.
 *  Tên ở dòng đơn Shopee kèm « [phân loại]» phía sau. */
export async function timBaiDang(prisma: any, kenhId: string, q: string): Promise<TinTim[]> {
    const bang = { equals: q, mode: 'insensitive' as const }
    const hang = await prisma.product.findFirst({ where: { OR: [{ sku: bang }, { barcode: q }] }, select: { id: true, sku: true } })
    const noi: any[] = await prisma.skuMapping.findMany({ where: { OR: [{ platformSku: bang }, ...(hang ? [{ productId: hang.id }] : [])] }, select: { platformSku: true, productId: true } })
    const idHang = [...new Set([hang?.id, ...noi.map(m => m.productId)].filter(Boolean))]
    const sku = [...new Set([q, hang?.sku, ...noi.map(m => m.platformSku)].map(s => String(s || '').trim()).filter(Boolean))]
    const theoSku = sku.map(s => ({ sku: { equals: s, mode: 'insensitive' as const } }))
    const doc = (OR: any[]): Promise<any[]> => prisma.onlineProduct.findMany({ where: { channelId: kenhId, OR }, select: { platformProductId: true, name: true, sku: true }, orderBy: { updatedAt: 'desc' }, take: 10 })
    let tin = await doc([{ platformProductId: q }, ...(idHang.length ? [{ localProductId: { in: idHang } }] : []), ...theoSku])
    if (!tin.length) {
        const dong: any[] = await prisma.onlineOrderItem.findMany({ where: { OR: theoSku, onlineOrder: { channelId: kenhId } }, select: { externalItemId: true, productName: true }, orderBy: { onlineOrder: { createdAt: 'desc' } }, take: 30 })
        const maBai = [...new Set(dong.map(d => d.externalItemId).filter(Boolean))], ten = [...new Set(dong.flatMap(d => [String(d.productName || ''), String(d.productName || '').replace(/ \[[^\]]*\]$/, '')]).filter(Boolean))]
        if (maBai.length || ten.length) tin = await doc([{ platformProductId: { in: maBai } }, { name: { in: ten } }])
    }
    const dung = (t: any) => t.platformProductId === q || String(t.sku || '').toLowerCase() === q.toLowerCase()
    return [...tin.filter(dung), ...tin.filter(t => !dung(t))].map(t => ({ ma: String(t.platformProductId), ten: t.name, sku: t.sku || null }))
}

export type MoSan = { shopee: (prisma: any, ch: any) => Promise<any>; tiktok: (prisma: any, ch: any) => Promise<any> }

export async function docBaiDang(prisma: any, k: KenhGon, ma: string, mo: MoSan = { shopee: moDichVuShopee, tiktok: moDichVuTikTok }): Promise<BaiDang> {
    const gian = `«${k.name}» (${tenSan(k.platform)})`
    if (matKetNoi(k)) throw new ToolError(`Gian ${gian} đang mất kết nối — mở bài đăng trên trang của sàn`)
    const ch = await prisma.onlineChannel.findUnique({ where: { id: k.id } })
    try {
        if (k.platform === 'tiktok') return baiTuTikTok(await (await mo.tiktok(prisma, ch)).getProductDetail(ma))
        const dv = await mo.shopee(prisma, ch), it = (await dv.getItemBaseInfo([Number(ma)]))[0]
        if (!it) throw new ToolError(`${gian} không còn bài đăng ${ma} — có thể đã xoá`)
        return baiTuShopee(it, it.has_model ? await dv.getModelList(Number(ma)) : [])
    } catch (e: any) {
        if (e instanceof ToolError) throw e
        throw new ToolError(`Gian ${gian} không trả bài đăng ${ma}: ${String(e?.message || e).slice(0, 160)}`)
    }
}
