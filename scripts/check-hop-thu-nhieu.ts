/**
 * check-hop-thu-nhieu — HỘP THƯ NHIỀU TÀI KHOẢN (06/12/2026, chủ shop: «phần hộp thư có thể kết nối nhiều mail cùng lúc»).
 * Chạy: npm run check:hop-thu-nhieu
 *
 *  A. Hàm thuần lib/hopThuImap: đọc cấu hình DẠNG CŨ (một hộp, đang chạy trên prod) và dạng mới, ghi lại, thêm / thay /
 *     trùng địa chỉ / trần số hộp; nhận lỗi đăng nhập; mốc quét XML từng hộp (mocQuetCuaHopThu); gộp thư nhiều hộp.
 *  B. Đọc–sửa–ghi chống hai lần bấm cùng lúc (so-rồi-đổi) + đọc HỎNG thì không ghi đè danh sách đang có.
 *  C. HTTP thật qua Express (đăng nhập giả) + máy IMAP giả: quyền từng route; thêm hộp (sai mật khẩu ⇒ không lưu);
 *     trang CŨ (không ?account) vẫn chạy trên hộp ĐẦU; "Tất cả hộp thư" gộp mới → cũ, hộp hỏng đứng riêng không làm trống
 *     trang; tìm kiếm cộng số khớp; đọc một thư theo hộp; gỡ từng hộp; gỡ hết ⇒ cột về NULL; trần 10 hộp.
 *  D. Lượt quét hoá đơn XML: mỗi hộp một mốc; hộp hỏng không làm hỏng lượt nhưng mốc của nó đứng yên; hỏng hết ⇒ lượt lỗi
 *     + mang danh sách hộp hỏng cho cron báo tin.
 *  G. Hoá đơn nằm trong thân thư (không kèm XML): khoảng ngày, chạy thử không ghi, chỉ ghi khoá đã chọn, không trùng, đọc sổ hỏng
 *     thì không tạo, quá trần thì báo.
 *  E. Soát văn bản: route được gắn, cron báo hộp hỏng, có trong check:all.
 *
 * Không gọi mạng ngoài 127.0.0.1, không đụng CSDL, không mở hộp thư thật nào.
 */
import fs from 'fs'
import path from 'path'
import express from 'express'
import type { AddressInfo } from 'net'
import {
    docDanhSachHopThu, ghiDanhSachHopThu, themHopThu, idHopThu, imapHostOf, laLoiDangNhap, moTaLoiHopThu,
    suaDanhSachHopThu, voiHanGio, __datImapGia, TOI_DA_HOP_THU, type HopThu,
} from '../src/lib/hopThuImap'
import router, { gopHopThu } from '../src/routes/mailbox'
import { mocQuetCuaHopThu, quetHoaDonXmlEmail, gomNguonThu } from '../src/services/hoaDonXmlEmail'
import { quetHoaDonThanThu, TOI_DA_THU_HOA_DON } from '../src/services/hoaDonThanThu'
import { authMiddleware } from '../src/middleware/auth'

let dat = 0, hong = 0
function ca(ten: string, dung: boolean, them: any = '') {
    if (dung) { dat++; console.log(`  ✓ ${ten}`) } else {
        hong++
        console.log(`  ✗ ${ten}${them !== '' ? ` — ${typeof them === 'string' ? them : JSON.stringify(them)}` : ''}`)
    }
}
const doc = (tep: string) => fs.readFileSync(path.resolve(__dirname, '..', tep), 'utf8')
const NGAY = 86400_000

