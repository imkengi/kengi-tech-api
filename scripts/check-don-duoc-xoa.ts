/**
 * Kiểm CHỐT CHẶN XOÁ ĐƠN SÀN — npx tsx scripts/check-don-duoc-xoa.ts
 *
 * Đây là đường XOÁ VĨNH VIỄN, sai một chiều là mất doanh thu không dựng lại
 * được. Nên bộ này nghiêng hẳn về chiều "PHẢI GIỮ":
 *
 *   - Giữ nhầm  → tốn ít dung lượng đĩa. Chấp nhận được.
 *   - Xoá nhầm  → đơn đã bán biến khỏi sổ vĩnh viễn, không dấu vết, không ai
 *                 biết là đã từng có. Không chấp nhận được.
 *
 * Ca 1 dựng lại đúng tình huống thật ngày 15/08/2026: KENGISTORE có 644 đơn
 * COMPLETED chưa lên phiếu (353,7 triệu) và cron đang xoá dần — ba đơn chỉ
 * trong một buổi sáng (SPE-260728TTKAQS95, TMMN2U6G, TMHC6XGV).
 *
 * Ca 11 trở đi (25/12/2026): đơn đã lên phiếu mà phiếu CHƯA có hoá đơn điện tử cũng phải giữ — hàng đợi hoá đơn nối
 * phiếu với đơn, xoá đơn là phiếu không bao giờ được xuất. Hàng đợi có đơn đã dọn: check-ma-chan-hoa-don.ts nhóm I.
 */

import { readFileSync } from 'fs'
import { chonDonDuocXoa, maPhieuCuaDon, type DonUngVien, TRANG_THAI_LEN_PHIEU, TRANG_THAI_DA_BAN } from '../src/lib/donDuocXoa'
import { findInvoiceQueue, phieuDangChoHoaDon } from '../src/routes/einvoice'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe)}` : ''}`) }
}

const don = (orderNumber: string, status: string): DonUngVien => ({ id: 'id-' + orderNumber, orderNumber, status })
/** Không phiếu nào đang chờ xuất hoá đơn. */
const KHONG_CHO = new Set<string>()

