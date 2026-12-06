// ═══════════════════════════════════════════════════════════════════════════════
// Daily Operation Queries — Optimized queries for common POS tasks
//
// All queries accept a StorePrisma client (per-store isolated)
// No storeId filtering needed — each store has its own schema
// ═══════════════════════════════════════════════════════════════════════════════

import { PrismaClient as StorePrisma } from '../generated/store-client'
import { chayTheoDot } from './poolGuard'
import { moTaLoi } from './gomLoi'
import { sqlPhiSanKy, laLoiThieuBangGiu } from './phiSanGiuLai'
import { sqlChiNhanh } from './sqlChiNhanh'
import {
    cuaSoKy, NGAY_CHUNG_TU, sqlNgayChungTu, sqlKhoaDiem, cacODiem, donViDiemCuaKy,
    type DashboardPeriod, type DonViDiem,
} from './kyTongQuan'

// ─── Dashboard Stats (single parallel call) ─────────────────────────────────

export interface DashboardStats {
    /** `cungGioHomQua` / `cungKyThangTruoc`: số THÔ để web tự so (bằng 0 thì «chưa có số để so», không in «+100%») */
    revenue: { total: number; today: number; thisMonth: number; growth: number; cungGioHomQua: number; cungKyThangTruoc: number }
    orders: { total: number; today: number; pending: number; growth: number; cungGioHomQua: number }
    products: { total: number; lowStock: number; outOfStock: number; growth: number }
    customers: { total: number; newThisMonth: number; withDebt: number; growth: number; debtTotal: number }
    expenses: { thisMonth: number; growth: number }
    // Số liệu theo kỳ được chọn (preset). Doanh thu/đơn trong kỳ + tăng trưởng
    // so với CÙNG KỲ trước (lib/kyTongQuan). Dùng cho bộ lọc thời gian trên dashboard.
    period: {
        key: string
        label: string
        revenue: number
        orders: number
        revenueGrowth: number
        ordersGrowth: number
        avgOrderValue: number
        // Lợi nhuận gộp = doanh thu kỳ − COGS (SL bán × giá vốn HIỆN TẠI của SP —
        // xấp xỉ, không phải giá vốn tại thời điểm bán); margin = % trên doanh thu.
        profit: number
        profitGrowth: number
        margin: number
        /** khoảng kỳ thật sự đã cắt (ISO) — web in ra cho người đọc biết số tính từ đâu tới đâu */
        tu: string
        den: string
        /** kỳ so sánh + số THÔ của nó: web tự tính %, kỳ trước bằng 0 thì nói «chưa có số để so» thay vì «+100%» */
        soSanh: { nhan: string; tu: string; den: string; doanhThu: number; soPhieu: number; laiGop: number }
        /** doanh thu theo kênh bán (Transaction.channel: direct | van | delivery | online); null = không đọc được */
        theoKenh: { kenh: string; soPhieu: number; doanhThu: number }[] | null
    }
    // Thẻ "Lãi / Lỗ" trang chủ — cùng kỳ, cùng bộ lọc trạng thái với period.revenue
    // nên doanh thu ở đây LUÔN bằng ô Doanh Thu bên cạnh. null = không đọc được,
    // KHÔNG phải 0. Kèm các khoản CHƯA tính để thẻ nói ra, đừng để người đọc tưởng đủ.
    laiLo: {
        doanhThu: number
        giaVon: number
        laiGop: number
        phiSan: number | null       // Σ (tiền phiếu − thực nhận) của đơn sàn ĐÃ quyết toán
        chiPhi: number              // Σ Expense 'active' theo ngày chi, TRỪ trả tiền NCC
        loiNhuan: number | null     // null khi không đọc được phí sàn
        bienLoiNhuan: number | null // % trên doanh thu, 1 chữ số lẻ
        thieuGiaVon: { soMa: number; doanhThu: number }
        // phiếu đơn sàn CHƯA CÓ số phí: chưa quyết toán, hoặc đơn gốc đã bị dọn
        sanChuaQuyetToan: { soDon: number; doanhThu: number } | null
    }
    /** lúc máy chủ tính (ISO) — số được đệm 5 phút, web in «cập nhật lúc …» thay vì chữ «trực tiếp» */
    tinhLuc: string
}

// Các preset thời gian hỗ trợ cho dashboard — định nghĩa ở lib/kyTongQuan (cùng bộ kiểm check-cua-so-ky).
export type { DashboardPeriod } from './kyTongQuan'

