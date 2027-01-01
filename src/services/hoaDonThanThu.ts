import { hoaDonDaCo, chuanMst } from '../lib/hoaDonDauVao'
import { withImap, quetTungHop, type HopThu } from '../lib/hopThuImap'
import { moTaLoi } from '../lib/gomLoi'
import { parseEInvoiceEmail, type ParsedEInvoice } from './einvoiceEmailParser'
import { trongHangDoiXml } from './hoaDonXmlEmail'

/**
 * HOÁ ĐƠN ĐẦU VÀO NẰM TRONG THÂN THƯ (05/08/2026; tách khỏi routes/mailbox.ts 22/12/2026).
 *
 * Nhiều nhà cung cấp gửi thư báo hoá đơn KHÔNG kèm tệp XML — số hoá đơn, MST, tiền nằm trong thân thư.
 * Lượt tự đọc 23:00 chỉ đọc tệp XML nên không thấy loại này. Hai nơi dùng chung hàm dưới:
 *   - nút «Trích xuất hoá đơn» ở Hộp thư (ghi phiếu chi CHỜ DUYỆT);
 *   - /admin/do-hoa-don-than-thu (chạy thử) + /admin/quet-hoa-don-than-thu (ghi đúng những khoá đã chọn).
 *
 * CHỈ tạo phiếu chi 'pending' — chưa vào thống kê, chưa vào sổ cho tới khi người dùng bấm duyệt.
 * Chống trùng ba lớp: khoá sourceRef (kể cả phiếu đã huỷ — huỷ rồi thì không đẻ lại), hoaDonDaCo (phiếu nhập /
 * phiếu chi vào bằng đường khác), hàng đợi XML. Đọc sổ HỎNG thì KHÔNG tạo: tạo mù là tiền vào sổ hai lần.
 */

/** Trần thư tải về cho MỘT hộp mỗi lượt (phải tải cả thân thư). Quá trần thì báo ở `biCat`, không im lặng. */
export const TOI_DA_THU_HOA_DON = 300

export interface DongThanThu {
    /** Khoá chống trùng: MST bán | ký hiệu | số */
    khoa: string
    so: string; kyHieu: string; ngay: string; ncc: string; mst: string; tong: number; thue: number
    ketQua: 'moi' | 'da-co' | 'da-tao' | 'khong-chon' | 'loi'
    chiTiet?: string
}
export interface KetQuaThanThu {
    scanned: number; parsed: number; created: number; duplicate: number
    samples: Array<{ no: string; seller: string; total: number; vat: number }>
    errors: string[]
    hopLoi: Array<{ id: string; email: string; error: string; authError: boolean }>
    dong: DongThanThu[]
    /** Tiêu đề là hoá đơn mà không bóc được số / tiền (mẫu thư lạ, hoặc dữ liệu chỉ nằm trong tệp đính kèm) */
    khongBoc: Array<{ ngay: string; nguoiGui: string; tieuDe: string }>
    biCat: Array<{ email: string; khop: number; doc: number }>
}

const ngayVn = (d?: Date | null) => (d instanceof Date && !isNaN(d.getTime())
    ? new Date(d.getTime() + 7 * 3600_000).toISOString().slice(0, 10) : '')