// ═══ A. Hàm thuần ═══════════════════════════════════════════════════════════════════════════════════════════════════
function phanA() {
    console.log('\nA. Hàm thuần')
    const cu = JSON.stringify({ user: 'Shop@Gmail.com', pass: 'abcdabcdabcdabcd' })
    const dsCu = docDanhSachHopThu(cu)
    ca('A1 cấu hình CŨ (một hộp) đọc thành MỘT hộp, addedAt null, id = sha256(email thường)[:12]',
        dsCu.length === 1 && dsCu[0].user === 'Shop@Gmail.com' && dsCu[0].addedAt === null && dsCu[0].id === idHopThu('shop@gmail.com')
        && /^[0-9a-f]{12}$/.test(dsCu[0].id), dsCu)
    ca('A2 id không chứa địa chỉ email (trang gửi ?account=<id> — email không lên URL / nhật ký)', !dsCu[0].id.includes('@') && !dsCu[0].id.includes('shop'))
    ca('A3 rỗng / null / chuỗi hỏng / mảng / thiếu mật khẩu ⇒ []',
        [null, undefined, '', '{hong', '[]', '[{"user":"a@b","pass":"x"}]', '{"user":"a@b"}', '{"v":2,"accounts":"x"}', 'null', '7']
            .every(x => docDanhSachHopThu(x as any).length === 0))
    const v2 = JSON.stringify({ v: 2, accounts: [
        { id: 'sai-id', user: 'a@x.vn', pass: 'p1', host: ' imap.x.vn ', addedAt: '2026-12-06T10:00:00.000Z' },
        { user: 'A@X.vn', pass: 'p2' },                                  // trùng địa chỉ ⇒ bỏ dòng sau
        { user: 'b@gmail.com', pass: 'p3', addedAt: null },
        { user: '', pass: 'p4' },                                        // hỏng ⇒ bỏ
    ] })
    const ds2 = docDanhSachHopThu(v2)
    ca('A4 dạng mới: id luôn tính LẠI từ email (bỏ id ghi sẵn), trùng địa chỉ giữ dòng đầu, host được cắt khoảng trắng, dòng hỏng bị bỏ',
        ds2.length === 2 && ds2[0].id === idHopThu('a@x.vn') && ds2[0].pass === 'p1' && ds2[0].host === 'imap.x.vn'
        && ds2[0].addedAt === '2026-12-06T10:00:00.000Z' && ds2[1].user === 'b@gmail.com' && ds2[1].addedAt === null, ds2)
    ca('A5 ghi: rỗng ⇒ NULL (cron coi khác rỗng = đã gắn); có ⇒ {v:2, accounts} đọc lại y nguyên',
        ghiDanhSachHopThu([]) === null && JSON.stringify(docDanhSachHopThu(ghiDanhSachHopThu(ds2))) === JSON.stringify(ds2))
    ca('A6 ghi không mang trường lạ', !String(ghiDanhSachHopThu(ds2)).includes('sai-id'))

    const luc = new Date('2026-12-06T12:00:00.000Z')
    const t1 = themHopThu(dsCu, { user: 'thu2@gmail.com', pass: 'q' }, { luc })
    ca('A7 thêm hộp mới: nối CUỐI, addedAt = lúc thêm, hộp cũ giữ nguyên', t1.length === 2 && t1[0].id === dsCu[0].id && t1[0].addedAt === null
        && t1[1].user === 'thu2@gmail.com' && t1[1].addedAt === luc.toISOString(), t1)
    const t2 = themHopThu(t1, { user: 'SHOP@gmail.com ', pass: 'moi' }, { luc })
    ca('A8 thêm lại ĐÚNG địa chỉ đã gắn (khác hoa/thường) ⇒ chỉ đổi mật khẩu, GIỮ addedAt null (không thành "mới gắn" ⇒ không quét lại 30 ngày)',
        t2.length === 2 && t2[0].pass === 'moi' && t2[0].addedAt === null && t2[0].id === dsCu[0].id, t2)
    const t3 = themHopThu(t2, { user: 'khac@gmail.com', pass: 'k' }, { thay: t2[1].id, luc })
    ca('A9 «Kết nối lại» một hộp bằng địa chỉ KHÁC ⇒ thay đúng chỗ, hộp mới có addedAt mới', t3.length === 2 && t3[1].user === 'khac@gmail.com'
        && t3[1].addedAt === luc.toISOString() && t3[0].id === idHopThu('shop@gmail.com') && t3[0].addedAt === null, t3)
    const t4 = themHopThu(t3, { user: 'shop@gmail.com', pass: 'z' }, { thay: t3[1].id, luc })
    ca('A10 đổi hộp B sang địa chỉ của hộp A đã có ⇒ không để một địa chỉ hai dòng, GIỮ addedAt của A (không thành "mới gắn")',
        t4.length === 1 && t4[0].pass === 'z' && t4[0].id === idHopThu('shop@gmail.com') && t4[0].addedAt === null, t4)
    let du: HopThu[] = []
    for (let i = 0; i < TOI_DA_HOP_THU; i++) du = themHopThu(du, { user: `h${i}@gmail.com`, pass: 'x' }, { luc })
    let nem: any = null
    try { themHopThu(du, { user: 'thua@gmail.com', pass: 'x' }) } catch (e) { nem = e }
    ca(`A11 quá trần ${TOI_DA_HOP_THU} hộp ⇒ ném 400; cập nhật hộp đã có khi đủ trần vẫn được`,
        nem?.status === 400 && /gỡ bớt/.test(String(nem?.message)) && themHopThu(du, { user: 'h3@gmail.com', pass: 'y' }).length === TOI_DA_HOP_THU)
    ca('A12 máy chủ IMAP: trống ⇒ imap.gmail.com, smtp.* ⇒ imap.*', imapHostOf({ user: 'a', pass: 'b' }) === 'imap.gmail.com'
        && imapHostOf({ user: 'a', pass: 'b', host: 'smtp.zoho.com' }) === 'imap.zoho.com' && imapHostOf({ user: 'a', pass: 'b', host: 'mail.x.vn' }) === 'mail.x.vn')
    ca('A13 nhận lỗi đăng nhập: cờ authenticationFailed của imapflow / chữ "Invalid credentials"; lỗi mạng thì KHÔNG',
        laLoiDangNhap(Object.assign(new Error('Command failed'), { authenticationFailed: true }))
        && laLoiDangNhap(Object.assign(new Error('Command failed'), { response: '[AUTHENTICATIONFAILED] Invalid credentials (Failure)' }))
        && !laLoiDangNhap(new Error('connect ETIMEDOUT 1.2.3.4:993')) && !laLoiDangNhap(new Error('getaddrinfo ENOTFOUND imap.sai.vn')))
    ca('A14 câu báo: Gmail ⇒ dặn App Password; máy chủ khác ⇒ không nhắc Gmail; sai tên máy chủ ⇒ nói ô Máy chủ IMAP',
        /App Password/.test(moTaLoiHopThu({ authenticationFailed: true }, { user: 'a@gmail.com', pass: 'x' }))
        && !/Gmail/.test(moTaLoiHopThu({ authenticationFailed: true }, { user: 'a@x.vn', pass: 'x', host: 'mail.x.vn' }))
        && /Máy chủ IMAP/.test(moTaLoiHopThu(new Error('getaddrinfo ENOTFOUND mail.sai.vn'), { user: 'a@x.vn', pass: 'x', host: 'mail.sai.vn' })))

    // mốc quét XML từng hộp
    const bayGio = Date.parse('2026-12-06T16:00:00.000Z')
    const luot = [
        { batDau: new Date(bayGio - 1 * NGAY), taiKhoan: JSON.stringify({ [idHopThu('cu@gmail.com')]: 'xong', [idHopThu('moi@gmail.com')]: 'loi' }) },
        { batDau: new Date(bayGio - 3 * NGAY), taiKhoan: 'hỏng{' },
        { batDau: new Date(bayGio - 4 * NGAY), taiKhoan: null },
    ]
    const hopCu = { id: idHopThu('cu@gmail.com'), addedAt: null }
    const hopMoi = { id: idHopThu('moi@gmail.com'), addedAt: '2026-12-04T00:00:00.000Z' }
    ca('A15 mốc: hộp đọc được ở lượt gần nhất ⇒ lượt đó lùi 1 ngày', mocQuetCuaHopThu(hopCu, luot, bayGio).getTime() === bayGio - 2 * NGAY)
    ca('A16 mốc: hộp MỚI hỏng ở lượt gần nhất, chưa đọc được lần nào ⇒ 30 ngày (lượt CŨ không ghi hộp chỉ tính cho hộp dạng cũ)',
        mocQuetCuaHopThu(hopMoi, luot, bayGio).getTime() === bayGio - 30 * NGAY)
    ca('A17 mốc: hộp dạng cũ chỉ có lượt CŨ (NULL) ⇒ lượt đó', mocQuetCuaHopThu(hopCu, luot.slice(1), bayGio).getTime() === bayGio - 5 * NGAY)
    ca('A18 mốc: lượt quá cũ ⇒ kẹp 45 ngày', mocQuetCuaHopThu(hopCu, [{ batDau: new Date(bayGio - 90 * NGAY), taiKhoan: null }], bayGio).getTime() === bayGio - 45 * NGAY)
    ca('A19 mốc: chưa có lượt nào ⇒ 30 ngày', mocQuetCuaHopThu(hopCu, [], bayGio).getTime() === bayGio - 30 * NGAY)

    // gộp thư
    const kqA = { total: 5, unseen: 2, matched: null, searched: false, messages: [
        { uid: 5, subject: 'A5', fromName: '', fromAddress: 'x@a', date: '2026-12-06T09:00:00.000Z', seen: false, hasAttachments: false },
        { uid: 4, subject: 'A4', fromName: '', fromAddress: 'x@a', date: '2026-12-05T09:00:00.000Z', seen: true, hasAttachments: true },
    ] }
    const kqB = { total: 7, unseen: 1, matched: null, searched: false, messages: [
        { uid: 9, subject: 'B9', fromName: '', fromAddress: 'y@b', date: '2026-12-06T10:00:00.000Z', seen: false, hasAttachments: false },
        { uid: 8, subject: 'B8', fromName: '', fromAddress: 'y@b', date: '2026-12-04T10:00:00.000Z', seen: true, hasAttachments: false },
    ] }
    const g = gopHopThu([
        { h: { id: 'a', user: 'a@x' }, kq: kqA }, { h: { id: 'b', user: 'b@x' }, kq: kqB },
        { h: { id: 'c', user: 'c@x' }, loi: { error: 'Gmail từ chối', authError: true } },
    ], 3)
    ca('A20 gộp: mới → cũ qua mọi hộp, cắt đúng giới hạn, mỗi thư mang hộp của nó',
        g.messages.map(m => m.subject).join() === 'B9,A5,A4' && g.messages[0].accountId === 'b' && g.messages[1].accountEmail === 'a@x', g.messages)
    ca('A21 gộp: tổng / chưa đọc cộng hộp đọc được; hộp hỏng đứng riêng có lỗi + cờ đăng nhập; không tìm ⇒ matched null',
        g.total === 12 && g.unseen === 3 && g.matched === null && g.searched === false
        && g.accounts.length === 3 && (g.accounts[2] as any).error === 'Gmail từ chối' && (g.accounts[2] as any).authError === true && g.accounts[2].total === null, g.accounts)
    const gTim = gopHopThu([{ h: { id: 'a', user: 'a@x' }, kq: { ...kqA, matched: 40, searched: true } }, { h: { id: 'b', user: 'b@x' }, kq: { ...kqB, matched: 0, searched: true, messages: [] } }], 40)
    ca('A22 gộp khi tìm: matched = tổng số khớp các hộp', gTim.searched && gTim.matched === 40)
}

