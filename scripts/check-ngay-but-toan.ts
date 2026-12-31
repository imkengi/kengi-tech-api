/**
 * NGÀY BÚT TOÁN = NGÀY VIỆT NAM, KHOÁ SỔ SO CÙNG MỘT THƯỚC (04/12/2026).
 *
 * Chạy:  npx tsx scripts/check-ngay-but-toan.ts
 *        TZ=UTC npx tsx scripts/check-ngay-but-toan.ts
 *   Chạy CẢ HAI múi: prod chạy giờ VN (Dockerfile `ENV TZ=Asia/Ho_Chi_Minh`, máy dev cũng UTC+7), nhưng code đúng không
 *   được phụ thuộc múi giờ máy — mỗi múi lộ một kiểu lỗi khác nhau (mục 6).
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
import { phieuTraGia, themHangTra, type HangTraGia } from './gia-hang-tra'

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

    await kiemKyThue()

    console.log(`\n${soCa - soLoi}/${soCa} ca đạt`)
    process.exit(soLoi > 0 ? 1 : 0)
}

/* ── 6. KỲ THUẾ THEO NGÀY VN — routes/tax.ts, chạy handler THẬT với prisma giả (05/12/2026) ─────────────────────────
 * Prod chạy TZ=Asia/Ho_Chi_Minh: `new Date(y, m, 1)` = 00:00 giờ VN = 17:00Z hôm trước ⇒ `.toISOString().slice(0, 10)`
 * ra HÔM TRƯỚC. Bản cũ lọc hoá đơn điện tử (EInvoice.invoiceDate — chuỗi ngày VN) của 01/GTGT từ NGÀY CUỐI THÁNG TRƯỚC,
 * lịch khấu hao xem trước lùi một ngày, còn "hôm nay" của hạn nộp là ngày UTC. Máy UTC thì ngược lại: chuỗi đúng nhưng
 * mốc DateTime của kỳ lệch 7 giờ. Ca dưới đây đỏ với bản cũ ở ÍT NHẤT một trong hai múi (máy UTC+7 và TZ=UTC). */

type Dong = Record<string, any>

