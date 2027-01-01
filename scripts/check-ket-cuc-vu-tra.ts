/**
 * Kiểm KẾT CỤC VỤ TRẢ HÀNG / HOÀN TIỀN — npx tsx scripts/check-ket-cuc-vu-tra.ts
 *
 * Chủ shop 22/10/2026: "chưa phân loại được các đơn bị sàn từ chối trả hàng hoàn tiền", rồi
 * "khó hiểu quá, sửa lại là khiếu nại thắng hay thua đi". Bộ lọc và thẻ thống kê ở tab Trả hàng
 * đọc chung lib/ketCucVuTra. Xếp nhầm nhóm là chủ shop đọc ngược túi tiền (khách tự huỷ thành
 * "khiếu nại thắng", khiếu nại thua thành "chấp nhận hoàn"…), nên mỗi chuỗi trạng thái ĐO ĐƯỢC
 * trên KENGISTORE 22/10 có một ca, kèm các ca biên (tên TikTok mới, phiếu nhập tay, ghi chú
 * rỗng, CRLF) và soát route đã nối đúng hàm.
 * 02/01/2027: thêm từng LƯỢT khiếu nại của TikTok (từ chối / bị kiện ngay trên Seller Center), lượt đồng bộ chỉ báo và chuyển
 * kho khi kết cục vừa đổi, và trạm quay nhận hàng hư của vụ TikTok đã xử xong.
 */
import fs from 'fs'
import path from 'path'
import { ketCucVuTra, demTheoKetCuc, trangTheoKetCuc, laKetCucVuTra, KET_CUC_VU_TRA } from '../src/lib/ketCucVuTra'
import { dongTranhChap } from '../src/lib/bangChungTikTok'
import { ketCucVuaDoi, ketQuaKhieuNai, moTaKhieuNai, phanLoaiVuTra, vongKhieuNai } from '../src/lib/viecVuTra'
import { syncChannelReturns } from '../src/services/returnSync'
import { ShopeeService } from '../src/services/platforms/shopee'
import { TikTokService } from '../src/services/platforms/tiktok'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe)}` : ''}`) }
}

/* Ghi chú đúng hình dạng returnSync / route khiếu nại ghi: dòng tạo "[Sàn] Status: X" + Return SN /
 * Tracking / Need return, mỗi lần đổi "[Sàn] X (giờ)", khiếu nại "[Khiếu nại] giờ — …". */
const GIO = '09:30:25 16/9/2026'
const tao = (san: 'Shopee' | 'TikTok', ma: string) => `[${san}] Status: ${ma}\nReturn SN: 123\nTracking: N/A\nNeed return: Có`
const doi = (san: 'Shopee' | 'TikTok', ma: string) => `[${san}] ${ma} (${GIO})`
const KN = '[Khiếu nại] 14:23 11/9/2026 — Hàng trả về bị hư hại — 2 ảnh — chờ Shopee phân xử'
const TC_TT = '[Từ chối TikTok] 19:35 06/10/2026 — Từ chối hoàn tiền — Thiếu bằng chứng — 1 ảnh'
const tc = (ma: string) => dongTranhChap(ma, new Date('2026-10-06T12:35:00Z'))
const sh = (status: string, ...dong: string[]) => ({ code: 'RTN-SH-2601010000THU01', status, notes: dong.join('\n') })
const tt = (status: string, ...dong: string[]) => ({ code: 'RTN-TT-4000000000000000001', status, notes: dong.join('\n') })

function la(ten: string, p: { code: string; status: string; notes?: string | null }, ketCuc: string, chua?: string) {
    const kq = ketCucVuTra(p)
    ok(ten, kq.ketCuc === ketCuc && (!chua || kq.chiTiet.includes(chua)), kq)
}

console.log('\n▶ Kết cục vụ trả hàng / hoàn tiền — khiếu nại thắng / thua\n')

/* 1 — Shopee: đúng các chuỗi đo được 22/10/2026 (số vụ ghi trong ngoặc) */
la('1a. CANCELLED ngay từ lần đầu thấy (40) → khách huỷ', sh('rejected', tao('Shopee', 'CANCELLED')), 'khach_huy')
la('1b. PROCESSING → CANCELLED (14) → khách huỷ', sh('rejected', tao('Shopee', 'PROCESSING'), doi('Shopee', 'CANCELLED')), 'khach_huy')
la('1c. REQUESTED → CANCELLED (10) → khách huỷ', sh('rejected', tao('Shopee', 'REQUESTED'), doi('Shopee', 'CANCELLED')), 'khach_huy')
la('1d. JUDGING → CANCELLED: Shopee xét yêu cầu của khách rồi huỷ, shop chưa khiếu nại → khách huỷ, không gọi là thắng',
    sh('rejected', tao('Shopee', 'JUDGING'), doi('Shopee', 'CANCELLED')), 'khach_huy', 'đang xét')
la('1e. PROCESSING → [Khiếu nại] → CLOSED (28) → KHIẾU NẠI THẮNG, Shopee đóng yêu cầu',
    sh('rejected', tao('Shopee', 'PROCESSING'), KN, doi('Shopee', 'CLOSED')), 'khieu_nai_thang', 'đóng yêu cầu')
la('1f. JUDGING → [Khiếu nại] → CLOSED (3) → khiếu nại thắng', sh('rejected', tao('Shopee', 'JUDGING'), KN, doi('Shopee', 'CLOSED')), 'khieu_nai_thang')
la('1g. PROCESSING → [Khiếu nại] → SELLER_DISPUTE → CLOSED (1) → khiếu nại thắng',
    sh('rejected', tao('Shopee', 'PROCESSING'), KN, doi('Shopee', 'SELLER_DISPUTE'), doi('Shopee', 'CLOSED')), 'khieu_nai_thang')
la('1h. CLOSED KHÔNG qua khiếu nại (4) → KHÔNG được gọi là thắng: khách huỷ / Shopee tự đóng',
    sh('rejected', tao('Shopee', 'CLOSED')), 'khach_huy', 'tự đóng')
la('1i. PROCESSING → CLOSED (4) → Shopee tự đóng', sh('rejected', tao('Shopee', 'PROCESSING'), doi('Shopee', 'CLOSED')), 'khach_huy', 'tự đóng')
la('1j. PROCESSING → [Khiếu nại] → ACCEPTED (10) → KHIẾU NẠI THUA',
    sh('approved', tao('Shopee', 'PROCESSING'), KN, doi('Shopee', 'ACCEPTED')), 'khieu_nai_thua', 'cho khách trả')
la('1k. JUDGING → ACCEPTED, shop chưa khiếu nại → chấp nhận hoàn, không gọi là thua', sh('approved', tao('Shopee', 'JUDGING'), doi('Shopee', 'ACCEPTED')), 'chap_nhan_hoan')
la('1l. JUDGING → PROCESSING → ACCEPTED, shop chưa khiếu nại → chấp nhận hoàn',
    sh('approved', tao('Shopee', 'JUDGING'), doi('Shopee', 'PROCESSING'), doi('Shopee', 'ACCEPTED')), 'chap_nhan_hoan')
la('1m. ACCEPTED không khiếu nại (393) → chấp nhận hoàn', sh('approved', tao('Shopee', 'ACCEPTED')), 'chap_nhan_hoan', 'đã chấp nhận')
la('1n. JUDGING → PROCESSING: Shopee xét xong, mở vụ cho shop → CHỜ XỬ LÝ (29/12/2026: từng nằm nhầm ở «đang khiếu nại», không ai được nhắc)',
    sh('pending', tao('Shopee', 'JUDGING'), doi('Shopee', 'PROCESSING')), 'cho_xu_ly', 'Shopee đang xử lý')
