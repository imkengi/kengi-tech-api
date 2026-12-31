/**
 * Bộ soát GHI BÙ PHIẾU ĐÃ CÓ BÚT TOÁN ĐIỀU CHỈNH DOANH THU (27/12/2026) — npx tsx scripts/check-ghi-bu-dieu-chinh.ts
 *
 * Lượt sửa giá đơn TikTok cũ (lib/suaGiaSanTikTok) nâng `subtotal` của phiếu lên giá mới VÀ ghi phần chênh thành ADJ-SALE-<số phiếu>, kể cả
 * cho phiếu chưa từng có SALE-. Hàm ghi bù cũ không đọc ADJ-SALE-, ghi SALE- bằng nguyên subtotal ⇒ phần chênh nằm trên 511 hai lần.
 *
 *  A. Hàm ghi sổ: 511 của phiếu (ADJ- + SALE-) đúng bằng doanh thu trên phiếu; điều chỉnh đã đảo thì ghi đủ; phiếu thường không đổi một chữ;
 *     chạy lại không ghi thêm; sổ đang ghi nhiều hơn phiếu thì không ghi thêm doanh thu và nói lý do.
 *  B. Đọc sổ hỏng ⇒ không ghi gì, trả lý do, không ném (đơn bán vẫn chốt được); kỳ đã khoá sổ thì vẫn chặn như cũ.
 *  C. Đối Chiếu Sổ Sách báo đúng số tiền còn thiếu.
 *  D. Nút «Ghi bù» (POST /accounting/reconcile/fix) và «Đồng bộ bút toán» (POST /tax/auto-journal), chạy handler thật.
 *  E. Cùng hai nút đó và trang đối chiếu: phiếu trả của đơn sàn đã huỷ không vào sổ — doanh thu của đơn đã không còn, ghi RET- là trừ oan.
 *
 * Kho giả làm đúng `where` + `select` như Prisma, gặp điều kiện hay cột lạ thì ném. Mọi số phiếu, số tiền ở đây là bịa.
 */
import { createJournalEntriesForTransaction, dieuChinhDoanhThuConSong } from '../src/lib/autoJournal'
import { soatSoSach } from '../src/lib/reconcile'
import accountingReconcileRouter from '../src/routes/accountingReconcile'
import taxRouter from '../src/routes/tax'
import { mocNgayLoc } from '../src/lib/vnTime'

let dat = 0, hong = 0
const J = JSON.stringify
const ca = (ten: string, dk: boolean, thucTe?: unknown) => {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — thực tế: ${J(thucTe)?.slice(0, 900)}` : ''}`) }
}
const nhom = (ten: string) => console.log(`\n▶ ${ten}\n`)

// ─── Kho giả ─────────────────────────────────────────────────────────────────────
type Dong = Record<string, any>
const giaTri = (v: any) => (v instanceof Date ? v.getTime() : v)
const LOC: Record<string, (d: any, v: any) => boolean> = {
    in: (d, v) => v.includes(d), notIn: (d, v) => !v.includes(d), not: (d, v) => d !== v, gt: (d, v) => d > v, startsWith: (d, v) => String(d ?? '').startsWith(v),
    gte: (d, v) => d != null && giaTri(d) >= giaTri(v), lte: (d, v) => d != null && giaTri(d) <= giaTri(v),
}
const hop = (d: Dong, w: Dong = {}): boolean => Object.entries(w).every(([k, v]) => {
    if (k === 'OR') return v.some((x: Dong) => hop(d, x))
    if (k === 'AND') return v.every((x: Dong) => hop(d, x))
    if (!(k in d)) throw new Error(`kho giả: where dùng cột lạ «${k}»`)
    if (v === null || typeof v !== 'object') return d[k] === v
    return Object.entries(v).every(([phep, x]) => {
        if (!LOC[phep]) throw new Error(`kho giả: điều kiện lạ «${phep}»`)
        return LOC[phep]!(d[k], x)
    })
})
const chon = (d: Dong, sel?: Dong): Dong => !sel ? structuredClone(d) : Object.fromEntries(Object.keys(sel).map(k => {
    if (!(k in d)) throw new Error(`kho giả: select cột lạ «${k}»`)
    return [k, d[k]]
}))

