import { Router, Response } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { requirePermission } from '../middleware/permissionMiddleware'


import { errMsg } from '../lib/errorResponse'
import { moTaLoi } from '../lib/gomLoi'
import {
    loadMailboxAccounts, suaDanhSachHopThu, themHopThu, thuDangNhap, withImap, imapHostOf, voiHanGio,
    laLoiDangNhap, moTaLoiHopThu, idHopThu, TOI_DA_HOP_THU, type HopThu,
} from '../lib/hopThuImap'
import { hoaDonDaCo, chuanMst } from '../lib/hoaDonDauVao'
import {
    quetHoaDonXmlEmail, danhSachHoaDonXml, phanTichHoaDonXml, danhDauDaNhap,
    chuyenThanhChiPhi, boQuaHoaDonXml, veNhapHang, trongHangDoiXml,
} from '../services/hoaDonXmlEmail'
import { quetHoaDonTikTokEmail } from '../services/hoaDonTikTokEmail'

// ═══════════════════════════════════════════════════════════════════════════════
//  HỘP THƯ CỬA HÀNG (2026-08-04) — check mail ngay trong dashboard.
//
//  Cấu hình RIÊNG (StoreSettings.mailboxConfig): Gmail check thư là tài khoản
//  KHÁC với mail gửi CRM (smtpConfig) — gắn ngay trên trang Hộp Thư bằng
//  email + App Password (Gmail: bật 2FA rồi tạo ở myaccount.google.com/apppasswords).
//  Đọc CHỈ-XEM (mailbox mở readOnly) — không đánh dấu đã đọc, không xoá thư.
//
//  NHIỀU HỘP THƯ (06/12/2026): gắn tối đa TOI_DA_HOP_THU hộp, đọc từng hộp hoặc
//  "Tất cả hộp thư" (?account=all — gộp, mới → cũ). Trang CŨ không gửi ?account
//  ⇒ mọi đường vẫn chạy trên hộp thư ĐẦU như trước (trang cũ còn trong bộ nhớ
//  đệm trình duyệt vài phút sau khi máy chủ lên bản mới).
// ═══════════════════════════════════════════════════════════════════════════════

const router = Router()

// Cấu hình + kết nối IMAP: lib/hopThuImap.ts (dùng chung với cron đọc hoá đơn XML, 26/09/2026)

const moTaHop = (h: HopThu) => ({ id: h.id, email: h.user, imapHost: imapHostOf(h), addedAt: h.addedAt })

/** ?account= ⇒ 'all' | hộp thư | null (không thấy). Thiếu tham số ⇒ hộp ĐẦU (trang cũ). */
function chonHop(ds: HopThu[], account: unknown): HopThu | 'all' | null {
    const a = typeof account === 'string' ? account.trim() : ''
    if (a === 'all') return 'all'
    if (!a) return ds[0] || null
    return ds.find(h => h.id === a) || null
}

/** Lỗi trả trang: đăng nhập hỏng ⇒ 400 + câu dặn kết nối lại; còn lại ⇒ 500. */
function guiLoiHop(res: Response, e: unknown, h?: HopThu) {
    const dn = laLoiDangNhap(e)
    res.status(dn ? 400 : 500).json({
        success: false,
        error: dn ? `${h ? h.user + ': ' : ''}${moTaLoiHopThu(e, h)} — bấm "Kết nối lại" để nhập lại.` : (h ? `${h.user}: ` : '') + moTaLoiHopThu(e, h),
        ...(h ? { accountId: h.id } : {}),
        authError: dn,
    })
}

// GET /api/mailbox/status — đã gắn mail chưa, những hộp nào (email/imapHost = hộp ĐẦU, cho trang cũ)
router.get('/status', authMiddleware, requirePermission('mailbox.view'), async (req: AuthRequest, res: Response) => {
    const ds = await loadMailboxAccounts(req.storePrisma!)
    res.json({
        success: true,
        data: {
            configured: ds.length > 0,
            email: ds[0]?.user || null,
            imapHost: ds[0] ? imapHostOf(ds[0]) : null,
            accounts: ds.map(moTaHop),
            maxAccounts: TOI_DA_HOP_THU,
        },
    })
})

