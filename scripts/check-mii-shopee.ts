/**
 * check-mii-shopee — đơn Shopee MII (S-Retail MUA hàng theo giá nhập, gửi đơn qua Google Sheet). 30/11/2026.
 *
 *   A–E  phần THUẦN (lib/miiShopee.ts): đọc ô tiền/ngày/%/mã, dò dòng tiêu đề, trạng thái, gom đơn, ghép mã hàng, kế hoạch ghi sổ.
 *   F    một lượt ĐẦY ĐỦ (services/miiShopee.ts) trên prisma giả: đọc thử KHÔNG ghi gì → lưu đơn chưa ghi sổ → lên phiếu bán CHỊU
 *        + trừ kho + ghi nợ → chạy lại không ghi trùng → tệp báo huỷ thì trả kho + xoá nợ ĐÚNG MỘT lần → đơn đã ghi mà tệp đổi
 *        dòng / lùi trạng thái thì CHỈ BÁO → P2002 / lỗi giữa chừng cuộn lại cả giao dịch; mọi lệnh ghi lúc lên/huỷ phiếu đi qua
 *        client giao dịch.
 *   G    tab «5. Trả hàng hoàn tiền» (07/12/2026), phần THUẦN: trạng thái/phương án, tiêu đề ở dòng 2, khiếu nại trùng/hỏng,
 *        chọn khiếu nại đại diện của đơn, BẢNG QUYẾT ĐỊNH (phải làm / để chủ shop / phải im), hạn khiếu nại S-Retail 2 ngày,
 *        G8: dòng trạm quay CŨ hơn vụ (quét nhầm trước khi khách khiếu nại) không thành «kiện trả đã về».
 *   H    trả hàng trên prisma giả: đọc thử không ghi → lưu bảng + báo yêu cầu mới → S-Retail đã hoàn tiền vụ trả hàng thì
 *        huỷ phiếu + xoá nợ + đảo doanh thu, GIỮ giá vốn, chờ kiện → trạm quay ghi nguyên vẹn thì cộng kho đúng MỘT lần →
 *        «Hoàn tiền ngay» / trả một phần KHÔNG tự làm → khoá sổ, đọc khoá sổ hỏng, công tắc tắt, kênh tắt ⇒ không ghi.
 *   Z    dây chặn: các đường chung (bút toán 131-SAN, phí sàn, HĐĐT người mua, kiểm lại đơn, thuế, dọn đơn, đổi trạng thái tay,
 *        đảo đơn, lập phiếu đơn sàn) phải chừa đơn MII — thiếu một chỗ là doanh thu/nợ/kho bị ghi hai lần hoặc sai tài khoản.
 *
 * DỮ LIỆU GIẢ HOÀN TOÀN (repo công khai): mã đơn TEST…, mã phân loại 9000…, mã hàng thử, giá tròn.
 * Chạy: npm run check:mii
 */
import fs from 'fs'
import path from 'path'
import * as M from '../src/lib/miiShopee'
import {
    chayLuotMii, gianhLuotMii, huyDonMii, docTraHangMii, phieuTraMiiTu, timDonMiiTheoVanDonTra, traHangMii, xuLyTraMiiSauTram, type PhuThuocMii,
} from '../src/services/miiShopee'
import { detectOnlinePlatform } from '../src/lib/autoJournal'
import { sanCuaDon } from '../src/lib/ghiSoDongBo'
import { DAU_CHO_HANG_VE, DAU_DA_CONG_KHO, DAU_DAO_HOAN_TIEN, hangVeTuGhiChu } from '../src/lib/donHoanTienSan'
import * as KVM from '../src/lib/miiKiotViet'
import { chayHoaDonKvMii, tinChotKhoKiem, moLaiBoQuaKvMii, type CauHinhMiiKv, type DbRaw, type KvMii } from '../src/services/miiKiotViet'
import { KiotVietError } from '../src/services/kiotviet'

let dat = 0, hong = 0
function ca(ten: string, dung: boolean, them = '') { if (dung) dat++; else { hong++; console.log(`  ✗ ${ten}${them ? ` — ${them}` : ''}`) } }
const J = (x: unknown) => JSON.stringify(x)

const ZW = String.fromCharCode(0x200B)
const NBSP = String.fromCharCode(0xA0)
/** giờ VN → Date (UTC) */
const vn = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(Date.UTC(y, mo - 1, d, h, mi) - 7 * 3600_000)

// ─── A. Đọc ô ────────────────────────────────────────────────────────────────────
function phanA() {
    const tien: [unknown, number | null][] = [
        ['123,450', 123450], ['123.450', 123450], ['1,234,567', 1234567], ['123450', 123450], [123450.4, 123450],
        ['1250,4', 1250], ['123.450đ', 123450], [` 85.000 ${NBSP}`, 85000], ['liên hệ', null], ['', null], [null, null], [-5, null],
        ['1.2.3', null], ['12,34,56', null],
    ]
    for (const [v, mong] of tien) ca(`A1 docTien(${J(v)}) = ${mong}`, M.docTien(v) === mong, String(M.docTien(v)))

    const pt: [unknown, number | null][] = [['0%', 0], ['10%', 10], [0.1, 10], [8, 8], [0, 0], ['8,5%', 8.5], ['x', null], [null, null]]
    for (const [v, mong] of pt) ca(`A2 docPhanTram(${J(v)}) = ${mong}`, M.docPhanTram(v) === mong, String(M.docPhanTram(v)))

    const sl: [unknown, number | null][] = [['2', 2], [3, 3], ['0', null], ['1.5', null], [2.5, null], ['', null], ['-1', null]]
    for (const [v, mong] of sl) ca(`A3 docSoLuong(${J(v)}) = ${mong}`, M.docSoLuong(v) === mong, String(M.docSoLuong(v)))

    const ms: [unknown, string | null][] = [[9000000001, '9000000001'], [' 9000000002 ', '9000000002'], ['12', null], ['abc1234', null], [1.5, null]]
    for (const [v, mong] of ms) ca(`A4 docMaSo(${J(v)}) = ${mong}`, M.docMaSo(v) === mong, String(M.docMaSo(v)))

    // ngày: giờ VN trong tệp; ô ngày của bảng tính là số sê-ri theo đồng hồ VN
    const t = vn(2026, 11, 25, 10, 0).getTime()
    ca('A5 "2026-11-25 10:00" là 10:00 giờ VN', M.docNgayVN('2026-11-25 10:00')?.getTime() === t)
    ca('A5 "25/11/2026 10:00" (ngày/tháng/năm) cùng thời điểm', M.docNgayVN('25/11/2026 10:00')?.getTime() === t)
    ca('A5 "2026-11-23 0:00" giờ một chữ số', M.docNgayVN('2026-11-23 0:00')?.getTime() === vn(2026, 11, 23).getTime())
    const seri = Date.UTC(2026, 10, 25, 10, 0) / 86400_000 + 25569
    ca('A5 ô ngày sê-ri bảng tính đọc theo giờ VN', M.docNgayVN(seri)?.getTime() === t, String(M.docNgayVN(seri)?.toISOString()))
    for (const v of ['31/02/2026', '2026-13-01', '2026-11-25 25:00', 'hôm qua', '', 12]) ca(`A5 ngày không có thật / lạ ${J(v)} ⇒ null`, M.docNgayVN(v) === null)

    // trạng thái: chỉ chữ đã đo; chữ lạ ⇒ null (không đoán)
    const tt: [string, M.TrangThaiMii | null][] = [
        ['Chờ giao hàng', 'READY_TO_SHIP'], ['Đang giao', 'SHIPPED'], ['Đang giao hàng', 'SHIPPED'], ['Đã giao', 'DELIVERED'],
        ['Đã giao hàng', 'DELIVERED'], ['Người mua xác nhận đã nhận được hàng, tuy nhiên Người mua vẫn có thể gửi yêu cầu Trả hàng/Hoàn tiền', 'COMPLETED'],
        ['Đã hủy', 'CANCELLED'], ['Đã huỷ', 'CANCELLED'], ['ĐÃ HỦY', 'CANCELLED'], ['Đã hủy'.normalize('NFD'), 'CANCELLED'],
        [`${ZW}Đang giao${NBSP}`, 'SHIPPED'], ['Đang xử lý', null], ['Trả hàng', null], ['Đã trả hàng', null], ['Đã hoàn tiền', null],
        ['Đã hủy một phần', null], ['', null],
        // đo thêm tối 30/11/2026 trên tệp thật — so TRỌN chữ: chữ dài hơn vẫn là chữ lạ
        ['Chờ xác nhận', 'UNPAID'], [`${ZW}CHỜ XÁC NHẬN `, 'UNPAID'], ['Hoàn thành', 'COMPLETED'], ['HOÀN THÀNH', 'COMPLETED'],
        ['Chờ xác nhận hủy', null], ['Hoàn thành một phần', null], ['Chưa hoàn thành', null],
    ]
    for (const [v, mong] of tt) ca(`A6 trạng thái ${J(v.slice(0, 30))} ⇒ ${mong}`, M.trangThaiMii(v) === mong, String(M.trangThaiMii(v)))
    ca('A6 chỉ Đang giao / Đã giao / Hoàn tất mới lên phiếu — «Đã gói» (PROCESSED) CHƯA', M.ghiSoDuoc('SHIPPED') && M.ghiSoDuoc('DELIVERED') && M.ghiSoDuoc('COMPLETED')
        && !M.ghiSoDuoc('READY_TO_SHIP') && !M.ghiSoDuoc('PROCESSED') && !M.ghiSoDuoc('CANCELLED') && !M.ghiSoDuoc(null) && !M.ghiSoDuoc('UNPAID'))
    ca('A6 còn chờ ĐVVC lấy = chưa gói + đã gói (KHÔNG gồm chờ xác nhận)', M.choGiaoMii('READY_TO_SHIP') && M.choGiaoMii('PROCESSED') && !M.choGiaoMii('UNPAID') && !M.choGiaoMii('SHIPPED') && !M.choGiaoMii('CANCELLED') && !M.choGiaoMii(null))
    ca('A6 chưa bàn giao = chờ xác nhận + chưa gói + đã gói (đơn đã ghi lùi về đây ⇒ báo)', M.chuaBanGiaoMii('UNPAID') && M.chuaBanGiaoMii('READY_TO_SHIP') && M.chuaBanGiaoMii('PROCESSED')
        && !M.chuaBanGiaoMii('SHIPPED') && !M.chuaBanGiaoMii('COMPLETED') && !M.chuaBanGiaoMii('CANCELLED') && !M.chuaBanGiaoMii(null))
    // ô «Mã vận đơn»: chỉ mã thật mới là đã gói (SPX ~15 ký tự, GHN 8 ký tự — mã giả dưới đây)
    const vd: [unknown, boolean][] = [
        ['SPXVNTHU00000001', true], ['GHNTHUAB', true], [' VDTHU0001 ', true], [`${ZW}VDTHU0002`, true], ['VD-THU-003', true],
        ['', false], [null, false], ['-', false], ['N/A', false], ['chưa có', false], ['Chưa có mã', false], ['x', false], ['KHONG', false],
    ]
    for (const [v, mong] of vd) ca(`A9 laMaVanDon(${J(v)}) = ${mong}`, M.laMaVanDon(v) === mong)

    const id = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-'
    const link: [string, string | null][] = [
        [`https://docs.google.com/spreadsheets/d/${id}/edit?usp=sharing`, id], [`https://docs.google.com/spreadsheets/u/1/d/${id}/edit#gid=0`, id],
        [`https://drive.google.com/file/d/${id}/view`, id], [`https://drive.google.com/open?id=${id}`, id], [id, id],
        ['https://example.com/abc', null], ['ngắn', null], ['', null],
    ]
    for (const [v, mong] of link) ca(`A7 maTepTuLink(${v.slice(0, 45)}) = ${mong ? 'mã tệp' : 'null'}`, M.maTepTuLink(v) === mong, String(M.maTepTuLink(v)))
    ca('A8 số phiếu ONLINE-MII-<mã> nhận được, phiếu sàn khác thì không', M.maPhieuMii('TEST01234567') === 'ONLINE-MII-TEST01234567'
        && M.laPhieuMii('ONLINE-MII-TEST01234567') && !M.laPhieuMii('ONLINE-SPE-1') && !M.laPhieuMii(null))
}

// ─── B. Dòng tiêu đề + tab bảng giá ──────────────────────────────────────────────
const TIEU_DE_SP = ['MII - Mã sản phẩm', `MII - Mã phân loại${ZW}`, 'Tên sản phẩm', 'Tên phân loại', 'Giá nhập chưa VAT', '% VAT', 'giá nhập có vat', 'Tình trạng sản phẩm']
const dSp = (item: unknown, model: unknown, ten: string, pl: string, chuaVat: unknown, vat: unknown, coVat: unknown) => [item, model, ten, pl, chuaVat, vat, coVat, 'Đang bán']

function bangSp(them: unknown[][] = []): M.BangTho {
    return {
        ten: '1. Danh sách sản phẩm',
        dong: [
            ['Phần do S-Retail điền', null, null],       // dòng 1 KHÔNG phải tiêu đề
            TIEU_DE_SP,
            dSp('8000000001', '9000000001', 'Nồi cơm thử SHX9001', '', '120,000', '0%', '120,000'),
            dSp('8000000002', '9000000002', 'Chảo thử', 'Size 20 - CH20X', 85000, 0, 85000),
            dSp('8000000002', '9000000003', 'Chảo thử', 'Size 24 - CH24X', '95.000', '0%', '95.000'),
            dSp('8000000003', '9000000004', 'Quà tặng thử', '', 'liên hệ', '0%', 'liên hệ'),
            dSp('8000000004', '9000000005', 'Máy xay thử', '', '272,727', '10%', '300,000'),
            dSp('8000000005', '9000000008', 'Hàng mã cũ thử', '', '40,000', '0%', '40,000'),
            ...them,
        ],
    }
}

function phanB() {
    const tab4 = { ten: 'Ghi chú', dong: [['Hướng dẫn'], ['Mã đơn hàng', 'gì đó']] }
    const t = M.timBang([tab4, bangSp()], M.BAT_BUOC_SP)
    ca('B1 dò được tiêu đề ở DÒNG 2 dù dòng 1 là chữ khác, tiêu đề có ký tự vô hình và viết thường', !!t && t.ten === '1. Danh sách sản phẩm' && t.tieuDe === 1, J(t && { ten: t.ten, tieuDe: t.tieuDe }))
    ca('B1 thiếu cột bắt buộc ⇒ không nhận trang', M.timBang([{ ten: 'x', dong: [['MII - Mã phân loại', 'Giá nhập chưa VAT']] }], M.BAT_BUOC_SP) === null)
    ca('B1 tiêu đề nằm dưới dòng 10 ⇒ không dò tới (không quét cả trang)', M.timBang([{ ten: 'x', dong: [...Array(10).fill(['']), TIEU_DE_SP] }], M.BAT_BUOC_SP) === null)

    const r = M.docBangSanPham(M.timBang([bangSp([
        dSp('8000000009', 'abc', 'Mã hỏng', '', 1000, 0, 1000),
        dSp('8000000001', '9000000001', 'Nồi cơm thử SHX9001', '', '120,000', '0%', '120,000'),     // trùng, cùng giá ⇒ giữ
        dSp('8000000006', '9000000006', 'Hàng hai giá', '', 1000, 0, 1000),
        dSp('8000000006', '9000000006', 'Hàng hai giá', '', 2000, 0, 2000),                       // trùng, KHÁC giá ⇒ không dùng
        dSp('8000000007', '9000000009', 'Thiếu ô có VAT', '', '50.000', '0%', null),               // VAT 0 ⇒ giá chưa VAT là giá
        dSp('8000000007', '9000000010', 'Thiếu ô có VAT, VAT 8', '', '50.000', '8%', null),        // VAT > 0 ⇒ không suy
    ])], M.BAT_BUOC_SP)!)
    const g = (m: string) => r.sp.find(x => x.modelId === m)
    ca('B2 giá "120,000" (ngăn nghìn) ⇒ 120.000, ô số giữ nguyên', g('9000000001')?.gia === 120000 && g('9000000002')?.gia === 85000 && g('9000000003')?.gia === 95000)
    ca('B2 giá chữ "liên hệ" ⇒ thiếu giá + lý do (không đoán)', g('9000000004')?.gia === null && /không đọc được/.test(String(g('9000000004')?.loiGia)))
    ca('B2 mã phân loại không phải số ⇒ bỏ qua có lý do kèm số dòng', r.boQua.length === 1 && /dòng 9:/.test(r.boQua[0]) && !g('abc'), J(r.boQua))
    ca('B2 cùng mã hai giá khác nhau ⇒ KHÔNG dùng giá nào', g('9000000006')?.gia === null && /hai giá khác nhau/.test(String(g('9000000006')?.loiGia)))
    ca('B2 trùng mã cùng giá ⇒ một dòng, giữ giá', r.sp.filter(x => x.modelId === '9000000001').length === 1 && g('9000000001')?.gia === 120000)
    ca('B2 trống ô có VAT: VAT 0% ⇒ lấy giá chưa VAT; VAT 8% ⇒ thiếu giá', g('9000000009')?.gia === 50000 && g('9000000010')?.gia === null)
    ca('B2 đọc % VAT + mã sản phẩm + tình trạng', g('9000000005')?.vat === 10 && g('9000000002')?.itemId === '8000000002' && g('9000000001')?.tinhTrang === 'Đang bán')
}

// ─── C. Tab đơn hàng: đọc dòng + gom đơn ─────────────────────────────────────────
const TIEU_DE_DON = ['Mã đơn hàng', 'Mã Kiện Hàng', 'Ngày đặt hàng', 'Trạng Thái Đơn Hàng', 'Lý do hủy', 'Mã vận đơn', 'Đơn Vị Vận Chuyển',
    'Ngày giao hàng dự kiến', 'Thời gian giao hàng', 'Ngày hủy thành công', 'Tên sản phẩm', 'Tên kho hàng', 'Tên phân loại hàng', 'Số lượng',
    'Thời gian hoàn thành đơn hàng', 'SKU phân loại hàng', 'Tổng số tiền Người mua thanh toán', 'Ngày giao hàng nội địa', 'NCC ghi chú']
interface TuyDong { ngayDat?: unknown; giaoLuc?: unknown; hanGiao?: unknown; vanDon?: string; kien?: string | null; khachTra?: unknown; ten?: string; pl?: string; lyDoHuy?: string | null }
const dDon = (sn: string, trangThai: string, model: unknown, sl: unknown, x: TuyDong = {}) => [
    sn, x.kien ?? null, x.ngayDat ?? '2026-11-24 09:00', trangThai, x.lyDoHuy ?? null, x.vanDon ?? 'VDTHU0001', 'ĐVVC thử',
    x.hanGiao ?? '2026-11-26 0:00', x.giaoLuc ?? null, null, x.ten ?? 'Hàng thử', 'Kho thử', x.pl ?? '', sl, null, model,
    x.khachTra ?? 100000, null, null,
]
const NHAN = 'Người mua xác nhận đã nhận được hàng, tuy nhiên Người mua vẫn có thể gửi yêu cầu Trả hàng/Hoàn tiền'
const GIAO_A = '2026-11-25 10:00', GIAO_E = '2026-11-25 15:30'

/** Tệp bản 1 — 8 đơn: A, E lên phiếu được; B chờ giao; C thiếu giá + chưa nối; D VAT 10%; F chữ lạ; G hai trạng thái; H huỷ trước khi ghi. */
function donBan1(): unknown[][] {
    return [
        TIEU_DE_DON,
        dDon('TEST000000000A', 'Đang giao', '9000000001', 1, { giaoLuc: GIAO_A, khachTra: 150000 }),
        dDon('TEST000000000A', 'Đang giao', '9000000002', '2', { giaoLuc: GIAO_A }),
        dDon('TEST000000000A', 'Đang giao', '9000000001', 1, { giaoLuc: GIAO_A, khachTra: 150000 }),   // dán trùng y hệt
        dDon('TEST000000000B', 'Chờ giao hàng', '9000000003', 1, { vanDon: '' }),                        // chưa có mã vận đơn = chưa gói
        dDon('TEST000000000C', 'Đã giao hàng', '9000000004', 1, { giaoLuc: '2026-11-23 08:00' }),
        dDon('TEST000000000D', NHAN, '9000000005', 1, { giaoLuc: '2026-11-22 08:00' }),
        dDon('TEST000000000E', 'Đang giao', '9000000007', 1, { giaoLuc: GIAO_E }),
        dDon('TEST000000000E', 'Đang giao', '9000000008', 1, { giaoLuc: GIAO_E }),
        dDon('TEST000000000F', 'Đang xử lý', '9000000001', 1),
        dDon('TEST000000000G', 'Đang giao', '9000000001', 1),
        dDon('TEST000000000G', 'Đã hủy', '9000000002', 1),
        dDon('TEST000000000H', 'Đã huỷ', '9000000001', 1, { lyDoHuy: 'Người mua huỷ' }),
        dDon('abc', 'Đang giao', '9000000001', 1),
        [null, null, null],                                                                               // dòng trống
    ]
}
const bangDon = (dong: unknown[][]): M.BangTho => ({ ten: '4. Danh sách đơn hàng', dong })

