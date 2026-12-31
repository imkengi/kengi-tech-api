/**
 * DÒNG TIỀN THEO KỲ — một nguồn số cho trang Dòng Tiền (02/12/2026).
 *
 * Chủ shop: "sửa lại phần dòng tiền cho dễ nhìn và hoạt động đúng". Đo prod chỉ đọc 02/12/2026, trang cũ
 * (trình duyệt tự ghép bốn nguồn) sai ở gốc:
 *   - thẻ «Tổng chi» cộng MỌI phiếu chi từ trước tới nay (danh sách phiếu chi tải không kèm ngày) trong khi
 *     «Tổng thu» theo kỳ ⇒ chênh lệch vô nghĩa, cửa hàng đồng bộ sổ quỹ KiotViet nhiều năm thấy chi khổng lồ;
 *   - phiếu chi 'pending' đều cộng vào chi — gồm cả hoá đơn đầu vào quét từ hộp thư CHƯA trả đồng nào;
 *   - phiếu bán 'completed' không có dòng thanh toán bị COI NHƯ ĐÃ THU ĐỦ (cửa hàng có phiếu loại này mà
 *     tiền khách đưa = 0 thì cả tỷ đồng chưa thu hiện thành tiền vào);
 *   - cắt kỳ theo createdAt chứ không theo ngày bán; phiếu chi trả bằng ngân hàng (paidBy 'bank') hiện
 *     «Tiền mặt»; trả nhà cung cấp hiện nhãn «Chi phí».
 *
 * Ở đây: đọc đúng kỳ theo NGÀY VIỆT NAM, mỗi khoản vào đúng MỘT nhóm, khoản nào KHÔNG tính thì nói ra và vì sao.
 * `tinhDongTien` thuần (bộ soát scripts/check-dong-tien.ts chạy bằng dữ liệu giả); `docDongTien` chỉ đọc.
 *
 * Quy tắc THU:
 *   - Bán hàng: phiếu không phải đơn sàn, chưa huỷ, NGÀY BÁN = COALESCE(transactionDate, createdAt) trong kỳ.
 *     Tiền = Σ dòng thanh toán KHÔNG phải ghi nợ ('credit'), trừ hai loại đếm ở chỗ khác:
 *       · mẩu phiếu thu RIÊNG KiotViet (TT…, không TTHD…) đã biết ngày thu ⇒ đếm ở dòng phiếu thu, đúng ngày thu;
 *       · lần trả nợ ở Kengi (PUT /transactions/:id/pay-debt) ⇒ đếm ở dòng «Thu nợ» đúng lúc trả (giờ bút toán).
 *     Phiếu KHÔNG có dòng thanh toán nào: lấy tiền khách đưa − tiền thối (kẹp trong [0, tổng]) — KHÔNG suy diễn
 *     "completed là đã thu đủ".
 *     Đơn đổ từ sổ MISA (cửa hàng gương, MISA-…): «đã thu» trên đơn CHÍNH LÀ phiếu thu MISA-… khớp được, mà phiếu thu
 *     đã có dòng riêng ở đúng ngày thu ⇒ KHÔNG lấy từ đơn nữa (23/12/2026: từng cộng cả hai). Phiếu thu trùng số với
 *     đơn trong kỳ xếp vào «Bán hàng», còn lại ở «Thu khác».
 *   - Thu nợ: phiếu thu riêng KiotViet theo ngày thu (lib/phieuThuKiotViet), lần trả nợ Kengi, phiếu thu Kengi
 *     loại 'debt_collection'.
 *   - Thu khác: phiếu thu Kengi loại khác (thuê, góp vốn, hoàn lại…, cả sổ quỹ KiotViet chiều thu không phải khách).
 * Quy tắc CHI:
 *   - Phiếu chi hiệu lực theo loại: supplier_payment ⇒ Trả NCC, salary ⇒ Lương, purchase ⇒ Nhập hàng, còn lại Chi phí.
 *   - Sổ quỹ KiotViet (sourceRef 'KV|…') TÍNH dù ở 'pending': KiotViet chỉ đưa sang phiếu ĐÃ THANH TOÁN (trạng thái 0,
 *     phiếu huỷ bị bỏ — services/kiotvietSync.ts), 'pending' ở Kengi chỉ là "chưa duyệt vào sổ kế toán". Xếp nhóm
 *     theo nhóm thu chi KiotViet (phần trước " — " của mô tả); «Chuyển/Rút…» = chuyển quỹ hoặc chủ rút, KHÔNG tính.
 *   - Phiếu chờ duyệt khác (hoá đơn đầu vào từ hộp thư…) KHÔNG tính: chưa ai xác nhận đã trả.
 *   - Phiếu trả hàng ở quầy / nhập tay có hoàn tiền ⇒ Hoàn tiền khách, theo ngày hoàn (lib/tienHoanKhach — 31/12/2026: trước đó tiền
 *     hoàn chỉ có trong sổ cái, trang này không thấy). Phiếu bán RF-/tổng âm là cách ghi đời cũ của cùng việc đó, không đếm hai lần.
 * KHÔNG có trong dòng tiền (chỉ báo số): đơn sàn — tiền về qua quyết toán của sàn, Kengi chưa có bảng quyết toán;
 * bán chịu còn nợ — tiền vào khi khách trả (dòng «Thu nợ»).
 */
import { laChungTuMisa } from './cuaHangGuong'
import { docNgayThuPhieuRiengKV, docPhieuThuRiengKV, laPhieuThuRiengKV, type PhieuThuRiengKV } from './phieuThuKiotViet'
import { tienHoanKhach, type TienHoanKhach } from './tienHoanKhach'
import { laPhieuGiamGia, traHangTheoPhieu } from './traHangPhieu'

export type Chieu = 'thu' | 'chi'
export type NhomTien = 'ban-hang' | 'thu-no' | 'thu-khac' | 'tra-ncc' | 'nhap-hang' | 'luong' | 'chi-phi' | 'hoan-tien' | 'chuyen-rut'
export type PhuongThuc = 'tien-mat' | 'chuyen-khoan' | 'khac'
/** Chứng từ gốc của dòng — trang dựa vào đây để biết bấm được gì (huỷ/in/xoá) và gắn nhãn KiotViet. */
export type NguonDong = 'hoa-don' | 'phieu-thu-kv' | 'tra-no' | 'phieu-thu' | 'phieu-chi' | 'so-quy-kv' | 'tra-hang'
export type TrangThaiDong = 'hieu-luc' | 'cho-duyet' | 'da-huy'

