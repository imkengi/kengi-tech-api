// ─────────────────────────────────────────────────────────────────────────────
//  SƠ ĐỒ QUY TRÌNH CỦA CẢ CỬA HÀNG — lõi tính số (01/12/2026)
//
//  Chủ shop: "cái sơ đồ quy trình là cả cửa hàng luôn sao có mỗi đơn online". Bản đầu của
//  trang kengi.vn/workflow chỉ vẽ đường đi của đơn sàn; cửa hàng bán sỉ / bán quầy mở ra là
//  trang gần như trống. Lõi này trả về MỌI quy trình của cửa hàng — mua & nhập, kho, bán,
//  bán lưu động, giao hàng, thu tiền, hoá đơn, sổ sách, trả hàng, sửa chữa, nhân sự — mỗi
//  quy trình là vài KHÂU, mỗi khâu một con số và một màu.
//
//  Luật của lõi:
//    • MÀU DO MÁY CHỦ QUYẾT, web chỉ vẽ: đỏ = phải làm ngay · vàng = chờ cửa hàng xử lý ·
//      chay = đang chạy (chờ người khác / chưa tới lượt) · xanh = xong trong kỳ · trong =
//      không có gì · xam = KHÔNG ĐỌC ĐƯỢC.
//    • ĐỌC HỎNG ≠ 0. Phép đo nào hỏng thì khâu đó `so: null`, màu `xam`, tên phép đo vào
//      `khongDocDuoc` của quy trình. Không bao giờ trả 0 thay cho "không biết".
//    • VIỆC "PHẢI LÀM" LẤY LẠI TỪ lib/viecCanLam — không viết luật thứ hai. Sơ đồ và trang
//      Việc Cần Làm vì thế không thể nói khác nhau. Lõi này chỉ thêm những con số mà trang
//      đó không có: đang chạy tới đâu, xong bao nhiêu trong kỳ.
//    • Mã trạng thái là mã mà code THẬT SỰ GHI (đã dò route từng model + đo phân bố trên dữ
//      liệu thật), không lấy từ chú thích schema: vd StockTransfer chỉ từng ghi `completed`,
//      Transaction.vatStatus chỉ có `none` / `issued`, ShippingOrder nhận chuỗi tự do.
//    • Quy trình cửa hàng CHƯA TỪNG DÙNG (bảng không có dòng nào) ⇒ `daDung: false`, web gom
//      vào dải «Chưa dùng» thay vì vẽ một làn toàn số 0.
//    • Chạy TUẦN TỰ: pool prod mỗi cửa hàng chỉ 1 kết nối (cùng lý do với viecCanLam).
//    • Chỉ ĐỌC. Không tạo bảng, không sửa gì.
// ─────────────────────────────────────────────────────────────────────────────

import { TRANG_THAI_TINH } from './tinhLaiTongMuaKhach'
import type { KetQuaViecCanLam, ViecCanLam } from './viecCanLam'

export type MauKhau = 'do' | 'vang' | 'chay' | 'xanh' | 'trong' | 'xam'

export interface KhauQuyTrinh {
    khoa: string
    ten: string
    /** null = không đọc được — KHÔNG phải 0 */
    so: number | null
    mau: MauKhau
    /** chữ nhỏ dưới con số: đếm cái gì, đang chờ ai */
    donVi: string
    /** đếm trên chứng từ phát sinh TRONG KỲ (true) hay đang tồn đọng mọi ngày (false) */
    theoKy: boolean
    duongDan: string
    /** dòng phụ mức gấp (web tô đỏ) */
    canhBao?: string[]
    /** dòng phụ thường */
    ghiChu?: string[]
    /** có chữ ⇒ khâu này không áp dụng cho cửa hàng (lý do) — web không vẽ số */
    khongApDung?: string
}

export interface QuyTrinh {
    khoa: KhoaQuyTrinh
    ten: string
    moTa: string
    /** `chuoi` = các khâu nối tiếp nhau (web vẽ đường ray) · `diem` = các điểm kiểm đứng riêng */
    kieu: 'chuoi' | 'diem'
    /** `chinh` = nằm trên chuỗi mua → kho → bán → thu → hoá đơn → sổ; `phu` = quy trình hỗ trợ */
    nhom: 'chinh' | 'phu'
    /** cửa hàng đã từng dùng quy trình này chưa; null = không đọc được */
    daDung: boolean | null
    /** màu nặng nhất trong các khâu — để vẽ ô của quy trình trên bản đồ tổng */
    mau: MauKhau
    khau: KhauQuyTrinh[]
    /** tên các phép đo hỏng trong quy trình này */
    khongDocDuoc: string[]
    duongDan: string
}

export type KhoaQuyTrinh =
    | 'nhapHang' | 'kho' | 'banHang' | 'banLuuDong' | 'giaoHang' | 'thuTien' | 'hoaDon' | 'soSach'
    | 'traHang' | 'suaChua' | 'nhanSu'

export interface KetQuaSoDoQuyTrinh {
    quyTrinh: QuyTrinh[]
    /** việc bên «Việc cần làm» mà chưa khâu nào của sơ đồ vẽ (vd loại việc mới thêm sau này) — web liệt kê riêng, KHÔNG được bỏ rơi im lặng */
    viecKhac: Pick<ViecCanLam, 'ma' | 'tieuDe' | 'mucDo' | 'duongDan'>[]
    /** cửa hàng có kênh / đơn bán online không — web dựa vào đây để vẽ (hay bỏ) hai làn đơn sàn; null = không đọc được */
    coBanOnline: boolean | null
    tinhLuc: string
}

export interface ThamSoSoDo {
    /** đầu và cuối kỳ (mốc UTC của ngày giờ Việt Nam) cho các khâu `theoKy` */
    tu: Date
    den: Date
    branchFilter?: any
    bayGio?: Date
    /** kết quả lib/viecCanLam (route lấy từ CÙNG bộ đệm với trang Việc Cần Làm); null = không đọc được */
    viec: KetQuaViecCanLam | null
    /** số phiếu đã giao mà chưa có hoá đơn (hàng đợi HĐĐT) — route bơm vào vì luật nằm ở routes/einvoice */
    hangDoiHoaDon?: () => Promise<number>
}

/* ─── Nối sang lib/viecCanLam ───────────────────────────────────────────────── */

/** Mã việc bên lib/viecCanLam → TÊN PHÉP ĐO mà nó ghi vào `khongDocDuoc` khi đọc hỏng.
 *  scripts/check-so-do-quy-trinh.ts dò cả hai cột trong mã nguồn viecCanLam.ts: đổi tên bên đó mà quên ở đây là bộ kiểm đỏ. */
