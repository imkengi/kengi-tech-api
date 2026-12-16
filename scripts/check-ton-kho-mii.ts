/**
 * Kiểm LỆNH /tonkho ⇒ ĐIỀN TỒN KHO VÀO TỆP SHOPEE MII — npx tsx scripts/check-ton-kho-mii.ts
 *
 * Chủ shop 16/12/2026: «chỉ đồng bộ tồn kho lên file excel theo mã hàng của MI shopee thôi». Lõi lib/tonKhoMii.ts, dịch vụ
 * services/tonKhoMii.ts, tuyến POST /api/shopee-mii/dien-ton-kho (n8n gọi, gửi data.traLoi vào nhóm). Sai ở đây là ghi số
 * SAI vào tệp của Shopee — Shopee dựa vào đó để đặt hàng:
 *   - ghi nhầm cột (đè «NCC phản hồi»), nhầm khối (đè tuần cũ), nhầm dòng (tệp vừa bị chèn dòng);
 *   - đoán mã: SKU ứng nhiều hàng, combo, ánh xạ tay bị vòng qua; xoá số người đã điền ở dòng chưa nối;
 *   - số âm, quên hệ số quy đổi / gộp mã, làm tròn lên;
 *   - chạy thử mà vẫn ghi; ghi vào CSDL (khoá CHỈ ĐỌC được gọi tuyến này);
 *   - lộ lời gốc Google (số dự án) hay mã cửa hàng vào nhóm có người ngoài; bot kiểm gói trả lời lại câu của máy.
 * Mỗi thứ một ca. Prisma giả theo `select`, ghi là nổ. Mã / tên / số chỉ là đồ GIẢ: repo công khai.
 */
import fs from 'fs'
import path from 'path'
import * as M from '../src/lib/miiShopee'
import * as T from '../src/lib/tonKhoMii'
import { dienTonKhoMii, loiSheets, LoiTonMii, type PhuThuocTonMii } from '../src/services/tonKhoMii'
import { LoiTepMii } from '../src/services/miiShopee'
import { laTinCuaMay, quyetDinhKiem } from '../src/lib/kiemGoiVanDon'
import { lyDoChanGhi } from '../src/lib/phamViKhoaApi'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe)}` : ''}`) }
}
const BAY_GIO = new Date(Date.UTC(2026, 11, 16, 10, 5))   // 17:05 VN 16/12
const TAB3 = '3. Check tồn kho dự kiến'
const TAB1 = '1. Danh sách sản phẩm'

// ─── Lệnh ────────────────────────────────────────────────────────────────────────
console.log('\nA. Lệnh')
ok('nhận /tonkho, /TONKHO, /tồn kho, «  /ton kho thử»', ['/tonkho', '/TONKHO', '/tồn kho', '  /ton kho thử', '/Tồn Kho xem'].every(T.laLenhTonKho))
ok('không nhận tonkho (thiếu /), /tonkhoabc, /tonkho2, /hoadon, chữ rỗng', !['tonkho', '/tonkhoabc', '/tonkho2', '/hoadon', '', null].some(T.laLenhTonKho))
ok('chạy thử: /tonkho thử | thu | xem | /TỒN KHO THỬ', ['/tonkho thử', '/tonkho thu', '/tonkho xem', '/TỒN KHO THỬ'].every(T.laChayThu))
ok('KHÔNG chạy thử: /tonkho, /tonkho thuốc, /tonkho thu2', !['/tonkho', '/tonkho thuốc', '/tonkho thu2', '/tonkhothu'].some(T.laChayThu))

// ─── Địa chỉ ô ───────────────────────────────────────────────────────────────────
console.log('\nB. Địa chỉ ô')
ok('chuCot: 0=A 11=L 25=Z 26=AA 27=AB 701=ZZ 702=AAA',
    [[0, 'A'], [11, 'L'], [25, 'Z'], [26, 'AA'], [27, 'AB'], [701, 'ZZ'], [702, 'AAA']].every(([i, c]) => T.chuCot(i as number) === c))
ok('tên tab có dấu nháy đơn được nhân đôi trong A1', T.vungO("Tab của 'MII'", 11, 7) === "'Tab của ''MII'''!L7")
ok('vùng cột', T.vungCot(TAB3, 5, 6, 18) === `'${TAB3}'!F6:F18`)

// ─── Dữ liệu GIẢ ────────────────────────────────────────────────────────────────
const TIEU_DE_3 = ['Vendor ID', 'Vendor name', 'Thông tin kho hàng', 'Giá nhập chưa VAT', 'Mã sản phẩm', 'Mã phân loại', 'Tên sản phẩm',
    'Tên phân loại', 'Tồn kho cần', 'Giai đoạn', 'NCC phản hồi', 'NCC đề xuất số lượng', 'Mã hàng NCC']
const dong3 = (item: any, model: any, ten: string, pl: string, gd: string | null, L: any = null, K: any = null) =>
    ['V1', 'NCC Test', 'Kho Test', 1000, item, model, ten, pl, 10, gd, K, L, null]
