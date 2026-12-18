/**
 * Bộ soát «HOÁ ĐƠN ĐIỆN TỬ CHO ĐƠN SHOPEE MII» (18/12/2026) — lib/hoaDonMii + services/hoaDonMii + đường xuất thật
 * (routes/einvoice issueInvoiceForTransaction, services/einvoice/vnpt buildHDon).
 *   npx tsx scripts/check-hoa-don-mii.ts
 *
 * Phiếu MII ghi giá S-Retail MUA (thấp); hoá đơn phải theo giá NGƯỜI MUA TRẢ, đứng tên người mua cuối. Hoá đơn đã lên cơ quan
 * thuế không rút lại được, nên bộ này canh hai phía:
 *  PHẢI ĐÚNG: tiền dòng = tổng = bằng chữ = giá khách trả, người mua đúng người được khai, không lọt tên / MST / email S-Retail.
 *  PHẢI DỪNG (không gọi nhà cung cấp, không ghi gì): chưa biết khách trả bao nhiêu, đơn nhiều dòng chưa biết tiền từng dòng, đơn
 *  chưa giao, đang có khiếu nại trả hàng, đọc trả hàng hỏng, lệch số tiền đưa vào, thiếu tồn kho thuế, đã có hoá đơn.
 * Dữ liệu hoàn toàn giả (repo công khai). Không CSDL, không mạng.
 */
import { khachTraTuGhiChu, phieuTheoGiaKhach, soatXuatHoaDonMii } from '../src/lib/hoaDonMii'
import { ghiChuDonMii } from '../src/lib/miiShopee'
import { xuatHoaDonMii } from '../src/services/hoaDonMii'
import { issueInvoiceForTransaction, LOI_CHAN_HD_MII } from '../src/routes/einvoice'
import { getProvider } from '../src/services/einvoice'

let dat = 0, hong = 0
const ca = (ten: string, dk: boolean, thucTe?: unknown) => {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — thực tế: ${JSON.stringify(thucTe)}` : ''}`) }
}
const nhom = (t: string) => console.log(`\n── ${t}`)
const bang = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

const goiMang: string[] = []
;(globalThis as any).fetch = async (u: any) => { goiMang.push(String(u)); throw new Error('bộ soát chặn mạng') }

// ─── Nhà cung cấp giả: giữ lại đúng nội dung nhận được ───────────────────────────
const vnpt: any = getProvider('vnpt')
const lop: any = Object.getPrototypeOf(vnpt)
let daGui: any[] = []
let thuDaGui: { fkey: string; toi: string }[] = []
vnpt.issueInvoice = async (_c: any, d: any) => { daGui.push(d); return { success: true, invoiceNumber: String(900 + daGui.length), lookupCode: 'TEST' } }
lop.sendInvoiceEmail = async (_c: any, fkey: string, toi: string) => { thuDaGui.push({ fkey, toi }); return { success: true } }

