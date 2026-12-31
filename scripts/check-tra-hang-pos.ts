/**
 * Bộ soát TRẢ HÀNG Ở QUẦY + THU NỢ THEO PHIẾU — PUT /api/transactions/:id/return, /:id/pay-debt, /:id/void.
 *   npx tsx scripts/check-tra-hang-pos.ts
 *
 * Sự cố 09/11/2026 (có từ 03/03/2026, commit 7f516c9): handler ghi XONG mọi thứ rồi mới dựng câu trả lời bằng
 * `JSON.parse(returnOrder.items)` — `ReturnOrder.items` là QUAN HỆ, `create` không `include` thì không có khoá đó ⇒ 500
 * SAU KHI đã ghi ⇒ thu ngân bấm lại ⇒ trả một phần bị ghi hai lần.
 *
 * Làm lại 02/12/2026 (nhóm ca "02/12"): trả hàng thành MỘT giao dịch CSDL có giành phiếu, ghi sổ kế toán
 * (RET-/RETVAT-/RETCOGS-/RETCHI-), trừ nợ của PHIẾU trước rồi mới chi tiền, cộng phần VAT, xem trước không ghi,
 * chặn phiếu đồng bộ (KiotViet / sàn); thu nợ trừ phần đã trừ nợ bằng hàng trả, giành phiếu, ghi sổ theo đúng số thu.
 *
 * Trả theo từng DÒNG 28/12/2026 (nhóm ca "28/12"): phiếu có 1 Thùng + 2 Cái cùng một hàng thì chọn được dòng nào trả dòng đó, đúng tiền, đúng kho.
 *
 * Không DB: lấy đúng các bước của tuyến trong router, bỏ authMiddleware (gắn sẵn req.user), chạy requirePermission
 * + handler thật với storePrisma giả. Giả lập đúng hành vi Prisma: `create` KHÔNG include ⇒ bỏ mọi quan hệ lồng;
 * `$transaction(fn)` chạy fn trên chính prisma giả; `transaction.updateMany` đổi phiếu giả (có điều kiện thì soát).
 */
import transactionsRouter from '../src/routes/transactions'
import { chiaSoDaTra, ganDonViMonTra, giaTriTraCuaDong, giaVonHangTraLai } from '../src/lib/traHangPhieu'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}

const cacBuoc = (router: any, method: string, duong: string): Function[] =>
    router.stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []

/** Bỏ khoá quan hệ lồng ({create}/{connect}) như Prisma làm khi không `include`. */
const voHuongQuanHe = (data: any) => Object.fromEntries(Object.entries(data || {}).filter(([, v]) =>
    !(v && typeof v === 'object' && !(v instanceof Date) && ('create' in (v as any) || 'connect' in (v as any) || 'createMany' in (v as any)))))

/** Áp `data` kiểu Prisma (số / {increment} / {decrement}) lên bản ghi giả. */
const apDuLieu = (dich: any, data: any) => {
    for (const [k, v] of Object.entries(data || {})) {
        if (v && typeof v === 'object' && !(v instanceof Date)) {
            if ('increment' in (v as any)) dich[k] = (Number(dich[k]) || 0) + Number((v as any).increment)
            else if ('decrement' in (v as any)) dich[k] = (Number(dich[k]) || 0) - Number((v as any).decrement)
        } else dich[k] = v
    }
}

interface TuyChonGia {
    /** Có thao tác khác giành phiếu trước ⇒ transaction.updateMany trả count 0 */
    tranhGianh?: boolean
}

/** `traTruoc` = các phiếu RT- đã lập trước cho hoá đơn (findMany / findFirst của returnOrder trả về). */
function taoPrismaGia(phieu: any, khach: any, traTruoc: any[] = [], tc: TuyChonGia = {}) {
    const goi: string[] = []
    const so: any[] = []        // bút toán đã ghi (journalEntry.create)
    const noKhach: any[] = []   // DebtEntry đã ghi
    const phieuTra: any[] = []  // ReturnOrder đã tạo (data đầy đủ, kể cả items.create)
    const thanhToan: any[] = [] // Payment đã tạo
    const theKho: any[] = []    // InventoryTransaction đã ghi
    const congTon: any[] = []   // Product.stock đã cộng / trừ
    const ghi = (s: string) => goi.push(s)
    const mau: Record<string, Record<string, (a?: any) => any>> = {
        transaction: {
            findUnique: () => phieu,
            update: (a: any) => { apDuLieu(phieu, a.data); return { ...phieu, items: phieu.items, payments: phieu.payments } },
            updateMany: (a: any) => {
                if (tc.tranhGianh) return { count: 0 }
                apDuLieu(phieu, a.data)
                return { count: 1 }
            },
        },
        user: { findUnique: () => ({ id: 'u1', name: 'Thu Ngân' }) },
        returnOrder: {
            create: (a: any) => { phieuTra.push(a.data); return { id: 'ro1', createdAt: new Date(), updatedAt: new Date(), ...voHuongQuanHe(a.data) } },
            findMany: () => traTruoc,
            findFirst: () => traTruoc[0] || null,
        },
        product: {
            update: (a: any) => {
                congTon.push({ id: a.where.id, sl: Number(a.data?.stock?.increment ?? -a.data?.stock?.decrement) })
                return { id: a.where.id, sku: 'A1', name: 'Hàng A', stock: 10, costPrice: 50000 }
            },
            findUnique: () => ({ name: 'Hàng A', sku: 'A1', costPrice: 50000 }),
        },
        branch: { findFirst: () => null, findUnique: () => null },
        warehouse: { findFirst: () => ({ id: 'w1', type: 'main', isDefault: true }), create: () => ({ id: 'w1' }) },
        warehouseStock: { upsert: () => ({}), findUnique: () => null, update: () => ({}) },
        inventoryTransaction: { create: (a: any) => { theKho.push(a.data); return {} } },
        customer: { findUnique: () => khach, update: () => khach },
        debtEntry: { create: (a: any) => { noKhach.push(a.data); return {} } },
        payment: { create: (a: any) => { thanhToan.push(a.data); return { id: 'pay1', ...a.data } } },
        journalEntry: { create: (a: any) => { so.push(a.data); return { id: `je${so.length}` } }, findMany: () => [] },
        webhookEndpoint: { findMany: () => [] },
    }
    const prisma: any = new Proxy({}, {
        get: (_m, model: string) => {
            if (model === '$executeRawUnsafe') return async () => 0
            if (model === '$queryRawUnsafe') return async (sql: string) => /is_called/.test(sql) ? [{ is_called: true }] : [{ n: 7 }]
            if (model === '$transaction') return async (fn: any) => { ghi('$transaction'); return typeof fn === 'function' ? fn(prisma) : Promise.all(fn) }
            if (model === 'then') return undefined
            return new Proxy({}, {
                get: (_f, fn: string) => async (a?: any) => {
                    ghi(`${model}.${fn}`)
                    const f = mau[model]?.[fn]
                    return f ? f(a) : null
                },
            })
        },
    })
    return { prisma, goi, so, noKhach, phieuTra, thanhToan, theKho, congTon }
}