la('1o. PROCESSING → [Khiếu nại] → SELLER_DISPUTE (1) → đang khiếu nại',
    sh('pending', tao('Shopee', 'PROCESSING'), KN, doi('Shopee', 'SELLER_DISPUTE')), 'dang_khieu_nai', 'chờ sàn xử')
la('1p. ACCEPTED rồi khiếu nại qua app, sàn chưa đổi trạng thái (vụ RRBOC) → đang khiếu nại, KHÔNG phải chấp nhận hoàn',
    sh('approved', tao('Shopee', 'ACCEPTED'), KN), 'dang_khieu_nai')
la('1q. PROCESSING, chưa ai quyết (11) → chờ xử lý', sh('pending', tao('Shopee', 'PROCESSING')), 'cho_xu_ly', 'đang xử lý')
la('1r. REQUESTED → chờ xử lý, khách vừa yêu cầu', sh('pending', tao('Shopee', 'REQUESTED')), 'cho_xu_ly', 'khách vừa yêu cầu')
la('1s. REFUND_PAID không khiếu nại → chấp nhận hoàn, đã hoàn tiền', sh('refunded', tao('Shopee', 'ACCEPTED'), doi('Shopee', 'REFUND_PAID')), 'chap_nhan_hoan', 'đã hoàn tiền')
la('1t. khiếu nại THUA (ACCEPTED) rồi khách mới huỷ → khách huỷ, KHÔNG phải thắng',
    sh('rejected', tao('Shopee', 'PROCESSING'), doi('Shopee', 'SELLER_DISPUTE'), doi('Shopee', 'ACCEPTED'), doi('Shopee', 'CANCELLED')), 'khach_huy')
la('1u. sàn đang JUDGING → đang khiếu nại, Shopee đang xét', sh('pending', tao('Shopee', 'PROCESSING'), doi('Shopee', 'JUDGING')), 'dang_khieu_nai', 'Shopee đang xét')
la('1v. khiếu nại xong sàn hoàn tiền (REFUND_PAID) → khiếu nại thua',
    sh('refunded', tao('Shopee', 'PROCESSING'), KN, doi('Shopee', 'REFUND_PAID')), 'khieu_nai_thua', 'được hoàn tiền')

la('1w. JUDGING ngay lúc tạo → chờ xử lý, nói rõ Shopee đang xét yêu cầu của KHÁCH', sh('pending', tao('Shopee', 'JUDGING')), 'cho_xu_ly', 'đang xét yêu cầu của khách')
la('1x. JUDGING → PROCESSING → shop khiếu nại → ACCEPTED → khiếu nại thua thật',
    sh('approved', tao('Shopee', 'JUDGING'), doi('Shopee', 'PROCESSING'), KN, doi('Shopee', 'SELLER_DISPUTE'), doi('Shopee', 'ACCEPTED')), 'khieu_nai_thua')
la('1y. JUDGING → PROCESSING → khiếu nại trên Seller Center → CLOSED → khiếu nại thắng',
    sh('rejected', tao('Shopee', 'JUDGING'), doi('Shopee', 'PROCESSING'), doi('Shopee', 'SELLER_DISPUTE'), doi('Shopee', 'CLOSED')), 'khieu_nai_thang')
la('1z. đã khiếu nại rồi sàn mới sang JUDGING → vẫn là đang khiếu nại', sh('pending', KN, doi('Shopee', 'JUDGING')), 'dang_khieu_nai', 'Shopee đang xét')

/* 1′ — cùng một luật ở Việc cần làm (lib/viecVuTra): lượt khiếu nại, danh sách «chưa khiếu nại» / «khiếu nại thua» */
{
    const kq = (...d: string[]) => ketQuaKhieuNai(d.join('\n')), J = tao('Shopee', 'JUDGING'), P = doi('Shopee', 'PROCESSING'), A = doi('Shopee', 'ACCEPTED'), SD = doi('Shopee', 'SELLER_DISPUTE')
    ok('1′a. Shopee xét trước ⇒ chưa có lượt khiếu nại nào, kể cả khi vụ đã mở, đã hoàn hoặc đã huỷ', [kq(J), kq(J, P), kq(J, P, A), kq(J, A), kq(J, doi('Shopee', 'CANCELLED'))].every(x => x === null), [kq(J), kq(J, P, A)])
    ok('1′b. rồi shop khiếu nại ⇒ tính là lượt 1, kết quả đúng', kq(J, P, KN)?.loai === 'cho' && kq(J, P, KN)?.lan === 1 && kq(J, KN, doi('Shopee', 'CLOSED'))?.loai === 'thang' && kq(J, P, SD, A)?.loai === 'thua' && kq(J, P, SD, A)?.soLan === 1)
    ok('1′c. JUDGING đến sau trạng thái khác, hoặc sau khiếu nại ⇒ vẫn là sàn đang phân xử', kq(tao('Shopee', 'PROCESSING'), doi('Shopee', 'JUDGING'))?.loai === 'cho' && kq(KN, doi('Shopee', 'JUDGING'))?.soLan === 1 && kq(tao('Shopee', 'SELLER_DISPUTE'))?.loai === 'cho')
    const viec = (status: string, ...d: string[]) => { const r = phanLoaiVuTra([{ ...sh(status, ...d), reason: 'USED', totalRefund: 1000, createdAt: new Date(), updatedAt: new Date() }]); return Object.entries(r).filter(([, v]) => v.length).map(([k, v]: any) => `${k}:${v[0].moTa ?? ''}`) }
    ok('1′d. Việc cần làm: Shopee còn xét thì chưa nhắc, mở vụ rồi thì vào «chưa khiếu nại»', viec('pending', J).length === 0 && viec('pending', J, P).join().startsWith('chuaKhieuNai:'), [viec('pending', J), viec('pending', J, P)])
    ok('1′e. Việc cần làm: đã hoàn mà shop chưa từng khiếu nại ⇒ không nằm ở «khiếu nại thua»; khiếu nại rồi thua thì có', viec('approved', J, P, A).length === 0 && viec('approved', J, P, KN, A).join().startsWith('khieuNaiThua:'), [viec('approved', J, P, A), viec('approved', J, P, KN, A)])
    ok('1′f. hàng về hư mà chưa khiếu nại ⇒ nói CHƯA khiếu nại', /CHƯA khiếu nại/.test(viec('pending', J, P, '[Nhận hàng hoàn] 08:00 01/01/2027 — Vỡ, hư hỏng — video X').join()))
}

/* 2 — TikTok: "Từ chối" là cách shop phản đối vụ trả ⇒ tính là khiếu nại */
la('2a. AWAITING_BUYER_SHIP → CANCEL (17) → khách huỷ: khách không gửi hàng về',
    tt('rejected', tao('TikTok', 'AWAITING_BUYER_SHIP'), doi('TikTok', 'RETURN_OR_REFUND_REQUEST_CANCEL')), 'khach_huy', 'không gửi hàng')
la('2b. PENDING → CANCEL (4) → khách huỷ', tt('rejected', tao('TikTok', 'RETURN_OR_REFUND_REQUEST_PENDING'), doi('TikTok', 'RETURN_OR_REFUND_REQUEST_CANCEL')), 'khach_huy', 'khách huỷ')
la('2c. CANCEL từ lần đầu thấy (4) → khách huỷ', tt('rejected', tao('TikTok', 'RETURN_OR_REFUND_REQUEST_CANCEL')), 'khach_huy')
la('2d. PENDING → REFUND_OR_RETURN_REQUEST_REJECT (4) → KHIẾU NẠI THẮNG: shop từ chối, khách không kiện lên sàn',
    tt('rejected', tao('TikTok', 'RETURN_OR_REFUND_REQUEST_PENDING'), doi('TikTok', 'REFUND_OR_RETURN_REQUEST_REJECT')), 'khieu_nai_thang', 'không kiện')
