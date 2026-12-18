/**
 * check-imap-khong-sap — HỘP THƯ HẾT GIỜ / ĐỨT GIỮA CHỪNG KHÔNG ĐƯỢC LÀM SẬP API (18/12/2026).
 * Chạy: npm run check:imap-khong-sap
 *
 * Vì sao: ImapFlow là EventEmitter. Socket hết giờ thì nó phát 'error'; không ai nghe ⇒ Node thoát cả tiến trình API giữa
 * lượt việc đêm, các request đang chạy chết theo. Từ 18/12/2026 mọi nơi cần IMAP đi qua MỘT cửa: withImap (lib/hopThuImap).
 *
 *  A. Client giả kiểu ImapFlow (EventEmitter): 'error' giữa chừng ⇒ lời gọi ném lỗi gốc, không treo, không sập; đứt mà thư
 *     viện trả êm ⇒ vẫn ném; lỗi riêng của nơi gọi giữ nguyên; kết nối hỏng ⇒ đóng socket ngay.
 *  B. imapflow THẬT nói chuyện với máy chủ IMAP giả trên 127.0.0.1: im lặng ở từng lệnh, tự ngắt, sai mật khẩu, nghỉ lâu.
 *  C. Tiến trình con giống máy chủ API (không có bộ bắt lỗi chung nào): cách viết CŨ phải sập — chứng tỏ bài thử bắt đúng
 *     lỗi — còn withImap thì sống.
 *  D. Nơi gọi: quét hoá đơn XML / TikTok (hộp đứt ⇒ 'loi', hộp khác vẫn xong), quét thư trả lời CRM, hạn im lặng 30 giây / 5 phút.
 *  E. Soát mã nguồn bằng cây cú pháp: không tệp nào trong src tự mở ImapFlow ngoài withImap; nhật ký không có email / mật khẩu.
 *
 * A, B, D thay LỚP ImapFlow trong gói imapflow (không dùng __datImapGia) để đi đúng đường mã chạy thật.
 * Không gọi mạng ngoài 127.0.0.1, không đụng CSDL, không mở hộp thư thật nào.
 */
import fs from 'fs'
import net from 'net'
import path from 'path'
import { EventEmitter } from 'events'
import { fork } from 'child_process'
import ts from 'typescript'
import { withImap, moTaLoiHopThu, laLoiDangNhap, ghiDanhSachHopThu, idHopThu, HAN_IM_LANG_DAI } from '../src/lib/hopThuImap'
import { quetHoaDonXmlEmail } from '../src/services/hoaDonXmlEmail'
import { quetHoaDonTikTokEmail } from '../src/services/hoaDonTikTokEmail'
import { scanRepliesViaImap } from '../src/services/emailReplyService'

const GOC = path.resolve(__dirname, '..')
const goiImap = require('imapflow') as { ImapFlow: any }
const ImapThat = goiImap.ImapFlow
const MAT_KHAU = 'mat-khau-gia'
const NGAY = 86400_000

let dat = 0, hong = 0
function ca(ten: string, dung: boolean, them: any = '') {
    if (dung) { dat++; console.log(`  ✓ ${ten}`) } else {
        hong++
        console.log(`  ✗ ${ten}${them !== '' ? ` — ${typeof them === 'string' ? them : JSON.stringify(them)}` : ''}`)
    }
}
const ngu = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const hetGio = () => Object.assign(new Error('Socket timeout'), { code: 'ETIMEOUT' })
const khongNoi = () => Object.assign(new Error('Connection not available'), { code: 'NoConnection' })

/** Kết cục của một lời gọi; quá 8 giây = TREO (lệnh đang chờ không bị huỷ). */
type KetCuc = { ok: boolean; kq?: any; loi?: any }
const ketCuc = (p: Promise<any>): Promise<KetCuc> => Promise.race([
    p.then(kq => ({ ok: true, kq }), loi => ({ ok: false, loi })),
    ngu(8000).then(() => ({ ok: false, loi: new Error('TREO quá 8 giây') })),
])
const ke = (k: KetCuc) => (k.ok ? `KHÔNG ném, trả ${JSON.stringify(k.kq)}` : `${k.loi?.code} | ${k.loi?.message}`)
const laHetGio = (k: KetCuc) => !k.ok && k.loi?.code === 'ETIMEOUT' && k.loi?.message === 'Socket timeout'
const laBiNgat = (k: KetCuc) => !k.ok && k.loi?.code === 'NoConnection' && /ngắt kết nối giữa chừng/.test(k.loi?.message)

