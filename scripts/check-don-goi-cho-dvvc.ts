/**
 * Kiểm "GÕ TÊN ĐVVC ⇒ ĐƠN ĐÃ GÓI MÀ ĐVVC CHƯA LẤY" — npx tsx scripts/check-don-goi-cho-dvvc.ts
 *
 * Chủ shop 03/12/2026: "trong phần zalo check đơn thì sửa lại bên đvvc chỉ cần gõ tên đvvc thì hiện đơn nào đã đóng gói mà
 * chưa lấy". Lõi ở lib/donGoiChoDvvc.ts, đi chung tuyến POST /api/packing-logs/kiem-goi với bot kiểm mã. Sai ở đây là:
 *   - người giao hàng cho SPX thiếu kiện «Điểm nhận hàng» / «Tủ nhận hàng» (vận đơn SPXVN mà nhãn không ghi SPX);
 *   - đưa kiện của đơn ĐÃ HUỶ cho ĐVVC;
 *   - kể đơn ĐVVC đã lấy, hoặc đơn của ĐVVC khác;
 *   - bật cả danh sách vào nhóm chỉ vì ai đó nhắc chữ «spx» trong câu chuyện;
 *   - tự trả lời chính câu của mình; đưa email nhân viên vào nhóm; tin quá dài bị Zalo từ chối.
 * Prisma giả theo `select`. Mã chỉ là mã GIẢ (TEST…, 000…): repo công khai. Nhãn ĐVVC là nhãn thật đo trên prod 03/12/2026
 * (tên hãng vận chuyển, không phải dữ liệu khách).
 */
import fs from 'fs'
import path from 'path'
import {
    nhanTenDVVC, khoaDvvcLayHang, docDonChoDvvc, soanChoDvvc, kiemTin, TEN_GO, HUY_GOI_TRONG_GIO,
} from '../src/lib/donGoiChoDvvc'
import type { KetQuaChoDvvc, DonChoLay } from '../src/lib/donGoiChoDvvc'
import { khoaNhomDVVC, tenNhomDVVC } from '../src/lib/dvvc'
import { DAU_TRA_LOI, TOI_DA_KY_TU, laTinCuaMay, quyetDinhKiem } from '../src/lib/kiemGoiVanDon'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe)}` : ''}`) }
}
const U = (y: number, m: number, d: number, h = 0, mi = 0) => new Date(Date.UTC(y, m - 1, d, h, mi))
const BAY_GIO = U(2026, 12, 3, 8, 0)   // 15:00 VN 03/12/2026
const truocGio = (gio: number) => new Date(BAY_GIO.getTime() - gio * 3600_000)

// ─── Prisma giả: OR, {equals, mode}, {in}, {not: null}, {gte}, null; orderBy createdAt; take; CHỈ trả trường được select ───
function khop(row: any, where: any): boolean {
    if (!where) return true
    for (const [k, v] of Object.entries(where)) {
        if (k === 'OR') { if (!(v as any[]).some(w => khop(row, w))) return false; continue }
        const val = row[k]
        if (v === null) { if (val !== null && val !== undefined) return false; continue }
        if (v && typeof v === 'object' && !(v instanceof Date)) {
            const o = v as any
            for (const [op, x] of Object.entries(o)) {
                if (op === 'mode') continue
                if (op === 'equals') {
                    const a = String(val ?? ''), b = String(x)
                    if (o.mode === 'insensitive' ? a.toLowerCase() !== b.toLowerCase() : a !== b) return false
                } else if (op === 'in') { if (!(x as any[]).includes(val)) return false }
                else if (op === 'not') { if (x !== null) throw new Error('prisma giả: not lạ'); if (val === null || val === undefined) return false }
                else if (op === 'gte') { if (!(val instanceof Date) || val.getTime() < (x as Date).getTime()) return false }
                else throw new Error('prisma giả: điều kiện lạ ' + op)
            }
            continue
        }
        if (val !== v) return false
    }
    return true
}
function chon(row: any, select: any) {
    if (!select) return { ...row }
    const o: any = {}
    for (const k of Object.keys(select)) if (select[k]) {
        if (!(k in row)) throw new Error(`prisma giả: select trường không có "${k}"`)
        o[k] = row[k]
    }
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
        updateMany: async () => { throw new Error('GHI vào ' + ten) }, deleteMany: async () => { throw new Error('GHI vào ' + ten) },
    }
}
function giaSp(o: { don?: any[]; dong?: any[]; nguoi?: any[] } = {}) {
    const nhatKy: any[] = []
    const sp: any = {
        onlineOrder: bangGia(o.don || [], nhatKy, 'OnlineOrder'),
        packingLog: bangGia(o.dong || [], nhatKy, 'PackingLog'),
        user: bangGia(o.nguoi || [], nhatKy, 'User'),
        $executeRawUnsafe: async () => { throw new Error('GHI SQL') },
        $transaction: async () => { throw new Error('GIAO DỊCH') },
    }
    return { sp, nhatKy }
}

