// ─────────────────────────────────────────────────────────────────────────────
//  LỊCH THANH TOÁN CHO NHÀ CUNG CẤP — trang công khai kengi.vn/lich-thanh-toan (02/12/2026)
//
//  Chủ shop: "làm kengi.vn/lich-thanh-toan sẽ cho bên NCC truy cập vào để xem các đơn thanh toán trong vòng 30 ngày".
//  Chủ shop bật MỘT liên kết bí mật cho từng NCC (trang Hạn thanh toán), gửi qua Zalo; NCC mở liên kết xem các phiếu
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
//  MÃ CHIA SẺ = <Store.id>.<bí mật 144 bit>. Nằm sau dấu # của liên kết nên không đi vào nhật ký máy chủ / Referer;
//  trang gửi lên bằng POST. Liên kết CHỈ cho XEM; thu hồi / đổi mã bất cứ lúc nào (routes/lichThanhToan).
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

/** Bảng liên kết chưa migrate ở cửa hàng này (P2021) — CHỈ lỗi này; lỗi khác ném tiếp. */
export const bangLienKetChuaCo = (e: any) =>
    e?.code === 'P2021' || /LienKetLichNcc.*does not exist|relation "LienKetLichNcc" does not exist/i.test(String(e?.message || ''))
