import { khoaSoChan, loiKhoaSo } from './periodLock'
import { moTaLoi } from './gomLoi'
import { ngayButToan, ngayChungTuVN } from './vnTime'
import { TIEN_TO_DOANH_THU_THEM } from './donHoanTienSan'

// Helpers for auto-generating JournalEntry records from POS transactions.
// Used by both the live POS flow (POST /api/transactions) and the
// batch backfill endpoint (POST /api/tax/auto-journal).
//
// Auto-generated entries are tagged via JournalEntry.referenceType
// (anything other than "manual"), and each entry's `reference` field
// follows a deterministic prefix-based scheme so re-runs are idempotent
// and DELETE /api/tax/auto-journal can clean them up safely.

// referenceType values reserved for auto-generated entries.
// Manual entries keep the model default of "manual".
export const AUTO_JOURNAL_REF_TYPES = [
    'sale',
    'expense',
    'import',
    'payroll',
    'online',
    'cogs',
    'depreciation',
] as const

export type TxWithRelations = {
    id: string
    receiptNumber: string
    customerName?: string | null
    subtotal: number
    discount: number
    /** 'percent' thi `discount` la PHAN TRAM, khong phai so tien */
    discountType?: string | null
    tax: number
    total: number
    amountReceived: number
    createdAt: Date
    /** Ngày bán thật (đồng bộ KiotViet / đơn sàn / kéo bù) — có thì bút toán mang ngày này, không thì createdAt */
    transactionDate?: Date | string | null
    /** Phiếu SỬA của phiếu khác — bút toán mang ngày sửa (xem ngayButToanPhieuBan) */
    revisionOfId?: string | null
    branchId?: string | null
    items: Array<{
        productId: string
        quantity: number
        product?: { costPrice: number } | null
    }>
    payments: Array<{ type: string; amount: number }>
}

/**
 * NGÀY BÚT TOÁN CỦA PHIẾU BÁN (04/12/2026) — MỘT luật cho ghi sổ lúc bán, ghi bù, đối chiếu và công cụ dời ngày sổ cũ.
 *
 *  - Ngày CHỨNG TỪ theo giờ VN: ngày bán thật (`transactionDate`) nếu có, không thì lúc tạo phiếu. Đồng bộ đơn sàn đã
 *    ghi theo ngày đặt đơn từ 03/09; phiếu kéo bù / MISA / nhập lịch sử có createdAt = lúc nhập ⇒ ghi theo createdAt là
 *    dồn doanh thu cũ vào tháng chạy nhập. Mảng thuế cắt kỳ cùng luật này (soHoKinhDoanh.theoNgayChungTu).
 *  - Phiếu SỬA (`revisionOfId`) giữ ngày bán gốc ở transactionDate cho báo cáo, nhưng bút toán ĐẢO phiếu gốc mang ngày
 *    sửa ⇒ phiếu mới cũng phải mang NGÀY SỬA, nếu không kỳ gốc ôm cả phiếu cũ lẫn phiếu mới (doanh thu nhân đôi) còn kỳ
 *    sửa chỉ thấy phần trừ.
 *  - Bản UTC cũ (trước 03/12): đơn bán 00:00–06:59 sáng ghi sang hôm TRƯỚC — mùng 1 rơi về kỳ tháng trước.
 */
export function ngayButToanPhieuBan(tx: { transactionDate?: unknown; createdAt?: unknown; revisionOfId?: string | null }): string {
    return tx?.revisionOfId ? ngayButToan(tx.createdAt || null) : ngayChungTuVN(tx)
}

/**
 * Tài khoản tiền theo loại thanh toán — cùng cách phân loại với Dòng Tiền (lib/dongTien.phuongThucThanhToan).
 * Payment.type đo prod 02/12/2026: cash, bank_transfer, transfer, bank, VIETQR, card, MIXEDCARD, ewallet, MOMO_WALLET, COD.
 * Bản cũ chỉ nhận 'bank' | 'transfer' ⇒ thẻ, ví, VietQR, 'bank_transfer' (đồng bộ KiotViet) đều vào 111 Tiền mặt:
 * quỹ tiền mặt trên sổ phình, tiền gửi ngân hàng hụt đúng chừng ấy.
 */
export function tkTienBan(type?: string | null): { code: '111' | '112'; name: string } {
    const t = String(type || '').trim().toLowerCase()
    return /transfer|bank|qr|card|wallet|momo|zalo|vnpay|chuy/.test(t)
        ? { code: '112', name: 'Tiền gửi ngân hàng' }
        : { code: '111', name: 'Tiền mặt' }
}

/** Dòng 'credit' là phần GHI NỢ (bán chịu) máy bán hàng gửi kèm — không phải tiền đã thu. */
const laDongGhiNo = (p: { type?: string | null } | null | undefined) => String(p?.type || '').trim().toLowerCase() === 'credit'

/**
 * Khoá bút toán THU TIỀN TÁCH THEO TÀI KHOẢN của một phiếu (04/12/2026): `COLLECT-<số phiếu>-111` / `-112`.
 *
 * Đuôi là SỐ TÀI KHOẢN, KHÔNG phải payment.id: Dòng Tiền (dongTien.idThanhToanTuKhoaCollect) hiểu
 * `COLLECT-<HĐ>-<cuid>` là một lần KHÁCH TRẢ NỢ sau ngày bán. Mọi nơi dọn / đảo bút toán của một phiếu theo khoá
 * ĐÍCH DANH phải gồm hai khoá này (onlineOrderReversal, soát hồ sơ thanh tra); nơi dọn theo tiền tố `COLLECT-<số>-`
 * (reverseJournalEntriesForTransaction, misa) và DELETE /api/tax/auto-journal (theo referenceType 'sale') đã phủ sẵn.
 */
