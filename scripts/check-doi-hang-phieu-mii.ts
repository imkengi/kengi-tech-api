/**
 * Bộ soát «ĐỔI HÀNG TRÊN PHIẾU SHOPEE MII ĐÃ LÊN» (20/12/2026) — services/doiHangPhieuMii + POST /admin/mii-doi-hang-phieu.
 *   npx tsx scripts/check-doi-hang-phieu-mii.ts
 *
 * Lệnh này sửa phiếu bán và tồn kho thật, nên bộ này canh:
 *  CHỈ ĐỔI ĐÚNG PHIẾU SAI: phiếu huỷ, đã có hoá đơn, đã có phiếu trả, trong kỳ khoá sổ, số liệu không khớp ⇒ để nguyên, kèm lý do.
 *  ĐỔI TRỌN hoặc KHÔNG ĐỔI GÌ: dòng phiếu, dòng đơn, thẻ kho (tại chỗ), tồn hai mã nằm chung một giao dịch CSDL.
 *  KHÔNG ĐỤNG tiền, nợ, bút toán (kho giả ném lỗi khi chạm bảng không khai).
 *  CON SỐ ĐÃ DUYỆT khác thực tế ⇒ không ghi.
 *  GIÁ VỐN TRÊN SỔ (suaGiaVonDoiHang, duyệt riêng): chỉ ghi THÊM phần chênh, mỗi phiếu một lần, không sửa bút toán gốc.
 * Kho giả chạy theo `where` + `select` như Prisma. Dữ liệu hoàn toàn giả (repo công khai). Không CSDL, không mạng.
 */
import fs from 'fs'
import path from 'path'
import { doiHangPhieuMii, suaGiaVonDoiHang, xemDoiHangPhieuMii, xemGiaVonDoiHang } from '../src/services/doiHangPhieuMii'
import { DAU_CHO_HANG_VE, DAU_DA_CONG_KHO, DAU_DAO_HOAN_TIEN } from '../src/lib/donHoanTienSan'

let dat = 0, hong = 0
const J = JSON.stringify
const ca = (ten: string, dk: boolean, thucTe?: unknown) => {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — thực tế: ${J(thucTe)?.slice(0, 900)}` : ''}`) }
}

// ─── Kho giả ─────────────────────────────────────────────────────────────────────
type Dong = Record<string, any>
type Bang = Record<string, Dong[]>

function hop(d: Dong, w: Dong = {}): boolean {
    return Object.entries(w).every(([k, v]) => {
        if (k === 'platformSku_platform') return hop(d, v)
        if (!(k in d)) throw new Error(`kho giả: where dùng cột lạ «${k}»`)
        if (v === null || typeof v !== 'object') return d[k] === v
        if ('in' in v) return v.in.includes(d[k])
        if ('notIn' in v) return !v.notIn.includes(d[k])
        if ('some' in v) return d[k].some((x: Dong) => hop(x, v.some))
        throw new Error(`kho giả: điều kiện lạ ${J(v)}`)
    })
}
const chon = (d: Dong, sel?: Dong): Dong => !sel ? d : Object.fromEntries(Object.entries(sel).map(([k, s]) => {
    if (!(k in d)) throw new Error(`kho giả: select cột lạ «${k}»`)
    return [k, s === true ? d[k] : Array.isArray(d[k]) ? d[k].map((x: Dong) => chon(x, s.select)) : d[k] && chon(d[k], s.select)]
}))

