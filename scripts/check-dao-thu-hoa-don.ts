/**
 * Kiểm HUỶ PHIẾU THU ⇒ ĐẢO BÚT TOÁN THU — npx tsx scripts/check-dao-thu-hoa-don.ts
 *
 * Vì sao có bộ này (05/12/2026): POST /customers/:id/cancel-receipt giữ phiếu bán, chuyển khoản đã thu thành nợ khách
 * (Customer.debt cộng lại). Hai nhánh «<tx>-receipt» (thu lúc bán) và Payment.id (một lần trả nợ theo hoá đơn) KHÔNG đụng
 * sổ cái: bút toán thu Nợ 111/112 / Có 131 vẫn đứng ⇒ TK 131 thấp hơn nợ khách, quỹ / tiền gửi cao hơn thực tế đúng số đã
 * huỷ; đối chiếu sổ chỉ thấy một con số tổng lẫn với phải thu sàn. Nay lib/daoThuHoaDon đảo trong CÙNG giao dịch. Bộ này giữ:
 *   A. nhánh «-receipt»: đảo đúng khoá thu LÚC BÁN — COLLECT-<HĐ> (một loại tiền, bán chịu một phần), COLLECT-<HĐ>-111/-112
 *      (thu tách); thu đủ một loại tiền (tiền nằm thẳng trong SALE/VAT/DISC/ADJ-SALE) ⇒ COLLECT-<HĐ>-HUYTHU Nợ 131 / Có
 *      111|112; KHÔNG đụng COLLECT-<HĐ>-<payment.id> của các lần trả nợ; sau huỷ: số dư 131 = nợ khách, 111/112 về đúng;
 *      huỷ hoá đơn về sau đảo luôn bút toán chuyển nợ (mọi tài khoản về 0);
 *   B. nhánh Payment.id: đảo đúng COLLECT-<HĐ>-<payment.id> của chính lần đó, lần trả khác còn nguyên;
 *   C. phải IM: sổ chưa có bút toán (cửa hàng chưa dùng sổ kép) ⇒ không ghi gì; khoá đã đảo từ trước ⇒ không đảo lần hai;
 *      lần trả nợ đường cũ không bút toán ⇒ không ghi gì; kỳ trước đã khoá sổ ⇒ vẫn huỷ, bút toán mang ngày hôm nay (VN);
 *   D. phải CHẶN: sổ ghi đã thu lúc bán NHIỀU hơn số đang huỷ ⇒ 409, không đổi gì; ghi bút toán đảo hỏng ⇒ 500, cả lượt
 *      huỷ quay đầu (thanh toán, nợ khách, sổ nợ, sổ cái); bấm đúp / hai máy cùng huỷ ⇒ một lượt qua, lượt kia 409;
 *   E. nhật ký hoạt động ghi các bút toán đã ghi.
 * Không DB: kho giả trong bộ nhớ (giao dịch có quay đầu + xếp hàng như khoá dòng); route chạy THẬT (bỏ authMiddleware).
 * Dữ liệu GIẢ — repo công khai. Chạy được cả TZ=UTC (ngày bút toán so theo giờ VN tính độc lập).
 */
process.env.DATABASE_URL = process.env.DATABASE_URL_KIEM || 'postgresql://kiem@127.0.0.1:1/kiem'   // không ca nào được chạm DB thật

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe)}` : ''}`) }
}
const t = (iso: string) => new Date(iso)
// Ngày VN tính độc lập với lib (giờ VN = UTC+7, không đổi giờ mùa hè)
const ngayVN = (lechNgay = 0) => new Date(Date.now() + 7 * 3600e3 + lechNgay * 86400e3).toISOString().slice(0, 10)
const HOM_NAY = ngayVN()

/** Bút toán giả */
const B = (reference: string, no: string, co: string, amount: number, date: string, branchId: string | null = null) =>
    ({ reference, debitAccount: no, debitAccountName: null, creditAccount: co, creditAccountName: null, amount, date, branchId, referenceType: reference.startsWith('VOID-') ? 'void' : 'sale', createdAt: t(`${date}T03:00:00Z`) })

