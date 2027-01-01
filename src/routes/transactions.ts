import { Router, Request, Response } from 'express'
import { authMiddleware, AuthRequest, getBranchId, canAccessBranch } from '../middleware/auth'
import { napPhamViBaoCao, phamViBaoCao, locChiNhanhBaoCao, khoaPhamVi } from '../lib/phamViBaoCao'
import { thongTinHoaDonTuKhach } from '../lib/zaloNhom'
import { coQuyen, requirePermission } from '../middleware/permissionMiddleware'
import { validate } from '../middleware/validate'
import { BanNgoaiTuyenSchema, BoPhieuMaySchema, CreateTransactionSchema } from '../schemas'
import { cacheGet, cacheSet, cacheDel } from '../lib/cache'
import { publishEvent } from '../lib/pubsub'
import { createJournalEntriesForTransaction, postDebtCollectionJournal, reverseJournalEntriesForTransaction, tienGiamGiaPhieu, khoaThuNoHoaDon } from '../lib/autoJournal'
import { nextCode } from '../lib/codeGenerator'
import { getOrCreateDefaultWarehouse, updateWarehouseStock, adjustSellableStock, khoHuHong, laDichVu } from '../lib/warehouseHelper'
import { DA_VAO_KHO_HU, nhapHangHuKhachTra } from '../lib/hangHuKhachTra'
import { laNguoiChiNhanhPhu, demChiNhanhHoatDong } from '../lib/daChiNhanh'
import { chuyenDangMoCuaDon, maChuyenTuHeader, maDichVuTrongDon, traHangLenXe, truSoBanChuyen, CHUYEN_DANG_BAN, nhanTrangThaiChuyen, tienMatCuaThanhToan, type DongLenXe } from '../lib/donBanTrenXe'
import { nguonCuaPhieu, nguonThatCuaPhieu, nguonThatCuaCacPhieu, lyDoChanPhieu, lyDoChanTheoNguon, viecDuocLam, dieuKienNguon, NHAN_NGUON, gioVN, docDauHuy, mocNgayVN } from '../lib/nguonPhieu'
import { ngayButToan } from '../lib/vnTime'
import { BAN_LUI_TOI_DA_NGAY, SO_PHIEU_MAY, chuBoPhieu, gioBanCuaMay, laPhieuDaGhi } from '../lib/banNgoaiTuyen'
import { MA_LUOT_BAN, laLuotDaGhi } from '../lib/luotBan'
import { khoaSoChan } from '../lib/periodLock'
import {
    traHangTheoPhieu, noConLaiCuaPhieu, phanTruNoCuaPhieuTra, cachHoanPhieuTra, donViCuaDong, giaTriTraCuaDong, chiaSoDaTra, ganDonViMonTra, PHIEU_TRA_KHONG_TINH,
    cauDaCoPhieuTra, cauPhieuVuaThem, dongSauGiam, laPhieuGiamGia, phanGiamKhiTra,
} from '../lib/traHangPhieu'
import { giamGiaHangBan, LoiGiamGia } from '../lib/giamGiaHangBan'
import { chungTuPhieuBan } from '../lib/chungTuPhieuBan'
import { hoaDonVaPhieuTraSan } from '../lib/chungTuPhieuTra'
import { postReturnJournal, postReturnCashOut } from '../lib/autoJournalPurchase'
import { emitStockChanged, webhooksActive, emitEntityEvent, invoicePayload } from '../lib/webhookDispatch'
import { moTaLoi } from '../lib/gomLoi'
import { docNgayThuPhieuRiengKV } from '../lib/phieuThuKiotViet'
import { noTheoKiotViet } from '../lib/noKhachKiotViet'
import { traDonGiaoVePhieuGoc } from './shipping'
import { xemGiaVon, boGiaVonPhieuBan } from '../lib/anTruongTheoQuyen'

const router = Router()

/** Mỗi bản máy chủ chỉ có một kết nối CSDL nên giao dịch sau phải đợi giao dịch trước, mà Prisma mặc định đợi 2 giây là trả lỗi (28/12/2026):
 *  năm phiếu tới cùng lúc thì rớt một, hay gặp khi mấy máy bán hàng có mạng lại cùng gửi phiếu chờ. Không đợi quá 8 giây: web và Android bỏ cuộc ở
 *  giây 15, ghi xong sau lúc đó thì người bán tưởng hỏng mà lập thêm phiếu nữa. */
const GIAO_DICH = { maxWait: 8_000, timeout: 30_000 }

// Lỗi hết hàng khi trừ kho có guard chống âm — throw bên trong $transaction
// để rollback toàn bộ đơn, handler bắt và trả 409.
class StockConflictError extends Error { }
// Phiếu gốc của lần "Cập nhật phiếu" đã bị huỷ / cập nhật ở thao tác khác (bấm hai lần, máy khác) — cũng trả 409.
class XungDotSuaPhieu extends StockConflictError { }

/**
 * Cập nhật phiếu mà phiếu gốc không còn như máy bán đang nhìn (28/12/2026): đang sửa thì khách trả nợ ở máy khác, phiếu thu bị huỷ trên web…
 * Lưu theo số cũ là khoản vừa thu nằm lại trên phiếu đã huỷ, khách nợ lại lần hai. Máy bán gửi `phieuGocThay` (số đã thu + trạng thái nó đang
 * thấy); lệch ⇒ 409 kèm số mới nhất để người bán xem lại. Máy không gửi trường này (web, app Android) ⇒ không so.
 */
class PhieuGocDaDoi extends XungDotSuaPhieu {
    readonly data: { daThu: number; trangThai: string }
    constructor(soPhieu: string, nay: { amountReceived: number | null; status: string }) {
        super(['voided', 'returned'].includes(nay.status)
            ? `Phiếu ${soPhieu} đã bị huỷ, đã trả hàng hoặc đã được cập nhật ở thao tác khác — tải lại danh sách phiếu.`
            : `Phiếu ${soPhieu} vừa thu thêm tiền / đổi trạng thái — xem lại số tiền rồi lưu lại.`)
        this.data = { daThu: Number(nay.amountReceived) || 0, trangThai: nay.status }
    }
}
/** Số phiếu máy bán đã báo BỎ (POST /ngoai-tuyen/bo) — 409 kèm mã DA_BO. */
class PhieuMayDaBo extends StockConflictError {
    constructor(so: string, luc: Date) {
        super(`Phiếu ${so} đã được bỏ trên máy bán hàng (máy báo về lúc ${gioVN(luc)}), có thể đã bán lại bằng phiếu khác, nên không ghi vào sổ. Tìm trong màn Hoá đơn trước khi lập phiếu mới.`)
    }
}
const phieuGocKhac = (nay: { amountReceived: number | null; status: string }, thay: { daThu: number; trangThai: string }) =>
    Math.abs((Number(nay.amountReceived) || 0) - thay.daThu) >= 1 || nay.status !== thay.trangThai

/**
 * Một phiếu bớt `can` đồng nợ (huỷ, sửa phiếu, trả hàng trừ nợ) thì gỡ được bao nhiêu khỏi khách đang nợ `no`.
 *
 * Nợ khách nhỏ hơn nợ treo của phiếu (28/12/2026) là khách đã trả bằng «Thu nợ» theo khách, hoặc đang trả trước. Trừ tới 0 rồi thôi thì khoản
 * đó biến mất: tổng nợ khách cao hơn TK 131 đúng bằng nó, huỷ phiếu thu sau đó là khách nợ oan. Nên gỡ đúng số phiếu này đã cộng vào nợ khách
 * theo sổ nợ; số dư âm = khách trả trước. Tiền ai trả ở lại người đó, sửa phiếu sang khách khác cũng không tự chuyển theo.
 * Vẫn chỉ trừ tới 0 khi số dư không chứa nợ của phiếu: phiếu không có dòng sổ nợ, hoặc nợ khách do KiotViet giữ (`noTheoKV`, đồng bộ ghi đè).
 */
async function noGoDuoc(tx: any, phieu: { receiptNumber: string; customerId?: string | null }, can: number, no: number, noTheoKV: boolean): Promise<number> {
    const toiKhong = Math.min(can, Math.max(0, no))
    if (toiKhong >= can || noTheoKV) return toiKhong
    // «Hủy phiếu thu nợ HĐ …» không tính: dòng đó chỉ trả lại phần «Thanh toán nợ HĐ» đã trừ, nợ treo không vượt hai loại dưới đây
    const daCong = await tx.debtEntry.aggregate({
        _sum: { amount: true },
        where: {
            customerId: phieu.customerId, type: 'debt',
            OR: [{ description: `Nợ từ HĐ ${phieu.receiptNumber}` }, { description: `Hủy phiếu thu HĐ ${phieu.receiptNumber} - ghi nợ lại` }],
        },
    })
    return Math.max(toiKhong, Math.min(can, Number(daCong?._sum?.amount) || 0))
}

/**
 * Xoá phần NỢ còn treo của một phiếu bị huỷ (nút Huỷ, hoặc "Cập nhật phiếu" huỷ phiếu gốc): nợ = total − đã thu khi 'partial', ghi DebtEntry
 * 'return' "Hủy đơn <số> - xóa nợ" (sổ chi tiết công nợ nhận diện mô tả này là phát sinh gắn hoá đơn). Trước 10/11/2026 sửa phiếu ghi nợ thì
 * nợ phiếu gốc ở lại nguyên, phiếu mới ghi nợ thêm lần nữa ⇒ khách nợ HAI LẦN. Trả về số đã xoá.
 */
async function xoaNoPhieuHuy(
    tx: any,
    goc: { receiptNumber: string; status: string; total: number; amountReceived?: number | null; customerId?: string | null; customerName?: string | null },
    noTheoKV: boolean,
): Promise<number> {
    if (!goc.customerId || goc.status !== 'partial') return 0
    const conNo = Math.max(0, (goc.total || 0) - (goc.amountReceived ?? 0))
    if (!(conNo > 0)) return 0
    const kh = await tx.customer.findUnique({ where: { id: goc.customerId }, select: { debt: true, name: true, phone: true } })
    const no = kh?.debt ?? 0
    const giam = await noGoDuoc(tx, goc, conNo, no, noTheoKV)
    if (!(giam > 0)) return 0
    await tx.customer.update({ where: { id: goc.customerId }, data: { debt: { decrement: giam } } })
    await tx.debtEntry.create({
        data: {
            customerId: goc.customerId, customerName: kh?.name || goc.customerName || 'Khách hàng',
            phone: kh?.phone || null, type: 'return', amount: giam,
            description: `Hủy đơn ${goc.receiptNumber} - xóa nợ`,
            balance: no - giam,
        },
    })
    return giam
}

/** Phiếu còn nợ mà nợ khách do KiotViet giữ? Hỏi NGOÀI giao dịch: cửa hàng thiếu bảng cấu hình KiotViet thì câu đọc hỏng làm hỏng cả giao dịch. */
const noPhieuTheoKV = async (prisma: any, phieu: { status: string; customerId?: string | null } | null) =>
    !!phieu?.customerId && phieu.status === 'partial' && await noTheoKiotViet(prisma, phieu.customerId)

// Resolve how many base units 1 `selectedUnit` represents for a given product.
// Returns 1 when selectedUnit equals the product's baseUnit or no matching conversion.
// Mirrors POS price logic: if conv.toUnit === selectedUnit, rate = conv.conversionRate;
// if conv.fromUnit === selectedUnit, rate = 1 / conv.conversionRate.
function resolveConversionRate(
    product: { baseUnit: string | null; unitConversions?: { fromUnit: string; toUnit: string; conversionRate: number }[] } | null | undefined,
    selectedUnit?: string | null,
): number {
    if (!product || !selectedUnit) return 1
    if (!product.baseUnit || selectedUnit === product.baseUnit) return 1
    const convs = product.unitConversions || []
    const conv = convs.find(uc => uc.toUnit === selectedUnit || uc.fromUnit === selectedUnit)
    if (!conv || !conv.conversionRate || conv.conversionRate <= 0) return 1
    if (conv.toUnit === selectedUnit) return conv.conversionRate
    return 1 / conv.conversionRate
}

/**
 * ĐIỀU KIỆN LỌC CHUNG của danh sách Giao dịch và thẻ số liệu (02/12/2026) — trước đây thẻ KPI chỉ theo ngày, bảng theo
 * mọi bộ lọc ⇒ lọc "Ghi nợ" / một nguồn mà thẻ vẫn ra số của cả cửa hàng (soát F13). Trả về mảng điều kiện để ghép bằng
 * AND (search OR, nguồn OR, ngày OR không đè nhau).
 *
 * Ngày lọc theo NGÀY BÁN — COALESCE(transactionDate, createdAt): phiếu nhập từ KiotViet / MISA có createdAt = lúc chạy
 * nhập, ngày bán thật nằm ở transactionDate; trang vẫn HIỆN ngày bán nên lọc theo createdAt thì "hôm nay" ra phiếu ghi
 * ngày khác. Xem [[ngay-ban-vs-ngay-tao-dong]].
 */
function dieuKienLocGiaoDich(req: AuthRequest, q: any, tuyChon: { boNguon?: boolean; boNgay?: boolean; boTrangThai?: boolean } = {}): any[] {
    // Chi nhánh theo ô "Chi nhánh" trên trang (06/12/2026, lib/phamViBaoCao — route phải chạy napPhamViBaoCao); route chưa nạp
    // thì như cũ (getBranchFilter). Bọc trong mảng AND nên điều kiện OR của chi nhánh chính không đè OR tìm kiếm / ngày.
    const ds: any[] = [{ ...locChiNhanhBaoCao(req) }]
    const search = String(q.search || '').trim()
    if (search) {
        ds.push({
            OR: [
                { receiptNumber: { contains: search, mode: 'insensitive' } },
                { customerName: { contains: search, mode: 'insensitive' } },
                { customerPhone: { contains: search, mode: 'insensitive' } },
                // Ô tìm hứa "sản phẩm" từ lâu mà máy chủ không tìm (soát UX 10)
                { items: { some: { OR: [{ productName: { contains: search, mode: 'insensitive' } }, { sku: { contains: search, mode: 'insensitive' } }] } } },
            ],
        })
    }
    if (!tuyChon.boNgay) {
        const tu = mocNgayVN(q.startDate ?? q.from)
        const den = mocNgayVN(q.endDate ?? q.to, true)
        if (tu || den) {
            const khoang: any = {}
            if (tu) khoang.gte = tu
            if (den) khoang.lt = den
            ds.push({ OR: [{ transactionDate: khoang }, { transactionDate: null, createdAt: khoang }] })
        }
    }
    if (!tuyChon.boTrangThai && q.status && q.status !== 'all') {
        const statusList = String(q.status).split(',').map(s => s.trim()).filter(Boolean)
        /* "Hoàn thành" GỒM CẢ ĐƠN GHI NỢ ('partial') — hàng đã giao, bán đã xong, chỉ còn tiền chưa thu đủ (11/08/2026).
         * CHỈ nới ở bộ lọc đọc này: 'partial' trong DB đang gánh máy thu nợ. Tab "Ghi nợ" vẫn lọc đúng tập con. */
        if (statusList.includes('completed') && !statusList.includes('partial')) statusList.push('partial')
        ds.push({ status: statusList.length > 1 ? { in: statusList } : statusList[0] })
    }
    if (!tuyChon.boNguon) {
        const nguon = dieuKienNguon(q.nguon)
        if (nguon) ds.push(nguon)
    }
    // Lọc phương thức thanh toán ở CSDL (bản cũ lọc SAU phân trang ⇒ trang 1 có 3 dòng, tổng số sai — soát F21)
    if (q.paymentMethod && q.paymentMethod !== 'all') ds.push({ payments: { some: { type: String(q.paymentMethod) } } })
    if (q.cashier) ds.push({ createdBy: String(q.cashier) })
    if (q.salespersonId) ds.push({ salespersonId: String(q.salespersonId) })
    if (q.customerId) ds.push({ customerId: String(q.customerId) })
    // Cột "Lấy HĐ" (18/10/2026 — khách nhắn /hoadon trong nhóm Zalo, xem lib/zaloNhom.ts)
    if (q.layHoaDon === '1') ds.push({ layHoaDon: true })
    if (q.layHoaDon === '0') ds.push({ layHoaDon: false })
    if (q.hddt === 'da') ds.push({ vatStatus: 'issued' })
    if (q.hddt === 'chua') ds.push({ NOT: { vatStatus: 'issued' } })
    return ds
}

/** Thông tin xuất HĐ của một phiếu: vatBuyerInfo trên phiếu (nếu có tên/MST) ưu tiên, rồi hồ sơ khách. */
function thongTinHoaDonPhieu(t: any, khach: any): any {
    let vbi: any = null
    try { vbi = t.vatBuyerInfo ? JSON.parse(t.vatBuyerInfo) : null } catch { vbi = null }
    if (vbi && (vbi.name || vbi.taxCode)) {
        return {
            nguon: 'phieu', type: vbi.type || (vbi.taxCode ? 'company' : 'personal'),
            name: vbi.name || '', taxCode: vbi.taxCode || '', address: vbi.address || '',
            email: vbi.email || '', phone: vbi.phone || '', nationalId: vbi.nationalId || '',
        }
    }
    return khach ? { nguon: 'ho_so_khach', ...thongTinHoaDonTuKhach(khach) } : null
}

