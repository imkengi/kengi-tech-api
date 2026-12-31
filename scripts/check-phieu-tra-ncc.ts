/**
 * Bộ soát PHIẾU TRẢ HÀNG NHÀ CUNG CẤP — lập / huỷ / hoá đơn điều chỉnh / sổ sách / thuế (31/12/2026).
 *   npx tsx scripts/check-phieu-tra-ncc.ts
 *
 * Lỗi của bản cũ mà bộ này canh:
 *  · trả MỘT món là cả phiếu nhập đổi sang 'partial_return' ⇒ rớt khỏi bảng kê thuế, tồn kho thuế, lịch thanh toán NCC;
 *  · công nợ NCC, tiền NCC hoàn, sổ kế toán, thuế đầu vào không đổi đồng nào;
 *  · ghi rời từng lệnh ⇒ gãy giữa chừng là kho một đằng, phiếu một nẻo.
 *
 * Không DB: kho dữ liệu giả CÓ TRẠNG THÁI, cố ý khó tính như Postgres thật ở ba chỗ từng làm hỏng mã:
 *  · trong giao dịch mà một lệnh trùng khoá thì MỌI lệnh sau đều bị từ chối, kể cả khi lỗi đã bị `catch`;
 *  · updateMany với data rỗng trả count 0;
 *  · khối giao dịch ném lỗi thì dữ liệu quay về như cũ.
 * Số liệu là số giả tròn.
 */
import {
    chiaTruNo, coBangTraNcc, congPhieuTra, docHangTraNccTheoKy, docPhieuTraChoHoaDon, docPhieuTraThieuSo, docTruPhieuNhap,
    ghiHoaDonDieuChinh, huyPhieuTraNcc, lapKeHoachTra, lapPhieuTraNcc, tinhDongTraTheoPhieu, tongTruNoChungNcc,
} from '../src/lib/traHangNcc'
import { butToanTraNcc } from '../src/lib/autoJournalPurchase'
import { bangKeMuaVao } from '../src/lib/bangKeGtgt'
import { ngayVN } from '../src/lib/vnTime'
import importRouter from '../src/routes/importReceipts'
import inventoryRouter from '../src/routes/inventory'