/** Số dư Nợ − Có của một tài khoản */
const soDu = (but: any[], tk: string) => Math.round(but.reduce((s, b) => s + (b.debitAccount === tk ? b.amount : 0) - (b.creditAccount === tk ? b.amount : 0), 0))

/* ─── Kho giả: đủ cho POST /:id/cancel-receipt + reverseJournalEntriesForTransaction ──────────────────────────────
 * $transaction: xếp hàng từng lượt (như khoá dòng), lỗi ⇒ trả kho về ảnh chụp trước giao dịch; một lệnh ghi sổ hỏng giữa
 * giao dịch ⇒ mọi lệnh sổ sau đó trong giao dịch đều hỏng (Postgres: «current transaction is aborted»).
 * hangRao = n ⇒ giữ các lượt vào giao dịch tới khi đủ n lượt cùng đứng chờ (mô phỏng bấm đúp: hai lượt đọc cùng một trạng thái). */
function khoGia(goc: {
    khach: any; phieu: any[]; tien: any[]; but?: any[]
    khoaSoDen?: string | null; hongGhi?: (ref: string) => boolean; hangRao?: number
}) {
    let seq = 0
    let s = {
        khach: [{ ...goc.khach }], phieu: goc.phieu.map(p => ({ ...p })), tien: goc.tien.map(p => ({ ...p })),
        dongNo: [] as any[], but: (goc.but ?? []).map(b => ({ ...b })), nhatKy: [] as any[],
    }
    let trongGd = false, gdHong = false
    const chanGdHong = () => { if (trongGd && gdHong) throw Object.assign(new Error('current transaction is aborted, commands ignored until end of transaction block'), { code: 'P2010' }) }
    const khop = (b: any, w: any): boolean => {
        if (!w) return true
        if (w.OR) return w.OR.some((o: any) => khop(b, o))
        const r = w.reference
        if (typeof r === 'string') return b.reference === r
        if (r?.in) return r.in.includes(b.reference)
        if (r?.startsWith) return String(b.reference || '').startsWith(r.startsWith)
        return true
    }
    let den = 0
    let moRao: () => void = () => { }
    const rao = new Promise<void>(r => { moRao = r })
    let hang: Promise<any> = Promise.resolve()
    const db: any = {
        get _s() { return s },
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
            findUnique: async ({ where }: any) => {
                const x = s.phieu.find(p => p.id === where.id)
                return x ? { ...x, payments: s.tien.filter(p => p.transactionId === x.id).map(p => ({ ...p })) } : null
            },
            update: async ({ where, data }: any) => {   // mã cũ dùng — giữ để THỬ NGƯỢC chạy được tới chỗ kiểm
                const x = s.phieu.find(p => p.id === where.id)
                if (!x) throw Object.assign(new Error('Record to update not found.'), { code: 'P2025' })
                Object.assign(x, data)
                return x
            },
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
            delete: async ({ where }: any) => {
                if (!s.tien.some(p => p.id === where.id)) throw Object.assign(new Error('Record to delete does not exist.'), { code: 'P2025' })
                s.tien = s.tien.filter(p => p.id !== where.id)
            },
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
            findUnique: async ({ where }: any) => s.dongNo.find(e => e.id === where.id) ?? null,
            create: async ({ data }: any) => { const e = { id: `de${++seq}`, createdAt: new Date(), ...data }; s.dongNo.push(e); return e },
        },
        journalEntry: {
            findMany: async ({ where }: any) => { chanGdHong(); return s.but.filter(b => khop(b, where)).map(b => ({ ...b })) },
            create: async ({ data }: any) => {
                chanGdHong()
                try {
                    if (goc.hongGhi?.(String(data.reference || ''))) throw Object.assign(new Error("Can't reach database server"), { code: 'P1001' })
                    if (data.reference && s.but.some(b => b.reference === data.reference)) throw Object.assign(new Error('Unique constraint failed on the fields: (`reference`)'), { code: 'P2002' })
                } catch (e) { if (trongGd) gdHong = true; throw e }
                const b = { id: `je${++seq}`, createdAt: new Date(), ...data }
                s.but.push(b)
                return b
            },
        },
        ...(goc.khoaSoDen ? { periodLock: { findFirst: async () => ({ lockDate: goc.khoaSoDen, periodType: 'month', isActive: true, createdAt: new Date() }) } } : {}),
        user: { findUnique: async () => ({ id: 'u1', name: 'Thu Ngân' }) },
        auditLog: { create: async ({ data }: any) => { s.nhatKy.push(data); return data } },
        $queryRawUnsafe: async () => [],
        $transaction: async (fn: any) => {
            if (goc.hangRao) {
                if (++den >= goc.hangRao) moRao()
                await Promise.race([rao, new Promise(r => setTimeout(r, 2000))])
            }
            const chay = hang.then(async () => {
                const truoc = structuredClone(s)
                trongGd = true; gdHong = false
                try { return await fn(db) } catch (e) { s = truoc; throw e } finally { trongGd = false; gdHong = false }
            })
            hang = chay.catch(() => { })
            return chay
        },
    }
    return db
}

