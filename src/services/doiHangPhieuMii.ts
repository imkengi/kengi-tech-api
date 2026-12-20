/**
 * ĐỔI HÀNG TRÊN PHIẾU SHOPEE MII ĐÃ LÊN (20/12/2026) — POST /admin/mii-doi-hang-phieu.
 *
 * «Đổi nối» ở tab Shopee MII chỉ có tác dụng với đơn CHƯA lên phiếu. Phiếu lập lúc còn nối nhầm vẫn mang hàng cũ: kho trừ nhầm mã, và
 * hoá đơn điện tử sẽ ra sai tên hàng. Chỗ này đưa các phiếu đó về đúng mặt hàng ĐANG nối tay của mã phân loại.
 *
 * Mỗi phiếu một giao dịch CSDL: dòng phiếu, dòng đơn online, thẻ kho xuất của phiếu, tồn của hai mã. Thẻ kho đổi TẠI CHỖ chứ không ghi
 * thêm cặp điều chỉnh: huỷ đơn và nhận kiện trả cộng lại kho theo chính thẻ xuất của phiếu (huyDonMii, congKhoKhiHangVeNguyenVen).
 * Mỗi phiếu đổi để lại một dòng AuditLog đủ để đổi ngược.
 *
 * KHÔNG đụng: tiền trên phiếu, nợ S-Retail, bút toán. Giá vốn trên sổ vẫn theo mã cũ; `giaVonLech` là phần chênh để báo.
 */
import * as M from '../lib/miiShopee'
import { moTaLoi } from '../lib/gomLoi'
import { ngayVN, ngayVNCuaMoc } from '../lib/vnTime'
import { PHU_THUOC_THAT, type PhuThuocMii } from './miiShopee'

type SP = any
type Phu = Pick<PhuThuocMii, 'chinhTon' | 'docKhoaSo'>

export interface PhieuDoiHang { soPhieu: string; ngay: string | null; soLuong: number; lyDo?: string }
export interface KetQuaDoiHang {
    modelId: string
    sang: { sku: string; ten: string }
    /** Phiếu sẽ đổi (chạy thử) / đã đổi (ghi). */
    doi: PhieuDoiHang[]
    boQua: PhieuDoiHang[]
    ton: { sku: string; ten: string; truoc: number; sau: number }[]
    /** Giá vốn trên sổ cao hơn (+) / thấp hơn (−) so với mặt hàng mới, tính theo giá vốn hiện tại. */
    giaVonLech: number
    loiGhi?: { soPhieu: string; loi: string }[]
}

interface Viec {
    phieuId: string; soPhieu: string; ghiChu: string; ngay: string | null; soLuong: number
    cuId: string; dongPhieuId: string; dongDonId: string; theId: string; theGhiChu: string
}

interface KeHoach { moi: { id: string; sku: string; name: string }; viec: Viec[]; boQua: PhieuDoiHang[] }

