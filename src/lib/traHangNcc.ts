/* PHIẾU TRẢ HÀNG NHÀ CUNG CẤP — một chỗ cho mọi đường trả hàng nhập (31/12/2026).
 *
 * Bản cũ (nút «Trả hàng NCC» trên phiếu nhập, «Trả hàng tự do» ở trang Nhập Hàng) chỉ trừ tồn và ghi thẻ kho:
 *   · đổi phiếu nhập sang 'partial_return' / 'returned' ⇒ trả MỘT món là cả phiếu rớt khỏi bảng kê thuế, tồn kho thuế, lịch
 *     thanh toán NCC, sổ hộ kinh doanh (khoảng hai mươi chỗ lọc status = 'completed');
 *   · công nợ NCC, tiền NCC hoàn, sổ kế toán, thuế đầu vào không đổi đồng nào; không có chứng từ để in, để tra.
 *
 * Nay mỗi lần trả là MỘT PHIẾU (SupplierReturn, mã THN-…), ghi trong MỘT giao dịch:
 *   1. returnedQuantity của dòng phiếu nhập (tồn kho thuế, «còn trả được bao nhiêu») — phiếu nhập GIỮ 'completed';
 *   2. tồn: kho chính (kèm thẻ kho, giá vốn bình quân) hoặc kho hư hỏng (trừ đúng lô);
 *   3. tiền: NCC hoàn ngay ⇒ phiếu thu; phần còn lại trừ công nợ — cấn vào chính phiếu nhập trước (paidAmount), dư thì trừ
 *      nợ chung của NCC (Supplier.payable, được phép âm = NCC còn nợ lại cửa hàng);
 *   4. bút toán (autoJournalPurchase.butToanTraNcc). Thuế GTGT đầu vào chỉ giảm khi có HOÁ ĐƠN ĐIỀU CHỈNH của NCC, theo kỳ
 *      của tờ đó (Thông tư 91/2026 Điều 10) — ghi ở `ghiHoaDonDieuChinh`.
 *
 * KHÔNG lập ở cửa hàng đang lấy kho + công nợ NCC từ KiotViet, hay cửa hàng chép sổ MISA: lượt đồng bộ sau sẽ ghi đè.
 */
import { conLaiPhieu } from './congNoNcc'
import { getCostPriceMethod } from './costPrice'
import { nextCode } from './codeGenerator'
import { khoaSoChan } from './periodLock'
import { ngayButToan, ngayVN } from './vnTime'
import { adjustSellableStock, khoHuHong, laDichVu, updateWarehouseStock } from './warehouseHelper'
import { butToanTraNcc, postSupplierReturnJournal, refsOfSupplierReturn, refThueTraNcc, reverseJournalRefs, thieuButToanTraNcc } from './autoJournalPurchase'
import { huyPhieuThu, phieuThuGon } from './thuNoKhach'
import { emitEntityEvent } from './webhookDispatch'
import { giaiConTroGop, LoiQuyDoiMaGop } from './quyDoiMaGop'

/** Lỗi nghiệp vụ — tuyến trả đúng mã HTTP + câu tiếng Việt; `them` là dữ liệu để màn hình hỏi lại (vd danh sách mã sẽ âm kho). */
export class LoiTraNcc extends Error {
    constructor(public status: number, message: string, public code?: string, public them?: Record<string, unknown>) {
        super(message)
        this.name = 'LoiTraNcc'
    }
}

/** Lỗi khi ghi ⇒ thân trả về cho màn hình; null = lỗi lạ (nơi gọi tự trả 500). */
export function loiTraNccChoHttp(e: any): { status: number; than: Record<string, unknown> } | null {
    if (e instanceof LoiTraNcc) return { status: e.status, than: { success: false, error: e.message, ...(e.code ? { code: e.code } : {}), ...(e.them || {}) } }
    if (e instanceof LoiQuyDoiMaGop) return { status: 400, than: { success: false, error: e.message, code: 'QUY_DOI_MA_GOP' } }
    if (e?.code === 'PERIOD_LOCKED') return { status: 423, than: { success: false, error: String(e.message), code: 'PERIOD_LOCKED' } }
    return null
}

/* ───────────────────────────── 1. ĐỌC CHO CHỖ KHÁC DÙNG ───────────────────────────── */

const daThayBang = new WeakSet<object>()
/** Cửa hàng đã có bảng phiếu trả NCC chưa (mã mới chạy trước khi /admin/migrate xong). Đọc hỏng ⇒ NÉM, không coi là «chưa có». */
export async function coBangTraNcc(prisma: any): Promise<boolean> {
    if (typeof prisma?.supplierReturn?.findMany !== 'function') return false   // prisma giả của bộ kiểm cũ
    if (daThayBang.has(prisma)) return true
    if (typeof prisma.$queryRawUnsafe === 'function') {
        const r: any[] = await prisma.$queryRawUnsafe(`SELECT to_regclass('"SupplierReturnItem"') IS NOT NULL AS co`)
        if (r?.[0]?.co === false) return false
    }
    daThayBang.add(prisma)
    return true
}

/**
 * Hàng đã trả CẤN VÀO từng phiếu nhập (receiptId → tiền), chỉ phiếu trả còn hiệu lực. ImportReceipt.paidAmount gồm cả phần
 * này ⇒ mọi chỗ cần TIỀN THẬT đã trả NCC (bút toán IMPPAY-, luật «từ 5 triệu phải chuyển khoản», lịch sử thanh toán) lấy
 * paidAmount − số ở đây.
 */
export async function docTruPhieuNhap(prisma: any, receiptIds?: string[]): Promise<Map<string, number>> {
    const m = new Map<string, number>()
    if (!(await coBangTraNcc(prisma))) return m
    const ds: any[] = await prisma.supplierReturn.findMany({
        where: { status: 'completed', truPhieu: { gt: 0 }, receiptId: receiptIds ? { in: receiptIds } : { not: null } },
        select: { receiptId: true, truPhieu: true },
    })
    for (const r of ds) m.set(r.receiptId, (m.get(r.receiptId) || 0) + (Number(r.truPhieu) || 0))
    return m
}

/** Σ đã trừ vào nợ chung NCC (Supplier.payable) — đối chiếu 331: sổ đã giảm phần này còn Σ phiếu nhập thì chưa. */
export async function tongTruNoChungNcc(prisma: any): Promise<number> {
    if (!(await coBangTraNcc(prisma))) return 0
    const r = await prisma.supplierReturn.aggregate({ where: { status: 'completed', truNoChung: { gt: 0 } }, _sum: { truNoChung: true } })
    return Number(r?._sum?.truNoChung) || 0
}

/** Phiếu trả còn hiệu lực của một NCC, cũ trước — dòng «Trả hàng» trong sổ công nợ NCC. */
export async function docPhieuTraCuaNcc(prisma: any, supplierId: string, ngayTra?: { gte?: Date; lte?: Date }): Promise<any[]> {
    if (!(await coBangTraNcc(prisma))) return []
    return prisma.supplierReturn.findMany({
        where: { supplierId, status: 'completed', ...(ngayTra ? { ngayTra } : {}) }, orderBy: { ngayTra: 'asc' },
        select: { id: true, code: true, receiptCode: true, ngayTra: true, status: true, truPhieu: true, truNoChung: true },
    })
}

/** Phiếu trả trong kỳ (theo NGÀY TRẢ) còn thiếu bút toán — dùng cho đối chiếu sổ sách và ghi bù. */
export async function docPhieuTraThieuSo(prisma: any, ky: { start: Date; end: Date }, vatKhauTru: boolean): Promise<Array<{ phieu: any; thieu: number }>> {
    if (!(await coBangTraNcc(prisma))) return []
    const ds: any[] = await prisma.supplierReturn.findMany({ where: { status: 'completed', ngayTra: { gte: ky.start, lte: ky.end } }, orderBy: { ngayTra: 'asc' } })
    if (!ds.length) return []
    const refs = ds.flatMap(p => refsOfSupplierReturn(p.code))
    const co = new Set<string>()
    for (let i = 0; i < refs.length; i += 5000) {
        const lo = refs.slice(i, i + 5000)
        const r: any[] = await prisma.journalEntry.findMany({ where: { reference: { in: [...lo, ...lo.map(x => `VOID-${x}`)] } }, select: { reference: true } })
        for (const x of r) co.add(String(x.reference))
    }
    const daGhi = (ref: string) => co.has(ref) && !co.has(`VOID-${ref}`)
    return ds.map(phieu => ({ phieu, thieu: thieuButToanTraNcc(phieu, vatKhauTru, daGhi).reduce((s, b) => s + b.amount, 0) })).filter(x => x.thieu > 0)
}

