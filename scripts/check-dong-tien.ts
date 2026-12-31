/**
 * Kiểm DÒNG TIỀN THEO KỲ — npx tsx scripts/check-dong-tien.ts
 *
 * Chủ shop 02/12/2026: "sửa lại phần dòng tiền cho dễ nhìn và hoạt động đúng". Lõi ở lib/dongTien.ts, đường
 * GET /api/cash-flow. Sai ở đây là: tổng chi cộng phiếu ngoài kỳ / phiếu chờ duyệt, phiếu bán chưa thu đồng nào
 * hiện thành tiền vào, phiếu thu KiotViet đếm hai lần (mẩu trên hoá đơn + dòng phiếu) hoặc biến mất, lần trả nợ
 * nằm sai ngày, ngày lệch 7 tiếng ở biên, chuyển/rút tiền bị cộng như chi phí — nên mỗi thứ một ca.
 * Dữ liệu GIẢ hoàn toàn (repo công khai): tên khách / NCC / số tiền bịa, Prisma giả, không đụng CSDL thật.
 */
import fs from 'fs'
import path from 'path'
import {
    tinhDongTien, docDongTien, mocKy, ngayVNCua, cacNgay, LoiKy, laDonSan,
    phuongThucThanhToan, phuongThucPhieuChi, phuongThucPhieuThu, nhomSoQuyKV, nhomTheoLoaiChi, idThanhToanTuKhoaCollect, chuanTen,
    type HoaDonVao, type TraNoVao, type PhieuThuVao, type PhieuChiVao, type DauVaoDongTien, type KetQuaDongTien,
} from '../src/lib/dongTien'
import { mocNgayLoc } from '../src/lib/vnTime'
import type { PhieuThuRiengKV } from '../src/lib/phieuThuKiotViet'
import { phieuTraGia, themHangTra } from './gia-hang-tra'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? `\n      thực tế: ${JSON.stringify(thucTe, null, 0).slice(0, 600)}` : ''}`) }
}
const D = (s: string) => new Date(s)
const TU = '2026-11-01', DEN = '2026-11-30'
const tim = (kq: KetQuaDongTien, id: string) => kq.dong.find(d => d.id === id)

/* ───────────── bộ dữ liệu giả cho lõi thuần ───────────── */
const hd = (id: string, o: Partial<HoaDonVao> & { ngayBan: Date }): HoaDonVao => ({
    id, receiptNumber: id.toUpperCase(), status: 'completed', total: 0, amountReceived: 0, change: 0,
    customerId: null, customerName: null, payments: [], ...o,
})
const p = (id: string, type: string, amount: number, reference: string | null = null) => ({ id, type, amount, reference })

const HOA_DON: HoaDonVao[] = [
    hd('hd1', { ngayBan: D('2026-11-05T03:00:00Z'), total: 500_000, payments: [p('p1', 'cash', 500_000)] }),
    hd('hd2', { ngayBan: D('2026-11-06T03:00:00Z'), status: 'partial', total: 1_000_000, customerId: 'c2', customerName: 'Khách B',
        payments: [p('p2a', 'cash', 300_000), p('p2b', 'credit', 700_000)] }),
    // mẩu TTHD (thu lúc bán) ở lại; mẩu TT riêng có trong danh sách phiếu kỳ ⇒ đếm ở dòng phiếu thu
    hd('hd3', { ngayBan: D('2026-11-08T03:00:00Z'), status: 'partial', total: 800_000, customerId: 'c3', customerName: 'Khách C',
        payments: [p('p3a', 'cash', 200_000, 'TTHD000111'), p('p3b', 'bank_transfer', 600_000, 'TT000222')] }),
    // mẩu TT riêng thu NGOÀI kỳ ⇒ rời dòng, thành thuSau
    hd('hd4', { ngayBan: D('2026-11-09T03:00:00Z'), total: 400_000, payments: [p('p4a', 'cash', 100_000), p('p4b', 'cash', 300_000, 'TT000333')] }),
    // mẩu TT riêng thu TRONG kỳ nhưng phiếu không có trong danh sách (bị cắt) ⇒ ở lại dòng bán
    hd('hd5', { ngayBan: D('2026-11-09T05:00:00Z'), total: 250_000, payments: [p('p5', 'cash', 250_000, 'TT000444')] }),
    // không có dòng thanh toán
    hd('hd6', { ngayBan: D('2026-11-10T03:00:00Z'), total: 700_000, amountReceived: 700_000 }),
    hd('hd7', { ngayBan: D('2026-11-10T04:00:00Z'), total: 5_000_000, amountReceived: 0 }),
    hd('hd8', { ngayBan: D('2026-11-10T05:00:00Z'), total: 300_000, amountReceived: 500_000, change: 200_000 }),
    // trả nợ ở Kengi: p10b trả 02/12 (ngoài kỳ) ⇒ rời dòng bán, không tính kỳ này
    hd('hd10', { ngayBan: D('2026-11-12T03:00:00Z'), status: 'partial', total: 500_000, customerId: 'c10', customerName: 'Khách J',
        payments: [p('p10a', 'cash', 100_000), p('p10b', 'transfer', 200_000)] }),
    // trả nợ ở Kengi trong kỳ ⇒ dòng «Thu nợ» riêng ngày 25/11
    hd('hd11', { ngayBan: D('2026-11-13T03:00:00Z'), total: 200_000, customerId: 'c11', customerName: 'Khách K',
        payments: [p('p11a', 'cash', 50_000), p('p11b', 'cash', 150_000)] }),
    hd('hd12', { ngayBan: D('2026-11-14T03:00:00Z'), status: 'voided', total: 999_000, payments: [p('p12', 'cash', 999_000)] }),
    hd('rf-0001', { receiptNumber: 'RF-0001', ngayBan: D('2026-11-15T03:00:00Z'), total: -150_000 }),
    // biên ngày: 30/11 17:30 UTC = 01/12 00:30 giờ VN (ngoài kỳ); 31/10 17:30 UTC = 01/11 00:30 VN (trong kỳ)
    hd('hd14', { ngayBan: D('2026-11-30T17:30:00Z'), total: 80_000, payments: [p('p14', 'cash', 80_000)] }),
    hd('hd15', { ngayBan: D('2026-10-31T17:30:00Z'), total: 60_000, payments: [p('p15', 'cash', 60_000)] }),
]
const PHIEU_KV: PhieuThuRiengKV[] = [{
    ma: 'TT000222', ngay: D('2026-11-20T02:00:00Z'), soTien: 900_000, soTienKV: 900_000, khachId: 'c3', khachTen: 'Khách C',
    phuongThuc: 'bank_transfer', khongGanHoaDon: false,
    hoaDon: [{ ma: 'HDCU', ngay: D('2026-10-02T02:00:00Z'), soTien: 300_000 }, { ma: 'HD3', ngay: D('2026-11-08T03:00:00Z'), soTien: 600_000 }],
}]
const NGAY_KV = new Map<string, Date>([
    ['TT000222', D('2026-11-20T02:00:00Z')],
    ['TT000333', D('2026-12-03T02:00:00Z')],
    ['TT000444', D('2026-11-10T02:00:00Z')],
])
const TRA_NO: TraNoVao[] = [
    { paymentId: 'p9', luc: D('2026-11-15T09:00:00Z'), type: 'cash', amount: 400_000, transactionId: 'hd9', receiptNumber: 'HD9', customerId: 'c9', customerName: 'Khách I' },
    { paymentId: 'p10b', luc: D('2026-12-02T02:00:00Z'), type: 'transfer', amount: 200_000, transactionId: 'hd10', receiptNumber: 'HD10', customerId: 'c10', customerName: 'Khách J' },
    { paymentId: 'p11b', luc: D('2026-11-25T02:00:00Z'), type: 'cash', amount: 150_000, transactionId: 'hd11', receiptNumber: 'HD11', customerId: 'c11', customerName: 'Khách K' },
]
const pt = (id: string, o: Partial<PhieuThuVao>): PhieuThuVao => ({
    id, description: 'Phiếu thu', amount: 0, category: 'other', date: D('2026-11-07T03:00:00Z'), receivedVia: 'Tiền mặt',
    bankAccountId: null, customerId: null, customerName: null, reference: null, status: 'active', ...o,
})
const PHIEU_THU: PhieuThuVao[] = [
    pt('r1', { category: 'debt_collection', amount: 350_000, customerName: 'Khách L', description: 'Thu nợ' }),
    pt('r2', { category: 'rental', amount: 2_000_000, receivedVia: 'Chuyển khoản', description: 'Cho thuê mặt bằng' }),
    pt('r3', { amount: 120_000, status: 'cancelled' }),
    pt('r4', { amount: 999_000, date: D('2026-12-05T03:00:00Z') }),   // ngoài kỳ
]
const pc = (id: string, o: Partial<PhieuChiVao>): PhieuChiVao => ({
    id, description: 'Phiếu chi', amount: 0, category: 'other', date: D('2026-11-16T03:00:00Z'), paidBy: null,
    bankAccountId: null, status: 'active', supplierName: null, sourceRef: null, ...o,
})
const PHIEU_CHI: PhieuChiVao[] = [
    pc('e1', { category: 'supplier_payment', amount: 3_000_000, paidBy: 'bank', supplierName: 'Công ty Giả' }),
    pc('e2', { category: 'salary', amount: 5_000_000, paidBy: 'cash' }),
    pc('e3', { category: 'purchase', amount: 1_200_000 }),
    pc('e4', { category: 'other', amount: 400_000, paidBy: 'cash' }),
    pc('e5', { category: 'Sổ quỹ KiotViet', status: 'pending', sourceRef: 'KV|PC000010', amount: 1_500_000, description: 'Tiền trả NCC — Công ty Giả' }),
    pc('e6', { category: 'Sổ quỹ KiotViet', status: 'pending', sourceRef: 'KV|PC000011', amount: 800_000, description: 'Chuyển rút — Chủ cửa hàng' }),
    pc('e7', { category: 'Sổ quỹ KiotViet', status: 'pending', sourceRef: 'KV|PC000012', amount: 90_000, description: 'Vận Chuyển — Nhà xe' }),
    pc('e8', { category: 'Hoá đơn đầu vào', status: 'pending', sourceRef: '0100000000|C26TAA|123', amount: 660_000 }),
    pc('e9', { category: 'other', status: 'cancelled', amount: 50_000 }),
    pc('e10', { category: 'Sổ quỹ KiotViet', status: 'active', sourceRef: 'KV|PC000013', amount: 700_000, description: 'Tiền trả NCC — Công ty Giả' }),
    pc('e11', { category: 'other', amount: 777_000, date: D('2026-10-31T16:59:59Z') }),   // 31/10 23:59 VN — ngoài kỳ
]
const dauVao = (o: Partial<DauVaoDongTien> = {}): DauVaoDongTien => ({
    tu: TU, den: DEN, hoaDon: HOA_DON, phieuThuKV: PHIEU_KV, ngayThuKV: NGAY_KV, traNo: TRA_NO,
    phieuThu: PHIEU_THU, phieuChi: PHIEU_CHI, donSan: { soDon: 12, tien: 3_456_000 }, hoanKhach: [], ...o,
})

async function main() {
    console.log('\n1. Ngày VN và kỳ')
    ok('1a. 30/11 17:30 UTC là ngày 01/12 giờ VN (không theo múi máy)', ngayVNCua(D('2026-11-30T17:30:00Z')) === '2026-12-01')
    const k = mocKy('2026-11-01', '2026-11-30')
    ok('1b. Kỳ 01–30/11: bắt đầu 31/10 17:00 UTC, kết thúc (không gồm) 30/11 17:00 UTC, 30 ngày',
        k.batDau.toISOString() === '2026-10-31T17:00:00.000Z' && k.ketThuc.toISOString() === '2026-11-30T17:00:00.000Z' && k.soNgay === 30, k)
    const loi = (f: () => any) => { try { f(); return null } catch (e) { return e } }
    ok('1c. Ngày không có thật (30/02) ⇒ lỗi kỳ', loi(() => mocKy('2026-02-30', '2026-03-01')) instanceof LoiKy)
    ok('1d. Đầu sau cuối ⇒ lỗi kỳ', loi(() => mocKy('2026-11-30', '2026-11-01')) instanceof LoiKy)
    ok('1e. 366 ngày (năm nhuận 2024) được; 367 ngày ⇒ lỗi kỳ',
        loi(() => mocKy('2024-01-01', '2024-12-31')) === null && loi(() => mocKy('2024-01-01', '2025-01-01')) instanceof LoiKy)
    ok('1f. Sai dạng ngày ⇒ lỗi kỳ (không rơi vào 500)', loi(() => mocKy('01/11/2026', '2026-11-30')) instanceof LoiKy)
    ok('1g. cacNgay đủ 30 ngày, đầu/cuối đúng', (() => { const c = cacNgay(TU, DEN); return c.length === 30 && c[0] === TU && c[29] === DEN })())
    ok('1h. Ô lọc danh sách: "2026-12-01" cuối ngày = 16:59:59.999 UTC, đầu ngày = 30/11 17:00 UTC; ISO đủ giờ giữ nguyên',
        mocNgayLoc('2026-12-01', 'cuoi').toISOString() === '2026-12-01T16:59:59.999Z'
        && mocNgayLoc('2026-12-01', 'dau').toISOString() === '2026-11-30T17:00:00.000Z'
        && mocNgayLoc('2026-12-01T05:00:00.000Z', 'cuoi').toISOString() === '2026-12-01T05:00:00.000Z')

    console.log('\n2. Phân loại')
    ok('2a. Kiểu thanh toán: cash→tiền mặt; bank_transfer/transfer/bank/VIETQR/card/MIXEDCARD/ewallet/MOMO_WALLET→chuyển khoản; COD/rỗng→khác',
        phuongThucThanhToan('cash') === 'tien-mat'
        && ['bank_transfer', 'transfer', 'bank', 'VIETQR', 'card', 'MIXEDCARD', 'ewallet', 'MOMO_WALLET'].every(t => phuongThucThanhToan(t) === 'chuyen-khoan')
        && phuongThucThanhToan('COD') === 'khac' && phuongThucThanhToan('') === 'khac')
    ok('2b. Phiếu chi paidBy: bank→chuyển khoản (trang cũ hiện «tiền mặt»), cash→tiền mặt, null/Admin→khác',
        phuongThucPhieuChi('bank') === 'chuyen-khoan' && phuongThucPhieuChi('cash') === 'tien-mat'
        && phuongThucPhieuChi(null) === 'khac' && phuongThucPhieuChi('Admin') === 'khac')
    ok('2c. Phiếu thu: Tiền mặt / Chuyển khoản', phuongThucPhieuThu('Tiền mặt') === 'tien-mat' && phuongThucPhieuThu('Chuyển khoản') === 'chuyen-khoan' && phuongThucPhieuThu(null) === 'khac')
    ok('2d. Nhóm sổ quỹ KiotViet: Tiền trả NCC→trả NCC; Chuyển rút / Rút tiền→chuyển-rút; «Vận Chuyển» KHÔNG phải chuyển quỹ; Lương→lương',
        nhomSoQuyKV('Tiền trả NCC — A') === 'tra-ncc' && nhomSoQuyKV('Chuyển rút — B') === 'chuyen-rut' && nhomSoQuyKV('Rút tiền — C') === 'chuyen-rut'
        && nhomSoQuyKV('Vận Chuyển — D') === 'chi-phi' && nhomSoQuyKV('Sổ quỹ KiotViet') === 'chi-phi' && nhomSoQuyKV('Lương — E') === 'luong')
    ok('2e. Loại phiếu chi: supplier_payment→trả NCC (trang cũ ghi «Chi phí»), salary→lương, purchase→nhập hàng',
        nhomTheoLoaiChi('supplier_payment') === 'tra-ncc' && nhomTheoLoaiChi('salary') === 'luong' && nhomTheoLoaiChi('purchase') === 'nhap-hang' && nhomTheoLoaiChi('rent') === 'chi-phi')
    ok('2f. Đơn sàn: tiền tố ONLINE-/SPE-/TIK-/LZD- hoặc kênh sàn (mọi kiểu chữ); bán tại quầy thì không',
        laDonSan({ receiptNumber: 'SPE-1' }) && laDonSan({ receiptNumber: 'X1', channel: 'Shopee' }) && laDonSan({ receiptNumber: 'X2', channel: 'TIKTOK' })
        && !laDonSan({ receiptNumber: 'HD000123', channel: 'direct' }))
    ok('2g. Khoá bút toán trả nợ COLLECT-<HĐ có gạch>-<payment>: lấy khúc sau gạch cuối', idThanhToanTuKhoaCollect('COLLECT-HD-0001.01-ckxyz123') === 'ckxyz123')

    console.log('\n3. Thu tiền bán hàng')
    const kq = tinhDongTien(dauVao())
    ok('3a. Phiếu tiền mặt: một dòng Bán hàng đúng ngày VN, tiền mặt', (() => { const d = tim(kq, 'hd:hd1'); return d?.tien === 500_000 && d.ngay === '2026-11-05' && d.phuongThuc === 'tien-mat' && d.nhom === 'ban-hang' })(), tim(kq, 'hd:hd1'))
    ok('3b. Bán chịu: chỉ phần đã thu lúc bán vào dòng tiền', tim(kq, 'hd:hd2')?.tien === 300_000, tim(kq, 'hd:hd2'))
    ok('3c. Mẩu phiếu thu riêng KiotViet (có trong danh sách kỳ) rời dòng bán; mẩu TTHD ở lại', tim(kq, 'hd:hd3')?.tien === 200_000, tim(kq, 'hd:hd3'))
    ok('3d. Mẩu thu ở kỳ khác rời dòng bán, ghi vào thuSau (để trang nói ra)', (() => { const d = tim(kq, 'hd:hd4'); return d?.tien === 100_000 && d.thuSau?.length === 1 && d.thuSau[0].ma === 'TT000333' && d.thuSau[0].ngay === '2026-12-03' })(), tim(kq, 'hd:hd4'))
    ok('3e. Ngày thu trong kỳ mà phiếu không có trong danh sách (bị cắt) ⇒ mẩu Ở LẠI dòng bán (không mất tiền)', tim(kq, 'hd:hd5')?.tien === 250_000, tim(kq, 'hd:hd5'))
    ok('3f. Không có dòng thanh toán: lấy tiền khách đưa (có ghi chú, cách trả «khác»)', (() => { const d = tim(kq, 'hd:hd6'); return d?.tien === 700_000 && d.phuongThuc === 'khac' && !!d.ghiChu })(), tim(kq, 'hd:hd6'))
    ok('3g. Phiếu completed KHÔNG có dòng thanh toán và tiền khách đưa = 0 ⇒ KHÔNG coi như đã thu', !tim(kq, 'hd:hd7'))
    ok('3h. Tiền khách đưa trừ tiền thối, kẹp ≤ tổng phiếu', tim(kq, 'hd:hd8')?.tien === 300_000, tim(kq, 'hd:hd8'))
    ok('3i. Phiếu đã huỷ không vào dòng tiền', !tim(kq, 'hd:hd12'))
    ok('3j. Biên ngày: 01/12 00:30 VN ngoài kỳ tháng 11; 01/11 00:30 VN trong kỳ, nằm ngày 01/11',
        !tim(kq, 'hd:hd14') && tim(kq, 'hd:hd15')?.ngay === '2026-11-01')

    console.log('\n4. Thu nợ')
    ok('4a. Phiếu thu KiotViet: MỘT dòng đủ tiền ở ngày thu, kèm các hoá đơn được trừ nợ', (() => { const d = tim(kq, 'kv:TT000222'); return d?.tien === 900_000 && d.ngay === '2026-11-20' && d.nhom === 'thu-no' && d.hoaDon?.length === 2 && d.phuongThuc === 'chuyen-khoan' })(), tim(kq, 'kv:TT000222'))
    ok('4b. Trả nợ ở Kengi trong kỳ (hoá đơn kỳ trước): dòng Thu nợ đúng ngày trả', (() => { const d = tim(kq, 'tn:p9'); return d?.tien === 400_000 && d.ngay === '2026-11-15' })(), tim(kq, 'tn:p9'))
    ok('4c. Lần trả nợ ở kỳ SAU rời dòng bán và không tính kỳ này', tim(kq, 'hd:hd10')?.tien === 100_000 && !tim(kq, 'tn:p10b'), [tim(kq, 'hd:hd10'), tim(kq, 'tn:p10b')])
    ok('4d. Lần trả nợ trong kỳ của hoá đơn trong kỳ: không đếm hai lần', tim(kq, 'hd:hd11')?.tien === 50_000 && tim(kq, 'tn:p11b')?.ngay === '2026-11-25')
    ok('4e. Phiếu thu Kengi loại thu nợ ⇒ Thu nợ; loại khác ⇒ Thu khác', tim(kq, 'pt:r1')?.nhom === 'thu-no' && tim(kq, 'pt:r2')?.nhom === 'thu-khac' && tim(kq, 'pt:r2')?.phuongThuc === 'chuyen-khoan')
    ok('4f. Phiếu thu đã huỷ: hiện nhưng không cộng; phiếu ngoài kỳ không hiện', tim(kq, 'pt:r3')?.tinhTong === false && tim(kq, 'pt:r3')?.trangThai === 'da-huy' && !tim(kq, 'pt:r4'))

    console.log('\n5. Chi')
    ok('5a. Trả NCC bằng ngân hàng: nhóm Trả NCC, chuyển khoản', tim(kq, 'pc:e1')?.nhom === 'tra-ncc' && tim(kq, 'pc:e1')?.phuongThuc === 'chuyen-khoan')
    ok('5b. Sổ quỹ KiotViet «Tiền trả NCC» ở trạng thái chờ duyệt VẪN tính (KiotViet chỉ đưa phiếu đã trả)', (() => { const d = tim(kq, 'pc:e5'); return d?.tinhTong === true && d.nhom === 'tra-ncc' && d.nguon === 'so-quy-kv' && d.ma === 'PC000010' })(), tim(kq, 'pc:e5'))
    ok('5c. «Chuyển rút» KiotViet: hiện, KHÔNG cộng vào chi', tim(kq, 'pc:e6')?.tinhTong === false && tim(kq, 'pc:e6')?.nhom === 'chuyen-rut')
    ok('5d. «Vận Chuyển» KiotViet là chi phí (không lẫn với chuyển quỹ)', tim(kq, 'pc:e7')?.nhom === 'chi-phi' && tim(kq, 'pc:e7')?.tinhTong === true)
    ok('5e. Hoá đơn đầu vào chờ duyệt: KHÔNG tính, trạng thái chờ duyệt', tim(kq, 'pc:e8')?.tinhTong === false && tim(kq, 'pc:e8')?.trangThai === 'cho-duyet')
    ok('5f. Phiếu chi đã huỷ không cộng; phiếu 31/10 23:59 VN ngoài kỳ', tim(kq, 'pc:e9')?.tinhTong === false && !tim(kq, 'pc:e11'))
    {
        // Sổ quỹ KiotViet KHÔNG nhóm (đồng bộ ghi «Sổ quỹ KiotViet — <đối tác>»): người nhận là NCC trong danh mục ⇒ Trả NCC
        const khongNhom = [
            pc('k1', { category: 'Sổ quỹ KiotViet', status: 'pending', sourceRef: 'KV|PC000020', amount: 2_000_000, description: 'Sổ quỹ KiotViet — Công ty  Giả', supplierName: 'Công ty  Giả' }),
            pc('k2', { category: 'Sổ quỹ KiotViet', status: 'pending', sourceRef: 'KV|PC000021', amount: 300_000, description: 'Sổ quỹ KiotViet — Anh Thợ Điện', supplierName: 'Anh Thợ Điện' }),
            pc('k3', { category: 'Sổ quỹ KiotViet', status: 'pending', sourceRef: 'KV|PC000022', amount: 100_000, description: 'Sổ quỹ KiotViet' }),
        ]
        const coDM = tinhDongTien(dauVao({ phieuChi: khongNhom, tenNCC: new Set([chuanTen('CÔNG TY GIẢ')]) }))
        const k1 = tim(coDM, 'pc:k1'), k2 = tim(coDM, 'pc:k2'), k3 = tim(coDM, 'pc:k3')
        ok('5h. Sổ quỹ KV không nhóm + người nhận là NCC trong danh mục (khác hoa/thường, thừa khoảng trắng) ⇒ Trả NCC, có ghi chú',
            k1?.nhom === 'tra-ncc' && k1.tinhTong === true && /danh mục nhà cung cấp/.test(k1.ghiChu || ''), k1)
        ok('5i. Sổ quỹ KV không nhóm, người nhận KHÔNG có trong danh mục / không có tên ⇒ Chi phí, ghi chú «tạm xếp»',
            k2?.nhom === 'chi-phi' && /tạm xếp/.test(k2.ghiChu || '') && k3?.nhom === 'chi-phi' && /tạm xếp/.test(k3.ghiChu || ''), [k2, k3])
        const khongDM = tinhDongTien(dauVao({ phieuChi: khongNhom, tenNCC: null }))
        ok('5j. Không đọc được danh mục NCC ⇒ không đoán: phiếu không nhóm ở lại Chi phí', tim(khongDM, 'pc:k1')?.nhom === 'chi-phi', tim(khongDM, 'pc:k1'))
        ok('5k. Phiếu KV CÓ nhóm không bị danh mục NCC kéo đi («Vận Chuyển — <NCC>» vẫn là Chi phí)',
            tim(tinhDongTien(dauVao({ phieuChi: [pc('k4', { category: 'Sổ quỹ KiotViet', status: 'pending', sourceRef: 'KV|PC000023', amount: 50_000, description: 'Vận Chuyển — Công ty Giả', supplierName: 'Công ty Giả' })], tenNCC: new Set([chuanTen('Công ty Giả')]) })), 'pc:k4')?.nhom === 'chi-phi')
    }
    ok('5g. Trả hàng hoàn tiền (RF-, tổng âm) ⇒ Chi «Hoàn tiền khách»', tim(kq, 'rf:rf-0001')?.chieu === 'chi' && tim(kq, 'rf:rf-0001')?.tien === 150_000)

    console.log('\n5b. Cửa hàng gương (đơn + phiếu thu đổ từ sổ MISA)')
    {
        // Đơn MISA- ghi «đã thu» bằng chính phiếu thu MISA- khớp được ⇒ cộng cả hai là đếm đôi (23/12/2026)
        const m = tinhDongTien(dauVao({
            hoaDon: [
                hd('m1', { receiptNumber: 'MISA-PT00001', ngayBan: D('2026-11-05T03:00:00Z'), total: 500_000, amountReceived: 500_000 }),
                hd('m2', { receiptNumber: 'MISA-BH00002', ngayBan: D('2026-11-06T03:00:00Z'), status: 'partial', total: 900_000, amountReceived: 200_000 }),
                hd('m3', { receiptNumber: 'MISA-BH00003', ngayBan: D('2026-11-07T03:00:00Z'), status: 'partial', total: 100_000 }),
                hd('m4', { receiptNumber: 'HD000004', ngayBan: D('2026-11-08T03:00:00Z'), total: 70_000, amountReceived: 70_000 }),
            ],
            phieuThu: [
                pt('mt1', { reference: 'MISA-PT00001', amount: 500_000, description: 'Bán hàng' }),
                pt('mt2', { reference: 'MISA-NT00009', amount: 200_000, receivedVia: 'Chuyển khoản', description: 'Khách chuyển khoản', date: D('2026-11-20T03:00:00Z') }),
            ],
            phieuThuKV: [], traNo: [], phieuChi: [],
        }))
        ok('5l. Mỗi đồng một lần: 500.000 + 200.000 từ phiếu thu + 70.000 đơn thường = 770.000', m.tongHop.tongThu === 770_000, m.tongHop.tongThu)
        ok('5m. Đơn MISA- không đẻ dòng thu riêng; đơn thường vẫn lấy tiền khách đưa', !tim(m, 'hd:m1') && !tim(m, 'hd:m2') && tim(m, 'hd:m4')?.tien === 70_000)
        ok('5n. Phiếu thu trùng số đơn ⇒ Bán hàng; không trùng ⇒ Thu khác, đúng ngày thu',
            tim(m, 'pt:mt1')?.nhom === 'ban-hang' && tim(m, 'pt:mt2')?.nhom === 'thu-khac' && tim(m, 'pt:mt2')?.ngay === '2026-11-20')
        ok('5o. Phần còn nợ vẫn tính theo số đã thu ghi trên đơn: 700.000 + 100.000', m.tongHop.khongTinh.banChiu.soDon === 2 && m.tongHop.khongTinh.banChiu.tien === 800_000, m.tongHop.khongTinh.banChiu)
    }

    console.log('\n6. Tổng')
    const th = kq.tongHop
    ok('6a. Tổng thu = 6.360.000 (đúng một lần mỗi đồng)', th.tongThu === 6_360_000, th.tongThu)
    ok('6b. Tổng chi = 12.040.000 (không chờ duyệt / huỷ / chuyển-rút / ngoài kỳ)', th.tongChi === 12_040_000, th.tongChi)
    ok('6c. Chênh lệch = thu − chi', th.chenhLech === 6_360_000 - 12_040_000)
    const nhom = (c: 'thu' | 'chi', n: string) => (th[c].find(x => x.nhom === n)?.tien ?? 0)
    ok('6d. Theo nhóm thu: bán hàng 2.560.000 · thu nợ 1.800.000 · thu khác 2.000.000',
        nhom('thu', 'ban-hang') === 2_560_000 && nhom('thu', 'thu-no') === 1_800_000 && nhom('thu', 'thu-khac') === 2_000_000, th.thu)
    ok('6e. Theo nhóm chi: trả NCC 5.200.000 · lương 5.000.000 · nhập hàng 1.200.000 · chi phí 490.000 · hoàn tiền 150.000',
        nhom('chi', 'tra-ncc') === 5_200_000 && nhom('chi', 'luong') === 5_000_000 && nhom('chi', 'nhap-hang') === 1_200_000
        && nhom('chi', 'chi-phi') === 490_000 && nhom('chi', 'hoan-tien') === 150_000 && !th.chi.some(x => x.nhom === 'chuyen-rut'), th.chi)
    ok('6f. Theo cách trả (thu): tiền mặt 2.460.000 · chuyển khoản 2.900.000 · khác 1.000.000',
        th.phuongThuc.thu['tien-mat'] === 2_460_000 && th.phuongThuc.thu['chuyen-khoan'] === 2_900_000 && th.phuongThuc.thu['khac'] === 1_000_000, th.phuongThuc.thu)
    ok('6g. Theo ngày: đủ 30 ngày, Σ khớp tổng; ngày 01/11 có 60.000 thu',
        th.theoNgay.length === 30 && th.theoNgay.reduce((s, n) => s + n.thu, 0) === th.tongThu && th.theoNgay.reduce((s, n) => s + n.chi, 0) === th.tongChi
        && th.theoNgay[0].thu === 60_000, th.theoNgay.slice(0, 2))
    ok('6h. Không tính: chuyển-rút 1 / 800.000 · chờ duyệt 1 / 660.000 · đã huỷ 2 / 170.000',
        th.khongTinh.chuyenRut.tien === 800_000 && th.khongTinh.choDuyet.soDong === 1 && th.khongTinh.choDuyet.tien === 660_000
        && th.khongTinh.daHuy.soDong === 2 && th.khongTinh.daHuy.tien === 170_000, th.khongTinh)
    ok('6i. Bán chịu còn nợ: 2 phiếu / 900.000; đơn sàn chỉ báo số, không cộng',
        th.khongTinh.banChiu.soDon === 2 && th.khongTinh.banChiu.tien === 900_000 && th.khongTinh.donSan?.soDon === 12, th.khongTinh)
    ok('6j. Đủ dữ liệu ⇒ không cảnh báo', th.canhBao.length === 0, th.canhBao)

    {
        const hoan = (id: string, ngay: string, tien: number, cach: 'cash' | 'bank_transfer') => ({ id, ma: `RT-${id}`, luc: D(ngay), tien, cach, khach: 'Khách H', khachId: null, soBan: 'HD777' })
        const h = tinhDongTien(dauVao({ hoanKhach: [hoan('r1', '2026-11-09T03:00:00Z', 90_000, 'cash'), hoan('r2', '2026-11-10T03:00:00Z', 60_000, 'bank_transfer'), hoan('r3', '2026-11-30T17:30:00Z', 11_000, 'cash')] })).tongHop
        ok('6k. Hoàn tiền khách trả hàng là tiền RA, đúng cách trả, đúng ngày hoàn (phiếu 00:30 ngày 01/12 giờ VN nằm ngoài)', h.tongChi === th.tongChi + 150_000 && h.tongThu === th.tongThu
            && h.phuongThuc.chi['tien-mat'] === th.phuongThuc.chi['tien-mat'] + 90_000 && h.phuongThuc.chi['chuyen-khoan'] === th.phuongThuc.chi['chuyen-khoan'] + 60_000
            && h.chi.find(x => x.nhom === 'hoan-tien')?.tien === 300_000 && h.theoNgay[8]!.chi === th.theoNgay[8]!.chi + 90_000, h.chi)
        const no = HOA_DON.find(x => x.status === 'partial')!
        const b = tinhDongTien(dauVao({ hoaDon: HOA_DON.map(x => x === no ? { ...x, truNo: 100_000 } : x) })).tongHop.khongTinh.banChiu
        ok('6l. Hàng trả đã trừ vào nợ ⇒ phiếu đó còn nợ ít đi đúng bấy nhiêu', b.soDon === 2 && b.tien === 800_000, b)
    }

    console.log('\n7. Đọc hỏng ≠ không phát sinh')
    ok('7d. Không đọc được hàng khách trả ⇒ nói ra, các dòng khác giữ nguyên', (r => r.canhBao.some(c => /hàng khách trả/.test(c)) && r.tongChi === th.tongChi)(tinhDongTien(dauVao({ hoanKhach: null })).tongHop))
    const kq2 = tinhDongTien(dauVao({ phieuThuKV: null }))
    ok('7a. Không đọc được phiếu thu KiotViet: KHÔNG tách mẩu nào (tiền ở lại ngày hoá đơn) + cảnh báo',
        tim(kq2, 'hd:hd3')?.tien === 800_000 && tim(kq2, 'hd:hd4')?.tien === 400_000 && !tim(kq2, 'kv:TT000222')
        && kq2.tongHop.canhBao.some(c => /phiếu thu KiotViet/.test(c)), [tim(kq2, 'hd:hd3'), kq2.tongHop.canhBao])
    const kq3 = tinhDongTien(dauVao({ donSan: null, phieuThuKVCat: true, traNoDoc: false }))
    ok('7b. Không đếm được đơn sàn ⇒ null + cảnh báo (không ghi "0 đơn")', kq3.tongHop.khongTinh.donSan === null && kq3.tongHop.canhBao.some(c => /đơn sàn/.test(c)))
    ok('7c. Phiếu thu KiotViet bị cắt / giờ trả nợ đọc hỏng ⇒ nói ra', kq3.tongHop.canhBao.some(c => /5\.000 phiếu/.test(c)) && kq3.tongHop.canhBao.some(c => /trả nợ/.test(c)))

    console.log('\n8. Bước đọc (Prisma giả)')
    await kiemBuocDoc()

    console.log('\n9. Mã nguồn')
    const doc = (f: string) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')
    const route = doc('src/routes/dongTien.ts')
    ok('9a. Đường có khoá quyền cashflow.view (khớp menu «Dòng Tiền»)', /requirePermission\('cashflow\.view'\)/.test(route))
    ok('9b. Gắn ở /api/cash-flow', /app\.use\('\/api\/cash-flow', dongTienRoutes\)/.test(doc('src/index.ts')))
    ok('9c. Kỳ sai ⇒ 400 nói rõ, không 500', /instanceof LoiKy\) return res\.status\(400\)/.test(route))
    const lib = doc('src/lib/dongTien.ts')
    ok('9d. Đọc cột hẹp: không include món hàng/sản phẩm', !/include\s*:/.test(lib))
    const exp = doc('src/routes/expenses.ts'), cr = doc('src/routes/cashReceipts.ts')
    ok('9e. Lọc ngày danh sách phiếu chi/thu theo ngày VN (không còn new Date("YYYY-MM-DD"))',
        !/new Date\(String\((start|end)Date\)\)/.test(exp + cr) && (exp.match(/mocNgayLoc\(/g) || []).length === 2 && (cr.match(/mocNgayLoc\(/g) || []).length === 4)
    const del = exp.slice(exp.indexOf("router.delete('/:id'"))
    ok('9f. Xoá phiếu chi: phiếu hiệu lực ⇒ 409 (phải Huỷ để đảo bút toán); sổ quỹ KiotViet ⇒ 409; kiểm TRƯỚC lệnh xoá',
        /=== 'active'\) \{\s*return res\.status\(409\)/.test(del) && /\^KV\\\|/.test(del)
        && del.indexOf('status(409)') < del.indexOf('prisma.expense.delete('))

    console.log(`\n${hong === 0 ? '✅' : '❌'} ${dat} đạt, ${hong} hỏng\n`)
    if (hong > 0) process.exitCode = 1
}

/* ───────────── Prisma giả cho docDongTien: trả đúng phần đã chọn, dò câu SQL theo chữ ───────────── */
function taoDbGia(o: { hongTra?: boolean; phieuTra?: any[]; hongKV?: boolean; hongDem?: boolean; hongButToan?: boolean; coBangKV?: boolean; khongCoNCC?: boolean } = {}) {
    const sqlDaChay: string[] = []
    const giaoDich = [
        { id: 'g1', receiptNumber: 'HD100', status: 'completed', total: 300_000, amountReceived: 300_000, change: 0, customerId: null, customerName: null,
            transactionDate: null, createdAt: D('2026-11-03T03:00:00Z'), channel: 'direct', payments: [{ id: 'q1', type: 'cash', amount: 300_000, reference: null }] },
        { id: 'g2', receiptNumber: 'HD101', status: 'partial', total: 900_000, amountReceived: 300_000, change: 0, customerId: 'k2', customerName: 'Khách M',
            transactionDate: D('2026-11-04T03:00:00Z'), createdAt: D('2026-11-20T03:00:00Z'), channel: 'direct',
            payments: [{ id: 'q2a', type: 'cash', amount: 300_000, reference: null }, { id: 'q2b', type: 'cash', amount: 200_000, reference: 'Thanh toán nợ HD101' }] },
        // kênh sàn viết hoa lọt qua bộ lọc CSDL ⇒ bước đọc vẫn phải gạt
        { id: 'g3', receiptNumber: 'X-1', status: 'completed', total: 1_000_000, amountReceived: 1_000_000, change: 0, customerId: null, customerName: null,
            transactionDate: null, createdAt: D('2026-11-05T03:00:00Z'), channel: 'ShopeE', payments: [{ id: 'q3', type: 'cash', amount: 1_000_000, reference: null }] },
    ]
    const db: any = {
        transaction: {
            findMany: async (a: any) => {
                const sel = a?.select || {}
                if (!sel.payments || sel.items || a?.include) throw new Error('đọc giao dịch phải chọn cột hẹp + payments, không include')
                return giaoDich
            },
            aggregate: async () => { if (o.hongDem) throw new Error('đếm hỏng'); return { _count: { _all: 4 }, _sum: { total: 1_234_000 } } },
        },
        payment: {
            findMany: async (a: any) => {
                const ids: string[] = a?.where?.id?.in || []
                const kho: Record<string, any> = {
                    q9: { id: 'q9', type: 'transfer', amount: 400_000, transaction: { id: 'g9', receiptNumber: 'HD090', customerId: 'k9', customerName: 'Khách N', branchId: null, status: 'partial', channel: 'direct' } },
                }
                return ids.map(i => kho[i]).filter(Boolean)
            },
        },
        cashReceipt: { findMany: async () => [{ id: 'cr1', description: 'Thu khác', amount: 50_000, category: 'other', date: D('2026-11-06T03:00:00Z'), receivedVia: 'Tiền mặt', bankAccountId: null, customerId: null, customerName: null, reference: null, status: 'active' }] },
        expense: { findMany: async () => [
            { id: 'ex1', description: 'Điện', amount: 120_000, category: 'utilities', date: D('2026-11-07T03:00:00Z'), paidBy: 'cash', bankAccountId: null, status: 'active', supplierName: null, sourceRef: null },
            { id: 'ex2', description: 'Sổ quỹ KiotViet — Công ty Giả', amount: 5_000_000, category: 'Sổ quỹ KiotViet', date: D('2026-11-08T03:00:00Z'), paidBy: null, bankAccountId: null, status: 'pending', supplierName: 'Công ty Giả', sourceRef: 'KV|PC000030' },
        ] },
        ...(o.khongCoNCC ? {} : { supplier: { findMany: async (a: any) => { if (!a?.select?.name) throw new Error('đọc NCC phải chọn cột name'); return [{ name: 'Công ty Giả' }, { name: '' }] } } }),
        $executeRawUnsafe: async () => 0,
        $queryRawUnsafe: async (sql: string, ...a: any[]) => {
            sqlDaChay.push(sql)
            if (sql.includes('to_regclass')) return [{ co: o.coBangKV !== false }]
            if (sql.includes('FROM "PhieuThuKV" WHERE "ma" = ANY')) { if (o.hongKV) throw new Error('KV hỏng'); return [] }
            if (sql.includes('FROM "PhieuThuKV"')) { if (o.hongKV) throw new Error('KV hỏng'); return [] }
            if (sql.includes('FROM "Payment" p JOIN "Transaction" t')) return []
            if (sql.includes('FROM "DebtEntry"')) return []
            if (sql.includes('FROM "JournalEntry"')) {
                if (o.hongButToan) throw new Error('bút toán hỏng')
                if (sql.includes('= ANY($1')) {
                    const ids: string[] = a[0] || []
                    return ids.includes('q2b') ? [{ reference: 'COLLECT-HD101-q2b', createdAt: D('2026-11-22T02:00:00Z') }] : []
                }
                return [{ reference: 'COLLECT-HD101-q2b', createdAt: D('2026-11-22T02:00:00Z') }, { reference: 'COLLECT-HD090-q9', createdAt: D('2026-11-18T02:00:00Z') }]
            }
            throw new Error('SQL lạ trong bộ kiểm: ' + sql.slice(0, 80))
        },
    }
    return { db: themHangTra(db, { phieuBan: giaoDich, phieuTra: o.phieuTra, hong: o.hongTra }), sqlDaChay }
}

async function kiemBuocDoc() {
    const { db, sqlDaChay } = taoDbGia()
    const kq = await docDongTien(db, { tu: TU, den: DEN })
    ok('8a. Đơn sàn lọt bộ lọc CSDL (kênh viết hoa lạ) vẫn bị gạt khỏi thu', !tim(kq, 'hd:g3'), kq.dong.map(d => d.id))
    ok('8b. Ngày bán = transactionDate khi có (không theo createdAt)', tim(kq, 'hd:g2')?.ngay === '2026-11-04', tim(kq, 'hd:g2'))
    ok('8c. Lần trả nợ có bút toán COLLECT-<HĐ>-<payment>: rời dòng bán, thành Thu nợ đúng giờ bút toán',
        tim(kq, 'hd:g2')?.tien === 300_000 && tim(kq, 'tn:q2b')?.ngay === '2026-11-22' && tim(kq, 'tn:q2b')?.tien === 200_000, [tim(kq, 'hd:g2'), tim(kq, 'tn:q2b')])
    ok('8d. Trả nợ trong kỳ của hoá đơn kỳ trước (đọc qua payment) ⇒ dòng Thu nợ', tim(kq, 'tn:q9')?.tien === 400_000 && tim(kq, 'tn:q9')?.phuongThuc === 'chuyen-khoan', tim(kq, 'tn:q9'))
    ok('8e. Bút toán thu nợ của PHIẾU THU (COLLECT-CR-) bị loại ngay trong SQL', sqlDaChay.filter(s => s.includes('FROM "JournalEntry"')).every(s => s.includes(`NOT LIKE 'COLLECT-CR-%'`)))
    ok('8f. Đếm đơn sàn + phiếu thu/chi đi qua', kq.tongHop.khongTinh.donSan?.soDon === 4 && !!tim(kq, 'pt:cr1') && !!tim(kq, 'pc:ex1'))
    ok('8g. Tổng: thu 300k (g1) + 300k (g2 lúc bán) + 200k (trả nợ g2) + 400k (trả nợ g9) + 50k = 1.250.000; chi 120.000 + 5.000.000 (sổ quỹ KV trả NCC)',
        kq.tongHop.tongThu === 1_250_000 && kq.tongHop.tongChi === 5_120_000, kq.tongHop)
    ok('8l. Bước đọc nạp danh mục NCC ⇒ phiếu sổ quỹ KV không nhóm trả cho NCC thành Trả NCC', tim(kq, 'pc:ex2')?.nhom === 'tra-ncc', tim(kq, 'pc:ex2'))
    {
        const { db: dbKhongNCC } = taoDbGia({ khongCoNCC: true })
        const kq2 = await docDongTien(dbKhongNCC, { tu: TU, den: DEN })
        ok('8m. Prisma không có model supplier ⇒ không vỡ, phiếu không nhóm ở lại Chi phí', tim(kq2, 'pc:ex2')?.nhom === 'chi-phi', tim(kq2, 'pc:ex2'))
    }

    const hong1 = await docDongTien(taoDbGia({ hongKV: true, hongDem: true }).db, { tu: TU, den: DEN })
    ok('8h. Đọc phiếu thu KiotViet hỏng ⇒ vẫn trả kết quả + cảnh báo; đếm sàn hỏng ⇒ donSan null',
        hong1.tongHop.canhBao.some(c => /phiếu thu KiotViet/.test(c)) && hong1.tongHop.khongTinh.donSan === null)
    const hong2 = await docDongTien(taoDbGia({ hongButToan: true }).db, { tu: TU, den: DEN })
    ok('8i. Đọc bút toán trả nợ hỏng ⇒ lần trả nợ ở lại dòng bán (không mất tiền) + cảnh báo',
        tim(hong2, 'hd:g2')?.tien === 500_000 && !tim(hong2, 'tn:q2b') && hong2.tongHop.canhBao.some(c => /trả nợ/.test(c)), [tim(hong2, 'hd:g2'), hong2.tongHop.canhBao])
    const khongBang = await docDongTien(taoDbGia({ coBangKV: false }).db, { tu: TU, den: DEN })
    ok('8j. Cửa hàng không có bảng PhieuThuKV (không dùng KiotViet) ⇒ không cảnh báo oan', !khongBang.tongHop.canhBao.some(c => /KiotViet/.test(c)), khongBang.tongHop.canhBao)
    {
        const g1 = { id: 'g1', receiptNumber: 'HD100' }, g2 = { id: 'g2', receiptNumber: 'HD101' }, luc = D('2026-11-25T03:00:00Z')
        const phieuTra = [
            phieuTraGia('RT-A', g1, luc, 100_000),                                                                                    // tiền mặt
            phieuTraGia('RT-B', g2, luc, 250_000, { refundMethod: 'mixed_bank', refundAmount: 50_000 }),                              // trừ nợ 200.000, chuyển khoản 50.000
            phieuTraGia('RT-C', g2, luc, 70_000, { refundMethod: 'debt', refundAmount: 0, refundedAt: null }),                        // trừ nợ cả
            phieuTraGia('RT-D', g1, luc, 80_000, { status: 'cancelled' }),                                                            // đã huỷ
            phieuTraGia('RTN-SH-9', { id: null, receiptNumber: 'SPE-9' }, luc, 90_000, { channelId: 'k', status: 'refunded', refundMethod: 'platform_refund' }), // sàn giữ tiền
        ]
        const kq3 = await docDongTien(taoDbGia({ phieuTra }).db, { tu: TU, den: DEN })
        ok('8n. Phiếu trả ở quầy: phần chi tiền thành dòng Hoàn tiền; trừ nợ, đã huỷ, đơn sàn thì không', kq3.tongHop.tongChi === 5_120_000 + 150_000
            && JSON.stringify(kq3.dong.filter(d => d.id.startsWith('rt:')).map(d => [d.ma, d.tien, d.phuongThuc]).sort()) === JSON.stringify([['RT-A', 100_000, 'tien-mat'], ['RT-B', 50_000, 'chuyen-khoan']]), kq3.dong.filter(d => d.nguon === 'tra-hang'))
        ok('8o. … và phiếu bán chịu còn nợ sau khi trừ 270.000 hàng trả', kq.tongHop.khongTinh.banChiu.tien - kq3.tongHop.khongTinh.banChiu.tien === 270_000, [kq.tongHop.khongTinh.banChiu, kq3.tongHop.khongTinh.banChiu])
        const haiCn = [phieuTraGia('RT-1', g1, luc, 30_000, { branchId: 'cn1' }), phieuTraGia('RT-2', g1, luc, 40_000, { branchId: 'cn2' })]
        const cn1 = await docDongTien(taoDbGia({ phieuTra: haiCn }).db, { tu: TU, den: DEN, branchId: 'cn1' })
        ok('8q. Xem một chi nhánh ⇒ không lẫn tiền hoàn của chi nhánh khác', cn1.dong.filter(d => d.id.startsWith('rt:')).map(d => d.ma).join() === 'RT-1', cn1.dong.filter(d => d.id.startsWith('rt:')))
        const hongTra = await docDongTien(taoDbGia({ hongTra: true }).db, { tu: TU, den: DEN })
        ok('8p. Đọc phiếu trả hỏng ⇒ vẫn trả kết quả + cảnh báo', hongTra.tongHop.tongThu === 1_250_000 && hongTra.tongHop.canhBao.some(c => /hàng khách trả/.test(c)))
    }
    let loiKy: any = null
    try { await docDongTien(taoDbGia().db, { tu: '2026-11-30', den: '2026-11-01' }) } catch (e) { loiKy = e }
    ok('8k. Kỳ ngược ⇒ LoiKy trước khi đọc gì', loiKy instanceof LoiKy)
}

main().catch(e => { console.error('LỖI BỘ KIỂM:', e); process.exitCode = 1 })
