import { Router, Request, Response } from 'express'
import { errorDetail } from '../lib/errorResponse'
import { moTaLoi } from '../lib/gomLoi'
import { authMiddleware, getBranchFilter, AuthRequest, getBranchId, canAccessBranch } from '../middleware/auth'
/* QUYỀN (10/12/2026, soát vận hành A1): trước đây mọi tuyến phiếu nhập chỉ cần đăng nhập ⇒ thu ngân / tài xế tạo, nhập
 * kho, huỷ, xoá phiếu, trả tiền NCC. Nay theo danh mục Cài đặt › Phân quyền «Nhập hàng»: tạo = import.create, nhập kho =
 * import.confirm|edit, huỷ = import.cancel, xoá = import.delete, trả hàng NCC / hoá đơn VAT = import.edit; TRẢ TIỀN NCC (từng
 * phiếu, theo nhóm) = import.edit hoặc cashflow.create_expense (lập phiếu chi). Đọc: import.view, hoặc inventory.view (tab
 * Phiếu nhập ở Kho), payment_due.view (Lịch thanh toán NCC); danh sách còn cho suppliers.view (app Android mở chi tiết NCC). */
import { requirePermission } from '../middleware/permissionMiddleware'
import { calculateCostPrice, getCostPriceMethod } from '../lib/costPrice'
import { nextCode } from '../lib/codeGenerator'
import { adjustSellableStock } from '../lib/warehouseHelper'
import { emitEntityEvent, webhooksActive } from '../lib/webhookDispatch'
import { postImportReceiptJournal, postExpenseJournal, refsOfImport, reverseJournalRefs } from '../lib/autoJournalPurchase'
import { tinhHanTraTheoQuyTac, quyTacTuSupplier, nhanQuyTac, mucHanTra } from '../lib/dieuKhoanThanhToan'
import { congNoHienThi, conLaiPhieu, docNoThatTheoPhieu, keHoachGachNo, neoNoTheoTongNcc, type PhieuNeo } from '../lib/congNoNcc'
import { quyDoiDongMaGop, ghiChuQuyDoi, LoiQuyDoiMaGop, type DaQuyDoi } from '../lib/quyDoiMaGop'
import { ngayVN, mocNgayLoc, ngayButToan } from '../lib/vnTime'
import { cacheDel } from '../lib/cache'

/* ─── PHỤ TRỢ CHUNG CHO TẠO / XÁC NHẬN / HUỶ / XOÁ PHIẾU (03/12/2026) ─────────────────────────── */

/** Danh sách NCC (GET /suppliers) đệm 300 giây và tính sẵn CÔNG NỢ từ phiếu nhập — phiếu đổi mà không dọn
 *  đệm thì cột «Còn nợ» trễ tới 5 phút (trả xong vẫn thấy nợ, bấm trả lần nữa). Cùng khoá với suppliers.ts. */
const donDemNcc = (req: AuthRequest) => {
    cacheDel(`${req.user?.storeSchema || 'default'}:suppliers:*`).catch(() => { })
}

/** Thành tiền một dòng. Ưu tiên `total` client gửi (= cột «Thành tiền» trên hoá đơn, đã làm tròn chuẩn).
 *  total = 0 CHỈ được tin khi dòng có chiết khấu ≥ giá gốc (hàng tặng / giảm 100%) — bản cũ coi mọi số 0 là
 *  «không gửi» rồi lấy SL × đơn giá: dòng tặng kèm thành nợ NCC và giá vốn ma. Các client cũ gửi total 0 vì
 *  chưa tính (không kèm chiết khấu) vẫn lùi về SL × đơn giá như trước. */
export function thanhTienDong(item: any): number {
    const goc = (Number(item?.quantity) || 0) * (Number(item?.costPrice) || 0)
    const t = Number(item?.total)
    if (item?.total !== undefined && item?.total !== null && item?.total !== '' && Number.isFinite(t)) {
        if (t > 0) return t
        if (t === 0 && Number(item?.discount) > 0 && Number(item.discount) >= goc - 0.5) return 0
    }
    return goc
}

/** Dòng ĐÃ LƯU trong phiếu: cột total là thành tiền tính lúc lập (đã trừ chiết khấu dòng) ⇒ tin nó, kể cả 0. */
const thanhTienDaLuu = (it: any): number => {
    const t = Number(it?.total)
    return it?.total !== null && it?.total !== undefined && Number.isFinite(t) && t >= 0 ? t : (Number(it?.quantity) || 0) * (Number(it?.costPrice) || 0)
}

/** Hạn trả gõ tay 'YYYY-MM-DD' = NGÀY VN ⇒ lưu 00:00 giờ VN, cùng cách với hạn suy từ điều khoản NCC.
 *  Bản cũ new Date('2026-12-05') = 07:00 sáng VN: so ngày lệch một ngày trong 7 giờ đầu. */
export function hanTraGoTay(v: unknown): Date | null {
    if (v === undefined || v === null || v === '') return null
    const d = typeof v === 'string' ? mocNgayLoc(v.trim(), 'dau') : new Date(v as any)
    return isNaN(d.getTime()) ? null : d
}

/**
 * TIỀN TRẢ NCC SAU KHI LẬP PHIẾU — bằng nút «Trả tiền NCC» (PUT /:id/pay, phiếu chi «… phiếu nhập <mã>») hoặc lệnh
 * trả gộp (POST /tra-nhom, nhật ký pay_supplier_batch ghi danh sách mã). Khoản đó đã RA KHỎI QUỸ thật: huỷ/xoá phiếu
 * mà để nguyên phiếu chi thì tiền đã trả không còn gắn với phiếu nào — công nợ NCC tụt, sổ quỹ vẫn ghi chi.
 * Phần trả NGAY lúc lập phiếu (bút toán IMPPAY-) đi cùng phiếu và được đảo cùng phiếu, không tính ở đây.
 * Đọc hỏng thì NÉM — không đọc được ≠ chưa trả, và đây là cổng trước một thao tác phá huỷ.
 */
async function demLanTraSauKhiLap(prisma: any, r: { id: string; code: string }): Promise<number> {
    const chi: number = await prisma.expense.count({
        where: {
            category: 'supplier_payment',
            description: { endsWith: `phiếu nhập ${r.code}` },
            status: { not: 'cancelled' },   // cột bắt buộc, mặc định 'active'
        },
    })
    const nhatKy: number = await prisma.auditLog.count({
        where: {
            entity: 'ImportReceipt',
            OR: [
                { action: 'pay_supplier', entityId: r.id },
                { action: 'pay_supplier_batch', details: { contains: `"code":${JSON.stringify(r.code)}` } },
            ],
        },
    })
    return chi + nhatKy
}

/**
 * ĐẢO MỘT PHIẾU ĐÃ NHẬP KHO — dùng chung cho «Huỷ phiếu» (giữ phiếu ở trạng thái 'cancelled' để còn đối chiếu)
 * và «Xoá phiếu» (xoá hẳn). Ba lỗi cũ của đường xoá (03/12/2026):
 *  · trừ tồn KẸP Ở 0: mã đang âm 557 mà xoá phiếu 10 cái thì tồn về 0 — tức là CỘNG 557 cái không có thật;
 *  · không đảo bút toán IMP-/IMPVAT-/IMPPAY-: kho trên sổ vẫn còn hàng, 331 vẫn còn nợ;
 *  · chỉ đảo phiếu 'completed'.
 * Tồn trừ đúng số đã nhập (không kẹp — âm thì âm, đó là con số thật), mọi dòng trong MỘT transaction
 * (pool prod 1 kết nối ⇒ trong khối chỉ dùng tx). Bút toán đảo SAU khi commit — reverseJournalRefs tự nuốt lỗi,
 * chạy trong transaction mà một lệnh hỏng thì cả khối hỏng theo; nên đảo xong ĐẾM LẠI, thiếu thì trả canhBaoSo.
 */
async function daoPhieuDaNhapKho(
    prisma: any,
    receipt: any,
    cach: 'huy' | 'xoa',
    nguoi: { userId: string | null; userName: string },
): Promise<{ canhBaoSo: string | null; soButToanDao: number }> {
    const method = await getCostPriceMethod(prisma as any)
    await prisma.$transaction(async (tx: any) => {
        // Giành phiếu: trạng thái phải còn y như lúc đọc — hai người bấm cùng lúc thì một người nhận 409
        const gianh = await tx.importReceipt.updateMany({
            where: { id: receipt.id, status: receipt.status },
            data: { status: 'cancelled' },
        })
        if (gianh.count === 0) throw new Error('PHIEU_DA_DOI')
        for (const item of receipt.items || []) {
            const soDao = (Number(item.quantity) || 0) - (Number(item.returnedQuantity) || 0)
            if (!item.productId || soDao === 0) continue
            const sp = await tx.product.findUnique({ where: { id: item.productId }, select: { stock: true, costPrice: true } })
            if (!sp) continue   // mã đã xoá khỏi danh mục — không còn gì để trừ
            await adjustSellableStock(tx, item.productId, receipt.branchId ?? null, -soDao, 'import_cancel')
            /* Giá vốn bình quân: rút phần phiếu này ra khỏi bình quân — CHỈ khi trước và sau đều còn tồn dương.
             * Tồn âm/0 thì bình quân không có nghĩa; ra số ≤ 0 thì giữ giá cũ (bản cũ kẹp về 0 ⇒ giá vốn 0đ). */
            const tonSau = (Number(sp.stock) || 0) - soDao
            if (method === 'average' && (Number(sp.stock) || 0) > 0 && tonSau > 0) {
                const giaTri = (Number(sp.costPrice) || 0) * Number(sp.stock) - (Number(item.costPrice) || 0) * soDao
                const moi = Math.round(giaTri / tonSau)
                if (Number.isFinite(moi) && moi > 0 && moi !== sp.costPrice) {
                    await tx.product.update({ where: { id: item.productId }, data: { costPrice: moi } })
                }
            }
        }
        // Thẻ kho: bỏ các dòng nhập của phiếu — như thể chưa từng nhập (tồn đã trừ khớp ở trên)
        await tx.inventoryTransaction.deleteMany({ where: { referenceId: receipt.code, referenceType: 'import_receipt' } })
        if (cach === 'xoa') await tx.importReceipt.delete({ where: { id: receipt.id } })   // cascade xoá dòng
    }, { timeout: 60000, maxWait: 15000 })

    // Bút toán: đảo sau commit, rồi ĐẾM LẠI xem ref nào còn thiếu bút toán đảo
    const refs = refsOfImport(receipt.code)
    const soButToanDao = await reverseJournalRefs(prisma, refs, { branchId: receipt.branchId ?? null, userId: nguoi.userId })
    let canhBaoSo: string | null = null
    try {
        const coSo: Array<{ reference: string | null }> = await prisma.journalEntry.findMany({
            where: { reference: { in: [...refs, ...refs.map(x => `VOID-${x}`)] } }, select: { reference: true },
        })
        const co = new Set(coSo.map(e => String(e.reference || '')))
        const thieu = refs.filter(x => co.has(x) && !co.has(`VOID-${x}`))
        if (thieu.length) canhBaoSo = `Đã ${cach === 'huy' ? 'huỷ' : 'xoá'} phiếu và trừ lại tồn kho, nhưng CHƯA đảo được ${thieu.length} bút toán (${thieu.join(', ')}). Vào Kế toán → Đối chiếu sổ sách để ghi bù.`
    } catch (e: any) {
        canhBaoSo = `Đã ${cach === 'huy' ? 'huỷ' : 'xoá'} phiếu và trừ lại tồn kho, nhưng không kiểm lại được sổ kế toán (${moTaLoi(e)}). Vào Kế toán → Đối chiếu sổ sách để soát.`
    }
    if (canhBaoSo) console.error(`[phieu-nhap] ${receipt.code}: ${canhBaoSo}`)
    try {
        await prisma.auditLog.create({
            data: {
                userId: nguoi.userId, userName: nguoi.userName,
                action: cach === 'huy' ? 'cancel_import_receipt' : 'delete_import_receipt', entity: 'ImportReceipt', entityId: receipt.id,
                details: JSON.stringify({ code: receipt.code, trangThaiCu: receipt.status, soDong: (receipt.items || []).length, tongTien: receipt.totalCost, soButToanDao }),
            },
        })
    } catch { /* nhật ký hỏng không được chặn việc đã làm xong */ }
    return { canhBaoSo, soButToanDao }
}

/**
 * NHẬP KHO CÁC DÒNG MỘT PHIẾU — cộng tồn (Product.stock + kho main + webhook, qua adjustSellableStock), giá vốn
 * mới, dòng thẻ kho. CHẠY TRONG TRANSACTION: truyền tx, mọi thứ đọc từ prisma ngoài (phương pháp giá vốn, quy đổi
 * mã gộp, người dùng) phải đọc xong TRƯỚC (pool prod 1 kết nối). Một hàm cho ba đường: tạo phiếu nhập kho ngay,
 * xác nhận nháp, nhận hàng từ đơn đặt hàng NCC — ba bản chép tay trước đây lệch nhau dần (03/12/2026).
 */
export async function nhapKhoCacDong(tx: any, p: {
    code: string; branchId: string | null
    supplierId: string | null; supplierName: string | null
    dongs: any[]
    /** giá vốn / đơn vị của dòng đã phân bổ chi phí cấp phiếu (landed cost) */
    giaVonDong: (it: any) => number
    method: any
    userId: string | null; userName: string
    daDoi?: DaQuyDoi[]
}): Promise<void> {
    for (const item of p.dongs) {
        // Đọc tồn/giá TRƯỚC khi cộng để tính giá vốn mới
        const truoc = await tx.product.findUnique({ where: { id: item.productId }, select: { stock: true, costPrice: true } })
        const currentStock = truoc?.stock ?? 0
        const currentCostPrice = truoc?.costPrice ?? 0
        const newCostPrice = calculateCostPrice(p.method, {
            productId: item.productId,
            currentStock,
            currentCostPrice,
            transactionQty: item.quantity,
            transactionUnitPrice: p.giaVonDong(item),
        })
        await adjustSellableStock(tx, item.productId, p.branchId, item.quantity, 'import')
        if (newCostPrice !== currentCostPrice) {
            await tx.product.update({ where: { id: item.productId }, data: { costPrice: newCostPrice } })
        }
        await tx.inventoryTransaction.create({
            data: {
                type: 'import',
                productId: item.productId,
                productName: item.productName,
                productSku: item.productSku,
                quantity: item.quantity,
                reason: `Nhập kho theo phiếu ${p.code}${ghiChuQuyDoi(p.daDoi || [], item.productSku)}`,
                referenceId: p.code,
                referenceType: 'import_receipt',
                unitPrice: item.costPrice || 0,
                costPriceAfter: newCostPrice,
                supplierId: p.supplierId,
                supplierName: p.supplierName,
                branchId: p.branchId,
                userId: p.userId,
                userName: p.userName,
            },
        })
    }
}

/**
 * GHI SỔ PHIẾU VỪA NHẬP KHO rồi ĐẾM LẠI. postImportReceiptJournal chỉ ném khi kỳ đã khoá sổ; lỗi ghi bút toán
 * khác nó nuốt (ghi log, trả false) ⇒ không đếm lại thì «kho có hàng, sổ không có» vẫn im lặng.
 * Trả null = sổ đã có; ngược lại là câu cảnh báo để trả về cho người bấm.
 */
export async function ghiSoPhieuNhap(prisma: any, r: any, opts: { branchId: string | null; userId: string | null; vatKhauTru: boolean }): Promise<string | null> {
    let canh: string | null = null
    try {
        await postImportReceiptJournal(prisma, r, opts)
        if ((Number(r.totalCost) || 0) > 0) {
            const n: number = await prisma.journalEntry.count({ where: { reference: `IMP-${r.code}` } })
            if (!n) canh = 'Đã nhập kho nhưng CHƯA ghi được sổ kế toán (bút toán nhập hàng không lưu được). Vào Kế toán → Đối chiếu sổ sách để ghi bù.'
        }
    } catch (e: any) {
        canh = `Đã nhập kho nhưng CHƯA ghi được sổ kế toán (${moTaLoi(e)}). Vào Kế toán → Đối chiếu sổ sách để ghi bù.`
    }
    if (canh) console.error(`[phieu-nhap] ${r?.code}: ${canh}`)
    return canh
}

