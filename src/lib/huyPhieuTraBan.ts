/* ═══════════════════════════════════════════════════════════════════════════════
 *  HUỶ PHIẾU KHÁCH TRẢ HÀNG LẬP NHẦM — 31/12/2026 (PUT /api/returns/:id/cancel)
 *
 *  Trả hàng ở Giao dịch / POS ghi xong tiền, nợ, kho, sổ ngay lúc lập. Trước đây chọn nhầm món hay nhầm phiếu thì hết đường lui: trang Trả hàng khoá
 *  phiếu, phiếu bán cũng không huỷ hay sửa được nữa vì «đã có trả hàng». Huỷ là đảo đúng những gì lần trả đó đã làm, tất cả trong MỘT giao dịch: hỏng ở
 *  bước nào thì chưa có gì thay đổi. Phiếu còn nguyên để tra, trạng thái 'cancelled' — mọi nơi đếm hàng trả đều bỏ trạng thái này.
 *  Phiếu GIẢM GIÁ sau bán (mã GG-, lib/giamGiaHangBan) huỷ chung đường này: không có hàng để đưa lại nên chỉ đảo tiền, nợ, sổ.
 *
 *  Không chặn khi kỳ kế toán đã khoá, như huỷ phiếu bán: bút toán đảo mang ngày HÔM NAY.
 * ═══════════════════════════════════════════════════════════════════════════════ */
import { tienGiamGiaPhieu } from './autoJournal'
import { refsOfReturn, reverseJournalRefs } from './autoJournalPurchase'
import { ghiChuLoHu } from './hangHuKhachTra'
import { layHangTraXuongXe, nhanTrangThaiChuyen, type ChuyenXe } from './donBanTrenXe'
import { hoaDonDieuChinhCua, xepTheoHoaDon } from './hangTraVaHoaDon'
import { gioVN } from './nguonPhieu'
import {
    CACH_HOAN_GHI_RO, chiaSoDaTra, laPhieuGiamGia, lyDoKhoaPhieuTra, phanTruNoCuaPhieuTra, PHIEU_TRA_KHONG_TINH, viecPhieuTra, type NguonPhieuTra,
} from './traHangPhieu'
import { adjustSellableStock, getOrCreateDefaultWarehouse, laDichVu } from './warehouseHelper'

export class LoiHuyTra extends Error {
    constructor(public ma: number, loi: string, public code?: string, public them?: Record<string, unknown>) { super(loi) }
}

const so = (v: unknown) => Number(v) || 0
const tienVN = (n: number) => `${Math.round(n).toLocaleString('vi-VN')}đ`

export interface NguoiHuyTra { userId: string; userName: string; lyDo?: string | null; dongYAmKho?: boolean }

/**
 * Phiếu lập SAU đã tính tiền dựa vào phiếu `ma` này: phải huỷ phiếu sau trước, không thì khách được hoàn sai mà không ai hay. null = huỷ được ngay.
 *  - Huỷ phiếu GIẢM GIÁ: khách đã trả món đó sau khi giảm, lần trả ấy hoàn theo giá đã giảm.
 *  - Huỷ phiếu TRẢ HÀNG: sau nó món ấy được giảm giá (tiền giảm chia cho số hàng khách còn giữ lúc đó) rồi lại bị trả tiếp.
 * Chỉ có hàng trả với nhau thì huỷ thứ tự nào cũng được: tiền hoàn mỗi lần không phụ thuộc lần khác.
 */
