/**
 * Kiểm "MÃ VẬN ĐƠN GỬI VÀO NHÓM ZALO ĐÃ GÓI CHƯA" — npx tsx scripts/check-kiem-goi-van-don.ts
 *
 * Chủ shop 01/12/2026: "t muốn dùng n8n check xem mvđ gửi vào nhóm trong zalo xem đã gói hay chưa".
 * Lõi ở lib/kiemGoiVanDon.ts, tuyến GET|POST /api/packing-logs/kiem-goi. Sai ở đây là nói láo vào nhóm đóng gói:
 *   - báo "chưa gói" một đơn đã gói, hoặc đơn ĐVVC đã lấy;
 *   - im với đơn ĐÃ HUỶ mà đã gói, khiến kiện bị giao đi;
 *   - đưa EMAIL nhân viên vào nhóm;
 *   - tự trả lời chính câu của mình thành vòng lặp;
 *   - cướp lệnh khiếu nại / link / unbox của nhánh khác;
 *   - bắt số điện thoại hay chữ thường làm mã.
 * Mỗi thứ một ca. Prisma giả theo `select`. Mã chỉ là mã GIẢ (TEST…, 000…): repo công khai.
 */
import fs from 'fs'
import path from 'path'
import {
    xepLoaiChu, tachUngVien, quyetDinhKiem, laTinCuaMay, laLenhKhac, laCauHoiGoi, docThan, gonDon, xepTrangThai,
    traMa, soanTraLoi, dongTraLoi, gioVN, kiemTinNhan, demTong, DAU_TRA_LOI, TOI_DA_MA, TOI_DA_KY_TU,
} from '../src/lib/kiemGoiVanDon'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe)}` : ''}`) }
}
const U = (y: number, m: number, d: number, h = 0, mi = 0) => new Date(Date.UTC(y, m - 1, d, h, mi))
const BAY_GIO = U(2026, 12, 1, 5, 0)   // 12:00 VN 01/12/2026

// ─── Prisma giả: where.OR + {equals, mode} + {in}, orderBy createdAt, take, CHỈ trả trường được select ───────
function khop(row: any, where: any): boolean {
    if (!where) return true
    for (const [k, v] of Object.entries(where)) {
        if (k === 'OR') { if (!(v as any[]).some(w => khop(row, w))) return false; continue }
        const val = row[k]
        if (v && typeof v === 'object' && !(v instanceof Date)) {
            const o = v as any
            if ('equals' in o) {
                const a = String(val ?? ''), b = String(o.equals)
                if (o.mode === 'insensitive' ? a.toLowerCase() !== b.toLowerCase() : a !== b) return false
                continue
            }
            if ('in' in o) { if (!o.in.includes(val)) return false; continue }
            throw new Error('prisma giả: điều kiện lạ ' + JSON.stringify(o))
        }
        if (val !== v) return false
    }
    return true
}
function chon(row: any, select: any) {
    if (!select) return { ...row }
    const o: any = {}
    for (const k of Object.keys(select)) if (select[k]) o[k] = row[k]
    return o
}
function bangGia(rows: any[], nhatKy: any[], ten: string) {
    return {
        findMany: async (a: any = {}) => {
            nhatKy.push({ bang: ten, ...a })
            let r = rows.filter(x => khop(x, a.where))
            if (a.orderBy?.createdAt) r = r.sort((x, y) => (a.orderBy.createdAt === 'asc' ? 1 : -1) * (x.createdAt.getTime() - y.createdAt.getTime()))
            if (a.take) r = r.slice(0, a.take)
            return r.map(x => chon(x, a.select))
        },
        // CHỈ ĐỌC: lõi gọi ghi là hỏng ngay
        create: async () => { throw new Error('GHI vào ' + ten) }, update: async () => { throw new Error('GHI vào ' + ten) },
        delete: async () => { throw new Error('GHI vào ' + ten) }, upsert: async () => { throw new Error('GHI vào ' + ten) },
    }
}
function giaSp(o: { don?: any[]; dong?: any[]; nguoi?: any[] } = {}) {
    const nhatKy: any[] = []
    const sp: any = {
        onlineOrder: bangGia(o.don || [], nhatKy, 'OnlineOrder'),
        packingLog: bangGia(o.dong || [], nhatKy, 'PackingLog'),
        user: bangGia(o.nguoi || [], nhatKy, 'User'),
        $executeRawUnsafe: async () => { throw new Error('GHI SQL') },
    }
    return { sp, nhatKy }
}

