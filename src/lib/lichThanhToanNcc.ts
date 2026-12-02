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
//  tinhHanTraTheoQuyTac; còn nợ = conLaiPhieu (lib/congNoNcc). So ngày theo NGÀY VN (dueDate lưu hai kiểu).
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
// ─────────────────────────────────────────────────────────────────────────────

import crypto from 'crypto'
import { tinhHanTraTheoQuyTac, quyTacTuSupplier, nhanQuyTac } from './dieuKhoanThanhToan'
import { conLaiPhieu } from './congNoNcc'
import { ngayVN } from './vnTime'

export const SO_NGAY_LICH = 30
/** Trần phiếu đọc cho MỘT NCC. Chạm trần ⇒ khai `biCat` cho trang nói ra, không cắt ngầm. */
export const TRAN_PHIEU_LICH = 2000

const MOT_NGAY = 86_400_000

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
    code: string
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
    coDieuKhoan: boolean
    dieuKhoan: string | null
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
}

const ngayCua = (d: Date | string | null | undefined): string | null => {
    if (!d) return null
    const t = d instanceof Date ? d : new Date(d)
    return isNaN(t.getTime()) ? null : ngayVN(t)
}

/**
 * Dựng lịch cho MỘT NCC từ các phiếu còn nợ của họ (hàm thuần — bộ soát gọi thẳng).
 * `homNay` là mốc thật; "trong kỳ" = hạn từ hôm nay đến hết ngày thứ `soNgay` (giờ VN), tính cả hai đầu.
 */
export function dungLichThanhToan(phieu: PhieuNoNcc[], ncc: NccDieuKhoan | null, homNay: Date = new Date(), soNgay = SO_NGAY_LICH): LichThanhToan {
    const homNayVN = ngayVN(homNay)
    const denNgay = ngayVN(new Date(homNay.getTime() + soNgay * MOT_NGAY))
    const quyTac = quyTacTuSupplier(ncc)
    const nhanNcc = (ncc?.paymentTerms || '').trim() || nhanQuyTac(quyTac) || null
    let boQuaDaHet = 0
    const dong: DongLich[] = []
    for (const r of phieu) {
        const conLai = Math.round(conLaiPhieu(r))
        if (conLai <= 0) { boQuaDaHet++; continue }
        const ngayGoc = r.transactionDate || r.createdAt
        const han = tinhHanTraTheoQuyTac(ngayGoc, r.dueDate, quyTac)
        const hanNgay = han ? ngayVN(han) : null
        const hanSuy = !!hanNgay && !ngayCua(r.dueDate)
        const nhom: NhomLich = !hanNgay ? 'chua-hen' : hanNgay < homNayVN ? 'qua-han' : hanNgay <= denNgay ? 'trong-ky' : 'sau-ky'
        const tong = Math.round(Number(r.totalCost) || 0)
        dong.push({
            ma: r.code,
            soHoaDon: (r.vatInvoiceNo || '').trim() || null,
            ngayNhap: ngayCua(ngayGoc) || homNayVN,
            tong,
            daTra: Math.max(0, tong - conLai),
            conLai,
            han: hanNgay,
            hanSuy,
            dieuKhoan: (r.paymentTerm || '').trim() || (hanSuy ? nhanNcc : null),
            soNgay: hanNgay ? soNgayGiua(homNayVN, hanNgay) : null,
            nhom,
        })
    }
    const theoNhom = (n: NhomLich) => dong.filter(d => d.nhom === n)
    const cong = (xs: DongLich[]) => xs.reduce((s, x) => s + x.conLai, 0)

    const gomNgay = new Map<string, DongLich[]>()
    for (const d of dong) {
        if (d.nhom !== 'qua-han' && d.nhom !== 'trong-ky') continue
        const k = d.han as string
        if (!gomNgay.has(k)) gomNgay.set(k, [])
        gomNgay.get(k)!.push(d)
    }
    const ngay: NgayLich[] = [...gomNgay.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([k, ds]) => ({
            ngay: k,
            soNgay: soNgayGiua(homNayVN, k),
            tien: cong(ds),
            phieu: ds.sort((a, b) => (a.ngayNhap < b.ngayNhap ? -1 : a.ngayNhap > b.ngayNhap ? 1 : a.ma.localeCompare(b.ma))),
        }))

    const sauKy = theoNhom('sau-ky')
    const chuaHen = theoNhom('chua-hen').sort((a, b) => (a.ngayNhap < b.ngayNhap ? -1 : a.ngayNhap > b.ngayNhap ? 1 : a.ma.localeCompare(b.ma)))
    return {
        homNay: homNayVN,
        denNgay,
        soNgayLich: soNgay,
        coDieuKhoan: !!quyTac,
        dieuKhoan: nhanNcc,
        tomTat: {
            soPhieu: dong.length,
            tongConLai: cong(dong),
            quaHan: { so: theoNhom('qua-han').length, tien: cong(theoNhom('qua-han')) },
            trongKy: { so: theoNhom('trong-ky').length, tien: cong(theoNhom('trong-ky')) },
            sauKy: { so: sauKy.length, tien: cong(sauKy), ganNhat: sauKy.reduce<string | null>((m, x) => (!m || (x.han as string) < m ? x.han : m), null) },
            chuaHen: { so: chuaHen.length, tien: cong(chuaHen) },
            boQuaDaHet,
        },
        ngay,
        chuaHen,
    }
}

