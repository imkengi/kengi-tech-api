import { Router, Response } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { chayTheoDot } from '../lib/poolGuard'
import { requirePermission, coQuyen } from '../middleware/permissionMiddleware'
import { QUYEN_GIA_VON, boTruong } from '../lib/anTruongTheoQuyen'
import { isBigQueryEnabled, queryBQ } from '../lib/bigquery'
import { cacheGet, cacheSet } from '../lib/cache'
import { hangTraTrongKy } from '../lib/hangTraTrongKy'
import { ngayVN } from '../lib/vnTime'
import { phamViBaoCao, khoaPhamVi, whereChiNhanh, sqlChiNhanh, sqlTonChiNhanh, CA_CUA_HANG, PhamViBaoCao } from '../lib/phamViBaoCao'

const router = Router()

/* Số lượng theo ĐƠN VỊ GỐC của một dòng bán (1 Thùng 6 cái = 6) — cùng công thức với lib/queries.ts. Product.costPrice là giá vốn của MỘT đơn vị
 * gốc ⇒ giá vốn phải nhân số này. Trước 28/12/2026 trang này nhân ti.quantity (số theo đơn vị bán): bán 1 Thùng 6 cái chỉ tính vốn 1 cái, lãi
 * hiện cao hơn thật. Bản ghi cũ chưa có baseQuantity (= 0) thì dùng quantity.
 * (Nhánh BigQuery bên dưới chưa sửa được: bảng transaction_items ở đó không có cột này, và routes/sync.ts chưa đẩy dòng hàng nào lên. Nhánh đó
 * cũng chưa trừ hàng khách trả: phiếu trả chưa được đẩy lên.) */
const SL_GOC = 'COALESCE(NULLIF(ti."baseQuantity", 0), ti.quantity)'

/** Báo cáo này mở cho MỌI ô của mục «Báo cáo tổng hợp» (Tồn kho, Khách hàng, Nhân viên…). Giá vốn, lãi trong đó chỉ dành cho người có ô «Giá vốn» /
 *  «Lợi nhuận», hoặc mục «Báo cáo tài chính» — mục đó chính là trang này (29/12/2026, lib/anTruongTheoQuyen). */
const QUYEN_LAI_LO = [...QUYEN_GIA_VON, 'financial_reports.view'] as const

/** Bỏ giá vốn, lãi, nợ nhà cung cấp và mọi tổng cộng chúng vào (lấy tổng trừ các vế còn lại là ra). Doanh thu, chi phí, số đơn, tồn theo giá
 *  bán vẫn đủ. */
const boLaiLo = (d: any) => ({
    ...d,
    pnl: boTruong(d.pnl, 'cogs', 'grossProfit', 'grossMargin', 'operatingProfit', 'netProfit', 'netMargin'),
    balance: { assets: boTruong(d.balance.assets, 'inventoryCost', 'total'), liabilities: {}, equity: {} },
    cashflow: {
        ...boTruong(d.cashflow, 'outflow', 'net'),
        byActivity: { ...d.cashflow.byActivity, operating: boTruong(d.cashflow.byActivity.operating, 'outflow') },
    },
    dailyData: d.dailyData.map((n: any) => boTruong(n, 'cogs')),
    topProducts: d.topProducts.map((p: any) => boTruong(p, 'cost', 'profit', 'margin')),
})

