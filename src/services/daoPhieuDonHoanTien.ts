/**
 * ĐẢO PHIẾU BÁN CỦA ĐƠN SÀN ĐÃ HOÀN TIỀN TOÀN BỘ (01/12/2026) — đi từ SỐ PHIẾU `ONLINE-<mã>` nên chạy được cả khi
 * cron đã dọn mất đơn gốc. Luật ở lib/donHoanTienSan.ts; bộ kiểm scripts/check-don-hoan-tien.ts.
 *
 * Ba nơi gọi:
 *  1. POST /admin/dao-phieu-don-hoan-tien — soát đơn cũ, MẶC ĐỊNH chạy thử, in từng đơn kèm lý do (soatDonHoanTien).
 *  2. returnSync — lượt soát tiền Shopee sau mỗi lần đồng bộ trả hàng (soatTienHoanShopeeTheoLich) và vụ TikTok
 *     'refunded' mà đơn đã dọn (daoPhieuTikTokDaHoan). Cả hai chỉ GHI khi bật DAO_PHIEU_HOAN_TIEN=khi-hang-ve|cong-kho;
 *     tắt (mặc định) thì chỉ in log "SẼ đảo…". Vụ 'refunded' mà đơn gốc CÒN trong bảng đi daoDonSanDaHoanTien (05/12/2026):
 *     đảo cả đơn như cũ, chỉ kho + giá vốn theo công tắc.
 *  3. Trạm quay nhận hàng NGUYÊN VẸN (POST /online-orders/returns/nhan-hang-hoan) — phiếu đã đảo mà còn dấu "chờ hàng
 *     về" thì giờ mới cộng kho + đảo giá vốn (congKhoKhiHangVeNguyenVen).
 *
 * Mọi bước chạy lại vô hại: huỷ phiếu có điều kiện; kho cộng đúng phần CÒN ÂM của thẻ kho ONLINE-<mã> cộng thẻ kho các
 * phiếu trả của đơn (món đã «Nhập lại kho» tay không cộng lần hai), đọc lại và ghi trong MỘT giao dịch DB từng hàng; bút
 * toán đảo mang ref 'REV-<ref>' unique (P2002 = đã đảo). Lượt tự động gặp lỗi mất CSDL thì dừng, phiếu đã huỷ mà gãy giữa
 * chừng thì lượt sau làm nốt.
 * KHÔNG ghi EInvoice, giá, phí sàn, OnlineOrder.status.
 */
import {
    phanLoaiTienHoanShopee, phanLoaiTienHoanTikTok, hangVeTuGhiChu, quyetDinhDaoPhieu, refCanDao, butToanDaoHoan, cheDoKhoTuBien,
    laLoiKetNoiCsdl, LY_DO_HOAN_KHO, DAU_DAO_HOAN_TIEN, DAU_CHO_HANG_VE, DAU_DA_CONG_KHO, TIEN_TO_DOANH_THU, TIEN_TO_GIA_VON, TIEN_TO_GIA_VON_THEM,
    type CheDoKho, type NhomHoan, type HanhDongHoan, type HangVe, type PhanLoaiTien, type QuyetDinhDao,
} from '../lib/donHoanTienSan'
import type { EscrowGon } from '../lib/phiShopeeHoanTat'
import { dongKhoCanCong } from '../lib/suaPhieuDonDaXoa'
import { adjustSellableStock } from '../lib/warehouseHelper'
import { moTaLoi } from '../lib/gomLoi'
import { nenNghiLichNen } from '../lib/trangThaiCsdl'
import { laDonKeoBu } from '../lib/dauKeoBu'
import { reverseOnlineOrderEffects, type ReversalResult } from './onlineOrderReversal'

type Sp = any
type ChinhKho = typeof adjustSellableStock

const ngayVN = (d: any) => {
    const t = d instanceof Date ? d.getTime() : new Date(d).getTime()
    return Number.isFinite(t) ? new Date(t + 7 * 3600_000).toISOString().slice(0, 10) : '?'
}
/** Hoá đơn điện tử đã phát hành (schema EInvoice: DRAFT|SIGNED|SENT|CANCELLED|REPLACED|ERROR) — kế toán phải điều chỉnh */
const DA_XUAT_HD = new Set(['SIGNED', 'SENT'])

/** Khoá sổ mới nhất của MỌI chi nhánh (phiếu đơn sàn có thể không gắn chi nhánh — lấy khoá muộn nhất là phía an toàn).
 *  Đọc THẲNG: đường ghi mà đọc hỏng thì phải DỪNG, không được coi như sổ mở. */
export async function docNgayKhoaSo(sp: Sp, nghiemNgat: boolean): Promise<string | null> {
    try {
        const khoa = sp.periodLock ? await sp.periodLock.findFirst({
            where: { isActive: true }, orderBy: [{ lockDate: 'desc' }, { createdAt: 'desc' }],
        }) : null
        return khoa?.lockDate ? String(khoa.lockDate).slice(0, 10) : null
    } catch (e) {
        if (nghiemNgat) throw new Error(`không đọc được khoá sổ — dừng, chưa ghi gì: ${moTaLoi(e)}`)
        return null
    }
}

/** Kho mẹ (lib/khoMe) đang bật thì KHÔNG tự cộng: phần mượn tồn nằm ở schema khác, phải xem tay. */
async function dangDungKhoMe(sp: Sp): Promise<boolean> {
    try {
        const { moKhoMe } = await import('../lib/khoMe')
        return !!(await moKhoMe(sp))
    } catch {
        return true   // không đọc được ⇒ coi như có, đứng về phía không cộng
    }
}

/** Mã MỌI phiếu trả của đơn: phiếu sàn RTN-SH-/RTN-TT- lưu mã đơn trần hoặc có tiền tố, phiếu trả tại quầy lưu số phiếu. */
async function maPhieuTraCuaDon(sp: Sp, ma: string, soPhieu: string): Promise<string[]> {
    const tran = ma.replace(/^(SPE|TIK|LZD)-/, '')
    const ds: any[] = await sp.returnOrder.findMany({ where: { originalInvoice: { in: [ma, tran, soPhieu] } }, select: { code: true } })
    return [...new Set(ds.map(r => String(r.code || '')).filter(Boolean))]
}

/** Phần CÒN ÂM từng hàng, tính trên thẻ kho của PHIẾU BÁN 'ONLINE-<mã>' CỘNG thẻ kho các PHIẾU TRẢ của đơn. Nút «Nhập lại
 *  kho» / «Huỷ hàng trả» ở tab Trả hàng (routes/returns.ts) và lúc duyệt trả hàng đơn sàn (bán tiếp / vào kho hư,
 *  routes/onlineOrders.ts) đều ghi thẻ kho theo MÃ PHIẾU TRẢ, số dương — chỉ nhìn phiếu bán là cộng lần hai món đã nhập
 *  tay, hoặc cộng vào tồn bán được món đã huỷ / đã vào kho hư. Hàng đã xoá / đã gộp ⇒ bỏ, báo lý do. */
