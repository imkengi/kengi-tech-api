/* ═══════════════════════════════════════════════════════════════════════════════
 *  CHỨNG TỪ ĐI KÈM PHIẾU BÁN — 01/01/2027, CHỈ ĐỌC
 *
 *  Chủ shop: «ví dụ 1 phiếu bán hàng đã có chứng từ đi kèm chưa». Vận đơn, tiền về, thẻ kho, bút toán, đề nghị bên MISA đều có trong máy nhưng mỗi thứ
 *  một bảng, còn phiếu bán chỉ hiện hoá đơn, và phiếu chưa có hoá đơn thì không nói gì. Gom lại ở đây, cùng lối với lib/chungTuPhieuTra: phần nào đọc
 *  hỏng thì phần đó là null và có tên trong `khongDocDuoc`, không bao giờ hiện thành «chưa có».
 *
 *  Số hoá đơn đã nằm ở GET /transactions/:id (hoaDonDienTu) nên ở đây chỉ trả lời vì sao CHƯA có (`chuaHoaDon`).
 * ═══════════════════════════════════════════════════════════════════════════════ */
import { maPhieuTraCua, viSaoChuaHoaDon } from '../routes/einvoice'
import { khoaThuNoHoaDon } from './autoJournal'
import { CHON_BUT_TOAN, CHON_THE, docTungPhan, gonButToan, gonThe, soGoTay, THU_TU_SO } from './chungTuPhieuTra'
import { laChungTuMisa } from './cuaHangGuong'
import { phuongThucPhieuThu, phuongThucThanhToan, type PhuongThuc } from './dongTien'
import { TIEN_TO_BUT_TOAN_PHIEU } from './donHoanTienSan'
import { coBangHoaDon, HIEU_LUC } from './hangTraVaHoaDon'
import { phiDaQuyetToan } from './kiemLaiDonSan'
import type { NguonPhieu } from './nguonPhieu'
import { docNgayThuPhieuRiengKV } from './phieuThuKiotViet'
import { tachTienSanGiu } from './soHoKinhDoanh'
import { daHoanChoKhach } from './traHangPhieu'

/** Bảng thêm về sau: cửa hàng chưa chạy /admin/migrate thì chưa có, và chưa có thì không phải là đọc hỏng. */
const coBang = async (prisma: any, ten: 'MisaPushItem' | 'PhiSanDon'): Promise<boolean> =>
    !!(await prisma.$queryRawUnsafe(`SELECT to_regclass('"${ten}"') IS NOT NULL AS co`))?.[0]?.co

/* ───────────────────────────── 1. TIỀN ───────────────────────────── */

/** Một lần tiền vào. `so` = số phiếu thu hoặc mã giao dịch nếu có; `traSau` = khách trả sau, `luc` là giờ trả thật. */
export interface LanThu { so: string | null; tien: number; cach: PhuongThuc; luc: Date; traSau: boolean }

/** Cùng luật với Dòng Tiền (lib/dongTien): mỗi khoản đúng ngày thu thật, không suy ra «đã thu» từ trạng thái phiếu. Đọc hỏng thì NÉM. */
async function cacLanThu(prisma: any, t: any): Promise<LanThu[]> {
    const ngayBan: Date = t.transactionDate ?? t.createdAt
    if (!t.payments.length && laChungTuMisa(t.receiptNumber)) {
        // Sổ gương MISA: tiền nằm ở phiếu thu mang số chứng từ bán
        const phieu: any[] = await prisma.cashReceipt.findMany({
            where: { reference: t.receiptNumber, status: { not: 'cancelled' } }, select: { amount: true, date: true, receivedVia: true }, orderBy: { date: 'asc' },
        })
        return phieu.map(p => ({ so: null, tien: p.amount, cach: phuongThucPhieuThu(p.receivedVia), luc: p.date, traSau: false }))
    }
    if (!t.payments.length) {
        const tien = Math.min(Math.max(0, Number(t.total) || 0), Math.max(0, (Number(t.amountReceived) || 0) - (Number(t.change) || 0)))
        return tien > 0 ? [{ so: null, tien, cach: 'khac', luc: ngayBan, traSau: false }] : []
    }
    const thu: any[] = t.payments.filter((p: any) => p.type !== 'credit' && Number(p.amount) > 0)
    const ngayKV = await docNgayThuPhieuRiengKV(prisma, thu.map(p => p.reference))
    const traNo: any[] = thu.length ? await prisma.journalEntry.findMany({
        where: { reference: { in: thu.map(p => khoaThuNoHoaDon(t.receiptNumber, p.id)) } }, select: { reference: true, createdAt: true },
    }) : []
    return thu.map(p => {
        const sau: Date | undefined = ngayKV.get(String(p.reference || '').trim()) ?? traNo.find(b => b.reference === khoaThuNoHoaDon(t.receiptNumber, p.id))?.createdAt
        return { so: p.reference || null, tien: Number(p.amount), cach: phuongThucThanhToan(p.type), luc: sau ?? ngayBan, traSau: !!sau }
    }).sort((a, b) => +new Date(a.luc) - +new Date(b.luc))
}