// ─── CSDL giả ────────────────────────────────────────────────────────────────────
const SRETAIL = {
    id: 'kh-sretail', name: 'Shopee (S-Retail)', taxCode: '0123456789', invoiceCompanyName: 'CÔNG TY S-RETAIL THỬ',
    invoiceAddress: 'Địa chỉ S-Retail', invoiceEmail: 'sretail@vi-du.test', invoicePhone: '0900000000', phone: '', email: '', address: '',
}
interface KichBan {
    don?: any; phieu?: any; dong?: any[]; vuTra?: { sn: string; maKhieuNai: string; trangThai: string }[]
    phieuTra?: { originalInvoice: string; code: string; status: string }[]
    hongTra?: boolean; khongCoBangTra?: boolean; tonNhap?: number; hoaDon?: any[]; sanPham?: Record<string, any>; combo?: any
}
const SN = 'TESTMII0001'
const dongMau = (o: any = {}) => ({ id: 'd1', transactionId: 'tx-mii-1', productId: 'sp-1', productName: 'Hàng thử', sku: 'TEST-M', quantity: 1, baseQuantity: 1, unitPrice: 80000, discount: 0, lineTotal: 80000, ...o })
function csdl(k: KichBan = {}) {
    const ghi: string[] = []
    const hoaDon: any[] = k.hoaDon || []
    const don = k.don === null ? null : {
        id: 'dh-1', orderNumber: `MII-${SN}`, platform: 'mii', status: 'COMPLETED',
        note: 'Người mua trả Shopee 123.450đ (giá bán lẻ của S-Retail, không phải doanh thu) · Kiện TEST1', ...(k.don || {}),
    }
    const dong = k.dong || [dongMau()]
    const tongPhieu = dong.reduce((s, d) => s + d.lineTotal, 0)
    const phieu = k.phieu === null ? null : {
        id: 'tx-mii-1', receiptNumber: `ONLINE-MII-${SN}`, status: 'partial', total: tongPhieu, subtotal: tongPhieu, tax: 0, discount: 0,
        vatBuyerInfo: null, customerName: 'Shopee (S-Retail)', customerId: 'kh-sretail', branchId: null, ...(k.phieu || {}),
    }
    const sanPham: Record<string, any> = k.sanPham || { 'sp-1': { id: 'sp-1', sku: 'TEST-M', name: 'Hàng thử tên kho', baseUnit: 'Cái', invoiceUnit: null, bundleId: null, sellingPrice: 99000 } }
    const chon = (r: any, sel: any) => (r && sel ? Object.fromEntries(Object.keys(sel).map(c => [c, r[c]])) : r)
    const sp: any = {
        async $queryRawUnsafe(sql: string, ...p: any[]) {
            if (sql.includes('to_regclass')) { if (k.hongTra) throw new Error('đọc hỏng (giả)'); return [{ co: !k.khongCoBangTra }] }
            if (sql.includes('"MiiTraHang"')) {
                if (k.khongCoBangTra) throw new Error('relation "MiiTraHang" does not exist')
                if (!sql.includes(`"trangThai" <> 'DA_HUY'`)) throw new Error('câu đọc khiếu nại phải bỏ vụ người mua đã huỷ')
                return (k.vuTra || []).filter(v => v.sn === p[0] && v.trangThai !== 'DA_HUY')
            }
            if (sql.includes('"ImportReceiptItem"')) return (p[0] as string[]).map(s => ({ k: s, q: k.tonNhap ?? 50 }))
            if (sql.includes('FROM "TransactionItem" i JOIN "Transaction" t')) return []
            if (sql.includes(`adj."invoiceType" = 'ADJUSTMENT'`)) return []
            throw new Error(`SQL lạ: ${sql.slice(0, 80)}`)
        },
        eInvoiceConfig: { findFirst: async () => ({ id: 'cfg', active: true, provider: 'vnpt', extra: '{}', companyName: 'Cửa hàng thử', taxCode: '', templateId: '2/001', serialNo: 'C26TTT' }) },
        eInvoice: {
            findFirst: async (a: any) => hoaDon.find(h => h.transactionId === a.where.transactionId && a.where.status.in.includes(h.status) && h.invoiceNumber) || null,
            create: async (a: any) => { ghi.push('eInvoice.create'); const r = { id: `hd-${hoaDon.length + 1}`, ...a.data }; hoaDon.push(r); return r },
            update: async (a: any) => { ghi.push('eInvoice.update'); Object.assign(hoaDon.find(h => h.id === a.where.id), a.data); return {} },
            findUnique: async (a: any) => chon(hoaDon.find(h => h.id === a.where.id) || null, a.select),
        },
        transaction: {
            findUnique: async (a: any) => {
                const r = phieu && (a.where.id === phieu.id || a.where.receiptNumber === phieu.receiptNumber) ? phieu : null
                if (!r) return null
                if (a.select) return chon(r, a.select)
                return { ...r, customer: { ...SRETAIL }, items: dong.map(d => ({ ...d, product: { ...sanPham[d.productId], unitConversions: [] } })) }
            },
            update: async (a: any) => { ghi.push(`transaction.update ${Object.keys(a.data).join(',')}`); return {} },
        },
        onlineOrder: { findUnique: async (a: any) => (don && a.where.orderNumber === don.orderNumber ? chon(don, a.select) : null) },
        returnOrder: { findMany: async (a: any) => (k.phieuTra || []).filter(t => a.where.originalInvoice.in.includes(t.originalInvoice) && !a.where.status.notIn.includes(t.status)) },
        bundle: { findUnique: async (a: any) => (k.combo?.id === a.where.id ? k.combo : null) },
        product: { findUnique: async (a: any) => (sanPham[a.where.id] ? { ...sanPham[a.where.id], unitConversions: [] } : null), findFirst: async () => null },
        notification: { create: async (a: any) => { ghi.push('notification.create'); return a.data } },
    }
    return { sp, ghi, hoaDon, phieu, dong }
}
const datLai = () => { daGui = []; thuDaGui = [] }
const CONG_TY = { buyerName: 'CÔNG TY TNHH NGƯỜI MUA THỬ', buyerTaxCode: '0987654321', buyerAddress: 'Số 1 đường Thử', buyerEmail: 'ke-toan@vi-du.test' }

