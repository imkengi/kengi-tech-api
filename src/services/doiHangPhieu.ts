/**
 * ĐỔI HÀNG TRÊN MỘT PHIẾU ĐƠN SÀN ĐÃ LÊN (25/12/2026) — POST /admin/doi-hang-phieu. Bộ kiểm: scripts/check-doi-hang-phieu-mii.ts mục 7.
 *
 * Đơn lên phiếu lúc listing còn nối nhầm hàng thì phiếu trừ kho nhầm mã, sổ sai giá vốn và hoá đơn điện tử sẽ ra sai tên hàng; nối lại
 * listing chỉ có tác dụng với đơn SAU. services/doiHangPhieuMii đổi cả loạt phiếu theo mã phân loại và cần đơn online; phiếu đơn sàn
 * thường thì đơn đã bị cron dọn xoá sau 18 ngày, nên ở đây chỉ đích danh: số phiếu + mã đang ghi + mã đúng.
 *
 * Giá vốn trên sổ sửa CÙNG giao dịch CSDL với phiếu, cách tính như autoJournal:
 *   có COGS-<phiếu>                     ⇒ ghi THÊM ADJ-COGS-<phiếu> phần chênh, không sửa bút toán gốc
 *   vào sổ rồi mà không có COGS-<phiếu> ⇒ ghi COGS-<phiếu> (autoJournal bỏ qua phiếu có giá vốn bằng 0 — mã cũ chưa có giá vốn)
 *   chưa vào sổ                         ⇒ không ghi: lúc vào sổ sẽ lấy đúng hàng mới
 * KHÔNG đụng tiền trên phiếu. Không chắc chỗ nào thì từ chối cả phiếu, không đổi một nửa.
 */
import { TIEN_TO_BUT_TOAN_PHIEU, TIEN_TO_GIA_VON, TIEN_TO_GIA_VON_THEM } from '../lib/donHoanTienSan'
import { moTaLoi } from '../lib/gomLoi'
import { ngayVNCuaMoc } from '../lib/vnTime'
import { doiMotPhieu, type ViecDoiHang } from './doiHangPhieuMii'
import { PHU_THUOC_THAT, type PhuThuocMii } from './miiShopee'

type SP = any
type Phu = Pick<PhuThuocMii, 'chinhTon' | 'docKhoaSo'>

export interface YeuCauDoiHang { soPhieu: string; tuSku: string; sangSku: string }
export interface KetQuaDoiHangPhieu {
    soPhieu: string; ngay: string | null; soLuong: number
    /** Tiền của dòng — lệnh này không đổi, để đối chiếu. */
    tienDong: number
    ton: { sku: string; ten: string; truoc: number; sau: number }[]
    /** Giá vốn trên sổ của cả phiếu, trước và sau. null = phiếu chưa vào sổ. */
    giaVon: { butToan: string; truoc: number; sau: number } | null
    /** Giá vốn ghi thêm vào sổ (giảm thì âm). */
    giaVonThem: number
}

const haiLe = (n: number) => Math.round(n * 100) / 100

