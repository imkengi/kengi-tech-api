/**
 * check-ghi-khoan-chi — GHI KHOẢN CHI CÒN THIẾU + DUYỆT CẢ DANH SÁCH (23/12/2026).
 * Chạy: npm run check:ghi-khoan-chi
 *
 *  A. Soát đầu vào (hàm thuần).
 *  B. Chạy thử: không ghi gì; phân đúng mới / đã có / nghi trùng / lỗi; khoản trả hoá đơn nối vào phiếu có sẵn.
 *  C. Ghi thật: lệch con số đã duyệt ⇒ không ghi khoản nào; đúng ⇒ sao kê + phiếu CHỜ nối nhau như trang Ngân hàng làm;
 *     chạy lại ⇒ không đẻ thêm; một khoản hỏng ⇒ khoản đó quay đầu trọn vẹn, khoản khác vẫn vào.
 *  D. Duyệt: đổi trạng thái + bút toán cùng khối; bút toán không vào được ⇒ báo lỗi và phiếu VẪN chờ.
 *  E. Soát văn bản: nút «Duyệt» và đường quản trị dùng CHUNG một hàm.
 *  F. Huỷ phiếu (29/12/2026): chỉ bù dòng tiền do chính phiếu chép sang sao kê, không bịa «tiền vào» cho khoản chuyển thật;
 *     huỷ phiếu ghi trùng ⇒ sổ còn đúng MỘT lần chi, dòng sao kê nối sang phiếu được giữ; không chắc là trùng ⇒ chặn.
 *
 * Dữ liệu GIẢ hoàn toàn (repo công khai).
 */
import fs from 'fs'
import path from 'path'
import { ghiKhoanChi, soatDauVaoKhoanChi, type KhoanChiVao } from '../src/lib/ghiKhoanChi'
import { duyetPhieuChi } from '../src/lib/duyetPhieuChi'
import { huyPhieuChi, soatPhieuTrung } from '../src/lib/huyPhieuChi'

let dat = 0, hong = 0
function ca(ten: string, dung: boolean, them: any = '') {
    if (dung) { dat++; console.log(`  ✓ ${ten}`) } else {
        hong++
        console.log(`  ✗ ${ten}${them !== '' ? ` — ${typeof them === 'string' ? them : JSON.stringify(them)}` : ''}`)
    }
}
const doc = (tep: string) => fs.readFileSync(path.resolve(__dirname, '..', tep), 'utf8')

// ═══ Cửa hàng giả: hiểu in / not / gte / lte, trả ĐÚNG các cột được select, khối giao dịch quay đầu khi hỏng ═══
const khopMot = (v: any, w: any): boolean => {
    if (w === null || typeof w !== 'object' || w instanceof Date) return (v ?? null) === (w ?? null)
    if ('in' in w && !w.in.includes(v)) return false
    if ('not' in w && (v ?? null) === (w.not ?? null)) return false
    if ('gte' in w && !(new Date(v) >= new Date(w.gte))) return false
    if ('lte' in w && !(new Date(v) <= new Date(w.lte))) return false
    return true
}
const khop = (o: any, w: any = {}) => Object.keys(w).every(k => khopMot(o[k], w[k]))
const chon = (o: any, s?: any) => !o ? null : !s ? { ...o } : Object.fromEntries(Object.keys(s).filter(k => s[k]).map(k => [k, o[k]]))
function cuaHangGia() {
    const st = {
        expense: [] as any[], bankTransaction: [] as any[], journalEntry: [] as any[],
        bankAccount: [{ id: 'tk1', branchId: null }] as any[], khoaDen: null as string | null, soGhi: 0,
        hongKhi: null as null | ((bang: string, data: any) => boolean),
    }
    const bang = (ten: 'expense' | 'bankTransaction' | 'journalEntry' | 'bankAccount') => ({
        findMany: async ({ where, select }: any = {}) => st[ten].filter(x => khop(x, where)).map(x => chon(x, select)),
        findUnique: async ({ where, select }: any) => chon(st[ten].find(x => khop(x, where)), select),
        findFirst: async ({ where, select }: any) => chon(st[ten].find(x => khop(x, where)), select),
        create: async ({ data }: any) => {
            st.soGhi++
            if (st.hongKhi?.(ten, data)) throw new Error('hỏng giả')
            const r = { id: `${ten}-${st[ten].length + 1}`, ...data }
            st[ten].push(r)
            return { ...r }
        },
        update: async ({ where, data }: any) => { st.soGhi++; const r = st[ten].find(x => khop(x, where)); if (!r) throw new Error('P2025'); Object.assign(r, data); return { ...r } },
        updateMany: async ({ where, data }: any) => { st.soGhi++; const rs = st[ten].filter(x => khop(x, where)); rs.forEach(r => Object.assign(r, data)); return { count: rs.length } },
    })
    const prisma: any = {
        expense: bang('expense'), bankTransaction: bang('bankTransaction'), journalEntry: bang('journalEntry'), bankAccount: bang('bankAccount'),
        periodLock: { findFirst: async () => st.khoaDen ? { lockDate: st.khoaDen, periodType: 'month', createdAt: new Date() } : null },
        $transaction: async (fn: any) => {
            const truoc = structuredClone({ e: st.expense, b: st.bankTransaction, j: st.journalEntry })
            try { return await fn(prisma) } catch (e) { st.expense = truoc.e; st.bankTransaction = truoc.b; st.journalEntry = truoc.j; throw e }
        },
    }
    return { st, prisma }
}
const loiCua = async (f: () => Promise<any>): Promise<any> => { try { await f(); return null } catch (e) { return e } }

