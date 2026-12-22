// ─────────────────────────────────────────────────────────────────────────────
//  HỘP THƯ CỬA HÀNG — cấu hình + kết nối IMAP dùng chung (tách từ
//  routes/mailbox.ts 26/09/2026 để cron đọc hoá đơn XML dùng cùng một đường).
//
//  Cấu hình RIÊNG (StoreSettings.mailboxConfig): Gmail check thư là tài khoản
//  KHÁC với mail gửi CRM (smtpConfig), không dùng chung, không fallback.
//  Mọi thao tác mở hộp thư ở chế độ CHỈ ĐỌC — không đánh dấu đã đọc, không xoá.
//
//  NHIỀU HỘP THƯ (06/12/2026 — chủ shop: «phần hộp thư có thể kết nối nhiều mail
//  cùng lúc»). Cột vẫn là MỘT chuỗi JSON, đọc được hai dạng:
//    - dạng cũ (≤ 06/12): {user, pass, host?}            = một hộp thư
//    - dạng mới:          {v: 2, accounts: [{id, user, pass, host?, addedAt}]}
//  Ghi luôn dạng mới; gỡ hết ⇒ NULL (cron 23:00 + bộ đo admin coi "khác rỗng" là
//  đã gắn — để mảng rỗng là cron đi mở hộp thư không có). Không cần migrate: cột
//  giữ nguyên, hộp thư đang gắn (dạng cũ) hiện thành hộp thư đầu tiên.
//  id = 12 ký tự hex đầu sha256(email viết thường): bền qua lần đổi dạng, và trang
//  gọi /messages?account=<id> không đưa địa chỉ email lên URL / nhật ký máy chủ.
//  addedAt = null ⇒ hộp thư có từ TRƯỚC khi có nhiều hộp thư (các lượt quét XML cũ
//  không ghi theo hộp thư — xem mocQuetCuaHopThu trong services/hoaDonXmlEmail.ts).
// ─────────────────────────────────────────────────────────────────────────────
import crypto from 'crypto'

export interface MailboxCfg { user: string; pass: string; host?: string }

export interface HopThu extends MailboxCfg {
    id: string
    /** ISO lúc gắn; null = hộp thư dạng cũ (gắn trước 06/12/2026) */
    addedAt: string | null
}

/** Trần số hộp thư một cửa hàng — mỗi lần mở trang là một kết nối IMAP cho MỖI hộp. */
export const TOI_DA_HOP_THU = 10

export function idHopThu(email: string): string {
    return crypto.createHash('sha256').update(String(email || '').trim().toLowerCase()).digest('hex').slice(0, 12)
}

function motHop(x: any, cu: boolean): HopThu | null {
    if (!x || typeof x !== 'object' || Array.isArray(x)) return null
    const user = typeof x.user === 'string' ? x.user.trim() : ''
    const pass = typeof x.pass === 'string' ? x.pass : ''
    if (!user || !pass) return null
    const host = typeof x.host === 'string' && x.host.trim() ? x.host.trim() : undefined
    const addedAt = !cu && typeof x.addedAt === 'string' && x.addedAt ? x.addedAt : null
    return { id: idHopThu(user), user, pass, ...(host ? { host } : {}), addedAt }
}

/** Chuỗi mailboxConfig ⇒ danh sách hộp thư (THUẦN — scripts/check-hop-thu-nhieu.ts). Rỗng / hỏng ⇒ []. */
export function docDanhSachHopThu(raw: string | null | undefined): HopThu[] {
    if (!raw || typeof raw !== 'string') return []
    let v: any
    try { v = JSON.parse(raw) } catch { return [] }
    if (!v || typeof v !== 'object') return []
    const tho: HopThu[] = Array.isArray(v.accounts)
        ? v.accounts.map((x: any) => motHop(x, false)).filter(Boolean) as HopThu[]
        : [motHop(v, true)].filter(Boolean) as HopThu[]
    // Cùng một địa chỉ hai lần (ghi tay, bản cũ chen ngang…) ⇒ giữ lần đầu
    const da = new Set<string>()
    return tho.filter(h => (da.has(h.id) ? false : (da.add(h.id), true)))
}

/** Danh sách ⇒ chuỗi lưu (dạng mới). Rỗng ⇒ null — "không gắn hộp thư nào". */
export function ghiDanhSachHopThu(ds: HopThu[]): string | null {
    if (!ds.length) return null
    return JSON.stringify({
        v: 2,
        accounts: ds.map(h => ({ id: h.id, user: h.user, pass: h.pass, ...(h.host ? { host: h.host } : {}), addedAt: h.addedAt ?? null })),
    })
}