async function dongKhoConAm(sp: Sp, soPhieu: string, maTra: string[] = []) {
    const nhom: any[] = await sp.inventoryTransaction.groupBy({ by: ['productId'], where: { referenceId: { in: [soPhieu, ...maTra] } }, _sum: { quantity: true } })
    const ids = nhom.map(g => g.productId).filter(Boolean)
    const hang: any[] = ids.length ? await sp.product.findMany({ where: { id: { in: ids } }, select: { id: true, mergedIntoId: true } }) : []
    const theoId = new Map(hang.map(h => [h.id, h]))
    return dongKhoCanCong(nhom.map(g => ({
        productId: g.productId, rong: Number(g._sum?.quantity) || 0,
        tonTai: theoId.has(g.productId), gopVao: theoId.get(g.productId)?.mergedIntoId || null,
    })))
}

/** Cộng lại kho đúng phần còn âm — đọc lại + ghi thẻ kho + chỉnh tồn trong MỘT giao dịch DB cho từng hàng. Lý do thẻ
 *  kho = LY_DO_HOAN_KHO để lib/hangHoanHu biết món đã nằm trong tồn bán được. */
async function congKhoTheoTheKho(sp: Sp, soPhieu: string, maTra: string[], ghiChu: string, chinhKho: ChinhKho) {
    const { cong, boQua } = await dongKhoConAm(sp, soPhieu, maTra)
    let soCai = 0
    for (const dong of cong) {
        soCai += await sp.$transaction(async (tx: any) => {
            const r = await tx.inventoryTransaction.aggregate({ where: { referenceId: { in: [soPhieu, ...maTra] }, productId: dong.productId }, _sum: { quantity: true } })
            const sl = -Math.round(Number(r?._sum?.quantity) || 0)
            if (sl <= 0) return 0
            const mau = await tx.inventoryTransaction.findFirst({
                where: { referenceId: soPhieu, productId: dong.productId }, select: { productName: true, productSku: true },
            })
            await tx.inventoryTransaction.create({
                data: {
                    type: 'in', productId: dong.productId, productName: mau?.productName || '', productSku: mau?.productSku || '',
                    quantity: sl, reason: LY_DO_HOAN_KHO, note: ghiChu.slice(0, 250),
                    referenceId: soPhieu, referenceType: 'sale', userName: 'Hệ thống', transactionDate: new Date(),
                },
            })
            await chinhKho(tx, dong.productId, null, sl, 'hoan-tien-san')
            return sl
        })
    }
    return { soCai, boQua }
}

/** Khoá mọi bút toán của phiếu kèm khoá đảo của chúng — đọc một lượt để refCanDao chọn. */
const khoaButToan = (soPhieu: string) => [...TIEN_TO_DOANH_THU, TIEN_TO_GIA_VON, TIEN_TO_GIA_VON_THEM].flatMap(t => [`${t}${soPhieu}`, `REV-${t}${soPhieu}`])

/** Đảo bút toán phiếu bán đơn sàn (REV-<ref>, P2002 = đã đảo). Shopee MII trả hàng (services/miiShopee.ts) dùng chung. */
export async function daoButToan(sp: Sp, ma: string, soPhieu: string, o: { daoDoanhThu: boolean; daoGiaVon: boolean; homNay: string; viSao: string }): Promise<number> {
    const coSan: any[] = await sp.journalEntry.findMany({ where: { reference: { in: khoaButToan(soPhieu) } } })
    const theoRef = new Map(coSan.map(e => [e.reference, e]))
    let n = 0
    for (const ref of refCanDao(soPhieu, new Set(theoRef.keys()), o)) {
        try {
            await sp.journalEntry.create({ data: { ...butToanDaoHoan(theoRef.get(ref), ma, o.homNay, o.viSao), createdBy: null } })
            n++
        } catch (e: any) {
            if (e?.code !== 'P2002') throw e   // P2002 = đã đảo rồi
        }
    }
    return n
}

export interface KetQuaDao {
    huyPhieu: boolean
    /** phiếu đã do chính đường này huỷ ở lượt trước (dừng giữa chừng) ⇒ lượt này làm nốt */
    lamNot: boolean
    congKho: number
    khoBoQua: string[]
    daoButToan: number
    loi?: string
}

/**
 * Đảo MỘT phiếu: huỷ phiếu (ghi dấu vào ghi chú) → [cộng kho] → đảo bút toán (doanh thu; giá vốn chỉ khi cộng kho).
 * Phiếu đã huỷ bởi đường KHÁC thì không đụng. Đơn gốc còn trong bảng thì giành cờ stockDeducted trước khi cộng —
 * đường đảo theo trạng thái (onlineOrderReversal) cũng giành cờ này, nên hai đường không cộng kho hai lần.
 */
export interface ThamSoDao { ma: string; soPhieu: string; congKho: boolean; daoDoanhThu: boolean; lyDo: string; homNay?: string }

export async function daoMotPhieu(
    sp: Sp,
    k: ThamSoDao,
    deps: { chinhKho?: ChinhKho } = {},
): Promise<KetQuaDao> {
    const homNay = k.homNay || ngayVN(new Date())
    const kq: KetQuaDao = { huyPhieu: false, lamNot: false, congKho: 0, khoBoQua: [], daoButToan: 0 }
    try {
        const t = await sp.transaction.findFirst({ where: { receiptNumber: k.soPhieu }, select: { id: true, status: true, notes: true } })
        if (!t) { kq.loi = 'không thấy phiếu bán'; return kq }
        // Kho mẹ đang bật ⇒ không tự cộng (phần mượn tồn ở schema khác) — phiếu mang dấu CHỜ như chưa cộng
        const congKho = k.congKho && !(await dangDungKhoMe(sp))
        if (k.congKho && !congKho) kq.khoBoQua.push('cửa hàng đang dùng kho mẹ — cộng kho tay')
        let ghiChu = String(t.notes ?? '')
        if (t.status === 'voided' || t.status === 'returned') {
            if (!ghiChu.includes(DAU_DAO_HOAN_TIEN)) { kq.loi = 'phiếu đã bị huỷ bởi đường khác — không đụng'; return kq }
            kq.lamNot = true
        } else {
            const them = ` | ${DAU_DAO_HOAN_TIEN} ${homNay}: ${k.lyDo}`.slice(0, 700) + ` ${congKho ? DAU_DA_CONG_KHO : DAU_CHO_HANG_VE}`
            // Chốt bằng trạng thái + ghi chú CŨ: đường khác vừa sửa phiếu thì count=0 ⇒ bỏ, lượt sau xét lại
            const n = await sp.transaction.updateMany({
                where: { id: t.id, status: t.status, notes: t.notes ?? null },
                data: { status: 'voided', notes: `${ghiChu}${them}` },
            })
            if (n.count !== 1) { kq.loi = 'phiếu vừa bị đường khác sửa — bỏ, lượt sau xét lại'; return kq }
            kq.huyPhieu = true
            ghiChu = `${ghiChu}${them}`
        }

        if (congKho) {
            let duocCong = true
            // Lượt làm nốt KHÔNG giành lại cờ (lượt trước đã giành) — thẻ kho đọc lại trong giao dịch là chốt chặn
            if (!kq.lamNot) {
                const don = await sp.onlineOrder.findFirst({ where: { orderNumber: k.ma }, select: { id: true } })
                if (don) {
                    const claim = await sp.onlineOrder.updateMany({ where: { id: don.id, stockDeducted: true }, data: { stockDeducted: false } })
                    if (claim.count === 0) { duocCong = false; kq.khoBoQua.push('đơn gốc đã hoàn kho hoặc chưa từng trừ kho (cờ stockDeducted) — không cộng lần hai') }
                }
            }
            if (duocCong) {
                const maTra = await maPhieuTraCuaDon(sp, k.ma, k.soPhieu)
                const r = await congKhoTheoTheKho(sp, k.soPhieu, maTra, `${k.ma}: sàn hoàn tiền toàn bộ`, deps.chinhKho || adjustSellableStock)
                kq.congKho = r.soCai
                kq.khoBoQua.push(...r.boQua)
            }
            if (kq.lamNot && !ghiChu.includes(DAU_DA_CONG_KHO)) {
                await sp.transaction.updateMany({ where: { id: t.id, notes: t.notes }, data: { notes: `${ghiChu} ${DAU_DA_CONG_KHO}` } })
            }
        }
        kq.daoButToan = await daoButToan(sp, k.ma, k.soPhieu, { daoDoanhThu: k.daoDoanhThu, daoGiaVon: congKho, homNay, viSao: 'đã được sàn hoàn tiền toàn bộ' })
    } catch (e) {
        kq.loi = moTaLoi(e).slice(0, 300)
    }
    return kq
}