async function phieuTinhTheo(prisma: any, ban: any, ma: string): Promise<string | null> {
    const cung: any[] = await prisma.returnOrder.findMany({
        where: { OR: [{ originalInvoice: ban.receiptNumber }, { transactionId: ban.id }], status: { notIn: PHIEU_TRA_KHONG_TINH } },
        select: { code: true, items: { select: { productId: true, quantity: true, unitPrice: true, dongId: true } } }, orderBy: { createdAt: 'asc' },
    })
    if (!cung.some(x => laPhieuGiamGia(x.code))) return null
    const dong: any[] = await prisma.transactionItem.findMany({ where: { transactionId: ban.id }, select: { id: true, productId: true, quantity: true, lineTotal: true } })
    const mon = cung.flatMap(x => (x.items || []).map((i: any) => ({ ...i, ma: x.code })))
    const { phanCuaMon } = chiaSoDaTra(dong, mon, { subtotal: so(ban.subtotal), giamGiaPhieu: tienGiamGiaPhieu(ban) })
    const dongCua = new Map<string, Set<string>>(cung.map(x => [x.code, new Set<string>()]))
    mon.forEach((m, k) => { for (const id of [m.dongId, ...phanCuaMon[k]!.map(p => p.id)]) if (id) dongCua.get(m.ma)!.add(id) })
    const chung = (a: string, b: string) => [...dongCua.get(a)!].some(id => dongCua.get(b)!.has(id))
    const sau = cung.slice(cung.findIndex(x => x.code === ma) + 1).map(x => x.code as string)
    const traSau = (tu: string, ds: string[]) => ds.filter(x => !laPhieuGiamGia(x) && chung(tu, x)).pop()
    if (laPhieuGiamGia(ma)) return traSau(ma, sau) ?? null
    for (const [i, giam] of sau.entries()) {
        const tra = laPhieuGiamGia(giam) && chung(ma, giam) ? traSau(giam, sau.slice(i + 1).filter(x => chung(ma, x))) : undefined
        if (tra) return tra
    }
    return null
}