// ═══ A. Client giả kiểu ImapFlow ════════════════════════════════════════════════════════════════════════════════════
/** Cư xử như imapflow 1.6: lệnh đang chờ chỉ xong khi close(); đứt rồi thì search trả false, fetchOne trả undefined. */
class KhachGia extends EventEmitter {
    static cuoi: KhachGia
    daDong = false
    lanThoat = 0
    private cho: Array<() => void> = []
    constructor(public options: any) { super(); KhachGia.cuoi = this }
    async connect(): Promise<void> { }
    async getMailboxLock(): Promise<any> { return { release() { } } }
    private doiDong(): Promise<void> { return this.daDong ? Promise.resolve() : new Promise(r => this.cho.push(r)) }
    async search(): Promise<any> { await this.doiDong(); return false }
    async fetchOne(): Promise<any> { if (this.daDong) return undefined; await this.doiDong(); throw khongNoi() }
    fetch(): any { const t = this; return (async function* () { await t.doiDong(); throw khongNoi() })() }
    close(): void {
        if (this.daDong) return
        this.daDong = true
        for (const f of this.cho.splice(0)) f()
        this.emit('close')
    }
    async logout(): Promise<void> { this.lanThoat++; if (this.daDong) throw khongNoi(); this.close() }
}
const datGia = (sua: (c: KhachGia) => void = () => { }) => {
    goiImap.ImapFlow = class extends KhachGia { constructor(o: any) { super(o); sua(this) } }
}
const sau = (ms: number, viec: () => void) => { setTimeout(viec, ms) }       // phát từ bộ hẹn giờ, như socket thật
const HOP = { user: 'hop.thu@vi-du.test', pass: MAT_KHAU }