/**
 * Trạm quay ghi hàng hoàn về NGUYÊN VẸN cho một đơn mà phiếu bán đã đảo theo chế độ 'khi-hang-ve' (còn dấu chờ) ⇒
 * cộng kho phần còn âm + đảo giá vốn COGS- + đánh dấu dòng phiếu trả đã nhập kho (nút "Nhập lại kho" ở Trả hàng khỏi
 * cộng lần hai). Phiếu không mang dấu chờ ⇒ trả null, không đụng gì (đường cũ: tồn đã cộng lúc đảo).
 */
export async function congKhoKhiHangVeNguyenVen(
    sp: Sp, maDon: string | null | undefined,
    o: { returnOrderId?: string | null; homNay?: string } = {},
    deps: { chinhKho?: ChinhKho } = {},
): Promise<{ soPhieu: string; congKho: number; daoButToan: number; boQua: string[] } | null> {
    if (!maDon) return null
    const soPhieu = `ONLINE-${maDon}`
    const t = await sp.transaction.findFirst({ where: { receiptNumber: soPhieu }, select: { id: true, status: true, notes: true } })
    const ghiChu = String(t?.notes ?? '')
    if (!t || t.status !== 'voided' || !ghiChu.includes(DAU_CHO_HANG_VE) || ghiChu.includes(DAU_DA_CONG_KHO)) return null
    const homNay = o.homNay || ngayVN(new Date())
    const boQua: string[] = []
    if (await dangDungKhoMe(sp)) return { soPhieu, congKho: 0, daoButToan: 0, boQua: ['cửa hàng đang dùng kho mẹ — cộng kho tay'] }
    // Giành dấu trước (ghi chú cũ làm điều kiện) — hai lần quét trùng nhau chỉ một lần đi tiếp
    const n = await sp.transaction.updateMany({ where: { id: t.id, notes: t.notes }, data: { notes: `${ghiChu} ${DAU_DA_CONG_KHO} ${homNay}` } })
    if (n.count !== 1) return null
    let duocCong = true
    const don = await sp.onlineOrder.findFirst({ where: { orderNumber: maDon }, select: { id: true } })
    if (don) {
        const claim = await sp.onlineOrder.updateMany({ where: { id: don.id, stockDeducted: true }, data: { stockDeducted: false } })
        if (claim.count === 0) { duocCong = false; boQua.push('đơn gốc đã hoàn kho hoặc chưa từng trừ kho — không cộng lần hai') }
    }
    let congKho = 0
    if (duocCong) {
        const maTra = await maPhieuTraCuaDon(sp, maDon, soPhieu)
        const r = await congKhoTheoTheKho(sp, soPhieu, maTra, `${maDon}: hàng hoàn về nguyên vẹn`, deps.chinhKho || adjustSellableStock)
        congKho = r.soCai
        boQua.push(...r.boQua)
    }
    if (o.returnOrderId) {
        await sp.returnItem.updateMany({ where: { returnOrderId: o.returnOrderId, restocked: false }, data: { restocked: true } }).catch(() => null)
    }
    const daoBt = await daoButToan(sp, maDon, soPhieu, { daoDoanhThu: false, daoGiaVon: true, homNay, viSao: 'hàng hoàn về nguyên vẹn, nhập lại kho' })
    return { soPhieu, congKho, daoButToan: daoBt, boQua }
}

export interface KetQuaHoanTienConDon {
    /** 'cu' = đảo như trước 05/12/2026 (cộng kho ngay); 'cho-hang' = giữ kho + giá vốn chờ trạm quay;
     *  'hang-da-ve' = trạm quay đã ghi hàng về nguyên vẹn TRƯỚC lúc hoàn ⇒ cộng kho + đảo giá vốn ngay */
    cach: 'cu' | 'cho-hang' | 'hang-da-ve'
    viSao: string
    dao: ReversalResult
    congKho?: number
}

/**
 * Vụ trả sàn vừa sang 'refunded' mà ĐƠN GỐC CÒN trong bảng (services/returnSync, hai chỗ). Trước 05/12/2026 đường này gọi
 * thẳng reverseOnlineOrderEffects ⇒ cộng kho NGAY lúc sàn hoàn tiền, không xét công tắc: kiện chưa về (vụ chỉ hoàn tiền thì
 * hàng không bao giờ về) đã nằm trong tồn bán được, và hàng về HỎNG trước lúc hoàn cũng bị cộng vào tồn bán được.
 *
 * Nay kho theo công tắc DAO_PHIEU_HOAN_TIEN như đường đảo theo tiền:
 *  - 'khi-hang-ve': huỷ phiếu KÈM dấu chờ + đảo doanh thu như cũ (cả đơn), GIỮ kho + COGS-. Trạm quay ghi hàng về NGUYÊN
 *    VẸN ⇒ congKhoKhiHangVeNguyenVen cộng kho + đảo COGS-. Hàng đã về nguyên vẹn TRƯỚC lúc hoàn ⇒ cộng ngay bây giờ; về
 *    không nguyên vẹn / đã vào Kho Hư Hỏng ⇒ không cộng tồn bán được.
 *  - tắt / 'cong-kho' / kho mẹ đang bật / đơn Shopee MII ⇒ như cũ.
 *  - đơn mang cờ đã trừ kho mà KHÔNG có thẻ kho xuất 'ONLINE-<mã>' ⇒ như cũ (cộng theo dòng hàng): trạm quay cộng THEO
 *    THẺ KHO ⇒ gặp đơn này sẽ cộng 0 mà cờ stockDeducted đã nhả. Đo prod 05/12/2026: đơn loại này KHÔNG đến từ đổi trạng
 *    thái tay (PUT /online-orders/:id/status gần như không ai dùng, và từ 05/12/2026 ghi thẻ — lib/theKhoXuatDonSan) mà
 *    từ lượt lập phiếu hỏng giữa chừng lúc CSDL nghẽn. Hỏng ở thẻ ⇒ tồn đã trừ, cộng lại là đúng; hỏng ở chính lệnh trừ
 *    ⇒ tồn CHƯA trừ, cộng lại là tồn ẢO — mã không phân biệt được hai ca, đơn loại này phải ghi bù thẻ / tồn có duyệt.
 *    Đơn kéo bù (cờ bật mà chưa từng trừ) thì vẫn chờ — trạm quay cộng 0 là đúng.
 *
 * KHÔNG dùng luật tiền phanLoaiTienHoanTikTok ở đây: đo prod 05/12/2026 (chỉ đọc) — vụ TikTok khách trả TRỌN món mà tiền
 * hoàn thường thấp hơn tiền phiếu, luật tiền xếp nhầm thành "hoàn một phần" và bỏ qua. Đường này
 * giữ cách đảo doanh thu cũ, chỉ dời kho + giá vốn.
 */
