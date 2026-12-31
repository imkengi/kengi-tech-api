// ─────────────────────────────────────────────────────────────────────────────
//  LÃI / LỖ CỦA MỘT NĂM THEO SỔ, VÀ SỔ ĐÃ ĐỦ CHƯA (20/12/2026)
//    · Quản Lý Thuế, Báo Cáo Thuế › Tổng Quan   → GET /api/tax/summary
//    · Phân Tích DT                              → GET /api/tax/revenue-analysis
//    · dải nhắc «sổ còn thiếu N phiếu bán»       → GET /api/tax/ledger-coverage
//
//  Trước đó hai trang đầu tự tính lãi bằng cách trừ MỌI dòng của bảng Expense: tiền trả nợ nhà cung cấp, phiếu còn chờ duyệt và
//  phiếu đã huỷ đều thành chi phí ⇒ cửa hàng có lãi hiện ra lỗ nặng. Nay lãi lấy từ tinhLaiLo (lib/baoCaoTaiChinh), nên bằng đúng
//  màn KQKD và tờ khai 03/TNDN của cùng kỳ.
//
//  Năm CHƯA có bút doanh thu / chi phí nào thì KHÔNG ước lãi từ phiếu bán. Giá vốn của phiếu cũ không được lưu lại, chỉ còn giá nhập
//  HÔM NAY: hàng lên giá thì nhân ngược về năm trước ra lỗ trong khi năm đó có lãi. Trả doanh thu theo phiếu bán, các số lãi để null,
//  màn hình nói «chưa ghi sổ».
//
//  Mọi câu đọc ở đây HỎNG THÌ NÉM (route trả 500): đọc không được khác với bằng 0.
// ─────────────────────────────────────────────────────────────────────────────

import { laKetChuyen, tinhLaiLo, type DongSo } from './baoCaoTaiChinh'
import { sqlNgayChungTuTrongKy } from './soHoKinhDoanh'
import { hangTraTrongKy } from './hangTraTrongKy'
import { mocNgayLoc, ngayVN } from './vnTime'

const so = (x: unknown) => Number(x) || 0
const MUOI_HAI_THANG = Array.from({ length: 12 }, (_, i) => i + 1)
const thangCua = (x: unknown) => Number(String(x || '').slice(5, 7))

type DongThang = DongSo & { thang: number }

/** Sổ của một năm, gom theo (tháng, TK Nợ, TK Có): vài chục dòng thay cho hàng chục nghìn bút toán. */
async function docSoNam(p: any, nam: number): Promise<{ dong: DongThang[]; soBut: number }> {
    const r: any[] = await p.$queryRawUnsafe(
        `SELECT LEFT(date, 7) AS thang, "debitAccount", "creditAccount", SUM(amount)::float8 AS amount, COUNT(*)::int AS so
         FROM "JournalEntry" WHERE date >= $1 AND date <= $2
         GROUP BY 1, 2, 3`,
        `${nam}-01-01`, `${nam}-12-31`,
    )
    return {
        dong: r.map(x => ({ thang: thangCua(x.thang), debitAccount: x.debitAccount, creditAccount: x.creditAccount, amount: so(x.amount) })),
        soBut: r.reduce((s, x) => s + so(x.so), 0),
    }
}

/** Sổ có bút lãi lỗ nào không (TK 5–8, không kể bút kết chuyển). */
const daGhiLaiLo = (dong: DongSo[]) =>
    dong.some(e => !laKetChuyen(e) && (/^[5-8]/.test(e.debitAccount || '') || /^[5-8]/.test(e.creditAccount || '')))

interface PhieuBanThang { thang: number; soPhieu: number; doanhThu: number; thue: number; soThieu: number; tienThieu: number }

