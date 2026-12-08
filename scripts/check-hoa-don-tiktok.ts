/**
 * check-hoa-don-tiktok — HOÁ ĐƠN QUẢNG CÁO TIKTOK TRONG HỘP THƯ → PHIẾU CHI CHỜ DUYỆT (08/12/2026,
 * chủ shop: «có những hoá đơn của tiktok gửi về nè, lấy làm chi phí chứ»).
 * Chạy: npm run check:hoa-don-tiktok
 *
 *  A. Bộ đọc chữ PDF (lib/hoaDonTikTok, hàm thuần): đọc đủ trường; mọi con số PHẢI tự khớp, lệch / thiếu / ngoại tệ /
 *     giấy báo có / sai số so với tên tệp ⇒ KHÔNG đoán, trả lý do để nhập tay; rơi về bảng trang 2; kỳ bị xuống dòng.
 *  B. Quét hộp thư (services/hoaDonTikTokEmail) với máy IMAP giả + PDF dựng thật bằng pdf-lib (đọc lại bằng pdf-parse
 *     như prod): chạy thử không ghi; ghi ⇒ đúng MỘT phiếu chi CHỜ DUYỆT (marketing, ngân hàng, VAT 0); chạy lại không
 *     đẻ trùng; phiếu đã HUỶ không tạo lại; cùng hoá đơn ở hai hộp thư ⇒ một phiếu; tệp hỏng ⇒ báo lỗi, chỉ đếm
 *     «lỗi mới» cho thư tới trong 36 giờ; hỏng hết hộp thư ⇒ ném kèm danh sách hộp.
 *  C. Duyệt phiếu chờ (POST /api/expenses/:id/approve) GHI SỔ cùng khối: Nợ 6418 / Có 112; duyệt lần hai ⇒ 400 không
 *     ghi thêm; kỳ đã khoá ⇒ 423 và phiếu VẪN chờ (khối quay đầu); HKD ⇒ không tách 1331.
 *  D. Soát văn bản: cron 23:00 gọi phần TikTok, nút «Quét ngay» trả data.tiktok, cổng admin, có trong check:all.
 *
 * Dữ liệu GIẢ hoàn toàn (repo công khai): số hoá đơn VNTT1000000000xx, MST 0123456789, không mạng ngoài 127.0.0.1.
 */
import fs from 'fs'
import path from 'path'
import http from 'http'
import express from 'express'
import type { AddressInfo } from 'net'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import {
    docHoaDonTikTok, soHoaDonTuTenTep, khoaHoaDonTikTok, moTaChiPhiTikTok, ngayVn, docSoTien, TEN_NCC_TIKTOK,
} from '../src/lib/hoaDonTikTok'
import { quetHoaDonTikTokEmail, coTepHoaDonTikTok } from '../src/services/hoaDonTikTokEmail'
import { __datImapGia, ghiDanhSachHopThu, themHopThu, type HopThu } from '../src/lib/hopThuImap'
import expensesRouter from '../src/routes/expenses'
import { authMiddleware } from '../src/middleware/auth'

let dat = 0, hong = 0
function ca(ten: string, dung: boolean, them: any = '') {
    if (dung) { dat++; console.log(`  ✓ ${ten}`) } else {
        hong++
        console.log(`  ✗ ${ten}${them !== '' ? ` — ${typeof them === 'string' ? them : JSON.stringify(them)}` : ''}`)
    }
}
const doc = (tep: string) => fs.readFileSync(path.resolve(__dirname, '..', tep), 'utf8')
const GIO = 3600_000

// ═══ Hoá đơn mẫu (GIẢ) ══════════════════════════════════════════════════════════════════════════════════════════════
const MST = '0123456789'
interface Mau {
    so: string; ngay: string; tienTe: string
    truoc: string; thue: string; tong: string
    truoc2: string; thue2: string; tong2: string
    ky: string; traTruoc: string; hdTraTruoc: string
    bo1: boolean; bo2: boolean; dauTrang: string
}
/** Ba trang chữ như PDF thật (bố cục đo 08/12/2026), CHỈ ký tự ASCII để pdf-lib vẽ được. */
function trangMau(o: Partial<Mau> = {}): string[][] {
    const m: Mau = {
        so: 'VNTT100000000001', ngay: '07, December, 2026', tienTe: 'VND',
        truoc: '1,000,000', thue: '100,000', tong: '1,100,000',
        truoc2: '1,000,000', thue2: '100,000', tong2: '1,100,000',
        ky: '2026-12-01 ~ 2026-12-07', traTruoc: '500,000', hdTraTruoc: 'VNTT100000000000',
        bo1: false, bo2: false, dauTrang: 'TAX INVOICE', ...o,
    }
    const t1 = [
        m.dauTrang, 'TIKTOK PTE. LTD.', 'Singapore', `Tax Registration Number: ${MST}`,
        ...(m.so ? [`Invoice No. ${m.so}`] : []), `Invoice Date ${m.ngay}`, 'Bill To', 'Cua hang Thu', 'Tax #',
        `Client Name Description Note Amount in ${m.tienTe}`,
        `Cua hang Thu Advertising Fees Autopay On Account ${m.truoc}`,
        ...(m.bo1 ? [] : [`Subtotal (excluding Tax) ${m.truoc}`, `Total Tax @10% ${m.thue}`, `Total Amount Due ${m.tong}`]),
    ]
    const t2 = [
        'Consumption Details', 'Advertiser Cua hang Thu', 'Advertiser ID 7000000000000000001',
        `Period ${m.ky}`, 'Total Consumption 1,500,000', `Prepay Amount ${m.traTruoc}`,
        ...(m.bo2 ? [] : [`Subtotal ${m.truoc2}`, `TAX@10.000000% ${m.thue2}`, `Total in ${m.tienTe} ${m.tong2}`]),
    ]
    const t3 = [`Please refer to the prepay invoice ${m.hdTraTruoc} for the prepay amount.`]
    return [t1, t2, t3]
}
/** Ghép trang như pdf-parse v2 trả về. */
const noiTrang = (tr: string[][]) => tr.map((d, i) => `${d.join('\n')}\n\n-- ${i + 1} of ${tr.length} --\n`).join('\n')
const vb = (o: Partial<Mau> = {}) => noiTrang(trangMau(o))

