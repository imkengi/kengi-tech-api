/**
 * Kiểm CỬA HÀNG GƯƠNG (sổ MISA đổ thành chứng từ) — npx tsx scripts/check-cua-hang-guong.ts
 *
 * Lần đổ trọn năm 23/12/2026 lộ ba lỗi mà tổng cuối vẫn khớp nên không ai thấy: khớp phiếu thu đổi theo thứ tự dòng CSDL,
 * tồn đầu kỳ âm vì đếm đôi dòng đồng bộ tồn, phiếu nhập âm không có bút toán. Kèm đường gỡ chứng từ MISA không còn —
 * xoá là không lấy lại được nên mỗi rào một ca. Dữ liệu GIẢ hoàn toàn (repo công khai), không đụng CSDL.
 */
import { khopPhieuThu, canDoiTonDauKyGuong, goChungTuMisa, LoiGoChungTu, type DonCanKhop, type PhieuThuKhop } from '../src/lib/cuaHangGuong'
import { postImportReceiptJournal, postExpenseJournal } from '../src/lib/autoJournalPurchase'
import { docNhatKyTien } from '../src/services/misaExcel'
import { nhomTheoLoaiChi, phuongThucPhieuChi } from '../src/lib/dongTien'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, x?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) } else { hong++; console.log(`  ✗ ${ten}${x !== undefined ? ` — ${JSON.stringify(x).slice(0, 500)}` : ''}`) }
}
const D = (s: string) => new Date(s + 'T00:00:00+07:00')

/* ───────────── CSDL giả trong bộ nhớ: đủ toán tử mà lib dùng, trả ĐÚNG cột được select ───────────── */
type Bang = Record<string, any>[]
function hop(dong: any, w: any): boolean {
    return Object.entries(w || {}).every(([k, v]: [string, any]) => {
        if (k === 'OR') return v.some((x: any) => hop(dong, x))
        if (k === 'NOT') return !hop(dong, v)
        const g = dong[k]
        if (v && typeof v === 'object' && !(v instanceof Date)) return Object.entries(v).every(([t, m]: [string, any]) =>
            t === 'in' ? m.includes(g) : t === 'notIn' ? g != null && !m.includes(g) : t === 'not' ? g != null && g !== m
                : t === 'startsWith' ? String(g ?? '').startsWith(m) : t === 'contains' ? String(g ?? '').includes(m)
                    : (() => { throw new Error('toán tử lạ ' + t) })())
        return g === v
    })
}
const chon = (d: any, sel: any) => sel ? Object.fromEntries(Object.keys(sel).map(k => [k, d[k]])) : { ...d }
function taoDb(kho: Record<string, Bang>, o: { xoaHut?: string } = {}) {
    let id = 0
    const model = (ten: string) => {
        const b = () => (kho[ten] ??= [])
        const doc = (a: any = {}) => {
            let r = b().filter(x => hop(x, a.where))
            const [k, chieu] = Object.entries(a.orderBy || {})[0] || []
            if (k) r = [...r].sort((x, y) => (x[k] < y[k] ? -1 : x[k] > y[k] ? 1 : 0) * (chieu === 'desc' ? -1 : 1))
            return r
        }
        return {
            findMany: async (a: any) => doc(a).map(x => chon(x, a?.select)),
            findFirst: async (a: any) => { const x = doc(a)[0]; return x ? chon(x, a?.select) : null },
            count: async (a: any) => doc(a).length,
            create: async (a: any) => { const x = { id: `${ten}-moi-${++id}`, ...a.data }; b().push(x); return x },
            update: async (a: any) => Object.assign(b().find(x => x.id === a.where.id)!, a.data),
            deleteMany: async (a: any) => {
                const bo = doc(a); kho[ten] = b().filter(x => !bo.includes(x))
                return { count: bo.length - (o.xoaHut === ten ? 1 : 0) }
            },
            groupBy: async (a: any) => {
                const m = new Map<string, number>()
                for (const x of doc(a)) m.set(x.productId, (m.get(x.productId) || 0) + x.quantity)
                return [...m].map(([productId, quantity]) => ({ productId, _sum: { quantity } }))
            },
        }
    }
    const db: any = new Proxy({}, {
        get: (_t, k: string) => {
            if (k === '$executeRawUnsafe') return async (q: string) => {
                if (!/^UPDATE "InventoryTransaction"/.test(q.trim()) || !/"referenceType" = 'misa' AND quantity <> 0/.test(q)) throw new Error('SQL lạ: ' + q)
                const l = kho.inventoryTransaction!.filter(x => x.referenceType === 'misa' && x.quantity !== 0)
                for (const x of l) { x.reason += ` — đã gộp vào tồn đầu kỳ (trước ghi ${x.quantity})`; x.quantity = 0 }
                return l.length
            }
            if (k === '$transaction') return async (f: any) => {
                const chup = structuredClone(kho)
                try { return await f(db) } catch (e) { for (const t of Object.keys(kho)) delete kho[t]; Object.assign(kho, chup); throw e }
            }
            if (k === '$queryRawUnsafe' || k === '$queryRaw') return async () => []
            return model(k)
        },
    })
    return db
}

