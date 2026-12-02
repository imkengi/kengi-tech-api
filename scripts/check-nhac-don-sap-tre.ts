/**
 * Kiểm "NHẮC ĐƠN SẮP TRỄ HẠN GIAO" vào nhóm Zalo đóng gói — npx tsx scripts/check-nhac-don-sap-tre.ts
 *
 * Chủ shop duyệt «làm 1 2 3» (02/12/2026, mục 3a). Lõi ở lib/nhacDonSapTre.ts, tuyến GET /api/packing-logs/sap-tre.
 * Sai ở đây là nói láo vào nhóm đóng gói:
 *   - nhắc đơn ĐVVC đã lấy / đơn đã huỷ;
 *   - báo "chưa gói" một đơn đã gói (nhật ký lưu mã vận đơn khác chữ hoa / thường);
 *   - gọi đơn chưa có vận đơn là "chưa gói" (người gói chưa làm gì được với nó);
 *   - đoán hạn cho đơn không có hạn (TikTok);
 *   - tin dài quá bị Zalo từ chối, hoặc cắt âm thầm;
 *   - bot kiểm gói tự kiểm lại tin nhắc (vòng lặp);
 *   - ghi vào CSDL.
 * Prisma giả theo `select`. Mã chỉ là mã GIẢ (TEST…): repo công khai.
 */
import fs from 'fs'
import path from 'path'
import {
    cuoiNgayVN, mocCuoi, xepViec, khoangCach, gonDonNhac, demNhac, laCoViec, soanNhac, docDonSapTre,
    DAU_NHAC_HAN_GIAO, QUA_HAN_TOI_DA_GIO, TRAN_DON, GIO_TOI_TOI_DA,
} from '../src/lib/nhacDonSapTre'
import { laTinCuaMay, quyetDinhKiem, TOI_DA_KY_TU } from '../src/lib/kiemGoiVanDon'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe)}` : ''}`) }
}
const U = (y: number, m: number, d: number, h = 0, mi = 0, s = 0) => new Date(Date.UTC(y, m - 1, d, h, mi, s))
const GIO = 3600_000
const BAY_GIO = U(2026, 12, 2, 5, 0)               // 12:00 VN 02/12/2026
const HAN_HOM_NAY = U(2026, 12, 2, 16, 59, 59)     // 23:59:59 VN 02/12 — hạn Shopee điển hình
const HAN_MAI = U(2026, 12, 3, 16, 59, 59)         // 23:59:59 VN 03/12