/**
 * Thêm hoặc thay một hộp thư (THUẦN). `thay` = id hộp thư đang sửa (nút «Kết nối lại» — có thể đổi sang địa chỉ khác,
 * giữ chỗ trong danh sách). Cùng địa chỉ với hộp đã có ⇒ cập nhật mật khẩu / máy chủ, GIỮ addedAt (đừng biến hộp thư cũ
 * thành "mới gắn" ⇒ lượt quét XML lùi 30 ngày quét lại). Quá trần ⇒ ném.
 */
export function themHopThu(ds: HopThu[], moi: MailboxCfg, opts: { thay?: string | null; luc?: Date } = {}): HopThu[] {
    const id = idHopThu(moi.user)
    const host = moi.host && moi.host.trim() ? moi.host.trim() : undefined
    const dung = (cu: HopThu | undefined): HopThu => ({
        id, user: moi.user.trim(), pass: moi.pass, ...(host ? { host } : {}),
        addedAt: cu && cu.id === id ? cu.addedAt : (opts.luc || new Date()).toISOString(),
    })
    const viTriThay = opts.thay ? ds.findIndex(h => h.id === opts.thay) : -1
    const viTriTrung = ds.findIndex(h => h.id === id)
    if (viTriThay >= 0) {
        const ra = ds.slice()
        // đổi hộp A sang địa chỉ của hộp B đã có ⇒ một địa chỉ hai dòng: bỏ dòng B, nhưng GIỮ addedAt của B
        // (cùng địa chỉ = cùng mốc quét XML; lấy addedAt mới là hộp cũ bị coi như mới gắn)
        ra[viTriThay] = dung(viTriTrung >= 0 ? ds[viTriTrung] : ds[viTriThay])
        return viTriTrung >= 0 && viTriTrung !== viTriThay ? ra.filter((_, i) => i !== viTriTrung) : ra
    }
    if (viTriTrung >= 0) {
        const ra = ds.slice()
        ra[viTriTrung] = dung(ds[viTriTrung])
        return ra
    }
    if (ds.length >= TOI_DA_HOP_THU) {
        throw Object.assign(new Error(`Đã gắn đủ ${TOI_DA_HOP_THU} hộp thư — gỡ bớt một hộp rồi thêm`), { status: 400 })
    }
    return [...ds, dung(undefined)]
}

/** Đọc cho trang / cron. Đọc hỏng ⇒ [] (= trang hiện "chưa gắn"; ghi thì dùng docDeGhi — hỏng phải ném). */
export async function loadMailboxAccounts(prisma: any): Promise<HopThu[]> {
    try {
        const s = await prisma.storeSettings.findUnique({ where: { id: 'default' }, select: { mailboxConfig: true } })
        return docDanhSachHopThu(s?.mailboxConfig)
    } catch { return [] }
}

/** Hộp thư ĐẦU — cho chỗ chỉ cần một hộp (giữ tên cũ). */
export async function loadMailboxCfg(prisma: any): Promise<HopThu | null> {
    return (await loadMailboxAccounts(prisma))[0] || null
}

/**
 * Đọc–sửa–ghi danh sách hộp thư, chống hai lần bấm cùng lúc làm rơi hộp thư của nhau: ghi bằng updateMany có điều
 * kiện "cột vẫn là chuỗi vừa đọc" (so-rồi-đổi), lệch thì đọc lại làm lại. Đọc HỎNG ⇒ ném — tuyệt đối không coi là danh
 * sách rỗng rồi ghi đè mất các hộp thư đang có.
 */
export async function suaDanhSachHopThu(prisma: any, sua: (ds: HopThu[]) => HopThu[]): Promise<HopThu[]> {
    for (let lan = 0; lan < 4; lan++) {
        const s = await prisma.storeSettings.findUnique({ where: { id: 'default' }, select: { mailboxConfig: true } })
        const cu: string | null = s ? (s.mailboxConfig ?? null) : null
        const ds = sua(docDanhSachHopThu(cu))
        const moi = ghiDanhSachHopThu(ds)
        if (!s) {
            try {
                await prisma.storeSettings.create({ data: { id: 'default', name: 'Cửa hàng', mailboxConfig: moi } as any })
                return ds
            } catch (e: any) {
                if (/unique|P2002/i.test(String(e?.code || e?.message || ''))) continue   // bản khác vừa tạo dòng
                throw e
            }
        }
        const r = await prisma.storeSettings.updateMany({ where: { id: 'default', mailboxConfig: cu } as any, data: { mailboxConfig: moi } as any })
        if (Number(r?.count) === 1) return ds
    }
    throw Object.assign(new Error('Cấu hình hộp thư đang được sửa ở nơi khác — thử lại sau vài giây'), { status: 409 })
}

