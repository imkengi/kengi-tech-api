/**
 * BỎ THUẾ KHOÁN TỪ 2026 — HỘ KINH DOANH PHẢI NỘP BAO NHIÊU?
 *
 * Nghị quyết 198/2025 bỏ hình thức thuế khoán từ 01/01/2026. Hộ kinh doanh
 * chuyển sang KÊ KHAI theo doanh thu thực. Đây là thay đổi lớn nhất với nhóm
 * khách hàng này trong nhiều năm, và nó đánh vào ba chỗ cùng lúc:
 *
 *   1. TIỀN. Khoán là một mức cố định thoả thuận với cơ quan thuế, thường thấp
 *      hơn nhiều so với doanh thu thật. Kê khai thì nộp theo đúng số bán được.
 *   2. SỔ SÁCH. Phải ghi chép doanh thu, giữ chứng từ — trước đây khoán thì không.
 *   3. HOÁ ĐƠN. Doanh thu từ 1 tỷ/năm phải dùng hoá đơn điện tử khởi tạo từ máy
 *      tính tiền có kết nối cơ quan thuế (NĐ 70/2025).
 *
 * Luật tính (ngưỡng, bậc TNCN, môn bài) đọc từ lib/luatThueHKD — soát lại 03/12/2026:
 * ngưỡng 1 tỷ từ 2026 (NĐ 141/2026), TNCN trên 3 tỷ tính 17% trên THU NHẬP, môn bài bỏ từ 2026.
 *
 * BA CHỖ CỐ Ý KHÔNG ĐOÁN:
 *  - Ngành nghề quyết định tỷ lệ % thuế (phân phối 1,5% so với dịch vụ 7% — chênh
 *    hơn bốn lần). Không suy từ tên hàng, phải để người dùng chọn.
 *  - Mức khoán đang đóng nằm ở thông báo của cơ quan thuế, phần mềm không có.
 *    Không nhập thì bỏ hẳn phần so sánh, không lấy 0 làm mốc.
 *  - Doanh thu chưa đủ một năm thì quy năm và NÓI RÕ là đã quy — cửa hàng mới mở
 *    ba tháng mà nhân bốn có thể lệch rất xa.
 */

import { TY_LE_TT40 } from './taxAssessment'
import { monBaiHoKinhDoanh } from './taxCalendar'
import { phiSanKy, theoNgayChungTu, sqlNgayChungTuTrongKy } from './soHoKinhDoanh'
import {
    nguongChiuThueHKD, canCuNguongHKD, cachTinhTncnHKD, tncnTheoTyLeNam, conThuMonBai,
    CAN_CU_BO_MON_BAI, DIEU_KIEN_CHI_PHI_HIEU_LUC, SAN_KHAU_TRU, type BacTncnHKD,
} from './luatThueHKD'

export type NganhHKD = keyof typeof TY_LE_TT40

/** Ngưỡng doanh thu năm buộc dùng hoá đơn điện tử từ máy tính tiền — NĐ 70/2025. */
export const NGUONG_HDDT_MAY_TINH_TIEN = 1_000_000_000

export interface ViecPhaiLam {
    ma: string
    tieuDe: string
    vaSao: string
    canCu: string
    hanChot: string
    muc: 'bat-buoc' | 'nen-lam'
}

export interface KetQuaChuyenDoi {
    ky: { tuNgay: string; denNgay: string; soNgay: number }
    doanhThu: {
        trongKy: number
        quyNam: number
        daQuyNam: boolean
        ghiChu: string
    }
    nganh: { ma: NganhHKD; ten: string; tyLeGtgt: number; tyLeTncn: number }
    chiuThue: {
        nguong: number
        vuotNguong: boolean
        lyDo: string
        canCu: string
    }
    /** TNCN tính theo cách nào — bậc doanh thu năm quyết định */
    cachTinhTncn: {
        bac: BacTncnHKD
        moTa: string
        canCu: string
        /** Giá vốn + chi phí hiệu lực quy năm — chỉ có ở bậc tính trên thu nhập */
        chiPhiQuyNam: number | null
        thuNhapQuyNam: number | null
    }
    phaiNop: {
        gtgt: number
        /** null = bậc tính trên thu nhập mà KHÔNG đọc được chi phí — không đoán */
        tncn: number | null
        monBai: number
        tongNam: number
        binhQuanThang: number
    }
    /** Sàn TMĐT đã khấu trừ, nộp thay trên đơn sàn (NĐ 117/2025) — ước tính, quy năm */
    sanKhauTru: {
        doanhThuSan: number
        gtgt: number
        tncn: number
        conPhaiTuNop: number | null
        ghiChu: string
    } | null
    soVoiKhoan: {
        coSoSanh: boolean
        khoanMoiThang: number | null
        khoanMoiNam: number | null
        chenhMoiNam: number | null
        nhanXet: string
    }
    hoaDon: {
        batBuocMayTinhTien: boolean
        lyDo: string
    }
    viecPhaiLam: ViecPhaiLam[]
    ghiChu: string[]
    thieu: string[]
}