async function taoPdf(tr: string[][]): Promise<Buffer> {
    const pdf = await PDFDocument.create()
    const font = await pdf.embedFont(StandardFonts.Helvetica)
    for (const dong of tr) {
        const p = pdf.addPage([595, 842])
        let y = 800
        for (const d of dong) { p.drawText(d, { x: 40, y, size: 10, font }); y -= 16 }
    }
    return Buffer.from(await pdf.save())
}

// ═══ A. Bộ đọc ══════════════════════════════════════════════════════════════════════════════════════════════════════
function phanA() {
    console.log('\nA. Bộ đọc chữ PDF hoá đơn TikTok')
    const r = docHoaDonTikTok(vb(), 'VNTT100000000001')
    const hd = r.ok ? r.hd : null
    ca('A1 đọc đủ: số, ngày, MST, trước thuế / thuế / tổng, thuế suất, kỳ, HĐ trả trước',
        !!hd && hd.soHoaDon === 'VNTT100000000001' && hd.ngay === '2026-12-07' && hd.mstBan === MST
        && hd.tienTruocThue === 1_000_000 && hd.tienThue === 100_000 && hd.tongTien === 1_100_000 && hd.thueSuat === 10
        && hd.kyTu === '2026-12-01' && hd.kyDen === '2026-12-07' && hd.hdTraTruoc === 'VNTT100000000000' && hd.tienTraTruoc === 500_000
        && hd.noiDung === 'Advertising Fees', r)
    const r0 = docHoaDonTikTok(vb())
    ca('A2 không có tên tệp ⇒ lấy số ở "Invoice No.", KHÔNG lấy nhầm số HĐ trả trước', r0.ok && r0.hd.soHoaDon === 'VNTT100000000001', r0)
    const r0b = docHoaDonTikTok(vb({ so: '' }).replace('Advertiser ID', 'Ref VNTT100000000001 Advertiser ID'))
    ca('A3 không có "Invoice No." ⇒ số VNTT đầu tiên không đứng sau "prepay invoice"', r0b.ok && r0b.hd.soHoaDon === 'VNTT100000000001', r0b)

    const sai = (ten: string, kq: ReturnType<typeof docHoaDonTikTok>, mau: RegExp) =>
        ca(ten, !kq.ok && mau.test(kq.lyDo), kq.ok ? 'đọc ra (đáng lẽ phải từ chối)' : kq.lyDo)
    sai('A4 tổng không khớp (trước thuế + thuế ≠ tổng) ở CẢ hai bảng ⇒ từ chối, không đoán',
        docHoaDonTikTok(vb({ tong: '1,200,000', tong2: '1,200,000' }), 'VNTT100000000001'), /không tự khớp/)
    sai('A5 thuế không đúng thuế suất (10% của 1.000.000 ≠ 80.000) ⇒ từ chối',
        docHoaDonTikTok(vb({ thue: '80,000', tong: '1,080,000', thue2: '80,000', tong2: '1,080,000' }), 'VNTT100000000001'), /không tự khớp/)
    sai('A6 hoá đơn ngoại tệ (USD) ⇒ từ chối', docHoaDonTikTok(vb({ tienTe: 'USD' }), 'VNTT100000000001'), /ngoại tệ/)
    sai('A7 giấy báo có (CREDIT NOTE) ⇒ từ chối', docHoaDonTikTok(vb({ dauTrang: 'CREDIT NOTE' }), 'VNTT100000000001'), /báo có/)
    sai('A8 không phải TikTok Pte. Ltd. ⇒ từ chối', docHoaDonTikTok(vb().replace(/TIKTOK PTE\. LTD\./g, 'OTHER ADS CO.'), 'VNTT100000000001'), /không phải hoá đơn TikTok/)
    sai('A9 PDF không có lớp chữ ⇒ từ chối', docHoaDonTikTok('  \n\n-- 1 of 1 --\n'), /lớp chữ/)
    sai('A10 số trong tên tệp KHÔNG có trong chữ PDF ⇒ từ chối', docHoaDonTikTok(vb(), 'VNTT100000000009'), /không có số VNTT100000000009/)
    sai('A11 thiếu số hoá đơn, không tên tệp ⇒ từ chối',
        docHoaDonTikTok(vb({ so: '', hdTraTruoc: 'VNTT100000000000' }).replace(/prepay invoice VNTT\d+/, 'prepay invoice VNTT100000000000')
            .replace(/VNTT100000000000/g, 'X')), /số hoá đơn/)
    sai('A12 ngày không có thật (31/11) ⇒ từ chối', docHoaDonTikTok(vb({ ngay: '31, November, 2026' }), 'VNTT100000000001'), /ngày hoá đơn/)
    sai('A13 không thấy MST TikTok ⇒ từ chối', docHoaDonTikTok(vb().replace(/Tax Registration Number: \d+/, 'Tax Registration Number:'), 'VNTT100000000001'), /Tax Registration Number/)
    sai('A14 hai bảng cùng tự khớp mà KHÁC tổng ⇒ từ chối (không biết tin bảng nào)',
        docHoaDonTikTok(vb({ truoc2: '2,000,000', thue2: '200,000', tong2: '2,200,000' }), 'VNTT100000000001'), /khác tổng trang 2/)

    const r2 = docHoaDonTikTok(vb({ bo1: true }), 'VNTT100000000001')
    ca('A15 bảng trang 1 không đọc được ⇒ rơi về bảng trang 2 (Subtotal / TAX@ / Total in VND)',
        r2.ok && r2.hd.tongTien === 1_100_000 && r2.hd.tienThue === 100_000 && r2.hd.tienTruocThue === 1_000_000, r2)
    const r3 = docHoaDonTikTok(vb({ ky: '2026-12-\n01 ~ 2026-\n12-07' }), 'VNTT100000000001')
    ca('A16 kỳ tiêu thụ bị xuống dòng giữa ô ⇒ vẫn đọc ra', r3.ok && r3.hd.kyTu === '2026-12-01' && r3.hd.kyDen === '2026-12-07', r3)
    const r4 = docHoaDonTikTok(vb({ ky: 'n/a', hdTraTruoc: 'n/a', traTruoc: '0' }), 'VNTT100000000001')
    ca('A17 không có kỳ / HĐ trả trước ⇒ để trống, vẫn đọc tiền', r4.ok && r4.hd.kyTu === null && r4.hd.hdTraTruoc === null && r4.hd.tienTraTruoc === null, r4)
    const khongThue = vb({ bo2: true }).replace(/Total Tax @10% 100,000\n/, '').replace('Total Amount Due 1,100,000', 'Total Amount Due 1,000,000') +
        'Subtotal 1,000,000\nTotal in VND 1,000,000\n'
    const r5 = docHoaDonTikTok(khongThue, 'VNTT100000000001')
    ca('A18 hoá đơn không có dòng thuế nào ⇒ thuế 0, tổng = trước thuế', r5.ok && r5.hd.tienThue === 0 && r5.hd.thueSuat === 0 && r5.hd.tongTien === 1_000_000, r5)
    const r6 = docHoaDonTikTok(vb({ ngay: 'December 7, 2026' }), 'VNTT100000000001')
    const r7 = docHoaDonTikTok(vb({ ngay: '2026-12-07' }), 'VNTT100000000001')
    ca('A19 ngày dạng "December 7, 2026" và "Invoice Date 2026-12-07" đều đọc được', r6.ok && r6.hd.ngay === '2026-12-07' && r7.ok && r7.hd.ngay === '2026-12-07', [r6, r7])
    const r8 = docHoaDonTikTok(vb().replace(': 0123456789', '：0123456789').replace(/ /g, ' '), 'VNTT100000000001')
    ca('A20 dấu hai chấm toàn khổ "：" + khoảng trắng không ngắt (NBSP) ⇒ vẫn đọc', r8.ok && r8.hd.mstBan === MST && r8.hd.tongTien === 1_100_000, r8)

    ca('A21 tên tệp: "VNTT…-<mã>-Invoice.pdf" ⇒ số; viết thường ⇒ chữ hoa; số quá ngắn / đuôi lạ / có thư mục ⇒ null',
        soHoaDonTuTenTep('VNTT100000000001-VNTESTCLIENT-Invoice.pdf') === 'VNTT100000000001'
        && soHoaDonTuTenTep('vntt100000000001.PDF') === 'VNTT100000000001'
        && soHoaDonTuTenTep('VNTT12.pdf') === null && soHoaDonTuTenTep('Invoice.pdf') === null
        && soHoaDonTuTenTep('VNTT100000000001-x-Invoice.pdf.exe') === null && soHoaDonTuTenTep('a/VNTT100000000001.pdf') === null
        && soHoaDonTuTenTep('') === null)
    ca('A22 docSoTien: "1,234,567" ⇒ 1234567; "7654321.0" ⇒ 7654321; rác ⇒ NaN',
        docSoTien('1,234,567') === 1_234_567 && docSoTien('7654321.0') === 7_654_321 && Number.isNaN(docSoTien('abc')))
    ca('A23 khoá chống trùng TIKTOK|MST|số', !!hd && khoaHoaDonTikTok(hd) === `TIKTOK|${MST}|VNTT100000000001`)
    ca('A24 ngày hoá đơn = 00:00 giờ VN (không lệch sang hôm trước dù máy chạy UTC)', ngayVn('2026-12-07').toISOString() === '2026-12-06T17:00:00.000Z')
    const mt = hd ? moTaChiPhiTikTok(hd) : ''
    ca('A25 diễn giải: số HĐ, kỳ, ghi rõ thuế do TikTok thu KHÔNG khấu trừ', /VNTT100000000001/.test(mt) && /kỳ 01\/12–07\/12\/2026/.test(mt)
        && /thuế 10% 100\.000đ/.test(mt) && /không khấu trừ/.test(mt) && mt.length <= 500, mt)
    ca('A26 cấu trúc thư có tệp "VNTT….pdf" (lồng nhiều tầng) ⇒ tải; không có ⇒ bỏ',
        coTepHoaDonTikTok({ childNodes: [{ type: 'text/plain' }, { childNodes: [{ dispositionParameters: { filename: 'VNTT100000000001-X-Invoice.pdf' } }] }] })
        && coTepHoaDonTikTok({ parameters: { name: 'VNTT100000000001.pdf' } })
        && !coTepHoaDonTikTok({ childNodes: [{ dispositionParameters: { filename: 'bao-gia.pdf' } }] }) && !coTepHoaDonTikTok(null))
}

