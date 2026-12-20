/**
 * Bộ soát «ĐỔI HÀNG TRÊN PHIẾU SHOPEE MII ĐÃ LÊN» (20/12/2026) — services/doiHangPhieuMii + POST /admin/mii-doi-hang-phieu.
 *   npx tsx scripts/check-doi-hang-phieu-mii.ts
 *
 * Lệnh này sửa phiếu bán và tồn kho thật, nên bộ này canh:
 *  CHỈ ĐỔI ĐÚNG PHIẾU SAI: phiếu huỷ, đã có hoá đơn, đã có phiếu trả, trong kỳ khoá sổ, số liệu không khớp ⇒ để nguyên, kèm lý do.
 *  ĐỔI TRỌN hoặc KHÔNG ĐỔI GÌ: dòng phiếu, dòng đơn, thẻ kho (tại chỗ), tồn hai mã nằm chung một giao dịch CSDL.
 *  KHÔNG ĐỤNG tiền, nợ, bút toán (kho giả ném lỗi khi chạm bảng không khai).
 *  CON SỐ ĐÃ DUYỆT khác thực tế ⇒ không ghi.
 * Kho giả chạy theo `where` + `select` như Prisma. Dữ liệu hoàn toàn giả (repo công khai). Không CSDL, không mạng.
 */
import fs from 'fs'
import path from 'path'
import { doiHangPhieuMii, xemDoiHangPhieuMii } from '../src/services/doiHangPhieuMii'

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
    let trongGD = false, lan = 0
    const model = (ten: string) => {
        const ds = () => ten === 'transactionItem' ? bang.transaction.flatMap(t => t.items) : ten === 'onlineOrderItem' ? bang.onlineOrder.flatMap(o => o.items) : bang[ten]
        const canGD = (viec: string) => { if (!trongGD) throw new Error(`ghi ${ten} ngoài giao dịch`); ghi.push(`${ten}.${viec}`) }
        return {
            findMany: async (o: Dong) => ds().filter(d => hop(d, o.where)).map(d => structuredClone(chon(d, o.select))),
            findUnique: async (o: Dong) => { const d = ds().find(x => hop(x, o.where)); return d ? structuredClone(chon(d, o.select)) : null },
            count: async (o: Dong) => ds().filter(d => hop(d, o.where)).length,
            updateMany: async (o: Dong) => { canGD('updateMany'); const x = ds().filter(d => hop(d, o.where)); x.forEach(d => Object.assign(d, o.data)); return { count: x.length } },
            create: async (o: Dong) => { canGD('create'); bang[ten].push(o.data); return o.data },
        }
    }
    const khach = (laGD: boolean): any => new Proxy({}, {
        get: (_t, k: string) => {
            if (k === 'laGD') return laGD
            if (k === '$transaction') {
                return async (f: (tx: any) => Promise<any>) => {
                    truocGhi?.(++lan, bang)
                    const luu = structuredClone(bang)
                    trongGD = true
                    try { return await f(khach(true)) } catch (e) { for (const b of Object.keys(bang)) bang[b] = luu[b]; throw e } finally { trongGD = false }
                }
            }
            if (k in bang || k === 'transactionItem' || k === 'onlineOrderItem') return model(k)
            throw new Error(`kho giả: chạm bảng ngoài danh sách «${String(k)}»`)
        },
    })
    return { sp: khach(false), bang, ghi }
}

const CU = { id: 'p-cu', sku: 'CU-THU', name: 'Chảo thử cũ', stock: -20, costPrice: 73000, bundleId: null, mergedIntoId: null, productType: 'goods' }
const MOI = { id: 'p-moi', sku: 'MOI-THU', name: 'Chảo thử mới', stock: 0, costPrice: 67000, bundleId: null, mergedIntoId: null, productType: 'goods' }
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

    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exit(1)
}
main().catch(e => { console.error(e); process.exit(1) })
