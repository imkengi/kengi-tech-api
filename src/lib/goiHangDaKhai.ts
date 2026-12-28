import { matKetNoi, tenSan, type KenhGon } from './banHangAi'
import { docKichThuocTuChiTiet } from './kichThuocGoiTikTok'
import { moDichVuShopee } from './shopeeTuQuan'
import { moDichVuTikTok } from './tiktokPilot'

/* ═══ CÂN NẶNG + KÍCH THƯỚC GÓI ĐÃ KHAI TRÊN SÀN (29/12/2026) ═════════════════════════════════════════════════════════════
 * Đăng lên sàn nào cũng bắt khai cân nặng gói, mà mặt hàng trong Kengi không có số đó. Mã đang bán ở gian khác thì số người đã cân nằm
 * sẵn trên sàn ⇒ đọc lại đúng số đó. Không gian nào khai thì nói là không có, KHÔNG ước lượng: khai nhẹ hơn thật là shop chịu cước chênh. */

/** Trùng tên tham số của ba công cụ đăng hàng, để AI chép thẳng sang */
export interface SoDoGoi { can_nang_gram: number | null; dai_cm: number | null; rong_cm: number | null; cao_cm: number | null }
export interface GoiDaKhai extends SoDoGoi { gian: string; ma: string; luuY?: string }

const so = (v: unknown): number | null => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null }

/** get_item_base_info: weight là CHỮ, đơn vị kg; dimension đơn vị cm; chưa khai thì Shopee trả 0 */
export function goiTuShopee(it: any): SoDoGoi {
    const kg = so(it?.weight), d = it?.dimension || {}
    return { can_nang_gram: kg === null ? null : Math.round(kg * 1000), dai_cm: so(d.package_length), rong_cm: so(d.package_width), cao_cm: so(d.package_height) }
}

/** Mỗi tin là một lời gọi sàn; quá số này thì cũng chỉ đọc lại cùng một con số */
const TRAN_TIN = 4

export async function docGoiDaKhai(
    prisma: any, p: { id: string; sku?: string | null }, mo: { shopee: (prisma: any, ch: any) => Promise<any>; tiktok: (prisma: any, ch: any) => Promise<any> } = { shopee: moDichVuShopee, tiktok: moDichVuTikTok },
): Promise<{ khai: GoiDaKhai[]; khongDoc: string[] }> {
    const anhXa: any[] = await prisma.skuMapping.findMany({ where: { productId: p.id, bundleId: null }, select: { platformSku: true, conversionRate: true } })
    const heSo = new Map(anhXa.map(m => [String(m.platformSku).toLowerCase(), Number(m.conversionRate) || 1]))
    const ma = [...new Set([p.sku, ...anhXa.map(m => m.platformSku)].map(s => String(s || '').trim()).filter(Boolean))]
    const tin: any[] = await prisma.onlineProduct.findMany({
        where: { platform: { in: ['shopee', 'tiktok'] }, OR: [{ localProductId: p.id }, ...ma.map(s => ({ sku: { equals: s, mode: 'insensitive' } }))] },
        select: { platform: true, platformProductId: true, sku: true, channelId: true }, orderBy: { updatedAt: 'desc' }, take: 40,
    })
    const kenh = new Map<string, any>((await prisma.onlineChannel.findMany({ where: { id: { in: [...new Set(tin.map(t => t.channelId))] } } })).map((k: any) => [k.id, k]))

    const khai: GoiDaKhai[] = [], khongDoc = new Set<string>()
    let daDoc = 0
    for (const t of tin) {
        const k = kenh.get(t.channelId)
        if (!k) continue
        const gian = `${k.name} (${tenSan(t.platform)})`
        if (matKetNoi({ platform: t.platform, coToken: !!k.accessToken, tokenHetHan: k.tokenExpiresAt || null } as KenhGon)) { khongDoc.add(`${gian}: mất kết nối`); continue }
        if (daDoc >= TRAN_TIN) break
        daDoc++
        try {
            const dv = await (t.platform === 'shopee' ? mo.shopee : mo.tiktok)(prisma, k)
            let goi: SoDoGoi, coPhanLoai: boolean
            if (t.platform === 'shopee') {
                const it = (await dv.getItemBaseInfo([Number(t.platformProductId)]))[0]
                goi = goiTuShopee(it); coPhanLoai = it?.has_model === true
            } else {
                const d = docKichThuocTuChiTiet(await dv.getProductDetail(String(t.platformProductId)))
                goi = { can_nang_gram: d.canNangGram, dai_cm: d.dai, rong_cm: d.rong, cao_cm: d.cao }; coPhanLoai = d.soPhanLoaiCoSoRieng > 0
            }
            if (Object.values(goi).every(x => x === null)) continue
            const n = heSo.get(String(t.sku || '').toLowerCase()) ?? 1
            const luuY = [n !== 1 && `gian này bán gói ${n} đơn vị kho — số đo của cả gói, không dùng cho hàng lẻ`, coPhanLoai && 'sản phẩm có phân loại — số khai chung, từng phân loại có thể khác'].filter(Boolean).join('; ')
            khai.push({ gian, ma: String(t.sku || t.platformProductId), ...goi, ...(luuY ? { luuY } : {}) })
        } catch (e: any) { khongDoc.add(`${gian}: ${String(e?.message || e).slice(0, 160)}`) }
    }
    return { khai, khongDoc: [...khongDoc] }
}

/** Số để chép sang công cụ đăng hàng: chỉ lấy từ tin bán đúng hàng lẻ, không phân loại; ưu tiên tin khai đủ cả kích thước.
 *  Các gian khai cân nặng lệch nhau hơn 20% ⇒ không chọn thay người. */
export function chonSoDo(khai: GoiDaKhai[]): { soDo: SoDoGoi | null; lech: boolean } {
    const ds = khai.filter(k => !k.luuY && k.can_nang_gram !== null), can = ds.map(k => k.can_nang_gram!)
    if (!ds.length) return { soDo: null, lech: false }
    if (Math.max(...can) > Math.min(...can) * 1.2) return { soDo: null, lech: true }
    const { can_nang_gram, dai_cm, rong_cm, cao_cm } = ds.find(k => k.dai_cm && k.rong_cm && k.cao_cm) || ds[0]!
    return { soDo: { can_nang_gram, dai_cm, rong_cm, cao_cm }, lech: false }
}