/**
 * Phiếu bán còn hiệu lực từng tháng (ngày chứng từ, giờ VN) và phần CHƯA có bút doanh thu trên sổ. Doanh thu = tiền phiếu trừ VAT,
 * trừ hàng khách trả ở THÁNG TRẢ (31/12/2026, như bút RET- trên sổ; tháng chỉ có hàng trả thì âm). Phiếu trả hết đời cũ không có phiếu trả nào thì
 * sổ không ghi gì ⇒ không tính. `reference` là khoá duy nhất nên hai phép nối không nhân dòng. Có phiếu chỉ mang bút điều chỉnh ADJ-SALE- mà
 * không có bút SALE- gốc (bản sửa giá sàn TikTok 06/09/2026): phần đã nằm trên sổ đó được trừ khỏi số còn thiếu.
 */
async function docPhieuBanNam(p: any, nam: number): Promise<PhieuBanThang[]> {
    const tu = mocNgayLoc(`${nam}-01-01`, 'dau'), den = mocNgayLoc(`${nam}-12-31`, 'cuoi')
    const r: any[] = await p.$queryRawUnsafe(
        `SELECT to_char((COALESCE(t."transactionDate", t."createdAt") AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM') AS thang,
                COUNT(*)::int AS so,
                COALESCE(SUM(t.total - COALESCE(t.tax, 0)), 0)::float8 AS tien,
                COALESCE(SUM(t.tax), 0)::float8 AS thue,
                COUNT(*) FILTER (WHERE j.id IS NULL AND t.total > 0)::int AS so_thieu,
                COALESCE(SUM(t.total - COALESCE(t.tax, 0)
                    - CASE WHEN a."creditAccount" LIKE '511%' THEN a.amount WHEN a."debitAccount" LIKE '511%' THEN -a.amount ELSE 0 END
                ) FILTER (WHERE j.id IS NULL AND t.total > 0), 0)::float8 AS tien_thieu
         FROM "Transaction" t
         LEFT JOIN "JournalEntry" j ON j.reference = 'SALE-' || t."receiptNumber"
         LEFT JOIN "JournalEntry" a ON a.reference = 'ADJ-SALE-' || t."receiptNumber"
         WHERE (t.status IN ('completed', 'partial') OR (t.status = 'returned' AND EXISTS (
                    SELECT 1 FROM "ReturnOrder" r WHERE (r."transactionId" = t.id OR r."originalInvoice" = t."receiptNumber") AND r.status NOT IN ('rejected', 'cancelled')
                ))) AND ${sqlNgayChungTuTrongKy('t')}
         GROUP BY 1`,
        tu, den,
    )
    const kq: PhieuBanThang[] = r.map(x => ({
        thang: thangCua(x.thang), soPhieu: so(x.so), doanhThu: so(x.tien), thue: so(x.thue), soThieu: so(x.so_thieu), tienThieu: so(x.tien_thieu),
    }))
    for (const x of (await hangTraTrongKy(p, tu, den)).phieu) {
        if (x.khongLapPhieu) continue
        const thang = thangCua(ngayVN(x.luc))
        let o = kq.find(k => k.thang === thang)
        if (!o) kq.push(o = { thang, soPhieu: 0, doanhThu: 0, thue: 0, soThieu: 0, tienThieu: 0 })
        o.doanhThu -= x.tien - x.vat; o.thue -= x.vat
    }
    return kq
}

/** Phiếu ĐÃ HUỶ mà bút doanh thu vẫn nằm trên sổ, chưa có bút đảo — theo tháng của bút toán. */
async function docPhieuHuyConTrenSo(p: any, nam: number): Promise<Array<{ thang: number; soPhieu: number; tien: number }>> {
    const r: any[] = await p.$queryRawUnsafe(
        `SELECT LEFT(j.date, 7) AS thang, COUNT(*)::int AS so, COALESCE(SUM(j.amount), 0)::float8 AS tien
         FROM "Transaction" t
         JOIN "JournalEntry" j ON j.reference = 'SALE-' || t."receiptNumber"
         WHERE t.status = 'voided' AND j.date >= $1 AND j.date <= $2
           AND NOT EXISTS (SELECT 1 FROM "JournalEntry" d WHERE d.reference IN ('VOID-SALE-' || t."receiptNumber", 'REV-SALE-' || t."receiptNumber"))
         GROUP BY 1`,
        `${nam}-01-01`, `${nam}-12-31`,
    )
    return r.map(x => ({ thang: thangCua(x.thang), soPhieu: so(x.so), tien: so(x.tien) }))
}

