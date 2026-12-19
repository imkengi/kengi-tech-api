/**
 * check-doi-may — máy bị Tino chặn thì tự nghỉ cho Cloud Run bật máy khác (19/12/2026).
 *
 * Bệnh: có máy Cloud Run bị tường lửa Tino bỏ rơi riêng địa chỉ của nó ⇒ mọi lời gọi Shopee trên máy đó treo rồi hỏng tới khi máy bị
 * thay, đơn về chậm cả chục phút. Thuốc là tự thoát, nên ca nào KHÔNG được thoát cũng quan trọng ngang ca phải thoát.
 *
 *  A. Đo đường (lib/duongTino.ts) bằng cổng thật trên máy này; bảng kết luận.
 *  B. Máy đang bận gì (lib/mayDangBan.ts): yêu cầu, câu lệnh CSDL, lượt giữ client, việc nền, lời gọi ra ngoài.
 *  C. Quyết định (lib/doiMay.ts) với đồng hồ giả: phải thoát / không được thoát / trả lượt / đo lại.
 *  D. Trần số lần đổi trên CSDL giả.
 *  E. Lỗi "chưa nối được": nhận đúng loại, hẹn lại 2 phút không ăn lượt; Shopee và Lazada cùng một câu lỗi.
 *  F. Nối dây.
 *
 * Không gọi ra ngoài, không đụng CSDL thật. Chạy: npm run check:doimay
 */
import fs from 'fs'
import http from 'http'
import net from 'net'
import path from 'path'
import type { PhuThuocDoiMay } from '../src/lib/doiMay'
import type { DuongRa, KetQuaNoi } from '../src/lib/duongTino'

// CSDL trỏ vào cổng chết TRƯỚC khi nạp mã nguồn: ca nào lỡ đụng CSDL thì hỏng ngay tại đây, không bao giờ tới máy chủ thật
process.env.DATABASE_URL = 'postgresql://kiem:kiem@127.0.0.1:1/kiem?connect_timeout=1'
process.env.STORE_DATABASE_URL = process.env.DATABASE_URL
for (const k of ['REDIS_URL', 'K_SERVICE', 'SHOPEE_FORWARD_PROXY', 'PLATFORM_FORWARD_PROXY', 'DOI_MAY_KHI_BI_CHAN']) delete process.env[k]

let dat = 0, hong = 0
const logGoc = { log: console.log, warn: console.warn, error: console.error }
function ca(ten: string, dung: boolean, them?: unknown) {
    if (dung) dat++
    else { hong++; logGoc.log(`  ✗ ${ten}${them === undefined ? '' : ` — ${typeof them === 'string' ? them : JSON.stringify(them)}`}`) }
}
const nhatKy: string[] = []
const imLog = () => { console.log = console.warn = console.error = (...a: any[]) => { nhatKy.push(a.join(' ')) } }
const moLog = () => { Object.assign(console, logGoc) }
const doc = (tep: string) => fs.readFileSync(path.join(__dirname, '..', tep), 'utf8').replace(/\r\n/g, '\n')
const ngu = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const nghe = (s: net.Server) => new Promise<number>(r => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)))