interface Kho { so: Dong[]; phieu: Dong[]; donSan: Dong[]; tra: Dong[]; khoaDen: string | null; hongDocSo: ((where: Dong) => boolean) | null }
const taoKho = (o: Partial<Kho> = {}): Kho => ({ so: [], phieu: [], donSan: [], tra: [], khoaDen: null, hongDocSo: null, ...o })

function prismaGia(kho: Kho): any {
    const rong = { findMany: async () => [], findFirst: async () => null, findUnique: async () => null }
    const doc = (ds: Dong[]) => ({ findMany: async (o: Dong = {}) => ds.filter(d => hop(d, o.where)).map(d => chon(d, o.select)) })
    const bang: Record<string, any> = {
        journalEntry: {
            findMany: async (o: Dong = {}) => {
                if (kho.hongDocSo?.(o.where || {})) throw new Error('mất kết nối tới cơ sở dữ liệu')
                return doc(kho.so).findMany(o)
            },
            create: async ({ data }: Dong) => {
                if (kho.so.some(x => x.reference === data.reference)) throw Object.assign(new Error('trùng khoá reference'), { code: 'P2002' })
                kho.so.push({ notes: null, ...data })
                return data
            },
        },
        transaction: { ...doc(kho.phieu), findUnique: async (o: Dong) => (await doc(kho.phieu).findMany(o))[0] ?? null },
        onlineOrder: doc(kho.donSan),
        returnOrder: doc(kho.tra),
        periodLock: { findFirst: async () => (kho.khoaDen ? { lockDate: kho.khoaDen, periodType: 'month', createdAt: new Date() } : null), findMany: async () => [] },
        storeSettings: { findFirst: async () => ({ businessType: 'company' }) },
        customer: { aggregate: async () => ({ _sum: { debt: 0 } }) },
        ...Object.fromEntries(['importReceipt', 'expense', 'inventoryTransaction', 'product', 'supplier', 'chartOfAccount', 'payrollRecord', 'fixedAsset', 'supplierReturn'].map(t => [t, rong])),
        $queryRawUnsafe: async () => [{ co: false }],   // chưa có bảng phiếu trả NCC
    }
    return new Proxy(bang, { get: (t, k: string) => { if (k in t || k === 'then') return t[k]; throw new Error(`kho giả: chạm bảng lạ «${k}»`) } })
}

// ─── Dữ liệu bịa ─────────────────────────────────────────────────────────────────
const NGAY = '2031-08-12'
const phieu = (so: string, subtotal: number, o: Dong = {}): Dong => ({
    id: `t-${so}`, receiptNumber: so, customerName: 'Khách thử', branchId: 'cn-1', status: 'completed', revisionOfId: null,
    subtotal, discount: 0, discountType: 'fixed', tax: 0, total: subtotal, amountReceived: subtotal,
    createdAt: new Date(`${NGAY}T03:00:00Z`), transactionDate: null,
    items: [{ productId: 'sp-1', quantity: 2, baseQuantity: 2, product: { costPrice: 11_000 } }], payments: [{ type: 'cash', amount: subtotal }], ...o,
})
const but = (reference: string, no: string, co: string, amount: number, o: Dong = {}): Dong => ({
    date: NGAY, description: reference, debitAccount: no, debitAccountName: `Tên ${no}`, creditAccount: co, creditAccountName: `Tên ${co}`,
    amount, reference, referenceType: 'sale', notes: null, branchId: 'cn-1', createdBy: null, ...o,
})
const dieuChinh = (so: string, tien: number, o: Dong = {}) => but(`ADJ-SALE-${so}`, '131-TIKTOK', '511', tien, o)
/** Bút đảo như hệ thống ghi: đổi chỗ Nợ / Có, mang ngày đảo — ở đây là ngoài kỳ tháng 8. */
const dao = (b: Dong, tienTo: 'REV-' | 'VOID-') =>
    but(`${tienTo}${b.reference}`, b.creditAccount, b.debitAccount, b.amount, { date: '2031-10-02', referenceType: tienTo === 'VOID-' ? 'void' : 'sale' })
const san = (m: string) => `ONLINE-TIK-${m}`

/** Số dư bên Có của nhóm tài khoản, chỉ tính bút toán của MỘT phiếu. */
const duCo = (so: Dong[], tk: string, soPhieu: string) => so.filter(b => /^(?:REV-|VOID-)?(?:ADJ-)?[A-Z]+-(.+)$/.exec(b.reference)?.[1] === soPhieu)
    .reduce((s, b) => s + (b.creditAccount.startsWith(tk) ? b.amount : 0) - (b.debitAccount.startsWith(tk) ? b.amount : 0), 0)
