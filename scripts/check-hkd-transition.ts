/**
 * Kiểm chứng BỎ THUẾ KHOÁN 2026 — hộ kinh doanh phải nộp bao nhiêu.
 *
 * Chạy:  npx tsx scripts/check-hkd-transition.ts
 *
 * Module này nói với chủ hộ một câu rất nặng: "sang năm bạn nộp thêm X triệu".
 * Nói cao thì họ hoảng và tăng giá vô cớ; nói thấp thì tới lúc nộp mới ngã ngửa.
 * Nên bộ test soi kỹ ngưỡng, bậc TNCN, tỷ lệ ngành, và các ca PHẢI TỪ CHỐI KẾT LUẬN.
 *
 * Luật soát lại 03/12/2026 (lib/luatThueHKD): ngưỡng 1 tỷ từ 2026 (NĐ 141/2026), TNCN trên 3 tỷ
 * tính 17% trên thu nhập, môn bài bỏ từ 2026, đơn sàn KHÔNG được đếm hai lần.
 */

import { tinhChuyenDoiHKD, NGUONG_HDDT_MAY_TINH_TIEN } from '../src/lib/hkdTransition'
import {
    nguongChiuThueHKD, cachTinhTncnHKD, tncnTheoTyLeKy, gtgtTheoTyLeKy, thueKyHKD, laHoKinhDoanh,
    laChiPhiHieuLuc, conThuMonBai,
} from '../src/lib/luatThueHKD'

import { phieuTraGia, themHangTra } from './gia-hang-tra'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — thực tế: ${JSON.stringify(thucTe)}` : ''}`) }
}

const KY_NAM = { tu: new Date('2026-01-01T00:00:00+07:00'), den: new Date('2026-12-31T23:59:59+07:00') }
const KY_QUY = { tu: new Date('2026-01-01T00:00:00+07:00'), den: new Date('2026-03-31T23:59:59+07:00') }
const KY_2025 = { tu: new Date('2025-01-01T00:00:00+07:00'), den: new Date('2025-12-31T23:59:59+07:00') }

interface Gia {
    doanhThu: number
    /** Đơn sàn đã giao nhưng CHƯA có phiếu bán */
    donChuaPhieu?: number
    /** Phần doanh thu là phiếu đơn sàn (ONLINE-…) — đã nằm trong doanhThu */
    doanhThuSan?: number
    giaVon?: number
    chiPhi?: number
    dtThieuGiaVon?: number
    soNgayCoBan?: number
    /** Phí sàn ròng (đã trừ thuế sàn) của đơn đã quyết toán; số đơn sàn chưa có số phí */
    phiSan?: number
    /** Phần shop giảm giá cho khách trên đơn sàn đã quyết toán */
    giamGiaSan?: number
    donChuaCoPhi?: number
    /** Phiếu trả trong kỳ (phieuTraGia) */
    phieuTra?: any[]
    loi?: { tx?: boolean; san?: boolean; chiPhi?: boolean; phiSan?: boolean; tra?: boolean }
}

/** Câu SQL đã gọi — để soát kỳ cắt theo NGÀY BÁN (lib/soHoKinhDoanh.sqlNgayChungTuTrongKy). */
const NHAT_KY: { sql: string[]; thamSo: any[][] } = { sql: [], thamSo: [] }
/** Hai phiếu bán giả gánh doanh thu của ca: phiếu quầy và phiếu đơn sàn, bán ngày 05/01 của năm. */
const phieuBan = (g: Gia, nam: number) => [
    { id: 'quay', receiptNumber: 'HD1', total: g.doanhThu - (g.doanhThuSan ?? 0), status: 'completed', createdAt: new Date(`${nam}-01-05T03:00:00Z`) },
    { id: 'san', receiptNumber: 'ONLINE-SPE-1', total: g.doanhThuSan ?? 0, status: 'completed', createdAt: new Date(`${nam}-01-05T03:00:00Z`) },
]

function fake(g: Gia) {
    const kho = khoCu(g)
    const p = themHangTra(kho, { phieuBan: [2025, 2026].flatMap(n => phieuBan(g, n).map(t => ({ ...t, id: `${t.id}-${n}` }))), phieuTra: g.phieuTra, hang: [{ id: 'sp1', costPrice: 1 }], hong: g.loi?.tra, hongBan: g.loi?.tx }) as any
    return { ...p, $queryRawUnsafe: (sql: string, ...ts: any[]) => { NHAT_KY.sql.push(sql); NHAT_KY.thamSo.push(ts); return p.$queryRawUnsafe(sql, ...ts) } }
}

