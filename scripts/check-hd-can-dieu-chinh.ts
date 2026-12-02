/**
 * Kiểm danh sách HOÁ ĐƠN ĐT › CẦN ĐIỀU CHỈNH — npx tsx scripts/check-hd-can-dieu-chinh.ts
 *
 * 03/12/2026: hoaDonCanDieuChinh (routes/einvoice) trước chỉ nối trả hàng ĐƠN SÀN qua OnlineOrder ⇒ trả ở quầy, phiếu
 * nhập tay / KiotViet và PHIẾU BÁN ĐÃ HUỶ (PUT /transactions/:id/void hứa "hiện ở Cần điều chỉnh") là điểm mù; đơn gốc
 * bị cron dọn thì phiếu trả sàn cũng trượt. Nay gộp UNION ALL nhiều cách nối. Bộ này canh (prisma giả, KHÔNG chạm DB):
 *   · câu SQL có đủ các cách nối + nhánh phiếu huỷ, trạng thái trả ở quầy 'completed' được tính
 *   · một cặp (hoá đơn, phiếu trả) khớp nhiều cách nối chỉ ra MỘT dòng; phiếu huỷ ⇒ một dòng cho cả hoá đơn
 *   · nguyên nhân huỷ đọc đúng từng dấu (huỷ tay / sửa phiếu / sàn hoàn tiền / S-Retail / đơn sàn / khác) + ngày
 *   · đề xuất luôn là ĐIỀU CHỈNH GIẢM (thay thế phát hành lại y nguyên dòng cũ — không giảm doanh thu)
 *   · tổng: trả hàng tách khỏi phiếu huỷ; cắt 300 dòng; đọc hỏng thì NÉM (không ra danh sách rỗng giả)
 *   · dựng dòng điều chỉnh TOÀN BỘ từ hoá đơn gốc cộng lại đúng tổng
 */
import { hoaDonCanDieuChinh, dungDongDieuChinhToanBo } from '../src/routes/einvoice'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe).slice(0, 700)}` : ''}`) }
}

/** Dòng hoá đơn (cột chung của mọi nhánh UNION). */
const hd = (id: string, so: string, them: Record<string, any> = {}) => ({
    id, invoiceNumber: so, invoiceSymbol: '1C26TAA', invoiceDate: new Date('2026-11-01T03:00:00Z'), status: 'SENT',
    totalAmount: 100_000, buyerName: 'Khách thử', transactionId: `t-${id}`, replacedByInvoiceId: null, notes: null,
    issuedAt: new Date('2026-11-01T03:00:00Z'), receiptNumber: `HD-${id}`, txTotal: 100_000, txStatus: 'completed',
    orderStatus: null, platform: null, ...them,
})
const tra = (h: any, ro: Record<string, any>) => ({
    ...h, nguonDong: 'tra', txNotes: null, returnId: ro.returnId, returnCode: ro.returnCode, returnStatus: ro.returnStatus ?? 'completed',
    refundAmount: ro.refundAmount ?? 0, returnDate: ro.returnDate ?? new Date('2026-11-10T03:00:00Z'),
    returnChannelId: ro.returnChannelId ?? null, returnRefundMethod: ro.returnRefundMethod ?? 'cash', returnReason: ro.returnReason ?? 'Khách đổi ý',
    returnItemCount: ro.returnItemCount ?? 1,
})
const huy = (h: any, ghiChu: string | null) => ({
    ...h, txStatus: 'voided', nguonDong: 'huy', txNotes: ghiChu, returnId: null, returnCode: null, returnStatus: null,
    refundAmount: h.txTotal, returnDate: null, returnChannelId: null, returnRefundMethod: null, returnReason: null, returnItemCount: 0,
})
const giaDb = (rows: any[] | Error, sqls: string[] = []) => ({
    $queryRawUnsafe: async (sql: string) => { sqls.push(sql); if (rows instanceof Error) throw rows; return rows },
})