const ck = (ma: string, luc: string, tien: number, them: Partial<KhoanChiVao> = {}): KhoanChiVao => ({
    ma, luc, tien, loai: 'salary', dienGiai: 'Chuyển tiền — tien luong', nguoiNhan: 'NGUYEN VAN GIA', nganHang: { ten: 'NGUYEN VAN GIA - 0001', tk: '0001' }, ...them,
})
const the = (ma: string, luc: string, tien: number, them: Partial<KhoanChiVao> = {}): KhoanChiVao => ({
    ma, luc, tien, loai: 'internet', dienGiai: 'Phần mềm (giả)', nguoiNhan: 'NCC Giả', ...them,
})

function phanA() {
    console.log('\nA. Soát đầu vào')
    const tot = [ck('REF0000001', '2026-09-03T05:20:00.000Z', 1_234_000), the('THE-1-20260911', '2026-09-11T03:00:00+07:00', 450_000)]
    ca('A1 danh sách đúng ⇒ không lỗi', soatDauVaoKhoanChi(tot).length === 0, soatDauVaoKhoanChi(tot))
    ca('A2 rỗng / không phải mảng ⇒ báo thiếu', soatDauVaoKhoanChi([]).length === 1 && soatDauVaoKhoanChi(null).length === 1)
    const xau = (k: any) => soatDauVaoKhoanChi([k])
    ca('A3 mã lặp trong danh sách', soatDauVaoKhoanChi([tot[0], tot[0]]).some(l => /lặp lại/.test(l)))
    ca('A4 tiền lẻ, âm, 0, dạng chữ đều bị chặn', [1.5, -1, 0, '1000'].every(t => xau({ ...tot[0], tien: t }).length === 1))
    ca('A5 thời điểm thiếu múi giờ / ở tương lai bị chặn', xau({ ...tot[0], luc: '2026-09-03 12:01' }).length === 1 && xau({ ...tot[0], luc: '2999-01-01T00:00:00Z' }).length === 1)
    ca('A6 loại lạ, loại trả nhà cung cấp, tên thừa kế (constructor) bị chặn', ['la', 'supplier_payment', 'constructor'].every(l => xau({ ...tot[0], loai: l }).length === 1))
    ca('A7 nối phiếu hoá đơn mà không phải chuyển khoản ⇒ chặn', xau(the('THE-1-20260906', '2026-09-06T00:00:00Z', 1000, { ganPhieu: 'x' })).length === 1)
}

/** Cửa hàng có sẵn: một phiếu từ sao kê, một phiếu nhập tay, hai hoá đơn chờ, một phiếu đã huỷ */
function boiCanh() {
    const g = cuaHangGia()
    g.st.bankTransaction.push({ id: 'sk1', referenceNo: 'REF0000009', isReconciled: true, matchedExpenseId: 'p-sk' },
        { id: 'sk2', referenceNo: 'REF0000008', isReconciled: false, matchedExpenseId: null })
    g.st.expense.push(
        { id: 'p-sk', status: 'active', amount: 4_100_000, date: new Date('2026-09-04T03:00:00Z'), sourceRef: 'BANK-sk1', description: 'Chi theo sao kê: luong', category: 'salary' },
        { id: 'p-tay', status: 'active', amount: 450_000, date: new Date('2026-09-12T03:00:00Z'), sourceRef: null, description: 'nhập tay', category: 'other' },
        { id: 'p-hd1', status: 'pending', amount: 5_008_000, date: new Date('2026-02-16T17:00:00Z'), sourceRef: '0100000001|K26T|11', description: 'HĐ 11', category: 'Hoá đơn đầu vào', paidBy: null },
        { id: 'p-hd2', status: 'active', amount: 700_000, date: new Date('2026-02-16T17:00:00Z'), sourceRef: '0100000001|K26T|12', description: 'HĐ 12', category: 'Hoá đơn đầu vào', paidBy: null },
        { id: 'p-huy', status: 'cancelled', amount: 90_000, date: new Date('2026-05-01T03:00:00Z'), sourceRef: 'CHI|THE-1-20260501', description: 'đã huỷ', category: 'internet' },
    )
    return g
}
const NOI = (ma: string, tien: number, khoa = '0100000001|K26T|11') => ck(ma, '2026-02-17T02:10:00Z', tien, { loai: 'supplies', ganPhieu: khoa })