const lam = (n: any) => Math.round(Number(n) || 0)
const so = (n: any) => (Number.isFinite(Number(n)) ? Number(n) : 0)
const tien = (n: number) => lam(n).toLocaleString('vi-VN') + 'đ'
const VN_OFFSET_MS = 7 * 3600 * 1000
const ngayVN = (d: any) => new Date(new Date(d).getTime() + VN_OFFSET_MS).toISOString().slice(0, 10)

/** Lọc phiếu bán đơn sàn — cùng tiền tố với Dòng Tiền (lib/dongTien.TIEN_TO_DON_SAN). */
const SQL_LA_DON_SAN = `(t."receiptNumber" LIKE 'ONLINE-%' OR t."receiptNumber" LIKE 'SPE-%' OR t."receiptNumber" LIKE 'TIK-%' OR t."receiptNumber" LIKE 'LZD-%')`

export async function tinhChuyenDoiHKD(
    prisma: any,
    ky: { tu: Date; den: Date },
    tuyChon?: { nganh?: NganhHKD; khoanMoiThang?: number; nam?: number },
): Promise<KetQuaChuyenDoi> {
    const thieu: string[] = []
    const ghiChu: string[] = []

    const nam = tuyChon?.nam ?? new Date(Date.now() + VN_OFFSET_MS).getUTCFullYear()
    const maNganh: NganhHKD = (tuyChon?.nganh && TY_LE_TT40[tuyChon.nganh]) ? tuyChon.nganh : 'phan-phoi'
    const nganh = TY_LE_TT40[maNganh]!

    // ── Doanh thu thật trong kỳ ──────────────────────────────────────────
    let doanhThuKy = 0
    let docDuocDoanhThu = true
    try {
        const r = await prisma.transaction.aggregate({
            /* Đơn ghi nợ ('partial') vẫn là doanh thu chịu thuế — bỏ ra là khai
             * thiếu, và khai thiếu thì bị truy thu cộng phạt. Kỳ theo NGÀY BÁN (theoNgayChungTu), cùng mốc sổ S2c. */
            where: { ...theoNgayChungTu({ gte: ky.tu, lte: ky.den }), status: { in: ['completed', 'partial'] } },
            _sum: { total: true },
        })
        doanhThuKy = so(r?._sum?.total)
    } catch (e: any) {
        docDuocDoanhThu = false
        thieu.push(`Không đọc được doanh thu: ${String(e?.message || e).slice(0, 140)}`)
    }

    /* ĐƠN SÀN: đơn sàn đã xử lý đều có phiếu bán ONLINE-<mã đơn> nên ĐÃ nằm trong doanh thu ở trên.
     * Bản trước cộng thêm tổng OnlineOrder đã giao ⇒ mỗi đơn sàn đếm HAI lần, doanh thu (và thuế)
     * phình gần gấp đôi với shop bán chủ yếu trên sàn. Chỉ cộng đơn đã giao mà CHƯA có phiếu bán —
     * nối đích danh theo mã phiếu, không lấy tổng trừ tổng. */
    try {
        const r: any[] = await prisma.$queryRawUnsafe(
            `SELECT COALESCE(SUM(o.total), 0)::float8 AS dt, COUNT(*)::int AS n
             FROM "OnlineOrder" o
             WHERE o."createdAt" >= $1 AND o."createdAt" <= $2
               AND o.status IN ('delivered', 'completed')
               AND NOT EXISTS (SELECT 1 FROM "Transaction" t WHERE t."receiptNumber" = 'ONLINE-' || o."orderNumber")`,
            ky.tu, ky.den,
        )
        const tienSan = so(r?.[0]?.dt)
        if (tienSan > 0) {
            doanhThuKy += tienSan
            ghiChu.push(`Đã cộng ${tien(tienSan)} của ${so(r?.[0]?.n)} đơn sàn đã giao nhưng CHƯA có phiếu bán — sàn có báo cáo riêng cho cơ quan thuế nên bỏ sót phần này là chỗ dễ bị đối chiếu ra nhất.`)
        }
    } catch (e: any) {
        thieu.push(`Không đọc được đơn sàn chưa có phiếu bán: ${String(e?.message || e).slice(0, 140)}`)
    }

    /* DỮ LIỆU CÓ PHỦ HẾT KỲ KHÔNG?
     *
     * Cả con số thuế phải nộp cả năm dựng trên doanh thu của kỳ này. Nếu cửa
     * hàng mới nhập dữ liệu vào phần mềm được vài tháng thì tổng đó KHÔNG phải
     * doanh thu một năm — nói ra để người dùng biết con số này là SÀN, không phải mức đúng.
     * Đếm theo NGÀY BÁN (transactionDate), không theo ngày nhập liệu: cửa hàng nhập lịch sử từ
     * phần mềm cũ có `createdAt` gom trong vài tuần. */
    let soNgayCoBan = 0
    try {
        const r: any[] = await prisma.$queryRawUnsafe(
            `SELECT COUNT(DISTINCT (COALESCE(t."transactionDate", t."createdAt") + interval '7 hours')::date)::int AS n
             FROM "Transaction" t
             WHERE t.status IN ('completed','partial')
               AND COALESCE(t."transactionDate", t."createdAt") >= $1
               AND COALESCE(t."transactionDate", t."createdAt") <= $2`,
            ky.tu, ky.den,
        )
        soNgayCoBan = Number(r?.[0]?.n) || 0
    } catch { /* đếm được thì tốt, không đếm được thì thôi — không chặn báo cáo */ }

    const soNgay = Math.max(1, Math.round((ky.den.getTime() - ky.tu.getTime()) / 86400_000))
    if (soNgayCoBan > 0 && soNgayCoBan < soNgay * 0.6) {
        ghiChu.push(`Trong ${soNgay} ngày của kỳ chỉ có ${soNgayCoBan} ngày phát sinh bán (đếm theo NGÀY BÁN trên chứng từ). Nếu cửa hàng đã bán cả kỳ mà mới nhập dữ liệu gần đây thì doanh thu ở đây THẤP HƠN thực tế, và số thuế tính ra chỉ là mức sàn — không phải mức đúng.`)
    }
    const daQuyNam = soNgay < 350
    const heSoNam = daQuyNam ? 365 / soNgay : 1
    const quyNam = doanhThuKy * heSoNam

    // ── Có thuộc diện chịu thuế không ────────────────────────────────────
    const nguong = nguongChiuThueHKD(nam)
    const vuot = docDuocDoanhThu && quyNam > nguong
    const cach = cachTinhTncnHKD(docDuocDoanhThu ? quyNam : 0, nam)

    // ── Số phải nộp theo kê khai ─────────────────────────────────────────
    /* GTGT: vượt ngưỡng thì tỷ lệ ngành × TOÀN BỘ doanh thu (không trừ ngưỡng). */
    const gtgt = vuot ? quyNam * nganh.gtgt : 0

    /* TNCN theo bậc. Bậc trên 3 tỷ (từ 2026) tính trên THU NHẬP = doanh thu − giá vốn − chi phí
     * hiệu lực; KHÔNG đọc được chi phí thì để trống chứ không coi chi phí = 0 (thành 17% trên cả
     * doanh thu — doạ chủ hộ một con số gấp mấy lần thật). */
    let tncn: number | null = 0
    let chiPhiQuyNam: number | null = null
    let thuNhapQuyNam: number | null = null
    if (cach.bac === 'ty-le-doanh-thu') {
        tncn = tncnTheoTyLeNam(quyNam, nganh.tncn, nam)
    } else if (cach.bac === 'thu-nhap') {
        try {
            const gv: any[] = await prisma.$queryRawUnsafe(
                /* Giá vốn theo ĐƠN VỊ GỐC (baseQuantity) — cùng cách bút toán giá vốn (lib/autoJournal). */
                `SELECT COALESCE(SUM(CASE WHEN ti."baseQuantity" > 0 THEN ti."baseQuantity" ELSE ti.quantity END
                                     * COALESCE(p."costPrice", 0)), 0)::float8 AS gv,
                        COALESCE(SUM(CASE WHEN COALESCE(p."costPrice", 0) <= 0 THEN ti."lineTotal" ELSE 0 END), 0)::float8 AS thieu
                 FROM "TransactionItem" ti
                 JOIN "Transaction" t ON t.id = ti."transactionId"
                 LEFT JOIN "Product" p ON p.id = ti."productId"
                 WHERE t.status IN ('completed','partial') AND ${sqlNgayChungTuTrongKy('t')}`,
                ky.tu, ky.den,
            )
            const cp = await prisma.expense.aggregate({
                where: { date: { gte: ky.tu, lte: ky.den }, ...DIEU_KIEN_CHI_PHI_HIEU_LUC },
                _sum: { amount: true },
            })
            /* Phí sàn TMĐT (đã trừ thuế sàn khấu trừ) và phần shop giảm giá của đơn đã quyết toán (lib/soHoKinhDoanh.
             * phiSanKy): sàn trừ thẳng vào tiền trả nên không có phiếu chi; thiếu thì thu nhập phình đúng bằng hai khoản đó. */
            const ps = await phiSanKy(prisma, ky.tu, ky.den)
            chiPhiQuyNam = (so(gv?.[0]?.gv) + so(cp?._sum?.amount) + ps.phiRong + ps.giamGia) * heSoNam
            thuNhapQuyNam = Math.max(0, quyNam - chiPhiQuyNam)
            tncn = thuNhapQuyNam * (cach.thueSuatThuNhap || 0)
            const dtThieuGiaVon = so(gv?.[0]?.thieu)
            if (dtThieuGiaVon > 0) {
                ghiChu.push(`Có ${tien(dtThieuGiaVon)} doanh thu bán những mặt hàng CHƯA có giá vốn — phần đó tính như lãi trọn, nên TNCN ở đây có thể CAO hơn thực tế. Nhập giá vốn cho các mặt hàng này để số sát hơn.`)
            }
            if (ps.phiRong > 0) {
                ghiChu.push(`Chi phí đã gồm ${tien(ps.phiRong * heSoNam)} phí sàn TMĐT (đã trừ phần thuế sàn khấu trừ). Lấy hoá đơn phí sàn hằng tháng trên trang người bán để khoản này được trừ khi quyết toán.`)
            }
            if (ps.giamGia > 0) {
                ghiChu.push(`Chi phí đã gồm ${tien(ps.giamGia * heSoNam)} shop giảm giá cho khách trên đơn sàn (combo, mã giảm giá): phiếu bán ghi giá trước giảm, sàn trả theo giá sau giảm. Giữ báo cáo quyết toán đơn hàng của sàn làm chứng từ cho khoản này.`)
            }
            if (ps.soDonChuaCoPhi > 0) {
                ghiChu.push(`${ps.soDonChuaCoPhi} đơn sàn chưa có số phí (sàn chưa quyết toán) nên chưa trừ phí và phần giảm giá của các đơn đó — TNCN ở đây có thể CAO hơn thực tế.`)
            }
        } catch (e: any) {
            tncn = null
            thieu.push(`Không đọc được giá vốn/chi phí để tính TNCN trên thu nhập: ${String(e?.message || e).slice(0, 140)}`)
        }
    }

    const mb = conThuMonBai(nam) ? monBaiHoKinhDoanh(quyNam) : null
    const monBai = mb ? so(mb.soTien) : 0
    const tongNam = gtgt + (tncn ?? 0) + monBai

    // ── Sàn đã khấu trừ, nộp thay ────────────────────────────────────────
    let sanKhauTru: KetQuaChuyenDoi['sanKhauTru'] = null
    try {
        const r: any[] = await prisma.$queryRawUnsafe(
            `SELECT COALESCE(SUM(t.total), 0)::float8 AS dt FROM "Transaction" t
             WHERE t.status IN ('completed','partial') AND ${sqlNgayChungTuTrongKy('t')}
               AND ${SQL_LA_DON_SAN}`,
            ky.tu, ky.den,
        )
        const dtSan = Math.min(so(r?.[0]?.dt) * heSoNam, quyNam)
        if (dtSan > 0) {
            const gtgtSan = dtSan * SAN_KHAU_TRU.gtgt
            const tncnSan = dtSan * SAN_KHAU_TRU.tncn
            sanKhauTru = {
                doanhThuSan: lam(dtSan),
                gtgt: lam(gtgtSan),
                tncn: lam(tncnSan),
                conPhaiTuNop: vuot && tncn !== null ? lam(Math.max(0, gtgt - gtgtSan) + Math.max(0, tncn - tncnSan)) : null,
                ghiChu: 'Sàn TMĐT có chức năng thanh toán khấu trừ, nộp thay 1% GTGT + 0,5% TNCN trên đơn sàn (NĐ 117/2025). '
                    + 'Số ở đây ước tính theo doanh thu đơn sàn trong phần mềm; số thật lấy theo chứng từ khấu trừ thuế sàn cấp. '
                    + 'TNCN sàn đã khấu trừ được trừ khi quyết toán năm.',
            }
        }
    } catch { /* không đọc được thì không nói — đây là phần đã nộp, im lặng không làm ai nộp thiếu */ }

    // ── So với mức khoán đang đóng ───────────────────────────────────────
    const khoanThang = tuyChon?.khoanMoiThang
    const coSoSanh = typeof khoanThang === 'number' && khoanThang > 0
    const khoanNam = coSoSanh ? khoanThang! * 12 : null
    const chenh = coSoSanh ? tongNam - (khoanNam! + monBai) : null

    let nhanXet: string
    if (!coSoSanh) {
        nhanXet = 'Chưa nhập mức khoán đang đóng nên chưa so được. Mức khoán nằm trong thông báo của cơ quan thuế, phần mềm không có — nhập vào để biết sang năm chênh bao nhiêu.'
    } else if (chenh! > 0) {
        nhanXet = `Sang kê khai phải nộp thêm khoảng ${tien(chenh!)} mỗi năm (${tien(chenh! / 12)} mỗi tháng) so với mức khoán hiện tại. Đây là tiền thật, nên tính vào giá bán từ bây giờ chứ đừng đợi tới lúc nộp.`
    } else {
        nhanXet = `Sang kê khai nộp ÍT hơn khoảng ${tien(Math.abs(chenh!))} mỗi năm so với mức khoán hiện tại — mức khoán đang cao hơn doanh thu thực tế.`
    }

    // ── Hoá đơn điện tử từ máy tính tiền ─────────────────────────────────
    const batBuocMTT = quyNam >= NGUONG_HDDT_MAY_TINH_TIEN

    // ── Việc phải làm ────────────────────────────────────────────────────
    const viecPhaiLam: ViecPhaiLam[] = []
    const canCuNguong = canCuNguongHKD(nam)

    if (vuot) {
        viecPhaiLam.push({
            ma: 'ke-khai',
            tieuDe: 'Nộp tờ khai thuế theo doanh thu thực',
            vaSao: `Doanh thu quy năm ${tien(quyNam)} vượt ngưỡng ${tien(nguong)}, nên phát sinh nghĩa vụ GTGT (tỷ lệ ngành ${nganh.ten.toLowerCase()}) và TNCN. ${cach.moTa}.`,
            canCu: nam >= 2026
                ? `${canCuNguong}; mẫu 01/CNKD theo Thông tư 18/2026/TT-BTC`
                : 'Nghị quyết 198/2025 bỏ thuế khoán từ 01/01/2026; tỷ lệ % tính trên doanh thu theo Thông tư 40/2021.',
            hanChot: 'Khai quý: chậm nhất ngày cuối tháng đầu quý sau; doanh thu năm trên 50 tỷ khai tháng — chậm nhất ngày 20 tháng sau',
            muc: 'bat-buoc',
        })
        if (cach.bac === 'thu-nhap') {
            viecPhaiLam.push({
                ma: 'quyet-toan-tncn',
                tieuDe: 'Quyết toán thuế TNCN năm theo thu nhập',
                vaSao: `Doanh thu năm trên 3 tỷ: TNCN tính ${Math.round((cach.thueSuatThuNhap || 0) * 100)}% trên thu nhập (doanh thu − chi phí hợp lý) và phải quyết toán năm; số tạm nộp trong năm và TNCN sàn đã khấu trừ được trừ khi quyết toán.`,
                canCu: cach.canCu,
                hanChot: 'Chậm nhất ngày cuối cùng của tháng thứ 3 năm sau (31/3)',
                muc: 'bat-buoc',
            })
            viecPhaiLam.push({
                ma: 'chung-tu-chi-phi',
                tieuDe: 'Giữ hoá đơn, chứng từ cho mọi khoản chi muốn trừ',
                vaSao: 'Chỉ chi phí thật, liên quan tới kinh doanh, có hoá đơn chứng từ mới được trừ — kể cả phí sàn, phí quảng cáo. Khoản chi từ 5 triệu đồng phải thanh toán không dùng tiền mặt. Thiếu chứng từ thì khoản đó bị loại và TNCN tăng 17% trên phần bị loại.',
                canCu: 'Điều 6 Nghị định 68/2026/NĐ-CP',
                hanChot: 'Trong năm — trước khi quyết toán',
                muc: 'bat-buoc',
            })
        }
    } else {
        viecPhaiLam.push({
            ma: 'theo-doi-nguong',
            tieuDe: 'Theo dõi mốc vượt ngưỡng trong năm',
            vaSao: `Doanh thu quy năm ${tien(quyNam)} còn dưới ngưỡng ${tien(nguong)}. Nhưng ngưỡng tính trên CẢ NĂM — bán tốt vài tháng cuối là vượt, và nghĩa vụ phát sinh từ kỳ vượt chứ không phải từ đầu năm sau.`,
            canCu: canCuNguong,
            hanChot: 'Theo dõi liên tục trong năm',
            muc: 'nen-lam',
        })
        if (nam >= 2026) {
            viecPhaiLam.push({
                ma: 'thong-bao-doanh-thu',
                tieuDe: 'Thông báo doanh thu năm cho cơ quan thuế',
                vaSao: 'Doanh thu năm không vượt ngưỡng thì không nộp GTGT, TNCN nhưng vẫn phải thông báo doanh thu thực tế của năm.',
                canCu: 'Thông tư 18/2026/TT-BTC (mẫu 01/TKN-CNKD)',
                hanChot: `Chậm nhất 31/01/${nam + 1}`,
                muc: 'bat-buoc',
            })
        }
    }

    viecPhaiLam.push({
        ma: 'so-sach',
        tieuDe: 'Giữ sổ doanh thu và chứng từ mua vào',
        vaSao: 'Khoán thì không cần sổ, kê khai thì có. Không có sổ và chứng từ thì cơ quan thuế được quyền ấn định thay vì chấp nhận số bạn khai.',
        canCu: 'Điều 50 Luật Quản lý thuế 38/2019 — căn cứ ấn định thuế khi sổ sách không đầy đủ.',
        hanChot: 'Từ 01/01/2026',
        muc: 'bat-buoc',
    })

    if (batBuocMTT) {
        viecPhaiLam.push({
            ma: 'hddt-may-tinh-tien',
            tieuDe: 'Dùng hoá đơn điện tử khởi tạo từ máy tính tiền',
            vaSao: `Doanh thu quy năm ${tien(quyNam)} đạt mốc 1 tỷ, nên thuộc diện bắt buộc kết nối máy tính tiền với cơ quan thuế.`,
            canCu: 'Nghị định 70/2025 — hộ, cá nhân kinh doanh doanh thu từ 1 tỷ đồng/năm.',
            hanChot: 'Từ 01/01/2026',
            muc: 'bat-buoc',
        })
    }

    if (mb) {
        viecPhaiLam.push({
            ma: 'mon-bai',
            tieuDe: `Lệ phí môn bài ${monBai > 0 ? tien(monBai) + '/năm' : 'được miễn'}`,
            vaSao: mb.dienGiai,
            canCu: 'Nghị định 139/2016 và Nghị định 22/2020 về lệ phí môn bài.',
            hanChot: 'Chậm nhất ngày 30/01 hằng năm',
            muc: monBai > 0 ? 'bat-buoc' : 'nen-lam',
        })
    } else {
        ghiChu.push(`Không còn lệ phí môn bài từ năm 2026 — ${CAN_CU_BO_MON_BAI}.`)
    }

    // ── Ghi chú ──────────────────────────────────────────────────────────
    if (daQuyNam) {
        ghiChu.push(`Kỳ đang xem dài ${soNgay} ngày nên doanh thu đã được QUY RA NĂM để so ngưỡng. Cửa hàng mới mở hoặc có mùa vụ mạnh thì con số quy năm này lệch khá xa thực tế — xem lại sau khi có đủ 12 tháng.`)
    }
    ghiChu.push(`Tỷ lệ thuế phụ thuộc NGÀNH: đang tính theo "${nganh.ten}" (GTGT ${(nganh.gtgt * 100).toFixed(1)}%, TNCN ${(nganh.tncn * 100).toFixed(1)}% trên doanh thu ở bậc tới 3 tỷ). Chọn sai ngành thì số này sai hoàn toàn — dịch vụ chịu gấp hơn bốn lần phân phối.`)
    if (cach.duocChon15) {
        ghiChu.push('Doanh thu năm từ trên 1 tỷ tới 3 tỷ: hộ được chọn tính TNCN 15% trên thu nhập (doanh thu − chi phí) thay cho tỷ lệ trên doanh thu — có lợi khi biên lãi thấp, nhưng phải giữ đủ chứng từ chi phí.')
    }
    if (cach.bac === 'thu-nhap') {
        ghiChu.push('TNCN trên thu nhập dùng giá vốn HIỆN TẠI của hàng và các phiếu chi đã duyệt trong phần mềm (bỏ phiếu chờ duyệt, phiếu huỷ, phiếu trả nợ nhà cung cấp). Chi phí không có hoá đơn, chứng từ hợp lệ sẽ bị loại khi quyết toán.')
    }
    ghiChu.push('Đây là ước tính để chuẩn bị, không phải số quyết toán. Cơ quan thuế có thể áp tỷ lệ khác nếu hộ kinh doanh nhiều ngành nghề.')

    return {
        ky: { tuNgay: ngayVN(ky.tu), denNgay: ngayVN(ky.den), soNgay },
        doanhThu: {
            trongKy: lam(doanhThuKy),
            quyNam: lam(quyNam),
            daQuyNam,
            ghiChu: daQuyNam
                ? `Đã quy từ ${tien(doanhThuKy)} của ${soNgay} ngày ra mức cả năm`
                : 'Kỳ đủ dài nên dùng thẳng doanh thu thực tế',
        },
        nganh: { ma: maNganh, ten: nganh.ten, tyLeGtgt: nganh.gtgt, tyLeTncn: nganh.tncn },
        chiuThue: {
            nguong,
            vuotNguong: vuot,
            lyDo: !docDuocDoanhThu
                ? 'Không đọc được doanh thu nên chưa kết luận được có vượt ngưỡng hay không'
                : vuot
                    ? `Doanh thu quy năm ${tien(quyNam)} vượt ngưỡng ${tien(nguong)}/năm`
                    : `Doanh thu quy năm ${tien(quyNam)} chưa vượt ngưỡng ${tien(nguong)}/năm`,
            canCu: canCuNguong,
        },
        cachTinhTncn: {
            bac: cach.bac,
            moTa: cach.moTa,
            canCu: cach.canCu,
            chiPhiQuyNam: chiPhiQuyNam === null ? null : lam(chiPhiQuyNam),
            thuNhapQuyNam: thuNhapQuyNam === null ? null : lam(thuNhapQuyNam),
        },
        phaiNop: {
            gtgt: lam(gtgt),
            tncn: tncn === null ? null : lam(tncn),
            monBai,
            tongNam: lam(tongNam),
            binhQuanThang: lam(tongNam / 12),
        },
        sanKhauTru,
        soVoiKhoan: {
            coSoSanh,
            khoanMoiThang: coSoSanh ? lam(khoanThang!) : null,
            khoanMoiNam: coSoSanh ? lam(khoanNam!) : null,
            chenhMoiNam: coSoSanh ? lam(chenh!) : null,
            nhanXet,
        },
        hoaDon: {
            batBuocMayTinhTien: batBuocMTT,
            lyDo: batBuocMTT
                ? `Doanh thu quy năm ${tien(quyNam)} đạt mốc 1 tỷ — bắt buộc theo NĐ 70/2025`
                : `Doanh thu quy năm ${tien(quyNam)} chưa tới mốc 1 tỷ, chưa bắt buộc máy tính tiền kết nối cơ quan thuế`,
        },
        viecPhaiLam,
        ghiChu,
        thieu,
    }
}