async function main() {
    const duong = await import('../src/lib/duongTino')
    const ban = await import('../src/lib/mayDangBan')
    const tt = await import('../src/lib/trangThaiCsdl')
    const { ghiViecNen } = await import('../src/lib/viecNen')
    const dm = await import('../src/lib/doiMay')
    const pb = await import('../src/lib/proxyBreaker')
    const { bocThuLai, giuClient } = await import('../src/lib/prisma')
    const { chayNeuLanhDao } = await import('../src/lib/leaderLock')
    const { taoLichDem } = await import('../src/lib/lichLuotDem')

    // ═══ A. ĐO ĐƯỜNG ═══
    const noi = (thong: boolean, o: Partial<KetQuaNoi> = {}): KetQuaNoi => ({ host: 'x', thong, ms: 10, buoc: thong ? 'xong' : 'tcp', loi: '', hetHan: !thong, tre: false, ...o })
    {
        const moCong = net.createServer(s => { s.on('error', () => { }) })          // nhận kết nối nhưng không bao giờ bắt tay TLS
        const traRac = net.createServer(s => { s.on('error', () => { }); s.end('khong phai tls\r\n') })
        const [cong, congRac] = [await nghe(moCong), await nghe(traRac)]
        const dong = net.createServer(); const congDong = await nghe(dong); await new Promise(r => dong.close(r))
        const [thong, imLang, rac, tuChoi, tenLa] = await Promise.all([
            duong.noiThu({ host: '127.0.0.1', port: cong, tls: false }, 2_000),
            duong.noiThu({ host: '127.0.0.1', port: cong, tls: true }, 400),
            duong.noiThu({ host: '127.0.0.1', port: congRac, tls: true }, 2_000),
            duong.noiThu({ host: '127.0.0.1', port: congDong, tls: false }, 2_000),
            duong.noiThu({ host: 'khong-co-may-nay.invalid', port: 443, tls: true }, 4_000),
        ])
        ca('A1 nối được', thong.thong && thong.buoc === 'xong', thong)
        ca('A2 bên kia im lặng ⇒ hết hạn ở bước TLS, đúng hạn', !imLang.thong && imLang.hetHan && imLang.buoc === 'tls' && !imLang.tre && imLang.ms < 1_500, imLang)
        ca('A3 bên kia trả lời nhưng không phải TLS ⇒ đường vẫn thông', rac.thong, rac)
        ca('A4 bị từ chối thẳng ⇒ hỏng nhưng KHÔNG phải bị bỏ rơi', !tuChoi.thong && !tuChoi.hetHan && tuChoi.loi === 'ECONNREFUSED', tuChoi)
        ca('A5 không tìm ra địa chỉ ⇒ đứng ở bước tên', !tenLa.thong && tenLa.buoc === 'ten', tenLa)
        // Giả máy bị cắt CPU: khoá vòng lặp qua hạn chờ gần 2 giây
        const p = duong.noiThu({ host: '127.0.0.1', port: cong, tls: true }, 100)
        await ngu(20); const het = Date.now() + 1_900; while (Date.now() < het) { /* giữ CPU */ }
        ca('A6 đồng hồ chạy trễ ⇒ đánh dấu trễ', (await p).tre)
        moCong.close(); traRac.close()

        const kl = (tino: KetQuaNoi, ...doiChung: KetQuaNoi[]) => duong.ketLuanDuong({ tino, doiChung })
        const tot = noi(true), chet = noi(false)
        ca('A7 bảng kết luận', [
            kl(tot, chet, chet), kl(chet, tot, tot), kl(chet, chet, tot), kl(noi(false, { buoc: 'tls' }), tot),
            kl(chet, chet, chet), kl(noi(false, { buoc: 'ten' }), tot), kl(noi(false, { hetHan: false, loi: 'ECONNREFUSED' }), tot), kl(noi(false, { tre: true }), tot),
        ].join() === 'thong,chan,chan,chan,khong-ro,khong-ro,khong-ro,khong-ro')
        const p0 = duong.noiToiProxy()
        process.env.SHOPEE_FORWARD_PROXY = 'https://vi-du.test/a/b.php'
        const p1 = duong.noiToiProxy(); process.env.SHOPEE_FORWARD_PROXY = 'http://127.0.0.1:81/x.php'
        const p2 = duong.noiToiProxy(); delete process.env.SHOPEE_FORWARD_PROXY
        ca('A8 nơi cần đo lấy từ cấu hình proxy', p0 === null && JSON.stringify([p1, p2]) === '[{"host":"vi-du.test","port":443,"tls":true},{"host":"127.0.0.1","port":81,"tls":false}]', [p0, p1, p2])
    }

    // ═══ B. MÁY ĐANG BẬN GÌ ═══
    {
        const viec = (rieng: string | null = null) => ban.mayDangBan(rieng).viec.join('; ')
        tt._datLaiTrangThaiCsdl()
        ca('B1 không có gì ⇒ rảnh', viec() === '')
        tt.batDauRequest()
        ca('B2 một yêu cầu đang mở ⇒ bận; nếu chính là yêu cầu đang hỏi ⇒ rảnh', viec() === '1 yêu cầu đang mở' && viec('/api/cron/tick') === '')
        tt.batDauRequest()
        ca('B3 ngoài yêu cầu của mình còn người khác ⇒ bận', viec('/api/cron/tick') === '1 yêu cầu đang mở')
        tt.xongRequest(); tt.xongRequest()
        await ngu(60)
        ca('B4 yên bao lâu tính từ lúc yêu cầu cuối đóng', ban.mayDangBan().yenMs >= 50 && ban.mayDangBan().yenMs < 1_000, ban.mayDangBan())

        // Câu lệnh CSDL: qua đúng lớp bọc của lib/prisma, cả khi hỏng
        let mo!: () => void
        const cho = new Promise<void>(r => { mo = r })
        let boc: any
        bocThuLai({ $extends: (x: any) => { boc = x.query.$allOperations; return {} } } as any)
        const cau = boc({ args: 1, query: () => cho })
        const luc = viec()
        mo(); await cau
        ca('B5 câu lệnh CSDL đang chạy ⇒ bận, xong ⇒ rảnh', luc === '1 câu lệnh CSDL' && viec() === '')
        await boc({ args: 1, query: async () => { throw new Error('dữ liệu sai') } }).catch(() => { })
        ca('B6 câu lệnh hỏng cũng được trừ', viec() === '')
        const nha = giuClient('branch_kiem')
        const luc2 = viec(); nha()
        ca('B7 lượt dài đang giữ client cửa hàng ⇒ bận', luc2 === '1 lượt dài đang giữ CSDL' && viec() === '')

        let xongNen!: () => void
        const nen = chayNeuLanhDao('viec-thu', 1_000, () => new Promise<void>(r => { xongNen = r }))
        const nen2 = ghiViecNen('viec-khac', async () => { await ngu(30); throw new Error('hỏng') }).catch(() => { })
        const luc3 = viec(); await nen2
        const luc4 = viec(); xongNen(); await nen
        ca('B8 việc nền (qua khoá lãnh đạo hay tự ghi tên) ⇒ bận tới khi xong, hỏng cũng tính là xong', luc3 === 'viec-thu; viec-khac' && luc4 === 'viec-thu' && viec() === '', [luc3, luc4])
        let xongDem!: (v: any) => void
        imLog()
        const lich = taoLichDem({ ten: '[Đêm thử]', denGio: () => true, docCuaHang: () => new Promise(r => { xongDem = r }), chay: async () => ({}) } as any)
        lich.nhip(); await ngu(5)
        const luc5 = viec(); xongDem([]); await ngu(5)
        moLog()
        ca('B9 lượt đêm (xuất hoá đơn) ⇒ bận suốt lượt', luc5 === '[Đêm thử]' && viec() === '', luc5)

        // Lời gọi ra ngoài: fetch thật qua một máy chủ trên máy này
        const treo: http.ServerResponse[] = []
        const may = http.createServer((q, r) => { if (q.url!.startsWith('/ngay')) r.end('ok'); else { r.write('a'); treo.push(r) } })
        const goc = `http://127.0.0.1:${await nghe(may)}`
        const truoc = ban.soLoiGoiDaThay()
        await (await fetch(`${goc}/ngay`)).text()
        const sauNgay = viec()
        const g1 = fetch(`${goc}/cham`).then(r => r.text()); await ngu(60)
        const luc6 = viec(); treo.pop()!.end(); await g1; await ngu(5)
        ca('B10 lời gọi ra ngoài đang chờ ⇒ bận, đọc hết thân ⇒ rảnh', ban.soLoiGoiDaThay() === truoc + 2 && sauNgay === '' && luc6 === '1 lời gọi ra ngoài' && viec() === '', [sauNgay, luc6, viec()])
        const huy = new AbortController()
        const g2 = fetch(`${goc}/cham`, { signal: huy.signal }).then(r => r.text()).catch(() => 'huỷ'); await ngu(40)
        const luc7 = viec(); huy.abort(); await g2; await ngu(5)
        ca('B11 lời gọi bị huỷ ⇒ rảnh', luc7 === '1 lời gọi ra ngoài' && viec() === '', [luc7, viec()])
        const g3 = fetch(`${goc}/api/cron/xa-tin-shopee?x=1`).then(r => r.text()); await ngu(40)
        ca('B12 lời tự gọi đã mở ra chính yêu cầu này không tính; hỏi từ yêu cầu khác thì tính', ban.mayDangBan('/api/cron/xa-tin-shopee').viec.every(v => !/ra ngoài/.test(v)) && /ra ngoài/.test(viec('/api/cron/tick')))
        const g4 = fetch(`${goc}/cham`).then(r => r.text()); await ngu(40)
        const sau = (phut: number) => ban.mayDangBan(null, Date.now() + phut * 60_000).viec.join()
        ca('B13 lời gọi không thấy kết thúc: 3 phút thì thôi tính; lời tự gọi (bên nhận có thể ở máy khác) tính tới 16 phút', sau(1) === '2 lời gọi ra ngoài' && sau(4) === '1 lời gọi ra ngoài' && sau(17) === '', [sau(1), sau(4), sau(17)])
        for (const r of treo) r.end()
        await Promise.all([g3, g4]); may.close(); may.closeAllConnections()
    }

    // ═══ C. QUYẾT ĐỊNH ═══
    const TOT: DuongRa = { tino: noi(true), doiChung: [noi(true), noi(true)] }
    const CHAN: DuongRa = { tino: noi(false), doiChung: [noi(false), noi(true)] }
    const MAT_MANG: DuongRa = { tino: noi(false), doiChung: [noi(false), noi(false)] }
    /** Sân khấu: `duong(t)` và `viec(t)` trả tình hình ở giây thứ t kể từ đầu ca. */
    function san(o: { duong?: (t: number) => DuongRa; viec?: (t: number) => string[]; yen?: (t: number) => number } & Partial<PhuThuocDoiMay> = {}) {
        while (pb.soLanProxyHong()) pb.noteProxySuccess()
        const goc = 1_000_000_000
        let nay = goc
        const s = { do: 0, doRieng: 0, thoat: [] as number[], keo: [] as number[], xin: 0, tra: 0, viec: [] as string[], t: () => (nay - goc) / 1000, qua: (giay: number) => { nay += giay * 1000 } }
        const { duong: dg = () => CHAN, viec = () => [], yen = () => 60_000, ...thay } = o
        const pt: PhuThuocDoiMay = {
            dungDuoc: () => true, bat: () => true,
            xem: async () => { s.do++; const d = dg(s.t()); if (!d.tino.thong) nay += 5_000; return d },
            noiTino: async () => { s.doRieng++; return dg(s.t()).tino.thong },
            ipRa: async () => '192.0.2.9',
            ban: () => ({ viec: viec(s.t()), yenMs: yen(s.t()) }),
            xinLuot: async () => { s.xin++; return { lan: 1, tra: async () => { s.tra++ } } },
            keoTinHoan: async () => { s.keo.push(s.t()); return 2 },
            dangTat: () => false, thoat: () => { s.thoat.push(s.t()) }, tuoiMs: () => 600_000, bayGio: () => nay,
            // Trần 10 phút giờ ảo: mã chờ mãi thì ca hỏng ngay chứ không treo cả bộ kiểm
            ngu: async ms => { nay += ms; if (nay - goc > 600_000) throw new Error('chờ quá 10 phút'); await new Promise(r => setImmediate(r)) },
            ...thay,
        }
        return { s, may: dm.taoDoiMay(pt), pt }
    }
    const DUONG = '/api/cron/tick'
    imLog()
    {
        const { s, may } = san({ duong: () => TOT })
        const dau = await may.lucBat()
        ca('C1 máy thông: đo một lần lúc bật, các nhịp sau không đo, không nói gì', dau === 'thong' && s.do === 1 && (await may.neuBiChan(DUONG)) === '' && (await may.neuBiChan(DUONG)) === '' && s.do === 1 && !s.thoat.length)
        pb.noteProxyFailure()
        const sau = await may.neuBiChan(DUONG)
        ca('C2 có lời gọi sàn vừa hỏng ⇒ đo lại; vẫn thông ⇒ thôi, không đụng bộ đếm ngắt mạch', sau === '' && s.do === 2 && !s.thoat.length && pb.soLanProxyHong() === 1)
    }
    {
        const { s, may } = san()
        let moLucThoat = false
        const { s: s2, may: may2 } = san({ thoat: () => { moLucThoat = pb.proxyCircuitOpen(); s2.thoat.push(s2.t()) } })
        const kq = await may2.neuBiChan(DUONG)
        ca('C3 bị chặn ba lần đo liền, máy yên ⇒ thoát đúng một lần, đã xin lượt, kéo tin hoãn về trước khi thoát', kq !== '' && s2.do === 3 && s2.xin === 1 && s2.thoat.length === 1 && s2.keo.length === 1 && s2.keo[0]! <= s2.thoat[0]!, { kq, ...s2 })
        ca('C3b ngắt mạch đã mở lúc thoát (đơn tới giữa chừng không treo)', moLucThoat)
        ca('C3c nhanh: đo 3 lần rồi thoát ngay khi yên, dưới 20 giây', s2.thoat[0]! < 20, s2.thoat)
        const dau = await may.lucBat()
        ca('C4 lúc máy bật chỉ ĐO, không bao giờ thoát; ngắt mạch mở ngay', dau === 'chan' && !s.thoat.length && s.xin === 0 && pb.proxyCircuitOpen())
        const n = s.do
        await may.neuBiChan(DUONG)
        ca('C5 đã biết bị chặn ⇒ nhịp sau đo lại MỘT lần rồi thoát', s.do === n + 1 && s.thoat.length === 1, s)
        ca('C5b nhật ký nói rõ vì sao nghỉ và địa chỉ ra mạng', nhatKy.some(c => /máy này nghỉ.*bị Tino chặn.*lượt 1\/4/.test(c)) && nhatKy.some(c => /BỊ CHẶN.*192\.0\.2\.9/.test(c)))
    }
    {
        const thuKhong = async (ten: string, o: Parameters<typeof san>[0], doi: (s: any, kq: string, may: any) => boolean) => {
            const { s, may } = san(o)
            const kq = await may.neuBiChan(DUONG)
            ca(ten, s.thoat.length === 0 && doi(s, kq, may), { kq, ...s })
        }
        await thuKhong('C6 có người dùng suốt 90 giây ⇒ không thoát, trả lượt, nói vì sao', { viec: () => ['1 yêu cầu đang mở'] }, (s, kq) => s.tra === 1 && /90 giây vẫn bận \(1 yêu cầu đang mở\)/.test(kq) && s.t() < 130 && s.keo.length === 0)
        await thuKhong('C7 việc nối việc, không lúc nào yên đủ lâu ⇒ không thoát', { yen: () => 100 }, (s, kq) => s.tra === 1 && /vẫn bận/.test(kq))
        await thuKhong('C8 nơi đối chứng cũng không tới ⇒ chưa kết luận, không ngắt mạch', { duong: () => MAT_MANG }, (s, kq) => s.do === 1 && s.xin === 0 && /chưa kết luận/.test(kq) && !pb.proxyCircuitOpen())
        await thuKhong('C9 chập chờn: lần đo thứ hai lại thông ⇒ coi như thông', { duong: t => (t < 3 ? CHAN : TOT) }, (s, kq) => s.do === 2 && s.xin === 0 && kq === '' && !pb.proxyCircuitOpen())
        await thuKhong('C10 đang chờ yên thì Tino thông lại ⇒ thôi đổi, đóng ngắt mạch, trả lượt', { duong: t => (t < 40 ? CHAN : TOT), viec: () => ['1 yêu cầu đang mở'] }, (s, kq) => s.tra === 1 && /thông lại/.test(kq) && !pb.proxyCircuitOpen() && s.t() < 60)
        await thuKhong('C11 hết lượt của cả dịch vụ ⇒ giữ nguyên máy, ngắt mạch vẫn mở', { xinLuot: async () => null }, (_s, kq) => /đã đổi 4 lần trong 3 giờ/.test(kq) && pb.proxyCircuitOpen())
        await thuKhong('C12 máy vừa bật chưa đủ 30 giây ⇒ nhịp sau, chưa xin lượt', { tuoiMs: () => 20_000 }, (s, kq) => s.xin === 0 && /vừa bật/.test(kq))
        for (const [lan, tuoi, doi] of [[2, 31, true], [3, 31, false], [4, 299, false], [4, 301, true]] as const) {
            const r: Awaited<ReturnType<PhuThuocDoiMay['xinLuot']>> = { lan, tra: async () => { daTra++ } }
            let daTra = 0
            const { s, may } = san({ tuoiMs: () => tuoi * 1000, xinLuot: async () => r })
            const kq = await may.neuBiChan(DUONG)
            ca(`C12b lượt ${lan}, máy chạy ${tuoi} giây ⇒ ${doi ? 'đổi' : 'chờ đủ 5 phút, trả lượt'}`, doi ? s.thoat.length === 1 : !s.thoat.length && daTra === 1 && /chờ máy chạy đủ 5 phút/.test(kq), { kq, daTra })
        }
        await thuKhong('C13 công tắc tắt ⇒ không thoát nhưng vẫn ngắt mạch', { bat: () => false }, (s, kq) => s.xin === 0 && /DOI_MAY_KHI_BI_CHAN/.test(kq) && pb.proxyCircuitOpen())
        await thuKhong('C14 không chạy trên Cloud Run / không dùng proxy ⇒ không đo gì', { dungDuoc: () => false }, (s, kq) => s.do === 0 && kq === '')
        await thuKhong('C15 máy đang tắt (SIGTERM) ⇒ không đo gì', { dangTat: () => true }, (s, kq) => s.do === 0 && kq === '')
        await thuKhong('C16 đo mà ném lỗi ⇒ nuốt, báo lại', { xem: async () => { throw new Error('hỏng máy đo') } }, (_s, kq) => /lượt này hỏng: .*hỏng máy đo/.test(kq))
    }
    {
        let tat = false
        const { s, may } = san({ viec: t => { if (t > 25) tat = true; return ['1 yêu cầu đang mở'] }, dangTat: () => tat })
        const kq = await may.neuBiChan(DUONG)
        ca('C17 SIGTERM tới lúc đang chờ ⇒ dừng ngay', !s.thoat.length && /đang tắt/.test(kq) && s.t() < 30, { kq, t: s.t() })
    }
    {
        const { s, may } = san({ viec: t => (t < 60 ? ['2 yêu cầu đang mở'] : []), yen: t => Math.max(0, t - 60) * 1000 })
        await may.neuBiChan(DUONG)
        ca('C18 bận tới giây 60 rồi yên ⇒ chờ rồi mới thoát', s.thoat.length === 1 && s.thoat[0]! >= 60.8 && s.thoat[0]! <= 62.5 && s.tra === 1, s)
    }
    {
        // Có người bấm đúng lúc đang kéo tin hoãn về: phải chờ tiếp, không thoát vào mặt họ
        let bam = false
        const { s, may } = san({ keoTinHoan: async () => { s.keo.push(s.t()); bam = s.keo.length === 1; return 0 }, viec: () => (bam ? ['1 yêu cầu đang mở'] : []), yen: () => 60_000 })
        const p = may.neuBiChan(DUONG)
        for (let i = 0; i < 40 && s.keo.length < 1; i++) await new Promise(r => setImmediate(r))
        for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r))
        const giua = s.thoat.length; bam = false
        await p
        ca('C19 có người bấm đúng lúc sắp thoát ⇒ chờ họ xong rồi mới thoát', giua === 0 && s.keo.length === 2 && s.thoat.length === 1, s)
    }
    {
        // Lần nào sắp thoát cũng có người bấm đúng lúc: hạn 90 giây vẫn phải có hiệu lực, không được giữ nhịp phút mãi
        let hoi = 0
        const { s, may } = san({ viec: () => (hoi++ % 2 ? ['1 yêu cầu đang mở'] : []) })
        const kq = await may.neuBiChan(DUONG)
        ca('C19b lần nào sắp thoát cũng có người bấm ⇒ hết 90 giây thì thôi', !s.thoat.length && s.tra === 1 && /90 giây vẫn bận/.test(kq) && s.t() < 130, { kq, t: s.t() })
    }
    {
        const { s, may } = san({ keoTinHoan: async () => { throw new Error('mất CSDL') } })
        await may.neuBiChan(DUONG)
        ca('C20 không kéo được tin hoãn (mất CSDL) ⇒ vẫn đổi máy', s.thoat.length === 1)
        const hai = san({ viec: t => (t < 30 ? ['1 yêu cầu đang mở'] : []) })
        const a = hai.may.neuBiChan(DUONG)
        await new Promise(r => setImmediate(r))
        const b = await hai.may.neuBiChan('/api/cron/xa-tin-shopee')
        const c = await hai.may.theoLenh('/api/admin/doi-may')
        await a
        ca('C21 hai yêu cầu cùng thấy bị chặn ⇒ một lượt làm, lượt kia về ngay', b === '' && /đang có lượt đo khác/.test(c) && hai.s.xin === 1 && hai.s.thoat.length === 1, [b, c, hai.s])
    }
    {
        const trangThai: boolean[] = []
        const { s, may } = san({ duong: () => TOT, viec: t => { trangThai.push(may.sapNghi()); return t < 5 ? ['1 yêu cầu đang mở'] : [] } })
        const kq = await may.theoLenh('/api/admin/doi-may')
        ca('C22 quản trị bảo đổi: không xét bị chặn, không tính lượt, vẫn chờ yên', kq === 'đã thoát' && s.thoat.length === 1 && s.thoat[0]! >= 5 && s.xin === 0 && s.do === 0, s)
        ca('C23 đang chờ thì báo "sắp nghỉ" cho lượt gom, xong thì thôi', trangThai.length > 0 && trangThai.every(Boolean) && !may.sapNghi())
        const ngoai = san({ dungDuoc: () => false })
        ca('C23b máy lập trình (không phải Cloud Run) ⇒ lệnh đổi máy không tắt gì', /không chạy trên Cloud Run/.test(await ngoai.may.theoLenh('/api/admin/doi-may')) && !ngoai.s.thoat.length)
        const ban2 = san({ viec: () => ['soat-thue-thang'] })
        ca('C24 quản trị bảo đổi mà máy bận ⇒ trả lý do', /vẫn bận \(soat-thue-thang\)/.test(await ban2.may.theoLenh('/api/admin/doi-may')) && !ban2.s.thoat.length)
    }
    {
        const { s, may } = san({ xinLuot: async () => null })
        const truoc = nhatKy.length
        for (let i = 0; i < 5; i++) { await may.neuBiChan(DUONG); s.qua(60) }
        const lan1 = nhatKy.slice(truoc).filter(c => /giữ nguyên máy/.test(c)).length
        s.qua(600); await may.neuBiChan(DUONG)
        ca('C25 kẹt lâu: cùng một câu thì 10 phút mới ghi lại nhật ký một lần', lan1 === 1 && nhatKy.slice(truoc).filter(c => /giữ nguyên máy/.test(c)).length === 2, lan1)
    }
    while (pb.soLanProxyHong()) pb.noteProxySuccess()

    // ═══ D. TRẦN SỐ LẦN ĐỔI ═══
    {
        const bang = new Map<string, { chu: string; hetHan: number }>()
        let nay = 0
        const db: any = {
            async $executeRawUnsafe(sql: string, ...v: any[]) { if (/CREATE TABLE/.test(sql)) return 0; const r = bang.get(v[0]); if (r && r.chu === v[1]) r.hetHan = nay; return 1 },
            async $queryRawUnsafe(_sql: string, ...v: any[]) { const r = bang.get(v[0]); if (r && r.hetHan > nay) return []; bang.set(v[0], { chu: v[1], hetHan: nay + v[2] }); return [{ chu: v[1] }] },
        }
        const xin = async () => dm.xinLuotDoiMay(db)
        const l = [await xin(), await xin(), await xin(), await xin(), await xin()]
        ca('D1 cả dịch vụ bốn lượt, lượt thứ năm bị từ chối', l.map(x => x?.lan ?? null).join() === '1,2,3,4,', l.map(x => x?.lan))
        await l[1]!.tra()
        ca('D2 chờ mà không đổi được thì trả lượt ⇒ người sau dùng lại', (await xin())?.lan === 2)
        nay = 3 * 3600_000 - 1
        const con = await xin(); nay += 1
        ca('D3 lượt tự hết sau 3 giờ', con === null && (await xin())?.lan === 1)
    }

    // ═══ E. "CHƯA NỐI ĐƯỢC" ═══
    const loiNoi = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) })
    const loiDut = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })
    {
        const ba = pb.loiHetLuotGoi('proxy x', [loiNoi(), loiNoi(), loiNoi()], 30_000) as any
        ca('E1 mọi lượt đều chưa nối được ⇒ đánh dấu, câu cũ còn nguyên', ba.chuaNoiDuoc === true && /^Gọi proxy x thất bại sau 3 lần — chưa nối được.*: fetch failed$/.test(ba.message), ba.message)
        ca('E2 không phải ngắt mạch, cũng không tự nhận "chắc chắn chưa gửi" cho lệnh ghi', !pb.laLoiNgatMachProxy(ba) && ba.chuaGui === undefined)
        ca('E3 bị bọc thành chuỗi khác vẫn nhận ra', pb.laLoiChuaNoiDuoc(new Error(`Không lấy được đơn: ${ba.message}`)) && !pb.laLoiChuaNoiDuoc(new Error('fetch failed')) && !pb.laLoiChuaNoiDuoc(null))
        const huy = Object.assign(new Error('aborted'), { name: 'AbortError' })
        const lan = pb.loiHetLuotGoi('proxy x', [loiNoi(), loiDut()], 30_000), qua = pb.loiHetLuotGoi('proxy x', [loiNoi(), huy], 30_000)
        ca('E4 một lượt đã nối rồi mới đứt / quá hạn ⇒ KHÔNG đánh dấu (có thể đã tới nơi)', !pb.laLoiChuaNoiDuoc(lan) && !pb.laLoiChuaNoiDuoc(qua) && /thất bại sau 2 lần \(quá 30s\): aborted$/.test(qua.message), qua.message)

        const { ketLuanTin } = await import('../src/services/hopThuWebhook')
        const nay = Date.now(), tin = (soLanThu: number, tuoi = 0) => ({ soLanThu, nhanLuc: new Date(nay - tuoi) })
        const k = ketLuanTin(tin(6), { loai: 'nem', loi: ba }, nay), k24 = ketLuanTin(tin(1, 25 * 3600_000), { loai: 'nem', loi: ba }, nay)
        ca('E5 tin chưa nối được: hẹn lại 2 phút, không ăn lượt; quá 24 giờ mới bỏ cuộc', k.trangThai === 'cho' && k.sauGiay === 120 && k.traLuot === true && /chưa nối được — hoãn, không tính lượt/.test(k.ghiChu!) && k24.trangThai === 'hong', [k, k24])
        ca('E6 lỗi mạng khác vẫn theo lịch thử lại cũ', ketLuanTin(tin(2), { loai: 'nem', loi: lan }, nay).trangThai === 'loi')

        // Qua đúng lớp gọi sàn thật, fetch giả: mỗi sàn ba lượt đều không nối được
        process.env.SHOPEE_FORWARD_PROXY = 'http://127.0.0.1:1/x.php'
        const { ShopeeService } = await import('../src/services/platforms/shopee')
        const { LazadaService } = await import('../src/services/platforms/lazada')
        const fetchGoc = globalThis.fetch
        let soGoi = 0
        globalThis.fetch = (async () => { soGoi++; throw loiNoi() }) as any
        const khoa = { apiKey: '1', apiSecret: 'x', accessToken: 'x', shopId: '1' } as any
        const [s, l] = await Promise.all([
            (new ShopeeService(khoa) as any).shopeeFetch('https://vi-du.test/a', 'GET').catch((e: any) => e),
            (new LazadaService(khoa) as any).lazadaFetch('https://vi-du.test/a', 'GET').catch((e: any) => e),
        ])
        globalThis.fetch = fetchGoc; delete process.env.SHOPEE_FORWARD_PROXY
        ca('E7 Shopee và Lazada: ba lượt không nối được ⇒ lỗi có dấu, vẫn đếm là proxy hỏng', soGoi === 6 && s.chuaNoiDuoc === true && l.chuaNoiDuoc === true && pb.soLanProxyHong() === 2, [soGoi, s?.message, l?.message])
        pb.moNgatMachNgay()
        ca('E8 ngắt mạch ngay: mở liền; nơi đo lại thấy thông thì đóng liền', pb.proxyCircuitOpen() && (pb.noteProxySuccess(), !pb.proxyCircuitOpen()) && pb.soLanProxyHong() === 0)
    }
    moLog()

    // ═══ F. NỐI DÂY ═══
    {
        const tick = doc('src/routes/cronTick.ts'), idx = doc('src/index.ts'), hop = doc('src/services/hopThuWebhook.ts')
        const than = tick.slice(tick.indexOf("router.post('/tick'"), tick.indexOf("router.post('/tu-cat-video'"))
        ca('F1 nhịp phút: bước đổi máy đứng SAU dòng nhật ký nhịp, ngay trước khi trả lời', /console\.log\(`\[Nhịp\][^\n]*\n(?:\s*\/\*[\s\S]*?\*\/\n)?\s*const doi = await doiMay\.neuBiChan\('\/api\/cron\/tick'\)\n[^\n]*\n\s*res\.json\(/.test(than))
        ca('F2 lượt gom: đổi máy sau khi gom xong (đã trả khoá), trong cùng yêu cầu', /chayGomShopee\(\)[\s\S]{0,200}doiMay\.neuBiChan\('\/api\/cron\/xa-tin-shopee'\)/.test(tick))
        ca('F3 đo đường lúc máy bật, sau khi đã mở cổng', idx.indexOf('doiMay.lucBat()') > idx.indexOf('httpServer.listen(PORT'))
        ca('F4 câu kéo tin hoãn tìm đúng dấu mà ketLuanTin ghi', (hop.match(/\$\{DAU_HOAN\}/g) || []).length >= 3)
        // Lịch nền mới tự hẹn giờ mà không qua khoá lãnh đạo / lịch đêm thì phải tự ghi tên, nếu không máy có thể thoát giữa việc
        const thieu = fs.readdirSync(path.join(__dirname, '../src/cron')).filter(t => t.endsWith('.ts')).filter(t => {
            const s = doc(`src/cron/${t}`)
            return /setInterval\(/.test(s) && !/chayNeuLanhDao|taoLichDem|ghiViecNen/.test(s)
        })
        ca('F5 mọi lịch nền đều ghi tên việc đang chạy', thieu.length === 0, thieu)
    }

    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exitCode = 1
}
main().then(() => process.exit(process.exitCode ?? 0)).catch(e => { Object.assign(console, logGoc); console.error(e); process.exit(1) })