// GET /api/transactions
router.get('/', authMiddleware, requirePermission('pos.view'), napPhamViBaoCao, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const branchId = getBranchId(req)

        const q: any = req.query
        /* Tên trong trang Tài liệu API (dashboard-api-docs) là from / to / limit — bản cũ chỉ đọc
         * startDate / endDate / pageSize nên ai làm theo tài liệu (n8n, 18/10/2026) bị BỎ QUA lọc
         * ngày mà không báo gì. Nhận cả hai bộ tên (dieuKienLocGiaoDich đọc from/to). */
        const pageSize = q.pageSize ?? q.limit ?? '20'
        const where: any = { AND: dieuKienLocGiaoDich(req, q) }

        const pageNum = Math.max(1, parseInt(String(q.page || '1')) || 1)
        // Clamp 1000 để frontend export được nhiều dòng hơn
        const size = Math.max(1, Math.min(1000, parseInt(pageSize as string) || 20))
        const skip = (pageNum - 1) * size

        /* TUẦN TỰ, không Promise.all: pool prod = 1 kết nối ([[prisma-pool-promiseall-trap]]). */
        const total = await prisma.transaction.count({ where })
        const transactions = await prisma.transaction.findMany({
            where,
            include: {
                items: {
                    include: { product: { select: { costPrice: true, baseUnit: true, unitConversions: { select: { fromUnit: true, toUnit: true, conversionRate: true } } } } }
                },
                payments: true
            },
            orderBy: { createdAt: 'desc' },
            skip,
            take: size,
        })
        const filteredTx = transactions
        const filteredTotal = total

        /* Trả hàng của các phiếu trên trang (một truy vấn): phần đã trừ nợ bằng hàng ⇒ "còn nợ" đúng; tổng đã trả ⇒ nhãn
         * "đã trả một phần". Đọc hỏng ⇒ cột còn nợ để trống (null), KHÔNG đoán bằng total − đã thu. */
        let traHangMap: Map<string, any> | null = new Map()
        const canTra = filteredTx.filter((t: any) => t.returnedAt || t.status === 'partial' || t.status === 'returned')
        if (canTra.length) {
            try { traHangMap = await traHangTheoPhieu(prisma, canTra.map((t: any) => ({ id: t.id, receiptNumber: t.receiptNumber }))) }
            catch (e) { console.warn('[giao-dich] không đọc được phiếu trả của trang — cột còn nợ để trống:', moTaLoi(e)); traHangMap = null }
        }

        // Build branch name map for overview mode
        const branchIds = [...new Set(transactions.map((t: any) => t.branchId).filter(Boolean))]
        let branchMap: Record<string, string> = {}
        if (branchIds.length > 0) {
            const branches = await prisma.branch.findMany({ where: { id: { in: branchIds } }, select: { id: true, name: true } })
            branchMap = Object.fromEntries(branches.map(b => [b.id, b.name]))
        }

        // Resolve seller names: legacy transactions may have a null createdByName,
        // in which case the client used to fall back to the raw createdBy id (a cuid).
        // Look those names up from the User table by createdBy id so the UI shows a name.
        const sellerIds = [...new Set(filteredTx.map((t: any) => t.createdBy).filter(Boolean))] as string[]
        let userMap: Record<string, string> = {}
        if (sellerIds.length > 0) {
            const users = await prisma.user.findMany({ where: { id: { in: sellerIds } }, select: { id: true, name: true } })
            userMap = Object.fromEntries(users.map(u => [u.id, u.name]))
        }

        /* SĐT / ĐỊA CHỈ KHÁCH cho phiếu in (11/09/2026: "SĐT với địa chỉ có mà lên phiếu in
         * không hiện"). Phiếu bán chỉ lưu customerPhone LÚC BÁN (nhiều phiếu để trống) và
         * KHÔNG có cột địa chỉ — thứ thật nằm ở hồ sơ khách. Kéo từ hồ sơ khách: phiếu có
         * SĐT riêng thì giữ SĐT của phiếu, trống thì lấy của hồ sơ. */
        const custIds = [...new Set(filteredTx.map((t: any) => t.customerId).filter(Boolean))] as string[]
        const custMap = new Map<string, any>()
        if (custIds.length > 0) {
            /* + thông tin XUẤT HOÁ ĐƠN trên hồ sơ khách (18/10/2026 — chủ shop: "transaction chưa có chỗ lấy
             * hoá đơn theo tên khách"): người quét đơn "Lấy HĐ" cần tên đơn vị / MST / địa chỉ / email HĐ. */
            const custs = await prisma.customer.findMany({
                where: { id: { in: custIds } },
                select: {
                    id: true, code: true, name: true, phone: true, address: true, email: true, taxCode: true,
                    invoiceType: true, invoiceCompanyName: true, invoiceBuyerName: true, invoiceAddress: true,
                    invoiceEmail: true, invoicePhone: true, invoiceIdNo: true,
                },
            })
            for (const c of custs) custMap.set(c.id, c)
        }

        /* NGÀY THU THẬT của phiếu thu RIÊNG KiotViet (18/11/2026 — trang Dòng Tiền, lib/phieuThuKiotViet.ts).
         * KiotViet phân bổ một phiếu thu vào nhiều hoá đơn cũ; mỗi phần là một Payment KHÔNG có cột ngày ⇒ trang
         * Dòng Tiền hiện tiền ở NGÀY HOÁ ĐƠN. Chỉ làm khi được hỏi (kemNgayThu=1) — các màn khác không tốn
         * thêm truy vấn. `ngayThuKV` cho trang biết đã đọc trọn hay chưa: đọc hỏng thì trang KHÔNG tách
         * (tách nửa vời là mất tiền hoặc đếm hai lần trên màn). */
        let ngayThuKV: Map<string, Date> | null = null
        let ngayThuKVDu: boolean | undefined
        if (q.kemNgayThu === '1') {
            try {
                ngayThuKV = await docNgayThuPhieuRiengKV(prisma as any,
                    filteredTx.flatMap(t => t.payments.filter(p => p.type !== 'credit').map(p => p.reference)))
                ngayThuKVDu = true
            } catch (e) {
                console.warn('[DongTien] không đọc được ngày phiếu thu KiotViet — trang hiện theo ngày hoá đơn:', moTaLoi(e))
                ngayThuKVDu = false
            }
        }

        const data = filteredTx.map(t => {
            // Giá vốn + lợi nhuận TỪNG ĐƠN (02/09/2026 — app bấm "Lợi nhuận" ở báo
            // cáo phải thấy lãi từng đơn, không phải doanh thu). TransactionItem
            // không lưu giá vốn lúc bán, nên dùng product.costPrice hiện tại —
            // cùng định nghĩa với COGS của /reports/financial (SUM(p.costPrice*qty)).
            // Mặt hàng đã xoá/không có giá vốn → tính 0 và đánh dấu thieuGiaVon.
            let cogs = 0
            let thieuGiaVon = false
            for (const i of t.items) {
                const cp = (i as any).product?.costPrice
                if (cp == null) thieuGiaVon = true
                // costPrice theo ĐƠN VỊ GỐC ⇒ nhân baseQuantity (1 Thùng 24 lon = 24), bản ghi cũ 0 ⇒ quantity (soát F21)
                const slGoc = Number((i as any).baseQuantity) > 0 ? Number((i as any).baseQuantity) : i.quantity
                cogs += (cp || 0) * slGoc
            }
            const nguon = nguonCuaPhieu(t as any)
            const tra = traHangMap ? traHangMap.get(t.id) : undefined
            const conNo = t.status === 'partial'
                ? (traHangMap ? noConLaiCuaPhieu(t as any, tra?.truNo || 0) : null)
                : 0
            return {
            id: t.id,
            receiptNumber: t.receiptNumber,
            customerId: t.customerId,
            customerName: t.customerName,
            customerPhone: t.customerPhone || (t.customerId ? custMap.get(t.customerId)?.phone : null) || null,
            customerAddress: (t.customerId ? custMap.get(t.customerId)?.address : null) || null,
            items: t.items.map(i => {
                const { donVi, heSo } = donViCuaDong(i as any, (i as any).product)
                return {
                    id: i.id,
                    productId: i.productId,
                    productName: i.productName,
                    sku: i.sku,
                    quantity: i.quantity,
                    baseQuantity: (i as any).baseQuantity ?? 0,
                    // Đơn vị bán suy từ hệ số quy đổi — "Cập nhật"/"Sao chép" phiếu phải giữ đơn vị (soát F3)
                    donVi, heSo,
                    unitPrice: i.unitPrice,
                    discount: i.discount,
                    discountType: (i as any).discountType ?? 'fixed',
                    lineTotal: i.lineTotal,
                    costPrice: (i as any).product?.costPrice ?? null,
                    product: (i as any).product ? { costPrice: (i as any).product.costPrice } : undefined,
                }
            }),
            cogs,
            profit: t.total - cogs,
            thieuGiaVon,
            // Nguồn phiếu + việc làm được (02/12/2026): giao diện chỉ hiện nút bấm được — lib/nguonPhieu.ts
            nguon,
            nhanNguon: NHAN_NGUON[nguon],
            viecDuocLam: viecDuocLam(t as any),
            // Nợ còn lại THẬT (đã trừ phần trả hàng trừ nợ); null = không đọc được phiếu trả
            conNo,
            daTraHang: tra?.soPhieuTra ? { tien: tra.daTra, truNo: tra.truNo, soPhieu: tra.soPhieuTra, ma: tra.maPhieuTra } : null,
            daGiamGia: tra?.maGiamGia.length ? { tien: tra.giamGia, ma: tra.maGiamGia } : null,
            dauHuy: t.status === 'voided' ? docDauHuy(t.notes) : null,
            salespersonId: (t as any).salespersonId || null,
            salespersonName: (t as any).salespersonName || null,
            discountType: (t as any).discountType || 'fixed',
            subtotal: t.subtotal,
            discount: t.discount,
            tax: t.tax,
            total: t.total,
            payments: t.payments.map(p => {
                const ngayThu = p.type !== 'credit' ? ngayThuKV?.get(String(p.reference || '').trim()) : undefined
                return {
                    type: p.type,
                    amount: p.amount,
                    reference: p.reference,
                    // Chỉ có khi kemNgayThu=1 và mẩu là phiếu thu RIÊNG KiotViet đã biết ngày
                    ...(ngayThu ? { ngayThu: ngayThu.toISOString() } : {}),
                }
            }),
            amountReceived: t.amountReceived,
            change: t.change,
            status: t.status,
            createdBy: t.createdBy,
            createdByName: t.createdByName || (t.createdBy ? userMap[t.createdBy] : null) || null,
            notes: t.notes,
            createdAt: t.createdAt.toISOString(),
            transactionDate: t.transactionDate?.toISOString() || t.createdAt.toISOString(),
            returnedAt: t.returnedAt?.toISOString(),
            returnReason: t.returnReason,
            branchId: t.branchId || null,
            branchName: t.branchId ? (branchMap[t.branchId] || null) : null,
            channel: (t as any).channel || 'direct',
            // Tình trạng HĐĐT — FE lọc "Đã/Chưa xuất HĐ" + badge cần 2 trường này
            vatStatus: (t as any).vatStatus || 'none',
            vatInvoiceNumber: (t as any).vatInvoiceNumber || null,
            customerCode: (t.customerId ? custMap.get(t.customerId)?.code : null) || null,
            /* Thông tin xuất HĐ: phiếu có ghi người mua riêng (vatBuyerInfo — màn đơn / Lấy từ Shopee) thì
             * ưu tiên; không thì lấy hồ sơ khách. null = khách lẻ không gắn hồ sơ. */
            hoaDon: thongTinHoaDonPhieu(t, t.customerId ? custMap.get(t.customerId) : null),
            // Cột "Lấy HĐ" (18/10/2026) — danh sách dựng TỪNG TRƯỜNG nên cột mới phải kê ở đây,
            // thiếu là FE lọc "Khách lấy HĐ" ra rỗng dù DB đã bật (lỗi đúng ngày ra mắt)
            layHoaDon: (t as any).layHoaDon === true,
            }
        })

        const response = {
            success: true,
            data: {
                items: (await xemGiaVon(req)) ? data : data.map(boGiaVonPhieuBan),
                total: filteredTotal,
                page: pageNum,
                pageSize: size,
                totalPages: Math.ceil(filteredTotal / size),
                ...(ngayThuKVDu !== undefined ? { ngayThuKV: ngayThuKVDu } : {}),
            },
        }
        res.json(response)
    } catch (err) {
        console.error('Get transactions error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// GET /api/transactions/stats — thẻ số liệu trang Giao dịch, THEO ĐÚNG BỘ LỌC của danh sách
/* LÀM LẠI 02/12/2026 (soát F13):
 *  - Cùng điều kiện lọc với GET / (dieuKienLocGiaoDich): tìm kiếm, nguồn, thanh toán, thu ngân, NV bán, khách, Lấy HĐ,
 *    HĐĐT. Trạng thái KHÔNG áp vào thẻ (thẻ là doanh thu / nợ / huỷ / trả của bộ lọc; tab trạng thái lấy số từ
 *    theoTrangThai). Chip nguồn lấy số KHÔNG áp nguồn (chọn một nguồn không làm các chip khác về 0).
 *  - Khoảng ngày theo NGÀY VN + NGÀY BÁN. Bản cũ `new Date('YYYY-MM-DD')` = 07:00 giờ VN và `setHours(23,59)` theo giờ máy
 *    chủ UTC ⇒ hụt 7 tiếng đầu kỳ, lấn 7 tiếng sang ngày sau.
 *  - Không tải cả nghìn phiếu kèm dòng hàng + thanh toán vào bộ nhớ để cộng: số tổng dùng groupBy / aggregate (đúng
 *    tuyệt đối mọi khoảng ngày). Chỉ biểu đồ + chip nguồn đọc từng phiếu (chỉ vài cột), có trần và NÓI RA khi chạm trần.
 *  - Bộ nhớ đệm 30 giây theo trọn bộ lọc (bản cũ 300 giây, khoá chỉ theo ngày). */
router.get('/stats', authMiddleware, requirePermission('pos.view'), napPhamViBaoCao, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const schema = req.user?.storeSchema || 'default'
        const q: any = { ...req.query }
        const pv = await phamViBaoCao(req) // đã nạp ở napPhamViBaoCao — dùng cho khoá đệm

        const now = new Date()
        const VN_MS = 7 * 3600_000
        const vnNow = new Date(now.getTime() + VN_MS)
        const vnHourNow = vnNow.getUTCHours()
        const todayStart = new Date(Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), vnNow.getUTCDate()) - VN_MS)
        const yesterdayStart = new Date(todayStart.getTime() - 86400_000)
        const tomorrowStart = new Date(todayStart.getTime() + 86400_000)
        const ngayVN = (d: Date) => new Date(d.getTime() + VN_MS).toISOString().slice(0, 10)
        const ngayBan = (t: { transactionDate?: Date | null; createdAt: Date }) => t.transactionDate || t.createdAt

        // Không chọn ngày ⇒ 30 ngày gần nhất (như cũ), cắt theo ngày VN
        if (!(q.startDate ?? q.from) && !(q.endDate ?? q.to)) {
            q.startDate = ngayVN(new Date(todayStart.getTime() - 29 * 86400_000))
            q.endDate = ngayVN(todayStart)
        }
        const rangeStart = mocNgayVN(q.startDate ?? q.from)
        const rangeEnd = mocNgayVN(q.endDate ?? q.to, true)

        // Khoá phải khớp pattern invalidate `${schema}:*:transactions:*`, tách theo chi nhánh + TRỌN bộ lọc
        const khoaLoc = Object.keys(q).filter(k => q[k] !== undefined && q[k] !== '').sort().map(k => `${k}=${String(q[k])}`).join('&')
        const statsCacheKey = `${schema}:${khoaPhamVi(pv)}:transactions:stats2:${khoaLoc}`
        const cachedStats = await cacheGet(statsCacheKey)
        if (cachedStats) return res.json(cachedStats)

        const dkKhongTrangThai = dieuKienLocGiaoDich(req, q, { boTrangThai: true })
        const dkKhongNguon = dieuKienLocGiaoDich(req, q, { boNguon: true })
        const DOANH_THU = { status: { in: ['completed', 'partial'] } }

        // 1) Theo trạng thái — đếm + cộng ĐÚNG TUYỆT ĐỐI (TUẦN TỰ: pool prod 1 kết nối)
        const theoTT: any[] = await (prisma.transaction as any).groupBy({
            by: ['status'],
            where: { AND: dkKhongTrangThai },
            _count: { _all: true },
            _sum: { total: true, amountReceived: true },
        })
        const tt = (s: string) => theoTT.find((r: any) => r.status === s)
        const dem = (s: string) => Number(tt(s)?._count?._all) || 0
        const cong = (s: string, f: 'total' | 'amountReceived' = 'total') => Number(tt(s)?._sum?.[f]) || 0
        const theoTrangThai: Record<string, { soPhieu: number; tien: number }> = {}
        for (const r of theoTT) theoTrangThai[String(r.status)] = { soPhieu: Number(r._count?._all) || 0, tien: Number(r._sum?.total) || 0 }

        const totalOrders = theoTT.reduce((s: number, r: any) => s + (Number(r._count?._all) || 0), 0)
        const totalRevenue = cong('completed') + cong('partial')
        const completedCount = dem('completed') + dem('partial')

        // 2) Trả hàng + nợ còn lại: phiếu đã có trả hàng trong bộ lọc ⇒ đọc phiếu trả (phần trừ nợ, tổng đã trả)
        let noTruBangHang = 0, tienDaTra = 0, soPhieuCoTra = 0, tienGiamGia = 0, soPhieuGiamGia = 0
        let noChuaTruTra = false
        const coTra: any[] = await prisma.transaction.findMany({
            where: { AND: [...dkKhongTrangThai, { NOT: { returnedAt: null } }, { NOT: { status: 'voided' } }] },
            select: { id: true, receiptNumber: true, status: true, total: true, amountReceived: true },
            take: 20001,
        })
        const traHangCatBot = coTra.length > 20000
        if (traHangCatBot) coTra.length = 20000
        try {
            for (let i = 0; i < coTra.length; i += 1000) {
                const lo = coTra.slice(i, i + 1000)
                const m = await traHangTheoPhieu(prisma, lo.map((t: any) => ({ id: t.id, receiptNumber: t.receiptNumber })))
                for (const t of lo) {
                    const x = m.get(t.id)
                    if (!x) continue
                    tienDaTra += x.daTra
                    if (x.soPhieuTra) soPhieuCoTra += 1
                    tienGiamGia += x.giamGia
                    if (x.maGiamGia.length) soPhieuGiamGia += 1
                    if (t.status === 'partial') noTruBangHang += Math.min(x.truNo, Math.max(0, (Number(t.total) || 0) - (Number(t.amountReceived) || 0)))
                }
            }
        } catch (e) {
            // Không đoán: nợ hiện theo total − đã thu và NÓI là chưa trừ phần trả hàng
            noChuaTruTra = true
            console.warn('[giao-dich/stats] không đọc được phiếu trả — nợ chưa trừ phần trả hàng:', moTaLoi(e))
        }
        const totalDebt = Math.max(0, cong('partial') - cong('partial', 'amountReceived') - noTruBangHang)

        // 3) Hôm nay / hôm qua — độc lập với khoảng ngày đang lọc (lọc "Hôm nay" vẫn thấy hôm qua), cùng các lọc khác
        const hqTx: any[] = await prisma.transaction.findMany({
            where: {
                AND: [
                    ...dieuKienLocGiaoDich(req, q, { boNgay: true, boTrangThai: true }),
                    DOANH_THU,
                    { OR: [{ transactionDate: { gte: yesterdayStart, lt: tomorrowStart } }, { transactionDate: null, createdAt: { gte: yesterdayStart, lt: tomorrowStart } }] },
                ],
            },
            select: { total: true, createdAt: true, transactionDate: true },
        })
        const todayTx = hqTx.filter(t => ngayBan(t) >= todayStart)
        const yesterdayTx = hqTx.filter(t => ngayBan(t) < todayStart)
        const revenueToday = todayTx.reduce((s, t) => s + (Number(t.total) || 0), 0)
        const revenueYesterday = yesterdayTx.reduce((s, t) => s + (Number(t.total) || 0), 0)
        const byHour: { hour: number; revenue: number; count: number }[] = []
        for (let h = 0; h <= vnHourNow; h++) {
            const hourTx = todayTx.filter(t => new Date(ngayBan(t).getTime() + VN_MS).getUTCHours() === h)
            byHour.push({ hour: h, revenue: hourTx.reduce((s, t) => s + (Number(t.total) || 0), 0), count: hourTx.length })
        }

        // 4) Biểu đồ theo ngày (≤ 62 ngày) / theo tháng + chip nguồn — đọc từng phiếu, vài cột, có trần
        const TRAN_BIEU_DO = 60000
        const dongBieuDo: any[] = await prisma.transaction.findMany({
            where: { AND: dkKhongNguon },
            select: { receiptNumber: true, channel: true, createdByName: true, status: true, total: true, createdAt: true, transactionDate: true },
            orderBy: { createdAt: 'desc' },
            take: TRAN_BIEU_DO + 1,
        })
        const catBotBieuDo = dongBieuDo.length > TRAN_BIEU_DO
        if (catBotBieuDo) dongBieuDo.length = TRAN_BIEU_DO
        const locNguon = new Set(String(q.nguon || '').split(',').map((s: string) => s.trim()).filter(Boolean))
        const theoNguonMap = new Map<string, { soPhieu: number; doanhThu: number }>()
        const tuNgay = rangeStart || new Date(todayStart.getTime() - 29 * 86400_000)
        const denNgay = rangeEnd || tomorrowStart
        const soNgay = Math.max(1, Math.round((denNgay.getTime() - tuNgay.getTime()) / 86400_000))
        const chiaTheo: 'ngay' | 'thang' = soNgay <= 62 ? 'ngay' : 'thang'
        const xo = new Map<string, { revenue: number; count: number }>()
        if (chiaTheo === 'ngay') {
            for (let d = 0; d < soNgay; d++) xo.set(ngayVN(new Date(tuNgay.getTime() + d * 86400_000)), { revenue: 0, count: 0 })
        }
        for (const t of dongBieuDo) {
            const n = nguonCuaPhieu(t)
            const x = theoNguonMap.get(n) || { soPhieu: 0, doanhThu: 0 }
            x.soPhieu += 1
            if (t.status === 'completed' || t.status === 'partial') x.doanhThu += Number(t.total) || 0
            theoNguonMap.set(n, x)
            // Biểu đồ: chỉ phiếu doanh thu, ĐÚNG nguồn đang lọc
            if (!(t.status === 'completed' || t.status === 'partial')) continue
            if (locNguon.size && !locNguon.has(n)) continue
            const ngay = ngayVN(ngayBan(t))
            const khoa = chiaTheo === 'ngay' ? ngay : ngay.slice(0, 7)
            const o = xo.get(khoa) || { revenue: 0, count: 0 }
            o.revenue += Number(t.total) || 0
            o.count += 1
            xo.set(khoa, o)
        }
        const byDay = [...xo.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, v]) => ({ date, revenue: v.revenue, count: v.count }))
        const theoNguon = [...theoNguonMap.entries()]
            .map(([nguon, v]) => ({ nguon, nhan: NHAN_NGUON[nguon as keyof typeof NHAN_NGUON] || nguon, soPhieu: v.soPhieu, doanhThu: v.doanhThu }))
            .sort((a, b) => b.soPhieu - a.soPhieu)

        // 5) Phương thức thanh toán — tiền + số dòng thanh toán, phiếu doanh thu của bộ lọc
        const paymentBreakdown: Record<string, number> = {}
        const paymentOrders: Record<string, number> = {}
        try {
            const pt: any[] = await (prisma.payment as any).groupBy({
                by: ['type'],
                where: { transaction: { AND: [...dkKhongTrangThai, DOANH_THU] } },
                _sum: { amount: true },
                _count: { _all: true },
            })
            for (const r of pt) {
                paymentBreakdown[String(r.type)] = Number(r._sum?.amount) || 0
                paymentOrders[String(r.type)] = Number(r._count?._all) || 0
            }
        } catch (e) { console.warn('[giao-dich/stats] không cộng được theo phương thức thanh toán:', moTaLoi(e)) }

        // 6) Mặt hàng bán chạy (theo tiền) — phiếu doanh thu của bộ lọc (bản cũ bỏ sót đơn ghi nợ)
        let topProducts: Array<{ id: string; name: string; quantity: number; revenue: number }> = []
        try {
            const sp: any[] = await (prisma.transactionItem as any).groupBy({
                by: ['productId'],
                where: { transaction: { AND: [...dkKhongTrangThai, DOANH_THU] } },
                _sum: { quantity: true, lineTotal: true },
                orderBy: { _sum: { lineTotal: 'desc' } },
                take: 10,
            })
            const ten = sp.length ? await prisma.product.findMany({ where: { id: { in: sp.map((r: any) => r.productId) } }, select: { id: true, name: true } }) : []
            const tenMap = new Map(ten.map((p: any) => [p.id, p.name]))
            topProducts = sp.map((r: any) => ({
                id: r.productId, name: tenMap.get(r.productId) || '(mặt hàng đã xoá)',
                quantity: Number(r._sum?.quantity) || 0, revenue: Number(r._sum?.lineTotal) || 0,
            }))
        } catch (e) { console.warn('[giao-dich/stats] không xếp được mặt hàng bán chạy:', moTaLoi(e)) }

        // 7) Thu ngân + nhân viên bán có phiếu trong KHOẢNG NGÀY (cho ô lọc) — tên theo hồ sơ hiện tại
        const dkNgay = dieuKienLocGiaoDich(req, { startDate: q.startDate ?? q.from, endDate: q.endDate ?? q.to })
        const tn: any[] = await (prisma.transaction as any).groupBy({ by: ['createdBy', 'createdByName'], where: { AND: dkNgay }, _count: { _all: true } })
        const nv: any[] = await (prisma.transaction as any).groupBy({ by: ['salespersonId', 'salespersonName'], where: { AND: [...dkNgay, { NOT: { salespersonId: null } }] }, _count: { _all: true } })
        const idNguoi = [...new Set([...tn.map((r: any) => r.createdBy), ...nv.map((r: any) => r.salespersonId)].filter(Boolean))] as string[]
        const nguoi = idNguoi.length ? await prisma.user.findMany({ where: { id: { in: idNguoi } }, select: { id: true, name: true } }) : []
        const tenNguoi = new Map(nguoi.map((u: any) => [u.id, u.name]))
        const gom = (rows: any[], khoaId: string, khoaTen: string) => {
            const m = new Map<string, { id: string; name: string; soPhieu: number }>()
            for (const r of rows) {
                const id = r[khoaId]
                if (!id) continue
                const x = m.get(id) || { id, name: tenNguoi.get(id) || r[khoaTen] || id, soPhieu: 0 }
                x.soPhieu += Number(r._count?._all) || 0
                if (!tenNguoi.get(id) && r[khoaTen]) x.name = r[khoaTen]
                m.set(id, x)
            }
            return [...m.values()].sort((a, b) => b.soPhieu - a.soPhieu)
        }
        const cashiers = gom(tn, 'createdBy', 'createdByName')
        const nhanVien = gom(nv, 'salespersonId', 'salespersonName')

        const statsResponse = {
            success: true,
            data: {
                totalOrders,
                totalRevenue,
                completedCount,
                voidedCount: dem('voided'),
                returnedCount: dem('returned'),
                revenueToday,
                revenueYesterday,
                ordersToday: todayTx.length,
                ordersYesterday: yesterdayTx.length,
                totalDebt,
                debtCount: dem('partial'),
                byHour,
                byDay,
                paymentBreakdown,
                paymentOrders,
                topProducts,
                cashiers: cashiers.map(c => ({ id: c.id, name: c.name })),
                // ── 02/12/2026 ──
                khoang: { tu: q.startDate ?? q.from ?? null, den: q.endDate ?? q.to ?? null },
                chiaTheo,
                theoTrangThai,
                theoNguon,
                traHang: { soPhieu: soPhieuCoTra, tien: tienDaTra },
                giamGiaSauBan: { soPhieu: soPhieuGiamGia, tien: tienGiamGia },
                ...(noChuaTruTra ? { noChuaTruTra: true } : {}),
                ...(traHangCatBot ? { traHangCatBot: true } : {}),
                nhanVien,
                ...(catBotBieuDo ? { catBotBieuDo: true, tranBieuDo: TRAN_BIEU_DO } : {}),
            },
        }
        await cacheSet(statsCacheKey, statsResponse, 30)
        res.json(statsResponse)
    } catch (err) {
        console.error('Get transaction stats error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

/**
 * GET /api/transactions/by-salesperson?from=&to=  — doanh số theo nhân viên bán
 *
 * ⚠ PHẢI KHAI TRƯỚC `/:id`, nếu không Express nuốt luôn thành id.
 *
 * Gom theo `salespersonId` chứ KHÔNG theo `createdBy`: `createdBy` là người bấm
 * máy. Đo 15/08/2026 thấy HUTI bán 20+ đơn/ngày, 14 tỷ doanh thu mà chỉ có
 * ĐÚNG 2 tài khoản — cả cửa hàng ghi chung một login, nên gom theo `createdBy`
 * chỉ ra hai dòng và không nói được ai bán.
 *
 * PHIẾU CHƯA GHI TÊN AI được gom vào một dòng riêng thay vì bỏ đi im lặng:
 * bỏ đi thì tổng các dòng KHÔNG bằng doanh thu thật, người xem cộng lại thấy
 * thiếu mà không hiểu vì sao. Toàn bộ dữ liệu trước hôm nay đều nằm ở dòng đó.
 */
router.get('/by-salesperson', authMiddleware, requirePermission('pos.view'), napPhamViBaoCao, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { from, to } = req.query as any
        if (!from || !to) {
            res.status(400).json({ success: false, error: 'Thiếu khoảng ngày (from, to)' }); return
        }
        // Cắt kỳ theo GIỜ VN: DB lưu UTC, cắt thẳng là lệch 7 tiếng ở hai đầu kỳ.
        const start = new Date(`${String(from).slice(0, 10)}T00:00:00+07:00`)
        const end = new Date(new Date(`${String(to).slice(0, 10)}T00:00:00+07:00`).getTime() + 86400_000)
        if (isNaN(start.getTime()) || isNaN(end.getTime())) {
            res.status(400).json({ success: false, error: 'Khoảng ngày không hợp lệ' }); return
        }

        /* Lọc theo NGÀY BÁN, không theo ngày ghi dòng: cửa hàng nhập lịch sử từ
         * phần mềm cũ có `createdAt` là lúc chạy nhập, cắt theo nó thì doanh số
         * dồn hết vào sai kỳ. Xem [[ngay-ban-vs-ngay-tao-dong]]. */
        const where: any = {
            // ô "Chi nhánh" (lib/phamViBaoCao) — trong AND: chi nhánh chính là một OR, không được đè OR ngày bên dưới
            AND: [locChiNhanhBaoCao(req)],
            // Đơn ghi nợ là 'partial' — lọc mỗi 'completed' là hụt doanh thu.
            status: { in: ['completed', 'partial'] },
            OR: [
                { transactionDate: { gte: start, lt: end } },
                { transactionDate: null, createdAt: { gte: start, lt: end } },
            ],
        }

        /* GOM THEO `salespersonId` THÔI, không gom kèm tên.
         *
         * `salespersonName` là ẢNH CHỤP lúc bán. Gom theo cả hai thì một người
         * đổi tên trong hồ sơ (sửa chính tả, thêm họ) bị XÉ THÀNH NHIỀU DÒNG —
         * phiếu cũ mang tên cũ, phiếu mới mang tên mới, bảng xếp hạng chia đôi
         * doanh số của cùng một người và không ai hiểu vì sao. */
        const rows = await prisma.transaction.groupBy({
            by: ['salespersonId'],
            where,
            _sum: { total: true, tax: true },
            _count: { _all: true },
        })

        /* Tên hiển thị lấy từ hồ sơ HIỆN TẠI để bảng luôn gọi đúng tên người ta
         * đang dùng; ai đã xoá khỏi hồ sơ thì lùi về tên đã lưu trên phiếu gần
         * nhất — mất hồ sơ không được làm mất luôn dòng doanh số. Chạy TUẦN TỰ,
         * pool mỗi cửa hàng chỉ 5 kết nối. */
        const cacId = rows.map((r: any) => r.salespersonId).filter(Boolean) as string[]
        const tenHienTai: Record<string, string> = {}
        if (cacId.length) {
            const nv = await prisma.user.findMany({
                where: { id: { in: cacId } }, select: { id: true, name: true },
            }).catch(() => [])
            for (const u of nv) tenHienTai[u.id] = u.name
        }
        const tenTrenPhieu: Record<string, string> = {}
        for (const id of cacId) {
            if (tenHienTai[id]) continue
            const p = await prisma.transaction.findFirst({
                where: { ...where, salespersonId: id, salespersonName: { not: null } },
                orderBy: { createdAt: 'desc' }, select: { salespersonName: true },
            }).catch(() => null)
            if (p?.salespersonName) tenTrenPhieu[id] = p.salespersonName
        }

        const ds = rows.map((r: any) => {
            const tong = Number(r._sum?.total) || 0
            const thue = Number(r._sum?.tax) || 0
            return {
                nhanVienId: r.salespersonId || null,
                tenNhanVien: r.salespersonId
                    ? (tenHienTai[r.salespersonId] || tenTrenPhieu[r.salespersonId] || '(nhân viên đã xoá)')
                    : 'Chưa ghi tên nhân viên',
                soPhieu: Number(r._count?._all) || 0,
                // `Transaction.total` ĐÃ GỒM thuế — trừ ra mới so được với doanh thu thuần
                doanhThu: tong,
                doanhThuTruocThue: tong - thue,
            }
        }).sort((a: any, b: any) => b.doanhThu - a.doanhThu)

        const tongDoanhThu = ds.reduce((s: number, x: any) => s + x.doanhThu, 0)
        const chuaGhi = ds.find((x: any) => !x.nhanVienId)
        res.json({
            success: true,
            data: {
                ky: { from: String(from).slice(0, 10), to: String(to).slice(0, 10) },
                tongDoanhThu,
                soNhanVienCoDoanhSo: ds.filter((x: any) => x.nhanVienId).length,
                /* Nói thẳng phần chưa ghi tên chiếm bao nhiêu. Bảng xếp hạng mà
                 * 90% doanh thu nằm ở "chưa ghi tên" thì thứ hạng vô nghĩa —
                 * người xem phải biết điều đó trước khi tin bảng. */
                chuaGhiTen: chuaGhi ? {
                    doanhThu: chuaGhi.doanhThu,
                    soPhieu: chuaGhi.soPhieu,
                    tyLePhanTram: tongDoanhThu > 0 ? Math.round((chuaGhi.doanhThu / tongDoanhThu) * 1000) / 10 : 0,
                } : null,
                danhSach: ds,
            },
        })
    } catch (err) {
        console.error('Get sales by salesperson error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

/* GET /api/transactions/ngoai-tuyen — app máy tính hỏi: máy chủ này nhận phiếu lập lúc mất mạng không (27/12/2026).
 * PHẢI đứng trước GET /:id. Máy chủ cũ chưa có đường này thì câu hỏi rơi vào GET /:id và ra 404 ⇒ app hiểu là chưa hỗ trợ.
 * ?so=<số phiếu của máy> ⇒ thêm `phieu`: {id} nếu số đó đã vào sổ, null nếu chưa — app chỉ cho bỏ phiếu khi chắc chắn chưa vào sổ. */
router.get('/ngoai-tuyen', authMiddleware, requirePermission('pos.create_order'), async (req: AuthRequest, res: Response) => {
    try {
        const data: any = { hoTro: true, toiDaNgay: BAN_LUI_TOI_DA_NGAY, gioMayChu: new Date().toISOString() }
        const so = String(req.query.so ?? '')
        if (so) {
            if (!SO_PHIEU_MAY.test(so)) {
                res.status(400).json({ success: false, error: 'Số phiếu của máy không đúng khuôn' })
                return
            }
            data.phieu = await req.storePrisma!.transaction.findUnique({ where: { receiptNumber: so }, select: { id: true } })
        }
        res.json({ success: true, data })
    } catch (err) {
        console.error('Offline sale probe error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

/* GET /api/transactions/luot-ban/:ma — quầy mất câu trả lời lúc lập phiếu thì hỏi: máy chủ này có nhận mã lượt bán không, lượt đó vào sổ chưa
 * (01/01/2027, xem lib/luotBan.ts). Máy chủ chưa có đường này trả 404 ⇒ quầy KHÔNG tự gửi lại, vì gửi lại ở đó là ra hai phiếu. */
router.get('/luot-ban/:ma', authMiddleware, requirePermission('pos.create_order'), async (req: AuthRequest, res: Response) => {
    try {
        const ma = String(req.params.ma)
        if (!MA_LUOT_BAN.test(ma)) {
            res.status(400).json({ success: false, error: 'Mã lượt bán không đúng khuôn' })
            return
        }
        const p = await timPhieuLuot(req.storePrisma!, ma)
        res.json({ success: true, data: { hoTro: true, phieu: p && duocXemPhieuLuot(req, p) ? tomTatPhieuLuot(p) : null } })
    } catch (err) {
        console.error('Sale attempt probe error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// GET /api/transactions/:id
router.get('/:id', authMiddleware, requirePermission('pos.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const branchId = getBranchId(req)
        const transaction = await prisma.transaction.findUnique({
            where: { id: String(req.params.id) },
            include: {
                items: {
                    include: { product: { select: { costPrice: true, baseUnit: true, unitConversions: { select: { fromUnit: true, toUnit: true, conversionRate: true } } } } }
                },
                payments: true
            },
        })

        if (!transaction) {
            res.status(404).json({ success: false, error: 'Transaction not found' })
            return
        }

        // Branch ownership: prevent reading another branch's transaction by id
        if (!canAccessBranch(req, transaction.branchId)) {
            res.status(404).json({ success: false, error: 'Transaction not found' })
            return
        }

        // SĐT / địa chỉ khách cho phiếu in — cùng luật với danh sách phiếu (xem GET /).
        const kh = transaction.customerId
            ? await prisma.customer.findUnique({ where: { id: transaction.customerId }, select: { phone: true, address: true } })
            : null

        /* CHI TIẾT ĐỦ ĐỂ GIAO DIỆN KHỎI ĐOÁN (02/12/2026): nguồn + việc làm được + câu vì sao không làm được (phiếu đồng
         * bộ), đơn vị bán từng dòng, các phiếu trả của phiếu này, nợ còn lại thật, dấu huỷ (ai / lúc nào / lý do). */
        const nguon = await nguonThatCuaPhieu(prisma, transaction as any)
        const viec = viecDuocLam(transaction as any, nguon)
        const lyDoKhongLam: Record<string, string> = {}
        for (const v of ['huy', 'thu_no', 'tra_hang', 'giam_gia', 'cap_nhat', 'chuyen_xe'] as const) {
            const ly = lyDoChanTheoNguon(nguon, transaction.receiptNumber, v)
            if (ly) lyDoKhongLam[v] = ly
        }
        let phieuTra: any[] | null = []
        try {
            phieuTra = await (prisma as any).returnOrder.findMany({
                where: { OR: [{ originalInvoice: transaction.receiptNumber }, { transactionId: transaction.id }] },
                select: {
                    id: true, code: true, status: true, totalRefund: true, refundAmount: true, refundMethod: true, reason: true,
                    staffName: true, createdAt: true,
                    items: { select: { productId: true, productName: true, quantity: true, unitPrice: true, dongId: true, condition: true, returnReason: true, restocked: true } },
                },
                orderBy: { createdAt: 'asc' },
            })
        } catch (e) { console.warn('[giao-dich/:id] không đọc được phiếu trả:', moTaLoi(e)); phieuTra = null }
        const conHieuLuc = (phieuTra || []).filter((r: any) => !PHIEU_TRA_KHONG_TINH.includes(String(r.status)))
        const truNo = conHieuLuc.reduce((s: number, r: any) => s + phanTruNoCuaPhieuTra(r), 0)
        const chungTu = await hoaDonVaPhieuTraSan(prisma, transaction, phieuTra)
        const congTien = (giamGia: boolean) => phieuTra ? conHieuLuc.reduce((s: number, r: any) => s + (laPhieuGiamGia(r.code) === giamGia ? Number(r.totalRefund) || 0 : 0), 0) : null
        const xemVon = await xemGiaVon(req)

        res.json({
            success: true,
            data: {
                ...transaction,
                items: transaction.items.map((i: any) => {
                    const { donVi, heSo } = donViCuaDong(i, i.product)
                    return { ...i, donVi, heSo, product: xemVon && i.product ? { costPrice: i.product.costPrice } : undefined }
                }),
                customerPhone: transaction.customerPhone || kh?.phone || null,
                customerAddress: kh?.address || null,
                createdAt: transaction.createdAt.toISOString(),
                transactionDate: (transaction.transactionDate || transaction.createdAt).toISOString(),
                returnedAt: transaction.returnedAt?.toISOString(),
                nguon,
                nhanNguon: NHAN_NGUON[nguon],
                viecDuocLam: viec,
                lyDoKhongLam,
                phieuTra: phieuTra
                    ? ganDonViMonTra<any>(phieuTra, transaction.items as any, { subtotal: Number(transaction.subtotal) || 0, giamGiaPhieu: tienGiamGiaPhieu(transaction as any) })
                        .map((r: any) => ({ ...r, loai: laPhieuGiamGia(r.code) ? 'giam_gia' : 'tra_hang', truNo: phanTruNoCuaPhieuTra(r), createdAt: r.createdAt?.toISOString?.() ?? r.createdAt }))
                    : null,
                daTraHang: congTien(false),
                daGiamGia: congTien(true),
                conNo: transaction.status === 'partial' ? (phieuTra ? noConLaiCuaPhieu(transaction as any, truNo) : null) : 0,
                dauHuy: transaction.status === 'voided' ? docDauHuy(transaction.notes) : null,
                // Hoá đơn điện tử thật + phiếu trả của đơn sàn (null = không đọc được). Tiền ở daTraHang, conNo không tính phiếu trả của sàn.
                hoaDonDienTu: chungTu.hoaDonDienTu,
                phieuTraSan: chungTu.phieuTraSan,
            },
        })
    } catch (err) {
        console.error('Get transaction error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// GET /api/transactions/:id/chung-tu — chứng từ đi kèm một phiếu bán: vận đơn, tiền về, thẻ kho, bút toán, MISA, và vì sao chưa có hoá đơn. CHỈ ĐỌC.
router.get('/:id/chung-tu', authMiddleware, requirePermission('pos.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const t = await prisma.transaction.findUnique({ where: { id: String(req.params.id) }, include: { payments: true } })
        if (!t || !canAccessBranch(req, t.branchId)) return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu bán này' })
        const quyen = { butToan: await coQuyen(req, 'tax.view'), donSan: await coQuyen(req, 'online_orders.view', 'tax.view') }
        res.json({ success: true, data: await chungTuPhieuBan(prisma, t, await nguonThatCuaPhieu(prisma, t as any), quyen) })
    } catch (e) {
        console.error('[giao-dich/:id/chung-tu]', moTaLoi(e))
        res.status(500).json({ success: false, error: 'Không đọc được chứng từ của phiếu bán này, thử tải lại trang' })
    }
})

/** Phiếu máy bán đã gửi trước đó (theo số phiếu do máy đặt) — đủ để so và để trả lại cho máy. */
const timPhieuMay = (prisma: any, receiptNumber: string) => prisma.transaction.findUnique({
    where: { receiptNumber },
    include: { items: true, payments: true },
})

/** Dòng nhật ký «bỏ phiếu» của một số do máy đặt (POST /ngoai-tuyen/bo). Mã dòng đặt theo số phiếu để tìm bằng khoá chính: phiếu nào của máy bán
 *  hàng cũng phải hỏi hai lần, mà nhật ký không có chỉ mục theo mã phiếu nên tìm kiểu khác là quét mọi dòng nhật ký về phiếu bán. */
const idBoPhieuMay = (so: string) => `bo-phieu-may-${so}`
const timPhieuMayDaBo = (prisma: any, so: string) => prisma.auditLog.findUnique({ where: { id: idBoPhieuMay(so) }, select: { id: true, createdAt: true } })

/** Gửi và báo bỏ CÙNG một số phải nối đuôi nhau: chạy cùng lúc thì bên nào cũng thấy số còn trống ⇒ phiếu vào sổ mà máy đã bỏ (28/12/2026). */
const khoaSoPhieuMay = (tx: any, so: string) => tx.$queryRawUnsafe(`SELECT 1 AS ok FROM pg_advisory_xact_lock(hashtext($1))`, `phieu-may:${so}`)

/** Trả lời một phiếu ĐÃ GHI ở lượt gửi trước: đúng phiếu đó thì coi như xong, khác nội dung thì nói rõ, không bao giờ ghi thêm.
 *  `chiNhanh` = chi nhánh máy ghi trên phiếu: trùng chi nhánh của phiếu đã ghi thì người gửi đang đứng ở chi nhánh khác vẫn được trả lời.
 *  Phiếu ghi lúc phiên chưa gắn chi nhánh (branchId null) không thuộc chi nhánh nào để mà giấu: người ở chi nhánh gửi thay mà nghe «phiếu
 *  khác» là máy lấy số mới, ghi hai phiếu. */
const traPhieuMayDaCo = async (req: AuthRequest, res: Response, daCo: any, chiNhanh?: string) => {
    const duocXem = !daCo.branchId || canAccessBranch(req, daCo.branchId) || (!!chiNhanh && chiNhanh === daCo.branchId)
    if (!duocXem || !(await laPhieuDaGhi(req.storePrisma, daCo, req.body))) {
        res.status(409).json({ success: false, code: 'TRUNG_SO', error: `Số phiếu ${daCo.receiptNumber} đã có trên máy chủ nhưng là một phiếu khác.` })
        return
    }
    res.json({
        success: true,
        data: {
            ...daCo,
            daCo: true,
            createdAt: daCo.createdAt.toISOString(),
            transactionDate: (daCo.transactionDate || daCo.createdAt).toISOString(),
        },
    })
}

/* POST /api/transactions/ngoai-tuyen — phiếu lập trên máy bán lúc mất mạng, gửi lên sau (27/12/2026, xem lib/banNgoaiTuyen.ts).
 * Gửi lại bao nhiêu lần cũng chỉ ghi MỘT phiếu: số phiếu do máy đặt, đã có thì trả lại phiếu cũ kèm daCo. Còn lại đi đúng đường
 * bán hàng bên dưới: trừ kho, công nợ, bút toán, chặn bán âm y như bán lúc có mạng.
 * Những thứ có thể đã đổi trong lúc máy mất mạng (hàng / khách bị xoá, kỳ đã khoá sổ) được soát trước để trả 409 kèm lý do — để rơi
 * vào khoá ngoại trong giao dịch thì chỉ ra 500, máy bán cứ gửi lại mãi mà người bán không biết phải làm gì. */
router.post('/ngoai-tuyen', authMiddleware, requirePermission('pos.create_order'), validate(BanNgoaiTuyenSchema), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { nguoiBan, chiNhanh, ...phieu } = req.body
        req.body = phieu
        if (req.body.revisionOfId) {
            res.status(400).json({ success: false, error: 'Cập nhật hoá đơn cũ phải làm lúc có mạng.' })
            return
        }
        // Tra số TRƯỚC mọi lý do từ chối bên dưới: 409 nào của đường này cũng có nghĩa «số này chưa vào sổ», app dựa vào đó để cho bỏ phiếu
        const daCo = await timPhieuMay(prisma, req.body.receiptNumber)
        if (daCo) return await traPhieuMayDaCo(req, res, daCo, chiNhanh)
        /* Số đã được báo BỎ trên máy (POST /ngoai-tuyen/bo): thu ngân bỏ hẳn, hoặc đưa lại vào giỏ rồi bán thành phiếu khác. Nó chỉ quay lại
         * khi máy chạy từ một bản chép cũ của thư mục dữ liệu ⇒ ghi là trừ kho và tính nợ khách lần hai (28/12/2026). */
        const daBo = await timPhieuMayDaBo(prisma, req.body.receiptNumber)
        if (daBo) {
            res.status(409).json({ success: false, code: 'DA_BO', error: new PhieuMayDaBo(req.body.receiptNumber, daBo.createdAt).message })
            return
        }
        // Đổi chi nhánh đúng lúc máy đang gửi: phiếu phải trừ kho và lên doanh số ở chi nhánh đã bán
        const chiNhanhPhien = getBranchId(req)
        if (chiNhanh && chiNhanhPhien && chiNhanh !== chiNhanhPhien) {
            res.status(409).json({ success: false, code: 'SAI_CHI_NHANH', error: 'Phiếu này bán ở chi nhánh khác. Đổi sang chi nhánh đó rồi gửi lại.' })
            return
        }

        const gio = gioBanCuaMay(req.body.transactionDate)
        if (!gio.ok) {
            res.status(409).json({ success: false, code: 'QUA_CU', error: gio.loi })
            return
        }
        const khoa = await khoaSoChan(prisma, getBranchId(req), gio.luc)
        if (khoa) {
            res.status(409).json({
                success: false, code: 'PERIOD_LOCKED',
                error: `Sổ kế toán đã khoá đến ngày ${khoa.lockDate.split('-').reverse().join('/')}, phiếu này bán trong kỳ đó nên chưa ghi được. Mở khoá sổ trên web rồi gửi lại.`,
            })
            return
        }
        const maHang = [...new Set(req.body.items.map((i: any) => String(i.productId)))] as string[]
        const conHang = new Set((await prisma.product.findMany({ where: { id: { in: maHang } }, select: { id: true } })).map((p: any) => p.id))
        const hangMat = req.body.items.find((i: any) => !conHang.has(String(i.productId)))
        if (hangMat) {
            res.status(409).json({ success: false, code: 'HANG_DA_XOA', error: `Mặt hàng "${hangMat.productName}" không còn trong danh mục của cửa hàng.` })
            return
        }
        if (req.body.customerId && !(await prisma.customer.findUnique({ where: { id: req.body.customerId }, select: { id: true } }))) {
            res.status(409).json({ success: false, code: 'KHACH_DA_XOA', error: `Khách "${req.body.customerName || ''}" không còn trong danh sách khách hàng.` })
            return
        }
        // Khuyến mãi bị xoá trong lúc mất mạng: phiếu đã bán đúng giá đó rồi, chỉ bỏ phần đếm lượt dùng
        if (req.body.appliedPromotionIds?.length) {
            const con = await prisma.promotion.findMany({ where: { id: { in: req.body.appliedPromotionIds } }, select: { id: true } })
            const conId = new Set(con.map((p: any) => p.id))
            req.body.appliedPromotionIds = req.body.appliedPromotionIds.filter((id: string) => conId.has(id))
        }
        // Người khác gửi thay ⇒ phiếu đứng tên NGƯỜI BÁN (báo cáo chốt ca lọc theo createdBy + giờ bán: đứng tên người gửi thì tiền của ca
        // này rơi vào ca kia), và nhật ký ghi ai đã gửi. Tài khoản người bán không còn ⇒ đứng tên người gửi.
        const nguoiLap = nguoiBan && nguoiBan !== req.user!.userId
            ? await prisma.user.findUnique({ where: { id: String(nguoiBan) }, select: { id: true, name: true } })
            : null
        req.body.transactionDate = gio.luc.toISOString()
        await banHang(req, res, nguoiLap)
        if (nguoiLap && res.statusCode === 201) {
            const nguoiGui = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { name: true } })
            await prisma.auditLog.create({
                data: {
                    userId: req.user!.userId, userName: nguoiGui?.name || null, action: 'gui_thay_phieu', entity: 'Transaction', entityId: req.body.receiptNumber,
                    details: `Gửi thay phiếu ${req.body.receiptNumber} do ${nguoiLap.name} bán lúc ${gioVN(gio.luc)} (mất mạng)`,
                },
            })
        }
    } catch (err) {
        console.error('Offline transaction error:', err)
        if (!res.headersSent) res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

/* POST /api/transactions/ngoai-tuyen/bo — phiếu bán lúc mất mạng bị thu ngân bỏ ngay trên máy, không bao giờ vào sổ: ghi một dòng nhật ký
 * để chủ shop biết. Gửi lại không ghi thêm dòng; số đó đã nằm trong sổ ⇒ 409 DA_GHI (app báo người bán huỷ phiếu trên màn Hoá đơn). */
router.post('/ngoai-tuyen/bo', authMiddleware, requirePermission('pos.create_order'), validate(BoPhieuMaySchema), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const so = req.body.receiptNumber
        const nguoiGui = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { name: true } })
        const kq = await prisma.$transaction(async (tx) => {
            await khoaSoPhieuMay(tx, so)
            if (await tx.transaction.findUnique({ where: { receiptNumber: so }, select: { id: true } })) return 'da_ghi'
            if (await timPhieuMayDaBo(tx, so)) return 'da_bao'
            await tx.auditLog.create({
                data: {
                    id: idBoPhieuMay(so), userId: req.user!.userId, userName: nguoiGui?.name || req.body.nguoiBo, action: 'bo_phieu_may', entity: 'Transaction', entityId: so,
                    details: chuBoPhieu(req.body),
                },
            })
            return 'moi'
        }, GIAO_DICH)
        if (kq === 'da_ghi') {
            res.status(409).json({ success: false, code: 'DA_GHI', error: `Phiếu ${so} đã nằm trong sổ máy chủ.` })
            return
        }
        res.json({ success: true, data: { daCo: kq === 'da_bao' } })
    } catch (err) {
        console.error('Offline discard log error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// POST /api/transactions — POS Checkout
router.post('/', authMiddleware, requirePermission('pos.create_order'), validate(CreateTransactionSchema), async (req: AuthRequest, res: Response) => {
    try {
        if (await traPhieuLuotDaCo(req, res)) return
    } catch (err) {
        // chưa biết lượt này đã ghi chưa thì đừng ghi: quầy gửi lại sau
        console.error('Sale attempt lookup error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
        return
    }
    await banHang(req, res)
})

/** Phiếu của một lượt bán: mã lượt chính là khoá chính của phiếu (lib/luotBan.ts). */
const timPhieuLuot = (prisma: any, ma: string) => prisma.transaction.findUnique({ where: { id: ma }, include: { items: true, payments: true } })
const duocXemPhieuLuot = (req: AuthRequest, p: any) => !p.branchId || canAccessBranch(req, p.branchId)
const tomTatPhieuLuot = (p: any) => ({
    id: p.id, receiptNumber: p.receiptNumber, total: p.total, amountReceived: p.amountReceived, status: p.status, createdAt: p.createdAt.toISOString(),
})

/** Lượt bán này đã vào sổ ở lần gửi trước ⇒ trả lời luôn bằng phiếu đó, không ghi nữa. true = đã trả lời; false = chưa có phiếu nào của lượt này. */
async function traPhieuLuotDaCo(req: AuthRequest, res: Response): Promise<boolean> {
    const ma = req.body?.maLuotBan
    if (!ma) return false
    const daCo = await timPhieuLuot(req.storePrisma!, String(ma))
    if (!daCo) return false
    if (!duocXemPhieuLuot(req, daCo)) {
        res.status(409).json({ success: false, code: 'TRUNG_LUOT', error: 'Đơn này đã lưu thành phiếu ở chi nhánh khác. Mở chi nhánh đó xem lại trước khi lập thêm.' })
        return true
    }
    if (!(await laLuotDaGhi(req.storePrisma, daCo, req.body))) {
        res.status(409).json({
            success: false, code: 'LUOT_DA_GHI', data: tomTatPhieuLuot(daCo),
            error: `Lần bấm trước đã lưu thành phiếu ${daCo.receiptNumber} (${Math.round(daCo.total).toLocaleString('vi-VN')}đ). Giỏ hàng đã đổi sau đó nên chưa lưu thêm.`,
        })
        return true
    }
    res.json({
        success: true,
        data: {
            ...daCo,
            daCo: true,
            createdAt: daCo.createdAt.toISOString(),
            transactionDate: (daCo.transactionDate || daCo.createdAt).toISOString(),
        },
    })
    return true
}

/** Ghi một phiếu bán (POST / và POST /ngoai-tuyen). Chỉ BanNgoaiTuyenSchema cho qua receiptNumber / transactionDate.
 *  `nguoiLap` = người đứng tên phiếu khi không phải người đang gọi (gửi thay phiếu bán lúc mất mạng); thẻ kho, nợ vẫn ghi người gọi. */
async function banHang(req: AuthRequest, res: Response, nguoiLap?: { id: string; name: string } | null) {
    try {
        const prisma = req.storePrisma!
        const branchId = getBranchId(req)
        const { items, payments, appliedPromotionIds, ...txData } = req.body

        if (!items || !Array.isArray(items) || items.length === 0) {
            res.status(400).json({ success: false, error: 'Items are required' })
            return
        }

        // Van-sales context: when x-warehouse-id is present, this checkout sells from
        // a vehicle's mobile warehouse instead of the main store stock. Stock for the
        // sale must come from WarehouseStock (loaded onto the vehicle ahead of time)
        // rather than from Product.stock, which was already decremented at trip-load.
        const warehouseHeader = req.headers['x-warehouse-id']
        const salesTripHeader = req.headers['x-sales-trip-id']
        const vanWarehouseId = Array.isArray(warehouseHeader) ? warehouseHeader[0] : warehouseHeader
        const salesTripId = Array.isArray(salesTripHeader) ? salesTripHeader[0] : salesTripHeader
        const isVanSale = !!vanWarehouseId

        /* BÁN TRÊN XE PHẢI VÀO MỘT CHUYẾN ĐANG CHẠY, ĐÚNG KHO XE CỦA CHUYẾN (02/12/2026).
         * Trước đây máy chủ tin header: POS/app giữ chuyến đã chọn kể cả khi chuyến đã đóng ⇒ đơn vẫn trừ kho xe (đã dồn
         * về kho chính lúc đóng ⇒ 409 "chỉ còn 0 trên xe") hoặc cộng số bán vào chuyến đã chốt sổ; thiếu mã chuyến thì
         * trừ kho xe mà không chuyến nào biết. Chốt lần nữa TRONG giao dịch (updateMany theo trạng thái) để chuyến đóng
         * đúng lúc đang bán không lọt. */
        let chuyenBan: { id: string; code: string; status: string; warehouseId: string } | null = null
        if (isVanSale) {
            chuyenBan = salesTripId
                ? await (prisma as any).salesTrip.findUnique({
                    where: { id: String(salesTripId) },
                    select: { id: true, code: true, status: true, warehouseId: true },
                }).catch(() => null)
                : null
            if (!chuyenBan) {
                res.status(409).json({ success: false, error: 'POS đang ở chế độ bán trên xe nhưng không tìm thấy chuyến — chọn lại chuyến hoặc tắt chế độ bán trên xe.' })
                return
            }
            if (String(chuyenBan.warehouseId) !== String(vanWarehouseId)) {
                res.status(409).json({ success: false, error: `Kho xe gửi lên không phải kho của chuyến ${chuyenBan.code} — chọn lại chuyến trên POS.` })
                return
            }
            if (!CHUYEN_DANG_BAN.includes(chuyenBan.status)) {
                res.status(409).json({ success: false, error: `Chuyến ${chuyenBan.code} ${nhanTrangThaiChuyen(chuyenBan.status)} — không bán thêm được. Chọn chuyến đang chạy hoặc tắt chế độ bán trên xe.` })
                return
            }
        }

        // Get user info
        const user = await prisma.user.findUnique({ where: { id: req.user!.userId } })

        /* NHÂN VIÊN ĐƯỢC TÍNH DOANH SỐ.
         *
         * Phải TRA LẠI trong DB, không dùng tên client gửi lên — nếu tin thẳng
         * thì ai cũng sửa được doanh số của người khác bằng cách đổi payload.
         * Chọn phải là nhân viên CÒN LÀM: gán doanh số cho người đã nghỉ là
         * đường để lách chỉ tiêu.
         *
         * Không chọn thì mặc định chính người đang bấm máy — cửa hàng nhỏ một
         * người vừa bán vừa thu tiền vẫn có số liệu đúng mà không phải thao tác
         * gì thêm. Chạy TUẦN TỰ, pool mỗi cửa hàng chỉ 5 kết nối. */
        let nvBan: { id: string; name: string } | null =
            nguoiLap ?? (user ? { id: user.id, name: user.name } : null)
        const nvBanId = String(txData.salespersonId || '').trim()
        if (nvBanId && nvBanId !== nvBan?.id) {
            const nv = await prisma.user.findFirst({
                where: { id: nvBanId, employeeStatus: 'active' },
                select: { id: true, name: true },
            }).catch(() => null)
            // Không tìm thấy / đã nghỉ → GIỮ mặc định, không ghi id rác vào sổ
            if (nv) nvBan = nv
        }

        // Generate receipt number
        const count = await prisma.transaction.count()
        let receiptNumber = txData.receiptNumber || `HD${Date.now()}${String(count + 1).padStart(4, '0')}`

        // If this is a revision of an existing transaction, generate .1/.2/.3 suffix.
        // Giữ base + suffix ra biến riêng để retry khi 2 revise đồng thời đụng số (P2002).
        let revisionBaseReceipt: string | null = null
        let revisionSuffix = 0
        // Bản gốc đầy đủ (kèm dòng hàng) — dùng để hoàn kho atomic bên trong
        // $transaction phía dưới, không chỉ để đặt số phiếu.
        let revisionSource: any = null
        const gocThay: { daThu: number; trangThai: string } | null = (txData.revisionOfId && txData.phieuGocThay) || null
        if (txData.revisionOfId) {
            try {
                const sourceTransaction = await prisma.transaction.findUnique({
                    where: { id: txData.revisionOfId },
                    include: { items: true },
                })
                if (sourceTransaction) {
                    revisionSource = sourceTransaction
                    // Get the base receipt number (strip any existing .N suffix)
                    revisionBaseReceipt = sourceTransaction.receiptNumber.replace(/\.\d+$/, '')
                    // Count how many revisions already exist
                    const existingRevisions = await prisma.transaction.count({
                        where: { receiptNumber: { startsWith: revisionBaseReceipt + '.' } },
                    })
                    revisionSuffix = existingRevisions + 1
                    receiptNumber = `${revisionBaseReceipt}.${revisionSuffix}`
                }
            } catch (revErr) {
                if (gocThay) throw revErr // không so được với phiếu gốc thì không bán: bán tiếp là một đơn MỚI nằm cạnh phiếu gốc
                console.warn('[Revision] Could not generate revision receipt number:', revErr)
            }
            if (gocThay && !revisionSource) {
                res.status(404).json({ success: false, error: 'Không tìm thấy phiếu gốc cần cập nhật — tải lại danh sách phiếu.' })
                return
            }
        }

        /* CẬP NHẬT PHIẾU = HUỶ phiếu gốc + bán phiếu mới ⇒ phải qua ĐÚNG các chốt của nút Huỷ (PUT /:id/void) — 10/11/2026.
         * Từ khi việc huỷ phiếu gốc dời vào đây (13/08/2026) thì lọt mất: chặn chéo chi nhánh (/:id/revise có), chặn phiếu
         * đã trả hàng (một phần — vẫn 'completed' — cập nhật là hoàn kho TOÀN BỘ lần nữa phần đã trả + trừ doanh số khách hai
         * lần) và phiếu 'returned'. Phiếu gốc đã huỷ (bấm hai lần / máy khác vừa cập nhật) trước đây vẫn lập phiếu .2 như
         * một đơn bán MỚI mà không hoàn kho ⇒ bán trùng; giờ 409. Chặn TRƯỚC khi ghi bất cứ gì. */
        if (revisionSource) {
            if (!canAccessBranch(req, revisionSource.branchId)) {
                res.status(404).json({ success: false, error: 'Source transaction not found' })
                return
            }
            // Phiếu đồng bộ (KiotViet / sổ MISA / đơn sàn) — xem lib/nguonPhieu.ts
            const chanSua = await lyDoChanPhieu(prisma, revisionSource, 'cap_nhat')
            if (chanSua) {
                res.status(409).json({ success: false, error: chanSua, code: 'PHIEU_DONG_BO' })
                return
            }
            if (gocThay && phieuGocKhac(revisionSource, gocThay)) throw new PhieuGocDaDoi(revisionSource.receiptNumber, revisionSource)
            if (revisionSource.status === 'voided') throw new XungDotSuaPhieu(`Phiếu ${revisionSource.receiptNumber} đã bị huỷ hoặc đã được cập nhật ở thao tác khác — tải lại danh sách phiếu.`)
            if (revisionSource.status === 'returned') {
                res.status(400).json({ success: false, error: `Phiếu ${revisionSource.receiptNumber} đã trả hàng toàn bộ — không cập nhật được nữa.` })
                return
            }
            const traTruoc = await prisma.returnOrder.findFirst({
                where: {
                    OR: [{ originalInvoice: revisionSource.receiptNumber }, { transactionId: revisionSource.id }],
                    status: { notIn: ['rejected', 'cancelled'] },
                },
                select: { code: true }, orderBy: { code: 'desc' },   // có cả hàng trả (RT-) lẫn giảm giá (GG-) thì nói hàng trả
            })
            if (revisionSource.returnedAt || traTruoc) {
                res.status(400).json({
                    success: false,
                    error: `Phiếu ${revisionSource.receiptNumber} ${cauDaCoPhieuTra(traTruoc?.code, 'cập nhật', 'không cập nhật được nữa. Trả nốt phần còn lại bằng Trả hàng rồi lập phiếu mới.')}`,
                })
                return
            }
        }

        const gocNoTheoKV = await noPhieuTheoKV(prisma, revisionSource)

        // Công nợ SUY RA từ dữ liệu đơn (không tin debtAmount client gửi để tránh lệch
        // với stats total-amountReceived): đơn 'partial' nợ = total - đã thu, else 0 (#15).
        const _status = txData.status || 'completed'
        const _amountReceived = Number(txData.amountReceived) || 0
        const _totalForDebt = Number(txData.total) || 0
        const debtAmount = _status === 'partial'
            ? Math.max(0, Math.round(_totalForDebt - _amountReceived))
            : 0

        // Look up products with their unit conversions so we can convert
        // sale-unit quantities (e.g., 1 cuộn) into base-unit stock movements (e.g., 1000 m).
        const productIds = [...new Set(items.map((i: any) => i.productId).filter(Boolean))] as string[]
        const productsWithConv = productIds.length > 0
            ? await prisma.product.findMany({
                where: { id: { in: productIds } },
                include: { unitConversions: true },
            })
            : []
        const productMap = new Map(productsWithConv.map(p => [p.id, p]))

        // For each line, resolve conversion rate against the live product record.
        const itemsWithConversion = items.map((item: any) => {
            const product = productMap.get(item.productId)
            const selectedUnit: string | null = item.selectedUnit || product?.baseUnit || null
            const rate = resolveConversionRate(product as any, selectedUnit)
            const baseQuantity = Math.round(item.quantity * rate)
            return { ...item, selectedUnit, conversionRate: rate, baseQuantity }
        })

        // Cấu hình cửa hàng: cho phép bán âm kho + tự động hạch toán (đọc 1 lần
        // trước transaction). Guard chống oversell thật nằm BÊN TRONG $transaction
        // bên dưới (updateMany + gte) nên không còn race check-rồi-mới-trừ.
        const settings = await prisma.storeSettings
            .findFirst({ select: { allowNegativeStock: true, autoCreateJournalEntries: true } })
            .catch(() => null)
        const allowNegativeStock = settings?.allowNegativeStock ?? false

        // Ordinary sale: the branch's default "main" warehouse is decremented in
        // lock-step with Product.stock. Resolve it up front (an explicit body
        // warehouseId wins). Van sales decrement the vehicle warehouse instead.
        let defaultWarehouseId: string | null = null
        /* Phiếu của CHI NHÁNH PHỤ (06/12/2026, phương án A): mã chưa từng có dòng tồn ở kho chi nhánh = chưa nhận hàng ⇒ tồn 0,
         * chặn bán (xem vòng trừ kho). Chi nhánh chính / người chưa gán chi nhánh: giữ luật cũ. Chỉ áp khi cửa hàng THẬT SỰ có
         * từ hai chi nhánh đang hoạt động (soát ngay dưới khối chọn kho). */
        let laChiNhanhPhu = laNguoiChiNhanhPhu(req.user)
        /* Chi nhánh GHI TRÊN PHIẾU = chi nhánh có kho bị trừ. Thường = chi nhánh của token; người KHÔNG gán chi nhánh
         * (chủ shop) chọn kho chính của chi nhánh B ở POS ⇒ phiếu thuộc B (06/12/2026). Huỷ / trả / sửa phiếu hoàn kho
         * theo chi nhánh TRÊN PHIẾU: phiếu ghi chi nhánh chính mà hàng trừ ở B thì hoàn nhầm về chi nhánh chính — B hụt
         * mãi, chi nhánh chính dư. Thẻ kho, bút toán, webhook tồn dùng cùng giá trị này. */
        let chiNhanhPhieu: string | null = branchId || null
        if (!isVanSale) {
            /* Kho gửi kèm CHỈ được nhận khi là kho BÁN ĐƯỢC (type 'main') — 09/10/2026.
             * POS web chọn mặc định kho ĐẦU TIÊN có cờ isDefault, mà GET /warehouses xếp theo
             * loại A→Z nên "damaged" đứng trước "main": bán hàng trừ vào KHO HƯ HỎNG (HUTI: 12 mã
             * âm, −548), kho chính không trừ trong khi Product.stock vẫn trừ, rồi huỷ / trả đơn lại
             * hoàn về kho chính. Kho hư hỏng / bảo hành / xe / khác KHÔNG thuộc tồn bán được (xe đã
             * trừ Product.stock lúc chất hàng) — rơi về kho chính của chi nhánh. */
            if (txData.warehouseId) {
                const chon = await (prisma as any).warehouse
                    .findUnique({ where: { id: String(txData.warehouseId) }, select: { id: true, type: true, isActive: true, branchId: true } })
                    .catch(() => null)
                /* …và phải thuộc CHÍNH chi nhánh ghi phiếu (06/12/2026). Ô "Chi nhánh" ở POS web chỉ đổi phạm vi XEM, không
                 * đổi token ⇒ chọn chi nhánh B thì POS gửi kho chính của B trong khi phiếu ghi chi nhánh A (token): doanh
                 * thu vào A, hàng trừ ở B, tồn hai chi nhánh cùng sai. Nay kho khác chi nhánh ⇒ trừ kho chính của chi nhánh
                 * trên phiếu. Token không mang chi nhánh ⇒ giữ luật cũ (kho chính nào cũng nhận). */
                const dungChiNhanh = !branchId || chon?.branchId === branchId
                if (chon && chon.type === 'main' && chon.isActive !== false && dungChiNhanh) {
                    defaultWarehouseId = chon.id
                    if (!branchId && chon.branchId) {
                        chiNhanhPhieu = String(chon.branchId)
                        // Kho của chi nhánh PHỤ ⇒ cùng luật chặn như nhân viên chi nhánh phụ (mã chưa có dòng tồn = chưa nhận hàng)
                        const cnKho = await (prisma as any).branch.findUnique({ where: { id: chiNhanhPhieu }, select: { isMainBranch: true } }).catch(() => null)
                        if (cnKho && cnKho.isMainBranch !== true) laChiNhanhPhu = true
                    }
                }
                else console.warn(`[transactions] bỏ qua warehouseId ${txData.warehouseId} (loại ${chon?.type ?? 'không thấy'}${chon && !dungChiNhanh ? ', thuộc chi nhánh khác phiếu' : ''}) — trừ kho chính của chi nhánh`)
            }
            if (!defaultWarehouseId) {
                const wh = await getOrCreateDefaultWarehouse(prisma as any, branchId || null)
                defaultWarehouseId = wh?.id || null
            }
            /* Cửa hàng một chi nhánh mà chi nhánh duy nhất chưa bật cờ "chính" (dữ liệu cũ) ⇒ token trông như chi nhánh phụ; không
             * được vì thế mà chặn bán mã chưa có dòng tồn. Chỉ đếm khi cần (người ở chi nhánh chính không tốn thêm câu hỏi). */
            if (laChiNhanhPhu && (await demChiNhanhHoatDong(prisma)) < 2) laChiNhanhPhu = false
        } else if (itemsWithConversion.some((i: any) => laDichVu(productMap.get(i.productId)))) {
            /* Đơn bán trên xe CÓ DỊCH VỤ: dòng dịch vụ đi đường quầy (xem vòng trừ kho bên dưới) ⇒ cần kho chính của
             * chi nhánh. KHÔNG dùng warehouseId gửi kèm: POS gửi đúng kho XE ở đó. */
            const wh = await getOrCreateDefaultWarehouse(prisma as any, branchId || null)
            defaultWarehouseId = wh?.id || null
        }

        // Normalize applied promotions list once so we can both persist it on the
        // Transaction (audit trail) and bump Promotion.usageCount atomically below.
        const promoIds: string[] = (Array.isArray(appliedPromotionIds) ? appliedPromotionIds : [])
            .map((v: any) => String(v))
            .filter((v: string) => v.length > 0)

        // Build create data — use undefined to omit optional FK fields
        const createData: any = {
            ...(txData.maLuotBan ? { id: String(txData.maLuotBan) } : {}),
            receiptNumber,
            subtotal: txData.subtotal || 0,
            discount: txData.discount || 0,
            discountType: txData.discountType || 'fixed',
            tax: txData.tax || 0,
            total: txData.total || 0,
            amountReceived: txData.amountReceived || 0,
            change: txData.change || 0,
            status: txData.status || 'completed',
            createdBy: nguoiLap?.id ?? req.user!.userId,
            createdByName: nguoiLap?.name ?? (user?.name || 'Admin'),
            /* NHÂN VIÊN ĐƯỢC TÍNH DOANH SỐ — do POS chọn, mặc định là chính
             * người đang bấm máy. Tên lấy TỪ DATABASE chứ không lấy tên client
             * gửi lên: client gửi gì cũng tin thì doanh số ai cũng sửa được. */
            salespersonId: nvBan?.id || null,
            salespersonName: nvBan?.name || null,
            notes: txData.notes || null,
            /* Cập nhật phiếu GIỮ NGÀY BÁN của phiếu gốc (02/12/2026): sửa một số lượng của phiếu tháng trước không được
             * biến nó thành doanh thu tháng này ở các báo cáo cắt theo ngày bán. createdAt vẫn là lúc cập nhật. */
            transactionDate: revisionSource
                ? (revisionSource.transactionDate || revisionSource.createdAt || null)
                : (txData.transactionDate ? new Date(txData.transactionDate) : null),
            branchId: chiNhanhPhieu,
            appliedPromotionIds: promoIds.length > 0 ? JSON.stringify(promoIds) : null,
            channel: isVanSale ? 'van' : (txData.channel || 'direct'),
            // Nối phiếu mới về phiếu gốc ngay khi tạo — bước 5 của /:id/revise làm việc này, nhưng từ 13/08/2026 nó
            // gặp phiếu gốc đã 'voided' (POST này huỷ trước) và trả 400 sớm ⇒ phiếu mới mồ côi. Chỉ gửi cột khi CÓ
            // sửa phiếu: đơn bán thường không đụng tới cột này (cột do index.ts thêm lúc khởi động cho mọi cửa hàng).
            ...(revisionSource ? { revisionOfId: revisionSource.id } : {}),
            /* Dấu «Lấy HĐ» theo sang phiếu cập nhật khi vẫn là khách đó (28/12/2026): mất dấu thì người xuất hoá đơn không thấy phiếu, khách không
             * có hoá đơn. Máy gửi `phieuGocThay` tự đặt lại dấu sau khi bán, theo ý người bán (có khi vừa bỏ dấu) ⇒ không đặt hộ. */
            ...(revisionSource?.layHoaDon && !gocThay && revisionSource.customerId === (txData.customerId || null) ? { layHoaDon: true } : {}),
            items: {
                create: itemsWithConversion.map((item: any) => ({
                    productId: item.productId,
                    productName: item.productName,
                    sku: item.sku || item.productSku || '',
                    quantity: item.quantity,
                    unitPrice: item.unitPrice,
                    discount: item.discount || 0,
                    discountType: item.discountType || 'fixed',
                    lineTotal: item.lineTotal,
                    // Số đã trừ kho thật theo đơn vị gốc — dùng khi hoàn kho (void/return/revise)
                    baseQuantity: item.baseQuantity,
                })),
            },
        }

        // Only set customer fields if customerId is provided and non-empty
        if (txData.customerId) {
            createData.customerId = txData.customerId
            createData.customerName = txData.customerName || null
            createData.customerPhone = txData.customerPhone || null
        }

        // Only add payments if provided
        if (payments && Array.isArray(payments) && payments.length > 0) {
            createData.payments = {
                create: payments.map((p: any) => ({
                    type: p.type,
                    amount: p.amount,
                    reference: p.reference || null,
                })),
            }
        }

        /* CẬP NHẬT PHIẾU NGAY TRÊN XE (14/11/2026): phiếu gốc là đơn của ĐÚNG chuyến POS đang bán (x-sales-trip-id), chuyến
         * còn mở ⇒ hàng hoá phiếu gốc lên lại XE + trừ số bán / doanh thu chuyến (như nút Huỷ trên xe), thay vì cộng vào
         * kho cửa hàng trong khi phiếu mới lại trừ kho xe ⇒ chuyến đếm đơn hai lần. Ngoài chế độ bán trên xe ⇒ như cũ. */
        const chuyenPhieuGoc = revisionSource && isVanSale
            ? await chuyenDangMoCuaDon(prisma, revisionSource, salesTripId ? String(salesTripId) : null)
            : null
        const maDichVuPhieuGoc = chuyenPhieuGoc
            ? await maDichVuTrongDon(prisma, ((revisionSource?.items || []) as any[]).map((d: any) => d.productId))
            : new Set<string>()

        // ── Checkout ATOMIC ──────────────────────────────────────────────────────
        // Tạo đơn + items + payments + trừ Product.stock + WarehouseStock + van-sale
        // + công nợ khách + DebtEntry + bút toán: cùng sống chết trong 1 transaction.
        // Lỗi ở bất kỳ bước nào → rollback hết (hết hàng trả 409, không nuốt lỗi).
        // Retry tối đa 5 lần khi số phiếu revision đụng unique (2 revise đồng thời).
        let transaction: any
        for (let attempt = 0; ; attempt++) {
            createData.receiptNumber = receiptNumber
            try {
                transaction = await prisma.$transaction(async (tx) => {
                    if (txData.receiptNumber) {
                        await khoaSoPhieuMay(tx, txData.receiptNumber)
                        const daBo = await timPhieuMayDaBo(tx, txData.receiptNumber)
                        if (daBo) throw new PhieuMayDaBo(txData.receiptNumber, daBo.createdAt)
                    }
                    const created = await tx.transaction.create({
                        data: createData,
                        include: {
                            items: {
                                include: { product: { select: { costPrice: true } } }
                            },
                            payments: true
                        },
                    })

                    // Bump promo usage cùng transaction với đơn
                    for (const promoId of promoIds) {
                        await tx.promotion.update({
                            where: { id: promoId },
                            data: { usageCount: { increment: 1 } },
                        })
                    }

                    /**
                     * SỬA ĐƠN (revisionOfId): hoàn kho bản gốc TRƯỚC khi trừ dòng
                     * mới — cùng sống chết trong giao dịch này. Trước đây hoàn kho
                     * nằm ở /:id/revise gọi SAU khi tạo đơn, nên sửa đơn nhiều hàng
                     * bị 409 "hết hàng" oan (kho còn giữ phần đã trừ của bản gốc),
                     * kéo cả luồng gắn phiếu bảo hành chết theo (13/08/2026).
                     * updateMany có điều kiện = giành quyền huỷ race-safe: chỉ MỘT
                     * create được hoàn kho; /:id/revise gọi sau thấy 'voided' là
                     * dừng (400 sẵn có) nên FE bundle cũ 2 bước không hoàn kho đúp.
                     */
                    let gocXoaNo: any = null
                    if (revisionSource) {
                        const gianhQuyenHuy = await tx.transaction.updateMany({
                            where: {
                                id: revisionSource.id, status: { notIn: ['voided', 'returned'] }, returnedAt: null,
                                // một lần thu nợ xen vào giữa lúc so ở trên và lúc này ⇒ không giành được
                                ...(gocThay ? {
                                    status: { equals: gocThay.trangThai, notIn: ['voided', 'returned'] },
                                    amountReceived: { gt: gocThay.daThu - 1, lt: gocThay.daThu + 1 },
                                } : {}),
                            },
                            data: {
                                status: 'voided',
                                notes: (revisionSource.notes ? revisionSource.notes + '\n' : '') + `[Cập nhật] → ${receiptNumber}`,
                            },
                        })
                        // Không giành được = phiếu gốc vừa bị huỷ / cập nhật ở thao tác khác (bấm hai lần, máy khác) — trước
                        // đây vẫn lập phiếu .N như đơn bán MỚI mà không hoàn kho ⇒ bán trùng. Huỷ cả đơn này, trả 409.
                        if (gianhQuyenHuy.count !== 1) {
                            if (gocThay) {
                                const nay = await tx.transaction.findUnique({ where: { id: revisionSource.id }, select: { amountReceived: true, status: true } })
                                if (nay && phieuGocKhac(nay, gocThay)) throw new PhieuGocDaDoi(revisionSource.receiptNumber, nay)
                            }
                            throw new XungDotSuaPhieu(`Phiếu ${revisionSource.receiptNumber} vừa bị huỷ hoặc được cập nhật ở thao tác khác — tải lại danh sách phiếu.`)
                        }
                        if (gianhQuyenHuy.count === 1) {
                            // Nợ còn treo của phiếu gốc: xoá như nút Huỷ, SAU khi phiếu mới đã ghi nợ phần của nó (dưới kia). Số đã thu
                            // đọc LẠI sau khi giành — một lần thu nợ xen vào sau lúc đọc revisionSource thì nợ treo đã nhỏ hơn.
                            const gocSauGianh = await tx.transaction.findUnique({ where: { id: revisionSource.id }, select: { amountReceived: true } })
                            gocXoaNo = { ...revisionSource, amountReceived: gocSauGianh?.amountReceived ?? revisionSource.amountReceived }
                            const khoGoc = await getOrCreateDefaultWarehouse(tx as any, revisionSource.branchId || null)
                            const dongLenXeGoc: DongLenXe[] = []
                            for (const dong of (revisionSource.items || []) as any[]) {
                                const traLai = dong.baseQuantity > 0 ? dong.baseQuantity : dong.quantity
                                if (!dong.productId || !(traLai > 0)) continue
                                if (chuyenPhieuGoc && !maDichVuPhieuGoc.has(String(dong.productId))) {
                                    // Hàng hoá phiếu gốc lên lại XE (như Huỷ trên xe) — phiếu mới trừ kho xe lại ở khối dưới.
                                    dongLenXeGoc.push({ productId: dong.productId, productName: dong.productName, sku: dong.sku, soLuong: traLai })
                                    await tx.inventoryTransaction.create({
                                        data: {
                                            type: 'adjustment',
                                            productId: dong.productId,
                                            productName: dong.productName,
                                            productSku: dong.sku || '',
                                            quantity: traLai,
                                            reason: `Cập nhật phiếu - ${revisionSource.receiptNumber} → ${receiptNumber}`,
                                            note: `Hàng lên lại xe (chuyến ${chuyenPhieuGoc.code}) do cập nhật giao dịch ${revisionSource.receiptNumber}`,
                                            referenceId: revisionSource.receiptNumber,
                                            referenceType: 'revision',
                                            unitPrice: dong.unitPrice || 0,
                                            branchId: revisionSource.branchId || null,
                                            userId: req.user!.userId,
                                            userName: user?.name || 'Admin',
                                        },
                                    })
                                    continue
                                }
                                await tx.product.updateMany({
                                    where: { id: dong.productId },
                                    data: { stock: { increment: traLai } },
                                })
                                if (khoGoc?.id) {
                                    await updateWarehouseStock(tx as any, khoGoc.id, dong.productId, traLai)
                                }
                                await tx.inventoryTransaction.create({
                                    data: {
                                        type: 'adjustment',
                                        productId: dong.productId,
                                        productName: dong.productName,
                                        productSku: dong.sku || '',
                                        quantity: traLai,
                                        reason: `Cập nhật phiếu - ${revisionSource.receiptNumber} → ${receiptNumber}`,
                                        note: `Hoàn kho do cập nhật giao dịch ${revisionSource.receiptNumber}`,
                                        referenceId: revisionSource.receiptNumber,
                                        referenceType: 'revision',
                                        unitPrice: dong.unitPrice || 0,
                                        branchId: revisionSource.branchId || null,
                                        userId: req.user!.userId,
                                        userName: user?.name || 'Admin',
                                    },
                                })
                            }
                            if (chuyenPhieuGoc) {
                                await traHangLenXe(tx, chuyenPhieuGoc, dongLenXeGoc, revisionSource.total, {
                                    action: 'void',
                                    notes: `Cập nhật phiếu trên xe: ${revisionSource.receiptNumber} → ${receiptNumber} (phiếu gốc: ${dongLenXeGoc.reduce((s, d) => s + d.soLuong, 0)} sp lên lại xe, ${Math.round(revisionSource.total || 0).toLocaleString('vi-VN')}đ)`,
                                    userId: req.user!.userId,
                                    userName: req.user?.email || null,
                                    metadata: {
                                        transactionId: revisionSource.id,
                                        receiptNumber: revisionSource.receiptNumber,
                                        total: revisionSource.total,
                                        capNhatThanh: receiptNumber,
                                    },
                                })
                            }
                            // Trả lại thống kê khách của bản gốc (đơn mới cộng lại bên dưới)
                            if (revisionSource.customerId) {
                                await tx.customer.updateMany({
                                    where: { id: revisionSource.customerId },
                                    data: { totalPurchases: { decrement: revisionSource.total }, totalOrders: { decrement: 1 } },
                                })
                            }
                        }
                    }

                    // Trừ kho + ghi thẻ kho theo ĐƠN VỊ GỐC (baseQuantity).
                    // Van sale: hàng hoá đã trừ Product.stock lúc chất lên xe — chỉ trừ kho xe (khối dưới);
                    // dịch vụ không có trên xe ⇒ đi đường quầy như đơn thường.
                    for (const item of itemsWithConversion) {
                        let productAfter: { costPrice: number } | null = null
                        // DỊCH VỤ không có tồn thật (danh sách tồn, báo cáo kho, POS web đều bỏ productType 'service')
                        // ⇒ không chặn "hết hàng" kể cả khi cửa hàng TẮT bán âm kho. Trước đây: cửa hàng tắt bán âm
                        // bán "Dịch vụ gói quà" (tồn 0) bị 409 "chỉ còn 0 trong kho" — POS web lẫn app máy tính.
                        // Vẫn trừ + ghi thẻ như cửa hàng cho bán âm (huỷ/trả phiếu cộng lại khớp số đã trừ).
                        const dichVu = laDichVu(productMap.get(item.productId))
                        const khongChanTon = allowNegativeStock || dichVu
                        /* Dòng đi ĐƯỜNG QUẦY (trừ Product.stock + kho chính): mọi dòng của đơn thường, và dòng DỊCH VỤ
                         * của đơn bán trên xe (14/11/2026) — dịch vụ không chất lên xe nên trước đây đơn xe có dịch vụ
                         * bị 409 "chỉ còn 0 trên xe". Huỷ / trả / cập nhật phiếu (kể cả đơn xe) đều hoàn về Product.stock
                         * + kho chính ⇒ dịch vụ trừ đúng chỗ đó thì huỷ cộng lại mới khớp, không đẻ tồn ma. */
                        const truTonBan = !isVanSale || dichVu
                        if (!truTonBan) {
                            productAfter = await tx.product.findUnique({ where: { id: item.productId }, select: { costPrice: true } })
                        } else if (khongChanTon) {
                            productAfter = await tx.product.update({
                                where: { id: item.productId },
                                data: { stock: { decrement: item.baseQuantity } },
                            })
                        } else {
                            // Guard chống âm race-safe: chỉ trừ khi còn đủ; count=0 = hết hàng
                            const dec = await tx.product.updateMany({
                                where: { id: item.productId, stock: { gte: item.baseQuantity } },
                                data: { stock: { decrement: item.baseQuantity } },
                            })
                            if (dec.count === 0) {
                                const p = await tx.product.findUnique({ where: { id: item.productId }, select: { stock: true } })
                                throw new StockConflictError(`Sản phẩm "${item.productName}" chỉ còn ${p?.stock ?? 0} trong kho (cần ${item.baseQuantity})`)
                            }
                            productAfter = await tx.product.findUnique({ where: { id: item.productId }, select: { costPrice: true } })
                        }

                        // Kho mặc định đi lock-step với Product.stock (đơn xe: chỉ dòng dịch vụ có kho chính)
                        if (truTonBan && defaultWarehouseId) {
                            if (khongChanTon) {
                                await updateWarehouseStock(tx as any, defaultWarehouseId, item.productId, -item.baseQuantity)
                            } else {
                                const whDec = await (tx as any).warehouseStock.updateMany({
                                    where: { warehouseId: defaultWarehouseId, productId: item.productId, quantity: { gte: item.baseQuantity } },
                                    data: { quantity: { decrement: item.baseQuantity } },
                                })
                                if (whDec.count === 0) {
                                    const row = await (tx as any).warehouseStock.findUnique({
                                        where: { warehouseId_productId: { warehouseId: defaultWarehouseId, productId: item.productId } },
                                    })
                                    if (row) {
                                        throw new StockConflictError(`Sản phẩm "${item.productName}" chỉ còn ${row.quantity} trong kho (cần ${item.baseQuantity})`)
                                    }
                                    /* CHI NHÁNH PHỤ (06/12/2026, phương án A): chưa có dòng tồn = CHƯA TỪNG nhận mã này ⇒ tồn 0. Trước đây
                                     * rơi xuống nhánh dưới (chỉ chặn theo tồn TỔNG cửa hàng) ⇒ bán hàng chưa chuyển tới, kho chi nhánh âm. */
                                    if (laChiNhanhPhu) {
                                        throw new StockConflictError(`Sản phẩm "${item.productName}" chưa có hàng ở chi nhánh này (cần ${item.baseQuantity}) — chuyển hàng sang chi nhánh trước khi bán`)
                                    }
                                    // Row chưa tồn tại (dữ liệu cũ chưa reindex) — Product.stock đã guard ở trên,
                                    // upsert theo hành vi cũ để kho bắt đầu được theo dõi.
                                    await updateWarehouseStock(tx as any, defaultWarehouseId, item.productId, -item.baseQuantity)
                                }
                            }
                        }

                        // Create inventory transaction record for stock tracking
                        await tx.inventoryTransaction.create({
                            data: {
                                type: 'sale',
                                productId: item.productId,
                                productName: item.productName,
                                productSku: item.sku || item.productSku || '',
                                quantity: -item.baseQuantity,
                                reason: `Bán hàng - ${receiptNumber}`,
                                note: `Giao dịch ${receiptNumber}`,
                                referenceId: receiptNumber,
                                referenceType: 'sale',
                                unitPrice: item.unitPrice || 0,
                                costPriceAfter: productAfter?.costPrice || 0,
                                branchId: chiNhanhPhieu,
                                userId: req.user!.userId,
                                userName: user?.name || 'Admin',
                            },
                        })
                    }

                    // Van-sales: trừ kho xe (guard chống âm — không bán quá số trên xe)
                    // + cộng dồn SalesTripItem/SalesTrip. Lỗi thật phải rollback cả đơn.
                    if (isVanSale) {
                        /* Chỉ HÀNG HOÁ nằm trên xe. Dịch vụ (đã trừ đường quầy ở trên) KHÔNG trừ kho xe và KHÔNG vào
                         * SalesTripItem: đối soát chuyến tính thiếu hụt = chất − bán − trả theo từng mặt hàng trên xe,
                         * một dòng dịch vụ "chất 0, bán n" chỉ làm rối bảng đối soát. */
                        const hangTrenXe = itemsWithConversion.filter((i: any) => !laDichVu(productMap.get(i.productId)))
                        const soDongDichVu = itemsWithConversion.length - hangTrenXe.length
                        for (const item of hangTrenXe) {
                            const dec = await (tx as any).warehouseStock.updateMany({
                                where: { warehouseId: String(vanWarehouseId), productId: item.productId, quantity: { gte: item.baseQuantity } },
                                data: { quantity: { decrement: item.baseQuantity } },
                            })
                            if (dec.count === 0) {
                                const row = await (tx as any).warehouseStock.findUnique({
                                    where: { warehouseId_productId: { warehouseId: String(vanWarehouseId), productId: item.productId } },
                                })
                                throw new StockConflictError(`Sản phẩm "${item.productName}" chỉ còn ${row?.quantity ?? 0} trên xe (cần ${item.baseQuantity})`)
                            }
                        }

                        if (salesTripId) {
                            /* SalesTrip.totalSold = số ĐƠN VỊ HÀNG HOÁ (đơn vị gốc) đã bán — cùng thước với totalLoaded và
                             * Σ SalesTripItem.soldQty; dịch vụ KHÔNG tính. totalRevenue thì cộng TRỌN tiền đơn, kể cả dịch
                             * vụ — đó là tiền thật nhân viên thu trong chuyến. Cùng quy ước ở /:id/convert-to-van và
                             * POST /sales-trips/:id/sales. */
                            const totalBaseQty = hangTrenXe.reduce((s: number, i: any) => s + i.baseQuantity, 0)

                            for (const item of hangTrenXe) {
                                await (tx as any).salesTripItem.upsert({
                                    where: { tripId_productId: { tripId: String(salesTripId), productId: item.productId } },
                                    update: { soldQty: { increment: item.baseQuantity } },
                                    create: {
                                        tripId: String(salesTripId),
                                        productId: item.productId,
                                        productName: item.productName,
                                        productSku: item.sku || item.productSku || null,
                                        loadedQty: 0,
                                        soldQty: item.baseQuantity,
                                        unitPrice: item.unitPrice || 0,
                                    },
                                })
                            }

                            // Chốt lần hai TRONG giao dịch: chuyến vừa đóng / đối soát lúc đang bán ⇒ huỷ cả đơn, 409.
                            const congChuyen = await (tx as any).salesTrip.updateMany({
                                where: { id: String(salesTripId), status: { in: CHUYEN_DANG_BAN } },
                                data: {
                                    totalSold: { increment: totalBaseQty },
                                    totalRevenue: { increment: created.total },
                                },
                            })
                            if (congChuyen.count !== 1) {
                                throw new StockConflictError(`Chuyến ${chuyenBan?.code || ''} vừa chuyển sang đối soát / đóng — không bán thêm được. Chọn lại chuyến trên POS.`)
                            }

                            /* Ghi vết từng đơn vào nhật ký chuyến — đây là MỐI NỐI DUY NHẤT đơn ↔ chuyến (Transaction không có
                             * tripId): tổng kết chuyến, tiền mặt phải nộp, huỷ / trả trên xe đều tra theo dòng này. Trước
                             * 02/12/2026 lời gọi có `.catch(() => {})` NGAY TRONG giao dịch: Postgres đã huỷ giao dịch khi câu
                             * lỗi nên catch không cứu được gì, chỉ giấu nguyên nhân. Lỗi ⇒ huỷ cả đơn. */
                            await (tx as any).salesTripLog.create({
                                data: {
                                    tripId: String(salesTripId),
                                    action: 'sale',
                                    notes: `Bán tại chuyến: ${created.receiptNumber} (${totalBaseQty} sp${soDongDichVu ? ` + ${soDongDichVu} dịch vụ` : ''}, ${Math.round(created.total || 0).toLocaleString('vi-VN')}đ)`,
                                    userId: req.user!.userId,
                                    userName: req.user?.email || null,
                                    metadata: JSON.stringify({
                                        transactionId: created.id,
                                        receiptNumber: created.receiptNumber,
                                        total: created.total,
                                        // Tiền mặt tài xế thu LÚC BÁN (02/12/2026) — tổng kết chuyến đọc số này, không tính lại từ
                                        // thanh toán về sau (khách trả nợ ở quầy tuần sau không được làm chuyến "thiếu" thêm)
                                        tienMat: tienMatCuaThanhToan((created as any).payments, created.total, created as any),
                                    }),
                                },
                            })
                        }
                    }

                    // Customer stats + công nợ + DebtEntry — cùng transaction, lỗi thật rollback
                    if (txData.customerId) {
                        const customerUpdate: any = {
                            totalPurchases: { increment: created.total },
                            totalOrders: { increment: 1 },
                            lastPurchaseDate: new Date(),
                        }

                        // Add debt if credit payment
                        if (debtAmount > 0) {
                            customerUpdate.debt = { increment: debtAmount }
                        }

                        const updatedCustomer = await tx.customer.update({
                            where: { id: txData.customerId },
                            data: customerUpdate,
                        })

                        // Ghi sổ chi tiết công nợ cho phần bán chịu — DebtEntry là sổ cái,
                        // Customer.debt là số dư; hai bên phải đi cùng nhau.
                        if (debtAmount > 0) {
                            await tx.debtEntry.create({
                                data: {
                                    customerId: txData.customerId,
                                    customerName: updatedCustomer.name,
                                    phone: updatedCustomer.phone || null,
                                    type: 'debt',
                                    amount: debtAmount,
                                    description: `Nợ từ HĐ ${receiptNumber}`,
                                    balance: Math.max(0, updatedCustomer.debt),
                                },
                            })
                        }
                    }

                    /* Xoá nợ phiếu gốc SAU khi ghi nợ phiếu mới (28/12/2026): có lúc xoá chỉ trừ tới 0. Khách đã trả bằng «Thu nợ» theo khách
                     * thì nợ khách nhỏ hơn nợ còn treo của phiếu gốc ⇒ xoá trước là mất phần đã trả, phiếu mới ghi nợ lại đủ, khách nợ lần hai. */
                    if (gocXoaNo) await xoaNoPhieuHuy(tx, gocXoaNo, gocNoTheoKV)

                    // Bút toán tự động (doanh thu/VAT/giá vốn) — cùng transaction khi bật.
                    // Helper tự bỏ qua ref đã tồn tại (idempotent theo SALE-/VAT-/COGS-...).
                    if (settings?.autoCreateJournalEntries !== false) {
                        await createJournalEntriesForTransaction(tx, created as any, {
                            branchId: chiNhanhPhieu,
                            userId: req.user!.userId,
                            skipDupCheck: false,
                        })
                    }

                    return created
                }, GIAO_DICH)
                break
            } catch (txErr: any) {
                // Trùng mã lượt bán = lượt gửi trước của CHÍNH lần bán này vừa ghi xong trong lúc lượt này đang ghi ⇒ trả phiếu đó
                if (txErr?.code === 'P2002' && await traPhieuLuotDaCo(req, res)) return
                // Trùng số phiếu (unique receiptNumber) → sinh lại rồi thử lại (tối đa 5 lần).
                // Xảy ra khi 2 checkout đồng thời cùng đọc count (#14) HOẶC 2 revise đụng suffix.
                if (txErr?.code === 'P2002' && attempt < 4
                    && String(txErr?.meta?.target ?? '').includes('receiptNumber')) {
                    // Số do máy bán đặt mà trùng = lượt gửi trước của CHÍNH phiếu này vừa ghi xong ⇒ trả phiếu đó, tuyệt đối không đổi số
                    if (txData.receiptNumber) {
                        const daCo = await timPhieuMay(prisma, txData.receiptNumber)
                        if (!daCo) throw txErr
                        return await traPhieuMayDaCo(req, res, daCo)
                    }
                    if (revisionBaseReceipt) {
                        revisionSuffix++
                        receiptNumber = `${revisionBaseReceipt}.${revisionSuffix}`
                    } else {
                        // đơn thường: số mới theo timestamp + hậu tố ngẫu nhiên, tránh đụng lại
                        receiptNumber = `HD${Date.now()}${String(Math.floor(Math.random() * 9000) + 1000)}`
                    }
                    continue
                }
                throw txErr
            }
        }

        // CẬP NHẬT PHIẾU: đảo bút toán doanh thu/VAT/giảm giá/giá vốn/thu nợ của phiếu gốc vừa huỷ — y như nút Huỷ
        // (post-commit, không chặn, hỏng thì ERROR lên Nhật ký lỗi). Trước 10/11/2026 không đảo ⇒ sổ ghi doanh thu
        // HAI LẦN (phiếu gốc đã huỷ + phiếu mới). Phiếu mới mang số "<gốc>.N" nên COLLECT-<gốc>- không chạm phiếu mới.
        if (revisionSource) {
            await reverseJournalEntriesForTransaction(prisma, revisionSource.receiptNumber, { branchId: revisionSource.branchId ?? null, userId: req.user!.userId })
                .catch((e: any) => console.error(`[cap-nhat-phieu] Đảo bút toán HỎNG cho ${revisionSource.receiptNumber} — sổ còn doanh thu của phiếu đã huỷ do cập nhật:`, moTaLoi(e)))
        }

        // Increment bundle soldCount for any bundles included in the order (best-effort)
        const bundleIds = [...new Set(items.filter((i: any) => i.isBundle && i.bundleId).map((i: any) => i.bundleId))]
        for (const bundleId of bundleIds) {
            await prisma.bundle.update({
                where: { id: bundleId },
                data: { soldCount: { increment: 1 } }
            }).catch(err => {
                console.error(`Failed to increment soldCount for bundle ${bundleId}:`, err)
            })
        }

        if (txData.customerId) {
            // ── Loyalty points earn ───────────────────────────────────────────────
            try {
                const customer = await prisma.customer.findUnique({ where: { id: txData.customerId } })
                if (customer) {
                    // 1 point per 1,000đ spent
                    const earnedPoints = Math.floor(transaction.total / 1000)
                    if (earnedPoints > 0) {
                        const newPoints = (customer.loyaltyPoints || 0) + earnedPoints
                        const cumulative = customer.totalPurchases || 0

                        // Auto-tier upgrade based on cumulative spending
                        let newTier = customer.tier || 'bronze'
                        if (cumulative >= 50_000_000) newTier = 'vip'
                        else if (cumulative >= 20_000_000) newTier = 'gold'
                        else if (cumulative >= 5_000_000) newTier = 'silver'
                        else newTier = 'bronze'

                        /* Cột hạng khách tên là `tier`, KHÔNG phải `loyaltyTier`.
                         * Viết sai tên làm cả lệnh update ném lỗi, catch bên dưới
                         * nuốt mất và chỉ log "non-critical" — hậu quả là ĐIỂM
                         * TÍCH LUỸ CHƯA TỪNG ĐƯỢC CỘNG cho khách nào, suốt thời
                         * gian dài, mà không ai biết. Xác nhận trên log
                         * production ngày 14/08/2026. */
                        await (prisma as any).customer.update({
                            where: { id: txData.customerId },
                            data: {
                                loyaltyPoints: newPoints,
                                tier: newTier,
                            },
                        })
                        console.log(`[Loyalty] Customer ${customer.name}: +${earnedPoints} pts → ${newPoints} (tier: ${newTier})`)
                    }
                }
            } catch (loyaltyErr) {
                console.warn('[Loyalty] Points update failed (non-critical):', loyaltyErr)
            }
        }

        cacheDel(`${req.user?.storeSchema || 'default'}:*:transactions:*`).catch(() => { })
        // Số liệu tổng quan/báo cáo đọc từ cache dashboard (TTL 300s). Đơn đổi mà
        // không xoá nó thì 5 phút sau màn hình mới nhúc nhích — bấm Làm mới cũng chịu,
        // vì máy chủ vẫn trả bản cache (25/08/2026: "bấm mà không cập nhật data mới").
        cacheDel(`${req.user?.storeSchema || 'default'}:*:dashboard:*`).catch(() => { })
        cacheDel(`${req.user?.storeSchema || 'default'}:dashboard:*`).catch(() => { })
        if (promoIds.length > 0) {
            cacheDel(`${req.user?.storeSchema || 'default'}:promotions:*`).catch(() => { })
        }
        console.log(`✅ Transaction ${receiptNumber} created — ${items.length} items, total: ${transaction.total}`)

        // Publish realtime event
        publishEvent(req.user?.storeSchema, 'transaction:created', {
            id: transaction.id,
            receiptNumber,
            total: transaction.total,
            status: transaction.status,
            createdByName: transaction.createdByName,
            customerName: transaction.customerName || 'Khách lẻ',
            itemCount: items.length,
            createdAt: transaction.createdAt.toISOString(),
        }, chiNhanhPhieu || branchId).catch(() => { })

        // TRẢ KẾT QUẢ BÁN HÀNG TRƯỚC — webhook chạy sau, TUYỆT ĐỐI không chặn/chậm POS.
        res.status(201).json({
            success: true,
            data: {
                ...boGiaVonPhieuBan(transaction),
                createdAt: transaction.createdAt.toISOString(),
                transactionDate: transaction.transactionDate?.toISOString() || transaction.createdAt.toISOString(),
            },
        })

        // ── Webhook đầu ra (POST-RESPONSE, fire-and-forget) ───────────────────────
        // Response đã gửi xong nên dù chậm cũng không ảnh hưởng người bán. Bọc try
        // riêng để không bao giờ rơi vào catch phía dưới (tránh "headers already sent").
        if (webhooksActive()) {
            try {
                let invPayload: any = invoicePayload(transaction)
                if (transaction.customerId) {
                    const cust = await prisma.customer.findUnique({ where: { id: transaction.customerId }, select: { code: true, phone: true, email: true } }).catch(() => null)
                    if (cust) invPayload = { ...invPayload, customerCode: cust.code, customerPhone: cust.phone, customerEmail: cust.email }
                }
                emitEntityEvent(prisma, 'invoice.created', invPayload, req.user?.storeSchema).catch(() => { })
                // stock.changed — chỉ dòng ĐÃ ĐỔI Product.stock: đơn thường mọi dòng; đơn xe chỉ dòng dịch vụ
                // (hàng hoá trên xe đã trừ Product.stock lúc chất xe).
                const dongDoiTon = itemsWithConversion.filter((i: any) => !isVanSale || laDichVu(productMap.get(i.productId)))
                if (dongDoiTon.length > 0) {
                    const deltaByProduct = new Map<string, { delta: number; sku?: string; name?: string }>()
                    for (const item of dongDoiTon) {
                        const cur = deltaByProduct.get(item.productId) || { delta: 0, sku: item.sku || item.productSku, name: item.productName }
                        cur.delta += item.baseQuantity
                        deltaByProduct.set(item.productId, cur)
                    }
                    const rows = await prisma.product.findMany({
                        where: { id: { in: [...deltaByProduct.keys()] } },
                        select: { id: true, stock: true, sku: true, name: true },
                    })
                    const byId = new Map(rows.map((r: any) => [r.id, r]))
                    for (const [pid, agg] of deltaByProduct) {
                        const r: any = byId.get(pid)
                        emitStockChanged(prisma, {
                            productId: pid, sku: r?.sku ?? agg.sku, name: r?.name ?? agg.name,
                            branchId: chiNhanhPhieu, delta: -agg.delta, stock: r?.stock ?? 0, reason: 'sale',
                        }, req.user?.storeSchema).catch(() => { })
                    }
                }
            } catch { /* webhook lỗi không ảnh hưởng đơn đã bán */ }
        }
    } catch (err) {
        // Hết hàng khi trừ kho trong transaction → đã rollback toàn bộ, trả 409
        if (err instanceof StockConflictError) {
            // Gửi lại một lần CẬP NHẬT PHIẾU: lượt trước ghi xong đúng lúc này thì phiếu gốc đã huỷ — đó là việc của chính lượt này, không phải của máy khác
            if (await traPhieuLuotDaCo(req, res).catch(() => false)) return
            res.status(409).json({
                success: false, error: err.message, ...(err instanceof PhieuMayDaBo ? { code: 'DA_BO' } : {}),
                ...(err instanceof PhieuGocDaDoi ? { code: 'PHIEU_GOC_DA_DOI', data: err.data } : {}),
            })
            return
        }
        console.error('Create transaction error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
}

// PUT /api/transactions/:id/void
router.put('/:id/void', authMiddleware, requirePermission('pos.create_order'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const branchId = getBranchId(req)
        const existing = await prisma.transaction.findUnique({
            where: { id: String(req.params.id) },
            include: {
                items: {
                    include: { product: { select: { costPrice: true } } }
                }
            },
        })

        if (!existing) {
            res.status(404).json({ success: false, error: 'Transaction not found' })
            return
        }

        // Chặn thao tác chéo chi nhánh (mirror GET /:id)
        if (!canAccessBranch(req, existing.branchId)) {
            res.status(404).json({ success: false, error: 'Transaction not found' })
            return
        }

        // Phiếu đồng bộ (KiotViet / sổ MISA / đơn sàn) — xem lib/nguonPhieu.ts
        const chanHuy = await lyDoChanPhieu(prisma, existing, 'huy')
        if (chanHuy) {
            res.status(409).json({ success: false, error: chanHuy, code: 'PHIEU_DONG_BO' })
            return
        }

        if (existing.status === 'voided' || existing.status === 'returned') {
            res.status(400).json({ success: false, error: existing.status === 'voided' ? `Phiếu ${existing.receiptNumber} đã huỷ rồi.` : `Phiếu ${existing.receiptNumber} đã trả hàng toàn bộ — không huỷ được nữa.` })
            return
        }

        /* PHIẾU ĐÃ XUẤT HĐĐT (02/12/2026): huỷ phiếu không huỷ được hoá đơn điện tử — hoá đơn vẫn có hiệu lực với cơ quan
         * thuế, thuế đầu ra vẫn kê khai. Bắt người bấm xác nhận đã biết; phiếu huỷ hiện ở Hoá đơn điện tử › Cần điều chỉnh
         * (einvoice.ts hoaDonCanDieuChinh) để kế toán lập HĐ thay thế / huỷ. */
        const daXuatHddt = (existing as any).vatStatus === 'issued'
        if (daXuatHddt && req.body?.xacNhanHddt !== true) {
            res.status(409).json({
                success: false,
                code: 'CAN_XAC_NHAN_HDDT',
                error: `Phiếu ${existing.receiptNumber} đã xuất hoá đơn điện tử${(existing as any).vatInvoiceNumber ? ` số ${(existing as any).vatInvoiceNumber}` : ''}. Huỷ phiếu KHÔNG huỷ hoá đơn — sau khi huỷ, kế toán phải lập hoá đơn thay thế / huỷ (phiếu sẽ hiện ở Hoá đơn điện tử › Cần điều chỉnh).`,
            })
            return
        }
        const lyDoHuy = String(req.body?.lyDo || '').trim().slice(0, 300)

        /* Phiếu ĐÃ CÓ TRẢ HÀNG (một phần — trạng thái vẫn 'completed'/'partial') thì KHÔNG huỷ (09/11/2026). Huỷ hoàn
         * kho TOÀN BỘ baseQuantity và trừ TRỌN doanh số khách, cộng với phần đã hoàn lúc trả ⇒ kho thừa đúng số đã
         * trả, doanh số khách trừ hai lần. Trả nốt phần còn lại bằng Trả hàng (phần cuối thì phiếu thành 'returned').
         * Xét cả returnedAt (mọi luồng trả đều đặt) lẫn phiếu RT- còn hiệu lực (phiếu chuyển sang từ lần sửa phiếu). */
        const traTruoc = await prisma.returnOrder.findFirst({
            where: {
                OR: [{ originalInvoice: existing.receiptNumber }, { transactionId: existing.id }],
                status: { notIn: ['rejected', 'cancelled'] },
            },
            select: { code: true }, orderBy: { code: 'desc' },
        })
        if (existing.returnedAt || traTruoc) {
            res.status(400).json({
                success: false,
                error: `Phiếu ${existing.receiptNumber} ${cauDaCoPhieuTra(traTruoc?.code, 'huỷ', 'không huỷ được nữa. Trả nốt phần còn lại bằng Trả hàng.')}`,
            })
            return
        }

        const user = await prisma.user.findUnique({ where: { id: req.user!.userId } })
        const voidWarehouse = await getOrCreateDefaultWarehouse(prisma as any, existing.branchId || null)
        const stockEmits: any[] = []

        /* HUỶ NGAY TRÊN XE (14/11/2026): POS đang bán trên xe (gửi x-sales-trip-id) huỷ một đơn của ĐÚNG chuyến đó, chuyến
         * còn mở ⇒ hàng hoá lên lại XE + trừ số bán / doanh thu của chuyến. Không có mã chuyến (huỷ ở cửa hàng) ⇒ như cũ.
         * Dịch vụ luôn hoàn đường quầy. Xem lib/donBanTrenXe.ts. */
        const chuyenXe = await chuyenDangMoCuaDon(prisma, existing as any, maChuyenTuHeader(req.headers))
        const maDichVu = chuyenXe ? await maDichVuTrongDon(prisma, existing.items.map(i => i.productId)) : new Set<string>()

        const noTheoKV = await noPhieuTheoKV(prisma, existing)

        // Dấu huỷ trên ghi chú: ai, lúc nào (giờ VN), vì sao — trang Giao dịch đọc lại dòng này (docDauHuy).
        const dauHuy = `[Huỷ ${gioVN(new Date())} — ${user?.name || 'Admin'}${lyDoHuy ? `: ${lyDoHuy}` : ''}${daXuatHddt ? ' — ĐÃ xuất HĐĐT, cần lập HĐ thay thế/huỷ' : ''}]`

        // ATOMIC (#8): đổi status + hoàn kho + WarehouseStock + ledger + công nợ cùng
        // sống chết trong 1 transaction — crash giữa chừng không để lệch tồn vs công nợ.
        const transaction = await prisma.$transaction(async (tx: any) => {
            /* GIÀNH QUYỀN HUỶ (02/12/2026): soát trạng thái ở trên nằm NGOÀI giao dịch ⇒ bấm hai lần / web + app cùng huỷ
             * thì cả hai cùng qua, hoàn kho hai lần, trừ nợ hai lần (bút toán VOID- thì chống trùng ⇒ kho/nợ lệch sổ).
             * Đổi trạng thái có điều kiện: chỉ MỘT lượt đổi được, lượt kia 409. */
            // returnedAt: null — một lần trả hàng chen vào giữa lúc soát và lúc huỷ thì huỷ phải dừng (huỷ hoàn kho TOÀN BỘ).
            const gianh = await tx.transaction.updateMany({
                where: { id: String(req.params.id), status: { notIn: ['voided', 'returned'] }, returnedAt: null },
                data: { status: 'voided', notes: ((existing.notes ? existing.notes + '\n' : '') + dauHuy).slice(0, 2000) },
            })
            if (gianh.count !== 1) throw new XungDotSuaPhieu(`Phiếu ${existing.receiptNumber} vừa được huỷ / trả ở thao tác khác — tải lại danh sách.`)
            const t = await tx.transaction.findUnique({
                where: { id: String(req.params.id) },
                include: { items: { include: { product: { select: { costPrice: true } } } } },
            })

            // Hoàn kho theo ĐƠN VỊ GỐC (baseQuantity; cũ=0 → fallback quantity).
            const dongLenXe: DongLenXe[] = []
            for (const item of t.items) {
                const restoreQty = (item as any).baseQuantity > 0 ? (item as any).baseQuantity : item.quantity
                if (chuyenXe && !maDichVu.has(String(item.productId))) {
                    // Hàng hoá của đơn xe: nằm lại TRÊN XE — không cộng tồn bán được / kho chính (traHangLenXe cộng kho xe,
                    // đóng chuyến mới đưa phần còn trên xe về kho). Thẻ kho vẫn ghi +SL để khớp dòng 'sale' -SL lúc bán.
                    const sp = await tx.product.findUnique({ where: { id: item.productId }, select: { costPrice: true } })
                    dongLenXe.push({ productId: item.productId, productName: item.productName, sku: item.sku, soLuong: restoreQty })
                    await tx.inventoryTransaction.create({
                        data: {
                            type: 'adjustment', productId: item.productId, productName: item.productName,
                            productSku: item.sku, quantity: restoreQty,
                            reason: `Hủy đơn - ${existing.receiptNumber}`, note: `Hàng lên lại xe (chuyến ${chuyenXe.code}) do hủy giao dịch ${existing.receiptNumber}`,
                            referenceId: existing.receiptNumber, referenceType: 'void',
                            unitPrice: item.unitPrice || 0, costPriceAfter: sp?.costPrice ?? 0,
                            branchId: existing.branchId || null,
                            userId: req.user!.userId, userName: user?.name || 'Admin',
                        },
                    })
                    continue
                }
                const updatedProduct = await tx.product.update({
                    where: { id: item.productId },
                    data: { stock: { increment: restoreQty } },
                })
                if (voidWarehouse?.id) await updateWarehouseStock(tx, voidWarehouse.id, item.productId, restoreQty)
                stockEmits.push({ productId: item.productId, sku: (updatedProduct as any).sku, name: (updatedProduct as any).name, delta: restoreQty, stock: (updatedProduct as any).stock })
                await tx.inventoryTransaction.create({
                    data: {
                        type: 'adjustment', productId: item.productId, productName: item.productName,
                        productSku: item.sku, quantity: restoreQty,
                        reason: `Hủy đơn - ${existing.receiptNumber}`, note: `Hoàn kho do hủy giao dịch ${existing.receiptNumber}`,
                        referenceId: existing.receiptNumber, referenceType: 'void',
                        unitPrice: item.unitPrice || 0, costPriceAfter: updatedProduct.costPrice,
                        branchId: existing.branchId || null,
                        userId: req.user!.userId, userName: user?.name || 'Admin',
                    },
                })
            }

            if (chuyenXe) {
                // Cùng giao dịch CSDL với việc đổi trạng thái: kho xe + số bán / doanh thu chuyến sống chết cùng đơn huỷ.
                const { soLuong } = await traHangLenXe(tx, chuyenXe, dongLenXe, existing.total, {
                    action: 'void',
                    notes: `Huỷ đơn trên xe: ${existing.receiptNumber} (${dongLenXe.reduce((s, d) => s + d.soLuong, 0)} sp lên lại xe, ${Math.round(existing.total || 0).toLocaleString('vi-VN')}đ)`,
                    userId: req.user!.userId,
                    userName: req.user?.email || null,
                    metadata: { transactionId: existing.id, receiptNumber: existing.receiptNumber, total: existing.total },
                })
                console.log(`🚚 Huỷ ${existing.receiptNumber} trên chuyến ${chuyenXe.code}: ${soLuong} sp lên lại xe`)
            }

            // Revert customer stats + outstanding debt of this sale
            if (existing.customerId) {
                await tx.customer.update({
                    where: { id: existing.customerId },
                    data: { totalPurchases: { decrement: existing.total }, totalOrders: { decrement: 1 } },
                })
                // Số đã thu đọc LẠI trong giao dịch (t): một lần thu nợ xen vào sau lúc đọc `existing` thì nợ còn lại đã nhỏ hơn.
                await xoaNoPhieuHuy(tx, { ...existing, amountReceived: t?.amountReceived ?? existing.amountReceived }, noTheoKV)
            }
            return t
        }, GIAO_DICH)

        // ĐẢO BÚT TOÁN doanh thu 511/VAT 3331/giảm giá 521/giá vốn 632/thu nợ đã post
        // lúc bán (#4, #7) — post-commit, best-effort (GL tách khỏi tồn/công nợ).
        await reverseJournalEntriesForTransaction(prisma, existing.receiptNumber, { branchId: existing.branchId ?? null, userId: req.user!.userId })
            /* Giữ nguyên thiết kế "post-commit, không chặn" (GL tách khỏi tồn/công nợ), nhưng KHÔNG
             * im lặng: hỏng ở đây nghĩa là sổ vẫn còn doanh thu của một phiếu ĐÃ HUỶ. Ghi ERROR để
             * lên Nhật ký lỗi của trang quản trị mà còn đi sửa (20/08/2026). */
            .catch((e: any) => console.error(`[huy-phieu] Đảo bút toán HỎNG cho ${existing.receiptNumber} — sổ còn doanh thu của phiếu đã huỷ:`, moTaLoi(e)))

        // Webhook stock.changed do hoàn kho (post-commit, không chặn)
        for (const s of stockEmits) {
            emitStockChanged(prisma as any, { ...s, branchId: existing.branchId ?? null, reason: 'void' }, req.user?.storeSchema).catch(() => { })
        }

        cacheDel(`${req.user?.storeSchema || 'default'}:*:transactions:*`).catch(() => { })
        // Số liệu tổng quan/báo cáo đọc từ cache dashboard (TTL 300s). Đơn đổi mà
        // không xoá nó thì 5 phút sau màn hình mới nhúc nhích — bấm Làm mới cũng chịu,
        // vì máy chủ vẫn trả bản cache (25/08/2026: "bấm mà không cập nhật data mới").
        cacheDel(`${req.user?.storeSchema || 'default'}:*:dashboard:*`).catch(() => { })
        cacheDel(`${req.user?.storeSchema || 'default'}:dashboard:*`).catch(() => { })
        console.log(`🚫 Transaction ${existing.receiptNumber} voided`)

        // Publish realtime event
        publishEvent(req.user?.storeSchema, 'transaction:voided', {
            id: existing.id,
            receiptNumber: existing.receiptNumber,
            total: existing.total,
        }, branchId).catch(() => { })

        // Webhook đầu ra: thay đổi hóa đơn (hủy)
        emitEntityEvent(prisma, 'invoice.updated', { ...invoicePayload(transaction), changeType: 'void' }, req.user?.storeSchema).catch(() => { })

        res.json({
            success: true,
            data: {
                ...boGiaVonPhieuBan(transaction),
                createdAt: transaction.createdAt.toISOString(),
            },
        })
    } catch (err) {
        if (err instanceof StockConflictError) {
            res.status(409).json({ success: false, error: err.message })
            return
        }
        console.error('Void transaction error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// PUT /api/transactions/:id/pay-debt — Pay off debt for partial transaction
router.put('/:id/pay-debt', authMiddleware, requirePermission('pos.create_order'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { paymentType, amount, reference } = req.body

        const existing = await prisma.transaction.findUnique({
            where: { id: String(req.params.id) },
            include: { payments: true },
        })

        if (!existing) {
            res.status(404).json({ success: false, error: 'Không tìm thấy giao dịch' })
            return
        }

        // Chặn thao tác chéo chi nhánh (mirror GET /:id)
        if (!canAccessBranch(req, existing.branchId)) {
            res.status(404).json({ success: false, error: 'Không tìm thấy giao dịch' })
            return
        }

        /* Phiếu đồng bộ (KiotViet / sổ MISA / đơn sàn): thu nợ ở nơi gốc — lượt đồng bộ sau kéo số đã thu về đúng nguồn,
         * tiền thu ở Kengi biến khỏi phiếu mà bút toán / dòng thanh toán vẫn còn. lib/nguonPhieu.ts */
        const chanThu = await lyDoChanPhieu(prisma, existing, 'thu_no')
        if (chanThu) {
            res.status(409).json({ success: false, error: chanThu, code: 'PHIEU_DONG_BO' })
            return
        }

        if (existing.status !== 'partial') {
            res.status(400).json({ success: false, error: `Phiếu ${existing.receiptNumber} không còn ghi nợ.` })
            return
        }

        /* Hình thức thu (02/12/2026): trước đây nhận mọi chuỗi ⇒ 'bank' / 'Tiền mặt' / 'debt'… lọt vào Payment, sổ quỹ và
         * bút toán không nhận ra. Bỏ trống = tiền mặt như cũ. */
        const HINH_THUC_THU = ['cash', 'transfer', 'card', 'ewallet']
        const hinhThuc = paymentType === undefined || paymentType === null || paymentType === '' ? 'cash' : String(paymentType)
        if (!HINH_THUC_THU.includes(hinhThuc)) {
            res.status(400).json({ success: false, error: 'Hình thức thu không hợp lệ — chọn tiền mặt, chuyển khoản, thẻ hoặc ví điện tử.' })
            return
        }

        /* NỢ CÒN LẠI của phiếu = tổng − đã thu − phần đã TRỪ NỢ bằng hàng trả (02/12/2026). Trả bớt hàng trên phiếu bán chịu
         * trừ vào nợ khách nhưng không đổi total / amountReceived ⇒ bản cũ (total − amountReceived) đòi khách trả lại đúng
         * phần đã trừ bằng hàng. Đọc phiếu trả hỏng ⇒ dừng, không đoán. lib/traHangPhieu.ts */
        const traHang = (await traHangTheoPhieu(prisma, [existing])).get(existing.id)
        const remainingDebt = noConLaiCuaPhieu(existing, traHang?.truNo || 0)
        if (remainingDebt <= 0) {
            const truBang = [traHang?.soPhieuTra ? 'hàng trả' : '', traHang?.maGiamGia.length ? 'giảm giá sau bán' : ''].filter(Boolean).join(' và ')
            res.status(400).json({ success: false, error: `Phiếu ${existing.receiptNumber} không còn nợ${traHang?.truNo ? ` — phần còn lại đã trừ bằng ${truBang}` : ''}.` })
            return
        }

        const payAmount = amount !== undefined && amount !== null && amount !== '' ? Math.round(Number(amount)) : remainingDebt
        if (!Number.isFinite(payAmount) || payAmount <= 0) {
            res.status(400).json({ success: false, error: 'Số tiền thu không hợp lệ' })
            return
        }
        if (payAmount > remainingDebt) {
            res.status(400).json({ success: false, error: `Số tiền thu (${payAmount.toLocaleString('vi-VN')}đ) vượt quá nợ còn lại của phiếu (${remainingDebt.toLocaleString('vi-VN')}đ)` })
            return
        }

        const fullyPaid = payAmount >= remainingDebt

        // Payment record + transaction status + customer debt must move together.
        const transaction = await prisma.$transaction(async (tx) => {
            /* GIÀNH QUYỀN THU (02/12/2026): bản cũ đọc amountReceived NGOÀI giao dịch rồi ghi đè ⇒ bấm hai lần / hai máy cùng
             * thu thì cả hai qua: hai dòng thanh toán, hai bút toán thu, nợ khách trừ hai lần, mà amountReceived chỉ cộng
             * một lần. Đổi có điều kiện theo đúng số đã thu lúc đọc — chỉ MỘT lượt đổi được, lượt kia 409. */
            const gianh = await tx.transaction.updateMany({
                // returnedAt: một lần trả hàng xen vào thì phần trừ nợ đã đổi ⇒ số "còn nợ" tính ở trên không còn đúng.
                where: { id: existing.id, status: 'partial', amountReceived: existing.amountReceived, returnedAt: existing.returnedAt ?? null },
                data: {
                    // Giữ 'partial' tới khi hết nợ để báo cáo / lần thu sau còn thấy phần còn lại.
                    status: fullyPaid ? 'completed' : 'partial',
                    amountReceived: (existing.amountReceived ?? 0) + payAmount,
                },
            })
            if (gianh.count !== 1) throw new XungDotSuaPhieu(`Phiếu ${existing.receiptNumber} vừa được thu nợ / huỷ ở thao tác khác — tải lại để xem số nợ mới.`)

            const payment = await tx.payment.create({
                data: {
                    transactionId: existing.id,
                    type: hinhThuc,
                    amount: payAmount,
                    reference: reference || `Thanh toán nợ ${existing.receiptNumber}`,
                },
            })

            if (existing.customerId) {
                const customer = await tx.customer.findUnique({
                    where: { id: existing.customerId },
                    select: { debt: true, name: true, phone: true },
                })
                const currentDebt = Math.max(0, customer?.debt ?? 0)
                const debtReduction = Math.min(payAmount, currentDebt)
                if (debtReduction > 0) {
                    await tx.customer.update({
                        where: { id: existing.customerId },
                        data: { debt: { decrement: debtReduction } },
                    })
                    await tx.debtEntry.create({
                        data: {
                            customerId: existing.customerId,
                            customerName: customer?.name || existing.customerName || 'Khách hàng',
                            phone: customer?.phone || null,
                            type: 'payment',
                            amount: debtReduction,
                            description: `Thanh toán nợ HĐ ${existing.receiptNumber}`,
                            balance: Math.max(0, currentDebt - debtReduction),
                        },
                    })
                }
            }

            /* Bút toán giảm phải thu: Nợ 111/112 / Có 131 — theo ĐÚNG số tiền đã thu của phiếu (02/12/2026). Bản cũ ghi
             * min(số thu, Customer.debt) và chỉ khi có khách: phiếu bán chịu đã ghi Nợ 131 trọn phần chưa thu (autoJournal
             * mục 6), nên khi Customer.debt lệch thấp (đồng bộ ghi đè) hoặc phiếu không gắn khách thì tiền vào quỹ mà sổ
             * không thấy, 131 treo mãi. Customer.debt vẫn chỉ trừ tới 0 như trên. */
            await postDebtCollectionJournal(tx, {
                amount: payAmount,
                refKey: khoaThuNoHoaDon(existing.receiptNumber, payment.id), // khóa duy nhất theo lần thu (#19) — giờ bút toán = ngày trả nợ ở Lịch sử công nợ / Dòng Tiền
                date: ngayButToan(),   // hôm nay theo giờ VN (04/12/2026) — bản cũ UTC: thu nợ 0–7 giờ sáng ghi sang hôm trước
                paymentType: hinhThuc,
                customerName: existing.customerName,
                receiptNumber: existing.receiptNumber,
                branchId: (existing as any).branchId ?? null,
                userId: req.user?.userId ?? null,
            })

            return tx.transaction.findUnique({
                where: { id: existing.id },
                include: {
                    items: { include: { product: { select: { costPrice: true } } } },
                    payments: true
                },
            })
        }, GIAO_DICH)

        // Audit log
        try {
            const user = await prisma.user.findUnique({ where: { id: req.user!.userId } })
            await prisma.auditLog.create({
                data: {
                    userId: req.user!.userId,
                    userName: user?.name || 'Admin',
                    action: 'pay_debt',
                    entity: 'Transaction',
                    entityId: existing.id,
                    details: JSON.stringify({ amount: payAmount, paymentType: hinhThuc, receiptNumber: existing.receiptNumber }),
                },
            })
        } catch { }

        cacheDel(`${req.user?.storeSchema || 'default'}:*:transactions:*`).catch(() => { })
        // Số liệu tổng quan/báo cáo đọc từ cache dashboard (TTL 300s). Đơn đổi mà
        // không xoá nó thì 5 phút sau màn hình mới nhúc nhích — bấm Làm mới cũng chịu,
        // vì máy chủ vẫn trả bản cache (25/08/2026: "bấm mà không cập nhật data mới").
        cacheDel(`${req.user?.storeSchema || 'default'}:*:dashboard:*`).catch(() => { })
        cacheDel(`${req.user?.storeSchema || 'default'}:dashboard:*`).catch(() => { })
        console.log(`💰 Debt paid for ${existing.receiptNumber}: ${payAmount}`)

        res.json({
            success: true,
            data: {
                ...boGiaVonPhieuBan(transaction),
                createdAt: transaction?.createdAt ? new Date(transaction.createdAt).toISOString() : null,
                daThu: payAmount,
                conNo: Math.max(0, remainingDebt - payAmount),
            },
        })
    } catch (err) {
        if (err instanceof StockConflictError) {
            res.status(409).json({ success: false, error: err.message })
            return
        }
        console.error('Pay debt error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// PUT /api/transactions/:id/return — Trả hàng theo phiếu bán (POS, trang Giao dịch, app)
/* LÀM LẠI 02/12/2026 — một lần trả = MỘT giao dịch CSDL:
 *   giành phiếu (hai lần trả / trả + thu nợ cùng lúc ⇒ lượt sau 409) → phiếu trả RT- (transactionId, refundMethod,
 *   refundAmount, branchId) → cộng kho (adjustSellableStock; trả ngay trên xe thì kho xe) + thẻ kho → doanh số / nợ
 *   khách + DebtEntry → chuyến xe trừ số bán. Hỏng bất kỳ bước nào ⇒ không ghi gì, bấm lại an toàn.
 * Bản cũ ghi từng bước rời: đổi trạng thái trước, lập phiếu RT- lỗi thì nuốt rồi trả mã bịa, Product.stock cộng thô,
 * WarehouseStock / DebtEntry .catch ⇒ lệch kho / lệch nợ trong im lặng; và KHÔNG ghi sổ kế toán — doanh thu, VAT, giá
 * vốn, tiền chi trả khách của mọi lần trả ở quầy đều nằm ngoài sổ (soát 13/10 + 02/12/2026).
 * Tiền hoàn = giá THỰC TRẢ (đã trừ giảm giá dòng + phần giảm giá đơn) + phần VAT nếu phiếu có thuế. Phiếu còn nợ ⇒
 * trừ vào nợ của phiếu TRƯỚC, phần dư mới chi tiền (body.hoanTien 'tien_mat' | 'chuyen_khoan', mặc định tiền mặt).
 * body.returnItems = [{ dongId, productId, quantity }] ⇒ trả ĐÚNG dòng đó (dongId = dong[].id của lượt xem trước); chỉ gửi { productId, quantity }
 * thì chia lần lượt từ dòng trên xuống như trước 28/12/2026 — phiếu có 1 Thùng + 2 Cái cùng một hàng thì trả 1 là trả cả Thùng.
 * Dòng đã GIẢM GIÁ SAU BÁN (phiếu GG-, PUT /:id/giam-gia) thì hoàn theo giá sau giảm: khách không nhận lại phần tiền đã được bớt.
 * body.xemTruoc = true ⇒ chỉ tính, KHÔNG ghi — POS / trang Giao dịch hiện đúng con số máy chủ sẽ ghi.
 * body.daThay = daTraTruoc + giamGiaTruoc của lượt xem trước ⇒ phiếu vừa có thêm mã khác thì 409 PHIEU_VUA_DOI (mạng chập chờn, bấm lại là trả hai lần).
 * Bút toán ghi SAU khi lưu (như huỷ phiếu): RET-/RETVAT-/RETCOGS- + RETCHI- (phần chi tiền khi vừa trừ nợ vừa chi).
 * Hỏng thì ghi ERROR; Đối chiếu sổ sách ghi bù được (quét cả phiếu trả 'completed'). Bộ soát: check:tra-hang-pos. */
router.put('/:id/return', authMiddleware, requirePermission('pos.create_order'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const branchId = getBranchId(req)
        const { returnItems } = req.body || {}
        const reason = String(req.body?.reason || '').trim().slice(0, 500) || 'Trả hàng'
        const xemTruoc = req.body?.xemTruoc === true
        const hoanBang: 'cash' | 'bank_transfer' = req.body?.hoanTien === 'chuyen_khoan' ? 'bank_transfer' : 'cash'

        const existing = await prisma.transaction.findUnique({
            where: { id: String(req.params.id) },
            include: {
                items: {
                    include: {
                        product: {
                            select: {
                                costPrice: true, baseUnit: true,
                                unitConversions: { select: { fromUnit: true, toUnit: true, conversionRate: true } },
                            },
                        },
                    },
                },
            },
        })

        // Không có / chéo chi nhánh (mirror GET /:id)
        if (!existing || !canAccessBranch(req, existing.branchId)) {
            res.status(404).json({ success: false, error: 'Không tìm thấy phiếu bán' })
            return
        }

        // Phiếu đồng bộ (KiotViet / sổ MISA / đơn sàn): trả ở nơi gốc — lib/nguonPhieu.ts
        const chanTra = await lyDoChanPhieu(prisma, existing, 'tra_hang')
        if (chanTra) {
            res.status(409).json({ success: false, error: chanTra, code: 'PHIEU_DONG_BO' })
            return
        }

        if (existing.status === 'returned' || existing.status === 'voided') {
            res.status(400).json({
                success: false,
                error: existing.status === 'voided'
                    ? `Phiếu ${existing.receiptNumber} đã huỷ — không trả hàng được.`
                    : `Phiếu ${existing.receiptNumber} đã trả hết hàng.`,
            })
            return
        }
        // 'pending' (đơn chưa chốt) chưa trừ kho đúng nghĩa bán xong — trả hàng sẽ cộng kho khống.
        if (existing.status !== 'completed' && existing.status !== 'partial') {
            res.status(400).json({ success: false, error: `Phiếu ${existing.receiptNumber} chưa bán xong — chỉ trả hàng được phiếu đã thanh toán hoặc đang ghi nợ.` })
            return
        }

        /* SỐ ĐÃ TRẢ Ở CÁC LẦN TRƯỚC (09/11/2026). Bản cũ chỉ so số xin trả với số ĐÃ BÁN của từng lần gọi ⇒ trả một
         * phần nhiều lần (phiếu vẫn 'completed' nên lọt qua) cộng dồn vượt số bán: bán 2 trả 2 lần × 2 ⇒ cộng 4 vào
         * kho, hoàn tiền gấp đôi. Giờ trừ đi mọi phiếu RT- của hoá đơn này (theo số phiếu, hoặc transactionId với
         * phiếu lập ở trang Trả hàng), trừ phiếu bị từ chối / huỷ. */
        const phieuTraTruoc: any[] = await (prisma as any).returnOrder.findMany({
            where: {
                OR: [{ originalInvoice: existing.receiptNumber }, { transactionId: existing.id }],
                status: { notIn: PHIEU_TRA_KHONG_TINH },
            },
            select: {
                code: true, totalRefund: true, refundAmount: true, refundMethod: true,
                items: { select: { productId: true, quantity: true, unitPrice: true, dongId: true } },
            },
            orderBy: { createdAt: 'asc' },
        })
        /* Phiếu có thể có NHIỀU DÒNG CÙNG MÃ (1 Thùng + 2 Cái, hoặc POS "+" nhân dòng để bán giá khác) ⇒ mọi số đếm khoá theo id DÒNG, không theo mã.
         * Phiếu trả lập trước 31/12/2026 không lưu dòng nào nên khớp lại theo mã + đơn giá thực hoàn (lib/traHangPhieu chiaSoDaTra). */
        const phieuTinh = { subtotal: Number(existing.subtotal) || 0, giamGiaPhieu: tienGiamGiaPhieu(existing as any) }
        const monTruoc = (phieuTraTruoc || []).flatMap((r: any) => r.items || [])
        const { theoDong: daTraDong } = chiaSoDaTra(existing.items, monTruoc, phieuTinh)
        const sauGiam = dongSauGiam(existing.items, monTruoc, phieuTinh)
        const maTraTruoc: string[] = (phieuTraTruoc || []).map((r: any) => r.code).filter((ma: string) => !laPhieuGiamGia(ma))
        const conDong = (it: { id: string; quantity: number }) => Math.max(0, it.quantity - (daTraDong.get(it.id) || 0))

        /* SỐ TRẢ LẦN NÀY của từng dòng (khoá = id dòng). Món gửi kèm dongId trả đúng dòng đó; món chỉ có productId chia lần lượt vào phần còn lại của các
         * dòng cùng mã. Không gửi danh sách ⇒ trả hết phần còn lại của cả phiếu (xem trước thì chưa chọn gì). */
        const traDong = new Map<string, number>()
        // Phần HƯ trong số trả của từng dòng (lib/hangHuKhachTra); mỗi tình trạng hư một lô
        const huDong = new Map<string, Array<{ sl: number; lyDo: string }>>()
        const conChon = (it: { id: string; quantity: number }) => conDong(it) - (traDong.get(it.id) || 0)
        const tuChoi = (error: string) => { res.status(400).json({ success: false, error }) }
        const soXinHong = (xin: number, ten: string): string | null => {
            if (!Number.isFinite(xin)) return null
            if (xin < 0) return 'Số lượng trả không được âm'
            return Number.isInteger(xin) ? null : `Số lượng trả của "${ten}" phải là số nguyên theo đơn vị đã bán`
        }
        if (Array.isArray(returnItems) && returnItems.length > 0) {
            /* ⚠ KHÔNG ĐƯỢC TIN SỐ LƯỢNG TRẢ TỪ CLIENT: kẹp theo số đã bán / còn trả được, vượt thì TỪ CHỐI chứ không kẹp
             * âm thầm (kẹp thì người bấm tưởng đã trả 100 trong khi hệ chỉ ghi 1). Gửi quantity:100 cho món bán 1 cái
             * từng sinh phiếu trả 20 triệu + cộng khống 99 cái vào kho. */
            // 1. Món gửi kèm dòng. Dòng không còn / lệch mã ⇒ báo tải lại, không bỏ qua: bỏ qua là hoàn thiếu mà người bấm không biết.
            const xinTheoDong = new Map<string, number>()
            for (const ri of returnItems) {
                if (!ri?.dongId) {
                    if (ri?.tinhTrang === 'hu') return tuChoi('Hàng hư phải chọn đúng dòng trên phiếu — tải lại phiếu rồi chọn lại.')
                    continue
                }
                const d = existing.items.find(i => i.id === ri.dongId && (!ri.productId || i.productId === ri.productId))
                if (!d) return tuChoi(`Phiếu ${existing.receiptNumber} không có dòng hàng vừa chọn — tải lại phiếu rồi chọn lại.`)
                const xin = Number(ri.quantity)
                const hong = soXinHong(xin, d.productName)
                if (hong) return tuChoi(hong)
                if (xin > 0) {
                    xinTheoDong.set(d.id, (xinTheoDong.get(d.id) || 0) + xin)
                    if (ri.tinhTrang === 'hu') huDong.set(d.id, [...(huDong.get(d.id) || []), { sl: xin, lyDo: String(ri.lyDoHu || '').trim() || reason }])
                } else if (!xemTruoc) return tuChoi(`Chưa ghi số lượng trả của "${d.productName}"`)
            }
            for (const d of existing.items) {
                const xin = xinTheoDong.get(d.id) || 0
                if (!(xin > 0)) continue
                const conLai = conDong(d)
                if (xin > conLai) {
                    const { donVi } = donViCuaDong(d, d.product)
                    const dv = donVi ? ` ${donVi}` : ''
                    return tuChoi(conLai === d.quantity
                        ? `Số lượng trả (${xin}) vượt quá số đã bán (${d.quantity}${dv}) của "${d.productName}"`
                        : `Số lượng trả (${xin}) vượt quá số còn trả được (${conLai}${dv}) của "${d.productName}" — đã bán ${d.quantity}, đã trả ${d.quantity - conLai} ở các lần trước`)
                }
                traDong.set(d.id, xin)
            }
            // 2. Món chỉ có mã hàng
            const xinTheoMa = new Map<string, number>()
            for (const ri of returnItems) {
                if (ri?.dongId) continue
                const cacDong = existing.items.filter(i => i.productId === ri?.productId)
                if (!cacDong.length) continue
                const xin = Number(ri.quantity)
                const hong = soXinHong(xin, cacDong[0].productName)
                if (hong) return tuChoi(hong)
                // Bỏ trống / 0 → trả hết phần còn lại của mã này (nếp cũ "trả trọn dòng"); xem trước thì 0 = chưa chọn
                const soXin = xin > 0 ? xin : (xemTruoc ? 0 : cacDong.reduce((s, d) => s + conChon(d), 0))
                if (soXin > 0) xinTheoMa.set(ri.productId, (xinTheoMa.get(ri.productId) || 0) + soXin)
            }
            for (const [ma, xin] of xinTheoMa) {
                const cacDong = existing.items.filter(i => i.productId === ma)
                const daBan = cacDong.reduce((s, d) => s + d.quantity, 0)
                const conLai = cacDong.reduce((s, d) => s + conChon(d), 0)
                if (xin > conLai) {
                    const ten = cacDong[0]?.productName
                    const daTra = cacDong.reduce((s, d) => s + (daTraDong.get(d.id) || 0), 0)
                    return tuChoi(conLai === daBan
                        ? `Số lượng trả (${xin}) vượt quá số đã bán (${daBan}) của "${ten}"`
                        : `Số lượng trả (${xin}) vượt quá số còn trả được (${conLai}) của "${ten}" — đã bán ${daBan}, đã trả ${daTra} ở các lần trước`)
                }
                let can = xin
                for (const it of cacDong) {
                    const lay = Math.min(conChon(it), can)
                    if (lay > 0) traDong.set(it.id, (traDong.get(it.id) || 0) + lay)
                    can -= lay
                }
            }
        } else if (!xemTruoc) {
            for (const it of existing.items) traDong.set(it.id, conDong(it))
        }
        const itemsToReturn = existing.items.filter(i => (traDong.get(i.id) || 0) > 0)
        if (itemsToReturn.length === 0 && !xemTruoc) {
            // Không còn gì để trả (đã trả hết ở các lần trước / mã không có trên phiếu) — KHÔNG lập phiếu RT- rỗng 0đ.
            res.status(400).json({
                success: false,
                error: maTraTruoc.length
                    ? `Phiếu ${existing.receiptNumber} không còn món nào để trả — đã trả ở ${maTraTruoc.join(', ')}`
                    : 'Không có món nào trên phiếu khớp danh sách trả',
            })
            return
        }

        /* TIỀN HOÀN theo giá THỰC TRẢ: đơn giá hiệu lực = lineTotal/quantity (đã gồm chiết khấu dòng), trừ phần giảm giá
         * cấp đơn phân bổ theo tỷ trọng lineTotal — không dùng unitPrice thô (hoàn dư cho đơn có giảm giá). Phiếu có
         * thuế GTGT (total = tiền hàng − giảm giá + thuế) ⇒ cộng phần thuế tương ứng: bản cũ hoàn thiếu đúng phần VAT
         * khách đã trả (soát 02/12/2026 A21), trả toàn bộ thì phiếu trả nhỏ hơn số khách đã trả. */
        const giaTriDong = (item: { id: string; lineTotal: number; quantity: number }, qty: number) =>
            giaTriTraCuaDong(item, qty, phieuTinh) - phanGiamKhiTra(sauGiam.get(item.id), qty)
        const tienHang = itemsToReturn.reduce((sum, item) => sum + giaTriDong(item, traDong.get(item.id) || 0), 0)
        const thue = Math.max(0, Number(existing.tax) || 0)
        const coSoThue = phieuTinh.subtotal - phieuTinh.giamGiaPhieu
        const vatTra = thue > 0 && coSoThue > 0 ? Math.round(thue * tienHang / coSoThue) : 0
        const returnTotal = tienHang + vatTra

        /* TRỪ NỢ TRƯỚC, CHI TIỀN SAU. Nợ còn lại của phiếu = tổng − đã thu − phần các lần trả trước đã trừ nợ. Con số của PHIẾU
         * quyết phần trừ nợ / phần chi tiền, không phải Customer.debt: khách đã «Thu nợ» chung thì phần trừ nợ thành tiền trả trước. */
        const truNoTruoc = (phieuTraTruoc || []).reduce((s: number, r: any) => s + phanTruNoCuaPhieuTra(r), 0)
        const conNoTruoc = noConLaiCuaPhieu(existing, truNoTruoc)
        const truNo = Math.min(conNoTruoc, returnTotal)
        const tienChi = returnTotal - truNo
        const refundMethod = cachHoanPhieuTra(truNo, tienChi, hoanBang)

        // Trả MỘT PHẦN không đánh dấu cả đơn 'returned' (dashboard sẽ mất toàn bộ doanh thu đơn). Chỉ 'returned' khi
        // MỌI dòng đều trả đủ — CỘNG CẢ các lần trả trước. Phiếu nợ mà hàng trả đã trừ hết nợ ⇒ 'completed' (hết nợ).
        const isFullReturn = existing.items.every(i => (daTraDong.get(i.id) || 0) + (traDong.get(i.id) || 0) >= i.quantity)
        const trangThaiMoi = isFullReturn ? 'returned'
            : (existing.status === 'partial' && conNoTruoc - truNo <= 0 ? 'completed' : existing.status)

        /* TRẢ HÀNG NGAY TRÊN XE (14/11/2026): POS đang bán trên xe (gửi x-sales-trip-id), đơn thuộc ĐÚNG chuyến đó, chuyến
         * còn mở ⇒ khách trả hàng cho tài xế: hàng hoá lên lại XE (không về kho cửa hàng), chuyến trừ số bán + doanh thu
         * theo tiền hoàn. Trả ở cửa hàng (không mã chuyến) ⇒ như cũ. Dịch vụ luôn hoàn đường quầy. lib/donBanTrenXe.ts */
        const chuyenXe = await chuyenDangMoCuaDon(prisma, existing as any, maChuyenTuHeader(req.headers))
        const maDichVu = chuyenXe || huDong.size ? await maDichVuTrongDon(prisma, itemsToReturn.map(i => i.productId)) : new Set<string>()
        // Trên xe không tách hàng hư: hàng lên lại xe, lúc đóng chuyến tài xế đếm riêng hàng hư và máy chuyển sang kho hư hỏng
        const khoHu = chuyenXe ? null : await khoHuHong(prisma, existing.branchId ?? null)
        if (huDong.size) {
            const dichVu = itemsToReturn.find(i => huDong.has(i.id) && maDichVu.has(String(i.productId)))
            if (dichVu) return tuChoi(`"${dichVu.productName}" là dịch vụ, không có hàng để đưa vào kho hư hỏng.`)
            if (!khoHu) {
                res.status(409).json({
                    success: false, code: 'KHONG_CO_KHO_HU',
                    error: chuyenXe ? 'Đang trả trên xe: cứ nhận hàng hư lên xe, lúc đóng chuyến đếm vào ô hàng hư thì máy chuyển sang kho hư hỏng.'
                        : 'Cửa hàng chưa có kho hư hỏng — tạo kho loại «Hư hỏng» ở trang Kho Hàng rồi làm lại, hoặc bỏ chọn «Hàng hư».',
                })
                return
            }
        }

        const tomTat = {
            tienHang, vatTra, tongHoan: returnTotal,
            conNoTruoc, truNo, tienChi, refundMethod, hoanTien: hoanBang === 'bank_transfer' ? 'chuyen_khoan' : 'tien_mat',
            traToanBo: isFullReturn, trangThaiMoi,
            daTraTruoc: maTraTruoc,
            giamGiaTruoc: (phieuTraTruoc || []).map((r: any) => r.code).filter(laPhieuGiamGia),
            trenXe: chuyenXe ? chuyenXe.code : null,
            coKhoHu: !!khoHu,
        }

        if (xemTruoc) {
            res.json({
                success: true,
                data: {
                    xemTruoc: true,
                    receiptNumber: existing.receiptNumber,
                    dong: existing.items.map((it: any) => {
                        const { donVi, heSo } = donViCuaDong(it, it.product)
                        const sl = traDong.get(it.id) || 0
                        const daGiam = Math.round(sauGiam.get(it.id)?.giam || 0)
                        // Dòng đã giảm giá sau bán: giá của số hàng khách còn giữ; chưa giảm thì giá đã bán
                        const slGia = daGiam > 0 ? conDong(it) : it.quantity
                        return {
                            id: it.id, productId: it.productId, productName: it.productName, sku: it.sku,
                            donVi, heSo, soLuongBan: it.quantity, daTra: daTraDong.get(it.id) || 0, conTra: conDong(it),
                            donGiaThuc: slGia ? Math.round(giaTriDong(it, slGia) / slGia) : 0, daGiam,
                            soLuongTra: sl, tienTra: giaTriDong(it, sl),
                        }
                    }),
                    ...tomTat,
                },
            })
            return
        }

        const vuaThem = cauPhieuVuaThem(existing.receiptNumber, phieuTraTruoc || [], req.body?.daThay, 'trả')
        if (vuaThem) {
            res.status(409).json({ success: false, error: vuaThem, code: 'PHIEU_VUA_DOI' })
            return
        }

        const user = await prisma.user.findUnique({ where: { id: req.user!.userId } })
        // Mã phiếu trả lấy NGOÀI giao dịch (sequence không quay lui theo giao dịch) — hỏng giữa chừng chỉ nhảy một số.
        const returnCode = await nextCode(prisma, 'returnOrderCodeSeq', 'RT', 4, '-', 'ReturnOrder', 'code')
        // Kho chính của chi nhánh phiếu phải có sẵn TRƯỚC giao dịch: tạo kho trong giao dịch mà đụng mã thì lỗi INSERT
        // làm hỏng cả giao dịch Postgres (adjustSellableStock bên trong chỉ còn đọc ra).
        await getOrCreateDefaultWarehouse(prisma as any, existing.branchId || null)

        const returnItemsJson = itemsToReturn.flatMap((item: any) => {
            const qty = traDong.get(item.id) || 0
            const { donVi } = donViCuaDong(item, item.product)
            const hu = huDong.get(item.id) || []
            const mon = {
                dongId: item.id,
                productName: item.productName,
                sku: item.sku,
                quantity: qty - hu.reduce((s, h) => s + h.sl, 0),
                // Đơn giá THỰC TRẢ (đã trừ giảm giá dòng + phần giảm giá đơn, chưa gồm VAT) — bản cũ lưu đơn giá gộp nên
                // trang Trả hàng nhân ra số lớn hơn tiền hoàn thật.
                unitPrice: qty > 0 ? Math.round(giaTriDong(item, qty) / qty) : 0,
                productId: item.productId,
                donVi,
            }
            return [...(mon.quantity > 0 ? [mon] : []), ...hu.map(h => ({ ...mon, quantity: h.sl, hu: true, lyDoHu: h.lyDo }))]
        })
        const soHu = [...huDong.values()].flat().reduce((s, h) => s + h.sl, 0)
        const fmt = (n: number) => Math.round(n || 0).toLocaleString('vi-VN')
        const now = new Date()
        let giaVon = 0
        const dongLenXe: DongLenXe[] = []
        const noTheoKV = await noPhieuTheoKV(prisma, existing)

        const ketQua = await prisma.$transaction(async (tx: any) => {
            /* GIÀNH PHIẾU: đổi có điều kiện theo đúng trạng thái / mốc trả / số đã thu lúc đọc. Hai lần trả cùng lúc (bấm
             * hai lần, web + app) hoặc trả + thu nợ + huỷ đan nhau ⇒ chỉ MỘT lượt qua, lượt kia 409 rồi tính lại. */
            const gianh = await tx.transaction.updateMany({
                where: {
                    id: existing.id, status: existing.status,
                    returnedAt: existing.returnedAt ?? null,
                    amountReceived: existing.amountReceived,
                },
                data: { status: trangThaiMoi, returnedAt: now, returnReason: reason },
            })
            if (gianh.count !== 1) throw new XungDotSuaPhieu(`Phiếu ${existing.receiptNumber} vừa được trả hàng / thu nợ / huỷ ở thao tác khác — tải lại rồi làm lại.`)

            const ro = await tx.returnOrder.create({
                data: {
                    code: returnCode,
                    originalInvoice: existing.receiptNumber,
                    transactionId: existing.id,
                    customerName: (existing as any).customerName || 'Khách lẻ',
                    customerPhone: (existing as any).customerPhone || null,
                    reason,
                    items: {
                        create: returnItemsJson.map((i: any) => ({
                            productId: i.productId,
                            productName: i.productName,
                            sku: i.sku,
                            quantity: i.quantity,
                            unitPrice: i.unitPrice,
                            dongId: i.dongId,
                            // Hàng đã về kho (hoặc lên lại xe) ngay lúc trả — trang Trả hàng không mời "Nhập kho lại" nữa.
                            restocked: !i.hu,
                            ...(i.hu ? { disposed: true, condition: DA_VAO_KHO_HU, returnReason: i.lyDoHu } : {}),
                        })),
                    },
                    totalRefund: returnTotal,
                    refundAmount: tienChi,
                    refundMethod,
                    status: 'completed',
                    processedAt: now,
                    refundedAt: tienChi > 0 ? now : null,
                    staffName: user?.name || null,
                    branchId: existing.branchId ?? null,
                    notes: [
                        `Trả hàng từ giao dịch ${existing.receiptNumber}`,
                        truNo > 0 ? `trừ nợ ${fmt(truNo)}đ` : '',
                        tienChi > 0 ? `chi ${hoanBang === 'bank_transfer' ? 'chuyển khoản' : 'tiền mặt'} ${fmt(tienChi)}đ` : '',
                        vatTra > 0 ? `gồm VAT ${fmt(vatTra)}đ` : '',
                        soHu > 0 ? `${soHu} hàng hư vào kho hư hỏng` : '',
                        chuyenXe ? `trên xe (chuyến ${chuyenXe.code})` : '',
                    ].filter(Boolean).join(' — '),
                },
            })

            // Cộng kho theo ĐƠN VỊ GỐC: trả một phần hoàn tỷ lệ baseQuantity × (SL trả / SL bán); bản ghi cũ baseQuantity=0
            // → theo SL. Đường quầy qua adjustSellableStock (Product.stock + kho chính cùng lúc — bất biến kho).
            for (const item of itemsToReturn as any[]) {
                const qty = traDong.get(item.id) || 0
                const heSo = item.baseQuantity > 0 && item.quantity > 0 ? item.baseQuantity / item.quantity : 1
                let slHu = 0
                for (const h of huDong.get(item.id) || []) {
                    // Làm tròn theo số cộng dồn: các lô hư cộng phần nguyên vẹn luôn bằng đúng số khách trả
                    const soLuong = Math.round((slHu + h.sl) * heSo) - Math.round(slHu * heSo)
                    slHu += h.sl
                    if (soLuong <= 0) continue
                    const branchId = existing.branchId || null, userId = req.user!.userId, userName = user?.name || 'Admin'
                    await nhapHangHuKhachTra(tx, khoHu!, { code: returnCode, originalInvoice: existing.receiptNumber }, {
                        productId: item.productId, productName: item.productName, sku: item.sku, soLuong, lyDo: h.lyDo, branchId, userId, userName,
                    })
                    // Thẻ kho ghi số 0: món có về mà tồn bán được không tăng (báo cáo nhập xuất, tồn đầu kỳ đều cộng cột số lượng của thẻ)
                    await tx.inventoryTransaction.create({
                        data: {
                            type: 'return', productId: item.productId, productName: item.productName, productSku: item.sku, quantity: 0,
                            reason: `Khách trả ${soLuong} hàng hư, chuyển kho hư hỏng - ${returnCode} (${existing.receiptNumber})`, note: h.lyDo,
                            referenceId: returnCode, referenceType: 'return_damaged', unitPrice: item.unitPrice || 0, branchId, userId, userName,
                        },
                    })
                }
                const baseRestore = Math.round(qty * heSo) - Math.round(slHu * heSo)
                if (baseRestore <= 0) continue
                const giaVonDv = Number(item.product?.costPrice) || 0
                giaVon += giaVonDv * baseRestore
                if (chuyenXe && !maDichVu.has(String(item.productId))) {
                    // Hàng lên lại XE: cộng kho xe, KHÔNG cộng Product.stock / kho chính (đóng chuyến mới đưa về kho).
                    await updateWarehouseStock(tx, chuyenXe.warehouseId, item.productId, baseRestore)
                    dongLenXe.push({ productId: item.productId, productName: item.productName, sku: item.sku, soLuong: baseRestore })
                } else {
                    await adjustSellableStock(tx, item.productId, existing.branchId ?? null, baseRestore, 'return')
                }
                await tx.inventoryTransaction.create({
                    data: {
                        type: 'return',
                        productId: item.productId,
                        productName: item.productName,
                        productSku: item.sku,
                        quantity: baseRestore,
                        reason: `Trả hàng - ${returnCode} (${existing.receiptNumber})`,
                        note: chuyenXe && !maDichVu.has(String(item.productId))
                            ? `Hàng lên lại xe (chuyến ${chuyenXe.code}) — ${reason}`
                            : reason,
                        referenceId: returnCode,
                        referenceType: 'return',
                        unitPrice: item.unitPrice || 0,
                        costPriceAfter: giaVonDv,
                        branchId: existing.branchId || null,
                        userId: req.user!.userId,
                        userName: user?.name || 'Admin',
                    },
                })
            }

            // Doanh số khách + nợ: trừ nợ theo phần trừ nợ của PHIẾU (noGoDuoc), mỗi lần trừ một dòng DebtEntry.
            if (existing.customerId) {
                const kh = await tx.customer.findUnique({ where: { id: existing.customerId }, select: { debt: true, name: true, phone: true } })
                const capNhat: any = { totalPurchases: { decrement: returnTotal } }
                // Chỉ trừ 1 đơn của khách khi trả TOÀN BỘ — trả một phần đơn vẫn tồn tại
                if (isFullReturn) capNhat.totalOrders = { decrement: 1 }
                const giamNo = await noGoDuoc(tx, existing, truNo, kh?.debt ?? 0, noTheoKV)
                if (giamNo > 0) capNhat.debt = { decrement: giamNo }
                await tx.customer.update({ where: { id: existing.customerId }, data: capNhat })
                if (giamNo > 0) {
                    await tx.debtEntry.create({
                        data: {
                            customerId: existing.customerId,
                            customerName: kh?.name || (existing as any).customerName || 'Khách hàng',
                            phone: kh?.phone || null,
                            type: 'return',
                            amount: giamNo,
                            description: `Trả hàng theo HĐ ${existing.receiptNumber} (${returnCode})`,
                            balance: (kh?.debt ?? 0) - giamNo,
                        },
                    })
                }
            }

            // Chuyến xe trừ số bán + doanh thu (tiền hoàn) — cùng giao dịch: hàng đã lên xe thì chuyến PHẢI biết.
            if (chuyenXe) {
                await truSoBanChuyen(tx, chuyenXe, dongLenXe, returnTotal, {
                    action: 'return',
                    notes: `Trả hàng trên xe: ${existing.receiptNumber} → ${returnCode} (${dongLenXe.reduce((s, d) => s + d.soLuong, 0)} sp lên lại xe, hoàn ${fmt(returnTotal)}đ${truNo > 0 ? `, trừ nợ ${fmt(truNo)}đ` : ''})`,
                    userId: req.user!.userId,
                    userName: req.user?.email || null,
                    metadata: {
                        transactionId: existing.id,
                        receiptNumber: existing.receiptNumber,
                        returnCode,
                        refund: returnTotal,
                        debtReduction: truNo,
                        // Phần tài xế chi TIỀN MẶT cho khách (chuyển khoản do cửa hàng chi, không trừ tiền mặt phải nộp)
                        cashRefund: hoanBang === 'cash' ? tienChi : 0,
                    },
                })
            }

            const t = await tx.transaction.findUnique({
                where: { id: existing.id },
                include: { items: { include: { product: { select: { costPrice: true } } } }, payments: true },
            })
            return { ro, t }
        }, GIAO_DICH)

        /* BÚT TOÁN (sau khi lưu, như huỷ phiếu): 5212/3331 đối ứng 111|112 (chi hết bằng tiền) hoặc 131 (có trừ nợ),
         * 156/632 giá vốn hàng về kho, RETCHI- Nợ 131 / Có 111|112 cho phần chi tiền khi vừa trừ nợ vừa chi. */
        try {
            const soOpts = { branchId: existing.branchId ?? null, userId: req.user!.userId }
            await postReturnJournal(prisma, {
                code: returnCode, customerName: (existing as any).customerName, originalInvoice: existing.receiptNumber,
                totalRefund: returnTotal, refundMethod, costValue: Math.round(giaVon), vatAmount: vatTra,
                branchId: existing.branchId ?? null, createdAt: now,
            }, soOpts)
            if (truNo > 0 && tienChi > 0) {
                await postReturnCashOut(prisma, {
                    code: returnCode, amount: tienChi, method: hoanBang, customerName: (existing as any).customerName,
                    originalInvoice: existing.receiptNumber, createdAt: now, branchId: existing.branchId ?? null,
                }, soOpts)
            }
        } catch (e: any) {
            console.error(`[tra-hang] Ghi sổ HỎNG cho ${returnCode} (${existing.receiptNumber}) — phiếu trả, kho, nợ đã lưu; vào Đối chiếu sổ sách để ghi bù:`, moTaLoi(e))
        }

        cacheDel(`${req.user?.storeSchema || 'default'}:*:transactions:*`).catch(() => { })
        // Số liệu tổng quan/báo cáo đọc từ cache dashboard (TTL 300s). Đơn đổi mà không xoá nó thì 5 phút sau màn hình
        // mới nhúc nhích — bấm Làm mới cũng chịu, vì máy chủ vẫn trả bản cache (25/08/2026).
        cacheDel(`${req.user?.storeSchema || 'default'}:*:dashboard:*`).catch(() => { })
        cacheDel(`${req.user?.storeSchema || 'default'}:dashboard:*`).catch(() => { })

        console.log(`↩️ Transaction ${existing.receiptNumber} returned as ${returnCode} — ${itemsToReturn.length} items`)

        publishEvent(req.user?.storeSchema, 'transaction:returned', {
            id: existing.id,
            receiptNumber: existing.receiptNumber,
            returnCode,
            totalRefund: returnTotal,
        }, branchId).catch(() => { })

        const transaction: any = ketQua.t || { ...existing, status: trangThaiMoi, returnedAt: now, returnReason: reason }
        // Webhook đầu ra: thay đổi hóa đơn (trả hàng)
        emitEntityEvent(prisma, 'invoice.updated', { ...invoicePayload(transaction), changeType: 'return', returnCode, totalRefund: returnTotal }, req.user?.storeSchema).catch(() => { })

        res.json({
            success: true,
            data: {
                ...boGiaVonPhieuBan(transaction),
                createdAt: transaction.createdAt ? new Date(transaction.createdAt).toISOString() : null,
                returnedAt: transaction.returnedAt ? new Date(transaction.returnedAt).toISOString() : null,
                /* `items` = đúng những dòng vừa ghi vào ReturnItem. TRƯỚC 09/11/2026 chỗ này là JSON.parse(returnOrder.items)
                 * — QUAN HỆ chứ không phải cột chuỗi ⇒ 500 SAU KHI đã ghi xong ⇒ thu ngân bấm lại, trả hai lần. */
                returnOrder: {
                    code: ketQua.ro?.code || returnCode,
                    id: ketQua.ro?.id || null,
                    totalRefund: returnTotal,
                    refundAmount: tienChi,
                    items: returnItemsJson,
                    ...tomTat,
                },
            },
        })
    } catch (err) {
        if (err instanceof StockConflictError) {
            res.status(409).json({ success: false, error: err.message })
            return
        }
        console.error('Return transaction error:', err)
        res.status(500).json({ success: false, error: 'Không lưu được phiếu trả — chưa có gì thay đổi, thử lại sau.' })
    }
})

/* PUT /api/transactions/:id/giam-gia — GIẢM GIÁ HÀNG BÁN sau khi đã bán (31/12/2026, lib/giamGiaHangBan): hàng khách vẫn giữ, chỉ bớt tiền.
 * Quyền returns.edit (quản lý, chủ shop): thu ngân không tự bớt tiền phiếu đã bán được. body = { dong: [{ dongId, tien }] | tongGiam, lyDo, hoanTien, xemTruoc }. */
router.put('/:id/giam-gia', authMiddleware, requirePermission('returns.edit'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const phieu: any = await prisma.transaction.findUnique({
            where: { id: String(req.params.id) },
            include: { items: { include: { product: { select: { baseUnit: true, unitConversions: { select: { fromUnit: true, toUnit: true, conversionRate: true } } } } } } },
        })
        if (!phieu || !canAccessBranch(req, phieu.branchId)) return res.status(404).json({ success: false, error: 'Không tìm thấy phiếu bán' })
        const chan = await lyDoChanPhieu(prisma, phieu, 'giam_gia')
        if (chan) return res.status(409).json({ success: false, error: chan, code: 'PHIEU_DONG_BO' })

        const nguoi = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { name: true } }).catch(() => null)
        const kq = await giamGiaHangBan(prisma, phieu, req.body || {}, { userId: req.user!.userId, userName: nguoi?.name || req.user?.email || 'Nhân viên', maChuyen: maChuyenTuHeader(req.headers) })
        if (!kq.phieu) return res.json({ success: true, data: { xemTruoc: true, receiptNumber: phieu.receiptNumber, dong: kq.dong, ...kq.tomTat } })

        const schema = req.user?.storeSchema || 'default'
        for (const khoa of [`${schema}:*:transactions:*`, `${schema}:*:dashboard:*`, `${schema}:dashboard:*`]) cacheDel(khoa).catch(() => { })
        const than = { returnCode: kq.phieu.code, totalRefund: kq.phieu.totalRefund }
        publishEvent(req.user?.storeSchema, 'transaction:returned', { id: phieu.id, receiptNumber: phieu.receiptNumber, ...than }, getBranchId(req)).catch(() => { })
        emitEntityEvent(prisma, 'invoice.updated', { ...invoicePayload(kq.ban), changeType: 'price_reduction', ...than }, req.user?.storeSchema).catch(() => { })
        return res.json({ success: true, data: { ...kq.ban, phieuGiamGia: { id: kq.phieu.id, code: kq.phieu.code, dong: kq.dong, ...kq.tomTat } } })
    } catch (err) {
        if (err instanceof LoiGiamGia) return res.status(err.ma).json({ success: false, error: err.message, ...(err.code ? { code: err.code } : {}) })
        console.error('Giam gia hang ban error:', err)
        return res.status(500).json({ success: false, error: 'Không lưu được phiếu giảm giá — chưa có gì thay đổi, thử lại sau.' })
    }
})

// PUT /api/transactions/:id — Edit transaction notes/customer info
router.put('/:id', authMiddleware, requirePermission('pos.create_order'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const id = String(req.params.id)
        const { notes, customerName, customerPhone } = req.body

        const existing = await prisma.transaction.findUnique({ where: { id } })
        if (!existing) {
            res.status(404).json({ success: false, error: 'Transaction not found' })
            return
        }

        // Chặn thao tác chéo chi nhánh (mirror GET /:id)
        if (!canAccessBranch(req, existing.branchId)) {
            res.status(404).json({ success: false, error: 'Transaction not found' })
            return
        }

        /* ⛔ PHIẾU ĐÃ HUỶ GIỮ NGUYÊN GHI CHÚ (03/12/2026): ghi chú phiếu huỷ mang các dấu MÁY đọc lại —
         *   `[Huỷ HH:mm dd/MM/yyyy — Tên: lý do]` (PUT /:id/void; nguonPhieu.docDauHuy: ai / lúc nào / vì sao),
         *   `[Cập nhật] → <số mới>` (einvoice «Cần điều chỉnh» tìm phiếu thay thế; POST /:id/revise chống chạy hai lần),
         *   `[Đảo do sàn hoàn tiền] …` + dấu chờ hàng về / đã cộng kho (services/daoPhieuDonHoanTien quyết CỘNG KHO theo dấu).
         * Sửa đè là mất dấu ⇒ mất vết huỷ, HĐĐT không tìm ra phiếu thay, đơn sàn hoàn tiền không bao giờ cộng kho lại.
         * Web đã khoá nút «Sửa ghi chú» với phiếu huỷ; chặn ở đây cho app / khoá API / MCP. Ghi chú gửi lên Y HỆT ⇒ bỏ qua. */
        const doiGhiChu = notes !== undefined && String(notes ?? '') !== String(existing.notes ?? '')
        if (doiGhiChu && existing.status === 'voided') {
            res.status(409).json({
                success: false, code: 'PHIEU_HUY_GIU_GHI_CHU',
                error: `Phiếu ${existing.receiptNumber} đã huỷ — ghi chú đang giữ dấu huỷ (ai, lúc nào, lý do) nên không sửa được.`,
            })
            return
        }

        const updateData: any = {}
        if (doiGhiChu) updateData.notes = notes
        if (customerName !== undefined) updateData.customerName = customerName
        if (customerPhone !== undefined) updateData.customerPhone = customerPhone

        const transaction = await prisma.transaction.update({
            where: { id },
            data: updateData,
            include: { 
                items: { include: { product: { select: { costPrice: true } } } }, 
                payments: true 
            },
        })

        cacheDel(`${req.user?.storeSchema || 'default'}:*:transactions:*`).catch(() => { })
        // Số liệu tổng quan/báo cáo đọc từ cache dashboard (TTL 300s). Đơn đổi mà
        // không xoá nó thì 5 phút sau màn hình mới nhúc nhích — bấm Làm mới cũng chịu,
        // vì máy chủ vẫn trả bản cache (25/08/2026: "bấm mà không cập nhật data mới").
        cacheDel(`${req.user?.storeSchema || 'default'}:*:dashboard:*`).catch(() => { })
        cacheDel(`${req.user?.storeSchema || 'default'}:dashboard:*`).catch(() => { })
        console.log(`✏️ Transaction ${existing.receiptNumber} updated — notes/customer`)

        res.json({
            success: true,
            data: {
                ...boGiaVonPhieuBan(transaction),
                createdAt: transaction.createdAt.toISOString(),
                returnedAt: transaction.returnedAt?.toISOString(),
            },
        })
    } catch (err) {
        console.error('Update transaction error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// PUT /api/transactions/:id/lay-hoa-don {layHoaDon: boolean} — bật/tắt tay cột "Lấy HĐ" (18/10/2026)
// Chỉ là DẤU cho người quét đơn (HĐ HUTI xuất bên MISA) — không đụng hoá đơn điện tử Kengi.
router.put('/:id/lay-hoa-don', authMiddleware, requirePermission('pos.create_order'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        if (typeof req.body?.layHoaDon !== 'boolean') { res.status(400).json({ success: false, error: 'layHoaDon phải là true/false' }); return }
        const tx = await prisma.transaction.findUnique({ where: { id }, select: { id: true, branchId: true } })
        if (!tx) { res.status(404).json({ success: false, error: 'Không tìm thấy phiếu' }); return }
        if (!canAccessBranch(req, tx.branchId)) { res.status(403).json({ success: false, error: 'Phiếu thuộc chi nhánh khác' }); return }
        const kq = await prisma.transaction.update({ where: { id }, data: { layHoaDon: req.body.layHoaDon }, select: { id: true, receiptNumber: true, layHoaDon: true } })
        res.json({ success: true, data: kq })
    } catch (e: any) {
        console.error('[transactions] lay-hoa-don:', e?.message || e)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// PUT /api/transactions/:id/vat — Issue or update VAT invoice info
/* Sửa thông tin hoá đơn VAT — PHẢI có quyền như mọi route ghi khác trong file.
 * Bản trước chỉ có authMiddleware: bất kỳ tài khoản đăng nhập nào (tài xế, nhân
 * viên bảo hành...) cũng sửa/xoá được số hoá đơn VAT của MỌI chi nhánh, vì hàm
 * tra phiếu ở dưới cũng không kiểm chi nhánh. */
router.put('/:id/vat', authMiddleware, requirePermission('einvoice.issue', 'tax.edit'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const branchId = getBranchId(req)
        const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id
        const { vatInvoiceNumber, vatStatus } = req.body

        const existing = await prisma.transaction.findUnique({ where: { id } })
        if (!existing) {
            return res.status(404).json({ success: false, error: 'Transaction not found' })
        }
        // Chi nhánh khác thì coi như không tồn tại — cùng nếp với /void, /return
        if (!canAccessBranch(req, existing.branchId)) {
            return res.status(404).json({ success: false, error: 'Transaction not found' })
        }

        const updateData: any = {}
        if (vatStatus === 'issued') {
            // Auto-generate VAT invoice number if not provided
            updateData.vatInvoiceNumber = vatInvoiceNumber || await nextCode(prisma, 'vatInvoiceCodeSeq', 'VAT', 6, '-', 'Transaction', 'vatInvoiceNumber')
            updateData.vatIssuedAt = new Date()
            updateData.vatStatus = 'issued'
        } else if (vatStatus === 'cancelled') {
            updateData.vatStatus = 'cancelled'
        } else {
            updateData.vatStatus = 'none'
            updateData.vatInvoiceNumber = null
            updateData.vatIssuedAt = null
        }

        const transaction = await prisma.transaction.update({ where: { id }, data: updateData })
        cacheDel(`${req.user?.storeSchema || 'default'}:*:transactions:*`).catch(() => { })
        // Số liệu tổng quan/báo cáo đọc từ cache dashboard (TTL 300s). Đơn đổi mà
        // không xoá nó thì 5 phút sau màn hình mới nhúc nhích — bấm Làm mới cũng chịu,
        // vì máy chủ vẫn trả bản cache (25/08/2026: "bấm mà không cập nhật data mới").
        cacheDel(`${req.user?.storeSchema || 'default'}:*:dashboard:*`).catch(() => { })
        cacheDel(`${req.user?.storeSchema || 'default'}:dashboard:*`).catch(() => { })
        console.log(`🧾 Transaction ${existing.receiptNumber} VAT: ${updateData.vatStatus} (${updateData.vatInvoiceNumber || 'N/A'})`)

        res.json({ success: true, data: transaction })
    } catch (err) {
        console.error('PUT /transactions/:id/vat error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// POST /api/transactions/:id/revise — Void old transaction and link warranties to new one
/* 02/12/2026 — đường này còn SỐNG: app Android lập phiếu mới KHÔNG kèm revisionOfId rồi mới gọi đây để huỷ phiếu gốc
 * (POS web thì POST / đã huỷ sẵn, đây chỉ còn việc nối). Bản trước, ở đường cũ: đổi trạng thái bằng update KHÔNG điều
 * kiện + hoàn kho NGOÀI giao dịch ⇒ bấm hai lần / mạng chập gửi lại = hoàn kho hai lần; trả hàng chen giữa lúc soát và
 * lúc huỷ = hoàn kho cả phần đã trả; phiếu KiotViet / MISA / đơn sàn cũng huỷ được (lượt đồng bộ sau lật lại); "phiếu
 * mới" là id bất kỳ (kể cả phiếu chi nhánh khác) vẫn được nối bảo hành sang.
 * Giờ: phiếu mới phải có thật, trong tầm chi nhánh, đúng số phiếu, chưa là bản cập nhật của phiếu khác. Đường cũ chặn
 * phiếu đồng bộ, GIÀNH quyền huỷ có điều kiện (còn hiệu lực + returnedAt null) rồi hoàn kho + trả doanh số khách + xoá
 * nợ còn treo trong CÙNG một giao dịch CSDL — đơn xe cập nhật ngay trên đúng chuyến ⇒ hàng lên lại xe, như nút Huỷ. */
router.post('/:id/revise', authMiddleware, requirePermission('pos.create_order'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const branchId = getBranchId(req)
        const sourceId = String(req.params.id)
        const newTransactionId = req.body?.newTransactionId ? String(req.body.newTransactionId) : ''
        const soMoiGui = String(req.body?.newReceiptNumber || '').trim()

        if (!newTransactionId || !soMoiGui) {
            res.status(400).json({ success: false, error: 'newTransactionId and newReceiptNumber are required' })
            return
        }

        // 1. Find the old transaction
        const existing = await prisma.transaction.findUnique({
            where: { id: sourceId },
            include: {
                items: { include: { product: { select: { costPrice: true } } } }
            },
        })

        if (!existing) {
            res.status(404).json({ success: false, error: 'Source transaction not found' })
            return
        }

        // Chặn thao tác chéo chi nhánh (mirror GET /:id)
        if (!canAccessBranch(req, existing.branchId)) {
            res.status(404).json({ success: false, error: 'Source transaction not found' })
            return
        }

        // 1b. Phiếu MỚI phải có thật — số phiếu lấy từ CSDL, không tin thân yêu cầu
        const phieuMoi: any = await prisma.transaction.findUnique({
            where: { id: newTransactionId },
            select: { id: true, receiptNumber: true, branchId: true, status: true, revisionOfId: true },
        })
        if (!phieuMoi || phieuMoi.id === sourceId || !canAccessBranch(req, phieuMoi.branchId)) {
            res.status(400).json({ success: false, error: `Không tìm thấy phiếu mới để nối với phiếu ${existing.receiptNumber}.` })
            return
        }
        if (phieuMoi.receiptNumber !== soMoiGui) {
            res.status(400).json({ success: false, error: `Số phiếu mới không khớp (${soMoiGui} ≠ ${phieuMoi.receiptNumber}) — không nối.` })
            return
        }
        if (phieuMoi.revisionOfId && phieuMoi.revisionOfId !== sourceId) {
            res.status(409).json({ success: false, error: `Phiếu ${phieuMoi.receiptNumber} đã là bản cập nhật của một phiếu khác — không nối thêm.` })
            return
        }
        const newReceiptNumber: string = phieuMoi.receiptNumber

        /* POST /transactions có revisionOfId đã huỷ phiếu gốc NGAY lúc bán (hoàn kho, trả doanh số khách — 13/08/2026; xoá
         * nợ, đảo bút toán — 10/11/2026) và ghi "[Cập nhật] → <số mới>" vào ghi chú ⇒ lời gọi này (POS web vẫn gọi sau khi
         * bán) chỉ còn việc NỐI: phiếu mới ← gốc, chuyển bảo hành + phiếu trả hàng. Trước đây gặp 'voided' là trả 400 ⇒
         * bảo hành ở lại phiếu đã huỷ. Phiếu huỷ vì lý do khác (nút Huỷ, lần cập nhật khác) thì vẫn 400 như cũ. */
        const daHuyKhiBan = existing.status === 'voided' && String(existing.notes || '').includes(`[Cập nhật] → ${newReceiptNumber}`)
        if (existing.status === 'voided' && !daHuyKhiBan) {
            res.status(400).json({ success: false, error: `Phiếu ${existing.receiptNumber} đã huỷ rồi — không cập nhật được.` })
            return
        }
        if (!daHuyKhiBan) {
            // Đường cũ (phiếu mới lập KHÔNG kèm revisionOfId nên phiếu gốc chưa huỷ): cùng các chốt của nút Huỷ
            const chanSua = await lyDoChanPhieu(prisma, existing as any, 'cap_nhat')
            if (chanSua) {
                res.status(409).json({ success: false, error: chanSua, code: 'PHIEU_DONG_BO' })
                return
            }
            if (existing.status === 'returned') {
                res.status(400).json({ success: false, error: `Phiếu ${existing.receiptNumber} đã trả hàng toàn bộ — không cập nhật được nữa.` })
                return
            }
            const traTruoc = await prisma.returnOrder.findFirst({
                where: { OR: [{ originalInvoice: existing.receiptNumber }, { transactionId: existing.id }], status: { notIn: ['rejected', 'cancelled'] } },
                select: { code: true }, orderBy: { code: 'desc' },
            })
            if (existing.returnedAt || traTruoc) {
                res.status(400).json({ success: false, error: `Phiếu ${existing.receiptNumber} ${cauDaCoPhieuTra(traTruoc?.code, 'cập nhật', 'không cập nhật được nữa.')}` })
                return
            }
        }

        const user = await prisma.user.findUnique({ where: { id: req.user!.userId } })
        const stockEmits: any[] = []

        if (!daHuyKhiBan) {
            // Kho mặc định tạo TRƯỚC, ngoài giao dịch (tạo trong giao dịch mà đụng khoá trùng là hỏng cả giao dịch Postgres)
            const reviseWarehouse = await getOrCreateDefaultWarehouse(prisma as any, existing.branchId || null)
            // Cập nhật NGAY TRÊN XE (đúng chuyến POS đang bán, chuyến còn mở) ⇒ hàng hoá phiếu gốc lên lại xe như nút Huỷ
            const chuyenXe = await chuyenDangMoCuaDon(prisma, existing as any, maChuyenTuHeader(req.headers))
            const maDichVu = chuyenXe ? await maDichVuTrongDon(prisma, existing.items.map(i => i.productId)) : new Set<string>()
            const gocNoTheoKV = await noPhieuTheoKV(prisma, existing)

            await prisma.$transaction(async (tx: any) => {
                // 2. GIÀNH quyền huỷ phiếu gốc — chỉ MỘT lượt đổi được (bấm hai lần / gửi lại / trả hàng chen giữa ⇒ 409)
                const gianh = await tx.transaction.updateMany({
                    where: { id: sourceId, status: { notIn: ['voided', 'returned'] }, returnedAt: null },
                    data: { status: 'voided', notes: ((existing.notes ? existing.notes + '\n' : '') + `[Cập nhật] → ${newReceiptNumber}`).slice(0, 2000) },
                })
                if (gianh.count !== 1) {
                    throw new XungDotSuaPhieu(`Phiếu ${existing.receiptNumber} vừa bị huỷ / trả hàng / cập nhật ở thao tác khác — tải lại danh sách phiếu.`)
                }
                // Số đã thu đọc LẠI sau khi giành: một lần thu nợ xen vào trước đó thì nợ còn treo đã nhỏ hơn
                const sauGianh = await tx.transaction.findUnique({ where: { id: sourceId }, select: { amountReceived: true } })

                // 3. Hoàn kho theo ĐƠN VỊ GỐC đã trừ lúc bán (baseQuantity; bản ghi cũ → quantity), Product.stock + kho
                // mặc định của chi nhánh cùng lúc (bất biến kho)
                const dongLenXe: DongLenXe[] = []
                for (const item of existing.items) {
                    const restoreQty = (item as any).baseQuantity > 0 ? (item as any).baseQuantity : item.quantity
                    if (!item.productId || !(restoreQty > 0)) continue
                    if (chuyenXe && !maDichVu.has(String(item.productId))) {
                        dongLenXe.push({ productId: item.productId, productName: item.productName, sku: item.sku, soLuong: restoreQty })
                        await tx.inventoryTransaction.create({
                            data: {
                                type: 'adjustment', productId: item.productId, productName: item.productName,
                                productSku: item.sku, quantity: restoreQty,
                                reason: `Cập nhật phiếu - ${existing.receiptNumber} → ${newReceiptNumber}`,
                                note: `Hàng lên lại xe (chuyến ${chuyenXe.code}) do cập nhật giao dịch ${existing.receiptNumber}`,
                                referenceId: existing.receiptNumber, referenceType: 'revision',
                                unitPrice: item.unitPrice || 0,
                                branchId: existing.branchId || null,
                                userId: req.user!.userId, userName: user?.name || 'Admin',
                            },
                        })
                        continue
                    }
                    const updatedProduct = await tx.product.update({
                        where: { id: item.productId },
                        data: { stock: { increment: restoreQty } },
                    })
                    if (reviseWarehouse?.id) await updateWarehouseStock(tx, reviseWarehouse.id, item.productId, restoreQty)
                    stockEmits.push({ productId: item.productId, sku: (updatedProduct as any).sku, name: (updatedProduct as any).name, delta: restoreQty, stock: (updatedProduct as any).stock })
                    await tx.inventoryTransaction.create({
                        data: {
                            type: 'adjustment', productId: item.productId, productName: item.productName,
                            productSku: item.sku, quantity: restoreQty,
                            reason: `Cập nhật phiếu - ${existing.receiptNumber} → ${newReceiptNumber}`,
                            note: `Hoàn kho do cập nhật giao dịch ${existing.receiptNumber}`,
                            referenceId: existing.receiptNumber, referenceType: 'revision',
                            unitPrice: item.unitPrice || 0, costPriceAfter: (updatedProduct as any).costPrice,
                            branchId: existing.branchId || null,
                            userId: req.user!.userId, userName: user?.name || 'Admin',
                        },
                    })
                }
                if (chuyenXe) {
                    await traHangLenXe(tx, chuyenXe, dongLenXe, existing.total, {
                        action: 'void',
                        notes: `Cập nhật phiếu trên xe: ${existing.receiptNumber} → ${newReceiptNumber} (phiếu gốc: ${dongLenXe.reduce((s, d) => s + d.soLuong, 0)} sp lên lại xe, ${Math.round(existing.total || 0).toLocaleString('vi-VN')}đ)`,
                        userId: req.user!.userId,
                        userName: req.user?.email || null,
                        metadata: { transactionId: existing.id, receiptNumber: existing.receiptNumber, total: existing.total, capNhatThanh: newReceiptNumber },
                    })
                }

                // 4. Trả doanh số khách của phiếu gốc + xoá nợ còn treo (như nút Huỷ)
                if (existing.customerId) {
                    await tx.customer.updateMany({
                        where: { id: existing.customerId },
                        data: { totalPurchases: { decrement: existing.total }, totalOrders: { decrement: 1 } },
                    })
                    await xoaNoPhieuHuy(tx, { ...existing, amountReceived: sauGianh?.amountReceived ?? existing.amountReceived }, gocNoTheoKV)
                }
            }, GIAO_DICH)
            // (đảo bút toán phiếu gốc: ở cuối hàm, chạy cho cả hai đường — JournalEntry.reference @unique nên đường
            // POST đã đảo rồi thì lần này chỉ đụng khoá trùng, không đảo hai lần)
        }

        // Webhook stock.changed do hoàn kho (post-commit, không chặn)
        for (const s of stockEmits) {
            emitStockChanged(prisma as any, { ...s, branchId: existing.branchId ?? null, reason: 'revise' }, req.user?.storeSchema).catch(() => { })
        }

        // 5. Link the new transaction as revision of the old one
        try {
            await prisma.transaction.update({
                where: { id: phieuMoi.id },
                data: { revisionOfId: sourceId },
            })
        } catch (revLinkErr) {
            console.warn('[Revision] Could not set revisionOfId:', moTaLoi(revLinkErr))
        }

        // 6. Transfer warranties from old transaction to new one
        let warrantyCount = 0
        try {
            const result = await prisma.warranty.updateMany({
                where: { transactionId: sourceId },
                data: { transactionId: phieuMoi.id },
            })
            warrantyCount = result.count
        } catch (wErr) {
            console.warn('[Revision] Warranty transfer failed:', moTaLoi(wErr))
        }

        // 6b. Transfer return orders from old transaction to new one
        let returnOrderCount = 0
        try {
            const result = await prisma.returnOrder.updateMany({
                where: { transactionId: sourceId },
                data: {
                    transactionId: phieuMoi.id,
                    originalInvoice: newReceiptNumber,
                },
            })
            returnOrderCount = result.count
            if (returnOrderCount > 0) {
                console.log(`[Revision] ${returnOrderCount} return order(s) re-linked: ${existing.receiptNumber} → ${newReceiptNumber}`)
            }
        } catch (roErr) {
            console.warn('[Revision] Return order transfer failed (non-critical):', moTaLoi(roErr))
        }

        // 6c. Đơn giao đang gắn phiếu gốc đi theo phiếu mới — trang Giao hàng đọc số hoá đơn, món hàng, trạng thái qua transactionId;
        // để lại thì tài xế cầm đơn của một hoá đơn đã huỷ
        let shippingOrderCount = 0
        try {
            const result = await prisma.shippingOrder.updateMany({
                where: { transactionId: sourceId },
                data: { transactionId: phieuMoi.id },
            })
            shippingOrderCount = result.count
            if (shippingOrderCount) shippingOrderCount -= await traDonGiaoVePhieuGoc(prisma, phieuMoi.id)
        } catch (soErr) {
            console.warn('[Revision] Shipping order transfer failed (non-critical):', moTaLoi(soErr))
        }

        // 7. Audit log
        try {
            await prisma.auditLog.create({
                data: {
                    userId: req.user!.userId,
                    userName: user?.name || 'Admin',
                    action: 'revise',
                    entity: 'Transaction',
                    entityId: sourceId,
                    details: JSON.stringify({
                        oldReceipt: existing.receiptNumber,
                        newReceipt: newReceiptNumber,
                        newTransactionId: phieuMoi.id,
                        warrantiesTransferred: warrantyCount,
                        returnOrdersTransferred: returnOrderCount,
                        shippingOrdersTransferred: shippingOrderCount,
                        duongCu: !daHuyKhiBan,
                    }),
                },
            })
        } catch { }

        cacheDel(`${req.user?.storeSchema || 'default'}:*:transactions:*`).catch(() => { })
        // Số liệu tổng quan/báo cáo đọc từ cache dashboard (TTL 300s). Đơn đổi mà
        // không xoá nó thì 5 phút sau màn hình mới nhúc nhích — bấm Làm mới cũng chịu,
        // vì máy chủ vẫn trả bản cache (25/08/2026: "bấm mà không cập nhật data mới").
        cacheDel(`${req.user?.storeSchema || 'default'}:*:dashboard:*`).catch(() => { })
        cacheDel(`${req.user?.storeSchema || 'default'}:dashboard:*`).catch(() => { })
        console.log(`📝 Transaction ${existing.receiptNumber} revised → ${newReceiptNumber} (${warrantyCount} warranties transferred${daHuyKhiBan ? '' : ', đường cũ: huỷ + hoàn kho tại đây'})`)

        // Đảo bút toán hóa đơn CŨ (#4): revise = hủy đơn cũ + tạo đơn mới. Đơn mới đã
        // post bút toán riêng; đơn cũ phải đảo để GL không cộng dồn 2 lần.
        await reverseJournalEntriesForTransaction(prisma, existing.receiptNumber, { branchId: existing.branchId ?? null, userId: req.user!.userId })
            /* Giữ nguyên thiết kế "post-commit, không chặn" (GL tách khỏi tồn/công nợ), nhưng KHÔNG
             * im lặng: hỏng ở đây nghĩa là sổ vẫn còn doanh thu của một phiếu ĐÃ HUỶ. Ghi ERROR để
             * lên Nhật ký lỗi của trang quản trị mà còn đi sửa (20/08/2026). */
            .catch((e: any) => console.error(`[huy-phieu] Đảo bút toán HỎNG cho ${existing.receiptNumber} — sổ còn doanh thu của phiếu đã huỷ:`, moTaLoi(e)))

        // Publish realtime event
        publishEvent(req.user?.storeSchema, 'transaction:revised', {
            oldId: sourceId,
            oldReceipt: existing.receiptNumber,
            newId: phieuMoi.id,
            newReceipt: newReceiptNumber,
        }, branchId).catch(() => { })

        // Webhook đầu ra: thay đổi hóa đơn (sửa → sinh phiếu mới)
        emitEntityEvent(prisma, 'invoice.updated', {
            id: phieuMoi.id, receiptNumber: newReceiptNumber,
            previousReceiptNumber: existing.receiptNumber, status: 'revised',
            changeType: 'revise', branchId: existing.branchId ?? null,
        }, req.user?.storeSchema).catch(() => { })

        res.json({
            success: true,
            data: {
                oldReceiptNumber: existing.receiptNumber,
                newReceiptNumber,
                newTransactionId: phieuMoi.id,
                warrantiesTransferred: warrantyCount,
            },
        })
    } catch (err) {
        if (err instanceof StockConflictError) {
            res.status(409).json({ success: false, error: err.message })
            return
        }
        console.error('Revise transaction error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

// Chuyến nhận đơn chuyển sang = chuyến ĐANG BÁN (đang chạy / tạm dừng) — CÙNG luật với POS bán trên xe (02/12/2026).
// Trước đây nhận cả chuyến đang chất hàng ⇒ chuyến chưa chạy đã có đơn bán; huỷ chuyến đó là bỏ rơi tiền các đơn ấy.
const TRIP_NHAN_DON = CHUYEN_DANG_BAN

// ─── GET /api/transactions/:id/van-trips ────────────────────────────────────
// Các chuyến đang mở để chọn khi chuyển đơn sang bán lưu động.
router.get('/:id/van-trips', authMiddleware, requirePermission('transactions.convert_van'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const trips = await (prisma as any).salesTrip.findMany({
            where: { status: { in: TRIP_NHAN_DON } },
            select: {
                id: true, code: true, status: true, warehouseId: true,
                salesUserName: true, driverName: true, plannedDate: true, startedAt: true,
                vehicle: { select: { code: true, licensePlate: true } },
            },
            orderBy: { createdAt: 'desc' },
            take: 50,
        })
        res.json({ success: true, data: trips })
    } catch (err) {
        console.error('List van trips error:', err)
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

/**
 * CHUYỂN ĐƠN THƯỜNG → ĐƠN BÁN HÀNG LƯU ĐỘNG
 *
 * Vì sao cần: nhân viên bán trên xe nhưng quên bật chế độ lưu động ở POS, đơn
 * rơi vào channel 'direct'. Khi đó hàng bị trừ SAI CHỖ và chuyến đối soát thiếu.
 *
 * Hai đường đi kho khác hẳn nhau — đây là chỗ dễ làm sai nhất:
 *   Đơn thường : Product.stock -= n  VÀ  kho main -= n
 *   Chất lên xe: Product.stock -= n, kho main -= n, kho xe += n
 *   Đơn lưu động: CHỈ kho xe -= n   (Product.stock giữ nguyên vì đã trừ lúc chất)
 *
 * Nên hàng bán trên xe mà ghi thành đơn thường thì tồn bán được bị trừ HAI LẦN
 * (một lần lúc chất lên xe, một lần lúc bán) còn hàng trên xe thì vẫn nằm đó.
 * Chuyển đơn phải làm đúng ba việc (cho dòng HÀNG HOÁ; dòng DỊCH VỤ để nguyên — không có trên xe):
 *   1. Trả n về tồn bán được (Product.stock + kho main) — gỡ lần trừ thừa
 *   2. Trừ n trên kho xe — nơi hàng thật sự đi ra
 *   3. Cộng vào SalesTripItem.soldQty + tổng chuyến để đối soát khớp
 *
 * Ghi một dòng thẻ kho 'adjustment' SỐ DƯƠNG cho khớp Product.stock vừa tăng.
 * KHÔNG đụng dòng 'sale' cũ: đơn vẫn là một lần bán, chỉ đổi nơi xuất hàng.
 *
 * Một chiều duy nhất (thường → lưu động). Chưa làm chiều ngược lại.
 *
 * 02/12/2026: chỉ đơn BÁN TẠI QUẦY còn hiệu lực, CHƯA có trả hàng (trả rồi thì phần đã trả đã về kho cửa hàng — chuyển
 * cả đơn là trừ kho xe cả phần ấy); phiếu KiotViet / MISA / đơn sàn KHÔNG chuyển (đồng bộ sau lật lại). Bấm hai lần ⇒
 * trước đây cả hai lượt cùng qua ô soát channel ⇒ trừ kho xe + trả tồn bán được HAI LẦN. Giờ giành đơn bằng đổi
 * channel có điều kiện + giành chuyến (còn mở) ngay đầu giao dịch — lượt sau 409, không đụng kho.
 */
router.post('/:id/convert-to-van', authMiddleware, requirePermission('transactions.convert_van'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const txId = String(req.params.id)
        const tripId = String(req.body?.tripId || '').trim()
        if (!tripId) {
            res.status(400).json({ success: false, error: 'Phải chọn chuyến bán hàng lưu động để gắn đơn vào' })
            return
        }

        const transaction = await prisma.transaction.findUnique({
            where: { id: txId },
            include: { items: true, payments: { select: { type: true, amount: true } } },
        })
        if (!transaction) { res.status(404).json({ success: false, error: 'Không tìm thấy đơn hàng' }); return }
        if (!canAccessBranch(req, transaction.branchId)) {
            res.status(403).json({ success: false, error: 'Đơn thuộc chi nhánh khác' }); return
        }
        if ((transaction as any).channel === 'van') {
            res.status(400).json({ success: false, error: 'Đơn này đã là đơn bán hàng lưu động' }); return
        }
        // Phiếu đồng bộ (KiotViet / sổ MISA / đơn sàn) — xem lib/nguonPhieu.ts
        const chanChuyen = await lyDoChanPhieu(prisma, transaction as any, 'chuyen_xe')
        if (chanChuyen) {
            res.status(409).json({ success: false, error: chanChuyen, code: 'PHIEU_DONG_BO' }); return
        }
        // Đơn đã huỷ/đã trả thì kho đã hoàn — chuyển nữa là cộng trừ lung tung
        if (!['completed', 'partial'].includes(String(transaction.status))) {
            res.status(400).json({ success: false, error: `Đơn đang ở trạng thái "${transaction.status}", không chuyển được` }); return
        }
        const traTruocChuyen = await prisma.returnOrder.findFirst({
            where: { OR: [{ originalInvoice: transaction.receiptNumber }, { transactionId: transaction.id }], status: { notIn: ['rejected', 'cancelled'] } },
            select: { code: true }, orderBy: { code: 'desc' },
        })
        if (transaction.returnedAt || traTruocChuyen) {
            res.status(400).json({
                success: false,
                error: `Đơn ${transaction.receiptNumber} ${cauDaCoPhieuTra(traTruocChuyen?.code, 'chuyển sang chuyến', 'phần đã trả đã về kho cửa hàng, không chuyển sang chuyến được nữa.')}`,
            })
            return
        }
        if (!transaction.items.length) {
            res.status(400).json({ success: false, error: 'Đơn không có dòng hàng nào' }); return
        }

        const trip = await (prisma as any).salesTrip.findUnique({ where: { id: tripId } })
        if (!trip) { res.status(404).json({ success: false, error: 'Không tìm thấy chuyến' }); return }
        if (!TRIP_NHAN_DON.includes(String(trip.status))) {
            res.status(400).json({
                success: false,
                error: `Chuyến ${trip.code} ${nhanTrangThaiChuyen(trip.status)} — chỉ chuyển đơn được vào chuyến đang chạy hoặc tạm dừng${['loading', 'planned', 'loaded'].includes(String(trip.status)) ? ' (bấm «Bắt đầu chuyến» trước)' : ''}.`,
            })
            return
        }
        if (!trip.warehouseId) {
            res.status(400).json({ success: false, error: `Chuyến ${trip.code} chưa gắn kho xe — không trừ được hàng trên xe.` })
            return
        }

        const user = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { name: true } })
        // Bản ghi cũ chưa có baseQuantity thì lùi về quantity (xem ghi chú ở model)
        const soLuong = (it: any) => Math.round(Number(it.baseQuantity) || Number(it.quantity) || 0)

        /* DỊCH VỤ không chất lên xe (14/11/2026). Đơn thường đã trừ dòng dịch vụ đúng đường quầy (Product.stock + kho
         * chính) — y như một đơn xe có dịch vụ — nên để NGUYÊN: không trừ kho xe (trước đây 409 "chỉ còn 0 trên xe"),
         * không hoàn tồn bán được, không ghi thẻ 'adjustment', không vào SalesTripItem. Huỷ đơn sau này cộng lại đúng
         * chỗ đã trừ. TransactionItem không mang productType ⇒ tra Product theo id. */
        const maSp = [...new Set(transaction.items.map((it: any) => String(it.productId || '')).filter(Boolean))]
        const loaiSp = maSp.length > 0
            ? await prisma.product.findMany({ where: { id: { in: maSp } }, select: { id: true, productType: true } })
            : []
        const maDichVu = new Set(loaiSp.filter((p: any) => laDichVu(p)).map((p: any) => String(p.id)))
        const hangHoa = (transaction.items as any[]).filter(it => !maDichVu.has(String(it.productId)))
        const dongDichVu = (transaction.items as any[]).filter(it => maDichVu.has(String(it.productId)))
        // totalSold của chuyến: chỉ ĐƠN VỊ HÀNG HOÁ — cùng quy ước với POST / (đơn bán trên xe)
        const tongSoLuong = hangHoa.reduce((s: number, it: any) => s + soLuong(it), 0)

        const ketQua = await prisma.$transaction(async (tx: any) => {
            // GIÀNH đơn: chỉ MỘT lượt đổi được channel (bấm hai lần / hai máy ⇒ lượt sau 409, không đụng kho)
            const gianhDon = await tx.transaction.updateMany({
                where: { id: txId, channel: { not: 'van' }, status: { in: ['completed', 'partial'] }, returnedAt: null },
                data: { channel: 'van' },
            })
            if (gianhDon.count !== 1) {
                throw new XungDotSuaPhieu(`Đơn ${transaction.receiptNumber} vừa được chuyển / huỷ / trả hàng ở thao tác khác — tải lại danh sách.`)
            }
            // GIÀNH chuyến: chuyến phải còn mở lúc ghi (không chỉ lúc soát) — cộng số bán / doanh thu luôn ở đây
            const gianhChuyen = await tx.salesTrip.updateMany({
                where: { id: tripId, status: { in: TRIP_NHAN_DON } },
                data: {
                    totalSold: { increment: tongSoLuong },
                    totalRevenue: { increment: transaction.total || 0 },
                },
            })
            if (gianhChuyen.count !== 1) {
                throw new XungDotSuaPhieu(`Chuyến ${trip.code} vừa được đóng / huỷ ở thao tác khác — chọn chuyến khác.`)
            }

            for (const item of hangHoa) {
                const qty = soLuong(item)
                if (qty <= 0) continue

                // 2) Trừ kho xe TRƯỚC — thiếu hàng là hỏng cả lệnh, không đụng gì thêm
                const dec = await tx.warehouseStock.updateMany({
                    where: { warehouseId: trip.warehouseId, productId: item.productId, quantity: { gte: qty } },
                    data: { quantity: { decrement: qty } },
                })
                if (dec.count === 0) {
                    const row = await tx.warehouseStock.findUnique({
                        where: { warehouseId_productId: { warehouseId: trip.warehouseId, productId: item.productId } },
                        select: { quantity: true },
                    })
                    throw new Error(
                        `"${item.productName}" chỉ còn ${row?.quantity ?? 0} trên xe (cần ${qty}). ` +
                        `Chất thêm hàng lên chuyến ${trip.code} rồi chuyển lại.`,
                    )
                }

                // 1) Trả về tồn bán được — gỡ lần trừ thừa của đơn thường
                await adjustSellableStock(tx, item.productId, transaction.branchId, qty,
                    `Chuyển đơn ${transaction.receiptNumber} sang bán lưu động`)

                // Thẻ kho: SỐ CÓ DẤU + 'adjustment' theo đúng từ vựng của app
                await tx.inventoryTransaction.create({
                    data: {
                        type: 'adjustment',
                        productId: item.productId,
                        productName: item.productName,
                        productSku: item.sku || '',
                        quantity: qty,
                        reason: `Chuyển ${transaction.receiptNumber} sang bán lưu động (chuyến ${trip.code}) — hàng xuất từ kho xe`,
                        referenceId: transaction.receiptNumber,
                        referenceType: 'convert_van',
                        branchId: transaction.branchId,
                        userId: req.user!.userId,
                        userName: user?.name || 'Admin',
                    },
                })

                // 3) Đối soát chuyến
                await tx.salesTripItem.upsert({
                    where: { tripId_productId: { tripId, productId: item.productId } },
                    update: { soldQty: { increment: qty } },
                    create: {
                        tripId, productId: item.productId,
                        productName: item.productName,
                        productSku: item.sku || null,
                        loadedQty: 0, soldQty: qty,
                        unitPrice: item.unitPrice || 0,
                    },
                })
            }

            await tx.salesTripLog.create({
                data: {
                    tripId, action: 'sale',
                    notes: `Chuyển đơn ${transaction.receiptNumber} sang chuyến (${tongSoLuong} sp${dongDichVu.length ? ` + ${dongDichVu.length} dịch vụ` : ''}, ${Math.round(transaction.total || 0).toLocaleString('vi-VN')}đ)`,
                    userId: req.user!.userId,
                    userName: user?.name || 'Admin',
                    metadata: JSON.stringify({
                        transactionId: txId,
                        receiptNumber: transaction.receiptNumber,
                        total: transaction.total,
                        // Đơn bán trên xe mà quên bật chế độ lưu động: tài xế VẪN cầm tiền mặt của đơn (02/12/2026)
                        tienMat: tienMatCuaThanhToan((transaction as any).payments, transaction.total, transaction as any),
                        chuyenSang: true,
                        items: hangHoa.map((i: any) => ({ sku: i.sku, qty: soLuong(i) })),
                        ...(dongDichVu.length ? { dichVu: dongDichVu.map((i: any) => ({ sku: i.sku, qty: soLuong(i) })) } : {}),
                    }),
                },
            })

            return tx.transaction.findUnique({
                where: { id: txId },
                include: { items: true },
            })
        })

        await prisma.auditLog.create({
            data: {
                userId: req.user!.userId,
                userName: user?.name || 'Admin',
                action: 'convert_to_van',
                entity: 'transaction',
                entityId: txId,
                details: `Chuyển đơn ${transaction.receiptNumber} sang bán lưu động — chuyến ${trip.code}`,
            },
        }).catch(() => { /* nhật ký hỏng không được giết nghiệp vụ */ })

        cacheDel(`${req.user?.storeSchema || 'default'}:*:transactions:*`).catch(() => { })
        // Số liệu tổng quan/báo cáo đọc từ cache dashboard (TTL 300s). Đơn đổi mà
        // không xoá nó thì 5 phút sau màn hình mới nhúc nhích — bấm Làm mới cũng chịu,
        // vì máy chủ vẫn trả bản cache (25/08/2026: "bấm mà không cập nhật data mới").
        cacheDel(`${req.user?.storeSchema || 'default'}:*:dashboard:*`).catch(() => { })
        cacheDel(`${req.user?.storeSchema || 'default'}:dashboard:*`).catch(() => { })

        res.json({
            success: true,
            data: ketQua,
            message: `Đã chuyển ${transaction.receiptNumber} sang chuyến ${trip.code}`,
        })
    } catch (err: any) {
        if (err instanceof StockConflictError) {
            res.status(409).json({ success: false, error: err.message })
            return
        }
        console.error('Convert to van sale error:', err)
        // Lỗi nghiệp vụ (thiếu hàng trên xe) phải đọc được, không nuốt thành 500 câm
        const msg = String(err?.message || '')
        if (/trên xe|chuyến/i.test(msg)) {
            res.status(409).json({ success: false, error: msg.slice(0, 300) })
            return
        }
        res.status(500).json({ success: false, error: 'Internal server error' })
    }
})

export default router