async function phanA() {
    console.log('\nA. Client giả: kết nối đứt giữa chừng')
    datGia()
    const a1 = await ketCuc(withImap(HOP, async c => { sau(10, () => c.emit('error', hetGio())); return c.fetchOne('1') }))
    ca("A1 'error' lúc đang chờ một lệnh ⇒ ném đúng lỗi gốc (Socket timeout), không treo", laHetGio(a1), ke(a1))
    ca('A2 … và client được đóng', KhachGia.cuoi.daDong)

    const demThu = async (c: any) => { let n = 0; for (const uid of (await c.search()) || []) if (await c.fetchOne(uid)) n++; return n }
    const a3 = await ketCuc(withImap(HOP, async c => { sau(10, () => c.emit('error', hetGio())); return demThu(c) }))
    ca('A3 đứt lúc đang TÌM thư (thư viện trả false, không ném) ⇒ vẫn ném — không báo "0 thư"', laHetGio(a3), ke(a3))
    const a4 = await ketCuc(withImap(HOP, async c => { sau(10, () => c.close()); return demThu(c) }))
    const a4b = await ketCuc(withImap(HOP, async c => { sau(10, () => c.close()); return c.fetchOne('1') }))
    ca("A4 máy chủ thư lặng lẽ ngắt (chỉ 'close', không 'error') ⇒ ném, nói rõ là bị ngắt", laBiNgat(a4) && laBiNgat(a4b), [ke(a4), ke(a4b)])

    const a5 = await ketCuc(withImap(HOP, async () => 'đủ'))
    ca('A5 chạy trơn ⇒ trả kết quả, đăng xuất đúng một lần', a5.ok && a5.kq === 'đủ' && KhachGia.cuoi.lanThoat === 1, ke(a5))
    let muon: any = null
    try { KhachGia.cuoi.emit('error', hetGio()) } catch (e) { muon = e }
    ca("A6 'error' tới MUỘN, sau khi đã đăng xuất ⇒ vẫn có người nghe", muon === null, String(muon))

    const loiCsdl = Object.assign(new Error('ghi CSDL hỏng'), { code: 'P2002' })
    const a7 = await ketCuc(withImap(HOP, async () => { throw loiCsdl }))
    const thoat7 = KhachGia.cuoi.lanThoat
    const a7b = await ketCuc(withImap(HOP, async c => { c.emit('error', hetGio()); throw loiCsdl }))
    ca('A7 lỗi riêng của nơi gọi giữ nguyên (kể cả khi kết nối cũng đứt), vẫn đăng xuất',
        a7.loi === loiCsdl && a7b.loi === loiCsdl && thoat7 === 1, [ke(a7), ke(a7b)])

    const saiMk = Object.assign(new Error('Command failed'), { authenticationFailed: true })
    datGia(c => { c.connect = async () => { throw saiMk } })
    const a8 = await ketCuc(withImap(HOP, async () => 'không tới đây'))
    const dongNgay = KhachGia.cuoi.daDong
    let muon8: any = null
    try { KhachGia.cuoi.emit('error', hetGio()) } catch (e) { muon8 = e }
    ca("A8 đăng nhập hỏng ⇒ ném lỗi đăng nhập như cũ, đóng socket NGAY (để mở là hết giờ lại phát 'error')",
        a8.loi === saiMk && laLoiDangNhap(a8.loi) && dongNgay && muon8 === null, [ke(a8), { dongNgay }])
    ca('A9 câu báo người dùng: hết giờ / bị ngắt KHÔNG bị đọc thành sai mật khẩu',
        /không trả lời kịp/.test(moTaLoiHopThu(a1.loi, HOP)) && /ngắt kết nối/.test(moTaLoiHopThu(a4.loi, HOP))
        && !laLoiDangNhap(a1.loi) && !laLoiDangNhap(a4.loi), [moTaLoiHopThu(a1.loi, HOP), moTaLoiHopThu(a4.loi, HOP)])

    const truoc = nhatKy.length
    datGia()
    await ketCuc(withImap(HOP, async c => {
        c.emit('error', Object.assign(new Error(`đứt khi đọc hộp ${HOP.user}\n(lần 1)`), { code: 'ECONNRESET' }))
    }))
    const dong = nhatKy.slice(truoc)
    ca('A10 nhật ký: một dòng có thẻ + mã + câu lỗi, địa chỉ email bị che', dong.length === 1 && !dong[0].includes('@')
        && /^\[IMAP\] .*ECONNRESET: đứt khi đọc hộp <email> \(lần 1\)$/.test(dong[0]), dong)
}

