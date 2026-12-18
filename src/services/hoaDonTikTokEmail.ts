/* ═══════════════════════════════════════════════════════════════════════════════
 *  HOÁ ĐƠN QUẢNG CÁO TIKTOK TRONG HỘP THƯ → PHIẾU CHI CHỜ DUYỆT (08/12/2026)
 *
 *  Chủ shop: «có những hoá đơn của tiktok gửi về nè, lấy làm chi phí chứ». TikTok For Business
 *  gửi hoá đơn dạng PDF (không có XML) nên đường quét XML 23:00 bỏ qua — đây là đường riêng,
 *  chạy cùng lượt 23:00 (cron/hoaDonXmlEmailCron.ts) và nút "Quét ngay" ở Hộp Thư.
 *
 *  Theo nếp đã chốt 26/09/2026: KHÔNG gì tự vào sổ — mỗi hoá đơn thành MỘT phiếu chi CHỜ DUYỆT
 *  (status 'pending'), loại 'marketing' (TK 6418), trả qua ngân hàng (TikTok tự trừ thẻ), thuế
 *  in trên hoá đơn KHÔNG khấu trừ (lib/hoaDonTikTok.moTaChiPhiTikTok — lý do ở đó). Chủ shop
 *  bấm Duyệt ở trang Chi phí thì mới vào sổ.
 *
 *  Luồng (chỉ ĐỌC hộp thư — không đánh dấu đã đọc, không xoá thư):
 *    1. IMAP SEARCH theo tiêu đề (rẻ: máy chủ thư lọc giùm) từ N ngày trước
 *    2. xem cấu trúc thư, chỉ tải thư có tệp "VNTT….pdf"
 *    3. đóng IMAP rồi mới đọc chữ PDF (pdf-parse) + đụng DB — tuần tự, pool 1 kết nối
 *    4. chống trùng: phiếu chi cùng khoá (MỌI trạng thái — phiếu đã huỷ thì KHÔNG tạo lại) hoặc
 *       cùng MST + số hoá đơn đã có trong sổ (hoaDonDaCo)
 *    5. đọc không chắc (số không tự khớp…) ⇒ KHÔNG tạo phiếu, báo lỗi kèm tên tệp để nhập tay
 * ═══════════════════════════════════════════════════════════════════════════════ */
import { loadMailboxAccounts, withImap, moTaLoiHopThu, HAN_IM_LANG_DAI, type HopThu } from '../lib/hopThuImap'
import { hoaDonDaCo } from '../lib/hoaDonDauVao'
import { moTaLoi } from '../lib/gomLoi'
import {
    soHoaDonTuTenTep, docHoaDonTikTok, khoaHoaDonTikTok, moTaChiPhiTikTok, ngayVn, TEN_NCC_TIKTOK,
} from '../lib/hoaDonTikTok'

/** Lượt 23:00 lùi cố định 14 ngày: tìm theo tiêu đề nên rẻ, chống trùng lo phần còn lại; hộp hỏng ≤ 2 tuần vẫn tự bù. */
export const NGAY_MAC_DINH_TIKTOK = 14
const TOI_DA_NGAY = 400
const TOI_DA_THU = 400
const TOI_DA_BYTE_THU = 25 * 1024 * 1024
const TOI_DA_BYTE_PDF = 5 * 1024 * 1024
const TOI_DA_TONG_BYTE = 60 * 1024 * 1024

export type CheDoTikTok = 'tu-dong' | 'tay' | 'chay-thu'
export interface KetQuaTikTok {
    cheDo: CheDoTikTok
    tuNgay: string
    soThu: number
    soTep: number
    /** phiếu chi chờ duyệt MỚI (chạy thử: SẼ tạo) */
    moi: number
    tongTienMoi: number
    daCo: number
    loi: string[]
    /** Số tệp đọc hỏng mà THƯ mới tới trong 36 giờ — lượt 23:00 chỉ báo tin phần này, kẻo một tệp
     *  hỏng bị báo lại mỗi đêm suốt 14 ngày lùi */
    loiMoi: number
    ghiChu: string[]
    mau: Array<{ so: string; ngay: string; tong: number; thue: number; ky: string; ketQua: string }>
    hopThu: Array<{ id: string; email: string; soThu: number; soTep: number; loi?: string }>
    /** Chỉ khi kemVanBan (bộ đo admin): chữ PDF của tệp đọc HỎNG, để sửa bộ đọc mà không phải đoán */
    vanBanLoi?: Array<{ ten: string; vanBan: string }>
}

interface TepPdf { ten: string; so: string; pdf: Buffer; ngayThu: Date | null }