/** Hoá đơn điều chỉnh NCC đã gửi cho phiếu trả, theo NGÀY TỜ HOÁ ĐƠN — phần ghi ÂM của bảng kê mua vào và tờ khai 01/GTGT. */
export async function docHoaDonTraNcc(prisma: any, ky: { start: Date; end: Date }): Promise<any[]> {
    if (!(await coBangTraNcc(prisma))) return []
    return prisma.supplierReturn.findMany({
        where: { status: 'completed', hdDieuChinhSo: { not: null }, hdDieuChinhNgay: { gte: ky.start, lte: ky.end } }, orderBy: { hdDieuChinhNgay: 'asc' },
        select: {
            code: true, receiptCode: true, supplierId: true, supplierName: true,
            hdDieuChinhSo: true, hdDieuChinhKyHieu: true, hdDieuChinhNgay: true, hdDieuChinhTien: true, hdDieuChinhThue: true,
        },
    })
}

/** Phiếu trả (ngày trả tới hết `den`) mà NCC chưa gửi hoá đơn điều chỉnh, cũ trước. Thuế đầu vào của số hàng này CHƯA giảm. */
export async function docPhieuTraChoHoaDon(prisma: any, o: { den?: Date; loc?: any } = {}): Promise<Array<{ id: string; code: string; supplierName: string | null; ngayTra: Date; giaTri: number; thue: number }>> {
    if (!(await coBangTraNcc(prisma))) return []
    const ds: any[] = await prisma.supplierReturn.findMany({
        where: { ...(o.loc || {}), status: 'completed', canHoaDon: true, hdDieuChinhSo: null, ...(o.den ? { ngayTra: { lte: o.den } } : {}) }, orderBy: { ngayTra: 'asc' },
        select: { id: true, code: true, supplierName: true, ngayTra: true, tienHang: true, giamGiaPhieu: true, tienThue: true },
    })
    return ds.map(p => ({ id: p.id, code: p.code, supplierName: p.supplierName, ngayTra: p.ngayTra, giaTri: so(p.tienHang) - so(p.giamGiaPhieu), thue: so(p.tienThue) }))
}

export interface HangTraNcc {
    ngay: Date; soChungTu: string; supplierName: string | null
    productId: string; productSku: string; productName: string; dvt: string
    soLuong: number
    /** Theo GIÁ NHẬP của chính dòng phiếu nhập (không phải giá NCC nhận lại) — nhập bao nhiêu thì trả ra bấy nhiêu, kho không treo số lẻ */
    giaTri: number
    /** Lô hàng mua có hoá đơn ⇒ đã trừ khỏi tồn kho thuế */
    coHoaDon: boolean
    soHoaDon: string
}

/** Hàng đã trả NCC trong kỳ (theo NGÀY TRẢ) — phần xuất kho của sổ S2 hộ kinh doanh và bảng nhập – xuất – tồn. */
export async function docHangTraNccTheoKy(prisma: any, ky: { start: Date; end: Date }): Promise<HangTraNcc[]> {
    if (!(await coBangTraNcc(prisma))) return []
    const ds: any[] = await prisma.supplierReturn.findMany({ where: { status: 'completed', ngayTra: { gte: ky.start, lte: ky.end } }, include: { items: true }, orderBy: { ngayTra: 'asc' } })
    const dongs = ds.flatMap(p => (p.items as any[]).map(d => ({ p, d })))
    const doc = async (bang: any, ids: string[], select: any) => {
        const m = new Map<string, any>()
        for (let i = 0; i < ids.length; i += 5000) for (const x of await bang.findMany({ where: { id: { in: ids.slice(i, i + 5000) } }, select })) m.set(x.id, x)
        return m
    }
    const goc = await doc(prisma.importReceiptItem, [...new Set(dongs.map(x => x.d.receiptItemId).filter(Boolean))] as string[], { id: true, quantity: true, costPrice: true, total: true })
    const sp = await doc(prisma.product, [...new Set(dongs.map(x => x.d.productId))] as string[], { id: true, baseUnit: true })
    return dongs.map(({ p, d }) => {
        const it = goc.get(d.receiptItemId)
        return {
            ngay: p.ngayTra, soChungTu: p.code, supplierName: p.supplierName,
            productId: d.productId, productSku: d.productSku || '', productName: d.productName, dvt: sp.get(d.productId)?.baseUnit || 'cái',
            soLuong: d.quantity, giaTri: Math.round(it && so(it.quantity) > 0 ? thanhTienDongNhap(it) * d.quantity / it.quantity : so(d.giaTriKho) || so(d.total)),
            coHoaDon: !!d.coHoaDon, soHoaDon: p.hdDieuChinhSo || '',
        }
    })
}

/* ───────────────────────────── 2. TÍNH TIỀN (hàm thuần) ───────────────────────────── */

export interface PhieuNhapNguon {
    id: string; code: string; status: string
    supplierId: string | null; supplierName: string | null; branchId: string | null
    totalCost: number; vatAmount?: number | null; shippingFee?: number | null; importTax?: number | null
    otherFees?: number | null; totalDiscount?: number | null
    hasVatInvoice?: boolean | null
    paidAmount?: number | null; paymentStatus?: string | null
    transactionDate?: Date | null; createdAt?: Date | null
}
export interface DongNhapNguon {
    id: string; productId: string; productName: string; productSku: string
    quantity: number; returnedQuantity?: number | null
    costPrice: number; discount?: number | null; total?: number | null
}

/** Dòng phiếu nhập ĐÃ LƯU: cột total là thành tiền tính lúc lập (đã trừ chiết khấu dòng) ⇒ tin nó, kể cả 0 (hàng tặng). */
export function thanhTienDongNhap(it: { total?: any; quantity?: any; costPrice?: any }): number {
    const t = Number(it?.total)
    return it?.total !== null && it?.total !== undefined && Number.isFinite(t) && t >= 0 ? t : (Number(it?.quantity) || 0) * (Number(it?.costPrice) || 0)
}

const so = (v: unknown) => Number(v) || 0
/** Phần của `tong` cho `tra` cái tiếp theo khi đã trả `da` / `sl`: trả làm nhiều lần thì các phần cộng lại ĐÚNG bằng tổng. */
const phanCua = (tong: number, da: number, tra: number, sl: number) => sl > 0 ? Math.round(tong * (da + tra) / sl) - Math.round(tong * da / sl) : 0

export interface DongTraTinh {
    receiptItemId: string | null; receiptId: string | null; receiptCode: string | null
    productId: string; productName: string; productSku: string
    quantity: number
    /** Giá NCC nhận lại một cái, chưa VAT */
    unitPrice: number
    total: number
    /** Giá trị của cả dòng đang nằm trên TK 156 (= số đã ghi lúc nhập) — phần NCC không trả lại thành chi phí, không treo ở 156 */
    giaTriKho: number
    /** Phần giảm giá cả phiếu / thuế GTGT của phiếu nhập ứng với dòng này (chưa làm tròn) */
    giamGiaPhieu: number
    tienThue: number
    coHoaDon: boolean
    lyDo: string | null
    /** Trả từ kho hư hỏng: các lô sẽ trừ, cũ trước */
    loHu?: Array<{ id: string; soLuong: number }>
}

/** Giá trị một dòng khi vào kho = tiền hàng + phân bổ chi phí cấp phiếu — đúng số bút toán IMP- đã ghi Nợ 156. */
export function giaTriNhapCuaDong(p: PhieuNhapNguon, it: DongNhapNguon, vatKhauTru: boolean): number {
    const lt = thanhTienDongNhap(it)
    const tong = so(p.totalCost)
    if (tong <= 0) return lt
    const phi = (vatKhauTru ? 0 : so(p.vatAmount)) + so(p.shippingFee) + so(p.importTax) + so(p.otherFees) - so(p.totalDiscount)
    return lt + phi * lt / tong
}

/** `giaTra` bỏ trống (hoặc lệch dưới 1đ do màn hình làm tròn) ⇒ đúng giá nhập đã trừ chiết khấu dòng. */
export function tinhDongTraTheoPhieu(
    p: PhieuNhapNguon, it: DongNhapNguon, soLuong: number, giaTra: number | null | undefined, vatKhauTru: boolean, lyDo?: string | null,
): DongTraTinh {
    const sl = so(it.quantity), da = so(it.returnedQuantity)
    const lt = thanhTienDongNhap(it)
    const donGiaGoc = sl > 0 ? lt / sl : 0
    const dungGiaGoc = giaTra === null || giaTra === undefined || Math.abs(giaTra - donGiaGoc) < 1
    const total = dungGiaGoc ? phanCua(lt, da, soLuong, sl) : Math.round(soLuong * so(giaTra))
    const tong = so(p.totalCost)
    return {
        receiptItemId: it.id, receiptId: p.id, receiptCode: p.code,
        productId: it.productId, productName: it.productName, productSku: it.productSku,
        quantity: soLuong,
        unitPrice: dungGiaGoc ? Math.round(donGiaGoc * 100) / 100 : so(giaTra),
        total,
        giaTriKho: Math.max(0, phanCua(giaTriNhapCuaDong(p, it, vatKhauTru), da, soLuong, sl)),
        giamGiaPhieu: tong > 0 ? so(p.totalDiscount) * total / tong : 0,
        tienThue: tong > 0 ? so(p.vatAmount) * total / tong : 0,
        coHoaDon: !!p.hasVatInvoice,
        lyDo: lyDo || null,
    }
}