export const NHAN_NHOM: Record<NhomTien, string> = {
    'ban-hang': 'Bán hàng',
    'thu-no': 'Thu nợ khách',
    'thu-khac': 'Thu khác',
    'tra-ncc': 'Trả nhà cung cấp',
    'nhap-hang': 'Nhập hàng',
    'luong': 'Lương',
    'chi-phi': 'Chi phí',
    'hoan-tien': 'Hoàn tiền khách',
    'chuyen-rut': 'Chuyển quỹ / rút tiền',
}
export const CHIEU_NHOM: Record<NhomTien, Chieu> = {
    'ban-hang': 'thu', 'thu-no': 'thu', 'thu-khac': 'thu',
    'tra-ncc': 'chi', 'nhap-hang': 'chi', 'luong': 'chi', 'chi-phi': 'chi', 'hoan-tien': 'chi', 'chuyen-rut': 'chi',
}

export interface DongTien {
    /** Khoá duy nhất: hd:<giao dịch> | kv:<mã phiếu> | tn:<payment> | pt:<phiếu thu> | pc:<phiếu chi> | rf:<giao dịch> | rt:<phiếu trả> */
    id: string
    chieu: Chieu
    nhom: NhomTien
    /** Ngày VN 'YYYY-MM-DD' */
    ngay: string
    /** Mốc ISO — sắp trong ngày */
    luc: string
    tien: number
    moTa: string
    doiTac: string | null
    /** Mã chứng từ để hiện / tìm (số hoá đơn, mã phiếu KiotViet…) */
    ma: string | null
    phuongThuc: PhuongThuc
    /** Khoản trộn nhiều cách trả (tiền mặt + chuyển khoản): số theo từng cách — tổng theo phương thức cộng từ đây */
    theoPhuongThuc: Partial<Record<PhuongThuc, number>>
    nguon: NguonDong
    trangThai: TrangThaiDong
    /** false = hiện cho đủ nhưng KHÔNG cộng vào tổng (chuyển/rút, chờ duyệt, đã huỷ) */
    tinhTong: boolean
    /** id gốc để thao tác (giao dịch / phiếu thu / phiếu chi / phiếu trả của dòng rt:) */
    refId: string | null
    khachId: string | null
    taiKhoanId: string | null
    /** Loại gốc của phiếu (category) — trang hiện nhãn chi tiết */
    loai?: string
    ghiChu?: string
    /** Phiếu thu KiotViet: các hoá đơn được trừ nợ */
    hoaDon?: { ma: string; ngay: string; tien: number }[]
    /** Dòng bán: phần khách trả SAU bằng phiếu thu KiotViet ở ngày NGOÀI kỳ (tiền của kỳ khác) */
    thuSau?: { ma: string; ngay: string; tien: number }[]
}

export interface DemTien { soDong: number; tien: number }
export interface TongHopDongTien {
    tongThu: number
    tongChi: number
    chenhLech: number
    thu: { nhom: NhomTien; tien: number; soDong: number }[]
    chi: { nhom: NhomTien; tien: number; soDong: number }[]
    phuongThuc: { thu: Record<PhuongThuc, number>; chi: Record<PhuongThuc, number> }
    /** MỌI ngày trong kỳ, kể cả ngày 0đ (biểu đồ không hụt cột) */
    theoNgay: { ngay: string; thu: number; chi: number }[]
    khongTinh: {
        chuyenRut: DemTien
        choDuyet: DemTien
        daHuy: DemTien
        /** null = không đọc được (KHÔNG phải "không có đơn sàn") */
        donSan: { soDon: number; tien: number } | null
        banChiu: { soDon: number; tien: number }
    }
    canhBao: string[]
}
export interface KetQuaDongTien { tu: string; den: string; dong: DongTien[]; tongHop: TongHopDongTien }

/* ─────────────────────────── đầu vào (đã thu hẹp cột ở bước đọc) ─────────────────────────── */
export interface ThanhToanVao { id: string; type: string; amount: number; reference: string | null }
export interface HoaDonVao {
    id: string
    receiptNumber: string
    status: string
    total: number
    amountReceived: number
    change: number
    customerId: string | null
    customerName: string | null
    /** COALESCE(transactionDate, createdAt) */
    ngayBan: Date
    payments: ThanhToanVao[]
    /** Phiếu còn nợ: phần nợ đã trừ vì khách trả hàng */
    truNo?: number
}
/** Một lần khách trả nợ ở Kengi (pay-debt) — `luc` = giờ bút toán COLLECT-<HĐ>-<payment>. */
export interface TraNoVao {
    paymentId: string
    luc: Date
    type: string
    amount: number
    transactionId: string
    receiptNumber: string
    customerId: string | null
    customerName: string | null
}
export interface PhieuThuVao {
    id: string; description: string; amount: number; category: string; date: Date
    receivedVia: string | null; bankAccountId: string | null; customerId: string | null
    customerName: string | null; reference: string | null; status: string
}
export interface PhieuChiVao {
    id: string; description: string; amount: number; category: string; date: Date
    paidBy: string | null; bankAccountId: string | null; status: string
    supplierName: string | null; sourceRef: string | null
}
export interface DauVaoDongTien {
    tu: string
    den: string
    hoaDon: HoaDonVao[]
    /** Phiếu thu riêng KiotViet theo ngày thu trong kỳ. null = KHÔNG đọc được ⇒ không tách mẩu nào khỏi dòng bán. */
    phieuThuKV: PhieuThuRiengKV[] | null
    phieuThuKVCat?: boolean
    /** Ngày thu của mẩu phiếu thu riêng KiotViet nằm trên hoá đơn trong kỳ. null = không đọc được. */
    ngayThuKV: Map<string, Date> | null
    /** Lần trả nợ Kengi: lần trả TRONG kỳ + mọi lần trả của hoá đơn trong kỳ. */
    traNo: TraNoVao[]
    /** false = đọc bút toán trả nợ hỏng ⇒ tiền trả nợ nằm ở ngày hoá đơn (như trước) */
    traNoDoc?: boolean
    phieuThu: PhieuThuVao[]
    phieuChi: PhieuChiVao[]
    donSan: { soDon: number; tien: number } | null
    /** Tên NCC trong danh mục (đã qua chuanTen) — phiếu sổ quỹ KiotViet KHÔNG nhóm mà người nhận là NCC ⇒ Trả NCC.
     *  null/thiếu = không đọc được ⇒ phiếu không nhóm ở lại «Chi phí» (kèm ghi chú). */
    tenNCC?: Set<string> | null
    /** Tiền đã trả lại khách khi nhận hàng trả. null/thiếu = không đọc được (KHÔNG phải "không có"). */
    hoanKhach?: TienHoanKhach[] | null
}

