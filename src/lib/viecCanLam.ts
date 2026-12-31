// ─────────────────────────────────────────────────────────────────────────────
//  VIỆC CẦN XỬ LÝ NGAY — bộ tổng hợp dùng chung
//
//  Một nguồn duy nhất cho: bảng "Việc cần xử lý" ở trang Tổng Quan (web),
//  và tool MCP `viec_can_lam` (AI agent). Sửa luật ở ĐÂY thì cả hai cùng đổi —
//  hai bản chép tay sẽ lệch nhau ngay lần sửa đầu tiên.
//
//  Luật chung cho mỗi việc:
//    • Chỉ đưa vào khi CÓ HÀNH ĐỘNG CỤ THỂ để làm. "Doanh thu giảm" không phải
//      việc cần xử lý — "5 phiếu nhập quá hạn trả tiền" mới là.
//    • Đọc hỏng thì BỎ QUA việc đó, KHÔNG trả 0. Cột chưa migrate ở store cũ mà
//      báo "0 việc" là trấn an sai (memory: khong-buoc-toi-oan).
//    • Chạy TUẦN TỰ: pool prod mỗi store chỉ 1 kết nối, Promise.all chỉ xếp
//      hàng chứ không nhanh hơn, mà lỗi thì khó lần.
// ─────────────────────────────────────────────────────────────────────────────

import { phanLoaiVuTra, kienHoanTuDonHuy, kienChuaNhan, hangHuTuDonHuy, chiTietHangHoanChuaNhan, type DongViec, type KienHoan } from './viecVuTra'
import { tenVideoHoanTu } from '../routes/driveVideos'
import { TRANG_THAI_TINH } from './tinhLaiTongMuaKhach'
import {
    demHangDoiHoaDon, demPhieuXuatHoaDonLoi, coBangCuaHang, phieuChoXuatHoaDon, lyDoXuatHoaDonLoi, NGAY_SOI_LOI_HD, TRAN_LOI_HD,
    type PhieuChoXuat, type PhieuLoiHoaDon, type LyDoLoiHoaDon,
} from './demHoaDonDienTu'
import { ngayVN } from './vnTime'
import { docPhieuTraChoHoaDon } from './traHangNcc'

export type MucDo = 'khan' | 'canhBao' | 'nhac'

export interface ViecCanLam {
    /** khoá ổn định để FE nhớ trạng thái ẩn/hiện */
    ma: string
    nhom: 'kho' | 'tien' | 'don' | 'online' | 'thue' | 'soSach' | 'dichVu'
    mucDo: MucDo
    tieuDe: string
    /** câu mô tả ngắn: nói RÕ con số và vì sao phải làm */
    chiTiet: string
    soLuong: number
    soTien?: number
    /** đường dẫn trang xử lý trên web */
    duongDan: string
    /** nhãn nút hành động */
    nhanNut: string
    /** VÍ DỤ CỤ THỂ (≤ 20, cũ nhất trước): từng phiếu / đơn, bấm vào mở đúng chỗ.
     *  Chủ shop 09/10/2026 muốn THẤY đơn nào, không chỉ con số. */
    danhSach?: { ma: string; moTa: string; duongDan?: string; nut?: DongViec['nut'] }[]
}

export interface KetQuaViecCanLam {
    items: ViecCanLam[]
    tongViec: number
    tongKhan: number
    /** những mục KHÔNG đọc được (cột thiếu / bảng chưa có) — nói thẳng thay vì im lặng */
    khongDocDuoc: string[]
    tinhLuc: string
}

const dauNgay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate())
/** JournalEntry.date là CHUỖI 'YYYY-MM-DD', không phải Date — so sánh phải cùng kiểu */
const chuoiNgay = (d: Date) => d.toISOString().slice(0, 10)

/** Chạy một phép đo; hỏng thì ghi vào danh sách "không đọc được" và trả null. */
async function doAn(ten: string, fn: () => Promise<any>, hong: string[]): Promise<any> {
    try {
        return await fn()
    } catch {
        hong.push(ten)
        return null
    }
}

/* ─── Ví dụ cụ thể của hai việc hoá đơn điện tử (09/12/2026) ───────────────────────────────────────────────────────
 * Bấm dòng mở ĐÚNG phiếu ở trang Giao dịch: `?id=` mở thẳng theo mã, không phụ thuộc bộ lọc ngày đang chọn ở trang đó.
 * Ngày in ra là NGÀY VIỆT NAM (lib/vnTime) — máy chủ chạy giờ nào cũng ra một chữ. */
const VD_HOA_DON = 20
const RUT_LY_DO_HD = 160
const TEN_SAN_HD: Record<string, string> = { shopee: 'Shopee', tiktok: 'TikTok', lazada: 'Lazada', mii: 'Shopee MII' }
const lienPhieuBan = (id: string) => `/dashboard-transactions?id=${encodeURIComponent(id)}`
const tienHD = (v: number) => `${Math.round(v || 0).toLocaleString('vi-VN')}đ`
/** dd/mm/yyyy (coNam=false ⇒ dd/mm); mốc hỏng ⇒ null — thiếu ngày thì bỏ, không in "Invalid Date" */
function ngayHD(d: Date | null | undefined, coNam = true): string | null {
    if (!d || !Number.isFinite(d.getTime())) return null
    const [y, m, n] = ngayVN(d).split('-')
    return coNam ? `${n}/${m}/${y}` : `${n}/${m}`
}