// ═══ Cửa hàng giả ═══════════════════════════════════════════════════════════════════════════════════════════════════
function chon(o: any, select?: any) {
    if (!o) return o ?? null
    if (!select) return { ...o }
    const r: any = {}
    for (const k of Object.keys(select)) if (select[k]) r[k] = o[k]
    return r
}
function khopWhere(o: any, w: any): boolean {
    if (!w) return true
    return Object.keys(w).every(k => {
        if (k === 'OR') return (w.OR as any[]).some(x => khopWhere(o, x))
        if (k === 'AND') return (w.AND as any[]).every(x => khopWhere(o, x))
        return (o[k] ?? null) === (w[k] ?? null)
    })
}
function cuaHangGia(hop: Array<{ user: string; pass: string }>) {
    let ds: HopThu[] = []
    for (const h of hop) ds = themHopThu(ds, h)
    const st = {
        mailboxConfig: ghiDanhSachHopThu(ds) as string | null,
        expenses: [] as any[],
        journals: [] as any[],
        loaiHinh: 'company',
        khoaDen: null as string | null,
    }
    const prisma: any = {
        storeSettings: {
            findUnique: async ({ select }: any) => chon({ id: 'default', mailboxConfig: st.mailboxConfig, businessType: st.loaiHinh }, select),
            findFirst: async ({ select }: any = {}) => chon({ id: 'default', mailboxConfig: st.mailboxConfig, businessType: st.loaiHinh }, select),
        },
        expense: {
            findFirst: async ({ where, select }: any) => chon(st.expenses.find(e => khopWhere(e, where)), select),
            findUnique: async ({ where, select }: any) => chon(st.expenses.find(e => e.id === where.id), select),
            create: async ({ data, select }: any) => {
                const r = { id: `e${st.expenses.length + 1}`, branchId: null, bankAccountId: null, createdAt: new Date(), ...data }
                st.expenses.push(r)
                return chon(r, select)
            },
            updateMany: async ({ where, data }: any) => {
                const rs = st.expenses.filter(e => khopWhere(e, where))
                for (const r of rs) Object.assign(r, data)
                return { count: rs.length }
            },
        },
        periodLock: {
            findFirst: async () => st.khoaDen ? { lockDate: st.khoaDen, periodType: 'month', note: null, createdAt: new Date() } : null,
        },
        journalEntry: {
            create: async ({ data }: any) => {
                if (st.journals.some(j => j.reference === data.reference)) throw Object.assign(new Error('Unique constraint failed on the fields: (`reference`)'), { code: 'P2002' })
                st.journals.push({ ...data })
                return data
            },
        },
        // Khối giao dịch: hỏng giữa chừng ⇒ quay đầu MỌI thứ đã ghi trong khối (như Postgres)
        $transaction: async (fn: any) => {
            const truoc = structuredClone({ e: st.expenses, j: st.journals })
            try { return await fn(prisma) } catch (e) { st.expenses = truoc.e; st.journals = truoc.j; throw e }
        },
        $queryRawUnsafe: async (sql: string, ...a: any[]) => {
            if (/FROM "Expense"/.test(sql)) {
                const [mst, so] = a
                return st.expenses.filter(e => e.status !== 'cancelled'
                    && String(e.supplierTaxCode || '').replace(/[^0-9-]/g, '') === mst
                    && String(e.invoiceNo || '').replace(/\D/g, '').replace(/^0+/, '') === so)
                    .map(e => ({ id: e.id, invoiceSymbol: e.invoiceSymbol ?? null, status: e.status }))
            }
            if (/FROM "ImportReceipt"/.test(sql)) return []
            throw new Error(`bộ giả chưa biết câu hỏi: ${sql.slice(0, 80)}`)
        },
    }
    return { st, prisma }
}

