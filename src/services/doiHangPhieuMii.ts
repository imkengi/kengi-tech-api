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
 * KHÔNG đụng: tiền trên phiếu, nợ S-Retail, bút toán. Giá vốn trên sổ vẫn theo mã cũ; `giaVonLech` là phần chênh để báo, sửa bằng
 * suaGiaVonDoiHang (cuối tệp) — việc riêng, duyệt riêng.
 */
import { TIEN_TO_GIA_VON, TIEN_TO_GIA_VON_THEM } from '../lib/donHoanTienSan'
import * as M from '../lib/miiShopee'
import { moTaLoi } from '../lib/gomLoi'
import { ngayVN, ngayVNCuaMoc } from '../lib/vnTime'
import { PHU_THUOC_THAT, phieuTraMiiTu, type PhuThuocMii } from './miiShopee'

type SP = any
type Phu = Pick<PhuThuocMii, 'chinhTon' | 'docKhoaSo'>
const NHAT_KY = 'mii-doi-hang-phieu'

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

/** `dongDonId` null = đơn online của phiếu không còn (cron dọn xoá đơn đã xong sau 18 ngày). */
export interface ViecDoiHang {
    phieuId: string; soPhieu: string; ghiChu: string; soLuong: number
    cuId: string; dongPhieuId: string; dongDonId: string | null; theId: string; theGhiChu: string
}
interface Viec extends ViecDoiHang { ngay: string | null }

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

/** Đổi hàng MỘT phiếu trong MỘT giao dịch CSDL — dùng chung với services/doiHangPhieu. `ghiThem` chạy cuối, cùng giao dịch đó. */
export async function doiMotPhieu(
    sp: SP, v: ViecDoiHang, skuCu: string, moi: { id: string; sku: string; name: string },
    nhan: { nhatKy: string; nguoi: string; lyDoTon: string }, phu: Pick<Phu, 'chinhTon'>, ghiThem?: (tx: SP) => Promise<void>,
): Promise<void> {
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
            ...(v.dongDonId ? [await tx.onlineOrderItem.updateMany({ where: { id: v.dongDonId, productId: v.cuId }, data: { productId: moi.id, sku: moi.sku } })] : []),
            await tx.inventoryTransaction.updateMany({
                where: { id: v.theId, productId: v.cuId, quantity: -v.soLuong },
                data: { productId: moi.id, productName: moi.name, productSku: moi.sku, note: `${v.theGhiChu} — trước ghi nhầm ${skuCu}` },
            }),
        ]
        if (dem.some(x => x.count !== 1)) throw new Error('dữ liệu phiếu vừa đổi')
        await phu.chinhTon(tx, v.cuId, null, v.soLuong, nhan.lyDoTon)
        await phu.chinhTon(tx, moi.id, null, -v.soLuong, nhan.lyDoTon)
        await tx.auditLog.create({
            data: {
                userName: nhan.nguoi, action: nhan.nhatKy, entity: 'Transaction', entityId: v.phieuId,
                details: JSON.stringify({ soPhieu: v.soPhieu, soLuong: v.soLuong, tu: { id: v.cuId, sku: skuCu }, sang: { id: moi.id, sku: moi.sku } }),
            },
        })
        await ghiThem?.(tx)
    }, { timeout: 30_000 })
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
    const nhan = { nhatKy: NHAT_KY, nguoi: 'admin (sửa phiếu Shopee MII)', lyDoTon: 'Phiếu Shopee MII ghi nhầm hàng' }
    for (const v of viec) {
        try {
            await doiMotPhieu(sp, v, truoc.get(v.cuId)?.sku, moi, nhan, phu)
        } catch (e) { loiGhi.push({ soPhieu: v.soPhieu, loi: moTaLoi(e) }) }
    }
    const hong = new Set(loiGhi.map(l => l.soPhieu))
    const sau = await docHang(sp, ids)
    return { ...tomTat(o.modelId, { ...kh, viec: viec.filter(v => !hong.has(v.soPhieu)) }, truoc, p => sau.get(p.id)?.stock), loiGhi }
}

// ─── Giá vốn trên sổ của các phiếu đã đổi — POST /admin/mii-doi-hang-phieu/gia-von ───────────
//
// COGS-<phiếu> (Nợ 632 / Có 156) lập lúc phiếu còn mang mã cũ. Ghi THÊM ADJ-COGS-<phiếu> cho phần chênh, cùng ngày bút toán gốc, KHÔNG
// sửa bút toán gốc (như services/kiotvietRoiDong). Huỷ phiếu và nhận kiện trả đảo cả hai khoá (autoJournal, daoPhieuDonHoanTien).