const cong = <T>(ds: T[], f: (x: T) => number) => ds.reduce((s, x) => s + f(x), 0)
const tyLe = (tu: number, mau: number) => (mau > 0 ? (tu / mau) * 100 : 0)

/** Chi phí ngoài giá vốn: 635 + 641 + 642 + 811. Lãi sau thuế = lãi gộp + thu nhập khác − số này − 821. */
const chiPhiNgoaiGiaVon = (b: ReturnType<typeof tinhLaiLo>) => b.chiPhiTaiChinh + b.chiPhiBanHang + b.chiPhiQuanLy + b.chiPhiKhac

/** Khấu hao đã nằm trong chi phí của kỳ: Nợ 635|641|642|811 / Có 214, trừ bút đảo. Khấu hao còn treo ở 627 chưa trừ vào lãi nên không cộng lại. */
function khauHaoTrongChiPhi(dong: DongSo[]): number {
    const laChiPhi = (tk: string | null | undefined) => /^(635|641|642|811)/.test(tk || '')
    return cong(dong, e =>
        (e.creditAccount || '').startsWith('214') && laChiPhi(e.debitAccount) ? e.amount
            : (e.debitAccount || '').startsWith('214') && laChiPhi(e.creditAccount) ? -e.amount : 0)
}

/** Số phiếu và doanh thu chưa thuế theo phiếu bán của một năm hoặc một tháng, để đặt cạnh số của sổ. */
export async function doanhThuTheoPhieu(p: any, nam: number, thang?: number) {
    const ky = (await docPhieuBanNam(p, nam)).filter(x => !thang || x.thang === thang)
    return { soPhieu: cong(ky, x => x.soPhieu), doanhThu: Math.round(cong(ky, x => x.doanhThu)) }
}

/** Số của GET /api/tax/summary. `nguon: 'chung-tu'` = năm này chưa có bút lãi lỗ: doanh thu lấy từ phiếu bán, các số lãi là null. */
export async function tongHopNam(p: any, nam: number) {
    // TUẦN TỰ: pool prod = 1 kết nối
    const { dong, soBut } = await docSoNam(p, nam)
    const truoc = await docSoNam(p, nam - 1)
    const phieu = await docPhieuBanNam(p, nam)

    const coSo = daGhiLaiLo(dong)
    const b = tinhLaiLo(dong)
    const chiPhi = chiPhiNgoaiGiaVon(b)
    const doanhThuPhieu = Math.round(cong(phieu, x => x.doanhThu))

    // So với năm trước chỉ khi sổ năm trước có doanh thu: sổ mới ghi lác đác vài phiếu chi thì phần trăm ra hàng chục nghìn, vô nghĩa
    const cu = tinhLaiLo(truoc.dong)
    const b0 = coSo && cu.doanhThuThuan > 0 ? cu : null
    const tang = (nay: number, goc: number) => (goc > 0 ? ((nay - goc) / goc) * 100 : null)
    const khiCoSo = <T>(x: T) => (coSo ? x : null)
    const phatSinh = cong(dong, e => e.amount)

    return {
        year: nam,
        nguon: coSo ? 'so' as const : 'chung-tu' as const,
        totalRevenue: coSo ? b.doanhThuThuan : doanhThuPhieu,
        totalDiscount: khiCoSo(b.giamTruDoanhThu),
        totalCOGS: khiCoSo(b.giaVon),
        grossProfit: khiCoSo(b.loiNhuanGop),
        totalExpenses: khiCoSo(chiPhi),
        otherIncome: khiCoSo(b.doanhThuTaiChinh + b.thuNhapKhac),
        profitBeforeTax: khiCoSo(b.loiNhuanTruocThue),
        citExpense: khiCoSo(b.chiPhiThueTNDN),
        netProfit: khiCoSo(b.loiNhuanSauThue),
        totalTax: Math.round(cong(phieu, x => x.thue)), // VAT ghi trên phiếu bán
        doanhThuPhieu,
        txCount: cong(phieu, x => x.soPhieu),
        journalCount: soBut,
        totalDebit: phatSinh, totalCredit: phatSinh, isBalanced: true, // mỗi bút toán mang một số tiền cho cả hai vế
        revenueTrend: b0 ? tang(b.doanhThuThuan, b0.doanhThuThuan) : null,
        expenseTrend: b0 ? tang(chiPhi, chiPhiNgoaiGiaVon(b0)) : null,
    }
}

