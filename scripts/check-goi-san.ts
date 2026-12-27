/**
 * check-goi-san — gọi Shopee / Lazada thẳng trước, Tino là đường dự phòng (lib/goiSan.ts, 27/12/2026).
 *
 * Hai điều không được sai: lệnh GHI không bao giờ chạy hai lần, và Tino chết thì app đã khai địa chỉ vẫn chạy.
 *
 *  A. Chọn đường: gọi thẳng được / sàn từ chối địa chỉ / tới lượt thử lại / nhớ riêng từng app.
 *  B. Lệnh ghi: bị từ chối hoặc chưa nối được thì gửi lại qua Tino, đứt mạng giữa chừng thì KHÔNG.
 *  C. Tino hỏng: app gọi thẳng được không bị vạ lây; app bị từ chối thì báo ngay và thử lại đường thẳng mỗi phút.
 *  D. Công tắc tắt, và máy không khai cổng chuyển tiếp.
 *  E. Hai câu hỏi cho việc nền: đường sàn có nghẽn không, máy có chỉ còn trông vào Tino không.
 *  F. Dữ liệu nguyên vẹn, hỏi kẹp.
 *  G. Tải tệp: hai đường đóng gói khác nhau.
 *  H. Nối dây.
 *
 * Không gọi ra ngoài, không đụng CSDL. Chạy: npm run check:goi-san
 */
import fs from 'fs'
import http from 'http'
import type { AddressInfo } from 'net'
import path from 'path'

for (const k of ['SHOPEE_FORWARD_PROXY', 'PLATFORM_FORWARD_PROXY', 'PLATFORM_FORWARD_SECRET', 'GOI_THANG_SAN']) delete process.env[k]

let dat = 0, hong = 0
const logGoc = { log: console.log, warn: console.warn, error: console.error }
function ca(ten: string, dung: boolean, them?: unknown) {
    if (dung) dat++
    else { hong++; logGoc.log(`  ✗ ${ten}${them === undefined ? '' : ` — ${typeof them === 'string' ? them : JSON.stringify(them)}`}`) }
}
const nhatKy: string[] = []
console.log = console.warn = console.error = (...a: any[]) => { nhatKy.push(a.join(' ')) }
const doc = (tep: string) => fs.readFileSync(path.join(__dirname, '..', tep), 'utf8').replace(/\r\n/g, '\n')
const ngu = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

const TINO = 'https://tino.test/shopee-forward.php', KHOA = 'khoa-gia-cua-bo-kiem'
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } })
/** Câu từ chối thật của từng sàn (địa chỉ trong câu là địa chỉ dành cho tài liệu). */
const TU_CHOI = () => json({ error: 'source_ip_undeclared', message: 'The source ip (192.0.2.9) is undeclared, please declare it first.', request_id: 'x' }, 403)
const TU_CHOI_LZD = () => json({ code: 'AppWhiteIpLimit', type: 'ISV', message: 'IP whitelist check failed', request_id: 'x' })
const TU_CHOI_LZD_CU = () => json({ code: 'E0000', message: 'The binding IP whitelist of the app does not contain the source IP of the current request' })
const loiMang = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) })
const CHUA_NOI = () => { throw loiMang('UND_ERR_CONNECT_TIMEOUT') }
const DUT = () => { throw loiMang('UND_ERR_SOCKET') }

interface Goi { duong: 'thang' | 'tino'; url: string; method: string; than: any; khoa?: string }
const goi: Goi[] = []
const dem = (d: Goi['duong']) => goi.filter(g => g.duong === d).length
const soGoi = () => `${dem('thang')} thẳng, ${dem('tino')} Tino`
type Dap = (g: Goi, init: any) => Response | Promise<Response>
/** Sân khấu: mỗi đường trả lời thế nào. */
function san(thang: Dap, tino: Dap = () => json({ response: 'tu-tino' })): void {
    goi.length = 0
    globalThis.fetch = (async (toi: any, init: any) => {
        const url = String(toi), than = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body
        const g: Goi = url === TINO ? { duong: 'tino', url: than.url, method: than.method, than: than.body, khoa: than.secret } : { duong: 'thang', url, method: init?.method, than }
        goi.push(g)
        return (g.duong === 'tino' ? tino : thang)(g, init)
    }) as any
}

