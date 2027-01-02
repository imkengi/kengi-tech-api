/**
 * Bộ soát «TỜ VNPT CHƯA PHÁT HÀNH XONG» (02/01/2027).
 *   npx tsx scripts/check-hddt-chua-xong.ts
 *
 * VNPT cấp SỐ trước, xin mã và ký sau. Hỏng ở giữa thì tờ nằm lại bên họ ở «Phát hành lỗi»: có số mà khách không dùng được. Bản trước thấy có số là ghi sổ
 * «Đã gửi CQT», lượt sau lại bỏ qua vì tưởng xong, nên không ai biết tờ đó phải phát hành lại. Bộ này canh:
 *  A. Đọc tình trạng một tờ: lúc nào là xong, lúc nào chưa, lúc nào là không hỏi được.
 *  B. CHÍNH VnptProvider phát hành qua VNPT giả: báo lỗi mà tờ nằm lại, báo thành công rồi hỏng ký, trùng Fkey, đứt mạng.
 *  C. Xuất một phiếu: sổ ghi lỗi nhưng giữ số, bấm lại chỉ hỏi đúng tờ đó, phát hành lại ở cổng xong thì tự thành «đã gửi».
 *  D. CHÍNH lượt đêm 20:30: hạ tờ ghi nhầm của hai ngày qua, một tin nêu đủ số, chạy lại không báo trùng.
 *  E. Đồng bộ một tờ, soát theo khoảng ngày, «Ghi bù», tờ thay thế.
 *
 * Tờ điều chỉnh: check-hd-can-dieu-chinh (phần K). Các hạn chờ: check-luot-dem-ket. Mã, tên, số đều bịa (kho mã công khai). Không DB, không mạng.
 */
import einvoiceRouter, { issueInvoiceForTransaction } from '../src/routes/einvoice'
import taxAuditRouter from '../src/routes/taxAudit'
import { runQueueForStore } from '../src/cron/einvoiceQueue'
import { VnptProvider, vnptFkey } from '../src/services/einvoice/vnpt'
import { ghiTheoTo } from '../src/services/einvoice/soatTo'
import { doiNamKyHieu, namVN } from '../src/lib/kyHieuHoaDon'
import { taoBoXetTonThue } from '../src/lib/maChanHoaDon'
import { csdlGia } from './gia-csdl'
import { CAU_KHONG_MA, rutHanVnpt, vnptGia, type KichBan } from './gia-vnpt'

const KY_HIEU = doiNamKyHieu('C26MGI', namVN(new Date()))
let dat = 0, hong = 0
const ok = (ten: string, dk: boolean, thucTe?: unknown) => {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe).slice(0, 900)}` : ''}`) }
}
const im = async <T>(fn: () => Promise<T>): Promise<{ kq: T; log: string[] }> => {
    const log: string[] = [], goc = [console.log, console.warn, console.error] as const
    console.log = console.warn = console.error = (...a: any[]) => { log.push(a.map(String).join(' ')) }
    try { return { kq: await fn(), log } } finally { [console.log, console.warn, console.error] = goc }
}
const truoc = (gio: number) => new Date(Date.now() - gio * 3600_000)
const CAU_HINH = {
    id: 'cfg', active: true, provider: 'vnpt', companyName: 'Cửa hàng thử', taxCode: '', apiUrl: 'https://gia.example.test', apiKey: 'gia', apiSecret: 'gia', templateId: '2/001', serialNo: KY_HIEU,
    extra: JSON.stringify({ autoIssueOnDelivery: true, autoIssueSince: truoc(24 * 20).toISOString() }),
}