export async function daoDonSanDaHoanTien(
    sp: Sp,
    order: { id: string; orderNumber: string },
    o: { lyDo: string; returnOrderId?: string | null; maPhieuTra?: string | null; cheDo?: CheDoKho | null },
    deps: { chinhKho?: ChinhKho } = {},
): Promise<KetQuaHoanTienConDon> {
    const cheDo = o.cheDo !== undefined ? o.cheDo : cheDoKhoTuBien(process.env.DAO_PHIEU_HOAN_TIEN)
    const xong = (kq: KetQuaHoanTienConDon) => {
        console.log(`[HoanTien] ${order.orderNumber}: ${kq.cach === 'cu' ? 'đảo như cũ (cộng kho ngay)' : kq.cach === 'cho-hang' ? 'huỷ phiếu, CHỜ hàng về mới cộng kho' : `hàng đã về nguyên vẹn — cộng ${kq.congKho ?? 0}`} — ${kq.viSao}`)
        return kq
    }
    const cu = async (viSao: string) => xong({ cach: 'cu', viSao, dao: await reverseOnlineOrderEffects(sp, order, { reason: o.lyDo }, deps) })
    if (cheDo !== 'khi-hang-ve') return cu(cheDo === 'cong-kho' ? 'chế độ cộng kho ngay' : 'công tắc DAO_PHIEU_HOAN_TIEN tắt')
    if (await dangDungKhoMe(sp)) return cu('cửa hàng đang dùng kho mẹ')
    const don = await sp.onlineOrder.findFirst({ where: { id: order.id }, select: { stockDeducted: true, platform: true, note: true } })
    if (!don) return cu('không đọc được đơn')
    if (String(don.platform || '') === 'mii') return cu('đơn Shopee MII — lối huỷ riêng')
    if (don.stockDeducted && !laDonKeoBu(don.note)) {
        const theXuat = await sp.inventoryTransaction.count({ where: { referenceId: `ONLINE-${order.orderNumber}`, quantity: { lt: 0 } } })
        if (!theXuat) return cu('đơn mang cờ đã trừ kho mà không có thẻ kho xuất (lập phiếu hỏng giữa chừng) — trạm quay không cộng lại được')
    }
    const dao = await reverseOnlineOrderEffects(sp, order, { reason: o.lyDo, choHangVe: true }, deps)
    if (!dao.giuKhoChoHangVe) return xong({ cach: 'cu', viSao: 'phiếu bán đã huỷ / đã trả từ trước — đường đã huỷ lo kho', dao })
    const bc = await docBoiCanh(sp, order.orderNumber, `ONLINE-${order.orderNumber}`)
    if (bc.hangVe !== 'nguyen-ven') {
        return xong({
            cach: 'cho-hang', dao,
            viSao: bc.hangVe === 'chua' ? 'hàng chưa về — trạm quay ghi nguyên vẹn mới cộng kho + đảo giá vốn'
                : bc.hangVe === 'kho-hu' ? 'hàng đã vào Kho Hư Hỏng — không cộng tồn bán được, giữ giá vốn'
                    : 'hàng về KHÔNG nguyên vẹn — không cộng tồn bán được (chờ khiếu nại → Kho Hư Hỏng), giữ giá vốn',
        })
    }
    let returnOrderId = o.returnOrderId || null
    if (!returnOrderId && o.maPhieuTra) {
        returnOrderId = (await sp.returnOrder.findFirst({ where: { code: o.maPhieuTra }, select: { id: true } }))?.id || null
    }
    const k = await congKhoKhiHangVeNguyenVen(sp, order.orderNumber, { returnOrderId }, deps)
    return xong({ cach: 'hang-da-ve', viSao: 'trạm quay đã ghi hàng về nguyên vẹn trước lúc sàn hoàn tiền', dao, congKho: k?.congKho ?? 0 })
}

// ═════════════════════════════════════════════════════════════════════════════
//  Ngữ cảnh một đơn — đọc chung cho công cụ admin và lượt tự động
// ═════════════════════════════════════════════════════════════════════════════

interface BoiCanh {
    phieuTra: Array<{ id: string; code: string; status: string; tienHoan: number; channelId: string | null; notes: string | null }>
    don: { id: string; channelId: string | null; internalNote: string | null; stockDeducted: boolean; status: string } | null
    daCoButToanTraHang: boolean
    hangVe: HangVe
    butToan: Map<string, any>
}

async function docBoiCanh(sp: Sp, ma: string, soPhieu: string): Promise<BoiCanh> {
    const tran = ma.replace(/^(SPE|TIK|LZD)-/, '')
    const tienToTra = ma.startsWith('SPE-') ? 'RTN-SH-' : ma.startsWith('TIK-') ? 'RTN-TT-' : 'RTN-?'
    const tra: any[] = await sp.returnOrder.findMany({
        where: { originalInvoice: { in: [ma, tran] }, code: { startsWith: tienToTra } },
        select: { id: true, code: true, status: true, refundAmount: true, totalRefund: true, channelId: true, notes: true },
    })
    const don = await sp.onlineOrder.findFirst({
        where: { orderNumber: ma }, select: { id: true, channelId: true, internalNote: true, stockDeducted: true, status: true },
    })
    const daCoButToanTraHang = tra.length
        ? (await sp.journalEntry.count({ where: { reference: { in: tra.map(p => `RET-${p.code}`) } } })) > 0
        : false
    const bt: any[] = await sp.journalEntry.findMany({ where: { reference: { in: khoaButToan(soPhieu) } } })
    return {
        phieuTra: tra.map(p => ({ id: p.id, code: p.code, status: String(p.status || ''), tienHoan: Number(p.totalRefund ?? p.refundAmount) || 0, channelId: p.channelId || null, notes: p.notes || null })),
        don: don || null,
        daCoButToanTraHang,
        hangVe: hangVeTuGhiChu([...tra.map(p => p.notes), don?.internalNote]),
        butToan: new Map(bt.map(e => [e.reference, e])),
    }
}

const quyetDinhTu = (pl: PhanLoaiTien, t: { status: string; ngay: any }, bc: BoiCanh, cheDoKho: CheDoKho, ngayKhoaSo: string | null): QuyetDinhDao =>
    quyetDinhDaoPhieu({
        nhom: pl.nhom, lyDoNhom: pl.lyDo, trangThaiPhieu: String(t.status), ngayPhieu: ngayVN(t.ngay), ngayKhoaSo,
        cheDoKho, hangVe: bc.hangVe, daCoButToanTraHang: bc.daCoButToanTraHang,
    })