async function lap(sp: SP, o: YeuCauDoiHang, phu: Phu): Promise<{ loi: string } | { viec: ViecDoiHang; cu: any; moi: any; butToan: any; ketQua: KetQuaDoiHangPhieu }> {
    if (!o.soPhieu.startsWith('ONLINE-')) return { loi: 'chỉ đổi được phiếu của đơn sàn (ONLINE-…)' }
    const t = await sp.transaction.findUnique({
        where: { receiptNumber: o.soPhieu },
        select: {
            id: true, status: true, notes: true, transactionDate: true,
            items: { select: { id: true, productId: true, quantity: true, baseQuantity: true, lineTotal: true, product: { select: { costPrice: true } } } },
        },
    })
    if (!t) return { loi: `không có phiếu ${o.soPhieu}` }
    const hang: any[] = await sp.product.findMany({
        where: { sku: { in: [o.tuSku, o.sangSku] } },
        select: { id: true, sku: true, name: true, stock: true, costPrice: true, bundleId: true, mergedIntoId: true, productType: true },
    })
    const cu = hang.find(p => p.sku === o.tuSku), moi = hang.find(p => p.sku === o.sangSku)
    if (!cu || !moi || cu === moi) return { loi: `cần hai mã hàng khác nhau, đều có trong danh mục — thấy: ${hang.map(p => p.sku).join(', ') || 'không mã nào'}` }
    if (moi.bundleId || moi.mergedIntoId || moi.productType === 'service') return { loi: `«${moi.sku}» là combo, mã đã gộp hoặc dịch vụ — không đổi được bằng lệnh này` }

    const maDon = o.soPhieu.slice('ONLINE-'.length), ngay = ngayVNCuaMoc(t.transactionDate)
    const don = await sp.onlineOrder.findUnique({
        where: { orderNumber: maDon }, select: { stockDeducted: true, khoMeTruLuc: true, items: { select: { id: true, productId: true, quantity: true } } },
    })
    const the: any[] = await sp.inventoryTransaction.findMany({ where: { referenceId: o.soPhieu, productId: cu.id }, select: { id: true, type: true, quantity: true, note: true } })
    const but: any[] = await sp.journalEntry.findMany({
        where: { reference: { in: TIEN_TO_BUT_TOAN_PHIEU.flatMap(x => ['', 'REV-', 'VOID-'].map(d => `${d}${x}${o.soPhieu}`)) } },
        select: { reference: true, date: true, amount: true, debitAccount: true, creditAccount: true, branchId: true },
    })
    const coHoaDon = await sp.eInvoice.count({ where: { transactionId: t.id } })
    const coTra = await sp.returnOrder.count({ where: { originalInvoice: { in: [o.soPhieu, maDon] }, status: { notIn: ['rejected', 'cancelled'] } } })
    const khoa = await phu.docKhoaSo(sp)

    const theoKhoa = new Map(but.map(b => [b.reference, b]))
    const giaVonSo = theoKhoa.get(`${TIEN_TO_GIA_VON}${o.soPhieu}`), goc = giaVonSo ?? theoKhoa.get(`SALE-${o.soPhieu}`)
    const dong = t.items.filter((i: any) => i.productId === cu.id), soLuong: number = dong[0]?.quantity
    const dongDon = don?.items.filter((i: any) => i.productId === cu.id)
    // Cùng cách tính với autoJournal: giá vốn hiện tại × số lượng theo đơn vị gốc
    const giaVon = (giaCu: number) => haiLe(t.items.reduce((s: number, i: any) => s + (i.productId === cu.id ? giaCu : i.product?.costPrice || 0) * (i.baseQuantity > 0 ? i.baseQuantity : i.quantity), 0))
    const truoc = giaVon(cu.costPrice), sau = giaVon(moi.costPrice)

    const loi = t.status === 'voided' || t.status === 'returned' ? 'phiếu đã huỷ hoặc đã trả'
        : coHoaDon ? 'phiếu đã có hoá đơn điện tử'
        : coTra ? 'đơn đã có phiếu trả hàng'
        : khoa && [ngay, goc?.date].some(n => n !== undefined && (!n || n <= khoa)) ? `phiếu ngày ${ngay} nằm trong kỳ đã khoá sổ (tới ${khoa})`
        : don && (!don.stockDeducted || don.khoMeTruLuc) ? 'đơn chưa trừ kho, hoặc trừ ở kho mẹ'
        // Dòng có quy đổi đơn vị thì chưa chắc mã mới cùng quy cách ⇒ để người xem
        : dong.length !== 1 || (dong[0].baseQuantity > 0 && dong[0].baseQuantity !== soLuong) ? `phiếu không có đúng một dòng «${cu.sku}» bán theo đơn vị gốc`
        : the.length !== 1 || the[0].type !== 'out' || the[0].quantity !== -soLuong || (dongDon && (dongDon.length !== 1 || dongDon[0].quantity !== soLuong)) ? 'dòng phiếu, thẻ kho và đơn online không khớp nhau'
        : but.some(b => /^(REV|VOID)-/.test(b.reference) || b.reference.startsWith(TIEN_TO_GIA_VON_THEM)) ? 'bút toán của phiếu đã được đảo hoặc đã chỉnh giá vốn'
        : giaVonSo && (giaVonSo.debitAccount !== '632' || giaVonSo.creditAccount !== '156' || Math.abs(giaVonSo.amount - truoc) >= 1) ? 'giá vốn trên sổ không khớp giá vốn hiện tại của hàng trên phiếu'
        : null
    if (loi) return { loi }

    const daGhi = giaVonSo?.amount ?? 0, them = goc ? haiLe(sau - (giaVonSo ? truoc : 0)) : 0
    const no = { debitAccount: '632', debitAccountName: 'Giá vốn hàng bán', creditAccount: '156', creditAccountName: 'Hàng hóa' }
    const co = { debitAccount: '156', debitAccountName: 'Hàng hóa', creditAccount: '632', creditAccountName: 'Giá vốn hàng bán' }
    const reference = `${giaVonSo ? TIEN_TO_GIA_VON_THEM : TIEN_TO_GIA_VON}${o.soPhieu}`
    return {
        cu, moi,
        viec: {
            phieuId: t.id, soPhieu: o.soPhieu, ghiChu: t.notes || '', soLuong,
            cuId: cu.id, dongPhieuId: dong[0].id, dongDonId: dongDon?.[0].id ?? null, theId: the[0].id, theGhiChu: the[0].note || '',
        },
        butToan: them ? {
            reference, date: goc.date, amount: Math.abs(them), ...(them > 0 ? no : co), referenceType: 'sale', branchId: goc.branchId, createdBy: null,
            description: giaVonSo ? `Điều chỉnh giá vốn ${o.soPhieu} — phiếu ghi nhầm hàng, đổi ${cu.sku} → ${moi.sku}` : `Giá vốn hàng bán ${o.soPhieu}`,
            notes: `Ghi lúc đổi hàng ${cu.sku} → ${moi.sku}`,
        } : null,
        ketQua: {
            soPhieu: o.soPhieu, ngay, soLuong, tienDong: dong[0].lineTotal,
            ton: [{ sku: cu.sku, ten: cu.name, truoc: cu.stock, sau: cu.stock + soLuong }, { sku: moi.sku, ten: moi.name, truoc: moi.stock, sau: moi.stock - soLuong }],
            giaVon: goc ? { butToan: reference, truoc: daGhi, sau: haiLe(daGhi + them) } : null, giaVonThem: them,
        },
    }
}

