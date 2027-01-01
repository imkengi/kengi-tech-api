/**
 * Bộ soát THUẾ CỦA HÀNG KHÁCH TRẢ — npx tsx scripts/check-hang-tra-thue.ts (31/12/2026)
 *
 * Luật: ngày bán giữ nguyên doanh thu, ngày khách trả mới trừ. Công ty đã xuất hoá đơn thì chỉ hoá đơn điều chỉnh mới làm giảm doanh thu, ở kỳ của chính tờ
 * đó. Trừ thiếu là nộp thừa, trừ hai lần là khai thiếu, nên mỗi ca có một phiếu phải trừ và một phiếu KHÔNG được trừ. Chạy các tuyến thật của routes/tax trên
 * CSDL giả có trạng thái; mọi số đều bịa.
 */
import taxRouter from '../src/routes/tax'
import { bangKeBanRa } from '../src/lib/bangKeGtgt'
import { docChenhMii } from '../src/lib/chenhHoaDonMii'
import { hangTraKhiKhai, hoaDonDieuChinhCua, lechKyHangTra, tienLechKy, xepTheoHoaDon } from '../src/lib/hangTraVaHoaDon'
import { hangTraTrongKy } from '../src/lib/hangTraTrongKy'
import { boTraHetKhongPhieu } from '../src/lib/traHangPhieu'
import { tienHoanKhach } from '../src/lib/tienHoanKhach'
import { tinhToKhaiGtgt } from '../src/lib/toKhaiGtgt'
import { mocNgayLoc } from '../src/lib/vnTime'
import { csdlGia } from './gia-csdl'
import { phieuTraGia, sqlHangTra } from './gia-hang-tra'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet)?.slice(0, 900) : ''}`)
}
type O = Record<string, any>
const k = 1000, tr = 1_000_000
/** 10 giờ sáng giờ VN của một ngày 'MM-DD' (năm 2026) */
const luc = (ngay: string) => new Date(`2026-${ngay}T03:00:00Z`)
const T12 = { startDate: mocNgayLoc('2026-12-01', 'dau'), endDate: mocNgayLoc('2026-12-31', 'cuoi'), tuNgay: '2026-12-01', denNgay: '2026-12-31' }
const ma = (ds: any[]) => ds.map(x => x.ma ?? x.id).sort().join()

const ban = (id: string, ngay: string, total: number, them: O = {}) => ({
    id, receiptNumber: `HD-${id}`, status: 'completed', total, tax: them.tax ?? 0, subtotal: total - (them.tax ?? 0) + (them.discount ?? 0), discount: 0, discountType: 'fixed',
    transactionDate: luc(ngay), createdAt: luc(ngay), returnedAt: null, branchId: 'cn1', customerName: 'Khách lẻ', vatStatus: 'none', notes: null, revisionOfId: null, ...them,
})
/** Dòng hàng: mặc định một dòng bằng cả phiếu */
const dong = (t: O, productId = 'sp1', quantity = 1, them: O = {}) => ({
    id: `d-${t.id}-${productId}`, transactionId: t.id, productId, productName: `Hàng ${productId}`, sku: productId.toUpperCase(), quantity, baseQuantity: quantity, unitPrice: t.subtotal / quantity, discount: 0, lineTotal: t.subtotal, ...them,
})
const to = (id: string, t: O, ngay: string, total: number, them: O = {}) => ({
    id, transactionId: t.id, invoiceType: 'SALE', status: 'SENT', invoiceNumber: id.toUpperCase(), invoiceSymbol: 'C26T', invoiceDate: `2026-${ngay}`, issuedAt: luc(ngay), createdAt: luc(ngay),
    totalAmount: total, vatAmount: total / 11, totalBeforeVat: total - total / 11, adjustReturnCode: null, notes: null, buyerName: 'Khách lẻ', ...them,
})

interface Kho { loaiHinh?: string; ban?: O[]; dong?: O[]; tra?: O[]; hoaDon?: O[]; coBangHoaDon?: boolean; them?: Record<string, O[]> }
function moKho(o: Kho) {
    const phieuTra = (o.tra || []).map(({ items, ...r }) => ({ branchId: 'cn1', ...r }))
    const db: ReturnType<typeof csdlGia> = csdlGia({
        storeSettings: o.loaiHinh ? [{ id: 'default', businessType: o.loaiHinh }] : [], taxConfig: [{ id: 'tc', isDefault: true, rate: 10, status: 'active' }], branch: [{ id: 'cn1', isMainBranch: true }, { id: 'cn2' }],
        product: ['sp1', 'sp2'].map((id, i) => ({ id, name: `Hàng ${id}`, sku: id.toUpperCase(), baseUnit: 'cái', costPrice: 60 * k, stock: 0, categoryId: `nhom${i + 1}` })), category: [{ id: 'nhom1', name: 'Nồi' }, { id: 'nhom2', name: 'Chảo' }],
        transaction: o.ban || [], transactionItem: o.dong || (o.ban || []).map(t => dong(t)), returnOrder: phieuTra,
        returnItem: (o.tra || []).flatMap(r => r.items.map((i: O, n: number) => ({ id: `${r.id}-${n}`, returnOrderId: r.id, condition: null, ...i }))),
        eInvoice: o.hoaDon || [], eInvoiceItem: (o.hoaDon || []).map(h => ({ id: `ei-${h.id}`, eInvoiceId: h.id, vatRate: 10, amount: h.totalBeforeVat, vatAmount: h.vatAmount })), ...o.them,
    }, {
        sql: (cau, ts) => sqlHangTra(cau, ts, { phieuBan: db.bang('transaction'), phieuTra: db.bang('returnOrder').filter(r => ['completed', 'refunded', 'exchanged'].includes(r.status)), hoaDon: o.coBangHoaDon === false ? undefined : db.bang('eInvoice') })
            // Các bảng tạo lười khác (trả NCC, phí sàn giữ lại, hoá đơn phí sàn…) coi như chưa có
            ?? (/to_regclass/.test(cau) ? [{ co: false }] : undefined),
    })
    return db
}
async function goi(db: ReturnType<typeof csdlGia>, method: string, duong: string, o: { query?: O; body?: O; params?: O; user?: O } = {}) {
    const buoc: Function[] = (taxRouter as any).stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []
    if (!buoc.length) throw new Error(`không thấy tuyến ${method} ${duong}`)
    const req: any = { params: o.params ?? {}, query: o.query ?? {}, body: o.body, headers: {}, method: method.toUpperCase(), storePrisma: db.prisma, user: { userId: 'chu', role: 'admin', isMainBranch: true, ...o.user } }
    const res: any = { ma: 200, than: null, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    const log = console.log
    console.log = () => { }
    try { for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break } } finally { console.log = log }   // bỏ authMiddleware
    return { ma: res.ma as number, d: res.than as any }
}
const lapTo = async (db: ReturnType<typeof csdlGia>, than: O = {}) => (await goi(db, 'post', '/declarations', { body: { taxCode: '0', companyName: 'Cửa hàng thử', periodType: 'month', year: 2026, month: 12, ...than } })).d

/** Công ty: mỗi phiếu là một tình huống hoá đơn khác nhau. Tiền gồm VAT 10%. */
function congTy(coBangHoaDon = true) {
    const vat = (tien: number) => ({ tax: tien / 11 })
    const b1 = ban('1', '12-05', 1100 * k, { ...vat(1100 * k), vatStatus: 'issued' }), b2 = ban('2', '12-06', 550 * k, vat(550 * k)), b3 = ban('3', '11-20', 330 * k, vat(330 * k)), b4 = ban('4', '12-07', 440 * k, { ...vat(440 * k), vatStatus: 'issued' })
    const b6 = ban('6', '12-08', 220 * k, { ...vat(220 * k), status: 'returned', returnedAt: luc('12-15'), vatStatus: 'issued' }), b7 = ban('7', '11-10', 770 * k, { ...vat(770 * k), vatStatus: 'issued' }), b8 = ban('8', '11-12', 880 * k, { ...vat(880 * k), vatStatus: 'issued' })
    return moKho({
        loaiHinh: 'company', ban: [b1, b2, b3, b4, b6, b7, b8], coBangHoaDon,
        tra: [
            phieuTraGia('RT-1', b1, luc('12-10'), 110 * k), phieuTraGia('RT-2', b2, luc('12-11'), 55 * k), phieuTraGia('RT-3', b3, luc('12-12'), 33 * k), phieuTraGia('RT-4', b4, luc('12-13'), 44 * k),
            phieuTraGia('RT-5', null, luc('12-14'), 22 * k), phieuTraGia('RT-7A', b7, luc('11-15'), 77 * k), phieuTraGia('RT-7B', b7, luc('11-16'), 77 * k), phieuTraGia('RT-8', b8, luc('11-17'), 88 * k),
        ],
        hoaDon: [
            to('h1', b1, '12-05', 1100 * k), to('h1d', b1, '12-12', -110 * k, { invoiceType: 'ADJUSTMENT', adjustReturnCode: 'RT-1' }), to('h4', b4, '12-07', 440 * k), to('h6', b6, '12-08', 220 * k), to('h7', b7, '11-10', 770 * k),
            to('h7d', b7, '12-03', -154 * k, { invoiceType: 'ADJUSTMENT', notes: 'Khách trả hàng (RT-7A, RT-7B)' }), to('h8', b8, '11-12', 880 * k), to('h8t', b8, '12-04', 88 * k, { invoiceType: 'RETURN' }),
        ],
    })
}

async function main() {
    // ═══ 1. Xếp hàng trả theo hoá đơn ═══
    {
        const db = congTy(), { phieu } = await hangTraTrongKy(db.prisma, T12.startDate, T12.endDate), x = await xepTheoHoaDon(db.prisma, phieu)
        dung('hàng trả trong tháng: 6 khoản, gồm phiếu trả hết đời cũ không có phiếu trả', ma(phieu) === 'HD-6,RT-1,RT-2,RT-3,RT-4,RT-5', phieu)
        dung('đơn không có hoá đơn ⇒ trừ theo phiếu trả', ma(x.khongHoaDon) === 'RT-2,RT-3', x.khongHoaDon); dung('đã có tờ điều chỉnh ⇒ tờ đó trừ rồi', ma(x.daDieuChinh) === 'RT-1', x.daDieuChinh)
        dung('có hoá đơn, chưa có tờ điều chỉnh ⇒ chờ; trả hết đời cũ không có phiếu trả cũng là chờ', ma(x.choDieuChinh) === 'HD-6,RT-4', x.choDieuChinh)
        dung('phiếu trả không tìm thấy phiếu bán ⇒ để riêng, không lặng lẽ rơi mất', ma(x.khongPhieuBan) === 'RT-5', x.khongPhieuBan)
        const chua = await xepTheoHoaDon(congTy(false).prisma, phieu)
        dung('cửa hàng chưa dùng hoá đơn điện tử ⇒ mọi hàng trả có phiếu bán đều trừ được', ma(chua.khongHoaDon) === 'HD-6,RT-1,RT-2,RT-3,RT-4' && ma(chua.khongPhieuBan) === 'RT-5', chua)

        // Sổ giảm ở ngày trả, hoá đơn giảm ở ngày lập tờ
        const trongKy = new Set(['1', '2', '4', '6']), hd = db.bang('eInvoice').filter(h => h.invoiceDate >= '2026-12'), l = await lechKyHangTra(db.prisma, phieu, hd, id => trongKy.has(String(id)))
        dung('lệch kỳ: phần sổ đã giảm mà hoá đơn chưa', ma(l.chuaCoTo) === 'HD-6,RT-4,RT-5' && ma(l.choDieuChinh) === 'HD-6,RT-4' && ma(l.banKyTruoc) === 'RT-3', l)
        dung('lệch kỳ: tờ của hàng trả từ tháng trước; tờ của hàng trả ngay trong tháng thì hai bên đã khớp', ma(l.toKyKhac) === 'h7d,h8t', l.toKyKhac)
        const s = tienLechKy(l)
        dung('số bù khi so: tờ điều chỉnh (lưu số âm) và tờ trả lại (lưu số dương) đều là giảm', Math.round(s.toKhai) === (40 + 200 + 22 - 140 - 80) * k && Math.round(s.hoaDon) === (42 + 30) * k && Math.round(s.thue) === (4 + 20 - 14 - 8) * k, s)
        const t11 = ban('t11', '11-14', 660 * k, { tax: 60 * k }), toT12 = to('ht11d', t11, '12-17', -66 * k, { invoiceType: 'ADJUSTMENT', adjustReturnCode: 'RT-T11' })
        const cung = moKho({ ban: [t11], tra: [phieuTraGia('RT-T11', t11, luc('12-16'), 66 * k)], hoaDon: [to('ht11', t11, '11-14', 660 * k), toT12] })
        const lCung = await lechKyHangTra(cung.prisma, (await hangTraTrongKy(cung.prisma, T12.startDate, T12.endDate)).phieu, [toT12], () => false)
        dung('đơn tháng trước, trả và lập tờ điều chỉnh cùng trong tháng ⇒ sổ và hoá đơn cùng giảm, không bù gì', Object.values(lCung).every(x => x.length === 0), lCung)
        const m = await hoaDonDieuChinhCua(db.prisma, [['RT-7A', '7'], ['RT-7B', '7'], ['RT-1', '1'], ['RT-4', '4']].map(([ma, idBan]) => ({ ma: ma!, idBan: idBan! })))
        dung('số tờ điều chỉnh của từng phiếu trả, kể cả một tờ gộp hai phiếu', m.get('RT-7A')?.so === 'H7D' && m.get('RT-7B')?.so === 'H7D' && m.get('RT-1')?.so === 'H1D' && !m.has('RT-4'), [...m])
    }
    // ═══ 2. Lập tờ khai từ danh sách phiếu được chọn ═══
    {
        const db = congTy(), c = await hangTraKhiKhai(db.prisma, true, T12), h = await hangTraKhiKhai(db.prisma, false, T12)
        dung('công ty trừ: tờ điều chỉnh và tờ trả lại có ngày trong tháng, cộng hàng trả của đơn trong tháng chưa hoá đơn', ma(c.tru) === 'H7D,H8T,RT-1,RT-2' && c.tru.every(x => x.tien > 0) && ma(c.tru.filter(x => x.trongKy)) === 'RT-1,RT-2', c.tru)
        dung('… phần chưa trừ được nói đủ: chờ điều chỉnh, không có phiếu bán, đơn tháng trước chưa hoá đơn', c.chuaTru.so === 4 && c.chuaTru.tien === (220 + 44 + 22 + 33) * k && Math.round(c.chuaTru.vat) === 27 * k, c.chuaTru)
        dung('hộ kinh doanh trừ hết theo ngày trả, không chờ hoá đơn', ma(h.tru) === 'HD-6,RT-1,RT-2,RT-3,RT-4,RT-5' && h.chuaTru.so === 0, h)
        const web = (vatOnly: string) => goi(db, 'get', '/invoices', { query: { year: '2026', month: '12', vatOnly } })
        const a = (await web('true')).d, b = (await web('false')).d
        dung('GET /tax/invoices: danh sách hoá đơn đi kèm khoản trừ của công ty, danh sách phiếu bán đi kèm khoản trừ của hộ', ma(a.hangTra) === ma(c.tru) && ma(b.hangTra) === ma(h.tru) && a.summary.chuaTru.so === 4 && b.summary.chuaTru.so === 0, [a.hangTra, b.hangTra])
        dung('… phiếu khách trả hết vẫn nằm trong danh sách ở ngày bán', a.data.some((t: any) => t.id === '6') && b.data.length === 4, b.data.map((t: any) => t.id))
    }
    // ═══ 3. Tờ khai cả kỳ của công ty ═══
    {
        const cu = ban('cu', '12-05', 1100 * k, { tax: 100 * k, status: 'voided' }), moi = ban('moi', '12-05', 1100 * k, { tax: 100 * k, revisionOfId: 'cu' })
        const sua = (await lapTo(moKho({ loaiHinh: 'company', ban: [cu, moi], hoaDon: [to('h', cu, '12-05', 1100 * k)] }))).data
        dung('phiếu huỷ vì SỬA, hoá đơn gắn ở phiếu cũ ⇒ không khai lại như bán chưa hoá đơn', Math.round(sua.ct27) === tr && !/chưa xuất hóa đơn/.test(sua.nguonDoanhThu), sua)
        const huy = (await lapTo(moKho({ loaiHinh: 'company', ban: [cu, ban('khac', '12-06', 550 * k, { tax: 50 * k })], hoaDon: [to('h', cu, '12-05', 1100 * k)] }))).data
        dung('phiếu huỷ hẳn ⇒ hoá đơn của nó không che phần bán chưa hoá đơn', Math.round(huy.ct27) === 1500 * k && /500\.000đ doanh thu chưa xuất hóa đơn/.test(huy.nguonDoanhThu), huy)
        const du = ban('du', '12-05', 1100 * k, { tax: 100 * k }), truoc = ban('truoc', '11-20', 550 * k, { tax: 50 * k })
        const am = (await lapTo(moKho({ loaiHinh: 'company', ban: [du, truoc], tra: [phieuTraGia('RT-T', truoc, luc('12-09'), 220 * k)], hoaDon: [to('h', du, '12-05', 1100 * k)] }))).data
        dung('mọi đơn trong tháng đã có hoá đơn, khách trả đơn tháng trước chưa hoá đơn ⇒ vẫn trừ 200.000đ', Math.round(am.ct27) === 800 * k && Math.round(am.ct28) === 80 * k && /Đã trừ 200\.000đ/.test(am.nguonDoanhThu), am)
    }
    // ═══ 3b. Mức 8% hết hạn 31/12/2026: cửa hàng cài 8 thì tờ khai từ tháng 01/2027 nằm ở dòng 10% ═══
    {
        const nam27 = new Date('2027-01-05T03:00:00Z'), ngay27 = { transactionDate: nam27, createdAt: nam27 }
        const b26 = ban('b26', '12-05', 1080 * k, { tax: 80 * k }), b27 = ban('b27', '01-05', 1100 * k, { tax: 100 * k, ...ngay27 }), le27 = ban('le27', '01-06', 500 * k, ngay27)
        const khai = async (than: O, muc = 8, hoaDon: O[] = []) => (await lapTo(moKho({ loaiHinh: 'company', ban: hoaDon.length ? [b26, b27, le27] : [b26, b27], hoaDon,
            them: { taxConfig: [{ id: 'tc', isDefault: true, rate: muc, status: 'active' }] } }), than)).data
        const t1 = { year: 2027, month: 1 }, dongThue = (x: O) => [x.ct23, x.ct24, x.ct25, x.ct26, x.ct27, x.ct28].join()
        dung('cài 8%: tờ khai tháng 12/2026 ở dòng 8%, tháng 01/2027 ở dòng 10%', dongThue(await khai({})) === [0, 0, tr, 80 * k, 0, 0].join() && dongThue(await khai(t1)) === [0, 0, 0, 0, tr, 100 * k].join(), [await khai({}), await khai(t1)])
        dung('… chọn từng phiếu cũng vậy', dongThue(await khai({ transactionIds: ['b26'] })) === [0, 0, tr, 80 * k, 0, 0].join() && dongThue(await khai({ ...t1, transactionIds: ['b27'] })) === [0, 0, 0, 0, tr, 100 * k].join())
        dung('… cài 5% thì năm nào cũng ở dòng 5%', dongThue(await khai({}, 5)) === [tr, 80 * k, 0, 0, 0, 0].join() && dongThue(await khai(t1, 5)) === [tr, 100 * k, 0, 0, 0, 0].join())
        const cd = await khai(t1, 8, [to('h27', b27, '01-05', 1100 * k, { invoiceDate: '2027-01-05', issuedAt: nam27, createdAt: nam27 })])
        dung('… phần bán năm 2027 chưa xuất hoá đơn tính thêm theo 10% (500.000 ⇒ 50.000)', dongThue(cd) === [0, 0, 0, 0, 1500 * k, 150 * k].join() && /tính theo thuế suất 10%/.test(cd.nguonDoanhThu), cd)
    }
    // ═══ 4. Tờ khai của hộ kinh doanh ═══
    {
        const t11 = ban('t11', '11-20', 5 * tr)
        const am = (await lapTo(moKho({ loaiHinh: 'household', ban: [t11], tra: [phieuTraGia('RT-H', t11, luc('12-09'), tr)] }))).data
        dung('tháng chỉ có hàng trả ⇒ tờ khai ghi 0 chứ không ghi số âm, và nói phần vượt', am.formType === '01_CNKD' && am.cnkdRevenue === 0 && /nhiều hơn hàng bán trong kỳ 1\.000\.000đ/.test(am.nguonDoanhThu), am)
        // Đầu năm đã bán 1,2 tỷ ở quầy ⇒ tháng 12 phải nộp thuế
        const quay = ban('q', '01-15', 1200 * tr), san = ban('s', '12-05', 200 * tr, { receiptNumber: 'ONLINE-SPE-TEST1' }), tai = ban('tq', '12-06', 100 * tr)
        const s = (await lapTo(moKho({ loaiHinh: 'household', ban: [quay, san, tai], tra: [phieuTraGia('RTN-SH-TEST1', san, luc('12-12'), 50 * tr, { transactionId: null, originalInvoice: 'SPE-TEST1', status: 'refunded', channelId: 'k', refundMethod: 'platform_refund' })] }))).data
        dung('thuế sàn đã nộp thay tính trên phần đơn sàn SAU hàng trả: 150 triệu', s.cnkdRevenue === 250 * tr && s.thueSanKhauTru?.doanhThuSan === 150 * tr && s.thueSanKhauTru.gtgt === 1.5 * tr, [s.cnkdRevenue, s.thueSanKhauTru])
        // Chưa khai loại hình: đoán theo doanh thu năm, mà phải là doanh thu sau hàng trả
        const lon = ban('l', '06-05', 600 * tr), doan = (await lapTo(moKho({ ban: [lon], tra: [phieuTraGia('RT-L', lon, luc('07-05'), 150 * tr)] }))).data
        dung('chưa khai loại hình: bán 600 triệu, khách trả 150 triệu ⇒ đoán là hộ kinh doanh', doan.formType === '01_CNKD', doan.formType)
    }
    // ═══ 5. Sổ của hộ kinh doanh ═══
    {
        const a = ban('a', '12-05', tr), b = ban('b', '12-06', 500 * k)
        const db = moKho({
            loaiHinh: 'household', ban: [a, b], dong: [dong(a, 'sp1', 10), dong(b, 'sp2', 5)],
            tra: [phieuTraGia('RT-A', a, luc('12-10'), 200 * k, { items: [{ productId: 'sp1', sku: 'SP1', quantity: 2, unitPrice: 100 * k, restocked: true }] }), phieuTraGia('RT-B', b, luc('12-11'), 100 * k, { items: [{ productId: 'sp2', sku: 'SP2', quantity: 1, unitPrice: 100 * k, restocked: false }] })],
            hoaDon: [to('ha', a, '12-05', tr), to('had', a, '12-12', -200 * k, { invoiceType: 'ADJUSTMENT', adjustReturnCode: 'RT-A' })],
        })
        const s1 = (await goi(db, 'get', '/hkd/s1', { query: { year: '2026', month: '12' } })).d.data, d = (m: string) => s1.rows.find((r: any) => r.soChungTu === m)
        dung('S1: dòng khách trả âm, có số tờ điều chỉnh khi đã lập', d('RT-A')?.tongThu === -200 * k && d('RT-A').daXuatHD === true && d('RT-A').soHoaDonDT === 'C26T HAD', d('RT-A'))
        dung('S1: chưa lập tờ điều chỉnh ⇒ không ghi là đã xuất hoá đơn', d('RT-B')?.daXuatHD === false && d('RT-B').soHoaDonDT === '', d('RT-B'))
        dung('S1: dòng bán giữ số của hoá đơn bán, không lấy số tờ điều chỉnh', d('HD-a')?.soHoaDonDT === 'C26T HA' && d('HD-b')?.daXuatHD === false && s1.summary.tongThu === 1200 * k, d('HD-a'))
        const s2 = (await goi(db, 'get', '/hkd/s2-summary', { query: { year: '2026', month: '12' } })).d.data.rows, h = (m: string) => s2.find((r: any) => r.maHang === m)
        dung('S2 tổng hợp: hàng trả vào lại kho ghi nhập 2 cái, 120.000đ giá vốn', h('SP1')?.nhapSL === 2 && h('SP1').nhapTT === 120 * k && h('SP1').xuatSL === 10, h('SP1')); dung('S2 tổng hợp: hàng không vào lại kho thì không ghi nhập', h('SP2')?.nhapSL === 0, h('SP2'))
    }
    // ═══ 6. Báo cáo Z, phụ lục PL01-1, bảng kê bán ra ═══
    {
        const a = ban('a', '12-10', 900 * k, { discount: 100 * k }), b = ban('b', '12-10', 400 * k, { branchId: 'cn2' })
        const db = moKho({
            loaiHinh: 'company', ban: [a, b], dong: [dong(a, 'sp1', 10, { unitPrice: 100 * k }), dong(b, 'sp2', 4)],
            tra: [phieuTraGia('RT-A', a, luc('12-10'), 90 * k, { items: [{ productId: 'sp1', sku: 'SP1', quantity: 1, unitPrice: 90 * k, restocked: true }] }), phieuTraGia('RT-B', b, luc('12-10'), 100 * k, { branchId: 'cn2', items: [{ productId: 'sp2', sku: 'SP2', quantity: 1, unitPrice: 100 * k, restocked: true }] })],
        })
        const z = async (user?: O) => (await goi(db, 'get', '/z-reports/calculate', { query: { date: '2026-12-10' }, user })).d.data
        const ca = await z(), cn2 = await z({ isMainBranch: false, branchId: 'cn2' })
        dung('báo cáo Z: bán 1.300.000 − trả 190.000; tiền phiếu đã trừ giảm giá thì không trừ lần nữa', ca.totalDiscounts === 100 * k && ca.netSales === 1110 * k && ca.returnCount === 2, ca)
        dung('báo cáo Z của chi nhánh 2 chỉ trừ hàng trả của chi nhánh 2', cn2.totalSales === 400 * k && cn2.totalReturns === 100 * k && cn2.netSales === 300 * k, cn2)
        const pl = (await goi(db, 'get', '/cit-declaration/appendix/pl01-1', { query: { year: '2026', quarter: '4' } })).d.data, n = (ten: string) => pl.rows.find((r: any) => r.categoryName === ten)
        dung('PL01-1: nhóm Nồi 1.000.000 − 100.000 hàng trả (cùng thước chưa trừ giảm giá cả phiếu), nhóm Chảo 400.000 − 100.000', n('Nồi')?.returned === 100 * k && n('Nồi').netRevenue === 900 * k && n('Chảo')?.netRevenue === 300 * k && pl.total === 1110 * k, pl)
        const bk = await bangKeBanRa(db.prisma, { year: 2026, month: 12 })
        dung('bảng kê bán ra: phần bán chưa hoá đơn đã trừ hàng khách trả', bk.totals.missingInvoice.count === 2 && bk.totals.missingInvoice.goodsValue === 1110 * k, bk.totals)
    }
    // ═══ 7. Tiền hoàn khách ═══
    {
        const b = ban('b', '11-05', tr), huy = ban('huy', '11-05', tr, { status: 'voided' }), db = moKho({
            ban: [b, huy, { ...ban('rf', '12-11', -70 * k), receiptNumber: 'RF-1', notes: 'Hoàn tiền phiếu RT-AM' }],
            tra: [
                phieuTraGia('RT-CREATED', b, luc('12-10'), 10 * k, { refundedAt: null }), phieuTraGia('RET-HOAN', b, luc('11-20'), 20 * k, { refundedAt: luc('12-09'), status: 'refunded' }), phieuTraGia('RET-CU', b, luc('12-01'), 30 * k, { refundedAt: luc('11-30') }),
                phieuTraGia('RT-AM', b, luc('12-11'), 70 * k), phieuTraGia('RT-HUY', huy, luc('12-12'), 80 * k), phieuTraGia('RT-CN2', b, luc('12-13'), 40 * k, { branchId: 'cn2' }),
            ],
        })
        const ky = { gte: T12.startDate, lte: T12.endDate }, tat = await tienHoanKhach(db.prisma, ky), cn2 = await tienHoanKhach(db.prisma, ky, 'cn2')
        dung('tiền hoàn theo ngày hoàn; phiếu ở quầy không ghi ngày hoàn thì theo ngày lập', ma(tat) === 'RET-HOAN,RT-CN2,RT-CREATED', tat)
        dung('… phiếu có kèm phiếu âm RF- đời cũ không đếm hai lần; phiếu bán đã huỷ thì không đếm', !tat.some(x => ['RT-AM', 'RT-HUY'].includes(x.ma)), tat); dung('… lọc đúng chi nhánh', ma(cn2) === 'RT-CN2', cn2)
    }
    // ═══ 8. Phiếu trả hết, hoá đơn Shopee MII ═══
    {
        const co = ban('co', '12-05', tr, { status: 'returned' }), cu = ban('cu', '12-05', tr, { status: 'returned' }), thuong = ban('t', '12-05', tr), db = moKho({ ban: [co, cu, thuong], tra: [phieuTraGia('RT-C', co, luc('12-09'), tr)] })
        dung('phiếu trả hết có phiếu trả ⇒ vẫn phải có bút toán bán; trả hết đời cũ không có phiếu trả ⇒ không đòi', (await boTraHetKhongPhieu(db.prisma, [co, cu, thuong] as any)).map((t: any) => t.id).join() === 'co,t')
        const mii = ban('m', '11-05', 100 * k, { receiptNumber: 'ONLINE-MII-TEST1' }), c = await docChenhMii(moKho({ ban: [mii] }).prisma, [{ transactionId: 'm', invoiceType: 'ADJUSTMENT', totalAmount: -150 * k }])
        dung('tờ điều chỉnh của đơn MII (số âm, tờ bán ở kỳ khác) ⇒ cũng bỏ phần chênh giá, giữ dấu âm', Math.round(c.cua({ transactionId: 'm', invoiceType: 'ADJUSTMENT', totalAmount: -150 * k }, -150 * k)) === -50 * k, c.cua({ transactionId: 'm', invoiceType: 'ADJUSTMENT', totalAmount: -150 * k }, -150 * k))
    }
    // ═══ 9. Tờ khai 01/GTGT và bảng kê bán ra: sổ giảm thuế ngay ngày khách trả, tờ khai chỉ giảm theo hoá đơn điều chỉnh khi đơn đã xuất hoá đơn ═══
    {
        const but = (reference: string, ngay: string, thue: number) => ({
            id: reference, reference, date: ngay.length > 5 ? ngay : `2026-${ngay}`, amount: Math.abs(thue), debitAccount: thue > 0 ? '131' : '3331', creditAccount: thue > 0 ? '3331' : '131',
        })
        const so = [
            but('VAT-HD-1', '12-05', 100 * k), but('VAT-HD-2', '12-06', 50 * k), but('VAT-HD-3', '11-20', 30 * k), but('VAT-HD-4', '12-07', 40 * k), but('VAT-HD-6', '12-08', 20 * k), but('VOID-VAT-HD-6', '12-15', -20 * k),
            but('VAT-HD-7', '11-10', 70 * k), but('VAT-HD-8', '11-12', 80 * k), but('RETVAT-RT-1', '12-10', -10 * k), but('RETVAT-RT-2', '12-11', -5 * k), but('RETVAT-RT-3', '12-12', -3 * k), but('RETVAT-RT-4', '12-13', -4 * k),
            but('RETVAT-RT-5', '12-14', -2 * k), but('RETVAT-RT-7A', '11-15', -7 * k), but('RETVAT-RT-7B', '11-16', -7 * k), but('RETVAT-RT-8', '11-17', -8 * k), { ...but('RET-RT-2', '12-11', -50 * k), debitAccount: '5212' },
        ]
        const xem = async (db: ReturnType<typeof csdlGia>, month: number, year = 2026) => {
            const tk = await tinhToKhaiGtgt(db.prisma, { year, month }), bk = await bangKeBanRa(db.prisma, { year, month })
            return { to: tk.outputVat, so: tk.outputVatTheoSo, bk: bk.totals.vatAmount, cho: bk.totals.waitingReturnInvoice.vatAmount, dong: bk.rows.filter(r => r.kind !== 'sale').map(r => [r.giamGia ? 'giảm giá' : r.kind, r.documentNo, r.invoiceNo, r.date, r.goodsValue, r.vatAmount].join('|')) }
        }
        const mo = (them: { so?: O[]; ban?: O[]; tra?: O[]; hoaDon?: O[]; ghiTay?: O[] } = {}, coBang = true) => {
            const db = congTy(coBang), dat = (t: string, ds: O[] = []) => db.bang(t).push(...ds)
            dat('journalEntry', [...so, ...(them.so || [])]); dat('transaction', them.ban); dat('returnOrder', them.tra); dat('eInvoice', them.hoaDon); dat('adjustmentInvoice', them.ghiTay)
            return db
        }
        const cu = await xem(mo(), 12), t11 = await xem(mo(), 11)
        dung('tờ khai T12: bán 190.000đ thuế, trừ 3 tờ điều chỉnh trong tháng (32.000đ) và 3 phiếu trả của đơn không hoá đơn (10.000đ); phiếu chưa có tờ thì chưa trừ', cu.to === 148 * k && cu.so === 166 * k, cu)
        dung('… tháng 11: khách trả trong tháng nhưng tờ điều chỉnh lập tháng 12 ⇒ tháng 11 chưa giảm', t11.to === 180 * k && t11.so === 158 * k && !t11.dong.length, t11)
        dung('… thuế trên bảng kê bán ra bằng đúng chỉ tiêu [35] ở cả hai tháng', cu.bk === cu.to && t11.bk === t11.to, [cu, t11])
        dung('… dòng trên bảng kê: tờ điều chỉnh vào ngày của tờ đó, kèm số hoá đơn và các mã phiếu trả; đơn chưa có hoá đơn thì theo phiếu trả', JSON.stringify(cu.dong) === JSON.stringify([
            'return|RT-7A, RT-7B|H7D|2026-12-03|-140000|-14000', 'return|HD-8|H8T|2026-12-04|-80000|-8000', 'return|RT-2||2026-12-11|-50000|-5000', 'return|RT-3||2026-12-12|0|-3000',
            'return|RT-1|H1D|2026-12-12|-100000|-10000', 'return|RT-5||2026-12-14|0|-2000',
        ]), cu.dong)
        dung('… phần chưa giảm được nêu riêng, gồm đúng phiếu RT-4', cu.cho === 24 * k, cu.cho)   // 4.000đ của RT-4 + 20.000đ của HD-6 trả hết đời cũ

        const b1 = { id: '1' }, b2 = { id: '2' }, traHuy = (id: string, idBan: string) => ({ id, code: id, transactionId: idBan, status: 'cancelled', customerName: 'Khách lẻ', createdAt: luc('12-20') })
        const huy = mo({ tra: [traHuy('RT-H1', b1.id), traHuy('RT-H2', b2.id)], so: [but('RETVAT-RT-H1', '12-20', -6 * k), but('VOID-RETVAT-RT-H1', '2027-01-05', 6 * k), but('RETVAT-RT-H2', '12-20', -1 * k), but('VOID-RETVAT-RT-H2', '2027-01-05', 1 * k)] })
        const huy12 = await xem(huy, 12), huy1 = await xem(huy, 1, 2027)
        dung('huỷ phiếu trả ở tháng sau: đơn có hoá đơn thì hai tháng không đổi, đơn không hoá đơn thì cộng lại ở tháng huỷ', huy12.to === 147 * k && huy1.to === 1 * k && huy1.so === 7 * k && huy1.bk === 1 * k && huy12.bk === 147 * k, [huy12, huy1])

        const v = ban('v', '12-01', 330 * k, { tax: 30 * k, status: 'voided', vatStatus: 'issued' })
        const phieuHuy = await xem(mo({ ban: [v], so: [but('VAT-HD-v', '12-01', 30 * k), but('VOID-VAT-HD-v', '12-20', -30 * k)], hoaDon: [to('hv', v, '12-01', 330 * k), to('hvd', v, '12-20', -330 * k, { invoiceType: 'ADJUSTMENT' })] }), 12)
        dung('tờ điều chỉnh vì huỷ cả phiếu bán: sổ đã đảo thuế lúc huỷ ⇒ không trừ thêm lần nữa', phieuHuy.to === 148 * k && phieuHuy.bk === 148 * k, phieuHuy)
        const lap = await xem(mo({ hoaDon: [to('h1d-lap', b1, '12-12', -110 * k, { invoiceType: 'ADJUSTMENT', adjustReturnCode: 'RT-1', invoiceNumber: 'H1D', createdAt: luc('12-13') }), to('nhap', b1, '12-14', -220 * k, { invoiceType: 'ADJUSTMENT', status: 'DRAFT' })] }), 12)
        dung('hai bản ghi cùng số của một tờ chỉ trừ một lần, tờ nháp không trừ', lap.to === 148 * k && lap.bk === 148 * k, lap)
        const goc = ban('g', '12-02', 0), matGoc = await xem(mo({ ban: [goc], tra: [phieuTraGia('RT-G', goc, luc('12-21'), 55 * k)], so: [but('RETVAT-RT-G', '12-21', -5 * k)], hoaDon: [to('hg', goc, '12-02', 550 * k, { status: 'CANCELLED' }), to('hgd', goc, '12-21', -55 * k, { invoiceType: 'ADJUSTMENT', adjustReturnCode: 'RT-G' })] }), 12)
        dung('hoá đơn bán không còn hiệu lực ⇒ theo phiếu trả, không trừ cả phiếu trả lẫn tờ điều chỉnh', matGoc.to === 143 * k && matGoc.bk === 143 * k && matGoc.dong.includes('return|RT-G||2026-12-21|0|-5000'), matGoc)
        const gg = await xem(mo({
            tra: [phieuTraGia('GG-0001', { id: '4', receiptNumber: 'HD-4' }, luc('12-20'), 11 * k)], so: [but('RETVAT-GG-0001', '12-20', -1 * k)],
            hoaDon: [to('h4g', { id: '4' }, '12-29', -11 * k, { invoiceType: 'ADJUSTMENT', adjustReturnCode: 'GG-0001', status: 'issued' })],
        }), 12)
        dung('giảm giá sau bán của đơn đã xuất hoá đơn: cũng chỉ giảm theo tờ điều chỉnh (kể cả tờ mang trạng thái đời cũ), dòng ghi rõ là giảm giá', gg.to === 147 * k && gg.bk === 147 * k && gg.dong.at(-1) === 'giảm giá|GG-0001|H4G|2026-12-29|-10000|-1000', gg)

        const saiGia = to('h4d', { id: '4' }, '12-28', -22 * k, { invoiceType: 'ADJUSTMENT', notes: 'Điều chỉnh giảm: ghi sai đơn giá' }), khac = await xem(mo({ hoaDon: [saiGia] }), 12)
        dung('tờ điều chỉnh vì việc khác (sai đơn giá) cũng khai ở kỳ của nó, ghi theo số phiếu bán', khac.to === 146 * k && khac.bk === 146 * k && khac.dong.at(-1) === 'adjustment|HD-4|H4D|2026-12-28|-20000|-2000', khac)
        const ghiTay = { id: 'dc', code: 'HDDC-1', type: 'decrease', status: 'approved', adjustmentDate: '2026-12-28', originalInvoiceNumber: '00H4', subtotal: -20 * k, vatAmount: -2 * k }
        const tay = await xem(mo({ hoaDon: [saiGia], ghiTay: [ghiTay], so: [but('HDDC-1-VAT', '12-28', -2 * k)] }), 12)
        dung('… kế toán đã tự ghi sổ tờ đó (Thuế → Hoá đơn điều chỉnh) ⇒ chỉ trừ một lần', tay.to === 146 * k && tay.bk === 146 * k && tay.dong.at(-1)?.startsWith('adjustment|HDDC-1|'), tay)
        const nhap = await xem(mo({ hoaDon: [saiGia], ghiTay: [{ ...ghiTay, status: 'draft' }] }), 12)
        dung('… mới lập nháp, chưa vào sổ ⇒ vẫn trừ theo tờ điều chỉnh', nhap.to === 146 * k && nhap.bk === 146 * k, nhap)

        const chuaCoBang = await xem(mo({}, false), 12)
        dung('cửa hàng chưa dùng hoá đơn điện tử ⇒ tờ khai theo đúng sổ, giảm ở ngày khách trả', chuaCoBang.to === 166 * k && chuaCoBang.so === 166 * k && chuaCoBang.bk === 166 * k, chuaCoBang)
        const hong = await Promise.all(['eInvoice.findMany', 'returnOrder.findMany', 'journalEntry.findMany', 'transaction.findMany'].map(async viec => {
            const db = mo()
            db.chen(viec, () => { throw new Error('mất kết nối') })
            return tinhToKhaiGtgt(db.prisma, { year: 2026, month: 12 }).then(r => `${viec} ra ${r.outputVat}`, () => '')
        }))
        dung('không đọc được hoá đơn, phiếu trả, sổ hay phiếu bán ⇒ báo lỗi, không ra số sai', hong.every(x => !x), hong)
    }

    console.log(`\n${tong - loi}/${tong} ca đạt${loi ? ` — ${loi} HỎNG` : ''}`)
    process.exit(loi ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