// ═══ Cửa hàng giả ═══════════════════════════════════════════════════════════════════════════════════════════════════
function chon(o: any, select?: any) {
    if (!o) return o ?? null
    if (!select) return { ...o }
    const r: any = {}
    for (const k of Object.keys(select)) if (select[k]) r[k] = o[k]
    return r
}
interface Luot { id: string; cheDo: string; batDau: Date; tuNgay: Date; trangThai: string; taiKhoan: string | null; ketQua: string | null; soThu: number }
function cuaHangGia() {
    const st = {
        row: null as null | { id: string; name: string; mailboxConfig: string | null; taxCode: string | null },
        docHong: false,
        chenNgang: null as null | (() => void),
        soLanGhi: 0,
    }
    const luot: Luot[] = []
    const prisma: any = {
        __schema: 'thu_hop_thu',
        storeSettings: {
            findUnique: async ({ select }: any) => {
                if (st.docHong) throw new Error('mất kết nối CSDL (giả)')
                return st.row ? chon(st.row, select) : null
            },
            create: async ({ data }: any) => {
                if (st.row) throw Object.assign(new Error('Unique constraint failed on the fields: (`id`)'), { code: 'P2002' })
                st.row = { taxCode: null, mailboxConfig: null, ...data }
                st.soLanGhi++
                return st.row
            },
            updateMany: async ({ where, data }: any) => {
                if (st.chenNgang) { const f = st.chenNgang; st.chenNgang = null; f() }      // người khác ghi chen giữa đọc và ghi
                if (!st.row || where.id !== st.row.id) return { count: 0 }
                if ('mailboxConfig' in where && (where.mailboxConfig ?? null) !== (st.row.mailboxConfig ?? null)) return { count: 0 }
                Object.assign(st.row, data)
                st.soLanGhi++
                return { count: 1 }
            },
        },
        user: { findUnique: async ({ where }: any) => ({ permissions: JSON.stringify(QUYEN_NGUOI[where.id] || []) }) },
        eInvoiceConfig: { findFirst: async () => null },
        $queryRawUnsafe: async (sql: string, ...a: any[]) => {
            if (/current_schema/.test(sql)) return [{ s: 'thu_hop_thu' }]
            if (/to_regclass/.test(sql)) return [{ co: true }]
            if (/INSERT INTO "HoaDonEmailLuotQuet"/.test(sql)) {
                const l: Luot = { id: `l${luot.length + 1}`, cheDo: a[0], batDau: new Date(), tuNgay: a[1], trangThai: 'dang', taiKhoan: null, ketQua: null, soThu: 0 }
                luot.push(l)
                return [{ id: l.id }]
            }
            if (/FROM "HoaDonEmailLuotQuet" l/.test(sql)) {
                return luot.filter(l => l.trangThai === 'xong' && l.cheDo !== 'chay-thu')
                    .sort((x, y) => y.batDau.getTime() - x.batDau.getTime())
                    .map(l => ({ batDau: l.batDau, taiKhoan: l.taiKhoan }))
            }
            throw new Error(`bộ giả chưa biết câu hỏi: ${sql.slice(0, 80)}`)
        },
        $executeRawUnsafe: async (sql: string, ...a: any[]) => {
            if (/^\s*(CREATE|ALTER)/.test(sql)) return 0
            if (/UPDATE "HoaDonEmailLuotQuet" SET "trangThai" = 'xong'/.test(sql)) {
                const l = luot.find(x => x.id === a[0])!
                Object.assign(l, { trangThai: 'xong', soThu: a[1], ketQua: a[9], taiKhoan: a[10] })
                return 1
            }
            if (/UPDATE "HoaDonEmailLuotQuet" SET "trangThai" = 'loi'/.test(sql)) {
                const l = luot.find(x => x.id === a[0])!
                Object.assign(l, { trangThai: 'loi', ketQua: a[1] })
                return 1
            }
            throw new Error(`bộ giả chưa biết lệnh ghi: ${sql.slice(0, 80)}`)
        },
    }
    return { st, luot, prisma }
}
const QUYEN_NGUOI: Record<string, string[]> = { chu: [], xem: ['mailbox.view'], le: ['pos'] }

