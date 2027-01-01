/**
 * check:tong-ket-nam — «Kengi Wrapped», tổng kết năm của cửa hàng (lib/tongKetNam.ts).
 *
 * Canh bốn điều:
 *  1. Số ĐÚNG: cắt năm theo giờ VN, đủ 12 tháng, ngày kỷ lục, chuỗi ngày, ngày nghỉ; cửa hàng mở giữa năm không bị kể oan
 *     là «nghỉ mấy tháng».
 *  2. Thiếu dữ liệu thì BỎ trang, không bịa: phiếu không có giờ ⇒ không có giờ đông nhất; năm trước thiếu tháng ⇒ không so;
 *     ít khách có tên ⇒ không có trang khách; một kênh ⇒ không có trang kênh; quá ít phiếu ⇒ duSo = false.
 *  3. Câu hỏi CSDL: bỏ phiếu huỷ / trả, KHÔNG bỏ phiếu ghi nợ, lọc đúng chi nhánh, chạy từng câu một (prod chỉ có 1 kết nối),
 *     đọc hỏng thì NÉM chứ không thành số 0.
 *  4. Người không xem được danh sách khách thì không nhận tên khách.
 *
 * Số trong các ca là số bịa (repo công khai). Chạy: npx tsx scripts/check-tong-ket-nam.ts
 */
import {
    dungTongKetNam, tinhTongKetNam, anTenKhach, chuoiNgayDai, kenhCuaPhieu, namHopLe, dauNamVN, ngayVN,
    IT_NHAT_PHIEU, type DongTho, type NgayBan,
} from '../src/lib/tongKetNam'

let dat = 0, hong = 0
function ok(ten: string, dieuKien: boolean, chiTiet?: unknown) {
    if (dieuKien) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.error(`  ✗ ${ten}${chiTiet !== undefined ? ` — ${JSON.stringify(chiTiet)}` : ''}`) }
}
const vn = (s: string) => new Date(`${s.replace(' ', 'T')}:00+07:00`)
const HET_2026 = vn('2027-01-01 08:00')
const MOT_NGAY = 86_400_000

/** Mọi ngày từ `tu` tới `den`, trừ các ngày trong `nghi`; mỗi ngày `soPhieu` phiếu, `tien` đồng. */
function ngayLienTuc(tu: string, den: string, soPhieu = 2, tien = 1_000_000, nghi: string[] = []): NgayBan[] {
    const ra: NgayBan[] = []
    for (let t = Date.parse(tu + 'T00:00:00Z'); t <= Date.parse(den + 'T00:00:00Z'); t += MOT_NGAY) {
        const ngay = new Date(t).toISOString().slice(0, 10)
        if (!nghi.includes(ngay)) ra.push({ ngay, soPhieu, doanhThu: tien })
    }
    return ra
}
const doiNgay = (ds: NgayBan[], sua: Record<string, Partial<NgayBan>>) => ds.map(d => (sua[d.ngay] ? { ...d, ...sua[d.ngay] } : d))
/** Giờ bán rải đều từ 8 tới 20 giờ, `dinh` có thêm phiếu. */
const gioDeu = (dinh = 10, them = 20) => Array.from({ length: 13 }, (_, i) => ({ gio: 8 + i, soPhieu: 50 + (8 + i === dinh ? them : 0), khongGio: 0 }))
const RONG: DongTho = { ngay: [], gio: [], nguon: [], banChay: [], soMatHang: 0, khach: [], soKhach: 0, khachMoi: 0, hoaDon: null }
const dong = (x: Partial<DongTho>): DongTho => ({ ...RONG, ...x })

console.log('=== check:tong-ket-nam — Kengi Wrapped ===')