export const TK_THU_TACH = ['111', '112'] as const
export const khoaThuTach = (receiptNumber: string): string[] => TK_THU_TACH.map(tk => `COLLECT-${receiptNumber}-${tk}`)

/**
 * Khoá bút toán MỘT LẦN KHÁCH TRẢ NỢ THEO HOÁ ĐƠN (PUT /transactions/:id/pay-debt): `COLLECT-<số HĐ>-<payment.id>`.
 * Ghi trong CÙNG giao dịch CSDL với dòng Payment ⇒ giờ tạo bút toán là giờ khách trả thật — Payment không có cột ngày,
 * nên Dòng Tiền (dongTien.idThanhToanTuKhoaCollect) và Lịch sử công nợ (lib/traNoTheoHoaDon) lấy ngày trả nợ từ đây.
 * Đổi khuôn khoá là hai màn đó mất ngày trả nợ.
 */
export const khoaThuNoHoaDon = (receiptNumber: string, paymentId: string): string => `COLLECT-${receiptNumber}-${paymentId}`

/** Khoá phần doanh thu ghi THÊM của một phiếu (`ADJ-SALE-<số phiếu>`) và hai khoá đảo nó: REV- của đơn sàn, VOID- của huỷ ở quầy. */
export const khoaDieuChinhDoanhThu = (receiptNumber: string): string[] =>
    ['', 'REV-', 'VOID-'].map(dao => `${dao}${TIEN_TO_DOANH_THU_THEM}${receiptNumber}`)

/**
 * DOANH THU ĐÃ NẰM SẴN TRÊN SỔ DƯỚI KHOÁ ADJ-SALE- (27/12/2026): số phiếu → số tiền đang ở bên Có 511 (âm khi điều chỉnh giảm).
 * Chỉ tính bút CÒN SỐNG; đã có REV- / VOID- thì coi như không có. Bỏ qua mọi khoá khác trong `ds`.
 *
 * Vì sao cần: lượt sửa giá đơn TikTok cũ (lib/suaGiaSanTikTok, 06/09/2026) vừa nâng `Transaction.subtotal` lên giá mới vừa ghi phần
 * chênh thành ADJ-SALE-, kể cả cho phiếu CHƯA TỪNG có SALE-. Ghi bù phiếu đó bằng nguyên subtotal là phần chênh nằm trên 511 hai
 * lần. Mọi nơi hỏi «phiếu này còn thiếu bao nhiêu doanh thu trên sổ» phải trừ phần này ra.
 */
export function dieuChinhDoanhThuConSong(
    ds: Array<{ reference?: string | null; debitAccount?: string | null; creditAccount?: string | null; amount?: number | null }>,
): Map<string, number> {
    const la511 = (tk?: string | null) => String(tk || '').startsWith('511')
    const coKhoa = new Set(ds.map(e => String(e?.reference || '')))
    const ra = new Map<string, number>()
    for (const e of ds) {
        const ref = String(e?.reference || '')
        if (!ref.startsWith(TIEN_TO_DOANH_THU_THEM) || coKhoa.has(`REV-${ref}`) || coKhoa.has(`VOID-${ref}`)) continue
        const tien = Number(e.amount) || 0
        const vao511 = (la511(e.creditAccount) ? tien : 0) - (la511(e.debitAccount) ? tien : 0)
        if (vao511 !== 0) ra.set(ref.slice(TIEN_TO_DOANH_THU_THEM.length), vao511)
    }
    return ra
}

export interface NhomThu { code: '111' | '112'; name: string; tien: number }

/**
 * TIỀN ĐÃ THU CỦA PHIẾU, GOM THEO TÀI KHOẢN TIỀN (04/12/2026).
 *
 * Bản 03/12 chọn MỘT tài khoản cho cả phiếu theo khoản thu lớn nhất: phiếu 300k tiền mặt + 700k chuyển khoản ghi
 * trọn 1tr vào 112 — quỹ tiền mặt trên sổ hụt 300k, tiền gửi ngân hàng dôi 300k so với sao kê. Nay gom từng dòng
 * thanh toán (trừ dòng 'credit' = ghi nợ) về 111 / 112 theo `tkTienBan`.
 *
 * Phiếu thu ĐỦ mà khách đưa dư (tiền thối) thì phần dư trừ vào nhóm tiền mặt trước — tiền thối luôn trả bằng tiền mặt;
 * nhờ vậy tổng các nhóm = đúng tổng phiếu và từng nhóm chuyển khoản/thẻ khớp sao kê đến từng đồng.
 * Phiếu không có dòng thanh toán nào thì lấy `amountReceived` vào tiền mặt như cũ.
 */
