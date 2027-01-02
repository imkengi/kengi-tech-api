/**
 * Kiểm danh sách HOÁ ĐƠN ĐT › CẦN ĐIỀU CHỈNH — npx tsx scripts/check-hd-can-dieu-chinh.ts
 *
 * 03/12/2026: hoaDonCanDieuChinh (routes/einvoice) trước chỉ nối trả hàng ĐƠN SÀN qua OnlineOrder ⇒ trả ở quầy, phiếu
 * nhập tay / KiotViet và PHIẾU BÁN ĐÃ HUỶ (PUT /transactions/:id/void hứa "hiện ở Cần điều chỉnh") là điểm mù; đơn gốc
 * bị cron dọn thì phiếu trả sàn cũng trượt. Nay gộp UNION ALL nhiều cách nối. Bộ này canh (prisma giả, KHÔNG chạm DB):
 *   · câu SQL có đủ các cách nối + nhánh phiếu huỷ, trạng thái trả ở quầy 'completed' được tính
 *   · một cặp (hoá đơn, phiếu trả) khớp nhiều cách nối chỉ ra MỘT dòng; phiếu huỷ ⇒ một dòng cho cả hoá đơn
 *   · nguyên nhân huỷ đọc đúng từng dấu (huỷ tay / sửa phiếu / sàn hoàn tiền / S-Retail / đơn sàn / khác) + ngày
 *   · đề xuất luôn là ĐIỀU CHỈNH GIẢM (thay thế phát hành lại y nguyên dòng cũ — không giảm doanh thu)
 *   · tổng: trả hàng tách khỏi phiếu huỷ; cắt 300 dòng; đọc hỏng thì NÉM (không ra danh sách rỗng giả)
 *   · dựng dòng điều chỉnh TOÀN BỘ từ hoá đơn gốc cộng lại đúng tổng
 *   · 29/12/2026, dựng dòng từ PHIẾU TRẢ (dungDongDieuChinh + lib/dongDieuChinh): phiếu 1 Thùng + 2 Cái cùng mã, hoá đơn ghi theo đơn vị khác
 *     đơn vị bán, đơn sàn khác tên / đã gộp mã / combo ⇒ đúng dòng, đúng đơn giá, lệch 0; không chắc dòng nào ⇒ nêu lý do, không phát hành thẳng
 *     Câu SQL cộng lại tồn kho thuế: kho mã không có Postgres để chạy thử nên chỉ canh nội dung câu (nhóm I).
 *   · 29/12/2026, khách trả LẦN HAI (nhóm J, nhà cung cấp giả): mỗi phiếu trả một tờ, một khoá riêng, không giảm quá hoá đơn. Bản cũ gửi mọi lần cùng một
 *     khoá nên lần hai không ra tờ nào mà sổ vẫn ghi thêm một bản ghi mang số của tờ đầu; danh sách thì không nhắc lần hai.
 *   · 29/12/2026, phiếu bán ĐÃ HUỶ vẫn giữ vế «đã bán» của tồn kho thuế tới khi điều chỉnh (I4–I7). Bản cũ bỏ ngay lúc huỷ rồi lại cộng tờ điều chỉnh ⇒ dư.
 */
import einvoiceRouter, { hoaDonCanDieuChinh, dungDongDieuChinh, dungDongDieuChinhToanBo, issueInvoiceForTransaction } from '../src/routes/einvoice'
import { giaTriTraCuaDong } from '../src/lib/traHangPhieu'
import { doiNamKyHieu, namVN } from '../src/lib/kyHieuHoaDon'
import { khopWhere } from './gia-hang-tra'
import { rutHanVnpt, vnptGia as vnptTrangThai, type KichBan } from './gia-vnpt'

/** Ký hiệu của năm đang chạy. Ký hiệu lệch năm thì đường xuất dừng (lib/kyHieuHoaDon), để cứng một năm là sang năm sau bộ này tự đỏ. */
const KY_HIEU = doiNamKyHieu('C26MGI', namVN(new Date()))

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe).slice(0, 700)}` : ''}`) }
}

/** Dòng hoá đơn (cột chung của mọi nhánh UNION). */
const hd = (id: string, so: string, them: Record<string, any> = {}) => ({
    id, invoiceNumber: so, invoiceSymbol: '1C26TAA', invoiceDate: new Date('2026-11-01T03:00:00Z'), status: 'SENT',
    totalAmount: 100_000, buyerName: 'Khách thử', transactionId: `t-${id}`, replacedByInvoiceId: null, notes: null,
    issuedAt: new Date('2026-11-01T03:00:00Z'), receiptNumber: `HD-${id}`, txTotal: 100_000, txStatus: 'completed',
    orderStatus: null, platform: null, ...them,
})
const tra = (h: any, ro: Record<string, any>) => ({
    ...h, nguonDong: 'tra', txNotes: null, returnId: ro.returnId, returnCode: ro.returnCode, returnStatus: ro.returnStatus ?? 'completed',
    refundAmount: ro.refundAmount ?? 0, returnDate: ro.returnDate ?? new Date('2026-11-10T03:00:00Z'),
    returnChannelId: ro.returnChannelId ?? null, returnRefundMethod: ro.returnRefundMethod ?? 'cash', returnReason: ro.returnReason ?? 'Khách đổi ý',
    returnItemCount: ro.returnItemCount ?? 1,
})
const huy = (h: any, ghiChu: string | null) => ({
    ...h, txStatus: 'voided', nguonDong: 'huy', txNotes: ghiChu, returnId: null, returnCode: null, returnStatus: null,
    refundAmount: h.txTotal, returnDate: null, returnChannelId: null, returnRefundMethod: null, returnReason: null, returnItemCount: 0,
})
const giaDb = (rows: any[] | Error, sqls: string[] = []) => ({
    $queryRawUnsafe: async (sql: string) => { sqls.push(sql); if (rows instanceof Error) throw rows; return rows },
})

// ─── Phiếu bán → HĐ gốc → phiếu trả, đều bịa. HĐ gốc do CHÍNH đường xuất dựng, chế độ xem thử nên không gọi nhà cung cấp ───
const goiMang: string[] = []
;(globalThis as any).fetch = async (u: any) => { goiMang.push(String(u)); throw new Error('bộ kiểm chặn mạng') }