console.log('\n1. Mốc năm theo giờ Việt Nam')
{
    ok('1a. 00:00 ngày 01/01 giờ VN', dauNamVN(2026).toISOString() === vn('2026-01-01 00:00').toISOString(), dauNamVN(2026).toISOString())
    ok('1b. 00:30 sáng 01/01 VN là ngày 01/01 dù UTC còn 31/12', ngayVN(vn('2027-01-01 00:30')) === '2027-01-01')
    ok('1c. năm hợp lệ: 2026 được, 2027 được khi đã sang năm', namHopLe('2026', HET_2026) === 2026 && namHopLe('2027', HET_2026) === 2027)
    ok('1d. năm chưa tới / chữ / rỗng / năm quá xa ⇒ null', [namHopLe('2028', HET_2026), namHopLe('abcd', HET_2026), namHopLe('', HET_2026), namHopLe('1999', HET_2026), namHopLe('2026;', HET_2026)].every(x => x === null))
    ok('1e. 23:30 ngày 31/12/2026 VN: năm CHƯA hết', dungTongKetNam(2026, RONG, vn('2026-12-31 23:30')).daHetNam === false)
    ok('1f. 00:00 ngày 01/01/2027 VN: năm đã hết', dungTongKetNam(2026, RONG, vn('2027-01-01 00:00')).daHetNam === true)
}

console.log('\n2. Cộng năm, tháng, thứ, lịch')
{
    const k = dungTongKetNam(2026, dong({
        ngay: [
            { ngay: '2025-12-31', soPhieu: 9, doanhThu: 9_000_000 }, // năm trước: không được lẫn vào
            ...doiNgay(ngayLienTuc('2026-01-01', '2026-12-31'), { '2026-06-06': { soPhieu: 10, doanhThu: 50_000_000 } }),
        ],
        gio: gioDeu(),
    }), HET_2026)
    ok('2a. số phiếu cả năm, không lẫn 31/12/2025', k.soPhieu === 365 * 2 + 8, k.soPhieu)
    ok('2b. doanh thu cả năm', k.doanhThu === 365_000_000 + 49_000_000, k.doanhThu)
    ok('2c. đủ 12 tháng, cộng lại bằng cả năm', k.thang.length === 12 && k.thang.reduce((a, b) => a + b.doanhThu, 0) === k.doanhThu && k.thang.reduce((a, b) => a + b.soPhieu, 0) === k.soPhieu)
    ok('2d. tháng cao nhất theo DOANH THU là tháng 6', k.thangCao === 6, k.thangCao)
    ok('2e. lịch đủ 365 ô, ô 06/06 đúng tiền', k.lich.length === 365 && k.lich[156] === 50_000_000 && k.lich.reduce((a, b) => a + b, 0) === k.doanhThu, k.lich.length)
    ok('2f. năm nhuận có 366 ô', dungTongKetNam(2024, dong({ ngay: ngayLienTuc('2024-01-01', '2024-12-31') }), HET_2026).lich.length === 366)
    ok('2g. theo thứ: 06/06/2026 là thứ Bảy', k.thu.cao === 6 && k.thu.theoThu.reduce((a, b) => a + b, 0) === k.soPhieu, k.thu)
    ok('2h. ngày kỷ lục 06/06, gấp 50 lần ngày thường (trung vị)', k.ngayKyLuc.ngay === '2026-06-06' && k.ngayKyLuc.gapMayLan === 50, k.ngayKyLuc)
    ok('2i. trung bình một phiếu', k.trungBinhPhieu === Math.round(k.doanhThu / k.soPhieu), k.trungBinhPhieu)
}

