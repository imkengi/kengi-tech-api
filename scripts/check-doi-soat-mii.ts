/**
 * Bộ soát «BẢNG ĐỐI SOÁT S-RETAIL» (19/12/2026) — lib/doiSoatMii + services/doiSoatMii: nơi lấy ĐƠN GIÁ cho hoá đơn đơn Shopee MII.
 *   npx tsx scripts/check-doi-soat-mii.ts
 *
 * Hoá đơn đã lên cơ quan thuế không rút lại được, nên bộ này canh:
 *  ĐỌC ĐÚNG: nhận trang theo tên cột (tên trang đổi thế nào cũng được), số có lẻ / số âm / dấu chấm phẩy, kỳ lấy từ cột.
 *  KHÔNG ĐOÁN: dòng không khớp phép tính, ô không đọc được, hai giá cho một mã, dòng lấy lại tiền ⇒ đơn đó mang lý do, không có giá.
 *  KHÔNG COI HỎNG LÀ TRỐNG: tải hỏng, thiếu cột, không lưu được ⇒ ghi lỗi, giữ nguyên dữ liệu đã lưu.
 *  KHÁCH XIN HOÁ ĐƠN (trang «Xuất hóa đơn»): đơn bị giữ lại ngay lúc có giá, thông tin chờ người duyệt, không lọt ra cảnh báo / tin báo / log.
 * Dữ liệu hoàn toàn giả (repo công khai). Không CSDL, không mạng.
 */
import { docBangDoiSoat, docKy, docSoCoDau, gopDonDoiSoat, khoaKy, sqlTienDoiSoat } from '../src/lib/doiSoatMii'
import { docDoiSoat, docThuDoiSoat, luuLinkDoiSoat, nhipDoiSoat } from '../src/services/doiSoatMii'
import { quyetKhachXin } from '../src/services/khachXinHoaDonMii'
import { LoiTepMii } from '../src/services/miiShopee'
import { CO_CHO_DUYET } from '../src/lib/maChanHoaDon'
import type { BangTho } from '../src/lib/miiShopee'

let dat = 0, hong = 0
const ca = (ten: string, dk: boolean, thucTe?: unknown) => {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — thực tế: ${JSON.stringify(thucTe)?.slice(0, 900)}` : ''}`) }
}
const nhom = (t: string) => console.log(`\n── ${t}`)
const bang = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
;(globalThis as any).fetch = async () => { throw new Error('bộ soát chặn mạng') }

// ─── Bảng giả đúng hình bảng thật: vài dòng tiêu đề, dòng tổng, dòng tên cột, rồi dữ liệu ───────
const COT_BAN = ['Tháng', 'Kỳ thanh toán', 'Mã đơn hàng', 'Mã sản phẩm', 'Tên hàng hóa', 'Tên NCC', 'Mã NCC', 'Số lượng', 'Giá bán', 'Phí dịch vụ', 'Khấu trừ thuế', 'Giá trị còn lại']
const COT_DEN = ['Tháng', 'Kỳ thanh toán', 'Mã đơn hàng', 'Mã sản phẩm', 'Tên hàng hóa', 'Tên NCC', 'Mã NCC', 'Số lượng', 'Đơn giá', 'Giá trị đền bù']
const K1 = '01/12/2026-06/12/2026', K2 = '07/12/2026-13/12/2026'
/** Một dòng bán: phí 10%, thuế 1,5% của Giá bán × Số lượng. */
const banHang = (sn: string, ma: string, sl: number, gia: number, o: { ky?: string; phi?: unknown; thue?: unknown; con?: unknown; sl?: unknown; gia?: unknown } = {}) => {
    const phi = gia * sl * 0.1, thue = gia * sl * 0.015
    return [12, o.ky ?? K1, sn, `900_${ma && `4400${ma}`}`, 'Hàng thử', 'NCC THỬ', 'NCC-TEST', o.sl ?? sl, o.gia ?? gia, o.phi ?? phi, o.thue ?? thue, o.con ?? gia * sl - phi - thue]
}
const denBu = (sn: string, ma: string, sl: number, gia: number, ky = K2) => [12, ky, sn, `900_${ma && `4400${ma}`}`, 'Hàng thử', 'NCC THỬ', 'NCC-TEST', sl, gia, sl * gia]
const trang = (ten: string, dong: unknown[][], o: { cot?: string[]; tong?: unknown; dongDau?: number } = {}): BangTho => {
    const cot = o.cot ?? COT_BAN, iTien = cot.length - 1
    const tong = Array(cot.length).fill(null); tong[0] = 'Tổng cộng thành tiền phải thanh toán'
    tong[iTien] = o.tong === undefined ? dong.reduce((s, d) => s + (typeof d[iTien] === 'number' ? d[iTien] as number : 0), 0) : o.tong
    return { ten, dongDau: o.dongDau ?? 1, dong: [['BẢNG KÊ THANH TOÁN'], [], ['Nhà cung cấp THỬ'], tong, cot, ...dong] }
}
// Trang khách xin hoá đơn: tên cột ở dòng đầu, không có tên công ty («Họ & Tên» là tên người mua)
const COT_XIN = ['Mã đơn hàng', 'Ngày đặt hàng', 'Tên sản phẩm', 'Số lượng', 'Người Mua', 'Yêu cầu hóa đơn', 'Loại hóa đơn', 'Họ & Tên', 'Mã số thuế', 'Địa chỉ', 'Email', 'Status xuất HĐ']
const MST = '0987654321', NGUOI = 'Nguyễn Thử Một', DIA_CHI = 'Số 1 đường Thử', THU = 'Khach@Vi-Du.test', TEN_DK = 'CÔNG TY THỬ ĐĂNG KÝ'
const xin = (sn: string, o: { mst?: unknown; ten?: unknown; loai?: unknown; diaChi?: unknown; email?: unknown; yeuCau?: unknown } = {}) =>
    [sn, '01/12/2026', 'Hàng thử', 1, 'tai_khoan_thu', o.yeuCau ?? 'Y', o.loai ?? 'Công ty', o.ten ?? NGUOI, o.mst ?? MST, o.diaChi ?? DIA_CHI, o.email ?? THU, null]
const trangXin = (dong: unknown[][], o: { ten?: string; cot?: string[] } = {}): BangTho => ({ ten: o.ten ?? 'Xuất hóa đơn', dongDau: 1, dong: [o.cot ?? COT_XIN, ...dong] })
/** Chữ nào là thông tin người mua thì không được nằm ở chỗ khác ngoài phiếu. */
const loThongTin = (x: unknown) => [MST, NGUOI, DIA_CHI, THU, THU.toLowerCase(), TEN_DK, 'tai_khoan_thu'].filter(t => JSON.stringify(x).includes(t))
const A = 'TESTDS0001', B = 'TESTDS0002', C = 'TESTDS0003', E = 'TESTDS0004'
const cua = (kq: ReturnType<typeof docBangDoiSoat>, sn: string) => gopDonDoiSoat(kq.dong.filter(d => d.sn === sn))