export async function getDashboardStats(
    prisma: StorePrisma,
    branchFilter: Record<string, any> = {},
    period: DashboardPeriod = 'thisMonth',
): Promise<DashboardStats> {
    const now = new Date()
    // Mọi mốc theo GIỜ VIỆT NAM và so CÙNG KỲ (lib/kyTongQuan) — bản cũ so kỳ đang chạy với cả kỳ trước ⇒
    // đầu tháng nào «Tháng này» cũng tụt ~85% so với tháng trước, đỏ oan.
    const ky = cuaSoKy(period, now)
    const homNay = cuaSoKy('today', now)
    const thangNay = cuaSoKy('thisMonth', now)

    // Ngày CHỨNG TỪ (ngày bán), không phải lúc ghi vào máy: phiếu kéo từ KiotViet mang createdAt = lúc đồng bộ.
    const NB = NGAY_CHUNG_TU('t')

    // branchFilter applied to Transaction + Expense (tables that have branchId);
    // Product + Customer don't have branchId, so they use a single aggregate.
    const branchId: string | null = (branchFilter && (branchFilter as any).branchId) || null

    const [txRows, productRows, customerRows, expenseRows, cogsRows, sanRows, kenhRows] = await chayTheoDot([
        /* Một lượt quét Transaction cho mọi con số theo phiếu. $1–$2 hôm nay · $3 đầu tháng · $4–$5 cùng kỳ
         * tháng trước · $6–$7 kỳ đang xem · $8–$9 kỳ so sánh · $10–$11 cùng giờ hôm qua · $12 chi nhánh. */
        () => prisma.$queryRawUnsafe<any[]>(
            `SELECT
                COALESCE(SUM(t.total), 0) AS total_revenue,
                COUNT(*) AS total_orders,
                COALESCE(SUM(t.total) FILTER (WHERE ${NB} >= $1 AND ${NB} <= $2), 0) AS today_revenue,
                COUNT(*) FILTER (WHERE ${NB} >= $1 AND ${NB} <= $2) AS today_orders,
                COALESCE(SUM(t.total) FILTER (WHERE ${NB} >= $3 AND ${NB} <= $2), 0) AS this_month_revenue,
                COALESCE(SUM(t.total) FILTER (WHERE ${NB} >= $4 AND ${NB} <= $5), 0) AS same_last_month_revenue,
                COALESCE(SUM(t.total) FILTER (WHERE ${NB} >= $6 AND ${NB} <= $7), 0) AS period_revenue,
                COUNT(*) FILTER (WHERE ${NB} >= $6 AND ${NB} <= $7) AS period_orders,
                COALESCE(SUM(t.total) FILTER (WHERE ${NB} >= $8 AND ${NB} <= $9), 0) AS prev_period_revenue,
                COUNT(*) FILTER (WHERE ${NB} >= $8 AND ${NB} <= $9) AS prev_period_orders,
                COUNT(*) FILTER (WHERE ${NB} >= $10 AND ${NB} <= $11) AS yesterday_same_orders,
                COALESCE(SUM(t.total) FILTER (WHERE ${NB} >= $10 AND ${NB} <= $11), 0) AS yesterday_same_revenue
             FROM "Transaction" t
             WHERE t.status NOT IN ('voided', 'returned')
               AND ${sqlChiNhanh('t."branchId"', '$12')}`,
            homNay.tu, homNay.den, thangNay.tu, thangNay.tuTruoc, thangNay.denTruoc,
            ky.tu, ky.den, ky.tuTruoc, ky.denTruoc, homNay.tuTruoc, homNay.denTruoc, branchId,
        ),
        () => prisma.$queryRawUnsafe<any[]>(
            `SELECT
                COUNT(*) AS total_products,
                COUNT(*) FILTER (WHERE stock > 0 AND stock <= 10) AS low_stock,
                COUNT(*) FILTER (WHERE stock <= 0) AS out_of_stock
             FROM "Product"`,
        ),
        () => prisma.$queryRawUnsafe<any[]>(
            `SELECT
                COUNT(*) AS total_customers,
                COUNT(*) FILTER (WHERE "createdAt" >= $1) AS new_this_month,
                COUNT(*) FILTER (WHERE "createdAt" >= $2 AND "createdAt" <= $3) AS new_last_month,
                COUNT(*) FILTER (WHERE debt > 0) AS customers_with_debt,
                COALESCE(SUM(debt) FILTER (WHERE debt > 0), 0) AS debt_total
             FROM "Customer"`,
            thangNay.tu, thangNay.tuTruoc, thangNay.denTruoc,
        ),
        /* Chi phí = phiếu chi 'active', TRỪ 'supplier_payment'. Bản cũ cộng mọi
         * trạng thái: 'cancelled' là phiếu đã huỷ, còn 'pending' gồm phiếu bóc từ
         * email HĐĐT đang chờ duyệt VÀ sổ quỹ KiotViet kéo về chờ soát — HUTI
         * 10/2026: 1.176 dòng, 233 tỷ, toàn chuyển/rút tiền và trả NCC.
         * Trả tiền NCC là giảm nợ phải trả (Nợ 331, xem TK_CHI_PHI), tiền hàng đã
         * vào giá vốn khi bán — tính thêm ở đây là trừ hai lần (cả năm 2026:
         * HUTI 1,36 tỷ, KENGISTORE 1,64 tỷ). */
        () => prisma.$queryRawUnsafe<any[]>(
            `SELECT
                COALESCE(SUM(amount) FILTER (WHERE date >= $1 AND date <= $2), 0) AS this_month_expenses,
                COALESCE(SUM(amount) FILTER (WHERE date >= $3 AND date <= $4), 0) AS last_month_expenses,
                COALESCE(SUM(amount) FILTER (WHERE date >= $6 AND date <= $7), 0) AS period_expenses
             FROM "Expense"
             WHERE status = 'active' AND category <> 'supplier_payment'
               AND ${sqlChiNhanh('"branchId"', '$5')}`,
            thangNay.tu, thangNay.den, thangNay.tuTruoc, thangNay.denTruoc, branchId, ky.tu, ky.den,
        ),
        /* COGS theo kỳ (+ kỳ so sánh) — giá vốn hiện tại, số lượng theo ĐƠN VỊ
         * GỐC: COALESCE(NULLIF(baseQuantity,0), quantity), cùng công thức với biểu
         * đồ doanh thu và tool profit_report. Hàng bán theo vỉ/lốc mà nhân
         * `quantity` trần thì giá vốn hụt nhiều lần. Dòng chưa có giá vốn đếm riêng:
         * giá vốn của chúng KHÔNG được trừ nên lãi thật thấp hơn số tính ra. */
        () => prisma.$queryRawUnsafe<any[]>(
            `SELECT
                COALESCE(SUM(COALESCE(NULLIF(ti."baseQuantity", 0), ti.quantity) * COALESCE(p."costPrice", 0)) FILTER (WHERE ${NB} >= $1 AND ${NB} <= $2), 0) AS period_cogs,
                COALESCE(SUM(COALESCE(NULLIF(ti."baseQuantity", 0), ti.quantity) * COALESCE(p."costPrice", 0)) FILTER (WHERE ${NB} >= $3 AND ${NB} <= $4), 0) AS prev_period_cogs,
                COUNT(DISTINCT ti."productId") FILTER (WHERE ${NB} >= $1 AND ${NB} <= $2 AND COALESCE(p."costPrice", 0) <= 0) AS period_no_cost_products,
                COALESCE(SUM(ti."lineTotal") FILTER (WHERE ${NB} >= $1 AND ${NB} <= $2 AND COALESCE(p."costPrice", 0) <= 0), 0) AS period_no_cost_revenue
             FROM "TransactionItem" ti
             JOIN "Transaction" t ON t.id = ti."transactionId"
             LEFT JOIN "Product" p ON p.id = ti."productId"
             WHERE t.status NOT IN ('voided', 'returned')
               AND ${sqlNgayChungTu('t', 'LEAST($1, $3)', 'GREATEST($2, $4)')}
               AND ${sqlChiNhanh('t."branchId"', '$5')}`,
            ky.tu, ky.den, ky.tuTruoc, ky.denTruoc, branchId,
        ),
        /* PHÍ SÀN của kỳ: phiếu đơn sàn ('ONLINE-' + orderNumber) ghi doanh thu theo
         * giá bán, còn tiền về là netRevenue sau khi sàn trừ hoa hồng, phí thanh
         * toán, voucher shop tài trợ… Bỏ qua khoản này là lợi nhuận ròng phồng gấp
         * mấy lần.
         *
         * Đã quyết toán = netRevenue <> 0 (ÂM là đơn hoàn đã quyết toán, vẫn phải
         * tính) và phí KHÔNG mang hình dạng ước tính total × rate (đơn webhook cũ).
         * Số phí lấy từ đơn gốc; đơn gốc đã bị cron dọn (autoSync runCleanup xoá đơn
         * hoàn tất sau 18 ngày) thì lấy ở bảng PhiSanDon — chép ra trước khi xoá,
         * hoặc hỏi lại sàn (lib/phiSanGiuLai.ts). Còn lại là CHƯA CÓ SỐ PHÍ: không
         * ước tính (chủ shop chốt 06/09/2026), chỉ đếm để thẻ nói ra.
         *
         * Đọc hỏng thì null (thẻ hiện "—"), không coi như phí bằng 0. */
        () => prisma.$queryRawUnsafe<any[]>(sqlPhiSanKy(true), ky.tu, ky.den, branchId)
            // Cửa hàng chưa chạy /admin/migrate (chưa có bảng PhiSanDon) → câu cũ, chỉ đọc đơn gốc
            .catch((e: any) => laLoiThieuBangGiu(e)
                ? prisma.$queryRawUnsafe<any[]>(sqlPhiSanKy(false), ky.tu, ky.den, branchId)
                : Promise.reject(e))
            .catch((e: any) => {
                console.error('[getDashboardStats] không đọc được phí sàn — thẻ Lãi/Lỗ để trống lợi nhuận ròng:', moTaLoi(e))
                return null
            }),
        /* Doanh thu theo KÊNH của kỳ — trang Tổng Quan nói cửa hàng đang bán qua những đường nào (quầy / xe lưu
         * động / giao hàng / online). Hỏng thì null: web không vẽ dải kênh, KHÔNG vẽ "100% bán quầy". */
        () => prisma.$queryRawUnsafe<any[]>(
            `SELECT COALESCE(NULLIF(t.channel, ''), 'direct') AS kenh, COUNT(*) AS so_phieu, COALESCE(SUM(t.total), 0) AS doanh_thu
             FROM "Transaction" t
             WHERE t.status NOT IN ('voided', 'returned')
               AND ${sqlNgayChungTu('t', '$1', '$2')}
               AND ${sqlChiNhanh('t."branchId"', '$3')}
             GROUP BY 1`,
            ky.tu, ky.den, branchId,
        ).catch((e: any) => {
            console.error('[getDashboardStats] không đọc được doanh thu theo kênh:', moTaLoi(e))
            return null
        }),
    ])

    const num = (v: unknown): number => Number(v ?? 0)

    const tx = txRows[0] || {}
    const pr = productRows[0] || {}
    const cu = customerRows[0] || {}
    const ex = expenseRows[0] || {}

    const totalOrders = num(tx.total_orders)
    const todayOrders = num(tx.today_orders)
    const thisMonthRev = num(tx.this_month_revenue)
    const sameLastMonthRev = num(tx.same_last_month_revenue)
    const thisMonthExp = num(ex.this_month_expenses)
    const lastMonthExp = num(ex.last_month_expenses)

    const calcGrowth = (current: number, previous: number) =>
        previous > 0 ? Math.round(((current - previous) / previous) * 100) : 0

    const periodRevenue = num(tx.period_revenue)
    const periodOrders = num(tx.period_orders)
    const prevPeriodRevenue = num(tx.prev_period_revenue)
    const prevPeriodOrders = num(tx.prev_period_orders)

    const cg = cogsRows[0] || {}
    const periodProfit = periodRevenue - num(cg.period_cogs)
    const prevPeriodProfit = prevPeriodRevenue - num(cg.prev_period_cogs)

    const san = sanRows ? (sanRows[0] || {}) : null
    const phiSan = san ? num(san.khau_tru) : null
    const chiPhiKy = num(ex.period_expenses)
    const loiNhuan = phiSan == null ? null : periodProfit - phiSan - chiPhiKy

    const theoKenh = kenhRows == null ? null : kenhRows
        .map((r: any) => ({ kenh: String(r.kenh), soPhieu: num(r.so_phieu), doanhThu: Math.round(num(r.doanh_thu)) }))
        .sort((a: { doanhThu: number }, b: { doanhThu: number }) => b.doanhThu - a.doanhThu)

    return {
        revenue: {
            total: num(tx.total_revenue),
            today: num(tx.today_revenue),
            thisMonth: thisMonthRev,
            // tháng này so với CÙNG KỲ tháng trước (bản cũ: với CẢ tháng trước)
            growth: calcGrowth(thisMonthRev, sameLastMonthRev),
            cungGioHomQua: Math.round(num(tx.yesterday_same_revenue)),
            cungKyThangTruoc: Math.round(sameLastMonthRev),
        },
        orders: {
            total: totalOrders,
            today: todayOrders,
            pending: 0,
            // hôm nay so với cùng giờ hôm qua (bản cũ: với 1/30 số phiếu tháng trước)
            growth: calcGrowth(todayOrders, num(tx.yesterday_same_orders)),
            cungGioHomQua: num(tx.yesterday_same_orders),
        },
        products: {
            total: num(pr.total_products),
            lowStock: num(pr.low_stock),
            outOfStock: num(pr.out_of_stock),
            growth: 0, // products don't grow month-over-month meaningfully
        },
        customers: {
            total: num(cu.total_customers),
            newThisMonth: num(cu.new_this_month),
            withDebt: num(cu.customers_with_debt),
            growth: calcGrowth(num(cu.new_this_month), num(cu.new_last_month)),
            debtTotal: Math.round(num(cu.debt_total)),
        },
        expenses: {
            thisMonth: thisMonthExp,
            growth: calcGrowth(thisMonthExp, lastMonthExp),
        },
        period: {
            key: ky.key,
            label: ky.nhan,
            revenue: periodRevenue,
            orders: periodOrders,
            revenueGrowth: calcGrowth(periodRevenue, prevPeriodRevenue),
            ordersGrowth: calcGrowth(periodOrders, prevPeriodOrders),
            avgOrderValue: periodOrders > 0 ? Math.round(periodRevenue / periodOrders) : 0,
            profit: Math.round(periodProfit),
            profitGrowth: calcGrowth(periodProfit, prevPeriodProfit),
            margin: periodRevenue > 0 ? Math.round((periodProfit / periodRevenue) * 100) : 0,
            tu: ky.tu.toISOString(),
            den: ky.den.toISOString(),
            soSanh: {
                nhan: ky.nhanSoSanh,
                tu: ky.tuTruoc.toISOString(),
                den: ky.denTruoc.toISOString(),
                doanhThu: Math.round(prevPeriodRevenue),
                soPhieu: prevPeriodOrders,
                laiGop: Math.round(prevPeriodProfit),
            },
            theoKenh,
        },
        laiLo: {
            doanhThu: periodRevenue,
            giaVon: Math.round(num(cg.period_cogs)),
            laiGop: Math.round(periodProfit),
            phiSan: phiSan == null ? null : Math.round(phiSan),
            chiPhi: Math.round(chiPhiKy),
            loiNhuan: loiNhuan == null ? null : Math.round(loiNhuan),
            bienLoiNhuan: loiNhuan != null && periodRevenue > 0 ? Math.round((loiNhuan / periodRevenue) * 1000) / 10 : null,
            thieuGiaVon: { soMa: num(cg.period_no_cost_products), doanhThu: Math.round(num(cg.period_no_cost_revenue)) },
            sanChuaQuyetToan: san ? { soDon: num(san.chua_so_don), doanhThu: Math.round(num(san.chua_doanh_thu)) } : null,
        },
        tinhLuc: now.toISOString(),
    }
}