const NGUOI = [
    { id: 'u1', name: 'Lan', username: 'lan' },
    { id: 'u2', name: '', username: '' },                    // không tên ⇒ "nhân viên", KHÔNG lộ email lưu ở userName
    { id: 'u3', name: 'Minh', username: 'minh' },
    { id: 'u4', name: 'kho4@test.vn', username: 'kho4' },     // tên hiện = email ⇒ dùng tên đăng nhập
]
let soDon = 0
function don(o: any) {
    soDon++
    return {
        orderNumber: `SPE-TEST${String(soDon).padStart(4, '0')}`, externalOrderId: `TEST${String(soDon).padStart(4, '0')}`,
        platform: 'shopee', channelName: 'Shop A', status: 'PROCESSED', trackingNumber: null, shippingCarrier: 'SPX Express',
        shippedAt: null, shipByDate: null, createdAt: truocGio(30), updatedAt: truocGio(20), ...o,
    }
}
const DON = [
    don({ trackingNumber: 'SPXVN0000000001A' }),                                                    // A gói 2 giờ trước
    don({ trackingNumber: 'SPXVN0000000002A', shippingCarrier: 'Điểm nhận hàng' }),                 // B nhãn không ghi SPX
    don({ trackingNumber: 'SPXVN0000000003A' }),                                                    // C chưa gói
    don({ trackingNumber: 'SPXVN0000000004A', status: 'SHIPPED', shippedAt: truocGio(1) }),         // D ĐVVC đã lấy
    don({ trackingNumber: 'SPXVN0000000005A', status: 'CANCELLED', updatedAt: truocGio(5) }),        // E huỷ, gói 10 giờ trước
    don({ trackingNumber: 'SPXVN0000000006A', status: 'CANCELLED', updatedAt: truocGio(96) }),       // F huỷ, gói 5 ngày trước
    don({ platform: 'tiktok', status: 'AWAITING_COLLECTION', trackingNumber: 'VNTEST000000007', shippingCarrier: 'GHN' }), // G
    don({ platform: 'mii', trackingNumber: 'SPXVN0000000008A', shippingCarrier: 'Nhanh-SPX Express' }),   // H MII
    don({ status: 'READY_TO_SHIP', trackingNumber: null }),                                         // I chưa vận đơn
    don({ trackingNumber: 'SPXVN0000000010A', shipByDate: truocGio(7) }),                           // J gói 2 lần, quá hạn
    don({ platform: null, status: 'processing', trackingNumber: 'spxvn0000000011a', shippingCarrier: 'SPX Express' }), // K đơn tay chữ thường
    don({ trackingNumber: 'SPXVN0000000012A', status: 'IN_CANCEL', updatedAt: truocGio(1) }),       // L đang huỷ, gói 1 giờ trước
    don({ trackingNumber: 'SPXVN0000000013A', status: 'CANCELLED', updatedAt: truocGio(2), createdAt: truocGio(40) }), // M huỷ…
    don({ trackingNumber: 'SPXVN0000000013A', createdAt: truocGio(10) }),                           // …và đơn sống cùng vận đơn
    don({ trackingNumber: 'GTEST015', shippingCarrier: 'Giao Hàng Nhanh' }),                        // O GHN Shopee
    don({ trackingNumber: 'SPXVN0000000016A', shippingCarrier: 'Tủ nhận hàng - Viettel Smartbox' }), // P tủ Viettel, SPX lấy
    don({ trackingNumber: 'GTEST017', shippingCarrier: 'Nhanh' }),                                  // Q nhãn không rõ hãng
    don({ trackingNumber: 'SPXVN0000000018A', status: 'COMPLETED', shippedAt: truocGio(50) }),      // R đã giao xong
]
const DONG = [
    { orderCode: 'SPXVN0000000001A', userId: 'u1', userName: 'Lan', createdAt: truocGio(2) },
    { orderCode: 'SPXVN0000000002A', userId: 'u2', userName: 'nv2@test.vn', createdAt: truocGio(3) },
    { orderCode: 'SPXVN0000000004A', userId: 'u1', userName: 'Lan', createdAt: truocGio(4) },
    { orderCode: 'SPXVN0000000005A', userId: 'u3', userName: 'Minh', createdAt: truocGio(10) },
    { orderCode: 'SPXVN0000000006A', userId: 'u3', userName: 'Minh', createdAt: truocGio(120) },
    { orderCode: 'VNTEST000000007', userId: 'u1', userName: 'Lan', createdAt: truocGio(1) },
    { orderCode: 'SPXVN0000000008A', userId: 'u4', userName: 'kho4@test.vn', createdAt: truocGio(5) },
    { orderCode: 'SPXVN0000000010A', userId: 'u1', userName: 'Lan', createdAt: truocGio(26) },
    { orderCode: 'SPXVN0000000010A', userId: 'u3', userName: 'Minh', createdAt: truocGio(6) },
    { orderCode: 'SPXVN0000000011A', userId: 'u3', userName: 'Minh', createdAt: truocGio(8) },
    { orderCode: 'SPXVN0000000012A', userId: 'u1', userName: 'Lan', createdAt: truocGio(1) },
    { orderCode: 'SPXVN0000000013A', userId: 'u1', userName: 'Lan', createdAt: truocGio(3) },
    { orderCode: 'gtest015', userId: 'u3', userName: 'Minh', createdAt: truocGio(2) },
    { orderCode: 'SPXVN0000000016A', userId: 'u1', userName: 'Lan', createdAt: truocGio(4) },
    { orderCode: 'GTEST017', userId: 'u1', userName: 'Lan', createdAt: truocGio(4) },
    { orderCode: 'SPXVN0000000018A', userId: 'u1', userName: 'Lan', createdAt: truocGio(60) },
]