/* ─────────────────────────────────── ngày ─────────────────────────────────── */
const LECH_VN = 7 * 60 * 60_000
const MOT_NGAY = 24 * 60 * 60_000
export const KY_TOI_DA_NGAY = 366

/** Ngày VN 'YYYY-MM-DD' của một mốc — tính thẳng +7, KHÔNG dựa múi giờ máy (máy chủ UTC, máy dev UTC+7). */
export function ngayVNCua(d: Date | string | number): string {
    const t = d instanceof Date ? d.getTime() : new Date(d).getTime()
    if (!Number.isFinite(t)) return ''
    return new Date(t + LECH_VN).toISOString().slice(0, 10)
}

/** Kỳ [tu, den] (gồm cả hai đầu, ngày VN) → mốc UTC [batDau, ketThuc). Sai dạng / ngược / quá dài ⇒ ném lỗi tiếng Việt. */
export function mocKy(tu: string, den: string): { batDau: Date; ketThuc: Date; soNgay: number } {
    const dang = /^\d{4}-\d{2}-\d{2}$/
    if (!dang.test(tu) || !dang.test(den)) throw new LoiKy('Ngày phải có dạng YYYY-MM-DD (vd 2026-12-01).')
    const a = Date.parse(`${tu}T00:00:00+07:00`)
    const b = Date.parse(`${den}T00:00:00+07:00`)
    // Date.parse nhận cả 2026-02-31 (tự lăn sang tháng 3) ⇒ so lại chuỗi để bắt ngày không có thật
    if (!Number.isFinite(a) || !Number.isFinite(b) || ngayVNCua(a) !== tu || ngayVNCua(b) !== den) {
        throw new LoiKy('Ngày không hợp lệ.')
    }
    if (b < a) throw new LoiKy('Ngày bắt đầu đang sau ngày kết thúc.')
    const soNgay = Math.round((b - a) / MOT_NGAY) + 1
    if (soNgay > KY_TOI_DA_NGAY) throw new LoiKy(`Kỳ dài ${soNgay} ngày — xem tối đa ${KY_TOI_DA_NGAY} ngày mỗi lần (chọn từng năm).`)
    return { batDau: new Date(a), ketThuc: new Date(b + MOT_NGAY), soNgay }
}
export class LoiKy extends Error { }

/** Mọi ngày VN từ tu tới den (gồm). */
export function cacNgay(tu: string, den: string): string[] {
    const ra: string[] = []
    let t = Date.parse(`${tu}T00:00:00Z`)
    const het = Date.parse(`${den}T00:00:00Z`)
    while (t <= het && ra.length <= KY_TOI_DA_NGAY) { ra.push(new Date(t).toISOString().slice(0, 10)); t += MOT_NGAY }
    return ra
}

/* ─────────────────────────────── phân loại ─────────────────────────────── */
/** Đơn sàn: tiền nằm ở sàn (Nợ 131-<SÀN>) tới khi quyết toán — KHÔNG phải tiền vào quỹ. Cùng luật trang cũ. */
export const TIEN_TO_DON_SAN = ['ONLINE-', 'SPE-', 'TIK-', 'LZD-']
export const KENH_SAN = ['online', 'shopee', 'tiktok', 'lazada']
export function laDonSan(tx: { receiptNumber?: string | null; channel?: string | null }): boolean {
    const so = String(tx.receiptNumber || '')
    return TIEN_TO_DON_SAN.some(p => so.startsWith(p)) || KENH_SAN.includes(String(tx.channel || '').toLowerCase())
}

/** Payment.type đo prod 02/12/2026: cash, bank_transfer, transfer, bank, VIETQR, card, MIXEDCARD, ewallet, MOMO_WALLET, COD. */
export function phuongThucThanhToan(type: string | null | undefined): PhuongThuc {
    const t = String(type || '').trim().toLowerCase()
    if (!t) return 'khac'
    if (t === 'cash' || t === 'tien-mat' || t === 'tiền mặt') return 'tien-mat'
    if (/transfer|bank|qr|card|wallet|momo|zalo|vnpay|chuy/.test(t)) return 'chuyen-khoan'
    return 'khac'
}
/** Expense.paidBy đo prod: 'cash' | 'bank' | null (sổ quỹ KiotViet KHÔNG ghi). Form cũ có thể ghi chữ Việt. */
export function phuongThucPhieuChi(paidBy: string | null | undefined): PhuongThuc {
    const t = String(paidBy || '').trim().toLowerCase()
    if (t === 'cash' || t === 'tiền mặt' || t === 'tien mat') return 'tien-mat'
    if (t === 'bank' || t === 'transfer' || t === 'chuyển khoản' || t === 'chuyen khoan' || t === 'bank_transfer') return 'chuyen-khoan'
    return 'khac'
}
/** CashReceipt.receivedVia: 'Tiền mặt' | 'Chuyển khoản' (form + đồng bộ KiotViet). */
export function phuongThucPhieuThu(via: string | null | undefined): PhuongThuc {
    const t = String(via || '').trim().toLowerCase()
    if (t === 'tiền mặt' || t === 'tien mat' || t === 'cash') return 'tien-mat'
    if (t === 'chuyển khoản' || t === 'chuyen khoan' || t === 'transfer' || t === 'bank') return 'chuyen-khoan'
    return 'khac'
}