export interface TongPhieuTra {
    soLuong: number; tienHang: number; giamGiaPhieu: number; tienThue: number
    /** NCC phải trả lại cho cửa hàng (gồm thuế) */
    tongTien: number
    giaTriKho: number; hoanTien: number
    /** Phần trừ công nợ, theo cách Kengi ghi nợ NCC (tiền hàng, chưa thuế và giảm giá cả phiếu) */
    truNo: number
    canHoaDon: boolean
}

/**
 * Cộng phiếu. Công nợ NCC trên Kengi tính theo TIỀN HÀNG (thuế, giảm giá cả phiếu chưa cộng vào nợ) còn tiền NCC hoàn thì gồm
 * cả thuế ⇒ trừ nợ theo TỶ LỆ phần chưa hoàn: hoàn đủ thì không trừ nợ đồng nào, không hoàn thì trừ trọn tiền hàng.
 */
export function congPhieuTra(dongs: DongTraTinh[], hoanTien: number): TongPhieuTra {
    const tienHang = dongs.reduce((s, d) => s + d.total, 0)
    const giamGiaPhieu = Math.round(dongs.reduce((s, d) => s + d.giamGiaPhieu, 0))
    const tienThue = Math.round(dongs.reduce((s, d) => s + d.tienThue, 0))
    const tongTien = Math.max(0, tienHang - giamGiaPhieu + tienThue)
    const hoan = Math.round(so(hoanTien))
    return {
        soLuong: dongs.reduce((s, d) => s + d.quantity, 0),
        tienHang, giamGiaPhieu, tienThue, tongTien,
        giaTriKho: dongs.reduce((s, d) => s + d.giaTriKho, 0),
        hoanTien: hoan,
        truNo: tongTien > 0 ? Math.max(0, Math.round(tienHang * (1 - hoan / tongTien))) : 0,
        // Phiếu nhập có thuế mà quên tích «có hoá đơn» vẫn cần tờ điều chỉnh: thuế đó đã nằm ở TK 1331
        canHoaDon: tienThue > 0 || dongs.some(d => d.coHoaDon),
    }
}

/** Trừ nợ vào chính phiếu nhập trước, dư mới xuống nợ chung. Lệch 1đ do làm tròn thì bỏ, không để treo 1đ. */
export function chiaTruNo(truNo: number, conLai: number): { truPhieu: number; truNoChung: number } {
    if (truNo <= 0) return { truPhieu: 0, truNoChung: 0 }
    if (conLai <= 0) return { truPhieu: 0, truNoChung: truNo }
    if (truNo >= conLai - 1) return { truPhieu: conLai, truNoChung: truNo - conLai >= 2 ? Math.round(truNo - conLai) : 0 }
    return { truPhieu: truNo, truNoChung: 0 }
}

/** Trạng thái thanh toán của phiếu nhập theo số đã trả — cùng sai số 1đ với các đường trả tiền NCC. */
const trangThaiTra = (daTra: number, tong: number) => daTra >= tong - 1 ? 'paid' : daTra > 0 ? 'partial' : 'unpaid'

/* ───────────────────────────── 3. ĐIỀU KIỆN LẬP PHIẾU ───────────────────────────── */

const thieuBang = (e: any) => e?.code === 'P2021' || e?.code === 'P2022' || /does not exist/i.test(String(e?.message || ''))

/** Cửa hàng lấy kho + công nợ NCC từ phần mềm khác ⇒ câu giải thích; null = lập được. Đọc hỏng ⇒ NÉM (không đoán là «được»). */
export async function lyDoKhongLapTraNcc(prisma: any): Promise<string | null> {
    try {
        const kv = await prisma.kiotVietConfig?.findUnique?.({ where: { id: 'default' }, select: { enabled: true } })
        if (kv && kv.enabled !== false) {
            return 'Cửa hàng này đang lấy tồn kho và công nợ nhà cung cấp từ KiotViet — lập phiếu «Trả hàng nhập» bên KiotViet, '
                + 'lượt đồng bộ sẽ kéo tồn và công nợ mới về. Lập ở Kengi thì đêm nay số lại bị ghi đè.'
        }
    } catch (e: any) { if (!thieuBang(e)) throw e }
    const misa = await prisma.importReceipt.findFirst({ where: { code: { startsWith: 'MISA-' } }, select: { id: true } })
    if (misa) return 'Cửa hàng này chép sổ từ MISA — lập phiếu trả hàng mua bên MISA rồi đồng bộ lại.'
    return null
}

/** Hộ kinh doanh / cá nhân không khấu trừ thuế đầu vào. Đọc hỏng ⇒ NÉM: đoán sai là ghi nhầm tài khoản thuế. */
export async function docVatKhauTru(prisma: any): Promise<boolean> {
    const s = await prisma.storeSettings.findFirst({ select: { businessType: true } })
    const bt = s?.businessType || 'company'
    return !(bt === 'household' || bt === 'individual')
}

/* ───────────────────────────── 4. LẬP PHIẾU ───────────────────────────── */

export interface DongTraVao { receiptItemId?: string | null; productId?: string | null; quantity: number; unitPrice?: number | null; lyDo?: string | null }
export interface LapPhieuTraVao {
    /** Trả theo MỘT phiếu nhập; bỏ trống = trả tự do (máy tự nối về phiếu nhập gần nhất của đúng NCC) */
    receiptId?: string | null
    supplierId?: string | null
    supplierName?: string | null
    items: DongTraVao[]
    nguonKho?: string | null
    hoanTien?: number | null
    /** NCC hoàn ĐỦ giá trị hàng trả — máy chủ tự lấy đúng tổng, khỏi lệch làm tròn với số màn hình tính */
    hoanDu?: boolean
    hoanBang?: string | null
    bankAccountId?: string | null
    lyDo?: string | null
    ghiChu?: string | null
    ngayTra?: Date | null
    maLenh?: string | null
    /** Đã xem danh sách mã sẽ âm kho và vẫn trả (sổ kho sai, hàng có thật) */
    dongYAmKho?: boolean
    branchId: string | null
    userId: string | null
    userName: string
    storeSchema?: string | null
}

export interface KeHoachTra extends TongPhieuTra {
    dongs: DongTraTinh[]
    receiptId: string | null; receiptCode: string | null
    supplierId: string | null; supplierName: string | null
    branchId: string | null
    nguonKho: 'kho-chinh' | 'kho-hu'
    conLaiPhieuTruoc: number
    truPhieu: number; truNoChung: number
    /** Mã sẽ âm kho sau khi trả */
    amKho: Array<{ productId: string; productSku: string; productName: string; ton: number; tra: number }>
    /** Số cái không lần ra phiếu nhập nào (trả tự do) — không trừ được tồn kho thuế */
    khongRaPhieu: number
}

const TRAN_DONG = 500
const TRANG_THAI_TRA_DUOC = ['completed', 'partial_return', 'returned']
const CHON_PHIEU = {
    id: true, code: true, status: true, supplierId: true, supplierName: true, branchId: true, totalCost: true, vatAmount: true,
    shippingFee: true, importTax: true, otherFees: true, totalDiscount: true, hasVatInvoice: true, paidAmount: true, paymentStatus: true,
    transactionDate: true, createdAt: true,
}
const fmt = (n: number) => Math.round(n).toLocaleString('vi-VN')
const ngayPhieuNhap = (p: { transactionDate?: any; createdAt?: any }) => new Date(p.transactionDate || p.createdAt || 0).getTime()

/** Tồn bán được ở kho của chi nhánh giữ hàng. Chưa có dòng kho (mã cũ chưa từng đồng bộ kho) ⇒ tồn tổng. */
async function docTonBan(client: any, branchId: string | null, dsMa: string[]): Promise<Map<string, any>> {
    const sp: any[] = await client.product.findMany({
        where: { id: { in: dsMa } }, select: { id: true, name: true, sku: true, stock: true, costPrice: true, productType: true },
    })
    let cn = branchId
    if (!cn) cn = (await client.branch.findFirst({ where: { isMainBranch: true }, select: { id: true } }))?.id ?? null
    const kho = await client.warehouse.findFirst({ where: { type: 'main', isDefault: true, branchId: cn }, select: { id: true } })
    const dong: any[] = kho ? await client.warehouseStock.findMany({ where: { warehouseId: kho.id, productId: { in: dsMa } }, select: { productId: true, quantity: true } }) : []
    const theoKho = new Map(dong.map(d => [d.productId, Number(d.quantity) || 0]))
    return new Map(sp.map(p => [p.id, { ...p, ton: theoKho.get(p.id) ?? (Number(p.stock) || 0) }]))
}

