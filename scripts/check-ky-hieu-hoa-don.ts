/**
 * Bộ soát «SANG NĂM MỚI PHẢI ĐỔI KÝ HIỆU HOÁ ĐƠN» (29/12/2026).
 *   npx tsx scripts/check-ky-hieu-hoa-don.ts
 *
 * Hai chữ số trong ký hiệu hoá đơn (C26MNH) là NĂM LẬP (Thông tư 91/2026/TT-BTC, Phụ lục I). Kengi gửi đúng chữ ở ô «Ký hiệu (Serial)», nên quên đổi thì
 * hoá đơn lập từ 01/01/2027 vẫn mang ký hiệu 2026. Bộ này canh, với ĐỒNG HỒ GIẢ quanh giao thừa:
 *  A. Đọc năm, câu báo, câu nhắc, đối chiếu dải ký hiệu (lib/kyHieuHoaDon), chạy ở ba múi giờ máy.
 *  B. CHÍNH VnptProvider với VNPT giả: lệch năm thì không gọi gì; đúng năm thì ký hiệu, ngày lập và ký hiệu trả về để ghi sổ khớp nhau; phiếu từ năm trước
 *     thì hỏi trước khi gửi.
 *  C. Xuất từng phiếu và «Xuất ngay» ở hàng đợi: báo lỗi một lần, không ghi gì vào sổ.
 *  D. CHÍNH lượt đêm 20:30: dừng cả lượt, một tin, không phiếu nào bị đánh hỏng.
 *  E. Tờ điều chỉnh, tờ thay thế: sổ ghi ký hiệu ĐÃ GỬI, câu tham chiếu vẫn nói hoá đơn gốc.
 *  F. Màn Cấu hình: lời nhắc và dải ký hiệu nhà cung cấp trả về.
 *  G. Số đếm lại từ 1 mỗi năm: cùng số có phải cùng một tờ (lib/cungToHoaDon), và hoá đơn phí sàn cùng số của hai năm không đè bút toán của nhau.
 *     Phiếu nhập: check-import-dup-invoice; hộp thư: check-hop-thu-nhieu; truy vết, buổi thanh tra: check-audit-pack, check-audit-drill.
 *
 * Mã, tên, số đều bịa (kho mã công khai). Không DB, không mạng.
 */
import einvoiceRouter, { issueInvoiceForTransaction } from '../src/routes/einvoice'
import taxRouter from '../src/routes/tax'
import { gomCungTo, laCungTo, tachKyHieuVaSo } from '../src/lib/cungToHoaDon'
import { runQueueForStore } from '../src/cron/einvoiceQueue'
import { VnptProvider, vnptFkey, khoaDieuChinh } from '../src/services/einvoice/vnpt'
import { doiNamKyHieu, loiKyHieuSaiNam, namTrongKyHieu, nhacKyHieu, xetDaiKyHieu } from '../src/lib/kyHieuHoaDon'
import { khopWhere } from './gia-hang-tra'

let dat = 0, hong = 0
const ok = (ten: string, dk: boolean, thucTe?: unknown) => {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — thực tế: ${JSON.stringify(thucTe)?.slice(0, 700)}` : ''}`) }
}
const nhom = (ten: string) => console.log(`\n── ${ten}`)

const DateThat = globalThis.Date
/** Chạy `fn` với đồng hồ đứng ở `moc`. `troi(ms)` đẩy đồng hồ đi tiếp, để thử việc bắt đầu trước giao thừa mà xong sau giao thừa. */
async function luc<T>(moc: string, fn: (troi: (ms: number) => void) => Promise<T> | T): Promise<T> {
    let ms = DateThat.parse(moc)
    if (Number.isNaN(ms)) throw new Error(`mốc giờ hỏng: ${moc}`)
    globalThis.Date = new Proxy(DateThat, {
        construct: (D, thamSo, newTarget) => Reflect.construct(D, thamSo.length ? thamSo : [ms], newTarget),
        apply: () => new DateThat(ms).toString(),
        get: (D, k, nhan) => (k === 'now' ? () => ms : Reflect.get(D, k, nhan)),
    })
    try { return await fn(them => { ms += them }) } finally { globalThis.Date = DateThat }
}
async function batLog<T>(fn: () => Promise<T>): Promise<{ kq: T; log: string[] }> {
    const log: string[] = [], goc = [console.log, console.warn, console.error] as const
    console.log = console.warn = console.error = (...a: any[]) => { log.push(a.map(String).join(' ')) }
    try { return { kq: await fn(), log } } finally { [console.log, console.warn, console.error] = goc }
}

const CUOI_2026 = '2026-12-31T23:59:59.999+07:00', DAU_2027 = '2027-01-01T00:00:00.000+07:00'
const TOI_30_12 = '2026-12-30T20:30:00+07:00', TOI_01_01 = '2027-01-01T20:30:00+07:00', SANG_02_01 = '2027-01-02T09:00:00+07:00'