export async function quetHoaDonThanThu(prisma: any, hop: HopThu[], o: {
    tu: Date
    /** Không tính ngày này (IMAP BEFORE) */
    den?: Date
    ghi: boolean
    /** Có danh sách ⇒ chỉ ghi đúng các khoá này; các hoá đơn mới khác trả về 'khong-chon' */
    chi?: string[]
    branchId?: string | null
}): Promise<KetQuaThanThu> {
    const kq: KetQuaThanThu = {
        scanned: 0, parsed: 0, created: 0, duplicate: 0, samples: [], errors: [], hopLoi: [], dong: [], khongBoc: [], biCat: [],
    }
    // MST của chính cửa hàng — để không nhận nhầm mình làm nhà cung cấp
    const ownTaxCode = await prisma.eInvoiceConfig.findFirst({ select: { taxCode: true } })
        .then((c: any) => c?.taxCode || '').catch(() => '')
    const { simpleParser } = require('mailparser') as typeof import('mailparser')

    const found: ParsedEInvoice[] = []
    const { loi } = await quetTungHop(hop, h => withImap(h, async (client) => {
        const lock = await client.getMailboxLock('INBOX', { readOnly: true })
        try {
            // Tìm theo TIÊU ĐỀ chứ không theo người gửi: mỗi NCC dùng một nhà cung cấp phần mềm HĐĐT
            // khác nhau (softdreams, vnpt, viettel, misa…), lọc theo địa chỉ gửi sẽ sót hàng loạt.
            const uids = (await client.search({
                since: o.tu, ...(o.den ? { before: o.den } : {}),
                or: [{ subject: 'hóa đơn điện tử' }, { subject: 'hoá đơn điện tử' }, { subject: 'Hoa don dien tu' }],
            }, { uid: true }) as number[]) || []
            const doc = uids.slice(-TOI_DA_THU_HOA_DON)
            if (uids.length > doc.length) kq.biCat.push({ email: h.user, khop: uids.length, doc: doc.length })
            for (const uid of doc) {
                const msg = await client.fetchOne(String(uid), { source: true }, { uid: true })
                if (!msg?.source) continue
                kq.scanned++
                const mail = await simpleParser(msg.source)
                const inv = parseEInvoiceEmail({
                    subject: mail.subject || '', from: mail.from?.text || '',
                    text: mail.text || '', html: typeof mail.html === 'string' ? mail.html : null, ownTaxCode,
                })
                if (inv) found.push(inv)
                else kq.khongBoc.push({
                    ngay: ngayVn(mail.date), nguoiGui: String(mail.from?.value?.[0]?.address || '').toLowerCase(),
                    tieuDe: String(mail.subject || '').slice(0, 160),
                })
            }
        } finally { lock.release() }
    }))
    kq.hopLoi = loi
    kq.parsed = found.length
    if (hop.length && loi.length === hop.length) return kq     // không đọc được hộp nào — nơi gọi báo lỗi

    const keys = found.map(f => f.dedupKey)
    const existing: Array<{ sourceRef: string | null }> = keys.length
        ? await prisma.expense.findMany({ where: { sourceRef: { in: keys } }, select: { sourceRef: true } })
        : []
    const seen = new Set(existing.map(e => e.sourceRef))
    const chon = o.chi ? new Set(o.chi) : null

    for (const inv of found) {
        const dong: DongThanThu = {
            khoa: inv.dedupKey, so: inv.invoiceNo, kyHieu: inv.invoiceSymbol || '', ngay: ngayVn(inv.invoiceDate),
            ncc: inv.sellerName, mst: inv.sellerTaxCode, tong: inv.totalAmount, thue: inv.vatAmount, ketQua: 'moi',
        }
        kq.dong.push(dong)
        if (seen.has(inv.dedupKey)) { kq.duplicate++; dong.ketQua = 'da-co'; continue }
        seen.add(inv.dedupKey)
        try {
            /* sourceRef chỉ chặn trùng với CHÍNH đường quét thân thư. Cùng hoá đơn có thể đã vào sổ qua đường
             * khác — nhập hàng từ tệp XML (phiếu nhập), hàng đợi XML tự đọc cuối ngày (26/09/2026). */
            const trongSo = await hoaDonDaCo(prisma, {
                mst: chuanMst(inv.sellerTaxCode), so: inv.invoiceNo, kyHieu: inv.invoiceSymbol, tenNcc: inv.sellerName,
                ngay: inv.invoiceDate,
            })
            const hangDoi = trongSo ? false : await trongHangDoiXml(prisma, inv.sellerTaxCode || '', inv.invoiceNo, { kyHieu: inv.invoiceSymbol, ngay: inv.invoiceDate })
            if (trongSo || hangDoi) {
                kq.duplicate++
                dong.ketQua = 'da-co'
                dong.chiTiet = trongSo ? trongSo.ma : 'hàng đợi hoá đơn XML'
                continue
            }
            if (!o.ghi) continue
            if (chon && !chon.has(inv.dedupKey)) { dong.ketQua = 'khong-chon'; continue }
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
                    branchId: o.branchId || null,
                },
            })
            kq.created++
            dong.ketQua = 'da-tao'
            if (kq.samples.length < 5) kq.samples.push({ no: inv.invoiceNo, seller: inv.sellerName, total: inv.totalAmount, vat: inv.vatAmount })
        } catch (e) {
            // MỘT hoá đơn lỗi (thiếu cột, dữ liệu lạ, đọc sổ hỏng…) không giết cả mẻ — nói rõ tờ nào lỗi gì
            dong.ketQua = 'loi'
            dong.chiTiet = moTaLoi(e).slice(0, 150)
            kq.errors.push(`HĐ ${inv.invoiceNo}: ${dong.chiTiet || 'lỗi ghi DB'}`)
        }
    }
    kq.dong.sort((a, b) => a.ngay.localeCompare(b.ngay))
    return kq
}