/** Hàng đếm theo Cái; 1 Thùng = 6 Cái, 1 Vỉ = 10 Cái. `invoiceUnit`: đơn vị ghi trên hoá đơn. */
const hang = (id: string, name: string, invoiceUnit: string | null = null, them: any = {}) => ({
    id, sku: id.toUpperCase(), name, baseUnit: 'Cái', invoiceUnit, bundleId: null, mergedIntoId: null,
    unitConversions: [{ fromUnit: 'Cái', toUnit: 'Thùng', conversionRate: 6 }, { fromUnit: 'Cái', toUnit: 'Vỉ', conversionRate: 10 }], ...them,
})
/** [mặt hàng, số đã bán, số theo đơn vị gốc, thành tiền] */
type Ban = [any, number, number, number]
interface TuyChon {
    /** Trả ở quầy: [dòng thứ mấy của phiếu bán, số lượng]; đơn giá ghi như PUT /transactions/:id/return */
    quay?: [number, number][]
    /** Món viết thẳng trên phiếu trả (đơn sàn, nhập tay) */
    mon?: any[]
    hoan?: number; thue?: number; giam?: number
    hang?: any[]; combo?: any[]; anhXa?: any[]
    /** Dòng HĐ gốc đã sửa tay; bỏ trống ⇒ như đường xuất dựng */
    hoaDon?: any[]
    hongDoc?: boolean
}
async function khoTra(ban: Ban[], o: TuyChon) {
    const tienHang = ban.reduce((s, b) => s + b[3], 0), giam = o.giam || 0, thue = o.thue || 0
    const phieu = {
        id: 't1', receiptNumber: 'HD1', status: 'completed', subtotal: tienHang, discount: giam, tax: thue, total: tienHang - giam + thue,
        items: ban.map(([product, quantity, baseQuantity, lineTotal], i) => ({
            id: `d${i}`, productId: product.id, productName: product.name, sku: product.sku, quantity, baseQuantity, unitPrice: lineTotal / quantity, lineTotal, product,
        })),
    }
    const phieuTra: any[] = []
    const lapTra = (code: string, o: TuyChon) => {
        const mon = o.mon || (o.quay || []).map(([i, sl]) => {
            const d = phieu.items[i]!
            return { productId: d.productId, productName: d.productName, sku: d.sku, quantity: sl, unitPrice: Math.round(giaTriTraCuaDong(d, sl, { subtotal: tienHang, giamGiaPhieu: giam }) / sl) }
        })
        const tienTra = mon.reduce((s, m) => s + m.quantity * m.unitPrice, 0)
        phieuTra.push({ code, totalRefund: o.hoan ?? tienTra + Math.round(thue * tienTra / (tienHang - giam)), items: mon })
    }
    lapTra('RT-1', o)
    const kho = [...ban.map(b => b[0]), ...(o.hang || [])], sqls: string[] = [], ghi: string[] = [], to: any[] = []
    const goc: any = { id: 'hd1', transactionId: 't1', status: 'SENT', items: [] }
    const db: any = {
        goc, sqls, ghi, to, lapTra, phieuTra,
        $executeRawUnsafe: async () => 0,
        $queryRawUnsafe: async (sql: string) => { sqls.push(sql); return [] },
        eInvoiceConfig: { findFirst: async () => ({ provider: 'vnpt', companyName: 'Cửa hàng thử', apiUrl: 'https://gia.example.test', apiKey: 'gia', apiSecret: 'gia', templateId: '2', serialNo: KY_HIEU }) },
        eInvoice: {
            findFirst: async (a: any) => [goc, ...to].find(h => khopWhere(h, a.where)) || null, findMany: async (a: any) => to.filter(t => khopWhere(t, a.where)), findUnique: async (a: any) => [goc, ...to].find(h => h.id === a.where.id) || null,
            create: async ({ data: { items, ...h } }: any) => {
                if (h.id && to.some(t => t.id === h.id)) throw Object.assign(new Error('trùng id'), { code: 'P2002' })
                ghi.push('tạo hoá đơn'); to.push({ ...h, items: items.create }); return to.at(-1)
            },
            update: async ({ where, data: { items, ...d } }: any) => { ghi.push('sửa hoá đơn'); return Object.assign([goc, ...to].find(h => h.id === where.id), d, items?.create ? { items: items.create } : {}) },
            updateMany: async (a: any) => { const ds = [goc, ...to].filter(h => khopWhere(h, a.where)); ds.forEach(h => Object.assign(h, a.data)); return { count: ds.length } },
        },
        eInvoiceItem: { findMany: async (a: any) => (to.find(h => h.id === a.where.eInvoiceId) || goc).items },
        transaction: { findUnique: async () => { if (o.hongDoc && goc.items.length) throw new Error('mất kết nối'); return phieu } },
        returnOrder: { findFirst: async (a: any) => phieuTra.find(p => p.code === a.where.code) || null, findMany: async (a: any) => phieuTra.filter(p => a.where.OR ? a.where.OR.some((x: any) => x.transactionId === 't1') : a.where.code.in.includes(p.code))
            .map(p => a.select ? Object.fromEntries(Object.keys(a.select).map(k => [k, p[k]])) : p) },
        product: { findUnique: async (a: any) => kho.find(h => h.id === a.where.id) || null },
        bundle: { findUnique: async (a: any) => o.combo?.find(c => c.id === a.where.id) || null },
        skuMapping: { findMany: async () => o.anhXa || [] },
    }
    const { xemThu: x, error } = await issueInvoiceForTransaction(db, 't1', { ignoreTaxStock: true }, undefined, { xemThu: true })
    if (!x) throw new Error(`không dựng được HĐ gốc: ${error}`)
    Object.assign(goc, {
        totalAmount: x.total, vatAmount: x.vatAmount, totalBeforeVat: x.total - x.vatAmount,
        items: o.hoaDon || x.items.map(i => ({ itemName: i.name, unitName: i.unit, quantity: i.quantity, unitPrice: i.unitPrice, amount: i.amount, vatRate: i.vatRate, vatAmount: i.vatAmount })),
    })
    return db
}
/** Dòng HĐ gốc viết tay */
const dongHd = (quantity: number, unitPrice: number, itemName = 'Quạt điện') => ({ itemName, unitName: 'Cái', quantity, unitPrice, amount: quantity * unitPrice, vatRate: 0, vatAmount: 0 })
/** Dựng dòng điều chỉnh của phiếu trả; `dong` = các dòng viết gọn để so, dòng bị báo «chưa chắc» có dấu ⚠. */
async function dieuChinh(ban: Ban[], o: TuyChon) {
    const db = await khoTra(ban, o), kq: any = await dungDongDieuChinh(db, db.goc, 'RT-1')
    const gon = (n: number) => String(Number(n.toFixed(6)))
    return { ...kq, dong: kq.items.map((i: any) => `${i._lyDo ? '⚠ ' : ''}${gon(i.quantity)} ${i.unitName} × ${gon(i.unitPrice)}`).join(' + ') }
}
/** Gọi thẳng hàm xử lý của một đường (bỏ lớp đăng nhập, phân quyền). */
async function goiDuong(db: any, method: 'get' | 'post', duong: string, req: any): Promise<{ ma: number; than: any }> {
    const res: any = { ma: 200, status(m: number) { this.ma = m; return this }, json(b: any) { this.than = b; return this }, send(b: any) { this.than = b; return this }, set() { return this } }
    await einvoiceRouter.stack.find((l: any) => l.route?.path === duong && l.route.methods[method])!.route!.stack.at(-1)!
        .handle({ params: {}, query: {}, body: {}, user: { role: 'admin' }, storePrisma: db, ...req } as any, res, () => { })
    return res
}
/** VNPT giả trong bộ nhớ, mã VnptProvider thật vẫn chạy: Fkey nào đã có tờ thì từ chối; tra và tải theo Fkey. */
function vnptGia() {
    const to = new Map<string, { so: string; goc: string }>(), gui: string[] = [], dut = { gui: false, tra: false }
    const dap = (than: any) => new Response(JSON.stringify(than), { headers: { 'Content-Type': 'application/json' } })
    ;(globalThis as any).fetch = async (url: any, init: any = {}) => {
        const u = String(url), b = init.body ? JSON.parse(init.body) : {}
        if (u.includes('/saas/auth')) return dap({ err_code: '0', data: { access_token: 'gia', clientId: 'gia' } })
        if (u.includes('/ca-config/findAll')) return dap({ data: { datas: [{ actived: 1, flag_valid: 1, serial: 'GIA', type: 'HSM' }] } })
        if (u.includes('/invoice-adjustment/save-and-publish')) {
            const fkey = String(b.HDon.Fkey)
            gui.push(fkey)
            if (to.has(fkey)) return dap({ err_code: '1', message: `Fkey ${fkey} đã được sử dụng` })
            to.set(fkey, { so: String(1001 + to.size), goc: String(b.Fkey) })
            if (dut.gui) throw new Error('đứt mạng (giả)')
            return dap({ err_code: '0', data: [{ SHDon: to.get(fkey)!.so, MCCQT: 'M' }] })
        }
        const t = to.get(String(b.fkey ?? b.lstFkey?.[0]))
        if (u.includes('/portal/get-pos-by-fkey')) {
            if (dut.tra) throw new Error('đứt mạng (giả)')
            return dap({ data: t ? { id: t.so, status: 1, sHDon: t.so, mCCQT: 'M', statusSend: 1 } : null })
        }
        if (u.includes('/portal/download-by-fkeys')) return dap({ data: t ? [`PD94${Buffer.from(`<so>${t.so}</so>`.padEnd(200)).toString('base64')}`] : [] })
        throw new Error(`nhà cung cấp giả chưa biết ${u}`)
    }
    return { to, gui, dut }
}

