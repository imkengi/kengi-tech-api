/**
 * Bộ soát TRANG KHÁCH TỰ LẤY HOÁ ĐƠN kengi.vn/hoadon — lib/yeuCauHoaDon.ts (20/10/2026). Hàm thuần, không DB.
 *   npx tsx scripts/check-yeu-cau-hoa-don.ts
 * Canh: mã đơn khách dán đủ kiểu vẫn ra đúng mã trong hệ thống (đo: SPE 14 ký tự, TIK 18 số, LZD 15 số); mã rác bị
 * chặn trước khi hỏi CSDL; thông tin HĐ thiếu / sai bị từ chối với câu nói rõ; ghi đúng khoá đường xuất HĐ đang đọc
 * (name/taxCode/address/email/nationalId); trạng thái đơn nói đúng với khách; che MST / email khi nhắc lại.
 */
import {
    ungVienMaDon, kiemYeuCau, trangThaiDonKhach, cheMst, cheEmail, ngayVN, cuaHangNhanYeuCau, donTuPhieu, maPhieuUngVien,
    hoaDonCoDanhTinh, quyetDinhGui, emailNhanHoaDon, laDonMiiKhach, donMiiTuXuat, tienDonKhach, KENH_THEO_TIEN_TO,
} from '../src/lib/yeuCauHoaDon'
import { ghiChuDonMii } from '../src/lib/miiShopee'

let loi = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}
const bang = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

// 1. mã đơn
dung('mã trần ⇒ thử cả 4 tiền tố (MII = đơn S-Retail bán trên Shopee, khách chỉ biết mã Shopee)',
    bang(ungVienMaDon('2610203UKRG5FA'), ['SPE-2610203UKRG5FA', 'TIK-2610203UKRG5FA', 'LZD-2610203UKRG5FA', 'MII-2610203UKRG5FA']), ungVienMaDon('2610203UKRG5FA'))
dung('dán mã hệ thống MII- / ONLINE-MII- ⇒ đúng một ứng viên', bang(ungVienMaDon('mii-2610203UKRG5FA'), ['MII-2610203UKRG5FA']) && bang(ungVienMaDon('ONLINE-MII-2610203UKRG5FA'), ['MII-2610203UKRG5FA']))
dung('đơn MII hiện với khách là «Shopee»', KENH_THEO_TIEN_TO.MII === 'Shopee')
dung('chữ thường + dấu cách + # ⇒ chuẩn hoá', bang(ungVienMaDon(' #2610 203ukrg5fa '), ungVienMaDon('2610203UKRG5FA')))
dung('dán mã hệ thống SPE- ⇒ đúng một ứng viên', bang(ungVienMaDon('spe-2610203UKRG5FA'), ['SPE-2610203UKRG5FA']))
dung('dán ONLINE-TIK- ⇒ bỏ ONLINE-', bang(ungVienMaDon('ONLINE-TIK-586612345678901234'), ['TIK-586612345678901234']))
dung('TikTok 18 số', (ungVienMaDon('586612345678901234') || []).includes('TIK-586612345678901234'))
dung('rác / quá ngắn / ký tự lạ / rỗng ⇒ null',
    ungVienMaDon('abc') === null && ungVienMaDon("1'; DROP TABLE x") === null && ungVienMaDon('') === null && ungVienMaDon(null) === null
    && ungVienMaDon('A'.repeat(41)) === null && ungVienMaDon('SPE-ab') === null)

// 2. thông tin hoá đơn
const now = new Date('2026-10-20T08:00:00Z')
const ct = kiemYeuCau({ loai: 'cong_ty', ten: '  Công ty TNHH   Kengi ', mst: '0312 345 678', diaChi: '12 Lê Lợi, Q1, TP HCM', email: 'KeToan@Kengi.vn' }, now)
dung('công ty hợp lệ ⇒ đúng khoá đường xuất HĐ, gom khoảng trắng, email thường',
    ct.ok && ct.info.name === 'Công ty TNHH Kengi' && ct.info.taxCode === '0312345678' && ct.info.address === '12 Lê Lợi, Q1, TP HCM'
    && ct.info.email === 'ketoan@kengi.vn' && ct.info.nationalId === '' && ct.info.nguon === 'khach-web' && ct.info.luc === now.toISOString(), ct)