la('2e. AWAITING_BUYER_SHIP → REJECT_RECEIVE_PACKAGE (1) → khiếu nại thắng: từ chối nhận hàng trả',
    tt('rejected', tao('TikTok', 'AWAITING_BUYER_SHIP'), doi('TikTok', 'REJECT_RECEIVE_PACKAGE')), 'khieu_nai_thang', 'nhận hàng trả')
la('2f. REJECT → COMPLETE → tranh chấp SUPPORT_BUYER (1, phiếu refunded) → KHIẾU NẠI THUA, TikTok xử cho khách',
    tt('refunded', tao('TikTok', 'RETURN_OR_REFUND_REQUEST_PENDING'), doi('TikTok', 'REFUND_OR_RETURN_REQUEST_REJECT'), doi('TikTok', 'RETURN_OR_REFUND_REQUEST_COMPLETE'), tc('SUPPORT_BUYER')),
    'khieu_nai_thua', 'xử cho khách')
la('2g. REJECT → IN_PROGRESS → SUPPORT_BUYER → SUCCESS (1) → khiếu nại thua',
    tt('refunded', tao('TikTok', 'RETURN_OR_REFUND_REQUEST_PENDING'), doi('TikTok', 'REFUND_OR_RETURN_REQUEST_REJECT'), tc('IN_PROGRESS'), tc('SUPPORT_BUYER'), doi('TikTok', 'RETURN_OR_REFUND_REQUEST_SUCCESS')),
    'khieu_nai_thua')
la('2h. shop từ chối, khách kiện lên sàn (IN_PROGRESS) → đang khiếu nại',
    tt('rejected', tao('TikTok', 'RETURN_OR_REFUND_REQUEST_PENDING'), doi('TikTok', 'REFUND_OR_RETURN_REQUEST_REJECT'), tc('IN_PROGRESS')), 'dang_khieu_nai', 'kiện lên TikTok')
la('2i. sàn xử cho shop (SUPPORT_SELLER) → khiếu nại thắng',
    tt('rejected', tao('TikTok', 'RETURN_OR_REFUND_REQUEST_PENDING'), doi('TikTok', 'REFUND_OR_RETURN_REQUEST_REJECT'), tc('IN_PROGRESS'), tc('SUPPORT_SELLER')), 'khieu_nai_thang', 'xử cho shop')
la('2j. SUPPORT_SELLER rồi vụ chuyển CANCEL (cùng lượt sync: dòng tranh chấp ghi TRƯỚC) → vẫn thắng',
    tt('rejected', tao('TikTok', 'REFUND_OR_RETURN_REQUEST_REJECT'), tc('SUPPORT_SELLER'), doi('TikTok', 'RETURN_OR_REFUND_REQUEST_CANCEL')), 'khieu_nai_thang')
la('2k. đang phân xử (IN_PROGRESS) thì vụ CANCEL → thắng, huỷ khi TikTok đang xét',
    tt('rejected', tao('TikTok', 'REFUND_OR_RETURN_REQUEST_REJECT'), tc('IN_PROGRESS'), doi('TikTok', 'RETURN_OR_REFUND_REQUEST_CANCEL')), 'khieu_nai_thang', 'TikTok đang xét')
la('2l. từ chối QUA APP rồi TikTok báo REJECT → khiếu nại thắng',
    tt('rejected', tao('TikTok', 'RETURN_OR_REFUND_REQUEST_PENDING'), TC_TT, doi('TikTok', 'REFUND_OR_RETURN_REQUEST_REJECT')), 'khieu_nai_thang')
la('2m. tên MỚI REQUEST_REJECTED (sync quy đổi thành pending) → khiếu nại thắng, KHÔNG phải chờ xử lý',
    tt('pending', tao('TikTok', 'RETURN_OR_REFUND_REQUEST_PENDING'), doi('TikTok', 'REQUEST_REJECTED')), 'khieu_nai_thang')
la('2n. tên MỚI RECEIVE_REJECTED → khiếu nại thắng, từ chối nhận hàng trả', tt('pending', tao('TikTok', 'BUYER_SHIPPED_ITEM'), doi('TikTok', 'RECEIVE_REJECTED')), 'khieu_nai_thang', 'nhận hàng trả')
la('2o. BUYER_SHIPPED_ITEM (approved) → chờ xử lý: shop phải nhận hàng hoặc kháng nghị',
    tt('approved', tao('TikTok', 'AWAITING_BUYER_SHIP'), doi('TikTok', 'BUYER_SHIPPED_ITEM')), 'cho_xu_ly', 'kháng nghị')
la('2p. AWAITING_BUYER_SHIP (approved) → chấp nhận hoàn, chờ khách gửi hàng', tt('approved', tao('TikTok', 'AWAITING_BUYER_SHIP')), 'chap_nhan_hoan', 'chờ khách gửi hàng')
la('2q. COMPLETE (93) → chấp nhận hoàn, đã hoàn tiền', tt('refunded', tao('TikTok', 'RETURN_OR_REFUND_REQUEST_COMPLETE')), 'chap_nhan_hoan', 'đã hoàn tiền')
la('2r. PENDING (1) → chờ xử lý', tt('pending', tao('TikTok', 'RETURN_OR_REFUND_REQUEST_PENDING')), 'cho_xu_ly', 'khách vừa yêu cầu')
la('2s. từ chối qua app, TikTok CHƯA báo lại → đang khiếu nại (chờ sàn)', tt('pending', tao('TikTok', 'RETURN_OR_REFUND_REQUEST_PENDING'), TC_TT), 'dang_khieu_nai')
la('2t. shop từ chối mà khách VẪN được hoàn (REJECT → COMPLETE, không có dòng tranh chấp) → khiếu nại thua',
    tt('refunded', tao('TikTok', 'RETURN_OR_REFUND_REQUEST_PENDING'), doi('TikTok', 'REFUND_OR_RETURN_REQUEST_REJECT'), doi('TikTok', 'RETURN_OR_REFUND_REQUEST_COMPLETE')), 'khieu_nai_thua')
la('2u. shop từ chối rồi vụ quay về chờ khách gửi hàng (bị lật) → khiếu nại thua',
    tt('approved', tao('TikTok', 'RETURN_OR_REFUND_REQUEST_PENDING'), doi('TikTok', 'REFUND_OR_RETURN_REQUEST_REJECT'), doi('TikTok', 'AWAITING_BUYER_SHIP')), 'khieu_nai_thua')
la('2v. khách đang kiện mà dòng REJECT mới ghi (cùng lượt sync: dòng tranh chấp ghi TRƯỚC) → vẫn đang khiếu nại, chưa thắng',
    tt('rejected', tao('TikTok', 'AWAITING_BUYER_SHIP'), tc('IN_PROGRESS'), doi('TikTok', 'REJECT_RECEIVE_PACKAGE')), 'dang_khieu_nai', 'kiện lên TikTok')
la('2w. sàn xử cho khách trả hàng mà khách không gửi, vụ bị huỷ → khách không được hoàn ⇒ không gọi là thua',
    tt('rejected', tao('TikTok', 'RETURN_OR_REFUND_REQUEST_PENDING'), doi('TikTok', 'REFUND_OR_RETURN_REQUEST_REJECT'), tc('IN_PROGRESS'), tc('SUPPORT_BUYER'), doi('TikTok', 'AWAITING_BUYER_SHIP'), doi('TikTok', 'RETURN_OR_REFUND_REQUEST_CANCEL')),
    'khieu_nai_thang', 'yêu cầu đã huỷ')