// ═══ Máy IMAP giả ═══════════════════════════════════════════════════════════════════════════════════════════════════
interface ThuGia { uid: number; subject: string; fromName: string; fromAddress: string; date: string; seen: boolean; body: string; dinhKem?: boolean }
const MAY: Record<string, { pass: string; thu: ThuGia[] }> = {}
const HOI_SINCE: Record<string, string[]> = {}
const dauMime = (s: string) => `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`
function rfc822(t: ThuGia, den: string): string {
    return [
        `From: ${dauMime(t.fromName)} <${t.fromAddress}>`, `To: ${den}`, `Subject: ${dauMime(t.subject)}`,
        `Date: ${new Date(t.date).toUTCString()}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: 8bit', '', t.body, '',
    ].join('\r\n')
}
function khop(t: ThuGia, c: any): boolean {
    if (c.since && new Date(t.date).getTime() < new Date(c.since).getTime() - NGAY) return false
    if (c.before && new Date(t.date).getTime() >= new Date(c.before).getTime() + NGAY) return false
    if (c.seen === false && t.seen) return false
    if (typeof c.from === 'string' && !t.fromAddress.includes(c.from)) return false
    if (Array.isArray(c.or)) {
        const co = c.or.some((d: any) => (d.subject && t.subject.toLowerCase().includes(String(d.subject).toLowerCase()))
            || (d.from && (t.fromAddress + ' ' + t.fromName).toLowerCase().includes(String(d.from).toLowerCase()))
            || (d.body && t.body.toLowerCase().includes(String(d.body).toLowerCase())))
        if (!co) return false
    }
    return true
}
function datMayGia() {
    __datImapGia((cfg) => {
        const hop = MAY[cfg.user.toLowerCase()]
        const ds = () => (hop ? [...hop.thu].sort((a, b) => a.uid - b.uid) : [])
        const cl: any = {
            mailbox: null,
            async connect() {
                if (!hop || hop.pass !== cfg.pass) throw Object.assign(new Error('Command failed'), { authenticationFailed: true, response: '[AUTHENTICATIONFAILED] Invalid credentials (Failure)' })
            },
            async getMailboxLock() { cl.mailbox = { exists: ds().length }; return { release() { } } },
            async status() { return { unseen: ds().filter(t => !t.seen).length } },
            async search(c: any) {
                if (c.since) (HOI_SINCE[cfg.user.toLowerCase()] ||= []).push(new Date(c.since).toISOString())
                return ds().filter(t => khop(t, c)).map(t => t.uid)
            },
            fetch(range: any, _o: any, o2?: any) {
                const tat = ds()
                let chon: ThuGia[]
                if (Array.isArray(range)) chon = tat.filter(t => range.includes(t.uid))
                else if (o2?.uid) { const u = String(range).split(',').map(Number); chon = tat.filter(t => u.includes(t.uid)) }
                else { const tu = Number(String(range).split(':')[0]); chon = tat.slice(tu - 1) }
                return (async function* () {
                    for (const t of chon) yield {
                        uid: t.uid, size: 1000,
                        envelope: { subject: t.subject, from: [{ name: t.fromName, address: t.fromAddress }], date: new Date(t.date) },
                        flags: new Set(t.seen ? ['\\Seen'] : []), internalDate: new Date(t.date),
                        bodyStructure: t.dinhKem
                            ? { type: 'multipart/mixed', childNodes: [{ type: 'text/plain' }, { type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: 'hd.pdf' } }] }
                            : { type: 'text/plain' },
                    }
                })()
            },
            async fetchOne(uid: string) {
                const t = ds().find(x => x.uid === Number(uid))
                return t ? { uid: t.uid, source: Buffer.from(rfc822(t, cfg.user), 'utf8') } : null
            },
            async logout() { },
        }
        return cl
    })
}

/** Sổ chi giả gắn vào prisma giả: Expense + ba câu hỏi chống trùng (Expense / ImportReceipt / hàng đợi XML). */
function ganSoChi(prisma: any) {
    const so = { chi: [] as any[], nhap: [] as any[], docHong: false, hangDoi: [] as { khoa: string; kyHieu?: string; invoiceDate?: Date }[] }
    const goc = prisma.$queryRawUnsafe
    prisma.$queryRawUnsafe = async (sql: string, ...a: any[]) => {
        if (/FROM "Expense"/.test(sql)) {
            if (so.docHong) throw new Error('mất kết nối CSDL (giả)')
            return so.chi.filter(e => e.status !== 'cancelled' && e.supplierTaxCode === a[0] && String(e.invoiceNo).replace(/^0+/, '') === a[1])
        }
        if (/FROM "ImportReceipt"/.test(sql)) return so.nhap.filter(r => String(r.vatInvoiceNo).replace(/^0+/, '') === a[0])
        if (/SELECT "kyHieu", "invoiceDate" FROM "HoaDonEmailXml"/.test(sql)) return so.hangDoi.filter(h => h.khoa === `${a[0]}|${a[1]}`)
        return goc(sql, ...a)
    }
    prisma.expense = {
        findMany: async ({ where }: any) => so.chi.filter(e => where.sourceRef.in.includes(e.sourceRef)).map(e => ({ sourceRef: e.sourceRef })),
        create: async ({ data }: any) => { so.chi.push({ ...data }); return data },
    }
    return so
}
const thuHoaDon = (uid: number, so: string, ngay: string, tien: string): ThuGia => ({
    uid, subject: `Hóa đơn điện tử số: ${so} - CÔNG TY TNHH BAO BÌ MẪU kính gửi khách hàng`, fromName: 'HĐĐT', fromAddress: 'hd@mau.example',
    date: ngay, seen: true, body: [
        'CÔNG TY TNHH BAO BÌ MẪU, Mã số thuế 0100000001 vừa phát hành hóa đơn điện tử cho Quý khách', `Số hóa đơn: ${so}`, 'Ký hiệu hóa đơn: 1C26MAU',
        `Ngày hóa đơn: ${ngay.slice(8, 10)}/${ngay.slice(5, 7)}/${ngay.slice(0, 4)}`, `Tổng tiền thanh toán: ${tien}`, 'Tiền thuế: 8.000',
    ].join('\r\n'),
})

// ═══ B. Đọc–sửa–ghi ═════════════════════════════════════════════════════════════════════════════════════════════════
async function phanB() {
    console.log('\nB. Đọc–sửa–ghi danh sách hộp thư')
    const { st, prisma } = cuaHangGia()
    await suaDanhSachHopThu(prisma, ds => themHopThu(ds, { user: 'a@gmail.com', pass: 'x' }))
    ca('B1 chưa có dòng StoreSettings ⇒ tạo dòng, ghi dạng mới', st.row?.id === 'default' && /"v":2/.test(String(st.row?.mailboxConfig)))
    st.row!.mailboxConfig = JSON.stringify({ user: 'cu@gmail.com', pass: 'p' })          // prod hôm nay: dạng cũ
    st.chenNgang = () => { st.row!.mailboxConfig = ghiDanhSachHopThu(themHopThu(docDanhSachHopThu(st.row!.mailboxConfig), { user: 'chen@gmail.com', pass: 'c' })) }
    const ds = await suaDanhSachHopThu(prisma, d => themHopThu(d, { user: 'moi@gmail.com', pass: 'm' }))
    const sau = docDanhSachHopThu(st.row!.mailboxConfig)
    ca('B2 có người ghi chen giữa đọc và ghi ⇒ đọc lại làm lại, KHÔNG mất hộp của người kia; hộp dạng cũ giữ addedAt null',
        sau.map(h => h.user).join() === 'cu@gmail.com,chen@gmail.com,moi@gmail.com' && sau[0].addedAt === null && ds.length === 3, sau.map(h => h.user))
    const truoc = st.row!.mailboxConfig
    st.docHong = true
    let loi: any = null
    try { await suaDanhSachHopThu(prisma, d => themHopThu(d, { user: 'x@gmail.com', pass: 'x' })) } catch (e) { loi = e }
    st.docHong = false
    ca('B3 đọc HỎNG ⇒ ném, KHÔNG ghi đè danh sách đang có bằng danh sách rỗng', !!loi && st.row!.mailboxConfig === truoc)
    let hongMai = 0
    const p2: any = { storeSettings: { findUnique: async () => ({ mailboxConfig: null }), updateMany: async () => { hongMai++; return { count: 0 } } } }
    let loi2: any = null
    try { await suaDanhSachHopThu(p2, d => d) } catch (e) { loi2 = e }
    ca('B4 cứ bị chen mãi ⇒ dừng sau vài lần, báo 409 (không lặp vô hạn)', loi2?.status === 409 && hongMai === 4, { hongMai })
    const v = await voiHanGio(new Promise(r => setTimeout(() => r('kip'), 5)), 1000, 'thử')
    let quaHan: any = null
    try { await voiHanGio(new Promise(r => setTimeout(r, 500)), 20, 'Đọc a@b') } catch (e) { quaHan = e }
    ca('B5 hạn giờ một hộp: kịp ⇒ kết quả; quá ⇒ ném có tên việc', v === 'kip' && /Đọc a@b quá/.test(String(quaHan?.message)))
}

// ═══ C. HTTP ════════════════════════════════════════════════════════════════════════════════════════════════════════
async function phanC() {
    console.log('\nC. HTTP qua Express + máy IMAP giả')
    const MONG: Record<string, string[]> = {
        'GET /status': ['mailbox.view'], 'POST /connect': ['mailbox.manage'], 'DELETE /accounts/:id': ['mailbox.manage'],
        'DELETE /': ['mailbox.manage'], 'GET /messages': ['mailbox.view'], 'POST /scan-transactions': ['mailbox.manage'],
        'POST /scan-invoices': ['mailbox.manage'], 'GET /messages/:uid': ['mailbox.view'],
    }
    const tuyen: Array<{ khoa: string; stack: any[] }> = []
    for (const l of (router as any).stack) {
        if (!l.route) continue
        for (const m of Object.keys(l.route.methods)) tuyen.push({ khoa: `${m.toUpperCase()} ${l.route.path}`, stack: l.route.stack })
    }
    const saiQuyen = Object.keys(MONG).filter(k => {
        const t = tuyen.find(x => x.khoa === k)
        const q = t?.stack[1]?.handle?.quyenCan
        return !t || t.stack[0]?.handle !== authMiddleware || JSON.stringify(q) !== JSON.stringify(MONG[k])
    })
    ca('C1 route hộp thư: đăng nhập trước, xem = mailbox.view, mọi việc GHI / quét = mailbox.manage', saiQuyen.length === 0, saiQuyen)
    const iChiTiet = tuyen.findIndex(t => t.khoa === 'GET /messages/:uid')
    ca('C2 GET /messages khai trước /messages/:uid; DELETE /accounts/:id có thật', iChiTiet > tuyen.findIndex(t => t.khoa === 'GET /messages') && tuyen.some(t => t.khoa === 'DELETE /accounts/:id'))

    const { st, prisma } = cuaHangGia()
    st.row = { id: 'default', name: 'Thử', mailboxConfig: JSON.stringify({ user: 'cu@gmail.com', pass: 'pcu' }), taxCode: null }
    const authGia = (req: any, res: any, next: any) => {
        const ai = String(req.headers['x-thu-ai'] || '')
        if (!ai) return res.status(401).json({ success: false, error: 'chưa đăng nhập (bộ soát)' })
        req.user = { userId: ai, email: `${ai}@thu.local`, role: ai === 'chu' ? 'admin' : 'staff', storeSchema: 'thu_hop_thu' }
        req.storePrisma = prisma
        next()
    }
    for (const l of (router as any).stack) for (const s of l.route?.stack || []) if (s.handle === authMiddleware) s.handle = authGia
    const app = express()
    app.use(express.json())
    app.use('/api/mailbox', router)
    const sv = app.listen(0, '127.0.0.1')
    await new Promise(ok => sv.once('listening', ok))
    const cong = (sv.address() as AddressInfo).port
    const goi = async (method: string, url: string, body?: any, ai = 'chu') => {
        const r = await fetch(`http://127.0.0.1:${cong}/api/mailbox${url}`, {
            method, headers: { 'x-thu-ai': ai, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
        })
        let than: any = null
        try { than = await r.json() } catch { than = null }
        return { ma: r.status, than }
    }
    const homNay = Date.parse('2026-12-06T09:00:00.000Z')
    MAY['cu@gmail.com'] = { pass: 'pcu', thu: [
        { uid: 11, subject: 'Đơn hàng mới #1', fromName: 'Shopee', fromAddress: 'no-reply@shopee.vn', date: new Date(homNay - 3 * 3600_000).toISOString(), seen: false, body: 'mã đơn 2612AAA' },
        { uid: 12, subject: 'Báo giá vải', fromName: 'Nhà cung cấp Hưng', fromAddress: 'ncc@vai.vn', date: new Date(homNay - 26 * 3600_000).toISOString(), seen: true, body: 'gửi anh bảng giá', dinhKem: true },
    ] }
    MAY['ketoan@congty.vn'] = { pass: 'pkt', thu: [
        { uid: 3, subject: 'Hoá đơn điện tử số 99', fromName: 'MISA', fromAddress: 'hd@misa.vn', date: new Date(homNay - 1 * 3600_000).toISOString(), seen: false, body: 'hoá đơn 2612AAA' },
        { uid: 4, subject: 'Thông báo nộp thuế', fromName: 'Cục thuế', fromAddress: 'thue@gdt.gov.vn', date: new Date(homNay - 50 * 3600_000).toISOString(), seen: true, body: 'nộp thuế quý' },
    ] }
    MAY['ban@gmail.com'] = { pass: 'pban', thu: [] }
    const idCu = idHopThu('cu@gmail.com'), idKt = idHopThu('ketoan@congty.vn'), idBan = idHopThu('ban@gmail.com')
    try {
        let r = await goi('GET', '/status')
        ca('C3 cấu hình CŨ trên prod hiện thành một hộp (trang cũ vẫn đọc email = hộp đầu)', r.ma === 200 && r.than.data.configured === true
            && r.than.data.email === 'cu@gmail.com' && r.than.data.accounts.length === 1 && r.than.data.accounts[0].id === idCu
            && r.than.data.accounts[0].addedAt === null && r.than.data.maxAccounts === TOI_DA_HOP_THU, r.than)
        ca('C4 status không bao giờ trả mật khẩu', !JSON.stringify(r.than).includes('pcu'))

        const truoc = st.row!.mailboxConfig
        r = await goi('POST', '/connect', { email: 'ketoan@congty.vn', appPassword: 'sai', host: 'imap.congty.vn' })
        ca('C5 sai mật khẩu ⇒ 400 có cờ authError, câu báo máy chủ khác Gmail; KHÔNG lưu gì', r.ma === 400 && r.than.authError === true
            && /từ chối đăng nhập/.test(r.than.error) && !/App Password/.test(r.than.error) && st.row!.mailboxConfig === truoc, r.than)
        r = await goi('POST', '/connect', { email: 'ketoan@congty.vn', appPassword: 'p k t', host: 'imap.congty.vn' })
        ca('C6 thêm hộp thứ hai (mật khẩu dán kèm khoảng trắng vẫn nhận) ⇒ 2 hộp, hộp cũ đứng đầu', r.ma === 200
            && r.than.data.id === idKt && r.than.data.accounts.map((a: any) => a.email).join() === 'cu@gmail.com,ketoan@congty.vn'
            && r.than.data.imapHost === 'imap.congty.vn', r.than)
        const luuSau = docDanhSachHopThu(st.row!.mailboxConfig)
        ca('C7 lưu dạng mới, giữ hộp cũ (addedAt null, mật khẩu cũ), hộp mới có addedAt', luuSau.length === 2 && luuSau[0].pass === 'pcu'
            && luuSau[0].addedAt === null && typeof luuSau[1].addedAt === 'string' && luuSau[1].host === 'imap.congty.vn')
        r = await goi('POST', '/connect', { email: 'ban@gmail.com', appPassword: 'pban' })
        r = await goi('POST', '/connect', { email: 'x@y', appPassword: 'z', host: 'imap.x;rm' })
        ca('C8 máy chủ IMAP có ký tự lạ ⇒ 400 trước khi thử kết nối', r.ma === 400 && /Máy chủ IMAP không hợp lệ/.test(r.than.error))
        r = await goi('POST', '/connect', { email: 'khong-phai-email', appPassword: 'z' })
        ca('C9 email sai dạng ⇒ 400', r.ma === 400)
        r = await goi('POST', '/connect', { email: 'a@gmail.com', appPassword: 'z', accountId: 'khongco' })
        ca('C10 kết nối lại hộp không còn ⇒ 404', r.ma === 404)
        r = await goi('POST', '/connect', { email: 'ban@gmail.com', appPassword: 'pban' }, 'xem')
        ca('C11 người chỉ có mailbox.view ⇒ thêm hộp 403, xem status 200', r.ma === 403 && (await goi('GET', '/status', undefined, 'xem')).ma === 200)
        ca('C12 người không có quyền hộp thư ⇒ status 403', (await goi('GET', '/status', undefined, 'le')).ma === 403)

        r = await goi('GET', '/messages?limit=40')
        ca('C13 trang CŨ (không ?account) ⇒ chỉ hộp ĐẦU, thư mang accountId hộp đầu, mới → cũ', r.ma === 200
            && r.than.data.messages.map((m: any) => m.uid).join() === '11,12' && r.than.data.messages.every((m: any) => m.accountId === idCu)
            && r.than.data.total === 2 && r.than.data.unseen === 1, r.than)
        ca('C14 thư có đính kèm ⇒ hasAttachments', r.than.data.messages[1].hasAttachments === true && r.than.data.messages[0].hasAttachments === false)
        r = await goi('GET', '/messages?account=all&limit=40')
        ca('C15 Tất cả hộp thư: gộp mới → cũ qua 3 hộp, tổng / chưa đọc cộng dồn, hộp trống vẫn có dòng',
            r.ma === 200 && r.than.data.messages.map((m: any) => m.subject).join('|') === 'Hoá đơn điện tử số 99|Đơn hàng mới #1|Báo giá vải|Thông báo nộp thuế'
            && r.than.data.total === 4 && r.than.data.unseen === 2 && r.than.data.accounts.length === 3
            && r.than.data.messages[0].accountEmail === 'ketoan@congty.vn', r.than.data)
        MAY['ketoan@congty.vn'].pass = 'doi-ben-ngoai'               // chủ shop đổi mật khẩu ứng dụng ở Google/Zoho
        r = await goi('GET', '/messages?account=all&limit=40')
        const hKt = r.than?.data?.accounts?.find((a: any) => a.id === idKt)
        ca('C16 một hộp hỏng đăng nhập ⇒ trang VẪN 200 với thư hộp khác; hộp hỏng có lỗi + authError', r.ma === 200
            && r.than.data.messages.length === 2 && hKt?.authError === true && /từ chối đăng nhập/.test(hKt?.error) && r.than.data.total === 2, r.than.data)
        r = await goi('GET', `/messages?account=${idKt}`)
        ca('C17 mở riêng hộp hỏng ⇒ 400 + authError + accountId (trang hiện nút Kết nối lại đúng hộp)', r.ma === 400 && r.than.authError === true && r.than.accountId === idKt, r.than)
        r = await goi('POST', '/connect', { email: 'ketoan@congty.vn', appPassword: 'doi-ben-ngoai', host: 'imap.congty.vn', accountId: idKt })
        ca('C18 «Kết nối lại» đúng hộp ⇒ vẫn 3 hộp, đúng thứ tự', r.ma === 200 && r.than.data.accounts.map((a: any) => a.id).join() === [idCu, idKt, idBan].join(), r.than)
        r = await goi('GET', '/messages?account=all&search=2612AAA')
        ca('C19 tìm trên mọi hộp: thân thư chứa mã ⇒ khớp ở hai hộp, matched = 2, searched', r.ma === 200 && r.than.data.searched === true
            && r.than.data.matched === 2 && r.than.data.messages.length === 2, r.than.data)
        r = await goi('GET', '/messages?account=all&unread=1')
        ca('C20 chỉ chưa đọc trên mọi hộp', r.ma === 200 && r.than.data.messages.every((m: any) => !m.seen) && r.than.data.messages.length === 2)
        r = await goi('GET', '/messages?account=zzz')
        ca('C21 hộp lạ ⇒ 404', r.ma === 404)
        r = await goi('GET', `/messages/3?account=${idKt}`)
        ca('C22 đọc một thư theo hộp: tiêu đề / người gửi giải mã đúng tiếng Việt, mang hộp của thư', r.ma === 200
            && r.than.data.subject === 'Hoá đơn điện tử số 99' && r.than.data.fromName === 'MISA' && r.than.data.accountId === idKt
            && /hoá đơn 2612AAA/.test(r.than.data.text), r.than)
        r = await goi('GET', '/messages/11')
        ca('C23 trang CŨ đọc thư không kèm ?account ⇒ hộp đầu', r.ma === 200 && r.than.data.subject === 'Đơn hàng mới #1' && r.than.data.accountId === idCu)
        r = await goi('GET', `/messages/11?account=all`)
        ca('C24 đọc một thư với account=all ⇒ 404 (phải chỉ đúng hộp)', r.ma === 404)

        r = await goi('DELETE', `/accounts/${idKt}`)
        ca('C25 gỡ MỘT hộp ⇒ còn 2, thứ tự giữ', r.ma === 200 && r.than.data.accounts.map((a: any) => a.id).join() === [idCu, idBan].join(), r.than)
        ca('C26 gỡ lại hộp đã gỡ ⇒ 404', (await goi('DELETE', `/accounts/${idKt}`)).ma === 404)
        ca('C27 người chỉ xem ⇒ gỡ 403', (await goi('DELETE', `/accounts/${idBan}`, undefined, 'xem')).ma === 403)
        r = await goi('DELETE', '/')
        const conLai = docDanhSachHopThu(st.row!.mailboxConfig)
        ca('C28 trang CŨ bấm «Gỡ» ⇒ chỉ gỡ hộp ĐẦU (đúng hộp nó đang hiện), không gỡ cả loạt', r.ma === 200 && conLai.length === 1 && conLai[0].id === idBan)
        await goi('DELETE', `/accounts/${idBan}`)
        r = await goi('GET', '/status')
        ca('C29 gỡ hết ⇒ cột về NULL, status configured false, /messages 400', st.row!.mailboxConfig === null && r.than.data.configured === false
            && r.than.data.accounts.length === 0 && (await goi('GET', '/messages?account=all')).ma === 400)
        for (let i = 0; i < TOI_DA_HOP_THU; i++) { MAY[`h${i}@gmail.com`] = { pass: 'x', thu: [] }; await goi('POST', '/connect', { email: `h${i}@gmail.com`, appPassword: 'x' }) }
        MAY['thua@gmail.com'] = { pass: 'x', thu: [] }
        r = await goi('POST', '/connect', { email: 'thua@gmail.com', appPassword: 'x' })
        const r2 = await goi('POST', '/connect', { email: 'h2@gmail.com', appPassword: 'x' })
        ca(`C30 đủ ${TOI_DA_HOP_THU} hộp ⇒ thêm hộp mới 400, cập nhật hộp đã có vẫn 200`, r.ma === 400 && /gỡ bớt/.test(r.than.error) && r2.ma === 200
            && docDanhSachHopThu(st.row!.mailboxConfig).length === TOI_DA_HOP_THU, { r: r.than, r2: r2.ma })

        const so = ganSoChi(prisma)
        const luc = (ngayTruoc: number) => new Date(Date.now() - ngayTruoc * NGAY).toISOString()
        MAY['h0@gmail.com'].thu = [thuHoaDon(1, '7', luc(3), '108.000'), thuHoaDon(2, '6', luc(80), '216.000')]
        MAY['h1@gmail.com'].pass = 'doi-roi'
        r = await goi('POST', '/scan-invoices', { days: 30 })
        ca('C31 nút «Trích xuất hoá đơn»: phiếu chi CHỜ DUYỆT, chỉ thư trong số ngày đã chọn, hộp hỏng đứng riêng', r.ma === 200 && r.than.data.created === 1 && so.chi.length === 1
            && so.chi[0].status === 'pending' && so.chi[0].amount === 108000 && so.chi[0].category === 'Hoá đơn đầu vào' && r.than.data.failedMailboxes.length === 1
            && /thêm 1 phiếu chi CHỜ DUYỆT/.test(r.than.data.message) && /1 hộp thư không đọc được/.test(r.than.data.message), { r: r.than, chi: so.chi })
        r = await goi('POST', '/scan-invoices', { days: 30 })
        ca('C32 bấm lại ⇒ không thêm phiếu, báo đã có', r.than.data.created === 0 && r.than.data.duplicate === 1 && so.chi.length === 1, r.than)
        ca('C33 người chỉ xem không quét được', (await goi('POST', '/scan-invoices', { days: 30 }, 'xem')).ma === 403)
    } finally {
        sv.close()
    }
}