async function chay() {
    nhom('A. Đọc số tiền người mua trả từ ghi chú đơn')
    const don = (khachTra: number, them: any = {}) => ({ khachTra, kien: null, lyDoHuy: null, ghiChu: null, ...them } as any)
    for (const t of [1, 999, 1000, 45000, 123450, 1234567]) ca(`đọc lại đúng số đã ghi: ${t}`, khachTraTuGhiChu(ghiChuDonMii(don(t, { kien: 'K1' }))) === t, khachTraTuGhiChu(ghiChuDonMii(don(t))))
    ca('đơn không có số (0đ) ⇒ null, không thành 0', khachTraTuGhiChu(ghiChuDonMii(don(0, { kien: 'K1' }))) === null)
    for (const t of [null, undefined, '', 'Kiện 123456', 'Người mua trả Shopee đ', 'Người mua trả 5.000đ']) ca(`không phải ghi chú tiền ⇒ null: ${JSON.stringify(t)}`, khachTraTuGhiChu(t) === null)
    ca('hai số khác nhau trong một ghi chú ⇒ null (không đoán số nào đúng)',
        khachTraTuGhiChu(ghiChuDonMii(don(123450, { ghiChu: 'Người mua trả Shopee 99.000đ' }))) === null)

    nhom('B. Phiếu đổi sang giá người mua trả')
    {
        const p = { id: 'tx', items: [dongMau()], total: 80000, subtotal: 80000, tax: 0, customer: SRETAIL, customerId: 'x', customerName: 'Shopee (S-Retail)' }
        const truoc = JSON.stringify(p)
        const r = phieuTheoGiaKhach<any>(p, { tong: 123450 })
        ca('một dòng: tiền dòng, đơn giá, tổng đều theo giá khách trả', r.phieu?.items[0].lineTotal === 123450 && r.phieu?.items[0].unitPrice === 123450 && r.phieu?.total === 123450 && r.phieu?.subtotal === 123450, r)
        ca('bỏ khách S-Retail trên phiếu', r.phieu?.customer === null && r.phieu?.customerName === '' && r.phieu?.customerId === null, r.phieu)
        ca('không sửa phiếu gốc', JSON.stringify(p) === truoc)
        const hai = { items: [dongMau({ id: 'a' }), dongMau({ id: 'b', quantity: 2 })] }
        ca('nhiều dòng, chưa biết tiền từng dòng ⇒ dừng, không chia theo tỷ lệ', !!phieuTheoGiaKhach<any>(hai, { tong: 300000 }).loi)
        ca('nhiều dòng, thiếu tiền một dòng ⇒ dừng', !!phieuTheoGiaKhach<any>(hai, { tong: 300000, theoDong: { a: 300000 } }).loi)
        ca('nhiều dòng, cộng lại khác tổng ⇒ dừng', !!phieuTheoGiaKhach<any>(hai, { tong: 300000, theoDong: { a: 100000, b: 190000 } }).loi)
        const ok2 = phieuTheoGiaKhach<any>(hai, { tong: 300000, theoDong: { a: 100000, b: 200000 } })
        ca('nhiều dòng đủ tiền ⇒ đúng từng dòng, đơn giá = tiền ÷ số lượng', bang(ok2.phieu?.items.map((i: any) => [i.lineTotal, i.unitPrice]), [[100000, 100000], [200000, 100000]]), ok2)
        for (const t of [0, -1, NaN, 1.5, null, undefined, '123450'] as any[]) ca(`tổng không hợp lệ ⇒ dừng: ${String(t)}`, !!phieuTheoGiaKhach<any>(p, { tong: t }).loi)
        ca('phiếu không có dòng ⇒ dừng', !!phieuTheoGiaKhach<any>({ items: [] }, { tong: 1000 }).loi)
        ca('dòng số lượng 0 ⇒ dừng', !!phieuTheoGiaKhach<any>({ items: [dongMau({ quantity: 0 })] }, { tong: 1000 }).loi)
    }

    nhom('C. Soát đơn trước khi xuất')
    {
        const d = { status: 'COMPLETED', note: ghiChuDonMii(don(123450)) }
        const g = (v: any) => soatXuatHoaDonMii({ don: d, phieu: { status: 'partial' }, vuTra: [], ...v })
        ca('đủ điều kiện ⇒ không lý do, đúng số tiền', bang(g({}), { loi: [], khachTra: 123450 }), g({}))
        ca('đã giao (DELIVERED) cũng được', g({ don: { ...d, status: 'DELIVERED' } }).loi.length === 0)
        for (const t of ['SHIPPED', 'PROCESSED', 'READY_TO_SHIP', 'UNPAID', 'CANCELLED', '', null]) ca(`chưa giao / đã huỷ ⇒ dừng: ${t}`, g({ don: { ...d, status: t } }).loi.length > 0)
        for (const t of ['voided', 'returned', 'pending', null]) ca(`phiếu không còn hiệu lực ⇒ dừng: ${t}`, g({ phieu: { status: t } }).loi.length > 0)
        ca('chưa có phiếu ⇒ dừng', g({ phieu: null }).loi.length > 0)
        ca('không có đơn ⇒ dừng', g({ don: null }).loi.length > 0)
        ca('đang khiếu nại trả hàng ⇒ dừng', g({ vuTra: [{ maKhieuNai: 'T1', trangThai: 'DANG_TRA' }] }).loi.length > 0)
        ca('đọc trả hàng hỏng (null) ⇒ dừng, không coi là không có', g({ vuTra: null }).loi.length > 0)
        ca('chưa biết khách trả bao nhiêu ⇒ dừng', g({ don: { ...d, note: 'Kiện 1' } }).loi.length > 0)
        ca('số tiền đưa vào lệch ⇒ dừng', g({ tongTien: 123451 }).loi.length > 0)
        ca('số tiền đưa vào khớp ⇒ được', g({ tongTien: 123450 }).loi.length === 0)
        ca('nhiều chỗ sai ⇒ nói đủ các lý do', g({ phieu: null, vuTra: null, don: { status: 'SHIPPED', note: '' } }).loi.length === 4)
    }

    nhom('D. Chạy thử: đi hết chốt, không gửi, không ghi')
    {
        datLai()
        const { sp, ghi } = csdl()
        const r = await xuatHoaDonMii(sp, { sn: SN, nguoiMua: CONG_TY, tongTien: 123450 })
        ca('chạy thử ok, chưa xuất', r.ok && !r.daXuat && !!r.xemThu && !r.soHoaDon, r)
        ca('không gọi nhà cung cấp, không email, không ghi', daGui.length === 0 && thuDaGui.length === 0 && ghi.length === 0, { daGui, ghi })
        ca('nội dung: tổng + dòng + bằng chữ theo giá khách trả', r.xemThu?.total === 123450 && r.xemThu?.subtotal === 123450 && r.xemThu?.items[0].amount === 123450
            && r.xemThu?.items[0].unitPrice === 123450 && /một trăm hai mươi ba nghìn bốn trăm năm mươi/i.test(r.xemThu?.totalInWords || ''), r.xemThu)
        ca('biết cả giá phiếu để đối chiếu', r.tienPhieu === 80000 && r.khachTra === 123450, r)
        for (const sn of [`MII-${SN}`, `ONLINE-MII-${SN}`, ` ${SN.toLowerCase()} `]) ca(`nhận mã đơn dạng «${sn.trim()}»`, (await xuatHoaDonMii(csdl().sp, { sn })).ok)
    }

    nhom('E. Xuất thật (nhà cung cấp giả)')
    {
        datLai()
        const { sp, ghi, hoaDon, phieu } = csdl()
        const r = await xuatHoaDonMii(sp, { sn: SN, nguoiMua: CONG_TY, tongTien: 123450 }, { ghi: true })
        ca('xuất được, có số', r.ok && r.daXuat && r.soHoaDon === '901', r)
        ca('gọi nhà cung cấp đúng 1 lần', daGui.length === 1)
        const d = daGui[0]
        ca('người mua đúng như khai', d.buyerName === CONG_TY.buyerName && d.buyerTaxCode === CONG_TY.buyerTaxCode && d.buyerAddress === CONG_TY.buyerAddress && d.buyerEmail === CONG_TY.buyerEmail, d)
        ca('không lọt thông tin S-Retail', !/s-retail|sretail|0123456789|0900000000/i.test(JSON.stringify(d)), d)
        const hdon = lop.buildHDon.call(vnpt, { extra: '{}' }, d)
        ca('tệp gửi VNPT: thành tiền, đơn giá, tổng = giá khách trả; không thuế', hdon.HHDVu.length === 1 && hdon.HHDVu[0].ThTien === 123450 && hdon.HHDVu[0].DGia === 123450 && hdon.HHDVu[0].SLuong === 1
            && hdon.HHDVu[0].STCKhau === 0 && hdon.TToan.TgTTTBSo === 123450 && hdon.TToan.TgTCThue === 123450 && hdon.TToan.TgTThue === 0, hdon)
        ca('tệp gửi VNPT: tên đơn vị + MST + địa chỉ + email người mua', hdon.NMua.Ten === CONG_TY.buyerName && hdon.NMua.MST === CONG_TY.buyerTaxCode && hdon.NMua.DChi === CONG_TY.buyerAddress && hdon.NMua.DCTDTu === CONG_TY.buyerEmail, hdon.NMua)
        ca('tên hàng lấy theo kho', hdon.HHDVu[0].THHDVu === 'Hàng thử tên kho')
        ca('bản ghi lưu đúng tiền + dòng', hoaDon.length === 1 && hoaDon[0].totalAmount === 123450 && hoaDon[0].status === 'SENT' && hoaDon[0].items.create[0].amount === 123450, hoaDon)
        ca('email gửi đúng địa chỉ khách, đúng phiếu', bang(thuDaGui, [{ fkey: 'txmii1', toi: CONG_TY.buyerEmail }]), thuDaGui)
        ca('kết quả trả kèm ghi chú gửi email', /Đã gửi email/.test(r.hoaDon?.notes || ''), r.hoaDon)
        ca('phiếu chỉ được ghi dấu hoá đơn, không đổi tiền', bang(ghi.filter(g => g.startsWith('transaction')), ['transaction.update vatStatus,vatInvoiceNumber,vatIssuedAt']) && phieu?.total === 80000, ghi)
        const r2 = await xuatHoaDonMii(sp, { sn: SN, nguoiMua: CONG_TY, tongTien: 123450 }, { ghi: true })
        ca('chạy lại ⇒ báo đã có, không xuất thêm', !r2.ok && !r2.daXuat && r2.daCoTruoc === true && r2.soHoaDon === '901' && daGui.length === 1 && hoaDon.length === 1, r2)
    }
    {
        datLai()
        const r = await xuatHoaDonMii(csdl().sp, { sn: SN }, { ghi: true })
        ca('người mua không khai gì ⇒ «Bán cho người tiêu dùng (mã đơn)», không MST, không email', r.daXuat && daGui[0].buyerName === `Bán cho người tiêu dùng (${SN})`
            && !daGui[0].buyerTaxCode && !daGui[0].buyerEmail && !daGui[0].buyerAddress && !daGui[0].buyerPhone && thuDaGui.length === 0, daGui[0])
        datLai()
        const khai = JSON.stringify({ name: 'CÔNG TY KHÁCH TỰ KHAI', taxCode: '0987654321', address: 'Số 2 đường Thử', email: 'khach@vi-du.test' })
        const r2 = await xuatHoaDonMii(csdl({ phieu: { vatBuyerInfo: khai } }).sp, { sn: SN }, { ghi: true })
        ca('khách tự khai (đã duyệt) ⇒ dùng đúng thông tin khai', r2.daXuat && daGui[0].buyerName === 'CÔNG TY KHÁCH TỰ KHAI' && daGui[0].buyerEmail === 'khach@vi-du.test', daGui[0])
    }
    {
        // Combo bung thành phần: tiền chia từ GIÁ KHÁCH TRẢ, cộng lại không lệch đồng nào
        datLai()
        const k = csdl({
            dong: [dongMau({ productId: 'sp-combo', sku: 'TEST-CB', lineTotal: 80000 })],
            sanPham: {
                'sp-combo': { id: 'sp-combo', sku: 'TEST-CB', name: 'Combo thử', bundleId: 'b1', baseUnit: 'Cái' },
                'sp-1': { id: 'sp-1', sku: 'TEST-1', name: 'Món 1', baseUnit: 'Cái', sellingPrice: 1 }, 'sp-2': { id: 'sp-2', sku: 'TEST-2', name: 'Món 2', baseUnit: 'Cái', sellingPrice: 1 },
            },
            combo: { id: 'b1', items: JSON.stringify([{ productId: 'sp-1', quantity: 1, originalPrice: 70000 }, { productId: 'sp-2', quantity: 2, originalPrice: 20000 }]) },
        })
        const r = await xuatHoaDonMii(k.sp, { sn: SN }, { ghi: true })
        ca('đơn combo: hoá đơn ghi từng món, tổng các món = giá khách trả', r.daXuat && daGui[0].items.length === 2 && daGui[0].items.reduce((s: number, i: any) => s + i.amount, 0) === 123450, daGui[0]?.items)
    }

    nhom('F. Phải dừng: không gọi nhà cung cấp, không ghi gì — kể cả khi ra lệnh xuất thật')
    const dung: [string, KichBan, any?][] = [
        ['đơn chưa giao', { don: { status: 'SHIPPED' } }],
        ['đơn đã huỷ', { don: { status: 'CANCELLED' } }],
        ['đơn không phải MII dù trùng mã', { don: { platform: 'shopee' } }],
        ['không có đơn', { don: null }],
        ['chưa lên phiếu', { phieu: null }],
        ['phiếu đã huỷ', { phieu: { status: 'voided' } }],
        ['khiếu nại trả hàng đang mở', { vuTra: [{ sn: SN, maKhieuNai: 'KN1', trangThai: 'DANG_TRA' }] }],
        ['đã hoàn tiền cho khách', { vuTra: [{ sn: SN, maKhieuNai: 'KN1', trangThai: 'DA_HOAN_TIEN' }] }],
        ['có phiếu trả ở Kengi', { phieuTra: [{ originalInvoice: `MII-${SN}`, code: 'TRA1', status: 'approved' }] }],
        ['đọc trả hàng hỏng', { hongTra: true }],
        ['chưa biết khách trả bao nhiêu', { don: { note: 'Kiện TEST1' } }],
        ['đơn hai dòng, chưa biết tiền từng dòng', { dong: [dongMau({ id: 'a' }), dongMau({ id: 'b' })] }],
        ['thiếu tồn kho thuế', { tonNhap: 0 }],
        ['khách khai đang chờ duyệt', { phieu: { vatBuyerInfo: JSON.stringify({ name: 'X', choDuyet: true }) } }],
        ['thông tin khách khai hỏng', { phieu: { vatBuyerInfo: '{hỏng' } }],
        ['số tiền đưa vào lệch 1đ', {}, { tongTien: 123451 }],
        ['MST sai khuôn', {}, { nguoiMua: { ...CONG_TY, buyerTaxCode: '12345' } }],
        ['email sai khuôn', {}, { nguoiMua: { ...CONG_TY, buyerEmail: 'khong-phai-email' } }],
        ['mã đơn rỗng', {}, { sn: '  ' }],
        ['mã đơn có ký tự lạ', {}, { sn: `${SN}' OR 1=1` }],
    ]
    for (const [ten, k, them] of dung) {
        datLai()
        const c = csdl(k)
        const im = console.warn; console.warn = () => { }
        const r = await xuatHoaDonMii(c.sp, { sn: SN, ...(them || {}) }, { ghi: true }).finally(() => { console.warn = im })
        ca(`dừng: ${ten} (${r.loi[0] || '—'})`, !r.ok && !r.daXuat && r.loi.length > 0 && daGui.length === 0 && thuDaGui.length === 0 && c.ghi.length === 0, { r, ghi: c.ghi, gui: daGui.length })
    }
    {
        datLai()
        const r = await xuatHoaDonMii(csdl({ vuTra: [{ sn: SN, maKhieuNai: 'KN1', trangThai: 'DA_HUY' }], phieuTra: [{ originalInvoice: `MII-${SN}`, code: 'T', status: 'rejected' }] }).sp, { sn: SN }, { ghi: true })
        ca('PHẢI CHO QUA: người mua đã huỷ khiếu nại / phiếu trả bị từ chối', r.daXuat, r)
        datLai()
        const r2 = await xuatHoaDonMii(csdl({ khongCoBangTra: true }).sp, { sn: SN }, { ghi: true })
        ca('PHẢI CHO QUA: cửa hàng chưa từng có bảng khiếu nại MII', r2.daXuat, r2)
        datLai()
        const r3 = await xuatHoaDonMii(csdl({ phieu: { vatBuyerInfo: JSON.stringify({ name: 'X', choDuyet: true }) } }).sp, { sn: SN, nguoiMua: CONG_TY }, { ghi: true })
        ca('PHẢI CHO QUA: khách khai chờ duyệt nhưng cửa hàng đưa thẳng người mua ⇒ dùng người mua cửa hàng đưa', r3.daXuat && daGui[0].buyerName === CONG_TY.buyerName, r3)
    }

    nhom('G. Chốt chặn chung vẫn còn')
    {
        datLai()
        const c = csdl()
        const r = await issueInvoiceForTransaction(c.sp, 'tx-mii-1', CONG_TY)
        ca('gọi thẳng đường xuất chung (không kèm giá khách trả) ⇒ vẫn chặn', !r.success && r.chanMii === true && r.error === LOI_CHAN_HD_MII && daGui.length === 0 && c.ghi.length === 0, r)
        const b = csdl({ don: { platform: 'shopee', orderNumber: 'SPE-TEST0001' }, phieu: { receiptNumber: 'ONLINE-SPE-TEST0001', customerName: 'Khách' } })
        const r2 = await issueInvoiceForTransaction(b.sp, 'tx-mii-1', {}, undefined, { mii: { tong: 123450 } })
        ca('phiếu KHÔNG phải MII mà đưa giá khách trả ⇒ từ chối, không sửa giá phiếu khác', !r2.success && !r2.chanMii && daGui.length === 0 && b.ghi.length === 0, r2)
        const r3 = await issueInvoiceForTransaction(b.sp, 'tx-mii-1', {}, undefined, {})
        ca('phiếu Shopee thường vẫn xuất theo giá trên phiếu như cũ', r3.success && daGui[0]?.total === 80000, daGui[0])
    }
    ca('lời gọi mạng duy nhất là tra MST (bị chặn mà vẫn xuất được)', goiMang.length > 0 && goiMang.every(u => u.includes(CONG_TY.buyerTaxCode)), goiMang)

    console.log(`\n${hong ? '✗' : '✓'} ${dat} đạt, ${hong} hỏng`)
    if (hong) process.exit(1)
}
chay().catch(e => { console.error('✗ bộ soát sập:', e); process.exit(1) })