console.log('\n3. Ngày bán, ngày nghỉ, chuỗi ngày')
{
    const nghiTet = ['2026-02-16', '2026-02-17', '2026-02-18']
    const k = dungTongKetNam(2026, dong({ ngay: [...ngayLienTuc('2025-01-01', '2025-12-31'), ...ngayLienTuc('2026-01-01', '2026-12-31', 2, 1e6, nghiTet)] }), HET_2026)
    ok('3a. 362 ngày bán trên 365', k.soNgayBan === 362 && k.tongNgay === 365, [k.soNgayBan, k.tongNgay])
    ok('3b. chuỗi dài nhất từ 19/02 tới 31/12', k.chuoiDai.tu === '2026-02-19' && k.chuoiDai.den === '2026-12-31' && k.chuoiDai.soNgay === 316, k.chuoiDai)
    const moGiua = dungTongKetNam(2026, dong({ ngay: ngayLienTuc('2026-07-01', '2026-12-31') }), HET_2026)
    ok('3c. mở từ 01/07: tính 184 ngày, không kể nửa năm đầu là ngày nghỉ', moGiua.moGiuaNam && moGiua.tu === '2026-07-01' && moGiua.tongNgay === 184 && moGiua.soNgayBan === 184, [moGiua.tu, moGiua.tongNgay])
    const dauNamIt = dungTongKetNam(2026, dong({ ngay: ngayLienTuc('2026-01-05', '2026-12-31') }), HET_2026)
    ok('3d. phiếu đầu 05/01 vẫn là bán từ đầu năm', !dauNamIt.moGiuaNam && dauNamIt.tu === '2026-01-01' && dauNamIt.tongNgay === 365)
    const cu = dungTongKetNam(2026, dong({ ngay: [{ ngay: '2025-11-02', soPhieu: 1, doanhThu: 1e6 }, ...ngayLienTuc('2026-03-01', '2026-12-31')] }), HET_2026)
    ok('3e. đã bán từ năm trước, nghỉ 2 tháng đầu năm ⇒ vẫn tính từ 01/01', !cu.moGiuaNam && cu.tongNgay === 365, cu.tongNgay)
    const dangChay = dungTongKetNam(2026, dong({ ngay: ngayLienTuc('2026-01-01', '2026-10-10') }), vn('2026-10-10 15:00'))
    ok('3f. năm đang chạy: quãng tính tới hôm nay', !dangChay.daHetNam && dangChay.den === '2026-10-10' && dangChay.tongNgay === 283, [dangChay.den, dangChay.tongNgay])
    const ghiTruoc = dungTongKetNam(2026, dong({ ngay: ngayLienTuc('2026-01-01', '2026-10-12') }), vn('2026-10-10 15:00'))
    ok('3g. phiếu ghi ngày sau hôm nay: số ngày bán không vượt số ngày của quãng', ghiTruoc.soNgayBan <= ghiTruoc.tongNgay && ghiTruoc.den === '2026-10-12', [ghiTruoc.soNgayBan, ghiTruoc.tongNgay])
    ok('3h. chuỗi qua cuối tháng, bằng nhau thì lấy chuỗi sớm hơn', JSON.stringify(chuoiNgayDai(['2026-01-31', '2026-02-01', '2026-02-05', '2026-02-06'])) === JSON.stringify({ soNgay: 2, tu: '2026-01-31', den: '2026-02-01' }))
    ok('3i. không có ngày nào ⇒ chuỗi 0, không văng', chuoiNgayDai([]).soNgay === 0)
}