// ═══ D. Lượt quét hoá đơn XML ═══════════════════════════════════════════════════════════════════════════════════════
async function phanD() {
    console.log('\nD. Lượt quét hoá đơn XML theo từng hộp')
    const { st, luot, prisma } = cuaHangGia()
    const bayGio = Date.now()
    st.row = { id: 'default', name: 'Thử', taxCode: null, mailboxConfig: ghiDanhSachHopThu([
        { id: idHopThu('cu2@gmail.com'), user: 'cu2@gmail.com', pass: 'a', addedAt: null },
        { id: idHopThu('moi2@gmail.com'), user: 'moi2@gmail.com', pass: 'b', addedAt: new Date(bayGio - 2 * NGAY).toISOString() },
    ]) }
    MAY['cu2@gmail.com'] = { pass: 'a', thu: [{ uid: 1, subject: 'không có tệp', fromName: 'x', fromAddress: 'x@x', date: new Date(bayGio).toISOString(), seen: true, body: 'x' }] }
    MAY['moi2@gmail.com'] = { pass: 'sai-roi', thu: [] }
    // lượt cũ (trước khi có nhiều hộp thư): NULL ⇒ chỉ tính cho hộp dạng cũ
    luot.push({ id: 'cu', cheDo: 'tu-dong', batDau: new Date(bayGio - 5 * NGAY), tuNgay: new Date(bayGio - 6 * NGAY), trangThai: 'xong', taiKhoan: null, ketQua: null, soThu: 0 })
    HOI_SINCE['cu2@gmail.com'] = []; HOI_SINCE['moi2@gmail.com'] = []
    const kq = await quetHoaDonXmlEmail(prisma, { cheDo: 'tay' })
    const l1 = luot[luot.length - 1]
    const tk1 = JSON.parse(String(l1.taiKhoan || '{}'))
    ca('D1 hộp mới hỏng đăng nhập ⇒ lượt VẪN xong nhờ hộp cũ; ghi rõ từng hộp xong / lỗi', l1.trangThai === 'xong'
        && tk1[idHopThu('cu2@gmail.com')] === 'xong' && tk1[idHopThu('moi2@gmail.com')] === 'loi', l1)
    const hMoi = kq.hopThu.find(h => h.email === 'moi2@gmail.com')
    ca('D2 kết quả có từng hộp: hộp hỏng mang câu báo App Password; ghi chú lượt nhắc hộp hỏng', kq.hopThu.length === 2 && /App Password/.test(String(hMoi?.loi))
        && kq.ghiChu.some(g => g.includes('moi2@gmail.com')) && /moi2@gmail\.com/.test(String(l1.ketQua)), kq.hopThu)
    const sinceCu = Date.parse(HOI_SINCE['cu2@gmail.com'][0])
    ca('D3 hộp dạng cũ quét từ lượt CŨ (NULL) lùi 1 ngày', Math.abs(sinceCu - (bayGio - 6 * NGAY)) < 5000, HOI_SINCE)
    ca('D4 hộp mới chưa từng đọc được ⇒ 30 ngày (không mượn mốc của hộp cũ)', Math.abs(Date.parse(kq.hopThu[1].tuNgay) - (bayGio - 30 * NGAY)) < 5000, kq.hopThu[1])

    MAY['moi2@gmail.com'].pass = 'b'                                   // chủ shop kết nối lại
    MAY['cu2@gmail.com'].pass = 'doi'                                  // … còn hộp cũ hỏng
    HOI_SINCE['cu2@gmail.com'] = []; HOI_SINCE['moi2@gmail.com'] = []
    const kq2 = await quetHoaDonXmlEmail(prisma, { cheDo: 'tay' })
    const sinceMoi = Date.parse(HOI_SINCE['moi2@gmail.com'][0])
    ca('D5 lượt sau: hộp mới vừa kết nối lại vẫn quét bù 30 ngày (mốc của nó ĐỨNG YÊN khi hỏng)', Math.abs(sinceMoi - (bayGio - 30 * NGAY)) < 5000, HOI_SINCE)
    ca('D6 hộp cũ hỏng ở lượt này ⇒ lượt vẫn xong, kết quả ghi lỗi', kq2.hopThu.find(h => h.email === 'cu2@gmail.com')?.loi !== undefined && luot[luot.length - 1].trangThai === 'xong')
    MAY['cu2@gmail.com'].pass = 'a'
    HOI_SINCE['cu2@gmail.com'] = []; HOI_SINCE['moi2@gmail.com'] = []
    await quetHoaDonXmlEmail(prisma, { cheDo: 'tay' })
    const l1Bat = l1.batDau.getTime()
    const lan2 = luot[luot.length - 2].batDau.getTime()
    ca('D7 lượt thứ ba: hộp cũ quét từ lượt nó đọc được gần nhất (lượt 1); hộp mới từ lượt 2', Math.abs(Date.parse(HOI_SINCE['cu2@gmail.com'][0]) - (l1Bat - NGAY)) < 5000
        && Math.abs(Date.parse(HOI_SINCE['moi2@gmail.com'][0]) - (lan2 - NGAY)) < 5000, HOI_SINCE)

    MAY['cu2@gmail.com'].pass = 'x1'; MAY['moi2@gmail.com'].pass = 'x2'
    const truoc = luot.length
    let loi: any = null
    try { await quetHoaDonXmlEmail(prisma, { cheDo: 'tay' }) } catch (e) { loi = e }
    ca('D8 HỎNG HẾT ⇒ ném (lượt lỗi, mọi mốc đứng yên) + mang danh sách hộp hỏng cho cron báo tin', !!loi && Array.isArray(loi.hopThu)
        && loi.hopThu.length === 2 && luot.length === truoc + 1 && luot[luot.length - 1].trangThai === 'loi' && /Không đọc được hộp thư nào/.test(String(loi.message)), loi?.message)
    MAY['cu2@gmail.com'].pass = 'a'
    HOI_SINCE['cu2@gmail.com'] = []
    const kq4 = await quetHoaDonXmlEmail(prisma, { cheDo: 'chay-thu', soNgay: 3, accountId: idHopThu('cu2@gmail.com') })
    ca('D9 chạy thử + soNgay + chọn một hộp ⇒ chỉ hộp đó, đúng số ngày, không ghi lượt', kq4.hopThu.length === 1 && luot.length === truoc + 1
        && Math.abs(Date.parse(HOI_SINCE['cu2@gmail.com'][0]) - (Date.now() - 3 * NGAY)) < 5000)
    let loi2: any = null
    try { await quetHoaDonXmlEmail(prisma, { cheDo: 'tay', accountId: 'khongco' }) } catch (e) { loi2 = e }
    ca('D10 chọn hộp lạ ⇒ 404', loi2?.status === 404)
}