dung('công ty thiếu MST ⇒ từ chối', !kiemYeuCau({ loai: 'cong_ty', ten: 'Cty A', diaChi: '12 Lê Lợi Q1', email: 'a@b.vn' }).ok)
dung('công ty MST sai dạng ⇒ từ chối', !kiemYeuCau({ loai: 'cong_ty', ten: 'Cty A', mst: '12345', diaChi: '12 Lê Lợi Q1', email: 'a@b.vn' }).ok)
dung('công ty thiếu địa chỉ ⇒ từ chối', !kiemYeuCau({ loai: 'cong_ty', ten: 'Cty A', mst: '0312345678', email: 'a@b.vn' }).ok)
dung('MST chi nhánh 10-3 số được nhận', kiemYeuCau({ loai: 'cong_ty', ten: 'Cty A CN', mst: '0312345678-001', diaChi: '12 Lê Lợi Q1', email: 'a@b.vn' }).ok)
dung('hộ KD MST 12 số được nhận', kiemYeuCau({ loai: 'ho_kd', ten: 'Hộ KD Tạp hoá B', mst: '079123456789', diaChi: '5 Hai Bà Trưng', email: 'b@gmail.com' }).ok)
const cn = kiemYeuCau({ loai: 'ca_nhan', ten: 'Lê Văn C', cccd: '079 123 456 789', email: 'c@x.vn' })
dung('cá nhân: tên + CCCD 12 số, không cần MST / địa chỉ', cn.ok && cn.info.nationalId === '079123456789' && cn.info.taxCode === '', cn)
dung('cá nhân CCCD sai dạng ⇒ từ chối', !kiemYeuCau({ loai: 'ca_nhan', ten: 'Lê C', cccd: '12345', email: 'c@x.vn' }).ok)
dung('CCCD của loại công ty bị bỏ (không lẫn vào HĐ công ty)', (() => { const r = kiemYeuCau({ loai: 'cong_ty', ten: 'Cty A', mst: '0312345678', diaChi: '12 Lê Lợi Q1', email: 'a@b.vn', cccd: '079123456789' }); return r.ok && r.info.nationalId === '' })())
dung('thiếu / sai email ⇒ từ chối', !kiemYeuCau({ loai: 'ca_nhan', ten: 'Lê C', email: 'c@x' }).ok && !kiemYeuCau({ loai: 'ca_nhan', ten: 'Lê C' }).ok)
dung('loại lạ ⇒ từ chối', !kiemYeuCau({ loai: 'vip', ten: 'X', email: 'x@y.vn' }).ok)
const dai = kiemYeuCau({ loai: 'ca_nhan', ten: 'A'.repeat(500) + '\u0000\u0007', email: 'x@y.vn' })
dung('cắt độ dài + bỏ ký tự điều khiển', dai.ok && dai.info.name.length === 200 && !/[\u0000-\u001f]/.test(dai.info.name), dai.ok ? dai.info.name.length : dai)

// 3. trạng thái đơn nói với khách
dung('chưa có phiếu ⇒ chờ xác nhận', trangThaiDonKhach({ status: 'processing' }, false) === 'cho_xac_nhan' && trangThaiDonKhach({ status: 'UNPAID' }, false) === 'cho_xac_nhan' && trangThaiDonKhach({ status: 'READY_TO_SHIP' }, false) === 'cho_xac_nhan')
// đo 20/10/2026: 748 đơn COMPLETED không có phiếu — KHÔNG được nói "chờ xác nhận"
dung('đã giao mà chưa có phiếu ⇒ chưa ghi sổ (không phải chờ xác nhận)', trangThaiDonKhach({ status: 'COMPLETED', deliveredAt: '2026-10-01' }, false) === 'chua_ghi_so' && trangThaiDonKhach({ status: 'COMPLETED' }, false) === 'chua_ghi_so')
dung('trạng thái kiểu sàn: TO_CONFIRM_RECEIVE / IN_TRANSIT / TO_RETURN / CANCELLED',
    trangThaiDonKhach({ status: 'TO_CONFIRM_RECEIVE', deliveredAt: '2026-10-01' }, true) === 'da_giao' && trangThaiDonKhach({ status: 'IN_TRANSIT' }, true) === 'dang_giao'
    && trangThaiDonKhach({ status: 'TO_RETURN', deliveredAt: '2026-10-01' }, true) === 'tra_hang' && trangThaiDonKhach({ status: 'CANCELLED' }, true) === 'da_huy')
