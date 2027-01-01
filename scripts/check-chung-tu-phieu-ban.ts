/**
 * Bộ soát CHỨNG TỪ ĐI KÈM PHIẾU BÁN — npx tsx scripts/check-chung-tu-phieu-ban.ts (01/01/2027)
 *
 * lib/chungTuPhieuBan chỉ đọc, nên hỏng là hỏng ở câu trả lời: báo «chưa xuất kho» vì đọc hỏng, lẫn bút toán của phiếu khác, hay để thu ngân thấy phí sàn.
 * Mỗi phần có ca có, ca không có và ca đọc hỏng. Chạy tuyến thật trên CSDL giả có trạng thái; mọi số đều bịa.
 * Lý do một phiếu chưa có hoá đơn (viSaoChuaHoaDon) soát ở check-ma-chan-hoa-don nhóm K, cạnh lượt đêm thật.
 */
import transactionsRouter from '../src/routes/transactions'
import { LOAI_LIEN_KET } from '../src/routes/storage'
import { csdlGia } from './gia-csdl'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet)?.slice(0, 900) : ''}`)
}
type O = Record<string, any>
const k = 1000
const luc = (ngay: string, gio = 3) => new Date(`2026-${ngay}T${String(gio).padStart(2, '0')}:00:00Z`)
const so = (ds: O[] | null | undefined) => (ds || []).map(x => x.so).sort().join()

const ban = (id: string, them: O = {}) => ({
    id, receiptNumber: `HD-${id}`, status: 'completed', total: 1000 * k, subtotal: 1000 * k, tax: 0, discount: 0, amountReceived: 1000 * k, change: 0, transactionDate: luc('12-01'), createdAt: luc('12-01', 9),
    branchId: 'cn1', channel: 'direct', createdByName: 'Nhân viên thử', vatStatus: 'none', vatInvoiceNumber: null, vatBuyerInfo: null, ...them,
})
const don = (ma: string, them: O = {}) => ({
    id: `don-${ma}`, orderNumber: ma, platform: 'shopee', status: 'COMPLETED', trackingNumber: `VD-${ma}`, shippingCarrier: 'SPX', shippedAt: luc('12-02'), deliveredAt: luc('12-04'), total: 1000 * k, platformFee: 0, platformFeeRate: 0, netRevenue: 0, ...them,
})
const buc = (reference: string, them: O = {}) => ({ id: `j-${reference}`, reference, date: '2026-12-01', createdAt: luc('12-01'), description: 'Bút toán thử', debitAccount: '131', creditAccount: '511', amount: 1, ...them })
const the = (id: string, referenceId: string, them: O = {}) => ({ id, referenceId, type: 'sale', productName: 'Nồi', productSku: 'N1', quantity: -1, reason: 'Bán hàng', referenceType: 'sale', transactionDate: null, createdAt: luc('12-01'), userName: 'Nhân viên thử', ...them })
const tra = (id: string, cua: string, type: string, amount: number, reference: string | null = null) => ({ id, transactionId: cua, type, amount, reference })

/** `dut` = tên bảng đọc là hỏng. `thieuBang` = bảng cửa hàng chưa có. */
function moKho(bang: Record<string, O[]>, o: { dut?: string[]; thieuBang?: string[] } = {}) {
    const cau: string[] = []
    const db: ReturnType<typeof csdlGia> = csdlGia({
        branch: [{ id: 'cn1', isMainBranch: true }, { id: 'cn2' }],
        user: [{ id: 'ke-toan', permissions: '["pos.view","tax.view"]' }, { id: 'thu-ngan', permissions: '["pos.view"]' }, { id: 'don-online', permissions: '["pos.view","online_orders.view"]' }], ...bang,
    }, {
        sql: (c, ts) => {
            cau.push(c)
            const hoi = /to_regclass\('"(\w+)"'\)/.exec(c)?.[1]
            if (hoi) { if (o.dut?.includes('to_regclass')) throw new Error('Connection terminated unexpectedly'); return [{ co: !o.thieuBang?.includes(hoi) }] }
            const ten = /FROM "(\w+)"/.exec(c)?.[1] || ''
            if (o.thieuBang?.includes(ten)) throw new Error(`relation "${ten}" does not exist`)
            if (o.dut?.includes(ten)) throw new Error('canceling statement due to statement timeout')
            if (ten === 'PhiSanDon') return (bang.phiSanDon || []).filter(f => f.orderNumber === ts[0] && (!/"netRevenue" <> 0/.test(c) || f.netRevenue !== 0))
            if (ten === 'PhieuThuKV') return (bang.phieuThuKV || []).filter(f => ts[0].includes(f.ma))
            if (c.includes('AS "hasBuyerInfo"')) return []   // hàng đợi: phiếu không nằm trong đó
            return undefined
        },
    })
    const prisma = new Proxy(db.prisma, { get: (g, t: string) => !o.dut?.includes(t) ? g[t] : new Proxy({}, { get: () => async () => { throw new Error('Connection terminated unexpectedly') } }) })
    return { ...db, prisma, cau }
}
async function goi(db: { prisma: any }, id: string, user: O = {}) {
    const buoc: Function[] = (transactionsRouter as any).stack.find((l: any) => l.route?.path === '/:id/chung-tu' && l.route.methods.get)?.route.stack.map((l: any) => l.handle) || []
    if (!buoc.length) throw new Error('không thấy tuyến GET /:id/chung-tu')
    const req: any = { params: { id }, query: {}, headers: {}, method: 'GET', storePrisma: db.prisma, user: { userId: 'chu', role: 'admin', isMainBranch: true, branchId: 'cn1', ...user } }
    const res: any = { ma: 200, than: null, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this }, setHeader() { return this } }
    const cu = { log: console.log, error: console.error, warn: console.warn }, nhat: string[] = []
    console.log = () => { }; console.error = console.warn = (...a: any[]) => { nhat.push(a.join(' ')) }
    try { for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break } } finally { Object.assign(console, cu) }   // bỏ lớp đăng nhập
    return { ma: res.ma as number, d: res.than?.data as any, than: res.than as any, nhat }
}
const xem = async (db: { prisma: any }, id: string, user?: O) => (await goi(db, id, user)).d
const nhanVien = (userId: string, them: O = {}) => ({ userId, role: 'staff', ...them })

async function chay() {
    console.log('── 1. Đơn sàn: vận đơn, tiền sàn')
    const S = (id: string, ma: string, them: O = {}) => ban(id, { receiptNumber: `ONLINE-${ma}`, channel: 'online', ...them })
    const san = {
        transaction: [S('s1', 'SPE-A1'), S('s2', 'SPE-A2'), S('s3', 'SPE-A3'), S('s4', 'TIK-B4'), S('s5', 'TIK-B5'), S('s6', 'SPE-A6'), S('s7', 'MII-C7'), S('s8', 'SPE-A8')],
        onlineOrder: [
            don('SPE-A1', { platformFee: 130 * k, platformFeeRate: 12, netRevenue: 870 * k }), don('SPE-A2', { platformFee: 120 * k, platformFeeRate: 12, netRevenue: 880 * k }),
            don('TIK-B4', { platform: 'tiktok', netRevenue: -9 * k, platformFee: 9 * k }), don('MII-C7', { platform: 'mii', netRevenue: 500 * k, platformFee: 1 }), don('SPE-A8', { trackingNumber: null, shippedAt: null, deliveredAt: null, status: 'PROCESSED' }),
        ],
        phiSanDon: [{ orderNumber: 'SPE-A3', platformFee: 100 * k, netRevenue: 900 * k }, { orderNumber: 'TIK-B5', platformFee: 0, netRevenue: 0 }],
    }
    const ks = moKho(san), s1 = await xem(ks, 's1'), s2 = await xem(ks, 's2'), s3 = await xem(ks, 's3'), s4 = await xem(ks, 's4'), s5 = await xem(ks, 's5'), s6 = await xem(ks, 's6'), s7 = await xem(ks, 's7'), s8 = await xem(ks, 's8')
    dung('đơn còn trong bảng ⇒ mã đơn, vận đơn, hãng, lúc giao hãng và lúc tới khách', s1.donSan.ma === 'SPE-A1' && s1.donSan.con && s1.donSan.vanDon === 'VD-SPE-A1' && s1.donSan.hangVanChuyen === 'SPX' && +s1.donSan.giaoDvvc === +luc('12-02') && +s1.donSan.giaoKhach === +luc('12-04'), s1.donSan)
    dung('đơn chưa có vận đơn ⇒ để trống, không bịa', s8.donSan.con && s8.donSan.vanDon === null && s8.donSan.giaoDvvc === null && s8.donSan.trangThai === 'PROCESSED', s8.donSan)
    dung('đơn đã dọn ⇒ nói là không còn, khác với đọc hỏng', s3.donSan?.con === false && s3.donSan.vanDon === null && !s3.khongDocDuoc.length, s3.donSan)
    dung('sàn đã quyết toán ⇒ phí và thực nhận của đúng đơn này', s1.tien.loai === 'san' && s1.tien.daQuyetToan && s1.tien.quyetToan.thucNhan === 870 * k && s1.tien.quyetToan.phi === 130 * k, s1.tien)
    dung('phí ước tính (tổng × tỷ lệ) KHÔNG phải số quyết toán', s2.tien.daQuyetToan === false && s2.tien.quyetToan === null, s2.tien)
    dung('thực nhận âm (đã hoàn, sàn thu phí) vẫn là số thật', s4.tien.daQuyetToan && s4.tien.quyetToan.thucNhan === -9 * k, s4.tien)
    dung('đơn đã dọn: lấy số ở bảng giữ phí; ở đó bằng 0 hoặc không có dòng ⇒ sàn chưa có số', s3.tien.daQuyetToan === true && s3.tien.quyetToan?.thucNhan === 900 * k && [s5, s6].every(x => x.tien.daQuyetToan === false && x.tien.quyetToan === null && !x.khongDocDuoc.length), [s3.tien, s5.tien, s6.tien])
    dung('đơn MII: S-Retail trả theo đối soát, không có phí sàn hay tiền sàn giữ', s7.tien.loai === 'mii' && s7.tien.daQuyetToan === null && s7.tien.quyetToan === null, s7.tien)
    dung('đơn sàn không có dòng khách trả ở quầy', [s1, s7].every(x => Array.isArray(x.tien.lan) && !x.tien.lan.length))
    const thieuBang = await xem(moKho(san, { thieuBang: ['PhiSanDon', 'MisaPushItem'] }), 's3')
    dung('cửa hàng chưa có bảng giữ phí, bảng đề nghị MISA ⇒ chưa có số, KHÔNG phải lỗi đọc', thieuBang.tien.daQuyetToan === false && thieuBang.misa === null && !thieuBang.khongDocDuoc.length, thieuBang)

    // Có số chưa phải là đã trả: Shopee tính sẵn từ lúc chờ lấy hàng, đơn huỷ thì số tính sẵn còn nằm lại
    const tinh = (phi: number, nhan: number, them: O = {}) => ({ platformFee: phi * k, netRevenue: nhan * k, ...them })
    const vu = (id: string, cua: string, them: O = {}) => ({ id, code: `RTN-SH-${id}`, status: 'refunded', refundAmount: 50 * k, originalInvoice: cua, createdAt: luc('12-06'), ...them })
    const sanTra = {
        transaction: [
            S('t1', 'SPE-D1'), S('t2', 'SPE-D2'), S('t3', 'SPE-D3', { status: 'voided' }), S('t4', 'SPE-D4'), S('t5', 'SPE-D5', { status: 'voided' }), S('t6', 'TIK-D6', { status: 'voided' }), S('t7', 'TIK-D7'), S('t8', 'LZD-D8'), S('t9', 'SPE-D9', { status: 'voided' }),
            S('g1', 'SPE-G1'), S('g2', 'SPE-G2'), S('g3', 'SPE-G3'), S('g4', 'SPE-G4'), S('g5', 'TIK-G5'), S('g6', 'SPE-G6'),
        ],
        onlineOrder: [
            don('SPE-D1', { status: 'SHIPPED', ...tinh(130, 870) }), don('SPE-D2', { status: 'TO_CONFIRM_RECEIVE', ...tinh(130, 870) }), don('SPE-D3', { status: 'CANCELLED', ...tinh(130, 870) }), don('SPE-D4', { status: 'CANCELLED', ...tinh(130, 870) }),
            don('TIK-D6', { platform: 'tiktok', ...tinh(130, 870) }), don('TIK-D7', { platform: 'tiktok', status: 'DELIVERED', ...tinh(130, 870) }), don('LZD-D8', { platform: 'lazada', status: 'delivered', ...tinh(130, 870) }), don('SPE-D9', tinh(3, -3)),
            don('SPE-G1', tinh(130, 600)), don('SPE-G2', tinh(130, 600)), don('SPE-G3', tinh(130, 600)), don('SPE-G4', { status: 'TO_RETURN', ...tinh(130, 600) }), don('TIK-G5', { platform: 'tiktok', ...tinh(300, 900) }), don('SPE-G6', tinh(130, 600)),
        ],
        phiSanDon: [{ orderNumber: 'SPE-D5', ...tinh(130, 870) }],
        returnOrder: [vu('G2', 'SPE-G2'), vu('G3', 'SPE-G3', { status: 'rejected' }), vu('G4', 'SPE-G4', { status: 'processing' }), vu('G6', 'SPE-G6', { refundAmount: 0 })],
    }
    const kt2 = moKho(sanTra), T: Record<string, any> = {}
    for (const t of sanTra.transaction) T[t.id] = (await xem(kt2, t.id)).tien
    const khongCo = (x: any) => x.loai === 'san' && x.daQuyetToan === false && x.quyetToan === null
    dung('Shopee đang giao, chờ khách bấm nhận ⇒ CHƯA trả, vẫn cho xem số sàn tính sẵn', [T.t1, T.t2].every(x => x.daQuyetToan === false && x.quyetToan?.thucNhan === 870 * k && x.quyetToan.phi === 130 * k), [T.t1, T.t2])
    dung('đơn huỷ bên sàn ⇒ bỏ số tính sẵn lúc chưa huỷ, kể cả khi phiếu chưa kịp huỷ', [T.t3, T.t4].every(khongCo), [T.t3, T.t4])
    dung('phiếu đã huỷ mà số còn dương, đơn đã dọn hoặc đã hoàn tất ⇒ không nói là tiền về', [T.t5, T.t6].every(khongCo), [T.t5, T.t6])
    dung('phiếu đã huỷ, sàn thu phí (số âm) ⇒ vẫn nói', T.t9.daQuyetToan === true && T.t9.quyetToan?.thucNhan === -3 * k && T.t9.quyetToan.giamGia === 0, T.t9)
    dung('TikTok đã giao, Lazada đã giao mà có số ⇒ đã vào sao kê', [T.t7, T.t8].every(x => x.daQuyetToan === true && x.quyetToan?.thucNhan === 870 * k), [T.t7, T.t8])
    const cong = (q: any) => q.thucNhan + q.phi + q.giamGia - q.sanBu
    dung('thực nhận + phí + giảm giá − sàn bù = đúng tổng phiếu', [T.t1, T.t7, T.g1, T.g2, T.g4, T.g5].every(x => cong(x.quyetToan) === 1000 * k), T)
    dung('phần hụt là shop giảm giá; khớp đủ thì không có phần hụt nào', T.g1.quyetToan.giamGia === 270 * k && !T.g1.quyetToan.coHoan && T.t7.quyetToan.giamGia === 0 && T.t7.quyetToan.sanBu === 0, [T.g1, T.t7])
    dung('sàn bù giá cho khách rồi trả lại shop ⇒ nói là sàn bù, không phải giảm giá', T.g5.quyetToan.sanBu === 200 * k && T.g5.quyetToan.giamGia === 0, T.g5)
    dung('có vụ trả ĐÃ hoàn tiền ⇒ phần hụt lẫn tiền hoàn khách; vụ bị từ chối, đang xử lý, hoàn 0đ thì không', T.g2.quyetToan.coHoan === true && [T.g3, T.g4, T.g6].every(x => x.quyetToan.coHoan === false), [T.g2, T.g3, T.g4, T.g6])

    console.log('── 2. Tiền khách trả ở phiếu bán trực tiếp')
    const quay = {
        transaction: [
            ban('1', { status: 'partial', amountReceived: 700 * k }), ban('2', { amountReceived: 1200 * k, change: 200 * k }), ban('2b', { amountReceived: 1100 * k, change: 200 * k }), ban('3', { status: 'partial', amountReceived: 0 }), ban('4', { receiptNumber: 'HD-KV', createdByName: 'KiotViet Sync' }),
            ban('5', { receiptNumber: 'MISA-HD5', createdByName: 'MISA', status: 'completed' }), ban('6', { receiptNumber: 'MISA-HD6', createdByName: 'MISA', status: 'partial', amountReceived: 0 }), ban('12'), ban('123'),
        ],
        payment: [tra('p1', '1', 'cash', 300 * k), tra('p2', '1', 'bank_transfer', 400 * k, 'CK-1'), tra('p3', '1', 'credit', 300 * k), tra('p4', '4', 'cash', 600 * k, 'TTHD-KV'), tra('p5', '4', 'bank_transfer', 400 * k, 'TT0009'), tra('p12', '12', 'cash', 5 * k), tra('p123', '123', 'cash', 6 * k)],
        phieuThuKV: [{ ma: 'TT0009', ngay: luc('12-20') }],
        cashReceipt: [
            { id: 'c5', reference: 'MISA-HD5', amount: 1000 * k, date: luc('12-03'), receivedVia: 'Chuyển khoản', status: 'active' }, { id: 'c5h', reference: 'MISA-HD5', amount: 7, date: luc('12-03'), receivedVia: 'Tiền mặt', status: 'cancelled' },
            { id: 'cx', reference: 'MISA-HD55', amount: 9, date: luc('12-03'), receivedVia: 'Tiền mặt', status: 'active' },
        ],
        journalEntry: [
            ...['SALE-HD-1', 'COGS-HD-1', 'COLLECT-HD-1'].map(r => buc(r)), buc('COLLECT-HD-1-p2', { createdAt: luc('12-15') }), ...['SALE-HD-12', 'VOID-SALE-HD-12', 'REV-COGS-HD-12', 'COLLECT-HD-12-p12', 'VOID-COLLECT-HD-12-p12', 'ADJ-SALE-HD-12'].map(r => buc(r)),
            ...['SALE-HD-123', 'COLLECT-HD-123-p123', 'COLLECT-HD-123'].map(r => buc(r)), buc('RET-HD-12'),
        ],
        inventoryTransaction: [the('k1', 'HD-1'), the('k2', 'HD-12', { quantity: -2 }), the('k3', 'HD-123'), the('k4', 'HD-1', { type: 'void', quantity: 1, createdAt: luc('12-05') })],
        misaPushItem: [{ id: 'm1', loai: 'banhang', localId: '4', refNo: 'HD-KV', trangThai: 'misa_bao_loi', loi: 'x'.repeat(500), guiLuc: luc('12-02') }, { id: 'm2', loai: 'doituong', localId: '1', trangThai: 'da_gui', guiLuc: luc('12-02') }],
        shippingOrder: [{ id: 'g1', code: 'VC-1', transactionId: '1', status: 'delivered', driverName: 'Tài xế thử', carrier: 'self', trackingNumber: null, cod: 50 * k, deliveredDate: luc('12-02'), createdAt: luc('12-01') }, { id: 'g2', code: 'VC-2', transactionId: '12', status: 'preparing', createdAt: luc('12-01') }],
        repair: [{ id: 'r1', code: 'RP-1', status: 'returned', transactionId: '1', soldReceiptNumber: 'HD-1', createdAt: luc('11-30') }, { id: 'r2', code: 'RP-2', status: 'received', transactionId: null, soldReceiptNumber: 'HD-12', createdAt: luc('11-30') }],
    }
    const kq = moKho(quay), q1 = await xem(kq, '1'), q2 = await xem(kq, '2'), q3 = await xem(kq, '3'), q4 = await xem(kq, '4'), q5 = await xem(kq, '5'), q6 = await xem(kq, '6'), q12 = await xem(kq, '12')
    dung('từng lần trả, không kể phần ghi nợ; lần trả nợ sau mang đúng ngày trả', q1.tien.loai === 'quay' && q1.tien.lan.map((l: O) => `${l.tien}/${l.cach}/${+l.luc === +luc('12-01') ? 'ngày bán' : +l.luc === +luc('12-15') ? '15-12' : l.luc}/${l.traSau}`).join() === `${300 * k}/tien-mat/ngày bán/false,${400 * k}/chuyen-khoan/15-12/true`, q1.tien)
    dung('phiếu thu riêng của KiotViet: đúng ngày thu, mẩu thu lúc bán thì ở ngày bán', q4.tien.lan.map((l: O) => `${l.so}/${+l.luc === +luc('12-20')}/${l.traSau}`).join() === 'TTHD-KV/false/false,TT0009/true/true', q4.tien)
    const q2b = await xem(kq, '2b')
    dung('không có dòng trả tiền ⇒ lấy số đã thu trừ tiền thối', q2.tien.lan.length === 1 && q2.tien.lan[0].tien === 1000 * k && q2.tien.lan[0].so === null && q2b.tien.lan[0].tien === 900 * k, [q2.tien, q2b.tien])
    dung('bán nợ chưa trả đồng nào ⇒ không có lần thu, không suy ra «đã thu»', q3.tien.lan.length === 0 && !q3.khongDocDuoc.length, q3.tien)
    dung('sổ gương MISA: tiền ở phiếu thu mang số chứng từ, bỏ phiếu đã huỷ và phiếu của chứng từ khác', q5.tien.lan.length === 1 && q5.tien.lan[0].tien === 1000 * k && q5.tien.lan[0].cach === 'chuyen-khoan' && +q5.tien.lan[0].luc === +luc('12-03') && !q6.tien.lan.length, [q5.tien, q6.tien])
    dung('phiếu bán trực tiếp không có đơn sàn', q1.donSan === null && q1.tien.daQuyetToan === null)

    console.log('── 3. Thẻ kho, bút toán, MISA, giao hàng, sửa chữa')
    dung('thẻ kho: đúng dòng của phiếu, theo thứ tự thời gian', q1.theKho.map((t: O) => `${t.id}:${t.soLuong}`).join() === 'k1:-1,k4:1' && q12.theKho.length === 1, q1.theKho)
    dung('bút toán: đủ bút gốc, bút đảo, bút sửa, tiền trả từng lần; KHÔNG lẫn phiếu HD-123', so(q12.butToan) === 'ADJ-SALE-HD-12,COLLECT-HD-12-p12,REV-COGS-HD-12,SALE-HD-12,VOID-COLLECT-HD-12-p12,VOID-SALE-HD-12', q12.butToan)
    dung('bút toán của phiếu HD-1 cũng không lẫn HD-12 hay HD-123', so(q1.butToan) === 'COGS-HD-1,COLLECT-HD-1,COLLECT-HD-1-p2,SALE-HD-1', q1.butToan)
    dung('dòng đảo được đánh dấu', q12.butToan.filter((b: O) => b.dao).length === 3)
    dung('đề nghị bên MISA: đúng chứng từ bán, lời báo lỗi cắt ngắn; đề nghị loại khác không tính', q4.misa?.trangThai === 'misa_bao_loi' && q4.misa.so === 'HD-KV' && q4.misa.loi.length === 200 && q1.misa === null, [q4.misa, q1.misa])
    dung('phiếu giao hàng của đúng phiếu này', so(q1.giaoHang) === 'VC-1' && q1.giaoHang[0].nguoiGiao === 'Tài xế thử' && q1.giaoHang[0].thuHo === 50 * k && +q1.giaoHang[0].giaoLuc === +luc('12-02') && so(q12.giaoHang) === 'VC-2', q1.giaoHang)
    dung('phiếu sửa chữa thu tiền bằng phiếu này, kể cả khi chỉ ghi số phiếu', so(q1.suaChua) === 'RP-1' && so(q12.suaChua) === 'RP-2' && !q2.suaChua.length, [q1.suaChua, q12.suaChua])

    console.log('── 4. Hoá đơn')
    const to = (id: string, cua: string, them: O = {}) => ({ id, transactionId: cua, status: 'SENT', invoiceType: 'SALE', invoiceNumber: id, replacedByInvoiceId: null, createdAt: luc('12-02'), ...them })
    const hd = { transaction: [ban('1'), ban('2', { status: 'voided' }), ban('3', { vatInvoiceNumber: ' 000777 ' }), ban('4', { status: 'voided' }), ban('5', { status: 'voided' }), ban('6')], eInvoice: [to('h1', '1'), to('h4', '4', { status: 'ERROR', errorMessage: 'lỗi' }), to('h5', '5', { replacedByInvoiceId: 'hx' })], eInvoiceConfig: [{ id: 'cf', active: true, provider: 'vnpt', serialNo: 'C26T' }] }
    const kh = moKho(hd), ly = async (id: string) => (await xem(kh, id)).chuaHoaDon?.ma ?? null
    const cacLy = [await ly('1'), await ly('2'), await ly('3'), await ly('4'), await ly('5'), await ly('6')]
    dung('có tờ còn hiệu lực hoặc số gõ tay ⇒ không nói lý do; chưa có, chỉ có tờ lỗi, tờ đã bị thay ⇒ nói', cacLy.join() === ',phieu_huy,,phieu_huy,phieu_huy,lap_tay', cacLy)
    const khongDung = await xem(moKho({ transaction: [ban('1')] }), '1'), chuaBang = await xem(moKho({ transaction: [ban('1')] }, { thieuBang: ['EInvoice'] }), '1')
    dung('cửa hàng không dùng hoá đơn điện tử ở Kengi ⇒ nói vậy, không phải lỗi', [khongDung, chuaBang].every(x => x.chuaHoaDon?.ma === 'khong_dung' && !x.khongDocDuoc.length), [khongDung.chuaHoaDon, chuaBang.chuaHoaDon])

    console.log('── 5. Đọc hỏng không được thành «chưa có»')
    const hongTung: [string, string, string[], string?][] = [
        ['inventoryTransaction', 'theKho', []], ['journalEntry', 'butToan', ['tien']], ['misaPushItem', 'misa', []], ['shippingOrder', 'giaoHang', []], ['repair', 'suaChua', []], ['eInvoice', 'hoaDon', [], 'chuaHoaDon'], ['eInvoiceConfig', 'hoaDon', [], 'chuaHoaDon'],
    ]
    for (const [bang, phan, kem, khoa] of hongTung) {
        const r = await goi(moKho(quay, { dut: [bang] }), '1')
        const nen = [phan, ...kem].sort().join()
        dung(`đọc ${bang} hỏng ⇒ phần «${phan}» là null và có tên, các phần khác vẫn ra, có ghi nhật ký`, r.ma === 200 && r.d[khoa ?? phan] === null && [...r.d.khongDocDuoc].sort().join() === nen && (phan === 'theKho' || r.d.theKho?.length === 2) && r.nhat.length === 1 + kem.length && r.nhat.every(x => x.includes('HD-1')), r)
    }
    const coCauHinh = { ...san, eInvoiceConfig: [{ id: 'cf', active: true }] }, donCon = await xem(moKho(coCauHinh), 's3'), donHong = await xem(moKho(coCauHinh, { dut: ['onlineOrder'] }), 's3')
    dung('đơn đã dọn thật ⇒ lý do chưa có hoá đơn là đơn đã dọn', donCon.chuaHoaDon?.ma === 'da_don', donCon.chuaHoaDon)
    dung('đọc đơn sàn hỏng ⇒ không kết luận «đơn đã dọn», không nói tiền sàn, không đoán lý do chưa có hoá đơn', donHong.donSan === null && donHong.tien === null && donHong.chuaHoaDon === null && ['donSan', 'hoaDon', 'tien'].every(x => donHong.khongDocDuoc.includes(x)) && donHong.theKho?.length === 0, donHong)
    const phiHong = await xem(moKho(san, { dut: ['PhiSanDon'] }), 's3'), kvHong = await xem(moKho(quay, { dut: ['PhieuThuKV'] }), '4')
    dung('đọc bảng giữ phí hỏng, bảng phiếu thu KiotViet hỏng ⇒ phần tiền là «không đọc được»', [phiHong, kvHong].every(x => x.tien === null && x.khongDocDuoc.join() === 'tien'), [phiHong.tien, kvHong.tien])
    const hoiBangHong = await xem(moKho(san, { dut: ['to_regclass'] }), 's3')
    dung('hỏi bảng có hay chưa mà hỏng ⇒ cũng là đọc hỏng, không coi như cửa hàng chưa có bảng', ['tien', 'misa', 'hoaDon'].every(x => hoiBangHong.khongDocDuoc.includes(x)), hoiBangHong.khongDocDuoc)
    const banHong = await goi(moKho(quay, { dut: ['transaction'] }), '1')
    dung('không đọc được phiếu bán ⇒ lỗi 500 có câu tiếng Việt, không lộ lỗi kỹ thuật', banHong.ma === 500 && /thử tải lại trang/.test(banHong.than.error) && !/terminated/.test(JSON.stringify(banHong.than)), banHong)

    console.log('── 6. Quyền')
    const tn = await xem(ks, 's1', nhanVien('thu-ngan')), online = await xem(ks, 's1', nhanVien('don-online')), kt = await xem(ks, 's1', nhanVien('ke-toan'))
    dung('thu ngân: biết sàn đã quyết toán nhưng KHÔNG thấy phí và thực nhận; vẫn thấy vận đơn, thẻ kho', tn.tien.daQuyetToan === true && tn.tien.quyetToan === null && tn.donSan.vanDon === 'VD-SPE-A1' && Array.isArray(tn.theKho), tn.tien)
    dung('người xem đơn online, kế toán ⇒ thấy số quyết toán', [online, kt].every(x => x.tien.quyetToan?.thucNhan === 870 * k))
    const tnKho = moKho(quay), tnQuay = await xem(tnKho, '1', nhanVien('thu-ngan'))
    dung('không có quyền thuế ⇒ không thấy bút toán, và biết là vì quyền chứ không phải chưa ghi sổ', tnQuay.butToan === null && tnQuay.xemButToan === false && !tnQuay.khongDocDuoc.length && q1.xemButToan === true, tnQuay)
    const tnMisa = await xem(tnKho, '4', nhanVien('thu-ngan')), ktMisa = await xem(tnKho, '4', nhanVien('ke-toan'))
    dung('đề nghị bên MISA cũng chỉ người xem được sổ mới thấy', tnMisa.misa === null && ktMisa.misa?.trangThai === 'misa_bao_loi', [tnMisa.misa, ktMisa.misa])
    const nhanh = { transaction: [ban('1', { branchId: 'cn2' })] }
    dung('phiếu của chi nhánh khác, mã lạ ⇒ 404', (await goi(moKho(nhanh), '1', nhanVien('thu-ngan', { isMainBranch: false }))).ma === 404 && (await goi(kq, 'khong-co')).ma === 404)
    dung('không có quyền xem phiếu bán ⇒ bị chặn', (await goi(moKho({ ...quay, user: [{ id: 'kho', permissions: '["inventory.view"]' }] }), '1', nhanVien('kho'))).ma === 403)

    console.log('── 7. Chỉ đọc, tệp đính kèm')
    dung('không một lệnh ghi nào', [ks, kq, kh, tnKho].every(x => x.goi.every(g => /\.(find|count|aggregate|groupBy)/.test(g)) && !x.cau.some(c => /^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER)/i.test(c))), kq.goi.filter(g => !/\.find/.test(g)))
    dung('kho tài liệu nhận tệp gắn vào phiếu bán', (LOAI_LIEN_KET as readonly string[]).includes('transaction'))

    console.log(`\n${loi ? `✗ HỎNG ${loi}/${tong}` : `✓ ĐẠT ${tong}/${tong}`}`)
    process.exit(loi ? 1 : 0)
}
chay().catch(e => { console.error('✗ Bộ kiểm hỏng:', e); process.exit(1) })