function phanC() {
    const t = M.timBang([bangSp(), bangDon(donBan1())], M.BAT_BUOC_DON)!
    ca('C1 tìm đúng trang đơn hàng (không nhầm trang bảng giá)', t?.ten === '4. Danh sách đơn hàng' && t.tieuDe === 0)
    const r = M.docDongDon(t)
    ca('C1 mã đơn sai dạng ⇒ bỏ qua có số dòng; dòng trống bỏ im', r.dong.length === 12 && r.boQua.length === 1 && /dòng 14/.test(r.boQua[0]), J(r.boQua))
    const a1 = r.dong[0]
    ca('C1 đọc đủ trường một dòng', a1.sn === 'TEST000000000A' && a1.trangThai === 'SHIPPED' && a1.modelId === '9000000001' && a1.soLuong === 1
        && a1.giaoLuc?.getTime() === vn(2026, 11, 25, 10).getTime() && a1.ngayDat?.getTime() === vn(2026, 11, 24, 9).getTime() && a1.khachTra === 150000
        && a1.vanDon === 'VDTHU0001' && a1.dvvc === 'ĐVVC thử' && a1.kho === 'Kho thử')
    ca('C1 số lượng chữ "2" đọc thành 2', r.dong[1].soLuong === 2)

    const g = M.gomDon(r.dong)
    const d = (sn: string) => g.don.find(x => x.sn === sn)!
    ca('C2 gom theo mã đơn, dòng dán trùng y hệt bị bỏ và đếm', g.don.length === 8 && g.trungYHet === 1 && d('TEST000000000A').dong.length === 2)
    ca('C2 tiền người mua trả CỘNG theo dòng (cột tính theo dòng)', d('TEST000000000A').khachTra === 250000)
    const thieuTien = (o: unknown) => M.gomDon(M.docDongDon(M.timBang([bangDon([TIEU_DE_DON,
        dDon('TEST000000000K', 'Đang giao', '9000000001', 1, { khachTra: 150000 }), dDon('TEST000000000K', 'Đang giao', '9000000002', 1, { khachTra: o })])], M.BAT_BUOC_DON)!).dong).don[0].khachTra
    ca('C2 một dòng không đọc được tiền ⇒ cả đơn chưa biết khách trả bao nhiêu (0), không cộng thiếu', thieuTien('') === 0 && thieuTien('chưa có') === 0 && thieuTien(1000) === 151000, [thieuTien(''), thieuTien('chưa có'), thieuTien(1000)])
    ca('C2 hai dòng khác trạng thái ⇒ không có trạng thái + cảnh báo', d('TEST000000000G').trangThai === null && /khác nhau/.test(d('TEST000000000G').canhBao.join()))
    ca('C2 chữ trạng thái lạ ⇒ không có trạng thái + cảnh báo nêu nguyên chữ', d('TEST000000000F').trangThai === null && /Đang xử lý/.test(d('TEST000000000F').canhBao.join()))
    const g2 = M.gomDon(M.docDongDon(M.timBang([bangDon([TIEU_DE_DON,
        dDon('TEST00000000X1', 'Đã hủy', '9000000001', 1), dDon('TEST00000000X1', 'Đã huỷ', '9000000002', 1),
        dDon('TEST00000000X2', '', '9000000001', 1), dDon('TEST00000000X2', 'Đang giao', '9000000002', 1),
        dDon('TEST00000000X3', 'Đang giao', '9000000001', 1), dDon('TEST00000000X3', 'Đang giao hàng', '9000000002', 1),
        dDon('TEST00000000X4', 'Lạ một', '9000000001', 1), dDon('TEST00000000X4', 'Lạ hai', '9000000002', 1),
        dDon('TEST00000000X5', '', '9000000001', 1),
    ])], M.BAT_BUOC_DON)!).dong)
    const e = (sn: string) => g2.don.find(x => x.sn === sn)!
    ca('C3 «Đã hủy» / «Đã huỷ» trên hai dòng là MỘT trạng thái', e('TEST00000000X1').trangThai === 'CANCELLED' && !e('TEST00000000X1').canhBao.length && e('TEST00000000X1').trangThaiGoc === 'Đã hủy')
    ca('C3 dòng để trống ô trạng thái lấy theo dòng có chữ', e('TEST00000000X2').trangThai === 'SHIPPED' && !e('TEST00000000X2').canhBao.length)
    ca('C3 «Đang giao» / «Đang giao hàng» là một trạng thái', e('TEST00000000X3').trangThai === 'SHIPPED')
    ca('C3 hai chữ lạ khác nhau vẫn là khác nhau', e('TEST00000000X4').trangThai === null && /khác nhau/.test(e('TEST00000000X4').canhBao.join()))
    ca('C3 đơn trống hết ô trạng thái ⇒ không có trạng thái + cảnh báo', e('TEST00000000X5').trangThai === null && /trống/.test(e('TEST00000000X5').canhBao.join()))

    // C4 — PHÂN LOẠI ĐÃ GÓI (chủ shop 30/11/2026: "các đơn đã có mã vận đơn thì là đã gói")
    const g3 = M.gomDon(M.docDongDon(M.timBang([bangDon([TIEU_DE_DON,
        dDon('TEST00000000G1', 'Chờ giao hàng', '9000000001', 1, { vanDon: 'SPXVNTHU00000001' }),
        dDon('TEST00000000G2', 'Chờ giao hàng', '9000000001', 1, { vanDon: '' }),
        dDon('TEST00000000G3', 'Chờ giao hàng', '9000000001', 1, { vanDon: 'chưa có' }),
        dDon('TEST00000000G4', 'Chờ giao hàng', '9000000001', 1, { vanDon: 'GHNTHUAB' }), dDon('TEST00000000G4', 'Chờ giao hàng', '9000000002', 1, { vanDon: '' }),
        dDon('TEST00000000G5', 'Đã hủy', '9000000001', 1, { vanDon: 'SPXVNTHU00000005' }),
        dDon('TEST00000000G6', 'Đang giao', '9000000001', 1, { vanDon: 'SPXVNTHU00000006' }),
        dDon('TEST00000000G7', 'Chờ giao hàng', '9000000001', 1, { vanDon: 'SPXVNTHU00000007' }), dDon('TEST00000000G7', 'Đang giao', '9000000002', 1, { vanDon: 'SPXVNTHU00000007' }),
        dDon('TEST00000000G8', 'Chờ giao hàng', '9000000001', 1, { vanDon: '-' }),
        dDon('TEST00000000G9', 'Chờ xác nhận', '9000000001', 1, { vanDon: 'SPXVNTHU00000009' }),
    ])], M.BAT_BUOC_DON)!).dong)
    const gg = (sn: string) => g3.don.find(x => x.sn === sn)!
    ca('C4 «Chờ giao hàng» CÓ mã vận đơn ⇒ Đã gói (PROCESSED), giữ chữ gốc + mã', gg('TEST00000000G1').trangThai === 'PROCESSED' && gg('TEST00000000G1').trangThaiGoc === 'Chờ giao hàng' && gg('TEST00000000G1').vanDon === 'SPXVNTHU00000001' && !gg('TEST00000000G1').canhBao.length)
    ca('C4 «Chờ giao hàng» chưa có mã / ô ghi chữ ⇒ Chưa gói (READY_TO_SHIP)', gg('TEST00000000G2').trangThai === 'READY_TO_SHIP' && gg('TEST00000000G3').trangThai === 'READY_TO_SHIP' && gg('TEST00000000G8').trangThai === 'READY_TO_SHIP')
    ca('C4 đơn nhiều dòng: MỘT dòng có mã là đã gói (ô gộp khi dán để trống dòng sau)', gg('TEST00000000G4').trangThai === 'PROCESSED' && gg('TEST00000000G4').vanDon === 'GHNTHUAB')
    ca('C4 mã vận đơn KHÔNG đổi trạng thái khác: Đã hủy vẫn huỷ, Đang giao vẫn đang giao', gg('TEST00000000G5').trangThai === 'CANCELLED' && gg('TEST00000000G6').trangThai === 'SHIPPED')
    ca('C4 hai dòng khác trạng thái vẫn không có trạng thái dù có mã vận đơn', gg('TEST00000000G7').trangThai === null && /khác nhau/.test(gg('TEST00000000G7').canhBao.join()))
    ca('C4 ô ghi chữ («chưa có», «-») KHÔNG thành mã vận đơn của đơn', gg('TEST00000000G3').vanDon === null && gg('TEST00000000G8').vanDon === null && gg('TEST00000000G2').vanDon === null)
    ca('C4 «Chờ xác nhận» có mã vận đơn vẫn là chờ xác nhận (chỉ «Chờ giao hàng» mới tách đã gói)', gg('TEST00000000G9').trangThai === 'UNPAID' && gg('TEST00000000G9').vanDon === 'SPXVNTHU00000009')
}

// ─── D. Ghép mã phân loại với hàng kho ───────────────────────────────────────────
const KHO: M.HangKho[] = [
    { id: 'p1', sku: 'SHX9001', name: 'Nồi cơm thử SHX9001', productType: 'goods' },
    { id: 'p2', sku: 'CH-20X', name: 'Chảo thử 20', productType: 'goods' },
    { id: 'p3', sku: 'CH24X', name: 'Chảo thử 24', productType: 'goods' },
    { id: 'p4', sku: 'MX-ABC1', name: 'Máy xay thử', productType: 'goods' },
    { id: 'p5', sku: 'DV-LAP1', name: 'Công lắp thử', productType: 'service' },
    { id: 'p6', sku: 'CU-100A', name: 'Mã cũ đã gộp', productType: 'goods', mergedIntoId: 'p7', mergedRate: 2 },
    { id: 'p7', sku: 'MOI-100A', name: 'Mã mới', productType: 'goods' },
    { id: 'p8', sku: 'CB-500A', name: 'Combo thử', productType: 'goods', bundleId: 'b1' },
    { id: 'p9', sku: 'AB1234', name: 'Trùng mã 1', productType: 'goods' },
    { id: 'p10', sku: 'ab-1234', name: 'Trùng mã 2', productType: 'goods' },
    { id: 'p11', sku: 'GOP-X1', name: 'Gộp vào hàng đã xoá', productType: 'goods', mergedIntoId: 'khong-con' },
]
/** ánh xạ tay chủ shop khai (SkuMapping platform 'mii') */
const ANH_XA = [
    { platform: 'mii', platformSku: '9000000005', productId: 'p4', bundleId: null, conversionRate: 1 },
    { platform: 'mii', platformSku: '9000000007', productId: 'p5', bundleId: null, conversionRate: 1 },
    { platform: 'mii', platformSku: '9000000008', productId: 'p6', bundleId: null, conversionRate: 3 },
]

function phanD() {
    const kho = new M.ChiMucKho(KHO)
    const tay = new Map<string, M.AnhXaMii>([
        ['m-tay', { modelId: 'm-tay', productId: 'p2', heSo: 3 }],
        ['m-tay-combo', { modelId: 'm-tay-combo', productId: 'p8', bundleId: 'b1', heSo: 1 }],
        ['m-tay-mat', { modelId: 'm-tay-mat', productId: 'khong-co', heSo: 1 }],
        ['m-tay-gop', { modelId: 'm-tay-gop', productId: 'p6', heSo: 3 }],
    ])
    const k = (modelId: string, ten: string, phanLoai: string, motPhanLoai = false) => M.khopHang({ modelId, ten, phanLoai, motPhanLoai }, kho, tay)

    let r = k('m-tay', 'Nồi SHX9001', 'CH24X', true)
    ca('D1 ánh xạ TAY thắng cả mã trong phân loại / tên, giữ hệ số', r.hang?.id === 'p2' && r.heSo === 3 && r.nguon === 'tay', J(r))
    r = k('m-tay-combo', '', '')
    ca('D1 ánh xạ tay vào COMBO ⇒ chưa nối (đơn MII chưa bung combo)', !r.hang && /COMBO/.test(String(r.lyDo)))
    r = k('m-tay-mat', '', '')
    ca('D1 ánh xạ tay vào hàng không còn ⇒ chưa nối', !r.hang && /không còn/.test(String(r.lyDo)))
    r = k('m-tay-gop', '', '')
    ca('D1 ánh xạ tay vào mã đã GỘP ⇒ đi tới mã cuối, nhân hệ số gộp', r.hang?.id === 'p7' && r.heSo === 6, J(r))

    r = k('m1', 'Chảo thử', 'Size 20 - CH20X')
    ca('D2 mã trong TÊN PHÂN LOẠI khớp đúng một hàng (bỏ - khi so)', r.hang?.id === 'p2' && r.nguon === 'phan-loai' && r.heSo === 1, J(r))
    r = k('m2', 'Hàng', 'Loại AB1234')
    ca('D2 mã phân loại khớp NHIỀU hàng kho ⇒ chưa nối', !r.hang && /nhiều mặt hàng/.test(String(r.lyDo)))
    r = k('m3', 'Hàng', 'CU-100A')
    ca('D2 mã phân loại là mã đã gộp ⇒ mã cuối × hệ số gộp', r.hang?.id === 'p7' && r.heSo === 2)
    r = k('m4', 'Hàng', 'CB-500A')
    ca('D2 mã phân loại là COMBO ⇒ chưa nối, nêu lý do', !r.hang && /COMBO/.test(String(r.lyDo)))
    r = k('m5', 'Hàng', 'GOP-X1')
    ca('D2 gộp vào hàng đã xoá ⇒ chưa nối', !r.hang && /không còn trong kho/.test(String(r.lyDo)))

    r = k('m6', 'Nồi cơm thử SHX9001', '', true)
    ca('D3 mã trong TÊN khi sản phẩm có MỘT phân loại', r.hang?.id === 'p1' && r.nguon === 'ten')
    r = k('m7', 'Nồi cơm thử SHX9001', '', false)
    ca('D3 sản phẩm NHIỀU phân loại ⇒ không nối theo tên', !r.hang && /nhiều phân loại/.test(String(r.lyDo)))
    r = k('m8', 'Combo 2 nồi SHX9001', '', true)
    ca('D3 tên có dấu combo ⇒ không nối theo tên', !r.hang && /combo/.test(String(r.lyDo)))
    for (const ten of ['Bộ 3 nồi SHX9001', 'Nồi SHX9001 2 cái', 'Nồi SHX9001 x2', 'Set nồi SHX9001']) ca(`D3 dấu nhiều món «${ten}»`, M.coDauCombo(ten))
    for (const ten of ['Nồi cơm SHX9001 1.8L', 'Quạt 20W SHX9001', 'Bộ lọc SHX9001']) ca(`D3 không phải dấu nhiều món «${ten}»`, !M.coDauCombo(ten))
    r = k('m9', 'Nồi SHX9001 tặng SHQ-ZZTEST1', '', true)
    ca('D3 tên có HAI mã kiểu model ⇒ không đoán', !r.hang && /2 mã/.test(String(r.lyDo)), J(r))
    r = k('m10', 'Quạt 20W 22cm SHX9001', '', true)
    ca('D3 đơn vị đo (20W, 22cm) không bị coi là mã', r.hang?.id === 'p1', J(r))
    r = k('m11', 'Nồi SHX9002', '', true)
    ca('D3 mã trong tên chưa có trong kho ⇒ chưa nối', !r.hang && /chưa có trong kho/.test(String(r.lyDo)))
    r = k('m12', 'Hàng không mã', '', true)
    ca('D3 không thấy mã ⇒ chưa nối, lý do rõ', !r.hang && /không thấy mã/.test(String(r.lyDo)))
    r = k('m13', 'Nồi', 'SHX90', false)
    ca('D4 chưa nối ⇒ gợi ý hàng kho gần mã (để chủ shop chọn)', !r.hang && r.goiY.some(x => x.id === 'p1'), J(r.goiY))
    ca('D4 gợi ý bỏ mã đã gộp', !k('m14', 'Hàng', 'CU-100', false).goiY.some(x => x.id === 'p6'))
}

// ─── E. Kế hoạch ghi sổ một đơn ──────────────────────────────────────────────────
function phanE() {
    const g = M.gomDon(M.docDongDon(M.timBang([bangDon([TIEU_DE_DON,
        dDon('TEST00000000E1', 'Đang giao', '9000000001', 2, { giaoLuc: GIAO_A }), dDon('TEST00000000E1', 'Đang giao', '9000000002', 1, { giaoLuc: GIAO_A }),
        dDon('TEST00000000E2', 'Chờ giao hàng', '9000000001', 1),
        dDon('TEST00000000E3', 'Đang giao', '9000000001', 'hai'),
        dDon('TEST00000000E4', 'Đang giao', 'không có', 1),
    ])], M.BAT_BUOC_DON)!).dong)
    const d = (sn: string) => g.don.find(x => x.sn === sn)!
    const hang = (id: string, heSo = 1): M.KhopHang => ({ hang: KHO.find(h => h.id === id)!, heSo, nguon: 'tay', goiY: [] })
    const gia: Record<string, M.GiaDong> = { '9000000001': { gia: 100000, nguon: 'bang', vat: 0 }, '9000000002': { gia: 30000, nguon: 'bang', vat: 0 } }
    const khop: Record<string, M.KhopHang> = { '9000000001': hang('p1'), '9000000002': hang('p7', 6) }
    const lap = (sn: string, g2 = gia, k2 = khop) => M.lapKeHoachDon(d(sn), m => g2[m] || { gia: null, nguon: null }, x => k2[x.modelId!] || { hang: null, heSo: 1, nguon: null, lyDo: 'thử', goiY: [] })

    let kh = lap('TEST00000000E1')
    ca('E1 đủ hàng + giá + đang giao ⇒ lên phiếu được, tổng = Σ giá nhập × SL', kh.ghiDuoc && kh.tong === 230000 && !kh.lyDo.length, J(kh.lyDo))
    ca('E1 số trừ kho = SL × hệ số (gộp mã / quy đổi)', kh.dong[0].soLuongKho === 2 && kh.dong[1].soLuongKho === 6 && kh.dong[1].soLuong === 1)
    kh = lap('TEST00000000E2')
    ca('E2 «Chờ giao hàng» ⇒ chưa lên phiếu, KHÔNG phải bị giữ (không lý do)', !kh.ghiDuoc && !kh.lyDo.length && kh.tong === 100000)
    kh = lap('TEST00000000E1', { '9000000001': gia['9000000001'] })
    ca('E3 một dòng thiếu giá ⇒ giữ CẢ đơn, lý do nêu mã', !kh.ghiDuoc && kh.lyDo.some(x => /9000000002.*thiếu giá/.test(x)), J(kh.lyDo))
    kh = lap('TEST00000000E1', gia, { '9000000001': khop['9000000001'] })
    ca('E3 một dòng chưa nối hàng ⇒ giữ cả đơn', !kh.ghiDuoc && kh.lyDo.some(x => /chưa nối hàng kho/.test(x)))
    kh = lap('TEST00000000E1', { ...gia, '9000000002': { gia: 30000, nguon: 'bang', vat: 10 } })
    ca('E4 giá bảng có VAT > 0 ⇒ giữ (chưa tách VAT)', !kh.ghiDuoc && kh.lyDo.some(x => /VAT 10%/.test(x)))
    kh = lap('TEST00000000E1', { ...gia, '9000000002': { gia: 30000, nguon: 'da-luu', vat: 10 } })
    ca('E4 giá đã lưu theo đơn vẫn xét VAT của bảng', !kh.ghiDuoc)
    kh = lap('TEST00000000E1', { ...gia, '9000000002': { gia: 30000, nguon: 'tay', vat: 10 } })
    ca('E4 giá TAY chủ shop chốt ⇒ bỏ qua VAT của bảng', kh.ghiDuoc)
    kh = lap('TEST00000000E3')
    ca('E5 số lượng không đọc được ⇒ giữ, nêu nguyên chữ', !kh.ghiDuoc && kh.lyDo.some(x => /số lượng "hai"/.test(x)))
    kh = lap('TEST00000000E4')
    ca('E5 mã phân loại không đọc được ⇒ giữ', !kh.ghiDuoc && kh.lyDo.some(x => /mã phân loại "không có"/.test(x)))

    const bayGio = new Date(Date.UTC(2026, 10, 30))
    ca('E6 ngày lên phiếu = lúc bàn giao ĐVVC', M.ngayBanMii(d('TEST00000000E1'), bayGio).getTime() === vn(2026, 11, 25, 10).getTime())
    ca('E6 thiếu giờ bàn giao ⇒ ngày đặt', M.ngayBanMii({ giaoLuc: null, ngayDat: vn(2026, 11, 24, 9) }, bayGio).getTime() === vn(2026, 11, 24, 9).getTime())
    ca('E6 thiếu cả hai ⇒ lúc đọc', M.ngayBanMii({ giaoLuc: null, ngayDat: null }, bayGio) === bayGio)
    const gc = M.ghiChuDonMii({ ...d('TEST00000000E1'), khachTra: 250000, kien: 'K1', lyDoHuy: null, ghiChu: 'giao giờ hành chính' })
    ca('E7 ghi chú đơn nói rõ tiền người mua trả KHÔNG phải doanh thu', /Người mua trả Shopee/.test(gc) && /không phải doanh thu/.test(gc) && /Kiện K1/.test(gc) && /NCC ghi chú/.test(gc))
}

// ─── F. Một lượt đầy đủ trên prisma giả ──────────────────────────────────────────
const clone = <T>(x: T): T => structuredClone(x)
/** Cắt bản ghi theo `select` của prisma (cả select lồng trong quan hệ mảng); không có select ⇒ trả nguyên. */
const theoSelect = (x: any, sel?: Record<string, any>): any => !sel || !x ? x : Object.fromEntries(Object.entries(sel).filter(([k, v]) => v && k in x)
    .map(([k, v]) => [k, v?.select && Array.isArray(x[k]) ? x[k].map((y: any) => theoSelect(y, v.select)) : v?.select ? theoSelect(x[k], v.select) : x[k]]))

interface KhoGia {
    don: Map<string, any>; phieu: any[]; khach: any[]; no: any[]; the: any[]
    coBang: boolean; miiSp: any[]; exec: string[]; kenh: Map<string, any>
    /** bảng MiiTraHang (tab 5) — tạo ở lượt LƯU đầu tiên */
    tra: Map<string, any>; coBangTra: boolean
    /** kênh MII bật «Tự lên phiếu» (trạm quay đọc) */
    kenhGhiSo: boolean
}

/** Cột của MiiTraHang theo thứ tự tham số SQL_GHI_TRA ($1…$26) */
const COT_BANG_TRA = ['maKhieuNai', 'sn', 'trangThai', 'trangThaiGoc', 'phuongAn', 'phuongAnGoc', 'toanBo', 'toanBoGoc', 'soLuong', 'ten', 'phanLoai',
    'lyDo', 'ghiChuKhach', 'tienHoan', 'khieuNaiLuc', 'hoanTienLuc', 'dvvcTra', 'vanDonTra', 'hangVeLuc', 'hanPhanHoi', 'lyDoKhieuNai', 'vanDonGiao',
    'xuLyKhieuNai', 'ghiChu', 'soDong', 'dau']