// ═══ B. imapflow thật + máy chủ IMAP giả ════════════════════════════════════════════════════════════════════════════
type Kich = Record<string, 'im' | 'dong' | 'sai'>
/** Máy chủ IMAP tối giản, ba thư. `kich` = lệnh nào thì im lặng / đóng kết nối / từ chối. */
function mayChuGia(kich: Kich): Promise<number> {
    return new Promise(ok => {
        const sv = net.createServer(s => {
            s.on('error', () => { })
            s.write('* OK [CAPABILITY IMAP4rev1] may gia\r\n')
            let dem = ''
            s.on('data', d => {
                dem += d.toString('latin1')
                for (let i = dem.indexOf('\r\n'); i >= 0; i = dem.indexOf('\r\n')) {
                    const tu = dem.slice(0, i).split(' '); dem = dem.slice(i + 2)
                    const lenh = (/^uid$/i.test(tu[1]) ? `UID ${tu[2]}` : String(tu[1])).toUpperCase()
                    const viec = kich[lenh]
                    if (viec === 'im') continue
                    if (viec === 'dong') { s.end(); return }
                    if (viec === 'sai') { s.write(`${tu[0]} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n`); continue }
                    if (lenh === 'CAPABILITY') s.write('* CAPABILITY IMAP4rev1\r\n')
                    if (lenh === 'NAMESPACE') s.write('* NAMESPACE (("" "/")) NIL NIL\r\n')
                    if (lenh === 'LIST') s.write('* LIST (\\HasNoChildren) "/" "INBOX"\r\n')
                    if (lenh === 'EXAMINE') s.write('* 3 EXISTS\r\n* FLAGS (\\Seen)\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT 4] ok\r\n')
                    if (lenh === 'UID SEARCH') s.write('* SEARCH 1 2 3\r\n')
                    if (lenh === 'UID FETCH') {
                        const than = `Subject: thu ${tu[3]}\r\n\r\nnoi dung\r\n`
                        s.write(`* ${tu[3]} FETCH (UID ${tu[3]} BODY[] {${than.length}}\r\n${than})\r\n`)
                    }
                    if (lenh === 'LOGOUT') s.write('* BYE\r\n')
                    s.write(`${tu[0]} OK xong\r\n`)
                    if (lenh === 'LOGOUT') s.end()
                }
            })
        }).listen(0, '127.0.0.1', () => ok((sv.address() as net.AddressInfo).port))
    })
}
/** Viết đúng kiểu các lượt quét thật (`|| []`, thiếu nội dung thì bỏ qua) ⇒ đứt mà không ai ném là ra "ít thư" trong im lặng. */
const docThu = (nghi = 0) => async (c: any): Promise<number> => {
    const lock = await c.getMailboxLock('INBOX', { readOnly: true })
    try {
        let n = 0
        for (const uid of (await c.search({ since: new Date(Date.now() - NGAY) }, { uid: true })) || []) {
            const m = await c.fetchOne(String(uid), { source: true }, { uid: true })
            if (!m?.source) continue
            n++
            if (nghi) await ngu(nghi)
        }
        return n
    } finally { lock.release() }
}
const MAY: Record<string, { cong: number; han: number; khach?: any }> = {}
/** imapflow thật, chỉ đổi địa chỉ sang máy chủ giả (không TLS) và rút ngắn hạn im lặng. */
const datThat = () => {
    goiImap.ImapFlow = class extends ImapThat {
        constructor(o: any) {
            const m = MAY[o.auth.user]
            super({ ...o, host: '127.0.0.1', port: m.cong, secure: false, doSTARTTLS: false, socketTimeout: m.han })
            m.khach = this
        }
    }
}
async function thuThat(ten: string, kich: Kich, han: number, nghi = 0) {
    const user = `${ten}@vi-du.test`
    MAY[user] = { cong: await mayChuGia(kich), han }
    return { k: await ketCuc(withImap({ user, pass: MAT_KHAU }, docThu(nghi))), khach: MAY[user].khach }
}

async function phanB() {
    console.log('\nB. imapflow thật + máy chủ IMAP giả (127.0.0.1)')
    datThat()
    const [doc, tim, ngat, nghi, sai, vao, mo, tron] = await Promise.all([
        thuThat('im-doc', { 'UID FETCH': 'im' }, 400),
        thuThat('im-tim', { 'UID SEARCH': 'im' }, 400),
        thuThat('ngat-tim', { 'UID SEARCH': 'dong' }, 20_000),
        thuThat('nghi-lau', {}, 400, 1000),
        thuThat('sai-mk', { LOGIN: 'sai' }, 20_000),
        thuThat('im-vao', { LOGIN: 'im' }, 400),
        thuThat('im-mo', { EXAMINE: 'im' }, 400),
        thuThat('tron', {}, 20_000),
    ])
    ca('B1 im lặng lúc tải thư ⇒ ném Socket timeout', laHetGio(doc.k), ke(doc.k))
    ca('B2 im lặng lúc tìm thư ⇒ ném Socket timeout (imapflow trả false)', laHetGio(tim.k), ke(tim.k))
    ca('B3 máy chủ đóng kết nối lúc tìm thư ⇒ ném "ngắt kết nối giữa chừng"', laBiNgat(ngat.k), ke(ngat.k))
    ca('B4 nghỉ giữa hai lệnh lâu hơn hạn im lặng ⇒ ném Socket timeout (không bỏ rơi các thư sau)', laHetGio(nghi.k), ke(nghi.k))
    ca('B5 sai mật khẩu ⇒ lỗi đăng nhập, socket đóng ngay', !sai.k.ok && laLoiDangNhap(sai.k.loi) && !sai.khach.socket && !sai.khach.usable, ke(sai.k))
    ca('B6 im lặng lúc đăng nhập ⇒ ném, không treo', !vao.k.ok && vao.k.loi?.code === 'ETIMEOUT', ke(vao.k))
    ca('B7 im lặng lúc mở hộp ⇒ ném Socket timeout', laHetGio(mo.k), ke(mo.k))
    ca('B8 bình thường ⇒ đọc đủ 3 thư', tron.k.ok && tron.k.kq === 3, ke(tron.k))
    await ngu(300)                                                          // 'error' tới muộn (B6) mà không ai nghe thì lộ ở E1
}