// ─── Revenue by Date Range (single optimized query) ─────────────────────────

export interface RevenueDataPoint {
    date: string
    revenue: number
    orders: number
    profit: number
}

export async function getRevenueByDays(prisma: StorePrisma, days: number = 7, branchFilter: Record<string, any> = {}): Promise<RevenueDataPoint[]> {
    const safetyDays = Math.min(90, Math.max(1, days))
    const since = new Date()
    since.setDate(since.getDate() - safetyDays)
    since.setHours(0, 0, 0, 0)
    const branchId = (branchFilter as any)?.branchId ?? null

    /* Loi nhuan tren bieu do phai tinh tu GIA VON THAT.
     *
     * Ban truoc uoc "gia von = 70% doanh thu thuan" roi ve len bieu do. Ngay ben
     * canh, the Loi Nhuan Gop lai lay gia von that tu san pham — nen mot man hinh
     * hien HAI so loi nhuan khac nhau cho cung mot ky, va khong so nao noi ro no
     * la uoc luong. Chu cua hang doc bieu do de quyet dinh gia ban.
     *
     * Gop luon theo GIO VN (+7h): may chu chay UTC, nhom theo ngay UTC thi don
     * ban buoi toi bi day sang ngay hom sau.
     */
    /* Giá vốn tính ở BẢNG DẪN XUẤT RIÊNG rồi LEFT JOIN, không dùng truy vấn con
     * tương quan.
     *
     * Bản cũ đặt một subquery tham chiếu t."createdAt" bên trong một truy vấn đã
     * GROUP BY, và Postgres từ chối: 42803 "subquery uses ungrouped column".
     * Tệ hơn, `.catch(() => [])` nuốt trọn lỗi — BIỂU ĐỒ DOANH THU TRÊN TRANG
     * CHỦ im lặng trả rỗng chứ không báo gì. Log production ngày 14/08/2026 ghi
     * đúng lỗi này trên ba revision liên tiếp.
     *
     * Giá vốn dùng COALESCE(NULLIF(baseQuantity,0), quantity) — số lượng theo
     * ĐƠN VỊ GỐC. Bản ghi cũ có baseQuantity = 0 nên phải có nhánh lùi; hàng bán
     * theo vỉ/lốc mà lấy `quantity` trần thì giá vốn hụt nhiều lần. */
    const rows: any[] = await (prisma as any).$queryRawUnsafe(
        `SELECT to_char(d.ngay, 'DD/MM') AS ngay,
                d.doanh_thu,
                d.so_don,
                COALESCE(c.gia_von, 0)::float8 AS gia_von
         FROM (
            SELECT (t."createdAt" + interval '7 hours')::date AS ngay,
                   COALESCE(SUM(t.total), 0)::float8 AS doanh_thu,
                   COUNT(DISTINCT t.id)::int AS so_don
            FROM "Transaction" t
            WHERE t."createdAt" >= $1
              AND t.status NOT IN ('voided', 'returned')
              AND ${sqlChiNhanh('t."branchId"', '$2')}
            GROUP BY 1
         ) d
         LEFT JOIN (
            SELECT (t2."createdAt" + interval '7 hours')::date AS ngay,
                   SUM(COALESCE(NULLIF(ti."baseQuantity", 0), ti.quantity) * COALESCE(p."costPrice", 0))::float8 AS gia_von
            FROM "TransactionItem" ti
            JOIN "Transaction" t2 ON t2.id = ti."transactionId"
            LEFT JOIN "Product" p ON p.id = ti."productId"
            WHERE t2."createdAt" >= $1
              AND t2.status NOT IN ('voided', 'returned')
              AND ${sqlChiNhanh('t2."branchId"', '$2')}
            GROUP BY 1
         ) c ON c.ngay = d.ngay
         ORDER BY d.ngay`,
        since, branchId,
    ).catch((e: any) => {
        /* KHÔNG nuốt im lặng nữa: bản cũ hỏng suốt mà không ai biết vì lỗi bị
         * nuốt trọn. Vẫn trả rỗng để trang không sập, nhưng phải để lại vết. */
        console.error('[getRevenueByDays] truy vấn hỏng — biểu đồ doanh thu sẽ rỗng:', e?.message || e)
        return []
    })

    const theoNgay = new Map<string, { revenue: number; orders: number; profit: number }>()
    for (const r of rows || []) {
        theoNgay.set(String(r.ngay), {
            revenue: Math.round(Number(r.doanh_thu) || 0),
            orders: Number(r.so_don) || 0,
            profit: Math.round((Number(r.doanh_thu) || 0) - (Number(r.gia_von) || 0)),
        })
    }

    // Ngay khong ban duoc gi van phai co trong bieu do, khong duoc bo trong
    const ra: RevenueDataPoint[] = []
    for (let i = safetyDays - 1; i >= 0; i--) {
        const d = new Date(Date.now() + 7 * 3600 * 1000)
        d.setUTCDate(d.getUTCDate() - i)
        const key = `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}`
        ra.push({ date: key, ...(theoNgay.get(key) ?? { revenue: 0, orders: 0, profit: 0 }) })
    }
    return ra
}

