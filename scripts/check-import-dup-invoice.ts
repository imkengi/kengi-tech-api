/**
 * Kiểm chứng CHẶN TRÙNG SỐ HOÁ ĐƠN Ở PHIẾU NHẬP.
 *
 * Chạy:  npx tsx scripts/check-import-dup-invoice.ts
 *
 * Nhập trùng số hoá đơn đầu vào là khai trùng thuế GTGT được khấu trừ và trùng
 * chi phí được trừ — cơ quan thuế đối chiếu ra ngay vì bên bán chỉ phát hành
 * một tờ. Hậu quả là truy thu cộng phạt, không phải một lỗi nhập liệu vặt.
 *
 * Nhưng chặn quá tay còn tệ hơn: bắt người dùng sửa thứ không sai thì họ sẽ tìm
 * cách lách, hoặc bỏ luôn ô số hoá đơn — mất cả khả năng đối chiếu. Nên nửa bộ
 * test này là các ca KHÔNG ĐƯỢC CHẶN.
 */

import fs from 'fs'
import path from 'path'
import importRouter, { timPhieuTrungSoHoaDon } from '../src/routes/importReceipts'
import { OPS_TOOLS } from '../src/routes/mcpOpsTools'
import { namVN } from '../src/lib/kyHieuHoaDon'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — thực tế: ${JSON.stringify(thucTe)}` : ''}`) }
}

function fake(ds: any[], loi = false) {
    return {
        importReceipt: {
            // Chỉ trả cột đã xin, như Prisma thật
            findMany: async ({ where, select }: any) => {
                if (loi) throw new Error('The table `ImportReceipt` does not exist')
                return ds.filter(r => {
                    if (where.createdAt?.gte && r.createdAt < where.createdAt.gte) return false
                    if (where.supplierId && r.supplierId !== where.supplierId) return false
                    if (where.supplierName && r.supplierName !== where.supplierName) return false
                    if (where.status?.not && r.status === where.status.not) return false
                    if (where.vatInvoiceNo?.not === null && r.vatInvoiceNo == null) return false
                    if (where.id?.not && r.id === where.id.not) return false
                    return true
                }).map(r => Object.fromEntries(Object.keys(select).map(c => [c, r[c]])))
            },
        },
    }
}

const P = (sua: any = {}) => ({
    id: 'r1', code: 'NH-20260801-001', supplierId: 'ncc1', supplierName: 'Công ty A',
    vatInvoiceNo: '0000123', status: 'completed', createdAt: new Date('2026-08-01'), ...sua,
})

