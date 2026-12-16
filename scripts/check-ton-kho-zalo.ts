/**
 * Kiểm LỆNH /tonkho TRONG NHÓM ZALO — npx tsx scripts/check-ton-kho-zalo.ts
 *
 * Chủ shop 16/12/2026: «hãy chỉnh khi trong nhóm zalo có lệnh /tonkho thì tự động đổ tồn kho nha».
 * Lõi ở lib/tonKhoZalo.ts, tuyến POST|GET /api/zalo/ton-kho (n8n gọi, gửi data.traLoi vào nhóm). Sai ở đây là nói láo
 * vào nhóm KHÁCH:
 *   - đưa GIÁ (giá bán / giá vốn) vào nhóm — mỗi khách một giá;
 *   - in số tồn ÂM, hay báo «còn» một mã đã gộp / ngừng kinh doanh;
 *   - «hay lấy» lẫn hàng của KHÁCH KHÁC, phiếu huỷ, phiếu quá cửa sổ;
 *   - cắt bớt dòng mà không nói còn bao nhiêu;
 *   - trả lời tin không phải lệnh, hay để bot kiểm đóng gói trả lời lại câu của mình;
 *   - ghi vào CSDL (khoá CHỈ ĐỌC được POST tuyến này).
 * Mỗi thứ một ca. Prisma giả theo `select`. Mã / tên chỉ là đồ GIẢ: repo công khai.
 */
import fs from 'fs'
import path from 'path'
import {
    tachLenhTonKho, tachTruyVan, docThanTonKho, chuanChu, khoaMa, dungHang, timTheoTu, khopDungMa, traDoan, giongMa,
    dongHang, ghepTin, soVN, gioVN, traLenhTonKho, DAU_TON_KHO, TOI_DA_KY_TU, TOI_DA_DONG, TOI_DA_MA, NGAY_HAY_LAY,
    type HangTon,
} from '../src/lib/tonKhoZalo'
import { laTinCuaMay, quyetDinhKiem } from '../src/lib/kiemGoiVanDon'
import { lyDoChanGhi } from '../src/lib/phamViKhoaApi'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe)}` : ''}`) }
}
const NGAY = 86_400_000
const BAY_GIO = new Date(Date.UTC(2026, 11, 16, 9, 30))   // 16:30 VN 16/12/2026
const truoc = (ngay: number) => new Date(BAY_GIO.getTime() - ngay * NGAY)

// ─── Dữ liệu GIẢ ─────────────────────────────────────────────────────────────
// price / costPrice cố tình có mặt trên mọi dòng (như SELECT *): câu trả lời không bao giờ được lộ 777777 / 555555
const HANG: any[] = [
    { id: 'p1', sku: 'NC-1801', name: 'Nồi cơm điện 1,8L Test', stock: 24 },
    { id: 'p2', sku: 'NC-1802', name: 'Nồi cơm điện 1.2L Test', stock: 0 },
    { id: 'p3', sku: 'CHAO 18 MAX', name: 'Chảo chống dính 18cm', stock: 57 },
    { id: 'p4', sku: 'CX-18', name: 'Chảo nhám 18cm', stock: 41 },
    { id: 'p5', sku: 'OLD-01', name: 'Ấm siêu tốc đời cũ', stock: 7, mergedIntoId: 'p6' },
    { id: 'p6', sku: 'AM-17', name: 'Ấm siêu tốc 1.7L', stock: -3 },
    { id: 'p7', sku: 'NGUNG-1', name: 'Quạt đứng Test', stock: 5, description: '[NGỪNG KINH DOANH bên KiotViet] quạt cũ' },
    { id: 'p8', sku: 'XYZ1000', name: 'Nồi cơm XYZ1000 cao tần', stock: 1234, baseUnit: 'chiếc' },
    { id: 'p9', sku: 'BV-001', name: 'Bình giữ nhiệt Test', stock: 3, barcode: '2000000000015' },
    { id: 'p10', sku: 'DV-01', name: 'Công lắp đặt nồi cơm', stock: 0, productType: 'service' },
    { id: 'p11', sku: 'ABC123', name: 'Ổ cắm Test', stock: 10 },
].map(h => ({ baseUnit: 'cái', productType: 'goods', price: 777777, costPrice: 555555, ...h }))