// ─── Top Products ───────────────────────────────────────────────────────────

export interface TopProduct {
    id: string
    name: string
    sku: string
    revenue: number
    quantity: number
    color: string
}

export async function getTopProducts(prisma: StorePrisma, limit: number = 10): Promise<TopProduct[]> {
    const items = await prisma.transactionItem.groupBy({
        by: ['productId', 'productName', 'sku'],
        _sum: { lineTotal: true, quantity: true },
        orderBy: { _sum: { lineTotal: 'desc' } },
        take: limit,
    })

    const COLORS = ['#6366f1', '#f59e0b', '#10b981', '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316', '#06b6d4', '#84cc16']
    return items.map((item, i) => ({
        id: item.productId,
        name: item.productName,
        sku: item.sku || '',
        revenue: item._sum.lineTotal ?? 0,
        quantity: item._sum.quantity ?? 0,
        color: COLORS[i % COLORS.length],
    }))
}

// ─── Biểu đồ doanh thu THEO KỲ của trang Tổng Quan (04/12/2026) ─────────────

export interface DiemDoanhThuKy {
    /** khoá ô: '07' (giờ) · '2026-12-04' (ngày) · '2026-12' (tháng) — giờ Việt Nam */
    khoa: string
    /** chữ trục: '7h' · '04/12' · 'T12' (trùng tên trường `date` của biểu đồ cũ để dùng lại được) */
    date: string
    revenue: number
    orders: number
    /** doanh thu − giá vốn hiện tại (cùng công thức với lãi gộp của thẻ Tổng Quan) */
    profit: number
}