// ═══ SỔ GIẢ: `soPhieu` phiếu online đã giao, mỗi phiếu 2 Cái mã TEST-X; tồn kho thuế nhập `nhap` Cái ═══
function kho(o: { soPhieu?: number; nhap?: number; cauHinh?: any; hoaDon?: any[]; email?: string } = {}) {
    const n = o.soPhieu ?? 1, ma = Array.from({ length: n }, (_, i) => `tx${i + 1}`)
    const g = csdlGia({
        eInvoiceConfig: [{ ...CAU_HINH, ...o.cauHinh }],
        transaction: ma.map((id, i) => ({
            id, receiptNumber: `ONLINE-TEST-${i + 1}`, status: 'completed', subtotal: 20_000, discount: 0, tax: 0, total: 20_000, customerName: 'Khách thử', customerId: null,
            vatBuyerInfo: o.email ? JSON.stringify({ name: 'Khách thử', email: o.email }) : null, vatStatus: 'none', vatInvoiceNumber: null, vatIssuedAt: null, createdAt: truoc(60), branchId: null,
        })),
        transactionItem: ma.map(id => ({ id: `${id}-d`, transactionId: id, productId: 'px', productName: 'Hàng thử', sku: 'TEST-X', quantity: 2, baseQuantity: 2, unitPrice: 10_000, lineTotal: 20_000, discount: 0 })),
        product: [{ id: 'px', sku: 'TEST-X', name: 'Hàng thử', baseUnit: 'Cái', invoiceUnit: null, bundleId: null }],
        eInvoice: (o.hoaDon || []).map((h, i) => ({
            id: `hd${i + 1}`, provider: 'vnpt', invoiceType: 'SALE', status: 'SENT', invoiceSymbol: KY_HIEU, lookupCode: null, errorMessage: null, invoiceDate: new Date().toISOString().slice(0, 10), totalAmount: 20_000, buyerName: 'Khách thử',
            createdAt: truoc(5), updatedAt: truoc(5), issuedAt: truoc(5), sentAt: truoc(5), ...h,
        })),
    }, {
        sql: (cau: string) => {
            const coTo = (id: string, dk: (h: any) => boolean) => g.bang('eInvoice').some(h => h.transactionId === id && h.invoiceType !== 'ADJUSTMENT' && dk(h)), daXong = (h: any) => ['issued', 'SENT'].includes(h.status)
            if (cau.includes('AS "hasBuyerInfo"')) {
                const [, lim = 1e9] = cau.match(/LIMIT (\d+)/) || [], [, tu = 0] = cau.match(/OFFSET (\d+)/) || []
                return g.bang('transaction').filter(t => !coTo(t.id, daXong)).slice(Number(tu), Number(tu) + Number(lim))
                    .map(t => ({ id: t.id, receiptNumber: t.receiptNumber, total: t.total, deliveredAt: truoc(30), hasReturn: false, hasBuyerInfo: false, platform: 'test' }))
            }
            if (cau.includes('"ImportReceiptItem"')) return [{ k: 'test-x', q: o.nhap ?? 1000 }]
            if (cau.includes(`e."invoiceType" <> 'ADJUSTMENT'`)) {
                const giuCho = cau.includes(`e.status = 'ERROR' AND e."invoiceNumber" IS NOT NULL`)
                return [{ k: 'test-x', q: g.bang('transactionItem').filter(d => coTo(d.transactionId, h => daXong(h) || (giuCho && h.status === 'ERROR' && !!h.invoiceNumber))).reduce((s, d) => s + d.baseQuantity, 0) }]
            }
            if (cau.includes('to_regclass')) return [{ co: false }]
            if (/"invoiceType" = 'ADJUSTMENT'|LIKE 'ONLINE-SPE|"DeviceToken"/.test(cau)) return []
            return undefined
        },
    })
    return { ...g, hd: () => g.bang('eInvoice'), phieu: (id = 'tx1') => g.bang('transaction').find(t => t.id === id)!, tin: () => g.bang('notification') }
}
const gon = (h: any) => `${h.invoiceType === 'SALE' ? '' : `${h.invoiceType} `}${h.status} ${h.invoiceNumber ?? '-'}`
/** Gọi thẳng hàm xử lý của một đường (bỏ lớp đăng nhập, phân quyền). */
async function goi(prisma: any, method: 'get' | 'post', duong: string, req: any = {}, router: any = einvoiceRouter): Promise<{ ma: number; than: any }> {
    const res: any = { ma: 200, status(m: number) { this.ma = m; return this }, json(b: any) { this.than = b; return this }, send(b: any) { this.than = b; return this }, set() { return this } }
    await im(() => router.stack.find((l: any) => l.route?.path === duong && l.route.methods[method])!.route.stack.at(-1)!
        .handle({ params: {}, query: {}, body: {}, user: { role: 'admin' }, storePrisma: prisma, ...req }, res, () => { }))
    return res
}

// ═══ A. ĐỌC TÌNH TRẠNG MỘT TỜ ═══
async function phanA() {
    console.log('— A. Đọc tình trạng một tờ bên VNPT —')
    const p = new VnptProvider(), MA = 'M2-26-GIA01-00000000009'
    const tra = async (data: any, status = 200, than?: string) => {
        (globalThis as any).fetch = async (u: any) => String(u).includes('/auth') ? new Response(JSON.stringify({ err_code: '0', data: { access_token: 'a', clientId: 'c' } })) : new Response(than ?? JSON.stringify(data), { status })
        return p.findByFkey(CAU_HINH as any, 'f1')
    }
    const to = (them: any) => tra({ data: { id: 1, sHDon: '00000009', mCCQT: MA, status: 1, statusSend: 1, ...them } })
    for (const [ten, them, xong, cau] of [
        ['có số, có mã, tình trạng «phát hành» ⇒ xong', {}, true, null],
        ['VNPT không trả ô tình trạng ⇒ theo số và mã', { status: undefined }, true, null],
        ['đã bị tờ khác thay thế ⇒ vẫn là tờ đã phát hành', { status: 3 }, true, null],
        ['có số, KHÔNG mã, «phát hành lỗi» ⇒ chưa xong, kèm câu lỗi của VNPT', { mCCQT: null, status: 2, errorCode: 'E01', errorValue: CAU_KHONG_MA }, false, /^Hoá đơn số 9 chưa phát hành xong: chưa có mã của cơ quan thuế \(E01 Không tạo được Mã/],
        ['CÓ mã mà «phát hành lỗi» (hỏng bước ký) ⇒ vẫn là chưa xong', { status: 2, errorValue: 'Ký lỗi' }, false, /số 9 chưa phát hành xong: có mã của cơ quan thuế nhưng VNPT báo phát hành lỗi \(Ký lỗi\)/],
        ['không mã mà `statusSend` = 1 (chờ kết quả) ⇒ chưa xong, không phải «đã gửi»', { mCCQT: '', status: 1, statusSend: 1 }, false, /chưa có mã của cơ quan thuế/],
        ['«tạo mới» ⇒ chưa xong', { status: 0 }, false, /mới tạo, chưa phát hành/],
        ['chưa cấp số (toàn số 0) ⇒ chưa xong, không coi 0 là số hoá đơn', { sHDon: '00000000', mCCQT: null, status: 2 }, false, /^Hoá đơn chưa phát hành xong: VNPT chưa cấp số/],
    ] as const) {
        const t = await to(them)
        ok(ten, t.found && t.sent === xong && (cau ? cau.test(t.chuaXong || '') && /Vào cổng VNPT, lọc «Phát hành lỗi»/.test(t.chuaXong || '') : !t.chuaXong), t)
    }
    const huy = await to({ status: 5 })
    ok('đã huỷ trên cổng ⇒ nói là đã huỷ, không trả số (sổ khỏi giữ chỗ cho tờ bỏ đi)', huy.found && huy.daHuy === true && !huy.invoiceNumber && /số 9 của phiếu này đã huỷ bên VNPT/.test(huy.chuaXong || ''), huy)
    const khong = await tra({ err_code: '1', data: null }), khong404 = await tra({ message: 'Không tìm thấy hoá đơn' }, 404), khong500 = await tra({ message: 'Hoá đơn không tồn tại' }, 500)
    ok('VNPT nói không có tờ nào ⇒ «không có», không phải lỗi', [khong, khong404, khong500].every(t => !t.found && !t.loi), [khong, khong404, khong500])
    const hong500 = await tra(null, 502, '<html>Bad Gateway</html>'), hetPhien = await tra({ message: 'Unauthorized' }, 401), rong = await tra(null, 200, 'nghẽn')
    ok('máy chủ VNPT hỏng, hết phiên, trả về thứ không đọc được ⇒ «không hỏi được», đừng coi là không có tờ', [hong500, hetPhien, rong].every(t => !t.found && !!t.loi), [hong500, hetPhien, rong])
}

// ═══ B. PHÁT HÀNH ═══
async function phanB() {
    console.log('— B. CHÍNH VnptProvider phát hành —')
    const p = new VnptProvider(), F = vnptFkey('tx1')
    const hd: any = { transactionId: 'tx1', total: 20000, vatAmount: 0, vatRate: 0, buyerName: 'Khách thử', items: [{ name: 'Hàng thử', quantity: 2, unitPrice: 10000, amount: 20000 }] }
    const phat = async (kb: KichBan | undefined, sua: (v: ReturnType<typeof vnptGia>) => void = () => { }) => { const v = vnptGia({ kichBan: () => kb }); sua(v); return { v, r: (await im(() => p.issueInvoice(CAU_HINH as any, hd))).kq } }
    {
        const { r } = await phat('tot')
        ok('tờ tốt ⇒ thành công, số không còn số 0 đệm đầu', r.success && r.invoiceNumber === '101' && /^M2-26/.test(r.lookupCode || '') && r.invoiceSymbol === KY_HIEU, r)
        const d = await phat('dang-lam')
        ok('VNPT báo thành công mà tờ còn đang làm dở ⇒ xem lại tới khi xong', d.r.success && !!d.r.lookupCode && d.v.hoi.length === 2, d)
    }
    for (const [ten, kb] of [['VNPT báo «không cấp được số» mà tờ nằm lại có số', 'khong-ma'], ['VNPT báo THÀNH CÔNG kèm số và mã rồi hỏng ở bước ký', 'hong-ky']] as const) {
        const { v, r } = await phat(kb)
        ok(`${ten} ⇒ chưa phải là xong, giữ số để hỏi lại`, !r.success && r.chuaPhatHanhXong === true && r.invoiceNumber === '101' && /Hoá đơn số 101 chưa phát hành xong/.test(r.errorMessage || '') && v.gui.length === 1, r)
    }
    {
        const { v, r } = await phat('tot', v => { Object.assign(v.them(F, { so: '9' }), { ma: '', status: 2, loi: ['E01', CAU_KHONG_MA] }) })
        ok('trùng Fkey vì lần trước tờ nằm lại chưa xong ⇒ KHÔNG ghi nhận là đã phát hành (lỗi cũ: thấy có số là ghi «Đã gửi CQT»)', !r.success && r.chuaPhatHanhXong === true && r.invoiceNumber === '9' && v.to.size === 1, r)
        const tot = await phat('tot', v => { v.them(F, { so: '9' }) })
        ok('trùng Fkey mà tờ cũ tốt ⇒ nhận số của tờ đó như trước', tot.r.success && tot.r.invoiceNumber === '9', tot.r)
        const huy = await phat('tot', v => { v.them(F, { so: '9', status: 5 }) })
        ok('trùng Fkey mà tờ cũ đã huỷ ở cổng ⇒ lỗi, nói là tờ đã huỷ', !huy.r.success && /đã huỷ bên VNPT/.test(huy.r.errorMessage || '') && !huy.r.invoiceNumber, huy.r)
    }
    {
        const t = await phat('dut-tot'), h = await phat('dut-hong'), k = await phat('dut-truoc')
        ok('đứt mạng mà tờ bên kia tốt ⇒ nhận số; tờ chưa xong ⇒ lỗi kèm số; chưa tới nơi ⇒ lỗi không số', t.r.success && t.r.invoiceNumber === '101'
            && !h.r.success && h.r.chuaPhatHanhXong === true && h.r.invoiceNumber === '101' && !k.r.success && !k.r.chuaPhatHanhXong && !k.r.invoiceNumber, [t.r, h.r, k.r])
        const tc = await phat('tu-choi'), m = await phat('loi-500')
        ok('bị từ chối vì chứng thư ⇒ nguyên câu của VNPT, không tốn lượt hỏi; máy chủ họ hỏng ⇒ hỏi một lần rồi báo nguyên câu',
            /Chứng thư số không hợp lệ/.test(tc.r.errorMessage || '') && tc.v.hoi.length === 0 && /Lỗi máy chủ/.test(m.r.errorMessage || '') && !m.r.chuaPhatHanhXong && m.v.hoi.length === 1, [tc.r, m.r])
    }
    {
        const a = await phat('hong-ky', v => { v.che.hoi = 'dut' }), b = await phat('dang-lam', v => { v.che.hoi = '500' })
        ok('báo thành công kèm mã, không xem lại được ⇒ nhận theo lời đáp (lượt đêm còn xem lại)', a.r.success && a.r.invoiceNumber === '101', a.r)
        ok('… không kèm mã ⇒ chưa phải là xong, giữ số', !b.r.success && b.r.chuaPhatHanhXong === true && b.r.invoiceNumber === '101' && /chưa xem lại được/.test(b.r.errorMessage || ''), b.r)
    }
}

// ═══ C. XUẤT MỘT PHIẾU ═══
async function phanC() {
    console.log('— C. Xuất một phiếu: sổ giữ số, bấm lại chỉ hỏi đúng tờ đó —')
    const xuat = async (k: ReturnType<typeof kho>, id = 'tx1') => (await im(() => issueInvoiceForTransaction(k.prisma, id, {}))).kq
    {
        const v = vnptGia({ kichBan: () => 'khong-ma' }), k = kho({ email: 'khach@example.test' }), F = vnptFkey('tx1')
        const r1 = await xuat(k)
        ok('không cấp được mã ⇒ sổ ghi LỖI kèm số 101, phiếu bán chưa mang số, không báo «đã xuất», không gửi email', !r1.success && k.hd().map(gon).join() === 'ERROR 101' && k.hd()[0].issuedAt == null
            && k.phieu().vatStatus === 'none' && !k.phieu().vatInvoiceNumber && k.tin().length === 0 && v.email.length === 0, { r1, hd: k.hd(), tin: k.tin() })
        const r2 = await xuat(k)
        ok('bấm lại khi tờ vẫn chưa xong ⇒ chỉ hỏi, không gửi tờ nữa, không thêm bản ghi', !r2.success && /số 101 chưa phát hành xong/.test(r2.error || '') && v.gui.length === 1 && k.hd().length === 1 && r2.goiNcc === true, { r2, gui: v.gui, hd: k.hd().map(gon) })
        v.che.hoi = 'dut'
        const cu = JSON.stringify(k.hd()), r3 = await xuat(k)
        ok('bấm lại lúc không hỏi được VNPT ⇒ báo chưa hỏi được, sổ giữ nguyên', !r3.success && /Chưa hỏi được VNPT/.test(r3.error || '') && JSON.stringify(k.hd()) === cu && v.gui.length === 1, r3)
        delete v.che.hoi
        v.phatHanhLai(F)
        const r4 = await xuat(k), h = k.hd()[0]
        ok('phát hành lại ở cổng rồi bấm lại ⇒ bản ghi cũ thành «đã gửi», phiếu bán mang số 101, không gửi tờ nào', r4.success && r4.invoiceNumber === '101' && k.hd().length === 1 && h.status === 'SENT' && /^M2-26/.test(h.lookupCode) && !h.errorMessage && !!h.issuedAt
            && k.phieu().vatStatus === 'issued' && k.phieu().vatInvoiceNumber === '101' && v.gui.length === 1, { r4, h, p: k.phieu() })
        ok('… lúc này mới báo «Đã xuất hoá đơn số 101» và gửi email cho khách', k.tin().length === 1 && /Đã xuất hoá đơn số 101/.test(k.tin()[0].title) && v.email.length === 1, { tin: k.tin(), email: v.email })
        const r5 = await xuat(k)
        ok('… bấm nữa ⇒ «đã xuất số 101», không hỏi, không gửi', r5.success && r5.skipped === true && v.gui.length === 1, r5)
    }
    {
        // Lần đầu đứt mạng, lần sau trùng Fkey (chuyện thật tối 01/01/2027): sổ có bản ghi lỗi không số từ bản trước
        const v = vnptGia(), k = kho({ hoaDon: [{ transactionId: 'tx1', status: 'ERROR', invoiceNumber: null, issuedAt: null, errorMessage: CAU_KHONG_MA }] })
        Object.assign(v.them(vnptFkey('tx1'), { so: '9' }), { ma: '', status: 2, loi: ['E01', CAU_KHONG_MA] })
        const r = await xuat(k)
        ok('phiếu có bản ghi lỗi cũ không số, VNPT giữ tờ số 9 chưa xong ⇒ vẫn là lỗi, kèm số 9', !r.success && k.hd().map(gon).join() === 'ERROR -,ERROR 9' && k.phieu().vatStatus === 'none', k.hd().map(gon))
        v.phatHanhLai(vnptFkey('tx1'))
        const r2 = await xuat(k)
        ok('… phát hành lại xong, bấm lại ⇒ đúng MỘT bản ghi «đã gửi» mang số 9', r2.success && k.hd().filter(h => h.status === 'SENT').length === 1 && k.hd().map(gon).join() === 'ERROR -,SENT 9', k.hd().map(gon))
    }
    {
        // Hai bản ghi lỗi cùng giữ một số
        const v = vnptGia(), k = kho({ hoaDon: [{ transactionId: 'tx1', status: 'ERROR', invoiceNumber: '9', issuedAt: null, createdAt: truoc(9) }, { transactionId: 'tx1', status: 'ERROR', invoiceNumber: '9', issuedAt: null, createdAt: truoc(3) }] })
        v.them(vnptFkey('tx1'), { so: '9' })
        await xuat(k)
        const mot = k.hd().map(gon).join()
        for (const h of k.hd()) await goi(k.prisma, 'post', '/:id/sync-vnpt', { params: { id: h.id } })
        ok('hai bản ghi lỗi của cùng một tờ ⇒ chỉ một bản ghi thành «đã gửi», đồng bộ từng dòng cũng không ra hai', mot === 'ERROR 9,SENT 9' && k.hd().map(gon).join() === 'ERROR -,SENT 9' && /đã có bản ghi khác giữ/.test(k.hd()[0].errorMessage), { mot, sau: k.hd().map(gon) })
    }
    {
        // Tờ hỏng từ năm trước, cửa hàng đã đổi ký hiệu năm nay, phát hành lại nên mã cũng của năm nay
        const nam = namVN(new Date()), CU = doiNamKyHieu(KY_HIEU, nam - 1), F = vnptFkey('tx1'), ra: string[] = []
        for (const [trongSo, vnptNoi] of [[CU, ''], [CU, KY_HIEU], [null, '']] as const) {
            const v = vnptGia(), k = kho({ hoaDon: [{ transactionId: 'tx1', status: 'ERROR', invoiceNumber: '9', invoiceSymbol: trongSo, issuedAt: null }] })
            const hoi = async () => { await goi(k.prisma, 'post', '/:id/sync-vnpt', { params: { id: 'hd1' } }); return `${gon(k.hd()[0])} ${k.hd()[0].invoiceSymbol}` }
            v.them(F, { so: '9', ma: '', status: 2, loi: ['E01', CAU_KHONG_MA], kyHieu: vnptNoi })
            const treo = await hoi()
            v.phatHanhLai(F).ma = `M2-${nam % 100}-GIA01-00000000009`
            ra.push(`${treo} → ${await hoi()}`)
        }
        ok('ký hiệu của tờ năm trước: VNPT nói thì theo VNPT, không nói thì giữ cái trong sổ, sổ cũng trống mới lấy theo cấu hình',
            ra.join('; ') === [CU, KY_HIEU, KY_HIEU].map(x => `ERROR 9 ${x} → SENT 9 ${x}`).join('; '), ra)
    }
    {
        const v = vnptGia(), k = kho({ nhap: 0, cauHinh: { serialNo: doiNamKyHieu(KY_HIEU, namVN(new Date()) - 1) }, hoaDon: [{ transactionId: 'tx1', status: 'ERROR', invoiceNumber: '9', issuedAt: null }] })
        v.them(vnptFkey('tx1'), { so: '9' })
        const r = await xuat(k)
        ok('tờ đã nằm bên VNPT ⇒ hết tồn kho thuế hay ký hiệu năm cũ cũng không chặn việc ghi nhận nó', r.success && k.hd().map(gon).join() === 'SENT 9' && v.gui.length === 0, { r, hd: k.hd().map(gon) })
    }
    {
        const v = vnptGia(), k = kho({ hoaDon: [{ transactionId: 'tx1', status: 'ERROR', invoiceNumber: '9', issuedAt: null }] })
        const r = await xuat(k), sau = k.hd().map(gon).join()
        ok('VNPT không còn tờ đó ⇒ nói rõ, bỏ số khỏi bản ghi lỗi, chưa gửi gì trong lần bấm này', !r.success && /VNPT không còn tờ số 9/.test(r.error || '') && sau === 'ERROR -' && v.gui.length === 0, { r, sau })
        const r2 = await xuat(k)
        ok('… bấm lần nữa ⇒ xuất tờ mới', r2.success && v.gui.length === 1 && k.hd().map(gon).join() === 'ERROR -,SENT 101', k.hd().map(gon))
    }
    {
        vnptGia({ kichBan: () => 'khong-ma' })
        const k = kho(), r = await goi(k.prisma, 'post', '/issue/:transactionId', { params: { transactionId: 'tx1' } })
        ok('nút xuất trên web ⇒ success = false KÈM câu lỗi (trước đây thiếu câu, màn hình báo thành công)', r.than.success === false && /số 101 chưa phát hành xong/.test(r.than.error || '') && r.than.data?.status === 'ERROR', r.than)
        const nhap = await goi(k.prisma, 'post', '/from-sale/:saleId', { params: { saleId: 'tx1' } })
        ok('lập nháp cho phiếu đang có tờ chưa xong ⇒ 409, kẻo ra hai tờ', nhap.ma === 409 && /chưa phát hành xong/.test(nhap.than.error) && k.hd().length === 1, nhap)
    }
    {
        // Nhà cung cấp khác: bản ghi lỗi có số không phải chuyện của VNPT; đã đổi nhà cung cấp thì tài khoản mới cũng không hỏi được tờ cũ bên VNPT
        for (const [cu, moi] of [['MISA', 'MISA'], ['vnpt', 'MISA'], ['MISA', 'vnpt']]) {
            const v = vnptGia({ kichBan: () => 'tu-choi' }), k = kho({ cauHinh: { provider: moi, serialNo: doiNamKyHieu('1C26TAA', namVN(new Date())) }, hoaDon: [{ transactionId: 'tx1', provider: cu, status: 'ERROR', invoiceNumber: '9' }] })
            await xuat(k)
            ok(`tờ lỗi của ${cu}, cửa hàng đang dùng ${moi} ⇒ không đem tờ đó đi hỏi VNPT, xuất như một phiếu chưa có tờ`, gon(k.hd()[0]) === 'ERROR 9' && (moi === 'vnpt' ? v.gui.length === 1 : v.hoi.length + v.gui.length === 0), { hoi: v.hoi, gui: v.gui, hd: k.hd().map(gon) })
        }
    }
    {
        const bo = taoBoXetTonThue({ imp: { 'test-x': 4 }, out: { 'test-x': 2 }, back: {} }), dong: any[] = [{ sku: 'TEST-X', productName: 'Hàng thử', quantity: 2, baseQuantity: 2, lineTotal: 1 }]
        const p = (id: string, giuSo = false): any => ({ id, daCoSo: false, giuSo, itemsGoc: dong, itemsXuat: dong })
        const lan = [p('treo', true), p('a'), p('b')].map(x => { const r = bo.xet(x).ketQua; if (r === 'qua') bo.daXuat(x); return r })
        ok('chốt tồn lượt đêm: hàng của tờ chưa xong đã trừ sẵn, hỏi lại nó không trừ thêm, phiếu sau chỉ được phần còn lại', lan.join() === 'qua,qua,chan', lan)
        const het = taoBoXetTonThue({ imp: { 'test-x': 2 }, out: { 'test-x': 2 }, back: {} })
        ok('… tồn đã hết vẫn cho hỏi lại tờ chưa xong (chỉ hỏi, không lấy thêm hàng)', het.xet(p('treo', true)).ketQua === 'qua' && het.xet(p('a')).ketQua === 'chan')
    }
}

// ═══ D. LƯỢT ĐÊM ═══
async function phanD() {
    console.log('— D. CHÍNH lượt đêm 20:30 —')
    const HAN = { buocMs: 5000, phieuMs: 5000, guiTinMs: 3000, anHanMs: 10 }
    const chay = (k: ReturnType<typeof kho>, hongDemNay = new Set<string>()) => im(() => runQueueForStore(`thu_${Math.random().toString(36).slice(2, 8)}`, 'TEST', k.prisma, { nghiMs: 0, han: HAN, hongDemNay }))
    const tinTreo = (k: ReturnType<typeof kho>) => k.tin().filter(t => /chưa phát hành xong/.test(t.title))
    {
        const kb: Record<string, KichBan> = { [vnptFkey('tx2')]: 'khong-ma', [vnptFkey('tx3')]: 'hong-ky' }
        const v = vnptGia({ kichBan: f => kb[f] }), k = kho({ soPhieu: 5 })
        const r = await chay(k)
        ok('5 phiếu, một không được cấp mã, một hỏng ký ⇒ 3 tờ «đã gửi», 2 tờ lỗi giữ số', k.hd().map(gon).join() === 'SENT 101,ERROR 102,ERROR 103,SENT 104,SENT 105' && !(r.kq as any)?.chayLai, { hd: k.hd().map(gon), log: r.log })
        ok('MỘT tin nêu đủ hai số và việc phải làm ở cổng VNPT', tinTreo(k).length === 1 && /^⚠️ 2 hoá đơn VNPT chưa phát hành xong$/.test(tinTreo(k)[0].title) && /Số 102, 103:/.test(tinTreo(k)[0].message) && /phát hành lại đúng các tờ này/.test(tinTreo(k)[0].message), k.tin())
        ok('tin tổng kết đếm 3 thành công, 2 lỗi, hai tờ đó chỉ nhắc tên', k.tin().some(t => /3 thành công, 2 lỗi/.test(t.title) && /: hoá đơn số 102 chưa phát hành xong; .*: hoá đơn số 103 chưa phát hành xong$/.test(t.message)), k.tin())
        const lan2 = await chay(k)
        ok('máy khởi động lại, chạy bù trong đêm ⇒ không gửi thêm tờ nào, không báo trùng', v.gui.length === 5 && tinTreo(k).length === 1 && k.hd().length === 5, { gui: v.gui.length, tin: tinTreo(k).length, hd: k.hd().map(gon), log: lan2.log })
        v.phatHanhLai(vnptFkey('tx2'))
        const lan3 = await chay(k)
        ok('sáng hôm sau phát hành lại tờ 102 ở cổng ⇒ lượt kế tự ghi nhận, tin chỉ còn nêu 103', k.hd().map(gon).join() === 'SENT 101,SENT 102,ERROR 103,SENT 104,SENT 105' && k.phieu('tx2').vatInvoiceNumber === '102'
            && tinTreo(k).length === 2 && /^⚠️ 1 hoá đơn/.test(tinTreo(k)[1].title) && /Số 103:/.test(tinTreo(k)[1].message) && v.gui.length === 5, { hd: k.hd().map(gon), tin: tinTreo(k), log: lan3.log })
    }
    {
        // Chuyện thật: tối qua ghi nhầm «đã gửi», tối nay bản mới mới lên
        const v = vnptGia(), k = kho({ hoaDon: [
            { transactionId: 'tx1', invoiceNumber: '9', issuedAt: truoc(23) }, { transactionId: 'x2', invoiceNumber: '10', lookupCode: 'M2-26-GIA01-00000000010', issuedAt: truoc(23) },
            { transactionId: 'x3', invoiceNumber: '11', issuedAt: truoc(72) }, { transactionId: 'x4', invoiceNumber: '12', status: 'CANCELLED', issuedAt: truoc(20) }, { transactionId: 'x5', invoiceNumber: '13', issuedAt: truoc(20), lookupCode: 'M2-26-GIA01-00000000013' },
        ] })
        Object.assign(k.phieu(), { vatStatus: 'issued', vatInvoiceNumber: '9' })
        for (const [f, so, tot] of [['tx1', '9', false], ['x2', '10', true], ['x3', '11', false], ['x4', '12', false], ['x5', '13', true]] as const) { const t = v.them(vnptFkey(f), { so }); if (!tot) Object.assign(t, { ma: '', status: 2, loi: ['E01', CAU_KHONG_MA] }) }
        v.to.get(vnptFkey('x5'))!.status = 5
        const r = await chay(k), h = k.hd()
        ok('tờ tối qua ghi nhầm «đã gửi» ⇒ hạ xuống lỗi, giữ số 9, phiếu bán thôi mang số', gon(h[0]) === 'ERROR 9' && /số 9 chưa phát hành xong/.test(h[0].errorMessage) && k.phieu().vatStatus === 'none' && !k.phieu().vatInvoiceNumber, { h: h[0], log: r.log })
        ok('… giữ ngày phát hành cũ, để lúc phát hành lại xong tờ trở về đúng kỳ của nó', Math.abs(new Date(h[0].issuedAt).getTime() - truoc(23).getTime()) < 60_000, h[0].issuedAt)
        ok('… tờ tốt, tờ quá hai ngày, tờ đã huỷ trong sổ, tờ huỷ ở cổng ⇒ không đụng', h.slice(1).map(gon).join() === 'SENT 10,SENT 11,CANCELLED 12,SENT 13' && !v.hoi.includes(vnptFkey('x3')), { h: h.map(gon), hoi: v.hoi })
        ok('… chưa xuất gì thay cho nó: chỉ hỏi, không gửi', v.gui.length === 0 && tinTreo(k).length === 1 && /Số 9:/.test(tinTreo(k)[0].message), { gui: v.gui, tin: k.tin() })
        v.phatHanhLai(vnptFkey('tx1'))
        await chay(k)
        ok('… phát hành lại xong, lượt sau ⇒ trở về «đã gửi» số 9 đúng ngày cũ, không ra tờ mới', gon(k.hd()[0]) === 'SENT 9' && k.phieu().vatInvoiceNumber === '9' && v.gui.length === 0 && k.hd().length === 5
            && Math.abs(new Date(k.hd()[0].issuedAt).getTime() - truoc(23).getTime()) < 60_000, [k.hd().map(gon), k.hd()[0].issuedAt])
    }
    {
        const v = vnptGia(), k = kho({ soPhieu: 2, hoaDon: [{ transactionId: 'x2', invoiceNumber: '10', issuedAt: truoc(5) }] })
        const goc = v.gui.push.bind(v.gui)
        v.gui.push = (...x) => { const n = goc(...x); if (n === 2) v.che.hoi = 'dut'; return n }      // xuất tới tờ cuối thì VNPT thôi trả lời câu hỏi
        const r = await chay(k)
        ok('VNPT đứt đúng lúc xem lại ⇒ lượt vẫn xong, tờ trong sổ giữ nguyên, có dòng log', !(r.kq as any)?.chayLai && k.hd().map(gon).join() === 'SENT 10,SENT 101,SENT 102' && r.log.some(l => /chưa hỏi được [1-9]/.test(l)) && !tinTreo(k).length, { hd: k.hd().map(gon), log: r.log })
        const v2 = vnptGia(), k2 = kho({ soPhieu: 1, cauHinh: { provider: 'MISA' }, hoaDon: [{ transactionId: 'x2', invoiceNumber: '10', issuedAt: truoc(5) }] })
        await chay(k2)
        ok('cửa hàng đã đổi sang nhà cung cấp khác ⇒ lượt đêm không đem tờ cũ đi hỏi VNPT', v2.hoi.length === 0 && gon(k2.hd()[0]) === 'SENT 10', v2.hoi)
        const v3 = vnptGia(), k3 = kho({ soPhieu: 0, hoaDon: [{ transactionId: 'x2', provider: 'MISA', invoiceNumber: '10', issuedAt: truoc(5) }] })
        await chay(k3)
        ok('… và ngược lại, tờ của nhà cung cấp cũ trong sổ không bị đem hỏi VNPT rồi hạ oan', v3.hoi.length === 0 && gon(k3.hd()[0]) === 'SENT 10', v3.hoi)
    }
}

// ═══ E. ĐỒNG BỘ, SOÁT THEO KHOẢNG NGÀY, GHI BÙ, TỜ THAY THẾ ═══
async function phanE() {
    console.log('— E. Đồng bộ một tờ, soát theo khoảng ngày, «Ghi bù», tờ thay thế —')
    const nay = new Date().toISOString().slice(0, 10), soat = (k: ReturnType<typeof kho>, query: any = {}) => goi(k.prisma, 'get', '/soat-vnpt', { query: { from: nay, to: nay, ...query } })
    {
        const v = vnptGia(), k = kho({ hoaDon: [{ transactionId: 'tx1', invoiceNumber: '9' }] }), F = vnptFkey('tx1'), dongBo = () => goi(k.prisma, 'post', '/:id/sync-vnpt', { params: { id: 'hd1' } })
        Object.assign(v.them(F, { so: '9' }), { ma: '', status: 2 })
        const a = await dongBo()
        ok('đồng bộ tờ ghi nhầm «đã gửi» ⇒ hạ xuống lỗi, phản hồi nói vì sao', a.ma === 200 && a.than.data.status === 'ERROR' && /chưa phát hành xong/.test(a.than.data.chuaXong) && a.than.data.vnpt.daGuiCQT === false && gon(k.hd()[0]) === 'ERROR 9', a.than)
        v.phatHanhLai(F)
        const b = await dongBo()
        ok('… phát hành lại xong, đồng bộ ⇒ «đã gửi», có mã, hết câu lỗi', b.than.data.status === 'SENT' && b.than.data.chuaXong === null && !!b.than.data.lookupCode && !k.hd()[0].errorMessage, b.than)
        Object.assign(v.to.get(F)!, { status: 2 })
        const xem = await ghiTheoTo(k.prisma, { ...k.hd()[0] }, await new VnptProvider().findByFkey(CAU_HINH as any, F))
        ok('… nơi gọi không cho phép hạ thì chỉ báo, sổ giữ nguyên', xem.ketQua === 'chua-xong' && !xem.doi && gon(k.hd()[0]) === 'SENT 9', { ...xem, to: undefined })
        const cu = { ...k.hd()[0] }
        k.hd()[0].status = 'CANCELLED'      // có người bấm huỷ sau lúc đọc
        const cham = await ghiTheoTo(k.prisma, cu, await new VnptProvider().findByFkey(CAU_HINH as any, F), { haXuong: true })
        ok('… có người đổi dòng đó sau lúc đọc ⇒ không ghi đè, trả dòng mới nhất', !cham.doi && cham.banGhi.status === 'CANCELLED' && gon(k.hd()[0]) === 'CANCELLED 9', { ...cham, to: undefined })
        k.hd()[0].status = 'SENT'
        v.che.hoi = '500'
        const c = await dongBo()
        ok('… VNPT không trả lời ⇒ 502, sổ giữ nguyên', c.ma === 502 && gon(k.hd()[0]) === 'SENT 9', c)
        const lan = v.hoi.length
        k.hd()[0].provider = 'MISA'
        const d = await dongBo()
        ok('… tờ của nhà cung cấp khác ⇒ nói không hỏi được, không đem đi hỏi VNPT', d.ma === 400 && v.hoi.length === lan && gon(k.hd()[0]) === 'SENT 9', d)
    }
    {
        // 130 tờ trong ngày, hai tờ hỏng, một tờ huỷ ở cổng, một tờ VNPT không có; một tờ nhà cung cấp khác
        const v = vnptGia(), k = kho({ hoaDon: [...Array.from({ length: 130 }, (_, i) => ({ transactionId: `y${i}`, invoiceNumber: String(500 + i), lookupCode: 'cũ', createdAt: new Date(Date.now() - 3600_000 + i * 1000) })), { transactionId: 'm1', provider: 'MISA', invoiceNumber: '1' }] })
        for (let i = 0; i < 130; i++) if (i !== 126) v.them(vnptFkey(`y${i}`), { so: String(500 + i) })
        for (const i of [3, 125]) Object.assign(v.to.get(vnptFkey(`y${i}`))!, { status: 2 })
        v.to.get(vnptFkey('y7'))!.status = 5
        const cu = JSON.stringify(k.hd()), a = (await soat(k)).than.data, b = (await soat(k, { sau: a.tiep })).than.data
        ok('soát một ngày 130 tờ ⇒ đi từng đoạn 120, hết thì thôi', a.tong === 130 && a.daSoat === 120 && a.tiep === 120 && b.daSoat === 130 && b.tiep === null, [a, b].map(x => ({ ...x, danhSach: x.danhSach.length })))
        ok('… nêu đúng 4 tờ phải xem: hai tờ ghi nhận được, tờ huỷ ở cổng và tờ VNPT không có thì chỉ báo', [...a.danhSach, ...b.danhSach].map((x: any) => `${x.soHoaDon}:${x.ghiNhanDuoc}`).join() === '503:true,507:false,625:true,626:false'
            && /^Hoá đơn số 503 chưa phát hành xong: có mã của cơ quan thuế nhưng VNPT báo phát hành lỗi\.$/.test(a.danhSach[0].lyDo) && ![...a.danhSach, ...b.danhSach].some((x: any) => /Vào cổng VNPT/.test(x.lyDo)), [...a.danhSach, ...b.danhSach])
        ok('… chỉ xem, sổ không đổi', JSON.stringify(k.hd()) === cu)
        const ids = [...a.danhSach, ...b.danhSach].map((x: any) => x.id), ghi = (await goi(k.prisma, 'post', '/soat-vnpt', { body: { ids } })).than.data
        ok('ghi nhận các tờ đã chọn ⇒ đúng hai tờ hỏng hạ xuống lỗi, tờ khác giữ nguyên', ghi.cacSo.join() === '503,625' && k.hd().filter(h => h.status === 'ERROR').map(h => h.invoiceNumber).join() === '503,625' && k.hd().filter(h => h.status === 'SENT').length === 129, { ghi, loi: k.hd().filter(h => h.status !== 'SENT').map(gon) })
        v.che.hoi = 'dut'
        const c = await soat(k)
        ok('… VNPT không trả lời ⇒ 502, không báo «mọi tờ đều ổn»', c.ma === 502 && /Chưa hỏi được VNPT/.test(c.than.error), c.than)
        const d = await goi(k.prisma, 'get', '/soat-vnpt', { query: { from: '01/01/2027' } })
        ok('… thiếu khoảng ngày ⇒ 400', d.ma === 400, d)
    }
    {
        const v = vnptGia(), k = kho({ hoaDon: [{ transactionId: 'tx1', invoiceNumber: '9', branchId: 'b1' }, { transactionId: 'x2', invoiceNumber: '10', branchId: 'b2' }] })
        for (const [f, so] of [['tx1', '9'], ['x2', '10']]) Object.assign(v.them(vnptFkey(f), { so }), { status: 2 })
        const r = await goi(k.prisma, 'get', '/soat-vnpt', { query: { from: nay, to: nay }, user: { role: 'staff', branchId: 'b1' } })
        ok('nhân viên một chi nhánh ⇒ chỉ thấy tờ của chi nhánh mình', r.than.data.tong === 1 && r.than.data.danhSach.map((x: any) => x.soHoaDon).join() === '9', r.than.data)
    }
    {
        // Bảng hoá đơn hỏng ở trang Hoá Đơn VAT, với câu lỗi do chính máy chủ ghi
        const v = vnptGia({ kichBan: (_f, lan) => (lan === 2 ? 'hong-ky' : 'khong-ma') }), k = kho({ soPhieu: 3, hoaDon: [{ transactionId: 'x9', status: 'ERROR', invoiceNumber: null, errorMessage: 'Chứng thư số không hợp lệ' }] })
        for (const id of ['tx1', 'tx2', 'tx3']) await im(() => issueInvoiceForTransaction(k.prisma, id, {}))
        const d = (await goi(k.prisma, 'get', '/einvoice-errors', { query: { from: nay, to: nay } }, taxAuditRouter)).than.data
        ok('bảng hoá đơn hỏng ⇒ các tờ chưa phát hành xong về MỘT nhóm dù VNPT nêu lý do khác nhau, nêu đủ số; nhóm lỗi khác không có số', v.gui.length === 3 && d.tong.so === 4 && d.theoNguyenNhan.length === 2
            && /: chưa có mã của cơ quan thuế/.test(d.theoNguyenNhan[0].lyDo) && /: có mã của cơ quan thuế nhưng/.test(d.theoNguyenNhan[0].lyDo) && !/Vào cổng VNPT/.test(d.theoNguyenNhan[0].lyDo) && d.theoNguyenNhan[1].lyDo === 'Chứng thư số không hợp lệ'
            && d.theoNguyenNhan[0].cacSo.sort().join() === '101,102,103' && d.theoNguyenNhan[1].cacSo.length === 0, d.theoNguyenNhan)
    }
    {
        // Nút «Ghi bù» ở trang Hoá Đơn VAT: bản ghi lỗi «trùng Fkey» có từ trước
        const loi = 'Phát hành HĐ MTT lỗi (HTTP 200): Fkey abc đã được sử dụng', v = vnptGia(), ban = (id: string) => ({ transactionId: id, status: 'ERROR', invoiceNumber: null, issuedAt: null, errorMessage: loi })
        const k = kho({ soPhieu: 3, hoaDon: [ban('tx1'), ban('tx2'), ban('tx3')] })
        v.them(vnptFkey('tx1'), { so: '9' }); Object.assign(v.them(vnptFkey('tx2'), { so: '10' }), { status: 2, ma: '' })
        const buTru = (apply: string) => goi(k.prisma, 'post', '/einvoice-fkey-repair', { query: { from: nay, to: nay, apply } }, taxAuditRouter)
        const thu = (await buTru('')).than.data, sauThu = k.hd().map(gon).join(), that = (await buTru('1')).than.data
        ok('ghi bù: chạy thử không ghi gì, đếm riêng tờ chưa phát hành xong', sauThu === 'ERROR -,ERROR -,ERROR -' && thu.traRaHoaDon === 1 && thu.chuaPhatHanhXong === 1 && thu.khongTraRa === 1, { thu, sauThu })
        ok('ghi bù thật ⇒ chỉ tờ tốt thành «đã gửi»; tờ chưa xong vẫn là lỗi, có số và câu nói phải làm gì', k.hd().map(gon).join() === 'SENT 9,ERROR 10,ERROR -' && k.phieu('tx1').vatInvoiceNumber === '9' && k.phieu('tx2').vatStatus === 'none'
            && /số 10 chưa phát hành xong/.test(k.hd()[1].errorMessage) && /số 10 chưa phát hành xong/.test(that.chiTiet[1].ketQua), { that, hd: k.hd() })
        v.che.hoi = 'dut'
        ok('… không hỏi được ⇒ nói là chưa hỏi được, không nói «không có hoá đơn»', /chưa hỏi được nhà cung cấp/.test((await buTru('1')).than.data.chiTiet[0].ketQua))
    }
    {
        // Tờ thay thế nằm lại chưa xong: hoá đơn gốc còn nguyên hiệu lực tới khi tờ mới xong
        const goc = { transactionId: 'tx1', invoiceNumber: '9', lookupCode: 'M2-26-GIA01-00000000009' }, FR = vnptFkey('hd1R')
        const v = vnptGia({ kichBan: f => f === FR ? 'khong-ma' : undefined }), k = kho({ hoaDon: [goc] })
        v.them(vnptFkey('tx1'), { so: '9' })
        k.bang('eInvoiceItem').push({ id: 'd1', eInvoiceId: 'hd1', itemNumber: 1, itemName: 'Hàng thử', unitName: 'Cái', quantity: 2, unitPrice: 10_000, amount: 20_000, vatRate: 0, vatAmount: 0 })
        const thay = () => goi(k.prisma, 'post', '/:id/replace', { params: { id: 'hd1' }, body: { reason: 'Sai tên' } })
        const a = await thay()
        ok('thay thế mà VNPT không cấp được mã ⇒ 502, tờ mới vào sổ dạng lỗi kèm số, hoá đơn gốc còn hiệu lực', a.ma === 502 && /số 101 chưa phát hành xong/.test(a.than.error) && k.hd().map(gon).join() === 'SENT 9,REPLACEMENT ERROR 101' && !k.hd()[0].replacedByInvoiceId, { a, hd: k.hd().map(gon) })
        const b = await thay()
        ok('… bấm lại ⇒ hỏi lại tờ đó, không gửi tờ thứ hai', b.ma === 502 && v.gui.length === 1 && k.hd().length === 2, { b, gui: v.gui })
        v.phatHanhLai(FR)
        const c = await thay()
        ok('… phát hành lại xong rồi bấm ⇒ 409 nói đã xong; tờ mới «đã gửi», hoá đơn gốc thành «bị thay thế»', c.ma === 409 && /đã phát hành xong/.test(c.than.error) && k.hd().map(gon).join() === 'REPLACED 9,REPLACEMENT SENT 101' && k.hd()[0].replacedByInvoiceId === k.hd()[1].id && v.gui.length === 1, { c, hd: k.hd() })
        // Ngược lại: tờ thay thế đã ghi «đã gửi» hoá ra hỏng ký
        Object.assign(v.to.get(FR)!, { status: 2 })
        const d = await goi(k.prisma, 'post', '/:id/sync-vnpt', { params: { id: k.hd()[1].id } })
        ok('… tờ thay thế hoá ra chưa xong ⇒ hạ nó xuống lỗi và hoá đơn gốc trở lại còn hiệu lực (kẻo phiếu thành chưa có tờ nào)', d.than.data.status === 'ERROR' && k.hd().map(gon).join() === 'SENT 9,REPLACEMENT ERROR 101' && !k.hd()[0].replacedByInvoiceId, k.hd().map(gon))
    }
}

async function main() {
    const traHan = rutHanVnpt(), fetchGoc = globalThis.fetch
    try { await phanA(); await phanB(); await phanC(); await phanD(); await phanE() } finally { traHan(); globalThis.fetch = fetchGoc }
    console.log(`\n${hong ? '✗' : '✓'} ${dat} đạt, ${hong} hỏng`)
    process.exit(hong ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