const GD_CU = 'T1', GD_MOI = 'T2 (update)'
function luoiGoc(): unknown[][] {
    return [
        ['KAM điền', 'KAM điền', 'KAM điền', 'KAM điền', 'KAM điền', 'KAM điền', 'KAM điền', 'KAM điền', 'KAM điền', 'KAM điền', 'NCC điền', 'NCC điền', 'NCC điền'],
        TIEU_DE_3,
        dong3(800101, 900101, 'Nồi cơm điện Test', 'AB-100', GD_CU, 3, 'Có'),            // 3  khối CŨ
        dong3(800109, 900109, 'Bình nước Test', 'Màu xanh', GD_CU, 4, 'Có'),            // 4
        dong3(800104, 900104, 'Ấm Test', 'GH401', GD_CU, 5, 'Có'),                      // 5
        dong3(800101, 900101, 'Nồi cơm điện Test', 'AB-100', GD_MOI, 10, 'Có'),         // 6  ⇒ 25
        dong3(800102, 900102, 'Chảo Test', 'CD200', GD_MOI, 5),                          // 7  SKU ứng 2 hàng kho giữ tồn ⇒ để nguyên
        dong3(800103, 900103, 'Bàn ủi Test', 'IJ500', GD_MOI),                           // 8  chỉ có ở kho giữ tồn ⇒ 7 (thẳng)
        dong3(800104, 900104, 'Ấm Test', 'GH401', GD_MOI, 9),                            // 9  tồn âm ⇒ 0
        dong3(800105, 900105, 'Quạt Test', 'KL600', GD_MOI),                             // 10 gộp mã ×2 ở kho giữ tồn ⇒ 4
        dong3(800106, 900106, 'Bộ 6 ly Test', 'Trắng', GD_MOI),                          // 11 ánh xạ tay ×6 ⇒ 3
        dong3(800107, 900107, 'Chảo nhám Test', 'ZW40', GD_MOI),                         // 12 ánh xạ tay trỏ KL50 PRO ⇒ 11 + nhắc
        dong3(800108, 900108, 'Hộp cơm Test', 'QR900', GD_MOI, 'để Shopee hỏi'),        // 13 ánh xạ tay → hàng không có ở kho giữ tồn ⇒ để nguyên
        dong3(800109, 900109, 'Bình nước Test', 'Màu xanh', GD_MOI, 2),                  // 14 không có mã ⇒ để nguyên
        dong3(800199, 'abc', 'Lạ Test', 'AB-100', GD_MOI),                               // 15 ô mã không phải số
        dong3(800101, 900110, 'Nồi cơm điện Test', 'AB-100', null, '25'),               // 16 ô giai đoạn TRỐNG (gộp) + đã đúng ⇒ giữ
        [null, null, null, null, null, null, null, null, null, null, null, null, null],  // 17 dòng trống
        dong3(800111, 900111, 'Quạt ST900 Test', '', GD_MOI),                            // 18 một phân loại, mã trong tên ⇒ 30 (30,5 làm tròn xuống)
        dong3(800112, 900112, 'Combo Test', 'UV1000', GD_MOI),                           // 19 combo ở cả hai kho ⇒ để nguyên
    ]
}
const TIEU_DE_1 = ['MII - Mã sản phẩm', 'MII - Mã phân loại', 'Tên sản phẩm', 'Tên phân loại', 'Giá nhập có VAT']
const TAB1_DONG: unknown[][] = [TIEU_DE_1,
    [800101, 900101, 'Nồi cơm điện Test', 'AB-100', 100000], [800101, 900110, 'Nồi cơm điện Test', 'AB-100', 100000],
    [800102, 900102, 'Chảo Test', 'CD200', 100000], [800103, 900103, 'Bàn ủi Test', 'IJ500', 100000],
    [800104, 900104, 'Ấm Test', 'GH401', 100000], [800105, 900105, 'Quạt Test', 'KL600', 100000],
    [800106, 900106, 'Bộ 6 ly Test', 'Trắng', 100000], [800107, 900107, 'Chảo nhám Test', 'ZW40', 100000],
    [800108, 900108, 'Hộp cơm Test', 'QR900', 100000], [800109, 900109, 'Bình nước Test', 'Màu xanh', 100000],
    [800109, 900119, 'Bình nước Test', 'Màu đỏ', 100000],
    [800111, 900111, 'Quạt ST900 Test', '', 100000], [800112, 900112, 'Combo Test', 'UV1000', 100000],
]
const hang = (id: string, sku: string, x: any = {}) => ({ id, sku, name: `Hàng ${sku} Test`, bundleId: null, mergedIntoId: null, mergedRate: null, productType: 'goods', stock: 999, price: 777777, costPrice: 555555, ...x })
// Cửa hàng BÁN (có ánh xạ tay) — tồn ở đây cố ý khác hẳn để bắt nhầm kho
const HANG_BAN = [
    hang('k1', 'AB-100'), hang('k2', 'CD200'), hang('k5', 'GH401'), hang('k9', 'KL600'), hang('k6', 'MN700'),
    hang('k7', 'KL50 PRO'), hang('k8', 'ZW40'), hang('k10', 'OP800'), hang('k11', 'ST900'), hang('k12', 'UV1000', { bundleId: 'b1' }),
]
// Cửa hàng GIỮ TỒN THẬT
const HANG_TON = [
    hang('h1', 'AB100', { stock: 25 }), hang('h2a', 'CD200', { stock: 3 }), hang('h2b', 'CD 200', { stock: 4 }), hang('h3', 'IJ500', { stock: 7 }),
    hang('h4', 'GH401', { stock: -5 }), hang('h5', 'KL600', { stock: 100, mergedIntoId: 'h6', mergedRate: 2 }), hang('h6', 'KL601', { stock: 9 }),
    hang('h7', 'MN700', { stock: 20 }), hang('h8', 'KL50PRO', { stock: 11 }), hang('h9', 'QR900', { stock: 50 }), hang('h10', 'ST900', { stock: 30.5 }),
    hang('h11', 'UV1000', { stock: 8, bundleId: 'b9' }),
]
const ANH_XA = [
    { platform: 'mii', platformSku: '900106', productId: 'k6', bundleId: null, conversionRate: 6 },
    { platform: 'mii', platformSku: '900107', productId: 'k7', bundleId: null, conversionRate: 1 },
    { platform: 'mii', platformSku: '900108', productId: 'k10', bundleId: null, conversionRate: 1 },
    { platform: 'shopee', platformSku: '900101', productId: 'k8', bundleId: null, conversionRate: 1 },   // nền tảng khác: không được dùng
]
const KENH = [{ id: 'c1', platform: 'mii', shopId: 'TEP-GIA', shopUrl: 'https://docs.google.com/spreadsheets/d/TEP-GIA/edit', createdAt: new Date(0), apiKey: 'BI-MAT', accessToken: 'BI-MAT' }]