function gia(o: Partial<DonChoLay>): DonChoLay {
    return {
        vanDon: 'SPXVN0000000099A', maDon: 'TEST', san: 'Shopee', nhan: 'SPX Express', trangThai: 'PROCESSED', huy: false,
        hanGiao: null, goiLuc: truocGio(1), nguoiGoi: 'Lan', soLanGoi: 1, ...o,
    }
}
const kqGia = (o: Partial<KetQuaChoDvvc>): KetQuaChoDvvc => ({
    khoa: 'spx', ten: tenNhomDVVC('spx'), daGoi: [], huyDaGoi: [], chuaGoi: 0, coMii: false, chamTran: false, ...o,
})

async function main() {
    console.log('\n1. Nhận tên ĐVVC trong tin')
    const la = (s: string, k: string | null) => nhanTenDVVC(s) === k
    ok('1a «spx», «SPX», « Spx. », «SPX?» ⇒ spx', la('spx', 'spx') && la('SPX', 'spx') && la(' Spx. ', 'spx') && la('SPX?', 'spx'))
    ok('1b «SPX Express», «Shopee Express» ⇒ spx', la('SPX Express', 'spx') && la('shopee express', 'spx'))
    ok('1c chữ lệnh phía trước: «check spx», «kiểm spx», «Kiểm tra SPX», «đơn spx», «ds spx»',
        la('check spx', 'spx') && la('kiểm spx', 'spx') && la('Kiểm tra SPX', 'spx') && la('đơn spx', 'spx') && la('ds spx', 'spx'))
    ok('1d đuôi hỏi: «spx lấy chưa», «SPX chưa lấy?», «ghn chờ lấy», «spx đã gói»',
        la('spx lấy chưa', 'spx') && la('SPX chưa lấy?', 'spx') && la('ghn chờ lấy', 'ghn') && la('spx đã gói', 'spx'))
    ok('1e «ghn», «GHN», «Giao Hàng Nhanh», «giao hang nhanh» ⇒ ghn',
        la('ghn', 'ghn') && la('GHN', 'ghn') && la('Giao Hàng Nhanh', 'ghn') && la('giao hang nhanh', 'ghn'))
    ok('1f gõ kiểu tổ hợp (NFD) vẫn nhận', la('Giao Hàng Nhanh'.normalize('NFD'), 'ghn') && la('Bưu điện'.normalize('NFD'), 'vnpost'))
    ok('1g «J&T», «j & t», «JT», «J&T Express» ⇒ jt', la('J&T', 'jt') && la('j & t', 'jt') && la('JT', 'jt') && la('J&T Express', 'jt'))
    ok('1h «Viettel Post», «vtp», «viettel» ⇒ vtp; «bưu điện», «VNPost» ⇒ vnpost; «GHTK», «giao hàng tiết kiệm» ⇒ ghtk',
        la('Viettel Post', 'vtp') && la('vtp', 'vtp') && la('viettel', 'vtp') && la('bưu điện', 'vnpost') && la('VNPost', 'vnpost')
        && la('GHTK', 'ghtk') && la('giao hàng tiết kiệm', 'ghtk'))
    ok('1i có emoji / dấu câu bao quanh vẫn nhận', la('spx 🙏', 'spx') && la('"ghn"', 'ghn') && la('…J&T!!', 'jt'))
    ok('1j câu chuyện có nhắc tên ĐVVC ⇒ KHÔNG phải lệnh',
        la('spx tới rồi nè', null) && la('hôm nay spx lấy mấy giờ', null) && la('ghn hôm nay không tới', null) && la('spx ghn', null)
        && la('spx\nghn', null) && la('spx xong chưa mọi người ơi', null))
    ok('1k mã vận đơn, tin thường, tin rỗng ⇒ null',
        la('SPXVN0000000001A', null) && la('ok', null) && la('', null) && la('   ', null) && la('checklist', null) && la('best seller', null))
    ok('1l lệnh của nhánh khác («link spx», «khieunai spx») ⇒ null', la('link spx', null) && la('khieunai spx', null))
    ok('1m tin dài > 60 ký tự ⇒ null ngay (không phải gõ tên); đệm ngắn vẫn nhận', la('spx' + ' '.repeat(70), null) && la('   spx   ', 'spx'))
    const khoaBang = Object.keys(TEN_GO)
    ok('1n mọi khoá gõ đều là nhóm CÓ THẬT của lib/dvvc (không lệch bảng)', khoaBang.every(k => tenNhomDVVC(k) !== k), khoaBang.filter(k => tenNhomDVVC(k) === k))
    const lech = Object.entries(TEN_GO).flatMap(([k, ds]) => ds.filter(t => nhanTenDVVC(t) !== k).map(t => `${t}→${nhanTenDVVC(t)}`))
    ok('1o mọi tên trong bảng gõ đều nhận về đúng khoá', lech.length === 0, lech)
    const tenNhom = Object.keys(TEN_GO).filter(k => nhanTenDVVC(tenNhomDVVC(k)) !== k && !/\(/.test(tenNhomDVVC(k)))
    ok('1p tên hiển thị không ngoặc (Viettel Post, J&T Express…) gõ lại được', tenNhom.length === 0, tenNhom)

    console.log('\n2. ĐVVC tới lấy kiện (nhãn thô đo prod 03/12/2026)')
    const lay = (vd: string, nhan: string) => khoaDvvcLayHang(vd, nhan)
    ok('2a SPXVN + «SPX Express» ⇒ spx', lay('SPXVN0000000001A', 'SPX Express') === 'spx')
    ok('2b SPXVN + «Điểm nhận hàng» ⇒ spx (nhãn một mình thì đứng riêng)', lay('SPXVN0000000001A', 'Điểm nhận hàng') === 'spx' && khoaNhomDVVC('Điểm nhận hàng') === 'tho:Điểm nhận hàng')
    ok('2c SPXVN + «Tủ nhận hàng - Viettel Smartbox» ⇒ spx (nhãn một mình bị gom vào Viettel)',
        lay('SPXVN0000000001A', 'Tủ nhận hàng - Viettel Smartbox') === 'spx' && khoaNhomDVVC('Tủ nhận hàng - Viettel Smartbox') === 'vtp')
    ok('2d MII «Nhanh-SPX Express» ⇒ spx', lay('SPXVN0000000001A', 'Nhanh-SPX Express') === 'spx' && khoaNhomDVVC('Nhanh-SPX Express') === 'spx')
    ok('2e GHN ba tên của Shopee + hai tên của MII ⇒ ghn',
        ['Giao Hàng Nhanh', 'GHN - Hàng Cồng Kềnh', 'Nhanh-Giao Hàng Nhanh', 'Hàng Cồng Kềnh-GHN - Hàng Cồng Kềnh'].every(n => lay('GTEST001', n) === 'ghn'))
    ok('2f TikTok «GHN» vận đơn VN… ⇒ ghn; «J&T Express» 12 số ⇒ jt', lay('VNTEST000000001', 'GHN') === 'ghn' && lay('800000000001', 'J&T Express') === 'jt')
    ok('2g «VTP - Hàng Cồng Kềnh», «Viettel Post» ⇒ vtp; «VNP - Hàng Cồng Kềnh» ⇒ vnpost',
        lay('TESTTEST0000000000000001', 'VTP - Hàng Cồng Kềnh') === 'vtp' && lay('TESTTEST0000000000000002', 'Viettel Post') === 'vtp'
        && lay('TEST000000001', 'VNP - Hàng Cồng Kềnh') === 'vnpost')
    ok('2h nhãn «Nhanh» (không tên hãng) + vận đơn G… ⇒ KHÔNG đoán GHN', lay('GTEST001', 'Nhanh') === 'tho:Nhanh')
    ok('2i vận đơn chữ thường spxvn… vẫn là spx', lay('spxvn0000000001a', 'Điểm nhận hàng') === 'spx')
    ok('2j thêm GHTK không làm lệch nhóm GHN / SPX', khoaNhomDVVC('GHTK') === 'ghtk' && khoaNhomDVVC('Giao Hàng Tiết Kiệm') === 'ghtk'
        && khoaNhomDVVC('Giao Hàng Nhanh') === 'ghn' && khoaNhomDVVC('GHN') === 'ghn' && khoaNhomDVVC('SPX Express') === 'spx')

    console.log('\n3. Đọc CSDL (Prisma giả) — SPX')
    const g = giaSp({ don: DON, dong: DONG, nguoi: NGUOI })
    const kq = await docDonChoDvvc(g.sp, 'spx', { bayGio: BAY_GIO })
    const vd = (ds: DonChoLay[]) => ds.map(d => d.vanDon)
    ok('3a đã gói chờ lấy = A, B, H, J, K, P + đơn sống của vận đơn 13 — gói sớm nhất trước, cùng giờ thì theo mã',
        JSON.stringify(vd(kq.daGoi)) === JSON.stringify(['SPXVN0000000010A', 'SPXVN0000000011A', 'SPXVN0000000008A', 'SPXVN0000000016A',
            'SPXVN0000000002A', 'SPXVN0000000013A', 'SPXVN0000000001A']), vd(kq.daGoi))
    ok('3b «Điểm nhận hàng» / «Tủ nhận hàng» có vận đơn SPXVN nằm trong danh sách SPX', vd(kq.daGoi).includes('SPXVN0000000002A') && vd(kq.daGoi).includes('SPXVN0000000016A'))
    ok('3c ĐVVC đã lấy (SHIPPED, COMPLETED) KHÔNG có', !vd(kq.daGoi).includes('SPXVN0000000004A') && !vd(kq.daGoi).includes('SPXVN0000000018A'))
    ok('3d đơn GHN / nhãn không rõ hãng KHÔNG lẫn vào SPX', !vd(kq.daGoi).some(x => /^(GTEST|VNTEST)/.test(x)))
    ok('3e huỷ mà đã gói trong 72 giờ = E (đã huỷ) + L (đang huỷ); F gói 5 ngày trước thì thôi',
        JSON.stringify(vd(kq.huyDaGoi)) === JSON.stringify(['SPXVN0000000005A', 'SPXVN0000000012A']), vd(kq.huyDaGoi))
    ok('3f vận đơn có cả đơn huỷ lẫn đơn sống ⇒ kiện là của đơn sống, KHÔNG báo huỷ', !vd(kq.huyDaGoi).includes('SPXVN0000000013A') && vd(kq.daGoi).includes('SPXVN0000000013A'))
    ok('3g chưa gói = 1 (C); đơn chưa có vận đơn không tính', kq.chuaGoi === 1, kq.chuaGoi)
    ok('3h có đơn MII ⇒ coMii', kq.coMii)
    const J = kq.daGoi.find(d => d.vanDon === 'SPXVN0000000010A')!
    ok('3i gói 2 lần ⇒ soLanGoi 2, người + giờ của lần ĐẦU', J.soLanGoi === 2 && J.nguoiGoi === 'Lan' && J.goiLuc.getTime() === truocGio(26).getTime(), J)
    ok('3j người không tên ⇒ "nhân viên"; tên = email ⇒ tên đăng nhập',
        kq.daGoi.find(d => d.vanDon === 'SPXVN0000000002A')?.nguoiGoi === 'nhân viên' && kq.daGoi.find(d => d.vanDon === 'SPXVN0000000008A')?.nguoiGoi === 'kho4')
    ok('3k đơn tay trạng thái chữ thường + vận đơn chữ thường vẫn khớp nhật ký', kq.daGoi.find(d => d.vanDon === 'SPXVN0000000011A')?.san === 'đơn tay')
    const truyVan = g.nhatKy.map(n => n.bang).join()
    ok('3l câu hỏi tuần tự: đơn chờ → đơn huỷ → nhật ký → tên', truyVan === 'OnlineOrder,OnlineOrder,PackingLog,User', truyVan)
    const dkNhatKy = g.nhatKy.filter(n => n.bang === 'PackingLog')
    ok('3m tra nhật ký không phân biệt hoa thường', dkNhatKy.every(n => n.where.OR.every((w: any) => w.orderCode.mode === 'insensitive')))
    ok('3n đơn chờ lấy hỏi cả trạng thái chữ thường', g.nhatKy[0].where.status.in.includes('processing') && g.nhatKy[0].where.status.in.includes('PROCESSED'))

    console.log('\n4. Đọc CSDL — GHN, ĐVVC không có đơn')
    const g2 = giaSp({ don: DON, dong: DONG, nguoi: NGUOI })
    const kq2 = await docDonChoDvvc(g2.sp, 'ghn', { bayGio: BAY_GIO })
    ok('4a GHN = TikTok VN… + Shopee GTEST015 (nhật ký chữ thường)', JSON.stringify(vd(kq2.daGoi).sort()) === JSON.stringify(['GTEST015', 'VNTEST000000007']), vd(kq2.daGoi))
    ok('4b GHN không có đơn huỷ / MII / chưa gói', kq2.huyDaGoi.length === 0 && !kq2.coMii && kq2.chuaGoi === 0)
    const g3 = giaSp({ don: DON, dong: DONG, nguoi: NGUOI })
    const kq3 = await docDonChoDvvc(g3.sp, 'ninja', { bayGio: BAY_GIO })
    ok('4c ĐVVC không có đơn nào ⇒ rỗng, KHÔNG hỏi nhật ký / tên', kq3.daGoi.length === 0 && g3.nhatKy.map(n => n.bang).join() === 'OnlineOrder,OnlineOrder')

    console.log('\n5. Câu trả lời vào nhóm')
    const tra = soanChoDvvc(kq, BAY_GIO)
    const dong = tra.split('\n')
    ok('5a dòng đầu = DAU_TRA_LOI + tên ĐVVC + đếm', dong[0] === `${DAU_TRA_LOI} — SPX Express (Shopee): 7 đơn đã gói, ĐVVC chưa lấy`, dong[0])
    ok('5b câu trả lời quay lại máy ⇒ BỎ QUA (không vòng lặp)', laTinCuaMay(tra) && !quyetDinhKiem(tra).kiem && nhanTenDVVC(tra) === null)
    const iHuy = dong.findIndex(d => d.startsWith('⚠️'))
    const iGoi = dong.findIndex(d => d.startsWith('📦 SPXVN'))
    ok('5c cảnh báo đơn HUỶ mà đã gói nằm TRƯỚC danh sách giao', iHuy === 1 && iGoi > iHuy + kq.huyDaGoi.length, { iHuy, iGoi })
    ok(`5d dòng cảnh báo nói rõ ${HUY_GOI_TRONG_GIO} giờ + rút ra, đừng giao`, /^⚠️ 2 đơn ĐÃ HUỶ mà đã gói \(72 giờ qua\) — rút ra, ĐỪNG giao:$/.test(dong[1]), dong[1])
    ok('5e đã huỷ / đang huỷ ghi đúng (giờ gói theo giờ VN)', /🚫 SPXVN0000000005A — Shopee · đã huỷ · gói 05:00 03\/12 · Minh/.test(tra) && /🚫 SPXVN0000000012A — Shopee · đang huỷ · gói 14:00 03\/12 · Lan/.test(tra), dong.filter(d => d.startsWith('🚫')))
    ok('5f dòng đã gói: vận đơn · sàn · giờ gói (giờ VN) · người', /^📦 SPXVN0000000001A — Shopee · gói 13:00 03\/12 · Lan$/m.test(tra), dong.find(d => d.includes('0001A')))
    ok('5g đóng 2 lần + quá hạn giao đều cảnh báo', /📦 SPXVN0000000010A — Shopee · gói 13:00 02\/12 · Lan · ⚠ đóng 2 lần · ⚠ quá hạn giao \(trễ 7 giờ\)/.test(tra), dong.find(d => d.includes('0010A')))
    ok('5h dòng chưa gói đếm đúng', dong.includes('❌ Còn 1 đơn SPX Express (Shopee) đã có vận đơn mà CHƯA GÓI.'), dong.filter(d => d.startsWith('❌')))
    ok('5i có đơn MII ⇒ dặn trạng thái MII cập nhật chậm', /ℹ️ Đơn Shopee MII: «ĐVVC đã lấy» theo tệp S-Retail/.test(tra))
    ok('5j KHÔNG có email nào trong câu gửi nhóm', !/@/.test(tra), tra)
    ok(`5k ≤ ${TOI_DA_KY_TU} ký tự`, tra.length <= TOI_DA_KY_TU, tra.length)
    const rong = soanChoDvvc(kqGia({}), BAY_GIO)
    ok('5l không có đơn ⇒ MỘT dòng nói rõ (không im)', rong === `${DAU_TRA_LOI} — SPX Express (Shopee): không có đơn nào đã gói mà ĐVVC chưa lấy`, rong)
    const chiChuaGoi = soanChoDvvc(kqGia({ chuaGoi: 60 }), BAY_GIO)
    ok('5m không có đơn đã gói mà còn đơn chưa gói ⇒ vẫn báo số chưa gói', /không có đơn nào đã gói/.test(chiChuaGoi) && /Còn 60 đơn SPX Express \(Shopee\) đã có vận đơn mà CHƯA GÓI/.test(chiChuaGoi))
    const traGhn = soanChoDvvc(kq2, BAY_GIO)
    ok('5n GHN không có dòng MII / huỷ', !/MII/.test(traGhn) && !/HUỶ/.test(traGhn) && /GHN \(Giao Hàng Nhanh\): 2 đơn đã gói/.test(traGhn), traGhn)

    // Ngày đông đơn: 150 kiện SPX chờ lấy — mỗi kiện một dòng ~60 ký tự là 9.000 ký tự, Zalo từ chối thì cả nhóm không nhận được gì
    const maGia = (i: number) => `SPXVN${String(i).padStart(11, '0')}C`
    const nhieu = Array.from({ length: 150 }, (_, i) => gia({ vanDon: maGia(i), goiLuc: truocGio(5 - i / 100), nguoiGoi: 'Nguyễn Thị Lan Anh' }))
    nhieu[3] = { ...nhieu[3], soLanGoi: 2 }
    nhieu[7] = { ...nhieu[7], hanGiao: truocGio(2) }
    const traDai = soanChoDvvc(kqGia({ daGoi: nhieu, huyDaGoi: [gia({ vanDon: maGia(900), trangThai: 'CANCELLED', huy: true })], chuaGoi: 12 }), BAY_GIO)
    const dDai = traDai.split('\n')
    ok(`5o 150 kiện ⇒ ≤ ${TOI_DA_KY_TU} ký tự`, traDai.length <= TOI_DA_KY_TU, traDai.length)
    ok('5p dòng đầu vẫn đếm ĐỦ 150', dDai[0] === `${DAU_TRA_LOI} — SPX Express (Shopee): 150 đơn đã gói, ĐVVC chưa lấy`, dDai[0])
    ok('5q đơn huỷ vẫn đủ dòng chi tiết', dDai.some(d => d.startsWith(`🚫 ${maGia(900)} — Shopee · đã huỷ`)))
    ok('5r đơn cần chú ý (đóng 2 lần, quá hạn) giữ dòng riêng', dDai.some(d => d.startsWith(`📦 ${maGia(3)} —`) && /đóng 2 lần/.test(d)) && dDai.some(d => d.startsWith(`📦 ${maGia(7)} —`) && /quá hạn giao/.test(d)))
    const dongGop = dDai.find(d => /^📦 148 mã khác: /.test(d))
    const hienGop = dongGop ? (dongGop.match(/SPXVN\d{11}C/g) || []).length : 0
    const conGop = dongGop ? Number((dongGop.match(/\(\+(\d+) mã\)$/) || [, '0'])[1]) : -1
    ok('5s 148 kiện còn lại gộp MỘT dòng; cắt thì NÓI RÕ «+N mã» — hiện + còn = 148', !!dongGop && hienGop + conGop === 148, { hienGop, conGop })
    ok('5t vẫn giữ dòng chưa gói', dDai.includes('❌ Còn 12 đơn SPX Express (Shopee) đã có vận đơn mà CHƯA GÓI.'))
    // Tệ nhất: 80 kiện huỷ + 300 kiện chờ lấy, ai cũng quá hạn ⇒ gộp hết thành dòng mã
    const xau = Array.from({ length: 300 }, (_, i) => gia({ vanDon: maGia(i), hanGiao: truocGio(30), goiLuc: truocGio(40) }))
    const huyXau = Array.from({ length: 80 }, (_, i) => gia({ vanDon: maGia(1000 + i), trangThai: 'CANCELLED', huy: true }))
    const traXau = soanChoDvvc(kqGia({ daGoi: xau, huyDaGoi: huyXau, chuaGoi: 5, coMii: true, chamTran: true }), BAY_GIO)
    const dXau = traXau.split('\n')
    ok(`5u tệ nhất vẫn ≤ ${TOI_DA_KY_TU} ký tự`, traXau.length <= TOI_DA_KY_TU, traXau.length)
    ok('5v dòng đầu + dòng cảnh báo huỷ vẫn đếm ĐỦ', dXau[0].endsWith('300 đơn đã gói, ĐVVC chưa lấy') && dXau[1].startsWith('⚠️ 80 đơn ĐÃ HUỶ'), dXau.slice(0, 2))
    ok('5w gộp thì nói rõ còn bao nhiêu mã', dXau.filter(d => /\(\+\d+ mã\)$/.test(d)).length === 2, dXau.map(d => d.slice(-20)))
    ok('5x chạm trần đọc ⇒ NÓI RA', /mỗi lượt đọc tối đa 2000 đơn chờ lấy — còn đơn chưa xét/.test(traXau))

    console.log('\n6. Trọn một lượt (tuyến kiem-goi, n8n gửi nguyên item)')
    const g6 = giaSp({ don: DON, dong: DONG, nguoi: NGUOI })
    const r6 = await kiemTin(g6.sp, { threadId: '1', type: 1, data: { content: 'SPX' } }, { bayGio: BAY_GIO })
    ok('6a «SPX» ⇒ kiem=true, traLoi có danh sách, data.dvvc đếm', r6.kiem && r6.traLoi.startsWith(`${DAU_TRA_LOI} — SPX Express`) && r6.dvvc?.khoa === 'spx'
        && r6.dvvc.daGoi === 7 && r6.dvvc.huyDaGoi === 2 && r6.dvvc.chuaGoi === 1, r6.dvvc && { ...r6.dvvc, ds: undefined, huy: undefined })
    ok('6b ngày giờ trả ISO (JSON được)', typeof r6.dvvc?.ds[0].goiLuc === 'string' && r6.dvvc.ds.some(d => typeof d.hanGiao === 'string'))
    ok('6c giữ khuôn KetQuaKiem cho n8n cũ (soMa, tong, ketQua)', r6.soMa === 0 && Array.isArray(r6.ketQua) && r6.tong.daGoi === 0)
    const g7 = giaSp({ don: DON, dong: DONG, nguoi: NGUOI })
    const r7 = await kiemTin(g7.sp, { data: { content: 'spx lấy chưa' } }, { cheDo: 'check', bayGio: BAY_GIO })
    ok('6d chế độ «check» vẫn nhận tên ĐVVC', r7.kiem && r7.dvvc?.khoa === 'spx')
    const g8 = giaSp({ don: DON, dong: DONG, nguoi: NGUOI })
    const r8 = await kiemTin(g8.sp, { data: { content: 'check SPXVN0000000001A' } }, { bayGio: BAY_GIO })
    ok('6e tin có mã ⇒ đi đường kiểm mã như cũ', r8.kiem && r8.soMa === 1 && !r8.dvvc && /✅ SPXVN0000000001A — đã gói · Lan/.test(r8.traLoi), r8.traLoi)
    const g9 = giaSp({ don: DON, dong: DONG, nguoi: NGUOI })
    const r9 = await kiemTin(g9.sp, { data: { content: 'spx tới rồi nè' } }, { bayGio: BAY_GIO })
    ok('6f câu chuyện nhắc «spx» ⇒ im, KHÔNG đụng CSDL', !r9.kiem && !r9.dvvc && g9.nhatKy.length === 0, { r9, q: g9.nhatKy.length })
    const g10 = giaSp({ don: DON, dong: DONG, nguoi: NGUOI })
    const r10 = await kiemTin(g10.sp, { data: { content: r6.traLoi } }, { bayGio: BAY_GIO })
    ok('6g câu trả lời ĐVVC của máy quay lại ⇒ im, KHÔNG đụng CSDL', !r10.kiem && g10.nhatKy.length === 0)
    const g11 = giaSp({ don: DON, dong: DONG, nguoi: NGUOI })
    const r11 = await kiemTin(g11.sp, { noiDung: 'ghtk' }, { bayGio: BAY_GIO })
    ok('6h ĐVVC không có đơn ⇒ vẫn trả lời một dòng (không im)', r11.kiem && /GHTK \(Giao Hàng Tiết Kiệm\): không có đơn nào đã gói mà ĐVVC chưa lấy/.test(r11.traLoi), r11.traLoi)

    console.log('\n7. Soát mã nguồn')
    const goc = path.resolve(__dirname, '..')
    const lib = fs.readFileSync(path.join(goc, 'src/lib/donGoiChoDvvc.ts'), 'utf8')
    ok('7a lõi CHỈ ĐỌC: không create/update/delete/upsert/$executeRaw/$transaction', !/\.(create|createMany|update|updateMany|delete|deleteMany|upsert)\(|\$executeRaw|\$transaction/.test(lib))
    ok('7b lõi không console.log (mã vận đơn không vào log)', !/console\.(log|info|warn)\(/.test(lib))
    const route = fs.readFileSync(path.join(goc, 'src/routes/packingLogs.ts'), 'utf8')
    ok('7c tuyến kiem-goi đi qua kiemTin (một cửa: tên ĐVVC + kiểm mã)', /await kiemTin\(prisma, than, \{ cheDo \}\)/.test(route) && /from '\.\.\/lib\/donGoiChoDvvc'/.test(route))
    ok('7d log ĐVVC chỉ in khoá + số đếm', /\[kiem-goi\] \$\{dv\s*\n?\s*\? `ĐVVC \$\{dv\.khoa\}: \$\{dv\.daGoi\} đã gói chờ lấy/.test(route) && !/console\.log\([^)]*(noiDung|traLoi|\.ds\b|\.huy\b)/.test(route))

    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exit(1)
}
main().catch(e => { console.error(e); process.exit(1) })