// ═══ Máy IMAP giả ═══════════════════════════════════════════════════════════════════════════════════════════════════
interface Tep { ten: string; noiDung: Buffer }
interface ThuGia { uid: number; subject: string; date: string; tep: Tep[] }
const MAY: Record<string, { pass: string; thu: ThuGia[] }> = {}
function rfc822(t: ThuGia, den: string): string {
    const ranh = 'RANH-GIOI-THU-GIA'
    const p = [
        'From: TikTok For Business <noreply-invoice@example.com>', `To: ${den}`, `Subject: ${t.subject}`,
        `Date: ${new Date(t.date).toUTCString()}`, 'MIME-Version: 1.0', `Content-Type: multipart/mixed; boundary="${ranh}"`, '',
        `--${ranh}`, 'Content-Type: text/plain; charset=utf-8', '', 'Your receipt is attached.', '',
    ]
    for (const a of t.tep) p.push(
        `--${ranh}`, `Content-Type: application/pdf; name="${a.ten}"`, 'Content-Transfer-Encoding: base64',
        `Content-Disposition: attachment; filename="${a.ten}"`, '', a.noiDung.toString('base64').replace(/.{76}/g, '$&\r\n'), '')
    p.push(`--${ranh}--`, '')
    return p.join('\r\n')
}
function khop(t: ThuGia, c: any): boolean {
    if (c.since && new Date(t.date).getTime() < new Date(c.since).getTime() - 24 * GIO) return false
    if (Array.isArray(c.or) && !c.or.some((d: any) => d.subject && t.subject.toLowerCase().includes(String(d.subject).toLowerCase()))) return false
    return true
}
let soLanTaiThan = 0
function datMayGia() {
    __datImapGia((cfg) => {
        const hop = MAY[cfg.user.toLowerCase()]
        const ds = () => (hop ? [...hop.thu].sort((a, b) => a.uid - b.uid) : [])
        return {
            async connect() {
                if (!hop || hop.pass !== cfg.pass) throw Object.assign(new Error('Command failed'), { authenticationFailed: true, response: '[AUTHENTICATIONFAILED] Invalid credentials (Failure)' })
            },
            async getMailboxLock(_m: string, o: any) {
                if (!o?.readOnly) throw new Error('bộ soát: phải mở hộp thư CHỈ ĐỌC')
                return { release() { } }
            },
            async search(c: any) { return ds().filter(t => khop(t, c)).map(t => t.uid) },
            fetch(range: any, _q: any, o2?: any) {
                if (!o2?.uid) throw new Error('bộ soát: fetch phải theo UID')
                const u = String(range).split(',').map(Number)
                const chonThu = ds().filter(t => u.includes(t.uid))
                return (async function* () {
                    for (const t of chonThu) yield {
                        uid: t.uid, size: 50_000,
                        bodyStructure: { type: 'multipart/mixed', childNodes: [{ type: 'text/plain' },
                            ...t.tep.map(a => ({ type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: a.ten } }))] },
                    }
                })()
            },
            async fetchOne(uid: string, _q: any, o2?: any) {
                if (!o2?.uid) throw new Error('bộ soát: fetchOne phải theo UID')
                const t = ds().find(x => x.uid === Number(uid))
                soLanTaiThan++
                return t ? { uid: t.uid, source: Buffer.from(rfc822(t, cfg.user), 'utf8') } : null
            },
            async logout() { },
        }
    })
}