/** Prisma giả: đọc theo `where` bằng nhau + `select`; MỌI lối ghi nổ. */
const daGhiCsdl: string[] = []
function prismaGia(du: Record<string, any[]>) {
    const loc = (rows: any[], where: any) => rows.filter(r => !where || Object.entries(where).every(([k, v]) => r[k] === v))
    const chon = (rows: any[], select: any) => select ? rows.map(r => Object.fromEntries(Object.keys(select).filter(k => select[k]).map(k => [k, r[k] ?? null]))) : rows
    const no = (ten: string) => async () => { daGhiCsdl.push(ten); throw new Error(`GHI CSDL: ${ten}`) }
    const bang = (ten: string, rows: any[]) => ({
        findMany: async (a: any = {}) => chon(loc(rows, a.where), a.select),
        findFirst: async (a: any = {}) => chon(loc(rows, a.where), a.select)[0] ?? null,
        ...Object.fromEntries(['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany'].map(m => [m, no(`${ten}.${m}`)])),
    })
    const goc: any = Object.fromEntries(Object.entries(du).map(([k, v]) => [k, bang(k, v)]))
    return new Proxy(goc, {
        get(t, k: string) {
            if (k in t) return t[k]
            if (typeof k === 'string' && k.startsWith('$')) return no(k)
            return bang(k, [])
        },
    })
}

/** Google Sheet giả: lưới sống + bản tải về (chụp lúc taiTep). Ghi lại mọi lời gọi. */
function sheetGia(o: { tenTabSheets?: string; luoi?: unknown[][]; loiGhi?: () => Promise<never>; loiDsTab?: () => Promise<never>; sauTai?: (luoi: unknown[][]) => void } = {}) {
    const luoi = o.luoi || luoiGoc()
    const tenThat = o.tenTabSheets || TAB3
    const goi: string[] = []
    const ghi: { vung: string; giaTri: number }[] = []
    let daLayToken = 0
    const tachA1 = (v: string) => {
        const m = /^'((?:[^']|'')*)'!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(v)
        if (!m) throw new Error(`vùng A1 lạ: ${v}`)
        const cot = (s: string) => [...s].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1
        return { tab: m[1].replace(/''/g, "'"), c1: cot(m[2]), r1: Number(m[3]), c2: cot(m[4] || m[2]), r2: Number(m[5] || m[3]) }
    }
    const phu: PhuThuocTonMii = {
        taiTep: async () => {
            goi.push('taiTep')
            const anh = luoi.map(r => [...(r || [])])
            o.sauTai?.(luoi)
            return { ten: 'Tệp Test', suaLuc: null, taiKhoan: { nguon: 'chu-shop', email: 'nguoi-test@example.com' }, bang: [
                { ten: 'Hướng dẫn vận hành', dong: [['A. Các trang tính']], dongDau: 1 },
                { ten: TAB1, dong: TAB1_DONG, dongDau: 1 },
                { ten: '2. SP mới - NCC check', dong: [['Mã sản phẩm', 'Mã phân loại', 'NCC đề xuất tồn kho mở bán']], dongDau: 1 },
                { ten: TAB3, dong: anh, dongDau: 1 },
                { ten: '6. Check tồn tháng SP bán chạy', dong: [['MII - Mã phân loại', 'Giai đoạn', 'NCC đề xuất số lượng']], dongDau: 1 },
            ] }
        },
        layToken: async () => { daLayToken++; goi.push('layToken'); return { token: 'TOKEN-GIA', email: 'nguoi-test@example.com' } },
        moKhoTon: async (ma) => { goi.push(`moKhoTon:${ma}`); return ma === 'KHO-TON' ? prismaGia({ product: HANG_TON }) : null },
        sheets: {
            dsTab: async () => { goi.push('dsTab'); if (o.loiDsTab) return o.loiDsTab(); return ['Hướng dẫn vận hành', TAB1, '2. SP mới - NCC check', tenThat, '6. Check tồn tháng SP bán chạy'] },
            docVung: async (_t, _m, vung) => {
                goi.push('docVung')
                return vung.map(v => {
                    const a = tachA1(v)
                    if (a.tab !== tenThat) throw new Error(`đọc tab lạ ${a.tab}`)
                    const ra: unknown[][] = []
                    for (let r = a.r1; r <= a.r2; r++) {
                        const o2 = (luoi[r - 1] || [])[a.c1]
                        ra.push(o2 === null || o2 === undefined ? [] : [o2])
                    }
                    while (ra.length && !ra[ra.length - 1].length) ra.pop()   // Google bỏ dòng trống cuối
                    return ra
                })
            },
            ghiO: async (_t, _m, ds) => {
                goi.push('ghiO')
                if (o.loiGhi) return o.loiGhi()
                for (const x of ds) {
                    const a = tachA1(x.vung)
                    if (a.tab !== tenThat || a.r1 !== a.r2 || a.c1 !== a.c2) throw new Error(`ghi vùng lạ ${x.vung}`)
                    ghi.push(x)
                    ;(luoi[a.r1 - 1] as unknown[])[a.c1] = x.giaTri
                }
                return ds.length
            },
        },
    }
    return { phu, luoi, goi, ghi, daLayToken: () => daLayToken }
}

