/**
 * Kiểm LẦN TRẢ NỢ THEO HOÁ ĐƠN ĐÚNG NGÀY TRẢ — npx tsx scripts/check-tra-no-hoa-don.ts
 *
 * Vì sao có bộ này (05/12/2026): `Payment` không có cột ngày ⇒ Lịch sử công nợ (web + hộp «Lịch sử nợ» của app PC) đặt mọi
 * lần khách trả nợ theo hoá đơn (PUT /transactions/:id/pay-debt) ở NGÀY HOÁ ĐƠN — trả sau nhiều ngày vẫn hiện như trả lúc
 * mua, dư nợ chạy sai thứ tự; thu ngân gõ tham chiếu riêng thì lần trả bị gộp vào dòng «thu lúc bán». Nay giờ thật = giờ bút
 * toán COLLECT-<HĐ>-<payment.id> (lib/traNoTheoHoaDon — cùng nguồn với Dòng Tiền). Bộ này giữ:
 *   A. trả sau nhiều ngày ⇒ dòng ĐÚNG NGÀY TRẢ, cùng id / số tiền / hoaDonId; dư nợ chạy đúng thứ tự;
 *   B. tham chiếu gõ tay có bút toán ⇒ dòng RIÊNG; dòng thu lúc bán chỉ còn tiền thu lúc bán (hết thì không còn dòng);
 *   C. không có khoá đích danh ⇒ GIỮ ngày hoá đơn, kể cả khi có dòng sổ «Thanh toán nợ HĐ» cùng số tiền ở ngày khác
 *      (không đoán); khoá mang số HĐ khác / phiếu thu KiotViet / dòng 'credit' không bị đem đi tra;
 *   D. đọc bút toán hỏng ⇒ đúng như cũ, không sập; số dư cuối = nợ khách; mọi id cũ còn nguyên, cùng hoaDonId;
 *   E. huỷ phiếu thu (POST /customers/:id/cancel-receipt) khớp ĐÚNG dòng đang hiện: dòng «…-receipt» chỉ huỷ phần thu lúc
 *      bán; dòng trả nợ tách ra huỷ được theo id của nó; đọc bút toán hỏng ⇒ 500, không huỷ gì;
 *   F. (28/12/2026) phiếu trả lập ở Giao dịch / quầy: mỗi phiếu trả một dòng theo giá trị hàng, tiền chi lại một dòng ngược dấu ⇒
 *      dư nợ trước MỌI hoá đơn («Nợ cũ» in trên hoá đơn) đúng, không đẻ dư đầu kỳ; phiếu trả không ghi rõ cách hoàn ⇒ như cũ.
 * Không DB: kho giả trong bộ nhớ; route chạy THẬT (bỏ authMiddleware, gắn sẵn req.user). Dữ liệu GIẢ — repo công khai.
 */
process.env.DATABASE_URL = process.env.DATABASE_URL_KIEM || 'postgresql://kiem@127.0.0.1:1/kiem'   // không ca nào được chạm DB thật

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe)}` : ''}`) }
}
const t = (iso: string) => new Date(iso)