/** `truocGhi(lần, bang)` chạy ngay khi giao dịch của phiếu mở — chỗ cho một lượt khác chen vào. */
function taoKho(bang: Bang, truocGhi?: (lan: number, b: Bang) => void) {
    const ghi: string[] = []
    let lan = 0
    const model = (ten: string, laGD: boolean) => {
        const ds = () => ten === 'transactionItem' ? bang.transaction.flatMap(t => t.items) : ten === 'onlineOrderItem' ? bang.onlineOrder.flatMap(o => o.items) : bang[ten]
        const canGD = (viec: string) => { if (!laGD) throw new Error(`ghi ${ten} ngoài giao dịch`); ghi.push(`${ten}.${viec}`) }
        return {
            findMany: async (o: Dong) => ds().filter(d => hop(d, o.where)).map(d => structuredClone(chon(d, o.select))),
            findUnique: async (o: Dong) => { const d = ds().find(x => hop(x, o.where)); return d ? structuredClone(chon(d, o.select)) : null },
            count: async (o: Dong) => ds().filter(d => hop(d, o.where)).length,
            updateMany: async (o: Dong) => { canGD('updateMany'); const x = ds().filter(d => hop(d, o.where)); x.forEach(d => Object.assign(d, o.data)); return { count: x.length } },
            create: async (o: Dong) => {
                canGD('create')
                if (o.data.reference && ds().some(d => d.reference === o.data.reference)) throw Object.assign(new Error('trùng khoá reference'), { code: 'P2002' })
                bang[ten].push(o.data); return o.data
            },
        }
    }
    const khach = (laGD: boolean): any => new Proxy({}, {
        get: (_t, k: string) => {
            if (k === 'laGD') return laGD
            if (k === '$transaction') {
                return async (f: (tx: any) => Promise<any>) => {
                    truocGhi?.(++lan, bang)
                    const luu = structuredClone(bang)
                    try { return await f(khach(true)) } catch (e) { for (const b of Object.keys(bang)) bang[b] = luu[b]; throw e }
                }
            }
            if (k in bang || k === 'transactionItem' || k === 'onlineOrderItem') return model(k, laGD)
            throw new Error(`kho giả: chạm bảng ngoài danh sách «${String(k)}»`)
        },
    })
    return { sp: khach(false), bang, ghi }
}

const CU = { id: 'p-cu', sku: 'CU-THU', name: 'Chảo thử cũ', stock: -20, costPrice: 71000, bundleId: null, mergedIntoId: null, productType: 'goods' }
const MOI = { id: 'p-moi', sku: 'MOI-THU', name: 'Chảo thử mới', stock: 0, costPrice: 65000, bundleId: null, mergedIntoId: null, productType: 'goods' }
const NOI = { id: 'p-noi', sku: 'NOI-THU', name: 'Nồi thử', stock: 3, costPrice: 50000, bundleId: null, mergedIntoId: null, productType: 'goods' }
const MA = '9000000002'
const don = (x: string) => `MII-TEST00000${x}`, phieu = (x: string) => `ONLINE-${don(x)}`

interface Tuy { sl?: number; heSo?: number; kemNoi?: boolean; dung?: boolean; phieu?: Dong; don?: Dong; the?: Dong }
function duLieu(ds: Record<string, Tuy>, heSo = 1): Bang {
    const b: Bang = {
        skuMapping: [{ platformSku: MA, platform: 'mii', bundleId: null, conversionRate: heSo, product: MOI }],
        product: structuredClone([CU, MOI, NOI]),
        onlineOrder: [], transaction: [], inventoryTransaction: [], eInvoice: [], returnOrder: [], auditLog: [],
    }
    for (const [x, o] of Object.entries(ds)) {
        const sl = o.sl ?? 1, h = o.dung ? MOI : CU, goc = { unitPrice: 85000, lineTotal: 85000 * sl }
        b.onlineOrder.push({
            id: `d-${x}`, platform: 'mii', orderNumber: don(x), stockDeducted: true, khoMeTruLuc: null,
            items: [
                { id: `dd-${x}`, externalItemId: MA, productId: h.id, sku: h.sku, productName: 'Tên của S-Retail', quantity: sl, ...goc },
                ...(o.kemNoi ? [{ id: `dn-${x}`, externalItemId: '9000000001', productId: NOI.id, sku: NOI.sku, productName: 'Nồi S-Retail', quantity: 1, unitPrice: 120000, lineTotal: 120000 }] : []),
            ], ...o.don,
        })
        b.transaction.push({
            id: `t-${x}`, receiptNumber: phieu(x), status: 'partial', notes: `Đơn ${x}`, transactionDate: new Date('2026-12-05T03:00:00Z'), total: 85000 * sl,
            items: [
                { id: `td-${x}`, productId: h.id, productName: h.name, sku: h.sku, quantity: sl, baseQuantity: sl * heSo, ...goc },
                ...(o.kemNoi ? [{ id: `tn-${x}`, productId: NOI.id, productName: NOI.name, sku: NOI.sku, quantity: 1, baseQuantity: 1, unitPrice: 120000, lineTotal: 120000 }] : []),
            ], ...o.phieu,
        })
        b.inventoryTransaction.push({ id: `k-${x}`, referenceId: phieu(x), type: 'out', productId: h.id, productName: h.name, productSku: h.sku, quantity: -sl * heSo, note: `Thẻ ${x}`, ...o.the })
        if (o.kemNoi) b.inventoryTransaction.push({ id: `kn-${x}`, referenceId: phieu(x), type: 'out', productId: NOI.id, productName: NOI.name, productSku: NOI.sku, quantity: -1, note: 'Thẻ nồi' })
    }
    return b
}
const taoPhu = (b: Bang, khoaSo: string | null = null) => ({
    docKhoaSo: async () => khoaSo,
    chinhTon: async (tx: any, id: string, chiNhanh: string | null, delta: number) => {
        if (!tx.laGD) throw new Error('chỉnh tồn ngoài giao dịch của phiếu')
        if (chiNhanh !== null) throw new Error('phiếu MII trừ kho chính chung, không theo chi nhánh')
        b.product.find(p => p.id === id)!.stock += delta
    },
})
const cuoi = (ds: { soPhieu: string }[]) => ds.map(d => d.soPhieu.slice(-1))
const tonCua = (b: Bang) => Object.fromEntries(b.product.map(p => [p.sku, p.stock]))