export const PHEP_DO_CUA_VIEC = {
    'het-hang': 'Hàng hết',
    'sap-het-hang': 'Hàng sắp hết',
    'ton-am': 'Tồn kho âm',
    'han-tra-ncc': 'Hạn trả NCC',
    'khach-no': 'Công nợ khách',
    'phieu-nhap-nhap': 'Phiếu nhập nháp',
    'bao-gia-cho': 'Báo giá chờ chốt',
    'sao-ke-chua-doi-soat': 'Sao kê chưa đối soát',
    'don-chua-vao-so': 'Đơn chưa vào sổ kế toán',
    'trung-so-hoa-don': 'Phiếu nhập trùng số hoá đơn',
    'tiktok-cho-xac-nhan-bang-chung': 'Vụ trả hàng sàn',
    'vu-tra-chua-khieu-nai': 'Vụ trả hàng sàn',
    'khieu-nai-thua': 'Vụ trả hàng sàn',
    'hang-hoan-hu-cho-khieu-nai': 'Hàng hoàn hư (giao thất bại)',
    'hang-hoan-chua-nhan': 'Hàng hoàn chưa nhận',
} as const
type MaViec = keyof typeof PHEP_DO_CUA_VIEC
/** Việc đã có chỗ trên sơ đồ nhưng KHÔNG đi qua bảng trên: đơn sàn chờ xử lý nằm ở làn đơn online của web, phiếu sửa chữa đang mở
 *  được vẽ thành từng khâu của quy trình sửa chữa. Việc nào không thuộc hai nhóm này và cũng không khâu nào dùng ⇒ `viecKhac`. */
const VIEC_DA_CO_CHO = new Set(['don-san-cho', 'sua-chua-mo'])

/* ─── Mã trạng thái — đúng những giá trị code đang ghi ──────────────────────── */

/** Đặt hàng NCC (routes/purchaseOrders STATUS_TRANSITIONS): draft → pending → confirmed → shipping → checking → received. */
const PO_CHO_CHOT = ['draft', 'pending']
const PO_DANG_VE = ['confirmed', 'shipping']
/** `rejected` = kiểm không đạt, chờ NCC xử lý rồi kiểm lại — vẫn nằm ở bàn kiểm của cửa hàng */
const PO_CHO_KIEM = ['checking', 'rejected']
/** Phiếu nhập đã cộng tồn (kể cả phiếu sau đó trả một phần / trả hết cho NCC) */
const NHAP_DA_VAO_KHO = ['completed', 'partial_return', 'returned']
/** Cùng bộ lọc với việc «han-tra-ncc» bên viecCanLam — phiếu còn nợ NCC là phiếu KHÔNG nằm trong các trạng thái này */
const NHAP_KHONG_TINH_NO = ['cancelled', 'draft', 'returned']
const CHUA_TRA_DU = ['unpaid', 'partial']
/** Chuyến bán lưu động (routes/salesTrips): `planned` / `loaded` là mã cũ, đọc như `loading` */
const XE_XEP_HANG = ['loading', 'planned', 'loaded']
const XE_DANG_BAN = ['active', 'paused']
/** Giao hàng: ShippingOrder nhận chuỗi tự do từ web — đây là các mã màn Giao Hàng đang dùng */
const GIAO_DANG_DI = ['picked_up', 'in_transit', 'out_for_delivery', 'shipping']
/** Sửa chữa (routes/repairs): received → repairing / warranty / sent_to_supplier → done / replaced → returned */
const SUA_DANG_LAM = ['repairing', 'warranty', 'diagnosing', 'waiting_part', 'processing']
const SUA_CHO_TRA_KHACH = ['done', 'replaced']
/** Hoá đơn điện tử: mỗi LẦN xuất là một dòng EInvoice riêng (SENT hoặc ERROR) — lần lỗi không tự biến mất khi xuất lại được */
const HD_DA_PHAT_HANH = ['SENT', 'SIGNED', 'REPLACED']
const HD_LAP_DO = ['DRAFT', 'SIGNED']
/** Danh mục mà đồng bộ KiotViet gắn cho dòng sổ quỹ kéo về (services/kiotvietSync) — bộ kiểm dò chuỗi này trong tệp đó */
export const DANH_MUC_SO_QUY_KV = 'Sổ quỹ KiotViet'
const MOT_NGAY = 86_400_000
/** Lỗi xuất hoá đơn cũ hơn ngần này ngày không còn soi (phiếu đã qua kỳ kê khai, xử lý ở trang HĐĐT) */
const NGAY_SOI_LOI_HD = 30
const TRAN_LOI_HD = 2000

const TEN_KENH: Record<string, string> = { direct: 'Tại quầy', van: 'Bán lưu động', delivery: 'Giao hàng', online: 'Online' }
const NANG: Record<MauKhau, number> = { do: 5, vang: 4, xam: 3, chay: 2, xanh: 1, trong: 0 }
const so = (n: number) => n.toLocaleString('vi-VN')

/** Màu của cả quy trình = màu nặng nhất trong các khâu. `xam` xếp TRÊN chay/xanh: còn khâu chưa đọc được thì chưa được coi là thông. */
export function mauCuaQuyTrinh(khau: Pick<KhauQuyTrinh, 'mau' | 'khongApDung'>[]): MauKhau {
    let mau: MauKhau = 'trong'
    for (const k of khau) if (!k.khongApDung && NANG[k.mau] > NANG[mau]) mau = k.mau
    return mau
}

/** Bộ gom của MỘT quy trình: phép đo hỏng thì ghi tên vào `hong` và trả null. */
interface BoDo { hong: string[]; doc(ten: string, fn: () => Promise<any>): Promise<any> }
const taoBoDo = (): BoDo => {
    const hong: string[] = []
    return {
        hong,
        async doc(ten, fn) {
            try { return await fn() } catch { if (!hong.includes(ten)) hong.push(ten); return null }
        },
    }
}