// ═════════════════════════════════════════════════════════════════════════════
//  1. Công cụ admin — soát đơn cũ (mặc định CHẠY THỬ)
// ═════════════════════════════════════════════════════════════════════════════

export interface GianDoc { id: string; ten: string; docEscrow(sn: string): Promise<EscrowGon | null> }

export interface DongSoat {
    ma: string; soPhieu: string; san: 'Shopee' | 'TikTok'; gian: string | null
    ngayPhieu: string; tienPhieu: number; conDon: boolean
    nhom: NhomHoan; giaBan: number | null; thucNhan: number | null; lyDoTien: string
    phieuTra: Array<{ code: string; status: string; tienHoan: number }>
    hangVe: HangVe
    hanhDong: HanhDongHoan; lyDo: string
    /** false khi đã có bút toán trả hàng RET- (đảo SALE- nữa là giảm doanh thu hai lần) */
    daoDoanhThu: boolean
    /** chế độ kia sẽ làm gì — để chủ shop so hai phương án trên cùng một bản chạy thử */
    neuCheDoKia: HanhDongHoan
    butToan: string[]
    /** giá vốn COGS- của phiếu ở lại sổ (không đảo) theo chế độ đang chạy — null: phiếu không có bút toán giá vốn */
    giaVonGiu: number | null
    /** phần thẻ kho còn âm — SẼ cộng nếu hanhDong = 'dao-phieu-cong-kho' */
    kho: Array<{ productId: string; soLuong: number }>
    khoBoQua: string[]
    hoaDon: Array<{ kyHieu: string | null; so: string | null; ngay: any; trangThai: string | null; loai: string | null; tien: number | null }>
    daLam?: KetQuaDao
}

export interface TongNhom { don: number; tienPhieu: number; soCaiCong: number; butToan: number; giaVonGiu: number; coHoaDon: number; daHuy: number; daCongCai: number; daDaoBt: number; loi: number }

