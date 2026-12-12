// ─────────────────────────────────────────────────────────────────────────────
//  LỊCH THANH TOÁN CHO NHÀ CUNG CẤP — trang công khai kengi.vn/lich-thanh-toan (02/12/2026)
//
//  Chủ shop: "làm kengi.vn/lich-thanh-toan sẽ cho bên NCC truy cập vào để xem các đơn thanh toán trong vòng 30 ngày".
//  Chủ shop bật lịch cho từng NCC (trang Hạn thanh toán), gửi Mã NCC + Mã bí mật qua Zalo; NCC vào xem các phiếu
//  nhập cửa hàng CÒN NỢ họ:
//    · quá hạn + đến hạn trong 30 ngày tới — gom theo NGÀY HẠN (giờ VN);
//    · chưa hẹn ngày (phiếu không ghi hạn, NCC chưa đặt điều khoản) — liệt kê riêng, KHÔNG bịa hạn;
//    · hạn sau 30 ngày — chỉ con số tổng + ngày gần nhất.
//
//  CÙNG LUẬT với trang Hạn thanh toán (GET /import-receipts/payment-due): chỉ phiếu đã HOÀN THÀNH, còn nợ
//  (unpaid / partial); hạn = dueDate phiếu tự ghi, không có thì SUY từ điều khoản NCC hiện tại (hanSuy) —
//  tinhHanTraTheoQuyTac; còn nợ = nợ THẬT (lib/congNoNcc ganNoThat — neo tổng nợ NCC, 12/12/2026: khoản trả chung
//  không gắn phiếu phủ phiếu cũ trước, nên NCC không thấy phiếu đã được trả vẫn «còn nợ»), thiếu thì conLaiPhieu.
//  So ngày theo NGÀY VN (dueDate lưu hai kiểu).
//
//  KHÔNG có mục "đã trả trong 30 ngày qua": đo 02/12/2026 không có nguồn đáng tin cho NGÀY trả theo NCC — phiếu chi
//  trả NCC (Expense supplier_payment) không gắn NCC, trả gộp chỉ ghi mã trong mô tả (cắt sau 8 mã), cửa hàng đồng bộ
//  KiotViet chỉ cập nhật paidAmount. Dựng mục đó là "thiếu dữ liệu ⇒ 0 đồng đã trả" — báo sai với chính chủ nợ.
//  Trả MỘT PHẦN thì hiện số đã trả trên từng phiếu (paidAmount — có thật).
//
//  CÁCH NCC VÀO XEM (chủ shop 02/12: "nó sẽ nhập mã NCC và mã bí mật để xem"): NCC mở kengi.vn/lich-thanh-toan, gõ
//  MÃ NCC (8 ký tự) + MÃ BÍ MẬT (6 chữ số) cửa hàng gửi — taoMaNcc / taoMaBiMat / thuMaBiMat dưới đây.
//  MÃ CHIA SẺ = <Store.id>.<bí mật 144 bit> (bản đầu) vẫn mở được — chủ shop "Mở thử" dùng nó, và liên kết lỡ gửi trước
//  khi có mã NCC không chết oan. Nằm sau dấu # nên không vào nhật ký máy chủ / Referer; trang gửi lên bằng POST.
//  Chỉ cho XEM; thu hồi / đổi mã bất cứ lúc nào (routes/lichThanhToan).
//
//  CẢ NHÓM NCC + SỐ NGÀY QUÁ KHỨ (chủ shop 02/12: "giờ muốn gửi cho nhóm nhà cung cấp và chỉ gửi lại trong vòng bao nhiêu
//  ngày trong quá khứ thôi" — chốt: MỘT mã cho cả nhóm, chỉ phiếu NHẬP trong N ngày qua, N chọn lúc cấp mã):
//    · dòng liên kết mang groupId (SupplierGroup) thay cho supplierId ⇒ NCC thấy phiếu còn nợ của MỌI NCC trong nhóm,
//      mỗi phiếu ghi tên NCC của nó; hạn suy theo điều khoản CỦA TỪNG NCC (dungLichNhom). NCC vào / ra nhóm ở trang Nhà
//      cung cấp ⇒ lịch nhóm theo luôn.
//    · soNgayQuaKhu = N ⇒ chỉ phiếu có ngày nhập (transactionDate, thiếu thì createdAt — NGÀY VN) từ hôm nay lùi N − 1
//      ngày; cửa sổ TRƯỢT theo ngày NCC mở. null = mọi phiếu còn nợ (như bản đầu). Tổng trên trang là tổng CỦA CỬA SỔ —
//      trang nói rõ "phiếu nhập từ ngày …" để NCC không tưởng đó là toàn bộ nợ. Phiếu cũ hơn: chỉ CHỦ SHOP thấy con số
//      (ngoaiKy), route công khai bỏ đi.
// ─────────────────────────────────────────────────────────────────────────────