/* ─── Kho giả: đủ cho buildDebtHistory + POST /:id/cancel-receipt ─────────────────────────────────────────────── */
function khoGia(goc: { khach: any[]; phieu: any[]; tien: any[]; dongNo?: any[]; but?: any[]; tra?: any[]; hongBut?: boolean }) {
    let seq = 0
    const s = {
        khach: goc.khach.map(k => ({ ...k })), phieu: goc.phieu.map(p => ({ ...p })), tien: goc.tien.map(p => ({ ...p })),
        dongNo: (goc.dongNo ?? []).map(e => ({ ...e })), but: (goc.but ?? []).map(b => ({ ...b })), khoaDaHoi: [] as string[],
        tra: goc.tra ?? [], lanDocTra: 0,
    }
    const kemThanhToan = (x: any) => ({ ...x, payments: s.tien.filter(p => p.transactionId === x.id).map(p => ({ ...p })) })
    const db: any = {
        _s: s,
        customer: {
            findFirst: async ({ where }: any) => s.khach.find(k => k.id === where.id) ?? null,
            findUnique: async ({ where }: any) => s.khach.find(k => k.id === where.id) ?? null,
            update: async ({ where, data }: any) => {
                const k = s.khach.find(x => x.id === where.id)
                if (data.debt?.increment !== undefined) k.debt += data.debt.increment
                return k
            },
        },
        transaction: {
            findMany: async ({ where }: any) => s.phieu
                .filter(x => where.OR.some((o: any) => o.customerId !== undefined && o.customerId !== null && o.customerId === x.customerId))
                .sort((a, b) => a.createdAt - b.createdAt).map(kemThanhToan),
            findUnique: async ({ where }: any) => { const x = s.phieu.find(p => p.id === where.id); return x ? kemThanhToan(x) : null },
            update: async ({ where, data }: any) => { const x = s.phieu.find(p => p.id === where.id); Object.assign(x, data); return x },
            // cancel-receipt giành phiếu bằng updateMany có điều kiện (05/12/2026)
            updateMany: async ({ where, data }: any) => {
                const x = s.phieu.find(p => p.id === where.id && (where.status === undefined || p.status === where.status)
                    && (where.amountReceived === undefined || p.amountReceived === where.amountReceived))
                if (!x) return { count: 0 }
                Object.assign(x, data)
                return { count: 1 }
            },
        },
        payment: {
            findUnique: async ({ where, include }: any) => {
                const p = s.tien.find(x => x.id === where.id)
                if (!p) return null
                return include?.transaction ? { ...p, transaction: { ...s.phieu.find(x => x.id === p.transactionId) } } : { ...p }
            },
            delete: async ({ where }: any) => { s.tien = s.tien.filter(p => p.id !== where.id) },
            deleteMany: async ({ where }: any) => {
                const ids: string[] = typeof where.id === 'string' ? [where.id] : where.id.in
                const n = s.tien.length
                s.tien = s.tien.filter(p => !ids.includes(p.id))
                return { count: n - s.tien.length }
            },
            update: async ({ where, data }: any) => { const p = s.tien.find(x => x.id === where.id); Object.assign(p, data); return p },
            create: async ({ data }: any) => { const p = { id: `pay${++seq}`, ...data }; s.tien.push(p); return p },
        },
        debtEntry: {
            findMany: async ({ where }: any) => s.dongNo.filter(e => e.customerId === where.customerId).sort((a, b) => a.createdAt - b.createdAt),
            findUnique: async ({ where }: any) => s.dongNo.find(e => e.id === where.id) ?? null,
            create: async ({ data }: any) => { const e = { id: `de${++seq}`, createdAt: new Date(), ...data }; s.dongNo.push(e); return e },
        },
        journalEntry: {
            // khoá đích danh: `reference: '<khoá>'` (reverseJournalByReference) hoặc `reference: { in: [...] }`
            findMany: async ({ where }: any) => {
                if (goc.hongBut) throw Object.assign(new Error("Can't reach database server"), { code: 'P1001' })
                const khoa: string[] = typeof where.reference === 'string' ? [where.reference] : where.reference.in
                s.khoaDaHoi.push(...khoa)
                return s.but.filter(b => khoa.includes(b.reference)).map(b => ({ ...b }))
            },
            // bút toán đảo của cancel-receipt (lib/daoThuHoaDon, 05/12/2026) — reference unique như CSDL thật
            create: async ({ data }: any) => {
                if (s.but.some(b => b.reference === data.reference)) throw Object.assign(new Error('Unique constraint failed on the fields: (`reference`)'), { code: 'P2002' })
                const b = { id: `je${++seq}`, createdAt: new Date(), ...data }
                s.but.push(b)
                return b
            },
        },
        returnOrder: {
            // lọc THẬT theo điều kiện đưa vào: thiếu điều kiện là đếm đôi với phiếu trả KiotViet
            findMany: async ({ where }: any) => {
                s.lanDocTra++
                const hop = (r: any, w: any) => Object.entries(w).every(([k, v]: any) => k === 'OR'
                    ? v.some((o: any) => hop(r, o)) : (v && typeof v === 'object' ? v.in.includes(r[k]) : r[k] === v))
                return s.tra.filter((r: any) => hop(r, where))
            },
        },
        cashReceipt: { findMany: async () => [] },
        user: { findUnique: async () => ({ id: 'u1', name: 'Thu Ngân' }) },
        auditLog: { create: async () => ({}) },
        $transaction: async (fn: any) => fn(db),
        $queryRawUnsafe: async () => [],   // bảng PhieuThuKV: không phiếu thu KiotViet nào biết ngày
    }
    return db
}