// ═══ VNPT GIẢ: nhớ tờ nào đã phát hành theo Fkey, và mọi lời gọi ═══
type To = { so: string; kyHieu?: string; maCqt?: string }
function vnptGia(o: { to?: Record<string, To>; dai?: any; khiGoi?: (duong: string) => void; hong?: (duong: string) => boolean; soTuTang?: number } = {}) {
    const to = new Map<string, To>(Object.entries(o.to || {})), goi: { duong: string; than: any }[] = []
    let so = o.soTuTang ?? 500
    ;(globalThis as any).fetch = async (url: any, init: any = {}) => {
        const duong = String(url).replace(/^https:\/\/[^/]+\/(admin-api|pos-api)\/api\/v1\/saas\//, '').replace(/\?.*/, '')
        const than = init.body ? JSON.parse(init.body) : {}
        const dap = (x: any) => new Response(JSON.stringify(x), { headers: { 'Content-Type': 'application/json' } })
        goi.push({ duong, than })
        o.khiGoi?.(duong)
        if (o.hong?.(duong)) throw new Error('đứt mạng (giả)')
        if (duong === 'auth') return dap({ err_code: '0', data: { access_token: 'gia', clientId: 'gia' } })
        if (duong === 'ca-config/findAll') return dap({ data: { datas: [{ actived: 1, flag_valid: 1, serial: 'GIA', serial_number: 'GIA', type: 'HSM' }] } })
        if (duong === 'symbol/gets') return dap(o.dai ?? { err_code: '0', data: { content: [] } })
        if (duong === 'portal/get-pos-by-fkey') {
            const t = to.get(String(than.fkey))
            return dap({ data: t ? { id: 1, status: 1, sHDon: t.so.padStart(8, '0'), mCCQT: t.maCqt ?? 'M2-GIA', kHHDon: t.kyHieu } : null })
        }
        const phatHanh = duong === 'posinvoice/create-and-publish' ? than.HDons?.[0] : duong === 'invoice-adjustment/save-and-publish' ? than.HDon : null
        if (!phatHanh) throw new Error(`VNPT giả chưa biết ${duong}`)
        if (to.has(phatHanh.Fkey)) return dap({ err_code: '1', message: `Fkey ${phatHanh.Fkey} đã được sử dụng` })
        to.set(phatHanh.Fkey, { so: String(++so), kyHieu: than.KHHDon })
        return dap({ err_code: '0', data: [{ SHDon: String(so), MCCQT: 'M2-GIA' }] })
    }
    const gui = () => goi.filter(g => /publish$/.test(g.duong))
    /** Số lần hỏi «đã có tờ chưa» TRƯỚC khi gửi. Gửi xong Kengi còn xem lại chính tờ đó, không tính vào đây. */
    const soLanHoiTruoc = () => goi.slice(0, goi.findIndex(g => /publish$/.test(g.duong)) >>> 0).filter(g => g.duong === 'portal/get-pos-by-fkey').length
    return { to, goi, gui, soLanHoiTruoc }
}
const cauHinh = (serialNo: string, them: any = {}): any => ({
    id: 'cfg', active: true, isActive: true, provider: 'VNPT', apiUrl: 'https://gia.example.test', apiKey: 'gia', apiSecret: 'gia', apiPassword: 'gia',
    companyName: 'Cửa hàng thử', taxCode: '', templateId: '2/001', invoicePattern: '2/001', serialNo, invoiceSerial: serialNo, extra: '{}', ...them,
})
const hoaDon = (transactionId: string, coTuLuc?: string): any => ({
    transactionId, coTuLuc, total: 11000, vatAmount: 0, vatRate: 0, buyerName: 'Khách thử', items: [{ name: 'Hàng thử', unit: 'Cái', quantity: 1, unitPrice: 11000, amount: 11000 }],
})
const namCua = (nLap: unknown): number => Number(String(nLap).split('/')[2])

// ═══ A. HÀM THUẦN ═══
function phanA(muiGio: string) {
    nhom(`A. Đọc năm, báo, nhắc (máy chạy giờ ${muiGio})`)
    for (const [k, nam] of [['C26MNH', 2026], ['1C26TAA', 2026], ['2C26TBB', 2026], ['1K26TYY', 2026], [' c27mnh ', 2027], ['C 27 MNH', 2027]] as const) ok(`«${k}» ⇒ ${nam}`, namTrongKyHieu(k) === nam, namTrongKyHieu(k))
    for (const k of ['', null, undefined, 'AA/26E', 'C26', '26MNH', 'C2026MNH', 'C26MNH/001', 'X26MNH', 'Quầy 26']) ok(`không đọc ra năm: ${JSON.stringify(k)} ⇒ null`, namTrongKyHieu(k) === null, namTrongKyHieu(k))
    ok('đổi năm giữ nguyên phần còn lại', doiNamKyHieu('C26MNH', 2027) === 'C27MNH' && doiNamKyHieu('1C26TAA', 2027) === '1C27TAA' && doiNamKyHieu('AA/26E', 2027) === 'AA/26E')

    const c = new Date(CUOI_2026), d = new Date(DAU_2027)
    ok('giây cuối 31/12/2026 giờ VN: C26 qua, C27 chặn', loiKyHieuSaiNam('C26MNH', c) === null && !!loiKyHieuSaiNam('C27MNH', c))
    ok('giây đầu 01/01/2027 giờ VN: C26 chặn, C27 qua', !!loiKyHieuSaiNam('C26MNH', d) && loiKyHieuSaiNam('C27MNH', d) === null)
    ok('ký hiệu không đọc ra năm ⇒ không chặn ngày nào', ['AA/26E', '', null].every(k => loiKyHieuSaiNam(k, c) === null && loiKyHieuSaiNam(k, d) === null))
    const cau = loiKyHieuSaiNam('C26MNH', d, 'vnpt')!, som = loiKyHieuSaiNam('C27MNH', c, 'vnpt')!
    ok('câu chặn nói đủ: ký hiệu nào, vì sao, đổi thành gì, ở màn nào, nhờ ai',
        ['C26MNH', '01/01/2027', 'C27MNH', 'Hoá đơn điện tử › Cấu hình', '«Ký hiệu (Serial)»', '«Lưu cấu hình»', 'nhờ VNPT mở'].every(x => cau.includes(x)), cau)
    ok('đổi sớm trong năm 2026 ⇒ bảo đổi về C26, sang 01/01 mới đổi', ['31/12/2026', '(dạng C26MNH)', 'Sang 01/01/2027 mới đổi thành C27MNH'].every(x => som.includes(x)), som)

    const nhac = (moc: string, k = 'C26MNH') => nhacKyHieu(k, new Date(moc), 'VNPT')
    ok('14/12: chưa nhắc', nhac('2026-12-14T23:59:59+07:00') === null)
    ok('từ 15/12 tới hết 31/12: nhắc chuẩn bị, chưa nói sai', ['2026-12-15T00:00:00+07:00', '2026-12-29T09:00:00+07:00', CUOI_2026].every(m => nhac(m)?.muc === 'sap-doi'))
    const sap = nhac('2026-12-29T09:00:00+07:00')!
    ok('câu nhắc nói: dạng ký hiệu mới, nhờ VNPT mở từ bây giờ, đổi trong ngày 01/01 trước 20:30, đừng đổi sớm',
        sap.tieuDe.includes('C27MNH') && ['Nhờ VNPT mở dải ký hiệu 2027', '01/01/2027', '20:30', 'Đừng đổi sớm'].every(x => sap.noiDung.includes(x)), sap)
    ok('từ 01/01/2027 còn C26: báo sai, tới tháng 6 vẫn báo', [DAU_2027, '2027-06-10T09:00:00+07:00'].every(m => nhac(m)?.muc === 'sai'))
    ok('đã đổi C27: hết nhắc', nhac(DAU_2027, 'C27MNH') === null && nhac('2027-12-14T09:00:00+07:00', 'C27MNH') === null)
    ok('đổi C27 ngay trong 2026: báo sai và bảo đổi về', nhac('2026-12-29T09:00:00+07:00', 'C27MNH')?.muc === 'sai' && /về ký hiệu năm 2026 \(dạng C26MNH\)/.test(nhac('2026-12-29T09:00:00+07:00', 'C27MNH')!.noiDung))
    ok('ký hiệu trống hoặc không đọc ra năm: không nhắc', nhac('2026-12-29T09:00:00+07:00', '') === null && nhac('2026-12-29T09:00:00+07:00', 'AA/26E') === null)

    const dai = (kyHieu: string, dangDung: boolean | null = true) => ({ mauSo: '2', kyHieu, dangDung }), t12 = new Date('2026-12-29T09:00:00+07:00')
    const xet = (ds: any, k = 'C26MNH', l = t12, chuaHet = false) => xetDaiKyHieu(ds, k, l, 'VNPT', chuaHet).map(x => `${x.dat ? '✓' : '✗'} ${x.chu}`).join(' | ')
    ok('cuối tháng 12, VNPT mới có dải 2026 ⇒ nói rõ chưa có 2027', /✓ Đã có dải năm 2026: C26MNH\..*✗ Chưa có dải năm 2027\. Nhờ VNPT mở trước 01\/01\/2027/.test(xet([dai('C26MNH')])), xet([dai('C26MNH')]))
    ok('đã mở dải 2027 ⇒ hai dòng đều đạt', xet([dai('C26MNH'), dai('C27MNH')]) === '✓ Đã có dải năm 2026: C26MNH. | ✓ Đã có dải năm 2027: C27MNH.', xet([dai('C26MNH'), dai('C27MNH')]))
    ok('dải 2027 đã khoá ⇒ không tính là có', /✗ Chưa có dải năm 2027/.test(xet([dai('C26MNH'), dai('C27MNH', false)])))
    ok('tháng 6 không hỏi dải năm sau', !xet([dai('C26MNH')], 'C26MNH', new Date('2026-06-10T09:00:00+07:00')).includes('2027'))
    ok('ký hiệu đang cấu hình không có trong các dải ⇒ nói ra', /✗ Ký hiệu đang cấu hình \(C26SAI\) không nằm trong/.test(xet([dai('C26MNH')], 'C26SAI')))
    ok('ký hiệu cấu hình kèm mẫu số (2C26MNH) vẫn khớp dải 2/C26MNH', !xet([dai('C26MNH')], '2C26MNH').includes('không nằm trong'))
    ok('danh sách chưa hết ⇒ chỉ nói chưa thấy, không nói chưa có', /✗ Chưa thấy dải năm 2027 trong 1 dải đầu tiên/.test(xet([dai('C26MNH')], 'C26MNH', t12, true)))
    ok('không đọc được danh sách ⇒ nói không đọc được, không nói chưa mở', /^✗ Kengi không đọc được danh sách dải ký hiệu VNPT/.test(xet(null)) && !xet(null).includes('Chưa có dải'))
}

// ═══ B. NHÀ CUNG CẤP VNPT ═══
async function phanB() {
    nhom('B. CHÍNH VnptProvider, VNPT giả')
    const p = new VnptProvider()
    for (const [ten, goi] of [
        ['phát hành', (c: any) => p.issueInvoice(c, hoaDon('tx-1'))],
        ['điều chỉnh', (c: any) => p.adjustInvoice(c, 'goc', hoaDon('dc-1'))],
        ['thay thế', (c: any) => p.replaceInvoice(c, 'goc', hoaDon('tt-1'))],
    ] as const) {
        const g = vnptGia(), r: any = await luc(DAU_2027, () => goi(cauHinh('C26MNH')))
        ok(`${ten} ngày 01/01/2027 bằng C26 ⇒ không gọi VNPT lần nào, báo phải đổi sang C27`, !r.success && r.kyHieuSaiNam === true && g.goi.length === 0 && /C27MNH/.test(r.errorMessage), { r, goi: g.goi })
        const g2 = vnptGia(), r2: any = await luc(CUOI_2026, () => goi(cauHinh('C27MNH')))
        ok(`${ten} trong năm 2026 bằng C27 (đổi sớm) ⇒ cũng không gọi`, !r2.success && r2.kyHieuSaiNam === true && g2.goi.length === 0, r2)
        for (const [moc, kyHieu, nam] of [[CUOI_2026, 'C26MNH', 2026], [DAU_2027, 'C27MNH', 2027]] as const) {
            const g3 = vnptGia(), r3: any = await luc(moc, () => goi(cauHinh(kyHieu))), b = g3.gui()[0]?.than, hd = b?.HDons?.[0] ?? b?.HDon
            ok(`${ten} bằng ${kyHieu} lúc ${moc.slice(0, 19)} ⇒ gửi đúng ký hiệu, ngày lập năm ${nam}, trả ký hiệu để ghi sổ`,
                r3.success && b?.KHHDon === kyHieu && namCua(hd?.NLap) === nam && r3.invoiceSymbol === kyHieu, { r3, kh: b?.KHHDon, nLap: hd?.NLap })
        }
        const g4 = vnptGia(), r4: any = await luc(DAU_2027, () => goi(cauHinh('AA/26E')))
        ok(`${ten} bằng ký hiệu không đọc ra năm ⇒ gửi như cũ`, r4.success && g4.gui()[0]?.than.KHHDon === 'AA/26E', r4)
        // Đăng nhập xong thì đã sang năm mới: ngày lập phải theo lúc đã soát ký hiệu, không được thành C26 + 01/01/2027
        const g5: any = await luc(CUOI_2026, async troi => { const v = vnptGia({ khiGoi: d => { if (d === 'auth') troi(5000) } }); return { r: await goi(cauHinh('C26MNH')), than: v.gui()[0]?.than } })
        const hd5 = g5.than?.HDons?.[0] ?? g5.than?.HDon
        ok(`${ten} bắt đầu trước giao thừa, gửi đi sau giao thừa ⇒ ký hiệu và ngày lập vẫn cùng một năm`, g5.r.success && g5.than?.KHHDon === 'C26MNH' && namCua(hd5?.NLap) === 2026, { kh: g5.than?.KHHDon, nLap: hd5?.NLap })
    }

    // Phiếu có từ năm trước: tờ gửi năm trước mất phản hồi, sang năm gửi lại bằng ký hiệu mới
    const k = vnptFkey('tx-cu')
    {
        const g = vnptGia({ to: { [k]: { so: '77', kyHieu: 'C26MNH' } } }), r = await luc(DAU_2027, () => p.issueInvoice(cauHinh('C27MNH'), hoaDon('tx-cu', '2026-12-30T10:00:00Z')))
        ok('phiếu 2026 đã có tờ thật ⇒ nhận đúng số và ký hiệu C26 của tờ đó, không phát hành thêm', r.success && r.invoiceNumber === '77' && r.invoiceSymbol === 'C26MNH' && g.gui().length === 0, { r, gui: g.gui() })
        vnptGia({ to: { [k]: { so: '78', maCqt: 'M2-26-GIA01-00100000078' } } })
        const r2 = await luc(DAU_2027, () => p.issueInvoice(cauHinh('C27MNH'), hoaDon('tx-cu', '2026-12-30T10:00:00Z')))
        ok('VNPT không trả ký hiệu ⇒ lấy năm trong mã cơ quan thuế (M2-26-…), không ghi nhầm C27', r2.invoiceSymbol === 'C26MNH' && r2.invoiceNumber === '78', r2)
    }
    {
        const g = vnptGia(), r = await luc(DAU_2027, () => p.issueInvoice(cauHinh('C27MNH'), hoaDon('tx-cu', '2026-12-30T10:00:00Z')))
        ok('phiếu 2026 chưa có tờ nào ⇒ hỏi một lần rồi phát hành', r.success && r.invoiceSymbol === 'C27MNH' && g.soLanHoiTruoc() === 1 && g.gui().length === 1, g.goi.map(x => x.duong))
        const g2 = vnptGia({ hong: d => d === 'portal/get-pos-by-fkey' }), r2 = await luc(DAU_2027, () => p.issueInvoice(cauHinh('C27MNH'), hoaDon('tx-cu', '2026-12-30T10:00:00Z')))
        ok('hỏi không được ⇒ chưa phát hành, báo lỗi để tối sau thử lại', !r2.success && !r2.kyHieuSaiNam && g2.gui().length === 0, r2)
        const g3 = vnptGia(); await luc(SANG_02_01, () => p.issueInvoice(cauHinh('C27MNH'), hoaDon('tx-moi', '2027-01-01T01:00:00Z')))
        ok('phiếu tạo trong năm nay ⇒ không tốn lượt hỏi', g3.soLanHoiTruoc() === 0 && g3.gui().length === 1, g3.goi.map(x => x.duong))
        const g4 = vnptGia(); await luc(SANG_02_01, () => p.issueInvoice(cauHinh('C27MNH'), hoaDon('tx-moi', '2026-12-31T18:00:00Z')))
        ok('phiếu tạo 01:00 ngày 01/01 giờ VN (còn 31/12 theo giờ quốc tế) ⇒ là phiếu năm nay', g4.soLanHoiTruoc() === 0 && g4.gui().length === 1, g4.goi.map(x => x.duong))
    }
    {
        const kd = vnptFkey('dc-cu'), kt = vnptFkey('tt-cu')
        const g = vnptGia({ to: { [kd]: { so: '81', kyHieu: 'C26MNH' }, [kt]: { so: '82', kyHieu: 'C26MNH' } } })
        const dc: any = await luc(DAU_2027, () => p.adjustInvoice(cauHinh('C27MNH'), 'goc', hoaDon('dc-cu', '2026-12-20T03:00:00Z')))
        const tt: any = await luc(DAU_2027, () => p.replaceInvoice(cauHinh('C27MNH'), 'goc', hoaDon('tt-cu', '2026-12-20T03:00:00Z')))
        ok('tờ điều chỉnh đã phát hành cuối 2026 ⇒ nhận lại tờ đó, không gửi tờ thứ hai', dc.success && dc.invoiceNumber === '81' && dc.invoiceSymbol === 'C26MNH' && g.gui().length === 0, dc)
        ok('tờ thay thế đã phát hành cuối 2026 ⇒ không gửi, báo số tờ đã có để xem lại', !tt.success && /số 82 \(C26MNH\)/.test(tt.errorMessage) && g.gui().length === 0, tt)
    }
    {
        // Trùng Fkey trong cùng năm (đường cũ): vẫn cứu được số, nay kèm ký hiệu của tờ đã có
        vnptGia({ to: { [vnptFkey('tx-trung')]: { so: '90', kyHieu: 'C26MNH' } } })
        const r = await luc(TOI_30_12, () => p.issueInvoice(cauHinh('C26MNH'), hoaDon('tx-trung', '2026-12-29T03:00:00Z')))
        ok('VNPT báo trùng Fkey ⇒ ghi nhận số và ký hiệu của tờ đã có', r.success && r.invoiceNumber === '90' && r.invoiceSymbol === 'C26MNH', r)
        const g = vnptGia({ hong: d => d === 'posinvoice/create-and-publish' })
        g.to.set(vnptFkey('tx-dut'), { so: '91', kyHieu: 'C26MNH' })
        const r2 = await luc(TOI_30_12, () => batLog(() => p.issueInvoice(cauHinh('C26MNH'), hoaDon('tx-dut', '2026-12-29T03:00:00Z')))).then(x => x.kq)
        ok('phát hành đứt mạng giữa chừng mà VNPT đã có tờ ⇒ nhận số kèm ký hiệu', r2.success && r2.invoiceNumber === '91' && r2.invoiceSymbol === 'C26MNH', r2)
    }
}

// ═══ SỔ GIẢ: vài phiếu bán đủ tồn kho thuế, ghi lại mọi lần ghi ═══
function csdl(o: { serialNo: string; soPhieu?: number; provider?: string; khiDocPhieu?: () => void }) {
    const phieu = Array.from({ length: o.soPhieu ?? 1 }, (_, i) => ({ id: `tx-${i + 1}`, receiptNumber: `TEST-${i + 1}` }))
    const hoaDonSo: any[] = [], tin: any[] = [], ghi: string[] = [], doc: string[] = []
    const cfg = cauHinh(o.serialNo, { provider: o.provider ?? 'VNPT', extra: JSON.stringify({ autoIssueOnDelivery: true, autoIssueSince: '2026-12-01T00:00:00Z' }) })
    const dong = (p: any) => ({
        id: `${p.id}-d`, transactionId: p.id, productId: 'p-x', productName: 'Hàng thử', sku: 'TEST-X', quantity: 1, baseQuantity: 1, lineTotal: 10000, unitPrice: 10000, discount: 0,
        product: { id: 'p-x', sku: 'TEST-X', name: 'Hàng thử', bundleId: null, baseUnit: 'Cái', invoiceUnit: null, unitConversions: [] },
    })
    const daXuat = (id: string) => hoaDonSo.some(h => h.transactionId === id && h.status === 'SENT')
    const day = (p: any) => ({
        ...p, status: 'completed', vatBuyerInfo: null, total: 10000, subtotal: 10000, tax: 0, customerName: 'Khách thử', branchId: null, customer: null,
        createdAt: new DateThat('2026-12-28T03:00:00Z'), items: [dong(p)],
    })
    const bang: Record<string, any> = {
        eInvoiceConfig: { findFirst: async () => cfg, updateMany: async () => ({}), update: async (a: any) => { ghi.push('eInvoiceConfig.update'); return Object.assign(cfg, a.data) } },
        eInvoice: {
            findFirst: async (a: any) => hoaDonSo.find(h => khopWhere(h, a.where)) || null,
            findMany: async (a: any) => hoaDonSo.filter(h => khopWhere(h, a.where)),
            findUnique: async (a: any) => hoaDonSo.find(h => h.id === a.where.id) || null,
            create: async (a: any) => { ghi.push(`eInvoice.create ${a.data.status}`); const h = { id: `hd-${hoaDonSo.length + 1}`, createdAt: new Date(), updatedAt: new Date(), invoiceType: 'SALE', ...a.data, items: a.data.items?.create || [] }; hoaDonSo.push(h); return h },
            update: async (a: any) => { ghi.push('eInvoice.update'); return Object.assign(hoaDonSo.find(h => h.id === a.where.id), a.data) },
        },
        eInvoiceItem: { findMany: async (a: any) => hoaDonSo.find(h => h.id === a.where.eInvoiceId)?.items || [] },
        transaction: {
            findUnique: async (a: any) => { const p = phieu.find(x => x.id === a.where.id); if (a.include) { doc.push(a.where.id); o.khiDocPhieu?.() } return p ? day(p) : null },
            findMany: async (a: any) => (a.where.vatBuyerInfo ? [] : phieu.filter(p => a.where.id.in.includes(p.id))),
            update: async () => { ghi.push('transaction.update'); return {} },
        },
        transactionItem: { findMany: async () => phieu.map(dong) },
        onlineOrder: { findUnique: async () => null },
        returnOrder: { findMany: async (a: any) => (a.where.code?.in.includes('RT-1') ? [{ code: 'RT-1' }] : []) },
        storeSettings: { findFirst: async () => null },
        bundle: { findUnique: async () => null },
        product: { findUnique: async () => null, findFirst: async () => null },
        notification: {
            findFirst: async (a: any) => tin.find(t => t.type === a.where.type && t.title === a.where.title && t.createdAt >= a.where.createdAt.gte) || null,
            create: async (a: any) => { ghi.push('notification.create'); const t = { id: `tb-${tin.length + 1}`, createdAt: new Date(), ...a.data }; tin.push(t); return t },
        },
        $executeRawUnsafe: async () => 0,
        $queryRawUnsafe: async (sql: string) => {
            if (sql.includes('AS "hasBuyerInfo"')) {
                const n = Number((sql.match(/LIMIT (\d+)/) || [])[1] ?? 1e9), tu = Number((sql.match(/OFFSET (\d+)/) || [])[1] ?? 0)
                return phieu.filter(p => !daXuat(p.id)).slice(tu, tu + n).map(p => ({ ...p, total: 10000, deliveredAt: new DateThat('2026-12-29T03:00:00Z'), hasReturn: false, hasBuyerInfo: false, platform: 'test' }))
            }
            if (sql.includes('to_regclass')) return [{ co: false }]
            if (sql.includes('"ImportReceiptItem"')) return [{ k: 'test-x', q: 10_000 }]
            if (/"invoiceType" (<>|=) 'ADJUSTMENT'|"DeviceToken"|LIKE 'ONLINE-/.test(sql)) return []
            throw new Error(`SQL lạ (bộ soát chưa biết): ${sql.replace(/\s+/g, ' ').slice(0, 90)}`)
        },
    }
    return { sp: bang as any, hoaDonSo, tin, ghi, doc, cfg }
}
/** Gọi thẳng hàm xử lý của một đường (bỏ lớp đăng nhập, phân quyền). */
async function goiDuong(sp: any, method: 'get' | 'post' | 'put' | 'delete', duong: string, req: any = {}, router: any = einvoiceRouter): Promise<{ ma: number; than: any }> {
    const res: any = { ma: 200, status(m: number) { this.ma = m; return this }, json(b: any) { this.than = b; return this }, send(b: any) { this.than = b; return this }, set() { return this } }
    await router.stack.find((l: any) => l.route?.path === duong && l.route.methods[method])!.route!.stack.at(-1)!
        .handle({ params: {}, query: {}, body: {}, user: { role: 'admin' }, storePrisma: sp, ...req } as any, res, () => { })
    return res
}

// ═══ C. XUẤT TỪNG PHIẾU, HÀNG ĐỢI ═══
async function phanC() {
    nhom('C. Xuất từng phiếu và «Xuất ngay» ở hàng đợi')
    for (const provider of ['VNPT', 'MISA']) {
        const g = vnptGia(), c = csdl({ serialNo: provider === 'MISA' ? '1C26TAA' : 'C26MNH', provider })
        const r = await luc(TOI_01_01, () => issueInvoiceForTransaction(c.sp, 'tx-1', {}))
        ok(`${provider}: ký hiệu 2026 ngày 01/01/2027 ⇒ dừng trước khi đọc phiếu, không gọi nhà cung cấp, không ghi gì vào sổ`,
            !r.success && r.kyHieuSaiNam === true && !r.record && !r.goiNcc && g.goi.length === 0 && c.ghi.length === 0 && c.doc.length === 0, { r, ghi: c.ghi })
        ok(`${provider}: câu báo nói đúng nhà cung cấp phải nhờ`, String(r.error).includes(`nhờ ${provider} mở`), r.error)
    }
    {
        const g = vnptGia(), c = csdl({ serialNo: 'C27MNH' }), r = await luc(TOI_01_01, () => issueInvoiceForTransaction(c.sp, 'tx-1', {}, undefined, { thongBaoLe: false }))
        ok('đã đổi C27 ⇒ xuất được, sổ ghi C27MNH', r.success && c.hoaDonSo[0]?.status === 'SENT' && c.hoaDonSo[0].invoiceSymbol === 'C27MNH' && g.gui()[0]?.than.KHHDon === 'C27MNH', c.hoaDonSo)
        const g2 = vnptGia({ to: { [vnptFkey('tx-1')]: { so: '70', kyHieu: 'C26MNH' } } }), c2 = csdl({ serialNo: 'C27MNH' })
        await luc(TOI_01_01, () => issueInvoiceForTransaction(c2.sp, 'tx-1', {}, undefined, { thongBaoLe: false }))
        ok('phiếu 28/12 đã có tờ C26 mà sổ chưa ghi ⇒ ghi đúng tờ C26 số 70, không ra tờ thứ hai', c2.hoaDonSo.length === 1 && c2.hoaDonSo[0].invoiceSymbol === 'C26MNH' && c2.hoaDonSo[0].invoiceNumber === '70' && g2.gui().length === 0, c2.hoaDonSo)
    }
    {
        const kq = await luc(CUOI_2026, async troi => { const g = vnptGia(), c = csdl({ serialNo: 'C26MNH', khiDocPhieu: () => troi(5000) }); return { g, c, r: await issueInvoiceForTransaction(c.sp, 'tx-1', {}) } })
        ok('sang năm mới đúng lúc đang đọc phiếu ⇒ nhà cung cấp chặn ở bước cuối, sổ không có bản ghi lỗi', !kq.r.success && kq.r.kyHieuSaiNam === true && !kq.r.record && kq.g.goi.length === 0 && kq.c.ghi.length === 0, { r: kq.r, ghi: kq.c.ghi })
    }
    {
        const c = csdl({ serialNo: 'C26MNH' }); c.hoaDonSo.push({ id: 'hd-cu', transactionId: 'tx-1', status: 'SENT', invoiceNumber: '12' })
        const r = await luc(TOI_01_01, () => issueInvoiceForTransaction(c.sp, 'tx-1', {}))
        ok('phiếu đã có hoá đơn ⇒ vẫn trả lời «đã xuất số 12» như cũ', r.success && r.skipped === true && r.invoiceNumber === '12', r)
    }
    {
        const c = csdl({ serialNo: 'C26MNH' }); vnptGia()
        const r = await luc(TOI_01_01, () => goiDuong(c.sp, 'post', '/issue/:transactionId', { params: { transactionId: 'tx-1' } }))
        ok('nút xuất từng phiếu ⇒ 400 kèm câu báo', r.ma === 400 && r.than.success === false && /C27MNH/.test(r.than.error), r)
    }
    {
        const g = vnptGia(), c = csdl({ serialNo: 'C26MNH', soPhieu: 5 }), chon = { body: { transactionIds: ['tx-1', 'tx-2', 'tx-3', 'tx-4', 'tx-5'] } }
        const r = await luc(TOI_01_01, () => goiDuong(c.sp, 'post', '/queue/run', chon))
        ok('chọn 5 phiếu bấm xuất ⇒ một câu báo (400), không đếm 5 phiếu lỗi, không ghi gì', r.ma === 400 && r.than.kyHieuSaiNam === true && /C27MNH/.test(r.than.error) && c.ghi.length === 0 && g.goi.length === 0, { r, ghi: c.ghi })
        const r2 = await luc(TOI_01_01, () => goiDuong(c.sp, 'post', '/queue/run', { body: { limit: 100 } }))
        ok('xuất cả hàng đợi (không chọn phiếu) ⇒ cũng vậy', r2.ma === 400 && r2.than.kyHieuSaiNam === true && c.ghi.length === 0, r2)
    }
    {
        // Bấm xuất lúc sắp giao thừa: hai phiếu đầu xong trong năm cũ, phiếu thứ ba gặp năm mới
        const kq = await luc('2026-12-31T23:59:50+07:00', async troi => {
            let lan = 0
            vnptGia({ khiGoi: d => { if (d === 'posinvoice/create-and-publish' && ++lan === 2) troi(15_000) } })
            const c = csdl({ serialNo: 'C26MNH', soPhieu: 5 })
            return { c, r: await goiDuong(c.sp, 'post', '/queue/run', { body: { transactionIds: ['tx-1', 'tx-2', 'tx-3', 'tx-4', 'tx-5'] } }) }
        })
        ok('đang xuất thì qua giao thừa ⇒ giữ 2 tờ đã xuất, dừng, nói lý do ở câu đầu, 0 phiếu lỗi',
            kq.r.ma === 200 && kq.r.than.data.issued === 2 && kq.r.than.data.failed === 0 && kq.r.than.data.kyHieuSaiNam === true && /Dừng giữa chừng.*C27MNH/.test(kq.r.than.data.errors[0]) && kq.c.hoaDonSo.length === 2, kq.r.than)
    }
}

// ═══ D. LƯỢT ĐÊM 20:30 ═══
async function phanD() {
    nhom('D. CHÍNH lượt đêm 20:30 (runQueueForStore)')
    const HAN = { buocMs: 2000, phieuMs: 2000, guiTinMs: 2000, anHanMs: 10 }
    const chay = async (moc: string, c: ReturnType<typeof csdl>, o: any = {}) => {
        const { kq, log } = await luc(moc, troi => { o.troi?.(troi); return batLog(() => runQueueForStore(`test_ky_hieu_${Math.random().toString(36).slice(2, 8)}`, 'TEST', c.sp, { nghiMs: 0, han: HAN, hongDemNay: o.hongDemNay })) })
        return { kq, log }
    }
    {
        const g = vnptGia(), c = csdl({ serialNo: 'C26MNH', soPhieu: 8 }), hongDemNay = new Set<string>()
        const r = await chay(TOI_01_01, c, { hongDemNay })
        ok('quên đổi ký hiệu ⇒ dừng ở phiếu đầu, không gọi nhà cung cấp, không bản ghi lỗi nào', g.goi.length === 0 && c.hoaDonSo.length === 0 && c.ghi.join() === 'notification.create', { ghi: c.ghi, goi: g.goi })
        ok('… không phiếu nào bị đánh hỏng, không xin chạy lại trong đêm', hongDemNay.size === 0 && !r.kq.chayLai && /ký hiệu/.test(r.kq.ghiChu || ''), r.kq)
        ok('… MỘT tin: tựa nói ngay chuyện gì, thân nói còn bao nhiêu phiếu và đổi ở đâu', c.tin.length === 1 && /ký hiệu sai năm/.test(c.tin[0].title) && /còn 8 phiếu/.test(c.tin[0].message) && /C27MNH/.test(c.tin[0].message) && /Cấu hình/.test(c.tin[0].message), c.tin)
        ok('… thân tin không bị cắt cụt ở 500 ký tự', c.tin[0].message.length < 500 && /tự xuất\.$/.test(c.tin[0].message), { dai: c.tin[0].message.length, cuoi: c.tin[0].message.slice(-60) })
        ok('… log có một dòng nói dừng cả lượt', r.log.filter(l => /DỪNG CẢ LƯỢT, xuất 0, lỗi 0, còn 8 phiếu/.test(l)).length === 1, r.log)
        // Máy khởi động lại trong đêm ⇒ lượt chạy bù
        await chay('2027-01-02T03:00:00+07:00', c)
        ok('máy khởi động lại, chạy bù 3 giờ sáng ⇒ không thêm tin thứ hai', c.tin.length === 1, c.tin.map(t => t.createdAt))
        await chay('2027-01-02T20:30:00+07:00', c)
        ok('tối hôm sau vẫn chưa đổi ⇒ báo lại', c.tin.length === 2, c.tin.map(t => t.createdAt))
        c.cfg.serialNo = 'C27MNH'
        const g4 = vnptGia(); await chay('2027-01-03T20:30:00+07:00', c)
        ok('đổi xong ⇒ lượt sau xuất đủ 8 phiếu bằng C27, có tin tổng kết như cũ', g4.gui().length === 8 && c.hoaDonSo.every(h => h.status === 'SENT' && h.invoiceSymbol === 'C27MNH') && /8 thành công/.test(c.tin.at(-1).title), { gui: g4.gui().length, tin: c.tin.at(-1) })
    }
    {
        const g = vnptGia(), c = csdl({ serialNo: 'C26MNH', soPhieu: 1 }); await chay(TOI_01_01, c)
        ok('hàng đợi chỉ có một phiếu ⇒ vẫn báo (phiếu bị giữ là phiếu cuối cùng)', c.tin.length === 1 && /còn 1 phiếu/.test(c.tin[0].message) && g.goi.length === 0 && c.hoaDonSo.length === 0, c.tin)
        const c0 = csdl({ serialNo: 'C26MNH', soPhieu: 0 }); await chay(TOI_01_01, c0)
        ok('hàng đợi trống ⇒ không báo', c0.tin.length === 0, c0.tin)
    }
    {
        const g = vnptGia(), c = csdl({ serialNo: 'C26MNH', soPhieu: 3 }); await chay('2026-12-31T20:30:00+07:00', c)
        ok('tối 31/12/2026 còn C26 ⇒ xuất đủ như mọi đêm', g.gui().length === 3 && c.hoaDonSo.length === 3 && c.tin.length === 1 && /3 thành công/.test(c.tin[0].title), c.tin)
        const g2 = vnptGia(), c2 = csdl({ serialNo: 'C27MNH', soPhieu: 3 }); await chay('2026-12-31T20:30:00+07:00', c2)
        ok('đổi C27 sớm ⇒ lượt tối 31/12 dừng, bảo đổi về C26', g2.goi.length === 0 && c2.hoaDonSo.length === 0 && /C26MNH/.test(c2.tin[0]?.message), c2.tin)
        const g3 = vnptGia(), c3 = csdl({ serialNo: 'AA/26E', soPhieu: 3 }); await chay(TOI_01_01, c3)
        ok('ký hiệu không đọc ra năm ⇒ lượt đêm xuất như cũ', g3.gui().length === 3 && c3.hoaDonSo.length === 3, c3.tin)
    }
    {
        // Lượt kéo dài qua giao thừa
        const c = csdl({ serialNo: 'C26MNH', soPhieu: 6 }); let lan = 0, day = (_: number) => { }
        const g = vnptGia({ khiGoi: d => { if (d === 'posinvoice/create-and-publish' && ++lan === 2) day(4 * 3600_000) } })
        const r = await chay('2026-12-31T20:30:00+07:00', c, { troi: (t: any) => { day = t } })
        ok('lượt 31/12 kéo dài qua giao thừa ⇒ giữ các tờ đã xuất, dừng, tin nói đã xuất 2 còn 4', g.gui().length === 2 && c.hoaDonSo.length === 2 && c.tin.length === 1 && /sau khi xuất 2 hoá đơn, còn 4 phiếu/.test(c.tin[0].message) && !r.kq.chayLai, { tin: c.tin, kq: r.kq })
    }
}

// ═══ E. ĐIỀU CHỈNH, THAY THẾ ═══
async function phanE() {
    nhom('E. Tờ điều chỉnh, tờ thay thế của hoá đơn năm trước')
    const goc = () => ({
        id: 'hd-goc', transactionId: 'tx-1', status: 'SENT', invoiceType: 'SALE', invoiceNumber: '321', invoiceSymbol: 'C26MNH', totalAmount: 10000, vatAmount: 0, buyerName: 'Khách thử',
        createdAt: new DateThat('2026-12-28T05:00:00Z'), items: [{ itemNumber: 1, itemName: 'Hàng thử', unitName: 'Cái', quantity: 1, unitPrice: 10000, amount: 10000, vatRate: 0, vatAmount: 0 }],
    })
    const dongTra = [{ itemName: 'Hàng thử', unitName: 'Cái', quantity: 1, unitPrice: 4000, amount: 4000, vatRate: 0 }]
    const vao: Record<string, any> = { '/:id/adjust': { reason: 'Khách trả hàng — phiếu trả RT-1', items: dongTra }, '/:id/replace': { reason: 'Sai tên người mua' } }
    const lam = async (duong: string, serialNo: string, vnpt: Parameters<typeof vnptGia>[0] = {}, moc = SANG_02_01) => {
        const g = vnptGia(vnpt), c = csdl({ serialNo }); c.hoaDonSo.push(goc())
        const r = await luc(moc, () => batLog(() => goiDuong(c.sp, 'post', duong, { params: { id: 'hd-goc' }, body: vao[duong] }))).then(x => x.kq)
        return { g, c, r, to: c.hoaDonSo.find(h => h.id !== 'hd-goc') }
    }
    for (const [duong, ten, cau] of [['/:id/adjust', 'điều chỉnh', 'Điều chỉnh giảm HĐ C26MNH số 321'], ['/:id/replace', 'thay thế', 'Thay thế HĐ C26MNH số 321']] as const) {
        const a = await lam(duong, 'C27MNH')
        ok(`tờ ${ten} lập năm 2027 cho hoá đơn C26 ⇒ gửi và ghi sổ C27MNH`, a.r.ma < 300 && a.g.gui()[0]?.than.KHHDon === 'C27MNH' && a.to?.invoiceSymbol === 'C27MNH', { r: a.r, to: a.to })
        ok(`… câu tham chiếu vẫn nói hoá đơn GỐC (${cau})`, String(a.to?.notes).startsWith(cau), a.to?.notes)
        const b = await lam(duong, 'C26MNH')
        ok(`${ten} khi chưa đổi ký hiệu ⇒ 400 kèm câu báo, không gửi, không ghi, hoá đơn gốc giữ nguyên`,
            b.r.ma === 400 && b.r.than.kyHieuSaiNam === true && /C27MNH/.test(b.r.than.error) && b.g.gui().length === 0 && b.c.hoaDonSo.length === 1 && b.c.hoaDonSo[0].status === 'SENT', { r: b.r, so: b.c.hoaDonSo.length })
        const n = await lam(duong, 'C26MNH', {}, TOI_30_12)
        ok(`${ten} trong năm 2026 ⇒ như cũ, ghi C26MNH`, n.r.ma < 300 && n.to?.invoiceSymbol === 'C26MNH', n.to)
    }
    {
        // Tờ điều chỉnh phát hành 31/12 mà đứt mạng: sang năm bấm lại, kể cả khi chưa đổi ký hiệu
        const khoa = khoaDieuChinh('hd-goc', 'phiếu trả RT-1'), to = { [khoa]: { so: '400', kyHieu: 'C26MNH' } }
        const a = await lam('/:id/adjust', 'C27MNH', { to }), b = await lam('/:id/adjust', 'C26MNH', { to })
        for (const [ten, x] of [['đã đổi C27', a], ['còn để C26', b]] as const) {
            ok(`tờ phát hành cuối 2026 chưa vào sổ, bấm lại năm 2027 (${ten}) ⇒ ghi bù đúng tờ C26 số 400, không gửi thêm`,
                x.r.ma < 300 && x.to?.invoiceNumber === '400' && x.to?.invoiceSymbol === 'C26MNH' && x.g.gui().length === 0 && x.c.hoaDonSo.length === 2, { r: x.r, to: x.to })
        }
    }
}

// ═══ F. MÀN CẤU HÌNH ═══
async function phanF() {
    nhom('F. Màn Cấu hình: lời nhắc và dải ký hiệu')
    const DAU_29_12 = '2026-12-29T09:00:00+07:00'
    const thu = async (dai: any, serialNo = 'C26MNH', moc = DAU_29_12) => { vnptGia({ dai }); const c = csdl({ serialNo }); return (await luc(moc, () => goiDuong(c.sp, 'post', '/config/test'))).than }
    {
        const c = csdl({ serialNo: 'C26MNH' }), doc = (moc: string) => luc(moc, () => goiDuong(c.sp, 'get', '/config')).then(r => r.than.data)
        const [t11, t12, t1] = [await doc('2026-11-20T09:00:00+07:00'), await doc(DAU_29_12), await doc(SANG_02_01)]
        ok('đọc cấu hình: tháng 11 không nhắc, 29/12 nhắc chuẩn bị, 02/01 báo sai', t11.nhacKyHieu === null && t12.nhacKyHieu?.muc === 'sap-doi' && t1.nhacKyHieu?.muc === 'sai', [t11.nhacKyHieu, t12.nhacKyHieu, t1.nhacKyHieu])
        const luu = await luc(SANG_02_01, () => goiDuong(c.sp, 'put', '/config', { body: { provider: 'VNPT', serial: 'C27MNH', templateCode: '2/001' } }))
        ok('lưu ký hiệu mới ⇒ phản hồi hết nhắc ngay', luu.than.success && luu.than.data.serial === 'C27MNH' && luu.than.data.nhacKyHieu === null, luu.than)
        ok('mật khẩu không ra ngoài', !JSON.stringify([t11, t12, t1, luu.than]).includes('"apiSecret"') && t12.apiPassword === '********')
    }
    for (const [ten, dong] of [
        ['pattern + symbol', (k: string) => ({ pattern: 2, symbol: k, active: 1 })],
        ['khmshdon + khhdon', (k: string) => ({ khmshdon: '2', khhdon: k })],
        ['tên trường lạ', (k: string) => ({ id: 9, mau: '2', kyHieuMoi: k })],
    ] as const) {
        const r = await thu({ err_code: '0', data: { content: [dong('C26MNH'), dong('C27MNH')], totalElements: 2, totalPages: 1 } })
        ok(`Test kết nối đọc được dải (${ten})`, r.data.connected && r.data.daiKyHieu.map((d: any) => d.kyHieu).join() === 'C26MNH,C27MNH' && r.data.xetDai.every((x: any) => x.dat), r.data)
    }
    // Khuôn VNPT trả thật (01/01/2027): danh sách ở `datas`, tổng ở `total`, mẫu số ở `invoiceTemplateOrgKhms`. Giá trị dưới đây là bịa
    const dongThat = (them: any) => ({ id: 'a1', type: { code: '2', name: 'Hóa đơn (giả)', type: 'INVOICE_TYPE' }, invoiceTemplateOrgName: 'MAU', invoiceTemplateOrgKhms: '2/001', used_xslt: false, xlst_file: { createdBy: 'x', id: null }, ...them })
    for (const [ten, o] of [['ô chữ ở dòng', (k: string) => ({ tenLa: k })], ['ô `symbol`', (k: string) => ({ symbol: k })], ['nằm trong khối lồng', (k: string) => ({ symbol: { id: 'b2', code: k } })]] as const) {
        const r = await thu({ err_code: '0', message: 'Thành công', data: { pageNumber: 0, total: 2, datas: [dongThat(o('C27MNH')), dongThat(o('C26MNH'))] } }, 'C27MNH', SANG_02_01)
        ok(`phản hồi thật của VNPT, ký hiệu ở ${ten} ⇒ đọc ra hai dải`, r.data.daiKyHieu?.map((d: any) => `${d.mauSo} ${d.kyHieu}`).join() === '2/001 C27MNH,2/001 C26MNH' && r.data.xetDai.length === 1 && r.data.xetDai[0].dat && /Đã có dải năm 2027: C27MNH/.test(r.data.xetDai[0].chu), r.data)
    }
    const datas = await thu({ data: { pageNumber: 0, total: 45, datas: [dongThat({ symbol: 'C26MNH' })] } })
    ok('VNPT báo `total` nhiều hơn số dòng trả về ⇒ không kết luận «chưa có»', datas.data.xetDai.some((x: any) => /Chưa thấy dải năm 2027/.test(x.chu)) && !datas.data.xetDai.some((x: any) => /Chưa có dải/.test(x.chu)), datas.data.xetDai)
    const chua = await thu({ err_code: '0', data: { content: [{ pattern: 2, symbol: 'C26MNH' }] } })
    ok('VNPT chưa mở dải 2027 ⇒ nói thẳng', chua.data.xetDai.some((x: any) => !x.dat && /Chưa có dải năm 2027/.test(x.chu)), chua.data.xetDai)
    const trong = await thu({ err_code: '0', data: [] })
    ok('VNPT trả danh sách rỗng ⇒ chưa có dải nào', Array.isArray(trong.data.daiKyHieu) && trong.data.daiKyHieu.length === 0 && trong.data.xetDai.some((x: any) => /Chưa có dải năm 2026/.test(x.chu)), trong.data)
    for (const [ten, dai] of [['không có danh sách', { err_code: '1', message: 'lỗi (giả)' }], ['dòng không có ký hiệu', { data: { content: [{ id: 1 }, { id: 2 }] } }]] as const) {
        const r = await thu(dai)
        ok(`phản hồi lạ (${ten}) ⇒ vẫn báo kết nối được, nói không đọc được dải, không nói «chưa mở»`, r.data.connected && r.data.daiKyHieu === null && r.data.xetDai.length === 1 && /không đọc được/.test(r.data.xetDai[0].chu), r.data)
    }
    const nhieu = await thu({ data: { content: [{ pattern: 2, symbol: 'C26MNH' }], totalElements: 45, totalPages: 3 } })
    ok('VNPT còn dải ở trang sau ⇒ không kết luận «chưa có»', nhieu.data.xetDai.some((x: any) => /Chưa thấy dải năm 2027/.test(x.chu)) && !nhieu.data.xetDai.some((x: any) => /Chưa có dải/.test(x.chu)), nhieu.data.xetDai)
}

// ═══ G. CÙNG SỐ, HAI NĂM ═══
async function phanG() {
    nhom('G. Số đếm lại từ 1 mỗi năm: cùng số có phải cùng một tờ')
    const n = (ngay: string | null, kyHieu?: string, tien?: number) => ({ ngay, kyHieu, tien })
    for (const [ten, a, b, cung] of [
        ['cùng năm', n('2026-03-05'), n('2026-11-20'), true],
        ['năm sau gặp lại số cũ', n('2026-01-20'), n('2027-01-15'), false],
        ['tờ tháng 12 ghi lại tháng 1', n('2026-12-28'), n('2027-01-05'), true],
        ['… hai bên khác tiền', n('2026-12-28', '', 100), n('2027-01-05', '', 500), false],
        ['… lệch 1 đồng vì làm tròn', n('2026-12-28', '', 100), n('2027-01-05', '', 101), true],
        ['khác ký hiệu, cùng ngày', n('2026-12-31', 'C26TAA'), n('2026-12-31', 'C26TBB'), false],
        ['khác ký hiệu năm, ngày sát nhau', n('2026-12-31', '1C26TAA'), n('2027-01-02', 'C27TAA'), false],
        ['cùng ký hiệu (một bên kèm mẫu số), ghi cách nhau cả năm', n('2026-03-05', '1C26TAA'), n('2027-05-05', 'c26taa'), true],
        ['chỉ một bên có ký hiệu: năm lấy trong ký hiệu, không lấy ngày ghi sổ trễ', n('2027-06-01', 'C26TAA'), n('2026-03-05'), true],
        ['một bên không biết ngày: coi là một tờ', n(null), n('2027-01-05'), true],
        ['mốc năm theo giờ VN', n('2026-12-31T18:00:00Z'), n('2027-12-20'), true],
    ] as const) ok(`${ten} ⇒ ${cung ? 'một tờ' : 'hai tờ'}`, laCungTo(a, b) === cung && laCungTo(b, a) === cung)
    const gom = gomCungTo([{ i: 1, k: 'a', d: '2026-02-01' }, { i: 2, k: 'a', d: '2027-01-20' }, { i: 3, k: '', d: '2026-02-01' }, { i: 4, k: 'a', d: '2027-02-01' }, { i: 5, k: 'b', d: '2026-02-01' }], x => x.k, x => ({ ngay: x.d }))
    ok('gom: chỉ trả nhóm có từ hai lần ghi, giữ thứ tự', JSON.stringify(gom.map(g => g.map(x => x.i))) === '[[2,4]]', gom)
    for (const [go, ra] of [['123', [null, '123']], ['00000123', [null, '123']], ['C27MNH 123', ['C27MNH', '123']], ['1c26taa-00000123', ['1C26TAA', '123']], ['1C26TAA số 45', ['1C26TAA', '45']], ['2C27T01 7', ['2C27T01', '7']]] as const) {
        const t = tachKyHieuVaSo(go); ok(`đọc «${go}»`, !!t && t.kyHieu === ra[0] && t.so === ra[1], t)
    }
    for (const go of ['', null, 'HD000123', 'NH-20260801-001', 'C26MNH', '0000', '123456789', 'ONLINE-1']) ok(`không phải số hoá đơn: ${JSON.stringify(go)}`, tachKyHieuVaSo(go) === null, tachKyHieuVaSo(go))

    // CHÍNH đường nhập hoá đơn phí sàn: ghi đè theo sàn + số
    const so: any[] = []
    const sp = { journalEntry: {
        findFirst: async (a: any) => so.find(b => (a.where.reference.in ?? [a.where.reference]).includes(b.reference)) || null,
        deleteMany: async (a: any) => { const cu = so.length; so.splice(0, cu, ...so.filter(b => !a.where.reference.in.includes(b.reference))); return { count: cu - so.length } },
        create: async (a: any) => { if (so.some(b => b.reference === a.data.reference)) throw new Error('trùng reference (cột duy nhất)'); so.push(a.data); return a.data },
    } }
    const nhap = (date: string, totalAmount: number, them: any = { invoiceNo: '123' }) => goiDuong(sp, 'post', '/platform-fee-invoice', { body: { platform: 'shopee', period: date.slice(0, 7), date, totalAmount, ...them } }, taxRouter)
    const xem = () => so.filter(b => !b.reference.includes('VAT')).map(b => `${b.reference} ${b.date} ${b.amount}`).sort().join(' | ')
    await nhap('2026-03-31', 110); await nhap('2027-03-31', 220)
    ok('phí sàn: tờ 123 năm 2027 không xoá bút toán tờ 123 năm 2026', xem() === 'PFEEINV-SHOPEE-123 2026-03-31 100 | PFEEINV-SHOPEE-123-2027 2027-03-31 200' && so.length === 4, so)
    await nhap('2027-03-31', 330); await nhap('2026-03-31', 440)
    ok('… nhập lại tờ nào thì chỉ ghi đè tờ đó', xem() === 'PFEEINV-SHOPEE-123 2026-03-31 400 | PFEEINV-SHOPEE-123-2027 2027-03-31 300' && so.length === 4, so)
    await goiDuong(sp, 'delete', '/platform-fee-invoice', { query: { platform: 'shopee', key: '123' } }, taxRouter); await nhap('2027-03-31', 550)
    ok('… xoá tờ 2026 rồi nhập lại tờ 2027 ⇒ không thành hai bản', xem() === 'PFEEINV-SHOPEE-123 2027-03-31 500' && so.length === 2, so)
    so.length = 0; await nhap('2026-12-31', 110); await nhap('2027-01-02', 220)
    ok('sửa ngày của chính tờ đó qua giao thừa ⇒ vẫn ghi đè, không nhân đôi', xem() === 'PFEEINV-SHOPEE-123 2027-01-02 200' && so.length === 2, so)
    so.length = 0; await nhap('2026-04-05', 110, { period: '2026-03' }); await nhap('2027-01-15', 220, { period: '2026-03' })
    ok('nhập theo KỲ (không có số) ⇒ ghi đè như cũ', xem() === 'PFEEINV-SHOPEE-2026-03 2027-01-15 200' && so.length === 2, so)
}

;(async () => {
    const TZ_GOC = process.env.TZ
    for (const tz of ['Asia/Ho_Chi_Minh', 'UTC', 'America/Los_Angeles']) { process.env.TZ = tz; phanA(tz) }
    // Đường gửi thật chạy ở giờ máy chủ (VN) lẫn UTC: kết quả phải như nhau
    for (const tz of ['Asia/Ho_Chi_Minh', 'UTC']) {
        process.env.TZ = tz
        console.log(`\n═══ Giờ máy ${tz} (lệch ${-new Date().getTimezoneOffset() / 60} giờ) ═══`)
        await phanB(); await phanC(); await phanD(); await phanE(); await phanF(); await phanG()
    }
    if (TZ_GOC === undefined) delete process.env.TZ; else process.env.TZ = TZ_GOC
    console.log(`\n${hong ? '✗' : '✓'} ${dat} đạt, ${hong} hỏng`)
    process.exit(hong ? 1 : 0)
})().catch(e => { console.error('Bộ soát hỏng:', e); process.exit(1) })