import crypto from 'crypto'
import { tinhHanTraTheoQuyTac, quyTacTuSupplier, nhanQuyTac } from './dieuKhoanThanhToan'
import { conLaiPhieu, ganNoThat, noCuaPhieu } from './congNoNcc'
import { ngayVN } from './vnTime'

export const SO_NGAY_LICH = 30
/** Trần phiếu đọc cho MỘT lịch (một NCC hoặc cả nhóm). Chạm trần ⇒ khai `biCat` cho trang nói ra, không cắt ngầm. */
export const TRAN_PHIEU_LICH = 2000
/** Trần phiếu NGOÀI cửa sổ đọc để báo chủ shop "NCC không thấy N phiếu cũ hơn" — chạm trần ⇒ ngoaiKy.biCat (số là ít nhất). */
export const TRAN_PHIEU_NGOAI_KY = 10_000
/** Hộp thoại cấp mã MỚI chọn sẵn 30 ngày (chủ shop chốt N lúc cấp mã); dòng cũ không có N ⇒ mọi phiếu còn nợ. */
export const SO_NGAY_QUA_KHU_MAC_DINH = 30
export const SO_NGAY_QUA_KHU_TOI_DA = 3650

const MOT_NGAY = 86_400_000

/**
 * Số ngày quá khứ chủ shop gửi lên ⇒ dạng lưu: null / '' / 'tat-ca' ⇒ null (mọi phiếu còn nợ); số nguyên
 * 1..SO_NGAY_QUA_KHU_TOI_DA (kiểu số hoặc chuỗi chữ số) ⇒ số đó; khác ⇒ undefined (route trả 400, KHÔNG tự đoán).
 */
export function chuanSoNgayQuaKhu(v: unknown): number | null | undefined {
    if (v === null || v === '' || v === 'tat-ca') return null
    const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*\d{1,5}\s*$/.test(v) ? Number(v) : NaN
    return Number.isInteger(n) && n >= 1 && n <= SO_NGAY_QUA_KHU_TOI_DA ? n : undefined
}

/** Ngày đầu cửa sổ N ngày qua (giờ VN, TÍNH CẢ hôm nay): N = 1 ⇒ hôm nay; N = 30 ngày 02/12 ⇒ 03/11. null = không lọc. */
export function tuNgayQuaKhu(homNay: Date, soNgayQuaKhu: number | null | undefined): string | null {
    return soNgayQuaKhu ? ngayVN(new Date(homNay.getTime() - (soNgayQuaKhu - 1) * MOT_NGAY)) : null
}

/** Bí mật 144 bit, base64url (24 ký tự). */
export function taoBiMat(): string {
    return crypto.randomBytes(18).toString('base64url')
}

export function ghepMaChiaSe(storeId: string, biMat: string): string {
    return `${storeId}.${biMat}`
}

/* Store.id là cuid; vẫn nới cho id kiểu khác (chữ, số, _ -). Bí mật base64url ≥ 20 ký tự. Một dấu chấm phân cách. */
const MAU_MA = /^([A-Za-z0-9_-]{6,64})\.([A-Za-z0-9_-]{20,64})$/