/** Các cổng trước khi đảo phiếu đã nhập kho. Trả null = cho qua; ngược lại {status, error} để trả thẳng. */
async function chanDaoPhieu(prisma: any, receipt: any, viec: 'huỷ' | 'xoá'): Promise<{ status: number; error: string } | null> {
    if (receipt.status === 'processing') {
        return { status: 409, error: 'Phiếu đang được xác nhận nhập kho — đợi vài giây, tải lại trang rồi thử lại.' }
    }
    const daTraHang = (receipt.items || []).some((i: any) => (Number(i.returnedQuantity) || 0) > 0)
    if (receipt.status === 'partial_return' || receipt.status === 'returned' || daTraHang) {
        return { status: 409, error: `Phiếu đã có hàng trả lại NCC — xoá các lần trả trong «Lịch sử trả hàng» của phiếu trước, rồi mới ${viec} phiếu.` }
    }
    let soLanTra = 0
    try {
        soLanTra = await demLanTraSauKhiLap(prisma, receipt)
    } catch (e: any) {
        console.error(`[phieu-nhap] không đọc được lịch sử trả NCC của ${receipt.code}:`, moTaLoi(e))
        return { status: 500, error: `Không kiểm được lịch sử trả tiền NCC của phiếu — chưa ${viec} gì cả, thử lại sau.` }
    }
    if (soLanTra > 0) {
        return {
            status: 409,
            error: `Phiếu đã được ghi trả tiền NCC sau khi lập (sổ quỹ có phiếu chi). Tiền đó đã chi thật nên không ${viec} phiếu được — `
                + 'nhập sai số lượng thì dùng «Trả hàng NCC» cho phần sai; NCC hoàn tiền thì ghi phiếu thu.',
        }
    }
    return null
}

/**
 * MỘT SỐ HOÁ ĐƠN CHỈ ĐƯỢC DÙNG MỘT LẦN CHO MỘT NHÀ CUNG CẤP.
 *
 * Nhập trùng số hoá đơn đầu vào là nhân đôi thuế GTGT được khấu trừ và nhân đôi
 * chi phí được trừ — đúng thứ cơ quan thuế đối chiếu ra ngay, vì bên bán chỉ
 * phát hành một tờ. Hậu quả là truy thu cộng phạt kê khai sai, chứ không phải
 * một lỗi nhập liệu vặt.
 *
 * Trùng số ở HAI nhà cung cấp KHÁC NHAU thì bình thường: mỗi bên có dải số
 * riêng, tờ 0000123 của bên A không liên quan gì tờ 0000123 của bên B. Chặn cả
 * trường hợp đó là bắt người dùng sửa một thứ không sai.
 *
 * So sánh sau khi chuẩn hoá: bỏ khoảng trắng và không phân biệt hoa thường —
 * "HD 001" và "hd001" là cùng một tờ, chặn được thì mới có tác dụng thật.
 */
export async function timPhieuTrungSoHoaDon(
    prisma: any,
    args: { vatInvoiceNo?: string | null; supplierId?: string | null; supplierName?: string | null; boQuaId?: string },
): Promise<{ code: string; createdAt: any; supplierName?: string | null; cungNcc: boolean } | null> {
    const so = String(args.vatInvoiceNo || '').replace(/\s+/g, '').toLowerCase()
    if (!so) return null

    /* Lọc theo nhà cung cấp ở tầng DB, còn so số hoá đơn thì làm ở Node: Prisma
     * không có hàm bỏ khoảng trắng, mà so thô sẽ lọt "HD 001" vs "HD001". */
    const dieuKien: any = args.supplierId
        ? { supplierId: args.supplierId }
        : args.supplierName
            ? { supplierName: args.supplierName }
            : null

    /* CHƯA CHỌN NHÀ CUNG CẤP thì vẫn phải soát (03/09/2026 — chủ shop: "trùng
     * hoá đơn không cho nhập vào"). Bản cũ trả null ở đây, nên chỉ cần bỏ trống
     * ô NCC là cùng một tờ hoá đơn vào sổ được vô số lần: tồn kho thừa, giá vốn
     * lệch, thuế GTGT khấu trừ khai trùng. Soát toàn bộ rồi báo rõ phiếu cũ
     * thuộc NCC nào — nếu thật sự là hai nhà cung cấp khác nhau trùng số thì
     * chọn NCC vào phiếu là phân biệt được ngay. */
    const ds = await prisma.importReceipt.findMany({
        where: {
            ...(dieuKien || {}),
            status: { not: 'cancelled' },
            vatInvoiceNo: { not: null },
            ...(args.boQuaId ? { id: { not: args.boQuaId } } : {}),
        },
        select: { id: true, code: true, vatInvoiceNo: true, supplierId: true, supplierName: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: dieuKien ? 500 : 2000,
    }).catch(() => [])

    const trung = ds.find((r: any) => String(r.vatInvoiceNo || '').replace(/\s+/g, '').toLowerCase() === so)
    if (!trung) return null
    return {
        code: trung.code,
        createdAt: trung.createdAt,
        supplierName: trung.supplierName ?? null,
        cungNcc: Boolean(dieuKien),
    }
}


// Payload phiếu nhập cho webhook (kèm thông tin NCC + chi tiết mặt hàng)
const importPayload = (r: any) => ({
    id: r?.id, code: r?.code,
    supplierId: r?.supplierId ?? null,
    supplierName: r?.supplierName ?? null,
    totalCost: r?.totalCost, totalItems: r?.totalItems,
    status: r?.status, paymentStatus: r?.paymentStatus, paidAmount: r?.paidAmount ?? null,
    dueDate: r?.dueDate ?? null, paymentTerm: r?.paymentTerm ?? null,
    branchId: r?.branchId ?? null, createdAt: r?.createdAt,
    items: Array.isArray(r?.items) ? r.items.map((it: any) => ({
        productId: it.productId, productName: it.productName, sku: it.productSku ?? null,
        quantity: it.quantity, costPrice: it.costPrice, lineTotal: it.total,
    })) : undefined,
})

const router = Router()

/**
 * GET /api/import-receipts/duplicates?months=12
 *
 * Những phiếu nhập ĐÃ trùng số hoá đơn cùng một nhà cung cấp.
 *
 * Chốt chặn lúc nhập chỉ ngăn phiếu sắp tạo. Cặp đã trùng sẵn thì tồn kho đang
 * thừa, giá vốn đang lệch, công nợ nhà cung cấp đang ghi thừa, và chi phí được
 * trừ đang khai trùng — bốn thứ cùng lúc, ngay lúc này.
 *
 * Đặt ở đây thay vì chỉ trong trang Thuế: người nhập hàng làm việc ở màn hình
 * này, và họ mới là người biết phiếu nào là nhầm.
 */
router.get('/duplicates', authMiddleware, requirePermission('import.view', 'inventory.view', 'payment_due.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const thang = Math.max(1, Math.min(36, Number((req.query as any)?.months) || 12))
        const tu = new Date(Date.now() - thang * 30 * 86400_000)
        const chuan = (v: any) => String(v || '').replace(/\s+/g, '').toLowerCase()

        const TRAN_DS = 5000
        const ds: any[] = await prisma.importReceipt.findMany({
            where: { createdAt: { gte: tu }, status: { not: 'cancelled' }, vatInvoiceNo: { not: null } },
            select: {
                id: true, code: true, vatInvoiceNo: true, supplierId: true, supplierName: true,
                totalCost: true, vatAmount: true, createdAt: true, transactionDate: true, status: true,
            },
            orderBy: { createdAt: 'asc' },
            take: TRAN_DS,
        })
        /* Chạm trần = CHƯA soi hết. "Không thấy trùng" lúc đó không đồng nghĩa "không có trùng" —
         * đừng để câu trấn an đứng trên một phép soi dở dang (20/08/2026). */
        const catDs = ds.length >= TRAN_DS

        const nhom = new Map<string, any[]>()
        for (const r of ds) {
            const so = chuan(r.vatInvoiceNo)
            const ncc = r.supplierId || chuan(r.supplierName)
            if (!so || !ncc) continue
            const k = `${ncc}|${so}`
            if (!nhom.has(k)) nhom.set(k, [])
            nhom.get(k)!.push(r)
        }

        const cap = Array.from(nhom.values())
            .filter(v => v.length > 1)
            .map(v => ({
                nhaCungCap: v[0].supplierName || null,
                soHoaDon: v[0].vatInvoiceNo,
                /* Phiếu ĐẦU TIÊN là phiếu thật (nhập trước); các phiếu sau mới là
                 * phiếu cần xem xét huỷ. Đánh dấu rõ để người dùng không huỷ nhầm
                 * phiếu gốc rồi mất luôn dữ liệu đúng. */
                phieu: v.map((r: any, i: number) => ({
                    id: r.id, code: r.code,
                    tien: Math.round(Number(r.totalCost) || 0),
                    ngay: ngayVN(new Date(r.transactionDate || r.createdAt)),
                    laPhieuGoc: i === 0,
                })),
                tienGhiThua: Math.round(v.slice(1).reduce((s: number, r: any) => s + (Number(r.totalCost) || 0), 0)),
            }))
            .sort((a, b) => b.tienGhiThua - a.tienGhiThua)

        /* HUỶ PHIẾU TRÙNG LÀM TỒN GIẢM THÊM — phải nói trước khi người ta bấm.
         *
         * Phiếu nhập cộng tồn, nên huỷ nó là trừ lại. Với mã ĐANG ÂM thì sau khi
         * huỷ nó âm sâu hơn, và người dùng dễ tưởng mình vừa làm hỏng thêm rồi
         * hoảng — trong khi con số mới mới là con số đúng: phần dương giả từ
         * phiếu trùng vốn đang che bớt độ âm thật.
         *
         * Đo trên dữ liệu thật 14/08/2026: mã SHD4038 vừa nằm trong phiếu trùng
         * (+10) vừa đang tồn -557. Huỷ xong sẽ thành -567. */
        let soMaSeAmThem = 0
        /* Không đếm được ≠ không có mã nào sẽ âm. Mất câu cảnh báo này thì người dùng huỷ phiếu
         * trùng xong mới phát hiện tồn âm sâu hơn (20/08/2026). */
        let khongDemDuocAm = false
        if (cap.length > 0) {
            const idThua = cap.flatMap(c => c.phieu.filter((p: any) => !p.laPhieuGoc).map((p: any) => p.id))
            if (idThua.length > 0) {
                const dong: any[] = await prisma.importReceiptItem.findMany({
                    where: { receiptId: { in: idThua } },
                    select: { productId: true },
                    take: 2000,
                }).catch(() => { khongDemDuocAm = true; return [] })
                const idHang = Array.from(new Set(dong.map((d: any) => String(d.productId)).filter(Boolean)))
                if (idHang.length > 0) {
                    const am: any = await prisma.product.count({
                        where: { id: { in: idHang }, stock: { lt: 0 } },
                    }).catch(() => { khongDemDuocAm = true; return 0 })
                    soMaSeAmThem = Number(am) || 0
                }
            }
        }

        res.json({
            success: true,
            data: {
                soThang: thang,
                soCap: cap.length,
                tongGhiThua: cap.reduce((s, c) => s + c.tienGhiThua, 0),
                soMaSeAmThem,
                cap,
                biCat: catDs,
                soPhieuDaSoi: ds.length,
                ghiChu: cap.length === 0
                    ? (catDs
                        ? `Chưa thấy phiếu trùng trong ${ds.length.toLocaleString('vi-VN')} phiếu ĐẦU TIÊN — đã chạm trần nên CHƯA soi hết ${thang} tháng. Thu hẹp khoảng tháng để soi đủ.`
                        : 'Không có phiếu nhập nào trùng số hoá đơn.')
                    : 'Giữ phiếu ĐẦU TIÊN, huỷ phiếu sau. Huỷ phiếu nhập sẽ tự trừ lại tồn kho và đảo bút toán tương ứng.'
                        + (khongDemDuocAm
                            ? ' Lưu ý: CHƯA đếm được số mã đang âm trong nhóm này (đọc dữ liệu lỗi) — đừng hiểu là không có mã nào âm.'
                            : '')
                        + (soMaSeAmThem > 0
                            ? ` Lưu ý: ${soMaSeAmThem} mã trong nhóm này ĐANG ÂM, nên huỷ xong chúng sẽ âm sâu hơn. Đó là con số ĐÚNG — phần dương giả từ phiếu trùng đang che bớt độ âm thật. Kiểm kê nhóm mã đó sau khi huỷ.`
                            : ''),
            },
        })
    } catch (err) {
        console.error('GET /import-receipts/duplicates error:', err)
        res.status(500).json({ success: false, error: 'Không soát được phiếu trùng số hoá đơn — thử tải lại trang' })
    }
})


/**
 * GET /import-receipts/payment-due — HẠN THANH TOÁN NHÀ CUNG CẤP (18/08/2026).
 *
 * Yêu cầu chủ shop: "các mốc thời gian trả tiền cho NCC, từ gần đến xa; quá hạn
 * đỏ, gần tới hạn vàng, chưa tới hạn xanh". Mỗi dòng = một phiếu nhập CHƯA trả
 * đủ (paymentStatus ≠ paid — phiếu cũ mặc định paid nên không lọt vào đây).
 * Mức màu (muc) tính MỘT chỗ ở BE bằng mucHanTra(); FE chỉ tô. Phiếu không có
 * hạn xếp cuối, nhóm riêng — không bịa hạn.
 *
 * ?sapDen=N — ngưỡng "sắp đến hạn" tính bằng ngày (mặc định 7); ?supplierId=.
 */
/* Gác quyền (23/08/2026): trước đây route này CHỈ cần đăng nhập — menu giấu link chứ
 * API mở cho mọi người dùng. Nay đòi quyền riêng HOẶC quyền cũ (import.view — đúng
 * quyền mà menu vẫn dùng để hiện tab), nên không ai đang dùng bị mất truy cập. */