async function phanB() {
    console.log('\nB. Chạy thử')
    const { st, prisma } = boiCanh()
    const chay = (khoan: KhoanChiVao[]) => ghiKhoanChi(prisma, { khoan, bankAccountId: 'tk1', branchId: 'cn1', ghi: false })
    const kq = await chay([
        ck('REF0000001', '2026-09-03T05:20:00Z', 4_100_000),            // cùng tiền phiếu sao kê khác tham chiếu ⇒ khoản khác
        ck('REF0000009', '2026-09-04T03:00:00Z', 4_100_000),            // tham chiếu đã có
        ck('REF0000008', '2026-09-04T03:00:00Z', 111_000),              // dòng sao kê chờ đối soát
        the('THE-1-20260911', '2026-09-11T03:00:00Z', 450_000),         // trùng tiền phiếu nhập tay, cách 1 ngày
        the('THE-1-20260927', '2026-09-27T03:00:00Z', 450_000),         // cùng tiền nhưng cách 15 ngày
        the('THE-1-20260501', '2026-05-01T03:00:00Z', 90_000),          // phiếu cũ đã bị huỷ
        NOI('REF0000011', 5_000_000), NOI('REF0000012', 8_000),
    ])
    const kq1 = (ma: string) => kq.dong.find(d => d.ma === ma)!
    ca('B1 chạy thử KHÔNG ghi gì', st.soGhi === 0)
    ca('B2 cùng số tiền nhưng khác số tham chiếu ⇒ hai lần chuyển khác nhau, vẫn MỚI', kq1('REF0000001').ketQua === 'moi', kq1('REF0000001'))
    ca('B3 số tham chiếu đã có ⇒ đã có', kq1('REF0000009').ketQua === 'da-co')
    ca('B4 dòng sao kê có sẵn mà chưa đối soát ⇒ không tự ghi', kq1('REF0000008').ketQua === 'nghi-trung')
    ca('B5 trả thẻ trùng tiền một phiếu nhập tay trong 3 ngày ⇒ nghi trùng, chỉ đúng phiếu', kq1('THE-1-20260911').ketQua === 'nghi-trung' && kq1('THE-1-20260911').phieuId === 'p-tay')
    ca('B6 cùng tiền cách xa ngày ⇒ MỚI', kq1('THE-1-20260927').ketQua === 'moi')
    ca('B7 phiếu đã bị HUỶ ⇒ không tạo lại', kq1('THE-1-20260501').ketQua === 'da-co' && /huỷ/.test(kq1('THE-1-20260501').chiTiet || ''))
    ca('B8 hai lần chuyển cộng đúng tiền hoá đơn ⇒ nối vào phiếu đó, không tính là phiếu mới', kq.noi.so === 2 && kq.noi.tong === 5_008_000 && kq1('REF0000011').phieuId === 'p-hd1' && kq.phieu.so === 2 && kq.phieu.tong === 4_550_000, { phieu: kq.phieu, noi: kq.noi })
    ca('B9 ngày là ngày VN (23:30 đêm vẫn đúng ngày)', (await chay([ck('REF0000031', '2026-09-30T17:30:00Z', 1000)])).dong[0].ngay === '2026-10-01')
    const l1 = await chay([NOI('REF0000013', 4_900_000)])
    const l2 = await chay([NOI('REF0000014', 700_000, '0100000001|K26T|12')])
    const l3 = await chay([NOI('REF0000015', 700_000, '0100000001|K26T|99')])
    ca('B10 lệch tiền hoá đơn / phiếu đã duyệt / chưa có phiếu ⇒ lỗi, không nối bừa', [l1, l2, l3].every(x => x.loi === 1 && x.noi.so === 0), [l1.dong, l2.dong, l3.dong])
    st.khoaDen = '2026-09-30'
    const k = await chay([ck('REF0000001', '2026-09-03T05:20:00Z', 1000), ck('REF0000002', '2026-10-03T05:20:00Z', 1000)])
    ca('B11 khoản rơi vào kỳ đã khoá sổ ⇒ lỗi; khoản ngoài kỳ vẫn được', k.dong[0].ketQua === 'loi' && k.dong[1].ketQua === 'moi', k.dong)
    const e = await loiCua(() => ghiKhoanChi(prisma, { khoan: [ck('REF0000001', '2026-09-03T05:20:00Z', 1000)], bankAccountId: 'khong-co', ghi: false }))
    ca('B12 tài khoản ngân hàng không có ⇒ 400', e?.status === 400)
}

