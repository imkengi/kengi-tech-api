/* THU NỢ KHÁCH = MỘT PHIẾU THU «Thu nợ» TRONG SỔ QUỸ — một đường cho MỌI chỗ thu nợ chung của khách (04/12/2026).
 *
 * Trước đây có bốn đường thu nợ chung (không gắn hoá đơn); ba đường chỉ trừ nợ + ghi sổ nợ + bút toán:
 *   - POST /debts {type:'payment'} — trang Công Nợ, app Android       ⇒ bút toán COLLECT-DEBT-<dòng sổ>
 *   - POST /customers/:id/pay-debt — hộp «Thu Công Nợ» ở máy bán hàng ⇒ COLLECT-CUST-<khách>-<dòng sổ>
 *   - công cụ MCP record_debt_payment                                ⇒ COLLECT-DEBT-<dòng sổ>
 * ⇒ Sổ quỹ không có phiếu nào, Dòng tiền (lib/dongTien: đếm phiếu thu + lần trả nợ THEO HOÁ ĐƠN) không thấy đồng nào,
 *   tiền chuyển khoản không gắn tài khoản ngân hàng. Chỉ POST /cash-receipts (debt_collection) lập phiếu thật.
 * Nay cả bốn gọi `thuNoKhach`: phiếu thu + trừ nợ có điều kiện + dòng sổ nợ «Thu nợ - phiếu thu <id>» + bút toán
 * COLLECT-CR-<phiếu> trong MỘT giao dịch. Huỷ ở Sổ quỹ, ở sổ nợ của khách hay xoá dòng ở trang Công Nợ / app đều qua
 * `huyPhieuThu` ⇒ nợ về lại, bút toán đảo, phiếu thành «đã huỷ».
 *
 * KHÔNG dùng cho thu nợ THEO HOÁ ĐƠN (PUT /transactions/:id/pay-debt): tiền ghi vào chính hoá đơn (Payment) và Dòng tiền
 * đã đếm ở dòng «Thu nợ» — lập thêm phiếu thu là đếm hai lần.
 * Không đổi sổ cũ: dòng thu nợ đã ghi theo đường cũ giữ nguyên bút toán COLLECT-DEBT / COLLECT-CUST.
 */
import { postDebtCollectionJournal, reverseJournalByReference } from './autoJournal'
import { noTheoKiotViet, LOI_THU_NO_KIOTVIET } from './noKhachKiotViet'
import { khoaSoChan } from './periodLock'
import { ngayVN } from './vnTime'
import { emitEntityEvent } from './webhookDispatch'

/** Lỗi nghiệp vụ của thu nợ — nơi gọi trả đúng mã HTTP và câu tiếng Việt cho người dùng. */
export class LoiThuNo extends Error {
    constructor(public status: number, message: string, public code?: string) {
        super(message)
        this.name = 'LoiThuNo'
    }
}

/** Lỗi khi ghi ⇒ { status, error, code } cho res.json; null = lỗi lạ (nơi gọi tự trả 500). */
export function loiThuNoChoHttp(e: any): { status: number; error: string; code?: string } | null {
    if (e instanceof LoiThuNo) return { status: e.status, error: e.message, ...(e.code ? { code: e.code } : {}) }
    // Bút toán bị khoá sổ chặn (lib/periodLock loiKhoaSo) — cả giao dịch đã huỷ, chưa phiếu nào được lập
    if (e?.code === 'PERIOD_LOCKED') return { status: 423, error: String(e.message || 'Kỳ kế toán đã khóa sổ'), code: 'PERIOD_LOCKED' }
    return null
}

/** Payload gọn cho webhook phiếu thu */
export const phieuThuGon = (r: any) => ({
    id: r?.id, amount: r?.amount, category: r?.category, description: r?.description,
    receivedVia: r?.receivedVia ?? null, customerId: r?.customerId ?? null, customerName: r?.customerName ?? null,
    reference: r?.reference ?? null, status: r?.status ?? null, date: r?.date, branchId: r?.branchId ?? null,
})