function khoCu(g: Gia) {
    return {
        $queryRawUnsafe: async (sql: string) => {
            if (sql.includes('to_regclass')) return [{ co: true }]
            /* Phí sàn (lib/soHoKinhDoanh.phiSanKy) — đứng TRƯỚC nhánh "OnlineOrder" vì câu này cũng JOIN bảng đó. */
            if (sql.includes('"platformFee"')) {
                if (g.loi?.phiSan) throw new Error('canceling statement due to statement timeout')
                if (!sql.includes("NOT LIKE 'ONLINE-MII-%'") || !sql.includes('"netRevenue" <> 0')) {
                    throw new Error('phí sàn phải bỏ đơn MII và CHỈ lấy đơn đã quyết toán')
                }
                return [{ so: 10, thieu: g.donChuaCoPhi ?? 0, gop: (g.phiSan ?? 0) * 1.1, giam: g.giamGiaSan ?? 0, rong: g.phiSan ?? 0 }]
            }
            if (sql.includes('COUNT(DISTINCT')) return [{ n: g.soNgayCoBan ?? 400 }]
            if (sql.includes('"OnlineOrder"')) {
                if (g.loi?.san) throw new Error('The table `OnlineOrder` does not exist')
                return [{ dt: g.donChuaPhieu ?? 0, n: g.donChuaPhieu ? 3 : 0 }]
            }
            if (sql.includes('"TransactionItem"')) {
                if (g.loi?.chiPhi) throw new Error('canceling statement due to statement timeout')
                return [{ gv: g.giaVon ?? 0, thieu: g.dtThieuGiaVon ?? 0 }]
            }
            throw new Error('câu SQL lạ trong bộ kiểm: ' + sql.slice(0, 80))
        },
        expense: {
            aggregate: async (args: any) => {
                /* Chi phí PHẢI lọc phiếu hiệu lực — không có điều kiện là đọc cả phiếu trả nợ NCC. */
                if (args?.where?.status !== 'active' || args?.where?.NOT?.category !== 'supplier_payment') {
                    throw new Error('đọc chi phí thiếu điều kiện hiệu lực')
                }
                return { _sum: { amount: g.chiPhi ?? 0 } }
            },
        },
    }
}

const TR = 1_000_000
const TY = 1_000_000_000

