/**
 * NGÀY BÚT TOÁN = NGÀY VIỆT NAM, KHOÁ SỔ SO CÙNG MỘT THƯỚC (04/12/2026).
 *
 * Chạy:  npx tsx scripts/check-ngay-but-toan.ts
 *        TZ=UTC npx tsx scripts/check-ngay-but-toan.ts   (Cloud Run chạy UTC — máy dev UTC+7 dễ XANH OAN)
 *
 * Prisma giả (chỉ ghi vào mảng) — không đụng cơ sở dữ liệu nào. Số phiếu, số tiền trong ca là BỊA (repo công khai).
 *
 * VÌ SAO
 * JournalEntry.date và PeriodLock.lockDate là chuỗi 'YYYY-MM-DD'. Trước bản này phía mua (nhập hàng, chi phí, trả hàng,
 * kiểm kê), đảo đơn sàn, ghi bù, đối chiếu và khoá sổ cắt ngày theo UTC (`toISOString().slice(0, 10)`): chứng từ
 * 00:00–06:59 sáng giờ VN ghi sang HÔM TRƯỚC — mùng 1 rơi về kỳ trước, kể cả kỳ đã khoá; còn "hôm nay" của khoá sổ
 * là ngày UTC nên chứng từ lùi về hôm qua (đã khoá) vẫn lọt lúc rạng sáng. Mỗi ca dưới đây đỏ ở bản UTC cũ.
 */

import { ngayVN, ngayVNCuaMoc, ngayButToan, ngayChungTuVN } from '../src/lib/vnTime'
import { createJournalEntriesForTransaction, ngayButToanPhieuBan, reverseJournalEntriesForTransaction } from '../src/lib/autoJournal'
import { postImportReceiptJournal, postExpenseJournal, postReturnJournal } from '../src/lib/autoJournalPurchase'
import { toDateString, khoaSoChan } from '../src/lib/periodLock'

type But = {
    date: string; description: string
    debitAccount: string; creditAccount: string
    amount: number; reference: string; referenceType: string
}

/** Prisma giả: journalEntry (create/findMany có in / startsWith / OR) + periodLock (một khoá toàn cửa hàng). */
function soGia(o: { khoa?: string | null } = {}) {
    const rows: But[] = []
    const khop = (r: But, w: any): boolean => {
        if (!w) return true
        if (Array.isArray(w.OR)) return w.OR.some((x: any) => khop(r, x))
        if (Array.isArray(w.AND)) return w.AND.every((x: any) => khop(r, x))
        const ref = w.reference
        if (typeof ref === 'string') return r.reference === ref
        if (ref?.in) return ref.in.includes(r.reference)
        if (ref?.startsWith) return r.reference.startsWith(ref.startsWith)
        return true
    }
    return {
        rows,
        journalEntry: {
            create: async ({ data }: any) => {
                if (rows.some(r => r.reference === data.reference)) {
                    const e: any = new Error('Unique constraint failed on the fields: (`reference`)')
                    e.code = 'P2002'
                    throw e
                }
                rows.push({ ...data })
                return data
            },
            findMany: async ({ where }: any = {}) => rows.filter(r => khop(r, where)),
        },
        periodLock: {
            findFirst: async () => o.khoa
                ? { lockDate: o.khoa, periodType: 'month', note: null, lockedBy: null, lockedByName: null, isActive: true, branchId: null, createdAt: new Date(0) }
                : null,
        },
    }
}

/**
 * GHIM ĐỒNG HỒ trong lúc chạy `fn` (Proxy Date — đối tượng tạo ra vẫn là Date thật). Mốc nên thử: 06:30 sáng giờ VN —
 * ngày UTC còn là hôm TRƯỚC, nên code nào lỡ lấy ngày UTC là đỏ ngay.
 */
async function voiDongHoGhim<T>(iso: string, fn: () => Promise<T> | T): Promise<T> {
    const DateCu = globalThis.Date
    const ms = DateCu.parse(iso)
    globalThis.Date = new Proxy(DateCu, {
        construct: (D, a, nt) => Reflect.construct(D, a.length ? a : [ms], nt),
        apply: () => new DateCu(ms).toString(),
        get: (t, k, r) => (k === 'now' ? () => ms : Reflect.get(t, k, r)),
    }) as DateConstructor
    try {
        return await fn()
    } finally {
        globalThis.Date = DateCu
    }
}