dung('huỷ ⇒ đã huỷ (kể cả có phiếu)', trangThaiDonKhach({ status: 'cancelled' }, true) === 'da_huy')
dung('trả hàng ⇒ trả hàng', trangThaiDonKhach({ status: 'returned' }, true) === 'tra_hang')
dung('có deliveredAt ⇒ đã giao', trangThaiDonKhach({ status: 'shipping', deliveredAt: '2026-10-19' }, true) === 'da_giao')
dung('completed ⇒ đã giao', trangThaiDonKhach({ status: 'completed' }, true) === 'da_giao')
dung('đang giao', trangThaiDonKhach({ status: 'shipping' }, true) === 'dang_giao')

// 4. che bớt + ngày + cửa hàng
dung('che MST / email', cheMst('0312345678') === '***678' && cheEmail('ketoan@kengi.vn') === 'k***@kengi.vn' && cheMst('') === '' && cheEmail('xx') === '')
dung('ngày giờ VN', ngayVN('2026-10-19T17:30:00Z') === '20/10/2026' && ngayVN(null) === '' && ngayVN('rác') === '')
dung('cửa hàng mặc định KENGISTORE; danh sách lạ bị lọc', bang(cuaHangNhanYeuCau(undefined), ['KENGISTORE']) && bang(cuaHangNhanYeuCau(' huti , x;y ,KENGISTORE'), ['HUTI', 'KENGISTORE']) && bang(cuaHangNhanYeuCau(''), ['KENGISTORE']))


// 5. đơn đã bị cron dọn xoá ⇒ dựng lại từ phiếu bán (29/10/2026: khách tra mã đơn tháng 8 bị "không tìm thấy" dù HĐ đã xuất)
const phieu = {
    receiptNumber: 'ONLINE-SPE-2608010000TEST', status: 'completed', total: 92000, createdAt: '2026-07-31T10:12:54Z',
    transactionDate: '2026-07-31T10:05:18Z', notes: 'Đơn online shopee - SPE-2608010000TEST',
    items: [{ productName: 'Món A', quantity: 1, unitPrice: 92000, lineTotal: 92000 }],
}
const dp = donTuPhieu(phieu, 'Kengi Store')
dung('phiếu completed ⇒ đã giao; mã bỏ ONLINE-; gian hàng; sàn theo ghi chú; ngày đặt = transactionDate; không có ngày giao',
    dp.tuPhieu && dp.orderNumber === 'SPE-2608010000TEST' && trangThaiDonKhach(dp, true) === 'da_giao' && dp.channelName === 'Kengi Store'
    && dp.platform === 'shopee' && dp.total === 92000 && ngayVN(dp.createdAt) === '31/07/2026' && dp.deliveredAt === null
    && dp.items.length === 1 && dp.items[0].productName === 'Món A' && dp.items[0].lineTotal === 92000, dp)
dung('phiếu voided (đảo do huỷ / hoàn / giao thất bại) ⇒ đã huỷ', trangThaiDonKhach(donTuPhieu({ ...phieu, status: 'voided' }), true) === 'da_huy')
dung('phiếu returned / có returnedAt ⇒ trả hàng',
    trangThaiDonKhach(donTuPhieu({ ...phieu, status: 'returned' }), true) === 'tra_hang'
    && trangThaiDonKhach(donTuPhieu({ ...phieu, returnedAt: '2026-08-10T00:00:00Z' }), true) === 'tra_hang')
const dt = donTuPhieu({ receiptNumber: 'ONLINE-TIK-586612345678901234', status: 'completed', createdAt: '2026-08-01T00:00:00Z' })
dung('không ghi chú ⇒ sàn theo tiền tố; thiếu transactionDate ⇒ createdAt; không dòng hàng; không gian hàng',
    dt.platform === 'tiktok' && ngayVN(dt.createdAt) === '01/08/2026' && dt.items.length === 0 && dt.channelName === null && dt.total === 0, dt)