console.log('\n4. Thiếu dữ liệu thì bỏ trang, không bịa')
{
    const nen = ngayLienTuc('2026-01-01', '2026-12-31')
    const it = dungTongKetNam(2026, dong({ ngay: ngayLienTuc('2026-06-15', '2026-06-19', 20) }), HET_2026)
    ok('4a. 100 phiếu dồn trong 5 ngày ⇒ chưa đủ để kể một năm', it.soPhieu >= IT_NHAT_PHIEU && it.duSo === false)
    ok('4b. cửa hàng trống ⇒ duSo=false, không văng', dungTongKetNam(2026, RONG, HET_2026).duSo === false)
    ok('4c. đủ phiếu, đủ ngày ⇒ duSo=true', dungTongKetNam(2026, dong({ ngay: nen }), HET_2026).duSo === true)
    ok('4d. hơn 30% phiếu không có giờ thật ⇒ không có giờ đông nhất', dungTongKetNam(2026, dong({ ngay: nen, gio: [{ gio: 7, soPhieu: 400, khongGio: 400 }, { gio: 10, soPhieu: 330, khongGio: 0 }] }), HET_2026).gio === null)
    ok('4e. 90% phiếu dồn một giờ ⇒ cũng bỏ', dungTongKetNam(2026, dong({ ngay: nen, gio: [{ gio: 9, soPhieu: 900, khongGio: 0 }, { gio: 10, soPhieu: 50, khongGio: 0 }] }), HET_2026).gio === null)
    const g = dungTongKetNam(2026, dong({ ngay: nen, gio: gioDeu(10, 50) }), HET_2026).gio
    ok('4f. có giờ thật ⇒ 24 ô, giờ cao nhất 10', g !== null && g.theoGio.length === 24 && g.cao === 10, g)
    const thieuThang = dungTongKetNam(2026, dong({ ngay: [...ngayLienTuc('2025-10-01', '2025-12-31'), ...nen] }), HET_2026)
    ok('4g. năm trước chỉ bán 3 tháng ⇒ không so', thieuThang.namTruoc === null)
    const duNam = dungTongKetNam(2026, dong({ ngay: [...ngayLienTuc('2025-01-01', '2025-12-31', 2, 800_000), ...nen] }), HET_2026)
    ok('4h. năm trước đủ tháng ⇒ hơn 25%', duNam.namTruoc?.phanTram === 25, duNam.namTruoc)
    ok('4i. năm nay chưa hết ⇒ không so cả năm trước với năm dở dang', dungTongKetNam(2026, dong({ ngay: [...ngayLienTuc('2025-01-01', '2025-12-31'), ...ngayLienTuc('2026-01-01', '2026-10-10')] }), vn('2026-10-10 15:00')).namTruoc === null)
    const khach3 = [{ ten: 'Khách A', soPhieu: 5, doanhThu: 5e6 }, { ten: 'Khách B', soPhieu: 4, doanhThu: 4e6 }, { ten: 'Khách C', soPhieu: 3, doanhThu: 3e6 }]
    ok('4j. chỉ 3 khách có tên ⇒ không có trang khách', dungTongKetNam(2026, dong({ ngay: nen, khach: khach3, soKhach: 3 }), HET_2026).khach === null)
    const coKhach = dungTongKetNam(2026, dong({ ngay: nen, khach: [...khach3, { ten: 'Khách D', soPhieu: 1, doanhThu: 1e6 }], soKhach: 40, khachMoi: 12 }), HET_2026)
    ok('4k. đủ khách ⇒ top 3, chưa có năm trước ⇒ không nói «khách mới»', coKhach.khach?.top.length === 3 && coKhach.khach.khachMoi === null, coKhach.khach)
    const coKhachMoi = dungTongKetNam(2026, dong({ ngay: [...ngayLienTuc('2025-01-01', '2025-12-31'), ...nen], khach: khach3, soKhach: 40, khachMoi: 12 }), HET_2026)
    ok('4l. có trọn năm trước ⇒ nói được số khách mới', coKhachMoi.khach?.khachMoi === 12)
    ok('4m. chưa xuất tờ hoá đơn nào ⇒ null', dungTongKetNam(2026, dong({ ngay: nen, hoaDon: 0 }), HET_2026).hoaDon === null)
}

console.log('\n5. Kênh bán')
{
    const nen = ngayLienTuc('2026-01-01', '2026-12-31')
    const n = (tienTo: string, kenh: string, soPhieu: number, nguoiTao: string | null = null) => ({ tienTo, kenh, nguoiTao, soPhieu, doanhThu: soPhieu * 1000 })
    const san = dungTongKetNam(2026, dong({ ngay: nen, nguon: [n('ONLINE-SPE-', 'online', 600), n('ONLINE-TIK-', 'online', 100), n('ONLINE-MII-', 'online', 20), n('ONLINE-LZD-', 'online', 10)] }), HET_2026)
    ok('5a. tách đúng bốn sàn, nhiều phiếu đứng trước', san.kenh.map(k => k.kenh).join() === 'shopee,tiktok,mii,lazada', san.kenh)
    const quay = dungTongKetNam(2026, dong({ ngay: nen, nguon: [n('', 'direct', 720, 'KiotViet Sync'), n('', 'van', 2, 'KiotViet Sync')] }), HET_2026)
    ok('5b. kênh phụ dưới 1% ⇒ coi như một kênh, bỏ trang', quay.kenh.length === 0, quay.kenh)
    const gop = dungTongKetNam(2026, dong({ ngay: nen, nguon: [n('', 'direct', 300, 'KiotViet Sync'), n('', 'direct', 200), n('', 'direct', 30, 'Sổ MISA'), n('', 'van', 200)] }), HET_2026)
    ok('5c. KiotViet, sổ MISA, quầy Kengi đều là «Tại cửa hàng»', gop.kenh.length === 2 && gop.kenh[0].kenh === 'cua-hang' && gop.kenh[0].soPhieu === 530 && gop.kenh[1].kenh === 'xe', gop.kenh)
    ok('5d. phiếu bán trên xe kéo từ KiotViet vẫn là «Bán trên xe»', kenhCuaPhieu('kiotviet', 'van') === 'xe')
}

