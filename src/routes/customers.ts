import { Router, Request, Response } from 'express'
import { errorDetail } from '../lib/errorResponse'
import { authMiddleware, getBranchFilter, AuthRequest, getBranchId } from '../middleware/auth'
import { chayTheoDot } from '../lib/poolGuard'
import { requirePermission, coQuyen } from '../middleware/permissionMiddleware'
import { requireRole } from '../middleware/roleMiddleware'
import { validate } from '../middleware/validate'
import { CreateCustomerSchema, UpdateCustomerSchema } from '../schemas'
import { cacheDel } from '../lib/cache'
import { nextCode } from '../lib/codeGenerator'
import { khachNoTheoKiotViet, noTheoKiotViet } from '../lib/noKhachKiotViet'
import { thuNoKhach, huyDongThuNo, loiThuNoChoHttp, LoiThuNo } from '../lib/thuNoKhach'
import { docDaoThuLucBan, docDaoThuNo, chanKhoaSoDaoThu, ghiDaoThu, khoaChuyenNoThuLucBan, type DaoThu } from '../lib/daoThuHoaDon'
import { emitEntityEvent } from '../lib/webhookDispatch'
import { tinhTronBo } from '../lib/diemSucKhoeKhach'
import { COT_HOA_DON_KHACH } from '../lib/hoaDonKhach'
import { traMst, LoiTraMst, boSungTuMst } from '../lib/traMst'
import { docNgayPhieuThu, MA_PHIEU_THU_KV, maTuDongTraNoKV } from '../lib/phieuThuKiotViet'
import { docGioTraNoHoaDon, coChuThanhToanNo } from '../lib/traNoTheoHoaDon'
import { CACH_HOAN_GHI_RO, laPhieuGiamGia, phanTruNoCuaPhieuTra } from '../lib/traHangPhieu'
import { idKhachKhongDau } from '../lib/timKhachKhongDau'

const router = Router()

// Payload gọn cho webhook khách hàng
const customerPayload = (c: any) => ({
    id: c?.id, code: c?.code, name: c?.name, phone: c?.phone ?? null,
    email: c?.email ?? null, address: c?.address ?? null, debt: c?.debt ?? null, groupId: c?.groupId ?? null,
    // Thông tin xuất hoá đơn (09/10/2026) — hệ thống nhận webhook cũng cần để xuất HĐ đúng người mua
    ...Object.fromEntries(COT_HOA_DON_KHACH.map(k => [k, c?.[k] ?? null])),
})

/** Trường xuất HĐ từ body: undefined = không đụng, '' / null = xoá. MST bỏ khoảng trắng. */
function hoaDonTuBody(b: any): Record<string, string | null> {
    const ra: Record<string, string | null> = {}
    for (const k of COT_HOA_DON_KHACH) {
        if (b?.[k] === undefined) continue
        const v = String(b[k] ?? '').trim()
        ra[k] = v ? (k === 'taxCode' ? v.replace(/\s+/g, '') : v) : null
    }
    return ra
}

// ─── GET /api/customers/tra-mst?mst= ─────────────────────────────────────────
// Tra MST → tên + địa chỉ doanh nghiệp cho ô MST ở hồ sơ khách (09/10/2026, lib/traMst).
// Đặt TRƯỚC '/:id' kẻo bị nuốt thành id "tra-mst".
router.get('/tra-mst', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        // 15s: MST không tồn tại VietQR mất ~14,6s mới trả "51" (đo 09/10/2026)
        const kq = await traMst(String(req.query.mst || ''), { timeoutMs: 15000 })
        res.json({ success: true, data: kq })
    } catch (e: any) {
        if (e instanceof LoiTraMst) {
            const ma = e.ma === 'khong_hop_le' ? 400 : e.ma === 'khong_co' ? 404 : e.ma === 'qua_tai' ? 429 : 502
            res.status(ma).json({ success: false, error: e.message, ma: e.ma })
            return
        }
        res.status(500).json({ success: false, error: String(e?.message || e).slice(0, 300) })
    }
})

// ─── Customers CRUD ─────────────────────────────────────────────────────────

// GET /api/customers/stats
router.get('/stats', authMiddleware, requirePermission('customers.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const total = await prisma.customer.count()
        const now = new Date()
        const monthStart = new Date(now.getFullYear(), now.getMonth(), 1)
        const newThisMonth = await prisma.customer.count({ where: { createdAt: { gte: monthStart } } })
        const agg = await prisma.customer.aggregate({ _sum: { debt: true, loyaltyPoints: true } })
        res.json({ success: true, data: { total, newThisMonth, totalDebt: agg._sum.debt || 0, totalPoints: agg._sum.loyaltyPoints || 0 } })
    } catch { res.status(500).json({ success: false, error: 'Internal server error' }) }
})

// GET /api/customers
router.get('/', authMiddleware, requirePermission('customers.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { search, groupId, salesUserId, coNo, page = '1', pageSize = '20' } = req.query

        /* KHÔNG đệm RAM nữa (04/12/2026). Bộ đệm 300 giây cũ chỉ bị xoá khi thêm/sửa khách, còn thu nợ
         * (/pay-debt), bán ghi nợ ở POS và đồng bộ KiotViet thì KHÔNG ⇒ thu nợ xong danh sách vẫn hiện nợ cũ
         * tới 5 phút, dễ thu thêm lần nữa. Prod chạy nhiều bản, không Redis — xoá ở bản này cũng không tới
         * bản kia. Một truy vấn count + findMany trên bảng khách là đủ nhanh. */
        const where: any = {}
        if (search) {
            where.OR = [
                { name: { contains: search as string, mode: 'insensitive' } },
                { phone: { contains: search as string, mode: 'insensitive' } },
                { code: { contains: search as string, mode: 'insensitive' } },
                { email: { contains: search as string, mode: 'insensitive' } },
                // Tìm theo MST / tên đơn vị xuất hoá đơn (09/10/2026)
                { taxCode: { contains: String(search).replace(/\s+/g, '') } },
                { invoiceCompanyName: { contains: search as string, mode: 'insensitive' } },
            ]
            const khongDau = await idKhachKhongDau(prisma, String(search))
            if (khongDau.length) where.OR.push({ id: { in: khongDau } })
        }
        if (groupId) where.groupId = groupId
        if (salesUserId) where.salesUserId = salesUserId
        /* ?coNo=1 — chỉ khách ĐANG NỢ, nợ nhiều lên trước (27/12/2026, hộp «Thu nợ» của app máy tính). Trước đó app phải gọi
         * /debts/summary: kéo trọn phiếu bán + sổ công nợ của cả cửa hàng chỉ để lấy tên và số nợ. `locNo` trong câu trả lời báo
         * máy chủ này có lọc — bản cũ bỏ qua tham số lạ và trả khách bất kỳ. */
        const chiNo = coNo === '1' || coNo === 'true'
        if (chiNo) where.debt = { gt: 0 }

        const pageNum = Math.max(1, parseInt(page as string))
        const size = Math.max(1, Math.min(1000, parseInt(pageSize as string)))
        const skip = (pageNum - 1) * size

        /* Thứ tự có khoá phụ `id` (04/12/2026): khách đổ từ KiotViet/MISA tạo hàng loạt trùng createdAt ⇒ chỉ xếp
         * theo createdAt thì Postgres trả các dòng trùng theo thứ tự tuỳ ý giữa hai lần gọi, trang 2 lặp/bỏ sót
         * khách của trang 1 — trang Đối tác tải trọn danh sách theo nhiều trang nên phải ổn định. */
        const total = await prisma.customer.count({ where })
        const customers = await prisma.customer.findMany({
            where,
            include: { group: true },
            orderBy: chiNo ? [{ debt: 'desc' }, { id: 'asc' }] : [{ createdAt: 'desc' }, { id: 'asc' }],
            skip,
            take: size,
        })
        // Khách có nợ do KiotViet giữ ⇒ giao diện không mời thu nợ ở Kengi (lib/noKhachKiotViet)
        const noKV = await khachNoTheoKiotViet(prisma, customers.map(c => c.id))

        const data = customers.map(c => ({
            ...c,
            lastPurchaseDate: c.lastPurchaseDate?.toISOString(),
            createdAt: c.createdAt.toISOString(),
            updatedAt: c.updatedAt.toISOString(),
            noTheoKiotViet: noKV.has(c.id),
        }))

        res.json({
            success: true,
            data: {
                items: data,
                total,
                page: pageNum,
                pageSize: size,
                totalPages: Math.ceil(total / size),
                ...(chiNo ? { locNo: true } : {}),
            },
        })
    } catch (err: any) {
        console.error('Get customers error:', err)
        res.status(500).json({ success: false, error: 'Internal server error', detail: errorDetail(err) })
    }
})

// GET /api/customers/segments-live — KH kèm chỉ số mua hàng TÍNH SỐNG từ giao dịch
/**
 * Trang Phân Khúc phân loại bằng totalOrders/totalPurchases/lastPurchaseDate
 * trên bảng Customer — nhưng chỉ luồng POS gốc đắp các cột đó, dữ liệu đổ từ
 * KiotViet thì không, nên cả nghìn khách dồn vào "Chưa mua hàng" (đo
 * 11/08/2026 trên HUTI). Cột `tier` cũng không ai ghi (loyalty dùng bảng
 * LoyaltyMember riêng) — VIP vĩnh viễn rỗng.
 *
 * Ở đây tính lại từ bảng Transaction — nguồn sự thật duy nhất, đúng bất kể
 * dữ liệu vào bằng đường nào — và tự xếp hạng theo chi tiêu:
 *   diamond ≥ 100tr · platinum ≥ 50tr · gold ≥ 20tr · silver ≥ 5tr · bronze
 *
 * CHỈ ĐỌC, không ghi ngược vào Customer: cột cũ để nguyên cho tới khi có
 * quyết định backfill riêng.
 */