const G1 = '1000000000000000001', G2 = '1000000000000000002', G3 = '1000000000000000003'
const GIAO_DICH = [
    { id: 't1', customerId: 'c1', status: 'completed', ngay: truoc(10), items: ['p4', 'p1'] },
    { id: 't2', customerId: 'c1', status: 'completed', ngay: truoc(20), items: ['p4'] },
    { id: 't3', customerId: 'c2', status: 'partial', ngay: truoc(30), items: ['p4', 'p5'] },   // c2 = mã THÊM của G1; p5 đã gộp vào p6
    { id: 't4', customerId: 'c1', status: 'completed', ngay: truoc(40), items: ['p4', 'p5'] },
    { id: 't5', customerId: 'c1', status: 'completed', ngay: truoc(50), items: ['p6'] },
    { id: 't6', customerId: 'c1', status: 'cancelled', ngay: truoc(5), items: ['p3'] },        // phiếu huỷ
    { id: 't7', customerId: 'c1', status: 'completed', ngay: truoc(NGAY_HAY_LAY + 20), items: ['p9'] },   // quá cửa sổ
    { id: 't8', customerId: 'c1', status: 'completed', ngay: truoc(15), items: ['p7'] },       // hàng ngừng KD
    { id: 't9', customerId: 'c3', status: 'completed', ngay: truoc(3), items: ['p11'] },       // khách KHÁC
]