export function phanThuTienBan(tx: {
    total: number; amountReceived?: number | null
    payments?: Array<{ type?: string | null; amount?: number | null }> | null
}): { tongThu: number; daThuDu: boolean; nhom: NhomThu[] } {
    const dongThat = (tx.payments || []).filter(p => !laDongGhiNo(p) && (Number(p?.amount) || 0) > 0)
    const coDongGhiNo = (tx.payments || []).some(laDongGhiNo)
    const theoTk = new Map<'111' | '112', NhomThu>()
    for (const p of dongThat) {
        const tk = tkTienBan(p.type)
        const n = theoTk.get(tk.code) ?? { code: tk.code, name: tk.name, tien: 0 }
        n.tien += Number(p.amount) || 0
        theoTk.set(tk.code, n)
    }
    if (dongThat.length === 0 && !coDongGhiNo && (Number(tx.amountReceived) || 0) > 0) {
        theoTk.set('111', { code: '111', name: 'Tiền mặt', tien: Number(tx.amountReceived) || 0 })
    }
    const tongThu = [...theoTk.values()].reduce((s, n) => s + n.tien, 0)
    const total = Number(tx.total) || 0
    const daThuDu = tongThu >= total
    let nhom = [...theoTk.values()].sort((a, b) => b.tien - a.tien)
    if (daThuDu && nhom.length > 1) {
        let du = tongThu - total
        for (const code of ['111', '112'] as const) {
            const n = nhom.find(x => x.code === code)
            if (!n || du <= 0) continue
            const bot = Math.min(n.tien, du)
            n.tien -= bot
            du -= bot
        }
        nhom = nhom.filter(n => n.tien > 0.5).sort((a, b) => b.tien - a.tien)
    }
    return { tongThu, daThuDu, nhom }
}

/**
 * SỐ TIỀN giảm giá CẢ PHIẾU — dùng chung cho sổ, tờ khai, tiền hoàn, đẩy MISA.
 *
 * Máy bán hàng web (từ 05/2026, pos/page.tsx handleUpdateDiscount) và app Android đều gửi `discount` là
 * SỐ TIỀN; web chỉ gắn nhãn discountType 'percent' khi người bán bấm nút %. Bản 14/08/2026 (4de1508) hiểu
 * nhãn đó là phần trăm ⇒ giảm 10% trên 1tr ghi DISC 1 TỶ (soát nghiệp vụ 13/10/2026; prod lúc đo chưa có
 * phiếu nào dính). Nay suy theo TỔNG phiếu: chỉ coi là phần trăm khi tổng khớp công thức phần trăm mà
 * KHÔNG khớp công thức số tiền; còn lại (kể cả tổng có phí ship, không khớp cả hai) là số tiền.
 */
export function tienGiamGiaPhieu(t: {
    subtotal?: number | null; discount?: number | null; discountType?: string | null
    tax?: number | null; total?: number | null
}): number {
    const giam = Number(t.discount) || 0
    if (giam <= 0) return 0
    if (String(t.discountType || '') !== 'percent' || giam > 100) return Math.round(giam)
    const tienHang = Number(t.subtotal) || 0
    const thue = Number(t.tax) || 0
    const tong = Number(t.total)
    if (!Number.isFinite(tong)) return Math.round(giam)
    const khopSoTien = Math.abs(tong - (tienHang - giam + thue)) <= 1
    const khopPhanTram = Math.abs(tong - (Math.round(tienHang * (100 - giam) / 100) + thue)) <= 1
    return khopPhanTram && !khopSoTien ? Math.round(tienHang * giam / 100) : Math.round(giam)
}

// ─── Đơn sàn TMĐT: hạch toán qua PHÁP NHÂN SÀN ───────────────────────────────
// Bán qua sàn thì người nợ tiền shop là CÔNG TY SÀN (Shopee/TikTok), không phải
// khách lẻ: doanh thu ghi Nợ 131-<SÀN>, phí sàn ghi Nợ 641 / Có 131-<SÀN>,
// khi sàn quyết toán (escrow về tài khoản) kế toán ghi Nợ 112 / Có 131-<SÀN>.
// Tài khoản chi tiết 131-<SÀN> bắt đầu bằng "131" nên mọi báo cáo gộp theo
// prefix/đầu số vẫn tính đúng vào phải thu.
export const PLATFORM_AR: Record<string, { account: string; name: string; label: string }> = {
    shopee: { account: '131-SHOPEE', name: 'Phải thu Công ty Shopee', label: 'Shopee' },
    tiktok: { account: '131-TIKTOK', name: 'Phải thu Công ty TikTok', label: 'TikTok' },
    lazada: { account: '131-LAZADA', name: 'Phải thu Công ty Lazada', label: 'Lazada' },
    online: { account: '131-SAN', name: 'Phải thu sàn TMĐT', label: 'Sàn TMĐT' },
}

/** Nhận diện đơn online + sàn từ receiptNumber (ONLINE-SPE-x / SPE-x / TIK-x...). */
export function detectOnlinePlatform(receiptNumber: string): keyof typeof PLATFORM_AR | null {
    const rn = receiptNumber || ''
    /* Shopee MII (lib/miiShopee.ts, 30/11/2026): S-Retail MUA hàng của cửa hàng — người nợ là KHÁCH «Shopee (S-Retail)»
     * (131 theo khách, công nợ đối soát tuần), không phải pháp nhân sàn thu hộ tiền người mua. Thiếu dòng này phiếu
     * ONLINE-MII-… rơi vào 131-SAN và sổ phải thu sàn đếm cả nợ của S-Retail. */
    if (/^ONLINE-MII-/.test(rn)) return null
    if (!rn.startsWith('ONLINE-') && !/^(SPE|TIK|LZD)-/.test(rn)) return null
    if (/(^|-)SPE-/.test(rn)) return 'shopee'
    if (/(^|-)TIK-/.test(rn)) return 'tiktok'
    if (/(^|-)LZD-/.test(rn)) return 'lazada'
    return 'online'
}

