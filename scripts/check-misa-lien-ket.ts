/* Kiểm LIÊN KẾT HÀNG HOÁ KENGI ↔ MISA + kế hoạch đẩy hoá đơn (lib/misaLienKet.ts, services/misaPush.ts) — 19/10/2026.
 *   npx tsx scripts/check-misa-lien-ket.ts
 * Trang Vận Hành › "Đẩy HĐ sang MISA": mã HUTI đến từ KiotViet, phần lớn không trùng mã vật tư MISA; MISA lưu khách theo MST.
 * Prisma giả, không DB, không gọi MISA. */
import { dungChiMuc, goiYVatTu, timVatTu, trangThaiLienKet, noiHang, nhapLienKetPrtcode, docNhomChon, cayNhomHang } from '../src/lib/misaLienKet'
import { lapKeHoach, guiDi, docCaiDat, tenKhongDau, NHAN_TIEU_DUNG, cungDvt, capNhatCaiDat, tonCuaMa, type DanhMucMisa, type TonKhoMisa } from '../src/services/misaPush'
import { denLuot, khoangNgayPhieu, tuDongDayMotCuaHang, gioVN, TREO_MS, THU_LAI_SAU_MS } from '../src/lib/misaTuDong'
import { getMisaToken, clearMisaToken, MISA, MisaError, NGHI_ROT_MANG_MS } from '../src/services/misa'
import { batLayHoaDonKhachLuonLay } from '../src/lib/zaloNhom'
import { phieuCanXuLyMisa, soGoc } from '../src/lib/misaCanXuLy'
import misaDayRouter from '../src/routes/misaDay'

let loi = 0
const dung = (t: string, ok: boolean, x?: any) => { if (!ok) loi++; console.log(`${ok ? '✓' : '✗'} ${t}${x !== undefined ? ' — ' + JSON.stringify(x) : ''}`) }

const VT = [
    { id: 'id-0020', ma: '0020', ten: 'Ổ QUAY PHÍP 5M 0020', dvt: 'Cái' },
    { id: 'id-125', ma: 'DCX125', ten: 'Đá cắt xanh 125mm E', dvt: 'Hộp' },
    { id: 'id-107', ma: 'DC107', ten: 'Đá cắt 107', dvt: 'Viên' },
    { id: 'id-noi', ma: 'NCD28', ten: 'Nồi chống dính Kim Cương 2.8', dvt: 'Cái', ngung: true },
]
const dm: DanhMucMisa = {
    vatTuTheoMa: new Map(VT.map(v => [v.ma.toUpperCase(), v])),
    vatTuTheoId: new Map(VT.map(v => [v.id, v.ma])),
    doiTuongTheoMa: new Map([
        ['0102373667', { id: 'dt-1', ma: '0102373667', ten: 'CÔNG TY TNHH ĐIỆN HƯNG', laKhach: true, laNcc: false }],
        ['KHLE', { id: 'dt-2', ma: 'KHLE', ten: 'Khách lẻ', laKhach: true, laNcc: false }],
        ['BCNTD', { id: 'dt-3', ma: 'BCNTD', ten: 'Bán cho người tiêu dùng', laKhach: true, laNcc: false }],
    ]),
    doiTuongTheoId: new Map([['dt-1', '0102373667'], ['dt-2', 'KHLE'], ['dt-3', 'BCNTD']]),
    doiTuongTheoMst: new Map([['0102373667', ['0102373667']], ['0309999999', ['A1', 'A2']]]),
    kho: [{ id: 'k1', ma: 'HH', ten: 'Kho hàng hoá' }],
    chiNhanh: [{ id: 'cn1', ma: 'HTSG', ten: 'HƯNG TÍN SG', loai: 2 }],
    layLuc: Date.now(), canhBao: [],
}

// ── Prisma giả: Product + MisaMap + KiotVietMap ──
const SP = [
    { id: 'p-a', sku: 'EDH-SZP107-E6', name: 'Đá cắt 107', baseUnit: 'Viên' },
    { id: 'p-b', sku: '0020', name: 'Ổ quay phíp 5m', baseUnit: 'Cái' },
    { id: 'p-c', sku: 'XYZ', name: 'Hàng nối hỏng', baseUnit: 'Cái' },
    { id: 'p-d', sku: 'EDH-SZP125-E6', name: 'Đá cắt xanh 125mm E (Hộp)', baseUnit: 'Hộp' },
    { id: 'p-e', sku: 'EDH-SZP125-E7', name: 'Đá cắt xanh 125mm (bản 2)', baseUnit: 'Hộp' },
]
let MAP: any[] = [
    { entity: 'product', misaId: 'id-107', misaCode: 'DC107', localId: 'p-a' },
    { entity: 'product', misaId: 'id-da-xoa', misaCode: 'OLD1', localId: 'p-c' },
]
const KVMAP = [{ entity: 'product', kvCode: 'KV-125', localId: 'p-d' }]
const khop = (r: any, w: any) => Object.entries(w || {}).every(([k, v]: any) => {
    if (k === 'NOT') return !khop(r, v)
    if (v && typeof v === 'object' && 'in' in v) return v.in.includes(r[k])
    return r[k] === v
})
const sp: any = {
    product: {
        findUnique: async ({ where }: any) => SP.find(p => (where.id ? p.id === where.id : p.sku === where.sku)) ?? null,
        findMany: async ({ where }: any) => SP.filter(p => khop(p, where)),
    },
    misaMap: {
        findMany: async ({ where }: any) => MAP.filter(r => khop(r, where)),
        findUnique: async ({ where }: any) => MAP.find(r => r.entity === where.entity_misaId.entity && r.misaId === where.entity_misaId.misaId) ?? null,
        deleteMany: async ({ where }: any) => { const n = MAP.length; MAP = MAP.filter(r => !khop(r, where)); return { count: n - MAP.length } },
        upsert: async ({ where, create, update }: any) => {
            const r = MAP.find(x => x.entity === where.entity_misaId.entity && x.misaId === where.entity_misaId.misaId)
            if (r) Object.assign(r, update); else MAP.push({ ...create })
        },
    },
    kiotVietMap: { findMany: async ({ where }: any) => KVMAP.filter(r => khop(r, where)) },
    $transaction: async (fn: any) => fn(sp),
}

