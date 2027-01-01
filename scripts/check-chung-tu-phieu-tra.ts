/**
 * Bộ soát CHỨNG TỪ ĐI KÈM PHIẾU TRẢ — npx tsx scripts/check-chung-tu-phieu-tra.ts (01/01/2027)
 *
 * lib/chungTuPhieuTra chỉ đọc, nên hỏng là hỏng ở câu trả lời: báo «đã có tờ điều chỉnh» cho phiếu còn chờ thì khai thừa doanh thu mà không ai biết, báo
 * «chưa có» vì đọc hỏng thì kế toán lập thừa một tờ thật. Mỗi ca có cả phiếu phải thấy lẫn phiếu KHÔNG được thấy. Chạy các tuyến thật trên CSDL giả có
 * trạng thái; mọi số đều bịa.
 */
import einvoiceRouter from '../src/routes/einvoice'
import returnsRouter from '../src/routes/returns'
import supplierReturnsRouter from '../src/routes/supplierReturns'
import transactionsRouter from '../src/routes/transactions'
import { LOAI_LIEN_KET } from '../src/routes/storage'
import { hoaDonCuaDanhSach } from '../src/lib/chungTuPhieuTra'
import { LY_DO_HOAN_KHO, LY_DO_TRU_LAI_HOAN } from '../src/lib/donHoanTienSan'
import { csdlGia } from './gia-csdl'
import { phieuTraGia, sqlHangTra } from './gia-hang-tra'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet)?.slice(0, 900) : ''}`)
}
type O = Record<string, any>
const k = 1000
const luc = (ngay: string, gio = 3) => new Date(`2026-${ngay}T${String(gio).padStart(2, '0')}:00:00Z`)
const so = (ds: O[] | null | undefined) => (ds || []).map(x => x.so ?? x.code).join()

const ban = (id: string, them: O = {}) => ({
    id, receiptNumber: `HD-${id}`, status: 'completed', total: 1100 * k, subtotal: 1000 * k, tax: 100 * k, discount: 0, discountType: 'fixed', amountReceived: 1100 * k, transactionDate: luc('12-01'), createdAt: luc('12-01'),
    returnedAt: null, branchId: 'cn1', customerId: null, customerName: 'Khách thử', vatStatus: 'none', vatInvoiceNumber: null, notes: null, ...them,
})
const to = (id: string, cua: O, tien: number, them: O = {}) => ({
    id, transactionId: cua.id, invoiceType: 'SALE', status: 'SENT', invoiceNumber: id.toUpperCase(), invoiceSymbol: 'C26T', invoiceDate: '2026-12-01', createdAt: luc('12-01', 4), totalAmount: tien, vatAmount: 0, totalBeforeVat: tien,
    adjustReturnCode: null, adjustsInvoiceId: null, replacedByInvoiceId: null, notes: null, buyerName: 'Khách thử', ...them,
})
/** Tờ điều chỉnh: máy phát hành thật ghi tiền ÂM */
const giam = (id: string, goc: O, tien: number, them: O = {}) => to(id, { id: goc.transactionId }, -tien, { invoiceType: 'ADJUSTMENT', adjustsInvoiceId: goc.id, invoiceDate: '2026-12-20', createdAt: luc('12-20'), ...them })
const tra = (ma: string, cua: O | null, tien: number, them: O = {}) => ({ branchId: 'cn1', ...phieuTraGia(ma, cua, luc('12-10'), tien), ...them })
const buc = (reference: string, amount = 1, them: O = {}) => ({ id: `j-${reference}`, reference, referenceType: reference.startsWith('VOID-') ? 'void' : 'return', date: '2026-12-10', createdAt: luc('12-10'), description: 'Bút toán thử', debitAccount: '5212', creditAccount: '111', amount, ...them })
const the = (id: string, them: O = {}) => ({ id, type: 'return', productName: 'Nồi', productSku: 'N1', quantity: 1, reason: 'Khách trả', referenceType: 'return', referenceId: null, note: null, transactionDate: null, createdAt: luc('12-10'), userName: 'Nhân viên thử', ...them })

/** `dut` = tên bảng đọc là hỏng */
function moKho(bang: Record<string, O[]>, o: { coBangHoaDon?: boolean; dut?: string[] } = {}) {
    const cau: string[] = []
    const phieuTra = (bang.returnOrder || []).map(({ items, ...r }) => r)
    const db: ReturnType<typeof csdlGia> = csdlGia({
        branch: [{ id: 'cn1', isMainBranch: true }, { id: 'cn2' }], user: [{ id: 'ke-toan', permissions: '["returns.view","import.view","tax.view","einvoice.view"]' }, { id: 'thu-ngan', permissions: '["returns.view","import.view"]' }], ...bang,
        returnOrder: phieuTra, returnItem: (bang.returnOrder || []).flatMap(r => (r.items || []).map((i: O, n: number) => ({ id: `${r.id}-${n}`, returnOrderId: r.id, ...i }))),
    }, {
        sql: (c, ts) => {
            cau.push(c)
            if (o.dut?.includes('canDieuChinh') && c.includes('UNION ALL')) throw new Error('canceling statement due to statement timeout')
            return sqlHangTra(c, ts, { phieuBan: db.bang('transaction'), phieuTra: db.bang('returnOrder'), hoaDon: o.coBangHoaDon === false ? undefined : db.bang('eInvoice') }) ?? (/to_regclass/.test(c) ? [{ co: true }] : undefined)
        },
    })
    const prisma = new Proxy(db.prisma, {
        get: (g, t: string) => !o.dut?.includes(t) ? g[t] : new Proxy({}, { get: () => async () => { throw new Error('Connection terminated unexpectedly') } }),
    })
    return { ...db, prisma, cau }
}
async function goi(router: any, db: { prisma: any }, duong: string, o: { id?: string; query?: O; user?: O } = {}) {
    const buoc: Function[] = router.stack.find((l: any) => l.route?.path === duong && l.route.methods.get)?.route.stack.map((l: any) => l.handle) || []
    if (!buoc.length) throw new Error(`không thấy tuyến GET ${duong}`)
    const req: any = { params: { id: o.id }, query: o.query ?? {}, headers: {}, method: 'GET', storePrisma: db.prisma, user: { userId: 'chu', role: 'admin', isMainBranch: true, branchId: 'cn1', ...o.user } }
    const res: any = { ma: 200, than: null, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this }, setHeader() { return this } }
    const cu = { log: console.log, error: console.error, warn: console.warn }, nhat: string[] = []
    console.log = () => { }; console.error = console.warn = (...a: any[]) => { nhat.push(a.join(' ')) }
    try { for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break } } finally { Object.assign(console, cu) }   // bỏ lớp đăng nhập
    return { ma: res.ma as number, d: res.than?.data as any, than: res.than as any, nhat }
}
const chungTu = async (db: { prisma: any }, ma: string, user?: O) => (await goi(returnsRouter, db, '/:id/chung-tu', { id: `id-${ma}`, user })).d

async function chay() {
    console.log('── 1. Hoá đơn của phiếu trả')
    const b1 = ban('1'), b2 = ban('2'), b3 = ban('3'), b4 = ban('4', { vatStatus: 'issued', vatInvoiceNumber: ' 000777 ' }), b5 = ban('5', { status: 'voided' }), b6 = ban('6'), b7 = ban('7'), b8 = ban('8'), b9 = ban('9'), b10 = ban('10')
    const h1 = to('h1', b1, 1100 * k), h2 = to('h2', b2, 1100 * k), h5 = to('h5', b5, 1100 * k), h6 = to('h6', b6, 1100 * k), h7 = to('h7', b7, 1100 * k), h9 = to('h9', b9, 1100 * k)
    const hoaDon = moKho({
        transaction: [b1, b2, b3, b4, b5, b6, b7, b8, b9, b10],
        returnOrder: [
            tra('RT-1', b1, 110 * k), tra('RT-10', b1, 220 * k), tra('RT-21', b2, 110 * k), tra('RT-22', b2, 110 * k), tra('RT-23', b2, 110 * k), tra('RT-3', b3, 110 * k), tra('RT-4', b4, 110 * k), tra('RT-5', b5, 110 * k, { status: 'rejected' }),
            tra('RT-61', b6, 110 * k, { status: 'rejected' }), tra('RT-62', b6, 110 * k, { status: 'pending' }), tra('RT-63', b6, 110 * k, { status: 'exchanged' }), tra('RT-7', b7, 110 * k), tra('RT-7S', b7, 110 * k, { createdAt: luc('12-25') }),
            tra('RT-8', b8, 110 * k), tra('RT-91', b9, 1100 * k), tra('RT-92', b9, 50 * k), tra('RT-MC', null, 110 * k), tra('TH-KV', b10, 110 * k, { originalInvoice: 'SO-BEN-KIA' }), tra('RT-1TC', b1, 110 * k, { status: 'rejected' }),
        ],
        eInvoice: [
            h1, giam('h1d', h1, 110 * k, { adjustReturnCode: 'RT-1' }), h2, giam('h2d', h2, 220 * k, { notes: 'Điều chỉnh giảm HĐ C26T số H2: khách trả hàng (RT-21), RT-22. Phiếu HD-2' }), h5, h6,
            h7, giam('h7d', h7, 110 * k, { notes: 'Điều chỉnh giảm HĐ C26T số H7: khách trả bớt hàng 12/12/2026' }),
            to('h8cu', b8, 1100 * k, { replacedByInvoiceId: 'h8', status: 'REPLACED' }), to('h8loi', b8, 1100 * k, { status: 'ERROR' }), to('h8', b8, 1100 * k), to('h8lap', b8, 1100 * k, { invoiceNumber: 'H8', createdAt: luc('12-02') }),
            h9, giam('h9d', h9, 1100 * k, { adjustReturnCode: 'RT-91' }),
        ],
    })
    const c1 = await chungTu(hoaDon, 'RT-1'), c10 = await chungTu(hoaDon, 'RT-10')
    dung('phiếu trả đã có tờ mang mã của nó ⇒ đã điều chỉnh, thấy cả hoá đơn gốc lẫn tờ điều chỉnh', c1.hoaDon.trangThai === 'da_dieu_chinh' && so(c1.hoaDon.ban) === 'H1' && so(c1.hoaDon.dieuChinh) === 'H1D' && !c1.hoaDon.cho, c1.hoaDon)
    dung('số tiền tờ điều chỉnh là số dương', c1.hoaDon.dieuChinh[0].tien === 110 * k && !('lapLuc' in c1.hoaDon.dieuChinh[0]), c1.hoaDon.dieuChinh)
    dung('lần trả hai của cùng phiếu bán (RT-10) vẫn CHỜ, không mượn tờ của RT-1', c10.hoaDon.trangThai === 'cho_dieu_chinh' && c10.hoaDon.cho.ma === 'RT-10' && c10.hoaDon.cho.tien === 220 * k && !c10.hoaDon.dieuChinh.length, c10.hoaDon)
    dung('thấy phiếu bán gốc', c1.phieuBan.id === '1' && c1.phieuBan.so === 'HD-1' && c1.phieuBan.tien === 1100 * k, c1.phieuBan)
    const c21 = await chungTu(hoaDon, 'RT-21'), c22 = await chungTu(hoaDon, 'RT-22'), c23 = await chungTu(hoaDon, 'RT-23')
    dung('một tờ gộp hai phiếu trả trong ghi chú (trong ngoặc, có dấu chấm sau mã) ⇒ cả hai đã điều chỉnh', [c21, c22].every(c => c.hoaDon.trangThai === 'da_dieu_chinh' && so(c.hoaDon.dieuChinh) === 'H2D'), [c21.hoaDon, c22.hoaDon])
    dung('tờ đó chỉ nêu đúng hai mã phiếu trả thật, không lẫn số hoá đơn hay số phiếu bán', c21.hoaDon.dieuChinh[0].phieuTra.join() === 'RT-21,RT-22', c21.hoaDon.dieuChinh)
    dung('phiếu trả thứ ba không có tên trên tờ gộp ⇒ còn chờ', c23.hoaDon.trangThai === 'cho_dieu_chinh', c23.hoaDon)
    const c3 = await chungTu(hoaDon, 'RT-3'), c4 = await chungTu(hoaDon, 'RT-4'), mc = await chungTu(hoaDon, 'RT-MC')
    dung('phiếu bán chưa xuất hoá đơn ⇒ không có hoá đơn, không phải «chờ điều chỉnh»', c3.hoaDon.trangThai === 'khong_hoa_don' && c3.hoaDon.soGoTay === null && !c3.hoaDon.cho, c3.hoaDon)
    dung('hoá đơn gõ tay trên phiếu bán ⇒ vẫn cho biết số', c4.hoaDon.trangThai === 'khong_hoa_don' && c4.hoaDon.soGoTay === '000777', c4.hoaDon)
    dung('phiếu trả không có phiếu bán trong máy ⇒ nói đúng như vậy', mc.phieuBan === null && mc.hoaDon.trangThai === 'khong_phieu_ban' && !mc.khongDocDuoc.length, mc)
    dung('phiếu đồng bộ ghi số phiếu khác nhưng gắn id phiếu bán ⇒ vẫn ra phiếu bán', (await chungTu(hoaDon, 'TH-KV')).phieuBan?.id === '10')
    dung('phiếu bị từ chối trên hoá đơn mới giảm MỘT PHẦN cho lần khác ⇒ không gọi là đã điều chỉnh', (await chungTu(hoaDon, 'RT-1TC')).hoaDon.trangThai === 'khong_can')
    const c5 = await chungTu(hoaDon, 'RT-5')
    dung('phiếu bán đã huỷ mà hoá đơn chưa giảm ⇒ chờ điều chỉnh CẢ hoá đơn, dù phiếu trả bị từ chối', c5.hoaDon.trangThai === 'cho_dieu_chinh' && c5.hoaDon.cho.ma === null && c5.hoaDon.cho.tien === 1100 * k, c5.hoaDon)
    const [t61, t62, t63] = [await chungTu(hoaDon, 'RT-61'), await chungTu(hoaDon, 'RT-62'), await chungTu(hoaDon, 'RT-63')].map(c => c.hoaDon.trangThai)
    dung('phiếu bị từ chối ⇒ hoá đơn giữ nguyên; chờ duyệt ⇒ chưa tới lúc; đổi hàng ⇒ chưa có tờ', t61 === 'khong_can' && t62 === 'chua_toi_luc' && t63 === 'chua_co_to', [t61, t62, t63])
    const c7 = await chungTu(hoaDon, 'RT-7'), c7s = await chungTu(hoaDon, 'RT-7S')
    dung('tờ lập chung không nêu mã: tính cho phiếu trả có trước nó, KHÔNG tính cho phiếu trả về sau', c7.hoaDon.trangThai === 'da_dieu_chinh' && so(c7.hoaDon.dieuChinh) === 'H7D' && c7s.hoaDon.trangThai === 'cho_dieu_chinh' && !c7s.hoaDon.dieuChinh.length, [c7.hoaDon, c7s.hoaDon])
    const c8 = await chungTu(hoaDon, 'RT-8')
    dung('hoá đơn đã bị thay thế, hoá đơn phát hành lỗi không hiện; hai bản ghi cùng số là một tờ', c8.hoaDon.ban.map((h: O) => h.id).join() === 'h8', c8.hoaDon.ban)
    const c92 = await chungTu(hoaDon, 'RT-92')
    dung('các tờ lần trước đã giảm hết hoá đơn ⇒ lần trả sau không phải chờ nữa, chỉ ra tờ đã giảm', c92.hoaDon.trangThai === 'da_dieu_chinh' && so(c92.hoaDon.dieuChinh) === 'H9D', c92.hoaDon)

    console.log('── 2. Danh sách phiếu trả')
    const ds = await hoaDonCuaDanhSach(hoaDon.prisma, hoaDon.bang('returnOrder'))
    const lechNhau: string[] = []
    for (const r of hoaDon.bang('returnOrder')) if (ds.get(r.id)?.trangThai !== (await chungTu(hoaDon, r.code)).hoaDon.trangThai) lechNhau.push(r.code)
    dung('danh sách và chi tiết nói cùng một tình trạng cho MỌI phiếu', ds.size === hoaDon.bang('returnOrder').length && !lechNhau.length, lechNhau)
    dung('danh sách có số hoá đơn, số tờ điều chỉnh; phiếu còn chờ thì chưa có số tờ', JSON.stringify([ds.get('id-RT-1'), ds.get('id-RT-10'), ds.get('id-RT-4')]) === JSON.stringify([
        { trangThai: 'da_dieu_chinh', so: 'H1', soDieuChinh: 'H1D' }, { trangThai: 'cho_dieu_chinh', so: 'H1', soDieuChinh: null }, { trangThai: 'khong_hoa_don', so: '000777', soDieuChinh: null }]), [ds.get('id-RT-1'), ds.get('id-RT-10'), ds.get('id-RT-4')])
    const trang = await goi(returnsRouter, hoaDon, '/', { query: { limit: '5', kemHoaDon: '1' } })
    dung('GET /returns?limit&kemHoaDon=1: mỗi dòng kèm hoá đơn', trang.ma === 200 && trang.d.length === 5 && trang.d.every((r: O) => r.hoaDon?.trangThai), trang.than)
    const cu = await goi(returnsRouter, hoaDon, '/', { query: { limit: '5' } }), het = await goi(returnsRouter, hoaDon, '/', { query: { kemHoaDon: '1' } })
    dung('không hỏi thì không kèm, không đọc bảng hoá đơn; bản lấy hết của app cũ cũng không kèm', [cu, het].every(x => x.ma === 200 && x.d.length && x.d.every((r: O) => !('hoaDon' in r))), [cu.d?.[0], het.d?.[0]])

    console.log('── 3. Đọc hỏng không được thành «chưa có»')
    const bang = { transaction: [b1], returnOrder: [tra('RT-1', b1, 110 * k)], eInvoice: [h1], journalEntry: [buc('RET-RT-1')], inventoryTransaction: [the('k1', { referenceId: 'RT-1' })] }
    const hdHong = await goi(returnsRouter, moKho(bang, { dut: ['eInvoice'] }), '/:id/chung-tu', { id: 'id-RT-1' })
    dung('đọc hoá đơn hỏng ⇒ phần hoá đơn là null và có tên, các phần khác vẫn hiện, có ghi nhật ký', hdHong.ma === 200 && hdHong.d.hoaDon === null && hdHong.d.khongDocDuoc.join() === 'hoaDon' && hdHong.d.phieuBan.id === '1' && hdHong.d.theKho.length === 1 && hdHong.nhat.length === 1, hdHong)
    const cauHong = await goi(returnsRouter, moKho(bang, { dut: ['canDieuChinh'] }), '/:id/chung-tu', { id: 'id-RT-1' })
    dung('hỏi phần chờ điều chỉnh hỏng ⇒ cũng là «không đọc được», không phải «đã xong»', cauHong.d.hoaDon === null && cauHong.d.khongDocDuoc.join() === 'hoaDon', cauHong.d)
    const banHong = await goi(returnsRouter, moKho(bang, { dut: ['transaction'] }), '/:id/chung-tu', { id: 'id-RT-1' })
    dung('đọc phiếu bán hỏng ⇒ không kết luận «không có phiếu bán»', banHong.d.phieuBan === null && banHong.d.hoaDon === null && ['phieuBan', 'hoaDon'].every(t => banHong.d.khongDocDuoc.includes(t)), banHong.d)
    const dsHong = await goi(returnsRouter, moKho(bang, { dut: ['eInvoice'] }), '/', { query: { limit: '5', kemHoaDon: '1' } })
    dung('danh sách: hoá đơn đọc hỏng ⇒ vẫn ra phiếu, `hoaDon` null', dsHong.ma === 200 && dsHong.d.length === 1 && dsHong.d[0].hoaDon === null && dsHong.nhat.length === 1, dsHong)
    const chuaBang = await chungTu(moKho(bang, { coBangHoaDon: false }), 'RT-1')
    dung('cửa hàng chưa dùng hoá đơn điện tử (chưa có bảng) ⇒ không có hoá đơn, không phải lỗi', chuaBang.hoaDon.trangThai === 'khong_hoa_don' && !chuaBang.khongDocDuoc.length, chuaBang)

    console.log('── 4. Tiền hoàn, bút toán, thẻ kho, hàng hư')
    const quay = {
        transaction: [b1, b2],
        returnOrder: [tra('RT-1', b1, 110 * k, { refundedAt: luc('12-11') }), tra('RT-10', b1, 220 * k, { refundedAt: luc('12-11'), refundMethod: 'bank_transfer' }), tra('RT-2', b2, 110 * k, { refundMethod: 'debt', refundAmount: 0, refundedAt: null })],
        journalEntry: ['RET-RT-1', 'RETVAT-RT-1', 'RETCOGS-RT-1-abc', 'VOID-RET-RT-1', 'VOID-RETCOGS-RT-1-abc', 'RET-RT-10', 'RETCOGS-RT-10-abc', 'SALE-HD-1', 'VOID-SALE-HD-1'].map(r => buc(r)),
        inventoryTransaction: [
            the('k1', { referenceId: 'RT-1' }), the('k2', { referenceId: 'RT-1', referenceType: 'return_damaged', type: 'adjustment', quantity: 0 }), the('k3', { referenceId: 'RT-1', type: 'dispose', referenceType: 'sale_return_dispose', quantity: 2 }),
            the('k4', { referenceId: 'RT-10' }), the('k5', { referenceId: 'HD-1', type: 'sale', quantity: -3 }), the('k6', { referenceId: 'RT-1', type: 'adjustment', reason: 'Khách trả — HƯ HỎNG, vào kho hư hỏng (phiếu RT-1)' }),
        ],
        damagedEntry: [
            { id: 'l1', loai: 'nhap', ghiChu: 'Khách trả — phiếu RT-1 (HĐ HD-1)', productName: 'Nồi', productSku: 'N1', quantity: 1, conLai: 1, lyDo: 'Móp', createdAt: luc('12-10') },
            { id: 'l2', loai: 'nhap', ghiChu: 'Khách trả — phiếu RT-10 (HĐ HD-1)', productName: 'Nồi', quantity: 1, conLai: 1 }, { id: 'l3', loai: 'nhap', ghiChu: 'Hàng hoàn RT-1 — thiếu nắp', productName: 'Nồi', quantity: 1, conLai: 0 },
            { id: 'l4', loai: 'xuat', ghiChu: 'Khách trả — phiếu RT-1 (HĐ HD-1)', productName: 'Nồi', quantity: 1 },
        ],
    }
    const kho = moKho(quay), q1 = await chungTu(kho, 'RT-1'), q10 = await chungTu(kho, 'RT-10'), q2 = await chungTu(kho, 'RT-2')
    dung('tiền hoàn: đúng của phiếu này dù có phiếu khác hoàn cùng giây', q1.tienHoan?.tien === 110 * k && q1.tienHoan.cach === 'cash' && q10.tienHoan?.tien === 220 * k && q10.tienHoan.cach === 'bank_transfer', [q1.tienHoan, q10.tienHoan])
    dung('trả trừ hết vào nợ ⇒ không có tiền ra', q2.tienHoan === null && !q2.khongDocDuoc.length, q2.tienHoan)
    dung('bút toán: đủ của phiếu này kể cả dòng giá vốn từng món và dòng đảo, không lẫn RT-10 hay bút bán hàng', q1.butToan.map((e: O) => e.so).sort().join() === 'RET-RT-1,RETCOGS-RT-1-abc,RETVAT-RT-1,VOID-RET-RT-1,VOID-RETCOGS-RT-1-abc', q1.butToan)
    dung('dòng đảo được đánh dấu', q1.butToan.filter((e: O) => e.dao).length === 2, q1.butToan)
    dung('thẻ kho: đúng dòng của phiếu này', q1.theKho.map((t: O) => t.id).join() === 'k1,k2,k3,k6', q1.theKho)
    dung('chỉ dòng thật sự vào tồn bán được mới ghi là vào tồn', q1.theKho.filter((t: O) => t.vaoTon).map((t: O) => t.id).join() === 'k1', q1.theKho)
    dung('lô hàng hư: lô nhập của phiếu này (trả ở quầy lẫn hàng hoàn sàn), không lấy RT-10, không lấy dòng xuất', q1.khoHu.map((l: O) => l.id).join() === 'l1,l3', q1.khoHu)
    const tn = moKho(quay), xemTn = await chungTu(tn, 'RT-1', { userId: 'thu-ngan', role: 'staff' }), xemKt = await chungTu(tn, 'RT-1', { userId: 'ke-toan', role: 'staff' })
    dung('người không có quyền thuế: không thấy bút toán, và biết là vì quyền chứ không phải chưa ghi sổ', xemTn.butToan === null && xemTn.xemButToan === false && !xemTn.khongDocDuoc.length && xemTn.theKho.length === 4, xemTn)
    dung('kế toán thì thấy', xemKt.xemButToan === true && xemKt.butToan.length === 5, xemKt.butToan)
    const nhanh = await goi(returnsRouter, moKho({ ...quay, returnOrder: [tra('RT-1', b1, 1, { branchId: 'cn2' })] }), '/:id/chung-tu', { id: 'id-RT-1', user: { role: 'staff', userId: 'ke-toan', isMainBranch: false } })
    dung('phiếu của chi nhánh khác ⇒ 404', nhanh.ma === 404, nhanh)

    console.log('── 5. Đơn sàn')
    const s1 = ban('s1', { receiptNumber: 'ONLINE-SPE-A1', status: 'voided' }), s2 = ban('s2', { receiptNumber: 'ONLINE-SPE-A2' }), hs1 = to('hs1', s1, 1100 * k), hs2 = to('hs2', s2, 1100 * k)
    const traSan = (ma: string, don: string, them: O = {}) => tra(ma, null, 100 * k, { originalInvoice: don, channelId: 'kenh1', status: 'approved', branchId: null, ...them })
    const san = moKho({
        transaction: [s1, s2], returnOrder: [traSan('RTN-SH-1', 'SPE-A1'), traSan('RTN-SH-2', 'SPE-A2'), traSan('RTN-SH-3', 'SPE-A2', { status: 'rejected' }), traSan('RTN-SH-9', 'SPE-A99'), tra('RT-TAY', s2, 10 * k, { status: 'rejected' })], eInvoice: [hs1, giam('hs1d', hs1, 1100 * k, { notes: 'Điều chỉnh giảm HĐ C26T số HS1: đơn sàn hoàn tiền — phiếu ONLINE-SPE-A1' }), hs2],
        journalEntry: ['REV-SALE-ONLINE-SPE-A1', 'VOID-COGS-ONLINE-SPE-A1', 'SALE-ONLINE-SPE-A1', 'REV-SALE-ONLINE-SPE-A2'].map(r => buc(r, 1, { referenceType: 'sale' })),
        inventoryTransaction: [the('v1', { referenceId: 'ONLINE-SPE-A1', reason: LY_DO_HOAN_KHO }), the('v2', { referenceId: 'ONLINE-SPE-A1', reason: LY_DO_TRU_LAI_HOAN, quantity: -1 }), the('v3', { referenceId: 'ONLINE-SPE-A1', type: 'sale', reason: 'Bán hàng', quantity: -1 }), the('v4', { referenceId: 'ONLINE-SPE-A2', reason: LY_DO_HOAN_KHO })],
    })
    const v1 = await chungTu(san, 'RTN-SH-1'), v2 = await chungTu(san, 'RTN-SH-2'), v3 = await chungTu(san, 'RTN-SH-3'), v9 = await chungTu(san, 'RTN-SH-9')
    dung('phiếu trả của sàn chỉ mang mã đơn ⇒ vẫn ra phiếu bán, mã đơn, hoá đơn, tờ điều chỉnh', v1.phieuBan?.so === 'ONLINE-SPE-A1' && v1.donSan === 'SPE-A1' && v1.hoaDon.trangThai === 'da_dieu_chinh' && so(v1.hoaDon.dieuChinh) === 'HS1D', v1)
    dung('sổ của đơn hoàn: các dòng ĐẢO bút toán bán, không lấy bút bán hay đơn khác', v1.butToan.map((e: O) => e.so).sort().join() === 'REV-SALE-ONLINE-SPE-A1,VOID-COGS-ONLINE-SPE-A1', v1.butToan)
    dung('thẻ kho của đơn hoàn: dòng hoàn kho và dòng trừ lại, không lấy dòng bán', v1.theKho.map((t: O) => t.id).join() === 'v1,v2', v1.theKho)
    dung('đơn sàn hoàn một phần còn chờ tờ điều chỉnh; phiếu bị sàn từ chối thì không', v2.hoaDon.trangThai === 'cho_dieu_chinh' && v2.hoaDon.cho.ma === 'RTN-SH-2' && v3.hoaDon.trangThai === 'khong_can', [v2.hoaDon, v3.hoaDon])
    dung('đơn không có phiếu bán ⇒ vẫn chỉ ra mã đơn, không gán nhầm đơn A1 hay A2', v9.phieuBan === null && v9.donSan === 'SPE-A99' && v9.hoaDon.trangThai === 'khong_phieu_ban', v9)
    dung('sàn hoàn cho khách, cửa hàng không chi tiền', v1.tienHoan === null)

    dung('sàn hoàn xong hay chưa: Shopee duyệt là đã hoàn, bị từ chối thì không; phiếu ở quầy không có câu này', v1.sanDaHoan === true && v3.sanDaHoan === false && (await chungTu(san, 'RT-TAY')).sanDaHoan === null, [v1.sanDaHoan, v3.sanDaHoan])

    console.log('── 5b. TikTok duyệt mà chưa hoàn tiền')
    const s5 = ban('s5', { receiptNumber: 'ONLINE-TIK-B5' }), s6 = ban('s6', { receiptNumber: 'ONLINE-TIK-B6' }), hs5 = to('hs5', s5, 1100 * k), hs6 = to('hs6', s6, 1100 * k)
    const tiktok = moKho({ transaction: [s5, s6], returnOrder: [traSan('RTN-TT-55', 'TIK-B5'), traSan('RTN-TT-M6', 'TIK-B6')], eInvoice: [hs5, hs6], eInvoiceItem: [{ id: 'd5', eInvoiceId: 'hs5', itemNumber: 1 }] })
    const nhin = async () => {
        const c = await chungTu(tiktok, 'RTN-TT-55'), hdon = (await goi(einvoiceRouter, tiktok, '/:id', { id: 'hs5' })).d.lienQuan, pb = (await goi(transactionsRouter, tiktok, '/:id', { id: 's5' })).d
        const dsach = (await hoaDonCuaDanhSach(tiktok.prisma, tiktok.bang('returnOrder'))).get('id-RTN-TT-55')
        return [c.hoaDon.trangThai, c.sanDaHoan, dsach?.trangThai, hdon.cho.length, hdon.phieuTra[0].daHoan, pb.hoaDonDienTu.cho.length, pb.phieuTraSan[0].daHoan].join()
    }
    const truocHoan = await nhin()
    dung('mới duyệt ⇒ chưa tới lúc lập tờ; nhìn từ danh sách, hoá đơn, phiếu bán đều không nhắc', truocHoan === 'chua_toi_luc,false,chua_toi_luc,0,false,0,false', truocHoan)
    tiktok.bang('returnOrder').find((r: O) => r.code === 'RTN-TT-55')!.status = 'refunded'
    const sauHoan = await nhin()
    dung('sàn hoàn xong ⇒ cả bốn nơi cùng nhắc', sauHoan === 'cho_dieu_chinh,true,cho_dieu_chinh,1,true,1,true', sauHoan)
    dung('phiếu gõ tay đã duyệt: không ai đổi trạng thái tiếp nên vẫn nhắc', (await chungTu(tiktok, 'RTN-TT-M6')).hoaDon.trangThai === 'cho_dieu_chinh')

    console.log('── 6. Nhìn từ phiếu bán')
    const ctBan = async (db: any, id: string) => (await goi(transactionsRouter, db, '/:id', { id })).d
    const p1 = await ctBan(hoaDon, '1'), ps2 = await ctBan(san, 's2'), p3 = await ctBan(hoaDon, '3')
    dung('chi tiết phiếu bán: hoá đơn, tờ điều chỉnh đã lập, phần còn chờ', so(p1.hoaDonDienTu.ban) === 'H1' && so(p1.hoaDonDienTu.dieuChinh) === 'H1D' && p1.hoaDonDienTu.cho.map((c: O) => c.ma).join() === 'RT-10', p1.hoaDonDienTu)
    dung('phiếu trả ở quầy vẫn ở phieuTra, không lặp ở phieuTraSan', so(p1.phieuTra) === 'RT-1,RT-10,RT-1TC' && p1.phieuTraSan.length === 0, [p1.phieuTra, p1.phieuTraSan])
    dung('đơn sàn: thấy phiếu trả của sàn, tiền trả hàng và nợ của phiếu bán giữ như cũ', so(ps2.phieuTraSan) === 'RTN-SH-2,RTN-SH-3' && ps2.phieuTraSan[0].tien === 100 * k && so(ps2.phieuTra) === 'RT-TAY' && ps2.daTraHang === 0 && ps2.conNo === 0, ps2)
    dung('phiếu chưa xuất hoá đơn ⇒ danh sách rỗng, không phải null', p3.hoaDonDienTu?.ban.length === 0 && p3.hoaDonDienTu.cho.length === 0, p3.hoaDonDienTu)
    const khongTra = moKho({ transaction: [b1], eInvoice: [h1] })
    const px = await ctBan(khongTra, '1')
    dung('phiếu không trả, không huỷ ⇒ có hoá đơn mà không hỏi câu «cần điều chỉnh» thừa', so(px.hoaDonDienTu.ban) === 'H1' && !khongTra.cau.some(c => c.includes('UNION ALL')), khongTra.cau.length)
    const pHong = await goi(transactionsRouter, moKho({ transaction: [b1], eInvoice: [h1] }, { dut: ['eInvoice'] }), '/:id', { id: '1' })
    dung('đọc hoá đơn hỏng ⇒ chi tiết phiếu bán vẫn mở, hoaDonDienTu null', pHong.ma === 200 && pHong.d.hoaDonDienTu === null && pHong.d.id === '1', pHong)
    const traHong = await goi(transactionsRouter, moKho({ transaction: [s2], eInvoice: [hs2] }, { dut: ['returnOrder'] }), '/:id', { id: 's2' })
    dung('đọc phiếu trả hỏng ⇒ phieuTraSan null chứ không rỗng', traHong.ma === 200 && traHong.d.phieuTraSan === null, traHong.d?.phieuTraSan)

    console.log('── 7. Nhìn từ hoá đơn')
    const xemHd = async (db: any, id: string) => (await goi(einvoiceRouter, db, '/:id', { id })).d
    const e1 = await xemHd(hoaDon, 'h1'), e1d = await xemHd(hoaDon, 'h1d'), e7d = await xemHd(hoaDon, 'h7d')
    dung('hoá đơn bán: ra phiếu bán, các tờ điều chỉnh, các phiếu trả, phần còn chờ', e1.lienQuan.phieuBan.so === 'HD-1' && so(e1.lienQuan.dieuChinh) === 'H1D' && so(e1.lienQuan.phieuTra) === 'RT-1,RT-10,RT-1TC' && e1.lienQuan.cho.map((c: O) => c.ma).join() === 'RT-10' && e1.lienQuan.goc === null, e1.lienQuan)
    dung('tờ điều chỉnh: ra hoá đơn gốc và ĐÚNG phiếu trả của nó', e1d.lienQuan.goc.so === 'H1' && so(e1d.lienQuan.phieuTra) === 'RT-1' && !e1d.lienQuan.dieuChinh.length && !e1d.lienQuan.cho.length, e1d.lienQuan)
    dung('tờ không nêu mã phiếu trả ⇒ kể các phiếu trả của phiếu bán đó', so(e7d.lienQuan.phieuTra) === 'RT-7,RT-7S', e7d.lienQuan)
    const eHong = await goi(einvoiceRouter, moKho({ transaction: [b1], eInvoice: [h1], eInvoiceItem: [{ id: 'd1', eInvoiceId: 'h1', itemNumber: 1 }] }, { dut: ['returnOrder'] }), '/:id', { id: 'h1' })
    dung('chứng từ liên quan đọc hỏng ⇒ hoá đơn vẫn mở được, lienQuan null', eHong.ma === 200 && eHong.d.invoiceNumber === 'H1' && eHong.d.lienQuan === null && !('_config' in eHong.d), eHong)

    console.log('── 8. Trả nhà cung cấp')
    const nhap = (id: string, them: O = {}) => ({ id, code: `PN-${id}`, status: 'completed', totalCost: 500 * k, hasVatInvoice: true, vatInvoiceNo: ' 00123 ', transactionDate: luc('11-20'), createdAt: luc('11-20'), ...them })
    const phieuNcc = (them: O = {}) => ({ id: 'tn1', code: 'THN-20261210-001', status: 'completed', branchId: 'cn1', receiptId: 'a', receiptCode: 'PN-a', cashReceiptId: 'pt1', ...them })
    const ncc = moKho({
        importReceipt: [nhap('a'), nhap('b', { hasVatInvoice: false, vatInvoiceNo: null, createdAt: luc('11-21') }), nhap('c')], supplierReturn: [phieuNcc()], supplierReturnItem: [{ id: 'i1', returnId: 'tn1', receiptCode: 'PN-a' }, { id: 'i2', returnId: 'tn1', receiptCode: 'PN-b' }],
        cashReceipt: [{ id: 'pt1', amount: 90 * k, date: luc('12-10'), receivedVia: 'cash', reference: 'THN-20261210-001', status: 'active' }, { id: 'pt2', amount: 1, date: luc('12-10'), receivedVia: 'cash', reference: 'KHAC', status: 'active' }],
        journalEntry: ['TRANCC-THN-20261210-001', 'TRANCCGV-THN-20261210-001', 'TRANCCVAT-THN-20261210-001-2', 'VOID-TRANCC-THN-20261210-001', 'TRANCC-THN-20261210-002', 'IMP-PN-a'].map(r => buc(r)),
        inventoryTransaction: [the('n1', { type: 'import_return', referenceType: 'import_return', referenceId: 'PN-a', note: 'THN-20261210-001', quantity: -2 }), the('n2', { type: 'import_return', referenceType: 'import_return', referenceId: 'PN-a', note: 'THN-20261210-002', quantity: -1 }), the('n3', { referenceId: 'PN-a', type: 'import', quantity: 5 })],
        damagedEntry: [{ id: 'x1', loai: 'xuat', cachXuLy: 'tra-ncc', ghiChu: 'Trả NCC Công ty Thử — phiếu THN-20261210-001', productName: 'Nồi', quantity: 1 }, { id: 'x2', loai: 'xuat', cachXuLy: 'thanh-ly', ghiChu: 'phiếu THN-20261210-001', productName: 'Nồi', quantity: 1 }],
    })
    const n1 = (await goi(supplierReturnsRouter, ncc, '/:id/chung-tu', { id: 'tn1' })).d
    dung('phiếu trả NCC: đủ các phiếu nhập gốc của từng dòng hàng, kèm số hoá đơn NCC', n1.phieuNhap.map((n: O) => `${n.so}:${n.soHoaDon}`).join() === 'PN-a:00123,PN-b:null', n1.phieuNhap)
    dung('phiếu thu tiền NCC hoàn', n1.phieuThu?.id === 'pt1' && n1.phieuThu.tien === 90 * k && n1.phieuThu.daHuy === false, n1.phieuThu)
    dung('bút toán: đủ của phiếu này kể cả tờ thuế ghi lần hai và dòng đảo, không lấy phiếu 002', n1.butToan.map((e: O) => e.so).sort().join() === 'TRANCC-THN-20261210-001,TRANCCGV-THN-20261210-001,TRANCCVAT-THN-20261210-001-2,VOID-TRANCC-THN-20261210-001', n1.butToan)
    dung('thẻ kho tìm theo mã phiếu trả, không gom cả phiếu nhập; lô hàng hư chỉ lấy dòng trả NCC', n1.theKho.map((t: O) => t.id).join() === 'n1' && n1.khoHu.map((l: O) => l.id).join() === 'x1', [n1.theKho, n1.khoHu])
    ncc.bang('cashReceipt')[0].status = 'cancelled'; ncc.bang('supplierReturn')[0].status = 'cancelled'
    const huy = (await goi(supplierReturnsRouter, ncc, '/:id/chung-tu', { id: 'tn1' })).d
    dung('phiếu thu đã huỷ thì nói là đã huỷ', huy.phieuThu.daHuy === true, huy.phieuThu)
    ncc.bang('supplierReturn')[0].cashReceiptId = null
    dung('không hoàn tiền mặt ⇒ không có phiếu thu, không phải lỗi', await goi(supplierReturnsRouter, ncc, '/:id/chung-tu', { id: 'tn1' }).then(r => r.d.phieuThu === null && !r.d.khongDocDuoc.length))
    const nccTn = await goi(supplierReturnsRouter, ncc, '/:id/chung-tu', { id: 'tn1', user: { userId: 'thu-ngan', role: 'staff' } }), nccLa = await goi(supplierReturnsRouter, ncc, '/:id/chung-tu', { id: 'khong-co' })
    dung('không có quyền thuế ⇒ không thấy bút toán; mã lạ ⇒ 404', nccTn.ma === 200 && nccTn.d.butToan === null && nccTn.d.xemButToan === false && nccLa.ma === 404, [nccTn, nccLa.ma])

    console.log('── 9. Tệp đính kèm')
    dung('kho tài liệu nhận tệp gắn vào phiếu khách trả và phiếu trả NCC', ['return', 'supplier_return'].every(l => (LOAI_LIEN_KET as readonly string[]).includes(l)))

    console.log(`\n${loi ? `✗ HỎNG ${loi}/${tong}` : `✓ ĐẠT ${tong}/${tong}`}`)
    process.exit(loi ? 1 : 0)
}
chay().catch(e => { console.error('✗ Bộ kiểm hỏng:', e); process.exit(1) })