dung('mã phiếu ứng viên = ONLINE- + từng mã đơn', bang(maPhieuUngVien(['SPE-X', 'TIK-X']), ['ONLINE-SPE-X', 'ONLINE-TIK-X']))

// 6. 12/11/2026 — mã đơn coi như CÔNG KHAI (in trên tem kiện) ⇒ HĐ có danh tính không trả thẳng; form /gui không ghi đè, MST chờ duyệt
dung('HĐ bán lẻ tên chung / tên che * / địa chỉ che ⇒ KHÔNG danh tính (vẫn tải thẳng)',
    !hoaDonCoDanhTinh({ buyerName: 'Khách lẻ', buyerTaxCode: '', buyerAddress: '' }, null)
    && !hoaDonCoDanhTinh({ buyerName: 'Người mua không lấy hoá đơn' }, null)
    && !hoaDonCoDanhTinh({ buyerName: 'Bán cho người tiêu dùng' }, {})
    && !hoaDonCoDanhTinh({ buyerName: 'khach tiktok' }, null)
    && !hoaDonCoDanhTinh({ buyerName: 'N****n V*n A', buyerAddress: '***, Phường 1, Quận 3' }, null)
    && !hoaDonCoDanhTinh(null, null) && !hoaDonCoDanhTinh(undefined, { name: '  ' }))
dung('HĐ có MST / tên thật / địa chỉ rõ / phiếu có thông tin người mua ⇒ CÓ danh tính',
    hoaDonCoDanhTinh({ buyerName: 'Khách lẻ', buyerTaxCode: '0312345678' }, null)
    && hoaDonCoDanhTinh({ buyerName: 'Nguyễn Văn A' }, null)
    && hoaDonCoDanhTinh({ buyerName: '', buyerAddress: '12 Lê Lợi, Q1' }, null)
    && hoaDonCoDanhTinh({ buyerName: 'Khách lẻ' }, { email: 'a@b.vn' })
    && hoaDonCoDanhTinh(null, { nationalId: '079123456789' }))

const tt = (x: any) => ({ loai: 'ca_nhan', name: '', taxCode: '', address: '', email: 'k@kh.vn', nationalId: '', nguon: 'khach-web', luc: '2026-11-12T01:00:00.000Z', ...x }) as any
const caNhan = tt({ name: 'Nguyễn Văn A', address: '1 Lê Lợi' })
const coMst = tt({ loai: 'cong_ty', name: 'Công ty TNHH X', taxCode: '0312345678', address: '2 Lê Lợi', email: 'kt@x.vn' })
dung('phiếu chưa có gì + cá nhân, chưa xuất ⇒ ghi, tự xuất như cũ, không báo',
    bang(quyetDinhGui(null, caNhan, false), { ghi: true, choDuyet: false, bao: null, ketQua: 'cho_xuat' }))
dung('phiếu chưa có gì + CÓ MST, chưa xuất ⇒ ghi kèm cờ chờ duyệt + báo nhân viên duyệt',
    bang(quyetDinhGui(null, coMst, false), { ghi: true, choDuyet: true, bao: 'can_duyet', ketQua: 'cho_duyet' }))
dung('phiếu ĐÃ có thông tin (nhân viên / Shopee / người khác) + khác ⇒ KHÔNG ghi đè, chỉ báo',
    bang(quyetDinhGui({ name: 'Công ty Y', taxCode: '0109999999', email: 'y@y.vn' }, coMst, false), { ghi: false, choDuyet: false, bao: 'khac_ban_cu', ketQua: 'da_co_ban_khac' })
    && bang(quyetDinhGui({ name: 'Công ty Y' }, caNhan, true), { ghi: false, choDuyet: false, bao: 'khac_ban_cu', ketQua: 'da_co_ban_khac' }))
dung('gửi lại y hệt (bấm 2 lần) ⇒ không ghi, không báo lần hai; giữ trạng thái chờ duyệt',
    bang(quyetDinhGui({ ...coMst, choDuyet: true }, coMst, false), { ghi: false, choDuyet: true, bao: null, ketQua: 'cho_duyet' })
    && bang(quyetDinhGui(caNhan, { ...caNhan, luc: 'khác giờ' }, false), { ghi: false, choDuyet: false, bao: null, ketQua: 'trung' })
    && quyetDinhGui({ ...caNhan, email: 'K@KH.VN ' }, caNhan, false).ghi === false)