/* 2′ — TikTok: TỪNG LƯỢT khiếu nại (lib/viecVuTra.vongTikTok). Shop từ chối, hoặc bị kiện, ngay trên Seller Center thì ghi chú không có
 * dòng «[Khiếu nại]» / «[Từ chối TikTok]» nào: bản cũ coi như chưa khiếu nại ⇒ thắng không ai báo, hàng hư kẹt ngoài kho. */
const MA_TT = (ma: string) => doi('TikTok', ma)
const AWAIT = tao('TikTok', 'AWAITING_BUYER_SHIP'), CHO_DUYET = tao('TikTok', 'RETURN_OR_REFUND_REQUEST_PENDING')
const KHONG_NHAN = MA_TT('REJECT_RECEIVE_PACKAGE'), KHONG_DUYET = MA_TT('REFUND_OR_RETURN_REQUEST_REJECT')
const HUY = MA_TT('RETURN_OR_REFUND_REQUEST_CANCEL'), HOAN = MA_TT('RETURN_OR_REFUND_REQUEST_SUCCESS'), XONG = MA_TT('RETURN_OR_REFUND_REQUEST_COMPLETE')
const KIEN = tc('IN_PROGRESS'), XU_SHOP = tc('SUPPORT_SELLER'), XU_KHACH = tc('SUPPORT_BUYER')
const HANG_HU = '[Nhận hàng hoàn] 08:00 01/01/2027 — Vỡ, hư hỏng — video X'
{
    const gon = (...d: string[]) => vongKhieuNai(d.join('\n')).map(v => v.shopTuChoi ? 'từ chối' : v.loai).join(' → ')
    const kq = (...d: string[]) => ketQuaKhieuNai(d.join('\n'))!
    ok('2′a. shop từ chối ngay trên Seller Center (cả hai kiểu, cả tên mới) ⇒ là đã khiếu nại, nhưng CHƯA thắng: khách còn kiện được',
        [KHONG_NHAN, KHONG_DUYET, MA_TT('REQUEST_REJECTED'), MA_TT('RECEIVE_REJECTED')].every(x => gon(AWAIT, x) === 'từ chối' && kq(AWAIT, x).loai === 'cho')
        && kq(AWAIT, KHONG_NHAN).nguon === 'seller_center' && moTaKhieuNai([AWAIT, KHONG_NHAN].join('\n')) === 'shop đã từ chối, khách chưa kiện lên sàn', kq(AWAIT, KHONG_NHAN))
    ok('2′b. khách không kiện, TikTok tự huỷ vụ ⇒ lúc đó mới là thắng', gon(AWAIT, KHONG_NHAN, HUY) === 'thang' && /khách không được hoàn/.test(kq(AWAIT, KHONG_NHAN, HUY).nhan))
    ok('2′c. khách kiện ⇒ đang chờ sàn; xử cho shop ⇒ thắng, xử cho khách ⇒ thua; từ đầu tới cuối vẫn một lượt',
        gon(AWAIT, KHONG_NHAN, KIEN) === 'cho' && moTaKhieuNai([AWAIT, KHONG_NHAN, KIEN].join('\n')) === 'đang chờ sàn phân xử'
        && gon(AWAIT, KHONG_NHAN, KIEN, XU_SHOP) === 'thang' && gon(AWAIT, KHONG_NHAN, KIEN, XU_KHACH) === 'thua' && gon(AWAIT, KHONG_NHAN, XU_KHACH) === 'thua')
    ok('2′d. cùng lượt sync, dòng tranh chấp ghi TRƯỚC dòng REJECT ⇒ không mở lượt mới, không lật kết quả',
        gon(AWAIT, KIEN, KHONG_NHAN) === 'cho' && gon(AWAIT, XU_SHOP, KHONG_NHAN) === 'thang' && gon(AWAIT, XU_KHACH, KHONG_NHAN) === 'thua' && gon(AWAIT, KIEN, KHONG_NHAN, XU_SHOP) === 'thang')
    ok('2′e. sàn xử xong, vụ đi tiếp ⇒ giữ kết quả lẫn giờ phân xử', gon(AWAIT, KHONG_NHAN, KIEN, XU_SHOP, HUY) === 'thang' && kq(AWAIT, KHONG_NHAN, KIEN, XU_SHOP, HUY).luc === '19:35 06/10/2026'
        && kq(AWAIT, KHONG_NHAN, KIEN, XU_SHOP, HUY).nhan === 'Thắng — sàn xử cho shop' && gon(AWAIT, KHONG_NHAN, KIEN, XU_KHACH, HOAN, XONG) === 'thua', kq(AWAIT, KHONG_NHAN, KIEN, XU_SHOP, HUY))
    ok('2′f. dòng phán quyết tới sau cả COMPLETE ⇒ thuộc lượt vừa xong, không đẻ lượt hai', gon(CHO_DUYET, KHONG_DUYET, XONG, XU_KHACH) === 'thua' && /hoàn tiền/.test(kq(CHO_DUYET, KHONG_DUYET, XONG, XU_KHACH).nhan))
    ok('2′g. tiền đã về khách ⇒ thua, kể cả khi sàn từng xử cho shop hoặc không báo phán quyết', [[KHONG_NHAN, XONG], [KHONG_NHAN, KIEN, HOAN], [KHONG_NHAN, KIEN, XU_SHOP, HOAN]].every(d => gon(AWAIT, ...d) === 'thua'))
    ok('2′h. từ chối QUA APP ⇒ một lượt với dòng REJECT / tranh chấp theo sau; REJECT vẫn chưa phải thắng',
        gon(AWAIT, TC_TT) === 'cho' && gon(AWAIT, TC_TT, KHONG_NHAN) === 'từ chối' && gon(AWAIT, KHONG_NHAN, TC_TT) === 'từ chối' && gon(AWAIT, TC_TT, KIEN, KHONG_NHAN) === 'cho'
        && gon(AWAIT, TC_TT, KIEN, KHONG_NHAN, XU_KHACH, HOAN) === 'thua' && kq(AWAIT, TC_TT, KHONG_NHAN).nguon === 'app')
    const LUOT1 = [CHO_DUYET, KHONG_DUYET, KIEN, XU_KHACH]
    ok('2′i. thua lượt một, khách gửi hàng về, shop lại từ chối nhận ⇒ lượt hai có kết quả riêng — kể cả khi sync sót khúc giữa',
        gon(...LUOT1, MA_TT('AWAITING_BUYER_SHIP'), MA_TT('BUYER_SHIPPED_ITEM'), KHONG_NHAN) === 'thua → từ chối' && gon(...LUOT1, MA_TT('BUYER_SHIPPED_ITEM'), KHONG_NHAN, KIEN, XU_SHOP) === 'thua → thang'
        && gon(...LUOT1, KHONG_NHAN) === 'thua → từ chối', gon(...LUOT1, KHONG_NHAN))
    ok('2′k. shop từ chối rồi khách yêu cầu lại từ đầu ⇒ lại là vụ CHƯA khiếu nại', gon(CHO_DUYET, KHONG_DUYET, MA_TT('RETURN_OR_REFUND_REQUEST_PENDING')) === '')
    ok('2′l. shop chưa từ chối, khách chưa kiện ⇒ không có lượt nào, vụ kết thúc kiểu gì cũng vậy', [[HUY], [HOAN], [XONG], [MA_TT('BUYER_SHIPPED_ITEM'), HOAN, XONG], [tc('CLOSED'), HUY]].every(d => gon(AWAIT, ...d) === ''))
    ok('2′m. tranh chấp đóng mà không xử cho ai, hoặc vụ đi tiếp mà không thấy phán quyết ⇒ theo mã trạng thái', gon(AWAIT, KHONG_NHAN, KIEN, tc('CLOSED')) === 'từ chối' && gon(AWAIT, KHONG_NHAN, KIEN, tc('CLOSED'), HUY) === 'thang'
        && gon(CHO_DUYET, KHONG_DUYET, KIEN, MA_TT('AWAITING_BUYER_SHIP')) === 'thua')
    ok('2′n. ghi chú CRLF, dòng trạm quay xen giữa ⇒ đọc y như thường', JSON.stringify(vongKhieuNai([AWAIT, HANG_HU, KHONG_NHAN, KIEN, XU_SHOP].join('\n').replace(/\n/g, '\r\n'))) === JSON.stringify(vongKhieuNai([AWAIT, KHONG_NHAN, KIEN, XU_SHOP].join('\n'))))

    const viec = (status: string, ...d: string[]) => { const r = phanLoaiVuTra([{ ...tt(status, ...d), reason: 'USED', totalRefund: 1000, createdAt: new Date(), updatedAt: new Date() }]); return Object.entries(r).filter(([, v]) => v.length).map(([k, v]: any) => `${k}:${v[0].moTa ?? ''} | ${v[0].nut?.xacNhan ?? ''}`).join() }
    ok('2′o. Việc cần làm: hàng về hư, TikTok đã xử cho shop ⇒ nói đã thắng mà hàng chưa vào kho; bị xử thua hay còn chờ thì nói đúng như vậy',
        /^hangHuChoKhieuNai:.*khiếu nại đã thắng — hàng chưa vào Kho Hư Hỏng.*\| Khiếu nại đã thắng — đưa hàng/.test(viec('rejected', AWAIT, HANG_HU, KHONG_NHAN, KIEN, XU_SHOP)) && /bị từ chối — sàn đã hoàn tiền/.test(viec('refunded', AWAIT, HANG_HU, KHONG_NHAN, KIEN, XU_KHACH, HOAN))
        && /khách chưa kiện.*không chờ khiếu nại thắng nữa/.test(viec('rejected', AWAIT, HANG_HU, KHONG_NHAN)) && /CHƯA khiếu nại/.test(viec('approved', AWAIT, HANG_HU)), viec('rejected', AWAIT, HANG_HU, KHONG_NHAN, KIEN, XU_SHOP))
    ok('2′p. Việc cần làm: khách vừa yêu cầu thì nhắc khiếu nại; shop từ chối rồi (kể cả tên mới còn «pending») thì thôi nhắc',
        viec('pending', CHO_DUYET).startsWith('chuaKhieuNai:') && viec('pending', CHO_DUYET, MA_TT('REQUEST_REJECTED')) === '' && viec('pending', CHO_DUYET, KHONG_DUYET, MA_TT('RETURN_OR_REFUND_REQUEST_PENDING')).startsWith('chuaKhieuNai:'))

    const vua = (cu: string[], them: string[]) => ketCucVuaDoi(cu.join('\n'), [...cu, ...them].join('\n'))?.loai ?? null
    ok('2′q. «vừa đổi kết cục» chỉ đúng ở lượt ghi ra thắng / thua; vụ cũ đã có sẵn kết cục thì mọi dòng thêm sau đều là không đổi',
        vua([AWAIT, KHONG_NHAN, KIEN], [XU_SHOP]) === 'thang' && vua([AWAIT, KHONG_NHAN], [HUY]) === 'thang' && vua([AWAIT, KHONG_NHAN, KIEN], [XU_KHACH, HOAN]) === 'thua'
        && vua([AWAIT, KHONG_NHAN, KIEN, XU_SHOP], [HUY]) === null && vua([AWAIT, KHONG_NHAN, XU_KHACH, HOAN], [XONG]) === null && vua([AWAIT], [KHONG_NHAN]) === null && vua([AWAIT, KHONG_NHAN], [KIEN]) === null)
    ok('2′r. thua lượt một rồi thua tiếp lượt hai ⇒ vẫn là kết cục mới; lượt hai bị bỏ (khách yêu cầu lại) ⇒ không lôi kết cục lượt một ra báo lại',
        vua([...LUOT1, MA_TT('BUYER_SHIPPED_ITEM'), KHONG_NHAN, KIEN], [XU_KHACH]) === 'thua' && vua([...LUOT1, MA_TT('BUYER_SHIPPED_ITEM'), KHONG_NHAN], [MA_TT('RETURN_OR_REFUND_REQUEST_PENDING')]) === null)
}