/** Số của GET /api/tax/revenue-analysis: cùng cơ sở với tongHopNam, thêm từng tháng và doanh thu theo phiếu bán để đối chiếu. */
export async function phanTichNam(p: any, nam: number) {
    const { dong } = await docSoNam(p, nam)
    const phieu = await docPhieuBanNam(p, nam)

    const coSo = daGhiLaiLo(dong)
    const b = tinhLaiLo(dong)
    const khiCoSo = <T>(x: T) => (coSo ? x : null)
    const doanhThuPhieu = Math.round(cong(phieu, x => x.doanhThu))

    return {
        year: nam,
        nguon: coSo ? 'so' as const : 'chung-tu' as const,
        doanhThuPhieu,
        kpis: {
            netRevenue: coSo ? b.doanhThuThuan : doanhThuPhieu,
            cogs: khiCoSo(b.giaVon),
            grossProfit: khiCoSo(b.loiNhuanGop),
            grossMargin: khiCoSo(tyLe(b.loiNhuanGop, b.doanhThuThuan)),
            totalExpenses: khiCoSo(chiPhiNgoaiGiaVon(b)),
            netProfit: khiCoSo(b.loiNhuanSauThue),
            netMargin: khiCoSo(tyLe(b.loiNhuanSauThue, b.doanhThuThuan)),
            taxDue: Math.round(cong(phieu, x => x.thue)),
            ebitda: khiCoSo(b.loiNhuanTruocThue + b.chiPhiTaiChinh + Math.round(khauHaoTrongChiPhi(dong))),
        },
        monthly: MUOI_HAI_THANG.map(thang => {
            const t = tinhLaiLo(dong.filter(e => e.thang === thang))
            const theoPhieu = Math.round(cong(phieu.filter(x => x.thang === thang), x => x.doanhThu))
            return {
                month: `T${thang}`,
                revenue: coSo ? t.doanhThuThuan : theoPhieu,
                cogs: khiCoSo(t.giaVon),
                grossProfit: khiCoSo(t.loiNhuanGop),
                sellingExp: khiCoSo(t.chiPhiBanHang),
                adminExp: khiCoSo(t.chiPhiQuanLy),
                netProfit: khiCoSo(t.loiNhuanSauThue),
                doanhThuPhieu: theoPhieu,
            }
        }),
    }
}

/**
 * Sổ đã ghi đủ phiếu bán chưa — cả năm và từng quý. Lãi, thuế TNDN, KQKD đều lấy từ sổ nên phiếu chưa vào sổ làm các số đó THIẾU, còn
 * phiếu đã huỷ mà chưa đảo làm chúng THỪA. Màn hình phải nói ra, không để người xem tin một con số chưa đủ.
 */
export async function doPhuSo(p: any, nam: number) {
    const phieu = await docPhieuBanNam(p, nam)
    const huy = await docPhieuHuyConTrenSo(p, nam)
    const gop = (thuoc: (thang: number) => boolean) => {
        const a = phieu.filter(x => thuoc(x.thang)), h = huy.filter(x => thuoc(x.thang))
        return {
            soPhieu: cong(a, x => x.soPhieu),
            doanhThuPhieu: Math.round(cong(a, x => x.doanhThu)),
            thieu: { soPhieu: cong(a, x => x.soThieu), tien: Math.round(cong(a, x => x.tienThieu)) },
            huyConTrenSo: { soPhieu: cong(h, x => x.soPhieu), tien: Math.round(cong(h, x => x.tien)) },
        }
    }
    return {
        year: nam,
        ...gop(() => true),
        quarters: [1, 2, 3, 4].map(quarter => ({ quarter, ...gop(t => Math.ceil(t / 3) === quarter) })),
    }
}