async function main() {
    console.log('── 1. Chọn phiếu')
    {
        const b = duLieu({
            A: {}, B: { kemNoi: true }, C: { sl: 2 }, D: { phieu: { status: 'voided' } }, E: {}, F: { phieu: { transactionDate: new Date('2026-11-30T03:00:00Z') } }, G: {},
            H: { dung: true }, I: { don: { stockDeducted: false } }, K: { don: { khoMeTruLuc: new Date() } }, L: { the: { quantity: -3 } }, M: { the: { type: 'in' } },
        })
        b.eInvoice.push({ transactionId: 't-E', status: 'ERROR' })
        b.returnOrder.push({ originalInvoice: don('G'), status: 'pending' }, { originalInvoice: phieu('A'), status: 'rejected' })
        const { sp, ghi } = taoKho(b)
        const phu = taoPhu(b, '2026-11-30'), truoc = J(b)
        const r: any = await xemDoiHangPhieuMii(sp, MA, phu)
        ca('1.1 đổi A, B, C; phiếu đã đúng hàng (H) không nhắc tới', J(cuoi(r.doi)) === J(['A', 'B', 'C']) && !cuoi(r.boQua).includes('H'), r)
        const ly = Object.fromEntries((r.boQua || []).map((x: any) => [x.soPhieu.slice(-1), x.lyDo]))
        ca('1.2 để nguyên kèm lý do: huỷ, có hoá đơn, kỳ khoá sổ, có phiếu trả', /huỷ/.test(ly.D) && /hoá đơn/.test(ly.E) && /khoá sổ/.test(ly.F) && /trả hàng/.test(ly.G), ly)
        ca('1.3 để nguyên: chưa trừ kho, trừ kho mẹ, thẻ kho lệch số / không có thẻ xuất', /chưa trừ kho/.test(ly.I) && /kho mẹ/.test(ly.K) && /không khớp/.test(ly.L) && /không khớp/.test(ly.M) && Object.keys(ly).length === 8, ly)
        ca('1.4 tồn dự kiến và chênh giá vốn: cũ −20 → −16, mới 0 → −4, 4 × 6.000', J(r.ton.map((t: any) => [t.sku, t.truoc, t.sau])) === J([['CU-THU', -20, -16], ['MOI-THU', 0, -4]]) && r.giaVonLech === 24000, r)
        ca('1.5 chạy thử không ghi gì', J(b) === truoc && !ghi.length, ghi)
    }

    console.log('── 2. Mã phân loại không đổi được')
    for (const [ten, sua, khuon] of [
        ['chưa nối tay', (b: Bang) => { b.skuMapping = [] }, /chưa được nối tay/],
        ['nối combo', (b: Bang) => { b.skuMapping[0].bundleId = 'cb' }, /combo/],
        ['nối mã đã gộp', (b: Bang) => { b.skuMapping[0].product = { ...MOI, mergedIntoId: 'x' } }, /đã gộp/],
        ['nối dịch vụ', (b: Bang) => { b.skuMapping[0].product = { ...MOI, productType: 'service' } }, /dịch vụ/],
    ] as [string, (b: Bang) => void, RegExp][]) {
        const b = duLieu({ A: {} }); sua(b)
        const { sp, ghi } = taoKho(b)
        const xem: any = await xemDoiHangPhieuMii(sp, MA, taoPhu(b))
        const ghiThat: any = await doiHangPhieuMii(sp, { modelId: MA, soPhieu: 1, sangSku: 'MOI-THU' }, taoPhu(b))
        ca(`2 ${ten} ⇒ từ chối cả xem lẫn ghi`, khuon.test(xem.loi) && khuon.test(ghiThat.loi) && !ghi.length, { xem, ghiThat })
    }

    console.log('── 3. Ghi')
    {
        const b = duLieu({ A: {}, B: { kemNoi: true }, C: { sl: 2 } })
        const { sp, ghi } = taoKho(b), phu = taoPhu(b), truoc = structuredClone(b)
        for (const [ten, o] of [['số phiếu', { soPhieu: 2, sangSku: 'MOI-THU' }], ['mã hàng', { soPhieu: 3, sangSku: 'CU-THU' }]] as const) {
            const r: any = await doiHangPhieuMii(sp, { modelId: MA, ...o }, phu)
            ca(`3.1 ${ten} khác con số đã duyệt ⇒ không ghi`, r.lech === true && J(b) === J(truoc) && !ghi.length, r)
        }
        const r: any = await doiHangPhieuMii(sp, { modelId: MA, soPhieu: 3, sangSku: 'MOI-THU' }, phu)
        ca('3.2 đổi đủ 3 phiếu, trả tồn thật sau khi ghi', J(cuoi(r.doi)) === J(['A', 'B', 'C']) && !r.loiGhi.length && J(r.ton.map((t: any) => t.sau)) === J([-16, -4]), r)
        const tB = b.transaction.find(t => t.id === 't-B')!, tBTruoc = truoc.transaction.find(t => t.id === 't-B')!
        ca('3.3 dòng phiếu sang hàng mới, tiền giữ nguyên; dòng hàng khác không đổi', J(tB.items) === J([{ ...tBTruoc.items[0], productId: MOI.id, productName: MOI.name, sku: MOI.sku }, tBTruoc.items[1]]), tB.items)
        ca('3.4 phiếu chỉ thêm ghi chú (giữ ghi chú cũ ở đầu)', /^Đơn B — Đổi hàng \d\d\/\d\d\/\d{4}: CU-THU → MOI-THU$/.test(tB.notes) && J({ ...tB, items: 0, notes: 0 }) === J({ ...tBTruoc, items: 0, notes: 0 }), tB.notes)
        const dB = b.onlineOrder.find(o => o.id === 'd-B')!, dBTruoc = truoc.onlineOrder.find(o => o.id === 'd-B')!
        ca('3.5 dòng đơn online sang hàng mới, giữ tên của S-Retail', J(dB.items) === J([{ ...dBTruoc.items[0], productId: MOI.id, sku: MOI.sku }, dBTruoc.items[1]]), dB.items)
        ca('3.6 thẻ kho đổi TẠI CHỖ, không thêm dòng (huỷ đơn / nhận kiện trả cộng lại theo chính thẻ này)', b.inventoryTransaction.length === truoc.inventoryTransaction.length
            && J(b.inventoryTransaction.filter(k => k.productId === MOI.id).map(k => [k.id, k.productSku, k.quantity, k.note])) === J([['k-A', 'MOI-THU', -1, 'Thẻ A — trước ghi nhầm CU-THU'], ['k-B', 'MOI-THU', -1, 'Thẻ B — trước ghi nhầm CU-THU'], ['k-C', 'MOI-THU', -2, 'Thẻ C — trước ghi nhầm CU-THU']]), b.inventoryTransaction)
        ca('3.7 tồn: cũ +4, mới −4, hàng khác nguyên', J(tonCua(b)) === J({ 'CU-THU': -16, 'MOI-THU': -4, 'NOI-THU': 3 }), tonCua(b))
        ca('3.8 nhật ký đủ để đổi ngược', b.auditLog.length === 3 && J(JSON.parse(b.auditLog[2].details)) === J({ soPhieu: phieu('C'), soLuong: 2, tu: { id: CU.id, sku: CU.sku }, sang: { id: MOI.id, sku: MOI.sku } }) && b.auditLog[2].entityId === 't-C', b.auditLog)
        const giua = J(b)
        const lai: any = await xemDoiHangPhieuMii(sp, MA, phu), ghiLai: any = await doiHangPhieuMii(sp, { modelId: MA, soPhieu: 3, sangSku: 'MOI-THU' }, phu)
        ca('3.9 chạy lại: không còn phiếu nào, không ghi lần hai', lai.doi.length === 0 && lai.boQua.length === 0 && ghiLai.lech === true && J(b) === giua, { lai, ghiLai })
    }
    {
        const b = duLieu({ A: { sl: 2 } }, 6)
        const { sp } = taoKho(b)
        await doiHangPhieuMii(sp, { modelId: MA, soPhieu: 1, sangSku: 'MOI-THU' }, taoPhu(b))
        ca('3.10 hệ số 6: 2 thùng = 12 cái ở cả hai mã', J(tonCua(b)) === J({ 'CU-THU': -8, 'MOI-THU': -12, 'NOI-THU': 3 }), tonCua(b))
    }

    console.log('── 4. Một lượt khác chen vào giữa lúc chọn và lúc ghi')
    for (const [ten, chen, khuon] of [
        ['phiếu vừa bị huỷ', (b: Bang) => { b.transaction[1].status = 'voided' }, /vừa bị huỷ/],
        ['phiếu vừa có hoá đơn', (b: Bang) => { b.eInvoice.push({ transactionId: 't-B', status: 'SENT' }) }, /vừa có hoá đơn/],
        ['dòng phiếu vừa đổi hàng', (b: Bang) => { b.transaction[1].items[0].productId = NOI.id }, /vừa đổi/],
        ['dòng đơn vừa đổi hàng', (b: Bang) => { b.onlineOrder[1].items[0].productId = NOI.id }, /vừa đổi/],
        ['thẻ kho vừa đổi số', (b: Bang) => { b.inventoryTransaction[1].quantity = -5 }, /vừa đổi/],
    ] as [string, (b: Bang) => void, RegExp][]) {
        const b = duLieu({ A: {}, B: {}, C: {} })
        let sauChen = ''
        const { sp } = taoKho(b, (lan, x) => { if (lan === 2) { chen(x); sauChen = J([x.transaction[1], x.onlineOrder[1], x.inventoryTransaction[1]]) } })
        const r: any = await doiHangPhieuMii(sp, { modelId: MA, soPhieu: 3, sangSku: 'MOI-THU' }, taoPhu(b))
        ca(`4 ${ten} ⇒ phiếu đó hoàn tác trọn và báo lỗi, hai phiếu kia xong`, J(cuoi(r.doi)) === J(['A', 'C']) && r.loiGhi.length === 1 && khuon.test(r.loiGhi[0].loi)
            && J([b.transaction[1], b.onlineOrder[1], b.inventoryTransaction[1]]) === sauChen && J(tonCua(b)) === J({ 'CU-THU': -18, 'MOI-THU': -2, 'NOI-THU': 3 }) && b.auditLog.length === 2, { r, ton: tonCua(b) })
    }

    console.log('── 5. Đường gọi')
    {
        const ad = fs.readFileSync(path.join(__dirname, '..', 'src/routes/admin.ts'), 'utf8').replace(/\r\n/g, '\n')
        const dau = ad.indexOf("router.post('/mii-doi-hang-phieu'"), doan = ad.slice(dau, ad.indexOf('\nrouter.', dau + 10))
        const thu = doan.indexOf('if (b.apply !== true)'), xem = doan.indexOf('xemDoiHangPhieuMii('), chan = doan.indexOf('!Number.isSafeInteger(b.soPhieu)'), ghi = doan.indexOf('D.doiHangPhieuMii(')
        ca('5 mặc định chạy thử; ghi phải kèm soPhieu + sangSku; lệch ⇒ 409', dau > 0 && thu > 0 && xem > thu && chan > xem && ghi > chan && /typeof b\.sangSku !== 'string'/.test(doan) && /kq\.lech \? 409/.test(doan), { dau, thu, xem, chan, ghi })
    }

    console.log('── 6. Giá vốn trên sổ của phiếu đã đổi')
    const COT = { debitAccount: '632', debitAccountName: 'Giá vốn hàng bán', creditAccount: '156', creditAccountName: 'Hàng hóa' }
    /** Phiếu vào sổ lúc còn mang mã cũ (giá vốn mã cũ) → đổi hàng → `sua` dựng tình huống. Giá vốn mã mới có số lẻ như giá bình quân thật. */
    const daDoi = async (ds: Record<string, Tuy>, giaMoi = 65000.35, sua?: (b: Bang, but: (x: string) => Dong) => void, heSo = 1) => {
        const b = duLieu(ds, heSo)
        b.product[1].costPrice = giaMoi
        const gia = (id: string) => b.product.find(p => p.id === id)!.costPrice
        const bt = b.transaction.map(t => ({
            ...COT, reference: `COGS-${t.receiptNumber}`, date: '2026-12-05', description: 'Giá vốn', notes: null, referenceType: 'sale', branchId: 'cn-1',
            amount: t.items.reduce((s: number, i: Dong) => s + gia(i.productId) * i.baseQuantity, 0),
        }))
        const r: any = await doiHangPhieuMii(taoKho(b).sp, { modelId: MA, soPhieu: Object.keys(ds).length, sangSku: 'MOI-THU' }, taoPhu(b))
        if (r.loi || r.loiGhi.length) throw new Error(J(r))
        b.journalEntry = bt
        sua?.(b, x => bt.find(j => j.reference === `COGS-${phieu(x)}`)!)
        return b
    }
    {
        const b = await daDoi({ A: {}, B: { kemNoi: true }, C: { sl: 2 } })
        const { sp, ghi } = taoKho(b), phu = taoPhu(b), truoc = structuredClone(b)
        const xem: any = await xemGiaVonDoiHang(sp, phu)
        ca('6.1 chạy thử: chênh theo số cái, hàng khác trên phiếu không tính; không ghi gì', J(xem) === J({
            ghi: [
                { soPhieu: phieu('A'), ngay: '2026-12-05', truoc: 71000, sau: 65000.35, lech: 5999.65 },
                { soPhieu: phieu('B'), ngay: '2026-12-05', truoc: 121000, sau: 115000.35, lech: 5999.65 },
                { soPhieu: phieu('C'), ngay: '2026-12-05', truoc: 142000, sau: 130000.7, lech: 11999.3 },
            ], boQua: [], tongLech: 23998.6,
        }) && J(b) === J(truoc) && !ghi.length, xem)
        for (const [ten, o] of [['số phiếu', { soPhieu: 2, tongLech: 23999 }], ['số tiền', { soPhieu: 3, tongLech: 23998 }]] as const) {
            const r: any = await suaGiaVonDoiHang(sp, o, phu)
            ca(`6.2 ${ten} khác con số đã duyệt ⇒ không ghi`, r.lech === true && J(b) === J(truoc) && !ghi.length, r)
        }
        const r: any = await suaGiaVonDoiHang(sp, { soPhieu: 3, tongLech: 23999 }, phu)
        ca('6.3 ghi đủ 3 phiếu', J({ ...r, loiGhi: 0 }) === J({ ...xem, loiGhi: 0 }) && !r.loiGhi.length, r)
        const them = b.journalEntry.slice(3)
        ca('6.4 mỗi phiếu một bút toán Nợ 156 / Có 632, cùng ngày bút toán gốc, khoá ADJ-COGS-', J(them.map(j => [j.reference, j.date, j.debitAccount, j.debitAccountName, j.creditAccount, j.creditAccountName, j.amount, j.referenceType, j.branchId]))
            === J([['A', 5999.65], ['B', 5999.65], ['C', 11999.3]].map(([x, t]) => [`ADJ-COGS-${phieu(String(x))}`, '2026-12-05', '156', 'Hàng hóa', '632', 'Giá vốn hàng bán', t, 'sale', 'cn-1'])), them)
        ca('6.5 diễn giải đọc ra được vì sao và cách tính', them[2].description === `Điều chỉnh giá vốn ${phieu('C')} — phiếu ghi nhầm hàng, đổi CU-THU → MOI-THU` && them[2].notes === '2 × (71.000đ − 65.000,35đ)', them[2])
        ca('6.6 bút toán gốc, phiếu, đơn, kho, tồn không đổi', J({ ...b, journalEntry: b.journalEntry.slice(0, 3) }) === J(truoc))
        const giua = J(b), lai: any = await xemGiaVonDoiHang(sp, phu), ghiLai: any = await suaGiaVonDoiHang(sp, { soPhieu: 3, tongLech: 23999 }, phu)
        ca('6.7 chạy lại: cả 3 «đã chỉnh giá vốn rồi», không ghi lần hai', lai.ghi.length === 0 && lai.boQua.length === 3 && lai.boQua.every((x: any) => /đã chỉnh/.test(x.lyDo)) && ghiLai.lech === true && J(b) === giua, { lai, ghiLai })
    }
    {
        const cho = `Đơn | ${DAU_DAO_HOAN_TIEN} x ${DAU_CHO_HANG_VE}`
        const b = await daDoi({ A: {}, B: {}, C: {}, D: {}, E: {}, F: {}, G: {}, H: {}, I: {}, K: {}, L: {} }, 65000.35, (x, but) => {
            const phieuCua = (m: string) => x.transaction.find(t => t.id === `t-${m}`)!
            x.journalEntry = x.journalEntry.filter(j => j !== but('B'))
            x.journalEntry.push({ ...but('C'), reference: `ADJ-COGS-${phieu('C')}` }, { ...but('D'), reference: `VOID-COGS-${phieu('D')}` }, { ...but('E'), reference: `REV-COGS-${phieu('E')}` })
            Object.assign(phieuCua('F'), { status: 'voided', notes: 'Huỷ tự động' })
            Object.assign(phieuCua('G'), { status: 'voided', notes: cho })
            Object.assign(phieuCua('H'), { status: 'voided', notes: `${cho} ${DAU_DA_CONG_KHO}` })
            but('I').date = '2026-11-30'
            but('K').amount += 1
            but('L').creditAccount = '1561'
        })
        const r: any = await xemGiaVonDoiHang(taoKho(b).sp, taoPhu(b, '2026-11-30'))
        const ly = Object.fromEntries(r.boQua.map((x: any) => [x.soPhieu.slice(-1), x.lyDo]))
        ca('6.8 vẫn chỉnh phiếu trả đang CHỜ kiện về (giá vốn còn nằm ở 632)', J(cuoi(r.ghi)) === J(['A', 'G']) && r.tongLech === 11999.3, r)
        ca('6.9 để nguyên kèm lý do: chưa vào sổ, đã chỉnh, đã đảo VOID- / REV-, đã huỷ, đã trả xong', /chưa có bút toán/.test(ly.B) && /đã chỉnh/.test(ly.C) && ['D', 'E', 'F', 'H'].every(x => /đã huỷ hoặc đã trả/.test(ly[x])), ly)
        ca('6.10 để nguyên kèm lý do: kỳ khoá sổ, số tiền lệch, tài khoản lạ', /khoá sổ/.test(ly.I) && /không khớp/.test(ly.K) && /không khớp/.test(ly.L) && Object.keys(ly).length === 9, ly)
    }
    {
        const r1: any = await xemGiaVonDoiHang(taoKho(await daDoi({ A: {} }, 71000)).sp, taoPhu(duLieu({})))
        const xoa = await daDoi({ A: {} }, undefined, b => { b.product.shift() })
        const r2: any = await xemGiaVonDoiHang(taoKho(xoa).sp, taoPhu(xoa))
        ca('6.11 hai mã cùng giá vốn, hoặc mã cũ đã xoá khỏi danh mục ⇒ không ghi', !r1.ghi.length && /cùng giá vốn/.test(r1.boQua[0].lyDo) && !r2.ghi.length && /không khớp/.test(r2.boQua[0].lyDo), { r1, r2 })
    }
    {
        const b = await daDoi({ A: { sl: 2 } }, 73000.5)
        const r: any = await suaGiaVonDoiHang(taoKho(b).sp, { soPhieu: 1, tongLech: -4001 }, taoPhu(b)), j = b.journalEntry[1]
        ca('6.12 mã mới đắt hơn ⇒ Nợ 632 / Có 156, số tiền dương', r.tongLech === -4001 && J([j.debitAccount, j.debitAccountName, j.creditAccount, j.creditAccountName, j.amount]) === J([...Object.values(COT), 4001]), { r, j })
    }
    {
        const b = await daDoi({ A: {} }, undefined, x => {
            x.auditLog.push({ action: 'mii-doi-hang-phieu', entityId: 't-A', details: J({ soPhieu: phieu('A'), soLuong: 1, tu: { id: MOI.id, sku: MOI.sku }, sang: { id: NOI.id, sku: NOI.sku } }) }, { action: 'việc khác', entityId: 't-A', details: 'x' })
            Object.assign(x.transaction[0].items[0], { productId: NOI.id, sku: NOI.sku })
        })
        const r: any = await xemGiaVonDoiHang(taoKho(b).sp, taoPhu(b))
        ca('6.13 phiếu đổi hàng hai lần ⇒ một dòng, chênh từ mã đầu tới mã cuối; nhật ký việc khác không tính', J(r.ghi) === J([{ soPhieu: phieu('A'), ngay: '2026-12-05', truoc: 71000, sau: 50000, lech: 21000 }]), r)
    }
    {
        const b = await daDoi({ A: { kemNoi: true } }, undefined, x => { x.transaction[0].items[1].baseQuantity = 0 }, 6)
        const r: any = await xemGiaVonDoiHang(taoKho(b).sp, taoPhu(b))
        ca('6.14 hệ số 6: một thùng tính 6 cái; dòng cũ không ghi số lượng gốc thì lấy số lượng bán (như autoJournal)', J(r.ghi) === J([{ soPhieu: phieu('A'), ngay: '2026-12-05', truoc: 476000, sau: 440002.1, lech: 35997.9 }]), r)
    }
    for (const [ten, chen, khuon] of [
        ['phiếu vừa bị huỷ', (b: Bang) => { b.transaction[1].status = 'voided' }, /vừa bị sửa/],
        ['trạm quay vừa nhận kiện (chỉ đổi ghi chú)', (b: Bang) => { b.transaction[1].notes += ' x' }, /vừa bị sửa/],
        ['lượt khác vừa ghi', (b: Bang) => { b.journalEntry.push({ reference: `ADJ-COGS-${phieu('B')}` }) }, /trùng khoá|P2002/],
    ] as [string, (b: Bang) => void, RegExp][]) {
        const b = await daDoi({ A: {}, B: {}, C: {} })
        const { sp } = taoKho(b, (lan, x) => { if (lan === 2) chen(x) })
        const r: any = await suaGiaVonDoiHang(sp, { soPhieu: 3, tongLech: 17999 }, taoPhu(b))
        ca(`6.15 ${ten} giữa lúc chọn và lúc ghi ⇒ phiếu đó báo lỗi, hai phiếu kia xong`, J(cuoi(r.ghi)) === J(['A', 'C']) && r.tongLech === 11999.3 && r.loiGhi.length === 1 && khuon.test(r.loiGhi[0].loi)
            && J(b.journalEntry.filter(j => j.amount === 5999.65).map(j => j.reference.slice(-1))) === J(['A', 'C']), r)
    }
    {
        const ad = fs.readFileSync(path.join(__dirname, '..', 'src/routes/admin.ts'), 'utf8').replace(/\r\n/g, '\n')
        const dau = ad.indexOf("router.post('/mii-doi-hang-phieu/gia-von'"), doan = ad.slice(dau, ad.indexOf('\nrouter.', dau + 10))
        const xem = doan.indexOf('if (b.apply !== true) { res.json({ success: true, cheDo: \'CHẠY THỬ\', data: await D.xemGiaVonDoiHang(sp) }); return }')
        const chan = doan.indexOf('!Number.isSafeInteger(b.soPhieu) || b.soPhieu < 1 || !Number.isSafeInteger(b.tongLech)'), ghi = doan.indexOf('D.suaGiaVonDoiHang(')
        ca('6.16 đường gọi: mặc định chạy thử; ghi phải kèm soPhieu + tongLech; lệch ⇒ 409', dau > 0 && xem > 0 && chan > xem && ghi > chan && /res\.status\(409\)/.test(doan.slice(ghi)), { dau, xem, chan, ghi })
    }

    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exit(1)
}
main().catch(e => { console.error(e); process.exit(1) })