async function phanC() {
    console.log('\nC. Ghi thật')
    const { st, prisma } = boiCanh()
    const khoan = [ck('REF0000001', '2026-09-03T05:20:00Z', 4_100_000), the('THE-1-20260927', '2026-09-27T03:00:00Z', 450_000), NOI('REF0000011', 5_000_000), NOI('REF0000012', 8_000)]
    const kyVong = { soPhieu: 2, tongPhieu: 4_550_000, soNoi: 2, tongNoi: 5_008_000 }
    const ghi = (kv: any, ds = khoan) => ghiKhoanChi(prisma, { khoan: ds, bankAccountId: 'tk1', branchId: 'cn1', ghi: true, kyVong: kv })
    const e1 = await loiCua(() => ghi({ ...kyVong, tongPhieu: 4_550_001 })), e2 = await loiCua(() => ghi(undefined))
    ca('C1 lệch / thiếu con số đã duyệt ⇒ 409, KHÔNG ghi khoản nào', e1?.status === 409 && e2?.status === 409 && st.soGhi === 0, [e1?.message, e2?.message])
    const soPhieuTruoc = st.expense.length
    const kq = await ghi(kyVong)
    const sk = st.bankTransaction.find(b => b.referenceNo === 'REF0000001')!, p = st.expense.find(x => x.sourceRef === `BANK-${sk?.id}`)!
    ca('C2 chuyển khoản ⇒ dòng sao kê đã đối soát nối với phiếu CHỜ BANK-<id>', !!sk && !!p && sk.isReconciled === true && sk.matchedExpenseId === p.id && sk.type === 'debit' && p.status === 'pending', { sk, p })
    ca('C3 phiếu: trả ngân hàng, đúng tài khoản, loại, tiền, chi nhánh, người nhận, thời điểm; diễn giải như trang Ngân hàng',
        p.paidBy === 'bank' && p.bankAccountId === 'tk1' && p.category === 'salary' && p.amount === 4_100_000 && p.branchId === 'cn1'
        && p.supplierName === 'NGUYEN VAN GIA' && p.date.toISOString() === '2026-09-03T05:20:00.000Z' && p.description.startsWith('Chi theo sao kê: '), p)
    const t = st.expense.find(x => x.sourceRef === 'CHI|THE-1-20260927')
    ca('C4 trả thẻ ⇒ chỉ phiếu chi, không có dòng sao kê', !!t && t.status === 'pending' && !st.bankTransaction.some(b => b.referenceNo === 'THE-1-20260927'), t)
    const hd = st.expense.find(x => x.id === 'p-hd1')!
    ca('C5 trả hoá đơn ⇒ hai dòng sao kê nối phiếu hoá đơn, phiếu đổi sang trả ngân hàng, không đẻ phiếu thứ hai',
        hd.paidBy === 'bank' && hd.bankAccountId === 'tk1' && hd.status === 'pending' && st.bankTransaction.filter(b => b.matchedExpenseId === 'p-hd1').length === 2
        && st.expense.length === soPhieuTruoc + 2 && kq.loi === 0, st.expense.length)
    const e3 = await loiCua(() => ghi(kyVong)), lai = await ghiKhoanChi(prisma, { khoan, bankAccountId: 'tk1', branchId: 'cn1', ghi: false })
    ca('C6 chạy lại ⇒ tất cả «đã có», không đẻ thêm', e3?.status === 409 && lai.daCo === 4 && lai.phieu.so === 0 && st.expense.length === soPhieuTruoc + 2, lai.dong)

    const g2 = boiCanh()
    g2.st.hongKhi = (b, d) => b === 'expense' && d.amount === 222_000
    const kq2 = await ghiKhoanChi(g2.prisma, {
        khoan: [ck('REF0000021', '2026-09-20T03:00:00Z', 111_000), ck('REF0000022', '2026-09-21T03:00:00Z', 222_000), ck('REF0000023', '2026-09-22T03:00:00Z', 333_000)],
        bankAccountId: 'tk1', branchId: null, ghi: true, kyVong: { soPhieu: 3, tongPhieu: 666_000, soNoi: 0, tongNoi: 0 },
    })
    ca('C7 một khoản hỏng ⇒ dòng sao kê của nó cũng quay đầu, hai khoản kia vẫn vào, báo đúng khoản lỗi', kq2.loi === 1 && kq2.phieu.so === 2
        && kq2.dong[1].ketQua === 'loi' && !g2.st.bankTransaction.some(b => b.referenceNo === 'REF0000022') && g2.st.bankTransaction.some(b => b.referenceNo === 'REF0000023'), kq2.dong)
}