/** Tách mã chia sẻ; sai dạng ⇒ null (route trả "không còn hiệu lực", không nói sai chỗ nào). */
export function tachMaChiaSe(ma: unknown): { storeId: string; biMat: string } | null {
    if (typeof ma !== 'string') return null
    const s = ma.trim().replace(/^#/, '')
    if (s.length > 140) return null
    const m = MAU_MA.exec(s)
    return m ? { storeId: m[1], biMat: m[2] } : null
}

// ─── MÃ NCC + MÃ BÍ MẬT ──────────────────────────────────────────────────────────────────────────────────
//  · Mã NCC 8 ký tự: 2 ký tự đầu = THẺ cửa hàng (băm từ Store.id — trang công khai tìm ra cửa hàng mà không cần bảng
//    chung ở registry; hai cửa hàng trùng thẻ thì tra cả hai), 6 ký tự sau NGẪU NHIÊN (31^6 ≈ 887 triệu) ⇒ không dò ra
//    mã của NCC khác. KHÔNG dùng mã NCC trong sổ (NCC000123): đoán được, và trùng giữa các cửa hàng.
//    Bảng chữ bỏ 0 O 1 I L — đọc qua điện thoại / gõ tay không nhầm.
//  · Mã bí mật 6 chữ số. Sai SO_LAN_SAI_TOI_DA lần ⇒ khoá mã NCC đó, lần khoá sau dài dần (PHUT_KHOA). Đếm + khoá TRÊN
//    CSDL (prod không Redis, nhiều bản chạy) và GIÀNH lượt TRƯỚC khi so mã ⇒ bắn song song cũng chỉ được chừng ấy lượt.
//  · Lưu thẳng (như bí mật liên kết) để chủ shop mở lại hộp thoại là thấy mà gửi lại; chỉ người có suppliers.edit lấy được.

export const BANG_CHU_MA = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'   // 31 ký tự
export const DO_DAI_MA_NCC = 8
export const SO_LAN_SAI_TOI_DA = 5
/** Phút khoá theo lần khoá thứ 1, 2, 3, 4+ (đúng mã thì đếm lại từ đầu). */
export const PHUT_KHOA = [15, 60, 240, 1440]

/** Thẻ 2 ký tự của cửa hàng — cố định theo Store.id (không bí mật). */
export function theCuaHang(storeId: string): string {
    const h = crypto.createHash('sha256').update(`lich-ncc:${storeId}`).digest()
    return BANG_CHU_MA[h[0] % BANG_CHU_MA.length] + BANG_CHU_MA[h[1] % BANG_CHU_MA.length]
}

export function taoMaNcc(storeId: string): string {
    let s = theCuaHang(storeId)
    while (s.length < DO_DAI_MA_NCC) s += BANG_CHU_MA[crypto.randomInt(BANG_CHU_MA.length)]
    return s
}

export function taoMaBiMat(): string {
    return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')
}

/** Mã NCC người gõ ⇒ dạng lưu: bỏ khoảng trắng / gạch / chấm, viết hoa. Sai dạng ⇒ null. */
export function chuanMaNcc(s: unknown): string | null {
    if (typeof s !== 'string' || s.length > 40) return null
    const t = s.toUpperCase().replace(/[\s\-_.·]/g, '')
    return t.length === DO_DAI_MA_NCC && [...t].every(c => BANG_CHU_MA.includes(c)) ? t : null
}

export function chuanMaBiMat(s: unknown): string | null {
    if (typeof s !== 'string' || s.length > 20) return null
    const t = s.replace(/[\s.\-]/g, '')
    return /^\d{6}$/.test(t) ? t : null
}

/** Mã NCC để hiện / đọc: K7M2-QXHT. */
export const hienMaNcc = (m: string) => (m.length === DO_DAI_MA_NCC ? `${m.slice(0, 4)}-${m.slice(4)}` : m)

export const phutKhoaLanThu = (k: number) => PHUT_KHOA[Math.min(Math.max(k, 1), PHUT_KHOA.length) - 1]

function cungMa(dung: string | null | undefined, go: string): boolean {
    if (!dung || dung.length !== go.length) return false
    return crypto.timingSafeEqual(Buffer.from(dung), Buffer.from(go))
}

/** Đặt khoá khi dòng đã đủ lượt sai. Lượt song song khác đặt trước ⇒ đọc lại giờ khoá của nó. */
async function datKhoa(prisma: any, id: string, soLanKhoa: number, now: Date): Promise<Date | null> {
    const den = new Date(now.getTime() + phutKhoaLanThu((soLanKhoa || 0) + 1) * 60_000)
    const r = await prisma.lienKetLichNcc.updateMany({
        where: { id, soLanSai: { gte: SO_LAN_SAI_TOI_DA } },
        data: { soLanSai: 0, soLanKhoa: { increment: 1 }, khoaDen: den },
    })
    if (r?.count) return den
    const x = await prisma.lienKetLichNcc.findUnique({ where: { id }, select: { khoaDen: true } })
    return x?.khoaDen && new Date(x.khoaDen) > now ? new Date(x.khoaDen) : null
}

export type KetQuaThuMa = { ok: true } | { ok: false; khoaDen: Date | null }

/**
 * Thử mã bí mật cho MỘT dòng liên kết (đã tìm được theo mã NCC, đang mở).
 *  1) GIÀNH một lượt: updateMany có điều kiện (chưa thu hồi, chưa khoá, còn < SO_LAN_SAI_TOI_DA lượt trong cửa sổ).
 *     Postgres xét lại điều kiện trên bản ghi mới nhất ⇒ 100 lượt bắn cùng lúc chỉ SO_LAN_SAI_TOI_DA lượt được so mã.
 *     Không giành được ⇒ đang khoá (hoặc dòng kẹt đủ lượt mà chưa kịp đặt khoá ⇒ khoá nốt).
 *  2) Đúng ⇒ xoá bộ đếm. Sai ⇒ ghi lần sai (chủ shop thấy); đủ lượt ⇒ khoá.
 * `khoaDen` khác null ⇒ đang khoá đến giờ đó; null ⇒ chỉ là sai mã.
 */
export async function thuMaBiMat(prisma: any, lk: { id: string; maBiMat?: string | null }, go: string, now: Date = new Date()): Promise<KetQuaThuMa> {
    const giu = await prisma.lienKetLichNcc.updateMany({
        where: { id: lk.id, thuHoiLuc: null, soLanSai: { lt: SO_LAN_SAI_TOI_DA }, OR: [{ khoaDen: null }, { khoaDen: { lte: now } }] },
        data: { soLanSai: { increment: 1 } },
    })
    if (!giu?.count) {
        const r = await prisma.lienKetLichNcc.findUnique({ where: { id: lk.id }, select: { khoaDen: true, soLanSai: true, soLanKhoa: true, thuHoiLuc: true } })
        if (!r || r.thuHoiLuc) return { ok: false, khoaDen: null }
        if (r.khoaDen && new Date(r.khoaDen) > now) return { ok: false, khoaDen: new Date(r.khoaDen) }
        return { ok: false, khoaDen: await datKhoa(prisma, lk.id, r.soLanKhoa, now) }
    }
    if (cungMa(lk.maBiMat, go)) {
        await prisma.lienKetLichNcc.update({ where: { id: lk.id }, data: { soLanSai: 0, soLanKhoa: 0, khoaDen: null } })
        return { ok: true }
    }
    const sau = await prisma.lienKetLichNcc.update({
        where: { id: lk.id }, data: { tongLanSai: { increment: 1 }, saiLanCuoi: now }, select: { soLanSai: true, soLanKhoa: true },
    })
    if ((sau?.soLanSai || 0) >= SO_LAN_SAI_TOI_DA) return { ok: false, khoaDen: await datKhoa(prisma, lk.id, sau.soLanKhoa, now) }
    return { ok: false, khoaDen: null }
}

/** Số ngày giữa hai ngày 'YYYY-MM-DD' (den − tu). */
export function soNgayGiua(tu: string, den: string): number {
    return Math.round((Date.parse(den + 'T00:00:00Z') - Date.parse(tu + 'T00:00:00Z')) / MOT_NGAY)
}

export interface PhieuNoNcc {
    id?: string
    code: string
    /** Nợ thật sau neo tổng nợ NCC (ganNoThat) — có thì dùng thay số trên phiếu */
    noThat?: number
    supplierId?: string | null   // lịch nhóm: phiếu của NCC nào (hạn suy theo điều khoản NCC đó)
    vatInvoiceNo?: string | null
    totalCost?: number | null
    paidAmount?: number | null
    paymentStatus?: string | null
    dueDate?: Date | string | null
    paymentTerm?: string | null
    transactionDate?: Date | string | null
    createdAt: Date | string
}

export interface NccDieuKhoan {
    paymentTerms?: string | null
    paymentTermType?: string | null
    paymentTermDays?: number | null
    paymentTermDom?: number | null
    paymentTermMonthOffset?: number | null
}

export type NhomLich = 'qua-han' | 'trong-ky' | 'sau-ky' | 'chua-hen'

/** Một dòng phiếu đưa ra trang NCC — KHÔNG có id nội bộ, ghi chú, người nhập, giá từng mặt hàng. */
export interface DongLich {
    ncc?: string                // CHỈ lịch nhóm: tên NCC của phiếu (lịch một NCC không có trường này)
    ma: string
    soHoaDon: string | null
    ngayNhap: string            // YYYY-MM-DD giờ VN
    tong: number
    daTra: number
    conLai: number
    han: string | null          // YYYY-MM-DD giờ VN
    hanSuy: boolean             // hạn suy từ điều khoản NCC, phiếu không tự ghi
    dieuKhoan: string | null
    soNgay: number | null       // so với hôm nay: âm = đã quá bấy nhiêu ngày, 0 = hôm nay
    nhom: NhomLich
}

export interface NgayLich {
    ngay: string
    soNgay: number
    tien: number
    phieu: DongLich[]
}

export interface LichThanhToan {
    homNay: string
    denNgay: string
    soNgayLich: number
    /** Chỉ phiếu NHẬP từ ngày này (giờ VN); null = mọi phiếu còn nợ */
    tuNgay: string | null
    soNgayQuaKhu: number | null
    coDieuKhoan: boolean        // lịch nhóm: MỌI NCC trong nhóm đều có điều khoản
    dieuKhoan: string | null    // lịch nhóm: chung một điều khoản thì ghi, khác nhau ⇒ null (xem thanhVien)
    tomTat: {
        soPhieu: number
        tongConLai: number
        quaHan: { so: number; tien: number }
        trongKy: { so: number; tien: number }
        sauKy: { so: number; tien: number; ganNhat: string | null }
        chuaHen: { so: number; tien: number }
        boQuaDaHet: number      // phiếu ghi "chưa trả" mà tính ra không còn đồng nào — không đưa lên trang
    }
    ngay: NgayLich[]            // quá hạn + trong kỳ, ngày hạn tăng dần
    chuaHen: DongLich[]
    /** Phiếu còn nợ NHẬP TRƯỚC tuNgay — NCC KHÔNG thấy; chỉ hộp thoại chủ shop đọc (route công khai bỏ trường này).
     *  biCat = chạm trần đọc ⇒ số là "ít nhất". */
    ngoaiKy: { so: number; tien: number; biCat: boolean }
}

/** Một NCC trong lịch nhóm — tên / mã để NCC đối chiếu, điều khoản để suy hạn. */
export interface ThanhVienLich {
    ten: string
    ma: string | null
    dieuKhoan: string | null
    coDieuKhoan: boolean
    soPhieu: number
    conLai: number
}

export interface TuyChonLich {
    /** Chỉ phiếu nhập trong N ngày qua (chuanSoNgayQuaKhu); null / thiếu = mọi phiếu còn nợ */
    soNgayQuaKhu?: number | null
}

const ngayCua = (d: Date | string | null | undefined): string | null => {
    if (!d) return null
    const t = d instanceof Date ? d : new Date(d)
    return isNaN(t.getTime()) ? null : ngayVN(t)
}

/** Mốc của một lần dựng lịch — CHUNG cho mọi NCC trong nhóm (một "hôm nay", một cửa sổ). */
interface MocLich { homNayVN: string; denNgay: string; tuNgay: string | null }
const mocLich = (homNay: Date, soNgay: number, soNgayQuaKhu: number | null | undefined): MocLich => ({
    homNayVN: ngayVN(homNay),
    denNgay: ngayVN(new Date(homNay.getTime() + soNgay * MOT_NGAY)),
    tuNgay: tuNgayQuaKhu(homNay, soNgayQuaKhu),
})

interface DemBoQua { boQuaDaHet: number; ngoaiKy: { so: number; tien: number; biCat: boolean } }
const demMoi = (): DemBoQua => ({ boQuaDaHet: 0, ngoaiKy: { so: 0, tien: 0, biCat: false } })

const nhanDieuKhoan = (ncc: NccDieuKhoan | null) => (ncc?.paymentTerms || '').trim() || nhanQuyTac(quyTacTuSupplier(ncc)) || null

/**
 * Dòng lịch cho các phiếu của MỘT NCC — hạn suy theo điều khoản CỦA NCC ĐÓ. Phiếu hết nợ ⇒ dem.boQuaDaHet; phiếu nhập
 * trước cửa sổ ⇒ dem.ngoaiKy (không lên trang). `tenNcc` chỉ truyền ở lịch nhóm (mỗi phiếu ghi tên NCC của nó).
 */
function dongCuaNcc(phieu: PhieuNoNcc[], ncc: NccDieuKhoan | null, moc: MocLich, dem: DemBoQua, tenNcc?: string): DongLich[] {
    const quyTac = quyTacTuSupplier(ncc)
    const nhanNcc = nhanDieuKhoan(ncc)
    const dong: DongLich[] = []
    for (const r of phieu) {
        const conLai = Math.round(noCuaPhieu(r))
        if (conLai <= 0) { dem.boQuaDaHet++; continue }
        const ngayGoc = r.transactionDate || r.createdAt
        const ngayNhap = ngayCua(ngayGoc) || moc.homNayVN
        if (moc.tuNgay && ngayNhap < moc.tuNgay) { dem.ngoaiKy.so++; dem.ngoaiKy.tien += conLai; continue }
        const han = tinhHanTraTheoQuyTac(ngayGoc, r.dueDate, quyTac)
        const hanNgay = han ? ngayVN(han) : null
        const hanSuy = !!hanNgay && !ngayCua(r.dueDate)
        const nhom: NhomLich = !hanNgay ? 'chua-hen' : hanNgay < moc.homNayVN ? 'qua-han' : hanNgay <= moc.denNgay ? 'trong-ky' : 'sau-ky'
        const tong = Math.round(Number(r.totalCost) || 0)
        dong.push({
            ...(tenNcc !== undefined ? { ncc: tenNcc } : {}),
            ma: r.code,
            soHoaDon: (r.vatInvoiceNo || '').trim() || null,
            ngayNhap,
            tong,
            daTra: Math.max(0, tong - conLai),
            conLai,
            han: hanNgay,
            hanSuy,
            dieuKhoan: (r.paymentTerm || '').trim() || (hanSuy ? nhanNcc : null),
            soNgay: hanNgay ? soNgayGiua(moc.homNayVN, hanNgay) : null,
            nhom,
        })
    }
    return dong
}

/** Gom dòng thành lịch: theo NGÀY HẠN (quá hạn + trong kỳ), sau kỳ chỉ tổng, chưa hẹn liệt kê riêng. */
function gomLich(dong: DongLich[], moc: MocLich, soNgay: number, soNgayQuaKhu: number | null, dem: DemBoQua,
    dieuKhoan: { coDieuKhoan: boolean; dieuKhoan: string | null }): LichThanhToan {
    const theoNhom = (n: NhomLich) => dong.filter(d => d.nhom === n)
    const cong = (xs: DongLich[]) => xs.reduce((s, x) => s + x.conLai, 0)
    const theoNgayNhap = (a: DongLich, b: DongLich) => (a.ngayNhap < b.ngayNhap ? -1 : a.ngayNhap > b.ngayNhap ? 1 : a.ma.localeCompare(b.ma))

    const gomNgay = new Map<string, DongLich[]>()
    for (const d of dong) {
        if (d.nhom !== 'qua-han' && d.nhom !== 'trong-ky') continue
        const k = d.han as string
        if (!gomNgay.has(k)) gomNgay.set(k, [])
        gomNgay.get(k)!.push(d)
    }
    const ngay: NgayLich[] = [...gomNgay.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([k, ds]) => ({ ngay: k, soNgay: soNgayGiua(moc.homNayVN, k), tien: cong(ds), phieu: ds.sort(theoNgayNhap) }))

    const sauKy = theoNhom('sau-ky')
    const chuaHen = theoNhom('chua-hen').sort(theoNgayNhap)
    return {
        homNay: moc.homNayVN,
        denNgay: moc.denNgay,
        soNgayLich: soNgay,
        tuNgay: moc.tuNgay,
        soNgayQuaKhu: moc.tuNgay ? soNgayQuaKhu : null,
        coDieuKhoan: dieuKhoan.coDieuKhoan,
        dieuKhoan: dieuKhoan.dieuKhoan,
        tomTat: {
            soPhieu: dong.length,
            tongConLai: cong(dong),
            quaHan: { so: theoNhom('qua-han').length, tien: cong(theoNhom('qua-han')) },
            trongKy: { so: theoNhom('trong-ky').length, tien: cong(theoNhom('trong-ky')) },
            sauKy: { so: sauKy.length, tien: cong(sauKy), ganNhat: sauKy.reduce<string | null>((m, x) => (!m || (x.han as string) < m ? x.han : m), null) },
            chuaHen: { so: chuaHen.length, tien: cong(chuaHen) },
            boQuaDaHet: dem.boQuaDaHet,
        },
        ngay,
        chuaHen,
        ngoaiKy: dem.ngoaiKy,
    }
}

/**
 * Dựng lịch cho MỘT NCC từ các phiếu còn nợ của họ (hàm thuần — bộ soát gọi thẳng).
 * `homNay` là mốc thật; "trong kỳ" = hạn từ hôm nay đến hết ngày thứ `soNgay` (giờ VN), tính cả hai đầu.
 * `tuy.soNgayQuaKhu` = N ⇒ chỉ phiếu nhập trong N ngày qua (tuNgayQuaKhu); phiếu cũ hơn ⇒ ngoaiKy.
 */
export function dungLichThanhToan(phieu: PhieuNoNcc[], ncc: NccDieuKhoan | null, homNay: Date = new Date(), soNgay = SO_NGAY_LICH, tuy: TuyChonLich = {}): LichThanhToan {
    const moc = mocLich(homNay, soNgay, tuy.soNgayQuaKhu)
    const dem = demMoi()
    const dong = dongCuaNcc(phieu, ncc, moc, dem)
    return gomLich(dong, moc, soNgay, tuy.soNgayQuaKhu ?? null, dem, { coDieuKhoan: !!quyTacTuSupplier(ncc), dieuKhoan: nhanDieuKhoan(ncc) })
}

/** Một NCC trong nhóm, kèm điều khoản để suy hạn. */
export interface NccTrongNhom extends NccDieuKhoan { id: string; ten: string; ma: string | null }

/**
 * Dựng lịch CHUNG cả nhóm NCC (hàm thuần): mỗi phiếu suy hạn theo điều khoản NCC của nó và ghi tên NCC; tóm tắt cộng
 * cả nhóm; `thanhVien` = từng NCC (cả NCC không còn phiếu nào — NCC biết nhóm gồm ai). Phiếu của NCC ngoài danh sách
 * (không nên có — route lọc theo nhóm) ⇒ bỏ.
 */
export function dungLichNhom(cacNcc: NccTrongNhom[], phieu: PhieuNoNcc[], homNay: Date = new Date(), soNgay = SO_NGAY_LICH, tuy: TuyChonLich = {}): LichThanhToan & { thanhVien: ThanhVienLich[] } {
    const moc = mocLich(homNay, soNgay, tuy.soNgayQuaKhu)
    const dem = demMoi()
    const theoNcc = new Map<string, PhieuNoNcc[]>()
    for (const r of phieu) {
        const k = String(r.supplierId || '')
        if (!theoNcc.has(k)) theoNcc.set(k, [])
        theoNcc.get(k)!.push(r)
    }
    const dong: DongLich[] = []
    const thanhVien: ThanhVienLich[] = []
    for (const n of cacNcc) {
        const ds = dongCuaNcc(theoNcc.get(n.id) || [], n, moc, dem, n.ten)
        dong.push(...ds)
        thanhVien.push({
            ten: n.ten, ma: n.ma, dieuKhoan: nhanDieuKhoan(n), coDieuKhoan: !!quyTacTuSupplier(n),
            soPhieu: ds.length, conLai: ds.reduce((s, x) => s + x.conLai, 0),
        })
    }
    const nhan = [...new Set(thanhVien.map(x => x.dieuKhoan))]
    const lich = gomLich(dong, moc, soNgay, tuy.soNgayQuaKhu ?? null, dem, {
        coDieuKhoan: thanhVien.length > 0 && thanhVien.every(x => x.coDieuKhoan),
        dieuKhoan: nhan.length === 1 ? nhan[0] : null,
    })
    return { ...lich, thanhVien }
}

/** Cột / điều kiện "phiếu còn nợ" của lịch — xuất cho tin Zalo theo đợt (lib/zaloCongNoNcc) dùng CHUNG một luật */
export const CHON_PHIEU_NO = {
    id: true, code: true, supplierId: true, vatInvoiceNo: true, totalCost: true, paidAmount: true, paymentStatus: true,
    dueDate: true, paymentTerm: true, transactionDate: true, createdAt: true,
} as const
export const PHIEU_CON_NO = { status: 'completed', paymentStatus: { in: ['unpaid', 'partial'] } }

/** Mốc lọc THÔ ở CSDL = nửa đêm VN của tuNgay lùi thêm 1 ngày (phòng ngày lưu lệch múi giờ) — cắt ĐÚNG theo ngày VN
 *  ở dongCuaNcc. Ngày nhập = transactionDate, thiếu thì createdAt (như dongCuaNcc). */
function mocLocCsdl(homNay: Date, soNgayQuaKhu: number | null | undefined): Date | null {
    const tu = tuNgayQuaKhu(homNay, soNgayQuaKhu)
    return tu ? new Date(Date.parse(`${tu}T00:00:00+07:00`) - MOT_NGAY) : null
}
const trongCuaSo = (tuLuc: Date) => ({ OR: [{ transactionDate: { gte: tuLuc } }, { transactionDate: null, createdAt: { gte: tuLuc } }] })
const truocCuaSo = (tuLuc: Date) => ({ OR: [{ transactionDate: { lt: tuLuc } }, { transactionDate: null, createdAt: { lt: tuLuc } }] })

/** Phiếu còn nợ (trong cửa sổ nếu có) của một / nhiều NCC — chung cho lịch một NCC và lịch nhóm. */
async function docPhieuNo(prisma: any, locNcc: Record<string, unknown>, homNay: Date, tuy: TuyChonLich): Promise<{ rows: PhieuNoNcc[]; biCat: boolean }> {
    const tuLuc = mocLocCsdl(homNay, tuy.soNgayQuaKhu)
    const rows: PhieuNoNcc[] = await prisma.importReceipt.findMany({
        where: { ...locNcc, ...PHIEU_CON_NO, ...(tuLuc ? trongCuaSo(tuLuc) : {}) },
        select: CHON_PHIEU_NO,
        orderBy: [{ createdAt: 'asc' }],
        take: TRAN_PHIEU_LICH + 1,
    })
    await ganNoThat(prisma, rows)   // nợ thật, không phải số trên phiếu (khoản trả chung phủ phiếu cũ)
    return { rows: rows.slice(0, TRAN_PHIEU_LICH), biCat: rows.length > TRAN_PHIEU_LICH }
}

/** CHỈ cho chủ shop: phiếu còn nợ nhập TRƯỚC mốc lọc thô (phần giữa mốc thô và tuNgay đã đếm ở dongCuaNcc). */
async function congNgoaiKy(prisma: any, locNcc: Record<string, unknown>, homNay: Date, tuy: TuyChonLich, lich: LichThanhToan) {
    const tuLuc = mocLocCsdl(homNay, tuy.soNgayQuaKhu)
    if (!tuLuc) return
    const rows: any[] = await prisma.importReceipt.findMany({
        where: { ...locNcc, ...PHIEU_CON_NO, ...truocCuaSo(tuLuc) },
        select: { id: true, code: true, supplierId: true, totalCost: true, paidAmount: true, paymentStatus: true },
        take: TRAN_PHIEU_NGOAI_KY + 1,
    })
    await ganNoThat(prisma, rows)
    for (const r of rows.slice(0, TRAN_PHIEU_NGOAI_KY)) {
        const conLai = Math.round(noCuaPhieu(r))
        if (conLai > 0) { lich.ngoaiKy.so++; lich.ngoaiKy.tien += conLai }
    }
    if (rows.length > TRAN_PHIEU_NGOAI_KY) lich.ngoaiKy.biCat = true
}

export interface TuyChonDocLich extends TuyChonLich {
    /** Đếm đủ phiếu ngoài cửa sổ (thêm một lượt đọc) — CHỈ hộp thoại chủ shop; trang NCC không cần, route bỏ trường */
    demNgoaiKy?: boolean
}

/**
 * Đọc lịch của một NCC từ CSDL cửa hàng (dùng chung cho trang công khai và ô xem trước của chủ shop — hai bên KHÔNG
 * được ra hai số). Tuần tự (pool prod = 1). NCC không tồn tại ⇒ null.
 * Đọc hỏng ⇒ NÉM: trang NCC thấy lỗi còn hơn thấy "không nợ đồng nào".
 */
export async function docLichThanhToan(prisma: any, supplierId: string, homNay: Date = new Date(), tuy: TuyChonDocLich = {}) {
    const ncc = await prisma.supplier.findUnique({
        where: { id: supplierId },
        select: { id: true, code: true, name: true, paymentTerms: true, paymentTermType: true, paymentTermDays: true, paymentTermDom: true, paymentTermMonthOffset: true },
    })
    if (!ncc) return null
    const { rows, biCat } = await docPhieuNo(prisma, { supplierId }, homNay, tuy)
    const lich = dungLichThanhToan(rows, ncc, homNay, SO_NGAY_LICH, tuy)
    if (tuy.demNgoaiKy) await congNgoaiKy(prisma, { supplierId }, homNay, tuy, lich)
    return { ncc: { ten: ncc.name as string, ma: (ncc.code as string) || null }, laNhom: false as const, ...lich, biCat, tranPhieu: TRAN_PHIEU_LICH }
}

/** Trần NCC đọc cho một nhóm — nhóm thật vài NCC; chạm trần thì lịch nói ra (biCatNcc), không cắt ngầm. */
export const TRAN_NCC_NHOM = 500

/**
 * Đọc lịch CHUNG một nhóm NCC (SupplierGroup). Nhóm không tồn tại ⇒ null (trang NCC: câu 404 chung). Nhóm chưa có NCC
 * nào ⇒ lịch rỗng (chủ shop thấy cảnh báo trong hộp thoại). Cùng luật đọc với docLichThanhToan.
 */
export async function docLichNhom(prisma: any, groupId: string, homNay: Date = new Date(), tuy: TuyChonDocLich = {}) {
    const nhom = await prisma.supplierGroup.findUnique({ where: { id: groupId }, select: { id: true, name: true } })
    if (!nhom) return null
    const cacNccRaw: any[] = await prisma.supplier.findMany({
        where: { groupId },
        select: { id: true, code: true, name: true, paymentTerms: true, paymentTermType: true, paymentTermDays: true, paymentTermDom: true, paymentTermMonthOffset: true },
        orderBy: { name: 'asc' },
        take: TRAN_NCC_NHOM + 1,
    })
    const cacNcc: NccTrongNhom[] = cacNccRaw.slice(0, TRAN_NCC_NHOM).map(n => ({ ...n, ten: String(n.name || ''), ma: (n.code as string) || null }))
    const ids = cacNcc.map(n => n.id)
    const { rows, biCat } = ids.length ? await docPhieuNo(prisma, { supplierId: { in: ids } }, homNay, tuy) : { rows: [], biCat: false }
    const lich = dungLichNhom(cacNcc, rows, homNay, SO_NGAY_LICH, tuy)
    if (tuy.demNgoaiKy && ids.length) await congNgoaiKy(prisma, { supplierId: { in: ids } }, homNay, tuy, lich)
    return {
        ncc: { ten: String(nhom.name || ''), ma: null },
        laNhom: true as const,
        ...lich,
        biCat,
        tranPhieu: TRAN_PHIEU_LICH,
        biCatNcc: cacNccRaw.length > TRAN_NCC_NHOM,
    }
}

/** Bảng liên kết chưa migrate ở cửa hàng này (P2021) — CHỈ lỗi này; lỗi khác ném tiếp. Câu "The column
 *  `LienKetLichNcc.maNcc` does not exist" (P2022 — thiếu CỘT) cũng khớp mẫu chữ ⇒ loại riêng, kẻo bảng đang có liên kết
 *  thật bị coi là "chưa từng có liên kết nào". */
export const bangLienKetChuaCo = (e: any) =>
    e?.code === 'P2021' || (e?.code !== 'P2022' && /relation "LienKetLichNcc" does not exist|table `[^`]*LienKetLichNcc` does not exist/i.test(String(e?.message || '')))

/** Bảng có rồi nhưng THIẾU cột mới (P2022) — vài phút giữa lúc bản mới lên và lúc chạy /admin/migrate: cột mã NCC / khoá
 *  (bản 02/12 sáng), cột nhóm + số ngày quá khứ (bản 02/12 chiều). */
export const cotLienKetChuaCo = (e: any) =>
    e?.code === 'P2022' && /LienKetLichNcc|maNcc|maBiMat|soLanSai|soLanKhoa|khoaDen|tongLanSai|saiLanCuoi|groupId|soNgayQuaKhu/.test(`${e?.message || ''} ${JSON.stringify(e?.meta || {})}`)

export const lienKetChuaMigrate = (e: any) => bangLienKetChuaCo(e) || cotLienKetChuaCo(e)
