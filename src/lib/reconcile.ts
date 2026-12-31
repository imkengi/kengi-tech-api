/**
 * Lõi ĐỐI CHIẾU SỔ SÁCH — hàm thuần, chỉ nhận `prisma` và khoảng ngày.
 *
 * Tách khỏi route để kiểm chứng được bằng client giả (scripts/check-reconcile.ts)
 * — logic kế toán mà không thử được thì không nên đem lên production.
 *
 * Soi CHÉO sổ với dữ liệu nghiệp vụ gốc. Bút toán kép luôn tự cân nên Bảng cân
 * đối vẫn "đẹp" ngay cả khi thiếu hẳn một mảng nghiệp vụ — chỉ có đối chiếu
 * ngược với hóa đơn / phiếu nhập / phiếu chi / phiếu trả mới lòi ra chỗ thiếu.
 */
import { conLaiPhieu } from './congNoNcc'
import { traNccDaCoTrenSo } from './autoJournalPurchase'
import { dieuChinhDoanhThuConSong, khoaDieuChinhDoanhThu } from './autoJournal'
import { TRANG_THAI_TRA_VAO_SO, boPhieuTraDonSanDaHuy, boTraHetKhongPhieu, canButToanChiTien } from './traHangPhieu'
import { laHoKinhDoanh as laHoKinhDoanhLoaiHinh } from './luatThueHKD'
import { theoNgayChungTu } from './soHoKinhDoanh'
import { docPhieuTraThieuSo, tongTruNoChungNcc } from './traHangNcc'

/** Dòng thẻ kho 'adjustment' mà giá trị kho ĐÃ nằm trong bút toán khác ⇒ KHÔNG đòi ADJ-<id> (03/12/2026):
 *  huỷ phiếu ('void') và sửa phiếu ('revision') hoàn kho kèm đảo COGS- bằng VOID- (autoJournal.reverseJournalEntriesForTransaction);
 *  chuyển phiếu sang bán trên xe ('convert_van') chỉ dời hàng giữa kho chính và kho xe — tổng giá trị kho không đổi.
 *  Ghi bù ADJ- cho chúng là ghi HAI lần giá trị kho.
 *  Thêm 03/12/2026: 'kiotviet' = đồng bộ KiotViet GHI ĐÈ tồn cho khớp KV — phần chênh đó chính là hàng đã bán/nhập
 *  bên KV, mà hoá đơn và phiếu nhập KV đã vào sổ qua COGS-/IMP- (services/kiotvietSync); 'misa_opening' = dòng dựng
 *  cho khớp tồn ĐẦU KỲ MISA — số dư đầu kỳ không được ghi thành điều chỉnh kho (sẽ đi vào lãi/lỗ).
 *  Thêm 31/12/2026: 'import_return' = huỷ phiếu trả hàng NCC, hàng về lại kho kèm đảo TRANCC- (lib/traHangNcc). */
export const LOAI_KHO_DA_CO_BUT_TOAN = ['void', 'revision', 'convert_van', 'kiotviet', 'misa_opening', 'import_return']

export type Muc = 'cao' | 'vua' | 'thap'

export interface VanDe {
    code: string
    muc: Muc
    tieuDe: string
    chiTiet: string
    tien: number | null
    soLuong: number
    viDu: string[]
    ghiBuDuoc: boolean
}

export interface KetQuaSoat {
    from: string
    to: string
    soVanDe: number
    soVanDeNang: number
    ghiBuDuoc: boolean
    tongButToanKy: number
    vanDe: VanDe[]
    thieu: { ban: number; nhap: number; chi: number; tra: number; traNcc: number; kho: number }
}

const vnd = (v: number) => Math.round(v).toLocaleString('vi-VN')

/** Số dư một nhóm tài khoản theo tiền tố (Nợ − Có) */
export function soDuTheoTienTo(
    entries: Array<{ debitAccount: string; creditAccount: string; amount: number }>,
    tienTo: string,
) {
    let no = 0, co = 0
    for (const e of entries) {
        if (String(e.debitAccount || '').startsWith(tienTo)) no += e.amount
        if (String(e.creditAccount || '').startsWith(tienTo)) co += e.amount
    }
    return { no, co, du: no - co }
}