async function huyPhieu(db: any, entryId: string) {
    const router = (await import('../src/routes/customers')).default as any
    const buoc: Function[] = router.stack.find((l: any) => l.route?.path === '/:id/cancel-receipt' && l.route.methods.post)?.route.stack.map((l: any) => l.handle) || []
    const req: any = { params: { id: 'k1' }, body: { entryId }, headers: {}, storePrisma: db, user: { userId: 'u1', email: 'a@b.c', role: 'admin', storeSchema: 'store_thu' } }
    const res: any = { ma: 200, than: null as any, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }   // bỏ authMiddleware
    return { soBuoc: buoc.length, ma: res.ma, than: res.than }
}

/** Chạy một việc, nuốt console.error (ca lỗi cố ý), trả về các dòng log lỗi */
async function imLoi<T>(f: () => Promise<T>): Promise<{ kq: T; loi: string[] }> {
    const goc = console.error
    const loi: string[] = []
    console.error = (...a: any[]) => { loi.push(a.map(x => String(x?.message ?? x)).join(' ')) }
    try { return { kq: await f(), loi } } finally { console.error = goc }
}

const KH = (debt: number) => ({ id: 'k1', name: 'Khách Thử', phone: '0900000000', debt })

/* A1 — bán chịu MỘT PHẦN, thu lúc bán bằng một loại tiền (COLLECT-<HĐ> trơn) + hai lần trả nợ sau (một lần chữ «Thanh toán
 * nợ», một lần tham chiếu gõ tay) đều có bút toán đích danh COLLECT-<HĐ>-<payment.id>. Nợ = 1.000 − 600 − 150 − 100 = 150. */