const spBan = () => prismaGia({ product: HANG_BAN, skuMapping: ANH_XA, onlineChannel: KENH })

ok('bảng cặp kho bị đóng băng (cửa hàng không tự thêm được lúc chạy)', Object.isFrozen(T.KHO_GIU_TON_MII))
ok('khoGiuTon: KENGISTORE ⇒ HUTI (không phân biệt hoa thường); cửa hàng khác ⇒ chính nó', T.khoGiuTon('kengistore') === 'HUTI' && T.khoGiuTon('ABC') === 'ABC' && T.khoGiuTon('') === '')

async function chay(o: Parameters<typeof sheetGia>[0] = {}, chayThu = false, ma = 'BAN-THU', sp = spBan()) {
    const g = sheetGia(o)
    const kq = await dienTonKhoMiiVoiCap(sp, ma, chayThu, g.phu)
    return { kq, ...g }
}
// Cặp kho giả mà KHÔNG sửa bảng thật: 'BAN-THU' chạy dưới mã KENGISTORE (bảng trỏ HUTI), moKhoTon('HUTI') ⇒ kho giả 'KHO-TON'.
async function dienTonKhoMiiVoiCap(sp: any, ma: string, chayThu: boolean, phu: PhuThuocTonMii) {
    const phu2: PhuThuocTonMii = { ...phu, moKhoTon: async (m) => phu.moKhoTon(m === 'HUTI' ? 'KHO-TON' : m) }
    return dienTonKhoMii(sp, ma === 'BAN-THU' ? 'KENGISTORE' : ma, { chayThu, bayGio: BAY_GIO }, phu2)
}