export async function soatSoSach(
    prisma: any,
    kho: { from: string; to: string; start: Date; end: Date },
): Promise<KetQuaSoat> {
    const { from, to, start, end } = kho
    const vanDe: VanDe[] = []

    /* Tải TẤT CẢ reference của bút toán trong kỳ một lần rồi so trong bộ nhớ.
     * Pool Prisma mỗi cửa hàng rất nhỏ — truy vấn theo từng phiếu là cạn kết nối
     * và kéo sập cả dashboard khi cron đang chạy. */
    const butToanKy: Array<{ reference: string | null; debitAccount: string; creditAccount: string; amount: number }> =
        await prisma.journalEntry.findMany({
            where: { date: { gte: from, lte: to } },
            select: { reference: true, debitAccount: true, creditAccount: true, amount: true },
        })
    const refCo = new Set(butToanKy.map(e => e.reference).filter(Boolean) as string[])

    /* ── SỔ HOÀN TOÀN TRỐNG LÀ MỘT SỰ VIỆC, KHÔNG PHẢI BỐN LỖI ──────────────
     *
     * Bốn phép kiểm đầu (bán / nhập / chi / trả "chưa vào sổ") đều hỏi cùng một
     * câu khi sổ chưa có bút toán nào: cửa hàng chưa ghi sổ kép. Để nguyên thì
     * hộ kinh doanh mở trang ra thấy bốn khối đỏ mức CAO — "9.545 hóa đơn bán
     * chưa vào sổ", "42 phiếu nhập chưa vào sổ"… — cho một việc mà TT 88/2021
     * KHÔNG bắt buộc họ làm (hộ nộp thuế theo kê khai chỉ cần sổ doanh thu).
     *
     * Menu Kế Toán không có cờ companyOnly nên hộ kinh doanh vẫn vào được, vì
     * vậy phải xử ở đây chứ không phải giấu trang đi — hộ nào muốn ghi sổ kép
     * thì vẫn ghi được.
     *
     * Doanh nghiệp thì khác: có nghĩa vụ kế toán, nên sổ trống vẫn là mức cao. */
    let laHoKinhDoanh = false
    try {
        const cd = await prisma.storeSettings.findFirst({ select: { businessType: true } })
        laHoKinhDoanh = laHoKinhDoanhLoaiHinh(cd?.businessType)   // 'individual' cũng là HKD
    } catch { /* không đọc được thì coi như doanh nghiệp — không nới lỏng vì thiếu tin */ }
    /* `soTrong` hạ mức cho MỌI phép kiểm bắt nguồn từ việc chưa ghi sổ — kể cả
     * ba phép so số dư 131/331/156, vì số dư sổ bằng 0 so với công nợ và tồn
     * kho thật thì lệch đúng bằng toàn bộ, cùng một sự việc chứ không phải một
     * lỗi riêng. Chính ca test "không còn mục nào ở mức cao" bắt được hai chỗ
     * này sau khi đã sửa bốn chỗ kia. */
    const soTrong = butToanKy.length === 0
    // VOID-<ref> nghĩa là <ref> đã bị đảo → không tính là "đã ghi" nữa
    const daDao = new Set(Array.from(refCo).filter(r => r.startsWith('VOID-')).map(r => r.slice(5)))
    const daGhi = (ref: string) => refCo.has(ref) && !daDao.has(ref)

    if (soTrong) {
        vanDe.push({
            code: 'chua-dung-so-kep',
            muc: laHoKinhDoanh ? 'thap' : 'cao',
            tieuDe: laHoKinhDoanh
                ? 'Chưa dùng sổ kép — hộ kinh doanh không bắt buộc'
                : 'Kỳ này chưa có bút toán nào trong sổ',
            chiTiet: laHoKinhDoanh
                ? 'Không có bút toán nào trong kỳ. Hộ kinh doanh nộp thuế theo kê khai chỉ bắt buộc SỔ DOANH THU (Điều 3 TT 88/2021), không bắt buộc sổ kép — nên đây không phải thiếu sót. Các mục "chưa vào sổ" bên dưới chỉ là hệ quả của cùng một việc, đã hạ mức tương ứng. Muốn có báo cáo kết quả kinh doanh và bảng cân đối thì mới cần ghi sổ.'
                : 'Không có bút toán nào trong kỳ, nên mọi phép đối chiếu sổ với chứng từ đều báo thiếu. Doanh nghiệp có nghĩa vụ kế toán nên đây là việc phải xử lý trước, không phải xử lý từng mục "chưa vào sổ" bên dưới — chúng là hệ quả của cùng một việc.',
            tien: null, soLuong: 0, viDu: [],
            ghiBuDuoc: true,
        })
    }

    // ─── 1. Hóa đơn bán chưa vào sổ ─────────────────────────────────────────
    const banChuaGhi: Array<{ receiptNumber: string; total: number }> = []
    {
        const txs = await boTraHetKhongPhieu<any>(prisma, await prisma.transaction.findMany({
            /* NGÀY CHỨNG TỪ (04/12/2026): bút toán bán mang ngày bán thật (ngayChungTuVN) — lọc phiếu theo createdAt thì
             * phiếu kéo bù / nhập lịch sử (createdAt = lúc nhập) rơi khỏi kỳ của bút toán, bị báo "chưa vào sổ" oan. */
            where: { status: { in: ['completed', 'partial', 'returned'] }, AND: [theoNgayChungTu({ gte: start, lte: end })] },
            select: { id: true, receiptNumber: true, status: true, total: true },
        }))
        for (const t of txs) if (!daGhi(`SALE-${t.receiptNumber}`)) banChuaGhi.push(t)
        /* Phiếu chưa có SALE- nhưng một phần doanh thu ĐÃ nằm trên sổ dưới ADJ-SALE- (27/12/2026, autoJournal.dieuChinhDoanhThuConSong):
         * chỉ phần còn lại là thiếu, báo nguyên tổng phiếu là báo thừa. Đọc theo TIỀN TỐ chứ không theo danh sách phiếu (thiếu hàng chục
         * nghìn phiếu thì quá trần tham số), và không lọc ngày vì bút đảo mang ngày đảo. */
        const daDieuChinh = banChuaGhi.length === 0 ? new Map<string, number>() : dieuChinhDoanhThuConSong(await prisma.journalEntry.findMany({
            where: { OR: khoaDieuChinhDoanhThu('').map(tienTo => ({ reference: { startsWith: tienTo } })) },
            select: { reference: true, debitAccount: true, creditAccount: true, amount: true },
        }))
        const daCoTrenSo = banChuaGhi.reduce((s, t) => s + (daDieuChinh.get(t.receiptNumber) ?? 0), 0)
        const tien = banChuaGhi.reduce((s, t) => s + (t.total || 0), 0) - daCoTrenSo
        if (banChuaGhi.length > 0) vanDe.push({
            code: 'ban-chua-ghi', muc: soTrong ? (laHoKinhDoanh ? 'thap' : 'vua') : 'cao',
            tieuDe: `${banChuaGhi.length} hóa đơn bán chưa vào sổ`,
            chiTiet: `Tổng ${vnd(tien)} ₫ doanh thu chưa có bút toán — Báo cáo kết quả kinh doanh đang thiếu đúng khoản này.`
                + (daCoTrenSo !== 0 ? ` (Đã trừ ${vnd(daCoTrenSo)} ₫ của chính các hóa đơn này nằm sẵn trên sổ dưới dạng bút toán điều chỉnh doanh thu.)` : ''),
            tien, soLuong: banChuaGhi.length,
            viDu: banChuaGhi.slice(0, 5).map(t => t.receiptNumber),
            ghiBuDuoc: true,
        })
    }

    // ─── 2. Phiếu nhập chưa vào sổ ──────────────────────────────────────────
    const nhapChuaGhi: Array<{ code: string; totalCost: number }> = []
    {
        const imps = await prisma.importReceipt.findMany({
            where: { status: 'completed', AND: [theoNgayChungTu({ gte: start, lte: end })] },
            select: { code: true, totalCost: true },
        })
        for (const i of imps) if (!daGhi(`IMP-${i.code}`)) nhapChuaGhi.push(i)
        const tien = nhapChuaGhi.reduce((s, i) => s + (i.totalCost || 0), 0)
        if (nhapChuaGhi.length > 0) vanDe.push({
            code: 'nhap-chua-ghi', muc: soTrong ? (laHoKinhDoanh ? 'thap' : 'vua') : 'cao',
            tieuDe: `${nhapChuaGhi.length} phiếu nhập chưa vào sổ`,
            chiTiet: `Tổng ${vnd(tien)} ₫ hàng nhập chưa ghi Nợ 156 / Có 331 — tồn kho và công nợ nhà cung cấp trên sổ đều thiếu.`,
            tien, soLuong: nhapChuaGhi.length,
            viDu: nhapChuaGhi.slice(0, 5).map(i => i.code),
            ghiBuDuoc: true,
        })
    }

    // ─── 3. Chi phí chưa vào sổ ─────────────────────────────────────────────
    const chiChuaGhi: Array<{ id: string; description: string; amount: number }> = []
    {
        const exps = await prisma.expense.findMany({
            where: { date: { gte: start, lte: end } },
            select: { id: true, description: true, amount: true, status: true, category: true, sourceRef: true },
        })
        for (const e of exps) {
            if (e.status === 'cancelled' || e.status === 'pending' || traNccDaCoTrenSo(e)) continue
            if (!daGhi(`EXP-${e.id}`)) chiChuaGhi.push(e)
        }
        const tien = chiChuaGhi.reduce((s, e) => s + (e.amount || 0), 0)
        if (chiChuaGhi.length > 0) vanDe.push({
            code: 'chi-chua-ghi', muc: soTrong ? (laHoKinhDoanh ? 'thap' : 'vua') : 'cao',
            tieuDe: `${chiChuaGhi.length} khoản chi chưa vào sổ`,
            chiTiet: `Tổng ${vnd(tien)} ₫ chi phí chưa ghi sổ — lãi trên báo cáo đang cao hơn thực tế đúng bằng khoản này.`,
            tien, soLuong: chiChuaGhi.length,
            viDu: chiChuaGhi.slice(0, 5).map(e => (e.description || e.id).slice(0, 40)),
            ghiBuDuoc: true,
        })
    }

    // ─── 4. Phiếu trả hàng chưa vào sổ ──────────────────────────────────────
    // Gồm cả trả ở quầy ('completed'); phiếu "vừa trừ nợ vừa chi tiền" còn phải có RETCHI- cho phần tiền chi lại khách.
    const traChuaGhi: Array<{ code: string; totalRefund: number }> = []
    const chiTraChuaGhi: Array<{ code: string; refundAmount: number }> = []
    {
        const rets = await boPhieuTraDonSanDaHuy<any>(prisma, await prisma.returnOrder.findMany({
            where: { status: { in: TRANG_THAI_TRA_VAO_SO }, createdAt: { gte: start, lte: end } },
            select: { code: true, originalInvoice: true, totalRefund: true, refundMethod: true, refundAmount: true },
        }))
        for (const r of rets) {
            if (!daGhi(`RET-${r.code}`)) traChuaGhi.push(r)
            else if (canButToanChiTien(r) && !daGhi(`RETCHI-${r.code}`)) chiTraChuaGhi.push({ code: r.code, refundAmount: Number(r.refundAmount) || 0 })
        }
        const tien = traChuaGhi.reduce((s, r) => s + (r.totalRefund || 0), 0)
        const tienChi = chiTraChuaGhi.reduce((s, r) => s + r.refundAmount, 0)
        const soLuong = traChuaGhi.length + chiTraChuaGhi.length
        if (soLuong > 0) vanDe.push({
            code: 'tra-chua-ghi', muc: soTrong ? (laHoKinhDoanh ? 'thap' : 'vua') : 'cao',
            tieuDe: `${soLuong} phiếu trả hàng, giảm giá chưa vào sổ đủ`,
            chiTiet: [
                traChuaGhi.length ? `${traChuaGhi.length} phiếu, tổng ${vnd(tien)} ₫ đã trả lại khách nhưng doanh thu trên sổ vẫn giữ nguyên.` : '',
                chiTraChuaGhi.length ? `${chiTraChuaGhi.length} phiếu vừa trừ nợ vừa chi tiền đã giảm doanh thu nhưng chưa ghi ${vnd(tienChi)} ₫ tiền chi lại khách (Nợ 131 / Có 111|112) — sổ quỹ đang cao hơn thực tế.` : '',
            ].filter(Boolean).join(' '),
            tien: tien + tienChi, soLuong,
            viDu: [...traChuaGhi.map(r => r.code), ...chiTraChuaGhi.map(r => r.code)].slice(0, 5),
            ghiBuDuoc: true,
        })
    }

    // ─── 4a. Phiếu trả hàng nhà cung cấp chưa vào sổ (31/12/2026) ────────────
    const traNccChuaGhi = await docPhieuTraThieuSo(prisma, { start, end }, !laHoKinhDoanh)
    if (traNccChuaGhi.length > 0) {
        const tien = traNccChuaGhi.reduce((s, x) => s + x.thieu, 0)
        vanDe.push({
            code: 'tra-ncc-chua-ghi', muc: soTrong ? (laHoKinhDoanh ? 'thap' : 'vua') : 'cao',
            tieuDe: `${traNccChuaGhi.length} phiếu trả hàng nhà cung cấp chưa vào sổ đủ`,
            chiTiet: `Tổng ${vnd(tien)} ₫ — hàng đã trả nhà cung cấp mà hàng hóa và công nợ phải trả trên sổ vẫn giữ nguyên.`,
            tien, soLuong: traNccChuaGhi.length, viDu: traNccChuaGhi.slice(0, 5).map(x => x.phieu.code), ghiBuDuoc: true,
        })
    }

    // ─── 4b. Điều chỉnh/kiểm kê kho chưa vào sổ ─────────────────────────────
    const khoChuaGhi: Array<{ id: string; productName: string | null; quantity: number }> = []
    {
        try {
            const dcs = await prisma.inventoryTransaction.findMany({
                where: { type: 'adjustment', createdAt: { gte: start, lte: end } },
                select: { id: true, productName: true, quantity: true, referenceType: true },
            })
            for (const d of dcs) {
                if (LOAI_KHO_DA_CO_BUT_TOAN.includes(String(d.referenceType || ''))) continue
                if (!daGhi(`ADJ-${d.id}`)) khoChuaGhi.push(d)
            }
            if (khoChuaGhi.length > 0) vanDe.push({
                code: 'kho-chua-ghi', muc: 'vua',
                tieuDe: `${khoChuaGhi.length} lần điều chỉnh kho chưa vào sổ`,
                chiTiet: 'Kiểm kê phát hiện thừa/thiếu nhưng chưa ghi Nợ 1381 / Có 156 (thiếu) hoặc Nợ 156 / Có 3381 (thừa) — hao hụt kho đang vô hình trên sổ, giá trị hàng hóa vẫn giữ nguyên dù hàng đã không còn.',
                tien: null, soLuong: khoChuaGhi.length,
                viDu: khoChuaGhi.slice(0, 5).map(d => `${d.productName || d.id} (${d.quantity > 0 ? '+' : ''}${d.quantity})`),
                ghiBuDuoc: true,
            })
        } catch { /* chưa có bảng InventoryTransaction — bỏ qua */ }
    }

    /* ─── 5. Đối chiếu SỐ DƯ ────────────────────────────────────────────────
     * Số dư phải lấy LŨY KẾ tới hết ngày `to` — so số dư của riêng một kỳ với
     * số thực tế hiện tại là so hai thứ khác nhau. */
    const luyKe: Array<{ debitAccount: string; creditAccount: string; amount: number }> =
        await prisma.journalEntry.findMany({
            where: { date: { lte: to } },
            select: { debitAccount: true, creditAccount: true, amount: true },
        })

    // 5a. 131 vs công nợ khách
    {
        const so = soDuTheoTienTo(luyKe, '131').du
        const agg = await prisma.customer.aggregate({ _sum: { debt: true } })
        const that = Math.round(agg?._sum?.debt || 0)
        const lech = Math.round(so) - that
        if (Math.abs(lech) >= 1000) vanDe.push({
            code: 'lech-131', muc: soTrong ? (laHoKinhDoanh ? 'thap' : 'vua')
                : Math.abs(lech) > Math.max(that, 1) * 0.1 ? 'cao' : 'vua',
            tieuDe: 'Phải thu khách hàng trên sổ lệch với công nợ thực tế',
            chiTiet: `Sổ TK 131 dư ${vnd(so)} ₫, tổng nợ trên hồ sơ khách là ${vnd(that)} ₫ — lệch ${vnd(Math.abs(lech))} ₫. Thường do thu nợ ghi thẳng vào sổ quỹ mà quên bút toán, hoặc sửa nợ khách bằng tay.`,
            tien: Math.abs(lech), soLuong: 0, viDu: [], ghiBuDuoc: false,
        })
    }

    // 5b. 331 vs công nợ NCC còn lại
    {
        const so = -soDuTheoTienTo(luyKe, '331').du // 331 dư Có
        /* "Thực tế" = CÔNG NỢ NCC THEO SỔ (payable số dư đầu kỳ + Σ phiếu chưa trả, lib/congNoNcc.ts) — đúng số cột
         * Công nợ ở danh sách NCC và = KiotViet ở cửa hàng đồng bộ (HUTI 20,15 tỷ). Bản cũ chỉ cộng phiếu chưa trả
         * (HUTI 20,46 tỷ) nên đối chiếu 331 lệch thêm phần "đã trả chưa gắn phiếu" — không phải lỗi sổ kế toán. */
        const imps = await prisma.importReceipt.findMany({
            where: { status: 'completed', paymentStatus: { in: ['unpaid', 'partial'] } },
            select: { supplierId: true, totalCost: true, paidAmount: true, paymentStatus: true },
        })
        const phieuTheoNcc = new Map<string, number>()
        let khongGanNcc = 0
        for (const i of imps as any[]) {
            const cl = conLaiPhieu(i)
            if (cl <= 0) continue
            if (!i.supplierId) { khongGanNcc += cl; continue }
            phieuTheoNcc.set(i.supplierId, (phieuTheoNcc.get(i.supplierId) || 0) + cl)
        }
        // Thiếu bảng NCC (mock/kiểm) thì phần sổ = 0, vẫn cộng phiếu — không sập cả buổi soát
        let loiDocNcc = false
        const nccs: any[] = await Promise.resolve().then(() => (prisma as any).supplier?.findMany?.({ select: { id: true, payable: true } }) ?? [])
            .catch(() => { loiDocNcc = true; return [] })
        /* Rà soát độc lập 19/08/2026: `Supplier.payable` (số dư đầu kỳ / phần dư KV) KHÔNG có bút toán 331 nào
         * (autoJournal chỉ ghi phiếu) ⇒ so 331 với payable + phiếu là so hai thế giới, cửa hàng nhập payable tay
         * sẽ bị báo lệch mãi. So 331 với Σ PHIẾU chưa trả (cùng thế giới bút toán); phần số dư đầu kỳ nêu riêng. */
        let that = Math.round(khongGanNcc)
        for (const [, tien] of phieuTheoNcc) that += Math.round(tien)
        // Hàng trả NCC trừ vào nợ CHUNG: sổ 331 đã giảm (TRANCC-) còn Σ phiếu nhập thì chưa. Phần này CÓ bút toán ⇒ không phải số dư đầu kỳ
        const traVaoNoChung = Math.round(await tongTruNoChungNcc(prisma))
        that -= traVaoNoChung
        const tongSoDuDauKy = nccs.reduce((s2, n) => s2 + (Number(n.payable) || 0), 0) + traVaoNoChung
        const lech = Math.round(so) - that
        if (Math.abs(lech) >= 1000) vanDe.push({
            code: 'lech-331', muc: soTrong ? (laHoKinhDoanh ? 'thap' : 'vua')
                : Math.abs(lech) > Math.max(that, 1) * 0.1 ? 'cao' : 'vua',
            tieuDe: 'Phải trả người bán trên sổ lệch với công nợ nhà cung cấp',
            chiTiet: `Sổ TK 331 dư Có ${vnd(so)} ₫, tổng phiếu nhập chưa trả là ${vnd(that)} ₫ — lệch ${vnd(Math.abs(lech))} ₫.${loiDocNcc ? ' (Chưa đọc được hồ sơ NCC nên KHÔNG biết số dư đầu kỳ — đừng hiểu là bằng 0.)' : ''}${Math.round(tongSoDuDauKy) !== 0 ? ` (Ngoài ra hồ sơ NCC còn số dư đầu kỳ ${vnd(Math.round(tongSoDuDauKy))} ₫ không có bút toán 331 — không tính vào lệch này.)` : ''} Hay gặp khi phiếu nhập cũ chưa được ghi sổ, hoặc trả tiền NCC không qua chức năng thanh toán phiếu.`,
            tien: Math.abs(lech), soLuong: imps.length, viDu: [], ghiBuDuoc: false,
        })
    }

    // 5c. 156 vs giá trị tồn kho thực tế
    {
        const so = soDuTheoTienTo(luyKe, '156').du
        const sps = await prisma.product.findMany({ select: { stock: true, costPrice: true } })
        const that = Math.round(sps.reduce((s: number, p: any) => s + Math.max(0, p.stock || 0) * (p.costPrice || 0), 0))
        const lech = Math.round(so) - that
        if (Math.abs(lech) >= 1000) vanDe.push({
            code: 'lech-156', muc: soTrong ? (laHoKinhDoanh ? 'thap' : 'vua')
                : Math.abs(lech) > Math.max(that, 1) * 0.15 ? 'cao' : 'vua',
            tieuDe: 'Giá trị hàng hóa trên sổ lệch với tồn kho thực tế',
            chiTiet: `Sổ TK 156 dư ${vnd(so)} ₫, tồn kho tính theo giá vốn hiện tại là ${vnd(that)} ₫ — lệch ${vnd(Math.abs(lech))} ₫. Nguyên nhân thường gặp: phiếu nhập chưa ghi sổ, điều chỉnh kho thủ công, hoặc giá vốn được cập nhật lại sau khi đã bán.`,
            tien: Math.abs(lech), soLuong: 0, viDu: [], ghiBuDuoc: false,
        })
    }

    // 5d. Quỹ tiền mặt âm
    {
        const q = soDuTheoTienTo(luyKe, '111').du
        if (q < -1000) vanDe.push({
            code: 'quy-am', muc: 'cao',
            tieuDe: 'Sổ quỹ tiền mặt đang ÂM',
            chiTiet: `TK 111 dư ${vnd(q)} ₫. Quỹ tiền mặt không thể âm trên thực tế — hoặc thiếu bút toán thu, hoặc có khoản chi ghi trùng.`,
            tien: Math.abs(Math.round(q)), soLuong: 0, viDu: [], ghiBuDuoc: false,
        })
    }

    /* 5e. Sổ tiền gửi ngân hàng âm — khác quỹ tiền mặt ở chỗ ngân hàng CÓ THỂ
     * cho thấu chi, nên chỉ nói ở mức 'vừa' và nhắc đối chiếu sao kê. */
    {
        const nh = soDuTheoTienTo(luyKe, '112').du
        if (nh < -1000) vanDe.push({
            code: 'ngan-hang-am', muc: 'vua',
            tieuDe: 'Sổ tiền gửi ngân hàng đang ÂM',
            chiTiet: `TK 112 dư ${vnd(nh)} ₫. Nếu tài khoản không có hạn mức thấu chi thì đây là dấu hiệu thiếu bút toán tiền về hoặc ghi trùng khoản chi — đối chiếu với sao kê ngân hàng.`,
            tien: Math.abs(Math.round(nh)), soLuong: 0, viDu: [], ghiBuDuoc: false,
        })
    }

    // ─── 6. Bút toán không hợp lệ ───────────────────────────────────────────
    {
        const xau = butToanKy.filter(e =>
            !e.amount || e.amount <= 0 || !e.debitAccount || !e.creditAccount || e.debitAccount === e.creditAccount)
        if (xau.length > 0) vanDe.push({
            code: 'but-toan-xau', muc: 'vua',
            tieuDe: `${xau.length} bút toán không hợp lệ`,
            chiTiet: 'Có bút toán số tiền ≤ 0, thiếu tài khoản, hoặc ghi Nợ và Có cùng một tài khoản (không làm thay đổi gì nhưng làm phồng sổ nhật ký).',
            tien: null, soLuong: xau.length,
            viDu: xau.slice(0, 5).map(e => e.reference || '(không mã)'),
            ghiBuDuoc: false,
        })
    }

    /* ── 6b. Bút toán MỒ CÔI: sổ có doanh thu của hóa đơn không còn tồn tại ──
     * Xóa hóa đơn trong phần mềm nhưng bút toán vẫn nằm lại thì sổ có doanh thu
     * ảo — Kết quả kinh doanh cao hơn thực tế mà rất khó phát hiện, vì Bảng cân
     * đối vẫn cân. */
    {
        const soHdTrongSo = new Set(
            butToanKy
                .map(e => String(e.reference || ''))
                .filter(r => r.startsWith('SALE-'))
                .map(r => r.slice(5)),
        )
        if (soHdTrongSo.size > 0) {
            try {
                const txs = await prisma.transaction.findMany({
                    where: { receiptNumber: { in: Array.from(soHdTrongSo) } },
                    select: { receiptNumber: true },
                })
                const con = new Set((txs || []).map((t: any) => t.receiptNumber))
                const moCoi = Array.from(soHdTrongSo).filter(rn => !con.has(rn))
                if (moCoi.length > 0) vanDe.push({
                    code: 'but-toan-mo-coi', muc: 'cao',
                    tieuDe: `${moCoi.length} bút toán doanh thu không còn hóa đơn tương ứng`,
                    chiTiet: 'Sổ ghi doanh thu cho những hóa đơn đã bị xóa khỏi hệ thống — Kết quả kinh doanh đang cao hơn thực tế đúng bằng phần này, mà Bảng cân đối vẫn cân nên rất khó phát hiện.',
                    tien: null, soLuong: moCoi.length,
                    viDu: moCoi.slice(0, 5),
                    ghiBuDuoc: false,
                })
            } catch { /* bỏ qua */ }
        }
    }

    /* ── 6c. Bút toán ghi vào tài khoản không có trong hệ thống tài khoản ────
     * Gõ nhầm số hiệu tài khoản thì khoản đó biến mất khỏi mọi báo cáo gộp theo
     * đầu số — tiền vẫn cân nhưng không ai nhìn thấy nó ở đâu. */
    try {
        const tk = await prisma.chartOfAccount.findMany({ select: { code: true } })
        const hopLe = new Set((tk || []).map((t: any) => String(t.code)))
        if (hopLe.size > 0) {
            const la = new Set<string>()
            for (const e of butToanKy) {
                for (const ma of [e.debitAccount, e.creditAccount]) {
                    const m = String(ma || '')
                    if (!m) continue
                    // TK chi tiết dạng 131-SHOPEE vẫn hợp lệ nếu phần gốc có trong danh mục
                    const goc = m.split('-')[0]!
                    if (!hopLe.has(m) && !hopLe.has(goc)) la.add(m)
                }
            }
            if (la.size > 0) vanDe.push({
                code: 'tai-khoan-la', muc: 'vua',
                tieuDe: `${la.size} tài khoản không có trong hệ thống tài khoản`,
                chiTiet: 'Bút toán ghi vào số hiệu tài khoản không tồn tại trong danh mục — khoản đó biến mất khỏi các báo cáo gộp theo đầu số, tiền vẫn cân nhưng không ai nhìn thấy nó ở đâu.',
                tien: null, soLuong: la.size,
                viDu: Array.from(la).slice(0, 5),
                ghiBuDuoc: false,
            })
        }
    } catch { /* chưa seed hệ thống tài khoản — bỏ qua */ }

    // ─── 7. Bút toán ghi vào kỳ đã khóa sổ ──────────────────────────────────
    try {
        /* PeriodLock lưu MỘT MỐC NGÀY (lockDate) đang hiệu lực, không phải cờ khóa
         * theo từng tháng. Bản đầu đọc year/month/isLocked — ba trường không tồn
         * tại — nên truy vấn ném lỗi và rơi thẳng vào catch bên dưới: phép soát
         * này chưa từng chạy được lần nào kể từ khi viết. */
        const khoa: Array<{ lockDate: string; isActive: boolean }> =
            await prisma.periodLock.findMany({ select: { lockDate: true, isActive: true } })
        const mocKhoa = (khoa || [])
            .filter(k => k.isActive && k.lockDate)
            .map(k => String(k.lockDate).slice(0, 10))
            .sort()
            .pop()
        if (mocKhoa) {
            const trongKy: Array<{ reference: string | null; date: string }> = await prisma.journalEntry.findMany({
                where: { date: { gte: from, lte: to } },
                select: { reference: true, date: true },
            })
            // Chứng từ mang ngày TỪ mốc khóa trở về trước là nằm trong kỳ đã khóa
            const pham = trongKy.filter(e => String(e.date).slice(0, 10) <= mocKhoa)
            if (pham.length > 0) vanDe.push({
                code: 'ghi-vao-ky-khoa', muc: 'cao',
                tieuDe: `${pham.length} bút toán nằm trong kỳ đã khóa sổ`,
                chiTiet: 'Kỳ đã khóa mà vẫn có bút toán mang ngày trong kỳ đó — số đã nộp cho cơ quan thuế và số trên sổ sẽ không còn khớp nhau.',
                tien: null, soLuong: pham.length,
                viDu: pham.slice(0, 5).map(e => `${e.reference || '(không mã)'} · ${e.date}`),
                ghiBuDuoc: false,
            })
        }
    } catch { /* chưa có bảng PeriodLock — bỏ qua */ }

    const thuTu: Record<Muc, number> = { cao: 0, vua: 1, thap: 2 }
    vanDe.sort((a, b) => thuTu[a.muc] - thuTu[b.muc] || (b.tien ?? 0) - (a.tien ?? 0))

    return {
        from, to,
        soVanDe: vanDe.length,
        soVanDeNang: vanDe.filter(v => v.muc === 'cao').length,
        ghiBuDuoc: vanDe.some(v => v.ghiBuDuoc),
        tongButToanKy: butToanKy.length,
        vanDe,
        thieu: {
            ban: banChuaGhi.length, nhap: nhapChuaGhi.length,
            chi: chiChuaGhi.length, tra: traChuaGhi.length, traNcc: traNccChuaGhi.length,
            kho: khoChuaGhi.length,
        },
    }
}