router.get('/payment-due', authMiddleware, requirePermission('payment_due.view', 'import.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        /* Cùng luật với GET / (getBranchFilter): chi nhánh CHÍNH thấy hết. Bản đầu dùng getBranchId → phiếu
         * đồng bộ KiotViet (branchId null) bị lọc mất → HUTI thấy 0 phiếu trong khi có 293 (18/08/2026). */
        const branchId = getBranchFilter(req).branchId as string | undefined
        const sapDenNgay = Math.max(1, Math.min(60, Number(req.query.sapDen) || 7))
        /* CHỈ phiếu đã hoàn thành (đã nhận hàng) mới là nợ phải trả — cùng định nghĩa với
         * sổ đối chiếu (lib/reconcile.ts) và hồ sơ kiểm toán (lib/auditPack.ts). Bản đầu lấy
         * ≠ cancelled nên gồm cả phiếu NHÁP chưa nhận hàng — hai màn hình sẽ ra hai số. */
        const where: any = { paymentStatus: { in: ['unpaid', 'partial'] }, status: 'completed' }
        if (branchId) where.branchId = branchId
        if (req.query.supplierId) where.supplierId = String(req.query.supplierId)
        /* Ba cái trần dưới đây trước để trần trụi trong code. Chạm trần thì màn hình HỤT phiếu/NCC
         * mà không nói gì — nợ phải trả trông nhẹ đi. Nay khai thẳng trong `tomTat.biCat` để giao
         * diện nói ra (20/08/2026 — cùng họ với Dạng 16 "cắt ngầm"). */
        const TRAN_PHIEU = 1000, TRAN_NCC = 2000, TRAN_HIEN_NCC = 300
        const rows: any[] = await (prisma as any).importReceipt.findMany({
            where,
            select: { id: true, code: true, supplierId: true, supplierName: true, totalCost: true, paidAmount: true, paymentStatus: true, dueDate: true, paymentTerm: true, createdAt: true, transactionDate: true, status: true },
            orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }],
            take: TRAN_PHIEU,
        })
        /* Hồ sơ NCC đọc hỏng ⇒ mất điều khoản thanh toán ⇒ mọi phiếu không suy được hạn và rơi
         * hết vào nhóm "chưa có hạn": màn hình trông như cửa hàng chẳng nợ ai đến hạn cả. */
        let loiDocNcc = false
        const nccWhere: any = {}
        if (req.query.supplierId) nccWhere.id = String(req.query.supplierId)
        // Tuần tự (pool prod = 1, quy ước dự án), không Promise.all
        const nccAll: any[] = await (prisma as any).supplier.findMany({ where: nccWhere, take: TRAN_NCC,
            select: { id: true, code: true, name: true, payable: true, paymentTerms: true, paymentTermType: true, paymentTermDays: true, paymentTermDom: true, paymentTermMonthOffset: true } }).catch(() => { loiDocNcc = true; return [] })
        /* NỢ THẬT TỪNG PHIẾU (12/12/2026, chủ shop: «trả tiền ncc đâu nhất thiết phải theo phiếu đâu»): KiotViet ghi trả
         * NCC theo TỔNG, không gắn phiếu ⇒ phiếu đồng bộ về cứ «chưa trả» mãi, trang này tô đỏ cả chục phiếu của NCC
         * nợ thật 0. Nay nợ từng phiếu = FIFO neo tổng nợ NCC (lib/congNoNcc docNoThatTheoPhieu): phiếu mới giữ nợ,
         * phiếu cũ hơn mốc là ĐÃ TRẢ CHUNG — không lên danh sách, không vào 4 thẻ, nhưng đếm riêng ở tomTat.daTraChung
         * để màn hình nói ra chứ không giấu. Cùng một lượt đọc cho ra Σ phiếu từng NCC (thay tongPhieuChuaTraTheoNcc). */
        const noThat = await docNoThatTheoPhieu(prisma, req.query.supplierId ? [String(req.query.supplierId)] : undefined)
        const nccTheoId = new Map<string, any>(nccAll.map((x: any) => [x.id, x]))
        const homNay = new Date()
        let daTraChungSo = 0, daTraChungTien = 0
        const tatCa = rows.map(r => {
            const conLaiTrenPhieu = Math.round(Math.max(0, (Number(r.totalCost) || 0) - (Number(r.paidAmount) || 0)))
            const conLai = r.supplierId && noThat.theoPhieu.has(r.id) ? Math.min(conLaiTrenPhieu, noThat.theoPhieu.get(r.id)!) : conLaiTrenPhieu
            if (conLai < conLaiTrenPhieu) { daTraChungSo++; daTraChungTien += conLaiTrenPhieu - conLai }
            /* Phiếu không ghi hạn → SUY SỐNG từ điều khoản NCC hiện tại (theo ngày chứng từ). Phiếu tạo trước
             * khi đặt điều khoản (HUTI: 310 phiếu) nhờ vậy vẫn lên mốc đỏ/vàng/xanh ngay khi chủ shop đặt
             * điều khoản; hanSuy=true để FE ghi rõ "hạn suy từ điều khoản NCC", không giả vờ phiếu tự ghi. */
            const ncc = r.supplierId ? nccTheoId.get(r.supplierId) : null
            const han = tinhHanTraTheoQuyTac(r.transactionDate || r.createdAt, r.dueDate, quyTacTuSupplier(ncc))
            const hanSuy = !r.dueDate && !!han
            const muc = mucHanTra(han, homNay, sapDenNgay)
            // han luôn là 00:00 giờ VN (tinhHanTraTheoQuyTac chuẩn hoá cả hạn gõ tay) ⇒ ceil ra đúng số NGÀY VN còn lại
            const soNgay = han ? Math.ceil((han.getTime() - homNay.getTime()) / 86_400_000) : null
            return { id: r.id, code: r.code, supplierId: r.supplierId, supplierName: r.supplierName,
                tong: Math.round(Number(r.totalCost) || 0), daTra: Math.round(Number(r.paidAmount) || 0), conLai: Math.round(conLai),
                /* conLai = nợ THẬT (đem trả, tô màu, cộng thẻ); daTraChung > 0 ⇒ phần còn lại trên phiếu đã được trả chung */
                conLaiTrenPhieu, daTraChung: conLaiTrenPhieu - Math.round(conLai),
                paymentStatus: r.paymentStatus, dueDate: han, hanSuy, paymentTerm: r.paymentTerm || (hanSuy ? nhanQuyTac(quyTacTuSupplier(ncc)) : null), ngayNhap: r.transactionDate || r.createdAt,
                muc, soNgayConLai: soNgay }   // âm = đã quá hạn bấy nhiêu ngày
        })
        // Phiếu đã trả chung trọn vẹn ⇒ không còn là khoản phải trả, khỏi tô đỏ
        const items = tatCa.filter(x => x.conLai > 0)
        // Có hạn trước (gần → xa), không hạn xếp cuối
        items.sort((a, b) => (a.dueDate ? a.dueDate.getTime() : Infinity) - (b.dueDate ? b.dueDate.getTime() : Infinity))
        const gom = (m: string) => items.filter(x => x.muc === m)
        const tong = (xs: any[]) => xs.reduce((s2, x) => s2 + x.conLai, 0)
        /* CÔNG NỢ THEO NCC — cùng công thức với GET /suppliers (lib/congNoNcc.ts): payable (số dư đầu kỳ)
         * + Σ phiếu chưa trả, kẹp ≥ 0. HUTI 18/08/2026: KiotViet ghi PO chưa trả, nợ NCC 20,15 tỷ; danh sách
         * NCC từng hiện 40,49 tỷ vì payable bị ghi = tổng nợ KV rồi cộng phiếu lần nữa (đã sửa ở đồng bộ +
         * đối chiếu). Ở đây hiện MỘT số/NCC là số danh sách NCC hiển thị, tách rõ "sổ" và "phiếu";
         * phần dư ÂM = có khoản đã trả chưa gắn vào phiếu (phiếu treo ≠ nợ, như bên khách). Không bịa hạn. */
        const theoNccDay = nccAll.map(sn => {
            const soDuSo = Math.round(Number(sn.payable) || 0)
            const n = noThat.theoNcc.get(sn.id)
            const ph = { tong: n?.phieuChuaTra || 0, so: n?.soPhieu || 0 }
            return { supplierId: sn.id, code: sn.code, name: sn.name,
                soDuSo, phieuChuaTra: Math.round(ph.tong), soPhieuChuaTra: ph.so,
                congNo: congNoHienThi(soDuSo, ph.tong),
                daTraChuaGanPhieu: soDuSo < 0 ? -soDuSo : 0,   // KV nói nợ ít hơn Σ phiếu ⇒ có khoản trả chưa gắn
                /* Số phiếu (mọi chi nhánh) bị neo về thấp hơn số trên phiếu — «N phiếu cũ đã trả chung» */
                soPhieuDaTraChung: n?.daTraChung.so || 0,
                /* Phiếu còn nợ THẬT — nút «Xem N phiếu» đếm theo số này (danh sách đã lọc phiếu trả chung trọn) */
                soPhieuConNoThat: n ? n.soPhieuNoThat : ph.so,
                dieuKhoan: sn.paymentTerms || nhanQuyTac(quyTacTuSupplier(sn)) || null }
        }).filter(x => x.congNo > 0 || x.phieuChuaTra > 0).sort((a, b) => b.congNo - a.congNo)
        const theoNcc = theoNccDay.slice(0, TRAN_HIEN_NCC)
        res.json({ success: true, data: {
            items,
            theoNcc,
            tomTat: {
                soPhieu: items.length, tongConLai: tong(items),
                /* Phiếu (trong tập đang xem) mà số trên phiếu > nợ thật: so = số phiếu, tien = phần đã trả chung.
                 * soAnHan = phiếu đã trả chung TRỌN VẸN nên không lên danh sách. Màn hình phải nói ra. */
                daTraChung: { so: daTraChungSo, tien: daTraChungTien, soAnHan: tatCa.length - items.length },
                quaHan: { so: gom('qua-han').length, tien: tong(gom('qua-han')) },
                sapDen: { so: gom('sap-den').length, tien: tong(gom('sap-den')), trongNgay: sapDenNgay },
                chuaDen: { so: gom('chua-den').length, tien: tong(gom('chua-den')) },
                khongHan: { so: gom('khong-han').length, tien: tong(gom('khong-han')) },
                khongDocDuocNcc: loiDocNcc,
                biCat: {
                    phieu: rows.length >= TRAN_PHIEU,
                    ncc: nccAll.length >= TRAN_NCC,
                    nccHienThi: theoNccDay.length > TRAN_HIEN_NCC,
                    soNccBoBot: Math.max(0, theoNccDay.length - TRAN_HIEN_NCC),
                    /* Gửi luôn CON SỐ trần, đừng để giao diện tự viết cứng (21/08/2026).
                     * Trang đang in "1.000 phiếu / 2.000 NCC / 300 dòng" bằng chữ viết tay — hôm nay
                     * khớp, nhưng sửa trần ở đây một cái là **lời khai bị cắt trở thành lời khai
                     * SAI**, mà lại là loại sai rất khó thấy: vẫn có cảnh báo, chỉ là sai số.
                     * Cùng một hằng số nằm hai nơi thì sớm muộn cũng lệch. */
                    tranPhieu: TRAN_PHIEU,
                    tranNcc: TRAN_NCC,
                    tranHienNcc: TRAN_HIEN_NCC,
                },
                /* Tổng tính trên TOÀN BỘ NCC (theoNccDay), không phải 300 dòng đem hiện — bản cũ cộng sau khi cắt
                 * nên cửa hàng > 300 NCC còn nợ thấy tổng công nợ THẤP hơn thật (03/12/2026). soNcc cũng là số thật. */
                theoNcc: { soNcc: theoNccDay.length, tongCongNo: theoNccDay.reduce((s2, x) => s2 + x.congNo, 0), daTraChuaGanPhieu: theoNccDay.reduce((s2, x) => s2 + x.daTraChuaGanPhieu, 0) },
            },
        } })
    } catch (err: any) {
        console.error('[payment-due]', err?.message || err)
        res.status(500).json({ success: false, error: 'Không đọc được hạn thanh toán — thử tải lại trang' })
    }
})

// GET /api/import-receipts
/* ─────────────────────────────────────────────────────────────────────────────
 *  TRẢ GỘP NHIỀU PHIẾU BẰNG MỘT LỆNH CHUYỂN — POST /api/import-receipts/tra-nhom
 *  (03/09/2026)
 *
 *  Chủ shop: "1 ngày nếu có những NCC cùng nhóm thì gom thanh toán 1 lần chứ".
 *  Đúng thực tế: vài pháp nhân cùng một chủ, kế toán chuyển MỘT lệnh cho cả cụm.
 *
 *  MỘT LỆNH CHUYỂN = MỘT PHIẾU CHI. Không đẻ N phiếu chi cho N phiếu nhập: sao kê
 *  ngân hàng chỉ có MỘT dòng ghi nợ, mà sổ quỹ lại có N dòng thì đối chiếu không
 *  bao giờ khớp. Công nợ vẫn trừ đúng từng phiếu nhập của từng NCC.
 *
 *  RÀO CHẶN QUAN TRỌNG NHẤT — MỘT LỆNH CHUYỂN CHỈ TỚI MỘT NƠI NHẬN. Gom nhầm hai
 *  NCC có tài khoản khác nhau vào một lệnh là ghi "đã trả" cho một NCC chưa hề
 *  nhận được đồng nào: công nợ của họ biến mất khỏi màn hình, không ai đòi nữa,
 *  và tiền thì đã nằm ở túi người khác. Nên tính "nơi nhận hiệu lực" của từng
 *  phiếu rồi bắt buộc tất cả phải trùng nhau, khác một cái là từ chối và NÓI RÕ
 *  cái nào khác.
 *
 *  Chuyển khoản thì nơi nhận là SỐ TÀI KHOẢN (riêng của NCC thắng tài khoản nhóm,
 *  cùng luật với `bankHieuLuc`). Tiền mặt thì nơi nhận là NHÓM — một người ôm tiền
 *  đi thu hộ cả cụm.
 * ───────────────────────────────────────────────────────────────────────────── */