console.log('\n6. Danh hiệu')
{
    const nen = ngayLienTuc('2026-01-01', '2026-12-31')
    const ma = (x: Partial<DongTho>) => dungTongKetNam(2026, dong({ ngay: nen, gio: gioDeu(), ...x }), HET_2026).danhHieu
    const doi = ma({ ngay: doiNgay(nen, { '2026-06-06': { doanhThu: 9e6 }, '2026-05-05': { doanhThu: 8e6 }, '2026-09-09': { doanhThu: 7e6 }, '2026-05-15': { doanhThu: 6e6 }, '2026-12-12': { doanhThu: 5e6 } }) })
    ok('6a. 4 trong 5 ngày cao nhất là ngày đôi, kể theo thứ tự tháng', doi.ma === 'vua-ngay-doi' && doi.moTa.includes('05/05, 06/06, 09/09, 12/12'), doi)
    const som = ma({ gio: [{ gio: 7, soPhieu: 640, khongGio: 0 }, { gio: 9, soPhieu: 360, khongGio: 0 }] })
    ok('6b. 64% phiếu lúc 7 giờ sáng ⇒ dậy sớm', som.ma === 'day-som' && som.moTa.includes('64%') && som.moTa.includes('7 giờ sáng'), som)
    const dem = ma({ gio: [{ gio: 23, soPhieu: 200, khongGio: 0 }, { gio: 1, soPhieu: 100, khongGio: 0 }, { gio: 12, soPhieu: 700, khongGio: 0 }] })
    ok('6c. 30% đơn về ban đêm ⇒ không ngủ', dem.ma === 'khong-ngu' && dem.moTa.includes('30%'), dem)
    ok('6d. hơn năm trước 25% ⇒ tăng tốc', ma({ ngay: [...ngayLienTuc('2025-01-01', '2025-12-31', 2, 800_000), ...nen] }).ma === 'tang-toc')
    ok('6e. trung bình 5 triệu một phiếu ⇒ tay buôn lớn', ma({ ngay: ngayLienTuc('2026-01-01', '2026-12-31', 2, 10_000_000) }).ma === 'ban-si')
    ok('6f. 10 khách góp nửa doanh thu ⇒ khách ruột', ma({ khach: Array.from({ length: 10 }, (_, i) => ({ ten: `K${i}`, soPhieu: 9, doanhThu: 20e6 })), soKhach: 60 }).ma === 'khach-ruot')
    ok('6g. bán đủ 365 ngày, không có nét riêng ⇒ bền bỉ', ma({}).ma === 'ben-bi')
    ok('6h. còn lại ⇒ chăm chỉ, có số ngày', dungTongKetNam(2026, dong({ ngay: nen.filter((_, i) => i % 2 === 0), gio: gioDeu() }), HET_2026).danhHieu.ma === 'cham-chi')
}