function dongChoXuatHoaDon(p: PhieuChoXuat) {
    const giao = ngayHD(p.giaoLuc)
    return {
        ma: p.receiptNumber,
        moTa: [
            giao ? `giao ${giao}` : null,
            p.total === null ? 'chưa biết khách trả bao nhiêu' : tienHD(p.total),
            TEN_SAN_HD[p.platform.toLowerCase()] || p.platform || null,
            p.coTraHang ? 'đang trả hàng — không tự xuất' : null,
            p.coThongTinNguoiMua ? 'khách đã gửi thông tin xuất HĐ' : null,
        ].filter(Boolean).join(' · '),
        duongDan: lienPhieuBan(p.id),
    }
}

/** `l` undefined + docDuoc=false ⇒ câu đọc lý do hỏng (đã ghi «không đọc được»): vẫn liệt kê phiếu, nói thẳng là chưa có lý do */
function dongXuatHoaDonLoi(p: PhieuLoiHoaDon, l: LyDoLoiHoaDon | undefined, docDuoc: boolean) {
    const lyDo = !docDuoc ? 'chưa đọc được lý do lỗi'
        : !l ? 'không rõ lý do'
            : !l.lyDo ? 'nhà cung cấp không ghi lý do'
                : l.lyDo.length > RUT_LY_DO_HD ? `${l.lyDo.slice(0, RUT_LY_DO_HD - 1).trimEnd()}…` : l.lyDo
    const ban = ngayHD(p.ngayBan)
    return {
        ma: p.receiptNumber,
        moTa: [
            lyDo,
            l ? `lỗi ${l.soLan} lần, lần cuối ${ngayHD(l.lanCuoi, false) ?? '?'}` : null,
            ban ? `bán ${ban}` : null,
            tienHD(p.total),
        ].filter(Boolean).join(' · '),
        duongDan: lienPhieuBan(p.id),
    }
}