router.post('/tra-nhom', authMiddleware, requirePermission('import.edit', 'cashflow.create_expense'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const ids: string[] = Array.isArray(req.body?.receiptIds)
            ? Array.from(new Set(req.body.receiptIds.map((x: any) => String(x)).filter(Boolean)))
            : []
        if (ids.length === 0) { res.status(400).json({ success: false, error: 'Chưa chọn phiếu nào' }); return }
        if (ids.length > 100) {
            res.status(400).json({ success: false, error: 'Mỗi lệnh gộp tối đa 100 phiếu — chia làm nhiều lượt' })
            return
        }

        const payBy = String(req.body?.paidBy || 'bank').toLowerCase()
        const laChuyenKhoan = payBy === 'bank' || payBy === 'transfer'

        /* NGÀY TRẢ cho lệnh gộp — cùng luật với trả từng phiếu: không ghi ngày tương
         * lai, và kỳ đã khoá sổ thì chặn TRƯỚC khi trừ nợ bất kỳ phiếu nào. */
        let ngayTraNhom = new Date()
        if (req.body?.ngayTra) {
            const t = new Date(String(req.body.ngayTra))
            if (isNaN(t.getTime())) { res.status(400).json({ success: false, error: 'Ngày thanh toán không đọc được' }); return }
            if (t.getTime() > Date.now() + 86_400_000) { res.status(400).json({ success: false, error: 'Không ghi được ngày thanh toán ở tương lai.' }); return }
            ngayTraNhom = t
        }
        try {
            const { khoaSoChan } = await import('../lib/periodLock')
            const khoa = await khoaSoChan(prisma, getBranchId(req) || null, ngayButToan(ngayTraNhom))   // ngày VN, cùng thước bút toán chi
            if (khoa) {
                res.status(400).json({ success: false, error: `Kỳ kế toán đã khoá sổ đến ${(khoa as any).lockDate} — chọn ngày khác hoặc mở khoá sổ.` })
                return
            }
        } catch (e: any) {
            if (e?.code === 'PERIOD_LOCKED') { res.status(400).json({ success: false, error: e.message }); return }
            console.error('[tra-nhom] không đọc được khoá sổ:', moTaLoi(e))
            res.status(500).json({ success: false, error: 'Không kiểm được khoá sổ — chưa ghi gì cả, thử lại.' })
            return
        }

        const phieuDs = await prisma.importReceipt.findMany({ where: { id: { in: ids } } })
        if (phieuDs.length !== ids.length) {
            /* Thiếu phiếu thì DỪNG, đừng trả phần còn lại: người bấm đang nhìn một
             * tổng tiền cụ thể, trả thiếu một phiếu là lệch đúng số họ vừa chuyển. */
            const thay = new Set(phieuDs.map((r: any) => r.id))
            res.status(404).json({ success: false, error: `Không tìm thấy ${ids.filter(i => !thay.has(i)).length} phiếu — tải lại trang rồi chọn lại` })
            return
        }

        // ─── Kiểm từng phiếu: quyền chi nhánh, chưa huỷ, còn nợ ───
        const canTra: Array<{ phieu: any; conLai: number }> = []
        for (const r of phieuDs) {
            if (!canAccessBranch(req, r.branchId)) { res.status(404).json({ success: false, error: `Phiếu ${r.code} không thuộc chi nhánh đang xem` }); return }
            if (r.status === 'cancelled') { res.status(400).json({ success: false, error: `Phiếu ${r.code} đã huỷ — bỏ nó ra khỏi lệnh gộp` }); return }
            // Nháp chưa nhập kho chưa phát sinh nợ (chưa có bút toán Có 331) — xem cùng rào ở PUT /:id/pay
            if (r.status === 'draft' || r.status === 'processing') { res.status(400).json({ success: false, error: `Phiếu ${r.code} còn là nháp — xác nhận nhập kho trước rồi mới ghi trả tiền NCC` }); return }
            const daTra = r.paymentStatus === 'paid' ? r.totalCost : (r.paidAmount ?? 0)
            const conLai = Math.round(Math.max(0, r.totalCost - daTra))
            if (conLai <= 0) { res.status(400).json({ success: false, error: `Phiếu ${r.code} đã trả đủ — tải lại trang rồi chọn lại` }); return }
            canTra.push({ phieu: r, conLai })
        }

        /* NỢ THẬT (12/12/2026): trang Hạn thanh toán nay hiện nợ từng phiếu sau khi neo vào tổng nợ NCC (khoản trả
         * chung không gắn phiếu phủ phiếu cũ trước). Lệnh gộp phải trả ĐÚNG số đó — trả theo số trên phiếu là trả
         * lần hai cho phần NCC đã nhận. Phiếu đã trả chung trọn ⇒ từ chối, nói rõ. */
        const nccCuaPhieu = Array.from(new Set(canTra.map(x => String(x.phieu.supplierId || '')).filter(Boolean)))
        const neo = await docNoThatTheoPhieu(prisma, nccCuaPhieu)
        for (const x of canTra) {
            if (!x.phieu.supplierId) continue
            const that = neo.theoPhieu.get(x.phieu.id)
            if (that === undefined) continue
            if (that <= 0) {
                res.status(400).json({ success: false, error: `Phiếu ${x.phieu.code} đã được trả chung theo NCC (khoản trả không gắn phiếu) — không còn nợ. Tải lại trang rồi chọn lại.` })
                return
            }
            x.conLai = Math.min(x.conLai, Math.round(that))
        }

        // ─── NƠI NHẬN phải là MỘT ───
        const nccIds = Array.from(new Set(canTra.map(x => String(x.phieu.supplierId || '')).filter(Boolean)))
        const nccDs = nccIds.length
            ? await prisma.supplier.findMany({
                where: { id: { in: nccIds } },
                include: { group: { select: { id: true, name: true, bankBin: true, bankAccountNo: true, bankAccountName: true } } },
            })
            : []
        const nccTheoId = new Map<string, any>(nccDs.map((n: any) => [n.id, n]))

        /** Tài khoản THẬT SỰ nhận tiền — riêng của NCC thắng tài khoản nhóm */
        const tkHieuLuc = (n: any) => {
            if (!n) return null
            if (n.bankBin && n.bankAccountNo && n.bankAccountName) {
                return { bin: n.bankBin, so: n.bankAccountNo, ten: n.bankAccountName, nguon: 'ncc' as const }
            }
            const g = n.group
            if (g?.bankBin && g?.bankAccountNo && g?.bankAccountName) {
                return { bin: g.bankBin, so: g.bankAccountNo, ten: g.bankAccountName, nguon: 'nhom' as const }
            }
            return null
        }

        const noiNhan = new Map<string, string[]>()   // khoá → tên NCC
        for (const { phieu } of canTra) {
            const n = nccTheoId.get(String(phieu.supplierId || ''))
            const ten = String(phieu.supplierName || n?.name || 'NCC không rõ')
            let khoa: string
            if (laChuyenKhoan) {
                const tk = tkHieuLuc(n)
                // Chưa khai tài khoản thì tự nó là một đích riêng — không gộp mù được
                khoa = tk ? `tk:${tk.bin}|${tk.so}` : `chua-khai:${phieu.supplierId || phieu.id}`
            } else {
                khoa = n?.groupId ? `nhom:${n.groupId}` : `ncc:${phieu.supplierId || phieu.id}`
            }
            const cu2 = noiNhan.get(khoa) || []
            if (!cu2.includes(ten)) cu2.push(ten)
            noiNhan.set(khoa, cu2)
        }
        if (noiNhan.size > 1) {
            const moTa = Array.from(noiNhan.entries()).map(([k, tens]) => {
                const nhan = k.startsWith('tk:') ? k.slice(3).split('|')[1]
                    : k.startsWith('chua-khai:') ? 'chưa khai tài khoản' : 'trả riêng'
                return `${tens.join(', ')} → ${nhan}`
            })
            res.status(400).json({
                success: false,
                error: 'Không gộp được: các phiếu này trả về NHIỀU nơi nhận khác nhau, một lệnh chuyển chỉ tới một nơi. '
                    + moTa.join(' · ') + '. Tách ra trả từng nơi, hoặc khai chung tài khoản nhóm trước.',
            })
            return
        }

        const tongTien = canTra.reduce((a, x) => a + x.conLai, 0)
        if (tongTien <= 0) { res.status(400).json({ success: false, error: 'Tổng tiền bằng 0 — không có gì để trả' }); return }
        /* Màn hình gửi kèm tổng nó đã hiện (và in lên mã QR). Máy tính ra số khác ⇒ DỪNG: chuyển theo QR cũ là lệch đúng
         * phần chênh. Đường gọi cũ không gửi ⇒ bỏ qua bước này. */
        if (req.body?.tongTien !== undefined && req.body?.tongTien !== null) {
            const duKien = Math.round(Number(req.body.tongTien))
            if (!Number.isFinite(duKien) || Math.abs(duKien - tongTien) > 1) {
                res.status(409).json({ success: false, error: `Số tiền đã đổi: màn hình ${Number.isFinite(duKien) ? duKien.toLocaleString('vi-VN') : '?'}đ, máy tính ra ${tongTien.toLocaleString('vi-VN')}đ — CHƯA ghi gì. Tải lại trang, đừng chuyển theo mã QR cũ.` })
                return
            }
        }

        // Tài khoản chuyển ĐI (của mình) — chỉ có nghĩa với chuyển khoản
        let bankAccountId: string | null = null
        if (laChuyenKhoan && req.body?.bankAccountId) {
            const tk = await prisma.bankAccount.findUnique({
                where: { id: String(req.body.bankAccountId) }, select: { id: true },
            }).catch(() => null)
            if (!tk) { res.status(400).json({ success: false, error: 'Tài khoản ngân hàng không tồn tại — tải lại danh sách rồi chọn lại' }); return }
            bankAccountId = tk.id
        }

        /* ─── GHI TRẢ: MỘT transaction cho CẢ CỤM ───
         * Tất-cả-hoặc-không-gì. Ghi lẻ từng phiếu rồi gãy giữa chừng là để lại một
         * lệnh chuyển đã đi mà chỉ vài phiếu được trừ — dò lại rất mất công.
         * Tuần tự trong transaction: pool prod mỗi cửa hàng đúng 1 kết nối. */
        let daGhi: Array<{ code: string; supplierName: string; tra: number }> = []
        try {
            daGhi = await prisma.$transaction(async (tx: any) => {
                /* Cùng khoá với «Trả tiền NCC» (POST /tra-theo-ncc): hai lệnh trả cùng NCC xếp hàng. Khoá theo thứ tự
                 * cố định (chống khoá chéo), rồi đọc lại nợ THẬT trong khoá — lệnh khác vừa trả chung làm nợ thật của
                 * phiếu đã chọn thấp đi ⇒ 409, không trả thừa theo số cũ trên màn hình. */
                for (const n of [...nccCuaPhieu].sort()) {
                    await tx.$queryRawUnsafe(`SELECT 1 AS ok FROM pg_advisory_xact_lock(hashtext($1))`, `tra-ncc:${n}`)
                }
                if (nccCuaPhieu.length) {
                    const neoTrong = await docNoThatTheoPhieu(tx, nccCuaPhieu)
                    for (const x of canTra) {
                        const t = x.phieu.supplierId ? neoTrong.theoPhieu.get(x.phieu.id) : undefined
                        if (t !== undefined && Math.round(t) < x.conLai) throw new Error('PAY_CONFLICT')
                    }
                }
                const kq: Array<{ code: string; supplierName: string; tra: number }> = []
                for (const { phieu, conLai } of canTra) {
                    const fresh = await tx.importReceipt.findUnique({ where: { id: phieu.id } })
                    if (!fresh || fresh.status === 'cancelled') throw new Error('PAY_CONFLICT')
                    const daTra = fresh.paymentStatus === 'paid' ? fresh.totalCost : (fresh.paidAmount ?? 0)
                    if (daTra + conLai > fresh.totalCost + 1) throw new Error('PAY_CONFLICT')
                    // Khoá lạc quan theo paidAmount cũ — lượt thua nhận 409, không ghi đè
                    const w = await tx.importReceipt.updateMany({
                        where: { id: fresh.id, paidAmount: fresh.paidAmount },
                        // Trả theo nợ THẬT có thể ít hơn số trên phiếu ⇒ chỉ 'paid' khi thật sự đủ
                        data: { paidAmount: daTra + conLai, paymentStatus: daTra + conLai >= fresh.totalCost - 1 ? 'paid' : 'partial' },
                    })
                    if (w.count === 0) throw new Error('PAY_CONFLICT')
                    kq.push({ code: fresh.code, supplierName: String(fresh.supplierName || ''), tra: conLai })
                }
                return kq
            }, { timeout: 30000 })
        } catch (e: any) {
            if (e?.message === 'PAY_CONFLICT') {
                res.status(409).json({ success: false, error: 'Một phiếu trong cụm vừa được thanh toán ở thao tác khác — KHÔNG ghi gì cả, tải lại trang rồi chọn lại' })
                return
            }
            throw e
        }

        /* ─── MỘT phiếu chi cho cả lệnh + bút toán đi kèm ───
         * Hỏng thì phải KÊU: phiếu nhập đã ghi trả rồi, sổ quỹ đang thiếu khoản chi
         * này, người ta cần biết mà bù. Nuốt lỗi ở đây là sổ và kho tiền lệch nhau
         * trong im lặng — đúng lỗi đã cắn ngày 20/08. */
        const tenNhan = Array.from(noiNhan.values())[0] || []
        const moTaChi = `Trả gộp ${daGhi.length} phiếu nhập cho ${tenNhan.slice(0, 3).join(', ')}`
            + (tenNhan.length > 3 ? ` +${tenNhan.length - 3} NCC` : '')
            + ` (${daGhi.map(x => x.code).slice(0, 8).join(', ')}${daGhi.length > 8 ? '…' : ''})`
        let phieuChi: any = null
        let loiSo: string | null = null
        try {
            phieuChi = await prisma.$transaction(async (t: any) => {
                const pc = await t.expense.create({
                    data: {
                        description: moTaChi,
                        amount: tongTien,
                        category: 'supplier_payment',
                        paidBy: laChuyenKhoan ? 'bank' : 'cash',
                        bankAccountId,
                        date: ngayTraNhom,
                        branchId: getBranchId(req) || canTra[0]?.phieu.branchId || null,
                    },
                })
                await postExpenseJournal(t, pc as any, {
                    branchId: pc.branchId || null,
                    userId: (req as any).user?.userId || null,
                })
                return pc
            })
        } catch (e: any) {
            loiSo = moTaLoi(e)
            console.error(`[tra-nhom] ĐÃ ghi trả ${tongTien} cho ${daGhi.length} phiếu (${daGhi.map(x => x.code).join(', ')}) nhưng KHÔNG tạo được phiếu chi + bút toán — sổ đang thiếu khoản chi này:`, loiSo)
        }

        try {
            const u = await prisma.user.findUnique({ where: { id: req.user!.userId } })
            await prisma.auditLog.create({
                data: {
                    userId: req.user!.userId, userName: u?.name || 'Admin',
                    action: 'pay_supplier_batch', entity: 'ImportReceipt',
                    entityId: phieuChi?.id || daGhi[0]?.code || '',
                    details: JSON.stringify({ tongTien, soPhieu: daGhi.length, phieu: daGhi, phieuChiId: phieuChi?.id || null }),
                },
            })
        } catch { /* nhật ký hỏng không được chặn việc đã làm xong */ }
        donDemNcc(req)

        res.json({
            success: true,
            data: {
                tongTien, soPhieu: daGhi.length, chiTiet: daGhi,
                phieuChiId: phieuChi?.id || null,
                // Nói thẳng khi sổ quỹ chưa có khoản chi, đừng để người dùng tưởng xong xuôi
                canhBaoSo: phieuChi ? null
                    : `Đã trừ công nợ ${daGhi.length} phiếu nhưng CHƯA tạo được phiếu chi trong sổ quỹ (${loiSo || 'không rõ lỗi'}). Vào Kế Toán → Đối chiếu sổ sách để ghi bù.`,
            },
        })
    } catch (err: any) {
        console.error('POST /import-receipts/tra-nhom lỗi:', err)
        res.status(500).json({ success: false, error: errorDetail(err) })
    }
})

/* ─────────────────────────────────────────────────────────────────────────────
 *  TRẢ TIỀN NCC KHÔNG CHỌN PHIẾU — POST /api/import-receipts/tra-theo-ncc (12/12/2026)
 *
 *  Chủ shop: «trả tiền ncc đâu nhất thiết phải theo phiếu đâu» — vừa trả một NCC mà màn hình bắt chọn một phiếu
 *  nhập, đành gắn đại phiếu cũ nhất. Trả NCC là trả vào NỢ CHUNG (KiotViet ghi phiếu chi không gắn đơn nhập, kế
 *  toán MISA ghi «Trả tiền NCC không theo HĐ»).
 *
 *  Body: { supplierId, soTien, ngayTra?, paidBy 'cash'|'bank', bankAccountId?, ghiChu?, maLenh?, choTraVuot?, thu? }
 *   · thu = true ⇒ CHẠY THỬ: trả kế hoạch gạch nợ, KHÔNG ghi gì (hộp thoại xem trước «máy sẽ gạch phiếu nào»).
 *   · Gạch vào phiếu còn NỢ THẬT (lib/congNoNcc keHoachGachNo — cùng luật neo với trang Hạn thanh toán), CŨ trước;
 *     dư thì trừ nợ ngoài phiếu (payable > 0). Còn dư nữa = vượt tổng nợ ⇒ 400 TRA_VUOT_NO, trừ khi choTraVuot
 *     (người dùng xác nhận trả trước ⇒ payable xuống âm).
 *   · MỘT phiếu chi supplier_payment (Nợ 331 / Có 111|112) + bút toán, cùng MỘT transaction với phần gạch nợ —
 *     tất cả hoặc không gì. sourceRef `TRA-NCC-<nccId>-<maLenh>`: bấm hai lần cùng maLenh ⇒ trả lại lần đầu.
 *   · Khoá tư vấn theo NCC trong transaction: hai máy cùng trả một NCC thì xếp hàng, không gạch chồng.
 *  ⚠ Cửa hàng đồng bộ KiotViet: lượt đối chiếu nợ hằng ngày vẫn đặt tổng nợ NCC = số KiotViet — khoản trả chỉ
 *  ghi trong Kengi sẽ bị cộng trả lại vào tổng (chưa đổi, chờ chủ shop chốt ghi trả NCC ở đâu).
 * ───────────────────────────────────────────────────────────────────────────── */