/** Phiếu chi Kengi theo loại. */
export function nhomTheoLoaiChi(category: string | null | undefined): NhomTien {
    const c = String(category || '').trim().toLowerCase()
    if (c === 'supplier_payment') return 'tra-ncc'
    if (c === 'salary') return 'luong'
    if (c === 'purchase') return 'nhap-hang'
    return 'chi-phi'
}
/** Sổ quỹ KiotViet: mô tả "<nhóm thu chi KiotViet> — <đối tác>" (services/kiotvietSync.ts). */
export function nhomSoQuyKV(moTa: string | null | undefined): NhomTien {
    const nhom = String(moTa || '').split(' — ')[0].trim().toLowerCase()
    if (/^(tiền trả ncc|tien tra ncc|trả ncc|tra ncc|trả nhà cung cấp|tra nha cung cap)/.test(nhom)) return 'tra-ncc'
    if (/^(chuyển|chuyen|rút|rut)/.test(nhom)) return 'chuyen-rut'
    if (/^(lương|luong)/.test(nhom)) return 'luong'
    return 'chi-phi'
}
export const laSoQuyKV = (sourceRef: string | null | undefined) => /^KV\|/.test(String(sourceRef || ''))
/** Phiếu sổ quỹ KiotViet KHÔNG có nhóm thu chi: đồng bộ ghi nhóm mặc định «Sổ quỹ KiotViet» (services/kiotvietSync.ts).
 *  Đo prod 02/12/2026: 3 phiếu như vậy của tháng 11 (hàng trăm triệu) đều trả cho NCC có trong danh mục. */
export function laKhongNhomKV(moTa: string | null | undefined): boolean {
    const nhom = String(moTa || '').split(' — ')[0].trim().toLowerCase()
    return nhom === '' || nhom === 'sổ quỹ kiotviet' || nhom === 'so quy kiotviet'
}
/** So tên đối tác với danh mục NCC: bỏ hoa/thường, khoảng trắng thừa, dạng Unicode tổ hợp. */
export const chuanTen = (s: string | null | undefined) => String(s || '').normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ')

const maNgan = (id: string) => String(id || '').slice(-8).toUpperCase()
const cong = (o: Partial<Record<PhuongThuc, number>>, k: PhuongThuc, v: number) => { o[k] = (o[k] || 0) + v }
const motPT = (k: PhuongThuc, v: number): Partial<Record<PhuongThuc, number>> => ({ [k]: v } as Partial<Record<PhuongThuc, number>>)
const lamTron = (v: number) => Math.round(v)
function chinh(o: Partial<Record<PhuongThuc, number>>): PhuongThuc {
    let tot: PhuongThuc = 'khac', max = -1
    for (const k of ['tien-mat', 'chuyen-khoan', 'khac'] as PhuongThuc[]) if ((o[k] || 0) > max) { max = o[k] || 0; tot = k }
    return tot
}