/* ─── Một khách, bốn hoá đơn ─────────────────────────────────────────────────────────────────────────────────────
 * a1 HD301 bán 1.000 (thu lúc bán 200, ghi nợ 800) — khách trả 300 «Thanh toán nợ» sau 5 ngày, 250 gõ tay sau 8 ngày
 * a2 HD302 bán chịu 400 — nằm GIỮA ngày bán a1 và ngày trả nợ của a1 (canh thứ tự dư nợ)
 * a3 HD303 bán chịu 500 — hai lần trả 100: y1 KHÔNG có bút toán (đường cũ), y2 có bút toán ngày 15/08; sổ nợ có HAI dòng
 *    «Thanh toán nợ HĐ HD303» 100 (12/08 và 15/08) — ghép theo số tiền là đoán ⇒ y1 phải giữ ngày hoá đơn
 * a4 HD304 bán 150 thu đủ lúc bán: 120 tham chiếu tay (bút toán mang số HĐ KHÁC) + 30 phiếu thu KiotViet TT777
 * Nợ = 2.050 bán − 1.100 thu = 950 */
const KH = { id: 'k1', name: 'Cửa hàng A', phone: '0900', debt: 950 }
const PHIEU = [
    { id: 'a1', receiptNumber: 'HD301', customerId: 'k1', status: 'partial', total: 1000, amountReceived: 750, createdAt: t('2026-08-01T02:00:00Z') },
    { id: 'a2', receiptNumber: 'HD302', customerId: 'k1', status: 'partial', total: 400, amountReceived: 0, createdAt: t('2026-08-03T02:00:00Z') },
    { id: 'a3', receiptNumber: 'HD303', customerId: 'k1', status: 'partial', total: 500, amountReceived: 200, createdAt: t('2026-08-04T02:00:00Z') },
    { id: 'a4', receiptNumber: 'HD304', customerId: 'k1', status: 'completed', total: 150, amountReceived: 150, createdAt: t('2026-08-05T02:00:00Z') },
]
const TIEN = [
    { id: 'x1', transactionId: 'a1', type: 'cash', amount: 200, reference: null },
    { id: 'x2', transactionId: 'a1', type: 'credit', amount: 800, reference: null },
    { id: 'x3', transactionId: 'a1', type: 'transfer', amount: 300, reference: 'Thanh toán nợ HD301' },
    { id: 'x4', transactionId: 'a1', type: 'cash', amount: 250, reference: 'CK VCB 0912' },           // thu ngân gõ tham chiếu
    { id: 'w1', transactionId: 'a2', type: 'credit', amount: 400, reference: null },
    { id: 'y1', transactionId: 'a3', type: 'cash', amount: 100, reference: 'Thanh toán nợ HD303' },    // không có bút toán
    { id: 'y2', transactionId: 'a3', type: 'cash', amount: 100, reference: 'Thanh toán nợ HD303' },
    { id: 'y3', transactionId: 'a3', type: 'credit', amount: 500, reference: null },
    { id: 'z1', transactionId: 'a4', type: 'cash', amount: 120, reference: 'Khách chuyển khoản' },
    { id: 'z2', transactionId: 'a4', type: 'cash', amount: 30, reference: 'TT777' },                   // phiếu thu KiotViet
]
const BUT = [
    { reference: 'COLLECT-HD301-x3', createdAt: t('2026-08-06T03:00:00Z') },
    { reference: 'COLLECT-HD301-x4', createdAt: t('2026-08-09T04:00:00Z') },
    { reference: 'COLLECT-HD303-y2', createdAt: t('2026-08-15T05:00:00Z') },
    { reference: 'COLLECT-HD999-z1', createdAt: t('2026-08-20T01:00:00Z') },   // số HĐ khác ⇒ không phải lần trả nợ của HD304
    { reference: 'COLLECT-HD304-z2', createdAt: t('2026-08-21T01:00:00Z') },   // phiếu thu KiotViet ⇒ không đem đi tra
    { reference: 'COLLECT-HD301-x2', createdAt: t('2026-08-22T01:00:00Z') },   // dòng 'credit' ⇒ không đem đi tra
]
const DONG_NO = [
    { id: 'e1', customerId: 'k1', type: 'payment', amount: 300, description: 'Thanh toán nợ HĐ HD301', createdAt: t('2026-08-06T03:00:00Z') },
    { id: 'e2', customerId: 'k1', type: 'payment', amount: 250, description: 'Thanh toán nợ HĐ HD301', createdAt: t('2026-08-09T04:00:00Z') },
    { id: 'e3', customerId: 'k1', type: 'payment', amount: 100, description: 'Thanh toán nợ HĐ HD303', createdAt: t('2026-08-12T03:00:00Z') },
    { id: 'e4', customerId: 'k1', type: 'payment', amount: 100, description: 'Thanh toán nợ HĐ HD303', createdAt: t('2026-08-15T05:00:00Z') },
]
const kho = (o: { hongBut?: boolean } = {}) => khoGia({ khach: [KH], phieu: PHIEU, tien: TIEN, dongNo: DONG_NO, but: BUT, ...o })