/** `r` = phiếu trả kèm `items`, `nguon` = nguồn THẬT của phiếu (nguonThatCuaCacPhieuTra). */
export async function huyPhieuTraBan(prisma: any, r: any, nguon: NguonPhieuTra, o: NguoiHuyTra): Promise<{ phieu: any; ban: any | null }> {
    if (nguon === 'san' || nguon === 'kiotviet') throw new LoiHuyTra(409, lyDoKhoaPhieuTra(nguon, r.code)!, 'PHIEU_TRA_KHOA')
    if (r.status === 'cancelled') throw new LoiHuyTra(409, `Phiếu ${r.code} đã huỷ trước đó.`, 'DA_HUY')
    if (!viecPhieuTra(r, nguon).huy_phieu) throw new LoiHuyTra(409, `Phiếu ${r.code} chưa hoàn tiền — bấm «Từ chối» hoặc «Xoá», không cần huỷ.`)
    const taiQuay = nguon === 'quay', giamGia = laPhieuGiamGia(r.code), tenPhieu = giamGia ? 'phiếu giảm giá' : 'phiếu trả'
    if (taiQuay ? !r.transactionId || !CACH_HOAN_GHI_RO.includes(String(r.refundMethod)) : !!r.transactionId) {
        throw new LoiHuyTra(409, `Phiếu ${r.code} lập theo cách cũ, không ghi rõ đã trừ nợ bao nhiêu nên máy không tự huỷ được. Khách lấy lại hàng thì bán thành phiếu mới.`, 'PHIEU_CU')
    }
    // Trước 03/12/2026 nút «Hoàn tiền» lập kèm một phiếu bán ÂM mã RF- (lib/hangTraTrongKy): huỷ riêng phiếu trả là phiếu âm đó còn lại
    const phieuAm = await prisma.transaction.findFirst({
        where: { receiptNumber: { startsWith: 'RF-' }, status: { not: 'voided' }, notes: `Hoàn tiền phiếu ${r.code}` }, select: { receiptNumber: true },
    })
    if (phieuAm) throw new LoiHuyTra(409, `Phiếu ${r.code} lập theo cách cũ, kèm phiếu âm ${phieuAm.receiptNumber} — máy không tự huỷ được.`, 'PHIEU_CU')

    const ban = taiQuay ? await prisma.transaction.findUnique({ where: { id: r.transactionId } }) : null
    if (taiQuay && !ban) throw new LoiHuyTra(409, `Không còn thấy phiếu bán ${r.originalInvoice} của phiếu ${r.code} — không huỷ được.`)
    if (ban?.status === 'voided') throw new LoiHuyTra(409, `Phiếu bán ${ban.receiptNumber} đã huỷ — không huỷ ${tenPhieu} của nó được nữa.`)
    if (ban) {
        /* Hoá đơn điều chỉnh giảm đã gửi cơ quan thuế thì hàng trả là chuyện đã khai: huỷ phiếu ở đây là hoá đơn giảm mà sổ không giảm. */
        const phieu = [{ ma: r.code, idBan: ban.id }] as any[]
        if ((await xepTheoHoaDon(prisma, phieu)).daDieuChinh.length) {
            const to = (await hoaDonDieuChinhCua(prisma, phieu)).get(r.code)
            throw new LoiHuyTra(409, `Phiếu ${r.code} đã lập hoá đơn điều chỉnh${to?.so ? ` số ${to.so} ngày ${to.ngay.split('-').reverse().join('/')}` : ''} gửi cơ quan thuế nên không huỷ được nữa. ${giamGia ? 'Muốn tính lại giá thì nhờ kế toán lập hoá đơn điều chỉnh tăng.' : 'Khách lấy lại hàng thì bán thành phiếu mới.'}`, 'CO_HOA_DON')
        }
        const sau = await phieuTinhTheo(prisma, ban, r.code)
        if (sau) throw new LoiHuyTra(409, `Phiếu trả ${sau} lập sau đã tính tiền hoàn theo ${tenPhieu} ${r.code} — huỷ ${sau} trước rồi huỷ phiếu này.`, 'PHIEU_SAU')
    }

    // ── Trả ngay trên xe: hàng nằm ở kho xe, chuyến đã trừ số bán ──
    let chuyen: ChuyenXe | null = null
    const trenXe = new Map<string, any>()
    let tienMatTaiXe = 0
    if (ban?.channel === 'van') {
        const vet = await prisma.salesTripLog.findFirst({ where: { action: 'return', metadata: { contains: `"returnCode":"${r.code}"` } }, select: { tripId: true, metadata: true } })
        if (vet) {
            chuyen = await prisma.salesTrip.findUnique({ where: { id: vet.tripId }, select: { id: true, code: true, warehouseId: true, status: true } })
            if (!chuyen || ['closed', 'cancelled'].includes(String(chuyen.status))) {
                throw new LoiHuyTra(409, `Phiếu ${r.code} lập trên chuyến xe ${chuyen?.code ?? ''} ${nhanTrangThaiChuyen(chuyen?.status ?? 'closed')}: hàng và tiền của chuyến đã đối soát xong nên không huỷ được.${giamGia ? '' : ' Khách lấy lại hàng thì bán thành phiếu mới.'}`, 'CHUYEN_DA_DONG')
            }
            const m = JSON.parse(vet.metadata || '{}')
            tienMatTaiXe = so(m.cashRefund)
            for (const d of m.items || []) if (d?.productId) trenXe.set(String(d.productId), d)
        }
    }

    const branchId: string | null = r.branchId ?? null
    await getOrCreateDefaultWarehouse(prisma, branchId)   // tạo trước, NGOÀI giao dịch
    const lyDo = String(o.lyDo || '').replace(/[[\]]/g, ' ').trim().slice(0, 300)
    const dau = `[Huỷ ${gioVN(new Date())} — ${o.userName}${lyDo ? `: ${lyDo}` : ''}]`

    const kq = await prisma.$transaction(async (tx: any) => {
        // GIÀNH PHIẾU: hai người cùng bấm huỷ thì chỉ một lượt qua
        const gianh = await tx.returnOrder.updateMany({
            where: { id: r.id, status: r.status }, data: { status: 'cancelled', notes: `${r.notes ? `${r.notes}\n` : ''}${dau}`.slice(-2000) },
        })
        if (gianh.count !== 1) throw new LoiHuyTra(409, `Phiếu ${r.code} vừa đổi ở máy khác — tải lại rồi làm lại.`, 'DA_HUY')

        if (ban) {
            const conLai: any[] = await tx.returnOrder.findMany({
                where: { OR: [{ originalInvoice: ban.receiptNumber }, { transactionId: ban.id }], status: { notIn: PHIEU_TRA_KHONG_TINH } },
                select: { createdAt: true, reason: true, totalRefund: true, refundAmount: true, refundMethod: true }, orderBy: { createdAt: 'desc' },
            })
            const conNo = Math.round(so(ban.total) - so(ban.amountReceived) - conLai.reduce((s, x) => s + phanTruNoCuaPhieuTra(x), 0))
            // Phần nợ mà lần trả này đã trừ nay khách lại nợ. Phiếu bán thu đủ thì dù số đã thu lệch tổng (dữ liệu cũ) cũng không biến thành phiếu nợ.
            const lai = conNo > 0 && (ban.status === 'partial' || phanTruNoCuaPhieuTra(r) > 0) ? 'partial' : 'completed'
            const doi = await tx.transaction.updateMany({
                where: { id: ban.id, status: ban.status, returnedAt: ban.returnedAt ?? null, amountReceived: ban.amountReceived },
                data: { status: lai, returnedAt: conLai[0]?.createdAt ?? null, returnReason: conLai[0]?.reason ?? null },
            })
            if (doi.count !== 1) throw new LoiHuyTra(409, `Phiếu bán ${ban.receiptNumber} vừa được trả hàng / thu nợ ở máy khác — tải lại rồi làm lại.`)
        }

        // ── Kho: đúng những dòng thẻ kho mà phiếu trả đã ghi ──
        const the: any[] = await tx.inventoryTransaction.findMany({
            where: { referenceId: r.code, type: { in: ['return', 'dispose'] }, referenceType: { in: ['return', 'return_damaged', 'sale_return', 'sale_return_dispose'] } }, orderBy: { createdAt: 'asc' },
        })
        const canLay = new Map<string, number>()
        for (const t of the) if (t.type === 'return') canLay.set(t.productId, (canLay.get(t.productId) || 0) + so(t.quantity))
        const amKho: Array<Record<string, unknown>> = []
        for (const [productId, sl] of canLay) {
            if (sl <= 0) continue   // món chỉ có hàng hư: dòng thẻ kho mang số 0, chưa từng vào tồn bán được
            const sp = await tx.product.findUnique({ where: { id: productId }, select: { stock: true, name: true, sku: true, productType: true } })
            if (!sp || laDichVu(sp)) continue
            const ton = trenXe.has(productId)
                ? so((await tx.warehouseStock.findUnique({ where: { warehouseId_productId: { warehouseId: chuyen!.warehouseId, productId } }, select: { quantity: true } }))?.quantity)
                : so(sp.stock)
            if (ton < sl) amKho.push({ productId, ten: sp.name, sku: sp.sku, ton, can: sl, ...(trenXe.has(productId) ? { trenXe: true } : {}) })
        }
        const thieuTrenXe = amKho.filter(x => x.trenXe)
        if (thieuTrenXe.length) throw new LoiHuyTra(409, `Trên xe không còn đủ hàng để đưa lại khách: ${thieuTrenXe.map(x => `${x.ten} còn ${x.ton}, cần ${x.can}`).join('; ')}.`)
        if (amKho.length && !o.dongYAmKho) {
            throw new LoiHuyTra(409, `Hàng trả đã nhập kho nhưng nay không còn đủ để đưa lại khách: ${amKho.map(x => `${x.ten} còn ${x.ton}, cần ${x.can}`).join('; ')}. Vẫn huỷ thì tồn sẽ âm.`, 'AM_KHO', { amKho })
        }
        for (const t of the) {
            // 'dispose' là DẤU của hàng trả đã huỷ bỏ (routes/returns.ts), chưa từng vào tồn: chỉ xoá dấu, không trừ tồn
            const laTrenXe = trenXe.has(t.productId)
            if (!laTrenXe && t.type === 'return' && so(t.quantity)) {
                if (!(await tx.product.findUnique({ where: { id: t.productId }, select: { id: true } }))) continue   // mã đã xoá khỏi danh mục
                await adjustSellableStock(tx, t.productId, t.branchId ?? null, -so(t.quantity), 'return_cancel')
            }
            await tx.inventoryTransaction.create({
                data: {
                    type: t.type, productId: t.productId, productName: t.productName, productSku: t.productSku, quantity: 0 - so(t.quantity),
                    reason: `Huỷ phiếu trả hàng ${r.code} (${r.originalInvoice})`, note: laTrenXe ? `Hàng rời xe (chuyến ${chuyen!.code})` : lyDo || null,
                    referenceId: r.code, referenceType: 'return_cancel', unitPrice: t.unitPrice || 0, costPriceAfter: t.costPriceAfter,
                    branchId: t.branchId ?? null, userId: o.userId, userName: o.userName,
                },
            })
        }
        if (chuyen) {
            const dong = [...trenXe.values()].map(d => ({ productId: String(d.productId), sku: d.sku ?? null, soLuong: so(d.qty) }))
            const duoc = await layHangTraXuongXe(tx, chuyen, dong, so(r.totalRefund), {
                notes: `Huỷ ${tenPhieu} ${r.code} (${ban.receiptNumber}): ${giamGia ? '' : `${dong.reduce((s, d) => s + d.soLuong, 0)} sp rời xe, `}chuyến tính lại ${tienVN(so(r.totalRefund))}`,
                userId: o.userId, userName: o.userName,
                metadata: { transactionId: ban.id, receiptNumber: ban.receiptNumber, returnCode: r.code, refund: so(r.totalRefund), debtReduction: phanTruNoCuaPhieuTra(r), cashRefund: tienMatTaiXe },
            })
            if (!duoc) throw new LoiHuyTra(409, `Chuyến xe ${chuyen.code} vừa đóng — không huỷ được ${tenPhieu} lập trên xe nữa.`, 'CHUYEN_DA_DONG')
        }
        // ── Hàng hư của lần trả: lô phải còn nguyên trong kho hư hỏng (xử lý theo mã, không chọn lô, thì chỉ thấy ở số tồn của kho đó) ──
        const lo: any[] = await tx.damagedEntry.findMany({ where: { loai: 'nhap', ghiChu: ghiChuLoHu(r.code, r.originalInvoice) } })
        for (const l of lo) {
            const bo = await tx.damagedEntry.deleteMany({ where: { id: l.id, conLai: l.quantity } })
            const lay = await tx.warehouseStock.updateMany({
                where: { warehouseId: l.warehouseId, productId: l.productId, quantity: { gte: l.quantity } }, data: { quantity: { decrement: l.quantity } },
            })
            if (bo.count !== 1 || lay.count !== 1) throw new LoiHuyTra(409, `Hàng hư «${l.productName}» của phiếu ${r.code} đã được xử lý ở kho hư hỏng — không huỷ phiếu trả được nữa.`, 'DA_XU_LY_HANG_HU')
        }

        // ── Doanh số và nợ của khách ──
        if (ban?.customerId) {
            await tx.customer.updateMany({
                where: { id: ban.customerId }, data: { totalPurchases: { increment: so(r.totalRefund) }, ...(ban.status === 'returned' ? { totalOrders: { increment: 1 } } : {}) },
            })
        }
        const daTru: any[] = ban && phanTruNoCuaPhieuTra(r) > 0 ? await tx.debtEntry.findMany({ where: { type: 'return', description: { endsWith: `(${r.code})` } } }) : []
        for (const e of daTru) {
            const [kh] = await tx.customer.findMany({ where: { id: e.customerId }, select: { id: true } })
            if (!kh) continue
            const sau = await tx.customer.update({ where: { id: kh.id }, data: { debt: { increment: so(e.amount) } }, select: { debt: true, name: true, phone: true } })
            // ⚠ Đầu câu mô tả khớp TX_LINKED_ENTRY ở routes/customers.ts: đổi chữ là lịch sử nợ của khách đếm khoản này hai lần
            await tx.debtEntry.create({
                data: { customerId: kh.id, customerName: sau.name || e.customerName, phone: sau.phone || null, type: 'debt', amount: so(e.amount), description: `Huỷ ${tenPhieu} ${r.code} - HĐ ${ban.receiptNumber}`, balance: so(sau.debt) },
            })
        }

        // ── Sổ: chỉ đảo dòng CÒN SỐNG (đảo lần hai là trùng khoá `reference`, Postgres huỷ luôn cả giao dịch) ──
        const but: any[] = await tx.journalEntry.findMany({
            where: { OR: [{ reference: { in: refsOfReturn(r.code) } }, ...r.items.map((i: any) => ({ reference: `RETCOGS-${r.code}-${i.id}` }))] }, select: { reference: true },
        })
        const refs = but.map(x => String(x.reference))
        const daDao = new Set((refs.length ? await tx.journalEntry.findMany({ where: { reference: { in: refs.map(x => `VOID-${x}`) } }, select: { reference: true } }) : []).map((x: any) => x.reference))
        const song = refs.filter(x => !daDao.has(`VOID-${x}`))
        if (await reverseJournalRefs(tx, song, { branchId, userId: o.userId }) !== song.length) {
            throw new LoiHuyTra(500, `Không đảo được bút toán của ${tenPhieu} — CHƯA huỷ gì cả, thử lại.`, 'KHONG_GHI_DUOC_SO')
        }
        return {
            phieu: await tx.returnOrder.findUnique({ where: { id: r.id }, include: { items: true } }),
            ban: ban ? await tx.transaction.findUnique({ where: { id: ban.id }, include: { items: true, payments: true } }) : null,
        }
    }, { timeout: 60_000, maxWait: 15_000 })

    await prisma.auditLog.create({
        data: {
            userId: o.userId, userName: o.userName, action: 'cancel_return', entity: 'ReturnOrder', entityId: r.id,
            details: JSON.stringify({ code: r.code, phieuBan: r.originalInvoice, tongHoan: r.totalRefund, tienDaChi: r.refundAmount, lyDo: lyDo || null }),
        },
    }).catch(() => null)   // nhật ký hỏng không được báo hỏng việc đã làm xong
    return kq
}
