/**
 * check:cuasoky — kỳ xem của trang Tổng Quan (lib/kyTongQuan.ts), hàm THUẦN nên không cần prisma giả.
 *
 * Canh ba điều:
 *  1. So CÙNG KỲ: kỳ đang chạy so với đúng độ dài đã trôi của kỳ trước (bản cũ so 4 ngày đầu tháng với CẢ
 *     tháng trước ⇒ tụt ~85%, đỏ oan); «Tháng trước» so tháng đủ với tháng đủ.
 *  2. Mốc theo GIỜ VIỆT NAM bất kể múi giờ của tiến trình (00:30 sáng VN vẫn là «hôm nay» của VN).
 *  3. Ô biểu đồ: đủ ô của kỳ, kỳ đang chạy dừng ở ô hiện tại; cắt kỳ theo ngày chứng từ.
 *
 * Chạy: npx tsx scripts/check-cua-so-ky.ts
 */
import { cuaSoKy, cacODiem, phanTramDoi, sqlNgayChungTu, NGAY_CHUNG_TU, sqlKhoaDiem, laKyHopLe, type DashboardPeriod } from '../src/lib/kyTongQuan'

let dat = 0, hong = 0
function ok(ten: string, dieuKien: boolean, chiTiet?: unknown) {
    if (dieuKien) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.error(`  ✗ ${ten}${chiTiet !== undefined ? ` — ${JSON.stringify(chiTiet)}` : ''}`) }
}
/** Mốc giờ VN viết tay: '2026-12-04 10:15' ⇒ Date */
const vn = (s: string) => new Date(`${s.replace(' ', 'T')}${s.length <= 10 ? 'T00:00' : ''}:00+07:00`)
const iso = (d: Date) => d.toISOString()
const bang = (a: Date, s: string) => iso(a) === iso(vn(s))
const cuoiNgay = (s: string) => new Date(vn(s).getTime() + 86_400_000 - 1)

console.log('=== check:cuasoky — kỳ xem trang Tổng Quan ===')

console.log('\n1. Hôm nay — so cùng giờ hôm qua')
{
    const k = cuaSoKy('today', vn('2026-12-04 10:15'))
    ok('1a. từ 00:00 hôm nay (giờ VN)', bang(k.tu, '2026-12-04 00:00'), iso(k.tu))
    ok('1b. tới hết hôm nay', iso(k.den) === iso(cuoiNgay('2026-12-04')), iso(k.den))
    ok('1c. so với 00:00 → 10:15 hôm qua', bang(k.tuTruoc, '2026-12-03 00:00') && bang(k.denTruoc, '2026-12-03 10:15'), [iso(k.tuTruoc), iso(k.denTruoc)])
    ok('1d. nhãn «cùng giờ hôm qua», đang chạy', k.nhanSoSanh === 'cùng giờ hôm qua' && k.dangChay)
    const nuaDem = cuaSoKy('today', vn('2026-12-04 00:30'))
    ok('1e. 00:30 sáng VN (= 17:30 UTC hôm trước) vẫn là ngày 04/12 của VN', bang(nuaDem.tu, '2026-12-04 00:00'), iso(nuaDem.tu))
}