export interface DoanhThuTheoKy {
    ky: { key: DashboardPeriod; nhan: string; tu: string; den: string }
    donVi: DonViDiem
    diem: DiemDoanhThuKy[]
}

/**
 * Điểm biểu đồ cho ĐÚNG kỳ đang chọn ở Tổng Quan: Hôm nay theo giờ, 7 ngày / tháng theo ngày, Năm nay theo tháng.
 * Cắt theo ngày chứng từ, cùng bộ lọc trạng thái với thẻ doanh thu ⇒ cộng các cột ra đúng số trên thẻ.
 * Đọc hỏng thì NÉM — route trả 500, web hiện «chưa đọc được» chứ không vẽ một biểu đồ toàn số 0.
 */
export async function getRevenueByKy(
    prisma: StorePrisma, period: DashboardPeriod, branchFilter: Record<string, any> = {}, now: Date = new Date(),
): Promise<DoanhThuTheoKy> {
    const ky = cuaSoKy(period, now)
    const donVi = donViDiemCuaKy(ky.key)
    const branchId = (branchFilter as any)?.branchId ?? null
    const rows: any[] = await (prisma as any).$queryRawUnsafe(
        `SELECT d.khoa, d.doanh_thu, d.so_don, COALESCE(c.gia_von, 0)::float8 AS gia_von
         FROM (
            SELECT ${sqlKhoaDiem(donVi, 't')} AS khoa,
                   COALESCE(SUM(t.total), 0)::float8 AS doanh_thu,
                   COUNT(*)::int AS so_don
            FROM "Transaction" t
            WHERE t.status NOT IN ('voided', 'returned')
              AND ${sqlNgayChungTu('t', '$1', '$2')}
              AND ${sqlChiNhanh('t."branchId"', '$3')}
            GROUP BY 1
         ) d
         LEFT JOIN (
            SELECT ${sqlKhoaDiem(donVi, 't2')} AS khoa,
                   SUM(COALESCE(NULLIF(ti."baseQuantity", 0), ti.quantity) * COALESCE(p."costPrice", 0))::float8 AS gia_von
            FROM "TransactionItem" ti
            JOIN "Transaction" t2 ON t2.id = ti."transactionId"
            LEFT JOIN "Product" p ON p.id = ti."productId"
            WHERE t2.status NOT IN ('voided', 'returned')
              AND ${sqlNgayChungTu('t2', '$1', '$2')}
              AND ${sqlChiNhanh('t2."branchId"', '$3')}
            GROUP BY 1
         ) c ON c.khoa = d.khoa`,
        ky.tu, ky.den, branchId,
    )
    const theoKhoa = new Map<string, any>()
    for (const r of rows || []) theoKhoa.set(String(r.khoa), r)
    const diem = cacODiem(ky, now).map(o => {
        const r = theoKhoa.get(o.khoa)
        const doanhThu = Number(r?.doanh_thu) || 0
        return {
            khoa: o.khoa, date: o.nhan,
            revenue: Math.round(doanhThu),
            orders: Number(r?.so_don) || 0,
            profit: Math.round(doanhThu - (Number(r?.gia_von) || 0)),
        }
    })
    return { ky: { key: ky.key, nhan: ky.nhan, tu: ky.tu.toISOString(), den: ky.den.toISOString() }, donVi, diem }
}