router.post('/tra-theo-ncc', authMiddleware, requirePermission('import.edit', 'cashflow.create_expense'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const nccId = String(req.body?.supplierId || '').trim()
        if (!nccId) { res.status(400).json({ success: false, error: 'Chưa chọn nhà cung cấp' }); return }
        const soTien = Math.round(Number(req.body?.soTien))
        if (!Number.isFinite(soTien) || soTien <= 0) { res.status(400).json({ success: false, error: 'Số tiền trả không hợp lệ' }); return }
        if (soTien > 1_000_000_000_000) { res.status(400).json({ success: false, error: 'Số tiền quá lớn — kiểm lại số chữ số 0' }); return }
        const thu = req.body?.thu === true || req.body?.thu === 'true' || req.body?.thu === 1
        const choTraVuot = req.body?.choTraVuot === true
        const payBy = String(req.body?.paidBy || 'cash').toLowerCase()
        const laChuyenKhoan = payBy === 'bank' || payBy === 'transfer'
        const ghiChu = String(req.body?.ghiChu || '').trim().slice(0, 200)

        const ncc = await prisma.supplier.findUnique({ where: { id: nccId }, select: { id: true, code: true, name: true } })
        if (!ncc) { res.status(404).json({ success: false, error: 'Không tìm thấy nhà cung cấp — tải lại trang' }); return }

        // Ngày trả + khoá sổ: CÙNG luật với trả từng phiếu / trả gộp — chặn TRƯỚC khi gạch nợ bất kỳ phiếu nào
        let ngayTra = new Date()
        if (req.body?.ngayTra) {
            const t = new Date(String(req.body.ngayTra))
            if (isNaN(t.getTime())) { res.status(400).json({ success: false, error: 'Ngày thanh toán không đọc được' }); return }
            if (t.getTime() > Date.now() + 86_400_000) { res.status(400).json({ success: false, error: 'Không ghi được ngày thanh toán ở tương lai.' }); return }
            ngayTra = t
        }
        try {
            const { khoaSoChan } = await import('../lib/periodLock')
            const khoa = await khoaSoChan(prisma, getBranchId(req) || null, ngayButToan(ngayTra))
            if (khoa) {
                res.status(400).json({ success: false, error: `Kỳ kế toán đã khoá sổ đến ${(khoa as any).lockDate} — không ghi được khoản chi vào ngày ${ngayButToan(ngayTra)}. Chọn ngày khác hoặc mở khoá sổ.` })
                return
            }
        } catch (e: any) {
            if (e?.code === 'PERIOD_LOCKED') { res.status(400).json({ success: false, error: e.message }); return }
            console.error('[tra-theo-ncc] không đọc được khoá sổ:', moTaLoi(e))
            res.status(500).json({ success: false, error: 'Không kiểm được khoá sổ — chưa ghi gì cả, thử lại.' })
            return
        }

        /** Lập kế hoạch gạch nợ trên client đang dùng (prisma khi chạy thử, tx khi ghi thật) */
        const TRAN_PHIEU_NCC = 5000
        const lapKeHoach = async (client: any) => {
            const rows: any[] = await client.importReceipt.findMany({
                where: { supplierId: nccId, status: { notIn: ['cancelled', 'draft'] }, paymentStatus: { not: 'paid' } },
                select: { id: true, code: true, totalCost: true, paidAmount: true, paymentStatus: true, status: true, transactionDate: true, createdAt: true },
                take: TRAN_PHIEU_NCC + 1,
            })
            if (rows.length > TRAN_PHIEU_NCC) throw new Error(`NCC có hơn ${TRAN_PHIEU_NCC} phiếu còn nợ — không lập được kế hoạch gạch nợ đầy đủ`)
            const nccNay = await client.supplier.findUnique({ where: { id: nccId }, select: { payable: true } })
            const payableGoc = Number(nccNay?.payable) || 0
            const payable = Math.round(payableGoc)
            const phieu: PhieuNeo[] = rows.map(r => ({ id: r.id, code: r.code, supplierId: nccId, ngay: r.transactionDate || r.createdAt, createdAt: r.createdAt, conLai: conLaiPhieu(r) }))
            const neo = neoNoTheoTongNcc(phieu, new Map([[nccId, payable]]))
            /* Nháp «processing» chưa nhập kho chưa có nợ trên sổ (rào ở PUT /:id/pay) ⇒ vẫn tính vào tổng nợ để neo
             * đúng như danh sách NCC, nhưng KHÔNG gạch vào nó. */
            const gachDuoc = phieu.filter(p => rows.find(r => r.id === p.id)?.status !== 'processing')
            const kh = keHoachGachNo(soTien, gachDuoc, neo, payable)
            const tongNo = payable + phieu.reduce((s, p) => s + Math.max(0, Math.round(p.conLai)), 0)
            /* Phần «tổng nợ» nằm trên phiếu chưa nhập kho xong — trả phần này là TRẢ TRƯỚC (chưa có nợ 331). Báo riêng để
             * màn hình khỏi nói «vượt nợ» khi người dùng trả đúng con số «Đang nợ» trang hiện (12/12/2026). */
            const noChuaNhapKho = phieu.filter(p => !gachDuoc.includes(p)).reduce((s, p) => s + Math.max(0, Math.round(neo.get(p.id) ?? 0)), 0)
            return { rows, payableGoc, payable, kh, tongNo, noChuaNhapKho }
        }
        const fmt = (n: number) => Math.round(n).toLocaleString('vi-VN')
        /* NCC này có bị lượt đối chiếu đêm (cron doiChieuNoKiotViet → doiChieuNoNcc) đặt lại công nợ theo số KiotViet
         * không? Có ⇒ khoản trả chỉ ghi ở Kengi sẽ bị cộng trả lại vào tổng nợ — màn hình phải nói TRƯỚC khi ghi.
         * Cùng điều kiện với cron: cấu hình KV bật + NCC có trong bảng nối. Đọc hỏng / bảng chưa có ⇒ false. */
        const kvSeDatLai = async (): Promise<boolean> => {
            try {
                const cfg = await prisma.kiotVietConfig.findUnique({ where: { id: 'default' }, select: { enabled: true } })
                if (!cfg || cfg.enabled === false) return false
                return !!(await prisma.kiotVietMap.findFirst({ where: { entity: 'supplier', localId: nccId }, select: { id: true } }))
            } catch { return false }
        }

        if (thu) {
            const { kh, tongNo, noChuaNhapKho } = await lapKeHoach(prisma)
            res.json({ success: true, data: { thu: true, ncc: { id: ncc.id, ten: ncc.name }, soTien, tongNo, gach: kh.gach.map(g => ({ code: g.code, tra: g.tra, noThatTruoc: g.noThatTruoc })), truNgoaiPhieu: kh.truNgoaiPhieu, traVuot: kh.traVuot, noChuaNhapKho, kvDatLai: await kvSeDatLai() } })
            return
        }

        // Tài khoản chuyển ĐI (của mình) — chỉ có nghĩa với chuyển khoản
        let bankAccountId: string | null = null
        if (laChuyenKhoan && req.body?.bankAccountId) {
            const tk = await prisma.bankAccount.findUnique({ where: { id: String(req.body.bankAccountId) }, select: { id: true } }).catch(() => null)
            if (!tk) { res.status(400).json({ success: false, error: 'Tài khoản ngân hàng không tồn tại — tải lại danh sách rồi chọn lại' }); return }
            bankAccountId = tk.id
        }

        const maLenh = String(req.body?.maLenh || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)
        const sourceRef = `TRA-NCC-${nccId}-${maLenh || `${Date.now()}`}`
        const userId = (req as any).user?.userId || null

        let kq: any
        try {
            kq = await prisma.$transaction(async (tx: any) => {
                await tx.$queryRawUnsafe(`SELECT 1 AS ok FROM pg_advisory_xact_lock(hashtext($1))`, `tra-ncc:${nccId}`)
                if (maLenh) {
                    const daCo = await tx.expense.findFirst({ where: { sourceRef, category: 'supplier_payment' }, select: { id: true, amount: true } })
                    if (daCo) return { daGhiTruoc: true, phieuChiId: daCo.id, soTien: Math.round(Number(daCo.amount) || 0) }
                }
                const { rows, payableGoc, payable, kh, tongNo, noChuaNhapKho } = await lapKeHoach(tx)
                if (kh.traVuot > 0 && !choTraVuot) throw Object.assign(new Error('TRA_VUOT_NO'), { tongNo, traVuot: kh.traVuot, noChuaNhapKho })
                const theoId = new Map<string, any>(rows.map(r => [r.id, r]))
                for (const g of kh.gach) {
                    const r = theoId.get(g.id)
                    const daTra = Number(r?.paidAmount) || 0
                    const moi = daTra + g.tra
                    // Khoá lạc quan theo paidAmount vừa đọc — PUT /:id/pay chen giữa thì lượt này nhận 409, không ghi đè
                    const w = await tx.importReceipt.updateMany({
                        where: { id: g.id, paidAmount: r?.paidAmount },
                        data: { paidAmount: moi, paymentStatus: moi >= (Number(r?.totalCost) || 0) - 1 ? 'paid' : 'partial' },
                    })
                    if (w.count === 0) throw new Error('PAY_CONFLICT')
                }
                const traTruoc = choTraVuot ? kh.traVuot : 0
                const giamNgoaiPhieu = kh.truNgoaiPhieu + traTruoc
                if (giamNgoaiPhieu > 0) {
                    const w = await tx.supplier.updateMany({ where: { id: nccId, payable: payableGoc }, data: { payable: payable - giamNgoaiPhieu } })
                    if (w.count === 0) throw new Error('PAY_CONFLICT')
                }
                const moTa = `Trả tiền NCC ${ncc.name} (theo NCC, không chọn phiếu)`
                    + (kh.gach.length ? ` — gạch ${kh.gach.slice(0, 6).map(g => `${g.code} ${fmt(g.tra)}`).join(', ')}${kh.gach.length > 6 ? ` +${kh.gach.length - 6} phiếu` : ''}` : '')
                    + (kh.truNgoaiPhieu > 0 ? ` · nợ ngoài phiếu ${fmt(kh.truNgoaiPhieu)}` : '')
                    + (traTruoc > 0 ? ` · trả trước ${fmt(traTruoc)}` : '')
                    + (ghiChu ? ` · ${ghiChu}` : '')
                const pc = await tx.expense.create({
                    data: {
                        description: moTa.slice(0, 500),
                        amount: soTien,
                        category: 'supplier_payment',
                        paidBy: laChuyenKhoan ? 'bank' : 'cash',
                        bankAccountId,
                        date: ngayTra,
                        supplierName: ncc.name,
                        sourceRef,
                        branchId: getBranchId(req) || null,
                    },
                })
                /* Bút toán Nợ 331 / Có 111|112 cùng transaction — hỏng (kể cả khoá sổ) là KHÔNG gạch nợ gì cả.
                 * ghi() NUỐT lỗi không phải trùng mã (log rồi trả false); trong transaction Postgres lỗi đó đã làm hỏng
                 * transaction, COMMIT có thể lặng lẽ thành ROLLBACK mà máy vẫn báo thành công. Phiếu chi id MỚI không
                 * thể trùng EXP- ⇒ không thấy dòng EXP- trong kết quả = ghi sổ hỏng ⇒ NÉM để rollback có tiếng. */
                const so = await postExpenseJournal(tx, pc as any, { branchId: pc.branchId || null, userId })
                if (!so.created.some(c => c.ref === `EXP-${pc.id}`)) throw new Error('KHONG_GHI_DUOC_SO')
                return { daGhiTruoc: false, phieuChiId: pc.id, soTien, gach: kh.gach, truNgoaiPhieu: kh.truNgoaiPhieu, traTruoc, tongNoTruoc: tongNo, tongNoSau: tongNo - soTien }
            }, { timeout: 30000 })
        } catch (e: any) {
            if (e?.message === 'TRA_VUOT_NO') {
                res.status(400).json({
                    success: false, code: 'TRA_VUOT_NO', tongNo: e.tongNo, traVuot: e.traVuot, noChuaNhapKho: e.noChuaNhapKho || 0,
                    error: e.noChuaNhapKho > 0
                        ? `Số trả ${fmt(soTien)}đ lớn hơn phần nợ đã ghi sổ của ${ncc.name} (dư ${fmt(e.traVuot)}đ) — trong đó ${fmt(Math.min(e.traVuot, e.noChuaNhapKho))}đ thuộc phiếu chưa nhập kho xong, chưa có nợ trên sổ. Nếu đúng là trả trước, xác nhận «trả trước» rồi ghi lại.`
                        : `Số trả ${fmt(soTien)}đ vượt nợ còn lại ${fmt(Math.max(0, e.tongNo))}đ của ${ncc.name} (dư ${fmt(e.traVuot)}đ). Nếu đúng là trả trước, xác nhận «trả trước» rồi ghi lại.`,
                })
                return
            }
            if (e?.message === 'PAY_CONFLICT') {
                res.status(409).json({ success: false, error: 'Nợ của NCC này vừa đổi ở thao tác khác — CHƯA ghi gì cả. Tải lại rồi ghi lại.' })
                return
            }
            if (e?.code === 'PERIOD_LOCKED') { res.status(400).json({ success: false, error: e.message }); return }
            if (e?.message === 'KHONG_GHI_DUOC_SO') {
                res.status(500).json({ success: false, error: 'Không ghi được bút toán sổ cái cho khoản trả — CHƯA ghi gì cả (không phiếu chi, không gạch nợ). Thử lại; lặp lại thì chụp màn hình gửi hỗ trợ.' })
                return
            }
            throw e
        }
        if (!kq.daGhiTruoc) {
            donDemNcc(req)
            try {
                const u = await prisma.user.findUnique({ where: { id: req.user!.userId } })
                await prisma.auditLog.create({
                    data: {
                        userId: req.user!.userId, userName: u?.name || 'Admin',
                        action: 'pay_supplier_by_ncc', entity: 'Supplier', entityId: nccId,
                        details: JSON.stringify({ soTien, phieuChiId: kq.phieuChiId, gach: kq.gach.map((g: any) => ({ code: g.code, tra: g.tra })), truNgoaiPhieu: kq.truNgoaiPhieu, traTruoc: kq.traTruoc }),
                    },
                })
            } catch { /* nhật ký hỏng không được chặn việc đã làm xong */ }
        }
        res.json({ success: true, data: { ...kq, gach: (kq.gach || []).map((g: any) => ({ code: g.code, tra: g.tra })), kvDatLai: await kvSeDatLai() } })
    } catch (err: any) {
        console.error('POST /import-receipts/tra-theo-ncc lỗi:', moTaLoi(err))
        res.status(500).json({ success: false, error: 'Không ghi được khoản trả — CHƯA ghi gì cả, thử lại. Nếu lặp lại, chụp màn hình gửi hỗ trợ.' })
    }
})

router.get('/', authMiddleware, requirePermission('import.view', 'inventory.view', 'payment_due.view', 'suppliers.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const branchId = getBranchId(req)
        const {
            search, status, dateFrom, dateTo, supplierId, payment, vat, amountMin, amountMax,
            page = '1', pageSize = '20',
        } = req.query

        // Branch filter như các route khác: chi nhánh con chỉ thấy phiếu của mình
        const where: any = { ...getBranchFilter(req) }

        if (search) {
            // Không phân biệt hoa/thường (Postgres mặc định phân biệt) + tìm được cả
            // TÊN/SKU hàng hoá nằm trong phiếu, số hoá đơn VAT.
            const s = String(search).trim()
            const ci = { contains: s, mode: 'insensitive' as const }
            where.OR = [
                { code: ci },
                { supplierName: ci },
                { note: ci },
                { vatInvoiceNo: ci },
                { items: { some: { productName: ci } } },
                { items: { some: { productSku: ci } } },
            ]
        }
        if (status) where.status = String(status)
        if (supplierId) where.supplierId = String(supplierId)
        // Có/không hoá đơn VAT (tồn kho thuế)
        if (vat === 'true') where.hasVatInvoice = true
        if (vat === 'false') where.hasVatInvoice = { not: true }
        // Công nợ NCC: phiếu legacy không có paymentStatus coi như đã trả đủ
        if (payment === 'unpaid') where.paymentStatus = { in: ['unpaid', 'partial'] }
        // paymentStatus là cột NOT NULL default 'paid' → KHÔNG được so với null
        // (Prisma ném ValidationError, cả endpoint 500).
        if (payment === 'paid') where.paymentStatus = 'paid'
        // Khoảng tiền theo tổng phiếu — bỏ qua giá trị không phải số (NaN lọt vào
        // filter Prisma làm nổ query → 500).
        const numOrNull = (v: any) => {
            const n = parseFloat(String(v))
            return Number.isFinite(n) ? n : null
        }
        const minVal = amountMin ? numOrNull(amountMin) : null
        const maxVal = amountMax ? numOrNull(amountMax) : null
        if (minVal !== null || maxVal !== null) {
            where.totalCost = {}
            if (minVal !== null) where.totalCost.gte = minVal
            if (maxVal !== null) where.totalCost.lte = maxVal
        }
        // Khoảng ngày: ưu tiên ngày nhập trên phiếu (transactionDate = ngày hoá đơn),
        // phiếu cũ không có thì rơi về createdAt. FE gửi ISO datetime đã tính theo giờ VN.
        if (dateFrom || dateTo) {
            const range: any = {}
            const dOrNull = (v: any) => { const d = new Date(String(v)); return isNaN(d.getTime()) ? null : d }
            const gte = dateFrom ? dOrNull(dateFrom) : null
            const lte = dateTo ? dOrNull(dateTo) : null
            if (gte) range.gte = gte
            if (lte) range.lte = lte
            if (gte || lte) {
                where.AND = [...(where.AND || []), {
                    OR: [
                        { transactionDate: range },
                        { transactionDate: null, createdAt: range },
                    ],
                }]
            }
        }

        const pageNum = Math.max(1, parseInt(String(page)) || 1)
        const size = Math.max(1, Math.min(100, parseInt(String(pageSize)) || 20))
        const skip = (pageNum - 1) * size

        const whereNoStatus: any = { ...where }
        delete whereNoStatus.status

        // TUẦN TỰ, không Promise.all: 5 truy vấn song song = 1 lượt tải trang ôm 5
        // kết nối trong pool per-store nhỏ (PRISMA_POOL_SIZE=8) → trùng cron là cạn
        // pool, 500 hàng loạt (sự cố 29/07). Chậm thêm ~200ms, đổi lấy ổn định.
        const total = await prisma.importReceipt.count({ where })
        const receipts = await prisma.importReceipt.findMany({
            where,
            include: { items: true },
            orderBy: { createdAt: 'desc' },
            skip,
            take: size,
        })
        // Tổng hợp trên TOÀN BỘ filter (không chỉ trang) cho KPI/donut/top NCC
        // Donut trạng thái phải bỏ chính filter status ra, nếu không chọn "Nháp"
        // là 3 ô còn lại về 0 (nhìn như mất dữ liệu).
        const statusGroups = await prisma.importReceipt.groupBy({ by: ['status'], where: whereNoStatus, _count: true })
        const completedAgg = await prisma.importReceipt.aggregate({ where: { ...where, status: 'completed' }, _sum: { totalCost: true }, _count: true })
        const topSup = await prisma.importReceipt.groupBy({
            by: ['supplierName'], where: { ...where, status: 'completed' },
            _sum: { totalCost: true }, orderBy: { _sum: { totalCost: 'desc' } }, take: 5,
        })
        /* CÒN NỢ NCC trong phạm vi lọc (03/12/2026, thẻ «Còn nợ NCC» của trang Nhập hàng): phiếu đã nhập kho chưa
         * trả đủ. Nháp/huỷ không phải nợ — cùng luật lib/congNoNcc.ts. Bỏ lọc trạng thái/công nợ của người dùng để
         * thẻ không về 0 khi đang xem tab «Nháp». Phiếu cũ 'paid' + paidAmount 0 = ĐÃ TRẢ ĐỦ nên không lọt vào. */
        const noAgg = await prisma.importReceipt.aggregate({
            where: { ...whereNoStatus, status: { notIn: ['draft', 'cancelled'] }, paymentStatus: { in: ['unpaid', 'partial'] } },
            _sum: { totalCost: true, paidAmount: true }, _count: true,
        })

        const byStatus: Record<string, number> = Object.fromEntries(statusGroups.map((g: any) => [g.status, g._count]))
        const completedValue = completedAgg._sum.totalCost || 0
        const summary = {
            conNo: {
                so: noAgg._count || 0,
                tien: Math.max(0, Math.round((noAgg._sum.totalCost || 0) - (noAgg._sum.paidAmount || 0))),
            },
            processing: byStatus['processing'] || 0,
            // Đếm thô theo từng trạng thái (chip «Trả một phần» / «Đã trả hết» cần tách riêng hai trạng thái trả hàng)
            theoTrangThai: byStatus,
            total,
            draft: byStatus['draft'] || 0,
            completed: byStatus['completed'] || 0,
            cancelled: byStatus['cancelled'] || 0,
            returned: (byStatus['returned'] || 0) + (byStatus['partial_return'] || 0),
            totalValue: completedValue,
            avgValue: completedAgg._count ? Math.round(completedValue / completedAgg._count) : 0,
            topSuppliers: topSup.map((t: any) => ({ name: t.supplierName || 'Không có NCC', value: t._sum.totalCost || 0 })),
        }

        res.json({
            success: true,
            data: {
                summary,
                items: receipts.map(r => ({
                    ...r,
                    createdAt: r.createdAt.toISOString(),
                    // Ngày theo GIỜ VN: hạn suy lưu 00:00 VN (= 17:00Z hôm trước) — cắt chuỗi UTC ra sớm một ngày
                    importDate: (r as any).transactionDate ? ngayVN((r as any).transactionDate) : null,
                    transactionDate: (r as any).transactionDate?.toISOString() || r.createdAt.toISOString(),
                    dueDate: (r as any).dueDate ? ngayVN((r as any).dueDate) : null,
                    updatedAt: r.updatedAt.toISOString(),
                    // returnedQtyMap: productId -> returnedQuantity (stored directly on items)
                    returnedQtyMap: Object.fromEntries(
                        (r.items || []).map((i: any) => [i.productId, i.returnedQuantity ?? 0])
                    ),
                })),
                total,
                page: pageNum,
                pageSize: size,
                totalPages: Math.ceil(total / size),
            },
        })
    } catch (err) {
        console.error('Get import receipts error:', err)
        res.status(500).json({ success: false, error: 'Không đọc được danh sách phiếu nhập — thử tải lại trang' })
    }
})