export async function tinhViecCanLam(prisma: any, opts?: { branchFilter?: any }): Promise<KetQuaViecCanLam> {
    const items: ViecCanLam[] = []
    const hong: string[] = []
    const bo = opts?.branchFilter ?? {}
    const homNay = dauNgay(new Date())

    // ─── 1. Hết hàng (chặn bán) ──────────────────────────────────────────────
    const hetHang = await doAn('Hàng hết', () => prisma.product.count({
        where: { stock: { lte: 0 }, productType: { not: 'service' } },
    }), hong)
    if (hetHang && hetHang > 0) {
        items.push({
            ma: 'het-hang', nhom: 'kho', mucDo: 'khan',
            tieuDe: `${hetHang} mã đã hết hàng`,
            chiTiet: 'Khách hỏi là không bán được, và đơn sàn đang treo cũng không giao được. Đặt hàng hoặc tạm ẩn khỏi gian hàng.',
            soLuong: hetHang, duongDan: '/dashboard-products?stock=out_of_stock', nhanNut: 'Xem hàng hết',
        })
    }

    // ─── 2. Sắp hết hàng (0 < tồn ≤ tồn tối thiểu) ───────────────────────────
    const sapHet = await doAn('Hàng sắp hết', async () => {
        const ds = await prisma.product.findMany({
            where: { stock: { gt: 0 }, productType: { not: 'service' } },
            select: { stock: true, minStock: true },
            take: 5000,
        })
        return ds.filter((p: any) => p.stock <= (p.minStock ?? 0)).length
    }, hong)
    if (sapHet && sapHet > 0) {
        items.push({
            ma: 'sap-het-hang', nhom: 'kho', mucDo: 'canhBao',
            tieuDe: `${sapHet} mã sắp hết hàng`,
            chiTiet: 'Tồn đã chạm mức tối thiểu — đặt hàng bây giờ thì kịp, để hết rồi mới đặt là mất doanh thu những ngày chờ về.',
            soLuong: sapHet, duongDan: '/dashboard-products?stock=low_stock', nhanNut: 'Lên đơn đặt hàng',
        })
    }

    // ─── 3. Tồn kho ÂM (dữ liệu sai, không phải chuyện bán hàng) ─────────────
    const tonAm = await doAn('Tồn kho âm', () => prisma.product.count({ where: { stock: { lt: 0 } } }), hong)
    if (tonAm && tonAm > 0) {
        items.push({
            ma: 'ton-am', nhom: 'kho', mucDo: 'khan',
            tieuDe: `${tonAm} mã đang âm kho`,
            chiTiet: 'Tồn âm nghĩa là đã bán nhiều hơn số đã nhập — hoặc thiếu phiếu nhập, hoặc bán nhầm mã. Giá vốn và lãi của những mã này đang sai.',
            soLuong: tonAm, duongDan: '/dashboard-inventory?filter=negative', nhanNut: 'Truy nguyên',
        })
    }

    // ─── 4. Nợ nhà cung cấp tới hạn / quá hạn ────────────────────────────────
    const denHan = await doAn('Hạn trả NCC', async () => {
        const moc = new Date(homNay.getFullYear(), homNay.getMonth(), homNay.getDate() + 4) // hết ngày hôm nay+3
        const ds = await prisma.importReceipt.findMany({
            where: {
                dueDate: { not: null, lt: moc },
                paymentStatus: { not: 'paid' },
                status: { notIn: ['cancelled', 'draft', 'returned'] },
                ...bo,
            },
            select: { totalCost: true, paidAmount: true, dueDate: true },
            take: 2000,
        })
        const quaHan = ds.filter((r: any) => r.dueDate && new Date(r.dueDate) < homNay).length
        const conNo = ds.reduce((s: number, r: any) => s + Math.max(0, (r.totalCost || 0) - (r.paidAmount || 0)), 0)
        return { tong: ds.length, quaHan, conNo }
    }, hong)
    if (denHan && denHan.tong > 0) {
        items.push({
            ma: 'han-tra-ncc', nhom: 'tien', mucDo: denHan.quaHan > 0 ? 'khan' : 'canhBao',
            tieuDe: denHan.quaHan > 0
                ? `${denHan.quaHan} phiếu nhập QUÁ HẠN trả tiền`
                : `${denHan.tong} phiếu nhập tới hạn trả trong 3 ngày`,
            chiTiet: `Còn nợ ${(denHan.conNo || 0).toLocaleString('vi-VN')}đ. Trả trễ là mất chiết khấu và mất cửa lấy hàng gối đầu lần sau.`,
            soLuong: denHan.quaHan > 0 ? denHan.quaHan : denHan.tong,
            soTien: denHan.conNo,
            duongDan: '/dashboard-payment-due', nhanNut: 'Xem hạn thanh toán',
        })
    }

    // ─── 5. Khách còn nợ ─────────────────────────────────────────────────────
    const khachNo = await doAn('Công nợ khách', async () => {
        const ds = await prisma.customer.findMany({
            where: { debt: { gt: 0 } },
            select: { debt: true },
            take: 5000,
        })
        return { so: ds.length, tong: ds.reduce((s: number, c: any) => s + (c.debt || 0), 0) }
    }, hong)
    if (khachNo && khachNo.so > 0) {
        items.push({
            ma: 'khach-no', nhom: 'tien', mucDo: 'canhBao',
            tieuDe: `${khachNo.so} khách đang nợ`,
            chiTiet: `Tổng ${(khachNo.tong || 0).toLocaleString('vi-VN')}đ chưa thu. Tiền nằm ở khách là tiền không quay được vòng hàng.`,
            soLuong: khachNo.so, soTien: khachNo.tong,
            duongDan: '/dashboard-debt', nhanNut: 'Xem công nợ',
        })
    }

    // ─── 6. Đơn sàn chờ xử lý ────────────────────────────────────────────────
    const donSan = await doAn('Đơn sàn chờ xử lý', () => prisma.onlineOrder.count({
        where: {
            status: {
                in: [
                    'pending', 'confirmed', 'UNPAID', 'READY_TO_SHIP', 'AWAITING_SHIPMENT',
                    'PROCESSED', 'AWAITING_COLLECTION', 'processing',
                ],
            },
        },
    }), hong)
    if (donSan && donSan > 0) {
        items.push({
            ma: 'don-san-cho', nhom: 'online', mucDo: 'khan',
            tieuDe: `${donSan} đơn sàn chờ xử lý`,
            chiTiet: 'Sàn tính giờ xác nhận — chậm là bị phạt tỉ lệ giao trễ và tụt hiển thị gian hàng.',
            soLuong: donSan, duongDan: '/dashboard-online-orders', nhanNut: 'Xử lý đơn',
        })
    }

    // ─── 6b. Vụ trả hàng sàn: chưa khiếu nại / khiếu nại thua ────────────────
    // Đọc ghi chú phiếu như returnSync ghi (lib/viecVuTra). 90 ngày là đủ: vụ cũ hơn
    // đã đóng trên sàn, có khiếu nại cũng không còn cửa.
    const MOT_NGAY = 86_400_000
    const vuTra = await doAn('Vụ trả hàng sàn', async () => {
        const ds = await prisma.returnOrder.findMany({
            where: {
                OR: [{ code: { startsWith: 'RTN-SH-' } }, { code: { startsWith: 'RTN-TT-' } }],
                createdAt: { gte: new Date(Date.now() - 90 * MOT_NGAY) },
            },
            select: { code: true, status: true, notes: true, reason: true, totalRefund: true, createdAt: true, updatedAt: true },
            orderBy: { createdAt: 'desc' },
            take: 2000,
        })
        return phanLoaiVuTra(ds)
    }, hong)
    const vd = (ds: DongViec[]) => ds.slice(0, 20).map(d => ({ ma: d.ma, moTa: d.moTa, duongDan: d.duongDan, ...(d.nut ? { nut: d.nut } : {}) }))

    // ─── 6a'. Hàng hoàn về KHÔNG nguyên vẹn — chờ khiếu nại thắng mới vào kho hư hỏng ──────
    // Chủ shop 09/10/2026: "phải chờ khiếu nại thành công với Shopee hoặc tiktok mới trả vào kho
    // hàng hư hỏng, không thì … đưa vào việc cần làm để khiếu nại tiếp". Thắng thì returnSync /
    // trạm quay tự chuyển (lib/hangHoanHu.ts); ở đây là các vụ còn treo. Đơn giao thất bại không có
    // phiếu trả nên đọc ghi chú nội bộ của đơn.
    const huDon = await doAn('Hàng hoàn hư (giao thất bại)', async () => {
        const ds = await prisma.onlineOrder.findMany({
            where: { internalNote: { contains: '[Nhận hàng hoàn]' }, updatedAt: { gte: new Date(Date.now() - 90 * MOT_NGAY) } },
            select: { orderNumber: true, platform: true, trackingNumber: true, shippedAt: true, total: true, internalNote: true },
            take: 500,
        })
        return hangHuTuDonHuy(ds)
    }, hong)
    // ⏰ TikTok: 24 giờ xác nhận đủ bằng chứng — gấp nhất trong nhóm, đứng đầu (chủ shop 09/10/2026)
    if (vuTra && vuTra.choXacNhanBangChung.length > 0) {
        const ds: (DongViec & { soTien: number })[] = vuTra.choXacNhanBangChung
        items.push({
            ma: 'tiktok-cho-xac-nhan-bang-chung', nhom: 'online', mucDo: 'khan',
            tieuDe: `⏰ ${ds.length} vụ TikTok chờ xác nhận ĐỦ BẰNG CHỨNG (hạn 24 giờ)`,
            chiTiet: 'Sau khi khiếu nại / khách đưa vụ lên sàn, TikTok bắt xác nhận "đã đủ bằng chứng" trong 24 giờ — quá hạn là sàn xử theo bằng chứng đang có. Vào TikTok Seller Center › Trả hàng/Hoàn tiền bấm xác nhận, xong bấm "OK — đã xác nhận" ở dòng dưới để tắt nhắc mỗi giờ.',
            soLuong: ds.length, soTien: ds.reduce((s, d) => s + d.soTien, 0),
            duongDan: '/dashboard-online-orders?tab=returns', nhanNut: 'Mở tab Trả hàng',
            danhSach: vd(ds),
        })
    }
    const hangHu = [...(vuTra?.hangHuChoKhieuNai ?? []), ...(huDon ?? [])]
    if (hangHu.length > 0) {
        items.push({
            ma: 'hang-hoan-hu-cho-khieu-nai', nhom: 'online', mucDo: 'khan',
            tieuDe: `${hangHu.length} kiện hàng hoàn bị hư / tráo — chờ khiếu nại thắng`,
            chiTiet: 'Hàng trả về KHÔNG nguyên vẹn chỉ vào Kho Hư Hỏng khi khiếu nại với sàn thắng — thắng là hệ thống tự chuyển. Khiếu nại ngay kèm video mở hàng (HOAN_<mã vận đơn>); bị từ chối thì khiếu nại lại. Không khiếu nại nữa thì bấm "Đưa vào kho hư hỏng" ở dòng đó.',
            soLuong: hangHu.length, soTien: hangHu.reduce((s, d) => s + d.soTien, 0),
            duongDan: '/dashboard-online-orders?tab=returns', nhanNut: 'Mở tab Trả hàng',
            danhSach: vd(hangHu),
        })
    }
    if (vuTra && vuTra.chuaKhieuNai.length > 0) {
        const ds: (DongViec & { soTien: number })[] = vuTra.chuaKhieuNai
        items.push({
            ma: 'vu-tra-chua-khieu-nai', nhom: 'online', mucDo: 'khan',
            tieuDe: `${ds.length} vụ trả hàng chưa khiếu nại`,
            chiTiet: 'Khách đã yêu cầu trả mà shop chưa phản hồi — quá hạn là sàn tự chấp nhận cho khách. Vụ lỗi phía khách (đổi ý, đặt sai…) hoặc có video đóng hàng thì khiếu nại ngay.',
            soLuong: ds.length, soTien: ds.reduce((s, d) => s + d.soTien, 0),
            duongDan: '/dashboard-online-orders?tab=returns', nhanNut: 'Mở tab Trả hàng',
            danhSach: vd(ds),
        })
    }
    if (vuTra && vuTra.khieuNaiThua.length > 0) {
        const ds: (DongViec & { soTien: number })[] = vuTra.khieuNaiThua
        items.push({
            ma: 'khieu-nai-thua', nhom: 'online', mucDo: 'canhBao',
            tieuDe: `${ds.length} vụ khiếu nại bị từ chối — xem khiếu nại lại`,
            chiTiet: 'Sàn đã xử cho khách nhưng chưa hoàn tiền (30 ngày gần nhất). Có bằng chứng mới (video đóng hàng, ảnh hàng trả về) thì khiếu nại lại, hoặc kháng nghị trên Seller Center khi sàn còn cho.',
            soLuong: ds.length, soTien: ds.reduce((s, d) => s + d.soTien, 0),
            duongDan: '/dashboard-online-orders?tab=returns', nhanNut: 'Xem các vụ thua',
            danhSach: vd(ds),
        })
    }

    // ─── 6c. Hàng hoàn chưa nhận ─────────────────────────────────────────────
    // Kiện đang về shop: hàng khách trả (phải gửi lại, đã có mã vận đơn) + đơn huỷ SAU khi
    // ĐVVC đã lấy (giao thất bại). "Đã nhận" = có video mở hàng HOAN_<mã> trên Drive — đúng
    // quy trình quay video mở hàng của shop. Kiện chưa về có làm kho ghi dư không là TUỲ đường
    // đảo và công tắc DAO_PHIEU_HOAN_TIEN: giao thất bại thì kho đã cộng lúc huỷ đơn — chưa về
    // là kho ghi dư. Ở chế độ 'khi-hang-ve' (prod bật 02/12/2026) vụ sàn hoàn tiền chỉ huỷ phiếu,
    // trạm quay ghi hàng về nguyên vẹn mới cộng — từ 05/12/2026 gồm cả vụ hoàn lúc đơn còn trong
    // bảng (returnSync ⇒ daoDonSanDaHoanTien; trước đó cộng ngay). Lời theo từng chế độ ở
    // viecVuTra.chiTietHangHoanChuaNhan, đọc công tắc lúc gọi. Drive không đọc được thì ghi
    // "không đọc được", KHÔNG coi mọi kiện là chưa nhận.
    const hoan = await doAn('Hàng hoàn chưa nhận', async () => {
        const donHuy = await prisma.onlineOrder.findMany({
            where: {
                status: { in: ['CANCELLED', 'IN_CANCEL', 'cancelled'] },
                shippedAt: { not: null, gte: new Date(Date.now() - 60 * MOT_NGAY) },
                trackingNumber: { not: null },
            },
            select: { orderNumber: true, platform: true, trackingNumber: true, shippedAt: true, total: true, internalNote: true },
            take: 1000,
        })
        const cho: KienHoan[] = [...(vuTra?.choHoan ?? []), ...kienHoanTuDonHuy(donHuy)]
        if (!cho.length) return { chua: [] as KienHoan[] }
        const ten = await tenVideoHoanTu(prisma, new Date(Date.now() - 120 * MOT_NGAY))
        if (ten === null) throw new Error('chưa cấu hình thư mục Drive video')
        return { chua: kienChuaNhan(cho, ten) }
    }, hong)
    if (hoan && hoan.chua.length > 0) {
        const ds: KienHoan[] = hoan.chua
        const quaHan = ds.filter(k => k.dong.tuoiNgay >= 14).length
        items.push({
            ma: 'hang-hoan-chua-nhan', nhom: 'online', mucDo: quaHan > 0 ? 'canhBao' : 'nhac',
            tieuDe: quaHan > 0
                ? `${ds.length} kiện hàng hoàn chưa thấy video mở hàng — ${quaHan} kiện quá 14 ngày`
                : `${ds.length} kiện hàng hoàn đang về`,
            chiTiet: chiTietHangHoanChuaNhan(process.env.DAO_PHIEU_HOAN_TIEN),
            soLuong: ds.length, soTien: ds.reduce((s, k) => s + k.soTien, 0),
            duongDan: '/dashboard-online-orders?tab=returns', nhanNut: 'Xem hàng hoàn',
            danhSach: vd(ds.map(k => k.dong)),
        })
    }

    // ─── 7. Hoá đơn điện tử: phiếu đã giao chưa có hoá đơn / xuất lỗi chưa xuất lại ───
    /* Hai phép đếm DÙNG CHUNG với sơ đồ quy trình (lib/demHoaDonDienTu) — trang này và /workflow không thể nói khác nhau.
     * Bản trước 04/12/2026 đếm Transaction.vatStatus 'pending'/'queued'/'processing'/'error'/'failed': giá trị code chưa
     * từng ghi (chỉ none / issued) ⇒ hai việc này không bao giờ hiện, dù sơ đồ cùng lúc thấy hàng trăm phiếu chờ xuất. */
    // null = cửa hàng chưa cấu hình nhà cung cấp HĐĐT ⇒ không có hàng đợi: không phải việc, cũng không phải đọc hỏng
    // Ví dụ (≤ 20 phiếu, cũ nhất trước) đọc RIÊNG sau con số: câu danh sách hỏng thì việc vẫn hiện đủ số, chỉ thiếu ví dụ
    // và tên phép đọc vào «không đọc được» — không để một câu phụ làm mất cả việc.
    const hddChoXuat = await doAn('Hàng đợi hoá đơn điện tử', () => demHangDoiHoaDon(prisma), hong)
    if (hddChoXuat && hddChoXuat.n > 0) {
        const vdChoXuat: PhieuChoXuat[] | null = await doAn('Danh sách phiếu chờ xuất hoá đơn',
            () => phieuChoXuatHoaDon(prisma, hddChoXuat, VD_HOA_DON), hong)
        const tuNgay = ngayVN(hddChoXuat.tu).split('-').reverse().join('/')
        items.push({
            ma: 'hddt-cho-xuat', nhom: 'thue', mucDo: 'canhBao',
            tieuDe: `${hddChoXuat.n} phiếu đã giao chưa có hoá đơn điện tử`,
            chiTiet: `Khách đã nhận hàng (giao từ ${tuNgay}) mà phiếu chưa có hoá đơn. `
                + (hddChoXuat.tuXuatBat
                    ? 'Lượt tự xuất 20:30 sẽ xuất phiếu đủ chứng từ; phiếu nằm lại qua đêm thường do thiếu chứng từ đầu vào (xem «Mã đang chặn hoá đơn» ở tab Hàng đợi xuất HĐ) hoặc lỗi kết nối nhà cung cấp HĐĐT.'
                    : 'Tự xuất khi giao đang TẮT — đêm chỉ xuất phiếu khách đã yêu cầu hoá đơn, còn lại phải bấm xuất ở tab Hàng đợi xuất HĐ.')
                + (hddChoXuat.coTraHang > 0 ? ` Trong đó ${hddChoXuat.coTraHang} phiếu đang có trả hàng — không tự xuất.` : ''),
            soLuong: hddChoXuat.n, soTien: hddChoXuat.soTien,
            duongDan: '/dashboard-einvoice', nhanNut: 'Mở hàng đợi',
            ...(vdChoXuat?.length ? { danhSach: vdChoXuat.map(dongChoXuatHoaDon) } : {}),
        })
    }
    // Chưa có bảng hoá đơn = cửa hàng chưa từng dùng HĐĐT ⇒ không có lần xuất lỗi nào (dò trước: đọc thẳng bảng thiếu thì mỗi lần tải trang Prisma lại in lỗi)
    const bayGioHD = new Date()
    const hddLoi = await doAn('Hoá đơn điện tử lỗi', async () =>
        (await coBangCuaHang(prisma, 'EInvoice')) ? demPhieuXuatHoaDonLoi(prisma, bayGioHD, bo) : null, hong)
    if (hddLoi && hddLoi.so > 0) {
        // Phiếu nào thì đã có sẵn từ phép đếm; chỉ câu lỗi là đọc thêm — cho đúng những phiếu đem ra làm ví dụ
        const vdLoi: PhieuLoiHoaDon[] = hddLoi.phieu.slice(0, VD_HOA_DON)
        const lyDoLoi: Map<string, LyDoLoiHoaDon> | null = await doAn('Lý do xuất hoá đơn lỗi',
            () => lyDoXuatHoaDonLoi(prisma, vdLoi.map(p => p.id), bayGioHD, bo), hong)
        /* KHÔNG khuyên chung «bấm Thử lại» (bản 05/12/2026 có câu đó): lỗi «trùng Fkey» là hoá đơn ĐÃ phát hành bên nhà cung
         * cấp mà phần mềm chưa lấy được số — xuất lại thì hỏng tiếp; phải ghi bù (taxAudit POST /einvoice-fkey-repair, nút
         * «Ghi bù» ở bảng hoá đơn phát hành hỏng). Trang Hóa Đơn VAT bị ẩn khỏi menu với hộ kinh doanh ⇒ ghi kèm đường. */
        items.push({
            ma: 'hddt-loi', nhom: 'thue', mucDo: 'khan',
            tieuDe: `${hddLoi.so} phiếu xuất hoá đơn LỖI chưa xuất lại được`,
            chiTiet: `Có lần xuất hoá đơn lỗi trong ${NGAY_SOI_LOI_HD} ngày qua mà tới giờ phiếu vẫn chưa có hoá đơn hợp lệ — đã bán mà chưa có hoá đơn giao khách, để lâu là rơi khỏi kỳ kê khai. Lý do lỗi từng phiếu ở danh sách dưới: sửa đúng chỗ đó rồi mới xuất lại ở tab Hàng đợi xuất HĐ. Riêng lỗi «trùng Fkey» là hoá đơn THỰC RA đã phát hành — đừng xuất lại, bấm «Ghi bù» ở trang Hóa Đơn VAT (/dashboard-tax-invoices) để kéo số hoá đơn về.`
                + (hddLoi.chamTran ? ` Mới soi ${TRAN_LOI_HD.toLocaleString('vi-VN')} lần xuất lỗi gần nhất — số thật có thể nhiều hơn.` : ''),
            soLuong: hddLoi.so, duongDan: '/dashboard-einvoice', nhanNut: 'Xem lỗi',
            danhSach: vdLoi.map(p => dongXuatHoaDonLoi(p, lyDoLoi?.get(p.id), !!lyDoLoi)),
        })
    }

    // ─── 8. Sao kê ngân hàng chưa đối soát ───────────────────────────────────
    const chuaDoiSoat = await doAn('Sao kê chưa đối soát', () => prisma.bankTransaction.count({
        where: { isReconciled: false },
    }), hong)
    if (chuaDoiSoat && chuaDoiSoat > 0) {
        items.push({
            ma: 'sao-ke-chua-doi-soat', nhom: 'soSach', mucDo: 'canhBao',
            tieuDe: `${chuaDoiSoat} dòng sao kê chưa đối soát`,
            chiTiet: 'Tiền đã vào/ra tài khoản nhưng chưa gắn vào phiếu nào — sổ ngân hàng và sổ kế toán đang lệch đúng bằng những dòng này.',
            soLuong: chuaDoiSoat, duongDan: '/dashboard-ebanking', nhanNut: 'Đối soát',
        })
    }

    // ─── 9. Phiếu nhập trùng số hoá đơn (khai trùng thuế) ────────────────────
    const trungHD = await doAn('Phiếu nhập trùng số hoá đơn', async () => {
        const tu = new Date(Date.now() - 12 * 30 * 86400_000)
        const ds = await prisma.importReceipt.findMany({
            where: { createdAt: { gte: tu }, status: { not: 'cancelled' }, vatInvoiceNo: { not: null } },
            select: { vatInvoiceNo: true, supplierId: true, supplierName: true },
            take: 5000,
        })
        const chuan = (v: any) => String(v || '').replace(/\s+/g, '').toLowerCase()
        const dem = new Map<string, number>()
        for (const r of ds) {
            const so = chuan(r.vatInvoiceNo)
            const ncc = r.supplierId || chuan(r.supplierName)
            if (!so || !ncc) continue
            const k = `${ncc}|${so}`
            dem.set(k, (dem.get(k) || 0) + 1)
        }
        return [...dem.values()].filter(n => n > 1).length
    }, hong)
    if (trungHD && trungHD > 0) {
        items.push({
            ma: 'trung-so-hoa-don', nhom: 'thue', mucDo: 'khan',
            tieuDe: `${trungHD} số hoá đơn nhập bị trùng`,
            chiTiet: 'Cùng một tờ hoá đơn vào sổ hai lần: tồn kho thừa, giá vốn lệch, nợ NCC ghi thừa và thuế GTGT khấu trừ khai trùng.',
            soLuong: trungHD, duongDan: '/dashboard-import', nhanNut: 'Xem phiếu trùng',
        })
    }

    // ─── 9b. Đã trả hàng NCC mà NCC chưa gửi hoá đơn điều chỉnh ───────────────
    const choDieuChinh = await doAn('Phiếu trả hàng NCC chờ hoá đơn', () => docPhieuTraChoHoaDon(prisma, { loc: bo }), hong)
    if (choDieuChinh?.length > 0) {
        const cuNhat = (Date.now() - new Date(choDieuChinh[0].ngayTra).getTime()) / 86400_000
        items.push({
            ma: 'tra-ncc-cho-hoa-don', nhom: 'thue', mucDo: cuNhat > 15 ? 'canhBao' : 'nhac',
            tieuDe: `${choDieuChinh.length} phiếu trả hàng NCC chờ hoá đơn điều chỉnh`,
            chiTiet: 'Hàng đã trả nhưng hoá đơn mua vào vẫn ghi đủ số. Nhắc nhà cung cấp lập hoá đơn điều chỉnh giảm, nhận được thì nhập số vào phiếu trả.',
            soLuong: choDieuChinh.length, soTien: choDieuChinh.reduce((s: number, p: any) => s + p.giaTri, 0),
            duongDan: '/dashboard-import-returns?hoaDon=cho', nhanNut: 'Xem phiếu trả',
            danhSach: choDieuChinh.slice(0, 20).map((p: any) => ({
                ma: p.code, moTa: [p.supplierName, ngayHD(new Date(p.ngayTra)), tienHD(p.giaTri)].filter(Boolean).join(' · '),
                duongDan: `/dashboard-import-returns?id=${encodeURIComponent(p.id)}`,
            })),
        })
    }

    // ─── 10. Phiếu nhập còn nháp ─────────────────────────────────────────────
    const nhapNhap = await doAn('Phiếu nhập nháp', () => prisma.importReceipt.count({
        where: { status: 'draft' },
    }), hong)
    if (nhapNhap && nhapNhap > 0) {
        items.push({
            ma: 'phieu-nhap-nhap', nhom: 'kho', mucDo: 'nhac',
            tieuDe: `${nhapNhap} phiếu nhập còn nháp`,
            chiTiet: 'Phiếu nháp CHƯA cộng vào tồn kho — hàng đã về kho mà sổ vẫn báo thiếu.',
            soLuong: nhapNhap, duongDan: '/dashboard-import', nhanNut: 'Hoàn tất phiếu',
        })
    }

    // ─── 11. Phiếu sửa chữa đang mở ──────────────────────────────────────────
    const suaChua = await doAn('Phiếu sửa chữa', () => prisma.repair.count({
        where: { status: { in: ['received', 'diagnosing', 'repairing', 'waiting_part', 'processing'] } },
    }), hong)
    if (suaChua && suaChua > 0) {
        items.push({
            ma: 'sua-chua-mo', nhom: 'dichVu', mucDo: 'nhac',
            tieuDe: `${suaChua} phiếu sửa chữa đang mở`,
            chiTiet: 'Máy của khách đang giữ tại cửa hàng — khách chờ lâu không báo là mất khách và mang tiếng.',
            soLuong: suaChua, duongDan: '/dashboard-repairs', nhanNut: 'Xem phiếu',
        })
    }

    // ─── 12. Báo giá chưa chốt ───────────────────────────────────────────────
    const baoGia = await doAn('Báo giá chờ chốt', () => prisma.quotation.count({
        where: { status: { in: ['draft', 'sent', 'pending'] } },
    }), hong)
    if (baoGia && baoGia > 0) {
        items.push({
            ma: 'bao-gia-cho', nhom: 'don', mucDo: 'nhac',
            tieuDe: `${baoGia} báo giá chưa chốt`,
            chiTiet: 'Khách đã hỏi giá mà chưa quay lại — gọi lại sớm là đơn, để nguội là mất về tay chỗ khác.',
            soLuong: baoGia, duongDan: '/dashboard-quotations', nhanNut: 'Theo dõi báo giá',
        })
    }

    // ─── 13. Đơn đã bán mà CHƯA vào sổ kế toán ───────────────────────────────
    /* Bút toán bán hàng nằm cùng $transaction với đơn, và trước 03/09/2026 lỗi ghi
     * sổ bị `catch (_) { }` nuốt sạch: đơn lưu thành công, sổ thiếu, không log,
     * không cảnh báo. Nay lỗi đã được ghi log, nhưng log thì chủ shop không đọc —
     * nên soi thẳng ra đây. Đây là bộ soát HẬU KIỂM: dù bút toán mất vì lý do gì
     * (lỗi ghi, mất kết nối, đơn tạo trước khi có tính năng) thì vẫn lộ ra. */
    const chuaVaoSo = await doAn('Đơn chưa vào sổ kế toán', async () => {
        const cai = await prisma.storeSettings.findFirst({
            select: { autoCreateJournalEntries: true, businessType: true },
        })

        // Cửa hàng TẮT ghi sổ tự động thì không có gì để soát — im lặng là đúng
        if (cai?.autoCreateJournalEntries === false) return null

        /* HỘ KINH DOANH KHÔNG BẮT BUỘC SỔ KÉP (Điều 3 TT 88/2021) — họ cần Sổ Doanh
         * Thu, không phải bút toán Nợ/Có. Bản đầu của mục này quên đọc loại hình nên
         * xếp 3.000 việc mức "gấp" cho KENGISTORE về một nghĩa vụ họ KHÔNG có. Doạ
         * người ta bằng nghĩa vụ không tồn tại cũng sai y như bỏ sót việc thật.
         * (taxAudit.ts đã phân biệt từ trước — mục này giờ theo cùng quy ước.) */
        const loaiHinh = String(cai?.businessType || 'company')
        if (loaiHinh === 'household' || loaiHinh === 'individual') return null

        const tu = new Date(homNay.getTime() - 30 * 86400_000)
        const TRAN = 3000
        const dsDon = await prisma.transaction.findMany({
            // phiếu đã bán (ghi nợ 'partial' VẪN là bán) — nhập hằng chung, đừng chép tập trạng thái (check:hangtrung)
            where: { status: { in: [...TRANG_THAI_TINH] }, createdAt: { gte: tu }, ...bo },
            select: { receiptNumber: true },
            take: TRAN,
        })
        if (dsDon.length === 0) return null

        const soDaGhi = await prisma.journalEntry.findMany({
            where: { referenceType: 'sale', reference: { startsWith: 'SALE-' }, date: { gte: chuoiNgay(tu) } },
            select: { reference: true },
            take: 20000,
        })
        const daGhi = new Set(soDaGhi.map((e: any) => String(e.reference)))
        const thieu = dsDon.filter((t: any) => t.receiptNumber && !daGhi.has(`SALE-${t.receiptNumber}`))
        if (thieu.length === 0) return null
        // Chạm trần thì NÓI RÕ là đếm chưa hết, đừng để con số cắt ngầm thành kết luận
        return { so: thieu.length, chamTran: dsDon.length >= TRAN }
    }, hong)
    if (chuaVaoSo && chuaVaoSo.so > 0) {
        items.push({
            ma: 'don-chua-vao-so', nhom: 'soSach', mucDo: 'khan',
            tieuDe: `${chuaVaoSo.so} đơn đã bán chưa vào sổ kế toán`,
            chiTiet: chuaVaoSo.chamTran
                ? `Đếm trong 3.000 đơn gần nhất của 30 ngày — số thật có thể nhiều hơn. Doanh thu trên sổ đang thấp hơn doanh thu thật, báo cáo thuế lấy từ sổ nên cũng thiếu theo. Vào Đối chiếu sổ sách bấm Ghi bù.`
                : `Doanh thu trên sổ đang thấp hơn doanh thu thật đúng bằng phần này, và báo cáo thuế lấy số từ sổ nên cũng thiếu theo. Vào Đối chiếu sổ sách bấm Ghi bù là xong.`,
            soLuong: chuaVaoSo.so, duongDan: '/dashboard-accounting/reconcile', nhanNut: 'Đối chiếu sổ sách',
        })
    }

    const uuTien: Record<MucDo, number> = { khan: 0, canhBao: 1, nhac: 2 }
    items.sort((a, b) => uuTien[a.mucDo] - uuTien[b.mucDo] || b.soLuong - a.soLuong)

    return {
        items,
        tongViec: items.length,
        tongKhan: items.filter(i => i.mucDo === 'khan').length,
        khongDocDuoc: hong,
        tinhLuc: new Date().toISOString(),
    }
}