// ─── Prisma giả: SQL theo mẫu, findUnique theo select, MỌI lời gọi ghi đều nổ ───────────────────────────────
function taoPrisma(o: { hang?: any[]; giaoDich?: typeof GIAO_DICH; nhom?: Record<string, string | null>; khachThem?: Record<string, string[]> } = {}) {
    const hang = o.hang ?? HANG, giaoDich = o.giaoDich ?? GIAO_DICH
    const nhom = o.nhom ?? { [G1]: 'c1', [G2]: null, [G3]: 'c9' }
    const khachThem = o.khachThem ?? { [G1]: ['c2'] }
    const sql: string[] = []
    const ghi = (ten: string) => async () => { throw new Error('GHI vào ' + ten) }
    const model = (ten: string, doc: Record<string, any>) => ({
        ...doc,
        create: ghi(ten), createMany: ghi(ten), update: ghi(ten), updateMany: ghi(ten),
        delete: ghi(ten), deleteMany: ghi(ten), upsert: ghi(ten),
    })
    return {
        __schema: `gia-ton-kho-${Math.random()}`,
        sql,
        async $queryRawUnsafe(q: string, ...ts: any[]) {
            sql.push(q)
            if (/to_regclass\('"ZaloNhomKhach"'\)/.test(q)) return [{ co: Object.keys(khachThem).length > 0 }]
            if (/FROM "ZaloNhomKhach"/.test(q)) return (ts[0] as string[]).flatMap(g => (khachThem[g] || []).map(c => ({ groupId: g, customerId: c })))
            if (/FROM "Product"/.test(q)) {
                const chiHangHoa = /"productType" = 'goods'/.test(q)
                return hang.filter(h => !chiHangHoa || h.productType === 'goods').map(h => ({
                    ...h,   // trả dư cột (giá…) như SELECT * — lõi phải tự bỏ
                    barcode: h.barcode ?? null, mergedIntoId: h.mergedIntoId ?? null,
                    moTaDau: /LEFT\(COALESCE\("description"/.test(q) ? String(h.description ?? '').slice(0, 24) : undefined,
                }))
            }
            if (/FROM "Transaction"/.test(q)) {
                const [khach, trangThai, tu] = ts as [string[], string[], Date]
                const gom = new Map<string, { lan: Set<string>; cuoi: Date }>()
                for (const t of giaoDich) {
                    if (!khach.includes(t.customerId) || !trangThai.includes(t.status) || t.ngay < tu) continue
                    for (const p of t.items) {
                        const g = gom.get(p) || { lan: new Set<string>(), cuoi: t.ngay }
                        g.lan.add(t.id); if (t.ngay > g.cuoi) g.cuoi = t.ngay
                        gom.set(p, g)
                    }
                }
                return [...gom].map(([p, g]) => ({ p, lan: g.lan.size, cuoi: g.cuoi }))
            }
            throw new Error('SQL lạ: ' + q.slice(0, 80))
        },
        $executeRawUnsafe: ghi('$executeRawUnsafe'), $executeRaw: ghi('$executeRaw'), $transaction: ghi('$transaction'),
        zaloNhom: model('zaloNhom', {
            findUnique: async (a: any) => {
                const g = a?.where?.groupId
                if (!(g in nhom)) return null
                const r: any = { groupId: g, customerId: nhom[g], maKhach: 'GIA' }
                return a?.select ? Object.fromEntries(Object.keys(a.select).filter(k => a.select[k]).map(k => [k, r[k]])) : r
            },
        }),
        product: model('product', {}), zaloTin: model('zaloTin', {}), transaction: model('transaction', {}),
    } as any
}
const tra = (noiDung: string, groupId: string | null = G1, sp = taoPrisma()) =>
    traLenhTonKho(sp, { groupId, noiDung }, { bayGio: BAY_GIO })
const dongCua = (t: string) => t.split('\n')

async function main() {
    console.log('\n1) Đọc lệnh')
    ok('1a «/tonkho» trơn', JSON.stringify(tachLenhTonKho('/tonkho')) === JSON.stringify({ laLenh: true, thamSo: '' }))
    ok('1b viết hoa + từ khoá', tachLenhTonKho('/TONKHO nồi cơm').thamSo === 'nồi cơm')
    ok('1c có dấu, có cách «/tồn kho»', tachLenhTonKho('/tồn kho nồi').thamSo === 'nồi')
    ok('1d «/ton kho: ABC» bỏ dấu hai chấm', tachLenhTonKho('/ton kho: ABC').thamSo === 'ABC')
    ok('1e khoảng trắng hai đầu', tachLenhTonKho('   /tonkho    x  ').thamSo === 'x')
    ok('1f thiếu «/» ⇒ không phải lệnh', !tachLenhTonKho('tonkho abc').laLenh)
    ok('1g «/tonkhoabc» ⇒ không phải lệnh', !tachLenhTonKho('/tonkhoabc').laLenh)
    ok('1h lệnh nằm giữa câu ⇒ không', !tachLenhTonKho('xem giúp /tonkho').laLenh)
    const nfd = '/tồn kho nồi cơm'.normalize('NFD')
    ok('1i bàn phím gõ dấu RỜI (NFD) vẫn nhận, cắt đúng phần sau lệnh', tachLenhTonKho(nfd).laLenh && tachLenhTonKho(nfd).thamSo === 'nồi cơm', tachLenhTonKho(nfd))
    ok('1j xuống dòng giữ nguyên cho tách mã', tachLenhTonKho('/tonkho\nA1\nB2').thamSo === 'A1\nB2')
    ok('1k «/hoadon», «/congno» ⇒ không', !tachLenhTonKho('/hoadon').laLenh && !tachLenhTonKho('/congno').laLenh)

    console.log('\n2) Tách truy vấn + đọc thân')
    ok('2a phẩy / chấm phẩy / xuống dòng / gạch đứng', JSON.stringify(tachTruyVan('a, b; c\nd|e')) === JSON.stringify(['a', 'b', 'c', 'd', 'e']))
    ok('2b phẩy thập phân KHÔNG tách («1,8L»)', JSON.stringify(tachTruyVan('nồi 1,8L')) === JSON.stringify(['nồi 1.8L']))
    ok('2c rỗng ⇒ []', tachTruyVan('').length === 0 && tachTruyVan(' , ;').length === 0)
    const t1 = docThanTonKho({ threadId: G1, type: 1, data: { content: '/tonkho' } })
    ok('2d nguyên item node Zalo n8n', t1.groupId === G1 && t1.noiDung === '/tonkho', t1)
    ok('2e item bọc {message:{…}}', docThanTonKho({ message: { threadId: G1, data: { content: '/tonkho x' } } }).noiDung === '/tonkho x')
    ok('2f groupId sai dạng ⇒ null (không đoán nhóm)', docThanTonKho({ groupId: '123', noiDung: '/tonkho' }).groupId === null
        && docThanTonKho({ groupId: 'abc1234567', noiDung: '/tonkho' }).groupId === null)
    ok('2g chuẩn chữ: bỏ dấu, «đ», phẩy thập phân', chuanChu('  Nồi  ĐIỆN 1,8L ') === 'noi dien 1.8l' && khoaMa('ks-tu 500') === 'KSTU500')

    console.log('\n3) Tìm theo tên / mã')
    const kho: HangTon[] = HANG.filter(h => h.productType === 'goods').map(dungHang)
    const r3a = await tra('/tonkho nồi cơm')
    const d3a = dongCua(r3a.traLoi)
    ok('3a «nồi cơm» ⇒ tìm, 3 hàng (bỏ dịch vụ «Công lắp đặt nồi cơm»)', r3a.tra && r3a.loai === 'tim' && r3a.soHang === 3 && !/Công lắp đặt/.test(r3a.traLoi), r3a)
    ok('3b còn hàng lên trước, hết hàng cuối', /NC-1802/.test(d3a[d3a.length - 1]) && /hết hàng/.test(d3a[d3a.length - 1]), d3a)
    const r3c = await tra('/tonkho noi com')
    ok('3c gõ KHÔNG dấu ra cùng kết quả', r3c.soHang === 3 && r3c.traLoi.split('\n').slice(2).join() === d3a.slice(2).join())
    const r3d = await tra('/tonkho nc-1801')
    ok('3d đúng mã (chữ thường) ⇒ đúng một dòng', r3d.soHang === 1 && /NC-1801 – Nồi cơm điện 1,8L Test: còn 24 cái/.test(r3d.traLoi), r3d.traLoi)
    const r3e = await tra('/tonkho chao 18 max')
    ok('3e mã CÓ DẤU CÁCH là một mã, không tách thành nhiều mã', r3e.loai === 'tim' && r3e.soHang === 1 && /CHAO 18 MAX/.test(r3e.traLoi), r3e)
    const r3f = await tra('/tonkho OLD-01')
    ok('3f gõ mã CŨ đã gộp ⇒ trả mã đang dùng', r3f.soHang === 1 && /AM-17/.test(r3f.traLoi) && !/OLD-01 –/.test(r3f.traLoi), r3f.traLoi)
    ok('3g tồn ÂM ⇒ «hết hàng», không in số âm', /AM-17 – Ấm siêu tốc 1\.7L: hết hàng/.test(r3f.traLoi) && !/-3/.test(r3f.traLoi), r3f.traLoi)
    const r3h = await tra('/tonkho NGUNG-1')
    ok('3h gõ đúng mã ngừng KD ⇒ vẫn trả, ghi rõ «ngừng kinh doanh»', /NGUNG-1 – Quạt đứng Test \(ngừng kinh doanh\): còn 5 cái/.test(r3h.traLoi), r3h.traLoi)
    const r3i = await tra('/tonkho quạt đứng')
    ok('3i tìm theo tên BỎ hàng ngừng KD', r3i.soHang === 0 && /không thấy mặt hàng nào/.test(r3i.traLoi), r3i.traLoi)
    const r3j = await tra('/tonkho XYZ1000')
    ok('3j tên đã chứa mã ⇒ không lặp mã; nghìn có dấu chấm; đơn vị riêng', /^Nồi cơm XYZ1000 cao tần: còn 1\.234 chiếc$/m.test(r3j.traLoi), r3j.traLoi)
    const r3k = await tra('/tonkho 2000000000015')
    ok('3k gõ mã vạch ⇒ đúng hàng', r3k.soHang === 1 && /BV-001/.test(r3k.traLoi), r3k.traLoi)
    const r3l = await tra('/tonkho NC-18')
    ok('3l gõ một phần mã ⇒ các mã bắt đầu bằng đó', r3l.soHang === 2 && /NC-1801/.test(r3l.traLoi) && /NC-1802/.test(r3l.traLoi), r3l.traLoi)
    const r3m = await tra('/tonkho máy giặt')
    ok('3m không có ⇒ nói rõ không thấy, gợi ý gõ ngắn', r3m.tra && r3m.soHang === 0 && /«máy giặt» — không thấy/.test(r3m.traLoi))
    ok('3n mọi từ đều phải khớp (AND), không phải từ nào cũng được', timTheoTu(kho, 'nồi chảo').length === 0 && timTheoTu(kho, 'chảo 18cm').length === 2)
    ok('3o giongMa: chữ+số ≥3 ký tự', giongMa('ABC123') && giongMa('nc-1801') && !giongMa('nồi') && !giongMa('18') && !giongMa('A1'))
    ok('3p khopDungMa không ăn mã quá ngắn', khopDungMa(kho, 'a').length === 0 && traDoan(kho, 'CX-18').dungMa === true)

    console.log('\n4) Nhiều mã')
    const r4a = await tra('/tonkho NC-1801 CX-18')
    ok('4a hai mã cách nhau dấu cách ⇒ mỗi mã một dòng', r4a.loai === 'nhieu-ma' && /^1\. NC-1801/m.test(r4a.traLoi) && /^2\. CX-18 – Chảo nhám 18cm: còn 41 cái$/m.test(r4a.traLoi), r4a.traLoi)
    const r4b = await tra('/tonkho NC-1801, KHONGCO99')
    ok('4b mã không có ⇒ «không thấy mã này» (không bỏ im)', /^2\. «KHONGCO99»: không thấy mã này$/m.test(r4b.traLoi), r4b.traLoi)
    const r4c = await tra('/tonkho CX-18\nnồi cơm\nchảo')
    ok('4c đoạn tìm theo tên ra nhiều hàng ⇒ ≤3 in luôn, >3 bảo gõ riêng',
        /^2\. «nồi cơm»:$/m.test(r4c.traLoi) && /^   • NC-1801/m.test(r4c.traLoi) && /^3\. «chảo»:$/m.test(r4c.traLoi), r4c.traLoi)
    const r4d = await tra('/tonkho ' + Array.from({ length: TOI_DA_MA + 5 }, (_, i) => `MA${String(i + 1).padStart(3, '0')}`).join(', '))
    ok(`4d quá ${TOI_DA_MA} mã ⇒ nói rõ còn 5 dòng`, /…và 5 dòng nữa/.test(r4d.traLoi) && /^30\. «MA030»/m.test(r4d.traLoi) && !/MA031/.test(r4d.traLoi), r4d.traLoi.slice(-200))
    ok('4e «nồi 1.8L» (một từ không giống mã) ⇒ tìm theo tên, không tách', (await tra('/tonkho nồi 1,8L')).loai === 'tim')

    console.log('\n5) «/tonkho» trơn = hàng nhóm hay lấy')
    const r5 = await tra('/tonkho', G1)
    const d5 = dongCua(r5.traLoi)
    ok('5a nhóm đã nối ⇒ hay-lay', r5.loai === 'hay-lay' && /Hàng Quý khách hay lấy \(6 tháng qua\):/.test(r5.traLoi), r5)
    ok('5b xếp theo số lần lấy: CX-18 (4) → AM-17 (3, gồm mã cũ đã gộp) → NC-1801 (1)',
        /^1\. CX-18/.test(d5[2]) && /^2\. AM-17/.test(d5[3]) && /^3\. NC-1801/.test(d5[4]) && r5.soHang === 3, d5)
    ok('5c gộp mã thêm của nhóm (c2) — mã cũ OLD-01 không hiện riêng', !/OLD-01/.test(r5.traLoi))
    ok('5d KHÔNG lẫn phiếu huỷ, phiếu quá cửa sổ, hàng ngừng KD, hàng khách khác',
        !/CHAO 18 MAX|BV-001|NGUNG-1|ABC123/.test(r5.traLoi), r5.traLoi)
    ok('5e hàng hay lấy mà hết ⇒ vẫn liệt kê «hết hàng»', /^2\. AM-17 – Ấm siêu tốc 1\.7L: hết hàng$/m.test(r5.traLoi))
    ok('5f có dòng chỉ cách tra mã khác', /Tra mã khác: gõ \/tonkho/.test(d5[d5.length - 1]))
    const r5g = await tra('/tonkho', G2)
    ok('5g nhóm nối mã nhưng chưa có khách ⇒ hướng dẫn', r5g.loai === 'huong-dan' && /cách tra/.test(r5g.traLoi))
    ok('5h nhóm lạ ⇒ hướng dẫn', (await tra('/tonkho', '1999999999999999999')).loai === 'huong-dan')
    const r5i = await tra('/tonkho', G3)
    ok('5i nhóm có khách mà 6 tháng chưa mua ⇒ hướng dẫn + nói rõ chưa có đơn', r5i.loai === 'huong-dan' && /Chưa thấy đơn nào/.test(r5i.traLoi), r5i.traLoi)
    ok('5j không có groupId ⇒ hướng dẫn', (await tra('/tonkho', null)).loai === 'huong-dan')
    const sp5k = taoPrisma()
    await tra('/tonkho', G1, sp5k)
    const qGd = sp5k.sql.find((q: string) => /FROM "Transaction"/.test(q)) || ''
    ok('5k SQL «hay lấy» lọc theo khách + trạng thái tính + mốc ngày, bỏ dòng không mã hàng',
        /"customerId" = ANY\(\$1/.test(qGd) && /"status" = ANY\(\$2/.test(qGd) && />= \$3/.test(qGd) && /"productId" IS NOT NULL/.test(qGd))

    console.log('\n6) Độ dài tin + không cắt ngầm')
    const nhieu = Array.from({ length: 60 }, (_, i) => ({ id: `q${i}`, sku: `HT-${i + 100}`, name: `Hàng thử số ${i + 1}`, stock: i, baseUnit: 'cái', productType: 'goods' }))
    const r6a = await tra('/tonkho hàng thử', G1, taoPrisma({ hang: nhieu }))
    const hien6a = dongCua(r6a.traLoi).filter(d => /^\d+\. /.test(d)).length
    const m6a = /…và (\d+) mặt hàng nữa/.exec(r6a.traLoi)
    ok(`6a 60 hàng ⇒ in ${TOI_DA_DONG}, nói rõ còn 35`, hien6a === TOI_DA_DONG && m6a?.[1] === '35' && r6a.soHang === 60, { hien6a, m: m6a?.[1] })
    const dai = nhieu.map(h => ({ ...h, name: `${h.name} ${'rất dài '.repeat(30)}` }))
    const r6b = await tra('/tonkho hàng thử', G1, taoPrisma({ hang: dai }))
    const hien6b = dongCua(r6b.traLoi).filter(d => /^\d+\. /.test(d)).length
    const m6b = Number(/…và (\d+) mặt hàng nữa/.exec(r6b.traLoi)?.[1] || 0)
    ok(`6b tên rất dài ⇒ ≤ ${TOI_DA_KY_TU} ký tự VÀ số in + số báo còn = 60`, r6b.traLoi.length <= TOI_DA_KY_TU && hien6b + m6b === 60, { dai: r6b.traLoi.length, hien6b, m6b })
    ok('6c tên rút ≤ 60 ký tự có dấu «…»', dongCua(r6b.traLoi).filter(d => /^\d+\. /.test(d)).every(d => d.includes('…')))
    ok('6d ghepTin: không đủ chỗ dòng nào vẫn có đầu + câu còn lại', ghepTin(['X'], ['y'.repeat(3000)]).startsWith('X\n…và 1 mặt hàng nữa'))
    ok('6e soVN + gioVN', soVN(1234567) === '1.234.567' && soVN(5) === '5' && gioVN(BAY_GIO) === '16:30 16/12')

    console.log('\n7) Không trả lời bừa + không vòng lặp với bot kiểm gói')
    const r7a = await tra('chào shop, còn hàng không')
    ok('7a tin thường ⇒ tra=false, traLoi rỗng', !r7a.tra && r7a.traLoi === '' && r7a.lyDo === 'không phải lệnh /tonkho')
    const cacTraLoi = [r3a, r3d, r3m, r4b, r5, r5g, r6b].map(r => r.traLoi)
    ok('7b mọi câu trả lời mở đầu bằng DAU_TON_KHO', cacTraLoi.every(t => t.startsWith(DAU_TON_KHO)))
    ok('7c bot kiểm đóng gói coi câu trả lời là tin của máy (kể cả bản NFD)',
        cacTraLoi.every(t => laTinCuaMay(t)) && laTinCuaMay(r5.traLoi.normalize('NFD')))
    ok('7d bot kiểm đóng gói KHÔNG cướp lệnh /tonkho', !quyetDinhKiem('/tonkho NC-1801 SPXVN0000000001A').kiem)
    ok('7e câu trả lời không bắt đầu bằng «/» ⇒ không tự kích lại lệnh', cacTraLoi.every(t => !tachLenhTonKho(t).laLenh))

    console.log('\n8) KHÔNG lộ giá')
    const tatCaChu = [r3a, r3d, r3j, r4a, r4c, r5, r6a].map(r => r.traLoi).join('\n')
    ok('8a không có giá bán / giá vốn (777777 / 555555) trong mọi câu trả lời', !/777[.]?777|555[.]?555/.test(tatCaChu))
    ok('8b không có chữ «giá» / «đ» tiền trong câu trả lời', !/giá|\d\s?đ\b|vnđ/i.test(tatCaChu))

    console.log('\n9) CHỈ ĐỌC')
    const goc = path.resolve(__dirname, '..')
    const lib = fs.readFileSync(path.join(goc, 'src/lib/tonKhoZalo.ts'), 'utf8')
    ok('9a lõi không create/update/delete/upsert/$executeRaw', !/\.(create|createMany|update|updateMany|delete|deleteMany|upsert)\(|\$executeRaw|\$transaction/.test(lib))
    ok('9b SQL lõi không chọn cột giá', !/price|cost/i.test(lib))
    const route = fs.readFileSync(path.join(goc, 'src/routes/zalo.ts'), 'utf8')
    const handler = route.slice(route.indexOf('async function tonKho('), route.indexOf("router.post('/ton-kho'"))
    ok('9c handler tuyến không ghi, không tự gửi Zalo', handler.length > 100
        && !/\.(create|createMany|update|updateMany|delete|deleteMany|upsert)\(|\$executeRaw|guiQuaKenh|chonKenhGui|goiN8n/.test(handler), handler.length)
    ok('9d log tuyến chỉ số đếm — không in chữ tin / câu trả lời / groupId',
        /\[ton-kho\]/.test(handler) && !/console\.log\([^)]*(noiDung|groupId|than\b|kq\.traLoi\b(?!\.length))/.test(handler))
    ok('9e tuyến đăng ký POST + GET, có kiểm quyền xem hàng',
        /router\.post\('\/ton-kho', authMiddleware, requirePermission\('products\.view', 'inventory\.view'\), tonKho\)/.test(route)
        && /router\.get\('\/ton-kho', authMiddleware, requirePermission\('products\.view', 'inventory\.view'\), tonKho\)/.test(route))
    ok('9f khoá CHỈ ĐỌC được POST /api/zalo/ton-kho, KHÔNG được POST /api/zalo/tin',
        lyDoChanGhi('read', 'POST', '/api/zalo/ton-kho') === null && !!lyDoChanGhi('read', 'POST', '/api/zalo/tin'))
    // mọi ca ở trên chạy với prisma giả có create/update/... nổ — tới được đây là không ca nào ghi
    ok('9g đã chạy hết các ca trên prisma giả «ghi là nổ»', dat > 50)

    console.log('\n10) Hai nơi giữ chữ đầu tin còn khớp')
    const kg = fs.readFileSync(path.join(goc, 'src/lib/kiemGoiVanDon.ts'), 'utf8')
    ok('10a kiemGoiVanDon.laTinCuaMay chép đúng DAU_TON_KHO', kg.includes(`'${DAU_TON_KHO}'`))

    console.log(`\n${hong ? '❌' : '✅'} check-ton-kho-zalo: ${dat} đạt, ${hong} hỏng`)
    if (hong) process.exitCode = 1
}

main().catch(e => { console.error('LỖI bộ soát:', e); process.exitCode = 1 })