async function phanD() {
    console.log('\nD. Duyệt')
    const { st, prisma } = cuaHangGia()
    const phieu = (id: string, them: any = {}) => st.expense.push({ id, status: 'pending', category: 'internet', paidBy: 'bank', amount: 110_000, vatAmount: 10_000, branchId: null, description: 'Phần mềm (giả)', supplierName: 'NCC Giả', date: new Date('2026-09-05T03:00:00Z'), ...them })
    phieu('a')
    const r = await duyetPhieuChi(prisma, 'a', { loaiHinh: 'individual' })
    ca('D1 hộ kinh doanh: thành active + MỘT bút toán Nợ 6422 / Có 112 cả tiền thuế, đúng ngày', r.status === 'active' && st.journalEntry.length === 1
        && st.journalEntry[0].debitAccount === '6422' && st.journalEntry[0].creditAccount === '112' && st.journalEntry[0].amount === 110_000 && st.journalEntry[0].date === '2026-09-05' && st.journalEntry[0].reference === 'EXP-a', st.journalEntry)
    const e = await loiCua(() => duyetPhieuChi(prisma, 'a', { loaiHinh: 'individual' }))
    ca('D2 duyệt lần hai ⇒ 400, không thêm bút toán', e?.status === 400 && st.journalEntry.length === 1)
    phieu('b')
    st.hongKhi = b => b === 'journalEntry'
    const conSoat = console.error; console.error = () => {}
    const e2 = await loiCua(() => duyetPhieuChi(prisma, 'b', { loaiHinh: 'company' }))
    console.error = conSoat
    ca('D3 bút toán không ghi được ⇒ báo lỗi, phiếu VẪN chờ (không báo «đã duyệt» khống)', !!e2 && st.expense.find(x => x.id === 'b')!.status === 'pending', e2?.message)
    st.hongKhi = null
    phieu('c', { category: 'supplier_payment', sourceRef: 'MISA-1' })
    const soTruoc = st.journalEntry.length
    const rc = await duyetPhieuChi(prisma, 'c', { loaiHinh: 'company' })
    ca('D4 phiếu trả NCC đổ từ MISA vốn không có bút toán riêng ⇒ vẫn duyệt được', rc.status === 'active' && st.journalEntry.length === soTruoc)
}

/** Hoá đơn 1.080.000 (thuế 80.000) + phiếu tự sinh từ dòng sao kê trả chính hoá đơn đó một ngày trước; phiếu sao kê đã vào sổ */
function haiPhieuTrung(suaBo: any = {}, suaGiu: any = {}) {
    const g = cuaHangGia()
    g.st.bankTransaction.push({ id: 'dong1', type: 'debit', amount: 1_080_000, date: new Date('2026-08-04T08:00:00Z'), description: 'chuyen tien hang', reference: 'REF0000031', isReconciled: true, matchedExpenseId: 'bo' })
    g.st.expense.push(
        { id: 'bo', status: 'active', category: 'other', amount: 1_080_000, vatAmount: null, paidBy: 'bank', bankAccountId: 'tk1', branchId: null, date: new Date('2026-08-04T08:00:00Z'), description: 'Chi theo sao kê: chuyen tien hang', sourceRef: 'BANK-dong1', invoiceNo: null, ...suaBo },
        { id: 'giu', status: 'active', category: 'Hoá đơn đầu vào', amount: 1_080_000, vatAmount: 80_000, paidBy: null, bankAccountId: null, branchId: null, date: new Date('2026-08-04T17:00:00Z'), description: 'HĐ giả', supplierName: 'NCC Giả', supplierTaxCode: '0000000000', invoiceSymbol: '1C26AAA', invoiceNo: '11', sourceRef: '0000000000|1C26AAA|11', ...suaGiu })
    g.st.journalEntry.push({ id: 'j1', reference: 'EXP-bo', date: '2026-08-04', debitAccount: '6428', creditAccount: '112', amount: 1_080_000, description: 'chi' })
    return g
}
const phieuCua = (st: any, id: string) => st.expense.find((e: any) => e.id === id)
const tongNo = (st: any, tk: string) => st.journalEntry.reduce((s: number, j: any) => s + (j.debitAccount === tk ? j.amount : 0) - (j.creditAccount === tk ? j.amount : 0), 0)