/** So khoảng như Postgres: cột chuỗi với chuỗi, cột DateTime với Date. Lệch kiểu thì Prisma ném lỗi — prisma giả cũng ném. */
function soKhoang(v: any, op: string, x: any): boolean {
    if (v === null || v === undefined) return false
    if ((v instanceof Date) !== (x instanceof Date) || (!(v instanceof Date) && typeof v !== typeof x)) {
        throw new Error(`prisma giả: so cột ${v instanceof Date ? 'DateTime' : typeof v} với ${x instanceof Date ? 'Date' : typeof x} (${op})`)
    }
    const a = v instanceof Date ? v.getTime() : v
    const b = x instanceof Date ? x.getTime() : x
    if (typeof b === 'number' && Number.isNaN(b)) throw new Error('prisma giả: Provided Date object is invalid')
    return op === 'gte' ? a >= b : op === 'gt' ? a > b : op === 'lte' ? a <= b : a < b
}
function khopDk(v: any, dk: any): boolean {
    if (dk === null) return v === null || v === undefined
    if (dk instanceof Date) return v instanceof Date && v.getTime() === dk.getTime()
    if (typeof dk !== 'object') return v === dk
    for (const [op, x] of Object.entries(dk)) {
        if (op === 'in') { if (!(x as any[]).includes(v)) return false }
        else if (op === 'notIn') { if ((x as any[]).includes(v)) return false }
        else if (op === 'not') { if (v === x) return false }
        else if (op === 'contains') { if (!String(v ?? '').includes(String(x))) return false }
        else if (op === 'startsWith') { if (!String(v ?? '').startsWith(String(x))) return false }
        else if (['gte', 'gt', 'lte', 'lt'].includes(op)) { if (!soKhoang(v, op, x)) return false }
        else throw new Error(`prisma giả chưa hiểu toán tử ${op}`)
    }
    return true
}
function khopDong(r: Dong, where: any): boolean {
    for (const [k, dk] of Object.entries(where || {})) {
        if (k === 'OR') { if (!(dk as any[]).some(w => khopDong(r, w))) return false; continue }
        if (k === 'AND') { if (!(dk as any[]).every(w => khopDong(r, w))) return false; continue }
        if (!khopDk(r[k], dk)) return false
    }
    return true
}
/** Bảng giả trong bộ nhớ — đủ cho các route thuế trong mục này (findMany trả nguyên dòng, bỏ qua select / orderBy). */
function bangGia(rows: Dong[] = []) {
    let so = 0
    return {
        rows,
        findMany: async (a: any = {}) => rows.filter(r => khopDong(r, a.where)),
        findFirst: async (a: any = {}) => rows.find(r => khopDong(r, a.where)) ?? null,
        findUnique: async (a: any) => rows.find(r => khopDong(r, a.where)) ?? null,
        count: async (a: any = {}) => rows.filter(r => khopDong(r, a.where)).length,
        aggregate: async (a: any = {}) => {
            const ds = rows.filter(r => khopDong(r, a.where))
            return { _sum: Object.fromEntries(Object.keys(a._sum || {}).map(f => [f, ds.length ? ds.reduce((s, r) => s + (Number(r[f]) || 0), 0) : null])) }
        },
        create: async ({ data }: any) => { const r = { id: `gia-${++so}`, ...data }; rows.push(r); return r },
        updateMany: async ({ where, data }: any) => {
            let n = 0
            for (const r of rows) if (khopDong(r, where)) { Object.assign(r, data); n++ }
            return { count: n }
        },
        deleteMany: async ({ where }: any = {}) => {
            const truoc = rows.length
            for (let i = rows.length - 1; i >= 0; i--) if (khopDong(rows[i], where)) rows.splice(i, 1)
            return { count: truoc - rows.length }
        },
        upsert: async ({ where, create, update }: any) => {
            // khoá ghép { taxType_period: { taxType, period } } ⇒ trải thành điều kiện thường
            const dk = Object.fromEntries(Object.entries(where).flatMap(([k, v]: [string, any]) =>
                k.includes('_') && v && typeof v === 'object' ? Object.entries(v) : [[k, v]]))
            const r = rows.find(x => khopDong(x, dk))
            if (r) { Object.assign(r, update); return r }
            const m = { id: `gia-${++so}`, ...create }
            rows.push(m)
            return m
        },
    }
}