async function huyPhieu(db: any, entryId: string) {
    const router = (await import('../src/routes/customers')).default as any
    const buoc: Function[] = router.stack.find((l: any) => l.route?.path === '/:id/cancel-receipt' && l.route.methods.post)?.route.stack.map((l: any) => l.handle) || []
    const req: any = { params: { id: 'k1' }, body: { entryId }, headers: {}, storePrisma: db, user: { userId: 'u1', email: 'a@b.c', role: 'admin', storeSchema: 'store_thu' } }
    const res: any = { ma: 200, than: null as any, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }   // bỏ authMiddleware
    return { soBuoc: buoc.length, ma: res.ma, than: res.than }
}

async function main() {
    const { buildDebtHistory } = await import('../src/routes/customers')
    const { history: ls } = await buildDebtHistory(kho(), 'k1')
    const dong = (id: string) => ls.find((h: any) => h.id === id)
    const viTri = (id: string) => ls.findIndex((h: any) => h.id === id)   // mới nhất trước: chỉ số nhỏ = xảy ra SAU

    console.log('— A. Trả sau nhiều ngày ⇒ đúng ngày trả —')
    const x3 = dong('x3')
    ok('1. «Thanh toán nợ» trả sau 5 ngày ⇒ dòng ở ĐÚNG giờ trả (giờ bút toán COLLECT-HD301-x3), không phải ngày hoá đơn',
        x3?.date === '2026-08-06T03:00:00.000Z', x3)
    ok('2. … cùng id (= Payment.id), cùng số tiền, cùng hoaDonId, cùng mã PT như trước',
        x3?.amount === -300 && x3?.hoaDonId === 'a1' && x3?.code === 'PT301' && x3?.type === 'payment', x3)
    ok('3. dư nợ chạy đúng thứ tự: hoá đơn HD302 (bán 03/08) KHÔNG tính khoản trả ngày 06/08 ⇒ dư 1.200 (cũ 650)',
        dong('a2')?.balance === 1200, dong('a2'))
    ok('4. … và dòng trả 06/08 đứng SAU HD302 trong sổ, dư sau khi trả = 1.300',
        viTri('x3') < viTri('a2') && x3?.balance === 1300, { x3: viTri('x3'), a2: viTri('a2'), x3bal: x3?.balance })

    console.log('— B. Tham chiếu gõ tay ⇒ dòng riêng —')
    const x4 = dong('x4')
    ok('5. trả nợ tham chiếu gõ tay («CK VCB …») có bút toán ⇒ dòng RIÊNG đúng giờ trả 09/08, gắn hoá đơn HD301',
        x4?.date === '2026-08-09T04:00:00.000Z' && x4?.amount === -250 && x4?.hoaDonId === 'a1' && x4?.type === 'payment' && x4?.label === 'Phiếu thu', x4)
    ok('6. dòng thu lúc bán (a1-receipt) chỉ còn tiền thu LÚC BÁN −200 (cũ −450 gộp cả lần trả nợ)',
        dong('a1-receipt')?.amount === -200 && dong('a1-receipt')?.date === '2026-08-01T02:00:00.000Z', dong('a1-receipt'))
    {
        const { history: lsB } = await buildDebtHistory(khoGia({
            khach: [{ ...KH, debt: 400 }],
            phieu: [{ id: 'b1', receiptNumber: 'HD401', customerId: 'k1', status: 'partial', total: 600, amountReceived: 200, createdAt: t('2026-09-01T02:00:00Z') }],
            tien: [{ id: 'm1', transactionId: 'b1', type: 'credit', amount: 600, reference: null },
                { id: 'm2', transactionId: 'b1', type: 'ewallet', amount: 200, reference: 'Momo 7731' }],
            but: [{ reference: 'COLLECT-HD401-m2', createdAt: t('2026-09-10T08:00:00Z') }],
        }), 'k1')
        ok('7. hoá đơn bán chịu trọn, khoản duy nhất là trả nợ gõ tay ⇒ KHÔNG còn dòng thu lúc bán, dòng m2 ở 10/09; dư cuối 400',
            !lsB.some((h: any) => h.id === 'b1-receipt') && lsB.find((h: any) => h.id === 'm2')?.date === '2026-09-10T08:00:00.000Z' && Math.round(lsB[0].balance) === 400, lsB)
    }

    console.log('— C. Không có khoá đích danh ⇒ giữ ngày cũ (không đoán) —')
    ok('8. «Thanh toán nợ» KHÔNG có bút toán ⇒ GIỮ ngày hoá đơn 04/08, dù sổ nợ có dòng «Thanh toán nợ HĐ HD303» 100 ngày 12/08 (ghép theo số tiền là đoán)',
        dong('y1')?.date === '2026-08-04T02:00:00.000Z' && dong('y1')?.amount === -100, dong('y1'))
    ok('9. … lần trả cùng hoá đơn, cùng số tiền mà CÓ bút toán thì vẫn sang đúng 15/08',
        dong('y2')?.date === '2026-08-15T05:00:00.000Z' && dong('y2')?.hoaDonId === 'a3', dong('y2'))
    ok('10. bút toán mang số HĐ KHÁC (COLLECT-HD999-z1) không kéo khoản thu của HD304 đi: vẫn trong dòng thu lúc bán −150 ngày 05/08',
        !dong('z1') && !dong('z2') && dong('a4-receipt')?.amount === -150 && dong('a4-receipt')?.date === '2026-08-05T02:00:00.000Z', dong('a4-receipt'))
    {
        const db = kho()
        await buildDebtHistory(db, 'k1')
        const hoi: string[] = db._s.khoaDaHoi
        ok('11. chỉ tra bút toán cho khoản TIỀN thật: không hỏi dòng \'credit\' (x2, w1, y3) và phiếu thu KiotViet (TT777)',
            hoi.includes('COLLECT-HD301-x1') && hoi.includes('COLLECT-HD304-z1')
            && !['COLLECT-HD301-x2', 'COLLECT-HD302-w1', 'COLLECT-HD303-y3', 'COLLECT-HD304-z2'].some(k => hoi.includes(k)), hoi)
    }

    console.log('— D. Đọc hỏng ⇒ như cũ; số dư cuối không đổi; id cũ còn nguyên —')
    const loiGhi: any[] = []
    const errGoc = console.error
    console.error = (...a: any[]) => { loiGhi.push(a) }
    let lsCu: any[] = []
    try { lsCu = (await buildDebtHistory(kho({ hongBut: true }), 'k1')).history } finally { console.error = errGoc }
    const cu = (id: string) => lsCu.find((h: any) => h.id === id)
    ok('12. không đọc được bút toán ⇒ không sập, ghi log, mọi lần trả nợ ở ngày hoá đơn như cũ',
        lsCu.length > 0 && loiGhi.some(a => String(a[0]).includes('giờ trả nợ')) && cu('x3')?.date === '2026-08-01T02:00:00.000Z' && cu('y2')?.date === '2026-08-04T02:00:00.000Z',
        { loi: loiGhi.length, x3: cu('x3'), y2: cu('y2') })
    ok('13. … và khoản gõ tay nằm lại trong dòng thu lúc bán như cũ (−450), không có dòng x4',
        cu('a1-receipt')?.amount === -450 && !cu('x4'), cu('a1-receipt'))
    const tong = (a: any[]) => Math.round(a.filter((h: any) => h.id !== 'opening-balance').reduce((s: number, h: any) => s + h.amount, 0))
    ok('14. số dư dòng mới nhất = nợ khách 950 ở CẢ HAI cách, không phát sinh «Dư nợ đầu kỳ», tổng phát sinh như nhau',
        Math.round(ls[0].balance) === 950 && Math.round(lsCu[0].balance) === 950 && !ls.some((h: any) => h.id === 'opening-balance')
        && tong(ls) === 950 && tong(lsCu) === 950, { moi: ls[0], cu: lsCu[0] })
    const idMoi = new Set(ls.map((h: any) => h.id))
    ok('15. mọi id của sổ cũ còn nguyên ở sổ mới, cùng hoaDonId; dòng thêm DUY NHẤT là khoản gõ tay x4',
        lsCu.every((h: any) => idMoi.has(h.id) && dong(h.id)?.hoaDonId === h.hoaDonId)
        && JSON.stringify(ls.map((h: any) => h.id).filter((id: string) => !lsCu.some((h: any) => h.id === id))) === '["x4"]',
        { moi: [...idMoi], cu: lsCu.map((h: any) => h.id) })
    const traNo = ls.filter((h: any) => ['x3', 'x4', 'y1', 'y2'].includes(h.id))
    ok('16. mỗi dòng trả nợ mang đúng số tiền của Payment của nó (chỉ đổi ngày, không đổi tiền)',
        traNo.length === 4 && traNo.every((h: any) => h.amount === -TIEN.find(p => p.id === h.id)!.amount), traNo)

    console.log('— E. Huỷ phiếu thu khớp đúng dòng đang hiện —')
    {
        const db = kho()
        const kq = await huyPhieu(db, 'a1-receipt')
        ok('17. tìm thấy route POST /:id/cancel-receipt (bộ kiểm không chạy rỗng)', kq.soBuoc >= 2, kq.soBuoc)
        ok('18. huỷ dòng thu lúc bán HD301 ⇒ huỷ ĐÚNG 200 đang hiện (cũ: 450 — cuốn theo khoản trả nợ gõ tay)',
            kq.ma === 200 && kq.than?.data?.amount === 200 && kq.than?.data?.scope === 'sale-receipt', kq)
        ok('19. … khoản thu lúc bán bị gỡ, hai lần trả nợ (x3, x4) còn nguyên; nợ khách +200',
            !db._s.tien.some((p: any) => p.id === 'x1') && db._s.tien.some((p: any) => p.id === 'x3') && db._s.tien.some((p: any) => p.id === 'x4')
            && db._s.khach[0].debt === 1150, { tien: db._s.tien.filter((p: any) => p.transactionId === 'a1'), no: db._s.khach[0].debt })
        const { history: sau } = await buildDebtHistory(db, 'k1')
        ok('20. sổ sau khi huỷ: không còn dòng a1-receipt, x3/x4 vẫn đúng ngày, dòng mới nhất = nợ mới 1.150',
            !sau.some((h: any) => h.id === 'a1-receipt') && sau.find((h: any) => h.id === 'x4')?.date === '2026-08-09T04:00:00.000Z' && Math.round(sau[0].balance) === 1150, sau[0])
    }
    {
        const db = kho()
        const kq = await huyPhieu(db, 'x4')
        ok('21. dòng trả nợ gõ tay (id = Payment.id) huỷ được như một lần thu nợ: 250, scope debt-payment',
            kq.ma === 200 && kq.than?.data?.amount === 250 && kq.than?.data?.scope === 'debt-payment' && !db._s.tien.some((p: any) => p.id === 'x4')
            && db._s.phieu.find((x: any) => x.id === 'a1').amountReceived === 500, kq)
    }
    {
        const db = kho()
        const kq = await huyPhieu(db, 'z1')
        ok('22. khoản tham chiếu tay KHÔNG có bút toán đích danh (đang nằm trong dòng thu lúc bán) ⇒ vẫn từ chối như cũ, không đổi gì',
            kq.ma === 400 && db._s.tien.some((p: any) => p.id === 'z1') && db._s.khach[0].debt === 950, kq)
    }
    {
        const db = kho({ hongBut: true })
        const errG = console.error
        console.error = () => { }
        let kq: any
        try { kq = await huyPhieu(db, 'a1-receipt') } finally { console.error = errG }
        ok('23. không đọc được bút toán lúc huỷ dòng thu lúc bán ⇒ 500, KHÔNG gỡ khoản nào, nợ khách giữ nguyên',
            kq.ma === 500 && db._s.tien.length === TIEN.length && db._s.khach[0].debt === 950, { ma: kq.ma, tien: db._s.tien.length })
    }

    console.log('— F. Phiếu trả lập ở Giao dịch / quầy —')
    {
        /* Khách nợ sẵn 50. c1 HD501 bán 120 trả 20, sau đó trả bớt 24 trừ hết vào nợ. c2 HD502 bán 100 đã trả đủ, trả hết hàng, chi lại 100 tiền
         * mặt. c3 HD503 bán chịu 80 trả trước 30, trả hết: trừ nợ 50, chi lại 30. c4 HD504 trả cả phiếu theo kiểu cũ (phiếu trả không ghi cách
         * hoàn). c5 HD505 huỷ rồi. c6 HD506 bán chịu 40 SAU mọi lần trả. Nợ = 50 + (120 − 20 − 24) + 0 + 0 + 0 + 40 = 166. */
        const phieu = [
            { id: 'c1', receiptNumber: 'HD501', customerId: 'k1', status: 'partial', total: 120, returnedAt: t('2026-10-05T02:00:00Z'), createdAt: t('2026-10-01T02:00:00Z') },
            { id: 'c2', receiptNumber: 'HD502', customerId: 'k1', status: 'returned', total: 100, returnedAt: t('2026-10-06T02:00:00Z'), createdAt: t('2026-10-02T02:00:00Z') },
            { id: 'c3', receiptNumber: 'HD503', customerId: 'k1', status: 'returned', total: 80, returnedAt: t('2026-10-07T02:00:00Z'), createdAt: t('2026-10-03T02:00:00Z') },
            { id: 'c4', receiptNumber: 'HD504', customerId: 'k1', status: 'returned', total: 60, returnedAt: t('2026-10-08T02:00:00Z'), createdAt: t('2026-10-04T02:00:00Z') },
            { id: 'c5', receiptNumber: 'HD505', customerId: 'k1', status: 'voided', total: 70, returnedAt: t('2026-10-08T05:00:00Z'), createdAt: t('2026-10-04T03:00:00Z') },
            { id: 'c6', receiptNumber: 'HD506', customerId: 'k1', status: 'partial', total: 40, createdAt: t('2026-10-09T02:00:00Z') },
        ]
        const tien = [
            { id: 'f1', transactionId: 'c1', type: 'cash', amount: 20, reference: null },
            { id: 'f2', transactionId: 'c2', type: 'cash', amount: 100, reference: null },
            { id: 'f3', transactionId: 'c3', type: 'cash', amount: 30, reference: null },
        ]
        const pt = (id: string, transactionId: string, refundMethod: string | null, totalRefund: number, refundAmount: number, ngay: string, them: any = {}) =>
            ({ id, code: `RT-${id}`, transactionId, customerName: 'Cửa hàng A', reason: 'Khách đổi ý', status: 'completed', refundMethod, totalRefund, refundAmount, createdAt: t(ngay), ...them })
        const tra = [
            pt('v1', 'c1', 'debt', 24, 0, '2026-10-05T02:00:00Z'),
            pt('v2', 'c2', 'cash', 100, 100, '2026-10-06T02:00:00Z'),
            pt('v3', 'c3', 'mixed', 80, 30, '2026-10-07T02:00:00Z'),
            pt('v4', 'c4', null, 60, 0, '2026-10-08T02:00:00Z'),
            pt('v5', 'c5', 'debt', 70, 0, '2026-10-08T05:00:00Z'),
            pt('v6', 'c1', 'debt', 999, 0, '2026-10-05T03:00:00Z', { status: 'cancelled' }),
        ]
        // sổ nợ do chính lần trả ghi: đúng số nợ khách đã giảm
        const no = (id: string, amount: number, hd: string, ma: string, ngay: string) => ({ id, customerId: 'k1', type: 'return', amount, description: `Trả hàng theo HĐ ${hd} (${ma})`, createdAt: t(ngay) })
        const dongNo = [no('n1', 24, 'HD501', 'RT-v1', '2026-10-05T02:00:00Z'), no('n3', 50, 'HD503', 'RT-v3', '2026-10-07T02:00:00Z')]
        const db = khoGia({ khach: [{ ...KH, debt: 166 }], phieu, tien, tra, dongNo })
        const { history: lsF } = await buildDebtHistory(db, 'k1')
        const f = (id: string) => lsF.find((h: any) => h.id === id)
        const noCu = (id: string) => f(id)?.balance - f(id)?.amount   // đúng phép tính «Nợ cũ» của bản in: số dư sau dòng bán trừ tiền dòng bán
        ok('24. trả bớt trừ hết vào nợ ⇒ MỘT dòng trả −24 gắn hoá đơn, không có dòng hoàn tiền',
            f('tra-v1')?.amount === -24 && f('tra-v1')?.type === 'return' && f('tra-v1')?.hoaDonId === 'c1' && f('tra-v1')?.code === 'RT-v1' && !f('tra-v1-chi'), f('tra-v1'))
        ok('25. phiếu đã trả đủ, trả hết hàng, chi lại tiền mặt ⇒ −100 rồi +100: không đụng vào nợ',
            f('tra-v2')?.amount === -100 && f('tra-v2-chi')?.amount === 100 && f('tra-v2-chi')?.label === 'Hoàn tiền trả hàng' && f('tra-v2-chi')?.type === 'return', [f('tra-v2'), f('tra-v2-chi')])
        ok('26. vừa trừ nợ vừa chi tiền ⇒ hai dòng cộng lại đúng phần trừ nợ (−80 + 30 = −50)',
            f('tra-v3')?.amount === -80 && f('tra-v3-chi')?.amount === 30, [f('tra-v3'), f('tra-v3-chi')])
        ok('27. có phiếu trả ghi rõ ⇒ không còn dòng «trả cả phiếu»; phiếu trả không ghi cách hoàn ⇒ giữ dòng cũ −60',
            !f('c2-return') && !f('c3-return') && f('c4-return')?.amount === -60 && !f('tra-v4'), lsF.map((h: any) => h.id))
        ok('28. phiếu đã huỷ và phiếu trả đã huỷ không lên sổ', !f('tra-v5') && !f('tra-v6') && !f('c5'))
        ok('29. «Nợ cũ» của từng hoá đơn đúng: HD501 50 · HD502 150 · HD503 150 · HD504 200 · HD506 126',
            JSON.stringify(['c1', 'c2', 'c3', 'c4', 'c6'].map(noCu)) === '[50,150,150,200,126]', ['c1', 'c2', 'c3', 'c4', 'c6'].map(noCu))
        ok('30. dư đầu kỳ = đúng khoản khách nợ sẵn 50; dòng mới nhất = nợ hiện tại 166',
            f('opening-balance')?.amount === 50 && Math.round(lsF[0].balance) === 166, [f('opening-balance'), lsF[0]])
        /* Khách trả nợ bằng «Thu nợ» theo khách rồi mới trả hàng: phiếu bán vẫn 'partial' nên phiếu trả ghi trừ nợ 30, mà nợ khách chỉ còn 10 (HD601)
         * hoặc đã hết (HD602) ⇒ sổ nợ chỉ có dòng 10, HD602 không có dòng nào. */
        const phieuG = [
            { id: 'g1', receiptNumber: 'HD601', customerId: 'k1', status: 'partial', total: 100, returnedAt: t('2026-10-03T02:00:00Z'), createdAt: t('2026-10-01T02:00:00Z') },
            { id: 'g2', receiptNumber: 'HD602', customerId: 'k1', status: 'partial', total: 60, returnedAt: t('2026-10-06T02:00:00Z'), createdAt: t('2026-10-04T02:00:00Z') },
        ]
        const thu = (id: string, amount: number, ngay: string) => ({ id, customerId: 'k1', type: 'payment', amount, description: `Thu nợ - phiếu thu ${id}`, createdAt: t(ngay) })
        const dbG = khoGia({
            khach: [{ ...KH, debt: 0 }], phieu: phieuG, tien: [], tra: [pt('w1', 'g1', 'debt', 30, 0, '2026-10-03T02:00:00Z'), pt('w2', 'g2', 'debt', 30, 0, '2026-10-06T02:00:00Z')],
            dongNo: [thu('cr1', 90, '2026-10-02T02:00:00Z'), no('m1', 10, 'HD601', 'RT-w1', '2026-10-03T02:00:00Z'), thu('cr2', 60, '2026-10-05T02:00:00Z')],
        })
        const { history: lsG } = await buildDebtHistory(dbG, 'k1')
        const g = (id: string) => lsG.find((h: any) => h.id === id)
        ok('32. trả hàng khi khách đã hết nợ ⇒ phần không trừ được là một dòng riêng, không dồn vào dư đầu kỳ',
            g('tra-w1')?.amount === -30 && g('tra-w1-het')?.amount === 20 && g('tra-w2')?.amount === -30 && g('tra-w2-het')?.amount === 30 && !g('opening-balance'), lsG.map((h: any) => [h.id, h.amount]))
        ok('33. …và «Nợ cũ» của hai hoá đơn vẫn là 0', ['g1', 'g2'].every((id) => g(id)?.balance - g(id)?.amount === 0), ['g1', 'g2'].map((id) => g(id)?.balance - g(id)?.amount))
        const khongTra = khoGia({ khach: [KH], phieu: PHIEU, tien: TIEN, dongNo: DONG_NO, but: BUT })
        await buildDebtHistory(khongTra, 'k1')
        ok('31. khách chưa trả hàng lần nào ⇒ không thêm câu hỏi nào vào cơ sở dữ liệu (chỉ còn câu đọc phiếu trả KiotViet)', khongTra._s.lanDocTra === 1, khongTra._s.lanDocTra)
    }

    console.log(`\n${dat} đạt, ${hong} hỏng`)
    process.exit(hong ? 1 : 0)
}
main().catch((e) => { console.error('LỖI:', e?.stack || e); process.exit(1) })