/** Trả tự do: nối về các phiếu nhập CÒN hàng chưa trả của đúng NCC, mới trước — để tồn kho thuế và «còn trả được» đi đúng. */
async function noiVePhieuNhap(client: any, productId: string, supplierId: string, soLuong: number, daGiu: Map<string, number>) {
    const ds: any[] = await client.importReceiptItem.findMany({
        where: { productId, receipt: { supplierId, status: { in: TRANG_THAI_TRA_DUOC } } },
        include: { receipt: { select: CHON_PHIEU } },
        orderBy: { receipt: { createdAt: 'desc' } },
        take: 300,
    })
    ds.sort((a, b) => ngayPhieuNhap(b.receipt) - ngayPhieuNhap(a.receipt))
    const ra: Array<{ it: any; sl: number }> = []
    let can = soLuong
    for (const it of ds) {
        if (can <= 0) break
        const con = so(it.quantity) - so(it.returnedQuantity) - (daGiu.get(it.id) || 0)
        if (con <= 0) continue
        const lay = Math.min(con, can)
        daGiu.set(it.id, (daGiu.get(it.id) || 0) + lay)
        ra.push({ it, sl: lay })
        can -= lay
    }
    return { ra, thieu: can }
}

function docDongVao(items: unknown): DongTraVao[] {
    if (!Array.isArray(items) || !items.length) throw new LoiTraNcc(400, 'Chọn ít nhất một mặt hàng để trả')
    if (items.length > TRAN_DONG) throw new LoiTraNcc(400, `Một phiếu trả tối đa ${TRAN_DONG} dòng — tách thành nhiều phiếu`)
    return items.map((x: any, i) => {
        const quantity = Number(x?.quantity)
        if (!Number.isInteger(quantity) || quantity <= 0) throw new LoiTraNcc(400, `Dòng ${i + 1}: số lượng trả phải là số nguyên lớn hơn 0`)
        const coGia = x?.unitPrice !== undefined && x?.unitPrice !== null && x?.unitPrice !== ''
        const unitPrice = coGia ? Number(x.unitPrice) : null
        if (coGia && (!Number.isFinite(unitPrice) || (unitPrice as number) < 0)) throw new LoiTraNcc(400, `Dòng ${i + 1}: giá trả không hợp lệ`)
        return {
            receiptItemId: x?.receiptItemId ? String(x.receiptItemId) : null,
            productId: x?.productId ? String(x.productId) : null,
            quantity, unitPrice,
            lyDo: x?.lyDo || x?.reason ? String(x.lyDo || x.reason).trim().slice(0, 200) || null : null,
        }
    })
}

/**
 * Lập KẾ HOẠCH trên client đang dùng: prisma khi xem trước, tx khi ghi thật — màn hình xem trước và số ghi xuống là một.
 * Không ghi gì.
 */
export async function lapKeHoachTra(client: any, v: LapPhieuTraVao, vatKhauTru: boolean): Promise<KeHoachTra> {
    const vao = docDongVao(v.items)
    const nguonKho: 'kho-chinh' | 'kho-hu' = v.nguonKho === 'kho-hu' ? 'kho-hu' : 'kho-chinh'
    const dongs: DongTraTinh[] = []
    let phieu: any = null
    let supplierId = v.supplierId ? String(v.supplierId) : null
    let supplierName = v.supplierName ? String(v.supplierName).trim() || null : null
    let branchId = v.branchId
    let khongRaPhieu = 0

    if (v.receiptId) {
        phieu = await client.importReceipt.findUnique({ where: { id: String(v.receiptId) }, include: { items: true } })
        if (!phieu) throw new LoiTraNcc(404, 'Không tìm thấy phiếu nhập — có thể đã bị xoá')
        if (!TRANG_THAI_TRA_DUOC.includes(phieu.status)) throw new LoiTraNcc(400, 'Chỉ trả được hàng của phiếu đã nhập kho')
        branchId = phieu.branchId ?? null
        supplierId = phieu.supplierId ?? null
        supplierName = phieu.supplierName ?? supplierName
        const daGiu = new Map<string, number>()
        for (const d of vao) {
            /* Máy khách cũ gửi productId: một mã nằm ở nhiều dòng của phiếu thì rải lần lượt; gửi receiptItemId thì đúng dòng đó. */
            const ungVien = (phieu.items as any[]).filter(it => d.receiptItemId ? it.id === d.receiptItemId : it.productId === d.productId)
            if (!ungVien.length) throw new LoiTraNcc(400, 'Có mặt hàng không nằm trong phiếu nhập này — tải lại trang rồi chọn lại')
            let can = d.quantity
            for (const it of ungVien) {
                if (can <= 0) break
                const con = so(it.quantity) - so(it.returnedQuantity) - (daGiu.get(it.id) || 0)
                const lay = Math.min(con, can)
                if (lay <= 0) continue
                if (d.unitPrice !== null && d.unitPrice !== undefined && d.unitPrice >= thanhTienDongNhap(it) / (so(it.quantity) || 1) + 1) {
                    throw new LoiTraNcc(400, `${it.productName}: giá trả ${fmt(d.unitPrice)}đ cao hơn giá nhập ${fmt(thanhTienDongNhap(it) / (so(it.quantity) || 1))}đ — kiểm lại số`)
                }
                const daTra = so(it.returnedQuantity) + (daGiu.get(it.id) || 0)
                dongs.push(tinhDongTraTheoPhieu(phieu, { ...it, returnedQuantity: daTra }, lay, d.unitPrice, vatKhauTru, d.lyDo))
                daGiu.set(it.id, (daGiu.get(it.id) || 0) + lay)
                can -= lay
            }
            if (can > 0) {
                const tong = ungVien.reduce((s, it) => s + so(it.quantity), 0), da = ungVien.reduce((s, it) => s + so(it.returnedQuantity), 0)
                throw new LoiTraNcc(400, `${ungVien[0].productName}: phiếu nhập ${tong}, đã trả ${da} — chỉ còn trả được ${Math.max(0, tong - da)}`)
            }
        }
    } else {
        if (supplierId) {
            const ncc = await client.supplier.findUnique({ where: { id: supplierId }, select: { id: true, name: true } })
            if (!ncc) throw new LoiTraNcc(404, 'Không tìm thấy nhà cung cấp — tải lại trang')
            supplierName = ncc.name
        }
        // Mã đã gộp ⇒ mã đang giữ hàng, SL × hệ số và giá ÷ hệ số, như lúc nhập hàng
        const gop = await giaiConTroGop(client, vao.map(d => d.productId || '').filter(Boolean))
        for (const d of vao) {
            const m = gop.get(d.productId || '')
            if (!m) continue
            const sl = d.quantity * m.heSo
            if (Math.abs(sl - Math.round(sl)) > 1e-6) throw new LoiTraNcc(400, `Mã ${m.tuSku} đã gộp vào ${m.sku} (1 = ${m.heSo} ${m.baseUnit || ''}) — chọn thẳng mã ${m.sku} với số lượng nguyên`, 'QUY_DOI_MA_GOP')
            d.productId = m.id
            d.quantity = Math.round(sl)
            if (d.unitPrice !== null && d.unitPrice !== undefined) d.unitPrice /= m.heSo
        }
        const dsMa = [...new Set(vao.map(d => d.productId).filter(Boolean))] as string[]
        const sp: any[] = await client.product.findMany({ where: { id: { in: dsMa } }, select: { id: true, name: true, sku: true, costPrice: true, productType: true } })
        const theoMa = new Map(sp.map(p => [p.id, p]))
        const daGiu = new Map<string, number>()
        for (const [i, d] of vao.entries()) {
            const p = d.productId ? theoMa.get(d.productId) : null
            if (!p) throw new LoiTraNcc(400, `Dòng ${i + 1}: không tìm thấy mặt hàng — có thể đã bị xoá`)
            let thieu = d.quantity
            if (supplierId) {
                const noi = await noiVePhieuNhap(client, p.id, supplierId, d.quantity, daGiu)
                thieu = noi.thieu
                for (const { it, sl } of noi.ra) {
                    const daTra = so(it.returnedQuantity) + (daGiu.get(it.id) || 0) - sl
                    dongs.push(tinhDongTraTheoPhieu(it.receipt, { ...it, returnedQuantity: daTra }, sl, d.unitPrice, vatKhauTru, d.lyDo))
                }
            }
            if (thieu > 0) {
                // Không lần ra phiếu nhập: giá trả gõ tay, không có thì giá nhập gần nhất rồi tới giá vốn
                let gia = d.unitPrice
                if (gia === null || gia === undefined) {
                    const cuoi = await client.inventoryTransaction.findFirst({ where: { productId: p.id, type: 'import', unitPrice: { gt: 0 } }, orderBy: { createdAt: 'desc' }, select: { unitPrice: true } })
                    gia = so(cuoi?.unitPrice) || so(p.costPrice)
                }
                khongRaPhieu += thieu
                dongs.push({
                    receiptItemId: null, receiptId: null, receiptCode: null, productId: p.id, productName: p.name, productSku: p.sku || '',
                    quantity: thieu, unitPrice: so(gia), total: Math.round(thieu * so(gia)), giaTriKho: Math.round(thieu * so(p.costPrice)),
                    giamGiaPhieu: 0, tienThue: 0, coHoaDon: false, lyDo: d.lyDo || null,
                })
            }
        }
    }

    // Kho: hàng có thật tới đâu
    const theoMa = new Map<string, { sl: number; ten: string; sku: string }>()
    for (const d of dongs) {
        const m = theoMa.get(d.productId) || { sl: 0, ten: d.productName, sku: d.productSku }
        m.sl += d.quantity
        theoMa.set(d.productId, m)
    }
    const ton = await docTonBan(client, branchId, [...theoMa.keys()])
    const amKho: KeHoachTra['amKho'] = []
    if (nguonKho === 'kho-chinh') {
        for (const [productId, m] of theoMa) {
            const p = ton.get(productId)
            if (!p) throw new LoiTraNcc(400, `${m.ten}: mặt hàng đã bị xoá khỏi danh mục — không trừ kho được`)
            if (laDichVu(p)) throw new LoiTraNcc(400, `${m.ten}: là dịch vụ, không có hàng để trả`)
            if (p.ton - m.sl < 0) amKho.push({ productId, productSku: m.sku, productName: m.ten, ton: p.ton, tra: m.sl })
        }
    } else {
        const khoId = await khoHuHong(client, branchId)
        if (!khoId) throw new LoiTraNcc(400, 'Cửa hàng chưa có kho hư hỏng — chọn trả từ kho chính')
        const ds: any[] = await client.warehouseStock.findMany({ where: { warehouseId: khoId, productId: { in: [...theoMa.keys()] } }, select: { productId: true, quantity: true } })
        const conHu = new Map(ds.map(x => [x.productId, Number(x.quantity) || 0]))
        for (const [productId, m] of theoMa) {
            const con = conHu.get(productId) || 0
            if (con < m.sl) throw new LoiTraNcc(400, `${m.ten}: kho hư hỏng chỉ còn ${Math.max(0, con)}, không đủ ${m.sl} để trả`, 'KHO_HU_THIEU')
        }
        await chiaLoKhoHu(client, khoId, dongs)
    }

    if (so(v.hoanTien) < 0) throw new LoiTraNcc(400, 'Số tiền NCC hoàn không được âm')
    const hoan = v.hoanDu ? congPhieuTra(dongs, 0).tongTien : Math.round(so(v.hoanTien))
    const tong = congPhieuTra(dongs, hoan)
    if (hoan > tong.tongTien) {
        throw new LoiTraNcc(400, `NCC hoàn ${fmt(hoan)}đ nhiều hơn giá trị hàng trả ${fmt(tong.tongTien)}đ — kiểm lại số tiền hoặc giá trả`)
    }
    const conLaiPhieuTruoc = phieu ? conLaiPhieu(phieu) : 0
    const chia = chiaTruNo(tong.truNo, conLaiPhieuTruoc)
    if (chia.truNoChung > 0 && !supplierId) {
        throw new LoiTraNcc(400, v.receiptId
            ? `Phiếu nhập này không gắn nhà cung cấp trong danh sách nên không trừ công nợ được — nhập đủ ${fmt(tong.tongTien)}đ NCC đã hoàn`
            : 'Chọn nhà cung cấp để trừ công nợ, hoặc nhập đủ số tiền NCC đã hoàn', 'THIEU_NCC')
    }
    return {
        ...tong, ...chia, dongs,
        receiptId: phieu?.id ?? null, receiptCode: phieu?.code ?? null, supplierId, supplierName, branchId, nguonKho,
        conLaiPhieuTruoc, amKho, khongRaPhieu,
    }
}

