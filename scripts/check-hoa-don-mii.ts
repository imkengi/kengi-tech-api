/**
 * Bộ soát «HOÁ ĐƠN ĐIỆN TỬ CHO ĐƠN SHOPEE MII» (18/12/2026) — lib/hoaDonMii + services/hoaDonMii + đường xuất thật
 * (routes/einvoice issueInvoiceForTransaction, services/einvoice/vnpt buildHDon).
 *   npx tsx scripts/check-hoa-don-mii.ts
 *
 * Phiếu MII ghi giá S-Retail MUA (thấp); hoá đơn phải theo giá NGƯỜI MUA TRẢ, đứng tên người mua cuối. Hoá đơn đã lên cơ quan
 * thuế không rút lại được, nên bộ này canh hai phía:
 *  PHẢI ĐÚNG: tiền dòng = tổng = bằng chữ = «Giá bán» ở bảng đối soát S-Retail, người mua đúng người được khai, không lọt tên /
 *  MST / email S-Retail.
 *  PHẢI DỪNG (không gọi nhà cung cấp, không ghi gì): đơn chưa lên bảng đối soát mà chưa ai gật, S-Retail đã lấy lại tiền, đơn nhiều
 *  dòng chưa biết tiền từng dòng, đơn chưa giao, đang có khiếu nại trả hàng, đọc trả hàng hỏng, lệch số tiền đưa vào, thiếu tồn kho
 *  thuế, đã có hoá đơn, khách xin hoá đơn mang tên mình mà chưa ai duyệt thông tin.
 *  KHÔNG TỰ Ý XUẤT: công tắc tự xuất MII tắt thì hàng đợi chỉ nhận đơn khách đã gửi thông tin (nhóm I).
 * Dữ liệu hoàn toàn giả (repo công khai). Không CSDL, không mạng.
 */
import { coNguoiMuaTay, ghepGiaKhachTheoDong, giaKhachMonCuaDon, khachTraTuGhiChu, mocTuXuatMii, phieuTheoGiaKhach, soatXuatHoaDonMii } from '../src/lib/hoaDonMii'
import type { GiaKhachMon } from '../src/lib/hoaDonMii'
import { ghiChuDonMii } from '../src/lib/miiShopee'
import { xuatHoaDonMii } from '../src/services/hoaDonMii'
import { findInvoiceQueue, invoiceQueueStats, issueInvoiceForTransaction, luuHoaDonDaPhatHanh, miiChoXuatTheoNgay } from '../src/routes/einvoice'
import { luuGiaKhachMon } from '../src/services/giaKhachMii'
import { getProvider } from '../src/services/einvoice'
import { doiNamKyHieu, namVN } from '../src/lib/kyHieuHoaDon'