// Dữ liệu giả: mỗi đơn một tình huống
const NGUOI = [
    { id: 'u1', name: 'Lan', username: 'lan', email: 'lan@test.vn' },
    { id: 'u2', name: '', username: '', email: 'nv2@test.vn' },        // không tên ⇒ KHÔNG được lộ email
    { id: 'u3', name: 'Minh', username: 'minh', email: 'minh@test.vn' },
    { id: 'u4', name: 'kho4@test.vn', username: 'kho4', email: 'kho4@test.vn' },   // name = email ⇒ dùng username
]
const DON = [
    { orderNumber: 'SPE-261201TEST0001', externalOrderId: '261201TEST0001', platform: 'shopee', channelName: 'Shop A', status: 'COMPLETED', trackingNumber: 'SPXVN0000000001A', shippedAt: U(2026, 11, 30, 3), shipByDate: null, createdAt: U(2026, 11, 29) },
    { orderNumber: 'TIK-500000000000000002', externalOrderId: '500000000000000002', platform: 'tiktok', channelName: 'Tik A', status: 'AWAITING_SHIPMENT', trackingNumber: 'VNTEST000000002', shippedAt: null, shipByDate: U(2026, 12, 2, 16, 59), createdAt: U(2026, 11, 30) },
    { orderNumber: 'SPE-261201TEST0003', externalOrderId: '261201TEST0003', platform: 'shopee', channelName: 'Shop A', status: 'CANCELLED', trackingNumber: 'SPXVN0000000003A', shippedAt: null, shipByDate: null, createdAt: U(2026, 11, 30) },
    { orderNumber: 'SPE-261201TEST0004', externalOrderId: '261201TEST0004', platform: 'shopee', channelName: 'Shop A', status: 'SHIPPED', trackingNumber: 'GTEST004', shippedAt: U(2026, 12, 1, 2, 15), shipByDate: null, createdAt: U(2026, 11, 30) },
    { orderNumber: 'SPE-261201TESTAB05', externalOrderId: '261201TESTAB05', platform: 'shopee', channelName: 'Shop A', status: 'READY_TO_SHIP', trackingNumber: null, shippedAt: null, shipByDate: null, createdAt: U(2026, 12, 1) },
    { orderNumber: 'TIK-500000000000000006', externalOrderId: '500000000000000006', platform: 'tiktok', channelName: 'Tik A', status: 'IN_TRANSIT', trackingNumber: '800000000006', shippedAt: U(2026, 11, 30, 9), shipByDate: null, createdAt: U(2026, 11, 29) },
    { orderNumber: 'SPE-261201TEST0007', externalOrderId: '261201TEST0007', platform: 'shopee', channelName: 'Shop A', status: 'CANCELLED', trackingNumber: 'SPXVN0000000007A', shippedAt: U(2026, 11, 28, 9), shipByDate: null, createdAt: U(2026, 11, 27) },
    { orderNumber: 'MII-TEST0008', externalOrderId: 'TEST0008', platform: 'mii', channelName: 'S-Retail', status: 'PROCESSED', trackingNumber: 'GTEST008', shippedAt: null, shipByDate: null, createdAt: U(2026, 11, 30) },
    { orderNumber: 'SPE-261201TEST0009', externalOrderId: '261201TEST0009', platform: 'shopee', channelName: 'Shop A', status: 'PROCESSED', trackingNumber: 'SPXVN0000000009A', shippedAt: null, shipByDate: null, createdAt: U(2026, 11, 30) },
]
const DONG = [
    { orderCode: 'SPXVN0000000001A', userId: 'u1', userName: 'lan@test.vn', createdAt: U(2026, 11, 29, 8, 5) },
    { orderCode: 'SPXVN0000000003A', userId: 'u2', userName: 'nv2@test.vn', createdAt: U(2026, 11, 30, 7) },
    { orderCode: '800000000006', userId: 'u3', userName: 'Minh', createdAt: U(2026, 11, 30, 4) },
    { orderCode: 'gtest008', userId: 'u1', userName: 'Lan', createdAt: U(2026, 11, 30, 6) },                 // quét dính chữ thường
    { orderCode: 'SPXVN0000000009A', userId: 'u1', userName: 'Lan', createdAt: U(2026, 11, 30, 2) },
    { orderCode: 'SPXVN0000000009A', userId: 'u3', userName: 'Minh', createdAt: U(2026, 12, 1, 1) },          // đóng lần 2
    { orderCode: 'GABCDEFG', userId: 'u9', userName: 'nguoi.cu@test.vn', createdAt: U(2026, 11, 30, 1) },     // mã GHN toàn chữ; người đã xoá
    { orderCode: 'SPXVN0000000011A', userId: 'u4', userName: 'kho4@test.vn', createdAt: U(2026, 11, 30, 3) }, // tên hiện = email
]