const tim = (so: Dong[], ref: string) => so.find(b => b.reference === ref)

/** Ghi sổ một phiếu trên sổ cho trước; trả sổ sau khi ghi, kết quả và những bút toán mới. */
async function ghi(p: Dong, coSan: Dong[] = []) {
    const kho = taoKho({ so: structuredClone(coSan) })
    const kq = await createJournalEntriesForTransaction(prismaGia(kho), p as any, { userId: 'u1' })
    return { kho, kq, moi: kho.so.slice(coSan.length) }
}
/** Chặn console.error trong lúc chạy, trả lại các dòng đã in: ca «nói thật khi hỏng» phải thấy log, còn màn hình thì sạch. */
async function nghe<T>(f: () => Promise<T>): Promise<{ ra: T; log: string[] }> {
    const goc = console.error, log: string[] = []
    console.error = (...a: unknown[]) => { log.push(a.map(String).join(' ')) }
    try { return { ra: await f(), log } } finally { console.error = goc }
}

// ─── Gọi route thật: bỏ lớp đăng nhập, giữ khoá quyền + handler ───────────────────
async function goi(router: any, duong: string, kho: Kho, o: { body?: Dong; query?: Dong } = {}) {
    const buoc: Function[] = router.stack.find((l: any) => l.route?.path === duong && l.route.methods.post)?.route.stack.map((l: any) => l.handle) || []
    if (buoc.length < 3) throw new Error(`không tìm thấy route ${duong} kèm khoá quyền`)
    const req: any = { params: {}, headers: {}, method: 'POST', body: o.body || {}, query: o.query || {}, storePrisma: prismaGia(kho), user: { userId: 'u1', role: 'admin' } }
    const res: any = { ma: 200, than: null, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }
    return { ma: res.ma as number, d: res.than?.data as any, than: res.than as any }
}