export function imapHostOf(cfg: MailboxCfg): string {
    const h = (cfg.host || '').trim()
    if (!h) return 'imap.gmail.com'                    // mặc định Gmail
    return h.startsWith('smtp.') ? h.replace(/^smtp\./i, 'imap.') : h
}

/** Lỗi đăng nhập (sai mật khẩu ứng dụng, Gmail chặn) — khác lỗi mạng / máy chủ thư. */
export function laLoiDangNhap(e: unknown): boolean {
    // imapflow 1.6: LOGIN/AUTHENTICATE hỏng ⇒ err.authenticationFailed = true (+ serverResponseCode, response = chữ máy chủ)
    if ((e as any)?.authenticationFailed === true) return true
    const m = String((e as any)?.message || e || '')
    const ma = [(e as any)?.serverResponseCode, (e as any)?.responseText, (e as any)?.response]
        .filter(x => typeof x === 'string').join(' ')
    return /auth|credential|password|application-specific|invalid login|login failed/i.test(m + ' ' + ma)
}

/** Câu báo lỗi đọc được cho người dùng (không lộ mật khẩu: thông báo của imapflow không chứa nó). */
export function moTaLoiHopThu(e: unknown, cfg?: MailboxCfg): string {
    const m = String((e as any)?.message || e || 'lỗi không rõ')
    if (laLoiDangNhap(e)) {
        return imapHostOf(cfg || { user: '', pass: '' }) === 'imap.gmail.com'
            ? 'Gmail từ chối đăng nhập — kiểm tra lại App Password (tạo ở myaccount.google.com/apppasswords, KHÔNG phải mật khẩu thường)'
            : 'Máy chủ thư từ chối đăng nhập — kiểm tra lại địa chỉ email và mật khẩu ứng dụng'
    }
    if (/ENOTFOUND|EAI_AGAIN/i.test(m)) return `Không tìm thấy máy chủ thư "${imapHostOf(cfg || { user: '', pass: '' })}" — kiểm tra ô Máy chủ IMAP`
    if (/ETIMEDOUT|timeout|timed out/i.test(m)) return 'Máy chủ thư không trả lời kịp — thử lại sau'
    return `Không kết nối được hộp thư: ${m.slice(0, 160)}`
}

/** Thử ĐĂNG NHẬP THẬT + mở INBOX chỉ đọc — sai mật khẩu thì ném ngay, không lưu cấu hình hỏng. */
export async function thuDangNhap(cfg: MailboxCfg): Promise<void> {
    await withImap(cfg, async (client) => {
        const lock = await client.getMailboxLock('INBOX', { readOnly: true })
        lock.release()
    })
}

/** Bộ kiểm thay đường IMAP thật bằng máy giả (scripts/check-hop-thu-nhieu.ts). KHÔNG dùng trong mã chạy thật. */
let imapGia: ((cfg: MailboxCfg) => any) | null = null
export function __datImapGia(f: ((cfg: MailboxCfg) => any) | null): void { imapGia = f }

/* ─── MỘT CỬA DUY NHẤT MỞ KẾT NỐI IMAP: withImap (18/12/2026) ───────────────────
 * ImapFlow là EventEmitter: socket hết giờ / đứt ⇒ nó phát 'error'. Không ai nghe thì Node coi là lỗi không bắt được và
 * THOÁT CẢ TIẾN TRÌNH API — mọi request và việc nền đang chạy chết theo. try/catch quanh await không đỡ được: 'error'
 * phát từ bộ hẹn giờ của socket, không từ lời gọi đang chờ. Nghe rồi vẫn còn hai bẫy của imapflow 1.6 (đo bằng thư viện
 * thật + máy chủ IMAP giả — scripts/check-imap-khong-sap.ts):
 *  - search() / status() đang chờ mà đứt ⇒ trả false; fetchOne() / fetch() gọi SAU khi đứt ⇒ undefined / không dòng nào.
 *    Không ném gì ⇒ lượt quét tưởng "hộp không có thư" rồi đẩy mốc quét qua khoảng CHƯA đọc ⇒ withImap tự ném.
 *  - đăng nhập hỏng ⇒ thư viện để socket mở, hết socketTimeout lại phát 'error' ⇒ withImap tự đóng.
 * ⛔ Không `new ImapFlow` ở nơi khác: gọi withImap (bộ kiểm trên soát cả src). */