// ═══ C. Tiến trình con: cách cũ sập, withImap sống ══════════════════════════════════════════════════════════════════
async function tienTrinhCon(kieu: string) {
    const user = 'con@vi-du.test'
    MAY[user] = { cong: await mayChuGia({ 'UID FETCH': 'im' }), han: 1000 }
    datThat()
    try {
        if (kieu === 'cu') {                                                // nguyên cách viết trước 18/12/2026
            const client = new goiImap.ImapFlow({ auth: { user, pass: MAT_KHAU }, logger: false })
            await client.connect()
            try { await docThu()(client) } finally { await client.logout().catch(() => { }) }
        } else await withImap({ user, pass: MAT_KHAU }, docThu())
    } catch (e: any) { console.log(`DA BAT ${e?.code}`) }
    await ngu(300)
    console.log('CON SONG')
    process.exit(0)
}
const chayCon = (kieu: string) => new Promise<{ ma: number | null; ra: string }>(xong => {
    const p = fork(__filename, ['--con', kieu], { silent: true })
    let ra = ''
    p.stdout!.on('data', d => { ra += d })
    p.stderr!.on('data', d => { ra += d })
    p.on('close', ma => xong({ ma, ra }))
})

async function phanC() {
    console.log('\nC. Tiến trình con (không có bộ bắt lỗi chung, như máy chủ API)')
    const [cu, moi] = await Promise.all([chayCon('cu'), chayCon('moi')])
    ca("C1 cách viết CŨ (không nghe 'error') ⇒ sập đúng kiểu đã gặp — bài thử bắt được lỗi thật",
        cu.ma !== 0 && /Unhandled 'error' event/.test(cu.ra) && /Socket timeout/.test(cu.ra) && !/CON SONG/.test(cu.ra), { ma: cu.ma, ra: cu.ra.slice(-400) })
    ca('C2 withImap, cùng tình huống ⇒ bắt được lỗi, tiến trình sống', moi.ma === 0 && /DA BAT ETIMEOUT[\s\S]*CON SONG/.test(moi.ra), { ma: moi.ma, ra: moi.ra.slice(-400) })
}

// ═══ D. Nơi gọi ═════════════════════════════════════════════════════════════════════════════════════════════════════
/** Cửa hàng giả tối thiểu cho quetHoaDonXmlEmail: hai hộp thư, bảng lượt quét giữ trong bộ nhớ. */
function cuaHangGia(emails: string[]) {
    const luot: any[] = []
    const mailboxConfig = ghiDanhSachHopThu(emails.map(user => ({ id: idHopThu(user), user, pass: MAT_KHAU, addedAt: null })))
    const prisma: any = {
        __schema: 'thu_imap',
        storeSettings: { findUnique: async () => ({ mailboxConfig, taxCode: null }) },
        eInvoiceConfig: { findFirst: async () => null },
        $queryRawUnsafe: async (sql: string) => {
            if (/current_schema/.test(sql)) return [{ s: 'thu_imap' }]
            if (/to_regclass/.test(sql)) return [{ co: true }]
            if (/INSERT INTO "HoaDonEmailLuotQuet"/.test(sql)) { luot.push({ id: `l${luot.length + 1}` }); return [{ id: `l${luot.length}` }] }
            if (/FROM "HoaDonEmailLuotQuet" l/.test(sql)) return []
            throw new Error(`bộ giả chưa biết câu hỏi: ${sql.slice(0, 80)}`)
        },
        $executeRawUnsafe: async (sql: string, ...a: any[]) => {
            if (/^\s*(CREATE|ALTER)/.test(sql)) return 0
            const l = luot.find(x => x.id === a[0])
            const tt = sql.match(/UPDATE "HoaDonEmailLuotQuet" SET "trangThai" = '(\w+)'/)?.[1]
            if (!l || !tt) throw new Error(`bộ giả chưa biết lệnh ghi: ${sql.slice(0, 80)}`)
            Object.assign(l, { trangThai: tt, taiKhoan: tt === 'xong' ? JSON.parse(a[10]) : null })
            return 1
        },
    }
    return { prisma, luot }
}