async function main() {
    console.log('\n1. Xếp loại một chữ')
    ok('1a SPX đúng khuôn = mạnh', xepLoaiChu('SPXVN0000000001A') === 'manh')
    ok('1b gõ chữ thường vẫn mạnh', xepLoaiChu('spxvn0000000001a') === 'manh')
    ok('1c GHN có số = mạnh', xepLoaiChu('GTEST004') === 'manh')
    ok('1d GHN toàn chữ = YẾU (cũng có thể là chữ viết liền)', xepLoaiChu('GABCDEFH') === 'yeu')
    ok('1e chữ thường viết liền không phải G… ⇒ không phải mã', xepLoaiChu('KHIEUNAI') === null)
    ok('1f số điện thoại 10 số ⇒ không phải mã', xepLoaiChu('0900000001') === null)
    ok('1g 12 số = yếu (TikTok, nhưng cũng là số CCCD)', xepLoaiChu('800000000006') === 'yeu')
    ok('1h mã đơn Shopee 6 số + 8 chữ-số = mạnh', xepLoaiChu('261201TESTAB05') === 'manh')
    ok('1i TikTok VN… = mạnh', xepLoaiChu('VNTEST000000002') === 'manh')
    ok('1j chuỗi HOA–thường lẫn lộn (id trong link) chỉ yếu', xepLoaiChu('AbCdEf123456GhIj') === 'yeu')
    ok('1k ngắn hơn 8 ký tự ⇒ bỏ', xepLoaiChu('AB12345') === null)
    ok('1l mã Shopee 24 ký tự (chữ + nhiều số) = mạnh', xepLoaiChu('TESTTESTABC000000000001A') === 'manh')

    console.log('\n2. Tách mã khỏi tin')
    const t1 = tachUngVien('check SPXVN0000000001A')
    ok('2a «check <mã>» ra đúng một mã', t1.ds.length === 1 && t1.ds[0].ma === 'SPXVN0000000001A' && t1.ds[0].loai === 'manh', t1)
    const t2 = tachUngVien('1. SPXVN0000000001A\n2. vntest000000002, GTEST004\n3) SPXVN0000000001A')
    ok('2b danh sách đánh số, chữ thường, dấu phẩy, trùng ⇒ 3 mã HOA theo thứ tự', JSON.stringify(t2.ds.map(x => x.ma)) === JSON.stringify(['SPXVN0000000001A', 'VNTEST000000002', 'GTEST004']), t2.ds)
    const nhieu = Array.from({ length: TOI_DA_MA + 5 }, (_, i) => `SPXVN${String(i).padStart(10, '0')}A`).join(' ')
    const t3 = tachUngVien(nhieu)
    ok(`2c quá ${TOI_DA_MA} mã ⇒ cắt và BÁO số còn lại`, t3.ds.length === TOI_DA_MA && t3.conLai === 5, { n: t3.ds.length, conLai: t3.conLai })
    ok('2d mã đơn Kengi SPE-… ⇒ lấy phần mã sàn', tachUngVien('đơn SPE-261201TESTAB05 gói chưa').ds.map(x => x.ma).join() === '261201TESTAB05')
    ok('2e tin không có mã ⇒ rỗng', tachUngVien('hôm nay gói xong chưa mọi người ơi').ds.length === 0)

    console.log('\n3. Có kiểm tin này không')
    ok('3a tin rỗng ⇒ không', !quyetDinhKiem('  ').kiem)
    ok('3b câu trả lời của chính máy ⇒ không (chặn vòng lặp)', !quyetDinhKiem(`${DAU_TRA_LOI}\n✅ SPXVN0000000001A — đã gói`).kiem)
    ok('3c câu của bot Drive cũ «Đã đóng gói DON_…» ⇒ không', !quyetDinhKiem('Đã đóng gói DON_SPXVN0000000001A_Lan_1.webm').kiem && laTinCuaMay('Chưa thấy đóng gói'))
    ok('3d «khieunai <mã>» để nhánh khiếu nại lo', !quyetDinhKiem('khieunai SPXVN0000000001A').kiem && laLenhKhac('Khiếu nại SPXVN0000000001A'))
    ok('3e «link <mã>», «unbox …», «/congno» để nhánh khác lo', laLenhKhac('link SPXVN0000000001A') && laLenhKhac('Unbox SPXVN0000000001A https://x') && laLenhKhac('/congno'))
    ok('3f mặc định: mã gửi trơn vào nhóm là kiểm', quyetDinhKiem('SPXVN0000000001A').kiem)
    ok('3g chế độ check: mã trơn KHÔNG kiểm', !quyetDinhKiem('SPXVN0000000001A', { cheDo: 'check' }).kiem)
    ok('3h chế độ check: «check …», «kiểm giúp em …», «… gói chưa em» đều kiểm',
        quyetDinhKiem('check SPXVN0000000001A', { cheDo: 'check' }).kiem
        && quyetDinhKiem('kiểm giúp em SPXVN0000000001A', { cheDo: 'check' }).kiem
        && quyetDinhKiem('SPXVN0000000001A gói chưa em', { cheDo: 'check' }).kiem
        && quyetDinhKiem('đơn này đóng chưa SPXVN0000000001A', { cheDo: 'check' }).kiem)
    ok('3i chữ "checklist"/"kte" không bị coi là lệnh check', !laCauHoiGoi('checklist hôm nay') && !laCauHoiGoi('kte'))

    console.log('\n4. Đọc thân request (n8n)')
    ok('4a item node n8n-nodes-social-zalo (phẳng)', docThan({ threadId: '1', type: 1, data: { content: 'check SPXVN0000000001A' } }).noiDung === 'check SPXVN0000000001A')
    ok('4b item node n8n-nodes-zalo-tools (bọc message)', docThan({ message: { threadId: '1', type: 1, data: { content: 'SPXVN0000000001A' } } }).noiDung === 'SPXVN0000000001A')
    ok('4c tin link/ảnh: content là object ⇒ lấy title', docThan({ data: { content: { title: 'SPXVN0000000001A gói chưa', href: 'https://x.test/a' } } }).noiDung.startsWith('SPXVN0000000001A'))
    ok('4d {noiDung}, {ma:[…]}, chuỗi trơn', docThan({ noiDung: 'A' }).noiDung === 'A' && docThan({ ma: ['A', 'B'] }).noiDung === 'A B' && docThan('C').noiDung === 'C')
    ok('4e tin dài cắt 5.000 ký tự', docThan({ noiDung: 'x'.repeat(9000) }).noiDung.length === 5000)

    console.log('\n5. Xếp trạng thái (hàm thuần)')
    const L = [{ nguoiDong: 'Lan', luc: U(2026, 12, 1) }]
    const don = (st: string, shippedAt: Date | null = null) => gonDon({ status: st, platform: 'shopee', shippedAt, trackingNumber: 'X', externalOrderId: 'Y' })
    ok('5a có nhật ký + đơn sống = đã gói', xepTrangThai(L, don('PROCESSED')) === 'da_goi')
    ok('5b có nhật ký + đơn HUỶ = đã gói, đơn huỷ', xepTrangThai(L, don('CANCELLED')) === 'da_goi_don_huy')
    ok('5c có nhật ký, không thấy đơn (đơn cũ đã dọn) = vẫn ĐÃ GÓI', xepTrangThai(L, null) === 'da_goi')
    ok('5d không nhật ký + ĐVVC đã lấy = KHÔNG nói "chưa gói"', xepTrangThai([], don('SHIPPED', U(2026, 12, 1))) === 'da_lay_khong_nhat_ky')
    ok('5e không nhật ký + trạng thái đã giao mà thiếu shippedAt vẫn là đã lấy', xepTrangThai([], don('TO_CONFIRM_RECEIVE')) === 'da_lay_khong_nhat_ky')
    ok('5f không nhật ký + huỷ = đơn huỷ', xepTrangThai([], don('CANCELLED')) === 'don_huy')
    ok('5g không nhật ký + chờ = chưa gói', xepTrangThai([], don('READY_TO_SHIP')) === 'chua_goi')
    ok('5h không nhật ký, không đơn = không thấy', xepTrangThai([], null) === 'khong_thay')
    ok('5i trạng thái thường của Lazada (delivered) cũng hiểu', gonDon({ status: 'delivered', platform: 'lazada' }).daLay && gonDon({ status: 'cancelled' }).huy)

    console.log('\n6. Giờ VN không phụ thuộc múi giờ máy')
    ok('6a 03:22 UTC = 10:22 01/12', gioVN(U(2026, 12, 1, 3, 22), BAY_GIO) === '10:22 01/12', gioVN(U(2026, 12, 1, 3, 22), BAY_GIO))
    ok('6b qua nửa đêm: 17:30 UTC 30/11 = 00:30 01/12', gioVN(U(2026, 11, 30, 17, 30), BAY_GIO) === '00:30 01/12')
    ok('6c năm khác thì ghi năm', gioVN(U(2026, 12, 1, 3, 22), U(2027, 1, 5)) === '10:22 01/12/2026')

    console.log('\n7. Tra CSDL (Prisma giả)')
    const { sp, nhatKy } = giaSp({ don: DON, dong: DONG, nguoi: NGUOI })
    const vao = tachUngVien([
        'SPXVN0000000001A', 'VNTEST000000002', 'SPXVN0000000003A', 'GTEST004', '261201TESTAB05',
        '500000000000000006', 'SPXVN0000000007A', 'GTEST008', 'SPXVN0000000009A', 'SPXVN0000000010A', 'GABCDEFH', 'GABCDEFG',
        'SPXVN0000000011A',
    ].join('\n')).ds
    const kq = await traMa(sp, vao)
    const tt = Object.fromEntries(kq.map(k => [k.ma, k.trangThai]))
    ok('7a mã đã gói', tt['SPXVN0000000001A'] === 'da_goi', tt)
    ok('7b mã chưa gói (TikTok chờ gửi)', tt['VNTEST000000002'] === 'chua_goi')
    ok('7c gói rồi mà đơn huỷ', tt['SPXVN0000000003A'] === 'da_goi_don_huy')
    ok('7d ĐVVC lấy không nhật ký', tt['GTEST004'] === 'da_lay_khong_nhat_ky')
    ok('7e MÃ ĐƠN chưa có vận đơn ⇒ chưa gói', tt['261201TESTAB05'] === 'chua_goi')
    ok('7f MÃ ĐƠN 18 số ⇒ tra ra vận đơn ⇒ ĐÃ GÓI theo nhật ký của vận đơn', tt['500000000000000006'] === 'da_goi')
    ok('7g huỷ sau khi ĐVVC lấy, chưa gói', tt['SPXVN0000000007A'] === 'don_huy')
    ok('7h nhật ký lưu chữ thường vẫn khớp', tt['GTEST008'] === 'da_goi')
    ok('7i đóng 2 lần giữ đủ 2 lần', kq.find(k => k.ma === 'SPXVN0000000009A')?.lanDong.length === 2)
    ok('7j mã MẠNH không có ở đâu ⇒ vẫn báo "không thấy"', tt['SPXVN0000000010A'] === 'khong_thay')
    ok('7k mã YẾU không có ở đâu ⇒ bỏ (không phải mã)', !('GABCDEFH' in tt))
    ok('7l mã YẾU có nhật ký ⇒ báo đã gói', tt['GABCDEFG'] === 'da_goi')
    const caseIns = nhatKy.filter(n => n.bang !== 'User').every(n => (n.where?.OR || []).length > 0 && n.where.OR.every((w: any) => Object.values(w).every((v: any) => v.mode === 'insensitive')))
    ok('7m mọi điều kiện tra mã đều không phân biệt hoa thường', caseIns)
    ok('7n đúng 3 câu truy vấn (đơn → nhật ký → tên), tuần tự', nhatKy.map(n => n.bang).join() === 'OnlineOrder,PackingLog,User', nhatKy.map(n => n.bang))

    console.log('\n8. Câu trả lời vào nhóm')
    const tra = soanTraLoi(kq, 0, BAY_GIO)
    const dong = tra.split('\n')
    ok('8a dòng đầu = DAU_TRA_LOI + đếm', dong[0].startsWith(`${DAU_TRA_LOI} — ${kq.length} mã:`), dong[0])
    ok('8b đếm đúng', JSON.stringify(demTong(kq)) === JSON.stringify({ daGoi: 7, chuaGoi: 2, daLayKhongNhatKy: 1, donHuy: 1, khongThay: 1 }), demTong(kq))
    ok('8c KHÔNG có email nào trong câu gửi nhóm', !/@/.test(tra), tra)
    ok('8d người không tên ⇒ "nhân viên"', /SPXVN0000000003A — ĐÃ GÓI nhưng đơn ĐÃ HUỶ — giữ lại, đừng giao · nhân viên/.test(tra), dong.find(d => d.includes('0003A')))
    ok('8d2 tên hiện là email ⇒ lấy tên đăng nhập', /SPXVN0000000011A — đã gói · kho4 ·/.test(tra), dong.find(d => d.includes('0011A')))
    ok('8e việc cần làm lên trước: dòng 2 là "CHƯA GÓI"', dong[1].startsWith('❌'), dong[1])
    ok('8f đã gói xuống cuối', dong[dong.length - 1].startsWith('✅'))
    ok('8g chưa gói có hạn giao ĐVVC (giờ VN)', /VNTEST000000002 — CHƯA GÓI · TikTok · chờ xử lý · hạn giao ĐVVC 23:59 02\/12/.test(tra), dong.find(d => d.includes('VNTEST')))
    ok('8h mã đơn chưa vận đơn nói rõ', /261201TESTAB05 — CHƯA GÓI · Shopee · chờ xử lý · chưa có mã vận đơn/.test(tra))
    ok('8i mã đơn ⇒ ghi kèm vận đơn', /500000000000000006 \(vận đơn 800000000006\) — đã gói · Minh/.test(tra), dong.find(d => d.includes('5000')))
    ok('8j đóng 2 lần ⇒ cảnh báo + người lần đầu', /SPXVN0000000009A — đã gói · Minh · 08:00 01\/12 · ⚠ đóng 2 lần \(lần đầu Lan 09:00 30\/11\)/.test(tra), dong.find(d => d.includes('0009A')))
    ok('8k ĐVVC lấy không nhật ký ghi giờ lấy', /GTEST004 — ĐVVC đã lấy lúc 09:15 01\/12 nhưng không có nhật ký đóng gói/.test(tra))
    ok('8l huỷ sau khi ĐVVC lấy', /SPXVN0000000007A — đơn đã huỷ sau khi ĐVVC lấy, chưa gói · Shopee/.test(tra))
    ok('8m mã không thấy ⇒ dặn kiểm lại mã', /❓ SPXVN0000000010A — chưa thấy đóng gói, Kengi cũng chưa có đơn mang mã này/.test(tra))
    ok('8n câu trả lời chạy lại vào máy ⇒ BỎ QUA (không vòng lặp)', laTinCuaMay(tra) && !quyetDinhKiem(tra).kiem)
    ok('8o một mã ⇒ dòng đầu trơn', soanTraLoi([kq[0]], 0, BAY_GIO).split('\n')[0] === DAU_TRA_LOI)
    ok('8p còn mã vượt trần ⇒ dòng cuối dặn gửi tiếp', /còn 7 mã chưa kiểm/.test(soanTraLoi([kq[0]], 7, BAY_GIO)))
    ok('8q đã gói MII có trạm', /GTEST008 — đã gói · Lan/.test(tra))
    ok('8r dòng "đã gói" của đơn huỷ có cả khi đã lấy ⇒ chờ hàng hoàn',
        /chờ hàng hoàn/.test(dongTraLoi({ ma: 'X', trangThai: 'da_goi_don_huy', lanDong: L, don: don('CANCELLED', U(2026, 11, 30)) }, BAY_GIO)))

    // Trần độ dài: 50 mã mỗi mã một dòng đủ ~4.000 ký tự — Zalo từ chối là cả nhóm không nhận được gì
    const maGia = (i: number) => `SPXVN${String(i).padStart(11, '0')}B`
    const goiDai = (i: number) => ({ ma: maGia(i), trangThai: 'da_goi' as const, lanDong: [{ nguoiDong: 'Nguyễn Thị Lan Anh', luc: U(2026, 12, 1, 3) }], don: don('PROCESSED') })
    const chuaDai = (i: number) => ({ ma: maGia(i), trangThai: 'chua_goi' as const, lanDong: [], don: gonDon({ status: 'READY_TO_SHIP', platform: 'shopee', trackingNumber: maGia(i), shipByDate: U(2026, 12, 2, 16, 59) }) })
    const ds50 = [...Array.from({ length: 45 }, (_, i) => goiDai(i)), ...Array.from({ length: 5 }, (_, i) => chuaDai(100 + i))]
    const tra50 = soanTraLoi(ds50, 3, BAY_GIO)
    const d50 = tra50.split('\n')
    ok(`8s 50 mã ⇒ câu trả lời ≤ ${TOI_DA_KY_TU} ký tự`, tra50.length <= TOI_DA_KY_TU, tra50.length)
    ok('8t dài ⇒ «đã gói» gộp MỘT dòng, đủ 45 mã', d50.filter(x => x.startsWith('✅')).length === 1 && ds50.slice(0, 45).every(k => tra50.includes(k.ma)), d50.filter(x => x.startsWith('✅')).map(x => x.length))
    ok('8u dài ⇒ 5 dòng CHƯA GÓI vẫn đủ chi tiết (hạn giao)', d50.filter(x => /^❌ .* — CHƯA GÓI · Shopee · chờ xử lý · hạn giao ĐVVC 23:59 02\/12$/.test(x)).length === 5)
    ok('8v dòng đầu vẫn đếm ĐỦ 50 mã', d50[0] === `${DAU_TRA_LOI} — 50 mã: 45 đã gói, 5 chưa gói`, d50[0])
    ok('8w vẫn giữ dòng dặn mã vượt trần', /còn 3 mã chưa kiểm/.test(d50[d50.length - 1]), d50[d50.length - 1])
    const ds50xau = Array.from({ length: 50 }, (_, i) => chuaDai(200 + i))
    const traXau = soanTraLoi(ds50xau, 0, BAY_GIO)
    const dXau = traXau.split('\n')
    const hien = dXau.filter(x => x.startsWith('❌')).length
    const baoCat = dXau.find(x => /^… còn \d+ dòng chưa hiện/.test(x))
    ok(`8x 50 mã CHƯA GÓI ⇒ vẫn ≤ ${TOI_DA_KY_TU} ký tự`, traXau.length <= TOI_DA_KY_TU, traXau.length)
    ok('8y cắt thì NÓI RÕ còn bao nhiêu dòng — hiện + còn = 50', !!baoCat && hien + Number(baoCat.match(/còn (\d+)/)![1]) === 50 && hien > 5, { hien, baoCat })
    ok('8z dòng đầu của tin bị cắt vẫn đếm 50 chưa gói', dXau[0] === `${DAU_TRA_LOI} — 50 mã: 50 chưa gói`, dXau[0])
    const ngan = soanTraLoi(ds50.slice(40, 47), 0, BAY_GIO)
    ok('8z2 ít mã ⇒ KHÔNG gộp (mỗi mã đã gói một dòng có người đóng)', ngan.split('\n').filter(x => x.startsWith('✅')).length === 5 && /Nguyễn Thị Lan Anh/.test(ngan))

    console.log('\n9. Trọn một lượt (n8n gửi nguyên item)')
    const g1 = giaSp({ don: DON, dong: DONG, nguoi: NGUOI })
    const r1 = await kiemTinNhan(g1.sp, { threadId: '1', type: 1, data: { content: 'check SPXVN0000000001A' } }, { bayGio: BAY_GIO })
    ok('9a kiem=true, 1 mã, câu trả lời có ✅', r1.kiem && r1.soMa === 1 && /✅ SPXVN0000000001A — đã gói · Lan · 15:05 29\/11/.test(r1.traLoi), r1.traLoi)
    ok('9b lanDong trả ISO (JSON được)', typeof r1.ketQua[0].lanDong[0].luc === 'string')
    const g2 = giaSp({ don: DON, dong: DONG, nguoi: NGUOI })
    const r2 = await kiemTinNhan(g2.sp, { data: { content: 'mọi người gói xong chưa' } })
    ok('9c tin không mã ⇒ kiem=false, KHÔNG đụng CSDL', !r2.kiem && r2.lyDo === 'tin không có mã vận đơn' && g2.nhatKy.length === 0, { r2, q: g2.nhatKy.length })
    const g3 = giaSp({ don: DON, dong: DONG, nguoi: NGUOI })
    const r3 = await kiemTinNhan(g3.sp, { data: { content: 'GABCDEFH xong rồi nha' } })
    ok('9d chỉ có chuỗi yếu không có trên Kengi ⇒ im, không trả lời', !r3.kiem && r3.traLoi === '' && /không có trên Kengi/.test(String(r3.lyDo)))
    const g4 = giaSp({ don: DON, dong: DONG, nguoi: NGUOI })
    const r4 = await kiemTinNhan(g4.sp, { data: { content: `${DAU_TRA_LOI}\n✅ SPXVN0000000001A — đã gói` } })
    ok('9e tin của máy ⇒ kiem=false, KHÔNG đụng CSDL', !r4.kiem && g4.nhatKy.length === 0)
    const g5 = giaSp({ don: DON, dong: DONG, nguoi: NGUOI })
    const r5 = await kiemTinNhan(g5.sp, { data: { content: 'SPXVN0000000001A' } }, { cheDo: 'check' })
    ok('9f chế độ check + mã trơn ⇒ im', !r5.kiem && g5.nhatKy.length === 0)

    console.log('\n10. Soát mã nguồn')
    const goc = path.resolve(__dirname, '..')
    const lib = fs.readFileSync(path.join(goc, 'src/lib/kiemGoiVanDon.ts'), 'utf8')
    ok('10a lõi CHỈ ĐỌC: không create/update/delete/upsert/$executeRaw', !/\.(create|createMany|update|updateMany|delete|deleteMany|upsert)\(|\$executeRaw/.test(lib))
    const route = fs.readFileSync(path.join(goc, 'src/routes/packingLogs.ts'), 'utf8')
    ok('10b GET /kiem-goi có đăng nhập + quyền', /router\.get\('\/kiem-goi', authMiddleware, requirePermission\(/.test(route))
    ok('10c POST /kiem-goi có đăng nhập + quyền', /router\.post\('\/kiem-goi', authMiddleware, requirePermission\(/.test(route))
    ok('10d log tuyến không in mã / nội dung tin', /\[kiem-goi\]/.test(route) && !/console\.log\([^)]*(noiDung|traLoi|ketQua\b)/.test(route))
    // Khoá CHỈ ĐỌC được POST tuyến này (phamViKhoaApi) — chỉ an toàn chừng nào handler không ghi gì
    const handler = route.slice(route.indexOf('async function kiemGoi('), route.indexOf("router.get('/kiem-goi'"))
    ok('10d2 handler kiemGoi CHỈ ĐỌC (khoá chỉ-đọc được POST vào đây)', handler.length > 200
        && !/\.(create|createMany|update|updateMany|delete|deleteMany|upsert)\(|\$executeRaw|\$transaction/.test(handler), handler.length)
    const idx = fs.readFileSync(path.join(goc, 'src/index.ts'), 'utf8')
    ok('10e router đóng gói vẫn gắn ở /api/packing-logs', /app\.use\('\/api\/packing-logs', packingLogRoutes\)/.test(idx))

    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exit(1)
}
main().catch(e => { console.error(e); process.exit(1) })