// Bút toán THU NỢ khách: Nợ 111/112 / Có 131 — giảm phải thu khi khách trả nợ.
// Gọi từ mọi đường thu nợ (pay-debt theo HĐ / theo khách / phiếu thu) để TK 131
// trên sổ luôn khớp Customer.debt. `client` là prisma hoặc tx ($transaction).
export async function postDebtCollectionJournal(client: any, opts: {
    amount: number
    refKey: string
    date: string
    paymentType?: string | null
    customerName?: string | null
    receiptNumber?: string | null
    branchId?: string | null
    userId?: string | null
}): Promise<void> {
    const amount = Math.round(opts.amount || 0)
    if (amount <= 0) return
    const isBank = tkTienBan(opts.paymentType).code === '112'

    // Khoá sổ chặn cả đường thu nợ — trước đây đường này ghi tự do vào kỳ đã khoá
    const khoa = await khoaSoChan(client, opts.branchId ?? null, opts.date)
    if (khoa) throw loiKhoaSo(khoa, `bút toán thu nợ ${opts.refKey}`)

    try {
        await client.journalEntry.create({
            data: {
                date: opts.date,
                description: `Thu nợ khách${opts.customerName ? ' ' + opts.customerName : ''}${opts.receiptNumber ? ' - HĐ ' + opts.receiptNumber : ''}`,
                debitAccount: isBank ? '112' : '111',
                debitAccountName: isBank ? 'Tiền gửi ngân hàng' : 'Tiền mặt',
                creditAccount: '131', creditAccountName: 'Phải thu khách hàng',
                amount, reference: opts.refKey, referenceType: 'debt-collection',
                branchId: opts.branchId ?? null, createdBy: opts.userId ?? null,
            },
        })
    } catch (e: any) {
        // Trùng ref = đã ghi rồi (chống ghi hai lần), im lặng là đúng. Lỗi khác PHẢI nói.
        if (!laTrungKhoa(e)) {
            console.error(`[autoJournal] KHÔNG ghi được bút toán thu nợ ref=${opts.refKey}: ${moTaLoi(e)}`)
            throw e
        }
    }
}

export interface AutoJournalOptions {
    branchId?: string | null
    userId?: string | null
    // When true, skip the existing-reference probe (caller has already deduped).
    skipDupCheck?: boolean
    /**
     * Cho phép ghi vào kỳ ĐÃ KHOÁ SỔ. Chỉ các đường SỬA CHỮA do người dùng chủ
     * động bấm mới được bật (ghi bù bút toán thiếu, đối chiếu sổ sách) — và phải
     * nói rõ với người dùng là đang ghi vào kỳ đã khoá.
     */
    boQuaKhoaSo?: boolean
    /**
     * Chỉ đích danh sàn TMĐT thay vì đoán từ số phiếu.
     *
     * `detectOnlinePlatform` chỉ nhìn tiền tố số phiếu; đường đồng bộ đơn sàn đặt
     * số phiếu dạng `ONLINE-<mã đơn của sàn>` nên không lộ sàn nào, và đơn Shopee
     * sẽ rơi vào 131-SAN chung thay vì 131-SHOPEE. Nơi gọi biết chắc sàn thì
     * truyền vào đây.
     */
    san?: keyof typeof PLATFORM_AR | null
}

export interface LoiBut {
    ref: string
    loai: string
    thongBao: string
}

export interface AutoJournalResult {
    created: Array<{ type: string; ref: string; amount: number }>
    /** Bút toán KHÔNG ghi được (đã loại trừ trùng khoá) — nơi gọi phải nói ra */
    loi: LoiBut[]
    /** Bị chặn vì kỳ đã khoá sổ; null = không bị chặn */
    khoaSo: string | null
}

const vnd = (v: number) => Math.round(v).toLocaleString('vi-VN')

/** Trùng `reference` = đã ghi rồi, đúng thiết kế chống ghi hai lần → bỏ qua im lặng */
const laTrungKhoa = (e: any) =>
    e?.code === 'P2002' || /unique|duplicate/i.test(String(e?.message || ''))

/**
 * Ghi MỘT bút toán và nói thật khi hỏng.
 *
 * Bản cũ bọc mọi lệnh ghi trong `catch (_) { }` rỗng: bút toán nằm cùng
 * $transaction với đơn hàng nên nuốt lỗi ở đây nghĩa là ĐƠN LƯU THÀNH CÔNG MÀ
 * SỔ THIẾU, không log, không cảnh báo — doanh thu trên sổ hụt dần so với thực
 * tế mà không ai biết (đúng dạng sự cố "sổ chỉ ghi 1,2% doanh thu").
 *
 * Vì sao KHÔNG ném lỗi ra để $transaction quay đầu: máy bán hàng mà từ chối
 * chốt đơn vì trục trặc ghi sổ là hỏng việc kinh doanh, trong khi sổ thiếu thì
 * ghi bù lại được (đã có sẵn đường đối chiếu + ghi bù). Nên: ghi log đầy đủ,
 * trả lỗi về cho nơi gọi, và bảng "Việc cần làm" tự soi ra đơn chưa vào sổ.
 */