/* ─────────────────────────────── tính ─────────────────────────────── */
export function tinhDongTien(v: DauVaoDongTien): KetQuaDongTien {
    const canhBao: string[] = []
    const trongKy = (ngay: string) => ngay >= v.tu && ngay <= v.den
    const dong: DongTien[] = []
    const tachKV = v.phieuThuKV !== null && v.ngayThuKV !== null
    if (!tachKV) canhBao.push('Chưa đọc được phiếu thu KiotViet theo ngày thu — tiền khách trả sau đang tính ở ngày hoá đơn, phiếu trả nợ không gắn hoá đơn chưa có trong tổng.')
    if (v.phieuThuKVCat) canhBao.push('Kỳ có quá nhiều phiếu thu KiotViet — chỉ lấy 5.000 phiếu mới nhất; chọn kỳ ngắn hơn để đủ.')
    if (v.traNoDoc === false) canhBao.push('Chưa đọc được giờ khách trả nợ ở Kengi — các lần trả nợ đang tính ở ngày hoá đơn.')
    if (v.donSan === null) canhBao.push('Chưa đọc được số đơn sàn trong kỳ.')
    if (!v.hoanKhach) canhBao.push('Chưa đọc được hàng khách trả — tổng chi có thể thiếu tiền hoàn khách, số bán chịu có thể chưa trừ hàng trả.')
    const maPhieuKV = new Set((v.phieuThuKV || []).filter(p => trongKy(ngayVNCua(p.ngay))).map(p => p.ma))
    const traNoTheoId = new Map(v.traNo.map(t => [t.paymentId, t]))
    const banChiu = { soDon: 0, tien: 0 }
    const donMisa = new Set<string>()

    // ── 1. Bán hàng (+ hoàn tiền RF-)
    for (const hd of v.hoaDon) {
        if (hd.status === 'voided') continue
        const ngay = ngayVNCua(hd.ngayBan)
        if (!trongKy(ngay)) continue
        const total = Number(hd.total) || 0
        if (total < 0 || /^RF-/i.test(hd.receiptNumber || '')) {
            const tp: Partial<Record<PhuongThuc, number>> = {}
            let tien = 0
            for (const p of hd.payments) { const a = Math.abs(Number(p.amount) || 0); if (a > 0 && p.type !== 'credit') { cong(tp, phuongThucThanhToan(p.type), a); tien += a } }
            if (tien <= 0) { tien = Math.abs(total); if (tien > 0) cong(tp, 'khac', tien) }
            if (tien > 0) dong.push({
                id: `rf:${hd.id}`, chieu: 'chi', nhom: 'hoan-tien', ngay, luc: hd.ngayBan.toISOString(), tien,
                moTa: `Hoàn tiền trả hàng${hd.customerName ? ` — ${hd.customerName}` : ''}`, doiTac: hd.customerName,
                ma: hd.receiptNumber, phuongThuc: chinh(tp), theoPhuongThuc: tp, nguon: 'tra-hang', trangThai: 'hieu-luc',
                tinhTong: true, refId: hd.id, khachId: hd.customerId, taiKhoanId: null,
            })
            continue
        }
        const tp: Partial<Record<PhuongThuc, number>> = {}
        const thuSau: { ma: string; ngay: string; tien: number }[] = []
        let tien = 0
        let ghiChu: string | undefined
        const coThanhToan = hd.payments.length > 0
        const thuQuaPhieuMisa = !coThanhToan && laChungTuMisa(hd.receiptNumber)
        if (thuQuaPhieuMisa) {
            donMisa.add(hd.receiptNumber)                           // tiền đếm ở phiếu thu MISA-…, đúng ngày thu
        } else if (coThanhToan) {
            for (const p of hd.payments) {
                const a = Number(p.amount) || 0
                if (p.type === 'credit' || !(a > 0)) continue
                if (traNoTheoId.has(p.id)) continue                 // đếm ở dòng «Thu nợ» đúng lúc trả
                const ma = String(p.reference || '').trim()
                if (tachKV && laPhieuThuRiengKV(ma)) {
                    const d = v.ngayThuKV!.get(ma)
                    if (d) {
                        if (maPhieuKV.has(ma)) continue               // đếm đủ ở dòng phiếu thu, ngày thu thật
                        const nd = ngayVNCua(d)
                        if (!trongKy(nd)) { thuSau.push({ ma, ngay: nd, tien: a }); continue }   // tiền của kỳ khác
                        // ngày thu trong kỳ mà phiếu không có trong danh sách (bị cắt) ⇒ ở lại dòng bán: lệch ngày còn hơn mất tiền
                    }
                }
                cong(tp, phuongThucThanhToan(p.type), a)
                tien += a
            }
        } else {
            // KHÔNG suy diễn "completed là đã thu": chỉ tin số tiền khách đưa thật sự ghi trên phiếu
            tien = Math.min(Math.max(0, total), Math.max(0, (Number(hd.amountReceived) || 0) - (Number(hd.change) || 0)))
            if (tien > 0) { cong(tp, 'khac', tien); ghiChu = 'Phiếu không có dòng thanh toán — lấy tiền khách đưa trừ tiền thối.' }
        }
        if (hd.status === 'partial') {
            const daTra = coThanhToan
                ? hd.payments.filter(p => p.type !== 'credit').reduce((s, p) => s + Math.max(0, Number(p.amount) || 0), 0)
                : Math.max(0, (Number(hd.amountReceived) || 0) - (Number(hd.change) || 0))
            const con = Math.max(0, total - daTra - (hd.truNo || 0))
            if (con > 0.5) { banChiu.soDon++; banChiu.tien += con }
        }
        if (tien <= 0) continue
        dong.push({
            id: `hd:${hd.id}`, chieu: 'thu', nhom: 'ban-hang', ngay, luc: hd.ngayBan.toISOString(), tien,
            moTa: hd.customerName ? `Bán hàng — ${hd.customerName}` : 'Bán lẻ',
            doiTac: hd.customerName, ma: hd.receiptNumber, phuongThuc: chinh(tp), theoPhuongThuc: tp,
            nguon: 'hoa-don', trangThai: 'hieu-luc', tinhTong: true, refId: hd.id, khachId: hd.customerId, taiKhoanId: null,
            ...(ghiChu ? { ghiChu } : {}),
            ...(thuSau.length ? { thuSau } : {}),
        })
    }

    // ── 2. Phiếu thu riêng KiotViet theo ngày thu
    for (const ph of tachKV ? v.phieuThuKV! : []) {
        const ngay = ngayVNCua(ph.ngay)
        if (!trongKy(ngay) || !(ph.soTien > 0)) continue
        const pt = phuongThucThanhToan(ph.phuongThuc)
        const lech = ph.soTienKV != null && Math.abs(ph.soTienKV - ph.soTien) >= 1000
        dong.push({
            id: `kv:${ph.ma}`, chieu: 'thu', nhom: 'thu-no', ngay, luc: new Date(ph.ngay).toISOString(), tien: ph.soTien,
            moTa: `Phiếu thu ${ph.ma}${ph.khachTen ? ` — ${ph.khachTen}` : ''}`, doiTac: ph.khachTen, ma: ph.ma,
            phuongThuc: pt, theoPhuongThuc: motPT(pt, ph.soTien), nguon: 'phieu-thu-kv', trangThai: 'hieu-luc',
            tinhTong: true, refId: null, khachId: ph.khachId, taiKhoanId: null,
            hoaDon: ph.hoaDon.map(h => ({ ma: h.ma, ngay: ngayVNCua(h.ngay), tien: h.soTien })),
            ...(ph.khongGanHoaDon ? { ghiChu: 'Trả nợ chung — KiotViet không gắn vào hoá đơn nào.' }
                : lech ? { ghiChu: `Sổ quỹ KiotViet ghi ${Math.round(ph.soTienKV!).toLocaleString('vi-VN')}đ — Kengi đang giữ ${Math.round(ph.soTien).toLocaleString('vi-VN')}đ.` } : {}),
        })
    }

    // ── 3. Khách trả nợ ở Kengi (pay-debt) — đúng lúc trả
    for (const t of v.traNo) {
        const ngay = ngayVNCua(t.luc)
        const a = Number(t.amount) || 0
        if (!trongKy(ngay) || !(a > 0) || t.type === 'credit') continue
        const pt = phuongThucThanhToan(t.type)
        dong.push({
            id: `tn:${t.paymentId}`, chieu: 'thu', nhom: 'thu-no', ngay, luc: t.luc.toISOString(), tien: a,
            moTa: `Khách trả nợ HĐ ${t.receiptNumber}${t.customerName ? ` — ${t.customerName}` : ''}`, doiTac: t.customerName,
            ma: t.receiptNumber, phuongThuc: pt, theoPhuongThuc: motPT(pt, a), nguon: 'tra-no', trangThai: 'hieu-luc',
            tinhTong: true, refId: t.transactionId, khachId: t.customerId, taiKhoanId: null,
        })
    }

    // ── 4. Phiếu thu Kengi
    const daHuy: DemTien = { soDong: 0, tien: 0 }
    const choDuyet: DemTien = { soDong: 0, tien: 0 }
    const chuyenRut: DemTien = { soDong: 0, tien: 0 }
    for (const r of v.phieuThu) {
        const ngay = ngayVNCua(r.date)
        const a = Number(r.amount) || 0
        if (!trongKy(ngay) || !(a > 0)) continue
        const huy = r.status === 'cancelled'
        if (huy) { daHuy.soDong++; daHuy.tien += a }
        const pt = phuongThucPhieuThu(r.receivedVia)
        dong.push({
            id: `pt:${r.id}`, chieu: 'thu', nhom: r.category === 'debt_collection' ? 'thu-no' : donMisa.has(String(r.reference || '')) ? 'ban-hang' : 'thu-khac', ngay,
            luc: r.date.toISOString(), tien: a,
            moTa: r.customerName && !String(r.description || '').includes(r.customerName) ? `${r.description} — ${r.customerName}` : (r.description || 'Phiếu thu'),
            doiTac: r.customerName, ma: r.reference || maNgan(r.id), phuongThuc: pt, theoPhuongThuc: motPT(pt, a),
            nguon: 'phieu-thu', trangThai: huy ? 'da-huy' : 'hieu-luc', tinhTong: !huy, refId: r.id,
            khachId: r.customerId, taiKhoanId: r.bankAccountId, loai: r.category,
        })
    }

    // ── 5. Phiếu chi Kengi + sổ quỹ KiotViet
    for (const e of v.phieuChi) {
        const ngay = ngayVNCua(e.date)
        const a = Number(e.amount) || 0
        if (!trongKy(ngay) || !(a > 0)) continue
        const kv = laSoQuyKV(e.sourceRef)
        let trangThai: TrangThaiDong = 'hieu-luc'
        let nhom: NhomTien = kv ? nhomSoQuyKV(e.description) : nhomTheoLoaiChi(e.category)
        let tinhTong = true
        let ghiChu: string | undefined
        let ghiChuNhom: string | undefined
        if (kv && laKhongNhomKV(e.description)) {
            const doiTac = chuanTen(e.supplierName || String(e.description || '').split(' — ').slice(1).join(' — '))
            if (doiTac && v.tenNCC?.has(doiTac)) {
                nhom = 'tra-ncc'
                ghiChuNhom = 'KiotViet không ghi nhóm chi; người nhận có trong danh mục nhà cung cấp nên xếp vào Trả nhà cung cấp.'
            } else ghiChuNhom = 'KiotViet không ghi nhóm chi cho phiếu này — tạm xếp vào Chi phí.'
        }
        if (e.status === 'cancelled') { trangThai = 'da-huy'; tinhTong = false; daHuy.soDong++; daHuy.tien += a }
        else if (e.status === 'pending' && !kv) {
            trangThai = 'cho-duyet'; tinhTong = false; choDuyet.soDong++; choDuyet.tien += a
            ghiChu = 'Chờ duyệt — chưa ai xác nhận đã trả nên chưa tính vào chi.'
        } else if (nhom === 'chuyen-rut') {
            tinhTong = false; chuyenRut.soDong++; chuyenRut.tien += a
            ghiChu = 'Chuyển quỹ hoặc rút tiền — tiền không rời cửa hàng vì một khoản chi, nên không cộng vào tổng chi.'
        }
        const pt = phuongThucPhieuChi(e.paidBy)
        dong.push({
            id: `pc:${e.id}`, chieu: 'chi', nhom, ngay, luc: e.date.toISOString(), tien: a,
            moTa: e.description || 'Phiếu chi', doiTac: e.supplierName, ma: kv ? String(e.sourceRef).slice(3) : maNgan(e.id),
            phuongThuc: pt, theoPhuongThuc: motPT(pt, a), nguon: kv ? 'so-quy-kv' : 'phieu-chi', trangThai, tinhTong,
            refId: e.id, khachId: null, taiKhoanId: e.bankAccountId, loai: e.category,
            ...(ghiChu || ghiChuNhom ? { ghiChu: [ghiChu, ghiChuNhom].filter(Boolean).join(' ') } : {}),
        })
    }

    // ── 6. Hoàn tiền khách trả hàng
    for (const h of v.hoanKhach || []) {
        const ngay = ngayVNCua(h.luc)
        if (!trongKy(ngay) || !(h.tien > 0)) continue
        const pt = phuongThucThanhToan(h.cach)
        dong.push({
            id: `rt:${h.id}`, chieu: 'chi', nhom: 'hoan-tien', ngay, luc: h.luc.toISOString(), tien: h.tien,
            moTa: `Hoàn tiền ${laPhieuGiamGia(h.ma) ? 'giảm giá sau bán' : 'trả hàng'}${h.khach ? ` — ${h.khach}` : ''}`, doiTac: h.khach, ma: h.ma,
            phuongThuc: pt, theoPhuongThuc: motPT(pt, h.tien), nguon: 'tra-hang', trangThai: 'hieu-luc',
            tinhTong: true, refId: h.id, khachId: h.khachId, taiKhoanId: null,
            ...(h.soBan ? { ghiChu: `${laPhieuGiamGia(h.ma) ? 'Giảm giá' : 'Trả hàng'} của phiếu bán ${h.soBan}.` } : {}),
        })
    }

    dong.sort((a, b) => (a.luc < b.luc ? 1 : a.luc > b.luc ? -1 : a.id < b.id ? 1 : -1))

    // ── Tổng
    const theoNhom = new Map<NhomTien, { tien: number; soDong: number }>()
    const ptThu: Record<PhuongThuc, number> = { 'tien-mat': 0, 'chuyen-khoan': 0, 'khac': 0 }
    const ptChi: Record<PhuongThuc, number> = { 'tien-mat': 0, 'chuyen-khoan': 0, 'khac': 0 }
    const ngayMap = new Map(cacNgay(v.tu, v.den).map(n => [n, { ngay: n, thu: 0, chi: 0 }]))
    let tongThu = 0, tongChi = 0
    for (const d of dong) {
        if (!d.tinhTong) continue
        const g = theoNhom.get(d.nhom) || { tien: 0, soDong: 0 }
        g.tien += d.tien; g.soDong++; theoNhom.set(d.nhom, g)
        const dich = d.chieu === 'thu' ? ptThu : ptChi
        for (const [k, so] of Object.entries(d.theoPhuongThuc) as [PhuongThuc, number][]) dich[k] += so
        const n = ngayMap.get(d.ngay)
        if (d.chieu === 'thu') { tongThu += d.tien; if (n) n.thu += d.tien } else { tongChi += d.tien; if (n) n.chi += d.tien }
    }
    const xep = (c: Chieu) => [...theoNhom.entries()].filter(([k]) => CHIEU_NHOM[k] === c)
        .map(([nhom, g]) => ({ nhom, tien: lamTron(g.tien), soDong: g.soDong })).sort((a, b) => b.tien - a.tien)
    const tron = (o: Record<PhuongThuc, number>) => ({ 'tien-mat': lamTron(o['tien-mat']), 'chuyen-khoan': lamTron(o['chuyen-khoan']), 'khac': lamTron(o['khac']) })

    return {
        tu: v.tu, den: v.den, dong,
        tongHop: {
            tongThu: lamTron(tongThu), tongChi: lamTron(tongChi), chenhLech: lamTron(tongThu) - lamTron(tongChi),
            thu: xep('thu'), chi: xep('chi'),
            phuongThuc: { thu: tron(ptThu), chi: tron(ptChi) },
            theoNgay: [...ngayMap.values()].map(n => ({ ngay: n.ngay, thu: lamTron(n.thu), chi: lamTron(n.chi) })),
            khongTinh: {
                chuyenRut: { soDong: chuyenRut.soDong, tien: lamTron(chuyenRut.tien) },
                choDuyet: { soDong: choDuyet.soDong, tien: lamTron(choDuyet.tien) },
                daHuy: { soDong: daHuy.soDong, tien: lamTron(daHuy.tien) },
                donSan: v.donSan ? { soDon: v.donSan.soDon, tien: lamTron(v.donSan.tien) } : null,
                banChiu: { soDon: banChiu.soDon, tien: lamTron(banChiu.tien) },
            },
            canhBao,
        },
    }
}

