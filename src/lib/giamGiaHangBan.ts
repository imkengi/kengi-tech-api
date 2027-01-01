/* ═══════════════════════════════════════════════════════════════════════════════
 *  GIẢM GIÁ HÀNG BÁN SAU KHI ĐÃ BÁN — 31/12/2026 (PUT /api/transactions/:id/giam-gia)
 *
 *  Hàng lỗi nhẹ, giao trễ, báo nhầm giá: khách vẫn giữ hàng, cửa hàng bớt tiền. Trước đây phải «trả» rồi bán lại (kho nhảy hai lần) hoặc chi tiền ngoài
 *  sổ, doanh thu và thuế thì giữ nguyên số cũ.
 *
 *  Lưu thành một dòng ReturnOrder mã GG-… (lib/traHangPhieu.laPhieuGiamGia) để đi chung đường với hàng trả: trừ nợ của phiếu trước, phần dư chi tiền; doanh
 *  thu giảm ở NGÀY GIẢM, tháng đã bán giữ nguyên số; đơn đã xuất hoá đơn thì chờ hoá đơn điều chỉnh; lập nhầm thì huỷ ở trang Trả hàng. Không đụng kho và
 *  giá vốn. Khách trả hàng sau đó được hoàn theo giá đã giảm (lib/traHangPhieu.dongSauGiam).
 *
 *  Tiền người dùng gõ là tiền hàng CHƯA thuế; phiếu có thuế thì cộng phần thuế theo đúng tỷ lệ của phiếu, như trả hàng. Bộ soát: check:giam-gia-hang-ban.
 * ═══════════════════════════════════════════════════════════════════════════════ */
import { tienGiamGiaPhieu } from './autoJournal'
import { postReturnCashOut, postReturnJournal } from './autoJournalPurchase'
import { nextCode } from './codeGenerator'
import { chuyenDangMoCuaDon, truSoBanChuyen } from './donBanTrenXe'
import { moTaLoi } from './gomLoi'
import { noBiDatLai, noGoDuoc } from './noCuaPhieu'
import {
    cachHoanPhieuTra, cauPhieuVuaThem, dongSauGiam, donViCuaDong, giaTriTraCuaDong, laPhieuGiamGia, noConLaiCuaPhieu, phanTruNoCuaPhieuTra, PHIEU_TRA_KHONG_TINH,
} from './traHangPhieu'

export class LoiGiamGia extends Error {
    constructor(public ma: number, loi: string, public code?: string) { super(loi) }
}

export interface YeuCauGiamGia {
    /** Giảm từng dòng: tiền chưa thuế của cả dòng */
    dong?: Array<{ dongId?: string; tien?: number | string }>
    /** Hoặc giảm chung một số tiền chưa thuế: chia xuống các dòng theo giá trị hàng khách đang giữ */
    tongGiam?: number | string
    lyDo?: string
    hoanTien?: 'tien_mat' | 'chuyen_khoan'
    /** Mã các phiếu trả / giảm giá màn hình đang thấy (daTraTruoc + giamGiaTruoc lúc xem trước) — chống bấm lại thành hai phiếu, lib/traHangPhieu.cauPhieuVuaThem */
    daThay?: string[]
    xemTruoc?: boolean
}

const so = (v: unknown) => Number(v) || 0
const tienVN = (n: number) => `${Math.round(n).toLocaleString('vi-VN')}đ`