// POST /api/mailbox/connect {email, appPassword, host?, accountId?} — THỬ ĐĂNG NHẬP THẬT
// trước khi lưu: sai App Password thì báo ngay tại chỗ, không lưu cấu hình hỏng.
// Không accountId ⇒ THÊM hộp mới (trùng địa chỉ đã gắn ⇒ cập nhật mật khẩu hộp đó).
// Có accountId ⇒ «Kết nối lại» đúng hộp đó (giữ chỗ trong danh sách, được đổi địa chỉ).
router.post('/connect', authMiddleware, requirePermission('mailbox.manage'), async (req: AuthRequest, res: Response) => {
    const email = String(req.body?.email || '').trim()
    const pass = String(req.body?.appPassword || '').replace(/\s+/g, '') // App Password Google hay dán kèm khoảng trắng
    const host = String(req.body?.host || '').trim() || undefined
    const thay = String(req.body?.accountId || '').trim() || null
    if (!email || !pass) return res.status(400).json({ success: false, error: 'Cần email và App Password' })
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) return res.status(400).json({ success: false, error: 'Địa chỉ email không hợp lệ' })
    if (host && !/^[a-z0-9.-]+$/i.test(host)) return res.status(400).json({ success: false, error: 'Máy chủ IMAP không hợp lệ (vd: imap.zoho.com)' })
    try {
        const prisma = req.storePrisma!
        const ds0 = await loadMailboxAccounts(prisma)
        if (thay && !ds0.some(h => h.id === thay)) return res.status(404).json({ success: false, error: 'Hộp thư cần kết nối lại không còn trong danh sách — tải lại trang' })
        if (!thay && ds0.length >= TOI_DA_HOP_THU && !ds0.some(h => h.id === idHopThu(email))) {
            return res.status(400).json({ success: false, error: `Đã gắn đủ ${TOI_DA_HOP_THU} hộp thư — gỡ bớt một hộp rồi thêm` })
        }

        const cfg = { user: email, pass, host }
        try {
            await thuDangNhap(cfg)
        } catch (e) {
            return res.status(400).json({ success: false, error: moTaLoiHopThu(e, cfg), authError: laLoiDangNhap(e) })
        }

        const ds = await suaDanhSachHopThu(prisma, cu => themHopThu(cu, cfg, { thay }))
        const moi = ds.find(h => h.id === idHopThu(email))!
        res.json({ success: true, data: { ...moTaHop(moi), accounts: ds.map(moTaHop) } })
    } catch (err: any) {
        res.status(Number(err?.status) || 500).json({ success: false, error: moTaLoi(err).slice(0, 300) })
    }
})

// DELETE /api/mailbox/accounts/:id — gỡ MỘT hộp thư (thư gốc không bị đụng tới)
router.delete('/accounts/:id', authMiddleware, requirePermission('mailbox.manage'), async (req: AuthRequest, res: Response) => {
    try {
        const id = String(req.params.id || '')
        let co = false
        const ds = await suaDanhSachHopThu(req.storePrisma!, cu => {
            co = cu.some(h => h.id === id)
            return cu.filter(h => h.id !== id)
        })
        if (!co) return res.status(404).json({ success: false, error: 'Không thấy hộp thư này (có thể đã gỡ ở máy khác)' })
        res.json({ success: true, data: { accounts: ds.map(moTaHop) } })
    } catch (err: any) {
        res.status(Number(err?.status) || 500).json({ success: false, error: moTaLoi(err).slice(0, 300) })
    }
})

// DELETE /api/mailbox — trang CŨ (một hộp thư) bấm «Gỡ»: gỡ hộp ĐẦU — đúng hộp trang cũ đang hiện, không gỡ cả loạt
router.delete('/', authMiddleware, requirePermission('mailbox.manage'), async (req: AuthRequest, res: Response) => {
    try {
        await suaDanhSachHopThu(req.storePrisma!, cu => cu.slice(1))
        res.json({ success: true })
    } catch (err: any) {
        res.status(Number(err?.status) || 500).json({ success: false, error: moTaLoi(err).slice(0, 300) })
    }
})

interface DongThu { uid: number; subject: string; fromName: string; fromAddress: string; date: string; seen: boolean; hasAttachments: boolean }
interface KetQuaDoc { total: number; unseen: number; matched: number | null; searched: boolean; messages: DongThu[] }