// ═══ B. Quét hộp thư ════════════════════════════════════════════════════════════════════════════════════════════════
async function phanB() {
    console.log('\nB. Quét hộp thư → phiếu chi chờ duyệt (IMAP giả, PDF thật)')
    const bayGio = Date.now()
    const pdf1 = await taoPdf(trangMau())
    const pdf2 = await taoPdf(trangMau({ so: 'VNTT100000000002', ngay: '30, November, 2026', ky: '2026-11-24 ~ 2026-11-30',
        truoc: '2,000,000', thue: '200,000', tong: '2,200,000', truoc2: '2,000,000', thue2: '200,000', tong2: '2,200,000' }))
    const tepHong = Buffer.from('%PDF-1.4\n%rac rac rac\n', 'latin1')
    MAY['a@thu.local'] = { pass: 'pa', thu: [
        { uid: 1, subject: 'TikTok For Business Receipt # VNTT100000000001', date: new Date(bayGio - 5 * GIO).toISOString(),
            tep: [{ ten: 'VNTT100000000001-VNTESTCLIENT-Invoice.pdf', noiDung: pdf1 }] },
        { uid: 2, subject: 'TikTok For Business Receipt # VNTT100000000002', date: new Date(bayGio - 8 * 24 * GIO).toISOString(),
            tep: [{ ten: 'VNTT100000000002-VNTESTCLIENT-Invoice.pdf', noiDung: pdf2 }] },
        { uid: 3, subject: 'TikTok For Business Receipt # VNTT100000000003', date: new Date(bayGio - 10 * 24 * GIO).toISOString(),
            tep: [{ ten: 'VNTT100000000003-VNTESTCLIENT-Invoice.pdf', noiDung: tepHong }] },
        { uid: 4, subject: 'TikTok For Business: chiến dịch đã duyệt', date: new Date(bayGio - 2 * GIO).toISOString(), tep: [] },
        { uid: 5, subject: 'Báo giá vải tháng 12', date: new Date(bayGio - 3 * GIO).toISOString(),
            tep: [{ ten: 'VNTT100000000004-gia-mao.pdf', noiDung: pdf1 }] },
        { uid: 6, subject: 'TikTok For Business Receipt # VNTT100000000009', date: new Date(bayGio - 40 * 24 * GIO).toISOString(),
            tep: [{ ten: 'VNTT100000000009-VNTESTCLIENT-Invoice.pdf', noiDung: pdf1 }] },
    ] }
    const { st, prisma } = cuaHangGia([{ user: 'a@thu.local', pass: 'pa' }])

    soLanTaiThan = 0
    const k0 = await quetHoaDonTikTokEmail(prisma, { cheDo: 'chay-thu' })
    ca('B1 chạy thử: 2 hoá đơn SẼ tạo (2.200.000 + 1.100.000), KHÔNG ghi gì', k0.moi === 2 && k0.tongTienMoi === 3_300_000
        && st.expenses.length === 0 && k0.mau.every(m => /^sẽ tạo/.test(m.ketQua)), { moi: k0.moi, tong: k0.tongTienMoi, mau: k0.mau })
    ca('B2 chỉ tải thân thư có tệp hoá đơn (thư TikTok không tệp + thư lạc tiêu đề không tải); thư 40 ngày trước ngoài 14 ngày lùi',
        soLanTaiThan === 3 && k0.soThu === 3 && k0.soTep === 3, { soLanTaiThan, soThu: k0.soThu, soTep: k0.soTep })
    ca('B3 tệp PDF hỏng ⇒ báo lỗi kèm tên tệp; thư 10 ngày trước KHÔNG tính «lỗi mới» (cron không nhắc lại mỗi đêm)',
        k0.loi.length === 1 && /VNTT100000000003/.test(k0.loi[0]) && k0.loiMoi === 0, { loi: k0.loi, loiMoi: k0.loiMoi })
    ca('B4 mẫu xếp theo ngày hoá đơn', k0.mau.map(m => m.so).join() === 'VNTT100000000002,VNTT100000000001', k0.mau)

    const k1 = await quetHoaDonTikTokEmail(prisma, { cheDo: 'tay' })
    const e1 = st.expenses.find(e => e.invoiceNo === 'VNTT100000000001')
    ca('B5 ghi: đúng 2 phiếu chi', k1.moi === 2 && st.expenses.length === 2, { moi: k1.moi, n: st.expenses.length })
    ca('B6 phiếu: CHỜ DUYỆT, marketing, trả ngân hàng, VAT 0, tổng tiền, NCC + MST + số HĐ, khoá chống trùng, ngày 00:00 VN',
        !!e1 && e1.status === 'pending' && e1.category === 'marketing' && e1.paidBy === 'bank' && e1.vatAmount === 0
        && e1.amount === 1_100_000 && e1.supplierName === TEN_NCC_TIKTOK && e1.supplierTaxCode === MST
        && e1.sourceRef === `TIKTOK|${MST}|VNTT100000000001` && e1.date.toISOString() === '2026-12-06T17:00:00.000Z'
        && e1.invoiceDate.toISOString() === '2026-12-06T17:00:00.000Z' && /không khấu trừ/.test(e1.description), e1)

    const k2 = await quetHoaDonTikTokEmail(prisma, { cheDo: 'tay' })
    ca('B7 chạy lại ⇒ không đẻ trùng (2 đã có)', k2.moi === 0 && k2.daCo === 2 && st.expenses.length === 2, { moi: k2.moi, daCo: k2.daCo })
    e1.status = 'cancelled'
    const k3 = await quetHoaDonTikTokEmail(prisma, { cheDo: 'tay' })
    ca('B8 chủ shop HUỶ phiếu ⇒ lượt sau KHÔNG tạo lại', k3.moi === 0 && st.expenses.length === 2
        && k3.mau.some(m => m.so === 'VNTT100000000001' && /đã huỷ/.test(m.ketQua)), k3.mau)
    // Nhập tay trước đó (không có khoá TIKTOK|…), số viết khác kiểu ⇒ hoaDonDaCo bắt được
    const { st: st2, prisma: p2 } = cuaHangGia([{ user: 'a@thu.local', pass: 'pa' }])
    st2.expenses.push({ id: 'tay1', status: 'active', supplierTaxCode: MST, invoiceNo: '100000000001', amount: 1_100_000, description: 'nhập tay' })
    const k4 = await quetHoaDonTikTokEmail(p2, { cheDo: 'tay' })
    ca('B9 hoá đơn đã nhập tay (cùng MST, số không tiền tố) ⇒ không tạo thêm', k4.moi === 1 && st2.expenses.length === 2
        && !st2.expenses.some(e => e.invoiceNo === 'VNTT100000000001'), { moi: k4.moi, ds: st2.expenses.map(e => e.invoiceNo) })

    // Hai hộp thư cùng nhận một hoá đơn; một hộp sai mật khẩu
    MAY['b@thu.local'] = { pass: 'pb', thu: [MAY['a@thu.local'].thu[0]] }
    const { st: st3, prisma: p3 } = cuaHangGia([{ user: 'a@thu.local', pass: 'pa' }, { user: 'b@thu.local', pass: 'pb' }, { user: 'c@thu.local', pass: 'sai' }])
    const k5 = await quetHoaDonTikTokEmail(p3, { cheDo: 'tay' })
    ca('B10 cùng hoá đơn ở hai hộp thư ⇒ MỘT phiếu; hộp sai mật khẩu đứng riêng, không làm hỏng lượt',
        st3.expenses.filter(e => e.invoiceNo === 'VNTT100000000001').length === 1 && k5.hopThu.find(h => h.email === 'c@thu.local')?.loi
        && !k5.hopThu.find(h => h.email === 'a@thu.local')?.loi, k5.hopThu)
    const k6 = await quetHoaDonTikTokEmail(p3, { cheDo: 'chay-thu', accountId: k5.hopThu.find(h => h.email === 'b@thu.local')!.id })
    ca('B11 chọn một hộp (accountId) ⇒ chỉ quét hộp đó', k6.hopThu.length === 1 && k6.hopThu[0].email === 'b@thu.local')

    // Tệp hỏng của thư MỚI ⇒ «lỗi mới»; kèm chữ khi bộ đo admin hỏi
    MAY['d@thu.local'] = { pass: 'pd', thu: [{ uid: 1, subject: 'TikTok For Business Receipt # VNTT100000000005', date: new Date(bayGio - 3 * GIO).toISOString(),
        tep: [{ ten: 'VNTT100000000005-VNTESTCLIENT-Invoice.pdf', noiDung: await taoPdf(trangMau({ so: 'VNTT100000000005', tong: '9,999,999', tong2: '9,999,999' })) }] }] }
    const { st: st4, prisma: p4 } = cuaHangGia([{ user: 'd@thu.local', pass: 'pd' }])
    const k7 = await quetHoaDonTikTokEmail(p4, { cheDo: 'chay-thu', kemVanBan: true })
    ca('B12 tệp đọc không chắc ở thư mới ⇒ loiMoi = 1, không phiếu; bộ đo kèm chữ PDF để sửa bộ đọc',
        k7.loiMoi === 1 && k7.moi === 0 && st4.expenses.length === 0 && (k7.vanBanLoi || []).length === 1
        && /Total Amount Due 9,999,999/.test(k7.vanBanLoi![0].vanBan), { loiMoi: k7.loiMoi, loi: k7.loi })
    const k8 = await quetHoaDonTikTokEmail(p4, { cheDo: 'tay' })
    ca('B13 không kemVanBan ⇒ KHÔNG trả chữ PDF (cron / nút Quét ngay)', k8.vanBanLoi === undefined)

    const { prisma: p5 } = cuaHangGia([{ user: 'c@thu.local', pass: 'sai' }])
    let loi: any = null
    try { await quetHoaDonTikTokEmail(p5, { cheDo: 'tay' }) } catch (e) { loi = e }
    ca('B14 hỏng hết hộp thư ⇒ ném kèm danh sách hộp (route trả 400 chỉ đúng hộp cần kết nối lại)', !!loi && Array.isArray(loi.hopThu) && loi.hopThu.length === 1)
    const { st: st6, prisma: p6 } = cuaHangGia([])
    st6.mailboxConfig = null
    let loi2: any = null
    try { await quetHoaDonTikTokEmail(p6, { cheDo: 'tay' }) } catch (e) { loi2 = e }
    ca('B15 chưa gắn hộp thư ⇒ báo rõ', /Chưa gắn hộp thư/.test(String(loi2?.message)))
    const k9 = await quetHoaDonTikTokEmail(prisma, { cheDo: 'chay-thu', soNgay: 60 })
    ca('B16 lùi 60 ngày ⇒ thấy cả thư 40 ngày trước', k9.mau.some(m => m.so === 'VNTT100000000009') || k9.loi.some(l => /VNTT100000000009/.test(l)), k9.mau)
}