/* 3 — phiếu nhập tay / không có mã sàn: theo trạng thái app */
la('3a. RTN-SH-M pending không ghi chú → chờ xử lý (chờ duyệt)', { code: 'RTN-SH-M260703PVMJ7K94', status: 'pending', notes: null }, 'cho_xu_ly', 'chờ duyệt')
la('3b. RTN-ON refunded → chấp nhận hoàn', { code: 'RTN-ON-0001', status: 'refunded', notes: 'Nhập tay' }, 'chap_nhan_hoan')
la('3c. RTN-ON rejected → từ chối đứng vững = khiếu nại thắng (trong Kengi)', { code: 'RTN-ON-0002', status: 'rejected', notes: '' }, 'khieu_nai_thang', 'trong Kengi')
la('3d. RTN-TT-M approved → chấp nhận hoàn', { code: 'RTN-TT-M4042', status: 'approved' }, 'chap_nhan_hoan')
la('3e. exchanged → chấp nhận hoàn (đổi hàng)', { code: 'RTN-ON-0003', status: 'exchanged' }, 'chap_nhan_hoan', 'đổi hàng')

/* 4 — đọc ghi chú chắc tay */
la('4a. ghi chú CRLF đọc y như LF', sh('rejected', [tao('Shopee', 'SELLER_DISPUTE'), doi('Shopee', 'CANCELLED')].join('\r\n')), 'khieu_nai_thang')
la('4b. mã sàn nằm GIỮA dòng (lời khách / ghi chú) không tính là trạng thái',
    sh('pending', tao('Shopee', 'PROCESSING'), 'Khách ghi: "[Shopee] CLOSED rồi mà"'), 'cho_xu_ly')
la('4c. dòng thụt lề vẫn đọc', sh('rejected', tao('Shopee', 'PROCESSING'), KN, '   ' + doi('Shopee', 'CLOSED')), 'khieu_nai_thang')
ok('4d. trạng thái lạ + không ghi chú → không nổ, ra chờ xử lý', ketCucVuTra({ code: 'RTN-SH-x', status: 'processing', notes: undefined }).ketCuc === 'cho_xu_ly')
ok('4e. laKetCucVuTra chỉ nhận đúng 6 mã — mã của bản đầu (san_tu_choi…) bị bỏ qua, không lọc bừa',
    KET_CUC_VU_TRA.every(k => laKetCucVuTra(k)) && KET_CUC_VU_TRA.length === 6
    && !laKetCucVuTra('san_tu_choi') && !laKetCucVuTra('khach_duoc_hoan') && !laKetCucVuTra('rejected') && !laKetCucVuTra(['khieu_nai_thang']) && !laKetCucVuTra(undefined))

