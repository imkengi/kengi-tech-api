/**
 * Bộ soát HUỶ PHIẾU KHÁCH TRẢ + HÀNG HƯ LÚC NHẬN TRẢ — npx tsx scripts/check-huy-phieu-tra.ts (31/12/2026)
 *
 * Huỷ phiếu trả là đảo ĐÚNG những gì lần trả đã làm: tồn, kho hư hỏng, nợ và doanh số khách, trạng thái phiếu bán, sổ, chuyến xe. Thiếu một thứ là lệch mà không
 * ai thấy, nên mỗi ca chụp mọi con số trước khi trả rồi so lại sau khi huỷ. Chạy các tuyến thật của routes/transactions + routes/returns trên CSDL giả có trạng thái.
 */
import transactionsRouter from '../src/routes/transactions'
import returnsRouter from '../src/routes/returns'
import salesTripsRouter from '../src/routes/salesTrips'
import { buildDebtHistory } from '../src/routes/customers'
import { hangTraTrongKy } from '../src/lib/hangTraTrongKy'
import { nguonPhieuTra, viecPhieuTra } from '../src/lib/traHangPhieu'
import { csdlGia } from './gia-csdl'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet)?.slice(0, 900) : ''}`)
}

// ─── Cửa hàng bịa ────────────────────────────────────────────────────────────
type O = Record<string, any>
const HANG: O[] = [
    { id: 'p1', name: 'Hàng A', sku: 'A', stock: 50, costPrice: 40000, productType: 'product' },
    { id: 'p2', name: 'Hàng B', sku: 'B', stock: 50, costPrice: 25000, productType: 'product' },
    { id: 'noi', name: 'Nồi', sku: 'NOI', stock: 50, costPrice: 70000, productType: 'product', baseUnit: 'Cái' },
    { id: 'dv', name: 'Công lắp', sku: 'DV', stock: 0, costPrice: 0, productType: 'service' },
]
const mon = (id: string, productId: string, quantity: number, unitPrice: number, them: O = {}) => {
    const sp = HANG.find(h => h.id === productId)!
    return { id, productId, productName: sp.name, sku: sp.sku, quantity, baseQuantity: quantity, unitPrice, discount: 0, lineTotal: quantity * unitPrice, ...them }
}
function moCuaHang(items: O[], ban: O = {}, them: Record<string, O[]> = {}) {
    const subtotal = items.reduce((s, i) => s + i.lineTotal, 0), total = subtotal + (ban.tax || 0), luc = new Date(Date.now() - 86400_000)
    /** Phiếu trả đã có tờ hoá đơn điều chỉnh gửi cơ quan thuế */
    const daDieuChinh = new Set<string>()
    const db = csdlGia({
        branch: [{ id: 'cn1', name: 'Chính', isMainBranch: true }],
        warehouse: [
            { id: 'w1', type: 'main', isDefault: true, branchId: 'cn1', isActive: true }, { id: 'hu', type: 'damaged', branchId: 'cn1', isActive: true },
            { id: 'khoXe', type: 'mobile', branchId: 'cn1', isActive: true },
        ],
        product: HANG, unitConversion: [{ id: 'qd', productId: 'noi', fromUnit: 'Cái', toUnit: 'Thùng', conversionRate: 6 }],
        warehouseStock: HANG.map(h => ({ id: `ws-${h.id}`, warehouseId: 'w1', productId: h.id, quantity: h.stock })),
        customer: [{ id: 'k1', name: 'Chị Lan', phone: '0900000001', debt: ban.status === 'partial' ? total - (ban.amountReceived || 0) : 0, totalPurchases: total, totalOrders: 3 }],
        user: [{ id: 'u1', name: 'Chủ Thử' }],
        transaction: [{
            id: 't1', receiptNumber: 'HD-000123', status: 'completed', branchId: 'cn1', customerId: null, customerName: 'Khách lẻ', subtotal, total, discount: 0, discountType: 'fixed', tax: 0,
            amountReceived: total, createdAt: luc, transactionDate: luc, returnedAt: null, returnReason: null, createdByName: 'Chủ Thử', channel: 'direct', notes: null, vatStatus: 'none', ...ban,
        }],
        transactionItem: items.map(i => ({ transactionId: 't1', ...i })), payment: [{ id: 'tt1', transactionId: 't1', type: 'cash', amount: total }],
        ...them,
    }, {
        sql: (cau, ts) => {
            if (cau.includes(`to_regclass('"EInvoice"')`)) return [{ co: db.bang('eInvoice').length > 0 }]
            if (cau.includes('ro.code = ANY($1::text[])')) return db.bang('returnOrder').filter(r => ts[0].includes(r.code) && r.status !== 'cancelled' && !daDieuChinh.has(r.code)).map(r => ({
                ...db.bang('eInvoice')[0], nguonDong: 'tra', receiptNumber: r.originalInvoice, txTotal: total, returnId: r.id, returnCode: r.code, returnStatus: r.status, refundAmount: r.totalRefund,
                returnTotal: r.totalRefund, returnedAt: r.createdAt,
            }))
            return undefined
        },
    })
    return { ...db, daDieuChinh, ton: (id: string) => db.bang('product').find(x => x.id === id)!.stock, hu: (id: string) => db.bang('warehouseStock').find(x => x.warehouseId === 'hu' && x.productId === id)?.quantity ?? 0 }
}
type CuaHang = ReturnType<typeof moCuaHang>

async function goi(ch: CuaHang, router: any, method: string, duong: string, o: { id?: string; body?: O; headers?: O; query?: O } = {}) {
    const buoc: Function[] = router.stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []
    if (!buoc.length) throw new Error(`không thấy tuyến ${method} ${duong}`)
    const req: any = {
        params: { id: o.id }, body: o.body ?? {}, query: o.query ?? {}, headers: o.headers ?? {}, method: method.toUpperCase(), originalUrl: '/api/thu', storePrisma: ch.prisma,
        user: { userId: 'u1', email: 'a@b.c', role: 'admin', storeSchema: 'store_thu', branchId: 'cn1', isMainBranch: true },
    }
    const res: any = { ma: 200, than: null, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }   // bỏ authMiddleware
    return { ma: res.ma as number, d: res.than as any }
}
const tra = async (ch: CuaHang, chon: Array<[string, number, O?]> | null, them: O = {}, headers: O = {}) => {
    const r = await goi(ch, transactionsRouter, 'put', '/:id/return', { id: 't1', headers, body: { reason: 'Khách đổi ý', ...(chon ? { returnItems: chon.map(([dongId, quantity, x]) => ({ dongId, quantity, ...x })) } : {}), ...them } })
    return { ...r, ro: r.d?.data?.returnOrder as any }
}
const huy = (ch: CuaHang, id: string, body: O = { lyDo: 'Chọn nhầm món' }) => goi(ch, returnsRouter, 'put', '/:id/cancel', { id, body })
const xemPhieu = async (ch: CuaHang) => (await goi(ch, transactionsRouter, 'get', '/:id', { id: 't1' })).d.data
const cuaPhieu = (ch: CuaHang, id: string) => ch.bang('returnOrder').find(r => r.id === id)!

/** Mọi con số một lần trả đụng tới */
function chup(ch: CuaHang): string {
    const so: Record<string, number> = {}
    for (const j of ch.bang('journalEntry')) { so[j.debitAccount] = (so[j.debitAccount] || 0) + j.amount; so[j.creditAccount] = (so[j.creditAccount] || 0) - j.amount }
    const t = ch.bang('transaction')[0], k = ch.bang('customer')[0], c = ch.bang('salesTrip')[0]
    return JSON.stringify({
        so: Object.entries(so).filter(([, v]) => v).sort(), ton: ch.bang('product').map(p => [p.id, p.stock]),
        kho: ch.bang('warehouseStock').filter(w => w.quantity).map(w => `${w.warehouseId}/${w.productId}=${w.quantity}`).sort(), lo: ch.bang('damagedEntry').map(l => [l.productId, l.conLai]),
        phieu: [t.status, t.returnedAt, t.returnReason, t.amountReceived], khach: [k.debt, k.totalPurchases, k.totalOrders],
        xe: c && [c.totalSold, c.totalRevenue, ch.bang('salesTripItem').map(i => i.soldQty)],
        the: ch.bang('product').map(p => ch.bang('inventoryTransaction').filter(x => x.productId === p.id && x.type !== 'dispose').reduce((s, x) => s + x.quantity, 0)),
    })
}
const giong = (ten: string, ch: CuaHang, truoc: string) => dung(ten, chup(ch) === truoc, { truoc: JSON.parse(truoc), sau: JSON.parse(chup(ch)) })
const mon2 = () => [mon('d1', 'p1', 5, 100000), mon('d2', 'p2', 2, 60000)]
const HU = (lyDoHu?: string) => ({ tinhTrang: 'hu', ...(lyDoHu ? { lyDoHu } : {}) })

async function main() {
    // ═══ 1. Tiền mặt, có VAT ═══
    {
        const ch = moCuaHang(mon2(), { tax: 62000, customerId: 'k1' }), truoc = chup(ch), x = await tra(ch, [['d1', 2]])
        dung('trả 2 món có VAT ⇒ hoàn 220.000, tồn +2, phiếu có dấu đã trả', x.ma === 200 && x.ro.totalRefund === 220000 && x.ro.coKhoHu === true && ch.ton('p1') === 52 && !!ch.bang('transaction')[0].returnedAt, x.d)
        const xem = await xemPhieu(ch); dung('chi tiết phiếu bán kèm tình trạng món trả', xem.phieuTra[0].items[0].restocked === true && 'condition' in xem.phieuTra[0].items[0] && 'returnReason' in xem.phieuTra[0].items[0], xem.phieuTra)
        cuaPhieu(ch, x.ro.id).notes = 'Khách hẹn mai lấy tiền'
        const h = await huy(ch, x.ro.id)
        dung('ghi chú cũ của phiếu trả còn nguyên trước dấu huỷ', String(h.d.data?.notes).startsWith('Khách hẹn mai lấy tiền\n[Huỷ '), h.d.data?.notes)
        dung('huỷ ⇒ 200, phiếu còn nguyên với trạng thái đã huỷ, ghi ai và vì sao', h.ma === 200 && h.d.data.status === 'cancelled' && /\[Huỷ \d\d:\d\d \d\d\/\d\d\/\d{4} — Chủ Thử: Chọn nhầm món\]$/.test(h.d.data.notes)
            && h.d.data.dauHuy?.lyDo === 'Chọn nhầm món' && h.d.data.lyDoKhoa === null && h.d.data.phieuBan?.status === 'completed', h.d)
        dung('phiếu đã huỷ vẫn là phiếu «tại quầy», hết việc để bấm', h.d.data.nguon === 'quay' && Object.values(h.d.data.viec).every(v => !v), h.d.data)
        giong('mọi con số về như trước khi trả', ch, truoc)
        dung('thẻ kho ghi thêm dòng ra, không xoá dòng cũ', ch.bang('inventoryTransaction').map(t => `${t.referenceType}${t.quantity}`).join() === 'return2,return_cancel-2' && ch.bang('inventoryTransaction')[1].referenceId === x.ro.code && ch.bang('inventoryTransaction')[1].branchId === 'cn1', ch.bang('inventoryTransaction'))
        dung('sổ: từng bút toán có dòng đảo VOID-, bút cũ không bị sửa', ['RET-', 'RETVAT-', 'RETCOGS-'].every(k => ch.bang('journalEntry').some(j => j.reference === k + x.ro.code) && ch.bang('journalEntry').some(j => j.reference === `VOID-${k}${x.ro.code}`)), ch.bang('journalEntry'))
        dung('nhật ký ghi người huỷ', ch.bang('auditLog').some(a => a.action === 'cancel_return' && a.userId === 'u1' && a.entityId === x.ro.id))
        const l = await huy(ch, x.ro.id); dung('huỷ lần hai ⇒ 409 DA_HUY', l.ma === 409 && l.d.code === 'DA_HUY', l.d); giong('… không đổi gì thêm', ch, truoc)
        const lai = await tra(ch, null); dung('hàng của phiếu đã huỷ trả lại được từ đầu', lai.ma === 200 && lai.ro.totalRefund === 682000 && lai.ro.traToanBo, lai.d)
        const p = await xemPhieu(ch); dung('chi tiết phiếu bán: phiếu trả đã huỷ không tính vào số đã trả', p.daTraHang === 682000 && p.phieuTra.length === 2, [p.daTraHang, p.phieuTra])
    }
    // ═══ 2. Ghi nợ ═══
    {
        const no = () => moCuaHang([mon('d1', 'p1', 10, 100000)], { status: 'partial', amountReceived: 300000, customerId: 'k1', customerName: 'Chị Lan' })
        let ch = no(), truoc = chup(ch), x = await tra(ch, [['d1', 4]]), h = await huy(ch, x.ro.id)
        giong('trả trừ hết vào nợ rồi huỷ ⇒ khách nợ lại đủ', ch, truoc)
        dung('sổ nợ thêm một dòng cộng lại, đúng câu mà lịch sử nợ nhận ra', ch.bang('debtEntry').length === 2 && ch.bang('debtEntry')[1].type === 'debt' && ch.bang('debtEntry')[1].amount === 400000
            && ch.bang('debtEntry')[1].description === `Huỷ phiếu trả ${x.ro.code} - HĐ HD-000123` && ch.bang('debtEntry')[1].balance === 700000, ch.bang('debtEntry'))
        ch = no(); truoc = chup(ch); x = await tra(ch, [['d1', 8]]); dung('trả 8: trừ nợ 700.000, chi 100.000, phiếu hết nợ', x.ro.truNo === 700000 && x.ro.tienChi === 100000 && ch.bang('transaction')[0].status === 'completed', x.ro)
        h = await huy(ch, x.ro.id); giong('… huỷ ⇒ phiếu ghi nợ trở lại, tiền chi về quỹ', ch, truoc)
        ch = no(); x = await tra(ch, [['d1', 4]]); await goi(ch, transactionsRouter, 'put', '/:id/pay-debt', { id: 't1', body: { amount: 300000 } })
        dung('trả bớt rồi khách trả nốt tiền ⇒ phiếu xong', ch.bang('transaction')[0].status === 'completed' && ch.bang('customer')[0].debt === 0, ch.bang('transaction')[0])
        h = await huy(ch, x.ro.id); const p = await xemPhieu(ch)
        dung('… huỷ phiếu trả ⇒ khách nợ lại đúng 400.000 tiền hàng', h.ma === 200 && p.status === 'partial' && p.conNo === 400000 && ch.bang('customer')[0].debt === 400000, [p.status, p.conNo, ch.bang('customer')[0]])
        // Lịch sử nợ: phiếu trả đã huỷ không để lại dòng nào, dòng cộng nợ lại cũng không đếm (đếm thì dư nợ các dòng trước đó sai đi đúng chừng ấy)
        ch = no(); ch.bang('payment')[0].amount = 300000; ch.bang('payment').push({ id: 'tt2', transactionId: 't1', type: 'credit', amount: 700000 })
        const lichSu = async () => (await buildDebtHistory(ch.prisma, 'k1')).history.map((d: any) => `${d.code}|${d.type}|${d.amount}|${d.balance}`).join(), nTruoc = await lichSu()
        x = await tra(ch, [['d1', 4]]); const nTra = await lichSu(); await huy(ch, x.ro.id); const nSau = await lichSu()
        dung('lịch sử nợ: trả hàng thì có dòng trả, huỷ xong y như chưa từng trả', /\|return\|-400000/.test(nTra) && nSau === nTruoc && /\|sale\|1000000\|1000000/.test(nTruoc), [nTruoc, nTra, nSau])
        // Phiếu thu đủ mà số đã thu trên phiếu thấp hơn tổng (dữ liệu cũ): huỷ phiếu trả không được biến thành phiếu nợ
        ch = moCuaHang(mon2(), { amountReceived: 0 }); x = await tra(ch, [['d1', 1]]); await huy(ch, x.ro.id); dung('phiếu đã thu đủ, số đã thu ghi thiếu ⇒ vẫn «hoàn thành»', ch.bang('transaction')[0].status === 'completed', ch.bang('transaction')[0])
    }
    // ═══ 3. Nhiều lần trả ═══
    {
        const ch = moCuaHang([mon('d1', 'p1', 6, 100000)], { customerId: 'k1' }), truoc = chup(ch)
        const a = await tra(ch, [['d1', 1]], { reason: 'Lần một' }), giua = chup(ch), b = await tra(ch, [['d1', 5]], { reason: 'Lần hai' })
        dung('trả hết ⇒ phiếu «đã trả», khách bớt một đơn', ch.bang('transaction')[0].status === 'returned' && ch.bang('customer')[0].totalOrders === 2, ch.bang('customer')[0])
        await huy(ch, b.ro.id); const s = JSON.parse(chup(ch)), g = JSON.parse(giua)
        dung('huỷ lần hai ⇒ về mốc lần một, đơn của khách đếm lại', s.phieu[0] === 'completed' && s.phieu[2] === 'Lần một' && !!s.phieu[1] && JSON.stringify([s.ton, s.khach, s.so]) === JSON.stringify([g.ton, g.khach, g.so]), [s, g])
        const c = await tra(ch, [['d1', 2]], { reason: 'Lần ba' }); await huy(ch, a.ro.id)
        dung('huỷ lần một khi còn lần ba ⇒ dấu đã trả theo lần còn lại', ch.bang('transaction')[0].returnReason === 'Lần ba' && +ch.bang('transaction')[0].returnedAt === +cuaPhieu(ch, c.ro.id).createdAt, ch.bang('transaction')[0])
        await huy(ch, c.ro.id); giong('huỷ hết ⇒ như chưa từng trả', ch, truoc)
        // Bán chịu 1.000.000, đã đưa 800.000: hai lần trả trừ hết nợ, lần ba chi tiền mặt; huỷ lần một rồi khách đưa nốt 100.000
        const n = moCuaHang([mon('d1', 'p1', 10, 100000)], { status: 'partial', amountReceived: 800000, customerId: 'k1' }), t = () => n.bang('transaction')[0]
        const n1 = await tra(n, [['d1', 1]]); await tra(n, [['d1', 1]]); const n3 = await tra(n, [['d1', 1]])
        dung('hai lần trừ nợ, lần ba chi tiền', n1.ro.truNo === 100000 && n3.ro.truNo === 0 && n3.ro.tienChi === 100000 && t().status === 'completed', [n1.ro, n3.ro])
        await huy(n, n1.ro.id); dung('huỷ lần một ⇒ phiếu còn nợ 100.000', t().status === 'partial' && (await xemPhieu(n)).conNo === 100000, t())
        t().amountReceived = 900000; await huy(n, n3.ro.id); dung('khách đưa nốt, huỷ lần ba ⇒ phiếu hết nợ (phần nợ lần hai đã trừ vẫn tính)', t().status === 'completed', t())
    }
    // ═══ 4. Hàng trả đã bán mất ═══
    {
        const ch = moCuaHang(mon2()), x = await tra(ch, [['d1', 3]]); ch.bang('product')[0].stock = 1; ch.bang('warehouseStock')[0].quantity = 1
        const truoc = chup(ch), r = await huy(ch, x.ro.id)
        dung('tồn còn 1, cần 3 ⇒ 409 AM_KHO, nói tên hàng và số', r.ma === 409 && r.d.code === 'AM_KHO' && r.d.amKho.length === 1 && r.d.amKho[0].ton === 1 && r.d.amKho[0].can === 3 && /Hàng A còn 1, cần 3/.test(r.d.error), r.d)
        giong('… chưa đổi gì', ch, truoc); dung('… phiếu trả còn hiệu lực', cuaPhieu(ch, x.ro.id).status === 'completed' && !/Huỷ/.test(cuaPhieu(ch, x.ro.id).notes))
        const d = await huy(ch, x.ro.id, { dongYAmKho: true }); dung('đồng ý ⇒ huỷ, tồn âm 2', d.ma === 200 && ch.ton('p1') === -2, d.d)
        const gui = await huy(ch, (await tra(ch, [['d1', 1]])).ro.id, { dongYAmKho: 'true' }); dung('chữ «true» không phải là đồng ý', gui.ma === 409 && gui.d.code === 'AM_KHO', gui.d)
    }
    // ═══ 5. Hàng hư lúc nhận trả: bán 3 Thùng 6 cái ═══
    {
        const thung = () => moCuaHang([mon('dT', 'noi', 3, 540000, { baseQuantity: 18 })])
        let ch = thung(), truoc = chup(ch), x = await tra(ch, [['dT', 1], ['dT', 1, HU('Móp vỏ')]])
        dung('2 thùng, 1 thùng hư ⇒ hoàn đủ tiền 2 thùng', x.ma === 200 && x.ro.totalRefund === 1080000, x.d)
        dung('… 6 cái vào tồn, 6 cái vào kho hư hỏng', ch.ton('noi') === 56 && ch.hu('noi') === 6, [ch.ton('noi'), ch.hu('noi')])
        const lo = ch.bang('damagedEntry')[0]; dung('… thành một lô có lý do, có mã phiếu, chưa xử lý', lo.loai === 'nhap' && lo.nguon === 'ngoai' && lo.quantity === 6 && lo.conLai === 6 && lo.lyDo === 'Móp vỏ' && lo.ghiChu === `Khách trả — phiếu ${x.ro.code} (HĐ HD-000123)` && lo.branchId === 'cn1' && lo.userName === 'Chủ Thử', lo)
        dung('… giá vốn trả về kho chỉ của 6 cái còn tốt', ch.bang('journalEntry').find(j => j.reference === `RETCOGS-${x.ro.code}`)?.amount === 420000, ch.bang('journalEntry'))
        const ri = ch.bang('returnItem'); dung('… phiếu trả tách hai dòng', ri.length === 2 && ri[0].restocked && !ri[0].disposed && !ri[0].condition && !ri[1].restocked && ri[1].disposed && ri[1].condition === 'hu-hong' && ri[1].returnReason === 'Móp vỏ' && ri.every(i => i.quantity === 1 && i.unitPrice === 540000), ri)
        const the = ch.bang('inventoryTransaction').find(t => t.referenceType === 'return_damaged'); dung('… thẻ kho ghi dòng số 0 (báo cáo cộng cột số lượng)', the?.quantity === 0 && the?.type === 'return' && the?.branchId === 'cn1' && /6 hàng hư/.test(the?.reason), the)
        const ky = await hangTraTrongKy(ch.prisma, new Date(Date.now() - 3600e3), new Date(Date.now() + 3600e3)), cong = (k: string) => ky.mon.reduce((s: number, m: any) => s + m[k], 0)
        dung('… báo cáo: khách trả 12 cái, nhập lại 6, giá vốn của 6', cong('soLuong') === 12 && cong('nhapLai') === 6 && cong('giaVon') === 420000 && cong('tien') === 1080000, ky.mon)
        const v = await tra(ch, [['dT', 2]]); dung('… còn trả được đúng 1 thùng', v.ma === 400 && /\(1 Thùng\)/.test(v.d.error), v.d)
        await huy(ch, x.ro.id); giong('huỷ ⇒ lô biến mất, mọi con số về như cũ', ch, truoc)

        ch = thung(); x = await tra(ch, [['dT', 2, HU()]]); dung('hư hết ⇒ tồn không đổi, sổ không ghi giá vốn, lý do lấy theo lý do trả', ch.ton('noi') === 50 && ch.hu('noi') === 12 && !ch.bang('journalEntry').some(j => /^RETCOGS/.test(j.reference)) && ch.bang('damagedEntry')[0].lyDo === 'Khách đổi ý', ch.bang('journalEntry'))
        const k2 = await hangTraTrongKy(ch.prisma, new Date(Date.now() - 3600e3), new Date(Date.now() + 3600e3)); dung('… báo cáo vẫn đếm 12 cái khách trả', k2.mon.reduce((s: number, m: any) => s + m.soLuong, 0) === 12 && k2.mon.every((m: any) => !m.nhapLai), k2.mon)
        ch.bang('product').find(p => p.id === 'noi')!.stock = -4; const am = await huy(ch, x.ro.id); dung('tồn đang âm nhưng lần trả chỉ có hàng hư ⇒ huỷ được, không đòi đồng ý âm kho', am.ma === 200 && ch.ton('noi') === -4 && ch.hu('noi') === 0, am.d)

        ch = thung(); x = await tra(ch, [['dT', 1, HU()]]); ch.bang('damagedEntry')[0].conLai = 5; truoc = chup(ch); let r = await huy(ch, x.ro.id)
        dung('đã xử lý bớt lô ⇒ 409 DA_XU_LY_HANG_HU', r.ma === 409 && r.d.code === 'DA_XU_LY_HANG_HU', r.d); giong('… chưa đổi gì', ch, truoc)
        ch = thung(); x = await tra(ch, [['dT', 1, HU()]]); ch.bang('warehouseStock').find(w => w.warehouseId === 'hu')!.quantity = 5; r = await huy(ch, x.ro.id); dung('xử lý theo mã, không chọn lô ⇒ cũng 409', r.ma === 409 && r.d.code === 'DA_XU_LY_HANG_HU' && ch.hu('noi') === 5, r.d)

        // 3 dòng 5/3 cái: phần tốt + phần hư luôn bằng đúng số khách trả
        ch = moCuaHang([mon('dL', 'noi', 3, 100000, { baseQuantity: 5 })]); await tra(ch, [['dL', 1], ['dL', 1, HU('a')], ['dL', 1, HU('b')]])
        dung('đơn vị quy đổi lẻ ⇒ tốt + hư = 5 cái, không rơi cái nào', ch.ton('noi') - 50 + ch.hu('noi') === 5 && ch.bang('damagedEntry').length === 2, [ch.ton('noi'), ch.hu('noi')])
    }
    // ═══ 6. Chọn hàng hư sai ═══
    {
        const ch = moCuaHang([...mon2(), mon('dv', 'dv', 1, 50000)]), truoc = chup(ch)
        const sai: Array<[string, O[], number, RegExp]> = [
            ['tốt + hư quá số bán', [{ dongId: 'd2', quantity: 1 }, { dongId: 'd2', quantity: 2, ...HU() }], 400, /vượt quá số đã bán/], ['dịch vụ', [{ dongId: 'dv', quantity: 1, ...HU() }], 400, /dịch vụ/],
            ['không gửi dòng', [{ productId: 'p1', quantity: 1, ...HU() }], 400, /chọn đúng dòng/],
        ]
        for (const [ten, returnItems, ma, cau] of sai) { const r = await goi(ch, transactionsRouter, 'put', '/:id/return', { id: 't1', body: { returnItems } }); dung(`hàng hư: ${ten} ⇒ ${ma}`, r.ma === ma && cau.test(r.d.error), r.d) }
        ch.bang('warehouse').find(w => w.id === 'hu')!.isActive = false; const r = await tra(ch, [['d1', 1, HU()]]), x = await tra(ch, [['d1', 1]], { xemTruoc: true })
        dung('chưa có kho hư hỏng ⇒ 409, chỉ chỗ tạo; xem trước nói trước để giao diện ẩn nút', r.ma === 409 && r.d.code === 'KHONG_CO_KHO_HU' && /Kho Hàng/.test(r.d.error) && x.d.data.coKhoHu === false, [r.d, x.d]); giong('… chưa ghi gì', ch, truoc)
    }
    // ═══ 7. Bán trên xe ═══
    {
        const xe = (status = 'active') => moCuaHang([mon('d1', 'p1', 5, 100000)], { channel: 'van' }, {
            salesTrip: [{ id: 'c1', code: 'CX-1', warehouseId: 'khoXe', status, totalSold: 5, totalRevenue: 500000 }], salesTripItem: [{ id: 'ci', tripId: 'c1', productId: 'p1', soldQty: 5 }],
            salesTripLog: [{ id: 'l1', tripId: 'c1', action: 'sale', metadata: '{"transactionId":"t1"}' }],
            warehouseStock: [{ id: 'a', warehouseId: 'khoXe', productId: 'p1', quantity: 15 }, { id: 'b', warehouseId: 'w1', productId: 'p1', quantity: 50 }],
        })
        const dau = { 'x-sales-trip-id': 'c1' }; let ch = xe(), truoc = chup(ch), x = await tra(ch, [['d1', 2]], {}, dau)
        dung('trả trên xe ⇒ hàng lên xe, chuyến bớt 2 món, 200.000', ch.bang('warehouseStock')[0].quantity === 17 && ch.ton('p1') === 50 && ch.bang('salesTrip')[0].totalRevenue === 300000 && ch.bang('salesTripItem')[0].soldQty === 3, ch.bang('salesTrip'))
        let r = await huy(ch, x.ro.id); dung('huỷ ⇒ 200', r.ma === 200, r.d); giong('… hàng rời xe, chuyến và kho cửa hàng như cũ', ch, truoc)
        const nk = ch.bang('salesTripLog').at(-1)!; dung('… nhật ký chuyến ghi tiền mặt tài xế khỏi hoàn', nk.action === 'return_cancel' && JSON.parse(nk.metadata).cashRefund === 200000 && JSON.parse(nk.metadata).items[0].qty === 2, nk)
        const chuyen = async () => (await goi(ch, salesTripsRouter, 'get', '/:id/summary', { id: 'c1' })).d; ch.bang('payment')[0].amount = 500000
        dung('… tiền mặt tài xế phải nộp về đủ 500.000', (await chuyen())?.data?.totals?.expectedCash === 500000, await chuyen())
        x = await tra(ch, [['d1', 1, HU()]], {}, dau); dung('hàng hư trên xe ⇒ 409, chỉ cách làm lúc đóng chuyến', x.ma === 409 && /đóng chuyến/.test(x.d.error), x.d)
        ch = xe(); x = await tra(ch, [['d1', 2]], {}, dau); ch.bang('warehouseStock')[0].quantity = 1; truoc = chup(ch); r = await huy(ch, x.ro.id, { dongYAmKho: true })
        dung('xe không còn đủ hàng ⇒ 409, đồng ý âm cũng không', r.ma === 409 && /Trên xe/.test(r.d.error), r.d); giong('… chưa đổi gì', ch, truoc)
        ch = xe(); x = await tra(ch, [['d1', 2]], {}, dau); ch.bang('salesTrip')[0].status = 'closed'; truoc = chup(ch); r = await huy(ch, x.ro.id); dung('chuyến đã đóng ⇒ 409 CHUYEN_DA_DONG', r.ma === 409 && r.d.code === 'CHUYEN_DA_DONG', r.d); giong('… chưa đổi gì', ch, truoc)
        ch = xe(); x = await tra(ch, [['d1', 2]], {}, dau); truoc = chup(ch); ch.chen('salesTrip.updateMany', () => { ch.bang('salesTrip')[0].status = 'closed' }); r = await huy(ch, x.ro.id); dung('chuyến đóng đúng lúc đang huỷ ⇒ 409, quay đầu hết', r.ma === 409 && r.d.code === 'CHUYEN_DA_DONG' && cuaPhieu(ch, x.ro.id).status === 'completed', r.d); giong('… chưa đổi gì', ch, truoc)
        ch = xe(); truoc = chup(ch); x = await tra(ch, [['d1', 2]]); dung('đơn trên xe trả ở cửa hàng ⇒ vào kho cửa hàng', ch.ton('p1') === 52 && ch.bang('salesTrip')[0].totalSold === 5); await huy(ch, x.ro.id); giong('… huỷ thì ra khỏi kho cửa hàng, không đụng chuyến', ch, truoc)
    }
    // ═══ 8. Không huỷ được ═══
    {
        const hd = { id: 'h1', transactionId: 't1', invoiceType: 'SALE', status: 'SENT', invoiceNumber: '100', invoiceDate: '2026-12-01', totalAmount: 1 }
        let ch = moCuaHang(mon2(), {}, { eInvoice: [hd] }), x = await tra(ch, [['d1', 1]]); let r = await huy(ch, x.ro.id); dung('phiếu có hoá đơn, chưa lập tờ điều chỉnh ⇒ huỷ được', r.ma === 200, r.d)
        x = await tra(ch, [['d1', 1]]); ch.daDieuChinh.add(x.ro.code); ch.bang('eInvoice').push({ ...hd, id: 'h2', invoiceType: 'ADJUSTMENT', invoiceNumber: '101', invoiceDate: '2026-12-30', adjustReturnCode: x.ro.code, createdAt: new Date() })
        let truoc = chup(ch); r = await huy(ch, x.ro.id); dung('đã có hoá đơn điều chỉnh ⇒ 409 CO_HOA_DON, nói số và ngày', r.ma === 409 && r.d.code === 'CO_HOA_DON' && /số 101 ngày 30\/12\/2026/.test(r.d.error), r.d); giong('… chưa đổi gì', ch, truoc)

        ch = moCuaHang(mon2()); x = await tra(ch, [['d1', 1]]); const goc = { ...cuaPhieu(ch, x.ro.id) }; truoc = chup(ch)
        const doi: Array<[string, O, string]> = [
            ['phiếu sàn', { code: 'RTN-SH-GIA', status: 'refunded' }, 'PHIEU_TRA_KHOA'], ['phiếu KiotViet', { reason: 'Nhập từ KiotViet' }, 'PHIEU_TRA_KHOA'],
            ['phiếu cũ không ghi cách hoàn', { refundMethod: null }, 'PHIEU_CU'], ['phiếu cũ không gắn phiếu bán', { transactionId: null }, 'PHIEU_CU'],
        ]
        for (const [ten, d, code] of doi) { Object.assign(cuaPhieu(ch, x.ro.id), goc, d); r = await huy(ch, x.ro.id); dung(`${ten} ⇒ 409 ${code}`, r.ma === 409 && r.d.code === code, r.d) }
        Object.assign(cuaPhieu(ch, x.ro.id), goc); ch.bang('transaction').push({ id: 'am', receiptNumber: 'RF-1', status: 'completed', notes: `Hoàn tiền phiếu ${goc.code}` }); r = await huy(ch, x.ro.id); dung('phiếu có kèm phiếu âm RF- đời cũ ⇒ 409, nói mã phiếu âm', r.ma === 409 && /RF-1/.test(r.d.error), r.d)
        ch.bang('transaction').pop(); ch.bang('transaction')[0].status = 'voided'; r = await huy(ch, x.ro.id); dung('phiếu bán đã huỷ ⇒ 409', r.ma === 409 && /đã huỷ/.test(r.d.error), r.d); ch.bang('transaction')[0].status = 'completed'; giong('… cả nhóm chưa đổi gì', ch, truoc)
        const cho = { ...goc, status: 'pending', transactionId: null }; dung('phiếu nhập tay chưa hoàn tiền ⇒ không mời huỷ', nguonPhieuTra(cho) === 'nhap_tay' && !viecPhieuTra(cho as any).huy_phieu && viecPhieuTra({ ...cho, status: 'refunded' } as any).huy_phieu && viecPhieuTra({ ...cho, status: 'exchanged' } as any).huy_phieu)
        Object.assign(cuaPhieu(ch, x.ro.id), cho); r = await huy(ch, x.ro.id); dung('… bấm thẳng vào API ⇒ 409, không ghi', r.ma === 409 && cuaPhieu(ch, x.ro.id).status === 'pending', r.d)
    }
    // ═══ 9. Bấm cùng lúc, ghi sổ hỏng ═══
    {
        const ch = moCuaHang(mon2(), { tax: 62000 }), x = await tra(ch, [['d1', 1]]), truoc = chup(ch)
        ch.chen('returnOrder.updateMany', () => { cuaPhieu(ch, x.ro.id).status = 'cancelled' }); let r = await huy(ch, x.ro.id); dung('máy khác vừa huỷ ⇒ 409, không đảo lần hai', r.ma === 409 && r.d.code === 'DA_HUY', r.d); giong('… chưa đổi gì', ch, truoc)
        cuaPhieu(ch, x.ro.id).status = 'completed'; ch.chen('transaction.updateMany', () => { ch.bang('transaction')[0].amountReceived = 1 }); r = await huy(ch, x.ro.id); dung('phiếu bán vừa thu nợ ở máy khác ⇒ 409, phiếu trả còn hiệu lực', r.ma === 409 && cuaPhieu(ch, x.ro.id).status === 'completed', r.d)
        ch.bang('transaction')[0].amountReceived = 682000; ch.chen('journalEntry.create', () => { throw Object.assign(new Error('chặn thử'), { code: 'P2034' }) })
        r = await huy(ch, x.ro.id); dung('một bút toán không đảo được ⇒ 500, nói CHƯA huỷ gì', r.ma === 500 && r.d.code === 'KHONG_GHI_DUOC_SO' && /CHƯA huỷ gì/.test(r.d.error), r.d); giong('… quay đầu hết', ch, truoc)
        await ch.prisma.journalEntry.create({ data: { reference: `VOID-RET-${x.ro.code}`, debitAccount: '111', creditAccount: '5212', amount: 100000 } }); r = await huy(ch, x.ro.id)
        dung('bút toán đã có người đảo tay ⇒ không đảo lại lần nữa', r.ma === 200 && ch.bang('journalEntry').filter(j => j.reference === `VOID-RET-${x.ro.code}`).length === 1, r.d)
    }
    // ═══ 10. Phiếu trả nhập tay ═══
    {
        const than = (o: O = {}) => ({ originalInvoice: 'TRẢ NHANH', customerName: 'Anh Ba', reason: 'Hàng lỗi', refundMethod: 'cash', items: [{ productId: 'p1', productName: 'Hàng A', sku: 'A', quantity: 2, unitPrice: 90000, condition: 'used' }, { productId: 'p2', productName: 'Hàng B', sku: 'B', quantity: 3, unitPrice: 50000, condition: 'defective' }], ...o })
        const lap = async (ch: CuaHang, o: O = {}) => goi(ch, returnsRouter, 'post', '/', { body: than(o) })
        let ch = moCuaHang(mon2(), {}, { storeSettings: [{ id: 'default', autoRestockOnReturn: true }] }), truoc = chup(ch), r = await lap(ch, { hangHuVaoKho: true }), id = r.d.data.id
        const mucHu = r.d.data.items.find((i: any) => i.productId === 'p2'); dung('chọn «vào kho hư hỏng» lúc lập ⇒ món lỗi thành lô, món tốt vào tồn', r.ma === 201 && ch.hu('p2') === 3 && ch.ton('p2') === 50 && ch.ton('p1') === 52 && mucHu.disposed && mucHu.condition === 'hu-hong', r.d)
        dung('… lô ghi «Lỗi», thẻ kho để dấu dispose', ch.bang('damagedEntry')[0].lyDo === 'Lỗi' && ch.bang('inventoryTransaction').some(t => t.type === 'dispose' && t.quantity === 3 && t.referenceType === 'sale_return_dispose' && t.branchId === 'cn1'), ch.bang('damagedEntry'))
        r = await huy(ch, id); dung('huỷ phiếu nhập tay ⇒ 200, không có phiếu bán', r.ma === 200 && r.d.data.phieuBan === null, r.d); giong('… tiền, tồn, kho hư hỏng, sổ về như cũ', ch, truoc)
        ch = moCuaHang(mon2()); truoc = chup(ch); r = await lap(ch); id = r.d.data.id; dung('không chọn ⇒ món lỗi để nguyên trên phiếu như trước', !ch.bang('damagedEntry').length && r.d.data.items.every((i: any) => !i.disposed), r.d)
        await goi(ch, returnsRouter, 'post', '/:id/restock', { id }); r = await goi(ch, returnsRouter, 'post', '/:id/dispose', { id, body: { vaoKhoHu: true, reason: 'Cháy motor' } })
        dung('nút «đưa vào kho hư hỏng» ⇒ thành lô với lý do vừa ghi, phiếu để dấu', r.d.data.disposed === 1 && r.d.data.vaoKhoHu === true && ch.hu('p2') === 3 && ch.bang('damagedEntry')[0].lyDo === 'Cháy motor' && /\[Vào kho hư hỏng /.test(cuaPhieu(ch, id).notes), [r.d, ch.bang('damagedEntry')])
        await huy(ch, id); giong('… huỷ ⇒ giá vốn nhập lại từng dòng cũng đảo', ch, truoc)
        dung('… thẻ kho của phiếu cộng lại bằng 0, kể cả dấu dispose', ['p1', 'p2'].every(p => ch.bang('inventoryTransaction').filter(t => t.productId === p).reduce((s, t) => s + t.quantity, 0) === 0), ch.bang('inventoryTransaction'))
        r = await lap(ch, { items: [{ productName: 'Món không mã', quantity: 1, unitPrice: 50000, condition: 'damaged' }] }); id = r.d.data.id; r = await goi(ch, returnsRouter, 'post', '/:id/dispose', { id, body: { vaoKhoHu: true } }); dung('món chưa nối mã ⇒ 400, chưa bỏ gì', r.ma === 400 && /chưa nối/.test(r.d.error) && !cuaPhieu(ch, id).items?.length && !ch.bang('returnItem').some(i => i.returnOrderId === id && i.disposed), r.d)
        ch.bang('warehouse').find(w => w.id === 'hu')!.isActive = false; r = await lap(ch, { hangHuVaoKho: true }); dung('chưa có kho hư hỏng ⇒ 409, chưa lập phiếu', r.ma === 409 && r.d.code === 'KHONG_CO_KHO_HU', r.d)
    }
    // ═══ 11. Quyền ═══
    const khoa = (returnsRouter as any).stack.find((l: any) => l.route?.path === '/:id/cancel').route.stack.length
    dung('PUT /returns/:id/cancel có đăng nhập + khoá quyền trước khi xử lý', khoa === 3, khoa)

    console.log(`\n${tong - loi}/${tong} ca đạt${loi ? ` — ${loi} HỎNG` : ''}`)
    process.exit(loi ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