// ═══ C. Duyệt phiếu chờ ghi sổ ══════════════════════════════════════════════════════════════════════════════════════
async function phanC() {
    console.log('\nC. Duyệt phiếu chi chờ ⇒ ghi sổ cùng khối')
    const { st, prisma } = cuaHangGia([])
    const authGia = (req: any, res: any, next: any) => {
        const vaiTro = String(req.headers['x-thu-vai-tro'] || '')
        if (!vaiTro) return res.status(401).json({ success: false, error: 'chưa đăng nhập (bộ soát)' })
        req.user = { userId: 'u1', email: 'u1@thu.local', role: vaiTro, storeSchema: 'thu_tiktok' }
        req.storePrisma = prisma
        next()
    }
    for (const l of (expensesRouter as any).stack) for (const s of l.route?.stack || []) if (s.handle === authMiddleware) s.handle = authGia
    const app = express()
    app.use(express.json())
    app.use('/api/expenses', expensesRouter)
    const sv = app.listen(0, '127.0.0.1')
    await new Promise(ok => sv.once('listening', ok))
    const cong = (sv.address() as AddressInfo).port
    // http.request + agent:false (mỗi lần một kết nối, đóng ngay) thay vì fetch: kết nối keep-alive của fetch còn đang
    // đóng lúc process.exit làm libuv trên Windows ném "UV_HANDLE_CLOSING" ⇒ mã thoát 127, check:all đỏ oan
    const duyet = (id: string, vaiTro = 'admin') => new Promise<{ ma: number; than: any }>((ok, hong) => {
        const r = http.request({
            host: '127.0.0.1', port: cong, path: `/api/expenses/${id}/approve`, method: 'POST', agent: false,
            headers: { 'x-thu-vai-tro': vaiTro, 'content-type': 'application/json', 'content-length': 2 },
        }, res => {
            let s = ''
            res.setEncoding('utf8')
            res.on('data', c => { s += c })
            res.on('end', () => { let than: any = null; try { than = JSON.parse(s) } catch { than = null } ok({ ma: Number(res.statusCode), than }) })
        })
        r.on('error', hong)
        r.end('{}')
    })
    const phieu = (id: string, them: any = {}) => st.expenses.push({
        id, status: 'pending', category: 'marketing', paidBy: 'bank', amount: 1_100_000, vatAmount: 0, branchId: null, bankAccountId: null,
        description: 'Quảng cáo TikTok — HĐ VNTT100000000001', supplierName: TEN_NCC_TIKTOK, date: ngayVn('2026-12-07'), ...them,
    })
    try {
        phieu('p1')
        const r1 = await duyet('p1')
        const j = st.journals.filter(x => x.reference === 'EXP-p1')
        ca('C1 duyệt ⇒ phiếu thành active + bút toán Nợ 6418 / Có 112 đúng số tiền, ngày hoá đơn', r1.ma === 200
            && st.expenses[0].status === 'active' && j.length === 1 && j[0].debitAccount === '6418' && j[0].creditAccount === '112'
            && j[0].amount === 1_100_000 && j[0].date === '2026-12-07' && !st.journals.some(x => x.reference === 'EXPVAT-p1'), { r1, j })
        const r2 = await duyet('p1')
        ca('C2 duyệt lần hai ⇒ 400, không ghi thêm bút toán', r2.ma === 400 && st.journals.length === 1, r2)
        const r3 = await duyet('p1', 'staff')
        ca('C3 nhân viên thường không duyệt được (403)', r3.ma === 403, r3)

        phieu('p2', { date: ngayVn('2026-10-15'), amount: 500_000 })
        st.khoaDen = '2026-10-31'
        const r4 = await duyet('p2')
        ca('C4 kỳ đã khoá sổ ⇒ 423 PERIOD_LOCKED, phiếu VẪN chờ, không bút toán (khối quay đầu)', r4.ma === 423 && r4.than?.code === 'PERIOD_LOCKED'
            && st.expenses.find(e => e.id === 'p2')!.status === 'pending' && !st.journals.some(x => x.reference === 'EXP-p2'), r4)
        st.khoaDen = null

        phieu('p3', { category: 'utilities', paidBy: 'cash', amount: 1_100_000, vatAmount: 100_000, supplierName: 'Điện lực (giả)' })
        const r5 = await duyet('p3')
        const j3 = st.journals.filter(x => /-p3$/.test(x.reference))
        ca('C5 doanh nghiệp: phiếu có VAT ⇒ tách 1331, tiền mặt ⇒ Có 111', r5.ma === 200
            && j3.some(x => x.reference === 'EXP-p3' && x.amount === 1_000_000 && x.creditAccount === '111')
            && j3.some(x => x.reference === 'EXPVAT-p3' && x.debitAccount === '1331' && x.amount === 100_000), j3)
        st.loaiHinh = 'household'
        phieu('p4', { category: 'utilities', paidBy: 'cash', amount: 1_100_000, vatAmount: 100_000 })
        const r6 = await duyet('p4')
        const j4 = st.journals.filter(x => /-p4$/.test(x.reference))
        ca('C6 hộ kinh doanh: KHÔNG tách 1331 — cả số tiền vào chi phí', r6.ma === 200 && j4.length === 1 && j4[0].amount === 1_100_000, j4)
        const r7 = await duyet('khong-co')
        ca('C7 phiếu không có ⇒ 404', r7.ma === 404)
    } finally {
        await new Promise(ok => sv.close(() => ok(null)))
    }
}