export async function tinhSoDoQuyTrinh(prisma: any, ts: ThamSoSoDo): Promise<KetQuaSoDoQuyTrinh> {
    const bo = ts.branchFilter ?? {}
    const bayGio = ts.bayGio ?? new Date()
    const trongKy = { gte: ts.tu, lte: ts.den }
    /* Ngày chứng từ THẬT: phiếu kéo từ phần mềm cũ có createdAt = lúc chạy nhập, transactionDate mới là ngày bán / ngày nhập.
     * Cùng cách viết với routes/importReceipts — vẫn dùng được chỉ mục. */
    const theoNgayChungTu = { OR: [{ transactionDate: trongKy }, { transactionDate: null, createdAt: trongKy }] }

    const viecTheoMa = new Map<string, ViecCanLam>((ts.viec?.items ?? []).map(v => [v.ma, v]))
    const viecDaVe = new Set<string>()
    /** Số của một việc bên «Việc cần làm»: không có việc ⇒ 0; phép đo của việc đó hỏng, hoặc cả bộ không đọc được ⇒ null. */
    const soViec = (ma: MaViec, b: BoDo): { so: number | null; viec?: ViecCanLam } => {
        const phepDo = PHEP_DO_CUA_VIEC[ma]
        viecDaVe.add(ma)
        if (!ts.viec || ts.viec.khongDocDuoc.includes(phepDo)) {
            if (!b.hong.includes(phepDo)) b.hong.push(phepDo)
            return { so: null }
        }
        const viec = viecTheoMa.get(ma)
        return { so: viec?.soLuong ?? 0, viec }
    }
    const mauViec = (v: ViecCanLam | undefined, soLuong: number | null): MauKhau =>
        soLuong === null ? 'xam' : !soLuong ? 'trong' : v?.mucDo === 'khan' ? 'do' : 'vang'
    /** Một khâu lấy nguyên từ một việc bên «Việc cần làm». */
    const khauTuViec = (ma: MaViec, b: BoDo, x: Pick<KhauQuyTrinh, 'khoa' | 'ten' | 'donVi' | 'duongDan'>): KhauQuyTrinh => {
        const { so: n, viec } = soViec(ma, b)
        return { ...x, so: n, mau: mauViec(viec, n), theoKy: false }
    }
    const khau = (x: Omit<KhauQuyTrinh, 'mau'> & { mau: MauKhau }): KhauQuyTrinh => ({ ...x, mau: x.so === null ? 'xam' : x.mau })
    /** Bảng có dòng nào chưa — để biết cửa hàng có dùng quy trình này không. Đọc hỏng ⇒ null. */
    const co = (b: BoDo, ten: string, model: string, where?: any): Promise<boolean | null> =>
        b.doc(ten, async () => !!(await prisma[model].findFirst({ ...(where ? { where } : {}), select: { id: true } })))
    const gop = (b: BoDo, x: Omit<QuyTrinh, 'mau' | 'khongDocDuoc'>): QuyTrinh => ({ ...x, mau: mauCuaQuyTrinh(x.khau), khongDocDuoc: b.hong })
    /** null (đọc hỏng) nếu có vế nào hỏng; false chỉ khi MỌI vế đọc được và đều không có. */
    const coMotTrong = (...ds: (boolean | null)[]): boolean | null => ds.some(x => x === true) ? true : ds.some(x => x === null) ? null : false

    const quyTrinh: QuyTrinh[] = []

    /* ═══ 1. MUA & NHẬP HÀNG ══════════════════════════════════════════════════ */
    let coPhieuNhap: boolean | null = null
    {
        const b = taoBoDo()
        const coDatHang = await co(b, 'Đặt hàng NCC', 'purchaseOrder')
        coPhieuNhap = await co(b, 'Phiếu nhập', 'importReceipt')
        const ds: KhauQuyTrinh[] = []
        if (coDatHang) {
            const choChot = await b.doc('Đặt hàng NCC', () => prisma.purchaseOrder.count({ where: { status: { in: PO_CHO_CHOT }, ...bo } }))
            ds.push(khau({
                khoa: 'dat-cho-chot', ten: 'Đơn đặt chờ chốt', so: choChot, mau: choChot ? 'vang' : 'trong',
                donVi: 'đơn · nháp / chờ duyệt', theoKy: false, duongDan: '/dashboard-purchase-orders',
            }))
            const dangVe = await b.doc('Đặt hàng NCC', () => prisma.purchaseOrder.count({ where: { status: { in: PO_DANG_VE }, ...bo } }))
            const treHen = dangVe ? await b.doc('Đặt hàng NCC', () => prisma.purchaseOrder.count({
                where: { status: { in: PO_DANG_VE }, expectedDate: { lt: dauNgayVN(bayGio) }, ...bo },
            })) : 0
            ds.push(khau({
                khoa: 'dat-dang-ve', ten: 'Hàng đang về', so: dangVe, mau: treHen ? 'vang' : dangVe ? 'chay' : 'trong',
                donVi: 'đơn · NCC đang giao', theoKy: false, duongDan: '/dashboard-purchase-orders',
                ...(treHen ? { ghiChu: [`${so(treHen)} đơn đã quá ngày hẹn giao`] } : {}),
            }))
            const choKiem = await b.doc('Đặt hàng NCC', () => prisma.purchaseOrder.count({ where: { status: { in: PO_CHO_KIEM }, ...bo } }))
            ds.push(khau({
                khoa: 'dat-cho-kiem', ten: 'Chờ kiểm hàng', so: choKiem, mau: choKiem ? 'vang' : 'trong',
                donVi: 'đơn · hàng về chờ kiểm nhập', theoKy: false, duongDan: '/dashboard-purchase-orders',
            }))
        }
        ds.push(khauTuViec('phieu-nhap-nhap', b, {
            khoa: 'nhap-nhap', ten: 'Phiếu nhập nháp', donVi: 'phiếu · hàng về chưa cộng tồn', duongDan: '/dashboard-import',
        }))
        const daNhap = await b.doc('Phiếu nhập', () => prisma.importReceipt.count({ where: { status: { in: NHAP_DA_VAO_KHO }, ...theoNgayChungTu, ...bo } }))
        ds.push(khau({
            khoa: 'da-nhap', ten: 'Đã nhập kho', so: daNhap, mau: daNhap ? 'xanh' : 'trong',
            donVi: 'phiếu nhập trong kỳ', theoKy: true, duongDan: '/dashboard-import',
        }))
        // Còn nợ NCC: đếm ở đây, còn "quá hạn / tới hạn" thì lấy NGUYÊN VĂN từ việc han-tra-ncc để hai nơi cùng một câu
        const conNo = { paymentStatus: { in: CHUA_TRA_DU }, status: { notIn: NHAP_KHONG_TINH_NO }, ...bo }
        const chuaTra = await b.doc('Nợ nhà cung cấp', () => prisma.importReceipt.count({ where: conNo }))
        const khongHan = chuaTra ? await b.doc('Nợ nhà cung cấp', () => prisma.importReceipt.count({ where: { ...conNo, dueDate: null } })) : 0
        const han = soViec('han-tra-ncc', b)
        ds.push(khau({
            khoa: 'chua-tra-ncc', ten: 'Chưa trả đủ nhà cung cấp', so: chuaTra,
            mau: han.viec ? (han.viec.mucDo === 'khan' ? 'do' : 'vang') : chuaTra ? 'chay' : 'trong',
            donVi: 'phiếu nhập còn nợ', theoKy: false, duongDan: '/dashboard-payment-due',
            ...(han.viec?.mucDo === 'khan' ? { canhBao: [han.viec.tieuDe] } : {}),
            ghiChu: [
                ...(han.viec && han.viec.mucDo !== 'khan' ? [han.viec.tieuDe] : []),
                ...(khongHan ? [`${so(khongHan)} phiếu chưa có hạn trả`] : []),
                ...(han.so === null ? ['Chưa đọc được hạn trả — chưa biết có phiếu quá hạn không'] : []),
            ],
        }))
        quyTrinh.push(gop(b, {
            khoa: 'nhapHang', ten: 'Mua & nhập hàng', moTa: 'Đặt hàng nhà cung cấp, nhập kho và trả tiền hàng',
            kieu: 'chuoi', nhom: 'chinh', daDung: coMotTrong(coDatHang, coPhieuNhap), khau: ds, duongDan: '/dashboard-import',
        }))
    }

    /* ═══ 2. KHO HÀNG ═════════════════════════════════════════════════════════ */
    {
        const b = taoBoDo()
        const coHang = await co(b, 'Hàng hoá', 'product')
        const coHangHu = await co(b, 'Kho hư hỏng', 'damagedEntry')
        const coChuyenKho = await co(b, 'Chuyển kho', 'stockTransfer')
        const ds: KhauQuyTrinh[] = [
            khauTuViec('het-hang', b, { khoa: 'het-hang', ten: 'Hết hàng', donVi: 'mã · tồn bằng 0 hoặc âm', duongDan: '/dashboard-products?stock=out_of_stock' }),
            khauTuViec('sap-het-hang', b, { khoa: 'sap-het', ten: 'Sắp hết hàng', donVi: 'mã · chạm tồn tối thiểu', duongDan: '/dashboard-products?stock=low_stock' }),
            khauTuViec('ton-am', b, { khoa: 'ton-am', ten: 'Tồn kho âm', donVi: 'mã · bán nhiều hơn số đã nhập', duongDan: '/dashboard-inventory?filter=negative' }),
        ]
        if (coHangHu) {
            // lô hư còn nằm trong kho hư hỏng = dòng NHẬP còn số chưa xử lý (bán tiếp / sửa xong / huỷ)
            const hu = await b.doc('Kho hư hỏng', () => prisma.damagedEntry.count({ where: { loai: 'nhap', conLai: { gt: 0 }, ...bo } }))
            ds.push(khau({
                khoa: 'hang-hu', ten: 'Hàng hư chờ xử lý', so: hu, mau: hu ? 'vang' : 'trong',
                donVi: 'lô · chờ sửa / bán tiếp / huỷ', theoKy: false, duongDan: '/dashboard-damaged-warehouse',
            }))
        }
        if (coChuyenKho) {
            const chuyen = await b.doc('Chuyển kho', () => prisma.stockTransfer.count({ where: { status: 'completed', createdAt: trongKy, ...bo } }))
            ds.push(khau({
                khoa: 'chuyen-kho', ten: 'Đã chuyển kho', so: chuyen, mau: chuyen ? 'xanh' : 'trong',
                donVi: 'phiếu chuyển trong kỳ', theoKy: true, duongDan: '/dashboard-warehouses',
            }))
        }
        quyTrinh.push(gop(b, {
            khoa: 'kho', ten: 'Kho hàng', moTa: 'Tồn kho có đủ bán không, có mã nào sai số không',
            kieu: 'diem', nhom: 'chinh', daDung: coHang, khau: ds, duongDan: '/dashboard-inventory',
        }))
    }

    /* ═══ 3. BÁN HÀNG ═════════════════════════════════════════════════════════ */
    const b3 = taoBoDo()
    const coPhieuBan = await co(b3, 'Phiếu bán', 'transaction')
    {
        const b = b3
        const coBaoGia = await co(b, 'Báo giá', 'quotation')
        const coDonDat = await co(b, 'Đơn đặt hàng', 'salesOrder')
        const ds: KhauQuyTrinh[] = []
        if (coBaoGia) ds.push(khauTuViec('bao-gia-cho', b, { khoa: 'bao-gia', ten: 'Báo giá chờ khách chốt', donVi: 'báo giá · khách chưa trả lời', duongDan: '/dashboard-quotations' }))
        if (coDonDat) {
            const cho = await b.doc('Đơn đặt hàng', () => prisma.salesOrder.count({ where: { status: 'pending', ...bo } }))
            ds.push(khau({
                khoa: 'don-dat-cho', ten: 'Đơn đặt chờ xử lý', so: cho, mau: cho ? 'vang' : 'trong',
                donVi: 'đơn · nhân viên sales gửi về', theoKy: false, duongDan: '/dashboard-employees-sales',
            }))
            const dangLam = await b.doc('Đơn đặt hàng', () => prisma.salesOrder.count({ where: { status: 'processing', ...bo } }))
            ds.push(khau({
                khoa: 'don-dat-dang-lam', ten: 'Đơn đang soạn', so: dangLam, mau: dangLam ? 'chay' : 'trong',
                donVi: 'đơn · đang xử lý', theoKy: false, duongDan: '/dashboard-employees-sales',
            }))
        }
        // «Đã bán» = TRANG_THAI_TINH (bán chịu `partial` VẪN là bán) — nhập hằng chung, không chép tập trạng thái
        const daBan = { status: { in: [...TRANG_THAI_TINH] }, ...theoNgayChungTu, ...bo }
        const phieuBan = await b.doc('Phiếu bán', () => prisma.transaction.count({ where: daBan }))
        const theoKenh: { channel: string; _count: { _all: number } }[] | null = phieuBan
            ? await b.doc('Phiếu bán', () => prisma.transaction.groupBy({ by: ['channel'], where: daBan, _count: { _all: true } }))
            : []
        const dongKenh = (theoKenh ?? [])
            .filter(k => k._count._all > 0)
            .sort((x, y) => y._count._all - x._count._all)
            .map(k => `${TEN_KENH[k.channel] ?? k.channel} ${so(k._count._all)}`)
        ds.push(khau({
            khoa: 'phieu-ban', ten: 'Đã bán', so: phieuBan, mau: phieuBan ? 'xanh' : 'trong',
            donVi: 'phiếu bán trong kỳ', theoKy: true, duongDan: '/dashboard-transactions',
            // một kênh duy nhất thì dòng chia kênh không nói thêm được gì
            ...(dongKenh.length > 1 ? { ghiChu: [dongKenh.join(' · ')] } : dongKenh.length === 1 ? { ghiChu: [`Toàn bộ: ${dongKenh[0]}`] } : {}),
        }))
        const huy = await b.doc('Phiếu bán', () => prisma.transaction.count({ where: { status: { in: ['voided', 'returned'] }, ...theoNgayChungTu, ...bo } }))
        ds.push(khau({
            khoa: 'phieu-huy', ten: 'Huỷ / trả cả phiếu', so: huy, mau: 'trong',
            donVi: 'phiếu trong kỳ đã huỷ hoặc trả hết', theoKy: true, duongDan: '/dashboard-transactions',
        }))
        quyTrinh.push(gop(b, {
            khoa: 'banHang', ten: 'Bán hàng', moTa: 'Từ báo giá, đơn đặt tới phiếu bán — mọi kênh: quầy, lưu động, giao hàng, online',
            kieu: 'chuoi', nhom: 'chinh', daDung: coMotTrong(coPhieuBan, coBaoGia, coDonDat), khau: ds, duongDan: '/dashboard-transactions',
        }))
    }

    /* ═══ 4. BÁN HÀNG LƯU ĐỘNG (xe) ═══════════════════════════════════════════ */
    {
        const b = taoBoDo()
        const coChuyen = await co(b, 'Chuyến bán lưu động', 'salesTrip')
        const ds: KhauQuyTrinh[] = []
        if (coChuyen) {
            const dem = (where: any) => b.doc('Chuyến bán lưu động', () => prisma.salesTrip.count({ where: { ...where, ...bo } }))
            const xep = await dem({ status: { in: XE_XEP_HANG } })
            const dangBan = await dem({ status: { in: XE_DANG_BAN } })
            const doiChieu = await dem({ status: 'reconciling' })
            const daChot = await dem({ status: 'closed', closedAt: trongKy })
            ds.push(
                khau({ khoa: 'xe-xep-hang', ten: 'Xếp hàng lên xe', so: xep, mau: xep ? 'vang' : 'trong', donVi: 'chuyến · chưa xuất phát', theoKy: false, duongDan: '/dashboard-sales-trips' }),
                khau({ khoa: 'xe-dang-ban', ten: 'Đang đi bán', so: dangBan, mau: dangBan ? 'chay' : 'trong', donVi: 'chuyến · đang chạy / tạm nghỉ', theoKy: false, duongDan: '/dashboard-sales-trips' }),
                khau({ khoa: 'xe-doi-chieu', ten: 'Chờ đối chiếu', so: doiChieu, mau: doiChieu ? 'vang' : 'trong', donVi: 'chuyến · về rồi, chưa chốt hàng & tiền', theoKy: false, duongDan: '/dashboard-sales-trips' }),
                khau({ khoa: 'xe-da-chot', ten: 'Đã chốt chuyến', so: daChot, mau: daChot ? 'xanh' : 'trong', donVi: 'chuyến chốt trong kỳ', theoKy: true, duongDan: '/dashboard-sales-trips' }),
            )
        }
        quyTrinh.push(gop(b, {
            khoa: 'banLuuDong', ten: 'Bán hàng lưu động', moTa: 'Chuyến xe mang hàng đi bán: xếp hàng, đi bán, về đối chiếu',
            kieu: 'chuoi', nhom: 'chinh', daDung: coChuyen, khau: ds, duongDan: '/dashboard-sales-trips',
        }))
    }

    /* ═══ 5. GIAO HÀNG (cửa hàng tự giao) ═════════════════════════════════════ */
    {
        const b = taoBoDo()
        const coGiao = await co(b, 'Giao hàng', 'shippingOrder')
        const ds: KhauQuyTrinh[] = []
        if (coGiao) {
            const dem = (where: any) => b.doc('Giao hàng', () => prisma.shippingOrder.count({ where: { ...where, ...bo } }))
            const chuanBi = await dem({ status: 'preparing' })
            const dangDi = await dem({ status: { in: GIAO_DANG_DI } })
            const thatBai = await dem({ status: 'failed' })
            const daGiao = await dem({ status: 'delivered', deliveredDate: trongKy })
            ds.push(
                khau({ khoa: 'giao-chuan-bi', ten: 'Chờ soạn & giao', so: chuanBi, mau: chuanBi ? 'vang' : 'trong', donVi: 'đơn giao · chưa xuất kho', theoKy: false, duongDan: '/dashboard-shipping' }),
                khau({ khoa: 'giao-dang-di', ten: 'Đang giao', so: dangDi, mau: dangDi ? 'chay' : 'trong', donVi: 'đơn giao · đang trên đường', theoKy: false, duongDan: '/dashboard-shipping' }),
                khau({ khoa: 'giao-that-bai', ten: 'Giao thất bại', so: thatBai, mau: thatBai ? 'vang' : 'trong', donVi: 'đơn giao · cần giao lại / huỷ', theoKy: false, duongDan: '/dashboard-shipping' }),
                khau({ khoa: 'giao-xong', ten: 'Đã giao', so: daGiao, mau: daGiao ? 'xanh' : 'trong', donVi: 'đơn giao xong trong kỳ', theoKy: true, duongDan: '/dashboard-shipping' }),
            )
        }
        quyTrinh.push(gop(b, {
            khoa: 'giaoHang', ten: 'Giao hàng', moTa: 'Đơn cửa hàng tự giao bằng xe và tài xế của mình',
            kieu: 'chuoi', nhom: 'chinh', daDung: coGiao, khau: ds, duongDan: '/dashboard-shipping',
        }))
    }

    /* ═══ 6. THU TIỀN & CÔNG NỢ ═══════════════════════════════════════════════ */
    {
        const b = taoBoDo()
        const banChiu = await b.doc('Phiếu bán chịu', () => prisma.transaction.count({
            where: {
                // loc-trang-thai-co-y: khâu này đếm ĐÚNG phiếu bán chịu chưa thu đủ; phiếu đã thu đủ nằm ở khâu «Đã bán» của quy trình Bán hàng
                status: 'partial', ...bo,
            },
        }))
        const thuNo = await b.doc('Thu nợ', () => prisma.debtEntry.count({ where: { type: 'payment', createdAt: trongKy } }))
        const ds: KhauQuyTrinh[] = [
            khau({
                khoa: 'ban-chiu', ten: 'Phiếu bán chịu', so: banChiu, mau: banChiu ? 'chay' : 'trong',
                donVi: 'phiếu · chưa thu đủ tiền', theoKy: false, duongDan: '/dashboard-debt',
            }),
            khauTuViec('khach-no', b, { khoa: 'khach-no', ten: 'Khách đang nợ', donVi: 'khách · còn tiền chưa thu', duongDan: '/dashboard-debt' }),
            khau({
                khoa: 'thu-no', ten: 'Đã thu nợ', so: thuNo, mau: thuNo ? 'xanh' : 'trong',
                donVi: 'lượt thu nợ trong kỳ', theoKy: true, duongDan: '/dashboard-debt',
            }),
        ]
        quyTrinh.push(gop(b, {
            khoa: 'thuTien', ten: 'Thu tiền & công nợ', moTa: 'Tiền bán chịu còn nằm ở khách và tiền đã thu về',
            kieu: 'chuoi', nhom: 'chinh', daDung: coPhieuBan, khau: ds, duongDan: '/dashboard-debt',
        }))
    }

    /* ═══ 7. HOÁ ĐƠN ĐIỆN TỬ ══════════════════════════════════════════════════ */
    {
        const b = taoBoDo()
        const coHoaDon = await co(b, 'Hoá đơn điện tử', 'eInvoice')
        const ds: KhauQuyTrinh[] = []
        if (coHoaDon) {
            if (ts.hangDoiHoaDon) {
                const cho = await b.doc('Hàng đợi hoá đơn', ts.hangDoiHoaDon)
                ds.push(khau({
                    khoa: 'hd-cho-xuat', ten: 'Chờ xuất hoá đơn', so: cho, mau: cho ? 'vang' : 'trong',
                    donVi: 'phiếu đã giao chưa có hoá đơn', theoKy: false, duongDan: '/dashboard-einvoice',
                }))
            }
            const lapDo = await b.doc('Hoá đơn điện tử', () => prisma.eInvoice.count({ where: { status: { in: HD_LAP_DO }, ...bo } }))
            ds.push(khau({
                khoa: 'hd-lap-do', ten: 'Lập dở chưa gửi', so: lapDo, mau: lapDo ? 'vang' : 'trong',
                donVi: 'hoá đơn nháp / đã ký chưa gửi thuế', theoKy: false, duongDan: '/dashboard-einvoice',
            }))
            const loi = await b.doc('Hoá đơn xuất lỗi', () => demPhieuXuatHoaDonLoi(prisma, bayGio, bo))
            ds.push(khau({
                khoa: 'hd-loi', ten: 'Xuất lỗi chưa xuất lại', so: loi?.so ?? null, mau: loi?.so ? 'do' : 'trong',
                donVi: `phiếu · ${NGAY_SOI_LOI_HD} ngày gần đây`, theoKy: false, duongDan: '/dashboard-einvoice',
                ...(loi?.chamTran ? { ghiChu: [`Mới soi ${so(TRAN_LOI_HD)} lần xuất lỗi gần nhất — số thật có thể nhiều hơn`] } : {}),
            }))
            const daGui = await b.doc('Hoá đơn điện tử', () => prisma.eInvoice.count({ where: { status: 'SENT', createdAt: trongKy, ...bo } }))
            ds.push(khau({
                khoa: 'hd-da-gui', ten: 'Đã phát hành', so: daGui, mau: daGui ? 'xanh' : 'trong',
                donVi: 'hoá đơn gửi thuế trong kỳ', theoKy: true, duongDan: '/dashboard-einvoice',
            }))
        }
        quyTrinh.push(gop(b, {
            khoa: 'hoaDon', ten: 'Hoá đơn điện tử', moTa: 'Phiếu đã bán có hoá đơn hợp lệ gửi cơ quan thuế chưa',
            kieu: 'chuoi', nhom: 'chinh', daDung: coHoaDon, khau: ds, duongDan: '/dashboard-einvoice',
        }))
    }

    /* ═══ 8. SỔ SÁCH & QUỸ ════════════════════════════════════════════════════ */
    {
        const b = taoBoDo()
        const coKhoanChi = await co(b, 'Khoản chi', 'expense')
        const coSaoKe = await co(b, 'Sao kê ngân hàng', 'bankTransaction')
        const coButToan = await co(b, 'Sổ nhật ký', 'journalEntry')
        const ds: KhauQuyTrinh[] = []
        if (coKhoanChi) {
            /* `pending` = khoản chi CHỜ DUYỆT (kéo từ phần mềm cũ, quét từ hộp thư, hoá đơn XML) — duyệt xong mới thành `active`.
             * Chưa duyệt thì chưa vào báo cáo chi phí. */
            const choDuyet = await b.doc('Khoản chi', () => prisma.expense.count({ where: { status: 'pending', ...bo } }))
            // phần lớn hàng chờ ở cửa hàng dùng KiotViet là dòng SỔ QUỸ kéo về (chuyển / rút tiền, trả NCC) — nói rõ để con số nghìn dòng không bị hiểu là nghìn khoản chi phí
            const tuSoQuy = choDuyet ? await b.doc('Khoản chi', () => prisma.expense.count({ where: { status: 'pending', category: DANH_MUC_SO_QUY_KV, ...bo } })) : 0
            ds.push(khau({
                khoa: 'chi-cho-duyet', ten: 'Khoản chi chờ duyệt', so: choDuyet, mau: choDuyet ? 'vang' : 'trong',
                donVi: 'khoản · chưa vào sổ chi', theoKy: false, duongDan: '/dashboard-expenses',
                ...(tuSoQuy ? { ghiChu: [`${so(tuSoQuy)} dòng là sổ quỹ kéo từ KiotViet`] } : {}),
            }))
            const daGhi = await b.doc('Khoản chi', () => prisma.expense.count({ where: { status: 'active', date: trongKy, ...bo } }))
            ds.push(khau({
                khoa: 'chi-da-ghi', ten: 'Đã ghi chi', so: daGhi, mau: daGhi ? 'xanh' : 'trong',
                donVi: 'khoản chi trong kỳ', theoKy: true, duongDan: '/dashboard-expenses',
            }))
        }
        if (coSaoKe) {
            ds.push(khauTuViec('sao-ke-chua-doi-soat', b, { khoa: 'sao-ke', ten: 'Sao kê chưa đối soát', donVi: 'dòng · tiền chưa gắn vào phiếu', duongDan: '/dashboard-ebanking' }))
        }
        if (coPhieuNhap) {
            ds.push(khauTuViec('trung-so-hoa-don', b, { khoa: 'trung-so-hd', ten: 'Số hoá đơn nhập bị trùng', donVi: 'số hoá đơn · cùng một tờ vào sổ hai lần', duongDan: '/dashboard-import' }))
        }
        // «Đơn đã bán chưa vào sổ» chỉ có nghĩa với cửa hàng ghi sổ kép — viecCanLam tự im với hộ kinh doanh / cửa hàng tắt ghi sổ,
        // ở đây phải NÓI RÕ là không áp dụng, kẻo số 0 bị hiểu thành "đã soát, không thiếu"
        const cai = await b.doc('Cài đặt cửa hàng', () => prisma.storeSettings.findFirst({ select: { autoCreateJournalEntries: true, businessType: true } }))
        const loaiHinh = String((cai as any)?.businessType || 'company')
        const khongSoKep = (cai as any)?.autoCreateJournalEntries === false ? 'Cửa hàng đang tắt ghi sổ tự động'
            : loaiHinh === 'household' || loaiHinh === 'individual' ? 'Hộ / cá nhân kinh doanh không bắt buộc ghi sổ kép' : ''
        if (khongSoKep) {
            ds.push({ khoa: 'chua-vao-so', ten: 'Phiếu bán chưa vào sổ', so: 0, mau: 'trong', donVi: '', theoKy: false, duongDan: '/dashboard-accounting/reconcile', khongApDung: khongSoKep })
        } else {
            ds.push(khauTuViec('don-chua-vao-so', b, { khoa: 'chua-vao-so', ten: 'Phiếu bán chưa vào sổ', donVi: 'phiếu · 30 ngày gần đây thiếu bút toán', duongDan: '/dashboard-accounting/reconcile' }))
        }
        quyTrinh.push(gop(b, {
            khoa: 'soSach', ten: 'Sổ sách & quỹ', moTa: 'Khoản chi, sao kê ngân hàng và bút toán đã khớp với chứng từ chưa',
            kieu: 'diem', nhom: 'chinh', daDung: coMotTrong(coKhoanChi, coSaoKe, coButToan, coPhieuNhap), khau: ds, duongDan: '/dashboard-accounting/reconcile',
        }))
    }

    /* ═══ 9. TRẢ HÀNG ═════════════════════════════════════════════════════════ */
    const b9 = taoBoDo()
    const coDonSan = await co(b9, 'Đơn sàn', 'onlineOrder')
    {
        const b = b9
        const coPhieuTra = await co(b, 'Phiếu trả hàng', 'returnOrder')
        const ds: KhauQuyTrinh[] = []
        // Vụ trả trên sàn: lấy nguyên các việc bên «Việc cần làm» (luật khiếu nại nằm ở lib/viecVuTra) — chỉ vẽ khi cửa hàng có đơn sàn
        if (coDonSan) {
            const TRA = '/dashboard-online-orders?tab=returns'
            ds.push(
                khauTuViec('vu-tra-chua-khieu-nai', b, { khoa: 'tra-chua-khieu-nai', ten: 'Vụ trả chưa khiếu nại', donVi: 'vụ · sàn sắp tự chấp nhận', duongDan: TRA }),
                khauTuViec('tiktok-cho-xac-nhan-bang-chung', b, { khoa: 'tra-cho-bang-chung', ten: 'Chờ xác nhận bằng chứng', donVi: 'vụ TikTok · hạn 24 giờ', duongDan: TRA }),
                khauTuViec('hang-hoan-hu-cho-khieu-nai', b, { khoa: 'tra-hang-hu', ten: 'Hàng hoàn hư / tráo', donVi: 'kiện · chờ khiếu nại thắng', duongDan: TRA }),
                khauTuViec('khieu-nai-thua', b, { khoa: 'tra-khieu-nai-thua', ten: 'Khiếu nại bị từ chối', donVi: 'vụ · xem khiếu nại lại', duongDan: TRA }),
            )
            // kiện hoàn đang về là việc của ĐVVC, chỉ thành việc của cửa hàng khi quá lâu (viecCanLam đổi mức lúc có kiện quá 14 ngày)
            const hoan = soViec('hang-hoan-chua-nhan', b)
            ds.push(khau({
                khoa: 'tra-hang-dang-ve', ten: 'Hàng hoàn đang về', so: hoan.so,
                mau: !hoan.so ? 'trong' : hoan.viec?.mucDo === 'nhac' ? 'chay' : 'vang',
                donVi: 'kiện · chưa có video mở hàng', theoKy: false, duongDan: TRA,
                ...(hoan.viec && hoan.viec.mucDo !== 'nhac' ? { ghiChu: [hoan.viec.tieuDe] } : {}),
            }))
        }
        if (coPhieuTra) {
            const trongKyTra = await b.doc('Phiếu trả hàng', () => prisma.returnOrder.count({ where: { createdAt: trongKy } }))
            ds.push(khau({
                // màu trung tính: phiếu trả tại quầy ghi là xong ngay, phiếu trả sàn thì còn dài — một con số gộp không kết luận được gì
                khoa: 'tra-trong-ky', ten: 'Phiếu trả đã ghi', so: trongKyTra, mau: 'trong',
                donVi: 'phiếu trả lập trong kỳ', theoKy: true, duongDan: '/dashboard-returns',
            }))
        }
        quyTrinh.push(gop(b, {
            khoa: 'traHang', ten: 'Trả hàng', moTa: 'Khách trả hàng tại cửa hàng và các vụ trả / hoàn trên sàn',
            kieu: 'diem', nhom: 'phu', daDung: coMotTrong(coPhieuTra, coDonSan), khau: ds, duongDan: '/dashboard-returns',
        }))
    }

    /* ═══ 10. SỬA CHỮA & BẢO HÀNH ═════════════════════════════════════════════ */
    {
        const b = taoBoDo()
        const coSua = await co(b, 'Phiếu sửa chữa', 'repair')
        const ds: KhauQuyTrinh[] = []
        if (coSua) {
            // KHÔNG lọc chi nhánh — màn Sửa Chữa cũng không lọc; lọc ở đây thì sơ đồ và màn gốc ra hai con số
            const dem = (where: any) => b.doc('Phiếu sửa chữa', () => prisma.repair.count({ where }))
            const moiNhan = await dem({ status: 'received' })
            const dangSua = await dem({ status: { in: SUA_DANG_LAM } })
            const guiNcc = await dem({ status: 'sent_to_supplier' })
            const choTra = await dem({ status: { in: SUA_CHO_TRA_KHACH } })
            const daTra = await dem({ status: 'returned', updatedAt: trongKy })
            ds.push(
                khau({ khoa: 'sua-moi-nhan', ten: 'Mới tiếp nhận', so: moiNhan, mau: moiNhan ? 'vang' : 'trong', donVi: 'máy · chưa bắt tay xử lý', theoKy: false, duongDan: '/dashboard-repairs' }),
                khau({ khoa: 'sua-dang-lam', ten: 'Đang sửa', so: dangSua, mau: dangSua ? 'chay' : 'trong', donVi: 'máy · đang sửa / bảo hành', theoKy: false, duongDan: '/dashboard-repairs' }),
                khau({ khoa: 'sua-gui-ncc', ten: 'Gửi nhà cung cấp', so: guiNcc, mau: guiNcc ? 'chay' : 'trong', donVi: 'máy · đang ở hãng / NCC', theoKy: false, duongDan: '/dashboard-repairs' }),
                khau({ khoa: 'sua-cho-tra', ten: 'Xong, chờ trả khách', so: choTra, mau: choTra ? 'vang' : 'trong', donVi: 'máy · gọi khách tới lấy', theoKy: false, duongDan: '/dashboard-repairs' }),
                khau({ khoa: 'sua-da-tra', ten: 'Đã trả khách', so: daTra, mau: daTra ? 'xanh' : 'trong', donVi: 'máy trả trong kỳ', theoKy: true, duongDan: '/dashboard-repairs' }),
            )
        }
        quyTrinh.push(gop(b, {
            khoa: 'suaChua', ten: 'Sửa chữa & bảo hành', moTa: 'Máy của khách gửi sửa: nhận, sửa, gửi hãng, trả lại',
            kieu: 'chuoi', nhom: 'phu', daDung: coSua, khau: ds, duongDan: '/dashboard-repairs',
        }))
    }

    /* ═══ 11. NHÂN SỰ ═════════════════════════════════════════════════════════ */
    {
        const b = taoBoDo()
        const coChamCong = await co(b, 'Chấm công', 'attendance')
        const coLuong = await co(b, 'Bảng lương', 'payrollPeriod')
        const ds: KhauQuyTrinh[] = []
        if (coChamCong) {
            // cắt kỳ theo GIỜ VÀO CA thật; cột `date` là ngày UTC nên ca trước 7 giờ sáng sẽ rơi sang hôm trước nếu cắt theo nó
            const cong = await b.doc('Chấm công', () => prisma.attendance.count({ where: { OR: [{ checkIn: trongKy }, { checkIn: null, date: trongKy }] } }))
            ds.push(khau({
                khoa: 'cham-cong', ten: 'Chấm công', so: cong, mau: cong ? 'xanh' : 'trong',
                donVi: 'lượt chấm công trong kỳ', theoKy: true, duongDan: '/dashboard-attendance',
            }))
        }
        if (coLuong) {
            const dem = (where: any) => b.doc('Bảng lương', () => prisma.payrollPeriod.count({ where: { ...where, ...bo } }))
            // 'calculated' = đã tính lương, chưa chốt (routes/payroll.ts từ 01/12/2026) — vẫn là việc chưa xong
            const nhap = await dem({ status: { in: ['draft', 'calculated'] } })
            const choTra = await dem({ status: 'confirmed' })
            const daTra = await dem({ status: 'paid', paidAt: trongKy })
            ds.push(
                khau({ khoa: 'luong-nhap', ten: 'Bảng lương chưa chốt', so: nhap, mau: nhap ? 'vang' : 'trong', donVi: 'kỳ lương · nháp / đã tính', theoKy: false, duongDan: '/dashboard-payroll' }),
                khau({ khoa: 'luong-cho-tra', ten: 'Đã chốt, chưa trả', so: choTra, mau: choTra ? 'vang' : 'trong', donVi: 'kỳ lương · chờ chi', theoKy: false, duongDan: '/dashboard-payroll' }),
                khau({ khoa: 'luong-da-tra', ten: 'Đã trả lương', so: daTra, mau: daTra ? 'xanh' : 'trong', donVi: 'kỳ lương chi trong kỳ', theoKy: true, duongDan: '/dashboard-payroll' }),
            )
        }
        quyTrinh.push(gop(b, {
            khoa: 'nhanSu', ten: 'Nhân sự', moTa: 'Chấm công và bảng lương',
            kieu: 'diem', nhom: 'phu', daDung: coMotTrong(coChamCong, coLuong), khau: ds, duongDan: '/dashboard-attendance',
        }))
    }

    const coKenh = coDonSan === true ? true : await taoBoDo().doc('Kênh bán online', async () => !!(await prisma.onlineChannel.findFirst({ select: { id: true } })))
    const viecKhac = (ts.viec?.items ?? [])
        .filter(v => !viecDaVe.has(v.ma) && !VIEC_DA_CO_CHO.has(v.ma))
        .map(v => ({ ma: v.ma, tieuDe: v.tieuDe, mucDo: v.mucDo, duongDan: v.duongDan }))
    return { quyTrinh, viecKhac, coBanOnline: coDonSan === true ? true : coMotTrong(coDonSan, coKenh), tinhLuc: bayGio.toISOString() }
}