async function ghiBut(
    prisma: any,
    data: any,
    loai: string,
    kq: AutoJournalResult,
): Promise<boolean> {
    try {
        await prisma.journalEntry.create({ data })
        kq.created.push({ type: loai, ref: data.reference, amount: data.amount })
        return true
    } catch (e: any) {
        if (laTrungKhoa(e)) return false
        const thongBao = String(e?.message || e)
        kq.loi.push({ ref: String(data.reference || ''), loai, thongBao })
        console.error(
            `[autoJournal] KHÔNG ghi được bút toán ${loai} ref=${data.reference} ` +
            `(Nợ ${data.debitAccount} / Có ${data.creditAccount} ${data.amount}): ${thongBao}`,
        )
        return false
    }
}

/**
 * Create the standard set of journal entries for a completed Transaction:
 *   - Revenue:  Nợ 111/112/131 / Có 511   (cash, bank or AR depending on payment)
 *   - VAT out:  Nợ 111/112/131 / Có 3331
 *   - Discount: Nợ 521 / Có 111/112/131
 *   - COGS:     Nợ 632 / Có 156
 *
 * Idempotent: probes existing JournalEntry.reference values and skips
 * anything already created. Safe to call multiple times for the same Tx.
 */
export async function createJournalEntriesForTransaction(
    prisma: any,
    tx: TxWithRelations,
    opts: AutoJournalOptions = {},
): Promise<AutoJournalResult> {
    const result: AutoJournalResult = { created: [], loi: [], khoaSo: null }

    const saleRef = `SALE-${tx.receiptNumber}`
    const vatRef = `VAT-${tx.receiptNumber}`
    const discRef = `DISC-${tx.receiptNumber}`
    const cogsRef = `COGS-${tx.receiptNumber}`
    const collectRef = `COLLECT-${tx.receiptNumber}`
    const collectTachRefs = khoaThuTach(tx.receiptNumber)

    /* Dò bút toán ĐÃ CÓ của chính phiếu này — LUÔN dò, kể cả khi nơi gọi báo skipDupCheck (04/12/2026).
     * Ghi bù (/api/tax/auto-journal, đối chiếu sổ) chạy lại trên phiếu đã vào sổ theo cách CŨ: doanh thu Nợ 111/112
     * cho cả phiếu. Không biết điều đó mà ghi thêm các bút toán thu tách theo tài khoản là ĐẾM TIỀN HAI LẦN. Cần cả
     * TK Nợ của bút toán doanh thu đã ghi, nên một câu đọc theo đúng các khoá của phiếu (rẻ, có chỉ mục unique).
     * Đọc cả ADJ-SALE- của phiếu: phần doanh thu đã nằm sẵn trên sổ thì SALE- chỉ được ghi phần còn lại (mục 1). */
    const existing = new Set<string>()
    const daCo = new Map<string, { debitAccount: string; debitAccountName: string | null; amount: number }>()
    let doanhThuDaCo = 0
    let loiDocSo: string | null = null
    try {
        const rows = await prisma.journalEntry.findMany({
            where: { reference: { in: [saleRef, vatRef, discRef, cogsRef, collectRef, ...collectTachRefs, ...khoaDieuChinhDoanhThu(tx.receiptNumber)] } },
            select: { reference: true, debitAccount: true, debitAccountName: true, creditAccount: true, amount: true },
        })
        for (const r of rows || []) {
            if (!r?.reference) continue
            existing.add(r.reference)
            daCo.set(r.reference, { debitAccount: String(r.debitAccount || ''), debitAccountName: r.debitAccountName ?? null, amount: Number(r.amount) || 0 })
        }
        doanhThuDaCo = dieuChinhDoanhThuConSong(rows || []).get(tx.receiptNumber) ?? 0
    } catch (e: any) { loiDocSo = moTaLoi(e) }

    const date = ngayButToanPhieuBan(tx)
    const revenue = tx.subtotal || (tx.total - (tx.tax || 0))

    /* So tien giam gia THAT.
     *
     * Cot `discount` co the la SO TIEN hoac PHAN TRAM tuy `discountType` — may
     * ban hang gui 'percent' cho don giam theo %. Ban truoc ghi thang tx.discount
     * vao TK 521, nen don giam 10% bi ghi la 10 DONG. Hau qua khong dung o cho
     * doanh thu sai: but toan thu tien (No 111 = subtotal + thue - giam gia)
     * cung lech, nen SO DU TIEN MAT tren so troi dan khoi thuc te sau moi don. */
    const discountAmount = tienGiamGiaPhieu(tx)
    const vatAmount = tx.tax || 0
    const branchId = opts.branchId ?? tx.branchId ?? null
    const userId = opts.userId ?? null

    /* KHOÁ SỔ — chặn ở đây là kín cả tám đường ghi, vì mọi nghiệp vụ bán hàng
     * đều đi qua hàm này. Đơn bán hôm nay có date = hôm nay nên không bao giờ
     * chạm khoá; chỉ chứng từ LÙI NGÀY vào kỳ đã khoá mới bị chặn — đúng ý nghĩa
     * của khoá sổ. Ném lỗi để $transaction của đơn quay đầu: một đơn ghi ngày
     * trong kỳ đã khoá thì không nên tồn tại, chứ không phải chỉ thiếu bút toán. */
    if (!opts.boQuaKhoaSo) {
        const khoa = await khoaSoChan(prisma, branchId, date)
        if (khoa) {
            result.khoaSo = khoa.lockDate
            throw loiKhoaSo(khoa, `chứng từ ${tx.receiptNumber} (ngày ${date})`)
        }
    }

    /* KHÔNG ĐỌC ĐƯỢC SỔ ⇒ KHÔNG GHI GÌ (27/12/2026). Bản cũ nuốt lỗi rồi ghi như phiếu chưa có bút toán nào: khoá unique chặn được
     * SALE- trùng, nhưng không chặn được doanh thu đã nằm dưới ADJ-SALE- hay tiền thu đã ghi theo cách cũ, tức là ghi hai lần. Ghi thiếu
     * thì ghi bù lại được, ghi thừa thì phải đi đảo. Không ném lỗi, cùng lý do với ghiBut: máy bán hàng không được từ chối chốt đơn. */
    if (loiDocSo) {
        result.loi.push({ ref: saleRef, loai: 'doc-so', thongBao: `Không đọc được sổ nên chưa ghi bút toán nào: ${loiDocSo}` })
        console.error(`[autoJournal] KHÔNG đọc được sổ của ${tx.receiptNumber} nên chưa ghi bút toán nào: ${loiDocSo}`)
        return result
    }

    // Choose debit account from payment mix:
    //   đơn SÀN TMĐT                          → 131-<SÀN> (phải thu pháp nhân Shopee/TikTok...)
    //   thu đủ bằng MỘT loại tiền             → 111 (tiền mặt) hoặc 112 (chuyển khoản / thẻ / ví / VietQR)
    //   thu đủ bằng NHIỀU loại tiền (04/12)   → 131, rồi mỗi tài khoản một bút toán thu Nợ 111|112 / Có 131
    //   còn nợ (bán chịu)                     → 131, phần đã thu: Nợ 111|112 / Có 131
    const onlinePlatform = opts.san ?? detectOnlinePlatform(tx.receiptNumber)
    const platformAr = onlinePlatform ? PLATFORM_AR[onlinePlatform] : null
    /* Tiền THẬT đã thu = các dòng thanh toán trừ dòng 'credit' (ghi nợ), gom theo tài khoản. Bản cũ cộng cả dòng ghi
     * nợ ⇒ đơn bán chịu bị coi là đã thu đủ, ghi Nợ 111 phần khách còn nợ, sổ 131 hụt so với công nợ khách. */
    const thu = phanThuTienBan(tx)
    const totalPaid = thu.tongThu
    const isPaid = thu.daThuDu
    const tkThu = thu.nhom[0] ?? tkTienBan('cash')
    /* NHIỀU tài khoản tiền trên một phiếu ⇒ không có MỘT tài khoản Nợ nào đúng cho cả phiếu. Ghi doanh thu qua 131 rồi
     * thu từng phần đúng tài khoản — sổ quỹ tiền mặt và sổ tiền gửi mỗi bên thấy đúng số của mình, 131 về 0 khi thu đủ.
     * Cùng khuôn với phiếu bán chịu thu một phần (mục 6) nên báo cáo công nợ / đối chiếu 131 không phải học gì thêm. */
    const tachTheoTk = !platformAr && thu.nhom.length > 1
    let debitAccount: string
    let debitName: string
    if (platformAr) {
        debitAccount = platformAr.account
        debitName = platformAr.name
    } else if (isPaid && !tachTheoTk) {
        debitAccount = tkThu.code
        debitName = tkThu.name
    } else {
        debitAccount = '131'
        debitName = 'Phải thu khách hàng'
    }
    /* Phiếu ĐÃ có bút toán doanh thu (vào sổ theo cách cũ) ⇒ bút toán anh em còn thiếu theo đúng TK Nợ đã ghi, đừng
     * để SALE Nợ 112 mà DISC lại Có 131. Thu tách chỉ ghi khi doanh thu nằm ở 131 (xem mục 6). */
    const butDoanhThu = daCo.get(saleRef)
    if (butDoanhThu?.debitAccount) {
        debitAccount = butDoanhThu.debitAccount
        debitName = butDoanhThu.debitAccountName || debitName
    }

    // 1. Revenue entry — Nợ TK11x/131 / Có TK511
    /* SALE- = doanh thu trên phiếu TRỪ phần đã nằm trên sổ dưới ADJ-SALE- (27/12/2026), để 511 của phiếu đúng bằng doanh thu trên
     * phiếu. Phiếu không có ADJ-SALE- thì doanhThuDaCo = 0 ⇒ ghi đủ như cũ. */
    const doanhThuConThieu = revenue - doanhThuDaCo
    if (revenue > 0 && !existing.has(saleRef)) {
        if (doanhThuConThieu > 0) {
            await ghiBut(prisma, {
                date,
                description: platformAr
                    ? `Bán hàng qua ${platformAr.label} ${tx.receiptNumber}${tx.customerName ? ' - KH: ' + tx.customerName : ''}`
                    : `Bán hàng ${tx.receiptNumber}${tx.customerName ? ' - KH: ' + tx.customerName : ''}`,
                debitAccount, debitAccountName: debitName,
                creditAccount: '511', creditAccountName: 'Doanh thu bán hàng',
                amount: doanhThuConThieu, reference: saleRef, referenceType: 'sale',
                ...(doanhThuDaCo !== 0 && {
                    notes: `Doanh thu trên phiếu ${vnd(revenue)}đ, đã có ${vnd(doanhThuDaCo)}đ ở bút toán ${TIEN_TO_DOANH_THU_THEM}${tx.receiptNumber}`,
                }),
                branchId, createdBy: userId,
            }, 'sale', result)
        } else if (doanhThuConThieu < 0) {
            // Sổ đang ghi NHIỀU hơn phiếu: không có số nào đúng để ghi thêm, phải có người xem. Bằng nhau thì sổ đã đủ, không cần SALE-.
            const thongBao = `Sổ đã ghi ${vnd(doanhThuDaCo)}đ doanh thu ở ${TIEN_TO_DOANH_THU_THEM}${tx.receiptNumber}, nhiều hơn ${vnd(revenue)}đ trên phiếu — không ghi thêm doanh thu`
            result.loi.push({ ref: saleRef, loai: 'sale', thongBao })
            console.error(`[autoJournal] ${tx.receiptNumber}: ${thongBao}`)
        }
    }

    // 2. VAT-out entry — Nợ TK11x/131 / Có TK3331
    if (vatAmount > 0 && !existing.has(vatRef)) {
        await ghiBut(prisma, {
            date,
            description: `Thuế GTGT đầu ra ${tx.receiptNumber}`,
            debitAccount, debitAccountName: debitName,
            creditAccount: '3331', creditAccountName: 'Thuế GTGT phải nộp',
            amount: vatAmount, reference: vatRef, referenceType: 'sale',
            branchId, createdBy: userId,
        }, 'vat-out', result)
    }

    // 3. Discount entry — Nợ TK521 / Có TK11x/131
    if (discountAmount > 0 && !existing.has(discRef)) {
        await ghiBut(prisma, {
            date,
            description: `Giảm giá hàng bán ${tx.receiptNumber}`,
            debitAccount: '521', debitAccountName: 'Chiết khấu thương mại',
            creditAccount: debitAccount, creditAccountName: debitName,
            amount: discountAmount, reference: discRef, referenceType: 'sale',
            branchId, createdBy: userId,
        }, 'discount', result)
    }

    // 4. COGS entry — Nợ TK632 / Có TK156
    if (!existing.has(cogsRef)) {
        const cogsAmount = tx.items?.reduce((s, item) => {
            const cost = item.product?.costPrice || 0
            // costPrice theo ĐƠN VỊ GỐC nên phải nhân baseQuantity (số đã trừ kho),
            // KHÔNG phải item.quantity (đơn vị bán). Bản ghi cũ baseQuantity=0 → fallback.
            const qty = (item as any).baseQuantity && (item as any).baseQuantity > 0 ? (item as any).baseQuantity : item.quantity
            return s + (cost * qty)
        }, 0) || 0
        if (cogsAmount > 0) {
            await ghiBut(prisma, {
                date,
                description: `Giá vốn hàng bán ${tx.receiptNumber}`,
                debitAccount: '632', debitAccountName: 'Giá vốn hàng bán',
                creditAccount: '156', creditAccountName: 'Hàng hóa',
                amount: cogsAmount, reference: cogsRef, referenceType: 'sale',
                branchId, createdBy: userId,
            }, 'cogs', result)
        }
    }

    // 5. Phí sàn — KHÔNG còn book per-đơn theo commissionRate ước tính. Phí sàn
    // ghi nhận theo hoá đơn GTGT sàn xuất về cuối kỳ, nhập tay qua
    // POST /api/tax/platform-fee-invoice (Nợ 641 + Nợ 133 / Có 131-<SÀN>).

    // 6. Bán CHỊU MỘT PHẦN — phần đã thu tại quầy: Nợ 111/112 / Có 131.
    // Doanh thu+VAT ở trên ghi Nợ 131 toàn bộ; bút toán này trừ lại phần đã thu
    // để 131 chỉ còn đúng số khách thực nợ (= Customer.debt). Chỉ áp dụng đơn
    // bán chịu thường (debitAccount==='131'), KHÔNG áp dụng đơn sàn (131-<SÀN>).
    //
    // THU BẰNG NHIỀU LOẠI TIỀN (04/12/2026) — mỗi tài khoản một bút toán, khoá COLLECT-<số>-111 / -112 (khoaThuTach).
    // Phiếu đã có COLLECT-<số> trơn (vào sổ theo cách cũ: toàn bộ tiền thu vào MỘT tài khoản) thì KHÔNG ghi thêm —
    // ghi nữa là thu hai lần; dời phần sai tài khoản của phiếu cũ là việc sửa sổ có duyệt, không phải việc của ghi bù.
    if (debitAccount === '131' && totalPaid > 0) {
        const khach = tx.customerName ? ' - KH: ' + tx.customerName : ''
        if (!tachTheoTk) {
            if (!existing.has(collectRef)) {
                await ghiBut(prisma, {
                    date,
                    description: `Thu tiền bán hàng ${tx.receiptNumber}${khach}`,
                    debitAccount: tkThu.code, debitAccountName: tkThu.name,
                    creditAccount: '131', creditAccountName: 'Phải thu khách hàng',
                    amount: Math.round(totalPaid), reference: collectRef, referenceType: 'sale',
                    branchId, createdBy: userId,
                }, 'collect', result)
            }
        } else if (!existing.has(collectRef)) {
            for (const n of thu.nhom) {
                const ref = `COLLECT-${tx.receiptNumber}-${n.code}`
                if (existing.has(ref) || Math.round(n.tien) <= 0) continue
                await ghiBut(prisma, {
                    date,
                    description: `Thu tiền bán hàng ${tx.receiptNumber} — ${n.code === '111' ? 'tiền mặt' : 'chuyển khoản / thẻ / ví'}${khach}`,
                    debitAccount: n.code, debitAccountName: n.name,
                    creditAccount: '131', creditAccountName: 'Phải thu khách hàng',
                    amount: Math.round(n.tien), reference: ref, referenceType: 'sale',
                    branchId, createdBy: userId,
                }, 'collect', result)
            }
        }
    }

    return result
}