async function phanD() {
    console.log('\nD. Nơi gọi')
    const DUT = 'dut@vi-du.test', TOT = 'tot@vi-du.test'
    const mo: any[] = []                                                    // mọi cấu hình đã dùng để mở kết nối
    datGia(c => {
        mo.push(c.options)
        if (c.options.auth.user === DUT) { const cu = c.search.bind(c); c.search = async () => { sau(10, () => c.emit('error', hetGio())); return cu() } }
        else c.search = async () => []
    })
    const { prisma, luot } = cuaHangGia([DUT, TOT])
    const d1 = await ketCuc(quetHoaDonXmlEmail(prisma, { cheDo: 'tu-dong' }))
    const tk = luot[0]?.taiKhoan || {}
    ca("D1 quét hoá đơn XML: hộp đứt lúc tìm thư ⇒ ghi 'loi' (mốc đứng yên, đêm sau đọc bù), hộp còn lại vẫn xong",
        d1.ok && tk[idHopThu(DUT)] === 'loi' && tk[idHopThu(TOT)] === 'xong' && luot[0].trangThai === 'xong'
        && /không trả lời kịp/.test(d1.kq.hopThu[0].loi) && !d1.kq.hopThu[1].loi, [ke(d1), luot])
    const d2 = await ketCuc(quetHoaDonTikTokEmail(prisma, { cheDo: 'tu-dong' }))
    ca('D2 lượt tự động 23:00 (XML + hoá đơn TikTok) mở hộp với hạn im lặng 5 phút — chạy nền, CPU có lúc bị cắt', mo.length === 4
        && HAN_IM_LANG_DAI === 300_000 && mo.every(o => o.socketTimeout === HAN_IM_LANG_DAI)
        && d2.ok && /không trả lời kịp/.test(d2.kq.hopThu[0].loi) && !d2.kq.hopThu[1].loi, [mo.map(o => o.socketTimeout), ke(d2)])
    mo.length = 0
    await ketCuc(quetHoaDonXmlEmail(prisma, { cheDo: 'tay' }))
    await ketCuc(quetHoaDonTikTokEmail(prisma, { cheDo: 'tay' }))
    ca('D3 người dùng bấm quét ⇒ giữ hạn 30 giây', mo.length === 4 && mo.every(o => o.socketTimeout === 30_000), mo.map(o => o.socketTimeout))
    ca('D4 cấu hình mở: 993 có TLS, tắt nhật ký của imapflow (nó ghi cả địa chỉ email)',
        mo.every(o => o.port === 993 && o.secure === true && o.logger === false && o.host === 'imap.gmail.com' && o.auth.pass === MAT_KHAU), mo.length)

    const gui = new Date(Date.now() - 2 * NGAY)
    const cho = [
        { id: 'log1', email: 'khach1@vi-du.test', subject: 'Báo giá', messageId: '<ma-1@vi-du.test>', sentAt: gui },
        { id: 'log2', email: 'khach2@vi-du.test', subject: 'Chào hàng', messageId: null, sentAt: gui },
    ]
    const smtp = { host: 'smtp.vi-du.test', port: 587, user: 'ban@vi-du.test', pass: MAT_KHAU }
    const thu = (tu: string, subject: string, inReplyTo = '') => ({ envelope: { from: [{ address: tu }], subject, inReplyTo, date: new Date() } })
    let dut = false
    mo.length = 0
    datGia(c => {
        mo.push(c.options)
        c.fetch = () => (async function* () {
            yield thu('Khach1@vi-du.test', 'Cảm ơn', '<ma-1@vi-du.test>')
            if (dut) { c.emit('error', hetGio()); return }                  // đứt giữa chừng, thư viện kết thúc êm
            yield thu('khach2@vi-du.test', 'Re: Chào hàng')
            yield thu('la@vi-du.test', 'Re: Chào hàng')
        })()
    })
    const d5 = await ketCuc(scanRepliesViaImap(smtp, cho))
    ca('D5 quét thư trả lời CRM: khớp như cũ; mở imap.<máy chủ SMTP>, hạn 5 phút', d5.ok && d5.kq.map((h: any) => h.logId).join() === 'log1,log2'
        && mo.length === 1 && mo[0].host === 'imap.vi-du.test' && mo[0].socketTimeout === HAN_IM_LANG_DAI, [ke(d5), mo[0]?.host])
    dut = true
    const d6 = await ketCuc(scanRepliesViaImap(smtp, cho))
    ca('D6 … đứt giữa chừng ⇒ ném cho nơi gọi bắt', laHetGio(d6), ke(d6))
}