export async function soatDonHoanTien(
    sp: Sp,
    gian: GianDoc[],
    opts: {
        apply: boolean; cheDoKho: CheDoKho
        /** chỉ xét các mã này (SPE-…/TIK-…); bỏ trống = mọi phiếu ONLINE- còn sống có vụ trả sàn */
        ma?: string[] | null
        /** LÀM NỐT: chỉ xét phiếu CHÍNH công cụ này đã huỷ (dấu DAU_DAO_HOAN_TIEN) — lượt ghi trước gãy giữa chừng thì
         *  chạy lại kho + bút toán (đều vô hại khi chạy lại). Không hỏi sàn; chế độ kho đọc từ dấu trên phiếu. */
        lamNot?: boolean
        sau?: string | null; gioiHan: number; hanMs: number; songSong: number
        chayDongThoi: <T, R>(ds: T[], fn: (x: T, i: number) => Promise<R>, n: number) => Promise<R[]>
        homNay?: string
    },
    deps: { chinhKho?: ChinhKho } = {},
) {
    const batDau = Date.now()
    const homNay = opts.homNay || ngayVN(new Date())
    const ngayKhoaSo = await docNgayKhoaSo(sp, opts.apply)
    const lamNot = opts.lamNot === true
    const ma = !lamNot && opts.ma?.length ? opts.ma.filter(m => /^(SPE|TIK)-/.test(m)) : null
    const dieuKien = lamNot
        ? `t.status = 'voided' AND strpos(COALESCE(t.notes, ''), $3) > 0`
        : `t.status NOT IN ('voided', 'returned') AND ${ma ? `substring(t."receiptNumber" from 8) = ANY($3::text[])` : `EXISTS (
              SELECT 1 FROM "ReturnOrder" r
              WHERE r."originalInvoice" IN (substring(t."receiptNumber" from 8), substring(t."receiptNumber" from 12))
                AND ((r.code LIKE 'RTN-SH-%' AND t."receiptNumber" LIKE 'ONLINE-SPE-%')
                  OR (r.code LIKE 'RTN-TT-%' AND t."receiptNumber" LIKE 'ONLINE-TIK-%')))`}`
    const phieu: any[] = await sp.$queryRawUnsafe(`
        SELECT t.id, t."receiptNumber", t.status, t.total::float8 AS total, COALESCE(t."transactionDate", t."createdAt") AS ngay,
               t.notes, substring(t."receiptNumber" from 8) AS ma
        FROM "Transaction" t
        WHERE t."receiptNumber" > $1 AND t."receiptNumber" ~ '^ONLINE-(SPE|TIK)-' AND ${dieuKien}
        ORDER BY t."receiptNumber"
        LIMIT $2`, opts.sau || '', opts.gioiHan, ...(lamNot ? [DAU_DAO_HOAN_TIEN] : ma ? [ma] : []))

    const theoId = new Map(gian.map(g => [g.id, g]))
    const hanDoc = batDau + Math.round(opts.hanMs * 0.6)   // đọc + phân loại dùng tối đa 60% thời gian, phần còn lại để ghi
    const ketQua: Array<DongSoat | null> = await opts.chayDongThoi(phieu, async (t: any): Promise<DongSoat | null> => {
        if (Date.now() > hanDoc) return null
        const bc = await docBoiCanh(sp, t.ma, t.receiptNumber)
        const laShopee = String(t.ma).startsWith('SPE-')
        if (lamNot) {
            const congKho = String(t.notes || '').includes(DAU_DA_CONG_KHO)
            const { cong, boQua } = congKho ? await dongKhoConAm(sp, t.receiptNumber, await maPhieuTraCuaDon(sp, t.ma, t.receiptNumber)) : { cong: [], boQua: [] as string[] }
            const daoDoanhThu = !bc.daCoButToanTraHang
            return {
                ma: t.ma, soPhieu: t.receiptNumber, san: laShopee ? 'Shopee' : 'TikTok', gian: null,
                ngayPhieu: ngayVN(t.ngay), tienPhieu: Number(t.total) || 0, conDon: !!bc.don,
                nhom: 'hoan-toan-bo', giaBan: null, thucNhan: null, lyDoTien: 'phiếu đã do công cụ này huỷ — làm nốt kho + bút toán',
                phieuTra: bc.phieuTra.map(p => ({ code: p.code, status: p.status, tienHoan: p.tienHoan })),
                hangVe: bc.hangVe, hanhDong: congKho ? 'dao-phieu-cong-kho' : 'dao-phieu-cho-hang',
                lyDo: `làm nốt (${congKho ? 'đã chọn cộng kho' : 'chờ hàng về'})`, daoDoanhThu, neuCheDoKia: congKho ? 'dao-phieu-cong-kho' : 'dao-phieu-cho-hang',
                butToan: refCanDao(t.receiptNumber, new Set(bc.butToan.keys()), { daoDoanhThu, daoGiaVon: congKho }),
                giaVonGiu: null, kho: cong, khoBoQua: boQua, hoaDon: [],
            }
        }
        let pl: PhanLoaiTien
        let tenGian: string | null = null
        if (laShopee) {
            // Hỏi gian của vụ trả / của đơn trước, rồi các gian còn lại — hỏi nhầm gian Shopee trả "không thấy" (null)
            const uuTien = [...bc.phieuTra.map(p => p.channelId), bc.don?.channelId].filter(Boolean) as string[]
            const thuTu = [...new Set([...uuTien.filter(id => theoId.has(id)), ...gian.map(g => g.id)])]
            let e: EscrowGon | null = null
            let loi: string | null = null
            for (const id of thuTu) {
                try {
                    e = await theoId.get(id)!.docEscrow(String(t.ma).slice(4))
                } catch (err) {
                    loi = moTaLoi(err).slice(0, 160)
                    break
                }
                if (e) { tenGian = theoId.get(id)!.ten; break }
            }
            pl = loi ? { nhom: 'chua-ro', thucNhan: null, giaBan: null, lyDo: `lỗi khi hỏi Shopee: ${loi}` } : phanLoaiTienHoanShopee(e)
        } else {
            const daHoan = bc.phieuTra.filter(p => p.status === 'refunded')
            pl = phanLoaiTienHoanTikTok({
                trangThaiVuTra: daHoan.length ? 'refunded' : (bc.phieuTra[0]?.status || 'không có vụ trả'),
                tienHoan: daHoan.length ? daHoan.reduce((s, p) => s + p.tienHoan, 0) : null,
                tienPhieu: Number(t.total) || 0,
            })
        }
        const qd = quyetDinhTu(pl, { status: t.status, ngay: t.ngay }, bc, opts.cheDoKho, ngayKhoaSo)
        const kia = quyetDinhTu(pl, { status: t.status, ngay: t.ngay }, bc, opts.cheDoKho === 'cong-kho' ? 'khi-hang-ve' : 'cong-kho', ngayKhoaSo)
        const { cong, boQua } = qd.hanhDong === 'bo-qua' ? { cong: [], boQua: [] as string[] } : await dongKhoConAm(sp, t.receiptNumber, await maPhieuTraCuaDon(sp, t.ma, t.receiptNumber))
        const cogs = bc.butToan.get(`${TIEN_TO_GIA_VON}${t.receiptNumber}`)
        const daDaoCogs = bc.butToan.has(`REV-${TIEN_TO_GIA_VON}${t.receiptNumber}`)
        const hoaDon: any[] = sp.eInvoice
            ? await sp.eInvoice.findMany({
                where: { transactionId: t.id },
                select: { invoiceSymbol: true, invoiceNumber: true, invoiceDate: true, status: true, invoiceType: true, totalAmount: true },
            }).catch(() => [])
            : []
        return {
            ma: t.ma, soPhieu: t.receiptNumber, san: laShopee ? 'Shopee' : 'TikTok', gian: tenGian,
            ngayPhieu: ngayVN(t.ngay), tienPhieu: Number(t.total) || 0, conDon: !!bc.don,
            nhom: pl.nhom, giaBan: pl.giaBan, thucNhan: pl.thucNhan, lyDoTien: pl.lyDo,
            phieuTra: bc.phieuTra.map(p => ({ code: p.code, status: p.status, tienHoan: p.tienHoan })),
            hangVe: bc.hangVe, hanhDong: qd.hanhDong, lyDo: qd.lyDo, daoDoanhThu: qd.daoDoanhThu, neuCheDoKia: kia.hanhDong,
            butToan: qd.hanhDong === 'bo-qua' ? [] : refCanDao(t.receiptNumber, new Set(bc.butToan.keys()), { daoDoanhThu: qd.daoDoanhThu, daoGiaVon: qd.congKho }),
            giaVonGiu: qd.hanhDong !== 'bo-qua' && !qd.congKho && cogs && !daDaoCogs ? Number(cogs.amount) || 0 : null,
            kho: cong, khoBoQua: boQua,
            hoaDon: hoaDon.map(h => ({ kyHieu: h.invoiceSymbol ?? null, so: h.invoiceNumber ?? null, ngay: h.invoiceDate ?? null, trangThai: h.status ?? null, loai: h.invoiceType ?? null, tien: h.totalAmount ?? null })),
        }
    }, Math.min(Math.max(1, opts.songSong), 3))

    // Phiếu chưa kịp xét (hết giờ) ⇒ lượt sau bắt đầu ngay trước phiếu đầu tiên chưa xét
    const viTriHet = ketQua.findIndex(x => x == null)
    const dong = (viTriHet < 0 ? ketQua : ketQua.slice(0, viTriHet)) as DongSoat[]
    const tiepTheo = dong.length ? dong[dong.length - 1]!.soPhieu : (opts.sau || null)
    const xong = viTriHet < 0 && phieu.length < opts.gioiHan

    // ── GHI THẬT — tuần tự (pool mỗi cửa hàng 1 kết nối), từng phiếu độc lập ──
    let hetGioGhi = 0
    if (opts.apply) {
        for (const d of dong) {
            if (d.hanhDong === 'bo-qua') continue
            if (Date.now() - batDau > opts.hanMs) { hetGioGhi++; continue }
            d.daLam = await daoMotPhieu(sp, {
                ma: d.ma, soPhieu: d.soPhieu, congKho: d.hanhDong === 'dao-phieu-cong-kho',
                daoDoanhThu: d.daoDoanhThu, lyDo: d.lyDo, homNay,
            }, deps)
        }
    }

    const theoHanhDong: Record<string, TongNhom> = {}
    for (const d of dong) {
        const key = d.hanhDong === 'bo-qua' ? `bo-qua (${d.nhom})` : d.hanhDong
        const x = (theoHanhDong[key] ||= { don: 0, tienPhieu: 0, soCaiCong: 0, butToan: 0, giaVonGiu: 0, coHoaDon: 0, daHuy: 0, daCongCai: 0, daDaoBt: 0, loi: 0 })
        x.don++; x.tienPhieu += d.tienPhieu; x.butToan += d.butToan.length; x.giaVonGiu += d.giaVonGiu || 0
        if (d.hanhDong === 'dao-phieu-cong-kho') x.soCaiCong += d.kho.reduce((s, v) => s + v.soLuong, 0)
        if (d.hoaDon.some(h => DA_XUAT_HD.has(String(h.trangThai || '').toUpperCase()))) x.coHoaDon++
        if (d.daLam?.huyPhieu) x.daHuy++
        x.daCongCai += d.daLam?.congKho || 0; x.daDaoBt += d.daLam?.daoButToan || 0
        if (d.daLam?.loi) x.loi++
    }
    const soSanhCheDo = {
        [opts.cheDoKho]: dong.filter(d => d.hanhDong === 'dao-phieu-cong-kho').length,
        [opts.cheDoKho === 'cong-kho' ? 'khi-hang-ve' : 'cong-kho']: dong.filter(d => d.neuCheDoKia === 'dao-phieu-cong-kho').length,
    }
    return {
        apply: opts.apply, cheDoKho: opts.cheDoKho, ngayKhoaSo, daXet: dong.length, conLaiTrongTrang: phieu.length - dong.length,
        tiepTheo, xong, hetGioGhi, giay: Math.round((Date.now() - batDau) / 1000),
        soDonCongKhoTheoCheDo: soSanhCheDo, theoHanhDong, dong,
    }
}