const A1 = () => ({
    khach: KH(150),
    phieu: [{ id: 'b1', receiptNumber: 'HD501', customerId: 'k1', status: 'partial', total: 1000, amountReceived: 850, branchId: 'cn1', createdAt: t('2026-10-01T02:00:00Z') }],
    tien: [
        { id: 'c1', transactionId: 'b1', type: 'cash', amount: 600, reference: null },
        { id: 'c2', transactionId: 'b1', type: 'credit', amount: 400, reference: null },
        { id: 'c3', transactionId: 'b1', type: 'transfer', amount: 150, reference: 'Thanh toán nợ HD501' },
        { id: 'c4', transactionId: 'b1', type: 'transfer', amount: 100, reference: 'CK 0912' },
    ],
    but: [
        B('SALE-HD501', '131', '511', 1000, '2026-10-01', 'cn1'),
        B('COLLECT-HD501', '111', '131', 600, '2026-10-01', 'cn1'),
        B('COLLECT-HD501-c3', '112', '131', 150, '2026-10-05', 'cn1'),
        B('COLLECT-HD501-c4', '112', '131', 100, '2026-10-09', 'cn1'),
    ],
})
/* A2 — thu đủ bằng HAI loại tiền (từ 04/12/2026: doanh thu Nợ 131, thu tách COLLECT-<HĐ>-111 / -112) */
const A2 = () => ({
    khach: KH(0),
    phieu: [{ id: 'b2', receiptNumber: 'HD502', customerId: 'k1', status: 'completed', total: 1000, amountReceived: 1000, branchId: null, createdAt: t('2026-10-02T02:00:00Z') }],
    tien: [
        { id: 'd1', transactionId: 'b2', type: 'cash', amount: 600, reference: null },
        { id: 'd2', transactionId: 'b2', type: 'transfer', amount: 400, reference: null },
    ],
    but: [
        B('SALE-HD502', '131', '511', 1000, '2026-10-02'),
        B('COLLECT-HD502-111', '111', '131', 600, '2026-10-02'),
        B('COLLECT-HD502-112', '112', '131', 400, '2026-10-02'),
    ],
})
/* A3 — thu đủ bằng MỘT loại tiền: tiền nằm thẳng trong SALE/VAT (Nợ 111) và DISC (Có 111), không có khoá thu nào */
const A3 = () => ({
    khach: KH(0),
    phieu: [{ id: 'b3', receiptNumber: 'HD503', customerId: 'k1', status: 'completed', subtotal: 1000, tax: 100, discount: 100, total: 1000, amountReceived: 1000, branchId: null, createdAt: t('2026-10-03T02:00:00Z') }],
    tien: [{ id: 'e1', transactionId: 'b3', type: 'cash', amount: 1000, reference: null }],
    but: [
        B('SALE-HD503', '111', '511', 1000, '2026-10-03'),
        B('VAT-HD503', '111', '3331', 100, '2026-10-03'),
        B('DISC-HD503', '521', '111', 100, '2026-10-03'),
        B('COGS-HD503', '632', '156', 600, '2026-10-03'),
    ],
})
/* A4 — thu đủ bằng chuyển khoản, doanh thu có bút toán điều chỉnh ADJ-SALE (dựng lại dòng hàng rơi) */
const A4 = () => ({
    khach: KH(0),
    phieu: [{ id: 'b4', receiptNumber: 'HD504', customerId: 'k1', status: 'completed', total: 1000, amountReceived: 1000, branchId: null, createdAt: t('2026-10-04T02:00:00Z') }],
    tien: [{ id: 'f1', transactionId: 'b4', type: 'bank_transfer', amount: 1000, reference: null }],
    but: [
        { ...B('SALE-HD504', '112', '511', 900, '2026-10-04'), debitAccountName: 'Tiền gửi ngân hàng' },
        B('ADJ-SALE-HD504', '112', '511', 100, '2026-10-04'),
    ],
})
/* B1 — bán chịu trọn, hai lần trả nợ theo hoá đơn có bút toán đích danh */
const B1 = () => ({
    khach: KH(500),
    phieu: [{ id: 'b11', receiptNumber: 'HD511', customerId: 'k1', status: 'partial', total: 1000, amountReceived: 500, branchId: 'cn1', createdAt: t('2026-10-11T02:00:00Z') }],
    tien: [
        { id: 'm0', transactionId: 'b11', type: 'credit', amount: 1000, reference: null },
        { id: 'm1', transactionId: 'b11', type: 'transfer', amount: 300, reference: 'Thanh toán nợ HD511' },
        { id: 'm2', transactionId: 'b11', type: 'cash', amount: 200, reference: 'Thanh toán nợ HD511' },
    ],
    but: [
        B('SALE-HD511', '131', '511', 1000, '2026-10-11', 'cn1'),
        B('COLLECT-HD511-m1', '112', '131', 300, '2026-10-15', 'cn1'),
        B('COLLECT-HD511-m2', '111', '131', 200, '2026-10-20', 'cn1'),
    ],
})