async function main() {
    console.log('— Cần điều chỉnh: câu SQL —')
    {
        const sqls: string[] = []
        await hoaDonCanDieuChinh(giaDb([], sqls))
        const sql = sqls[0] || ''
        ok('A1. MỘT lượt gọi CSDL (gộp UNION ALL, không gọi từng nhánh — pool 1)', sqls.length === 1, sqls.length)
        ok('A2. đủ 4 cách nối phiếu trả + 1 nhánh phiếu huỷ (4 UNION ALL)', (sql.match(/UNION ALL/g) || []).length === 4, (sql.match(/UNION ALL/g) || []).length)
        ok('A3. nối đơn sàn qua OnlineOrder (cả dạng orderSn trần)', sql.includes(`ro."originalInvoice" = o."orderNumber" OR o."orderNumber" LIKE '%-' || ro."originalInvoice"`))
        ok('A4. nối đơn sàn đã bị cron dọn: ONLINE-||originalInvoice', sql.includes(`('ONLINE-' || ro."originalInvoice") = t."receiptNumber"`))
        ok('A5. nối trả ở quầy qua transactionId', sql.includes(`ro."transactionId" = t.id`))
        ok('A6. nối phiếu trả nhập tay theo số phiếu', sql.includes(`ro."originalInvoice" = t."receiptNumber"`))
        ok('A7. nhánh phiếu bán đã huỷ', /t\.status = 'voided'/.test(sql))
        ok(`A8. trả ở quầy ('completed') được tính, 'pending' thì chưa`, /'completed'/.test(sql) && !/'pending'/.test(sql))
        const dem = (doan: string) => sql.split(doan).length - 1
        ok('A9. mọi nhánh lọc HĐ bán còn hiệu lực: chưa bị thay thế, không phải tờ điều chỉnh, chưa giảm hết',
            [`e."replacedByInvoiceId" IS NULL`, `e."invoiceType" <> 'ADJUSTMENT'`, `(da.tien = 0 OR COALESCE(NULLIF(e."totalAmount", 0), t.total) - da.tien > 1000)`].every(d => dem(d) === 5))
        ok('A10. giá trị hàng trả lấy totalRefund trước (quầy: refundAmount = tiền THỰC chi, trừ nợ thì 0đ)',
            sql.includes(`COALESCE(NULLIF(ro."totalRefund", 0), ro."refundAmount")`))
        ok('A11. xét từng PHIẾU TRẢ đã có tờ điều chỉnh chưa (4 nhánh phiếu trả), không bỏ cả hoá đơn vì đã điều chỉnh một lần',
            dem(`dc."adjustReturnCode" = ro.code`) === 4 && dem(`"adjustedByInvoiceId" IS NULL`) === 0, [dem(`dc."adjustReturnCode" = ro.code`), dem(`"adjustedByInvoiceId" IS NULL`)])
        const hoi: string[] = []
        await hoaDonCanDieuChinh(giaDb([], hoi), ['RT-1'])
        ok('A13. hỏi riêng vài phiếu trả (tờ khai, bảng kê): mọi nhánh lọc đúng các mã đó, không kèm phiếu bán đã huỷ',
            (hoi[0]?.match(/ro\.code = ANY\(\$1::text\[\]\)/g) || []).length === 4 && !/t\.status = 'voided'/.test(hoi[0]!) && !/ANY\(\$1/.test(sql))
        const hoiBan: any[][] = []
        await hoaDonCanDieuChinh({ $queryRawUnsafe: async (...a: any[]) => { hoiBan.push(a); return [] } }, undefined, Array.from({ length: 40 }, (_, i) => `t${i}`))
        const cauBan = String(hoiBan[0]?.[0])
        ok('A14. hỏi riêng vài phiếu bán (trang Trả Hàng, chi tiết phiếu): cả 5 nhánh lọc đúng các phiếu đó, KỂ CẢ phiếu đã huỷ, trần đủ chỗ cho phiếu trả nhiều lần',
            cauBan.split('e."transactionId" = ANY($1::text[])').length - 1 === 5 && /t\.status = 'voided'/.test(cauBan) && hoiBan[0]?.[1]?.length === 40 && cauBan.split('LIMIT 400').length - 1 === 5, [hoiBan[0]?.[1]?.length, cauBan.match(/LIMIT \d+/g)])
        ok('A15. TikTok mới duyệt thì chưa hoàn tiền ⇒ cả 4 nhánh phiếu trả đều bỏ ra; phiếu Shopee đã duyệt (đã hoàn) vẫn tính', dem(`AND NOT (ro.status = 'approved' AND ro.code ~ '^RTN-TT-[0-9]')`) === 4
            && dem(`IN ('approved','refunded','processing','completed')`) === 4 && !/RTN-SH/.test(sql))
        ok('A12. bản ghi lặp cùng số không tính là một tờ', dem(`cu."invoiceNumber" = dc."invoiceNumber"`) === 9, dem(`cu."invoiceNumber" = dc."invoiceNumber"`))
    }

    console.log('— Cần điều chỉnh: gộp trùng + nguồn trả —')
    {
        const h1 = hd('e1', '0000101')
        const hSan = hd('e2', '0000102', { receiptNumber: 'ONLINE-SPE-AA1' })
        const rows = [
            // trả ở quầy khớp HAI cách nối (transactionId + originalInvoice) ⇒ một dòng
            tra(h1, { returnId: 'r1', returnCode: 'RT-1', refundAmount: 40_000, returnDate: new Date('2026-11-12T03:00:00Z') }),
            tra(h1, { returnId: 'r1', returnCode: 'RT-1', refundAmount: 40_000, returnDate: new Date('2026-11-12T03:00:00Z') }),
            // đơn sàn: dòng nối qua ONLINE- (o NULL) và dòng nối qua OnlineOrder (có platform) ⇒ giữ dòng có platform
            tra(hSan, { returnId: 'r2', returnCode: 'RTN-SH-2', returnStatus: 'approved', refundAmount: 100_000, returnChannelId: 'ch1', returnRefundMethod: 'platform_refund' }),
            tra({ ...hSan, platform: 'shopee', orderStatus: 'COMPLETED' }, { returnId: 'r2', returnCode: 'RTN-SH-2', returnStatus: 'approved', refundAmount: 100_000, returnChannelId: 'ch1', returnRefundMethod: 'platform_refund' }),
            // KiotViet + nhập tay trên CÙNG một hoá đơn khác ⇒ hai dòng (hai phiếu trả)
            tra(hd('e3', '0000103'), { returnId: 'r3', returnCode: 'TH000003', returnStatus: 'refunded', refundAmount: 30_000, returnReason: 'Nhập từ KiotViet', returnRefundMethod: null }),
            tra(hd('e3', '0000103'), { returnId: 'r4', returnCode: 'RT-4', returnStatus: 'refunded', refundAmount: 20_000 }),
        ]
        const kq: any = await hoaDonCanDieuChinh(giaDb(rows))
        const theoMa = (ma: string) => kq.items.filter((r: any) => r.returnCode === ma)
        ok('B1. trả ở quầy khớp 2 cách nối ⇒ 1 dòng', theoMa('RT-1').length === 1, theoMa('RT-1').length)
        ok('B2. trả ở quầy ⇒ nguonTra "quay", điều chỉnh giảm một phần 40.000đ/100.000đ',
            theoMa('RT-1')[0]?.nguonTra === 'quay' && theoMa('RT-1')[0]?.suggestion === 'adjust' && theoMa('RT-1')[0]?.traToanBo === false
            && /Trả một phần \(40\.000đ\/100\.000đ\)/.test(theoMa('RT-1')[0]?.suggestionLabel || ''), theoMa('RT-1')[0])
        ok('B3. đơn sàn khớp 2 cách nối ⇒ 1 dòng, GIỮ dòng có platform', theoMa('RTN-SH-2').length === 1 && theoMa('RTN-SH-2')[0]?.platform === 'shopee', theoMa('RTN-SH-2'))
        ok('B4. trả toàn bộ ⇒ VẪN điều chỉnh giảm (toàn bộ), không đề xuất thay thế',
            theoMa('RTN-SH-2')[0]?.suggestion === 'adjust' && theoMa('RTN-SH-2')[0]?.traToanBo === true
            && /ĐIỀU CHỈNH GIẢM toàn bộ/.test(theoMa('RTN-SH-2')[0]?.suggestionLabel || ''), theoMa('RTN-SH-2')[0])
        ok('B5. nguonTra: sàn / KiotViet / nhập tay', theoMa('RTN-SH-2')[0]?.nguonTra === 'san' && theoMa('TH000003')[0]?.nguonTra === 'kiotviet' && theoMa('RT-4')[0]?.nguonTra === 'nhap_tay',
            kq.items.map((r: any) => [r.returnCode, r.nguonTra]))
        ok('B6. hai phiếu trả trên cùng hoá đơn ⇒ hai dòng', kq.items.filter((r: any) => r.id === 'e3').length === 2)
        ok('B7. tổng: 4 dòng, giá trị trả 190.000đ, 1 trả toàn bộ, 0 phiếu huỷ',
            kq.total === 4 && kq.totalRefund === 190_000 && kq.fullReturns === 1 && kq.voidedReceipts === 0 && kq.voidedAmount === 0,
            { total: kq.total, totalRefund: kq.totalRefund, fullReturns: kq.fullReturns, voidedReceipts: kq.voidedReceipts })
        const lanHai: any = (await hoaDonCanDieuChinh(giaDb([tra(hd('e5', '0000105', { daDieuChinh: 40_000 }), { returnId: 'r5', returnCode: 'RT-5', refundAmount: 30_000 })]))).items[0]
        ok('B9. trả lần hai ⇒ vẫn hiện, nhãn nói hoá đơn đã giảm bao nhiêu cho lần trước', lanHai?.refundAmount === 30_000 && lanHai?.daDieuChinh === 40_000
            && /Trả một phần \(30\.000đ\/100\.000đ\).*đã điều chỉnh giảm 40\.000đ cho lần trước/.test(lanHai?.suggestionLabel || ''), lanHai)
        const thua = ['nguonDong', 'txNotes', 'returnChannelId', 'returnRefundMethod', 'returnReason']
        ok('B8. bỏ cột nội bộ khỏi kết quả (ghi chú phiếu, kênh, cách hoàn, lý do)', kq.items.every((r: any) => thua.every(k => !(k in r))),
            Object.keys(kq.items[0] || {}))
    }

    console.log('— Cần điều chỉnh: phiếu bán đã huỷ —')
    {
        const hHuyTay = hd('h1', '0000201', { totalAmount: 250_000, txTotal: 250_000 })
        const hDao = hd('h2', '0000202', { receiptNumber: 'ONLINE-SPE-BB2', platform: null })
        const hSua = hd('h3', '0000203', { issuedAt: new Date('2026-10-01T03:00:00Z') })
        const hSan = hd('h4', '0000204', { receiptNumber: 'ONLINE-TIK-CC4', issuedAt: new Date('2026-09-01T03:00:00Z') })
        const hMii = hd('h5', '0000205', { receiptNumber: 'ONLINE-MII-DD5', issuedAt: new Date('2026-08-01T03:00:00Z') })
        const hKhac = hd('h6', '0000206', { receiptNumber: 'HD000777', issuedAt: new Date('2026-07-01T03:00:00Z') })
        const rows = [
            // phiếu huỷ tay CÓ phiếu trả cũ còn nối ⇒ chỉ một dòng "phiếu huỷ" cho cả hoá đơn
            tra(hHuyTay, { returnId: 'rx', returnCode: 'RT-X', refundAmount: 50_000 }),
            huy(hHuyTay, 'Ghi chú cũ\n[Huỷ 14:30 02/12/2026 — Thu Ngân A: Khách đổi ý — ĐÃ xuất HĐĐT, cần lập HĐ thay thế/huỷ]'),
            huy(hDao, 'Đơn sàn | [Đảo do sàn hoàn tiền] 2026-11-20: Shopee hoàn tiền toàn bộ [Đã cộng kho hàng hoàn]'),
            huy(hSua, '[Cập nhật] → HD000888'),
            huy(hSan, null),
            huy(hMii, 'Đơn — Huỷ tự động: tệp S-Retail báo đơn «Đã hủy»'),
            huy(hKhac, null),
        ]
        const kq: any = await hoaDonCanDieuChinh(giaDb(rows))
        const d = (id: string) => kq.items.find((r: any) => r.id === id)
        ok('C1. phiếu huỷ có phiếu trả cũ ⇒ MỘT dòng cho cả hoá đơn (dòng phiếu huỷ)', kq.items.filter((r: any) => r.id === 'h1').length === 1 && d('h1')?.loai === 'huy_phieu',
            kq.items.filter((r: any) => r.id === 'h1'))
        ok('C2. huỷ tay: người huỷ + lý do + giờ VN 14:30 02/12 = 07:30Z',
            d('h1')?.cachHuy === 'huy_tay' && d('h1')?.huyBoi === 'Thu Ngân A' && d('h1')?.huyLyDo === 'Khách đổi ý'
            && new Date(d('h1')?.returnDate).toISOString() === '2026-12-02T07:30:00.000Z', d('h1'))
        ok('C3. phiếu huỷ ⇒ điều chỉnh giảm TOÀN BỘ theo dòng HĐ gốc, giá trị = tổng HĐ',
            d('h1')?.suggestion === 'adjust' && d('h1')?.traToanBo === true && d('h1')?.dieuChinhToanBo === true
            && d('h1')?.refundAmount === 250_000 && d('h1')?.returnCode === null && /ĐIỀU CHỈNH GIẢM toàn bộ/.test(d('h1')?.suggestionLabel || ''), d('h1'))
        ok('C4. sàn hoàn tiền: nhận ra dấu đảo, ngày 20/11 (giờ VN)',
            d('h2')?.cachHuy === 'san_hoan_tien' && new Date(d('h2')?.returnDate).toISOString() === '2026-11-19T17:00:00.000Z' && /Sàn đã hoàn tiền/.test(d('h2')?.huyNhan || ''), d('h2'))
        ok('C5. sửa phiếu: loai sua_phieu + số phiếu mới trong gợi ý',
            d('h3')?.loai === 'sua_phieu' && d('h3')?.suaThanh === 'HD000888' && /phiếu HD000888/.test(d('h3')?.suggestionLabel || ''), d('h3'))
        ok('C6. đơn sàn không dấu ⇒ "Đơn sàn huỷ / hoàn"; S-Retail ⇒ riêng; phiếu khác ⇒ "Phiếu bán đã huỷ"',
            d('h4')?.cachHuy === 'san_huy' && /Đơn sàn huỷ/.test(d('h4')?.huyNhan || '')
            && d('h5')?.cachHuy === 'san_huy' && /S-Retail/.test(d('h5')?.huyNhan || '')
            && d('h6')?.cachHuy === 'khac' && d('h6')?.huyNhan === 'Phiếu bán đã huỷ', [d('h4')?.huyNhan, d('h5')?.huyNhan, d('h6')?.huyNhan])
        ok('C7. tổng: 6 hoá đơn, 6 phiếu huỷ, tiền phiếu huỷ 750.000đ, giá trị trả hàng 0',
            kq.total === 6 && kq.voidedReceipts === 6 && kq.voidedAmount === 750_000 && kq.totalRefund === 0 && kq.fullReturns === 0,
            { total: kq.total, voidedReceipts: kq.voidedReceipts, voidedAmount: kq.voidedAmount, totalRefund: kq.totalRefund })
        const thuTu = kq.items.map((r: any) => r.id).join(',')
        ok('C8. mới nhất lên đầu; không có ngày huỷ thì xếp theo ngày phát hành HĐ', thuTu === 'h1,h2,h3,h4,h5,h6', thuTu)
        const doDang: any = await hoaDonCanDieuChinh(giaDb([huy(hd('h7', '0000207', { totalAmount: 250_000, txTotal: 250_000, daDieuChinh: 100_000 }), null)]))
        ok('C9. trả một phần (đã điều chỉnh) rồi huỷ phiếu ⇒ còn phải giảm phần còn lại 150.000đ', doDang.voidedAmount === 150_000 && doDang.items[0]?.refundAmount === 150_000
            && doDang.items[0]?.totalAmount === 250_000 && /GIẢM nốt 150\.000đ \(trước đó đã giảm 100\.000đ\)/.test(doDang.items[0]?.suggestionLabel || ''), doDang)
    }

    console.log('— Cần điều chỉnh: trần + đọc hỏng —')
    {
        const nhieu = Array.from({ length: 350 }, (_, i) => tra(hd(`n${i}`, String(i)), { returnId: `rn${i}`, returnCode: `RT-N${i}`, refundAmount: 10_000,
            returnDate: new Date(Date.UTC(2026, 10, 1, 0, i)) }))
        const kq: any = await hoaDonCanDieuChinh(giaDb(nhieu))
        ok('D1. cắt 300 dòng, giữ 300 dòng MỚI nhất', kq.total === 300 && kq.items[0]?.returnCode === 'RT-N349' && kq.items[299]?.returnCode === 'RT-N50',
            { total: kq.total, dau: kq.items[0]?.returnCode, cuoi: kq.items[299]?.returnCode })
        let loi: any = null
        try { await hoaDonCanDieuChinh(giaDb(new Error('Can\'t reach database server'))) } catch (e) { loi = e }
        ok('D2. đọc hỏng ⇒ NÉM lỗi (trang báo lỗi, không hiện "không có hoá đơn nào")', !!loi, String(loi))
    }

    console.log('— Điều chỉnh giảm TOÀN BỘ: dựng dòng từ HĐ gốc —')
    {
        const goc = {
            totalAmount: 330_000,
            items: [
                { itemNumber: 2, itemName: 'Bánh quy', unitName: 'Hộp', quantity: 2, unitPrice: 50_000, amount: 100_000, vatRate: 10, vatAmount: 10_000 },
                { itemNumber: 1, itemName: 'Nước suối', unitName: 'Chai', quantity: 10, unitPrice: 20_000, amount: 200_000, vatRate: 10, vatAmount: 20_000 },
            ],
        }
        const kq: any = dungDongDieuChinhToanBo(goc)
        ok('E1. chép đủ dòng, theo thứ tự dòng của HĐ gốc', kq.items?.length === 2 && kq.items[0].itemName === 'Nước suối' && kq.items[1].itemName === 'Bánh quy', kq.items)
        ok('E2. giữ ĐVT / số lượng / đơn giá / thuế suất của HĐ gốc',
            kq.items[0].unitName === 'Chai' && kq.items[0].quantity === 10 && kq.items[0].unitPrice === 20_000 && kq.items[0].vatRate === 10 && kq.items[0].vatAmount === 20_000)
        ok('E3. cộng lại đúng tổng HĐ gốc ⇒ lệch 0', kq.tongCong === 330_000 && kq.tienHoanThucTe === 330_000 && kq.lech === 0 && kq.toanBo === true,
            { tongCong: kq.tongCong, lech: kq.lech })
        const rong: any = dungDongDieuChinhToanBo({ totalAmount: 0, items: [] })
        ok('E4. HĐ gốc không có dòng ⇒ báo lỗi, không dựng dòng rỗng', typeof rong.loi === 'string' && !rong.items, rong)
        const to = (quantity: number, amount: number, vatAmount: number, d: any) => ({ invoiceNumber: '1001', totalAmount: -(amount + vatAmount), items: [{ ...d, quantity, amount, vatAmount }] })
        const [banh, nuoc] = goc.items, not: any = dungDongDieuChinhToanBo(goc, [to(4, 80_000, 8_000, nuoc), to(2, 100_000, 10_000, banh)])
        ok('E5. đã điều chỉnh 4 Chai + hết Bánh quy ⇒ chỉ giảm nốt 6 Chai, 132.000đ', not.items?.length === 1 && not.items[0].itemName === 'Nước suối' && not.items[0].quantity === 6
            && not.items[0].amount === 120_000 && not.items[0].vatAmount === 12_000 && not.tienHoanThucTe === 132_000 && not.lech === 0, not)
        const het: any = dungDongDieuChinhToanBo(goc, [to(10, 200_000, 20_000, nuoc), to(2, 100_000, 10_000, banh)])
        ok('E6. đã giảm hết từng dòng ⇒ báo lỗi kèm số tờ', /đã điều chỉnh giảm hết \(số 1001, 1001\)/.test(het.loi || '') && !het.items, het)
        const doi: any = dungDongDieuChinhToanBo({ totalAmount: 400_000, items: [dongHd(2, 100_000), dongHd(2, 100_000)] }, [to(3, 300_000, 0, dongHd(3, 100_000))])
        ok('E7. hai dòng giống hệt nhau, tờ trước giảm 3 trong 4 cái ⇒ còn đúng 1 Cái, không ra số âm', doi.items?.map((i: any) => `${i.quantity}:${i.amount}`).join() === '1:100000' && doi.lech === 0, doi.items)
    }

    console.log('— Điều chỉnh theo PHIẾU TRẢ: đúng dòng, đúng đơn vị, đúng giá của HĐ gốc —')
    for (const [dv, cai, thung, het, le2Thung, le3Cai] of [
        [null, '1 Cái × 990000', '6 Cái × 900000', '6 Cái × 900000 + 2 Cái × 990000', '6 Cái × 900000', '1 Cái × 990000'],
        ['Thùng', '0.166667 Thùng × 5940000', '1 Thùng × 5400000', '1 Thùng × 5400000 + 0.333333 Thùng × 5940000', '1 Thùng × 5400000', '0.166667 Thùng × 5940000'],
        ['Vỉ', '0.1 Vỉ × 9900000', '0.6 Vỉ × 9000000', '0.6 Vỉ × 9000000 + 0.2 Vỉ × 9900000', '0.6 Vỉ × 9000000', '0.1 Vỉ × 9900000'],
    ] as const) {
        const quat = hang('quat', 'Quạt điện', dv), HAI: Ban[] = [[quat, 1, 6, 5_400_000], [quat, 2, 2, 1_980_000]]
        const dung = async (ten: string, ban: Ban[], tra: [number, number][], can: string) => {
            const kq = await dieuChinh(ban, { quay: tra })
            ok(`${ten} (HĐ ghi theo ${dv || 'đơn vị gốc'}) ⇒ ${can}, lệch 0`, kq.dong === can && kq.lech === 0, [kq.dong, kq.lech])
        }
        await dung('F1. bán 1 Thùng + 2 Cái, trả 1 Cái', HAI, [[1, 1]], cai)
        await dung('F2. … trả 1 Thùng', HAI, [[0, 1]], thung)
        await dung('F3. … trả hết', HAI, [[0, 1], [1, 2]], het)
        await dung('F4. HĐ một dòng: bán 2 Thùng, trả 1', [[quat, 2, 12, 10_800_000]], [[0, 1]], le2Thung)
        await dung('F5. HĐ một dòng: bán 3 Cái, trả 1', [[quat, 3, 3, 2_970_000]], [[0, 1]], le3Cai)
    }
    {
        const noi = hang('noi', 'Nồi cơm'), am = hang('am', 'Ấm đun')
        const kq = await dieuChinh([[noi, 3, 3, 1_500_000], [am, 2, 2, 400_000]], { quay: [[0, 1], [1, 2]], thue: 152_000 })
        ok('F6. ca thường như cũ: hai mặt hàng, VAT 8%', kq.dong === '1 Cái × 500000 + 2 Cái × 200000' && kq.tongThue === 72_000 && kq.lech === 0
            && kq.items.every((i: any) => i._khopHoaDonGoc && i.vatRate === 8), [kq.dong, kq.tongThue, kq.lech])
        const giam = await dieuChinh([[noi, 3, 3, 1_500_000]], { quay: [[0, 1]], giam: 150_000 })
        ok('F7. phiếu giảm giá 10%: vẫn ghi giá của HĐ gốc, phần giảm hiện ở mức lệch', giam.dong === '1 Cái × 500000' && giam.lech === 50_000, [giam.dong, giam.lech])
        const khong = await dieuChinh([[noi, 1, 1, 500_000]], { mon: [], hoan: 20_000 })
        ok('F8. phiếu trả không có dòng hàng ⇒ một dòng tổng như cũ, không bị chặn phát hành', khong.dong === '1 Lần × 20000', khong.items)
        const quat = hang('quat', 'Quạt điện'), HAI: Ban[] = [[quat, 1, 6, 5_400_000], [quat, 2, 2, 1_980_000]]
        const gop = await dieuChinh(HAI, { quay: [[0, 1]], hoaDon: [dongHd(8, 922_500)] })
        ok('F9. HĐ sửa tay gộp hai dòng làm một (8 Cái), trả 1 Thùng ⇒ 6 Cái theo giá của dòng đó', gop.dong === '6 Cái × 922500', gop.items)
        const motDong = await dieuChinh([[quat, 3, 3, 2_970_000]], { quay: [[0, 1]], hoaDon: [dongHd(3, 950_000, 'Tên cũ')] })
        ok('F10. HĐ chỉ có một dòng, đã đổi cả tên lẫn giá ⇒ vẫn là dòng đó, như cũ', motDong.dong === '1 Cái × 950000', motDong.items)
        const suaGia = await dieuChinh(HAI, { quay: [[1, 1]], hoaDon: [dongHd(6, 950_000), dongHd(2, 1_000_000)] })
        ok('F11. HĐ ghi giá khác phiếu bán (đơn MII) ⇒ ghép hai dòng cùng tên theo số lượng', suaGia.dong === '1 Cái × 1000000', suaGia.items)
        const THUNG_6CAI: Ban[] = [[quat, 1, 6, 5_400_000], [quat, 6, 6, 5_940_000]]
        for (const [i, can] of [[0, '6 Cái × 900000'], [1, '1 Cái × 990000']] as const) {
            const kq = await dieuChinh(THUNG_6CAI, { quay: [[i, 1]] })
            ok(`F12. 1 Thùng + 6 Cái (HĐ hai dòng cùng 6 Cái), trả 1 đơn vị của dòng ${i + 1} ⇒ ${can}`, kq.dong === can && kq.lech === 0, kq.items)
        }
        const giaGop = await dieuChinh(HAI, { mon: [{ productId: 'quat', productName: 'Quạt điện', quantity: 2, unitPrice: 3_195_000 }] })
        ok('F13. phiếu trả cũ ghi giá gộp 2 × 3.195.000 = 1 Thùng + 1 Cái', giaGop.dong === '6 Cái × 900000 + 1 Cái × 990000' && giaGop.lech === 0, giaGop.items)
        const CUNG_GIA: Ban[] = [[quat, 1, 6, 990_000], [quat, 1, 1, 990_000]]
        const caHai = await dieuChinh(CUNG_GIA, { quay: [[0, 1], [1, 1]] })
        ok('F14. Thùng khuyến mãi bằng giá 1 Cái, trả cả hai ⇒ đủ hai dòng', caHai.dong === '6 Cái × 165000 + 1 Cái × 990000' && caHai.lech === 0, caHai.items)
        const motTrongHai = await dieuChinh(CUNG_GIA, { quay: [[0, 1]] })
        ok('F15. … trả một trong hai ⇒ BÁO, không chọn hộ', motTrongHai.items.length === 1 && /không rõ khách trả dòng nào/.test(motTrongHai.items[0]._lyDo || ''), motTrongHai.items)
        const cu = await dieuChinh([[hang('quat', 'Quạt điện', 'Vỉ'), 2, 12, 10_800_000]],
            { mon: [{ productId: 'quat', productName: 'Quạt', quantity: 1, unitPrice: 5_000_000 }], hoaDon: [{ ...dongHd(2, 5_400_000), unitName: 'Vỉ' }] })
        ok('F16. HĐ cũ không lưu dòng (dựng lại từ phiếu nên ghi số đã bán), sàn trừ voucher ⇒ theo đúng dòng đó', cu.dong === '1 Vỉ × 5400000', cu.items)
        const goTay = await dieuChinh([[quat, 1, 6, 5_400_000]], { mon: [{ productId: 'quat', productName: 'Quạt điện', quantity: 3, unitPrice: 900_000 }] })
        ok('F17. phiếu trả gõ tay theo đơn vị của HĐ: bán 1 Thùng, trả 3 × 900.000 ⇒ 3 Cái', goTay.dong === '3 Cái × 900000' && goTay.lech === 0, goTay.items)
        const doiTen = await dieuChinh(HAI, { quay: [[1, 1]], hoaDon: [dongHd(6, 900_000, 'Tên cũ'), dongHd(2, 990_000, 'Tên cũ')] })
        ok('F18. hàng đổi tên sau khi xuất HĐ ⇒ khớp theo thành tiền + số lượng', doiTen.dong === '1 Cái × 990000' && doiTen.lech === 0 && doiTen.items[0].itemName === 'Tên cũ', doiTen.items)
    }

    console.log('— Điều chỉnh theo phiếu trả ĐƠN SÀN: tên, mã khác trong kho —')
    {
        const may = hang('may', 'Máy xay sinh tố'), noi = hang('noi', 'Nồi cơm'), TEN = '[Freeship] Máy Xay Đa Năng (BH 12 Tháng)'
        const ban: Ban[] = [[noi, 1, 1, 650_000], [may, 2, 2, 800_000]]
        const dung = async (ten: string, b: Ban[], o: TuyChon, can: string) => {
            const kq = await dieuChinh(b, o)
            ok(ten, kq.dong === can && kq.lech === 0, [kq.dong, kq.lech, kq.items])
        }
        await dung('G1. có mã hàng, tên sàn khác tên kho', ban, { mon: [{ productId: 'may', productName: TEN, quantity: 1, unitPrice: 400_000 }] }, '1 Cái × 400000')
        await dung('G2. không mã hàng, SKU sàn đã nối với mã kho', ban, { mon: [{ productName: TEN, sku: 'san-1', quantity: 1, unitPrice: 400_000 }], anhXa: [{ productId: 'may', bundleId: null }] }, '1 Cái × 400000')
        await dung('G3. mã đã gộp: sàn bán 1 vỉ, kho và HĐ ghi 10 Cái', [[noi, 1, 1, 650_000], [hang('pin', 'Pin'), 3, 30, 270_000]],
            { mon: [{ productId: 'pin-vi', productName: TEN, quantity: 1, unitPrice: 90_000 }], hang: [hang('pin-vi', 'Pin vỉ', null, { mergedIntoId: 'pin' })] }, '10 Cái × 9000')
        const combo = [{ id: 'bo', items: JSON.stringify([{ productId: 'noi', quantity: 1, originalPrice: 300_000 }, { productId: 'may', quantity: 2, originalPrice: 100_000 }]) }]
        const maCombo = hang('cb', 'Combo nồi + 2 máy', null, { bundleId: 'bo' })
        await dung('G4. combo: phiếu bán đã bung, trả 1 trong 2 bộ', [[noi, 2, 2, 540_000], [may, 4, 4, 360_000]],
            { mon: [{ productId: 'cb', productName: TEN, quantity: 1, unitPrice: 450_000 }], hang: [maCombo], combo }, '1 Cái × 270000 + 2 Cái × 90000')
        await dung('G5. combo: phiếu cũ còn dòng combo, HĐ ghi từng thành phần', [[maCombo, 2, 2, 900_000]],
            { mon: [{ productId: 'cb', productName: TEN, quantity: 1, unitPrice: 450_000 }], hang: [noi, may], combo }, '1 Cái × 270000 + 2 Cái × 90000')
        await dung('G6. phiếu trả chỉ ghi số tiền, hoàn đúng bằng cả HĐ ⇒ giảm hết các dòng', ban,
            { mon: [{ productName: 'SP từ Shopee', quantity: 1, unitPrice: 1_450_000 }] }, '1 Cái × 650000 + 2 Cái × 400000')
        await dung('G7. chỉ có tên gần giống, đơn giá khớp', ban, { mon: [{ productName: 'Máy xay sinh tố [chính hãng] - trắng', sku: 'la', quantity: 1, unitPrice: 400_000 }] }, '1 Cái × 400000')
        await dung('G8. gộp mã SAU khi xuất HĐ: phiếu bán đã đổi thành 20 Cái, HĐ vẫn ghi 2 × 100.000, sàn trả 1 × 100.000', [[hang('keo', 'Kẹo'), 20, 20, 200_000]],
            { mon: [{ productId: 'keo', productName: TEN, quantity: 1, unitPrice: 100_000 }], hoaDon: [dongHd(2, 100_000, 'Kẹo')] }, '1 Cái × 100000')
        const het = await dieuChinh([[may, 1, 1, 500_000], [may, 2, 2, 800_000]], { mon: [460_000, 370_000, 370_000].map(unitPrice => ({ productId: 'may', productName: TEN, quantity: 1, unitPrice })) })
        ok('G9. hai dòng cùng mã, sàn trừ voucher, trả hết ⇒ đủ cả hai dòng', het.dong === '1 Cái × 500000 + 1 Cái × 400000 + 1 Cái × 400000', het.items)
        const dao = await dieuChinh([[may, 1, 6, 2_400_000], [may, 2, 2, 840_000]], { mon: [[2, 390_000], [1, 2_200_000]].map(([quantity, unitPrice]) => ({ productId: 'may', productName: TEN, quantity, unitPrice })) })
        ok('G10. … 1 Thùng + 2 Cái, món trên phiếu trả đảo thứ tự ⇒ vẫn đủ 8 Cái, đúng tiền', !dao.dong.includes('⚠') && dao.tongTruocThue === 3_240_000 && dao.items.reduce((s: number, i: any) => s + i.quantity, 0) === 8, dao.items)
        const gop = await dieuChinh([[may, 1, 1, 500_000], [may, 2, 2, 800_000]], { mon: [{ productId: 'may', productName: TEN, quantity: 3, unitPrice: 400_000 }] })
        ok('G11. … ghi gộp 3 × 400.000 (bán đúng 3 cái) ⇒ cũng là trả hết', gop.dong === '2 Cái × 400000 + 1 Cái × 500000', gop.items)
        const re = await dieuChinh(ban, { mon: [{ productId: 'may', productName: TEN, quantity: 1, unitPrice: 370_000 }] })
        ok('G12. sàn hoàn ít hơn giá bán ⇒ vẫn đúng dòng, đơn giá theo HĐ, lệch 30.000 hiện ra', re.dong === '1 Cái × 400000' && re.lech === 30_000, [re.dong, re.lech])
        const tungCai = await dieuChinh([[may, 3, 3, 1_200_000]], { mon: [1, 2].map(() => ({ productId: 'may', productName: TEN, quantity: 1, unitPrice: 370_000 })) })
        ok('G13. TikTok ghi mỗi cái một dòng ⇒ như cũ: mỗi dòng 1 Cái theo giá HĐ', tungCai.dong === '1 Cái × 400000 + 1 Cái × 400000', tungCai.items)
    }

    console.log('— Không chắc là dòng nào thì BÁO, không đoán —')
    {
        const quat = hang('quat', 'Quạt điện'), HAI: Ban[] = [[quat, 1, 6, 5_400_000], [quat, 2, 2, 1_980_000]]
        const mon = (quantity: number, unitPrice: number, them: any = {}) => [{ productId: 'quat', productName: 'Quạt', quantity, unitPrice, ...them }]
        const bao = async (ten: string, ban: Ban[], o: TuyChon, lyDo: RegExp) => {
            const kq = await dieuChinh(ban, o)
            ok(ten, kq.items.length === 1 && lyDo.test(kq.items[0]._lyDo || '') && kq.items[0]._khopHoaDonGoc === false, kq.items)
            return kq.items[0]
        }
        const h1 = await bao('H1. đơn giá không khớp dòng nào ⇒ nêu cả hai dòng', HAI, { mon: mon(1, 1_000_000) }, /2 dòng của món này \(6 Cái × 900\.000đ; 2 Cái × 990\.000đ\)/)
        ok('H2. … và giữ số trên phiếu trả, không lấy giá của dòng đầu', h1.quantity === 1 && h1.unitPrice === 1_000_000 && h1.itemName === 'Quạt điện', h1)
        await bao('H3. trả nhiều hơn đã bán', HAI, { mon: mon(4, 990_000) }, /ghi 4, phiếu bán chỉ có 3/)
        await bao('H4. 3 × 990.000 mà chỉ bán 2 Cái ⇒ không giảm cả Thùng', HAI, { mon: mon(3, 990_000) }, /không rõ khách trả dòng nào/)
        await bao('H5. HĐ sửa tay, hai dòng cùng tên đều khác phiếu bán', HAI, { mon: mon(1, 990_000), hoaDon: [dongHd(3, 700_000), dongHd(4, 800_000)] }, /2 dòng cùng tên .* không rõ dòng nào/)
        await bao('H6. HĐ sửa tay, hai dòng cùng số lượng nên không biết dòng nào', [[quat, 1, 6, 5_400_000], [quat, 6, 6, 5_940_000]], { quay: [[1, 1]], hoaDon: [dongHd(6, 800_000), dongHd(6, 850_000)] }, /2 dòng cùng tên .* không rõ dòng nào/)
        await bao('H7. phiếu bán đổi từ đôi sang cái sau khi xuất HĐ, sàn trừ voucher ⇒ không lấy nửa đôi', [[quat, 4, 4, 400_000]], { mon: mon(1, 190_000), hoaDon: [dongHd(2, 200_000)] }, /ghi 2 Cái × 200\.000đ, khác số lượng trên phiếu bán/)
        await bao('H8. HĐ sửa tay, dòng của món này đã bỏ', HAI, { mon: mon(1, 990_000), hoaDon: [dongHd(6, 900_000)] }, /Không tìm thấy món này trên hoá đơn gốc/)
        await bao('H9. món không có trên phiếu bán', [...HAI, [hang('noi', 'Nồi cơm'), 1, 1, 500_000]], { mon: mon(1, 120_000, { productId: null, productName: 'Hàng khác' }) }, /Không tìm thấy món này trên phiếu bán/)
        await bao('H10. phiếu trả ghi 1 vỉ 90.000, phiếu bán và HĐ đã đổi sang Cái giá 9.000', [[quat, 30, 30, 270_000]], { mon: mon(1, 90_000) }, /90\.000đ\) khác xa giá đã bán \(9\.000đ\)/)
        const doi = hang('quat', 'Quạt điện', null, { unitConversions: [{ fromUnit: 'Cái', toUnit: 'Đôi', conversionRate: 2 }] })
        await bao('H11. bán và HĐ ghi Cái 90.000, sàn trả 1 Đôi còn 165.000 ⇒ không nhận là 1 Cái', [[doi, 10, 10, 900_000]], { mon: mon(1, 165_000) }, /165\.000đ\) khác xa giá đã bán \(90\.000đ\), có thể ghi theo đơn vị khác$/)
        await bao('H12. bán theo Đôi 180.000, trả 1 cái còn 80.000 ⇒ không giảm cả Đôi', [[doi, 5, 10, 900_000]], { mon: mon(1, 80_000) }, /80\.000đ\) khác xa giá đã bán \(180\.000đ\)/)
        const voucher = await dieuChinh([[doi, 10, 10, 900_000]], { mon: mon(1, 72_000) })
        ok('H13. … voucher 20% thì không báo oan', voucher.dong === '1 Cái × 90000', voucher.items)
        await bao('H14. 1 Thùng + 2 Cái, phiếu trả ghi 3 × 880.000 ⇒ không coi là trả hết', HAI, { mon: mon(3, 880_000) }, /không rõ khách trả dòng nào/)
        await bao('H15. sản phẩm không khai đơn vị nào, hoàn 20.000 trên giá 100.000', [[hang('quat', 'Quạt điện', null, { unitConversions: [] }), 2, 2, 200_000]], { mon: mon(1, 20_000) }, /có thể ghi theo đơn vị khác hoặc chỉ hoàn một phần$/)
        const bay = await bao('H16. bán 1 Thùng, trả 7 × 900.000', [[quat, 1, 6, 5_400_000]], { mon: mon(7, 900_000) }, /ghi 7, phiếu bán chỉ có 1$/)
        const haiThung = await bao('H17. bán 1 Thùng, trả 2 × 5.400.000', [[quat, 1, 6, 5_400_000]], { mon: mon(2, 5_400_000) }, /ghi 2, phiếu bán chỉ có 1$/)
        const vi = await bao('H18. bán theo Vỉ 1.000.000, sàn hoàn 760.000, gần giá 1 Thùng hơn', [[quat, 2, 20, 2_000_000]], { mon: mon(1, 760_000) }, /760\.000đ\) khác xa giá đã bán \(1\.000\.000đ\)/)
        ok('H19. … dòng gợi ý lấy số lượng ra tiền gần phiếu trả hơn: 7 Cái, 12 Cái, 10 Cái', [bay, haiThung, vi].map(x => `${x.quantity} × ${x.unitPrice}`).join() === '7 × 900000,12 × 900000,10 × 100000', [bay, haiThung, vi])
        await bao('H20. mã hàng khác hẳn, phiếu bán chỉ có một món', [[quat, 1, 1, 990_000]], { mon: mon(1, 500_000, { productId: 'noi' }), hang: [hang('noi', 'Nồi cơm')] }, /không có trên phiếu bán, đơn giá 500\.000đ cũng không khớp/)
        await bao('H21. HĐ sửa tay chỉ còn 2 Cái mà trả 3', [[quat, 3, 3, 2_970_000]], { quay: [[0, 3]], hoaDon: [dongHd(2, 990_000)] }, /Hoá đơn gốc chỉ ghi 2 Cái/)
        const le = await dieuChinh([[quat, 3, 3, 2_970_000]], { quay: [[0, 1]], hongDoc: true }).catch(e => e)
        ok('H22. đọc phiếu bán hỏng ⇒ NÉM lỗi, không báo «không khớp»', le instanceof Error && /mất kết nối/.test(le.message), String(le))

        // Gửi mỗi mã phiếu trả (chưa ai xem từng dòng): còn món chưa rõ thì dừng TRƯỚC nhà cung cấp
        const db = await khoTra(HAI, { mon: mon(1, 1_000_000) }), res = await goiDuong(db, 'post', '/:id/adjust', { params: { id: 'hd1' }, body: { returnCode: 'RT-1' } })
        ok('H23. POST /:id/adjust chỉ gửi mã phiếu trả ⇒ 400 kèm lý do, không gọi mạng, không ghi gì',
            res.ma === 400 && /chưa rõ thuộc dòng nào.*Quạt điện: Hoá đơn gốc có 2 dòng/.test(res.than?.error || '') && !goiMang.length && !db.ghi.length, [res.ma, res.than, goiMang, db.ghi])
    }

    console.log('— Cộng lại TỒN KHO THUẾ theo dòng điều chỉnh —')
    {
        const db = await khoTra([[hang('quat', 'Quạt điện'), 1, 6, 5_400_000]], { mon: [] })
        await issueInvoiceForTransaction(db, 't1', {}, undefined, { xemThu: true })
        const sql = db.sqls.find((s: string) => s.includes(`adj."invoiceType" = 'ADJUSTMENT'`)) || ''
        ok('I1. quy về đơn vị gốc theo số ghi trên dòng HĐ gốc (không theo số đã bán)', sql.includes('ban.sl_goc / hd.sl AS he_so') && sql.includes('g."eInvoiceId" = goc.id'), sql.slice(0, 300))
        ok('I2. nhiều dòng cùng tên ⇒ lấy dòng có đơn giá đúng bằng dòng điều chỉnh, vẫn hoà thì hệ số nhỏ',
            /ORDER BY \(ABS\(x\.gia - ABS\(ai\."unitPrice"\)\) > 1\), x\.thu_tu, .*, x\.he_so\s+LIMIT 1/.test(sql))
        ok('I3. chỉ cộng HĐ điều chỉnh đã phát hành', sql.includes(`adj.status IN ('issued','SENT')`))

        // Bốn nơi tính tồn kho thuế: chốt chặn lúc xuất, trang mổ xẻ, bảng tồn, bảng cần nhập thêm
        const noi: Record<string, string> = { 'chốt chặn': db.sqls.join('\n') }
        for (const [duong, query] of [['/tax-stock-debug', { sku: 'quat' }], ['/tax-stock', {}], ['/tax-stock-gap', {}]] as const) {
            const cau: string[] = [], rong = new Proxy({}, { get: () => async () => [] })
            await goiDuong(new Proxy({}, { get: (_, k) => k === '$queryRawUnsafe' ? async (s: string) => { cau.push(s); return [] } : k === '$executeRawUnsafe' ? async () => 0 : rong }), 'get', duong, { query })
            noi[duong] = cau.join('\n')
        }
        const gon = (s: string) => s.replace(/\s+/g, ' '), khac = (dk: (s: string) => boolean) => Object.entries(noi).filter(([, s]) => !dk(gon(s))).map(([ten]) => ten)
        const BAN = `FROM "TransactionItem" ti WHERE (EXISTS ( SELECT 1 FROM "EInvoice" e WHERE e."transactionId" = ti."transactionId" AND e.status IN ('issued','SENT') AND e."invoiceType" <> 'ADJUSTMENT')`
        const LOC_PHIEU = `t.status IN ('completed','partial','returned') AND EXISTS`
        ok('I4. «đã bán» theo hoá đơn còn hiệu lực, KHÔNG theo trạng thái phiếu bán (phiếu huỷ mà hoá đơn chưa điều chỉnh vẫn là đã bán), cả 4 nơi',
            khac(s => s.includes(BAN) && !s.includes(LOC_PHIEU)).length === 0, khac(s => s.includes(BAN) && !s.includes(LOC_PHIEU)))
        const GIU_CHO = `OR EXISTS (SELECT 1 FROM "EInvoice" e WHERE e."transactionId" = ti."transactionId" AND e.status = 'ERROR' AND e."invoiceNumber" IS NOT NULL AND e."invoiceType" = 'SALE')`
        ok('I8. tờ VNPT đã cấp số mà chưa phát hành xong: chốt chặn lúc xuất (và trang mổ xẻ con số của nó) giữ chỗ cho hàng của tờ đó, hai bảng tồn thì chưa tính là đã xuất',
            khac(s => s.includes(GIU_CHO)).join() === '/tax-stock,/tax-stock-gap', khac(s => s.includes(GIU_CHO)))
        ok('I5. cộng lại không quá số đã bán của chính phiếu đó, cả 4 nơi', khac(s => s.includes('SUM(LEAST(r.tra, r.ban))')).length === 0, khac(s => s.includes('SUM(LEAST(r.tra, r.ban))')))
        const LAP = `cu."invoiceNumber" = adj."invoiceNumber" AND cu."invoiceType" = 'ADJUSTMENT' AND cu.status IN ('issued','SENT') AND (cu."createdAt", cu.id) < (adj."createdAt", adj.id)`
        ok('I6. hai bản ghi điều chỉnh cùng số chỉ cộng một lần, cả 4 nơi', khac(s => s.includes(LAP)).length === 0, khac(s => s.includes(LAP)))
        ok('I7. hoá đơn gốc đã bị thay thế ⇒ không cộng tờ điều chỉnh cũ, cả 4 nơi', khac(s => s.includes(`goc.status IN ('issued','SENT')`)).length === 0, khac(s => s.includes(`goc.status IN ('issued','SENT')`)))
    }

    console.log('— Khách trả LẦN HAI: mỗi phiếu trả một tờ điều chỉnh —')
    {
        const quat = hang('quat', 'Quạt điện'), BAN: Ban[] = [[quat, 5, 5, 500_000]]
        const lap = (db: any, body: any, id = 'hd1') => goiDuong(db, 'post', '/:id/adjust', { params: { id }, body })
        /** Màn «Cần điều chỉnh» gửi các dòng đã xem, mã phiếu trả chỉ nằm trong lý do */
        const nhuWeb = (code: string, sl: number) => ({ reason: `Khách trả hàng — phiếu trả ${code}`, items: [{ itemName: 'Quạt điện', unitName: 'Cái', quantity: sl, unitPrice: 100_000, vatRate: 0 }] })
        const may = vnptGia(), db = await khoTra(BAN, { quay: [[0, 1]] })
        const lan1 = await lap(db, nhuWeb('RT-1', 1))
        db.lapTra('RT-10', { quay: [[0, 2]] })
        const lan2 = await lap(db, nhuWeb('RT-10', 2)), that = [...may.to.values()]
        ok('J1. hai phiếu trả ⇒ nhà cung cấp phát hành HAI tờ, đều giảm hoá đơn bán gốc', lan1.ma === 201 && lan2.ma === 201 && that.map(t => `${t.so}:${t.goc}`).join() === '1001:t1,1002:t1', [lan1.than?.error, lan2.than?.error, that])
        ok('J2. sổ ghi đúng số của từng tờ, tờ nào mang mã phiếu trả nấy', db.to.map((t: any) => `${t.invoiceNumber}:${t.adjustReturnCode}`).join() === '1001:RT-1,1002:RT-10', db.to)
        ok('J3. id của bản ghi chính là khoá đã gửi, tính từ mã phiếu trả (đổi cách tính ⇒ bấm lại sau khi đứt mạng sẽ ra tờ thứ hai)',
            db.to.map((t: any) => t.id).join() === 'hd1A2d630ad4,hd1A9c707c17' && may.gui.join() === 'hd1A2d630ad4,hd1A9c707c17', [db.to.map((t: any) => t.id), may.gui])
        const mo = await Promise.all(db.to.map((t: any) => goiDuong(db, 'get', '/:id/vnpt-file', { params: { id: t.id } }))), soTo = (m: any) => /<so>(\d+)</.exec(String(m.than))?.[1]
        const keo = await Promise.all(db.to.map((t: any) => goiDuong(db, 'post', '/:id/sync-vnpt', { params: { id: t.id } })))
        ok('J4. mở tệp, kéo số của tờ điều chỉnh nào ra đúng tờ đó, không ra hoá đơn gốc', mo.map(soTo).join() === '1001,1002' && keo.map((k: any) => k.than?.data?.vnpt?.soHoaDon).join() === '1001,1002',
            [mo.map(soTo), keo.map((k: any) => k.than)])

        const dung = async (ten: string, viec: Promise<{ ma: number; than: any }>, ma: number, loi: RegExp) => {
            const truoc = may.gui.length, kq = await viec
            ok(ten, kq.ma === ma && loi.test(kq.than?.error || '') && may.gui.length === truoc && db.to.length === 2, [kq.ma, kq.than?.error, may.gui.length - truoc])
        }
        await dung('J5. phiếu trả đã có tờ ⇒ 409 kèm số tờ, không gửi gì', lap(db, nhuWeb('RT-1', 1)), 409, /RT-1 đã có hoá đơn điều chỉnh số 1001/)
        await dung('J6. … xem trước cũng báo', goiDuong(db, 'get', '/:id/adjust-preview', { params: { id: 'hd1' }, query: { returnCode: 'RT-10' } }), 409, /số 1002/)
        // Khách không gửi hàng về thì vụ TikTok tự huỷ, mà tờ đã phát hành thì không rút lại được
        db.lapTra('RTN-TT-77', { quay: [[0, 1]] })
        const tiktok = db.phieuTra.at(-1)
        tiktok.status = 'approved'
        await dung('J21. TikTok mới duyệt, chưa hoàn tiền ⇒ 409 nói rõ phiếu nào, không gửi gì', lap(db, { returnCode: 'RTN-TT-77' }), 409, /TikTok chưa hoàn tiền cho khách ở phiếu trả RTN-TT-77/)
        await dung('J22. … mã phiếu chỉ nằm trong lý do (như màn «Cần điều chỉnh» gửi) cũng bị chặn', lap(db, nhuWeb('RTN-TT-77', 1)), 409, /TikTok chưa hoàn tiền/)
        await dung('J23. … xem trước cũng báo', goiDuong(db, 'get', '/:id/adjust-preview', { params: { id: 'hd1' }, query: { returnCode: 'RTN-TT-77' } }), 409, /TikTok chưa hoàn tiền/)
        const xemTruoc = async (ma: string, status: string) => { tiktok.code = ma; tiktok.status = status; return (await goiDuong(db, 'get', '/:id/adjust-preview', { params: { id: 'hd1' }, query: { returnCode: ma } })).ma }
        const lapDuoc = [await xemTruoc('RTN-TT-77', 'refunded'), await xemTruoc('RTN-SH-77', 'approved'), await xemTruoc('RTN-TT-M77', 'approved')]
        ok('J24. TikTok hoàn xong, Shopee đã duyệt, phiếu gõ tay đã duyệt ⇒ lập được', lapDuoc.join() === '200,200,200', lapDuoc)
        db.phieuTra.pop()
        await dung('J7. bấm trên tờ điều chỉnh ⇒ 400, chỉ về hoá đơn gốc', lap(db, nhuWeb('RT-3', 1), db.to[0]?.id), 400, /lập điều chỉnh trên hoá đơn bán gốc/)
        await dung('J8. giảm quá phần còn lại (đã giảm 300.000đ trên 500.000đ) ⇒ 400 nêu số tiền', lap(db, nhuWeb('RT-3', 3)), 400, /đã điều chỉnh giảm 300\.000đ \(số 1001, 1002\), chỉ còn 200\.000đ/)
        db.lapTra('RT-3', { quay: [[0, 3]] })
        await dung('J9. … gửi mỗi mã phiếu trả ⇒ 400, nói dòng đó còn mấy', lap(db, { returnCode: 'RT-3' }), 400, /ghi 5 Cái × 100\.000đ, sau các lần điều chỉnh trước chỉ còn 2/)
        await dung('J10. mã phiếu trả không có thật ⇒ 404', lap(db, { ...nhuWeb('RT-9', 1), returnCode: 'RT-9' }), 404, /Không tìm thấy phiếu trả RT-9/)
        const not = await lap(db, { toanBo: true, reason: 'Phiếu bán đã huỷ — phiếu HD1' })
        ok('J11. huỷ nốt phiếu ⇒ tờ thứ ba giảm đúng 2 Cái còn lại, không gán vào phiếu trả nào', not.ma === 201 && db.to[2]?.invoiceNumber === '1003' && db.to[2].items[0].quantity === 2 && db.to[2].totalAmount === -200_000 && db.to[2].adjustReturnCode === null, [not.than?.error, db.to[2]])
        const nua = await lap(db, { toanBo: true })
        ok('J12. … bấm nữa ⇒ 400 đã giảm hết', nua.ma === 400 && /đã điều chỉnh giảm hết/.test(nua.than?.error || '') && may.to.size === 3, [nua.ma, nua.than?.error])
    }
    {
        const quat = hang('quat', 'Quạt điện'), lap = (db: any) => goiDuong(db, 'post', '/:id/adjust', { params: { id: 'hd1' }, body: { returnCode: 'RT-1' } })
        const may = vnptGia(), db = await khoTra([[quat, 5, 5, 500_000]], { quay: [[0, 1]] })
        may.dut.tra = true
        const khongHoi = await lap(db)
        ok('J13. chưa hỏi được nhà cung cấp xem đã có tờ nào chưa ⇒ 502, không phát hành', khongHoi.ma === 502 && /Chưa hỏi được VNPT/.test(khongHoi.than?.error || '') && !may.gui.length && !db.to.length, [khongHoi.ma, khongHoi.than?.error, may.gui])
        may.dut.tra = false
        const gui = (db: any, body: any) => goiDuong(db, 'post', '/:id/adjust', { params: { id: 'hd1' }, body })
        /** VNPT phát hành xong thì đứt mạng, tra lại cũng hỏng: tờ có thật mà sổ không ghi được gì. */
        const matSo = async (may: ReturnType<typeof vnptGia>, db: any, body: any) => {
            const goc = globalThis.fetch, da = may.to.size
            may.dut.gui = true
            globalThis.fetch = (async (u: any, i: any) => { if (may.to.size > da) may.dut.tra = true; return goc(u, i) }) as any
            const kq = await gui(db, body)
            globalThis.fetch = goc; may.dut.tra = false; may.dut.gui = false
            return kq
        }
        const dut = await matSo(may, db, { returnCode: 'RT-1' })
        const lai = await lap(db)
        ok('J14. phát hành xong thì đứt mạng, tra lại cũng hỏng ⇒ 502; bấm lại ⇒ ghi đúng tờ đã có, không ra tờ thứ hai',
            dut.ma === 502 && lai.ma === 201 && may.to.size === 1 && db.to.map((t: any) => t.invoiceNumber).join() === '1001', [dut.than?.error, lai.than?.error, may.to.size, db.to])
        const cu = vnptGia(), dbCu = await khoTra([[quat, 5, 5, 500_000]], { quay: [[0, 1]] })
        cu.to.set('hd1A', { so: '77', goc: 't1' })
        const buLai = await lap(dbCu)
        ok('J15. tờ bản cũ đã phát hành (khoá <id>A) mà sổ chưa ghi ⇒ ghi bù số 77, không gửi tờ mới', buLai.ma === 201 && !cu.gui.length && dbCu.to[0]?.invoiceNumber === '77' && dbCu.to[0]?.id === 'hd1A', [buLai.than?.error, cu.gui, dbCu.to])
        const lap2 = vnptGia(), dbLap = await khoTra([[quat, 5, 5, 500_000]], { quay: [[0, 1]] })
        const banGhi = (id: string, code: string) => ({ id, transactionId: 't1', invoiceType: 'ADJUSTMENT', status: 'SENT', invoiceNumber: '900', adjustsInvoiceId: 'hd1', adjustReturnCode: code, totalAmount: -100_000, items: [dongHd(1, 100_000)] })
        dbLap.to.push(banGhi('b1', 'RT-0'), banGhi('b2', 'RT-1'))
        const that = await lap(dbLap)
        ok('J16. bản ghi thứ hai cùng số 900 (lỗi cũ để lại) không phải một tờ ⇒ vẫn lập được tờ thật cho phiếu trả đó', that.ma === 201 && lap2.to.size === 1 && dbLap.to[2]?.invoiceNumber === '1001', [that.than?.error, dbLap.to.length])
        const doi = vnptGia(), dbDoi = await khoTra([[quat, 5, 5, 500_000]], { quay: [[0, 1]] }), hai = await Promise.all([lap(dbDoi), lap(dbDoi)])
        ok('J17. bấm hai lần cùng lúc ⇒ một tờ, một bản ghi, hai lượt cùng số', doi.to.size === 1 && dbDoi.to.length === 1 && hai.every(h => h.ma === 201 && h.than.data.adjustment.invoiceNumber === '1001'), hai.map(h => [h.ma, h.than?.error]))
        const tuDo = vnptGia(), dbTuDo = await khoTra([[quat, 5, 5, 500_000]], { quay: [[0, 1]] })
        for (let i = 0; i < 2; i++) await goiDuong(dbTuDo, 'post', '/:id/adjust', { params: { id: 'hd1' }, body: { reason: 'Giảm theo thoả thuận', items: [dongHd(1, 100_000)] } })
        ok('J18. hai lần giảm không theo phiếu trả nào ⇒ cũng hai tờ', tuDo.to.size === 2 && dbTuDo.to.map((t: any) => t.invoiceNumber).join() === '1001,1002', dbTuDo.to.length)
        const giong = vnptGia(), dbGiong = await khoTra([[quat, 2, 2, 200_000], [quat, 2, 2, 200_000]], { quay: [[0, 2]] }), traTiep: number[] = [(await lap(dbGiong)).ma]
        for (const code of ['RT-2', 'RT-3']) {
            dbGiong.lapTra(code, { quay: [[code === 'RT-2' ? 1 : 0, code === 'RT-2' ? 2 : 1]] })
            traTiep.push((await goiDuong(dbGiong, 'post', '/:id/adjust', { params: { id: 'hd1' }, body: { returnCode: code } })).ma)
        }
        ok('J19. hoá đơn có hai dòng giống hệt nhau: trả từng dòng thì được cả hai, trả nữa thì hết', traTiep.join() === '201,201,400' && giong.to.size === 2, traTiep)

        const NAM: Ban[] = [[quat, 5, 5, 500_000]], soGhi = (db: any) => db.to.map((t: any) => `${t.invoiceNumber}:${t.status}:${t.adjustReturnCode}:${t.totalAmount}`).join()
        const suaLyDo = vnptGia(), dbSua = await khoTra(NAM, { quay: [[0, 1]] })
        await matSo(suaLyDo, dbSua, { reason: 'Khách trả hàng — phiếu trả RT-1', items: [dongHd(1, 100_000)] })
        const bamLai = await gui(dbSua, { reason: 'Khách trả', items: [dongHd(1, 100_000)] })
        ok('J20. tờ đã phát hành mà sổ chưa ghi, người lập xoá mất mã phiếu trả rồi bấm lại ⇒ ghi bù đúng tờ của phiếu trả đó, không ra tờ thứ hai',
            bamLai.ma === 201 && suaLyDo.to.size === 1 && soGhi(dbSua) === '1001:SENT:RT-1:-100000', [bamLai.ma, bamLai.than?.error, suaLyDo.gui, soGhi(dbSua)])
        const huyGiua = vnptGia(), dbHuy = await khoTra(NAM, { quay: [[0, 1]] })
        await matSo(huyGiua, dbHuy, { returnCode: 'RT-1' })
        const het = await gui(dbHuy, { toanBo: true, reason: 'Phiếu bán đã huỷ — phiếu HD1' }), sauHet = soGhi(dbHuy), not = await gui(dbHuy, { toanBo: true })
        ok('J21. … hoặc phiếu bán bị huỷ ở giữa ⇒ ghi bù tờ của phiếu trả rồi dừng (409); lập lại thì chỉ giảm nốt 400.000đ',
            het.ma === 409 && /RT-1 đã có hoá đơn điều chỉnh số 1001/.test(het.than?.error || '') && sauHet === '1001:SENT:RT-1:-100000'
            && not.ma === 201 && huyGiua.to.size === 2 && soGhi(dbHuy) === '1001:SENT:RT-1:-100000,1002:SENT:null:-400000', [het.ma, het.than?.error, sauHet, not.than?.error, soGhi(dbHuy)])
        const khongMa = vnptGia(), dbKhong = await khoTra(NAM, { quay: [[0, 1]] })
        await matSo(khongMa, dbKhong, { toanBo: true })
        const xen = await gui(dbKhong, { returnCode: 'RT-1' })
        ok('J22. tờ sổ chưa ghi không thuộc phiếu trả nào ⇒ 409 chỉ về cổng nhà cung cấp, không gửi, không ghi', xen.ma === 409 && /số 1001/.test(xen.than?.error || '') && khongMa.to.size === 1 && !dbKhong.to.length, [xen.ma, xen.than?.error, dbKhong.to])
        const biHuy = vnptGia(), dbBiHuy = await khoTra(NAM, { quay: [[0, 1]] })
        await lap(dbBiHuy); Object.assign(dbBiHuy.to[0], { status: 'CANCELLED', cancelReason: 'bấm nhầm', cancelledAt: new Date() })
        const lapLai = await lap(dbBiHuy)
        ok('J23. tờ bị bấm Huỷ trong sổ (nhà cung cấp vẫn còn) mà lập lại ⇒ bản ghi trở về còn hiệu lực, không ra tờ mới',
            lapLai.ma === 201 && biHuy.to.size === 1 && soGhi(dbBiHuy) === '1001:SENT:RT-1:-100000' && dbBiHuy.to[0].cancelledAt === null, [lapLai.than?.error, soGhi(dbBiHuy)])
    }

    console.log('— K. Tờ điều chỉnh VNPT chưa phát hành xong (02/01/2027) —')
    {
        const traHan = rutHanVnpt(), BAN: Ban[] = [[hang('quat', 'Quạt điện'), 5, 5, 500_000]], soGhi = (db: any) => db.to.map((t: any) => `${t.invoiceNumber}:${t.status}:${t.adjustReturnCode}:${t.totalAmount}`).join()
        const lap = (db: any, returnCode: string) => goiDuong(db, 'post', '/:id/adjust', { params: { id: 'hd1' }, body: { returnCode } })
        for (const [ten, kb] of [['báo «không cấp được số»', 'khong-ma'], ['báo THÀNH CÔNG rồi hỏng ở bước ký', 'hong-ky']] as Array<[string, KichBan]>) {
            const v = vnptTrangThai({ kichBan: (_f, lan) => lan === 1 ? kb : 'tot' }), db = await khoTra(BAN, { quay: [[0, 1]] })
            db.lapTra('RT-2', { quay: [[0, 2]] })
            const a = await lap(db, 'RT-1')
            ok(`K1. VNPT ${ten} ⇒ 502 nói số và việc phải làm; vào sổ dạng lỗi kèm số, hoá đơn gốc chưa bị coi là đã điều chỉnh`,
                a.ma === 502 && /số 101 chưa phát hành xong/.test(a.than.error) && soGhi(db) === '101:ERROR:RT-1:-100000' && !db.goc.adjustedByInvoiceId && v.gui.length === 1, [a, soGhi(db)])
            const b = await lap(db, 'RT-1'), c = await lap(db, 'RT-2')
            ok('K2. … bấm lại, hay lập cho phiếu trả khác của cùng hoá đơn ⇒ vẫn nói tờ 101, không gửi thêm tờ nào', b.ma === 502 && c.ma === 502 && /số 101/.test(c.than.error) && v.gui.length === 1 && db.to.length === 1, [b, c, v.gui])
            v.che.hoi = 'dut'
            const d = await lap(db, 'RT-1')
            ok('K3. … không hỏi được VNPT ⇒ 502, sổ giữ nguyên, không gửi', d.ma === 502 && /Chưa hỏi được VNPT/.test(d.than.error) && soGhi(db) === '101:ERROR:RT-1:-100000' && v.gui.length === 1, d)
            delete v.che.hoi
            v.phatHanhLai(v.gui[0]!)
            const e = await lap(db, 'RT-1')
            ok('K4. … phát hành lại ở cổng rồi bấm lại ⇒ tờ 101 thành «đã gửi», nối với hoá đơn gốc, báo phiếu trả đã có tờ', e.ma === 409 && /RT-1 đã có hoá đơn điều chỉnh số 101/.test(e.than.error) && soGhi(db) === '101:SENT:RT-1:-100000' && db.goc.adjustedByInvoiceId === db.to[0].id && v.gui.length === 1, [e, db.to, db.goc.adjustedByInvoiceId])
            const f = await lap(db, 'RT-2')
            ok('K5. … phiếu trả kia lập được tờ riêng như thường', f.ma === 201 && soGhi(db) === '101:SENT:RT-1:-100000,102:SENT:RT-2:-200000', [f.than?.error, soGhi(db)])
        }
        {
            const v = vnptTrangThai({ kichBan: (_f, lan) => lan === 1 ? 'khong-ma' : 'tot' }), db = await khoTra(BAN, { quay: [[0, 1]] })
            await lap(db, 'RT-1')
            v.to.clear()
            // Lần lập sau người lập sửa lại đơn giá: bản ghi phải theo tờ vừa gửi, không giữ nội dung của tờ đã bỏ
            const a = await goiDuong(db, 'post', '/:id/adjust', { params: { id: 'hd1' }, body: { returnCode: 'RT-1', items: [{ ...dongHd(1, 90_000) }] } })
            ok('K6. VNPT đã bỏ hẳn tờ hỏng ⇒ lập tờ mới, ghi đè cả nội dung lên đúng bản ghi lỗi cũ', a.ma === 201 && v.gui.length === 2 && soGhi(db) === '102:SENT:RT-1:-90000' && db.to[0].items.length === 1 && db.to[0].items[0].amount === -90_000,
                [a.than?.error, soGhi(db), db.to[0]?.items])
        }
        traHan()
    }

    console.log(`\n${dat} đạt, ${hong} hỏng`)
    if (hong > 0) process.exitCode = 1
}

main().catch(e => { console.error(e); process.exitCode = 1 })