/** Giờ giả: chỉ đồng hồ đọc số, hẹn giờ vẫn là thật. */
const gioThat = Date.now
let lech = 0
Date.now = () => gioThat() + lech
const qua = (giay: number) => { lech += giay * 1000 }

async function main() {
    const { goiSan, chiConTino, duongSanNghen, trangThaiDuongRa, _quenDuongRa } = await import('../src/lib/goiSan')
    const pb = await import('../src/lib/proxyBreaker')
    const { ShopeeService } = await import('../src/services/platforms/shopee')
    const { LazadaService } = await import('../src/services/platforms/lazada')

    const moi = () => { _quenDuongRa(); pb.noteProxySuccess(); nhatKy.length = 0; delete process.env.GOI_THANG_SAN; process.env.SHOPEE_FORWARD_PROXY = TINO; process.env.SHOPEE_FORWARD_SECRET = KHOA }
    const lay = (maApp = 'app-0001', o: Partial<Parameters<typeof goiSan>[0]> = {}) =>
        goiSan({ san: 'shopee', maApp, url: 'https://san.test/doc?i=1', method: 'GET', soLan: 1, hanMs: 5_000, ...o })
    const ghi = (o: Partial<Parameters<typeof goiSan>[0]> = {}) => lay('app-0001', { url: 'https://san.test/tao', method: 'POST', body: { a: 1 }, ...o })
    const loiCua = (p: Promise<unknown>) => p.then(() => null, (e: any) => e)
    const tt = (duoi: string) => trangThaiDuongRa().app.find(a => a.app.endsWith(duoi))?.trangThai
    const noi = (cau: RegExp) => nhatKy.filter(c => cau.test(c)).length

    // ═══ A. CHỌN ĐƯỜNG ═══
    moi(); san(() => json({ error: '', response: { a: 1 } }))
    const r1 = await (await lay()).json() as any
    await lay(); await ghi()
    ca('A1 app đã khai địa chỉ ⇒ mọi lời gọi đi thẳng, không đụng Tino', dem('thang') === 3 && dem('tino') === 0 && r1.response.a === 1 && tt('0001') === 'thang', soGoi())
    ca('A1b …và chỉ ghi nhật ký một lần', noi(/Đường ra sàn/) === 1 && noi(/Shopee app …0001: gọi thẳng được/) === 1, nhatKy)
    ca('A2 lời gọi thẳng đúng cách gọi, đúng thân, không kéo theo khoá của Tino', goi[0]!.method === 'GET' && goi[0]!.than === undefined && goi[2]!.method === 'POST' && JSON.stringify(goi[2]!.than) === '{"a":1}' && !JSON.stringify(goi).includes(KHOA))

    moi(); san(TU_CHOI)
    const r3 = await (await lay()).json() as any
    ca('A3 Shopee từ chối địa chỉ ⇒ cùng lời gọi đó được Tino trả lời, bên gọi không thấy lỗi', r3.response === 'tu-tino' && soGoi() === '1 thẳng, 1 Tino' && goi[1]!.url === goi[0]!.url && goi[1]!.khoa === KHOA && tt('0001') === 'tu-choi', [r3, soGoi()])
    ca('A3b nhật ký nói rõ app nào, sàn nói gì', noi(/Shopee app …0001: sàn từ chối địa chỉ của máy này \(source_ip_undeclared — .*192\.0\.2\.9.*đi qua Tino/) === 1, nhatKy)
    await Promise.all([lay(), lay(), ghi()])
    ca('A4 đã biết bị từ chối ⇒ các lời gọi sau đi luôn Tino', soGoi() === '1 thẳng, 4 Tino', soGoi())
    qua(9 * 60 + 50); await lay()
    ca('A4b chưa đủ 10 phút thì chưa thử lại', soGoi() === '1 thẳng, 5 Tino', soGoi())
    qua(11); await Promise.all(Array.from({ length: 5 }, () => lay()))
    ca('A4c tới lượt ⇒ đúng MỘT lời gọi thử lại đường thẳng, bốn lời kia vẫn theo Tino', soGoi() === '2 thẳng, 10 Tino', soGoi())
    ca('A4d vẫn bị từ chối thì không ghi nhật ký lần nữa', noi(/Đường ra sàn/) === 1, nhatKy)
    san(() => json({ error: '' }))
    qua(601); await lay(); await lay()
    ca('A5 chủ shop khai thêm địa chỉ ⇒ lượt thử lại được là đi thẳng luôn, không cần deploy', soGoi() === '2 thẳng, 0 Tino' && tt('0001') === 'thang', soGoi())

    moi(); san(g => (/i=chua/.test(g.url) ? TU_CHOI() : json({ error: '' })))
    for (let i = 0; i < 3; i++) { await lay('app-0002', { url: 'https://san.test/x?i=chua' }); await lay('app-0003') }
    ca('A6 nhớ riêng từng app', tt('0002') === 'tu-choi' && tt('0003') === 'thang' && soGoi() === '4 thẳng, 3 Tino', soGoi())

    const lz = (o = {}) => goiSan({ san: 'lazada', maApp: 'lzd-0009', url: 'https://san.test/l', method: 'GET', soLan: 1, hanMs: 5_000, ...o })
    const lzKq: string[] = []
    for (const dap of [TU_CHOI_LZD, TU_CHOI_LZD_CU, () => json({ code: '0', data: {} }), () => json({ code: 'IllegalAccessToken', message: 'The specified access token is invalid or expired' })]) {
        moi(); san(dap, () => json({ code: '0', data: 'tu-tino' })); await lz(); lzKq.push(`${soGoi()} ${tt('0009')}`)
    }
    ca('A7 Lazada: cả hai câu từ chối đều nhận ra; lỗi khoá truy cập thì không phải chuyện địa chỉ', JSON.stringify(lzKq) === JSON.stringify(['1 thẳng, 1 Tino tu-choi', '1 thẳng, 1 Tino tu-choi', '1 thẳng, 0 Tino thang', '1 thẳng, 0 Tino chua-biet']), lzKq)
    moi(); process.env.PLATFORM_FORWARD_PROXY = TINO; process.env.PLATFORM_FORWARD_SECRET = 'khoa-rieng'; san(TU_CHOI_LZD); await lz()
    ca('A7b cổng riêng cho Lazada (nếu có khai) được dùng đúng khoá của nó', goi[1]?.khoa === 'khoa-rieng', goi)
    delete process.env.PLATFORM_FORWARD_PROXY; delete process.env.PLATFORM_FORWARD_SECRET

    moi(); san(() => json({ error: 'error_sign', message: 'Wrong sign.' }, 403))
    const r8 = await (await lay()).json() as any
    ca('A8 lỗi khác của sàn trả nguyên về bên gọi, không gửi lại qua Tino, không kết luận gì về địa chỉ', r8.error === 'error_sign' && soGoi() === '1 thẳng, 0 Tino' && tt('0001') === 'chua-biet', soGoi())
    moi(); san(() => json({ error: '', response: { note: 'source_ip_undeclared' } }))
    ca('A9 chữ đó nằm trong dữ liệu thì không phải lời từ chối', (await (await lay()).json() as any).response.note === 'source_ip_undeclared' && dem('tino') === 0)
    moi(); san(() => new Response(`<html>${'x'.repeat(9000)}</html>`, { status: 403 }))
    ca('A10 tường lửa trước sàn chặn (trang 403, không phải JSON) ⇒ cũng đi Tino', (await (await lay()).json() as any).response === 'tu-tino' && tt('0001') === 'tu-choi')
    san(() => new Response('<html>loi</html>', { status: 502 })); qua(601)
    ca('A11 lượt thử lại gặp lỗi khác ⇒ trả nguyên lỗi đó, coi như chưa biết, lời gọi sau lại thử thẳng', (await lay()).status === 502 && tt('0001') === 'chua-biet' && ((await lay()).status === 502) && soGoi() === '2 thẳng, 0 Tino', soGoi())

    // ═══ B. LỆNH GHI ═══
    moi(); san(TU_CHOI); await ghi()
    ca('B1 lệnh tạo bị từ chối địa chỉ (chưa chạy) ⇒ gửi qua Tino đúng một lần', soGoi() === '1 thẳng, 1 Tino' && JSON.stringify(goi[1]!.than) === '{"a":1}' && goi[1]!.method === 'POST', goi)
    moi(); san(DUT)
    const b2 = await loiCua(ghi())
    ca('B2 đứt mạng SAU khi đã nối (lệnh có thể đã chạy) ⇒ KHÔNG gửi lại, không nhận là "chưa gửi"', !!b2 && soGoi() === '1 thẳng, 0 Tino' && b2.chuaGui === undefined && b2.chuaNoiDuoc === undefined && /Shopee trực tiếp thất bại sau 1 lần/.test(b2.message), b2?.message)
    ca('B2b lỗi của đường thẳng không tính vào ngắt mạch của Tino', pb.soLanProxyHong() === 0)
    moi(); san(CHUA_NOI)
    ca('B3 chưa nối được tới sàn (lệnh chắc chắn chưa tới) ⇒ qua Tino ngay', (await (await ghi()).json() as any).response === 'tu-tino' && soGoi() === '1 thẳng, 1 Tino' && tt('0001') === 'khong-toi', soGoi())
    await ghi()
    ca('B3b trong một phút sau đó khỏi chờ đường thẳng nữa', soGoi() === '1 thẳng, 2 Tino', soGoi())
    san(() => json({ error: '' })); qua(61); await ghi()
    ca('B3c một phút sau thử lại, được thì đi thẳng', soGoi() === '1 thẳng, 0 Tino' && tt('0001') === 'thang', soGoi())
    moi(); san((_g, init) => new Promise((_r, j) => init.signal.addEventListener('abort', () => j(Object.assign(new Error('aborted'), { name: 'AbortError' })))))
    const b4 = await loiCua(ghi({ hanMs: 30 }))
    ca('B4 sàn nhận mà không trả lời tới hết hạn ⇒ KHÔNG gửi lại', soGoi() === '1 thẳng, 0 Tino' && /quá 0\.03s/.test(b4?.message), [soGoi(), b4?.message])

    // ═══ C. TINO HỎNG ═══
    moi(); san(() => json({ error: '' }), DUT); await lay(); pb.moNgatMachNgay()
    ca('C1 Tino chết ⇒ app gọi thẳng được vẫn chạy bình thường', (await Promise.all([lay(), lay(), ghi()])).every(r => r.ok) && dem('tino') === 0, soGoi())
    moi(); pb.moNgatMachNgay(); await lay()
    ca('C1b máy mới bật, Tino chết sẵn ⇒ lời gọi đầu tiên vẫn đi thẳng được', soGoi() === '5 thẳng, 0 Tino' && tt('0001') === 'thang', soGoi())
    moi(); san(TU_CHOI, DUT); pb.moNgatMachNgay()
    const c2 = await loiCua(ghi())
    ca('C2 app bị từ chối lúc Tino chết ⇒ báo ngay là chưa gửi, không đâm vào Tino', pb.laLoiNgatMachProxy(c2) && c2.chuaGui === true && soGoi() === '1 thẳng, 0 Tino', [soGoi(), c2?.message])
    qua(50); await loiCua(lay()); const giua = soGoi()
    qua(11); pb.moNgatMachNgay(); await loiCua(lay())
    ca('C2b lúc đó thử lại đường thẳng mỗi phút, không đợi 10 phút', giua === '1 thẳng, 0 Tino' && soGoi() === '2 thẳng, 0 Tino', [giua, soGoi()])
    moi(); san(TU_CHOI, DUT)
    const c3 = await loiCua(lay('app-0001', { soLan: 2 }))
    ca('C3 app phải qua Tino mà Tino đứt ⇒ thử đủ lượt, lỗi nói rõ là Tino, đếm MỘT lần hỏng', soGoi() === '1 thẳng, 2 Tino' && /Gọi proxy https:\/\/tino\.test.* thất bại sau 2 lần/.test(c3?.message) && pb.soLanProxyHong() === 1, [soGoi(), c3?.message, pb.soLanProxyHong()])
    ca('C3b nhật ký thử lại nói rõ đang đi đường nào', noi(/\[Shopee fetch\] lần 1 lỗi, qua Tino/) === 1, nhatKy)

    // ═══ D. CÔNG TẮC, KHÔNG CÓ CỔNG ═══
    moi(); process.env.GOI_THANG_SAN = 'tat'; san(() => json({ error: '' })); await lay(); await ghi()
    ca('D1 GOI_THANG_SAN=tat ⇒ mọi lời gọi qua Tino như cũ', soGoi() === '0 thẳng, 2 Tino' && trangThaiDuongRa().goiThang === false, soGoi())
    moi(); delete process.env.SHOPEE_FORWARD_PROXY; san(TU_CHOI)
    const d2 = await lay()
    ca('D2 không khai cổng chuyển tiếp ⇒ bên gọi nhận nguyên câu từ chối, để màn hình còn hướng dẫn khai địa chỉ', d2.status === 403 && (await d2.json() as any).error === 'source_ip_undeclared' && soGoi() === '1 thẳng, 0 Tino')
    await lay(); ca('D2b …và lần nào cũng gọi thẳng', soGoi() === '2 thẳng, 0 Tino', soGoi())
    moi(); delete process.env.SHOPEE_FORWARD_PROXY; san(CHUA_NOI)
    const d3 = await loiCua(lay())
    ca('D3 không cổng, không nối được ⇒ lỗi mang dấu "chưa nối được" như trước', d3?.chuaNoiDuoc === true && pb.laLoiChuaNoiDuoc(d3) && pb.soLanProxyHong() === 0, d3?.message)

    // ═══ E. CÂU HỎI CỦA VIỆC NỀN ═══
    moi()
    const hoi = () => [duongSanNghen('shopee'), duongSanNghen('shopee', 'app-0001'), duongSanNghen('shopee', 'app-0002'), chiConTino()].map(Number).join('')
    const bang: string[] = [hoi()]                                              // chưa biết gì, Tino tốt
    pb.moNgatMachNgay(); bang.push(hoi())                                       // chưa biết gì, Tino chết: cứ để đi thử
    san(TU_CHOI, DUT); await loiCua(lay('app-0001')); bang.push(hoi())          // app 1 bị từ chối, Tino chết
    qua(61); pb.moNgatMachNgay(); bang.push(hoi())                              // tới lượt thử lại
    await loiCua(lay('app-0001')); san(() => json({ error: '' })); await lay('app-0002'); bang.push(hoi())   // app 2 gọi thẳng được
    pb.noteProxySuccess(); bang.push(hoi())                                     // Tino thông lại
    ca('E1 bảng: chung / app 1 / app 2 / máy chỉ còn trông vào Tino', bang.join() === '0000,0000,1101,0001,0100,0000', bang)
    moi(); san(TU_CHOI, DUT); pb.moNgatMachNgay(); await loiCua(lay()); san(() => json({ code: '0' })); await lz()
    ca('E2 Lazada gọi thẳng được không cứu Shopee: Shopee vẫn tính là nghẽn', duongSanNghen('shopee') && !duongSanNghen('lazada') && !chiConTino())
    moi(); process.env.GOI_THANG_SAN = 'tat'
    const tat1 = [duongSanNghen('shopee'), chiConTino()]; pb.moNgatMachNgay()
    ca('E3 công tắc tắt ⇒ cả hai trả lời như trước khi có đường thẳng', !tat1[0] && tat1[1]! && duongSanNghen('shopee') && duongSanNghen('shopee', 'app-0001') && chiConTino())

    // ═══ F. DỮ LIỆU, HỎI KẸP ═══
    moi()
    const tep = new Uint8Array(200_000).map((_, i) => i % 251)
    san(() => new Response(tep, { status: 200, headers: { 'content-type': 'application/pdf' } }))
    const f1 = await lay(), f1b = new Uint8Array(await f1.arrayBuffer())
    ca('F1 tệp nhị phân về nguyên vẹn, giữ kiểu tệp', f1b.length === tep.length && Buffer.compare(Buffer.from(f1b), Buffer.from(tep)) === 0 && f1.headers.get('content-type') === 'application/pdf' && tt('0001') === 'thang')
    moi()
    let luot = 0
    san((_g, init) => (++luot === 1 ? new Promise((_r, j) => init.signal.addEventListener('abort', () => j(Object.assign(new Error('aborted'), { name: 'AbortError' })))) : json({ error: '' })))
    const tuF = gioThat(); const f2 = await lay('app-0001', { kepSauMs: 40 })
    ca('F2 lượt đọc đầu treo ⇒ hỏi thêm một lượt, cũng đi thẳng', f2.ok && soGoi() === '2 thẳng, 0 Tino' && gioThat() - tuF < 1_000, soGoi())
    moi(); san(async () => { await ngu(90); return json({ error: '' }) }); await ghi({ kepSauMs: 20 })
    ca('F3 lệnh ghi chậm thì không bao giờ hỏi thêm', soGoi() === '1 thẳng, 0 Tino', soGoi())

    // ═══ G. TẢI TỆP ═══
    const nhan: any[] = []
    let tinoTra: () => [number, unknown] = () => [200, { error: '', response: { tu: 'tino' } }]
    const may = http.createServer((q, s) => {
        const manh: Buffer[] = []
        q.on('data', d => manh.push(d)).on('end', () => {
            nhan.push({ duong: q.url, than: JSON.parse(Buffer.concat(manh).toString('utf8')) })
            const [ma, o] = tinoTra()
            if (!ma) { q.socket.destroy(); return }
            s.writeHead(ma, { 'Content-Type': 'application/json' }); s.end(JSON.stringify(o))
        })
    })
    await new Promise<void>(r => may.listen(0, '127.0.0.1', () => r()))
    const congMay = `http://127.0.0.1:${(may.address() as AddressInfo).port}/a/shopee-forward.php`
    const moiTai = () => { moi(); process.env.SHOPEE_FORWARD_PROXY = congMay; nhan.length = 0 }
    const sv = new ShopeeService({ apiKey: 'app-0001', apiSecret: 'x', accessToken: 'x', shopId: '1' } as any)
    const khoi = new Uint8Array(70_000).map((_, i) => (i * 7) % 256)
    const tai = () => sv.taiKhoiMedia({ video_upload_id: 'v1', part_seq: 2 }, khoi)
    let mau: FormData | null = null
    moiTai(); san(async (_g, init) => { mau = await new Request('https://san.test/', { method: 'POST', body: init.body }).formData() as any; return json({ error: '', response: { tu: 'thang' } }) })
    const g1 = await tai(), tepG = mau!.get('part_content') as File
    ca('G1 tải thẳng: đủ trường, đúng tên trường tệp, đúng byte, không đụng Tino', g1.response.tu === 'thang' && nhan.length === 0 && mau!.get('video_upload_id') === 'v1' && mau!.get('part_seq') === '2' && tepG.name === 'part-2.bin'
        && Buffer.compare(Buffer.from(await tepG.arrayBuffer()), Buffer.from(khoi)) === 0, [g1, nhan.length])
    moiTai(); san(TU_CHOI)
    const g2 = await tai()
    ca('G2 bị từ chối địa chỉ ⇒ qua Tino bằng JSON + base64, đúng byte, đúng khoá', g2.response.tu === 'tino' && nhan.length === 1 && nhan[0].duong === '/a/shopee-forward-upload.php' && nhan[0].than.secret === KHOA && nhan[0].than.file_field === 'part_content'
        && Buffer.compare(Buffer.from(nhan[0].than.part_b64, 'base64'), Buffer.from(khoi)) === 0, [g2, nhan.length])
    await tai()
    ca('G2b khối sau đi luôn Tino, không gửi thừa cả khối cho sàn từ chối', dem('thang') === 1 && nhan.length === 2, [soGoi(), nhan.length])
    moiTai(); san(() => json({ error: 'error_param', message: 'part_content is invalid' }))
    ca('G3 sàn không ưng cách gửi của đường thẳng ⇒ Tino được thử tiếp', (await tai()).response?.tu === 'tino' && nhan.length === 1 && noi(/đường thẳng bị chê .*error_param.*thử qua Tino/) === 1, nhatKy)
    tinoTra = () => [0, null]
    ca('G4 …mà Tino cũng đứt ⇒ trả lại đúng câu của sàn, không phải lỗi mạng', (await tai()).error === 'error_param' && nhan.length === 2, nhan.length)
    pb.moNgatMachNgay()
    ca('G5 …mà Tino đang ngắt mạch ⇒ khỏi thử, trả luôn câu của sàn', (await tai()).error === 'error_param' && nhan.length === 2, nhan.length)
    tinoTra = () => [200, { error: '', response: { tu: 'tino' } }]
    moiTai(); san(DUT)
    ca('G6 tải thẳng đứt giữa chừng ⇒ tải lại qua Tino (tải lại một tệp là vô hại)', (await tai()).response?.tu === 'tino' && nhan.length === 1)
    moiTai(); delete process.env.SHOPEE_FORWARD_PROXY; san(TU_CHOI)
    ca('G7 không có cổng ⇒ câu từ chối về nguyên bên gọi; đứt mạng thì ném', (await tai()).error === 'source_ip_undeclared' && (san(DUT), !!(await loiCua(tai()))) && nhan.length === 0)
    may.close(); may.closeAllConnections()

    // ═══ H. NỐI DÂY ═══
    moi(); san(g => (/lazada/.test(g.url) ? json({ code: '0', data: [] }) : json({ error: '', response: {} })))
    const khoa = { apiKey: '10000777', apiSecret: 'x', accessToken: 'x', shopId: '1' } as any
    await (new ShopeeService(khoa) as any).httpGet('https://partner.shopeemobile.com/api/v2/x')
    await (new LazadaService({ ...khoa, apiKey: '20000888' }) as any).httpGet('https://api.lazada.vn/rest/x')
    ca('H1 dịch vụ Shopee và Lazada thật đi qua đây, nhớ theo mã app của kênh', tt('0777') === 'thang' && tt('0888') === 'thang' && soGoi() === '2 thẳng, 0 Tino', trangThaiDuongRa())
    ca('H2 trạng thái cho quản trị chỉ lộ bốn số cuối của mã app', !JSON.stringify(trangThaiDuongRa()).includes('10000777'))
    const shopee = doc('src/services/platforms/shopee.ts'), lazada = doc('src/services/platforms/lazada.ts')
    ca('H3 không nơi nào trong hai dịch vụ tự gọi mạng ngoài lib/goiSan (trừ phần tải tệp đưa vào taiTepSan)', (shopee.match(/\bfetch\(/g) || []).length === 1 && !/\bfetch\(/.test(lazada) && !/FORWARD_PROXY\b(?! không kết thúc)/.test(shopee + lazada))
    // Phiếu giao hàng từng tự gọi mạng, không qua Tino ⇒ máy chủ có địa chỉ lạ là Shopee từ chối, không ai in được từ Kengi
    const PDF = Buffer.from('%PDF-1.4 phieu gia'), phieu = (r: () => Response): Dap => g => (/download_shipping_document/.test(g.url) ? r() : json({ error: /create_shipping_document/.test(g.url) ? 'da_lap_roi' : '', response: {} }))
    const inPhieu = async () => (await (new ShopeeService(khoa) as any).downloadShippingLabel('DON1')).pdf.toString() as string
    moi(); san(phieu(() => new Response(PDF, { headers: { 'content-type': 'application/pdf' } })))
    const p1 = await inPhieu()
    moi(); san(TU_CHOI, phieu(() => new Response(PDF, { headers: { 'content-type': 'application/json; charset=utf-8' } })))
    const p2 = await inPhieu()
    moi(); san(phieu(() => json({ error: 'logistics.not_ready', message: 'x' })))
    const p3 = await loiCua(inPhieu())
    ca('H3b tải phiếu giao hàng: đi thẳng, đi Tino (PDF bị dán nhãn JSON) đều ra tệp; câu báo lỗi thì không bị coi là tệp', p1 === String(PDF) && p2 === String(PDF) && /Không thể tải vận đơn/.test(p3?.message), [p1, p2, p3?.message])
    ca('H4 lượt quét hộp thư, lượt đọc phí dự kiến và bộ đổi máy đều hỏi ở đây', /duongSanNghen\('shopee'\),/.test(doc('src/services/hopThuWebhook.ts')) && /duongSanNghen\('shopee', ch\.apiKey\)/.test(doc('src/lib/laiDuKienDon.ts')) && /\n    chiConTino,\n/.test(doc('src/lib/doiMay.ts')))
    ca('H5 quản trị xem được', /duongRaSan: trangThaiDuongRa\(\)/.test(doc('src/routes/admin.ts')))

    Object.assign(console, logGoc)
    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exitCode = 1
}
main().then(() => process.exit(process.exitCode ?? 0)).catch(e => { Object.assign(console, logGoc); console.error(e); process.exit(1) })
