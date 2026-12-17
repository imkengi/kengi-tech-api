/**
 * Kiểm GOM LỖI "THIẾU TỒN KHO THUẾ" — npx tsx scripts/check-thieu-ton-thue.ts
 *
 * Cron xuất hoá đơn chỉ giữ 3 lỗi đầu, nên chủ shop thấy "59 lỗi" mà không biết
 * phải nhập chứng từ cho mã nào. Bộ gộp biến 59 dòng thành vài mã cần xử.
 *
 * Chuỗi mẫu lấy NGUYÊN VĂN từ log prod KENGISTORE 16/08/2026.
 *
 * Rủi ro của cách này là đọc thông báo dạng chữ: đổi câu chữ ở chỗ sinh lỗi là
 * bộ gộp mù mà không ai biết. Nên có ca canh riêng cho `soKhongDoc` — nó phải
 * ĐẾM được phần không đọc nổi thay vì im lặng bỏ qua.
 *
 * Từ 17/12/2026 nguồn chính là danh sách CÓ CẤU TRÚC (ca 12); tách chữ chỉ còn là
 * đường dự phòng — và phải đọc được mã có dấu cách (ca 11, «AB12 Pro» từng còn «Pro»).
 */

import { gomThieuTonThue, moTaThieuTonThue } from '../src/lib/gomThieuTonThue'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe)}` : ''}`) }
}

const HD = '→ nhập phiếu nhập/chứng từ đầu vào đủ số lượng rồi xuất lại'
const L = (trong: string) => `Thiếu TỒN KHO THUẾ (${trong}) ${HD}`