/** Cây MIME có phần đính kèm (tên tệp / disposition attachment) — chỉ đọc cấu trúc, không tải thân thư. */
function coDinhKem(node: any): boolean {
    if (!node) return false
    if (String(node.disposition || '').toLowerCase() === 'attachment') return true
    if (node.dispositionParameters?.filename || (node.parameters?.name && !/^text\//i.test(String(node.type || '')))) return true
    return Array.isArray(node.childNodes) && node.childNodes.some(coDinhKem)
}

/** N thư mới nhất (hoặc khớp tìm kiếm / chưa đọc) của MỘT hộp thư, mới → cũ. */
async function docThuMoi(h: HopThu, o: { limit: number; q: string; unreadOnly: boolean }): Promise<KetQuaDoc> {
    return withImap(h, async (client) => {
        const lock = await client.getMailboxLock('INBOX', { readOnly: true })
        try {
            const total = Number(client.mailbox?.exists || 0)
            if (total === 0) return { total: 0, unseen: 0, matched: o.q || o.unreadOnly ? 0 : null, searched: !!(o.q || o.unreadOnly), messages: [] }
            const status = await client.status('INBOX', { unseen: true })

            // Tìm kiếm chạy TRÊN SÀN GMAIL (IMAP SEARCH) chứ không lọc mảng
            // 40 thư đã tải — gõ tên shop/mã đơn là moi được thư cũ nhiều
            // tháng. Không có từ khoá thì lấy N thư mới nhất như cũ.
            let range: string | number[]
            let matched: number | null = null
            if (o.q || o.unreadOnly) {
                const criteria: any = o.q
                    ? { or: [{ subject: o.q }, { from: o.q }, { body: o.q }] }
                    : {}
                if (o.unreadOnly) criteria.seen = false
                const uids = await client.search(criteria, { uid: true }) as number[]
                matched = uids?.length || 0
                // `searched: true` để FE BIẾT CHẮC server đã lọc thật. Thiếu cờ này
                // thì bản server cũ (chưa có tìm kiếm) lặng lẽ trả 40 thư mới nhất
                // và màn hình vẫn ghi "40 kết quả" — đúng cảnh vừa gặp.
                if (matched === 0) return { total, unseen: Number(status?.unseen || 0), matched: 0, searched: true, messages: [] }
                range = uids.slice(-o.limit)   // mảng UID → fetch đúng những thư khớp
            } else {
                range = `${Math.max(1, total - o.limit + 1)}:*`
            }

            const out: DongThu[] = []
            const fetchOpts = { uid: true, envelope: true, flags: true, internalDate: true, bodyStructure: true }
            const iter = Array.isArray(range)
                ? client.fetch(range as any, fetchOpts, { uid: true })
                : client.fetch(range, fetchOpts)
            for await (const msg of iter) {
                const env = msg.envelope || {}
                const sender = (env.from && env.from[0]) || {}
                out.push({
                    uid: msg.uid,
                    subject: env.subject || '(không tiêu đề)',
                    fromName: sender.name || '',
                    fromAddress: sender.address || '',
                    date: (msg.internalDate || env.date || new Date()).toISOString?.() || String(msg.internalDate),
                    seen: msg.flags?.has ? msg.flags.has('\\Seen') : false,
                    hasAttachments: coDinhKem(msg.bodyStructure),
                })
            }
            out.sort((a, b) => (a.date < b.date ? 1 : -1))
            return { total, unseen: Number(status?.unseen || 0), matched, searched: matched !== null, messages: out }
        } finally {
            lock.release()
        }
    })
}

/** Gộp kết quả nhiều hộp thư (THUẦN — scripts/check-hop-thu-nhieu.ts): mới → cũ, cắt `limit`; hộp lỗi đứng riêng. */
export function gopHopThu(
    ket: Array<{ h: { id: string; user: string }; kq?: KetQuaDoc; loi?: { error: string; authError: boolean } }>,
    limit: number,
) {
    const ok = ket.filter(k => k.kq)
    const searched = ok.some(k => k.kq!.searched)
    const messages = ok
        .flatMap(k => k.kq!.messages.map(m => ({ ...m, accountId: k.h.id, accountEmail: k.h.user })))
        .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
        .slice(0, limit)
    return {
        total: ok.reduce((s, k) => s + k.kq!.total, 0),
        unseen: ok.reduce((s, k) => s + k.kq!.unseen, 0),
        matched: searched ? ok.reduce((s, k) => s + (k.kq!.matched ?? k.kq!.messages.length), 0) : null,
        searched,
        messages,
        accounts: ket.map(k => k.kq
            ? { id: k.h.id, email: k.h.user, total: k.kq.total, unseen: k.kq.unseen, matched: k.kq.matched }
            : { id: k.h.id, email: k.h.user, total: null, unseen: null, matched: null, error: k.loi?.error || 'lỗi không rõ', authError: !!k.loi?.authError }),
    }
}

// GET /api/mailbox/messages?account=<id|all>&limit=40&search=&unread=1 — thư mới nhất trong INBOX (mới → cũ)
router.get('/messages', authMiddleware, requirePermission('mailbox.view'), async (req: AuthRequest, res: Response) => {
    const ds = await loadMailboxAccounts(req.storePrisma!)
    if (!ds.length) return res.status(400).json({ success: false, error: 'Chưa gắn hộp thư — dùng nút Thêm hộp thư ngay trên trang Hộp Thư' })
    const chon = chonHop(ds, req.query.account)
    if (!chon) return res.status(404).json({ success: false, error: 'Không thấy hộp thư này (có thể đã gỡ) — tải lại trang' })
    const o = {
        limit: Math.min(100, Math.max(1, Number(req.query.limit) || 30)),
        q: String(req.query.search || '').trim(),
        unreadOnly: String(req.query.unread || '') === '1',
    }

    if (chon !== 'all') {
        try {
            const kq = await docThuMoi(chon, o)
            return res.json({ success: true, data: gopHopThu([{ h: chon, kq }], o.limit) })
        } catch (err) {
            // Sai App Password / Gmail chặn là lỗi hay gặp nhất — nói thẳng thay vì 500 câm
            return guiLoiHop(res, err, chon)
        }
    }

    // TẤT CẢ: đọc song song, mỗi hộp hạn 40 giây — một hộp hỏng/treo không làm trống cả trang
    const ket = await Promise.all(ds.map(h => voiHanGio(docThuMoi(h, o), 40_000, `Đọc ${h.user}`).then(
        kq => ({ h, kq }),
        (e: unknown) => ({ h, loi: { error: moTaLoiHopThu(e, h), authError: laLoiDangNhap(e) } }),
    )))
    res.json({ success: true, data: gopHopThu(ket, o.limit) })
})

/** Chạy `viec` lần lượt trên các hộp thư (tuần tự: quét nặng, pool 1 kết nối) — hộp hỏng không chặn hộp khác. */
async function quetTungHop<T>(ds: HopThu[], viec: (h: HopThu) => Promise<T>) {
    const xong: Array<{ h: HopThu; kq: T }> = []
    const loi: Array<{ id: string; email: string; error: string; authError: boolean }> = []
    for (const h of ds) {
        try { xong.push({ h, kq: await viec(h) }) }
        catch (e) { loi.push({ id: h.id, email: h.user, error: moTaLoiHopThu(e, h), authError: laLoiDangNhap(e) }) }
    }
    return { xong, loi }
}

/** body.accountId: thiếu / 'all' ⇒ mọi hộp; id ⇒ hộp đó; id lạ ⇒ null. */
function hopCanQuet(ds: HopThu[], accountId: unknown): HopThu[] | null {
    const a = typeof accountId === 'string' ? accountId.trim() : ''
    if (!a || a === 'all') return ds
    const h = ds.find(x => x.id === a)
    return h ? [h] : null
}

const cauLoiHop = (loi: Array<{ email: string; error: string }>) =>
    loi.length ? ` ⚠ ${loi.length} hộp thư không đọc được — ${loi.map(l => `${l.email}: ${l.error}`).join('; ').slice(0, 300)}.` : ''

// POST /api/mailbox/scan-transactions {bankAccountId, days?, accountId?}
// Quét thư báo giao dịch ngân hàng → tạo BankTransaction CHƯA đối soát, chảy
// vào đúng màn E-Banking sẵn có (đối soát, gắn phiếu thu/chi).
router.post('/scan-transactions', authMiddleware, requirePermission('mailbox.manage'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const ds = await loadMailboxAccounts(prisma)
        if (!ds.length) return res.status(400).json({ success: false, error: 'Chưa gắn hộp thư' })
        const hop = hopCanQuet(ds, req.body?.accountId)
        if (!hop) return res.status(404).json({ success: false, error: 'Không thấy hộp thư đã chọn — tải lại trang' })

        const bankAccountId = String(req.body?.bankAccountId || '').trim()
        if (!bankAccountId) return res.status(400).json({ success: false, error: 'Chọn tài khoản ngân hàng để ghi giao dịch vào' })
        const acc = await prisma.bankAccount.findUnique({ where: { id: bankAccountId } }).catch(() => null)
        if (!acc) return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản ngân hàng' })

        const days = Math.min(180, Math.max(1, Number(req.body?.days) || 30))
        const since = new Date(Date.now() - days * 86400_000)
        const CAP = 200

        const { parseBankEmail } = await import('../services/bankEmailParser')
        const { simpleParser } = require('mailparser') as typeof import('mailparser')

        const parsed: any[] = []
        let scanned = 0
        const { loi: hopLoi } = await quetTungHop(hop, h => withImap(h, async (client) => {
            const lock = await client.getMailboxLock('INBOX', { readOnly: true })
            try {
                const uids = await client.search({ since, from: 'mbbank.com.vn' }, { uid: true }) as number[]
                if (!uids?.length) return
                for (const uid of uids.slice(-CAP)) {
                    const msg = await client.fetchOne(String(uid), { source: true, envelope: true }, { uid: true })
                    if (!msg?.source) continue
                    scanned++
                    const mail = await simpleParser(msg.source)
                    const tx = parseBankEmail({
                        subject: mail.subject || '',
                        from: mail.from?.text || '',
                        text: mail.text || '',
                        html: typeof mail.html === 'string' ? mail.html : null,
                        receivedAt: mail.date || undefined,
                    })
                    if (tx) parsed.push(tx)
                }
            } finally { lock.release() }
        }))
        if (hopLoi.length === hop.length) {
            return res.status(hopLoi.every(l => l.authError) ? 400 : 500).json({ success: false, error: 'Không đọc được hộp thư nào: ' + hopLoi.map(l => `${l.email} — ${l.error}`).join('; ').slice(0, 400), accounts: hopLoi })
        }

        // Chống trùng theo SỐ THAM CHIẾU — quét lại nhiều lần (hay cùng thư nằm ở hai hộp thư) vẫn không nhân đôi
        const refs = parsed.map(p => p.referenceNo)
        const existing = refs.length
            ? await prisma.bankTransaction.findMany({ where: { referenceNo: { in: refs } }, select: { referenceNo: true } })
            : []
        const seen = new Set(existing.map((e: any) => e.referenceNo))

        let created = 0, duplicate = 0
        const samples: any[] = []
        for (const p of parsed) {
            if (seen.has(p.referenceNo)) { duplicate++; continue }
            seen.add(p.referenceNo)
            await prisma.bankTransaction.create({
                data: {
                    bankAccountId, type: p.type, amount: p.amount,
                    description: p.description,
                    transactionDate: p.transactionDate, date: p.transactionDate,
                    reference: p.referenceNo, referenceNo: p.referenceNo,
                    counterpartyName: p.counterpartyName || null,
                    counterpartyAccount: p.counterpartyAccount || null,
                    isReconciled: false,
                    notes: 'Bóc tự động từ email ngân hàng',
                    branchId: acc.branchId || null,
                },
            })
            created++
            if (samples.length < 5) samples.push({ ref: p.referenceNo, type: p.type, amount: p.amount, desc: p.description.slice(0, 60) })
        }

        // CỐ Ý KHÔNG cộng/trừ số dư tài khoản: email chỉ là lát cắt (có thư bị
        // xoá, lọc vào thư mục khác, ngân hàng khác chưa hỗ trợ). Lấy số dư từ
        // nguồn không đầy đủ sẽ làm lệch sổ mà không ai biết. Số dư vẫn do sao
        // kê CSV / nhập tay quyết định.
        res.json({
            success: true,
            data: {
                scanned, parsed: parsed.length, created, duplicate,
                skipped: scanned - parsed.length,
                samples,
                mailboxes: hop.length, failedMailboxes: hopLoi,
                message: `Quét ${scanned} thư ngân hàng${hop.length > 1 ? ` trong ${hop.length - hopLoi.length} hộp thư` : ''}: thêm ${created} giao dịch mới` +
                    `${duplicate ? `, bỏ qua ${duplicate} đã có` : ''}` +
                    `${scanned - parsed.length ? `, ${scanned - parsed.length} thư không phải giao dịch thành công` : ''}. ` +
                    `Vào E-Banking để đối soát và lên phiếu thu/chi.` + cauLoiHop(hopLoi),
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// POST /api/mailbox/scan-invoices {days?, accountId?} — bóc HOÁ ĐƠN ĐẦU VÀO từ thư thông
// báo phát hành HĐĐT của nhà cung cấp → phiếu chi CHỜ DUYỆT (status 'pending',
// không lọt vào thống kê cho tới khi người dùng duyệt).
router.post('/scan-invoices', authMiddleware, requirePermission('mailbox.manage'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const ds = await loadMailboxAccounts(prisma)
        if (!ds.length) return res.status(400).json({ success: false, error: 'Chưa gắn hộp thư' })
        const hop = hopCanQuet(ds, req.body?.accountId)
        if (!hop) return res.status(404).json({ success: false, error: 'Không thấy hộp thư đã chọn — tải lại trang' })

        const days = Math.min(365, Math.max(1, Number(req.body?.days) || 90))
        const since = new Date(Date.now() - days * 86400_000)
        const CAP = 300

        // MST của chính cửa hàng — để không nhận nhầm mình làm nhà cung cấp
        const ownTaxCode = await prisma.eInvoiceConfig.findFirst({ select: { taxCode: true } })
            .then((c: any) => c?.taxCode || '').catch(() => '')

        const { parseEInvoiceEmail } = await import('../services/einvoiceEmailParser')
        const { simpleParser } = require('mailparser') as typeof import('mailparser')

        const found: any[] = []
        let scanned = 0
        const { loi: hopLoi } = await quetTungHop(hop, h => withImap(h, async (client) => {
            const lock = await client.getMailboxLock('INBOX', { readOnly: true })
            try {
                // Quét theo TIÊU ĐỀ chứ không theo người gửi: mỗi NCC dùng một
                // nhà cung cấp phần mềm HĐĐT khác nhau (softdreams, vnpt, viettel,
                // misa…), lọc theo địa chỉ gửi sẽ sót hàng loạt.
                const uids = await client.search({ since, or: [{ subject: 'hóa đơn điện tử' }, { subject: 'hoá đơn điện tử' }, { subject: 'Hoa don dien tu' }] }, { uid: true }) as number[]
                if (!uids?.length) return
                for (const uid of uids.slice(-CAP)) {
                    const msg = await client.fetchOne(String(uid), { source: true }, { uid: true })
                    if (!msg?.source) continue
                    scanned++
                    const mail = await simpleParser(msg.source)
                    const inv = parseEInvoiceEmail({
                        subject: mail.subject || '',
                        from: mail.from?.text || '',
                        text: mail.text || '',
                        html: typeof mail.html === 'string' ? mail.html : null,
                        ownTaxCode,
                    })
                    if (inv) found.push(inv)
                }
            } finally { lock.release() }
        }))
        if (hopLoi.length === hop.length) {
            return res.status(hopLoi.every(l => l.authError) ? 400 : 500).json({ success: false, error: 'Không đọc được hộp thư nào: ' + hopLoi.map(l => `${l.email} — ${l.error}`).join('; ').slice(0, 400), accounts: hopLoi })
        }

        const keys = found.map(f => f.dedupKey)
        const existing = keys.length
            ? await prisma.expense.findMany({ where: { sourceRef: { in: keys } }, select: { sourceRef: true } })
            : []
        const seen = new Set(existing.map((e: any) => e.sourceRef))

        let created = 0, duplicate = 0
        const samples: any[] = []
        const errors: string[] = []
        for (const inv of found) {
            if (seen.has(inv.dedupKey)) { duplicate++; continue }
            seen.add(inv.dedupKey)
            /* 26/09/2026: sourceRef chỉ chặn trùng với CHÍNH đường quét thân thư. Cùng hoá
             * đơn có thể đã vào sổ qua đường khác — nhập hàng từ file XML (phiếu nhập),
             * hàng đợi XML tự đọc cuối ngày — tạo thêm phiếu chi là tiền vào sổ hai lần. */
            const namHd = inv.invoiceDate ? new Date(inv.invoiceDate).getFullYear() : null
            const trongSo = await hoaDonDaCo(prisma, { mst: chuanMst(inv.sellerTaxCode), so: inv.invoiceNo, kyHieu: inv.invoiceSymbol, tenNcc: inv.sellerName, nam: namHd }).catch(() => null)
            if (trongSo || await trongHangDoiXml(prisma, inv.sellerTaxCode || '', inv.invoiceNo).catch(() => false)) { duplicate++; continue }
            try {
            await prisma.expense.create({
                data: {
                    description: `HĐ ${inv.invoiceSymbol || ''} số ${inv.invoiceNo} — ${inv.sellerName || 'NCC'}`.slice(0, 300),
                    amount: inv.totalAmount,
                    category: 'Hoá đơn đầu vào',
                    date: inv.invoiceDate || new Date(),
                    status: 'pending',           // CHỜ DUYỆT — chưa vào thống kê
                    vatAmount: inv.vatAmount || 0,
                    supplierName: inv.sellerName || null,
                    supplierTaxCode: inv.sellerTaxCode || null,
                    invoiceNo: inv.invoiceNo,
                    invoiceSymbol: inv.invoiceSymbol || null,
                    invoiceDate: inv.invoiceDate || null,
                    lookupCode: inv.lookupCode || null,
                    taxAuthorityCode: inv.taxAuthorityCode || null,
                    sourceRef: inv.dedupKey,
                    branchId: (req.user as any)?.branchId || null,
                },
            })
            created++
            if (samples.length < 5) samples.push({ no: inv.invoiceNo, seller: inv.sellerName, total: inv.totalAmount, vat: inv.vatAmount })
            } catch (e: any) {
                // MỘT phiếu ghi lỗi (thiếu cột, dữ liệu lạ…) không được giết cả
                // mẻ quét — báo rõ hoá đơn nào lỗi gì để còn biết đường sửa.
                errors.push(`HĐ ${inv.invoiceNo}: ${e?.message?.slice(0, 150) || 'lỗi ghi DB'}`)
            }
        }

        res.json({
            success: true,
            data: {
                scanned, parsed: found.length, created, duplicate, samples, errors,
                mailboxes: hop.length, failedMailboxes: hopLoi,
                message: `Quét ${scanned} thư hoá đơn${hop.length > 1 ? ` trong ${hop.length - hopLoi.length} hộp thư` : ''}: thêm ${created} phiếu chi CHỜ DUYỆT` +
                    `${duplicate ? `, bỏ qua ${duplicate} đã có` : ''}` +
                    `${errors.length ? `, ${errors.length} phiếu LỖI GHI: ${errors[0]}` : ''}` +
                    `. Vào Chi phí để soát rồi duyệt — phiếu chờ chưa tính vào sổ.` + cauLoiHop(hopLoi),
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// GET /api/mailbox/messages/:uid?account=<id> — nội dung đầy đủ một thư (thiếu account ⇒ hộp ĐẦU, cho trang cũ)
router.get('/messages/:uid', authMiddleware, requirePermission('mailbox.view'), async (req: AuthRequest, res: Response) => {
    const ds = await loadMailboxAccounts(req.storePrisma!)
    if (!ds.length) return res.status(400).json({ success: false, error: 'Chưa cấu hình email' })
    const h = chonHop(ds, req.query.account)
    if (!h || h === 'all') return res.status(404).json({ success: false, error: 'Không thấy hộp thư của thư này — tải lại trang' })
    const uid = Number(req.params.uid)
    if (!uid) return res.status(400).json({ success: false, error: 'uid không hợp lệ' })
    try {
        const data = await withImap(h, async (client) => {
            const lock = await client.getMailboxLock('INBOX', { readOnly: true })
            try {
                const msg = await client.fetchOne(String(uid), { source: true }, { uid: true })
                if (!msg?.source) return null
                const { simpleParser } = require('mailparser') as typeof import('mailparser')
                const mail = await simpleParser(msg.source)
                return {
                    uid,
                    accountId: h.id,
                    accountEmail: h.user,
                    subject: mail.subject || '(không tiêu đề)',
                    from: mail.from?.text || '',
                    fromName: mail.from?.value?.[0]?.name || '',
                    fromAddress: mail.from?.value?.[0]?.address || '',
                    to: Array.isArray(mail.to) ? mail.to.map(t => t.text).join(', ') : (mail.to?.text || ''),
                    date: mail.date?.toISOString() || null,
                    text: mail.text || '',
                    // FE sanitize bằng DOMPurify trước khi render — server trả thô
                    html: typeof mail.html === 'string' ? mail.html : null,
                    attachments: (mail.attachments || []).map(a => ({ filename: a.filename || 'file', size: a.size || 0, contentType: a.contentType || '' })),
                }
            } finally {
                lock.release()
            }
        })
        if (!data) return res.status(404).json({ success: false, error: 'Không tìm thấy thư' })
        res.json({ success: true, data })
    } catch (err: any) {
        if (laLoiDangNhap(err)) return guiLoiHop(res, err, h)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

/* ═══════════════════════════════════════════════════════════════════════════════
 *  HOÁ ĐƠN XML ĐÍNH KÈM THƯ → HÀNG ĐỢI (26/09/2026) — services/hoaDonXmlEmail.ts
 *  Tự quét 23:00 mỗi ngày (cron/hoaDonXmlEmailCron.ts); các route dưới đây cho
 *  trang Nhập Hàng (mở hoá đơn vào form) và Hộp Thư (quét ngay, xem lượt cuối).
 * ═══════════════════════════════════════════════════════════════════════════════ */
const guiLoi = (res: Response, e: any) => res.status(Number(e?.status) || 500).json({ success: false, error: moTaLoi(e).slice(0, 400) })

// GET /api/mailbox/hoa-don-xml — hoá đơn đang chờ + phiếu chi tự tạo 14 ngày + lượt quét cuối
router.get('/hoa-don-xml', authMiddleware, requirePermission('import.view', 'mailbox.view'), async (req: AuthRequest, res: Response) => {
    try { res.json({ success: true, data: await danhSachHoaDonXml(req.storePrisma!) }) }
    catch (e: any) { guiLoi(res, e) }
})

// POST /api/mailbox/hoa-don-xml/quet {soNgay?, accountId?} — quét ngay (mặc định từ lượt trước; thiếu accountId ⇒ mọi hộp)
router.post('/hoa-don-xml/quet', authMiddleware, requirePermission('mailbox.manage', 'import.create'), async (req: AuthRequest, res: Response) => {
    try {
        const soNgay = Number(req.body?.soNgay) || undefined
        const accountId = typeof req.body?.accountId === 'string' && req.body.accountId.trim() ? req.body.accountId.trim() : undefined
        const data: any = await quetHoaDonXmlEmail(req.storePrisma!, { cheDo: 'tay', soNgay, accountId })
        // Hoá đơn quảng cáo TikTok (PDF, không XML) — cùng nút (08/12/2026). Hỏng riêng phần này thì
        // vẫn trả kết quả XML, kèm lỗi ở data.tiktok.loiChung
        try { data.tiktok = await quetHoaDonTikTokEmail(req.storePrisma!, { cheDo: 'tay', soNgay, accountId }) }
        catch (e: any) { data.tiktok = { loiChung: moTaLoi(e).slice(0, 300) } }
        res.json({ success: true, data })
    } catch (e: any) {
        // Hỏng hết hộp thư: kèm từng hộp để trang chỉ đúng hộp cần «Kết nối lại»
        if (Array.isArray(e?.hopThu)) return res.status(400).json({ success: false, error: moTaLoi(e).slice(0, 400), accounts: e.hopThu })
        guiLoi(res, e)
    }
})

// POST /api/mailbox/hoa-don-xml/:id/phan-tich — đọc + khớp mã, cùng dạng /import-data/parse-invoice
router.post('/hoa-don-xml/:id/phan-tich', authMiddleware, requirePermission('import.view', 'import.create'), async (req: AuthRequest, res: Response) => {
    try { res.json({ success: true, data: await phanTichHoaDonXml(req.storePrisma!, String(req.params.id)) }) }
    catch (e: any) { guiLoi(res, e) }
})

// POST /api/mailbox/hoa-don-xml/:id/da-nhap {importReceiptId} — đã lưu phiếu nhập từ hoá đơn này
router.post('/hoa-don-xml/:id/da-nhap', authMiddleware, requirePermission('import.create'), async (req: AuthRequest, res: Response) => {
    try {
        await danhDauDaNhap(req.storePrisma!, String(req.params.id), String(req.body?.importReceiptId || ''))
        res.json({ success: true })
    } catch (e: any) { guiLoi(res, e) }
})

// POST /api/mailbox/hoa-don-xml/:id/chi-phi — không phải hàng → phiếu chi CHỜ DUYỆT
router.post('/hoa-don-xml/:id/chi-phi', authMiddleware, requirePermission('import.create', 'expenses'), async (req: AuthRequest, res: Response) => {
    try { res.json({ success: true, data: await chuyenThanhChiPhi(req.storePrisma!, String(req.params.id)) }) }
    catch (e: any) { guiLoi(res, e) }
})

// POST /api/mailbox/hoa-don-xml/:id/bo-qua
router.post('/hoa-don-xml/:id/bo-qua', authMiddleware, requirePermission('import.create'), async (req: AuthRequest, res: Response) => {
    try { await boQuaHoaDonXml(req.storePrisma!, String(req.params.id)); res.json({ success: true }) }
    catch (e: any) { guiLoi(res, e) }
})

// POST /api/mailbox/hoa-don-xml/:id/ve-nhap-hang — phiếu chi tự tạo nhầm → huỷ (khi còn chờ) + về hàng đợi
router.post('/hoa-don-xml/:id/ve-nhap-hang', authMiddleware, requirePermission('import.create'), async (req: AuthRequest, res: Response) => {
    try { await veNhapHang(req.storePrisma!, String(req.params.id)); res.json({ success: true }) }
    catch (e: any) { guiLoi(res, e) }
})

export default router