// ─── Prisma giả: where (OR, null, equals/mode, in, gte/lte/lt/gt), orderBy, take, count; CHỈ trả trường được select ───
function khop(row: any, where: any): boolean {
    if (!where) return true
    for (const [k, v] of Object.entries(where)) {
        if (k === 'OR') { if (!(v as any[]).some(w => khop(row, w))) return false; continue }
        const val = row[k]
        if (v === null) { if (val != null) return false; continue }
        if (v instanceof Date) { if (!(val instanceof Date) || val.getTime() !== v.getTime()) return false; continue }
        if (typeof v === 'object') {
            const o = v as any
            for (const [op, x] of Object.entries(o)) {
                if (op === 'mode') continue
                if (op === 'equals') {
                    const a = String(val ?? ''), b = String(x)
                    if (o.mode === 'insensitive' ? a.toLowerCase() !== b.toLowerCase() : a !== b) return false
                    continue
                }
                if (op === 'in') { if (!(x as any[]).includes(val)) return false; continue }
                if (op === 'gte' || op === 'lte' || op === 'lt' || op === 'gt') {
                    if (val == null) return false
                    const a = new Date(val).getTime(), b = new Date(x as any).getTime()
                    if ((op === 'gte' && !(a >= b)) || (op === 'lte' && !(a <= b)) || (op === 'lt' && !(a < b)) || (op === 'gt' && !(a > b))) return false
                    continue
                }
                throw new Error('prisma giả: toán tử lạ ' + op)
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
    for (const k of Object.keys(select)) if (select[k]) o[k] = row[k]
    return o
}
function bangGia(rows: any[], nhatKy: any[], ten: string) {
    const ghi = async () => { throw new Error('GHI vào ' + ten) }
    return {
        findMany: async (a: any = {}) => {
            nhatKy.push({ bang: ten, lenh: 'findMany', ...a })
            let r = rows.filter(x => khop(x, a.where))
            const [[truong, chieu] = []] = Object.entries(a.orderBy || {}) as any
            if (truong) r = [...r].sort((x, y) => (chieu === 'asc' ? 1 : -1) * (new Date(x[truong]).getTime() - new Date(y[truong]).getTime()))
            if (a.take) r = r.slice(0, a.take)
            return r.map(x => chon(x, a.select))
        },
        count: async (a: any = {}) => { nhatKy.push({ bang: ten, lenh: 'count', ...a }); return rows.filter(x => khop(x, a.where)).length },
        create: ghi, createMany: ghi, update: ghi, updateMany: ghi, upsert: ghi, delete: ghi, deleteMany: ghi,
    }
}
function giaSp(o: { don?: any[]; dong?: any[] } = {}) {
    const nhatKy: any[] = []
    const sp: any = {
        onlineOrder: bangGia(o.don || [], nhatKy, 'OnlineOrder'),
        packingLog: bangGia(o.dong || [], nhatKy, 'PackingLog'),
        $executeRawUnsafe: async () => { throw new Error('GHI SQL') },
        $executeRaw: async () => { throw new Error('GHI SQL') },
    }
    return { sp, nhatKy }
}
let soDon = 0
const don = (x: any) => ({
    orderNumber: `SPE-TESTSN${++soDon}`, externalOrderId: `TESTSN${soDon}`, platform: 'shopee', channelName: 'Gian A',
    status: 'PROCESSED', trackingNumber: null, shippedAt: null, shipByDate: HAN_HOM_NAY, createdAt: U(2026, 12, 1, 9), ...x,
})

// Mỗi đơn một tình huống
const D_CHUA_VD_A = don({ status: 'READY_TO_SHIP' })
const D_CHUA_VD_B = don({ status: 'READY_TO_SHIP', channelName: 'Gian B' })
const D_CHUA_GOI = don({ trackingNumber: 'TESTVD001' })
const D_DA_GOI = don({ trackingNumber: 'TESTVD002' })
const D_QH_CHUA_GOI = don({ trackingNumber: 'TESTVD003', shipByDate: new Date(BAY_GIO.getTime() - 5 * GIO) })
const D_QH_DA_GOI_MII = don({ platform: 'mii', channelName: 'Shopee MII', trackingNumber: 'TESTVD004', shipByDate: new Date(BAY_GIO.getTime() - 2 * GIO) })
const D_QH_CHUA_VD = don({ status: 'READY_TO_SHIP', externalOrderId: 'TESTSNQH', shipByDate: new Date(BAY_GIO.getTime() - 1 * GIO) })
const D_QH_CU = don({ trackingNumber: 'TESTVD005', shipByDate: new Date(BAY_GIO.getTime() - 100 * GIO) })
const D_QH_RAT_CU = don({ trackingNumber: 'TESTVD010', shipByDate: new Date(BAY_GIO.getTime() - 40 * 24 * GIO) })
const D_MAI = don({ trackingNumber: 'TESTVD006', shipByDate: HAN_MAI })
const D_DA_LAY = don({ trackingNumber: 'TESTVD007', shippedAt: U(2026, 12, 2, 3) })
const D_HUY = don({ trackingNumber: 'TESTVD008', status: 'CANCELLED' })
const D_TAY = don({ platform: 'web', channelName: '', status: 'processing', trackingNumber: 'TESTVD009' })
const D_TT_KHONG_HAN = don({ platform: 'tiktok', channelName: 'Gian TT', status: 'AWAITING_SHIPMENT', shipByDate: null, createdAt: U(2026, 12, 1, 9) })
const D_TT_CU = don({ platform: 'tiktok', channelName: 'Gian TT', status: 'AWAITING_SHIPMENT', shipByDate: null, createdAt: U(2026, 11, 20, 9) })
const D_TT_CO_HAN = don({ platform: 'tiktok', channelName: 'Gian TT', status: 'AWAITING_SHIPMENT' })
const D_UNPAID = don({ status: 'UNPAID' })
const TAT_CA = [D_CHUA_VD_A, D_CHUA_VD_B, D_CHUA_GOI, D_DA_GOI, D_QH_CHUA_GOI, D_QH_DA_GOI_MII, D_QH_CHUA_VD, D_QH_CU, D_QH_RAT_CU,
    D_MAI, D_DA_LAY, D_HUY, D_TAY, D_TT_KHONG_HAN, D_TT_CU, D_TT_CO_HAN, D_UNPAID]
const NHAT_KY = [
    { orderCode: 'testvd002', userId: 'u1', userName: 'nv@example.com', createdAt: U(2026, 12, 2, 3) },   // chữ thường vẫn khớp
    { orderCode: 'TESTVD004', userId: 'u1', userName: 'An', createdAt: U(2026, 12, 2, 2) },
    { orderCode: 'TESTVD004', userId: 'u1', userName: 'An', createdAt: U(2026, 12, 2, 1) },                // lần SỚM nhất thắng
    { orderCode: 'TESTVD999', userId: 'u1', userName: 'An', createdAt: U(2026, 12, 2, 1) },
]

async function main() {
    console.log('\n[1] Mốc giờ VN')
    ok('12:00 VN ⇒ hết ngày là 23:59:59.999 VN cùng ngày', cuoiNgayVN(BAY_GIO).toISOString() === '2026-12-02T16:59:59.999Z', cuoiNgayVN(BAY_GIO))
    ok('23:30 VN ⇒ vẫn ngày đó', cuoiNgayVN(U(2026, 12, 2, 16, 30)).toISOString() === '2026-12-02T16:59:59.999Z')
    ok('00:30 VN 03/12 (17:30Z 02/12) ⇒ hết ngày 03/12', cuoiNgayVN(U(2026, 12, 2, 17, 30)).toISOString() === '2026-12-03T16:59:59.999Z')
    ok('gioToi 0 / rác / âm ⇒ hết hôm nay',
        [0, 'abc', -3, undefined, null].every(g => mocCuoi(BAY_GIO, g).getTime() === cuoiNgayVN(BAY_GIO).getTime()))
    ok('gioToi 24 lúc 12:00 ⇒ 12:00 VN mai (xa hơn hết hôm nay)', mocCuoi(BAY_GIO, 24).getTime() === BAY_GIO.getTime() + 24 * GIO)
    ok('gioToi 3 lúc 12:00 ⇒ vẫn hết hôm nay (không co lại)', mocCuoi(BAY_GIO, 3).getTime() === cuoiNgayVN(BAY_GIO).getTime())
    ok(`gioToi 999 ⇒ cắt về ${GIO_TOI_TOI_DA} giờ`, mocCuoi(BAY_GIO, 999).getTime() === BAY_GIO.getTime() + GIO_TOI_TOI_DA * GIO)

    console.log('\n[2] Hàm thuần')
    ok('không vận đơn ⇒ chưa chuẩn bị hàng (kể cả có "lần gói" lạc)', xepViec(null, null) === 'chua_vd' && xepViec(null, BAY_GIO) === 'chua_vd')
    ok('có vận đơn, có nhật ký ⇒ đã gói', xepViec('TESTVD1', BAY_GIO) === 'da_goi')
    ok('có vận đơn, không nhật ký ⇒ chưa gói', xepViec('TESTVD1', null) === 'chua_goi')
    ok('khoảng cách: trễ 30 phút', khoangCach(new Date(BAY_GIO.getTime() - 30 * 60_000), BAY_GIO) === 'trễ 30 phút')
    ok('khoảng cách: còn 12 giờ (23:59:59 lúc 12:00)', khoangCach(HAN_HOM_NAY, BAY_GIO) === 'còn 12 giờ', khoangCach(HAN_HOM_NAY, BAY_GIO))
    ok('khoảng cách: trễ 2 ngày 2 giờ', khoangCach(new Date(BAY_GIO.getTime() - 50 * GIO), BAY_GIO) === 'trễ 2 ngày 2 giờ')
    ok('khoảng cách: trễ 3 ngày (không "0 giờ")', khoangCach(new Date(BAY_GIO.getTime() - 72 * GIO), BAY_GIO) === 'trễ 3 ngày')
    ok('đơn không có hạn ⇒ null (không đoán hạn)', gonDonNhac({ ...D_TT_KHONG_HAN }, null, BAY_GIO) === null)
    const g = gonDonNhac({ ...D_QH_DA_GOI_MII, trackingNumber: ' testvd004 ' }, U(2026, 12, 2, 1), BAY_GIO)!
    ok('vận đơn chuẩn hoá chữ hoa, bỏ khoảng trắng; MII ⇒ "Shopee MII"; quá hạn', g.vanDon === 'TESTVD004' && g.san === 'Shopee MII' && g.nhom === 'qua_han' && g.viec === 'da_goi', g)

    console.log('\n[3] Đọc CSDL giả — cửa sổ hôm nay')
    const { sp, nhatKy } = giaSp({ don: TAT_CA, dong: NHAT_KY })
    const kq = await docDonSapTre(sp, { bayGio: BAY_GIO })
    const ma = (k: any) => k.ds.map((d: any) => d.vanDon || d.maDon)
    const t = kq.tong
    ok('quá hạn: 3 (chưa vđ 1, chưa gói 1, đã gói 1)', t.quaHan === 3 && t.quaHanChuaVd === 1 && t.quaHanChuaGoi === 1 && t.quaHanDaGoi === 1, t)
    ok('sắp tới: 6 (chưa vđ 3, chưa gói 2, đã gói 1)', t.sapToi === 6 && t.sapToiChuaVd === 3 && t.sapToiChuaGoi === 2 && t.sapToiDaGoi === 1, t)
    ok('quá hạn > 3 ngày chỉ ĐẾM (1), quá 30 ngày thì bỏ hẳn', t.quaHanCu === 1, t.quaHanCu)
    ok('TikTok chờ gửi không có hạn: đếm 1 (bỏ đơn > 7 ngày, bỏ đơn TikTok đã có hạn)', t.tiktokChoGui === 1, t.tiktokChoGui)
    ok('KHÔNG lấy đơn ĐVVC đã lấy / đã huỷ / chưa thanh toán / hạn mai / quá hạn cũ',
        !['TESTVD007', 'TESTVD008', 'TESTVD006', 'TESTVD005', 'TESTVD010'].some(m => ma(kq).includes(m)) && !kq.ds.some((d: any) => d.trangThai === 'UNPAID'), ma(kq))
    ok('đơn tay chữ thường "processing" có hạn vẫn được nhắc', ma(kq).includes('TESTVD009'))
    ok('nhật ký chữ thường vẫn khớp ⇒ TESTVD002 đã gói', kq.ds.find((d: any) => d.vanDon === 'TESTVD002')?.viec === 'da_goi')
    ok('lần gói SỚM nhất được lấy', kq.ds.find((d: any) => d.vanDon === 'TESTVD004')?.daGoiLuc === U(2026, 12, 2, 1).toISOString())
    ok('xếp theo hạn tăng dần (quá hạn lâu nhất đứng đầu)', kq.ds[0].vanDon === 'TESTVD003', kq.ds[0])
    ok('có việc', kq.coViec === true)
    ok('mốc = hết hôm nay', kq.moc === '2026-12-02T16:59:59.999Z')
    ok('câu hỏi đơn có select đủ trường (shipByDate, trackingNumber) + chỉ đơn chưa lấy',
        nhatKy.some(c => c.bang === 'OnlineOrder' && c.lenh === 'findMany' && c.select?.shipByDate && c.select?.trackingNumber && c.where?.shippedAt === null))

    console.log('\n[4] Câu gửi nhóm')
    const tin = kq.traLoi
    ok('mở đầu bằng dấu tin nhắc + giờ VN', tin.startsWith(`${DAU_NHAC_HAN_GIAO} — 12:00 02/12`), tin.split('\n')[0])
    ok('mục quá hạn đếm đủ', tin.includes('⚠️ QUÁ HẠN giao ĐVVC mà chưa lấy: 3 đơn'))
    ok('quá hạn chưa gói: mã + gian + trễ bao lâu', tin.includes('❌ TESTVD003 — Shopee · Gian A · trễ 5 giờ · CHƯA GÓI'), tin)
    ok('quá hạn ĐÃ gói ⇒ 📦 + giờ gói, ĐVVC chưa lấy (MII không lặp tên)', tin.includes('📦 TESTVD004 — Shopee MII · trễ 2 giờ · đã gói 08:00 02/12, ĐVVC chưa lấy'), tin)
    ok('quá hạn chưa có vận đơn ⇒ ghi mã ĐƠN + "chưa chuẩn bị hàng"', tin.includes('❌ đơn TESTSNQH — Shopee · Gian A · trễ 1 giờ · CHƯA chuẩn bị hàng'), tin)
    ok('mục sắp tới: hạn tới 23:59, 5 đơn chưa xong', tin.includes('🕐 Hạn tới 23:59 02/12: 5 đơn chưa xong'), tin)
    ok('đơn có vận đơn mà chưa gói được liệt kê', tin.includes('❌ TESTVD001 — Shopee · Gian A · còn 12 giờ · CHƯA GÓI') && tin.includes('TESTVD009'))
    ok('đơn chưa có vận đơn chỉ ĐẾM theo gian', /📝 3 đơn chưa chuẩn bị hàng \(chưa có vận đơn\): .*Gian B 1/.test(tin) && !tin.includes('TESTSN1 '), tin)
    ok('đơn đã gói chờ lấy chỉ đếm', tin.includes('✅ 1 đơn đã gói, chờ ĐVVC lấy') && !tin.includes('TESTVD002'))
    ok(`quá hạn cũ: dòng đếm "(+ 1 đơn quá hạn hơn ${QUA_HAN_TOI_DA_GIO / 24} ngày"`, tin.includes('(+ 1 đơn quá hạn hơn 3 ngày'))
    ok('TikTok: nói rõ chưa có hạn, không đoán', tin.includes('TikTok: 1 đơn chờ gửi — Kengi chưa có hạn giao của TikTok'))
    ok(`không quá ${TOI_DA_KY_TU} ký tự, không email`, tin.length <= TOI_DA_KY_TU && !tin.includes('@'), tin.length)
    ok('bot kiểm gói coi tin nhắc là tin của máy ⇒ không tự kiểm (không vòng lặp)', laTinCuaMay(tin) && quyetDinhKiem(tin).kiem === false)

    console.log('\n[5] gioToi 48 ⇒ lấy thêm hạn mai')
    const kq48 = await docDonSapTre(giaSp({ don: TAT_CA, dong: NHAT_KY }).sp, { bayGio: BAY_GIO, gioToi: '48' })
    ok('đơn hạn mai vào danh sách', ma(kq48).includes('TESTVD006') && kq48.tong.sapToi === 7, kq48.tong)
    ok('mốc = 12:00 VN 04/12', kq48.traLoi.includes('🕐 Hạn tới 12:00 04/12: 6 đơn chưa xong'), kq48.traLoi)
    ok('dòng đơn mai: còn 36 giờ', kq48.traLoi.includes('❌ TESTVD006 — Shopee · Gian A · còn 36 giờ · CHƯA GÓI'))

    console.log('\n[6] Không có việc ⇒ im')
    const im = await docDonSapTre(giaSp({ don: [D_DA_GOI, D_DA_LAY, D_HUY, D_TT_KHONG_HAN], dong: NHAT_KY }).sp, { bayGio: BAY_GIO })
    ok('chỉ còn đơn đã gói chờ lấy (+ TikTok không hạn) ⇒ coViec false, traLoi rỗng', im.coViec === false && im.traLoi === '' && im.tong.sapToiDaGoi === 1, im.tong)
    const conQh = await docDonSapTre(giaSp({ don: [D_QH_DA_GOI_MII], dong: NHAT_KY }).sp, { bayGio: BAY_GIO })
    ok('chỉ 1 đơn QUÁ HẠN đã gói (ĐVVC không tới) ⇒ vẫn nhắc', conQh.coViec === true && conQh.traLoi.includes('TESTVD004'))
    const rong = await docDonSapTre(giaSp({}).sp, { bayGio: BAY_GIO })
    ok('không có đơn nào ⇒ im', rong.coViec === false && rong.traLoi === '' && rong.ds.length === 0)
    ok('laCoViec: chỉ đếm TikTok / quá hạn cũ thì im', !laCoViec(demNhac([], { quaHanCu: 5, tiktokChoGui: 9 })))

    console.log('\n[7] Tin dài')
    const nhieu = Array.from({ length: 300 }, (_, i) => don({ trackingNumber: `TESTLONG${String(i).padStart(5, '0')}` }))
    const qhIt = Array.from({ length: 10 }, (_, i) => don({ trackingNumber: `TESTQH${String(i).padStart(4, '0')}`, shipByDate: new Date(BAY_GIO.getTime() - (i + 1) * GIO) }))
    const dai = await docDonSapTre(giaSp({ don: [...nhieu, ...qhIt] }).sp, { bayGio: BAY_GIO })
    ok(`300 đơn chưa gói ⇒ gộp MỘT dòng mã, ≤ ${TOI_DA_KY_TU} ký tự`, dai.traLoi.length <= TOI_DA_KY_TU && dai.traLoi.includes('❌ Chưa gói 300 mã: '), dai.traLoi.length)
    ok('dòng mã bị cắt NÓI RÕ còn bao nhiêu mã', /… \(\+\d+ mã\)/.test(dai.traLoi))
    ok('đếm đầu mục vẫn ĐỦ 300 + 10 quá hạn liệt kê đủ', dai.traLoi.includes('🕐 Hạn tới 23:59 02/12: 300 đơn chưa xong') && dai.traLoi.includes('QUÁ HẠN giao ĐVVC mà chưa lấy: 10 đơn') && dai.traLoi.includes('TESTQH0009'))
    const qhNhieu = Array.from({ length: 200 }, (_, i) => don({ trackingNumber: `TESTQX${String(i).padStart(4, '0')}`, shipByDate: new Date(BAY_GIO.getTime() - (i % 60 + 1) * GIO) }))
    const daiQh = await docDonSapTre(giaSp({ don: qhNhieu }).sp, { bayGio: BAY_GIO })
    const dongCuoi = daiQh.traLoi.split('\n').pop() || ''
    ok(`200 đơn quá hạn ⇒ ≤ ${TOI_DA_KY_TU} ký tự, cắt từ dưới và NÓI RÕ còn bao nhiêu dòng`,
        daiQh.traLoi.length <= TOI_DA_KY_TU && /^… còn \d+ dòng chưa hiện/.test(dongCuoi) && daiQh.traLoi.includes('QUÁ HẠN giao ĐVVC mà chưa lấy: 200 đơn'), dongCuoi)
    const soDongHien = daiQh.traLoi.split('\n').filter(l => l.startsWith('❌')).length
    const soBao = Number((dongCuoi.match(/còn (\d+) dòng/) || [])[1])
    ok('số dòng hiện + số báo còn = đủ 200 đơn', soDongHien + soBao === 200, { soDongHien, soBao })

    console.log('\n[8] Chạm trần')
    const tran = Array.from({ length: TRAN_DON + 5 }, (_, i) => don({ trackingNumber: `TESTTR${String(i).padStart(5, '0')}` }))
    const kqTran = await docDonSapTre(giaSp({ don: tran }).sp, { bayGio: BAY_GIO })
    ok(`hơn ${TRAN_DON} đơn ⇒ chamTran + tin nói rõ`, kqTran.chamTran === true && kqTran.ds.length === TRAN_DON && kqTran.traLoi.includes(`mỗi lượt đọc tối đa ${TRAN_DON} đơn`), { chamTran: kqTran.chamTran, n: kqTran.ds.length })
    ok('vẫn ≤ trần ký tự', kqTran.traLoi.length <= TOI_DA_KY_TU, kqTran.traLoi.length)

    console.log('\n[9] Chỉ đọc + tuyến')
    let loi: any = null
    try { await docDonSapTre(giaSp({ don: TAT_CA, dong: NHAT_KY }).sp, { bayGio: BAY_GIO }) } catch (e) { loi = e }
    ok('lõi không gọi lệnh ghi nào (Prisma giả ném khi ghi)', loi === null, String(loi))
    const goc = path.join(__dirname, '..')
    const lib = fs.readFileSync(path.join(goc, 'src/lib/nhacDonSapTre.ts'), 'utf8')
    ok('lib không có lệnh ghi', !/\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(|\$executeRaw/.test(lib))
    const tuyen = fs.readFileSync(path.join(goc, 'src/routes/packingLogs.ts'), 'utf8')
    const bd = tuyen.indexOf("router.get('/sap-tre'")
    const khoi = bd >= 0 ? tuyen.slice(bd, tuyen.indexOf('\n    })', bd) + 7) : ''
    ok('tuyến GET /sap-tre có authMiddleware + requirePermission', /router\.get\('\/sap-tre', authMiddleware, requirePermission\(/.test(tuyen))
    ok('handler không ghi, không in mã ra log', khoi.length > 0 && !/\.(create|update|upsert|delete)\w*\(|\$executeRaw/.test(khoi) && !/console\.log\([^)]*(vanDon|maDon|traLoi)/.test(khoi), khoi.length)
    const pkg = fs.readFileSync(path.join(goc, 'package.json'), 'utf8')
    ok('bộ soát nằm trong check:all-goc', /"check:all-goc": "[^"]*npm run check:nhac-don-sap-tre/.test(pkg))

    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exit(1)
}
main().catch(e => { console.error(e); process.exit(1) })