// ─── Đảo bút toán (hủy/sửa hóa đơn, hủy phiếu thu) ──────────────────────────
// Post bút toán NGƯỢC (swap Nợ↔Có) với reference `VOID-<ref gốc>` — idempotent
// (reference unique, đảo lần 2 bị bỏ qua). Giữ dấu vết kiểm toán thay vì xóa.
async function postReversal(prisma: any, e: any, date: string, opts: { branchId?: string | null; userId?: string | null }) {
    const ref = String(e.reference || '')
    if (!ref || ref.startsWith('VOID-')) return
    try {
        await prisma.journalEntry.create({
            data: {
                date,
                description: `Đảo: ${e.description || ref}`,
                debitAccount: e.creditAccount, debitAccountName: e.creditAccountName,
                creditAccount: e.debitAccount, creditAccountName: e.debitAccountName,
                amount: e.amount, reference: `VOID-${ref}`, referenceType: 'void',
                branchId: opts.branchId ?? e.branchId ?? null, createdBy: opts.userId ?? null,
            },
        })
    } catch (e: any) {
        // Trùng VOID-<ref> = đã đảo rồi, im lặng là đúng. Lỗi khác thì PHẢI nói:
        // đảo hụt một vế nghĩa là hoá đơn đã huỷ mà sổ vẫn còn ghi nhận doanh thu.
        if (!laTrungKhoa(e)) {
            console.error(`[autoJournal] KHÔNG đảo được bút toán ref=${ref}: ${moTaLoi(e)}`)
        }
    }
}

