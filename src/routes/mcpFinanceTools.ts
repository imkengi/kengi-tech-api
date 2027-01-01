// ═══════════════════════════════════════════════════════════════════════════════
//  MCP TOOLS — TÀI CHÍNH & MUA HÀNG
//  Những câu chủ shop hỏi hằng ngày mà bộ tool cũ chưa trả lời được:
//  lãi bao nhiêu, chi hết bao nhiêu, còn nợ nhà cung cấp nào, kho nào còn hàng.
// ═══════════════════════════════════════════════════════════════════════════════

import { Tool, ToolCtx, ToolError, canhBaoCat, canhBaoMau } from '../lib/mcpTypes'
import { conLaiPhieu, congNoHienThi, ganNoThat, noCuaPhieu } from '../lib/congNoNcc'
import { tinhHanTraTheoQuyTac, quyTacTuSupplier, nhanQuyTac, mucHanTra } from '../lib/dieuKhoanThanhToan'
import { kiemTraThue, type KhoangKy } from '../lib/taxAudit'
import { DIEU_KIEN_CHI_PHI_HIEU_LUC } from '../lib/luatThueHKD'
import { truyVetChungTu } from '../lib/auditPack'
import { moPhongThanhTra } from '../lib/auditDrill'
import { moPhongAnDinh } from '../lib/taxAssessment'
import { doiChieuBaChieu } from '../lib/revenueReconcile'
import { tinhChuyenDoiHKD } from '../lib/hkdTransition'
import { congHangTra, PHIEU_CO_DOANH_THU, SQL_PHIEU_CO_DOANH_THU } from '../lib/doanhThuThue'
import { hangTraTrongKy } from '../lib/hangTraTrongKy'
import { lapKeHoachKhacPhuc } from '../lib/remediationPlan'
import { quyetToanTndn, layLaiLoTheoNam, layThueDaTamNop } from '../lib/citAdjustment'
import { docThueSuatTndn } from '../lib/thueSuatTndn'

// ─── Helpers ─────────────────────────────────────────────────────────────────

const num = (v: any, d: number) => (Number.isFinite(Number(v)) ? Number(v) : d)

/**
 * Đọc khoảng ngày. Không truyền → N ngày gần nhất.
 * Ngày hiểu theo GIỜ VN: chuỗi "2026-07-01" là 00:00 giờ VN, không phải UTC —
 * máy chủ chạy UTC nên không quy đổi sẽ lệch 7 tiếng, đơn buổi sáng sớm/tối muộn
 * rơi nhầm ngày.
 */
const VN_OFFSET_MS = 7 * 60 * 60 * 1000
function khoangNgay(from?: string, to?: string, macDinhNgay = 30): { tu: Date; den: Date; moTa: string } {
    let tu: Date, den: Date
    if (from) {
        const t = new Date(`${String(from).slice(0, 10)}T00:00:00+07:00`).getTime()
        if (!Number.isFinite(t)) throw new ToolError(`Ngày bắt đầu "${from}" không đọc được — dùng dạng 2026-07-01`)
        tu = new Date(t)
    } else {
        tu = new Date(Date.now() - macDinhNgay * 86400_000)
    }
    if (to) {
        const t = new Date(`${String(to).slice(0, 10)}T23:59:59+07:00`).getTime()
        if (!Number.isFinite(t)) throw new ToolError(`Ngày kết thúc "${to}" không đọc được — dùng dạng 2026-07-31`)
        den = new Date(t)
    } else {
        den = new Date()
    }
    if (tu > den) throw new ToolError('Ngày bắt đầu phải trước ngày kết thúc')
    const nhan = (d: Date) => new Date(d.getTime() + VN_OFFSET_MS).toISOString().slice(0, 10)
    return { tu, den, moTa: `${nhan(tu)} → ${nhan(den)} (giờ VN)` }
}

/**
 * Dựng kỳ thuế từ tham số tool (year/month/quarter). Mã kỳ phải khớp cách
 * TaxDeclaration.period được lưu, nếu không thì mọi phép đối chiếu tờ khai đều
 * tưởng là "chưa kê khai".
 */
function dungKyThue(a: any): KhoangKy {
    const nay = new Date()
    const year = num(a?.year, nay.getFullYear())
    const month = a?.month ? num(a.month, 0) : 0
    const quarter = a?.quarter ? num(a.quarter, 0) : 0
    const p2 = (n: number) => String(n).padStart(2, '0')

    let from: string, to: string, maKy: string, nhan: string
    if (month >= 1 && month <= 12) {
        const cuoi = new Date(year, month, 0).getDate()
        from = `${year}-${p2(month)}-01`
        to = `${year}-${p2(month)}-${p2(cuoi)}`
        maKy = `${year}-${p2(month)}`
        nhan = `tháng ${month}/${year}`
    } else if (quarter >= 1 && quarter <= 4) {
        const dauThang = (quarter - 1) * 3 + 1
        const cuoiThang = dauThang + 2
        const cuoi = new Date(year, cuoiThang, 0).getDate()
        from = `${year}-${p2(dauThang)}-01`
        to = `${year}-${p2(cuoiThang)}-${p2(cuoi)}`
        maKy = `${year}-Q${quarter}`
        nhan = `quý ${quarter}/${year}`
    } else {
        from = `${year}-01-01`
        to = `${year}-12-31`
        maKy = String(year)
        nhan = `năm ${year}`
    }
    return {
        from, to, maKy, nhan,
        start: new Date(`${from}T00:00:00.000Z`),
        // +7h để lấy trọn ngày cuối theo giờ VN
        end: new Date(new Date(`${to}T23:59:59.999Z`).getTime() + VN_OFFSET_MS),
    }
}

/** Ba tham số kỳ dùng chung cho mọi tool thuế */
const SCHEMA_KY = {
    year: { type: 'number', description: 'Năm cần soát (mặc định năm hiện tại)' },
    month: { type: 'number', description: 'Tháng 1-12; bỏ trống để soát cả năm' },
    quarter: { type: 'number', description: 'Quý 1-4 (dùng thay cho month)' },
} as const

// ─── Tools ───────────────────────────────────────────────────────────────────