console.log('\n7. Câu hỏi CSDL')
async function ca7() {
    const cau: { sql: string; ts: any[] }[] = []
    let dangChay = 0, chongNhau = false
    const traLoi = (sql: string): any[] => {
        if (/to_regclass/.test(sql)) return [{ co: true }]
        if (/"EInvoice"/.test(sql)) return [{ n: 12 }]
        if (/YYYY-MM-DD/.test(sql)) return ngayLienTuc('2026-01-01', '2026-12-31').map(d => ({ ngay: d.ngay, so_phieu: d.soPhieu, doanh_thu: d.doanhThu }))
        if (/EXTRACT\(HOUR/.test(sql)) return gioDeu().map(g => ({ gio: g.gio, so_phieu: g.soPhieu, khong_gio: 0 }))
        if (/tien_to/.test(sql)) return [{ tien_to: '', kenh: 'direct', nguoi_tao: null, so_phieu: 730, doanh_thu: 365e6 }]
        if (/"TransactionItem"/.test(sql)) return [{ ten: 'Hàng A', don_vi: 'Cái', doanh_thu: 1e6, so_luong: 3, so_phieu: 2, so_mat_hang: 77 }]
        if (/"Customer"/.test(sql)) return [{ ten: 'Khách A', so_phieu: 4, doanh_thu: 4e6, so_khach: 9, khach_moi: 2 }]
        return []
    }
    const prisma = {
        $queryRawUnsafe: async (sql: string, ...ts: any[]) => {
            if (dangChay > 0) chongNhau = true
            dangChay++
            cau.push({ sql, ts })
            await new Promise(r => setTimeout(r, 1))
            dangChay--
            return traLoi(sql)
        },
    }
    const k = await tinhTongKetNam(prisma, { nam: 2026, branchId: null, now: HET_2026 })
    ok('7a. chạy từng câu một, không chồng nhau', !chongNhau)
    ok('7b. chỉ ĐỌC: câu nào cũng là SELECT', cau.every(c => /^\s*SELECT\b/.test(c.sql)) && !cau.some(c => /\b(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP)\b/i.test(c.sql)))
    const cauPhieu = cau.filter(c => /"Transaction" t/.test(c.sql))
    ok('7c. mọi câu đọc phiếu đều bỏ phiếu huỷ / trả', cauPhieu.length === 5 && cauPhieu.every(c => /t\.status NOT IN \('voided', 'returned'\)/.test(c.sql)), cauPhieu.length)
    ok('7d. không câu nào chỉ lấy «completed» (sẽ rơi mất phiếu ghi nợ)', !cau.some(c => /'completed'/.test(c.sql)))
    ok('7e. cắt theo ngày chứng từ', cauPhieu.every(c => /"transactionDate" >= \$1/.test(c.sql)))
    ok('7f. mọi câu đọc phiếu đều lọc chi nhánh', cauPhieu.every(c => /\$3::text IS NULL OR COALESCE\(t\."branchId"/.test(c.sql)))
    ok('7g. quãng đọc: 01/01 → hết 31/12 giờ VN; riêng câu theo ngày lấy thêm năm trước',
        cau[0].ts[0].toISOString() === vn('2025-01-01 00:00').toISOString() && cau.slice(1).filter(c => c.ts[0] instanceof Date).every(c => c.ts[0].toISOString() === vn('2026-01-01 00:00').toISOString())
        && cau.filter(c => c.ts[1] instanceof Date).every(c => c.ts[1].getTime() === vn('2027-01-01 00:00').getTime() - 1))
    ok('7h. số đọc về vào đúng chỗ', k.soMatHang === 77 && k.hoaDon === 12 && k.khach?.soKhach === 9 && k.banChay[0]?.ten === 'Hàng A', [k.soMatHang, k.hoaDon, k.khach])

    cau.length = 0
    const cn = await tinhTongKetNam(prisma, { nam: 2026, branchId: 'cn-phu', now: HET_2026 })
    ok('7i. xem một chi nhánh: truyền đúng id, không đếm hoá đơn của cả cửa hàng', cau.every(c => c.ts[2] === 'cn-phu') && cn.hoaDon === null, cau.map(c => c.ts[2]))

    const hongGiua = { $queryRawUnsafe: async (sql: string) => { if (/"TransactionItem"/.test(sql)) throw new Error('mất kết nối'); return traLoi(sql) } }
    ok('7j. một câu đọc hỏng ⇒ ném, không trả bản thiếu', await tinhTongKetNam(hongGiua, { nam: 2026, now: HET_2026 }).then(() => false, () => true))

    const an = anTenKhach(k)
    ok('7k. người không xem được khách: giữ số khách, không có tên nào', an.khach?.soKhach === 9 && an.khach.top.length === 0 && !JSON.stringify(an).includes('Khách A'))
    ok('7l. ẩn tên không sửa bản gốc trong bộ đệm', k.khach?.top.length === 1)
}

ca7().then(() => {
    console.log(`\ncheck:tong-ket-nam — ${dat} đạt, ${hong} hỏng`)
    process.exit(hong ? 1 : 0)
}, e => { console.error('✗ bộ kiểm văng:', e); process.exit(1) })