/** 00:00 hôm nay theo giờ Việt Nam (mốc UTC). */
function dauNgayVN(moc: Date): Date {
    const vn = new Date(moc.getTime() + 7 * 3_600_000)
    return new Date(Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate()) - 7 * 3_600_000)
}
const chuoiNgayVN = (moc: Date) => new Date(moc.getTime() + 7 * 3_600_000).toISOString().slice(0, 10)

export const KY_MAC_DINH_NGAY = 7
export const KY_TOI_DA_NGAY = 31

/**
 * Kỳ của sơ đồ từ chuỗi truy vấn `?tu=YYYY-MM-DD&den=YYYY-MM-DD` (NGÀY Việt Nam).
 * Thiếu / hỏng ⇒ 7 ngày gần nhất. `den` ở tương lai ⇒ hôm nay. Dài hơn 31 ngày ⇒ lấy 31 ngày CUỐI — và trả lại đúng
 * `tuNgay` / `denNgay` đã dùng để web in ra kỳ THẬT, không cắt ngầm.
 */
export function kySoDo(q: { tu?: unknown; den?: unknown }, bayGio: Date = new Date()): { tuNgay: string; denNgay: string; tu: Date; den: Date } {
    const hopLe = (v: unknown): string | null => {
        const c = String(v ?? '')
        return /^\d{4}-\d{2}-\d{2}$/.test(c) && !isNaN(new Date(`${c}T00:00:00+07:00`).getTime()) && chuoiNgayVN(new Date(`${c}T12:00:00+07:00`)) === c ? c : null
    }
    const lui = (ngay: string, soNgay: number) => chuoiNgayVN(new Date(new Date(`${ngay}T12:00:00+07:00`).getTime() - soNgay * MOT_NGAY))
    const homNay = chuoiNgayVN(bayGio)
    let denNgay = hopLe(q.den) ?? homNay
    if (denNgay > homNay) denNgay = homNay
    let tuNgay = hopLe(q.tu) ?? lui(denNgay, KY_MAC_DINH_NGAY)
    if (tuNgay > denNgay) tuNgay = denNgay
    if (tuNgay < lui(denNgay, KY_TOI_DA_NGAY - 1)) tuNgay = lui(denNgay, KY_TOI_DA_NGAY - 1)
    return { tuNgay, denNgay, tu: new Date(`${tuNgay}T00:00:00+07:00`), den: new Date(`${denNgay}T23:59:59.999+07:00`) }
}