async function main() {
    console.log('— A. Nhánh «-receipt»: đảo đúng khoá thu LÚC BÁN —')
    {
        const db = khoGia(A1())
        ok('0. sổ giả trước khi huỷ khớp: số dư 131 = nợ khách 150', soDu(db._s.but, '131') === 150 && db._s.khach[0].debt === 150)
        const kq = await huyPhieu(db, 'b1-receipt')
        ok('1. tìm thấy route POST /:id/cancel-receipt (bộ kiểm không chạy rỗng)', kq.soBuoc >= 2, kq.soBuoc)
        const s = db._s
        const v = s.but.find((b: any) => b.reference === 'VOID-COLLECT-HD501')
        ok('2. bán chịu một phần ⇒ huỷ 600 thu lúc bán, ĐẢO COLLECT-HD501: Nợ 131 / Có 111 600, loại void, ngày HÔM NAY (VN)',
            kq.ma === 200 && kq.than?.data?.amount === 600 && v?.debitAccount === '131' && v?.creditAccount === '111' && v?.amount === 600
            && v?.referenceType === 'void' && v?.date === HOM_NAY, { ma: kq.ma, than: kq.than, v })
        ok('3. … bút toán đảo mang chi nhánh của phiếu và người huỷ', v?.branchId === 'cn1' && v?.createdBy === 'u1', v)
        ok('4. KHÔNG đụng hai lần trả nợ COLLECT-HD501-c3 (chữ «Thanh toán nợ») và -c4 (tham chiếu gõ tay), không đảo doanh thu',
            !s.but.some((b: any) => ['VOID-COLLECT-HD501-c3', 'VOID-COLLECT-HD501-c4', 'VOID-SALE-HD501'].includes(b.reference))
            && s.tien.some((p: any) => p.id === 'c3') && s.tien.some((p: any) => p.id === 'c4'), s.but.map((b: any) => b.reference))
        ok('5. sau huỷ: số dư 131 = nợ khách mới 750; 111 về 0; 112 giữ 250 của hai lần trả nợ',
            s.khach[0].debt === 750 && soDu(s.but, '131') === 750 && soDu(s.but, '111') === 0 && soDu(s.but, '112') === 250,
            { no: s.khach[0].debt, tk131: soDu(s.but, '131'), tk111: soDu(s.but, '111'), tk112: soDu(s.but, '112') })
        const nk = JSON.parse(s.nhatKy[0]?.details || '{}')
        ok('6. nhật ký hoạt động ghi bút toán đã ghi: ["VOID-COLLECT-HD501"]', JSON.stringify(nk.butToan) === '["VOID-COLLECT-HD501"]', nk)
    }
    {
        const db = khoGia(A2())
        const kq = await huyPhieu(db, 'b2-receipt')
        const s = db._s
        const v1 = s.but.find((b: any) => b.reference === 'VOID-COLLECT-HD502-111'), v2 = s.but.find((b: any) => b.reference === 'VOID-COLLECT-HD502-112')
        ok('7. thu đủ HAI loại tiền ⇒ đảo CẢ COLLECT-HD502-111 (600, Có 111) và -112 (400, Có 112)',
            kq.ma === 200 && v1?.creditAccount === '111' && v1?.amount === 600 && v2?.creditAccount === '112' && v2?.amount === 400, { ma: kq.ma, v1, v2 })
        ok('8. … 131 = nợ khách 1.000; 111 = 0; 112 = 0',
            s.khach[0].debt === 1000 && soDu(s.but, '131') === 1000 && soDu(s.but, '111') === 0 && soDu(s.but, '112') === 0,
            { no: s.khach[0].debt, tk131: soDu(s.but, '131'), tk111: soDu(s.but, '111'), tk112: soDu(s.but, '112') })
    }
    {
        const db = khoGia(A3())
        const kq = await huyPhieu(db, 'b3-receipt')
        const s = db._s
        const c = s.but.find((b: any) => b.reference === 'COLLECT-HD503-HUYTHU')
        ok('9. thu đủ MỘT loại tiền (tiền nằm trong SALE/VAT/DISC) ⇒ ghi COLLECT-HD503-HUYTHU Nợ 131 / Có 111 1.000 (= 1.000 + 100 − 100), ngày hôm nay',
            kq.ma === 200 && c?.debitAccount === '131' && c?.creditAccount === '111' && c?.amount === 1000 && c?.date === HOM_NAY && c?.referenceType === 'sale',
            { ma: kq.ma, than: kq.than, c })
        ok('10. … không đảo doanh thu / thuế / giảm giá / giá vốn (phiếu bán giữ nguyên); 131 = nợ khách 1.000; 111 = 0',
            !s.but.some((b: any) => String(b.reference).startsWith('VOID-')) && s.khach[0].debt === 1000 && soDu(s.but, '131') === 1000 && soDu(s.but, '111') === 0,
            { refs: s.but.map((b: any) => b.reference), tk131: soDu(s.but, '131'), tk111: soDu(s.but, '111') })
        const nk = JSON.parse(s.nhatKy[0]?.details || '{}')
        ok('11. nhật ký hoạt động ghi ["COLLECT-HD503-HUYTHU"]', JSON.stringify(nk.butToan) === '["COLLECT-HD503-HUYTHU"]', nk)
        const { reverseJournalEntriesForTransaction } = await import('../src/lib/autoJournal')
        await reverseJournalEntriesForTransaction(db, 'HD503')
        const tk = ['131', '111', '511', '3331', '521', '632', '156']
        ok('12. huỷ hoá đơn về sau (reverseJournalEntriesForTransaction) đảo LUÔN bút toán chuyển nợ ⇒ mọi tài khoản về 0',
            s.but.some((b: any) => b.reference === 'VOID-COLLECT-HD503-HUYTHU') && tk.every(k => soDu(db._s.but, k) === 0),
            Object.fromEntries(tk.map(k => [k, soDu(db._s.but, k)])))
    }
    {
        const db = khoGia(A4())
        const kq = await huyPhieu(db, 'b4-receipt')
        const s = db._s
        const c = s.but.find((b: any) => b.reference === 'COLLECT-HD504-HUYTHU')
        ok('13. thu đủ chuyển khoản, doanh thu có ADJ-SALE ⇒ chuyển nợ 1.000 (900 + 100) Có 112 «Tiền gửi ngân hàng»; 112 = 0; 131 = nợ 1.000',
            kq.ma === 200 && c?.creditAccount === '112' && c?.creditAccountName === 'Tiền gửi ngân hàng' && c?.amount === 1000
            && soDu(s.but, '112') === 0 && soDu(s.but, '131') === 1000 && s.khach[0].debt === 1000, { ma: kq.ma, c })
    }

    console.log('— B. Nhánh Payment.id: đảo đúng lần trả nợ đó —')
    {
        const db = khoGia(B1())
        ok('14. sổ giả trước khi huỷ khớp: 131 = nợ khách 500', soDu(db._s.but, '131') === 500)
        const kq = await huyPhieu(db, 'm1')
        const s = db._s
        const v = s.but.find((b: any) => b.reference === 'VOID-COLLECT-HD511-m1')
        ok('15. huỷ lần trả nợ m1 ⇒ ĐẢO COLLECT-HD511-m1: Nợ 131 / Có 112 300, ngày hôm nay, chi nhánh của phiếu',
            kq.ma === 200 && kq.than?.data?.scope === 'debt-payment' && v?.debitAccount === '131' && v?.creditAccount === '112' && v?.amount === 300
            && v?.date === HOM_NAY && v?.branchId === 'cn1', { ma: kq.ma, than: kq.than, v })
        ok('16. … lần trả m2 và doanh thu còn nguyên; 131 = nợ khách 800; 112 = 0; 111 giữ 200',
            !s.but.some((b: any) => b.reference === 'VOID-COLLECT-HD511-m2' || b.reference === 'VOID-SALE-HD511')
            && s.khach[0].debt === 800 && soDu(s.but, '131') === 800 && soDu(s.but, '112') === 0 && soDu(s.but, '111') === 200,
            { no: s.khach[0].debt, tk131: soDu(s.but, '131'), tk112: soDu(s.but, '112'), refs: s.but.map((b: any) => b.reference) })
    }

    console.log('— C. Phải IM —')
    {
        const g = { ...A3(), but: [] as any[] }
        const db = khoGia(g)
        const kq = await huyPhieu(db, 'b3-receipt')
        ok('17. sổ chưa có bút toán nào của hoá đơn (chưa dùng sổ kép) ⇒ huỷ như cũ, KHÔNG ghi bút toán nào',
            kq.ma === 200 && db._s.but.length === 0 && db._s.khach[0].debt === 1000, { ma: kq.ma, but: db._s.but })
    }
    {
        const g = A1()
        g.but.push(B('VOID-COLLECT-HD501', '131', '111', 600, '2026-11-01', 'cn1'))
        const db = khoGia(g)
        const truoc = db._s.but.length
        const kq = await huyPhieu(db, 'b1-receipt')
        ok('18. khoá thu đã đảo từ trước (có VOID-COLLECT-HD501) ⇒ không đảo lần hai, không ghi gì thêm',
            kq.ma === 200 && db._s.but.length === truoc, { ma: kq.ma, refs: db._s.but.map((b: any) => b.reference) })
    }
    {
        const g = B1()
        g.but = g.but.filter(b => b.reference !== 'COLLECT-HD511-m1')   // lần trả đường cũ: không có bút toán đích danh
        const db = khoGia(g)
        const truoc = db._s.but.length
        const kq = await huyPhieu(db, 'm1')
        ok('19. lần trả nợ «Thanh toán nợ» không có bút toán (đường cũ) ⇒ huỷ như cũ, không ghi bút toán nào',
            kq.ma === 200 && db._s.but.length === truoc && db._s.khach[0].debt === 800, { ma: kq.ma, refs: db._s.but.map((b: any) => b.reference) })
    }
    {
        const db = khoGia({ ...A1(), khoaSoDen: ngayVN(-1) })
        const kq = await huyPhieu(db, 'b1-receipt')
        const v = db._s.but.find((b: any) => b.reference === 'VOID-COLLECT-HD501')
        ok('20. sổ đã khoá đến HÔM QUA (phiếu thu nằm trong kỳ khoá) ⇒ vẫn huỷ được, bút toán đảo mang ngày hôm nay — kỳ khoá không bị ghi thêm',
            kq.ma === 200 && v?.date === HOM_NAY && db._s.but.every((b: any) => b.reference === 'VOID-COLLECT-HD501' || b.date < HOM_NAY), { ma: kq.ma, v })
    }

    console.log('— D. Phải CHẶN, chưa huỷ gì —')
    {
        const g = A1()
        g.but = g.but.map(b => b.reference === 'COLLECT-HD501' ? { ...b, amount: 900 } : b)   // sổ ghi thu lúc bán 900, phiếu chỉ có 600
        const db = khoGia(g)
        const kq = await huyPhieu(db, 'b1-receipt')
        const s = db._s
        ok('21. sổ ghi đã thu lúc bán 900 mà phiếu chỉ còn 600 để huỷ ⇒ 409 nêu đúng hoá đơn và hai số, không đoán',
            kq.ma === 409 && /HD501/.test(kq.than?.error) && /900/.test(kq.than?.error) && /600/.test(kq.than?.error), kq)
        ok('22. … không đổi gì: thanh toán, nợ khách, phiếu, sổ nợ, sổ cái, nhật ký',
            s.tien.some((p: any) => p.id === 'c1') && s.khach[0].debt === 150 && s.phieu[0].amountReceived === 850 && s.phieu[0].status === 'partial'
            && s.dongNo.length === 0 && s.but.length === 4 && s.nhatKy.length === 0, { no: s.khach[0].debt, but: s.but.length, dong: s.dongNo.length })
    }
    {
        const db = khoGia({ ...A1(), hongGhi: (ref: string) => ref.startsWith('VOID-') })
        const { kq, loi } = await imLoi(() => huyPhieu(db, 'b1-receipt'))
        const s = db._s
        ok('23. ghi bút toán đảo hỏng (CSDL rớt giữa chừng) ⇒ 500 và có log lỗi',
            kq.ma === 500 && loi.some(l => /HD501/.test(l)), { ma: kq.ma, loi })
        ok('24. … CẢ lượt huỷ quay đầu: thanh toán c1 còn, nợ khách 150, phiếu 850 / partial, không dòng sổ nợ, không bút toán mới',
            s.tien.some((p: any) => p.id === 'c1') && s.tien.find((p: any) => p.id === 'c2')?.amount === 400 && s.khach[0].debt === 150
            && s.phieu[0].amountReceived === 850 && s.dongNo.length === 0 && s.but.length === 4,
            { tien: s.tien.map((p: any) => p.id), no: s.khach[0].debt, phieu: s.phieu[0], dong: s.dongNo.length, but: s.but.length })
    }
    {
        const db = khoGia({ ...A3(), hongGhi: (ref: string) => ref.endsWith('-HUYTHU') })
        const { kq } = await imLoi(() => huyPhieu(db, 'b3-receipt'))
        const s = db._s
        ok('25. ghi bút toán chuyển nợ (thu đủ một loại tiền) hỏng ⇒ 500, quay đầu: thanh toán e1 còn, nợ khách 0, phiếu completed',
            kq.ma === 500 && s.tien.some((p: any) => p.id === 'e1') && s.khach[0].debt === 0 && s.phieu[0].status === 'completed' && s.but.length === 4,
            { ma: kq.ma, no: s.khach[0].debt, phieu: s.phieu[0].status, but: s.but.length })
    }
    {
        const db = khoGia({ ...A1(), hangRao: 2 })
        const [k1, k2] = await Promise.all([huyPhieu(db, 'b1-receipt'), huyPhieu(db, 'b1-receipt')])
        const s = db._s
        const ma = [k1.ma, k2.ma].sort()
        ok('26. bấm đúp «huỷ phiếu thu» (hai lượt cùng đọc một trạng thái) ⇒ MỘT lượt qua, lượt kia 409',
            ma[0] === 200 && ma[1] === 409, [k1, k2].map(k => ({ ma: k.ma, loi: k.than?.error })))
        ok('27. … nợ khách cộng MỘT lần (750), một dòng sổ nợ, một bút toán đảo, 131 = nợ khách',
            s.khach[0].debt === 750 && s.dongNo.length === 1 && s.but.filter((b: any) => b.reference === 'VOID-COLLECT-HD501').length === 1 && soDu(s.but, '131') === 750,
            { no: s.khach[0].debt, dong: s.dongNo.length, tk131: soDu(s.but, '131') })
    }
    {
        const db = khoGia({ ...B1(), hangRao: 2 })
        const [k1, k2] = await imLoi(() => Promise.all([huyPhieu(db, 'm1'), huyPhieu(db, 'm1')])).then(r => r.kq)
        const s = db._s
        const ma = [k1.ma, k2.ma].sort()
        ok('28. bấm đúp huỷ MỘT lần trả nợ ⇒ một lượt qua, lượt kia 409; nợ khách cộng một lần (800); 131 = nợ khách',
            ma[0] === 200 && ma[1] === 409 && s.khach[0].debt === 800 && s.dongNo.length === 1 && soDu(s.but, '131') === 800,
            { ma: [k1.ma, k2.ma], no: s.khach[0].debt, dong: s.dongNo.length, tk131: soDu(s.but, '131') })
    }

    console.log(`\n${dat} đạt, ${hong} hỏng`)
    process.exit(hong ? 1 : 0)
}
main().catch((e) => { console.error('LỖI:', e?.stack || e); process.exit(1) })