/** `phieu` = phiếu bán kèm items (có product.baseUnit + unitConversions), đã qua chặn chi nhánh và phiếu đồng bộ. `yc.xemTruoc` ⇒ chỉ tính, không ghi. */
export async function giamGiaHangBan(prisma: any, phieu: any, yc: YeuCauGiamGia, o: { userId: string; userName: string; maChuyen?: string | null }) {
    if (phieu.status !== 'completed' && phieu.status !== 'partial') {
        throw new LoiGiamGia(400, `Phiếu ${phieu.receiptNumber} ${phieu.status === 'voided' ? 'đã huỷ' : phieu.status === 'returned' ? 'đã trả hết hàng' : 'chưa bán xong'} — không giảm giá được.`)
    }
    const xemTruoc = yc.xemTruoc === true
    const lyDo = String(yc.lyDo || '').trim().slice(0, 300)
    const hoanBang: 'cash' | 'bank_transfer' = yc.hoanTien === 'chuyen_khoan' ? 'bank_transfer' : 'cash'

    // ── Mỗi dòng còn bao nhiêu tiền trên số hàng khách đang giữ ──
    const truoc: any[] = await prisma.returnOrder.findMany({
        where: { OR: [{ originalInvoice: phieu.receiptNumber }, { transactionId: phieu.id }], status: { notIn: PHIEU_TRA_KHONG_TINH } },
        select: { code: true, totalRefund: true, refundAmount: true, refundMethod: true, items: { select: { productId: true, quantity: true, unitPrice: true, dongId: true } } },
        orderBy: { createdAt: 'asc' },
    })
    const p = { subtotal: so(phieu.subtotal), giamGiaPhieu: tienGiamGiaPhieu(phieu) }
    const sau = dongSauGiam(phieu.items, truoc.flatMap(r => r.items || []), p)
    const dong = phieu.items.map((d: any) => {
        const s = sau.get(d.id)!, daGiam = Math.round(s.giam)
        return {
            id: d.id as string, productId: d.productId as string, productName: d.productName as string, sku: (d.sku ?? null) as string | null, donVi: donViCuaDong(d, d.product).donVi,
            soLuongBan: d.quantity as number, conGiu: s.con, daGiam, conLai: Math.max(0, giaTriTraCuaDong(d, s.con, p) - daGiam), tien: 0,
        }
    })
    const tongConLai = dong.reduce((s: number, d: any) => s + d.conLai, 0)

    // ── Số tiền giảm lần này. Vượt thì từ chối, không kẹp âm thầm ──
    const docTien = (v: unknown): number => {
        const n = Number(v ?? 0)
        if (!Number.isFinite(n) || n < 0) throw new LoiGiamGia(400, 'Số tiền giảm phải là số không âm.')
        return Math.round(n)
    }
    if (Array.isArray(yc.dong) && yc.dong.length) {
        for (const x of yc.dong) {
            const d = dong.find((i: any) => i.id === x?.dongId)
            if (!d) throw new LoiGiamGia(400, `Phiếu ${phieu.receiptNumber} không có dòng hàng vừa chọn — tải lại phiếu rồi chọn lại.`)
            d.tien += docTien(x.tien)
        }
        for (const d of dong) {
            if (d.tien > d.conLai) throw new LoiGiamGia(400, d.conGiu > 0 ? `"${d.productName}" chỉ còn ${tienVN(d.conLai)} — không giảm ${tienVN(d.tien)} được.` : `"${d.productName}" khách đã trả hết — không còn gì để giảm.`)
        }
    } else {
        const tong = docTien(yc.tongGiam)
        if (tong > tongConLai) throw new LoiGiamGia(400, `Hàng khách đang giữ trên phiếu ${phieu.receiptNumber} chỉ còn ${tienVN(tongConLai)} — không giảm ${tienVN(tong)} được.`)
        let cong = 0, daChia = 0
        if (tong > 0) for (const d of dong) {   // làm tròn theo số cộng dồn: các dòng cộng lại đúng bằng số đã gõ, không dòng nào vượt phần còn lại của nó
            cong += d.conLai
            const toi = Math.round(tong * cong / tongConLai)
            d.tien = toi - daChia
            daChia = toi
        }
    }
    const tienGiam = dong.reduce((s: number, d: any) => s + d.tien, 0)
    const thue = Math.max(0, so(phieu.tax)), coSoThue = p.subtotal - p.giamGiaPhieu
    const vatGiam = thue > 0 && coSoThue > 0 ? Math.round(thue * tienGiam / coSoThue) : 0
    const tongGiam = tienGiam + vatGiam
    const conNoTruoc = noConLaiCuaPhieu(phieu, truoc.reduce((s, r) => s + phanTruNoCuaPhieuTra(r), 0))
    const truNo = Math.min(conNoTruoc, tongGiam), tienChi = tongGiam - truNo
    const refundMethod = cachHoanPhieuTra(truNo, tienChi, hoanBang)
    const trangThaiMoi: string = phieu.status === 'partial' && tongGiam > 0 && conNoTruoc - truNo <= 0 ? 'completed' : phieu.status
    // Bán trên xe, chuyến còn mở: chuyến phải nộp ít đi đúng số vừa bớt
    const chuyen = await chuyenDangMoCuaDon(prisma, phieu, o.maChuyen)
    const tomTat = {
        tienGiam, vatGiam, tongGiam, conNoTruoc, truNo, tienChi, refundMethod, hoanTien: hoanBang === 'bank_transfer' ? 'chuyen_khoan' : 'tien_mat', trangThaiMoi, tongConLai, coThue: thue > 0,
        daTraTruoc: truoc.map(r => r.code).filter(ma => !laPhieuGiamGia(ma)), giamGiaTruoc: truoc.map(r => r.code).filter(laPhieuGiamGia), trenXe: chuyen?.code ?? null,
    }
    if (xemTruoc) return { tomTat, dong, phieu: null, ban: null }
    if (tienGiam <= 0) throw new LoiGiamGia(400, tongConLai > 0 ? 'Chưa ghi số tiền giảm.' : `Phiếu ${phieu.receiptNumber} không còn món nào để giảm giá.`)
    if (!lyDo) throw new LoiGiamGia(400, 'Ghi lý do giảm giá — kế toán cần khi lập hoá đơn điều chỉnh.')
    const vuaThem = cauPhieuVuaThem(phieu.receiptNumber, truoc, yc.daThay, 'giảm')
    if (vuaThem) throw new LoiGiamGia(409, vuaThem, 'PHIEU_VUA_DOI')

    const code = await nextCode(prisma, 'priceReductionCodeSeq', 'GG', 4, '-', 'ReturnOrder', 'code')   // ngoài giao dịch: sequence không quay lui theo giao dịch
    const now = new Date(), branchId: string | null = phieu.branchId ?? null
    const chiToi0 = await noBiDatLai(prisma, phieu)
    const kq = await prisma.$transaction(async (tx: any) => {
        // GIÀNH PHIẾU, cùng điều kiện với trả hàng / thu nợ / huỷ: hai thao tác cùng lúc thì chỉ một lượt qua
        const gianh = await tx.transaction.updateMany({
            where: { id: phieu.id, status: phieu.status, returnedAt: phieu.returnedAt ?? null, amountReceived: phieu.amountReceived },
            data: { status: trangThaiMoi, returnedAt: now, returnReason: `Giảm giá: ${lyDo}` },
        })
        if (gianh.count !== 1) throw new LoiGiamGia(409, `Phiếu ${phieu.receiptNumber} vừa được trả hàng / thu nợ / huỷ ở thao tác khác — tải lại rồi làm lại.`)
        const gg = await tx.returnOrder.create({
            data: {
                code, originalInvoice: phieu.receiptNumber, transactionId: phieu.id, customerName: phieu.customerName || 'Khách lẻ', customerPhone: phieu.customerPhone || null,
                reason: lyDo, totalRefund: tongGiam, refundAmount: tienChi, refundMethod, status: 'completed', processedAt: now, refundedAt: tienChi > 0 ? now : null, staffName: o.userName, branchId,
                notes: [
                    `Giảm giá sau bán cho phiếu ${phieu.receiptNumber}`, truNo > 0 ? `trừ nợ ${tienVN(truNo)}` : '',
                    tienChi > 0 ? `chi ${hoanBang === 'bank_transfer' ? 'chuyển khoản' : 'tiền mặt'} ${tienVN(tienChi)}` : '', vatGiam > 0 ? `gồm VAT ${tienVN(vatGiam)}` : '',
                    chuyen ? `trên xe (chuyến ${chuyen.code})` : '',
                ].filter(Boolean).join(' — '),
                items: {
                    create: dong.filter((d: any) => d.tien > 0).map((d: any) => ({
                        productId: d.productId, productName: d.productName, sku: d.sku, quantity: 0, unitPrice: d.tien, dongId: d.id, restocked: false, disposed: false,
                    })),
                },
            },
            include: { items: true },
        })
        if (phieu.customerId) {
            const kh = await tx.customer.findUnique({ where: { id: phieu.customerId }, select: { debt: true, name: true, phone: true } })
            const giamNo = kh ? await noGoDuoc(tx, phieu, truNo, so(kh.debt), chiToi0) : 0
            if (kh) await tx.customer.update({ where: { id: phieu.customerId }, data: { totalPurchases: { decrement: tongGiam }, ...(giamNo > 0 ? { debt: { decrement: giamNo } } : {}) } })
            // ⚠ Đầu câu mô tả khớp TX_LINKED_ENTRY và daTruNo ở routes/customers.ts: đổi chữ là lịch sử nợ của khách đếm khoản này hai lần
            if (giamNo > 0) await tx.debtEntry.create({
                data: {
                    customerId: phieu.customerId, customerName: kh.name || phieu.customerName || 'Khách hàng', phone: kh.phone || null, type: 'return', amount: giamNo,
                    description: `Giảm giá HĐ ${phieu.receiptNumber} (${code})`, balance: so(kh.debt) - giamNo,
                },
            })
        }
        if (chuyen) await truSoBanChuyen(tx, chuyen, [], tongGiam, {
            action: 'return', userId: o.userId, userName: o.userName,
            notes: `Giảm giá sau bán: ${phieu.receiptNumber} → ${code} (bớt ${tienVN(tongGiam)}${truNo > 0 ? `, trừ nợ ${tienVN(truNo)}` : ''})`,
            metadata: { transactionId: phieu.id, receiptNumber: phieu.receiptNumber, returnCode: code, refund: tongGiam, debtReduction: truNo, cashRefund: hoanBang === 'cash' ? tienChi : 0 },
        })
        return { phieu: gg, ban: await tx.transaction.findUnique({ where: { id: phieu.id }, include: { items: true, payments: true } }) }
    }, { maxWait: 8_000, timeout: 30_000 })

    // Sổ ghi SAU khi lưu như trả hàng: hỏng thì phiếu vẫn còn, Đối chiếu sổ sách ghi bù được
    const soOpts = { branchId, userId: o.userId }
    try {
        await postReturnJournal(prisma, { code, customerName: phieu.customerName, originalInvoice: phieu.receiptNumber, totalRefund: tongGiam, refundMethod, vatAmount: vatGiam, branchId, createdAt: now }, soOpts)
        if (truNo > 0 && tienChi > 0) await postReturnCashOut(prisma, { code, amount: tienChi, method: hoanBang, customerName: phieu.customerName, originalInvoice: phieu.receiptNumber, createdAt: now, branchId }, soOpts)
    } catch (e: any) {
        console.error(`[giam-gia] Ghi sổ HỎNG cho ${code} (${phieu.receiptNumber}) — phiếu và nợ đã lưu; vào Đối chiếu sổ sách để ghi bù:`, moTaLoi(e))
    }
    await prisma.auditLog.create({
        data: { userId: o.userId, userName: o.userName, action: 'price_reduction', entity: 'ReturnOrder', entityId: kq.phieu.id, details: JSON.stringify({ code, phieuBan: phieu.receiptNumber, tongGiam, truNo, tienChi, lyDo }) },
    }).catch(() => null)   // nhật ký hỏng không được báo hỏng việc đã làm xong
    return { tomTat, dong, ...kq }
}