export interface TopProductKy {
    id: string
    name: string
    sku: string
    revenue: number
    /** số lượng theo ĐƠN VỊ GỐC (lốc/vỉ đã quy ra cái) */
    quantity: number
    color: string
}

/**
 * Hàng bán chạy TRONG KỲ (bản cũ `getTopProducts`: mọi thời gian, gồm cả phiếu đã huỷ / trả hàng, mọi chi nhánh —
 * giữ cho app Android cũ gọi không tham số). Gom theo MÃ HÀNG, tên lấy tên hiện tại của sản phẩm
 * (đổi tên giữa chừng thì bản cũ tách làm hai dòng).
 */
export async function getTopProductsKy(
    prisma: StorePrisma, period: DashboardPeriod, branchFilter: Record<string, any> = {}, limit = 10, now: Date = new Date(),
): Promise<TopProductKy[]> {
    const ky = cuaSoKy(period, now)
    const branchId = (branchFilter as any)?.branchId ?? null
    const rows: any[] = await (prisma as any).$queryRawUnsafe(
        `SELECT COALESCE(ti."productId", '') AS id,
                COALESCE(MAX(p.name), MAX(ti."productName"), '') AS name,
                COALESCE(MAX(p.sku), MAX(ti.sku), '') AS sku,
                COALESCE(SUM(ti."lineTotal"), 0)::float8 AS doanh_thu,
                COALESCE(SUM(COALESCE(NULLIF(ti."baseQuantity", 0), ti.quantity)), 0)::float8 AS so_luong
         FROM "TransactionItem" ti
         JOIN "Transaction" t ON t.id = ti."transactionId"
         LEFT JOIN "Product" p ON p.id = ti."productId"
         WHERE t.status NOT IN ('voided', 'returned')
           AND ${sqlNgayChungTu('t', '$1', '$2')}
           AND ${sqlChiNhanh('t."branchId"', '$3')}
         GROUP BY 1
         ORDER BY doanh_thu DESC
         LIMIT ${Math.max(1, Math.min(50, Math.floor(limit)))}`,
        ky.tu, ky.den, branchId,
    )
    const COLORS = ['#6366f1', '#f59e0b', '#10b981', '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316', '#06b6d4', '#84cc16']
    return (rows || []).map((r: any, i: number) => ({
        id: String(r.id),
        name: String(r.name),
        sku: String(r.sku),
        revenue: Math.round(Number(r.doanh_thu) || 0),
        quantity: Math.round((Number(r.so_luong) || 0) * 100) / 100,
        color: COLORS[i % COLORS.length],
    }))
}