/**
 * Hàng ở kho hư hỏng: chọn lô để trừ (cũ trước) và tính lại phần giá trị CÒN NẰM trên TK 156. Hàng lấy từ kho chính sang vẫn
 * nằm ở 156; hàng khách trả bị hỏng thì vốn đã vào giá vốn 632 từ lúc bán, không quay lại 156 ⇒ NCC nhận lại phần đó là giảm
 * giá vốn (butToanTraNcc ghi Nợ 331 / Có 632), không được trừ 156 lần nữa.
 */
async function chiaLoKhoHu(client: any, khoId: string, dongs: DongTraTinh[]): Promise<void> {
    const dsMa = [...new Set(dongs.map(d => d.productId))]
    const lo: any[] = await client.damagedEntry.findMany({
        where: { warehouseId: khoId, loai: 'nhap', productId: { in: dsMa }, conLai: { gt: 0 } }, orderBy: { createdAt: 'asc' },
        select: { id: true, productId: true, conLai: true, nguon: true },
    })
    // Hàng hoàn sàn duyệt «hư hỏng» vào thẳng kho hư, không có lô (onlineOrders) — chỉ có dòng thẻ kho này
    const hoanSan: any[] = await client.inventoryTransaction.groupBy({
        by: ['productId'], where: { productId: { in: dsMa }, referenceType: 'return', reason: { contains: 'vào kho hư hỏng' } }, _sum: { quantity: true },
    })
    const conLo = new Map(lo.map(l => [l.id, so(l.conLai)]))
    const conHoan = new Map(hoanSan.map(h => [h.productId, so(h._sum?.quantity)]))
    for (const d of dongs) {
        let can = d.quantity, ngoaiSo = 0
        d.loHu = []
        for (const l of lo) {
            if (can <= 0) break
            const lay = l.productId === d.productId ? Math.min(can, conLo.get(l.id) || 0) : 0
            if (lay <= 0) continue
            conLo.set(l.id, (conLo.get(l.id) || 0) - lay)
            d.loHu.push({ id: l.id, soLuong: lay })
            if (l.nguon === 'ngoai') ngoaiSo += lay
            can -= lay
        }
        const hoan = Math.min(can, conHoan.get(d.productId) || 0)
        if (hoan > 0) { conHoan.set(d.productId, (conHoan.get(d.productId) || 0) - hoan); ngoaiSo += hoan }
        if (ngoaiSo > 0) d.giaTriKho = Math.round(d.giaTriKho * (d.quantity - ngoaiSo) / d.quantity)
    }
}

/** Ngày trả gõ tay: không nhận ngày mai, không nhận ngày trước phiếu nhập. */
function soatNgayTra(ngay: Date, phieu: any) {
    if (isNaN(ngay.getTime())) throw new LoiTraNcc(400, 'Ngày trả không đọc được')
    if (ngayVN(ngay) > ngayVN()) throw new LoiTraNcc(400, 'Ngày trả hàng không được sau hôm nay')
    if (phieu && ngayVN(ngay) < ngayVN(new Date(phieu.transactionDate || phieu.createdAt))) {
        throw new LoiTraNcc(400, `Ngày trả hàng không được trước ngày nhập của phiếu ${phieu.code}`)
    }
}

export interface KetQuaLapTra { phieu: any; daGhiTruoc: boolean; keHoach: KeHoachTra | null }