router.get('/segments-live', authMiddleware, requirePermission('customers.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        /**
         * Lợi nhuận = Σ lineTotal − Σ(số lượng × giá vốn HIỆN TẠI của sản phẩm).
         * TransactionItem không lưu giá vốn tại thời điểm bán nên đây là ước
         * tính theo giá vốn hôm nay — đủ để xếp loại, đừng đem đi quyết toán.
         * Chỉ owner/admin thấy (cùng cổng với lợi nhuận đơn online).
         */
        const laChuCua = ['owner', 'admin'].includes(String((req as any).user?.role || '').toLowerCase())
        const [customers, grp, nam12, gan90, vonRows] = await chayTheoDot([
            () => prisma.customer.findMany({
                select: {
                    id: true, code: true, name: true, phone: true, debt: true,
                    createdAt: true, lastPurchaseDate: true,
                },
            }),
            () => prisma.transaction.groupBy({
                by: ['customerId'],
                where: { customerId: { not: null }, status: { notIn: ['voided', 'returned'] } },
                _count: { _all: true },
                _sum: { total: true },
                _max: { createdAt: true },
                _min: { createdAt: true },   // ngày mua ĐẦU TIÊN — "khách mới tháng" phải đếm theo đây, không theo Customer.createdAt (cửa hàng nhập KiotViet: 593/593 khách "tạo" cùng tháng)
            }),
            // CỬA SỔ 12 THÁNG: xếp hạng theo bình quân tháng gần đây, không phải
            // tổng trọn đời — mua một cục năm ngoái rồi biến mất mà vẫn Kim cương
            // là xếp sai (người dùng chỉnh 11/08/2026, ca 'Mỹ Duyên')
            () => prisma.transaction.groupBy({
                by: ['customerId'],
                where: {
                    customerId: { not: null }, status: { notIn: ['voided', 'returned'] },
                    createdAt: { gte: new Date(Date.now() - 365 * 24 * 60 * 60 * 1000) },
                },
                _count: { _all: true }, _sum: { total: true },
            }),
            // ĐỘ ĐỀU ĐẶN: số đơn 90 ngày gần đây — VIP mà lâu không mua phải lộ ra
            () => prisma.transaction.groupBy({
                by: ['customerId'],
                where: {
                    customerId: { not: null }, status: { notIn: ['voided', 'returned'] },
                    createdAt: { gte: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000) },
                },
                _count: { _all: true },
            }),
            /* PHẢI LÀ HÀM, không phải promise.
             *
             * `chayTheoDot` gọi `f()` trên từng phần tử để tự giới hạn số truy
             * vấn chạy cùng lúc. Bốn phần tử trên đều là `() => prisma...`,
             * riêng phần tử này trước đây là PROMISE (gọi thẳng $queryRawUnsafe
             * rồi .catch) → gọi promise như hàm → `TypeError: f is not a
             * function`, và endpoint 500 với MỌI request. Trang Phân Khúc vì
             * thế trắng ở mọi cửa hàng dù dữ liệu bên dưới vẫn đủ.
             *
             * TypeScript không bắt được vì `(prisma as any)` làm biểu thức
             * thành `any`, mà `any` gán được vào kiểu hàm. */
            laChuCua
                ? () => (prisma as any).$queryRawUnsafe(
                    `SELECT t."customerId" AS cid,
                            SUM(i."lineTotal")::float AS rev,
                            SUM(i."quantity" * COALESCE(p."costPrice", 0))::float AS von,
                            SUM(i."lineTotal") FILTER (WHERE t."createdAt" >= NOW() - INTERVAL '365 days')::float AS rev12,
                            SUM(i."quantity" * COALESCE(p."costPrice", 0)) FILTER (WHERE t."createdAt" >= NOW() - INTERVAL '365 days')::float AS von12
                     FROM "TransactionItem" i
                     JOIN "Transaction" t ON t."id" = i."transactionId"
                     LEFT JOIN "Product" p ON p."id" = i."productId"
                     WHERE t."customerId" IS NOT NULL
                       AND t."status" NOT IN ('voided', 'returned')
                     GROUP BY t."customerId"`,
                ).catch((e: any) => { console.error('segments-live von:', e?.message); return [] })
                : () => Promise.resolve([]),
        ])
        const agg = new Map(grp.map((g: any) => [g.customerId as string, g]))
        /**
         * TUỔI NỢ FIFO TRÊN TOÀN BỘ ĐƠN BÁN, neo vào Customer.debt.
         *
         * KHÔNG dùng status/số-đã-thu của từng đơn: thu nợ qua phiếu thu độc
         * lập không đụng hoá đơn nên "chưa thu" từng đơn là SỐ MA — Thúy An
         * mua đều, nợ 9tr, mà bị dán "Chậm 316d" vì đơn partial ma của 316
         * ngày trước (đo 11/08/2026). Quy ước FIFO: tiền trả cover nợ CŨ
         * trước → nợ còn lại nằm ở các đơn MỚI NHẤT. Đi từ đơn bán mới nhất
         * ngược về, gom đủ Customer.debt thì dừng — mốc dừng là tuổi nợ.
         * Cùng quy ước với trang Công nợ.
         */
        const khachCoNo = customers.filter((c: any) => (c.debt ?? 0) > 0).map((c: any) => c.id)
        const mapNo = new Map<string, Array<{ ngay: Date; soTien: number }>>()
        if (khachCoNo.length) {
            const donBan = await prisma.transaction.findMany({
                where: { customerId: { in: khachCoNo }, status: { notIn: ['voided', 'returned'] } },
                select: { customerId: true, createdAt: true, total: true },
                orderBy: { createdAt: 'desc' },
            })
            for (const t of donBan as any[]) {
                const ds = mapNo.get(t.customerId) || []
                ds.push({ ngay: t.createdAt, soTien: t.total || 0 })
                mapNo.set(t.customerId, ds)
            }
        }
        const tuoiNoFifo = (custId: string, debt: number): { tuoi: number; soDon: number; vuotDon: boolean } => {
            if (debt <= 0) return { tuoi: 0, soDon: 0, vuotDon: false }
            const ds = mapNo.get(custId) || []
            let con = debt, moc: Date | null = null, soDon = 0
            for (const d of ds) {
                moc = d.ngay; soDon++
                con -= d.soTien
                if (con <= 0) break
            }
            // Nợ nhiều hơn tổng đơn bán (dư đầu kỳ không chứng từ): tuổi tính
            // tới đơn cổ nhất có thật, không bịa xa hơn. Không có đơn nào thì
            // không đoán tuổi (0 → 'dungHan', trung tính).
            // `vuotDon` (04/12/2026) báo cho giao diện biết con số tuổi ấy chỉ là MỨC TỐI THIỂU (hoặc không rõ
            // khi 0 đơn) — trước đây trang Đối tác in «0 ngày» như nợ mới cho khách nợ đầu kỳ (đo: cửa hàng
            // đổ từ MISA có 139 khách nợ mà không có một đơn bán nào).
            const vuotDon = con > 0.5
            if (!moc) return { tuoi: 0, soDon: 0, vuotDon }
            return { tuoi: Math.floor((Date.now() - new Date(moc).getTime()) / (24 * 60 * 60 * 1000)), soDon, vuotDon }
        }
        const map90 = new Map(gan90.map((g: any) => [g.customerId as string, g._count?._all ?? 0]))
        const map12 = new Map(nam12.map((g: any) => [g.customerId as string, g]))
        const mapVon = new Map((vonRows as any[]).map((r: any) => [r.cid as string, r]))
        const NGAY = 24 * 60 * 60 * 1000
        const data = customers.map((c: any) => {
            const a: any = agg.get(c.id)
            const totalOrders = a?._count?._all ?? 0
            const totalPurchases = a?._sum?.total ?? 0
            const lanCuoi = a?._max?.createdAt ?? c.lastPurchaseDate
            /**
             * ĐIỂM KHÁCH 0–100, GỘP 5 YẾU TỐ trên cửa sổ 12 tháng — hạng xếp
             * theo điểm, không theo một con số đơn lẻ (người dùng chỉnh
             * 11/08/2026: tổng trọn đời làm 'Mỹ Duyên mua năm ngoái vẫn Kim
             * cương'; một mình doanh thu tháng cũng chưa đủ):
             *   30đ doanh thu BQ tháng (kịch trần ở 10tr/tháng)
             *   25đ lợi nhuận BQ tháng (kịch trần ở 2tr/tháng — tính nội bộ
             *       cho MỌI người để hạng nhất quán, nhưng CHỈ owner/admin
             *       thấy con số lợi nhuận thô)
             *   20đ đều đặn (kịch trần ở 4 đơn/tháng)
             *   15đ mới mua gần đây (≤30 ngày trọn điểm, >180 ngày 0đ)
             *   10đ trả nợ (hết nợ 10, còn nợ đúng hạn 6, treo >30 ngày 0)
             * Diamond ≥80 · Platinum ≥65 · Gold ≥45 · Silver ≥25 · Bronze.
             */
            const t12: any = map12.get(c.id)
            const v: any = mapVon.get(c.id)
            const doanhThuThang = Math.round(((t12?._sum?.total ?? 0) as number) / 12)
            const donThang = Math.round(((t12?._count?._all ?? 0) as number) / 12 * 10) / 10
            const loiThang = v ? Math.round((((v.rev12 || 0) - (v.von12 || 0)) as number) / 12) : 0
            const ngayCuoi = lanCuoi ? Math.floor((Date.now() - new Date(lanCuoi).getTime()) / NGAY) : null
            const diemDoanhThu = Math.min(30, Math.round(doanhThuThang / 10_000_000 * 30))
            const diemLoiNhuan = Math.min(25, Math.max(0, Math.round(loiThang / 2_000_000 * 25)))
            const diemDeuDan = Math.min(20, Math.round(donThang / 4 * 20))
            const diemGanDay = ngayCuoi == null ? 0 : ngayCuoi <= 30 ? 15 : ngayCuoi <= 60 ? 11 : ngayCuoi <= 90 ? 8 : ngayCuoi <= 180 ? 4 : 0
            // thanhToan tính ở dưới nhưng cần cho điểm — tính trước tại đây
            const noFifo = tuoiNoFifo(c.id, c.debt ?? 0)
            const diemThanhToan = (c.debt ?? 0) <= 0 ? 10 : noFifo.tuoi > 30 ? 0 : 6
            const diemKhach = diemDoanhThu + diemLoiNhuan + diemDeuDan + diemGanDay + diemThanhToan
            const tier = diemKhach >= 80 ? 'diamond' : diemKhach >= 65 ? 'platinum' : diemKhach >= 45 ? 'gold' : diemKhach >= 25 ? 'silver' : 'bronze'

            // ── Trả nợ nhanh hay chậm ── (tuổi FIFO tính ở trên, dùng chung với điểm)
            const soDonGhiNo = noFifo.soDon
            const tuoiNoNgay = noFifo.tuoi
            const debt = c.debt ?? 0
            // Hết nợ = tốt, kể cả từng ghi nợ (đã trả xong là khách đàng hoàng).
            // Còn nợ mà đơn treo lâu nhất quá 30 ngày = chậm.
            const thanhToan = debt <= 0 ? 'tot' : tuoiNoNgay > 30 ? 'cham' : 'dungHan'

            // ── Độ đều đặn mua hàng ──
            const donGan90 = map90.get(c.id) ?? 0
            const ngayTuLanCuoi = lanCuoi
                ? Math.floor((Date.now() - new Date(lanCuoi).getTime()) / NGAY)
                : null
            // deu = >=3 đơn/90 ngày · thinhThoang = có mua trong 90 ngày
            // lau = >90 ngày chưa quay lại · chua = chưa mua bao giờ
            const muaDeu = totalOrders === 0 ? 'chua'
                : donGan90 >= 3 ? 'deu'
                    : (ngayTuLanCuoi != null && ngayTuLanCuoi <= 90) ? 'thinhThoang' : 'lau'

            // ── Mua có lời không ── (chỉ chủ cửa hàng thấy)
            const loiNhuan = laChuCua && v ? Math.round((v.rev || 0) - (v.von || 0)) : null
            const bienLoiNhuan = laChuCua && v && v.rev > 0
                ? Math.round(((v.rev - v.von) / v.rev) * 1000) / 10
                : null

            return {
                id: c.id, code: c.code, name: c.name, phone: c.phone,
                debt, totalOrders, totalPurchases, tier,
                soDonGhiNo, tuoiNoNgay, thanhToan,
                // true = có phần nợ đầu kỳ (lớn hơn mọi đơn bán): tuoiNoNgay là MỨC TỐI THIỂU, 0 đơn thì không rõ tuổi
                noDauKy: noFifo.vuotDon,
                donGan90, ngayTuLanCuoi, muaDeu,
                doanhThuThang, donThang,
                diemKhach,
                diem: { doanhThu: diemDoanhThu, loiNhuan: diemLoiNhuan, deuDan: diemDeuDan, ganDay: diemGanDay, thanhToan: diemThanhToan },
                loiNhuanThang: laChuCua && v ? Math.round((((v.rev12 || 0) - (v.von12 || 0)) as number) / 12) : null,
                loiNhuan, bienLoiNhuan,
                createdAt: c.createdAt.toISOString(),
                firstPurchaseDate: a?._min?.createdAt ? new Date(a._min.createdAt).toISOString() : null,
                lastPurchaseDate: lanCuoi ? new Date(lanCuoi).toISOString() : null,
            }
        })
        res.json({ success: true, data })
    } catch (err) {
        console.error('segments-live error:', err)
        res.status(500).json({ success: false, error: 'Không tính được hạng / tuổi nợ của khách — thử lại sau ít phút' })
    }
})

// GET /api/customers/:id
/**
 * GET /customers/financial-overview — BẢNG TỔNG QUAN sức khoẻ tài chính MỌI khách.
 *
 * Chủ shop dùng trang chi tiết kiểu đổi qua 14 khách/3 phút (log 18/08) → cần
 * so sánh nhiều khách một lúc. MỘT truy vấn SQL gộp theo customerId (không lặp
 * N khách × 2 truy vấn — HUTI 415 khách), ghép với Customer.debt (nguồn sự thật).
 *
 * ⚠ KHÔNG có tuổi nợ FIFO ở đây (cần từng phiếu) — chỉ có "nợ bằng mấy tháng
 * mua" tính từ tổng. Bấm vào tên là xuống báo cáo chi tiết mới có FIFO. Nói rõ
 * trên giao diện để không ai đọc cột này thành "tuổi nợ".
 *
 * Cột dấu hiệu (BE quyết, FE chỉ tô): imLau = >2× nhịp mua VÀ ≥14 ngày;
 * giam = tiền 90 ngày < 85% tiền 90 ngày liền trước (có kỳ trước > 0).
 */
