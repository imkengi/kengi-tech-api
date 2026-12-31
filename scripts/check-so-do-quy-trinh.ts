/**
 * Kiểm SƠ ĐỒ QUY TRÌNH CẢ CỬA HÀNG — npx tsx scripts/check-so-do-quy-trinh.ts
 *
 * Chủ shop 01/12/2026: "cái sơ đồ quy trình là cả cửa hàng luôn sao có mỗi đơn online". Lõi lib/soDoQuyTrinh.ts trả về mọi
 * quy trình của cửa hàng, mỗi khâu một con số + một màu do MÁY CHỦ quyết.
 *
 * Bộ kiểm canh ba thứ dễ hỏng im lặng nhất:
 *   1. ĐỌC HỎNG ≠ 0 — bảng nào không đọc được thì khâu của nó phải `so: null` + màu xám, không được ra 0 / "đã xong".
 *   2. MỘT NGUỒN với «Việc cần làm» — số và mức gấp của việc đi thẳng vào khâu; tên phép đo bên viecCanLam.ts đổi mà
 *      quên bên này là đỏ (ca 10).
 *   3. CẮT KỲ THEO NGÀY CHỨNG TỪ — phiếu kéo từ phần mềm cũ có createdAt = lúc nhập; đếm theo createdAt là dồn cả lịch
 *      sử vào kỳ này.
 * Mỗi luật có cả ca PHẢI KÊU lẫn ca PHẢI IM. Prisma giả, dữ liệu bịa hoàn toàn.
 */
import * as fs from 'fs'
import * as path from 'path'
import {
    tinhSoDoQuyTrinh, mauCuaQuyTrinh, kySoDo, PHEP_DO_CUA_VIEC, KY_TOI_DA_NGAY, DANH_MUC_SO_QUY_KV, VIEC_DA_CO_CHO, VIEC_CUA_KHAU_HOA_DON,
    type KetQuaSoDoQuyTrinh, type QuyTrinh, type KhauQuyTrinh,
} from '../src/lib/soDoQuyTrinh'
import { demPhieuXuatHoaDonLoi } from '../src/lib/demHoaDonDienTu'
import type { KetQuaViecCanLam, ViecCanLam } from '../src/lib/viecCanLam'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe)}` : ''}`) }
}
const T = (s: string) => new Date(s)
/** 10:00 sáng 15/11/2026 giờ Việt Nam */
const BAY_GIO = T('2026-11-15T03:00:00Z')
const KY = kySoDo({ tu: '2026-11-09', den: '2026-11-15' }, BAY_GIO)
const TRONG = T('2026-11-12T05:00:00Z'), NGOAI = T('2026-10-01T05:00:00Z')

/* ─── Prisma giả: bảng trong bộ nhớ + bộ lọc `where` đủ cho những gì lõi dùng ─── */
const soSanh = (a: any) => (a instanceof Date ? a.getTime() : a)
function khopGiaTri(v: any, dk: any): boolean {
    if (dk === null || typeof dk !== 'object' || dk instanceof Date) return soSanh(v ?? null) === soSanh(dk)
    return Object.entries(dk).every(([toan, x]: [string, any]) => {
        if (toan === 'in') return x.map(soSanh).includes(soSanh(v))
        if (toan === 'notIn') return !x.map(soSanh).includes(soSanh(v))
        if (toan === 'not') return x === null ? v !== null && v !== undefined : soSanh(v) !== soSanh(x)
        if (toan === 'equals') return soSanh(v) === soSanh(x)
        if (toan === 'startsWith') return typeof v === 'string' && v.startsWith(x)
        // so sánh với null trong SQL luôn sai — dòng thiếu ngày không lọt vào khoảng nào
        if (v === null || v === undefined) return false
        if (toan === 'gte') return soSanh(v) >= soSanh(x)
        if (toan === 'lte') return soSanh(v) <= soSanh(x)
        if (toan === 'gt') return soSanh(v) > soSanh(x)
        if (toan === 'lt') return soSanh(v) < soSanh(x)
        throw new Error(`prisma giả chưa biết toán tử ${toan}`)
    })
}
function khop(dong: any, where: any): boolean {
    if (!where) return true
    return Object.entries(where).every(([k, dk]: [string, any]) => {
        if (k === 'OR') return dk.some((w: any) => khop(dong, w))
        if (k === 'AND') return dk.every((w: any) => khop(dong, w))
        if (k === 'NOT') return !khop(dong, dk)
        return khopGiaTri(dong[k], dk)
    })
}
/** `hongBang`: tên model mà mọi lời gọi đều NÉM lỗi (bảng chưa có / cột thiếu). Model không khai = bảng rỗng. */
function giaPrisma(bang: Record<string, any[]>, hongBang: string[] = []) {
    const goi: string[] = []
    const model = (ten: string) => {
        const ds = () => {
            goi.push(ten)
            if (hongBang.includes(ten)) throw new Error(`relation "${ten}" does not exist`)
            return bang[ten] ?? []
        }
        return {
            count: async (a: any = {}) => ds().filter(d => khop(d, a.where)).length,
            findFirst: async (a: any = {}) => ds().find(d => khop(d, a.where)) ?? null,
            findMany: async (a: any = {}) => {
                const kq = ds().filter(d => khop(d, a.where))
                return typeof a.take === 'number' ? kq.slice(0, a.take) : kq
            },
            groupBy: async (a: any) => {
                const dem = new Map<string, number>()
                for (const d of ds().filter(x => khop(x, a.where))) dem.set(d[a.by[0]], (dem.get(d[a.by[0]]) || 0) + 1)
                return [...dem].map(([v, n]) => ({ [a.by[0]]: v, _count: { _all: n } }))
            },
        }
    }
    return { sp: new Proxy({}, { get: (_t, ten: string) => model(ten) }) as any, goi }
}

const viecMau = (x: Partial<ViecCanLam> & { ma: string }): ViecCanLam => ({
    nhom: 'kho', mucDo: 'canhBao', tieuDe: `việc ${x.ma}`, chiTiet: '', soLuong: 1, duongDan: '/', nhanNut: '', ...x,
})
const boViec = (items: ViecCanLam[] = [], khongDocDuoc: string[] = []): KetQuaViecCanLam =>
    ({ items, tongViec: items.length, tongKhan: items.filter(i => i.mucDo === 'khan').length, khongDocDuoc, tinhLuc: BAY_GIO.toISOString() })

const chay = (bang: Record<string, any[]>, them: Partial<Parameters<typeof tinhSoDoQuyTrinh>[1]> = {}, hongBang: string[] = []) => {
    const g = giaPrisma(bang, hongBang)
    return tinhSoDoQuyTrinh(g.sp, { tu: KY.tu, den: KY.den, bayGio: BAY_GIO, viec: boViec(), ...them }).then(kq => ({ kq, goi: g.goi }))
}
const qt = (kq: KetQuaSoDoQuyTrinh, khoa: string): QuyTrinh => kq.quyTrinh.find(q => q.khoa === khoa)!
const kh = (kq: KetQuaSoDoQuyTrinh, quyTrinh: string, khoa: string): KhauQuyTrinh | undefined => qt(kq, quyTrinh).khau.find(k => k.khoa === khoa)