/* 5 — đếm + cắt trang */
{
    const ds = [
        { ...sh('rejected', tao('Shopee', 'CLOSED')), id: 'a', totalRefund: 100_000 },
        { ...sh('rejected', tao('Shopee', 'CANCELLED')), id: 'b', totalRefund: 50_000 },
        { ...sh('rejected', tao('Shopee', 'SELLER_DISPUTE'), doi('Shopee', 'CANCELLED')), id: 'c', totalRefund: 30_000 },
        { ...sh('approved', tao('Shopee', 'ACCEPTED')), id: 'd', totalRefund: null },
        { ...sh('rejected', tao('Shopee', 'PROCESSING'), KN, doi('Shopee', 'CLOSED')), id: 'e', totalRefund: 20_000 },
    ]
    const dem = demTheoKetCuc(ds)
    ok('5a. đếm đủ 6 nhóm kể cả nhóm 0 vụ', KET_CUC_VU_TRA.every(k => dem[k] && typeof dem[k].soVu === 'number') && dem.dang_khieu_nai.soVu === 0, dem)
    ok('5b. khiếu nại thắng = 2 vụ (huỷ khi đang xét, đóng sau khiếu nại) · 50.000đ; khách huỷ = 2 (tự đóng, huỷ) · 150.000đ',
        dem.khieu_nai_thang.soVu === 2 && dem.khieu_nai_thang.soTien === 50_000 && dem.khach_huy.soVu === 2 && dem.khach_huy.soTien === 150_000, dem)
    ok('5c. totalRefund null tính 0, tổng số vụ = số phiếu', dem.chap_nhan_hoan.soVu === 1 && dem.chap_nhan_hoan.soTien === 0
        && Object.values(dem).reduce((s, v) => s + v.soVu, 0) === ds.length)
    const t1 = trangTheoKetCuc(ds, 'khieu_nai_thang', 1, 1)
    const t2 = trangTheoKetCuc(ds, 'khieu_nai_thang', 2, 1)
    ok('5d. cắt trang GIỮ thứ tự đầu vào: trang 1 = c · trang 2 = e · tổng 2',
        t1.ids.join() === 'c' && t2.ids.join() === 'e' && t1.total === 2 && t2.total === 2, { t1, t2 })
    const t9 = trangTheoKetCuc(ds, 'khieu_nai_thang', 9, 1)
    ok('5e. trang vượt quá → rỗng nhưng tổng vẫn đúng', t9.ids.length === 0 && t9.total === 2, t9)
}

/* 6 — route đã nối đúng hàm (soát mã nguồn) */
{
    const nguon = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'onlineOrders.ts'), 'utf8')
    const khuc = (dau: string) => {
        const i = nguon.indexOf(dau)
        const j = nguon.indexOf('\nrouter.', i + 10)
        return i < 0 ? '' : nguon.slice(i, j < 0 ? undefined : j)
    }
    const ds = khuc("router.get('/returns/list'")
    const tk = khuc("router.get('/returns/stats'")
    ok('6a. onlineOrders nhập lib/ketCucVuTra', /from '\.\.\/lib\/ketCucVuTra'/.test(nguon))
    ok('6b. /returns/list nhận ?ketCuc= qua laKetCucVuTra và cắt trang bằng trangTheoKetCuc',
        ds.includes('laKetCucVuTra(req.query.ketCuc)') && ds.includes('trangTheoKetCuc('))
    ok('6c. /returns/list trả ketCuc + ketCucChiTiet + từng lượt khiếu nại cho từng phiếu — web chỉ hiện, không có bản luật riêng',
        ds.includes('ketCuc: kc.ketCuc') && ds.includes('ketCucChiTiet: kc.chiTiet') && ds.includes('vongKhieuNai: vongKhieuNai(r.notes)'))
    ok('6d. /returns/stats trả theoKetCuc từ demTheoKetCuc (cùng luật với bộ lọc)', tk.includes('theoKetCuc: demTheoKetCuc('))
    ok('6e. /returns/stats lấy ghi chú bằng select gọn (không include items)', /findMany\(\{ where: onlineCode, select: \{ code: true, status: true, notes: true, totalRefund: true \} \}\)/.test(tk))
}

/** Cửa hàng giả có một phiếu trả: giữ thông báo, đếm số lần ghi Kho Hư Hỏng (chuyenHangHoanVaoKhoHu luôn mở $transaction). Ghi có điều kiện
 *  như CSDL thật: trạng thái + ghi chú cũ không khớp thì count 0. `chenNgang`: người khác ghi vào phiếu ngay sau khi lượt này đọc xong. */
function cuaHangGia(phieu: any, chenNgang?: string) {
    const tin: any[] = [], dem = { chuyenKho: 0 }
    const bang = (o: any = {}) => new Proxy(o, { get: (t, k: string) => t[k] ?? (async () => k === 'findMany' ? [] : k === 'updateMany' ? { count: 0 } : null) })
    const prisma: any = new Proxy({
        returnOrder: bang({
            findFirst: async () => { if (!phieu.code) return null; const doc = { ...phieu }; if (chenNgang) phieu.notes += `\n${chenNgang}`; return doc },
            updateMany: async ({ where, data }: any) => { if (['status', 'notes'].some(k => k in where && where[k] !== phieu[k])) return { count: 0 }; Object.assign(phieu, data); return { count: 1 } },
            update: async ({ data }: any) => Object.assign(phieu, data), create: async ({ data }: any) => Object.assign(phieu, { ...data, id: 'p' }),
        }),
        notification: bang({ create: async (q: any) => { tin.push(q.data); return { id: 't' } } }), $queryRawUnsafe: async () => [], $executeRawUnsafe: async () => 0,
        $transaction: async () => { dem.chuyenKho++; return { ok: true, daChuyen: [{ sl: 1, sku: 'SP-THU', ten: 'Món thử', nguon: 'ngoai' }], boQua: [] } },
    } as any, { get: (t, k: string) => t[k] ?? bang() })
    return { prisma, dem, tinKhieuNai: () => tin.filter(t => t.type === 'dispute_result') }
}