async function lapViec(sp: SP, modelId: string, phu: Phu): Promise<KeHoach | { loi: string }> {
    const nut = await sp.skuMapping.findUnique({
        where: { platformSku_platform: { platformSku: modelId, platform: M.NEN_TANG_MII } },
        select: { bundleId: true, conversionRate: true, product: { select: { id: true, sku: true, name: true, bundleId: true, mergedIntoId: true, productType: true } } },
    })
    const moi = nut?.product
    if (!moi) return { loi: 'mã phân loại này chưa được nối tay với mặt hàng nào' }
    if (nut.bundleId || moi.bundleId || moi.mergedIntoId || moi.productType === 'service') return { loi: `«${moi.sku}» là combo, mã đã gộp hoặc dịch vụ — không đổi được bằng lệnh này` }

    const don: any[] = await sp.onlineOrder.findMany({
        where: { platform: M.NEN_TANG_MII, items: { some: { externalItemId: modelId } } },
        select: { orderNumber: true, stockDeducted: true, khoMeTruLuc: true, items: { select: { id: true, externalItemId: true, productId: true, quantity: true } } },
    })
    const phieu: any[] = await sp.transaction.findMany({
        where: { receiptNumber: { in: don.map(d => `ONLINE-${d.orderNumber}`) } },
        select: {
            id: true, receiptNumber: true, status: true, notes: true, transactionDate: true,
            items: { select: { id: true, productId: true, quantity: true, baseQuantity: true } },
        },
    })
    const so = phieu.map(t => t.receiptNumber)
    const the: any[] = await sp.inventoryTransaction.findMany({ where: { referenceId: { in: so }, type: 'out' }, select: { id: true, referenceId: true, productId: true, quantity: true, note: true } })
    const hoaDon: any[] = await sp.eInvoice.findMany({ where: { transactionId: { in: phieu.map(t => t.id) } }, select: { transactionId: true } })
    const phieuTra: any[] = await sp.returnOrder.findMany({
        where: { originalInvoice: { in: [...so, ...don.map(d => d.orderNumber)] }, status: { notIn: ['rejected', 'cancelled'] } }, select: { originalInvoice: true },
    })
    const khoa = await phu.docKhoaSo(sp)

    const donTheoSo = new Map(don.map(d => [`ONLINE-${d.orderNumber}`, d]))
    const coHoaDon = new Set(hoaDon.map(h => h.transactionId))
    const coTra = new Set(phieuTra.map(r => String(r.originalInvoice).replace(/^ONLINE-/, '')))
    const heSo = Number(nut.conversionRate) > 0 ? Number(nut.conversionRate) : 1
    const viec: Viec[] = [], boQua: PhieuDoiHang[] = []
    for (const t of phieu) {
        const d = donTheoSo.get(t.receiptNumber)
        const sai = d.items.filter((i: any) => i.externalItemId === modelId && i.productId !== moi.id)
        if (!sai.length) continue
        const cu = sai[0], soLuong = Math.round(cu.quantity * heSo), ngay = ngayVNCuaMoc(t.transactionDate)
        const dong = t.items.filter((i: any) => i.productId === cu.productId && i.quantity === cu.quantity && i.baseQuantity === soLuong)
        const xuat = the.filter(x => x.referenceId === t.receiptNumber && x.productId === cu.productId)
        const lyDo = t.status === 'voided' || t.status === 'returned' ? 'phiếu đã huỷ hoặc đã trả'
            : coHoaDon.has(t.id) ? 'đã có hoá đơn điện tử'
            : coTra.has(d.orderNumber) ? 'đã có phiếu trả hàng'
            : khoa && (!ngay || ngay <= khoa) ? `phiếu ngày ${ngay} nằm trong kỳ đã khoá sổ (tới ${khoa})`
            : !d.stockDeducted || d.khoMeTruLuc ? 'đơn chưa trừ kho, hoặc trừ ở kho mẹ'
            : sai.length > 1 || dong.length !== 1 || xuat.length !== 1 || xuat[0].quantity !== -soLuong ? 'dòng đơn, dòng phiếu và thẻ kho không khớp nhau'
            : null
        if (lyDo) { boQua.push({ soPhieu: t.receiptNumber, ngay, soLuong, lyDo }); continue }
        viec.push({
            phieuId: t.id, soPhieu: t.receiptNumber, ghiChu: t.notes || '', ngay, soLuong,
            cuId: cu.productId, dongPhieuId: dong[0].id, dongDonId: cu.id, theId: xuat[0].id, theGhiChu: xuat[0].note || '',
        })
    }
    return { moi, viec, boQua }
}

const docHang = async (sp: SP, ids: string[]): Promise<Map<string, any>> =>
    new Map((await sp.product.findMany({ where: { id: { in: ids } }, select: { id: true, sku: true, name: true, stock: true, costPrice: true } })).map((p: any) => [p.id, p]))

const tomTat = (modelId: string, { moi, viec, boQua }: KeHoach, hang: Map<string, any>, sau: (p: any) => number): KetQuaDoiHang => ({
    modelId, sang: { sku: moi.sku, ten: moi.name },
    doi: viec.map(v => ({ soPhieu: v.soPhieu, ngay: v.ngay, soLuong: v.soLuong })), boQua,
    ton: [...hang.values()].map(p => ({ sku: p.sku, ten: p.name, truoc: p.stock, sau: sau(p) })),
    giaVonLech: Math.round(viec.reduce((s, v) => s + v.soLuong * ((hang.get(v.cuId)?.costPrice || 0) - (hang.get(moi.id)?.costPrice || 0)), 0)),
})