export async function lapPhieuTraNcc(prisma: any, v: LapPhieuTraVao): Promise<KetQuaLapTra> {
    const chan = await lyDoKhongLapTraNcc(prisma)
    if (chan) throw new LoiTraNcc(409, chan, 'KHO_DONG_BO')
    if (!(await coBangTraNcc(prisma))) throw new LoiTraNcc(503, 'Dữ liệu cửa hàng chưa nâng cấp xong cho phiếu trả hàng NCC — thử lại sau ít phút')

    const ngay = v.ngayTra ? new Date(v.ngayTra) : new Date()
    const phieuNhap = v.receiptId ? await prisma.importReceipt.findUnique({ where: { id: String(v.receiptId) }, select: { code: true, branchId: true, supplierId: true, transactionDate: true, createdAt: true } }) : null
    if (v.receiptId && !phieuNhap) throw new LoiTraNcc(404, 'Không tìm thấy phiếu nhập — có thể đã bị xoá')
    soatNgayTra(ngay, phieuNhap)
    const branchId = phieuNhap ? (phieuNhap.branchId ?? null) : v.branchId
    const khoa = await khoaSoChan(prisma, branchId, ngayButToan(ngay))
    if (khoa) throw new LoiTraNcc(423, `Kỳ kế toán đã khoá sổ đến ${khoa.lockDate} — chọn ngày trả khác hoặc mở khoá sổ`, 'PERIOD_LOCKED')

    const vatKhauTru = await docVatKhauTru(prisma)
    const cachGiaVon = await getCostPriceMethod(prisma)
    const coHoan = !!v.hoanDu || Math.round(so(v.hoanTien)) > 0
    const hoanBang = coHoan ? (v.hoanBang === 'bank' || v.bankAccountId ? 'bank' : 'cash') : null
    let bankAccountId: string | null = null
    if (hoanBang === 'bank' && v.bankAccountId) {
        const tk = await prisma.bankAccount.findUnique({ where: { id: String(v.bankAccountId) }, select: { id: true } })
        if (!tk) throw new LoiTraNcc(400, 'Tài khoản ngân hàng không tồn tại — tải lại danh sách rồi chọn lại')
        bankAccountId = tk.id
    }
    const maLenh = String(v.maLenh || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || null
    const code = await nextCode(prisma, 'supplierReturnCodeSeq', `THN-${ngayVN().replace(/-/g, '')}`, 3, '-', 'SupplierReturn', 'code')
    const nccKhoa = phieuNhap ? phieuNhap.supplierId : v.supplierId

    const kq = await prisma.$transaction(async (tx: any): Promise<KetQuaLapTra & { phieuThu: any }> => {
        // Cùng khoá với «Trả tiền NCC»: trả tiền và trả hàng của một NCC phải xếp hàng, không gạch chồng công nợ
        await tx.$queryRawUnsafe(`SELECT 1 AS ok FROM pg_advisory_xact_lock(hashtext($1))`, nccKhoa ? `tra-ncc:${nccKhoa}` : `tra-phieu:${v.receiptId || code}`)
        if (maLenh) {
            const daCo = await tx.supplierReturn.findUnique({ where: { maLenh }, include: { items: true } })
            if (daCo) return { phieu: daCo, daGhiTruoc: true, keHoach: null, phieuThu: null }
        }
        const kh = await lapKeHoachTra(tx, { ...v, branchId }, vatKhauTru)
        if (kh.amKho.length && !v.dongYAmKho) {
            throw new LoiTraNcc(409, `Sổ kho không đủ hàng để trả: ${kh.amKho.slice(0, 3).map(a => `${a.productSku || a.productName} còn ${a.ton}, trả ${a.tra}`).join('; ')}${kh.amKho.length > 3 ? ` và ${kh.amKho.length - 3} mã nữa` : ''}. Hàng có thật thì xác nhận vẫn trả (tồn trên sổ sẽ âm).`, 'AM_KHO', { amKho: kh.amKho })
        }

        // 1. Dòng phiếu nhập: đã trả bao nhiêu
        for (const d of kh.dongs) {
            if (!d.receiptItemId) continue
            const w: any[] = await tx.$queryRawUnsafe(
                `UPDATE "ImportReceiptItem" SET "returnedQuantity" = "returnedQuantity" + $2 WHERE id = $1 AND "returnedQuantity" + $2 <= quantity RETURNING id`, d.receiptItemId, d.quantity)
            if (!w.length) throw new LoiTraNcc(409, 'Phiếu nhập vừa có lần trả khác — chưa ghi gì, tải lại rồi làm lại', 'TRA_CONFLICT')
        }

        // 2. Công nợ: cấn vào chính phiếu nhập trước, dư xuống nợ chung
        if (kh.receiptId) {
            const p = await tx.importReceipt.findUnique({ where: { id: kh.receiptId }, select: { paidAmount: true, totalCost: true, status: true, paymentStatus: true } })
            const moi = so(p.paidAmount) + kh.truPhieu
            const data = {
                ...(kh.truPhieu > 0 ? { paidAmount: moi, paymentStatus: trangThaiTra(moi, so(p.totalCost)) } : {}),
                // Phiếu cũ còn mang trạng thái của bản trước ⇒ đưa về 'completed' (đã trả bao nhiêu nằm ở dòng hàng)
                ...(p.status !== 'completed' ? { status: 'completed' } : {}),
            }
            // updateMany với data rỗng luôn trả count 0 ⇒ NCC hoàn đủ tiền (không trừ nợ) thì bỏ qua bước này
            if (Object.keys(data).length) {
                const w = await tx.importReceipt.updateMany({ where: { id: kh.receiptId, paidAmount: p.paidAmount, paymentStatus: p.paymentStatus }, data })
                if (!w.count) throw new LoiTraNcc(409, 'Công nợ của phiếu nhập vừa đổi ở thao tác khác — chưa ghi gì, tải lại rồi làm lại', 'TRA_CONFLICT')
            }
        }
        if (kh.truNoChung > 0) await tx.supplier.update({ where: { id: kh.supplierId }, data: { payable: { decrement: kh.truNoChung } } })

        // 3. Kho
        if (kh.nguonKho === 'kho-hu') await xuatKhoHu(tx, kh, code, v)
        else await xuatKhoChinh(tx, kh, code, v, cachGiaVon, ngay)

        // 4. Tiền NCC hoàn ngay ⇒ phiếu thu (Sổ quỹ, Dòng tiền)
        let phieuThu: any = null
        if (kh.hoanTien > 0) {
            const moTa = `NCC ${kh.supplierName || ''} hoàn tiền hàng trả ${code}`.replace(/\s+/g, ' ')
            phieuThu = await tx.cashReceipt.create({
                data: {
                    description: moTa, amount: kh.hoanTien, category: 'refund', date: ngay,
                    receivedVia: hoanBang === 'bank' ? 'Chuyển khoản' : 'Tiền mặt', bankAccountId,
                    customerName: kh.supplierName, reference: code, branchId: kh.branchId,
                },
            })
            if (bankAccountId) {
                await tx.bankTransaction.create({ data: { bankAccountId, type: 'credit', amount: kh.hoanTien, description: moTa, reference: code, date: ngay } })
            }
        }

        // 5. Phiếu
        const phieu = await tx.supplierReturn.create({
            data: {
                code, status: 'completed',
                receiptId: kh.receiptId, receiptCode: kh.receiptCode, supplierId: kh.supplierId, supplierName: kh.supplierName, nguonKho: kh.nguonKho,
                soLuong: kh.soLuong, tienHang: kh.tienHang, giamGiaPhieu: kh.giamGiaPhieu, tienThue: kh.tienThue, tongTien: kh.tongTien, giaTriKho: kh.giaTriKho,
                hoanTien: kh.hoanTien, hoanBang: phieuThu ? hoanBang : null, bankAccountId: phieuThu ? bankAccountId : null, cashReceiptId: phieuThu?.id ?? null,
                truPhieu: kh.truPhieu, truNoChung: kh.truNoChung,
                canHoaDon: kh.canHoaDon,
                lyDo: v.lyDo ? String(v.lyDo).trim().slice(0, 300) || null : null, ghiChu: v.ghiChu ? String(v.ghiChu).trim().slice(0, 500) || null : null,
                ngayTra: ngay, maLenh, branchId: kh.branchId, userId: v.userId, userName: v.userName,
                items: {
                    create: kh.dongs.map(d => ({
                        receiptItemId: d.receiptItemId, receiptCode: d.receiptCode, productId: d.productId, productName: d.productName, productSku: d.productSku,
                        quantity: d.quantity, unitPrice: d.unitPrice, total: d.total, giaTriKho: d.giaTriKho, coHoaDon: d.coHoaDon, lyDo: d.lyDo,
                        loHu: d.loHu?.length ? JSON.stringify(d.loHu) : null,
                    })),
                },
            },
            include: { items: true },
        })

        // 6. Sổ kế toán — thiếu một dòng là quay đầu cả phiếu (ghi() nuốt lỗi rồi trả false)
        const can = butToanTraNcc(phieu, vatKhauTru)
        const daGhi = await postSupplierReturnJournal(tx, phieu, { branchId: kh.branchId, userId: v.userId, vatKhauTru })
        if (daGhi.created.length !== can.length) throw new LoiTraNcc(500, 'Không ghi được sổ kế toán cho phiếu trả — CHƯA ghi gì cả, thử lại', 'KHONG_GHI_DUOC_SO')
        return { phieu, daGhiTruoc: false, keHoach: kh, phieuThu }
    }, { timeout: 60000, maxWait: 15000 })

    if (!kq.daGhiTruoc) {
        await ghiNhatKy(prisma, v, 'create_supplier_return', kq.phieu)
        if (kq.phieuThu) emitEntityEvent(prisma, 'cash_receipt.created', phieuThuGon(kq.phieuThu), v.storeSchema || undefined).catch(() => { })
    }
    return { phieu: kq.phieu, daGhiTruoc: kq.daGhiTruoc, keHoach: kq.keHoach }
}

async function ghiNhatKy(prisma: any, nguoi: { userId: string | null; userName: string }, action: string, p: any, them?: Record<string, unknown>) {
    try {
        await prisma.auditLog.create({
            data: {
                userId: nguoi.userId, userName: nguoi.userName, action, entity: 'SupplierReturn', entityId: p.id,
                details: JSON.stringify({ code: p.code, phieuNhap: p.receiptCode, soLuong: p.soLuong, tongTien: p.tongTien, hoanTien: p.hoanTien, truPhieu: p.truPhieu, truNoChung: p.truNoChung, nguonKho: p.nguonKho, ...(them || {}) }),
            },
        })
    } catch { /* nhật ký hỏng không được chặn việc đã làm xong */ }
}

/** Trừ tồn bán được + thẻ kho + giá vốn bình quân (rút đúng giá trị sổ của hàng trả ra khỏi bình quân). */
async function xuatKhoChinh(tx: any, kh: KeHoachTra, code: string, v: LapPhieuTraVao, cachGiaVon: string, ngay: Date): Promise<void> {
    for (const d of kh.dongs) {
        const p = await tx.product.findUnique({ where: { id: d.productId }, select: { stock: true, costPrice: true } })
        const tonCu = so(p?.stock), tonMoi = tonCu - d.quantity
        await adjustSellableStock(tx, d.productId, kh.branchId, -d.quantity, 'import_return')
        let giaVon = so(p?.costPrice)
        if (cachGiaVon === 'average' && tonCu > 0 && tonMoi > 0) {
            const moi = Math.round((giaVon * tonCu - d.giaTriKho) / tonMoi)
            if (moi > 0 && moi !== p.costPrice) {
                await tx.product.update({ where: { id: d.productId }, data: { costPrice: moi } })
                giaVon = moi
            }
        }
        /* Hình dạng dòng thẻ kho giữ như bản cũ (web, thẻ kho, sổ nợ NCC đọc theo): note = số phiếu trả, referenceId = phiếu nhập gốc. */
        await tx.inventoryTransaction.create({
            data: {
                type: 'export', productId: d.productId, productName: d.productName, productSku: d.productSku, quantity: -d.quantity,
                reason: d.lyDo || v.lyDo || (d.receiptCode ? `Trả hàng nhập theo phiếu ${d.receiptCode}` : 'Trả hàng nhà cung cấp'),
                note: code, referenceId: d.receiptCode || code, referenceType: 'import_return',
                unitPrice: d.unitPrice, costPriceAfter: giaVon, supplierId: kh.supplierId, supplierName: kh.supplierName,
                branchId: kh.branchId, userId: v.userId, userName: v.userName, transactionDate: ngay,
            },
        })
    }
}

/** Trừ kho hư hỏng đúng các lô đã chia (chiaLoKhoHu). Tồn bán được không đổi ⇒ không ghi thẻ kho, chỉ ghi nhật ký kho hư hỏng. */
async function xuatKhoHu(tx: any, kh: KeHoachTra, code: string, v: LapPhieuTraVao): Promise<void> {
    const khoId = await khoHuHong(tx, kh.branchId)
    for (const d of kh.dongs) {
        await updateWarehouseStock(tx, khoId as string, d.productId, -d.quantity)
        for (const l of d.loHu || []) {
            const w = await tx.damagedEntry.updateMany({ where: { id: l.id, conLai: { gte: l.soLuong } }, data: { conLai: { decrement: l.soLuong } } })
            if (!w.count) throw new LoiTraNcc(409, 'Lô hàng hư vừa bị lượt xử khác trừ mất — chưa ghi gì, tải lại rồi làm lại', 'TRA_CONFLICT')
        }
        await tx.damagedEntry.create({
            data: {
                warehouseId: khoId, loai: 'xuat', productId: d.productId, nguonEntryId: d.loHu?.[0]?.id ?? null, productName: d.productName, productSku: d.productSku,
                quantity: d.quantity, cachXuLy: 'tra-ncc', lyDo: (d.lyDo || v.lyDo || null) as string | null, ghiChu: `Trả NCC ${kh.supplierName || ''} — phiếu ${code}`.replace(/\s+/g, ' '),
                branchId: kh.branchId, userId: v.userId, userName: v.userName,
            },
        })
    }
}

/* ───────────────────────────── 5. HUỶ PHIẾU ───────────────────────────── */

/**
 * Huỷ phiếu lập nhầm: hàng về đúng chỗ cũ, nợ NCC cộng lại đúng hai phần đã trừ, phiếu thu tiền hoàn thành «đã huỷ», bút toán
 * đảo ghi NGÀY HÔM NAY (không xoá dòng cũ). Phiếu còn nguyên ở trạng thái 'cancelled' để tra.
 */
export async function huyPhieuTraNcc(prisma: any, id: string, o: { lyDo?: string | null; userId: string | null; userName: string }): Promise<any> {
    const p = await prisma.supplierReturn.findUnique({ where: { id }, include: { items: true } })
    if (!p) throw new LoiTraNcc(404, 'Không tìm thấy phiếu trả hàng')
    if (p.status !== 'completed') throw new LoiTraNcc(409, `Phiếu ${p.code} đã huỷ trước đó`, 'DA_HUY')
    if (p.hdDieuChinhSo) {
        throw new LoiTraNcc(409, `Phiếu ${p.code} đã ghi hoá đơn điều chỉnh số ${p.hdDieuChinhSo} của NCC — bỏ số hoá đơn đó trước nếu ghi nhầm, rồi mới huỷ phiếu`, 'CO_HOA_DON')
    }
    const cachGiaVon = await getCostPriceMethod(prisma)
    const refs = refsOfSupplierReturn(p.code)
    const lyDo = o.lyDo ? String(o.lyDo).trim().slice(0, 300) || null : null

    const moi = await prisma.$transaction(async (tx: any) => {
        await tx.$queryRawUnsafe(`SELECT 1 AS ok FROM pg_advisory_xact_lock(hashtext($1))`, p.supplierId ? `tra-ncc:${p.supplierId}` : `tra-phieu:${p.receiptId || p.code}`)
        const gianh = await tx.supplierReturn.updateMany({
            where: { id, status: 'completed', hdDieuChinhSo: null },
            data: { status: 'cancelled', cancelledAt: new Date(), cancelledBy: o.userName, cancelReason: lyDo },
        })
        if (!gianh.count) throw new LoiTraNcc(409, 'Phiếu vừa đổi ở máy khác — tải lại rồi làm lại', 'DA_HUY')

        const khoHu = p.nguonKho === 'kho-hu' ? await khoHuHong(tx, p.branchId ?? null) : null
        if (p.nguonKho === 'kho-hu' && !khoHu) throw new LoiTraNcc(409, 'Kho hư hỏng của cửa hàng đã tắt — bật lại kho rồi mới huỷ được phiếu này')
        for (const d of p.items as any[]) {
            if (d.receiptItemId) await tx.importReceiptItem.updateMany({ where: { id: d.receiptItemId, returnedQuantity: { gte: d.quantity } }, data: { returnedQuantity: { decrement: d.quantity } } })
            if (khoHu) {
                await updateWarehouseStock(tx, khoHu, d.productId, d.quantity)
                let loDaTru: Array<{ id: string; soLuong: number }> = []
                try { loDaTru = d.loHu ? JSON.parse(d.loHu) : [] } catch { loDaTru = [] }
                for (const l of loDaTru) await tx.damagedEntry.updateMany({ where: { id: l.id }, data: { conLai: { increment: l.soLuong } } })
                await tx.damagedEntry.deleteMany({ where: { warehouseId: khoHu, loai: 'xuat', cachXuLy: 'tra-ncc', productId: d.productId, quantity: d.quantity, ghiChu: { endsWith: `phiếu ${p.code}` } } })
                continue
            }
            const sp = await tx.product.findUnique({ where: { id: d.productId }, select: { stock: true, costPrice: true } })
            if (!sp) continue   // mã đã bị xoá khỏi danh mục — không còn kho để cộng
            await adjustSellableStock(tx, d.productId, p.branchId ?? null, d.quantity, 'import_return_cancel')
            let giaVon = so(sp.costPrice)
            // Tồn đang ≤ 0 thì giữ giá vốn: lúc trả hết sạch kho, giá vốn cũng không đổi
            if (cachGiaVon === 'average' && so(sp.stock) > 0) {
                const g = Math.round((giaVon * so(sp.stock) + so(d.giaTriKho)) / (so(sp.stock) + d.quantity))
                if (g > 0 && g !== sp.costPrice) { await tx.product.update({ where: { id: d.productId }, data: { costPrice: g } }); giaVon = g }
            }
            await tx.inventoryTransaction.create({
                data: {
                    type: 'adjustment', productId: d.productId, productName: d.productName, productSku: d.productSku, quantity: d.quantity,
                    reason: `Huỷ phiếu trả hàng NCC ${p.code}`, note: p.code, referenceId: d.receiptCode || p.code, referenceType: 'import_return',
                    unitPrice: d.unitPrice, costPriceAfter: giaVon, supplierId: p.supplierId, supplierName: p.supplierName,
                    branchId: p.branchId ?? null, userId: o.userId, userName: o.userName,
                },
            })
        }

        if (p.receiptId && so(p.truPhieu) > 0) {
            const r = await tx.importReceipt.findUnique({ where: { id: p.receiptId }, select: { paidAmount: true, totalCost: true } })
            if (r) {
                const conTra = Math.max(0, so(r.paidAmount) - so(p.truPhieu))
                const w = await tx.importReceipt.updateMany({ where: { id: p.receiptId, paidAmount: r.paidAmount }, data: { paidAmount: conTra, paymentStatus: trangThaiTra(conTra, so(r.totalCost)) } })
                if (!w.count) throw new LoiTraNcc(409, 'Công nợ của phiếu nhập vừa đổi ở thao tác khác — chưa huỷ, tải lại rồi làm lại', 'TRA_CONFLICT')
            }
        }
        if (p.supplierId && so(p.truNoChung) > 0) await tx.supplier.updateMany({ where: { id: p.supplierId }, data: { payable: { increment: p.truNoChung } } })
        if (p.cashReceiptId) {
            const thu = await tx.cashReceipt.findUnique({ where: { id: p.cashReceiptId } })
            if (thu && thu.status !== 'cancelled') await huyPhieuThu(tx, thu, `Huỷ phiếu trả hàng NCC ${p.code}`)
        }

        /* Chỉ đảo dòng CÒN SỐNG: dòng thuế của tờ hoá đơn đã bỏ thì đảo rồi, đảo lần nữa là trùng khoá `reference` — Postgres huỷ luôn cả giao dịch. */
        const dsSo: any[] = await tx.journalEntry.findMany({ where: { reference: { in: [...refs, ...refs.map(x => `VOID-${x}`)] } }, select: { reference: true } })
        const co = new Set(dsSo.map(x => String(x.reference)))
        const song = refs.filter(x => co.has(x) && !co.has(`VOID-${x}`))
        if (await reverseJournalRefs(tx, song, { branchId: p.branchId ?? null, userId: o.userId }) !== song.length) {
            throw new LoiTraNcc(500, 'Không đảo được bút toán của phiếu trả — CHƯA huỷ gì cả, thử lại', 'KHONG_GHI_DUOC_SO')
        }
        return tx.supplierReturn.findUnique({ where: { id }, include: { items: true } })
    }, { timeout: 60000, maxWait: 15000 })
    await ghiNhatKy(prisma, o, 'cancel_supplier_return', moi, { lyDo })
    return moi
}

/* ───────────────────────────── 6. HOÁ ĐƠN ĐIỀU CHỈNH CỦA NCC ───────────────────────────── */

/**
 * NCC nhận hàng trả thì chính NCC lập hoá đơn điều chỉnh GIẢM (Thông tư 91/2026 Điều 10 khoản 5); bên mua giảm thuế đầu vào ở
 * kỳ của tờ điều chỉnh đó. Công ty: Nợ 331 / Có 1331 theo ngày tờ hoá đơn. Hộ kinh doanh: chỉ lưu số để đối chiếu.
 * `so` rỗng = bỏ hoá đơn đã ghi nhầm (đảo bút toán thuế).
 */
export async function ghiHoaDonDieuChinh(prisma: any, id: string, v: {
    so?: string | null; kyHieu?: string | null; ngay?: Date | null; tienHang?: number | null; tienThue?: number | null
    userId: string | null; userName: string
}): Promise<{ phieu: any; canhBao: string | null }> {
    const p = await prisma.supplierReturn.findUnique({ where: { id } })
    if (!p) throw new LoiTraNcc(404, 'Không tìm thấy phiếu trả hàng')
    if (p.status !== 'completed') throw new LoiTraNcc(409, `Phiếu ${p.code} đã huỷ — không ghi hoá đơn được`, 'DA_HUY')
    const soHd = String(v.so || '').trim().slice(0, 30)
    const vatKhauTru = await docVatKhauTru(prisma)

    let duLieu: any
    let canhBao: string | null = null
    if (!soHd) {
        duLieu = { hdDieuChinhSo: null, hdDieuChinhKyHieu: null, hdDieuChinhNgay: null, hdDieuChinhTien: null, hdDieuChinhThue: null }
    } else {
        const ngay = v.ngay ? new Date(v.ngay) : null
        if (!ngay || isNaN(ngay.getTime())) throw new LoiTraNcc(400, 'Nhập ngày của hoá đơn điều chỉnh — thuế đầu vào giảm theo kỳ của ngày này')
        if (ngayVN(ngay) > ngayVN()) throw new LoiTraNcc(400, 'Ngày hoá đơn điều chỉnh không được sau hôm nay')
        /* Màn hình có thể gửi số ÂM đúng như in trên tờ điều chỉnh giảm — ở đây lưu độ lớn phần giảm. */
        const tien = v.tienHang === null || v.tienHang === undefined ? p.tienHang - p.giamGiaPhieu : Math.abs(Math.round(so(v.tienHang)))
        const thue = v.tienThue === null || v.tienThue === undefined ? p.tienThue : Math.abs(Math.round(so(v.tienThue)))
        duLieu = { hdDieuChinhSo: soHd, hdDieuChinhKyHieu: String(v.kyHieu || '').trim().slice(0, 20) || null, hdDieuChinhNgay: ngay, hdDieuChinhTien: tien, hdDieuChinhThue: thue }
        const khoa = await khoaSoChan(prisma, p.branchId ?? null, ngayButToan(ngay))
        if (khoa) throw new LoiTraNcc(423, `Kỳ kế toán đã khoá sổ đến ${khoa.lockDate} — hoá đơn ngày ${ngayButToan(ngay)} nằm trong kỳ đã khoá`, 'PERIOD_LOCKED')
        const trung = await prisma.supplierReturn.findFirst({
            where: { id: { not: id }, status: 'completed', supplierId: p.supplierId, hdDieuChinhSo: soHd, hdDieuChinhKyHieu: duLieu.hdDieuChinhKyHieu }, select: { code: true },
        })
        if (trung) canhBao = `Hoá đơn số ${soHd} đã ghi ở phiếu trả ${trung.code} — một tờ ghi cho hai phiếu thì thuế đầu vào bị giảm hai lần nếu cả hai cùng ghi trọn số thuế.`
    }

    const phieu = await prisma.$transaction(async (tx: any) => {
        const w = await tx.supplierReturn.updateMany({ where: { id, status: 'completed' }, data: duLieu })
        if (!w.count) throw new LoiTraNcc(409, 'Phiếu vừa bị huỷ ở máy khác — tải lại', 'DA_HUY')
        const moi = await tx.supplierReturn.findUnique({ where: { id }, include: { items: true } })
        // Bút toán thuế: tờ cũ (nếu có) đảo rồi ghi lại bằng khoá kế tiếp — khoá `reference` là duy nhất, không ghi đè được
        const dsRef = refThueTraNcc(p.code)
        const coSo: any[] = await tx.journalEntry.findMany({ where: { reference: { in: [...dsRef, ...dsRef.map(x => `VOID-${x}`)] } }, select: { reference: true, amount: true, date: true } })
        const co = new Map(coSo.map(e => [String(e.reference), e]))
        const song = dsRef.find(x => co.has(x) && !co.has(`VOID-${x}`))
        const can = vatKhauTru && moi.hdDieuChinhSo ? Math.round(so(moi.hdDieuChinhThue)) : 0
        const cu = song ? co.get(song) : null
        if (cu && can > 0 && Math.round(so(cu.amount)) === can && String(cu.date) === ngayButToan(moi.hdDieuChinhNgay)) return moi
        if (song) {
            const n = await reverseJournalRefs(tx, [song], { branchId: p.branchId ?? null, userId: v.userId })
            if (n !== 1) throw new LoiTraNcc(500, 'Không đảo được bút toán thuế của hoá đơn cũ — chưa đổi gì, thử lại', 'KHONG_GHI_DUOC_SO')
        }
        if (can > 0) {
            const khoaMoi = dsRef.find(x => !co.has(x))
            if (!khoaMoi) throw new LoiTraNcc(409, 'Hoá đơn của phiếu này đã sửa quá nhiều lần — ghi bút toán thuế ở trang Kế toán')
            const kq = await postSupplierReturnJournal(tx, moi, { branchId: p.branchId ?? null, userId: v.userId, vatKhauTru, chiThue: khoaMoi })
            if (kq.created.length !== 1) throw new LoiTraNcc(500, 'Không ghi được bút toán giảm thuế đầu vào — chưa đổi gì, thử lại', 'KHONG_GHI_DUOC_SO')
        }
        return moi
    }, { timeout: 30000, maxWait: 15000 })
    await ghiNhatKy(prisma, v, 'supplier_return_invoice', phieu, { hoaDon: phieu.hdDieuChinhSo, thue: phieu.hdDieuChinhThue })
    return { phieu, canhBao }
}