// ═══ E. Soát mã nguồn ═══════════════════════════════════════════════════════════════════════════════════════════════
const TEP_CUA = 'src/lib/hopThuImap.ts'
interface Cham { dong: number; tao: boolean; ham: string }
/** Chỗ chạm imapflow lúc CHẠY: tạo client, hoặc nạp gói. Bỏ qua chú thích, chuỗi, `import type`, `typeof import('imapflow')`. */
function soatImapflow(ma: string): Cham[] {
    const sf = ts.createSourceFile('x.ts', ma, ts.ScriptTarget.Latest, true)
    const ra: Cham[] = []
    const laGoi = (n?: ts.Node) => !!n && ts.isStringLiteralLike(n) && /^imapflow(\/|$)/.test(n.text)
    const di = (n: ts.Node, ham: string): void => {
        if (ts.isFunctionDeclaration(n) && n.name) ham = n.name.text
        const ghi = (tao: boolean) => ra.push({ dong: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, tao, ham })
        if (ts.isNewExpression(n)) {
            const t = n.expression
            if ((ts.isIdentifier(t) ? t.text : ts.isPropertyAccessExpression(t) ? t.name.text : '') === 'ImapFlow') ghi(true)
        } else if (ts.isImportDeclaration(n) && laGoi(n.moduleSpecifier)) {
            const c = n.importClause, ten = c?.namedBindings
            const chiKieu = !!c && (c.isTypeOnly || (!c.name && !!ten && ts.isNamedImports(ten) && ten.elements.every(e => e.isTypeOnly)))
            if (!chiKieu) ghi(false)
        } else if (ts.isExportDeclaration(n) && !n.isTypeOnly && laGoi(n.moduleSpecifier)) ghi(false)
        else if (ts.isImportEqualsDeclaration(n) && !n.isTypeOnly && ts.isExternalModuleReference(n.moduleReference) && laGoi(n.moduleReference.expression)) ghi(false)
        else if (ts.isCallExpression(n) && laGoi(n.arguments[0])
            && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === 'require'))) ghi(false)
        ts.forEachChild(n, x => di(x, ham))
    }
    di(sf, '')
    return ra
}
const PHAI_KEU = [
    `import { ImapFlow } from 'imapflow'\nconst c = new ImapFlow({} as any)`,
    `const { ImapFlow } = require('imapflow') as typeof import('imapflow')`,
    `const { ImapFlow: K } = require('imapflow')\nnew K({})`,
    `async function f() { const m = await import('imapflow'); return new m.ImapFlow({}) }`,
    `import * as thu from 'imapflow'\nnew thu.ImapFlow({})`,
    `import goi = require('imapflow')`,
    `export { ImapFlow } from 'imapflow'`,
    `function tao(ImapFlow: any) { return new ImapFlow({}) }`,
]
const PHAI_IM = [
    `// new ImapFlow({})\n/* const { ImapFlow } = require('imapflow') */`,
    `import type { ImapFlow } from 'imapflow'\nlet x: ImapFlow | null = null`,
    `import { type ImapFlowOptions } from 'imapflow'`,
    `type Goi = typeof import('imapflow')`,
    `const s = "new ImapFlow({})", t = 'imapflow'`,
    `import { withImap } from '../lib/hopThuImap'\nwithImap({} as any, async c => c.search({}))`,
]
function tepNguon(thuMuc: string): string[] {
    return fs.readdirSync(path.join(GOC, thuMuc), { withFileTypes: true }).flatMap(d => {
        const t = `${thuMuc}/${d.name}`
        if (d.isDirectory()) return t === 'src/generated' ? [] : tepNguon(t)
        return /\.[cm]?[jt]sx?$/.test(d.name) ? [t] : []
    })
}