function luatThuan() {
    console.log('\n▶ lib/luatThueHKD — hàm thuần\n')
    ok('ngưỡng 2025 = 100tr, 2026 = 1 tỷ, 2030 = 1 tỷ',
        nguongChiuThueHKD(2025) === 100 * TR && nguongChiuThueHKD(2026) === TY && nguongChiuThueHKD(2030) === TY)
    ok("'individual' và 'household' là HKD; 'company', rỗng thì không",
        laHoKinhDoanh('individual') && laHoKinhDoanh(' Household ') && !laHoKinhDoanh('company') && !laHoKinhDoanh(null))
    ok('môn bài còn tới 2025, hết từ 2026', conThuMonBai(2025) && !conThuMonBai(2026))
    ok('bậc: 1 tỷ không chịu; 2 tỷ tỷ lệ (trừ 1 tỷ, được chọn 15%); 4 tỷ 17%; 60 tỷ 20%',
        cachTinhTncnHKD(TY, 2026).bac === 'khong-chiu'
        && cachTinhTncnHKD(2 * TY, 2026).bac === 'ty-le-doanh-thu' && cachTinhTncnHKD(2 * TY, 2026).mienTru === TY && cachTinhTncnHKD(2 * TY, 2026).duocChon15
        && cachTinhTncnHKD(4 * TY, 2026).thueSuatThuNhap === 0.17 && cachTinhTncnHKD(60 * TY, 2026).thueSuatThuNhap === 0.2)
    ok('2025: 4 tỷ vẫn là tỷ lệ trên toàn bộ doanh thu (chưa có bậc thu nhập)', cachTinhTncnHKD(4 * TY, 2025).bac === 'ty-le-doanh-thu' && cachTinhTncnHKD(4 * TY, 2025).mienTru === 0)

    /* Khai theo quý: Q1 600tr, Q2 600tr (luỹ kế 1,2 tỷ — vượt trong Q2), Q3 600tr. */
    ok('GTGT Q1 (luỹ kế 600tr) = 0', gtgtTheoTyLeKy(0, 600 * TR, 0.01, 2026) === 0)
    ok('GTGT Q2 vượt ngưỡng ⇒ 1% × luỹ kế 1,2 tỷ = 12tr (gánh cả Q1)', Math.abs(gtgtTheoTyLeKy(600 * TR, 1.2 * TY, 0.01, 2026) - 12 * TR) < 1e-6)
    ok('GTGT Q3 ⇒ chỉ phần của kỳ 6tr', Math.abs(gtgtTheoTyLeKy(1.2 * TY, 1.8 * TY, 0.01, 2026) - 6 * TR) < 1e-6)
    ok('TNCN Q2 = 0,5% × (1,2 tỷ − 1 tỷ) = 1tr', Math.abs(tncnTheoTyLeKy(600 * TR, 1.2 * TY, 0.005, 2026) - 1 * TR) < 1e-6)
    ok('TNCN Q3 = 0,5% × 600tr = 3tr (ngưỡng chỉ trừ MỘT lần)', Math.abs(tncnTheoTyLeKy(1.2 * TY, 1.8 * TY, 0.005, 2026) - 3 * TR) < 1e-6)

    const q3 = thueKyHKD({ nam: 2026, luyKeDauKy: 1.2 * TY, doanhThuCaKy: 600 * TR })
    ok('thueKyHKD Q3 khớp hàm lẻ (GTGT 6tr, TNCN 3tr, tỷ lệ danh nghĩa 1 / 0,5)',
        Math.abs(q3.gtgt - 6 * TR) < 1e-6 && Math.abs(q3.tncn - 3 * TR) < 1e-6 && q3.tyLeGtgtPct === 1 && q3.tyLeTncnPct === 0.5, q3)
    const chon = thueKyHKD({ nam: 2026, luyKeDauKy: 1.2 * TY, doanhThuCaKy: 600 * TR, doanhThuKhai: 150 * TR })
    ok('chọn lẻ 1/4 doanh thu kỳ ⇒ 1/4 số thuế, ngưỡng vẫn xét trên CẢ kỳ', Math.abs(chon.gtgt - 1.5 * TR) < 1e-6 && Math.abs(chon.tncn - 0.75 * TR) < 1e-6, chon)
    const tn = thueKyHKD({ nam: 2026, luyKeDauKy: 3 * TY, doanhThuCaKy: 1 * TY, chiPhiKy: 800 * TR, tyLeTncnPct: 0.5 })
    ok('bậc thu nhập: 0,5 còn sót KHÔNG nhân lên thu nhập ⇒ 17% × 200tr = 34tr', Math.abs(tn.tncn - 34 * TR) < 1e-6 && tn.tyLeTncnPct === 17, tn)
    const duoiNguong = thueKyHKD({ nam: 2026, luyKeDauKy: 0, doanhThuCaKy: 900 * TR, tyLeGtgtPct: 1, tyLeTncnPct: 0.5 })
    ok('dưới ngưỡng: sửa tỷ lệ vẫn ra 0 (bản cũ nhân thẳng ⇒ 13,5tr)', duoiNguong.gtgt === 0 && duoiNguong.tncn === 0, duoiNguong)

    ok('chi phí hiệu lực: phiếu active thường — có', laChiPhiHieuLuc({ status: 'active', category: 'rent' }) && laChiPhiHieuLuc({ category: 'rent' }))
    ok('… trả nợ NCC, chờ duyệt, đã huỷ — không',
        !laChiPhiHieuLuc({ status: 'active', category: 'supplier_payment' }) && !laChiPhiHieuLuc({ status: 'pending', category: 'rent' }) && !laChiPhiHieuLuc({ status: 'cancelled' }))
}