// ═══ F. Quét thử theo khoảng ngày (rà chi phí cuối năm 22/12/2026) ═══════════
async function phanF() {
    console.log('\nF. Quét thử theo khoảng ngày')
    const { st, luot, prisma } = cuaHangGia()
    st.row = { id: 'default', name: 'Thử', taxCode: null, mailboxConfig: ghiDanhSachHopThu([
        { id: idHopThu('cu3@gmail.com'), user: 'cu3@gmail.com', pass: 'a', addedAt: null },
    ]) }
    const thu = (uid: number, subject: string, fromAddress: string, ngay: string): any =>
        ({ uid, subject, fromName: 'x', fromAddress, date: ngay, seen: true, body: 'x' })
    MAY['cu3@gmail.com'] = { pass: 'a', thu: [
        thu(1, 'Your receipt from Dịch Vụ Mẫu', 'billing@mau.example', '2026-02-03T03:00:00Z'),
        thu(2, 'Hoá đơn tháng 2', 'billing@mau.example', '2026-02-20T03:00:00Z'),
        thu(3, 'HÓA ĐƠN tiền điện', 'dien@mau.example', '2026-02-11T03:00:00Z'),
        thu(4, 'Khuyến mãi cuối tuần', 'qc@mau.example', '2026-02-12T03:00:00Z'),
        thu(5, 'Your receipt ngoài khoảng', 'billing@mau.example', '2026-05-01T03:00:00Z'),
    ] }
    const khoang = { tu: new Date('2026-02-01T00:00:00+07:00'), den: new Date('2026-03-01T00:00:00+07:00') }
    let loi = ''
    try { await quetHoaDonXmlEmail(prisma, { cheDo: 'tay', khoang }) } catch (e: any) { loi = String(e?.message) }
    ca('F1 khoảng ngày + lượt GHI ⇒ từ chối (không ghi hoá đơn cũ hàng loạt)', /chạy thử/.test(loi), loi)
    const truoc = luot.length
    const kq = await quetHoaDonXmlEmail(prisma, { cheDo: 'chay-thu', khoang })
    ca('F2 chỉ đọc thư trong khoảng; gom người gửi hoá đơn không XML (cả «Hóa»/«Hoá»), bỏ thư khuyến mãi', JSON.stringify(kq.thuKhac?.map(g => [g.nguoiGui, g.so, g.tu, g.den]))
        === JSON.stringify([['billing@mau.example', 2, '2026-02-03', '2026-02-20'], ['dien@mau.example', 1, '2026-02-11', '2026-02-11']]), kq.thuKhac)
    ca('F3 lượt khoảng ngày KHÔNG ghi lượt quét (mốc tự động không đổi)', luot.length === truoc)
    ca('F4 lượt thường không trả thuKhac', (await quetHoaDonXmlEmail(prisma, { cheDo: 'chay-thu', soNgay: 3 })).thuKhac === undefined)
    ca('F5 gom thư: ngày trống không phá khoảng, người gửi trống bỏ', JSON.stringify(gomNguonThu([
        { from: 'A@x', subject: 'invoice', date: null }, { from: 'a@x', subject: 'Invoice 2', date: new Date('2026-01-05T00:00:00Z') }, { from: '', subject: 'invoice', date: null },
    ])) === JSON.stringify([{ nguoiGui: 'a@x', so: 2, tu: '2026-01-05', den: '2026-01-05', tieuDe: 'invoice' }]))
    const ad = doc('src/routes/admin.ts')
    const duong = ad.slice(ad.indexOf("router.get('/do-hoa-don-xml-email'"), ad.indexOf("router.post('/quet-hoa-don-xml-email'"))
    ca('F6 đường quản trị: khoảng ngày chỉ chạy thử, kẹp ≤ 45 ngày', /cheDo: 'chay-thu', khoang/.test(duong) && /<= 45/.test(duong) && !/khoang/.test(ad.slice(ad.indexOf("router.post('/quet-hoa-don-xml-email'"), ad.indexOf("router.post('/quet-hoa-don-xml-email'") + 1500)))
}