console.log('\n2. Tháng này — so CÙNG KỲ tháng trước (không phải cả tháng trước)')
{
    const k = cuaSoKy('thisMonth', vn('2026-12-04 10:15'))
    ok('2a. 01/12 → hết 31/12', bang(k.tu, '2026-12-01 00:00') && iso(k.den) === iso(cuoiNgay('2026-12-31')))
    ok('2b. so 01/11 00:00 → 04/11 10:15', bang(k.tuTruoc, '2026-11-01 00:00') && bang(k.denTruoc, '2026-11-04 10:15'), [iso(k.tuTruoc), iso(k.denTruoc)])
    ok('2c. nhãn «cùng kỳ tháng 11»', k.nhanSoSanh === 'cùng kỳ tháng 11', k.nhanSoSanh)
    const cuoiThang3 = cuaSoKy('thisMonth', vn('2026-03-31 20:00'))
    ok('2d. 31/03 so tới 28/02 (tháng 2 không có ngày 31) và vẫn trước 01/03', bang(cuoiThang3.denTruoc, '2026-02-28 20:00') && cuoiThang3.denTruoc < cuoiThang3.tu, iso(cuoiThang3.denTruoc))
    const thang1 = cuaSoKy('thisMonth', vn('2026-01-15 09:00'))
    ok('2e. tháng 1 so với tháng 12 năm trước', bang(thang1.tuTruoc, '2025-12-01 00:00') && bang(thang1.denTruoc, '2025-12-15 09:00') && thang1.nhanSoSanh === 'cùng kỳ tháng 12', [iso(thang1.tuTruoc), thang1.nhanSoSanh])
}

console.log('\n3. Tháng trước — tháng đủ so với tháng đủ')
{
    const k = cuaSoKy('lastMonth', vn('2026-01-10 08:00'))
    ok('3a. 01/12/2025 → hết 31/12/2025', bang(k.tu, '2025-12-01 00:00') && iso(k.den) === iso(cuoiNgay('2025-12-31')), [iso(k.tu), iso(k.den)])
    ok('3b. so 01/11 → hết 30/11', bang(k.tuTruoc, '2025-11-01 00:00') && iso(k.denTruoc) === iso(cuoiNgay('2025-11-30')))
    ok('3c. nhãn «tháng 11», kỳ đã xong', k.nhanSoSanh === 'tháng 11' && !k.dangChay, k.nhanSoSanh)
}

console.log('\n4. 7 ngày và Năm nay')
{
    const k = cuaSoKy('7days', vn('2026-12-04 10:15'))
    ok('4a. 7 ngày = 28/11 → hết 04/12', bang(k.tu, '2026-11-28 00:00') && iso(k.den) === iso(cuoiNgay('2026-12-04')))
    ok('4b. so 21/11 00:00 → 27/11 10:15 (cùng độ dài)', bang(k.tuTruoc, '2026-11-21 00:00') && bang(k.denTruoc, '2026-11-27 10:15'), [iso(k.tuTruoc), iso(k.denTruoc)])
    const nam = cuaSoKy('thisYear', vn('2026-12-04 10:15'))
    ok('4c. năm nay 01/01 → hết 31/12, so 01/01/2025 → 04/12/2025 10:15', bang(nam.tu, '2026-01-01 00:00') && iso(nam.den) === iso(cuoiNgay('2026-12-31'))
        && bang(nam.tuTruoc, '2025-01-01 00:00') && bang(nam.denTruoc, '2025-12-04 10:15'), [iso(nam.tuTruoc), iso(nam.denTruoc)])
    ok('4d. nhãn «cùng kỳ năm 2025»', nam.nhanSoSanh === 'cùng kỳ năm 2025', nam.nhanSoSanh)
    const nhuan = cuaSoKy('thisYear', vn('2028-02-29 09:00'))
    ok('4e. 29/02 năm nhuận so tới 28/02 năm trước', bang(nhuan.denTruoc, '2027-02-28 09:00'), iso(nhuan.denTruoc))
}