dung('đã xuất HĐ + phiếu chưa có thông tin ⇒ ghi (điền sẵn HĐ thay thế) + báo nhân viên, KHÔNG chờ duyệt (không đường tự xuất)',
    bang(quyetDinhGui(null, coMst, true), { ghi: true, choDuyet: false, bao: 'thay_the', ketQua: 'can_thay_the' }))
dung('phiếu có vatBuyerInfo rỗng các trường ⇒ coi như chưa có',
    quyetDinhGui({ name: ' ', email: '' }, caNhan, false).ketQua === 'cho_xuat')

const hdXuat = { issuedAt: '2026-11-10T13:30:00Z', createdAt: '2026-11-10T13:30:00Z' }
dung('email nhận HĐ: nhân viên ghi (không nguon) ⇒ tin; web gửi TRƯỚC mốc xuất ⇒ tin',
    emailNhanHoaDon(hdXuat, { name: 'A', email: 'kt@x.vn' }) === 'kt@x.vn'
    && emailNhanHoaDon(hdXuat, { email: 'kt@x.vn', nguon: 'khach-web', luc: '2026-11-09T02:00:00Z' }) === 'kt@x.vn'
    && emailNhanHoaDon({ issuedAt: null, createdAt: new Date('2026-11-10T13:30:00Z') }, { email: 'kt@x.vn', nguon: 'khach-web', luc: '2026-11-09T02:00:00Z' }) === 'kt@x.vn')
dung('email nhận HĐ: web gửi SAU mốc xuất (người cầm mã đơn) / thiếu giờ gửi / thiếu mốc / email sai / không email ⇒ null',
    emailNhanHoaDon(hdXuat, { email: 'la@ke.vn', nguon: 'khach-web', luc: '2026-11-12T02:00:00Z' }) === null
    && emailNhanHoaDon(hdXuat, { email: 'la@ke.vn', nguon: 'khach-web' }) === null
    && emailNhanHoaDon({}, { email: 'la@ke.vn', nguon: 'khach-web', luc: '2026-11-09T02:00:00Z' }) === null
    && emailNhanHoaDon(hdXuat, { email: 'khong-phai-email' }) === null
    && emailNhanHoaDon(hdXuat, { name: 'A' }) === null && emailNhanHoaDon(hdXuat, null) === null)