// ═════════════════════════════════════════════════════════════════════════════
//  2. Đường tự động (returnSync) — chỉ GHI khi bật DAO_PHIEU_HOAN_TIEN
// ═════════════════════════════════════════════════════════════════════════════

/** Mã đơn → lúc soát tiền gần nhất. Chỉ trong MỘT bản chạy (prod không có Redis) — mất khi deploy thì soát lại, vô hại. */
const DA_SOAT = new Map<string, number>()
/** Vụ trả đã duyệt / đã hoàn: soát lại sau 6 giờ. Vụ bị từ chối vẫn có đơn bị hoàn (đo 01/12: 6/116) nhưng hiếm ⇒ 24 giờ. */
const GIO_SOAT_LAI = 6 * 3600_000
const GIO_SOAT_LAI_TU_CHOI = 24 * 3600_000
const TRAN_MOI_LUOT = 8

/** Phiếu đã HUỶ mà gãy giữa chừng (kho / bút toán chưa xong — thường là mất CSDL) ⇒ lượt tự động sau làm nốt. Theo client
 *  cửa hàng, trong MỘT bản chạy: bản tắt thì mất danh sách, khi đó còn công cụ admin `lamNot: true` (log có ghi). */
const CAN_LAM_NOT = new WeakMap<object, Map<string, { k: ThamSoDao; lan: number }>>()
const LAM_NOT_TOI_DA = 5

type KetQuaTuDong = 'da-dao' | 'se-dao' | 'bo-qua' | 'loi' | 'loi-csdl'

async function xuLyDonDaHoan(
    sp: Sp, nhan: string,
    t: { id: string; receiptNumber: string; status: string; ngay: any },
    pl: PhanLoaiTien, cheDo: CheDoKho | null, chinhKho?: ChinhKho,
): Promise<KetQuaTuDong> {
    const ma = String(t.receiptNumber).slice('ONLINE-'.length)
    if (pl.nhom !== 'hoan-toan-bo') return 'bo-qua'
    let ngayKhoaSo: string | null
    try { ngayKhoaSo = await docNgayKhoaSo(sp, true) } catch (e) {
        const m = moTaLoi(e)
        console.warn(`[HoanTien] ${nhan}: ${m}`)
        return laLoiKetNoiCsdl(m) ? 'loi-csdl' : 'loi'
    }
    const bc = await docBoiCanh(sp, ma, t.receiptNumber)
    const qd = quyetDinhTu(pl, t, bc, cheDo || 'khi-hang-ve', ngayKhoaSo)
    if (qd.hanhDong === 'bo-qua') {
        console.log(`[HoanTien] ${nhan}: bỏ qua ${t.receiptNumber} — ${qd.lyDo}`)
        return 'bo-qua'
    }
    if (!cheDo) {
        console.log(`[HoanTien] ${nhan}: SẼ ${qd.hanhDong} ${t.receiptNumber} — ${qd.lyDo} (DAO_PHIEU_HOAN_TIEN đang tắt: chưa ghi)`)
        return 'se-dao'
    }
    const k: ThamSoDao = { ma, soPhieu: t.receiptNumber, congKho: qd.congKho, daoDoanhThu: qd.daoDoanhThu, lyDo: qd.lyDo }
    const kq = await daoMotPhieu(sp, k, { chinhKho })
    if (kq.loi) {
        if (kq.huyPhieu || kq.lamNot) {
            // Phiếu đã huỷ (không còn là ứng viên của lượt soát) mà kho / bút toán chưa xong ⇒ ghi lại để lượt sau làm nốt
            let ds = CAN_LAM_NOT.get(sp)
            if (!ds) CAN_LAM_NOT.set(sp, ds = new Map())
            ds.set(t.receiptNumber, { k, lan: 0 })
            console.warn(`[HoanTien] ${nhan}: ${t.receiptNumber} đã huỷ phiếu nhưng GÃY giữa chừng — ${kq.loi} (lượt sau làm nốt; bản tắt trước đó thì chạy công cụ admin lamNot)`)
        } else console.warn(`[HoanTien] ${nhan}: ${t.receiptNumber} — ${kq.loi}`)
        return laLoiKetNoiCsdl(kq.loi) ? 'loi-csdl' : 'loi'
    }
    console.log(`[HoanTien] ${nhan}: đã đảo ${t.receiptNumber} (${qd.hanhDong}) · kho +${kq.congKho} · ${kq.daoButToan} bút toán — ${qd.lyDo}`)
    return 'da-dao'
}

/** Làm nốt các phiếu đã huỷ mà gãy giữa chừng (CAN_LAM_NOT). Trả true nếu gặp lỗi mất CSDL (lượt nên dừng). */
async function lamNotPhieuGay(sp: Sp, nhan: string, chinhKho?: ChinhKho): Promise<boolean> {
    const ds = CAN_LAM_NOT.get(sp)
    if (!ds?.size) return false
    for (const [soPhieu, x] of [...ds].slice(0, TRAN_MOI_LUOT)) {
        const kq = await daoMotPhieu(sp, x.k, { chinhKho })
        if (!kq.loi) {
            ds.delete(soPhieu)
            console.log(`[HoanTien] ${nhan}: đã làm nốt ${soPhieu} · kho +${kq.congKho} · ${kq.daoButToan} bút toán`)
            continue
        }
        if (laLoiKetNoiCsdl(kq.loi)) {
            // Mất CSDL không phải lỗi của phiếu ⇒ không tính lượt, dừng cả lượt
            console.warn(`[HoanTien] ${nhan}: ${soPhieu} làm nốt gặp mất CSDL — lượt sau làm tiếp: ${kq.loi}`)
            return true
        }
        x.lan++
        if (x.lan >= LAM_NOT_TOI_DA) {
            ds.delete(soPhieu)
            console.warn(`[HoanTien] ${nhan}: ${soPhieu} làm nốt hỏng ${x.lan} lần — ${kq.loi} — THÔI tự làm, chạy công cụ admin lamNot`)
        } else console.warn(`[HoanTien] ${nhan}: ${soPhieu} làm nốt hỏng (lần ${x.lan}) — ${kq.loi}`)
    }
    return false
}

/** Đẩy tin (push app) — bộ kiểm thay bằng bản giả để khỏi nạp routes/notifications. */
type GuiTin = (sp: Sp, tieuDe: string, noiDung: string, duLieu: Record<string, any>) => Promise<unknown>
const guiTinThat: GuiTin = async (sp, tieuDe, noiDung, duLieu) => {
    const { sendPushToStore } = await import('../routes/notifications')
    return sendPushToStore(sp, tieuDe, noiDung, duLieu as any)
}