// ═══ G. Hoá đơn trong thân thư ═══════════════════════════════════════════════
async function phanG() {
    console.log('\nG. Hoá đơn nằm trong thân thư')
    const { prisma } = cuaHangGia()
    const so = ganSoChi(prisma)
    const hop = [{ id: idHopThu('than@gmail.com'), user: 'than@gmail.com', pass: 'a', addedAt: null }]
    MAY['than@gmail.com'] = { pass: 'a', thu: [
        thuHoaDon(1, '101', '2026-02-03T03:00:00Z', '1.080.000'), thuHoaDon(2, '102', '2026-02-20T03:00:00Z', '540.000'),
        thuHoaDon(3, '103', '2026-05-20T03:00:00Z', '999.000'),
        { ...thuHoaDon(4, '104', '2026-02-10T03:00:00Z', '1'), subject: 'CÔNG TY MẪU gửi hóa đơn điện tử số 104', body: 'Quý khách xem hoá đơn trong tệp đính kèm.' },
    ] }
    const khoang = { tu: new Date('2026-02-01T00:00:00+07:00'), den: new Date('2026-03-01T00:00:00+07:00') }
    const khoa = (s: string) => `0100000001|1C26MAU|${s}`
    let kq = await quetHoaDonThanThu(prisma, hop, { ...khoang, ghi: false })
    ca('G1 chạy thử: đúng thư trong khoảng, đủ số / ngày / tiền / thuế / MST, KHÔNG ghi gì', so.chi.length === 0 && kq.created === 0
        && JSON.stringify(kq.dong.map(d => [d.khoa, d.ngay, d.tong, d.thue, d.ketQua])) === JSON.stringify([
            [khoa('101'), '2026-02-03', 1080000, 8000, 'moi'], [khoa('102'), '2026-02-20', 540000, 8000, 'moi']]), kq.dong)
    ca('G2 thư tiêu đề hoá đơn mà không bóc được ⇒ liệt kê, không im lặng', kq.khongBoc.length === 1 && /số 104/.test(kq.khongBoc[0].tieuDe) && kq.khongBoc[0].ngay === '2026-02-10', kq.khongBoc)
    kq = await quetHoaDonThanThu(prisma, hop, { ...khoang, ghi: true, chi: [khoa('102')] })
    ca('G3 ghi theo khoá: chỉ tờ đã chọn thành phiếu chi CHỜ DUYỆT, tờ kia «khong-chon»', so.chi.length === 1 && so.chi[0].sourceRef === khoa('102') && so.chi[0].status === 'pending'
        && kq.dong.find(d => d.so === '101')?.ketQua === 'khong-chon' && kq.dong.find(d => d.so === '102')?.ketQua === 'da-tao', kq.dong)
    so.chi[0].status = 'cancelled'
    kq = await quetHoaDonThanThu(prisma, hop, { ...khoang, ghi: true, chi: [khoa('102')] })
    ca('G4 phiếu đã HUỶ thì quét lại không đẻ ra nữa', so.chi.length === 1 && kq.created === 0 && kq.duplicate === 1, kq.dong)
    so.docHong = true
    kq = await quetHoaDonThanThu(prisma, hop, { ...khoang, ghi: true, chi: [khoa('101')] })
    ca('G5 đọc sổ HỎNG ⇒ không tạo (tạo mù là tiền vào sổ hai lần), báo lỗi đúng tờ', so.chi.length === 1 && kq.created === 0
        && kq.dong.find(d => d.so === '101')?.ketQua === 'loi' && kq.errors.some(e => /HĐ 101/.test(e)), kq)
    so.docHong = false
    so.chi.push({ status: 'active', supplierTaxCode: '0100000001', invoiceNo: '00000101', invoiceSymbol: 'C26MAU', sourceRef: null })
    kq = await quetHoaDonThanThu(prisma, hop, { ...khoang, ghi: true, chi: [khoa('101')] })
    ca('G6 đã vào sổ bằng đường khác (cùng MST + số) ⇒ không tạo, nói rõ nằm ở đâu', so.chi.length === 2 && kq.dong.find(d => d.so === '101')?.ketQua === 'da-co'
        && /phiếu chi/.test(String(kq.dong.find(d => d.so === '101')?.chiTiet)), kq.dong)
    // Số đếm lại từ 1 mỗi năm: tờ 101 của năm khác đang nằm trong sổ KHÔNG được che mất tờ 101 của năm nay
    const nua = async (sua: () => void) => {
        so.chi = []; so.nhap = []; so.hangDoi = []; sua()
        return (await quetHoaDonThanThu(prisma, hop, { ...khoang, ghi: false })).dong.find(d => d.so === '101')?.ketQua
    }
    const chi = (them: any) => so.chi.push({ status: 'active', supplierTaxCode: '0100000001', invoiceNo: '101', sourceRef: null, ...them })
    const nhap = (transactionDate: string) => so.nhap.push({ id: 'pn', code: 'PN-1', vatInvoiceNo: '00000101', mst: '0100000001', transactionDate: new Date(transactionDate) })
    const doi = (invoiceDate: string, kyHieu?: string) => so.hangDoi.push({ khoa: '0100000001|101', invoiceDate: new Date(invoiceDate), kyHieu })
    ca('G6b tờ 101 năm trước ở phiếu chi / phiếu nhập / hàng đợi XML ⇒ tờ năm nay vẫn là tờ mới', await nua(() => chi({ date: new Date('2025-02-10') })) === 'moi' && await nua(() => chi({ invoiceSymbol: '1C25MAU', date: new Date('2026-02-10') })) === 'moi'
        && await nua(() => nhap('2025-02-10')) === 'moi' && await nua(() => doi('2025-02-10')) === 'moi' && await nua(() => doi('2025-02-10', 'C25MAU')) === 'moi')
    ca('G6c cùng năm, hoặc ghi sổ trễ / hàng về sớm quanh giao thừa ⇒ vẫn nhận ra là đã có', await nua(() => chi({ date: new Date('2026-05-10') })) === 'da-co'
        && await nua(() => nhap('2026-02-05')) === 'da-co' && await nua(() => nhap('2025-12-28')) === 'da-co' && await nua(() => doi('2026-02-03', 'C26MAU')) === 'da-co')
    so.chi = [{ sourceRef: null }, { sourceRef: null }]; so.nhap = []; so.hangDoi = []
    so.hangDoi.push({ khoa: '0100000001|103' })
    kq = await quetHoaDonThanThu(prisma, hop, { tu: new Date('2026-05-01T00:00:00+07:00'), den: new Date('2026-06-01T00:00:00+07:00'), ghi: true, chi: [khoa('103')] })
    ca('G7 đang nằm trong hàng đợi XML ⇒ không tạo', so.chi.length === 2 && kq.dong[0]?.ketQua === 'da-co' && /hàng đợi/.test(String(kq.dong[0]?.chiTiet)), kq.dong)
    MAY['than@gmail.com'].thu = Array.from({ length: TOI_DA_THU_HOA_DON + 5 }, (_, i) => thuHoaDon(i + 1, String(500 + i), '2026-03-05T03:00:00Z', '10.000'))
    kq = await quetHoaDonThanThu(prisma, hop, { tu: new Date('2026-03-01T00:00:00+07:00'), den: new Date('2026-04-01T00:00:00+07:00'), ghi: false })
    ca('G8 quá trần ⇒ báo còn bao nhiêu thư chưa đọc', kq.scanned === TOI_DA_THU_HOA_DON && kq.biCat[0]?.khop === TOI_DA_THU_HOA_DON + 5, kq.biCat)
    kq = await quetHoaDonThanThu(prisma, [{ ...hop[0], pass: 'sai' }], { ...khoang, ghi: true })
    ca('G9 không đọc được hộp nào ⇒ trả lỗi hộp, không kết luận «không có hoá đơn»', kq.hopLoi.length === 1 && kq.scanned === 0 && kq.dong.length === 0)

    const ad = doc('src/routes/admin.ts')
    const ham = ad.slice(ad.indexOf('async function chayHoaDonThanThu'), ad.indexOf("router.get('/tim-thu'"))
    ca('G10 đường quản trị: ≤ 45 ngày, ghi thì BẮT BUỘC có danh sách khoá, GET luôn chạy thử', /soNgay <= 45/.test(ham) && /ghi && !chi\?\.length/.test(ham)
        && /get\('\/do-hoa-don-than-thu'[\s\S]{0,120}req\.query, false\)/.test(ham) && /post\('\/quet-hoa-don-than-thu'[\s\S]{0,120}req\.body, true\)/.test(ham))
    const tim = ad.slice(ad.indexOf("router.get('/tim-thu'"), ad.indexOf('/* HOÁ ĐƠN QUẢNG CÁO TIKTOK TRONG HỘP THƯ'))
    ca('G11 tìm thư: mở hộp chỉ đọc, bắt buộc có người gửi hoặc tiêu đề', /readOnly: true/.test(tim) && /nguoiGui\.length < 4 && tieuDe\.length < 4/.test(tim))
}