router.get('/financial-overview', authMiddleware, requirePermission('customers.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const gioiHan = Math.min(500, Math.max(10, Number(req.query.limit) || 200))
        // Ngày theo giờ VN: cộng 7h rồi lấy date
        const rows: any[] = await (prisma as any).$queryRawUnsafe(`
            WITH ban AS (
                SELECT t."customerId" AS cid,
                       COALESCE(t."transactionDate", t."createdAt") AS ngay,
                       t.total::float8 AS total, t.status,
                       GREATEST(0, t.total - COALESCE(t."amountReceived", 0))::float8 AS con
                FROM "Transaction" t
                WHERE t."customerId" IS NOT NULL AND t.status IN ('completed','partial')
                  AND COALESCE(t."transactionDate", t."createdAt") >= now() - interval '365 days'
            ),
            gom AS (
                SELECT cid,
                       COUNT(*)::int AS "soDon12t",
                       SUM(total)::float8 AS "tien12t",
                       COUNT(DISTINCT (ngay + interval '7 hours')::date)::int AS "soNgayMua",
                       COUNT(DISTINCT to_char(ngay + interval '7 hours', 'YYYY-MM'))::int AS "soThangMua",
                       MAX(ngay) AS "muaCuoi",
                       MIN(ngay) AS "muaDau",
                       SUM(CASE WHEN ngay >= now() - interval '90 days' THEN total ELSE 0 END)::float8 AS "tien90",
                       SUM(CASE WHEN ngay >= now() - interval '180 days' AND ngay < now() - interval '90 days' THEN total ELSE 0 END)::float8 AS "tien90Truoc",
                       SUM(CASE WHEN status = 'partial' THEN 1 ELSE 0 END)::int AS "soPhieuTreo",
                       SUM(CASE WHEN status = 'partial' THEN con ELSE 0 END)::float8 AS "tienTreo"
                FROM ban GROUP BY cid
            )
            SELECT c.id, c.name, c.code, c.phone, c.debt::float8 AS "duNo", c."totalOrders",
                   COALESCE(g."soDon12t", 0) AS "soDon12t", COALESCE(g."tien12t", 0) AS "tien12t",
                   COALESCE(g."soNgayMua", 0) AS "soNgayMua", COALESCE(g."soThangMua", 0) AS "soThangMua",
                   g."muaCuoi", g."muaDau",
                   COALESCE(g."tien90", 0) AS "tien90", COALESCE(g."tien90Truoc", 0) AS "tien90Truoc",
                   COALESCE(g."soPhieuTreo", 0) AS "soPhieuTreo", COALESCE(g."tienTreo", 0) AS "tienTreo"
            FROM "Customer" c
            LEFT JOIN gom g ON g.cid = c.id
            -- LEFT JOIN (rà soát độc lập 19/08/2026): INNER JOIN làm vế c.debt > 0 vô hiệu — khách CÓ NỢ mà không
            -- mua trong 365 ngày (nhóm rủi ro nhất) biến mất khỏi "tổng quan MỌI khách" trong khi Công Nợ vẫn thấy.
            WHERE COALESCE(g."soDon12t", 0) > 0 OR c.debt > 0
            ORDER BY c.debt DESC, COALESCE(g."tien12t", 0) DESC
            LIMIT ${gioiHan}
        `)
        /* ĐIỂM + TUỔI NỢ FIFO cho từng dòng — đi qua ĐÚNG chuỗi tính của báo cáo
         * chi tiết (tinhTronBo, kỳ 12 tháng) để hai màn hình ra CÙNG MỘT con
         * điểm. Tải phiếu của các khách trong danh sách bằng MỘT truy vấn rồi
         * gom trong bộ nhớ; mỗi khách giữ tối đa 2000 phiếu mới nhất — đúng
         * `take` của endpoint chi tiết. Đo thời gian để biết giá phải trả. */
        const t0 = Date.now()
        const ids: string[] = rows.map((r: any) => String(r.id))
        const TRAN_DONG = 60_000
        const phieuTatCa: any[] = ids.length === 0 ? [] : await prisma.transaction.findMany({
            where: { customerId: { in: ids }, status: { in: ['completed', 'partial'] } },
            select: { id: true, customerId: true, total: true, status: true, transactionDate: true, createdAt: true, amountReceived: true },
            orderBy: { createdAt: 'desc' },
            take: TRAN_DONG,
        })
        if (phieuTatCa.length >= TRAN_DONG) {
            console.warn(`[financial-overview] chạm trần ${TRAN_DONG} phiếu — khách xếp cuối có thể thiếu phiếu cũ, điểm lệch với báo cáo chi tiết`)
        }
        const theoKhach = new Map<string, any[]>()
        for (const p of phieuTatCa) {
            const k = String(p.customerId)
            let arr = theoKhach.get(k)
            if (!arr) { arr = []; theoKhach.set(k, arr) }
            if (arr.length < 2000) arr.push({
                id: p.id, total: Number(p.total) || 0, status: String(p.status),
                transactionDate: p.transactionDate, createdAt: p.createdAt, daTra: Number(p.amountReceived) || 0,
            })
        }
        const homNay = new Date()
        const nay = Date.now()
        const NGAY = 86_400_000
        const items = rows.map((r: any) => {
            const tb = tinhTronBo(theoKhach.get(String(r.id)) || [], Number(r.duNo) || 0, homNay, 12, Number(r.totalOrders) || 0)
            const muaCuoi = r.muaCuoi ? new Date(r.muaCuoi) : null
            const muaDau = r.muaDau ? new Date(r.muaDau) : null
            const ngayTuLanCuoi = muaCuoi ? Math.max(0, Math.floor((nay - muaCuoi.getTime()) / NGAY)) : null
            const nhip = (muaDau && muaCuoi && r.soNgayMua >= 2)
                ? Math.round((muaCuoi.getTime() - muaDau.getTime()) / NGAY / (r.soNgayMua - 1) * 10) / 10 : null
            const imLau = nhip !== null && ngayTuLanCuoi !== null && ngayTuLanCuoi >= 14 && ngayTuLanCuoi > 2 * nhip
            const tbThang = r.soThangMua > 0 ? r.tien12t / r.soThangMua : 0
            const duNo = Number(r.duNo) || 0
            const noBangMayThang = tbThang > 0 && duNo > 0 ? Math.round(duNo / tbThang * 10) / 10 : null
            const xuHuong = r.tien90Truoc > 0 ? Math.round((r.tien90 - r.tien90Truoc) / r.tien90Truoc * 1000) / 1000 : null
            const nhanXuHuong = xuHuong === null ? 'chua-du' : xuHuong > 0.15 ? 'tang' : xuHuong < -0.15 ? 'giam' : 'on-dinh'
            return {
                id: r.id, ten: r.name, ma: r.code, sdt: r.phone,
                duNo, soDon12t: r.soDon12t, tien12t: Math.round(r.tien12t), tbThang: Math.round(tbThang),
                ngayTuLanCuoi, nhipMua: nhip, imLau,
                tien90: Math.round(r.tien90), tien90Truoc: Math.round(r.tien90Truoc), xuHuong, nhanXuHuong,
                noBangMayThang,
                /* Phiếu treo THÔ — sổ 0 mà treo > 0 là khách trả gộp (không phải nợ); chỉ để tham khảo */
                soPhieuTreo: r.soPhieuTreo, tienTreo: Math.round(r.tienTreo),
                phieuTreoKhongPhaiNo: duNo <= 0 && r.soPhieuTreo > 0,
                // Từ chuỗi tính chung — KHỚP báo cáo chi tiết
                xepHang: tb.hoSo.xepHang,
                ngayNoLauNhat: tb.hoSo.ngayNoLauNhat,
                diem: tb.diem.tong, hang: tb.diem.hang, nhanDiem: tb.diem.nhan, biChanTran: tb.diem.biChanTran, doTinCay: tb.diem.doTinCay,
            }
        })
        const mat = Date.now() - t0
        if (mat > 1500) console.warn(`[financial-overview] tính điểm ${items.length} khách / ${phieuTatCa.length} phiếu mất ${mat}ms — cân nhắc tách endpoint`)
        res.json({ success: true, data: { items, tong: items.length, gioiHan, soPhieuTai: phieuTatCa.length, msTinh: mat } })
    } catch (err: any) {
        console.error('[financial-overview]', err?.message || err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})


router.get('/:id', authMiddleware, requirePermission('customers.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        // Check if path is "groups" — handle customer-groups route
        if (req.params.id === 'groups') {
            return res.redirect('/api/customer-groups')
        }

        const customer = await prisma.customer.findFirst({
            where: { id: String(req.params.id) },
            include: { group: true },
        })

        if (!customer) {
            res.status(404).json({ success: false, error: 'Không tìm thấy khách — có thể đã bị xoá' })
            return
        }

        /* Số liệu tính SỐNG từ đơn CỦA khách này (customerId) — cùng luật với /segments-live mà danh sách đang
         * hiện (04/12/2026). Bản cũ gom thêm đơn theo TÊN và SĐT gõ tay ⇒ khách tên «Anh Tuấn» được cộng cả đơn
         * của mọi «Anh Tuấn» khác (kể cả đơn đã gắn khách khác), và đếm số đơn có cả đơn đã trả ⇒ chi tiết lệch
         * danh sách. Ba truy vấn chạy NỐI TIẾP: pool mỗi cửa hàng ở prod chỉ có 1 kết nối. */
        const cuaKhach = { customerId: customer.id, status: { notIn: ['voided', 'returned'] } }
        const txAgg = await prisma.transaction.aggregate({ where: cuaKhach, _sum: { total: true } })
        const txCount = await prisma.transaction.count({ where: cuaKhach })
        const lastTx = await prisma.transaction.findFirst({
            where: cuaKhach,
            orderBy: { createdAt: 'desc' },
            select: { createdAt: true },
        })

        res.json({
            success: true,
            data: {
                ...customer,
                totalPurchases: txAgg._sum.total || 0,
                totalOrders: txCount,
                lastPurchaseDate: lastTx?.createdAt?.toISOString() || customer.lastPurchaseDate?.toISOString(),
                createdAt: customer.createdAt.toISOString(),
                updatedAt: customer.updatedAt.toISOString(),
                noTheoKiotViet: await noTheoKiotViet(prisma, customer.id),
            },
        })
    } catch (err) {
        console.error('Get customer error:', err)
        res.status(500).json({ success: false, error: 'Không đọc được thông tin khách — thử lại sau ít phút' })
    }
})

// GET /api/customers/:id/purchases
router.get('/:id/purchases', authMiddleware, requirePermission('customers.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const custId = String(req.params.id)

        /* Chỉ đơn gắn đúng khách này (04/12/2026) — bản cũ gom cả đơn trùng TÊN/SĐT của người khác.
         * Tối đa 200 đơn mới nhất (trước 50); giao diện báo rõ khi chạm trần. Trạng thái giữ đúng nghĩa:
         * bán chịu ('partial') không còn hiện «Hoàn thành», đơn trả hàng không còn hiện «Đã huỷ». */
        const transactions = await prisma.transaction.findMany({
            where: { customerId: custId },
            orderBy: { createdAt: 'desc' },
            take: 200,
            select: {
                id: true, receiptNumber: true, createdAt: true, transactionDate: true, total: true, status: true,
                _count: { select: { items: true } },
            },
        })

        const purchases = transactions.map(t => ({
            id: t.id,
            orderId: t.receiptNumber,
            customerId: custId,
            date: (t.transactionDate ?? t.createdAt).toISOString(),
            items: t._count.items,
            total: t.total,
            status: t.status === 'voided' ? 'cancelled'
                : t.status === 'returned' ? 'returned'
                    : t.status === 'partial' ? 'partial'
                        : 'completed',
        }))

        res.json(purchases)
    } catch (err) {
        console.error('Customer purchases error:', err)
        res.status(500).json({ success: false, error: 'Không đọc được đơn mua của khách — thử lại sau ít phút' })
    }
})