async function chay() {
    nhom('A. Đọc số, đọc kỳ')
    for (const [v, muon] of [
        [1234.56, 1234.56], [-12345, -12345], ['1234,56', 1234.56], ['1234.56', 1234.56], ['123.450', 123450], ['123,450', 123450], ['1.234,56', 1234.56], ['1,234.56', 1234.56],
        ['-12.345', -12345], ['−12.345', -12345], ['(12.345)', -12345], ['123.450 đ', 123450], ['123.450₫', 123450], ['1.234.567', 1234567], ['0', 0], ['-1', -1],
        ['', null], [null, null], [undefined, null], ['abc', null], ['1.23.4', null], ['12.3456', null], ['1.234.56', null], ['1,234,56', null], ['--5', null], [NaN, null], [Infinity, null], ['#REF!', null],
    ] as [unknown, number | null][]) ca(`số ${JSON.stringify(v) ?? 'undefined'} ⇒ ${muon}`, docSoCoDau(v) === muon, docSoCoDau(v))
    ca('kỳ: có hay không có dấu cách quanh gạch', docKy('07/12/2026 - 13/12/2026') === K2 && docKy(K2) === K2)
    ca('kỳ sai khuôn ⇒ null', ['07122026-13122026', '07/12/2026', '', null, 'Tháng 12'].every(v => docKy(v) === null))
    ca('khoá sắp xếp theo ngày cuối kỳ, qua năm vẫn đúng', khoaKy('28/12/2026-03/01/2027') > khoaKy(K2) && khoaKy(K2) > khoaKy(K1))

    nhom('B. Đọc tệp')
    {
        const tep = [
            trang('07122026-13122026', [banHang(A, '11', 1, 123450, { ky: K2 }), banHang(B, '12', 2, 45000, { ky: K2 })]),
            trang('07122026-13122026 Đền bù', [denBu(C, '13', 1, 30000)], { cot: COT_DEN }),
            trang('01122026-06122026', [banHang(E, '14', 1, 60000), banHang(E, '15', 3, 20000)]),
            trangXin([xin(A)]),
            { ten: 'Ghi chú', dong: [] },
        ] as BangTho[]
        const kq = docBangDoiSoat(tep)
        ca('đọc đủ trang bán + trang đền bù, bỏ trang khác, không cảnh báo', kq.dong.length === 5 && bang(kq.canhBao, []) && bang(kq.trangLa, []), kq)
        ca('trang «Xuất hóa đơn» ⇒ đơn khách xin hoá đơn, đủ thông tin', bang(kq.khachXin, [{ sn: A, loai: 'cong_ty', ten: NGUOI, mst: MST, diaChi: DIA_CHI, email: THU.toLowerCase() }]), kq.khachXin)
        ca('kỳ mới nhất đứng trước, tách bán với đền bù', bang(kq.ky.map(k => [k.ky, k.loai, k.soDon, k.soDong, k.tienBan]), [[K2, 'ban', 2, 2, 213450], [K2, 'den-bu', 1, 1, 30000], [K1, 'ban', 1, 2, 120000]]), kq.ky)
        ca('tiền về = cộng cột «Giá trị còn lại», khớp tổng in trên bảng', kq.ky.every(k => k.tongIn !== null && Math.abs(k.tongIn - k.tienVe) <= 1) && kq.ky[0].tienVe === Math.round(213450 * 0.885), kq.ky)
        ca('mã phân loại = phần sau dấu «_», là chuỗi', kq.dong[0].modelId === '440011' && bang(cua(kq, A), { trangThai: 'co-gia', lyDo: null, ky: [K2], mon: [{ modelId: '440011', soLuong: 1, khachTra: 123450 }], tong: 123450 }), cua(kq, A))
        ca('đơn 2 cái ⇒ tiền = giá bán × 2', cua(kq, B)?.tong === 90000 && cua(kq, B)?.mon[0].soLuong === 2, cua(kq, B))
        ca('đơn hai món ⇒ đủ hai món, đúng tiền từng món', bang(cua(kq, E)?.mon, [{ modelId: '440014', soLuong: 1, khachTra: 60000 }, { modelId: '440015', soLuong: 3, khachTra: 60000 }]) && cua(kq, E)?.tong === 120000, cua(kq, E))
        ca('đơn chỉ được đền bù ⇒ không phải hàng bán, không có giá', cua(kq, C)?.trangThai === 'den-bu' && cua(kq, C)?.tong === 0, cua(kq, C))
        ca('đơn không có trong bảng ⇒ null', gopDonDoiSoat([]) === null && cua(kq, 'TESTKHONGCO') === null)
        ca('số dòng báo đúng dòng trên bảng (trang bắt đầu từ dòng 3)', docBangDoiSoat([trang('x', [banHang(A, '1', 1, 1000)], { dongDau: 3 })]).dong[0].soDong === 8)
        const doiCot = trang('tên gì cũng được', [banHang(A, '11', 1, 123450)]); doiCot.dong = doiCot.dong.map(h => h.length === 12 ? [...h].reverse() : h)
        ca('đổi thứ tự cột, đổi tên trang vẫn đọc đúng', cua(docBangDoiSoat([doiCot]), A)?.tong === 123450)
        const chu = docBangDoiSoat([trang('x', [banHang(A, '11', 2, 123450, { sl: '2', gia: '123.450', phi: '24.690,00', thue: '3703,5', con: '218.506,50' })])])
        ca('ô tiền dạng chữ vẫn đọc đúng', chu.dong[0].loi === null && cua(chu, A)?.tong === 246900, chu.dong)
        ca('chữ thường, dấu cách thừa ở mã đơn', docBangDoiSoat([trang('x', [banHang(` ${A.toLowerCase()} `, '11', 1, 1000)])]).dong[0].sn === A)
        ca('không có trang đối soát nào ⇒ không dòng nào', docBangDoiSoat([{ ten: 'Trang khác', dong: [['a', 'b']] }]).dong.length === 0)
    }

    nhom('C. Dòng không chắc ⇒ mang lý do, đơn đó không có giá')
    for (const [ten, d, mau] of [
        ['phép tính không ra giá trị còn lại', banHang(A, '11', 1, 123450, { con: 99999 }), /không ra giá trị còn lại/],
        ['số lượng trống', banHang(A, '11', 1, 123450, { sl: '' }), /số lượng không đọc được/],
        ['số lượng 0', banHang(A, '11', 1, 123450, { sl: 0 }), /số lượng không đọc được/],
        ['số lượng lẻ', banHang(A, '11', 1, 123450, { sl: 1.5 }), /số lượng không đọc được/],
        ['giá bán có lẻ', banHang(A, '11', 1, 123450.5), /không phải số đồng nguyên dương/],
        ['giá bán 0', banHang(A, '11', 1, 0), /không phải số đồng nguyên dương/],
        ['giá bán lỗi công thức', banHang(A, '11', 1, 123450, { gia: '#REF!' }), /giá bán không phải/],
        ['phí lỗi công thức', banHang(A, '11', 1, 123450, { phi: '#N/A' }), /ô tiền không đọc được/],
        ['mã sản phẩm trống', banHang(A, '', 1, 123450), /mã sản phẩm không đọc được/],
    ] as [string, unknown[], RegExp][]) {
        const kq = docBangDoiSoat([trang('x', [d, banHang(B, '12', 1, 45000)])])
        ca(`${ten}: đơn đó «không chắc», đơn khác không ảnh hưởng, có cảnh báo`, mau.test(cua(kq, A)?.lyDo || '') && cua(kq, A)?.trangThai === 'khong-chac' && cua(kq, A)?.tong === 0 && cua(kq, B)?.tong === 45000 && kq.canhBao.some(c => /1 dòng đọc không chắc/.test(c)), [cua(kq, A), kq.canhBao])
    }
    {
        const le = docBangDoiSoat([trang('x', [banHang(A, '11', 1, 123450, { con: 123450 * 0.885 + 0.9 })])])
        ca('lệch dưới 1đ do làm tròn ⇒ vẫn nhận', cua(le, A)?.trangThai === 'co-gia', le.dong)
        const kyHong = docBangDoiSoat([trang('x', [banHang(A, '11', 1, 123450, { ky: 'tuần 1' }), banHang('mã lạ!', '11', 1, 1000), banHang(B, '12', 1, 45000)])])
        ca('dòng không đọc được kỳ / mã đơn ⇒ bỏ dòng đó, có cảnh báo kèm số dòng', kyHong.dong.length === 1 && kyHong.canhBao.filter(c => /bỏ qua dòng này/.test(c)).length === 2 && /dòng 6/.test(kyHong.canhBao[0]), kyHong.canhBao)
        const loc = docBangDoiSoat([trang('x', [banHang(A, '11', 1, 123450)], { tong: 5 })])
        ca('tổng in trên bảng khác tổng các dòng ⇒ chỉ nhắc', loc.canhBao.some(c => /tổng in trên bảng 5đ/.test(c)) && cua(loc, A)?.trangThai === 'co-gia', loc.canhBao)
    }

    nhom('D. Khách trả hàng ở kỳ sau, trang nhân bản, hai giá')
    {
        const kySau = [trang('a', [banHang(A, '11', 1, 123450), banHang(E, '14', 1, 60000), banHang(E, '15', 1, 20000)]), trang('b', [banHang(A, '11', -1, 123450, { ky: K2 }), banHang(E, '15', -1, 20000, { ky: K2 })])]
        const kq = docBangDoiSoat(kySau)
        ca('S-Retail lấy lại hết ⇒ «lấy lại», nói rõ kỳ nào', cua(kq, A)?.trangThai === 'lay-lai' && (cua(kq, A)?.lyDo || '').includes(K2) && cua(kq, A)?.tong === 0, cua(kq, A))
        ca('lấy lại một phần ⇒ để người xem, không tự tính', cua(kq, E)?.trangThai === 'khong-chac' && cua(kq, E)?.tong === 0, cua(kq, E))
        ca('thứ tự trang ngược lại cho cùng kết quả', bang(cua(docBangDoiSoat([...kySau].reverse()), A), cua(kq, A)))
        const nhanBan = docBangDoiSoat([trang('a', [banHang(A, '11', 1, 123450)]), trang('Bản sao của a', [banHang(A, '11', 1, 123450)])])
        ca('trang bị nhân bản ⇒ cảnh báo; số lượng cộng đôi nên không khớp đơn', nhanBan.canhBao.some(c => /nằm ở 2 trang tính/.test(c)) && cua(nhanBan, A)?.mon[0].soLuong === 2, [nhanBan.canhBao, cua(nhanBan, A)])
        const haiGia = docBangDoiSoat([trang('a', [banHang(A, '11', 1, 123450), banHang(A, '11', 1, 100000)])])
        ca('một mã hai giá ⇒ không có giá', cua(haiGia, A)?.trangThai === 'khong-chac', cua(haiGia, A))
        const cungGia = docBangDoiSoat([trang('a', [banHang(A, '11', 1, 123450), banHang(A, '11', 1, 123450)])])
        ca('một mã tách hai dòng cùng giá ⇒ cộng lại', cua(cungGia, A)?.tong === 246900 && cua(cungGia, A)?.mon.length === 1, cua(cungGia, A))
        const vuaBanVuaDen = docBangDoiSoat([trang('a', [banHang(A, '11', 1, 123450)]), trang('b', [denBu(A, '11', 1, 123450)], { cot: COT_DEN })])
        ca('vừa bán vừa đền bù ⇒ không có giá', cua(vuaBanVuaDen, A)?.trangThai === 'khong-chac')
    }

    nhom('E. Trang mang tên một kỳ mà không đọc được')
    {
        const thieuCot = docBangDoiSoat([trang('01122026-06122026', [banHang(A, '11', 1, 123450)]), trang('14122026-20122026', [banHang(B, '12', 1, 45000)], { cot: COT_BAN.map(c => c === 'Giá bán' ? 'Đơn giá bán lẻ' : c) })])
        ca('thiếu cột «Giá bán» ⇒ báo tên trang', bang(thieuCot.trangLa, ['14122026-20122026']), thieuCot.trangLa)
        ca('trang kỳ mới còn trắng ⇒ bỏ qua, không báo', bang(docBangDoiSoat([{ ten: '14122026-20122026', dong: [[], [null, '']] }]).trangLa, []))
        ca('tên trang còn dấu «/» cũng nhận', bang(docBangDoiSoat([{ ten: '14/12/2026 - 20/12/2026', dong: [['a']] }]).trangLa, ['14/12/2026 - 20/12/2026']))
        ca('câu SQL lọc hàng đợi chỉ đọc bảng đã lưu, theo đúng mã đơn đưa vào', /FROM "MiiDoiSoat" d WHERE d\."sn" = BIEU_THUC\)$/.test(sqlTienDoiSoat('BIEU_THUC')))
    }

    nhom('F. Trang khách xin hoá đơn')
    {
        const doc = (dong: unknown[][], o: { ten?: string; cot?: string[] } = {}) => docBangDoiSoat([trang('a', [banHang(A, '11', 1, 123450)]), trangXin(dong, o)])
        const mot = (o: Parameters<typeof xin>[1]) => doc([xin(A, o)]).khachXin?.[0]
        ca('tệp không có trang này ⇒ null (không biết), có trang mà không ai xin ⇒ []', docBangDoiSoat([trang('a', [banHang(A, '11', 1, 1000)])]).khachXin === null && bang(doc([]).khachXin, []))
        for (const [v, muon] of [[MST, MST], [987654321, '0987654321'], [1234567890, '1234567890'], [1234567890123, '1234567890123'], [79123456789, '079123456789'], [' 0987 654 321 ', MST], ['0987654321-001', '0987654321-001'], ['098****321', ''], ['', ''], [1.5, '']] as [unknown, string][]) {
            ca(`mã số thuế ${JSON.stringify(v)} ⇒ «${muon}»`, mot({ mst: v })?.mst === muon, mot({ mst: v }))
        }
        for (const [loai, mst, muon] of [['Công ty', MST, 'cong_ty'], ['CÔNG TY', '', 'cong_ty'], ['Doanh nghiệp', MST, 'cong_ty'], ['Hộ kinh doanh', MST, 'ho_kd'], ['Cá nhân', '', 'ca_nhan'], ['', MST, 'cong_ty'], ['', '', 'ca_nhan']]) {
            ca(`loại «${loai}», MST ${mst ? 'có' : 'trống'} ⇒ ${muon}`, mot({ loai, mst })?.loai === muon, mot({ loai, mst }))
        }
        for (const v of ['N', 'no', 'Không', 'FALSE', 0]) ca(`«Yêu cầu hóa đơn» = ${JSON.stringify(v)} ⇒ không phải khách xin`, bang(doc([xin(A, { yeuCau: v })]).khachXin, []))
        for (const v of ['Y', 'Có', '', 1]) ca(`«Yêu cầu hóa đơn» = ${JSON.stringify(v)} ⇒ vẫn là khách xin`, doc([xin(A, { yeuCau: v })]).khachXin?.length === 1)
        ca('cá nhân bị Shopee che tên, không có MST ⇒ bỏ (hoá đơn bán lẻ là đúng thứ họ nhận); có tên ⇒ giữ', bang(doc([xin(A, { loai: 'Cá nhân', mst: '', ten: 'N***n' })]).khachXin, []) && doc([xin(A, { loai: 'Cá nhân', mst: '' })]).khachXin?.length === 1)
        ca('công ty mà thông tin bị che hết ⇒ VẪN giữ lại cho người xem, ô che thành trống', bang(doc([xin(A, { ten: 'N***n', mst: '0***1', diaChi: '***', email: 'k***@vi-du.test' })]).khachXin, [{ sn: A, loai: 'cong_ty', ten: '', mst: '', diaChi: '', email: '' }]))
        ca('đơn nhiều món nằm nhiều dòng ⇒ một mục, ghép ô có chữ', bang(doc([xin(A, { diaChi: '', email: '' }), xin(A), xin(B)]).khachXin?.map(x => [x.sn, x.diaChi, x.email]), [[A, DIA_CHI, THU.toLowerCase()], [B, DIA_CHI, THU.toLowerCase()]]))
        const maHong = doc([xin('mã lạ!'), xin(B), [null, null], xin('')])
        ca('mã đơn không đọc được ⇒ cảnh báo kèm số dòng, không kèm thông tin người mua; dòng trống thì thôi', maHong.khachXin?.length === 1 && maHong.canhBao.length === 1 && /dòng 2:/.test(maHong.canhBao[0]) && !loThongTin(maHong.canhBao).length, maHong.canhBao)
        ca('cột, trang gõ «hoá đơn» thay vì «hóa đơn» vẫn nhận', bang(doc([xin(A, { yeuCau: 'N' })], { ten: 'Xuất hoá đơn', cot: COT_XIN.map(c => c.replace('hóa', 'hoá')) }).khachXin, []) && doc([xin(A)], { cot: COT_XIN.map(c => c.replace('hóa', 'hoá')) }).khachXin?.[0].loai === 'cong_ty')
        ca('đổi tên trang vẫn nhận theo tên cột', doc([xin(A)], { ten: 'Sheet7' }).khachXin?.length === 1)
        ca('trang «Xuất hóa đơn» có chữ mà thiếu cột «Mã số thuế» ⇒ không đọc được, báo tên trang', bang(doc([xin(A)], { cot: COT_XIN.map(c => c === 'Mã số thuế' ? 'Tax' : c) }).trangLa, ['Xuất hóa đơn']) && bang(docBangDoiSoat([{ ten: 'Xuất hoá đơn', dong: [['a']] }]).trangLa, ['Xuất hoá đơn']))
        ca('trang «Xuất hóa đơn» còn trắng ⇒ bỏ qua', bang(docBangDoiSoat([{ ten: 'Xuất hóa đơn', dong: [[], [null, '']] }]).trangLa, []))
        const kq = doc([xin(A)])
        ca('thông tin người mua chỉ nằm ở danh sách khách xin', !loThongTin([kq.dong, kq.ky, kq.canhBao, kq.trangLa]).length)

        const x = { sn: A, loai: 'cong_ty' as const, ten: NGUOI, mst: MST, diaChi: DIA_CHI, email: 'a@vi-du.test' }
        const q = (v: Partial<Parameters<typeof quyetKhachXin>[1]>, moi: any = x) => quyetKhachXin(moi, { xong: false, thongTin: null, hoaDon: [], ...v })
        const chu = (o: any) => JSON.stringify(o)
        ca('phiếu trống ⇒ điền; người đã gỡ (xong) ⇒ thôi', q({}) === 'dien' && q({ xong: true }) === 'bo-qua')
        ca('phiếu đã có thông tin cùng MST ⇒ thôi; khác MST, chuỗi hỏng ⇒ giữ nguyên, báo', q({ thongTin: chu({ taxCode: '0987 654 321' }) }) === 'bo-qua' && q({ thongTin: chu({ taxCode: '0123456789' }) }) === 'khac' && q({ thongTin: '{hỏng' }) === 'khac')
        ca('đã có hoá đơn đúng MST ⇒ thôi; hoá đơn bán lẻ ⇒ cần thay thế; người đã xử lý (xong) ⇒ thôi', q({ hoaDon: [{ mst: MST, ten: 'x' }] }) === 'bo-qua' && q({ hoaDon: [{ mst: '', ten: 'Bán cho người tiêu dùng' }] }) === 'thay-the' && q({ xong: true, hoaDon: [{ mst: '', ten: 'x' }] }) === 'bo-qua')
        ca('công ty không đọc được MST ⇒ không bao giờ nói là đã khớp', q({ hoaDon: [{ mst: '', ten: NGUOI }] }, { ...x, mst: '' }) === 'thay-the' && q({ thongTin: chu({ name: NGUOI }) }, { ...x, mst: '' }) === 'khac')
        ca('cá nhân: so theo tên', q({ hoaDon: [{ mst: null, ten: ` ${NGUOI.toUpperCase()} ` }] }, { ...x, loai: 'ca_nhan', mst: '' }) === 'bo-qua' && q({ hoaDon: [{ mst: null, ten: 'Bán cho người tiêu dùng' }] }, { ...x, loai: 'ca_nhan', mst: '' }) === 'thay-the')
    }

    nhom('G. Đọc tệp rồi lưu')
    {
        const LINK = 'https://docs.google.com/spreadsheets/d/TEPTHUDOISOAT00000000000000000/edit#gid=0'
        // Kho giả giữ hàng nguồn + các dòng; chỉ hiểu đúng những câu service dùng
        const kho = (o: { hongLuu?: boolean; hongGiaoDich?: boolean } = {}) => {
            const k = {
                nguon: null as any, dong: new Map<string, any[]>(), tin: [] as any[], lenh: [] as string[],
                /** mã đơn khách xin hoá đơn ⇒ đã xong chưa; null = chưa có bảng */
                xin: null as Map<string, boolean> | null, phieu: [] as { id: string; receiptNumber: string; vatBuyerInfo: string | null }[], hoaDon: [] as any[],
                hongGhiPhieu: null as any, truocKhiGhiPhieu: null as (() => void) | null,
            }
            let gio = Date.parse('2026-12-19T03:00:00Z')
            const chayLenh = (sql: string, p: any[]) => {
                if (/^CREATE TABLE IF NOT EXISTS "MiiXinHoaDon"/.test(sql)) { k.xin ??= new Map(); return 0 }
                if (/^CREATE/.test(sql)) return 0
                if (/^INSERT INTO "MiiXinHoaDon" .+ON CONFLICT \("sn"\) DO NOTHING$/.test(sql)) { for (const sn of p[0]) if (!k.xin!.has(sn)) k.xin!.set(sn, false); return 0 }
                if (/^UPDATE "MiiXinHoaDon" SET "xong" = now\(\) WHERE "xong" IS NULL AND "sn" = ANY/.test(sql)) { for (const sn of p[0]) k.xin!.set(sn, true); return 0 }
                if (/^INSERT INTO "MiiNguonDoiSoat"/.test(sql)) {
                    const cung = k.nguon?.maTep === p[0]
                    k.nguon = { dau: {}, canhBao: [], ...k.nguon, maTep: p[0], link: p[1], docLuc: null, loi: null, maLoi: null, ten: cung ? k.nguon.ten : null, docDuocLuc: cung ? k.nguon.docDuocLuc : null }
                    return 1
                }
                if (/SET "docLuc" = now\(\)/.test(sql)) {
                    if (k.nguon.maTep !== p[0] || (k.nguon.docLuc && k.nguon.docLuc > gio - p[1] * 60_000)) return 0
                    k.nguon.docLuc = gio; return 1
                }
                if (/SET "ten" = COALESCE/.test(sql)) {
                    Object.assign(k.nguon, { ten: p[1] ?? k.nguon.ten, docDuocLuc: p[2] ? gio : k.nguon.docDuocLuc, loi: p[3], maLoi: p[4], canhBao: p[5] ? JSON.parse(p[6]) : k.nguon.canhBao, dau: JSON.parse(p[7]) })
                    return 1
                }
                if (/^DELETE FROM "MiiDoiSoat"/.test(sql)) { k.dong.delete(`${p[1]}|${p[0]}`); return 1 }
                if (/^INSERT INTO "MiiDoiSoat"/.test(sql)) { k.dong.set(`${p[1]}|${p[0]}`, p[5].map((sn: string, i: number) => ({ sn, giaBan: p[9][i] }))); return p[5].length }
                throw new Error(`lệnh lạ: ${sql.slice(0, 80)}`)
            }
            const sp: any = {
                $queryRawUnsafe: async (sql: string, ...p: any[]) => /to_regclass/.test(sql) ? [{ co: !!k.nguon }] : /FROM "MiiNguonDoiSoat"/.test(sql) ? (k.nguon ? [{ ...k.nguon }] : [])
                    : /^SELECT "sn" FROM "MiiXinHoaDon" WHERE "xong" IS NOT NULL AND "sn" = ANY/.test(sql) ? [...k.xin!].filter(([sn, xong]) => xong && p[0].includes(sn)).map(([sn]) => ({ sn }))
                        : (() => { throw new Error(`đọc lạ: ${sql.slice(0, 80)}`) })(),
                // Prisma: câu lệnh chỉ chạy khi được await; trong $transaction thì cả mảng cùng chạy
                $executeRawUnsafe: (sql: string, ...p: any[]) => ({ then: (ok: any, loi: any) => { try { k.lenh.push(sql.trim().slice(0, 40)); const r = chayLenh(sql.trim(), p); ok(r) } catch (e) { loi(e) } }, sql, p }),
                $transaction: async (ds: any[]) => { if (o.hongGiaoDich) throw new Error('giao dịch hỏng (giả)'); for (const d of ds) { k.lenh.push(`tx ${d.sql.trim().slice(0, 30)}`); chayLenh(d.sql.trim(), d.p) } return ds.map(() => 1) },
                transaction: {
                    findMany: async (a: any) => k.phieu.filter(x => a.where.receiptNumber.in.includes(x.receiptNumber)).map(x => ({ ...x })),
                    updateMany: async (a: any) => {
                        if (k.hongGhiPhieu) throw k.hongGhiPhieu
                        k.truocKhiGhiPhieu?.(); k.truocKhiGhiPhieu = null
                        const x = k.phieu.find(t => t.id === a.where.id && t.vatBuyerInfo === a.where.vatBuyerInfo)
                        if (x) x.vatBuyerInfo = a.data.vatBuyerInfo
                        return { count: x ? 1 : 0 }
                    },
                },
                eInvoice: { findMany: async (a: any) => k.hoaDon.filter(h => a.where.transactionId.in.includes(h.transactionId) && a.where.status.in.includes(h.status)) },
                notification: { create: async (a: any) => { k.tin.push(a.data); return a.data } },
            }
            return { k, sp, qua: (phut: number) => { gio += phut * 60_000 } }
        }
        const tep = (bang: BangTho[], ten = 'Bảng đối soát thử') => async () => ({ ten, suaLuc: null, taiKhoan: { nguon: 'chu-shop', email: 'shop@vi-du.test' }, bang }) as any
        const hongTai = (ma: any, loi = 'tệp chưa được chia sẻ') => async () => { throw new LoiTepMii(loi, ma) }
        const ky1 = trang('01122026-06122026', [banHang(A, '11', 1, 123450)]), ky2 = trang('07122026-13122026', [banHang(B, '12', 1, 45000, { ky: K2 })])
        const KHONG_TRANG = /không có trang «Xuất hóa đơn»/

        const { k, sp, qua } = kho()
        ca('chưa dán link ⇒ không đọc gì', await docDoiSoat(sp, { cachPhut: 1 }, tep([ky1])) === null && await nhipDoiSoat(sp) === null)
        ca('link không phải Google Sheet ⇒ từ chối, không lưu', await luuLinkDoiSoat(sp, 'https://vi-du.test/abc') === false && k.nguon === null && await docThuDoiSoat(sp, 'abc', tep([ky1])) === null)
        ca('lưu link', await luuLinkDoiSoat(sp, LINK) && k.nguon.maTep === 'TEPTHUDOISOAT00000000000000000')
        const thu = await docThuDoiSoat(sp, LINK, tep([ky1, ky2]))
        ca('đọc thử: ra đủ kỳ mà không lưu gì', thu?.ok === true && thu.ky.length === 2 && k.dong.size === 0 && !('dong' in thu), thu)
        ca('tệp không có trang khách xin hoá đơn ⇒ vẫn đọc, kèm lời nhắc', thu?.soKhachXin === null && thu.canhBao.filter(c => KHONG_TRANG.test(c)).length === 1, thu?.canhBao)
        const r1 = await docDoiSoat(sp, { cachPhut: 1 }, tep([ky1, ky2]))
        ca('đọc thật: lưu cả hai kỳ trong một giao dịch', r1?.ok === true && r1.soDong === 2 && k.dong.size === 2 && k.lenh.filter(l => l.startsWith('tx INSERT')).length === 2 && k.nguon.docDuocLuc !== null && k.nguon.loi === null, [r1, k.lenh])
        ca('bấm lại ngay ⇒ không đọc lần hai', await docDoiSoat(sp, { cachPhut: 1 }, tep([ky1])) === null)
        qua(200); k.lenh.length = 0
        await docDoiSoat(sp, { cachPhut: 170 }, tep([ky1, ky2]))
        ca('tệp không đổi ⇒ không ghi lại dòng nào', !k.lenh.some(l => l.startsWith('tx')), k.lenh)
        qua(200); k.lenh.length = 0
        await docDoiSoat(sp, { cachPhut: 170 }, tep([trang('01122026-06122026', [banHang(A, '11', 1, 99000)]), ky2]))
        ca('S-Retail sửa một kỳ ⇒ chỉ thay kỳ đó', k.lenh.filter(l => l.startsWith('tx')).length === 2 && k.dong.get(`ban|${K1}`)?.[0].giaBan === 99000 && k.dong.get(`ban|${K2}`)?.[0].giaBan === 45000, k.lenh)
        qua(200)
        await docDoiSoat(sp, { cachPhut: 170 }, tep([ky2]))
        ca('trang kỳ cũ bị xoá khỏi tệp ⇒ giữ dòng đã lưu', k.dong.get(`ban|${K1}`)?.length === 1)

        const giuNguyen = () => k.dong.size === 2 && k.dong.get(`ban|${K2}`)?.[0].giaBan === 45000
        qua(200); const lucDocDuoc = k.nguon.docDuocLuc
        const r2 = await docDoiSoat(sp, { cachPhut: 170, baoHong: true }, hongTai('chua-chia-se'))
        ca('tải hỏng ⇒ ghi lỗi, giữ dữ liệu và giờ đọc được gần nhất, báo đúng một tin', r2?.ok === false && r2.maLoi === 'chua-chia-se' && k.nguon.maLoi === 'chua-chia-se' && giuNguyen() && k.nguon.docDuocLuc === lucDocDuoc && k.tin.length === 1 && k.tin[0].type === 'einvoice', [r2, k.nguon, k.tin])
        qua(200)
        await docDoiSoat(sp, { cachPhut: 170, baoHong: true }, hongTai('chua-chia-se'))
        ca('vẫn hỏng ở lượt sau ⇒ không báo thêm', k.tin.length === 1)
        qua(200)
        const r3 = await docDoiSoat(sp, { cachPhut: 170, baoHong: true }, tep([trang('01122026-06122026', [banHang(A, '11', 1, 50000)]), { ten: '14122026-20122026', dong: [['cột lạ']] }]))
        ca('có kỳ không đọc được ⇒ báo lỗi và KHÔNG lưu kỳ nào của lượt đó', r3?.ok === false && r3.maLoi === 'thieu-cot' && /14122026-20122026/.test(r3.loi || '') && k.dong.get(`ban|${K1}`)?.[0].giaBan === 99000, [r3, [...k.dong]])
        qua(200)
        const r4 = await docDoiSoat(sp, { cachPhut: 170, baoHong: true }, tep([{ ten: 'Sheet1', dong: [['x']] }], 'Tệp khác'))
        ca('tệp không phải bảng đối soát ⇒ lỗi, không xoá dữ liệu cũ', r4?.maLoi === 'khong-phai-doi-soat' && /Tệp khác/.test(r4.loi || '') && giuNguyen(), r4)
        qua(200)
        const r5 = await docDoiSoat(sp, { cachPhut: 170, baoHong: true }, async () => { throw new Error('ECONNRESET') })
        ca('lỗi mạng ⇒ nằm ở kết quả, không ném', r5?.ok === false && r5.maLoi === 'loi' && /ECONNRESET/.test(r5.loi || ''), r5)
        qua(200)
        await docDoiSoat(sp, { cachPhut: 170, baoHong: true }, tep([ky1, ky2]))
        ca('đọc lại được ⇒ hết lỗi; hỏng lần sau thì lại báo', k.nguon.loi === null && k.nguon.maLoi === null && k.dong.get(`ban|${K1}`)?.[0].giaBan === 123450)
        qua(200)
        await docDoiSoat(sp, { cachPhut: 170, baoHong: true }, hongTai('het-quyen'))
        ca('… báo tin thứ hai', k.tin.length === 2)
        await luuLinkDoiSoat(sp, LINK)
        ca('dán lại đúng link cũ ⇒ đọc lại ngay được, vẫn nhớ lần đọc được trước', k.nguon.docLuc === null && k.nguon.docDuocLuc !== null && (await docDoiSoat(sp, { cachPhut: 1 }, tep([ky1, ky2])))?.ok === true)
        await luuLinkDoiSoat(sp, LINK.replace('TEPTHU', 'TEPKHAC'))
        ca('đổi sang tệp khác ⇒ quên tên và giờ đọc của tệp cũ, giữ các kỳ đã lưu', k.nguon.ten === null && k.nguon.docDuocLuc === null && k.dong.size === 2)
        ca('tệp mới chưa từng đọc được mà hỏng ⇒ không báo tin (người dán link đang xem màn hình)', (await docDoiSoat(sp, { cachPhut: 1, baoHong: true }, hongTai('chua-chia-se')))?.ok === false && k.tin.length === 2)

        const h = kho({ hongGiaoDich: true }); await luuLinkDoiSoat(h.sp, LINK)
        const r6 = await docDoiSoat(h.sp, { cachPhut: 1 }, tep([ky1]))
        ca('lưu hỏng ⇒ báo «không lưu được», không ghi nhận là đã đọc được', r6?.ok === false && /không lưu được/.test(r6.loi || '') && h.k.nguon.docDuocLuc === null && bang(h.k.nguon.dau, {}), [r6, h.k.nguon])

        nhom('H. Khách xin hoá đơn: giữ lại, điền lên phiếu chờ duyệt')
        // Log của phần này cũng phải sạch thông tin người mua
        const log: string[] = [], logCu = console.log, canhCu = console.warn
        const im = async <T>(f: () => Promise<T>): Promise<T> => { console.log = (...a: any[]) => { log.push(a.join(' ')) }; console.warn = console.log; try { return await f() } finally { console.log = logCu; console.warn = canhCu } }
        const traDuoc = async () => ({ ten: TEN_DK, diaChi: 'Địa chỉ đăng ký' }), traHong = async () => { throw new Error('nguồn tra hỏng (giả)') }
        const P = (sn: string, vatBuyerInfo: string | null = null) => ({ id: `tx-${sn}`, receiptNumber: `ONLINE-MII-${sn}`, vatBuyerInfo })
        const info = (x: { phieu: any[] }, sn: string) => JSON.parse(x.phieu.find(p => p.id === `tx-${sn}`)!.vatBuyerInfo || 'null')
        const mo = async (phieu: any[], o: Parameters<typeof kho>[0] = {}) => { const x = kho(o); await luuLinkDoiSoat(x.sp, LINK); x.k.phieu = phieu; return x }
        const coXin = (dong: unknown[][]) => tep([ky1, ky2, trangXin(dong)])
        {
            const x = await mo([P(A), P(B)])
            const thuXin = await im(() => docThuDoiSoat(x.sp, LINK, coXin([xin(A)])))
            ca('đọc thử: chỉ trả SỐ đơn khách xin, không trả nội dung, không ghi gì', thuXin?.soKhachXin === 1 && !loThongTin(thuXin).length && x.k.xin === null && x.k.phieu.every(p => p.vatBuyerInfo === null) && !thuXin.canhBao.some(c => KHONG_TRANG.test(c)), thuXin)
            const r = await im(() => docDoiSoat(x.sp, { cachPhut: 1 }, coXin([xin(A)]), traDuoc))
            const tx = x.k.lenh.filter(l => l.startsWith('tx'))
            ca('mã đơn ghi TRƯỚC giá, trong cùng một giao dịch', tx[0]?.startsWith('tx INSERT INTO "MiiXinHoaDon"') && tx.filter(l => l.startsWith('tx INSERT INTO "MiiDoiSoat"')).length === 2 && x.k.lenh.indexOf('CREATE TABLE IF NOT EXISTS "MiiXinHoaDon"'.slice(0, 40)) < x.k.lenh.indexOf(tx[0]), x.k.lenh)
            const i = info(x.k, A)
            ca('phiếu có thông tin khách kèm cờ CHỜ DUYỆT, tên là tên đăng ký của MST', i?.choDuyet === true && i.name === TEN_DK && i.taxCode === MST && i.address === DIA_CHI && i.email === THU.toLowerCase() && i.loai === 'cong_ty' && i.nguon === 'bang-doi-soat', i)
            ca('cờ đúng chữ mà lượt đêm + hàng đợi tìm', x.k.phieu[0].vatBuyerInfo!.includes(CO_CHO_DUYET))
            ca('đơn khác không bị đụng; đơn đã điền thì hết giữ ở danh sách', x.k.phieu[1].vatBuyerInfo === null && bang([...x.k.xin!], [[A, true]]), [...x.k.xin!])
            ca('một tin báo: có mã đơn + cách duyệt, không có thông tin người mua', x.k.tin.length === 1 && x.k.tin[0].type === 'einvoice' && x.k.tin[0].message.includes(A) && /bấm Lưu/.test(x.k.tin[0].message), x.k.tin)
            ca('kết quả trả về + hàng nguồn không có thông tin người mua', r?.ok === true && r.soKhachXin === 1 && !loThongTin([r, x.k.nguon]).length, r)
            const truoc = x.k.phieu[0].vatBuyerInfo
            x.qua(200); await im(() => docDoiSoat(x.sp, { cachPhut: 170 }, coXin([xin(A)]), traDuoc))
            ca('đọc lại, bảng không đổi ⇒ không ghi phiếu, không báo thêm', x.k.phieu[0].vatBuyerInfo === truoc && x.k.tin.length === 1)
            x.qua(200); await im(() => docDoiSoat(x.sp, { cachPhut: 170 }, coXin([xin(A, { mst: '0123456789' })]), traDuoc))
            ca('bên kia sửa MST trong lúc còn chờ duyệt ⇒ điền lại, vẫn chờ duyệt, báo lại', info(x.k, A).taxCode === '0123456789' && info(x.k, A).choDuyet === true && x.k.tin.length === 2, info(x.k, A))
            const daLuu = JSON.stringify({ name: 'NGƯỜI DUYỆT SỬA', taxCode: MST, address: '', email: '', nationalId: '' })
            x.k.phieu[0].vatBuyerInfo = daLuu
            x.qua(200); await im(() => docDoiSoat(x.sp, { cachPhut: 170 }, coXin([xin(A)]), traDuoc))
            ca('người đã bấm Lưu ⇒ không đụng lại, dù bảng khác', x.k.phieu[0].vatBuyerInfo === daLuu && x.k.tin.length === 2)
            x.k.phieu[0].vatBuyerInfo = null
            x.qua(200); await im(() => docDoiSoat(x.sp, { cachPhut: 170 }, coXin([xin(A)]), traDuoc))
            ca('người đã bấm Gỡ ⇒ không điền lại', x.k.phieu[0].vatBuyerInfo === null && x.k.tin.length === 2)
            x.qua(200); const khoaGia = x.k.dong.get(`ban|${K1}`)?.[0].giaBan
            const mat = await im(() => docDoiSoat(x.sp, { cachPhut: 170, baoHong: true }, tep([trang('01122026-06122026', [banHang(A, '11', 1, 77000)]), ky2])))
            ca('trang khách xin hoá đơn BIẾN MẤT khỏi tệp ⇒ báo lỗi, không nhận giá mới', mat?.ok === false && mat.maLoi === 'thieu-cot' && KHONG_TRANG.test(mat.loi || '') && x.k.dong.get(`ban|${K1}`)?.[0].giaBan === khoaGia && x.k.tin.length === 3, mat)
            x.qua(200); const coLai = await im(() => docDoiSoat(x.sp, { cachPhut: 170 }, coXin([]), traDuoc))
            ca('trang có lại (kể cả không còn dòng nào) ⇒ đọc bình thường', coLai?.ok === true && coLai.soKhachXin === 0 && x.k.nguon.loi === null, coLai)
            await luuLinkDoiSoat(x.sp, LINK.replace('TEPTHU', 'TEPKHAC'))
            const tepMoi = await im(() => docDoiSoat(x.sp, { cachPhut: 1 }, tep([ky1, ky2])))
            ca('đổi sang tệp khác không có trang đó ⇒ chỉ nhắc', tepMoi?.ok === true && tepMoi.canhBao.some(c => KHONG_TRANG.test(c)), tepMoi)
        }
        {
            const x = await mo([P(A)])
            await im(() => docDoiSoat(x.sp, { cachPhut: 1 }, coXin([xin(A)]), traHong))
            ca('không tra được tên đăng ký ⇒ để tên người mua, vẫn chờ duyệt', info(x.k, A)?.name === NGUOI && info(x.k, A).choDuyet === true && x.k.xin!.get(A) === true, info(x.k, A))
            const y = await mo([P(A)])
            await im(() => docDoiSoat(y.sp, { cachPhut: 1 }, coXin([xin(A, { mst: '0***1', ten: 'N***n' })]), traDuoc))
            ca('công ty bị che hết thông tin ⇒ phiếu vẫn mang cờ chờ duyệt để người điền', info(y.k, A)?.choDuyet === true && info(y.k, A).name === '' && info(y.k, A).taxCode === '', info(y.k, A))
        }
        {
            const x = await mo([])
            await im(() => docDoiSoat(x.sp, { cachPhut: 1 }, coXin([xin(A)]), traDuoc))
            ca('đơn chưa lên phiếu ⇒ vẫn giữ, chưa báo', x.k.xin!.get(A) === false && x.k.tin.length === 0)
            x.k.phieu = [P(A)]
            x.qua(200); await im(() => docDoiSoat(x.sp, { cachPhut: 170 }, coXin([xin(A)]), traDuoc))
            ca('lượt sau đơn đã lên phiếu ⇒ điền', info(x.k, A)?.choDuyet === true && x.k.xin!.get(A) === true)
        }
        {
            const x = await mo([P(A)])
            x.k.hongGhiPhieu = Object.assign(new Error(`Invalid invocation: ${MST} ${NGUOI}`), { name: 'PrismaClientValidationError' })
            const r = await im(() => docDoiSoat(x.sp, { cachPhut: 1 }, coXin([xin(A)]), traDuoc))
            ca('ghi phiếu hỏng ⇒ đơn vẫn bị giữ, lượt đọc vẫn tính là đọc được', r?.ok === true && x.k.xin!.get(A) === false && x.k.tin.length === 0 && x.k.dong.size === 2, r)
            x.k.hongGhiPhieu = null
            const daSua = JSON.stringify({ name: 'NHÂN VIÊN GÕ', taxCode: MST })
            x.k.truocKhiGhiPhieu = () => { x.k.phieu[0].vatBuyerInfo = daSua }
            x.qua(200); await im(() => docDoiSoat(x.sp, { cachPhut: 170 }, coXin([xin(A)]), traDuoc))
            ca('nhân viên vừa lưu đúng lúc đang ghi ⇒ không đè', x.k.phieu[0].vatBuyerInfo === daSua && x.k.xin!.get(A) === false && x.k.tin.length === 0)
            x.qua(200); await im(() => docDoiSoat(x.sp, { cachPhut: 170 }, coXin([xin(A)]), traDuoc))
            ca('… lượt sau thấy đã khớp ⇒ xong, im lặng', x.k.phieu[0].vatBuyerInfo === daSua && x.k.xin!.get(A) === true && x.k.tin.length === 0)
        }
        {
            const web = (mst: string) => JSON.stringify({ name: 'Khách gửi ở web', taxCode: mst, nguon: 'khach-web', choDuyet: true })
            const x = await mo([P(A, web(MST)), P(B, web('0123456789'))])
            await im(() => docDoiSoat(x.sp, { cachPhut: 1 }, coXin([xin(A), xin(B)]), traDuoc))
            ca('khách đã gửi ở web: cùng MST ⇒ im; khác MST ⇒ giữ nguyên, báo người xem', x.k.phieu[0].vatBuyerInfo === web(MST) && x.k.phieu[1].vatBuyerInfo === web('0123456789') && x.k.tin.length === 1 && x.k.tin[0].message.includes(B) && !x.k.tin[0].message.includes(A), x.k.tin)
        }
        {
            const x = await mo([P(A), P(B), P(C)])
            x.k.hoaDon = [{ transactionId: `tx-${A}`, status: 'SENT', buyerTaxCode: MST, buyerName: TEN_DK }, { transactionId: `tx-${B}`, status: 'SENT', buyerTaxCode: null, buyerName: 'Bán cho người tiêu dùng' }, { transactionId: `tx-${C}`, status: 'ERROR', buyerTaxCode: MST }]
            await im(() => docDoiSoat(x.sp, { cachPhut: 1 }, coXin([xin(A), xin(B), xin(C)]), traDuoc))
            ca('đã có hoá đơn đúng MST ⇒ im; hoá đơn bán lẻ ⇒ điền sẵn + báo cần thay thế; hoá đơn lỗi không tính là đã xuất', x.k.phieu[0].vatBuyerInfo === null && info(x.k, B)?.choDuyet === true && info(x.k, C)?.choDuyet === true
                && x.k.tin.length === 1 && new RegExp(`Đơn ${C}: .+Đơn ${B}: đã có hoá đơn`).test(x.k.tin[0].message), x.k.tin)
        }
        {
            const ma = Array.from({ length: 12 }, (_, i) => `TESTXIN${String(i).padStart(4, '0')}`)
            const x = await mo(ma.map(sn => P(sn)))
            let lanTra = 0
            const dem = async () => { lanTra++; return { ten: TEN_DK, diaChi: '' } }
            await im(() => docDoiSoat(x.sp, { cachPhut: 1 }, coXin(ma.map(sn => xin(sn))), dem))
            ca('nhiều đơn một lúc ⇒ mỗi lượt điền 10, đơn còn lại vẫn bị giữ', lanTra === 10 && [...x.k.xin!.values()].filter(v => !v).length === 2 && /và 5 đơn nữa/.test(x.k.tin[0].message) && log.some(l => /còn 2 đơn/.test(l)), [lanTra, x.k.tin])
            x.qua(200); await im(() => docDoiSoat(x.sp, { cachPhut: 170 }, coXin(ma.map(sn => xin(sn))), dem))
            ca('… lượt sau điền nốt', lanTra === 12 && [...x.k.xin!.values()].every(Boolean) && x.k.phieu.every(p => p.vatBuyerInfo!.includes(CO_CHO_DUYET)))
        }
        {
            const x = await mo([P(A)], { hongGiaoDich: true })
            const r = await im(() => docDoiSoat(x.sp, { cachPhut: 1 }, coXin([xin(A)]), traDuoc))
            ca('lưu hỏng ⇒ không giá, không danh sách, không đụng phiếu', r?.ok === false && x.k.dong.size === 0 && x.k.xin!.size === 0 && x.k.phieu[0].vatBuyerInfo === null && !('khach-xin' in x.k.nguon.dau), [r, x.k.nguon])
        }
        ca('log không lọt thông tin người mua', log.length > 0 && !loThongTin(log).length, log)
    }
    console.log(`\n${hong ? '✗' : '✓'} ${dat} đạt, ${hong} hỏng`)
    process.exit(hong ? 1 : 0)
}
chay().catch(e => { console.error('✗ bộ soát sập:', e); process.exit(1) })