let loi = 0, tong = 0
const dung = (ten: string, ok: unknown, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet)?.slice(0, 600) : ''}`)
}

/* ─── Kho dữ liệu giả ─── */
const NGOAI: Record<string, Record<string, [string, string, string]>> = {   // bảng → quan hệ → [bảng kia, khoá ở đây, khoá bên kia]
    importReceipt: { items: ['importReceiptItem', 'id', 'receiptId'] },
    supplierReturn: { items: ['supplierReturnItem', 'id', 'returnId'] },
    importReceiptItem: { receipt: ['importReceipt', 'receiptId', 'id'] },
}
const DUY_NHAT: Record<string, string[]> = { journalEntry: ['reference'], supplierReturn: ['code', 'maLenh'] }
interface TuyChon { chanSo?: RegExp; khoaSo?: string; chuaCoBang?: boolean }

function taoDb(goc: Record<string, any[]>, tc: TuyChon = {}) {
    let bang: Record<string, any[]> = structuredClone(goc)
    let trongTx = false, hong = false, stt = 0
    const lay = (t: string) => (bang[t] ||= [])
    const noi = (t: string, o: any, q: string) => { const [kia, day, ben] = NGOAI[t][q]; return lay(kia).filter(x => x[ben] === o[day]) }
    const khop = (t: string, o: any, w: any): boolean => !w || Object.entries(w).every(([k, v]: [string, any]) => {
        if (v === undefined) return true
        if (k === 'OR') return v.some((x: any) => khop(t, o, x))
        if (k === 'AND') return [].concat(v).every((x: any) => khop(t, o, x))
        if (NGOAI[t]?.[k]) { const ds = noi(t, o, k), kia = NGOAI[t][k][0]; return v.some ? ds.some(x => khop(kia, x, v.some)) : ds.some(x => khop(kia, x, v)) }
        const x = o[k] ?? null
        if (v === null || typeof v !== 'object' || v instanceof Date) return x instanceof Date && v instanceof Date ? +x === +v : x === v
        return Object.entries(v).every(([p, c]: [string, any]) => p === 'in' ? c.includes(x) : p === 'notIn' ? !c.includes(x) : p === 'not' ? x !== c
            : p === 'gt' ? x !== null && x > c : p === 'gte' ? x !== null && x >= c : p === 'lt' ? x !== null && x < c : p === 'lte' ? x !== null && x <= c
                : p === 'contains' ? String(x ?? '').includes(c) : p === 'startsWith' ? String(x ?? '').startsWith(c) : p === 'endsWith' ? String(x ?? '').endsWith(c) : p === 'mode' ? true : x === c)
    })
    const ra = (t: string, o: any, a: any = {}): any => {
        if (!o) return null
        const chon = a.select || null, kem = a.include || Object.fromEntries(Object.entries(a.select || {}).filter(([k]) => NGOAI[t]?.[k]))
        const kq: any = chon ? Object.fromEntries(Object.keys(chon).filter(k => chon[k] && !NGOAI[t]?.[k]).map(k => [k, o[k] ?? null])) : { ...o }
        for (const [q, c] of Object.entries(kem || {})) if (c) { const ds = noi(t, o, q).map(x => ra(NGOAI[t][q][0], x, typeof c === 'object' ? c : {})); kq[q] = q === 'items' ? ds : ds[0] ?? null }
        return structuredClone(kq)
    }
    const ap = (o: any, data: any) => { for (const [k, v] of Object.entries(data || {}) as any) if (v !== undefined) o[k] = v && typeof v === 'object' && 'increment' in v ? (o[k] || 0) + v.increment : v && typeof v === 'object' && 'decrement' in v ? (o[k] || 0) - v.decrement : v }
    const tao = (t: string, data: any): any => {
        for (const k of DUY_NHAT[t] || []) if (data[k] != null && lay(t).some(x => x[k] === data[k])) { hong = trongTx; throw Object.assign(new Error(`Unique constraint failed: ${k}`), { code: 'P2002' }) }
        if (t === 'journalEntry' && tc.chanSo?.test(data.reference)) { hong = trongTx; throw new Error('mất kết nối') }
        const o: any = { id: `${t}-${++stt}`, createdAt: new Date(Date.now() + stt), updatedAt: new Date(), ...(t === 'supplierReturn' ? { status: 'completed', hdDieuChinhSo: null } : {}), ...(t === 'cashReceipt' ? { status: 'active' } : {}) }
        for (const [k, v] of Object.entries(data) as any) if (NGOAI[t]?.[k]) for (const c of v.create) tao(NGOAI[t][k][0], { ...c, [NGOAI[t][k][2]]: o.id }); else o[k] = v ?? null
        lay(t).push(o); return o
    }
    const loc = (t: string, a: any = {}) => {
        let ds = lay(t).filter(o => khop(t, o, a.where))
        for (const s of [].concat(a.orderBy || []).reverse() as any[]) for (const [k, c] of Object.entries(s)) if (typeof c === 'string') ds = [...ds].sort((x, y) => (x[k] < y[k] ? -1 : x[k] > y[k] ? 1 : 0) * (c === 'desc' ? -1 : 1))
        if (a.cursor) ds = ds.slice(ds.findIndex(o => khop(t, o, a.cursor)))
        return ds.slice(a.skip || 0, a.take ? (a.skip || 0) + a.take : undefined)
    }
    const lenh = (t: string): Record<string, (a?: any) => any> => ({
        findMany: a => loc(t, a).map(o => ra(t, o, a)), findFirst: a => ra(t, loc(t, a)[0], a), findUnique: a => ra(t, loc(t, a)[0], a), count: a => loc(t, a).length,
        create: a => ra(t, tao(t, a.data), a),
        update: a => { const o = loc(t, a)[0]; if (!o) throw Object.assign(new Error('Record not found'), { code: 'P2025' }); ap(o, a.data); return ra(t, o, a) },
        updateMany: a => { if (!Object.keys(a.data || {}).length) return { count: 0 }; const ds = loc(t, a); ds.forEach(o => ap(o, a.data)); return { count: ds.length } },
        deleteMany: a => { const ds = new Set(loc(t, a)); bang[t] = lay(t).filter(o => !ds.has(o)); return { count: ds.size } },
        upsert: a => { const k: any = Object.values(a.where)[0], o = lay(t).find(x => khop(t, x, typeof k === 'object' ? k : a.where)); if (o) { ap(o, a.update); return ra(t, o) } return ra(t, tao(t, a.create)) },
        aggregate: a => ({ _sum: Object.fromEntries(Object.keys(a._sum || {}).map(k => [k, loc(t, a).reduce((s, o) => s + (o[k] || 0), 0)])) }),
        groupBy: a => { const m = new Map<any, any>(); for (const o of loc(t, a)) { const k = o[a.by[0]], c = m.get(k) || { [a.by[0]]: k, _sum: {} }; for (const f of Object.keys(a._sum || {})) c._sum[f] = (c._sum[f] || 0) + (o[f] || 0); m.set(k, c) } return [...m.values()] },
    })
    const sql = (cau: string, ...ts: any[]) => {
        if (/to_regclass/.test(cau)) return [{ co: !tc.chuaCoBang }]
        if (/UPDATE "ImportReceiptItem"/.test(cau)) { const o = lay('importReceiptItem').find(x => x.id === ts[0]); if (!o || o.returnedQuantity + ts[1] > o.quantity) return []; o.returnedQuantity += ts[1]; return [{ id: o.id }] }
        if (/is_called/.test(cau)) return [{ is_called: true }]
        if (/nextval/i.test(cau)) { stt++; return [{ n: stt, nextval: stt }] }
        return [{ ok: 1 }]
    }
    const client: any = new Proxy({}, {
        get: (_o, t: string) => {
            if (t === 'then') return undefined
            const boc = (f: (...a: any[]) => any) => async (...a: any[]) => { if (hong) throw new Error('current transaction is aborted, commands ignored until end of transaction block'); return f(...a) }
            if (t === '$queryRawUnsafe') return boc(sql)
            if (t === '$executeRawUnsafe') return boc(() => 0)
            if (t === '$transaction') return async (fn: any) => {
                const anh = structuredClone(bang); trongTx = true; hong = false
                try { const kq = await fn(client); if (hong) throw new Error('giao dịch đã hỏng mà mã vẫn đi tiếp'); return kq } catch (e) { bang = anh; throw e } finally { trongTx = false; hong = false }
            }
            if (t === 'periodLock') return { findFirst: async () => tc.khoaSo ? { lockDate: tc.khoaSo, periodType: 'month', isActive: true, branchId: null, createdAt: new Date() } : null }
            const l = lenh(t); return Object.fromEntries(Object.entries(l).map(([k, f]) => [k, boc(f)]))
        },
    })
    return { db: client, lay, anh: () => JSON.stringify(Object.fromEntries(Object.entries(bang).filter(([t, ds]) => t !== 'auditLog' && ds.length))), tc }
}

/* ─── Cửa hàng mẫu: P1 = 10 A × 100.000 + 5 B × 200.000, VAT 10%, chưa trả tiền ─── */
const N = new Date(Date.now() - 5 * 86400e3)
const dongNhap = (id: string, receiptId: string, productId: string, quantity: number, costPrice: number, them: any = {}) => ({ id, receiptId, productId, productName: `Hàng ${productId}`, productSku: productId.toUpperCase(), quantity, returnedQuantity: 0, costPrice, discount: 0, total: quantity * costPrice, ...them })
const phieuNhap = (id: string, them: any = {}) => ({ id, code: `NH-${id}`, status: 'completed', supplierId: 'ncc', supplierName: 'NCC Thử', branchId: 'cn', totalCost: 2_000_000, vatAmount: 200_000, shippingFee: 0, importTax: 0, otherFees: 0, totalDiscount: 0, hasVatInvoice: true, vatInvoiceNo: `HD-${id}`, paidAmount: 0, paymentStatus: 'unpaid', transactionDate: N, createdAt: N, updatedAt: N, ...them })
const CUA_HANG = (o: { loaiHinh?: string; giaVon?: string; phieu?: any; them?: Record<string, any[]> } = {}) => ({
    storeSettings: [{ id: 'default', businessType: o.loaiHinh || 'company', costPriceMethod: o.giaVon || 'average' }],
    branch: [{ id: 'cn', isMainBranch: true }], supplier: [{ id: 'ncc', name: 'NCC Thử', payable: 0, taxCode: '0000000001' }],
    warehouse: [{ id: 'k1', type: 'main', isDefault: true, isActive: true, branchId: 'cn' }, { id: 'k2', type: 'damaged', isActive: true, branchId: 'cn' }],
    product: [{ id: 'a', name: 'Hàng a', sku: 'A', stock: 10, costPrice: 100_000, productType: 'goods' }, { id: 'b', name: 'Hàng b', sku: 'B', stock: 5, costPrice: 200_000, productType: 'goods' }],
    warehouseStock: [{ id: 't1', warehouseId: 'k1', productId: 'a', quantity: 10 }, { id: 't2', warehouseId: 'k1', productId: 'b', quantity: 5 }],
    importReceipt: [phieuNhap('p1', o.phieu)], importReceiptItem: [dongNhap('i1', 'p1', 'a', 10, 100_000), dongNhap('i2', 'p1', 'b', 5, 200_000)],
    bankAccount: [{ id: 'tk' }], user: [{ id: 'u1', name: 'Thủ Kho' }], ...(o.them || {}),
})
const NGUOI = { userId: 'u1', userName: 'Thủ Kho' }
const lap = (t: ReturnType<typeof taoDb>, v: any) => lapPhieuTraNcc(t.db, { branchId: 'cn', ...NGUOI, receiptId: 'p1', ...v })
const hong = async (f: () => Promise<any>) => { try { await f(); return null } catch (e: any) { return e } }
const du = (t: ReturnType<typeof taoDb>, tk: string) => t.lay('journalEntry').reduce((s, j) => s + (j.debitAccount === tk ? j.amount : 0) - (j.creditAccount === tk ? j.amount : 0), 0)
const but = (t: ReturnType<typeof taoDb>) => t.lay('journalEntry').map(j => `${String(j.reference).split('-')[0]}:${j.debitAccount}/${j.creditAccount}:${j.amount}`).join(' ')

async function main() {
    const TANG = phieuNhap('x', { totalCost: 100_000, vatAmount: 10_000 }) as any
    console.log('\n▶ Tính tiền')
    {
        const it = dongNhap('i', 'x', 'a', 3, 33_333, { total: 100_000 })
        const ba = [0, 1, 2].map(da => tinhDongTraTheoPhieu(TANG, { ...it, returnedQuantity: da }, 1, null, false))
        dung('trả lẻ 3 lần: tiền hàng cộng lại đúng 100.000, giá trị kho đúng 110.000 (hộ: gồm thuế)', ba.reduce((s, d) => s + d.total, 0) === 100_000 && ba.reduce((s, d) => s + d.giaTriKho, 0) === 110_000, ba)
        const c = tinhDongTraTheoPhieu(TANG, it, 3, null, true)
        dung('công ty: giá trị kho KHÔNG gồm thuế', c.giaTriKho === 100_000 && c.tienThue === 10_000, c)
        dung('màn hình gửi giá làm tròn (lệch dưới 1đ) ⇒ vẫn lấy đúng thành tiền dòng', tinhDongTraTheoPhieu(TANG, it, 3, 33_333, true).total === 100_000)
        const g = tinhDongTraTheoPhieu({ ...TANG, totalDiscount: 20_000, shippingFee: 5_000 }, it, 3, null, true), t = congPhieuTra([g], 0)
        dung('giảm giá cả phiếu và phí chở: NCC trả lại 90.000 (gồm thuế), giá trị kho 85.000', t.tongTien === 90_000 && t.giaTriKho === 85_000 && t.truNo === 100_000, t)
        dung('hoàn một nửa ⇒ trừ nợ nửa tiền hàng; hoàn đủ ⇒ không trừ nợ', congPhieuTra([c], 55_000).truNo === 50_000 && congPhieuTra([c], 110_000).truNo === 0)
        dung('hàng tặng 0đ ⇒ mọi số bằng 0', congPhieuTra([tinhDongTraTheoPhieu(TANG, { ...it, total: 0, costPrice: 0 }, 1, null, true)], 0).tongTien === 0)
        dung('trừ nợ: vào phiếu trước, dư xuống nợ chung, không treo 1đ', JSON.stringify([chiaTruNo(300, 1000), chiaTruNo(1500, 1000), chiaTruNo(1001, 1000), chiaTruNo(999, 1000), chiaTruNo(500, 0), chiaTruNo(0, 9)].map(x => [x.truPhieu, x.truNoChung])) === '[[300,0],[1000,500],[1000,0],[1000,0],[0,500],[0,0]]')
        const r = (o: any) => butToanTraNcc({ code: 'T', ngayTra: N, tienHang: 100, giamGiaPhieu: 0, tienThue: 10, giaTriKho: 100, hoanTien: 0, ...o } as any, o.kt !== false).map(b => `${b.no[0]}/${b.co[0]}:${b.amount}`).join(' ')
        dung('sổ: đúng giá ⇒ chỉ 331/156', r({}) === '331/156:100', r({}))
        dung('sổ: NCC trả thấp hơn ⇒ phần lỗ 632/156; cao hơn ⇒ 331/632', r({ tienHang: 70 }) === '331/156:70 632/156:30' && r({ giaTriKho: 60 }) === '331/156:60 331/632:40', [r({ tienHang: 70 }), r({ giaTriKho: 60 })])
        dung('sổ: hộ kinh doanh ⇒ thuế đi cùng giá hàng, không có 1331', r({ kt: false, giaTriKho: 110, hdDieuChinhSo: '1', hdDieuChinhNgay: N, hdDieuChinhThue: 10 }) === '331/156:110')
        dung('sổ: thuế đầu vào CHỈ giảm khi có hoá đơn điều chỉnh', !r({}).includes('1331') && r({ hdDieuChinhSo: '1', hdDieuChinhNgay: N, hdDieuChinhThue: 10 }).endsWith('331/1331:10'))
        const veSau = butToanTraNcc({ code: 'T', ngayTra: new Date('2026-08-30T03:00:00Z'), tienHang: 100, giamGiaPhieu: 0, tienThue: 10, giaTriKho: 100, hoanTien: 0, hdDieuChinhSo: '1', hdDieuChinhNgay: new Date('2026-09-01T18:00:00Z'), hdDieuChinhThue: 10 } as any, true)
        dung('sổ: hàng ghi theo NGÀY TRẢ, thuế ghi theo NGÀY HOÁ ĐƠN điều chỉnh (giờ Việt Nam)', veSau.map(b => b.date).join() === '2026-08-30,2026-09-02', veSau)
        dung('sổ: tiền hoàn vào 111 hoặc 112', r({ hoanTien: 50, hoanBang: 'cash' }).endsWith('111/331:50') && r({ hoanTien: 50, hoanBang: 'bank' }).endsWith('112/331:50'))
    }

    console.log('\n▶ Lập phiếu')
    {
        const t = taoDb(CUA_HANG()), goc = t.anh()
        const kh = await lapKeHoachTra(t.db, { receiptId: 'p1', items: [{ receiptItemId: 'i1', quantity: 2 }], branchId: 'cn', ...NGUOI }, true)
        dung('xem trước: đủ số, không ghi gì', kh.tongTien === 220_000 && kh.truPhieu === 200_000 && t.anh() === goc, kh)
        const { phieu } = await lap(t, { items: [{ receiptItemId: 'i1', quantity: 2 }], maLenh: 'L1' }), n = t.lay('importReceipt')[0]
        dung('phiếu nhập GIỮ completed (không rớt khỏi thuế, lịch thanh toán)', n.status === 'completed')
        dung('nợ phiếu giảm 200.000, dòng hàng ghi đã trả 2', n.paidAmount === 200_000 && n.paymentStatus === 'partial' && t.lay('importReceiptItem')[0].returnedQuantity === 2, n)
        dung('tồn 8 và kho main 8', t.lay('product')[0].stock === 8 && t.lay('warehouseStock')[0].quantity === 8)
        const tk = t.lay('inventoryTransaction')[0]
        dung('thẻ kho: export −2, import_return, note = số phiếu, referenceId = phiếu nhập', tk.type === 'export' && tk.quantity === -2 && tk.referenceType === 'import_return' && tk.note === phieu.code && tk.referenceId === 'NH-p1', tk)
        dung('sổ: 331/156 200.000', but(t) === 'TRANCC:331/156:200000', but(t))
        const sau = t.anh(), l2 = await lap(t, { items: [{ receiptItemId: 'i1', quantity: 2 }], maLenh: 'L1' })
        dung('bấm hai lần cùng mã lệnh ⇒ trả phiếu cũ, không ghi thêm', l2.daGhiTruoc && l2.phieu.id === phieu.id && t.anh() === sau)
        const e = await hong(() => lap(t, { items: [{ receiptItemId: 'i1', quantity: 9 }] }))
        dung('trả quá số còn lại ⇒ 400, không ghi', e?.status === 400 && /chỉ còn trả được 8/.test(e.message) && t.anh() === sau, e?.message)
        const e2 = await hong(() => lap(t, { items: [{ receiptItemId: 'i1', quantity: 1, unitPrice: 150_000 }] }))
        dung('giá trả cao hơn giá nhập ⇒ 400, không ghi', e2?.status === 400 && t.anh() === sau, e2?.message)
        const e3 = await hong(() => lap(t, { items: [{ receiptItemId: 'i1', quantity: 1 }], hoanTien: 111_000 }))
        dung('hoàn nhiều hơn giá trị trả ⇒ 400, không ghi', e3?.status === 400 && t.anh() === sau, e3?.message)
        dung('số tiền hàng trả cấn vào phiếu đọc lại được (để tách khỏi tiền đã trả)', (await docTruPhieuNhap(t.db, ['p1'])).get('p1') === 200_000 && (await docTruPhieuNhap(t.db)).size === 1)
    }
    {
        const t = taoDb(CUA_HANG()), { phieu } = await lap(t, { items: [{ receiptItemId: 'i1', quantity: 1 }], hoanDu: true }), c = t.lay('cashReceipt')[0]
        dung('NCC hoàn ĐỦ tiền mặt ⇒ phiếu thu 110.000, không trừ nợ', phieu.hoanTien === 110_000 && phieu.truPhieu === 0 && c.amount === 110_000 && c.category === 'refund' && c.reference === phieu.code && t.lay('importReceipt')[0].paidAmount === 0, [phieu, c])
        dung('sổ 111 tăng 110.000', du(t, '111') === 110_000 && du(t, '156') === -100_000, but(t))
        const p2 = (await lap(t, { items: [{ receiptItemId: 'i2', quantity: 1 }], hoanTien: 110_000, hoanBang: 'bank', bankAccountId: 'tk' })).phieu
        dung('hoàn một nửa qua ngân hàng ⇒ dòng sao kê + trừ nợ nửa kia', p2.hoanBang === 'bank' && p2.truPhieu === 100_000 && t.lay('bankTransaction')[0].amount === 110_000 && t.lay('bankTransaction')[0].type === 'credit' && du(t, '112') === 110_000, [p2, but(t)])
    }
    {
        const t = taoDb(CUA_HANG({ phieu: { paidAmount: 1_900_000, paymentStatus: 'partial' } })), { phieu } = await lap(t, { items: [{ receiptItemId: 'i1', quantity: 10 }, { receiptItemId: 'i2', quantity: 5 }] })
        dung('trả HẾT khi đã trả gần đủ tiền: 100.000 cấn phiếu, 1.900.000 thành NCC nợ lại', phieu.truPhieu === 100_000 && phieu.truNoChung === 1_900_000 && t.lay('supplier')[0].payable === -1_900_000 && t.lay('importReceipt')[0].paymentStatus === 'paid' && t.lay('importReceipt')[0].status === 'completed', phieu)
        dung('phần trừ nợ chung cộng ra được cho đối chiếu 331', await tongTruNoChungNcc(t.db) === 1_900_000)
    }
    {
        const t = taoDb(CUA_HANG({ phieu: { supplierId: null, paidAmount: 2_000_000, paymentStatus: 'paid' } })), goc = t.anh(), e = await hong(() => lap(t, { items: [{ receiptItemId: 'i1', quantity: 1 }] }))
        dung('phiếu đã trả đủ mà không gắn NCC ⇒ không biết trừ nợ ai ⇒ 400, không ghi', e?.code === 'THIEU_NCC' && t.anh() === goc, e?.message)
        dung('… nhận lại đủ tiền thì lập được', (await lap(t, { items: [{ receiptItemId: 'i1', quantity: 1 }], hoanDu: true })).phieu.hoanTien === 110_000)
    }
    {
        const t = taoDb(CUA_HANG()); t.lay('product')[0].stock = 1; t.lay('warehouseStock')[0].quantity = 1
        const goc = t.anh(), e = await hong(() => lap(t, { items: [{ receiptItemId: 'i1', quantity: 3 }] }))
        dung('sổ kho không đủ ⇒ 409 kèm danh sách mã, không ghi', e?.code === 'AM_KHO' && e.them.amKho[0].ton === 1 && t.anh() === goc, e)
        await lap(t, { items: [{ receiptItemId: 'i1', quantity: 3 }], dongYAmKho: true }); dung('xác nhận hàng có thật ⇒ ghi, tồn −2', t.lay('product')[0].stock === -2)
    }
    {
        const t = taoDb(CUA_HANG({ them: { importReceipt: [phieuNhap('p1'), phieuNhap('p2', { totalCost: 90_000, vatAmount: 0, transactionDate: new Date(Date.now() - 86400e3) })], importReceiptItem: [dongNhap('i1', 'p1', 'a', 10, 100_000), dongNhap('j1', 'p2', 'a', 1, 90_000)] } }))
        const { phieu, keHoach } = await lap(t, { receiptId: null, supplierId: 'ncc', items: [{ productId: 'a', quantity: 3 }] })
        dung('trả tự do: nối về phiếu nhập MỚI trước, trừ nợ chung', phieu.tienHang === 290_000 && phieu.truNoChung === 290_000 && !phieu.receiptId && t.lay('importReceiptItem').map(i => i.returnedQuantity).join() === '2,1' && keHoach?.khongRaPhieu === 0, phieu)
    }
    for (const [ten, them, mau] of [['KiotViet đang giữ kho', { kiotVietConfig: [{ id: 'default', enabled: true }] }, /KiotViet/], ['cửa hàng chép sổ MISA', { importReceipt: [phieuNhap('p1'), phieuNhap('m', { code: 'MISA-1' })] }, /MISA/]] as any) {
        const t = taoDb(CUA_HANG({ them })), goc = t.anh(), e = await hong(() => lap(t, { items: [{ receiptItemId: 'i1', quantity: 1 }] }))
        dung(`${ten} ⇒ 409 kèm hướng dẫn, không ghi`, e?.status === 409 && e.code === 'KHO_DONG_BO' && mau.test(e.message) && t.anh() === goc, e?.message)
    }
    {
        const t = taoDb(CUA_HANG(), { khoaSo: ngayVN(new Date(Date.now() - 86400e3)) }), goc = t.anh(), e = await hong(() => lap(t, { items: [{ receiptItemId: 'i1', quantity: 1 }], ngayTra: new Date(Date.now() - 86400e3) }))
        dung('ngày trả nằm trong kỳ đã khoá sổ ⇒ 423, không ghi', e?.status === 423 && t.anh() === goc, e?.message)
        dung('ngày hôm nay thì vẫn trả được', (await lap(t, { items: [{ receiptItemId: 'i1', quantity: 1 }] })).phieu.status === 'completed')
    }
    {
        const t = taoDb(CUA_HANG(), { chanSo: /^TRANCCTHU-/ }), goc = t.anh(), e = await hong(() => lap(t, { items: [{ receiptItemId: 'i1', quantity: 1 }], hoanDu: true }))
        dung('một bút toán lưu hỏng ⇒ quay đầu CẢ phiếu: kho, nợ, phiếu thu y nguyên', !!e && t.anh() === goc, e?.message)
    }
    {
        const t = taoDb(CUA_HANG(), { chuaCoBang: true })
        dung('chưa nâng cấp bảng ⇒ đọc ra rỗng, lập thì 503', !(await coBangTraNcc(t.db)) && (await docTruPhieuNhap(t.db)).size === 0 && (await docPhieuTraChoHoaDon(t.db)).length === 0 && (await hong(() => lap(t, { items: [{ receiptItemId: 'i1', quantity: 1 }] })))?.status === 503)
    }

    console.log('\n▶ Huỷ phiếu + hoá đơn điều chỉnh')
    {
        const t = taoDb(CUA_HANG()), chup = () => JSON.stringify(['product', 'warehouseStock', 'importReceipt', 'importReceiptItem', 'supplier'].map(b => t.lay(b))), goc = chup()
        const { phieu } = await lap(t, { items: [{ receiptItemId: 'i1', quantity: 2 }] }), hd = (o: any) => ghiHoaDonDieuChinh(t.db, phieu.id, { ...NGUOI, ...o })
        dung('chưa có hoá đơn ⇒ nằm trong danh sách chờ', (await docPhieuTraChoHoaDon(t.db)).map(x => [x.code, x.giaTri, x.thue, !!x.id]).join() === [phieu.code, 200_000, 20_000, true].join())
        dung('thiếu ngày hoá đơn ⇒ 400', (await hong(() => hd({ so: 'DC1' })))?.status === 400)
        await hd({ so: 'DC1', kyHieu: 'C26TAA', ngay: new Date() }); dung('ghi hoá đơn ⇒ 331/1331 20.000, hết chờ', du(t, '1331') === -20_000 && !(await docPhieuTraChoHoaDon(t.db)).length, but(t))
        const soDong = t.lay('journalEntry').length; await hd({ so: 'DC1', kyHieu: 'C26TAA', ngay: new Date() }); dung('ghi lại y hệt ⇒ không thêm bút toán', t.lay('journalEntry').length === soDong)
        const bk = await bangKeMuaVao(t.db, { month: Number(ngayVN().slice(5, 7)), year: Number(ngayVN().slice(0, 4)) }), am = bk.rows.find((x: any) => x.kind === 'import-return') as any
        dung('bảng kê mua vào: dòng ÂM theo hoá đơn điều chỉnh', am?.goodsValue === -200_000 && am?.vatAmount === -20_000 && am?.invoiceNo === 'DC1', am)
        await hd({ so: 'DC1', kyHieu: 'C26TAA', ngay: new Date(), tienThue: -19_000 }); dung('sửa số thuế (gõ số âm như trên tờ hoá đơn) ⇒ đảo dòng cũ, ghi lại 19.000', du(t, '1331') === -19_000, but(t))
        const e = await hong(() => huyPhieuTraNcc(t.db, phieu.id, NGUOI)); dung('còn hoá đơn ⇒ không huỷ được', e?.code === 'CO_HOA_DON')
        await hd({ so: '' }); dung('bỏ hoá đơn ⇒ thuế về 0', du(t, '1331') === 0)
        const h = await hong(() => huyPhieuTraNcc(t.db, phieu.id, { ...NGUOI, lyDo: 'lập nhầm' })); dung('ghi hoá đơn → sửa → bỏ rồi HUỶ ⇒ huỷ được (không đảo hai lần một bút toán)', h === null, h?.message)
        dung('huỷ xong: tồn, giá vốn, nợ, dòng phiếu về như cũ; sổ 331/156 về 0', chup() === goc && du(t, '331') === 0 && du(t, '156') === 0, [but(t), chup().slice(0, 300)])
        dung('phiếu còn để tra: cancelled + lý do + thẻ kho có dòng trả lại', t.lay('supplierReturn')[0].status === 'cancelled' && t.lay('supplierReturn')[0].cancelReason === 'lập nhầm' && t.lay('inventoryTransaction').map(x => x.quantity).join() === '-2,2')
        dung('huỷ lần hai ⇒ 409', (await hong(() => huyPhieuTraNcc(t.db, phieu.id, NGUOI)))?.code === 'DA_HUY')
    }
    {
        const t = taoDb(CUA_HANG({ phieu: { paidAmount: 2_000_000, paymentStatus: 'paid' } })), a = (await lap(t, { items: [{ receiptItemId: 'i1', quantity: 1 }], hoanTien: 55_000 })).phieu
        await huyPhieuTraNcc(t.db, a.id, NGUOI)
        dung('huỷ phiếu có hoàn tiền + trừ nợ chung ⇒ phiếu thu huỷ, 111 về 0, nợ chung về 0', t.lay('cashReceipt')[0].status === 'cancelled' && du(t, '111') === 0 && t.lay('supplier')[0].payable === 0, [but(t), t.lay('supplier')[0]])
        dung('phiếu huỷ không còn tính vào phần đã trừ nợ', await tongTruNoChungNcc(t.db) === 0)
    }
    {
        const t = taoDb(CUA_HANG()), von = () => t.lay('product')[0].costPrice; t.lay('product')[0].costPrice = 120_000
        const a = (await lap(t, { items: [{ receiptItemId: 'i1', quantity: 2 }] })).phieu
        dung('giá vốn bình quân: rút 2 cái giá nhập 100.000 khỏi 10 cái giá 120.000 ⇒ 8 cái còn 125.000', von() === 125_000, von())
        await huyPhieuTraNcc(t.db, a.id, NGUOI)
        dung('… huỷ thì giá vốn về 120.000, phiếu nhập không còn tiền hàng trả cấn vào', von() === 120_000 && (await docTruPhieuNhap(t.db)).size === 0, von())
        const c = taoDb(CUA_HANG({ giaVon: 'fixed' })); c.lay('product')[0].costPrice = 120_000; await lap(c, { items: [{ receiptItemId: 'i1', quantity: 2 }] })
        dung('cửa hàng dùng giá vốn CỐ ĐỊNH ⇒ trả hàng không đổi giá vốn', c.lay('product')[0].costPrice === 120_000)
    }
    {
        const t = taoDb(CUA_HANG()), { phieu } = await lap(t, { items: [{ receiptItemId: 'i1', quantity: 1 }] }), sau = t.anh(); t.tc.chanSo = /^VOID-/
        const e = await hong(() => huyPhieuTraNcc(t.db, phieu.id, NGUOI)); dung('không đảo được sổ ⇒ KHÔNG huỷ nửa vời', !!e && t.anh() === sau, e?.message)
    }

    console.log('\n▶ Kho hư hỏng')
    {
        const lo = (id: string, conLai: number, nguon: string, i: number) => ({ id, warehouseId: 'k2', loai: 'nhap', productId: 'a', conLai, nguon, createdAt: new Date(2026, 0, i) })
        const t = taoDb(CUA_HANG({ them: { warehouseStock: [{ id: 't1', warehouseId: 'k1', productId: 'a', quantity: 4 }, { id: 't3', warehouseId: 'k2', productId: 'a', quantity: 6 }], damagedEntry: [lo('l1', 2, 'tu-kho', 1), lo('l2', 1, 'ngoai', 2), lo('l3', 3, 'tu-kho', 3)] } }))
        t.lay('product')[0].stock = 4
        const { phieu } = await lap(t, { nguonKho: 'kho-hu', items: [{ receiptItemId: 'i1', quantity: 4 }] }), con = () => t.lay('damagedEntry').filter(x => x.loai === 'nhap').map(x => x.conLai).join()
        dung('trừ đúng lô, cũ trước; kho chính và thẻ kho không đổi', con() === '0,0,2' && t.lay('product')[0].stock === 4 && t.lay('warehouseStock')[1].quantity === 2 && t.lay('inventoryTransaction').length === 0, con())
        dung('cái hàng khách trả không còn nằm trên 156 ⇒ phần đó giảm giá vốn 632', phieu.giaTriKho === 300_000 && du(t, '156') === -300_000 && du(t, '632') === -100_000 && du(t, '331') === 400_000, but(t))
        dung('quá số trong kho hư ⇒ 400', (await hong(() => lap(t, { nguonKho: 'kho-hu', items: [{ receiptItemId: 'i1', quantity: 3 }] })))?.code === 'KHO_HU_THIEU')
        await huyPhieuTraNcc(t.db, phieu.id, NGUOI); dung('huỷ ⇒ lô về như cũ', con() === '2,1,3' && t.lay('warehouseStock')[1].quantity === 6 && !t.lay('damagedEntry').some(x => x.loai === 'xuat'), con())
    }

    console.log('\n▶ Sổ sách + thuế đọc lại')
    {
        const t = taoDb(CUA_HANG({ loaiHinh: 'household' })), { phieu } = await lap(t, { items: [{ receiptItemId: 'i1', quantity: 2, unitPrice: 80_000 }] }), ky = { start: new Date(Date.now() - 86400e3), end: new Date(Date.now() + 86400e3) }
        const s2 = await docHangTraNccTheoKy(t.db, ky)
        dung('sổ hàng hoá: xuất theo GIÁ NHẬP (200.000), không theo giá NCC nhận lại', s2.length === 1 && s2[0].soLuong === 2 && s2[0].giaTri === 200_000 && s2[0].coHoaDon, s2)
        dung('đủ bút toán ⇒ không báo thiếu', (await docPhieuTraThieuSo(t.db, ky, false)).length === 0)
        t.lay('journalEntry').splice(0, 1); const th = await docPhieuTraThieuSo(t.db, ky, false)
        dung('mất một bút toán ⇒ báo đúng số tiền thiếu', th.length === 1 && th[0].phieu.code === phieu.code && th[0].thieu > 0, th.map(x => x.thieu))
    }

    console.log('\n▶ Đường cũ (trang còn mở bản web trước)')
    {
        const goi = async (router: any, method: string, duong: string, t: ReturnType<typeof taoDb>, params: any, body: any = {}) => {
            const buoc: Function[] = router.stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []
            if (!buoc.length) throw new Error(`không thấy tuyến ${method} ${duong}`)
            const req: any = { params, body, query: {}, headers: {}, method: method.toUpperCase(), originalUrl: duong, storePrisma: t.db, user: { userId: 'u1', email: 'kho@vi.du', role: 'admin', branchId: 'cn', isMainBranch: true, storeSchema: 'store_thu' } }
            const res: any = { ma: 200, than: null, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
            for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }
            return res
        }
        const t = taoDb(CUA_HANG()), r = await goi(importRouter, 'put', '/:id/return', t, { id: 'p1' }, { items: [{ productId: 'a', quantity: 3 }] })
        dung('PUT /:id/return: ghi bằng phiếu mới, phiếu nhập giữ completed', r.ma === 200 && r.than.data.status === 'completed' && r.than.data.returnedQty === 3 && r.than.data.batchId === t.lay('supplierReturn')[0].code, r.than)
        const ls = await goi(importRouter, 'get', '/:id/return-history', t, { id: 'p1' }); dung('GET /:id/return-history', ls.than?.data?.[0]?.totalQty === 3 && ls.than.data[0].items.length === 1, ls.than)
        const h = await goi(importRouter, 'delete', '/:id/return/:batchId', t, { id: 'p1', batchId: r.than.data.batchId }); dung('DELETE /:id/return/:batchId: hàng và nợ về như cũ', h.ma === 200 && t.lay('product')[0].stock === 10 && t.lay('importReceipt')[0].paidAmount === 0, h.than)
        const f = await goi(inventoryRouter, 'post', '/free-return', t, {}, { supplierId: 'ncc', refundMethod: 'cash', items: [{ productId: 'b', quantity: 1, unitPrice: 0 }] })
        dung('POST /inventory/free-return nhận tiền mặt ⇒ có phiếu thu, tồn trừ 1', f.ma === 200 && f.than.data.items[0].newStock === 4 && t.lay('cashReceipt')[0]?.amount === 220_000, [f.than, t.lay('cashReceipt')])
    }

    console.log(`\n${tong - loi}/${tong} ca đạt`)
    if (loi) process.exit(1)
}
main().catch(e => { console.error(e); process.exit(1) })