// GET /api/import-receipts/:id
router.get('/:id', authMiddleware, requirePermission('import.view', 'inventory.view', 'payment_due.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const branchId = getBranchId(req)
        const receipt = await prisma.importReceipt.findUnique({
            where: { id: String(req.params.id) },
            include: { items: true },
        })

        if (!receipt) {
            res.status(404).json({ success: false, error: 'Not found' })
            return
        }

        // Branch ownership: prevent reading another branch's receipt by id
        if (!canAccessBranch(req, receipt.branchId)) {
            res.status(404).json({ success: false, error: 'Not found' })
            return
        }

        // returnedQtyMap built from returnedQuantity field directly on items
        const returnedQtyMap: Record<string, number> = Object.fromEntries(
            receipt.items.map(i => [i.productId, (i as any).returnedQuantity ?? 0])
        )
        res.json({
            success: true,
            data: { ...receipt, createdAt: receipt.createdAt.toISOString(), updatedAt: receipt.updatedAt.toISOString(), returnedQtyMap },
        })
    } catch (err) {
        console.error('Get import receipt error:', err)
        res.status(500).json({ success: false, error: 'Không đọc được phiếu nhập — thử tải lại trang' })
    }
})

// POST /api/import-receipts
router.post('/', authMiddleware, requirePermission('import.create'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const branchId = getBranchId(req)
        const { items: dongGui, ...receiptData } = req.body
        const user = (req as any).user

        /* MÃ ĐÃ GỘP → mã đích TRƯỚC mọi phép tính tiền/tồn (30/10/2026 — chủ shop:
         * "đã gộp mà khi nhập … không quy đổi"): 1 vỉ EDH-CBZ010-E2 = 5 cái SP000197,
         * đơn giá ÷5, thành tiền giữ nguyên. Không đổi thì hàng kẹt ở mã gộp. */
        let items: any[]
        let daDoi: DaQuyDoi[] = []
        try {
            ({ items, daDoi } = await quyDoiDongMaGop(prisma, dongGui))
        } catch (e: any) {
            if (e instanceof LoiQuyDoiMaGop) return res.status(400).json({ success: false, error: e.message, code: 'QUY_DOI_MA_GOP' })
            throw e
        }

        /* Chặn trùng số hoá đơn TRƯỚC khi làm bất cứ việc gì khác: phiếu nhập
         * đụng vào tồn kho, giá vốn và bút toán, nên phát hiện muộn là phải gỡ
         * cả chuỗi. */
        const trung = await timPhieuTrungSoHoaDon(prisma, {
            vatInvoiceNo: receiptData?.vatInvoiceNo,
            supplierId: receiptData?.supplierId,
            supplierName: receiptData?.supplierName,
        })
        if (trung) {
            const oDau = trung.cungNcc
                ? 'đã dùng cho nhà cung cấp này'
                : `đã dùng ở phiếu của nhà cung cấp "${trung.supplierName || 'không ghi tên'}"`
            return res.status(400).json({
                success: false,
                error: `Số hoá đơn "${receiptData.vatInvoiceNo}" ${oDau} — phiếu ${trung.code}. `
                    + 'Nhập trùng số hoá đơn là khai trùng thuế GTGT được khấu trừ và trùng chi phí được trừ — cơ quan thuế đối chiếu ra ngay vì bên bán chỉ phát hành một tờ. '
                    + (trung.cungNcc
                        ? 'Kiểm tra lại số trên hoá đơn, hoặc mở phiếu cũ nếu đây là cùng một lần nhập.'
                        : 'Nếu đây là hoá đơn của một nhà cung cấp KHÁC trùng số, hãy chọn nhà cung cấp cho phiếu này rồi lưu lại.'),
                code: 'TRUNG_SO_HOA_DON',
                phieuTrung: trung.code,
                nccPhieuTrung: trung.supplierName ?? null,
                cungNcc: trung.cungNcc,
            })
        }

        // Fetch actual user name from DB
        const dbUser = await prisma.user.findUnique({ where: { id: user.userId || user.id } })
        const userName = dbUser?.name || user.email || 'Unknown'

        // Mã NH-YYYYMMDD-XXX theo NGÀY VN — bản cũ lấy ngày UTC: phiếu lập 0–7 giờ sáng mang ngày hôm trước
        const dateStr = ngayVN().replace(/-/g, '')
        const code = await nextCode(prisma, 'importReceiptNHCodeSeq', `NH-${dateStr}`, 3, '-', 'ImportReceipt', 'code')

        // Ưu tiên item.total do client gửi (= cột "Thành tiền" trên hoá đơn đầu vào,
        // đã làm tròn chuẩn) — tự nhân SL × đơn giá sẽ lệch vài đồng khi đơn giá lẻ. Dòng tặng 0đ: xem thanhTienDong.
        const lineTotal = thanhTienDong
        const totalCost = items.reduce((sum: number, item: any) => sum + lineTotal(item), 0)

        // GIÁ VỐN = giá nhập + PHÂN BỔ chi phí cấp phiếu theo tỷ trọng thành tiền.
        // VAT đầu vào: HKD/cá nhân (không khấu trừ) → tính vào giá vốn; CÔNG TY
        // (kê khai khấu trừ) → KHÔNG — VAT tách riêng đi TK 1331 bù trừ 33311.
        const _bt = (await prisma.storeSettings.findFirst({ select: { businessType: true } }).catch(() => null))?.businessType || 'company'
        const _vatIntoCost = _bt === 'household' || _bt === 'individual'
        const extraCosts = (_vatIntoCost ? (Number(receiptData.vatAmount) || 0) : 0)
            + (Number(receiptData.shippingFee) || 0)
            + (Number(receiptData.importTax) || 0) + (Number(receiptData.otherFees) || 0)
            - (Number(receiptData.totalDiscount) || 0)
        const landedUnitCost = (item: any) => {
            const lt = lineTotal(item)
            const allocated = totalCost > 0 ? extraCosts * (lt / totalCost) : 0
            const qty = item.quantity || 1
            return Math.round((lt + allocated) / qty)
        }
        const totalItems = items.reduce((sum: number, item: any) => sum + item.quantity, 0)

        // Điều khoản thanh toán mặc định của NCC — chỉ tra khi phiếu KHÔNG tự ghi hạn.
        let hanTraTuNcc: Date | null = hanTraGoTay(receiptData.dueDate)
        let nhanDieuKhoanNcc: string | null = null
        if (!hanTraTuNcc && receiptData.supplierId) {
            const ncc = await (prisma as any).supplier.findUnique({
                where: { id: String(receiptData.supplierId) },
                select: { paymentTermType: true, paymentTermDays: true, paymentTermDom: true, paymentTermMonthOffset: true, paymentTerms: true },
            }).catch(() => null)
            /* Quy tắc ĐẦY ĐỦ của NCC (net/dom/eom, 18/08/2026 chiều) — bản ghi cũ chỉ có
             * paymentTermDays được hiểu là net. Ngày tính theo GIỜ VN. Không quy tắc → trống. */
            const quyTac = quyTacTuSupplier(ncc)
            // Tính từ NGÀY CHỨNG TỪ của phiếu (importDate/transactionDate), không phải lúc bấm lưu — phiếu nhập
            // lùi ngày (hàng nhận 01/08, ghi 18/08, NCC net-30) phải ra hạn 31/08 chứ không phải 17/09; cùng luật
            // với /payment-due suy sống (rà soát độc lập 19/08/2026).
            const ngayChungTu = receiptData.importDate ? new Date(receiptData.importDate) : (receiptData.transactionDate ? new Date(receiptData.transactionDate) : new Date())
            hanTraTuNcc = tinhHanTraTheoQuyTac(isNaN(ngayChungTu.getTime()) ? new Date() : ngayChungTu, null, quyTac)
            nhanDieuKhoanNcc = ncc?.paymentTerms || nhanQuyTac(quyTac) || null
        }

        // Công nợ NCC: client gửi paidAmount (số đã trả NCC). Không gửi → coi như
        // trả đủ (giữ nguyên hành vi cũ, không phát sinh nợ ảo).
        const paidAmount = receiptData.paidAmount !== undefined && receiptData.paidAmount !== null
            ? Math.min(Math.max(0, Number(receiptData.paidAmount) || 0), totalCost)
            : totalCost
        const paymentStatus = paidAmount >= totalCost ? 'paid' : (paidAmount > 0 ? 'partial' : 'unpaid')

        /* PHIẾU + TỒN KHO TRONG MỘT TRANSACTION (03/12/2026). Bản cũ tạo phiếu 'completed' trước rồi mới cộng
         * tồn từng dòng, kho main mirror kiểu `.catch(console.error)`: gãy ở dòng 30/64 là phiếu nói «đã nhập»
         * mà 34 mã chưa vào kho, và WarehouseStock lệch Product.stock trong im lặng. Nay tất cả hoặc không gì;
         * tồn đi qua adjustSellableStock (Product.stock + kho main + webhook). Pool prod 1 kết nối ⇒ trong khối
         * chỉ dùng tx, mọi thứ đọc từ prisma ngoài đã đọc xong ở trên. */
        const phuongPhapGia = (receiptData.status || 'draft') === 'completed' ? await getCostPriceMethod(prisma as any) : null
        const receipt = await prisma.$transaction(async (tx: any) => {
        const r0 = await tx.importReceipt.create({ data: { code,
                branchId: branchId || null, // gắn chi nhánh của phiếu — thiếu sẽ khiến branch filter/canAccessBranch không có tác dụng
                supplierId: receiptData.supplierId || null,
                supplierName: receiptData.supplierName || null,
                totalCost,
                totalItems,
                status: receiptData.status || 'draft',
                paidAmount,
                paymentStatus,
                /* Hạn trả: phiếu tự ghi thì giữ; không ghi mà NCC có điều khoản
                 * (Supplier.paymentTermDays) thì suy = ngày nhập + số ngày; cả hai
                 * đều không có thì để trống. Xem lib/dieuKhoanThanhToan.ts. */
                dueDate: hanTraTuNcc,
                paymentTerm: receiptData.paymentTerm || nhanDieuKhoanNcc || null,
                // Có hoá đơn VAT đầu vào → mới tính vào tồn kho thuế. Client gửi cờ;
                // không gửi thì suy từ có tiền thuế GTGT (vatAmount > 0).
                hasVatInvoice: receiptData.hasVatInvoice !== undefined
                    ? Boolean(receiptData.hasVatInvoice)
                    : Number(receiptData.vatAmount) > 0,
                vatInvoiceNo: receiptData.vatInvoiceNo || null,
                // Chi phí cấp phiếu — phân bổ vào GIÁ VỐN (không sửa giá nhập từng dòng)
                vatAmount: Number(receiptData.vatAmount) || 0,
                shippingFee: Number(receiptData.shippingFee) || 0,
                importTax: Number(receiptData.importTax) || 0,
                otherFees: Number(receiptData.otherFees) || 0,
                totalDiscount: Number(receiptData.totalDiscount) || 0,
                note: receiptData.note || null,
                userId: user.userId || user.id,
                userName,
                transactionDate: receiptData.importDate ? new Date(receiptData.importDate) : (receiptData.transactionDate ? new Date(receiptData.transactionDate) : null),
                items: {
                    create: items.map((item: any) => ({
                        productId: item.productId,
                        productName: item.productName,
                        productSku: item.productSku,
                        quantity: item.quantity,
                        costPrice: item.costPrice,
                        // Chiết khấu dòng (tiền) — trước đây bị bỏ, phiếu in/đối chiếu không biết vì sao thành tiền < SL × giá
                        discount: Math.max(0, Number(item.discount) || 0),
                        total: lineTotal(item),
                    })),
                },
            },
            include: { items: true },
        })

        // Nhập kho ngay (không qua nháp): cộng tồn + giá vốn + thẻ kho, cùng transaction với phiếu
        if (r0.status === 'completed') {
            await nhapKhoCacDong(tx, {
                code, branchId: branchId || null,
                supplierId: receiptData.supplierId || null, supplierName: receiptData.supplierName || null,
                dongs: r0.items, giaVonDong: landedUnitCost, method: phuongPhapGia,
                userId: user.userId || user.id || null, userName, daDoi,
            })
        }
        return r0
        }, { timeout: 60000, maxWait: 15000 })   // mặc định 5 giây không đủ cho phiếu 50–60 dòng

        /* Ghi sổ kế toán NGAY khi phiếu đã hoàn tất (Nợ 156 + 1331 / Có 331, và
         * phần trả ngay Nợ 331 / Có 111). Phiếu nháp chưa phải nghiệp vụ nên
         * không ghi. Ghi sổ hỏng KHÔNG chặn phiếu (hàng đã vào kho thật) nhưng phải NÓI RA:
         * bản cũ `.catch(() => { })` rỗng ⇒ kho có hàng, sổ không có, không ai biết (03/12/2026). */
        const canhBaoSo: string | null = receipt.status === 'completed'
            ? await ghiSoPhieuNhap(prisma, receipt, { branchId: receipt.branchId || branchId || null, userId: user.userId || user.id || null, vatKhauTru: !_vatIntoCost })
            : null
        donDemNcc(req)

        res.status(201).json({
            success: true,
            data: {
                ...receipt,
                createdAt: receipt.createdAt.toISOString(),
                importDate: (receipt as any).transactionDate ? ngayVN((receipt as any).transactionDate) : null,
                updatedAt: receipt.updatedAt.toISOString(),
                // Dòng nào đã đổi từ mã gộp sang mã đích — giao diện báo cho người nhập biết
                quyDoiMaGop: daDoi,
                canhBaoSo,
            },
        })

        // Webhook đầu ra: nhập hàng (post-response, enrich thông tin NCC — gated)
        if (webhooksActive()) {
            try {
                let payload: any = importPayload(receipt)
                if (receipt.supplierId) {
                    const sup = await prisma.supplier.findUnique({ where: { id: receipt.supplierId }, select: { code: true, phone: true, contactName: true } }).catch(() => null)
                    if (sup) payload = { ...payload, supplierCode: sup.code, supplierPhone: sup.phone, supplierContact: sup.contactName }
                }
                emitEntityEvent(prisma, 'import.created', payload, req.user?.storeSchema).catch(() => { })
            } catch { /* webhook không ảnh hưởng phiếu nhập */ }
        }
    } catch (err) {
        console.error('Create import receipt error:', err)
        res.status(500).json({ success: false, error: 'Không tạo được phiếu nhập — tải lại trang xem phiếu đã ghi chưa rồi mới tạo lại' })
    }
})