async function main() {
    console.log('— Cần điều chỉnh: câu SQL —')
    {
        const sqls: string[] = []
        await hoaDonCanDieuChinh(giaDb([], sqls))
        const sql = sqls[0] || ''
        ok('A1. MỘT lượt gọi CSDL (gộp UNION ALL, không gọi từng nhánh — pool 1)', sqls.length === 1, sqls.length)
        ok('A2. đủ 4 cách nối phiếu trả + 1 nhánh phiếu huỷ (4 UNION ALL)', (sql.match(/UNION ALL/g) || []).length === 4, (sql.match(/UNION ALL/g) || []).length)
        ok('A3. nối đơn sàn qua OnlineOrder (cả dạng orderSn trần)', sql.includes(`ro."originalInvoice" = o."orderNumber" OR o."orderNumber" LIKE '%-' || ro."originalInvoice"`))
        ok('A4. nối đơn sàn đã bị cron dọn: ONLINE-||originalInvoice', sql.includes(`('ONLINE-' || ro."originalInvoice") = t."receiptNumber"`))
        ok('A5. nối trả ở quầy qua transactionId', sql.includes(`ro."transactionId" = t.id`))
        ok('A6. nối phiếu trả nhập tay theo số phiếu', sql.includes(`ro."originalInvoice" = t."receiptNumber"`))
        ok('A7. nhánh phiếu bán đã huỷ', /t\.status = 'voided'/.test(sql))
        ok(`A8. trả ở quầy ('completed') được tính, 'pending' thì chưa`, /'completed'/.test(sql) && !/'pending'/.test(sql))
        ok('A9. mọi nhánh lọc HĐ còn hiệu lực (chưa thay thế, chưa điều chỉnh)',
            (sql.match(/e\."replacedByInvoiceId" IS NULL/g) || []).length === 5 && (sql.match(/e\."adjustedByInvoiceId" IS NULL/g) || []).length === 5)
        ok('A10. giá trị hàng trả lấy totalRefund trước (quầy: refundAmount = tiền THỰC chi, trừ nợ thì 0đ)',
            sql.includes(`COALESCE(NULLIF(ro."totalRefund", 0), ro."refundAmount")`))
    }

    console.log('— Cần điều chỉnh: gộp trùng + nguồn trả —')
    {
        const h1 = hd('e1', '0000101')
        const hSan = hd('e2', '0000102', { receiptNumber: 'ONLINE-SPE-AA1' })
        const rows = [
            // trả ở quầy khớp HAI cách nối (transactionId + originalInvoice) ⇒ một dòng
            tra(h1, { returnId: 'r1', returnCode: 'RT-1', refundAmount: 40_000, returnDate: new Date('2026-11-12T03:00:00Z') }),
            tra(h1, { returnId: 'r1', returnCode: 'RT-1', refundAmount: 40_000, returnDate: new Date('2026-11-12T03:00:00Z') }),
            // đơn sàn: dòng nối qua ONLINE- (o NULL) và dòng nối qua OnlineOrder (có platform) ⇒ giữ dòng có platform
            tra(hSan, { returnId: 'r2', returnCode: 'RTN-SH-2', returnStatus: 'approved', refundAmount: 100_000, returnChannelId: 'ch1', returnRefundMethod: 'platform_refund' }),
            tra({ ...hSan, platform: 'shopee', orderStatus: 'COMPLETED' }, { returnId: 'r2', returnCode: 'RTN-SH-2', returnStatus: 'approved', refundAmount: 100_000, returnChannelId: 'ch1', returnRefundMethod: 'platform_refund' }),
            // KiotViet + nhập tay trên CÙNG một hoá đơn khác ⇒ hai dòng (hai phiếu trả)
            tra(hd('e3', '0000103'), { returnId: 'r3', returnCode: 'TH000003', returnStatus: 'refunded', refundAmount: 30_000, returnReason: 'Nhập từ KiotViet', returnRefundMethod: null }),
            tra(hd('e3', '0000103'), { returnId: 'r4', returnCode: 'RT-4', returnStatus: 'refunded', refundAmount: 20_000 }),
        ]
        const kq: any = await hoaDonCanDieuChinh(giaDb(rows))
        const theoMa = (ma: string) => kq.items.filter((r: any) => r.returnCode === ma)
        ok('B1. trả ở quầy khớp 2 cách nối ⇒ 1 dòng', theoMa('RT-1').length === 1, theoMa('RT-1').length)
        ok('B2. trả ở quầy ⇒ nguonTra "quay", điều chỉnh giảm một phần 40.000đ/100.000đ',
            theoMa('RT-1')[0]?.nguonTra === 'quay' && theoMa('RT-1')[0]?.suggestion === 'adjust' && theoMa('RT-1')[0]?.traToanBo === false
            && /Trả một phần \(40\.000đ\/100\.000đ\)/.test(theoMa('RT-1')[0]?.suggestionLabel || ''), theoMa('RT-1')[0])
        ok('B3. đơn sàn khớp 2 cách nối ⇒ 1 dòng, GIỮ dòng có platform', theoMa('RTN-SH-2').length === 1 && theoMa('RTN-SH-2')[0]?.platform === 'shopee', theoMa('RTN-SH-2'))
        ok('B4. trả toàn bộ ⇒ VẪN điều chỉnh giảm (toàn bộ), không đề xuất thay thế',
            theoMa('RTN-SH-2')[0]?.suggestion === 'adjust' && theoMa('RTN-SH-2')[0]?.traToanBo === true
            && /ĐIỀU CHỈNH GIẢM toàn bộ/.test(theoMa('RTN-SH-2')[0]?.suggestionLabel || ''), theoMa('RTN-SH-2')[0])
        ok('B5. nguonTra: sàn / KiotViet / nhập tay', theoMa('RTN-SH-2')[0]?.nguonTra === 'san' && theoMa('TH000003')[0]?.nguonTra === 'kiotviet' && theoMa('RT-4')[0]?.nguonTra === 'nhap_tay',
            kq.items.map((r: any) => [r.returnCode, r.nguonTra]))
        ok('B6. hai phiếu trả trên cùng hoá đơn ⇒ hai dòng', kq.items.filter((r: any) => r.id === 'e3').length === 2)
        ok('B7. tổng: 4 dòng, giá trị trả 190.000đ, 1 trả toàn bộ, 0 phiếu huỷ',
            kq.total === 4 && kq.totalRefund === 190_000 && kq.fullReturns === 1 && kq.voidedReceipts === 0 && kq.voidedAmount === 0,
            { total: kq.total, totalRefund: kq.totalRefund, fullReturns: kq.fullReturns, voidedReceipts: kq.voidedReceipts })
        const thua = ['nguonDong', 'txNotes', 'returnChannelId', 'returnRefundMethod', 'returnReason']
        ok('B8. bỏ cột nội bộ khỏi kết quả (ghi chú phiếu, kênh, cách hoàn, lý do)', kq.items.every((r: any) => thua.every(k => !(k in r))),
            Object.keys(kq.items[0] || {}))
    }

    console.log('— Cần điều chỉnh: phiếu bán đã huỷ —')
    {
        const hHuyTay = hd('h1', '0000201', { totalAmount: 250_000, txTotal: 250_000 })
        const hDao = hd('h2', '0000202', { receiptNumber: 'ONLINE-SPE-BB2', platform: null })
        const hSua = hd('h3', '0000203', { issuedAt: new Date('2026-10-01T03:00:00Z') })
        const hSan = hd('h4', '0000204', { receiptNumber: 'ONLINE-TIK-CC4', issuedAt: new Date('2026-09-01T03:00:00Z') })
        const hMii = hd('h5', '0000205', { receiptNumber: 'ONLINE-MII-DD5', issuedAt: new Date('2026-08-01T03:00:00Z') })
        const hKhac = hd('h6', '0000206', { receiptNumber: 'HD000777', issuedAt: new Date('2026-07-01T03:00:00Z') })
        const rows = [
            // phiếu huỷ tay CÓ phiếu trả cũ còn nối ⇒ chỉ một dòng "phiếu huỷ" cho cả hoá đơn
            tra(hHuyTay, { returnId: 'rx', returnCode: 'RT-X', refundAmount: 50_000 }),
            huy(hHuyTay, 'Ghi chú cũ\n[Huỷ 14:30 02/12/2026 — Thu Ngân A: Khách đổi ý — ĐÃ xuất HĐĐT, cần lập HĐ thay thế/huỷ]'),
            huy(hDao, 'Đơn sàn | [Đảo do sàn hoàn tiền] 2026-11-20: Shopee hoàn tiền toàn bộ [Đã cộng kho hàng hoàn]'),
            huy(hSua, '[Cập nhật] → HD000888'),
            huy(hSan, null),
            huy(hMii, 'Đơn — Huỷ tự động: tệp S-Retail báo đơn «Đã hủy»'),
            huy(hKhac, null),
        ]
        const kq: any = await hoaDonCanDieuChinh(giaDb(rows))
        const d = (id: string) => kq.items.find((r: any) => r.id === id)
        ok('C1. phiếu huỷ có phiếu trả cũ ⇒ MỘT dòng cho cả hoá đơn (dòng phiếu huỷ)', kq.items.filter((r: any) => r.id === 'h1').length === 1 && d('h1')?.loai === 'huy_phieu',
            kq.items.filter((r: any) => r.id === 'h1'))
        ok('C2. huỷ tay: người huỷ + lý do + giờ VN 14:30 02/12 = 07:30Z',
            d('h1')?.cachHuy === 'huy_tay' && d('h1')?.huyBoi === 'Thu Ngân A' && d('h1')?.huyLyDo === 'Khách đổi ý'
            && new Date(d('h1')?.returnDate).toISOString() === '2026-12-02T07:30:00.000Z', d('h1'))
        ok('C3. phiếu huỷ ⇒ điều chỉnh giảm TOÀN BỘ theo dòng HĐ gốc, giá trị = tổng HĐ',
            d('h1')?.suggestion === 'adjust' && d('h1')?.traToanBo === true && d('h1')?.dieuChinhToanBo === true
            && d('h1')?.refundAmount === 250_000 && d('h1')?.returnCode === null && /ĐIỀU CHỈNH GIẢM toàn bộ/.test(d('h1')?.suggestionLabel || ''), d('h1'))
        ok('C4. sàn hoàn tiền: nhận ra dấu đảo, ngày 20/11 (giờ VN)',
            d('h2')?.cachHuy === 'san_hoan_tien' && new Date(d('h2')?.returnDate).toISOString() === '2026-11-19T17:00:00.000Z' && /Sàn đã hoàn tiền/.test(d('h2')?.huyNhan || ''), d('h2'))
        ok('C5. sửa phiếu: loai sua_phieu + số phiếu mới trong gợi ý',
            d('h3')?.loai === 'sua_phieu' && d('h3')?.suaThanh === 'HD000888' && /phiếu HD000888/.test(d('h3')?.suggestionLabel || ''), d('h3'))
        ok('C6. đơn sàn không dấu ⇒ "Đơn sàn huỷ / hoàn"; S-Retail ⇒ riêng; phiếu khác ⇒ "Phiếu bán đã huỷ"',
            d('h4')?.cachHuy === 'san_huy' && /Đơn sàn huỷ/.test(d('h4')?.huyNhan || '')
            && d('h5')?.cachHuy === 'san_huy' && /S-Retail/.test(d('h5')?.huyNhan || '')
            && d('h6')?.cachHuy === 'khac' && d('h6')?.huyNhan === 'Phiếu bán đã huỷ', [d('h4')?.huyNhan, d('h5')?.huyNhan, d('h6')?.huyNhan])
        ok('C7. tổng: 6 hoá đơn, 6 phiếu huỷ, tiền phiếu huỷ 750.000đ, giá trị trả hàng 0',
            kq.total === 6 && kq.voidedReceipts === 6 && kq.voidedAmount === 750_000 && kq.totalRefund === 0 && kq.fullReturns === 0,
            { total: kq.total, voidedReceipts: kq.voidedReceipts, voidedAmount: kq.voidedAmount, totalRefund: kq.totalRefund })
        const thuTu = kq.items.map((r: any) => r.id).join(',')
        ok('C8. mới nhất lên đầu; không có ngày huỷ thì xếp theo ngày phát hành HĐ', thuTu === 'h1,h2,h3,h4,h5,h6', thuTu)
    }

    console.log('— Cần điều chỉnh: trần + đọc hỏng —')
    {
        const nhieu = Array.from({ length: 350 }, (_, i) => tra(hd(`n${i}`, String(i)), { returnId: `rn${i}`, returnCode: `RT-N${i}`, refundAmount: 10_000,
            returnDate: new Date(Date.UTC(2026, 10, 1, 0, i)) }))
        const kq: any = await hoaDonCanDieuChinh(giaDb(nhieu))
        ok('D1. cắt 300 dòng, giữ 300 dòng MỚI nhất', kq.total === 300 && kq.items[0]?.returnCode === 'RT-N349' && kq.items[299]?.returnCode === 'RT-N50',
            { total: kq.total, dau: kq.items[0]?.returnCode, cuoi: kq.items[299]?.returnCode })
        let loi: any = null
        try { await hoaDonCanDieuChinh(giaDb(new Error('Can\'t reach database server'))) } catch (e) { loi = e }
        ok('D2. đọc hỏng ⇒ NÉM lỗi (trang báo lỗi, không hiện "không có hoá đơn nào")', !!loi, String(loi))
    }

    console.log('— Điều chỉnh giảm TOÀN BỘ: dựng dòng từ HĐ gốc —')
    {
        const goc = {
            totalAmount: 330_000,
            items: [
                { itemNumber: 2, itemName: 'Bánh quy', unitName: 'Hộp', quantity: 2, unitPrice: 50_000, amount: 100_000, vatRate: 10, vatAmount: 10_000 },
                { itemNumber: 1, itemName: 'Nước suối', unitName: 'Chai', quantity: 10, unitPrice: 20_000, amount: 200_000, vatRate: 10, vatAmount: 20_000 },
            ],
        }
        const kq: any = dungDongDieuChinhToanBo(goc)
        ok('E1. chép đủ dòng, theo thứ tự dòng của HĐ gốc', kq.items?.length === 2 && kq.items[0].itemName === 'Nước suối' && kq.items[1].itemName === 'Bánh quy', kq.items)
        ok('E2. giữ ĐVT / số lượng / đơn giá / thuế suất của HĐ gốc',
            kq.items[0].unitName === 'Chai' && kq.items[0].quantity === 10 && kq.items[0].unitPrice === 20_000 && kq.items[0].vatRate === 10 && kq.items[0].vatAmount === 20_000)
        ok('E3. cộng lại đúng tổng HĐ gốc ⇒ lệch 0', kq.tongCong === 330_000 && kq.tienHoanThucTe === 330_000 && kq.lech === 0 && kq.toanBo === true,
            { tongCong: kq.tongCong, lech: kq.lech })
        const rong: any = dungDongDieuChinhToanBo({ totalAmount: 0, items: [] })
        ok('E4. HĐ gốc không có dòng ⇒ báo lỗi, không dựng dòng rỗng', typeof rong.loi === 'string' && !rong.items, rong)
    }

    console.log(`\n${dat} đạt, ${hong} hỏng`)
    if (hong > 0) process.exitCode = 1
}

main().catch(e => { console.error(e); process.exitCode = 1 })