/* Máy bán hàng, app Android, công cụ MCP gửi hình thức dạng mã (cash/transfer/ewallet/card); phiếu thu lưu chữ «Nhận bằng»
 * mà Sổ quỹ hiện và Dòng tiền đọc (dongTien.phuongThucPhieuThu: «Tiền mặt» / «Chuyển khoản»). Mã lạ ⇒ giữ nguyên chữ gửi lên. */
const CACH_NHAN: Record<string, string> = {
    cash: 'Tiền mặt', 'tiền mặt': 'Tiền mặt',
    transfer: 'Chuyển khoản', bank: 'Chuyển khoản', bank_transfer: 'Chuyển khoản', 'chuyển khoản': 'Chuyển khoản',
    ewallet: 'Ví điện tử', card: 'Thẻ',
}
export function cachNhanTuHinhThuc(hinhThuc: unknown): string {
    const t = String(hinhThuc ?? '').trim()
    if (!t) return 'Tiền mặt'
    return CACH_NHAN[t.toLowerCase()] || t
}

/** Dòng sổ nợ do phiếu thu Sổ quỹ sinh ra mang đúng câu này — `revertDebtCollection` và sổ nợ khách dò theo nó. */
export const RX_DONG_PHIEU_THU = /^Thu nợ - phiếu thu (\S+)$/

export interface ThuNoVao {
    customerId: string
    soTien: number
    /** Ngày phiếu (thu lùi được, không được sau hôm nay). Bỏ trống = bây giờ. */
    ngay?: Date | null
    /** Chữ «Nhận bằng» của phiếu. Bỏ trống = theo `hinhThuc` (hoặc «Chuyển khoản» khi có tài khoản). */
    receivedVia?: string | null
    /** Mã hình thức (cash/transfer/ewallet/card) — chọn TK 111/112 cho bút toán khi không có tài khoản ngân hàng. */
    hinhThuc?: string | null
    bankAccountId?: string | null
    /** Mô tả phiếu. Bỏ trống = «Thu nợ khách <tên> (<mã>)» + ghi chú. */
    moTa?: string | null
    ghiChu?: string | null
    reference?: string | null
    /** Tên ghi trên phiếu (mặc định tên khách trong danh mục) */
    customerName?: string | null
    branchId?: string | null
    userId?: string | null
    /** Schema cửa hàng — để phát webhook cash_receipt.created */
    storeSchema?: string | null
}

export interface ThuNoRa {
    phieuThu: any
    dongSo: any
    noConLai: number
    khach: { id: string; name: string; code: string | null; phone: string | null }
}