function phanE() {
    console.log('\nE. Soát mã nguồn + tổng kết')
    ca('E1 cả lượt thử không lỗi nào lọt ra ngoài try/catch (ở máy chủ API là sập)', lotRa.length === 0, lotRa)
    ca('E2 nhật ký của mọi ca trên: chỉ dòng [IMAP], không có email / mật khẩu', nhatKy.length >= 8
        && nhatKy.every(d => d.startsWith('[IMAP] ') && !d.includes('@') && !d.includes(MAT_KHAU)), nhatKy)
    const sot = PHAI_KEU.filter(m => soatImapflow(m).length === 0), oan = PHAI_IM.filter(m => soatImapflow(m).length > 0)
    ca(`E3 bộ soát tự kiểm: ${PHAI_KEU.length} đoạn phải kêu, ${PHAI_IM.length} đoạn phải im`, !sot.length && !oan.length, { sot, oan })

    const tep = tepNguon('src')
    const ngoai = tep.filter(t => t !== TEP_CUA).flatMap(t => {
        const ma = fs.readFileSync(path.join(GOC, t), 'utf8')
        return /imapflow/i.test(ma) ? soatImapflow(ma).map(c => `${t}:${c.dong}`) : []
    })
    ca(`E4 ${tep.length} tệp trong src: không tệp nào tự mở ImapFlow — phải gọi withImap (${TEP_CUA})`, tep.length > 300 && ngoai.length === 0, ngoai)
    const cua = soatImapflow(fs.readFileSync(path.join(GOC, TEP_CUA), 'utf8'))
    ca(`E5 ${TEP_CUA}: đúng MỘT chỗ tạo client, nằm trong withImap`, cua.filter(c => c.tao).length === 1 && cua.every(c => c.ham === 'withImap'), cua)
    const pkg = JSON.parse(fs.readFileSync(path.join(GOC, 'package.json'), 'utf8'))
    ca('E6 có trong check:all', String(pkg.scripts['check:all-goc']).split('&&').some(x => x.trim() === 'npm run check:imap-khong-sap')
        && /check-imap-khong-sap\.ts/.test(String(pkg.scripts['check:imap-khong-sap'])))
}

/** Lỗi không ai bắt: ở máy chủ API là sập. Ở đây ghi lại thay vì chết ngang, để báo được ca nào hỏng (E1). */
const lotRa: string[] = []
const nhatKy: string[] = []
async function main() {
    process.on('uncaughtException', e => lotRa.push(String(e?.stack || e).split('\n').slice(0, 2).join(' ')))
    process.on('unhandledRejection', (e: any) => lotRa.push(`reject: ${e?.message || e}`))
    console.warn = (...a: any[]) => { nhatKy.push(a.map(String).join(' ')) }
    await phanA()
    await phanB()
    await phanC()
    await phanD()
    phanE()
    console.log(`\n${dat}/${dat + hong} ca đạt`)
    process.exit(hong ? 1 : 0)
}
if (process.argv[2] === '--con') void tienTrinhCon(process.argv[3])
else main().catch(e => { console.error(e); process.exit(1) })