// 7. 18/12/2026 — SỐ TIỀN HIỆN CHO KHÁCH. Đơn + phiếu Shopee MII ghi giá S-RETAIL MUA của cửa hàng ⇒ không bao giờ ra trang công khai
{
    const GIA_MUA = 80000
    const note = (khachTra: number) => ghiChuDonMii({ khachTra, kien: 'K1', lyDoHuy: null, ghiChu: null } as any)
    const mon = (externalItemId: string, quantity: number, gia = GIA_MUA) => ({ productName: 'Món', externalItemId, quantity, unitPrice: gia, lineTotal: gia * quantity })
    const mii = (o: any = {}) => ({ orderNumber: 'MII-TEST0001', platform: 'mii', total: GIA_MUA, note: note(123450), items: [mon('m1', 1)], ...o })
    const sach = (t: unknown) => !JSON.stringify(t).includes(String(GIA_MUA))
    dung('nhận đơn MII theo tiền tố hoặc theo sàn; đơn khác thì không', laDonMiiKhach(mii()) && laDonMiiKhach({ orderNumber: 'X', platform: ' MII ' }) && laDonMiiKhach({ orderNumber: 'mii-1' })
        && !laDonMiiKhach({ orderNumber: 'SPE-1', platform: 'shopee' }) && !laDonMiiKhach(null) && !laDonMiiKhach({}))
    const bat = { autoIssueMii: true, autoIssueMiiSince: '2026-12-18T17:00:00.000Z' }, sau = new Date('2026-12-20T03:00:00Z'), truoc = new Date('2026-12-10T03:00:00Z')
    dung('MII tự xuất: bật + giao từ mốc (hoặc chưa giao) ⇒ true; giao trước mốc / công tắc tắt / cấu hình hỏng ⇒ false',
        donMiiTuXuat(mii({ deliveredAt: sau }), JSON.stringify(bat)) === true && donMiiTuXuat(mii({ deliveredAt: null }), bat) === true && donMiiTuXuat(mii({ deliveredAt: truoc }), bat) === false
        && [null, undefined, '', '{hỏng', '{}', JSON.stringify({ autoIssueOnDelivery: true, autoIssueSince: '2026-01-01' })].every(e => donMiiTuXuat(mii({ deliveredAt: sau }), e) === false))
    dung('đơn sàn khác ⇒ không gửi cờ này, trang giữ câu cũ', donMiiTuXuat({ orderNumber: 'SPE-TEST0001', platform: 'shopee', deliveredAt: sau }, bat) === undefined && !('tuXuat' in JSON.parse(JSON.stringify({ tuXuat: donMiiTuXuat({ orderNumber: 'TIK-1', platform: 'tiktok' }, bat) }))))
    dung('MII một món ⇒ số khách trả ở cả dòng lẫn tổng', bang(tienDonKhach(mii()), { tong: 123450, dong: [{ gia: 123450, thanhTien: 123450 }] }), tienDonKhach(mii()))
    dung('MII một món, nhiều cái ⇒ đơn giá = tiền ÷ số lượng', bang(tienDonKhach(mii({ items: [mon('m1', 3)] })), { tong: 123450, dong: [{ gia: 41150, thanhTien: 123450 }] }))
    const hai = mii({ items: [mon('m1', 1), mon('m2', 2)] })
    const giaMon = [{ modelId: 'm2', soLuong: 2, khachTra: 63450 }, { modelId: 'm1', soLuong: 1, khachTra: 60000 }]
    dung('MII hai món có tiền từng món ⇒ hiện đúng từng món', bang(tienDonKhach(hai, giaMon), { tong: 123450, dong: [{ gia: 60000, thanhTien: 60000 }, { gia: 31725, thanhTien: 63450 }] }), tienDonKhach(hai, giaMon))
    const chiTong = { tong: 123450, dong: [{ gia: null, thanhTien: null }, { gia: null, thanhTien: null }] }
    dung('MII hai món thiếu / lệch tiền từng món ⇒ chỉ hiện tổng', bang(tienDonKhach(hai), chiTong) && bang(tienDonKhach(hai, [giaMon[0]]), chiTong)
        && bang(tienDonKhach(hai, [giaMon[0], { ...giaMon[1], khachTra: 59000 }]), chiTong) && bang(tienDonKhach(hai, [giaMon[0], { ...giaMon[1], soLuong: 9 }]), chiTong))
    const an = { tong: null, dong: [{ gia: null, thanhTien: null }] }
    dung('MII chưa biết khách trả bao nhiêu ⇒ ẩn (null), KHÔNG 0đ và KHÔNG rơi về giá S-Retail mua',
        bang(tienDonKhach(mii({ note: null })), an) && bang(tienDonKhach(mii({ note: 'Kiện K1' })), an) && bang(tienDonKhach(mii({ note: note(0) })), an))
    const tuPhieu = donTuPhieu({ receiptNumber: 'ONLINE-MII-TEST0001', status: 'partial', total: GIA_MUA, createdAt: '2026-12-18T00:00:00Z', items: [mon('m1', 1)] } as any)
    dung('đơn MII đã bị dọn, dựng lại từ phiếu ⇒ vẫn ẩn tiền', laDonMiiKhach(tuPhieu) && bang(tienDonKhach(tuPhieu as any), an), tienDonKhach(tuPhieu as any))
    dung('giá S-Retail mua không lọt ra ở bất kỳ ca nào', [mii(), hai, mii({ note: null }), tuPhieu as any].every(o => sach(tienDonKhach(o)) && sach(tienDonKhach(o, giaMon))))
    dung('đơn sàn khác (SPE / TIK / LZD) ⇒ tiền như cũ', ['SPE', 'TIK', 'LZD'].every(t => bang(tienDonKhach({ orderNumber: `${t}-1`, platform: 'x', total: 92000, items: [mon('m', 2, 46000)] }), { tong: 92000, dong: [{ gia: 46000, thanhTien: 92000 }] })))
}

console.log(loi ? `\n✗ ${loi} ca SAI` : '\n✓ Tất cả ca đều đúng')
process.exit(loi ? 1 : 0)