let soCa = 0, soLoi = 0
function ca(ten: string, dat: boolean, chiTiet = '') {
    soCa++
    if (dat) console.log(`✓ ${ten}`)
    else {
        soLoi++
        console.log(`✗ ${ten}${chiTiet ? `\n    ${chiTiet}` : ''}`)
    }
}
const ngayCua = (rows: But[]) => [...new Set(rows.map(r => r.date))].join(',')

/** Phiếu bán tối thiểu cho createJournalEntriesForTransaction — bịa, không phải dữ liệu thật. */
const phieu = (rn: string, them: Record<string, any> = {}) => ({
    id: `tx-${rn}`, receiptNumber: rn, subtotal: 100_000, discount: 0, tax: 10_000, total: 110_000,
    amountReceived: 110_000, createdAt: new Date('2026-08-10T03:00:00Z'),
    items: [{ productId: 'p1', quantity: 1, product: { costPrice: 60_000 } }],
    payments: [{ type: 'cash', amount: 110_000 }],
    ...them,
})

async function main() {
    console.log(`(múi giờ máy: UTC${-new Date().getTimezoneOffset() / 60 >= 0 ? '+' : ''}${-new Date().getTimezoneOffset() / 60})\n`)

    // ── 1. Hàm ngày chung ──────────────────────────────────────────────────────
    ca('23:30 UTC = 06:30 sáng VN HÔM SAU ⇒ ngày VN là hôm sau',
        ngayVNCuaMoc(new Date('2026-12-04T23:30:00Z')) === '2026-12-05', String(ngayVNCuaMoc(new Date('2026-12-04T23:30:00Z'))))
    ca('Mùng 1: 00:30 sáng 01/12 giờ VN (17:30 UTC 30/11) ⇒ 2026-12-01, không rơi về tháng 11',
        ngayVNCuaMoc('2026-11-30T17:30:00.000Z') === '2026-12-01', String(ngayVNCuaMoc('2026-11-30T17:30:00.000Z')))
    ca('23:59:59 tối 30/11 giờ VN vẫn là 30/11',
        ngayVNCuaMoc('2026-11-30T16:59:59Z') === '2026-11-30', String(ngayVNCuaMoc('2026-11-30T16:59:59Z')))
    ca('Giao thừa: 00:00 01/01 giờ VN (17:00 UTC 31/12) ⇒ năm mới',
        ngayVNCuaMoc('2026-12-31T17:00:00Z') === '2027-01-01', String(ngayVNCuaMoc('2026-12-31T17:00:00Z')))
    ca('Chuỗi NGÀY THUẦN (ngày người dùng chọn) giữ nguyên, không bị dời',
        ngayVNCuaMoc('2026-12-01') === '2026-12-01' && ngayVNCuaMoc('2026-11-30') === '2026-11-30')
    ca('Giờ không múi (ô datetime-local) = giờ treo tường VN ⇒ lấy phần ngày',
        ngayVNCuaMoc('2026-12-01T05:30') === '2026-12-01' && ngayVNCuaMoc('2026-12-01 23:10:00') === '2026-12-01')
    ca('Mốc có múi +07:00 đọc đúng',
        ngayVNCuaMoc('2026-12-01T06:30:00+07:00') === '2026-12-01')
    ca('Ngày không có thật / rác / rỗng ⇒ null (không lăn sang tháng sau)',
        ngayVNCuaMoc('2026-02-31') === null && ngayVNCuaMoc('abc') === null && ngayVNCuaMoc('') === null
        && ngayVNCuaMoc(null) === null && ngayVNCuaMoc(undefined) === null && ngayVNCuaMoc(new Date('x')) === null)
    {
        let nem = false
        try { ngayButToan('không phải ngày') } catch { nem = true }
        ca('ngayButToan: ngày chứng từ đọc không được ⇒ NÉM LỖI, không lặng lẽ ghi ngày hôm nay', nem)
    }
    ca('ngayChungTuVN: có ngày bán thật (transactionDate) thì lấy ngày đó',
        ngayChungTuVN({ transactionDate: '2026-10-15T02:00:00Z', createdAt: new Date('2026-12-03T03:00:00Z') }) === '2026-10-15')
    ca('ngayChungTuVN: không có ngày bán ⇒ lúc tạo phiếu, theo giờ VN (mùng 1)',
        ngayChungTuVN({ transactionDate: null, createdAt: new Date('2026-11-30T17:30:00Z') }) === '2026-12-01')
    await voiDongHoGhim('2026-12-01T06:30:00+07:00', () => {
        ca('Hôm nay lúc 06:30 sáng VN (ngày UTC còn 30/11): ngayVN() / ngayButToan() = 2026-12-01',
            ngayVN() === '2026-12-01' && ngayButToan() === '2026-12-01' && ngayButToan(null) === '2026-12-01',
            `ngayVN=${ngayVN()} ngayButToan=${ngayButToan()}`)
    })

    // ── 2. Bút toán BÁN ────────────────────────────────────────────────────────
    {
        const c = soGia()
        await createJournalEntriesForTransaction(c as any, phieu('HD-T01', { createdAt: new Date('2026-12-04T23:30:00Z') }) as any)
        ca('Đơn POS lúc 23:30 UTC (06:30 sáng VN 05/12) ⇒ mọi bút toán ngày 2026-12-05',
            c.rows.length >= 3 && ngayCua(c.rows) === '2026-12-05', `ngày: ${ngayCua(c.rows)} (${c.rows.length} bút toán)`)
    }
    {
        const c = soGia()
        await createJournalEntriesForTransaction(c as any, phieu('HD-T02', { createdAt: new Date('2026-11-30T17:30:00Z') }) as any)
        ca('Đơn mùng 1 lúc 00:30 sáng ⇒ ghi kỳ tháng 12 (2026-12-01)', ngayCua(c.rows) === '2026-12-01', `ngày: ${ngayCua(c.rows)}`)
    }
    {
        const c = soGia()
        await createJournalEntriesForTransaction(c as any, phieu('HD-T03', {
            transactionDate: new Date('2026-10-15T02:00:00Z'), createdAt: new Date('2026-12-03T03:00:00Z'),
        }) as any)
        ca('Phiếu kéo bù / đồng bộ (có ngày bán thật) ⇒ ghi theo NGÀY BÁN, không dồn vào ngày chạy nhập',
            ngayCua(c.rows) === '2026-10-15', `ngày: ${ngayCua(c.rows)}`)
    }
    {
        const c = soGia()
        const tx = phieu('HD-T04.01', {
            revisionOfId: 'tx-goc', transactionDate: new Date('2026-10-15T02:00:00Z'), createdAt: new Date('2026-12-03T20:00:00Z'),
        })
        await createJournalEntriesForTransaction(c as any, tx as any)
        ca('Phiếu SỬA giữ ngày bán gốc cho báo cáo nhưng bút toán mang NGÀY SỬA (đảo phiếu gốc cũng ngày sửa)',
            ngayCua(c.rows) === '2026-12-04' && ngayButToanPhieuBan(tx) === '2026-12-04', `ngày: ${ngayCua(c.rows)}`)
    }

    // ── 3. Khoá sổ so CÙNG thước ngày VN ───────────────────────────────────────
    ca('toDateString: mốc 23:30 UTC 30/11 = 06:30 sáng 01/12 VN ⇒ 2026-12-01',
        toDateString(new Date('2026-11-30T23:30:00Z')) === '2026-12-01' && toDateString('2026-11-30') === '2026-11-30')
    await voiDongHoGhim('2026-12-10T10:00:00+07:00', async () => {
        const c = soGia({ khoa: '2026-11-30' })
        const raSang = await khoaSoChan(c, null, new Date('2026-11-30T18:00:00Z'))   // 01:00 sáng 01/12 giờ VN
        const toiHom = await khoaSoChan(c, null, new Date('2026-11-30T16:00:00Z'))   // 23:00 tối 30/11 giờ VN
        ca('Khoá đến 30/11: chứng từ 01:00 sáng 01/12 giờ VN KHÔNG bị chặn (bản UTC chặn nhầm vì tưởng là 30/11)', raSang === null)
        ca('Khoá đến 30/11: chứng từ 23:00 tối 30/11 giờ VN BỊ chặn', toiHom?.lockDate === '2026-11-30')
    })
    await voiDongHoGhim('2026-12-01T06:30:00+07:00', async () => {
        const c = soGia({ khoa: '2026-11-30' })
        const homQua = await khoaSoChan(c, null, '2026-11-30')
        const bayGio = await khoaSoChan(c, null, new Date())
        ca('06:30 sáng 01/12 (ngày UTC còn 30/11): chứng từ lùi về 30/11 đã khoá BỊ chặn — bản UTC coi 30/11 là "hôm nay" nên cho lọt',
            homQua?.lockDate === '2026-11-30')
        ca('06:30 sáng 01/12: chứng từ của chính lúc này KHÔNG bị chặn', bayGio === null)

        const ban = soGia({ khoa: '2026-11-30' })
        await createJournalEntriesForTransaction(ban as any, phieu('HD-T05', { createdAt: new Date() }) as any)
        ca('Đơn POS 06:30 sáng mùng 1 khi tháng trước đã khoá: ghi được, ngày 2026-12-01',
            ban.rows.length >= 3 && ngayCua(ban.rows) === '2026-12-01', `ngày: ${ngayCua(ban.rows)}`)

        let maLoi = ''
        try {
            await createJournalEntriesForTransaction(soGia({ khoa: '2026-11-30' }) as any,
                phieu('HD-T06', { createdAt: new Date('2026-11-30T10:00:00Z') }) as any)   // 17:00 chiều 30/11 VN
        } catch (e: any) { maLoi = String(e?.code || e?.message) }
        ca('Phiếu bán lùi ngày về 30/11 (đã khoá) lúc rạng sáng 01/12 ⇒ bị chặn PERIOD_LOCKED', maLoi === 'PERIOD_LOCKED', `mã: ${maLoi || '(không ném)'}`)

        // Đảo bút toán (huỷ phiếu) mang ngày HÔM NAY theo giờ VN
        const d = soGia()
        await createJournalEntriesForTransaction(d as any, phieu('HD-T07', { createdAt: new Date('2026-11-20T03:00:00Z') }) as any)
        await reverseJournalEntriesForTransaction(d as any, 'HD-T07')
        const dao = d.rows.filter(r => r.reference.startsWith('VOID-'))
        ca('Huỷ phiếu lúc 06:30 sáng 01/12 ⇒ bút toán đảo ngày 2026-12-01', dao.length >= 3 && ngayCua(dao) === '2026-12-01', `ngày: ${ngayCua(dao)}`)
    })

    // ── 4. Phía MUA / CHI / TRẢ HÀNG ───────────────────────────────────────────
    {
        const c = soGia()
        await postImportReceiptJournal(c, {
            code: 'NH-T01', totalCost: 5_000_000, paidAmount: 0, createdAt: new Date('2026-11-30T23:30:00Z'),
        } as any, { vatKhauTru: false })
        ca('Phiếu nhập lúc 06:30 sáng 01/12 giờ VN ⇒ bút toán 2026-12-01 (bản UTC: 30/11)',
            c.rows.length >= 1 && ngayCua(c.rows) === '2026-12-01', `ngày: ${ngayCua(c.rows)}`)
    }
    {
        const c = soGia()
        await postExpenseJournal(c, { id: 'e-t1', description: 'Chi thử', amount: 200_000, category: 'electricity', date: '2026-12-01', paidBy: 'cash' } as any)
        await postExpenseJournal(c, { id: 'e-t2', description: 'Chi thử', amount: 300_000, category: 'electricity', date: new Date('2026-11-30T17:00:00Z'), paidBy: 'cash' } as any)
        ca('Chi phí: ngày chọn 01/12 giữ nguyên; mốc 00:00 01/12 giờ VN ⇒ 01/12', ngayCua(c.rows) === '2026-12-01', `ngày: ${ngayCua(c.rows)}`)
    }
    {
        const c = soGia()
        await postReturnJournal(c, {
            code: 'RT-T01', totalRefund: 110_000, vatAmount: 10_000, costValue: 60_000, refundMethod: 'cash',
            createdAt: new Date('2026-11-30T17:30:00Z'),
        } as any)
        ca('Trả hàng mùng 1 lúc 00:30 sáng ⇒ 2026-12-01', c.rows.length >= 2 && ngayCua(c.rows) === '2026-12-01', `ngày: ${ngayCua(c.rows)}`)
    }

    // ── 5. Công cụ admin dời ngày sổ cũ (lib/doiNgayButToanCu) — MẶC ĐỊNH CHẠY THỬ ─────────────────────────────
    {
        const D = await import('../src/lib/doiNgayButToanCu')
        const dong = (o: Partial<import('../src/lib/doiNgayButToanCu').DongLech>) =>
            ({ id: 'x', ref: 'SALE-HD-X', ho: 'ban', cu: '', dung: '', utcGoc: null, amount: 0, branchId: null, ...o }) as import('../src/lib/doiNgayButToanCu').DongLech
        ca('Phân loại: ngày cũ = ngày UTC của chính mốc đúng ⇒ «utc»',
            D.phanLoaiLech(dong({ cu: '2026-11-30', dung: '2026-12-01', utcGoc: '2026-11-30' })) === 'utc')
        ca('Phân loại: có ngày bán riêng mà bút toán mang ngày tạo phiếu ⇒ «ngayTao»',
            D.phanLoaiLech(dong({ cu: '2026-12-03', dung: '2026-10-15', utcGoc: '2026-10-15', vnTao: '2026-12-03', utcTao: '2026-12-02' })) === 'ngayTao')
        ca('Phân loại: phiếu sửa mang ngày bán gốc ⇒ «phieuSua»',
            D.phanLoaiLech(dong({ cu: '2026-10-15', dung: '2026-12-04', utcGoc: '2026-12-03', vnBan: '2026-10-15' })) === 'phieuSua')
        ca('Phân loại: cột ngày không phải ngày (\'Wed Sep 02\') ⇒ «hong», đổi được',
            D.phanLoaiLech(dong({ cu: 'Wed Sep 02', dung: '2026-09-02', utcGoc: '2026-09-01' })) === 'hong'
            && (D.LOAI_DOI_DUOC as string[]).includes('hong'))
        ca('Phân loại: không nhận ra cách tính sai ⇒ «khac» (không bao giờ dời)',
            D.phanLoaiLech(dong({ cu: '2026-09-09', dung: '2026-12-01', utcGoc: '2026-11-30', vnTao: '2026-11-02' })) === 'khac'
            && !(D.LOAI_DOI_DUOC as string[]).includes('khac'))

        const khoa = [{ lockDate: '2026-10-31', branchId: null }, { lockDate: '2026-11-30', branchId: 'cn2' }]
        ca('Khoá áp dụng: chi nhánh 1 ⇒ khoá toàn cửa hàng; chi nhánh 2 ⇒ khoá riêng muộn hơn; không chi nhánh ⇒ mọi khoá (như getCurrentLock)',
            D.ngayKhoaApDung(khoa, 'cn1') === '2026-10-31' && D.ngayKhoaApDung(khoa, 'cn2') === '2026-11-30' && D.ngayKhoaApDung(khoa, null) === '2026-11-30'
            && D.ngayKhoaApDung([], null) === null)

        const kh = D.lapKeHoach([
            dong({ id: 'a', ref: 'SALE-HD-A', cu: '2026-11-30', dung: '2026-12-01', utcGoc: '2026-11-30', amount: 100, branchId: 'cn1' }),
            dong({ id: 'b', ref: 'VAT-HD-A', cu: '2026-11-30', dung: '2026-12-01', utcGoc: '2026-11-30', amount: 10, branchId: 'cn1' }),
            dong({ id: 'c', ref: 'SALE-HD-C', cu: '2026-10-31', dung: '2026-11-01', utcGoc: '2026-10-31', amount: 50, branchId: 'cn1' }),   // ngày cũ trong kỳ khoá
            dong({ id: 'd', ref: 'SALE-HD-D', cu: '2026-11-29', dung: '2026-11-30', utcGoc: '2026-11-29', amount: 70, branchId: 'cn2' }),   // ngày mới trong kỳ khoá cn2
            dong({ id: 'e', ref: 'SALE-HD-E', cu: '2026-09-09', dung: '2026-12-01', utcGoc: '2026-11-30', amount: 90 }),                      // khac
            dong({ id: 'f', ref: 'SALE-HD-F', cu: '2026-12-02', dung: '2026-12-02', utcGoc: '2026-12-01', amount: 999 }),                     // không lệch
            dong({ id: 'g', ref: 'ADJ-SALE-HD-G', cu: 'Wed Sep 02', dung: '2026-11-15', utcGoc: '2026-11-15', amount: 30, branchId: 'cn1' }),  // ngày hỏng
            dong({ id: 'h', ref: 'ADJ-SALE-HD-H', cu: 'Tue Oct 20', dung: '2026-10-20', utcGoc: '2026-10-20', amount: 20, branchId: 'cn1' }),  // ngày hỏng, ngày mới trong kỳ khoá
        ], khoa)
        ca('Ngày hỏng: dời về ngày chứng từ nếu ngày mới không vướng khoá (ngày hỏng không thuộc kỳ nào)',
            kh.theoLoai.hong.so === 2 && kh.vuongKhoa.hong === 1 && kh.doi.some(x => x.id === 'g' && x.loai === 'hong')
            && kh.theoKy.some(k => k.tu === 'ngay-hong' && k.den === '2026-11' && k.so === 1 && k.tienChinh === 30),
            JSON.stringify({ hong: kh.theoLoai.hong, vuong: kh.vuongKhoa, theoKy: kh.theoKy }))
        ca('Kế hoạch: bỏ qua bút toán có ngày CŨ hoặc ngày MỚI trong kỳ đã khoá; «khac» chỉ báo; dòng không lệch bỏ',
            kh.tongLech === 7 && kh.doi.map(x => x.id).join(',') === 'a,b,g' && kh.vuongKhoa.utc === 2 && kh.theoLoai.khac.so === 1
            && kh.mauKhac.length === 1 && kh.mauKhac[0].ref === 'SALE-HD-E',
            JSON.stringify({ tong: kh.tongLech, doi: kh.doi.map(x => x.id), vuong: kh.vuongKhoa, khac: kh.theoLoai.khac }))
        ca('Kế hoạch: gom theo kỳ tháng cũ → tháng mới; tiền chỉ tính bút toán doanh thu (SALE-), không cộng lẫn VAT',
            kh.theoKy.length === 2 && kh.theoKy[0].tu === '2026-11' && kh.theoKy[0].den === '2026-12' && kh.theoKy[0].so === 2
            // utc: a, b, c đổi tháng (d chỉ đổi ngày trong tháng 11); tiền đổi tháng = SALE a 100 + SALE c 50
            && kh.theoKy[0].tienChinh === 100 && kh.theoLoai.utc.doiThang === 3 && kh.theoLoai.utc.tienChinhDoiThang === 150,
            JSON.stringify({ theoKy: kh.theoKy, utc: kh.theoLoai.utc }))

        /* Prisma giả cho cả vòng: đọc theo câu SQL, ghi qua updateMany có chốt ngày cũ. */
        const soGiaCongCu = (o: { hongNhap?: boolean } = {}) => {
            const so = new Map<string, string>([['j1', '2026-11-30'], ['j2', '2026-11-30'], ['j3', '2026-12-03'], ['j4', '2026-10-31']])
            const goi: any[] = []
            return {
                so, goi,
                async $queryRawUnsafe(sql: string) {
                    if (sql.includes('to_regclass')) return [{ t: 'PeriodLock' }]
                    if (sql.includes('FROM "PeriodLock"')) return [{ lockDate: '2026-10-31', branchId: null }]
                    if (sql.includes('JOIN "Transaction"')) return [
                        { id: 'j1', ref: 'SALE-HD-1', cu: '2026-11-30', dung: '2026-12-01', utcGoc: '2026-11-30', amount: 100, branchId: null },
                        { id: 'j2', ref: 'VAT-HD-1', cu: '2026-11-30', dung: '2026-12-01', utcGoc: '2026-11-30', amount: 10, branchId: null },
                        { id: 'j3', ref: 'SALE-HD-2', cu: '2026-12-03', dung: '2026-11-20', utcGoc: '2026-11-20', vnTao: '2026-12-03', utcTao: '2026-12-02', amount: 300, branchId: null },
                        { id: 'j4', ref: 'SALE-HD-3', cu: '2026-10-31', dung: '2026-11-01', utcGoc: '2026-10-31', amount: 40, branchId: null },
                    ]
                    if (sql.includes('JOIN "ImportReceipt"')) { if (o.hongNhap) throw new Error('mất kết nối'); return [] }
                    return []
                },
                journalEntry: {
                    async updateMany({ where, data }: any) {
                        goi.push({ where, data })
                        let count = 0
                        for (const id of where.id.in) if (so.get(id) === where.date) { so.set(id, data.date); count++ }
                        return { count }
                    },
                },
            }
        }
        const t1 = soGiaCongCu()
        const thu = await D.chayDoiNgayButToan(t1)
        ca('Chạy thử: KHÔNG gọi lệnh ghi nào, vẫn báo đủ số theo loại / kỳ / vướng khoá',
            t1.goi.length === 0 && thu.chayThu && thu.keHoach.soDoiDuoc === 3 && thu.keHoach.vuongKhoa.utc === 1 && thu.keHoach.theoLoai.ngayTao.so === 1,
            JSON.stringify({ goi: t1.goi.length, soDoiDuoc: thu.keHoach.soDoiDuoc, vuong: thu.keHoach.vuongKhoa }))

        let nemThieuLoai = false
        try { await D.chayDoiNgayButToan(soGiaCongCu(), { apply: true }) } catch { nemThieuLoai = true }
        ca('Ghi mà không nêu loại ⇒ từ chối (không có loại mặc định)', nemThieuLoai)

        const t2 = soGiaCongCu()
        const ghi = await D.chayDoiNgayButToan(t2, { apply: true, loai: ['utc'] })
        ca('Ghi loại «utc»: dời đúng 2 bút toán, không đụng «ngayTao» và bút toán trong kỳ khoá',
            ghi.daDoi === 2 && t2.so.get('j1') === '2026-12-01' && t2.so.get('j2') === '2026-12-01' && t2.so.get('j3') === '2026-12-03' && t2.so.get('j4') === '2026-10-31',
            JSON.stringify({ daDoi: ghi.daDoi, so: [...t2.so] }))
        const lai = await D.chayDoiNgayButToan(t2, { apply: true, loai: ['utc'] })
        ca('Chạy lại lần hai: chốt ngày cũ ⇒ 0 bút toán bị ghi đè', lai.daDoi === 0, `daDoi lần hai: ${lai.daDoi}`)

        let nemDocHong = '', t3 = soGiaCongCu({ hongNhap: true })
        const thuHong = await D.chayDoiNgayButToan(t3)
        try { await D.chayDoiNgayButToan(t3, { apply: true, loai: ['utc'] }) } catch (e: any) { nemDocHong = String(e?.message || e) }
        ca('Một nhóm đọc HỎNG: chạy thử báo lỗi đọc; ghi bị từ chối, không lệnh ghi nào chạy',
            !!thuHong.loiDoc.nhap && /đọc hỏng/.test(nemDocHong) && t3.goi.length === 0, `loiDoc=${JSON.stringify(thuHong.loiDoc)} nem=${nemDocHong}`)
    }

    console.log(`\n${soCa - soLoi}/${soCa} ca đạt`)
    process.exit(soLoi > 0 ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