async function phanF() {
    console.log('\nF. Huỷ phiếu')
    const mot = (them: any, dong: any[] = []) => {
        const g = cuaHangGia()
        g.st.expense.push({ id: 'p', status: 'active', category: 'internet', amount: 200_000, paidBy: 'bank', bankAccountId: 'tk1', branchId: null, date: new Date('2026-09-05T03:00:00Z'), description: 'Phần mềm (giả)', sourceRef: null, ...them })
        g.st.bankTransaction.push(...dong)
        g.st.journalEntry.push({ id: 'j', reference: 'EXP-p', date: '2026-09-05', debitAccount: '6422', creditAccount: '112', amount: 200_000 })
        return g
    }
    const f1 = mot({}, [{ id: 'chep', type: 'debit', amount: 200_000, reference: 'EXP-p' }])
    const r1 = await huyPhieuChi(f1.prisma, 'p', { lyDo: '  nhập nhầm ' })
    const bu = f1.st.bankTransaction.find(b => b.reference === 'EXP-CANCEL-p')
    ca('F1 phiếu lập tay trả từ tài khoản ⇒ huỷ, ghi lý do, bù đúng dòng Kengi đã chép, đảo bút toán', r1.status === 'cancelled' && r1.cancelReason === 'nhập nhầm' && r1.cancelledAt instanceof Date
        && bu?.type === 'credit' && bu.amount === 200_000 && bu.bankAccountId === 'tk1' && f1.st.journalEntry.length === 2 && tongNo(f1.st, '6422') === 0 && f1.st.journalEntry[1].reference === 'VOID-EXP-p', f1.st)
    const that = [{ id: 'sk', type: 'debit', amount: 200_000, reference: 'REF0000041', matchedExpenseId: 'p' }]
    for (const [ten, them, dong] of [['sinh từ sao kê', { sourceRef: 'BANK-sk' }, that], ['hoá đơn nối dòng sao kê', { sourceRef: '0000000000|1C26AAA|9', invoiceNo: '9' }, that], ['trả thẻ', { sourceRef: 'CHI|THE-1' }, []]] as any[]) {
        const f = mot(them, structuredClone(dong)); await huyPhieuChi(f.prisma, 'p')
        ca(`F2 phiếu ${ten}: tiền đã ra thật ⇒ KHÔNG bịa dòng tiền vào, sổ vẫn đảo`, f.st.bankTransaction.length === dong.length && phieuCua(f.st, 'p').status === 'cancelled' && tongNo(f.st, '6422') === 0, f.st.bankTransaction)
    }
    const lan2 = await loiCua(() => huyPhieuChi(f1.prisma, 'p')), lac = await loiCua(() => huyPhieuChi(f1.prisma, 'khong-co'))
    ca('F3 huỷ lần hai ⇒ 400, không thêm dòng bù / bút toán; mã lạ ⇒ 404', lan2?.status === 400 && lac?.status === 404 && f1.st.bankTransaction.length === 2 && f1.st.journalEntry.length === 2)
    const f4 = mot({}, [{ id: 'chep', type: 'debit', amount: 200_000, reference: 'EXP-p' }]), docThat = f4.prisma.expense.findUnique
    f4.prisma.expense.findUnique = async (a: any) => { const r = await docThat(a); f4.st.expense[0].status = 'cancelled'; return r }   // người khác vừa huỷ xong, sau lúc mình đọc
    const e4 = await loiCua(() => huyPhieuChi(f4.prisma, 'p'))
    ca('F4 hai lần bấm cùng lúc ⇒ lần sau 409, không sinh dòng bù thứ hai', e4?.status === 409 && f4.st.bankTransaction.length === 1 && f4.st.journalEntry.length === 1, e4?.message)

    const a = haiPhieuTrung(), s0 = await soatPhieuTrung(a.prisma, 'bo', 'giu')
    ca('F5 chạy thử hai phiếu trùng: không ghi gì, thông, báo đúng dòng sao kê + bút toán', a.st.soGhi === 0 && !s0.chan.length && s0.dongSaoKe.length === 1 && s0.daoButToan === 1 && s0.ghiButToan
        && s0.bo?.tien === 1_080_000 && s0.bo?.ngay === '2026-08-04' && s0.giu?.ngay === '2026-08-05' && s0.giu?.hoaDon === '0000000000|1C26AAA|11', s0)
    await huyPhieuChi(a.prisma, 'bo', { thayBang: 'giu', loaiHinh: 'individual', lyDo: 'trùng' })
    const moi = a.st.journalEntry.find(j => j.reference === 'EXP-giu')
    ca('F6 huỷ phiếu trùng (hộ): sổ còn đúng MỘT lần chi, bút toán của hoá đơn đúng ngày hoá đơn, Có 112, cả tiền thuế', phieuCua(a.st, 'bo').status === 'cancelled' && phieuCua(a.st, 'giu').status === 'active'
        && tongNo(a.st, '6428') === 1_080_000 && tongNo(a.st, '112') === -1_080_000 && a.st.journalEntry.length === 3 && moi?.date === '2026-08-05' && moi.creditAccount === '112' && moi.amount === 1_080_000, a.st.journalEntry)
    ca('F7 dòng sao kê thật nối sang phiếu được giữ, phiếu đó thành trả qua ngân hàng; sao kê không thêm dòng nào', a.st.bankTransaction.length === 1 && a.st.bankTransaction[0].matchedExpenseId === 'giu' && a.st.bankTransaction[0].isReconciled
        && phieuCua(a.st, 'giu').paidBy === 'bank' && phieuCua(a.st, 'giu').bankAccountId === 'tk1', a.st.bankTransaction)
    const c = haiPhieuTrung(); await huyPhieuChi(c.prisma, 'bo', { thayBang: 'giu', loaiHinh: 'company' })
    ca('F8 công ty: phiếu được giữ tách thuế đầu vào 1331', tongNo(c.st, '6428') === 1_000_000 && tongNo(c.st, '1331') === 80_000 && tongNo(c.st, '112') === -1_080_000, c.st.journalEntry)
    const d = haiPhieuTrung(); d.st.journalEntry.push({ id: 'j2', reference: 'EXP-giu', date: '2026-08-05', debitAccount: '6428', creditAccount: '111', amount: 1_080_000 })
    await huyPhieuChi(d.prisma, 'bo', { thayBang: 'giu', loaiHinh: 'individual' })
    ca('F9 phiếu được giữ đã vào sổ ⇒ không ghi lần hai', d.st.journalEntry.length === 3 && tongNo(d.st, '6428') === 1_080_000, d.st.journalEntry)
    const k = haiPhieuTrung(); k.st.khoaDen = '2026-08-31'; k.st.journalEntry.push({ id: 'j2', reference: 'EXP-giu', date: '2026-08-05', debitAccount: '6428', creditAccount: '112', amount: 1_080_000 })
    ca('F9b kỳ đã khoá nhưng hoá đơn đã vào sổ từ trước ⇒ vẫn huỷ được phiếu trùng (bút toán đảo ghi ngày hôm nay)', !(await soatPhieuTrung(k.prisma, 'bo', 'giu')).chan.length
        && (await huyPhieuChi(k.prisma, 'bo', { thayBang: 'giu', loaiHinh: 'individual' })).status === 'cancelled' && tongNo(k.st, '6428') === 1_080_000, k.st.journalEntry)
    // Trùng chiều ngược lại: hoá đơn đã nối dòng sao kê thật, phiếu thừa là phiếu lập tay (Kengi có chép thêm một dòng tiền ra)
    const t = haiPhieuTrung({ sourceRef: null }); t.st.bankTransaction[0].matchedExpenseId = 'giu'
    t.st.bankTransaction.push({ id: 'chep', type: 'debit', amount: 1_080_000, reference: 'EXP-bo', bankAccountId: 'tk1', date: new Date('2026-08-04T08:00:00Z') })
    const st = await soatPhieuTrung(t.prisma, 'bo', 'giu'); await huyPhieuChi(t.prisma, 'bo', { thayBang: 'giu', loaiHinh: 'individual' })
    ca('F9c phiếu thừa lập tay, hoá đơn đã có dòng sao kê riêng ⇒ bù dòng đã chép, dòng sao kê thật giữ nguyên', !st.chan.length && st.dongSaoKe.length === 0 && t.st.bankTransaction.length === 3
        && t.st.bankTransaction[0].matchedExpenseId === 'giu' && t.st.bankTransaction.some(b => b.reference === 'EXP-CANCEL-bo' && b.type === 'credit') && tongNo(t.st, '6428') === 1_080_000, { st, dong: t.st.bankTransaction })

    const thu = async (ten: string, mau: RegExp, g: any, bo = 'bo', giu = 'giu') => {
        const truoc = JSON.stringify([g.st.expense, g.st.bankTransaction, g.st.journalEntry])
        const s = await soatPhieuTrung(g.prisma, bo, giu), e = await loiCua(() => huyPhieuChi(g.prisma, bo, { thayBang: giu, loaiHinh: 'individual' }))
        ca(`F10 chặn: ${ten}`, s.chan.some(x => mau.test(x)) && [400, 404, 409].includes(e?.status) && JSON.stringify([g.st.expense, g.st.bankTransaction, g.st.journalEntry]) === truoc, { chan: s.chan, loi: e?.message })
    }
    await thu('khác số tiền', /số tiền khác nhau/, haiPhieuTrung({}, { amount: 1_081_000 }))
    await thu('cách nhau hơn một tuần', /cách nhau hơn/, haiPhieuTrung({}, { date: new Date('2026-08-12T17:00:00Z') }))
    await thu('hai hoá đơn khác nhau', /hai hoá đơn khác nhau/, haiPhieuTrung({ invoiceNo: '12', invoiceSymbol: '1C26AAA', supplierTaxCode: '0000000000' }))
    await thu('định huỷ phiếu có hoá đơn, giữ phiếu không', /đổi lại hai phiếu/, haiPhieuTrung(), 'giu', 'bo')
    await thu('trả nhà cung cấp', /công nợ/, haiPhieuTrung({ category: 'supplier_payment' }))
    await thu('phiếu giữ đã bị huỷ', /không có hiệu lực/, haiPhieuTrung({}, { status: 'cancelled' }))
    await thu('phiếu giữ còn chờ duyệt', /không có hiệu lực/, haiPhieuTrung({}, { status: 'pending' }))
    await thu('phiếu huỷ đã huỷ rồi', /không còn hiệu lực/, haiPhieuTrung({ status: 'cancelled' }))
    await thu('hai mã giống nhau', /giống nhau/, haiPhieuTrung(), 'bo', 'bo')
    await thu('mã lạ', /không thấy phiếu được giữ/, haiPhieuTrung(), 'bo', 'khong-co')
    const hai = haiPhieuTrung(); hai.st.bankTransaction.push({ id: 'dong2', type: 'debit', amount: 1_080_000, date: new Date('2026-08-05T08:00:00Z'), description: 'lan hai', matchedExpenseId: 'giu' })
    await thu('hoá đơn đã nối một lần chuyển KHÁC', /một lần chuyển tiền riêng/, hai)
    const daoRoi = haiPhieuTrung(); daoRoi.st.journalEntry.push({ id: 'j3', reference: 'VOID-EXP-bo', date: '2026-08-06', debitAccount: '112', creditAccount: '6428', amount: 1_080_000 })
    await thu('bút toán đã bị đảo từ trước', /đã bị đảo/, daoRoi)
    const khoa = haiPhieuTrung(); khoa.st.khoaDen = '2026-08-31'
    await thu('kỳ của hoá đơn đã khoá sổ mà hoá đơn chưa vào sổ', /khoá sổ/, khoa)
    const gay = haiPhieuTrung(); gay.st.hongKhi = (b, x) => b === 'journalEntry' && x.reference === 'EXP-giu'
    const conSoat = console.error; console.error = () => {}
    const eg = await loiCua(() => huyPhieuChi(gay.prisma, 'bo', { thayBang: 'giu', loaiHinh: 'individual' }))
    console.error = conSoat
    ca('F11 không ghi được bút toán của hoá đơn ⇒ báo lỗi, quay đầu trọn vẹn: phiếu trùng còn hiệu lực, sao kê còn nối phiếu cũ', !!eg && phieuCua(gay.st, 'bo').status === 'active'
        && gay.st.journalEntry.length === 1 && gay.st.bankTransaction[0].matchedExpenseId === 'bo' && !phieuCua(gay.st, 'giu').bankAccountId, eg?.message)
}