// ─── Low Stock Alerts ───────────────────────────────────────────────────────

export interface LowStockAlert {
    id: string
    name: string
    sku: string
    stock: number
    minStock: number
    status: 'out_of_stock' | 'critical' | 'low'
}

export async function getLowStockAlerts(prisma: StorePrisma): Promise<LowStockAlert[]> {
    const products = await prisma.product.findMany({
        where: { stock: { lte: 10 } },  // use a reasonable threshold
        select: { id: true, name: true, sku: true, stock: true, minStock: true },
        orderBy: { stock: 'asc' },
        take: 50,
    })

    return products.map(p => ({
        ...p,
        status: p.stock <= 0 ? 'out_of_stock' as const
            : p.stock <= Math.max(p.minStock * 0.3, 2) ? 'critical' as const
                : 'low' as const,
    }))
}

// ─── Today's Shift Summary ─────────────────────────────────────────────────

export interface ShiftSummary {
    userId: string
    userName: string
    transactions: number
    revenue: number
}

export async function getTodayShiftSummary(prisma: StorePrisma): Promise<ShiftSummary[]> {
    const todayStart = new Date()
    todayStart.setHours(0, 0, 0, 0)

    const transactions = await prisma.transaction.findMany({
        where: { createdAt: { gte: todayStart }, status: { notIn: ['voided', 'returned'] } },
        select: { createdBy: true, createdByName: true, total: true },
    })

    const byUser = new Map<string, { userName: string; transactions: number; revenue: number }>()
    for (const tx of transactions) {
        const entry = byUser.get(tx.createdBy) || { userName: tx.createdByName || 'N/A', transactions: 0, revenue: 0 }
        entry.transactions++
        entry.revenue += tx.total
        byUser.set(tx.createdBy, entry)
    }

    return Array.from(byUser.entries()).map(([userId, data]) => ({ userId, ...data }))
        .sort((a, b) => b.revenue - a.revenue)
}

// ─── Customer Debt Summary ──────────────────────────────────────────────────

export async function getCustomerDebtSummary(prisma: StorePrisma, limit: number = 20) {
    return prisma.customer.findMany({
        where: { debt: { gt: 0 } },
        select: { id: true, code: true, name: true, phone: true, debt: true, totalPurchases: true, lastPurchaseDate: true },
        orderBy: { debt: 'desc' },
        take: limit,
    })
}

// ─── Recent Activity ────────────────────────────────────────────────────────

export async function getRecentActivity(prisma: StorePrisma, limit: number = 10, branchFilter: Record<string, any> = {}) {
    const transactions = await prisma.transaction.findMany({
        where: branchFilter,
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: { id: true, receiptNumber: true, customerName: true, total: true, status: true, createdAt: true },
    })

    return transactions.map(t => ({
        id: t.id,
        type: 'sale' as const,
        description: `Bán hàng${t.customerName ? ` cho ${t.customerName}` : ''}`,
        amount: t.total,
        time: t.createdAt.toISOString(),
        status: t.status,
    }))
}