async function baoDaDao(sp: Sp, nhan: string, soPhieu: string[], guiTin: GuiTin = guiTinThat) {
    if (!soPhieu.length) return
    try {
        const tx: any[] = await sp.transaction.findMany({ where: { receiptNumber: { in: soPhieu } }, select: { id: true } })
        const coHd = sp.eInvoice ? await sp.eInvoice.count({ where: { transactionId: { in: tx.map(x => x.id) }, status: { in: [...DA_XUAT_HD] } } }).catch(() => 0) : 0
        const tieuDe = `🧾 Đã huỷ ${soPhieu.length} phiếu bán — sàn hoàn tiền toàn bộ`
        const noiDung = `${nhan}: ${soPhieu.slice(0, 5).join(', ')}${soPhieu.length > 5 ? ` (+${soPhieu.length - 5})` : ''}.`
            + (coHd ? ` ${coHd} phiếu đã xuất hoá đơn điện tử — kế toán lập HĐ điều chỉnh.` : '')
        const tin = await sp.notification.create({ data: { type: 'return_request', title: tieuDe, message: noiDung.slice(0, 500) } }).catch(() => null)
        await guiTin(sp, tieuDe, noiDung.slice(0, 300), { id: tin?.id, type: 'return_request', route: 'returns' })
    } catch (e) {
        console.warn(`[HoanTien] ${nhan}: báo tin hỏng — ${moTaLoi(e)}`)
    }
}

/**
 * Shopee — sau mỗi lượt đồng bộ trả hàng: vụ trả 45 ngày gần nhất đã ACCEPTED / REFUND_PAID (và cả vụ bị từ chối — tiền
 * vẫn có thể bị hoàn) mà phiếu bán còn sống ⇒ hỏi số quyết toán cuối; hoàn TOÀN BỘ thì đảo (đơn còn trong bảng hay đã dọn
 * đều được). Tối đa TRAN_MOI_LUOT đơn mỗi lượt, mỗi đơn soát lại sau GIO_SOAT_LAI (vụ từ chối: GIO_SOAT_LAI_TU_CHOI).
 */
export async function soatTienHoanShopeeTheoLich(
    sp: Sp, channel: { id: string; name?: string | null },
    docEscrow: (sn: string) => Promise<EscrowGon | null>,
    o: { cheDo?: CheDoKho | null; bayGio?: number; guiTin?: GuiTin; chinhKho?: ChinhKho } = {},
): Promise<{ xet: number; daDao: number; seDao: number; loi: number }> {
    const cheDo = o.cheDo !== undefined ? o.cheDo : cheDoKhoTuBien(process.env.DAO_PHIEU_HOAN_TIEN)
    const bayGio = o.bayGio ?? Date.now()
    const nhan = String(channel.name || channel.id)
    const ra = { xet: 0, daDao: 0, seDao: 0, loi: 0 }
    // Bản này vừa mất CSDL mà không phục vụ request nào (bị cắt CPU) ⇒ hỏi Shopee cũng chỉ để gãy ở câu ghi đầu tiên
    if (nenNghiLichNen()) { console.log(`[HoanTien] ${nhan}: bỏ lượt soát tiền hoàn — bản này vừa mất CSDL, đang không có request`); return ra }
    if (cheDo && await lamNotPhieuGay(sp, nhan, o.chinhKho)) { ra.loi++; return ra }
    const ung: any[] = await sp.$queryRawUnsafe(`
        SELECT t.id, t."receiptNumber", t.status, COALESCE(t."transactionDate", t."createdAt") AS ngay,
               bool_or(r.status IN ('approved', 'refunded')) AS "daDuyet"
        FROM "ReturnOrder" r
        JOIN "Transaction" t ON t."receiptNumber" = CASE WHEN r."originalInvoice" LIKE 'SPE-%' THEN 'ONLINE-' || r."originalInvoice"
                                                         ELSE 'ONLINE-SPE-' || r."originalInvoice" END
        WHERE r.code LIKE 'RTN-SH-%' AND r."channelId" = $1 AND r.status IN ('approved', 'refunded', 'rejected')
          AND r."createdAt" > $2::timestamp
          AND t.status NOT IN ('voided', 'returned')
        GROUP BY t.id, t."receiptNumber", t.status, t."transactionDate", t."createdAt"
        ORDER BY t."receiptNumber"
        LIMIT 200`, channel.id, new Date(bayGio - 45 * 86400_000))
    const chon = ung
        .filter(t => (DA_SOAT.get(t.receiptNumber) ?? 0) < bayGio - (t.daDuyet ? GIO_SOAT_LAI : GIO_SOAT_LAI_TU_CHOI))
        .slice(0, TRAN_MOI_LUOT)
    const daDao: string[] = []
    for (const t of chon) {
        DA_SOAT.set(t.receiptNumber, bayGio)
        ra.xet++
        let e: EscrowGon | null
        try {
            e = await docEscrow(String(t.receiptNumber).slice('ONLINE-SPE-'.length))
        } catch (err) {
            ra.loi++
            const m = moTaLoi(err)
            if (/từ chối kênh|error_auth|access_token|thất bại sau/i.test(m)) break   // kênh chết thì đơn sau cũng vậy
            continue
        }
        const kq: KetQuaTuDong = await xuLyDonDaHoan(sp, nhan, t, phanLoaiTienHoanShopee(e), cheDo, o.chinhKho).catch(err => {
            const m = moTaLoi(err)
            console.warn(`[HoanTien] ${nhan}: ${t.receiptNumber} — ${m}`)
            return laLoiKetNoiCsdl(m) ? 'loi-csdl' as const : 'loi' as const
        })
        if (kq === 'da-dao') { ra.daDao++; daDao.push(t.receiptNumber) }
        else if (kq === 'se-dao') ra.seDao++
        else if (kq === 'loi' || kq === 'loi-csdl') ra.loi++
        if (kq === 'loi-csdl') {
            // Mất CSDL: đơn này chưa được xét thật ⇒ không ghi nhớ "đã soát"; dừng lượt — đơn sau cũng sẽ gãy y vậy
            DA_SOAT.delete(t.receiptNumber)
            break
        }
    }
    await baoDaDao(sp, `${nhan} (Shopee)`, daDao, o.guiTin)
    return ra
}

/** TikTok — vụ trả vừa sang 'refunded' mà đơn gốc đã bị dọn (đường cũ chỉ đảo khi còn đơn) ⇒ đảo theo số phiếu. */
export async function daoPhieuTikTokDaHoan(
    sp: Sp, d: { orderSn: string; tienHoan: number | null | undefined; nhan: string },
    o: { cheDo?: CheDoKho | null; guiTin?: GuiTin; chinhKho?: ChinhKho } = {},
): Promise<KetQuaTuDong> {
    const cheDo = o.cheDo !== undefined ? o.cheDo : cheDoKhoTuBien(process.env.DAO_PHIEU_HOAN_TIEN)
    const soPhieu = `ONLINE-TIK-${String(d.orderSn).replace(/^TIK-/, '')}`
    const t = await sp.transaction.findFirst({
        where: { receiptNumber: soPhieu }, select: { id: true, receiptNumber: true, status: true, total: true, transactionDate: true, createdAt: true },
    })
    if (!t || t.status === 'voided' || t.status === 'returned') return 'bo-qua'
    const pl = phanLoaiTienHoanTikTok({ trangThaiVuTra: 'refunded', tienHoan: d.tienHoan, tienPhieu: Number(t.total) || 0 })
    const kq = await xuLyDonDaHoan(sp, d.nhan, { id: t.id, receiptNumber: t.receiptNumber, status: t.status, ngay: t.transactionDate || t.createdAt }, pl, cheDo, o.chinhKho)
    if (kq === 'da-dao') await baoDaDao(sp, `${d.nhan} (TikTok)`, [soPhieu], o.guiTin)
    return kq
}
