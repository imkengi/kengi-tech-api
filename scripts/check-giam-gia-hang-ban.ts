/**
 * Bộ soát GIẢM GIÁ SAU BÁN — npx tsx scripts/check-giam-gia-hang-ban.ts (31/12/2026)
 *
 * Bớt tiền cho khách sau khi đã bán, khách giữ nguyên hàng. Phiếu GG- đi chung đường với hàng trả nên lỗi dễ gặp nhất là nơi nào đó tưởng nó là hàng trả: cộng kho,
 * trừ giá vốn, đếm «đã trả hàng», giảm cả dòng hàng trên hoá đơn. Lỗi thứ hai là tiền: khách trả hàng sau khi đã được giảm mà vẫn hoàn theo giá cũ.
 * Chạy các tuyến thật của routes/transactions, returns, tax trên quầy bán giả (scripts/gia-quay).
 */
import transactionsRouter from '../src/routes/transactions'
import returnsRouter from '../src/routes/returns'
import salesTripsRouter from '../src/routes/salesTrips'
import { buildDebtHistory } from '../src/routes/customers'
import { tinhDongTien } from '../src/lib/dongTien'
import { dongDieuChinh, dongGiamGia } from '../src/lib/dongDieuChinh'
import { hangTraTrongKy } from '../src/lib/hangTraTrongKy'
import { soDoMuaHang } from '../src/lib/soDoMuaHang'
import { dieuKienNguonTra, dongSauGiam, laPhieuGiamGia, MOI_NHOM_TRA, nhomPhieuTra, phanGiamKhiTra, type NguonPhieuTra } from '../src/lib/traHangPhieu'
import { khopWhere } from './gia-hang-tra'
import { chup, cuaPhieu, goi, huy, moCuaHang, mon, mon2, tra, xemPhieu, type CuaHang, type O } from './gia-quay'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet)?.slice(0, 1200) : ''}`)
}
const giong = (ten: string, ch: CuaHang, truoc: string) => dung(ten, chup(ch) === truoc, { truoc: JSON.parse(truoc), sau: JSON.parse(chup(ch)) })

const giam = async (ch: CuaHang, dong: Array<[string, any]> | null, them: O = {}, headers: O = {}) => {
    const r = await goi(ch, transactionsRouter, 'put', '/:id/giam-gia', { id: 't1', headers, body: { lyDo: 'Trầy vỏ', ...(dong ? { dong: dong.map(([dongId, tien]) => ({ dongId, tien })) } : {}), ...them } })
    return { ...r, gg: r.d?.data?.phieuGiamGia as any }
}
const ban = (ch: CuaHang) => ch.bang('transaction')[0]!
const so = (ch: CuaHang, tk: string) => ch.bang('journalEntry').reduce((s, j) => s + (j.debitAccount.startsWith(tk) ? j.amount : 0) - (j.creditAccount.startsWith(tk) ? j.amount : 0), 0)
const but = (ch: CuaHang, dau: string) => ch.bang('journalEntry').filter(j => j.reference.startsWith(dau)).map(j => `${j.debitAccount}/${j.creditAccount} ${j.amount}`).join('; ')
const vuaRoi = () => [new Date(Date.now() - 3600e3), new Date(Date.now() + 3600e3)] as const
const muoi = (o: O = {}, them: Record<string, O[]> = {}) => moCuaHang([mon('d1', 'p1', 10, 100000)], o, them)
const no = (o: O = {}) => muoi({ status: 'partial', amountReceived: 300000, customerId: 'k1', customerName: 'Chị Lan', ...o })

async function main() {
    // ═══ 1. Tiền mặt, có VAT ═══
    {
        const ch = moCuaHang(mon2(), { tax: 62000, customerId: 'k1' }), truoc = chup(ch), sl = ch.goi.length
        const x = await giam(ch, [['d1', 50000]], { xemTruoc: true, lyDo: undefined }), d = x.d.data
        dung('xem trước: từng dòng còn bao nhiêu, bớt 50.000 + VAT 5.000, chi lại 55.000', x.ma === 200 && d.xemTruoc === true && d.dong.map((i: any) => i.conLai).join() === '500000,120000' && d.tienGiam === 50000 && d.vatGiam === 5000
            && d.tongGiam === 55000 && d.truNo === 0 && d.tienChi === 55000 && d.coThue === true && d.tongConLai === 620000, d)
        dung('… chưa ghi gì, không đòi lý do', !ch.goi.slice(sl).some(g => /\.(create|update|updateMany|delete)$/.test(g)), ch.goi.slice(sl)); giong('… mọi con số còn nguyên', ch, truoc)
        const r = await giam(ch, [['d1', '50000']]), g = ch.bang('returnOrder')[0]!, i = ch.bang('returnItem')[0]!
        dung('lưu ⇒ phiếu GG- hoàn tất, gắn phiếu bán, ghi lý do', r.ma === 200 && /^GG-\d{4}$/.test(r.gg?.code) && g.status === 'completed' && g.transactionId === 't1' && g.reason === 'Trầy vỏ' && g.totalRefund === 55000 && g.refundAmount === 55000 && g.refundMethod === 'cash' && !!g.refundedAt, [r.d, g])
        dung('… món ghi số lượng 0, đơn giá = tiền bớt của dòng, đúng dòng, không phải hàng về', ch.bang('returnItem').length === 1 && i.quantity === 0 && i.unitPrice === 50000 && i.dongId === 'd1' && i.restocked === false && i.disposed === false, i)
        dung('… kho và giá vốn không động', ch.ton('p1') === 50 && !ch.bang('inventoryTransaction').length && !ch.bang('damagedEntry').length && so(ch, '632') === 0 && so(ch, '156') === 0, ch.bang('inventoryTransaction'))
        dung('… sổ: Nợ 5213 / Có 111, thuế Nợ 3331', but(ch, `RET-${r.gg.code}`) === '5213/111 50000' && but(ch, `RETVAT-${r.gg.code}`) === '3331/111 5000' && ch.bang('journalEntry').length === 2, ch.bang('journalEntry'))
        dung('… phiếu bán vẫn «hoàn thành», có dấu đã bớt; khách bớt doanh số, không bớt đơn', ban(ch).status === 'completed' && !!ban(ch).returnedAt && ban(ch).returnReason === 'Giảm giá: Trầy vỏ' && ch.bang('customer')[0]!.totalPurchases === 627000 && ch.bang('customer')[0]!.totalOrders === 3, ban(ch))
        dung('… nhật ký ghi người lập', ch.bang('auditLog').some(a => a.action === 'price_reduction' && a.entityId === g.id && a.userId === 'u1'))
        const p = await xemPhieu(ch)
        dung('chi tiết phiếu bán: giảm giá tách khỏi trả hàng', p.daTraHang === 0 && p.daGiamGia === 55000 && p.phieuTra[0].loai === 'giam_gia' && p.phieuTra[0].items[0].dongId === 'd1' && p.viecDuocLam.giam_gia === true, [p.daTraHang, p.daGiamGia, p.phieuTra])
        const h = await huy(ch, g.id); dung('huỷ phiếu giảm giá ⇒ 200', h.ma === 200 && h.d.data.status === 'cancelled' && h.d.data.loai === 'giam_gia', h.d); giong('… mọi con số về như cũ', ch, truoc)
        dung('… không để lại dòng thẻ kho nào', !ch.bang('inventoryTransaction').length)
        const l = await giam(ch, null, { tongGiam: 620000 }); dung('… giảm lại được từ đầu, tới hết tiền hàng', l.ma === 200 && l.gg.tongGiam === 682000 && ban(ch).status === 'completed', l.d)
        const het = await giam(ch, [['d1', 1]]); dung('đã giảm hết ⇒ bớt thêm 1đ cũng từ chối', het.ma === 400 && /chỉ còn 0đ/.test(het.d.error), het.d)
    }
    // ═══ 2. Gõ sai ═══
    {
        const ch = moCuaHang(mon2()), truoc = chup(ch)
        const sai: Array<[string, any, O, RegExp]> = [
            ['không lý do', [['d1', 1000]], { lyDo: '  ' }, /lý do/], ['chưa ghi tiền', [['d1', 0]], {}, /Chưa ghi số tiền/], ['không gửi gì', null, {}, /Chưa ghi số tiền/],
            ['tiền âm', [['d1', -5]], {}, /không âm/], ['tiền không phải số', [['d1', 'abc']], {}, /không âm/], ['quá tiền của dòng', [['d2', 120001]], {}, /"Hàng B" chỉ còn 120\.000đ/],
            ['hai lần một dòng cộng lại quá', [['d2', 70000], ['d2', 60000]], {}, /chỉ còn 120\.000đ/], ['dòng lạ', [['d9', 1000]], {}, /không có dòng hàng/], ['giảm chung quá cả phiếu', null, { tongGiam: 620001 }, /chỉ còn 620\.000đ/],
        ]
        for (const [ten, d, them, cau] of sai) { const r = await giam(ch, d, them); dung(`${ten} ⇒ 400, nói rõ`, r.ma === 400 && cau.test(r.d.error), r.d) }
        giong('… chưa đổi gì', ch, truoc)
        for (const [st, cau] of [['voided', /đã huỷ/], ['returned', /đã trả hết/], ['pending', /chưa bán xong/]] as const) { ban(ch).status = st; const r = await giam(ch, [['d1', 1000]]); dung(`phiếu '${st}' ⇒ từ chối`, r.ma >= 400 && r.ma < 500 && cau.test(r.d.error), r.d) }
        const la = await goi(ch, transactionsRouter, 'put', '/:id/giam-gia', { id: 'khong-co', body: {} }); dung('không thấy phiếu ⇒ 404', la.ma === 404, la)
        const dbo = moCuaHang(mon2(), { receiptNumber: 'ONLINE-SPE-GIA' }), b = await giam(dbo, [['d1', 1000]]); dung('phiếu đơn sàn ⇒ 409, không ghi', b.ma === 409 && b.d.code === 'PHIEU_DONG_BO' && !dbo.bang('returnOrder').length, b.d)
        const pd = await xemPhieu(dbo), da = moCuaHang(mon2(), { status: 'voided' }), ph = await xemPhieu(da)
        dung('… giao diện không mời bấm; phiếu đã huỷ cũng vậy', pd.viecDuocLam.giam_gia === false && /đơn Shopee/.test(pd.lyDoKhongLam?.giam_gia || '') && ph.viecDuocLam.giam_gia === false, [pd.viecDuocLam, pd.lyDoKhongLam, ph.viecDuocLam])
    }
    // ═══ 3. Giảm chung một số tiền ═══
    {
        const ch = moCuaHang([mon('a', 'p1', 1, 100000), mon('b', 'p2', 1, 100000), mon('c', 'noi', 1, 100000)]), x = await giam(ch, null, { tongGiam: 100000, xemTruoc: true })
        dung('100.000 chia ba dòng bằng nhau ⇒ cộng lại đúng 100.000', x.d.data.dong.map((d: any) => d.tien).join() === '33333,33334,33333' && x.d.data.tienGiam === 100000, x.d.data.dong)
        const c2 = moCuaHang(mon2(), { discount: 62000, discountType: 'fixed', total: 558000, amountReceived: 558000 }), y = await giam(c2, null, { tongGiam: 558000 })
        dung('phiếu giảm giá sẵn 10% ⇒ chỉ còn 450.000 + 108.000 để giảm', y.ma === 200 && c2.bang('returnItem').map(i => i.unitPrice).join() === '450000,108000', [y.d, c2.bang('returnItem')])
        const y2 = await giam(moCuaHang(mon2(), { discount: 62000, discountType: 'fixed', total: 558000, amountReceived: 558000 }), null, { tongGiam: 558001 }); dung('… quá 1đ cũng từ chối', y2.ma === 400 && /chỉ còn 558\.000đ/.test(y2.d.error), y2.d)
        const c3 = moCuaHang([mon('a', 'p1', 1, 100000), mon('b', 'p2', 1, 100000)]); await tra(c3, [['a', 1]]); const z = await giam(c3, null, { tongGiam: 40000 })
        dung('dòng đã trả hết không nhận phần giảm nào', z.ma === 200 && c3.bang('returnItem').filter(i => i.quantity === 0).map(i => `${i.dongId}=${i.unitPrice}`).join() === 'b=40000', c3.bang('returnItem'))
        const w = await giam(c3, [['a', 1000]]); dung('… chỉ đích danh dòng đã trả hết ⇒ nói khách đã trả', w.ma === 400 && /khách đã trả hết/.test(w.d.error), w.d)
    }
    // ═══ 4. Phiếu còn nợ ═══
    {
        let ch = no(), truoc = chup(ch), r = await giam(ch, [['d1', 200000]])
        dung('còn nợ 700.000, bớt 200.000 ⇒ trừ nợ, không chi tiền', r.gg.truNo === 200000 && r.gg.tienChi === 0 && ch.bang('returnOrder')[0]!.refundMethod === 'debt' && ch.bang('returnOrder')[0]!.refundedAt === null && ch.bang('customer')[0]!.debt === 500000 && ban(ch).status === 'partial', r.d)
        dung('… sổ: Nợ 5213 / Có 131', but(ch, 'RET-') === '5213/131 200000' && !but(ch, 'RETCHI-'), ch.bang('journalEntry'))
        dung('… sổ nợ của khách ghi đúng câu lịch sử nợ nhận ra', ch.bang('debtEntry').map(e => `${e.type}|${e.amount}|${e.description}|${e.balance}`).join() === `return|200000|Giảm giá HĐ HD-000123 (${r.gg.code})|500000`, ch.bang('debtEntry'))
        const thu = await goi(ch, transactionsRouter, 'put', '/:id/pay-debt', { id: 't1', body: { amount: 500000 } }); dung('… khách trả nốt đúng 500.000 là hết nợ', thu.ma === 200 && ban(ch).status === 'completed' && ch.bang('customer')[0]!.debt === 0, thu.d)
        const nua = await goi(ch, transactionsRouter, 'put', '/:id/pay-debt', { id: 't1', body: { amount: 1000 } }); dung('… thu thêm ⇒ từ chối', nua.ma === 400, nua.d)

        ch = no(); truoc = chup(ch); r = await giam(ch, [['d1', 800000]], { hoanTien: 'chuyen_khoan' })
        dung('bớt 800.000 ⇒ trừ hết 700.000 nợ, chuyển khoản lại 100.000, phiếu hết nợ', r.gg.truNo === 700000 && r.gg.tienChi === 100000 && ch.bang('returnOrder')[0]!.refundMethod === 'mixed_bank' && ban(ch).status === 'completed' && so(ch, '112') === -100000 && so(ch, '111') === 0, [r.d, ch.bang('journalEntry')])
        const hetNo = await goi(ch, transactionsRouter, 'put', '/:id/pay-debt', { id: 't1', body: { amount: 1000 } }); dung('… bấm Thu nợ ⇒ từ chối', hetNo.ma === 400, hetNo.d)
        await huy(ch, r.gg.id); giong('huỷ ⇒ khách nợ lại đủ, tiền chi về quỹ', ch, truoc)
        dung('… dòng cộng nợ lại ghi «Huỷ phiếu giảm giá»', ch.bang('debtEntry').at(-1)!.description === `Huỷ phiếu giảm giá ${r.gg.code} - HĐ HD-000123` && ch.bang('debtEntry').at(-1)!.type === 'debt', ch.bang('debtEntry'))

        ch = no(); await giam(ch, [['d1', 200000]]); const l2 = await giam(ch, [['d1', 600000]]); dung('giảm lần hai trên phiếu nợ ⇒ chỉ trừ phần nợ còn lại 500.000, chi 100.000', l2.gg.truNo === 500000 && l2.gg.tienChi === 100000 && l2.gg.conNoTruoc === 500000 && ch.bang('customer')[0]!.debt === 0, l2.d)
        ch = no(); ch.bang('payment')[0]!.amount = 300000; ch.bang('payment').push({ id: 'tt2', transactionId: 't1', type: 'credit', amount: 700000 })
        const lichSu = async () => (await buildDebtHistory(ch.prisma, 'k1')).history.map((d: any) => `${d.label}|${d.type}|${d.amount}|${d.balance}`).join(' · '), dau = await lichSu()
        r = await giam(ch, [['d1', 200000]]); const sau = await lichSu(); await huy(ch, r.gg.id); const cuoi = await lichSu()
        dung('lịch sử nợ: có dòng «Giảm giá hàng bán» −200.000 đúng một lần, dư cuối 500.000', (sau.match(/-200000/g) || []).length === 1 && /Giảm giá hàng bán\|\w+\|-200000/.test(sau) && !/Trả hàng/.test(sau) && /\|500000/.test(sau), [dau, sau])
        dung('… huỷ xong y như chưa từng giảm', cuoi === dau, [dau, cuoi])
        ch = no({ amountReceived: 1000000, status: 'completed' }); ch.bang('payment')[0]!.type = 'credit'; r = await giam(ch, [['d1', 150000]]); const h2 = await lichSu()
        dung('lịch sử nợ: phiếu đã thu đủ mà giảm giá ⇒ thêm dòng «Hoàn tiền giảm giá», dư không đổi', /Hoàn tiền giảm giá\|\w+\|150000/.test(h2) && !/Hoàn tiền trả hàng/.test(h2), h2)
    }
    // ═══ 5. Khách trả hàng sau khi đã được giảm ═══
    {
        let ch = muoi(), truoc = chup(ch); const g = await giam(ch, [['d1', 100000]]), xt = await tra(ch, [['d1', 4]], { xemTruoc: true })
        dung('giảm 100.000 cho 10 món, trả 4 ⇒ hoàn 360.000 (giá đã giảm)', xt.d.data.tongHoan === 360000 || xt.d.data.returnTotal === 360000 || xt.d.data.dong?.[0]?.tienTra === 360000, xt.d.data)
        dung('… xem trước nói phiếu giảm giá nào, không gọi nó là phiếu trả', xt.d.data.giamGiaTruoc?.join() === g.gg.code && xt.d.data.daTraTruoc?.length === 0 && xt.d.data.dong[0].daGiam === 100000 && xt.d.data.dong[0].donGiaThuc === 90000, xt.d.data)
        const a = await tra(ch, [['d1', 4]]), b = await tra(ch, [['d1', 6]])
        dung('… trả 4 rồi 6 ⇒ 360.000 + 540.000, cộng 100.000 đã giảm đúng bằng tiền bán', a.ro.totalRefund === 360000 && b.ro.totalRefund === 540000 && ban(ch).status === 'returned', [a.ro?.totalRefund, b.ro?.totalRefund, b.d])
        const xg = await huy(ch, g.gg.id); dung('huỷ phiếu giảm giá khi đã có lần trả sau nó ⇒ 409, chỉ phiếu phải huỷ trước', xg.ma === 409 && xg.d.code === 'PHIEU_SAU' && xg.d.error.includes(b.ro.code), xg.d)
        await huy(ch, b.ro.id); await huy(ch, a.ro.id); const x2 = await huy(ch, g.gg.id); dung('… huỷ các lần trả trước thì huỷ được', x2.ma === 200, x2.d); giong('… về như chưa bán gì thêm', ch, truoc)

        ch = muoi(); const r1 = await tra(ch, [['d1', 4]]), g2 = await giam(ch, [['d1', 60000]]), r2 = await tra(ch, [['d1', 3]]), r3 = await tra(ch, [['d1', 3]])
        dung('trả 4, giảm 60.000 cho 6 món còn giữ, trả 3 rồi 3 ⇒ 400 + 270 + 270 nghìn', [r1, r2, r3].map(r => r.ro.totalRefund).join() === '400000,270000,270000', [r1, r2, r3].map(r => r.d?.error ?? r.ro?.totalRefund))
        const x1 = await huy(ch, r1.ro.id); dung('huỷ lần trả đầu khi đã giảm giá rồi trả tiếp ⇒ 409 nêu lần trả sau cùng', x1.ma === 409 && x1.d.code === 'PHIEU_SAU' && x1.d.error.includes(r3.ro.code), x1.d)
        await huy(ch, r3.ro.id); await huy(ch, r2.ro.id); const x3 = await huy(ch, r1.ro.id); dung('… chỉ còn phiếu giảm giá thì huỷ lần trả đầu được', x3.ma === 200, x3.d)
        const con = await tra(ch, [['d1', 10]], { xemTruoc: true }); dung('… khách giữ lại 10 món, trả hết thì hoàn 940.000', con.d.data.dong[0].tienTra === 940000, con.d.data); void g2

        ch = moCuaHang([mon('d1', 'p1', 3, 33333)], { tax: 8000 }); await giam(ch, [['d1', 10000]]); const le = [await tra(ch, [['d1', 1]]), await tra(ch, [['d1', 1]]), await tra(ch, [['d1', 1]])]
        dung('chia lẻ, có VAT: mọi lần cộng lại đúng tiền đã thu', le.reduce((s, r) => s + r.ro.totalRefund, 0) + ch.bang('returnOrder')[0]!.totalRefund === 107999 && ban(ch).status === 'returned', ch.bang('returnOrder').map(r => r.totalRefund))
        ch = muoi(); await giam(ch, [['d1', 1000000]]); const kh = await tra(ch, null); dung('đã giảm hết tiền rồi khách trả hàng ⇒ hoàn 0đ, hàng vẫn về kho', kh.ma === 200 && kh.ro.totalRefund === 0 && ch.ton('p1') === 60, kh.d)

        ch = moCuaHang(mon2()); const gA = await giam(ch, [['d1', 50000]]), tB = await tra(ch, [['d2', 1]]); dung('giảm dòng A, trả dòng B ⇒ B hoàn đủ giá', tB.ro.totalRefund === 60000, tB.ro)
        const hA = await huy(ch, gA.gg.id); dung('… huỷ phiếu giảm giá được ngay (lần trả sau không đụng dòng A)', hA.ma === 200, hA.d)
        ch = muoi(); const g3 = await giam(ch, [['d1', 100000]]); await giam(ch, [['d1', 90000]]); const h3 = await huy(ch, g3.gg.id), t3 = await tra(ch, null); dung('hai lần giảm, huỷ lần đầu ⇒ được; trả hết hoàn 910.000', h3.ma === 200 && t3.ro.totalRefund === 910000, [h3.d, t3.ro])
        const p = { subtotal: 1000000, giamGiaPhieu: 0 }, d = [{ id: 'd1', productId: 'p1', quantity: 10, lineTotal: 1000000 }]
        const s = dongSauGiam(d, [{ productId: 'p1', quantity: 10, unitPrice: 100000 }, { dongId: 'd1', productId: 'p1', quantity: 0, unitPrice: 5000 }], p).get('d1')!
        dung('giảm giá trên dòng đã trả hết (dữ liệu lạ) ⇒ không để lại số âm hay số treo', s.con === 0 && s.giam === 0 && phanGiamKhiTra(s, 1) === 0 && phanGiamKhiTra(undefined, 1) === 0, s)
    }
    // ═══ 6. Phiếu bán đã giảm giá thì không huỷ / sửa / chuyển được ═══
    {
        const ch = moCuaHang(mon2()), g = (await giam(ch, [['d1', 1000]])).gg.code
        const v = await goi(ch, transactionsRouter, 'put', '/:id/void', { id: 't1', body: { reason: 'x' } }); dung('huỷ phiếu bán ⇒ 400, nói phiếu giảm giá và chỗ huỷ nó', v.ma === 400 && v.d.error.includes(g) && /huỷ phiếu giảm giá/.test(v.d.error) && !/trả hàng \(/.test(v.d.error), v.d)
        const p = await xemPhieu(ch); dung('nút trên phiếu vẫn cho giảm tiếp, trả hàng', p.viecDuocLam.giam_gia && p.viecDuocLam.tra_hang, p.viecDuocLam)
        const t = await tra(ch, [['d2', 1]]); const v2 = await goi(ch, transactionsRouter, 'put', '/:id/void', { id: 't1', body: { reason: 'x' } }); dung('có cả hai loại ⇒ nói phiếu trả hàng', v2.ma === 400 && v2.d.error.includes(t.ro.code) && /đã có trả hàng/.test(v2.d.error), v2.d)
    }
    // ═══ 7. Bấm cùng lúc ═══
    {
        const ch = moCuaHang(mon2()), truoc = chup(ch); ch.chen('transaction.updateMany', () => { ban(ch).amountReceived = 1 }); const r = await giam(ch, [['d1', 1000]])
        dung('phiếu vừa đổi ở máy khác ⇒ 409', r.ma === 409 && !ch.bang('returnOrder').length, r.d); ban(ch).amountReceived = 620000; giong('… chưa đổi gì', ch, truoc)
        ch.chen('journalEntry.create', () => { throw Object.assign(new Error('chặn thử'), { code: 'P2034' }) }); const s = await giam(ch, [['d1', 1000]], { daThay: [] }); dung('sổ hỏng ⇒ phiếu vẫn lưu (Đối chiếu sổ sách ghi bù được)', s.ma === 200 && ch.bang('returnOrder').length === 1, s.d)
        const l = await giam(ch, [['d1', 1000]], { daThay: [] }); dung('mạng chập chờn, bấm lại cùng một lần giảm ⇒ 409 nói phiếu vừa lập, không ra phiếu thứ hai', l.ma === 409 && l.d.code === 'PHIEU_VUA_DOI' && l.d.error.includes(`${s.gg.code} (1.000đ)`) && ch.bang('returnOrder').length === 1, l.d)
        const m = await giam(ch, [['d1', 1000]], { daThay: [s.gg.code] }); dung('… đã thấy phiếu trước mà vẫn giảm thêm ⇒ lưu', m.ma === 200 && ch.bang('returnOrder').length === 2, m.d)
        const c2 = moCuaHang(mon2()), t1 = await tra(c2, [['d1', 1]], { daThay: [] }), t2 = await tra(c2, [['d1', 1]], { daThay: [] })
        dung('trả hàng bấm lại cũng vậy ⇒ 409, kho không cộng hai lần', t1.ma === 200 && t2.ma === 409 && t2.d.code === 'PHIEU_VUA_DOI' && t2.d.error.includes(t1.ro.code) && c2.bang('returnOrder').length === 1, t2.d)
        const t3 = await tra(c2, [['d1', 1]], { daThay: [t1.ro.code] }), t4 = await tra(c2, [['d1', 1]])
        dung('… trả tiếp phần khác, và máy cũ không khai, vẫn được', t3.ma === 200 && t4.ma === 200 && c2.bang('returnOrder').length === 3, [t3.d, t4.d])
    }
    // ═══ 8. Bán trên xe ═══
    {
        const ch = moCuaHang([mon('d1', 'p1', 5, 100000)], { channel: 'van' }, {
            salesTrip: [{ id: 'c1', code: 'CX-1', warehouseId: 'khoXe', status: 'active', totalSold: 5, totalRevenue: 500000 }], salesTripItem: [{ id: 'ci', tripId: 'c1', productId: 'p1', soldQty: 5 }],
            salesTripLog: [{ id: 'l1', tripId: 'c1', action: 'sale', metadata: '{"transactionId":"t1"}' }], warehouseStock: [{ id: 'a', warehouseId: 'khoXe', productId: 'p1', quantity: 15 }],
        }), truoc = chup(ch), xe = { 'x-sales-trip-id': 'c1' }, nop = async () => (await goi(ch, salesTripsRouter, 'get', '/:id/summary', { id: 'c1' })).d?.data?.totals?.expectedCash
        const n0 = await nop(), r = await giam(ch, [['d1', 40000]], {}, xe), n1 = await nop()
        dung('giảm trên xe ⇒ chuyến bớt 40.000 doanh thu, số món bán giữ nguyên', r.ma === 200 && r.gg.trenXe === 'CX-1' && ch.bang('salesTrip')[0]!.totalRevenue === 460000 && ch.bang('salesTrip')[0]!.totalSold === 5 && ch.bang('salesTripItem')[0]!.soldQty === 5, ch.bang('salesTrip'))
        dung('… tài xế nộp ít đi đúng 40.000', n0 - n1 === 40000, [n0, n1])
        const h = await huy(ch, r.gg.id); dung('huỷ ⇒ 200, chuyến và tiền phải nộp như cũ', h.ma === 200 && (await nop()) === n0, [h.d, await nop()]); giong('… mọi con số về như cũ', ch, truoc)
        dung('… nhật ký chuyến ghi huỷ phiếu giảm giá', /^Huỷ phiếu giảm giá GG-/.test(ch.bang('salesTripLog').at(-1)!.notes) && !/sp rời xe/.test(ch.bang('salesTripLog').at(-1)!.notes), ch.bang('salesTripLog').at(-1))
    }
    // ═══ 9. Đã có hoá đơn điều chỉnh ═══
    {
        const hd = { id: 'h1', transactionId: 't1', invoiceType: 'SALE', status: 'SENT', invoiceNumber: '100', invoiceDate: '2026-12-01', totalAmount: 1 }
        const ch = moCuaHang(mon2(), {}, { eInvoice: [hd] }), r = await giam(ch, [['d1', 1000]]); ch.daDieuChinh.add(r.gg.code)
        ch.bang('eInvoice').push({ ...hd, id: 'h2', invoiceType: 'ADJUSTMENT', invoiceNumber: '101', invoiceDate: '2026-12-30', adjustReturnCode: r.gg.code, createdAt: new Date() })
        const h = await huy(ch, r.gg.id); dung('phiếu giảm giá đã có hoá đơn điều chỉnh ⇒ 409, hướng dẫn lập điều chỉnh tăng', h.ma === 409 && h.d.code === 'CO_HOA_DON' && /điều chỉnh tăng/.test(h.d.error) && !/lấy lại hàng/.test(h.d.error), h.d)
    }
    // ═══ 10. Trang Trả hàng, danh sách giao dịch ═══
    {
        const ch = moCuaHang(mon2()); await giam(ch, [['d1', 30000]]); await tra(ch, [['d2', 1]])
        const ds = async (query: O = {}) => (await goi(ch, returnsRouter, 'get', '/', { query })).d.data as any[], tk = async (query: O = {}) => (await goi(ch, returnsRouter, 'get', '/stats', { query })).d.data
        const moi = await ds(), gg = moi.find(r => laPhieuGiamGia(r.code))!
        dung('danh sách có cả hai, phiếu GG- mang loại và nhãn riêng', moi.length === 2 && gg.loai === 'giam_gia' && gg.nhanNguon === 'Giảm giá sau bán' && gg.nguon === 'quay' && gg.viec.huy_phieu === true && /phiếu giảm giá/i.test(gg.lyDoKhoa) && moi.some(r => r.loai === 'tra_hang'), moi)
        dung('lọc nguồn: «quay» chỉ hàng trả, «giam_gia» chỉ giảm giá, gộp hai thì đủ', (await ds({ nguon: 'quay' })).length === 1 && (await ds({ nguon: 'quay' }))[0].loai === 'tra_hang' && (await ds({ nguon: 'giam_gia' })).map(r => r.loai).join() === 'giam_gia' && (await ds({ nguon: 'quay,giam_gia' })).length === 2)
        const s = await tk(), n = (k: string) => s.theoNguon.find((x: any) => x.nguon === k)
        dung('thẻ số chỉ đếm hàng trả; giảm giá đứng riêng', s.total === 1 && s.totalRefund === 60000 && n('quay').soPhieu === 1 && n('giam_gia').soPhieu === 1 && n('giam_gia').tien === 30000 && n('giam_gia').nhan === 'Giảm giá sau bán', s)
        const sg = await tk({ nguon: 'giam_gia' }); dung('… đang lọc đúng nhóm giảm giá thì thẻ số nói về nhóm đó', sg.total === 1 && sg.totalRefund === 30000 && sg.tienChiRa === 30000, sg)
        const pt = (await goi(ch, returnsRouter, 'get', '/analytics')).d.data; dung('phân tích trả hàng không đếm giảm giá', pt.totalReturns === 1 && pt.totalRefundAmount === 60000 && pt.topProducts.map((x: any) => x.name).join() === 'Hàng B', pt)
        const la = await goi(ch, returnsRouter, 'post', '/', { body: { code: 'GG-9999', originalInvoice: 'TRẢ NHANH', customerName: 'Anh Ba', reason: 'x', items: [{ productName: 'M', quantity: 1, unitPrice: 1 }] } })
        dung('phiếu trả nhập tay không được tự đặt mã GG-', la.ma === 400 && /GG-/.test(la.d.error), la.d)
        const nguon: NguonPhieuTra[] = ['quay', 'nhap_tay', 'kiotviet', 'san'], mau = [{ ...cuaPhieu(ch, gg.id) }, { ...cuaPhieu(ch, gg.id), status: 'cancelled' }, { ...cuaPhieu(ch, moi.find(r => r.loai === 'tra_hang')!.id) }]
        dung('bộ lọc CSDL: mỗi phiếu khớp đúng một nhóm', mau.every(r => MOI_NHOM_TRA.filter(k => khopWhere(r, dieuKienNguonTra(k))).join() === nhomPhieuTra(r.code, 'quay')) && MOI_NHOM_TRA.length === nguon.length + 1, mau.map(r => MOI_NHOM_TRA.filter(k => khopWhere(r, dieuKienNguonTra(k)))))
        const gd = (await goi(ch, transactionsRouter, 'get', '/')).d.data?.items?.[0]
        dung('danh sách giao dịch: «đã trả» và «đã giảm» là hai số', gd?.daTraHang?.tien === 60000 && gd.daTraHang.soPhieu === 1 && gd.daGiamGia?.tien === 30000 && gd.daGiamGia.ma.join() === gg.code, gd)
        const c2 = moCuaHang(mon2()); await giam(c2, [['d1', 30000]]); const g2 = (await goi(c2, transactionsRouter, 'get', '/')).d.data?.items?.[0]; dung('… chỉ giảm giá thì không mang nhãn «đã trả hàng»', g2?.daTraHang === null && g2.daGiamGia?.tien === 30000, g2)
    }
    // ═══ 11. Báo cáo, dòng tiền ═══
    {
        const ch = moCuaHang(mon2(), { tax: 62000 }); await giam(ch, [['d1', 50000], ['d2', 10000]]); const ky = await hangTraTrongKy(ch.prisma, ...vuaRoi())
        dung('hàng trả trong kỳ: có tiền 66.000 (VAT 6.000), không có số lượng và giá vốn', ky.phieu.length === 1 && ky.phieu[0]!.tien === 66000 && ky.phieu[0]!.vat === 6000 && ky.mon.every(m => !m.soLuong && !m.nhapLai && !m.giaVon), ky)
        const cua = (ma: string) => ky.mon.filter(m => m.productId === ma).reduce((s, m) => s + m.tien, 0); dung('… tiền chia đúng từng mặt hàng, chưa VAT', cua('p1') === 50000 && cua('p2') === 10000, ky.mon)
        const hoan = (ma: string) => tinhDongTien({
            tu: '2026-12-01', den: '2026-12-31', hoaDon: [], phieuThuKV: [], ngayThuKV: new Map(), traNo: [], phieuThu: [], phieuChi: [], donSan: null,
            hoanKhach: [{ id: 'x', ma, luc: new Date('2026-12-10T03:00:00Z'), tien: 55000, cach: 'cash', khach: 'Chị Lan', khachId: null, soBan: 'HD-1' }],
        }).dong[0]!
        dung('dòng tiền: ghi «Hoàn tiền giảm giá sau bán», phiếu trả vẫn «Hoàn tiền trả hàng»', /^Hoàn tiền giảm giá sau bán/.test(hoan('GG-0001').moTa) && /^Giảm giá của/.test(hoan('GG-0001').ghiChu!) && /^Hoàn tiền trả hàng/.test(hoan('RT-0001').moTa), [hoan('GG-0001'), hoan('RT-0001')])
        const c2 = moCuaHang(mon2(), { customerId: 'k1' }); await giam(c2, [['d1', 50000]]); await tra(c2, [['d2', 1]]); const sd = await soDoMuaHang(c2.prisma, 'k1')
        dung('sơ đồ mua hàng: chỉ món khách trả mới là sự cố trả hàng', sd?.suCo.map(s => `${s.loai}|${s.p}|${s.sl}`).join() === 'tra|p2|1', sd?.suCo)
        await huy(c2, c2.bang('returnOrder').find(r => !laPhieuGiamGia(r.code))!.id); const sd2 = await soDoMuaHang(c2.prisma, 'k1'); dung('… phiếu trả đã huỷ thì không còn là sự cố', sd2?.suCo.length === 0, sd2?.suCo)
        const c4 = moCuaHang([mon('dC', 'noi', 2, 90000, { baseQuantity: 2 }), mon('dT', 'noi', 3, 540000, { baseQuantity: 18 })]); await giam(c4, [['dT', 40000]])
        dung('chi tiết phiếu: món giảm giá ghi đúng đơn vị của dòng đã giảm', (await xemPhieu(c4)).phieuTra[0].items[0].donVi === 'Thùng', (await xemPhieu(c4)).phieuTra[0].items)
    }
    // ═══ 12. Dòng trên hoá đơn điều chỉnh ═══
    {
        const p0 = { subtotal: 1000000, giamGiaPhieu: 0 }, sp = { name: 'Quạt Bịa', baseUnit: 'Cái', unitConversions: [] }
        const dongBan = (o: O = {}) => ({ id: 'd1', productId: 'q', productName: 'Quạt Bịa', sku: 'Q', quantity: 10, baseQuantity: 10, unitPrice: 100000, lineTotal: 1000000, product: sp, ...o })
        const hd = (o: O = {}) => ({ itemName: 'Quạt Bịa', unitName: 'Cái', quantity: 10, unitPrice: 100000, amount: 1000000, vatRate: 8, vatAmount: 80000, ...o })
        const gg = (o: O = {}) => { const ban = o.ban ?? [dongBan()]; return dongGiamGia({ phieu: p0, dongPhieu: o.dongPhieu ?? ban, ban, hoaDon: [hd()], mon: [{ dongId: 'd1', ten: 'Quạt Bịa', sku: 'Q', tien: 100000 }], thueSuat: 10, ...o }) }
        const [a] = gg(); dung('giảm giá: 1 lần × 100.000, thuế theo dòng hoá đơn, tên khác tên hàng (không trả lại tồn thuế)', gg().length === 1 && a!.itemName === 'Giảm giá hàng bán: Quạt Bịa' && a!.unitName === 'Lần' && a!.quantity === 1 && a!.unitPrice === 100000 && a!.amount === 100000 && a!.vatRate === 8 && a!.vatAmount === 8000 && a!._khopHoaDonGoc && !a!._lyDo, a)
        const [b] = gg({ phieu: { subtotal: 1000000, giamGiaPhieu: 100000 } }); dung('phiếu có giảm giá cả phiếu, hoá đơn ghi giá trước giảm ⇒ vẫn bớt đúng số tiền khách được giảm', b!.amount === 100000 && !b!._lyDo, b)
        const [c] = gg({ hoaDon: [hd({ unitPrice: 92592.59, amount: 925926, vatAmount: 74074 })] }); dung('hoá đơn gõ tay tách thuế khỏi giá ⇒ bớt theo tỷ lệ và bắt xem lại', Math.abs(c!.amount - 92593) <= 1 && /tỷ lệ/.test(c!._lyDo || ''), c)
        const [d] = gg({ hoaDon: [hd({ itemName: 'Món khác', quantity: 3, amount: 5, unitPrice: 1.67 }), hd({ itemName: 'Món nữa', quantity: 4, amount: 8, unitPrice: 2 })] }); dung('không thấy món trên hoá đơn ⇒ có lý do, giữ số tiền', d!.amount === 100000 && /Không tìm thấy món này trên hoá đơn/.test(d!._lyDo || '') && d!.vatRate === 10, d)
        const [e] = gg({ mon: [{ dongId: 'x', ten: 'Món lạ', tien: 5000 }] }); dung('không thấy dòng trên phiếu bán ⇒ có lý do', /phiếu bán/.test(e!._lyDo || '') && e!.itemName === 'Giảm giá hàng bán: Món lạ', e)
        const combo = [dongBan({ productId: 't1', productName: 'Thân', product: { name: 'Thân', baseUnit: 'Cái' }, lineTotal: 600000, unitPrice: 60000 }), dongBan({ productId: 't2', productName: 'Đế', product: { name: 'Đế', baseUnit: 'Cái' }, lineTotal: 400000, unitPrice: 40000 })]
        const f = gg({ ban: combo, dongPhieu: [dongBan()], hoaDon: [hd({ itemName: 'Thân', unitPrice: 60000, amount: 600000 }), hd({ itemName: 'Đế', unitPrice: 40000, amount: 400000 })] })
        dung('combo ⇒ chia xuống từng thành phần, cộng lại đủ', f.map(x => `${x.itemName}=${x.amount}`).join() === 'Giảm giá hàng bán: Thân=60000,Giảm giá hàng bán: Đế=40000' && f.every(x => !x._lyDo), f)
        const hai = [dongBan({ quantity: 6, baseQuantity: 6, lineTotal: 600000 }), dongBan({ id: 'd2', quantity: 4, baseQuantity: 4, lineTotal: 400000 })], tron = [hd({ quantity: 7, amount: 700000 }), hd({ quantity: 3, unitPrice: 100000, amount: 300000 })]
        const [g] = gg({ ban: hai, hoaDon: tron }); dung('hoá đơn chia dòng khác phiếu bán, cùng tên cùng thuế, cộng lại đủ tiền ⇒ không cần hỏi', g!.amount === 100000 && !g!._lyDo && g!.itemName === 'Giảm giá hàng bán: Quạt Bịa', g)
        const [g2] = gg({ ban: hai, hoaDon: [tron[0], { ...tron[1], amount: 250000, unitPrice: 83333 }] }); dung('… cộng lại không đủ tiền ⇒ bắt xem lại', !!g2!._lyDo, g2)
        dung('món giảm 0đ không thành dòng nào', gg({ mon: [{ dongId: 'd1', ten: 'x', tien: 0 }, { dongId: 'la', ten: 'x', tien: 0 }] }).length === 0)

        const traHd = (sl: number, gia: number, daGiam: number, o: O = {}) => dongDieuChinh({ phieu: p0, dongPhieu: [dongBan()], ban: [dongBan()], hoaDon: [hd()], thueSuat: 10, mon: [{ dongId: 'd1', productId: 'q', ten: 'Quạt Bịa', sku: 'Q', quantity: sl, unitPrice: gia, daGiam }], ...o })
        const [t1] = traHd(4, 90000, 40000), [t2] = traHd(6, 90000, 60000)
        dung('trả hàng đã giảm giá: ghi đủ số lượng, theo giá sau giảm', t1!.quantity === 4 && t1!.unitPrice === 90000 && t1!.amount === 360000 && t1!.itemName === 'Quạt Bịa' && !t1!._lyDo, t1)
        dung('… tờ giảm giá + các tờ trả hàng cộng lại đúng bằng hoá đơn gốc', a!.amount + t1!.amount + t2!.amount === 1000000 && a!.vatAmount + t1!.vatAmount + t2!.vatAmount === 80000, [a, t1, t2])
        const [t3] = traHd(7, 98571, 10000); dung('… chia lẻ: số lượng × đơn giá vẫn ra đúng tiền', t3!.amount === 690000 && Math.round(t3!.quantity * t3!.unitPrice) === 690000 && !t3!._lyDo, t3)
        const [t4] = traHd(10, 20000, 800000); dung('… giảm tới 80% cũng không bị ngờ là ghi sai đơn vị', t4!.amount === 200000 && !t4!._lyDo, t4)
        const [t5] = traHd(2, 100000, 0); dung('… không có giảm giá thì như cũ', t5!.amount === 200000 && t5!.unitPrice === 100000 && !t5!._lyDo, t5)
        const [t6] = traHd(4, 90000, 40000, { hoaDon: [hd({ unitPrice: 92592.59, amount: 925926 })] }); dung('… hoá đơn tách thuế khỏi giá ⇒ bắt xem lại', /tỷ lệ/.test(t6!._lyDo || ''), t6)
        const thung = [dongBan({ id: 'T', quantity: 1, baseQuantity: 6, lineTotal: 540000 }), dongBan({ id: 'C', quantity: 1, baseQuantity: 1, lineTotal: 540000 })], hd2 = [hd({ quantity: 6, unitPrice: 90000, amount: 540000 }), hd({ quantity: 1, unitPrice: 540000, amount: 540000 })]
        const cung = (dongId: string | null) => dongDieuChinh({ phieu: { subtotal: 1080000, giamGiaPhieu: 0 }, dongPhieu: thung, ban: thung, hoaDon: hd2, thueSuat: 8, mon: [{ dongId, productId: 'q', ten: 'Quạt Bịa', quantity: 1, unitPrice: 540000 }] })[0]!
        dung('hai dòng cùng mã cùng giá khác đơn vị: phiếu trả ghi rõ dòng ⇒ biết chắc; không ghi ⇒ hỏi', cung('T').quantity === 6 && !cung('T')._lyDo && cung('C').quantity === 1 && !cung('C')._lyDo && !!cung(null)._lyDo, [cung('T'), cung('C'), cung(null)])
    }
    // ═══ 13. Quyền ═══
    const khoa = (transactionsRouter as any).stack.find((l: any) => l.route?.path === '/:id/giam-gia').route.stack.length
    dung('PUT /transactions/:id/giam-gia có đăng nhập + khoá quyền trước khi xử lý', khoa === 3, khoa)

    console.log(`\n${tong - loi}/${tong} ca đạt${loi ? ` — ${loi} HỎNG` : ''}`)
    process.exit(loi ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