// Đảo toàn bộ bút toán của 1 hóa đơn (SALE/VAT/DISC/COGS + mọi COLLECT-<receipt>*).
// Dùng khi VOID/REVISE hóa đơn — cần chạy trong cùng $transaction với hoàn kho/công nợ.
export async function reverseJournalEntriesForTransaction(
    prisma: any, receiptNumber: string, opts: { branchId?: string | null; userId?: string | null } = {},
): Promise<void> {
    if (!receiptNumber) return
    let entries: any[] = []
    try {
        entries = await prisma.journalEntry.findMany({
            where: {
                OR: [
                    // ADJ-SALE- (sửa giá đơn sàn / dựng lại dòng KiotViet rơi) cũng là doanh thu của phiếu này — sót thì huỷ xong 511
                    // còn dư; ADJ-COGS- (giá vốn phần dòng dựng lại, services/kiotvietRoiDong.ts 18/10/2026) cũng vậy với 632
                    { reference: { in: [`SALE-${receiptNumber}`, `VAT-${receiptNumber}`, `DISC-${receiptNumber}`, `COGS-${receiptNumber}`, `ADJ-SALE-${receiptNumber}`, `ADJ-COGS-${receiptNumber}`, `COLLECT-${receiptNumber}`] } },
                    // Thu nợ từng lần: COLLECT-<số>-<paymentId>. Trước 13/10/2026 là startsWith `COLLECT-<số>` trơn
                    // ⇒ huỷ HD12 đảo luôn tiền thu của HD123, huỷ HD031492 đảo cả HD031492.01
                    { reference: { startsWith: `COLLECT-${receiptNumber}-` } },
                ],
            },
        })
    } catch (e: any) {
        // Không đọc được sổ thì KHÔNG được im lặng bỏ qua: hoá đơn sắp bị huỷ mà
        // bút toán vẫn nằm nguyên trong sổ là doanh thu ma.
        console.error(`[autoJournal] KHÔNG đọc được bút toán để đảo cho HĐ ${receiptNumber}: ${moTaLoi(e)}`)
        throw e
    }
    const date = ngayButToan()   // đảo mang ngày HÔM NAY theo giờ VN
    for (const e of entries) await postReversal(prisma, e, date, opts)
}

// Đảo bút toán theo 1 reference chính xác (vd COLLECT-CR-<id> khi hủy phiếu thu nợ).
export async function reverseJournalByReference(
    prisma: any, reference: string, opts: { branchId?: string | null; userId?: string | null } = {},
): Promise<void> {
    if (!reference) return
    try {
        const entries = await prisma.journalEntry.findMany({ where: { reference } })
        const date = ngayButToan()
        for (const e of entries) await postReversal(prisma, e, date, opts)
    } catch (e: any) {
        console.error(`[autoJournal] KHÔNG đảo được bút toán ref=${reference}: ${moTaLoi(e)}`)
        throw e
    }
}