async function main() {
    console.log('\n▶ Sơ đồ quy trình cả cửa hàng\n')

    /* 0 — kỳ */
    {
        const a = kySoDo({}, BAY_GIO)
        ok('0a. Không truyền kỳ ⇒ 7 ngày gần nhất, tính theo NGÀY Việt Nam', a.tuNgay === '2026-11-08' && a.denNgay === '2026-11-15', a)
        ok('0b. Mốc đầu / cuối kỳ là 00:00 và 23:59:59.999 giờ VN', a.tu.toISOString() === '2026-11-07T17:00:00.000Z' && a.den.toISOString() === '2026-11-15T16:59:59.999Z', [a.tu, a.den])
        const b = kySoDo({ tu: '2026-11-01', den: '2027-01-01' }, BAY_GIO)
        ok('0c. `den` ở tương lai ⇒ kéo về hôm nay', b.denNgay === '2026-11-15' && b.tuNgay === '2026-11-01', b)
        const c = kySoDo({ tu: '2026-01-01', den: '2026-11-15' }, BAY_GIO)
        ok(`0d. Kỳ dài hơn ${KY_TOI_DA_NGAY} ngày ⇒ lấy ${KY_TOI_DA_NGAY} ngày CUỐI và trả đúng ngày đã dùng (không cắt ngầm)`, c.tuNgay === '2026-10-16' && c.denNgay === '2026-11-15', c)
        const d = kySoDo({ tu: '2026-11-20', den: '2026-11-10' }, BAY_GIO)
        ok('0e. `tu` sau `den` ⇒ kỳ một ngày, không ra kỳ âm', d.tuNgay === '2026-11-10' && d.denNgay === '2026-11-10', d)
        const e = kySoDo({ tu: '2026-13-45', den: 'hôm qua' }, BAY_GIO)
        ok('0f. Chuỗi hỏng / ngày không tồn tại ⇒ về mặc định, mốc không phải Invalid Date', e.denNgay === '2026-11-15' && e.tuNgay === '2026-11-08' && !isNaN(e.tu.getTime()), e)
        const f = kySoDo({ tu: '2026-02-30', den: '2026-11-15' }, BAY_GIO)
        ok('0g. Ngày 30/02 (JS tự nhảy sang tháng 3) bị coi là hỏng', f.tuNgay === '2026-11-08', f)
        const g = kySoDo({}, T('2026-11-15T17:30:00Z'))
        ok('0h. 00:30 sáng giờ VN đã là ngày mới', g.denNgay === '2026-11-16', g)
    }

    /* 1 — cửa hàng trống */
    {
        const { kq } = await chay({})
        ok('1a. Trả đủ 11 quy trình, đúng thứ tự chuỗi mua → kho → bán → … → nhân sự',
            kq.quyTrinh.map(q => q.khoa).join(',') === 'nhapHang,kho,banHang,banLuuDong,giaoHang,thuTien,hoaDon,soSach,traHang,suaChua,nhanSu', kq.quyTrinh.map(q => q.khoa))
        ok('1b. Bảng nào cũng rỗng ⇒ mọi quy trình `daDung: false` (web gom vào «Chưa dùng»)', kq.quyTrinh.every(q => q.daDung === false), kq.quyTrinh.map(q => [q.khoa, q.daDung]))
        ok('1c. Không khâu nào mang số khác 0 hay màu khác «trong»', kq.quyTrinh.every(q => q.mau === 'trong' && q.khau.every(k => k.so === 0 && k.mau === 'trong')),
            kq.quyTrinh.flatMap(q => q.khau.filter(k => k.so !== 0 || k.mau !== 'trong').map(k => [q.khoa, k.khoa, k.so, k.mau])))
        ok('1d. Không có đơn sàn, không có kênh ⇒ coBanOnline = false; không có gì "không đọc được"', kq.coBanOnline === false && kq.quyTrinh.every(q => q.khongDocDuoc.length === 0))
        ok('1e. Quy trình chưa dùng không vẽ khâu của phần chưa dùng: không Đặt hàng NCC, Chuyến xe, Giao hàng, Sửa chữa, Hoá đơn',
            !kh(kq, 'nhapHang', 'dat-cho-chot') && qt(kq, 'banLuuDong').khau.length === 0 && qt(kq, 'giaoHang').khau.length === 0 && qt(kq, 'suaChua').khau.length === 0 && qt(kq, 'hoaDon').khau.length === 0)
    }

    /* 2 — mua & nhập hàng */
    {
        const po = (status: string, x: any = {}) => ({ id: 'po' + status + Math.random(), status, branchId: 'b1', expectedDate: null, ...x })
        const pn = (x: any = {}) => ({ id: 'pn' + Math.random(), status: 'completed', paymentStatus: 'paid', dueDate: null, branchId: 'b1', transactionDate: null, createdAt: TRONG, ...x })
        const bang = {
            purchaseOrder: [po('draft'), po('pending'), po('confirmed', { expectedDate: T('2026-11-10T00:00:00Z') }), po('shipping', { expectedDate: T('2026-11-20T00:00:00Z') }),
                po('checking'), po('rejected'), po('received'), po('cancelled')],
            importReceipt: [
                pn(), pn({ status: 'partial_return' }), pn({ status: 'returned' }),                    // 3 phiếu đã vào kho trong kỳ
                // HAI phiếu kéo từ phần mềm cũ: nhập máy trong kỳ, CHỨNG TỪ ngoài kỳ ⇒ không tính. Cố ý lệch số với dòng dưới (2 ≠ 1):
                // nếu lõi cắt theo createdAt thì tổng đổi 4 → 5, hai loại không bù trừ cho nhau được
                pn({ createdAt: TRONG, transactionDate: NGOAI }), pn({ createdAt: TRONG, transactionDate: NGOAI }),
                pn({ createdAt: NGOAI, transactionDate: TRONG }),                                        // chứng từ trong kỳ ⇒ tính
                pn({ status: 'draft' }), pn({ status: 'cancelled' }),
                pn({ paymentStatus: 'unpaid', createdAt: NGOAI }), pn({ paymentStatus: 'partial', createdAt: NGOAI, dueDate: T('2026-12-01T00:00:00Z') }),
                pn({ paymentStatus: 'unpaid', status: 'cancelled', createdAt: NGOAI }),                  // phiếu huỷ không còn là nợ
            ],
        }
        const { kq } = await chay(bang, { viec: boViec([viecMau({ ma: 'phieu-nhap-nhap', soLuong: 1, mucDo: 'nhac' })]) })
        const a = kh(kq, 'nhapHang', 'dat-cho-chot'), b = kh(kq, 'nhapHang', 'dat-dang-ve'), c = kh(kq, 'nhapHang', 'dat-cho-kiem')
        ok('2a. Đơn đặt NCC: nháp + chờ duyệt = chờ chốt (vàng); kiểm + kiểm không đạt = chờ kiểm (vàng); đã nhận / đã huỷ không nằm ở khâu nào',
            a?.so === 2 && a.mau === 'vang' && c?.so === 2 && c.mau === 'vang', [a, c])
        ok('2b. Hàng đang về: 2 đơn; có 1 đơn quá ngày hẹn giao ⇒ vàng + dòng ghi chú (không trễ thì chỉ là "đang chạy")',
            b?.so === 2 && b.mau === 'vang' && /1 đơn đã quá ngày hẹn giao/.test(b.ghiChu?.[0] || ''), b)
        const b2 = kh((await chay({ purchaseOrder: [po('shipping', { expectedDate: T('2026-11-20T00:00:00Z') })] })).kq, 'nhapHang', 'dat-dang-ve')
        ok('2c. …im: đơn đang về còn trong hẹn ⇒ màu "đang chạy", không ghi chú', b2?.so === 1 && b2.mau === 'chay' && !b2.ghiChu, b2)
        ok('2d. Phiếu nhập nháp lấy từ «Việc cần làm»', kh(kq, 'nhapHang', 'nhap-nhap')?.so === 1 && kh(kq, 'nhapHang', 'nhap-nhap')?.mau === 'vang')
        ok('2e. Đã nhập kho trong kỳ đếm theo NGÀY CHỨNG TỪ: 3 phiếu tạo trong kỳ + 1 phiếu chứng từ trong kỳ; phiếu nhập máy trong kỳ mà chứng từ ngoài kỳ KHÔNG tính',
            kh(kq, 'nhapHang', 'da-nhap')?.so === 4 && kh(kq, 'nhapHang', 'da-nhap')?.theoKy === true, kh(kq, 'nhapHang', 'da-nhap'))
        const no = kh(kq, 'nhapHang', 'chua-tra-ncc')
        ok('2f. Chưa trả đủ NCC: 2 phiếu (chưa trả + trả một phần), phiếu huỷ không tính; không có việc tới hạn ⇒ "đang chạy"; 1 phiếu chưa có hạn trả',
            no?.so === 2 && no.mau === 'chay' && !no.canhBao && /1 phiếu chưa có hạn trả/.test((no.ghiChu || []).join('|')), no)
        const quaHan = kh((await chay(bang, { viec: boViec([viecMau({ ma: 'han-tra-ncc', mucDo: 'khan', tieuDe: '2 phiếu nhập QUÁ HẠN trả tiền', soLuong: 2 })]) })).kq, 'nhapHang', 'chua-tra-ncc')
        ok('2g. Có việc QUÁ HẠN trả NCC ⇒ đỏ, câu cảnh báo lấy nguyên văn từ «Việc cần làm»; con số vẫn là số phiếu còn nợ',
            quaHan?.mau === 'do' && quaHan.canhBao?.[0] === '2 phiếu nhập QUÁ HẠN trả tiền' && quaHan.so === 2, quaHan)
        const toiHan = kh((await chay(bang, { viec: boViec([viecMau({ ma: 'han-tra-ncc', mucDo: 'canhBao', tieuDe: '1 phiếu nhập tới hạn trả trong 3 ngày' })]) })).kq, 'nhapHang', 'chua-tra-ncc')
        ok('2h. Chỉ TỚI HẠN trong 3 ngày ⇒ vàng, câu nằm ở ghi chú chứ không phải cảnh báo đỏ', toiHan?.mau === 'vang' && !toiHan.canhBao && toiHan.ghiChu?.[0] === '1 phiếu nhập tới hạn trả trong 3 ngày', toiHan)
        const hongHan = kh((await chay(bang, { viec: boViec([], ['Hạn trả NCC']) })).kq, 'nhapHang', 'chua-tra-ncc')
        ok('2i. Không đọc được hạn trả ⇒ vẫn có số phiếu còn nợ nhưng NÓI RÕ chưa biết có quá hạn không',
            hongHan?.so === 2 && /Chưa đọc được hạn trả/.test((hongHan.ghiChu || []).join('|')), hongHan)
        ok('2j. Quy trình mua & nhập: đã dùng; màu gộp = vàng (có đơn chờ chốt / chờ kiểm)', qt(kq, 'nhapHang').daDung === true && qt(kq, 'nhapHang').mau === 'vang')
    }

    /* 3 — kho + «Việc cần làm» */
    {
        const bang = { product: [{ id: 'p1' }], damagedEntry: [{ id: 'h1', loai: 'nhap', conLai: 2, branchId: 'b1' }, { id: 'h2', loai: 'nhap', conLai: 0, branchId: 'b1' }, { id: 'h3', loai: 'xuat', conLai: null, branchId: 'b1' }],
            stockTransfer: [{ id: 's1', status: 'completed', createdAt: TRONG, branchId: 'b1' }, { id: 's2', status: 'completed', createdAt: NGOAI, branchId: 'b1' }] }
        const viec = boViec([viecMau({ ma: 'het-hang', mucDo: 'khan', soLuong: 12 }), viecMau({ ma: 'sap-het-hang', mucDo: 'canhBao', soLuong: 5 })])
        const { kq } = await chay(bang, { viec })
        ok('3a. Hết hàng (việc gấp) ⇒ đỏ 12; sắp hết (cảnh báo) ⇒ vàng 5; tồn âm không có việc ⇒ 0, màu trong',
            kh(kq, 'kho', 'het-hang')?.so === 12 && kh(kq, 'kho', 'het-hang')?.mau === 'do' && kh(kq, 'kho', 'sap-het')?.so === 5 && kh(kq, 'kho', 'sap-het')?.mau === 'vang'
            && kh(kq, 'kho', 'ton-am')?.so === 0 && kh(kq, 'kho', 'ton-am')?.mau === 'trong', qt(kq, 'kho').khau)
        ok('3b. Hàng hư chờ xử lý = lô NHẬP còn số (lô đã xử lý hết và dòng xuất không tính)', kh(kq, 'kho', 'hang-hu')?.so === 1 && kh(kq, 'kho', 'hang-hu')?.mau === 'vang', kh(kq, 'kho', 'hang-hu'))
        ok('3c. Chuyển kho đếm trong kỳ', kh(kq, 'kho', 'chuyen-kho')?.so === 1 && kh(kq, 'kho', 'chuyen-kho')?.mau === 'xanh')
        ok('3d. Kho là các ĐIỂM KIỂM, không phải chuỗi nối tiếp; màu gộp = đỏ', qt(kq, 'kho').kieu === 'diem' && qt(kq, 'kho').mau === 'do')
        const mot = await chay(bang, { viec: boViec([], ['Hàng hết']) })
        ok('3e. Riêng phép đo «Hàng hết» hỏng ⇒ chỉ khâu đó xám + số null, hai khâu kia vẫn là 0 thật',
            kh(mot.kq, 'kho', 'het-hang')?.so === null && kh(mot.kq, 'kho', 'het-hang')?.mau === 'xam' && kh(mot.kq, 'kho', 'sap-het')?.so === 0
            && qt(mot.kq, 'kho').khongDocDuoc.join() === 'Hàng hết', qt(mot.kq, 'kho'))
        const mat = await chay(bang, { viec: null })
        ok('3f. Cả bộ «Việc cần làm» không đọc được ⇒ MỌI khâu lấy từ đó đều xám, không khâu nào ra 0',
            ['het-hang', 'sap-het', 'ton-am'].every(k => kh(mat.kq, 'kho', k)?.so === null && kh(mat.kq, 'kho', k)?.mau === 'xam') && kh(mat.kq, 'kho', 'hang-hu')?.so === 1, qt(mat.kq, 'kho').khau)
        ok('3g. …và màu gộp của kho là xám (chưa được coi là thông) dù khâu đọc được đang vàng? — KHÔNG: vàng nặng hơn xám', qt(mat.kq, 'kho').mau === 'vang', qt(mat.kq, 'kho').mau)
    }

    /* 4 — bán hàng + thu tiền */
    {
        const pb = (x: any = {}) => ({ id: 't' + Math.random(), status: 'completed', channel: 'direct', branchId: 'b1', transactionDate: null, createdAt: TRONG, ...x })
        const bang = {
            transaction: [
                pb(), pb(), pb({ channel: 'van' }), pb({ channel: 'online', status: 'partial' }),       // 4 phiếu đã bán trong kỳ
                // HAI phiếu cũ nhập máy trong kỳ ⇒ không tính (2 ≠ 1 dòng dưới: cắt nhầm theo createdAt là tổng đổi 6 → 7)
                pb({ createdAt: TRONG, transactionDate: NGOAI }), pb({ createdAt: TRONG, transactionDate: NGOAI }),
                pb({ createdAt: NGOAI, transactionDate: TRONG, status: 'partial', channel: 'online' }),  // bán chịu, ngày bán trong kỳ ⇒ tính
                pb({ status: 'voided' }), pb({ status: 'returned' }),
                pb({ status: 'partial', createdAt: NGOAI }),                                             // bán chịu cũ: không thuộc kỳ nhưng VẪN còn nợ
                pb({ branchId: 'b2' }),
            ],
            quotation: [{ id: 'q1', status: 'sent' }],
            salesOrder: [{ id: 'so1', status: 'pending', branchId: 'b1' }, { id: 'so2', status: 'processing', branchId: 'b1' }, { id: 'so3', status: 'completed', branchId: 'b1' }],
            debtEntry: [{ id: 'd1', type: 'payment', createdAt: TRONG }, { id: 'd2', type: 'payment', createdAt: NGOAI }, { id: 'd3', type: 'sale', createdAt: TRONG }],
        }
        const viec = boViec([viecMau({ ma: 'bao-gia-cho', mucDo: 'nhac', soLuong: 1 }), viecMau({ ma: 'khach-no', mucDo: 'canhBao', soLuong: 7 })])
        const { kq } = await chay(bang, { viec })
        const ban = kh(kq, 'banHang', 'phieu-ban')
        ok('4a. Đã bán trong kỳ = 6 phiếu: bán chịu (partial) VẪN là bán, phiếu huỷ / trả hết không tính, cắt theo ngày chứng từ', ban?.so === 6 && ban.mau === 'xanh', ban)
        ok('4b. Dòng chia kênh, kênh nhiều phiếu trước: Tại quầy 3 · Online 2 · Bán lưu động 1', ban?.ghiChu?.[0] === 'Tại quầy 3 · Online 2 · Bán lưu động 1', ban?.ghiChu)
        const motKenh = kh((await chay({ transaction: [pb(), pb()] })).kq, 'banHang', 'phieu-ban')
        ok('4c. …chỉ một kênh ⇒ "Toàn bộ: Tại quầy 2" (không vẽ dòng chia kênh giả)', motKenh?.ghiChu?.[0] === 'Toàn bộ: Tại quầy 2', motKenh?.ghiChu)
        ok('4d. Huỷ / trả cả phiếu trong kỳ = 2, màu trung tính (chỉ để biết)', kh(kq, 'banHang', 'phieu-huy')?.so === 2 && kh(kq, 'banHang', 'phieu-huy')?.mau === 'trong')
        ok('4e. Báo giá chờ chốt (từ việc) vàng; đơn đặt: 1 chờ xử lý (vàng), 1 đang soạn (đang chạy)',
            kh(kq, 'banHang', 'bao-gia')?.so === 1 && kh(kq, 'banHang', 'don-dat-cho')?.so === 1 && kh(kq, 'banHang', 'don-dat-cho')?.mau === 'vang' && kh(kq, 'banHang', 'don-dat-dang-lam')?.mau === 'chay')
        ok('4f. Thu tiền: phiếu bán chịu đếm MỌI NGÀY = 3; khách đang nợ từ việc = 7 (vàng); lượt thu nợ trong kỳ = 1 (chỉ type payment)',
            kh(kq, 'thuTien', 'ban-chiu')?.so === 3 && kh(kq, 'thuTien', 'ban-chiu')?.theoKy === false && kh(kq, 'thuTien', 'khach-no')?.so === 7
            && kh(kq, 'thuTien', 'khach-no')?.mau === 'vang' && kh(kq, 'thuTien', 'thu-no')?.so === 1, qt(kq, 'thuTien').khau)
        const cn = await chay(bang, { viec, branchFilter: { branchId: 'b1' } })
        ok('4g. Người dùng chi nhánh b1 không thấy phiếu của b2: đã bán còn 5', kh(cn.kq, 'banHang', 'phieu-ban')?.so === 5, kh(cn.kq, 'banHang', 'phieu-ban'))
        const khongBaoGia = await chay({ transaction: [pb()] })
        ok('4h. Cửa hàng không dùng báo giá / đơn đặt ⇒ không vẽ hai khâu đó, chuỗi bán chỉ còn Đã bán + Huỷ',
            qt(khongBaoGia.kq, 'banHang').khau.map(k => k.khoa).join(',') === 'phieu-ban,phieu-huy', qt(khongBaoGia.kq, 'banHang').khau.map(k => k.khoa))
    }

    /* 5 — bán lưu động, giao hàng, sửa chữa, nhân sự */
    {
        const bang = {
            salesTrip: [{ id: 'x1', status: 'loading', branchId: 'b1' }, { id: 'x2', status: 'planned', branchId: 'b1' }, { id: 'x3', status: 'active', branchId: 'b1' }, { id: 'x4', status: 'paused', branchId: 'b1' },
                { id: 'x5', status: 'reconciling', branchId: 'b1' }, { id: 'x6', status: 'closed', closedAt: TRONG, branchId: 'b1' }, { id: 'x7', status: 'closed', closedAt: NGOAI, branchId: 'b1' }, { id: 'x8', status: 'cancelled', branchId: 'b1' }],
            shippingOrder: [{ id: 'g1', status: 'preparing', branchId: 'b1' }, { id: 'g2', status: 'in_transit', branchId: 'b1' }, { id: 'g3', status: 'out_for_delivery', branchId: 'b1' }, { id: 'g4', status: 'failed', branchId: 'b1' },
                { id: 'g5', status: 'delivered', deliveredDate: TRONG, branchId: 'b1' }, { id: 'g6', status: 'delivered', deliveredDate: null, branchId: 'b1' }, { id: 'g7', status: 'cancelled', branchId: 'b1' }],
            repair: [{ id: 'r1', status: 'received', branchId: 'b1' }, { id: 'r2', status: 'repairing', branchId: 'b2' }, { id: 'r3', status: 'warranty', branchId: 'b1' }, { id: 'r4', status: 'sent_to_supplier', branchId: 'b1' },
                { id: 'r5', status: 'done', branchId: 'b1' }, { id: 'r6', status: 'replaced', branchId: 'b1' }, { id: 'r7', status: 'returned', updatedAt: TRONG, branchId: 'b1' }, { id: 'r8', status: 'returned', updatedAt: NGOAI, branchId: 'b1' }],
            attendance: [{ id: 'a1', date: T('2026-11-12T00:00:00Z'), checkIn: TRONG }, { id: 'a2', date: T('2026-11-08T00:00:00Z'), checkIn: T('2026-11-08T23:30:00Z') },
                { id: 'a3', date: T('2026-11-12T00:00:00Z'), checkIn: null }, { id: 'a4', date: NGOAI, checkIn: NGOAI }],
            payrollPeriod: [{ id: 'l1', status: 'draft', branchId: 'b1' }, { id: 'l1b', status: 'calculated', branchId: 'b1' }, { id: 'l2', status: 'confirmed', branchId: 'b1' }, { id: 'l3', status: 'paid', paidAt: TRONG, branchId: 'b1' }, { id: 'l4', status: 'paid', paidAt: NGOAI, branchId: 'b1' }],
        }
        const { kq } = await chay(bang, { branchFilter: { branchId: 'b1' } })
        ok('5a. Chuyến xe: xếp hàng 2 (kể cả mã cũ `planned`), đang bán 2 (đang chạy + tạm nghỉ), chờ đối chiếu 1 (vàng), chốt trong kỳ 1; chuyến huỷ không tính',
            qt(kq, 'banLuuDong').khau.map(k => k.so).join(',') === '2,2,1,1' && kh(kq, 'banLuuDong', 'xe-doi-chieu')?.mau === 'vang' && kh(kq, 'banLuuDong', 'xe-dang-ban')?.mau === 'chay', qt(kq, 'banLuuDong').khau)
        ok('5b. Giao hàng: chờ soạn 1, đang giao 2, thất bại 1 (vàng), giao xong trong kỳ 1 (đơn "delivered" thiếu ngày giao KHÔNG tự rơi vào kỳ)',
            qt(kq, 'giaoHang').khau.map(k => k.so).join(',') === '1,2,1,1' && kh(kq, 'giaoHang', 'giao-that-bai')?.mau === 'vang', qt(kq, 'giaoHang').khau)
        ok('5c. Sửa chữa: mới nhận 1 · đang sửa 2 · gửi NCC 1 · chờ trả khách 2 (xong + đổi mới) · đã trả trong kỳ 1',
            qt(kq, 'suaChua').khau.map(k => k.so).join(',') === '1,2,1,2,1', qt(kq, 'suaChua').khau.map(k => [k.khoa, k.so]))
        ok('5d. Sửa chữa KHÔNG lọc chi nhánh (màn Sửa Chữa cũng không lọc): phiếu của b2 vẫn đếm dù người xem thuộc b1', kh(kq, 'suaChua', 'sua-dang-lam')?.so === 2)
        ok('5e. Sửa chữa là quy trình PHỤ, vẽ thành chuỗi; có máy mới nhận / chờ trả ⇒ vàng', qt(kq, 'suaChua').nhom === 'phu' && qt(kq, 'suaChua').kieu === 'chuoi' && qt(kq, 'suaChua').mau === 'vang')
        ok('5f. Chấm công cắt theo GIỜ VÀO CA: ca 06:30 sáng 09/11 giờ VN (cột date ghi 08/11) vẫn thuộc kỳ 09–15/11; ca thiếu giờ vào thì theo cột date ⇒ 3 lượt',
            kh(kq, 'nhanSu', 'cham-cong')?.so === 3, kh(kq, 'nhanSu', 'cham-cong'))
        ok('5g. Bảng lương: chưa chốt 2 = nháp + ĐÃ TÍNH (vàng), đã chốt chưa trả 1 (vàng), đã trả trong kỳ 1',
            kh(kq, 'nhanSu', 'luong-nhap')?.so === 2 && kh(kq, 'nhanSu', 'luong-cho-tra')?.so === 1 && kh(kq, 'nhanSu', 'luong-da-tra')?.so === 1)
    }

    /* 6 — hoá đơn điện tử */
    {
        const hd = (x: any = {}) => ({ id: 'e' + Math.random(), status: 'SENT', transactionId: 't1', createdAt: TRONG, branchId: 'b1', ...x })
        const bang = {
            transaction: ['t1', 't2', 't3', 't4', 't5'].map(id => ({ id, status: id === 't4' ? 'voided' : 'completed', channel: 'online', createdAt: TRONG, transactionDate: null, branchId: 'b1' })),
            eInvoice: [
                hd({ transactionId: 't1', status: 'ERROR' }), hd({ transactionId: 't1', status: 'SENT' }),                   // lỗi rồi xuất lại được ⇒ KHÔNG còn là lỗi
                hd({ transactionId: 't2', status: 'ERROR' }), hd({ transactionId: 't2', status: 'ERROR' }),                  // lỗi hai lần, chưa có tờ nào ⇒ 1 PHIẾU
                hd({ transactionId: 't3', status: 'ERROR', createdAt: T('2026-09-01T00:00:00Z') }),                          // lỗi cũ hơn 30 ngày ⇒ không soi
                hd({ transactionId: 't4', status: 'ERROR' }),                                                                // phiếu đã huỷ ⇒ không cần hoá đơn nữa
                hd({ transactionId: null, status: 'ERROR' }),                                                                // hoá đơn lập tay không gắn phiếu
                hd({ transactionId: 't5', status: 'DRAFT' }), hd({ transactionId: 't5', status: 'SENT', createdAt: NGOAI }),
            ],
        }
        const r = await demPhieuXuatHoaDonLoi(giaPrisma(bang).sp, BAY_GIO)
        ok('6a. Xuất lỗi chưa xuất lại = 1 phiếu: đã xuất lại được, lỗi quá 30 ngày, phiếu đã huỷ, hoá đơn không gắn phiếu đều KHÔNG tính; hai lần lỗi của một phiếu đếm một', r.so === 1 && !r.chamTran, r)
        const { kq } = await chay(bang, { hangDoiHoaDon: async () => 9 })
        ok('6b. Chuỗi hoá đơn: chờ xuất 9 (vàng, từ hàng đợi HĐĐT) → lập dở 1 (vàng) → lỗi 1 (đỏ) → đã phát hành trong kỳ 1',
            qt(kq, 'hoaDon').khau.map(k => `${k.khoa}:${k.so}:${k.mau}`).join(' ') === 'hd-cho-xuat:9:vang hd-lap-do:1:vang hd-loi:1:do hd-da-gui:1:xanh', qt(kq, 'hoaDon').khau.map(k => `${k.khoa}:${k.so}:${k.mau}`))
        const khongCauHinh = await chay(bang)
        ok('6c. Chưa cấu hình nhà cung cấp HĐĐT (route không bơm hàng đợi) ⇒ KHÔNG vẽ khâu «Chờ xuất», không bịa số 0', !kh(khongCauHinh.kq, 'hoaDon', 'hd-cho-xuat') && !!kh(khongCauHinh.kq, 'hoaDon', 'hd-loi'))
        const hongDoi = await chay(bang, { hangDoiHoaDon: async () => { throw new Error('bảng thiếu cột') } })
        ok('6d. Hàng đợi đọc hỏng ⇒ khâu «Chờ xuất» xám + số null, tên phép đo vào khongDocDuoc; các khâu khác vẫn có số',
            kh(hongDoi.kq, 'hoaDon', 'hd-cho-xuat')?.so === null && kh(hongDoi.kq, 'hoaDon', 'hd-cho-xuat')?.mau === 'xam' && qt(hongDoi.kq, 'hoaDon').khongDocDuoc.includes('Hàng đợi hoá đơn') && kh(hongDoi.kq, 'hoaDon', 'hd-loi')?.so === 1)
        const sach = await chay({ transaction: bang.transaction, eInvoice: [hd()] }, { hangDoiHoaDon: async () => 0 })
        ok('6e. …im: mọi phiếu đã có hoá đơn ⇒ chờ xuất 0, lỗi 0, màu gộp xanh', kh(sach.kq, 'hoaDon', 'hd-loi')?.so === 0 && qt(sach.kq, 'hoaDon').mau === 'xanh', qt(sach.kq, 'hoaDon'))
        const nhieu = await demPhieuXuatHoaDonLoi(giaPrisma({ transaction: [], eInvoice: Array.from({ length: 2000 }, (_, i) => hd({ transactionId: 'x' + i, status: 'ERROR' })) }).sp, BAY_GIO)
        ok('6f. Chạm trần 2.000 lần lỗi ⇒ báo chamTran (không để con số cắt ngầm thành kết luận)', nhieu.chamTran === true, nhieu)
    }

    /* 7 — sổ sách & quỹ */
    {
        const bang = (loaiHinh: string, tuGhi = true) => ({
            storeSettings: [{ id: 's', businessType: loaiHinh, autoCreateJournalEntries: tuGhi }],
            expense: [{ id: 'c1', status: 'pending', date: NGOAI, branchId: 'b1', category: DANH_MUC_SO_QUY_KV }, { id: 'c2', status: 'pending', date: TRONG, branchId: 'b1', category: 'Điện nước' }, { id: 'c3', status: 'active', date: TRONG, branchId: 'b1', category: DANH_MUC_SO_QUY_KV },
                { id: 'c4', status: 'active', date: NGOAI, branchId: 'b1' }, { id: 'c5', status: 'cancelled', date: TRONG, branchId: 'b1' }],
            bankTransaction: [{ id: 'k1' }],
        })
        const viec = boViec([viecMau({ ma: 'sao-ke-chua-doi-soat', soLuong: 4 }), viecMau({ ma: 'don-chua-vao-so', mucDo: 'khan', soLuong: 3 })])
        const cty = await chay(bang('company'), { viec })
        ok('7a. Khoản chi chờ duyệt đếm MỌI NGÀY = 2 (vàng); đã ghi chi trong kỳ = 1; khoản huỷ không tính',
            kh(cty.kq, 'soSach', 'chi-cho-duyet')?.so === 2 && kh(cty.kq, 'soSach', 'chi-cho-duyet')?.mau === 'vang' && kh(cty.kq, 'soSach', 'chi-da-ghi')?.so === 1)
        ok('7a2. Trong hàng chờ có 1 dòng sổ quỹ kéo từ KiotViet ⇒ ghi rõ (dòng sổ quỹ ĐÃ duyệt không tính); không có dòng nào thì không ghi chú',
            kh(cty.kq, 'soSach', 'chi-cho-duyet')?.ghiChu?.[0] === '1 dòng là sổ quỹ kéo từ KiotViet'
            && !kh((await chay({ expense: [{ id: 'c', status: 'pending', date: TRONG, category: 'Điện nước' }] })).kq, 'soSach', 'chi-cho-duyet')?.ghiChu, kh(cty.kq, 'soSach', 'chi-cho-duyet'))
        ok('7b. Công ty: phiếu bán chưa vào sổ lấy từ việc ⇒ 3, đỏ; sao kê chưa đối soát 4, vàng',
            kh(cty.kq, 'soSach', 'chua-vao-so')?.so === 3 && kh(cty.kq, 'soSach', 'chua-vao-so')?.mau === 'do' && !kh(cty.kq, 'soSach', 'chua-vao-so')?.khongApDung && kh(cty.kq, 'soSach', 'sao-ke')?.so === 4)
        const ho = await chay(bang('household'), { viec: boViec() })
        ok('7c. Hộ kinh doanh ⇒ khâu sổ kép ghi rõ KHÔNG ÁP DỤNG (không để số 0 bị hiểu là "đã soát, không thiếu")',
            /Hộ \/ cá nhân/.test(kh(ho.kq, 'soSach', 'chua-vao-so')?.khongApDung || ''), kh(ho.kq, 'soSach', 'chua-vao-so'))
        const tat = await chay(bang('company', false), { viec: boViec() })
        ok('7d. Cửa hàng tắt ghi sổ tự động ⇒ cũng không áp dụng, nói đúng lý do', /tắt ghi sổ/.test(kh(tat.kq, 'soSach', 'chua-vao-so')?.khongApDung || ''))
        ok('7e. Khâu không áp dụng không kéo màu gộp: quy trình chỉ còn vàng vì khoản chi chờ duyệt', qt(ho.kq, 'soSach').mau === 'vang', qt(ho.kq, 'soSach').mau)
        const khongSaoKe = await chay({ ...bang('company'), bankTransaction: [] }, { viec })
        ok('7f. Cửa hàng chưa từng nhập sao kê ⇒ không vẽ khâu sao kê', !kh(khongSaoKe.kq, 'soSach', 'sao-ke'))
        const trung = await chay({ ...bang('company'), importReceipt: [{ id: 'pn', status: 'completed', paymentStatus: 'paid', createdAt: NGOAI, transactionDate: null }] },
            { viec: boViec([viecMau({ ma: 'trung-so-hoa-don', mucDo: 'khan', soLuong: 2 })]) })
        ok('7g. Số hoá đơn nhập bị trùng (việc gấp) có chỗ trên sơ đồ ⇒ đỏ 2; cửa hàng chưa có phiếu nhập thì không vẽ khâu này',
            kh(trung.kq, 'soSach', 'trung-so-hd')?.so === 2 && kh(trung.kq, 'soSach', 'trung-so-hd')?.mau === 'do' && !kh(cty.kq, 'soSach', 'trung-so-hd'), kh(trung.kq, 'soSach', 'trung-so-hd'))
    }

    /* 8 — trả hàng + bán online */
    {
        const viec = boViec([
            viecMau({ ma: 'vu-tra-chua-khieu-nai', mucDo: 'khan', soLuong: 2 }), viecMau({ ma: 'khieu-nai-thua', mucDo: 'canhBao', soLuong: 1 }),
            viecMau({ ma: 'hang-hoan-chua-nhan', mucDo: 'nhac', soLuong: 6 }),
        ])
        const san = await chay({ onlineOrder: [{ id: 'o1' }], returnOrder: [{ id: 'rt1', createdAt: TRONG }, { id: 'rt2', createdAt: NGOAI },
            { id: 'rt3', code: 'RT-0003', status: 'cancelled', createdAt: TRONG }, { id: 'gg1', code: 'GG-0001', status: 'completed', createdAt: TRONG }] }, { viec })
        ok('8a. Cửa hàng có đơn sàn ⇒ coBanOnline; vụ trả chưa khiếu nại 2 (đỏ), khiếu nại thua 1 (vàng)',
            san.kq.coBanOnline === true && kh(san.kq, 'traHang', 'tra-chua-khieu-nai')?.mau === 'do' && kh(san.kq, 'traHang', 'tra-khieu-nai-thua')?.mau === 'vang', qt(san.kq, 'traHang').khau)
        ok('8b. Hàng hoàn đang về mức "nhắc" ⇒ màu đang chạy (việc của ĐVVC), chưa phải việc của cửa hàng', kh(san.kq, 'traHang', 'tra-hang-dang-ve')?.so === 6 && kh(san.kq, 'traHang', 'tra-hang-dang-ve')?.mau === 'chay')
        const lau = await chay({ onlineOrder: [{ id: 'o1' }] }, { viec: boViec([viecMau({ ma: 'hang-hoan-chua-nhan', mucDo: 'canhBao', soLuong: 6, tieuDe: '6 kiện hàng hoàn chưa thấy video mở hàng — 2 kiện quá 14 ngày' })]) })
        ok('8c. …có kiện quá 14 ngày (việc lên mức cảnh báo) ⇒ vàng + câu của «Việc cần làm»',
            kh(lau.kq, 'traHang', 'tra-hang-dang-ve')?.mau === 'vang' && /quá 14 ngày/.test(kh(lau.kq, 'traHang', 'tra-hang-dang-ve')?.ghiChu?.[0] || ''))
        ok('8d. Phiếu trả lập trong kỳ = 1 (không đếm phiếu đã huỷ, phiếu giảm giá sau bán), màu TRUNG TÍNH (con số gộp không nói được xong hay chưa)', kh(san.kq, 'traHang', 'tra-trong-ky')?.so === 1 && kh(san.kq, 'traHang', 'tra-trong-ky')?.mau === 'trong')
        const quay = await chay({ returnOrder: [{ id: 'rt1', createdAt: TRONG }] }, { viec })
        ok('8e. Cửa hàng KHÔNG có đơn sàn ⇒ không vẽ các khâu vụ trả trên sàn, chỉ còn phiếu trả tại cửa hàng; coBanOnline = false',
            quay.kq.coBanOnline === false && qt(quay.kq, 'traHang').khau.map(k => k.khoa).join() === 'tra-trong-ky', qt(quay.kq, 'traHang').khau.map(k => k.khoa))
        const coKenh = await chay({ onlineChannel: [{ id: 'k1' }] })
        ok('8f. Mới nối kênh, chưa có đơn nào ⇒ vẫn là cửa hàng có bán online', coKenh.kq.coBanOnline === true)
    }

    /* 9 — đọc hỏng ≠ 0, ở mức bảng */
    {
        const day = { transaction: [{ id: 't1', status: 'completed', channel: 'direct', createdAt: TRONG, transactionDate: null }], repair: [{ id: 'r1', status: 'received' }], product: [{ id: 'p' }] }
        const { kq } = await chay(day, {}, ['repair', 'importReceipt'])
        ok('9a. Bảng Repair không đọc được ⇒ quy trình sửa chữa `daDung: null` + tên phép đo, KHÔNG phải "chưa dùng"', qt(kq, 'suaChua').daDung === null && qt(kq, 'suaChua').khongDocDuoc.includes('Phiếu sửa chữa'), qt(kq, 'suaChua'))
        ok('9b. Bảng phiếu nhập hỏng ⇒ «Đã nhập kho» và «Chưa trả NCC» số null + xám; không khâu nào của quy trình ra 0 giả',
            kh(kq, 'nhapHang', 'da-nhap')?.so === null && kh(kq, 'nhapHang', 'da-nhap')?.mau === 'xam' && kh(kq, 'nhapHang', 'chua-tra-ncc')?.so === null && qt(kq, 'nhapHang').daDung === null, qt(kq, 'nhapHang'))
        ok('9c. Quy trình khác không bị vạ lây: bán hàng vẫn đếm đủ 1 phiếu', kh(kq, 'banHang', 'phieu-ban')?.so === 1 && qt(kq, 'banHang').khongDocDuoc.length === 0)
        ok('9d. Màu gộp: xám đứng TRÊN đang chạy / xanh (còn khâu chưa đọc được thì chưa được coi là thông) nhưng DƯỚI vàng / đỏ',
            mauCuaQuyTrinh([{ mau: 'xanh' }, { mau: 'xam' }, { mau: 'chay' }]) === 'xam' && mauCuaQuyTrinh([{ mau: 'xam' }, { mau: 'vang' }]) === 'vang'
            && mauCuaQuyTrinh([{ mau: 'do' }, { mau: 'xam' }]) === 'do' && mauCuaQuyTrinh([]) === 'trong' && mauCuaQuyTrinh([{ mau: 'do', khongApDung: 'x' }, { mau: 'xanh' }]) === 'xanh')
        const hongDonSan = await chay({}, {}, ['onlineOrder', 'onlineChannel'])
        ok('9e. Không đọc được bảng đơn sàn lẫn kênh ⇒ coBanOnline = null (web không được tự kết luận "không bán online")', hongDonSan.kq.coBanOnline === null, hongDonSan.kq.coBanOnline)
    }

    /* 10 — khoá chung với lib/viecCanLam */
    {
        const nguon = fs.readFileSync(path.resolve(__dirname, '../src/lib/viecCanLam.ts'), 'utf8')
        const thieuMa = Object.keys(PHEP_DO_CUA_VIEC).filter(ma => !nguon.includes(`ma: '${ma}'`))
        ok('10a. Mọi mã việc sơ đồ dùng đều còn trong lib/viecCanLam.ts', thieuMa.length === 0, thieuMa)
        const thieuTen = [...new Set(Object.values(PHEP_DO_CUA_VIEC))].filter(ten => !nguon.includes(`doAn('${ten}'`))
        ok('10c. Danh mục sổ quỹ KiotViet đúng chuỗi mà đồng bộ KiotViet đang ghi',
            fs.readFileSync(path.resolve(__dirname, '../src/services/kiotvietSync.ts'), 'utf8').includes(`category: '${DANH_MUC_SO_QUY_KV}'`))
        ok('10b. Mọi TÊN PHÉP ĐO sơ đồ dùng đều đúng tên viecCanLam ghi vào khongDocDuoc (lệch tên là đọc hỏng bị coi thành 0)', thieuTen.length === 0, thieuTen)
    }

    /* 10d — việc không khâu nào vẽ thì phải lộ ra ở viecKhac, không rơi im lặng */
    {
        const viec = boViec([
            viecMau({ ma: 'het-hang', mucDo: 'khan', soLuong: 3 }),                       // có khâu ⇒ không vào viecKhac
            viecMau({ ma: 'don-san-cho', mucDo: 'khan', soLuong: 9 }),                    // nằm ở làn đơn online của web
            viecMau({ ma: 'sua-chua-mo', mucDo: 'nhac', soLuong: 4 }),                    // đã vẽ thành các khâu sửa chữa
            viecMau({ ma: 'viec-moi-toanh', mucDo: 'canhBao', soLuong: 1, tieuDe: 'Một loại việc mới', duongDan: '/dashboard-moi' }),
        ])
        const { kq } = await chay({ product: [{ id: 'p' }] }, { viec })
        ok('10d. Loại việc mới chưa có khâu ⇒ nằm trong viecKhac (kèm tiêu đề, mức, đường dẫn); việc đã có chỗ thì không lặp lại',
            kq.viecKhac.length === 1 && kq.viecKhac[0].ma === 'viec-moi-toanh' && kq.viecKhac[0].duongDan === '/dashboard-moi' && kq.viecKhac[0].mucDo === 'canhBao', kq.viecKhac)
        ok('10e. Bộ việc không đọc được ⇒ viecKhac rỗng (không bịa), còn các khâu thì xám', (await chay({}, { viec: null })).kq.viecKhac.length === 0)
    }

    /* 10f — hai việc hoá đơn điện tử (04/12/2026): có khâu thì không lặp, KHÔNG có khâu thì phải lộ ra ở viecKhac */
    {
        const viec = boViec([
            viecMau({ ma: 'hddt-cho-xuat', nhom: 'thue', mucDo: 'canhBao', soLuong: 9 }),
            viecMau({ ma: 'hddt-loi', nhom: 'thue', mucDo: 'khan', soLuong: 1 }),
        ])
        const coHoaDon = { transaction: [{ id: 't1', status: 'completed', channel: 'online', createdAt: TRONG, transactionDate: null }],
            eInvoice: [{ id: 'e1', status: 'SENT', transactionId: 't1', createdAt: TRONG }] }
        const du = await chay(coHoaDon, { viec, hangDoiHoaDon: async () => 9 })
        ok('10f. Quy trình hoá đơn vẽ đủ khâu «Chờ xuất» + «Xuất lỗi» ⇒ hai việc hddt-* KHÔNG lặp lại ở viecKhac',
            !!kh(du.kq, 'hoaDon', 'hd-cho-xuat') && !!kh(du.kq, 'hoaDon', 'hd-loi') && !du.kq.viecKhac.some(v => v.ma.startsWith('hddt-')), du.kq.viecKhac)
        const chuaCoTo = await chay({ transaction: coHoaDon.transaction }, { viec, hangDoiHoaDon: async () => 9 })
        ok('10g. Có cấu hình + phiếu chờ xuất nhưng CHƯA có tờ hoá đơn nào (quy trình không vẽ khâu) ⇒ cả hai việc nằm ở viecKhac, không mất im lặng',
            qt(chuaCoTo.kq, 'hoaDon').khau.length === 0 && ['hddt-cho-xuat', 'hddt-loi'].every(ma => chuaCoTo.kq.viecKhac.some(v => v.ma === ma)), chuaCoTo.kq.viecKhac)
        const khongHangDoi = await chay(coHoaDon, { viec })
        ok('10h. Có tờ hoá đơn nhưng route không bơm hàng đợi (khâu «Chờ xuất» không vẽ) ⇒ chỉ hddt-cho-xuat rơi sang viecKhac, hddt-loi đã có khâu',
            khongHangDoi.kq.viecKhac.map(v => v.ma).join() === 'hddt-cho-xuat', khongHangDoi.kq.viecKhac)
        const nguon = fs.readFileSync(path.resolve(__dirname, '../src/lib/viecCanLam.ts'), 'utf8')
        const thieu = [...VIEC_DA_CO_CHO, ...Object.values(VIEC_CUA_KHAU_HOA_DON)].filter(ma => !nguon.includes(`ma: '${ma}'`))
        ok('10i. Mã việc mà sơ đồ coi là "đã có chỗ" đều còn trong lib/viecCanLam.ts (đổi mã bên đó mà quên bên này là việc bị lặp)', thieu.length === 0, thieu)
    }

    /* 11 — hình dạng trả về mà web dựa vào */
    {
        const { kq } = await chay({ product: [{ id: 'p' }], transaction: [{ id: 't', status: 'completed', channel: 'direct', createdAt: TRONG, transactionDate: null }] })
        const tatCa = kq.quyTrinh.flatMap(q => q.khau)
        ok('11a. Khâu nào cũng có khoá, tên, đường dẫn bắt đầu bằng "/", và cờ theoKy', tatCa.every(k => k.khoa && k.ten && k.duongDan.startsWith('/') && typeof k.theoKy === 'boolean'))
        ok('11b. Khoá khâu không trùng nhau trong cùng một quy trình', kq.quyTrinh.every(q => new Set(q.khau.map(k => k.khoa)).size === q.khau.length))
        ok('11c. Số null luôn đi với màu xám, và ngược lại', tatCa.every(k => (k.so === null) === (k.mau === 'xam')))
        ok('11d. Chuỗi chính 8 quy trình, phụ 3 quy trình', kq.quyTrinh.filter(q => q.nhom === 'chinh').length === 8 && kq.quyTrinh.filter(q => q.nhom === 'phu').length === 3)
    }

    console.log(`\n${hong ? '✗' : '✓'} ${dat} đạt, ${hong} hỏng\n`)
    process.exit(hong ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