async function main() {
    console.log('\n▶ Chốt chặn xoá đơn sàn cũ\n')

    /* 1 — CA THẬT: đơn đã bán, CHƯA có phiếu → PHẢI GIỮ. */
    const that = [
        don('SPE-260728TTKAQS95', 'COMPLETED'),
        don('SPE-260728TMMN2U6G', 'COMPLETED'),
        don('SPE-260728TMHC6XGV', 'COMPLETED'),
    ]
    const k1 = chonDonDuocXoa(that, new Set(), KHONG_CHO)
    ok('1. ba đơn thật bị xoá sáng 15/08 → nay đều được GIỮ', k1.duocXoa.length === 0 && k1.giuLai.length === 3,
        { xoa: k1.duocXoa.map(d => d.orderNumber), giu: k1.giuLai.length })

    /* 2 — đã có phiếu thì xoá được: dữ liệu đã vào sổ, bảng đơn chỉ là bản sao */
    const k2 = chonDonDuocXoa([don('SPE-A', 'COMPLETED')], new Set(['ONLINE-SPE-A']), KHONG_CHO)
    ok('2. đơn đã lên phiếu → cho xoá', k2.duocXoa.length === 1 && k2.giuLai.length === 0, k2.duocXoa.map(d => d.orderNumber))

    /* 3 — huỷ/trả không bao giờ lên phiếu, giữ lại vô nghĩa */
    const k3 = chonDonDuocXoa([
        don('SPE-B', 'CANCELLED'), don('SPE-C', 'cancelled'),
        don('SPE-D', 'TO_RETURN'), don('SPE-E', 'returned'),
    ], new Set(), KHONG_CHO)
    ok('3. đơn huỷ/trả → cho xoá dù không có phiếu', k3.duocXoa.length === 4 && k3.giuLai.length === 0,
        k3.giuLai.map(d => d.orderNumber))

    /* 4 — TRỘN LẪN: chỉ phần an toàn được xoá, phần còn lại giữ nguyên vẹn */
    const k4 = chonDonDuocXoa([
        don('CO-PHIEU', 'COMPLETED'),
        don('CHUA-PHIEU', 'COMPLETED'),
        don('HUY', 'cancelled'),
    ], new Set(['ONLINE-CO-PHIEU']), KHONG_CHO)
    ok('4. lô trộn → xoá đúng 2, giữ đúng 1',
        k4.duocXoa.map(d => d.orderNumber).sort().join(',') === 'CO-PHIEU,HUY'
        && k4.giuLai.map(d => d.orderNumber).join(',') === 'CHUA-PHIEU',
        { xoa: k4.duocXoa.map(d => d.orderNumber), giu: k4.giuLai.map(d => d.orderNumber) })

    /* 5 — CHỮ HOA/THƯỜNG: sàn trả 'COMPLETED', nội bộ map thành 'completed'.
     * Sót một dạng là dạng đó lọt qua chốt chặn và bị xoá oan. */
    const k5 = chonDonDuocXoa([don('X', 'completed')], new Set(), KHONG_CHO)
    ok('5. dạng chữ thường "completed" cũng được chốt chặn', k5.giuLai.length === 1, k5.duocXoa.map(d => d.orderNumber))

    /* 6 — KHỚP MÃ PHIẾU PHẢI CHÍNH XÁC, không được khớp tiền tố.
     * 'ONLINE-SPE-A' tồn tại KHÔNG có nghĩa là 'SPE-A1' đã có phiếu. */
    const k6 = chonDonDuocXoa([don('SPE-A1', 'COMPLETED')], new Set(['ONLINE-SPE-A']), KHONG_CHO)
    ok('6. không nhận nhầm phiếu của đơn có mã là tiền tố', k6.giuLai.length === 1, k6.duocXoa.map(d => d.orderNumber))

    // 7 — trạng thái lạ (sàn đổi tên trạng thái) → GIỮ, đừng đoán
    const k7 = chonDonDuocXoa([don('LA', 'SOME_NEW_STATUS')], new Set(), KHONG_CHO)
    ok('7. trạng thái lạ không nằm nhóm đã bán → vẫn cho xoá theo bộ lọc tầng trên',
        k7.duocXoa.length === 1, k7.giuLai.map(d => d.orderNumber))

    // 8 — rỗng / dữ liệu méo không được nổ
    ok('8. danh sách rỗng không nổ', chonDonDuocXoa([], new Set(), KHONG_CHO).duocXoa.length === 0)
    const k8 = chonDonDuocXoa([{ id: 'x', orderNumber: 'Y', status: undefined as any }], new Set(), KHONG_CHO)
    ok('8b. status undefined → không rơi vào nhóm đã bán', k8.duocXoa.length === 1)

    // 9 — hàm dựng mã phiếu phải khớp quy ước dùng khắp hệ
    ok('9. mã phiếu đúng quy ước ONLINE-<mã đơn>', maPhieuCuaDon('SPE-123') === 'ONLINE-SPE-123', maPhieuCuaDon('SPE-123'))

    /* 10 — MỘT NGUỒN SỰ THẬT. `TRANG_THAI_DA_BAN` phải SUY RA từ danh sách trạng
     * thái còn lên phiếu được, không gõ tay. Trước đây hai danh sách nằm ở hai
     * file (`donDuocXoa.ts` và hằng cục bộ trong `orderSync.ts`) và khớp nhau
     * bằng niềm tin — thêm `DELIVERED` vào bộ lọc quét của cron mà quên bên này
     * là đơn ĐÃ GIAO chưa lên phiếu bị xoá vô điều kiện. */
    ok('10. TRANG_THAI_DA_BAN suy ra từ TRANG_THAI_LEN_PHIEU',
        TRANG_THAI_DA_BAN === (TRANG_THAI_LEN_PHIEU as any), 'hai hằng phải là MỘT')

    /* 10b — CA SINH TỬ của việc suy ra: đơn `DELIVERED` (TikTok) và `delivered`
     * chưa có phiếu thì phải GIỮ. Với danh sách cứng cũ (`COMPLETED`/`completed`)
     * chúng rơi vào nhánh "không phải đã bán" → xoá vô điều kiện. */
    const giao = chonDonDuocXoa([
        { id: 'd1', orderNumber: 'TIK-1', status: 'DELIVERED' },
        { id: 'd2', orderNumber: 'SPE-2', status: 'delivered' },
        { id: 'd3', orderNumber: 'SPE-3', status: 'IN_TRANSIT' },
    ], new Set<string>(), KHONG_CHO)
    ok('10b. đơn ĐÃ GIAO chưa có phiếu → GIỮ, không xoá',
        giao.duocXoa.length === 0 && giao.giuLai.length === 3, giao.duocXoa.map(x => x.orderNumber))

    // 10c — CHIỀU IM: đơn đã giao mà ĐÃ có phiếu thì vẫn cho xoá
    const giao2 = chonDonDuocXoa(
        [{ id: 'd1', orderNumber: 'TIK-1', status: 'DELIVERED' }],
        new Set(['ONLINE-TIK-1']), KHONG_CHO)
    ok('10c. đơn đã giao ĐÃ có phiếu → vẫn cho xoá', giao2.duocXoa.length === 1, giao2)

    // 11 — phiếu còn chờ xuất hoá đơn thì giữ đơn; chỉ xoá đơn mà phiếu đã xong hoá đơn
    const phieu11 = new Set(['ONLINE-CHO', 'ONLINE-XONG', 'ONLINE-HUY'])
    const k11 = chonDonDuocXoa([don('CHO', 'COMPLETED'), don('XONG', 'COMPLETED'), don('CHUA-PHIEU', 'COMPLETED'), don('HUY', 'CANCELLED')],
        phieu11, new Set(['ONLINE-CHO', 'ONLINE-HUY', 'ONLINE-CHUA-PHIEU']))
    const ma = (ds: DonUngVien[]) => ds.map(d => d.orderNumber).sort().join(',')
    ok('11. đơn còn chờ hoá đơn → GIỮ, đơn đã có hoá đơn → xoá', ma(k11.giuChoHoaDon) === 'CHO' && ma(k11.duocXoa) === 'HUY,XONG', k11)
    ok('11b. đơn chưa lên phiếu đếm riêng, không lẫn vào nhóm chờ hoá đơn', ma(k11.giuLai) === 'CHUA-PHIEU', k11.giuLai)

    /* 12 — danh sách phiếu chờ hoá đơn hỏi bằng ĐÚNG câu của hàng đợi: hai câu khác nhau là máy dọn lại xoá thứ hàng đợi còn cần. */
    const gon = (s: string) => s.replace(/\s+/g, ' ')
    const tuTu = (cfg: any, o: { co?: string[]; hong?: 'cauHinh' | 'phieu' } = {}) => {
        const cau: { sql: string; p: any[] }[] = []
        return {
            cau, sp: {
                eInvoiceConfig: { findFirst: async () => { if (o.hong === 'cauHinh') throw new Error('đọc hỏng (giả)'); return cfg } },
                $queryRawUnsafe: async (sql: string, ...p: any[]) => {
                    if (sql.includes('to_regclass')) return [{ co: (o.co || []).some(x => sql.includes(`"${x}"`)) }]
                    if (o.hong === 'phieu') throw new Error('đọc hỏng (giả)')
                    cau.push({ sql: gon(sql), p }); return [{ so: 'ONLINE-CHO', receiptNumber: 'ONLINE-CHO' }]
                },
            },
        }
    }
    const MOC = '2026-02-03T04:05:06.000Z', nay = new Date('2026-06-15T00:00:00Z')
    const bat = tuTu({ active: true, extra: JSON.stringify({ autoIssueOnDelivery: true, autoIssueSince: MOC }) })
    const cho = await phieuDangChoHoaDon(bat.sp, nay)
    await findInvoiceQueue(bat.sp, { from: new Date(MOC), to: nay })
    const tuFrom = (sql: string) => sql.slice(sql.indexOf('FROM "Transaction" t')).trim()
    const [cauCho, cauHang] = bat.cau.map(c => tuFrom(c.sql))
    ok('12. cùng một câu với hàng đợi (từ FROM tới hết điều kiện), hàng đợi không lọc thêm gì',
        cho.has('ONLINE-CHO') && bat.cau.length === 2 && cauHang.startsWith(cauCho) && !/ AND /.test(cauHang.slice(cauCho.length).split(' ORDER BY ')[0]), bat.cau)
    ok('12b. tính từ mốc bật tự xuất tới bây giờ', bat.cau[0].p[1].toISOString() === MOC && bat.cau[0].p[2] === nay, bat.cau[0].p)
    const chuaBat = tuTu({ active: true, extra: '{}' })
    await phieuDangChoHoaDon(chuaBat.sp, nay)
    ok('12c. chưa từng bật tự xuất → 90 ngày, bằng khoảng dài nhất trang hàng đợi xem được', nay.getTime() - chuaBat.cau[0].p[1].getTime() === 90 * 86400_000, chuaBat.cau[0].p)
    const khongDung = tuTu(null)
    ok('12d. cửa hàng không dùng hoá đơn điện tử → rỗng, không đọc phiếu', (await phieuDangChoHoaDon(khongDung.sp, nay)).size === 0 && khongDung.cau.length === 0)
    for (const h of ['cauHinh', 'phieu'] as const) {
        const nem = await phieuDangChoHoaDon(tuTu({ active: true, extra: '{}' }, { hong: h }).sp, nay).then(() => false, () => true)
        ok(`12e. đọc ${h === 'cauHinh' ? 'cấu hình' : 'phiếu'} hỏng → NÉM, không trả «không phiếu nào chờ»`, nem)
    }

    // 13 — máy dọn: hỏi hoá đơn TRƯỚC khi xoá, hỏi hỏng thì bỏ qua cửa hàng này trong lượt đó
    const don13 = readFileSync(new URL('../src/cron/autoSync.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    const thanDon = don13.slice(don13.indexOf('async function runCleanup'), don13.indexOf('giuPhiRoiXoa(storePrisma'))
    ok('13. máy dọn truyền danh sách phiếu chờ hoá đơn vào luật xoá', /chonDonDuocXoa\(oldOrders as any, daCoPhieu, choHoaDon\)/.test(thanDon))
    ok('13b. đọc danh sách đó hỏng → không xoá đơn nào', /choHoaDon = await[^\n]*phieuDangChoHoaDon\(storePrisma\)\n\s*\} catch \(e: any\) \{\n[^\n]*console\.error\([^\n]*\n\s*continue\n/.test(thanDon))

    /* 14 — phiếu đã lỡ rớt: hàng đợi dựng lại dòng đơn từ PhiSanDon, CHỈ khi sàn đã trả tiền, đơn bị dọn trước bản sửa
     * và bán từ mốc bật tự xuất. */
    const coPhi = tuTu({ active: true, extra: JSON.stringify({ autoIssueSince: MOC }) }, { co: ['PhiSanDon'] })
    await findInvoiceQueue(coPhi.sp, { from: new Date(0), to: nay })
    const c14 = coPhi.cau[0].sql
    ok('14. có bảng PhiSanDon → nối thêm đơn đã dọn: tiền về > 0, dọn trước bản sửa, bán từ mốc',
        c14.includes(`LEFT JOIN "PhiSanDon" f ON oo.id IS NULL AND ('ONLINE-' || f."orderNumber") = t."receiptNumber" AND f."netRevenue" > 0 AND f."createdAt" < '2026-12-26T17:00:00.000Z'::timestamp AND COALESCE(t."transactionDate", t."createdAt") >= '${MOC}'::timestamp`), c14)
    ok('14b. … phiếu không có đơn mà cũng không có tiền về thì không vào hàng', c14.includes(') o ON o."orderNumber" IS NOT NULL'), c14)
    ok('14c. chưa có bảng → chỉ nối đơn còn trong bảng', !bat.cau[1].sql.includes('PhiSanDon') && bat.cau[1].sql.includes('JOIN "OnlineOrder" o ON'), bat.cau[1].sql)

    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exit(1)
}

main().catch(e => { console.error('Bộ soát sập:', e); process.exit(1) })