async function main() {
    luatThuan()

    console.log('\n▶ Ngưỡng 1 tỷ từ 2026 (NĐ 141/2026)\n')

    const duoi = await tinhChuyenDoiHKD(fake({ doanhThu: 800 * TR }), KY_NAM, { nam: 2026 })
    ok('doanh thu 800tr → CHƯA chịu thuế', !duoi.chiuThue.vuotNguong)
    ok('… GTGT và TNCN đều bằng 0', duoi.phaiNop.gtgt === 0 && duoi.phaiNop.tncn === 0)
    ok('… vẫn nhắc theo dõi mốc vượt ngưỡng, nói rõ tính trên CẢ NĂM',
        duoi.viecPhaiLam.some(v => v.ma === 'theo-doi-nguong' && v.vaSao.includes('CẢ NĂM')))
    ok('… và nhắc thông báo doanh thu năm (01/TKN-CNKD) hạn 31/01 năm sau',
        duoi.viecPhaiLam.some(v => v.ma === 'thong-bao-doanh-thu' && /01\/TKN-CNKD/.test(v.canCu) && v.hanChot.includes('31/01/2027')))
    ok('… căn cứ ngưỡng dẫn NĐ 141/2026', /141\/2026/.test(duoi.chiuThue.canCu), duoi.chiuThue.canCu)

    const dungMoc = await tinhChuyenDoiHKD(fake({ doanhThu: 1 * TY }), KY_NAM, { nam: 2026 })
    ok('đúng 1 tỷ → KHÔNG phải nộp ("từ 1 tỷ trở xuống")', !dungMoc.chiuThue.vuotNguong && dungMoc.phaiNop.tongNam === 0, dungMoc.phaiNop)

    console.log('\n▶ Bậc trên 1 tỷ tới 3 tỷ — TNCN trừ 1 tỷ rồi mới nhân tỷ lệ\n')

    const tren = await tinhChuyenDoiHKD(fake({ doanhThu: 1.5 * TY }), KY_NAM, { nam: 2026 })
    ok('1,5 tỷ → chịu thuế', tren.chiuThue.vuotNguong)
    ok('GTGT 1% trên TOÀN BỘ doanh thu = 15tr', tren.phaiNop.gtgt === 15 * TR, tren.phaiNop.gtgt)
    ok('TNCN 0,5% × (1,5 tỷ − 1 tỷ) = 2,5tr', tren.phaiNop.tncn === 2.5 * TR, tren.phaiNop.tncn)
    ok('không còn môn bài', tren.phaiNop.monBai === 0 && !tren.viecPhaiLam.some(v => v.ma === 'mon-bai'))
    ok('… và nói rõ vì sao (NQ 198/2025)', tren.ghiChu.some(g => /198\/2025/.test(g)))
    ok('tổng năm = 17,5tr', tren.phaiNop.tongNam === 17.5 * TR, tren.phaiNop.tongNam)
    ok('bậc này được chọn 15% trên thu nhập — có nhắc', tren.ghiChu.some(g => /15% trên thu nhập/.test(g)))
    ok('chưa phải quyết toán TNCN theo thu nhập', !tren.viecPhaiLam.some(v => v.ma === 'quyet-toan-tncn'))

    console.log('\n▶ Ngành quyết định số tiền — chênh hơn bốn lần\n')

    const dv = await tinhChuyenDoiHKD(fake({ doanhThu: 1.5 * TY }), KY_NAM, { nam: 2026, nganh: 'dich-vu' })
    ok('dịch vụ: GTGT 5% = 75tr', dv.phaiNop.gtgt === 75 * TR, dv.phaiNop.gtgt)
    ok('dịch vụ: TNCN 2% × 0,5 tỷ = 10tr', dv.phaiNop.tncn === 10 * TR, dv.phaiNop.tncn)
    ok('dịch vụ nộp nhiều hơn phân phối rõ rệt', dv.phaiNop.tongNam > tren.phaiNop.tongNam * 3, [tren.phaiNop.tongNam, dv.phaiNop.tongNam])
    ok('luôn nói ra đang tính theo ngành nào', dv.ghiChu.some(g => /Tỷ lệ thuế phụ thuộc NGÀNH/.test(g)))

    console.log('\n▶ Trên 3 tỷ — TNCN 17% trên THU NHẬP, không phải 0,5% doanh thu\n')

    const lon = await tinhChuyenDoiHKD(fake({ doanhThu: 4 * TY, giaVon: 3 * TY, chiPhi: 200 * TR }), KY_NAM, { nam: 2026 })
    ok('bậc thu nhập', lon.cachTinhTncn.bac === 'thu-nhap')
    ok('thu nhập = 4 tỷ − 3 tỷ − 200tr = 800tr', lon.cachTinhTncn.thuNhapQuyNam === 800 * TR, lon.cachTinhTncn)
    ok('TNCN 17% × 800tr = 136tr', lon.phaiNop.tncn === 136 * TR, lon.phaiNop.tncn)
    ok('… KHÔNG phải 0,5% × (4 tỷ − 1 tỷ) = 15tr', lon.phaiNop.tncn !== 15 * TR)
    ok('GTGT 1% × 4 tỷ = 40tr', lon.phaiNop.gtgt === 40 * TR, lon.phaiNop.gtgt)
    ok('có việc quyết toán TNCN năm, hạn 31/3', lon.viecPhaiLam.some(v => v.ma === 'quyet-toan-tncn' && /31\/3/.test(v.hanChot)))
    ok('có việc giữ chứng từ chi phí (Điều 6 NĐ 68/2026, chi ≥ 5 triệu không dùng tiền mặt)',
        lon.viecPhaiLam.some(v => v.ma === 'chung-tu-chi-phi' && /68\/2026/.test(v.canCu) && /5 triệu/.test(v.vaSao)))

    const coPhiSan = await tinhChuyenDoiHKD(fake({ doanhThu: 4 * TY, giaVon: 3 * TY, chiPhi: 200 * TR, phiSan: 500 * TR }), KY_NAM, { nam: 2026 })
    ok('phí sàn là chi phí: thu nhập = 4 tỷ − 3 tỷ − 200tr − 500tr = 300tr', coPhiSan.cachTinhTncn.thuNhapQuyNam === 300 * TR, coPhiSan.cachTinhTncn)
    ok('… TNCN 17% × 300tr = 51tr (bỏ quên phí sàn ⇒ 136tr)', coPhiSan.phaiNop.tncn === 51 * TR, coPhiSan.phaiNop.tncn)
    ok('… nói rõ chi phí đã gồm phí sàn + nhắc lấy hoá đơn phí sàn', coPhiSan.ghiChu.some(g => /phí sàn TMĐT/.test(g) && /hoá đơn phí sàn/.test(g)), coPhiSan.ghiChu)
    ok('… phải im về phí sàn khi không bán sàn', !lon.ghiChu.some(g => /phí sàn/.test(g)), lon.ghiChu)
    ok('… phải im về giảm giá khi shop không giảm giá trên sàn', !coPhiSan.ghiChu.some(g => /shop giảm giá/.test(g)), coPhiSan.ghiChu)
    const coGiam = await tinhChuyenDoiHKD(fake({ doanhThu: 4 * TY, giaVon: 3 * TY, chiPhi: 200 * TR, phiSan: 500 * TR, giamGiaSan: 100 * TR }), KY_NAM, { nam: 2026 })
    ok('shop giảm giá trên đơn sàn là chi phí: thu nhập 300tr − 100tr = 200tr, TNCN 34tr', coGiam.cachTinhTncn.thuNhapQuyNam === 200 * TR && coGiam.phaiNop.tncn === 34 * TR, coGiam.cachTinhTncn)
    ok('… GTGT không đổi (doanh thu giữ nguyên)', coGiam.phaiNop.gtgt === coPhiSan.phaiNop.gtgt, coGiam.phaiNop.gtgt)
    ok('… nói rõ chi phí đã gồm phần shop giảm giá + nhắc giữ báo cáo của sàn', coGiam.ghiChu.some(g => /shop giảm giá/.test(g) && /báo cáo quyết toán/.test(g)), coGiam.ghiChu)
    const chuaQt = await tinhChuyenDoiHKD(fake({ doanhThu: 4 * TY, giaVon: 3 * TY, phiSan: 100 * TR, donChuaCoPhi: 12 }), KY_NAM, { nam: 2026 })
    ok('đơn sàn chưa quyết toán: KHÔNG ước tính phí, nói ra TNCN có thể cao hơn', chuaQt.ghiChu.some(g => /12 đơn sàn chưa có số phí/.test(g)), chuaQt.ghiChu)
    const hongPhi = await tinhChuyenDoiHKD(fake({ doanhThu: 4 * TY, giaVon: 3 * TY, loi: { phiSan: true } }), KY_NAM, { nam: 2026 })
    ok('đọc hỏng phí sàn → TNCN để TRỐNG (không coi phí = 0)', hongPhi.phaiNop.tncn === null, hongPhi.phaiNop.tncn)

    const caoHon50 = await tinhChuyenDoiHKD(fake({ doanhThu: 60 * TY, giaVon: 50 * TY }), KY_NAM, { nam: 2026 })
    ok('trên 50 tỷ → 20% × 10 tỷ = 2 tỷ', caoHon50.phaiNop.tncn === 2 * TY, caoHon50.phaiNop.tncn)

    const hongChiPhi = await tinhChuyenDoiHKD(fake({ doanhThu: 4 * TY, loi: { chiPhi: true } }), KY_NAM, { nam: 2026 })
    ok('đọc hỏng chi phí → TNCN để TRỐNG, không coi chi phí = 0', hongChiPhi.phaiNop.tncn === null, hongChiPhi.phaiNop.tncn)
    ok('… ghi vào mục thiếu', hongChiPhi.thieu.some(t => /giá vốn\/chi phí/.test(t)), hongChiPhi.thieu)
    ok('… tổng năm chỉ gồm phần tính được (GTGT 40tr)', hongChiPhi.phaiNop.tongNam === 40 * TR, hongChiPhi.phaiNop.tongNam)

    const thieuGv = await tinhChuyenDoiHKD(fake({ doanhThu: 4 * TY, giaVon: 3 * TY, dtThieuGiaVon: 300 * TR }), KY_NAM, { nam: 2026 })
    ok('hàng chưa có giá vốn → nói ra TNCN có thể cao hơn thực', thieuGv.ghiChu.some(g => /CHƯA có giá vốn/.test(g)))
    ok('… phải im khi mọi hàng đều có giá vốn', !lon.ghiChu.some(g => /CHƯA có giá vốn/.test(g)))

    console.log('\n▶ Sàn đã khấu trừ, nộp thay\n')

    const coSanKt = await tinhChuyenDoiHKD(fake({ doanhThu: 4 * TY, doanhThuSan: 3 * TY, giaVon: 3 * TY, chiPhi: 200 * TR }), KY_NAM, { nam: 2026 })
    ok('sàn đã khấu trừ 1% GTGT = 30tr', coSanKt.sanKhauTru?.gtgt === 30 * TR, coSanKt.sanKhauTru)
    ok('… 0,5% TNCN = 15tr', coSanKt.sanKhauTru?.tncn === 15 * TR, coSanKt.sanKhauTru)
    ok('còn phải tự nộp = (40 − 30) + (136 − 15) = 131tr', coSanKt.sanKhauTru?.conPhaiTuNop === 131 * TR, coSanKt.sanKhauTru)
    ok('phải im khi không có đơn sàn', lon.sanKhauTru === null)

    console.log('\n▶ Đơn sàn KHÔNG được đếm hai lần\n')

    const khongDoi = await tinhChuyenDoiHKD(fake({ doanhThu: 2 * TY, doanhThuSan: 1.5 * TY }), KY_NAM, { nam: 2026 })
    ok('đơn sàn đã có phiếu bán → doanh thu giữ nguyên 2 tỷ', khongDoi.doanhThu.trongKy === 2 * TY, khongDoi.doanhThu.trongKy)
    ok('… và không có ghi chú cộng thêm', !khongDoi.ghiChu.some(g => /CHƯA có phiếu bán/.test(g)))
    const chuaPhieu = await tinhChuyenDoiHKD(fake({ doanhThu: 2 * TY, donChuaPhieu: 300 * TR }), KY_NAM, { nam: 2026 })
    ok('đơn sàn đã giao CHƯA có phiếu → cộng 300tr', chuaPhieu.doanhThu.trongKy === 2.3 * TY, chuaPhieu.doanhThu.trongKy)
    ok('… và nói rõ vì sao không được bỏ sót', chuaPhieu.ghiChu.some(g => /sàn có báo cáo riêng cho cơ quan thuế/.test(g)))

    console.log('\n▶ So với mức khoán — không nhập thì KHÔNG được lấy 0 làm mốc\n')

    ok('không nhập khoán → không so sánh', !tren.soVoiKhoan.coSoSanh)
    ok('… và nói rõ mức khoán nằm ở thông báo cơ quan thuế', /thông báo của cơ quan thuế/.test(tren.soVoiKhoan.nhanXet))
    ok('… không bịa ra con số chênh lệch', tren.soVoiKhoan.chenhMoiNam === null)

    const coKhoan = await tinhChuyenDoiHKD(fake({ doanhThu: 1.5 * TY }), KY_NAM, { nam: 2026, khoanMoiThang: 300_000 })
    /* Khoán 300k/tháng = 3,6tr/năm. Kê khai 17,5tr. Chênh = 13,9tr. */
    ok('tính đúng phần nộp thêm 13,9tr/năm', coKhoan.soVoiKhoan.chenhMoiNam === 13.9 * TR, coKhoan.soVoiKhoan.chenhMoiNam)
    ok('… và khuyên tính vào giá bán từ bây giờ', /tính vào giá bán/.test(coKhoan.soVoiKhoan.nhanXet))

    const khoanCao = await tinhChuyenDoiHKD(fake({ doanhThu: 1.2 * TY }), KY_NAM, { nam: 2026, khoanMoiThang: 2_000_000 })
    /* Kê khai: GTGT 12tr + TNCN 0,5% × 200tr = 1tr ⇒ 13tr; khoán 24tr ⇒ ít hơn 11tr. */
    ok('khoán đang cao hơn thực tế → báo nộp ÍT hơn 11tr',
        khoanCao.soVoiKhoan.chenhMoiNam === -11 * TR && /ÍT hơn/.test(khoanCao.soVoiKhoan.nhanXet), khoanCao.soVoiKhoan.chenhMoiNam)

    console.log('\n▶ Quy năm — phải nói rõ là đã quy\n')

    const quy = await tinhChuyenDoiHKD(fake({ doanhThu: 300 * TR }), KY_QUY, { nam: 2026 })
    ok('kỳ 3 tháng → có quy năm', quy.doanhThu.daQuyNam)
    ok('… quy ra khoảng 4 lần', quy.doanhThu.quyNam > 1.2 * TY && quy.doanhThu.quyNam < 1.23 * TY, quy.doanhThu.quyNam)
    ok('… và cảnh báo con số quy năm có thể lệch xa', quy.ghiChu.some(g => /lệch khá xa/.test(g)))
    ok('kỳ đủ năm thì KHÔNG quy', !(await tinhChuyenDoiHKD(fake({ doanhThu: 100 * TR }), KY_NAM, { nam: 2026 })).doanhThu.daQuyNam)

    console.log('\n▶ Hoá đơn điện tử từ máy tính tiền — mốc 1 tỷ\n')

    ok('doanh thu 1,5 tỷ → bắt buộc máy tính tiền', tren.hoaDon.batBuocMayTinhTien)
    ok('… dẫn đúng NĐ 70/2025', tren.viecPhaiLam.some(v => v.ma === 'hddt-may-tinh-tien' && /70\/2025/.test(v.canCu)))
    ok('doanh thu 800tr → chưa bắt buộc', !duoi.hoaDon.batBuocMayTinhTien)
    ok('mốc dùng đúng hằng số 1 tỷ', NGUONG_HDDT_MAY_TINH_TIEN === 1_000_000_000)

    console.log('\n▶ Năm 2025 — luật cũ vẫn giữ (ngưỡng 100tr, môn bài còn)\n')

    const cu = await tinhChuyenDoiHKD(fake({ doanhThu: 500 * TR }), KY_2025, { nam: 2025 })
    ok('2025: 500tr vượt ngưỡng 100tr', cu.chiuThue.vuotNguong && cu.chiuThue.nguong === 100 * TR)
    ok('2025: TNCN 0,5% trên TOÀN BỘ doanh thu = 2,5tr', cu.phaiNop.tncn === 2.5 * TR, cu.phaiNop.tncn)
    ok('2025: môn bài bậc 500tr = 500.000đ', cu.phaiNop.monBai === 500_000 && cu.viecPhaiLam.some(v => v.ma === 'mon-bai'), cu.phaiNop.monBai)
    ok('2025: tổng = 5tr + 2,5tr + 0,5tr = 8tr', cu.phaiNop.tongNam === 8 * TR, cu.phaiNop.tongNam)

    console.log('\n▶ Việc phải làm — luôn có sổ sách, luôn có căn cứ\n')

    ok('mọi trường hợp đều nhắc giữ sổ sách', [duoi, tren, dv, quy, lon].every(r => r.viecPhaiLam.some(v => v.ma === 'so-sach')))
    ok('mọi việc đều dẫn căn cứ pháp lý',
        [duoi, tren, lon].every(r => r.viecPhaiLam.every(v => v.canCu && v.canCu.length > 15)),
        lon.viecPhaiLam.filter(v => !v.canCu || v.canCu.length <= 15).map(v => v.ma))
    ok('mọi việc đều có hạn chót', [duoi, tren, lon].every(r => r.viecPhaiLam.every(v => !!v.hanChot)))
    ok('không còn dẫn ngưỡng 200 triệu của Luật 48/2024', ![duoi, tren, lon].some(r => JSON.stringify(r).includes('200 triệu')))

    console.log('\n▶ Dữ liệu chỉ phủ một phần kỳ — phải nói ra, đừng đưa số nghe chắc chắn\n')

    const thua = await tinhChuyenDoiHKD(fake({ doanhThu: 5 * TY, giaVon: 4 * TY, soNgayCoBan: 90 }), KY_NAM, { nam: 2026 })
    ok('dữ liệu chỉ phủ 90/365 ngày → có nói ra', thua.ghiChu.some(g => /chỉ có 90 ngày phát sinh bán/.test(g)), thua.ghiChu)
    ok('… và nói rõ số thuế chỉ là MỨC SÀN', thua.ghiChu.some(g => /mức sàn/.test(g)), thua.ghiChu)
    const dayDu = await tinhChuyenDoiHKD(fake({ doanhThu: 5 * TY, giaVon: 4 * TY, soNgayCoBan: 320 }), KY_NAM, { nam: 2026 })
    ok('dữ liệu phủ kín kỳ → KHÔNG dựng ghi chú thừa', !dayDu.ghiChu.some(g => /ngày phát sinh bán/.test(g)), dayDu.ghiChu)

    console.log('\n▶ Đọc hỏng dữ liệu — ghi nhận, không im lặng tính bằng 0\n')

    const hongTx = await tinhChuyenDoiHKD(fake({ doanhThu: 5 * TY, loi: { tx: true } }), KY_NAM, { nam: 2026 })
    ok('hỏng bảng đơn hàng → ghi vào mục thiếu', hongTx.thieu.length > 0, hongTx.thieu)
    ok('… và KHÔNG kết luận là chưa tới ngưỡng', /Không đọc được doanh thu/.test(hongTx.chiuThue.lyDo), hongTx.chiuThue.lyDo)
    const hongSan = await tinhChuyenDoiHKD(fake({ doanhThu: 2 * TY, loi: { san: true } }), KY_NAM, { nam: 2026 })
    ok('hỏng bảng đơn sàn → ghi vào mục thiếu, doanh thu phiếu bán vẫn giữ', hongSan.thieu.length > 0 && hongSan.doanhThu.trongKy === 2 * TY, hongSan.thieu)

    console.log('\n▶ Cắt kỳ theo NGÀY BÁN — cùng mốc sổ S2c, không theo ngày nhập phiếu vào máy\n')

    /* HÀNG KHÁCH TRẢ (31/12/2026): trừ ở ngày trả — doanh thu, giá vốn, và phần đơn sàn đã bị sàn khấu trừ. */
    const banGoc = phieuBan({ doanhThu: 5 * TY, doanhThuSan: 2 * TY }, 2026).map(t => ({ ...t, id: `${t.id}-2026` }))
    const tra = [
        phieuTraGia('RT-1', banGoc[0], new Date('2026-03-02T03:00:00Z'), 300 * TR, { items: [{ productId: 'sp1', sku: 'SP1', quantity: 100 * TR, unitPrice: 3, restocked: true }] }),
        phieuTraGia('RTN-SH-1', { id: null, receiptNumber: 'SPE-1' }, new Date('2026-04-02T03:00:00Z'), 200 * TR, { channelId: 'k1', status: 'refunded', refundMethod: 'platform_refund', items: [] }),
        phieuTraGia('RT-HUY', banGoc[0], new Date('2026-05-02T03:00:00Z'), 900 * TR, { status: 'cancelled' }),
    ]
    const boSo = { doanhThu: 5 * TY, doanhThuSan: 2 * TY, giaVon: 3 * TY, chiPhi: 200 * TR }
    const khongTra = await tinhChuyenDoiHKD(fake(boSo), KY_NAM, { nam: 2026 }), coTra = await tinhChuyenDoiHKD(fake({ ...boSo, phieuTra: tra }), KY_NAM, { nam: 2026 })
    ok('khách trả 500tr ⇒ doanh thu năm 4,5 tỷ (phiếu trả đã huỷ thì không trừ)', khongTra.doanhThu.trongKy === 5 * TY && coTra.doanhThu.trongKy === 4.5 * TY, coTra.doanhThu)
    ok('… phần đơn sàn đã khấu trừ còn 1,8 tỷ', khongTra.sanKhauTru?.doanhThuSan === 2 * TY && coTra.sanKhauTru?.doanhThuSan === 1.8 * TY, coTra.sanKhauTru)
    ok('… thu nhập tính TNCN giảm 500tr doanh thu, bớt 100tr giá vốn của hàng nhập lại kho', Math.round(khongTra.phaiNop.tncn! - coTra.phaiNop.tncn!) === Math.round(400 * TR * 0.17), [khongTra.phaiNop.tncn, coTra.phaiNop.tncn])
    const phiCuaTra = NHAT_KY.sql.map((s, i) => s.includes('"platformFee"') && !s.includes('to_regclass') ? NHAT_KY.thamSo[i] : null).filter(Boolean).at(-1)!
    ok('… và phí sàn được báo đơn nào đã hoàn bao nhiêu', JSON.stringify(phiCuaTra.slice(2)) === JSON.stringify([['ONLINE-SPE-1'], [200 * TR]]), phiCuaTra.slice(2))
    const hongTra = await tinhChuyenDoiHKD(fake({ ...boSo, loi: { tra: true } }), KY_NAM, { nam: 2026 })
    ok('không đọc được hàng trả ⇒ ghi vào mục thiếu, KHÔNG kết luận bằng số chưa trừ', hongTra.thieu.length > 0 && /Không đọc được doanh thu/.test(hongTra.chiuThue.lyDo), hongTra.chiuThue.lyDo)

    NHAT_KY.sql.length = 0
    await tinhChuyenDoiHKD(fake({ doanhThu: 5 * TY, giaVon: 3 * TY, chiPhi: 200 * TR, doanhThuSan: 2 * TY, phiSan: 100 * TR, soNgayCoBan: 360 }), KY_NAM, { nam: 2026 })
    /* Mọi câu đọc phiếu bán THEO KỲ (doanh thu, giá vốn, phí sàn). Câu đơn sàn CHƯA có phiếu đọc bảng
     * OnlineOrder (theo ngày tạo đơn), câu đếm ngày bán đã dùng COALESCE — hai câu đó không thuộc diện này. */
    const cauPhieu = NHAT_KY.sql.filter(s => /(FROM|JOIN) "Transaction" t\b/.test(s) && !s.includes('FROM "OnlineOrder"') && !s.includes('COUNT(DISTINCT'))
    ok('doanh thu, giá vốn, phí sàn: cả 3 câu cắt kỳ theo t."transactionDate"',
        cauPhieu.length === 3 && cauPhieu.every(s => s.includes('t."transactionDate" >= $1') && s.includes('t."transactionDate" IS NULL')),
        cauPhieu.map(s => s.replace(/\s+/g, ' ').slice(0, 100)))

    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