/** Chạy thử, CHỈ ĐỌC. */
export async function xemDoiHangPhieu(sp: SP, o: YeuCauDoiHang, phu: Phu = PHU_THUOC_THAT): Promise<KetQuaDoiHangPhieu | { loi: string }> {
    const kh = await lap(sp, o, phu)
    return 'loi' in kh ? kh : kh.ketQua
}

/** GHI. `soLuong` + `giaVonThem` (làm tròn đồng) là con số chủ shop đã gật; khác thực tế lúc này ⇒ `lech`, không ghi gì. */
export async function doiHangPhieu(
    sp: SP, o: YeuCauDoiHang & { soLuong: number; giaVonThem: number }, phu: Phu = PHU_THUOC_THAT,
): Promise<KetQuaDoiHangPhieu | { loi: string; lech?: true }> {
    const kh = await lap(sp, o, phu)
    if ('loi' in kh) return kh
    const { viec, cu, moi, butToan, ketQua } = kh
    if (ketQua.soLuong !== o.soLuong || Math.round(ketQua.giaVonThem) !== o.giaVonThem) {
        return { lech: true, loi: `lúc này là ${ketQua.soLuong} cái, giá vốn ghi thêm ${ketQua.giaVonThem}đ, khác con số đã duyệt (${o.soLuong} cái, ${o.giaVonThem}đ) — chưa đổi gì` }
    }
    try {
        await doiMotPhieu(sp, viec, cu.sku, moi, { nhatKy: 'doi-hang-phieu', nguoi: 'admin (sửa phiếu đơn sàn)', lyDoTon: 'Phiếu đơn sàn ghi nhầm hàng' }, phu,
            async tx => { if (butToan) await tx.journalEntry.create({ data: butToan }) })
    } catch (e) { return { loi: `chưa đổi gì: ${moTaLoi(e)}` } }
    return ketQua
}