/* ─────────────────────────────── đọc (chỉ đọc) ─────────────────────────────── */
/** Phần prisma cửa hàng mà bước đọc dùng. */
export interface DbDongTien {
    transaction: { findMany(a: any): Promise<any[]>; aggregate(a: any): Promise<any> }
    payment: { findMany(a: any): Promise<any[]> }
    cashReceipt: { findMany(a: any): Promise<any[]> }
    expense: { findMany(a: any): Promise<any[]> }
    /** Chỉ cần khi có phiếu sổ quỹ KiotViet không nhóm (thiếu ⇒ coi như không đọc được danh mục NCC) */
    supplier?: { findMany(a: any): Promise<any[]> }
    /** Hai bảng của phép đọc tiền hoàn khách (lib/tienHoanKhach) */
    returnOrder?: { findMany(a: any): Promise<any[]> }
    kiotVietMap?: { findMany(a: any): Promise<any[]> }
    $queryRawUnsafe(q: string, ...a: any[]): Promise<any>
    $executeRawUnsafe(q: string, ...a: any[]): Promise<any>
}

const COLLECT_KHONG_PHIEU_THU = `reference LIKE 'COLLECT-%' AND reference NOT LIKE 'COLLECT-CR-%'`
/** Khoá bút toán thu nợ của pay-debt: COLLECT-<số HĐ>-<payment.id> (cuid không có '-') ⇒ id = khúc sau '-' cuối. */
export const idThanhToanTuKhoaCollect = (ref: string) => String(ref || '').split('-').pop() || ''