/* 7 — lượt đồng bộ: Shopee xét yêu cầu của khách rồi mở vụ ⇒ phải ghi lại; sàn chốt mà shop chưa khiếu nại ⇒ không báo «kết quả khiếu nại» */
async function dongBo() {
    const chay = async (status: string, dong: string[], stMoi: string, maMoi: string, trackingNumber = '') => {
        const phieu: any = { id: 'p', ...sh(status, ...dong), channelId: 'k', createdAt: new Date(), originalInvoice: 'SPE-1', customerName: 'Khách Thử', refundAmount: 1000 }, ch = cuaHangGia(phieu)
        ;(ShopeeService.prototype as any).fetchReturns = async () => [{ returnSn: '2601010000THU01', orderSn: '1', status: stMoi, platformStatus: maMoi, items: [], needReturn: false, refundAmount: 1000, reason: 'USED', trackingNumber }]
        const kq = await syncChannelReturns(ch.prisma, { id: 'k', name: 'Gian Thử', platform: 'shopee', shopId: '1' }, new Date(Date.now() - 86400_000))
        return { cuoi: String(phieu.notes).split('\n').pop()!, notes: String(phieu.notes), status: phieu.status, tin: ch.tinKhieuNai().map(t => t.title), chuyenKho: ch.dem.chuyenKho, loi: kq.errors }
    }
    const J = tao('Shopee', 'JUDGING'), P = doi('Shopee', 'PROCESSING')
    let r = await chay('pending', [J], 'pending', 'PROCESSING')
    ok('7a. JUDGING → PROCESSING (cùng quy về «pending») vẫn ghi lại lúc Shopee mở vụ, không báo kết quả khiếu nại', r.cuoi.startsWith('[Shopee] PROCESSING (') && !r.tin.length && !r.loi.length, r)
    r = await chay('pending', [J, P], 'approved', 'ACCEPTED')
    ok('7b. sàn cho hoàn mà shop CHƯA khiếu nại ⇒ ghi trạng thái, không báo «khiếu nại bị từ chối»', r.status === 'approved' && r.cuoi.startsWith('[Shopee] ACCEPTED (') && !r.tin.length, r)
    r = await chay('pending', [J], 'rejected', 'CANCELLED')
    ok('7c. huỷ lúc Shopee còn xét ⇒ không báo «khiếu nại thắng»', r.status === 'rejected' && !r.tin.length, r)
    r = await chay('pending', [J, P, KN], 'approved', 'ACCEPTED')
    ok('7d. shop ĐÃ khiếu nại rồi bị bác ⇒ vẫn báo', r.tin.length === 1 && /bị từ chối/.test(r.tin[0]), r)
    r = await chay('pending', [tao('Shopee', 'PROCESSING'), doi('Shopee', 'SELLER_DISPUTE')], 'rejected', 'CLOSED')
    ok('7e. khiếu nại trên Seller Center rồi thắng ⇒ vẫn báo', r.tin.length === 1 && /thắng/.test(r.tin[0]), r)
    r = await chay('pending', [tao('Shopee', 'PROCESSING')], 'pending', 'SELLER_DISPUTE')
    ok('7f. shop vừa khiếu nại trên Seller Center ⇒ vẫn ghi lại', r.cuoi.startsWith('[Shopee] SELLER_DISPUTE (') && !r.tin.length, r)
    r = await chay('pending', [tao('Shopee', 'PROCESSING')], 'pending', 'PROCESSING')
    ok('7g. không đổi gì ⇒ không thêm dòng nào', r.cuoi === 'Need return: Có', r)
    r = await chay('pending', [tao('Shopee', 'PROCESSING'), KN, 'dòng cuối'], 'pending', 'PROCESSING')
    ok('7h. đã khiếu nại mà sàn chưa đổi gì ⇒ cũng không thêm dòng nào', r.cuoi === 'dòng cuối', r)
    r = await chay('pending', [P, KN, HANG_HU], 'rejected', 'CLOSED')
    ok('7i. khiếu nại thắng mà hàng đã về hư ⇒ báo thắng, chuyển vào Kho Hư Hỏng đúng một lần', r.chuyenKho === 1 && r.tin.length === 2 && /Khiếu nại thắng/.test(r.tin[1]) && /đã vào Kho Hư Hỏng/.test(r.tin[0]), r)
    r = await chay('rejected', [tao('Shopee', 'PROCESSING'), KN, HANG_HU, doi('Shopee', 'CLOSED')], 'rejected', 'CLOSED', 'SPXVN0000009')
    ok('7k. vụ đã xong từ trước, sàn chỉ vừa cấp mã vận đơn trả ⇒ ghi mã, không báo, không chuyển kho', /Tracking: SPXVN0000009/.test(r.notes) && !r.tin.length && r.chuyenKho === 0 && !r.loi.length, r)
}

/* 8 — lượt đồng bộ TikTok: báo và chuyển kho CHỈ khi kết cục đổi trong chính lượt đó. Luật đọc đổi làm vụ cũ bỗng đọc ra thắng / thua
 * hàng loạt: thiếu chốt này là tràn thông báo muộn và kho tự nhúc nhích cho vụ từ tháng trước. */
async function dongBoTikTok() {
    const NGAY = 86400_000, VUA_XONG = new Date(Date.now() - 600_000)
    const chay = async (status: string, dong: string[], stMoi: string, maMoi: string, tranhChap: string | null = null, o: { capNhat?: Date; chenNgang?: string; lanHai?: [string, string, string | null] } = {}) => {
        const phieu: any = dong.length ? { id: 'p', ...tt(status, ...dong), channelId: 'k', createdAt: new Date(), originalInvoice: 'TIK-1', customerName: 'Khách Thử', refundAmount: 1000 } : {}, ch = cuaHangGia(phieu, o.chenNgang)
        let cuaSan: [string, string, string | null] = [stMoi, maMoi, tranhChap]
        ;(TikTokService.prototype as any).fetchReturns = async () => [{
            returnSn: '4000000000000000001', orderSn: '1', status: cuaSan[0], platformStatus: cuaSan[1], arbitrationStatus: cuaSan[2], items: [], needReturn: true, refundAmount: 1000, reason: 'USED',
            createTime: new Date(), updateTime: o.capNhat || VUA_XONG,
        }]
        const mot = () => syncChannelReturns(ch.prisma, { id: 'k', name: 'Gian Thử', platform: 'tiktok', shopId: '1' }, new Date(Date.now() - 30 * NGAY))
        const loi = [...(await mot()).errors]
        if (o.lanHai) { cuaSan = o.lanHai; loi.push(...(await mot()).errors) }
        const tin = ch.tinKhieuNai(), notes = String(phieu.notes)
        return { them: notes.slice(dong.join('\n').length).trim().split('\n').filter(Boolean), notes, status: phieu.status, tin: tin.map(t => t.title), noiDung: tin.map(t => t.message).join(' | '), chuyenKho: ch.dem.chuyenKho, loi }
    }
    const CHO_XU = [AWAIT, HANG_HU, KHONG_NHAN, KIEN], HUY_TT = 'RETURN_OR_REFUND_REQUEST_CANCEL', HOAN_TT = 'RETURN_OR_REFUND_REQUEST_SUCCESS', KN_TT = 'REJECT_RECEIVE_PACKAGE'
    let r = await chay('rejected', CHO_XU, 'rejected', KN_TT, 'SUPPORT_SELLER')
    ok('8a. TikTok xử cho shop mà mã trạng thái đứng yên ở REJECT ⇒ ghi dòng phán quyết, báo thắng, hàng hư vào Kho Hư Hỏng đúng một lần',
        r.them.length === 1 && r.them[0]!.startsWith('[Tranh chấp TikTok] SUPPORT_SELLER') && r.chuyenKho === 1 && r.tin.length === 2 && /đã vào Kho Hư Hỏng/.test(r.tin[0]!) && r.tin[1] === '⚖️ Khiếu nại thắng — sàn xử cho shop' && /TikTok: SUPPORT_SELLER/.test(r.noiDung) && !r.loi.length, r)
    r = await chay('rejected', CHO_XU, 'rejected', KN_TT, 'SUPPORT_SELLER', { lanHai: ['rejected', HUY_TT, 'SUPPORT_SELLER'] })
    ok('8b. hôm sau TikTok mới huỷ vụ ⇒ ghi lại, không báo thắng lần hai, không chuyển kho lần hai', r.them.length === 2 && /REQUEST_CANCEL/.test(r.them[1]!) && r.tin.length === 2 && r.chuyenKho === 1, r)
    r = await chay('rejected', [...CHO_XU, XU_SHOP], 'rejected', HUY_TT, 'SUPPORT_SELLER')
    ok('8c. VỤ CŨ đã có dòng xử cho shop, hàng hư còn kẹt ⇒ lượt này chỉ ghi lại việc huỷ: 0 thông báo, 0 lần chuyển kho', r.them.length === 1 && /REQUEST_CANCEL/.test(r.them[0]!) && !r.tin.length && r.chuyenKho === 0 && !r.loi.length, r)
    r = await chay('rejected', [AWAIT, HANG_HU, KHONG_NHAN], 'rejected', HUY_TT, null, { capNhat: new Date(Date.now() - 60 * NGAY) })
    ok('8d. kéo tay khoảng dài gặp vụ đã đóng từ hai tháng trước ⇒ ghi lại, không báo muộn, không đụng kho', r.them.length === 1 && !r.tin.length && r.chuyenKho === 0, r)
    r = await chay('rejected', [AWAIT, HANG_HU, KHONG_NHAN], 'rejected', HUY_TT)
    ok('8e. shop từ chối, khách không kiện, TikTok vừa huỷ vụ ⇒ giờ mới báo thắng và chuyển kho', r.chuyenKho === 1 && r.tin.length === 2 && r.tin[1] === '⚖️ Khiếu nại thắng — vụ đã đóng, khách không được hoàn tiền', r)
    for (const [ten, dong] of [['trên Seller Center', [AWAIT, HANG_HU]], ['qua app', [AWAIT, HANG_HU, TC_TT]]] as const) {
        r = await chay('approved', [...dong], 'rejected', KN_TT)
        ok(`8f. shop vừa từ chối nhận hàng (${ten}) ⇒ CHƯA phải thắng: không báo, không chuyển kho, khách còn kiện được`, r.status === 'rejected' && r.them.length === 1 && !r.tin.length && r.chuyenKho === 0, r)
    }
    r = await chay('rejected', CHO_XU, 'refunded', HOAN_TT, 'SUPPORT_BUYER')
    ok('8g. TikTok xử cho khách và hoàn tiền luôn ⇒ báo thua một lần, nhắc hàng hư, không chuyển kho', r.status === 'refunded' && r.tin.length === 1 && /bị từ chối — sàn đã hoàn tiền/.test(r.tin[0]!) && /Vỡ, hư hỏng/.test(r.noiDung) && r.chuyenKho === 0, r)
    r = await chay('rejected', CHO_XU, 'rejected', KN_TT, 'SUPPORT_BUYER')
    ok('8h. xử cho khách mà mã còn đứng ở REJECT ⇒ báo THUA, không đọc mã REJECT ra thành thắng', r.tin.length === 1 && r.tin[0] === '⚖️ Khiếu nại bị từ chối — sàn xử cho khách' && /khiếu nại lại/.test(r.noiDung) && r.chuyenKho === 0, r)
    r = await chay('refunded', [...CHO_XU, XU_KHACH, HOAN], 'refunded', 'RETURN_OR_REFUND_REQUEST_COMPLETE', 'SUPPORT_BUYER')
    ok('8i. vụ thua đã hoàn tiền, TikTok chỉ chốt nốt COMPLETE ⇒ ghi lại, không báo nữa', r.them.length === 1 && !r.tin.length && r.chuyenKho === 0, r)
    r = await chay('rejected', CHO_XU, 'rejected', KN_TT, 'SUPPORT_SELLER', { chenNgang: '[Nhận hàng hoàn] 09:00 01/01/2027 — Nguyên vẹn' })
    ok('8k. trạm quay vừa ghi vào phiếu giữa lúc đồng bộ ⇒ không đè mất dòng của trạm, không báo, không chuyển kho; lượt sau làm', r.them.length === 1 && /Nguyên vẹn/.test(r.them[0]!) && !r.tin.length && r.chuyenKho === 0, r)
    r = await chay('', [], 'rejected', KN_TT, 'SUPPORT_SELLER', { lanHai: ['rejected', HUY_TT, 'SUPPORT_SELLER'] })
    ok('8l. vụ mới thấy lần đầu đã xử xong ⇒ ghi sẵn phán quyết lúc tạo; lượt sau không tưởng là kết cục vừa đổi', /\n\[Tranh chấp TikTok\] SUPPORT_SELLER/.test(r.notes) && /REQUEST_CANCEL/.test(r.notes) && !r.tin.length && !r.loi.length, r)
    r = await chay('pending', [CHO_DUYET], 'pending', 'REQUEST_REJECTED')
    ok('8m. shop từ chối, TikTok báo bằng tên mới (quy đổi vẫn «pending») ⇒ vẫn ghi lại', r.them.length === 1 && /REQUEST_REJECTED/.test(r.them[0]!) && !r.tin.length, r)
    r = await chay('approved', [AWAIT], 'approved', 'BUYER_SHIPPED_ITEM')
    ok('8n. vụ chưa ai khiếu nại đổi bước trung gian ⇒ như cũ, không thêm dòng', !r.them.length && !r.tin.length, r)
}

