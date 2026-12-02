// ─────────────────────────────────────────────────────────────────────────────
//  SOÁT BỘ TÍNH LƯƠNG CHUNG (lib/tinhLuong) — 02/12/2026
//  Biểu thuế TNCN theo NĂM kỳ tính thuế (≤ 2025: 7 bậc; từ 2026: 5 bậc Luật 109/2025/QH15), trần đóng BH theo
//  THÁNG của kỳ lương (20 × lương cơ sở cho BHXH/BHYT, 20 × lương tối thiểu vùng cho BHTN), một dòng lương, bảng
//  bậc cho quyết toán năm — và soát mã nguồn: không còn bản chép tay biểu thuế nào khác trong src/.
//  Số liệu tổng hợp, không phải người thật.  Chạy: npm run check:tinh-luong
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs'
import path from 'path'
import {
    bieuThueThang, bieuThueNam, thueTncnThang, thueTncnNam, tranDongBaoHiem, tinhDongLuong, thongTinBieuThue,
    docVung, laKyLuong, kyLuongCua, NAM_BIEU_5_BAC,
} from '../src/lib/tinhLuong'
import { phanBacQuyetToan, calculatePitProgressive, aggregatePitByEmployee } from '../src/lib/quyetToanTncn'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ' — thực tế: ' + JSON.stringify(thucTe) : ''}`) }
}
const nem = (fn: () => unknown) => { try { fn(); return false } catch { return true } }
const TR = 1_000_000
const GOC = path.resolve(__dirname, '..')

function quetThuMuc(thuMuc: string, loc: RegExp, bo: (p: string) => boolean): string[] {
    const ra: string[] = []
    for (const ten of fs.readdirSync(thuMuc)) {
        const p = path.join(thuMuc, ten)
        if (bo(p)) continue
        const st = fs.statSync(p)
        if (st.isDirectory()) ra.push(...quetThuMuc(p, loc, bo))
        else if (loc.test(ten)) ra.push(p)
    }
    return ra
}

function main() {
    console.log('\n▸ 1. Biểu thuế TNCN THÁNG theo năm kỳ tính thuế')
    {
        const t26 = [10, 30, 60, 100, 120].map((tr) => thueTncnThang(tr * TR, 2026))
        ok('1a. 2026 (5 bậc — Điều 9 Luật 109/2025/QH15): 10tr ⇒ 0,5tr · 30tr ⇒ 2,5tr · 60tr ⇒ 8,5tr · 100tr ⇒ 20,5tr · 120tr ⇒ 27,5tr',
            JSON.stringify(t26) === JSON.stringify([500_000, 2_500_000, 8_500_000, 20_500_000, 27_500_000]), t26)
        const t25 = [5, 10, 18, 32, 52, 80, 100].map((tr) => thueTncnThang(tr * TR, 2025))
        ok('1b. 2025 (7 bậc cũ): 5tr ⇒ 0,25tr · 10tr ⇒ 0,75tr · 18tr ⇒ 1,95tr · 32tr ⇒ 4,75tr · 52tr ⇒ 9,75tr · 80tr ⇒ 18,15tr · 100tr ⇒ 25,15tr',
            JSON.stringify(t25) === JSON.stringify([250_000, 750_000, 1_950_000, 4_750_000, 9_750_000, 18_150_000, 25_150_000]), t25)
        ok('1c. đổi biểu đúng từ kỳ 2026: 2020–2025 = 7 bậc; 2026, 2027 = 5 bậc',
            NAM_BIEU_5_BAC === 2026 && [2020, 2025].every((n) => bieuThueThang(n).bac.length === 7) && [2026, 2027].every((n) => bieuThueThang(n).bac.length === 5))
        ok('1d. cùng 39.093.000 tính thuế: 2025 ⇒ 6.523.250, 2026 ⇒ 4.318.600 (biểu mới nhẹ hơn ở bậc giữa)',
            thueTncnThang(39_093_000, 2025) === 6_523_250 && thueTncnThang(39_093_000, 2026) === 4_318_600, [thueTncnThang(39_093_000, 2025), thueTncnThang(39_093_000, 2026)])
        ok('1e. thu nhập tính thuế 0 / âm / không phải số ⇒ thuế 0 (không NaN)',
            thueTncnThang(0, 2026) === 0 && thueTncnThang(-5 * TR, 2026) === 0 && thueTncnThang(NaN, 2026) === 0)
        ok('1f. năm ngoài bảng giảm trừ (2019) ⇒ NÉM — không lặng lẽ áp biểu của năm khác', nem(() => bieuThueThang(2019)) && nem(() => thueTncnThang(10 * TR, 2019)))
    }

    console.log('\n▸ 2. Biểu NĂM (quyết toán) = biểu tháng × 12')
    {
        ok('2a. 2026: 120tr ⇒ 6tr (= 0,5tr × 12); 360tr ⇒ 30tr; 2025: 108tr ⇒ 7,8tr; 60tr ⇒ 3tr',
            thueTncnNam(120 * TR, 2026) === 6 * TR && thueTncnNam(360 * TR, 2026) === 30 * TR && thueTncnNam(108 * TR, 2025) === 7_800_000 && thueTncnNam(60 * TR, 2025) === 3 * TR,
            [thueTncnNam(120 * TR, 2026), thueTncnNam(360 * TR, 2026), thueTncnNam(108 * TR, 2025)])
        ok('2b. mốc bậc năm 2026: 120 / 360 / 720 / 1.200tr, bậc cuối không trần',
            JSON.stringify(bieuThueNam(2026).bac.map((b) => b.den)) === JSON.stringify([120 * TR, 360 * TR, 720 * TR, 1200 * TR, Infinity]))
        ok('2c. quyết toán (calculatePitProgressive) dùng ĐÚNG biểu năm: 108tr ⇒ 2025 7,8tr / 2026 5,4tr',
            calculatePitProgressive(108 * TR, 2025) === 7_800_000 && calculatePitProgressive(108 * TR, 2026) === 5_400_000)
        const pb = phanBacQuyetToan([{ taxableIncome: 150 * TR }, { taxableIncome: 50 * TR }], 2026)
        ok('2d. bảng bậc quyết toán 2026 (2 người 150tr + 50tr): bậc 1 = 170tr / 8,5tr, bậc 2 = 30tr / 3tr, còn lại 0; % theo biểu 5 bậc',
            pb.length === 5 && pb[0].taxableAmount === 170 * TR && pb[0].taxAmount === 8_500_000 && pb[1].taxableAmount === 30 * TR && pb[1].taxAmount === 3 * TR
            && pb.slice(2).every((b) => b.taxableAmount === 0 && b.taxAmount === 0) && JSON.stringify(pb.map((b) => b.rate)) === JSON.stringify([5, 10, 20, 30, 35])
            && pb[4].to === null && pb[1].from === 120 * TR, pb)
        const tongBac = pb.reduce((s, b) => s + b.taxAmount, 0)
        ok('2e. tổng thuế các bậc = tổng thuế từng người (9tr + 2,5tr)', tongBac === thueTncnNam(150 * TR, 2026) + thueTncnNam(50 * TR, 2026) && tongBac === 11_500_000, tongBac)
        ok('2f. bảng bậc quyết toán 2025: 7 bậc 5…35%', JSON.stringify(phanBacQuyetToan([], 2025).map((b) => b.rate)) === JSON.stringify([5, 10, 15, 20, 25, 30, 35]))
        // 12 tháng × 40tr, không BH, không NPT ⇒ 2026: 480tr − 186tr = 294tr ⇒ 6tr + 174tr × 10% = 23,4tr
        const ds = Array.from({ length: 12 }, (_, i) => ({ employeeId: 'q1', employeeName: 'Quý', year: 2026, month: i + 1, grossSalary: 40 * TR, actualGross: 40 * TR, dependents: 0, pit: 0 }))
        const [q] = aggregatePitByEmployee(ds, 2026)
        ok('2g. quyết toán năm 2026 một người 40tr/tháng: tính thuế 294tr ⇒ 23.400.000 (biểu 7 bậc cũ ra 39.000.000)',
            q?.taxableIncome === 294 * TR && q.taxAmount === 23_400_000 && thueTncnNam(294 * TR, 2025) === 39 * TR, { q, cu: thueTncnNam(294 * TR, 2025) })
    }

    console.log('\n▸ 3. Trần đóng BH theo THÁNG của kỳ lương')
    {
        const t = (ky: string, v: 1 | 2 | 3 | 4 = 1) => tranDongBaoHiem(ky, v)
        ok('3a. T6/2026 vùng I: BHXH/BHYT 46,8tr (20 × 2,34tr) · BHTN 106,2tr (20 × 5,31tr — NĐ 293/2025 từ 01/01/2026)',
            t('2026-06').tranBhxhBhyt === 46_800_000 && t('2026-06').tranBhtn === 106_200_000, t('2026-06'))
        ok('3b. T7/2026: lương cơ sở 2,53tr ⇒ trần BHXH/BHYT 50,6tr', t('2026-07').tranBhxhBhyt === 50_600_000 && t('2026-12').tranBhxhBhyt === 50_600_000, t('2026-07'))
        ok('3c. T12/2025: BHTN vùng I 99,2tr (20 × 4,96tr), vùng IV 69tr (20 × 3,45tr)', t('2025-12').tranBhtn === 99_200_000 && t('2025-12', 4).tranBhtn === 69_000_000)
        ok('3d. đổi mức đúng THÁNG hiệu lực: T6/2024 BHXH 36tr · BHTN I 93,6tr ⇒ T7/2024 46,8tr · 99,2tr',
            t('2024-06').tranBhxhBhyt === 36 * TR && t('2024-06').tranBhtn === 93_600_000 && t('2024-07').tranBhxhBhyt === 46_800_000 && t('2024-07').tranBhtn === 99_200_000)
        ok('3e. kỳ trước bảng (T12/2019) ⇒ NÉM, không đoán trần', nem(() => t('2019-12')))
        ok('3f. kỳ / vùng sai ⇒ NÉM; vùng trống ⇒ null (bên gọi lấy mặc định I)',
            nem(() => t('2026-13')) && nem(() => t('2026-6')) && nem(() => docVung(5)) && nem(() => docVung('II')) && docVung('') === null && docVung(undefined) === null && docVung('3') === 3
            && laKyLuong('2026-01') && !laKyLuong('2026-00') && kyLuongCua(2026, 3) === '2026-03')
    }

    console.log('\n▸ 4. Một dòng lương (tinhDongLuong)')
    {
        const a = tinhDongLuong({ luongCoBan: 120 * TR, namKyTinhThue: 2026, kyLuong: '2026-06', vung: 4 })
        ok('4a. 120tr, T6/2026, vùng IV: BHXH/BHYT trên trần 46,8tr (3.744.000 / 702.000), BHTN trên trần 74tr (740.000); DN 8.190.000 / 1.404.000 / 740.000',
            a.bhxhNld === 3_744_000 && a.bhytNld === 702_000 && a.bhtnNld === 740_000 && a.bhxhDn === 8_190_000 && a.bhytDn === 1_404_000 && a.bhtnDn === 740_000
            && a.chamTranBhxh && a.chamTranBhtn && a.nenBhxhBhyt === 46_800_000 && a.nenBhtn === 74 * TR, a)
        const b = tinhDongLuong({ luongCoBan: 26 * TR, ngayCong: 13, ngayChuan: 26, namKyTinhThue: 2026, kyLuong: '2026-03' })
        ok('4b. nghỉ nửa tháng: lương theo công 13tr nhưng BH trên lương HỢP ĐỒNG 26tr (2.730.000); dưới giảm trừ ⇒ thuế 0; thực lĩnh 10.270.000',
            b.luongTheoCong === 13 * TR && b.bhNld === 2_730_000 && b.thue === 0 && b.thucLinh === 10_270_000 && !b.chamTranBhxh, b)
        const c = tinhDongLuong({ luongCoBan: 10 * TR, phuCap: 5 * TR, namKyTinhThue: 2026, kyLuong: '2026-01' })
        ok('4c. mặc định 26/26 đủ công; phụ cấp CHỊU thuế nhưng KHÔNG vào nền BH (BH 1.050.000 trên 10tr)',
            c.ngayChuan === 26 && c.ngayCong === 26 && c.luongTheoCong === 10 * TR && c.tongThuNhap === 15 * TR && c.bhNld === 1_050_000, c)
        const d = tinhDongLuong({ luongCoBan: 20 * TR, nguoiPhuThuoc: 1, namKyTinhThue: 2025, kyLuong: '2025-06' })
        ok('4d. 2025, 1 NPT: giảm trừ 11tr + 4,4tr; tính thuế 2,5tr ⇒ 125.000', d.giamTruBanThan === 11 * TR && d.giamTruPhuThuoc === 4_400_000 && d.thuNhapTinhThue === 2_500_000 && d.thue === 125_000, d)
        let batBienDung = true
        const lech: any[] = []
        for (const luong of [0, 4_999_999, 17 * TR, 47 * TR, 61_234_567, 150 * TR]) {
            for (const [nam, ky] of [[2025, '2025-12'], [2026, '2026-08']] as const) {
                for (const npt of [0, 2]) {
                    const r = tinhDongLuong({ luongCoBan: luong, ngayCong: 23, ngayChuan: 26, phuCap: 777_777, nguoiPhuThuoc: npt, namKyTinhThue: nam, kyLuong: ky, vung: 2 })
                    const dung = Number.isInteger(r.thucLinh) && r.thucLinh === r.tongThuNhap - r.bhNld - r.thue && r.chiPhiDoanhNghiep === r.tongThuNhap + r.bhDn
                        && r.bhNld === r.bhxhNld + r.bhytNld + r.bhtnNld && r.thue === thueTncnThang(r.thuNhapTinhThue, nam) && r.thue >= 0
                    if (!dung) { batBienDung = false; lech.push({ luong, nam, npt, r }) }
                }
            }
        }
        ok('4e. bất biến trên 24 tổ hợp: thực lĩnh = tổng thu nhập − BH người LĐ − thuế (số nguyên); chi phí DN = thu nhập + BH DN', batBienDung, lech.slice(0, 2))
        const e = tinhDongLuong({ luongCoBan: -5 * TR, namKyTinhThue: 2026, kyLuong: '2026-02' })
        ok('4f. lương âm (gõ nhầm) ⇒ coi 0, không ra BH / thuế âm', e.luongHopDong === 0 && e.bhNld === 0 && e.thue === 0 && e.thucLinh === 0, e)
    }

    console.log('\n▸ 5. Thông tin cho màn hình (thongTinBieuThue — GET /api/payroll/bieu-thue)')
    {
        const t = thongTinBieuThue(2026, '2026-07', 2)
        ok('5a. 2026: 5 bậc tháng (bậc cuối không trần), bậc năm đầu 120tr, giảm trừ 15,5tr / 6,2tr, trần BHTN vùng II T7/2026 = 94,6tr',
            t.soBac === 5 && t.bacThang[4].den === null && t.bacThang[1].tu === 10 * TR && t.bacNam[0].den === 120 * TR
            && t.giamTru.banThanThang === 15_500_000 && t.giamTru.nguoiPhuThuocThang === 6_200_000 && t.tran?.tranBhtn === 94_600_000 && t.tran?.tranBhxhBhyt === 50_600_000, t)
        const c = thongTinBieuThue(2025)
        ok('5b. 2025 không kèm kỳ: 7 bậc, giảm trừ 11tr / 4,4tr, không có trần', c.soBac === 7 && c.giamTru.banThanThang === 11 * TR && c.tran === null, c)
    }

    console.log('\n▸ 6. Một biểu thuế cho cả hệ — soát mã nguồn')
    {
        const tep = quetThuMuc(path.join(GOC, 'src'), /\.ts$/, (p) => /[\\/]generated([\\/]|$)/.test(p))
        const bieuChepTay = tep.filter((p) => !/[\\/]lib[\\/]tinhLuong\.ts$/.test(p)).filter((p) => {
            const s = fs.readFileSync(p, 'utf8')
            return /\b0\.35\b|\b52_?000_?000\b|\b80_?000_?000\b|rate:\s*35\b|PIT_BRACKETS|computePIT\(/.test(s)
        }).map((p) => path.relative(GOC, p))
        ok(`6a. ngoài lib/tinhLuong không file nào trong src/ chép biểu thuế (35%, mốc 52/80tr, PIT_BRACKETS, computePIT) — quét ${tep.length} file`,
            tep.length > 100 && bieuChepTay.length === 0, bieuChepTay)
        const luong = fs.readFileSync(path.join(GOC, 'src/routes/payroll.ts'), 'utf8')
        ok('6b. routes/payroll: computeEntry gọi tinhDongLuong (không tự nhân 8% / 1,5% / 1%), POST / trả 410',
            /tinhDongLuong\(\{/.test(luong) && !/\*\s*0\.08\b|\*\s*0\.015\b|BHXH_EMP|BHXH_ER/.test(luong) && /status\(410\)/.test(luong))
        const qt = fs.readFileSync(path.join(GOC, 'src/lib/quyetToanTncn.ts'), 'utf8')
        ok('6c. lib/quyetToanTncn: thuế năm từ thueTncnNam(…, nam), không còn PIT_BRACKETS_ANNUAL',
            /thueTncnNam\(taxableIncome, nam\)/.test(qt) && !/PIT_BRACKETS_ANNUAL/.test(qt))
        const thue = fs.readFileSync(path.join(GOC, 'src/routes/tax.ts'), 'utf8')
        ok('6d. tax.ts «Tự sinh bút toán»: bỏ dòng chép từ kỳ lương ("ky-luong:"), Nợ 622 = lương GỘP (không totalCost)',
            /startsWith\('ky-luong:'\)\) continue/.test(thue) && /const luongGop = Math\.round\(Number\(pr\.actualGross\) \|\| Number\(pr\.grossSalary\)/.test(thue) && !/amount: pr\.totalCost/.test(thue))
    }

    console.log(`\n${hong ? '❌' : '✅'} ${dat} đạt, ${hong} hỏng`)
    process.exit(hong ? 1 : 0)
}

main()