async function goiTuyen(body: any, phieu: any, khach: any = null, traTruoc: any[] = [], duong = '/:id/return', tc: TuyChonGia = {}, cach = 'put') {
    const buoc = cacBuoc(transactionsRouter, cach, duong)
    const gia = taoPrismaGia(phieu, khach, traTruoc, tc)
    const req: any = {
        params: { id: phieu.id }, body, query: {}, headers: {}, method: cach.toUpperCase(), originalUrl: `/api/transactions/${phieu.id}${duong.slice(4)}`,
        storePrisma: gia.prisma, user: { userId: 'u1', email: 'a@b.c', role: 'admin', storeSchema: 'store_thu' },
    }
    const res: any = { ma: 200, than: null as any, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    // bỏ authMiddleware (bước 0) — req.user đã gắn sẵn như sau khi xác thực
    for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }
    return { ma: res.ma, than: res.than, ...gia }
}
const traHang = (body: any, phieu: any, khach: any = null, traTruoc: any[] = [], duong = '/:id/return', tc: TuyChonGia = {}) =>
    goiTuyen(body, phieu, khach, traTruoc, duong, tc)

/** Đã ghi gì vào CSDL chưa (đổi phiếu / lập phiếu trả / đổi kho / thu tiền) */
const daGhi = (goi: string[]) => goi.some(x => ['transaction.update', 'transaction.updateMany', 'returnOrder.create', 'product.update', 'payment.create', 'debtEntry.create', 'journalEntry.create'].includes(x))
const ref = (so: any[], tienTo: string) => so.find(b => String(b.reference || '').startsWith(tienTo))

const phieuMau = () => ({
    id: 't1', receiptNumber: 'HD-000123', status: 'completed', branchId: null, customerId: null, customerName: 'Khách lẻ',
    subtotal: 300000, total: 300000, discount: 0, discountType: 'fixed', tax: 0, amountReceived: 300000, createdAt: new Date(),
    returnedAt: null as any, createdByName: 'Thu Ngân', channel: 'direct',
    items: [
        { id: 'i1', productId: 'p1', productName: 'Hàng A', sku: 'A1', quantity: 2, baseQuantity: 2, unitPrice: 100000, lineTotal: 200000, discount: 0, product: { costPrice: 50000 } },
        { id: 'i2', productId: 'p2', productName: 'Hàng B', sku: 'B1', quantity: 1, baseQuantity: 1, unitPrice: 100000, lineTotal: 100000, discount: 0, product: { costPrice: 60000 } },
    ] as any[],
    payments: [{ type: 'cash', amount: 300000 }],
})