/* 9 — trạm quay nhận hàng hoàn KHÔNG nguyên vẹn: TikTok đã xử cho shop thì vào Kho Hư Hỏng ngay, chưa thì báo đúng tình trạng khiếu nại */
async function tramQuay() {
    const { default: router } = await import('../src/routes/onlineOrders')
    const xuLy = (router as any).stack.find((l: any) => l.route?.path === '/returns/nhan-hang-hoan' && l.route.methods.post).route.stack.slice(-1)[0].handle
    const nhan = async (tinhTrang: string, ...dong: string[]) => {
        const phieu: any = { id: 'p', ...tt('rejected', ...dong), originalInvoice: 'TIK-1', items: [] }, ch = cuaHangGia(phieu)
        let ra: any = null
        await xuLy({ storePrisma: ch.prisma, body: { ma: 'SPXVN0000009', tinhTrang }, user: {}, query: {} }, { status() { return this }, json: (x: any) => { ra = x } })
        return { ok: ra?.success, choKhieuNai: ra?.data?.choKhieuNai, chuyenKho: ch.dem.chuyenKho, tin: ch.tinKhieuNai().map(t => `${t.title} · ${t.message}`).join(' | '), cuoi: String(phieu.notes).split('\n').pop(), loi: ra?.error }
    }
    let r = await nhan('vo_hu_hong', AWAIT, KHONG_NHAN, KIEN, XU_SHOP)
    ok('9a. hàng về SAU khi TikTok xử cho shop ⇒ vào Kho Hư Hỏng ngay, không giục khiếu nại', r.ok && r.chuyenKho === 1 && r.choKhieuNai === false && /đã vào Kho Hư Hỏng/.test(r.tin) && /\[Nhận hàng hoàn\].*Vỡ, hư hỏng/.test(r.cuoi!), r)
    for (const [ten, dong, cau] of [['mới từ chối', [KHONG_NHAN], 'khách chưa kiện lên sàn'], ['khách đang kiện', [KHONG_NHAN, KIEN], 'đang chờ sàn phân xử']] as const) {
        r = await nhan('vo_hu_hong', AWAIT, ...dong)
        ok(`9b. hàng về lúc ${ten} ⇒ chưa vào kho; nói đang chờ kết quả, không giục «khiếu nại ngay»`, r.ok && r.chuyenKho === 0 && r.choKhieuNai === true && /Chờ kết quả khiếu nại/.test(r.tin) && r.tin.includes(cau) && !/khiếu nại ngay|CHƯA khiếu nại/.test(r.tin), r)
    }
    r = await nhan('vo_hu_hong', AWAIT)
    ok('9c. chưa từ chối, chưa ai kiện ⇒ giục khiếu nại như cũ', r.chuyenKho === 0 && r.choKhieuNai === true && /Cần khiếu nại/.test(r.tin) && /CHƯA khiếu nại/.test(r.tin) && /khiếu nại ngay kèm video/.test(r.tin), r)
    r = await nhan('nguyen_ven', AWAIT, KHONG_NHAN, KIEN, XU_SHOP)
    ok('9d. hàng nguyên vẹn ⇒ không vào Kho Hư Hỏng dù khiếu nại thắng', r.ok && r.chuyenKho === 0 && !r.tin, r)
}

dongBo().then(dongBoTikTok).then(tramQuay).catch(e => ok(`7–9. nổ: ${e?.stack || e}`, false)).finally(() => {
    console.log(`\n${hong === 0 ? '✅' : '❌'} ${dat} đạt, ${hong} hỏng\n`)
    process.exit(hong > 0 ? 1 : 0)
})