/** Chạy thử, CHỈ ĐỌC. */
export async function xemDoiHangPhieuMii(sp: SP, modelId: string, phu: Phu = PHU_THUOC_THAT): Promise<KetQuaDoiHang | { loi: string }> {
    const kh = await lapViec(sp, modelId, phu)
    if ('loi' in kh) return kh
    const { moi, viec } = kh
    const hang = await docHang(sp, [...new Set([...viec.map(v => v.cuId), moi.id])])
    return tomTat(modelId, kh, hang, p => p.stock + viec.reduce((s, v) => s + (p.id === v.cuId ? v.soLuong : 0) - (p.id === moi.id ? v.soLuong : 0), 0))
}

/** GHI. `soPhieu` + `sangSku` là con số chủ shop đã gật; khác thực tế lúc này ⇒ `lech`, không ghi gì. */
export async function doiHangPhieuMii(
    sp: SP, o: { modelId: string; soPhieu: number; sangSku: string }, phu: Phu = PHU_THUOC_THAT,
): Promise<KetQuaDoiHang | { loi: string; lech?: true }> {
    const kh = await lapViec(sp, o.modelId, phu)
    if ('loi' in kh) return kh
    const { moi, viec } = kh
    if (moi.sku !== o.sangSku || viec.length !== o.soPhieu) {
        return { lech: true, loi: `lúc này là ${viec.length} phiếu đổi sang «${moi.sku}», khác con số đã duyệt (${o.soPhieu} phiếu sang «${o.sangSku}») — chưa đổi gì` }
    }
    const ids = [...new Set([...viec.map(v => v.cuId), moi.id])]
    const truoc = await docHang(sp, ids)
    const loiGhi: { soPhieu: string; loi: string }[] = []
    for (const v of viec) {
        const skuCu = truoc.get(v.cuId)?.sku
        try {
            await sp.$transaction(async (tx: SP) => {
                // Giành phiếu TRƯỚC: huỷ đơn / trả hàng cũng cập nhật dòng này rồi mới đọc thẻ kho ⇒ hai bên nối đuôi nhau
                const gianh = await tx.transaction.updateMany({
                    where: { id: v.phieuId, status: { notIn: ['voided', 'returned'] } },
                    data: { notes: [v.ghiChu, `Đổi hàng ${ngayVN().split('-').reverse().join('/')}: ${skuCu} → ${moi.sku}`].filter(Boolean).join(' — ') },
                })
                if (gianh.count !== 1) throw new Error('phiếu vừa bị huỷ')
                if (await tx.eInvoice.count({ where: { transactionId: v.phieuId } })) throw new Error('phiếu vừa có hoá đơn điện tử')
                const dem = [
                    await tx.transactionItem.updateMany({ where: { id: v.dongPhieuId, productId: v.cuId }, data: { productId: moi.id, productName: moi.name, sku: moi.sku } }),
                    await tx.onlineOrderItem.updateMany({ where: { id: v.dongDonId, productId: v.cuId }, data: { productId: moi.id, sku: moi.sku } }),
                    await tx.inventoryTransaction.updateMany({
                        where: { id: v.theId, productId: v.cuId, quantity: -v.soLuong },
                        data: { productId: moi.id, productName: moi.name, productSku: moi.sku, note: `${v.theGhiChu} — trước ghi nhầm ${skuCu}` },
                    }),
                ]
                if (dem.some(x => x.count !== 1)) throw new Error('dữ liệu phiếu vừa đổi')
                await phu.chinhTon(tx, v.cuId, null, v.soLuong, 'Phiếu Shopee MII ghi nhầm hàng')
                await phu.chinhTon(tx, moi.id, null, -v.soLuong, 'Phiếu Shopee MII ghi nhầm hàng')
                await tx.auditLog.create({
                    data: {
                        userName: 'admin (sửa phiếu Shopee MII)', action: 'mii-doi-hang-phieu', entity: 'Transaction', entityId: v.phieuId,
                        details: JSON.stringify({ soPhieu: v.soPhieu, soLuong: v.soLuong, tu: { id: v.cuId, sku: skuCu }, sang: { id: moi.id, sku: moi.sku } }),
                    },
                })
            }, { timeout: 30_000 })
        } catch (e) { loiGhi.push({ soPhieu: v.soPhieu, loi: moTaLoi(e) }) }
    }
    const hong = new Set(loiGhi.map(l => l.soPhieu))
    const sau = await docHang(sp, ids)
    return { ...tomTat(o.modelId, { ...kh, viec: viec.filter(v => !hong.has(v.soPhieu)) }, truoc, p => sau.get(p.id)?.stock), loiGhi }
}