export async function thuNoKhach(prisma: any, v: ThuNoVao): Promise<ThuNoRa> {
    const soThu = Math.round(Number(v.soTien))
    if (!Number.isFinite(soThu) || soThu <= 0) throw new LoiThuNo(400, 'Số tiền thu phải lớn hơn 0')
    const ngay = v.ngay ? new Date(v.ngay) : new Date()
    if (isNaN(ngay.getTime())) throw new LoiThuNo(400, 'Ngày thu nợ không hợp lệ')

    const khach = await prisma.customer.findUnique({
        where: { id: String(v.customerId || '') },
        select: { id: true, name: true, code: true, phone: true, debt: true },
    })
    if (!khach) throw new LoiThuNo(404, 'Không tìm thấy khách — có thể đã bị xoá')
    // Khách lấy nợ từ KiotViet: thu ở đây bị đồng bộ ghi đè số dư, tiền dễ vào sổ hai lần (lib/noKhachKiotViet)
    if (await noTheoKiotViet(prisma, khach.id)) throw new LoiThuNo(409, LOI_THU_NO_KIOTVIET, 'NO_THEO_KIOTVIET')
    // Ghi lùi được; không ghi trước ngày: nợ đã trừ từ bây giờ mà phiếu lại nằm ở ngày mai
    const ngayPhieu = ngayVN(ngay)
    if (ngayPhieu > ngayVN(new Date())) throw new LoiThuNo(400, 'Ngày thu nợ không được sau hôm nay')
    // Khoá sổ: phiếu lùi ngày vào kỳ đã khoá bị chặn TRƯỚC khi trừ nợ (chứng từ hôm nay không bao giờ bị chặn — periodLock)
    const khoa = await khoaSoChan(prisma, v.branchId ?? null, ngayPhieu).catch(() => null)
    if (khoa) throw new LoiThuNo(423, `Kỳ kế toán đã khóa sổ đến ${khoa.lockDate}. Không lập được phiếu thu nợ vào kỳ đã khóa.`, 'PERIOD_LOCKED')

    /* Thu QUÁ nợ ⇒ từ chối. Ba đường cũ âm thầm cắt số thu xuống bằng số nợ (gõ 1.000.000 mà nợ 800.000 thì ghi 800.000,
     * báo «thành công») — người thu không biết sổ đã ghi khác tiền cầm trong tay. */
    const no = Math.round(Number(khach.debt) || 0)
    if (soThu > no) {
        throw new LoiThuNo(400, no > 0
            ? `Khách chỉ còn nợ ${no.toLocaleString('vi-VN')}đ — số thu không được lớn hơn số nợ`
            : 'Khách không còn nợ — không cần lập phiếu thu nợ')
    }

    const ghiChu = String(v.ghiChu ?? '').trim()
    const moTa = String(v.moTa ?? '').trim()
        || `Thu nợ khách ${khach.name}${khach.code ? ` (${khach.code})` : ''}${ghiChu ? ` — ${ghiChu}` : ''}`
    const bankAccountId = String(v.bankAccountId ?? '').trim() || null
    const receivedVia = String(v.receivedVia ?? '').trim()
        || (bankAccountId ? 'Chuyển khoản' : cachNhanTuHinhThuc(v.hinhThuc))
    const duLieuPhieu = {
        description: moTa,
        amount: soThu,
        category: 'debt_collection',
        date: ngay,
        receivedVia,
        bankAccountId,
        customerId: khach.id,
        customerName: String(v.customerName ?? '').trim() || khach.name,
        reference: String(v.reference ?? '').trim() || null,
        branchId: v.branchId ?? null,
    }

    let noConLai = 0
    let dongSo: any = null
    const phieuThu = await prisma.$transaction(async (tx: any) => {
        /* Trừ CÓ ĐIỀU KIỆN (nợ còn ≥ số thu), phép trừ nguyên tử ở DB: hai máy cùng thu / đồng bộ chen giữa thì lệnh thua
         * trừ 0 dòng ⇒ huỷ cả giao dịch, không phiếu nào được lập (thay vì phiếu đủ tiền mà chỉ trừ được một phần nợ). */
        const tru = await tx.customer.updateMany({
            where: { id: khach.id, debt: { gte: soThu - 0.5 } },
            data: { debt: { decrement: soThu } },
        })
        if (tru.count !== 1) {
            throw new LoiThuNo(409, 'Nợ của khách vừa thay đổi (có thể vừa thu ở máy khác) — tải lại để xem số nợ mới; chưa lập phiếu thu nào')
        }
        const tao = await tx.cashReceipt.create({ data: duLieuPhieu })
        const sauTru = await tx.customer.findUnique({ where: { id: khach.id }, select: { debt: true } })
        let con = Number(sauTru?.debt) || 0
        if (con < 0) {   // nợ lẻ (99.999,6đ) thu tròn 100.000đ ⇒ âm vài hào — kẹp về 0
            await tx.customer.update({ where: { id: khach.id }, data: { debt: 0 } })
            con = 0
        }
        noConLai = con
        dongSo = await tx.debtEntry.create({
            data: {
                customerId: khach.id,
                customerName: khach.name,
                phone: khach.phone || null,
                type: 'payment',
                amount: soThu,
                description: `Thu nợ - phiếu thu ${tao.id}`,
                balance: con,
                // Cùng NGÀY PHIẾU: thu lùi ngày thì sổ nợ, sao kê công nợ (lọc createdAt) và Sổ quỹ nói cùng một ngày
                createdAt: ngay,
            },
        })
        // Bút toán giảm phải thu: Nợ 111/112 / Có 131 — ngày phiếu theo giờ VN
        await postDebtCollectionJournal(tx, {
            amount: soThu,
            refKey: `COLLECT-CR-${tao.id}`,
            date: ngayPhieu,
            paymentType: bankAccountId ? 'bank' : (String(v.hinhThuc ?? '').trim() || receivedVia),
            customerName: khach.name,
            receiptNumber: duLieuPhieu.reference,
            branchId: duLieuPhieu.branchId,
            userId: v.userId ?? null,
        })
        return tao
    })

    // Soi gương sang tài khoản ngân hàng khi khách chuyển khoản vào một tài khoản cụ thể
    if (bankAccountId) {
        await prisma.bankTransaction.create({
            data: {
                bankAccountId,
                type: 'credit',
                amount: soThu,
                description: moTa,
                reference: duLieuPhieu.reference || `CR-${phieuThu.id}`,
                date: ngay,
            },
        }).catch((e: any) => console.error('[thuNoKhach] soi gương ngân hàng hỏng:', e?.message || e))
    }
    emitEntityEvent(prisma, 'cash_receipt.created', phieuThuGon(phieuThu), v.storeSchema ?? undefined).catch(() => { })

    return {
        phieuThu,
        dongSo,
        noConLai,
        khach: { id: khach.id, name: khach.name, code: khach.code ?? null, phone: khach.phone ?? null },
    }
}