export async function docDongTien(db: DbDongTien, o: { tu: string; den: string; branchId?: string | null }): Promise<KetQuaDongTien> {
    const { batDau, ketThuc } = mocKy(o.tu, o.den)
    const locCn = o.branchId ? { branchId: o.branchId } : {}
    const trongKyBan = {
        OR: [
            { transactionDate: { gte: batDau, lt: ketThuc } },
            { transactionDate: null, createdAt: { gte: batDau, lt: ketThuc } },
        ],
    }
    const kenhSan = KENH_SAN.flatMap(k => [k, k.toUpperCase(), k[0].toUpperCase() + k.slice(1)]).concat(['TikTok'])
    const dieuKienSan = [
        ...TIEN_TO_DON_SAN.map(p => ({ receiptNumber: { startsWith: p } })),
        { channel: { in: kenhSan } },
    ]

    // Cột hẹp, không kèm món hàng: kỳ một năm của cửa hàng lớn vẫn nhẹ (memory so-hkd-ca-nam-tran-heap).
    const raw = await db.transaction.findMany({
        where: { AND: [trongKyBan, { NOT: dieuKienSan }, { status: { not: 'voided' } }, locCn] },
        select: {
            id: true, receiptNumber: true, status: true, total: true, amountReceived: true, change: true,
            customerId: true, customerName: true, transactionDate: true, createdAt: true, channel: true,
            payments: { select: { id: true, type: true, amount: true, reference: true } },
        },
    })
    const hoaDon: HoaDonVao[] = raw.filter(t => !laDonSan(t)).map(t => ({
        id: t.id, receiptNumber: t.receiptNumber, status: t.status, total: Number(t.total) || 0,
        amountReceived: Number(t.amountReceived) || 0, change: Number(t.change) || 0,
        customerId: t.customerId ?? null, customerName: t.customerName ?? null,
        ngayBan: new Date(t.transactionDate || t.createdAt),
        payments: (t.payments || []).map((p: any) => ({ id: p.id, type: String(p.type || ''), amount: Number(p.amount) || 0, reference: p.reference ?? null })),
    }))

    let donSan: { soDon: number; tien: number } | null = null
    try {
        const g = await db.transaction.aggregate({
            where: { AND: [trongKyBan, { OR: dieuKienSan }, { status: { not: 'voided' } }, locCn] },
            _count: { _all: true }, _sum: { total: true },
        })
        donSan = { soDon: Number(g?._count?._all) || 0, tien: Number(g?._sum?.total) || 0 }
    } catch (e: any) { console.error('[DongTien] đếm đơn sàn:', e?.message || e) }

    // Phiếu thu KiotViet: CẢ HAI phần phải đọc được mới tách (tách nửa vời = mất tiền hoặc đếm hai lần)
    let ngayThuKV: Map<string, Date> | null = null
    let phieuThuKV: PhieuThuRiengKV[] | null = null
    let phieuThuKVCat = false
    try {
        const ma = hoaDon.flatMap(h => h.payments.map(p => p.reference))
        const ngay = await docNgayThuPhieuRiengKV(db as any, ma)
        const kq = await docPhieuThuRiengKV(db as any, { tu: batDau, den: ketThuc, branchId: o.branchId || null, gioiHan: 5000 })
        ngayThuKV = ngay; phieuThuKV = kq.phieu; phieuThuKVCat = kq.catBot
    } catch (e: any) { console.error('[DongTien] phiếu thu KiotViet:', e?.message || e) }

    // Trả nợ ở Kengi: giờ thật nằm ở bút toán COLLECT-<HĐ>-<payment> (Payment không có cột ngày)
    const traNo: TraNoVao[] = []
    let traNoDoc = true
    try {
        const thanhToan = new Map<string, { p: ThanhToanVao; hd: HoaDonVao }>()
        for (const hd of hoaDon) for (const p of hd.payments) if (p.type !== 'credit') thanhToan.set(p.id, { p, hd })
        const ids = [...thanhToan.keys()]
        const daCo = new Set<string>()
        for (let i = 0; i < ids.length; i += 2000) {
            const rows: any[] = await db.$queryRawUnsafe(
                `SELECT reference, "createdAt" FROM "JournalEntry" WHERE ${COLLECT_KHONG_PHIEU_THU} AND substring(reference from '[^-]+$') = ANY($1::text[])`,
                ids.slice(i, i + 2000))
            for (const r of rows) {
                const x = thanhToan.get(idThanhToanTuKhoaCollect(r.reference))
                if (!x || daCo.has(x.p.id)) continue
                daCo.add(x.p.id)
                traNo.push({
                    paymentId: x.p.id, luc: new Date(r.createdAt), type: x.p.type, amount: x.p.amount,
                    transactionId: x.hd.id, receiptNumber: x.hd.receiptNumber, customerId: x.hd.customerId, customerName: x.hd.customerName,
                })
            }
        }
        const trongKy: any[] = await db.$queryRawUnsafe(
            `SELECT reference, "createdAt" FROM "JournalEntry" WHERE ${COLLECT_KHONG_PHIEU_THU}
               AND "createdAt" >= ($1::timestamptz AT TIME ZONE 'UTC') AND "createdAt" < ($2::timestamptz AT TIME ZONE 'UTC')`,
            batDau.toISOString(), ketThuc.toISOString())
        const lucTheoId = new Map<string, Date>()
        for (const r of trongKy) { const id = idThanhToanTuKhoaCollect(r.reference); if (id && !daCo.has(id)) lucTheoId.set(id, new Date(r.createdAt)) }
        const conLai = [...lucTheoId.keys()]
        for (let i = 0; i < conLai.length; i += 1000) {
            const ps = await db.payment.findMany({
                where: { id: { in: conLai.slice(i, i + 1000) } },
                select: {
                    id: true, type: true, amount: true,
                    transaction: { select: { id: true, receiptNumber: true, customerId: true, customerName: true, branchId: true, status: true, channel: true } },
                },
            })
            for (const p of ps) {
                const t = p.transaction
                if (!t || t.status === 'voided' || laDonSan(t) || String(p.type) === 'credit') continue
                if (o.branchId && t.branchId !== o.branchId) continue
                traNo.push({
                    paymentId: p.id, luc: lucTheoId.get(p.id)!, type: String(p.type || ''), amount: Number(p.amount) || 0,
                    transactionId: t.id, receiptNumber: t.receiptNumber, customerId: t.customerId ?? null, customerName: t.customerName ?? null,
                })
            }
        }
    } catch (e: any) {
        console.error('[DongTien] bút toán trả nợ:', e?.message || e)
        traNoDoc = false
        traNo.length = 0
    }

    const phieuThu: PhieuThuVao[] = (await db.cashReceipt.findMany({
        where: { date: { gte: batDau, lt: ketThuc }, ...locCn },
        select: {
            id: true, description: true, amount: true, category: true, date: true, receivedVia: true,
            bankAccountId: true, customerId: true, customerName: true, reference: true, status: true,
        },
    })).map(r => ({ ...r, amount: Number(r.amount) || 0, date: new Date(r.date) }))
    const phieuChi: PhieuChiVao[] = (await db.expense.findMany({
        where: { date: { gte: batDau, lt: ketThuc }, ...locCn },
        select: {
            id: true, description: true, amount: true, category: true, date: true, paidBy: true,
            bankAccountId: true, status: true, supplierName: true, sourceRef: true,
        },
    })).map(e => ({ ...e, amount: Number(e.amount) || 0, date: new Date(e.date) }))

    // Danh mục NCC — chỉ đọc khi có phiếu sổ quỹ KiotViet không nhóm cần xếp
    let tenNCC: Set<string> | null = null
    if (phieuChi.some(e => laSoQuyKV(e.sourceRef) && laKhongNhomKV(e.description))) {
        try {
            if (db.supplier) tenNCC = new Set((await db.supplier.findMany({ select: { name: true } })).map((x: any) => chuanTen(x.name)).filter(Boolean))
        } catch (e: any) { console.error('[DongTien] danh mục NCC:', e?.message || e) }
    }

    let hoanKhach: TienHoanKhach[] | null = null
    try {
        const traHang = await traHangTheoPhieu(db, hoaDon.filter(h => h.status === 'partial'))
        for (const h of hoaDon) if (traHang.has(h.id)) h.truNo = traHang.get(h.id)!.truNo
        hoanKhach = await tienHoanKhach(db, { gte: batDau, lt: ketThuc }, o.branchId)
    } catch (e: any) { console.error('[DongTien] hàng khách trả:', e?.message || e) }

    return tinhDongTien({
        tu: o.tu, den: o.den, hoaDon, phieuThuKV, phieuThuKVCat, ngayThuKV, traNo, traNoDoc, phieuThu, phieuChi, donSan, tenNCC, hoanKhach,
    })
}