export const FINANCE_TOOLS: Tool[] = [
    {
        name: 'profit_report',
        description: 'LỢI NHUẬN theo khoảng ngày: doanh thu, giá vốn hàng bán, lãi gộp, chi phí, lãi ròng. Dùng khi chủ shop hỏi "lãi bao nhiêu", "có lời không". Lưu ý giá vốn là ƯỚC TÍNH theo giá vốn HIỆN TẠI của hàng.',
        inputSchema: {
            type: 'object',
            properties: {
                from: { type: 'string', description: 'Từ ngày, dạng 2026-07-01 (giờ VN). Bỏ trống = 30 ngày gần nhất.' },
                to: { type: 'string', description: 'Đến ngày, dạng 2026-07-31 (giờ VN). Bỏ trống = hôm nay.' },
            },
            additionalProperties: false,
        },
        run: async (a, { prisma }: ToolCtx) => {
            const { tu, den, moTa } = khoangNgay(a?.from, a?.to, 30)

            /* Đơn GHI NỢ ('partial') là đơn bán thật: hàng đã giao, kho đã trừ,
             * doanh thu đã phát sinh — chỉ chưa thu đủ tiền. Bỏ nó ra là báo lãi
             * hụt mà không hề có lỗi nào hiện lên. */
            const donHang = await prisma.transaction.aggregate({
                where: { status: { in: PHIEU_CO_DOANH_THU }, createdAt: { gte: tu, lte: den } },
                _count: true, _sum: { total: true, discount: true },
            })
            // Hàng khách trả trừ ở ngày trả, giá vốn trừ ở ngày hàng vào lại kho (lib/hangTraTrongKy) — như Báo Cáo Tài Chính
            const khachTra = congHangTra(await hangTraTrongKy(prisma, tu, den), tu, den)

            // Giá vốn phải tính THEO TỪNG DÒNG, không gộp trước rồi mới nhân:
            // baseQuantity mặc định 0 ở bản ghi cũ, nên SUM(baseQuantity) của một
            // mặt hàng vừa có dòng cũ vừa có dòng mới ra một tổng LAI khác 0 —
            // nhánh dự phòng "|| quantity" không bao giờ chạy và giá vốn hụt nhiều
            // lần (đo thực tế: biên lãi vọt lên 72% trong khi hàng thật chỉ 13-24%).
            // COALESCE(NULLIF(baseQuantity,0), quantity) xử lý đúng từng dòng và
            // vẫn tính đúng hàng bán theo vỉ/lốc (baseQuantity = số đơn vị gốc).
            const cogsRows: any[] = await prisma.$queryRawUnsafe(
                `SELECT
                     COALESCE(SUM(COALESCE(NULLIF(ti."baseQuantity", 0), ti.quantity) * p."costPrice"), 0)::float AS cogs,
                     COALESCE(SUM(CASE WHEN COALESCE(p."costPrice", 0) = 0 THEN ti."lineTotal" ELSE 0 END), 0)::float AS doanhthu_thieu_gv,
                     COUNT(DISTINCT CASE WHEN COALESCE(p."costPrice", 0) = 0 THEN ti."productId" END)::int AS so_mathang_thieu_gv
                 FROM "TransactionItem" ti
                 JOIN "Transaction" t ON t.id = ti."transactionId"
                 JOIN "Product" p ON p.id = ti."productId"
                 WHERE t.status IN ${SQL_PHIEU_CO_DOANH_THU} AND t."createdAt" >= $1 AND t."createdAt" <= $2`,
                tu, den,
            )
            const giaVon = (Number(cogsRows?.[0]?.cogs) || 0) - khachTra.giaVon
            const soMatHangThieuGiaVon = Number(cogsRows?.[0]?.so_mathang_thieu_gv) || 0
            const doanhThuThieuGiaVon = Number(cogsRows?.[0]?.doanhthu_thieu_gv) || 0

            const thieu: string[] = soMatHangThieuGiaVon
                ? (await prisma.$queryRawUnsafe(
                    `SELECT DISTINCT p.name
                     FROM "TransactionItem" ti
                     JOIN "Transaction" t ON t.id = ti."transactionId"
                     JOIN "Product" p ON p.id = ti."productId"
                     WHERE t.status IN ('completed','partial') AND t."createdAt" >= $1 AND t."createdAt" <= $2
                       AND COALESCE(p."costPrice", 0) = 0
                     LIMIT 10`,
                    tu, den,
                ) as any[]).map(r => r.name)
                : []

            // Trả nợ NCC không phải chi phí: tiền hàng đã nằm trong giá vốn, trừ thêm là lãi ròng tụt oan
            const chiPhi = await prisma.expense.aggregate({
                where: { ...DIEU_KIEN_CHI_PHI_HIEU_LUC, date: { gte: tu, lte: den } },
                _sum: { amount: true }, _count: true,
            })

            const doanhThu = (Number(donHang._sum.total) || 0) - khachTra.tien
            const tongChiPhi = Number(chiPhi._sum.amount) || 0
            const laiGop = doanhThu - giaVon
            const laiRong = laiGop - tongChiPhi

            return {
                khoang: moTa,
                doanhThu,
                ...(khachTra.tien ? { hangKhachTra: Math.round(khachTra.tien) } : {}),
                soDonHang: donHang._count,
                giaVonUocTinh: Math.round(giaVon),
                laiGop: Math.round(laiGop),
                bienLaiGopPhanTram: doanhThu ? Number(((laiGop / doanhThu) * 100).toFixed(1)) : 0,
                chiPhi: tongChiPhi,
                soKhoanChi: chiPhi._count,
                laiRong: Math.round(laiRong),
                luuY: 'Giá vốn tính theo giá vốn HIỆN TẠI của hàng, không phải giá vốn lúc bán — nếu giá nhập vừa thay đổi thì con số này lệch.',
                canhBaoThieuGiaVon: soMatHangThieuGiaVon
                    ? {
                        soMatHang: soMatHangThieuGiaVon,
                        doanhThuChuaTinhGiaVon: Math.round(doanhThuThieuGiaVon),
                        viDu: thieu,
                        ghiChu: 'Các mặt hàng này CHƯA có giá vốn nên bị loại khỏi phép tính (không tính bằng 0) → lãi thực tế THẤP HƠN số trên. Cập nhật giá vốn để báo cáo đúng.',
                    }
                    : null,
                /* ── CHỨNG TỪ NẰM SAI KỲ ────────────────────────────────────
                 * Báo cáo này cắt kỳ theo NGÀY GHI SỔ. Cửa hàng nhập lịch sử từ
                 * phần mềm cũ có nhiều tháng bán hàng mang cùng một khoảng ngày
                 * ghi sổ vài tuần, nên "lãi tháng 7" có thể gộp cả 5 tháng. Đo
                 * thật trên KENGISTORE: tháng 7 trả 5.008.923.223 ₫ doanh thu
                 * trong khi bán thật tháng đó là 975.813.049 ₫.
                 *
                 * CỐ Ý không đổi cách cắt kỳ ở đây — đổi là thay đổi mọi con số
                 * lịch sử người dùng đã nhìn, việc đó phải do họ quyết. Nhưng
                 * con số cũng KHÔNG được đi ra trần trụi: trợ lý AI đọc tool này
                 * nhiều nhất, và một con số không kèm cảnh báo sẽ được trình bày
                 * như sự thật đã chắc. */
                canhBaoLechKy: await (async () => {
                    try {
                        const r: any[] = await prisma.$queryRawUnsafe(
                            `SELECT COUNT(*)::int AS so, COALESCE(SUM(total), 0)::float8 AS tien
                               FROM "Transaction"
                              WHERE status IN ('completed','partial')
                                AND "transactionDate" IS NOT NULL
                                AND "createdAt" >= $1 AND "createdAt" <= $2
                                AND to_char("createdAt" + interval '7 hours', 'YYYY-MM')
                                 <> to_char("transactionDate" + interval '7 hours', 'YYYY-MM')`,
                            tu, den)
                        const so = Number(r?.[0]?.so) || 0
                        if (so === 0) return null
                        const tien = Math.round(Number(r?.[0]?.tien) || 0)
                        return {
                            soDon: so,
                            doanhThuNamSaiKy: tien,
                            ghiChu: `${so.toLocaleString('vi-VN')} đơn trong kỳ này có NGÀY BÁN ở tháng khác với tháng ghi sổ (tổng ${tien.toLocaleString('vi-VN')} ₫) — thường gặp khi nhập lịch sử từ phần mềm cũ. Báo cáo cắt kỳ theo ngày ghi sổ, nên doanh thu và lãi ở trên KHÔNG phải của riêng kỳ này. Gọi data_health_check để xem lệch bao nhiêu theo từng tháng trước khi kết luận.`,
                        }
                    } catch { return null }
                })(),
            }
        },
    },
    {
        name: 'expense_report',
        description: 'CHI PHÍ theo khoảng ngày, tách theo nhóm chi và liệt kê khoản lớn nhất. Dùng khi hỏi "tháng này chi hết bao nhiêu", "tiền đi đâu".',
        inputSchema: {
            type: 'object',
            properties: {
                from: { type: 'string', description: 'Từ ngày 2026-07-01 (giờ VN). Bỏ trống = 30 ngày gần nhất.' },
                to: { type: 'string', description: 'Đến ngày 2026-07-31 (giờ VN).' },
            },
            additionalProperties: false,
        },
        run: async (a, { prisma }: ToolCtx) => {
            const { tu, den, moTa } = khoangNgay(a?.from, a?.to, 30)
            const dk = { status: 'active', date: { gte: tu, lte: den } }

            const theoNhom = await prisma.expense.groupBy({
                by: ['category'], where: dk, _sum: { amount: true }, _count: true,
            })
            const tong = theoNhom.reduce((s: number, g: any) => s + (Number(g._sum.amount) || 0), 0)
            const lonNhat = await prisma.expense.findMany({
                where: dk, orderBy: { amount: 'desc' }, take: 10,
                select: { description: true, amount: true, category: true, date: true },
            })

            return {
                khoang: moTa,
                tongChi: Math.round(tong),
                theoNhom: theoNhom
                    .map((g: any) => ({
                        nhom: g.category || 'Chưa phân loại',
                        soTien: Math.round(Number(g._sum.amount) || 0),
                        soKhoan: g._count,
                        tyTrongPhanTram: tong ? Number((((Number(g._sum.amount) || 0) / tong) * 100).toFixed(1)) : 0,
                    }))
                    .sort((x: any, y: any) => y.soTien - x.soTien),
                khoanChiLonNhat: lonNhat.map((e: any) => ({
                    noiDung: e.description, soTien: Math.round(e.amount), nhom: e.category, ngay: e.date,
                })),
            }
        },
    },
    {
        name: 'supplier_debt',
        description: 'CÔNG NỢ PHẢI TRẢ NHÀ CUNG CẤP theo SỔ (số dư đầu kỳ + phiếu chưa trả — đúng số danh sách NCC) và theo PHIẾU; hạn trả suy từ điều khoản NCC; phiếu quá hạn / sắp đến hạn. Dùng khi hỏi "còn nợ ai", "tới hạn trả tiền chưa".',
        inputSchema: {
            type: 'object',
            properties: {
                only_overdue: { type: 'boolean', description: 'Chỉ lấy phiếu ĐÃ QUÁ HẠN trả (mặc định false)' },
                limit: { type: 'number', description: 'Số phiếu tối đa (mặc định 20, tối đa 100)' },
            },
            additionalProperties: false,
        },
        run: async (a, { prisma }: ToolCtx) => {
            /* CÙNG LUẬT với trang Hạn Thanh Toán (/import-receipts/payment-due) và danh sách NCC (18/08/2026):
             *  - Phiếu còn nợ = status 'completed' (đã nhận hàng) và paymentStatus partial/unpaid; phiếu cũ
             *    mặc định 'paid' không tính (nợ ảo). Bản cũ lấy ≠ cancelled nên gồm cả phiếu NHÁP.
             *  - Hạn trả: phiếu tự ghi, không thì SUY SỐNG từ điều khoản NCC theo ngày chứng từ (hanSuy) —
             *    bản cũ chỉ đọc dueDate trên phiếu nên 10 phiếu Sunhouse-TBNB quá hạn 7–97 ngày (HUTI) vô hình.
             *  - Tổng nợ theo SỔ = Σ_NCC (payable số dư đầu kỳ + Σ phiếu chưa trả), kẹp ≥ 0 (lib/congNoNcc.ts)
             *    — chính là số cột Công nợ ở danh sách NCC và = KiotViet ở HUTI (20,15 tỷ); Σ phiếu chỉ là
             *    "theo phiếu" (20,46 tỷ), phần lệch = đã trả chưa gắn phiếu / phiếu không gắn NCC.
             * Đừng để AI nói một số khác màn hình chủ shop đang xem. */
            const homNay = new Date()
            const TRAN_PHIEU_MCP = 2000
            // Tuần tự (pool prod = 1, quy ước dự án)
            const phieuAll = await prisma.importReceipt.findMany({
                where: { paymentStatus: { in: ['partial', 'unpaid'] }, status: 'completed' } as any,
                orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }],
                select: {
                    id: true, code: true, supplierId: true, supplierName: true, totalCost: true, paidAmount: true,
                    paymentStatus: true, dueDate: true, paymentTerm: true, createdAt: true, transactionDate: true,
                } as any,
                take: TRAN_PHIEU_MCP,
            })
            /* Chạm trần ⇒ mọi tổng dưới đây THIẾU. AI đọc kết quả này rồi nói lại cho chủ shop, nên
             * phải kèm câu cảnh báo ngay trong dữ liệu — im lặng là để AI khẳng định số sai. */
            const biCatPhieu = (phieuAll as any[]).length >= TRAN_PHIEU_MCP
            /* NỢ THẬT TỪNG PHIẾU (12/12/2026, chủ shop: «trả tiền ncc đâu nhất thiết phải theo phiếu đâu»): khoản trả
             * chung không gắn phiếu phủ phiếu cũ trước — cùng luật trang Hạn Thanh Toán (lib/congNoNcc). Quá hạn / sắp
             * đến / danh sách dùng nợ THẬT; công thức sổ (payable + Σ phiếu) vẫn cộng số TRÊN phiếu. */
            await ganNoThat(prisma, phieuAll as any[])
            const nccAll = await prisma.supplier.findMany({ select: { id: true, code: true, name: true, payable: true, paymentTerms: true, paymentTermType: true, paymentTermDays: true, paymentTermDom: true, paymentTermMonthOffset: true } as any })
            const nccTheoId = new Map<string, any>((nccAll as any[]).map(n => [n.id, n]))
            const dong = (phieuAll as any[]).map(p => {
                const ncc = p.supplierId ? nccTheoId.get(p.supplierId) : null
                const conLaiTrenPhieu = conLaiPhieu(p)
                const conLai = Math.min(conLaiTrenPhieu, noCuaPhieu(p))
                const han = tinhHanTraTheoQuyTac(p.transactionDate || p.createdAt, p.dueDate, quyTacTuSupplier(ncc))
                const hanSuy = !p.dueDate && !!han
                const muc = mucHanTra(han, homNay, 7)
                const treNgay = han ? Math.floor((homNay.getTime() - han.getTime()) / 86400_000) : null
                return { p, ncc, conLai, conLaiTrenPhieu, han, hanSuy, muc, treNgay }
            }).filter(x => x.conLaiTrenPhieu > 0)
            const conNoThat = dong.filter(x => x.conLai > 0)   // phiếu đã trả chung trọn ⇒ không còn là khoản phải trả
            const chon = (a?.only_overdue ? conNoThat.filter(x => x.muc === 'qua-han') : conNoThat)
                .sort((x, y) => (x.han ? x.han.getTime() : Infinity) - (y.han ? y.han.getTime() : Infinity))
                .slice(0, Math.min(num(a?.limit, 20), 100))
            // Công nợ theo sổ từng NCC (như danh sách NCC)
            const phieuTheoNcc = new Map<string, number>()
            for (const x of dong) if (x.p.supplierId) phieuTheoNcc.set(x.p.supplierId, (phieuTheoNcc.get(x.p.supplierId) || 0) + x.conLaiTrenPhieu)
            const theoNcc = (nccAll as any[]).map(n => {
                const phieu = phieuTheoNcc.get(n.id) || 0
                const soDu = Math.round(Number(n.payable) || 0)
                return { nhaCungCap: n.name, ma: n.code, congNoTheoSo: congNoHienThi(soDu, phieu), soDuDauKy: soDu, phieuChuaTra: Math.round(phieu),
                    daTraChuaGanPhieu: soDu < 0 ? -soDu : 0, dieuKhoan: n.paymentTerms || nhanQuyTac(quyTacTuSupplier(n)) || null }
            }).filter(x => x.congNoTheoSo > 0 || x.phieuChuaTra > 0).sort((x, y) => y.congNoTheoSo - x.congNoTheoSo)
            const tongTheoPhieu = dong.reduce((s, x) => s + x.conLaiTrenPhieu, 0)
            const quaHan = conNoThat.filter(x => x.muc === 'qua-han')
            const sapDen = conNoThat.filter(x => x.muc === 'sap-den')
            const daTraChung = dong.filter(x => x.conLai < x.conLaiTrenPhieu)
            return {
                ...(biCatPhieu ? { canhBaoCat: `CHƯA ĐỦ: chỉ đọc ${TRAN_PHIEU_MCP} phiếu còn nợ sớm hạn nhất, mọi tổng dưới đây THẤP HƠN thực tế — không được nói đây là con số cuối cùng.` } : {}),
                tongCongNoTheoSo: theoNcc.reduce((s, x) => s + x.congNoTheoSo, 0),
                soNccConNo: theoNcc.filter(x => x.congNoTheoSo > 0).length,
                tongConNoTheoPhieu: Math.round(tongTheoPhieu),
                tongConNoThatTheoPhieu: Math.round(conNoThat.reduce((s, x) => s + x.conLai, 0)),
                soPhieuConNo: conNoThat.length,
                soPhieuDaTraChung: daTraChung.length,
                tienDaTraChungTrenPhieu: Math.round(daTraChung.reduce((s, x) => s + x.conLaiTrenPhieu - x.conLai, 0)),
                conNoQuaHan: Math.round(quaHan.reduce((s, x) => s + x.conLai, 0)),
                soPhieuQuaHan: quaHan.length,
                conNoSapDenHan7Ngay: Math.round(sapDen.reduce((s, x) => s + x.conLai, 0)),
                soPhieuSapDenHan: sapDen.length,
                soPhieuChuaCoHan: conNoThat.filter(x => x.muc === 'khong-han').length,
                /* Cắt danh sách thì phải KHAI, cùng lối với `canhBaoCat` ở trên. Tổng và số đếm
                 * phía trên tính trên TOÀN BỘ `theoNcc` nên vẫn đúng — nhưng trợ lý AI nhìn thấy 30
                 * dòng rất dễ nói "đây là các NCC anh đang nợ". (21/08/2026) */
                ...(theoNcc.length > 30 ? { canhBaoCatNcc: `Danh sách dưới đây chỉ có 30/${theoNcc.length} nhà cung cấp (nợ lớn nhất trước). Tổng và số đếm ở trên là ĐỦ; riêng danh sách thì KHÔNG — đừng nói đây là toàn bộ NCC.` } : {}),
                theoNhaCungCap: theoNcc.slice(0, 30),
                danhSach: chon.map(({ p, conLai, han, hanSuy, muc, treNgay }) => ({
                    maPhieu: p.code,
                    nhaCungCap: p.supplierName || 'Không rõ (phiếu không gắn NCC)',
                    tongTien: Math.round(Number(p.totalCost) || 0),
                    daTra: Math.round(Number(p.paidAmount) || 0),
                    conNo: Math.round(conLai),
                    ...(Math.round(conLai) < Math.round(conLaiPhieu(p)) ? { conNoTrenPhieu: Math.round(conLaiPhieu(p)), ghiChuTraChung: 'phần chênh đã được trả chung theo NCC (khoản trả không gắn phiếu)' } : {}),
                    hanTra: han, hanSuyTuDieuKhoan: hanSuy,
                    dieuKhoan: p.paymentTerm || null,
                    muc,
                    tinhTrang: han === null ? 'chưa thoả thuận hạn' : treNgay! > 0 ? `QUÁ HẠN ${treNgay} ngày` : treNgay === 0 ? 'đến hạn hôm nay' : `còn ${-treNgay!} ngày`,
                    ngayNhap: p.transactionDate || p.createdAt,
                })),
                ghiChu: 'tongCongNoTheoSo = số cột Công nợ ở danh sách NCC (số dư sổ + phiếu chưa trả), là con số để trả lời "đang nợ ai bao nhiêu". tongConNoTheoPhieu chỉ cộng số TRÊN phiếu; lệch với sổ = đã trả chưa gắn phiếu hoặc phiếu không gắn NCC. Trả NCC là trả vào nợ chung: khoản trả không gắn phiếu phủ phiếu CŨ trước, nên conNo / quá hạn / sắp đến là nợ THẬT (tongConNoThatTheoPhieu); phiếu đã trả chung trọn không có trong danh sách (soPhieuDaTraChung). Hạn không ghi trên phiếu được suy từ điều khoản NCC (hanSuyTuDieuKhoan=true). Phiếu nhập cũ mặc định ĐÃ TRẢ ĐỦ nên không xuất hiện.',
            }
        },
    },
    {
        name: 'list_import_receipts',
        description: 'Phiếu NHẬP HÀNG gần đây: mã phiếu, nhà cung cấp, tổng tiền, đã trả, có hoá đơn VAT không. Dùng khi hỏi "tuần này nhập gì", "nhập bao nhiêu tiền hàng".',
        inputSchema: {
            type: 'object',
            properties: {
                from: { type: 'string', description: 'Từ ngày 2026-07-01 (giờ VN). Bỏ trống = 30 ngày gần nhất.' },
                to: { type: 'string', description: 'Đến ngày (giờ VN)' },
                limit: { type: 'number', description: 'Số phiếu (mặc định 20, tối đa 100)' },
            },
            additionalProperties: false,
        },
        run: async (a, { prisma }: ToolCtx) => {
            const { tu, den, moTa } = khoangNgay(a?.from, a?.to, 30)
            const dk = { status: { not: 'cancelled' }, createdAt: { gte: tu, lte: den } }
            const [phieu, tong] = await Promise.all([
                prisma.importReceipt.findMany({
                    where: dk, orderBy: { createdAt: 'desc' }, take: Math.min(num(a?.limit, 20), 100),
                    select: {
                        code: true, supplierName: true, totalCost: true, totalItems: true,
                        paidAmount: true, paymentStatus: true, hasVatInvoice: true, createdAt: true, userName: true,
                    },
                }),
                prisma.importReceipt.aggregate({ where: dk, _sum: { totalCost: true }, _count: true }),
            ])
            return {
                ...canhBaoMau(phieu.length, Math.min(num(a?.limit, 20), 100), 'phiếu nhập'),
                khoang: moTa,
                soPhieu: tong._count,
                tongTienNhap: Math.round(Number(tong._sum.totalCost) || 0),
                danhSach: phieu.map((p: any) => ({
                    maPhieu: p.code,
                    nhaCungCap: p.supplierName || 'Không rõ',
                    tongTien: Math.round(Number(p.totalCost) || 0),
                    soMatHang: p.totalItems,
                    daTra: Math.round(Number(p.paidAmount) || 0),
                    thanhToan: p.paymentStatus === 'paid' ? 'đã trả đủ' : p.paymentStatus === 'partial' ? 'trả một phần' : 'chưa trả',
                    coHoaDonVAT: p.hasVatInvoice,
                    nguoiNhap: p.userName,
                    ngay: p.createdAt,
                })),
            }
        },
    },
    {
        name: 'stock_health_check',
        description: 'KIỂM TRA SỨC KHOẺ DỮ LIỆU KHO: hàng bị tồn ÂM, lệch giữa tồn tổng và tồn kho chính, kho bị trùng/thiếu. Gọi khi báo cáo tồn kho ra số vô lý (âm, lệch) hoặc để soát định kỳ. Chỉ ĐỌC, không sửa gì.',
        inputSchema: {
            type: 'object',
            properties: {
                limit: { type: 'number', description: 'Số mặt hàng liệt kê mỗi mục (mặc định 10, tối đa 50)' },
            },
            additionalProperties: false,
        },
        run: async (a, { prisma }: ToolCtx) => {
            const lim = Math.min(num(a?.limit, 10), 50)

            // 1. Hàng tồn ÂM — bán quá số đã nhập, hoặc trừ kho hai lần
            const amRows: any[] = await prisma.$queryRawUnsafe(
                `SELECT COUNT(*)::int AS so_mat_hang, COALESCE(SUM(stock),0)::float AS tong_am,
                        COALESCE(SUM(stock * "costPrice"),0)::float AS gia_tri_am
                 FROM "Product" WHERE stock < 0`,
            )
            const amChiTiet: any[] = await prisma.$queryRawUnsafe(
                `SELECT sku, name, stock, "costPrice" FROM "Product" WHERE stock < 0 ORDER BY stock ASC LIMIT ${lim}`,
            )

            // 2. Bất biến: tồn ở (các) kho CHÍNH phải BẰNG Product.stock.
            //    Lệch = POS kiểm tồn theo kho chính sẽ bán khống hoặc chặn nhầm.
            //    PHẢI gộp SUM qua MỌI kho main rồi mới so — join thẳng vào từng kho
            //    sẽ sinh 1 dòng/kho, và khi store có 2 kho chính (trường hợp đang
            //    gặp) thì dòng của kho rỗng luôn "lệch" → thổi phồng con số.
            const lechRows: any[] = await prisma.$queryRawUnsafe(
                `WITH ton_main AS (
                     SELECT p.id, p.sku, p.name, p.stock,
                            -- ::float BẮT BUỘC: SUM(int) của Postgres ra bigint,
                            -- Prisma trả về BigInt và JSON.stringify ném lỗi
                            -- "Do not know how to serialize a BigInt" → tool chết
                            -- ĐÚNG Ở STORE ĐANG CÓ LỆCH (store lệch 0 không lộ ra).
                            COALESCE(SUM(ws.quantity), 0)::float AS ton_kho
                     FROM "Product" p
                     LEFT JOIN "WarehouseStock" ws ON ws."productId" = p.id
                          AND ws."warehouseId" IN (SELECT id FROM "Warehouse" WHERE type = 'main' AND "isActive" = true)
                     WHERE p."productType" = 'goods'
                     GROUP BY p.id, p.sku, p.name, p.stock
                 )
                 SELECT COUNT(*)::int AS so_lech, COALESCE(SUM(ABS(stock - ton_kho)),0)::float AS tong_lech
                 FROM ton_main WHERE stock <> ton_kho`,
            )
            const lechChiTiet: any[] = await prisma.$queryRawUnsafe(
                `WITH ton_main AS (
                     SELECT p.id, p.sku, p.name, p.stock,
                            -- ::float BẮT BUỘC: SUM(int) của Postgres ra bigint,
                            -- Prisma trả về BigInt và JSON.stringify ném lỗi
                            -- "Do not know how to serialize a BigInt" → tool chết
                            -- ĐÚNG Ở STORE ĐANG CÓ LỆCH (store lệch 0 không lộ ra).
                            COALESCE(SUM(ws.quantity), 0)::float AS ton_kho
                     FROM "Product" p
                     LEFT JOIN "WarehouseStock" ws ON ws."productId" = p.id
                          AND ws."warehouseId" IN (SELECT id FROM "Warehouse" WHERE type = 'main' AND "isActive" = true)
                     WHERE p."productType" = 'goods'
                     GROUP BY p.id, p.sku, p.name, p.stock
                 )
                 SELECT sku, name, stock AS ton_tong, ton_kho AS ton_kho_chinh
                 FROM ton_main WHERE stock <> ton_kho
                 ORDER BY ABS(stock - ton_kho) DESC LIMIT ${lim}`,
            )

            // 3. Kho trùng: nhiều kho chính cùng đánh dấu mặc định → resolver kho
            //    có thể trỏ nhầm, hàng nhập vào một kho mà POS đọc kho kia.
            const khoChinh: any[] = await prisma.$queryRawUnsafe(
                `SELECT w.id, w.code, w.name, w."branchId", w."isDefault",
                        COUNT(ws.id)::int AS so_ma_hang,
                        COALESCE(SUM(ws.quantity),0)::float AS tong_sl
                 FROM "Warehouse" w
                 LEFT JOIN "WarehouseStock" ws ON ws."warehouseId" = w.id
                 WHERE w.type = 'main' AND w."isActive" = true
                 GROUP BY w.id, w.code, w.name, w."branchId", w."isDefault"
                 ORDER BY so_ma_hang DESC`,
            )
            // Trùng = NHIỀU kho mặc định TRONG CÙNG MỘT chi nhánh, hoặc kho mặc định
            // mồ côi (branchId=null) tồn tại song song với kho của chi nhánh.
            // KHÔNG phải cứ >1 kho mặc định là sai: store nhiều chi nhánh thì mỗi
            // chi nhánh một kho main mặc định là ĐÚNG (resolver tra theo branchId).
            const macDinh = khoChinh.filter(k => k.isDefault)
            const theoChiNhanh = new Map<string, number>()
            for (const k of macDinh) {
                const key = k.branchId || '(không gắn chi nhánh)'
                theoChiNhanh.set(key, (theoChiNhanh.get(key) || 0) + 1)
            }
            const chiNhanhTrung = [...theoChiNhanh.entries()].filter(([, n]) => n > 1)
            const coMoCoi = macDinh.some(k => !k.branchId)

            const vanDe: string[] = []
            if (Number(amRows[0]?.so_mat_hang) > 0) {
                vanDe.push(`${amRows[0].so_mat_hang} mặt hàng đang TỒN ÂM (tổng ${amRows[0].tong_am}) — bán nhiều hơn số đã nhập vào hệ thống, hoặc bị trừ kho hai lần.`)
            }
            if (Number(lechRows[0]?.so_lech) > 0) {
                vanDe.push(`${lechRows[0].so_lech} mặt hàng LỆCH giữa tồn tổng và tồn kho chính — POS kiểm tồn theo kho chính nên sẽ bán khống hoặc chặn bán nhầm.`)
            }
            if (chiNhanhTrung.length) {
                vanDe.push(`${chiNhanhTrung.length} chi nhánh có NHIỀU HƠN MỘT kho chính mặc định (${chiNhanhTrung.map(([b, n]) => `${b}: ${n} kho`).join(', ')}) — hàng nhập vào một kho nhưng POS/đẩy tồn có thể đọc kho kia.`)
            }
            if (coMoCoi) {
                vanDe.push('Có kho chính mặc định KHÔNG gắn chi nhánh (kho mồ côi từ lúc tạo store) — dọn bằng POST /api/admin/cleanup-orphan-warehouses.')
            }

            return {
                ketLuan: vanDe.length ? 'CÓ VẤN ĐỀ' : 'Dữ liệu kho bình thường',
                vanDe,
                tonAm: {
                    soMatHang: Number(amRows[0]?.so_mat_hang) || 0,
                    tongSoLuongAm: Number(amRows[0]?.tong_am) || 0,
                    giaTriAmTheoVon: Math.round(Number(amRows[0]?.gia_tri_am) || 0),
                    viDu: amChiTiet.map(p => ({ sku: p.sku, ten: p.name, ton: p.stock })),
                },
                lechKhoChinh: {
                    soMatHang: Number(lechRows[0]?.so_lech) || 0,
                    tongDoLech: Number(lechRows[0]?.tong_lech) || 0,
                    viDu: lechChiTiet.map(p => ({ sku: p.sku, ten: p.name, tonTong: p.ton_tong, tonKhoChinh: p.ton_kho_chinh })),
                },
                khoChinh: khoChinh.map(k => ({
                    ma: k.code, ten: k.name, chiNhanh: k.branchId, macDinh: k.isDefault,
                    soMaHang: k.so_ma_hang, tongSoLuong: k.tong_sl,
                })),
                canhBao: 'KHÔNG chạy /api/inventory/reindex để chữa: thẻ kho ở hệ này không đáng tin (import "Tồn đầu kỳ" ghi trùng, POS bán không ghi thẻ kho) — reindex sẽ thổi hoặc xoá sạch tồn. Phải rà nguyên nhân trước.',
            }
        },
    },
    {
        name: 'trace_negative_stock',
        description: 'TRUY NGUYÊN vì sao một mặt hàng bị tồn ÂM: đối chiếu số đã BÁN, số đã NHẬP (phiếu nhập) và thẻ kho, để biết là CHƯA NHẬP hàng vào hệ thống hay bị TRỪ KHO HAI LẦN. Dùng khi stock_health_check báo tồn âm.',
        inputSchema: {
            type: 'object',
            properties: {
                limit: { type: 'number', description: 'Số mặt hàng âm nặng nhất cần soi (mặc định 10, tối đa 30)' },
                sku: { type: 'string', description: 'Soi đúng một mã cụ thể thay vì lấy các mã âm nặng nhất' },
            },
            additionalProperties: false,
        },
        run: async (a, { prisma }: ToolCtx) => {
            const lim = Math.min(num(a?.limit, 10), 30)
            const sku = String(a?.sku || '').trim()

            const dong: any[] = await prisma.$queryRawUnsafe(
                `WITH mh AS (
                     SELECT id, sku, name, stock, "costPrice"
                     FROM "Product"
                     ${sku ? `WHERE sku = $1` : `WHERE stock < 0 ORDER BY stock ASC LIMIT ${lim}`}
                 )
                 SELECT mh.sku, mh.name, mh.stock,
                        -- Đã bán: theo ĐƠN VỊ GỐC (baseQuantity), fallback quantity
                        COALESCE((SELECT SUM(COALESCE(NULLIF(ti."baseQuantity",0), ti.quantity))
                                  FROM "TransactionItem" ti
                                  JOIN "Transaction" t ON t.id = ti."transactionId"
                                  WHERE ti."productId" = mh.id AND t.status IN ('completed','partial')), 0)::float AS da_ban,
                        -- Đã nhập qua PHIẾU NHẬP (trừ phần đã trả lại NCC)
                        COALESCE((SELECT SUM(ri.quantity - ri."returnedQuantity")
                                  FROM "ImportReceiptItem" ri
                                  JOIN "ImportReceipt" r ON r.id = ri."receiptId"
                                  WHERE ri."productId" = mh.id AND r.status <> 'cancelled'), 0)::float AS da_nhap_phieu,
                        -- Tổng phát sinh trên THẺ KHO (gồm cả nhập liệu hàng loạt,
                        -- điều chỉnh, tồn đầu kỳ...) — nguồn rộng hơn phiếu nhập
                        COALESCE((SELECT SUM(it.quantity) FROM "InventoryTransaction" it
                                  WHERE it."productId" = mh.id), 0)::float AS the_kho_tong,
                        COALESCE((SELECT COUNT(*) FROM "InventoryTransaction" it
                                  WHERE it."productId" = mh.id), 0)::int AS the_kho_so_dong
                 FROM mh ORDER BY mh.stock ASC`,
                ...(sku ? [sku] : []),
            )
            if (!dong.length) throw new ToolError(sku ? `Không tìm thấy mã "${sku}"` : 'Không có mặt hàng nào tồn âm')

            const ket = dong.map(r => {
                const daBan = Number(r.da_ban) || 0
                const daNhap = Number(r.da_nhap_phieu) || 0
                const ton = Number(r.stock) || 0
                // Nếu CHỈ có bán và nhập qua phiếu thì tồn phải = nhập − bán.
                // Lệch so với con số đó = phần hàng vào/ra bằng đường khác
                // (nhập liệu hàng loạt, điều chỉnh tồn, trả hàng...).
                const duKienNeuChiCoPhieu = daNhap - daBan
                const chenh = ton - duKienNeuChiCoPhieu
                let chanDoan: string
                if (daBan > 0 && daNhap === 0 && Math.abs(chenh) < 1) {
                    chanDoan = 'CHƯA NHẬP hàng này vào hệ thống — bán bao nhiêu âm bấy nhiêu'
                } else if (daBan > 0 && ton <= -daBan * 1.8) {
                    chanDoan = 'NGHI TRỪ KHO HAI LẦN — âm nhiều hơn cả số đã bán'
                } else if (chenh > 0) {
                    chanDoan = `Có ${Math.round(chenh)} đơn vị vào bằng đường khác phiếu nhập (nhập liệu hàng loạt / điều chỉnh) nhưng vẫn không đủ bán`
                } else {
                    chanDoan = 'Nhập ít hơn bán — thiếu tồn đầu kỳ hoặc quên ghi phiếu nhập'
                }
                return {
                    sku: r.sku, ten: r.name, tonHienTai: ton,
                    daBan, daNhapQuaPhieu: daNhap,
                    tonNeuChiTinhPhieuNhap: duKienNeuChiCoPhieu,
                    chenhLechDoDuongKhac: Math.round(chenh),
                    theKhoSoDong: Number(r.the_kho_so_dong) || 0,
                    theKhoTongPhatSinh: Number(r.the_kho_tong) || 0,
                    chanDoan,
                }
            })
            return {
                soMatHang: ket.length,
                matHang: ket,
                cachDoc: 'tonNeuChiTinhPhieuNhap = đã nhập − đã bán. Nếu tồn thật CAO HƠN con số đó thì có hàng vào bằng đường khác (nhập liệu hàng loạt, điều chỉnh tồn). Nếu tồn thật ÂM SÂU HƠN cả số đã bán thì nghi bị trừ kho hai lần.',
            }
        },
    },
    {
        name: 'stock_by_warehouse',
        description: 'TỒN KHO THEO TỪNG KHO (kho chính, kho hàng lỗi, kho bảo hành, xe bán hàng lưu động...). Dùng khi hỏi "kho nào còn hàng", "xe nào còn bao nhiêu".',
        inputSchema: {
            type: 'object',
            properties: {
                product_query: { type: 'string', description: 'Lọc theo tên hoặc SKU một mặt hàng cụ thể. Bỏ trống = tổng hợp toàn bộ kho.' },
                limit: { type: 'number', description: 'Số dòng hàng mỗi kho khi có product_query (mặc định 20)' },
            },
            additionalProperties: false,
        },
        run: async (a, { prisma }: ToolCtx) => {
            const khos = await prisma.warehouse.findMany({
                where: { isActive: true },
                select: { id: true, code: true, name: true, type: true, isDefault: true, branchId: true },
                orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
            })
            if (!khos.length) return { soKho: 0, ghiChu: 'Cửa hàng chưa khai kho nào.' }

            const q = String(a?.product_query || '').trim()
            const loaiKho: Record<string, string> = {
                main: 'kho chính', damaged: 'kho hàng lỗi', warranty: 'kho bảo hành',
                mobile: 'xe bán lưu động', other: 'khác',
            }

            if (!q) {
                // Tổng hợp: mỗi kho bao nhiêu mã, tổng bao nhiêu đơn vị
                const gop = await prisma.warehouseStock.groupBy({
                    by: ['warehouseId'], _sum: { quantity: true }, _count: true,
                })
                const map = new Map(gop.map((g: any) => [g.warehouseId, g]))
                return {
                    soKho: khos.length,
                    khoHang: khos.map((k: any) => {
                        const g: any = map.get(k.id)
                        return {
                            ma: k.code, ten: k.name, loai: loaiKho[k.type] || k.type,
                            khoMacDinh: k.isDefault,
                            soMaHang: g?._count || 0,
                            tongSoLuong: Number(g?._sum.quantity) || 0,
                        }
                    }),
                }
            }

            const sp = await prisma.product.findMany({
                where: { OR: [{ name: { contains: q, mode: 'insensitive' } }, { sku: { contains: q, mode: 'insensitive' } }, { barcode: q }] },
                select: { id: true, name: true, sku: true, stock: true },
                take: 20,
            })
            const catMatHang = canhBaoCat(sp.length, 20, 'mat hang')
            if (!sp.length) throw new ToolError(`Không tìm thấy hàng nào khớp "${q}"`)
            const ton = await prisma.warehouseStock.findMany({
                where: { productId: { in: sp.map((p: any) => p.id) } },
                select: { warehouseId: true, productId: true, quantity: true },
                take: Math.min(num(a?.limit, 20), 100) * khos.length,
            })
            const tenKho = new Map(khos.map((k: any) => [k.id, k]))
            return {
                ...catMatHang,
                soMatHang: sp.length,
                matHang: sp.map((p: any) => ({
                    ten: p.name, sku: p.sku, tonTong: p.stock,
                    theoKho: ton
                        .filter((t: any) => t.productId === p.id)
                        .map((t: any) => {
                            const k: any = tenKho.get(t.warehouseId)
                            return { kho: k?.name || t.warehouseId, loai: loaiKho[k?.type] || k?.type, soLuong: t.quantity }
                        })
                        .filter((x: any) => x.soLuong !== 0),
                })),
                ghiChu: 'Tồn tổng của hàng LUÔN bằng tồn ở kho chính — các kho khác (lỗi, bảo hành, xe) tách riêng.',
            }
        },
    },
    {
        name: 'hkd_bo_thue_khoan_2026',
        description:
            'BỎ THUẾ KHOÁN TỪ 2026 — hộ kinh doanh sang kê khai phải nộp bao nhiêu. ' +
            'Dùng khi được hỏi "sang năm đóng thuế bao nhiêu", "bỏ thuế khoán ảnh hưởng gì", ' +
            '"có phải dùng hoá đơn máy tính tiền không". ' +
            'Lấy doanh thu THẬT (phiếu bán, đã gồm đơn sàn; cộng thêm đơn sàn đã giao CHƯA có phiếu) rồi tính theo luật của năm: ' +
            'từ 2026 ngưỡng 1 tỷ/năm (NĐ 141/2026), GTGT = tỷ lệ ngành × TOÀN BỘ doanh thu, TNCN theo bậc (cachTinhTncn: ' +
            'tới 3 tỷ = (doanh thu − 1 tỷ) × tỷ lệ ngành; trên 3 tỷ = 17% × (doanh thu − giá vốn − chi phí), trên 50 tỷ 20%), ' +
            'không còn lệ phí môn bài từ 2026; ước tính phần sàn đã khấu trừ, nộp thay (sanKhauTru); so với mức khoán đang đóng nếu người dùng cho biết, ' +
            'và liệt kê việc phải làm kèm căn cứ và hạn chót.\n' +
            'BA ĐIỀU KHI DIỄN GIẢI: (1) NGÀNH quyết định số tiền — dịch vụ chịu gấp hơn bốn lần phân phối, ' +
            'nếu người dùng chưa nói ngành thì HỎI, đừng để mặc định. ' +
            '(2) Không biết mức khoán thì soVoiKhoan.coSoSanh = false — KHÔNG được coi mức khoán bằng 0. ' +
            '(3) doanhThu.daQuyNam = true nghĩa là số đã QUY RA NĂM từ một kỳ ngắn, phải nói rõ khi trích dẫn. ' +
            '(4) phaiNop.tncn = null nghĩa là KHÔNG đọc được chi phí để tính TNCN trên thu nhập — nói là chưa tính được, KHÔNG được nói TNCN bằng 0.',
        inputSchema: {
            type: 'object',
            properties: {
                year: { type: 'number', description: 'Năm tính, mặc định năm hiện tại.' },
                nganh: {
                    type: 'string',
                    enum: ['phan-phoi', 'dich-vu', 'san-xuat', 'khac'],
                    description: 'Ngành (tỷ lệ % trên doanh thu). phan-phoi = bán lẻ hàng hoá (GTGT 1% + TNCN 0,5%); dich-vu (5%+2%); san-xuat (3%+1,5%); khac (2%+1%). Trên 3 tỷ/năm TNCN tính trên thu nhập, không theo tỷ lệ này.',
                },
                khoanMoiThang: { type: 'number', description: 'Mức thuế khoán đang đóng mỗi tháng, nếu người dùng cho biết. Bỏ trống thì không so sánh.' },
                from: { type: 'string', description: 'Từ ngày 2026-01-01 — bỏ trống thì lấy trọn năm.' },
                to: { type: 'string', description: 'Đến ngày 2026-12-31.' },
            },
            additionalProperties: false,
        },
        run: async (a, { prisma }: ToolCtx) => {
            const nam = num(a?.year, new Date(Date.now() + VN_OFFSET_MS).getUTCFullYear())
            const tu = a?.from ? new Date(`${String(a.from).slice(0, 10)}T00:00:00+07:00`) : new Date(`${nam}-01-01T00:00:00+07:00`)
            const den = a?.to ? new Date(`${String(a.to).slice(0, 10)}T23:59:59+07:00`) : new Date(`${nam}-12-31T23:59:59+07:00`)
            if (tu > den) throw new ToolError('Ngày bắt đầu phải trước ngày kết thúc')
            return await tinhChuyenDoiHKD(prisma, { tu, den }, {
                nam,
                nganh: a?.nganh,
                khoanMoiThang: a?.khoanMoiThang !== undefined ? Number(a.khoanMoiThang) : undefined,
            })
        },
    },
    {
        name: 'tax_reconcile_3way',
        description:
            'ĐỐI CHIẾU BA CHIỀU sổ sách ↔ hoá đơn ↔ dòng tiền — đúng việc đoàn thanh tra thuế làm đầu tiên. Trả về: ' +
            'doanh thu đã ghi sổ, doanh thu đã phát hành hoá đơn (đã trừ hoá đơn huỷ và hoá đơn trả hàng/điều chỉnh), ' +
            'tiền thực vào tài khoản ngân hàng và phần chưa gắn được với doanh thu nào; ' +
            'kèm bảng lệch TỪNG NGÀY, danh sách chứng từ bán chưa có hoá đơn, và các khoản mua vào từ 5 triệu trả tiền mặt ' +
            '(mất quyền khấu trừ GTGT theo Luật 48/2024 hiệu lực 01/7/2025). ' +
            'Dùng khi được hỏi "có rủi ro thuế gì không", "đã xuất đủ hoá đơn chưa", "chuẩn bị thanh tra". ' +
            'QUAN TRỌNG: mỗi chiều có cờ duocKetLuan — bằng false nghĩa là THIẾU DỮ LIỆU (ví dụ chưa nhập sao kê ngân hàng), ' +
            'TUYỆT ĐỐI không được diễn giải thành "cửa hàng giấu doanh thu" hay "làm sai".',
        inputSchema: {
            type: 'object',
            properties: {
                from: { type: 'string', description: 'Từ ngày, dạng 2026-07-01 (giờ VN). Bỏ trống = tháng trước liền kề.' },
                to: { type: 'string', description: 'Đến ngày, dạng 2026-07-31 (giờ VN).' },
            },
            additionalProperties: false,
        },
        run: async (a, { prisma }: ToolCtx) => {
            const hopLe = (s: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))
            let from: string, to: string
            if (hopLe(a?.from) && hopLe(a?.to)) { from = String(a.from); to = String(a.to) }
            else {
                const nay = new Date(Date.now() + 7 * 3600_000)
                from = new Date(Date.UTC(nay.getUTCFullYear(), nay.getUTCMonth() - 1, 1)).toISOString().slice(0, 10)
                to = new Date(Date.UTC(nay.getUTCFullYear(), nay.getUTCMonth(), 0)).toISOString().slice(0, 10)
            }
            if (from > to) throw new ToolError('Ngày bắt đầu phải trước ngày kết thúc')
            const start = new Date(`${from}T00:00:00+07:00`)
            const end = new Date(new Date(`${to}T00:00:00+07:00`).getTime() + 86400_000)
            return await doiChieuBaChieu(prisma, {
                from, to, start, end,
                nhan: from.slice(0, 7) === to.slice(0, 7) ? `tháng ${Number(from.slice(5, 7))}/${from.slice(0, 4)}` : `${from} → ${to}`,
            })
        },
    },
    {
        /* Trợ lý AI đọc được điểm sẵn sàng thanh tra nhưng KHÔNG thấy bảng sức
         * khoẻ dữ liệu — nên nó trình bày mọi con số như sự thật, trong khi
         * chính bảng kia đang nói "7.113 đơn nằm sai kỳ" hoặc "thiếu lịch sử
         * nhập hàng". Thiếu tool này thì AI nói lại đúng những cáo buộc mà giao
         * diện web đã học cách không nói. */
        name: 'data_health_check',
        description: 'SỨC KHOẺ DỮ LIỆU — trả lời "số liệu của tôi có đủ tin để đọc báo cáo chưa": dữ liệu bán có phủ hết kỳ không, tồn kho âm, hoá đơn phát hành hỏng, chi phí ghi sổ quá mỏng, phiếu nhập trùng số hoá đơn, số dư ngân hàng, và chứng từ nằm SAI KỲ do nhập từ phần mềm cũ. GỌI TOOL NÀY TRƯỚC khi kết luận từ bất kỳ báo cáo theo kỳ nào — mỗi mục nói rõ nó làm sai báo cáo nào và vì sao. CHỈ ĐỌC.',
        inputSchema: {
            type: 'object',
            properties: {
                from: { type: 'string', description: 'Ngày bắt đầu YYYY-MM-DD (mặc định 90 ngày gần nhất)' },
                to: { type: 'string', description: 'Ngày kết thúc YYYY-MM-DD' },
            },
            additionalProperties: false,
        },
        run: async (a, { prisma }: ToolCtx) => {
            const { sucKhoeDuLieu } = await import('../lib/dataHealth')
            const nay = new Date(Date.now() + 7 * 3600_000)
            const to = String(a?.to || '').slice(0, 10) || nay.toISOString().slice(0, 10)
            const from = String(a?.from || '').slice(0, 10)
                || new Date(new Date(`${to}T00:00:00+07:00`).getTime() - 90 * 86400_000).toISOString().slice(0, 10)
            if (from > to) throw new ToolError('Ngày bắt đầu phải trước ngày kết thúc')
            const kq = await sucKhoeDuLieu(prisma, {
                from, to,
                start: new Date(`${from}T00:00:00+07:00`),
                end: new Date(new Date(`${to}T00:00:00+07:00`).getTime() + 86400_000),
            })
            return {
                ky: kq.ky,
                diem: kq.diem,
                xepLoai: kq.xepLoai,
                /* Giữ nguyên `anhHuong` và `canLam`: đó là chỗ chứa câu phân biệt
                 * "chưa đọc được" với "không có", và "chưa nhập lịch sử" với "làm
                 * sai". Cắt bớt là AI mất đúng phần cẩn trọng. */
                muc: kq.muc.map(m => ({
                    ma: m.ma, ten: m.ten, mucDo: m.muc, soLieu: m.so,
                    anhHuongToiBaoCao: m.anhHuong, viecCanLam: m.canLam, viDu: m.viDu,
                })),
                chuaDocDuoc: kq.thieu,
                ghiChu: 'Mục nào ở mức "nang" thì đừng kết luận từ báo cáo theo kỳ trước khi xử lý nó. Con số để trống nghĩa là CHƯA ĐỌC ĐƯỢC, không phải bằng 0.',
            }
        },
    },
    {
        name: 'tax_audit_check',
        description: 'KIỂM TRA TRƯỚC THANH TRA THUẾ: đối chiếu ba nguồn doanh thu (sổ kế toán / tờ khai GTGT / hóa đơn điện tử), tìm dấu hiệu bị ấn định thuế và các khoản sẽ bị loại khi quyết toán, kèm ước tính tiền truy thu + phạt + chậm nộp. Gọi khi chủ shop hỏi "sổ sách có vấn đề gì không", "có rủi ro thuế gì", "bị thanh tra thì mất bao nhiêu". CHỈ ĐỌC, không sửa gì.',
        inputSchema: {
            type: 'object',
            properties: { ...SCHEMA_KY },
            additionalProperties: false,
        },
        run: async (a, { prisma }: ToolCtx) => {
            const h = await kiemTraThue(prisma, dungKyThue(a))

            return {
                ky: h.ky,
                diemSanSang: h.diem,
                xepLoai: h.xepLoai,
                doanhThuBaNguon: h.doanhThu,
                thueGTGT: h.thue,
                uocTinhPhaiNopThem: h.uocTinhPhat,
                soCanhBao: h.canhBao.length,
                canhBao: h.canhBao.map(c => ({
                    mucDo: c.muc,
                    noiDung: c.tieuDe,
                    chiTiet: c.chiTiet,
                    canCu: c.canCu,
                    viecCanLam: c.canLam,
                    tienRuiRo: c.tienRuiRo,
                    viDu: c.viDu,
                })),
                khoanBiLoaiKhiQuyetToan: h.khoanBiLoai,
                ghiChu: 'Soi trên dữ liệu có trong phần mềm, KHÔNG thay thế rà soát của kế toán hay tư vấn thuế. Số ước tính không phải số ấn định của cơ quan thuế.',
            }
        },
    },
    {
        name: 'tax_trace_document',
        description: 'TRUY VẾT MỘT CHỨNG TỪ hết chuỗi giống cách đoàn thanh tra làm: chứng từ gốc → xuất kho → hóa đơn điện tử → bút toán ghi sổ → thu tiền → kỳ kê khai. Nhận số phiếu bán, mã phiếu nhập hoặc số hóa đơn điện tử. Gọi khi chủ shop hỏi "hóa đơn này đi đâu về đâu", "phiếu này đã xuất hóa đơn chưa", "đơn này ghi sổ chưa". CHỈ ĐỌC.',
        inputSchema: {
            type: 'object',
            properties: {
                ma: { type: 'string', description: 'Số phiếu bán (vd HD000123), mã phiếu nhập, hoặc số hóa đơn điện tử (gõ kèm ký hiệu được, vd C26TAA 123)' },
            },
            required: ['ma'],
            additionalProperties: false,
        },
        run: async (a, { prisma }: ToolCtx) => {
            const ma = String(a?.ma || '').trim()
            if (!ma) throw new ToolError('Cần mã chứng từ để truy vết — số phiếu bán, mã phiếu nhập hoặc số hóa đơn')
            const kq = await truyVetChungTu(prisma, ma)
            return {
                timThay: kq.timThay,
                loaiChungTu: kq.loai,
                tieuDe: kq.tieuDe,
                soMatXichDut: kq.soMocDut,
                cacMoc: kq.moc.map(m => ({
                    buoc: m.buoc, ten: m.ten, trangThai: m.trangThai,
                    chiTiet: m.chiTiet, doanHayHoi: m.cauHoi,
                })),
                diemSeBiHoi: kq.canhBao,
            }
        },
    },
    {
        name: 'tax_audit_drill',
        description: 'MÔ PHỎNG BUỔI LÀM VIỆC VỚI ĐOÀN THANH TRA: trả về những câu đoàn hay hỏi kèm CÂU TRẢ LỜI dựng sẵn từ số liệu thật của kỳ, chứng từ phải chìa ra, và việc cần làm trước. Gọi khi chủ shop hỏi "thanh tra sẽ hỏi gì", "tôi trả lời sao", "cần chuẩn bị giấy tờ gì". CHỈ ĐỌC.',
        inputSchema: {
            type: 'object',
            properties: { ...SCHEMA_KY },
            additionalProperties: false,
        },
        run: async (a, { prisma }: ToolCtx) => {
            const d = await moPhongThanhTra(prisma, dungKyThue(a))
            return {
                ky: d.ky,
                tiLeTraLoiDuocNgay: d.diemTraLoi,
                soCauSeBiTruy: d.soNguyHiem,
                soCauCanChuanBi: d.soCanChuanBi,
                cauHoi: d.cauHoi.map(c => ({
                    nhom: c.nhom, cauHoi: c.cauHoi, viSaoHoHoi: c.vaSao,
                    traLoiTuSoLieu: c.traLoi, mucDo: c.muc,
                    chungTuPhaiChiaRa: c.chungTu, viecCanLam: c.canLam,
                })),
                nhaCungCapNenTraCuu: d.nhaCungCapCanTraCuu,
                luuY: d.luuY,
            }
        },
    },
    {
        name: 'tax_assessment_risk',
        description: 'MÔ PHỎNG BỊ ẤN ĐỊNH THUẾ (Điều 50 Luật Quản lý thuế): liệt kê căn cứ ấn định đang CÓ THẬT trong dữ liệu kèm cách phản bác từng cái, và ước tính số thuế phải nộp thêm nếu cơ quan thuế bỏ qua sổ sách. Gọi khi chủ shop hỏi "bị ấn định thuế thì mất bao nhiêu", "sổ sách của tôi có bị bác không". CHỈ ĐỌC. Nhắc người dùng đây là ước tính minh họa, không phải số cơ quan thuế sẽ ra.',
        inputSchema: {
            type: 'object',
            properties: {
                ...SCHEMA_KY,
                tySuatLoiNhuan: { type: 'number', description: 'Tỷ suất lợi nhuận ngành dạng thập phân (0.05 = 5%), chỉ dùng cho doanh nghiệp' },
            },
            additionalProperties: false,
        },
        run: async (a, { prisma }: ToolCtx) => {
            const ts = Number(a?.tySuatLoiNhuan)
            const d = await moPhongAnDinh(prisma, dungKyThue(a), {
                tySuatLoiNhuan: Number.isFinite(ts) && ts > 0 && ts <= 1 ? ts : undefined,
            })
            return {
                ky: d.ky,
                nguyCoBiAnDinh: d.nguyCo,
                canCuAnDinhTimThay: d.canCu.map(c => ({
                    dauHieu: c.dauHieu, mucDo: c.muc, dieuKhoan: c.dieuKhoan,
                    hauQua: c.chiTiet, caiLaiTheNao: c.caiThenao,
                })),
                doanhThu: {
                    trenSo: d.doanhThuSo, trenHoaDon: d.doanhThuHoaDon,
                    gocAnDinh: d.doanhThuGocAnDinh,
                },
                thueDaKeKhai: d.thueDaKeKhai,
                kichBan: d.kichBan,
                lamNgay: d.canLamNgay,
                ghiChu: d.ghiChu,
            }
        },
    },
    {
        name: 'tax_remediation_plan',
        description: 'KẾ HOẠCH KHẮC PHỤC TRƯỚC THANH TRA: danh sách việc phải làm theo thứ tự ưu tiên (tiền nhiều + làm nhanh lên trước), kèm hạn chót tính theo hạn nộp tờ khai thật của kỳ và người chịu trách nhiệm. Gọi khi chủ shop hỏi "giờ tôi phải làm gì", "sửa cái nào trước", "còn bao lâu nữa". CHỈ ĐỌC.',
        inputSchema: {
            type: 'object',
            properties: { ...SCHEMA_KY },
            additionalProperties: false,
        },
        run: async (a, { prisma }: ToolCtx) => {
            const ky = dungKyThue(a)
            const hoSo = await kiemTraThue(prisma, ky)
            /* Mô phỏng ấn định hỏng ⇒ kế hoạch khắc phục KHÔNG liệt kê căn cứ ấn định nào. AI đọc
             * kết quả này dễ nói "không có rủi ro bị ấn định" — nên phải kèm câu đính chính. */
            let loiAnDinh = false
            const anDinh = await moPhongAnDinh(prisma, ky).catch(() => { loiAnDinh = true; return null })
            // Hôm nay theo giờ VN — lệch múi giờ là sai hạn chót cả ngày
            const homNay = new Date(Date.now() + VN_OFFSET_MS).toISOString().slice(0, 10)
            const kh = lapKeHoachKhacPhuc(hoSo, anDinh, ky, homNay)
            return {
                ...(loiAnDinh ? { canhBaoDoc: 'Không chạy được mô phỏng ấn định thuế — phần căn cứ ấn định BỎ TRỐNG vì chưa đọc được, không phải vì không có rủi ro.' } : {}),
                ky: kh.ky,
                tomTat: kh.tomTat,
                hanNopToKhaiCuaKy: kh.hanNopToKhai,
                soViecPhaiLamNgay: kh.soViecLamNgay,
                soViecQuaHan: kh.soViecQuaHan,
                tongTienThueLienQuan: kh.tongTienLoiIch,
                danhSachViec: kh.viec.map(v => ({
                    uuTien: v.uuTien, viec: v.tieuDe, phaiLamGi: v.viecLam, vaSao: v.vaSao,
                    hanChot: v.hanChot, soNgayConLai: v.soNgayConLai, quaHan: v.quaHan,
                    tienLienQuan: v.tienLoiIch, congSuc: v.congSuc, aiLam: v.aiLam, canCu: v.canCu,
                })),
                ghiChu: kh.ghiChu,
            }
        },
    },
    {
        name: 'tax_cit_settlement',
        description: 'QUYẾT TOÁN THUẾ TNDN CÓ ĐIỀU CHỈNH cho một năm: lãi kế toán + chi phí không được trừ − lỗ được chuyển = thu nhập tính thuế, kèm số thuế còn phải nộp và cảnh báo lỗ sắp hết hạn chuyển. Gọi khi chủ shop hỏi "năm nay phải nộp bao nhiêu thuế TNDN", "quyết toán thuế năm ngoái", "lỗ năm trước có được trừ không". CHỈ ĐỌC.',
        inputSchema: {
            type: 'object',
            properties: {
                year: { type: 'number', description: 'Năm quyết toán (mặc định năm hiện tại)' },
            },
            additionalProperties: false,
        },
        run: async (a, { prisma }: ToolCtx) => {
            const nay = new Date()
            const nam = num(a?.year, nay.getFullYear())
            const laiLoTheoNam = await layLaiLoTheoNam(prisma, nam)
            const hoSo = await kiemTraThue(prisma, dungKyThue({ year: nam }))
            const daTamNop = await layThueDaTamNop(prisma, nam)
            const kq = quyetToanTndn({
                nam,
                loiNhuanKeToan: laiLoTheoNam.get(nam) ?? 0,
                khoanBiLoai: hoSo.khoanBiLoai?.dong ?? [],
                laiLoTheoNam,
                daTamNop,
                thueSuat: await docThueSuatTndn(prisma, nam),
            })
            return {
                nam: kq.nam,
                loiNhuanKeToan: kq.loiNhuanKeToan,
                chiPhiKhongDuocTru: kq.tongDieuChinhTang,
                chiTietKhongDuocTru: kq.dieuChinhTang,
                thuNhapChiuThue: kq.thuNhapChiuThue,
                loDuocChuyen: kq.loChuyen,
                thuNhapTinhThue: kq.thuNhapTinhThue,
                thueSuatPhanTram: Math.round(kq.thueSuat * 100),
                thueTndnPhaiNop: kq.thueTndnPhaiNop,
                daTamNop: kq.daTamNop,
                conPhaiNop: kq.conPhaiNop,
                neuTinhTheoLaiKeToanSeKhaiThieu: kq.chenhSoVoiCachTinhThieu,
                canhBao: kq.canhBao,
                ghiChu: kq.ghiChu,
            }
        },
    },
]