// Hoàn tác phần trừ nợ của một phiếu thu debt_collection (khi hủy/xóa phiếu):
// xóa dòng sổ DebtEntry đã ghi lúc tạo phiếu và cộng lại Customer.debt.
export async function revertDebtCollection(prisma: any, receipt: any): Promise<void> {
    if (receipt.category !== 'debt_collection' || !receipt.customerId) return
    const entry = await prisma.debtEntry.findFirst({
        where: { customerId: receipt.customerId, type: 'payment', description: { contains: receipt.id } },
    })
    if (!entry) return
    await prisma.$transaction(async (tx: any) => {
        await tx.debtEntry.delete({ where: { id: entry.id } })
        await tx.customer.update({
            where: { id: receipt.customerId },
            data: { debt: { increment: entry.amount } },
        })
        // Đảo bút toán thu nợ đã post (Nợ 111/112 / Có 131) → post ngược để GL khớp sổ
        await reverseJournalByReference(tx, `COLLECT-CR-${receipt.id}`, { branchId: receipt.branchId ?? null })
    })
}

/** Huỷ MỘT phiếu thu: đổi trạng thái, hoàn phần trừ nợ (kèm đảo bút toán COLLECT-CR) và đảo giao dịch ngân hàng
 *  đã soi gương. Dùng chung cho POST /cash-receipts/:id/cancel, nút «Huỷ phiếu thu» trong sổ nợ của khách
 *  (customers.ts /:id/cancel-receipt) và xoá dòng thu nợ ở trang Công Nợ / app (DELETE /debts/:id). */
export async function huyPhieuThu(prisma: any, existing: any, reason?: unknown): Promise<any> {
    const receipt = await prisma.cashReceipt.update({
        where: { id: existing.id },
        data: {
            status: 'cancelled',
            cancelledAt: new Date(),
            cancelReason: typeof reason === 'string' && reason.trim() ? reason.trim() : null,
        },
    })

    // Restore customer debt if this receipt had reduced it
    await revertDebtCollection(prisma, existing)
        .catch((e: any) => console.error('Debt collection reversal failed:', e.message))

    // Reverse the mirrored bank transaction (withdraw same amount) if it was a bank receipt
    if (existing.bankAccountId) {
        await prisma.bankTransaction.create({
            data: {
                bankAccountId: existing.bankAccountId,
                // 'withdraw' bị module ngân hàng đọc thành TIỀN VÀO ⇒ huỷ phiếu thu lại làm
                // số dư TĂNG. Xem ghi chú dài ở routes/expenses.ts (20/08/2026).
                type: 'debit',
                amount: existing.amount,
                description: `Hủy phiếu thu: ${existing.description}`,
                reference: `CR-CANCEL-${existing.id}`,
                date: new Date(),
            },
        }).catch((e: any) => console.error('Bank transaction reversal failed:', e.message))
    }
    return receipt
}

