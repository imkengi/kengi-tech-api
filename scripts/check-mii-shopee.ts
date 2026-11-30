/**
 * check-mii-shopee — đơn Shopee MII (S-Retail MUA hàng theo giá nhập, gửi đơn qua Google Sheet). 30/11/2026.
 *
 *   A–E  phần THUẦN (lib/miiShopee.ts): đọc ô tiền/ngày/%/mã, dò dòng tiêu đề, trạng thái, gom đơn, ghép mã hàng, kế hoạch ghi sổ.
 *   F    một lượt ĐẦY ĐỦ (services/miiShopee.ts) trên prisma giả: đọc thử KHÔNG ghi gì → lưu đơn chưa ghi sổ → lên phiếu bán CHỊU
 *        + trừ kho + ghi nợ → chạy lại không ghi trùng → tệp báo huỷ thì trả kho + xoá nợ ĐÚNG MỘT lần → đơn đã ghi mà tệp đổi
 *        dòng / lùi trạng thái thì CHỈ BÁO → P2002 / lỗi giữa chừng cuộn lại cả giao dịch; mọi lệnh ghi lúc lên/huỷ phiếu đi qua
 *        client giao dịch.
 *   Z    dây chặn: các đường chung (bút toán 131-SAN, phí sàn, HĐĐT người mua, kiểm lại đơn, thuế, dọn đơn, đổi trạng thái tay,
 *        đảo đơn, lập phiếu đơn sàn) phải chừa đơn MII — thiếu một chỗ là doanh thu/nợ/kho bị ghi hai lần hoặc sai tài khoản.
 *
 * DỮ LIỆU GIẢ HOÀN TOÀN (repo công khai): mã đơn TEST…, mã phân loại 9000…, mã hàng thử, giá tròn.
 * Chạy: npm run check:mii
 */
import fs from 'fs'
import path from 'path'
import * as M from '../src/lib/miiShopee'
import { chayLuotMii, gianhLuotMii, huyDonMii, type PhuThuocMii } from '../src/services/miiShopee'
import { detectOnlinePlatform } from '../src/lib/autoJournal'
import { sanCuaDon } from '../src/lib/ghiSoDongBo'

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

interface KhoGia {
    don: Map<string, any>; phieu: any[]; khach: any[]; no: any[]; the: any[]
    coBang: boolean; miiSp: any[]; exec: string[]; kenh: Map<string, any>
}

function taoKho(o: { anhXa?: any[]; miiSp?: any[]; p2002?: string[]; coBang?: boolean } = {}) {
    const st: KhoGia = { don: new Map(), phieu: [], khach: [], no: [], the: [], coBang: o.coBang ?? true, miiSp: o.miiSp || [], exec: [], kenh: new Map() }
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
            updateMany: a => {
                const k = st.kenh.get(a.where.id)
                const a1 = k?.lastSyncAt ? new Date(k.lastSyncAt).getTime() : null
                const a2 = a.where.lastSyncAt ? new Date(a.where.lastSyncAt).getTime() : null
                if (!k || a1 !== a2) return { count: 0 }
                Object.assign(k, a.data); return { count: 1 }
            },
        },
        onlineOrder: {
            findMany: a => [...st.don.values()].filter(d => a.where.orderNumber.in.includes(d.orderNumber)).map(clone),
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
            findMany: a => st.phieu.filter(p => a.where.receiptNumber.in.includes(p.receiptNumber)).map(p => ({ id: p.id, receiptNumber: p.receiptNumber, status: p.status })),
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
            if (p === '$queryRawUnsafe') return async (sql: string) => {
                if (/to_regclass/.test(sql)) return [{ co: st.coBang }]
                if (/FROM "MiiSanPham"/.test(sql)) return st.coBang ? st.miiSp.map(clone) : []
                throw new Error('SQL đọc lạ: ' + sql.slice(0, 60))
            }
            if (p === '$executeRawUnsafe') return async (sql: string) => {
                ghi.push('exec')
                if (dangGD && !laTx) ngoaiGD.push('exec')
                if (/CREATE TABLE/.test(sql)) st.coBang = true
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

function taoPhu(lay: () => M.BangTho[], o: { tonHong?: string } = {}) {
    const ton: { id: string; delta: number; ly: string }[] = []
    const but: string[] = [], dao: string[] = [], tru: string[] = [], hoan: string[] = [], bao: string[] = []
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
    }
    return { phu, ton, but, dao, tru, hoan, bao }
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

// ─── Z. Dây chặn ở các đường chung ───────────────────────────────────────────────
function phanZ() {
    const doc = (f: string) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')
    ca('Z1 bút toán: phiếu ONLINE-MII- không phải đơn sàn (không vào 131-SAN)', detectOnlinePlatform(PHIEU('A')) === null && detectOnlinePlatform('ONLINE-SPE-1') === 'shopee' && detectOnlinePlatform('ONLINE-XYZ-1') === 'online')
    ca('Z1 mã nền tảng không chứa "shopee" (nhiều chỗ so includes)', !/shopee|tiktok|lazada/i.test(M.NEN_TANG_MII) && sanCuaDon(M.NEN_TANG_MII) === 'online')
    ca('Z2 lập phiếu đơn sàn (orderSync) bỏ đơn mii', /String\(order\.platform \|\| ''\) === 'mii'\) return false/.test(doc('src/services/orderSync.ts')))
    ca('Z3 thẻ phí sàn giữ lại bỏ phiếu MII', /NOT LIKE 'ONLINE-MII-%'/.test(doc('src/lib/phiSanGiuLai.ts')))
    ca('Z4 hàng chờ HĐĐT người mua bỏ đơn mii', /COALESCE\(o\.platform, ''\) <> 'mii'/.test(doc('src/routes/einvoice.ts')))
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
    ca('Z12 không ký tự vô hình dạng chữ trong mã nguồn MII (dễ bị xoá nhầm)', ['src/lib/miiShopee.ts', 'src/services/miiShopee.ts', 'src/routes/miiShopee.ts']
        .every(f => ![...doc(f)].some(ch => [0x200B, 0x200C, 0x200D, 0x2060, 0xFEFF, 0x00AD, 0x00A0, 0x2007, 0x202F].includes(ch.charCodeAt(0)))))
}

async function main() {
    phanA(); phanB(); phanC(); phanD(); phanE()
    await phanF()
    phanZ()
    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exit(1)
}
main().catch(e => { console.error(e); process.exit(1) })