async function main() {
    // ─── Tab + khối ─────────────────────────────────────────────────────────────
    console.log('\nC. Tab + khối mới nhất')
    const g0 = sheetGia()
    const tep = await g0.phu.taiTep(null, 'x')
    const tab = T.timTabTon(tep.bang)
    ok('chọn đúng tab tồn kho dự kiến (bỏ tab «2. SP mới», «6. Check tồn tháng»)', tab?.ten === TAB3, tab?.ten)
    const haiTab = [{ ten: 'Bản sao cũ', dong: [TIEU_DE_3], dongDau: 1 }, ...tep.bang]
    ok('nhiều tab đủ cột ⇒ ưu tiên tab tên có «tồn kho dự kiến»', T.timTabTon(haiTab)?.ten === TAB3)
    ok('không tab nào đủ cột ⇒ null', T.timTabTon(tep.bang.filter(b => b.ten !== TAB3)) === null)
    const khoi = T.khoiMoiNhat(tab!)!
    ok('khối mới nhất = nhãn cuối, dòng 6–19 (dòng 16 ô giai đoạn trống vẫn thuộc khối)', khoi.nhan === GD_MOI && khoi.tu === 6 && khoi.den === 19 && khoi.dong.length === 13,
        { nhan: khoi.nhan, tu: khoi.tu, den: khoi.den, n: khoi.dong.length })
    ok('KHÔNG lấy dòng của khối cũ (3–5)', !khoi.dong.some(r => r.soDong < 6))
    ok('cột mã = F, cột đề xuất = L (theo tiêu đề, không theo vị trí cứng)', T.chuCot(khoi.cotMa) === 'F' && T.chuCot(khoi.cotDeXuat) === 'L')
    const lapLai = luoiGoc()
    lapLai.push(dong3(800101, 900101, 'Nồi cơm điện Test', 'AB-100', GD_CU), dong3(800104, 900104, 'Ấm Test', 'GH401', GD_CU))
    const kLap = T.khoiMoiNhat(M.timBang([{ ten: TAB3, dong: lapLai, dongDau: 1 }], T.BAT_BUOC_TON)!)!
    ok('nhãn lặp lại (T1, T2, T1) ⇒ chỉ đoạn CUỐI liền nhau', kLap.nhan === GD_CU && kLap.tu === 20 && kLap.den === 21, { tu: kLap.tu, den: kLap.den })
    const ghiChu = luoiGoc()
    ghiChu.push([null, null, null, null, null, null, 'Ghi chú cuối bảng', null, null, 'T9', null, null, null])
    const kGhiChu = T.khoiMoiNhat(M.timBang([{ ten: TAB3, dong: ghiChu, dongDau: 1 }], T.BAT_BUOC_TON)!)!
    ok('dòng ghi chú cuối bảng (có giai đoạn, không có mã) KHÔNG đổi khối', kGhiChu.nhan === GD_MOI && kGhiChu.den === 19)
    const gop = [luoiGoc()[0], TIEU_DE_3, dong3(1, 900101, 'A', 'AB-100', 'G1'), dong3(1, 900102, 'B', 'CD200', null), dong3(1, 900103, 'C', 'IJ500', 'G2'),
        dong3(1, 900104, 'D', 'GH401', null), dong3(1, 900105, 'E', 'KL600', null)]
    const kGop = T.khoiMoiNhat(M.timBang([{ ten: TAB3, dong: gop, dongDau: 1 }], T.BAT_BUOC_TON)!)!
    ok('ô giai đoạn gộp (chỉ dòng đầu có chữ) ⇒ cả khối', kGop.nhan === 'G2' && kGop.tu === 5 && kGop.den === 7)
    ok('dongDau ≠ 1 (vùng dữ liệu bắt đầu dòng 4) ⇒ số dòng vẫn đúng', T.khoiMoiNhat(M.timBang([{ ten: TAB3, dong: luoiGoc(), dongDau: 4 }], T.BAT_BUOC_TON)!)!.tu === 9)

    // ─── Nối mã → số ─────────────────────────────────────────────────────────────
    console.log('\nD. Nối mã → số điền')
    const tay = new Map<string, M.AnhXaMii>(ANH_XA.filter(a => a.platform === 'mii').map(a => [a.platformSku, { modelId: a.platformSku, productId: a.productId, bundleId: a.bundleId, heSo: a.conversionRate }]))
    const khoBan = new M.ChiMucKho(HANG_BAN as any)
    const d: T.DuLieuNoi = { khoBan, tay, khoTon: new M.ChiMucKho(HANG_TON as any), tonTheoId: new Map(HANG_TON.map(h => [h.id, h.stock])), cungKho: false }
    const t1 = M.docBangSanPham(M.timBang([{ ten: TAB1, dong: TAB1_DONG, dongDau: 1 }], M.BAT_BUOC_SP)!).sp
    const ke = T.lapKeHoachTon(khoi, t1, d)
    const theoDong = new Map(ke.dong.map(r => [r.soDong, r]))
    const so = (n: number) => theoDong.get(n)!
    ok('SKU kho bán «AB-100» ⇒ kho giữ tồn «AB100» (chuẩn hoá mã) ⇒ 25, KHÔNG lấy tồn kho bán (999)', so(6).deXuat === 25 && so(6).skuTon === 'AB100' && so(6).nguon === 'phan-loai', so(6))
    ok('SKU ứng 2 hàng ở kho giữ tồn ⇒ KHÔNG đoán, để nguyên, nói lý do', so(7).deXuat === null && /2 mặt hàng/.test(so(7).lyDo || ''), so(7))
    ok('hàng chỉ có ở kho giữ tồn ⇒ khớp THẲNG cùng luật ⇒ 7', so(8).deXuat === 7 && so(8).nguon === 'thang', so(8))
    ok('tồn âm ⇒ 0', so(9).deXuat === 0 && so(9).ton === -5, so(9))
    ok('mã đã gộp ở kho giữ tồn (×2) ⇒ theo hàng đích 9 ÷ 2 = 4 (làm tròn XUỐNG)', so(10).deXuat === 4 && so(10).skuTon === 'KL601' && so(10).heSo === 2, so(10))
    ok('ánh xạ tay hệ số 6: 20 ÷ 6 = 3', so(11).deXuat === 3 && so(11).nguon === 'tay' && so(11).heSo === 6, so(11))
    ok('ánh xạ tay KHÁC mã trong phân loại ⇒ vẫn điền theo ánh xạ tay (11) + nhắc xem lại', so(12).deXuat === 11 && so(12).skuTon === 'KL50PRO'
        && /KL50 PRO/.test(so(12).nghi || '') && /ZW40/.test(so(12).nghi || ''), so(12))
    ok('ánh xạ tay trỏ hàng không có ở kho giữ tồn ⇒ KHÔNG vòng qua khớp thẳng (dù «QR900» có), để nguyên', so(13).deXuat === null && /OP800/.test(so(13).lyDo || ''), so(13))
    ok('không có mã trong tên/phân loại ⇒ để nguyên', so(14).deXuat === null && !!so(14).lyDo, so(14))
    ok('ô mã phân loại không phải số ⇒ để nguyên, báo', so(15).deXuat === null && /không phải mã số/.test(so(15).lyDo || ''), so(15))
    ok('một phân loại + mã trong tên ⇒ 30,5 làm tròn xuống 30', so(18).deXuat === 30 && so(18).nguon === 'ten', so(18))
    ok('combo ⇒ để nguyên', so(19).deXuat === null && /COMBO/i.test(so(19).lyDo || ''), so(19))
    ok('ánh xạ nền tảng KHÁC (shopee) không được dùng cho MII', so(6).nguon !== 'tay')
    const cung = T.lapKeHoachTon(khoi, t1, { ...d, khoTon: khoBan, tonTheoId: new Map(HANG_BAN.map(h => [h.id, h.stock])), cungKho: true })
    ok('cùng kho (cửa hàng không có cặp): lấy tồn chính nó, không khớp thẳng', cung.dong.find(r => r.soDong === 6)!.deXuat === 999 && !cung.dong.some(r => r.nguon === 'thang'))
    ok('hệ số ×0,1 không làm 5,9999 thành 5', T.tinhDong({ modelId: '900106', ten: 'x', phanLoai: 'y', motPhanLoai: false },
        { ...d, tay: new Map([['900106', { modelId: '900106', productId: 'k6', bundleId: null, heSo: 0.1 }]]), tonTheoId: new Map([['h7', 0.6]]) }).deXuat === 6)
    ok('tồn không đọc được (thiếu) ⇒ để nguyên, không coi là 0', T.tinhDong({ modelId: '900101', ten: 'x', phanLoai: 'AB-100', motPhanLoai: false },
        { ...d, tonTheoId: new Map() }).deXuat === null)

    // ─── Ô cần ghi ───────────────────────────────────────────────────────────────
    console.log('\nE. Ô cần ghi')
    ok('cungSo: 25≡25, «25»≡25, « 25 »≡25; trống / «25 cái» / 24 thì khác',
        T.cungSo(25, 25) && T.cungSo('25', 25) && T.cungSo(' 25 ', 25) && !T.cungSo(null, 25) && !T.cungSo('', 25) && !T.cungSo('25 cái', 25) && !T.cungSo(24, 25) && !T.cungSo(0, 25) && T.cungSo(0, 0))
    const can = T.oCanGhi(ke.dong, new Map(khoi.dong.map(r => [r.soDong, r.deXuatCu])))
    ok('chỉ dòng có số và khác ô hiện tại: 6, 8, 9, 10, 11, 12, 18 (dòng 16 đã «25» ⇒ giữ)',
        JSON.stringify(can.map(x => x.soDong)) === JSON.stringify([6, 8, 9, 10, 11, 12, 18]), can)
    ok('lechMa: khớp ⇒ []', T.lechMa(khoi, khoi.dong.reduce((a: unknown[][], r) => { a[r.soDong - khoi.tu] = [r.modelId ? Number(r.modelId) : r.maGoc]; return a }, [])).length === 0)
    ok('lechMa: cột mã đọc lại bị dời 1 dòng ⇒ báo lệch', T.lechMa(khoi, [[], ...khoi.dong.map(r => [r.modelId ?? r.maGoc])]).length > 0)
    ok('lechMa: đọc lại rỗng ⇒ lệch hết (không ghi mù)', T.lechMa(khoi, []).length === khoi.dong.length && T.lechMa(khoi, null).length === khoi.dong.length)

    // ─── Chạy cả lượt với Google giả ─────────────────────────────────────────────
    console.log('\nF. Cả lượt (Google giả, prisma giả)')
    const a = await chay()
    ok('ghi ĐÚNG 7 ô, đều ở cột L, đều trong khối mới', a.ghi.length === 7 && a.ghi.every(x => /!L\d+$/.test(x.vung)) && a.ghi.every(x => {
        const r = Number(/(\d+)$/.exec(x.vung)![1]); return r >= 6 && r <= 19
    }), a.ghi)
    ok('giá trị ghi đúng từng dòng', JSON.stringify(a.ghi.map(x => [Number(/(\d+)$/.exec(x.vung)![1]), x.giaTri]))
        === JSON.stringify([[6, 25], [8, 7], [9, 0], [10, 4], [11, 3], [12, 11], [18, 30]]), a.ghi)
    ok('khối cũ + cột «NCC phản hồi» + ô để nguyên KHÔNG đổi', [3, 4, 5].every(r => a.luoi[r - 1][11] === [3, 4, 5][r - 3] && a.luoi[r - 1][10] === 'Có')
        && a.luoi[6][11] === 5 && a.luoi[12][11] === 'để Shopee hỏi' && a.luoi[13][11] === 2 && a.luoi[5][10] === 'Có')
    ok('kết quả: tra, không lỗi, 8/13 có số (đổi 7, giữ 1), 5 chưa nối, 1 cần xem', a.kq.tra === true && a.kq.loi === null && a.kq.coSo === 8 && a.kq.tong === 13
        && a.kq.doi === 7 && a.kq.giu === 1 && a.kq.chuaNoi?.length === 5 && a.kq.nghi?.length === 1, { coSo: a.kq.coSo, tong: a.kq.tong, doi: a.kq.doi, giu: a.kq.giu, chuaNoi: a.kq.chuaNoi?.length, nghi: a.kq.nghi?.length })
    ok('câu trả lời: đầu «📦 Tồn kho MII», nêu khối + dòng + số ô đổi', a.kq.traLoi.startsWith(T.DAU_TON_KHO_MII) && a.kq.traLoi.includes(GD_MOI)
        && a.kq.traLoi.includes('dòng 6–19') && /8\/13 mã có số/.test(a.kq.traLoi) && /đổi 7 ô, 1 ô đã đúng/.test(a.kq.traLoi), a.kq.traLoi)
    ok('câu trả lời KHÔNG có mã cửa hàng, KHÔNG có tồn kho bán (999), không giá', !/KENGISTORE|HUTI|KHO-TON|999|777777|555555/.test(a.kq.traLoi), a.kq.traLoi)
    ok('KHÔNG ghi gì vào CSDL', daGhiCsdl.length === 0, daGhiCsdl)
    ok('thứ tự: tải tệp → mở kho giữ tồn → token → dsTab → đọc lại → ghi', a.goi.join(',') === 'taiTep,moKhoTon:KHO-TON,layToken,dsTab,docVung,ghiO', a.goi)

    const b = await chay({}, true)
    ok('CHẠY THỬ: không lấy token, không gọi Sheets, không ghi; báo «sẽ đổi 7 ô»', b.daLayToken() === 0 && b.ghi.length === 0 && !b.goi.some(x => /dsTab|docVung|ghiO/.test(x))
        && b.kq.chayThu && /CHẠY THỬ/.test(b.kq.traLoi) && /sẽ đổi 7 ô/.test(b.kq.traLoi), { goi: b.goi, traLoi: b.kq.traLoi })

    const c = await chay({ sauTai: luoi => { luoi.splice(7, 0, dong3(800150, 900150, 'Hàng mới chèn Test', 'ZZ1', GD_MOI)) } })
    ok('tệp bị CHÈN DÒNG giữa lúc tải và lúc ghi ⇒ không ghi ô nào, báo «tệp vừa bị sửa»', c.ghi.length === 0 && c.kq.loi === 'tep-vua-doi' && /vừa bị sửa/.test(c.kq.traLoi), c.kq)

    const dd = await chay({ sauTai: luoi => { (luoi[5] as unknown[])[11] = 25 } })
    ok('ô đã được người khác điền đúng số sau lúc tải ⇒ đọc lại thấy đúng, KHÔNG ghi lại', dd.ghi.length === 6 && !dd.ghi.some(x => x.vung.endsWith('!L6')) && dd.kq.doi === 6, dd.ghi)

    const e = await chay({ tenTabSheets: TAB3 + ' (bản Google đầy đủ tên)' })
    ok('tên tab trong bản tải bị cắt ⇒ dùng tên đầy đủ cùng vị trí', e.ghi.length === 7 && e.ghi.every(x => x.vung.startsWith(`'${TAB3} (bản Google`)), e.kq.loi)

    const f = await chay({ tenTabSheets: 'Tab khác hẳn' })
    ok('không thấy tab qua Sheets ⇒ không ghi, báo', f.ghi.length === 0 && f.kq.loi === 'lech-tab', f.kq.loi)

    const tatApi = new Response(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'Google Sheets API has not been used in project 111222333444 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=111222333444', details: [{ reason: 'SERVICE_DISABLED' }] } }), { status: 403 })
    const g = await chay({ loiDsTab: async () => { throw await loiSheets(tatApi, 'tài khoản x', 'đọc tab') } })
    ok('Sheets API chưa bật ⇒ mã sheets-chua-bat; nhóm KHÔNG thấy số dự án / link console; lời gốc ở chiTiet', g.kq.loi === 'sheets-chua-bat'
        && !/111222333444|console\.developers/.test(g.kq.traLoi) && /111222333444/.test(g.kq.chiTiet || '') && g.ghi.length === 0, g.kq)
    const khongQuyen = new Response(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'The caller does not have permission' } }), { status: 403 })
    const h = await chay({ loiGhi: async () => { throw await loiSheets(khongQuyen, 'tài khoản nguoi-test@example.com', 'ghi ô') } })
    ok('tài khoản chỉ được xem ⇒ khong-quyen-sua, nói rõ tài khoản nào + cách sửa', h.kq.loi === 'khong-quyen-sua' && /nguoi-test@example\.com/.test(h.kq.traLoi) && /Người chỉnh sửa/.test(h.kq.traLoi), h.kq.traLoi)
    const het = await loiSheets(new Response('khong phai json', { status: 401 }), 'tk', 'ghi')
    const tran = await loiSheets(new Response('{}', { status: 429 }), 'tk', 'ghi')
    ok('401 ⇒ het-quyen (kết nối lại Drive); 429 ⇒ gioi-han; thân không phải JSON không làm nổ', het.ma === 'het-quyen' && tran.ma === 'gioi-han' && het instanceof LoiTonMii)

    const i = await chay({}, false, 'BAN-THU', prismaGia({ product: HANG_BAN, skuMapping: ANH_XA, onlineChannel: [] }))
    ok('chưa nối tệp MII ⇒ chua-noi, không tải tệp', i.kq.loi === 'chua-noi' && !i.goi.includes('taiTep'), i.kq)
    const j = await chay({}, false, 'KHAC')
    ok('cửa hàng không có cặp ⇒ dùng tồn chính nó (999), KHÔNG mở cửa hàng khác', !j.goi.some(x => x.startsWith('moKhoTon')) && j.ghi.some(x => x.giaTri === 999), j.goi)
    const khongMo = await dienTonKhoMii(spBan(), 'KENGISTORE', { bayGio: BAY_GIO }, sheetGia().phu)   // moKhoTon('HUTI') của bản giả ⇒ null
    ok('kho giữ tồn không mở được ⇒ kho-ton, không ghi', khongMo.loi === 'kho-ton', khongMo)
    const tepLoi = await dienTonKhoMii(spBan(), 'KHAC', { bayGio: BAY_GIO }, { ...sheetGia().phu, taiTep: async () => { throw new LoiTepMii('tài khoản x không thấy tệp', 'chua-chia-se') } })
    ok('lỗi tải tệp (LoiTepMii) ⇒ câu trả lời có lý do, không ném', tepLoi.loi === 'chua-chia-se' && tepLoi.traLoi.startsWith(T.DAU_TON_KHO_MII))
    const dai = luoiGoc().slice(0, 2)
    for (let r = 0; r < T.TOI_DA_DONG_KHOI + 1; r++) dai.push(dong3(800101, 900101, 'Nồi cơm điện Test', 'AB-100', null))
    const l = await chay({ luoi: dai })
    ok('khối dài quá trần (bảng mất cột giai đoạn) ⇒ không ghi đè cả bảng', l.kq.loi === 'khoi-qua-dai' && l.ghi.length === 0, l.kq.loi)

    // ─── Câu trả lời ─────────────────────────────────────────────────────────────
    console.log('\nG. Câu trả lời')
    const nhieu = luoiGoc().slice(0, 2)
    for (let r = 0; r < 300; r++) nhieu.push(dong3(800109, 900109, 'Bình nước rất dài tên Test '.repeat(4), 'Màu xanh', GD_MOI))
    const m = await chay({ luoi: nhieu }, true)
    ok(`300 dòng chưa nối ⇒ tin ≤ ${T.TOI_DA_KY_TU} ký tự, liệt kê vài dòng rồi «…và N mã khác»`, m.kq.traLoi.length <= T.TOI_DA_KY_TU && /…và 292 mã khác/.test(m.kq.traLoi), m.kq.traLoi.length)
    const tin = [a.kq.traLoi, b.kq.traLoi, c.kq.traLoi, g.kq.traLoi, T.ketQuaLoi('x', 'y').traLoi]
    ok('mọi câu trả lời (ghi / thử / lỗi) là «tin của máy» với bot kiểm đóng gói ⇒ không trả lời lại', tin.every(laTinCuaMay)
        && tin.every(t => !quyetDinhKiem(t).kiem))
    ok('ketQuaLoi luôn tra = true (n8n báo cả khi chưa điền được — im lặng dễ bị hiểu là đã xong)', T.ketQuaLoi('x', 'y').tra === true && T.ketQuaLoi('x', 'y').loi === 'y')

    // ─── Tuyến + khoá ─────────────────────────────────────────────────────────────
    console.log('\nH. Tuyến + khoá')
    const goc = path.join(__dirname, '..')
    const r = fs.readFileSync(path.join(goc, 'src/routes/miiShopee.ts'), 'utf8')
    ok("POST /dien-ton-kho đăng ký với quyền SỬA (ghi vào tệp của Shopee)", /router\.post\('\/dien-ton-kho', authMiddleware, SUA,/.test(r))
    ok('khoá CHỈ ĐỌC được POST đúng tuyến này, tuyến MII khác vẫn chặn', lyDoChanGhi('read', 'POST', '/api/shopee-mii/dien-ton-kho') === null
        && !!lyDoChanGhi('read', 'POST', '/api/shopee-mii/keo-ngay') && !!lyDoChanGhi('read', 'PUT', '/api/shopee-mii/dien-ton-kho'))
    const dv = fs.readFileSync(path.join(goc, 'src/services/tonKhoMii.ts'), 'utf8')
    ok('dịch vụ không gọi lối ghi prisma nào (create/update/upsert/delete/$execute)', !/\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(|\$execute/.test(dv))
    ok('bản tra tồn cho khách cũ đã gỡ (lib/tonKhoZalo.ts, /api/zalo/ton-kho)', !fs.existsSync(path.join(goc, 'src/lib/tonKhoZalo.ts'))
        && !/ton-kho/.test(fs.readFileSync(path.join(goc, 'src/routes/zalo.ts'), 'utf8')))
    const kg = fs.readFileSync(path.join(goc, 'src/lib/kiemGoiVanDon.ts'), 'utf8')
    ok('kiemGoiVanDon còn nhận đầu «📦 Tồn kho» (chép chữ, khớp DAU_TON_KHO_MII)', kg.includes("'📦 Tồn kho'") && T.DAU_TON_KHO_MII.startsWith('📦 Tồn kho'))

    console.log(`\n${hong ? '✗' : '✓'} ${dat} đạt, ${hong} hỏng`)
    if (hong) process.exitCode = 1
}
main().catch(e => { console.error('LỖI', e); process.exitCode = 1 })