function main() {
    console.log('\n▶ Gộp lỗi "thiếu tồn kho thuế" theo mã hàng\n')

    // 1 — ca thật: một mã, một phiếu
    const a = gomThieuTonThue([L('SHB212KT thiếu 1')])
    ok('1. tách được mã và số lượng',
        a.theoSku.length === 1 && a.theoSku[0].sku === 'SHB212KT' && a.theoSku[0].thieu === 1, a.theoSku)

    // 2 — nhiều mã trong CÙNG một phiếu
    const b = gomThieuTonThue([L('SP000199 thiếu 1, SHD7346 thiếu 2')])
    ok('2. tách nhiều mã trong một lỗi', b.theoSku.length === 2, b.theoSku)
    ok('2b. giữ đúng số lượng từng mã',
        b.theoSku.find(x => x.sku === 'SHD7346')?.thieu === 2, b.theoSku)

    /* 3 — CỘNG DỒN QUA NHIỀU PHIẾU. Đây là lý do tồn tại của bộ gộp: cùng một
     * mã chặn hàng chục phiếu, gộp lại mới thấy nên mua chứng từ bao nhiêu. */
    const c = gomThieuTonThue([L('SP000199 thiếu 1'), L('SP000199 thiếu 3'), L('SP000199 thiếu 1')])
    ok('3. cộng dồn số lượng cùng mã', c.theoSku[0].thieu === 5, c.theoSku)
    ok('3b. đếm đúng số phiếu bị chặn', c.theoSku[0].soPhieu === 3, c.theoSku)

    // 4 — xếp mã chặn nhiều phiếu nhất lên đầu
    const d = gomThieuTonThue([L('A1 thiếu 9'), L('B2 thiếu 1'), L('B2 thiếu 1'), L('B2 thiếu 1')])
    ok('4. mã chặn nhiều phiếu nhất lên đầu', d.theoSku[0].sku === 'B2', d.theoSku.map(x => x.sku))

    /* 5 — CHIỀU IM QUAN TRỌNG: lỗi KHÁC không được gộp vào nhóm thiếu tồn.
     * Gộp bừa là báo chủ shop đi mua chứng từ cho một lỗi hoàn toàn khác. */
    const e = gomThieuTonThue([L('A1 thiếu 1'), 'Mã số thuế không hợp lệ', 'Timeout khi gọi VNPT'])
    ok('5. lỗi khác đếm riêng, không gộp', e.theoSku.length === 1 && e.loiKhac === 2, e)

    /* 6 — CANH MẪU CHỮ ĐỔI: đúng loại lỗi nhưng không tách nổi mã thì phải ĐẾM,
     * không được im lặng bỏ qua — nếu không, đổi câu chữ là bộ gộp mù mà báo
     * cáo vẫn trông sạch sẽ. */
    const f = gomThieuTonThue(['Thiếu TỒN KHO THUẾ cho vài mặt hàng'])
    ok('6. thiếu tồn mà không có ngoặc → đếm vào soKhongDoc',
        f.soKhongDoc === 1 && f.theoSku.length === 0 && f.loiKhac === 0, f)
    const g = gomThieuTonThue(['Thiếu TỒN KHO THUẾ (không rõ)'])
    ok('6b. ngoặc không có cặp mã/số → cũng đếm vào soKhongDoc', g.soKhongDoc === 1, g)

    /* 6c — ĐỊNH DẠNG THỨ HAI. Cùng thông tin nhưng câu chữ khác: `warnings` của
     * GET /einvoice/queue/receipt/:txId dùng dấu hai chấm thay vì ngoặc.
     * Phát hiện được đúng nhờ soKhongDoc vọt lên khi quét dữ liệu thật 16/08. */
    const dr = gomThieuTonThue([
        'THIẾU TỒN KHO THUẾ: SHB212KT thiếu 1 — nhập chứng từ đầu vào trước, nếu không sẽ KHÔNG xuất được HĐ',
    ])
    ok('6c. đọc được dạng dấu hai chấm của drawer',
        dr.theoSku.length === 1 && dr.theoSku[0].sku === 'SHB212KT' && dr.soKhongDoc === 0, dr)

    /* 6d — CHIỀU IM: câu HƯỚNG DẪN ở đuôi cũng có chữ "thiếu"? không, nhưng nó
     * có chữ và số — không được nuốt nhầm thành mã hàng. */
    const dd = gomThieuTonThue(['THIẾU TỒN KHO THUẾ: A1 thiếu 2 — nhập phiếu nhập 5 ngày trước rồi xuất lại'])
    ok('6d. không nuốt câu hướng dẫn ở đuôi thành mã',
        dd.theoSku.length === 1 && dd.theoSku[0].sku === 'A1', dd.theoSku)

    // 7 — dữ liệu méo không được làm nổ
    ok('7. mảng rỗng → không nổ', gomThieuTonThue([]).theoSku.length === 0)
    ok('7b. null/undefined trong mảng → không nổ',
        gomThieuTonThue([null as any, undefined as any]).loiKhac === 2)

    // 8 — không phụ thuộc dấu tiếng Việt / chữ hoa thường
    const h = gomThieuTonThue(['thieu ton kho thue (SP1 thieu 2)'])
    ok('8. khớp cả khi viết không dấu', h.theoSku.length === 1 && h.theoSku[0].thieu === 2, h)

    // 9 — câu tóm tắt phải nói đủ ba nhóm
    const mo = moTaThieuTonThue(gomThieuTonThue([L('A1 thiếu 2'), 'lỗi lạ', 'Thiếu TỒN KHO THUẾ abc']))
    ok('9. tóm tắt nêu mã thiếu', /A1/.test(mo), mo)
    ok('9b. tóm tắt nêu cả lỗi khác và phần không đọc được',
        /lỗi khác/.test(mo) && /không đọc được/.test(mo), mo)
    ok('9c. không lỗi nào → tóm tắt rỗng, đừng làm ồn', moTaThieuTonThue(gomThieuTonThue([])) === '')

    /* 10 — ĐẾM "…và N mã nữa" phải đúng. Bản đầu suy ngược từ chuỗi đã ghép
     * (`split('), ')`) nên phụ thuộc dấu ngoặc trong câu chữ; đổi cách hiển thị
     * là sai âm thầm. Dựng 12 mã, cắt còn 5 → phải báo đúng 7 mã nữa. */
    const nhieu = gomThieuTonThue(Array.from({ length: 12 }, (_, i) => L(`MA${i} thiếu ${i + 1}`)))
    ok('10. gộp đúng 12 mã', nhieu.theoSku.length === 12, nhieu.theoSku.length)
    const cat = moTaThieuTonThue(nhieu, 5)
    ok('10b. đếm đúng phần còn lại khi cắt bớt', /…và 7 mã nữa/.test(cat), cat.slice(-40))
    ok('10c. không cắt thì KHÔNG có đuôi "và N mã nữa"',
        !/mã nữa/.test(moTaThieuTonThue(nhieu, 20)), moTaThieuTonThue(nhieu, 20).slice(-40))

    /* 11 — MÃ CÓ DẤU CÁCH (17/12/2026). Bản cũ bắt mã bằng `([^\s,]+)` ⇒ «AB12 Pro» chỉ còn «Pro», và mọi mã
     * cùng chữ cuối dồn thành MỘT dòng trong tin tổng kết đêm. Mã bịa (repo công khai). */
    const sp1 = gomThieuTonThue([L('TEST-AB12 Pro thiếu 2, TEST-CD34 Pro thiếu 1')])
    ok('11. mã có dấu cách trong CÙNG một lỗi: hai mã riêng, giữ nguyên tên',
        JSON.stringify(sp1.theoSku.map(x => [x.sku, x.thieu, x.soPhieu])) === JSON.stringify([['TEST-AB12 Pro', 2, 1], ['TEST-CD34 Pro', 1, 1]]), sp1.theoSku)
    const sp2 = gomThieuTonThue([L('TEST-AB12 Pro thiếu 2'), L('TEST-CD34 Pro thiếu 1')])
    ok('11b. hai phiếu, hai mã cùng chữ cuối «Pro»: KHÔNG dồn thành một dòng «Pro» (thiếu 3, chặn 2)',
        sp2.theoSku.length === 2 && !sp2.theoSku.some(x => x.sku === 'Pro'), sp2.theoSku)
    // Đúng mẫu câu issueInvoiceForTransaction sinh: 3 mã đầu + "+N mã khác", đuôi hướng dẫn sau "—"
    const cau = (ds: [string, number][]) => `Thiếu TỒN KHO THUẾ (${ds.slice(0, 3).map(([s, n]) => `${s} thiếu ${n}`).join(', ')}`
        + `${ds.length > 3 ? ` +${ds.length - 3} mã khác` : ''}) — nhập phiếu nhập/chứng từ đầu vào đủ số lượng rồi xuất lại`
    const sp3 = gomThieuTonThue([cau([['TEST-AB12 Pro', 1], ['TEST-CD34 Pro Max', 2], ['TEST-EF56', 3], ['TEST-GH78', 4], ['TEST-IJ90', 5]])])
    ok('11c. mẫu câu thật của đường xuất (5 mã, nêu 3 + "+2 mã khác"): tách đủ 3 mã có dấu cách',
        JSON.stringify(sp3.theoSku.map(x => x.sku).sort()) === JSON.stringify(['TEST-AB12 Pro', 'TEST-CD34 Pro Max', 'TEST-EF56']) && sp3.soKhongDoc === 0, sp3)
    ok('11d. "+2 mã khác" KHÔNG im lặng bỏ: soMaKhongTen = 2, tóm tắt có nhắc',
        sp3.soMaKhongTen === 2 && /thêm 2 lượt mã thiếu mà câu lỗi không nêu tên/.test(moTaThieuTonThue(sp3)), { soMaKhongTen: sp3.soMaKhongTen, mo: moTaThieuTonThue(sp3) })
    const sp4 = gomThieuTonThue([L('TEST-AB12 (Pro) thiếu 1, TEST-X thiếu 2')])
    ok('11e. mã có dấu ngoặc không bị cắt giữa chừng',
        JSON.stringify(sp4.theoSku.map(x => x.sku).sort()) === JSON.stringify(['TEST-AB12 (Pro)', 'TEST-X']), sp4.theoSku)
    const sp5 = gomThieuTonThue(['THIẾU TỒN KHO THUẾ: TEST-AB12 Pro thiếu 1 — nhập chứng từ đầu vào trước, nếu không sẽ KHÔNG xuất được HĐ'])
    ok('11f. dạng dấu hai chấm (drawer) với mã có dấu cách', sp5.theoSku.length === 1 && sp5.theoSku[0].sku === 'TEST-AB12 Pro', sp5.theoSku)

    /* 12 — NGUỒN CHÍNH: danh sách CÓ CẤU TRÚC của chốt tồn ({ thieu: [{ sku, thieu }] } mỗi phiếu). Không đoán gì
     * từ câu chữ ⇒ mã có dấu cách, dấu phẩy, ngoặc… đều nguyên vẹn. */
    const ct = gomThieuTonThue([
        { thieu: [{ sku: 'TEST-AB12 Pro', thieu: 2 }, { sku: 'TEST-CD34 Pro', thieu: 1 }] },
        { thieu: [{ sku: ' test-ab12 pro ', thieu: 1 }] },
    ])
    ok('12. có cấu trúc: cộng dồn theo mã, khác hoa/thường + dấu cách hai đầu là CÙNG mã (như LOWER(TRIM()) của chốt tồn)',
        JSON.stringify(ct.theoSku.map(x => [x.sku, x.thieu, x.soPhieu])) === JSON.stringify([['TEST-AB12 Pro', 3, 2], ['TEST-CD34 Pro', 1, 1]]), ct.theoSku)
    const ct2 = gomThieuTonThue([{ thieu: [{ sku: 'TEST-A', thieu: 1 }, { sku: 'test-a', thieu: 2 }] }])
    ok('12b. cùng mã lặp trong MỘT phiếu: cộng thiếu, nhưng chỉ tính một phiếu', ct2.theoSku[0]?.thieu === 3 && ct2.theoSku[0]?.soPhieu === 1, ct2.theoSku)
    const ct3 = gomThieuTonThue([{ thieu: [{ sku: 'TEST-AB12 Pro', thieu: 1 }] }, 'Timeout khi gọi VNPT', L('TEST-AB12 Pro thiếu 2')])
    ok('12c. trộn có cấu trúc + dự phòng chữ: cùng mã gộp một dòng, lỗi khác vẫn đếm riêng',
        ct3.theoSku.length === 1 && ct3.theoSku[0].thieu === 3 && ct3.theoSku[0].soPhieu === 2 && ct3.loiKhac === 1 && ct3.soKhongDoc === 0, ct3)
    const ct4 = gomThieuTonThue([{ thieu: [] }, { thieu: [{ sku: '   ', thieu: 1 }] }])
    ok('12d. có cấu trúc mà danh sách rỗng / mã trống ⇒ soKhongDoc (không phải "lỗi khác", không im lặng)',
        ct4.soKhongDoc === 2 && ct4.loiKhac === 0 && ct4.theoSku.length === 0, ct4)
    const mo2 = moTaThieuTonThue(ct)
    ok('12e. tóm tắt hiện nguyên mã có dấu cách', mo2.includes('TEST-AB12 Pro (thiếu 3, chặn 2 phiếu)') && mo2.includes('TEST-CD34 Pro (thiếu 1, chặn 1 phiếu)'), mo2)

    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exit(1)
}

main()