// ═══ D. Soát văn bản ════════════════════════════════════════════════════════════════════════════════════════════════
function phanD() {
    console.log('\nD. Soát văn bản')
    const cron = doc('src/cron/hoaDonXmlEmailCron.ts')
    ca('D1 cron 23:00 gọi phần TikTok sau phần XML, lỗi riêng có try/catch',
        /await luotTikTok\(sp, st\.code\)/.test(cron) && /quetHoaDonTikTokEmail\(sp, \{ cheDo: 'tu-dong' \}\)/.test(cron))
    ca('D2 cron chỉ báo tin khi có phiếu MỚI hoặc lỗi của thư mới (loiMoi) — không nhắc tệp hỏng cũ mỗi đêm',
        /kq\.moi > 0 \|\| kq\.loiMoi > 0/.test(cron) && !/kq\.loi\.length\) await baoTin/.test(cron))
    const mb = doc('src/routes/mailbox.ts')
    ca('D3 nút «Quét ngay» trả thêm data.tiktok, hỏng riêng không làm hỏng kết quả XML',
        /data\.tiktok = await quetHoaDonTikTokEmail\(req\.storePrisma!, \{ cheDo: 'tay', soNgay, accountId \}\)/.test(mb) && /data\.tiktok = \{ loiChung/.test(mb))
    const ad = doc('src/routes/admin.ts')
    ca('D4 cổng admin: đo (chạy thử, kèm chữ khi vanBan=1) + quét ghi', /router\.get\('\/do-hoa-don-tiktok-email'/.test(ad)
        && /cheDo: 'chay-thu'[^}]*kemVanBan/.test(ad) && /router\.post\('\/quet-hoa-don-tiktok-email'/.test(ad))
    const sv = doc('src/services/hoaDonTikTokEmail.ts')
    ca('D5 quét mở hộp thư CHỈ ĐỌC và không ghi gì vào hộp thư', /readOnly: true/.test(sv) && !/messageFlagsAdd|messageDelete|messageMove/.test(sv))
    const pkg = JSON.parse(doc('package.json'))
    ca('D6 có trong check:all', String(pkg.scripts['check:all-goc']).includes('check:hoa-don-tiktok') && !!pkg.scripts['check:hoa-don-tiktok'])
    ca('D7 «Chi phí (30 ngày)» ở chi tiết chi nhánh chỉ đếm phiếu đã duyệt, bỏ trả nợ NCC (phiếu chờ duyệt từ hộp thư không lọt vào)',
        /prisma\.expense\.aggregate\(\{\s*where: \{ \.\.\.locCN, date: \{ gte: thirtyDaysAgo \}, \.\.\.DIEU_KIEN_CHI_PHI_HIEU_LUC \}/.test(doc('src/routes/branches.ts')))
}

async function main() {
    datMayGia()
    phanA()
    await phanB()
    await phanC()
    phanD()
    __datImapGia(null)
    console.log(`\n${dat}/${dat + hong} ca đạt`)
    process.exit(hong ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