/** Thực nhận dương thì tổng phiếu = thucNhan + phi + giamGia − sanBu (cùng phép tách với sổ S2c). `coHoan`: trong `giamGia` có cả tiền hoàn khách. */
export interface TienSan { thucNhan: number; phi: number; giamGia: number; sanBu: number; coHoan: boolean }

/**
 * Tiền sàn trả cho đơn. Đơn đã dọn thì số nằm ở PhiSanDon, ở đó thực nhận 0 nghĩa là đã hỏi mà sàn chưa có số.
 *
 * ⚠ CÓ SỐ CHƯA PHẢI LÀ ĐÃ TRẢ. Shopee tính sẵn phí và tiền thực nhận từ lúc đơn chờ lấy hàng, đơn hoàn tất mới trả (`daTra`); TikTok, Lazada chỉ ra số khi đã vào sao kê.
 * Đơn huỷ giữa chừng thì số tính sẵn còn nằm lại ⇒ phiếu đã huỷ mà số vẫn dương là số trước khi huỷ hoặc hoàn tiền, không nói ra như tiền về.
 */
async function tienSan(prisma: any, t: any, maDon: string, don: any): Promise<{ daTra: boolean; so: TienSan | null }> {
    const f = don ? (phiDaQuyetToan(don) ? don : null)
        : await coBang(prisma, 'PhiSanDon') ? (await prisma.$queryRawUnsafe(`SELECT "platformFee", "netRevenue" FROM "PhiSanDon" WHERE "orderNumber" = $1 AND "netRevenue" <> 0`, maDon))[0] : null
    const thucNhan = Number(f?.netRevenue) || 0, phi = Number(f?.platformFee) || 0
    if (!f || thucNhan > 0 && (t.status === 'voided' || /^cancelled$/i.test(don?.status))) return { daTra: false, so: null }
    const tach = tachTienSanGiu(t.total, { phi, nhan: thucNhan }), giamGia = Math.round(tach.giam)
    const coHoan = giamGia > 0 && (await prisma.returnOrder.findMany({
        where: { code: { in: await maPhieuTraCua(prisma, t.id) } }, select: { code: true, status: true, refundAmount: true },
    })).some((r: any) => daHoanChoKhach(r) && r.refundAmount > 0)
    return { daTra: !(don?.platform === 'shopee' && !/^completed$/i.test(don.status)), so: { thucNhan, phi, giamGia, sanBu: Math.round(tach.bu), coHoan } }
}

/* ───────────────────────────── 2. MỌI CHỨNG TỪ CỦA MỘT PHIẾU BÁN ───────────────────────────── */

const CHON_DON = {
    platform: true, status: true, trackingNumber: true, shippingCarrier: true, shippedAt: true, deliveredAt: true, total: true, platformFee: true, platformFeeRate: true, netRevenue: true,
}

/**
 * `t` = phiếu bán kèm `payments`. `quyen.butToan`: được xem sổ kế toán, gồm cả đề nghị bên MISA; `quyen.donSan`: được xem đơn sàn, tức được thấy phí và tiền thực nhận.
 */