/** Ký hiệu của năm đang chạy. Ký hiệu lệch năm thì đường xuất dừng (lib/kyHieuHoaDon), để cứng một năm là sang năm sau bộ này tự đỏ. */
const KY_HIEU = doiNamKyHieu('C26TTT', namVN(new Date()))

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
    hongTra?: boolean; khongCoBangTra?: boolean; giaMon?: GiaKhachMon[]; hongGiaMon?: boolean; hongDon?: boolean; tonNhap?: number
    /** Dòng của đơn này trên bảng đối soát: bỏ trống ⇒ một dòng khớp đơn mẫu; [] ⇒ đơn chưa lên bảng; null ⇒ chưa nối bảng */
    doiSoat?: any[] | null; hongDoiSoat?: boolean
    hoaDon?: any[]; sanPham?: Record<string, any>; combo?: any
    /** Danh sách khách xin hoá đơn ở bảng đối soát: bỏ trống ⇒ chưa có bảng; 'giu' ⇒ đơn này còn chờ; 'xong' ⇒ đã điền, người đã quyết */
    khachXin?: 'giu' | 'xong' | 'khong-co-ten' | 'hong'
}
const SN = 'TESTMII0001'
/** Một dòng bảng đối soát của đơn mẫu: mã hàng m1, 1 cái, giá bán 123.450đ. */
const dsMau = (o: any = {}) => ({ ky: '01/12/2026-06/12/2026', loai: 'ban', modelId: 'm1', soLuong: 1, giaBan: 123450, loi: null, ...o })
const dongMau = (o: any = {}) => ({ id: 'd1', transactionId: 'tx-mii-1', productId: 'sp-1', productName: 'Hàng thử', sku: 'TEST-M', quantity: 1, baseQuantity: 1, unitPrice: 80000, discount: 0, lineTotal: 80000, ...o })
function csdl(k: KichBan = {}) {
    const ghi: string[] = []
    const hoaDon: any[] = k.hoaDon || []
    const don = k.don === null ? null : {
        id: 'dh-1', orderNumber: `MII-${SN}`, platform: 'mii', status: 'COMPLETED',
        note: 'Người mua trả Shopee 123.450đ (giá bán lẻ của S-Retail, không phải doanh thu) · Kiện TEST1',
        items: [{ externalItemId: 'm1', productId: 'sp-1', quantity: 1 }], ...(k.don || {}),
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
            if (sql.includes(`to_regclass('"MiiDoiSoat"')`)) return [{ co: k.doiSoat !== null }]
            if (sql.includes('FROM "MiiDoiSoat"')) { if (k.hongDoiSoat) throw new Error('đọc hỏng (giả)'); return p[0] === SN ? k.doiSoat ?? [dsMau()] : [] }
            if (sql.includes(`to_regclass('"MiiXinHoaDon"')`)) { if (k.khachXin === 'hong') throw new Error('đọc hỏng (giả)'); return [{ co: !!k.khachXin }] }
            if (sql.includes('FROM "MiiXinHoaDon"')) {
                if (!sql.includes('"xong" IS NULL')) throw new Error('câu đọc danh sách khách xin phải bỏ đơn đã xong')
                return k.khachXin === 'giu' && p[0] === SN ? [{ sn: SN }] : []
            }
            if (sql.includes(`to_regclass('"MiiGiaKhach"')`)) return [{ co: !!k.giaMon || !!k.hongGiaMon }]
            if (sql.includes(`to_regclass('"MiiTraHang"')`)) { if (k.hongTra) throw new Error('đọc hỏng (giả)'); return [{ co: !k.khongCoBangTra }] }
            if (sql.includes('FROM "MiiGiaKhach"')) { if (k.hongGiaMon) throw new Error('đọc hỏng (giả)'); return p[0] === SN ? k.giaMon || [] : [] }
            if (sql.includes('"MiiTraHang"')) {
                if (k.khongCoBangTra) throw new Error('relation "MiiTraHang" does not exist')
                if (!sql.includes(`"trangThai" <> 'DA_HUY'`)) throw new Error('câu đọc khiếu nại phải bỏ vụ người mua đã huỷ')
                return (k.vuTra || []).filter(v => v.sn === p[0] && v.trangThai !== 'DA_HUY')
            }
            if (sql.includes('"ImportReceiptItem"')) return (p[0] as string[]).map(s => ({ k: s, q: k.tonNhap ?? 50 }))
            if (sql.includes(`e."invoiceType" <> 'ADJUSTMENT'`)) return []
            if (sql.includes(`adj."invoiceType" = 'ADJUSTMENT'`)) return []
            throw new Error(`SQL lạ: ${sql.slice(0, 80)}`)
        },
        eInvoiceConfig: { findFirst: async () => ({ id: 'cfg', active: true, provider: 'vnpt', extra: '{}', companyName: 'Cửa hàng thử', taxCode: '', templateId: '2/001', serialNo: KY_HIEU }) },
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
                if (a.select) return { ...chon(r, a.select), ...(a.select.items ? { items: dong.map(d => chon(d, a.select.items.select)) } : {}) }
                return { ...r, customer: { ...SRETAIL }, items: dong.map(d => ({ ...d, product: { ...sanPham[d.productId], unitConversions: [] } })) }
            },
            update: async (a: any) => { ghi.push(`transaction.update ${Object.keys(a.data).join(',')}`); return {} },
        },
        onlineOrder: { findUnique: async (a: any) => { if (k.hongDon) throw new Error('đọc hỏng (giả)'); return don && a.where.orderNumber === don.orderNumber ? chon(don, a.select) : null } },
        returnOrder: { findMany: async (a: any) => (k.phieuTra || []).filter(t => a.where.originalInvoice.in.includes(t.originalInvoice) && !a.where.status.notIn.includes(t.status)) },
        bundle: { findUnique: async (a: any) => (k.combo?.id === a.where.id ? k.combo : null) },
        product: { findUnique: async (a: any) => (sanPham[a.where.id] ? { ...sanPham[a.where.id], unitConversions: [] } : null), findFirst: async () => null },
        notification: { create: async (a: any) => { ghi.push('notification.create'); return a.data } },
    }
    return { sp, ghi, hoaDon, phieu, dong }
}
const datLai = () => { daGui = []; thuDaGui = [] }
/** Phiếu có thông tin khách khai mà chưa ai duyệt. */
const CHUA_DUYET = { vatBuyerInfo: JSON.stringify({ name: 'CÔNG TY CHỜ DUYỆT', taxCode: '0987654321', choDuyet: true }) }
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
        const coGia = { trangThai: 'co-gia', lyDo: null, tong: 123450 }
        const g = (v: any) => soatXuatHoaDonMii({ don: d, phieu: { status: 'partial' }, vuTra: [], doiSoat: coGia, ...v })
        ca('đủ điều kiện ⇒ không lý do, đúng số tiền', bang(g({}), { loi: [], khachTra: 123450, nguonGia: 'doi-soat', chuaDoiSoat: false }), g({}))
        ca('đã giao (DELIVERED) cũng được', g({ don: { ...d, status: 'DELIVERED' } }).loi.length === 0)
        for (const t of ['SHIPPED', 'PROCESSED', 'READY_TO_SHIP', 'UNPAID', 'CANCELLED', '', null]) ca(`chưa giao / đã huỷ ⇒ dừng: ${t}`, g({ don: { ...d, status: t } }).loi.length > 0)
        for (const t of ['voided', 'returned', 'pending', null]) ca(`phiếu không còn hiệu lực ⇒ dừng: ${t}`, g({ phieu: { status: t } }).loi.length > 0)
        ca('chưa có phiếu ⇒ dừng', g({ phieu: null }).loi.length > 0)
        ca('không có đơn ⇒ dừng', g({ don: null }).loi.length > 0)
        ca('đang khiếu nại trả hàng ⇒ dừng', g({ vuTra: [{ maKhieuNai: 'T1', trangThai: 'DANG_TRA' }] }).loi.length > 0)
        ca('đọc trả hàng hỏng (null) ⇒ dừng, không coi là không có', g({ vuTra: null }).loi.length > 0)
        ca('tiền theo BẢNG ĐỐI SOÁT, kể cả khi ghi chú đơn mang số khác hay không có số', [d.note, 'Kiện 1'].every(note => bang([g({ don: { ...d, note }, doiSoat: { ...coGia, tong: 130000 } })].map(x => [x.loi.length, x.khachTra, x.nguonGia]), [[0, 130000, 'doi-soat']])))
        const cho = g({ doiSoat: null })
        ca('chưa lên bảng đối soát ⇒ dừng, báo được số tiền để người dùng gật', cho.loi.length === 1 && /chưa có trong bảng đối soát/.test(cho.loi[0]) && cho.chuaDoiSoat && cho.khachTra === 123450 && cho.nguonGia === 'don', cho)
        ca('chưa lên bảng đối soát, đã gật ⇒ xuất theo số người mua trả ghi ở đơn', bang(g({ doiSoat: null, chapNhanChuaDoiSoat: true }), { loi: [], khachTra: 123450, nguonGia: 'don', chuaDoiSoat: false }))
        ca('chưa lên bảng đối soát + còn vướng chỗ khác ⇒ không mời gật (gật cũng không xuất được)', !g({ doiSoat: null, don: { ...d, status: 'SHIPPED' } }).chuaDoiSoat && !g({ doiSoat: null, vuTra: null }).chuaDoiSoat && !g({ doiSoat: null, tongTien: 1 }).chuaDoiSoat)
        ca('gật KHÔNG bỏ qua chốt khác', g({ doiSoat: null, chapNhanChuaDoiSoat: true, don: { ...d, status: 'SHIPPED' } }).loi.length === 1 && g({ doiSoat: null, chapNhanChuaDoiSoat: true, vuTra: null }).loi.length === 1)
        ca('chưa lên bảng, ghi chú cũng không có số ⇒ dừng kể cả đã gật', [false, true].every(c => { const x = g({ doiSoat: null, chapNhanChuaDoiSoat: c, don: { ...d, note: 'Kiện 1' } }); return x.loi.length === 1 && x.khachTra === null && !x.chuaDoiSoat }))
        ca('đọc bảng đối soát hỏng (undefined) ⇒ dừng kể cả đã gật, không coi là «chưa lên bảng»', [false, true].every(c => { const x = g({ doiSoat: undefined, chapNhanChuaDoiSoat: c }); return x.loi.length === 1 && x.khachTra === null && !x.chuaDoiSoat }))
        for (const tt of ['lay-lai', 'den-bu', 'khong-chac']) ca(`bảng đối soát ghi «${tt}» ⇒ dừng kể cả đã gật, không rơi về số ở đơn`, [false, true].every(c => { const x = g({ doiSoat: { trangThai: tt, lyDo: 'lý do thử', tong: 0 }, chapNhanChuaDoiSoat: c }); return bang(x.loi, ['lý do thử']) && x.khachTra === null && !x.chuaDoiSoat }))
        for (const [v, mau] of [['cho-duyet', /chưa ai duyệt/], ['chua-co', /phiếu chưa có thông tin người mua/], ['doc-hong', /chưa đọc được danh sách khách xin/]] as const) {
            ca(`khách xin hoá đơn (${v}) ⇒ dừng, nói rõ; gật «chưa lên bảng» không bỏ qua chốt này`, g({ khachXin: v }).loi.length === 1 && mau.test(g({ khachXin: v }).loi[0])
                && g({ khachXin: v, doiSoat: null, chapNhanChuaDoiSoat: true }).loi.length === 1 && !g({ khachXin: v, doiSoat: null }).chuaDoiSoat)
        }
        ca('không vướng (null / bỏ trống) ⇒ xuất được', g({ khachXin: null }).loi.length === 0 && g({}).loi.length === 0)
        ca('đưa thẳng người mua = có MST, địa chỉ, email hoặc CCCD; chỉ có tên («Khách lẻ» màn phiếu tự điền) thì chưa tính',
            [CONG_TY, { buyerTaxCode: '0987654321' }, { buyerAddress: 'x' }, { buyerEmail: 'a@vi-du.test' }, { buyerIdNo: '079000000001' }].every(coNguoiMuaTay) && ![{}, null, undefined, { buyerName: 'Khách lẻ' }, { buyerName: 'X', buyerTaxCode: ' ', buyerEmail: '' }].some(coNguoiMuaTay))
        ca('số tiền đưa vào lệch ⇒ dừng', g({ tongTien: 123451 }).loi.length > 0)
        ca('số tiền đưa vào khớp ⇒ được', g({ tongTien: 123450 }).loi.length === 0)
        ca('nhiều chỗ sai ⇒ nói đủ các lý do', g({ phieu: null, vuTra: null, doiSoat: null, don: { status: 'SHIPPED', note: '' } }).loi.length === 4)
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
        ['đơn chưa lên bảng đối soát', { doiSoat: [] }],
        ['cửa hàng chưa nối bảng đối soát', { doiSoat: null }],
        ['đọc bảng đối soát hỏng', { hongDoiSoat: true }, { chapNhanChuaDoiSoat: true }],
        ['chưa lên bảng đối soát, đã gật, mà chưa biết khách trả bao nhiêu', { doiSoat: [], don: { note: 'Kiện TEST1' } }, { chapNhanChuaDoiSoat: true }],
        ['S-Retail đã lấy lại tiền ở kỳ sau', { doiSoat: [dsMau(), dsMau({ ky: '07/12/2026-13/12/2026', soLuong: -1 })] }, { chapNhanChuaDoiSoat: true }],
        ['đơn chỉ được đền bù', { doiSoat: [dsMau({ loai: 'den-bu' })] }, { chapNhanChuaDoiSoat: true }],
        ['dòng đối soát đọc không chắc', { doiSoat: [dsMau({ loi: 'ô tiền không đọc được' })] }, { chapNhanChuaDoiSoat: true }],
        ['bảng đối soát ghi mã hàng khác đơn', { doiSoat: [dsMau({ modelId: 'm9' })] }, { chapNhanChuaDoiSoat: true }],
        ['bảng đối soát ghi số lượng khác đơn', { doiSoat: [dsMau({ soLuong: 2 })] }, { chapNhanChuaDoiSoat: true }],
        ['đơn hai dòng, chưa biết tiền từng dòng', { dong: [dongMau({ id: 'a' }), dongMau({ id: 'b' })] }],
        ['thiếu tồn kho thuế', { tonNhap: 0 }],
        ['khách khai đang chờ duyệt', { phieu: CHUA_DUYET }],
        ['khách khai đang chờ duyệt, lệnh chỉ đưa mỗi tên', { phieu: CHUA_DUYET }, { nguoiMua: { buyerName: 'Khách lẻ' } }],
        ['khách xin hoá đơn ở bảng đối soát, phiếu chưa có thông tin', { khachXin: 'giu' }],
        ['khách xin hoá đơn ở bảng đối soát, đã gật «chưa lên bảng»', { khachXin: 'giu', doiSoat: [] }, { chapNhanChuaDoiSoat: true }],
        ['không đọc được danh sách khách xin hoá đơn', { khachXin: 'hong' }],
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
        for (const k of [{ phieu: CHUA_DUYET }, { khachXin: 'giu' }, { khachXin: 'hong' }] as KichBan[]) {
            datLai()
            const r3 = await xuatHoaDonMii(csdl(k).sp, { sn: SN, nguoiMua: CONG_TY }, { ghi: true })
            ca(`PHẢI CHO QUA: ${k.khachXin ?? 'khách khai chờ duyệt'}, nhưng cửa hàng đưa thẳng người mua ⇒ dùng người mua cửa hàng đưa`, r3.daXuat && daGui[0].buyerName === CONG_TY.buyerName, r3)
        }
        for (const khachXin of ['xong', 'khong-co-ten'] as const) {
            datLai()
            const r4 = await xuatHoaDonMii(csdl({ khachXin }).sp, { sn: SN }, { ghi: true })
            ca(`PHẢI CHO QUA: đơn ${khachXin === 'xong' ? 'người đã bấm Gỡ' : 'không có trong danh sách khách xin'} ⇒ hoá đơn bán lẻ`, r4.daXuat && !daGui[0].buyerTaxCode, r4)
        }
        datLai()
        const daDuyet = await xuatHoaDonMii(csdl({ khachXin: 'giu', phieu: { vatBuyerInfo: JSON.stringify({ name: 'CÔNG TY ĐÃ DUYỆT', taxCode: '0987654321' }) } }).sp, { sn: SN }, { ghi: true })
        ca('PHẢI CHO QUA: người đã bấm Lưu thông tin ⇒ xuất theo thông tin đó, không cần đợi danh sách', daDuyet.daXuat && daGui[0].buyerName === 'CÔNG TY ĐÃ DUYỆT', daDuyet)
    }

    {
        datLai()
        const lech = csdl({ doiSoat: [dsMau({ giaBan: 130000 })] })
        const r = await xuatHoaDonMii(lech.sp, { sn: SN, tongTien: 130000 }, { ghi: true })
        ca('PHẢI CHO QUA: bảng đối soát khác số ghi ở đơn ⇒ hoá đơn theo bảng đối soát', r.daXuat && r.nguonGia === 'doi-soat' && daGui[0].total === 130000 && daGui[0].items[0].amount === 130000, r)
        datLai()
        const thieu = await xuatHoaDonMii(csdl({ don: { note: 'Kiện TEST1' } }).sp, { sn: SN }, { ghi: true })
        ca('PHẢI CHO QUA: ghi chú đơn không có số tiền, bảng đối soát có giá ⇒ xuất được', thieu.daXuat && daGui[0].total === 123450, thieu)
        for (const doiSoat of [[], null]) {
            datLai()
            const hoi = await xuatHoaDonMii(csdl({ doiSoat }).sp, { sn: SN }, { ghi: true })
            const gat = await xuatHoaDonMii(csdl({ doiSoat }).sp, { sn: SN, chapNhanChuaDoiSoat: true, tongTien: 123450 }, { ghi: true })
            ca(`chưa có trong bảng đối soát (${doiSoat ? 'bảng đã nối' : 'bảng chưa nối'}): mời gật kèm số tiền, gật thì xuất đúng số đó`, hoi.chuaDoiSoat === true && hoi.khachTra === 123450 && !hoi.daXuat && gat.daXuat && gat.nguonGia === 'don' && daGui.length === 1 && daGui[0].total === 123450, { hoi, gat })
        }
        datLai()
        const ba = csdl({ dong: [dongMau({ quantity: 3, baseQuantity: 3, lineTotal: 240000 })], don: { items: [{ externalItemId: 'm1', productId: 'sp-1', quantity: 3 }] }, doiSoat: [dsMau({ soLuong: 3, giaBan: 41150 })] })
        const r3 = await xuatHoaDonMii(ba.sp, { sn: SN }, { ghi: true })
        ca('đơn 3 cái: ĐƠN GIÁ trên hoá đơn = «Giá bán» của bảng đối soát, tiền dòng = đơn giá × 3', r3.daXuat && daGui[0].items[0].unitPrice === 41150 && daGui[0].items[0].quantity === 3 && daGui[0].total === 123450, daGui[0]?.items)
    }

    nhom('G. Đường xuất chung (nút ở từng phiếu, lô tick chọn, lượt 20:30) tự đổi sang giá khách trả')
    {
        datLai()
        const c = csdl()
        const r = await issueInvoiceForTransaction(c.sp, 'tx-mii-1', CONG_TY)
        ca('không kèm giá ⇒ tự đọc giá khách trả, KHÔNG xuất theo giá trên phiếu', r.success && daGui.length === 1 && daGui[0].total === 123450 && daGui[0].items[0].amount === 123450 && c.hoaDon[0]?.totalAmount === 123450, { r, gui: daGui[0] })
        ca('không lọt thông tin S-Retail', !/s-retail|sretail|0123456789|0900000000/i.test(JSON.stringify(daGui[0])), daGui[0])
        const chan: [string, KichBan, RegExp][] = [
            ['chưa lên bảng đối soát', { doiSoat: [] }, /chưa có trong bảng đối soát/],
            ['chưa lên bảng, chưa biết khách trả bao nhiêu', { doiSoat: [], don: { note: 'Kiện TEST1' } }, /chưa biết số tiền người mua đã trả/],
            ['S-Retail đã lấy lại tiền', { doiSoat: [dsMau(), dsMau({ ky: '07/12/2026-13/12/2026', soLuong: -1 })] }, /đã lấy lại tiền của đơn này ở kỳ đối soát 07\/12\/2026-13\/12\/2026/],
            ['đơn chưa giao', { don: { status: 'SHIPPED' } }, /chưa giao xong/],
            ['đang khiếu nại trả hàng', { vuTra: [{ sn: SN, maKhieuNai: 'KN1', trangThai: 'DANG_TRA' }] }, /khiếu nại trả hàng KN1/],
            ['đọc trả hàng hỏng', { hongTra: true }, /chưa đọc được danh sách trả hàng/],
            ['đọc đơn hỏng', { hongDon: true }, /chưa đọc được đơn/],
            ['không tìm thấy đơn', { don: null }, /không có đơn MII này/],
        ]
        for (const [ten, k, mau] of chan) {
            datLai()
            const cc = csdl(k)
            const im = console.warn; console.warn = () => { }
            const x = await issueInvoiceForTransaction(cc.sp, 'tx-mii-1', CONG_TY).finally(() => { console.warn = im })
            ca(`chừa lại, nói rõ lý do, không ném lỗi: ${ten}`, !x.success && x.chanMii === true && mau.test(x.error || '') && !x.record && daGui.length === 0 && cc.ghi.length === 0, { x, ghi: cc.ghi })
        }
        for (const [ten, k, mau] of [
            ['thông tin khách khai chưa duyệt', { phieu: CHUA_DUYET }, /chưa ai duyệt/],
            ['khách xin hoá đơn mà phiếu chưa có thông tin', { khachXin: 'giu' }, /phiếu chưa có thông tin người mua/],
            ['danh sách khách xin đọc hỏng', { khachXin: 'hong' }, /chưa đọc được danh sách khách xin/],
        ] as [string, KichBan, RegExp][]) {
            for (const body of [{}, { buyerName: 'Khách lẻ' }]) {
                datLai()
                const cc = csdl(k)
                const im = console.warn; console.warn = () => { }
                const x = await issueInvoiceForTransaction(cc.sp, 'tx-mii-1', body).finally(() => { console.warn = im })
                ca(`chừa lại khi không đưa người mua (${JSON.stringify(body)}): ${ten}`, !x.success && x.chanMii === true && mau.test(x.error || '') && daGui.length === 0 && cc.ghi.length === 0, { x, ghi: cc.ghi })
            }
            datLai()
            const tay = await issueInvoiceForTransaction(csdl(k).sp, 'tx-mii-1', CONG_TY)
            ca(`người xem lại ở màn phiếu rồi bấm xuất ⇒ ra đúng người mua đó: ${ten}`, tay.success && daGui[0]?.buyerTaxCode === CONG_TY.buyerTaxCode, tay)
        }
        datLai()
        const choGat = await issueInvoiceForTransaction(csdl({ doiSoat: [] }).sp, 'tx-mii-1', {})
        ca('chỉ vướng bảng đối soát ⇒ trả kèm số tiền để web hỏi lại; vướng thêm chỗ khác thì không', choGat.chuaDoiSoat?.khachTra === 123450
            && !(await issueInvoiceForTransaction(csdl({ doiSoat: [], don: { status: 'SHIPPED' } }).sp, 'tx-mii-1', {})).chuaDoiSoat && daGui.length === 0, choGat)
        const daGat = await issueInvoiceForTransaction(csdl({ doiSoat: [] }).sp, 'tx-mii-1', {}, undefined, { chapNhanChuaDoiSoat: true })
        ca('người dùng gật ⇒ xuất theo số người mua trả', daGat.success && daGui.length === 1 && daGui[0].total === 123450, daGat)
        datLai()
        const b = csdl({ don: { platform: 'shopee', orderNumber: 'SPE-TEST0001' }, phieu: { receiptNumber: 'ONLINE-SPE-TEST0001', customerName: 'Khách' } })
        const r2 = await issueInvoiceForTransaction(b.sp, 'tx-mii-1', {}, undefined, { mii: { tong: 123450 } })
        ca('phiếu KHÔNG phải MII mà đưa giá khách trả ⇒ từ chối, không sửa giá phiếu khác', !r2.success && !r2.chanMii && daGui.length === 0 && b.ghi.length === 0, r2)
        const r3 = await issueInvoiceForTransaction(b.sp, 'tx-mii-1', {}, undefined, {})
        ca('phiếu Shopee thường vẫn xuất theo giá trên phiếu như cũ', r3.success && daGui[0]?.total === 80000, daGui[0])
        datLai()
        const s = csdl({ khachXin: 'hong', don: { platform: 'shopee', orderNumber: 'SPE-TEST0001' }, phieu: { receiptNumber: 'ONLINE-SPE-TEST0001', customerName: 'Khách', ...CHUA_DUYET } })
        ca('chốt khách xin hoá đơn chỉ áp cho đơn MII: phiếu sàn khác bấm xuất từng phiếu vẫn như cũ', (await issueInvoiceForTransaction(s.sp, 'tx-mii-1', {})).success && daGui.length === 1, daGui)
    }
    nhom('H. Đơn nhiều món: tiền từng món lấy từ tệp S-Retail, không chia theo tỷ lệ')
    {
        const d = (modelId: any, soLuong: any, khachTra: any) => ({ modelId, soLuong, khachTra })
        ca('đơn một món ⇒ không cần lưu (tổng ở ghi chú là đủ)', bang(giaKhachMonCuaDon({ dong: [d('m1', 1, 1000)] }), []))
        ca('đơn hai món đủ số ⇒ lưu cả hai', bang(giaKhachMonCuaDon({ dong: [d('m1', 1, 60000), d('m2', 2, 63450)] }), [d('m1', 1, 60000), d('m2', 2, 63450)]))
        for (const [ten, x] of [['thiếu tiền', d('m2', 1, null)], ['tiền 0đ', d('m2', 1, 0)], ['thiếu mã', d(null, 1, 5000)], ['số lượng 0', d('m2', 0, 5000)], ['trùng mã', d('m1', 1, 5000)]] as const) {
            ca(`hai món, một món ${ten} ⇒ không lưu gì`, bang(giaKhachMonCuaDon({ dong: [d('m1', 1, 60000), x] }), []))
        }
        const P = (id: string, productId: string, quantity: number) => ({ id, productId, quantity })
        const D = (externalItemId: string, productId: string | null, quantity: number) => ({ externalItemId, productId, quantity })
        const mon = [d('m1', 1, 60000), d('m2', 2, 63450)]
        ca('ghép đúng dòng dù thứ tự khác nhau', bang(ghepGiaKhachTheoDong([P('b', 'sp-2', 2), P('a', 'sp-1', 1)], [D('m1', 'sp-1', 1), D('m2', 'sp-2', 2)], mon).theoDong, { b: 63450, a: 60000 }))
        ca('hai phân loại cùng một hàng kho, khác số lượng ⇒ vẫn ghép đúng', bang(ghepGiaKhachTheoDong([P('a', 'sp-1', 1), P('b', 'sp-1', 2)], [D('m2', 'sp-1', 2), D('m1', 'sp-1', 1)], mon).theoDong, { a: 60000, b: 63450 }))
        ca('hai món cùng số lượng ⇒ ghép theo mã phân loại, không theo thứ tự trong tệp',
            bang(ghepGiaKhachTheoDong([P('a', 'sp-1', 1), P('b', 'sp-2', 1)], [D('m1', 'sp-1', 1), D('m2', 'sp-2', 1)], [d('m2', 1, 63450), d('m1', 1, 60000)]).theoDong, { a: 60000, b: 63450 }))
        const hong: [string, any[], any[], GiaKhachMon[]][] = [
            ['chưa lưu tiền từng món', [P('a', 'sp-1', 1), P('b', 'sp-2', 2)], [D('m1', 'sp-1', 1), D('m2', 'sp-2', 2)], []],
            ['tệp thiếu một món', [P('a', 'sp-1', 1), P('b', 'sp-2', 2)], [D('m1', 'sp-1', 1), D('m2', 'sp-2', 2)], [mon[0]]],
            ['phiếu thừa một dòng', [P('a', 'sp-1', 1), P('b', 'sp-2', 2), P('c', 'sp-3', 1)], [D('m1', 'sp-1', 1), D('m2', 'sp-2', 2)], mon],
            ['số lượng trên phiếu đã đổi', [P('a', 'sp-1', 1), P('b', 'sp-2', 1)], [D('m1', 'sp-1', 1), D('m2', 'sp-2', 2)], mon],
            ['hàng trên phiếu khác hàng của đơn', [P('a', 'sp-1', 1), P('b', 'sp-9', 2)], [D('m1', 'sp-1', 1), D('m2', 'sp-2', 2)], mon],
            ['dòng đơn chưa ghép hàng kho', [P('a', 'sp-1', 1), P('b', 'sp-2', 2)], [D('m1', 'sp-1', 1), D('m2', null, 2)], mon],
            ['số lượng trong tệp khác đơn', [P('a', 'sp-1', 1), P('b', 'sp-2', 2)], [D('m1', 'sp-1', 1), D('m2', 'sp-2', 2)], [mon[0], d('m2', 1, 63450)]],
        ]
        for (const [ten, p, o, m] of hong) ca(`không ghép được ⇒ lý do: ${ten}`, !!ghepGiaKhachTheoDong(p, o, m).loi)

        const haiMon: KichBan = {
            don: { items: [D('m1', 'sp-1', 1), D('m2', 'sp-2', 2)] },
            dong: [dongMau({ id: 'a' }), dongMau({ id: 'b', productId: 'sp-2', sku: 'TEST-N', productName: 'Hàng thử 2', quantity: 2, baseQuantity: 2, lineTotal: 40000, unitPrice: 20000 })],
            sanPham: {
                'sp-1': { id: 'sp-1', sku: 'TEST-M', name: 'Món 1', baseUnit: 'Cái', bundleId: null }, 'sp-2': { id: 'sp-2', sku: 'TEST-N', name: 'Món 2', baseUnit: 'Cái', bundleId: null },
            },
        }
        datLai()
        const c = csdl({ ...haiMon, doiSoat: [], giaMon: mon })
        const dsHai = [dsMau({ giaBan: 60000 }), dsMau({ modelId: 'm2', soLuong: 2, giaBan: 31725 })]
        const theoBang = csdl({ ...haiMon, doiSoat: dsHai })
        const rb = await issueInvoiceForTransaction(theoBang.sp, 'tx-mii-1', {})
        ca('hai món theo bảng đối soát: từng dòng = giá bán × số lượng của món đó, không cần tiền từng món ở tệp đơn', rb.success && bang(daGui[0]?.items.map((i: any) => i.amount), [60000, 63450]) && daGui[0].total === 123450, daGui[0] || rb)
        datLai()
        const thieuMon = await issueInvoiceForTransaction(csdl({ ...haiMon, doiSoat: [dsHai[0]], giaMon: mon }).sp, 'tx-mii-1', {}, undefined, { chapNhanChuaDoiSoat: true })
        ca('bảng đối soát thiếu một món ⇒ chừa lại, không bù bằng số ở tệp đơn', !thieuMon.success && thieuMon.chanMii === true && /bảng đối soát có 1 món/.test(thieuMon.error || '') && daGui.length === 0, thieuMon)
        const GAT = { chapNhanChuaDoiSoat: true }
        const r = await issueInvoiceForTransaction(c.sp, 'tx-mii-1', {}, undefined, GAT)
        ca('chưa lên bảng, đã gật: từng dòng đúng tiền món đó, tổng đúng số khách trả', r.success && bang(daGui[0]?.items.map((i: any) => [i.name ?? i.itemName, i.amount]).map((x: any) => x[1]), [60000, 63450]) && daGui[0].total === 123450, daGui[0])
        for (const [ten, k, mau] of [
            ['chưa có tiền từng món', { ...haiMon, doiSoat: [] }, /chưa biết người mua trả bao nhiêu cho từng món/],
            ['từng món cộng lại khác tổng', { ...haiMon, doiSoat: [], giaMon: [mon[0], d('m2', 2, 63000)] }, /khác tổng người mua trả/],
            ['đọc tiền từng món hỏng', { ...haiMon, doiSoat: [], hongGiaMon: true }, /chưa đọc được tiền từng món/],
        ] as [string, KichBan, RegExp][]) {
            datLai()
            const cc = csdl(k)
            const im = console.warn; console.warn = () => { }
            const x = await issueInvoiceForTransaction(cc.sp, 'tx-mii-1', {}, undefined, GAT).finally(() => { console.warn = im })
            ca(`chừa lại, nói rõ lý do: ${ten}`, !x.success && x.chanMii === true && mau.test(x.error || '') && daGui.length === 0 && cc.ghi.length === 0, x)
        }
        let cau = '', thamSo: any[] = []
        const spGhi = { $executeRawUnsafe: async (s: string, ...p: any[]) => { cau = s; thamSo = p; return 0 } }
        await luuGiaKhachMon(spGhi, [{ sn: 'A', mon }, { sn: 'B', mon: [] }])
        ca('lưu: bốn cột dài bằng nhau, đơn không có món nào thì không ghi dòng', /INSERT INTO "MiiGiaKhach"/.test(cau) && bang(thamSo, [['A', 'A'], ['m1', 'm2'], [1, 2], [60000, 63450]]), thamSo)
        cau = ''
        await luuGiaKhachMon(spGhi, [{ sn: 'B', mon: [] }])
        ca('không có gì để lưu ⇒ không gọi CSDL', cau === '')
    }

    nhom('I. Hàng đợi: đơn MII chỉ vào khi khách gửi thông tin, hoặc giao từ mốc bật tự xuất MII và đã có đơn giá đối soát')
    {
        const luc = '2026-12-18T09:00:00.000Z'
        ca('công tắc tắt / thiếu mốc / mốc hỏng ⇒ không tự xuất', [{}, null, { autoIssueMii: true }, { autoIssueMiiSince: luc }, { autoIssueMii: false, autoIssueMiiSince: luc }, { autoIssueMii: true, autoIssueMiiSince: 'hỏng' }].every(x => mocTuXuatMii(x) === null))
        ca('bật đủ ⇒ đúng mốc', mocTuXuatMii({ autoIssueMii: true, autoIssueMiiSince: luc })?.toISOString() === luc)
        ca('bật tự xuất của sàn khác KHÔNG kéo theo đơn MII', mocTuXuatMii({ autoIssueOnDelivery: true, autoIssueSince: luc }) === null)
        const nghe = (coBang: boolean, thieu = '') => {
            const cau: { sql: string; p: any[] }[] = []
            return { cau, sp: { eInvoiceConfig: { findFirst: async () => null }, $queryRawUnsafe: async (sql: string, ...p: any[]) => { if (sql.includes('to_regclass')) return [{ co: coBang && !(thieu && sql.includes(thieu)) }]; cau.push({ sql, p }); return [] } } }
        }
        const gon = (s: string) => s.replace(/\s+/g, ' ')
        const tat = nghe(true), bat = nghe(false), batCoBang = nghe(true), chuaCoDs = nghe(true, 'MiiXinHoaDon')
        await findInvoiceQueue(tat.sp, {}); await invoiceQueueStats(tat.sp, new Date(0), new Date())
        await findInvoiceQueue(bat.sp, { miiTu: new Date(luc) }); await invoiceQueueStats(bat.sp, new Date(0), new Date(), undefined, undefined, new Date(luc)); await miiChoXuatTheoNgay(bat.sp)
        ca('công tắc tắt: cả bốn câu chỉ nhận phiếu MII có thông tin khách', tat.cau.length === 4 && tat.cau.every(c => /'ONLINE-MII-%'\) OR t\."vatBuyerInfo" IS NOT NULL\)/.test(gon(c.sql))), tat.cau.map(c => gon(c.sql)))
        await findInvoiceQueue(batCoBang.sp, { miiTu: new Date(luc) }); await invoiceQueueStats(batCoBang.sp, new Date(0), new Date(), undefined, undefined, new Date(luc)); await miiChoXuatTheoNgay(batCoBang.sp)
        ca('công tắc bật, chưa nối bảng đối soát: không phiếu nào vào theo mốc', bat.cau.slice(0, 4).every(c => gon(c.sql).includes(`>= '${luc}'::timestamp AND NULL::float8 IS NOT NULL)`)) && bat.cau.every(c => !c.sql.includes('"MiiDoiSoat"')), gon(bat.cau[0].sql))
        await findInvoiceQueue(chuaCoDs.sp, { miiTu: new Date(luc) }); await invoiceQueueStats(chuaCoDs.sp, new Date(0), new Date(), undefined, undefined, new Date(luc)); await miiChoXuatTheoNgay(chuaCoDs.sp)
        const CO_GIA = `>= '${luc}'::timestamp AND \\(SELECT CASE WHEN BOOL_AND.+?FROM "MiiDoiSoat" d WHERE d\\."sn" = SUBSTRING\\(o\\."orderNumber" FROM 5\\)\\) IS NOT NULL`
        const CHUA_DIEN = '(t."vatBuyerInfo" IS NULL AND EXISTS (SELECT 1 FROM "MiiXinHoaDon" x WHERE x."sn" = SUBSTRING(o."orderNumber" FROM 5) AND x."xong" IS NULL))'
        const thoat = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        ca('công tắc bật, đã nối bảng: phiếu theo mốc phải có giá đối soát VÀ không phải đơn khách xin hoá đơn chưa điền', batCoBang.cau.slice(0, 4).every(c => new RegExp(`${CO_GIA} AND NOT ${thoat(CHUA_DIEN)}\\)`).test(gon(c.sql))), gon(batCoBang.cau[0].sql))
        ca('chưa có danh sách khách xin ⇒ chỉ đòi giá, không nhắc tới bảng chưa có', chuaCoDs.cau.slice(0, 4).every(c => new RegExp(`${CO_GIA}\\)`).test(gon(c.sql))) && chuaCoDs.cau.every(c => !c.sql.includes('"MiiXinHoaDon"')), gon(chuaCoDs.cau[0].sql))
        const CO_CO = `POSITION('"choDuyet":true' IN COALESCE(t."vatBuyerInfo", '')) > 0`
        ca('danh sách nói rõ phiếu nào chờ duyệt: cờ trên phiếu, hoặc đơn MII khách xin mà chưa điền', gon(batCoBang.cau[0].sql).includes(`OR (`) && new RegExp(`\\(${thoat(CO_CO)} OR \\(.+?'mii'.+? AND ${thoat(CHUA_DIEN)}\\)\\) AS "choDuyet"`).test(gon(batCoBang.cau[0].sql)) && gon(bat.cau[0].sql).includes(`(${CO_CO}) AS "choDuyet"`), gon(batCoBang.cau[0].sql))
        {
            const ngay = gon(batCoBang.cau[4].sql)
            const loc = (cot: string) => ngay.match(new RegExp(`FILTER \\(WHERE ([^"]*(?:"(?!${cot}")[^"]*)*)\\)(?:,0\\))?::(?:int|float8) AS "?${cot}"?`))?.[1] ?? ''
            ca('màn chọn ngày: đơn chờ duyệt KHÔNG nằm trong số sẽ xuất, đếm riêng', ngay.includes('AS "choDuyet"') && (ngay.match(/AND NOT \(POSITION\(/g) || []).length === 4 && / AND \(POSITION\([^;]+?\)::int AS "choDuyet"/.test(ngay), [loc('phieu'), ngay])
        }
        ca('màn chọn ngày vẫn đếm cả đơn chưa lên bảng đối soát', /IS NOT NULL OR \(COALESCE\(o\."deliveredAt", o\."createdAt"\) >= '1970-01-01T00:00:00\.000Z'::timestamp\)\)/.test(gon(batCoBang.cau[4].sql)), gon(batCoBang.cau[4].sql))
        ca('số tham số khớp đúng câu SQL (thừa một tham số là Postgres từ chối)', [...tat.cau, ...bat.cau, ...batCoBang.cau].every(c => Math.max(...[...c.sql.matchAll(/\$(\d+)/g)].map(m => Number(m[1]))) === c.p.length), [...tat.cau, ...bat.cau].map(c => c.p.length))
        ca('có bảng khiếu nại MII thì tính là đang trả hàng; chưa có bảng thì không nhắc tới', tat.cau.filter(c => c.sql.includes('$4')).every(c => c.sql.includes('"MiiTraHang"')) && bat.cau.every(c => !c.sql.includes('"MiiTraHang"')))
        ca('tên + địa chỉ S-Retail không ra hàng đợi', [tat.cau[0], bat.cau[0]].every(c => bang(gon(c.sql).match(/THEN NULL ELSE (?:t\."customerName"|c\.address) END/g), ['THEN NULL ELSE t."customerName" END', 'THEN NULL ELSE c.address END'])), gon(tat.cau[0].sql).slice(0, 400))
        ca('tiền hàng đợi của đơn MII không lấy giá trên phiếu', [...tat.cau, ...bat.cau, ...batCoBang.cau].every(c => !/SUM\(t\.total\)|, t\.total,/.test(c.sql)))
    }
    nhom('J. Nhà cung cấp đã phát hành mà cơ sở dữ liệu mất kết nối đúng lúc lưu')
    {
        const im = console.warn; console.warn = () => { }
        const P = (code: string) => Object.assign(new Error(code), { code })
        /** Bảng hoá đơn giả: lần lưu thứ n ném loi[n]; `daGhi` ⇒ máy chủ đã ghi xong rồi mới rớt kết nối. */
        const bangHd = (loi: (string | null)[], daGhi = false) => {
            const hd: any[] = []; let goi = 0
            return { hd, soLan: () => goi, sp: { eInvoice: {
                findFirst: async (a: any) => hd.find(h => h.invoiceNumber === a.where.invoiceNumber && h.transactionId === a.where.transactionId) || null,
                create: async (a: any) => { const l = loi[goi++]; if (!l || daGhi) hd.push(a.data); if (l) throw P(l); return a.data },
            } } }
        }
        const to = { transactionId: 'tx-1', invoiceNumber: '901', status: 'SENT' }
        const nghi: number[] = []; const cho = async (ms: number) => { nghi.push(ms) }
        const a = bangHd(['P1001', 'P1017', 'P2024'])
        ca('rớt ba lần rồi lại được ⇒ lưu đúng một bản', (await luuHoaDonDaPhatHanh(a.sp, to, cho)).invoiceNumber === '901' && a.hd.length === 1 && a.soLan() === 4, a.hd)
        const b = bangHd(['P1017'], true)
        ca('máy chủ ghi xong mới rớt ⇒ không ghi bản thứ hai', (await luuHoaDonDaPhatHanh(b.sp, to, cho)).invoiceNumber === '901' && b.hd.length === 1 && b.soLan() === 1, b.hd)
        const c = bangHd(['P2002'])
        const loiC = await luuHoaDonDaPhatHanh(c.sp, to, cho).catch(e => String(e.message))
        ca('lỗi dữ liệu ⇒ không thử lại, báo rõ số hoá đơn đã xuất', c.soLan() === 1 && /số 901 nhưng chưa lưu được/.test(loiC), loiC)
        nghi.length = 0
        const d = bangHd(Array(50).fill('P1001'))
        const loiD = await luuHoaDonDaPhatHanh(d.sp, to, cho).catch(e => String(e.message))
        const tong = nghi.reduce((s, n) => s + n, 0)
        ca('mất kết nối mãi ⇒ bỏ sau 1–3 phút (hạn một phiếu của lượt đêm là 12 phút), báo rõ số', /số 901/.test(loiD) && tong >= 60_000 && tong <= 180_000, { loiD, tong })

        datLai()
        const that = csdl(), taoGoc = that.sp.eInvoice.create; let lan = 0
        that.sp.eInvoice.create = async (x: any) => { if (lan++ === 0) throw P('P1001'); return taoGoc(x) }
        const r = await issueInvoiceForTransaction(that.sp, 'tx-mii-1', CONG_TY)
        ca('đường xuất thật: lần lưu đầu rớt ⇒ vẫn có bản ghi, nhà cung cấp chỉ bị gọi một lần', r.success && daGui.length === 1 && that.hoaDon.length === 1 && that.hoaDon[0].status === 'SENT', { r, gui: daGui.length })
        console.warn = im
    }
    ca('lời gọi mạng duy nhất là tra MST (bị chặn mà vẫn xuất được)', goiMang.length > 0 && goiMang.every(u => u.includes(CONG_TY.buyerTaxCode)), goiMang)

    console.log(`\n${hong ? '✗' : '✓'} ${dat} đạt, ${hong} hỏng`)
    if (hong) process.exit(1)
}
chay().catch(e => { console.error('✗ bộ soát sập:', e); process.exit(1) })
