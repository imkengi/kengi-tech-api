// ─────────────────────────────────────────────────────────────────────────────
//  HAI PHÉP ĐẾM HOÁ ĐƠN ĐIỆN TỬ DÙNG CHUNG (04/12/2026)
//
//  «Phiếu đã giao chưa có hoá đơn» (hàng đợi HĐĐT) và «xuất lỗi chưa xuất lại» — MỘT nguồn cho:
//    • lib/viecCanLam (trang Việc Cần Làm, tool MCP `viec_can_lam`): việc `hddt-cho-xuat`, `hddt-loi`;
//    • lib/soDoQuyTrinh (trang /workflow): khâu «Chờ xuất hoá đơn», «Xuất lỗi chưa xuất lại».
//
//  Vì sao có tệp này: trước 04/12/2026 hai việc bên viecCanLam đếm Transaction.vatStatus 'pending' / 'queued' /
//  'processing' / 'error' / 'failed' — những giá trị code CHƯA TỪNG ghi (chỉ ghi `none` / `issued`; PUT
//  /transactions/:id/vat ghi được thêm `cancelled`) ⇒ hai việc không bao giờ hiện, trong khi sơ đồ quy trình đếm đúng
//  đã thấy hàng trăm phiếu chờ xuất và có phiếu xuất lỗi. Hai nơi giờ gọi CHUNG HÀM, không chép lại luật.
//  Đặt ở lib/ chứ không ở routes/dashboard: routes/dashboard import lib/viecCanLam ⇒ để viecCanLam gọi ngược vào
//  routes/dashboard là import vòng.
//
//  Luật:
//    • Cửa hàng CHƯA cấu hình nhà cung cấp HĐĐT (kể cả chưa có bảng) ⇒ không có hàng đợi: trả null — không phải 0,
//      không phải đọc hỏng. Chưa từng có bảng hoá đơn ⇒ không có lần xuất lỗi nào.
//    • Bảng HĐĐT TẠO LƯỜI (routes/einvoice ensureEInvoiceTablesFor) ⇒ dò to_regclass TRƯỚC: đọc thẳng bảng chưa có thì
//      Prisma vẫn in "Raw query failed" ra log dù đã bắt lỗi (memory bat-loi-khong-im-log-prisma).
//    • Đọc hỏng thì NÉM — nơi gọi ghi vào «không đọc được», không bao giờ đổi thành 0.
//    • Chạy tuần tự, chỉ ĐỌC.
// ─────────────────────────────────────────────────────────────────────────────

import { getActiveConfig, parseConfigExtra, invoiceQueueStats } from '../routes/einvoice'
import { mocQuetDem } from './maChanHoaDon'
import { TRANG_THAI_TINH } from './tinhLaiTongMuaKhach'

const MOT_NGAY = 86_400_000
/** Mỗi LẦN xuất là một dòng EInvoice riêng (SENT hoặc ERROR) — phiếu đã có một tờ ở các trạng thái này thì lần lỗi trước đó hết là việc */
export const HD_DA_PHAT_HANH = ['SENT', 'SIGNED', 'REPLACED']
/** Lỗi xuất hoá đơn cũ hơn ngần này ngày không còn soi (phiếu đã qua kỳ kê khai, xử lý ở trang HĐĐT) */
export const NGAY_SOI_LOI_HD = 30
export const TRAN_LOI_HD = 2000
/** Cửa sổ hàng đợi khi cửa hàng chưa có mốc bật tự xuất — đúng mặc định của trang HĐĐT › Hàng đợi (GET /einvoice/queue) */
export const NGAY_HANG_DOI_MAC_DINH = 30

/**
 * Bảng có trong schema cửa hàng chưa — dò to_regclass, không chạm vào bảng. CHỈ trả false khi chắc chắn chưa có; kết quả
 * lạ ⇒ true (cứ đọc: hỏng thì thành «không đọc được», không bị hiểu nhầm là "chưa dùng"). Câu dò hỏng thì NÉM.
 */