/**
 * Đọc lịch của một NCC từ CSDL cửa hàng (dùng chung cho trang công khai và ô xem trước của chủ shop — hai bên KHÔNG
 * được ra hai số). Tuần tự (pool prod = 1). NCC không tồn tại ⇒ null.
 * Đọc hỏng ⇒ NÉM: trang NCC thấy lỗi còn hơn thấy "không nợ đồng nào".
 */
export async function docLichThanhToan(prisma: any, supplierId: string, homNay: Date = new Date()) {
    const ncc = await prisma.supplier.findUnique({
        where: { id: supplierId },
        select: { id: true, code: true, name: true, paymentTerms: true, paymentTermType: true, paymentTermDays: true, paymentTermDom: true, paymentTermMonthOffset: true },
    })
    if (!ncc) return null
    const rows: PhieuNoNcc[] = await prisma.importReceipt.findMany({
        where: { supplierId, status: 'completed', paymentStatus: { in: ['unpaid', 'partial'] } },
        select: { code: true, vatInvoiceNo: true, totalCost: true, paidAmount: true, paymentStatus: true, dueDate: true, paymentTerm: true, transactionDate: true, createdAt: true },
        orderBy: [{ createdAt: 'asc' }],
        take: TRAN_PHIEU_LICH + 1,
    })
    const biCat = rows.length > TRAN_PHIEU_LICH
    const lich = dungLichThanhToan(rows.slice(0, TRAN_PHIEU_LICH), ncc, homNay)
    return { ncc: { ten: ncc.name as string, ma: (ncc.code as string) || null }, ...lich, biCat, tranPhieu: TRAN_PHIEU_LICH }
}

/** Bảng liên kết chưa migrate ở cửa hàng này (P2021) — CHỈ lỗi này; lỗi khác ném tiếp. Câu "The column
 *  `LienKetLichNcc.maNcc` does not exist" (P2022 — thiếu CỘT) cũng khớp mẫu chữ ⇒ loại riêng, kẻo bảng đang có liên kết
 *  thật bị coi là "chưa từng có liên kết nào". */
export const bangLienKetChuaCo = (e: any) =>
    e?.code === 'P2021' || (e?.code !== 'P2022' && /relation "LienKetLichNcc" does not exist|table `[^`]*LienKetLichNcc` does not exist/i.test(String(e?.message || '')))

/** Bảng có rồi nhưng THIẾU cột mã NCC / khoá (P2022) — vài phút giữa lúc bản mới lên và lúc chạy /admin/migrate. */
export const cotLienKetChuaCo = (e: any) =>
    e?.code === 'P2022' && /LienKetLichNcc|maNcc|maBiMat|soLanSai|soLanKhoa|khoaDen|tongLanSai|saiLanCuoi/.test(`${e?.message || ''} ${JSON.stringify(e?.meta || {})}`)

export const lienKetChuaMigrate = (e: any) => bangLienKetChuaCo(e) || cotLienKetChuaCo(e)