// ═══════════════════════════════════════════════════════════════════════════════
// GET /api/reports/financial?period=thisMonth|lastMonth|3months|6months|year
// ═══════════════════════════════════════════════════════════════════════════════
router.get('/', authMiddleware, requirePermission('reports.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const schema = req.user?.storeSchema || 'default'
        const period = (req.query.period as string) || 'thisMonth'

        /* Ô "Chi nhánh" (06/12/2026, lib/phamViBaoCao). Khoá đệm mang phạm vi: trước đây mọi người cùng cửa hàng dùng CHUNG một
         * bản đệm ⇒ nhân viên chi nhánh phụ có thể nhận số cả cửa hàng do người khác vừa xem. */
        const pv = await phamViBaoCao(req)
        const cacheKey = `${schema}:reports:financial:${khoaPhamVi(pv)}:${period}`
        // Đệm giữ bản đủ, bỏ trường sau khi đọc đệm
        const xemLai = await coQuyen(req, ...QUYEN_LAI_LO)
        const traVe = (kq: any) => res.json(xemLai ? kq : { ...kq, data: boLaiLo(kq.data) })
        const cached = await cacheGet(cacheKey)
        if (cached) return traVe(cached)

        const now = new Date()

        let startDate: Date
        let endDate: Date = now

        switch (period) {
            // Android app gửi today|week|month|year
            case 'today':
                startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate())
                break
            case 'week':
                startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)
                break
            case 'lastMonth': {
                startDate = new Date(now.getFullYear(), now.getMonth() - 1, 1)
                endDate = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999)
                break
            }
            case '3months':
                startDate = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000)
                break
            case '6months':
                startDate = new Date(now.getTime() - 180 * 24 * 60 * 60 * 1000)
                break
            case 'year':
                startDate = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000)
                break
            default:
                startDate = new Date(now.getFullYear(), now.getMonth(), 1)
                break
        }

        const startISO = startDate.toISOString()
        const endISO = endDate.toISOString()

        // Bảng BigQuery không mang chi nhánh ⇒ chọn một chi nhánh thì đọc thẳng CSDL
        if (isBigQueryEnabled() && !pv.id) {
            try {
                const data = await buildReportFromBigQuery(startISO, endISO, period)
                return traVe({ success: true, data, source: 'bigquery' })
            } catch (bqErr: any) {
                console.warn('[Report] BigQuery failed, falling back to Prisma:', bqErr.message)
            }
        }

        const data = await buildReportFromPrisma(prisma, startDate, endDate, period, pv)
        const response = { success: true, data, source: 'prisma' }
        await cacheSet(cacheKey, response, 300)
        traVe(response)
    } catch (err) {
        console.error('Financial report error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// ═══════════════════════════════════════════════════════════════════════════════
// BigQuery report builder
// ═══════════════════════════════════════════════════════════════════════════════
async function buildReportFromBigQuery(startISO: string, endISO: string, period: string) {
    const [pnlResult, expenseResult, dailyResult, paymentResult, topProductsResult, debtResult, prevResult] = await Promise.all([
        queryBQ(`SELECT COUNT(*) as totalOrders, COALESCE(SUM(total),0) as totalRevenue, COALESCE(SUM(discount),0) as totalDiscount, COALESCE(SUM(tax),0) as totalTax FROM transactions WHERE createdAt >= @startDate AND createdAt <= @endDate AND status != 'voided'`, { startDate: startISO, endDate: endISO }),
        queryBQ(`SELECT category, COALESCE(SUM(amount),0) as total FROM expenses WHERE date >= @startDate AND date <= @endDate GROUP BY category`, { startDate: startISO, endDate: endISO }),
        queryBQ(`SELECT FORMAT_DATE('%Y-%m-%d', DATE(t.createdAt)) as date, COALESCE(SUM(t.total),0) as revenue, COUNT(*) as orders, COALESCE(SUM(ti.costPrice*ti.quantity),0) as cogs FROM transactions t LEFT JOIN transaction_items ti ON t.id=ti.transactionId WHERE t.createdAt >= @startDate AND t.createdAt <= @endDate AND t.status != 'voided' GROUP BY date ORDER BY date`, { startDate: startISO, endDate: endISO }),
        queryBQ(`SELECT paymentMethod, COALESCE(SUM(total),0) as amount FROM transactions WHERE createdAt >= @startDate AND createdAt <= @endDate AND status != 'voided' GROUP BY paymentMethod`, { startDate: startISO, endDate: endISO }),
        queryBQ(`SELECT productId, productName as name, COALESCE(SUM(lineTotal),0) as revenue, COALESCE(SUM(quantity),0) as quantity, COALESCE(SUM(costPrice*quantity),0) as cost FROM transaction_items ti JOIN transactions t ON t.id=ti.transactionId WHERE t.createdAt >= @startDate AND t.createdAt <= @endDate AND t.status != 'voided' GROUP BY productId, productName ORDER BY revenue DESC LIMIT 10`, { startDate: startISO, endDate: endISO }),
        queryBQ(`SELECT type, COALESCE(SUM(amount),0) as total FROM debt_entries WHERE createdAt >= @startDate AND createdAt <= @endDate GROUP BY type`, { startDate: startISO, endDate: endISO }),
        (() => {
            const start = new Date(startISO), end = new Date(endISO)
            const dur = end.getTime() - start.getTime()
            const ps = new Date(start.getTime() - dur).toISOString()
            const pe = new Date(start.getTime() - 1).toISOString()
            return queryBQ(`SELECT COALESCE(SUM(total),0) as revenue FROM transactions WHERE createdAt >= @startDate AND createdAt <= @endDate AND status != 'voided'`, { startDate: ps, endDate: pe })
        })(),
    ])

    const pnl = pnlResult[0] || { totalOrders: 0, totalRevenue: 0, totalDiscount: 0, totalTax: 0 }
    const totalCOGS = dailyResult.reduce((s: number, d: any) => s + (d.cogs || 0), 0)
    const grossProfit = pnl.totalRevenue - totalCOGS
    const grossMargin = pnl.totalRevenue > 0 ? (grossProfit / pnl.totalRevenue) * 100 : 0
    const expenseByCategory: Record<string, number> = {}
    let totalExpenses = 0
    expenseResult.forEach((e: any) => { expenseByCategory[e.category] = e.total; totalExpenses += e.total })
    const operatingProfit = grossProfit - totalExpenses
    const netProfit = operatingProfit
    const netMargin = pnl.totalRevenue > 0 ? (netProfit / pnl.totalRevenue) * 100 : 0

    const dailyExpenses = await queryBQ(`SELECT FORMAT_DATE('%Y-%m-%d', DATE(date)) as date, COALESCE(SUM(amount),0) as expense FROM expenses WHERE date >= @startDate AND date <= @endDate GROUP BY date`, { startDate: startISO, endDate: endISO }).catch(() => [] as any[])
    const expByDay: Record<string, number> = {}
    dailyExpenses.forEach((e: any) => { expByDay[e.date] = e.expense })
    const dailyData = dailyResult.map((d: any) => ({ date: d.date, revenue: d.revenue, orders: d.orders, cogs: d.cogs, expense: expByDay[d.date] || 0 }))

    const paymentBreakdown: Record<string, number> = {}
    paymentResult.forEach((p: any) => { paymentBreakdown[p.paymentMethod || 'cash'] = p.amount })
    const topProducts = topProductsResult.map((p: any) => ({ name: p.name, revenue: p.revenue, quantity: p.quantity, cost: p.cost, profit: p.revenue - p.cost, margin: p.revenue > 0 ? ((p.revenue - p.cost) / p.revenue * 100) : 0 }))

    const debtAmt = debtResult.find((d: any) => d.type === 'debt')?.total || 0
    const debtPay = debtResult.find((d: any) => d.type === 'payment')?.total || 0
    const netReceivable = Math.max(0, debtAmt - debtPay)
    const prevRevenue = prevResult[0]?.revenue || 0
    const revenueGrowth = prevRevenue > 0 ? ((pnl.totalRevenue - prevRevenue) / prevRevenue) * 100 : (pnl.totalRevenue > 0 ? 100 : 0)

    const inv = await queryBQ(`SELECT COALESCE(SUM(costPrice*stock),0) as inventoryCost, COALESCE(SUM(sellingPrice*stock),0) as inventoryRetail, COUNT(*) as totalSKUs, COUNTIF(stock<=10 AND stock>=0) as lowStock FROM products_snapshot WHERE snapshotDate=(SELECT MAX(snapshotDate) FROM products_snapshot)`).catch(() => [{ inventoryCost: 0, inventoryRetail: 0, totalSKUs: 0, lowStock: 0 }])
    const invData = inv[0] || { inventoryCost: 0, inventoryRetail: 0, totalSKUs: 0, lowStock: 0 }

    const cashBalance = Math.max(0, pnl.totalRevenue + debtPay - totalExpenses)
    const totalAssets = cashBalance + invData.inventoryCost + netReceivable
    const accountsPayable = 0 // BigQuery: no AP data readily available
    const totalLiabilities = accountsPayable
    const totalEquity = totalAssets - totalLiabilities
    const contributedCapital = totalEquity - netProfit

    return {
        period: { start: startISO, end: endISO, label: period },
        pnl: { revenue: pnl.totalRevenue, discount: pnl.totalDiscount, tax: pnl.totalTax, cogs: totalCOGS, grossProfit, grossMargin, expenses: totalExpenses, expenseByCategory, operatingProfit, netProfit, netMargin },
        balance: {
            assets: { cash: cashBalance, inventoryCost: invData.inventoryCost, inventoryRetail: invData.inventoryRetail, accountsReceivable: netReceivable, total: totalAssets },
            liabilities: { accountsPayable, total: totalLiabilities },
            equity: { retainedEarnings: netProfit, inventoryCapital: contributedCapital, total: totalEquity },
        },
        cashflow: {
            inflow: pnl.totalRevenue + debtPay, outflow: totalExpenses + totalCOGS, net: (pnl.totalRevenue + debtPay) - (totalExpenses + totalCOGS),
            byActivity: { operating: { inflow: pnl.totalRevenue, outflow: totalCOGS }, expenses: { inflow: 0, outflow: totalExpenses }, financing: { inflow: debtPay, outflow: 0 } },
        },
        kpis: { totalOrders: pnl.totalOrders, avgOrderValue: pnl.totalOrders > 0 ? pnl.totalRevenue / pnl.totalOrders : 0, revenueGrowth, totalSKUs: invData.totalSKUs, lowStockCount: invData.lowStock },
        dailyData, paymentBreakdown, topProducts,
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Prisma report builder
// KEY PRINCIPLE: equity = assets - liabilities (always balances by definition)
//
// Aggregations are pushed into SQL so even period=year stops loading all
// transactions+items into the API. Daily granularity for short windows,
// monthly granularity for windows > 90 days (yearly view).
// ═══════════════════════════════════════════════════════════════════════════════
async function buildReportFromPrisma(prisma: any, startDate: Date, endDate: Date, period: string, pv: PhamViBaoCao = CA_CUA_HANG) {
    /* THEO CHI NHÁNH (06/12/2026): $3 = id chi nhánh (NULL = cả cửa hàng) cho mọi câu có kỳ — Transaction, Expense, và
     * TransactionItem / Payment đi qua Transaction; chi nhánh chính gồm dòng không gắn chi nhánh (sqlChiNhanh). Tồn kho = tồn
     * CỦA chi nhánh (sqlTonChiNhanh, cùng định nghĩa thẻ kho). Phải trả NCC theo phiếu nhập của chi nhánh (nhập tập trung ⇒
     * nằm ở chi nhánh chính). Công nợ KHÁCH (DebtEntry) không mang chi nhánh ⇒ chọn một chi nhánh thì trả null và kê trong
     * phamVi.chungCaCuaHang — không mượn số cả cửa hàng, cũng không ghi 0 như thể không ai nợ. */
    const cn = pv.id
    const coCn = !!cn
    const tonCn = sqlTonChiNhanh(pv, '$1', 'p')
    // chi nhánh phụ: chỉ mã đã có dòng tồn ở kho của nó (mã chưa từng chuyển tới không tính là "sắp hết")
    const chiMaCoDong = cn && !pv.laChinh ? 'AND tcn."productId" IS NOT NULL' : ''
    const duration = endDate.getTime() - startDate.getTime()
    const prevStart = new Date(startDate.getTime() - duration)
    const prevEnd = new Date(startDate.getTime() - 1)

    // Switch to monthly buckets when the window exceeds ~90 days, so a 1-year
    // report returns 12 rows instead of 365.
    const bucketUnit = duration > 90 * 24 * 60 * 60 * 1000 ? 'month' : 'day'

    /* HÀNG KHÁCH TRẢ (29/12/2026, chủ shop chọn trừ vào NGÀY TRẢ — lib/hangTraTrongKy): trừ ở tổng, từng ngày / tháng, kỳ trước và danh sách mặt
     * hàng. Số đơn, giảm giá, cách thanh toán giữ theo phiếu bán: đơn vẫn đã bán, khách vẫn đã trả tiền bằng cách đó. */
    const tra = await hangTraTrongKy(prisma, prevStart, endDate, pv)
    const phieuTra = tra.phieu.filter(x => x.luc >= startDate)
    const monTra = tra.mon.filter(x => x.luc >= startDate)

    const [
        pnlRows,
        expenseRows,
        productAggRows,
        productLowStockRows,
        debtRows,
        prevTxRows,
        importReceipts,
        dailyTxRows,
        dailyExpenseRows,
        paymentRows,
        topProductRows,
    ] = await chayTheoDot([
        // Transaction P&L summary + COGS in one query (joined to TransactionItem×Product)
        () => prisma.$queryRawUnsafe(
            `SELECT
                COALESCE(SUM(t.total), 0) AS total_revenue,
                COALESCE(SUM(t.discount), 0) AS total_discount,
                COALESCE(SUM(t.tax), 0) AS total_tax,
                COUNT(DISTINCT t.id) AS total_orders,
                COALESCE((
                    SELECT SUM(p.\"costPrice\" * ${SL_GOC})
                    FROM \"TransactionItem\" ti
                    JOIN \"Transaction\" t2 ON t2.id = ti.\"transactionId\"
                    LEFT JOIN \"Product\" p ON p.id = ti.\"productId\"
                    WHERE t2.\"createdAt\" >= $1 AND t2.\"createdAt\" <= $2 AND t2.status <> 'voided'
                      AND ${sqlChiNhanh('t2."branchId"', '$3')}
                ), 0) AS total_cogs
             FROM \"Transaction\" t
             WHERE t.\"createdAt\" >= $1 AND t.\"createdAt\" <= $2 AND t.status <> 'voided'
               AND ${sqlChiNhanh('t."branchId"', '$3')}`,
            startDate, endDate, cn,
        ),
        () => prisma.$queryRawUnsafe(
            `SELECT category, COALESCE(SUM(amount), 0) AS total
             FROM \"Expense\"
             WHERE date >= $1 AND date <= $2 AND ${sqlChiNhanh('"branchId"', '$3')}
             GROUP BY category`,
            startDate, endDate, cn,
        ),
        // Inventory totals: cost+retail value, SKU count
        () => coCn ? prisma.$queryRawUnsafe(
            `SELECT
                COALESCE(SUM(p.\"costPrice\" * ${tonCn.ton}), 0) AS inventory_cost,
                COALESCE(SUM(p.\"sellingPrice\" * ${tonCn.ton}), 0) AS inventory_retail,
                COUNT(*) AS total_skus
             FROM \"Product\" p
             ${tonCn.noi}
             WHERE (p.\"productType\" <> 'service' OR p.\"productType\" IS NULL) ${chiMaCoDong}`,
            cn,
        ) : prisma.$queryRawUnsafe(
            `SELECT
                COALESCE(SUM(\"costPrice\" * stock), 0) AS inventory_cost,
                COALESCE(SUM(\"sellingPrice\" * stock), 0) AS inventory_retail,
                COUNT(*) AS total_skus
             FROM \"Product\"
             WHERE \"productType\" <> 'service' OR \"productType\" IS NULL`,
        ),
        // Low-stock count (separate so the WHERE doesn't blow away the totals)
        () => coCn ? prisma.$queryRawUnsafe(
            `SELECT COUNT(*) AS low_stock_count
             FROM \"Product\" p
             ${tonCn.noi}
             WHERE (p.\"productType\" <> 'service' OR p.\"productType\" IS NULL) ${chiMaCoDong}
               AND ${tonCn.ton} >= 0 AND ${tonCn.ton} <= 10`,
            cn,
        ) : prisma.$queryRawUnsafe(
            `SELECT COUNT(*) AS low_stock_count
             FROM \"Product\"
             WHERE (\"productType\" <> 'service' OR \"productType\" IS NULL)
               AND stock >= 0 AND stock <= 10`,
        ),
        // Công nợ khách: DebtEntry không mang chi nhánh ⇒ chỉ đọc khi xem cả cửa hàng
        () => coCn ? Promise.resolve(null) : prisma.$queryRawUnsafe(
            `SELECT type, COALESCE(SUM(amount), 0) AS total
             FROM \"DebtEntry\"
             WHERE \"createdAt\" >= $1 AND \"createdAt\" <= $2
             GROUP BY type`,
            startDate, endDate,
        ),
        () => prisma.$queryRawUnsafe(
            `SELECT COALESCE(SUM(total), 0) AS revenue
             FROM \"Transaction\"
             WHERE \"createdAt\" >= $1 AND \"createdAt\" <= $2 AND status <> 'voided'
               AND ${sqlChiNhanh('"branchId"', '$3')}`,
            prevStart, prevEnd, cn,
        ),
        // Accounts payable: unpaid import receipts (all time up to endDate)
        () => prisma.importReceipt.findMany({
            where: { createdAt: { lte: endDate }, AND: [whereChiNhanh(pv)] },
            select: { totalCost: true, status: true },
        }).catch(() => [] as any[]),
        // Daily/monthly transaction buckets — revenue + orders + COGS.
        // COGS is aggregated in its own derived table: a correlated subquery on
        // t."createdAt" is invalid under the outer GROUP BY (Postgres 42803).
        () => prisma.$queryRawUnsafe(
            `SELECT
                -- mui-gio-co-y: d.bucket da cong 7 tieng trong CTE ben duoi roi,
                -- cong them lan nua la day sang ngay hom sau
                to_char(d.bucket, 'YYYY-MM-DD') AS bucket,
                d.revenue,
                d.orders,
                COALESCE(c.cogs, 0) AS cogs
             FROM (
                SELECT date_trunc('${bucketUnit}', t.\"createdAt\" + interval '7 hours') AS bucket,
                       COALESCE(SUM(t.total), 0) AS revenue,
                       COUNT(*) AS orders
                FROM \"Transaction\" t
                WHERE t.\"createdAt\" >= $1 AND t.\"createdAt\" <= $2 AND t.status <> 'voided'
                  AND ${sqlChiNhanh('t."branchId"', '$3')}
                GROUP BY 1
             ) d
             LEFT JOIN (
                SELECT date_trunc('${bucketUnit}', t2.\"createdAt\" + interval '7 hours') AS bucket,
                       SUM(p.\"costPrice\" * ${SL_GOC}) AS cogs
                FROM \"TransactionItem\" ti
                JOIN \"Transaction\" t2 ON t2.id = ti.\"transactionId\"
                LEFT JOIN \"Product\" p ON p.id = ti.\"productId\"
                WHERE t2.\"createdAt\" >= $1 AND t2.\"createdAt\" <= $2 AND t2.status <> 'voided'
                  AND ${sqlChiNhanh('t2."branchId"', '$3')}
                GROUP BY 1
             ) c ON c.bucket = d.bucket
             ORDER BY 1`,
            startDate, endDate, cn,
        ),
        () => prisma.$queryRawUnsafe(
            `SELECT
                to_char(date_trunc('${bucketUnit}', date + interval '7 hours'), 'YYYY-MM-DD') AS bucket,
                COALESCE(SUM(amount), 0) AS expense
             FROM \"Expense\"
             WHERE date >= $1 AND date <= $2 AND ${sqlChiNhanh('"branchId"', '$3')}
             GROUP BY 1
             ORDER BY 1`,
            startDate, endDate, cn,
        ),
        // Payment breakdown — group by payment.type
        () => prisma.$queryRawUnsafe(
            `SELECT pm.type, COALESCE(SUM(pm.amount), 0) AS amount
             FROM \"Payment\" pm
             JOIN \"Transaction\" t ON t.id = pm.\"transactionId\"
             WHERE t.\"createdAt\" >= $1 AND t.\"createdAt\" <= $2 AND t.status <> 'voided'
               AND ${sqlChiNhanh('t."branchId"', '$3')}
             GROUP BY pm.type`,
            startDate, endDate, cn,
        ),
        // Top products — already aggregate-only, top 10. Hàng trả trừ TRƯỚC khi xếp hạng; mặt hàng trả hết thì không lên danh sách
        // (còn dưới 1.000đ là phần lẻ làm tròn lúc hoàn tiền)
        () => prisma.$queryRawUnsafe(
            `SELECT x.ma AS product_id, MAX(x.ten) AS name, SUM(x.tien) AS revenue, SUM(x.sl) AS quantity, SUM(x.von) AS cost
             FROM (
                SELECT ti.\"productId\" AS ma, ti.\"productName\" AS ten, ti.\"lineTotal\" AS tien,
                       ${SL_GOC} AS sl, COALESCE(p.\"costPrice\", 0) * ${SL_GOC} AS von
                FROM \"TransactionItem\" ti
                JOIN \"Transaction\" t ON t.id = ti.\"transactionId\"
                LEFT JOIN \"Product\" p ON p.id = ti.\"productId\"
                WHERE t.\"createdAt\" >= $1 AND t.\"createdAt\" <= $2 AND t.status <> 'voided'
                  AND ${sqlChiNhanh('t."branchId"', '$3')}
                UNION ALL
                SELECT tra.ma, NULL, -tra.tien, -tra.sl, -tra.von
                FROM unnest($4::text[], $5::float8[], $6::float8[], $7::float8[]) AS tra(ma, tien, sl, von)
             ) x
             GROUP BY x.ma
             HAVING SUM(x.sl) > 0 OR SUM(x.tien) >= 1000
             ORDER BY revenue DESC
             LIMIT 10`,
            startDate, endDate, cn, monTra.map(m => m.productId), monTra.map(m => m.tien), monTra.map(m => m.soLuong), monTra.map(m => m.giaVon),
        ),
    ])

    const num = (v: unknown): number => Number(v ?? 0)
    const cong = (ds: number[]): number => ds.reduce((s, v) => s + v, 0)

    // ─── P&L ──────────────────────────────────────────────────────────────────
    const pnl = (pnlRows as any[])[0] || {}
    const totalRevenue = num(pnl.total_revenue) - cong(phieuTra.map(x => x.tien))
    const totalDiscount = num(pnl.total_discount)
    const totalTax = num(pnl.total_tax) - cong(phieuTra.map(x => x.vat))
    const totalOrders = num(pnl.total_orders)
    const totalCOGS = num(pnl.total_cogs) - cong(monTra.map(x => x.giaVon))
    const grossProfit = totalRevenue - totalCOGS
    const grossMargin = totalRevenue > 0 ? (grossProfit / totalRevenue) * 100 : 0

    const expenseByCategory: Record<string, number> = {}
    let totalExpenses = 0
    for (const e of expenseRows as any[]) {
        const cat = e.category || 'Khác'
        const amt = num(e.total)
        expenseByCategory[cat] = (expenseByCategory[cat] || 0) + amt
        totalExpenses += amt
    }
    const operatingProfit = grossProfit - totalExpenses
    const netProfit = operatingProfit
    const netMargin = totalRevenue > 0 ? (netProfit / totalRevenue) * 100 : 0

    // ─── Daily/monthly buckets (already grouped in SQL) ───────────────────────
    const bucketMap: Record<string, { date: string; revenue: number; expense: number; orders: number; cogs: number }> = {}
    for (const row of dailyTxRows as any[]) {
        bucketMap[row.bucket] = {
            date: row.bucket,
            revenue: num(row.revenue),
            orders: num(row.orders),
            cogs: num(row.cogs),
            expense: 0,
        }
    }
    const oNgay = (date: string) => (bucketMap[date] ??= { date, revenue: 0, expense: 0, orders: 0, cogs: 0 })
    for (const row of dailyExpenseRows as any[]) oNgay(row.bucket).expense = num(row.expense)
    const ngayCua = (luc: Date) => bucketUnit === 'month' ? `${ngayVN(luc).slice(0, 7)}-01` : ngayVN(luc)
    for (const x of phieuTra) oNgay(ngayCua(x.luc)).revenue -= x.tien
    for (const x of monTra) if (x.giaVon) oNgay(ngayCua(x.luc)).cogs -= x.giaVon
    const dailyData = Object.values(bucketMap).sort((a, b) => a.date.localeCompare(b.date))

    const paymentBreakdown: Record<string, number> = {}
    for (const row of paymentRows as any[]) {
        if (row.type) paymentBreakdown[row.type] = num(row.amount)
    }

    const topProducts = (topProductRows as any[]).map((p) => {
        const revenue = num(p.revenue)
        const cost = num(p.cost)
        return {
            name: p.name,
            revenue,
            quantity: num(p.quantity),
            cost,
            profit: revenue - cost,
            margin: revenue > 0 ? ((revenue - cost) / revenue) * 100 : 0,
        }
    })

    // ─── Balance Sheet — cốt lõi: equity = assets - liabilities ───────────────
    const productAgg = (productAggRows as any[])[0] || {}
    const inventoryCostValue = num(productAgg.inventory_cost)
    const inventoryRetailValue = num(productAgg.inventory_retail)
    const totalSKUs = num(productAgg.total_skus)
    const lowStockCount = num(((productLowStockRows as any[])[0] || {}).low_stock_count)

    // debtRows null = đang xem một chi nhánh (công nợ khách không tách được) ⇒ hai số null, tổng không cộng chúng
    const debtMap: Record<string, number> = {}
    for (const row of (debtRows as any[] | null) || []) debtMap[row.type] = num(row.total)
    const coCongNo = debtRows != null
    const totalAR = debtMap['debt'] || 0
    const totalARPaid: number | null = coCongNo ? (debtMap['payment'] || 0) : null
    const netReceivable: number | null = coCongNo ? Math.max(0, totalAR - (totalARPaid || 0)) : null
    const cashBalance = Math.max(0, totalRevenue + (totalARPaid || 0) - totalExpenses)
    const totalAssets = cashBalance + inventoryCostValue + (netReceivable || 0)

    // LIABILITIES: phải trả NCC = tổng giá trị đơn nhập chưa hoàn tất
    const accountsPayable = (importReceipts as any[]).reduce((s, r) => {
        if (r.status === 'completed') return s
        return s + (r.totalCost || 0)
    }, 0)
    const totalLiabilities = accountsPayable

    // EQUITY = ASSETS - LIABILITIES (luôn cân bằng theo định nghĩa kế toán)
    const totalEquity = totalAssets - totalLiabilities
    const retainedEarnings = netProfit
    const contributedCapital = totalEquity - retainedEarnings

    // Growth vs previous period
    const prevRevenue = num(((prevTxRows as any[])[0] || {}).revenue) - cong(tra.phieu.filter(x => x.luc < startDate).map(x => x.tien))
    const revenueGrowth = prevRevenue > 0 ? ((totalRevenue - prevRevenue) / prevRevenue) * 100 : (totalRevenue > 0 ? 100 : 0)

    return {
        period: { start: startDate.toISOString(), end: endDate.toISOString(), label: period },
        pnl: { revenue: totalRevenue, discount: totalDiscount, tax: totalTax, cogs: totalCOGS, grossProfit, grossMargin, expenses: totalExpenses, expenseByCategory, operatingProfit, netProfit, netMargin },
        balance: {
            assets: { cash: cashBalance, inventoryCost: inventoryCostValue, inventoryRetail: inventoryRetailValue, accountsReceivable: netReceivable, total: totalAssets },
            liabilities: { accountsPayable, total: totalLiabilities },
            equity: { retainedEarnings, inventoryCapital: contributedCapital, total: totalEquity },
        },
        cashflow: {
            inflow: totalRevenue + (totalARPaid || 0), outflow: totalExpenses + totalCOGS,
            net: (totalRevenue + (totalARPaid || 0)) - (totalExpenses + totalCOGS),
            byActivity: { operating: { inflow: totalRevenue, outflow: totalCOGS }, expenses: { inflow: 0, outflow: totalExpenses }, financing: { inflow: totalARPaid, outflow: 0 } },
        },
        kpis: {
            totalOrders,
            avgOrderValue: totalOrders > 0 ? totalRevenue / totalOrders : 0,
            revenueGrowth,
            totalSKUs,
            lowStockCount,
        },
        dailyData, paymentBreakdown, topProducts,
        phamVi: {
            chiNhanhId: pv.id,
            tenChiNhanh: pv.ten,
            laChiNhanhChinh: pv.laChinh,
            // số KHÔNG tách theo chi nhánh được (null trong báo cáo) — giao diện ghi "tính chung cả cửa hàng"
            chungCaCuaHang: coCongNo ? [] : ['accountsReceivable', 'debtCollected'],
        },
    }
}

export default router