function phanE() {
    console.log('\nE. Soát văn bản')
    const ex = doc('src/routes/expenses.ts'), ad = doc('src/routes/admin.ts'), pkg = JSON.parse(doc('package.json'))
    const nut = ex.slice(ex.indexOf("router.post('/:id/approve'"), ex.indexOf("router.delete('/:id'"))
    ca('E1 nút «Duyệt» trên web gọi duyetPhieuChi, không tự ghi sổ riêng', /await duyetPhieuChi\(prisma, id/.test(nut) && !/postExpenseJournal/.test(nut))
    const g = ad.slice(ad.indexOf("router.post('/ghi-khoan-chi'"), ad.indexOf("router.post('/duyet-phieu-chi'"))
    const d = ad.slice(ad.indexOf("router.post('/duyet-phieu-chi'"), ad.indexOf('/* HUỶ PHIẾU CHI GHI TRÙNG'))
    const h = ad.slice(ad.indexOf("router.post('/huy-phieu-chi-trung'"), ad.indexOf('/* TÌM THƯ THEO NGƯỜI GỬI'))
    const nutHuy = ex.slice(ex.indexOf("router.post('/:id/cancel'"), ex.indexOf("router.post('/:id/approve'"))
    ca('E2 ghi khoản chi: mặc định chạy thử, ghi thật cần apply === true và truyền kyVong', /const ghi = b\.apply === true/.test(g) && /kyVong: b\.kyVong/.test(g))
    ca('E3 duyệt danh sách: cần ids + đúng con số, cùng hàm với nút trên web', /b\.apply !== true/.test(d) && /b\.kyVong\?\.so !== cho\.length/.test(d) && /await duyetPhieuChi\(sp, e\.id/.test(d))
    ca('E4 cả ba để lại nhật ký', [g, d, h].every(x => /auditLog\.create/.test(x)))
    ca('E6 nút «Huỷ phiếu» trên web gọi huyPhieuChi, soát chi nhánh trước, không tự ghi sao kê / sổ', /await huyPhieuChi\(prisma, id/.test(nutHuy) && !/bankTransaction|reverseJournalRefs/.test(nutHuy)
        && nutHuy.indexOf('canAccessBranch(') > 0 && nutHuy.indexOf('canAccessBranch(') < nutHuy.indexOf('huyPhieuChi('))
    ca('E7 huỷ phiếu trùng: mặc định chạy thử, bị chặn thì dừng, đúng số tiền đã duyệt mới huỷ, cùng hàm với nút trên web', h.indexOf('b.apply !== true') > 0 && h.indexOf('b.apply !== true') < h.indexOf('soat.chan.length')
        && h.indexOf('soat.chan.length') < h.indexOf('b.kyVong?.tien !== soat.bo?.tien') && h.indexOf('b.kyVong?.tien') < h.indexOf('await huyPhieuChi(sp, bo'))
    ca('E5 có trong check:all', String(pkg.scripts['check:all-goc']).includes('check:ghi-khoan-chi'))
}

;(async () => {
    phanA()
    await phanB()
    await phanC()
    await phanD()
    await phanF()
    phanE()
    console.log(`\n${dat} đạt, ${hong} hỏng`)
    process.exit(hong ? 1 : 0)
})().catch(e => { console.error(e); process.exit(1) })