async function main() {
    const buoc = cacBuoc(transactionsRouter, 'put', '/:id/return')
    dung('tìm được PUT /:id/return: authMiddleware + requirePermission + handler', buoc.length === 3, buoc.length)

    // 1. trả MỘT PHẦN: 1/2 cái Hàng A ⇒ phải 200, có mã RT-, tiền hoàn 100.000
    const a = await traHang({ reason: 'Hàng lỗi', returnItems: [{ productId: 'p1', quantity: 1 }] }, phieuMau())
    dung('trả một phần ⇒ 200 (không phải 500 sau khi đã ghi xong)', a.ma === 200 && a.than?.success === true, { ma: a.ma, than: a.than })
    dung('trả một phần ⇒ có mã phiếu trả RT-0007 + tiền hoàn 100.000', a.than?.data?.returnOrder?.code === 'RT-0007' && a.than?.data?.returnOrder?.totalRefund === 100000, a.than?.data?.returnOrder)
    dung('trả một phần ⇒ dòng hàng trả về đúng 1 dòng, SL 1', Array.isArray(a.than?.data?.returnOrder?.items) && a.than.data.returnOrder.items.length === 1 && a.than.data.returnOrder.items[0].quantity === 1, a.than?.data?.returnOrder?.items)
    dung('trả một phần ⇒ phiếu giữ trạng thái completed', a.than?.data?.status === 'completed', a.than?.data?.status)
    dung('trả một phần ⇒ đã cộng lại tồn (product.update) + ghi thẻ kho', a.goi.includes('product.update') && a.goi.includes('inventoryTransaction.create'), a.goi)

    // 2. trả TOÀN BỘ ⇒ 200 + 'returned'
    const b = await traHang({ reason: 'Khách đổi ý', returnItems: [] }, phieuMau())
    dung('trả toàn bộ ⇒ 200, trạng thái returned, hoàn 300.000', b.ma === 200 && b.than?.data?.status === 'returned' && b.than?.data?.returnOrder?.totalRefund === 300000, { ma: b.ma, than: b.than })

    // 3. chặn: SL vượt số đã bán ⇒ 400, KHÔNG ghi gì
    const c = await traHang({ reason: 'x', returnItems: [{ productId: 'p1', quantity: 3 }] }, phieuMau())
    dung('SL trả vượt số bán ⇒ 400, không ghi', c.ma === 400 && !daGhi(c.goi), { ma: c.ma, goi: c.goi })

    // 4. phiếu đã huỷ ⇒ 400
    const d = await traHang({ reason: 'x' }, { ...phieuMau(), status: 'voided' })
    dung('phiếu đã huỷ ⇒ 400', d.ma === 400, d.ma)

    // 5. phiếu ghi nợ: trả một phần ⇒ trừ nợ khách tối đa phần còn nợ
    const no = { ...phieuMau(), status: 'partial', customerId: 'c1', customerName: 'Chị Lan', amountReceived: 100000 }
    const e = await traHang({ reason: 'Hàng lỗi', returnItems: [{ productId: 'p2', quantity: 1 }] }, no, { id: 'c1', name: 'Chị Lan', phone: '090', debt: 200000 })
    dung('phiếu ghi nợ trả một phần ⇒ 200 + ghi sổ nợ (DebtEntry)', e.ma === 200 && e.goi.includes('debtEntry.create'), { ma: e.ma, goi: e.goi })

    // ── CỘNG DỒN các lần trả (09/11/2026): bán 2 Hàng A, lần trước đã trả 1 ──
    const rt = (code: string, items: [string, number][], them: any = {}) => ({ code, items: items.map(([productId, quantity]) => ({ productId, quantity })), ...them })
    const f = await traHang({ reason: 'x', returnItems: [{ productId: 'p1', quantity: 2 }] }, phieuMau(), null, [rt('RT-0005', [['p1', 1]])])
    dung('đã trả 1/2, xin trả 2 ⇒ 400 nêu số còn trả được, KHÔNG ghi', f.ma === 400 && /còn trả được \(1\)/.test(f.than?.error) && !daGhi(f.goi), { ma: f.ma, than: f.than, goi: f.goi })
    const g = await traHang({ reason: 'x', returnItems: [{ productId: 'p1', quantity: 1 }] }, phieuMau(), null, [rt('RT-0005', [['p1', 1], ['p2', 1]])])
    dung('trả NỐT phần cuối (cộng các lần trước đủ) ⇒ 200, phiếu thành returned, hoàn 100.000', g.ma === 200 && g.than?.data?.status === 'returned' && g.than?.data?.returnOrder?.totalRefund === 100000, { ma: g.ma, data: g.than?.data && { status: g.than.data.status, ro: g.than.data.returnOrder } })
    const h = await traHang({ reason: 'x', returnItems: [] }, phieuMau(), null, [rt('RT-0005', [['p1', 1]])])
    dung('không gửi danh sách khi đã trả một phần ⇒ chỉ trả PHẦN CÒN LẠI (1 A + 1 B = 200.000)', h.ma === 200 && h.than?.data?.returnOrder?.totalRefund === 200000 && h.than?.data?.returnOrder?.items?.map((i: any) => `${i.productId}:${i.quantity}`).join(',') === 'p1:1,p2:1' && h.than?.data?.status === 'returned', { ma: h.ma, ro: h.than?.data?.returnOrder })
    const k = await traHang({ reason: 'x', returnItems: [] }, phieuMau(), null, [rt('RT-0005', [['p1', 2]]), rt('RT-0006', [['p2', 1]])])
    dung('đã trả hết ở các lần trước ⇒ 400 nêu các phiếu RT-, KHÔNG lập phiếu rỗng', k.ma === 400 && /RT-0005, RT-0006/.test(k.than?.error) && !daGhi(k.goi), { ma: k.ma, than: k.than, goi: k.goi })
    const l = await traHang({ reason: 'x', returnItems: [{ productId: 'pX', quantity: 1 }] }, phieuMau())
    dung('mã không có trên phiếu ⇒ 400, không lập phiếu RT- 0đ', l.ma === 400 && !l.goi.includes('returnOrder.create'), { ma: l.ma, than: l.than })

    // ── DÒNG CÙNG MÃ (POS nhân dòng bán giá khác): Hàng A 2 cái @100.000 + 1 cái @80.000 ──
    const haiDong = () => {
        const p = phieuMau()
        p.items.push({ id: 'i3', productId: 'p1', productName: 'Hàng A', sku: 'A1', quantity: 1, baseQuantity: 1, unitPrice: 80000, lineTotal: 80000, discount: 0, product: { costPrice: 50000 } })
        p.subtotal = 380000; p.total = 380000; p.amountReceived = 380000
        return p
    }
    const m = await traHang({ reason: 'x', returnItems: [{ productId: 'p1', quantity: 1 }] }, haiDong())
    dung('2 dòng cùng mã, xin trả 1 ⇒ CHỈ 1 cái (dòng đầu), hoàn 100.000, cộng kho 1 lần', m.ma === 200 && m.than?.data?.returnOrder?.totalRefund === 100000 && m.than?.data?.returnOrder?.items?.length === 1 && m.goi.filter((x) => x === 'product.update').length === 1, { ma: m.ma, ro: m.than?.data?.returnOrder, goi: m.goi })
    const n = await traHang({ reason: 'x', returnItems: [{ productId: 'p1', quantity: 3 }] }, haiDong())
    dung('2 dòng cùng mã, xin trả 3 ⇒ chia 2 + 1, hoàn 280.000', n.ma === 200 && n.than?.data?.returnOrder?.totalRefund === 280000 && n.than?.data?.returnOrder?.items?.map((i: any) => i.quantity).join(',') === '2,1', { ma: n.ma, ro: n.than?.data?.returnOrder })
    const o = await traHang({ reason: 'x', returnItems: [{ productId: 'p1', quantity: 4 }] }, haiDong())
    dung('2 dòng cùng mã bán tổng 3, xin trả 4 ⇒ 400, không ghi', o.ma === 400 && !daGhi(o.goi), { ma: o.ma, than: o.than })
    const q = await traHang({ reason: 'x', returnItems: [{ productId: 'p1', quantity: 1 }] }, haiDong(), null, [rt('RT-0005', [['p1', 2]])])
    dung('2 dòng cùng mã, lần trước trả 2 (hết dòng đầu) ⇒ lần này lấy dòng 80.000', q.ma === 200 && q.than?.data?.returnOrder?.totalRefund === 80000, { ma: q.ma, ro: q.than?.data?.returnOrder })

    // ════════ 02/12/2026: một giao dịch + sổ kế toán + trừ nợ trước + VAT + xem trước + phiếu đồng bộ ════════

    // Xem trước: tính đúng, KHÔNG ghi gì
    const x1 = await traHang({ xemTruoc: true, returnItems: [{ productId: 'p1', quantity: 1 }] }, phieuMau())
    dung('02/12 xem trước ⇒ 200, tongHoan 100.000, dòng A còn trả 2 / chọn 1, KHÔNG ghi gì', x1.ma === 200 && x1.than?.data?.xemTruoc === true && x1.than.data.tongHoan === 100000
        && x1.than.data.dong?.[0]?.conTra === 2 && x1.than.data.dong?.[0]?.soLuongTra === 1 && x1.than.data.dong?.[0]?.donGiaThuc === 100000
        && !daGhi(x1.goi) && !x1.goi.includes('$transaction'), { ma: x1.ma, than: x1.than, goi: x1.goi })
    const x2 = await traHang({ xemTruoc: true }, phieuMau(), null, [rt('RT-0005', [['p1', 1]])])
    dung('02/12 xem trước chưa chọn gì ⇒ 200, tongHoan 0, dòng A đã trả 1 còn 1 (không lỗi "không còn gì để trả")', x2.ma === 200 && x2.than?.data?.tongHoan === 0
        && x2.than.data.dong?.[0]?.daTra === 1 && x2.than.data.dong?.[0]?.conTra === 1 && !daGhi(x2.goi), { ma: x2.ma, than: x2.than })

    // Ghi sổ: phiếu đã thu đủ tiền mặt ⇒ chi tiền mặt: RET- Có 111, RETCOGS- 50.000, KHÔNG RETCHI
    dung('02/12 trả phiếu đã thu đủ ⇒ một $transaction, phiếu trả cash, refundAmount 100.000',
        a.goi.includes('$transaction') && a.phieuTra[0]?.refundMethod === 'cash' && a.phieuTra[0]?.refundAmount === 100000 && a.phieuTra[0]?.transactionId === 't1', a.phieuTra[0])
    dung('02/12 bút toán RET- Nợ 5212 / Có 111 100.000 + RETCOGS- 50.000, không RETCHI',
        ref(a.so, 'RET-RT-0007')?.creditAccount === '111' && ref(a.so, 'RET-RT-0007')?.amount === 100000 && ref(a.so, 'RETCOGS-RT-0007')?.amount === 50000 && !ref(a.so, 'RETCHI-'), a.so)
    dung('02/12 dòng phiếu trả lưu restocked + đơn giá thực', a.phieuTra[0]?.items?.create?.[0]?.restocked === true && a.phieuTra[0]?.items?.create?.[0]?.unitPrice === 100000, a.phieuTra[0]?.items)

    // Phiếu nợ, trả ít hơn nợ ⇒ trừ hết vào nợ ('debt'), Có 131, không chi tiền
    dung('02/12 phiếu nợ 200.000 trả 100.000 ⇒ refundMethod debt, refundAmount 0, RET- Có 131, không RETCHI',
        e.phieuTra[0]?.refundMethod === 'debt' && e.phieuTra[0]?.refundAmount === 0 && ref(e.so, 'RET-')?.creditAccount === '131' && !ref(e.so, 'RETCHI-')
        && e.noKhach[0]?.amount === 100000 && e.than?.data?.status === 'partial', { pt: e.phieuTra[0], so: e.so, no: e.noKhach })

    // Phiếu nợ 50.000, trả 100.000 ⇒ trừ nợ 50.000 + chi tiền mặt 50.000 ('mixed'), RETCHI Có 111; hết nợ ⇒ completed
    // Mỗi ca một phiếu MỚI: prisma giả đổi phiếu tại chỗ (updateMany) như CSDL thật
    const noIt = () => ({ ...phieuMau(), status: 'partial', customerId: 'c1', customerName: 'Chị Lan', amountReceived: 250000 })
    const mx = await traHang({ reason: 'x', returnItems: [{ productId: 'p2', quantity: 1 }] }, noIt(), { id: 'c1', name: 'Chị Lan', phone: '090', debt: 50000 })
    dung('02/12 nợ 50.000 trả 100.000 ⇒ mixed: trừ nợ 50.000 + chi 50.000, RETCHI Nợ 131 / Có 111 50.000, phiếu thành completed',
        mx.ma === 200 && mx.phieuTra[0]?.refundMethod === 'mixed' && mx.phieuTra[0]?.refundAmount === 50000
        && ref(mx.so, 'RETCHI-RT-0007')?.amount === 50000 && ref(mx.so, 'RETCHI-RT-0007')?.creditAccount === '111' && ref(mx.so, 'RETCHI-RT-0007')?.debitAccount === '131'
        && ref(mx.so, 'RET-RT-0007')?.creditAccount === '131' && mx.noKhach[0]?.amount === 50000 && mx.than?.data?.status === 'completed',
        { ma: mx.ma, pt: mx.phieuTra[0], so: mx.so, st: mx.than?.data?.status })
    const mxb = await traHang({ reason: 'x', hoanTien: 'chuyen_khoan', returnItems: [{ productId: 'p2', quantity: 1 }] }, noIt(), { id: 'c1', name: 'Chị Lan', phone: '090', debt: 50000 })
    dung('02/12 như trên nhưng hoàn chuyển khoản ⇒ mixed_bank, RETCHI Có 112',
        mxb.phieuTra[0]?.refundMethod === 'mixed_bank' && ref(mxb.so, 'RETCHI-')?.creditAccount === '112', { pt: mxb.phieuTra[0], so: mxb.so })

    // Lần trả trước đã trừ nợ 100.000 ⇒ nợ còn 100.000; trả nốt 200.000 ⇒ trừ nợ 100.000 + chi 100.000, returned
    const noCu = { ...phieuMau(), status: 'partial', customerId: 'c1', customerName: 'Chị Lan', amountReceived: 100000 }
    const tc2 = await traHang({ reason: 'x', returnItems: [] }, noCu, { id: 'c1', name: 'Chị Lan', phone: '090', debt: 100000 },
        [rt('RT-0005', [['p2', 1]], { refundMethod: 'debt', totalRefund: 100000, refundAmount: 0 })])
    dung('02/12 lần trước đã trừ nợ 100.000 ⇒ lần này chỉ trừ nợ phần còn 100.000, chi 100.000, phiếu returned',
        tc2.ma === 200 && tc2.than?.data?.returnOrder?.truNo === 100000 && tc2.than?.data?.returnOrder?.tienChi === 100000 && tc2.than?.data?.status === 'returned',
        { ma: tc2.ma, ro: tc2.than?.data?.returnOrder })

    // VAT: tiền hàng 300.000 + thuế 30.000 = 330.000; trả 1 Hàng A ⇒ hoàn 100.000 + VAT 10.000
    const coThue = { ...phieuMau(), tax: 30000, total: 330000, amountReceived: 330000 }
    const vt = await traHang({ reason: 'x', returnItems: [{ productId: 'p1', quantity: 1 }] }, coThue)
    dung('02/12 phiếu có VAT 10% ⇒ hoàn 110.000 (gồm VAT 10.000), RET- 100.000 + RETVAT- 10.000',
        vt.ma === 200 && vt.than?.data?.returnOrder?.totalRefund === 110000 && ref(vt.so, 'RET-RT-0007')?.amount === 100000 && ref(vt.so, 'RETVAT-RT-0007')?.amount === 10000,
        { ma: vt.ma, ro: vt.than?.data?.returnOrder, so: vt.so })

    // Hai lần trả cùng lúc: lượt sau giành phiếu hụt ⇒ 409, KHÔNG lập phiếu trả / KHÔNG cộng kho
    const tg = await traHang({ reason: 'x', returnItems: [{ productId: 'p1', quantity: 1 }] }, phieuMau(), null, [], '/:id/return', { tranhGianh: true })
    dung('02/12 thao tác khác giành phiếu trước ⇒ 409, không lập phiếu trả, không cộng kho, không ghi sổ',
        tg.ma === 409 && !tg.goi.includes('returnOrder.create') && !tg.goi.includes('product.update') && !tg.so.length, { ma: tg.ma, than: tg.than, goi: tg.goi })

    // Phiếu đồng bộ: KiotViet / sàn ⇒ 409 PHIEU_DONG_BO, không ghi
    const kv = await traHang({ reason: 'x', returnItems: [] }, { ...phieuMau(), createdByName: 'KiotViet Sync' })
    dung('02/12 phiếu KiotViet ⇒ 409 PHIEU_DONG_BO, không ghi', kv.ma === 409 && kv.than?.code === 'PHIEU_DONG_BO' && !daGhi(kv.goi), { ma: kv.ma, than: kv.than })
    const san = await traHang({ reason: 'x', returnItems: [] }, { ...phieuMau(), receiptNumber: 'ONLINE-SPE-2512XYZ', channel: 'online' })
    dung('02/12 phiếu đơn Shopee ⇒ 409 PHIEU_DONG_BO, không ghi', san.ma === 409 && san.than?.code === 'PHIEU_DONG_BO' && !daGhi(san.goi), { ma: san.ma, than: san.than })
    const cho = await traHang({ reason: 'x', returnItems: [] }, { ...phieuMau(), status: 'pending' })
    dung('02/12 phiếu pending ⇒ 400, không ghi', cho.ma === 400 && !daGhi(cho.goi), { ma: cho.ma, than: cho.than })
    const le = await traHang({ reason: 'x', returnItems: [{ productId: 'p1', quantity: 1.5 }] }, phieuMau())
    dung('02/12 SL lẻ 1.5 ⇒ 400, không ghi', le.ma === 400 && !daGhi(le.goi), { ma: le.ma, than: le.than })

    // ════════ 28/12/2026: TRẢ THEO TỪNG DÒNG — 1 Thùng 6 cái 5.400.000 (dT) + 2 Cái 990.000 (dC) của cùng một hàng, vốn 700.000 một cái ════════
    const spNoi = { costPrice: 700000, baseUnit: 'Cái', unitConversions: [{ fromUnit: 'Cái', toUnit: 'Thùng', conversionRate: 6 }] }
    const thungCai = (them: any = {}) => ({
        ...phieuMau(), subtotal: 7380000, total: 7380000, amountReceived: 7380000, payments: [{ type: 'cash', amount: 7380000 }],
        items: [
            { id: 'dT', productId: 'noi', productName: 'Nồi', sku: 'NOI', quantity: 1, baseQuantity: 6, unitPrice: 5400000, lineTotal: 5400000, discount: 0, product: spNoi },
            { id: 'dC', productId: 'noi', productName: 'Nồi', sku: 'NOI', quantity: 2, baseQuantity: 2, unitPrice: 990000, lineTotal: 1980000, discount: 0, product: spNoi },
        ] as any[],
        ...them,
    })
    /** Phiếu trả đã lập trước, mỗi món [số lượng, đơn giá thực hoàn] của nồi */
    const rtNoi = (code: string, mon: [number, number][], them: any = {}) => ({ code, status: 'completed', items: mon.map(([quantity, unitPrice]) => ({ productId: 'noi', productName: 'Nồi', quantity, unitPrice })), ...them })
    const chon = (...mon: [string, number][]) => mon.map(([dongId, quantity]) => ({ dongId, productId: 'noi', quantity }))
    const dongXem = (r: any) => (r.than?.data?.dong || []).map((d: any) => `${d.id}:${d.daTra}/${d.conTra}/${d.soLuongTra}`).join(' ')
    const khoCong = (r: any) => r.congTon.map((c: any) => c.sl).join(',')

    const d1 = await traHang({ xemTruoc: true, returnItems: chon(['dC', 1]) }, thungCai())
    dung('28/12 xem trước trả 1 Cái ⇒ hoàn 990.000, đúng dòng Cái, dòng Thùng 0, có tên đơn vị, KHÔNG ghi',
        d1.ma === 200 && d1.than?.data?.tongHoan === 990000 && dongXem(d1) === 'dT:0/1/0 dC:0/2/1' && d1.than.data.dong.map((d: any) => `${d.donVi}×${d.heSo}`).join(' ') === 'Thùng×6 Cái×1' && !daGhi(d1.goi), { ma: d1.ma, than: d1.than })
    const d2 = await traHang({ reason: 'x', returnItems: chon(['dC', 1]) }, thungCai())
    dung('28/12 trả 1 Cái ⇒ hoàn 990.000, cộng kho 1, giá vốn 700.000, phiếu vẫn completed (bản trước: 5.400.000, cộng kho 6)',
        d2.ma === 200 && d2.than?.data?.returnOrder?.totalRefund === 990000 && khoCong(d2) === '1' && d2.theKho[0]?.quantity === 1 && ref(d2.so, 'RETCOGS-RT-0007')?.amount === 700000 && ref(d2.so, 'RET-RT-0007')?.amount === 990000 && d2.than.data.status === 'completed',
        { ma: d2.ma, ro: d2.than?.data?.returnOrder, kho: d2.congTon, so: d2.so })
    dung('28/12 phiếu trả lưu 1 món × 990.000; 31/12 ghi cả dòng đã trả (dongId) xuống CSDL, đơn vị chỉ có trong câu trả lời',
        d2.phieuTra[0]?.items?.create?.length === 1 && d2.phieuTra[0].items.create[0].quantity === 1 && d2.phieuTra[0].items.create[0].unitPrice === 990000 && d2.phieuTra[0].items.create[0].dongId === 'dC' && !('donVi' in d2.phieuTra[0].items.create[0])
        && d2.than?.data?.returnOrder?.items?.[0]?.dongId === 'dC' && d2.than.data.returnOrder.items[0].donVi === 'Cái', { pt: d2.phieuTra[0]?.items, ro: d2.than?.data?.returnOrder?.items })
    const d3 = await traHang({ reason: 'x', returnItems: chon(['dT', 1]) }, thungCai())
    dung('28/12 trả 1 Thùng ⇒ hoàn 5.400.000, cộng kho 6, giá vốn 4.200.000', d3.ma === 200 && d3.than?.data?.returnOrder?.totalRefund === 5400000 && khoCong(d3) === '6' && ref(d3.so, 'RETCOGS-RT-0007')?.amount === 4200000, { ma: d3.ma, ro: d3.than?.data?.returnOrder, kho: d3.congTon })
    const d4 = await traHang({ reason: 'x', returnItems: chon(['dT', 1], ['dC', 2]) }, thungCai())
    dung('28/12 trả cả hai dòng ⇒ hoàn 7.380.000, cộng kho 6 + 2, phiếu returned', d4.ma === 200 && d4.than?.data?.returnOrder?.totalRefund === 7380000 && khoCong(d4) === '6,2' && d4.than.data.status === 'returned', { ma: d4.ma, ro: d4.than?.data?.returnOrder, kho: d4.congTon })

    // Các lần trả trước: nhận ra đúng dòng theo giá
    const d5 = await traHang({ xemTruoc: true }, thungCai(), null, [rtNoi('RT-0005', [[1, 990000]])])
    dung('28/12 lần trước trả 1 Cái ⇒ dòng Cái đã trả 1 còn 1, dòng Thùng chưa trả', dongXem(d5) === 'dT:0/1/0 dC:1/1/0', dongXem(d5))
    const d6 = await traHang({ xemTruoc: true }, thungCai(), null, [rtNoi('RT-0005', [[1, 990000]]), rtNoi('RT-0006', [[1, 5400000]])])
    dung('28/12 lần trước trả Cái rồi trả Thùng ⇒ Thùng hết, Cái còn 1', dongXem(d6) === 'dT:1/0/0 dC:1/1/0', dongXem(d6))
    const d7 = await traHang({ reason: 'x', returnItems: chon(['dC', 1]) }, thungCai(), null, [rtNoi('RT-0005', [[1, 990000]]), rtNoi('RT-0006', [[1, 5400000]])])
    dung('28/12 trả nốt Cái cuối cùng ⇒ hoàn 990.000, cộng kho 1, phiếu returned', d7.ma === 200 && d7.than?.data?.returnOrder?.totalRefund === 990000 && khoCong(d7) === '1' && d7.than.data.status === 'returned', { ma: d7.ma, ro: d7.than?.data?.returnOrder })
    const d8 = await traHang({ reason: 'x' }, thungCai(), null, [rtNoi('RT-0005', [[1, 990000]])])
    dung('28/12 đã trả 1 Cái, không gửi danh sách ⇒ trả nốt Thùng + 1 Cái = 6.390.000, cộng kho 6 + 1', d8.ma === 200 && d8.than?.data?.returnOrder?.totalRefund === 6390000 && khoCong(d8) === '6,1' && d8.than.data.status === 'returned', { ma: d8.ma, ro: d8.than?.data?.returnOrder, kho: d8.congTon })

    // Chặn theo từng dòng, nêu đúng đơn vị, không ghi gì
    const chanDong: [string, any, any[], RegExp][] = [
        ['2 Thùng khi bán 1 Thùng', { returnItems: chon(['dT', 2]) }, [], /vượt quá số đã bán \(1 Thùng\) của "Nồi"/],
        ['2 Cái khi chỉ còn 1', { returnItems: chon(['dC', 2]) }, [rtNoi('RT-0005', [[1, 990000]])], /còn trả được \(1 Cái\) của "Nồi" — đã bán 2, đã trả 1/],
        ['cùng dòng gửi hai lần, cộng lại quá số bán', { returnItems: chon(['dC', 1], ['dC', 2]) }, [], /Số lượng trả \(3\) vượt quá số đã bán \(2 Cái\)/],
        ['2 Cái đích danh + 2 theo mã hàng khi chỉ còn 1 Thùng', { returnItems: [...chon(['dC', 2]), { productId: 'noi', quantity: 2 }] }, [], /còn trả được \(1\) của "Nồi"/],
        ['dòng không có trên phiếu', { returnItems: chon(['dX', 1]) }, [], /không có dòng hàng vừa chọn — tải lại phiếu/],
        ['dòng của mã khác', { returnItems: [{ dongId: 'dC', productId: 'p1', quantity: 1 }] }, [], /không có dòng hàng vừa chọn/],
        ['số lượng 0', { returnItems: chon(['dC', 0]) }, [], /Chưa ghi số lượng trả của "Nồi"/],
        ['thiếu số lượng', { returnItems: [{ dongId: 'dC', productId: 'noi' }] }, [], /Chưa ghi số lượng trả của "Nồi"/],
        ['số lượng âm', { returnItems: chon(['dC', -1]) }, [], /không được âm/],
        ['số lượng lẻ', { returnItems: chon(['dC', 1.5]) }, [], /phải là số nguyên/],
    ]
    for (const [ten, than, truoc, cau] of chanDong) {
        const r = await traHang({ reason: 'x', ...than }, thungCai(), null, truoc)
        dung(`28/12 chặn: ${ten} ⇒ 400, không ghi`, r.ma === 400 && cau.test(r.than?.error) && !daGhi(r.goi), { ma: r.ma, than: r.than })
    }
    const d9 = await traHang({ xemTruoc: true, returnItems: chon(['dT', 0], ['dC', 0]) }, thungCai())
    dung('28/12 xem trước với số 0 ⇒ 200, chưa chọn gì', d9.ma === 200 && d9.than?.data?.tongHoan === 0, { ma: d9.ma, than: d9.than })

    // Nơi gọi cũ chỉ gửi mã hàng: y như trước; trộn hai kiểu thì dòng đích danh được giữ chỗ trước
    const d10 = await traHang({ reason: 'x', returnItems: [{ productId: 'noi', quantity: 1 }] }, thungCai())
    dung('28/12 chỉ gửi mã hàng ⇒ vẫn chia từ dòng trên xuống như cũ (1 Thùng)', d10.ma === 200 && d10.than?.data?.returnOrder?.totalRefund === 5400000, { ma: d10.ma, ro: d10.than?.data?.returnOrder })
    const d11 = await traHang({ reason: 'x', returnItems: [{ productId: 'noi', quantity: 2 }, { dongId: 'dC', productId: 'noi', quantity: 1 }] }, thungCai())
    dung('28/12 trộn hai kiểu ⇒ dòng đích danh trước, mã hàng lấy phần còn lại: 1 Thùng + 2 Cái', d11.ma === 200 && d11.than?.data?.returnOrder?.totalRefund === 7380000 && khoCong(d11) === '6,2', { ma: d11.ma, than: d11.than, kho: d11.congTon })

    // Giảm giá phiếu, VAT, ghi nợ
    const giam = () => thungCai({ discount: 738000, total: 6642000, amountReceived: 6642000 })
    const d12 = await traHang({ reason: 'x', returnItems: chon(['dC', 1]) }, giam())
    dung('28/12 phiếu giảm 10% ⇒ trả 1 Cái hoàn 891.000', d12.ma === 200 && d12.than?.data?.returnOrder?.totalRefund === 891000 && d12.phieuTra[0].items.create[0].unitPrice === 891000, { ma: d12.ma, ro: d12.than?.data?.returnOrder })
    const d13 = await traHang({ xemTruoc: true }, giam(), null, [rtNoi('RT-0005', [[1, 891000]])])
    dung('28/12 phiếu giảm 10%, lần trước hoàn 891.000 ⇒ nhận ra là 1 Cái', dongXem(d13) === 'dT:0/1/0 dC:1/1/0', dongXem(d13))
    const d14 = await traHang({ reason: 'x', returnItems: chon(['dC', 1]) }, thungCai({ tax: 738000, total: 8118000, amountReceived: 8118000 }))
    dung('28/12 phiếu có VAT 10% ⇒ trả 1 Cái hoàn 1.089.000 (gồm VAT 99.000)', d14.ma === 200 && d14.than?.data?.returnOrder?.totalRefund === 1089000 && ref(d14.so, 'RETVAT-RT-0007')?.amount === 99000, { ma: d14.ma, ro: d14.than?.data?.returnOrder, so: d14.so })
    const d15 = await traHang({ reason: 'x', returnItems: chon(['dC', 1]) }, thungCai({ status: 'partial', customerId: 'c1', customerName: 'Chị Lan', amountReceived: 6880000 }), { id: 'c1', name: 'Chị Lan', phone: '090', debt: 500000 })
    dung('28/12 phiếu còn nợ 500.000 ⇒ trả 1 Cái trừ hết nợ, chi lại 490.000', d15.ma === 200 && d15.than?.data?.returnOrder?.truNo === 500000 && d15.than.data.returnOrder.tienChi === 490000 && d15.noKhach[0]?.amount === 500000, { ma: d15.ma, ro: d15.than?.data?.returnOrder })

    // Chi tiết phiếu: các lần đã trả ghi đúng đơn vị
    const xemPhieu = await goiTuyen({}, thungCai(), null, [rtNoi('RT-0005', [[1, 5400000]], { status: 'cancelled' }), rtNoi('RT-0006', [[1, 990000]]), rtNoi('RT-0007', [[1, 5400000]])], '/:id', {}, 'get')
    dung('28/12 GET phiếu ⇒ lần trả ghi «1 Cái», «1 Thùng»; phiếu trả đã huỷ không giành chỗ của phiếu còn hiệu lực',
        xemPhieu.ma === 200 && xemPhieu.than?.data?.phieuTra?.map((r: any) => r.items.map((i: any) => `${i.quantity} ${i.donVi}×${i.heSo}`).join('+')).join(' | ') === '1 Thùng×6 | 1 Cái×1 | 1 Thùng×6', { ma: xemPhieu.ma, pt: xemPhieu.than?.data?.phieuTra || xemPhieu.than })

    // Hàm chia số đã trả: món rõ giá xếp trước món không rõ giá, thứ tự lập phiếu không làm đổi kết quả
    const hai = thungCai().items, khongGiam = { subtotal: 7380000, giamGiaPhieu: 0 }
    const chia = (mon: any[], p = khongGiam, dong: any[] = hai) => [...chiaSoDaTra(dong, mon.map(([quantity, unitPrice, productId = 'noi']: any) => ({ productId, quantity, unitPrice })), p).theoDong].map(([k, v]) => `${k}:${v}`).join(' ')
    dung('28/12 chia: món không khớp giá nào (phiếu trả bản cũ) theo thứ tự dòng, nhưng sau món rõ giá', chia([[1, 123], [1, 5400000]]) === 'dT:1 dC:1' && chia([[1, 123]]) === 'dT:1 dC:0' && chia([[2, null], [1, 990000]]) === 'dT:1 dC:2', [chia([[1, 123], [1, 5400000]]), chia([[1, 123]]), chia([[2, null], [1, 990000]])])
    const cuaDong = (mon: [number, number][], dong: any[] = hai) => chiaSoDaTra(dong, mon.map(([quantity, unitPrice]) => ({ productId: 'noi', quantity, unitPrice })), { subtotal: 0, giamGiaPhieu: 0 }).dongCuaMon.join(',')
    dung('28/12 chia: từng món về đúng dòng của nó, món không rõ giá không giành chỗ của món rõ giá', cuaDong([[1, 123], [1, 5400000]]) === 'dC,dT' && cuaDong([[1, 990000], [1, 5400000], [1, 990000], [1, 990000]]) === 'dC,dT,dC,', [cuaDong([[1, 123], [1, 5400000]]), cuaDong([[1, 990000], [1, 5400000], [1, 990000], [1, 990000]])])
    dung('28/12 chia: mã lạ / quá số bán thì bỏ phần dư, không âm, không lỗi', chia([[5, 990000], [1, 990000, 'khac'], [1, 990000, null]]) === 'dT:1 dC:2', chia([[5, 990000], [1, 990000, 'khac'], [1, 990000, null]]))
    const cungGia = [{ id: 'a', productId: 'noi', quantity: 3, lineTotal: 300 }, { id: 'b', productId: 'noi', quantity: 5, lineTotal: 500 }, { id: 'c', productId: 'noi', quantity: 1, lineTotal: 550 }]
    dung('28/12 chia: hai dòng cùng giá ⇒ món nằm gọn trong một dòng được ưu tiên; hết chỗ mới tách, không tràn sang dòng khác giá', chia([[4, 100]], { subtotal: 1350, giamGiaPhieu: 0 }, cungGia) === 'a:0 b:4 c:0' && chia([[4, 100], [3, 100]], { subtotal: 1350, giamGiaPhieu: 0 }, cungGia) === 'a:3 b:4 c:0' && chia([[2, 100], [3, 100], [3, 100]], { subtotal: 1350, giamGiaPhieu: 0 }, cungGia) === 'a:3 b:5 c:0',
        [chia([[4, 100], [3, 100]], { subtotal: 1350, giamGiaPhieu: 0 }, cungGia), chia([[2, 100], [3, 100], [3, 100]], { subtotal: 1350, giamGiaPhieu: 0 }, cungGia)])
    // Đơn giá lưu làm tròn đồng (tiền hoàn / số lượng) vẫn phải nhận ra dòng: thử mọi số lượng với giá lẻ + giảm giá phiếu lẻ
    let lech = 0, thu = 0
    for (let gia = 9990; gia < 10040; gia += 7) for (const giamGiaPhieu of [0, 1, 777, 12345]) {
        const dong = [{ id: 'x', productId: 'noi', quantity: 7, lineTotal: gia * 7 - 3 }, { id: 'y', productId: 'noi', quantity: 11, lineTotal: Math.round(gia * 11 * 0.97) }]
        const p = { subtotal: dong[0].lineTotal + dong[1].lineTotal, giamGiaPhieu }
        for (const d of dong) for (let sl = 1; sl <= d.quantity; sl++) {
            thu++
            const kq = chiaSoDaTra(dong, [{ productId: 'noi', quantity: sl, unitPrice: Math.round(giaTriTraCuaDong(d, sl, p) / sl) }], p)
            if (kq.dongCuaMon[0] !== d.id || kq.theoDong.get(d.id) !== sl) lech++
        }
    }
    dung(`28/12 chia: ${thu} lượt giá lẻ, giảm giá lẻ ⇒ luôn nhận ra đúng dòng`, lech === 0 && thu > 500, { lech, thu })
    dung('28/12 gắn đơn vị: món không có trên phiếu ⇒ để trống, không bịa', ganDonViMonTra([{ items: [{ productId: 'khac', quantity: 1, unitPrice: 1 }, { productId: null, quantity: 1, unitPrice: 990000 }] }], hai, khongGiam)[0].items!.every((i: any) => i.donVi === null && i.heSo === 1))

    // Ghi bù bút toán giá vốn (Đối chiếu sổ sách, Đồng bộ bút toán): số lượng theo thẻ kho, không theo đơn vị đã bán
    const giaKho = (theKho: any[]) => ({ inventoryTransaction: { findMany: async (a: any) => { hoiKho = a.where; return theKho } }, product: { findUnique: async () => ({ costPrice: 700000 }) } })
    let hoiKho: any = null
    const monTra = [{ productId: 'noi', quantity: 1, restocked: true }, { productId: 'noi', quantity: 1, restocked: true }, { productId: 'hong', quantity: 9, restocked: false }]
    const gv = await giaVonHangTraLai(giaKho([{ productId: 'noi', quantity: 6 }, { productId: 'noi', quantity: 1 }]), { code: 'RT-0009', items: monTra })
    dung('28/12 ghi bù: trả 1 Thùng + 1 Cái ⇒ giá vốn 7 cái = 4.900.000 (bản trước 1.400.000), chỉ hỏi thẻ kho của đúng phiếu trả', gv === 4900000 && hoiKho?.referenceId === 'RT-0009' && hoiKho?.type === 'return' && JSON.stringify(hoiKho?.productId?.in) === '["noi"]', { gv, hoiKho })
    dung('28/12 ghi bù: không có thẻ kho ⇒ dùng số trên phiếu trả như trước; hàng không nhập lại ⇒ 0', await giaVonHangTraLai(giaKho([]), { code: 'X', items: monTra }) === 1400000 && await giaVonHangTraLai(giaKho([]), { code: 'X', items: [monTra[2]] }) === 0)

    // ════════ THU NỢ THEO PHIẾU (02/12/2026) ════════
    const buocThu = cacBuoc(transactionsRouter, 'put', '/:id/pay-debt')
    dung('tìm được PUT /:id/pay-debt', buocThu.length === 3, buocThu.length)
    const noTra = () => ({ ...phieuMau(), status: 'partial', customerId: 'c1', customerName: 'Chị Lan', amountReceived: 100000 })
    const traTruNo = [{ code: 'RT-0005', transactionId: 't1', originalInvoice: 'HD-000123', refundMethod: 'debt', totalRefund: 100000, refundAmount: 0, items: [] }]
    const t1 = await goiTuyen({ amount: 150000 }, noTra(), { id: 'c1', name: 'Chị Lan', phone: '090', debt: 100000 }, traTruNo, '/:id/pay-debt')
    dung('thu nợ: nợ 200.000 đã trừ 100.000 bằng hàng ⇒ còn 100.000; thu 150.000 ⇒ 400, không ghi', t1.ma === 400 && /vượt quá nợ còn lại/.test(t1.than?.error) && !daGhi(t1.goi), { ma: t1.ma, than: t1.than })
    const t2 = await goiTuyen({}, noTra(), { id: 'c1', name: 'Chị Lan', phone: '090', debt: 100000 }, traTruNo, '/:id/pay-debt')
    dung('thu nợ không ghi số ⇒ thu đúng phần còn 100.000, phiếu completed, bút toán COLLECT- 100.000',
        t2.ma === 200 && t2.thanhToan[0]?.amount === 100000 && t2.than?.data?.status === 'completed' && ref(t2.so, 'COLLECT-HD-000123')?.amount === 100000 && t2.than?.data?.conNo === 0,
        { ma: t2.ma, tt: t2.thanhToan, so: t2.so, st: t2.than?.data?.status })
    const t3 = await goiTuyen({ amount: 50000, paymentType: 'transfer' }, noTra(), { id: 'c1', name: 'Chị Lan', phone: '090', debt: 20000 }, [], '/:id/pay-debt')
    dung('thu nợ khi Customer.debt lệch thấp (20.000) ⇒ nợ khách trừ 20.000 nhưng bút toán ghi ĐỦ 50.000 Nợ 112',
        t3.ma === 200 && t3.noKhach[0]?.amount === 20000 && ref(t3.so, 'COLLECT-')?.amount === 50000 && ref(t3.so, 'COLLECT-')?.debitAccount === '112' && t3.than?.data?.status === 'partial',
        { ma: t3.ma, no: t3.noKhach, so: t3.so })
    const t4 = await goiTuyen({ amount: 50000, paymentType: 'bank' }, noTra(), null, [], '/:id/pay-debt')
    dung('thu nợ hình thức lạ ("bank") ⇒ 400, không ghi', t4.ma === 400 && !daGhi(t4.goi), { ma: t4.ma, than: t4.than })
    const t5 = await goiTuyen({ amount: 50000 }, noTra(), null, [], '/:id/pay-debt', { tranhGianh: true })
    dung('thu nợ khi thao tác khác vừa thu / trả ⇒ 409, không tạo dòng thanh toán, không ghi sổ', t5.ma === 409 && !t5.goi.includes('payment.create') && !t5.so.length, { ma: t5.ma, than: t5.than, goi: t5.goi })
    const t6 = await goiTuyen({ amount: 50000 }, { ...noTra(), createdByName: 'KiotViet Sync' }, null, [], '/:id/pay-debt')
    dung('thu nợ phiếu KiotViet ⇒ 409 PHIEU_DONG_BO, không ghi', t6.ma === 409 && t6.than?.code === 'PHIEU_DONG_BO' && !daGhi(t6.goi), { ma: t6.ma, than: t6.than })
    const t7 = await goiTuyen({ amount: 50000 }, phieuMau(), null, [], '/:id/pay-debt')
    dung('thu nợ phiếu đã thu đủ ⇒ 400', t7.ma === 400 && !daGhi(t7.goi), { ma: t7.ma, than: t7.than })

    // ── HUỶ PHIẾU đã có trả hàng ⇒ chặn (huỷ sẽ hoàn kho + trừ doanh số lần nữa phần đã trả) ──
    const buocHuy = cacBuoc(transactionsRouter, 'put', '/:id/void')
    dung('tìm được PUT /:id/void', buocHuy.length === 3, buocHuy.length)
    const v1 = await traHang({}, { ...phieuMau(), returnedAt: new Date() }, null, [], '/:id/void')
    dung('huỷ phiếu có returnedAt ⇒ 400, KHÔNG ghi', v1.ma === 400 && /đã có trả hàng/.test(v1.than?.error) && !daGhi(v1.goi), { ma: v1.ma, than: v1.than, goi: v1.goi })
    const v2 = await traHang({}, phieuMau(), null, [rt('RT-0003', [['p1', 1]])], '/:id/void')
    dung('huỷ phiếu có phiếu RT- còn hiệu lực ⇒ 400 nêu mã RT-0003', v2.ma === 400 && /RT-0003/.test(v2.than?.error) && !daGhi(v2.goi), { ma: v2.ma, than: v2.than })
    const v3 = await traHang({}, phieuMau(), null, [], '/:id/void')
    dung('huỷ phiếu CHƯA trả gì ⇒ qua chốt chặn, huỷ được (200, voided)', v3.goi.includes('returnOrder.findFirst') && v3.goi.includes('$transaction') && v3.ma === 200 && v3.than?.data?.status === 'voided', { ma: v3.ma, than: v3.than, goi: v3.goi.slice(0, 8) })
    const v4 = await traHang({}, phieuMau(), null, [], '/:id/void', { tranhGianh: true })
    dung('02/12 huỷ khi thao tác khác vừa huỷ / trả ⇒ 409, không cộng kho', v4.ma === 409 && !v4.goi.includes('product.update'), { ma: v4.ma, than: v4.than, goi: v4.goi })
    const v5 = await traHang({}, { ...phieuMau(), createdByName: 'KiotViet Sync' }, null, [], '/:id/void')
    dung('02/12 huỷ phiếu KiotViet ⇒ 409 PHIEU_DONG_BO, không ghi', v5.ma === 409 && v5.than?.code === 'PHIEU_DONG_BO' && !daGhi(v5.goi), { ma: v5.ma, than: v5.than })
    const v6 = await traHang({}, { ...phieuMau(), vatStatus: 'issued', vatInvoiceNumber: '0000123' }, null, [], '/:id/void')
    dung('02/12 huỷ phiếu đã xuất HĐĐT chưa xác nhận ⇒ 409 CAN_XAC_NHAN_HDDT, không ghi', v6.ma === 409 && v6.than?.code === 'CAN_XAC_NHAN_HDDT' && !daGhi(v6.goi), { ma: v6.ma, than: v6.than })
    const v7 = await traHang({ xacNhanHddt: true, lyDo: 'Khách đổi ý' }, { ...phieuMau(), vatStatus: 'issued' }, null, [], '/:id/void')
    dung('02/12 huỷ có xác nhận HĐĐT + lý do ⇒ 200, ghi chú có dấu huỷ + lý do + nhắc HĐĐT', v7.ma === 200 && /\[Huỷ \d{2}:\d{2} \d{2}\/\d{2}\/\d{4} — Thu Ngân: Khách đổi ý — ĐÃ xuất HĐĐT/.test(v7.than?.data?.notes || ''), { ma: v7.ma, notes: v7.than?.data?.notes })

    console.log(`\n${tong - loi}/${tong} ca đạt${loi ? ` — ${loi} HỎNG` : ''}`)
    process.exit(loi ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