function taoKho(o: { anhXa?: any[]; miiSp?: any[]; p2002?: string[]; coBang?: boolean } = {}) {
    const st: KhoGia = {
        don: new Map(), phieu: [], khach: [], no: [], the: [], coBang: o.coBang ?? true, miiSp: o.miiSp || [], exec: [], kenh: new Map(),
        tra: new Map(), coBangTra: false, kenhGhiSo: true,
    }
    const ghi: string[] = []
    const ngoaiGD: string[] = []
    let dangGD = false
    let soId = 0
    const nid = (p: string) => `${p}${++soId}`
    const p2002 = new Set(o.p2002 || [])
    const anhXa = o.anhXa || []
    const GHI = /^(create|update|updateMany|delete|deleteMany|upsert|createMany)$/

    const mo: Record<string, Record<string, (a: any) => any>> = {
        product: { findMany: () => KHO.map(h => ({ ...h })) },
        skuMapping: { findMany: a => anhXa.filter(x => !a?.where?.platform || x.platform === a.where.platform).map(x => ({ ...x })) },
        user: { findFirst: () => ({ id: 'u1' }) },
        onlineChannel: {
            findFirst: () => ({ syncEnabled: st.kenhGhiSo }),
            updateMany: a => {
                const k = st.kenh.get(a.where.id)
                const a1 = k?.lastSyncAt ? new Date(k.lastSyncAt).getTime() : null
                const a2 = a.where.lastSyncAt ? new Date(a.where.lastSyncAt).getTime() : null
                if (!k || a1 !== a2) return { count: 0 }
                Object.assign(k, a.data); return { count: 1 }
            },
        },
        onlineOrder: {
            // trả ĐÚNG theo select như prisma thật — quên khai một trường trong select là ca kiểm đỏ, không xanh oan
            findMany: a => [...st.don.values()].filter(d => a.where.orderNumber.in.includes(d.orderNumber)).map(d => theoSelect(clone(d), a.select)),
            create: a => {
                const { items, ...d } = a.data
                if ([...st.don.values()].some(x => x.orderNumber === d.orderNumber)) throw Object.assign(new Error('trùng orderNumber'), { code: 'P2002' })
                const id = nid('o')
                st.don.set(id, { id, stockDeducted: false, ...d, items: (items?.create || []).map((x: any, i: number) => ({ id: `${id}-${i}`, ...x })) })
                return { id }
            },
            update: a => {
                const d = st.don.get(a.where.id)
                const { items, ...con } = a.data
                Object.assign(d, con)
                if (items?.create) d.items = items.create.map((x: any, i: number) => ({ id: `${d.id}-m${i}`, ...x }))
                return clone(d)
            },
            updateMany: a => {
                const d = st.don.get(a.where.id)
                if (!d || ('stockDeducted' in a.where && d.stockDeducted !== a.where.stockDeducted)) return { count: 0 }
                Object.assign(d, a.data); return { count: 1 }
            },
        },
        transaction: {
            findMany: a => st.phieu.filter(p => a.where.receiptNumber.in.includes(p.receiptNumber))
                .map(p => ({ id: p.id, receiptNumber: p.receiptNumber, status: p.status, notes: p.notes ?? null, transactionDate: p.transactionDate, ...(a.select?.total ? { total: p.total } : {}) })),
            findUnique: a => { const p = st.phieu.find(x => x.receiptNumber === a.where.receiptNumber); return p ? clone(p) : null },
            create: a => {
                if (p2002.has(a.data.receiptNumber) || st.phieu.some(p => p.receiptNumber === a.data.receiptNumber)) throw Object.assign(new Error('Unique constraint failed on receiptNumber'), { code: 'P2002' })
                const { items, ...d } = a.data
                const p = { id: nid('t'), ...d, items: items.create.map((x: any) => ({ ...x, product: { costPrice: 1 } })), payments: [] }
                st.phieu.push(p); return clone(p)
            },
            updateMany: a => {
                const p = st.phieu.find(x => x.id === a.where.id)
                if (!p || a.where.status?.notIn?.includes(p.status)) return { count: 0 }
                Object.assign(p, a.data); return { count: 1 }
            },
        },
        customer: {
            findUnique: a => { const k = st.khach.find(x => (a.where.code && x.code === a.where.code) || (a.where.id && x.id === a.where.id)); return k ? { ...k } : null },
            create: a => { const k = { id: nid('k'), debt: 0, totalPurchases: 0, totalOrders: 0, ...a.data }; st.khach.push(k); return { id: k.id, name: k.name } },
            update: a => {
                const k = st.khach.find(x => x.id === a.where.id)
                for (const [f, v] of Object.entries<any>(a.data)) {
                    if (v && typeof v === 'object' && 'increment' in v) k[f] = (k[f] || 0) + v.increment
                    else if (v && typeof v === 'object' && 'decrement' in v) k[f] = (k[f] || 0) - v.decrement
                    else k[f] = v
                }
                return { ...k }
            },
        },
        debtEntry: { create: a => { st.no.push({ ...a.data }); return a.data } },
        inventoryTransaction: {
            create: a => { st.the.push({ ...a.data }); return a.data },
            findMany: a => st.the.filter(x => x.referenceId === a.where.referenceId && x.type === a.where.type).map(x => ({ ...x })),
        },
    }

    const client = (laTx: boolean): any => new Proxy({}, {
        get: (_t, p: string) => {
            if (p === 'then') return undefined
            if (p === '$transaction') return async (f: any) => {
                if (laTx) throw new Error('giao dịch lồng nhau')
                const truoc = clone({ don: [...st.don.entries()], phieu: st.phieu, khach: st.khach, no: st.no, the: st.the })
                dangGD = true
                try { return await f(client(true)) } catch (e) {
                    st.don = new Map(truoc.don); st.phieu = truoc.phieu; st.khach = truoc.khach; st.no = truoc.no; st.the = truoc.the
                    throw e
                } finally { dangGD = false }
            }
            if (p === '$queryRawUnsafe') return async (sql: string, ...a: any[]) => {
                if (/to_regclass\('"MiiTraHang"'\)/.test(sql)) return [{ co: st.coBangTra }]
                if (/to_regclass/.test(sql)) return [{ co: st.coBang }]
                if (/FROM "MiiSanPham"/.test(sql)) return st.coBang ? st.miiSp.map(clone) : []
                if (/FROM "MiiTraHang"/.test(sql)) {
                    if (!st.coBangTra) throw new Error('relation "MiiTraHang" does not exist')
                    const ds = [...st.tra.values()]
                    if (/"maKhieuNai" = ANY\(\$1/.test(sql)) return ds.filter(r => a[0].includes(r.maKhieuNai)).map(clone)
                    if (/WHERE "sn" = \$1/.test(sql)) return ds.filter(r => r.sn === a[0]).map(clone)
                    if (/upper\("vanDonTra"\) = \$1/.test(sql)) return ds.filter(r => String(r.vanDonTra || '').toUpperCase() === a[0]).map(r => ({ sn: r.sn }))
                    if (/^SELECT \* FROM "MiiTraHang" ORDER BY/.test(sql.trim())) return ds.map(clone)
                }
                throw new Error('SQL đọc lạ: ' + sql.slice(0, 60))
            }
            if (p === '$executeRawUnsafe') return async (sql: string, ...a: any[]) => {
                ghi.push('exec')
                if (dangGD && !laTx) ngoaiGD.push('exec')
                if (/CREATE TABLE IF NOT EXISTS "MiiTraHang"/.test(sql)) st.coBangTra = true
                else if (/CREATE TABLE/.test(sql)) st.coBang = true
                if (/INSERT INTO "MiiTraHang"/.test(sql)) {
                    if (!st.coBangTra) throw new Error('relation "MiiTraHang" does not exist')
                    const moi: any = Object.fromEntries(COT_BANG_TRA.map((c, i) => [c, a[i] ?? null]))
                    // giờ đi qua CSDL dạng chuỗi ISO không có Z (cột timestamp) — đọc lại phải ra đúng thời điểm
                    for (const c of ['khieuNaiLuc', 'hoanTienLuc', 'hangVeLuc', 'hanPhanHoi']) moi[c] = moi[c] ? new Date(`${moi[c]}Z`) : null
                    const cu = st.tra.get(moi.maKhieuNai)
                    const lichSu = !cu ? [{ luc: a[26], trangThai: moi.trangThaiGoc }]
                        : cu.trangThaiGoc !== moi.trangThaiGoc ? [...cu.lichSu, { luc: a[26], trangThai: moi.trangThaiGoc }] : cu.lichSu
                    st.tra.set(moi.maKhieuNai, { ...(cu || {}), ...moi, coTrongTep: true, lichSu })
                }
                if (/UPDATE "MiiTraHang" SET "coTrongTep" = false/.test(sql)) {
                    for (const r of st.tra.values()) if (r.coTrongTep && !a[0].includes(r.maKhieuNai)) r.coTrongTep = false
                }
                st.exec.push(sql.replace(/\s+/g, ' ').slice(0, 80))
                return 0
            }
            const m = mo[p]
            if (!m) throw new Error('model chưa giả: ' + p)
            return new Proxy({}, {
                get: (_x, f: string) => async (a: any) => {
                    if (!m[f]) throw new Error(`chưa giả ${p}.${f}`)
                    if (GHI.test(f)) { ghi.push(`${p}.${f}`); if (dangGD && !laTx) ngoaiGD.push(`${p}.${f}`) }
                    return m[f](a)
                },
            })
        },
    })
    return { sp: client(false), st, ghi, ngoaiGD }
}

function taoPhu(lay: () => M.BangTho[], o: { tonHong?: string; st?: KhoGia; khoaSo?: string | null; khoaSoHong?: boolean; tatDao?: boolean } = {}) {
    const ton: { id: string; delta: number; ly: string }[] = []
    const but: string[] = [], dao: string[] = [], tru: string[] = [], hoan: string[] = [], bao: string[] = []
    const daoTra: [string, string, boolean, boolean][] = [], congCho: string[] = [], baoTra: string[] = []
    const phu: PhuThuocMii = {
        taiTep: async () => ({ ten: 'Tệp thử', suaLuc: null, taiKhoan: { nguon: 'chu-shop', email: null }, bang: lay() }),
        chinhTon: async (_c, productId, _b, delta, reason) => {
            if (o.tonHong === productId) throw new Error('kho thử hỏng')
            ton.push({ id: productId, delta, ly: String(reason) })
        },
        ghiButToan: async (_sp, tx) => { but.push(tx.receiptNumber) },
        daoButToan: async (_sp, soPhieu) => { dao.push(soPhieu) },
        khoMe: { tru: async (_sp, _id, maDon) => { tru.push(maDon) }, hoan: async (_sp, _id, maDon) => { hoan.push(maDon) } },
        baoDonMoi: async (_sp, tieuDe) => { bao.push(tieuDe) },
        daoButToanTra: async (_sp, maDon, soPhieu, x) => { daoTra.push([maDon, soPhieu, x.daoDoanhThu, x.daoGiaVon]); return 1 },
        // y khuôn congKhoKhiHangVeNguyenVen: chỉ phiếu ĐÃ HUỶ mang dấu chờ, chưa dấu đã cộng; cộng đúng thẻ kho xuất của phiếu
        congKhoCho: async (_sp, maDon) => {
            congCho.push(maDon)
            const t = o.st?.phieu.find(p => p.receiptNumber === `ONLINE-${maDon}`)
            const g = String(t?.notes ?? '')
            if (!t || t.status !== 'voided' || !g.includes(DAU_CHO_HANG_VE) || g.includes(DAU_DA_CONG_KHO)) return null
            t.notes = `${g} ${DAU_DA_CONG_KHO}`
            let n = 0
            for (const x of o.st!.the.filter(x => x.referenceId === t.receiptNumber && x.type === 'out')) { ton.push({ id: x.productId, delta: -x.quantity, ly: 'hoan-tien-san' }); n += -x.quantity }
            return { congKho: n, boQua: [] }
        },
        docKhoaSo: async () => { if (o.khoaSoHong) throw new Error('khoá sổ đọc hỏng'); return o.khoaSo ?? null },
        choPhepDaoTra: () => !o.tatDao,
        baoTraHang: async (_sp, tieuDe, noiDung) => { baoTra.push(`${tieuDe} | ${noiDung}`) },
    }
    return { phu, ton, but, dao, tru, hoan, bao, daoTra, congCho, baoTra }
}

const KENH = { id: 'k1', name: M.TEN_KENH_MII, shopId: 'TepThuMiiKhongCo0123456789', syncEnabled: true, lastSyncAt: null }
/** giá tay chủ shop đã nhập từ trước cho mã không có trong bảng giá */
const GIA_TAY = [{ modelId: '9000000007', itemId: null, ten: 'Công lắp thử', phanLoai: '', giaNhap: null, giaChuaVat: null, vat: null, tinhTrang: null, loiGia: null, coTrongBang: false, giaTay: 50000, giaTayLuc: null, giaTayBoi: 'u1', thayLuc: new Date() }]
const SN = (x: string) => `TEST000000000${x}`
const PHIEU = (x: string) => M.maPhieuMii(SN(x))

async function phanF() {
    let tep: M.BangTho[] = [bangSp(), bangDon(donBan1())]
    const { sp, st, ghi, ngoaiGD } = taoKho({ anhXa: ANH_XA, miiSp: GIA_TAY })
    const f = taoPhu(() => tep)
    const chay = (luu: boolean, ghiSo: boolean, baoDonMoi = false) => chayLuotMii(sp, KENH, { luu, ghiSo, nguon: 'thu', baoDonMoi, phu: f.phu, bayGio: new Date(Date.UTC(2026, 10, 30, 3)) })

    // F1 — ĐỌC THỬ: đi hết luồng, KHÔNG ghi gì
    let kq = await chay(false, false)
    ca('F1 đọc thử chạy xong', kq.ok, String(kq.loi))
    ca('F1 đọc thử KHÔNG ghi gì vào CSDL (đơn, bảng giá, nhật ký, phiếu, kho, nợ)', ghi.length === 0 && f.ton.length === 0 && f.bao.length === 0, J(ghi))
    ca('F1 đếm: 8 đơn, 1 dòng dán trùng, 1 dòng mã đơn hỏng', kq.soDon === 8 && kq.trungYHet === 1 && kq.boQua.length === 1, J({ soDon: kq.soDon, trung: kq.trungYHet, boQua: kq.boQua }))
    ca('F1 SẼ lên phiếu 2 đơn (A, E) = 380.000đ giá nhập', kq.seGhi === 2 && kq.tongSeGhi === 380000 && kq.daGhi === 0, J({ seGhi: kq.seGhi, tong: kq.tongSeGhi }))
    ca('F1 1 đơn chờ giao để đóng gói', kq.choGiao === 1)
    const giu = kq.giuLai.map(x => x.sn).sort()
    ca('F1 giữ lại C (thiếu giá + chưa nối), D (VAT), F (chữ lạ), G (hai trạng thái) — KHÔNG giữ H đã huỷ', J(giu) === J([SN('C'), SN('D'), SN('F'), SN('G')]), J(giu))
    ca('F1 mã chưa nối + thiếu giá chỉ có 9000000004 (có số đơn)', J(kq.chuaNoi.map(x => [x.modelId, x.soDon])) === J([['9000000004', 1]]) && J(kq.thieuGia.map(x => x.modelId)) === J(['9000000004']), J({ chuaNoi: kq.chuaNoi, thieuGia: kq.thieuGia }))
    ca('F1 đếm theo trạng thái', kq.theoTrangThai.SHIPPED === 2 && kq.theoTrangThai.READY_TO_SHIP === 1 && kq.theoTrangThai.DELIVERED === 1
        && kq.theoTrangThai.COMPLETED === 1 && kq.theoTrangThai.CANCELLED === 1 && kq.theoTrangThai.KHAC === 2, J(kq.theoTrangThai))
    ca('F1 báo trang đã dùng', kq.bang.sanPham === '1. Danh sách sản phẩm' && kq.bang.donHang === '4. Danh sách đơn hàng')

    // F2 — LƯU ĐƠN, chưa ghi sổ
    kq = await chay(true, false, true)
    ca('F2 lưu 6 đơn (A B C D E H); đơn chưa rõ trạng thái (F, G) KHÔNG lưu', kq.ok && kq.donMoi === 6 && st.don.size === 6 && ![...st.don.values()].some(d => d.orderNumber === M.maDonMii(SN('F')) || d.orderNumber === M.maDonMii(SN('G'))), J({ ok: kq.ok, loi: kq.loi, donMoi: kq.donMoi }))
    ca('F2 chưa bật ghi sổ ⇒ không phiếu, không trừ kho, không nợ', !ghi.includes('transaction.create') && f.ton.length === 0 && !st.no.length && kq.daGhi === 0 && kq.seGhi === 2)
    const dA = [...st.don.values()].find(d => d.orderNumber === M.maDonMii(SN('A')))
    ca('F2 đơn lưu đúng: platform mii, người mua S-Retail, giá nhập, ngày đặt, không phí sàn', dA?.platform === 'mii' && dA.customerName === M.TEN_NGUOI_MUA_MII && dA.total === 290000
        && dA.platformFee === 0 && dA.status === 'SHIPPED' && new Date(dA.createdAt).getTime() === vn(2026, 11, 24, 9).getTime() && dA.externalOrderId === SN('A') && dA.channelId === 'k1', J(dA && { p: dA.platform, t: dA.total, s: dA.status }))
    ca('F2 dòng hàng nối mặt hàng kho + giá nhập', J(dA?.items.map((i: any) => [i.productId, i.quantity, i.unitPrice])) === J([['p1', 1, 120000], ['p2', 2, 85000]]))
    ca('F2 ghi chú: tiền người mua trả để xem, không phải doanh thu', /Người mua trả Shopee/.test(String(dA?.note)))
    const dC = [...st.don.values()].find(d => d.orderNumber === M.maDonMii(SN('C')))
    ca('F2 đơn bị giữ vẫn lưu (để chủ shop thấy), dòng chưa nối để trống hàng kho', dC?.status === 'DELIVERED' && dC.items[0].productId === null && dC.items[0].unitPrice === 0)
    ca('F2 thông báo MỘT lần cho đơn chờ giao mới', f.bao.length === 1 && /1 đơn Shopee MII mới/.test(f.bao[0]), J(f.bao))
    ca('F2 lưu bảng giá + mã chỉ thấy trong đơn + nhật ký lượt', st.exec.some(s => /INSERT INTO "MiiSanPham"/.test(s)) && st.exec.some(s => /"coTrongBang" = false/.test(s)) && st.exec.some(s => /INSERT INTO "MiiLuotDoc"/.test(s)), J(st.exec))

    // F3 — GHI SỔ
    kq = await chay(true, true)
    ca('F3 lên phiếu 2 đơn = 380.000đ', kq.ok && kq.daGhi === 2 && kq.tongDaGhi === 380000 && !kq.loiGhi.length && kq.donMoi === 0 && kq.capNhat === 0, J({ ok: kq.ok, daGhi: kq.daGhi, loiGhi: kq.loiGhi, capNhat: kq.capNhat }))
    const pA = st.phieu.find(p => p.receiptNumber === PHIEU('A'))
    ca('F3 phiếu A: bán CHỊU (partial, chưa thu đồng nào, không thanh toán), giá nhập, thuế 0', pA?.status === 'partial' && pA.amountReceived === 0 && pA.total === 290000 && pA.tax === 0
        && pA.channel === 'online' && pA.customerName === M.TEN_KHACH_MII && !pA.payments.length, J(pA && { s: pA.status, r: pA.amountReceived, t: pA.total }))
    ca('F3 ngày phiếu = lúc bàn giao ĐVVC (cả transactionDate lẫn createdAt — báo cáo lọc theo hai trường)', new Date(pA?.transactionDate).getTime() === vn(2026, 11, 25, 10).getTime() && new Date(pA?.createdAt).getTime() === vn(2026, 11, 25, 10).getTime())
    const pE = st.phieu.find(p => p.receiptNumber === PHIEU('E'))
    ca('F3 phiếu E: dòng dịch vụ (giá tay) + dòng mã gộp (SL 1, trừ kho 6)', J(pE?.items.map((i: any) => [i.productId, i.quantity, i.baseQuantity, i.unitPrice])) === J([['p5', 1, 1, 50000], ['p7', 1, 6, 40000]]), J(pE?.items))
    ca('F3 trừ kho đúng: p1 −1, p2 −2, p7 −6; dịch vụ KHÔNG trừ', J(f.ton.map(x => [x.id, x.delta])) === J([['p1', -1], ['p2', -2], ['p7', -6]]), J(f.ton))
    ca('F3 thẻ kho xuất số ÂM, gắn số phiếu, loại sale', st.the.length === 3 && st.the.every(x => x.type === 'out' && x.quantity < 0 && x.referenceType === 'sale' && /^ONLINE-MII-/.test(x.referenceId)))
    const k = st.khach[0]
    ca('F3 khách S-Retail tự tạo MỘT lần, nợ 380.000đ, 2 đơn', st.khach.length === 1 && k?.code === 'SRETAIL' && k.name === M.TEN_KHACH_MII && k.debt === 380000 && k.totalOrders === 2 && k.totalPurchases === 380000, J(st.khach))
    ca('F3 sổ nợ: 2 dòng "Nợ từ HĐ <số phiếu>", số dư lũy kế', J(st.no.map(n => [n.type, n.amount, n.description, n.balance])) === J([['debt', 290000, `Nợ từ HĐ ${PHIEU('A')}`, 290000], ['debt', 90000, `Nợ từ HĐ ${PHIEU('E')}`, 380000]]), J(st.no))
    ca('F3 bút toán + kho mẹ sau khi ghi', J(f.but) === J([PHIEU('A'), PHIEU('E')]) && J(f.tru) === J([M.maDonMii(SN('A')), M.maDonMii(SN('E'))]))
    ca('F3 đơn đã trừ kho được đánh dấu', [...st.don.values()].filter(d => d.stockDeducted).length === 2)
    ca('F3 mọi lệnh ghi lúc lên phiếu đi qua client GIAO DỊCH', ngoaiGD.length === 0, J(ngoaiGD))

    // F4 — chạy lại: không ghi trùng
    const soPhieu = st.phieu.length, soTon = f.ton.length, soNo = st.no.length
    kq = await chay(true, true)
    ca('F4 chạy lại cùng tệp: không phiếu mới, không trừ kho, không nợ thêm, không cập nhật', kq.ok && kq.daGhi === 0 && kq.seGhi === 0 && kq.capNhat === 0 && st.phieu.length === soPhieu && f.ton.length === soTon && st.no.length === soNo && st.khach[0]?.debt === 380000, J({ daGhi: kq.daGhi, seGhi: kq.seGhi, capNhat: kq.capNhat }))

    // F5 — tệp bản 2: A huỷ, B sang Đang giao, E đổi dòng (đã ghi)
    tep = [bangSp(), bangDon(donBan1().map(r => {
        if (r[0] === SN('A')) return dDon(SN('A'), 'Đã hủy', r[15], r[13], { giaoLuc: GIAO_A })
        if (r[0] === SN('B')) return dDon(SN('B'), 'Đang giao', '9000000003', 1, { giaoLuc: '2026-11-29 14:00' })
        if (r[0] === SN('E') && r[15] === '9000000008') return dDon(SN('E'), 'Đang giao', '9000000008', 2, { giaoLuc: GIAO_E })
        return r
    }))]
    kq = await chay(true, true)
    const pA2 = st.phieu.find(p => p.receiptNumber === PHIEU('A'))
    ca('F5 tệp báo huỷ đơn đã ghi ⇒ huỷ phiếu (voided)', kq.ok && kq.daHuy === 1 && pA2?.status === 'voided' && /Huỷ tự động/.test(String(pA2?.notes)), J({ daHuy: kq.daHuy, loiGhi: kq.loiGhi }))
    ca('F5 trả kho ĐÚNG số thẻ kho đã xuất (p1 +1, p2 +2) + thẻ kho nhập', J(f.ton.slice(soTon).filter(x => x.delta > 0).map(x => [x.id, x.delta])) === J([['p1', 1], ['p2', 2]]) && st.the.filter(x => x.type === 'in').length === 2)
    ca('F5 xoá nợ phiếu huỷ + dòng sổ nợ "Hủy đơn … - xóa nợ"', st.no.some(n => n.type === 'return' && n.amount === 290000 && n.description === `Hủy đơn ${PHIEU('A')} - xóa nợ`))
    ca('F5 B sang Đang giao ⇒ lên phiếu theo giá đã lưu lúc đơn về', kq.daGhi === 1 && kq.tongDaGhi === 95000 && st.phieu.some(p => p.receiptNumber === PHIEU('B') && p.total === 95000))
    ca('F5 nợ khách = 380.000 − 290.000 + 95.000', st.khach[0]?.debt === 185000, String(st.khach[0]?.debt))
    ca('F5 đảo bút toán + hoàn kho mẹ đơn huỷ', J(f.dao) === J([PHIEU('A')]) && J(f.hoan) === J([M.maDonMii(SN('A'))]))
    const dA2 = [...st.don.values()].find(d => d.orderNumber === M.maDonMii(SN('A')))
    ca('F5 đơn huỷ: trạng thái CANCELLED, bỏ dấu đã trừ kho', dA2?.status === 'CANCELLED' && dA2.stockDeducted === false)
    const dE2 = [...st.don.values()].find(d => d.orderNumber === M.maDonMii(SN('E')))
    ca('F5 đơn ĐÃ ghi mà tệp đổi dòng ⇒ CHỈ BÁO, không sửa phiếu / dòng đơn', kq.lechSauGhi.length === 1 && kq.lechSauGhi[0].sn === SN('E') && dE2?.items.find((i: any) => i.externalItemId === '9000000008')?.quantity === 1 && st.phieu.find(p => p.receiptNumber === PHIEU('E'))?.total === 90000, J(kq.lechSauGhi))
    ca('F5 mọi lệnh ghi lúc huỷ phiếu đi qua client giao dịch', ngoaiGD.length === 0, J(ngoaiGD))

    // F5b — chạy lại bản 2: không huỷ lần hai
    const soTon2 = f.ton.length, soNo2 = st.no.length
    kq = await chay(true, true)
    ca('F5b chạy lại: không huỷ / trả kho / xoá nợ lần hai', kq.ok && kq.daHuy === 0 && kq.seHuy === 0 && f.ton.length === soTon2 && st.no.length === soNo2 && st.khach[0]?.debt === 185000 && f.dao.length === 1)

    // F5c — hai đường cùng huỷ (nút Huỷ phiếu ở Giao dịch / đảo đơn chung + tệp báo huỷ): giành trạng thái ⇒ một lần
    {
        const dA = [...st.don.values()].find(d => d.orderNumber === M.maDonMii(SN('A')))
        const r = await huyDonMii(sp, SN('A'), dA?.id ?? 'khong-co', { userId: 'u1', phu: f.phu })
        ca('F5c gọi huỷ lần hai thẳng vào lối huỷ ⇒ không trả kho / xoá nợ / đảo bút toán thêm', !r.daHuy && /đã ở trạng thái voided/.test(String(r.lyDo))
            && f.ton.length === soTon2 && st.no.length === soNo2 && f.dao.length === 1 && st.khach[0]?.debt === 185000, J(r))
    }

    // F6 — tệp bản 3: E (đã ghi) lùi về Chờ giao hàng
    tep = [bangSp(), bangDon(donBan1().map(r => r[0] === SN('E') ? dDon(SN('E'), 'Chờ giao hàng', r[15], r[13]) : (r[0] === SN('A') ? dDon(SN('A'), 'Đã hủy', r[15], r[13], { giaoLuc: GIAO_A }) : r)))]
    kq = await chay(true, true)
    ca('F6 đơn đã ghi lùi về «Chờ giao hàng» ⇒ CHỈ BÁO, không huỷ phiếu', kq.ok && kq.lui.some(x => x.sn === SN('E')) && st.phieu.find(p => p.receiptNumber === PHIEU('E'))?.status === 'partial' && kq.daHuy === 0)

    // F7 — P2002: một lượt khác vừa ghi cùng số phiếu ⇒ cuộn lại cả giao dịch
    {
        const t2 = taoKho({ anhXa: ANH_XA, miiSp: GIA_TAY, p2002: [PHIEU('A')] })
        const f2 = taoPhu(() => [bangSp(), bangDon(donBan1())])
        const r = await chayLuotMii(t2.sp, KENH, { luu: true, ghiSo: true, nguon: 'thu', phu: f2.phu })
        ca('F7 trùng số phiếu ⇒ báo "phiếu đã có", KHÔNG trừ kho / nợ cho đơn đó', r.ok && r.loiGhi.some(x => x.sn === SN('A') && /phiếu đã có/.test(x.loi)) && !f2.ton.some(x => x.id === 'p1' || x.id === 'p2') && r.daGhi === 1, J(r.loiGhi))
        ca('F7 đơn kia vẫn ghi bình thường; nợ chỉ của đơn đó', t2.st.khach[0]?.debt === 90000 && J(f2.but) === J([PHIEU('E')]))
        const dA3 = [...t2.st.don.values()].find(d => d.orderNumber === M.maDonMii(SN('A')))
        ca('F7 đơn hỏng không bị đánh dấu đã trừ kho', dA3?.stockDeducted === false)
    }

    // F8 — lỗi giữa chừng (trừ kho hỏng) ⇒ cả phiếu + nợ cuộn lại
    {
        const t3 = taoKho({ anhXa: ANH_XA, miiSp: GIA_TAY })
        const f3 = taoPhu(() => [bangSp(), bangDon(donBan1())], { tonHong: 'p2' })
        const r = await chayLuotMii(t3.sp, KENH, { luu: true, ghiSo: true, nguon: 'thu', phu: f3.phu })
        ca('F8 lỗi giữa chừng ⇒ không còn phiếu A, không nợ A, đơn A chưa trừ kho; lỗi nêu nguyên văn', r.ok && !t3.st.phieu.some(p => p.receiptNumber === PHIEU('A'))
            && t3.st.khach[0]?.debt === 90000 && [...t3.st.don.values()].find(d => d.orderNumber === M.maDonMii(SN('A')))?.stockDeducted === false
            && r.loiGhi.some(x => x.sn === SN('A') && /kho thử hỏng/.test(x.loi)) && !f3.but.includes(PHIEU('A')), J({ loiGhi: r.loiGhi, debt: t3.st.khach[0]?.debt }))
    }

    // F8b — đơn đã bị trừ kho bởi đường khác (cờ stockDeducted đã bật) ⇒ lên phiếu nhưng KHÔNG trừ kho lần hai
    {
        const t7 = taoKho({ anhXa: ANH_XA, miiSp: GIA_TAY })
        const f7 = taoPhu(() => [bangSp(), bangDon(donBan1())])
        await chayLuotMii(t7.sp, KENH, { luu: true, ghiSo: false, nguon: 'thu', phu: f7.phu })
        const dE = [...t7.st.don.values()].find(d => d.orderNumber === M.maDonMii(SN('E')))
        dE.stockDeducted = true
        const r = await chayLuotMii(t7.sp, KENH, { luu: true, ghiSo: true, nguon: 'thu', phu: f7.phu })
        ca('F8b cờ đã trừ kho giành được mới trừ: E có phiếu + nợ nhưng không trừ p7', r.daGhi === 2 && t7.st.phieu.some(p => p.receiptNumber === PHIEU('E'))
            && !f7.ton.some(x => x.id === 'p7') && f7.ton.some(x => x.id === 'p1') && t7.st.khach[0]?.debt === 380000, J(f7.ton))
    }

    // F9 — tệp hỏng / thiếu trang
    {
        const t4 = taoKho()
        const r = await chayLuotMii(t4.sp, KENH, { luu: false, ghiSo: false, nguon: 'thu', phu: taoPhu(() => [bangSp()]).phu })
        ca('F9 không có trang đơn hàng ⇒ lỗi rõ, mã thieu-tab-don', !r.ok && r.maLoi === 'thieu-tab-don' && /trang đơn hàng/.test(String(r.loi)))
        const r2 = await chayLuotMii(t4.sp, null, { luu: false, ghiSo: false, nguon: 'thu', phu: taoPhu(() => []).phu })
        ca('F9 không có link tệp ⇒ lỗi thieu-link', !r2.ok && r2.maLoi === 'thieu-link')
        const r3 = await chayLuotMii(t4.sp, KENH, { luu: false, ghiSo: false, nguon: 'thu', phu: taoPhu(() => [bangDon(donBan1())]).phu })
        ca('F9 thiếu trang bảng giá ⇒ vẫn đọc đơn nhưng giữ hết vì thiếu giá', r3.ok && r3.seGhi === 0 && /bảng giá/.test(r3.boQua.join()) && r3.thieuGia.length > 0)
        const r4 = await chayLuotMii(t4.sp, KENH, { luu: true, ghiSo: true, nguon: 'thu', phu: { ...taoPhu(() => []).phu, taiTep: async () => { throw new Error('Google 404: File not found') } } })
        ca('F9 lỗi tải tệp ⇒ lượt hỏng có lời Google nguyên văn, không ghi đơn', !r4.ok && /File not found/.test(String(r4.loi)) && t4.st.don.size === 0)
    }

    // F10 — ghi sổ cần cờ lưu: ghiSo mà luu:false thì vẫn chỉ đọc
    {
        const t5 = taoKho({ anhXa: ANH_XA, miiSp: GIA_TAY })
        const r = await chayLuotMii(t5.sp, KENH, { luu: false, ghiSo: true, nguon: 'thu', phu: taoPhu(() => [bangSp(), bangDon(donBan1())]).phu })
        ca('F10 ghiSo mà không luu ⇒ không ghi gì', r.ok && !r.ghiSo && t5.ghi.length === 0 && r.daGhi === 0)
    }

    // F11 — giành lượt (khoá trên CSDL bằng lastSyncAt)
    {
        const t6 = taoKho()
        t6.st.kenh.set('k1', { id: 'k1', lastSyncAt: null })
        const bay = new Date(Date.UTC(2026, 10, 30, 3))
        const l1 = await gianhLuotMii(t6.sp, { id: 'k1', lastSyncAt: null }, 50, bay)
        const l2 = await gianhLuotMii(t6.sp, { id: 'k1', lastSyncAt: null }, 50, bay)   // bản thứ hai cầm bản đọc CŨ
        const l3 = await gianhLuotMii(t6.sp, { id: 'k1', lastSyncAt: bay }, 50, new Date(bay.getTime() + 49 * 60_000))
        const l4 = await gianhLuotMii(t6.sp, { id: 'k1', lastSyncAt: bay }, 50, new Date(bay.getTime() + 51 * 60_000))
        ca('F11 hai bản cùng giành ⇒ chỉ một bản được; chưa đủ 50 phút ⇒ không; đủ ⇒ được', l1 && !l2 && !l3 && l4, J([l1, l2, l3, l4]))
    }

    // F12 — ĐÃ GÓI (chủ shop 30/11/2026: "các đơn đã có mã vận đơn thì là đã gói"): phân loại, CHƯA lên phiếu, chỉ báo đơn chưa gói
    {
        const t8 = taoKho({ anhXa: ANH_XA, miiSp: GIA_TAY })
        const VD = (x: string) => `SPXVNTHU0000${x}`
        const tepG = (q: string, p = 'Chờ giao hàng', giaoP: string | null = null): M.BangTho[] => [bangSp(), bangDon([TIEU_DE_DON,
            dDon(SN('P'), p, '9000000001', 1, { vanDon: VD('P'), giaoLuc: giaoP }),
            dDon(SN('Q'), 'Chờ giao hàng', '9000000002', 1, { vanDon: q }),
            dDon(SN('R'), 'Chờ giao hàng', '9000000003', 1, { vanDon: 'chưa có' }),
        ])]
        let tep8 = tepG('')
        const f8 = taoPhu(() => tep8)
        const chay8 = () => chayLuotMii(t8.sp, KENH, { luu: true, ghiSo: true, nguon: 'thu', baoDonMoi: true, phu: f8.phu, bayGio: new Date(Date.UTC(2026, 10, 30, 3)) })
        const don8 = (x: string) => [...t8.st.don.values()].find(d => d.orderNumber === M.maDonMii(SN(x)))
        let r = await chay8()
        ca('F12 có mã vận đơn ⇒ lưu «Đã gói» (PROCESSED) kèm mã; chưa có / ô ghi chữ ⇒ «Chưa gói», không lưu chữ làm mã', r.ok && don8('P')?.status === 'PROCESSED' && don8('P')?.trackingNumber === VD('P')
            && don8('Q')?.status === 'READY_TO_SHIP' && don8('R')?.status === 'READY_TO_SHIP' && don8('R')?.trackingNumber === null, J({ loi: r.loi, P: don8('P')?.status, Q: don8('Q')?.status, R: don8('R')?.trackingNumber }))
        ca('F12 đã gói CHƯA lên phiếu, không trừ kho, không nợ; vẫn đếm là chờ giao', r.daGhi === 0 && r.seGhi === 0 && !t8.st.phieu.length && !f8.ton.length && !t8.st.no.length && r.choGiao === 3 && !r.giuLai.length, J({ daGhi: r.daGhi, seGhi: r.seGhi, choGiao: r.choGiao }))
        ca('F12 đếm theo trạng thái tách đã gói / chưa gói', r.theoTrangThai.PROCESSED === 1 && r.theoTrangThai.READY_TO_SHIP === 2, J(r.theoTrangThai))
        ca('F12 báo đơn mới CHỈ đếm đơn chưa gói', f8.bao.length === 1 && f8.bao[0] === '🛒 2 đơn Shopee MII mới chưa gói', J(f8.bao))
        // lượt 2: Q có mã vận đơn ⇒ sang đã gói, không lên phiếu, không báo lại
        tep8 = tepG('GHNTHUQQ')
        r = await chay8()
        ca('F12 đơn chưa gói có mã vận đơn ⇒ cập nhật sang «Đã gói», không lên phiếu, không báo lại', r.ok && r.capNhat === 1 && don8('Q')?.status === 'PROCESSED' && don8('Q')?.trackingNumber === 'GHNTHUQQ'
            && r.daGhi === 0 && !t8.st.phieu.length && f8.bao.length === 1, J({ capNhat: r.capNhat, Q: don8('Q')?.status }))
        // lượt 3: P bàn giao ĐVVC ⇒ lên phiếu như mọi đơn «Đang giao»
        tep8 = tepG('GHNTHUQQ', 'Đang giao', '2026-11-30 09:00')
        r = await chay8()
        ca('F12 đơn đã gói sang «Đang giao» ⇒ lên phiếu theo giờ bàn giao, trừ kho', r.daGhi === 1 && don8('P')?.status === 'SHIPPED'
            && t8.st.phieu.some(p => p.receiptNumber === PHIEU('P') && new Date(p.transactionDate).getTime() === vn(2026, 11, 30, 9).getTime())
            && J(f8.ton.map(x => [x.id, x.delta])) === J([['p1', -1]]), J({ daGhi: r.daGhi, loiGhi: r.loiGhi, ton: f8.ton }))
        // lượt 4: P (đã lên phiếu) lùi về «Chờ giao hàng» còn mã vận đơn ⇒ CHỈ BÁO
        tep8 = tepG('GHNTHUQQ')
        r = await chay8()
        ca('F12 đơn đã lên phiếu lùi về «Chờ giao hàng» có mã ⇒ báo lùi, không huỷ phiếu', r.ok && r.lui.some(x => x.sn === SN('P'))
            && t8.st.phieu.find(p => p.receiptNumber === PHIEU('P'))?.status === 'partial' && r.daHuy === 0, J(r.lui))
    }

    // F13 — hai chữ đo thêm tối 30/11/2026 trên tệp thật: «Chờ xác nhận» (UNPAID) lưu để thấy đơn nhưng KHÔNG ghi sổ, KHÔNG báo
    //        đi gói — sang «Chờ giao hàng» mới báo; «Hoàn thành» lên phiếu như mọi đơn đã bàn giao; đơn đã ghi lùi về
    //        «Chờ xác nhận» ⇒ chỉ báo lùi
    {
        const t9 = taoKho({ anhXa: ANH_XA, miiSp: GIA_TAY })
        const tepX = (s: string, t: string): M.BangTho[] => [bangSp(), bangDon([TIEU_DE_DON,
            dDon(SN('S'), s, '9000000001', 1, { vanDon: '' }),
            dDon(SN('T'), t, '9000000001', 1, { vanDon: 'SPXVNTHU0000T', giaoLuc: '2026-11-29 10:00' }),
        ])]
        let tep9 = tepX('Chờ xác nhận', 'Hoàn thành')
        const f9 = taoPhu(() => tep9)
        const chay9 = () => chayLuotMii(t9.sp, KENH, { luu: true, ghiSo: true, nguon: 'thu', baoDonMoi: true, phu: f9.phu, bayGio: new Date(Date.UTC(2026, 10, 30, 3)) })
        const don9 = (x: string) => [...t9.st.don.values()].find(d => d.orderNumber === M.maDonMii(SN(x)))
        let r = await chay9()
        ca('F13 «Chờ xác nhận» ⇒ lưu UNPAID, không phiếu, không đếm chờ giao, không giữ lại, không báo đi gói', r.ok && don9('S')?.status === 'UNPAID'
            && !t9.st.phieu.some(p => p.receiptNumber === PHIEU('S')) && r.choGiao === 0 && !r.giuLai.length && !f9.bao.length, J({ loi: r.loi, S: don9('S')?.status, choGiao: r.choGiao, giuLai: r.giuLai, bao: f9.bao }))
        ca('F13 «Hoàn thành» ⇒ COMPLETED, lên phiếu theo giờ bàn giao, trừ kho', r.daGhi === 1 && don9('T')?.status === 'COMPLETED'
            && t9.st.phieu.some(p => p.receiptNumber === PHIEU('T') && new Date(p.transactionDate).getTime() === vn(2026, 11, 29, 10).getTime())
            && J(f9.ton.map(x => [x.id, x.delta])) === J([['p1', -1]]), J({ T: don9('T')?.status, daGhi: r.daGhi, loiGhi: r.loiGhi, ton: f9.ton }))
        ca('F13 lượt đọc không còn «chữ lạ»', r.theoTrangThai.UNPAID === 1 && r.theoTrangThai.COMPLETED === 1 && !('KHAC' in r.theoTrangThai), J(r.theoTrangThai))
        // lượt 2: S sang «Chờ giao hàng» chưa có mã ⇒ lúc này mới cần đi gói
        tep9 = tepX('Chờ giao hàng', 'Hoàn thành')
        r = await chay9()
        ca('F13 chờ xác nhận ⇒ chờ giao hàng: thành «Chưa gói» + báo đi gói', r.ok && don9('S')?.status === 'READY_TO_SHIP' && r.choGiao === 1
            && f9.bao.length === 1 && f9.bao[0] === '🛒 1 đơn Shopee MII mới chưa gói', J({ S: don9('S')?.status, bao: f9.bao }))
        r = await chay9()
        ca('F13 đọc lại cùng tệp không báo lần nữa, không ghi thêm', r.ok && f9.bao.length === 1 && r.daGhi === 0 && t9.st.phieu.length === 1, J({ bao: f9.bao, daGhi: r.daGhi }))
        // lượt 4: T (đã lên phiếu) lùi về «Chờ xác nhận» ⇒ CHỈ BÁO lùi, phiếu giữ nguyên
        tep9 = tepX('Chờ giao hàng', 'Chờ xác nhận')
        r = await chay9()
        ca('F13 đơn đã lên phiếu lùi về «Chờ xác nhận» ⇒ báo lùi, không huỷ phiếu', r.ok && r.lui.some(x => x.sn === SN('T'))
            && t9.st.phieu.find(p => p.receiptNumber === PHIEU('T'))?.status === 'partial' && r.daHuy === 0, J(r.lui))
    }
}

// ─── G. Tab «5. Trả hàng hoàn tiền» — phần thuần (07/12/2026) ────────────────────
const TIEU_DE_TRA = ['NCC ghi chú', 'Kho hàng', 'Mã số khiếu nại', 'Mã đơn hàng', 'Ngày đặt hàng', 'Người Mua', 'Tên sản phẩm', 'Phân loại hàng',
    'Đơn Giá', 'Thời gian khiếu nại', 'Trạng thái Trả hàng/Hoàn tiền', 'Trả hàng/Hoàn tiền toàn bộ Đơn Hàng?', 'Số lượng Hoàn', 'Phương án',
    'Lí do Trả hàng/Hoàn tiền', 'Ghi chú của Người mua khi trả hàng', 'Tổng số tiền Hoàn trả', 'Thời gian hoàn tiền', 'Đơn vị vận chuyển trả hàng',
    'Mã vận đơn trả hàng', 'Trạng thái trả hàng', 'Thời gian hoàn trả hàng thành công', 'Người Bán cần phản hồi trước', 'Lí Do Khiếu Nại',
    'Đơn vị vận chuyển giao hàng', 'Mã vận đơn giao hàng', 'Tổng Giá Trị', 'Trạng thái xử lý khiếu nại']
interface TuyTra { luc?: string; toanBo?: string; sl?: unknown; lyDo?: string | null; ghiChuKhach?: string | null; tien?: unknown; hoanLuc?: string | null; vanDonTra?: string | null; veLuc?: string | null; han?: string | null }
const KN = (x: string) => `TESTKN00000000${x}`
const VDT = (x: string) => `SPXVNTRA0000${x}`
const dTra = (kn: string, sn: string, trangThai: string, phuongAn: string, x: TuyTra = {}) => [
    null, 'Kho thử', kn, sn, '2026-11-24 09:00', 'nguoi_mua_thu', 'Hàng thử', '', '150,000', x.luc ?? '2026-12-01 10:00', trangThai,
    x.toanBo ?? 'Toàn bộ đơn hàng', x.sl ?? 1, phuongAn, x.lyDo ?? 'Hàng lỗi, không hoạt động', x.ghiChuKhach ?? null, x.tien ?? '150,000',
    x.hoanLuc ?? null, x.vanDonTra ? 'ĐVVC thử' : null, x.vanDonTra ?? null, 'Không', x.veLuc ?? null, x.han ?? null, null,
    'ĐVVC thử', 'VDTHU0001', '150,000', null,
]
/** dòng 1 trống, tiêu đề ở dòng 2 — như tệp thật */
const bangTra = (dong: unknown[][]): M.BangTho => ({ ten: '5. Trả hàng hoàn tiền', dong: [[null], TIEU_DE_TRA, ...dong] })
const DANG_TRA = 'Người mua đang trả hàng', VE_ROI = 'Chờ bạn xác nhận hàng trả về', HOAN_XONG = 'Đã hoàn tiền cho Người mua', KHACH_HUY = 'Yêu cầu của Người mua đã hủy'
const PA_TRA = 'Trả hàng & Hoàn tiền', PA_HOAN = 'Hoàn tiền ngay'

function phanG() {
    const tt: [unknown, M.TrangThaiTraMii][] = [
        [DANG_TRA, 'DANG_TRA'], ['  chờ bạn xác nhận hàng trả về ', 'HANG_DA_VE'], [HOAN_XONG, 'DA_HOAN_TIEN'], [KHACH_HUY, 'DA_HUY'],
        ['Yêu cầu của Người mua đã huỷ', 'DA_HUY'], ['Đang khiếu nại', 'KHAC'], ['', 'KHAC'], [null, 'KHAC'],
    ]
    for (const [v, mong] of tt) ca(`G1 trangThaiTraMii(${J(v)}) = ${mong}`, M.trangThaiTraMii(v) === mong, M.trangThaiTraMii(v))
    const pa: [unknown, M.PhuongAnTraMii | null][] = [[PA_TRA, 'TRA_HANG'], ['Trả hàng và hoàn tiền', 'TRA_HANG'], ['Trả hàng&Hoàn tiền', 'TRA_HANG'], [PA_HOAN, 'HOAN_TIEN'], ['Đổi hàng', null], ['', null]]
    for (const [v, mong] of pa) ca(`G1 phuongAnTraMii(${J(v)}) = ${mong}`, M.phuongAnTraMii(v) === mong, String(M.phuongAnTraMii(v)))
    ca('G1 tab đơn: «Đã nhận được hàng» ⇒ COMPLETED (chữ mới đo 07/12/2026)', M.trangThaiMii('Đã nhận được hàng') === 'COMPLETED')

    const tTra = M.timBang([bangSp(), bangDon(donBan1()), bangTra([])], M.BAT_BUOC_TRA)
    ca('G2 nhận trang trả hàng, tiêu đề ở DÒNG 2', tTra?.ten === '5. Trả hàng hoàn tiền' && tTra.tieuDe === 1, J(tTra && { ten: tTra.ten, tieuDe: tTra.tieuDe }))
    ca('G2 trang trả hàng không bị nhận là trang đơn và ngược lại', M.timBang([bangTra([])], M.BAT_BUOC_DON) === null && M.timBang([bangDon(donBan1())], M.BAT_BUOC_TRA) === null)

    const r = M.docBangTraHang(M.timBang([bangTra([
        dTra(KN('A'), SN('J'), DANG_TRA, PA_TRA, { vanDonTra: ' spxvntra0000j ', luc: '2026-12-01 10:00' }),
        dTra(KN('B'), SN('K'), HOAN_XONG, PA_HOAN, { tien: 0, hoanLuc: '2026-12-02 08:00', vanDonTra: 'chưa có', lyDo: 'Không còn nhu cầu', ghiChuKhach: 'đổi ý' }),
        dTra('kn-hỏng', SN('X'), DANG_TRA, PA_TRA),
        dTra(KN('C'), 'abc', DANG_TRA, PA_TRA),
        [null, null, null],
        dTra(KN('D'), SN('L'), VE_ROI, PA_TRA, { veLuc: '2026-12-03 15:00', han: '2026-12-05 15:00', toanBo: 'Một phần', sl: '2' }),
        dTra(KN('A'), SN('J'), VE_ROI, PA_TRA, { vanDonTra: VDT('J'), veLuc: '2026-12-04 09:00' }),   // dán lại dòng A ⇒ lấy dòng sau
    ])], M.BAT_BUOC_TRA)!)
    const v = (k: string) => r.vu.find(x => x.maKhieuNai === k)
    ca('G3 đọc 3 khiếu nại; mã khiếu nại / mã đơn hỏng bỏ qua kèm số dòng; trùng mã lấy dòng SAU', r.vu.length === 3 && r.boQua.length === 3
        && r.boQua.some(x => /dòng 5:.*mã khiếu nại/.test(x)) && r.boQua.some(x => /dòng 6:.*mã đơn/.test(x)) && r.boQua.some(x => /trùng dòng 3/.test(x)), J(r.boQua))
    const a = v(KN('A'))!
    ca('G3 trùng mã: trạng thái + vận đơn trả + giờ kiện về của dòng sau', a?.trangThai === 'HANG_DA_VE' && a.vanDonTra === VDT('J') && a.hangVeLuc?.getTime() === vn(2026, 12, 4, 9).getTime(), J(a && { tt: a.trangThai, vd: a.vanDonTra }))
    const b = v(KN('B'))
    ca('G3 «Hoàn tiền ngay»: tiền hoàn 0, ô vận đơn ghi chữ ⇒ null, giờ hoàn tiền giờ VN, lý do + ghi chú khách', b?.phuongAn === 'HOAN_TIEN' && b.tienHoan === 0 && b.vanDonTra === null
        && b.hoanTienLuc?.getTime() === vn(2026, 12, 2, 8).getTime() && b.lyDo === 'Không còn nhu cầu' && b.ghiChuKhach === 'đổi ý', J(b))
    const d = v(KN('D'))
    ca('G3 «Một phần» ⇒ toanBo false (giữ chữ gốc), số lượng 2, hạn phản hồi', d?.toanBo === false && d.toanBoGoc === 'Một phần' && d.soLuong === 2 && d.hanPhanHoi?.getTime() === vn(2026, 12, 5, 15).getTime(), J(d))
    ca('G3 «Toàn bộ đơn hàng» ⇒ true; ô trống ⇒ null', a.toanBo === true
        && M.docBangTraHang(M.timBang([bangTra([dTra(KN('E'), SN('M'), DANG_TRA, PA_TRA, { toanBo: '' })])], M.BAT_BUOC_TRA)!).vu[0]?.toanBo === null)

    const mk = (kn: string, t: string, luc: string | null, soDong: number): M.VuTraMii =>
        ({ ...a, maKhieuNai: kn, trangThai: M.trangThaiTraMii(t), trangThaiGoc: t, khieuNaiLuc: luc ? M.docNgayVN(luc) : null, soDong })
    ca('G4 khiếu nại khách đã huỷ + khiếu nại mở lại ⇒ lấy cái còn mở (dù mở trước)', M.vuDaiDien([mk('K1', KHACH_HUY, '2026-12-03 10:00', 3), mk('K2', DANG_TRA, '2026-12-02 10:00', 4)])?.maKhieuNai === 'K2')
    ca('G4 hai cái còn mở ⇒ cái MỞ SAU CÙNG', M.vuDaiDien([mk('K1', DANG_TRA, '2026-12-03 10:00', 3), mk('K2', HOAN_XONG, '2026-12-01 10:00', 4)])?.maKhieuNai === 'K1')
    ca('G4 không có giờ ⇒ dòng sau', M.vuDaiDien([mk('K1', DANG_TRA, null, 5), mk('K2', DANG_TRA, null, 4)])?.maKhieuNai === 'K1')
    ca('G4 chỉ còn khiếu nại đã huỷ ⇒ vẫn trả để hiện; rỗng ⇒ null', M.vuDaiDien([mk('K1', KHACH_HUY, '2026-12-01 10:00', 3)])?.maKhieuNai === 'K1' && M.vuDaiDien([]) === null)

    const vu = (t: string, p: string, x: Partial<M.VuTraMii> = {}): M.VuTraMii =>
        ({ ...a, trangThaiGoc: t, trangThai: M.trangThaiTraMii(t), phuongAnGoc: p, phuongAn: M.phuongAnTraMii(p), toanBo: true, toanBoGoc: 'Toàn bộ đơn hàng', soLuong: 1, ...x })
    const bc = (phieu: M.PhieuTraMii, hangVe: M.BoiCanhTraMii['hangVe'] = 'chua', soLuongDon = 1): M.BoiCanhTraMii => ({ phieu, hangVe, soLuongDon })
    const QD: [string, M.VuTraMii, M.BoiCanhTraMii, M.ViecTraMii][] = [
        // PHẢI làm
        ['trả hàng, kiện về NGUYÊN VẸN (trạm quay) ⇒ huỷ phiếu + cộng kho', vu(VE_ROI, PA_TRA), bc('song', 'nguyen-ven'), 'dao-cong-kho'],
        ['trạm quay nhận nguyên vẹn dù tệp còn ghi «đang trả» (tệp cập nhật chậm) ⇒ cộng kho', vu(DANG_TRA, PA_TRA), bc('song', 'nguyen-ven'), 'dao-cong-kho'],
        ['S-Retail đã hoàn tiền vụ TRẢ HÀNG, kiện chưa về ⇒ huỷ phiếu, chờ kiện', vu(HOAN_XONG, PA_TRA), bc('song', 'chua'), 'dao-cho-hang'],
        ['đã hoàn tiền, kiện về hư ⇒ huỷ phiếu, KHÔNG cộng kho bán', vu(HOAN_XONG, PA_TRA), bc('song', 'khac'), 'dao-cho-hang'],
        ['phiếu chờ hàng về + trạm quay ghi nguyên vẹn ⇒ cộng kho (lưới đỡ)', vu(HOAN_XONG, PA_TRA), bc('cho-hang', 'nguyen-ven'), 'cong-kho-cho'],
        // KHÔNG tự quyết — chủ shop
        ['«Hoàn tiền ngay» đã hoàn (khách giữ hàng) ⇒ chủ shop', vu(HOAN_XONG, PA_HOAN), bc('song'), 'cho-chu-shop'],
        ['«Hoàn tiền ngay» chưa hoàn ⇒ chủ shop', vu(DANG_TRA, PA_HOAN), bc('song'), 'cho-chu-shop'],
        ['trả MỘT PHẦN ⇒ chủ shop', vu(HOAN_XONG, PA_TRA, { toanBo: false, toanBoGoc: 'Một phần' }), bc('song'), 'cho-chu-shop'],
        ['ô «toàn bộ» trống ⇒ chủ shop', vu(HOAN_XONG, PA_TRA, { toanBo: null, toanBoGoc: '' }), bc('song'), 'cho-chu-shop'],
        ['ghi «toàn bộ» mà hoàn 1/2 cái ⇒ chủ shop', vu(HOAN_XONG, PA_TRA), bc('song', 'nguyen-ven', 2), 'cho-chu-shop'],
        ['phương án chữ lạ ⇒ chủ shop (kể cả kiện về nguyên vẹn)', vu(HOAN_XONG, 'Đổi hàng'), bc('song', 'nguyen-ven'), 'cho-chu-shop'],
        // PHẢI im
        ['đơn chưa lên phiếu ⇒ không', vu(HOAN_XONG, PA_TRA), bc('khong-co', 'nguyen-ven'), 'khong'],
        ['phiếu bị huỷ bởi đường khác (tệp «Đã hủy», nút Huỷ phiếu) ⇒ không đụng', vu(HOAN_XONG, PA_TRA), bc('huy-khac', 'nguyen-ven'), 'khong'],
        ['đã trả + đã cộng kho ⇒ không làm lại', vu(HOAN_XONG, PA_TRA), bc('da-tra', 'nguyen-ven'), 'khong'],
        ['phiếu chờ hàng, kiện chưa về ⇒ chờ', vu(HOAN_XONG, PA_TRA), bc('cho-hang', 'chua'), 'khong'],
        ['phiếu chờ hàng, kiện về hư ⇒ không cộng kho bán', vu(HOAN_XONG, PA_TRA), bc('cho-hang', 'khac'), 'khong'],
        ['phiếu chờ hàng, hàng đã vào Kho Hư Hỏng ⇒ không', vu(HOAN_XONG, PA_TRA), bc('cho-hang', 'kho-hu'), 'khong'],
        ['khách huỷ yêu cầu ⇒ không (kể cả có lần quét kiện)', vu(KHACH_HUY, PA_TRA), bc('song', 'nguyen-ven'), 'khong'],
        ['đang gửi trả, kiện chưa về ⇒ chờ', vu(DANG_TRA, PA_TRA), bc('song'), 'khong'],
        ['ĐVVC báo kiện đã về, trạm quay chưa kiểm ⇒ chờ trạm quay', vu(VE_ROI, PA_TRA), bc('song'), 'khong'],
        ['kiện về hư, S-Retail chưa hoàn tiền ⇒ chờ', vu(VE_ROI, PA_TRA), bc('song', 'khac'), 'khong'],
        ['trạng thái chữ lạ, kiện chưa về ⇒ không đụng sổ', vu('Đang khiếu nại', PA_TRA), bc('song'), 'khong'],
    ]
    for (const [ten, x, b2, mong] of QD) { const q = M.quyetDinhTraMii(x, b2); ca(`G5 ${ten}`, q.viec === mong, `${q.viec} — ${q.lyDo}`) }
    ca('G5 lời «Hoàn tiền ngay» nhắc đối chiếu email đối soát tuần', /đối soát/.test(M.quyetDinhTraMii(vu(HOAN_XONG, PA_HOAN), bc('song')).lyDo))
    {
        // trạm quay ĐÃ kiểm (hư) thì lời giải thích phải nói kết quả kiểm + hạn khiếu nại, không được bảo «chờ trạm quay kiểm»
        const hu = M.quyetDinhTraMii(vu(VE_ROI, PA_TRA), bc('song', 'khac')).lyDo, khoHu = M.quyetDinhTraMii(vu(DANG_TRA, PA_TRA), bc('song', 'kho-hu')).lyDo
        ca('G5 lời giải thích theo kết quả trạm quay: hư ⇒ khiếu nại 2 ngày; vào Kho Hư Hỏng ⇒ nói rõ', /KHÔNG nguyên vẹn/.test(hu) && /2 ngày/.test(hu) && !/chờ trạm quay/.test(hu)
            && /Kho Hư Hỏng/.test(khoHu) && !/đang gửi trả/.test(khoHu), J({ hu, khoHu }))
    }

    ca('G6 hạn khiếu nại S-Retail = kiện về + 2 ngày; chưa biết giờ về ⇒ null', M.hanKhieuNaiMii(vn(2026, 12, 3, 15))?.getTime() === vn(2026, 12, 5, 15).getTime() && M.hanKhieuNaiMii(null) === null)
    ca('G7 tình trạng phiếu đọc từ sổ: không có / sống / huỷ khác / chờ hàng / đã trả', phieuTraMiiTu(null) === 'khong-co' && phieuTraMiiTu({ status: 'partial', notes: null }) === 'song'
        && phieuTraMiiTu({ status: 'voided', notes: 'x — Huỷ tự động: tệp S-Retail báo đơn «Đã hủy»' }) === 'huy-khac'
        && phieuTraMiiTu({ status: 'voided', notes: `x | ${DAU_DAO_HOAN_TIEN} 2026-12-07: y ${DAU_CHO_HANG_VE}` }) === 'cho-hang'
        && phieuTraMiiTu({ status: 'voided', notes: `x | ${DAU_DAO_HOAN_TIEN} 2026-12-07: y ${DAU_CHO_HANG_VE} ${DAU_DA_CONG_KHO} 2026-12-08` }) === 'da-tra'
        && phieuTraMiiTu({ status: 'completed', notes: DAU_DAO_HOAN_TIEN }) === 'song')

    // G8 — dòng trạm quay thuộc vụ nào: lần quét CŨ hơn vụ (prod 07/12/2026: đơn còn «Đã gói» đã bị quét «nguyên vẹn» ở trạm
    // nhận hàng hoàn) không được thành «kiện trả đã về» của vụ trả sau này
    ca('G8 giờ dòng trạm quay (giờ VN): «14:20 05/12/2026» và «05/12/2026 14:20»; dòng tạm không giờ / giờ hỏng / ngày không có ⇒ null',
        M.gioDongTramMii('[Nhận hàng hoàn] 14:20 05/12/2026 — Nguyên vẹn — video HOAN_THU_123450.webm — nv@thu.test')?.getTime() === vn(2026, 12, 5, 14, 20).getTime()
        && M.gioDongTramMii(' 05/12/2026 14:20 — x')?.getTime() === vn(2026, 12, 5, 14, 20).getTime()
        && M.gioDongTramMii('[Vào kho hư hỏng] (đang chuyển)') === null && M.gioDongTramMii(' 25:01 05/12/2026 — x') === null && M.gioDongTramMii(' 10:00 31/02/2026 — x') === null)
    const vuMoc = (kn: string | null, hoan: string | null, ve: string | null) => ({ khieuNaiLuc: kn ? M.docNgayVN(kn) : null, hoanTienLuc: hoan ? M.docNgayVN(hoan) : null, hangVeLuc: ve ? M.docNgayVN(ve) : null })
    ca('G8 mốc vụ = đầu NGÀY giờ VN của mốc sớm nhất (khiếu nại / hoàn tiền / kiện về); không có ⇒ đầu ngày phiếu; không gì ⇒ null',
        M.mocKienTraMii(vuMoc('2026-12-09 10:00', '2026-12-08 23:30', '2026-12-11 09:00'))?.getTime() === vn(2026, 12, 8).getTime()
        && M.mocKienTraMii(vuMoc(null, null, null), vn(2026, 12, 6, 0, 30))?.getTime() === vn(2026, 12, 6).getTime()
        && M.mocKienTraMii(vuMoc(null, null, null)) === null && M.mocKienTraMii(vuMoc(null, null, null), null) === null,
        J([M.mocKienTraMii(vuMoc('2026-12-09 10:00', '2026-12-08 23:30', '2026-12-11 09:00')), M.mocKienTraMii(vuMoc(null, null, null), vn(2026, 12, 6, 0, 30))]))
    {
        const CU = '[Nhận hàng hoàn] 14:20 05/12/2026 — Nguyên vẹn — video HOAN_THU.webm — nv@thu.test'
        const HU_CU = '[Vào kho hư hỏng] 18:00 05/12/2026 — 1×SPTHU (trừ tồn bán được)'
        const MOI = '[Nhận hàng hoàn] 09:15 12/12/2026 — Vỡ, hư hỏng — nv@thu.test'
        const moc = vn(2026, 12, 9)
        const loc = M.locDongTramTheoVu(`ghi chú tay\n${CU}\n${HU_CU}\n${MOI}`, moc)
        ca('G8 bỏ dòng trạm quay cũ hơn mốc (nhận hàng hoàn + vào kho hư), giữ dòng từ mốc + chữ tay', loc === `ghi chú tay\n${MOI}`, J(loc))
        ca('G8 chỉ có lần quét nhầm cũ ⇒ kiện CHƯA về (trước đây đọc thành nguyên vẹn)', hangVeTuGhiChu([M.locDongTramTheoVu(CU, moc)]) === 'chua' && hangVeTuGhiChu([CU]) === 'nguyen-ven')
        ca('G8 quét đúng ngày mốc vẫn tính (mốc là đầu ngày)', hangVeTuGhiChu([M.locDongTramTheoVu('[Nhận hàng hoàn] 00:05 09/12/2026 — Nguyên vẹn', moc)]) === 'nguyen-ven')
        ca('G8 «[Nhận hàng hoàn]» không đọc được giờ ⇒ bỏ; «[Vào kho hư hỏng]» không giờ (dòng tạm) ⇒ GIỮ (chỉ chặn ghi sổ)',
            M.locDongTramTheoVu('[Nhận hàng hoàn] hôm qua — Nguyên vẹn', moc) === '' && M.locDongTramTheoVu('[Vào kho hư hỏng] (đang chuyển)', moc) === '[Vào kho hư hỏng] (đang chuyển)')
        ca('G8 không có mốc ⇒ giữ nguyên ghi chú; ghi chú null ⇒ null', M.locDongTramTheoVu(CU, null) === CU && M.locDongTramTheoVu(null, moc) === null && M.locDongTramTheoVu(undefined, moc) === null)
    }
}

// ─── H. Trả hàng trên prisma giả: lượt đọc + trạm quay (07/12/2026) ──────────────
function donTra(): unknown[][] {
    return [TIEU_DE_DON,
        dDon(SN('J'), 'Đã giao', '9000000001', 1, { giaoLuc: '2026-11-28 10:00', vanDon: 'VDTHUJ0001' }),
        dDon(SN('K'), 'Đã giao', '9000000002', 1, { giaoLuc: '2026-11-28 10:00', vanDon: 'VDTHUK0001' }),
        dDon(SN('L'), 'Đã giao', '9000000003', 1, { giaoLuc: '2026-11-28 10:00', vanDon: 'VDTHUL0001' }),
        dDon(SN('N'), 'Đã giao', '9000000001', 1, { giaoLuc: '2026-11-28 10:00', vanDon: 'VDTHUN0001' }),
    ]
}
/** J trả hàng đang gửi · K hoàn tiền ngay (khách giữ hàng) · L trả hàng đã được hoàn tiền, kiện chưa về · N khách huỷ rồi mở lại */
const TRA_BAN1 = (): unknown[][] => [
    dTra(KN('J'), SN('J'), DANG_TRA, PA_TRA, { vanDonTra: VDT('J'), luc: '2026-12-01 10:00' }),
    dTra(KN('K'), SN('K'), HOAN_XONG, PA_HOAN, { tien: 0, hoanLuc: '2026-12-02 08:00', luc: '2026-12-01 11:00' }),
    dTra(KN('L'), SN('L'), HOAN_XONG, PA_TRA, { vanDonTra: VDT('L'), hoanLuc: '2026-12-03 08:00', luc: '2026-12-01 12:00' }),
    dTra(KN('M'), SN('N'), KHACH_HUY, PA_TRA, { luc: '2026-11-30 10:00' }),
    dTra(KN('N'), SN('N'), DANG_TRA, PA_TRA, { vanDonTra: VDT('N'), luc: '2026-12-02 10:00' }),
]
const tepTra = (dongTra: unknown[][] | null): M.BangTho[] => [bangSp(), bangDon(donTra()), ...(dongTra ? [bangTra(dongTra)] : [])]
const NHAN_HOAN = (tt: string) => `[Nhận hàng hoàn] 10:00 07/12/2026 — ${tt} — nv@thu.test`

async function phanH() {
    const { sp, st, ghi, ngoaiGD } = taoKho({ anhXa: ANH_XA, miiSp: GIA_TAY })
    let dongTra: unknown[][] | null = null
    const f = taoPhu(() => tepTra(dongTra), { st })
    const BAY = new Date(Date.UTC(2026, 11, 7, 3))
    const chay = (luu: boolean, ghiSo: boolean) => chayLuotMii(sp, KENH, { luu, ghiSo, nguon: 'thu', baoDonMoi: true, phu: f.phu, bayGio: BAY })
    const phieu = (x: string) => st.phieu.find(p => p.receiptNumber === PHIEU(x))
    const don = (x: string) => [...st.don.values()].find(d => d.orderNumber === M.maDonMii(SN(x)))
    const dongKq = (kq: any, x: string) => kq.traHang.find((d: any) => d.sn === SN(x))
    const soGhiTra = () => st.exec.filter(s => /INSERT INTO "MiiTraHang"/.test(s)).length

    // H1 — chưa có tab trả hàng: lên phiếu 4 đơn như thường
    let kq = await chay(true, true)
    ca('H1 tệp chưa có tab trả hàng ⇒ lên phiếu 4 đơn, nợ S-Retail 420.000đ, không đụng bảng trả hàng', kq.ok && kq.daGhi === 4 && st.khach[0]?.debt === 420000
        && kq.bang.traHang === null && kq.soVuTra === 0 && soGhiTra() === 0, J({ ok: kq.ok, loi: kq.loi, daGhi: kq.daGhi, loiGhi: kq.loiGhi }))
    const soNo1 = st.no.length
    // N mang một lần quét «nguyên vẹn» CŨ HƠN vụ trả (quét nhầm ở trạm nhận hàng hoàn trước khi khách khiếu nại — đúng như
    // một đơn đo trên prod 07/12/2026) ⇒ không được thành «kiện trả đã về»: N phải chờ kiện suốt H2 → H12
    const dN = don('N'); dN.internalNote = '[Nhận hàng hoàn] 14:20 29/11/2026 — Nguyên vẹn — video HOAN_THU.webm — nv@thu.test'

    // H2 — ĐỌC THỬ có tab trả hàng: quyết định đủ, KHÔNG ghi gì
    dongTra = TRA_BAN1()
    const ghiTruoc = ghi.length
    kq = await chay(false, false)
    ca('H2 N có lần quét «nguyên vẹn» CŨ hơn vụ ⇒ kiện coi như CHƯA về, chờ (không huỷ phiếu + cộng kho oan)', dongKq(kq, 'N')?.hangVe === 'chua' && dongKq(kq, 'N')?.viec === 'khong', J(dongKq(kq, 'N')))
    ca('H2 đọc thử: 5 khiếu nại, đếm theo trạng thái, 4 đơn', kq.ok && kq.soVuTra === 5 && kq.bang.traHang === '5. Trả hàng hoàn tiền' && kq.traHang.length === 4
        && kq.theoTrangThaiTra.DANG_TRA === 2 && kq.theoTrangThaiTra.DA_HOAN_TIEN === 2 && kq.theoTrangThaiTra.DA_HUY === 1, J({ loi: kq.loi, so: kq.soVuTra, tt: kq.theoTrangThaiTra }))
    ca('H2 L (trả hàng, S-Retail đã hoàn tiền) ⇒ SẼ huỷ phiếu chờ kiện; K «hoàn tiền ngay» ⇒ chủ shop; J, N ⇒ chờ', dongKq(kq, 'L')?.viec === 'dao-cho-hang' && dongKq(kq, 'L')?.ketQua === 'chua-bat'
        && dongKq(kq, 'K')?.viec === 'cho-chu-shop' && dongKq(kq, 'J')?.viec === 'khong' && dongKq(kq, 'N')?.viec === 'khong'
        && kq.seDaoTra === 1 && kq.daDaoTra === 0 && kq.choChuShopTra === 1, J(kq.traHang.map((d: any) => [d.sn.slice(-1), d.viec, d.ketQua])))
    ca('H2 N: khiếu nại khách huỷ bị bỏ, lấy khiếu nại mở lại; đếm 2 khiếu nại', dongKq(kq, 'N')?.maKhieuNai === KN('N') && dongKq(kq, 'N')?.soKhieuNai === 2)
    ca('H2 mỗi dòng mang tiền phiếu (giá nhập) để đối chiếu đối soát', dongKq(kq, 'K')?.tienPhieu === 85000 && dongKq(kq, 'L')?.tienPhieu === 95000, J(kq.traHang.map((d: any) => [d.sn.slice(-1), d.tienPhieu])))
    ca('H2 đọc thử KHÔNG ghi gì (phiếu, nợ, bảng trả hàng, thông báo)', ghi.length === ghiTruoc && phieu('L')?.status === 'partial' && !f.baoTra.length && !f.daoTra.length, J(ghi.slice(ghiTruoc)))

    // H3 — LƯU, chưa bật ghi sổ: bảng trả hàng + báo yêu cầu mới, sổ đứng yên
    kq = await chay(true, false)
    ca('H3 lưu 5 khiếu nại vào bảng; sổ không đổi', kq.ok && st.tra.size === 5 && phieu('L')?.status === 'partial' && st.khach[0]?.debt === 420000 && dongKq(kq, 'L')?.ketQua === 'chua-bat', J({ loi: kq.loi, n: st.tra.size }))
    const rL = st.tra.get(KN('L'))
    ca('H3 dòng bảng giữ đúng giờ (qua chuỗi timestamp), vận đơn trả, lịch sử trạng thái', rL?.hoanTienLuc?.getTime() === vn(2026, 12, 3, 8).getTime() && rL?.vanDonTra === VDT('L')
        && rL?.phuongAn === 'TRA_HANG' && rL?.lichSu?.length === 1 && rL?.coTrongTep === true, J(rL))
    ca('H3 báo MỘT lần: 4 yêu cầu mới (bỏ yêu cầu khách đã huỷ) — 3 trả hàng, 1 hoàn tiền ngay', f.baoTra.length === 1 && /^↩️ 4 yêu cầu trả hàng\/hoàn tiền Shopee MII/.test(f.baoTra[0])
        && /3 trả hàng & hoàn tiền/.test(f.baoTra[0]) && /1 hoàn tiền ngay/.test(f.baoTra[0]), J(f.baoTra))

    // H4 — GHI SỔ: L huỷ phiếu + xoá nợ + đảo doanh thu, GIỮ giá vốn, CHƯA cộng kho
    const tonTruoc = f.ton.length
    kq = await chay(true, true)
    const pL = phieu('L')
    ca('H4 L: phiếu huỷ, mang dấu đảo + dấu CHỜ hàng về + mã khiếu nại; chưa dấu đã cộng kho', kq.ok && kq.daDaoTra === 1 && pL?.status === 'voided'
        && String(pL.notes).includes(DAU_DAO_HOAN_TIEN) && String(pL.notes).includes(DAU_CHO_HANG_VE) && String(pL.notes).includes(KN('L')) && !String(pL.notes).includes(DAU_DA_CONG_KHO), J({ loiGhi: kq.loiGhi, notes: pL?.notes }))
    ca('H4 xoá nợ S-Retail đúng tiền phiếu + dòng sổ nợ «Trả hàng đơn … - xóa nợ»; thống kê khách giảm', st.khach[0]?.debt === 325000 && st.khach[0]?.totalOrders === 3
        && st.no.length === soNo1 + 1 && st.no.some(n => n.type === 'return' && n.amount === 95000 && n.description === `Trả hàng đơn ${PHIEU('L')} - xóa nợ`), J({ debt: st.khach[0]?.debt, no: st.no.slice(soNo1) }))
    ca('H4 đảo doanh thu, GIỮ giá vốn; KHÔNG cộng kho (kiện chưa về)', J(f.daoTra) === J([[M.maDonMii(SN('L')), PHIEU('L'), true, false]]) && !f.congCho.length
        && !f.ton.slice(tonTruoc).some(x => x.delta > 0), J({ daoTra: f.daoTra, ton: f.ton.slice(tonTruoc) }))
    ca('H4 K «hoàn tiền ngay» + J, N giữ nguyên phiếu', phieu('K')?.status === 'partial' && phieu('J')?.status === 'partial' && phieu('N')?.status === 'partial')
    ca('H4 báo đã ghi sổ (không báo lại yêu cầu cũ)', f.baoTra.length === 2 && /^🧾 Shopee MII: đã ghi sổ 1 đơn trả hàng/.test(f.baoTra[1]), J(f.baoTra))
    ca('H4 mọi lệnh ghi lúc huỷ phiếu đi qua client giao dịch', ngoaiGD.length === 0, J(ngoaiGD))

    // H5 — chạy lại cùng tệp: không làm lần hai, không ghi lại dòng bảng, không báo
    const soNo4 = st.no.length, ghiBang4 = soGhiTra()
    kq = await chay(true, true)
    ca('H5 chạy lại: không huỷ / xoá nợ / đảo lần hai; L đang chờ kiện', kq.ok && kq.daDaoTra === 0 && kq.seDaoTra === 0 && st.no.length === soNo4 && st.khach[0]?.debt === 325000
        && f.daoTra.length === 1 && dongKq(kq, 'L')?.phieu === 'cho-hang' && dongKq(kq, 'L')?.viec === 'khong', J(kq.traHang.map((d: any) => [d.sn.slice(-1), d.phieu, d.viec])))
    ca('H5 dòng bảng không đổi ⇒ không ghi lại; không báo thêm', soGhiTra() === ghiBang4 && f.baoTra.length === 2, J({ ghi: soGhiTra() - ghiBang4, bao: f.baoTra }))

    // H6 — J: ĐVVC báo kiện về ⇒ báo kiểm ở trạm quay + hạn khiếu nại; lịch sử trạng thái thêm một dòng
    const TRA_BAN2 = () => TRA_BAN1().map(r => r[2] === KN('J') ? dTra(KN('J'), SN('J'), VE_ROI, PA_TRA, { vanDonTra: VDT('J'), luc: '2026-12-01 10:00', veLuc: '2026-12-06 09:00' }) : r)
    dongTra = TRA_BAN2()
    kq = await chay(true, true)
    ca('H6 kiện J về (ĐVVC) nhưng trạm quay chưa kiểm ⇒ chưa đụng sổ', dongKq(kq, 'J')?.viec === 'khong' && phieu('J')?.status === 'partial' && dongKq(kq, 'J')?.hanKhieuNai === vn(2026, 12, 8, 9).toISOString())
    ca('H6 báo kiện về + hạn khiếu nại S-Retail 2 ngày', f.baoTra.length === 3 && /^📦 1 kiện trả Shopee MII đã về/.test(f.baoTra[2]) && /trong 2 ngày/.test(f.baoTra[2]) && /sớm nhất trước 09:00 08\/12/.test(f.baoTra[2]), J(f.baoTra[2]))
    ca('H6 lịch sử trạng thái J có 2 mốc', st.tra.get(KN('J'))?.lichSu?.length === 2 && st.tra.get(KN('J'))?.trangThai === 'HANG_DA_VE', J(st.tra.get(KN('J'))?.lichSu))

    // H7 — TRẠM QUAY: quét mã vận đơn TRẢ (chữ thường, có khoảng trắng) ⇒ ra đơn; ghi NGUYÊN VẸN ⇒ huỷ phiếu + xoá nợ + cộng kho ngay
    ca('H7 tra mã vận đơn trả ⇒ đúng đơn MII; mã lạ ⇒ null', await timDonMiiTheoVanDonTra(sp, ` ${VDT('J').toLowerCase()} `) === M.maDonMii(SN('J')) && await timDonMiiTheoVanDonTra(sp, 'KHONGCOMA123') === null)
    const dJ = don('J'); dJ.internalNote = NHAN_HOAN('Nguyên vẹn')
    const tonJ = f.ton.length
    let tram = await xuLyTraMiiSauTram(sp, M.maDonMii(SN('J')), f.phu)
    const pJ = phieu('J')
    ca('H7 trạm quay ghi nguyên vẹn ⇒ làm ngay: huỷ phiếu J, xoá nợ, đảo doanh thu, cộng kho p1 +1', tram?.daLam === true && tram.viec === 'dao-cong-kho' && pJ?.status === 'voided'
        && String(pJ.notes).includes(DAU_DA_CONG_KHO) && st.khach[0]?.debt === 205000 && J(f.ton.slice(tonJ).map(x => [x.id, x.delta])) === J([['p1', 1]])
        && f.daoTra.some(x => x[0] === M.maDonMii(SN('J')) && x[2] === true && x[3] === false) && f.congCho.includes(M.maDonMii(SN('J'))), J({ tram, debt: st.khach[0]?.debt, ton: f.ton.slice(tonJ) }))
    ca('H7 báo chủ shop đơn trả đã ghi sổ từ trạm quay', /^🧾 Shopee MII: MII-TEST000000000J trả hàng đã ghi sổ/.test(f.baoTra[f.baoTra.length - 1]), J(f.baoTra[f.baoTra.length - 1]))
    const soNo7 = st.no.length, tonJ2 = f.ton.length
    tram = await xuLyTraMiiSauTram(sp, M.maDonMii(SN('J')), f.phu)
    ca('H7 quét lại lần hai ⇒ không làm gì thêm', tram?.daLam === false && st.no.length === soNo7 && f.ton.length === tonJ2 && st.khach[0]?.debt === 205000, J(tram))
    kq = await chay(true, true)
    ca('H7 lượt đọc sau đó thấy J đã trả xong, không làm lại', dongKq(kq, 'J')?.phieu === 'da-tra' && kq.daDaoTra === 0 && st.khach[0]?.debt === 205000)

    // H8 — L (đã huỷ phiếu, chờ kiện): kiện về HƯ ⇒ không cộng kho bán; quét lại nguyên vẹn ⇒ lượt đọc cộng kho (lưới đỡ)
    const dL = don('L'); dL.internalNote = NHAN_HOAN('Vỡ, hư hỏng')
    const tonL = f.ton.length
    kq = await chay(true, true)
    ca('H8 kiện về hư ⇒ không cộng kho bán', dongKq(kq, 'L')?.hangVe === 'khac' && dongKq(kq, 'L')?.viec === 'khong' && f.ton.length === tonL && !String(phieu('L')?.notes).includes(DAU_DA_CONG_KHO))
    dL.internalNote = `${NHAN_HOAN('Vỡ, hư hỏng')}\n${NHAN_HOAN('Nguyên vẹn')}`
    kq = await chay(true, true)
    ca('H8 lần quét sau ghi nguyên vẹn ⇒ cộng kho p3 +1 (một lần)', kq.daDaoTra === 1 && dongKq(kq, 'L')?.viec === 'cong-kho-cho' && J(f.ton.slice(tonL).map(x => [x.id, x.delta])) === J([['p3', 1]])
        && String(phieu('L')?.notes).includes(DAU_DA_CONG_KHO), J({ kq: dongKq(kq, 'L'), ton: f.ton.slice(tonL) }))
    kq = await chay(true, true)
    ca('H8 chạy lại ⇒ không cộng lần hai', kq.daDaoTra === 0 && f.ton.length === tonL + 1)

    // H9 — dòng biến khỏi tệp ⇒ đánh dấu; mất cả tab ⇒ KHÔNG đánh dấu (giữ lần đọc cuối)
    dongTra = TRA_BAN2().filter(r => r[2] !== KN('K'))
    await chay(true, true)
    ca('H9 khiếu nại không còn trong tệp ⇒ coTrongTep false, các dòng khác giữ', st.tra.get(KN('K'))?.coTrongTep === false && st.tra.get(KN('L'))?.coTrongTep === true)
    dongTra = null
    kq = await chay(true, true)
    ca('H9 tệp mất tab trả hàng ⇒ bảng giữ nguyên (không đánh dấu cả bảng)', kq.ok && kq.bang.traHang === null && st.tra.get(KN('L'))?.coTrongTep === true && st.tra.get(KN('J'))?.coTrongTep === true)

    // H10 — trang xem: mỗi đơn một dòng, việc tính lại theo sổ lúc xem
    const xem = await docTraHangMii(sp)
    const xK = xem.find(x => x.sn === SN('K')), xJ = xem.find(x => x.sn === SN('J'))
    ca('H10 trang xem: 4 đơn, K chờ chủ shop + không còn trong tệp, J đã trả', xem.length === 4 && xK?.viec === 'cho-chu-shop' && xK.coTrongTep === false
        && xJ?.phieu === 'da-tra' && Array.isArray(xJ.lichSu) && xJ.lichSu.length === 2, J(xem.map(x => [x.sn.slice(-1), x.viec, x.phieu, x.coTrongTep])))

    // H10b — mã vận đơn GIAO để trang xem tìm video đóng hàng: tệp có ⇒ theo tệp; ô trong tệp trống ⇒ theo mã vận đơn của đơn
    {
        const rK = st.tra.get(KN('K'))!
        const dK = [...st.don.values()].find(d => d.orderNumber === M.maDonMii(SN('K')))!
        const cu = { tra: rK.vanDonGiao, don: dK?.trackingNumber }
        rK.vanDonGiao = null
        if (dK) dK.trackingNumber = 'SPXVNGIAO0000K'
        const xem2 = await docTraHangMii(sp)
        const vd = (x: string) => xem2.find(d => d.sn === SN(x))?.vanDonGiao
        ca('H10b mã vận đơn giao: tệp có ⇒ lấy theo tệp; tệp trống ⇒ lấy mã vận đơn của đơn', !!dK && vd('J') === 'VDTHU0001' && vd('K') === 'SPXVNGIAO0000K',
            J(xem2.map(x => [x.sn.slice(-1), x.vanDonGiao])))
        rK.vanDonGiao = cu.tra
        if (dK) dK.trackingNumber = cu.don
    }

    // H11 — phiếu đã huỷ bởi đường KHÁC: gọi thẳng lối trả hàng ⇒ không đụng
    {
        const pN = phieu('N'); pN.status = 'voided'; pN.notes = `${pN.notes} — Huỷ tự động: tệp S-Retail báo đơn «Đã hủy»`
        const r = await traHangMii(sp, SN('N'), { congKho: true, lyDo: 'thử', maKhieuNai: KN('N') }, { phu: f.phu, bayGio: BAY })
        ca('H11 phiếu đã huỷ bởi đường khác ⇒ không xoá nợ / đảo / cộng kho', !r.daTra && /đã ở trạng thái voided/.test(String(r.lyDo)) && st.khach[0]?.debt === 205000, J(r))
    }

    // H12 — khoá sổ / đọc khoá sổ hỏng / công tắc tắt / kênh tắt tự ghi sổ ⇒ KHÔNG ghi
    {
        const mo = async (o: { khoaSo?: string | null; khoaSoHong?: boolean; tatDao?: boolean }) => {
            const t = taoKho({ anhXa: ANH_XA, miiSp: GIA_TAY })
            let dt: unknown[][] | null = null
            const ff = taoPhu(() => tepTra(dt), { st: t.st, ...o })
            await chayLuotMii(t.sp, KENH, { luu: true, ghiSo: true, nguon: 'thu', phu: ff.phu, bayGio: BAY })
            dt = TRA_BAN1()
            const r = await chayLuotMii(t.sp, KENH, { luu: true, ghiSo: true, nguon: 'thu', phu: ff.phu, bayGio: BAY })
            return { t, ff, r, pL: t.st.phieu.find(p => p.receiptNumber === PHIEU('L')) }
        }
        let x = await mo({ khoaSo: '2026-11-30' })
        ca('H12 phiếu nằm trong kỳ đã khoá sổ ⇒ không huỷ, báo lỗi nêu ngày khoá', x.pL?.status === 'partial' && x.r.daDaoTra === 0 && x.r.loiGhi.some(l => l.sn === SN('L') && /khoá sổ \(tới 2026-11-30\)/.test(l.loi)) && x.t.st.khach[0]?.debt === 420000, J(x.r.loiGhi))
        x = await mo({ khoaSo: '2026-11-27' })
        ca('H12 khoá sổ TRƯỚC ngày phiếu ⇒ vẫn làm', x.pL?.status === 'voided' && x.r.daDaoTra === 1)
        x = await mo({ khoaSoHong: true })
        ca('H12 không đọc được khoá sổ ⇒ không ghi (không đoán là không khoá)', x.pL?.status === 'partial' && x.r.loiGhi.some(l => /khoá sổ đọc hỏng/.test(l.loi)), J(x.r.loiGhi))
        x = await mo({ tatDao: true })
        ca('H12 công tắc đảo phiếu hoàn tiền tắt ⇒ chỉ báo SẼ làm', x.pL?.status === 'partial' && x.r.seDaoTra === 1 && x.r.daDaoTra === 0 && dongKq(x.r, 'L')?.ketQua === 'chua-bat' && !x.ff.daoTra.length)
        // trạm quay khi kênh tắt «Tự lên phiếu»
        const t = taoKho({ anhXa: ANH_XA, miiSp: GIA_TAY })
        let dt: unknown[][] | null = null
        const ff = taoPhu(() => tepTra(dt), { st: t.st })
        await chayLuotMii(t.sp, KENH, { luu: true, ghiSo: true, nguon: 'thu', phu: ff.phu, bayGio: BAY })
        dt = TRA_BAN1()
        await chayLuotMii(t.sp, KENH, { luu: true, ghiSo: false, nguon: 'thu', phu: ff.phu, bayGio: BAY })
        t.st.kenhGhiSo = false
        const dJ2 = [...t.st.don.values()].find(d => d.orderNumber === M.maDonMii(SN('J'))); dJ2.internalNote = NHAN_HOAN('Nguyên vẹn')
        const r = await xuLyTraMiiSauTram(t.sp, M.maDonMii(SN('J')), ff.phu)
        ca('H12 trạm quay khi kênh tắt «Tự lên phiếu» ⇒ không ghi, nói rõ chưa bật', r?.daLam === false && /chưa bật/.test(r.lyDo) && t.st.phieu.find(p => p.receiptNumber === PHIEU('J'))?.status === 'partial', J(r))
    }
}

// ─── Z. Dây chặn ở các đường chung ───────────────────────────────────────────────
function phanZ() {
    const doc = (f: string) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')
    ca('Z1 bút toán: phiếu ONLINE-MII- không phải đơn sàn (không vào 131-SAN)', detectOnlinePlatform(PHIEU('A')) === null && detectOnlinePlatform('ONLINE-SPE-1') === 'shopee' && detectOnlinePlatform('ONLINE-XYZ-1') === 'online')
    ca('Z1 mã nền tảng không chứa "shopee" (nhiều chỗ so includes)', !/shopee|tiktok|lazada/i.test(M.NEN_TANG_MII) && sanCuaDon(M.NEN_TANG_MII) === 'online')
    ca('Z2 lập phiếu đơn sàn (orderSync) bỏ đơn mii', /String\(order\.platform \|\| ''\) === 'mii'\) return false/.test(doc('src/services/orderSync.ts')))
    ca('Z3 thẻ phí sàn giữ lại bỏ phiếu MII', /NOT LIKE 'ONLINE-MII-%'/.test(doc('src/lib/phiSanGiuLai.ts')))
    // Từ 18/12/2026 đơn MII xuất HĐĐT được, nhưng chỉ khi khách gửi thông tin hoặc chủ shop bật công tắc riêng (check:hoa-don-mii nhóm I)
    ca('Z4 hàng chờ HĐĐT chỉ nhận đơn mii có thông tin khách hoặc từ mốc tự xuất MII', /AND \(NOT \$\{LA_MII\} OR t\."vatBuyerInfo" IS NOT NULL\$\{miiTu/.test(doc('src/routes/einvoice.ts')))
    const kl = doc('src/lib/kiemLaiDonSan.ts')
    ca('Z5 kiểm lại đơn sàn bỏ đơn mii (kèm OR null) + phiếu ONLINE-MII-', /OR: \[\{ platform: null \}, \{ platform: \{ not: 'mii' \} \}\]/.test(kl) && /startsWith: 'ONLINE-MII-'/.test(kl))
    ca('Z6 thuế (doanh thu đơn sàn) bỏ đơn mii', /OR: \[\{ platform: null \}, \{ platform: \{ not: 'mii' \} \}\]/.test(doc('src/routes/tax.ts')))
    ca('Z7 dọn đơn cũ KHÔNG xoá đơn mii', /OR: \[\{ platform: null \}, \{ platform: \{ not: 'mii' \} \}\]/.test(doc('src/cron/autoSync.ts')))
    const oo = doc('src/routes/onlineOrders.ts')
    ca('Z8 không đổi trạng thái tay / hàng loạt đơn mii; nút đồng bộ kênh đi lối MII', /platform \|\| ''\) === 'mii'\) \{/.test(oo) && /miiBoQua/.test(oo) && /String\(channel\.platform\) === 'mii'/.test(oo) && /NOT LIKE 'ONLINE-MII-%'/.test(oo))
    ca('Z9 công cụ MCP đổi trạng thái chặn đơn mii', /=== 'mii'\) return errContentThrow/.test(doc('src/routes/mcp.ts')))
    ca('Z10 đảo đơn chung giao đơn mii cho lối huỷ MII (không đảo hai lần)', /=== 'mii'\) \{\s*const \{ huyDonMiiTheoDon \}/.test(doc('src/services/onlineOrderReversal.ts')))
    ca('Z11 nhịp mỗi giờ + route đã nối', /nhipMii\(/.test(doc('src/routes/cronTick.ts')) && /app\.use\('\/api\/shopee-mii'/.test(doc('src/index.ts')))
    // đường chung tạo/sửa kênh + tạo đơn tay: kênh MII chỉ nối ở /api/shopee-mii, đơn MII chỉ đến từ tệp (đơn tay mang 'mii' sẽ kẹt)
    ca('Z13 POST /channels không tạo kênh mii', /platform === M_MII\) \{\s*res\.status\(400\)/.test(oo))
    ca('Z14 PUT /channels/:id không đổi nền tảng vào/ra mii; đổi link kênh MII thì đổi luôn mã tệp', /\(platform === M_MII\) !== laMii/.test(oo) && /data\.shopId = maTepMoi/.test(oo))
    ca('Z15 POST / (đơn tay) chặn nền tảng hoặc kênh MII', /Đơn Shopee MII chỉ đến từ tệp S-Retail — không tạo tay/.test(oo))
    ca('Z16 sức khoẻ dữ liệu "đơn chưa vào sổ" không kể đơn MII đã gói (PROCESSED — MII lên phiếu lúc bàn giao)', /AND NOT \(COALESCE\(o\.platform, ''\) = 'mii' AND o\.status = 'PROCESSED'\)/.test(doc('src/lib/dataHealth.ts')))
    {
        // xoá đơn ở đường chung cho phép UNPAID / CANCELLED — đơn MII «Chờ xác nhận» (UNPAID) và đơn huỷ phải bị chặn TRƯỚC phép đó
        const oo = doc('src/routes/onlineOrders.ts')
        const xoa = oo.slice(oo.indexOf("router.delete('/:id'"), oo.indexOf("router.delete('/:id'") + 1500)
        const chan = xoa.indexOf('=== M_MII)'), choPhep = xoa.indexOf("['pending', 'cancelled', 'UNPAID', 'CANCELLED'].includes(order.status)")
        ca('Z17 xoá đơn ở đường chung chặn đơn Shopee MII trước khi xét trạng thái', oo.includes("router.delete('/:id'") && chan > 0 && choPhep > chan && /không xoá tay/.test(xoa))
    }
    {
        // trạm quay (kengi.vn/video-online) quét mã vận đơn TRẢ của S-Retail ⇒ ra đơn MII; ghi nhận xong ⇒ ghi sổ trả hàng ngay
        const oo = doc('src/routes/onlineOrders.ts')
        const dau = oo.indexOf("router.post('/returns/nhan-hang-hoan'")
        const nhan = dau < 0 ? '' : oo.slice(dau, oo.indexOf('router.', dau + 40))
        const ghiNote = nhan.indexOf('data: { internalNote: ghiMoi }'), goiMii = nhan.indexOf('xuLyTraMiiSauTram(')
        ca('Z18 trạm quay tra mã vận đơn trả MII + hiện phiếu trả MII khi không có ReturnOrder', /timDonMiiTheoVanDonTra\(/.test(oo) && /phieuTraMiiChoTram\(/.test(oo))
        ca('Z19 nhận hàng hoàn: ghi sổ trả MII SAU khi đã ghi dòng «[Nhận hàng hoàn]» vào đơn', dau > 0 && ghiNote > 0 && goiMii > ghiNote, J({ dau, ghiNote, goiMii }))
        ca('Z20 route xem trả hàng MII', /router\.get\('\/tra-hang'/.test(doc('src/routes/miiShopee.ts')))
    }
    ca('Z12 không ký tự vô hình dạng chữ trong mã nguồn MII (dễ bị xoá nhầm)', ['src/lib/miiShopee.ts', 'src/services/miiShopee.ts', 'src/routes/miiShopee.ts']
        .every(f => ![...doc(f)].some(ch => [0x200B, 0x200C, 0x200D, 0x2060, 0xFEFF, 0x00AD, 0x00A0, 0x2007, 0x202F].includes(ch.charCodeAt(0)))))
}

// ─── K. Phiếu MII → hoá đơn KiotViet của cửa hàng mẹ để trừ tồn (21/12/2026) ──────────────────────────────────────
/* Bảng MiiHoaDonKiotViet giả: đọc đúng từng câu SQL mà services/miiKiotViet.ts dùng (đổi câu SQL mà quên đây ⇒ ca đỏ). */
function taoDbKv(cauHinh: CauHinhMiiKv) {
    const dong = new Map<string, any>()
    const ghi: string[] = []
    // bản sao — chốt «để kho kiểm lại» ghi vào đây, không lan sang ca kiểm khác
    const cfg: CauHinhMiiKv = { ...cauHinh, khoKiem: { ...(cauHinh.khoKiem || {}) } }
    const db: DbRaw = {
        async $queryRawUnsafe(sql: string, ...v: any[]): Promise<any> {
            if (/FROM "public"\."MiiKiotVietCauHinh"/.test(sql)) return [{ ...cfg, chiNhanh: String(cfg.chiNhanh), nguoiBan: String(cfg.nguoiBan), kenh: cfg.kenh === null ? null : String(cfg.kenh), doiTacGiao: cfg.doiTacGiao === null ? null : String(cfg.doiTacGiao) }]
            if (/SELECT "sn","trangThai"/.test(sql)) return [...dong.values()].filter(d => d.con === v[0]).map(d => ({ ...d, kvId: d.kvId === null ? null : String(d.kvId) }))
            if (/^\s*DELETE FROM "public"\."MiiHoaDonKiotViet" h/.test(sql)) {
                // giống SQL thật: chỉ dòng bo_qua mà MỌI dòng bỏ đều thuộc danh sách mã
                const ds: string[] = JSON.parse(v[1]), ra: { sn: string }[] = []
                for (const [k, d] of [...dong]) {
                    const bq = d.chiTiet?.boQua
                    if (d.con === v[0] && d.trangThai === 'bo_qua' && Array.isArray(bq) && bq.length && bq.every((b: any) => b?.sku && ds.includes(b.sku))) { dong.delete(k); ra.push({ sn: d.sn }) }
                }
                ghi.push('molai ' + ra.length)
                return ra
            }
            if (/INSERT INTO "public"\."MiiHoaDonKiotViet" AS h/.test(sql) && /'dang_lap'/.test(sql)) {
                ghi.push('giu ' + v[1])
                const k = `${v[0]}|${v[1]}`, d = dong.get(k)
                if (!d) { dong.set(k, { con: v[0], sn: v[1], me: v[2], trangThai: 'dang_lap', kvId: null, kvMa: null, soLanThu: 1, loi: null }); return [{ sn: v[1] }] }
                if (d.trangThai === 'loi' && d.soLanThu < 3) { d.trangThai = 'dang_lap'; d.soLanThu++; d.loi = null; return [{ sn: v[1] }] }
                return []
            }
            throw new Error('SQL đọc lạ: ' + sql.slice(0, 80))
        },
        async $executeRawUnsafe(sql: string, ...v: any[]): Promise<number> {
            if (/^\s*(CREATE TABLE IF NOT EXISTS|ALTER TABLE)/.test(sql)) return 0
            if (/SET "khoKiem" = \$2::jsonb/.test(sql)) { cfg.khoKiem = JSON.parse(v[1]); ghi.push('khoKiem'); return 1 }
            const k = `${v[0]}|${v[1]}`, d = dong.get(k)
            if (/'bo_qua'/.test(sql)) {
                ghi.push('boqua ' + v[1])
                if (!d) { dong.set(k, { con: v[0], sn: v[1], me: v[2], trangThai: 'bo_qua', kvId: null, kvMa: null, soLanThu: 0, loi: null, chiTiet: JSON.parse(v[3]) }); return 1 }
                if (d.trangThai === 'loi') { d.trangThai = 'bo_qua'; return 1 }
                return 0
            }
            if (/GREATEST\("soLanThu" - 1, 0\)/.test(sql)) {
                ghi.push('tracho ' + v[1])
                if (!d || d.trangThai !== 'dang_lap') return 0
                d.trangThai = 'loi'; d.soLanThu = Math.max(d.soLanThu - 1, 0); d.loi = v[2]
                return 1
            }
            if (/SET "trangThai" = 'xong'/.test(sql)) {
                ghi.push('xong ' + v[1])
                if (!d) return 0
                Object.assign(d, { trangThai: 'xong', kvId: v[2] === null ? null : Number(v[2]), kvMa: v[3], soCai: v[4], tien: Number(v[5]), chiTiet: JSON.parse(v[6]), loi: null })
                return 1
            }
            if (/SET "trangThai" = \$3, "loi" = \$4/.test(sql)) {
                ghi.push(`${v[2]} ${v[1]}`)
                if (!d || (v.length > 4 && d.trangThai !== v[4])) return 0
                d.trangThai = v[2]; d.loi = v[3]
                return 1
            }
            throw new Error('SQL ghi lạ: ' + sql.slice(0, 80))
        },
    }
    return { db, dong, ghi, cfg }
}

/** Cửa hàng con giả: phiếu ONLINE-MII-… + đơn MII (mã vận đơn) — trả đúng các trường dịch vụ chọn */
function taoSpKv(phieu: { sn: string; status?: string; notes?: string; ngay: Date; taoLuc?: Date; dong: [sku: string, sl: number, donGia: number, giam?: number][] }[]) {
    return {
        transaction: {
            async findMany(q: any) {
                // bước 2 (dòng hàng) đọc theo id; bước 1 (đầu phiếu) KHÔNG được kéo dòng hàng
                if (q.where.id) return phieu.filter(p => q.where.id.in.includes(`id-${p.sn}`)).map(p => ({
                    id: `id-${p.sn}`,
                    items: p.dong.map(([sku, sl, donGia, giam]) => ({ sku, productName: `Hàng ${sku}`, quantity: sl, unitPrice: donGia, discount: giam ?? 0 })),
                }))
                if (q.select.items) throw new Error('đọc đầu phiếu mà kéo cả dòng hàng')
                const tu: Date = q.where.transactionDate.gte
                return phieu.filter(p => p.ngay >= tu).map(p => ({
                    id: `id-${p.sn}`, receiptNumber: `ONLINE-MII-${p.sn}`, status: p.status ?? 'partial', notes: p.notes ?? '', transactionDate: p.ngay, createdAt: p.taoLuc ?? p.ngay,
                }))
            },
        },
        onlineOrder: { async findMany(q: any) { return q.where.orderNumber.in.map((o: string) => ({ orderNumber: o, trackingNumber: `VD-${o}` })) } },
    }
}

function taoKvGia(ton: Record<string, number>, o: { loi?: (than: any, lan: number) => any; trangThai?: number; choAm?: boolean | 'loi' } = {}) {
    const lap: any[] = [], huy: number[] = []
    let lan = 0
    const kv: KvMii = {
        async hang(ma) {
            if (!(ma in ton)) return null
            return { id: 1000 + Object.keys(ton).indexOf(ma), code: ma, name: `KV ${ma}`, inventories: [{ branchId: 9, onHand: 999 }, { branchId: 7, onHand: ton[ma] }] }
        },
        async tao(than) {
            lan++
            const e = o.loi?.(than, lan)
            if (e) throw e
            lap.push(than)
            return { id: 5000 + lap.length, code: than.code, status: o.trangThai ?? 3, statusValue: o.trangThai === 1 ? 'Hoàn thành' : 'Đang xử lý' }
        },
        async huy(id) { huy.push(id); return { status: 2 } },
        async hoaDonTheoMa(ma) { const h = lap.find(x => x.code === ma); return h ? { id: 5000 + lap.indexOf(h) + 1, code: ma, status: 3 } : null },
        async choBanAm() { if (o.choAm === 'loi') throw new KiotVietError('KiotViet /settings lỗi HTTP 503', 503, 'bận'); return o.choAm === true },
    }
    return { kv, lap, huy }
}

async function phanK() {
    console.log('K. Phiếu MII → hoá đơn KiotViet (trừ tồn kho mẹ)')
    const p = (sn: string, ngay: Date, dong: [string, number, number][]): KVM.PhieuMiiKv =>
        ({ sn, soPhieu: `ONLINE-MII-${sn}`, ngay, vanDon: null, dong: dong.map(([sku, sl, thanhTien]) => ({ sku, ten: sku, sl, thanhTien })) })
    const hang = new Map<string, KVM.HangKv | null>([
        ['SP-A', { id: 11, ma: 'SP-A', ten: 'A', ton: 5 }],
        ['SP-B', { id: 12, ma: 'SP-B', ten: 'B', ton: 2 }],
        ['SP-C', null],
    ])
    const kh = KVM.keHoachHoaDonKv([
        p('TEST2', vn(2026, 12, 2, 9), [['SP-A', 2, 100001], ['SP-B', 3, 30000]]),
        p('TEST1', vn(2026, 12, 1, 9), [['SP-A', 1, 50000], ['SP-B', 1, 10000], ['SP-C', 1, 9000], ['SP-A', 0, 0]]),
        p('TEST3', vn(2026, 12, 3, 9), [['SP-B', 1, 10000]]),
    ], hang)
    ca('K1 mã cần nhiều hơn tồn KiotViet ⇒ bỏ CẢ MÃ (không trừ dở tới 0), kèm số còn / số cần', J(kh.maThieuTon) === J([{ sku: 'SP-B', can: 5, ton: 2 }])
        && kh.hoaDon.every(h => !h.dong.some(d => d.sku === 'SP-B')) && kh.hoaDon[0].boQua.some(b => b.sku === 'SP-B' && /còn 2.*cần 5/.test(b.lyDo)), J(kh.maThieuTon))
    ca('K2 KiotViet không có mã ⇒ bỏ dòng, nêu đúng lý do; số lượng 0 ⇒ bỏ dòng', J(kh.maKhongCo) === J(['SP-C'])
        && kh.hoaDon[0].boQua.some(b => b.sku === 'SP-C' && /không có mã/.test(b.lyDo)) && kh.hoaDon[0].boQua.some(b => /số lượng lạ/.test(b.lyDo)))
    ca('K3 xếp theo ngày bán; phiếu chỉ còn dòng bị bỏ ⇒ không tính là hoá đơn', J(kh.hoaDon.map(h => h.sn)) === J(['TEST1', 'TEST2', 'TEST3'])
        && kh.hoaDon[2].dong.length === 0 && kh.soHoaDon === 2 && kh.soCai === 3, J({ sn: kh.hoaDon.map(h => h.sn), so: kh.soHoaDon, cai: kh.soCai }))
    ca('K4 đơn giá = tiền cả dòng / số lượng, làm tròn đồng', kh.hoaDon[1].dong[0].donGia === 50001 && kh.tien === 50000 + 2 * 50001, J(kh.hoaDon[1].dong))

    const ch: CauHinhMiiKv = { con: 'CON', me: 'ME', bat: true, chiNhanh: 7, nguoiBan: 77, kenh: null, doiTacGiao: 88, tuNgay: '2026-11-01', khoKiem: {} }
    const than = KVM.thanHoaDonKv(kh.hoaDon[1], ch)
    ca('K5 thân hoá đơn cùng kiểu hoá đơn sàn KiotViet tự lập: khách lẻ, không thu tiền, COD, giao «đang giao» (KHÔNG «đã giao»)',
        than.customerId === undefined && than.totalPayment === 0 && than.usingCod === true && than.deliveryDetail.status === 2
        && than.deliveryDetail.partnerDeliveryId === 88 && than.saleChannelId === undefined && than.branchId === 7 && than.soldById === 77, J(than))
    ca('K6 mã HDMII_<số đơn>, ghi chú số đơn trên TỪNG dòng, ngày giờ VN không múi', than.code === 'HDMII_TEST2' && than.purchaseDate === '2026-12-02T09:00:00'
        && than.invoiceDetails.every((d: any) => d.note === 'Shopee MII TEST2'), J({ code: than.code, ngay: than.purchaseDate }))
    ca('K7 tồn lấy ĐÚNG chi nhánh cấu hình; không có dòng tồn chi nhánh ⇒ 0; không id ⇒ null',
        KVM.hangKvTu({ id: 5, code: 'X', name: 'X', inventories: [{ branchId: 9, onHand: 50 }, { branchId: 7, onHand: 3 }] }, 7)?.ton === 3
        && KVM.hangKvTu({ id: 5, code: 'X', inventories: [] }, 7)?.ton === 0 && KVM.hangKvTu({ code: 'X' }, 7) === null)

    // — dịch vụ trên bảng / cửa hàng / KiotViet giả —
    const phieuGia = [
        { sn: 'TEST1', ngay: vn(2026, 12, 1, 9), dong: [['SP-A', 1, 50000], ['SP-B', 1, 10000]] as [string, number, number][] },
        { sn: 'TEST2', ngay: vn(2026, 12, 2, 9), dong: [['SP-A', 2, 50000]] as [string, number, number][] },
        { sn: 'TEST3', ngay: vn(2026, 12, 3, 9), dong: [['SP-B', 5, 10000]] as [string, number, number][] },
        { sn: 'TEST0', ngay: vn(2026, 10, 1, 9), dong: [['SP-A', 1, 50000]] as [string, number, number][] }, // trước «từ ngày»
    ]
    {
        const { db, dong, ghi } = taoDbKv(ch); const { kv, lap } = taoKvGia({ 'SP-A': 10, 'SP-B': 3 })
        const kq = await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(phieuGia), db, kv, ch, apply: false })
        ca('K8 chạy thử: không gọi KiotViet ghi, không ghi bảng; phiếu trước «từ ngày» không tính', kq.ok && lap.length === 0 && dong.size === 0 && ghi.length === 0
            && kq.soPhieuDoc === 3 && kq.keHoach.soHoaDon === 2 && kq.keHoach.soCai === 3 && kq.keHoach.mau.length === 2, J({ kq: kq.keHoach, ghi }))
        const lech = await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(phieuGia), db, kv, ch, apply: true, xacNhan: { soHoaDon: 2, soCai: 4 } })
        ca('K9 con số đã gật lệch kế hoạch ⇒ KHÔNG ghi gì', !lech.ok && /kế hoạch đã đổi/.test(String(lech.loi)) && lap.length === 0 && ghi.length === 0, String(lech.loi))
        const kq2 = await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(phieuGia), db, kv, ch, apply: true, xacNhan: { soHoaDon: 2, soCai: 3 }, nghi: async () => { } })
        ca('K10 ghi: lập đúng 2 hoá đơn (dòng mã thiếu tồn bỏ), phiếu toàn dòng bị bỏ ⇒ dòng bo_qua, không gọi KiotViet',
            kq2.ok && lap.length === 2 && kq2.daLap.length === 2 && dong.get('CON|TEST3')?.trangThai === 'bo_qua' && dong.get('CON|TEST1')?.trangThai === 'xong'
            && dong.get('CON|TEST1')?.kvMa === 'HDMII_TEST1' && lap[0].invoiceDetails.length === 1 && lap[0].deliveryDetail.deliveryCode === 'VD-MII-TEST1', J({ kq2: kq2.daLap, dong: [...dong.values()] }))
        const kq3 = await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(phieuGia), db, kv, ch, apply: true, nghi: async () => { } })
        ca('K11 chạy lại không lập trùng', kq3.ok && lap.length === 2 && kq3.daLap.length === 0 && kq3.keHoach.soHoaDon === 0, J(kq3.keHoach))
        // S-Retail huỷ / trả hàng
        const huyPhieu = phieuGia.map(x => x.sn === 'TEST1' ? { ...x, status: 'voided' } : x.sn === 'TEST2' ? { ...x, status: 'voided', notes: `trả hàng ${DAU_CHO_HANG_VE}` } : x)
        const { kv: kv2, huy } = taoKvGia({ 'SP-A': 10, 'SP-B': 3 })
        const kq4 = await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(huyPhieu), db, kv: kv2, ch, apply: true, nghi: async () => { } })
        ca('K12 phiếu huỷ ⇒ huỷ hoá đơn KiotViet đúng MỘT lần; hàng trả còn trên đường về ⇒ ĐỢI', kq4.ok && J(huy) === J([5001]) && dong.get('CON|TEST1')?.trangThai === 'da_huy'
            && J(kq4.choHangVe) === J(['TEST2']) && dong.get('CON|TEST2')?.trangThai === 'xong', J({ huy, kq4: { daHuy: kq4.daHuy, cho: kq4.choHangVe } }))
        await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(huyPhieu), db, kv: kv2, ch, apply: true, nghi: async () => { } })
        ca('K13 chạy lại không huỷ lần hai', huy.length === 1, J(huy))
    }
    {
        // KiotViet từ chối (4xx) ⇒ chắc chắn chưa có hoá đơn ⇒ thử lại lượt sau, tối đa 3 lần
        const { db, dong } = taoDbKv(ch)
        const { kv, lap } = taoKvGia({ 'SP-A': 10, 'SP-B': 3 }, { loi: than => than.code === 'HDMII_TEST1' ? new KiotVietError('KiotViet POST /invoices lỗi HTTP 400: thử', 400, 'thử') : null })
        for (let i = 0; i < 4; i++) await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(phieuGia), db, kv, ch, apply: true, nghi: async () => { } })
        ca('K14 bị từ chối ⇒ dòng loi, thử lại đủ 3 lần rồi thôi; đơn khác vẫn lập', dong.get('CON|TEST1')?.trangThai === 'loi' && dong.get('CON|TEST1')?.soLanThu === 3
            && lap.length === 1 && dong.get('CON|TEST2')?.trangThai === 'xong', J([...dong.values()].map(d => [d.sn, d.trangThai, d.soLanThu])))
    }
    {
        // Lỗi mạng giữa chừng ⇒ không rõ đã lập chưa ⇒ giữ dang_lap, DỪNG lượt, lượt sau KHÔNG lập lại khi chưa chắc KiotViet giữ mã HDMII_
        const { db, dong } = taoDbKv(ch)
        const { kv, lap } = taoKvGia({ 'SP-A': 10, 'SP-B': 3 }, { loi: (_t, lan) => lan === 1 ? new KiotVietError('Lỗi mạng khi POST /invoices: hết giờ') : null })
        const a = await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(phieuGia), db, kv, ch, apply: true, nghi: async () => { } })
        const b = await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(phieuGia), db, kv, ch, apply: true, nghi: async () => { } })
        ca('K15 lỗi mạng ⇒ dang_lap + dừng lượt; lượt sau không lập lại đơn đó, chỉ báo «chưa rõ»', /không rõ/.test(String(a.dung)) && a.daLap.length === 0
            && dong.get('CON|TEST1')?.trangThai === 'dang_lap' && b.chuaRo.some(x => x.sn === 'TEST1') && !lap.some(x => x.code === 'HDMII_TEST1'),
            J({ a: a.dung, b: b.chuaRo, lap: lap.map(x => x.code) }))
    }
    {
        // KiotViet lập ra hoá đơn HOÀN THÀNH ⇒ sẽ chạy vào sổ mẹ ⇒ dừng ngay sau hoá đơn đầu
        const { db } = taoDbKv(ch)
        const { kv, lap } = taoKvGia({ 'SP-A': 10, 'SP-B': 3 }, { trangThai: 1 })
        const kq = await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(phieuGia), db, kv, ch, apply: true, nghi: async () => { } })
        ca('K16 hoá đơn ra «Hoàn thành» ⇒ dừng sau hoá đơn đầu', lap.length === 1 && /HOÀN THÀNH/.test(String(kq.dung)), String(kq.dung))
        const { db: db2 } = taoDbKv(ch)
        const { kv: kv3, lap: lap3 } = taoKvGia({ 'SP-A': 10, 'SP-B': 3 })
        await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(phieuGia), db: db2, kv: kv3, ch, apply: true, gioiHan: 1, nghi: async () => { } })
        ca('K17 giới hạn số hoá đơn một lượt', lap3.length === 1)
    }
    {
        // Đọc mã hàng KiotViet hỏng ⇒ dừng, không coi là «không có mã»
        const { db, dong } = taoDbKv(ch)
        const { kv } = taoKvGia({ 'SP-A': 10 })
        kv.hang = async () => { throw new KiotVietError('KiotViet /products/code/SP-A lỗi HTTP 500', 500, 'lỗi') }
        const kq = await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(phieuGia), db, kv, ch, apply: true, nghi: async () => { } })
        ca('K18 đọc mã hàng KiotViet hỏng ⇒ dừng cả lượt, không ghi', !kq.ok && /đọc mã .* hỏng/.test(String(kq.loi)) && dong.size === 0, String(kq.loi))
    }
    {
        // KiotViet quá tải (429) = chưa nhận yêu cầu ⇒ trả chỗ (không tính lần thử), dừng lượt; lượt sau lập được
        const { db, dong } = taoDbKv(ch)
        const { kv, lap } = taoKvGia({ 'SP-A': 10, 'SP-B': 3 }, { loi: (_t, lan) => lan === 1 ? new KiotVietError('KiotViet POST /invoices lỗi HTTP 429: chậm lại', 429, 'chậm lại') : null })
        const a = await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(phieuGia), db, kv, ch, apply: true, nghi: async () => { } })
        const truoc = { ...dong.get('CON|TEST1') }
        const b = await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(phieuGia), db, kv, ch, apply: true, nghi: async () => { } })
        ca('K22 429 ⇒ dừng lượt, dòng về loi KHÔNG tốn lần thử; lượt sau lập được', /quá tải/.test(String(a.dung)) && truoc.trangThai === 'loi' && truoc.soLanThu === 0
            && b.daLap.some(x => x.sn === 'TEST1') && lap.filter(x => x.code === 'HDMII_TEST1').length === 1, J({ a: a.dung, truoc, b: b.daLap }))
    }
    {
        // Chốt «để kho kiểm lại» (THUẦN): dòng mã chốt trên phiếu tạo trước/đúng mốc thì bỏ, KHÔNG tính vào tổng cần; phiếu sau mốc xét bình thường
        const den = vn(2026, 12, 5, 0)
        const cu = { ...p('CU', vn(2026, 12, 1, 9), [['SP-B', 4, 40000]]), taoLuc: vn(2026, 12, 1, 9) }
        const moi = { ...p('MOI', vn(2026, 12, 6, 9), [['SP-B', 2, 20000]]), taoLuc: vn(2026, 12, 6, 9) }
        const kh2 = KVM.keHoachHoaDonKv([cu, moi], hang, new Map([['SP-B', den]]))
        ca('K23 mã chốt: phiếu CŨ bỏ (lý do «để kho kiểm lại»), không tính vào tổng cần ⇒ phiếu MỚI vẫn trừ được', kh2.maThieuTon.length === 0
            && kh2.hoaDon[0].dong.length === 0 && /kho kiểm lại \(chốt/.test(kh2.hoaDon[0].boQua[0]?.lyDo || '') && kh2.hoaDon[1].dong[0]?.sl === 2 && kh2.soCai === 2,
            J(kh2.hoaDon.map(h => [h.sn, h.dong.length, h.boQua.map(b => b.lyDo)])))
        // SP-B × 1 (tồn đủ) — bỏ là NHỜ chốt, không phải nhờ luật thiếu tồn
        const khongLuc = KVM.keHoachHoaDonKv([{ ...p('KL', vn(2026, 12, 1, 9), [['SP-B', 1, 10000]]), taoLuc: undefined }], hang, new Map([['SP-B', den]]))
        ca('K24 phiếu không rõ lúc tạo ⇒ coi là CŨ (bỏ vì chốt, không trừ nhầm)', khongLuc.soHoaDon === 0 && khongLuc.maThieuTon.length === 0
            && /kho kiểm lại/.test(khongLuc.hoaDon[0].boQua[0]?.lyDo || ''), J(khongLuc.hoaDon[0].boQua))
    }
    {
        // Lượt lập bù chạy hai đợt (đo 21/12/2026): đợt 1 bị giới hạn cắt ⇒ đợt 2 KHÔNG được trừ dở mã đã quyết bỏ ở đợt 1
        const ds = [
            { sn: 'P1', ngay: vn(2026, 12, 1, 9), dong: [['SP-B', 2, 20000]] as [string, number, number][] },
            { sn: 'P2', ngay: vn(2026, 12, 2, 9), dong: [['SP-A', 1, 50000]] as [string, number, number][] },
            { sn: 'P3', ngay: vn(2026, 12, 3, 9), dong: [['SP-B', 2, 20000]] as [string, number, number][] },
        ]
        const { db, dong, cfg } = taoDbKv(ch)
        const { kv, lap } = taoKvGia({ 'SP-A': 10, 'SP-B': 3 })   // SP-B: cần 4 > tồn 3 ⇒ bỏ cả mã
        const a = await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(ds), db, kv, ch: { ...cfg }, apply: true, gioiHan: 1, nghi: async () => { } })
        ca('K25 ghi thật mà có mã thiếu tồn ⇒ chốt mã đó TRƯỚC khi lập (mốc = đầu lượt)', J(a.chotThem) === J(['SP-B']) && !!cfg.khoKiem['SP-B'], J({ chot: a.chotThem, kk: cfg.khoKiem }))
        const b = await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(ds), db, kv, ch: { ...cfg }, apply: true, nghi: async () => { } })
        ca('K26 đợt 2 (phần còn lại chỉ cần 2 ≤ tồn 3) vẫn KHÔNG trừ mã đã chốt — phiếu cũ thành bo_qua', lap.length === 1 && b.daLap.length === 0
            && dong.get('CON|P3')?.trangThai === 'bo_qua' && dong.get('CON|P1')?.trangThai === 'bo_qua', J({ lap: lap.map(x => x.code), b: b.keHoach, dong: [...dong.values()].map(d => [d.sn, d.trangThai]) }))
        const sau = [...ds, { sn: 'P4', ngay: vn(2026, 12, 4, 9), taoLuc: new Date(Date.now() + 3600_000), dong: [['SP-B', 1, 20000]] as [string, number, number][] }]
        const c = await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(sau), db, kv, ch: { ...cfg }, apply: true, nghi: async () => { } })
        ca('K27 đơn MỚI (phiếu tạo sau mốc chốt) của mã đã chốt vẫn được trừ', c.daLap.length === 1 && c.daLap[0].sn === 'P4', J(c.daLap))
        const tin = tinChotKhoKiem(a)
        ca('K28 lượt tự động chốt mã ⇒ có tin báo nêu mã + tồn/cần; lượt không chốt ⇒ không tin', !!tin && /SP-B \(tồn 3, đơn cần 4\)/.test(tin.message)
            && tinChotKhoKiem(b) === null && tinChotKhoKiem(c) === null, J(tin))
        const svc = fs.readFileSync(path.join(__dirname, '..', 'src/services/miiKiotViet.ts'), 'utf8')
        const nhip = svc.slice(svc.indexOf('export async function nhipKvMii'))
        ca('K29 nhịp phút 41 gửi tin mã thiếu tồn bằng type CÓ SẴN (warning) kèm id bản ghi, lỗi gửi không làm hỏng lượt',
            /tinChotKhoKiem\(kq\)/.test(nhip) && /type: 'warning'/.test(nhip) && /sendPushToStore\(sp, tin\.title, tin\.message, \{ id: n\.id, type: 'warning' \}\)/.test(nhip)
            && /catch \(e: any\) \{ console\.warn\(`\[MII→KiotViet\] \$\{con\}: không gửi được tin/.test(nhip))
    }
    {
        // KiotViet CHO BÁN KHI HẾT HÀNG (chủ shop bật 22/12/2026) ⇒ không bỏ mã thiếu tồn; mã KiotViet không có vẫn bỏ
        const hai = [p('A1', vn(2026, 12, 1, 9), [['SP-B', 5, 50000], ['SP-C', 1, 10000]])]
        const khong = KVM.keHoachHoaDonKv(hai, hang, new Map(), false), co = KVM.keHoachHoaDonKv(hai, hang, new Map(), true)
        ca('K30 cho bán âm ⇒ mã thiếu tồn vẫn lập (không maThieuTon); tắt ⇒ bỏ như cũ; mã KiotViet không có vẫn bỏ',
            khong.maThieuTon.length === 1 && khong.soHoaDon === 0 && co.maThieuTon.length === 0 && co.soCai === 5
            && co.hoaDon[0].boQua.some(b => b.sku === 'SP-C' && /không có mã/.test(b.lyDo)), J({ khong: khong.maThieuTon, co: co.hoaDon[0] }))
        const ds = [{ sn: 'Q1', ngay: vn(2026, 12, 1, 9), dong: [['SP-B', 9, 90000]] as [string, number, number][] }]
        const g1 = taoDbKv(ch), k1 = taoKvGia({ 'SP-B': 3 }, { choAm: true })
        const a = await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(ds), db: g1.db, kv: k1.kv, ch: { ...g1.cfg }, apply: true, nghi: async () => { } })
        ca('K31 lượt thật đọc cài đặt KiotViet: cho bán âm ⇒ lập đủ 9 cái dù tồn 3, không chốt mã', a.ok && a.keHoach.choBanAm === true
            && k1.lap.length === 1 && k1.lap[0].invoiceDetails[0].quantity === 9 && !a.chotThem && !Object.keys(g1.cfg.khoKiem).length, J({ kh: a.keHoach, chot: a.chotThem }))
        const g2 = taoDbKv(ch), k2 = taoKvGia({ 'SP-B': 3 }, { choAm: 'loi' })
        const b = await chayHoaDonKvMii({ con: 'CON', sp: taoSpKv(ds), db: g2.db, kv: k2.kv, ch: { ...g2.cfg }, apply: true, nghi: async () => { } })
        ca('K32 đọc cài đặt KiotViet hỏng ⇒ DỪNG, không lập, không chốt mã (không đoán)', !b.ok && /cài đặt KiotViet/.test(String(b.loi))
            && k2.lap.length === 0 && g2.dong.size === 0 && !Object.keys(g2.cfg.khoKiem).length, String(b.loi))
        // Mở lại: chỉ dòng bo_qua mà MỌI dòng bỏ thuộc mã cho trước; bỏ chốt đúng mã đó
        const g3 = taoDbKv({ ...ch, khoKiem: { 'SP-B': '2026-12-19T09:23:00.000Z', 'SP-C': '2026-12-19T09:23:00.000Z' } })
        const dat = (sn: string, trangThai: string, skus: string[]) => g3.dong.set(`CON|${sn}`, { con: 'CON', sn, me: 'ME', trangThai, kvId: trangThai === 'xong' ? 77 : null, kvMa: null, soLanThu: 0, loi: null, chiTiet: { boQua: skus.map(sku => ({ sku, sl: 1, lyDo: 'x' })) } })
        dat('R1', 'bo_qua', ['SP-B']); dat('R2', 'bo_qua', ['SP-C']); dat('R3', 'bo_qua', ['SP-B', 'SP-C']); dat('R4', 'xong', ['SP-B']); dat('R5', 'bo_qua', [])
        const m = await moLaiBoQuaKvMii(g3.db, 'CON', ['SP-B'])
        ca('K33 mở lại: xoá ĐÚNG dòng bo_qua chỉ vì mã đó (R1), giữ dòng có mã khác / đã có hoá đơn / không dòng; bỏ chốt đúng mã',
            J(m.sn) === J(['R1']) && !g3.dong.has('CON|R1') && ['R2', 'R3', 'R4', 'R5'].every(sn => g3.dong.has(`CON|${sn}`))
            && !g3.cfg.khoKiem['SP-B'] && !!g3.cfg.khoKiem['SP-C'], J({ sn: m.sn, kk: g3.cfg.khoKiem }))
    }
    const doc = (f: string) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')
    {
        const ad = doc('src/routes/admin.ts')
        const mo = ad.slice(ad.indexOf('if (b.moLai) {'), ad.indexOf('if (b.xem === true) {'))
        ca('K34 đường quản trị moLai giữ CÙNG khoá việc nền với lượt lập (không xoá dòng giữa lúc nhịp phút 41 đang lập)',
            /giuKhoaViec\(S\.khoaViecKvMii\(con\)/.test(mo) && /finally \{ await khoaViec\.tra\(\) \}/.test(mo))
    }
    ca('K19 dây: đồng bộ hoá đơn KiotViet vẫn CHỈ nhận hoá đơn hoàn thành — hoá đơn MII «Đang xử lý» không vào sổ cửa hàng mẹ',
        /if \(Number\(kv\?\.status\) !== 1\)/.test(doc('src/services/kiotvietSync.ts')))
    ca('K20 nhịp riêng phút 41 gọi bước KiotViet (không chen vào ngân sách lượt đọc bảng MII phút 11)',
        /getUTCMinutes\(\) === 41\) \{[\s\S]{0,160}nhipKvMii\(/.test(doc('src/routes/cronTick.ts')) && !/nhipKvMii|miiKiotViet/.test(doc('src/services/miiShopee.ts')))
    ca('K21 đường quản trị ghi thật giữ CÙNG khoá việc nền với nhịp hằng giờ', /giuKhoaViec\(S\.khoaViecKvMii\(con\)/.test(doc('src/routes/admin.ts'))
        && /giuKhoaViec\(khoaViecKvMii\(con\)/.test(doc('src/services/miiKiotViet.ts')))
}

async function main() {
    phanA(); phanB(); phanC(); phanD(); phanE()
    await phanF()
    phanG()
    await phanH()
    phanZ()
    await phanK()
    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exit(1)
}
main().catch(e => { console.error(e); process.exit(1) })