// GET /api/customers/:id/prices/:productId
router.get('/:id/prices/:productId', authMiddleware, requirePermission('customers.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const custId = String(req.params.id)
        const prodId = String(req.params.productId)

        const customer = await prisma.customer.findFirst({ where: { id: custId }, select: { name: true, phone: true } })

        /* Đơn CỦA khách này (04/12/2026): bản cũ gom cả đơn theo TÊN/SĐT ⇒ «giá đã bán cho khách» lẫn giá bán cho
         * mọi khách trùng tên (kể cả đơn đã gắn khách khác). Tên/SĐT chỉ còn dùng cho đơn CHƯA gắn khách nào
         * (đơn cũ gõ tên tay); bỏ đơn đã huỷ. */
        const whereConditions: any[] = [{ customerId: custId }]
        if (customer?.name) whereConditions.push({ customerId: null, customerName: customer.name })
        if (customer?.phone) whereConditions.push({ customerId: null, customerPhone: customer.phone })

        const transactions = await prisma.transaction.findMany({
            where: {
                OR: whereConditions,
                status: { not: 'voided' },
                items: { some: { productId: prodId } }
            },
            orderBy: { createdAt: 'desc' },
            take: 50,
            select: {
                id: true,
                receiptNumber: true,
                createdAt: true,
                items: {
                    where: { productId: prodId },
                    select: { unitPrice: true }
                }
            }
        })

        const prices: { price: number; date: Date; receiptNumber: string }[] = []
        const seen = new Set<number>()

        for (const tx of transactions) {
            if (!tx.items || tx.items.length === 0) continue;
            for (const item of tx.items) {
                if (!seen.has(item.unitPrice)) {
                    seen.add(item.unitPrice)
                    prices.push({
                        price: item.unitPrice,
                        date: tx.createdAt,
                        receiptNumber: tx.receiptNumber
                    })
                    if (prices.length >= 5) break
                }
            }
            if (prices.length >= 5) break
        }

        res.json({ success: true, data: prices })
    } catch (err) {
        console.error('Customer product prices error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})


// GET /api/customers/:id/debt-history — Build debt movement history from transactions + DebtEntry
/**
 * Tách thành hàm để /admin/debt-trace tái hiện ĐÚNG con số mà nút In hoá đơn
 * sẽ ra (FE tính "nợ cũ" = balance − amount của dòng Bán hàng). Truy lỗi mà
 * chép lại thuật toán ở chỗ khác là truy một bản sao, không phải thứ đang chạy.
 */
export async function buildDebtHistory(prisma: any, custId: string): Promise<{
    customer: { name: string | null; phone: string | null; debt: number } | null
    history: any[]
}> {
    {
        const customer = await prisma.customer.findFirst({
            where: { id: custId },
            select: { name: true, phone: true, debt: true },
        })
        if (!customer) {
            return { customer: null, history: [] }
        }

        // 1. Get ALL transactions for this customer
        // Ưu tiên match theo customerId; chỉ fallback name/phone cho giao dịch cũ
        // CHƯA gắn customerId — tránh dính giao dịch của khách khác trùng tên/SĐT.
        const whereConditions: any[] = [{ customerId: custId }]
        if (customer.name) whereConditions.push({ customerId: null, customerName: customer.name })
        if (customer.phone) whereConditions.push({ customerId: null, customerPhone: customer.phone })

        const transactions = await prisma.transaction.findMany({
            where: { OR: whereConditions },
            include: { payments: true },
            orderBy: { createdAt: 'asc' },
        })

        // 2. Get DebtEntry records
        const debtEntries = await prisma.debtEntry.findMany({
            where: { customerId: custId },
            orderBy: { createdAt: 'asc' },
        })

        // AuditLog source removed — Payment records cover pay_debt events

        console.log(`[debt-history] Customer ${custId}: ${transactions.length} txs, ${debtEntries.length} entries`)

        interface DebtHistoryItem {
            id: string
            code: string
            date: string
            type: 'sale' | 'payment' | 'debt' | 'manual_payment' | 'return'
            label: string
            amount: number
            balance: number
            /** 'kiotviet' = chứng từ đồng bộ từ KiotViet — huỷ bên KiotViet, không huỷ ở đây */
            nguon?: 'kiotviet'
            /** Dòng này là một phiếu thu «Thu nợ» của Sổ quỹ (04/12/2026) — mã giống mã ở Sổ quỹ / Dòng tiền */
            soQuy?: true
            /** id hoá đơn (Transaction) mà dòng này nằm TRỌN trên đó: bán hàng, trả cả phiếu, thu lúc bán, thu nợ theo
             *  hoá đơn, phiếu thu / phiếu trả KiotViet chỉ thuộc một hoá đơn. Không có = không gắn đúng một hoá đơn nào
             *  (phiếu thu chia nhiều hoá đơn, phiếu thu sổ quỹ, ghi nợ tay, dư đầu kỳ). App PC bấm dòng mở hoá đơn này
             *  (05/12/2026) — đừng suy ngược từ mã PT…: mã tự đánh của dòng tay có thể trùng số với một hoá đơn. */
            hoaDonId?: string
        }

        const history: DebtHistoryItem[] = []
        let ptCounter = 0 // Counter for PT (Phiếu Thu) codes

        /* PHIẾU THU KIOTVIET THEO ĐÚNG NGÀY TRẢ (23/10/2026, lib/phieuThuKiotViet.ts).
         * KiotViet phân bổ một phiếu thu (TT…) vào nhiều hoá đơn cũ; đồng bộ ghi từng phần thành
         * Payment trên các hoá đơn đó, mà Payment KHÔNG có cột ngày — nên trước đây phần tiền nằm
         * ở ngày HOÁ ĐƠN, gộp vào dòng "PT<số HĐ>". Mã nào đã biết ngày thật (bảng PhieuThuKV) thì
         * gom mọi phần phân bổ của mã đó thành MỘT dòng đúng ngày, mang đúng mã KiotViet — khớp
         * màn "Nợ cần thu từ khách" bên KiotViet. Chưa biết ngày thì hiện như cũ. Tổng không đổi. */
        const maKV = new Set<string>()
        for (const t of transactions) {
            for (const p of t.payments) {
                const ref = String(p.reference || '')
                if (p.type !== 'credit' && MA_PHIEU_THU_KV.test(ref)) maKV.add(ref)
            }
        }
        const ngayKV = await docNgayPhieuThu(prisma, [...maKV])
        // phieu = các hoá đơn mang phần của mã đó — đúng MỘT hoá đơn thì dòng gom mới gắn hoaDonId
        const theoMaKV = new Map<string, { amount: number; date: string; phieu: Set<string> }>()

        /* LẦN TRẢ NỢ THEO HOÁ ĐƠN ĐÚNG NGÀY TRẢ (05/12/2026, lib/traNoTheoHoaDon.ts). Payment không có cột ngày ⇒ trước đây
         * mọi lần trả nợ theo hoá đơn nằm ở NGÀY HOÁ ĐƠN, dư nợ chạy sai thứ tự; tham chiếu gõ tay còn bị gộp vào dòng thu
         * lúc bán. Giờ thật = giờ bút toán COLLECT-<HĐ>-<payment.id> (cùng nguồn với Dòng Tiền). Chỉ đổi NGÀY và tách dòng:
         * id, số tiền, hoaDonId, tổng và số dư cuối giữ nguyên. Không có bút toán / đọc hỏng ⇒ như cũ (ngày hoá đơn). */
        let gioTraNo = new Map<string, Date>()
        try {
            gioTraNo = await docGioTraNoHoaDon(prisma, transactions.filter((t: any) => t.status !== 'voided'))
        } catch (e) {
            console.error(`[debt-history] Customer ${custId}: không đọc được giờ trả nợ theo hoá đơn — các lần trả nợ giữ ngày hoá đơn:`, e)
        }
        const laTraNo = (p: any) => coChuThanhToanNo(p) || gioTraNo.has(p.id)

        /* PHIẾU TRẢ LẬP Ở GIAO DỊCH / QUẦY (28/12/2026; PUT /transactions/:id/return, lib/traHangPhieu.ts). Trước đây trả cả phiếu là một dòng
         * trừ TRỌN tổng phiếu, trả bớt thì không có dòng nào; phần lệch dồn vào dư nợ đầu kỳ ⇒ cột dư nợ, và «Nợ cũ» in trên hoá đơn, sai ở mọi
         * dòng trước lần trả: thấp đi đúng số đã trừ nợ, hoặc cao lên đúng số tiền đã chi lại khách. Nay mỗi phiếu trả một dòng theo giá trị
         * hàng, tiền chi lại khách một dòng ngược dấu ⇒ cộng lại đúng bằng phần đã trừ vào nợ.
         * Phiếu trả không ghi rõ cách hoàn (lập trước 02/12/2026) thì không biết đã trừ nợ bao nhiêu ⇒ giữ dòng «trả cả phiếu» như cũ. */
        const idDaTraHang = transactions.filter((t: any) => t.returnedAt && t.status !== 'voided').map((t: any) => t.id)
        const traQuay: any[] = idDaTraHang.length === 0 ? [] : await prisma.returnOrder.findMany({
            where: { transactionId: { in: idDaTraHang }, status: 'completed', refundMethod: { in: CACH_HOAN_GHI_RO } },
            select: { id: true, code: true, totalRefund: true, refundAmount: true, refundMethod: true, createdAt: true, transactionId: true },
        })
        const coPhieuTra = new Set(traQuay.filter((r: any) => !laPhieuGiamGia(r.code)).map((r: any) => String(r.transactionId)))

        // Helper: generate PT code from receipt number or sequential
        const makePTCode = (receiptNumber?: string) => {
            ptCounter++
            if (receiptNumber) {
                // HD026877 → PT026877
                const digits = receiptNumber.replace(/\D/g, '')
                if (digits) return `PT${digits}`
            }
            return `PT${String(ptCounter).padStart(5, '0')}`
        }

        for (const t of transactions) {
            // Skip voided transactions
            if (t.status === 'voided') continue

            // Đơn trả hàng: KHÔNG continue — vẫn ghi entry bán hàng + các phiếu thu
            // của chính đơn đó như đơn thường (continue làm mất chúng → running
            // balance âm giả), chỉ THÊM entry "Trả hàng"; sort theo thời gian ở
            // cuối lo thứ tự. Có phiếu trả ghi rõ cách hoàn thì dòng trả lấy theo
            // từng phiếu trả (traQuay, dưới vòng lặp), không có mới dùng total.
            if (t.status === 'returned' && !coPhieuTra.has(String(t.id))) {
                const digits = t.receiptNumber?.replace(/\D/g, '') || ''
                history.push({
                    id: `${t.id}-return`,
                    code: `TH${digits || String(++ptCounter).padStart(5, '0')}`,
                    date: ((t as any).returnedAt || (t as any).updatedAt || t.createdAt).toISOString(),
                    type: 'return',
                    label: 'Trả hàng',
                    amount: -t.total,
                    balance: 0,
                    hoaDonId: t.id,
                })
            }

            // ── 1. "Bán hàng" entry: total invoice amount (increases debt)
            if (t.total > 0) {
                history.push({
                    id: t.id,
                    code: t.receiptNumber,
                    date: t.createdAt.toISOString(),
                    type: 'sale',
                    label: 'Bán hàng',
                    amount: t.total,
                    balance: 0,
                    hoaDonId: t.id,
                })
            }

            // ── 2. "Phiếu thu lúc bán": payments at time of sale
            //    = all payments that are NOT credit AND NOT một lần trả nợ theo hoá đơn (mục 3)
            const salePayments = t.payments.filter((p: any) => p.type !== 'credit' && !laTraNo(p))
            // Phần là phiếu thu KiotViet đã biết ngày ⇒ dồn về dòng của chính mã đó (xem khối trên)
            const conLaiLucBan: any[] = []
            for (const p of salePayments) {
                const ngay = ngayKV.get(String(p.reference || ''))
                if (!ngay) { conLaiLucBan.push(p); continue }
                const g = theoMaKV.get(p.reference) ?? { amount: 0, date: ngay.toISOString(), phieu: new Set<string>() }
                g.amount += p.amount
                g.phieu.add(t.id)
                theoMaKV.set(p.reference, g)
            }
            const saleReceived = conLaiLucBan.reduce((sum: number, p: any) => sum + p.amount, 0)
            if (saleReceived > 0) {
                history.push({
                    id: `${t.id}-receipt`,
                    code: makePTCode(t.receiptNumber),
                    date: t.createdAt.toISOString(),
                    type: 'payment',
                    label: 'Phiếu thu',
                    amount: -saleReceived,
                    balance: 0,
                    hoaDonId: t.id,
                })
            }

            // ── 3. "Phiếu thu trả nợ": mỗi lần trả nợ theo hoá đơn một dòng — chữ «Thanh toán nợ» HOẶC có bút toán
            //    COLLECT-<HĐ>-<payment.id> (tham chiếu gõ tay); ngày = giờ bút toán, không có thì ngày hoá đơn như cũ
            const debtPaymentRecords = t.payments.filter(laTraNo)
            for (const dp of debtPaymentRecords) {
                if (dp.amount <= 0) continue
                history.push({
                    id: dp.id,
                    code: makePTCode(t.receiptNumber),
                    date: (gioTraNo.get(dp.id) ?? t.createdAt).toISOString(),
                    type: 'payment',
                    label: 'Phiếu thu',
                    amount: -dp.amount,
                    balance: 0,
                    hoaDonId: t.id,
                })
            }
        }

        /* Nợ khách chỉ trừ tới 0: khách đã trả nợ bằng «Thu nợ» theo khách thì phiếu vẫn còn ghi nợ, phiếu trả vẫn ghi trừ nợ, mà nợ khách không
         * giảm thêm đồng nào. Số trừ THẬT nằm ở dòng sổ nợ của phiếu trả (ghi cùng giao dịch); phần hụt một dòng riêng, kẻo nó dồn vào dư nợ
         * đầu kỳ và «Nợ cũ» của mọi phiếu trước đó cao lên đúng số ấy. */
        const daTruNo = new Map<string, number>()
        for (const e of debtEntries) {
            const ma = e.type === 'return' ? /^(?:Trả hàng theo|Giảm giá) HĐ .+ \((\S+)\)$/.exec(String(e.description || ''))?.[1] : undefined
            if (ma) daTruNo.set(ma, (daTruNo.get(ma) || 0) + (Number(e.amount) || 0))
        }
        const phieuCuaKhach = new Set(transactions.filter((t: any) => t.customerId === custId).map((t: any) => String(t.id)))
        for (const r of traQuay) {
            const giaTri = Math.round(Number(r.totalRefund) || 0)
            const truNo = phanTruNoCuaPhieuTra(r)
            const tienChi = giaTri - truNo
            const khongTru = phieuCuaKhach.has(String(r.transactionId)) ? Math.round(truNo - (daTruNo.get(r.code) || 0)) : 0
            const chung = { code: r.code, date: new Date(r.createdAt).toISOString(), type: 'return' as const, balance: 0, hoaDonId: String(r.transactionId) }
            const giamGia = laPhieuGiamGia(r.code)
            if (giaTri > 0) history.push({ id: `tra-${r.id}`, label: giamGia ? 'Giảm giá hàng bán' : 'Trả hàng', amount: -giaTri, ...chung })
            if (tienChi > 0) history.push({ id: `tra-${r.id}-chi`, label: giamGia ? 'Hoàn tiền giảm giá' : 'Hoàn tiền trả hàng', amount: tienChi, ...chung })
            if (khongTru > 0) history.push({ id: `tra-${r.id}-het`, label: 'Khách hết nợ, không trừ', amount: khongTru, ...chung })
        }

        // ❌ AuditLog source REMOVED — already covered by Payment records above

        // Phiếu thu LÚC BÁN của KiotViet mang mã TTHD + số hoá đơn; giờ của nó có khi sớm hơn hoá đơn
        // vài giây ⇒ đứng trước chính hoá đơn và làm dòng dư nợ âm giả. Kéo về đúng giờ hoá đơn — sắp xếp
        // ổn định giữ dòng bán (đẩy vào trước) đứng trên.
        const gioHoaDon = new Map<string, string>()
        for (const t of transactions) if (t.status !== 'voided') gioHoaDon.set(String(t.receiptNumber), t.createdAt.toISOString())
        for (const [ma, g] of theoMaKV) {
            if (g.amount === 0) continue
            const gioHd = ma.startsWith('TTHD') ? gioHoaDon.get(`HD${ma.slice(4)}`) : undefined
            if (gioHd && new Date(g.date).getTime() < new Date(gioHd).getTime()) g.date = gioHd
            history.push({
                id: `kv-${ma}`,
                code: ma,
                date: g.date,
                type: 'payment',
                label: 'Phiếu thu',
                amount: -g.amount,
                balance: 0,
                nguon: 'kiotviet',
                ...(g.phieu.size === 1 ? { hoaDonId: [...g.phieu][0] } : {}),
            })
        }

        /* PHIẾU TRẢ HÀNG ĐỒNG BỘ TỪ KIOTVIET (23/10/2026). syncReturns chỉ tạo ReturnOrder — không có
         * DebtEntry, không đổi phiếu bán — nên trước đây lịch sử không có dòng này trong khi KiotViet trừ
         * nó vào nợ. Đo /returns HUTI 23/10/2026: 100/100 phiếu gần nhất totalPayment = 0, tức trả hàng
         * TRỪ THẲNG vào nợ. syncReturns ghi refundAmount = totalPayment khi KV CÓ trả tiền mặt (phần
         * chênh trừ nợ), bằng tổng khi không trả — trường hợp trả hết bằng tiền mặt vì thế không phân
         * biệt được với trừ nợ toàn bộ; dữ liệu thật chưa thấy ca đó.
         * Phiếu trả TẠO TẠI KENGI (returns.ts) đã có DebtEntry 'return' — chỉ đọc phiếu 'Nhập từ KiotViet'
         * để không đếm đôi. */
        const traKV: any[] = await prisma.returnOrder.findMany({
            where: {
                reason: 'Nhập từ KiotViet',
                status: 'refunded',
                OR: [
                    { transactionId: { in: transactions.map((t: any) => t.id) } },
                    ...(customer.name ? [{ transactionId: null, customerName: customer.name }] : []),
                ],
            },
            select: { id: true, code: true, totalRefund: true, refundAmount: true, createdAt: true, transactionId: true },
        })
        for (const r of traKV) {
            const tong = Number(r.totalRefund) || 0
            const tienMat = Number(r.refundAmount) || 0
            const truNo = tienMat > 0 && tienMat < tong ? tong - tienMat : tong
            if (truNo <= 0) continue
            history.push({
                id: `kv-tra-${r.id}`,
                code: r.code,
                date: new Date(r.createdAt).toISOString(),
                type: 'return',
                label: 'Trả hàng',
                amount: -truNo,
                balance: 0,
                nguon: 'kiotviet',
                ...(r.transactionId ? { hoaDonId: String(r.transactionId) } : {}),
            })
        }

        // From DebtEntry records.
        // Các entry TỰ ĐỘNG sinh từ luồng hóa đơn (bán chịu POS, thu nợ theo HĐ,
        // trả hàng theo HĐ, hủy đơn, hủy phiếu thu) phải BỎ QUA ở đây — phía
        // transaction/payment phía trên đã thể hiện đúng các phát sinh đó, đếm
        // thêm entry là double-count. Entry thủ công / phiếu thu độc lập vẫn tính.
        const TX_LINKED_ENTRY = [
            /^Nợ từ HĐ /,
            /^Thanh toán nợ HĐ /,
            /^Trả hàng theo HĐ /,
            /^Giảm giá HĐ .+ \(GG-\S+\)$/,   // lib/giamGiaHangBan
            /^Huỷ phiếu (?:trả|giảm giá) \S+ - HĐ /,   // lib/huyPhieuTraBan: phiếu đã huỷ không còn dòng nào ở trên, khoản trừ nợ của nó cũng bỏ qua
            /^Hủy đơn .+ - xóa nợ$/,
            /^Hủy phiếu thu( nợ)? HĐ /,
        ]
        /* Phiếu thu «Thu nợ» lập ở Sổ quỹ / trang Đối tác (DebtEntry «Thu nợ - phiếu thu <id>»): hiện ĐÚNG mã mà Sổ quỹ
         * và Dòng tiền hiện (reference, hoặc 8 ký tự cuối id — lib/dongTien.ts) thay cho số PT tự đánh, để tìm
         * «Mở trong Dòng tiền» ra đúng phiếu (04/12/2026). Đọc hỏng ⇒ giữ số PT tự đánh như cũ. */
        const RX_PHIEU_SO_QUY = /^Thu nợ - phiếu thu (\S+)$/
        const idPhieuSoQuy = debtEntries
            .map((e: any) => RX_PHIEU_SO_QUY.exec(String(e.description || ''))?.[1])
            .filter((x: string | undefined): x is string => !!x)
        const maPhieuSoQuy = new Map<string, string>()
        if (idPhieuSoQuy.length) {
            const ds: { id: string; reference: string | null }[] = await prisma.cashReceipt
                .findMany({ where: { id: { in: idPhieuSoQuy } }, select: { id: true, reference: true } })
                .catch(() => [])
            for (const r of ds) maPhieuSoQuy.set(r.id, r.reference || String(r.id).slice(-8).toUpperCase())
        }
        for (const e of debtEntries) {
            if (TX_LINKED_ENTRY.some(rx => rx.test(e.description || ''))) continue
            let entryCode = makePTCode()
            let entryType: DebtHistoryItem['type'] = 'manual_payment'
            let entryLabel = 'Phiếu thu'
            let entryAmount = -e.amount
            // Phiếu thu sổ quỹ KiotViet chưa gắn được hoá đơn: hiện ĐÚNG mã KiotViet thay cho số PT tự đặt
            const maKVTraNo = e.type === 'payment' ? maTuDongTraNoKV(e.description) : null
            if (maKVTraNo) {
                /* Cùng phiếu đã có dòng gom các mẩu trên hoá đơn ⇒ đây là PHẦN KiotViet chia vào hoá đơn Kengi không
                 * giữ (18/11/2026, services/kiotvietSync.ts) — cộng vào chính dòng đó: một phiếu một dòng như KiotViet. */
                const gop = history.find((h: any) => h.id === `kv-${maKVTraNo}`)
                // có phần nằm NGOÀI mọi hoá đơn ⇒ dòng gom không còn nằm trọn trên một hoá đơn
                if (gop) { gop.amount -= e.amount; delete gop.hoaDonId; continue }
                entryCode = maKVTraNo
            }

            if (e.type === 'debt') {
                entryCode = 'GN'
                entryType = 'debt'
                entryLabel = 'Ghi nợ'
                entryAmount = e.amount
            } else if (e.type === 'return') {
                // Generate TH (Trả Hàng) code
                const thNum = String(ptCounter).padStart(5, '0')
                entryCode = `TH${thNum}`
                entryType = 'return'
                entryLabel = 'Phiếu trả hàng'
                entryAmount = -e.amount
            }

            const maSoQuy = e.type === 'payment' ? maPhieuSoQuy.get(RX_PHIEU_SO_QUY.exec(String(e.description || ''))?.[1] ?? '') : undefined
            if (maSoQuy) entryCode = maSoQuy
            history.push({
                id: e.id,
                code: entryCode,
                date: e.createdAt.toISOString(),
                type: entryType,
                label: entryLabel,
                amount: entryAmount,
                balance: 0,
                ...(maKVTraNo ? { nguon: 'kiotviet' as const } : {}),
                ...(maSoQuy ? { soQuy: true as const } : {}),
            })
        }

        // Sort by date ascending and calculate running balance
        history.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())

        /**
         * NEO LUỸ KẾ VÀO SỐ DƯ THẬT, KHÔNG BẮT ĐẦU TỪ 0.
         *
         * Bắt đầu từ 0 chỉ đúng khi lịch sử chứa MỌI phát sinh từ ngày đầu tiên.
         * Dữ liệu nhập từ phần mềm khác thì không: có thể có 4.016 hoá đơn nhưng
         * 7.971 phiếu thu trải từ nhiều năm trước — trả nhiều hơn bán, luỹ kế
         * âm, `Math.max(0, …)` kẹp mọi dòng về 0 và cột dư nợ vô nghĩa
         * (đo 08/08/2026 trên khách HA01: nợ 340.962.385 mà mọi dòng hiện 0).
         *
         * `Customer.debt` mới là số dư có thẩm quyền. Suy ngược ra dư đầu kỳ để
         * dòng CUỐI CÙNG luôn bằng đúng số dư hiện tại — cùng cách /debts/summary
         * đang làm. Phần không giải thích được nằm gọn ở dòng "Dư nợ đầu kỳ".
         */
        const net = history.reduce((s, i) => s + i.amount, 0)
        const openingBalance = (customer.debt ?? 0) - net
        if (Math.round(openingBalance) !== 0) {
            history.unshift({
                id: 'opening-balance',
                code: 'DK',
                date: history[0]?.date || new Date(0).toISOString(),
                type: 'debt',
                label: 'Dư nợ đầu kỳ',
                amount: openingBalance,
                balance: openingBalance,
            })
        }
        let runningBalance = 0
        for (const item of history) {
            runningBalance += item.amount
            item.balance = runningBalance
        }

        // Return newest first
        history.reverse()

        return { customer, history }
    }
}

/**
 * GET /customers/:id/financial-health — HỒ SƠ SỨC KHOẺ TÀI CHÍNH của một khách.
 *
 * Yêu cầu chủ shop 18/08/2026. Trả cả hai con số "ngày nợ": từ phiếu chưa trả
 * hết GẦN NHẤT (đúng lời chủ shop: "tính từ giao dịch không thanh toán cuối
 * cùng") và từ phiếu CŨ NHẤT còn treo (tuổi nợ). Logic ở lib/sucKhoeTaiChinhKhach.ts.
 *
 * Truy vấn TUẦN TỰ — pool mỗi cửa hàng chỉ 1 kết nối.
 */
router.get('/:id/financial-health', authMiddleware, requirePermission('customers.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const id = String(req.params.id)
        const customer = await prisma.customer.findUnique({ where: { id }, select: { id: true, name: true, debt: true, totalPurchases: true, totalOrders: true } })
        if (!customer) { res.status(404).json({ success: false, error: 'Customer not found' }); return }

        /* Số ĐÃ TRẢ trên từng phiếu = `Transaction.amountReceived` — đây là NGUỒN
         * SỰ THẬT mà chính hệ thống dùng để chặn trả quá nợ (POST /pay-debt:
         * remainingDebt = total − amountReceived). Bản đầu tôi cộng tổng Payment
         * không phải 'credit' — trông tương đương nhưng lệch với đường KiotViet/MCP
         * tạo payments theo quy ước riêng, và Payment 'credit' gốc KHÔNG giảm khi
         * khách trả nợ (xem chú thích transactions.ts ~363). Đọc đúng chỗ hệ thống
         * đã tin, đừng tự tính lại. */
        const phieu: any[] = await prisma.transaction.findMany({
            where: { customerId: id, status: { in: ['completed', 'partial'] } },
            select: { id: true, total: true, status: true, transactionDate: true, createdAt: true, amountReceived: true },
            orderBy: { createdAt: 'desc' },
            take: 2000,
        })
        const dauVao = phieu.map(p => ({
            id: p.id, total: Number(p.total) || 0, status: String(p.status),
            transactionDate: p.transactionDate, createdAt: p.createdAt,
            daTra: Number(p.amountReceived) || 0,
        }))
        // Báo cáo theo tháng (mặc định 12 tháng gần nhất; ?months=0 = tất cả)
        const soThang = req.query.months === undefined ? 12 : Math.max(0, Math.min(60, Number(req.query.months) || 0))
        /* MỘT chuỗi tính dùng chung với bảng tổng quan (tinhTronBo): hồ sơ, theo
         * tháng, chỉ số mở rộng (FIFO neo sổ), và ĐIỂM 0–100 chặn trần theo xepHang.
         * Chưa có nguồn "ngày trả đủ" đáng tin → thoiQuenTra để null, không bịa. */
        const { hoSo, theoThang, moRong, diem } = tinhTronBo(dauVao, Number(customer.debt) || 0, new Date(), soThang, Number(customer.totalOrders) || 0)
        res.json({ success: true, data: {
            khach: { id: customer.id, ten: customer.name, tongMua: customer.totalPurchases, soDon: customer.totalOrders },
            ...hoSo,
            theoThang: theoThang.thang,
            tongHopKy: theoThang.tongHop,
            soThangKy: soThang,
            moRong,
            diem,
        } })
    } catch (err: any) {
        console.error('[financial-health]', err?.message || err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

/**
 * GET /customers/:id/so-do-mua-hang?thang=24 — tab "Sơ đồ mua hàng" trong chi tiết khách (11/10/2026).
 * Chủ shop duyệt bản demo rồi "ok gắn dữ liệu thật vào trang khách hàng đi, thêm nó thành 1 mục mới nha".
 * Đã mua gì / khi nào / bao nhiêu / cùng đơn với gì, trả hàng, bảo hành, dư nợ theo thời gian, tuổi nợ,
 * giá vốn + tồn hiện tại, bán thêm so với khách cùng nhóm. Logic ở lib/soDoMuaHang.ts — CHỈ ĐỌC.
 */
router.get('/:id/so-do-mua-hang', authMiddleware, requirePermission('customers.view'), async (req: AuthRequest, res: Response) => {
    try {
        const { soDoMuaHang } = await import('../lib/soDoMuaHang')
        // Giá vốn / lãi chỉ cho người có quyền "Giá vốn" hoặc "Lợi nhuận" — thu ngân, nhân viên mặc định xem được
        // khách (customers.view_*) nhưng KHÔNG có hai quyền này (lib/rolePermissions)
        const xemVon = await coQuyen(req, 'products.view_cost', 'transactions.view_profit')
        const kq = await soDoMuaHang(req.storePrisma!, String(req.params.id), { soThang: Number(req.query.thang) || 24, anGiaVon: !xemVon })
        if (!kq) { res.status(404).json({ success: false, error: 'Không có khách này' }); return }
        res.json({ success: true, data: kq })
    } catch (err: any) {
        console.error('[so-do-mua-hang]', err?.message || err)
        res.status(500).json({ success: false, error: String(err?.message || err).slice(0, 300) })
    }
})

router.get('/:id/debt-history', authMiddleware, requirePermission('customers.view'), async (req: AuthRequest, res: Response) => {
    try {
        const { customer, history } = await buildDebtHistory(req.storePrisma!, String(req.params.id))
        if (!customer) {
            res.status(404).json({ success: false, error: 'Customer not found' })
            return
        }
        res.json({ success: true, data: history })
    } catch (err) {
        console.error('Get customer debt history error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})


// POST /api/customers/:id/cancel-receipt
// Cancel a "Phiếu thu" — keep the sale, convert it to debt
// Body: { entryId: string } — the debt-history item id
//   - "<txId>-receipt" → sale-time receipt: drop non-credit payments (trừ các lần trả nợ theo hoá đơn), add credit, status=partial, debt+=amount
//   - Payment.id ("Thanh toán nợ", hoặc tham chiếu gõ tay có bút toán COLLECT-<HĐ>-<payment>) → debt-payment receipt: delete payment, status=partial, debt+=amount
//   - DebtEntry.id (type=payment) → manual payment: delete entry, debt+=amount
// SỔ CÁI (05/12/2026, lib/daoThuHoaDon): hai nhánh đầu đảo bút toán thu trong CÙNG giao dịch — nhánh «-receipt» đảo khoá thu
// LÚC BÁN (COLLECT-<HĐ>, -111, -112; thu đủ một loại tiền ⇒ COLLECT-<HĐ>-HUYTHU Nợ 131 / Có 111|112), nhánh Payment.id đảo
// đúng COLLECT-<HĐ>-<payment.id>. Bản cũ để nguyên bút toán thu ⇒ sổ 131 thấp hơn nợ khách, 111/112 cao hơn thực tế.
// Sổ ghi đã thu lúc bán NHIỀU hơn số huỷ / phiếu vừa đổi ở thao tác khác ⇒ 409; kỳ khoá ⇒ 423 — đều chưa huỷ gì.
router.post('/:id/cancel-receipt', authMiddleware, requireRole('admin', 'manager', 'superadmin', 'owner'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const customerId = String(req.params.id)
        const entryId: string = String(req.body?.entryId || '').trim()
        if (!entryId) {
            res.status(400).json({ success: false, error: 'Thiếu mã phiếu cần huỷ' })
            return
        }
        /* Chứng từ ĐỒNG BỘ TỪ KIOTVIET (23/10/2026): huỷ ở đây chỉ làm Kengi lệch KiotViet — số dư khách
         * lấy lại từ KiotViet ở lượt đồng bộ kế tiếp, còn phiếu thu đã xoá thì không về lại (đã có bản nối). */
        const LOI_KV = 'Phiếu này đồng bộ từ KiotViet — hãy huỷ bên KiotViet, lượt đồng bộ sau Kengi tự cập nhật.'
        if (entryId.startsWith('kv-')) {
            res.status(400).json({ success: false, error: LOI_KV })
            return
        }

        const customer = await prisma.customer.findFirst({ where: { id: customerId } })
        if (!customer) {
            res.status(404).json({ success: false, error: 'Không tìm thấy khách này — tải lại trang' })
            return
        }
        if (!entryId.endsWith('-receipt')) {
            const dongNo = await prisma.debtEntry.findUnique({ where: { id: entryId }, select: { description: true } })
            if (dongNo && maTuDongTraNoKV(dongNo.description)) {
                res.status(400).json({ success: false, error: LOI_KV })
                return
            }
        }

        const user = await prisma.user.findUnique({ where: { id: req.user!.userId } })
        const userName = user?.name || 'Admin'

        let cancelledAmount = 0
        let cancelledCode = ''
        let scope: 'sale-receipt' | 'debt-payment' | 'manual' | 'cash-receipt' = 'sale-receipt'
        // Bút toán sổ cái đã ghi cùng lượt huỷ (nhánh hoá đơn) — vào nhật ký hoạt động để lần ra về sau
        let daoThu: DaoThu | null = null

        // ── Case 1: sale-time receipt ────────────────────────────────────────
        if (entryId.endsWith('-receipt')) {
            const txId = entryId.slice(0, -'-receipt'.length)
            const tx = await prisma.transaction.findUnique({
                where: { id: txId },
                include: { payments: true },
            })
            if (!tx) {
                res.status(404).json({ success: false, error: 'Không tìm thấy đơn của phiếu thu này — tải lại sổ nợ' })
                return
            }
            // Chống nhầm khách: giao dịch phải thuộc đúng khách :id — gọi với id khách X
            // + phiếu của khách Y sẽ làm sổ nợ CẢ HAI khách sai. Giao dịch cũ chưa gắn
            // customerId thì đối chiếu tên/SĐT (cùng logic match của debt-history).
            const ownsTx = tx.customerId
                ? tx.customerId === customerId
                : Boolean((customer.name && tx.customerName === customer.name) ||
                    (customer.phone && tx.customerPhone === customer.phone))
            if (!ownsTx) {
                res.status(404).json({ success: false, error: 'Không tìm thấy đơn của phiếu thu này — tải lại sổ nợ' })
                return
            }
            if (tx.status === 'voided' || tx.status === 'returned') {
                res.status(400).json({ success: false, error: 'Giao dịch đã hủy/trả hàng' })
                return
            }
            /* ĐÚNG tập thanh toán mà dòng «…-receipt» của Lịch sử công nợ đang hiện (buildDebtHistory mục 2): bỏ mọi lần trả nợ
             * theo hoá đơn — cả lần tham chiếu gõ tay có bút toán COLLECT-<HĐ>-<payment> (05/12/2026): chúng là dòng riêng, huỷ
             * theo id của chúng. Đọc bút toán hỏng ⇒ ném lỗi (500), KHÔNG huỷ — huỷ khác số tiền đang hiện là sai tiền. */
            const gioTraNo = await docGioTraNoHoaDon(prisma, [tx])
            const saleReceipts = tx.payments.filter(p => p.type !== 'credit' && !coChuThanhToanNo(p) && !gioTraNo.has(p.id))
            // Dòng PT gộp vẫn có thể chứa phiếu thu KiotViet chưa biết ngày — cũng không huỷ ở đây
            if (saleReceipts.some(p => MA_PHIEU_THU_KV.test(String(p.reference || '')))) {
                res.status(400).json({ success: false, error: LOI_KV })
                return
            }
            cancelledAmount = saleReceipts.reduce((s, p) => s + p.amount, 0)
            if (cancelledAmount <= 0) {
                res.status(400).json({ success: false, error: 'Không có phiếu thu để hủy' })
                return
            }
            /* Sổ cái: bút toán thu LÚC BÁN của hoá đơn phải đảo cùng lượt huỷ (lib/daoThuHoaDon). Đọc trước, ngoài giao dịch:
             * sổ ghi đã thu nhiều hơn số đang huỷ ⇒ 409, kỳ khoá ⇒ 423, đọc hỏng ⇒ 500 — đều chưa huỷ gì. */
            const dt = await docDaoThuLucBan(prisma, tx.receiptNumber, cancelledAmount)
            await chanKhoaSoDaoThu(prisma, dt, tx.branchId ?? null)
            daoThu = dt

            await prisma.$transaction(async (tx2) => {
                /* Giành phiếu TRƯỚC mọi ghi chép: phiếu phải còn đúng như lúc đọc. Hai lượt huỷ cùng lúc (bấm đúp, hai máy), hay
                 * huỷ đơn / thu nợ chen giữa ⇒ lượt sau 409 — không cộng nợ hai lần, không ghi sổ hai lần. */
                const giu = await tx2.transaction.updateMany({
                    where: { id: tx.id, status: tx.status, amountReceived: tx.amountReceived },
                    data: {
                        amountReceived: Math.max(0, (tx.amountReceived ?? 0) - cancelledAmount),
                        status: 'partial',
                    },
                })
                if (giu.count !== 1) {
                    throw new LoiThuNo(409, `Phiếu ${tx.receiptNumber} vừa đổi ở thao tác khác (huỷ hoặc thu nợ ở máy khác) — tải lại sổ nợ; chưa huỷ gì`)
                }
                // Drop non-credit payments
                await tx2.payment.deleteMany({
                    where: { id: { in: saleReceipts.map(p => p.id) } },
                })
                // Ensure a credit payment exists for the cancelled amount
                const existingCredit = tx.payments.find(p => p.type === 'credit')
                if (existingCredit) {
                    await tx2.payment.update({
                        where: { id: existingCredit.id },
                        data: { amount: existingCredit.amount + cancelledAmount },
                    })
                } else {
                    await tx2.payment.create({
                        data: {
                            transactionId: tx.id,
                            type: 'credit',
                            amount: cancelledAmount,
                            reference: `Hủy phiếu thu ${tx.receiptNumber}`,
                        },
                    })
                }
                // Customer debt up
                await tx2.customer.update({
                    where: { id: customerId },
                    data: { debt: { increment: cancelledAmount } },
                })
                // Ghi sổ chi tiết: hủy phiếu thu = ghi nợ lại
                await tx2.debtEntry.create({
                    data: {
                        customerId,
                        customerName: customer.name,
                        phone: customer.phone || null,
                        type: 'debt',
                        amount: cancelledAmount,
                        description: `Hủy phiếu thu HĐ ${tx.receiptNumber} - ghi nợ lại`,
                        balance: Math.max(0, customer.debt) + cancelledAmount,
                    },
                })
                // Sổ cái — cùng giao dịch: ghi hỏng / thiếu bút toán đảo ⇒ cả lượt huỷ quay đầu
                await ghiDaoThu(tx2, dt, { branchId: tx.branchId ?? null, userId: req.user?.userId ?? null, khach: customer.name })
            })

            cancelledCode = `PT${(tx.receiptNumber || '').replace(/\D/g, '')}`
            scope = 'sale-receipt'
        }

        // ── Case 2: debt-payment receipt (Payment.id) ────────────────────────
        else if (await prisma.payment.findUnique({ where: { id: entryId } })) {
            const payment = await prisma.payment.findUnique({
                where: { id: entryId },
                include: { transaction: true },
            })
            if (!payment) {
                res.status(404).json({ success: false, error: 'Phiếu thu này không còn — tải lại sổ nợ' })
                return
            }
            // Lần trả nợ theo hoá đơn = chữ «Thanh toán nợ», HOẶC tham chiếu gõ tay mà có bút toán COLLECT-<HĐ>-<payment> —
            // cùng luật tách dòng của buildDebtHistory (lib/traNoTheoHoaDon), để dòng nào hiện riêng thì huỷ được đúng dòng đó
            const laLanTraNo = coChuThanhToanNo(payment)
                || (await docGioTraNoHoaDon(prisma, [{ receiptNumber: payment.transaction.receiptNumber, payments: [payment] }])).has(payment.id)
            if (!laLanTraNo) {
                res.status(400).json({ success: false, error: 'Phiếu này không phải phiếu thu nợ — vui lòng hủy theo đường khác' })
                return
            }
            // Chống nhầm khách: so customerId của giao dịch cha với khách :id
            // (giao dịch cũ chưa gắn customerId thì đối chiếu tên/SĐT).
            const parentTx = payment.transaction
            const ownsPayment = parentTx.customerId
                ? parentTx.customerId === customerId
                : Boolean((customer.name && parentTx.customerName === customer.name) ||
                    (customer.phone && parentTx.customerPhone === customer.phone))
            if (!ownsPayment) {
                res.status(404).json({ success: false, error: 'Phiếu thu này không còn — tải lại sổ nợ' })
                return
            }
            cancelledAmount = payment.amount
            const tx = payment.transaction
            // Sổ cái: đảo đúng bút toán của CHÍNH lần trả nợ này — COLLECT-<HĐ>-<payment.id> (lib/daoThuHoaDon)
            const dt = await docDaoThuNo(prisma, tx.receiptNumber, payment.id)
            await chanKhoaSoDaoThu(prisma, dt, tx.branchId ?? null)
            daoThu = dt

            await prisma.$transaction(async (tx2) => {
                // Giành đúng lần trả nợ này rồi đúng phiếu như lúc đọc — lượt huỷ / thu nợ chen giữa ⇒ 409, chưa huỷ gì
                const xoa = await tx2.payment.deleteMany({ where: { id: payment.id } })
                if (xoa.count !== 1) throw new LoiThuNo(409, 'Phiếu thu này vừa được huỷ ở thao tác khác — tải lại sổ nợ')
                const newReceived = Math.max(0, (tx.amountReceived ?? 0) - cancelledAmount)
                const giu = await tx2.transaction.updateMany({
                    where: { id: tx.id, status: tx.status, amountReceived: tx.amountReceived },
                    data: {
                        amountReceived: newReceived,
                        status: newReceived < tx.total ? 'partial' : tx.status,
                    },
                })
                if (giu.count !== 1) {
                    throw new LoiThuNo(409, `Phiếu ${tx.receiptNumber} vừa đổi ở thao tác khác (huỷ hoặc thu nợ ở máy khác) — tải lại sổ nợ; chưa huỷ gì`)
                }
                await tx2.customer.update({
                    where: { id: customerId },
                    data: { debt: { increment: cancelledAmount } },
                })
                // Ghi sổ chi tiết: hủy phiếu thu nợ = ghi nợ lại
                await tx2.debtEntry.create({
                    data: {
                        customerId,
                        customerName: customer.name,
                        phone: customer.phone || null,
                        type: 'debt',
                        amount: cancelledAmount,
                        description: `Hủy phiếu thu nợ HĐ ${tx.receiptNumber} - ghi nợ lại`,
                        balance: Math.max(0, customer.debt) + cancelledAmount,
                    },
                })
                await ghiDaoThu(tx2, dt, { branchId: tx.branchId ?? null, userId: req.user?.userId ?? null, khach: customer.name })
            })

            cancelledCode = `PT${(tx.receiptNumber || '').replace(/\D/g, '')}`
            scope = 'debt-payment'
        }

        // ── Case 3: manual DebtEntry payment ─────────────────────────────────
        else if (await prisma.debtEntry.findUnique({ where: { id: entryId } })) {
            const entry = await prisma.debtEntry.findUnique({ where: { id: entryId } })
            if (!entry) {
                res.status(404).json({ success: false, error: 'Dòng sổ nợ này không còn — tải lại sổ nợ' })
                return
            }
            if (entry.type !== 'payment') {
                res.status(400).json({ success: false, error: 'Mục này không phải phiếu thu' })
                return
            }
            // Chống nhầm khách: entry phải thuộc đúng khách :id
            if (entry.customerId !== customerId) {
                res.status(404).json({ success: false, error: 'Dòng sổ nợ này không còn — tải lại sổ nợ' })
                return
            }
            cancelledAmount = entry.amount

            /* lib/thuNoKhach.huyDongThuNo — chung với xoá dòng ở trang Công Nợ / app (DELETE /debts/:id): dòng do PHIẾU THU
             * Sổ quỹ sinh ra («Thu nợ - phiếu thu <id>») ⇒ huỷ CHÍNH phiếu (Sổ quỹ/Dòng tiền thấy «đã huỷ», nợ về lại, bút toán
             * COLLECT-CR đảo, giao dịch ngân hàng đảo); dòng thu nợ theo hoá đơn ⇒ từ chối; dòng thủ công cũ ⇒ xoá dòng,
             * cộng lại nợ, đảo bút toán COLLECT-CUST / COLLECT-DEBT của chính dòng đó. */
            try {
                const cach = await huyDongThuNo(prisma, entry, { lyDo: 'Huỷ từ sổ nợ của khách', userId: req.user?.userId ?? null })
                cancelledCode = cach === 'phieu-thu' ? 'Phiếu thu Sổ quỹ' : 'PT (thủ công)'
                scope = cach === 'phieu-thu' ? 'cash-receipt' : 'manual'
            } catch (e) {
                const loi = loiThuNoChoHttp(e)
                if (loi) {
                    res.status(loi.status).json({ success: false, error: loi.error })
                    return
                }
                throw e
            }
        }

        else {
            res.status(404).json({ success: false, error: 'Không tìm thấy phiếu thu để hủy' })
            return
        }

        // Audit log (best-effort)
        try {
            await prisma.auditLog.create({
                data: {
                    userId: req.user!.userId,
                    userName,
                    action: 'cancel_receipt',
                    entity: 'Customer',
                    entityId: customerId,
                    details: JSON.stringify({
                        entryId, scope, amount: cancelledAmount, code: cancelledCode,
                        ...(daoThu ? {
                            butToan: [
                                ...daoThu.khoaDao.map(k => `VOID-${k}`),
                                ...(daoThu.chuyenNo ? [khoaChuyenNoThuLucBan(daoThu.soHoaDon)] : []),
                            ],
                        } : {}),
                    }),
                },
            })
        } catch { }

        cacheDel(`${req.user?.storeSchema || 'default'}:*:transactions:*`).catch(() => { })
        cacheDel(`${req.user?.storeSchema || 'default'}:customers:*`).catch(() => { })

        console.log(`🚫 Cancelled receipt ${cancelledCode} (${scope}) — ${cancelledAmount} for customer ${customerId}`)

        res.json({
            success: true,
            data: { entryId, scope, amount: cancelledAmount, code: cancelledCode },
        })
    } catch (err) {
        // Sổ ghi khác số đang huỷ / phiếu vừa đổi ở thao tác khác (409), kỳ khoá (423) — chưa huỷ gì; lỗi lạ ⇒ 500
        const loi = loiThuNoChoHttp(err)
        if (loi) {
            res.status(loi.status).json({ success: false, error: loi.error, ...(loi.code ? { code: loi.code } : {}) })
            return
        }
        console.error('Cancel receipt error:', err)
        res.status(500).json({ success: false, error: 'Chưa huỷ được phiếu thu — thử lại sau ít phút' })
    }
})


// POST /api/customers
router.post('/', authMiddleware, requirePermission('customers.create'), validate(CreateCustomerSchema), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { name, phone, email, address, notes, groupId, birthday, gender, taxCode, salesUserId, salesUserName } = req.body

        if (!name || !String(name).trim()) {
            res.status(400).json({ success: false, error: 'Nhập tên khách' })
            return
        }
        // Mã tự gõ trùng mã đã có ⇒ 409 nói rõ (trước đây Prisma ném P2002 thành «Internal server error»)
        if (req.body.code && String(req.body.code).trim()) {
            const trung = await prisma.customer.findFirst({ where: { code: String(req.body.code).trim() }, select: { name: true } })
            if (trung) return res.status(409).json({ success: false, error: `Mã «${String(req.body.code).trim()}» đã dùng cho khách «${trung.name}»` })
        }

        // Auto-generate customer code if not provided. Uses an atomic sequence
        // so concurrent POST /api/customers cannot mint the same code twice.
        let code = req.body.code
        if (!code) {
            code = await nextCode(prisma, 'customerCodeSeq', 'KH', 3, '', 'Customer', 'code')
        }

        // Thông tin xuất HĐ + TỰ LẤY từ MST (09/10/2026): thiếu tên đơn vị / địa chỉ thì hỏi Cục
        // Thuế (chờ tối đa 4s); tra hỏng thì lưu đúng như người dùng nhập.
        const hoaDon = hoaDonTuBody(req.body)
        await boSungTuMst({}, hoaDon, { timeoutMs: 4000 }).catch(() => null)

        const customer = await prisma.customer.create({
            data: {
                code,
                name,
                phone: phone || '',
                email: email || null,
                address: address || null,
                notes: notes || null,
                groupId: groupId || null,
                birthday: birthday || null,
                gender: gender || null,
                salesUserId: salesUserId || null,
                salesUserName: salesUserName || null,
                ...hoaDon,
                // Khách luôn lấy hoá đơn / tuỳ lúc (19/10/2026) — chỉ nhận boolean
                ...(typeof req.body.luonLayHoaDon === 'boolean' && { luonLayHoaDon: req.body.luonLayHoaDon }),
            },
            include: { group: true },
        })

        res.status(201).json({
            success: true,
            data: {
                ...customer,
                lastPurchaseDate: customer.lastPurchaseDate?.toISOString(),
                createdAt: customer.createdAt.toISOString(),
                updatedAt: customer.updatedAt.toISOString(),
            },
        })
        cacheDel(`${req.user?.storeSchema || 'default'}:customers:*`).catch(() => { })
        emitEntityEvent(prisma, 'customer.created', customerPayload(customer), req.user?.storeSchema).catch(() => { })
    } catch (err: any) {
        console.error('Create customer error:', err)
        if (err?.code === 'P2002') return res.status(409).json({ success: false, error: 'Mã khách này vừa được dùng — bấm Lưu lại để lấy mã mới' })
        res.status(500).json({ success: false, error: 'Không thêm được khách — thử lại sau ít phút' })
    }
})

// PUT /api/customers/:id
router.put('/:id', authMiddleware, requirePermission('customers.edit'), validate(UpdateCustomerSchema), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const existing = await prisma.customer.findFirst({ where: { id: String(req.params.id) } })
        if (!existing) return res.status(404).json({ success: false, error: 'Không tìm thấy khách — có thể đã bị xoá' })
        // phone là cột BẮT BUỘC (chuỗi): gửi null để «xoá số» từng làm Prisma ném lỗi ⇒ quy về chuỗi rỗng
        if (req.body.phone === null) req.body.phone = ''
        // Explicitly allowlist updatable fields — prevent overwriting debt/points via mass assignment
        const { name, phone, email, address, groupId, taxCode, note, notes, loyaltyPoints, birthday, gender, salesUserId, salesUserName } = req.body
        // Thông tin xuất HĐ + TỰ LẤY từ MST cho khách đã có MST mà thiếu tên đơn vị / địa chỉ (09/10/2026)
        const hoaDon = hoaDonTuBody(req.body)
        await boSungTuMst(existing, hoaDon, { timeoutMs: 4000 }).catch(() => null)
        const customer = await prisma.customer.update({
            where: { id: existing.id },
            data: {
                ...(name !== undefined && { name }),
                ...(phone !== undefined && { phone }),
                ...(email !== undefined && { email }),
                ...(address !== undefined && { address }),
                ...(groupId !== undefined && { groupId: groupId || null }),
                // taxCode + các trường xuất HĐ — trước 09/10/2026 ghi vào cột KHÔNG tồn tại
                ...hoaDon,
                // Khách luôn lấy hoá đơn / tuỳ lúc (19/10/2026) — chỉ nhận boolean, không gửi = không đụng
                ...(typeof req.body.luonLayHoaDon === 'boolean' && { luonLayHoaDon: req.body.luonLayHoaDon }),
                // `note` không phải cột (cột là `notes`) — trước đây gửi `note` là Prisma ném lỗi
                ...(notes === undefined && note !== undefined && { notes: note }),
                ...(notes !== undefined && { notes }),
                ...(loyaltyPoints !== undefined && { loyaltyPoints }),
                ...(birthday !== undefined && { birthday: birthday || null }),
                ...(gender !== undefined && { gender: gender || null }),
                ...(salesUserId !== undefined && { salesUserId: salesUserId || null }),
                ...(salesUserName !== undefined && { salesUserName: salesUserName || null }),
            },
        })

        res.json({
            success: true,
            data: {
                ...customer,
                lastPurchaseDate: customer.lastPurchaseDate?.toISOString(),
                createdAt: customer.createdAt.toISOString(),
                updatedAt: customer.updatedAt.toISOString(),
            },
        })
        cacheDel(`${req.user?.storeSchema || 'default'}:customers:*`).catch(() => { })
        emitEntityEvent(prisma, 'customer.updated', customerPayload(customer), req.user?.storeSchema).catch(() => { })
    } catch (err) {
        console.error('Update customer error:', err)
        res.status(500).json({ success: false, error: 'Không lưu được thông tin khách — thử lại sau ít phút' })
    }
})

// DELETE /api/customers/:id
router.delete('/:id', authMiddleware, requirePermission('customers.delete'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        // Verify ownership before delete
        const toDelete = await prisma.customer.findFirst({ where: { id: String(req.params.id) } })
        if (!toDelete) return res.status(404).json({ success: false, error: 'Khách này đã bị xoá — tải lại danh sách' })
        /* CHẶN XOÁ khách còn nợ hoặc đã có chứng từ (04/12/2026). Xoá cũ đi thẳng: Transaction.customerId là
         * ON DELETE SET NULL nên mọi phiếu bán mất chủ, còn DebtEntry không có khoá ngoại nên sổ nợ mồ côi —
         * khách còn nợ bị xoá là khoản phải thu biến mất khỏi mọi danh sách. Đếm NỐI TIẾP (pool 1 kết nối). */
        const no = Math.round(Number(toDelete.debt) || 0)
        if (no !== 0) {
            return res.status(409).json({
                success: false,
                error: no > 0
                    ? `Khách còn nợ ${no.toLocaleString('vi-VN')}đ — thu hết nợ rồi mới xoá được`
                    : `Cửa hàng đang giữ ${(-no).toLocaleString('vi-VN')}đ tiền khách trả dư — trả lại hoặc bù trừ rồi mới xoá được`,
            })
        }
        // Bảng chưa có ở schema cũ (P2021) = không có chứng từ loại đó. Lỗi KHÁC (mất kết nối…) thì KHÔNG được coi
        // là 0 rồi xoá tiếp — ném ra, khách còn nguyên, người dùng bấm lại sau.
        const dem = async (f: () => Promise<number>) => {
            try { return await f() } catch (e: any) { if (e?.code === 'P2021') return 0; throw e }
        }
        const soPhieu = await dem(() => prisma.transaction.count({ where: { customerId: toDelete.id } }))
        const soSo = await dem(() => prisma.debtEntry.count({ where: { customerId: toDelete.id } }))
        const soDonDat = await dem(() => prisma.salesOrder.count({ where: { customerId: toDelete.id } }))
        const soBaoGia = await dem(() => (prisma as any).quotation.count({ where: { customerId: toDelete.id } }))
        const soSuaChua = await dem(() => (prisma as any).repair.count({ where: { customerId: toDelete.id } }))
        const lyDo = [
            soPhieu && `${soPhieu.toLocaleString('vi-VN')} phiếu bán`,
            soSo && `${soSo.toLocaleString('vi-VN')} dòng sổ công nợ`,
            soDonDat && `${soDonDat.toLocaleString('vi-VN')} đơn đặt hàng`,
            soBaoGia && `${soBaoGia.toLocaleString('vi-VN')} báo giá`,
            soSuaChua && `${soSuaChua.toLocaleString('vi-VN')} phiếu sửa chữa`,
        ].filter(Boolean) as string[]
        if (lyDo.length) {
            return res.status(409).json({
                success: false,
                error: `Khách đã có ${lyDo.join(', ')} — giữ lại để lịch sử mua và sổ sách không bị mất`,
                data: { lyDo },
            })
        }
        await prisma.customer.delete({ where: { id: toDelete.id } })
        res.json({ success: true, message: 'Đã xoá khách' })
        emitEntityEvent(prisma, 'customer.deleted', customerPayload(toDelete), req.user?.storeSchema).catch(() => { })
    } catch (err) {
        console.error('Delete customer error:', err)
        res.status(500).json({ success: false, error: 'Không xoá được khách — thử lại sau ít phút' })
    }
})

// PATCH /api/customers/:id/geocode — Lưu tọa độ geocode vào database
router.patch('/:id/geocode', authMiddleware, requirePermission('customers.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { latitude, longitude } = req.body
        if (typeof latitude !== 'number' || typeof longitude !== 'number') {
            res.status(400).json({ success: false, error: 'latitude and longitude are required numbers' })
            return
        }
        const existing = await prisma.customer.findFirst({ where: { id: String(req.params.id) } })
        if (!existing) {
            res.status(404).json({ success: false, error: 'Customer not found' })
            return
        }
        await prisma.customer.update({
            where: { id: existing.id },
            data: { latitude, longitude },
        })
        // Clear cache so next fetch includes new coordinates
        cacheDel(`${req.user?.storeSchema || 'default'}:customers:*`).catch(() => {})
        res.json({ success: true })
    } catch (err) {
        console.error('Geocode customer error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// POST /api/customers/:id/pay-debt — Pay down customer debt
router.post('/:id/pay-debt', authMiddleware, requireRole('admin', 'manager', 'superadmin', 'owner'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { method, reference, note, bankAccountId, date } = req.body

        /* THU NỢ = PHIẾU THU «Thu nợ» TRONG SỔ QUỸ (04/12/2026, lib/thuNoKhach) — hộp «Thu Công Nợ» ở máy bán hàng gọi đường
         * này. Bản cũ trừ nợ + ghi sổ nợ + bút toán COLLECT-CUST: Sổ quỹ / Dòng tiền không thấy đồng nào; thu quá nợ bị cắt
         * âm thầm về số nợ. Nay: một phiếu thu thật (tiền mặt / chuyển khoản vào tài khoản đã chọn), chặn khách nợ theo
         * KiotViet (409) và thu quá nợ (400). Dạng trả giữ như cũ (khách sau khi thu + paidAmount / remainingDebt) kèm `phieuThu`. */
        const kq = await thuNoKhach(prisma, {
            customerId: String(req.params.id),
            soTien: Number(req.body.amount),
            ngay: date ? new Date(date) : null,
            hinhThuc: method ?? null,
            bankAccountId: bankAccountId ?? null,
            ghiChu: typeof note === 'string' ? note : null,
            reference: typeof reference === 'string' ? reference : null,
            branchId: getBranchId(req) ?? null,
            userId: req.user?.userId ?? null,
            storeSchema: req.user?.storeSchema ?? null,
        })
        const updated = await prisma.customer.findUniqueOrThrow({ where: { id: kq.khach.id }, include: { group: true } })
        console.log(`💰 Customer ${kq.khach.name} paid debt: ${kq.phieuThu.amount} (remaining: ${updated.debt})`)

        res.json({
            success: true,
            data: {
                ...updated,
                paidAmount: kq.phieuThu.amount,
                remainingDebt: updated.debt,
                lastPurchaseDate: updated.lastPurchaseDate?.toISOString(),
                createdAt: updated.createdAt.toISOString(),
                updatedAt: updated.updatedAt.toISOString(),
            },
            phieuThu: kq.phieuThu,
        })
    } catch (err) {
        const loi = loiThuNoChoHttp(err)
        if (loi) return res.status(loi.status).json({ success: false, error: loi.error, ...(loi.code ? { code: loi.code } : {}) })
        console.error('Pay customer debt error:', err)
        res.status(500).json({ success: false, error: 'Không ghi được phiếu thu nợ — thử lại sau ít phút' })
    }
})

export default router