console.log('\n5. Không phụ thuộc múi giờ của tiến trình')
{
    const cacKy: DashboardPeriod[] = ['today', '7days', 'thisMonth', 'lastMonth', 'thisYear']
    const moc = vn('2026-12-01 03:00')
    const chup = () => cacKy.map(p => { const k = cuaSoKy(p, moc); return [k.tu, k.den, k.tuTruoc, k.denTruoc].map(iso).join('|') + k.nhanSoSanh }).join('\n')
    const cu = process.env.TZ
    process.env.TZ = 'UTC'; const a = chup()
    process.env.TZ = 'America/New_York'; const b = chup()
    process.env.TZ = 'Asia/Ho_Chi_Minh'; const c = chup()
    if (cu === undefined) delete process.env.TZ; else process.env.TZ = cu
    ok('5a. TZ UTC / New York / Hồ Chí Minh ra cùng mọi mốc', a === b && b === c)
    ok('5b. 03:00 sáng 01/12 VN: «Tháng này» bắt đầu 01/12 (không phải 01/11 theo giờ UTC)', bang(cuaSoKy('thisMonth', moc).tu, '2026-12-01 00:00'))
    ok('5c. kỳ lạ ⇒ Tháng này', cuaSoKy('xyz' as DashboardPeriod, moc).key === 'thisMonth' && !laKyHopLe('xyz') && laKyHopLe('7days'))
}

console.log('\n6. Ô biểu đồ')
{
    const now = vn('2026-12-04 10:15')
    const gio = cacODiem(cuaSoKy('today', now), now)
    ok('6a. Hôm nay: 11 ô 0h → 10h, không vẽ giờ chưa tới', gio.length === 11 && gio[0].khoa === '00' && gio[10].khoa === '10' && gio[10].nhan === '10h', gio.map(x => x.khoa))
    const thang = cacODiem(cuaSoKy('thisMonth', now), now)
    ok('6b. Tháng này: 01/12 → 04/12', thang.map(x => x.khoa).join(',') === '2026-12-01,2026-12-02,2026-12-03,2026-12-04' && thang[0].nhan === '01/12', thang.map(x => x.khoa))
    const truoc = cacODiem(cuaSoKy('lastMonth', now), now)
    ok('6c. Tháng trước: đủ 30 ngày tháng 11', truoc.length === 30 && truoc[0].khoa === '2026-11-01' && truoc[29].khoa === '2026-11-30')
    const nam = cacODiem(cuaSoKy('thisYear', now), now)
    ok('6d. Năm nay: T1 → T12 (tháng hiện tại)', nam.length === 12 && nam[0].khoa === '2026-01' && nam[11].nhan === 'T12')
    const bay = cacODiem(cuaSoKy('7days', now), now)
    ok('6e. 7 ngày: 28/11 → 04/12', bay.length === 7 && bay[0].khoa === '2026-11-28' && bay[6].khoa === '2026-12-04')
    const sang = vn('2026-05-01 06:00')
    ok('6f. 06:00 ngày 01/05: Năm nay có 5 ô, Tháng này có 1 ô', cacODiem(cuaSoKy('thisYear', sang), sang).length === 5 && cacODiem(cuaSoKy('thisMonth', sang), sang).length === 1)
}

console.log('\n7. % thay đổi và mảnh SQL')
{
    ok('7a. 120 so 100 = +20%', phanTramDoi(120, 100) === 20)
    ok('7b. kỳ trước 0 ⇒ null (không in «+100%»)', phanTramDoi(5_000_000, 0) === null && phanTramDoi(1, -3) === null)
    ok('7c. 0 so 100 = −100%', phanTramDoi(0, 100) === -100)
    const s = sqlNgayChungTu('t', '$1', '$2')
    ok('7d. điều kiện ngày chứng từ: transactionDate HOẶC (transactionDate trống và createdAt)', s.includes('t."transactionDate" >= $1') && s.includes('t."transactionDate" IS NULL AND t."createdAt" >= $1'), s)
    ok('7e. biểu thức ngày chứng từ = COALESCE(transactionDate, createdAt)', NGAY_CHUNG_TU('t2') === 'COALESCE(t2."transactionDate", t2."createdAt")')
    ok('7f. khoá ô đổi sang giờ VN (+7)', ['gio', 'ngay', 'thang'].every(d => sqlKhoaDiem(d as any).includes("+ interval '7 hours'")))
}

console.log(`\n${hong ? '❌' : '✅'} ${dat}/${dat + hong} ca đạt`)
process.exit(hong ? 1 : 0)
