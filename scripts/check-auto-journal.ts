/**
 * Kiểm chứng bút toán tự động phía MUA / CHI PHÍ / TRẢ HÀNG.
 *
 * Chạy:  npx tsx scripts/check-auto-journal.ts
 *
 * Dùng client giả (chỉ ghi vào mảng) nên KHÔNG đụng vào cơ sở dữ liệu nào.
 * Mỗi ca kiểm tra hai thứ:
 *   1. Tổng Nợ = tổng Có (nguyên tắc bút toán kép — sai là sổ vỡ)
 *   2. Số tiền rơi đúng tài khoản kỳ vọng
 */

import {
    postImportReceiptJournal, postExpenseJournal, postReturnJournal, postStockAdjustJournal,
    reverseJournalRefs, refsOfImport,
} from '../src/lib/autoJournalPurchase'

type Entry = {
    date: string; description: string
    debitAccount: string; creditAccount: string
    amount: number; reference: string; referenceType: string
}

function fakeClient() {
    const rows: Entry[] = []
    return {
        rows,
        journalEntry: {
            create: async ({ data }: any) => {
                if (rows.some(r => r.reference === data.reference)) {
                    throw new Error('Unique constraint failed on reference')
                }
                rows.push(data)
                return data
            },
            findMany: async ({ where }: any) => {
                // reference { in } / { startsWith } / chuỗi, và OR — đủ cho dò khoá lúc ghi lẫn đảo bút toán khi huỷ phiếu
                const khop = (r: Entry, w: any): boolean => {
                    if (Array.isArray(w?.OR)) return w.OR.some((x: any) => khop(r, x))
                    const ref = w?.reference
                    if (Array.isArray(ref?.in)) return ref.in.includes(r.reference)
                    if (typeof ref?.startsWith === 'string') return r.reference.startsWith(ref.startsWith)
                    if (typeof ref === 'string') return r.reference === ref
                    return false
                }
                return rows.filter(r => khop(r, where))
            },
        },
    }
}

let soCa = 0, soLoi = 0
const fmt = (v: number) => new Intl.NumberFormat('vi-VN').format(v)

function kiemTra(ten: string, rows: Entry[], kyVong: Record<string, number>) {
    soCa++
    const no: Record<string, number> = {}, co: Record<string, number> = {}
    for (const r of rows) {
        no[r.debitAccount] = (no[r.debitAccount] ?? 0) + r.amount
        co[r.creditAccount] = (co[r.creditAccount] ?? 0) + r.amount
    }
    const tongNo = Object.values(no).reduce((s, v) => s + v, 0)
    const tongCo = Object.values(co).reduce((s, v) => s + v, 0)
    const loi: string[] = []
    if (tongNo !== tongCo) loi.push(`LỆCH CÂN ĐỐI: Nợ ${fmt(tongNo)} ≠ Có ${fmt(tongCo)}`)
    for (const [khoa, mong] of Object.entries(kyVong)) {
        const [ve, tk] = khoa.split(':')
        const thuc = (ve === 'N' ? no : co)[tk!] ?? 0
        if (thuc !== mong) loi.push(`${ve === 'N' ? 'Nợ' : 'Có'} ${tk}: thực ${fmt(thuc)} ≠ kỳ vọng ${fmt(mong)}`)
    }
    if (loi.length) {
        soLoi++
        console.log(`✗ ${ten}`)
        for (const l of loi) console.log(`    ${l}`)
        console.log(`    bút toán: ${rows.map(r => `${r.debitAccount}/${r.creditAccount}=${fmt(r.amount)}`).join(' · ')}`)
    } else {
        console.log(`✓ ${ten}  (Nợ = Có = ${fmt(tongNo)}, ${rows.length} bút toán)`)
    }
}