async function main() {
    nhom('A. Hàm ghi sổ của một phiếu bán')
    {
        const p = phieu(san('A'), 500_000), so = [dieuChinh(san('A'), 120_000)]
        const { kho, kq, moi } = await ghi(p, so)
        const sale = tim(moi, `SALE-${san('A')}`)
        ca('phiếu chỉ có ADJ-SALE-: SALE- = doanh thu trên phiếu trừ phần đã có', sale?.amount === 380_000, sale)
        ca('…511 của phiếu đúng bằng doanh thu trên phiếu, không phải cộng thêm phần chênh', duCo(kho.so, '511', san('A')) === 500_000, duCo(kho.so, '511', san('A')))
        ca('…phải thu TikTok của phiếu cũng đúng bằng doanh thu trên phiếu', duCo(kho.so, '131-TIKTOK', san('A')) === -500_000, duCo(kho.so, '131-TIKTOK', san('A')))
        ca('…giá vốn ghi đủ như phiếu thường', tim(moi, `COGS-${san('A')}`)?.amount === 22_000 && moi.length === 2, moi)
        ca('…ghi chú của SALE- nói rõ vì sao nhỏ hơn phiếu', /500\.000đ/.test(sale?.notes) && /120\.000đ/.test(sale?.notes) && sale?.notes.includes(`ADJ-SALE-${san('A')}`), sale?.notes)
        ca('…không báo lỗi', kq.loi.length === 0, kq.loi)
        const truoc = J(kho.so)
        const lai = await createJournalEntriesForTransaction(prismaGia(kho), p as any, {})
        ca('chạy lại: không ghi thêm bút toán nào', lai.created.length === 0 && lai.loi.length === 0 && J(kho.so) === truoc, lai)
    }
    for (const kieu of ['REV-', 'VOID-'] as const) {
        const adj = dieuChinh(san('B'), 50_000)
        const { kho, moi } = await ghi(phieu(san('B'), 300_000), [adj, dao(adj, kieu)])
        const sale = tim(moi, `SALE-${san('B')}`)
        ca(`ADJ-SALE- đã đảo bằng ${kieu}: ghi đủ doanh thu trên phiếu, 511 đúng bằng phiếu`, sale?.amount === 300_000 && sale?.notes === null && duCo(kho.so, '511', san('B')) === 300_000, sale)
    }
    {
        const { moi } = await ghi(phieu(san('D'), 100_000), [dieuChinh(san('KHAC'), 70_000), dieuChinh(`${san('D')}9`, 60_000)])
        ca('phiếu thường: bút toán y như trước, từng chữ; ADJ-SALE- của phiếu khác không dính vào', J(moi) === J([
            {
                notes: null, date: NGAY, description: `Bán hàng qua TikTok ${san('D')} - KH: Khách thử`, debitAccount: '131-TIKTOK', debitAccountName: 'Phải thu Công ty TikTok',
                creditAccount: '511', creditAccountName: 'Doanh thu bán hàng', amount: 100_000, reference: `SALE-${san('D')}`, referenceType: 'sale', branchId: 'cn-1', createdBy: 'u1',
            },
            {
                notes: null, date: NGAY, description: `Giá vốn hàng bán ${san('D')}`, debitAccount: '632', debitAccountName: 'Giá vốn hàng bán',
                creditAccount: '156', creditAccountName: 'Hàng hóa', amount: 22_000, reference: `COGS-${san('D')}`, referenceType: 'sale', branchId: 'cn-1', createdBy: 'u1',
            },
        ]), moi)
    }
    {
        const coSan = [but(`SALE-${san('E')}`, '131-TIKTOK', '511', 250_000), dieuChinh(san('E'), 30_000), but(`COGS-${san('E')}`, '632', '156', 22_000)]
        const { moi, kq } = await ghi(phieu(san('E'), 280_000), coSan)
        ca('phiếu đã có cả SALE- lẫn ADJ-SALE-: không ghi gì, không báo lỗi', moi.length === 0 && kq.loi.length === 0, moi)
    }
    {
        const giam = await ghi(phieu('HD-F', 400_000, { payments: [], amountReceived: 0 }), [but('ADJ-SALE-HD-F', '511', '131', 60_000)])
        ca('điều chỉnh GIẢM (Nợ 511): SALE- cộng lại phần đã giảm, 511 đúng bằng phiếu', tim(giam.moi, 'SALE-HD-F')?.amount === 460_000 && duCo(giam.kho.so, '511', 'HD-F') === 400_000, giam.moi)
        const am = await ghi(phieu(san('G'), 175_000), [dieuChinh(san('G'), -25_000)])
        ca('điều chỉnh ghi Có 511 số ÂM: cũng ra đúng doanh thu trên phiếu', tim(am.moi, `SALE-${san('G')}`)?.amount === 200_000 && duCo(am.kho.so, '511', san('G')) === 175_000, am.moi)
    }
    {
        const { kho, moi, kq } = await ghi(phieu('HD-L', 1_000_000, { discount: 100_000, tax: 72_000, total: 972_000, payments: [], amountReceived: 0 }), [but('ADJ-SALE-HD-L', '131', '511', 200_000)])
        ca('phiếu có giảm giá + thuế: DISC-, VAT- giữ nguyên, phải thu đúng bằng tổng phiếu', kq.loi.length === 0
            && tim(moi, 'SALE-HD-L')?.amount === 800_000 && tim(moi, 'DISC-HD-L')?.amount === 100_000 && tim(moi, 'VAT-HD-L')?.amount === 72_000 && duCo(kho.so, '131', 'HD-L') === -972_000, moi)
    }
    {
        const du = await ghi(phieu(san('H'), 90_000), [dieuChinh(san('H'), 90_000)])
        ca('điều chỉnh đã bằng trọn doanh thu: không ghi SALE- 0đ, không báo lỗi, giá vốn vẫn vào sổ', J(du.moi.map(b => b.reference)) === J([`COGS-${san('H')}`]) && du.kq.loi.length === 0, du)
        const { ra: thua, log } = await nghe(() => ghi(phieu(san('I'), 90_000), [dieuChinh(san('I'), 95_000)]))
        ca('sổ đang ghi NHIỀU hơn phiếu: không ghi thêm doanh thu, trả lý do kèm hai con số, có log', !tim(thua.moi, `SALE-${san('I')}`) && thua.kq.loi.length === 1
            && thua.kq.loi[0]!.ref === `SALE-${san('I')}` && /95\.000đ.*90\.000đ/.test(thua.kq.loi[0]!.thongBao) && log.length === 1, { thua, log })
    }
    ca('dieuChinhDoanhThuConSong: chỉ lấy ADJ-SALE- chạm 511 và còn sống', J([...dieuChinhDoanhThuConSong([
        dieuChinh('X1', 10), dieuChinh('X2', 20), dao(dieuChinh('X2', 20), 'REV-'), dieuChinh('X3', 30), dao(dieuChinh('X3', 30), 'VOID-'),
        but('SALE-X4', '131', '511', 40), but('ADJ-COGS-X5', '632', '156', 50), but('ADJ-SALE-X6', '131', '711', 60), but('ADJ-SALE-X7', '5111', '131', 70), { reference: null },
    ])]) === J([['X1', 10], ['X7', -70]]))

    nhom('B. Không đọc được sổ')
    {
        const kho = taoKho({ so: [dieuChinh(san('A'), 120_000)], hongDocSo: () => true })
        const { ra: kq, log } = await nghe(() => createJournalEntriesForTransaction(prismaGia(kho), phieu(san('A'), 500_000) as any, {}).catch((e: any) => ({ nem: String(e), created: [], loi: [] as any[] })))
        ca('không ghi bút toán nào, không ném lỗi', kho.so.length === 1 && kq.created.length === 0 && !('nem' in kq), { kq, so: kho.so })
        ca('…nói ra: một dòng lý do + một dòng log có số phiếu và lỗi gốc', kq.loi.length === 1 && kq.loi[0]!.loai === 'doc-so' && kq.loi[0]!.thongBao.includes('mất kết nối')
            && log.length === 1 && log[0]!.includes(san('A')) && log[0]!.includes('mất kết nối'), { kq, log })
        kho.hongDocSo = null
        await createJournalEntriesForTransaction(prismaGia(kho), phieu(san('A'), 500_000) as any, {})
        ca('…đọc lại được thì ghi bù ra đúng doanh thu trên phiếu', duCo(kho.so, '511', san('A')) === 500_000, kho.so)

        // Khoá sổ chỉ chặn ngày đã qua (periodLock.khoaSoChan) ⇒ phiếu này phải mang ngày trong quá khứ thật
        const khoa = taoKho({ khoaDen: '2025-08-31', hongDocSo: () => true })
        const nem = await createJournalEntriesForTransaction(prismaGia(khoa), phieu(san('A'), 500_000, { createdAt: new Date('2025-08-12T03:00:00Z') }) as any, {})
            .then(() => null, (e: any) => e)
        ca('kỳ đã khoá sổ: vẫn ném PERIOD_LOCKED như cũ dù không đọc được sổ', nem?.code === 'PERIOD_LOCKED' && khoa.so.length === 0, String(nem))
    }

    /** Năm phiếu của tháng 8: A chỉ có ADJ-, B / C có ADJ- đã đảo ở tháng 10, D phiếu thường, E đã đủ SALE- + ADJ- + giá vốn. */
    const PHIEU = [phieu(san('A'), 500_000), phieu(san('B'), 300_000), phieu(san('C'), 200_000), phieu(san('D'), 100_000), phieu(san('E'), 280_000)]
    const adjB = dieuChinh(san('B'), 50_000), adjC = dieuChinh(san('C'), 40_000)
    const SO = [
        dieuChinh(san('A'), 120_000), adjB, dao(adjB, 'REV-'), adjC, dao(adjC, 'VOID-'),
        but(`SALE-${san('E')}`, '131-TIKTOK', '511', 250_000), dieuChinh(san('E'), 30_000), but(`COGS-${san('E')}`, '632', '156', 22_000),
    ]
    const khoThang8 = () => taoKho({ so: structuredClone(SO), phieu: PHIEU })
    const dungPhieu = (so: Dong[]) => PHIEU.every(p => duCo(so, '511', p.receiptNumber) === p.subtotal)
    const KY = { from: '2031-08-01', to: '2031-08-31' }
    const soat = (kho: Kho) => soatSoSach(prismaGia(kho), { ...KY, start: mocNgayLoc(KY.from, 'dau'), end: mocNgayLoc(KY.to, 'cuoi') })
    const mucBan = async (kho: Kho) => (await soat(kho)).vanDe.find(v => v.code === 'ban-chua-ghi')

    nhom('C. Đối Chiếu Sổ Sách')
    {
        const v = await mucBan(khoThang8())
        // A 500 − 120, B 300, C 200 (điều chỉnh đã đảo, bút đảo nằm ngoài kỳ), D 100; E đã vào sổ
        ca('số tiền còn thiếu = tổng phiếu trừ phần điều chỉnh còn sống của CHÍNH các phiếu đó', v?.soLuong === 4 && v?.tien === 980_000, v)
        ca('…câu chữ nói rõ đã trừ bao nhiêu', !!v && /Tổng 980\.000 ₫/.test(v.chiTiet) && /Đã trừ 120\.000 ₫/.test(v.chiTiet), v?.chiTiet)
        const thuong = await mucBan(taoKho({ phieu: PHIEU, so: SO.filter(b => !b.reference.includes('ADJ-SALE-')) }))
        ca('không có điều chỉnh nào: câu chữ và số tiền như cũ', thuong?.tien === 1_100_000
            && thuong?.chiTiet === 'Tổng 1.100.000 ₫ doanh thu chưa có bút toán — Báo cáo kết quả kinh doanh đang thiếu đúng khoản này.', thuong)
        const nem = await soat({ ...khoThang8(), hongDocSo: w => !!w.OR }).then(() => null, e => String(e))
        ca('không đọc được phần điều chỉnh thì báo lỗi, không ra con số thừa', /mất kết nối/.test(nem || ''), nem)
    }

    nhom('D1. Nút «Ghi bù» ở Đối Chiếu Sổ Sách')
    {
        const kho = khoThang8()
        const r = await goi(accountingReconcileRouter, '/reconcile/fix', kho, { body: KY })
        ca('511 của từng phiếu đúng bằng doanh thu trên phiếu', r.ma === 200 && dungPhieu(kho.so), PHIEU.map(p => [p.receiptNumber, p.subtotal, duCo(kho.so, '511', p.receiptNumber)]))
        ca('…tiền doanh thu ghi thêm = đúng số trang đối chiếu vừa báo', kho.so.slice(SO.length).filter(b => b.reference.startsWith('SALE-')).reduce((s, b) => s + b.amount, 0) === 980_000, r.d)
        ca('…báo xong, không có dòng nào không ghi được', r.d?.xong === true && r.d?.conLai === 0 && r.d?.soKhongGhiDuoc === 0, r.d)
        ca('…soát lại: không còn hoá đơn nào chưa vào sổ', (await mucBan(kho)) === undefined)
        const truoc = J(kho.so)
        const lai = await goi(accountingReconcileRouter, '/reconcile/fix', kho, { body: KY })
        ca('bấm lại: không ghi thêm gì', lai.d?.soButToan === 0 && J(kho.so) === truoc, lai.d)
    }
    {
        const kho = { ...khoThang8(), hongDocSo: (w: Dong) => !!w.reference?.in?.includes(`SALE-${san('A')}`) }
        const { ra: r } = await nghe(() => goi(accountingReconcileRouter, '/reconcile/fix', kho, { body: KY }))
        ca('không đọc được sổ của một phiếu: bỏ phiếu đó, các phiếu khác vẫn ghi', !tim(kho.so, `SALE-${san('A')}`) && !!tim(kho.so, `SALE-${san('D')}`), r.d)
        ca('…KHÔNG báo «xong»: phiếu đó tính vào số còn lại, kèm lý do', r.d?.xong === false && r.d?.conLai === 1 && r.d?.soKhongGhiDuoc === 1 && r.d?.khongGhiDuoc?.[0]?.ref === `SALE-${san('A')}`, r.d)
        const lai = await goi(accountingReconcileRouter, '/reconcile/fix', { ...kho, hongDocSo: null }, { body: KY })
        ca('…bấm lại khi đọc được: ghi nốt, 511 của mọi phiếu đúng', lai.d?.xong === true && dungPhieu(kho.so), lai.d)
    }

    nhom('D2. Nút «Đồng bộ bút toán» ở trang Thuế')
    /* Đơn sàn còn trong bảng: M có phiếu bán ngày 31/07 (chỉ có ADJ-) mà đơn tạo 01/08 ⇒ chạy tháng 8 thì khối đơn sàn gặp đơn, khối phiếu bán
     * không gặp phiếu. N không có phiếu bán nào. */
    const donSan = (m: string, subtotal: number): Dong => ({
        id: `o-${m}`, orderNumber: `TIK-${m}`, platform: 'tiktok', status: 'COMPLETED', customerName: null, subtotal, total: subtotal, shippingFee: 0,
        createdAt: new Date('2031-08-01T02:00:00Z'), items: [],
    })
    const phieuM = phieu(san('M'), 700_000, { createdAt: new Date('2031-07-31T02:00:00Z') })
    const khoThue = () => taoKho({ so: [...structuredClone(SO), dieuChinh(san('M'), 150_000, { date: '2031-07-31' })], phieu: [...PHIEU, phieuM], donSan: [donSan('A', 500_000), donSan('M', 700_000), donSan('N', 60_000)] })
    const dongBo = (kho: Kho, month: string) => goi(taxRouter, '/auto-journal', kho, { query: { year: '2031', month } })
    {
        const kho = khoThue()
        const r = await dongBo(kho, '8')
        ca('tháng 8: 511 của từng phiếu đúng bằng doanh thu trên phiếu', r.ma === 200 && dungPhieu(kho.so) && r.d?.soKhongGhiDuoc === 0, PHIEU.map(p => [p.receiptNumber, duCo(kho.so, '511', p.receiptNumber)]))
        ca('…đơn sàn có phiếu bán ở tháng khác đã mang ADJ-SALE-: không ghi nguyên tiền đơn', !tim(kho.so, `SALE-${san('M')}`), tim(kho.so, `SALE-${san('M')}`))
        ca('…đơn sàn không có phiếu bán: vẫn ghi doanh thu như cũ', tim(kho.so, `SALE-${san('N')}`)?.amount === 60_000, tim(kho.so, `SALE-${san('N')}`))
        await dongBo(kho, '7')
        ca('tháng 7: phiếu của đơn đó được ghi phần còn thiếu, 511 đúng bằng phiếu', duCo(kho.so, '511', san('M')) === 700_000, duCo(kho.so, '511', san('M')))
        const truoc = J(kho.so)
        await dongBo(kho, '8')
        ca('bấm lại: không ghi thêm gì', J(kho.so) === truoc)
    }
    {
        const kho = { ...khoThue(), hongDocSo: (w: Dong) => !!w.referenceType }
        const { ra: r } = await nghe(() => dongBo(kho, '8'))
        ca('không đọc được danh sách bút toán đã có: dừng cả lượt với mã 500, không ghi gì', r.ma === 500 && kho.so.length === SO.length + 1, { ma: r.ma, so: kho.so.length })
        const motPhieu = { ...khoThue(), hongDocSo: (w: Dong) => !!w.reference?.in?.includes(`SALE-${san('A')}`) }
        const { ra: r2 } = await nghe(() => dongBo(motPhieu, '8'))
        ca('không đọc được sổ của một phiếu: trả lý do, và khối đơn sàn cũng không ghi thay', r2.d?.soKhongGhiDuoc === 1 && r2.d?.khongGhiDuoc?.[0]?.ref === `SALE-${san('A')}` && !tim(motPhieu.so, `SALE-${san('A')}`), r2.d)
    }

    nhom('E. Phiếu trả của đơn sàn')
    {
        const tra = (code: string, hoaDonGoc: string, tien: number): Dong => ({
            id: `r-${code}`, code, originalInvoice: hoaDonGoc, transactionId: null, customerName: 'Khách thử', totalRefund: tien, refundAmount: tien,
            refundMethod: 'platform_refund', status: 'refunded', branchId: 'cn-1', createdAt: new Date(`${NGAY}T05:00:00Z`), items: [],
        })
        const saleH2 = but(`SALE-${san('H2')}`, '131-TIKTOK', '511', 120_000), saleH3 = but('SALE-ONLINE-SPE-H3', '131-SHOPEE', '511', 130_000)
        const kho = () => taoKho({
            phieu: [
                phieu(san('H1'), 110_000, { status: 'voided' }), phieu(san('H2'), 120_000, { status: 'voided' }), phieu('ONLINE-SPE-H3', 130_000, { status: 'returned' }),
                phieu(san('C4'), 140_000), phieu(san('H6'), 60_000, { status: 'voided' }), phieu('HD0007', 70_000, { status: 'voided' }),
            ],
            so: [
                saleH2, dao(saleH2, 'REV-'), saleH3, dao(saleH3, 'VOID-'), but(`SALE-${san('H6')}`, '131-TIKTOK', '511', 60_000),
            ],   // C4 còn hiệu lực nhưng chưa lên sổ: phần hoàn vẫn phải tính là chưa ghi
            tra: [
                tra('RTN-TT-1', 'H1', 110_000), tra('RTN-TT-2', 'TIK-H2', 120_000), tra('RTN-SH-3', 'H3', 130_000),   // huỷ trước khi lên sổ · đã đảo REV- · đã đảo VOID-
                tra('RTN-TT-4', 'C4', 40_000), tra('RTN-SH-5', 'KHONG-THAY', 50_000), tra('RTN-TT-6', 'H6', 60_000), tra('TH0007', 'HD0007', 70_000),
            ],
        })
        const PHAI_GHI = ['RET-RTN-TT-4', 'RET-RTN-SH-5', 'RET-RTN-TT-6', 'RET-TH0007']
        const daGhiTra = (k: Kho) => k.so.filter(b => b.reference.startsWith('RET-')).map(b => b.reference)
        const mucTra = async (k: Kho) => (await soat(k)).vanDe.find(v => v.code === 'tra-chua-ghi')

        const v = await mucTra(kho())
        ca('đối chiếu: chỉ đếm hoàn một phần, không thấy phiếu bán, phiếu huỷ mà doanh thu còn trên sổ, và phiếu trả không phải của sàn', v?.soLuong === 4 && v?.tien === 220_000
            && J(v?.viDu) === J(PHAI_GHI.map(r => r.slice(4))), v)

        const k1 = kho(), r1 = await goi(accountingReconcileRouter, '/reconcile/fix', k1, { body: KY })
        ca('«Ghi bù»: ghi đúng bốn phiếu đó, không ghi phiếu trả của đơn đã huỷ', r1.ma === 200 && J(daGhiTra(k1)) === J(PHAI_GHI), daGhiTra(k1))
        ca('…soát lại không còn phiếu trả nào chưa vào sổ, bấm lại không ghi thêm', (await mucTra(k1)) === undefined
            && (await goi(accountingReconcileRouter, '/reconcile/fix', k1, { body: KY })).d?.soButToan === 0, daGhiTra(k1))

        const k2 = kho()
        await dongBo(k2, '8')
        ca('«Đồng bộ bút toán»: cùng bốn phiếu đó', J(daGhiTra(k2)) === J(PHAI_GHI), daGhiTra(k2))

        // Phiếu bán ở quầy khách đã trả hết: ghi bù cả bút bán (ngày bán) lẫn bút trả (ngày trả), sổ mới về 0
        const k5 = taoKho({ phieu: [phieu('HD0008', 90_000, { status: 'returned' }), phieu('HD0009', 80_000, { status: 'returned' })], tra: [{ ...tra('RT-0008', 'HD0008', 90_000), transactionId: 't-HD0008', refundMethod: 'cash', status: 'completed' }] })
        await goi(accountingReconcileRouter, '/reconcile/fix', k5, { body: KY })
        ca('phiếu khách trả hết: ghi bù bút bán rồi bút trả; phiếu trả hết đời cũ không có phiếu trả thì không ghi', tim(k5.so, 'SALE-HD0008')?.amount === 90_000 && tim(k5.so, 'RET-RT-0008')?.amount === 90_000
            && !tim(k5.so, 'SALE-HD0009'), k5.so.map(b => [b.reference, b.amount]))

        const hongDocSo = (w: Dong) => !!w.reference?.in?.includes(`REV-SALE-${san('H1')}`)
        const k3 = { ...kho(), hongDocSo }, { ra: r3 } = await nghe(() => goi(accountingReconcileRouter, '/reconcile/fix', k3, { body: KY }))
        const k4 = { ...kho(), hongDocSo }, { log } = await nghe(() => dongBo(k4, '8'))
        ca('không đọc được doanh thu của đơn đã huỷ: không ghi phiếu trả nào, «Ghi bù» báo lỗi, «Đồng bộ bút toán» để lại log', r3.ma === 500 && daGhiTra(k3).length === 0
            && daGhiTra(k4).length === 0 && log.some(d => d.includes('mất kết nối')), { ma: r3.ma, log })
    }

    console.log(`\n${hong === 0 ? '✓' : '✗'} ${dat}/${dat + hong} ca đạt`)
    process.exit(hong === 0 ? 0 : 1)
}

main().catch(e => { console.error('Bộ kiểm hỏng:', e); process.exit(1) })