async function main() {
    console.log('\n▶ Trùng thật — PHẢI chặn\n')

    const t1 = await timPhieuTrungSoHoaDon(fake([P()]), { vatInvoiceNo: '0000123', supplierId: 'ncc1' })
    ok('cùng nhà cung cấp, cùng số → chặn', !!t1, t1)
    ok('… trả về mã phiếu cũ để người dùng mở ra đối chiếu', t1?.code === 'NH-20260801-001', t1?.code)

    /* Chuẩn hoá: "HD 001" và "hd001" là cùng một tờ. Không bỏ khoảng trắng và
     * không bỏ phân biệt hoa thường thì chốt chặn này gần như vô dụng — người
     * gõ tay hiếm khi gõ giống hệt lần trước. */
    const t2 = await timPhieuTrungSoHoaDon(fake([P({ vatInvoiceNo: 'HD 001' })]), { vatInvoiceNo: 'hd001', supplierId: 'ncc1' })
    ok('khác khoảng trắng và hoa thường → vẫn chặn', !!t2, t2)

    const t3 = await timPhieuTrungSoHoaDon(fake([P({ supplierId: null })]), { vatInvoiceNo: '0000123', supplierName: 'Công ty A' })
    ok('nhà cung cấp chỉ có TÊN (chưa có mã) → vẫn chặn', !!t3, t3)

    console.log('\n▶ KHÔNG được chặn nhầm\n')

    const k1 = await timPhieuTrungSoHoaDon(fake([P()]), { vatInvoiceNo: '0000123', supplierId: 'ncc2' })
    ok('cùng số nhưng KHÁC nhà cung cấp → cho qua (mỗi bên một dải số)', k1 === null, k1)

    const k2 = await timPhieuTrungSoHoaDon(fake([P()]), { vatInvoiceNo: '0000124', supplierId: 'ncc1' })
    ok('cùng nhà cung cấp, khác số → cho qua', k2 === null, k2)

    const k3 = await timPhieuTrungSoHoaDon(fake([P({ status: 'cancelled' })]), { vatInvoiceNo: '0000123', supplierId: 'ncc1' })
    ok('phiếu cũ đã HUỶ → cho dùng lại số đó', k3 === null, k3)

    const k4 = await timPhieuTrungSoHoaDon(fake([P()]), { vatInvoiceNo: '', supplierId: 'ncc1' })
    ok('không nhập số hoá đơn → không chặn', k4 === null, k4)
    const k5 = await timPhieuTrungSoHoaDon(fake([P()]), { vatInvoiceNo: '   ', supplierId: 'ncc1' })
    ok('số hoá đơn chỉ có khoảng trắng → không chặn', k5 === null, k5)

    /* Sửa lại chính phiếu đang mở: số hoá đơn của nó trùng với chính nó là
     * chuyện đương nhiên, chặn ở đây là không cho sửa gì nữa. */
    const k6 = await timPhieuTrungSoHoaDon(fake([P()]), { vatInvoiceNo: '0000123', supplierId: 'ncc1', boQuaId: 'r1' })
    ok('sửa chính phiếu đó → không tự chặn mình', k6 === null, k6)

    /* CHƯA CHỌN NHÀ CUNG CẤP vẫn phải soát — chủ shop 03/09/2026: "trùng hoá đơn không cho nhập vào". Bản 14/08 trả null ở đây
     * nên bỏ trống ô NCC là một tờ hoá đơn vào sổ vô số lần. Báo phiếu cũ KÈM tên NCC của nó và cungNcc=false (không khẳng định
     * cùng NCC) — hai NCC thật sự trùng số thì chọn NCC vào phiếu là phân biệt được. (Ca này đỏ oan từ 03/09 tới 17/10.) */
    const k7 = await timPhieuTrungSoHoaDon(fake([P()]), { vatInvoiceNo: '0000123' })
    ok('chưa chọn nhà cung cấp → VẪN soát, báo phiếu cũ kèm NCC của nó, không khẳng định cùng NCC',
        k7 !== null && k7.code === 'NH-20260801-001' && k7.cungNcc === false && k7.supplierName === 'Công ty A', k7)
    const k8 = await timPhieuTrungSoHoaDon(fake([P()]), { vatInvoiceNo: '0000999' })
    ok('chưa chọn nhà cung cấp, số khác → không chặn', k8 === null, k8)

    /* Số hoá đơn đếm lại từ 1 mỗi năm (29/12/2026). Phiếu nhập chỉ lưu SỐ ⇒ từ tháng 1, tờ 123 của năm mới đụng tờ 123 năm cũ của cùng
     * nhà cung cấp: bản cũ từ chối phiếu đúng, còn trang soát trùng bảo huỷ nó. */
    console.log('\n▶ Hai năm cùng một số\n')
    const L = (iso: string) => new Date(iso)
    const cu = P({ createdAt: L('2026-02-03T03:00:00Z'), transactionDate: null, totalCost: 1_000_000 })
    const hoi = (p: any, ngay: any, tien?: number) => timPhieuTrungSoHoaDon(fake([p]), { vatInvoiceNo: '0000123', supplierId: 'ncc1', ngay, tien })
    ok('tờ cùng số của năm sau → cho nhập, kể cả cùng tiền', await hoi(cu, '2027-01-12', 1_000_000) === null)
    ok('cùng số trong một năm → vẫn chặn, dù tiền khác', !!await hoi(cu, '2026-12-30', 5))
    const thang12 = P({ createdAt: L('2026-12-28T03:00:00Z'), transactionDate: null, totalCost: 1_000_000 })
    ok('tờ tháng 12 nhập lại vào tháng 1, cùng tiền (lệch 1đ vì làm tròn) → chặn', !!await hoi(thang12, '2027-01-05', 1_000_001))
    ok('… khác tiền → là tờ khác, cho nhập', await hoi(thang12, '2027-01-05', 3_000_000) === null)
    ok('… chưa biết tiền → chặn (thà hỏi lại)', !!await hoi(thang12, '2027-01-05'))
    const nhapLui = P({ transactionDate: L('2026-12-30T00:00:00Z'), createdAt: L('2027-01-04T03:00:00Z'), totalCost: 1_000_000 })
    ok('tính theo NGÀY NHẬP của phiếu cũ, không theo lúc gõ', await hoi(nhapLui, '2027-12-01', 1_000_000) === null)
    ok('mốc năm theo giờ VN: phiếu ghi 01:00 ngày 01/01/2027 là phiếu năm 2027', !!await hoi(P({ createdAt: L('2026-12-31T18:00:00Z'), totalCost: 1 }), '2027-12-20', 9))
    ok('chưa chọn nhà cung cấp → tờ của năm khác cũng không chặn', await timPhieuTrungSoHoaDon(fake([cu]), { vatInvoiceNo: '0000123', ngay: '2027-01-12' }) === null)

    // CHÍNH các đường nhập phiếu
    const goi = async (method: 'get' | 'post' | 'put', duong: string, sp: any, req: any): Promise<any> => {
        const res: any = { ma: 200, status(m: number) { this.ma = m; return this }, json(b: any) { this.than = b; return this }, set() { return this } }
        const goc = console.error; console.error = () => { }
        try {
            await (importRouter as any).stack.find((l: any) => l.route?.path === duong && l.route.methods[method]).route.stack.at(-1)
                .handle({ params: {}, query: {}, body: {}, user: { userId: 'u' }, storePrisma: sp, ...req }, res, () => { })
        } finally { console.error = goc }
        return res
    }
    let quaChot = 0
    const so = (ds: any[]): any => ({
        ...fake(ds), product: { findMany: async () => [] },
        user: { findUnique: async () => { quaChot++; throw new Error('dừng ở đây: đã qua chốt trùng') } },
    })
    const lap = (importDate: string, gia: number, them: any = {}) => ({ body: { supplierId: 'ncc1', supplierName: 'Công ty A', vatInvoiceNo: '0000123', importDate, items: [{ productId: 'x', quantity: 2, costPrice: gia }], ...them } })
    const a1 = await goi('post', '/', so([cu]), lap('2026-03-03', 500_000))
    ok('lập phiếu cùng số trong năm → 400, chỉ lối ra: ghi cả ký hiệu trước số', a1.ma === 400 && a1.than.code === 'TRUNG_SO_HOA_DON' && /ghi cả ký hiệu trước số, ví dụ "C\d\dTAA 0000123"/.test(a1.than.error) && quaChot === 0, a1.than)
    await goi('post', '/', so([cu]), lap('2027-01-12', 500_000))
    ok('lập phiếu cùng số của năm sau → qua chốt', quaChot === 1, quaChot)
    const a2 = await goi('post', '/', so([thang12]), lap('2027-01-05', 500_000))
    ok('tờ tháng 12 lập lại vào tháng 1, cùng tổng tiền hàng → 400', a2.ma === 400 && quaChot === 1, a2.than)
    await goi('post', '/', so([cu]), lap('2026-03-03', 500_000, { vatInvoiceNo: 'C26TAB 0000123' }))
    ok('ghi kèm ký hiệu như câu báo chỉ → qua chốt', quaChot === 2, quaChot)

    const ganSo = async (phieu: any) => {
        const sua: any[] = [], sp = so([cu, phieu])
        sp.importReceipt.findUnique = async ({ select }: any) => Object.fromEntries(Object.keys(select).map(c => [c, phieu[c]]))
        sp.importReceipt.update = async (a: any) => { sua.push(a); return { id: phieu.id, ...a.data } }
        const r = await goi('put', '/:id/vat-invoice', sp, { params: { id: phieu.id }, body: { hasVatInvoice: true, vatInvoiceNo: '0000123' } })
        return { r, sua }
    }
    const g1 = await ganSo(P({ id: 'r2', code: 'NH-2', vatInvoiceNo: null, createdAt: L('2026-06-01T03:00:00Z'), transactionDate: null, totalCost: 7 }))
    ok('gắn số cho phiếu đã có, trùng trong năm → 400', g1.r.ma === 400 && g1.sua.length === 0, g1.r.than)
    const g2 = await ganSo(P({ id: 'r3', code: 'NH-3', vatInvoiceNo: null, createdAt: L('2027-01-12T03:00:00Z'), transactionDate: null, totalCost: 1_000_000 }))
    ok('gắn số cho phiếu của năm sau → lưu được', g2.r.ma === 200 && g2.sua.length === 1, g2.r.than)

    const Y = namVN(new Date())
    const nam = (id: string, ngay: string, tien = 1_000_000) => P({ id, code: `NH-${id}`, createdAt: L(`${ngay}T03:00:00Z`), transactionDate: null, totalCost: tien })
    const spDs = { ...so([nam('a', `${Y - 2}-02-03`), nam('b', `${Y - 1}-01-19`), nam('c', `${Y - 1}-01-25`)]), importReceiptItem: { findMany: async () => [] } }
    const ds = await goi('get', '/duplicates', spDs, { query: { months: '36' } })
    ok('trang soát trùng: chỉ gom hai phiếu cùng năm, phiếu năm trước đứng ngoài', JSON.stringify(ds.than.data?.cap?.map((c: any) => c.phieu.map((p: any) => p.id))) === '[["b","c"]]', ds.than)

    // Trợ lý AI
    const cuaAi = (ten: string, a: any, sp: any) => OPS_TOOLS.find(t => t.name === ten)!.run(a, { prisma: sp } as any).catch((e: any) => ({ loi: String(e.message) })) as Promise<any>
    const namTruoc = P({ createdAt: new Date(Date.now() - 400 * 86_400_000), transactionDate: null, totalCost: 1_000_000 }), moiDay = P({ createdAt: new Date(Date.now() - 5 * 86_400_000), transactionDate: null, totalCost: 1_000_000 })
    const hoiAi = (p: any) => cuaAi('check_duplicate_invoice', { vat_invoice_no: '0000123', supplier_id: 'ncc1' }, so([p]))
    ok('AI hỏi số trùng: tờ mới đây → TRÙNG; tờ năm khác → không, nhưng có nhắc', (await hoiAi(moiDay)).trung === true && (await hoiAi(namTruoc)).trung === false && /của năm khác/.test((await hoiAi(namTruoc)).ketLuan), await hoiAi(namTruoc))
    const nhapAi = async (p: any) => {
        const sp = so([p]); sp.product.findFirst = async () => ({ id: 'x', name: 'Hàng thử', sku: 'X' })
        sp.importReceipt.count = async () => 0; sp.importReceipt.create = async (a: any) => ({ id: 'moi', ...a.data })
        return cuaAi('create_draft_import_receipt', { vat_invoice_no: '0000123', supplier_id: 'ncc1', items: [{ sku_or_id: 'X', quantity: 2, cost_price: 500_000 }] }, sp)
    }
    ok('AI lập phiếu nháp: trùng tờ mới đây → từ chối; tờ của năm khác → lập được', /đã dùng ở phiếu/.test((await nhapAi(moiDay)).loi) && (await nhapAi(namTruoc)).daTao === true, [await nhapAi(moiDay), await nhapAi(namTruoc)])

    // Bốn trang báo trùng dùng chung một luật; quên xin cột ngày / tiền là luật mất tác dụng trong im lặng
    for (const [tep, moc] of [
        ['src/routes/importReceipts.ts', "router.get('/duplicates'"], ['src/lib/viecCanLam.ts', "doAn('Phiếu nhập trùng số hoá đơn'"],
        ['src/lib/dataHealth.ts', "thu('phieuNhapTrung'"], ['src/routes/admin.ts', "router.get('/dup-invoice-sweep'"],
    ] as const) {
        const ma = fs.readFileSync(path.join(__dirname, '..', tep), 'utf8'), doan = ma.slice(ma.indexOf(moc), ma.indexOf(moc) + 2600)
        ok(`${tep}: gom theo luật chung, xin đủ cột ngày và tiền`, ma.includes(moc) && /gomPhieuNhapTrung\(/.test(doan) && ['createdAt: true', 'transactionDate: true', 'totalCost: true'].every(c => doan.includes(c)))
    }

    console.log('\n▶ Đọc hỏng bảng — KHÔNG được chặn oan\n')

    /* Đọc hỏng mà chặn thì người dùng không nhập được phiếu nào, và lời báo lỗi
     * lại nói sai nguyên nhân. Thà cho qua còn hơn chặn oan. */
    const h1 = await timPhieuTrungSoHoaDon(fake([P()], true), { vatInvoiceNo: '0000123', supplierId: 'ncc1' })
    ok('không đọc được bảng phiếu nhập → cho qua', h1 === null, h1)

    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