async function main() {
    const ngay = new Date('2026-08-13T03:00:00Z')

    // ── 1. Nhập hàng, doanh nghiệp khấu trừ VAT, trả trước một phần ─────────
    {
        const c = fakeClient()
        await postImportReceiptJournal(c, {
            code: 'NH-TEST-1', supplierName: 'NCC A',
            totalCost: 10_000_000, vatAmount: 1_000_000,
            shippingFee: 200_000, importTax: 0, otherFees: 0, totalDiscount: 300_000,
            paidAmount: 5_000_000, createdAt: ngay,
        }, { vatKhauTru: true })
        // 156 = 10.000.000 + 200.000 − 300.000 = 9.900.000; 1331 = 1.000.000
        // 331 (Có) = 10.900.000; trả ngay: Nợ 331 5.000.000 / Có 111
        kiemTra('Nhập hàng — DN khấu trừ VAT, trả trước 5 triệu', c.rows, {
            'N:156': 9_900_000, 'N:1331': 1_000_000, 'N:331': 5_000_000,
            'C:331': 10_900_000, 'C:111': 5_000_000,
        })
    }

    // ── 2. Nhập hàng, hộ kinh doanh (VAT vào giá vốn, KHÔNG ghi 1331) ───────
    {
        const c = fakeClient()
        await postImportReceiptJournal(c, {
            code: 'NH-TEST-2', totalCost: 10_000_000, vatAmount: 1_000_000,
            shippingFee: 200_000, totalDiscount: 300_000, paidAmount: 0, createdAt: ngay,
        }, { vatKhauTru: false })
        kiemTra('Nhập hàng — HKD, VAT nằm trong giá vốn', c.rows, {
            'N:156': 10_900_000, 'N:1331': 0, 'C:331': 10_900_000,
        })
    }

    // ── 3. Ghi hai lần cùng một phiếu → không được nhân đôi ────────────────
    {
        const c = fakeClient()
        const r = { code: 'NH-TEST-3', totalCost: 5_000_000, paidAmount: 0, createdAt: ngay }
        await postImportReceiptJournal(c, r as any, { vatKhauTru: true })
        await postImportReceiptJournal(c, r as any, { vatKhauTru: true })
        kiemTra('Nhập hàng — chạy lại lần hai không ghi trùng', c.rows, {
            'N:156': 5_000_000, 'C:331': 5_000_000,
        })
    }

    // ── 4. Chi phí thuê mặt bằng có hóa đơn VAT ────────────────────────────
    {
        const c = fakeClient()
        await postExpenseJournal(c, {
            id: 'e1', description: 'Thuê mặt bằng T8', amount: 11_000_000,
            category: 'rent', date: ngay, vatAmount: 1_000_000, paidBy: 'cash',
        })
        kiemTra('Chi phí thuê mặt bằng — tách VAT khỏi chi phí', c.rows, {
            'N:6421': 10_000_000, 'N:1331': 1_000_000, 'C:111': 11_000_000,
        })
    }

    // ── 5. Trả tiền NCC: là GIẢM NỢ, không phải chi phí ────────────────────
    {
        const c = fakeClient()
        await postExpenseJournal(c, {
            id: 'e2', description: 'Trả tiền NCC A', amount: 5_000_000,
            category: 'supplier_payment', date: ngay, vatAmount: 500_000, paidBy: 'bank',
        })
        kiemTra('Trả tiền NCC — vào 331, không vào 642, bỏ qua VAT', c.rows, {
            'N:331': 5_000_000, 'N:1331': 0, 'N:6428': 0, 'C:112': 5_000_000,
        })
    }

    // ── 6. Chi phí điện (trước đây rơi vào 6428 "CP khác") ─────────────────
    {
        const c = fakeClient()
        await postExpenseJournal(c, {
            id: 'e3', description: 'Tiền điện T8', amount: 2_000_000,
            category: 'electricity', date: ngay, paidBy: 'cash',
        })
        kiemTra('Chi phí điện — vào 6422 CP điện nước', c.rows, {
            'N:6422': 2_000_000, 'C:111': 2_000_000,
        })
    }

    // ── 7. Trả hàng: giảm doanh thu + giảm VAT + nhập lại kho ──────────────
    {
        const c = fakeClient()
        await postReturnJournal(c, {
            code: 'RT-0001', customerName: 'Chị Lan', originalInvoice: 'HD-123',
            totalRefund: 1_100_000, vatAmount: 100_000, costValue: 600_000,
            refundMethod: 'cash', createdAt: ngay,
        })
        // Nợ 5212 1.000.000 + Nợ 3331 100.000 / Có 111 1.100.000
        // Nợ 156 600.000 / Có 632 600.000
        kiemTra('Trả hàng — trả tiền mặt, có nhập lại kho', c.rows, {
            'N:5212': 1_000_000, 'N:3331': 100_000, 'N:156': 600_000,
            'C:111': 1_100_000, 'C:632': 600_000,
        })
    }

    // ── 8. Trả hàng bằng công nợ / đổi hàng: không đụng quỹ tiền ───────────
    {
        const c = fakeClient()
        await postReturnJournal(c, {
            code: 'RT-0002', totalRefund: 500_000, refundMethod: 'store_credit',
            costValue: 0, createdAt: ngay,
        })
        kiemTra('Trả hàng — store credit, không xuất quỹ', c.rows, {
            'N:5212': 500_000, 'C:131': 500_000, 'C:111': 0,
        })
    }

    // ── 9. Đảo bút toán khi hủy phiếu nhập ─────────────────────────────────
    {
        const c = fakeClient()
        await postImportReceiptJournal(c, {
            code: 'NH-TEST-9', totalCost: 3_000_000, vatAmount: 300_000,
            paidAmount: 0, createdAt: ngay,
        } as any, { vatKhauTru: true })
        const daDao = await reverseJournalRefs(c, refsOfImport('NH-TEST-9'))
        const tongNo = c.rows.reduce((s, r) => s + (r.debitAccount === '156' ? r.amount : 0), 0)
        const tongCo = c.rows.reduce((s, r) => s + (r.creditAccount === '156' ? r.amount : 0), 0)
        soCa++
        if (daDao !== 2 || tongNo !== tongCo) {
            soLoi++
            console.log(`✗ Đảo bút toán phiếu nhập — đảo ${daDao} bút toán, 156 Nợ ${fmt(tongNo)} vs Có ${fmt(tongCo)}`)
        } else {
            console.log(`✓ Đảo bút toán phiếu nhập  (đảo ${daDao} bút toán, TK156 về 0)`)
        }
    }

    // ── 10. Kiểm kê THIẾU: Nợ 1381 / Có 156 ───────────────────────────────
    {
        const c = fakeClient()
        await postStockAdjustJournal(c, {
            id: 'adj1', productName: 'Sữa tươi', quantity: -12, costPrice: 25_000,
            reason: 'Kiểm kê tháng 8', date: ngay,
        })
        kiemTra('Kiểm kê thiếu — treo 1381, giảm 156', c.rows, {
            'N:1381': 300_000, 'C:156': 300_000, 'N:632': 0,
        })
    }

    // ── 11. Kiểm kê THỪA: Nợ 156 / Có 3381 ────────────────────────────────
    {
        const c = fakeClient()
        await postStockAdjustJournal(c, {
            id: 'adj2', productName: 'Bánh quy', quantity: 5, costPrice: 40_000, date: ngay,
        })
        kiemTra('Kiểm kê thừa — tăng 156, treo 3381', c.rows, {
            'N:156': 200_000, 'C:3381': 200_000,
        })
    }

    // ── 12. Điều chỉnh 0 hoặc không có giá vốn → không ghi gì ─────────────
    {
        const c = fakeClient()
        await postStockAdjustJournal(c, { id: 'adj3', quantity: 0, costPrice: 25_000, date: ngay })
        await postStockAdjustJournal(c, { id: 'adj4', quantity: -3, costPrice: 0, date: ngay })
        soCa++
        if (c.rows.length !== 0) { soLoi++; console.log(`✗ Điều chỉnh 0 / thiếu giá vốn — không được ghi bút toán (đã ghi ${c.rows.length})`) }
        else console.log('✓ Điều chỉnh 0 hoặc thiếu giá vốn — không ghi bút toán rác')
    }

    /* ── 13. Giảm giá theo PHẦN TRĂM ────────────────────────────────────────
     *
     * Cột `discount` là SỐ TIỀN hay PHẦN TRĂM tùy `discountType`. Bản trước ghi
     * thẳng tx.discount vào TK 521, nên đơn giảm 10% bị ghi là 10 ĐỒNG. Hậu quả
     * không dừng ở doanh thu sai: bút toán thu tiền (Nợ 111 = doanh thu + thuế −
     * giảm giá) cũng lệch, nên số dư tiền mặt trên sổ trôi dần khỏi thực tế.
     */
    {
        const { createJournalEntriesForTransaction } = await import('../src/lib/autoJournal')
        const c = fakeClient()
        await createJournalEntriesForTransaction(c as any, {
            id: 'tx-pc', receiptNumber: 'HD500',
            subtotal: 1_000_000, discount: 10, discountType: 'percent',
            tax: 90_000, total: 990_000, amountReceived: 990_000,
            createdAt: new Date('2026-08-10'), items: [],
        } as any, { skipDupCheck: true })
        const disc = c.rows.find(r => r.reference === 'DISC-HD500')
        soCa++
        if (!disc || disc.amount !== 100_000) {
            soLoi++
            console.log(`✗ Giảm 10% trên 1tr phải ghi 100.000đ vào TK521 (ghi ${disc?.amount})`)
        } else console.log('✓ Giảm giá phần trăm quy ra đúng số tiền trước khi ghi sổ')

        // Bút toán phải cân: Nợ 111 = doanh thu + thuế − giảm giá = tổng thực thu
        const no = c.rows.reduce((s, r) => s + (r.debitAccount.startsWith('111') ? r.amount : 0), 0)
        const co = c.rows.reduce((s, r) => s + (r.creditAccount.startsWith('111') ? r.amount : 0), 0)
        soCa++
        if (no - co !== 990_000) {
            soLoi++
            console.log(`✗ Tiền mặt ghi sổ phải bằng thực thu 990.000đ (đang ${no - co})`)
        } else console.log('✓ Tiền mặt vào sổ khớp đúng số thực thu của đơn giảm %')
    }
    {
        /* Payload THẬT của máy bán hàng web khi bấm nút %: discount là SỐ TIỀN đã quy (100.000),
         * nhãn vẫn 'percent'. Bản 14/08 hiểu là 100.000% ⇒ DISC 1 TỶ, Có 111 âm theo (soát 13/10/2026). */
        const { createJournalEntriesForTransaction } = await import('../src/lib/autoJournal')
        const c = fakeClient()
        await createJournalEntriesForTransaction(c as any, {
            id: 'tx-pos', receiptNumber: 'HD502',
            subtotal: 1_000_000, discount: 100_000, discountType: 'percent',
            tax: 0, total: 900_000, amountReceived: 900_000,
            createdAt: new Date('2026-08-10'), items: [],
        } as any, { skipDupCheck: true })
        const disc = c.rows.find(r => r.reference === 'DISC-HD502')
        soCa++
        if (!disc || disc.amount !== 100_000) {
            soLoi++
            console.log(`✗ POS gửi số tiền 100.000đ kèm nhãn % — phải ghi 100.000đ (ghi ${disc?.amount})`)
        } else console.log('✓ Nhãn % mà con số là tiền (POS web) — ghi đúng số tiền, không nhân thành tỷ')
        const no = c.rows.reduce((s, r) => s + (r.debitAccount.startsWith('111') ? r.amount : 0), 0)
        const co = c.rows.reduce((s, r) => s + (r.creditAccount.startsWith('111') ? r.amount : 0), 0)
        soCa++
        if (no - co !== 900_000) {
            soLoi++
            console.log(`✗ Tiền mặt ghi sổ phải bằng thực thu 900.000đ (đang ${no - co})`)
        } else console.log('✓ Tiền mặt vào sổ khớp thực thu của phiếu POS giảm %')
    }
    {
        // Giảm giá số tiền tuyệt đối vẫn giữ nguyên hành vi cũ
        const { createJournalEntriesForTransaction } = await import('../src/lib/autoJournal')
        const c = fakeClient()
        await createJournalEntriesForTransaction(c as any, {
            id: 'tx-fx', receiptNumber: 'HD501',
            subtotal: 1_000_000, discount: 50_000, discountType: 'fixed',
            tax: 95_000, total: 1_045_000, amountReceived: 1_045_000,
            createdAt: new Date('2026-08-10'), items: [],
        } as any, { skipDupCheck: true })
        const disc = c.rows.find(r => r.reference === 'DISC-HD501')
        soCa++
        if (!disc || disc.amount !== 50_000) {
            soLoi++
            console.log(`✗ Giảm giá số tiền phải giữ nguyên 50.000đ (ghi ${disc?.amount})`)
        } else console.log('✓ Giảm giá dạng số tiền không bị quy đổi nhầm')
    }

    /* 03/12/2026 — dòng 'credit' (ghi nợ) KHÔNG phải tiền đã thu. Phải kêu: đơn 1tr, khách trả 300k tiền
     * mặt + ghi nợ 700k ⇒ doanh thu Nợ 131, thu 300k Nợ 111 / Có 131 — 131 còn đúng 700k. */
    {
        const { createJournalEntriesForTransaction } = await import('../src/lib/autoJournal')
        const c = fakeClient()
        await createJournalEntriesForTransaction(c as any, {
            id: 'tx-no', receiptNumber: 'HD600', subtotal: 1_000_000, discount: 0, tax: 0, total: 1_000_000,
            amountReceived: 300_000, createdAt: new Date('2026-08-10T03:00:00Z'), items: [],
            payments: [{ type: 'credit', amount: 700_000 }, { type: 'cash', amount: 300_000 }],
        } as any, { skipDupCheck: true })
        const no131 = c.rows.reduce((s, r) => s + (r.debitAccount === '131' ? r.amount : 0) - (r.creditAccount === '131' ? r.amount : 0), 0)
        const no111 = c.rows.reduce((s, r) => s + (r.debitAccount === '111' ? r.amount : 0) - (r.creditAccount === '111' ? r.amount : 0), 0)
        soCa++
        if (no131 !== 700_000 || no111 !== 300_000) {
            soLoi++
            console.log(`✗ Bán chịu 700k + tiền mặt 300k: 131 phải còn 700k, 111 = 300k (đang 131=${no131}, 111=${no111})`)
        } else console.log('✓ Dòng ghi nợ không bị tính là tiền đã thu — 131 giữ đúng phần khách nợ')
    }
    /* Phải kêu: trả bằng THẺ / VietQR / bank_transfer ⇒ 112, không phải 111. Phải im: tiền mặt vẫn 111. */
    {
        const { createJournalEntriesForTransaction, tkTienBan } = await import('../src/lib/autoJournal')
        const c = fakeClient()
        await createJournalEntriesForTransaction(c as any, {
            id: 'tx-the', receiptNumber: 'HD601', subtotal: 500_000, discount: 0, tax: 0, total: 500_000,
            amountReceived: 500_000, createdAt: new Date('2026-08-10T03:00:00Z'), items: [],
            payments: [{ type: 'card', amount: 500_000 }],
        } as any, { skipDupCheck: true })
        const sale = c.rows.find(r => r.reference === 'SALE-HD601')
        soCa++
        const loai = ['card', 'VIETQR', 'bank_transfer', 'MOMO_WALLET', 'ewallet', 'MIXEDCARD'].every(t => tkTienBan(t).code === '112')
            && ['cash', 'COD', '', null].every(t => tkTienBan(t as any).code === '111')
        if (sale?.debitAccount !== '112' || !loai) {
            soLoi++
            console.log(`✗ Trả thẻ phải ghi Nợ 112 (đang ${sale?.debitAccount}); bảng loại: ${loai}`)
        } else console.log('✓ Thẻ / ví / VietQR / chuyển khoản vào 112, tiền mặt vào 111')
    }
    /* Phải kêu: đơn lúc 00:30 sáng 01/09 giờ VN (17:30 UTC 31/08) ghi ngày 2026-09-01, không phải tháng trước. */
    {
        const { createJournalEntriesForTransaction } = await import('../src/lib/autoJournal')
        const c = fakeClient()
        await createJournalEntriesForTransaction(c as any, {
            id: 'tx-dem', receiptNumber: 'HD602', subtotal: 100_000, discount: 0, tax: 0, total: 100_000,
            amountReceived: 100_000, createdAt: new Date('2026-08-31T17:30:00Z'), items: [],
            payments: [{ type: 'cash', amount: 100_000 }],
        } as any, { skipDupCheck: true })
        const sale = c.rows.find(r => r.reference === 'SALE-HD602')
        soCa++
        if (sale?.date !== '2026-09-01') {
            soLoi++
            console.log(`✗ Đơn 00:30 sáng 01/09 giờ VN phải ghi ngày 2026-09-01 (đang ${sale?.date})`)
        } else console.log('✓ Bút toán bán ghi theo NGÀY VIỆT NAM — đơn sau nửa đêm không rơi về kỳ trước')
    }

    /* ── THU BẰNG NHIỀU LOẠI TIỀN (04/12/2026) ─────────────────────────────────────────────────────────────────
     * Bản 03/12 lấy MỘT tài khoản cho cả phiếu theo khoản thu lớn nhất: 400k tiền mặt + 600k chuyển khoản ghi trọn
     * 1tr vào 112 — quỹ tiền mặt trên sổ hụt 400k, tiền gửi dôi 400k so với sao kê. Nay doanh thu qua 131 rồi mỗi tài
     * khoản một bút toán thu COLLECT-<số>-111 / -112; khoá chống trùng theo tiền tố giữ nguyên. Số liệu bịa. */
    const { createJournalEntriesForTransaction: ghiBan, reverseJournalEntriesForTransaction: daoBan, PLATFORM_AR } = await import('../src/lib/autoJournal')
    const phieuBan = (rn: string, them: Record<string, any>) => ({
        id: `tx-${rn}`, receiptNumber: rn, subtotal: 1_000_000, discount: 0, tax: 0, total: 1_000_000,
        amountReceived: 1_000_000, createdAt: new Date('2026-12-02T03:00:00Z'), items: [], ...them,
    }) as any
    const coKhoa = (rows: Entry[], ref: string) => rows.some(r => r.reference === ref)
    const soDu = (rows: Entry[], tk: string) => rows.reduce((s, r) => s + (r.debitAccount === tk ? r.amount : 0) - (r.creditAccount === tk ? r.amount : 0), 0)
    {
        // Phải kêu: khách đưa 500k tiền mặt + chuyển khoản 600k cho phiếu 1tr ⇒ thối 100k TIỀN MẶT ⇒ 111 = 400k, 112 = 600k
        const c = fakeClient()
        const tx = phieuBan('HD610', { amountReceived: 1_100_000, payments: [{ type: 'cash', amount: 500_000 }, { type: 'bank_transfer', amount: 600_000 }] })
        await ghiBan(c as any, tx)
        kiemTra('Tiền mặt + chuyển khoản (có tiền thối) — doanh thu qua 131, thu tách 111 = 400k / 112 = 600k', c.rows, {
            'N:131': 1_000_000, 'C:131': 1_000_000, 'C:511': 1_000_000, 'N:111': 400_000, 'N:112': 600_000,
        })
        soCa++
        if (!coKhoa(c.rows, 'COLLECT-HD610-111') || !coKhoa(c.rows, 'COLLECT-HD610-112') || coKhoa(c.rows, 'COLLECT-HD610')) {
            soLoi++
            console.log(`✗ Khoá thu tách phải là COLLECT-HD610-111 / -112 (đang: ${c.rows.map(r => r.reference).join(', ')})`)
        } else console.log('✓ Khoá thu tách theo SỐ TÀI KHOẢN (COLLECT-<số>-111 / -112), không có COLLECT-<số> trơn')

        // Chạy lại (ghi bù / đối chiếu) — không thêm gì
        const truoc = c.rows.length
        const kq2 = await ghiBan(c as any, tx, { skipDupCheck: true })
        soCa++
        if (c.rows.length !== truoc || kq2.created.length !== 0) {
            soLoi++
            console.log(`✗ Chạy lại phiếu thu tách phải không ghi thêm (thêm ${c.rows.length - truoc})`)
        } else console.log('✓ Chạy lại phiếu thu tách (kể cả skipDupCheck) không ghi trùng')

        // Huỷ phiếu ⇒ đảo cả hai bút toán thu tách, mọi tài khoản về 0
        await daoBan(c as any, 'HD610')
        soCa++
        const conDu = ['111', '112', '131', '511'].map(tk => `${tk}=${soDu(c.rows, tk)}`).filter(s => !s.endsWith('=0'))
        if (conDu.length) {
            soLoi++
            console.log(`✗ Huỷ phiếu thu tách phải đưa mọi tài khoản về 0 (còn ${conDu.join(', ')})`)
        } else console.log('✓ Huỷ phiếu thu tách — đảo đủ COLLECT-<số>-111 / -112, sổ về 0')
    }
    {
        // Phải im: thẻ + ví cùng là 112 ⇒ MỘT tài khoản, ghi thẳng Nợ 112 như cũ, không qua 131
        const c = fakeClient()
        await ghiBan(c as any, phieuBan('HD611', { total: 500_000, subtotal: 500_000, amountReceived: 500_000, payments: [{ type: 'card', amount: 300_000 }, { type: 'MOMO_WALLET', amount: 200_000 }] }))
        kiemTra('Thẻ + ví (cùng 112) — ghi thẳng Nợ 112, không tách', c.rows, { 'N:112': 500_000, 'N:131': 0, 'C:131': 0 })
    }
    {
        // Phải im: phiếu ĐÃ vào sổ cách cũ (doanh thu Nợ 112 cả phiếu) — ghi bù chỉ thêm vế thiếu theo 112, KHÔNG thu tách
        const c = fakeClient()
        c.rows.push({ date: '2026-12-02', description: 'cũ', debitAccount: '112', creditAccount: '511', amount: 1_000_000, reference: 'SALE-HD612', referenceType: 'sale' })
        await ghiBan(c as any, phieuBan('HD612', {
            tax: 100_000, total: 1_100_000, amountReceived: 1_100_000,
            payments: [{ type: 'cash', amount: 300_000 }, { type: 'bank_transfer', amount: 800_000 }],
        }), { skipDupCheck: true })
        kiemTra('Phiếu đã vào sổ cách cũ (Nợ 112) — ghi bù VAT theo 112, không ghi thu tách (khỏi đếm tiền hai lần)', c.rows, {
            'N:112': 1_100_000, 'N:111': 0, 'N:131': 0, 'C:131': 0, 'C:3331': 100_000,
        })
    }
    {
        // Phải im: phiếu cũ đã có doanh thu Nợ 131 + COLLECT-<số> trơn ⇒ không thêm khoá thu tách nào
        const c = fakeClient()
        c.rows.push({ date: '2026-12-02', description: 'cũ', debitAccount: '131', creditAccount: '511', amount: 1_000_000, reference: 'SALE-HD613', referenceType: 'sale' })
        c.rows.push({ date: '2026-12-02', description: 'cũ', debitAccount: '112', creditAccount: '131', amount: 1_000_000, reference: 'COLLECT-HD613', referenceType: 'sale' })
        const kq = await ghiBan(c as any, phieuBan('HD613', { payments: [{ type: 'cash', amount: 400_000 }, { type: 'card', amount: 600_000 }] }))
        soCa++
        if (kq.created.length !== 0 || c.rows.length !== 2) {
            soLoi++
            console.log(`✗ Phiếu đã có COLLECT-<số> trơn phải không ghi thêm (ghi: ${kq.created.map(x => x.ref).join(', ')})`)
        } else console.log('✓ Phiếu đã có bút toán thu kiểu cũ — không thu tách chồng lên')
    }
    {
        // Phải kêu: bán chịu một phần, phần đã thu bằng HAI loại tiền ⇒ 131 còn đúng phần nợ, 111/112 đúng từng phần
        const c = fakeClient()
        await ghiBan(c as any, phieuBan('HD614', {
            amountReceived: 500_000,
            payments: [{ type: 'cash', amount: 200_000 }, { type: 'card', amount: 300_000 }, { type: 'credit', amount: 500_000 }],
        }))
        kiemTra('Bán chịu một phần, thu 200k tiền mặt + 300k thẻ — 131 còn 500k', c.rows, {
            'N:131': 1_000_000, 'C:131': 500_000, 'N:111': 200_000, 'N:112': 300_000,
        })
    }
    {
        // Phải im: đơn SÀN (Nợ 131-<SÀN>) không đổi, dù dòng thanh toán có nhiều loại
        const c = fakeClient()
        await ghiBan(c as any, phieuBan('ONLINE-SPE-T1', { payments: [{ type: 'cash', amount: 400_000 }, { type: 'bank_transfer', amount: 600_000 }] }))
        const tkSan = PLATFORM_AR.shopee.account
        kiemTra(`Đơn sàn nhiều loại thanh toán — vẫn Nợ ${tkSan}, không thu tách`, c.rows, {
            [`N:${tkSan}`]: 1_000_000, 'N:111': 0, 'N:112': 0, 'N:131': 0,
        })
    }

    console.log(`\n${soCa - soLoi}/${soCa} ca đạt`)
    process.exit(soLoi > 0 ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