export interface DongGiaVon { soPhieu: string; ngay: string; truoc: number; sau: number; lech: number }
export interface KetQuaGiaVon {
    ghi: DongGiaVon[]
    boQua: { soPhieu: string; lyDo: string }[]
    /** Giá vốn trên sổ giảm (+) / tăng (−) bao nhiêu. */
    tongLech: number
    loiGhi?: { soPhieu: string; loi: string }[]
}
interface ViecGiaVon extends DongGiaVon { phieuId: string; trangThai: string; ghiChu: string | null; goc: any; dienGiai: string; cachTinh: string }

const haiLe = (n: number) => Math.round(n * 100) / 100
const tien = (n: number) => `${n.toLocaleString('vi-VN', { maximumFractionDigits: 2 })}đ`
const gon = ({ soPhieu, ngay, truoc, sau, lech }: DongGiaVon): DongGiaVon => ({ soPhieu, ngay, truoc, sau, lech })
const tongLech = (ds: DongGiaVon[]) => haiLe(ds.reduce((s, v) => s + v.lech, 0))

async function lapGiaVon(sp: SP, phu: Pick<Phu, 'docKhoaSo'>): Promise<{ viec: ViecGiaVon[]; boQua: { soPhieu: string; lyDo: string }[] }> {
    const nhatKy: any[] = await sp.auditLog.findMany({ where: { action: NHAT_KY }, select: { entityId: true, details: true } })
    const doi = nhatKy.map(n => ({ phieuId: n.entityId, ...JSON.parse(n.details) }))
    const phieu: any[] = await sp.transaction.findMany({
        where: { id: { in: doi.map(d => d.phieuId) } },
        select: { id: true, receiptNumber: true, status: true, notes: true, items: { select: { productId: true, quantity: true, baseQuantity: true } } },
    })
    const khoaCua = (so: string) => [TIEN_TO_GIA_VON, TIEN_TO_GIA_VON_THEM].flatMap(t => [`${t}${so}`, `REV-${t}${so}`, `VOID-${t}${so}`])
    const butToan: any[] = await sp.journalEntry.findMany({
        where: { reference: { in: phieu.flatMap(t => khoaCua(t.receiptNumber)) } },
        select: { reference: true, date: true, amount: true, debitAccount: true, debitAccountName: true, creditAccount: true, creditAccountName: true, referenceType: true, branchId: true },
    })
    const theoKhoa = new Map(butToan.map(b => [b.reference, b]))
    const hang = await docHang(sp, [...new Set([...doi.flatMap(d => [d.tu.id, d.sang.id]), ...phieu.flatMap(t => t.items.map((i: any) => i.productId))])])
    const gia = (id: string): number => hang.get(id)?.costPrice ?? NaN   // hàng đã xoá ⇒ NaN ⇒ không khớp ⇒ để nguyên
    const khoa = await phu.docKhoaSo(sp)

    const viec: ViecGiaVon[] = [], boQua: { soPhieu: string; lyDo: string }[] = []
    for (const t of phieu) {
        const so = t.receiptNumber, goc = theoKhoa.get(`${TIEN_TO_GIA_VON}${so}`), lan = doi.filter(d => d.phieuId === t.id)
        const lech = haiLe(lan.reduce((s, d) => s + d.soLuong * (gia(d.tu.id) - gia(d.sang.id)), 0))
        // Cùng cách tính với autoJournal: giá vốn × số lượng theo đơn vị gốc
        const sau = haiLe(t.items.reduce((s: number, i: any) => s + gia(i.productId) * (i.baseQuantity > 0 ? i.baseQuantity : i.quantity), 0))
        const tinhTrang = phieuTraMiiTu(t)
        const lyDo = !goc ? 'phiếu chưa có bút toán giá vốn'
            : theoKhoa.has(`${TIEN_TO_GIA_VON_THEM}${so}`) ? 'đã chỉnh giá vốn rồi'
            // «chờ hàng»: doanh thu đã đảo nhưng giá vốn còn ở 632 tới khi kiện về ⇒ vẫn phải đúng giá
            : (tinhTrang !== 'song' && tinhTrang !== 'cho-hang') || theoKhoa.has(`REV-${TIEN_TO_GIA_VON}${so}`) || theoKhoa.has(`VOID-${TIEN_TO_GIA_VON}${so}`) ? 'phiếu đã huỷ hoặc đã trả'
            : khoa && goc.date <= khoa ? `bút toán ngày ${goc.date} nằm trong kỳ đã khoá sổ (tới ${khoa})`
            : lech === 0 ? 'hai mã cùng giá vốn'
            : goc.debitAccount !== '632' || goc.creditAccount !== '156' || !(Math.abs(goc.amount - lech - sau) < 1) ? 'giá vốn trên sổ không khớp giá vốn hiện tại của hàng trên phiếu'
            : null
        if (lyDo) { boQua.push({ soPhieu: so, lyDo }); continue }
        viec.push({
            soPhieu: so, ngay: goc.date, truoc: goc.amount, sau, lech, phieuId: t.id, trangThai: t.status, ghiChu: t.notes, goc,
            dienGiai: `Điều chỉnh giá vốn ${so} — phiếu ghi nhầm hàng, đổi ${lan.map(d => `${d.tu.sku} → ${d.sang.sku}`).join(', ')}`,
            cachTinh: lan.map(d => `${d.soLuong} × (${tien(gia(d.tu.id))} − ${tien(gia(d.sang.id))})`).join(' + '),
        })
    }
    return { viec, boQua }
}