async function main() {
    console.log('\n1. Khớp phiếu thu ↔ đơn')
    const don: DonCanKhop[] = [
        { soChungTu: 'BH00001', soHoaDon: '00000101', ngay: D('2026-03-02'), tien: 1_000 },
        { soChungTu: 'PT00077', soHoaDon: '00000102', ngay: D('2026-03-02'), tien: 2_000 },
        { soChungTu: 'BH00003', soHoaDon: '00012345', ngay: D('2026-03-03'), tien: 3_000 },
        { soChungTu: 'BH00004', soHoaDon: null, ngay: D('2026-03-04'), tien: 4_000 },
        { soChungTu: 'BH00005', soHoaDon: null, ngay: D('2026-03-05'), tien: 5_000 },
        { soChungTu: 'BH00006', soHoaDon: null, ngay: D('2026-03-05'), tien: 5_000 },
        { soChungTu: 'BH00007', soHoaDon: '00077777', ngay: D('2026-03-06'), tien: 7_000 },
        { soChungTu: 'BH00008', soHoaDon: '00077777', ngay: D('2026-03-06'), tien: 7_500 },
    ]
    const thu: PhieuThuKhop[] = [
        // phiếu thu CỦA đơn PT00077 nhưng diễn giải nhắc đơn BH00001 (đứng trước) — phải về PT00077
        { reference: 'MISA-PT00077', amount: 2_000, date: D('2026-03-02'), description: 'Bán hàng, kèm BH00001' },
        { reference: 'MISA-NT1', amount: 9_999, date: D('2026-03-20'), description: 'Thu tiền HĐ 0012345' },
        { reference: 'MISA-NT2', amount: 4_000, date: D('2026-03-04'), description: 'Khách chuyển khoản' },
        { reference: 'MISA-NT3', amount: 5_000, date: D('2026-03-05'), description: 'Khách chuyển khoản' },
        { reference: 'MISA-NT4', amount: 7_000, date: D('2026-03-10'), description: 'Thu HĐ 77777' },
    ]
    const k = khopPhieuThu(don, thu)
    ok('1a. Trùng số chứng từ thắng số nhắc trong diễn giải của đơn đứng trước', k.get('PT00077')!.daThu === 2_000 && k.get('BH00001')!.daThu === 0, [...k])
    ok('1b. Nhắc số hoá đơn (bỏ số 0 đầu) ⇒ khớp, đã thu không vượt tiền đơn', k.get('BH00003')!.daThu === 3_000)
    ok('1c. Cùng ngày cùng tiền, duy nhất hai phía ⇒ khớp', k.get('BH00004')!.daThu === 4_000)
    ok('1d. Hai đơn cùng ngày cùng tiền ⇒ không đoán', k.get('BH00005')!.daThu === 0 && k.get('BH00006')!.daThu === 0)
    ok('1e. Một phiếu thu chỉ trả cho một đơn', [k.get('BH00007')!.daThu, k.get('BH00008')!.daThu].filter(x => x > 0).length === 1)
    const chuKy = (m: ReturnType<typeof khopPhieuThu>) => JSON.stringify([...m].map(([s, x]) => [s, x.daThu, x.bangChung.map(t => t.reference)]).sort())
    let giong = true
    for (let i = 0; i < 40; i++) {
        const tron = <T,>(l: T[]) => l.map((x, j) => ({ x, r: ((i + 3) * (j + 7) * 7919) % 101 })).sort((a, b) => a.r - b.r).map(y => y.x)
        if (chuKy(khopPhieuThu(tron(don), tron(thu))) !== chuKy(k)) giong = false
    }
    ok('1f. Trộn thứ tự dòng 40 kiểu ⇒ cùng một kết quả', giong)
    // Số hoá đơn đếm lại từ 1 mỗi năm: hai năm đều có tờ 101
    const haiNam = khopPhieuThu([
        { soChungTu: 'BH00001', soHoaDon: '00000101', ngay: D('2026-03-02'), tien: 1_000 },
        { soChungTu: 'BH00901', soHoaDon: '00000101', ngay: D('2027-03-05'), tien: 1_500 },
    ], [
        { reference: 'MISA-NT1', amount: 1_000, date: D('2026-04-01'), description: 'Thu tiền HĐ 00000101' },
        { reference: 'MISA-NT2', amount: 1_500, date: D('2027-03-20'), description: 'Thu tiền HĐ 00000101' },
    ])
    ok('1g. Phiếu thu nhắc số mà hai năm cùng có ⇒ về tờ lập gần nhất trước ngày thu', haiNam.get('BH00001')!.daThu === 1_000 && haiNam.get('BH00901')!.daThu === 1_500, [...haiNam])

    console.log('\n2. Tồn đầu kỳ')
    const giao = (id: string, productId: string, quantity: number, referenceType: string, ngay: string, them: any = {}) =>
        ({ id, productId, quantity, referenceType, createdAt: D(ngay), reason: 'r', ...them })
    const kho2: Record<string, Bang> = {
        product: [{ id: 'a', sku: 'A', name: 'A', stock: 75 }, { id: 'b', sku: 'B', name: 'B', stock: 10 }, { id: 'c', sku: 'C', name: 'C', stock: 0 }],
        inventoryTransaction: [
            giao('a1', 'a', 80, 'import_receipt', '2026-02-01'), giao('a2', 'a', -5, 'sale', '2026-03-01'),
            giao('a3', 'a', 75, 'misa', '2026-12-22'), giao('a0', 'a', -75, 'misa_opening', '2026-01-31'),
            giao('b1', 'b', -4, 'sale', '2026-01-05'), giao('b0', 'b', 14, 'misa_opening', '2026-07-30'),
        ],
    }
    const db2 = taoDb(kho2)
    const r2 = await canDoiTonDauKyGuong(db2)
    const dk = (p: string) => kho2.inventoryTransaction!.find(x => x.productId === p && x.referenceType === 'misa_opening')
    const tong = () => kho2.inventoryTransaction!.reduce((a, x) => a + x.quantity, 0)
    ok('2a. Dòng đồng bộ tồn không còn đếm đôi ⇒ đầu kỳ A về 0, không âm', dk('a')!.quantity === 0 && r2.dauKyAm === 0, dk('a'))
    ok('2b. Dòng đồng bộ vẫn còn, số cũ nằm trong lý do', kho2.inventoryTransaction!.some(x => x.id === 'a3' && x.quantity === 0 && /trước ghi 75/.test(x.reason)) && r2.gopDongBo === 1)
    ok('2c. Tổng thẻ kho = tổng tồn', tong() === 85, tong())
    ok('2d. Dòng đầu kỳ dời về trước chứng từ sớm nhất dù số không đổi', dk('b')!.quantity === 14 && dk('b')!.createdAt.getTime() === D('2026-01-04').getTime(), dk('b'))
    ok('2e. Hàng không biến động, tồn 0 ⇒ không đẻ dòng', !dk('c'))
    const r2b = await canDoiTonDauKyGuong(db2)
    ok('2f. Chạy lần hai: không đổi gì', r2b.taoMoi + r2b.capNhat + r2b.gopDongBo === 0, r2b)

    console.log('\n3. Bút toán phiếu nhập âm')
    const ghi = async (r: any, opts: any) => {
        const bt: any[] = []
        const c: any = new Proxy({}, { get: (_t, m) => m === 'journalEntry' ? { create: async (a: any) => { bt.push(a.data); return a.data } } : { findFirst: async () => null, findMany: async () => [], findUnique: async () => null } })
        await postImportReceiptJournal(c, r, opts)
        const du: Record<string, number> = {}
        for (const b of bt) { du[b.debitAccount] = (du[b.debitAccount] || 0) + b.amount; du[b.creditAccount] = (du[b.creditAccount] || 0) - b.amount }
        return { bt, du }
    }
    const phieu = (o: any) => ({ code: 'MISA-X1', transactionDate: D('2026-04-01'), createdAt: D('2026-04-01'), ...o })
    const am = await ghi(phieu({ totalCost: -1_000, vatAmount: -80, paidAmount: -1_080 }), { vatKhauTru: true, phieuAm: true })
    ok('3a. Phiếu âm ⇒ ba bút toán đảo vế: 156 −1.000, 1331 −80, tiền +1.080, 331 về 0',
        am.bt.length === 3 && am.du['156'] === -1_000 && am.du['1331'] === -80 && am.du['111'] === 1_080 && am.du['331'] === 0, am.du)
    ok('3b. Mọi bút toán đều số DƯƠNG, giữ nguyên mã tham chiếu', am.bt.every(b => b.amount > 0) && am.bt.map(b => b.reference).join() === 'IMP-MISA-X1,IMPVAT-MISA-X1,IMPPAY-MISA-X1')
    const khong = await ghi(phieu({ totalCost: -1_000, vatAmount: -80, paidAmount: -1_080 }), { vatKhauTru: true })
    ok('3c. Cửa hàng thường (không bật cờ) ⇒ như cũ, không ghi phiếu âm', khong.bt.length === 0, khong.bt)
    const duong = await ghi(phieu({ totalCost: 1_000, vatAmount: 80, paidAmount: 1_080 }), { vatKhauTru: true, phieuAm: true })
    ok('3d. Phiếu dương không đổi chiều', duong.du['156'] === 1_000 && duong.du['1331'] === 80 && duong.du['111'] === -1_080 && duong.du['331'] === 0, duong.du)

    console.log('\n4. Gỡ chứng từ MISA không còn')
    const CU = new Date('2026-08-25T03:00:00Z'), MOI = new Date('2026-12-22T15:00:00Z')
    const tao4 = (): Record<string, Bang> => ({
        product: [{ id: 'a', sku: 'A', name: 'A', stock: 5 }],
        transaction: [{ id: 't1', receiptNumber: 'MISA-BH1', notes: 'khớp phiếu thu PT00009' }],
        importReceipt: [
            { id: 'r1', code: 'MISA-NK1', totalCost: 100, vatAmount: 8, vatInvoiceNo: '1', items: [{}], transactionDate: D('2026-08-10'), createdAt: D('2026-08-10') },
            { id: 'r2', code: 'MISA-NK2', totalCost: 100, vatAmount: 8, vatInvoiceNo: '2', items: [{}], transactionDate: D('2026-08-20'), createdAt: D('2026-08-20') },
        ],
        misaPurchaseDoc: [{ id: 'd1', soChungTu: 'NK1', updatedAt: CU, lines: [] }, { id: 'd2', soChungTu: 'NK2', updatedAt: MOI, lines: [] }],
        cashReceipt: [
            { id: 'c1', reference: 'MISA-PT00001', amount: 50, date: D('2026-08-22'), updatedAt: CU },
            { id: 'c9', reference: 'MISA-PT00009', amount: 60, date: D('2026-08-22'), updatedAt: CU },
            { id: 'c2', reference: 'MISA-PT00002', amount: 70, date: D('2026-12-20'), updatedAt: MOI },
        ],
        inventoryTransaction: [
            giao('i1', 'a', 3, 'import_receipt', '2026-08-10', { referenceId: 'MISA-NK1' }), giao('i2', 'a', 3, 'import_receipt', '2026-08-20', { referenceId: 'MISA-NK2' }),
            giao('i0', 'a', -1, 'misa_opening', '2026-08-09'),
        ],
        journalEntry: ['IMP-MISA-NK1', 'IMPVAT-MISA-NK1', 'IMPPAY-MISA-NK1', 'IMP-MISA-NK2', 'IMP-MISA-NK10'].map((reference, i) => ({ id: 'j' + i, reference })),
        misaSyncLog: [],
    })
    // Kho giả tự đẻ bảng rỗng khi mã đọc bảng khoá sổ — chỉ so nội dung bảng có dòng
    const anh = (k: Record<string, Bang>) => JSON.stringify(Object.entries(k).filter(([, v]) => v.length))
    const dung = { mua: ['NK1'], thu: ['PT00001'], kyVong: { tienMua: 100, thueMua: 8, tienThu: 50 } }
    const chan = async (ten: string, doi: any, mau: RegExp, sua?: (k: Record<string, Bang>) => void, o?: any) => {
        const kho = tao4(); sua?.(kho); const truoc = anh(kho); let loi: any = null
        try { await goChungTuMisa(taoDb(kho, o), { ...dung, apply: true, ...doi }) } catch (e) { loi = e }
        ok(ten, loi instanceof LoiGoChungTu && mau.test(loi.message) && anh(kho) === truoc, loi?.message || 'KHÔNG bị chặn')
    }
    {
        const kho = tao4(), truoc = anh(kho)
        const xem = await goChungTuMisa(taoDb(kho), { ...dung, apply: false })
        ok('4a. Chạy thử: nói rõ sẽ gỡ gì, không đụng gì', anh(kho) === truoc && xem.butToan === 3 && xem.dongTheKho === 1 && xem.phieuNhap.length === 1 && xem.phieuThu.length === 1, xem)
        const that = await goChungTuMisa(taoDb(kho), { ...dung, apply: true })
        ok('4b. Gỡ thật: phiếu nhập, sổ mua, thẻ kho, bút toán, phiếu thu — đúng một chứng từ',
            kho.importReceipt!.map(x => x.code).join() === 'MISA-NK2' && kho.misaPurchaseDoc!.length === 1 && kho.cashReceipt!.length === 2
            && kho.journalEntry!.map(x => x.reference).join() === 'IMP-MISA-NK2,IMP-MISA-NK10', [kho.importReceipt, kho.journalEntry])
        ok('4c. Tồn đầu kỳ tự cân lại, tổng thẻ kho vẫn = tồn', kho.inventoryTransaction!.reduce((a, x) => a + x.quantity, 0) === 5 && that.tonDauKy?.capNhat === 1, kho.inventoryTransaction)
        ok('4d. Để lại nhật ký đã gỡ những gì', kho.misaSyncLog!.length === 1 && /MISA-NK1/.test(kho.misaSyncLog![0]!.details))
    }
    await chan('4e. Khai sai tổng tiền ⇒ chặn', { kyVong: { ...dung.kyVong, tienMua: 101 } }, /tienMua/)
    await chan('4f. Không khai tổng ⇒ chặn', { kyVong: {} }, /tienMua/)
    await chan('4g. Chứng từ lượt đổ gần nhất vẫn có ⇒ chặn', { mua: ['NK2'] }, /NK2.*còn/)
    await chan('4h. Phiếu thu MISA còn ⇒ chặn', { thu: ['PT00002'], kyVong: { ...dung.kyVong, tienThu: 70 } }, /PT00002/)
    await chan('4i. Phiếu thu đang nối với đơn ⇒ chặn', { thu: ['PT00009'], kyVong: { ...dung.kyVong, tienThu: 60 } }, /MISA-BH1/)
    await chan('4j. Sai số chứng từ ⇒ chặn, không gỡ phần còn lại', { mua: ['NK1', 'NK404'] }, /NK404/)
    await chan('4k. Cửa hàng có đơn bán thật ⇒ chặn', {}, /cửa hàng gương/, k => { k.transaction!.push({ id: 't2', receiptNumber: 'HD000001' }) })
    await chan('4l. CSDL gỡ thiếu dòng ⇒ hoàn lại hết', {}, /đã hoàn lại/, undefined, { xoaHut: 'importReceipt' })
    await chan('4m. Không nêu gì ⇒ chặn', { mua: [], thu: [] }, /Chưa nêu/)

    /* ── 5. Sổ chi tiền: phiếu trả nhà cung cấp (đối ứng 331) tách khỏi chi phí ── */
    {
        const so = (tk: string, dong: any[][], them: string[] = []) => docNhatKyTien([
            ['SỔ NHẬT KÝ CHI TIỀN'], ['Năm 2026'], [],
            ['Ngày, tháng ghi sổ', 'Chứng từ', '', 'Diễn giải', 'Ghi có TK ' + tk, 'Ghi nợ các TK', '', '', '', ...them],
            ['', 'Số hiệu', 'Ngày tháng', '', '', '1331', '331', 'Số tiền', 'Số hiệu', ...them.map(() => '')], ...dong,
        ])
        const kq = so('112', [
            ['05/01/2026', 'UNC1', '05/01/2026', 'Tra tien hang', '1,000,000', '', '1,000,000', '', '', 'NCC A'],
            ['06/01/2026', 'UNC2', '06/01/2026', 'Phi ngan hang', '11,000', '1,000', '', '10,000', '6427', ''],
            ['07/01/2026', 'UNC3', '07/01/2026', 'Tra hang kem phi', '500,000', '', '490,000', '10,000', '6427', 'NCC B'],
            ['08/01/2026', 'UNC4', '08/01/2026', 'Tra NCC o cot TK khac', '300,000', '', '', '300,000', '331', ''],
        ], ['Tên đối tượng'])
        const loai = Object.fromEntries(kq.entries.map(e => [e.soHieu, e.traNcc]))
        ok('5a. Đối ứng 331 trọn số tiền ⇒ trả NCC; phí và phiếu lẫn thì không', loai.UNC1 === true && loai.UNC2 === false && loai.UNC3 === false && loai.UNC4 === true, loai)
        ok('5b. Phiếu lẫn 331 với khoản khác được nêu đích danh', kq.lanTraNcc.join() === 'UNC3', kq.lanTraNcc)
        ok('5c. Có cột đối tượng thì lấy tên; số tiền, kênh giữ nguyên', kq.entries[0]!.doiTac === 'NCC A' && kq.entries[1]!.doiTac === '' && kq.kenh === 'nganhang' && kq.entries.reduce((a, e) => a + e.soTien, 0) === 1_811_000, kq.entries)
        const cu = docNhatKyTien([['SỔ NHẬT KÝ CHI TIỀN'], [], ['Ngày, tháng ghi sổ', 'Chứng từ', '', 'Diễn giải', 'Ghi có TK 111'], ['', 'Số hiệu', 'Ngày tháng', '', ''], ['05/01/2026', 'PC1', '05/01/2026', 'Tien dien', '200,000']])
        ok('5d. File không có cột đối ứng vẫn đọc như cũ (chi phí)', cu.entries.length === 1 && !cu.entries[0]!.traNcc && cu.entries[0]!.soTien === 200_000 && !cu.lanTraNcc.length, cu)
        const thu = docNhatKyTien([['SỔ NHẬT KÝ THU TIỀN'], [], ['Ngày, tháng ghi sổ', 'Chứng từ', '', 'Diễn giải', 'Ghi nợ TK 112', 'Ghi có các TK'], ['', 'Số hiệu', 'Ngày tháng', '', '', '331'], ['05/01/2026', 'NTTK1', '05/01/2026', 'NCC hoan tien', '200,000', '200,000']])
        ok('5e. Sổ THU đối ứng 331 (NCC hoàn tiền) không bị coi là trả NCC', thu.loai === 'thu' && !thu.entries[0]!.traNcc, thu)
        ok('5f. Loại + cách trả mà route ghi ra đúng nhóm trên Dòng Tiền', nhomTheoLoaiChi('supplier_payment') === 'tra-ncc' && phuongThucPhieuChi('transfer') === 'chuyen-khoan' && phuongThucPhieuChi('cash') === 'tien-mat')
        const ghiChi = async (e: any) => { const kho: Record<string, Bang> = { journalEntry: [] }; const r = await postExpenseJournal(taoDb(kho), { id: 'e1', description: 'x', amount: 100, date: D('2026-01-05'), paidBy: 'transfer', ...e }); return [r.created.length, kho.journalEntry!.length].join() }
        ok('5g. Trả NCC từ MISA KHÔNG sinh bút toán (phiếu nhập đã ghi trả đủ)', await ghiChi({ category: 'supplier_payment', sourceRef: 'MISA-UNC1' }) === '0,0')
        ok('5h. Trả NCC lập ở Kengi và chi phí từ MISA vẫn ghi sổ như trước', await ghiChi({ category: 'supplier_payment', sourceRef: null }) === '1,1' && await ghiChi({ category: 'other', sourceRef: 'MISA-UNC2' }) === '1,1')
    }

    console.log(`\n${dat} đạt, ${hong} hỏng`)
    if (hong) process.exitCode = 1
}
main().catch(e => { console.error('LỖI BỘ KIỂM:', e); process.exitCode = 1 })