/**
 * Huỷ MỘT dòng thu nợ trong sổ nợ (DebtEntry type 'payment') — dùng chung cho nút «Huỷ phiếu thu» ở sổ nợ của khách
 * (customers.ts /:id/cancel-receipt) và xoá dòng ở trang Công Nợ / app Android (DELETE /debts/:id).
 *  - Dòng do phiếu thu Sổ quỹ sinh ra ⇒ huỷ CHÍNH phiếu thu (Sổ quỹ/Dòng tiền thấy «đã huỷ», nợ về lại, bút toán đảo).
 *    Trước 04/12/2026 trang Công Nợ chỉ xoá dòng sổ: nợ về lại mà phiếu thu vẫn «hiệu lực», tiền vẫn nằm trong Sổ quỹ.
 *  - Dòng thu nợ THEO HOÁ ĐƠN («Thanh toán nợ HĐ …») ⇒ từ chối: tiền nằm trên hoá đơn; xoá dòng sổ thì nợ khách tăng
 *    mà hoá đơn vẫn ghi đã thu. Huỷ ở thẻ Công nợ của khách (dòng gắn hoá đơn) để hoá đơn quay về ghi nợ.
 *  - Dòng thu nợ thủ công cũ (đường cũ, chưa có phiếu) ⇒ xoá dòng, cộng lại nợ, đảo bút toán COLLECT-CUST / COLLECT-DEBT.
 * Dòng KiotViet nơi gọi tự chặn trước (mỗi nơi một câu báo).
 */
export async function huyDongThuNo(prisma: any, entry: any, o: { lyDo: string; userId?: string | null }): Promise<'phieu-thu' | 'thu-cong'> {
    if (entry?.type !== 'payment') throw new LoiThuNo(400, 'Mục này không phải phiếu thu')
    const moTa = String(entry.description || '')
    const maPhieuThu = RX_DONG_PHIEU_THU.exec(moTa)?.[1]
    const phieuThu = maPhieuThu ? await prisma.cashReceipt.findUnique({ where: { id: maPhieuThu } }) : null
    if (phieuThu) {
        if (phieuThu.status === 'cancelled') throw new LoiThuNo(400, 'Phiếu thu này đã huỷ trước đó — tải lại sổ nợ')
        await huyPhieuThu(prisma, phieuThu, o.lyDo)
        return 'phieu-thu'
    }
    const hoaDon = /^Thanh toán nợ HĐ (\S+)/.exec(moTa)?.[1]
    if (hoaDon) {
        throw new LoiThuNo(409, `Lần thu này ghi vào hoá đơn ${hoaDon} — huỷ ở thẻ Công nợ của khách (trang Khách hàng) để hoá đơn quay về ghi nợ`)
    }
    await prisma.$transaction(async (tx: any) => {
        await tx.debtEntry.delete({ where: { id: entry.id } })
        // updateMany: khách đã bị xoá thì không còn nợ nào để cộng — không ném lỗi
        await tx.customer.updateMany({ where: { id: entry.customerId }, data: { debt: { increment: entry.amount } } })
        /* Đảo bút toán thu nợ của chính dòng này — bản cũ để nguyên: nợ đã về lại mà sổ cái vẫn ghi «đã thu tiền, đã
         * giảm phải thu». Khoá của hai đường cũ: /customers/:id/pay-debt ⇒ COLLECT-CUST-<khách>-<dòng sổ>;
         * POST /debts và MCP ⇒ COLLECT-DEBT-<dòng sổ>. Không có bút toán (dòng nhập tay cũ) thì không đảo gì. */
        await reverseJournalByReference(tx, `COLLECT-CUST-${entry.customerId}-${entry.id}`, { userId: o.userId ?? null })
        await reverseJournalByReference(tx, `COLLECT-DEBT-${entry.id}`, { userId: o.userId ?? null })
    })
    return 'thu-cong'
}