// PUT /api/import-receipts/:id/complete — Confirm receipt (draft → completed)
router.put('/:id/complete', authMiddleware, requirePermission('import.confirm', 'import.edit'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const branchId = getBranchId(req)
        const receipt = await prisma.importReceipt.findUnique({
            where: { id: String(req.params.id) },
            include: { items: true },
        })

        if (!receipt || !canAccessBranch(req, receipt.branchId)) { res.status(404).json({ success: false, error: 'Không tìm thấy phiếu nhập — có thể đã bị xoá' }); return }
        if (receipt.status !== 'draft') {
            const vi: Record<string, string> = {
                processing: 'Phiếu đang được xác nhận ở một thao tác khác — tải lại trang sau vài giây.',
                completed: 'Phiếu đã nhập kho rồi — tải lại trang.',
                partial_return: 'Phiếu đã nhập kho rồi — tải lại trang.',
                returned: 'Phiếu đã nhập kho rồi — tải lại trang.',
                cancelled: 'Phiếu đã huỷ — không xác nhận nhập kho được.',
            }
            res.status(409).json({ success: false, error: vi[receipt.status] || 'Chỉ phiếu nháp mới xác nhận nhập kho được.' })
            return
        }

        /* Nháp lập TRƯỚC khi có quy đổi (hoặc AI agent lập) có thể còn dòng trỏ vào
         * MÃ ĐÃ GỘP → đổi sang mã đích và SỬA LUÔN dòng phiếu (trong transaction bên dưới), để phiếu,
         * thẻ kho và tồn kho thuế cùng nói một mã. Không đổi được thì phiếu vẫn là nháp. */
        let dongs: any[] = receipt.items
        let daDoiNhap: DaQuyDoi[] = []
        try {
            ({ items: dongs, daDoi: daDoiNhap } = await quyDoiDongMaGop(prisma, receipt.items))
        } catch (e: any) {
            if (e instanceof LoiQuyDoiMaGop) { res.status(400).json({ success: false, error: e.message, code: 'QUY_DOI_MA_GOP' }); return }
            throw e
        }

        const user = (req as any).user
        const dbUser = await prisma.user.findUnique({ where: { id: user.userId || user.id } })
        const userName = dbUser?.name || user.email || 'Unknown'

        // Update stock for each item + log inventory transactions
        const method = await getCostPriceMethod(prisma as any)
        // GIÁ VỐN = giá nhập + phân bổ chi phí cấp phiếu theo tỷ trọng thành tiền —
        // như đường tạo phiếu. VAT: chỉ HKD/cá nhân mới tính vào giá vốn; công ty
        // kê khai khấu trừ thì VAT tách riêng (TK 1331), không vào giá vốn.
        const rAny: any = receipt
        /* Đọc hỏng KHÔNG được mặc định 'company': hộ kinh doanh mà rơi nhầm nhánh này thì VAT
         * không vào giá vốn ⇒ giá vốn thấp giả, và con số đó được GHI CỨNG vào tồn kho, sai vĩnh
         * viễn cho tới khi ai đó phát hiện. Thà hỏng lộ ra ngay (20/08/2026). */
        const _bt2 = (await prisma.storeSettings.findFirst({ select: { businessType: true } }))?.businessType || 'company'
        const _vatIntoCost2 = _bt2 === 'household' || _bt2 === 'individual'
        const cExtra = (_vatIntoCost2 ? (Number(rAny.vatAmount) || 0) : 0)
            + (Number(rAny.shippingFee) || 0)
            + (Number(rAny.importTax) || 0) + (Number(rAny.otherFees) || 0)
            - (Number(rAny.totalDiscount) || 0)
        // Thành tiền ĐÃ LƯU của dòng (dòng tặng 0đ là 0 thật, không lùi về SL × giá)
        const cTotal = dongs.reduce((s: number, it: any) => s + thanhTienDaLuu(it), 0)
        const landedUnit = (it: any) => {
            const lt = thanhTienDaLuu(it)
            const alloc = cTotal > 0 ? cExtra * (lt / cTotal) : 0
            return Math.round((lt + alloc) / (it.quantity || 1))
        }

        /* XÁC NHẬN = MỘT TRANSACTION (03/12/2026). Bản cũ: giành 'processing' → cộng tồn từng dòng → đặt
         * 'completed', mỗi bước một lệnh rời. Gãy giữa chừng thì phiếu KẸT 'processing' (giao diện hiện «Nháp»
         * không nút nào bấm được) với một nửa số mã đã cộng tồn; kho main mirror `.catch(console.error)`.
         * Nay giành trạng thái NGAY TRONG transaction (khoá dòng: lượt bấm thứ hai đợi rồi thấy 0 dòng ⇒ 409),
         * hỏng thì mọi thứ quay về như chưa bấm — phiếu vẫn là nháp, bấm lại được. */
        let updated: any
        try {
            updated = await prisma.$transaction(async (tx: any) => {
                const claimed = await tx.importReceipt.updateMany({
                    where: { id: receipt.id, status: 'draft' },
                    data: { status: 'processing' },
                })
                if (claimed.count === 0) throw new Error('PHIEU_DA_XU_LY')
                // Dòng trỏ mã đã gộp ⇒ sửa sang mã đích (thành tiền giữ nguyên)
                for (const [i, cu] of receipt.items.entries()) {
                    const moi = dongs[i]
                    if (moi.productId === cu.productId) continue
                    await tx.importReceiptItem.update({
                        where: { id: cu.id },
                        data: { productId: moi.productId, productSku: moi.productSku, productName: moi.productName, quantity: moi.quantity, costPrice: moi.costPrice, total: moi.total },
                    })
                }
                await nhapKhoCacDong(tx, {
                    code: receipt.code, branchId: receipt.branchId ?? null,
                    supplierId: receipt.supplierId, supplierName: receipt.supplierName,
                    dongs, giaVonDong: landedUnit, method,
                    userId: user.userId || user.id || null, userName, daDoi: daDoiNhap,
                })
                return tx.importReceipt.update({
                    where: { id: receipt.id },
                    data: {
                        status: 'completed',
                        // Dòng đã quy đổi thì tổng số lượng đổi theo đơn vị mã đích (thành tiền giữ nguyên)
                        ...(daDoiNhap.length ? { totalItems: dongs.reduce((s: number, it: any) => s + (Number(it.quantity) || 0), 0) } : {}),
                    },
                    include: { items: true },
                })
            }, { timeout: 60000, maxWait: 15000 })
        } catch (e: any) {
            if (e?.message === 'PHIEU_DA_XU_LY') {
                res.status(409).json({ success: false, error: 'Phiếu vừa được xác nhận ở thao tác khác — tải lại trang.' })
                return
            }
            throw e
        }

        /* GHI SỔ khi xác nhận (03/12/2026) — trước đây CHỈ đường «nhập kho ngay» ghi bút toán, phiếu đi qua
         * nháp thì kho có hàng mà sổ không có (156/331 thiếu), phải chờ ai bấm «Ghi bù». paidAmount lúc này
         * chính là phần trả lúc lập phiếu: nháp không ghi trả được (rào ở /pay và /tra-nhom). */
        const canhBaoSo = await ghiSoPhieuNhap(prisma, updated, { branchId: updated.branchId ?? null, userId: user.userId || user.id || null, vatKhauTru: !_vatIntoCost2 })
        donDemNcc(req)

        res.json({
            success: true,
            data: { ...updated, createdAt: updated.createdAt.toISOString(), updatedAt: updated.updatedAt.toISOString(), quyDoiMaGop: daDoiNhap, canhBaoSo },
        })
    } catch (err) {
        console.error('Complete import receipt error:', err)
        res.status(500).json({ success: false, error: 'Không xác nhận được phiếu — phiếu vẫn là nháp, thử lại. Nếu lặp lại, chụp màn hình gửi hỗ trợ.' })
    }
})

// PUT /api/import-receipts/:id/cancel
/* HUỶ PHIẾU (03/12/2026). Nháp: chỉ đổi trạng thái như trước. Phiếu ĐÃ NHẬP KHO: trước đây trả
 * «Only drafts can be cancelled» — trong khi màn «phiếu trùng số hoá đơn» bảo người dùng «huỷ phiếu sau,
 * huỷ sẽ tự trừ lại tồn kho và đảo bút toán». Nay làm đúng lời đó: trừ lại tồn (không kẹp 0), đảo bút
 * toán, phiếu ở lại với trạng thái 'cancelled' để còn đối chiếu (khác Xoá là mất hẳn). */
router.put('/:id/cancel', authMiddleware, requirePermission('import.cancel'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const receipt = await prisma.importReceipt.findUnique({ where: { id: String(req.params.id) }, include: { items: true } })
        if (!receipt || !canAccessBranch(req, receipt.branchId)) { res.status(404).json({ success: false, error: 'Không tìm thấy phiếu nhập — có thể đã bị xoá' }); return }
        if (receipt.status === 'cancelled') { res.status(409).json({ success: false, error: 'Phiếu đã huỷ rồi — tải lại trang.' }); return }

        let canhBaoSo: string | null = null
        if (receipt.status === 'draft') {
            const w = await prisma.importReceipt.updateMany({ where: { id: receipt.id, status: 'draft' }, data: { status: 'cancelled' } })
            if (w.count === 0) { res.status(409).json({ success: false, error: 'Phiếu vừa được xử lý ở thao tác khác — tải lại trang.' }); return }
        } else {
            const chan = await chanDaoPhieu(prisma, receipt, 'huỷ')
            if (chan) { res.status(chan.status).json({ success: false, error: chan.error }); return }
            const user = (req as any).user
            const dbUser = await prisma.user.findUnique({ where: { id: user.userId || user.id }, select: { name: true } }).catch(() => null)
            try {
                ({ canhBaoSo } = await daoPhieuDaNhapKho(prisma, receipt, 'huy', { userId: user.userId || user.id || null, userName: dbUser?.name || user.email || 'Không rõ' }))
            } catch (e: any) {
                if (e?.message === 'PHIEU_DA_DOI') { res.status(409).json({ success: false, error: 'Phiếu vừa được xử lý ở thao tác khác — tải lại trang.' }); return }
                throw e
            }
        }
        donDemNcc(req)
        const updated = await prisma.importReceipt.findUnique({ where: { id: receipt.id }, include: { items: true } })
        res.json({
            success: true,
            data: updated
                ? { ...updated, createdAt: updated.createdAt.toISOString(), updatedAt: updated.updatedAt.toISOString(), canhBaoSo }
                : { id: receipt.id, status: 'cancelled', canhBaoSo },
        })
    } catch (err) {
        console.error('Cancel import receipt error:', moTaLoi(err))
        res.status(500).json({ success: false, error: 'Không huỷ được phiếu — chưa thay đổi gì, thử lại.' })
    }
})

// PUT /api/import-receipts/:id/vat-invoice — đánh dấu phiếu CÓ/KHÔNG hoá đơn VAT.
// Body: { hasVatInvoice: boolean, vatInvoiceNo?: string }. Chỉ phiếu có hoá đơn
// VAT mới tính vào TỒN KHO THUẾ (gate xuất hoá đơn bán).
router.put('/:id/vat-invoice', authMiddleware, requirePermission('import.edit'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const has = Boolean(req.body?.hasVatInvoice)

        /* Cửa thứ hai: gán số hoá đơn cho phiếu đã tạo. Chặn ở mỗi cửa tạo phiếu
         * là bịt được một nửa — người dùng vẫn gõ trùng được qua đường này. */
        if (has && String(req.body?.vatInvoiceNo || '').trim()) {
            const hienTai = await prisma.importReceipt.findUnique({
                where: { id: String(req.params.id) },
                select: { supplierId: true, supplierName: true },
            }).catch(() => null)
            const trung = await timPhieuTrungSoHoaDon(prisma, {
                vatInvoiceNo: req.body.vatInvoiceNo,
                supplierId: hienTai?.supplierId,
                supplierName: hienTai?.supplierName,
                boQuaId: String(req.params.id),
            })
            if (trung) {
                return res.status(400).json({
                    success: false,
                    error: `Số hoá đơn "${req.body.vatInvoiceNo}" đã dùng cho nhà cung cấp này ở phiếu ${trung.code}. `
                        + 'Nhập trùng là khai trùng thuế GTGT được khấu trừ và trùng chi phí được trừ.',
                    code: 'TRUNG_SO_HOA_DON',
                    phieuTrung: trung.code,
                })
            }
        }

        const updated = await prisma.importReceipt.update({
            where: { id: String(req.params.id) },
            data: { hasVatInvoice: has, vatInvoiceNo: has ? (req.body?.vatInvoiceNo || null) : null },
        })
        res.json({ success: true, data: { id: updated.id, hasVatInvoice: updated.hasVatInvoice, vatInvoiceNo: updated.vatInvoiceNo } })
    } catch (err) {
        console.error('Set VAT invoice flag error:', err)
        res.status(500).json({ success: false, error: 'Không lưu được thông tin hoá đơn VAT — thử lại' })
    }
})

// PUT /api/import-receipts/:id/pay — Trả tiền NCC cho phiếu nhập (một phần hoặc đủ)
// Body: { amount?: number } — không gửi amount = trả nốt phần còn lại.
router.put('/:id/pay', authMiddleware, requirePermission('import.edit', 'cashflow.create_expense'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const receipt = await prisma.importReceipt.findUnique({ where: { id: String(req.params.id) } })
        if (!receipt) { res.status(404).json({ success: false, error: 'Không tìm thấy phiếu nhập — có thể đã bị xoá' }); return }
        if (!canAccessBranch(req, receipt.branchId)) { res.status(404).json({ success: false, error: 'Không tìm thấy phiếu nhập — có thể đã bị xoá' }); return }
        if (receipt.status === 'cancelled') {
            res.status(400).json({ success: false, error: 'Phiếu đã hủy — không thể thanh toán' })
            return
        }
        /* NHÁP KHÔNG GHI TRẢ (03/12/2026). Nháp chưa nhập kho thì chưa có nợ trên sổ; trả ở đây sinh phiếu chi
         * EXP-…, rồi lúc «Xác nhận nhập» bút toán IMPPAY- lại lấy paidAmount (đã gồm khoản này) ⇒ ghi chi HAI lần.
         * Giao diện chỉ mời trả ở phiếu đã nhập kho; rào này chặn các đường gọi API khác. */
        if (receipt.status === 'draft' || receipt.status === 'processing') {
            res.status(400).json({ success: false, error: 'Phiếu còn là nháp — bấm «Xác nhận nhập kho» trước rồi mới ghi trả tiền NCC' })
            return
        }

        const paid = (receipt as any).paymentStatus === 'paid' ? receipt.totalCost : ((receipt as any).paidAmount ?? 0)
        const remaining = Math.max(0, receipt.totalCost - paid)
        if (remaining <= 0) {
            res.status(400).json({ success: false, error: 'Phiếu đã thanh toán đủ' })
            return
        }

        const rawAmount = req.body?.amount
        const payAmount = rawAmount !== undefined && rawAmount !== null ? Number(rawAmount) : remaining
        if (!Number.isFinite(payAmount) || payAmount <= 0) {
            res.status(400).json({ success: false, error: 'Số tiền thanh toán không hợp lệ' })
            return
        }
        if (payAmount > remaining) {
            res.status(400).json({ success: false, error: `Số tiền vượt quá nợ còn lại (${remaining})` })
            return
        }

        /* NGÀY TRẢ (chủ shop 07/09/2026). Trước đây phiếu chi và bút toán luôn lấy
         * `new Date()` — hôm qua chuyển khoản, hôm nay mới vào ghi thì sổ quỹ lệch
         * ngày và đối chiếu sao kê không khớp.
         *
         * Hai rào bắt buộc:
         *  · KHÔNG cho ghi ngày TƯƠNG LAI — tiền chưa đi mà sổ đã ghi chi.
         *  · Kỳ đã KHOÁ SỔ thì chặn NGAY Ở ĐÂY, đừng để ghi trả xong mới vỡ ở bước
         *    bút toán: lúc đó phiếu nhập đã trừ nợ mà sổ quỹ không có khoản chi. */
        let ngayTra = new Date()
        if (req.body?.ngayTra) {
            const t = new Date(String(req.body.ngayTra))
            if (isNaN(t.getTime())) { res.status(400).json({ success: false, error: 'Ngày thanh toán không đọc được' }); return }
            // Cho lệch tối đa 1 ngày về tương lai để không cãi nhau vì lệch múi giờ
            if (t.getTime() > Date.now() + 86_400_000) {
                res.status(400).json({ success: false, error: 'Không ghi được ngày thanh toán ở tương lai.' })
                return
            }
            ngayTra = t
        }
        try {
            const { khoaSoChan } = await import('../lib/periodLock')
            const khoa = await khoaSoChan(prisma, receipt.branchId || null, ngayButToan(ngayTra))   // ngày VN, cùng thước bút toán chi
            if (khoa) {
                res.status(400).json({
                    success: false,
                    error: `Kỳ kế toán đã khoá sổ đến ${(khoa as any).lockDate} — không ghi được khoản chi vào ngày ${ngayButToan(ngayTra)}. Chọn ngày khác hoặc mở khoá sổ.`,
                })
                return
            }
        } catch (e: any) {
            /* Không đọc được khoá sổ thì KHÔNG được coi như "không khoá" — đọc hỏng
             * khác hẳn không có. Chặn lại và nói ra. */
            if (e?.code === 'PERIOD_LOCKED') { res.status(400).json({ success: false, error: e.message }); return }
            console.error('[tra-ncc] không đọc được khoá sổ:', moTaLoi(e))
            res.status(500).json({ success: false, error: 'Không kiểm được khoá sổ — chưa ghi gì cả, thử lại.' })
            return
        }

        // Chống race đọc-cộng-ghi: 2 request /pay đồng thời cùng đọc paidAmount cũ sẽ
        // mất 1 lần trả hoặc trả vượt totalCost. Gói vào $transaction, đọc lại phiếu
        // bên trong, kiểm tra paid + số trả <= totalCost, và ghi bằng khóa lạc quan
        // theo paidAmount cũ (updateMany có điều kiện) — request thua nhận 409.
        let newPaid = 0
        let updated: any
        try {
            updated = await prisma.$transaction(async (tx) => {
                const fresh = await tx.importReceipt.findUnique({ where: { id: receipt.id } })
                if (!fresh || fresh.status === 'cancelled') throw new Error('PAY_CONFLICT')
                const freshPaid = (fresh as any).paymentStatus === 'paid' ? fresh.totalCost : ((fresh as any).paidAmount ?? 0)
                if (freshPaid + payAmount > fresh.totalCost) throw new Error('PAY_CONFLICT')
                newPaid = freshPaid + payAmount
                const write = await tx.importReceipt.updateMany({
                    where: { id: fresh.id, paidAmount: (fresh as any).paidAmount } as any,
                    data: {
                        paidAmount: newPaid,
                        paymentStatus: newPaid >= fresh.totalCost ? 'paid' : 'partial',
                    } as any,
                })
                if (write.count === 0) throw new Error('PAY_CONFLICT')
                return tx.importReceipt.findUnique({ where: { id: fresh.id }, include: { items: true } })
            })
        } catch (e: any) {
            if (e?.message === 'PAY_CONFLICT') {
                res.status(409).json({ success: false, error: 'Phiếu vừa được thanh toán bởi thao tác khác — vui lòng tải lại và thử lại' })
                return
            }
            throw e
        }
        if (!updated) { res.status(404).json({ success: false, error: 'Not found' }); return }

        // Mirror vào sổ chi (Expense) để sổ quỹ phản ánh dòng tiền ra — best-effort.
        // category 'supplier_payment' → auto-journal ghi Nợ 331/Có 11x (giảm phải
        // trả), KHÔNG vào chi phí 6428. paidBy quyết định vế Có 111 (cash) hay 112.
        const payBy = String(req.body?.paidBy || req.body?.method || 'cash').toLowerCase()
        /* TÀI KHOẢN CHUYỂN ĐI (30/08/2026, chủ shop: "chọn chuyển từ tài khoản
         * nào để mai này tra soát sao kê cho dễ"): phiếu chi gắn bankAccountId
         * thì đối chiếu sao kê e-banking lọc thẳng theo tài khoản được. Chỉ có
         * nghĩa với chuyển khoản; id lạ thì báo lỗi chứ không ghi bừa. */
        let bankAccountId: string | null = null
        if ((payBy === 'bank' || payBy === 'transfer') && req.body?.bankAccountId) {
            const tk = await (prisma as any).bankAccount.findUnique({
                where: { id: String(req.body.bankAccountId) }, select: { id: true },
            }).catch(() => null)
            if (!tk) {
                res.status(400).json({ success: false, error: 'Tài khoản ngân hàng không tồn tại — tải lại danh sách rồi chọn lại' })
                return
            }
            bankAccountId = tk.id
        }
        /* PHIẾU CHI + BÚT TOÁN đi cùng nhau (20/08/2026). Bản cũ tạo phiếu chi rồi ghi sổ ở lệnh
         * riêng với `.catch(() => { })` RỖNG: phiếu nhập ghi "đã trả", có phiếu chi, mà sổ không
         * có bút toán giảm 331 nào — sổ và kho tiền lệch nhau trong im lặng.
         * Vẫn để NGOÀI transaction thanh toán (khối đó dùng khoá lạc quan riêng), nhưng hỏng thì
         * phải kêu: phiếu nhập đã ghi trả rồi, người ta cần biết mà bù sổ. */
        let phieuChi: any = null
        let canhBaoSo: string | null = null
        try {
            phieuChi = await (prisma as any).$transaction(async (t: any) => {
                const pc = await t.expense.create({
                    data: {
                        description: `Trả tiền NCC ${receipt.supplierName || ''} - phiếu nhập ${receipt.code}`.trim(),
                        amount: payAmount,
                        category: 'supplier_payment',
                        paidBy: payBy === 'bank' || payBy === 'transfer' ? 'bank' : 'cash',
                        bankAccountId,
                        date: ngayTra,
                        branchId: receipt.branchId || null,
                    },
                })
                /* Ghi sổ ngay cho phiếu chi vừa tạo (Nợ 331 / Có 111|112 vì category là
                 * supplier_payment). CHỈ ghi qua đường phiếu chi này — thêm một bút toán
                 * PAYSUP-* nữa là ghi trùng, vì backfill cũng ghi theo EXP-<id>. */
                await postExpenseJournal(t, pc as any, {
                    branchId: receipt.branchId || null,
                    userId: (req as any).user?.userId || (req as any).user?.id || null,
                })
                return pc
            })
        } catch (e: any) {
            console.error(`[tra-ncc] Phiếu nhập ${receipt.code} ĐÃ ghi trả ${payAmount} nhưng KHÔNG tạo được phiếu chi + bút toán — sổ đang thiếu khoản chi này:`, moTaLoi(e))
            /* Nói ra cho người bấm (03/12/2026): bản cũ chỉ ghi log rồi trả 200, trang Hạn thanh toán báo
             * «phiếu chi đã vào sổ quỹ» — sai. Cùng khoá canhBaoSo với lệnh trả gộp. */
            canhBaoSo = `Đã ghi trả ${Math.round(payAmount).toLocaleString('vi-VN')}đ vào phiếu ${receipt.code}, nhưng CHƯA tạo được phiếu chi trong sổ quỹ (${moTaLoi(e)}). Vào Sổ quỹ ghi bù khoản chi này.`
        }
        donDemNcc(req)

        // Audit log (best-effort)
        try {
            const user = await prisma.user.findUnique({ where: { id: req.user!.userId } })
            await prisma.auditLog.create({
                data: {
                    userId: req.user!.userId,
                    userName: user?.name || 'Admin',
                    action: 'pay_supplier',
                    entity: 'ImportReceipt',
                    entityId: receipt.id,
                    details: JSON.stringify({ code: receipt.code, amount: payAmount, remaining: receipt.totalCost - newPaid }),
                },
            })
        } catch { }

        res.json({
            success: true,
            data: { ...updated, createdAt: updated.createdAt.toISOString(), updatedAt: updated.updatedAt.toISOString(), phieuChiId: phieuChi?.id || null, canhBaoSo },
        })
    } catch (err) {
        console.error('Pay import receipt error:', err)
        res.status(500).json({ success: false, error: 'Không ghi được khoản trả — thử lại. Nếu lặp lại, chụp màn hình gửi hỗ trợ.' })
    }
})