export async function chungTuPhieuBan(prisma: any, t: any, nguon: NguonPhieu, quyen: { butToan: boolean; donSan: boolean }) {
    const so: string = t.receiptNumber, { doc, khongDocDuoc } = docTungPhan(so, 'chung-tu-phieu-ban')
    const maDon = so.startsWith('ONLINE-') ? so.slice(7) : null

    const don = maDon ? await doc('donSan', () => prisma.onlineOrder.findUnique({ where: { orderNumber: maDon }, select: CHON_DON })) as any : null
    const coDon = async () => { if (khongDocDuoc.includes('donSan')) throw new Error('chưa đọc được đơn sàn của phiếu') }

    const chuaHoaDon = await doc('hoaDon', async () => {
        if (soGoTay(t) || await coBangHoaDon(prisma) && await prisma.eInvoice.findFirst({
            where: { transactionId: t.id, status: { in: HIEU_LUC }, replacedByInvoiceId: null }, select: { id: true },
        })) return null
        await coDon()
        return viSaoChuaHoaDon(prisma, t, don)
    })
    const tien = await doc('tien', async () => {
        if (!maDon) return { loai: 'quay' as const, lan: await cacLanThu(prisma, t), daQuyetToan: null, quyetToan: null }
        // S-Retail mua lại hàng của đơn MII, trả theo kỳ đối soát: không có phí sàn, không có tiền sàn giữ
        if (nguon === 'mii') return { loai: 'mii' as const, lan: [], daQuyetToan: null, quyetToan: null }
        await coDon()
        const ts = await tienSan(prisma, t, maDon, don)
        return { loai: 'san' as const, lan: [], daQuyetToan: ts.daTra, quyetToan: quyen.donSan ? ts.so : null }
    })
    const theKho = await doc('theKho', async () => (await prisma.inventoryTransaction.findMany({
        where: { referenceId: so }, select: CHON_THE, orderBy: { createdAt: 'asc' },
    })).map(gonThe))
    const butToan = quyen.butToan ? await doc('butToan', async () => {
        const dau = ['', 'VOID-', 'REV-']
        return (await prisma.journalEntry.findMany({
            // Dấu '-' sau số phiếu: tiền thu của HD12 không được lẫn tiền thu của HD123
            where: { OR: [{ reference: { in: dau.flatMap(d => TIEN_TO_BUT_TOAN_PHIEU.map(x => d + x + so)) } }, ...dau.map(d => ({ reference: { startsWith: `${d}COLLECT-${so}-` } }))] },
            select: CHON_BUT_TOAN, orderBy: THU_TU_SO,
        })).map(gonButToan)
    }) : null
    const misa = quyen.butToan ? await doc('misa', async () => {
        const m = await coBang(prisma, 'MisaPushItem') ? await prisma.misaPushItem.findUnique({
            where: { loai_localId: { loai: 'banhang', localId: t.id } }, select: { trangThai: true, loi: true, guiLuc: true, refNo: true },
        }) : null
        return m && { trangThai: m.trangThai as string, so: (m.refNo ?? so) as string, luc: m.guiLuc as Date, loi: m.loi ? String(m.loi).slice(0, 200) : null }
    }) : null
    const giaoHang = await doc('giaoHang', async () => (await prisma.shippingOrder.findMany({
        where: { transactionId: t.id }, orderBy: { createdAt: 'asc' },
        select: { id: true, code: true, status: true, driverName: true, carrier: true, trackingNumber: true, cod: true, deliveredDate: true },
    })).map((g: any) => ({ id: g.id, so: g.code, trangThai: g.status, nguoiGiao: g.driverName || null, vanDon: g.trackingNumber || null, thuHo: Number(g.cod) || 0, giaoLuc: g.deliveredDate })))
    const suaChua = await doc('suaChua', async () => (await prisma.repair.findMany({
        where: { OR: [{ transactionId: t.id }, { soldReceiptNumber: so }] }, select: { id: true, code: true, status: true }, orderBy: { createdAt: 'asc' },
    })).map((s: any) => ({ id: s.id, so: s.code, trangThai: s.status })))

    return {
        /** `con` false = đơn đã dọn khỏi danh sách đơn sàn (xong quá lâu), vận đơn không còn trong máy */
        donSan: maDon && !khongDocDuoc.includes('donSan') ? {
            ma: maDon, con: !!don, trangThai: don?.status ?? null, vanDon: don?.trackingNumber || null, hangVanChuyen: don?.shippingCarrier || null, giaoDvvc: don?.shippedAt ?? null, giaoKhach: don?.deliveredAt ?? null,
        } : null,
        chuaHoaDon, tien, theKho, butToan, misa, giaoHang, suaChua, xemButToan: quyen.butToan, khongDocDuoc,
    }
}