/**
 * Số PHIẾU BÁN có lần xuất hoá đơn LỖI trong 30 ngày mà tới giờ vẫn chưa có tờ nào phát hành được.
 *
 * Vì sao không đếm thẳng dòng `ERROR`: mỗi LẦN xuất tạo một dòng EInvoice mới (SENT hoặc ERROR). Xuất lỗi rồi xuất lại
 * được thì dòng ERROR cũ vẫn nằm đó — đếm dòng là báo "lỗi" cho những phiếu đã có hoá đơn đàng hoàng. Phiếu đã huỷ / trả
 * hết thì không còn cần hoá đơn nên cũng không tính.
 */
export async function demPhieuXuatHoaDonLoi(prisma: any, bayGio: Date, bo: any = {}): Promise<{ so: number; chamTran: boolean }> {
    const tu = new Date(bayGio.getTime() - NGAY_SOI_LOI_HD * MOT_NGAY)
    const loi: { transactionId: string | null }[] = await prisma.eInvoice.findMany({
        where: { status: 'ERROR', transactionId: { not: null }, createdAt: { gte: tu }, ...bo },
        select: { transactionId: true },
        orderBy: { createdAt: 'desc' },
        take: TRAN_LOI_HD,
    })
    const ma = [...new Set(loi.map(e => e.transactionId).filter((x): x is string => !!x))]
    if (!ma.length) return { so: 0, chamTran: false }
    const daCo: { transactionId: string | null }[] = await prisma.eInvoice.findMany({
        where: { transactionId: { in: ma }, status: { in: HD_DA_PHAT_HANH } },
        select: { transactionId: true },
    })
    const coHoaDon = new Set(daCo.map(e => e.transactionId))
    const conLai = ma.filter(id => !coHoaDon.has(id))
    if (!conLai.length) return { so: 0, chamTran: loi.length >= TRAN_LOI_HD }
    const conBan: { id: string }[] = await prisma.transaction.findMany({
        where: { id: { in: conLai }, status: { in: [...TRANG_THAI_TINH] } },
        select: { id: true },
    })
    return { so: conBan.length, chamTran: loi.length >= TRAN_LOI_HD }
}