export async function coBangCuaHang(prisma: any, ten: 'EInvoice' | 'EInvoiceConfig'): Promise<boolean> {
    const r: any[] = await prisma.$queryRawUnsafe(`SELECT to_regclass('"${ten}"') IS NOT NULL AS co`)
    return r?.[0]?.co !== false
}

/** Cấu hình HĐĐT của cửa hàng: null = CHƯA cấu hình (chưa có bảng / bảng rỗng). Đọc hỏng ⇒ NÉM — không coi là "chưa cấu hình". */
export async function docCauHinhHoaDon(prisma: any): Promise<any | null> {
    if (!(await coBangCuaHang(prisma, 'EInvoiceConfig'))) return null
    return (await getActiveConfig(prisma, { nemLoi: true })) ?? null
}

export interface HangDoiHoaDon {
    /** phiếu đã giao chưa có hoá đơn trong cửa sổ — đúng `totals.n` của trang HĐĐT › Hàng đợi */
    n: number
    /** tổng tiền các phiếu đó */
    soTien: number
    /** trong đó: phiếu đang có trả hàng / hoàn tiền — hàng đợi vẫn hiện nhưng KHÔNG tự xuất */
    coTraHang: number
    /** đầu cửa sổ: mốc bật tự xuất, không có mốc thì 30 ngày trước */
    tu: Date
    /** lượt tự xuất 20:30 có xuất phiếu giao từ mốc không — cùng luật với cron (lib/maChanHoaDon mocQuetDem) */
    tuXuatBat: boolean
}

/** Đầu cửa sổ hàng đợi — y như GET /einvoice/queue khi không chọn tháng: từ mốc bật tự xuất, không có mốc thì 30 ngày gần nhất. */
function dauCuaSoHangDoi(cauHinh: any, bayGio: Date): Date {
    const moc = parseConfigExtra(cauHinh).autoIssueSince
    return moc ? new Date(moc) : new Date(bayGio.getTime() - NGAY_HANG_DOI_MAC_DINH * MOT_NGAY)
}

async function demTheoCauHinh(prisma: any, cauHinh: any, bayGio: Date): Promise<HangDoiHoaDon> {
    const tu = dauCuaSoHangDoi(cauHinh, bayGio)
    const tk: any = await invoiceQueueStats(prisma, tu, bayGio)
    const n = Number(tk?.totals?.n)
    if (!Number.isFinite(n)) throw new Error('hàng đợi không trả số')
    const { autoFrom } = mocQuetDem(parseConfigExtra(cauHinh), bayGio)
    return {
        n,
        soTien: Number(tk.totals.amount) || 0,
        coTraHang: Number(tk.totals.returns) || 0,
        tu,
        tuXuatBat: !!autoFrom && !Number.isNaN(autoFrom.getTime()),
    }
}

/** Hàng đợi HĐĐT của cửa hàng: null = chưa cấu hình nhà cung cấp (không có hàng đợi — không phải 0, không phải lỗi). Đọc hỏng ⇒ NÉM. */
export async function demHangDoiHoaDon(prisma: any, bayGio: Date = new Date()): Promise<HangDoiHoaDon | null> {
    const cauHinh = await docCauHinhHoaDon(prisma)
    if (!cauHinh) return null
    return demTheoCauHinh(prisma, cauHinh, bayGio)
}

/**
 * Phép đếm hàng đợi để bơm vào lib/soDoQuyTrinh (`hangDoiHoaDon`). undefined = chưa cấu hình ⇒ sơ đồ không vẽ khâu «Chờ xuất».
 * Đọc cấu hình hỏng ⇒ trả về phép đếm NÉM lỗi, để khâu thành xám «không đọc được» thay vì lặng lẽ biến mất.
 * Dùng chung cho GET /dashboard/so-do-quy-trinh và bộ đo /admin/do-so-do-quy-trinh.
 */
export async function phepDemHangDoiHoaDon(prisma: any): Promise<(() => Promise<number>) | undefined> {
    let cauHinh: any
    try {
        cauHinh = await docCauHinhHoaDon(prisma)
    } catch (e) {
        return () => Promise.reject(e)
    }
    if (!cauHinh) return undefined
    return async () => (await demTheoCauHinh(prisma, cauHinh, new Date())).n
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