// ═══ E. Soát văn bản ════════════════════════════════════════════════════════════════════════════════════════════════
function phanE() {
    console.log('\nE. Soát văn bản')
    ca('E1 /api/mailbox được gắn trong index.ts', /app\.use\('\/api\/mailbox', mailboxRoutes\)/.test(doc('src/index.ts')))
    const cron = doc('src/cron/hoaDonXmlEmailCron.ts')
    ca('E2 cron 23:00 báo hộp hỏng (cả khi hỏng hết: đọc e.hopThu)', /e\?\.hopThu/.test(cron) && /hongHop/.test(cron) && /Kết nối lại/.test(cron))
    ca('E2b hỏng hết ⇒ chỉ báo ở lượt lỗi ĐẦU trong 20 giờ (máy bật lại sau 23:00 chạy bù không báo trùng)',
        /"trangThai" = 'loi'[\s\S]{0,120}20 hours[\s\S]{0,120}<= 1\) await baoTin/.test(cron))
    ca('E3 không còn chỗ nào đọc mailboxConfig bằng JSON.parse thẳng (phải qua docDanhSachHopThu)',
        !/JSON\.parse\(s\.mailboxConfig\)/.test(doc('src/routes/admin.ts')) && !/JSON\.parse\([^)]*mailboxConfig/.test(doc('src/services/hoaDonXmlEmail.ts')))
    const pkg = JSON.parse(doc('package.json'))
    ca('E4 có trong check:all', String(pkg.scripts['check:all-goc']).includes('check:hop-thu-nhieu') && !!pkg.scripts['check:hop-thu-nhieu'])
    ca('E5 bảng lượt quét có cột taiKhoan (ALTER … IF NOT EXISTS)', /ADD COLUMN IF NOT EXISTS "taiKhoan"/.test(doc('src/services/hoaDonXmlEmail.ts')))
}

async function main() {
    datMayGia()
    phanA()
    await phanB()
    await phanC()
    await phanD()
    await phanF()
    await phanG()
    phanE()
    __datImapGia(null)
    console.log(`\n${dat}/${dat + hong} ca đạt`)
    process.exit(hong ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