/** Chạy thử, CHỈ ĐỌC. */
export async function xemGiaVonDoiHang(sp: SP, phu: Pick<Phu, 'docKhoaSo'> = PHU_THUOC_THAT): Promise<KetQuaGiaVon> {
    const { viec, boQua } = await lapGiaVon(sp, phu)
    return { ghi: viec.map(gon), boQua, tongLech: tongLech(viec) }
}

/** GHI. `soPhieu` + `tongLech` (làm tròn đồng) là con số chủ shop đã gật; khác thực tế lúc này ⇒ `lech`, không ghi gì. */
export async function suaGiaVonDoiHang(
    sp: SP, o: { soPhieu: number; tongLech: number }, phu: Pick<Phu, 'docKhoaSo'> = PHU_THUOC_THAT,
): Promise<KetQuaGiaVon | { loi: string; lech: true }> {
    const { viec, boQua } = await lapGiaVon(sp, phu)
    if (viec.length !== o.soPhieu || Math.round(tongLech(viec)) !== o.tongLech) {
        return { lech: true, loi: `lúc này là ${viec.length} phiếu, chênh ${tien(tongLech(viec))}, khác con số đã duyệt (${o.soPhieu} phiếu, ${tien(o.tongLech)}) — chưa ghi gì` }
    }
    const loiGhi: { soPhieu: string; loi: string }[] = []
    for (const v of viec) {
        try {
            await sp.$transaction(async (tx: SP) => {
                // Giữ dòng phiếu (không đổi gì): huỷ đơn và nhận kiện trả sửa dòng này TRƯỚC rồi mới đảo bút toán ⇒ không bỏ sót bút toán mới
                const giu = await tx.transaction.updateMany({ where: { id: v.phieuId, status: v.trangThai, notes: v.ghiChu }, data: { status: v.trangThai } })
                if (giu.count !== 1) throw new Error('phiếu vừa bị sửa')
                const no = { debitAccount: v.goc.debitAccount, debitAccountName: v.goc.debitAccountName, creditAccount: v.goc.creditAccount, creditAccountName: v.goc.creditAccountName }
                await tx.journalEntry.create({
                    data: {
                        date: v.ngay, description: v.dienGiai, notes: v.cachTinh, amount: Math.abs(v.lech), reference: `${TIEN_TO_GIA_VON_THEM}${v.soPhieu}`,
                        ...(v.lech < 0 ? no : { debitAccount: no.creditAccount, debitAccountName: no.creditAccountName, creditAccount: no.debitAccount, creditAccountName: no.debitAccountName }),
                        referenceType: v.goc.referenceType, branchId: v.goc.branchId, createdBy: null,
                    },
                })
            })
        } catch (e) { loiGhi.push({ soPhieu: v.soPhieu, loi: moTaLoi(e) }) }
    }
    const xong = viec.filter(v => !loiGhi.some(l => l.soPhieu === v.soPhieu))
    return { ghi: xong.map(gon), boQua, tongLech: tongLech(xong), loiGhi }
}