// PUT /api/import-receipts/:id/return — Return imported goods to supplier
router.put('/:id/return', authMiddleware, requirePermission('import.edit'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const receipt = await prisma.importReceipt.findUnique({
            where: { id: String(req.params.id) },
            include: { items: true },
        })
        if (!receipt || !canAccessBranch(req, receipt.branchId)) { res.status(404).json({ success: false, error: 'Không tìm thấy phiếu nhập — có thể đã bị xoá' }); return }
        if (receipt.status !== 'completed' && receipt.status !== 'partial_return') {
            res.status(400).json({ success: false, error: 'Chỉ có thể trả hàng phiếu đã hoàn thành' }); return
        }

        const user = (req as any).user
        const dbUser = await prisma.user.findUnique({ where: { id: user.userId || user.id } })
        const userName = dbUser?.name || user.email || 'Unknown'

        const returnItems: { productId: string; quantity: number; reason?: string }[] = req.body.items
        if (!returnItems || returnItems.length === 0) {
            res.status(400).json({ success: false, error: 'Vui lòng chọn sản phẩm cần trả' }); return
        }

        let totalReturnCost = 0
        let totalReturnQty = 0

        // ── Validate & process each return item ──────────────────────────────
        for (const ri of returnItems) {
            const receiptItem = receipt.items.find(i => i.productId === ri.productId)
            if (!receiptItem) {
                res.status(400).json({ success: false, error: `Sản phẩm ${ri.productId} không có trong phiếu` }); return
            }

            // returnedQuantity is tracked directly on the item (not via inventoryTransaction)
            const alreadyReturned = (receiptItem as any).returnedQuantity ?? 0
            const canReturn = receiptItem.quantity - alreadyReturned

            if (ri.quantity <= 0) {
                res.status(400).json({ success: false, error: `Số lượng trả phải lớn hơn 0 cho ${receiptItem.productName}` }); return
            }
            if (ri.quantity > canReturn) {
                res.status(400).json({
                    success: false,
                    error: `${receiptItem.productName}: chỉ còn ${canReturn} SP có thể trả (đã trả ${alreadyReturned}/${receiptItem.quantity})`
                }); return
            }
        }

        // ── Generate unique batchId for this return session ──────────────────
        const now = new Date()
        const batchId = `RETURN-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${Date.now().toString(36).toUpperCase()}`

        // ── All valid — execute updates ───────────────────────────────────────
        for (const ri of returnItems) {
            const receiptItem = receipt.items.find(i => i.productId === ri.productId)!

            // 1. Increment returnedQuantity on the receipt item
            await (prisma as any).importReceiptItem.update({
                where: { id: receiptItem.id },
                data: { returnedQuantity: { increment: ri.quantity } },
            })

            // 2. Decrement product stock (mirror sang kho main của chi nhánh phiếu)
            await adjustSellableStock(prisma, ri.productId, receipt.branchId, -ri.quantity)

            totalReturnCost += receiptItem.costPrice * ri.quantity
            totalReturnQty += ri.quantity

            // 3. Log inventory transaction — note stores batchId for later undo
            await prisma.inventoryTransaction.create({
                data: {
                    type: 'export',
                    productId: ri.productId,
                    productName: receiptItem.productName,
                    productSku: receiptItem.productSku,
                    quantity: -ri.quantity,
                    reason: ri.reason || `Trả hàng nhập theo phiếu ${receipt.code}`,
                    note: batchId,  // ← batch identifier for targeted undo
                    referenceId: receipt.code,
                    referenceType: 'import_return',
                    unitPrice: receiptItem.costPrice,
                    supplierId: receipt.supplierId,
                    supplierName: receipt.supplierName,
                    branchId: receipt.branchId ?? null,
                    userId: user.userId || user.id,
                    userName,
                },
            })
        }

        // ── Determine new status based on accumulated returnedQuantity ────────
        // Re-fetch items to get updated returnedQuantity values
        const updatedItems = await (prisma as any).importReceiptItem.findMany({
            where: { receiptId: receipt.id },
        })
        const totalOriginalQty = updatedItems.reduce((s: number, i: any) => s + i.quantity, 0)
        const totalReturnedQty = updatedItems.reduce((s: number, i: any) => s + (i.returnedQuantity ?? 0), 0)
        const isFullReturn = totalReturnedQty >= totalOriginalQty
        const newStatus = isFullReturn ? 'returned' : 'partial_return'

        const updated = await prisma.importReceipt.update({
            where: { id: String(req.params.id) },
            data: { status: newStatus },
            include: { items: true },
        })

        res.json({
            success: true,
            data: {
                ...updated,
                createdAt: updated.createdAt.toISOString(),
                updatedAt: updated.updatedAt.toISOString(),
                returnedQty: totalReturnQty,
                returnedCost: totalReturnCost,
                batchId,
            },
        })
    } catch (err: any) {
        console.error('Return import receipt error:', err?.message || err)
        res.status(500).json({ success: false, error: 'Không ghi được lần trả hàng NCC — tải lại trang xem đã ghi chưa rồi mới làm lại', detail: errorDetail(err) })
    }
})

// GET /api/import-receipts/:id/return-history — List all return batches for a receipt
router.get('/:id/return-history', authMiddleware, requirePermission('import.view', 'inventory.view', 'payment_due.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const receipt = await prisma.importReceipt.findUnique({
            where: { id: String(req.params.id) },
            include: { items: true },
        })
        if (!receipt || !canAccessBranch(req, receipt.branchId)) { res.status(404).json({ success: false, error: 'Không tìm thấy phiếu nhập — có thể đã bị xoá' }); return }

        // Get all return transactions, grouped by batchId (stored in note field)
        const txns = await prisma.inventoryTransaction.findMany({
            where: { referenceId: receipt.code, referenceType: 'import_return' },
            orderBy: { createdAt: 'asc' },
        })

        // Group by batchId (note field)
        const batchMap = new Map<string, any>()
        for (const txn of txns) {
            const batchId = txn.note || 'LEGACY'
            if (!batchMap.has(batchId)) {
                batchMap.set(batchId, {
                    batchId,
                    createdAt: txn.createdAt.toISOString(),
                    userName: txn.userName,
                    totalQty: 0,
                    totalCost: 0,
                    items: [],
                })
            }
            const batch = batchMap.get(batchId)!
            const qty = Math.abs(txn.quantity)
            batch.totalQty += qty
            batch.totalCost += qty * (txn.unitPrice || 0)
            batch.items.push({
                productId: txn.productId,
                productName: txn.productName,
                productSku: txn.productSku,
                quantity: qty,
                unitPrice: txn.unitPrice || 0,
            })
        }

        res.json({
            success: true,
            data: Array.from(batchMap.values()).reverse(), // newest first
        })
    } catch (err: any) {
        console.error('Return history error:', err?.message || err)
        res.status(500).json({ success: false, error: 'Không đọc được lịch sử trả hàng — thử tải lại trang' })
    }
})

// DELETE /api/import-receipts/:id/return/:batchId — Undo a specific return batch
router.delete('/:id/return/:batchId', authMiddleware, requirePermission('import.edit'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const batchId = String(req.params.batchId)

        const receipt = await prisma.importReceipt.findUnique({
            where: { id: String(req.params.id) },
            include: { items: true },
        })
        if (!receipt || !canAccessBranch(req, receipt.branchId)) { res.status(404).json({ success: false, error: 'Không tìm thấy phiếu nhập — có thể đã bị xoá' }); return }

        // Find only this batch's transactions (note = batchId)
        const batchTxns = await prisma.inventoryTransaction.findMany({
            where: { referenceId: receipt.code, referenceType: 'import_return', note: batchId },
        })
        if (batchTxns.length === 0) {
            res.status(404).json({ success: false, error: `Không tìm thấy phiếu trả ${batchId}` }); return
        }

        // 1. Restore stock for each product in this batch
        for (const txn of batchTxns) {
            if (!txn.productId) continue
            const returnedQty = Math.abs(txn.quantity)
            await adjustSellableStock(prisma, txn.productId, receipt.branchId, returnedQty)

            // 2. Decrement returnedQuantity on the receipt item
            const receiptItem = receipt.items.find(i => i.productId === txn.productId)
            if (receiptItem) {
                const current = (receiptItem as any).returnedQuantity ?? 0
                await (prisma as any).importReceiptItem.update({
                    where: { id: receiptItem.id },
                    data: { returnedQuantity: Math.max(0, current - returnedQty) },
                })
            }
        }

        // 3. Delete only this batch's transactions
        await prisma.inventoryTransaction.deleteMany({
            where: { referenceId: receipt.code, referenceType: 'import_return', note: batchId },
        })

        // 4. Re-fetch items to recalculate status
        const updatedItems = await (prisma as any).importReceiptItem.findMany({
            where: { receiptId: receipt.id },
        })
        const totalOriginalQty = updatedItems.reduce((s: number, i: any) => s + i.quantity, 0)
        const totalReturnedQty = updatedItems.reduce((s: number, i: any) => s + (i.returnedQuantity ?? 0), 0)

        let newStatus: string
        if (totalReturnedQty <= 0) newStatus = 'completed'
        else if (totalReturnedQty >= totalOriginalQty) newStatus = 'returned'
        else newStatus = 'partial_return'

        const updated = await prisma.importReceipt.update({
            where: { id: String(req.params.id) },
            data: { status: newStatus },
            include: { items: true },
        })

        // Build new returnedQtyMap
        const returnedQtyMap = Object.fromEntries(
            (updated.items || []).map((i: any) => [i.productId, i.returnedQuantity ?? 0])
        )

        res.json({
            success: true,
            message: `Đã hủy phiếu trả ${batchId} thành công`,
            data: {
                ...updated,
                createdAt: updated.createdAt.toISOString(),
                updatedAt: updated.updatedAt.toISOString(),
                returnedQtyMap,
            },
        })
    } catch (err: any) {
        console.error('Undo batch return error:', err?.message || err)
        res.status(500).json({ success: false, error: 'Không huỷ được lần trả hàng — tải lại trang xem đã huỷ chưa rồi mới làm lại', detail: errorDetail(err) })
    }
})

// DELETE /api/import-receipts/:id — nháp/đã huỷ: xoá thẳng; đã nhập kho: đảo tồn + bút toán rồi xoá
/* Xem daoPhieuDaNhapKho: bản cũ trừ tồn KẸP Ở 0 (mã âm 557 xoá phiếu 10 cái ⇒ +557 cái ma), không đảo
 * bút toán, không xét phiếu đã trả hàng/đã trả tiền NCC, không xét chi nhánh (03/12/2026). */
router.delete('/:id', authMiddleware, requirePermission('import.delete'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const receipt = await prisma.importReceipt.findUnique({
            where: { id: String(req.params.id) },
            include: { items: true },
        })
        // Đã xoá rồi (bấm hai lần / hai tab) ⇒ coi như xong, đừng báo lỗi đáng sợ
        if (!receipt) { res.json({ success: true, message: 'Deleted', daXoaTruoc: true }); return }
        if (!canAccessBranch(req, receipt.branchId)) { res.status(404).json({ success: false, error: 'Không tìm thấy phiếu nhập — có thể đã bị xoá' }); return }

        let canhBaoSo: string | null = null
        if (receipt.status === 'draft' || receipt.status === 'cancelled') {
            // Chưa từng (hoặc không còn) tác động tồn kho — xoá thẳng; giành theo trạng thái để không xoá nhầm phiếu vừa được xác nhận
            const w = await prisma.importReceipt.deleteMany({ where: { id: receipt.id, status: receipt.status } })
            if (w.count === 0) { res.status(409).json({ success: false, error: 'Phiếu vừa được xử lý ở thao tác khác — tải lại trang.' }); return }
        } else {
            const chan = await chanDaoPhieu(prisma, receipt, 'xoá')
            if (chan) { res.status(chan.status).json({ success: false, error: chan.error }); return }
            const user = (req as any).user
            const dbUser = await prisma.user.findUnique({ where: { id: user.userId || user.id }, select: { name: true } }).catch(() => null)
            try {
                ({ canhBaoSo } = await daoPhieuDaNhapKho(prisma, receipt, 'xoa', { userId: user.userId || user.id || null, userName: dbUser?.name || user.email || 'Không rõ' }))
            } catch (e: any) {
                if (e?.message === 'PHIEU_DA_DOI') { res.status(409).json({ success: false, error: 'Phiếu vừa được xử lý ở thao tác khác — tải lại trang.' }); return }
                throw e
            }
        }
        donDemNcc(req)
        res.json({ success: true, message: 'Deleted', canhBaoSo })
    } catch (err: any) {
        console.error('Delete import receipt error:', moTaLoi(err))
        res.status(500).json({ success: false, error: 'Không xoá được phiếu — chưa thay đổi gì, thử lại.', detail: errorDetail(err) })
    }
})

export default router