async function kiemKyThue() {
    console.log('\n── 6. Kỳ thuế theo ngày VN (routes/tax.ts)')
    const { default: taxRouter } = await import('../src/routes/tax')
    const { docLichNghiaVu } = await import('../src/lib/lichNghiaVuThue')

    /** Chạy handler THẬT (bỏ authMiddleware, gắn sẵn chủ cửa hàng); log thường của route tắt cho gọn đầu ra. */
    async function goi(method: string, duong: string, prisma: any, o: { body?: any; params?: any; query?: any } = {}) {
        const buoc: Function[] = (taxRouter as any).stack
            .find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []
        if (!buoc.length) throw new Error(`không thấy route ${method} ${duong}`)
        const req: any = {
            params: o.params || {}, query: o.query || {}, body: o.body, headers: {}, method: method.toUpperCase(),
            storePrisma: prisma, user: { userId: 'chu', role: 'admin', isMainBranch: true },
        }
        const res: any = { ma: 200, than: null, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
        const log = console.log
        console.log = () => {}
        try {
            for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }
        } finally { console.log = log }
        return { ma: res.ma as number, than: res.than }
    }

    /* Hoá đơn và phiếu BỊA (repo công khai). Mỗi phiếu có đúng một hoá đơn cùng tiền ⇒ kỳ nào lọc đúng thì "doanh thu
     * chưa xuất hoá đơn" = 0 và mọi chỉ tiêu [23]–[28] chỉ đến từ hoá đơn của kỳ. */
    const hd = (so: string, ngay: string, trangThai: string, vatRate: number, amount: number) =>
        ({ vatRate, amount, vatAmount: amount * vatRate / 100, eInvoice: { invoiceNumber: so, invoiceDate: ngay, status: trangThai, invoiceType: 'NORMAL' } })
    const dongHd = [
        hd('T-01', '2026-09-30', 'SIGNED', 10, 500_000),      // ngày cuối quý 3
        hd('T-02', '2026-11-30', 'SIGNED', 10, 1_000_000),    // NGÀY CUỐI tháng 11
        hd('T-03', '2026-12-01', 'SENT', 5, 2_000_000),       // ngày đầu tháng 12
        hd('T-04', '2026-12-31', 'SIGNED', 8, 3_000_000),     // ngày cuối tháng 12
        hd('T-05', '2027-01-01', 'SIGNED', 10, 4_000_000),    // sang năm
        hd('T-06', '2026-12-15', 'CANCELLED', 10, 9_000_000), // đã huỷ — không bao giờ tính
    ]
    const ban = (id: string, subtotal: number, createdAt: string, transactionDate: string | null) => ({
        id, receiptNumber: `HD-${id}`, status: 'completed', subtotal, tax: subtotal / 10, total: subtotal + subtotal / 10, discount: 0, discountType: null,
        createdAt: new Date(createdAt), transactionDate: transactionDate ? new Date(transactionDate) : null,
    })
    const phieuCuaHang = () => [
            ban('b1', 500_000, '2026-09-30T10:00:00Z', '2026-09-30T10:00:00Z'),    // 17:00 chiều 30/09 giờ VN
            ban('b2', 1_000_000, '2026-12-02T02:00:00Z', '2026-11-30T16:30:00Z'),  // bán 23:30 tối 30/11 giờ VN (nhập bù 02/12)
            ban('b3', 2_000_000, '2026-11-30T20:00:00Z', null),                    // POS 03:00 sáng 01/12 giờ VN
            ban('b4', 3_000_000, '2026-12-31T16:30:00Z', '2026-12-31T16:30:00Z'),  // 23:30 tối 31/12 giờ VN
            ban('b5', 4_000_000, '2026-12-31T17:30:00Z', null),                    // POS 00:30 sáng 01/01/2027 giờ VN
    ]
    const cuaHang = (loaiHinh: string, phieu = phieuCuaHang(), tra: HangTraGia = {}) => themHangTra({
        transaction: bangGia(phieu),
        importReceipt: bangGia(), expense: bangGia(), journalEntry: bangGia(), taxDeclaration: bangGia(),
        taxConfig: bangGia([{ id: 'tc1', isDefault: true, rate: 10, status: 'active' }]),
        storeSettings: bangGia([{ id: 'ss1', businessType: loaiHinh }]),
        eInvoiceItem: { findMany: async ({ where }: any) => dongHd.filter(d => khopDong(d.eInvoice, where?.eInvoice)) },
        $queryRawUnsafe: async () => [],
    } as Record<string, any>, { phieuBan: phieu, ...tra })
    const lap = async (ky: Record<string, any>, loaiHinh = 'company', kho = cuaHang(loaiHinh)) => {
        const r = await goi('post', '/declarations', kho, {
            body: { taxCode: '0000000000', companyName: 'Cửa hàng thử', businessType: loaiHinh, ...ky },
        })
        return { ma: r.ma, d: r.than?.data || {}, loi: r.than?.error }
    }
    const tt = (d: any) => JSON.stringify({ ct23: d.ct23, ct24: d.ct24, ct25: d.ct25, ct26: d.ct26, ct27: d.ct27, ct28: d.ct28, ct29: d.ct29, nguon: d.nguonDoanhThu })

    {
        const { ma, d, loi } = await lap({ periodType: 'month', year: 2026, month: 12 })
        ca('01/GTGT T12/2026: hoá đơn NGÀY CUỐI THÁNG TRƯỚC (30/11) KHÔNG cộng vào tháng 12 — [27] = [28] = 0',
            ma === 201 && d.ct27 === 0 && d.ct28 === 0, `${ma} ${loi || tt(d)}`)
        ca('01/GTGT T12/2026: hoá đơn 01/12 (5%) và 31/12 (8%) tính đủ; hoá đơn huỷ và hoá đơn 01/01 năm sau không tính',
            d.ct23 === 2_000_000 && d.ct24 === 100_000 && d.ct25 === 3_000_000 && d.ct26 === 240_000 && d.ct29 === 5_000_000, tt(d))
        ca('01/GTGT T12/2026: phiếu 03:00 sáng 01/12 giờ VN thuộc tháng 12, phiếu 00:30 sáng 01/01 thuộc năm sau ⇒ không có "doanh thu chưa xuất hoá đơn"',
            d.nguonDoanhThu === 'hóa đơn điện tử đã phát hành', String(d.nguonDoanhThu))
    }
    {
        const t11 = (await lap({ periodType: 'month', year: 2026, month: 11 })).d
        const t12 = (await lap({ periodType: 'month', year: 2026, month: 12 })).d
        ca('01/GTGT T11 + T12/2026: hoá đơn 30/11 tính ĐÚNG MỘT LẦN, ở tháng 11 — tổng [29] hai tháng = tổng hoá đơn hai tháng (6 triệu)',
            t11.ct27 === 1_000_000 && t11.ct28 === 100_000 && t11.ct23 === 0 && t11.ct29 + t12.ct29 === 6_000_000,
            `T11 ${tt(t11)} · T12 [29]=${t12.ct29}`)
    }
    {
        const { d } = await lap({ periodType: 'quarter', year: 2026, quarter: 4 })
        ca('01/GTGT Q4/2026: từ 01/10 tới 31/12 — hoá đơn 30/09 (cuối quý 3) không lọt vào',
            d.ct27 === 1_000_000 && d.ct28 === 100_000 && d.ct23 === 2_000_000 && d.ct25 === 3_000_000 && d.ct29 === 6_000_000, tt(d))
    }
    {
        const { d } = await lap({ periodType: 'month', year: 2027, month: 1 })
        ca('01/GTGT T01/2027: qua năm — hoá đơn 31/12/2026 không lọt vào tháng 1 năm sau',
            d.ct25 === 0 && d.ct26 === 0 && d.ct27 === 4_000_000 && d.ct28 === 400_000 && d.nguonDoanhThu === 'hóa đơn điện tử đã phát hành', tt(d))
    }
    {
        /* Đơn Shopee MII: hoá đơn ghi giá người mua trả (1.500.000), phiếu ghi tiền S-Retail trả (1.000.000). Cùng kỳ còn 500.000 bán quầy chưa
         * có hoá đơn. Trừ thẳng tổng phiếu − tổng hoá đơn thì ra 0, tức khai thiếu đúng 500.000. */
        const khoMii = () => ({
            ...cuaHang('company'),
            transaction: bangGia([
                { ...ban('m1', 1_000_000, '2026-12-05T03:00:00Z', null), receiptNumber: 'ONLINE-MII-TEST1' },
                { ...ban('q1', 500_000, '2026-12-06T03:00:00Z', null), receiptNumber: 'HD-THU-1' },
            ]),
            eInvoiceItem: { findMany: async ({ select }: any) => [{ vatRate: 10, amount: 1_500_000, vatAmount: 150_000, eInvoice: theoSelect({ id: 'h1', invoiceType: 'SALE', transactionId: 'm1', totalAmount: 1_650_000 }, select.eInvoice.select) }] },
        })
        const theoSelect = (r: Dong, select: Dong) => Object.fromEntries(Object.entries(r).filter(([c]) => select[c]))
        const than = { body: { taxCode: '0000000000', companyName: 'Cửa hàng thử', businessType: 'company', periodType: 'month', year: 2026, month: 12 } }
        const r = await goi('post', '/declarations', khoMii(), than), d = r.than?.data || {}
        ca('01/GTGT có đơn Shopee MII: hoá đơn 1.500.000 + 500.000 bán chưa hoá đơn ⇒ [27] = 2.000.000, phần chênh giá MII không lấp mất',
            r.ma === 201 && d.ct27 === 2_000_000 && d.ct28 === 200_000 && String(d.nguonDoanhThu).includes('500.000đ doanh thu chưa xuất hóa đơn'), `${r.ma} ${r.than?.error || tt(d)}`)
        const hong: any = khoMii(), goc = hong.transaction.findMany
        hong.transaction.findMany = async (a: any) => { if (a?.where?.receiptNumber) throw new Error('mất kết nối'); return goc(a) }
        const im = console.error
        console.error = () => {}
        const r2 = await goi('post', '/declarations', hong, than)
        console.error = im
        ca('… không đọc được phiếu MII ⇒ báo lỗi, KHÔNG lưu tờ khai thiếu doanh thu', r2.ma === 500 && hong.taxDeclaration.rows.length === 0, `${r2.ma} ${hong.taxDeclaration.rows.length}`)
    }
    {
        /* HÀNG KHÁCH TRẢ trên 01/GTGT của công ty (31/12/2026). Đơn c1 (5 triệu) đã xuất hoá đơn, đơn c2 (2 triệu) chưa; mỗi đơn khách trả lại một phần. Đơn
         * chưa có hoá đơn thì trừ theo phiếu trả; đơn đã có hoá đơn chỉ giảm bằng tờ điều chỉnh, ở kỳ của tờ đó. */
        const c1 = { ...ban('c1', 5_000_000, '2026-12-05T03:00:00Z', null) }, c2 = { ...ban('c2', 2_000_000, '2026-12-06T03:00:00Z', null) }
        const toBan = { id: 'h-c1', transactionId: 'c1', invoiceType: 'SALE', status: 'SENT', invoiceNumber: 'T-20', invoiceDate: '2026-12-05', totalAmount: 5_500_000 }
        const toGiam = (ngay: string) => ({ id: 'h-dc', transactionId: 'c1', invoiceType: 'ADJUSTMENT', status: 'SENT', invoiceNumber: 'T-21', invoiceDate: ngay, totalAmount: -1_100_000, adjustReturnCode: 'RT-A' })
        const khoTra = (to: any[], them: HangTraGia = {}) => ({
            ...cuaHang('company', [c1, c2], {
                phieuTra: [phieuTraGia('RT-A', c1, new Date('2026-12-10T03:00:00Z'), 1_100_000), phieuTraGia('RT-B', c2, new Date('2026-12-11T03:00:00Z'), 550_000)], hoaDon: to, ...them,
            }),
            eInvoiceItem: { findMany: async ({ where }: any) => to.map(h => ({ vatRate: 10, amount: h.totalAmount / 1.1, vatAmount: h.totalAmount / 11, eInvoice: h })).filter(x => khopDong(x.eInvoice, where?.eInvoice)) },
        })
        const T12 = { periodType: 'month', year: 2026, month: 12 }, tron = (n: any) => Math.round(Number(n))
        const cho = (await lap(T12, 'company', khoTra([toBan]))).d
        ca('01/GTGT hàng khách trả: đơn chưa hoá đơn trừ 500.000đ; đơn có hoá đơn chưa có tờ điều chỉnh thì KHÔNG trừ mà nói rõ còn 1.000.000đ',
            tron(cho.ct27) === 6_500_000 && tron(cho.ct28) === 650_000 && /Đã trừ 500\.000đ/.test(cho.nguonDoanhThu) && /Còn 1\.000\.000đ hàng khách trả, giảm giá sau bán chưa trừ/.test(cho.nguonDoanhThu), tt(cho))
        const cung = (await lap(T12, 'company', khoTra([toBan, toGiam('2026-12-12')]))).d
        ca('… tờ điều chỉnh lập trong tháng: [27] giảm thêm 1.000.000đ đúng một lần, không hiện lại như «chưa xuất hoá đơn»',
            tron(cung.ct27) === 5_500_000 && tron(cung.ct28) === 550_000 && !/chưa trừ/.test(cung.nguonDoanhThu), tt(cung))
        const sau = khoTra([toBan, toGiam('2027-01-05')])
        const t12 = (await lap(T12, 'company', sau)).d, t1 = (await lap({ periodType: 'month', year: 2027, month: 1 }, 'company', sau)).d
        ca('… tờ điều chỉnh lập tháng sau: tháng khách trả giữ nguyên, tháng của tờ điều chỉnh mới giảm 1.000.000đ',
            tron(t12.ct27) === 6_500_000 && !/chưa trừ/.test(t12.nguonDoanhThu) && tron(t1.ct27) === -1_000_000 && tron(t1.ct28) === -100_000, `T12 ${tt(t12)} · T1 ${tt(t1)}`)
        const im = console.error, khoHong: any = khoTra([toBan], { hong: true })
        console.error = () => {}
        const hongTra = await lap(T12, 'company', khoHong)
        console.error = im
        ca('… không đọc được phiếu trả ⇒ báo lỗi, KHÔNG lưu tờ khai chưa trừ hàng trả', hongTra.ma === 500 && khoHong.taxDeclaration.rows.length === 0, `${hongTra.ma} ${khoHong.taxDeclaration.rows.length}`)
    }
    {
        const { ma, d, loi } = await lap({ periodType: 'month', year: 2026, month: 12 }, 'household')
        ca('01/CNKD T12/2026 (hộ KD): doanh thu kỳ theo ngày VN 5.500.000đ; luỹ kế từ 00:00 01/01 tới hết 30/11 giờ VN ⇒ cuối kỳ 7.150.000đ',
            ma === 201 && d.formType === '01_CNKD' && d.cnkdRevenue === 5_500_000 && String(d.nguonDoanhThu || '').includes('7.150.000'),
            `${ma} ${loi || JSON.stringify({ dt: d.cnkdRevenue, nguon: d.nguonDoanhThu })}`)
    }

    // Lịch khấu hao xem trước + khấu hao luỹ kế (TSCĐ bịa)
    {
        const p = {
            fixedAsset: bangGia([
                { id: 'ts1', code: 'TS-THU-1', name: 'Máy thử', acquisitionDate: '2026-01-15', originalCost: 1_200_000, residualValue: 0, usefulLifeMonths: 12, method: 'straight-line', status: 'active', accumulatedDepreciation: 0 },
                { id: 'ts2', code: 'TS-THU-2', name: 'Máy thử 2', acquisitionDate: '2026-12-20', originalCost: 200_000, residualValue: 0, usefulLifeMonths: 2, method: 'straight-line', status: 'active', accumulatedDepreciation: 0 },
            ]),
        }
        const lich = (await goi('get', '/fixed-assets/:id/depreciation', p, { params: { id: 'ts1' } })).than?.data?.schedule || []
        ca('Lịch khấu hao xem trước: mỗi kỳ mang NGÀY CUỐI THÁNG thật (31/01, 28/02 … 31/12) — không lùi một ngày',
            lich.length === 12 && lich[0].date === '2026-01-31' && lich[1].date === '2026-02-28' && lich[11].date === '2026-12-31'
            && lich[0].year === 2026 && lich[0].month === 1 && lich[11].month === 12, JSON.stringify(lich.map((x: any) => x.date)))
        const lich2 = (await goi('get', '/fixed-assets/:id/depreciation', p, { params: { id: 'ts2' } })).than?.data?.schedule || []
        ca('Lịch khấu hao qua năm: mua 20/12/2026 ⇒ kỳ 31/12/2026 rồi 31/01/2027',
            lich2.map((x: any) => `${x.date}|${x.year}-${x.month}`).join(',') === '2026-12-31|2026-12,2027-01-31|2027-1', JSON.stringify(lich2))
        await voiDongHoGhim('2026-03-01T06:30:00+07:00', async () => {
            const r = await goi('get', '/fixed-assets/:id', p, { params: { id: 'ts1' } })
            ca('Khấu hao luỹ kế lúc 06:30 sáng 01/03 giờ VN (ngày UTC còn 28/02): đã dùng 2 tháng ⇒ 200.000đ',
                r.than?.data?.accumulatedDepreciation === 200_000, `luỹ kế: ${r.than?.data?.accumulatedDepreciation}`)
        })
    }

    // "Hôm nay" của hạn nộp thuế = ngày VN (mốc bịa, loại 'thu-nghiem' để việc gieo lịch không đụng tới)
    await voiDongHoGhim('2026-12-01T06:30:00+07:00', async () => {
        const moc = () => bangGia([
            { id: 'h1', taxType: 'thu-nghiem', period: 'T10/2026', dueDate: '2026-11-30', status: 'pending', notes: 'mốc thử' },
            { id: 'h2', taxType: 'thu-nghiem', period: 'T11/2026', dueDate: '2026-12-01', status: 'pending', notes: 'mốc thử' },
            { id: 'h3', taxType: 'thu-nghiem', period: 'T09/2026', dueDate: '2026-10-20', status: 'submitted', notes: 'mốc thử' },
        ])
        const trangThai = (b: any, id: string) => b.rows.find((x: any) => x.id === id)?.status

        const p1 = { taxDeadline: moc() }
        const r1 = await goi('get', '/deadlines/overdue', p1)
        ca('06:30 sáng 01/12 giờ VN (ngày UTC còn 30/11): /deadlines/overdue chuyển mốc hạn 30/11 sang QUÁ HẠN, mốc hạn hôm nay vẫn chờ',
            (r1.than?.data || []).map((x: any) => x.id).join(',') === 'h1' && trangThai(p1.taxDeadline, 'h2') === 'pending', JSON.stringify(r1.than))

        const p2 = { taxDeadline: moc(), journalEntry: bangGia() }
        const r2 = await goi('get', '/reports/tax-obligations', p2)
        ca('… /reports/tax-obligations: today = 2026-12-01, năm mặc định 2026, mốc hạn 30/11 thành quá hạn',
            r2.than?.data?.today === '2026-12-01' && r2.than?.data?.year === 2026 && trangThai(p2.taxDeadline, 'h1') === 'overdue'
            && trangThai(p2.taxDeadline, 'h2') === 'pending', JSON.stringify({ ma: r2.ma, today: r2.than?.data?.today, year: r2.than?.data?.year, loi: r2.than?.error }))

        const p3: any = {
            taxDeadline: moc(), storeSettings: bangGia([{ id: 'ss1', businessType: 'company' }]), taxDeclaration: bangGia(),
            journalEntry: bangGia(), payrollEntry: bangGia(), payrollPeriod: bangGia(),
        }
        const log = console.log
        console.log = () => {}
        try { await docLichNghiaVu(p3, { year: 2026 }) } finally { console.log = log }
        ca('… GET /deadlines (lib/lichNghiaVuThue, chung với công cụ AI): mốc hạn 30/11 thành quá hạn, mốc hạn hôm nay vẫn chờ',
            trangThai(p3.taxDeadline, 'h1') === 'overdue' && trangThai(p3.taxDeadline, 'h2') === 'pending',
            JSON.stringify(p3.taxDeadline.rows.filter((x: any) => x.taxType === 'thu-nghiem').map((x: any) => `${x.id}:${x.status}`)))
    })
}

main().catch(e => { console.error(e); process.exit(1) })