async function main() {
    // 1. Gợi ý theo tên — từ hiếm nặng ký
    const cm = dungChiMuc(dm)
    const g = goiYVatTu(cm, 'Đá cắt xanh 125mm E (Hộp)', 'EDH-SZP125-E6')
    dung('gợi ý: "Đá cắt xanh 125mm E (Hộp)" ⇒ DCX125 đứng đầu', g[0]?.ma === 'DCX125', g)
    dung('gợi ý: hàng không liên quan ⇒ không gợi ý bừa', goiYVatTu(cm, 'Bóng đèn LED 9W', 'BD9W').length === 0)
    dung('tìm tay: "0020" ⇒ mã khớp đúng lên đầu', timVatTu(cm, '0020')[0]?.ma === '0020')
    dung('tìm tay: "da cat" (không dấu) ⇒ ra cả hai đá cắt', timVatTu(cm, 'da cat').length === 2)

    // 2. Trạng thái liên kết
    const lk = await trangThaiLienKet(sp, dm, SP)
    dung('nối tay ⇒ "noi" (DC107)', lk.get('p-a')?.kieu === 'noi' && lk.get('p-a')?.vt?.ma === 'DC107')
    dung('SKU trùng mã MISA ⇒ "trung-ma", không cần ghi', lk.get('p-b')?.kieu === 'trung-ma')
    dung('nối tới vật tư MISA đã xoá ⇒ "noi-hong"', lk.get('p-c')?.kieu === 'noi-hong')
    dung('không có gì ⇒ "chua"', lk.get('p-d')?.kieu === 'chua')

    // 3. Nối / xung đột / chuyển
    const n1 = await noiHang(sp, dm, 'p-d', 'dcx125')
    dung('nối p-d → DCX125 (không phân biệt hoa thường)', n1.ok === true && (n1 as any).vt.ma === 'DCX125')
    const n2 = await noiHang(sp, dm, 'p-e', 'DCX125')
    dung('nối p-e vào vật tư đang thuộc p-d ⇒ XUNG ĐỘT, không cướp', n2.ok === false && (n2 as any).xungDot?.productId === 'p-d')
    const n3 = await noiHang(sp, dm, 'p-e', 'DCX125', true)
    dung('xác nhận chuyển ⇒ vật tư sang p-e, p-d mất nối', n3.ok === true && MAP.filter(r => r.misaId === 'id-125').length === 1 && MAP.find(r => r.misaId === 'id-125')?.localId === 'p-e')
    await noiHang(sp, dm, 'p-a', 'DCX125', true)
    dung('một hàng chỉ một mã MISA: nối p-a sang DCX125 thì nối cũ DC107 bị bỏ', !MAP.some(r => r.localId === 'p-a' && r.misaId === 'id-107'))
    const n4 = await noiHang(sp, dm, 'p-a', 'KHONG-CO')
    dung('mã không có trên MISA ⇒ báo lỗi, không ghi', n4.ok === false && !(n4 as any).xungDot)

    // 4. Nhập PRTCODE (chạy thử) — hàng tra theo kvCode TRƯỚC rồi SKU
    MAP = []
    const truocNhap = MAP.length
    const nh = await nhapLienKetPrtcode(sp, dm, [
        { maMisa: 'DCX125', maKv: 'KV-125' },            // kvCode → p-d
        { maMisa: 'DC107', maKv: 'EDH-SZP107-E6' },      // SKU → p-a
        { maMisa: 'KHONG-CO', maKv: 'EDH-SZP107-E6' },
        { maMisa: '0020', maKv: 'KHONG-THAY' },
        { maMisa: '0020', maKv: '0020' },                // SKU trùng mã sẵn
        { maMisa: '', maKv: 'X' },
    ], { apply: false })
    dung('nhập: kvCode → hàng Kengi (se-noi)', nh.ds[0].viec === 'se-noi' && nh.ds[0].hang?.includes('EDH-SZP125-E6'), nh.ds[0])
    dung('nhập: SKU → hàng Kengi (se-noi)', nh.ds[1].viec === 'se-noi')
    dung('nhập: mã MISA không có / mã KV không thấy / dòng trống / trùng mã sẵn — phân loại đúng',
        nh.ds[2].viec === 'khong-co-tren-misa' && nh.ds[3].viec === 'khong-thay-hang-kengi' && nh.ds[4].viec === 'trung-ma-san' && nh.ds[5].viec === 'dong-trong', nh.dem)
    dung('nhập CHẠY THỬ không ghi gì', MAP.length === truocNhap)
    await nhapLienKetPrtcode(sp, dm, [{ maMisa: 'DCX125', maKv: 'KV-125' }], { apply: true })
    dung('nhập GHI THẬT ⇒ có dòng nối', MAP.some(r => r.misaId === 'id-125' && r.localId === 'p-d'))

    // 5. Kế hoạch đẩy hoá đơn: lọc Lấy HĐ + khớp khách theo MST + mã hàng qua liên kết
    let whereNhan: any = null
    const tx = (id: string, mst: string, code: string) => ({
        id, receiptNumber: `HD-${id}`, status: 'completed', createdAt: new Date('2026-10-18T03:00:00Z'), transactionDate: null,
        total: 1000000, subtotal: 1000000, tax: 0, discount: 0, amountReceived: 0, payments: [],
        customerId: `c-${id}`, customerName: 'x', layHoaDon: true,
        customer: { id: `c-${id}`, code, name: 'Cty', taxCode: mst, invoiceType: 'company', invoiceCompanyName: 'Cty', address: '', invoiceAddress: '' },
        items: [{ productId: 'p-d', productName: 'Đá cắt', quantity: 1, unitPrice: 1000000, lineTotal: 1000000, product: { id: 'p-d', sku: 'EDH-SZP125-E6', name: 'Đá cắt', baseUnit: 'Hộp' } }],
    })
    const spKh: any = {
        ...sp,
        transaction: {
            count: async () => 3,
            findMany: async ({ where }: any) => { whereNhan = where; return [tx('1', '0102373667', 'KH0001'), tx('2', '0309999999', 'KH0002'), tx('3', '', 'KH0003')] },
        },
        misaPushItem: { findMany: async () => [] },
        customer: { findMany: async ({ where }: any) => (where?.luonLayHoaDon === true ? [{ id: 'c-luon' }] : []) },
    }
    const caiDat = docCaiDat(JSON.stringify({ branchId: 'cn1', maKho: 'HH' }))
    const kh = await lapKeHoach(spKh, {} as any, caiDat, dm, { loai: 'banhang', tu: new Date('2026-10-01'), den: new Date('2026-10-19'), schema: 's', chiLayHoaDon: true, ids: ['1', '2', '3'] })
    // lọc Lấy HĐ = phiếu Lấy HĐ HOẶC khách "luôn lấy hoá đơn" (19/10/2026); đi qua AND, giữ nguyên OR khoảng ngày
    dung('kế hoạch: lọc phiếu Lấy HĐ HOẶC khách luôn lấy HĐ (qua AND, không đè OR khoảng ngày) + đúng id chọn',
        JSON.stringify(whereNhan?.AND) === JSON.stringify([{ OR: [{ layHoaDon: true }, { customerId: { in: ['c-luon'] } }] }])
        && Array.isArray(whereNhan?.OR) && whereNhan.OR.length === 2 && whereNhan?.layHoaDon === undefined
        && JSON.stringify(whereNhan?.id) === JSON.stringify({ in: ['1', '2', '3'] }), whereNhan)
    const d1 = kh.dong.find(d => d.localId === '1')!
    dung('khách mã KiotViet KH0001 không có bên MISA ⇒ khớp theo MST 0102373667, phiếu sẵn sàng', d1.trangThai === 'san_sang' && d1.payload?.account_object_code === '0102373667' && d1.canhBao.some(c => c.includes('MST')), { tt: d1.trangThai, lyDo: d1.lyDo })
    dung('mã hàng lấy qua liên kết (p-d → DCX125), đúng mã gốc MISA', d1.payload?.detail?.[0]?.inventory_item_code === 'DCX125')
    const d2 = kh.dong.find(d => d.localId === '2')!
    dung('MST ứng NHIỀU đối tượng MISA ⇒ không tự chọn, phiếu "thiếu"', d2.trangThai === 'thieu' && d2.lyDo.some(l => l.includes('không tự chọn')), d2.lyDo)
    /* Chủ shop 19/10/2026 (lần 2): khách chưa có MST ⇒ người mua đúng "Bán cho người tiêu dùng" — BỎ phần trong ngoặc; không mã khách */
    const d3 = kh.dong.find(d => d.localId === '3')!
    dung('khách KHÔNG MST ⇒ người mua "Bán cho người tiêu dùng" (không ngoặc), phiếu sẵn sàng',
        d3.trangThai === 'san_sang' && d3.payload?.account_object_name === 'Bán cho người tiêu dùng', { tt: d3.trangThai, ten: d3.payload?.account_object_name, lyDo: d3.lyDo })
    dung('…KHÔNG mã đối tượng, không địa chỉ / MST — cả đầu phiếu lẫn dòng hàng',
        !('account_object_code' in (d3.payload || {})) && d3.payload?.account_object_tax_code === undefined && d3.payload?.account_object_address === undefined
        && d3.payload?.detail?.[0]?.account_object_code === undefined && d3.payload?.detail?.[0]?.account_object_name === 'Bán cho người tiêu dùng', d3.payload?.detail?.[0])
    /* Chủ shop 24/10/2026: "diễn giải lý do cũng là bán cho người tiêu dùng chứ" ⇒ diễn giải phiếu bán / hoá đơn / phiếu xuất kho không còn tên khách */
    dung('…diễn giải (Lý do nộp) cũng "Bán cho người tiêu dùng", phiếu xuất kho "Xuất kho bán cho người tiêu dùng" — không còn tên khách',
        d3.payload?.journal_memo === 'Bán cho người tiêu dùng' && !String(JSON.stringify(d3.payload)).includes('Bán hàng cho')
        && (!d3.payload?.sa_invoice || d3.payload.sa_invoice.journal_memo === 'Bán cho người tiêu dùng')
        && (!d3.payload?.in_outward || d3.payload.in_outward.journal_memo === 'Xuất kho bán cho người tiêu dùng'),
        { memo: d3.payload?.journal_memo, hd: d3.payload?.sa_invoice?.journal_memo, pxk: d3.payload?.in_outward?.journal_memo })
    dung('khách có MST lấy HĐ vẫn diễn giải "Bán hàng cho <tên>"', String(d1.payload?.journal_memo).startsWith('Bán hàng cho '), d1.payload?.journal_memo)
    dung('loại chứng từ ghi "Phiếu bán hàng" — bỏ chữ Kengi', d3.payload?.org_reftype_name === 'Phiếu bán hàng', d3.payload?.org_reftype_name)
    dung('tên đối tượng so bỏ dấu, không phân biệt hoa thường, gộp khoảng trắng (tìm đối tượng ở admin)', tenKhongDau('BÁN CHO  người TIÊU DÙNG ') === 'ban cho nguoi tieu dung')

    // khách lẻ (không gắn khách) và khách không MST có "người mua hàng" trên hồ sơ — đều chỉ "Bán cho người tiêu dùng"
    const txLe = { ...tx('4', '', 'x'), customerId: null, customer: null, customerName: 'Anh Tư' }
    const txNm = tx('5', '', 'KH0005'); txNm.customer = { ...txNm.customer, name: 'Đại lý Tư Phát', invoiceBuyerName: 'Nguyễn Văn Tư' } as any
    const spLe: any = { ...spKh, transaction: { count: async () => 2, findMany: async () => [txLe, txNm] } }
    const kLe = await lapKeHoach(spLe, {} as any, caiDat, dm, { loai: 'banhang', tu: new Date('2026-10-01'), den: new Date('2026-10-19'), schema: 's' })
    dung('phiếu không gắn khách ⇒ "Bán cho người tiêu dùng", không mã',
        kLe.dong[0].trangThai === 'san_sang' && kLe.dong[0].payload?.account_object_name === NHAN_TIEU_DUNG && kLe.dong[0].payload?.account_object_code === undefined, kLe.dong[0].payload?.account_object_name)
    dung('khách không MST có tên người mua trên hồ sơ ⇒ vẫn chỉ "Bán cho người tiêu dùng"',
        kLe.dong[1].payload?.account_object_name === NHAN_TIEU_DUNG, kLe.dong[1].payload?.account_object_name)

    /* Chủ shop 19/10/2026: "có thể đẩy mà không cần link mã hàng, cái nào chưa link thì bỏ qua" ⇒ dòng chưa nối mã MISA bị bỏ, phần còn lại
     * vẫn đẩy; tắt tuỳ chọn thì phiếu đứng "thiếu"; không còn dòng nào nối được thì vẫn "thiếu" */
    const txBo = tx('8', '0102373667', 'KH0008')
    txBo.items = [...txBo.items, { productId: 'p-khong', productName: 'Hàng chưa nối', quantity: 3, unitPrice: 100000, lineTotal: 300000,
        product: { id: 'p-khong', sku: 'CHUA-NOI', name: 'Hàng chưa nối', baseUnit: 'Cái' } }] as any
    txBo.total = 1300000; txBo.subtotal = 1300000
    const spBo: any = { ...spKh, transaction: { count: async () => 1, findMany: async () => [txBo] } }
    const kBo = await lapKeHoach(spBo, {} as any, caiDat, dm, { loai: 'banhang', tu: new Date('2026-10-01'), den: new Date('2026-10-19'), schema: 's' })
    const dBo = kBo.dong[0]
    dung('dòng chưa nối mã ⇒ BỎ dòng đó, phiếu vẫn sẵn sàng, chỉ còn dòng đã nối (DCX125), cảnh báo nói rõ dòng bị bỏ + số tiền',
        dBo.trangThai === 'san_sang' && dBo.payload?.detail?.length === 1 && dBo.payload?.detail?.[0]?.inventory_item_code === 'DCX125'
        && dBo.payload?.detail?.[0]?.sort_order === 1 && dBo.canhBao.some(c => c.startsWith('Bỏ qua 1 dòng chưa nối mã MISA: CHUA-NOI (300.000đ)')), { tt: dBo.trangThai, lyDo: dBo.lyDo, cb: dBo.canhBao })
    dung('…tổng chứng từ = phần đã nối (1.000.000), số tiền dòng hiển thị theo phần được đẩy, không cảnh báo lệch tổng',
        Math.abs((dBo.payload?.total_amount || 0) - 1000000) <= 1 && dBo.soTien === 1000000 && !dBo.canhBao.some(c => c.startsWith('Tổng thanh toán')), { tong: dBo.payload?.total_amount, soTien: dBo.soTien })
    const kBoTat = await lapKeHoach(spBo, {} as any, docCaiDat(JSON.stringify({ branchId: 'cn1', maKho: 'HH', boQuaDongChuaNoi: false })), dm,
        { loai: 'banhang', tu: new Date('2026-10-01'), den: new Date('2026-10-19'), schema: 's' })
    dung('tắt "bỏ qua dòng chưa nối" ⇒ phiếu "thiếu", nói mã chưa có trên MISA', kBoTat.dong[0].trangThai === 'thieu' && kBoTat.dong[0].lyDo.some(l => l.includes('CHUA-NOI')), kBoTat.dong[0].lyDo)
    const txHet = tx('9', '0102373667', 'KH0009')
    txHet.items = [{ productId: 'p-khong', productName: 'Hàng chưa nối', quantity: 1, unitPrice: 50000, lineTotal: 50000, product: { id: 'p-khong', sku: 'CHUA-NOI', name: 'x', baseUnit: 'Cái' } }] as any
    const kHet = await lapKeHoach({ ...spKh, transaction: { count: async () => 1, findMany: async () => [txHet] } }, {} as any, caiDat, dm,
        { loai: 'banhang', tu: new Date('2026-10-01'), den: new Date('2026-10-19'), schema: 's' })
    dung('không còn dòng nào nối được ⇒ vẫn "thiếu" ("Mọi dòng hàng đều chưa nối mã MISA")',
        kHet.dong[0].trangThai === 'thieu' && kHet.dong[0].lyDo.some(l => l.startsWith('Mọi dòng hàng đều chưa nối mã MISA')), kHet.dong[0].lyDo)

    /* THEO MẪU CHỨNG TỪ CHỦ SHOP GỬI 19/10/2026: 4 × 480.000 (giá đã gồm thuế 8%) ⇒ đơn giá 444.444,44 · thành tiền 1.777.777,76
     * · thuế 142.222,22; kèm hoá đơn (sa_invoice 11/3560), phiếu xuất kho (8/2020), inventory_item_id / unit_id / stock_id, reference */
    const dmMau: DanhMucMisa = {
        ...dm,
        vatTuTheoMa: new Map([['SHD8611N', { id: 'vt-shd', ma: 'SHD8611N', ten: 'Nồi cơm điện 1.8L Sunhouse SHD8611N', dvt: 'Cái', unitId: 'u-cai' }]]),
        vatTuTheoId: new Map([['vt-shd', 'SHD8611N']]),
        kho: [{ id: 'k-hh', ma: 'HH', ten: 'Kho Hàng' }],
    }
    const txMau = { ...tx('6', '', 'x'), customerId: null, customer: null, customerName: '', total: 1920000, subtotal: 1920000,
        payments: [{ type: 'cash', amount: 1920000 }], amountReceived: 1920000,
        items: [{ productId: 'p-shd', productName: 'Nồi cơm điện 1.8L Sunhouse SHD8611N', quantity: 4, unitPrice: 480000, lineTotal: 1920000,
            product: { id: 'p-shd', sku: 'SHD8611N', name: 'Nồi cơm', baseUnit: 'cái' } }] }
    const spMau: any = { ...spKh, transaction: { count: async () => 1, findMany: async () => [txMau] } }
    const kMau = await lapKeHoach(spMau, {} as any, caiDat, dmMau, { loai: 'banhang', tu: new Date('2026-10-01'), den: new Date('2026-10-19'), schema: 's' })
    const pMau = kMau.dong[0].payload, dMau = pMau?.detail?.[0]
    dung('mẫu: tách thuế 8% giá đã gồm thuế — 444.444,44 · 1.777.777,76 · 142.222,22 (đúng số trong mẫu)',
        dMau?.unit_price === 444444.44 && dMau?.amount === 1777777.76 && dMau?.amount_oc === 1777777.76 && dMau?.vat_rate === 8 && dMau?.vat_amount === 142222.22,
        dMau && { u: dMau.unit_price, a: dMau.amount, v: dMau.vat_amount })
    dung('mẫu: mã định danh MISA trên dòng — inventory_item_id / unit_id / stock_id, ĐVT theo MISA',
        dMau?.inventory_item_id === 'vt-shd' && dMau?.unit_id === 'u-cai' && dMau?.stock_id === 'k-hh' && dMau?.unit_name === 'Cái',
        dMau && { i: dMau.inventory_item_id, u: dMau.unit_id, s: dMau.stock_id, n: dMau.unit_name })
    // HD031660 19/10: MISA "Cái" (dựng sẵn) và Kengi "Cái" (tổ hợp dấu) nhìn y hệt mà so thường ra KHÁC ⇒ cảnh báo oan
    dung('ĐVT: cùng chữ khác dạng mã hoá Unicode / hoa thường ⇒ coi là một, không cảnh báo lệch',
        cungDvt('Cái'.normalize('NFD'), 'cái'.normalize('NFC')) && !cungDvt('Cái', 'Hộp') && !kMau.dong[0].canhBao.some(c => c.startsWith('ĐVT khác MISA')), kMau.dong[0].canhBao)
    dung('mẫu: thu tiền mặt ⇒ reftype 3531, is_paid, Nợ 1111 / Có 5111',
        pMau?.reftype === 3531 && pMau?.is_paid === true && dMau?.debit_account === '1111' && dMau?.credit_account === '5111')
    dung('mẫu: kèm hoá đơn — include_invoice 1, sa_invoice (11 / 3560, is_get_new_id, is_posted), inv_date',
        pMau?.include_invoice === 1 && pMau?.sa_invoice?.voucher_type === 11 && pMau?.sa_invoice?.reftype === 3560 && pMau?.sa_invoice?.is_get_new_id === true
        && pMau?.sa_invoice?.is_posted === true && pMau?.inv_date === '2026-10-18', pMau?.sa_invoice)
    dung('mẫu: phiếu xuất kho (8 / 2020, ghi sổ tài chính + sổ kho), ngày YYYY-MM-DD, is_posted_finance, display_on_book 2',
        pMau?.in_outward?.voucher_type === 8 && pMau?.in_outward?.reftype === 2020 && pMau?.in_outward?.is_posted_inventory_book_finance === true
        && pMau?.refdate === '2026-10-18' && pMau?.posted_date === '2026-10-18' && pMau?.is_posted_finance === true && pMau?.display_on_book === 2, pMau?.in_outward)
    const thamChieu = kMau.dong[0].thamChieu || []
    dung('mẫu: reference nối phiếu xuất kho + hoá đơn về phiếu bán (org_refer_refid = org_refid phiếu bán)',
        thamChieu.length === 2 && thamChieu.every((r: any) => r.org_refer_refid === pMau?.org_refid && r.org_refer_reftype === 3531)
        && thamChieu[0].org_reftype === 2020 && thamChieu[1].org_reftype === 3560 && thamChieu[0].org_refid === pMau?.in_outward?.refid, thamChieu)
    dung('mẫu: tổng chứng từ = Σ dòng (1.919.999,98 — lệch làm tròn 2 số lẻ như mẫu, không cảnh báo)',
        pMau?.total_amount === 1919999.98 && pMau?.total_vat_amount === 142222.22 && !kMau.dong[0].canhBao.some(c => c.startsWith('Tổng thanh toán')), pMau?.total_amount)

    /* TÊN TRÊN DÒNG — chủ shop 29/11/2026: "tên vật tư lấy tên vật tư của misa chứ, còn phần bán hàng thì lấy theo tên của thuế".
     * Tên Kengi (KiotViet) khác tên MISA; "Tên hàng" in lên hoá đơn = "Diễn giải khi bán" của vật tư MISA, trống thì tên vật tư MISA. */
    const vtTen = (ten: string, tenBan: string | null) => ({ ...dmMau,
        vatTuTheoMa: new Map([['SHD8611N', { id: 'vt-shd', ma: 'SHD8611N', ten, tenBan, dvt: 'Cái', unitId: 'u-cai' }]]) })
    const txTen = { ...txMau, id: 't-ten', items: [{ ...txMau.items[0], productName: 'NCĐ Sunhouse 1.8L (KV)' }] }
    const spTen: any = { ...spMau, transaction: { count: async () => 1, findMany: async () => [txTen] } }
    const kyTen = { loai: 'banhang' as const, tu: new Date('2026-10-01'), den: new Date('2026-10-19'), schema: 's' }
    const dTen = (await lapKeHoach(spTen, {} as any, caiDat, vtTen('Nồi cơm điện 1.8L Sunhouse SHD8611N', 'Nồi cơm điện Sunhouse 1,8 lít SHD8611N'), kyTen)).dong[0].payload?.detail?.[0]
    dung('tên dòng: Tên vật tư = tên vật tư MISA (không lấy tên Kengi) · Diễn giải/Tên hàng = "Diễn giải khi bán" MISA',
        dTen?.inventory_item_name === 'Nồi cơm điện 1.8L Sunhouse SHD8611N' && dTen?.description === 'Nồi cơm điện Sunhouse 1,8 lít SHD8611N',
        dTen && { n: dTen.inventory_item_name, d: dTen.description })
    const dTen2 = (await lapKeHoach(spTen, {} as any, caiDat, vtTen('Nồi cơm điện 1.8L Sunhouse SHD8611N', null), kyTen)).dong[0].payload?.detail?.[0]
    dung('tên dòng: vật tư MISA không có Diễn giải khi bán ⇒ Tên hàng = tên vật tư MISA (vẫn không lấy tên Kengi)',
        dTen2?.inventory_item_name === 'Nồi cơm điện 1.8L Sunhouse SHD8611N' && dTen2?.description === 'Nồi cơm điện 1.8L Sunhouse SHD8611N',
        dTen2 && { n: dTen2.inventory_item_name, d: dTen2.description })
    const dTen3 = (await lapKeHoach(spTen, {} as any, caiDat, vtTen('', null), kyTen)).dong[0].payload?.detail?.[0]
    dung('tên dòng: vật tư MISA trống tên ⇒ lùi về tên dòng Kengi cho cả hai ô (không gửi chuỗi rỗng)',
        dTen3?.inventory_item_name === 'NCĐ Sunhouse 1.8L (KV)' && dTen3?.description === 'NCĐ Sunhouse 1.8L (KV)', dTen3 && { n: dTen3.inventory_item_name, d: dTen3.description })
    // mua hàng (trang quản trị): "Tên hàng trên danh mục" cũng là tên vật tư MISA; "Tên hàng" theo HĐ mua giữ tên dòng Kengi
    const phieuMua = { id: 'pn-1', code: 'PN000001', supplierId: null, supplierName: 'NCC lẻ', transactionDate: null, createdAt: new Date('2026-10-18T03:00:00Z'),
        totalDiscount: 0, vatAmount: 0, shippingFee: 0, importTax: 0, otherFees: 0, paidAmount: 0, paymentStatus: 'unpaid',
        items: [{ productId: 'p-shd', productName: 'NCĐ Sunhouse 1.8L (KV)', productSku: 'SHD8611N', quantity: 2, costPrice: 400000, total: 800000,
            product: { id: 'p-shd', sku: 'SHD8611N', name: 'Nồi cơm', baseUnit: 'Cái' } }] }
    const spMua: any = { ...spMau, importReceipt: { count: async () => 1, findMany: async () => [phieuMua] } }
    const dMua = (await lapKeHoach(spMua, {} as any, caiDat, vtTen('Nồi cơm điện 1.8L Sunhouse SHD8611N', 'Nồi cơm điện Sunhouse 1,8 lít SHD8611N'),
        { ...kyTen, loai: 'muahang' })).dong[0]?.payload?.detail?.[0]
    dung('mua hàng: Tên hàng trên danh mục = tên vật tư MISA · Tên hàng (theo HĐ mua) = tên dòng Kengi',
        dMua?.inventory_item_name === 'Nồi cơm điện 1.8L Sunhouse SHD8611N' && dMua?.description === 'NCĐ Sunhouse 1.8L (KV)', dMua && { n: dMua.inventory_item_name, d: dMua.description })

    // chiết khấu gộp vào đơn giá (mẫu không có cột chiết khấu): HD031660 — 2 × 302.400, giảm 6% ⇒ còn 568.512
    const txCk = { ...txMau, id: 't-ck', total: 568512, subtotal: 568512, payments: [], amountReceived: 0,
        items: [{ ...txMau.items[0], quantity: 2, unitPrice: 302400, lineTotal: 568512 }] }
    const kCk = await lapKeHoach({ ...spMau, transaction: { count: async () => 1, findMany: async () => [txCk] } }, {} as any, caiDat, dmMau,
        { loai: 'banhang', tu: new Date('2026-10-01'), den: new Date('2026-10-19'), schema: 's' })
    const dCk = kCk.dong[0].payload?.detail?.[0]
    dung('chiết khấu gộp vào đơn giá trước thuế — 263.200 · 526.400 + 42.112 = 568.512, không cột chiết khấu',
        dCk?.unit_price === 263200 && dCk?.amount === 526400 && dCk?.vat_amount === 42112 && dCk?.discount_amount === 0 && kCk.dong[0].payload?.total_amount === 568512,
        dCk && { u: dCk.unit_price, a: dCk.amount, v: dCk.vat_amount })
    /* Chủ shop 19/10/2026: "bán cho người tiêu dùng thì phải 1111 chứ, thu tiền mặt chứ" ⇒ phiếu người tiêu dùng LUÔN bán thu tiền mặt */
    dung('người tiêu dùng CHƯA thu tiền ⇒ vẫn ghi thu tiền mặt: reftype 3531, is_paid, Nợ 1111, cảnh báo "Kengi mới thu"',
        kCk.dong[0].payload?.reftype === 3531 && kCk.dong[0].payload?.is_paid === true && dCk?.debit_account === '1111'
        && kCk.dong[0].canhBao.some(c => c.startsWith('Kengi mới thu 0đ / 568.512đ')), { rt: kCk.dong[0].payload?.reftype, no: dCk?.debit_account, cb: kCk.dong[0].canhBao })
    const kBank = await lapKeHoach({ ...spMau, transaction: { count: async () => 1, findMany: async () => [{ ...txMau, id: 't-bank', payments: [{ type: 'bank', amount: 1920000 }] }] } },
        {} as any, caiDat, dmMau, { loai: 'banhang', tu: new Date('2026-10-01'), den: new Date('2026-10-19'), schema: 's' })
    dung('người tiêu dùng CHUYỂN KHOẢN ⇒ vẫn 3531 / Nợ 1111 (không 3537 / 1121), cảnh báo nói rõ',
        kBank.dong[0].payload?.reftype === 3531 && kBank.dong[0].payload?.detail?.[0]?.debit_account === '1111'
        && kBank.dong[0].canhBao.some(c => c.startsWith('Kengi ghi chuyển khoản')), { rt: kBank.dong[0].payload?.reftype, cb: kBank.dong[0].canhBao })
    // phiếu Lấy HĐ của khách có MST: luật thanh toán như cũ — chưa thu ⇒ bán chịu Nợ 131 (có mã đối tượng); chuyển khoản đủ ⇒ 3537 / Nợ 1121
    const txHdNo = { ...txMau, id: 't-hd-no', customerId: 'c-1', customer: tx('1', '0102373667', 'KH0001').customer, layHoaDon: true, payments: [], amountReceived: 0 }
    const kHdNo = await lapKeHoach({ ...spMau, transaction: { count: async () => 1, findMany: async () => [txHdNo] } }, {} as any, caiDat, dmMau,
        { loai: 'banhang', tu: new Date('2026-10-01'), den: new Date('2026-10-19'), schema: 's' })
    const pHdNo = kHdNo.dong[0].payload
    dung('phiếu Lấy HĐ khách có MST, chưa thu ⇒ bán chịu 3530, is_paid false, Nợ 131, mang mã đối tượng theo MST',
        pHdNo?.reftype === 3530 && pHdNo?.is_paid === false && pHdNo?.detail?.[0]?.debit_account === '131' && pHdNo?.account_object_code === '0102373667'
        && pHdNo?.account_object_name !== NHAN_TIEU_DUNG, { rt: pHdNo?.reftype, ma: pHdNo?.account_object_code, ten: pHdNo?.account_object_name })
    const kHdCk = await lapKeHoach({ ...spMau, transaction: { count: async () => 1, findMany: async () => [{ ...txHdNo, id: 't-hd-ck', payments: [{ type: 'bank', amount: 1920000 }], amountReceived: 1920000 }] } },
        {} as any, caiDat, dmMau, { loai: 'banhang', tu: new Date('2026-10-01'), den: new Date('2026-10-19'), schema: 's' })
    dung('phiếu Lấy HĐ khách có MST, chuyển khoản đủ ⇒ 3537 / Nợ 1121',
        kHdCk.dong[0].payload?.reftype === 3537 && kHdCk.dong[0].payload?.detail?.[0]?.debit_account === '1121', kHdCk.dong[0].payload?.reftype)

    // tắt kèm hoá đơn / không ghi thuế
    const caiDatTat = docCaiDat(JSON.stringify({ branchId: 'cn1', maKho: 'HH', kemHoaDon: false, thueSuat: null }))
    const kTat = await lapKeHoach(spMau, {} as any, caiDatTat, dmMau, { loai: 'banhang', tu: new Date('2026-10-01'), den: new Date('2026-10-19'), schema: 's' })
    const pTat = kTat.dong[0].payload
    dung('Thiết lập tắt kèm hoá đơn + không ghi thuế ⇒ include_invoice 0, không sa_invoice, giá giữ nguyên, thuế 0',
        pTat?.include_invoice === 0 && !pTat?.sa_invoice && pTat?.detail?.[0]?.unit_price === 480000 && pTat?.detail?.[0]?.vat_amount === 0 && pTat?.detail?.[0]?.vat_rate === undefined,
        pTat?.detail?.[0])
    dung('thiết lập thuế: mặc định 8 · gồm thuế · kèm HĐ; giá trị lạ ⇒ 8; null giữ null',
        docCaiDat(null).thueSuat === 8 && docCaiDat(null).giaGomThue === true && docCaiDat(null).kemHoaDon === true
        && docCaiDat(JSON.stringify({ thueSuat: 7 })).thueSuat === 8 && docCaiDat(JSON.stringify({ thueSuat: 10 })).thueSuat === 10
        && docCaiDat(JSON.stringify({ thueSuat: null })).thueSuat === null)

    /* Chủ shop 01/01/2027: «sửa lại VAT nay 10% full». Mức 8% hết hạn 31/12/2026: cài 8 thì phiếu từ 01/01/2027 ghi 10%, phiếu năm 2026 đẩy muộn
     * vẫn 8%. Ngày là ngày VN của PHIẾU (transactionDate trước, rồi createdAt), không phải ngày gửi. */
    const dayNgay = async (them: any, cai: any = {}) => {
        const k = await lapKeHoach({ ...spMau, transaction: { count: async () => 1, findMany: async () => [{ ...txMau, id: 't-ngay', ...them }] } }, {} as any,
            docCaiDat(JSON.stringify({ branchId: 'cn1', maKho: 'HH', ...cai })), dmMau, { loai: 'banhang', tu: new Date('2026-12-01'), den: new Date('2027-01-31'), schema: 's' })
        const p = k.dong[0].payload, d = p?.detail?.[0]
        return { muc: d?.vat_rate, gia: d?.unit_price, tien: d?.amount, thue: d?.vat_amount, tong: p?.total_amount, ngay: p?.inv_date, cb: k.dong[0].canhBao.join(' | ') }
    }
    const cuoi26 = { createdAt: new Date('2026-12-31T16:30:00Z') }, dau27 = { createdAt: new Date('2026-12-31T17:30:00Z') }   // 23:30 và 00:30 giờ VN
    const n26 = await dayNgay(cuoi26), n27 = await dayNgay(dau27)
    dung('phiếu 23:30 ngày 31/12/2026 ⇒ vẫn 8% (444.444,44 · 1.777.777,76 · 142.222,22)',
        n26.ngay === '2026-12-31' && n26.muc === 8 && n26.gia === 444444.44 && n26.tien === 1777777.76 && n26.thue === 142222.22 && n26.cb.includes('Tách thuế 8%'), n26)
    dung('phiếu 00:30 ngày 01/01/2027 ⇒ 10% (436.363,64 · 1.745.454,56 · 174.545,46), tổng vẫn bằng giá bán, câu báo nói 10%',
        n27.ngay === '2027-01-01' && n27.muc === 10 && n27.gia === 436363.64 && n27.tien === 1745454.56 && n27.thue === 174545.46
        && Math.abs((n27.tong || 0) - 1920000) < 1 && n27.cb.includes('Tách thuế 10%') && !n27.cb.includes('8%'), n27)
    const muon = await dayNgay({ transactionDate: new Date('2026-12-30T03:00:00Z'), createdAt: new Date('2027-01-02T03:00:00Z') })
    dung('bán 30/12/2026, nhập vào Kengi ngày 02/01/2027 ⇒ theo ngày BÁN: 8%', muon.muc === 8 && muon.ngay === '2026-12-30', muon)
    const congThem = await dayNgay(dau27, { giaGomThue: false })
    dung('giá chưa gồm thuế, phiếu năm 2027 ⇒ giữ giá 480.000, cộng thêm 10% (192.000)',
        congThem.gia === 480000 && congThem.muc === 10 && congThem.thue === 192000 && congThem.cb.includes('Cộng thêm thuế 10%'), congThem)
    const mucKhac = await Promise.all([0, 5, 10].flatMap(m => [cuoi26, dau27].map(async n => (await dayNgay(n, { thueSuat: m })).muc === m)))
    dung('cài 0 / 5 / 10 thì năm nào cũng giữ nguyên mức đã cài', mucKhac.length === 6 && mucKhac.every(Boolean), mucKhac)
    const khongGhi = await dayNgay(dau27, { thueSuat: null })
    dung('cài «không ghi thuế» ⇒ phiếu năm 2027 vẫn không ghi thuế', khongGhi.muc === undefined && khongGhi.thue === 0 && khongGhi.gia === 480000, khongGhi)
    const coThue = await dayNgay({ ...dau27, subtotal: 1920000, tax: 153600, total: 2073600 })
    dung('phiếu đã ghi sẵn tiền thuế ⇒ luôn theo phiếu, không đổi mức', coThue.muc === 8 && coThue.thue === 153600, coThue)

    // khách CÓ MST mà MISA chưa có ⇒ tạo đối tượng (mã = MST) trước khi gửi phiếu, phiếu sẵn sàng
    const txMoi = tx('7', '0311111111', 'KH0007')
    txMoi.customer = { ...txMoi.customer, name: 'Cty Mới', invoiceCompanyName: 'CÔNG TY TNHH MỚI', invoiceAddress: '1 Lê Lợi' } as any
    const kMoi = await lapKeHoach({ ...spKh, transaction: { count: async () => 1, findMany: async () => [txMoi] } }, {} as any, caiDat, dm,
        { loai: 'banhang', tu: new Date('2026-10-01'), den: new Date('2026-10-19'), schema: 's' })
    const tdMoi = kMoi.dong[0].tuDien?.[0]
    dung('khách MST chưa có trên MISA ⇒ phiếu sẵn sàng + đối tượng tạo kèm (mã = MST, tên công ty, địa chỉ HĐ, tổ chức)',
        kMoi.dong[0].trangThai === 'san_sang' && kMoi.dong[0].payload?.account_object_code === '0311111111' && tdMoi?.payload?.account_object_code === '0311111111'
        && tdMoi?.payload?.dictionary_type === 1 && tdMoi?.payload?.account_object_name === 'CÔNG TY TNHH MỚI' && tdMoi?.payload?.address === '1 Lê Lợi'
        && tdMoi?.payload?.company_tax_code === '0311111111' && tdMoi?.payload?.account_object_type === 0 && tdMoi?.localId === 'kh:c-7',
        { tt: kMoi.dong[0].trangThai, lyDo: kMoi.dong[0].lyDo, td: tdMoi?.payload })

    /* Chủ shop 19/10/2026: "khách nào có yêu cầu xuất HĐ thì mới xuất qua MST người ta, còn lại xuất qua khách tiêu dùng" */
    const txKhongHd = { ...tx('10', '0311111111', 'KH0010'), layHoaDon: false }
    const kKhongHd = await lapKeHoach({ ...spKh, transaction: { count: async () => 1, findMany: async () => [txKhongHd] } }, {} as any, caiDat, dm,
        { loai: 'banhang', tu: new Date('2026-10-01'), den: new Date('2026-10-19'), schema: 's' })
    const dKhongHd = kKhongHd.dong[0], pKhongHd = dKhongHd.payload
    dung('khách CÓ MST nhưng phiếu không "Lấy HĐ" ⇒ "Bán cho người tiêu dùng", không mã / MST, KHÔNG tạo đối tượng, thu tiền mặt 1111',
        dKhongHd.trangThai === 'san_sang' && pKhongHd?.account_object_name === NHAN_TIEU_DUNG && !('account_object_code' in (pKhongHd || {}))
        && pKhongHd?.account_object_tax_code === undefined && !dKhongHd.tuDien && pKhongHd?.reftype === 3531 && pKhongHd?.detail?.[0]?.debit_account === '1111'
        && dKhongHd.canhBao.some(c => c.startsWith('Phiếu không "Lấy HĐ" (khách có MST 0311111111')), { tt: dKhongHd.trangThai, lyDo: dKhongHd.lyDo, cb: dKhongHd.canhBao })

    /* Chủ shop 19/10/2026: "2 dạng khách: 1 khách luôn luôn lấy hoá đơn, còn 1 dạng thì tuỳ hứng" ⇒ khách luôn lấy HĐ (Customer.luonLayHoaDon)
     * xuất theo MST dù phiếu CHƯA bật Lấy HĐ (phiếu cũ không tự bật — xem batLayHoaDonKhachLuonLay) */
    const txLuon = { ...tx('11', '0102373667', 'KH0001'), layHoaDon: false }
    txLuon.customer = { ...txLuon.customer, luonLayHoaDon: true } as any
    const kLuon = await lapKeHoach({ ...spKh, transaction: { count: async () => 1, findMany: async () => [txLuon] } }, {} as any, caiDat, dm,
        { loai: 'banhang', tu: new Date('2026-10-01'), den: new Date('2026-10-19'), schema: 's' })
    const dLuon = kLuon.dong[0]
    dung('khách "luôn lấy hoá đơn" + MST, phiếu chưa bật Lấy HĐ ⇒ xuất theo MST (mã 0102373667), không phải người tiêu dùng',
        dLuon.trangThai === 'san_sang' && dLuon.payload?.account_object_code === '0102373667' && dLuon.payload?.account_object_name !== NHAN_TIEU_DUNG
        && dLuon.canhBao.some(c => c.startsWith('Khách "luôn lấy hoá đơn"')) && !dLuon.canhBao.some(c => c.includes('người mua "Bán cho người tiêu dùng"')),
        { tt: dLuon.trangThai, ma: dLuon.payload?.account_object_code, cb: dLuon.canhBao })
    const txLuonKhongMst = { ...tx('12', '', 'KH0012'), layHoaDon: false }
    txLuonKhongMst.customer = { ...txLuonKhongMst.customer, luonLayHoaDon: true } as any
    const kLuonKhongMst = await lapKeHoach({ ...spKh, transaction: { count: async () => 1, findMany: async () => [txLuonKhongMst] } }, {} as any, caiDat, dm,
        { loai: 'banhang', tu: new Date('2026-10-01'), den: new Date('2026-10-19'), schema: 's' })
    dung('khách "luôn lấy hoá đơn" mà KHÔNG có MST ⇒ vẫn "Bán cho người tiêu dùng"',
        kLuonKhongMst.dong[0].payload?.account_object_name === NHAN_TIEU_DUNG, kLuonKhongMst.dong[0].payload?.account_object_name)

    // nhịp tự bật Lấy HĐ cho khách luôn lấy HĐ: chỉ phiếu từ mốc `tu`, chỉ phiếu chưa bật, chỉ trạng thái đã bán
    let whereBat: any = null, dataBat: any = null, whereKhach: any = null, goiGhi = 0
    const tuBat = new Date('2026-10-18T00:00:00+07:00')
    const spBat = (ds: { id: string }[]) => ({
        customer: { findMany: async ({ where }: any) => { whereKhach = where; return ds } },
        transaction: { updateMany: async ({ where, data }: any) => { goiGhi++; whereBat = where; dataBat = data; return { count: 3 } } },
    })
    const soBat = await batLayHoaDonKhachLuonLay(spBat([{ id: 'c-1' }, { id: 'c-2' }]), tuBat)
    dung('nhịp: bật Lấy HĐ cho phiếu của khách luôn lấy HĐ (lọc theo DANH SÁCH id, không lọc qua quan hệ) — chỉ phiếu chưa bật, đã bán, từ hôm qua',
        soBat === 3 && whereKhach?.luonLayHoaDon === true && dataBat?.layHoaDon === true && whereBat?.layHoaDon === false
        && JSON.stringify(whereBat?.customerId) === JSON.stringify({ in: ['c-1', 'c-2'] }) && whereBat?.customer === undefined
        && Array.isArray(whereBat?.status?.in) && whereBat.status.in.includes('completed')
        && JSON.stringify(whereBat?.OR) === JSON.stringify([{ transactionDate: { gte: tuBat } }, { transactionDate: null, createdAt: { gte: tuBat } }]), whereBat)
    goiGhi = 0
    const soBat0 = await batLayHoaDonKhachLuonLay(spBat([]), tuBat)
    dung('nhịp: chưa có khách luôn lấy HĐ ⇒ không ghi gì, trả 0', soBat0 === 0 && goiGhi === 0, { soBat0, goiGhi })

    /* ── TỰ ĐỘNG ĐẨY THEO GIỜ (chủ shop 20/10/2026: "cron tự động đẩy theo ngày giờ luôn") — lib/misaTuDong.ts ── */
    const cdTd = (tuDong: any, tuDongLan: any = null) => docCaiDat(JSON.stringify({ branchId: 'cn1', maKho: 'HH', tuDong, tuDongLan }))
    dung('thiết lập tự đẩy: mặc định TẮT, 07:00, phiếu hôm qua, mọi phiếu; giờ sai ⇒ 07:00; "hom_nay" giữ; tuDongLan hỏng ⇒ null',
        JSON.stringify(docCaiDat(null).tuDong) === JSON.stringify({ bat: false, gio: '07:00', ngay: 'hom_qua', chiLayHoaDon: false })
        && cdTd({ bat: true, gio: '25:00' }).tuDong.gio === '07:00' && cdTd({ bat: true, gio: '22:30', ngay: 'hom_nay' }).tuDong.ngay === 'hom_nay'
        && cdTd({ bat: 'co' }).tuDong.bat === false && cdTd({}, { khong: 1 }).tuDongLan === null && cdTd({}, { ngay: '2026-10-20', batDau: 'x', xong: true }).tuDongLan?.xong === true)
    const luc = (gioVn: string, ngay = '2026-10-20') => new Date(`${ngay}T${gioVn}:00+07:00`)
    const batTd = { bat: true, gio: '07:00', ngay: 'hom_qua', chiLayHoaDon: false }
    dung('tới lượt: tắt ⇒ không · 06:59 ⇒ chưa tới giờ · 07:00 ⇒ được · đã xong hôm nay ⇒ không · lượt hôm qua ⇒ được',
        denLuot(cdTd({ ...batTd, bat: false }), luc('09:00')).lyDo === 'tat' && denLuot(cdTd(batTd), luc('06:59')).lyDo === 'chua-den-gio'
        && denLuot(cdTd(batTd), luc('07:00')).duoc && denLuot(cdTd(batTd, { ngay: '2026-10-20', batDau: luc('07:01').toISOString(), xong: true }), luc('09:00')).lyDo === 'da-chay'
        && denLuot(cdTd(batTd, { ngay: '2026-10-19', batDau: luc('07:01', '2026-10-19').toISOString(), xong: true }), luc('07:05')).duoc)
    const dangChay = { ngay: '2026-10-20', batDau: luc('07:00').toISOString(), xong: false }
    dung('lượt đang chạy ⇒ bản máy khác không chạy chen; treo quá 20 phút ⇒ được giành lại',
        denLuot(cdTd(batTd, dangChay), luc('07:10')).lyDo === 'dang-chay' && denLuot(cdTd(batTd, dangChay), new Date(luc('07:00').getTime() + TREO_MS + 1000)).duoc)
    const kpQua = khoangNgayPhieu(cdTd(batTd), luc('00:30')), kpNay = khoangNgayPhieu(cdTd({ ...batTd, ngay: 'hom_nay' }), luc('23:00'))
    dung('ngày phiếu: "hôm qua" lúc 00:30 ngày 20/10 ⇒ phiếu 19/10 trọn ngày giờ VN · "hôm nay" lúc 23:00 ⇒ 20/10',
        kpQua.ngay === '2026-10-19' && kpQua.tu.toISOString() === '2026-10-18T17:00:00.000Z' && kpQua.den.toISOString() === '2026-10-19T16:59:59.999Z'
        && kpNay.ngay === '2026-10-20', { kpQua, kpNay })

    // MisaConfig giả: updateMany CHỈ ghi khi pushConfig vẫn là chuỗi lúc đọc (như Postgres); `chenGiua` = người khác ghi ngay sau lần đọc
    const cfgGia = (raw: string | null, chenGiua?: (r: string | null) => string | null) => {
        const o: any = { raw, soGhi: 0, soDoc: 0 }
        o.sp = {
            misaConfig: {
                findUnique: async () => { o.soDoc++; const kq = { id: 'default', appId: 'a', accessCode: 'b', orgCompanyCode: 'c', pushConfig: o.raw }; if (chenGiua && o.soDoc === 1) o.raw = chenGiua(o.raw); return kq },
                updateMany: async ({ where, data }: any) => { if (where.pushConfig === o.raw) { o.raw = data.pushConfig; o.soGhi++; return { count: 1 } } return { count: 0 } },
            },
        }
        return o
    }
    const c1 = cfgGia(JSON.stringify({ maKho: 'HH' }), r => JSON.stringify({ ...JSON.parse(r!), maKho: 'KHO2' }))
    const kqCap = await capNhatCaiDat(c1.sp, cu => ({ ...cu, thueSuat: 10 }))
    dung('ghi so-rồi-ghi: có người ghi chen giữa ⇒ đọc lại, giữ thay đổi của họ (kho KHO2) + của mình (thuế 10%)',
        kqCap?.thueSuat === 10 && JSON.parse(c1.raw).maKho === 'KHO2' && JSON.parse(c1.raw).thueSuat === 10 && c1.soGhi === 1, c1.raw)
    const c2 = cfgGia(JSON.stringify({ maKho: 'HH' }))
    dung('ghi so-rồi-ghi: hàm đổi trả null ⇒ không ghi gì', (await capNhatCaiDat(c2.sp, () => null)) === null && c2.soGhi === 0)

    // một lượt tự đẩy với MISA giả
    const goi: any = { keHoach: null as any, guiIds: [] as string[], danhMuc: 0 }
    const ptGia: any = {
        docDanhMuc: async () => { goi.danhMuc++; return dm },
        lapKeHoach: async (_sp: any, _c: any, cd: any, _dm: any, ts: any) => {
            goi.keHoach = { ts, chiLay: ts.chiLayHoaDon, gio: cd.tuDong.gio }
            return { dong: [{ localId: 'a', refNo: 'HD1', trangThai: 'san_sang' }, { localId: 'b', refNo: 'HD2', trangThai: 'thieu' }, { localId: 'c', refNo: 'HD3', trangThai: 'san_sang' }, { localId: 'd', refNo: 'HD4', trangThai: 'da_day' }],
                dem: { san_sang: 2, thieu: 1, da_day: 1, da_co: 0, bo_qua: 0 }, canhBaoChung: [] }
        },
        guiDi: async (_sp: any, _c: any, loai: string, ds: any[]) => { goi.guiIds = ds.map(d => d.localId); goi.loai = loai; return { daGui: 1, loi: [{ refNo: 'HD3', loi: 'MISA chê' }], xuLy: [] } },
    }
    const c3 = cfgGia(JSON.stringify({ maKho: 'HH', tuDong: { ...batTd, chiLayHoaDon: true } }))
    const kqTd = await tuDongDayMotCuaHang(c3.sp, 's', luc('07:04'), ptGia)
    const lanTd = JSON.parse(c3.raw).tuDongLan
    dung('tới giờ ⇒ giành lượt, dựng kế hoạch phiếu HÔM QUA (19/10) đúng bộ lọc Lấy HĐ, gửi ĐÚNG phiếu sẵn sàng, ghi kết quả vào thiết lập',
        goi.keHoach?.ts?.tu?.toISOString() === '2026-10-18T17:00:00.000Z' && goi.keHoach?.chiLay === true && goi.loai === 'banhang'
        && JSON.stringify(goi.guiIds) === JSON.stringify(['a', 'c']) && lanTd?.xong === true && lanTd?.ngay === '2026-10-20' && lanTd?.ngayPhieu === '2026-10-19'
        && lanTd?.daGui === 1 && lanTd?.sanSang === 2 && lanTd?.loi === 1 && lanTd?.thieu === 1 && lanTd?.tong === 4 && String(lanTd?.ghiChu).includes('HD3: MISA chê')
        && kqTd.startsWith('1/2 phiếu'), { kqTd, lanTd, goi })
    goi.guiIds = []; goi.danhMuc = 0
    const kqLan2 = await tuDongDayMotCuaHang(c3.sp, 's', luc('07:09'), ptGia)
    dung('nhịp sau cùng ngày ⇒ không chạy lại (đã xong hôm nay)', kqLan2 === '' && goi.guiIds.length === 0 && goi.danhMuc === 0)
    // bản máy khác giành trước: ngay sau lần đọc đầu, dòng MisaConfig đã ghi "đang chạy" ⇒ lần ghi giành của mình hỏng, đọc lại thấy đang chạy
    const c4 = cfgGia(JSON.stringify({ maKho: 'HH', tuDong: batTd }),
        r => JSON.stringify({ ...JSON.parse(r!), tuDongLan: { ngay: '2026-10-20', batDau: luc('07:04').toISOString(), xong: false } }))
    const kqChen = await tuDongDayMotCuaHang(c4.sp, 's', luc('07:04'), ptGia)
    dung('hai bản máy cùng nhận nhịp: bản giành sau KHÔNG gửi gì', kqChen === '' && goi.guiIds.length === 0 && goi.danhMuc === 0, c4.raw)
    const c5 = cfgGia(JSON.stringify({ maKho: 'HH', tuDong: batTd }))
    const ptLoi: any = { ...ptGia, docDanhMuc: async () => { throw new Error('MISA: sai App ID') } }
    const kqLoi = await tuDongDayMotCuaHang(c5.sp, 's', luc('08:00'), ptLoi)
    const lanLoi = JSON.parse(c5.raw).tuDongLan
    dung('MISA hỏng giữa chừng ⇒ lượt vẫn đóng (xong) kèm lỗi nguyên văn — không treo "đang chạy" cả ngày',
        lanLoi?.xong === true && String(lanLoi?.ghiChu).includes('sai App ID') && kqLoi.startsWith('0/'), lanLoi)
    dung('MISA trả lời rồi từ chối ⇒ KHÔNG hẹn thử lại, nhịp sau không chạy nữa',
        lanLoi?.thuLaiLuc === undefined && denLuot(docCaiDat(c5.raw), luc('12:00')).lyDo === 'da-chay')

    /* ── KHÔNG GỌI ĐƯỢC MÁY CHỦ MISA (ngắt kết nối đúng giờ chạy: đóng lượt luôn thì phiếu cả ngày không lên) ── */
    const matMang = () => { const e = new MisaError('Không gọi được máy chủ MISA (đã thử 5 lần): MISA ngắt kết nối (ECONNRESET)'); e.matMang = true; return e }
    let soLanDoc = 0
    const ptRot: any = { ...ptGia, docDanhMuc: async () => { soLanDoc++; if (soLanDoc === 1) throw matMang(); return dm } }
    const c6 = cfgGia(JSON.stringify({ maKho: 'HH', tuDong: batTd }))
    goi.guiIds = []
    await tuDongDayMotCuaHang(c6.sp, 's', luc('08:00'), ptRot)
    const lanHen = JSON.parse(c6.raw).tuDongLan
    dung('không gọi được MISA ⇒ hẹn chạy lại sau 10 phút, lời nhắc có giờ hẹn cho người xem, chưa gửi gì',
        lanHen?.thuLaiLuc === new Date(luc('08:00').getTime() + THU_LAI_SAU_MS).toISOString() && THU_LAI_SAU_MS === 600_000
        && String(lanHen?.ghiChu).startsWith('Lỗi:') && String(lanHen?.ghiChu).includes('tự thử lại từ 08:10') && goi.guiIds.length === 0, lanHen)
    const kqSom = await tuDongDayMotCuaHang(c6.sp, 's', luc('08:05'), ptRot)
    dung('nhịp 5 phút sau ⇒ chưa tới giờ hẹn, không gọi MISA',
        kqSom === '' && soLanDoc === 1 && denLuot(docCaiDat(c6.raw), luc('08:05')).lyDo === 'cho-thu-lai')
    const kqLai = await tuDongDayMotCuaHang(c6.sp, 's', luc('08:10'), ptRot)
    const lanLai = JSON.parse(c6.raw).tuDongLan
    dung('tới giờ hẹn ⇒ chạy lại, gửi đúng phiếu sẵn sàng rồi đóng lượt (bỏ giờ hẹn cũ)',
        kqLai.startsWith('1/2 phiếu') && JSON.stringify(goi.guiIds) === JSON.stringify(['a', 'c']) && lanLai?.xong === true && lanLai?.thuLaiLuc === undefined, lanLai)
    const kqSauLai = await tuDongDayMotCuaHang(c6.sp, 's', luc('08:15'), ptRot)
    dung('chạy lại được rồi ⇒ nhịp sau không chạy nữa', kqSauLai === '' && soLanDoc === 2)
    dung('nhịp tới sớm hơn giờ hẹn chưa đầy một giây ⇒ vẫn chạy, không trễ thêm một nhịp',
        denLuot(docCaiDat(JSON.stringify({ tuDong: batTd, tuDongLan: lanHen })), new Date(luc('08:10').getTime() - 700)).duoc)

    /* MISA ngắt từ tối tới sáng hôm sau ⇒ chỉ thử lại trong ngày thì vẫn mất phiếu: phải làm nốt qua nửa đêm */
    let misaHong = true
    const kyDay: string[] = []
    const ptDem: any = {
        ...ptGia,
        docDanhMuc: async () => { if (misaHong) throw matMang(); return dm },
        lapKeHoach: async (sp: any, c: any, cd: any, d: any, ts: any) => { kyDay.push(`${gioVN(ts.tu).ngay}→${gioVN(ts.den).ngay}`); return ptGia.lapKeHoach(sp, c, cd, d, ts) },
    }
    const batToi = { ...batTd, gio: '20:00', ngay: 'hom_nay' }
    const MAI = '2026-10-21'
    const chay = (c: any, gio: string, ngay?: string) => tuDongDayMotCuaHang(c.sp, 's', luc(gio, ngay), ptDem)
    const lanCua = (c: any) => JSON.parse(c.raw).tuDongLan
    const c7 = cfgGia(JSON.stringify({ maKho: 'HH', tuDong: batToi }))
    await chay(c7, '23:54')
    const khuya1 = lanCua(c7)
    await chay(c7, '00:04', MAI)
    const khuya2 = lanCua(c7)
    dung('rớt sát nửa đêm ⇒ hẹn sang 00:04; 00:04 vẫn rớt ⇒ hẹn tiếp, ghi đúng ngày giờ chạy thật mà vẫn là lượt của hôm trước',
        khuya1?.thuLaiLuc === luc('00:04', MAI).toISOString() && khuya2?.ngay === MAI && khuya2?.luotCua === '2026-10-20' && khuya2?.ngayPhieu === '2026-10-20'
        && khuya2?.thuLaiLuc === luc('00:14', MAI).toISOString(), { khuya1, khuya2 })
    misaHong = false
    await chay(c7, '00:14', MAI)
    dung('00:14 gọi được ⇒ đẩy phiếu của HÔM TRƯỚC (20/10), đóng lượt', JSON.stringify(kyDay) === JSON.stringify(['2026-10-20→2026-10-20'])
        && lanCua(c7)?.xong === true && lanCua(c7)?.thuLaiLuc === undefined && lanCua(c7)?.daGui === 1, { kyDay, lan: lanCua(c7) })
    const kqSang = await chay(c7, '09:00', MAI)
    await chay(c7, '20:04', MAI)
    dung('làm nốt lúc 00:14 KHÔNG ăn mất lượt 20:00 của ngày mới: sáng đứng yên, tối đẩy phiếu 21/10',
        kqSang === '' && JSON.stringify(kyDay) === JSON.stringify(['2026-10-20→2026-10-20', '2026-10-21→2026-10-21'])
        && lanCua(c7)?.ngayPhieu === MAI && lanCua(c7)?.luotCua === undefined, { kyDay, lan: lanCua(c7) })

    misaHong = true; kyDay.length = 0
    const c8 = cfgGia(JSON.stringify({ maKho: 'HH', tuDong: batToi }))
    await chay(c8, '20:04'); await chay(c8, '19:54', MAI)
    const toiGioMoi = denLuot(docCaiDat(c8.raw), luc('20:00', MAI))
    await chay(c8, '20:00', MAI)
    const ganh1 = lanCua(c8)
    misaHong = false
    await chay(c8, '20:10', MAI)
    const ganh2 = lanCua(c8)
    dung('hỏng suốt tới giờ chạy hôm sau ⇒ lượt mới chạy ngay và gánh cả phiếu hôm trước; hỏng tiếp vẫn nhớ; gọi được thì đẩy đủ 20→21/10',
        toiGioMoi.duoc && ganh1?.phieuTu === '2026-10-20' && ganh1?.ngayPhieu === MAI && ganh1?.luotCua === undefined && !!ganh1?.thuLaiLuc
        && JSON.stringify(kyDay) === JSON.stringify(['2026-10-20→2026-10-21']) && ganh2?.thuLaiLuc === undefined, { toiGioMoi, ganh1, ganh2, kyDay })
    dung('gánh xong ⇒ lượt sau chỉ còn phiếu của ngày nó', khoangNgayPhieu(docCaiDat(c8.raw), luc('20:00', '2026-10-22')).phieuTu === '2026-10-22'
        && denLuot(docCaiDat(c8.raw), luc('20:20', MAI)).lyDo === 'da-chay')

    const doCu = { ngay: '2026-10-18', batDau: luc('20:04', '2026-10-18').toISOString(), xong: true, ngayPhieu: '2026-10-18', thuLaiLuc: luc('20:14', '2026-10-18').toISOString() }
    dung('lượt dở bỏ quá một ngày (tắt tự đẩy rồi bật lại) ⇒ KHÔNG tự lôi phiếu cũ ra đẩy',
        denLuot(cdTd(batToi, doCu), luc('21:00', '2026-10-19')).duoc && denLuot(cdTd(batToi, doCu), luc('10:00')).lyDo === 'chua-den-gio'
        && khoangNgayPhieu(cdTd(batToi, doCu), luc('20:00')).phieuTu === '2026-10-20')
    const treoCu = { ngay: '2026-10-19', batDau: luc('23:50', '2026-10-19').toISOString(), xong: false }
    const kpTreo = khoangNgayPhieu(cdTd(batToi, treoCu), luc('00:15'))
    dung('bản máy chết lúc 23:50 ⇒ 00:05 còn coi là đang chạy, 00:15 làm nốt đúng phiếu hôm trước (bản ghi cũ không có ngày phiếu cũng suy ra được)',
        denLuot(cdTd(batToi, treoCu), luc('00:05')).lyDo === 'dang-chay' && denLuot(cdTd(batToi, treoCu), luc('00:15')).duoc
        && kpTreo.luotCua === '2026-10-19' && kpTreo.ngay === '2026-10-19' && kpTreo.phieuTu === '2026-10-19', kpTreo)

    // 25 phiếu gửi theo mẻ 10, đứt ở mẻ thứ hai rồi 10 phút sau gửi nốt
    let dut = true
    const dsPhieu = (n: number, tu = 0, trangThai = 'san_sang') => Array.from({ length: n }, (_, i) => ({ localId: `p${tu + i}`, refNo: `HD${tu + i}`, trangThai, payload: {} }))
    const ptDut: any = {
        docDanhMuc: async () => dm,
        lapKeHoach: async () => ({ dong: dut ? dsPhieu(25) : [...dsPhieu(10, 0, 'da_day'), ...dsPhieu(15, 10)], dem: { thieu: 0 }, canhBaoChung: [] }),
        guiDi: async (_sp: any, _c: any, _l: string, d: any[], kq: any) => { if (dut) { kq.daGui = 10; throw matMang() } return { daGui: d.length, loi: [], xuLy: [] } },
    }
    const c9 = cfgGia(JSON.stringify({ maKho: 'HH', tuDong: batTd }))
    await tuDongDayMotCuaHang(c9.sp, 's', luc('08:00'), ptDut)
    const nua = lanCua(c9)
    dut = false
    const kqNot = await tuDongDayMotCuaHang(c9.sp, 's', luc('08:10'), ptDut)
    dung('đứt giữa chừng ⇒ báo đúng 10/25 đã lên, hẹn thử lại; gửi nốt xong ⇒ 25/25',
        nua?.daGui === 10 && nua?.sanSang === 25 && !!nua?.thuLaiLuc && kqNot.startsWith('25/25 phiếu') && lanCua(c9)?.tong === 25, { nua, cuoi: lanCua(c9) })

    /* Gọi MISA thật qua fetch GIẢ — không mạng. n = lần gọi thứ mấy (token đếm riêng) */
    const fetchGoc = globalThis.fetch
    const nghiGoc = NGHI_ROT_MANG_MS.splice(0, NGHI_ROT_MANG_MS.length, 1, 1, 1, 1)
    const cr = { appId: 'app-gia', accessCode: 'ma-gia', orgCompanyCode: 'cty-gia' }
    const dem = { token: 0, goi: 0 }
    const rot = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })
    const quaHan = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
    const tra = (o: any, status = 200) => new Response(JSON.stringify(o), { status })
    const tokenOk = () => tra({ Success: true, Data: { access_token: 'tk' } })
    const khoOk = () => tra({ Success: true, Data: [{ stock_code: 'HH' }] })
    const dat = (tk: (n: number) => any, g: (n: number) => any = khoOk) => {
        dem.token = 0; dem.goi = 0; clearMisaToken()
        globalThis.fetch = (async (url: any) => { const la = /connect$|token$/.test(String(url)); const r = la ? tk(++dem.token) : g(++dem.goi); if (r instanceof Error) throw r; return r }) as any
    }
    const docKho = () => MISA.danhMuc(cr, 3, {}, { take: 5, maxPages: 1 }).then(r => ({ so: r.items.length, loi: null as any }), e => ({ so: -1, loi: e }))
    const xinToken = () => getMisaToken(cr).then(tk => ({ tk, loi: null as any }), e => ({ tk: '', loi: e }))
    try {
        dat(n => (n < 3 ? rot() : tokenOk()))
        const k1 = await xinToken()
        dung('xin token: rớt mạng 2 lần rồi được ⇒ tự gọi lại, ra token ở lần 3', k1.tk === 'tk' && dem.token === 3, { ...dem })
        dat(() => rot())
        const k2 = await xinToken()
        dung('xin token: rớt hoài ⇒ dừng sau 5 lần, lỗi nói rõ MISA ngắt kết nối, mang cờ matMang',
            dem.token === 5 && k2.loi instanceof MisaError && k2.loi.matMang === true && /đã thử 5 lần.*ngắt kết nối.*ECONNRESET/.test(k2.loi.message), k2.loi?.message)
        dat(() => quaHan())
        const k3 = await xinToken()
        dung('xin token: đã chờ hết hạn 30 giây ⇒ không gọi lại nữa', dem.token === 1 && k3.loi?.matMang === true, k3.loi?.message)
        dat(() => tra({ ErrorMessage: 'sai' }, 400))
        const k4 = await xinToken()
        dung('xin token: MISA trả lời HTTP 400 ⇒ không gọi lại, không phải matMang', dem.token === 1 && k4.loi?.status === 400 && k4.loi?.matMang === false, k4.loi?.message)
        dat(tokenOk, n => (n < 3 ? rot() : khoOk()))
        const k5 = await docKho()
        dung('gọi dữ liệu: rớt mạng 2 lần rồi được ⇒ giữ token đang có, KHÔNG xin token lại', k5.so === 1 && dem.goi === 3 && dem.token === 1, { ...dem })
        dat(tokenOk, () => rot())
        const k6 = await docKho()
        dung('gọi dữ liệu: rớt hoài ⇒ dừng sau 5 lần, cờ matMang', dem.goi === 5 && dem.token === 1 && k6.loi?.matMang === true, k6.loi?.message)
        dat(tokenOk, n => (n === 1 ? tra({}, 401) : khoOk()))
        const k7 = await docKho()
        dung('token bị từ chối (401) ⇒ xin token mới đúng một lần rồi gọi lại', k7.so === 1 && dem.token === 2 && dem.goi === 2, { ...dem })
        dat(tokenOk, () => tra({}, 401))
        const k8 = await docKho()
        dung('token mới vẫn bị từ chối ⇒ dừng, không lặp vô hạn', k8.loi?.status === 401 && k8.loi?.matMang === false && dem.token === 2 && dem.goi === 2, { ...dem })
        dat(tokenOk, n => (n === 1 ? rot() : n === 2 ? tra({ Success: false, ErrorCode: 'ExpiredToken' }) : khoOk()))
        const k9 = await docKho()
        dung('rớt mạng rồi mới gặp token hết hạn ⇒ vẫn xin token mới được (trước đây bỏ cuộc)', k9.so === 1 && dem.token === 2 && dem.goi === 3, { ...dem })
        dung('hỏng tạm thời = không gọi tới / MISA báo bận (429, 502, 503, 504); sai dữ liệu, sai tài khoản, lỗi 500 ⇒ không',
            k6.loi?.tamThoi === true && [429, 502, 503, 504].every(m => new MisaError('x', m).tamThoi) && ![400, 401, 403, 500, undefined].some(m => new MisaError('x', m).tamThoi))
        // guiDi THẬT, 12 phiếu = mẻ 10 + mẻ 2
        const so: string[] = []
        const spGui: any = { misaPushItem: { upsert: async (a: any) => { so.push(a.create?.trangThai ?? a.update?.trangThai); return {} }, findMany: async () => [] } }
        const gui = (kq: any) => guiDi(spGui, cr, 'banhang', dsPhieu(12) as any, kq).then(r => ({ r, loi: null as any }), e => ({ r: null as any, loi: e }))
        dat(tokenOk, n => (n === 1 ? tra({ Success: true }) : tra({}, 503)))
        const demGui = { daGui: 0, loi: [] as any[], xuLy: [] as string[] }
        const g1 = await gui(demGui)
        dung('gửi phiếu: mẻ sau gặp MISA bận (503) ⇒ dừng hẳn, đếm được 10 phiếu đã lên, KHÔNG gửi lẻ từng phiếu, không ghi oan "lỗi"',
            g1.loi?.status === 503 && demGui.daGui === 10 && dem.goi === 2 && so.length === 10 && so.every(t => t === 'da_gui'), { loi: g1.loi?.message, demGui, goi: dem.goi, so })
        so.length = 0
        dat(tokenOk, n => (n === 1 ? tra({}, 400) : tra({ Success: true })))
        const g2 = await gui({ daGui: 0, loi: [], xuLy: [] })
        dung('gửi phiếu: MISA chê dữ liệu cả mẻ (400) ⇒ vẫn gửi lẻ từng phiếu như cũ', g2.r?.daGui === 12 && dem.goi === 12 && so.length === 12, { r: g2.r, goi: dem.goi, loi: g2.loi?.message })
    } finally {
        globalThis.fetch = fetchGoc
        NGHI_ROT_MANG_MS.splice(0, NGHI_ROT_MANG_MS.length, ...nghiGoc)
        clearMisaToken()
    }
    dung('lịch nghỉ khi rớt mạng: 4 lần nghỉ, cộng lại dưới 7 giây (người bấm nút không phải chờ lâu)',
        NGHI_ROT_MANG_MS.length === 4 && NGHI_ROT_MANG_MS.reduce((a, b) => a + b, 0) < 7000, NGHI_ROT_MANG_MS)

    // tồn MISA theo mã + kho đang đẩy (khoá không phân biệt hoa thường)
    const tonGia: TonKhoMisa = { layLuc: Date.now(), soDong: 3, catBot: false, theoMa: new Map([['DCX125', { tong: 12, kho: { HH: 10, KHO2: 2 } }]]) }
    const t1 = tonCuaMa(tonGia, 'dcx125', 'hh'), t2 = tonCuaMa(tonGia, 'KHONG-CO', 'HH'), t3 = tonCuaMa(tonGia, 'DCX125', null)
    dung('tồn MISA: theo mã (không phân biệt hoa thường) + kho đang đẩy; mã MISA không có dòng tồn ⇒ 0, coDong=false; chưa chọn kho ⇒ kho null',
        t1.tong === 12 && t1.kho === 10 && t1.coDong && t2.tong === 0 && t2.kho === 0 && !t2.coDong && t3.kho === null && t3.tong === 12, { t1, t2, t3 })

    // ── Nhóm hàng (14/12/2026: "xuất ra tên hàng, chọn nhóm hàng, số lượng lệch") ──
    const NHOM = [
        { id: 'g-dien', name: 'Điện', parentId: null },
        { id: 'g-pana', name: 'Panasonic', parentId: 'g-dien' },
        { id: 'g-mat', name: 'Mặt công tắc', parentId: 'g-pana' },
        { id: 'g-da', name: 'Đá cắt', parentId: null },
        { id: 'g-trong', name: 'Nhóm chưa bán', parentId: null },
        { id: 'g-v1', name: 'Vòng A', parentId: 'g-v2' },
        { id: 'g-v2', name: 'Vòng B', parentId: 'g-v1' },
    ]
    const HANG_NHOM = [
        { categoryId: 'g-mat' }, { categoryId: 'g-mat' }, { categoryId: 'g-pana' }, { categoryId: 'g-da' },
        { categoryId: 'g-khong-con' }, { categoryId: null }, { categoryId: 'g-v1' },
    ]
    const cay = cayNhomHang(NHOM, HANG_NHOM, new Set())
    const soCua = (id: string) => cay.nhomHang.find(n => n.id === id)?.so
    dung('nhóm hàng: hàng cộng cho nhóm của nó VÀ mọi nhóm cha (Điện 3 = Panasonic 3 ⊃ Mặt công tắc 2); Đá cắt 1',
        soCua('g-dien') === 3 && soCua('g-pana') === 3 && soCua('g-mat') === 2 && soCua('g-da') === 1, cay.nhomHang)
    dung('nhóm không có hàng trong phạm vi ⇒ không hiện; hàng mang nhóm đã xoá / không nhóm ⇒ không đếm vào đâu, không lỗi',
        soCua('g-trong') === undefined && !cay.nhomHang.some(n => n.id === 'g-khong-con'))
    dung('tên nhóm đủ đường "Cha › Con" cho cột Nhóm hàng; không nhóm ⇒ chuỗi rỗng',
        cay.tenNhom('g-mat') === 'Điện › Panasonic › Mặt công tắc' && cay.tenNhom('g-da') === 'Đá cắt' && cay.tenNhom(null) === '' && cay.tenNhom('g-khong-con') === '',
        cay.tenNhom('g-mat'))
    dung('cha–con hỏng thành vòng (A→B→A) ⇒ không treo: mỗi nhóm đếm một lần, tên dừng ở nhóm đã đi qua',
        soCua('g-v1') === 1 && soCua('g-v2') === 1 && cay.tenNhom('g-v1') === 'Vòng B › Vòng A', cay.tenNhom('g-v1'))
    dung('danh sách nhóm xếp theo tên tiếng Việt (Đá cắt trước Điện, cả hai trước M)',
        cay.nhomHang.map(n => n.name).join('|') === 'Đá cắt|Điện|Mặt công tắc|Panasonic|Vòng A|Vòng B',
        cay.nhomHang.map(n => n.name))
    const cayChon = cayNhomHang(NHOM, HANG_NHOM, new Set(['g-trong', 'g-khong-ton-tai']))
    dung('nhóm đang tick mà phạm vi mới không còn hàng ⇒ VẪN hiện (số 0) để bỏ tick được; id lạ thì bỏ qua',
        cayChon.nhomHang.find(n => n.id === 'g-trong')?.so === 0 && !cayChon.nhomHang.some(n => n.id === 'g-khong-ton-tai'))
    const nc = docNhomChon(' g-a, g-b,,g-a,' + 'x'.repeat(65))
    dung('đọc nhóm đang chọn: tách dấu phẩy, bỏ trống / trùng / id dài bất thường; không gửi ⇒ rỗng (= mọi nhóm)',
        nc.size === 2 && nc.has('g-a') && nc.has('g-b') && docNhomChon(undefined).size === 0, Array.from(nc))

    /* ── PHIẾU BỊ HUỶ / RA LẠI SAU KHI ĐÃ GỬI MISA (01/01/2027) — lib/misaCanXuLy.ts: trang phải NÊU TÊN, lượt tự đẩy không tự gửi chồng ── */
    // Đủ phép lọc mà lib dùng; gặp phép lạ thì dừng, kẻo lib đổi câu hỏi mà ca vẫn xanh
    const locDuoc = (r: any, w: any): boolean => Object.entries(w).every(([k, v]: any) => {
        if (k === 'OR') return v.some((x: any) => locDuoc(r, x))
        if (v === null || typeof v !== 'object') return (r[k] ?? null) === v
        return Object.entries(v).every(([phep, gt]: any) => {
            if (phep === 'in') return gt.includes(r[k])
            if (phep === 'gte') return r[k] != null && r[k] >= gt
            if (phep === 'startsWith') return String(r[k]).startsWith(gt)
            if (phep === 'contains') return String(r[k]).includes(gt)
            throw new Error(`prisma giả chưa biết phép lọc "${phep}"`)
        })
    })
    const spHuy = (phieu: any[], so: any[]) => {
        const doc = { phieu: 0, so: 0 }
        return { doc, transaction: { findMany: async ({ where }: any) => { doc.phieu++; return phieu.filter(t => locDuoc(t, where)) } },
            misaPushItem: { findMany: async ({ where }: any) => { doc.so++; return so.filter(g => locDuoc(g, where)) } } } as any
    }
    const phieu = (so: string, status: string, them: any = {}) => ({ id: `t-${so}`, receiptNumber: so, status, total: 1000, customerName: 'Khách thử', layHoaDon: false, customer: null,
        transactionDate: new Date('2026-11-05T10:00:00+07:00'), createdAt: new Date('2026-11-05T10:00:00+07:00'), ...them })
    const daGui = (so: string, them: any = {}) => ({ loai: 'banhang', localId: `t-${so}`, refNo: so, ngay: new Date('2026-11-05T10:00:00+07:00'), soTien: 900,
        guiLuc: new Date('2026-11-05T20:00:00+07:00'), trangThai: 'da_gui', ...them })
    const luc06h30 = { transactionDate: new Date('2026-11-04T23:30:00Z') }   // = 06:30 sáng 05/11 giờ VN
    const ngay = (d: string) => ({ transactionDate: new Date(`${d}T10:00:00+07:00`) })
    const PHIEU_HUY = [
        phieu('HD1', 'voided', { ...luc06h30, total: 1000 }), phieu('HD1.01', 'completed', { ...luc06h30, total: 800 }),
        phieu('HD2', 'voided'),
        phieu('HD3', 'voided'), phieu('HD3.01', 'voided'), phieu('HD3.02', 'partial'),
        phieu('HD4.01', 'voided'), phieu('HD4.01.01', 'completed'),
        phieu('HD5', 'voided'), phieu('HD5.01', 'completed'),
        phieu('HD6', 'voided', ngay('2026-11-07')), phieu('HD6.01', 'completed', ngay('2026-11-07')),
        phieu('HD7', 'voided', ngay('2026-10-01')), phieu('HD7.01', 'completed', ngay('2026-10-01')), phieu('HD70', 'completed', ngay('2026-10-01')),
        phieu('HD8', 'voided'), phieu('HD80', 'completed'),
        phieu('MISA-9.01', 'completed'), phieu('HD10', 'completed'),
        phieu('HD11', 'voided', ngay('2026-11-07')), phieu('HD11.01', 'completed', ngay('2026-11-07')),
        phieu('HD12', 'voided'), phieu('HD14', 'voided'), phieu('HD14.01', 'completed', { customer: { name: 'Khách luôn lấy', luonLayHoaDon: true } }),
        phieu('HD13', 'voided'), phieu('HD13.01', 'completed', ngay('2026-10-02')),
    ]
    const SO_HUY = [
        ...['HD1', 'HD2', 'HD3.01', 'HD3.02', 'HD8', 'HD10', 'HD13'].map(so => daGui(so)), daGui('HD4.01', { trangThai: 'misa_ok' }),
        daGui('HD70', { ngay: new Date('2026-10-01T10:00:00+07:00') }),
        daGui('HD11', { trangThai: 'da_xoa', ngay: null }), daGui('HD12', { trangThai: 'loi_gui' }), { ...daGui('HD5'), loai: 'muahang' },
    ]
    const canXuLy = await phieuCanXuLyMisa(spHuy(PHIEU_HUY, SO_HUY))
    const huyCua = (so: string) => canXuLy.daHuy.find(d => d.so === so)
    const raLaiCua = (kq: any, so: string) => kq.raLai.find((d: any) => d.so === so)
    dung('số gốc của phiếu: bỏ HẾT đuôi .01 / .2 / .01.01; đuôi không phải số thì giữ', ['HD1', 'HD1.02', 'HD1.3', 'HD1.01.01', ' HD1.10 '].every(x => soGoc(x) === 'HD1') && soGoc('HD.A1') === 'HD.A1' && soGoc(null) === '')
    dung('đã gửi, nay đã huỷ: nêu ĐÚNG các phiếu đó — không kể phiếu huỷ chưa gửi bao giờ, MISA từ chối lúc gửi, hay đã xoá bên MISA',
        JSON.stringify(canXuLy.daHuy.map(d => d.so).sort()) === JSON.stringify(['HD1', 'HD13', 'HD2', 'HD3.01', 'HD4.01', 'HD8']), canXuLy.daHuy.map(d => d.so))
    dung('…kèm bản thay + tiền cũ, tiền mới, tiền đã gửi, ngày bán giờ VN (phiếu 06:30 sáng không lùi về hôm trước)',
        JSON.stringify(huyCua('HD1')) === JSON.stringify({ id: 't-HD1', so: 'HD1', ngay: '2026-11-05', khach: 'Khách thử', tienDaGui: 900, tongPhieu: 1000,
            banThay: { so: 'HD1.01', tongPhieu: 800, daGui: false } }), huyCua('HD1'))
    dung('…huỷ hẳn ⇒ không có bản thay; HD80 không bị nhận nhầm là bản thay của HD8', huyCua('HD2')?.banThay === null && huyCua('HD8')?.banThay === null, huyCua('HD8'))
    dung('…bản thay cũng đã gửi ⇒ nói rõ MISA đang có cả hai bản; bản thay hai đuôi (.01.01) và bản thay đổi cả ngày bán vẫn tìm ra',
        huyCua('HD3.01')?.banThay?.so === 'HD3.02' && huyCua('HD3.01')?.banThay?.daGui === true && huyCua('HD4.01')?.banThay?.so === 'HD4.01.01' && huyCua('HD13')?.banThay?.so === 'HD13.01')
    dung('bản ra lại chưa gửi: nêu đúng phiếu + bản cũ còn nằm bên MISA (HD1) hay đã xoá bên đó (HD11, kể cả khi ngày ấy chưa đẩy phiếu nào khác); chưa bản nào gửi ⇒ trống cả hai',
        JSON.stringify(canXuLy.raLai.map(d => [d.so, d.banCuDaGui, d.banCuDaXoa]).sort()) === JSON.stringify([['HD1.01', 'HD1', null], ['HD11.01', null, 'HD11'], ['HD13.01', 'HD13', null],
            ['HD14.01', null, null], ['HD4.01.01', 'HD4.01', null], ['HD5.01', null, null]]),
        canXuLy.raLai.map(d => [d.so, d.banCuDaGui, d.banCuDaXoa]))
    dung('…KHÔNG kể: ngày chưa đẩy (HD6.01 — lượt tới sẽ nhặt), ngày trước khi cửa hàng bắt đầu đẩy (HD7.01), phiếu đổ từ MISA về',
        !['HD6.01', 'HD7.01', 'MISA-9.01'].some(so => raLaiCua(canXuLy, so)))
    const chiLay = await phieuCanXuLyMisa(spHuy(PHIEU_HUY, SO_HUY), { chiLayHoaDon: true })
    dung('cửa hàng chỉ đẩy phiếu Lấy HĐ ⇒ bỏ bản ra lại không lấy HĐ (HD5.01), giữ khách luôn lấy HĐ (HD14.01) và mọi bản mà bản cũ từng gửi (HD1.01, HD11.01)',
        !raLaiCua(chiLay, 'HD5.01') && ['HD14.01', 'HD1.01', 'HD11.01'].every(so => !!raLaiCua(chiLay, so)) && chiLay.daHuy.length === canXuLy.daHuy.length, chiLay.raLai.map(d => d.so))
    const haiBan = await phieuCanXuLyMisa(spHuy([phieu('HD1', 'voided'), phieu('HD1.2', 'completed'), phieu('HD1.10', 'completed')], [daGui('HD1')]))
    dung('lỡ có hai bản còn hiệu lực cùng số gốc ⇒ bản thay là đuôi LỚN nhất (.10 sau .2)', haiBan.daHuy[0]?.banThay?.so === 'HD1.10', haiBan.daHuy)
    const spTrong = spHuy(PHIEU_HUY, [])
    const trong = await phieuCanXuLyMisa(spTrong)
    dung('chưa đẩy phiếu nào ⇒ hai nhóm rỗng, không đọc bảng phiếu', trong.daHuy.length === 0 && trong.raLai.length === 0 && spTrong.doc.phieu === 0)
    const hong = async (lan: number) => {
        const s = spHuy(PHIEU_HUY, SO_HUY), that = s.transaction.findMany
        s.transaction.findMany = async (a: any) => { if (s.doc.phieu + 1 === lan) throw new Error('đứt kết nối'); return that(a) }
        return phieuCanXuLyMisa(s).then(() => 'nuốt lỗi', e => e.message)
    }
    dung('đọc hỏng ở bất kỳ lượt nào ⇒ NÉM lỗi, không trả danh sách rỗng hay thiếu', (await hong(1)) === 'đứt kết nối' && (await hong(2)) === 'đứt kết nối' && (await hong(3)) === 'đứt kết nối')

    // Kế hoạch đẩy: bản ra lại mang cờ + cảnh báo khi bản cũ còn bên MISA
    const txRaLai = (so: string) => ({ ...tx(so, '', 'x'), id: `t-${so}`, receiptNumber: so })
    const keHoachCo = async (ds: any[], so: any[]) => {
        const s = { ...spKh, ...spHuy([], so), transaction: { count: async () => ds.length, findMany: async () => ds } }
        return { dong: (await lapKeHoach(s, {} as any, caiDat, dm, { loai: 'banhang', tu: new Date('2026-10-01'), den: new Date('2026-12-31'), schema: 's' })).dong, docSo: s.doc.so }
    }
    const khRa = await keHoachCo([txRaLai('HD1.01'), txRaLai('HD5.01'), txRaLai('HD11.01'), txRaLai('HD9')], SO_HUY)
    dung('kế hoạch đẩy: bản ra lại mà bản cũ còn bên MISA ⇒ cờ banCuDaGui + cảnh báo "xoá bên đó trước"; vẫn sẵn sàng để kế toán tự tích',
        khRa.dong[0].banCuDaGui === 'HD1' && khRa.dong[0].trangThai === 'san_sang' && khRa.dong[0].canhBao.some(c => c.includes('Bản cũ HD1 còn nằm bên MISA')), khRa.dong[0].canhBao)
    dung('…bản ra lại chưa có bản cũ bên MISA, hay bản cũ đã xoá bên đó (HD11.01), và phiếu thường ⇒ không cờ, không cảnh báo',
        khRa.dong.length === 4 && khRa.dong.slice(1).every(d => d.banCuDaGui === undefined && d.trangThai === 'san_sang' && !d.canhBao.some(c => c.includes('còn nằm bên MISA'))))
    dung('…không có phiếu nào mang đuôi ⇒ không đọc thêm sổ đẩy', (await keHoachCo([txRaLai('HD9')], SO_HUY)).docSo === khRa.docSo - 1)

    // Lượt tự đẩy: chừa bản ra lại mà bản cũ còn bên MISA
    const ptRaLai = (dong: any[]): any => ({ ...ptGia, lapKeHoach: async () => ({ dong, dem: { san_sang: dong.length, thieu: 0, da_day: 0, da_co: 0, bo_qua: 0 }, canhBaoChung: [] }),
        guiDi: async (_sp: any, _c: any, _l: string, ds: any[]) => { goi.guiIds = ds.map(d => d.refNo); return { daGui: ds.length, loi: [], xuLy: [] } } })
    const dongRaLai = { localId: 'x', refNo: 'HD1.01', trangThai: 'san_sang', banCuDaGui: 'HD1' }
    const luotRaLai = async (dong: any[]) => {
        goi.guiIds = []
        const c = cfgGia(JSON.stringify({ maKho: 'HH', tuDong: batTd }))
        await tuDongDayMotCuaHang(c.sp, 's', luc('07:04'), ptRaLai(dong))
        return { gui: [...goi.guiIds], lan: JSON.parse(c.raw).tuDongLan }
    }
    const r1 = await luotRaLai([{ localId: 'a', refNo: 'HD2', trangThai: 'san_sang' }, dongRaLai, { localId: 'b', refNo: 'HD5.01', trangThai: 'san_sang' }])
    dung('lượt tự đẩy: KHÔNG gửi bản ra lại khi bản cũ còn bên MISA, vẫn gửi phiếu khác (kể cả bản ra lại chưa có bản nào bên MISA), ghi chú nêu số phiếu',
        JSON.stringify(r1.gui) === JSON.stringify(['HD2', 'HD5.01']) && r1.lan.daGui === 2 && r1.lan.sanSang === 2 && r1.lan.tong === 3 && /1 bản ra lại chưa tự gửi.*HD1\.01/.test(r1.lan.ghiChu), r1)
    const r2 = await luotRaLai([dongRaLai])
    dung('…cả lượt chỉ có phiếu đó ⇒ không gọi gửi, lượt vẫn đóng, ghi chú vẫn nêu', r2.gui.length === 0 && r2.lan.xong === true && r2.lan.sanSang === 0 && String(r2.lan.ghiChu).includes('HD1.01'), r2.lan)

    // Đường API (gọi thẳng handler, bỏ lớp đăng nhập + quyền)
    const duongApi = (kieu: string, duong: string) => (misaDayRouter as any).stack.find((l: any) => l.route?.path === duong && l.route.methods[kieu]).route.stack.at(-1).handle
    const goiApi = async (h: any, storePrisma: any, them: any) => {
        const ra: any = { ma: 200, than: null }
        const res: any = { status: (m: number) => { ra.ma = m; return res }, json: (b: any) => { ra.than = b; return res } }
        await h({ storePrisma, user: { storeSchema: 'thu_can_xu_ly' }, query: {}, body: {}, ...them }, res)
        return ra
    }
    const coKetNoi = { misaConfig: { findUnique: async () => ({ id: 'default', appId: 'a', accessCode: 'b', orgCompanyCode: 'c', pushConfig: null }) } }
    const ghiSo: any[] = []
    const spApi = () => { const s = spHuy(PHIEU_HUY, SO_HUY); return { ...s, ...coKetNoi, misaPushItem: { ...s.misaPushItem, update: async (a: any) => { ghiSo.push([a.where.id, a.data.trangThai, a.data.loi]) } } } }
    const fetchThat = globalThis.fetch, consoleLoi = console.error
    let goiMisa = 0
    globalThis.fetch = (async () => { goiMisa++; throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }) }) as any
    console.error = () => { }
    const nghiThat = NGHI_ROT_MANG_MS.splice(0, NGHI_ROT_MANG_MS.length, 1, 1, 1, 1)
    try {
        const docDs = duongApi('get', '/hoa-don/can-xu-ly')
        const a1 = await goiApi(docDs, spApi(), {})
        dung('GET /hoa-don/can-xu-ly: trả hai nhóm mà KHÔNG gọi MISA (MISA đứt vẫn hiện), nói rõ chưa xét mã hàng',
            a1.ma === 200 && a1.than.data.daHuy.length === 6 && a1.than.data.raLai.length === 6 && a1.than.data.daXetMa === false && a1.than.data.raLai.every((r: any) => r.day === null) && goiMisa === 0, { ma: a1.ma, goiMisa })
        const spChiLay = { ...spApi(), misaConfig: { findUnique: async () => ({ id: 'default', appId: 'a', accessCode: 'b', orgCompanyCode: 'c', pushConfig: JSON.stringify({ tuDong: { ...batTd, chiLayHoaDon: true } }) }) } }
        const a5 = await goiApi(docDs, spChiLay, {})
        dung('…cửa hàng đặt chỉ đẩy phiếu Lấy HĐ ⇒ danh sách theo đúng thiết lập đó (không kể HD5.01)', a5.ma === 200 && a5.than.data.raLai.length === 5 && !raLaiCua(a5.than.data, 'HD5.01'), a5.than)
        const a2 = await goiApi(docDs, spApi(), { query: { xetMa: '1' } })
        dung('…xetMa=1 mà không gọi được MISA ⇒ báo lỗi, không trả danh sách như đã xét', a2.ma === 500 && a2.than.success === false && /MISA/.test(a2.than.error) && goiMisa > 0, a2)
        const spDut = spApi(); spDut.misaPushItem.findMany = async () => { throw new Error('đứt kết nối') }
        const a3 = await goiApi(docDs, spDut, {})
        dung('…đọc sổ hỏng ⇒ 500, không phải "không có phiếu nào"', a3.ma === 500 && a3.than.success === false, a3)
        goiMisa = 0
        const spXoa = spApi(), soCoId = SO_HUY.map(g => ({ ...g, id: `so-${g.refNo}` }))
        spXoa.misaPushItem.findMany = async ({ where }: any) => soCoId.filter(g => locDuoc(g, where))
        const a4 = await goiApi(duongApi('post', '/hoa-don/xoa-de-nghi'), spXoa, { body: { ids: ['t-HD1', 't-HD10'], chiBoQua: true } })
        dung('kế toán báo đã xoá bên MISA: chỉ đổi sổ Kengi, KHÔNG gọi MISA; phiếu đã huỷ ghi đúng lý do, phiếu còn hiệu lực vẫn ghi "gửi lại" như cũ',
            a4.ma === 200 && goiMisa === 0 && ghiSo.length === 2 && ghiSo.every(g => g[1] === 'da_xoa') && ghiSo[0][0] === 'so-HD1' && /đã huỷ.*đã xoá chứng từ bên MISA/.test(ghiSo[0][2]) && /gửi lại/.test(ghiSo[1][2]), { a4, ghiSo })
    } finally {
        globalThis.fetch = fetchThat; console.error = consoleLoi
        NGHI_ROT_MANG_MS.splice(0, NGHI_ROT_MANG_MS.length, ...nghiThat)
        clearMisaToken()
    }

    console.log(loi ? `\n✗ ${loi} ca SAI` : '\n✓ Tất cả ca đều đúng')
    process.exit(loi ? 1 : 0)
}
main()