/** Nghe 'error' + 'close' của client suốt đời nó. Nhật ký CHỈ có mã + câu lỗi (địa chỉ email bị che), không có cấu hình. */
function ngheDutKetNoi(client: any): { dut: boolean; loi: any } {
    const noi = { dut: false, loi: null as any }
    client.on?.('error', (e: any) => {
        noi.dut = true
        if (!noi.loi) noi.loi = e
        const cau = String(e?.message || e || 'lỗi không rõ').replace(/\s+/g, ' ').replace(/\S+@\S+/g, '<email>').slice(0, 200)
        console.warn(`[IMAP] mất kết nối hộp thư — ${e?.code ? `${e.code}: ` : ''}${cau}`)
        // Đóng ngay để lệnh đang chờ bị huỷ (reject), không treo; imapflow cũng tự đóng, gọi hai lần vô hại
        try { client.close?.() } catch { /* đã đóng */ }
    })
    client.on?.('close', () => { noi.dut = true })
    return noi
}

/**
 * Hạn im lặng DÀI của socket (5 phút = mặc định của imapflow) — cho việc nền và route chẩn đoán. Cloud Run cắt CPU khi
 * không có request: việc nền đông cứng vài chục giây, tỉnh dậy là hạn 30 giây nổ ngay dù hộp thư vẫn trả lời tốt.
 */
export const HAN_IM_LANG_DAI = 5 * 60_000

/**
 * Mở hộp thư → chạy `fn` → luôn đóng. Kết nối đứt trước khi `fn` xong ⇒ NÉM lỗi gốc, kể cả khi `fn` trả về êm: kết quả
 * lúc đó có thể thiếu. `fn` không tự logout() / close().
 */
export async function withImap<T>(
    cfg: MailboxCfg, fn: (client: any) => Promise<T>, tuyChon: { socketTimeout?: number } = {},
): Promise<T> {
    const { ImapFlow } = require('imapflow') as typeof import('imapflow')
    const client: any = imapGia ? imapGia(cfg) : new ImapFlow({
        host: imapHostOf(cfg),
        port: 993,
        secure: true,
        auth: { user: cfg.user, pass: cfg.pass },
        logger: false,
        // Hộp thư nghẽn không được kéo sập request — fail nhanh còn báo lỗi tử tế
        socketTimeout: tuyChon.socketTimeout ?? 30_000,
    })
    const noi = ngheDutKetNoi(client)              // NGAY sau khi tạo, trước cả connect()
    const loiDut = () => noi.loi || Object.assign(new Error('máy chủ thư ngắt kết nối giữa chừng'), { code: 'NoConnection' })
    try {
        await client.connect()
    } catch (e) {
        try { client.close?.() } catch { /* đã đóng */ }
        throw e
    }
    try {
        const kq = await fn(client)
        if (noi.dut) throw loiDut()
        return kq
    } catch (e: any) {
        // Lệnh bị huỷ vì đứt thì imapflow chỉ nói chung chung "Connection not available" ⇒ báo nguyên nhân thật
        throw noi.dut && (e?.code === 'NoConnection' || e?.code === 'EConnectionClosed') ? loiDut() : e
    } finally {
        try { await client.logout() } catch { /* đứt rồi thì thôi */ }
    }
}

/** Ném sau `ms` — một hộp thư treo không được giữ cả trang "Tất cả hộp thư". */
export function voiHanGio<T>(p: Promise<T>, ms: number, viec: string): Promise<T> {
    let t: NodeJS.Timeout | null = null
    const het = new Promise<never>((_, loi) => { t = setTimeout(() => loi(new Error(`${viec} quá ${Math.round(ms / 1000)} giây (timeout)`)), ms) })
    return Promise.race([p, het]).finally(() => { if (t) clearTimeout(t) })
}

/** Chạy `viec` lần lượt trên các hộp thư (tuần tự: quét nặng, pool 1 kết nối) — hộp hỏng không chặn hộp khác. */
export async function quetTungHop<T>(ds: HopThu[], viec: (h: HopThu) => Promise<T>) {
    const xong: Array<{ h: HopThu; kq: T }> = []
    const loi: Array<{ id: string; email: string; error: string; authError: boolean }> = []
    for (const h of ds) {
        try { xong.push({ h, kq: await viec(h) }) }
        catch (e) { loi.push({ id: h.id, email: h.user, error: moTaLoiHopThu(e, h), authError: laLoiDangNhap(e) }) }
    }
    return { xong, loi }
}