/** Thư có tệp PDF tên "VNTT…" không — xem cấu trúc thư, chưa tải thân. */
export function coTepHoaDonTikTok(node: any): boolean {
    if (!node) return false
    const ten = String(node.dispositionParameters?.filename || node.parameters?.name || '')
    if (soHoaDonTuTenTep(ten)) return true
    return Array.isArray(node.childNodes) && node.childNodes.some(coTepHoaDonTikTok)
}

async function docChuPdf(pdf: Buffer): Promise<string> {
    // pdf-parse v2: API dạng class (xem routes/importData.ts)
    const { PDFParse } = (await import('pdf-parse')) as any
    const parser = new PDFParse({ data: new Uint8Array(pdf) })
    try {
        const out = await parser.getText()
        return String(out?.text || '')
    } finally {
        try { await parser.destroy?.() } catch { /* giải phóng hỏng không làm hỏng kết quả */ }
    }
}

export async function quetHoaDonTikTokEmail(
    prisma: any,
    opts: { cheDo: CheDoTikTok; soNgay?: number; accountId?: string; kemVanBan?: boolean },
): Promise<KetQuaTikTok> {
    const tatCa = await loadMailboxAccounts(prisma)
    if (!tatCa.length) throw new Error('Chưa gắn hộp thư (Hộp Thư → Thêm hộp thư)')
    const hop = opts.accountId && opts.accountId !== 'all' ? tatCa.filter(h => h.id === opts.accountId) : tatCa
    if (!hop.length) throw Object.assign(new Error('Không thấy hộp thư đã chọn — tải lại trang'), { status: 404 })
    const ghi = opts.cheDo !== 'chay-thu'
    const soNgay = Math.min(TOI_DA_NGAY, Math.max(1, Math.floor(Number(opts.soNgay) || NGAY_MAC_DINH_TIKTOK)))
    const tuNgay = new Date(Date.now() - soNgay * 86400_000)

    const kq: KetQuaTikTok = {
        cheDo: opts.cheDo, tuNgay: tuNgay.toISOString(), soThu: 0, soTep: 0, moi: 0, tongTienMoi: 0, daCo: 0,
        loi: [], loiMoi: 0, ghiChu: [], mau: [], hopThu: [], ...(opts.kemVanBan ? { vanBanLoi: [] } : {}),
    }
    const { simpleParser } = require('mailparser') as typeof import('mailparser')

    // ── 1–2. Một hộp thư: gom PDF vào bộ nhớ rồi ĐÓNG IMAP trước khi đọc PDF / đụng DB ──
    const docHop = async (h: HopThu, muc: KetQuaTikTok['hopThu'][number]): Promise<TepPdf[]> => {
        const tep: TepPdf[] = []
        await withImap(h, async (client) => {
            const lock = await client.getMailboxLock('INBOX', { readOnly: true })
            try {
                // SUBJECT của IMAP là tìm CHUỖI CON; lọc lần hai bằng tên tệp nên tiêu đề lạ cũng không lọt
                const uids = (await client.search({
                    since: tuNgay, or: [{ subject: 'TikTok For Business' }, { subject: 'VNTT' }],
                }, { uid: true }) as number[]) || []
                const xet = uids.slice(-TOI_DA_THU)
                if (uids.length > xet.length) kq.ghiChu.push(`${h.user}: ${uids.length} thư khớp — chỉ xét ${xet.length} thư mới nhất`)
                const canTai: number[] = []
                if (xet.length) {
                    for await (const m of client.fetch(xet.join(','), { uid: true, bodyStructure: true, size: true }, { uid: true })) {
                        if (Number(m.size) > TOI_DA_BYTE_THU) continue
                        if (coTepHoaDonTikTok(m.bodyStructure)) canTai.push(Number(m.uid))
                    }
                }
                let tongByte = 0
                for (const uid of canTai) {
                    if (tongByte > TOI_DA_TONG_BYTE) { kq.ghiChu.push(`${h.user}: chạm trần dung lượng một lượt — quét lại với ít ngày hơn`); break }
                    const msg = await client.fetchOne(String(uid), { source: true }, { uid: true })
                    if (!msg?.source) continue
                    kq.soThu++
                    muc.soThu++
                    const mail = await simpleParser(msg.source)
                    const ngayThu = mail.date instanceof Date && !isNaN(mail.date.getTime()) ? mail.date : null
                    for (const a of mail.attachments || []) {
                        const ten = String(a.filename || '').trim()
                        const so = soHoaDonTuTenTep(ten)
                        const noiDung: Buffer | undefined = a.content
                        if (!so || !noiDung?.length || noiDung.length > TOI_DA_BYTE_PDF) continue
                        tongByte += noiDung.length
                        tep.push({ ten, so, pdf: noiDung, ngayThu })
                    }
                }
            } finally { lock.release() }
        }, opts.cheDo === 'tu-dong' ? { socketTimeout: HAN_IM_LANG_DAI } : {})   // lượt 23:00 chạy nền, CPU có lúc bị cắt
        return tep
    }

    // ── 3–5. Đọc PDF + ghi, TUẦN TỰ ──
    const daXuLy = new Set<string>()          // cùng hoá đơn ở 2 hộp thư / gửi 2 lần
    const moc36h = Date.now() - 36 * 3600_000
    const baoLoi = (t: TepPdf, lyDo: string) => {
        kq.loi.push(`${t.ten}: ${lyDo}`)
        if (!t.ngayThu || t.ngayThu.getTime() >= moc36h) kq.loiMoi++
    }
    const xuLy = async (t: TepPdf): Promise<void> => {
        try {
            if (daXuLy.has(t.so)) return
            daXuLy.add(t.so)
            const vanBan = await docChuPdf(t.pdf)
            const doc = docHoaDonTikTok(vanBan, t.so)
            if (!doc.ok) {
                baoLoi(t, doc.lyDo)
                if (kq.vanBanLoi && kq.vanBanLoi.length < 3) kq.vanBanLoi.push({ ten: t.ten, vanBan: vanBan.slice(0, 6000) })
                return
            }
            const hd = doc.hd
            const khoa = khoaHoaDonTikTok(hd)
            const ky = hd.kyTu && hd.kyDen ? `${hd.kyTu} ~ ${hd.kyDen}` : ''
            const mau = (ketQua: string) => { if (kq.mau.length < 60) kq.mau.push({ so: hd.soHoaDon, ngay: hd.ngay, tong: hd.tongTien, thue: hd.tienThue, ky, ketQua }) }

            // Mọi trạng thái — phiếu chủ shop đã HUỶ thì lượt sau không đẻ lại
            const cu = await prisma.expense.findFirst({
                where: { OR: [{ sourceRef: khoa }, { supplierTaxCode: hd.mstBan, invoiceNo: hd.soHoaDon }] },
                select: { id: true, status: true },
            })
            const trongSo = cu ? null : await hoaDonDaCo(prisma, {
                mst: hd.mstBan, so: hd.soHoaDon, kyHieu: '', tenNcc: TEN_NCC_TIKTOK, nam: Number(hd.ngay.slice(0, 4)),
            })
            if (cu || trongSo) {
                kq.daCo++
                mau(cu ? `đã có (phiếu chi ${cu.status === 'pending' ? 'chờ duyệt' : cu.status === 'cancelled' ? 'đã huỷ' : 'đã duyệt'})` : `đã có (${trongSo!.ma})`)
                return
            }
            kq.moi++
            kq.tongTienMoi += hd.tongTien
            mau(ghi ? 'phiếu chi chờ duyệt' : 'sẽ tạo phiếu chi chờ duyệt')
            if (!ghi) return
            await prisma.expense.create({
                data: {
                    description: moTaChiPhiTikTok(hd),
                    amount: hd.tongTien,
                    category: 'marketing',
                    date: ngayVn(hd.ngay),
                    status: 'pending',              // CHỜ DUYỆT — chưa vào thống kê, chưa vào sổ
                    paidBy: 'bank',                 // TikTok tự trừ thẻ (Autopay) — không phải tiền mặt
                    vatAmount: 0,                   // thuế TikTok thu KHÔNG khấu trừ — xem moTaChiPhiTikTok
                    supplierName: TEN_NCC_TIKTOK,
                    supplierTaxCode: hd.mstBan,
                    invoiceNo: hd.soHoaDon,
                    invoiceDate: ngayVn(hd.ngay),
                    sourceRef: khoa,
                },
                select: { id: true },
            })
        } catch (e) {
            baoLoi(t, moTaLoi(e).slice(0, 200))
        }
    }

    for (const h of hop) {
        const muc: KetQuaTikTok['hopThu'][number] = { id: h.id, email: h.user, soThu: 0, soTep: 0 }
        kq.hopThu.push(muc)
        let tep: TepPdf[]
        try {
            tep = await docHop(h, muc)
        } catch (e) {
            muc.loi = moTaLoiHopThu(e, h)
            kq.ghiChu.push(`Hộp thư ${h.user} không đọc được: ${muc.loi}`)
            continue
        }
        muc.soTep = tep.length
        kq.soTep += tep.length
        for (const t of tep) await xuLy(t)
    }
    if (kq.hopThu.every(m => m.loi)) {
        throw Object.assign(new Error(hop.length === 1
            ? String(kq.hopThu[0].loi)
            : `Không đọc được hộp thư nào — ${kq.hopThu.map(m => `${m.email}: ${m.loi}`).join('; ')}`), { hopThu: kq.hopThu })
    }
    kq.mau.sort((a, b) => a.ngay.localeCompare(b.ngay))
    return kq
}
